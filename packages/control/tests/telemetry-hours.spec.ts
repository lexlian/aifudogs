// SPDX-License-Identifier: Apache-2.0
/**
 * Persisted request-path telemetry.
 *
 * The store's hour table is the durable half of the 1d/1w windows: one row per
 * (org, hour, phase), upserted by the data plane and pruned to the configured
 * retention. The admin routes are the transport; they reuse existing
 * capabilities rather than inventing a grant a deployment must learn.
 */

import { describe, expect, it } from 'vitest'
import { createHmacSigner as pluginSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest } from '@aifudogs/gateway-control'
import type { TelemetryHourRow } from '../src/store.ts'

const signer = pluginSigner('telemetry-hours-test')

/** Roles: a writer has only usage:write, a reader only policy:read. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'writer', actions: ['usage:write'], resources: ['*'] },
      { name: 'reader', actions: ['policy:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'writer@acme', role: 'writer', scope: 'acme' },
      { principalId: 'reader@acme', role: 'reader', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

/** Two hours; the first carries two phases. */
function rows(): TelemetryHourRow[] {
  return [
    {
      hourStart: '2026-11-17T10:00:00.000Z',
      phases: {
        auth: { entered: 5, refused: 1, faults: 0 },
        route: { entered: 4, refused: 0, faults: 2 },
      },
    },
    {
      hourStart: '2026-11-17T11:00:00.000Z',
      phases: { auth: { entered: 7, refused: 2, faults: 1 } },
    },
  ]
}

/** An API/store harness over an in-memory database. */
async function build(options: { hourBuckets?: number } = {}) {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database, {
    now: () => new Date('2026-11-18T12:00:00.000Z'),
    ...(options.hourBuckets === undefined ? {} : { telemetryHourBuckets: options.hourBuckets }),
  })
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, store, sessions, database }
}

/** A request with a session bearer. */
function request(token: string | undefined, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/telemetry/hours',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

/** Mint a session for a principal named in the policy above. */
async function session(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

describe('the telemetry hour store', () => {
  it('upserts per (hour, phase) and returns hours grouped for the producer', async () => {
    const { store, database } = await build()
    try {
      const scope = { orgId: 'acme' }
      const input = rows()
      expect(await store.saveTelemetryHours(scope, input)).toEqual({ accepted: 3 })
      expect(await store.loadTelemetryHours(scope)).toEqual(input)

      // A retry posts the same hours: the upsert replaces, never doubles.
      expect(await store.saveTelemetryHours(scope, input)).toEqual({ accepted: 3 })
      expect(await store.loadTelemetryHours(scope)).toEqual(input)

      // A later tally for one phase leaves its sibling phase alone.
      await store.saveTelemetryHours(scope, [{
        hourStart: '2026-11-17T10:00:00.000Z',
        phases: { auth: { entered: 9, refused: 0, faults: 0 } },
      }])
      const after = await store.loadTelemetryHours(scope)
      expect(after[0]?.phases.auth).toEqual({ entered: 9, refused: 0, faults: 0 })
      expect(after[0]?.phases.route).toEqual({ entered: 4, refused: 0, faults: 2 })
      expect(after[1]?.phases.auth).toEqual({ entered: 7, refused: 2, faults: 1 })
    } finally {
      await database.close()
    }
  })

  it('round-trips the cache and compression counters beside phase rows', async () => {
    const { store, database } = await build()
    try {
      const scope = { orgId: 'acme' }
      const input: TelemetryHourRow[] = [{
        hourStart: '2026-11-17T11:00:00.000Z',
        phases: { auth: { entered: 7, refused: 2, faults: 1 } },
        kpis: {
          cache: { hits: 12, misses: 3, l1Hits: 4, l1Misses: 5 },
          compression: {
            requests: 9, applied: 7, skipped: 1, degraded: 1,
            tokensBefore: 1000, tokensAfter: 700,
          },
        },
      }]
      await store.saveTelemetryHours(scope, input)
      expect(await store.loadTelemetryHours(scope)).toEqual(input)
      expect((await store.loadTelemetryHours(scope, '2026-11-17T11:00:00.000Z'))[0]?.kpis?.cache?.hits).toBe(12)
    } finally {
      await database.close()
    }
  })

  it('prunes to the hour retention and honours the since bound', async () => {
    const { store, database } = await build({ hourBuckets: 2 })
    try {
      const scope = { orgId: 'acme' }
      // The clock is 2026-11-18T12:00; two hours retain 10:00 and 11:00.
      await store.saveTelemetryHours(scope, [
        { hourStart: '2026-11-18T09:00:00.000Z', phases: { auth: { entered: 1, refused: 0, faults: 0 } } },
        { hourStart: '2026-11-18T10:00:00.000Z', phases: { auth: { entered: 2, refused: 0, faults: 0 } } },
        { hourStart: '2026-11-18T11:00:00.000Z', phases: { auth: { entered: 3, refused: 0, faults: 0 } } },
      ])
      expect((await store.loadTelemetryHours(scope)).map(row => row.hourStart))
        .toEqual(['2026-11-18T10:00:00.000Z', '2026-11-18T11:00:00.000Z'])
      expect((await store.loadTelemetryHours(scope, '2026-11-18T11:00:00.000Z')).map(row => row.hourStart))
        .toEqual(['2026-11-18T11:00:00.000Z'])
      // Another tenant's rows are invisible.
      expect(await store.loadTelemetryHours({ orgId: 'globex' })).toEqual([])
    } finally {
      await database.close()
    }
  })
})

describe('the telemetry hour routes', () => {
  it('posts idempotently and reads the grouped shape', async () => {
    const { api, sessions, database } = await build()
    try {
      const token = await session(sessions, 'admin@acme')
      const input = rows()
      const post = await api.handle(request(token, { method: 'POST', body: { hours: input } }))
      expect(post.status).toBe(200)
      expect(post.body).toEqual({ accepted: 3 })

      const again = await api.handle(request(token, { method: 'POST', body: { hours: input } }))
      expect(again.body).toEqual({ accepted: 3 })

      const read = await api.handle(request(token))
      expect(read.status).toBe(200)
      expect(read.body).toEqual({ hours: input })

      const bounded = await api.handle(request(token, { query: { since: '2026-11-17T11:00:00.000Z' } }))
      expect(bounded.body).toEqual({ hours: [input[1]] })
    } finally {
      await database.close()
    }
  })

  it('keeps the KPI fields through the admin routes', async () => {
    const { api, sessions, database } = await build()
    try {
      const token = await session(sessions, 'admin@acme')
      const row: TelemetryHourRow = {
        hourStart: '2026-11-17T11:00:00.000Z',
        phases: { auth: { entered: 7, refused: 2, faults: 1 } },
        kpis: { cache: { hits: 3, misses: 1, l1Hits: 2, l1Misses: 0 } },
      }
      expect((await api.handle(request(token, { method: 'POST', body: { hours: [row] } }))).status).toBe(200)
      expect((await api.handle(request(token))).body).toEqual({ hours: [row] })
      const bad = await api.handle(request(token, {
        method: 'POST',
        body: { hours: [{ ...row, kpis: { cache: { hits: -1 } } }] },
      }))
      expect(bad.status).toBe(400)
    } finally {
      await database.close()
    }
  })

  it('gates write on usage:write and read on policy:read', async () => {
    const { api, sessions, database } = await build()
    try {
      const writer = await session(sessions, 'writer@acme')
      const reader = await session(sessions, 'reader@acme')
      const body = { hours: [rows()[0]!] }

      expect((await api.handle(request(undefined))).status).toBe(401)
      expect((await api.handle(request(writer, { method: 'POST', body }))).status).toBe(200)
      expect((await api.handle(request(reader, { method: 'POST', body }))).status).toBe(403)
      expect((await api.handle(request(reader))).status).toBe(200)
      expect((await api.handle(request(writer))).status).toBe(403)
    } finally {
      await database.close()
    }
  })

  it('bounds and validates the batch before it reaches the store', async () => {
    const { api, sessions, database } = await build()
    try {
      const token = await session(sessions, 'admin@acme')
      const post = (body: unknown) => api.handle(request(token, { method: 'POST', body }))
      const errorOf = (response: { body: unknown }): { message?: string } =>
        (response.body as { error?: { message?: string } }).error ?? {}

      expect((await post({})).status).toBe(400)
      expect(errorOf(await post({ hours: 'no' })).message).toContain('hours array')
      const tooLarge = await post({ hours: Array.from({ length: 1_001 }, () => rows()[0]) })
      expect(tooLarge.status).toBe(400)
      expect(errorOf(tooLarge).message).toContain('at most 1000 hours')
      const badHour = await post({ hours: [{ hourStart: 'not-a-date', phases: {} }] })
      expect(badHour.status).toBe(400)
      expect(errorOf(badHour).message).toContain('ISO 8601')
      const badCount = await post({
        hours: [{ hourStart: '2026-11-17T10:00:00.000Z', phases: { auth: { entered: -1, refused: 0, faults: 0 } } }],
      })
      expect(badCount.status).toBe(400)
      expect(errorOf(badCount).message).toContain('non-negative integer')
    } finally {
      await database.close()
    }
  })
})
