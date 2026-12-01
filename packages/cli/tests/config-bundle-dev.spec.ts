// SPDX-License-Identifier: Apache-2.0
/** Dev config signing: key generation/reuse, env guard and digest no-op. */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Ed25519Verifier, canonicalJson } from '@aifudogs/gateway-audit'
import type { CliConfig } from '../src/config.ts'
import {
  DEV_CONFIG_KEY_FILE,
  DEV_CONFIG_KEY_ID,
  DEV_CONFIG_PUBLIC_KEY_FILE,
  managedDocumentOf,
  resolveBundleSigner,
} from '../src/config-bundle-dev.ts'

let dir: string

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'aifudogs-config-dev-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

describe('resolveBundleSigner', () => {
  it('generates a dev keypair with 0600 private and 0644 public pin', async () => {
    const resolved = resolveBundleSigner({ dataDir: dir, deployEnv: 'dev' })
    expect(resolved.generated).toBe(true)
    expect(resolved.kid).toBe(DEV_CONFIG_KEY_ID)
    expect(resolved.pin).toMatch(/^sha256:[0-9a-f]{64}$/)
    const keyPath = join(dir, DEV_CONFIG_KEY_FILE)
    const pubPath = join(dir, DEV_CONFIG_PUBLIC_KEY_FILE)
    expect(existsSync(keyPath)).toBe(true)
    expect(existsSync(pubPath)).toBe(true)
    expect(statSync(keyPath).mode & 0o777).toBe(0o600)
    expect(statSync(pubPath).mode & 0o777).toBe(0o644)
    expect(await readFile(pubPath, 'utf8')).toBe(resolved.publicKeyPem)
  })

  it('reuses the generated key and its pin on the next call', () => {
    const first = resolveBundleSigner({ dataDir: dir, deployEnv: 'dev' })
    const second = resolveBundleSigner({ dataDir: dir, deployEnv: 'dev' })
    expect(second.generated).toBe(false)
    expect(second.pin).toBe(first.pin)
    expect(second.publicKeyPem).toBe(first.publicKeyPem)
  })

  it('never generates a key outside dev', () => {
    for (const deployEnv of ['test', 'prod']) {
      expect(() => resolveBundleSigner({ dataDir: dir, deployEnv })).toThrow(/signingKey is required/)
    }
    expect(existsSync(join(dir, DEV_CONFIG_KEY_FILE))).toBe(false)
  })

  it('uses a configured signing key with its kid in prod', async () => {
    const generated = resolveBundleSigner({ dataDir: dir, deployEnv: 'dev' })
    const keyPath = join(dir, DEV_CONFIG_KEY_FILE)
    const resolved = resolveBundleSigner({
      dataDir: join(dir, 'elsewhere'),
      deployEnv: 'prod',
      signingKey: keyPath,
      kid: 'gateway-config-2026-11',
    })
    expect(resolved.generated).toBe(false)
    expect(resolved.kid).toBe('gateway-config-2026-11')
    expect(resolved.pin).toBe(generated.pin)
    expect(existsSync(join(dir, 'elsewhere', DEV_CONFIG_KEY_FILE))).toBe(false)
  })

  it('produces a signature that verifies with the public pin', () => {
    const resolved = resolveBundleSigner({ dataDir: dir, deployEnv: 'dev' })
    const canonical = canonicalJson({ formatVersion: 1, version: 1 })
    const signature = resolved.signer.sign(canonical)
    const verifier = new Ed25519Verifier({ publicKey: resolved.publicKeyPem, kid: resolved.kid })
    expect(verifier.verify(canonical, signature, resolved.kid)).toBe(true)
  })
})

describe('managedDocumentOf', () => {
  it('reads the managed section directly, keeping single nested keys whole', () => {
    const config = {
      host: '127.0.0.1',
      deployEnv: 'dev',
      guardrail: { mode: 'monitor' },
      cache: { l0: { enabled: true } },
      server: { compression: 'gzip', host: 'node-only' },
      console: { gates: { spend: true }, theme: 'dark' },
      policy: { mode: 'enforce' },
      auditCheckpoint: { enabled: true },
    } as CliConfig
    expect(managedDocumentOf(config)).toEqual({
      guardrail: { mode: 'monitor' },
      cache: { l0: { enabled: true } },
      server: { compression: 'gzip', host: 'node-only' },
      console: { gates: { spend: true }, theme: 'dark' },
      policy: { mode: 'enforce' },
      auditCheckpoint: { enabled: true },
    })
  })

  it('returns the whole deploymentConfig section of a six-key document', () => {
    const config = {
      deploymentConfig: { cache: { l0: { enabled: false } }, auditCheckpoint: { hold: true } },
    } as CliConfig
    expect(managedDocumentOf(config)).toEqual({
      cache: { l0: { enabled: false } },
      auditCheckpoint: { hold: true },
    })
  })
})

describe('one "has the bundle changed?" rule', () => {
  /**
   * The dead dev helper used to carry a second digest rule over the managed
   * document only. Its removal is only durable if a reappearance fails a gate:
   * these scans assert that the symbols are gone from `src/` (not just from the
   * file that used to export them) and that the shipped restart path calls the
   * control-owned predicate instead of defining its own.
   */
  const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
  const controlSrcDir = fileURLToPath(new URL('../../control/src/', import.meta.url))

  async function filesIn(dir: string): Promise<string[]> {
    const entries = readdirSync(dir, { withFileTypes: true, recursive: true })
    return entries
      .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
      .map(entry => join(entry.parentPath, entry.name))
  }

  const deleted = [
    'autoSignDevBundleOnRestart',
    'managedDocumentDigest',
    'DevActivation',
    'DevAutoSignOptions',
    'DevAutoSignResult',
  ] as const

  it('has no source reference to the deleted dev auto-sign symbols', async () => {
    const files = await filesIn(srcDir)
    expect(files.length).toBeGreaterThan(0)
    for (const symbol of deleted) {
      const pattern = new RegExp(`\\b${symbol}\\b`)
      const found = (await Promise.all(files.map(async path => [path, await readFile(path, 'utf8')] as const)))
        .filter(([, text]) => pattern.test(text))
        .map(([path]) => path)
      expect(found, `${symbol} must have no non-test caller`).toEqual([])
    }
  })

  it('calls the control-owned predicate and defines no local stableDigest', async () => {
    const control = await readFile(join(srcDir, 'control.ts'), 'utf8')
    expect(control).toContain('bundleContentUnchanged(active, candidate)')
    expect(control).toContain("from '@aifudogs/gateway-control'")
    expect(control).not.toMatch(/\bconst stableDigest\b/)
    expect(control).not.toMatch(/\bfunction stableDigest\b/)
  })

  it('declares the predicate once, in the control package', async () => {
    const owners: string[] = []
    for (const path of await filesIn(controlSrcDir)) {
      const text = await readFile(path, 'utf8')
      if (/\bexport function bundleContentUnchanged\b/.test(text)) owners.push(path)
    }
    expect(owners.map(path => path.split('/').pop())).toEqual(['bundle.ts'])
    const bundle = await readFile(join(controlSrcDir, 'bundle.ts'), 'utf8')
    expect(bundle).toMatch(/\bexport function stableSectionDigest\b/)
  })
})
