// SPDX-License-Identifier: Apache-2.0
/**
 * Dev-only signing support for the `GatewayConfigBundle`.
 *
 * The rule that governs activation cannot live inside the document it governs,
 * so `deployEnv` and the signing key stay bootstrap facts. In `dev` only, a
 * missing key is generated under `<dataDir>` (0600 private, 0644 public pin)
 * with a fixed `kid`; `test` and `prod` refuse to generate one.
 *
 * This module owns key resolution and the managed-document projection. The
 * "has the bundle changed?" rule belongs to the control plane
 * (`bundleContentUnchanged` in `@aifudogs/gateway-control`), the same predicate
 * the dev restart path calls.
 */

import { createPublicKey } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  Ed25519Signer,
  generateEd25519KeyPair,
  publicKeyFingerprint,
} from '@aifudogs/gateway-audit'
import { documentOfConfig } from './config.ts'
import type { CliConfig } from './config.ts'
import { isRecord } from './record.ts'

/** The fixed key id of a generated dev signing key. */
export const DEV_CONFIG_KEY_ID = 'gateway-config-dev'
/** The generated private key, relative to `<dataDir>`. */
export const DEV_CONFIG_KEY_FILE = 'gateway-config.dev.key'
/** The generated public-key pin, relative to `<dataDir>`. */
export const DEV_CONFIG_PUBLIC_KEY_FILE = 'gateway-config.dev.pub'

/** What {@link resolveBundleSigner} needs from the composition root. */
export interface BundleSignerOptions {
  /** The data directory that owns a generated dev key. */
  readonly dataDir: string
  /** `dev` allows key generation; `test`/`prod` require a configured key. */
  readonly deployEnv?: string | undefined
  /** `controlPlane.config.signingKey` (PKCS#8 Ed25519 PEM path). */
  readonly signingKey?: string | undefined
  /** `controlPlane.config.kid`; defaults to the fixed dev id. */
  readonly kid?: string | undefined
}

/** A resolved signer with the public pin a data plane must trust. */
export interface ResolvedBundleSigner {
  readonly signer: Ed25519Signer
  readonly kid: string
  readonly publicKeyPem: string
  /** `sha256:<hex>` fingerprint for the bootstrap trust root. */
  readonly pin: string
  /** Whether this call generated a new key pair. */
  readonly generated: boolean
}

/** Build a signer and pin from a private PEM. */
function signerOf(privateKeyPem: string, kid: string, generated: boolean): ResolvedBundleSigner {
  const publicKeyPem = createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString()
  return {
    signer: new Ed25519Signer({ privateKey: privateKeyPem, kid }),
    kid,
    publicKeyPem,
    pin: publicKeyFingerprint(publicKeyPem),
    generated,
  }
}

/** Generate or reuse the dev keypair under `<dataDir>`. */
function devSignerOf(dataDir: string, kid: string): ResolvedBundleSigner {
  mkdirSync(resolve(dataDir), { recursive: true })
  const keyPath = join(resolve(dataDir), DEV_CONFIG_KEY_FILE)
  const publicPath = join(resolve(dataDir), DEV_CONFIG_PUBLIC_KEY_FILE)
  if (existsSync(keyPath)) {
    const privateKeyPem = readFileSync(keyPath, 'utf8')
    if (existsSync(publicPath) && readFileSync(publicPath, 'utf8') !== createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString()) {
      throw new Error(`${DEV_CONFIG_PUBLIC_KEY_FILE} does not match ${DEV_CONFIG_KEY_FILE}; refusing to trust a substituted key`)
    }
    return signerOf(privateKeyPem, kid, false)
  }
  const pair = generateEd25519KeyPair()
  // `wx` makes a concurrent second generator fail rather than overwrite a key
  // that another process may already have published a pin for.
  try {
    writeFileSync(keyPath, pair.privateKeyPem, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error
    return devSignerOf(dataDir, kid)
  }
  chmodSync(keyPath, 0o600)
  if (existsSync(publicPath) && readFileSync(publicPath, 'utf8') !== pair.publicKeyPem) {
    throw new Error(`${DEV_CONFIG_PUBLIC_KEY_FILE} does not match ${DEV_CONFIG_KEY_FILE}; refusing to overwrite a pin`)
  }
  writeFileSync(publicPath, pair.publicKeyPem, { mode: 0o644 })
  chmodSync(publicPath, 0o644)
  return signerOf(pair.privateKeyPem, kid, true)
}

/**
 * Resolve the Ed25519 signer for config bundles.
 *
 * A configured `controlPlane.config.signingKey` wins in every environment.
 * Without one, only `deployEnv: dev` generates a key; `test`/`prod` fail loudly
 * rather than silently falling back to an unsigned or ephemeral signer.
 * @param options - the bootstrap facts.
 * @returns the signer, its `kid` and the public pin.
 * @throws {Error} when no usable signer exists.
 */
export function resolveBundleSigner(options: BundleSignerOptions): ResolvedBundleSigner {
  const isDev = options.deployEnv === 'dev'
  if (options.signingKey === undefined && !isDev) {
    throw new Error('controlPlane.config.signingKey is required when deployEnv is not dev; no signing key is generated outside dev')
  }
  const kid = options.kid ?? (isDev ? DEV_CONFIG_KEY_ID : undefined)
  if (kid === undefined) {
    throw new Error('controlPlane.config.kid is required for controlPlane.config.signingKey')
  }
  if (options.signingKey !== undefined) {
    const privateKeyPem = readFileSync(resolve(options.signingKey), 'utf8')
    return signerOf(privateKeyPem, kid, false)
  }
  return devSignerOf(options.dataDir, kid)
}

/**
 * Extract the managed `deploymentConfig` document from the loaded config.
 *
 * The six-key loader keeps the managed section as one nested object, so this is
 * a direct read rather than a second whitelist: `auditCheckpoint`, `server`,
 * `console` and `policy` travel as the single nested keys they own.
 * @param config - the loaded deployment config.
 * @returns the managed document.
 */
export function managedDocumentOf(config: CliConfig): Record<string, unknown> {
  const document = documentOfConfig(config).deploymentConfig
  return isRecord(document) ? structuredClone(document) : {}
}

