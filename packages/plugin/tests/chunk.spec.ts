import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { ChunkAbort, runChunkWaterfall, ToolCallAssembler } from '@aifudogs/gateway-plugin'
import type { ChunkInspector, RequestScope } from '@aifudogs/gateway-plugin'

/** A scope that satisfies the inspector contract without a live gateway. */
const scope = {
  requestId: 'req-1',
  tenant: 'acme',
  cacheNamespace: 'acme',
  degradations: [],
  isDisabled: () => false,
  markDegraded: () => { /* not used here */ },
  disable: () => { /* not used here */ },
  setData: () => { /* not used here */ },
  getData: () => undefined,
} as unknown as RequestScope

/** Collect an async iterable into an array. */
async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

/** An async iterable over fixed chunks. */
async function* source(chunks: StreamChunk[]): AsyncIterable<StreamChunk> {
  for (const chunk of chunks) yield chunk
}

describe('the chunk hook (A5)', () => {
  it('shows every chunk to every inspector', async () => {
    const seen: string[] = []
    const first: ChunkInspector = {
      name: 'first',
      inspect(chunk) {
        seen.push(`first:${chunk.type}`)
        return { action: 'pass' }
      },
    }
    const second: ChunkInspector = {
      name: 'second',
      inspect(chunk) {
        seen.push(`second:${chunk.type}`)
        return { action: 'pass' }
      },
    }

    await collect(runChunkWaterfall(
      source([{ type: 'text-delta', index: 0, text: 'a' }, { type: 'text-delta', index: 0, text: 'b' }]),
      [first, second],
      scope,
    ))

    expect(seen).toEqual([
      'first:text-delta', 'second:text-delta',
      'first:text-delta', 'second:text-delta',
    ])
  })

  it('stops the stream when an inspector blocks', async () => {
    const blocker: ChunkInspector = {
      name: 'moderator',
      inspect() {
        return { action: 'block', reason: 'policy' }
      },
    }

    await expect(collect(runChunkWaterfall(
      source([{ type: 'text-delta', index: 0, text: 'a' }]),
      [blocker],
      scope,
    ))).rejects.toThrow(ChunkAbort)
  })

  it('rewrites a chunk before the next inspector sees it', async () => {
    const seen: string[] = []
    const rewriter: ChunkInspector = {
      name: 'redactor',
      inspect() {
        return { action: 'rewrite', text: '***' }
      },
    }
    const observer: ChunkInspector = {
      name: 'observer',
      inspect(chunk) {
        seen.push(chunk.type === 'text-delta' ? chunk.text : '')
        return { action: 'pass' }
      },
    }

    const chunks = await collect(runChunkWaterfall(
      source([{ type: 'text-delta', index: 0, text: 'secret' }]),
      [rewriter, observer],
      scope,
    ))

    expect(seen).toEqual(['***'])
    expect(chunks[0]).toEqual({ type: 'text-delta', index: 0, text: '***' })
  })
})

describe('tool-call reassembly', () => {
  it('reassembles arguments split across three deltas', () => {
    const assembler = new ToolCallAssembler()
    const completed = [
      ...assembler.push({ type: 'tool-call-delta', index: 0, id: 'call_1', name: 'search', argumentsDelta: '{"q":' }),
      ...assembler.push({ type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '"aifud' }),
      ...assembler.push({ type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: 'ogs"}' }),
    ]

    expect(completed).toEqual([{ id: 'call_1', name: 'search', arguments: '{"q":"aifudogs"}' }])
  })

  it('reports nothing until the arguments parse', () => {
    const assembler = new ToolCallAssembler()
    expect(assembler.push({ type: 'tool-call-delta', index: 0, id: 'call_1', name: 'search', argumentsDelta: '{"q":' }))
      .toHaveLength(0)
  })

  it('keeps concurrent tool calls apart', () => {
    const assembler = new ToolCallAssembler()
    assembler.push({ type: 'tool-call-delta', index: 0, id: 'call_1', name: 'a', argumentsDelta: '{"x":' })
    assembler.push({ type: 'tool-call-delta', index: 1, id: 'call_2', name: 'b', argumentsDelta: '{"y":' })
    const first = assembler.push({ type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '1}' })
    const second = assembler.push({ type: 'tool-call-delta', index: 1, id: 'call_2', argumentsDelta: '2}' })

    expect(first).toEqual([{ id: 'call_1', name: 'a', arguments: '{"x":1}' }])
    expect(second).toEqual([{ id: 'call_2', name: 'b', arguments: '{"y":2}' }])
  })

  it('flushes the fragments a truncated stream left behind', () => {
    const assembler = new ToolCallAssembler()
    assembler.push({ type: 'tool-call-delta', index: 0, id: 'call_1', name: 'a', argumentsDelta: '{"x":' })

    expect(assembler.flush()).toEqual([{ id: 'call_1', name: 'a', arguments: '{"x":' }])
  })
})
