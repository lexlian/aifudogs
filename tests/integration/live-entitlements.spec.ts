// SPDX-License-Identifier: Apache-2.0
/**
 * Live entitlement references over the real control and data planes (design
 * §2.3, §3.2, §3.2.1, §6.1, §6.2; test plan properties 9, 16, 18 and 20;
 * Q3/Q10/Q12/Q26/Q46/Q47/Q48).
 *
 * A virtual model is registry data, and a key's reference to it is live. The
 * first case publishes a VM edit through the control API, lets the signed
 * generation reach a running data plane over the registry stream, and shows
 * the **same key** serving through the new provider with no key edit — then
 * losing it again when the provider is removed.
 *
 * The guard cases pin the control API's refusals, each before a generation is
 * signed:
 *
 * - the **per-VM** guard: a referenced VM cannot be emptied (of pairs, or of
 *   operations its referencing keys hold) even when the key's total `M` is
 *   non-zero because it holds another VM or direct pairs (Q47/Q48);
 * - the **total** guard: an edit that leaves a key with no model at all is
 *   refused, which is the case a direct-pair holder hits when the live ceiling
 *   drops its pair (Q10);
 * - a **delete** is refused while any key holds the ref; `disabled` is the
 *   stop;
 * - a direct-pair holder is **not** a referencing key (Q46): the VM may be
 *   deleted for it, and the total guard then decides whether the direct ref
 *   survives.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import type { RunningControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { activateLatestDraft, bundlePinsOf, eventuallyBundleStatus, withBundleChannel } from './helpers/bundle.ts'
import { entitledApiKey } from './helpers/entitlement.ts'
import { writeRegistry } from './helpers/registry.ts'
import type { RegistryFixture } from './helpers/registry.ts'
import { startFakeUpstream, writeCompletion, writeStatus } from './helpers/upstream.ts'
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
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-live-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** The admin headers the control API takes. */
function adminHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

/** Start a control plane over one registry fixture. */
async function controlPlane(
  directory: string,
  fixture: RegistryFixture,
  adminToken: string,
): Promise<RunningControlPlane> {
  await writeRegistry(directory, fixture)
  const control = await startControlPlane({
    config: {
      deployEnv: 'dev',
      // These cases assert the reviewed draft flow. Dev now defaults to
      // strictVersionMode off, so pin the mode this suite exercises.
      gatewayBundle: {
        url: 'http://127.0.0.1:9080/admin/gateway-bundle/stream',
        publicKeys: {},
        strictVersionMode: true,
      },

      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        adminToken,
      },
    },
    configPath: join(directory, 'control.config.yaml'),
  })
  cleanup.push(() => control.dispose())
  return control
}

/** One chat request against a model address. */
function chat(base: string, key: string, model: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
}

/** A provider whose reply can be flipped during a test. */
async function provider(id: string, text: string): Promise<FakeUpstream> {
  const fake = await startFakeUpstream({
    id,
    reply: (_call, response) => writeCompletion(response, text),
  })
  cleanup.push(() => fake.close())
  return fake
}

describe('live virtual-model edits reach a running data plane', () => {
  it('adds and removes a provider for the same key with no key edit', async () => {
    const directory = await workspace()
    const adminToken = 'live-admin'
    const p1 = await provider('p1', 'from-p1')
    const p2 = await provider('p2', 'from-p2')

    const control = await controlPlane(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] }],
      // The seed virtual model names p1 only; p2 is a target of the model but
      // not yet an approved member.
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1'] }] }],
    }, adminToken)

    const gatewayConfig: CliConfig = withBundleChannel({
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      accessPolicy: { authority: 'control-db', org: 'acme' },
      apiKeys: [entitledApiKey({
        key: 'sk-gw-live-edit',
        tenant: 'acme',
        virtualModels: ['grp_chat'],
        operations: ['chat:complete'],
      })],
      egress: { allowPrivate: true },
    }, bundlePinsOf(control, adminToken), {
      cachePath: join(directory, 'gateway-config.bundle.json'),
      instanceId: 'live-entitlements-plane',
    })
    const gateway = await startGateway({
      config: gatewayConfig,
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 1, { timeoutMs: 10_000 })

    const first = await chat(gateway.base, 'sk-gw-live-edit', 'grp_chat')
    expect(first.status).toBe(200)
    expect(await first.text()).toContain('from-p1')
    expect(p2.requests).toBe(0)

    // Publish the edit: the virtual model now lists p2, an access-changing
    // operation.
    const added = await fetch(`${control.base}/admin/api/admin/registry/virtual-models/grp_chat`, {
      method: 'PUT',
      headers: adminHeaders(adminToken),
      body: JSON.stringify({ models: [{ model: 'chat', providers: ['p1', 'p2'] }] }),
    })
    expect(added.status).toBe(200)
    await activateLatestDraft(control.base, adminToken, 1)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 2, { timeoutMs: 10_000 })

    // The same key, no edit: p1 fails and the new member serves.
    p1.setReply((_call, response) => writeStatus(response, 500))
    const second = await chat(gateway.base, 'sk-gw-live-edit', 'grp_chat')
    expect(second.status).toBe(200)
    expect(await second.text()).toContain('from-p2')
    expect(p2.requests).toBe(1)

    // Remove p2 again: revocation is the virtual-model edit, and the key stops
    // using it.
    const removed = await fetch(`${control.base}/admin/api/admin/registry/virtual-models/grp_chat`, {
      method: 'PUT',
      headers: adminHeaders(adminToken),
      body: JSON.stringify({ models: [{ model: 'chat', providers: ['p1'] }] }),
    })
    expect(removed.status).toBe(200)
    await activateLatestDraft(control.base, adminToken, 2)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 3, { timeoutMs: 10_000 })

    const third = await chat(gateway.base, 'sk-gw-live-edit', 'grp_chat')
    expect(third.status).toBe(502)
    expect(p2.requests).toBe(1)
  })
})

describe('the live-reference guards refuse an emptied key or VM', () => {
  it('refuses an edit that drops a direct ref out of the live ceiling, and does not count that holder as a referencing key', async () => {
    const directory = await workspace()
    const adminToken = 'guard-admin'
    const control = await controlPlane(directory, {
      providers: [{ id: 'p1', baseUrl: 'http://127.0.0.1:1/v1' }],
      models: [
        { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
        { id: 'chat2', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
        { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'p1' }] },
      ],
      virtualModels: [
        { id: 'grp_a', models: [{ model: 'chat', providers: ['p1'] }] },
        { id: 'grp_b', models: [{ model: 'chat2', providers: ['p1'] }] },
      ],
    }, adminToken)

    const headers = adminHeaders(adminToken)
    // A direct pair only: this key holds no VM ref, so it is not a referencing
    // key for the per-VM guard (Q46). The live ceiling is what binds it.
    const direct = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'direct',
        principalId: 'admin',
        models: ['p1/chat'],
        operations: ['chat:complete'],
      }),
    })
    expect(direct.status).toBe(200)

    // Replace grp_a's only model: the direct ref `p1/chat` is no longer in the
    // catalogue ceiling, so the key would resolve to nothing. The write is
    // refused by the **total** guard (the per-VM guard has no row for this key)
    // before any generation is signed.
    const refused = await fetch(`${control.base}/admin/api/admin/registry/virtual-models/grp_a`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ models: [{ model: 'embed' }] }),
    })
    expect(refused.status).toBe(400)
    const body = await refused.json() as { error: { code: string; details: { code: string } } }
    expect(body.error).toMatchObject({ code: 'invalid_request', details: { code: 'empty_key_models' } })

    // The refusal left the published generation untouched.
    const bundle = await fetch(`${control.base}/admin/api/admin/registry/bundle`, { headers })
    expect(bundle.status).toBe(200)
    expect(await bundle.json()).toMatchObject({ generation: 1 })
  })

  it('refuses an edit that leaves a referenced VM with no operation the key holds, even when the key has another VM', async () => {
    const directory = await workspace()
    const adminToken = 'per-vm-admin'
    const control = await controlPlane(directory, {
      providers: [{ id: 'p1', baseUrl: 'http://127.0.0.1:1/v1' }],
      models: [
        { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
        { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'p1' }] },
        { id: 'rerank', capabilities: ['rerank'], targets: [{ provider: 'p1' }] },
      ],
      virtualModels: [
        { id: 'v_chat', models: [{ model: 'chat', providers: ['p1'] }] },
        { id: 'v_embed', models: [{ model: 'embed', providers: ['p1'] }] },
        { id: 'v_unused', models: [{ model: 'chat', providers: ['p1'] }] },
      ],
    }, adminToken)

    const headers = adminHeaders(adminToken)
    const issued = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'two-vms',
        principalId: 'admin',
        virtualModels: ['v_chat', 'v_embed'],
        operations: ['chat:complete', 'embeddings:create'],
      }),
    })
    expect(issued.status).toBe(200)

    // v_embed keeps a pair (p1/rerank) but supports neither of the key's
    // operations. The key's total is still healthy — v_chat keeps
    // `chat:complete` — so only the **per-VM** guard can refuse this (Q47/Q48).
    const refused = await fetch(`${control.base}/admin/api/admin/registry/virtual-models/v_embed`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ models: [{ model: 'rerank' }] }),
    })
    expect(refused.status).toBe(400)
    const body = await refused.json() as { error: { code: string; details: { code: string } } }
    expect(body.error).toMatchObject({
      code: 'invalid_request',
      details: { code: 'empty_virtual_model_operations' },
    })
    const bundle = await fetch(`${control.base}/admin/api/admin/registry/bundle`, { headers })
    expect(await bundle.json()).toMatchObject({ generation: 1 })

    // The same shape of edit is allowed for a VM no key references: the guard
    // is about references, not about the edit.
    const allowed = await fetch(`${control.base}/admin/api/admin/registry/virtual-models/v_unused`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ models: [{ model: 'rerank' }] }),
    })
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ accepted: true, generation: 2 })
  })

  it('refuses to delete a referenced virtual model, and treats a direct-pair holder as unreferencing', async () => {
    const directory = await workspace()
    const adminToken = 'delete-admin'
    const control = await controlPlane(directory, {
      providers: [{ id: 'p1', baseUrl: 'http://127.0.0.1:1/v1' }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
      virtualModels: [
        { id: 'v_chat', models: [{ model: 'chat', providers: ['p1'] }] },
        { id: 'v_keep', models: [{ model: 'chat', providers: ['p1'] }] },
      ],
    }, adminToken)

    const headers = adminHeaders(adminToken)
    const holder = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'holder',
        principalId: 'admin',
        virtualModels: ['v_chat'],
        operations: ['chat:complete'],
      }),
    })
    expect(holder.status).toBe(200)
    const pinned = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'pinned',
        principalId: 'admin',
        models: ['p1/chat'],
        operations: ['chat:complete'],
      }),
    })
    expect(pinned.status).toBe(200)

    // A delete is refused while a key holds the ref; `disabled` is the stop.
    const refused = await fetch(`${control.base}/admin/api/admin/registry/virtual-models/v_chat`, {
      method: 'DELETE',
      headers,
    })
    expect(refused.status).toBe(400)
    const body = await refused.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error).toMatchObject({
      code: 'invalid_request',
      details: { code: 'virtual_model_referenced', count: 1 },
    })

    // `v_keep` is referenced by nobody: the direct-pair holder is a `model`
    // row, not a `virtual_model` row (Q46). The delete succeeds, and the direct
    // ref still resolves because `v_chat` declares the pair too.
    const deleted = await fetch(`${control.base}/admin/api/admin/registry/virtual-models/v_keep`, {
      method: 'DELETE',
      headers,
    })
    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toMatchObject({ accepted: true, generation: 2, deleted: true })
    // The write staged a bundle draft; the read route projects the active
    // generation, so the operator must activate before the deletion is live.
    await activateLatestDraft(control.base, adminToken, 1)
    const bundle = await fetch(`${control.base}/admin/api/admin/registry/bundle`, { headers })
    const published = await bundle.json() as { generation: number; virtualModels: Array<{ id: string }> }
    expect(published.generation).toBe(2)
    expect(published.virtualModels.map(entry => entry.id)).toEqual(['v_chat'])
  })

  it('answers the retired group API paths with 410 and names the replacement', async () => {
    const directory = await workspace()
    const adminToken = 'retired-admin'
    const control = await controlPlane(directory, {
      providers: [{ id: 'p1', baseUrl: 'http://127.0.0.1:1/v1' }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
      virtualModels: [{ id: 'v_chat', models: [{ model: 'chat', providers: ['p1'] }] }],
    }, adminToken)
    const headers = adminHeaders(adminToken)

    // A retired path answers before authentication: the path is gone, not the
    // caller's authority over it (v3 §7.1).
    const collection = await fetch(`${control.base}/admin/api/admin/registry/groups`, { headers })
    expect(collection.status).toBe(410)
    expect(await collection.json()).toMatchObject({
      error: {
        code: 'gone',
        details: { replacement: '/admin/registry/virtual-models' },
      },
    })

    const item = await fetch(`${control.base}/admin/api/admin/registry/groups/v_chat`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ models: [{ model: 'chat' }] }),
    })
    expect(item.status).toBe(410)
    expect(await item.json()).toMatchObject({
      error: {
        code: 'gone',
        details: { replacement: '/admin/registry/virtual-models/v_chat' },
      },
    })

    // The replacement path is the live one.
    const listed = await fetch(`${control.base}/admin/api/admin/registry/virtual-models`, { headers })
    expect(listed.status).toBe(200)
  })

  it('refuses to issue a key with no model or no operation', async () => {
    const directory = await workspace()
    const adminToken = 'issue-admin'
    const control = await controlPlane(directory, {
      providers: [{ id: 'p1', baseUrl: 'http://127.0.0.1:1/v1' }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1'] }] }],
    }, adminToken)
    const headers = adminHeaders(adminToken)

    const noModel = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'no-model', principalId: 'admin', operations: ['chat:complete'] }),
    })
    expect(noModel.status).toBe(400)
    expect((await noModel.json() as { error: { message: string } }).error.message).toContain('at least one model')

    const noOperation = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'no-operation', principalId: 'admin', virtualModels: ['grp_chat'], operations: [] }),
    })
    expect(noOperation.status).toBe(400)
    expect((await noOperation.json() as { error: { message: string } }).error.message).toContain('at least one operation')
  })
})
