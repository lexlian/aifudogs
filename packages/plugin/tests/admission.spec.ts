// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createAdmissionScope,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { Phase } from '@aifudogs/gateway-plugin'

/**
 * Admission — the identity boundary (D29).
 *
 * The `auth` phase runs before the request scope exists, so the scope can carry
 * a required, immutable principal and an unauthenticated request never mints a
 * Cordis fiber. These tests pin the outcomes the HTTP layer maps to 401 and 503.
 */

/** The admission record every test uses. */
const input = {
  requestId: 'req-1',
  headers: { authorization: 'Bearer good' } as Record<string, string | undefined>,
  clientAddress: '127.0.0.1',
  trusted: true,
  listener: 'data' as const,
}

/** A plugin that assigns `principal` when the credential is `Bearer good`. */
function credential(expected: string, principal: { tenant: string; principalId: string; roles: string[] }) {
  return definePlugin({
    name: 'test.identity',
    phase: 'auth',
    apply(_ctx, hooks) {
      hooks.on('auth', (admission) => {
        if (admission.headers.authorization === expected) admission.assign(principal)
      })
    },
  })
}

describe('admission (D29)', () => {
  it('returns the principal an auth plugin assigned', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(credential('Bearer good', { tenant: 'acme', principalId: 'user-1', roles: ['developer'] }))

    const outcome = await runtime.admit(input)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('unreachable')
    expect(outcome.principal.principalId).toBe('user-1')
    // The tenant is derived from the principal, never from the wire.
    expect(outcome.tenant).toBe('acme')
  })

  it('reports an unauthenticated request when no plugin assigns a principal', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(credential('Bearer good', { tenant: 'acme', principalId: 'user-1', roles: [] }))

    const outcome = await runtime.admit({ ...input, headers: {} })
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.reason).toBe('unauthenticated')
  })

  it('reports an unavailable identity provider when a fail-closed plugin throws', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'test.idp',
      phase: 'auth',
      apply(_ctx, hooks) {
        hooks.on('auth', () => {
          throw new Error('the IdP is unreachable')
        })
      },
    }))

    const outcome = await runtime.admit(input)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) throw new Error('unreachable')
    expect(outcome.reason).toBe('unavailable')
    expect(runtime.phaseSpans().at(-1)?.outcome).toBe('fail-closed')
  })

  it('refuses a second assignment from one request', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const principal = { tenant: 'acme', principalId: 'first', roles: [] }
    runtime.use(definePlugin({
      name: 'test.twice',
      phase: 'auth',
      apply(_ctx, hooks) {
        hooks.on('auth', (admission) => {
          admission.assign(principal)
          admission.assign({ tenant: 'other', principalId: 'second', roles: [] })
        })
      },
    }))

    const outcome = await runtime.admit(input)
    // The first assignment stands and the conflict is recorded, so a
    // misconfigured second family cannot silently take over identity.
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error('unreachable')
    expect(outcome.principal.tenant).toBe('acme')
    expect(runtime.phaseSpans()[0]?.outcome).toBe('fail-closed')
  })

  it('refuses to run the auth phase through a scoped run', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const handle = await createRequestScope(ctx, {
      requestId: 'req-1',
      tenant: 'acme',
      principal: { tenant: 'acme', principalId: 'tester', roles: [] },
    })
    await expect(runtime.run(handle.scope, {
      requestId: 'req-1',
      model: 'mock-chat',
      messages: [],
      stream: false,
      metadata: new Map(),
    }, ['auth'])).rejects.toThrow(/admit/)
  })

  it('never executes auth in a default run', async () => {
    const seen: Phase[] = []
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'test.audit',
      phase: 'audit',
      apply(_ctx, hooks) {
        hooks.on('audit', () => { seen.push('audit') })
      },
    }))
    runtime.use(definePlugin({
      name: 'test.auth',
      phase: 'auth',
      apply(_ctx, hooks) {
        hooks.on('auth', () => { seen.push('auth') })
      },
    }))
    const handle = await createRequestScope(ctx, {
      requestId: 'req-1',
      tenant: 'acme',
      principal: { tenant: 'acme', principalId: 'tester', roles: [] },
    })
    await runtime.run(handle.scope, {
      requestId: 'req-1',
      model: 'mock-chat',
      messages: [],
      stream: false,
      metadata: new Map(),
    })
    expect(seen).toEqual(['audit'])
  })

  it('carries admission degradations into the request scope', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'test.optional',
      phase: 'auth',
      onError: 'skip',
      apply(_ctx, hooks) {
        hooks.on('auth', (admission) => {
          admission.disable('test.optional', 'the tenant directory is stale')
        })
      },
    }))
    const outcome = await runtime.admit(input)
    const admission = createAdmissionScope(input)
    expect(admission.scope.requestId).toBe('req-1')
    const handle = await createRequestScope(ctx, {
      requestId: 'req-1',
      tenant: 'acme',
      principal: { tenant: 'acme', principalId: 'tester', roles: [] },
      carry: outcome.state,
    })
    expect(handle.scope.isDisabled('test.optional')).toBe(true)
    expect(handle.scope.degradations).toHaveLength(1)
  })
})
