// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { AuditChain } from '@aifudogs/gateway-audit'
import type { AuditEvent, AuditRecord } from '@aifudogs/gateway-audit'
import {
  egressStatusOf,
  parseEgressQuery,
  readEgress,
  searchEgress,
} from '../src/egress.ts'
import type { EgressChainSource } from '../src/egress.ts'

/** One guardrail decision as the audit record stores it. */
function guardrail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'monitor',
    action: 'allow',
    surface: 'egressGuard',
    layer: 1,
    ruleIds: [],
    hits: [],
    redactions: 0,
    policyVersion: 'rules-v1:test',
    terminated: false,
    ...overrides,
  }
}

/** One hit, as the record stores it. */
function hit(ruleId: string, category: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ruleId, category, surface: 'egressGuard', layer: 1, matches: 1, ...overrides }
}

/** Build the chain the tests query. */
function fixture(): { readonly source: EgressChainSource; readonly records: readonly AuditRecord[] } {
  let tick = 0
  const chain = new AuditChain({ clock: () => new Date(Date.UTC(2026, 10, 17, 9, 0, tick++)) })
  const append = (event: AuditEvent, mode: 'metadata_only' | 'full_payload' = 'metadata_only'): void => {
    chain.append(event, mode)
  }

  // 1 — a blocked PII email, full payload so the text is searchable.
  append({
    type: 'inference.request',
    actor: 'alice',
    action: 'chat:complete',
    target: 'gpt-4o',
    requestId: 'req_1',
    orgId: 'acme',
    outcome: 'deny',
    metadata: {
      keyId: 'key-a',
      servedModel: 'gpt-4o',
      provider: 'openai',
      guardrail: guardrail({
        mode: 'block',
        action: 'block',
        ruleIds: ['pii.email'],
        hits: [hit('pii.email', 'pii', { matches: 2 })],
        terminated: true,
      }),
    },
    input: 'email me at alice@example.com',
  }, 'full_payload')

  // 2 — a monitored secret in the request body.
  append({
    type: 'inference.request',
    actor: 'bob',
    action: 'chat:complete',
    target: 'claude-3',
    requestId: 'req_2',
    orgId: 'acme',
    outcome: 'allow',
    metadata: {
      keyId: 'key-b',
      servedModel: 'claude-3',
      provider: 'anthropic',
      guardrail: guardrail({
        ruleIds: ['secret.aws-access-key'],
        hits: [hit('secret.aws-access-key', 'secret')],
      }),
    },
    input: 'AKIAIOSFODNN7EXAMPLE',
  })

  // 3 — a revised streamed phone number.
  append({
    type: 'inference.request',
    actor: 'alice',
    action: 'chat:complete',
    target: 'gpt-4o',
    requestId: 'req_3',
    orgId: 'acme',
    outcome: 'allow',
    metadata: {
      keyId: 'key-a',
      servedModel: 'gpt-4o',
      provider: 'openai',
      guardrail: guardrail({
        mode: 'revise',
        action: 'revise',
        surface: 'streamChunk',
        ruleIds: ['pii.phone-nanp'],
        hits: [hit('pii.phone-nanp', 'pii', { surface: 'streamChunk', channel: 'text' })],
        redactions: 1,
      }),
    },
  })

  // 4 — a clean scan.
  append({
    type: 'inference.request',
    actor: 'carol',
    action: 'chat:complete',
    target: 'gpt-4o-mini',
    requestId: 'req_4',
    orgId: 'acme',
    outcome: 'allow',
    metadata: { keyId: 'key-c', servedModel: 'gpt-4o-mini', guardrail: guardrail() },
  })

  // 5 — another tenant's blocked request; never visible to acme.
  append({
    type: 'inference.request',
    actor: 'mallory',
    action: 'chat:complete',
    target: 'gpt-4o',
    requestId: 'req_5',
    orgId: 'other',
    outcome: 'deny',
    metadata: {
      keyId: 'key-x',
      guardrail: guardrail({ mode: 'block', action: 'block', ruleIds: ['pii.email'], terminated: true }),
    },
    input: 'alice@example.com',
  }, 'full_payload')

  // 6 — a degraded, fail-closed block.
  append({
    type: 'inference.request',
    actor: 'dave',
    action: 'chat:complete',
    target: 'claude-3',
    requestId: 'req_6',
    orgId: 'acme',
    outcome: 'deny',
    metadata: {
      keyId: 'key-d',
      servedModel: 'claude-3',
      guardrail: guardrail({
        mode: 'block',
        action: 'block',
        ruleIds: ['secret.aws-access-key'],
        hits: [hit('secret.aws-access-key', 'secret')],
        terminated: true,
        degraded: true,
      }),
    },
  })

  // Not an egress result: no guardrail decision.
  append({
    type: 'inference.request',
    actor: 'erin',
    action: 'models:list',
    target: 'gpt-4o',
    requestId: 'req_7',
    orgId: 'acme',
    outcome: 'allow',
    metadata: {},
  })

  return {
    records: chain.records(),
    source: {
      chainId: 'inference',
      records: async function* () { yield* chain.records() },
    },
  }
}

/** The sequence numbers a page returned. */
function seqs(page: Awaited<ReturnType<typeof searchEgress>>): number[] {
  return page.entries.map(entry => entry.seq)
}

describe('the egress search', () => {
  it('derives the four statuses from the decision, not the HTTP outcome', () => {
    expect(egressStatusOf({
      mode: 'block', action: 'block', surface: 'egressGuard', layer: 1,
      ruleIds: ['pii.email'], hits: [], redactions: 0, policyVersion: 'v', terminated: true,
    })).toBe('blocked')
    expect(egressStatusOf({
      mode: 'revise', action: 'revise', surface: 'egressGuard', layer: 1,
      ruleIds: ['pii.email'], hits: [], redactions: 1, policyVersion: 'v', terminated: false,
    })).toBe('revised')
    expect(egressStatusOf({
      mode: 'monitor', action: 'allow', surface: 'egressGuard', layer: 1,
      ruleIds: ['pii.email'], hits: [], redactions: 0, policyVersion: 'v', terminated: false,
    })).toBe('monitored')
    expect(egressStatusOf({
      mode: 'monitor', action: 'allow', surface: 'egressGuard', layer: 1,
      ruleIds: [], hits: [], redactions: 0, policyVersion: 'v', terminated: false,
    })).toBe('clean')
  })

  it('returns the newest first, counts the walk, and hides other tenants', async () => {
    const { source } = fixture()
    const page = await searchEgress(source, parseEgressQuery({}), 'acme')
    expect(page.chainId).toBe('inference')
    expect(seqs(page)).toEqual([6, 4, 3, 2, 1])
    expect(page.matched).toBe(5)
    // Seven records: six egress rows plus the models:list record, which is not
    // an egress result; the other tenant's row is scanned and never matched.
    expect(page.scanned).toBe(7)
    expect(page.more).toBe(false)
  })

  it('pages over the newest matches without materialising the chain', async () => {
    const { source } = fixture()
    const first = await searchEgress(source, parseEgressQuery({ limit: '2' }), 'acme')
    expect(seqs(first)).toEqual([6, 4])
    expect(first.more).toBe(true)
    const second = await searchEgress(source, parseEgressQuery({ limit: '2', offset: '2' }), 'acme')
    expect(seqs(second)).toEqual([3, 2])
    const last = await searchEgress(source, parseEgressQuery({ limit: '2', offset: '4' }), 'acme')
    expect(seqs(last)).toEqual([1])
    expect(last.more).toBe(false)
  })

  it('filters by status, key, model, rule, surface and degraded', async () => {
    const { source } = fixture()
    const query = (raw: Record<string, string>) => searchEgress(source, parseEgressQuery(raw), 'acme')
    expect(seqs(await query({ status: 'blocked' }))).toEqual([6, 1])
    expect(seqs(await query({ status: 'revised,monitored' }))).toEqual([3, 2])
    expect(seqs(await query({ key: 'key-a' }))).toEqual([3, 1])
    expect(seqs(await query({ model: 'claude-3' }))).toEqual([6, 2])
    expect(seqs(await query({ rule: 'pii.email' }))).toEqual([1])
    expect(seqs(await query({ surface: 'streamChunk' }))).toEqual([3])
    expect(seqs(await query({ degraded: 'true' }))).toEqual([6])
  })

  it('matches every free-text term across the record fields', async () => {
    const { source } = fixture()
    const query = (q: string) => searchEgress(source, parseEgressQuery({ q }), 'acme')
    // Actor and rule are different fields; both terms must match the row.
    expect(seqs(await query('alice pii.email'))).toEqual([1])
    expect(seqs(await query('bob secret.aws-access-key'))).toEqual([2])
    // A term that only one field carries still matches.
    expect(seqs(await query('anthropic'))).toEqual([2])
    // Metadata keys are not searchable, only values.
    expect(seqs(await query('ruleIds'))).toEqual([])
  })

  it('searches the prompt only when the record retained it', async () => {
    const { source } = fixture()
    // req_1 was written in full_payload, req_5 in another tenant; req_2 and
    // req_3 were metadata_only, so their text is a hash, not searchable.
    expect(seqs(await searchEgress(source, parseEgressQuery({ q: 'alice@example.com' }), 'acme'))).toEqual([1])
  })

  it('applies a half-open time window', async () => {
    const { source, records } = fixture()
    const third = records[2]!.at
    const page = await searchEgress(source, parseEgressQuery({ since: third }), 'acme')
    expect(seqs(page)).toEqual([6, 4, 3])
    const before = await searchEgress(source, parseEgressQuery({ until: third }), 'acme')
    expect(seqs(before)).toEqual([2, 1])
  })

  it('reads one record for its tenant only', async () => {
    const { source } = fixture()
    const detail = await readEgress(source, 'acme', 1)
    expect(detail?.entry.requestId).toBe('req_1')
    expect(detail?.entry.guardrail.hits[0]?.matches).toBe(2)
    expect(detail?.record.event.input).toBe('email me at alice@example.com')
    expect(await readEgress(source, 'other', 1)).toBeUndefined()
    expect(await readEgress(source, 'acme', 7)).toBeUndefined()
    expect(await readEgress(source, 'acme', 999)).toBeUndefined()
  })

  it('refuses malformed queries instead of silently ignoring them', () => {
    expect(() => parseEgressQuery({ status: 'blocked,blockd' })).toThrow(/status must name/)
    expect(() => parseEgressQuery({ since: 'yesterday' })).toThrow(/ISO 8601/)
    expect(() => parseEgressQuery({ since: '2026-11-17T10:00:00Z', until: '2026-11-17T09:00:00Z' }))
      .toThrow(/must not be later/)
    expect(() => parseEgressQuery({ surface: 'request' })).toThrow(/egressGuard or streamChunk/)
    expect(() => parseEgressQuery({ degraded: 'yes' })).toThrow(/true or false/)
    expect(() => parseEgressQuery({ limit: '0' })).toThrow(/limit must be an integer/)
    expect(() => parseEgressQuery({ limit: '201' })).toThrow(/limit must be an integer/)
    expect(() => parseEgressQuery({ offset: '-1' })).toThrow(/offset must be an integer/)
    expect(() => parseEgressQuery({ q: 'x'.repeat(201) })).toThrow(/at most 200/)
  })

  it('normalizes absent and well-formed values', () => {
    expect(parseEgressQuery({})).toEqual({ limit: 50, offset: 0 })
    expect(parseEgressQuery({ q: '  alice  ', status: 'blocked, blocked ,revised', limit: '25' })).toEqual({
      q: 'alice',
      status: ['blocked', 'revised'],
      limit: 25,
      offset: 0,
    })
    expect(parseEgressQuery({ since: '2026-11-17T09:00:00Z' }).since).toBe('2026-11-17T09:00:00.000Z')
  })
})
