// SPDX-License-Identifier: Apache-2.0
/**
 * Handshake tests for the async closing path.
 *
 * These assert ordering, not elapsed time: a sink that has not resolved still
 * must not hold `runtime.run`, while the chain head and the scope hash must
 * already be published. The timing-threshold version of this test would pass
 * on a silently skipped callback (LiteLLM issue #24097), so it is deliberately
 * absent.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  auditRecordHash,
  createMemoryErrorSink,
  createRequestScope,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import { AuditChain, verifyChain } from '@aifudogs/gateway-audit'
import { auditPlugin } from '@aifudogs/gateway-first-party-plugins'
import { DeferredWork } from '../src/deferred.ts'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'

const principal: Principal = { tenant: 'acme', principalId: 'user-1', keyId: 'key-1', roles: [] }

function request(): GatewayRequest {
  return {
    requestId: 'req-closing',
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'the prompt' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    route: { model: 'mock-chat', provider: 'mock' },
    usage: { inputTokens: 3, outputTokens: 6 },
  }
}

/** A runtime with one audit plugin and an explicit durable sink. */
function harness(sink: { write(records: readonly AuditRecord[]): Promise<void> }) {
  const ctx = new Context()
  const chain = new AuditChain({ mode: 'metadata_only' })
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(auditPlugin({ chain, sink }))
  return { ctx, chain, runtime }
}

describe('the closing-path handshake', () => {
  it('lets the audit phase finish while the durable write is still pending', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let durableWrites = 0
    const queue = new DeferredWork<AuditRecord>({
      send: async () => { durableWrites += 1; await gate },
      maxBatch: 1,
      flushMs: 1_000_000,
    })
    const { ctx, chain, runtime } = harness({
      write: async records => { for (const record of records) queue.push(record) },
    })
    await runtime.ready()
    const handle = await createRequestScope(ctx, {
      requestId: 'req-closing', tenant: 'acme', principal,
    })

    await runtime.run(handle.scope, request(), ['audit'])

    // The real sink never resolved, yet the request is done and the evidence
    // is already in memory with its hash on the span.
    expect(durableWrites).toBe(0)
    expect(chain.head()?.seq).toBe(1)
    expect(auditRecordHash(handle.scope)).toBe(chain.head()?.hash)

    release()
    expect(await queue.flush()).toBe(true)
    expect(durableWrites).toBe(1)
    await queue.close()
  })

  it('keeps the sync profile durably written before the phase resolves', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let durableWrites = 0
    const { ctx, runtime } = harness({
      write: async () => { durableWrites += 1; await gate },
    })
    await runtime.ready()
    const handle = await createRequestScope(ctx, {
      requestId: 'req-closing', tenant: 'acme', principal,
    })

    let settled = false
    const run = runtime.run(handle.scope, request(), ['audit']).then(() => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    expect(durableWrites).toBe(1)

    release()
    await run
    expect(settled).toBe(true)
  })

  it('drops only the tail and leaves a verifiable contiguous prefix', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const written: AuditRecord[] = []
    const queue = new DeferredWork<AuditRecord>({
      send: async batch => { written.push(...batch); await gate },
      maxBufferedRecords: 1,
      maxBufferedBytes: 1_000_000,
      flushMs: 1_000_000,
    })
    const chain = new AuditChain({ mode: 'metadata_only' })
    const records = ['one', 'two', 'three'].map((input, index) => chain.append({
      type: 'inference.request',
      actor: 'user-1',
      action: 'chat:complete',
      target: 'mock-chat',
      requestId: `req-${index}`,
      orgId: 'acme',
      outcome: 'allow',
    }, 'metadata_only'))
    for (const record of records) queue.push(record)

    // Only the first record got a slot; the other two were refused as a tail
    // drop, never as a hole in the middle of the sequence.
    expect(queue.droppedItems).toBe(2)
    expect(queue.pendingRecords).toBe(1)
    release()
    expect(await queue.flush()).toBe(true)
    expect(written.map(record => record.seq)).toEqual([1])
    expect(verifyChain(written).valid).toBe(true)
  })
})
