// SPDX-License-Identifier: Apache-2.0
/**
 * `onError` is a total policy, including the streaming surface.
 *
 * A chunk inspector is a plugin contribution like any other. A fault must not
 * escape the waterfall: `fail-closed` stops the stream with an attributable
 * error, `fail-open` passes the chunk and records the degradation, and `skip`
 * disables that inspector for the rest of the request.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@aifudogs/gateway-core'
import {
  ChunkAbort,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  runChunkWaterfall,
} from '@aifudogs/gateway-plugin'
import type { ChunkInspector, ChunkInspectorFailure, FailurePolicy } from '@aifudogs/gateway-plugin'

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

function chunk(text: string): StreamChunk {
  return { type: 'text-delta', index: 0, text }
}

async function* source(chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> {
  for (const item of chunks) yield item
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const item of iterable) out.push(item)
  return out
}

/** An inspector that throws on every chunk. */
function throwing(name: string, policy: FailurePolicy): ChunkInspector {
  return { name, policy, inspect() { throw new Error(`${name} exploded`) } }
}

describe('the chunk-inspector failure policy', () => {
  it('fail-open passes the chunk and records a degradation', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-open', tenant: 'acme', principal })
    const failures: ChunkInspectorFailure[] = []

    const chunks = await collect(runChunkWaterfall(
      source([chunk('a'), chunk('b')]),
      [throwing('scanner', 'fail-open')],
      handle.scope,
      failure => failures.push(failure),
    ))

    expect(chunks.map(item => item.type === 'text-delta' ? item.text : '')).toEqual(['a', 'b'])
    expect(handle.scope.degradations).toEqual([
      { plugin: 'scanner', phase: 'streamChunk', reason: 'scanner exploded' },
      { plugin: 'scanner', phase: 'streamChunk', reason: 'scanner exploded' },
    ])
    expect(failures.map(failure => failure.policy)).toEqual(['fail-open', 'fail-open'])
    handle.dispose()
  })

  it('fail-closed stops the stream with an attributable plugin_failure', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-closed', tenant: 'acme', principal })

    await expect(collect(runChunkWaterfall(
      source([chunk('a')]),
      [throwing('required', 'fail-closed')],
      handle.scope,
    ))).rejects.toMatchObject({
      code: 'plugin_failure',
      details: { plugin: 'required', phase: 'streamChunk', policy: 'fail-closed' },
    })
    handle.dispose()
  })

  it('skip disables only that inspector for the rest of the request', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-skip', tenant: 'acme', principal })
    const seen: string[] = []
    const skipped = throwing('flaky', 'skip')
    const observer: ChunkInspector = {
      name: 'observer',
      inspect(item) {
        seen.push(item.type === 'text-delta' ? item.text : item.type)
        return { action: 'pass' }
      },
    }

    const chunks = await collect(runChunkWaterfall(source([chunk('a'), chunk('b')]), [skipped, observer], handle.scope))

    expect(chunks).toHaveLength(2)
    expect(seen).toEqual(['a', 'b'])
    expect(handle.scope.isDisabled('flaky')).toBe(true)
    expect(handle.scope.degradations).toContainEqual({
      plugin: 'flaky',
      phase: 'streamChunk',
      reason: 'flaky exploded',
    })
    handle.dispose()
  })

  it('stamps the declared streamChunk policy on the runtime inspector', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(definePlugin({
      name: 'declared',
      phases: ['streamChunk'],
      onError: { streamChunk: 'fail-open' },
      apply(_ctx, hooks) {
        hooks.contributeChunk({ name: 'declared', inspect: () => ({ action: 'pass' }) })
      },
    }))
    await runtime.ready()

    const [planned] = runtime.chunkInspectors()
    expect(planned?.policy).toBe('fail-open')
    expect(planned?.inspector.policy).toBe('fail-open')
  })

  it('keeps a deliberate ChunkAbort distinct from an infrastructure fault', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-block', tenant: 'acme', principal })
    const blocker: ChunkInspector = {
      name: 'blocker',
      policy: 'fail-closed',
      inspect() { return { action: 'block', reason: 'policy' } },
    }

    await expect(collect(runChunkWaterfall(source([chunk('a')]), [blocker], handle.scope)))
      .rejects.toBeInstanceOf(ChunkAbort)
    handle.dispose()
  })
})
