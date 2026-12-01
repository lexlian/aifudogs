// SPDX-License-Identifier: Apache-2.0
/**
 * equivalence gate — one failing handler, two plugin surfaces.
 *
 * `runtime.run()` and `runChunkWaterfall` used to contain the same throw twice
 * and had already drifted: the waterfall had no span and no route, and carried
 * a local `disabled` Set alongside `scope.disable`. Both now delegate to the
 * one `containFailure` executor.
 *
 * The facts asserted below are the ones containment owns: the error code, the
 * `plugin_failure` detail fields, and the degradation/disablement recorded on
 * the scope. `phase` and `route` are caller-owned (the waterfall has no route
 * and always runs in `streamChunk`), so they are normalised away here rather
 * than treated as a containment difference.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { StreamChunk } from '@aifudogs/gateway-core'
import {
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  runChunkWaterfall,
} from '@aifudogs/gateway-plugin'
import type {
  ChunkInspector,
  FailurePolicy,
  GatewayPlugin,
  GatewayRequest,
  RequestScope,
} from '@aifudogs/gateway-plugin'

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }
const PLUGIN = 'shared'
const REQUEST_ID = 'req-equivalence'

interface Facts {
  readonly code: string | undefined
  readonly message: string
  readonly details: Record<string, unknown>
  readonly degradation: { plugin: string; reason: string } | undefined
  readonly disabled: boolean
}

/** One handler, driven into either surface. */
type Thrower = () => never

const infrastructureFault: Thrower = () => { throw new Error('boom') }
const deliberateRefusal: Thrower = () => { throw new GatewayError('forbidden', 'denied') }

function request(): GatewayRequest {
  return { requestId: REQUEST_ID, model: 'mock-chat', messages: [], stream: false, metadata: new Map() }
}

function phasePlugin(policy: FailurePolicy, thrower: Thrower): GatewayPlugin {
  return definePlugin({
    name: PLUGIN,
    phase: 'route',
    onError: policy,
    apply(_ctx, hooks) {
      hooks.on('route', () => { thrower() })
    },
  })
}

function inspector(policy: FailurePolicy, thrower: Thrower): ChunkInspector {
  return { name: PLUGIN, policy, inspect() { return thrower() } }
}

async function* source(): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text: 'a' }
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const item of iterable) out.push(item)
  return out
}

/** Project a thrown value and a scope onto the containment-owned facts. */
function factsOf(thrown: unknown, scope: RequestScope): Facts {
  const error = thrown as GatewayError | undefined
  const first = scope.degradations[0]
  return {
    code: error?.code,
    // The phase name is supplied by the caller, not by containment.
    message: (error?.message ?? '').replace(/phase "[^"]+"/, 'phase "<phase>"'),
    details: error?.details === undefined
      ? {}
      : Object.fromEntries(
        Object.entries(error.details).filter(([key]) => key === 'plugin' || key === 'policy' || key === 'cause'),
      ),
    degradation: first === undefined ? undefined : { plugin: first.plugin, reason: first.reason },
    disabled: scope.isDisabled(PLUGIN),
  }
}

async function viaRuntime(policy: FailurePolicy, thrower: Thrower): Promise<Facts> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(phasePlugin(policy, thrower))
  const handle = await createRequestScope(ctx, { requestId: REQUEST_ID, tenant: 'acme', principal })
  try {
    let thrown: unknown
    try {
      await runtime.run(handle.scope, request())
    } catch (error) {
      thrown = error
    }
    return factsOf(thrown, handle.scope)
  } finally {
    handle.dispose()
  }
}

async function viaWaterfall(policy: FailurePolicy, thrower: Thrower): Promise<Facts> {
  const ctx = new Context()
  const handle = await createRequestScope(ctx, { requestId: REQUEST_ID, tenant: 'acme', principal })
  try {
    let thrown: unknown
    try {
      await collect(runChunkWaterfall(source(), [inspector(policy, thrower)], handle.scope))
    } catch (error) {
      thrown = error
    }
    return factsOf(thrown, handle.scope)
  } finally {
    handle.dispose()
  }
}

describe('containment equivalence across the phase and chunk surfaces', () => {
  it.each(['fail-closed', 'fail-open', 'skip'] as const)(
    '%s gives identical code, details and degradation',
    async (policy) => {
      expect(await viaRuntime(policy, infrastructureFault))
        .toEqual(await viaWaterfall(policy, infrastructureFault))
    },
  )

  it('fail-closed throws plugin_failure with the same attributable details', async () => {
    const facts = await viaRuntime('fail-closed', infrastructureFault)
    expect(facts).toEqual({
      code: 'plugin_failure',
      message: 'plugin "shared" failed in phase "<phase>": boom',
      details: { plugin: PLUGIN, policy: 'fail-closed', cause: 'boom' },
      degradation: undefined,
      disabled: false,
    })
  })

  it('fail-open continues and records one degradation on both surfaces', async () => {
    const facts = await viaRuntime('fail-open', infrastructureFault)
    expect(facts).toEqual({
      code: undefined,
      message: '',
      details: {},
      degradation: { plugin: PLUGIN, reason: 'boom' },
      disabled: false,
    })
  })

  it('skip disables the plugin on both surfaces', async () => {
    const facts = await viaRuntime('skip', infrastructureFault)
    expect(facts).toEqual({
      code: undefined,
      message: '',
      details: {},
      degradation: { plugin: PLUGIN, reason: 'boom' },
      disabled: true,
    })
  })

  it('rethrows a deliberate GatewayError unchanged on both surfaces', async () => {
    expect(await viaRuntime('fail-closed', deliberateRefusal))
      .toEqual(await viaWaterfall('fail-closed', deliberateRefusal))
    expect(await viaRuntime('fail-closed', deliberateRefusal)).toEqual({
      code: 'forbidden',
      message: 'denied',
      details: {},
      degradation: undefined,
      disabled: false,
    })
  })
})
