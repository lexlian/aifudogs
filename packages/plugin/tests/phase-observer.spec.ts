// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Phase } from '@aifudogs/gateway-plugin'

/**
 * The phase-entry observer (D-C10-8).
 *
 * The console's pass rate needs a denominator: "how many requests reached this
 * gate?". The runtime reports one entry per request per phase that has a
 * handler — never one per handler, never a phase with no gate.
 */

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

function request(requestId: string): GatewayRequest {
  return { requestId, model: 'mock-chat', messages: [], stream: false, metadata: new Map() }
}

describe('the phase-entry observer', () => {
  it('reports one entry per phase, not per handler', async () => {
    const ctx = new Context()
    const seen: Phase[] = []
    const runtime = new GatewayRuntime(ctx, {
      errorSink: createMemoryErrorSink(),
      onPhase: phase => seen.push(phase),
    })
    for (const name of ['a.first', 'b.second']) {
      runtime.use(definePlugin({
        name,
        phase: 'route',
        apply(_ctx, hooks) {
          hooks.on('route', () => undefined)
        },
      }))
    }
    runtime.use(definePlugin({
      name: 'authorize',
      phase: 'authorize',
      apply(_ctx, hooks) {
        hooks.on('authorize', () => undefined)
      },
    }))
    await runtime.ready()

    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-1'), ['authorize', 'route'])

    // Canonical order, and `route` once despite two handlers.
    expect(seen).toEqual(['authorize', 'route'])
  })

  it('does not report a phase nobody handles', async () => {
    const ctx = new Context()
    const seen: Phase[] = []
    const runtime = new GatewayRuntime(ctx, { onPhase: phase => seen.push(phase) })
    runtime.use(definePlugin({
      name: 'authorize',
      phase: 'authorize',
      apply(_ctx, hooks) {
        hooks.on('authorize', () => undefined)
      },
    }))
    await runtime.ready()

    const handle = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })
    await runtime.run(handle.scope, request('req-2'), ['budget', 'authorize'])

    expect(seen).toEqual(['authorize'])
  })

  it('reports the auth gate once per admission attempt', async () => {
    const ctx = new Context()
    const seen: Phase[] = []
    const runtime = new GatewayRuntime(ctx, { onPhase: phase => seen.push(phase) })
    runtime.use(definePlugin({
      name: 'identity',
      phase: 'auth',
      apply(_ctx, hooks) {
        // A refusal by omission: no principal assigned, nothing thrown.
        hooks.on('auth', () => undefined)
      },
    }))
    await runtime.ready()

    const first = await runtime.admit({
      requestId: 'req-3',
      headers: {},
      clientAddress: '127.0.0.1',
      trusted: false,
      listener: 'data',
    })
    expect(first.ok).toBe(false)
    expect(seen).toEqual(['auth'])
  })
})
