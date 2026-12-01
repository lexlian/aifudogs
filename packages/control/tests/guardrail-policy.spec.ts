// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { GatewayBundleApiPort } from '@aifudogs/gateway-control'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import { normalizeGuardrailPolicy } from '@aifudogs/gateway-guardrail'

/**
 * The content-egress guardrail policy: stored by the control plane, served in
 * the signed bundle, edited from the console.
 */

const signer = createHmacSigner('test-secret')

/** An org admin for acme. */
function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/** Build the API over a fresh in-memory store, recording policy changes. */
async function build(options: {
  bundle?: boolean
  distribution?: boolean
  rules?: (rules: readonly { readonly id: string }[]) => void
} = {}): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  changes: () => number
  events: () => readonly string[]
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore()
  let changed = 0
  const events: string[] = []
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
    ...(options.distribution === false ? {} : { onPolicyChanged: async () => { changed++; return { draftVersion: 1 } } }),
    ...(options.rules === undefined ? {} : { onGuardrailRules: options.rules }),
    onEvent: (type: string) => { events.push(type) },
    ...(options.bundle === true
      ? {
        // The guardrail route only needs the port's presence to switch into
        // draft mode; version creation belongs to the composition root's one
        // producer, which is the `changed` counter above in this harness.
        gatewayBundle: {} as GatewayBundleApiPort,
      }
      : {}),
  })
  return { api, sessions, changes: () => changed, events: () => events }
}

/** A request with an admin session. */
async function session(sessions: MemorySessionStore): Promise<string> {
  const minted = await sessions.create({ principalId: 'admin@acme', principalType: 'user', orgId: 'acme', roles: [] })
  return minted.token
}

describe('the content-egress guardrail policy (control plane)', () => {
  it('starts empty: the deployment file policy is in force', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const response = await api.handle({ method: 'GET', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` } })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ orgId: 'acme', policy: null })
  })

  it('stores a valid policy and publishes it in the bundle', async () => {
    const { api, sessions, changes } = await build()
    const token = await session(sessions)
    const body = {
      mode: 'block',
      categories: { pii: 'revise', secret: 'block' },
      tenants: { acme: { mode: 'monitor', categories: { pii: 'block' } } },
      reasoning: { mode: 'block' },
      windowSize: 2048,
    }
    const put = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` }, body })
    expect(put.status).toBe(200)
    expect(changes()).toBe(1)

    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` } })
    expect(get.body).toEqual({ orgId: 'acme', policy: body })
  })

  it('accepts the GET envelope: a GET → PUT → GET round-trip keeps the policy unchanged', async () => {
    const { api, sessions, changes } = await build()
    const token = await session(sessions)
    const headers = { authorization: `Bearer ${token}` }
    const seeded = {
      mode: 'block',
      categories: { pii: 'revise', secret: 'block' },
      reasoning: { mode: 'block' },
      windowSize: 2048,
    } as const
    expect((await api.handle({ method: 'PUT', path: '/admin/guardrail', headers, body: seeded })).status).toBe(200)
    const before = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect(before.body).toEqual({ orgId: 'acme', policy: seeded })

    // The read-modify-write shape: feed the resource straight back.
    const roundTrip = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers, body: before.body })
    expect(roundTrip.status).toBe(200)
    expect(roundTrip.body).toMatchObject({ orgId: 'acme', policy: seeded })

    const after = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect(after.body).toEqual(before.body)
    expect(changes()).toBe(2)
  })

  it('treats the empty GET envelope as a no-op and refuses to clear a stored policy', async () => {
    const { api, sessions, changes } = await build()
    const token = await session(sessions)
    const headers = { authorization: `Bearer ${token}` }

    // Saving an untouched, empty Guardrails screen must not fail and must not
    // stage a version: `policy: null` is the resource's "nothing stored" shape.
    const empty = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect(empty.body).toEqual({ orgId: 'acme', policy: null })
    const noop = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers, body: empty.body })
    expect(noop.status).toBe(200)
    expect(noop.body).toEqual({ orgId: 'acme', policy: null })
    expect(changes()).toBe(0)

    // Once a policy is stored, `null` is an attempted clear, not a read-back.
    const seeded = { mode: 'block' } as const
    expect((await api.handle({ method: 'PUT', path: '/admin/guardrail', headers, body: seeded })).status).toBe(200)
    const clear = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers, body: { orgId: 'acme', policy: null } })
    expect(clear.status).toBe(400)
    expect((clear.body as { error: { details: { field: string } } }).error.details.field).toBe('policy')
    expect(changes()).toBe(1)
    const after = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect(after.body).toEqual({ orgId: 'acme', policy: seeded })
  })

  it('keeps the flat policy form working', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const headers = { authorization: `Bearer ${token}` }
    const put = await api.handle({
      method: 'PUT', path: '/admin/guardrail', headers, body: { mode: 'monitor' },
    })
    expect(put.status).toBe(200)
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect(get.body).toEqual({ orgId: 'acme', policy: { mode: 'monitor' } })
  })

  it('refuses an unknown top-level key instead of storing an empty policy', async () => {
    const { api, sessions, changes } = await build()
    const token = await session(sessions)
    const headers = { authorization: `Bearer ${token}` }

    // A typo used to be ignored, which stored `{}` and disabled the guardrail.
    const typo = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers, body: { mod: 'block' } })
    expect(typo.status).toBe(400)
    expect((typo.body as { error: { code: string; details: { field: string } } }).error)
      .toMatchObject({ code: 'invalid_request', details: { field: 'mod' } })

    // The envelope does not license extra fields either.
    const extra = await api.handle({
      method: 'PUT', path: '/admin/guardrail', headers,
      body: { orgId: 'acme', policy: { mode: 'block' }, draft: true },
    })
    expect(extra.status).toBe(400)

    expect(changes()).toBe(0)
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect(get.body).toEqual({ orgId: 'acme', policy: null })
  })

  it('refuses an envelope whose orgId names another tenant', async () => {
    const { api, sessions, changes } = await build()
    const token = await session(sessions)
    const headers = { authorization: `Bearer ${token}` }
    const put = await api.handle({
      method: 'PUT', path: '/admin/guardrail', headers,
      body: { orgId: 'other', policy: { mode: 'block' } },
    })
    expect(put.status).toBe(400)
    expect(changes()).toBe(0)
  })

  it('refuses the retired `redact` mode and does not store it', async () => {
    const { api, sessions, changes } = await build()
    const token = await session(sessions)
    const put = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` }, body: { mode: 'redact' } })
    expect(put.status).toBe(400)
    expect(changes()).toBe(0)
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` } })
    expect(get.body).toEqual({ orgId: 'acme', policy: null })
  })

  it('refuses `block-and-review` and an ill-formed category', async () => {
    expect(() => normalizeGuardrailPolicy({ mode: 'block-and-review' })).toThrow(/review queue is deferred/)
    expect(() => normalizeGuardrailPolicy({ categories: { 'Vanity Category': 'block' } })).toThrow(/not a detector family name/)
  })

  it('accepts a family the data-plane pack may declare', async () => {
    // The control plane cannot know a data plane's pack, so it validates the
    // shape and lets the data plane report a key no detector produces.
    expect(normalizeGuardrailPolicy({ categories: { credentials: 'block' } }))
      .toEqual({ categories: { credentials: 'block' } })
  })

  it('stages a draft instead of publishing live in bundle mode', async () => {
    // With the signed bundle wired, PUT is a draft write. The
    // guardrail is delivered from deploymentConfig after activation+restart,
    // never by swapping the live policy bundle from this route.
    const { api, sessions, changes, events } = await build({ bundle: true })
    const token = await session(sessions)
    const policy = { mode: 'block', categories: { pii: 'revise' } }
    const put = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` }, body: policy })
    expect(put.status).toBe(200)
    expect(put.body).toMatchObject({ orgId: 'acme', draft: true, policy: { mode: 'block', categories: { pii: 'revise' } } })
    expect(changes()).toBe(1)
    expect(events()).toContain('bundle.guardrail.drafted')
    expect(events()).not.toContain('admin.changed')
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` } })
    expect(get.body).toMatchObject({ policy })
  })

  it('keeps the legacy live publish when no bundle channel is configured', async () => {
    const { api, sessions, changes, events } = await build()
    const token = await session(sessions)
    const put = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` }, body: { mode: 'monitor' } })
    expect(put.status).toBe(200)
    expect((put.body as { draft?: boolean }).draft).toBeUndefined()
    expect(changes()).toBe(1)
    expect(events()).toContain('admin.changed')
    expect(events()).not.toContain('bundle.guardrail.drafted')
  })

  it('refuses a saved edit with 501 when no distribution seam is wired', async () => {
    const { api, sessions, changes } = await build({ distribution: false })
    const token = await session(sessions)
    const put = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` }, body: { mode: 'block' } })
    expect(put.status).toBe(501)
    expect((put.body as { error: { code: string } }).error.code).toBe('not_configured')
    expect(changes()).toBe(0)
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` } })
    // The refusal happens after validation, so a refused edit leaves no draft.
    expect(get.body).toEqual({ orgId: 'acme', policy: null })
  })

  // A caller-defined rule is stored next to the mode matrix and handed to
  // the composition root's runtime merge seam. The named sentinel is data, and
  // the decision it produces is a real guardrail hit, not an injected record.
  it('stores a custom sentinel rule alongside category modes and merges it at runtime', async () => {
    const merged: readonly { readonly id: string }[][] = []
    const { api, sessions } = await build({ rules: rules => { merged.push(rules) } })
    const token = await session(sessions)
    const body = {
      mode: 'block',
      categories: { pii: 'revise', secret: 'block' },
      rules: [{
        id: 'e2e.block-me', surface: 'egressGuard', match: 'E2E_BLOCK_ME',
        action: 'block', enabled: true, category: 'custom',
      }],
    }
    const put = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` }, body })
    expect(put.status).toBe(200)
    expect(put.body).toMatchObject({
      customRules: { count: 1, runtimeMerged: true },
      policy: {
        mode: 'block',
        categories: { pii: 'revise', secret: 'block' },
        rules: [{ id: 'e2e.block-me', action: 'block', enabled: true }],
      },
    })
    expect(merged).toHaveLength(1)
    expect(merged[0]?.[0]?.id).toBe('e2e.block-me')
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers: { authorization: `Bearer ${token}` } })
    expect(get.body).toMatchObject({ policy: { categories: { secret: 'block' }, rules: [{ match: 'E2E_BLOCK_ME' }] } })
  })

  it('keeps stored rules when only the mode matrix is edited, and clears them on an explicit empty list', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const headers = { authorization: `Bearer ${token}` }
    const seed = await api.handle({
      method: 'PUT', path: '/admin/guardrail', headers,
      body: { mode: 'monitor', rules: [{ id: 'e2e.block-me', match: 'E2E_BLOCK_ME', action: 'block' }] },
    })
    expect(seed.status).toBe(200)
    const modes = await api.handle({
      method: 'PUT', path: '/admin/guardrail', headers,
      body: { mode: 'block', categories: { pii: 'revise' } },
    })
    expect(modes.status).toBe(200)
    expect((modes.body as { policy: { rules: readonly unknown[]; mode: string } }).policy).toMatchObject({
      mode: 'block', categories: { pii: 'revise' }, rules: [{ id: 'e2e.block-me' }],
    })
    const cleared = await api.handle({
      method: 'PUT', path: '/admin/guardrail', headers, body: { mode: 'block', rules: [] },
    })
    expect(cleared.status).toBe(200)
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect((get.body as { policy: { rules?: unknown } }).policy.rules).toEqual([])
  })

  it('refuses a rule that shadows a shipped detector, duplicates an id, or names a retired action', async () => {
    const { api, sessions, changes } = await build()
    const token = await session(sessions)
    const headers = { authorization: `Bearer ${token}` }
    const cases: readonly (readonly unknown[])[] = [
      [{ id: 'pii.email', match: 'E2E_BLOCK_ME', action: 'block' }],
      [{ id: 'E2E-CAPS', match: 'x', action: 'block' }],
      [{ id: 'e2e.one', match: 'x', action: 'block' }, { id: 'e2e.one', match: 'y', action: 'block' }],
      [{ id: 'e2e.retired', match: 'x', action: 'redact' }],
      [{ id: 'e2e.bad-surface', match: 'x', action: 'block', surface: 'authorize' }],
    ]
    for (const [index, rules] of cases.entries()) {
      const put = await api.handle({ method: 'PUT', path: '/admin/guardrail', headers, body: { mode: 'block', rules } })
      expect(put.status, `case ${index}`).toBe(400)
    }
    expect(changes()).toBe(0)
    const get = await api.handle({ method: 'GET', path: '/admin/guardrail', headers })
    expect(get.body).toEqual({ orgId: 'acme', policy: null })
  })
})
