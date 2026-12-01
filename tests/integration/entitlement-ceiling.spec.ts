// SPDX-License-Identifier: Apache-2.0
/**
 * The entitlement ceiling and the admin order, over HTTP (design §4, §4.1,
 * §5.1, §5.4; test plan properties 1–7).
 *
 * Every case boots the real `aifudogs serve` composition and drives the chat
 * route. The fake providers are real listeners, so a pair that should not be
 * attempted is proven by that provider's **request count**, not only by the
 * response the client saw.
 *
 * The two address forms split the properties: `<provider>/<model>` is a pin
 * with one pair and no failover, `<virtual_model>` walks the VM's ring (each
 * model's provider list in admin order). A VM edit is not needed to change the
 * order here: the admin order is the registry's.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey } from './helpers/entitlement.ts'
import { writeRegistry } from './helpers/registry.ts'
import { startFakeUpstream, writeStatus } from './helpers/upstream.ts'
import type { FakeUpstream } from './helpers/upstream.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-ceiling-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** One fake provider the test closes. */
async function provider(id: string, options: { healthStatus?: number; status?: number } = {}): Promise<FakeUpstream> {
  const fake = await startFakeUpstream({
    id,
    ...(options.healthStatus === undefined ? {} : { healthStatus: options.healthStatus }),
    ...(options.status === undefined
      ? {}
      : { reply: (_call, response) => writeStatus(response, options.status!) }),
  })
  cleanup.push(() => fake.close())
  return fake
}

/** A deployment config over one workspace. */
function config(directory: string, keys: readonly ReturnType<typeof entitledApiKey>[]): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: keys,
    egress: { allowPrivate: true },
  }
}

/** One chat request against a model address. */
async function chat(base: string, key: string, model: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
}

describe('the entitlement ceiling and the admin order', () => {
  it('attempts only the pinned pair, never the VM provider the key does not hold', async () => {
    const directory = await workspace()
    const p1 = await provider('p1', { status: 500 })
    const p2 = await provider('p2')
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] }],
    })
    const gateway = await startGateway({
      config: config(directory, [entitledApiKey({
        key: 'sk-gw-ceiling-one',
        tenant: 'acme',
        // The key holds one pair directly. That grants the provider address
        // only: the VM address needs the ref (Q46), and the pin has no
        // failover, so the VM's second provider is never a candidate.
        models: ['p1/chat'],
        virtualModels: [],
        operations: ['chat:complete'],
      })]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base, 'sk-gw-ceiling-one', 'p1/chat')
    expect(response.status).toBe(502)
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(0)

    // The same key cannot reach the VM, even though the VM contains its pair.
    const vm = await chat(gateway.base, 'sk-gw-ceiling-one', 'grp_chat')
    expect(vm.status).toBe(403)
    expect((await vm.json() as { error: { details: { code: string } } }).error.details.code)
      .toBe('no_covering_grant')
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(0)
  })

  it('does not reorder a virtual model: a degraded first provider is still attempted first', async () => {
    const directory = await workspace()
    const p1 = await provider('p1', { status: 500 })
    const p2 = await provider('p2')
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [{
        id: 'chat',
        capabilities: ['chat'],
        // A declared health state is a display fact. It must not move p2 ahead
        // of p1; only a selector that removes p1 may do that.
        targets: [{ provider: 'p1', health: 'degraded' }, { provider: 'p2' }],
      }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] }],
    })
    const gateway = await startGateway({
      config: config(directory, [entitledApiKey({ key: 'sk-gw-ceiling-degraded', tenant: 'acme', virtualModels: ['grp_chat'] })]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base, 'sk-gw-ceiling-degraded', 'grp_chat')
    expect(response.status).toBe(200)
    // p2 succeeds on its first call, so a p1 request proves p1 was tried first.
    // Had health reordered the ring, p1 would have received nothing.
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(1)
  })

  it('skips an unhealthy middle provider without reordering the rest', async () => {
    const directory = await workspace()
    const p1 = await provider('p1', { status: 500 })
    const p2 = await provider('p2', { healthStatus: 503 })
    const p3 = await provider('p3')
    await writeRegistry(directory, {
      providers: [
        { id: 'p1', baseUrl: p1.baseUrl },
        { id: 'p2', baseUrl: p2.baseUrl, probe: { enabled: true, healthPath: '/health' } },
        { id: 'p3', baseUrl: p3.baseUrl },
      ],
      models: [{
        id: 'chat',
        capabilities: ['chat'],
        targets: [{ provider: 'p1' }, { provider: 'p2' }, { provider: 'p3' }],
      }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2', 'p3'] }] }],
    })
    const gateway = await startGateway({
      config: config(directory, [entitledApiKey({ key: 'sk-gw-ceiling-skip', tenant: 'acme', virtualModels: ['grp_chat'] })]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base, 'sk-gw-ceiling-skip', 'grp_chat')
    expect(response.status).toBe(200)
    // The order observed by the providers is p1 then p3: the probe removed p2
    // without moving p1 or promoting p2 over it.
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(0)
    expect(p3.requests).toBe(1)
  })

  it('pins one pair on the provider form and walks every model on the VM form', async () => {
    const directory = await workspace()
    const p1 = await provider('p1', { status: 500 })
    const p2 = await provider('p2', { status: 500 })
    const p3 = await provider('p3')
    await writeRegistry(directory, {
      providers: [
        { id: 'p1', baseUrl: p1.baseUrl },
        { id: 'p2', baseUrl: p2.baseUrl },
        { id: 'p3', baseUrl: p3.baseUrl },
      ],
      models: [
        { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] },
        { id: 'other', capabilities: ['chat'], targets: [{ provider: 'p3' }] },
      ],
      virtualModels: [{
        id: 'grp_multi',
        models: [
          { model: 'chat', providers: ['p1', 'p2'] },
          { model: 'other', providers: ['p3'] },
        ],
      }],
    })
    const gateway = await startGateway({
      config: config(directory, [entitledApiKey({ key: 'sk-gw-ceiling-model', tenant: 'acme', virtualModels: ['grp_multi'] })]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    // The pin is a list of one: `p1/chat` fails and neither the VM's second
    // provider nor its second model is attempted.
    const pinned = await chat(gateway.base, 'sk-gw-ceiling-model', 'p1/chat')
    expect(pinned.status).toBe(502)
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(0)
    expect(p3.requests).toBe(0)

    // The VM address is the only cross-model walk: chat/p1, chat/p2, other/p3.
    const walked = await chat(gateway.base, 'sk-gw-ceiling-model', 'grp_multi')
    expect(walked.status).toBe(200)
    expect(p1.requests).toBe(2)
    expect(p2.requests).toBe(1)
    expect(p3.requests).toBe(1)
    // Each provider saw the model its own pair declares, in ring order.
    expect(p1.calls.map(call => (call.body as { model?: string }).model)).toEqual(['chat', 'chat'])
    expect(p2.calls.map(call => (call.body as { model?: string }).model)).toEqual(['chat'])
    expect(p3.calls.map(call => (call.body as { model?: string }).model)).toEqual(['other'])
  })

  it('reaches the same pair through the VM ref and the direct ref, but only the ref grants the VM', async () => {
    const directory = await workspace()
    const p1 = await provider('p1')
    const p2 = await provider('p2')
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] }],
    })
    const gateway = await startGateway({
      config: config(directory, [
        entitledApiKey({
          key: 'sk-gw-ceiling-both',
          tenant: 'acme',
          models: ['p1/chat'],
          virtualModels: ['grp_chat'],
          operations: ['chat:complete'],
        }),
        entitledApiKey({
          key: 'sk-gw-ceiling-direct',
          tenant: 'acme',
          models: ['p1/chat'],
          virtualModels: [],
          operations: ['chat:complete'],
        }),
      ]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    const viaVm = await chat(gateway.base, 'sk-gw-ceiling-both', 'grp_chat')
    expect(viaVm.status).toBe(200)
    const viaProvider = await chat(gateway.base, 'sk-gw-ceiling-both', 'p1/chat')
    expect(viaProvider.status).toBe(200)
    // A direct-ref key pins its own pair. It cannot name the VM: the ref is
    // the grant, and the VM definition is live (Q46).
    const directPin = await chat(gateway.base, 'sk-gw-ceiling-direct', 'p1/chat')
    expect(directPin.status).toBe(200)
    const directVm = await chat(gateway.base, 'sk-gw-ceiling-direct', 'grp_chat')
    expect(directVm.status).toBe(403)

    expect(p1.requests).toBe(3)
    expect(p2.requests).toBe(0)
  })

  it('rotates the start with round_robin and always starts the first model when disabled', async () => {
    const directory = await workspace()
    const a1 = await provider('a1')
    const a2 = await provider('a2')
    const b1 = await provider('b1')
    await writeRegistry(directory, {
      providers: [
        { id: 'a1', baseUrl: a1.baseUrl },
        { id: 'a2', baseUrl: a2.baseUrl },
        { id: 'b1', baseUrl: b1.baseUrl },
      ],
      models: [
        { id: 'alpha', capabilities: ['chat'], targets: [{ provider: 'a1' }, { provider: 'a2' }] },
        { id: 'beta', capabilities: ['chat'], targets: [{ provider: 'b1' }] },
      ],
      virtualModels: [
        // The strategy rotates **models**: alpha, beta, alpha, …
        { id: 'v_rr', strategy: 'round_robin', models: [{ model: 'alpha' }, { model: 'beta' }] },
        // The default: the first eligible model, every time.
        { id: 'v_pin', models: [{ model: 'alpha' }, { model: 'beta' }] },
      ],
    })
    const gateway = await startGateway({
      config: config(directory, [
        entitledApiKey({ key: 'sk-gw-ceiling-rr', tenant: 'acme', virtualModels: ['v_rr'] }),
        entitledApiKey({ key: 'sk-gw-ceiling-pin', tenant: 'acme', virtualModels: ['v_pin'] }),
      ]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    // Three consecutive calls on a fresh process: the counter starts at 0, so
    // the start is alpha, beta, alpha (v3 §5.2, test plan §9.3).
    const rotated = []
    for (let index = 0; index < 3; index += 1) {
      rotated.push(await chat(gateway.base, 'sk-gw-ceiling-rr', 'v_rr'))
    }
    expect(rotated.map(response => response.status)).toEqual([200, 200, 200])
    expect(rotated.map(response => response.headers.get('x-gateway-model-resolved')))
      .toEqual(['alpha', 'beta', 'alpha'])
    expect(rotated.map(response => response.headers.get('x-gateway-route-reason')))
      .toEqual(['registry:v_rr', 'registry:v_rr', 'registry:v_rr'])
    // The provider order inside a model never rotates: alpha always starts at
    // a1, never a2.
    expect(a1.requests).toBe(2)
    expect(a2.requests).toBe(0)
    expect(b1.requests).toBe(1)
    expect(a1.calls.map(call => (call.body as { model?: string }).model)).toEqual(['alpha', 'alpha'])
    expect(b1.calls.map(call => (call.body as { model?: string }).model)).toEqual(['beta'])

    // `disabled` is rotation off, failover on: the same VM shape always starts
    // at the first model.
    for (let index = 0; index < 3; index += 1) {
      const response = await chat(gateway.base, 'sk-gw-ceiling-pin', 'v_pin')
      expect(response.status).toBe(200)
      expect(response.headers.get('x-gateway-model-resolved')).toBe('alpha')
    }
    expect(a1.requests).toBe(5)
    expect(a2.requests).toBe(0)
    expect(b1.requests).toBe(1)
  })

  it('refuses a disabled virtual model with its own code, and grants nothing through it', async () => {
    const directory = await workspace()
    const p1 = await provider('p1')
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
      virtualModels: [
        { id: 'v_off', disabled: true, models: [{ model: 'chat', providers: ['p1'] }] },
        { id: 'v_on', models: [{ model: 'chat', providers: ['p1'] }] },
      ],
    })
    const gateway = await startGateway({
      config: config(directory, [
        entitledApiKey({ key: 'sk-gw-ceiling-off', tenant: 'acme', virtualModels: ['v_off'] }),
        entitledApiKey({ key: 'sk-gw-ceiling-on', tenant: 'acme', virtualModels: ['v_on'] }),
      ]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    // The held VM is the emergency stop: its own code, not a generic refusal.
    const off = await chat(gateway.base, 'sk-gw-ceiling-off', 'v_off')
    expect(off.status).toBe(403)
    expect((await off.json() as { error: { details: { code: string } } }).error.details.code)
      .toBe('virtual_model_disabled')

    // A disabled VM grants neither address: the pinned form of its pair is
    // outside this key's M.
    const pinned = await chat(gateway.base, 'sk-gw-ceiling-off', 'p1/chat')
    expect(pinned.status).toBe(403)
    expect((await pinned.json() as { error: { details: { code: string } } }).error.details.code)
      .toBe('no_covering_grant')
    expect(p1.requests).toBe(0)

    // The enabled VM with the same pair is unaffected.
    expect((await chat(gateway.base, 'sk-gw-ceiling-on', 'v_on')).status).toBe(200)
    expect(p1.requests).toBe(1)
  })

  it('bounds the walk to maxAttempts and pins a provider form to one attempt', async () => {
    const directory = await workspace()
    const p1 = await provider('p1', { status: 500 })
    const p2 = await provider('p2', { status: 500 })
    const p3 = await provider('p3')
    await writeRegistry(directory, {
      providers: [
        { id: 'p1', baseUrl: p1.baseUrl },
        { id: 'p2', baseUrl: p2.baseUrl },
        { id: 'p3', baseUrl: p3.baseUrl },
      ],
      models: [{
        id: 'chat',
        capabilities: ['chat'],
        targets: [{ provider: 'p1' }, { provider: 'p2' }, { provider: 'p3' }],
      }],
      virtualModels: [{
        id: 'grp_three',
        maxAttempts: 2,
        models: [{ model: 'chat', providers: ['p1', 'p2', 'p3'] }],
      }],
    })
    const gateway = await startGateway({
      config: config(directory, [entitledApiKey({ key: 'sk-gw-ceiling-cap', tenant: 'acme', virtualModels: ['grp_three'] })]),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    const grouped = await chat(gateway.base, 'sk-gw-ceiling-cap', 'grp_three')
    expect(grouped.status).toBe(502)
    // Three providers, cap two: p1 then p2, and p3 is never touched even though
    // it is healthy.
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(1)
    expect(p3.requests).toBe(0)

    const before = { p1: p1.requests, p2: p2.requests, p3: p3.requests }
    const pinned = await chat(gateway.base, 'sk-gw-ceiling-cap', 'p1/chat')
    expect(pinned.status).toBe(502)
    // The provider form is a list of one: a failure is returned as-is.
    expect(p1.requests - before.p1).toBe(1)
    expect(p2.requests - before.p2).toBe(0)
    expect(p3.requests - before.p3).toBe(0)
  })
})
