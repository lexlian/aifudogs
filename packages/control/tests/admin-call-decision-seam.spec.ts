// SPDX-License-Identifier: Apache-2.0
/**
 * One control-plane authorization decision seam.
 *
 * `ControlPlaneApi.handle` and `ControlPlaneApi.authorizeCall` used to resolve
 * effective scope, the resource and the policy decision twice. Both now go
 * through `decideAdminCall`, and `requestFor` is the one AuthorizationRequest
 * builder, so the injected `now` clock cannot drift between them.
 *
 * This gate drives equivalent inputs through both public paths and compares
 * the decision, the request the evaluator saw, and the audit row each records —
 * including invalid_resource and a delegated scope. Audit `target` and `at
 * decision time vs after the handler` detail are deliberately path-specific
 * and unchanged; every other audit field must be identical, and the
 * deliberate fields are pinned so a future change to either shape is caught.
 */
import { describe, expect, it } from 'vitest'
import type {
  Action,
  AuthorizationDecision,
  AuthorizationRequest,
  Resource,
  ResourceKind,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest, ApiResponse, AuditEntry } from '@aifudogs/gateway-control'

const AT = new Date('2026-11-19T12:34:56.000Z')

const admin: Subject = {
  principalId: 'admin@acme',
  principalType: 'user',
  scope: { orgId: 'acme' },
  roles: ['admin'],
  attributes: {},
}
const delegated: Subject = { ...admin, principalId: 'delegated@acme' }
const delegatedScope: Scope = { orgId: 'acme', path: 'acme/eng' }

interface Seen {
  readonly subject: Subject
  readonly action: Action
  readonly resource: Resource
  readonly at: string
}

interface Spec {
  readonly allowed: boolean
  readonly reason: string
  readonly rule?: string
}

interface DecisionShape {
  readonly allowed: boolean
  readonly reason?: string
  readonly rule?: string
}

interface Expected {
  /** The decision both paths must expose. */
  readonly decision: DecisionShape
  /** How many times the evaluator was reached (0 for an invalid resource). */
  readonly authorizeCalls: number
  /** The effective scope path both audit rows carry. */
  readonly scope: string
  /** Deliberately distinct audit fields, pinned to the earlier shapes. */
  readonly routeTarget: string
  readonly streamTarget: string
  readonly routePayload: string
  readonly streamPayload: string
}

/** One isolated API with a stub policy, so both paths can be driven identically. */
async function harness(spec: Spec, subject: Subject, effective?: Scope): Promise<{
  api: ControlPlaneApi
  audit: SqliteAdminAudit
  seen: Seen[]
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const seen: Seen[] = []
  const api = new ControlPlaneApi({
    store,
    audit,
    // Both paths share this filter; 'all' keeps the successful read so the
    // allow case has an audit row to compare too.
    auditReads: 'all',
    now: () => AT,
    id: () => 'fixed',
    authenticate: async () => subject,
    policy: {
      effectiveScope(principalId, _orgId) {
        return effective !== undefined && principalId === 'delegated@acme' ? effective : undefined
      },
      authorize(request: AuthorizationRequest): AuthorizationDecision {
        seen.push({
          subject: request.subject,
          action: request.action,
          resource: request.resource,
          at: request.context.at.toISOString(),
        })
        return {
          allowed: spec.allowed,
          reason: spec.reason,
          ...(spec.rule === undefined ? {} : { rule: spec.rule }),
          engine: 'rbac',
        }
      },
    },
  })
  return { api, audit, seen }
}

function adminRequest(path: string, method: ApiRequest['method'] = 'GET'): ApiRequest {
  return { method, path, headers: { authorization: 'Bearer test' } }
}

async function rowsOf(audit: SqliteAdminAudit): Promise<AuditEntry[]> {
  return (await audit.query({ orgId: 'acme' })).filter(row => row.requestId === 'fixed')
}

function only(rows: AuditEntry[]): AuditEntry {
  expect(rows).toHaveLength(1)
  const row = rows[0]
  if (row === undefined) throw new Error('expected one audit row')
  return row
}

/** Audit fields that must be identical, excluding the deliberately distinct ones. */
function comparable(row: AuditEntry): Omit<AuditEntry, 'seq' | 'target' | 'payload'> {
  const { seq: _seq, target: _target, payload: _payload, ...rest } = row
  return rest
}

/**
 * Drive the same `(subject, action, kind, id)` through the route table and the
 * stream seam, then assert the decision, the evaluator request and the audit
 * row agree. Returns the route response for the caller's status assertions.
 */
async function compare(opts: {
  spec: Spec
  subject: Subject
  effective?: Scope
  request: ApiRequest
  call: readonly [Subject, Action, ResourceKind, string]
  expected: Expected
}): Promise<{ response: ApiResponse; decision: DecisionShape }> {
  const route = await harness(opts.spec, opts.subject, opts.effective)
  const stream = await harness(opts.spec, opts.subject, opts.effective)

  const response = await route.api.handle(opts.request)
  const decision = await stream.api.authorizeCall(
    opts.call[0], opts.call[1], opts.call[2], opts.call[3], 'fixed',
  )

  // One decision: both paths fed the evaluator the same request — same
  // subject, action, resolved resource (with the effective scope) and the
  // injected clock's `at`. An invalid resource reaches no evaluator at all.
  expect(route.seen).toHaveLength(opts.expected.authorizeCalls)
  expect(stream.seen).toHaveLength(opts.expected.authorizeCalls)
  expect(route.seen).toEqual(stream.seen)

  // The public decision shape is identical on both paths.
  expect(decision).toEqual(opts.expected.decision)
  if (opts.expected.decision.allowed) {
    expect(response.status).toBe(200)
  } else {
    expect(response.status).toBe(403)
    expect(response.body).toMatchObject({ error: { code: opts.expected.decision.reason } })
  }

  // Identical audit row on every decision-derived field, with the deliberate
  // per-path target / detail pinned rather than silently ignored.
  const routeRow = only(await rowsOf(route.audit))
  const streamRow = only(await rowsOf(stream.audit))
  expect(comparable(routeRow)).toEqual(comparable(streamRow))
  expect(routeRow.scope).toBe(opts.expected.scope)
  expect(streamRow.scope).toBe(opts.expected.scope)
  expect(routeRow.target).toBe(opts.expected.routeTarget)
  expect(streamRow.target).toBe(opts.expected.streamTarget)
  expect(routeRow.payload).toBe(opts.expected.routePayload)
  expect(streamRow.payload).toBe(opts.expected.streamPayload)

  return { response, decision }
}

describe('the one control-plane authorization decision seam', () => {
  it('gives the route and stream paths the same allow decision and audit row', async () => {
    await compare({
      spec: { allowed: true, reason: 'ok', rule: 'grant:admin' },
      subject: admin,
      request: adminRequest('/admin/role-mappings'),
      call: [admin, 'policy:read', 'policy', 'acme'],
      expected: {
        decision: { allowed: true, reason: 'ok', rule: 'grant:admin' },
        authorizeCalls: 1,
        scope: 'acme',
        routeTarget: 'acme',
        streamTarget: 'acme',
        routePayload: '{}',
        streamPayload: '{"detail":"ok"}',
      },
    })
  })

  it('gives the route and stream paths the same denial, reason, rule and scope', async () => {
    await compare({
      spec: { allowed: false, reason: 'forbidden', rule: 'deny-rule' },
      subject: admin,
      request: adminRequest('/admin/role-mappings'),
      call: [admin, 'policy:read', 'policy', 'acme'],
      expected: {
        decision: { allowed: false, reason: 'forbidden', rule: 'deny-rule' },
        authorizeCalls: 1,
        scope: 'acme',
        // A route audits the deciding rule; a stream audits the resource id.
        routeTarget: 'deny-rule',
        streamTarget: 'acme',
        routePayload: '{"detail":"forbidden"}',
        streamPayload: '{"detail":"forbidden"}',
      },
    })
  })

  it('denies an invalid resource identically without reaching the evaluator', async () => {
    await compare({
      spec: { allowed: true, reason: 'ok' },
      subject: admin,
      request: adminRequest('/admin/org/units/__proto__', 'DELETE'),
      call: [admin, 'org:write', 'org', '__proto__'],
      expected: {
        decision: { allowed: false, reason: 'invalid_resource' },
        authorizeCalls: 0,
        scope: 'acme',
        routeTarget: 'the org resource id is not resolvable (malformed id)',
        streamTarget: '__proto__',
        routePayload: '{"detail":"invalid_resource"}',
        streamPayload: '{"detail":"invalid_resource"}',
      },
    })
  })

  it('scopes a delegated admin identically on both paths', async () => {
    await compare({
      spec: { allowed: true, reason: 'ok', rule: 'grant:eng' },
      subject: delegated,
      effective: delegatedScope,
      request: adminRequest('/admin/role-mappings'),
      call: [delegated, 'policy:read', 'policy', 'acme'],
      expected: {
        decision: { allowed: true, reason: 'ok', rule: 'grant:eng' },
        authorizeCalls: 1,
        scope: 'acme/eng',
        routeTarget: 'acme',
        streamTarget: 'acme',
        routePayload: '{}',
        streamPayload: '{"detail":"ok"}',
      },
    })
  })
})
