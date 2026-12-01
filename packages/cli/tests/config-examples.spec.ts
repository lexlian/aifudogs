// SPDX-License-Identifier: Apache-2.0
/**
 * The shipped example deployments.
 *
 * `config/examples/` is what a reader copies first, so a broken example is
 * the first failure a newcomer meets — and an example that leaks is worse
 * than no example at all. These proofs hold three lines at once:
 *
 *   - the six files **parse**: `loadConfig` accepts every config and
 *     `loadRegistry` accepts every registry, so the examples are real
 *     documents, not prose that looks like YAML;
 *   - the six files are **sanitised**: no credential literal, no provider
 *     endpoint outside the reserved `example.com` names, no model id that
 *     names somebody's private training run;
 *   - the three deployments **differ the way the README says they do**: dev
 *     auto-publishes on loopback, test stages, prod binds `0.0.0.0` behind
 *     two approvals and carries a failover provider.
 *
 * The sanitisation proofs read the raw text, not the parsed model: a
 * credential that never parses is still a credential in the repository.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { loadRegistry, registryPathFor } from '../src/registry-config.ts'

const root = resolve(import.meta.dirname, '../../..')
const examples = resolve(root, 'config/examples')

/** The three deployments the README lists. */
const ENVS = ['dev', 'test', 'prod'] as const

/** The per-environment facts the README table promises. */
const SHAPE: Record<(typeof ENVS)[number], { host: string; port: number; controlPort: number; approvals: string; strict: boolean }> = {
  dev: { host: '127.0.0.1', port: 8080, controlPort: 9080, approvals: 'single', strict: false },
  test: { host: '127.0.0.1', port: 8081, controlPort: 9081, approvals: 'single', strict: true },
  prod: { host: '0.0.0.0', port: 8082, controlPort: 9082, approvals: 'two', strict: true },
}

/** The raw text of one example file. */
function textOf(env: string, name: string): string {
  return readFileSync(resolve(examples, env, name), 'utf8')
}

/** A credential-shaped literal. The same shapes the private-exposure gate hunts. */
const CREDENTIAL_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_.-]{24,}/,
  /\bghp_[A-Za-z0-9]{30,}/,
  /\bark-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
]

describe('the example configs', () => {
  it.each(ENVS)('%s parses as a deployment config', (env) => {
    const loaded = loadConfig(resolve(examples, env, 'gateway.config.yaml'))
    expect(loaded.found).toBe(true)
    expect(loaded.config.deployEnv).toBe(env)
  })

  it.each(ENVS)('%s keeps the shape the README promises', (env) => {
    const shape = SHAPE[env]
    const config = loadConfig(resolve(examples, env, 'gateway.config.yaml')).config
    expect(config.host).toBe(shape.host)
    expect(config.port).toBe(shape.port)
    expect(config.instanceId).toBe(`example-${env}-data-plane`)
    // The registry seed is resolved beside the config file, so the pair travels.
    expect(config.modelRegistry?.seed).toBe('registry.yaml')
    expect(registryPathFor(resolve(examples, env, 'gateway.config.yaml'))).toBe(resolve(examples, env, 'registry.yaml'))
  })

  it.each(ENVS)('%s names its control plane and its approvals', (env) => {
    const shape = SHAPE[env]
    const config = loadConfig(resolve(examples, env, 'gateway.config.yaml')).config
    const control = config.controlPlane as { port?: number; config?: { approvals?: string } } | undefined
    expect(control?.port).toBe(shape.controlPort)
    expect(control?.config?.approvals).toBe(shape.approvals)
    // The admin credential is read from the environment, never from the file.
    expect(config.gatewayBundle?.tokenEnv).toBe('AIFUDOGS_CONTROL_ADMIN_KEY')
  })

  it.each(ENVS)('%s carries no credential literal', (env) => {
    const text = textOf(env, 'gateway.config.yaml')
    for (const shape of CREDENTIAL_SHAPES) {
      expect(shape.test(text), `${env} matches ${String(shape)}`).toBe(false)
    }
    // A plaintext key block is the legacy credential family the bundle mode replaces.
    expect(text).not.toMatch(/^\s*apiKeys:/m)
  })

  it.each(ENVS)('%s points its trust roots at files the operator generates', (env) => {
    const text = textOf(env, 'gateway.config.yaml')
    expect(text).toContain(`config/examples/keys/${env}/config-bundle-signing.pem`)
    expect(text).toContain(`config/examples/keys/${env}/audit-signing.pem`)
  })
})

describe('the example registries', () => {
  it.each(ENVS)('%s parses as a registry', (env) => {
    const registry = loadRegistry(resolve(examples, env, 'registry.yaml'), { required: true })
    expect(registry.found).toBe(true)
    expect(registry.models.length).toBeGreaterThan(0)
    expect(registry.providers.length).toBeGreaterThan(0)
  })

  it.each(ENVS)('%s uses the reserved example endpoints and env-var names', (env) => {
    const registry = loadRegistry(resolve(examples, env, 'registry.yaml'), { required: true })
    for (const provider of registry.providers) {
      expect(provider.baseUrl, provider.id).toMatch(/^https:\/\/[a-z0-9.-]+\.example\.com\/v1$/)
      // The credential reference is an environment-variable name, not a secret.
      expect(provider.credentialRef, provider.id).toMatch(/^EXAMPLE_[A-Z_]+_API_KEY$/)
    }
    for (const model of registry.models) {
      expect(model.id).toMatch(/^example-/)
      expect(model.canonicalId).toMatch(/^example\//)
    }
  })

  it('gives prod a failover target and the others a single provider', () => {
    const single = ['dev', 'test'] as const
    for (const env of single) {
      const registry = loadRegistry(resolve(examples, env, 'registry.yaml'), { required: true })
      expect(registry.providers.length, env).toBe(1)
      for (const model of registry.models) {
        expect(model.targets.length, `${env}/${model.id}`).toBe(1)
      }
    }
    const prod = loadRegistry(resolve(examples, 'prod', 'registry.yaml'), { required: true })
    expect(prod.providers.length).toBe(2)
    for (const model of prod.models) {
      expect(model.targets.length, model.id).toBe(2)
    }
  })

  it.each(ENVS)('%s carries no credential literal', (env) => {
    const text = textOf(env, 'registry.yaml')
    for (const shape of CREDENTIAL_SHAPES) {
      expect(shape.test(text), `${env} matches ${String(shape)}`).toBe(false)
    }
  })
})
