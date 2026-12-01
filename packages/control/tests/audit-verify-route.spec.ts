// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  AuditChain,
  JsonlAnchorStore,
  publishCheckpoint,
  toNdjson,
} from '@aifudogs/gateway-audit'
import type { AuditEvent } from '@aifudogs/gateway-audit'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  FileAuditChainSource,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest } from '@aifudogs/gateway-control'

const signer = createHmacSigner('test-secret')
const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

/** The policy document: an auditor, an org admin, and a department admin. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'operator', actions: ['session:read', 'org:read', 'org:write'], resources: ['*'] },
      { name: 'auditor', actions: ['session:read', 'audit:read', 'audit:verify', 'org:read'], resources: ['*'] },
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

/** A request with a session bearer. */
function request(token: string | undefined, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/org',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

/** An event that survives both logging modes. */
function event(index: number): AuditEvent {
  return {
    type: 'request.completed',
    actor: `u.${index}`,
    action: 'chat.complete',
    requestId: `req_${index}`,
    at: new Date(Date.UTC(2026, 10, 12, 0, 0, index)).toISOString(),
  }
}

/** An API over a store, with an optional audit evidence seam. */
async function build(options: { readonly verify?: boolean; readonly witness?: boolean } = {}): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  directory: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'afd-verify-route-'))
  directories.push(directory)
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const bundle = compilePolicyBundle(1, document(), signer)
  const policy = await PolicyEvaluator.create(bundle, { signer })
  const sessions = new MemorySessionStore()

  const chain = new AuditChain({ clock: () => new Date(Date.UTC(2026, 10, 12, 0, 0, 0)) })
  for (let index = 1; index <= 3; index++) chain.append(event(index))
  const ledgerPath = join(directory, 'audit.ndjson')
  await writeFile(ledgerPath, toNdjson(chain.records()))
  const anchorPath = join(directory, 'anchors.ndjson')
  const anchors = new JsonlAnchorStore(anchorPath)
  const checkpoint = publishCheckpoint({
    chainId: 'inference',
    ledgerId: 'ledger-1',
    head: chain.head()!,
    at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
  })
  await anchors.append(checkpoint)
  // The witnessed profile is the only one that can produce a green verdict.
  // `witness: false` exercises the local-only diagnostic path (D7).
  const witnessPath = join(directory, 'witness.ndjson')
  const witness = new JsonlAnchorStore(witnessPath)
  await witness.append(checkpoint)

  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    ...(options.verify === true
      ? {
        auditEvidence: {
          chains: new Map([['inference', new FileAuditChainSource({
            chainId: 'inference',
            ledgerId: 'ledger-1',
            ledger: ledgerPath,
            anchors: anchorPath,
            ...(options.witness === false ? {} : { checkpointStore: witness }),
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

describe('POST /admin/audit/verify', () => {
  it('answers not_configured when no chain is wired', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body: {} }))
    expect(response.status).toBe(501)
    expect((response.body as { error: { code: string } }).error.code).toBe('not_configured')
  })

  it('refuses a caller without audit:verify', async () => {
    const { api, sessions } = await build({ verify: true })
    const token = await session(sessions, 'dept@acme')
    const response = await api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body: {} }))
    expect(response.status).toBe(403)
  })

  it('verifies against the published checkpoint', async () => {
    const { api, sessions } = await build({ verify: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body: {} }))
    expect(response.status).toBe(200)
    const result = response.body as {
      valid: boolean
      integrity: string
      truncation: string
      checked: number
      checkpoint: { anchor: string } | null
    }
    expect(result.valid).toBe(true)
    expect(result.integrity).toBe('verified')
    expect(result.truncation).toBe('none')
    expect(result.checked).toBe(3)
    expect(result.checkpoint?.anchor).toBe('checkpoint')
  })

  it('reports an externally pinned head as a diagnostic, never a valid anchor (D3)', async () => {
    const { api, sessions } = await build({ verify: true })
    const token = await session(sessions, 'auditor@acme')
    const empty = await api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body: {} }))
    const head = (empty.body as { head: { seq: number; hash: string } }).head
    const pinned = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/audit/verify',
      body: { expectedHead: head },
    }))
    expect(pinned.status).toBe(200)
    const result = pinned.body as {
      valid: boolean
      truncation: string
      reason: string
      checkpoint: { anchor: string }
      warning: string
    }
    expect(result.checkpoint.anchor).toBe('request')
    expect(result.valid).toBe(false)
    expect(result.truncation).toBe('unknown')
    expect(result.reason).toBe('unauthenticated-anchor')
    expect(result.warning).toContain('diagnostic only')
  })

  it('reports a local-only anchor as a diagnostic, never a valid verdict (D7)', async () => {
    const { api, sessions } = await build({ verify: true, witness: false })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body: {} }))
    expect(response.status).toBe(200)
    const result = response.body as {
      valid: boolean
      integrity: string
      truncation: string
      reason: string
      checkpoint: { anchor: string; seq: number } | null
      warning: string
    }
    expect(result).toMatchObject({
      valid: false,
      integrity: 'verified',
      truncation: 'unknown',
      reason: 'no-witness',
    })
    expect(result.checkpoint).toMatchObject({ anchor: 'checkpoint', seq: 3 })
    expect(result.warning).toContain('local-only')
  })

  it('refuses a malformed pinned head', async () => {
    const { api, sessions } = await build({ verify: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/audit/verify',
      body: { expectedHead: { seq: 2, hash: 'not-a-hash' } },
    }))
    expect(response.status).toBe(400)
    expect((response.body as { error: { code: string } }).error.code).toBe('invalid_request')
  })

  it('refuses an unknown chain id', async () => {
    const { api, sessions } = await build({ verify: true })
    const token = await session(sessions, 'auditor@acme')
    const response = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/audit/verify',
      body: { chainId: 'nope' },
    }))
    expect(response.status).toBe(400)
    expect((response.body as { error: { message: string } }).error.message).toContain('no audit chain named')
  })

  it('records the verification in the admin trail', async () => {
    const { api, sessions } = await build({ verify: true })
    const token = await session(sessions, 'auditor@acme')
    await api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body: {} }))
    const trail = await api.handle(request(token, { method: 'POST', path: '/admin/audit', body: { actor: 'auditor@acme' } }))
    const entries = (trail.body as { entries: Array<{ action: string; outcome: string; payload: string }> }).entries
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'audit:verify:audit', outcome: 'allow' }),
    ]))
    // The verdict is in the payload: a 200 with `valid: false` is still 'allow'.
    const recorded = entries.find(entry => entry.action === 'audit:verify:audit')
    expect(recorded).toBeDefined()
    expect(JSON.parse(recorded!.payload)).toMatchObject({
      valid: expect.any(Boolean),
      integrity: expect.any(String),
      truncation: expect.any(String),
      checked: expect.any(Number),
    })
  })

  it('filters the admin trail to verification entries by action', async () => {
    const { api, sessions } = await build({ verify: true })
    const token = await session(sessions, 'auditor@acme')
    await api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body: {} }))
    const trail = await api.handle(request(token, {
      method: 'POST', path: '/admin/audit', body: { action: 'audit:verify:audit' },
    }))
    const entries = (trail.body as { entries: Array<{ action: string }> }).entries
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.every(entry => entry.action === 'audit:verify:audit')).toBe(true)
  })
})
