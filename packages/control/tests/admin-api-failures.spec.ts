// SPDX-License-Identifier: Apache-2.0
/**
 * The admin API's miss paths.
 *
 * `api.spec.ts` proves the happy paths and the authorization table; this file
 * pins what happens when a request is malformed, names something that is not
 * there, asks for a capability the deployment does not have, or when the store
 * underneath fails. Every case asserts the answer the console would render,
 * not merely that a handler ran.
 *
 * `server.ts` is covered at the bottom: the transport's own refusals (405,
 * 410, 400 unreadable JSON, CSRF, origin), the bootstrap exchange, the OIDC
 * callback, the three SSE streams, the console fallback, and the SCIM mount.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Context } from '@aifudogs/gateway-plugin'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import type { ConfigBundle } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument, Subject } from '@aifudogs/gateway-policy'
import type { GatewayCurrency, LedgerRecord } from '@aifudogs/gateway-accounting'
import type { KeyHasher } from '@aifudogs/gateway-identity'
import type { FederatedClaims } from '@aifudogs/gateway-identity'
import {
  ControlKeyService,
  ControlPlaneApi,
  ControlPlaneStore,
  InvoiceReconciler,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  UserCredentialService,
  defineControlPlaneServer,
} from '@aifudogs/gateway-control'
import type {
  AdminOidcClient,
  ApiRequest,
  ControlPlaneApiOptions,
  ControlPlaneServerOptions,
  RegistryPublicationPort,
  RegistryPublishedSnapshot,
} from '@aifudogs/gateway-control'
import { RegistryBundleError } from '../../registry/src/bundle.ts'

const signer = createHmacSigner('admin-api-failures')

/**
 * The policy: an org admin for acme and a department admin for eng.
 *
 * The department grant exists so the listing filters (a delegation with no
 * unit id is visible only to an org-scoped caller) can be exercised.
 */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'operator', actions: ['session:read', 'org:read', 'org:write'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'dept@acme', role: 'operator', scope: 'acme/engineering/eng' },
    ],
    denies: [],
    abac: [],
  }
}

/** A cheap deterministic hasher; the real one is deliberately slow. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

/** The options a test may wire into the API. */
interface BuildOptions {
  readonly database?: SqliteDatabase
  readonly store?: ControlPlaneStore
  readonly keys?: ControlKeyService
  /** Build the key service over the same store, with the cheap test hasher. */
  readonly keyService?: boolean
  readonly reconciler?: InvoiceReconciler
  readonly registry?: RegistryPublicationPort
  readonly policyBundle?: ControlPlaneApiOptions['policyBundle']
  readonly onPolicyChanged?: ControlPlaneApiOptions['onPolicyChanged']
  readonly onEvent?: (type: string, data: unknown) => void
  readonly scim?: { readonly token: string; readonly orgId: string }
  readonly settings?: () => unknown
  readonly currency?: GatewayCurrency
  readonly auditEvidence?: ControlPlaneApiOptions['auditEvidence']
  readonly policyDocument?: PolicyDocument
  readonly authenticate?: ControlPlaneApiOptions['authenticate']
}

interface Harness {
  readonly api: ControlPlaneApi
  readonly sessions: MemorySessionStore
  readonly audit: SqliteAdminAudit
  readonly store: ControlPlaneStore
  readonly database: SqliteDatabase
}

/** Build the API over an in-memory database, with only the named ports wired. */
async function build(options: BuildOptions = {}): Promise<Harness> {
  const database = options.database ?? new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = options.store ?? new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(
    compilePolicyBundle(1, options.policyDocument ?? document(), signer),
    { signer },
  )
  const sessions = new MemorySessionStore()
  const keys = options.keyService === true ? new ControlKeyService(store, { hasher }) : options.keys
  const api = new ControlPlaneApi({
    store,
    credentials: new UserCredentialService(store, hasher),
    audit,
    policy,
    sessions,
    ...(keys === undefined ? {} : { keys }),
    ...(options.reconciler === undefined ? {} : { reconciler: options.reconciler }),
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.policyBundle === undefined ? {} : { policyBundle: options.policyBundle }),
    ...(options.onPolicyChanged === undefined ? {} : { onPolicyChanged: options.onPolicyChanged }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
    ...(options.scim === undefined ? {} : { scim: options.scim }),
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.currency === undefined ? {} : { currency: options.currency }),
    ...(options.auditEvidence === undefined ? {} : { auditEvidence: options.auditEvidence }),
    authenticate: options.authenticate ?? (async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    }),
  })
  return { api, sessions, audit, store, database }
}

/** Mint a session for a principal. */
async function session(sessions: MemorySessionStore, principalId = 'admin@acme'): Promise<string> {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

/** A request carrying a session bearer. */
function request(token: string | undefined, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/admin/org',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

/** The error code and message of a refusal. */
function errorOf(response: { readonly body: unknown }): { code: string; message: string } {
  return (response.body as { error: { code: string; message: string } }).error
}

/** A signed registry snapshot, as the publisher port returns it. */
function snapshotOf(models: readonly unknown[], generation = 1): RegistryPublishedSnapshot {
  // Unsigned generation: the registry key is retired; `signature` stays on the
  // wire shape as the empty string.
  return { format: 3, alg: 'Ed25519', generation, providers: [], models, virtualModels: [], signature: '' }
}

/** A registry port whose current snapshot and publish answer are fixed. */
function registryPort(
  current: RegistryPublishedSnapshot | undefined,
  published?: () => RegistryPublishedSnapshot,
): RegistryPublicationPort {
  return {
    current: () => current,
    publish: () => published?.() ?? snapshotOf([], (current?.generation ?? 0) + 1),
  }
}

/** A publish body the validator accepts. */
function validRegistrySource(): unknown {
  return {
    providers: [{ id: 'openai', protocol: 'openai', baseUrl: 'https://api.example.test/v1', credentialRef: 'OPENAI_API_KEY' }],
    models: [{ id: 'gpt-4o' }],
  }
}

/** A SCIM request carrying the provisioning bearer. */
function scimRequest(token: string | undefined, overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/scim/Users',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    ...overrides,
  }
}

/** A store whose named method fails, standing in for a database outage. */
function failingStore(database: SqliteDatabase, method: 'listOrgUnits'): ControlPlaneStore {
  const store = new ControlPlaneStore(database)
  Object.defineProperty(store, method, {
    value: async () => { throw new Error('database is unavailable') },
  })
  return store
}

/** A settled usage row for a chargeback close. */
function usageRow(overrides: Partial<LedgerRecord> = {}): LedgerRecord {
  return {
    requestId: 'req-1',
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-10-05T10:00:00.000Z',
    completedAt: '2026-10-05T10:00:01.000Z',
    durationMs: 10,
    costMicros: 1_000,
    skuId: 'mock:mock-chat:-:-:text',
    ...overrides,
  }
}

describe('the admin router\'s miss paths', () => {
  it('answers 404 for a path and for a method the table does not carry', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const unknownPath = await api.handle(request(token, { path: '/admin/nope' }))
    expect(unknownPath.status).toBe(404)
    expect(errorOf(unknownPath).code).toBe('not_found')
    expect(errorOf(unknownPath).message).toContain('GET /admin/nope')

    // `/admin/org` is a GET route; the same path under POST is a different
    // route and there is none.
    const wrongMethod = await api.handle(request(token, { method: 'POST', path: '/admin/org' }))
    expect(wrongMethod.status).toBe(404)
  })

  it('refuses a principal the authenticator returns without a tenant', async () => {
    // The scope is absent entirely (not merely an empty object), which is the
    // shape a broken resolver produces.
    const { api, audit } = await build({
      authenticate: async () => ({
        principalId: 'untenanted',
        principalType: 'user',
        roles: ['admin'],
        attributes: {},
      }) as unknown as Subject,
    })
    const response = await api.handle(request('any'))
    expect(response.status).toBe(401)
    expect(errorOf(response).code).toBe('unauthenticated')
    expect(await audit.query({ orgId: 'acme' })).toEqual([])
  })

  it('does not run the handler when the policy denies the action', async () => {
    const { api, sessions, store } = await build()
    const stranger = await session(sessions, 'stranger')
    const response = await api.handle(request(stranger, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'eng', name: 'Engineering' },
    }))
    expect(response.status).toBe(403)
    // The refusal is an authorization decision, not a handler that ran and
    // failed: nothing reached the store.
    expect(await store.listDepartments({ orgId: 'acme' })).toEqual([])
  })

  it('emits a live event for a mutation but not for a read', async () => {
    const events: Array<{ type: string; data: unknown }> = []
    const { api, sessions } = await build({
      onEvent: (type, data) => events.push({ type, data }),
    })
    const token = await session(sessions)

    await api.handle(request(token))
    expect(events).toEqual([])

    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/departments',
      body: { id: 'eng', name: 'Engineering' },
    }))
    expect(created.status).toBe(200)
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('admin.changed')
    expect(events[0]?.data).toMatchObject({ method: 'POST', path: '/admin/org/departments' })
  })
})

describe('the self-service console credential', () => {
  it('stores only a hash and reports the change to the caller', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions)
    const credential = 'Correct-Horse-9!'

    const changed = await api.handle(request(token, {
      method: 'POST', path: '/admin/credential', body: { credential, confirm: credential },
    }))
    expect(changed.status).toBe(200)
    expect(changed.body).toMatchObject({ principalId: 'admin@acme', hasCredential: true })

    const stored = await store.getUserCredential({ orgId: 'acme' }, 'admin@acme')
    expect(stored).toBeDefined()
    expect(stored?.hash).not.toContain(credential)
    expect(stored?.salt).toHaveLength(32)

    const status = await api.handle(request(token, { path: '/admin/credential' }))
    expect(status.status).toBe(200)
    expect(status.body).toMatchObject({ principalId: 'admin@acme', hasCredential: true })
  })

  it('refuses a weak credential and a mismatched confirmation', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const weak = await api.handle(request(token, {
      method: 'POST', path: '/admin/credential', body: { credential: 'password', confirm: 'password' },
    }))
    expect(weak.status).toBe(400)
    expect(errorOf(weak).message).toContain('12 characters')

    const mismatch = await api.handle(request(token, {
      method: 'POST', path: '/admin/credential', body: { credential: 'Correct-Horse-9!', confirm: 'Correct-Horse-8!' },
    }))
    expect(mismatch.status).toBe(400)
    expect(errorOf(mismatch).message).toContain('confirmation')
  })
})

describe('the live telemetry routes', () => {
  const telemetry = {
    reportedAt: '2026-11-21T10:00:05.000Z',
    startedAt: '2026-11-21T09:00:00.000Z',
    windowSeconds: 300,
    phases: { auth: { entered: 3, refused: 0 } },
  }

  it('publishes the snapshot as telemetry.updated without an admin.changed refetch or an audit row', async () => {
    const events: Array<{ type: string; data: unknown }> = []
    const { api, sessions, audit } = await build({
      onEvent: (type, data) => events.push({ type, data }),
    })
    const token = await session(sessions)
    const before = await audit.count({ orgId: 'acme' })

    const published = await api.handle(request(token, {
      method: 'POST', path: '/admin/telemetry/live', body: { telemetry },
    }))
    expect(published.status).toBe(200)
    expect(published.body).toMatchObject({ telemetry })
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('telemetry.updated')
    expect(events[0]?.data).toMatchObject({ telemetry })
    expect(await audit.count({ orgId: 'acme' })).toBe(before)
  })

  it('serves the last snapshot to the console, and a named 501 before the first publish', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const empty = await api.handle(request(token, { path: '/admin/telemetry/live' }))
    expect(empty.status).toBe(501)
    expect(errorOf(empty).code).toBe('not_configured')

    await api.handle(request(token, {
      method: 'POST', path: '/admin/telemetry/live', body: { telemetry },
    }))
    const read = await api.handle(request(token, { path: '/admin/telemetry/live' }))
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ telemetry })
  })

  it('refuses an empty publish instead of storing a false zero', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const bad = await api.handle(request(token, {
      method: 'POST', path: '/admin/telemetry/live', body: { telemetry: { phases: {} } },
    }))
    expect(bad.status).toBe(400)
    expect(errorOf(bad).code).toBe('invalid_request')
    const read = await api.handle(request(token, { path: '/admin/telemetry/live' }))
    expect(read.status).toBe(501)
  })
})

describe('the admin org tree routes', () => {
  it('refuses a unit write without an id or a name', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const noId = await api.handle(request(token, {
      method: 'POST', path: '/admin/org/departments', body: { name: 'Engineering' },
    }))
    expect(noId.status).toBe(400)
    expect(errorOf(noId).message).toContain('needs an id')

    const noName = await api.handle(request(token, {
      method: 'POST', path: '/admin/org/departments', body: { id: 'eng' },
    }))
    expect(noName.status).toBe(400)
    expect(errorOf(noName).message).toContain('needs a name')
  })

  it('refuses a team, project, application and cost centre that omits a parent id', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const team = await api.handle(request(token, {
      method: 'POST', path: '/admin/org/teams', body: { id: 'platform', name: 'Platform' },
    }))
    expect(team.status).toBe(400)
    expect(errorOf(team).message).toContain('department id')

    const project = await api.handle(request(token, {
      method: 'POST', path: '/admin/org/projects', body: { id: 'gw', departmentId: 'eng', name: 'Gateway' },
    }))
    expect(project.status).toBe(400)
    expect(errorOf(project).message).toContain('department and a team id')

    const application = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/applications',
      body: { id: 'console', departmentId: 'eng', teamId: 'platform', name: 'Console' },
    }))
    expect(application.status).toBe(400)
    expect(errorOf(application).message).toContain('a project id')

    const costCentre = await api.handle(request(token, {
      method: 'POST', path: '/admin/cost-centres', body: { id: 'cc-1', name: 'Core' },
    }))
    expect(costCentre.status).toBe(400)
    expect(errorOf(costCentre).message).toContain('needs a code')
  })

  it('creates a project, an application and both kinds of cost centre', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    for (const [path, body] of [
      ['/admin/org/departments', { id: 'eng', name: 'Engineering' }],
      ['/admin/org/teams', { id: 'platform', departmentId: 'eng', name: 'Platform' }],
      ['/admin/org/projects', { id: 'gw', departmentId: 'eng', teamId: 'platform', name: 'Gateway' }],
      ['/admin/org/applications', { id: 'console', departmentId: 'eng', teamId: 'platform', projectId: 'gw', name: 'Console' }],
    ] as const) {
      const response = await api.handle(request(token, { method: 'POST', path, body }))
      expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(200)
    }

    const rooted = await api.handle(request(token, {
      method: 'POST', path: '/admin/cost-centres', body: { id: 'cc-core', code: 'CORE', name: 'Core' },
    }))
    expect(rooted.status).toBe(200)
    const nested = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/cost-centres',
      body: { id: 'cc-core-sub', code: 'CORE-SUB', name: 'Sub', parentId: 'cc-core' },
    }))
    expect(nested.status).toBe(200)

    const listed = await api.handle(request(token, { path: '/admin/cost-centres' }))
    expect(listed.status).toBe(200)
    const tree = listed.body as Array<{ id: string; children: Array<{ id: string }> }>
    expect(tree.map(centre => centre.id)).toEqual(['cc-core'])
    expect(tree[0]?.children.map(child => child.id)).toEqual(['cc-core-sub'])
  })

  it('reports a missing department, team, project and application on update and delete', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    for (const [method, path, message] of [
      ['PATCH', '/admin/org/departments/ghost', 'no such department'],
      ['DELETE', '/admin/org/departments/ghost', 'no such department'],
      ['PATCH', '/admin/org/teams/ghost', 'no such team'],
      ['DELETE', '/admin/org/teams/ghost', 'no such team'],
      ['PATCH', '/admin/org/projects/ghost', 'no such project'],
      ['DELETE', '/admin/org/projects/ghost', 'no such project'],
      ['PATCH', '/admin/org/applications/ghost', 'no such application'],
      ['DELETE', '/admin/org/applications/ghost', 'no such application'],
    ] as const) {
      const response = await api.handle(request(token, { method, path, body: { name: 'Renamed' } }))
      expect(response.status, `${method} ${path}`).toBe(400)
      expect(errorOf(response).message).toContain(message)
    }
  })

  it('renames and deletes a project and an application', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    for (const [path, body] of [
      ['/admin/org/departments', { id: 'eng', name: 'Engineering' }],
      ['/admin/org/teams', { id: 'platform', departmentId: 'eng', name: 'Platform' }],
      ['/admin/org/projects', { id: 'gw', departmentId: 'eng', teamId: 'platform', name: 'Gateway' }],
      ['/admin/org/applications', { id: 'console', departmentId: 'eng', teamId: 'platform', projectId: 'gw', name: 'Console' }],
    ] as const) {
      await api.handle(request(token, { method: 'POST', path, body }))
    }

    const renamedProject = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/org/projects/gw', body: { name: 'Gateway v2' },
    }))
    expect(renamedProject.status).toBe(200)
    expect(renamedProject.body).toEqual({ id: 'gw', name: 'Gateway v2' })

    const renamedApplication = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/org/applications/console', body: { name: 'Console v2' },
    }))
    expect(renamedApplication.status).toBe(200)

    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/org/applications/console' }))).status).toBe(200)
    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/org/projects/gw' }))).status).toBe(200)
    const units = await api.handle(request(token, { path: '/admin/org/units' }))
    expect((units.body as Array<{ id: string }>).map(unit => unit.id)).toEqual(['acme', 'eng', 'platform'])
  })

  it('refuses a unit rename without a name', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    for (const [path, body] of [
      ['/admin/org/departments', { id: 'eng', name: 'Engineering' }],
      ['/admin/org/teams', { id: 'platform', departmentId: 'eng', name: 'Platform' }],
      ['/admin/org/projects', { id: 'gw', departmentId: 'eng', teamId: 'platform', name: 'Gateway' }],
      ['/admin/org/applications', { id: 'console', departmentId: 'eng', teamId: 'platform', projectId: 'gw', name: 'Console' }],
    ] as const) {
      await api.handle(request(token, { method: 'POST', path, body }))
    }

    for (const path of [
      '/admin/org/departments/eng',
      '/admin/org/teams/platform',
      '/admin/org/projects/gw',
      '/admin/org/applications/console',
    ]) {
      const response = await api.handle(request(token, { method: 'PATCH', path, body: {} }))
      expect(response.status, path).toBe(400)
      expect(errorOf(response).message).toContain('needs a name')
    }
  })
})

describe('the delegation and policy-authoring routes', () => {
  /** One grant inside eng, one in a sibling department, and one at the root. */
  async function seedScopedDelegations(store: ControlPlaneStore): Promise<void> {
    const scope = { orgId: 'acme' }
    await store.createDepartment(scope, { id: 'eng', name: 'Engineering' })
    await store.createDepartment(scope, { id: 'finance', name: 'Finance' })
    await store.createTeam(scope, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await store.createDelegation(scope, {
      id: 'd-platform', principalId: 'u.platform', scopeUnitId: 'platform', capability: 'operator',
    })
    await store.createDelegation(scope, {
      id: 'd-finance', principalId: 'u.finance', scopeUnitId: 'finance', capability: 'viewer',
    })
    await store.createDelegation(scope, {
      id: 'd-org', principalId: 'u.org', scopeUnitId: 'acme', capability: 'admin',
    })
  }

  it('refuses a delegation without a principal, a role, or a known role', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    for (const [body, message] of [
      // D84: a delegation needs a principal and a node; the capability is one
      // of the three console roles and defaults to `operator`.
      [{ id: 'd1', scopeUnitId: 'acme' }, 'needs a principal'],
      [{ id: 'd1', principalId: 'u1', scopeUnitId: 'ghost' }, 'no org unit with the id "ghost"'],
      [{ id: 'd1', principalId: 'u1', capability: 'emperor' }, 'is not a console role'],
    ] as const) {
      const response = await api.handle(request(token, { method: 'POST', path: '/admin/delegations', body }))
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).message).toContain(message)
    }
  })

  it('creates an org-level delegation visible to an org admin and hidden from a department admin', async () => {
    const { api, sessions } = await build()
    const admin = await session(sessions)
    const created = await api.handle(request(admin, {
      method: 'POST',
      path: '/admin/delegations',
      body: { id: 'd-org', principalId: 'u1', role: 'admin' },
    }))
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ id: 'd-org', principalId: 'u1' })

    const whole = await api.handle(request(admin, { path: '/admin/delegations' }))
    expect((whole.body as Array<{ id: string }>).map(entry => entry.id)).toEqual(['d-org'])

    // The delegation names no unit, so only an org-scoped caller can see it.
    const department = await session(sessions, 'dept@acme')
    const subtree = await api.handle(request(department, { path: '/admin/delegations' }))
    expect(subtree.status).toBe(200)
    expect(subtree.body).toEqual([])
  })

  it('revokes one grant before refreshing policy, ends its sessions, and makes repeat DELETE a no-op', async () => {
    let bundle = compilePolicyBundle(1, document(), signer)
    let refreshStore: ControlPlaneStore | undefined
    let sessionStore: MemorySessionStore | undefined
    let liveTokens: string[] = []
    let grantsAtRefresh: string[] = []
    let sessionsAtRefresh: Array<Subject | undefined> = []
    const actors: string[] = []
    const { api, sessions, audit, store } = await build({
      policyBundle: () => bundle,
      onPolicyChanged: async actor => {
        actors.push(actor)
        grantsAtRefresh = (await refreshStore?.listDelegations({ orgId: 'acme' }) ?? [])
          .map(delegation => delegation.id)
        sessionsAtRefresh = await Promise.all(liveTokens.map(token => sessionStore?.resolve(token)))
        bundle = compilePolicyBundle(bundle.version + 1, document(), signer)
        return { draftVersion: bundle.version }
      },
    })
    refreshStore = store
    sessionStore = sessions
    await seedScopedDelegations(store)
    const department = await session(sessions, 'dept@acme')
    const firstLive = await sessions.create({
      principalId: 'u.platform', principalType: 'user', orgId: 'acme', roles: ['operator'],
    }, 600)
    const secondLive = await sessions.create({
      principalId: 'u.platform', principalType: 'user', orgId: 'acme', roles: ['operator'],
    }, 600)
    liveTokens = [firstLive.token, secondLive.token]
    const otherTenant = await sessions.create({
      principalId: 'u.platform', principalType: 'user', orgId: 'other', roles: ['operator'],
    }, 600)
    const unrelated = await session(sessions, 'u.finance')

    const response = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    expect(response.body).toEqual({
      deleted: true,
      delegationId: 'd-platform',
      bundle: { generation: expect.stringMatching(/^gen_2_/), version: 2 },
    })
    expect(actors).toEqual(['dept@acme'])
    expect(grantsAtRefresh).not.toContain('d-platform')
    expect(grantsAtRefresh).toEqual(expect.arrayContaining(['d-finance', 'd-org']))
    expect(sessionsAtRefresh, 'old target sessions are gone before the refreshed bundle is published').toEqual([undefined, undefined])
    expect((await store.listDelegations({ orgId: 'acme' })).map(delegation => delegation.id))
      .toEqual(expect.arrayContaining(['d-finance', 'd-org']))
    expect((await store.listDelegations({ orgId: 'acme' })).map(delegation => delegation.id))
      .not.toContain('d-platform')
    await expect(store.principalStatus({ orgId: 'acme' }, 'u.platform')).resolves.toBeUndefined()
    await expect(sessions.resolve(firstLive.token)).resolves.toBeUndefined()
    await expect(sessions.resolve(secondLive.token)).resolves.toBeUndefined()
    await expect(sessions.resolve(otherTenant.token)).resolves.toBeDefined()
    await expect(sessions.resolve(unrelated)).resolves.toBeDefined()

    const entries = await audit.query({ orgId: 'acme' }, { target: 'delegation:d-platform' })
    expect(entries).toEqual([
      expect.objectContaining({
        actor: 'dept@acme',
        action: 'org:write:org',
        target: 'delegation:d-platform',
        scope: 'acme/engineering/eng',
        outcome: 'allow',
      }),
    ])

    const postRevokeLive = await sessions.create({
      principalId: 'u.platform', principalType: 'user', orgId: 'acme', roles: ['viewer'],
    }, 600)
    const repeated = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(repeated.status, JSON.stringify(repeated.body)).toBe(200)
    expect(repeated.body).toEqual({
      deleted: false,
      delegationId: 'd-platform',
      bundle: { generation: expect.stringMatching(/^gen_2_/), version: 2 },
    })
    expect(actors, 'an idempotent retry does not recompile policy').toEqual(['dept@acme'])
    expect(bundle.version).toBe(2)
    await expect(sessions.resolve(postRevokeLive.token), 'a no-op does not revoke later sessions').resolves.toBeDefined()
    await expect(sessions.resolve(unrelated)).resolves.toBeDefined()
  })

  it('refuses a sibling grant and treats root, unknown and dangling grants as absent no-ops', async () => {
    const { api, sessions, store, database } = await build()
    await seedScopedDelegations(store)
    const department = await session(sessions, 'dept@acme')

    const sibling = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-finance',
    }))
    expect(sibling.status).toBe(403)
    expect(errorOf(sibling)).toMatchObject({ code: 'forbidden', message: 'the delegation is outside the caller scope' })

    for (const id of ['d-org', 'ghost']) {
      const absent = await api.handle(request(department, {
        method: 'DELETE', path: `/admin/delegations/${id}`,
      }))
      expect(absent.status, `${id}: ${JSON.stringify(absent.body)}`).toBe(200)
      expect(absent.body).toEqual({ deleted: false, delegationId: id })
    }

    await database.run(
      'INSERT INTO delegations (id, org_id, principal_id, scope_unit_id, capability) VALUES (?, ?, ?, ?, ?)',
      ['d-dangling', 'acme', 'u.dangling', 'missing-unit', 'viewer'],
    )
    const dangling = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-dangling',
    }))
    expect(dangling.status).toBe(200)
    expect(dangling.body).toEqual({ deleted: false, delegationId: 'd-dangling' })
    expect((await store.listDelegations({ orgId: 'acme' })).map(delegation => delegation.id))
      .toEqual(expect.arrayContaining(['d-platform', 'd-finance', 'd-org', 'd-dangling']))
  })

  it('requires org:write rather than merely org:read to revoke a delegation', async () => {
    const base = document()
    const viewerDocument: PolicyDocument = {
      ...base,
      roles: [...base.roles, { name: 'viewer', actions: ['org:read'], resources: ['*'] }],
      grants: [...base.grants, { principalId: 'viewer@acme', role: 'viewer', scope: 'acme/engineering/eng' }],
    }
    const { api, sessions, store } = await build({ policyDocument: viewerDocument })
    await seedScopedDelegations(store)
    const viewer = await session(sessions, 'viewer@acme')

    const response = await api.handle(request(viewer, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(response.status).toBe(403)
    expect((await store.listDelegations({ orgId: 'acme' })).map(delegation => delegation.id))
      .toContain('d-platform')
  })

  it('refuses revocation before mutation when policy distribution or a compiled bundle is missing', async () => {
    const cases: Array<{ readonly options: BuildOptions; readonly status: number; readonly message: string }> = [
      { options: {}, status: 501, message: 'policy distribution is not configured' },
      { options: { policyBundle: () => compilePolicyBundle(1, document(), signer) }, status: 501, message: 'policy distribution is not configured' },
      { options: { onPolicyChanged: () => {} }, status: 400, message: 'no policy bundle has been compiled' },
    ]
    for (const entry of cases) {
      const { api, sessions, store } = await build(entry.options)
      await seedScopedDelegations(store)
      const admin = await session(sessions)
      const live = await session(sessions, 'u.platform')
      const response = await api.handle(request(admin, {
        method: 'DELETE', path: '/admin/delegations/d-platform',
      }))
      expect(response.status, entry.message).toBe(entry.status)
      expect(errorOf(response).message).toContain(entry.message)
      expect((await store.listDelegations({ orgId: 'acme' })).map(delegation => delegation.id))
        .toContain('d-platform')
      await expect(sessions.resolve(live)).resolves.toBeDefined()
    }
  })

  it('finishes a revocation on retry when session invalidation failed after the delete', async () => {
    let bundle = compilePolicyBundle(1, document(), signer)
    const { api, sessions, store } = await build({
      policyBundle: () => bundle,
      onPolicyChanged: () => {
        bundle = compilePolicyBundle(bundle.version + 1, document(), signer)
        return { draftVersion: bundle.version }
      },
    })
    await seedScopedDelegations(store)
    const department = await session(sessions, 'dept@acme')
    const live = await sessions.create({
      principalId: 'u.platform', principalType: 'user', orgId: 'acme', roles: ['operator'],
    }, 600)

    // The grant row is deleted and the intent snapshotted in one transaction;
    // the invalidation that follows fails.
    const revoke = sessions.revokeAllForSubject.bind(sessions)
    sessions.revokeAllForSubject = async () => { throw new Error('the session store is unavailable') }
    const first = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(first.status).toBe(500)
    expect((await store.listDelegations({ orgId: 'acme' })).map(delegation => delegation.id))
      .not.toContain('d-platform')
    await expect(store.pendingDelegationRevocation({ orgId: 'acme' }, 'd-platform'))
      .resolves.toMatchObject({ principalId: 'u.platform', scopeUnitId: 'platform' })
    await expect(sessions.resolve(live.token), 'the failed invalidation left the session live').resolves.toBeDefined()
    expect(bundle.version, 'policy was not published').toBe(1)

    // The retry sees the grant row gone but the durable intent, finishes both
    // external effects, and clears the snapshot.
    sessions.revokeAllForSubject = revoke
    const retry = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    expect(retry.body).toMatchObject({
      deleted: true,
      delegationId: 'd-platform',
      bundle: { version: 2 },
    })
    await expect(sessions.resolve(live.token)).resolves.toBeUndefined()
    await expect(store.pendingDelegationRevocation({ orgId: 'acme' }, 'd-platform')).resolves.toBeUndefined()
  })

  it('finishes a pending revocation even after its unit disappeared', async () => {
    let bundle = compilePolicyBundle(1, document(), signer)
    const { api, sessions, store } = await build({
      policyBundle: () => bundle,
      onPolicyChanged: () => {
        bundle = compilePolicyBundle(bundle.version + 1, document(), signer)
        return { draftVersion: bundle.version }
      },
    })
    await seedScopedDelegations(store)
    const admin = await session(sessions)
    const live = await sessions.create({
      principalId: 'u.platform', principalType: 'user', orgId: 'acme', roles: ['operator'],
    }, 600)

    // Leave the durable intent behind by failing session invalidation.
    const revoke = sessions.revokeAllForSubject.bind(sessions)
    sessions.revokeAllForSubject = async () => { throw new Error('the session store is unavailable') }
    const first = await api.handle(request(admin, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(first.status).toBe(500)
    sessions.revokeAllForSubject = revoke

    // The unit is removed while the snapshot is pending. The org-wide retry
    // must still finish the revocation; otherwise the intent and the stale
    // session would outlive every caller that could complete them.
    await store.removeOrgUnit({ orgId: 'acme' }, 'platform')
    const retry = await api.handle(request(admin, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    expect(retry.body).toMatchObject({
      deleted: true,
      delegationId: 'd-platform',
      bundle: { version: 2 },
    })
    await expect(sessions.resolve(live.token)).resolves.toBeUndefined()
    await expect(store.pendingDelegationRevocation({ orgId: 'acme' }, 'd-platform')).resolves.toBeUndefined()
  })

  it('finishes a revocation on retry when policy publication failed after session invalidation', async () => {
    let bundle = compilePolicyBundle(1, document(), signer)
    let publish = true
    const { api, sessions, store } = await build({
      policyBundle: () => bundle,
      onPolicyChanged: () => {
        if (!publish) throw new Error('the policy distributor is unavailable')
        bundle = compilePolicyBundle(bundle.version + 1, document(), signer)
        return { draftVersion: bundle.version }
      },
    })
    await seedScopedDelegations(store)
    const department = await session(sessions, 'dept@acme')
    const live = await sessions.create({
      principalId: 'u.platform', principalType: 'user', orgId: 'acme', roles: ['operator'],
    }, 600)

    publish = false
    const first = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(first.status).toBe(500)
    // Invalidation ran before publication, so the stale session is already
    // gone even though the new policy did not reach the fleet.
    await expect(sessions.resolve(live.token)).resolves.toBeUndefined()
    await expect(store.pendingDelegationRevocation({ orgId: 'acme' }, 'd-platform'))
      .resolves.toMatchObject({ principalId: 'u.platform' })
    expect(bundle.version).toBe(1)

    publish = true
    const retry = await api.handle(request(department, {
      method: 'DELETE', path: '/admin/delegations/d-platform',
    }))
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    expect(retry.body).toMatchObject({ deleted: true, delegationId: 'd-platform', bundle: { version: 2 } })
    await expect(store.pendingDelegationRevocation({ orgId: 'acme' }, 'd-platform')).resolves.toBeUndefined()
  })

  it('does not show a delegation whose unit has been deleted', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    for (const [path, body] of [
      ['/admin/org/departments', { id: 'eng', name: 'Engineering' }],
      ['/admin/org/teams', { id: 'platform', departmentId: 'eng', name: 'Platform' }],
    ] as const) {
      await api.handle(request(token, { method: 'POST', path, body }))
    }
    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/delegations',
      body: { id: 'd-team', principalId: 'u1', capability: 'viewer', scopeUnitId: 'platform' },
    }))
    expect(created.status).toBe(200)
    expect((await api.handle(request(token, { path: '/admin/delegations' }))).body).toHaveLength(1)

    // The grant outlives the unit in the table, but it is a stale row, not a
    // visible one: it names a path that no longer exists.
    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/org/teams/platform' }))).status).toBe(200)
    const after = await api.handle(request(token, { path: '/admin/delegations' }))
    expect(after.status).toBe(200)
    expect(after.body).toEqual([])
  })

  it('refuses a role mapping without an external role or with an unknown gateway role', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const noExternal = await api.handle(request(token, {
      method: 'POST', path: '/admin/role-mappings', body: { gatewayRole: 'admin' },
    }))
    expect(noExternal.status).toBe(400)
    expect(errorOf(noExternal).message).toContain('needs an external role')

    const unknownRole = await api.handle(request(token, {
      method: 'POST', path: '/admin/role-mappings', body: { externalRole: 'x', gatewayRole: 'not_a_role' },
    }))
    expect(unknownRole.status).toBe(400)
    expect(errorOf(unknownRole).message).toContain('known gateway role')
  })

  it('creates a mapping with an explicit id and refuses to delete a missing one', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/role-mappings',
      body: { id: 'map-1', externalRole: 'ai-admin', gatewayRole: 'admin', scope: 'acme' },
    }))
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ id: 'map-1', scope: 'acme' })

    const missing = await api.handle(request(token, { method: 'DELETE', path: '/admin/role-mappings/ghost' }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no such role mapping')

    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/role-mappings/map-1' }))).status).toBe(200)
  })

  it('refuses an ABAC rule that is absent, effectless, conditionless or carries a non-list action set', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    for (const [body, message] of [
      [undefined, 'an ABAC rule is required'],
      [{ effect: 'forbid', when: {} }, 'needs an id'],
      [{ id: 'r1', effect: 'maybe', when: {} }, 'permit or forbid'],
      [{ id: 'r1', effect: 'forbid' }, 'needs a condition object'],
      [{ id: 'r1', effect: 'forbid', when: {}, actions: 'chat:complete' }, 'must be a list'],
    ] as const) {
      const response = await api.handle(request(token, { method: 'POST', path: '/admin/policy/abac', body }))
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).message).toContain(message)
    }
  })

  it('refuses a rule the linter finds dead, and deletes a live one', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const dead = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/policy/abac',
      body: { id: 'dead', effect: 'forbid', when: { madeUpAttribute: { in: ['x'] } } },
    }))
    expect(dead.status).toBe(400)
    expect(errorOf(dead).message).toContain('no phase produces')

    const live = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/policy/abac',
      body: { id: 'live', effect: 'permit', when: { model: { in: ['batch-1'] } }, exclusive: true },
    }))
    expect(live.status).toBe(200)
    expect(live.body).toMatchObject({ id: 'live', exclusive: true })

    const missing = await api.handle(request(token, { method: 'DELETE', path: '/admin/policy/abac/ghost' }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no such ABAC rule')
    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/policy/abac/live' }))).status).toBe(200)
  })
})

describe('the budget admin routes', () => {
  it('registers a tag with an explicit id and refuses one without a name', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const noName = await api.handle(request(token, { method: 'POST', path: '/admin/budgets/tags', body: {} }))
    expect(noName.status).toBe(400)
    expect(errorOf(noName).message).toContain('needs a name')

    const created = await api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/tags', body: { id: 'batch', name: 'Batch' },
    }))
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ id: 'batch', name: 'Batch' })

    const listed = await api.handle(request(token, { path: '/admin/budgets/tags' }))
    expect(listed.status).toBe(200)
    expect((listed.body as Array<{ id: string }>).map(tag => tag.id)).toEqual(['batch'])
  })

  it('refuses to delete a budget tag that does not exist, and deletes a registered one', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const missing = await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/tags/ghost' }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no such budget tag')

    await api.handle(request(token, { method: 'POST', path: '/admin/budgets/tags', body: { id: 'batch', name: 'Batch' } }))
    const removed = await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/tags/batch' }))
    expect(removed.status).toBe(200)
    expect(removed.body).toEqual({ deleted: true })
  })

  it('creates limits with warning, hard and anchor fields, edits them, and refuses missing ones', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const both = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/budgets/limits',
      body: {
        id: 'lim-both',
        targetKind: 'principal',
        targetId: 'u1',
        window: 'weekly',
        warnMicros: 500,
        hardMicros: 1_000,
        anchorAt: '2026-11-10T00:00:00.000Z',
      },
    }))
    expect(both.status).toBe(200)
    expect(both.body).toMatchObject({ id: 'lim-both', warnMicros: 500, hardMicros: 1_000 })

    const hardOnly = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/budgets/limits',
      body: { targetKind: 'principal', targetId: 'u2', window: 'daily', hardMicros: 2_000 },
    }))
    expect(hardOnly.status).toBe(200)

    const invalid = await api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/limits', body: {},
    }))
    expect(invalid.status).toBe(400)
    expect(errorOf(invalid).message).toContain('known target kind')

    // `null` removes a threshold; a number replaces it.
    const edited = await api.handle(request(token, {
      method: 'PATCH',
      path: '/admin/budgets/limits/lim-both',
      body: { warnMicros: null, hardMicros: 5_000 },
    }))
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ id: 'lim-both', hardMicros: 5_000 })
    expect((edited.body as { warnMicros?: number }).warnMicros).toBeUndefined()

    const missing = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/budgets/limits/ghost', body: { hardMicros: 1 },
    }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no such budget limit')

    const deleteMissing = await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/limits/ghost' }))
    expect(deleteMissing.status).toBe(400)
    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/limits/lim-both' }))).status).toBe(200)
    expect((await api.handle(request(token, { path: '/admin/budgets/limits' }))).status).toBe(200)
  })

  // The trail must name the budget fact that moved, not just the caller's
  // organization. Wave 0 of the fix plan found the row existed but its target
  // was the org id, so the E2E's "budget … limit" text match could never fire.
  it('records a stable action and target for a budget-limit write', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const trailOf = async (): Promise<readonly { action?: string; target?: string; payload?: string }[]> => {
      const trail = await api.handle(request(token, { method: 'POST', path: '/admin/audit', body: { limit: 500 } }))
      expect(trail.status).toBe(200)
      return (trail.body as { entries: readonly { action?: string; target?: string; payload?: string }[] }).entries
    }

    const created = await api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/limits',
      body: { id: 'e2e-degrade-zero', targetKind: 'principal', targetId: 'e2e-degrade', window: '5hour', hardMicros: 1 },
    }))
    expect(created.status).toBe(200)
    let entries = await trailOf()
    let written = entries.find(entry => entry.action === 'budget:write:budget' && entry.target === 'budget_limit:e2e-degrade-zero')
    expect(written).toBeDefined()
    expect(JSON.stringify(written)).toMatch(/budget.*limit|limit.*budget/i)

    const edited = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/budgets/limits/e2e-degrade-zero', body: { hardMicros: 100_000_000 },
    }))
    expect(edited.status).toBe(200)
    entries = await trailOf()
    written = entries.find(entry => entry.action === 'budget:write:budget' && entry.target === 'budget_limit:e2e-degrade-zero')
    expect(written).toBeDefined()
  })

  it('creates and edits RPM/TPM limits, and refuses a missing one', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const both = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/budgets/rate-limits',
      body: { id: 'rl-both', targetKind: 'principal', targetId: 'u1', rpm: 60, tpm: 1_000 },
    }))
    expect(both.status).toBe(200)
    expect(both.body).toMatchObject({ id: 'rl-both', rpm: 60, tpm: 1_000 })

    const tpmOnly = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/budgets/rate-limits',
      body: { targetKind: 'principal', targetId: 'u2', tpm: 2_000 },
    }))
    expect(tpmOnly.status).toBe(200)

    const invalid = await api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/rate-limits', body: {},
    }))
    expect(invalid.status).toBe(400)

    const edited = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/budgets/rate-limits/rl-both', body: { rpm: null, tpm: 30 },
    }))
    expect(edited.status).toBe(200)
    expect((edited.body as { rpm?: number }).rpm).toBeUndefined()
    expect(edited.body).toMatchObject({ tpm: 30 })

    const missing = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/budgets/rate-limits/ghost', body: { rpm: 1 },
    }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no such rate limit')
    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/rate-limits/ghost' }))).status).toBe(400)
    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/rate-limits/rl-both' }))).status).toBe(200)
    expect((await api.handle(request(token, { path: '/admin/budgets/rate-limits' }))).status).toBe(200)
  })

  it('creates an exception and refuses a missing one on delete', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/budgets/exceptions',
      body: {
        id: 'exc-1',
        targetKind: 'principal',
        targetId: 'u1',
        window: 'daily',
        extraMicros: 500,
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    }))
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ id: 'exc-1', extraMicros: 500 })

    const invalid = await api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/exceptions', body: {},
    }))
    expect(invalid.status).toBe(400)

    const missing = await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/exceptions/ghost' }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no such budget exception')
    expect((await api.handle(request(token, { method: 'DELETE', path: '/admin/budgets/exceptions/exc-1' }))).status).toBe(200)
    expect((await api.handle(request(token, { path: '/admin/budgets/exceptions' }))).status).toBe(200)
  })

  it('serves the budget view and the unsigned snapshot even with no signer', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const view = await api.handle(request(token, { path: '/admin/budgets' }))
    expect(view.status).toBe(200)
    expect(view.body).toMatchObject({ version: expect.any(Number), tags: [], limits: [] })

    expect((await api.handle(request(token, { path: '/admin/budgets/version' }))).status).toBe(200)
    expect((await api.handle(request(token, { path: '/admin/budgets/consumption' }))).status).toBe(200)

    // HMAC signing is retired: the route returns the raw document and a
    // stable content digest, with no signature member.
    const snapshot = await api.handle(request(token, { path: '/admin/budgets/snapshot' }))
    expect(snapshot.status).toBe(200)
    const body = snapshot.body as { snapshot: unknown; contentDigest: string }
    expect(body).not.toHaveProperty('signature')
    expect(body.contentDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(body.snapshot).toMatchObject({ generation: expect.any(Number), limits: [] })
  })
})

describe('the input validation the API owns', () => {
  it('refuses a limit with a bad target, window, threshold or anchor', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const post = (body: unknown) => api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/limits', body,
    }))

    for (const [body, message] of [
      [{}, 'known target kind'],
      [{ targetKind: 'department', targetId: 'eng', hardMicros: 1 }, 'known target kind'],
      [{ targetKind: 'unit', hardMicros: 1 }, 'needs a target id'],
      [{ targetKind: 'unit', targetId: '', hardMicros: 1 }, 'needs a target id'],
      [{ targetKind: 'unit', targetId: 'eng', hardMicros: 1, window: 'hourly' }, 'known window'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily' }, 'warning or a hard threshold'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', hardMicros: -1 }, 'non-negative integer'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', hardMicros: 1.5 }, 'non-negative integer'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', warnMicros: 10, hardMicros: 10 }, 'below the hard threshold'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', hardMicros: 1, anchorAt: 'yesterday' }, 'ISO 8601 instant'],
      // A non-number threshold is not a threshold at all.
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', hardMicros: '1' }, 'warning or a hard threshold'],
    ] as const) {
      const response = await post(body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).code, JSON.stringify(body)).toBe('invalid_request')
      expect(errorOf(response).message, JSON.stringify(body)).toContain(message)
    }
  })

  it('refuses a rate limit with a bad target, a non-positive value or no value', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const post = (body: unknown) => api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/rate-limits', body,
    }))

    for (const [body, message] of [
      [{}, 'known target kind'],
      [{ targetKind: 'unit', rpm: 1 }, 'needs a target id'],
      [{ targetKind: 'unit', targetId: 'eng', rpm: 0 }, 'positive integer'],
      [{ targetKind: 'unit', targetId: 'eng', tpm: -1 }, 'positive integer'],
      [{ targetKind: 'unit', targetId: 'eng', rpm: 1.5 }, 'positive integer'],
      [{ targetKind: 'unit', targetId: 'eng' }, 'RPM or a TPM'],
      [{ targetKind: 'unit', targetId: 'eng', rpm: '60' }, 'RPM or a TPM'],
    ] as const) {
      const response = await post(body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).code, JSON.stringify(body)).toBe('invalid_request')
      expect(errorOf(response).message, JSON.stringify(body)).toContain(message)
    }
  })

  it('refuses an exception with a bad target, window, amount or expiry', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const post = (body: unknown) => api.handle(request(token, {
      method: 'POST', path: '/admin/budgets/exceptions', body,
    }))
    const expiry = '2027-01-01T00:00:00.000Z'

    for (const [body, message] of [
      [{}, 'known target kind'],
      [{ targetKind: 'unit', extraMicros: 1, expiresAt: expiry }, 'needs a target id'],
      [{ targetKind: 'unit', targetId: 'eng', extraMicros: 1, expiresAt: expiry }, 'known window'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', expiresAt: expiry }, 'positive amount of micros'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', extraMicros: -5, expiresAt: expiry }, 'positive amount of micros'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', extraMicros: 1.5, expiresAt: expiry }, 'positive amount of micros'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', extraMicros: 5 }, 'ISO 8601 expiry'],
      [{ targetKind: 'unit', targetId: 'eng', window: 'daily', extraMicros: 5, expiresAt: 'tomorrow' }, 'ISO 8601 expiry'],
    ] as const) {
      const response = await post(body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).code, JSON.stringify(body)).toBe('invalid_request')
      expect(errorOf(response).message, JSON.stringify(body)).toContain(message)
    }
  })

  it('refuses a revocation without an assertion id, principal or expiry', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const post = (body: unknown) => api.handle(request(token, {
      method: 'POST', path: '/admin/service-accounts/revoke', body,
    }))

    for (const [body, message] of [
      [{}, 'needs a jti'],
      [{ jti: 'assertion-1' }, 'needs a principal id'],
      [{ jti: 'assertion-1', principalId: 'svc-ci' }, 'ISO 8601 expiry'],
      [{ jti: 'assertion-1', principalId: 'svc-ci', expiresAt: 'tomorrow' }, 'ISO 8601 expiry'],
    ] as const) {
      const response = await post(body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).code, JSON.stringify(body)).toBe('invalid_request')
      expect(errorOf(response).message, JSON.stringify(body)).toContain(message)
    }
  })

  it('refuses a role mapping whose scope is malformed, foreign or already mapped', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const post = (body: unknown) => api.handle(request(token, {
      method: 'POST', path: '/admin/role-mappings', body,
    }))

    for (const [scope, message] of [
      ['acme//x', 'well-formed scope path'],
      ['acme/', 'well-formed scope path'],
      ['other', 'must belong to the authenticated organization'],
    ] as const) {
      const response = await post({ externalRole: 'auditor', gatewayRole: 'admin', scope })
      expect(response.status, scope).toBe(400)
      expect(errorOf(response).code, scope).toBe('invalid_request')
      expect(errorOf(response).message, scope).toContain(message)
    }

    const body = { externalRole: 'auditor', gatewayRole: 'admin' }
    expect((await post(body)).status).toBe(200)
    const duplicate = await post(body)
    expect(duplicate.status).toBe(400)
    expect(errorOf(duplicate).code).toBe('invalid_request')
    expect(errorOf(duplicate).message).toContain('already exists')
  })

  it('reports a directory patch refusal as an invalid request', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const created = await api.handle(request(token, {
      method: 'POST', path: '/admin/scim/Users', body: { userName: 'ada@acme.test' },
    }))
    const id = (created.body as { id: string }).id
    const patched = await api.handle(request(token, {
      method: 'PATCH',
      path: `/admin/scim/Users/${id}`,
      body: {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: '__proto__.polluted', value: 'yes' }],
      },
    }))
    expect(patched.status).toBe(400)
    expect(errorOf(patched).code).toBe('invalid_request')
    expect(errorOf(patched).message).toContain('reserved attribute')
  })

  it('separates a rejected registry candidate from a publisher failure', async () => {
    const port = (publish: RegistryPublicationPort['publish']): RegistryPublicationPort => ({
      current: () => undefined,
      publish,
    })

    const rejectedHarness = await build({
      registry: port(() => { throw new RegistryBundleError('invalid', 'a model needs at least one capability') }),
    })
    const rejected = await rejectedHarness.api.handle(request(await session(rejectedHarness.sessions), {
      method: 'POST', path: '/admin/registry/bundle', body: validRegistrySource(),
    }))
    expect(rejected.status).toBe(400)
    expect(errorOf(rejected).code).toBe('invalid_request')
    expect(errorOf(rejected).message).toContain('needs at least one capability')

    // A deployment-side bundle state (expired) is not the caller's candidate.
    const expiredHarness = await build({
      registry: port(() => { throw new RegistryBundleError('expired', 'the bundle expired') }),
    })
    const expired = await expiredHarness.api.handle(request(await session(expiredHarness.sessions), {
      method: 'POST', path: '/admin/registry/bundle', body: validRegistrySource(),
    }))
    expect(expired.status).toBe(500)
    expect(errorOf(expired).code).toBe('internal')

    // An untyped publisher fault is a server error and leaks nothing.
    for (const failure of [new Error('the registry store is unavailable'), 'the publisher exploded']) {
      const failingHarness = await build({ registry: port(() => { throw failure }) })
      const failed = await failingHarness.api.handle(request(await session(failingHarness.sessions), {
        method: 'POST', path: '/admin/registry/bundle', body: validRegistrySource(),
      }))
      expect(failed.status).toBe(500)
      expect(errorOf(failed).code).toBe('internal')
      expect(errorOf(failed).message).not.toContain('registry store')
      expect(errorOf(failed).message).not.toContain('exploded')
    }
  })
})

describe('the service-account revocation routes', () => {
  it('records a revocation, lists it, and refuses one without an assertion id', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const invalid = await api.handle(request(token, {
      method: 'POST', path: '/admin/service-accounts/revoke', body: {},
    }))
    expect(invalid.status).toBe(400)
    expect(errorOf(invalid).message).toContain('needs a jti')

    const revoked = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/service-accounts/revoke',
      body: {
        jti: 'assertion-1',
        principalId: 'svc-ci',
        expiresAt: '2027-01-01T00:00:00.000Z',
        reason: 'laptop lost',
      },
    }))
    expect(revoked.status).toBe(200)
    expect(revoked.body).toEqual({ revoked: true })

    const listed = await api.handle(request(token, { path: '/admin/service-accounts/revocations' }))
    expect(listed.status).toBe(200)
    expect(listed.body).toEqual([expect.objectContaining({ jti: 'assertion-1', reason: 'laptop lost' })])

    // A revocation without a reason is still a revocation.
    const anonymous = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/service-accounts/revoke',
      body: { jti: 'assertion-2', principalId: 'svc-ci', expiresAt: '2027-01-01T00:00:00.000Z' },
    }))
    expect(anonymous.status).toBe(200)
  })
})

describe('the key admin routes', () => {
  it('refuses an issue without a name, and an unknown key update, rotate or revoke', async () => {
    const unconfigured = await build()
    const anonymous = await session(unconfigured.sessions)
    const noService = await unconfigured.api.handle(request(anonymous, {
      method: 'POST', path: '/admin/keys', body: { name: 'ci' },
    }))
    expect(noService.status).toBe(400)
    expect(errorOf(noService).message).toContain('key management is not configured')

    for (const [method, path] of [
      ['GET', '/admin/keys'],
      ['PATCH', '/admin/keys/ghost'],
      ['POST', '/admin/keys/ghost/rotate'],
      ['POST', '/admin/keys/ghost/revoke'],
    ] as const) {
      const response = await unconfigured.api.handle(request(anonymous, { method, path, body: {} }))
      expect(response.status, `${method} ${path}`).toBe(400)
      expect(errorOf(response).message).toContain('key management is not configured')
    }

    const { api, sessions } = await build({ keyService: true })
    const token = await session(sessions)

    const unnamed = await api.handle(request(token, { method: 'POST', path: '/admin/keys', body: {} }))
    expect(unnamed.status).toBe(400)
    expect(errorOf(unnamed).message).toContain('needs a name')

    const updated = await api.handle(request(token, {
      method: 'PATCH', path: '/admin/keys/ghost', body: { name: 'x' },
    }))
    expect(updated.status).toBe(400)
    expect(errorOf(updated).message).toContain('no such key')

    const rotated = await api.handle(request(token, {
      method: 'POST', path: '/admin/keys/ghost/rotate', body: {},
    }))
    expect(rotated.status).toBe(400)

    const revoked = await api.handle(request(token, {
      method: 'POST', path: '/admin/keys/ghost/revoke', body: {},
    }))
    expect(revoked.status).toBe(400)
    expect((await api.handle(request(token, { path: '/admin/keys' }))).status).toBe(200)
  })

  it('treats a non-numeric rotate overlap as no overlap', async () => {
    const { api, sessions } = await build({ keyService: true })
    const token = await session(sessions)
    const issued = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/keys',
      body: { name: 'ci', models: ['mock/mock-chat'], operations: ['chat:complete'] },
    }))
    expect(issued.status).toBe(200)
    const id = (issued.body as { record: { id: string } }).record.id

    const rotated = await api.handle(request(token, {
      method: 'POST', path: `/admin/keys/${id}/rotate`, body: { overlapMs: 'soon' },
    }))
    expect(rotated.status).toBe(200)
    expect((rotated.body as { plaintext: string }).plaintext).toMatch(/^sk-gw-live-/)
  })
})

describe('the policy, settings and registry routes', () => {
  it('names the settings and policy surfaces the deployment did not configure', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const settings = await api.handle(request(token, { path: '/admin/settings' }))
    expect(settings.status).toBe(400)
    expect(errorOf(settings).message).toContain('settings are not configured')

    const bundle = await api.handle(request(token, { path: '/admin/policy/bundle' }))
    expect(bundle.status).toBe(400)
    expect(errorOf(bundle).message).toContain('no policy bundle has been compiled')

    const recompile = await api.handle(request(token, { method: 'POST', path: '/admin/policy/recompile' }))
    expect(recompile.status).toBe(400)
    expect(errorOf(recompile).message).toContain('policy distribution is not configured')
  })

  it('recompiles when distribution is wired, and still names a missing bundle', async () => {
    let refreshes = 0
    const { api, sessions } = await build({ onPolicyChanged: () => { refreshes += 1 } })
    const token = await session(sessions)

    const missing = await api.handle(request(token, { method: 'POST', path: '/admin/policy/recompile' }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no policy bundle has been compiled')
    expect(refreshes).toBe(1)

    const compiled = await build({
      onPolicyChanged: () => { refreshes += 1 },
      policyBundle: () => compilePolicyBundle(2, document(), signer),
    })
    const compiledToken = await session(compiled.sessions)
    const recompiled = await compiled.api.handle(request(compiledToken, { method: 'POST', path: '/admin/policy/recompile' }))
    expect(recompiled.status).toBe(200)
    expect((recompiled.body as { version: number }).version).toBe(2)
    expect((await compiled.api.handle(request(compiledToken, { path: '/admin/policy/bundle' }))).status).toBe(200)
  })

  it('answers 501 when registry distribution is unconfigured or unpublished', async () => {
    const absent = await build()
    const absentToken = await session(absent.sessions)
    const unconfigured = await absent.api.handle(request(absentToken, { path: '/admin/registry/bundle' }))
    expect(unconfigured.status).toBe(501)
    expect(errorOf(unconfigured).code).toBe('not_configured')

    const empty = await build({ registry: registryPort(undefined) })
    const emptyToken = await session(empty.sessions)
    const unpublished = await empty.api.handle(request(emptyToken, { path: '/admin/registry/bundle' }))
    expect(unpublished.status).toBe(501)
    expect(errorOf(unpublished).message).toContain('no registry bundle has been published')
  })

  it('serves the current unsigned registry snapshot', async () => {
    const { api, sessions } = await build({ registry: registryPort(snapshotOf([{ id: 'gpt-4o' }], 4)) })
    const token = await session(sessions)
    const response = await api.handle(request(token, { path: '/admin/registry/bundle' }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ generation: 4, signature: '' })
    expect(response.body).toHaveProperty('models', [{ id: 'gpt-4o' }])
  })

  it('refuses a registry publish without providers or with an unusable provider endpoint', async () => {
    const { api, sessions } = await build({ registry: registryPort(undefined) })
    const token = await session(sessions)

    for (const [body, message] of [
      [{}, 'needs providers and at least one model'],
      [{ providers: [], models: [] }, 'needs providers and at least one model'],
      [{ providers: [{}], models: [{ id: 'm' }] }, 'provider 1 needs an id'],
      [{ providers: [{ id: 'p', protocol: 'anthropic' }], models: [{ id: 'm' }] }, 'needs protocol "openai"'],
      [{ providers: [{ id: 'p', protocol: 'openai' }], models: [{ id: 'm' }] }, 'needs a baseUrl'],
      [{ providers: [{ id: 'p', protocol: 'openai', baseUrl: 'not a url' }], models: [{ id: 'm' }] }, 'valid HTTP(S) baseUrl'],
      [{ providers: [{ id: 'p', protocol: 'openai', baseUrl: 'ftp://host/v1', credentialRef: 'R' }], models: [{ id: 'm' }] }, 'credential-free HTTP(S)'],
      [{ providers: [{ id: 'p', protocol: 'openai', baseUrl: 'https://user:pass@host/v1', credentialRef: 'R' }], models: [{ id: 'm' }] }, 'credential-free HTTP(S)'],
      [{ providers: [{ id: 'p', protocol: 'openai', baseUrl: 'https://host/v1?x=1', credentialRef: 'R' }], models: [{ id: 'm' }] }, 'credential-free HTTP(S)'],
      [{ providers: [{ id: 'p', protocol: 'openai', baseUrl: 'https://host/v1' }], models: [{ id: 'm' }] }, 'needs a credentialRef'],
    ] as const) {
      const response = await api.handle(request(token, { method: 'POST', path: '/admin/registry/bundle', body }))
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).message).toContain(message)
    }
  })

  it('refuses a provider region and health or tier fields it does not know', async () => {
    const { api, sessions } = await build({ registry: registryPort(undefined) })
    const token = await session(sessions)
    const provider = { id: 'p', protocol: 'openai', baseUrl: 'https://host/v1', credentialRef: 'R' }

    for (const [body, message] of [
      [{ providers: [{ ...provider, region: 7 }], models: [{ id: 'm' }] }, 'invalid region'],
      [{ providers: [{ ...provider, secret: 'x' }], models: [{ id: 'm' }] }, 'unsupported field "secret"'],
      [{ providers: [provider], models: [{ id: 'm', targets: [{ provider: 'p', health: { state: 'up', evil: 1 } }] }] }, 'unsupported field "evil"'],
      [{ providers: [provider], models: [{ id: 'm', pricing: { inputPer1k: 1, tiers: [{ fromInputTokens: 1, evil: 1 }] } }] }, 'unsupported field "evil"'],
      [{ providers: [provider], models: [{ id: 'm', nested: { signingKey: 'x' } }] }, 'signing key'],
    ] as const) {
      const response = await api.handle(request(token, { method: 'POST', path: '/admin/registry/bundle', body }))
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).message).toContain(message)
    }
  })

  it('refuses a publisher that does not return the generation it was asked for', async () => {
    const stale = await build({
      registry: registryPort(snapshotOf([], -1)),
    })
    const staleToken = await session(stale.sessions)
    const invalidGeneration = await stale.api.handle(request(staleToken, {
      method: 'POST', path: '/admin/registry/bundle', body: validRegistrySource(),
    }))
    expect(invalidGeneration.status).toBe(400)
    expect(errorOf(invalidGeneration).message).toContain('invalid generation')

    const exhausted = await build({
      registry: registryPort(snapshotOf([], Number.MAX_SAFE_INTEGER)),
    })
    const exhaustedToken = await session(exhausted.sessions)
    const noRoom = await exhausted.api.handle(request(exhaustedToken, {
      method: 'POST', path: '/admin/registry/bundle', body: validRegistrySource(),
    }))
    expect(noRoom.status).toBe(400)
    expect(errorOf(noRoom).message).toContain('generation is exhausted')

    const wrong = await build({
      registry: registryPort(undefined, () => snapshotOf([], 99)),
    })
    const wrongToken = await session(wrong.sessions)
    const mismatch = await wrong.api.handle(request(wrongToken, {
      method: 'POST', path: '/admin/registry/bundle', body: validRegistrySource(),
    }))
    expect(mismatch.status).toBe(400)
    expect(errorOf(mismatch).message).toContain('did not return the generation it was asked to publish')
  })

  it('publishes through a port that carries no registry signer', async () => {
    // The signer field is gone from the port; a composition with none publishes
    // an unsigned generation.
    const unsignedPort: RegistryPublicationPort = {
      current: () => undefined,
      publish: () => snapshotOf([], 1),
    }
    const { api, sessions } = await build({ registry: unsignedPort })
    const token = await session(sessions)
    const response = await api.handle(request(token, {
      method: 'POST', path: '/admin/registry/bundle', body: validRegistrySource(),
    }))
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ accepted: true, generation: 1 })
  })
})

describe('the cache advisor route', () => {
  it('refuses an advisor query without a model, a valid prefix size or a call count', async () => {
    const { api, sessions } = await build({ registry: registryPort(snapshotOf([{ id: 'priced', pricing: { inputPer1k: 2 } }])) })
    const token = await session(sessions)
    const query = (values: Record<string, string>) => request(token, { path: '/admin/cache/economics', query: values })

    const noModel = await api.handle(query({}))
    expect(noModel.status).toBe(400)
    expect(errorOf(noModel).message).toContain('needs a model')

    const badPrefix = await api.handle(query({ model: 'priced', prefixTokens: '-1' }))
    expect(badPrefix.status).toBe(400)
    expect(errorOf(badPrefix).message).toContain('prefixTokens must be a non-negative integer')

    const badCalls = await api.handle(query({ model: 'priced', calls: '0' }))
    expect(badCalls.status).toBe(400)
    expect(errorOf(badCalls).message).toContain('calls must be an integer of at least 1')
  })

  it('refuses a model entry whose card cannot price a cache', async () => {
    const { api, sessions } = await build({
      registry: registryPort(snapshotOf([
        null,
        { id: 'string-pricing', pricing: 'not-an-object' },
        { id: 'zero-input', pricing: { inputPer1k: 0 } },
      ])),
    })
    const token = await session(sessions)
    for (const model of ['string-pricing', 'zero-input']) {
      const response = await api.handle(request(token, {
        path: '/admin/cache/economics',
        query: { model, prefixTokens: '1000', calls: '2' },
      }))
      expect(response.status, model).toBe(400)
      expect(errorOf(response).message).toContain('no input price')
    }
  })

  it('prices a card that has a read discount but no write price', async () => {
    const { api, sessions } = await build({
      registry: registryPort(snapshotOf([{ id: 'priced', pricing: { inputPer1k: 2, cacheReadPer1k: 0.5 } }])),
    })
    const token = await session(sessions)
    const response = await api.handle(request(token, {
      path: '/admin/cache/economics',
      query: { model: 'priced', prefixTokens: '1000', calls: '2' },
    }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      model: 'priced',
      inputPer1M: 2_000,
      readMultiplier: 0.25,
      writeMultiplier: 1,
      worthwhile: true,
    })
  })
})

describe('the catalog, usage and chargeback routes', () => {
  it('answers not found when the data plane has not reported a catalog', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const response = await api.handle(request(token, { path: '/admin/catalog' }))
    expect(response.status).toBe(400)
    expect(errorOf(response).message).toContain('has not reported a catalog yet')
  })

  it('holds price writes while the organization is frozen, and accepts an unchanged card', async () => {
    const database = new SqliteDatabase(':memory:')
    const harness = await build({ database })
    const reconciler = new InvoiceReconciler(database, { usage: harness.store, audit: harness.audit })
    const { api, sessions } = await build({ database, store: harness.store, reconciler })
    const token = await session(sessions)
    await harness.store.upsertUsage({ orgId: 'acme' }, [usageRow()])
    await harness.store.saveCatalog({ orgId: 'acme' }, {
      generatedAt: 'a',
      rateCard: { version: 'v1', skus: { a: { in: 1 } } },
    })

    const drift = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/chargeback/reconciliations',
      body: { period: '2026-10', invoice: [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 900 }] },
    }))
    expect(drift.status).toBe(200)
    expect(drift.body).toMatchObject({ outcome: 'drift', freeze: { frozen: true } })

    const moved = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/runtime-report',
      body: { generatedAt: 'b', rateCard: { version: 'v2', skus: { a: { in: 2 } } } },
    }))
    expect(moved.status).toBe(409)
    expect(errorOf(moved).code).toBe('catalog_frozen')
    expect(moved.body).toMatchObject({
      error: { period: '2026-10', runId: expect.any(String), drift: expect.any(Number) },
    })

    // A data-plane restart that reports the same prices is not a price move.
    const unchanged = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/runtime-report',
      body: { generatedAt: 'c', rateCard: { skus: { a: { in: 1 } }, version: 'v1' } },
    }))
    expect(unchanged.status).toBe(200)
    expect(unchanged.body).toEqual({ accepted: true })
  })

  it('refuses a usage batch that is not a list, too large, or from another tenant', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const post = (body: unknown) => api.handle(request(token, { method: 'POST', path: '/admin/usage', body }))

    const notAList = await post({})
    expect(notAList.status).toBe(400)
    expect(errorOf(notAList).message).toContain('records array')

    const tooLarge = await post({ records: Array.from({ length: 1_001 }, () => ({ tenant: 'acme' })) })
    expect(tooLarge.status).toBe(400)
    expect(errorOf(tooLarge).message).toContain('at most 1000 rows')

    const foreign = await post({ records: [{ tenant: 'globex' }] })
    expect(foreign.status).toBe(400)
    expect(errorOf(foreign).message).toContain('authenticated organization')

    const accepted = await post({ records: [usageRow()] })
    expect(accepted.status).toBe(200)
    expect(accepted.body).toEqual({ accepted: 1 })
    const count = await api.handle(request(token, { path: '/admin/usage' }))
    expect(count.body).toMatchObject({
      count: 1,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    })
  })

  it('refuses a close with a malformed period or an unknown allocation policy', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const close = (body: unknown) => api.handle(request(token, { method: 'POST', path: '/admin/chargeback/close', body }))

    const period = await close({ period: 'October' })
    expect(period.status).toBe(400)
    expect(errorOf(period).message).toContain('YYYY-MM period')

    const policy = await close({ period: '2026-10', policy: 'not-a-policy' })
    expect(policy.status).toBe(400)
    expect(errorOf(policy).message).toContain('unknown allocation policy')
  })

  it('reads compression savings for a period, skipping rows without compression facts', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions)
    await store.upsertUsage({ orgId: 'acme' }, [
      usageRow({
        requestId: 'applied-1',
        model: 'alpha',
        costMicros: 1_000,
        compression: { applied: true, stage: 'extractive', tokensBefore: 100, tokensAfter: 60, estimatedSavedMicros: 250 },
      }),
      usageRow({
        requestId: 'applied-2',
        model: 'beta',
        costMicros: 2_000,
        compression: { applied: true, stage: 'extractive', tokensBefore: 100, tokensAfter: 80, estimatedSavedMicros: 100 },
      }),
      // A compressed row without the estimate field contributes 0 to the
      // estimate, but its real billed cost still counts.
      usageRow({
        requestId: 'skipped-1',
        model: 'alpha',
        costMicros: 500,
        compression: { applied: false, stage: 'extractive', tokensBefore: 40, tokensAfter: 40 },
      }),
      usageRow({
        requestId: 'degraded-1',
        model: 'beta',
        costMicros: 700,
        compression: { applied: true, degraded: true, stage: 'extractive', tokensBefore: 200, tokensAfter: 200 },
      }),
      // A row with no `compression` block is not a measurement: skip it, and
      // neither its billed cost nor any estimate contributes.
      usageRow({ requestId: 'no-facts', model: 'alpha' }),
    ])

    const response = await api.handle(request(token, {
      path: '/admin/usage/compression',
      query: { period: '2026-10' },
    }))
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      period: '2026-10',
      requests: 4,
      applied: 2,
      skipped: 1,
      degraded: 1,
      tokensBefore: 440,
      tokensAfter: 380,
      savedTokens: 60,
      // 1,000 + 2,000 + 500 + 700 over the four compressed rows; the no-facts
      // row's 1,000 is excluded. Estimates 250 + 100; the two rows without the
      // field contribute 0.
      billedCostMicros: 4_200,
      estimatedSavedMicros: 350,
      savedRatio: 60 / 440,
      byModel: [
        { model: 'alpha', requests: 2, applied: 1, tokensBefore: 140, tokensAfter: 100, savedTokens: 40 },
        { model: 'beta', requests: 2, applied: 1, tokensBefore: 300, tokensAfter: 280, savedTokens: 20 },
      ],
    })
  })

  it('orders byModel by saved tokens descending, not by read order', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions)
    await store.upsertUsage({ orgId: 'acme' }, [
      usageRow({
        requestId: 'a-small',
        model: 'small',
        compression: { applied: true, stage: 'extractive', tokensBefore: 50, tokensAfter: 45 },
      }),
      usageRow({
        requestId: 'b-large',
        model: 'large',
        compression: { applied: true, stage: 'extractive', tokensBefore: 50, tokensAfter: 10 },
      }),
      usageRow({
        requestId: 'c-zero',
        model: 'zero',
        compression: { applied: false, stage: 'extractive', tokensBefore: 50, tokensAfter: 50 },
      }),
    ])

    const response = await api.handle(request(token, {
      path: '/admin/usage/compression',
      query: { period: '2026-10' },
    }))
    expect(response.status).toBe(200)
    const models = (response.body as { byModel: Array<{ model: string; savedTokens: number }> }).byModel
    expect(models.map(model => model.model)).toEqual(['large', 'small', 'zero'])
    expect(models.map(model => model.savedTokens)).toEqual([40, 5, 0])
  })

  it('returns zeros and a null ratio for periods with no tokens saved', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions)
    const read = (period: string) => api.handle(request(token, {
      path: '/admin/usage/compression',
      query: { period },
    }))

    const empty = await read('2026-03')
    expect(empty.status).toBe(200)
    expect(empty.body).toEqual({
      period: '2026-03',
      requests: 0,
      applied: 0,
      skipped: 0,
      degraded: 0,
      tokensBefore: 0,
      tokensAfter: 0,
      savedTokens: 0,
      billedCostMicros: 0,
      estimatedSavedMicros: 0,
      savedRatio: null,
      byModel: [],
    })

    // Observations with a zero token base must not manufacture a 0 % ratio.
    await store.upsertUsage({ orgId: 'acme' }, [usageRow({
      requestId: 'zero-base',
      completedAt: '2026-03-05T10:00:00.000Z',
      compression: { applied: false, stage: 'extractive', tokensBefore: 0, tokensAfter: 0 },
    })])
    const zeroBase = await read('2026-03')
    expect(zeroBase.status).toBe(200)
    expect(zeroBase.body).toMatchObject({ requests: 1, tokensBefore: 0, savedRatio: null })
  })

  it('refuses a compression read without a YYYY-MM period', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const read = (query?: Record<string, string>) => api.handle(request(token, {
      path: '/admin/usage/compression',
      ...(query === undefined ? {} : { query }),
    }))

    for (const query of [undefined, {}, { period: 'October' }, { period: '2026/10' }, { period: '2026-13' }]) {
      const response = await read(query)
      expect(response.status).toBe(400)
      expect(errorOf(response).message).toContain('YYYY-MM period')
    }
  })

  it('closes a period and serves the statement in every export shape', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const closed = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/chargeback/close',
      body: {
        period: '2026-10',
        timezone: 'Europe/Berlin',
        policy: 'direct',
        policyVersion: 'v1',
        headcounts: { eng: 1 },
      },
    }))
    expect(closed.status).toBe(200)
    const statement = closed.body as { id: string; period: string }
    expect(statement.period).toBe('2026-10')

    const listed = await api.handle(request(token, { path: '/admin/chargeback/statements' }))
    expect(listed.status).toBe(200)
    expect(listed.body).toEqual([expect.objectContaining({ id: statement.id })])

    expect((await api.handle(request(token, { path: `/admin/chargeback/statements/${statement.id}` }))).status).toBe(200)

    const focus = await api.handle(request(token, { path: `/admin/chargeback/statements/${statement.id}/focus` }))
    expect(focus.status).toBe(200)
    expect((focus.body as { csv: string }).csv).toContain('ChargePeriodStart')

    const xlsx = await api.handle(request(token, { path: `/admin/chargeback/statements/${statement.id}/xlsx` }))
    expect(xlsx.body).toMatchObject({ format: 'xlsx', filename: 'chargeback-2026-10.xlsx' })
    expect((xlsx.body as { base64: string }).base64.length).toBeGreaterThan(0)

    const pdf = await api.handle(request(token, { path: `/admin/chargeback/statements/${statement.id}/pdf` }))
    expect(pdf.body).toMatchObject({ format: 'pdf', filename: 'chargeback-2026-10.pdf' })

    for (const suffix of ['', '/focus', '/xlsx', '/pdf']) {
      const missing = await api.handle(request(token, { path: `/admin/chargeback/statements/ghost${suffix}` }))
      expect(missing.status, suffix).toBe(400)
      expect(errorOf(missing).message).toContain('no such chargeback statement')
    }
  })

  it('stamps the gateway currency into a close that names none, defaulting to USD', async () => {
    const closeWith = async (currency?: GatewayCurrency): Promise<string> => {
      const { api, sessions } = await build(currency === undefined ? {} : { currency })
      const token = await session(sessions)
      const closed = await api.handle(request(token, {
        method: 'POST',
        path: '/admin/chargeback/close',
        body: { period: '2026-10', timezone: 'UTC' },
      }))
      expect(closed.status).toBe(200)
      return (closed.body as { currency: string }).currency
    }
    expect(await closeWith()).toBe('USD')
    expect(await closeWith('CNY')).toBe('CNY')
  })

  it('refuses a reconciliation with a malformed invoice, period, timezone or threshold', async () => {
    const database = new SqliteDatabase(':memory:')
    const harness = await build({ database })
    const reconciler = new InvoiceReconciler(database, { usage: harness.store, audit: harness.audit })
    const { api, sessions } = await build({ database, store: harness.store, reconciler })
    const token = await session(sessions)
    const invoice = [{ skuId: 's', costMicros: 1 }]
    const run = (body: unknown) => api.handle(request(token, {
      method: 'POST', path: '/admin/chargeback/reconciliations', body,
    }))

    const emptyInvoice = await run({ period: '2026-10', invoice: [] })
    expect(emptyInvoice.status).toBe(400)
    expect(errorOf(emptyInvoice).message).toContain('one or more lines')

    const noSku = await run({ period: '2026-10', invoice: [{ costMicros: 1 }] })
    expect(noSku.status).toBe(400)
    expect(errorOf(noSku).message).toContain('needs a skuId')

    const fractional = await run({ period: '2026-10', invoice: [{ skuId: 's', costMicros: 1.5 }] })
    expect(fractional.status).toBe(400)
    expect(errorOf(fractional).message).toContain('non-negative integer costMicros')

    const numericPeriod = await run({ period: 5, invoice })
    expect(numericPeriod.status).toBe(400)
    expect(errorOf(numericPeriod).message).toContain('YYYY-MM period')

    const timezone = await run({ period: '2026-10', invoice, timezone: 5 })
    expect(timezone.status).toBe(400)
    expect(errorOf(timezone).message).toContain('IANA name')

    const threshold = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/chargeback/reconciliations',
      body: { period: '2026-10', invoice, threshold: 1.5 },
    }))
    expect(threshold.status).toBe(400)
    expect(errorOf(threshold).message).toContain('ratio between 0 and 1')

    const reason = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/chargeback/reconciliations/accept',
      body: { reason: 5 },
    }))
    expect(reason.status).toBe(400)
    expect(errorOf(reason).message).toContain('reason must be a string')
  })

  it('accepts invoice lines under either key name', async () => {
    const database = new SqliteDatabase(':memory:')
    const harness = await build({ database })
    const reconciler = new InvoiceReconciler(database, { usage: harness.store, audit: harness.audit })
    const { api, sessions } = await build({ database, store: harness.store, reconciler })
    const token = await session(sessions)

    const response = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/chargeback/reconciliations',
      body: { period: '2026-10', lines: [{ skuId: 's', costMicros: 1 }] },
    }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ period: '2026-10' })
  })

  it('answers 501 on every reconciliation route when no reconciler is configured', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    for (const [method, path, body] of [
      ['GET', '/admin/chargeback/reconciliations', undefined],
      ['GET', '/admin/chargeback/reconciliations/2026-10', undefined],
      ['POST', '/admin/chargeback/reconciliations', { period: '2026-10', invoice: [{ skuId: 's', costMicros: 1 }] }],
      ['POST', '/admin/chargeback/reconciliations/accept', {}],
    ] as const) {
      const response = await api.handle(request(token, {
        method,
        path,
        ...(body === undefined ? {} : { body }),
      }))
      expect(response.status, `${method} ${path}`).toBe(501)
      expect(errorOf(response).code).toBe('not_configured')
    }
  })

  it('reads the newest reconciliation and one named period', async () => {
    const database = new SqliteDatabase(':memory:')
    const harness = await build({ database })
    const reconciler = new InvoiceReconciler(database, { usage: harness.store, audit: harness.audit })
    const { api, sessions } = await build({ database, store: harness.store, reconciler })
    const token = await session(sessions)
    await harness.store.upsertUsage({ orgId: 'acme' }, [usageRow()])
    await api.handle(request(token, {
      method: 'POST',
      path: '/admin/chargeback/reconciliations',
      body: { period: '2026-10', invoice: [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000 }] },
    }))

    const list = await api.handle(request(token, { path: '/admin/chargeback/reconciliations' }))
    expect(list.status).toBe(200)
    expect(list.body).toMatchObject({ latest: { period: '2026-10' }, freeze: { frozen: false } })

    const one = await api.handle(request(token, { path: '/admin/chargeback/reconciliations/2026-10' }))
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject({ latest: { period: '2026-10' } })

    const absent = await api.handle(request(token, { path: '/admin/chargeback/reconciliations/2026-09' }))
    expect(absent.status).toBe(200)
    expect(absent.body).toMatchObject({ latest: null })
  })
})

describe('the audit routes', () => {
  it('filters the trail by actor, target, since and limit on both methods', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    await api.handle(request(token, {
      method: 'POST', path: '/admin/org/departments', body: { id: 'eng', name: 'Engineering' },
    }))

    const body = {
      actor: 'admin@acme',
      target: 'acme',
      since: '2026-01-01T00:00:00.000Z',
      limit: 10,
    }
    const filtered = await api.handle(request(token, { method: 'POST', path: '/admin/audit', body }))
    expect(filtered.status).toBe(200)
    expect((filtered.body as { entries: unknown[]; count: number }).count).toBeGreaterThan(0)

    const read = await api.handle(request(token, { path: '/admin/audit', body }))
    expect(read.status).toBe(200)
    expect((read.body as { entries: Array<{ actor: string }> }).entries.every(entry => entry.actor === 'admin@acme')).toBe(true)
  })

  it('refuses a pinned head that is not an object or names no chain', async () => {
    const { api, sessions } = await build({ auditEvidence: { chains: new Map() } })
    const token = await session(sessions)
    const verify = (body: unknown) => api.handle(request(token, { method: 'POST', path: '/admin/audit/verify', body }))

    const noChain = await verify({})
    expect(noChain.status).toBe(400)
    expect(errorOf(noChain).message).toContain('no audit chain named ""')

    const chain = { chainId: 'inference', records: async function* () {}, checkpoint: async () => undefined }
    const withChain = await build({ auditEvidence: { chains: new Map([['inference', chain]]) } })
    const chainToken = await session(withChain.sessions)
    const notAnObject = await withChain.api.handle(request(chainToken, {
      method: 'POST', path: '/admin/audit/verify', body: { expectedHead: 'nope' },
    }))
    expect(notAnObject.status).toBe(400)
    expect(errorOf(notAnObject).message).toContain('must be an object')

    const badSeq = await withChain.api.handle(request(chainToken, {
      method: 'POST', path: '/admin/audit/verify', body: { expectedHead: { seq: -1, hash: 'a'.repeat(64) } },
    }))
    expect(badSeq.status).toBe(400)
    expect(errorOf(badSeq).message).toContain('non-negative integer')

    const badHash = await withChain.api.handle(request(chainToken, {
      method: 'POST', path: '/admin/audit/verify', body: { expectedHead: { seq: 1, hash: 'zz' } },
    }))
    expect(badHash.status).toBe(400)
    expect(errorOf(badHash).message).toContain('64-character lowercase hex')
  })
})

describe('the SCIM provisioning surface', () => {
  it('refuses a user or a group without its required name attribute', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    const user = await api.handleScim(scimRequest('scim-secret', { method: 'POST', path: '/scim/Users', body: {} }))
    expect(user.status).toBe(400)
    expect((user.body as { detail: string }).detail).toContain('needs a userName')

    const group = await api.handleScim(scimRequest('scim-secret', { method: 'POST', path: '/scim/Groups', body: {} }))
    expect(group.status).toBe(400)
    expect((group.body as { detail: string }).detail).toContain('needs a displayName')
  })

  it('reads, replaces, patches and deletes a provisioned user, and reports a missing one', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    const created = await api.handleScim(scimRequest('scim-secret', {
      method: 'POST', path: '/scim/Users', body: { userName: 'ada@acme.test' },
    }))
    expect(created.status).toBe(201)
    const id = (created.body as { id: string }).id

    const read = await api.handleScim(scimRequest('scim-secret', { path: `/scim/Users/${id}` }))
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ id, userName: 'ada@acme.test' })

    const missing = await api.handleScim(scimRequest('scim-secret', { path: '/scim/Users/ghost' }))
    expect(missing.status).toBe(404)
    expect((missing.body as { detail: string }).detail).toContain('no such SCIM user')

    const noName = await api.handleScim(scimRequest('scim-secret', {
      method: 'PUT', path: `/scim/Users/${id}`, body: { displayName: 'Ada' },
    }))
    expect(noName.status).toBe(400)
    expect((noName.body as { detail: string }).detail).toContain('needs a userName')

    const replaced = await api.handleScim(scimRequest('scim-secret', {
      method: 'PUT', path: `/scim/Users/${id}`, body: { userName: 'ada@acme.test', displayName: 'Ada Lovelace' },
    }))
    expect(replaced.status).toBe(200)
    expect(replaced.body).toMatchObject({ displayName: 'Ada Lovelace' })

    const replaceMissing = await api.handleScim(scimRequest('scim-secret', {
      method: 'PUT', path: '/scim/Users/ghost', body: { userName: 'x' },
    }))
    expect(replaceMissing.status).toBe(404)

    const patched = await api.handleScim(scimRequest('scim-secret', {
      method: 'PATCH',
      path: `/scim/Users/${id}`,
      body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'displayName', value: 'Ada L.' }] },
    }))
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ displayName: 'Ada L.' })

    const patchMissing = await api.handleScim(scimRequest('scim-secret', {
      method: 'PATCH', path: '/scim/Users/ghost', body: {},
    }))
    expect(patchMissing.status).toBe(404)

    expect((await api.handleScim(scimRequest('scim-secret', { method: 'DELETE', path: `/scim/Users/${id}` }))).status).toBe(204)
    const deleteMissing = await api.handleScim(scimRequest('scim-secret', { method: 'DELETE', path: '/scim/Users/ghost' }))
    expect(deleteMissing.status).toBe(404)
  })

  it('reads, replaces, patches and deletes a provisioned group, and reports a missing one', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    const created = await api.handleScim(scimRequest('scim-secret', {
      method: 'POST', path: '/scim/Groups', body: { displayName: 'platform', members: [] },
    }))
    expect(created.status).toBe(201)
    const id = (created.body as { id: string }).id

    const listed = await api.handleScim(scimRequest('scim-secret', { path: '/scim/Groups' }))
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({ totalResults: 1 })

    expect((await api.handleScim(scimRequest('scim-secret', { path: `/scim/Groups/${id}` }))).status).toBe(200)
    const missing = await api.handleScim(scimRequest('scim-secret', { path: '/scim/Groups/ghost' }))
    expect(missing.status).toBe(404)
    expect((missing.body as { detail: string }).detail).toContain('no such SCIM group')

    const noName = await api.handleScim(scimRequest('scim-secret', {
      method: 'PUT', path: `/scim/Groups/${id}`, body: {},
    }))
    expect(noName.status).toBe(400)
    expect((noName.body as { detail: string }).detail).toContain('needs a displayName')

    const replaced = await api.handleScim(scimRequest('scim-secret', {
      method: 'PUT', path: `/scim/Groups/${id}`, body: { displayName: 'platform-core' },
    }))
    expect(replaced.status).toBe(200)
    expect(replaced.body).toMatchObject({ displayName: 'platform-core' })
    expect((await api.handleScim(scimRequest('scim-secret', {
      method: 'PUT', path: '/scim/Groups/ghost', body: { displayName: 'x' },
    }))).status).toBe(404)

    const patched = await api.handleScim(scimRequest('scim-secret', {
      method: 'PATCH',
      path: `/scim/Groups/${id}`,
      body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'displayName', value: 'platform-v2' }] },
    }))
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ displayName: 'platform-v2' })
    expect((await api.handleScim(scimRequest('scim-secret', {
      method: 'PATCH', path: '/scim/Groups/ghost', body: {},
    }))).status).toBe(404)

    expect((await api.handleScim(scimRequest('scim-secret', { method: 'DELETE', path: `/scim/Groups/${id}` }))).status).toBe(204)
    expect((await api.handleScim(scimRequest('scim-secret', { method: 'DELETE', path: '/scim/Groups/ghost' }))).status).toBe(404)
  })

  it('answers the schema discovery document and 404 for an unknown SCIM route', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    const schemas = await api.handleScim(scimRequest('scim-secret', { path: '/scim/Schemas' }))
    expect(schemas.status).toBe(200)
    expect(schemas.body).toMatchObject({ totalResults: 2 })

    const unknown = await api.handleScim(scimRequest('scim-secret', { path: '/scim/Nope' }))
    expect(unknown.status).toBe(404)
    expect((unknown.body as { error: { message: string } }).error.message).toContain('no SCIM route')
  })

  it('bounds a page by startIndex and count', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    for (const userName of ['a@acme.test', 'b@acme.test']) {
      await api.handleScim(scimRequest('scim-secret', { method: 'POST', path: '/scim/Users', body: { userName } }))
    }
    const list = (query: Record<string, string>) => api.handleScim(scimRequest('scim-secret', { path: '/scim/Users', query }))

    // A non-positive start index is the first page; a zero count is an empty
    // page, not the whole list.
    expect((await list({ startIndex: '0' })).body).toMatchObject({ startIndex: 1 })
    expect((await list({ startIndex: 'abc' })).body).toMatchObject({ startIndex: 1 })
    expect((await list({ count: '0' })).body).toMatchObject({ itemsPerPage: 0, Resources: [] })
    // A negative or unparseable count falls back to the default page size.
    expect((await list({ count: '-1' })).body).toMatchObject({ totalResults: 2, itemsPerPage: 2 })
    expect((await list({ count: 'abc' })).body).toMatchObject({ itemsPerPage: 2 })
  })

  it('accepts the provisioning token in an array-valued authorization header', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    const response = await api.handleScim({
      method: 'GET',
      path: '/scim/Users',
      headers: { authorization: ['Bearer scim-secret'] },
    })
    expect(response.status).toBe(200)
  })

  it('refuses a provisioning token of the wrong length and of the right length', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    for (const token of ['short', 'scim-secreT']) {
      const response = await api.handleScim(scimRequest(token))
      expect(response.status, token).toBe(401)
    }
  })

  it('refuses a duplicate user as an invalid SCIM request', async () => {
    const { api } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
    const body = { userName: 'dup@acme.test' }
    expect((await api.handleScim(scimRequest('scim-secret', { method: 'POST', path: '/scim/Users', body }))).status).toBe(201)
    const duplicate = await api.handleScim(scimRequest('scim-secret', { method: 'POST', path: '/scim/Users', body }))
    expect(duplicate.status).toBe(400)
    expect((duplicate.body as { detail: string }).detail).toContain('already exists')
  })
})

describe('the admin SCIM routes', () => {
  it('lists users with a filter, and refuses to create one without a user name', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const create = (body: unknown) => api.handle(request(token, { method: 'POST', path: '/admin/scim/Users', body }))

    const invalid = await create({ displayName: 'Ada' })
    expect(invalid.status).toBe(400)
    expect(errorOf(invalid).message).toContain('needs a userName')

    expect((await create({ userName: 'ada@acme.test' })).status).toBe(200)
    expect((await create({ userName: 'grace@acme.test' })).status).toBe(200)

    const filtered = await api.handle(request(token, {
      path: '/admin/scim/Users',
      body: { filter: 'userName eq "ada@acme.test"' },
    }))
    expect(filtered.status).toBe(200)
    expect((filtered.body as Array<{ userName: string }>).map(user => user.userName)).toEqual(['ada@acme.test'])
  })

  it('reads, patches and deletes admin SCIM users, reporting a missing one', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const created = await api.handle(request(token, {
      method: 'POST', path: '/admin/scim/Users', body: { userName: 'ada@acme.test' },
    }))
    const id = (created.body as { id: string }).id

    const read = await api.handle(request(token, { path: `/admin/scim/Users/${id}` }))
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ userName: 'ada@acme.test' })

    const patched = await api.handle(request(token, {
      method: 'PATCH',
      path: `/admin/scim/Users/${id}`,
      body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'displayName', value: 'Ada' }] },
    }))
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ displayName: 'Ada' })

    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const missing = await api.handle(request(token, {
        method,
        path: '/admin/scim/Users/ghost',
        ...(method === 'PATCH' ? { body: {} } : {}),
      }))
      expect(missing.status, method).toBe(400)
      expect(errorOf(missing).message).toMatch(/no( such)? SCIM user/)
    }

    const deleted = await api.handle(request(token, { method: 'DELETE', path: `/admin/scim/Users/${id}` }))
    expect(deleted.status).toBe(200)
    expect(deleted.body).toEqual({ deleted: true })
  })

  it('creates, patches and deletes admin SCIM groups, reporting a missing one', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)

    const invalid = await api.handle(request(token, { method: 'POST', path: '/admin/scim/Groups', body: {} }))
    expect(invalid.status).toBe(400)
    expect(errorOf(invalid).message).toContain('needs a displayName')

    const created = await api.handle(request(token, {
      method: 'POST', path: '/admin/scim/Groups', body: { displayName: 'platform' },
    }))
    expect(created.status).toBe(200)
    const id = (created.body as { id: string }).id

    const listed = await api.handle(request(token, { path: '/admin/scim/Groups' }))
    expect(listed.status).toBe(200)
    expect((listed.body as Array<{ id: string }>).map(group => group.id)).toEqual([id])

    const read = await api.handle(request(token, { path: `/admin/scim/Groups/${id}` }))
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ displayName: 'platform' })

    const patched = await api.handle(request(token, {
      method: 'PATCH',
      path: `/admin/scim/Groups/${id}`,
      body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'displayName', value: 'platform-v2' }] },
    }))
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ displayName: 'platform-v2' })

    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const missing = await api.handle(request(token, {
        method,
        path: '/admin/scim/Groups/ghost',
        ...(method === 'PATCH' ? { body: {} } : {}),
      }))
      expect(missing.status, method).toBe(400)
      expect(errorOf(missing).message).toMatch(/no( such)? SCIM group/)
    }

    const deleted = await api.handle(request(token, { method: 'DELETE', path: `/admin/scim/Groups/${id}` }))
    expect(deleted.status).toBe(200)
    expect(deleted.body).toEqual({ deleted: true })
  })
})

describe('a failing store', () => {
  it('audits a store failure as an error rather than reporting success', async () => {
    const database = new SqliteDatabase(':memory:')
    const store = failingStore(database, 'listOrgUnits')
    const { api, sessions, audit } = await build({ database, store })
    const token = await session(sessions)

    const response = await api.handle(request(token))
    expect(response.status).toBe(500)
    // The wire body names the failure class; the store's message stays in the
    // audit record, never on the response.
    expect(errorOf(response).code).toBe('internal')
    expect(errorOf(response).message).not.toContain('database is unavailable')
    const entries = await audit.query({ orgId: 'acme' })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ outcome: 'error', action: 'org:read:org' })
    expect(entries[0]?.payload).toContain('database is unavailable')
  })

  it('reports a store failure as a server error, not a validation failure', async () => {
    // The handler classifies by error type rather than by exclusion: a refusal
    // the API raised for the caller's input is a `GatewayError`
    // (`invalid_request`), so an unrecognised failure is the deployment's
    // (500) and is not shown to the operator as their own malformed input.
    const database = new SqliteDatabase(':memory:')
    const store = failingStore(database, 'listOrgUnits')
    const { api, sessions } = await build({ database, store })
    const token = await session(sessions)
    const response = await api.handle(request(token))
    expect(response.status).toBe(500)
    expect(errorOf(response).code).toBe('internal')
    expect(errorOf(response).message).not.toContain('database is unavailable')

    // A genuine validation failure through the same harness still answers 400.
    const invalid = await api.handle(request(token, {
      method: 'POST', path: '/admin/org/departments', body: { name: 'Engineering' },
    }))
    expect(invalid.status).toBe(400)
    expect(errorOf(invalid).code).toBe('invalid_request')
    expect(errorOf(invalid).message).toContain('needs an id')
  })
})

// ───────────────────────────────────────────────────────────────────────────
// The HTTP transport (server.ts)
// ───────────────────────────────────────────────────────────────────────────

/** One HTTP call into a registered route handler. */
interface CallInit {
  readonly method?: string
  readonly url: string
  readonly headers?: Record<string, string | string[]>
  readonly body?: string
  /** Whether the socket is already TLS, for the cookie's Secure attribute. */
  readonly encrypted?: boolean
  /** Deliver the body as string chunks rather than Buffers. */
  readonly stringChunks?: boolean
}

interface Captured {
  readonly status: number
  readonly headers: Record<string, string | string[]>
  readonly body: string | undefined
  readonly writes: readonly string[]
  /** Deliver the connection close the SSE handlers wait for. */
  close(): void
  /** Mark the response finished, as a disconnected client would. */
  endStream(): void
}

type RouteHandler = (request: IncomingMessage, response: ServerResponse) => void

/** A Node request with a body and close listeners, driven by the test. */
function fakeRequest(init: CallInit): { request: IncomingMessage; emit: (event: string) => void } {
  const listeners = new Map<string, Array<() => void>>()
  const request = {
    method: init.method ?? 'GET',
    url: init.url,
    headers: init.headers ?? {},
    socket: { encrypted: init.encrypted === true },
    on(event: string, listener: () => void) {
      const bucket = listeners.get(event) ?? []
      bucket.push(listener)
      listeners.set(event, bucket)
      return request
    },
    async *[Symbol.asyncIterator]() {
      if (init.body !== undefined) yield init.stringChunks === true ? init.body : Buffer.from(init.body)
    },
  }
  return {
    request: request as unknown as IncomingMessage,
    emit: (event) => { for (const listener of listeners.get(event) ?? []) listener() },
  }
}

/** A Node response that records what the handler wrote. */
function fakeResponse(): {
  readonly response: ServerResponse
  readonly settled: Promise<void>
  readonly markEnded: () => void
  readonly state: { status: number; headers: Record<string, string | string[]>; body: string | undefined; writes: string[]; ended: boolean }
} {
  let settle!: () => void
  const settled = new Promise<void>((resolve) => { settle = resolve })
  const state = {
    status: 0,
    headers: {} as Record<string, string | string[]>,
    body: undefined as string | undefined,
    writes: [] as string[],
    ended: false,
  }
  const response = {
    writeHead(status: number, headers: Record<string, string | string[]>) {
      state.status = status
      Object.assign(state.headers, headers)
      return response
    },
    write(chunk: string | Buffer) {
      state.writes.push(String(chunk))
      settle()
      return true
    },
    end(chunk?: string | Buffer) {
      state.ended = true
      if (chunk !== undefined) state.body = String(chunk)
      settle()
      return response
    },
    get writableEnded() { return state.ended },
    get destroyed() { return false },
    on() { return response },
  }
  return { response: response as unknown as ServerResponse, settled, state, markEnded: () => { state.ended = true } }
}

/** Apply the plugin to a fake host and expose its registered handlers. */
function installServer(options: ControlPlaneServerOptions): {
  call: (route: string, init: CallInit) => Promise<Captured>
  routeCount: () => number
  dispose: () => void
} {
  const handlers = new Map<string, RouteHandler>()
  let dispose: () => void = () => {}
  const context = {
    webServer: {
      register(route: { kind: string; path: string; handler: RouteHandler }) {
        const key = `${route.kind} ${route.path}`
        handlers.set(key, route.handler)
        return () => { handlers.delete(key) }
      },
    },
    effect(callback: () => () => void) { dispose = callback() },
  }
  defineControlPlaneServer(options).apply(context as unknown as Context)
  return {
    routeCount: () => handlers.size,
    dispose: () => dispose(),
    async call(route, init) {
      const handler = handlers.get(route)
      if (handler === undefined) throw new Error(`the server did not register ${route}`)
      const { request, emit } = fakeRequest(init)
      const { response, settled, state, markEnded } = fakeResponse()
      handler(request, response)
      await settled
      return { ...state, close: () => emit('close'), endStream: () => markEnded() }
    },
  }
}

/** The event one admin request is expected to carry. */
interface AdminEvent {
  readonly id: number
  readonly type: string
  readonly data: string
}

interface ServerFixture {
  readonly server: ReturnType<typeof installServer>
  readonly api: ControlPlaneApi
  readonly sessions: MemorySessionStore
  readonly token: string
  readonly oidc: { mode: 'ok' | 'undefined' | 'throw'; begins: number }
  readonly distributionListeners: Array<(bundle: ConfigBundle) => void>
  readonly registryListeners: Array<(bundle: unknown) => void>
  readonly eventListeners: Array<(event: AdminEvent) => void>
}

/** The full transport: SSO, bootstrap, both streams, events and the console. */
async function serverFixture(consoleDirectory: string): Promise<ServerFixture> {
  const { api, sessions } = await build({ scim: { token: 'scim-secret', orgId: 'acme' } })
  const token = await session(sessions)
  const oidc = { mode: 'ok' as 'ok' | 'undefined' | 'throw', begins: 0 }
  const distributionListeners: Array<(bundle: ConfigBundle) => void> = []
  const registryListeners: Array<(bundle: unknown) => void> = []
  const eventListeners: Array<(event: AdminEvent) => void> = []

  const client = {
    begin: async () => {
      oidc.begins += 1
      return {
        url: new URL('https://idp.test/authorize'),
        state: `state-${oidc.begins}`,
        codeVerifier: 'verifier',
        nonce: 'nonce',
      }
    },
    complete: async (): Promise<FederatedClaims | undefined> => {
      if (oidc.mode === 'throw') throw new Error('the IdP is down')
      if (oidc.mode === 'undefined') return undefined
      return { principalId: 'admin@acme', principalType: 'user', orgId: 'acme' }
    },
  } as unknown as AdminOidcClient

  const server = installServer({
    api,
    oidc: client,
    sessions,
    afterLoginRedirect: '/admin/org',
    bootstrap: async candidate => candidate === 'bootstrap-ok'
      ? { kind: 'claims' as const, claims: { principalId: 'admin@acme', principalType: 'user' as const, orgId: 'acme' } }
      : undefined,
    distribution: {
      bundle: () => ({ version: 1 } as unknown as ConfigBundle),
      subscribe: (listener) => {
        distributionListeners.push(listener)
        return () => { distributionListeners.splice(distributionListeners.indexOf(listener), 1) }
      },
      authorize: async headers => headers.authorization === 'Bearer dist'
        ? 'ok'
        : headers.authorization === undefined ? 'unauthorized' : 'forbidden',
    },
    registryDistribution: {
      bundle: () => ({ generation: 3 }),
      subscribe: (listener) => {
        registryListeners.push(listener)
        return () => { registryListeners.splice(registryListeners.indexOf(listener), 1) }
      },
      authorize: async headers => headers.authorization === 'Bearer dist'
        ? 'ok'
        : headers.authorization === undefined ? 'unauthorized' : 'forbidden',
    },
    events: {
      authorize: async headers => headers.authorization === 'Bearer events',
      subscribe: (listener) => {
        eventListeners.push(listener)
        return () => { eventListeners.splice(eventListeners.indexOf(listener), 1) }
      },
    },
    console: { directory: consoleDirectory },
  })

  return { server, api, sessions, token, oidc, distributionListeners, registryListeners, eventListeners }
}

describe('the control-plane HTTP server', () => {
  let consoleDirectory = ''

  beforeAll(async () => {
    consoleDirectory = await mkdtemp(join(tmpdir(), 'afd-admin-console-'))
    await writeFile(join(consoleDirectory, 'index.html'), '<!doctype html><title>console</title>')
    await mkdir(join(consoleDirectory, 'assets'), { recursive: true })
    await writeFile(join(consoleDirectory, 'assets', 'app.js'), 'export {}')
    await writeFile(join(consoleDirectory, 'assets', 'logo.svg'), '<svg></svg>')
    await writeFile(join(consoleDirectory, 'assets', 'blob.bin'), 'binary')
    await writeFile(join(consoleDirectory, 'assets', 'index.html'), '<!doctype html><title>assets</title>')
    await writeFile(join(consoleDirectory, 'assets', 'theme.css'), 'body{}')
    await writeFile(join(consoleDirectory, 'assets', 'data.json'), '{}')
    await writeFile(join(consoleDirectory, 'assets', 'icon.png'), 'png')
    await writeFile(join(consoleDirectory, 'assets', 'favicon.ico'), 'ico')
    await writeFile(join(consoleDirectory, 'assets', 'font.woff2'), 'woff')
    await writeFile(join(consoleDirectory, 'assets', 'app.js.map'), '{}')
  })

  afterAll(async () => {
    await rm(consoleDirectory, { recursive: true, force: true })
  })

  it('refuses an HTTP method it does not route and the retired admin SCIM mount', async () => {
    const { server } = await serverFixture(consoleDirectory)

    const trace = await server.call('prefix /admin/api', { method: 'TRACE', url: '/admin/api/admin/org' })
    expect(trace.status).toBe(405)
    expect(trace.body).toBe(JSON.stringify({ error: { code: 'method_not_allowed', message: 'TRACE' } }))

    // A stale integration that still calls the old mount is told to move.
    const retired = await server.call('prefix /admin/api', { url: '/admin/api/admin/scim/Users' })
    expect(retired.status).toBe(410)
    expect(JSON.parse(retired.body ?? '{}')).toMatchObject({ error: { code: 'gone' } })
  })

  it('refuses a body that is not valid JSON before it reaches the API', async () => {
    const { server, sessions } = await serverFixture(consoleDirectory)
    const token = (await sessions.create({ principalId: 'admin@acme', principalType: 'user', orgId: 'acme', roles: [] })).token

    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: { authorization: `Bearer ${token}` },
      body: '{ not json',
    })
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body ?? '{}')).toMatchObject({
      error: { code: 'invalid_request', message: 'the request body is not valid JSON' },
    })
  })

  it('answers 501 for the loopback bootstrap exchange when it is not enabled', async () => {
    const { api, sessions } = await build()
    const server = installServer({ api, sessions })
    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/session',
      body: '{"token":"anything"}',
    })
    expect(response.status).toBe(501)
    expect(JSON.parse(response.body ?? '{}')).toMatchObject({ error: { code: 'not_configured' } })
  })

  it('refuses a bootstrap body it cannot read and a token it does not know', async () => {
    const { server } = await serverFixture(consoleDirectory)

    const unreadable = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/session',
      body: '{',
    })
    expect(unreadable.status).toBe(400)
    expect(JSON.parse(unreadable.body ?? '{}')).toMatchObject({
      error: { code: 'invalid_request', message: 'the body is unreadable' },
    })

    const empty = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/session',
      body: '{}',
    })
    expect(empty.status).toBe(401)
    expect(JSON.parse(empty.body ?? '{}')).toMatchObject({ error: { code: 'invalid_bootstrap_token' } })

    const wrong = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/session',
      body: '{"token":"not-the-token"}',
    })
    expect(wrong.status).toBe(401)
  })

  it('exchanges a valid bootstrap token for a session cookie pair', async () => {
    const { server } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/session',
      body: '{"token":"bootstrap-ok"}',
    })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body ?? '{}')).toMatchObject({ expiresAt: expect.any(Number) })
    const cookies = response.headers['set-cookie'] as string[]
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toContain('aifudogs_admin=')
    expect(cookies[1]).toContain('aifudogs_csrf=')
  })

  it('redeems a stored one-time token atomically and refuses a revoked one', async () => {
    const { api, sessions } = await build()
    const server = installServer({
      api,
      sessions,
      bootstrap: async (token, principal) => {
        const session = await sessions.redeem(token, undefined, principal)
        return session === undefined ? undefined : { kind: 'session' as const, session }
      },
    })
    const exchange = (token: string) => server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/session',
      body: JSON.stringify({ token }),
    })

    const minted = await sessions.create({
      principalId: 'new.user', principalType: 'user', orgId: 'acme', roles: ['operator'],
    }, 60)
    const first = await exchange(minted.token)
    expect(first.status).toBe(200)
    expect((first.headers['set-cookie'] as string[])[0]).toContain('aifudogs_admin=')

    // The one-time token is consumed by the exchange, so a replay is refused.
    expect((await exchange(minted.token)).status).toBe(401)

    // A token a principal revocation already deleted can never mint a session.
    const revoked = await sessions.create({
      principalId: 'revoked.user', principalType: 'user', orgId: 'acme', roles: ['operator'],
    }, 60)
    await sessions.revokeAllForSubject('revoked.user')
    expect((await exchange(revoked.token)).status).toBe(401)
  })

  it('clears the cookies on sign-out and revokes the session', async () => {
    const { server, sessions, token } = await serverFixture(consoleDirectory)
    const signOut = await server.call('prefix /admin/api', {
      method: 'DELETE',
      url: '/admin/api/admin/session',
      headers: { cookie: `aifudogs_admin=${token}` },
    })
    expect(signOut.status).toBe(204)
    const cleared = signOut.headers['set-cookie'] as string[]
    expect(cleared).toHaveLength(2)
    expect(cleared.every(cookie => cookie.includes('Max-Age=0'))).toBe(true)

    // The revoked cookie no longer authenticates.
    expect(await sessions.resolve(token)).toBeUndefined()
    const after = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/org',
      headers: { cookie: `aifudogs_admin=${token}` },
    })
    expect(after.status).toBe(401)
  })

  it('authenticates a cookie session, slides its lifetime and requires CSRF on a mutation', async () => {
    const { server, token } = await serverFixture(consoleDirectory)
    const cookie = `aifudogs_admin=${token}`

    const read = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/org',
      headers: { cookie },
    })
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body ?? '{}')).toMatchObject({ orgId: 'acme' })
    // An authenticated cookie is renewed on every use.
    expect(read.headers['set-cookie']).toContain('aifudogs_admin=')
    expect(read.headers['set-cookie']).toContain('Max-Age=')

    const noCsrf = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: { cookie },
      body: '{"id":"eng","name":"Engineering"}',
    })
    expect(noCsrf.status).toBe(403)
    expect(JSON.parse(noCsrf.body ?? '{}')).toMatchObject({ error: { code: 'csrf_failed' } })

    const foreignOrigin = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: { cookie: `${cookie}; aifudogs_csrf=csrf-token`, origin: 'https://evil.test', host: 'control.test', 'x-csrf-token': 'csrf-token' },
      body: '{"id":"eng","name":"Engineering"}',
    })
    expect(foreignOrigin.status).toBe(403)
    expect(JSON.parse(foreignOrigin.body ?? '{}')).toMatchObject({ error: { code: 'forbidden_origin' } })

    const sameOrigin = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: { cookie: `${cookie}; aifudogs_csrf=csrf-token`, origin: 'http://control.test', host: 'control.test', 'x-csrf-token': 'csrf-token' },
      body: '{"id":"eng","name":"Engineering"}',
    })
    expect(sameOrigin.status).toBe(200)
  })

  it('does not require CSRF from a bearer mutation', async () => {
    const { server, token } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: { authorization: `Bearer ${token}` },
      body: '{"id":"eng","name":"Engineering"}',
    })
    expect(response.status).toBe(200)
  })

  it('answers 501 for the event stream when it is not enabled and 401 without a session', async () => {
    const { api, sessions } = await build()
    const disabled = installServer({ api, sessions })
    const unconfigured = await disabled.call('prefix /admin/api', { url: '/admin/api/admin/events' })
    expect(unconfigured.status).toBe(501)
    expect(JSON.parse(unconfigured.body ?? '{}')).toMatchObject({ error: { code: 'not_configured' } })

    const { server } = await serverFixture(consoleDirectory)
    const anonymous = await server.call('prefix /admin/api', { url: '/admin/api/admin/events' })
    expect(anonymous.status).toBe(401)
  })

  it('streams control-plane events with a reconnect hint', async () => {
    const { server, eventListeners } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/events',
      headers: { authorization: 'Bearer events' },
    })
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('text/event-stream')
    expect(response.headers['x-accel-buffering']).toBe('no')
    expect(response.writes[0]).toContain('retry: 3000')

    eventListeners[0]?.({ id: 7, type: 'admin.changed', data: '{"path":"/admin/org"}' })
    expect(response.writes[1]).toContain('id: 7')
    expect(response.writes[1]).toContain('event: admin.changed')
    response.close()
  })

  it('refuses the policy stream when unconfigured, unauthorized or forbidden', async () => {
    const { api, sessions } = await build()
    const disabled = installServer({ api, sessions })
    expect((await disabled.call('exact /admin/policy/stream', { url: '/admin/policy/stream' })).status).toBe(501)

    const { server } = await serverFixture(consoleDirectory)
    expect((await server.call('exact /admin/policy/stream', { url: '/admin/policy/stream' })).status).toBe(401)
    expect((await server.call('exact /admin/policy/stream', {
      url: '/admin/policy/stream',
      headers: { authorization: 'Bearer wrong' },
    })).status).toBe(403)
  })

  it('sends the current policy bundle and every refresh down the stream', async () => {
    const { server, distributionListeners } = await serverFixture(consoleDirectory)
    const response = await server.call('exact /admin/policy/stream', {
      url: '/admin/policy/stream',
      headers: { authorization: 'Bearer dist' },
    })
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('text/event-stream')
    expect(response.writes[0]).toContain('event: bundle')
    expect(response.writes[0]).toContain('"version":1')

    distributionListeners[0]?.({ version: 2 } as unknown as ConfigBundle)
    expect(response.writes[1]).toContain('"version":2')
    response.close()
    expect(distributionListeners).toHaveLength(0)
  })

  it('refuses the registry stream when unconfigured, unauthorized or forbidden', async () => {
    const { api, sessions } = await build()
    const disabled = installServer({ api, sessions })
    expect((await disabled.call('exact /admin/registry/stream', { url: '/admin/registry/stream' })).status).toBe(501)

    const { server } = await serverFixture(consoleDirectory)
    expect((await server.call('exact /admin/registry/stream', { url: '/admin/registry/stream' })).status).toBe(401)
    expect((await server.call('exact /admin/registry/stream', {
      url: '/admin/registry/stream',
      headers: { authorization: 'Bearer wrong' },
    })).status).toBe(403)
  })

  it('sends the current signed registry bundle and every publish down the stream', async () => {
    const { server, registryListeners } = await serverFixture(consoleDirectory)
    const response = await server.call('exact /admin/registry/stream', {
      url: '/admin/registry/stream',
      headers: { authorization: 'Bearer dist' },
    })
    expect(response.status).toBe(200)
    expect(response.writes[0]).toContain('"generation":3')

    registryListeners[0]?.({ generation: 4 })
    expect(response.writes[1]).toContain('"generation":4')
    response.close()
    expect(registryListeners).toHaveLength(0)
  })

  it('answers 501 for SSO begin and callback when SSO is not configured', async () => {
    const { api, sessions } = await build()
    const disabled = installServer({ api, sessions })
    const status = await disabled.call('exact /admin/oidc/status', { url: '/admin/oidc/status' })
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body ?? '{}')).toEqual({ configured: false })
    expect((await disabled.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })).status).toBe(501)
    expect((await disabled.call('exact /admin/oidc/callback', { url: '/admin/oidc/callback?state=x' })).status).toBe(501)
  })

  it('begins SSO with an authorization URL and refuses a callback with an unknown state', async () => {
    const { server } = await serverFixture(consoleDirectory)
    const status = await server.call('exact /admin/oidc/status', { url: '/admin/oidc/status' })
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body ?? '{}')).toEqual({ configured: true })
    const begin = await server.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })
    expect(begin.status).toBe(200)
    expect(JSON.parse(begin.body ?? '{}')).toEqual({ url: 'https://idp.test/authorize' })

    const stale = await server.call('exact /admin/oidc/callback', { url: '/admin/oidc/callback?state=stale' })
    expect(stale.status).toBe(401)
    expect(JSON.parse(stale.body ?? '{}')).toMatchObject({ error: { code: 'invalid_state' } })
  })

  it('completes SSO into a session, for a browser and for a JSON client', async () => {
    const { server } = await serverFixture(consoleDirectory)

    await server.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })
    const json = await server.call('exact /admin/oidc/callback', {
      url: '/admin/oidc/callback?state=state-1',
      headers: { accept: 'application/json' },
    })
    expect(json.status).toBe(200)
    expect(JSON.parse(json.body ?? '{}')).toMatchObject({ token: expect.any(String), redirect: '/admin/org' })

    await server.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })
    const browser = await server.call('exact /admin/oidc/callback', {
      url: '/admin/oidc/callback?state=state-2',
      headers: { accept: 'text/html' },
    })
    expect(browser.status).toBe(302)
    expect(browser.headers['location']).toBe('/admin/org')
    expect((browser.headers['set-cookie'] as string[]).length).toBe(2)
  })

  it('reports an incomplete or failed IdP round trip as a failed sign-in', async () => {
    const { server, oidc } = await serverFixture(consoleDirectory)

    oidc.mode = 'undefined'
    await server.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })
    const incomplete = await server.call('exact /admin/oidc/callback', { url: '/admin/oidc/callback?state=state-1' })
    expect(incomplete.status).toBe(401)
    expect(JSON.parse(incomplete.body ?? '{}')).toMatchObject({ error: { code: 'sign_in_failed' } })

    oidc.mode = 'throw'
    await server.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })
    const failed = await server.call('exact /admin/oidc/callback', { url: '/admin/oidc/callback?state=state-2' })
    expect(failed.status).toBe(401)
  })

  it('refuses a provisioned identity whose chain has no organization', async () => {
    const { api, sessions } = await build()
    const client = {
      begin: async () => ({
        url: new URL('https://idp.test/authorize'),
        state: 'state-1',
        codeVerifier: 'verifier',
        nonce: 'nonce',
      }),
      complete: async () => ({ principalId: 'unmapped', principalType: 'user', orgId: 'acme' }),
    } as unknown as AdminOidcClient
    const server = installServer({ api, sessions, oidc: client, resolveChain: async () => undefined })

    await server.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })
    const response = await server.call('exact /admin/oidc/callback', { url: '/admin/oidc/callback?state=state-1' })
    expect(response.status).toBe(401)
    expect(JSON.parse(response.body ?? '{}')).toMatchObject({ error: { code: 'sign_in_failed' } })
  })

  it('answers 503 console_not_configured when no build directory is supplied', async () => {
    // D-C10-6: the library carries no workspace-relative default. The
    // composition root supplies the path; an embedder that supplies none gets a
    // named refusal instead of a path into a sibling package.
    const { api, sessions } = await build()
    const previous = process.env.AIFUDOGS_CONSOLE_DIR
    delete process.env.AIFUDOGS_CONSOLE_DIR
    try {
      const server = installServer({ api, sessions })
      const response = await server.call('prefix /console', { url: '/console/' })
      expect(response.status).toBe(503)
      expect(JSON.parse(response.body ?? '{}')).toMatchObject({ error: { code: 'console_not_configured' } })
    } finally {
      if (previous !== undefined) process.env.AIFUDOGS_CONSOLE_DIR = previous
    }
  })

  it('serves the console shell, its assets and the SPA fallback with their cache policy', async () => {
    const { server } = await serverFixture(consoleDirectory)

    const shell = await server.call('prefix /console', { url: '/console/' })
    expect(shell.status).toBe(200)
    expect(shell.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(shell.headers['cache-control']).toBe('no-cache')
    expect(shell.headers['x-frame-options']).toBe('DENY')
    expect(shell.body).toContain('console')

    const script = await server.call('prefix /console', { url: '/console/assets/app.js' })
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(script.headers['cache-control']).toBe('public, max-age=31536000, immutable')

    const svg = await server.call('prefix /console', { url: '/console/assets/logo.svg' })
    expect(svg.headers['content-type']).toBe('image/svg+xml')

    const unknown = await server.call('prefix /console', { url: '/console/assets/blob.bin' })
    expect(unknown.headers['content-type']).toBe('application/octet-stream')

    // A route path is the SPA, not a missing file.
    const fallback = await server.call('prefix /console', { url: '/console/keys' })
    expect(fallback.status).toBe(200)
    expect(fallback.body).toContain('console')

    const bare = await server.call('prefix /console', { url: '/console' })
    expect(bare.status).toBe(200)
    expect(bare.body).toContain('console')
  })

  it('refuses a missing asset, a bad percent escape, a NUL and a traversal', async () => {
    const { server } = await serverFixture(consoleDirectory)

    const missing = await server.call('prefix /console', { url: '/console/assets/missing.js' })
    expect(missing.status).toBe(503)
    expect(JSON.parse(missing.body ?? '{}')).toMatchObject({ error: { code: 'console_not_built' } })

    const percent = await server.call('prefix /console', { url: '/console/%E0%A4%A' })
    expect(percent.status).toBe(400)

    const nul = await server.call('prefix /console', { url: '/console/%00' })
    expect(nul.status).toBe(404)

    const traversal = await server.call('prefix /console', { url: '/console/%2e%2e%2fsecret.txt' })
    expect(traversal.status).toBe(404)
  })

  it('routes SCIM on its own mount, refusing a bad method, a bad body and a missing token', async () => {
    const { server } = await serverFixture(consoleDirectory)

    const trace = await server.call('prefix /scim', { method: 'TRACE', url: '/scim/Users' })
    expect(trace.status).toBe(405)

    const unreadable = await server.call('prefix /scim', {
      method: 'POST',
      url: '/scim/Users',
      headers: { authorization: 'Bearer scim-secret' },
      body: '{',
    })
    expect(unreadable.status).toBe(400)
    expect(JSON.parse(unreadable.body ?? '{}')).toMatchObject({ error: { code: 'invalid_request' } })

    const anonymous = await server.call('prefix /scim', { url: '/scim/Users' })
    expect(anonymous.status).toBe(401)

    const listed = await server.call('prefix /scim', {
      url: '/scim/Users',
      headers: { authorization: 'Bearer scim-secret' },
    })
    expect(listed.status).toBe(200)
    expect(JSON.parse(listed.body ?? '{}')).toMatchObject({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
    })

    const created = await server.call('prefix /scim', {
      method: 'POST',
      url: '/scim/Users',
      headers: { authorization: 'Bearer scim-secret' },
      body: '{"userName":"ada@acme.test"}',
    })
    expect(created.status).toBe(201)
    const id = (JSON.parse(created.body ?? '{}') as { id: string }).id
    const removed = await server.call('prefix /scim', {
      method: 'DELETE',
      url: `/scim/Users/${id}`,
      headers: { authorization: 'Bearer scim-secret' },
    })
    // A 204 carries no body: some SCIM clients treat one as a protocol error.
    expect(removed.status).toBe(204)
    expect(removed.body).toBeUndefined()
  })

  it('refuses a request body over the transport cap', async () => {
    const { server, token } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: { authorization: `Bearer ${token}` },
      body: `{"id":"eng","name":"${'x'.repeat(1_100_000)}"}`,
    })
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body ?? '{}')).toMatchObject({
      error: { message: 'the request body is too large' },
    })
  })

  it('marks the session cookie Secure on a forwarded or TLS transport', async () => {
    const { server, token } = await serverFixture(consoleDirectory)
    const cookie = `aifudogs_admin=${token}`

    const forwarded = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/org',
      headers: { cookie, 'x-forwarded-proto': 'https' },
    })
    expect(forwarded.headers['set-cookie']).toContain('; Secure')

    const tls = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/org',
      headers: { cookie },
      encrypted: true,
    })
    expect(tls.headers['set-cookie']).toContain('; Secure')

    const plain = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/org',
      headers: { cookie },
    })
    expect(plain.headers['set-cookie']).not.toContain('; Secure')
  })

  it('honours a forced secure-cookie setting', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions)
    const server = installServer({ api, sessions, secureCookies: true })
    const response = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/org',
      headers: { cookie: `aifudogs_admin=${token}` },
    })
    expect(response.headers['set-cookie']).toContain('; Secure')
  })

  it('refuses a mutation whose Origin header cannot be parsed', async () => {
    const { server, token } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: {
        cookie: `aifudogs_admin=${token}; aifudogs_csrf=csrf-token`,
        origin: 'not a url',
        host: 'control.test',
        'x-csrf-token': 'csrf-token',
      },
      body: '{"id":"eng","name":"Engineering"}',
    })
    expect(response.status).toBe(403)
    expect(JSON.parse(response.body ?? '{}')).toMatchObject({ error: { code: 'forbidden_origin' } })
  })

  it('serves every console asset with its own content type', async () => {
    const { server } = await serverFixture(consoleDirectory)
    for (const [path, type] of [
      ['/console/assets/theme.css', 'text/css; charset=utf-8'],
      ['/console/assets/data.json', 'application/json; charset=utf-8'],
      ['/console/assets/icon.png', 'image/png'],
      ['/console/assets/favicon.ico', 'image/x-icon'],
      ['/console/assets/font.woff2', 'font/woff2'],
      ['/console/assets/app.js.map', 'application/json; charset=utf-8'],
    ] as const) {
      const response = await server.call('prefix /console', { url: path })
      expect(response.status, path).toBe(200)
      expect(response.headers['content-type'], path).toBe(type)
    }
  })

  it('serves a directory request as its own index.html', async () => {
    const { server } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /console', { url: '/console/assets' })
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(response.body).toContain('assets')
  })

  it('answers console_not_built when the build has no index.html either', async () => {
    const emptyDirectory = await mkdtemp(join(tmpdir(), 'afd-empty-console-'))
    try {
      const { api, sessions } = await build()
      const server = installServer({ api, sessions, console: { directory: emptyDirectory } })
      const response = await server.call('prefix /console', { url: '/console/keys' })
      expect(response.status).toBe(503)
      expect(JSON.parse(response.body ?? '{}')).toMatchObject({ error: { code: 'console_not_built' } })
    } finally {
      await rm(emptyDirectory, { recursive: true, force: true })
    }
  })

  it('unregisters every route when the plugin is disposed', async () => {
    const { api, sessions } = await build()
    const server = installServer({ api, sessions })
    expect(server.routeCount()).toBe(8)
    server.dispose()
    expect(server.routeCount()).toBe(0)
  })

  it('defaults a missing method, URL and header value to the safe defaults', async () => {
    const { server, token } = await serverFixture(consoleDirectory)

    // No URL is the root path, which is outside the mount and unrouted.
    const noUrl = await server.call('prefix /admin/api', {
      url: undefined as unknown as string,
      headers: { authorization: `Bearer ${token}` },
    })
    expect(noUrl.status).toBe(404)

    // No method is a GET, which still needs a credential.
    const noMethod = await server.call('prefix /admin/api', { method: undefined, url: '/admin/api/admin/org' })
    expect(noMethod.status).toBe(401)

    const scimDefault = await server.call('prefix /scim', {
      method: undefined,
      url: undefined as unknown as string,
      headers: { authorization: 'Bearer scim-secret' },
    })
    expect(scimDefault.status).toBe(404)

    // An undefined header value is dropped rather than forwarded.
    const blankHeader = await server.call('prefix /admin/api', {
      url: '/admin/api/admin/org',
      headers: { authorization: `Bearer ${token}`, 'x-blank': undefined as unknown as string },
    })
    expect(blankHeader.status).toBe(200)
  })

  it('reads a body delivered as string chunks as well as Buffers', async () => {
    const { server, token } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/org/departments',
      headers: { authorization: `Bearer ${token}` },
      body: '{"id":"eng","name":"Engineering"}',
      stringChunks: true,
    })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body ?? '{}')).toMatchObject({ id: 'eng' })
  })

  it('signs out without a cookie and clears a Secure cookie on TLS', async () => {
    const { server, token } = await serverFixture(consoleDirectory)

    const noCookie = await server.call('prefix /admin/api', {
      method: 'DELETE',
      url: '/admin/api/admin/session',
    })
    expect(noCookie.status).toBe(204)

    const secure = await server.call('prefix /admin/api', {
      method: 'DELETE',
      url: '/admin/api/admin/session',
      headers: { cookie: `aifudogs_admin=${token}`, 'x-forwarded-proto': 'https' },
    })
    expect(secure.status).toBe(204)
    const cleared = secure.headers['set-cookie'] as string[]
    expect(cleared.every(cookie => cookie.includes('; Secure'))).toBe(true)
  })

  it('secures the bootstrap cookie pair on a forwarded transport', async () => {
    const { server } = await serverFixture(consoleDirectory)
    const response = await server.call('prefix /admin/api', {
      method: 'POST',
      url: '/admin/api/admin/session',
      headers: { 'x-forwarded-proto': 'https' },
      body: '{"token":"bootstrap-ok"}',
    })
    const cookies = response.headers['set-cookie'] as string[]
    expect(cookies).toHaveLength(2)
    expect(cookies.every(cookie => cookie.includes('; Secure'))).toBe(true)
  })

  it('does not write to a stream the client has left', async () => {
    const { server, distributionListeners } = await serverFixture(consoleDirectory)
    const response = await server.call('exact /admin/policy/stream', {
      url: '/admin/policy/stream',
      headers: { authorization: 'Bearer dist' },
    })
    const before = response.writes.length
    response.endStream()
    distributionListeners[0]?.({ version: 2 } as unknown as ConfigBundle)
    expect(response.writes).toHaveLength(before)
    response.close()
  })

  it('omits the redirect when no after-login target is configured', async () => {
    const { api, sessions } = await build()
    const client = {
      begin: async () => ({
        url: new URL('https://idp.test/authorize'),
        state: 'state-1',
        codeVerifier: 'verifier',
        nonce: 'nonce',
      }),
      complete: async () => ({ principalId: 'admin@acme', principalType: 'user', orgId: 'acme' }),
    } as unknown as AdminOidcClient
    const server = installServer({ api, sessions, oidc: client })

    await server.call('exact /admin/oidc/begin', { url: '/admin/oidc/begin' })
    const response = await server.call('exact /admin/oidc/callback', { url: '/admin/oidc/callback?state=state-1' })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body ?? '{}')).not.toHaveProperty('redirect')
  })

  it('refuses a callback with no state and with no URL at all', async () => {
    const { server } = await serverFixture(consoleDirectory)
    for (const url of ['/admin/oidc/callback', undefined as unknown as string]) {
      const response = await server.call('exact /admin/oidc/callback', { url })
      expect(response.status).toBe(401)
      expect(JSON.parse(response.body ?? '{}')).toMatchObject({ error: { code: 'invalid_state' } })
    }
  })
})
