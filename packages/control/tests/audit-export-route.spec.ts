// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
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
import type { ApiRequest, AuditPackExport } from '@aifudogs/gateway-control'

const signer = createHmacSigner('test-secret')
const databases: SqliteDatabase[] = []
afterEach(() => { databases.splice(0).forEach(database => { void database.close() }) })

function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'auditor', actions: ['session:read', 'audit:read'], resources: ['*'] },
      { name: 'viewer', actions: ['session:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'auditor@acme', role: 'auditor', scope: 'acme' },
      { principalId: 'viewer@acme', role: 'viewer', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

function request(token: string | undefined, body: unknown): ApiRequest {
  return {
    method: 'POST',
    path: '/admin/audit/export',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    body,
  }
}

async function build(exportPack: boolean): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  exportInput: unknown[]
}> {
  const database = new SqliteDatabase(':memory:')
  databases.push(database)
  await ControlPlaneStore.migrate(database)
  const bundle = compilePolicyBundle(1, document(), signer)
  const api = new ControlPlaneApi({
    store: new ControlPlaneStore(database),
    audit: new SqliteAdminAudit(database),
    policy: await PolicyEvaluator.create(bundle, { signer }),
    ...(exportPack ? {
      auditExport: {
        async exportPack(window): Promise<AuditPackExport> {
          exportInput.push(window)
          return {
            format: 'zip', filename: 'audit-pack.zip', base64: Buffer.from('pack').toString('base64'),
            bytes: 4, records: 3, signed: true, kid: 'k', window: JSON.stringify(window),
          }
        },
      },
    } : {}),
    authenticate: async headers => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  const sessions = new MemorySessionStore()
  const exportInput: unknown[] = []
  return { api, sessions, exportInput }
}

async function tokenOf(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

describe('POST /admin/audit/export', () => {
  it('answers 501 when no export is configured', async () => {
    const { api, sessions } = await build(false)
    const response = await api.handle(request(await tokenOf(sessions, 'auditor@acme'), { last: 10 }))
    expect(response.status).toBe(501)
  })

  it('exports a bounded pack for an auditor and audits the download', async () => {
    const { api, sessions, exportInput } = await build(true)
    const token = await tokenOf(sessions, 'auditor@acme')
    const response = await api.handle(request(token, { last: 10 }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      format: 'zip', filename: 'audit-pack.zip', signed: true, records: 3,
    })
    expect(exportInput).toEqual([{ last: 10 }])
    const trail = await api.handle({
      method: 'POST', path: '/admin/audit', headers: { authorization: `Bearer ${token}` }, body: {},
    })
    const entries = (trail.body as { entries: Array<{ payload: string }> }).entries
    expect(entries.some(entry => entry.payload.includes('export pack:'))).toBe(true)
  })

  it('refuses a malformed window and a caller without audit:read', async () => {
    const { api, sessions } = await build(true)
    const auditor = await tokenOf(sessions, 'auditor@acme')
    expect((await api.handle(request(auditor, { last: 0 }))).status).toBe(400)
    expect((await api.handle(request(auditor, { from: 9, to: 2 }))).status).toBe(400)
    expect((await api.handle(request(await tokenOf(sessions, 'viewer@acme'), { last: 10 }))).status).toBe(403)
  })
})
