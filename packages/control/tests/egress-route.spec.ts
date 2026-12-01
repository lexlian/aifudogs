// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import { AuditChain, toNdjson } from '@aifudogs/gateway-audit'
import type { AuditEvent } from '@aifudogs/gateway-audit'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  FileAuditChainSource,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest, EgressChainSource } from '@aifudogs/gateway-control'

const signer = createHmacSigner('test-secret')
const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

/** The policy: an admin, an auditor with audit:read, and a department operator. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'auditor', actions: ['session:read', 'audit:read', 'audit:verify', 'org:read'], resources: ['*'] },
      { name: 'operator', actions: ['session:read', 'org:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'auditor@acme', role: 'auditor', scope: 'acme' },
      { principalId: 'dept@acme', role: 'operator', scope: 'acme/eng' },
    ],
    denies: [],
    abac: [],
  }
}

/** A blocked request with the credential the key filter reads. */
function blocked(requestId: string): AuditEvent {
  return {
    type: 'inference.request',
    actor: 'alice',
    action: 'chat:complete',
    target: 'gpt-4o',
    requestId,
    orgId: 'acme',
    outcome: 'deny',
    metadata: {
      keyId: 'key-a',
      guardrail: {
        mode: 'block',
        action: 'block',
        surface: 'egressGuard',
        layer: 1,
        ruleIds: ['pii.email'],
        hits: [{ ruleId: 'pii.email', category: 'pii', surface: 'egressGuard', layer: 1, matches: 1 }],
        redactions: 0,
        policyVersion: 'rules-v1:test',
        terminated: true,
      },
    },
  }
}

/** An API over a store, with an optional egress seam or evidence chain. */
async function build(options: { readonly egress?: boolean; readonly evidence?: boolean } = {}): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  directory: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'afd-egress-route-'))
  directories.push(directory)
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const bundle = compilePolicyBundle(1, document(), signer)
  const policy = await PolicyEvaluator.create(bundle, { signer })
  const sessions = new MemorySessionStore()

  const chain = new AuditChain({ clock: () => new Date(Date.UTC(2026, 10, 17, 9, 0, 0)) })
  chain.append(blocked('req_1'))
  const ledgerPath = join(directory, 'audit.ndjson')
  await writeFile(ledgerPath, toNdjson(chain.records()))
  const source: EgressChainSource = {
    chainId: 'inference',
    records: async function* () { yield* chain.records() },
  }

  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    ...(options.egress === true ? { egress: () => source } : {}),
    ...(options.evidence === true
      ? {
        auditEvidence: {
          chains: new Map([['inference', new FileAuditChainSource({
            chainId: 'inference',
            ledger: ledgerPath,
            anchors: join(directory, 'anchors.ndjson'),
          })]]),
          defaultChainId: 'inference',
        },
      }
      : {}),
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions, directory }
}

/** Mint a session for a principal. */
async function session(sessions: MemorySessionStore, principalId: string): Promise<string> {
  const minted = await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })
  return minted.token
}

/** A request with a session bearer. */
function request(token: string | undefined, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/egress',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

describe('GET /admin/egress', () => {
  it('answers not_configured when no chain is attached', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token))
    expect(response.status).toBe(501)
    expect((response.body as { error: { code: string } }).error.code).toBe('not_configured')
  })

  it('requires audit:read and a credential', async () => {
    const { api, sessions } = await build({ egress: true })
    expect((await api.handle(request(undefined))).status).toBe(401)
    const operator = await session(sessions, 'dept@acme')
    const refused = await api.handle(request(operator))
    expect(refused.status).toBe(403)
    const auditor = await session(sessions, 'auditor@acme')
    expect((await api.handle(request(auditor))).status).toBe(200)
  })

  it('filters by status and key through the route', async () => {
    const { api, sessions } = await build({ egress: true })
    const token = await session(sessions, 'auditor@acme')
    const all = await api.handle(request(token))
    expect(all.status).toBe(200)
    expect((all.body as { matched: number }).matched).toBe(1)

    const blockedPage = await api.handle(request(token, { query: { status: 'blocked' } }))
    expect((blockedPage.body as { matched: number }).matched).toBe(1)
    const cleanPage = await api.handle(request(token, { query: { status: 'clean' } }))
    expect((cleanPage.body as { matched: number }).matched).toBe(0)
    const keyed = await api.handle(request(token, { query: { key: 'key-a' } }))
    expect((keyed.body as { matched: number }).matched).toBe(1)
    const miss = await api.handle(request(token, { query: { key: 'key-z' } }))
    expect((miss.body as { matched: number }).matched).toBe(0)
  })

  it('refuses a malformed filter as a client error', async () => {
    const { api, sessions } = await build({ egress: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { query: { status: 'blockd' } }))
    expect(response.status).toBe(400)
    expect((response.body as { error: { code: string } }).error.code).toBe('invalid_request')
  })

  it('falls back to the configured audit-evidence chain', async () => {
    const { api, sessions } = await build({ evidence: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token))
    expect(response.status).toBe(200)
    expect((response.body as { chainId: string }).chainId).toBe('inference')
  })
})

describe('GET /admin/egress/:seq', () => {
  it('reads one decision with its record', async () => {
    const { api, sessions } = await build({ egress: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { path: '/admin/egress/1' }))
    expect(response.status).toBe(200)
    const body = response.body as {
      chainId: string
      entry: { requestId: string; status: string; guardrail: { ruleIds: string[] } }
      record: { seq: number }
    }
    expect(body.chainId).toBe('inference')
    expect(body.entry.requestId).toBe('req_1')
    expect(body.entry.status).toBe('blocked')
    expect(body.entry.guardrail.ruleIds).toEqual(['pii.email'])
    expect(body.record.seq).toBe(1)
  })

  it('answers 404 for a position that is not an egress result', async () => {
    const { api, sessions } = await build({ egress: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { path: '/admin/egress/99' }))
    expect(response.status).toBe(404)
  })

  it('answers 400 for a malformed position', async () => {
    const { api, sessions } = await build({ egress: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { path: '/admin/egress/zero' }))
    expect(response.status).toBe(400)
  })
})
