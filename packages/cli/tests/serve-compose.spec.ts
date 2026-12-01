// SPDX-License-Identifier: Apache-2.0
/**
 * The `serve` composition contract (D-C09-1) under the six-key schema.
 *
 * These are the pure decisions the composition root makes when it starts the
 * embedded control plane: derive the transport it owns, inject the generated
 * config-bundle public key into the one pin home (`controlPlane.config`),
 * refuse what names a different control plane, and refuse every retired
 * per-artifact channel instead of leaving it inert.
 */

import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { RunningControlPlane } from '../src/control.ts'
import type { CliConfig } from '../src/config.ts'
import { withEmbeddedControlPlane } from '../src/serve.ts'

beforeAll(async () => { await initI18n('en') })

/**
 * A running control plane.
 *
 * Cast rather than `satisfies`: this fixture names only the fields the
 * composition root reads, so the control plane may retire `signingSecret` and
 * the registry signer without this test rewriting its helper.
 */
function controlPlaneOf(overrides: Record<string, unknown> = {}): RunningControlPlane {
  return {
    base: 'http://127.0.0.1:9080',
    adminToken: 'admin-token',
    databasePath: '/tmp/control.sqlite',
    orgId: 'default',
    consoleUrl: 'http://127.0.0.1:9080/console',
    consoleBuilt: true,
    dispose: async () => undefined,
    ...overrides,
  } as unknown as RunningControlPlane
}

const control = controlPlaneOf()

const path = '/tmp/gateway.config.yaml'

/** The public half a dev control plane generates in this process. */
const PEM = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n'

describe('withEmbeddedControlPlane', () => {
  it('wires usage and catalog shipping when the deployment did not name it', () => {
    const wired = withEmbeddedControlPlane({ dataDir: '/tmp/data' }, control, path)
    expect(wired.usageShip).toMatchObject({
      url: 'http://127.0.0.1:9080/admin/api',
      token: 'admin-token',
    })
  })

  it('derives no policy or budget transport', () => {
    const wired = withEmbeddedControlPlane({ dataDir: '/tmp/data' }, control, path)
    // The signed bundle carries both sections; deriving a second source here
    // was the two-truths shape the six-key schema removes.
    expect(wired.policy).toBeUndefined()
    expect(wired.budgets).toBeUndefined()
    expect(wired.gatewayBundle).toBeUndefined()
  })

  it('refuses a retired policy channel instead of leaving it inert', () => {
    expect(() => withEmbeddedControlPlane(
      { policy: { bundle: '/tmp/policy.bundle.json', signerSecret: 'local' } },
      control,
      path,
    )).toThrow(/policy\.bundle is no longer part of the gateway configuration/)
  })

  it('refuses the retired policy channel and registry stream', () => {
    expect(() => withEmbeddedControlPlane(
      { policy: { bundle: '/tmp/policy.json', signerSecret: 's' } },
      control,
      path,
    )).toThrow(/policy\.bundle is no longer part of the gateway configuration/)
    expect(() => withEmbeddedControlPlane(
      { registryRemote: { url: 'http://127.0.0.1:9080', token: 't', publicKey: 'k.pem', kid: 'k1' } },
      control,
      path,
    )).toThrow(/registryRemote is no longer part of the gateway configuration/)
  })

  it('refuses conflicting usage shipping', () => {
    expect(() => withEmbeddedControlPlane(
      { usageShip: { url: 'http://other:9080/admin/api', token: 'x' } },
      control,
      path,
    )).toThrow(/names http:\/\/other:9080\/admin\/api/)
  })
})

/** A dev control plane that generated its own config-bundle signing key. */
const devControl = controlPlaneOf({
  configBundleVersion: 1,
  configBundleKid: 'gateway-config-dev',
  configBundlePublicKey: PEM,
})

const bundleStreamUrl = 'http://127.0.0.1:9080/admin/gateway-bundle/stream'

/** Read the pins the function injected, without the config type's help. */
function pinsOf(config: CliConfig): {
  readonly kid?: string
  readonly publicKeys?: Record<string, unknown>
} {
  const controlPlane = config.controlPlane as { readonly config?: Record<string, unknown> } | undefined
  return (controlPlane?.config ?? {}) as { kid?: string; publicKeys?: Record<string, unknown> }
}

describe('withEmbeddedControlPlane — signed bundle derivation', () => {
  it('derives a dev bundle client whose pin lives in controlPlane.config', () => {
    const wired = withEmbeddedControlPlane({ deployEnv: 'dev', dataDir: '/tmp/data' }, devControl, path)
    expect(wired.gatewayBundle).toMatchObject({
      url: bundleStreamUrl,
      token: 'admin-token',
    })
    // The verification pin is a controlPlane fact; `gatewayBundle` inherits it
    // and has no `kid` or `publicKeys` of its own.
    expect(pinsOf(wired)).toEqual({
      kid: 'gateway-config-dev',
      publicKeys: { 'gateway-config-dev': PEM },
    })
    expect((wired.gatewayBundle as Record<string, unknown>)['kid']).toBeUndefined()
    expect((wired.gatewayBundle as Record<string, unknown>)['publicKeys']).toBeUndefined()
  })

  it('keeps an operator-pinned kid and adds the generated key under its own kid', () => {
    const wired = withEmbeddedControlPlane(
      {
        deployEnv: 'dev',
        dataDir: '/tmp/data',
        controlPlane: { config: { kid: 'config-bundle-dev', publicKeys: { 'config-bundle-dev': 'old.pem' } } },
      },
      { ...devControl, configBundleKid: 'config-bundle-dev' } as RunningControlPlane,
      path,
    )
    expect(pinsOf(wired).kid).toBe('config-bundle-dev')
    expect(pinsOf(wired).publicKeys).toEqual({ 'config-bundle-dev': 'old.pem' })
  })

  it('does not derive a bundle when the control plane has no config-bundle signer', () => {
    const wired = withEmbeddedControlPlane({ deployEnv: 'dev', dataDir: '/tmp/data' }, control, path)
    expect(wired.gatewayBundle).toBeUndefined()
    expect(pinsOf(wired)).toEqual({})
  })

  it('does not derive a bundle in test or prod', () => {
    for (const deployEnv of ['test', 'prod'] as const) {
      const wired = withEmbeddedControlPlane({ deployEnv, dataDir: '/tmp/data' }, devControl, path)
      expect(wired.gatewayBundle).toBeUndefined()
      // The generated pin is still injected: an explicit bundle in the file
      // verifies against `controlPlane.config`, which is the only pin home.
      expect(pinsOf(wired).publicKeys).toEqual({ 'gateway-config-dev': PEM })
    }
  })

  it('refuses an explicit bundle URL naming a different control plane', () => {
    expect(() => withEmbeddedControlPlane(
      {
        deployEnv: 'dev',
        gatewayBundle: { url: 'http://other:9080/admin/gateway-bundle/stream', token: 't' },
      },
      devControl,
      path,
    )).toThrow(/gatewayBundle\.url/)
  })

  it('accepts an explicit bundle URL naming the embedded control plane', () => {
    const wired = withEmbeddedControlPlane(
      {
        deployEnv: 'dev',
        gatewayBundle: { url: 'http://127.0.0.1:9080', token: 't' },
      },
      devControl,
      path,
    )
    // An explicit URL is preserved verbatim — the client normalises a trailing
    // stream path away, so the base form and the stream form are one deployment.
    expect(wired.gatewayBundle?.url).toBe('http://127.0.0.1:9080')
    expect(pinsOf(wired).publicKeys).toEqual({ 'gateway-config-dev': PEM })
  })

  it('refuses a bundle-local pin or instance id, naming the replacement', () => {
    expect(() => withEmbeddedControlPlane(
      { deployEnv: 'dev', gatewayBundle: { url: bundleStreamUrl, publicKeys: { k: 'pem' } } },
      devControl,
      path,
    )).toThrow(/gatewayBundle\.publicKeys is no longer part/)
    expect(() => withEmbeddedControlPlane(
      { deployEnv: 'dev', gatewayBundle: { url: bundleStreamUrl, kid: 'k' } },
      devControl,
      path,
    )).toThrow(/gatewayBundle\.kid is no longer part/)
    expect(() => withEmbeddedControlPlane(
      { deployEnv: 'dev', gatewayBundle: { url: bundleStreamUrl, instanceId: 'x' } },
      devControl,
      path,
    )).toThrow(/gatewayBundle\.instanceId is no longer part/)
  })
})
