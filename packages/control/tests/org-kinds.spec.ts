// SPDX-License-Identifier: Apache-2.0
/**
 * The kind registry write path (WP1, D80).
 *
 * The registry is **data**: the nine seeded kinds are the default, and an
 * admin defines a kind and creates nodes of it through the admin API. The
 * properties this file holds:
 *
 * - the seeded matrix is the documented one;
 * - a node of a defined kind is created, and its path parses back into the
 *   kinds it was built from;
 * - a node may not sit under a disallowed parent, and a segment may not
 *   belong to two kinds (the path is parsed back into kinds);
 * - a kind with live nodes may not be deleted, and `org` may neither be
 *   deleted nor redefined;
 * - a delete is refused while the node holds something, **deactivated** when
 *   the node has carried spend, and a deletion when it has not.
 */

import { describe, expect, it } from 'vitest'
import { scopeSegments } from '@aifudogs/gateway-core'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import type { VirtualKeyRecord } from '@aifudogs/gateway-identity'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  delegationScope,
} from '@aifudogs/gateway-control'
import type { ApiRequest } from '@aifudogs/gateway-control'

const signer = createHmacSigner('org-kinds')

/** The policy: an org admin for acme. */
function document(): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'auditor', actions: ['audit:read', 'audit:verify', 'org:read', 'budget:read', 'usage:read'], resources: ['*'] },
    ],
    grants: [
      { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
      { principalId: 'auditor@acme', role: 'auditor', scope: 'acme' },
    ],
    denies: [],
    abac: [],
  }
}

/** A store over an in-memory database, with deterministic ids. */
async function store(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  let counter = 0
  return new ControlPlaneStore(database, { id: () => `unit-${++counter}` })
}

/** An API over a store, with sessions. */
async function build(): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
  store: ControlPlaneStore
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const controlStore = new ControlPlaneStore(database, { id: () => `unit-${Math.random().toString(36).slice(2, 8)}` })
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store: controlStore,
    audit,
    policy,
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions, store: controlStore }
}

/** A session for a principal. */
async function session(sessions: MemorySessionStore, principalId: string): Promise<string> {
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

/** A settled usage row attributed to a node's path. */
function usageRow(path: string): LedgerRecord {
  return {
    requestId: `req-${path}`,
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
    attribution: { orgId: 'acme', path },
  }
}

/** A key record bound to a node. */
function keyRecord(id: string, unitId: string): VirtualKeyRecord {
  return {
    id,
    name: id,
    role: 'developer',
    environment: 'live',
    principalId: `svc-${id}`,
    principalType: 'service_account',
    orgId: 'acme',
    orgUnitId: unitId,
    path: 'acme/engineering/eng/platform/platform',
    roles: [],
    disabled: false,
    createdAt: '2026-11-14T00:00:00.000Z',
    updatedAt: '2026-11-14T00:00:00.000Z',
    secrets: [],
  }
}

describe('the seeded kind registry (D80)', () => {
  it('ships the nine kinds and their allowed-parents matrix', async () => {
    const control = await store()
    const kinds = await control.listOrgUnitKinds({ orgId: 'acme' })
    expect(kinds.map(kind => kind.kind)).toEqual([
      'org',
      'group',
      'subsidiary',
      'division',
      'department',
      'team',
      'person',
      'project',
      'application',
    ])
    const matrix = new Map(kinds.map(kind => [kind.kind, kind.allowedParents]))
    expect(matrix.get('org')).toEqual([])
    expect(matrix.get('group')).toEqual(['org'])
    expect(matrix.get('subsidiary')).toEqual(['org', 'group'])
    expect(matrix.get('division')).toEqual(['org', 'group', 'subsidiary'])
    expect(matrix.get('department')).toEqual(['org', 'group', 'subsidiary', 'division'])
    expect(matrix.get('team')).toEqual(['org', 'group', 'subsidiary', 'division', 'department'])
    expect(matrix.get('person')).toEqual(['org', 'group', 'subsidiary', 'division', 'department', 'team'])
    expect(matrix.get('project')).toEqual(['org', 'group', 'subsidiary', 'division', 'department', 'team'])
    expect(matrix.get('application')).toEqual(['org', 'group', 'subsidiary', 'division', 'department', 'team', 'project'])
  })

  it('keeps the legacy segments so an old grant path still resolves', async () => {
    const control = await store()
    const kinds = await control.listOrgUnitKinds({ orgId: 'acme' })
    const segments = new Map(kinds.map(kind => [kind.kind, kind.segment]))
    expect(segments.get('department')).toBe('dept')
    expect(segments.get('team')).toBe('team')
    expect(segments.get('project')).toBe('project')
    expect(segments.get('application')).toBe('app')
    expect(segments.get('org')).toBe('org')
    expect(segments.get('group')).toBe('group')
    expect(segments.get('subsidiary')).toBe('subsidiary')
    expect(segments.get('division')).toBe('division')
    expect(segments.get('person')).toBe('person')
  })

  it('makes the org kind a singleton with no parent', async () => {
    const control = await store()
    const kinds = await control.listOrgUnitKinds({ orgId: 'acme' })
    const org = kinds.find(kind => kind.kind === 'org')
    expect(org?.allowedParents).toEqual([])
    expect(org?.singletonPerParent).toBe(true)
  })

  it('leaves the kinds of one tenant out of another tenant\'s registry', async () => {
    const control = await store()
    await control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: ['team'],
      segment: 'squad',
      singletonPerParent: false,
    })
    expect((await control.listOrgUnitKinds({ orgId: 'globex' })).map(kind => kind.kind)).not.toContain('squad')
  })
})

describe('defining a kind (D80)', () => {
  it('defines a kind and creates a node of it, with a path that parses back', async () => {
    const control = await store()
    await control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: ['team'],
      segment: 'squad',
      singletonPerParent: false,
    })
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    const squad = await control.createOrgUnit({ orgId: 'acme' }, {
      id: 'squad-1',
      parentId: 'platform',
      kind: 'squad',
      name: 'Core',
    })
    // The paired grammar is `<org>/<slug>/<id>/<slug>/<id>…`; the leaf is the
    // unit id and the kind is a column, never a path segment.
    expect(squad.path).toBe('acme/engineering/eng/platform/platform/core/squad-1')
    expect(squad.path.endsWith(`/core/${squad.id}`)).toBe(true)

    const kinds = await control.listOrgUnitKinds({ orgId: 'acme' })
    // These ids are human-chosen test fixtures rather than UUIDs, so the core
    // reader falls back to its legacy all-segments-are-ids shape. The paired
    // (UUID) shape is covered in org-unit-identity.spec.ts.
    expect(scopeSegments(squad.path).map(pair => pair.id)).toEqual([
      'acme', 'engineering', 'eng', 'platform', 'platform', 'core', 'squad-1',
    ])
    expect(squad.kind).toBe('squad')
    expect(kinds.some(kind => kind.kind === 'squad')).toBe(true)
  })

  it('refuses a kind name or segment that is not an identifier', async () => {
    const control = await store()
    await expect(control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'Squad',
      rank: 9,
      allowedParents: [],
      segment: 'squad',
      singletonPerParent: false,
    })).rejects.toThrow(/must match/)
    await expect(control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: [],
      segment: 'Squad',
      singletonPerParent: false,
    })).rejects.toThrow(/must match/)
  })

  it('refuses a segment another kind already holds', async () => {
    const control = await store()
    await expect(control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: [],
      segment: 'dept',
      singletonPerParent: false,
    })).rejects.toThrow(/already used by the kind "department"/)
  })

  it('refuses an allowed parent that is not registered, and a kind that lists itself', async () => {
    const control = await store()
    await expect(control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: ['brigade'],
      segment: 'squad',
      singletonPerParent: false,
    })).rejects.toThrow(/not a registered kind/)
    await expect(control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: ['squad'],
      segment: 'squad',
      singletonPerParent: false,
    })).rejects.toThrow(/may not list itself/)
  })

  it('refuses a duplicate kind name and a negative rank', async () => {
    const control = await store()
    await control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: [],
      segment: 'squad',
      singletonPerParent: false,
    })
    await expect(control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: [],
      segment: 'squad2',
      singletonPerParent: false,
    })).rejects.toThrow(/already registered/)
    await expect(control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'brigade',
      rank: -1,
      allowedParents: [],
      segment: 'brigade',
      singletonPerParent: false,
    })).rejects.toThrow(/rank of zero or more/)
  })
})

describe('creating a node of any kind (D80)', () => {
  it('refuses a node whose kind may not sit under its parent, naming both', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await expect(control.createOrgUnit({ orgId: 'acme' }, {
      id: 'bad',
      parentId: 'platform',
      kind: 'group',
      name: 'Bad',
    })).rejects.toThrow(/a group may not sit under a team/)
  })

  it('refuses a node of a kind the tenant never defined', async () => {
    const control = await store()
    await expect(control.createOrgUnit({ orgId: 'acme' }, {
      id: 'ghost',
      parentId: 'acme',
      kind: 'squad',
      name: 'Ghost',
    })).rejects.toThrow(/no kind named "squad" is registered/)
  })

  it('refuses a second node of a singleton kind under the same parent', async () => {
    const control = await store()
    await control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: ['team'],
      segment: 'squad',
      singletonPerParent: true,
    })
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    await control.createOrgUnit({ orgId: 'acme' }, {
      id: 'squad-1',
      parentId: 'platform',
      kind: 'squad',
      name: 'Core',
    })
    await expect(control.createOrgUnit({ orgId: 'acme' }, {
      id: 'squad-2',
      parentId: 'platform',
      kind: 'squad',
      name: 'Edge',
    })).rejects.toThrow(/may exist only once under a parent/)
  })

  it('renames a node, changing its slug and path but never its id', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    const unit = await control.createOrgUnit({ orgId: 'acme' }, {
      id: 'div-1',
      parentId: 'acme',
      kind: 'division',
      name: 'Platform',
    })
    expect(unit.path).toBe('acme/platform/div-1')
    expect(await control.renameUnit({ orgId: 'acme' }, 'div-1', 'Core Platforms')).toBe(true)
    const row = await control.db.get<{ name: string; segment: string; path: string; path_version: number }>(
      'SELECT name, segment, path, path_version FROM org_unit WHERE org_id = ? AND id = ?',
      ['acme', 'div-1'],
    )
    expect(row?.name).toBe('Core Platforms')
    expect(row?.segment).toBe('core-platforms')
    expect(row?.path).toBe('acme/core-platforms/div-1')
    expect(row?.path).not.toBe(unit.path)
    expect(Number(row?.path_version)).toBeGreaterThan(3)
    // The immutable id is untouched and the new path still ends with it.
    expect(row?.path?.endsWith(`/${unit.id}`)).toBe(true)
  })
})

describe('changing and deleting a kind (D80)', () => {
  it('changes the allowed parents and the rank of a kind', async () => {
    const control = await store()
    await control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: ['team'],
      segment: 'squad',
      singletonPerParent: false,
    })
    const updated = await control.updateOrgUnitKind({ orgId: 'acme' }, 'squad', {
      rank: 11,
      allowedParents: ['team', 'department'],
    })
    expect(updated.rank).toBe(11)
    expect(updated.allowedParents).toEqual(['team', 'department'])
    const kinds = await control.listOrgUnitKinds({ orgId: 'acme' })
    expect(kinds.find(kind => kind.kind === 'squad')?.allowedParents).toEqual(['team', 'department'])
  })

  it('refuses a kind that does not exist, and the org kind', async () => {
    const control = await store()
    await expect(control.updateOrgUnitKind({ orgId: 'acme' }, 'squad', { rank: 3 }))
      .rejects.toThrow(/no kind named "squad" is registered/)
    await expect(control.updateOrgUnitKind({ orgId: 'acme' }, 'org', { rank: 3 }))
      .rejects.toThrow(/the org kind may not be redefined/)
    await expect(control.deleteOrgUnitKind({ orgId: 'acme' }, 'org'))
      .rejects.toThrow(/the org kind may not be deleted/)
  })

  it('refuses a segment change while the kind still has nodes', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await expect(control.updateOrgUnitKind({ orgId: 'acme' }, 'department', { segment: 'department' }))
      .rejects.toThrow(/still has 1 node\(s\), so its segment cannot change/)
  })

  it('refuses to delete a kind while a node of it exists', async () => {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await expect(control.deleteOrgUnitKind({ orgId: 'acme' }, 'department'))
      .rejects.toThrow(/still has 1 node\(s\), so it cannot be deleted/)
  })

  it('deletes a kind with no nodes', async () => {
    const control = await store()
    await control.defineOrgUnitKind({ orgId: 'acme' }, {
      kind: 'squad',
      rank: 9,
      allowedParents: [],
      segment: 'squad',
      singletonPerParent: false,
    })
    expect(await control.deleteOrgUnitKind({ orgId: 'acme' }, 'squad')).toBe(true)
    expect((await control.listOrgUnitKinds({ orgId: 'acme' })).map(kind => kind.kind)).not.toContain('squad')
  })
})

describe('deleting a node (D80)', () => {
  /** A tree with one department and one team. */
  async function tree(): Promise<ControlPlaneStore> {
    const control = await store()
    await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
    await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
    return control
  }

  it('refuses a node that has children, naming them', async () => {
    const control = await tree()
    await expect(control.removeOrgUnit({ orgId: 'acme' }, 'eng')).rejects.toThrow(/it holds 1 child unit/)
  })

  it('refuses a node that holds live keys, naming them', async () => {
    const control = await tree()
    await control.saveKeyRecord({ orgId: 'acme' }, keyRecord('key-1', 'platform'))
    await expect(control.removeOrgUnit({ orgId: 'acme' }, 'platform')).rejects.toThrow(/it holds 1 live key/)
  })

  it('ignores a revoked key', async () => {
    const control = await tree()
    const revoked = { ...keyRecord('key-1', 'platform'), disabled: true }
    await control.saveKeyRecord({ orgId: 'acme' }, revoked)
    expect((await control.removeOrgUnit({ orgId: 'acme' }, 'platform')).outcome).toBe('deleted')
  })

  it('refuses a node that holds a budget limit, naming it', async () => {
    const control = await tree()
    await control.createBudgetLimit({ orgId: 'acme' }, {
      targetKind: 'unit',
      targetId: 'platform',
      window: 'monthly',
      hardMicros: 1_000,
    })
    await expect(control.removeOrgUnit({ orgId: 'acme' }, 'platform')).rejects.toThrow(/it holds a budget limit/)
  })

  it('refuses a node that holds a delegation, naming it', async () => {
    const control = await tree()
    await control.createDelegation({ orgId: 'acme' }, {
      id: 'd1',
      principalId: 'u1',
      capability: 'operator',
      scopeUnitId: 'platform',
    })
    await expect(control.removeOrgUnit({ orgId: 'acme' }, 'platform')).rejects.toThrow(/it holds .*a delegation/)
  })

  it('deactivates a node that has carried spend, and keeps its history', async () => {
    const control = await tree()
    await control.upsertUsage({ orgId: 'acme' }, [usageRow('acme/engineering/eng/platform/platform')])
    const removal = await control.removeOrgUnit({ orgId: 'acme' }, 'platform')
    expect(removal.outcome).toBe('deactivated')
    expect(removal.path).toBe('acme/engineering/eng/platform/platform')

    // The row stays, and the ledger rows keep their path snapshot: a closed
    // period must not lose its charge.
    const row = await control.db.get<{ disabled_at: string | null; path: string }>(
      'SELECT disabled_at, path FROM org_unit WHERE org_id = ? AND id = ?',
      ['acme', 'platform'],
    )
    expect(row?.disabled_at).not.toBeNull()
    expect(row?.path).toBe('acme/engineering/eng/platform/platform')
    expect(await control.usageCount({ orgId: 'acme' })).toBe(1)
    const usage = await control.usageRecords({ orgId: 'acme' }, '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
    expect(usage[0]?.attribution?.path).toBe('acme/engineering/eng/platform/platform')
  })

  it('deletes a node with no history at all', async () => {
    const control = await tree()
    const removal = await control.removeOrgUnit({ orgId: 'acme' }, 'platform')
    expect(removal.outcome).toBe('deleted')
    const row = await control.db.get<{ id: string }>(
      'SELECT id FROM org_unit WHERE org_id = ? AND id = ?',
      ['acme', 'platform'],
    )
    expect(row).toBeUndefined()
  })

  it('refuses to delete the organization root', async () => {
    const control = await tree()
    await expect(control.removeOrgUnit({ orgId: 'acme' }, 'acme')).rejects.toThrow(/organization root cannot be deleted/)
  })

  it('excludes a deactivated node from the unit list', async () => {
    const control = await tree()
    await control.upsertUsage({ orgId: 'acme' }, [usageRow('acme/engineering/eng/platform/platform')])
    await control.removeOrgUnit({ orgId: 'acme' }, 'platform')
    const units = await control.listOrgUnits({ orgId: 'acme' })
    expect(units.map(unit => unit.id)).toEqual(['acme', 'eng'])
  })

  it('refuses a new key on a deactivated node', async () => {
    const control = await tree()
    await control.upsertUsage({ orgId: 'acme' }, [usageRow('acme/engineering/eng/platform/platform')])
    await control.removeOrgUnit({ orgId: 'acme' }, 'platform')
    await expect(control.assertUnitActive({ orgId: 'acme' }, 'platform')).rejects.toThrow(/deactivated/)
    await expect(control.assertUnitActive({ orgId: 'acme' }, 'eng')).resolves.toBeUndefined()
  })
})

describe('the kind registry and unit routes (D80)', () => {
  it('lists the tenant\'s kinds', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const response = await api.handle(request(token, { path: '/admin/org/kinds' }))
    expect(response.status).toBe(200)
    expect((response.body as Array<{ kind: string }>).map(kind => kind.kind)).toContain('division')
  })

  it('defines a kind and creates a node of it', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')

    const defined = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/kinds',
      body: { kind: 'squad', rank: 9, allowedParents: ['team'], segment: 'squad', singletonPerParent: false },
    }))
    expect(defined.status, JSON.stringify(defined.body)).toBe(200)
    expect(defined.body).toMatchObject({ kind: 'squad', segment: 'squad', allowedParents: ['team'] })

    const node = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/units',
      body: { parentId: 'acme', kind: 'division', name: 'Platforms' },
    }))
    expect(node.status, JSON.stringify(node.body)).toBe(200)
    const body = node.body as { id: string; path: string }
    expect(body.path).toBe(`acme/platforms/${body.id}`)
  })

  it('refuses a duplicate segment and a bad kind name', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const duplicate = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/kinds',
      body: { kind: 'squad', segment: 'dept' },
    }))
    expect(duplicate.status).toBe(400)
    expect(errorOf(duplicate).message).toContain('already used by the kind "department"')

    const bad = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/kinds',
      body: { kind: 'Squad', segment: 'squad' },
    }))
    expect(bad.status).toBe(400)
    expect(errorOf(bad).message).toContain('must match')
  })

  it('refuses a kind write without the fields it needs', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    for (const [body, message] of [
      [{ segment: 'squad' }, 'needs a name'],
      [{ kind: 'squad' }, 'needs a segment'],
      [{ kind: 'squad', segment: 'squad', rank: 'nine' }, 'rank of zero or more'],
      [{ kind: 'squad', segment: 'squad', allowedParents: 'team' }, 'list of allowed parents'],
      [{ kind: 'squad', segment: 'squad', singletonPerParent: 'yes' }, 'singleton flag'],
    ] as const) {
      const response = await api.handle(request(token, { method: 'POST', path: '/admin/org/kinds', body }))
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(errorOf(response).message, JSON.stringify(body)).toContain(message)
    }
  })

  it('refuses a node under a disallowed parent, naming both kinds', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const department = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/units',
      body: { parentId: 'acme', kind: 'department', name: 'Engineering' },
    }))
    expect(department.status, JSON.stringify(department.body)).toBe(200)
    const parentId = (department.body as { id: string }).id

    // A group may sit under an organization, but not under a department.
    const refused = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/units',
      body: { parentId, kind: 'group', name: 'Bad' },
    }))
    expect(refused.status).toBe(400)
    expect(errorOf(refused).message).toContain('a group may not sit under a department')
  })

  it('renames a node and refuses a node that does not exist', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/units',
      body: { parentId: 'acme', kind: 'division', name: 'Platforms' },
    }))
    const id = (created.body as { id: string }).id

    const renamed = await api.handle(request(token, {
      method: 'PATCH',
      path: `/admin/org/units/${id}`,
      body: { name: 'Core Platforms' },
    }))
    expect(renamed.status).toBe(200)
    expect(renamed.body).toEqual({ id, name: 'Core Platforms', orgCode: null })

    const missing = await api.handle(request(token, {
      method: 'PATCH',
      path: '/admin/org/units/ghost',
      body: { name: 'Ghost' },
    }))
    expect(missing.status).toBe(400)
    expect(errorOf(missing).message).toContain('no org unit with the id "ghost"')
  })

  it('refuses to delete the org kind and to redefine it', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    const deleted = await api.handle(request(token, { method: 'DELETE', path: '/admin/org/kinds/org' }))
    expect(deleted.status).toBe(400)
    expect(errorOf(deleted).message).toContain('the org kind may not be deleted')

    const redefined = await api.handle(request(token, {
      method: 'PATCH',
      path: '/admin/org/kinds/org',
      body: { rank: 4 },
    }))
    expect(redefined.status).toBe(400)
    expect(errorOf(redefined).message).toContain('the org kind may not be redefined')
  })

  it('refuses to delete a kind that still has nodes', async () => {
    const { api, sessions } = await build()
    const token = await session(sessions, 'admin@acme')
    await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/units',
      body: { parentId: 'acme', kind: 'division', name: 'Platforms' },
    }))
    const refused = await api.handle(request(token, { method: 'DELETE', path: '/admin/org/kinds/division' }))
    expect(refused.status).toBe(400)
    expect(errorOf(refused).message).toContain('still has 1 node(s)')
  })

  it('lets an auditor read the registry but not write it', async () => {
    const { api, sessions } = await build()
    const auditor = await session(sessions, 'auditor@acme')
    expect((await api.handle(request(auditor, { path: '/admin/org/kinds' }))).status).toBe(200)
    const written = await api.handle(request(auditor, {
      method: 'POST',
      path: '/admin/org/kinds',
      body: { kind: 'squad', segment: 'squad' },
    }))
    expect(written.status).toBe(403)
  })

  it('refuses to delete a node that holds a delegation, and keeps the record', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions, 'admin@acme')
    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/units',
      body: { parentId: 'acme', kind: 'department', name: 'Engineering' },
    }))
    const unit = created.body as { id: string; path: string }

    await store.createDelegation({ orgId: 'acme' }, {
      id: 'd1',
      principalId: 'u1',
      capability: 'operator',
      scopeUnitId: unit.id,
    })
    const refused = await api.handle(request(token, { method: 'DELETE', path: `/admin/org/units/${unit.id}` }))
    expect(refused.status).toBe(400)
    expect(errorOf(refused).message).toContain('a delegation')

    // A delegation is an append-only role assignment, so the hold is permanent.
    expect(await store.listDelegations({ orgId: 'acme' })).toEqual([
      expect.objectContaining({ id: 'd1', scopeUnitId: unit.id }),
    ])
  })

  it('deactivates a node that has carried spend, and leaves it out of the unit list', async () => {
    const { api, sessions, store } = await build()
    const token = await session(sessions, 'admin@acme')
    const created = await api.handle(request(token, {
      method: 'POST',
      path: '/admin/org/units',
      body: { parentId: 'acme', kind: 'division', name: 'Platforms' },
    }))
    const unit = created.body as { id: string; path: string }

    await store.upsertUsage({ orgId: 'acme' }, [usageRow(unit.path)])
    const removed = await api.handle(request(token, { method: 'DELETE', path: `/admin/org/units/${unit.id}` }))
    expect(removed.status).toBe(200)
    expect(removed.body).toMatchObject({ outcome: 'deactivated', id: unit.id })

    const units = await api.handle(request(token, { path: '/admin/org/units' }))
    expect((units.body as Array<{ id: string }>).map(entry => entry.id)).not.toContain(unit.id)
    // The history stays: a closed period must not lose its charge.
    expect(await store.usageCount({ orgId: 'acme' })).toBe(1)
  })
})

describe('delegation is a scope, not a level (D84)', () => {
  it('grants the same capability at any node kind', async () => {
    const control = await store()
    // `division` is one of the nine seeded kinds, so this is the seeded matrix
    // doing its job: a node of a non-legacy kind takes a delegation like any
    // other.
    const division = await control.createOrgUnit({ orgId: 'acme' }, {
      id: 'platforms', parentId: 'acme', kind: 'division', name: 'Platforms',
    })
    const department = await control.createOrgUnit({ orgId: 'acme' }, {
      id: 'eng', parentId: 'acme', kind: 'department', name: 'Engineering',
    })

    const atDivision = await control.createDelegation({ orgId: 'acme' }, {
      id: 'd-division', principalId: 'u.div', capability: 'operator', scopeUnitId: division.id,
    })
    const atDepartment = await control.createDelegation({ orgId: 'acme' }, {
      id: 'd-department', principalId: 'u.dept', capability: 'operator', scopeUnitId: department.id,
    })

    // The capability is the same; only the scope differs, and it is the node's
    // real path — a tenant-defined kind is named like any other.
    expect(atDivision.capability).toBe(atDepartment.capability)
    expect(delegationScope(atDivision, division.path)).toEqual({
      orgId: 'acme',
      orgUnitId: division.id,
      path: 'acme/platforms/platforms',
    })
    expect(delegationScope(atDepartment, department.path)).toEqual({
      orgId: 'acme',
      orgUnitId: 'eng',
      path: 'acme/engineering/eng',
    })
  })

  it('refuses a delegation at a node the tree does not have', async () => {
    const control = await store()
    await expect(control.createDelegation({ orgId: 'acme' }, {
      principalId: 'u.ghost', capability: 'operator', scopeUnitId: 'no-such-unit',
    })).rejects.toThrow(/no org unit/)
  })

})
