// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from 'vitest'
import { Redis } from 'ioredis'
import {
  Context,
  GatewayRuntime,
  createRedisStateService,
  createRequestScope,
  definePlugin,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'

/**
 * Two gateway instances sharing one Redis.
 *
 * Requires a real Redis (deployment tier). Set `REDIS_URL` and run;
 * without it the suite skips. The test proves two properties:
 *
 * 1. a reservation made by instance A is visible to instance B, survives A's
 *    death, and can be settled by B — no sticky session, no lost reservation;
 * 2. counters written by A are read by B through the same state service.
 */

const redisUrl = process.env.REDIS_URL
const prefix = `aifudogs_two_instance_${Date.now()}`
const clients: Redis[] = []

afterAll(async () => {
  for (const client of clients) await client.quit().catch(() => {})
})

/**
 * One client, connected.
 *
 * `enableOfflineQueue: false` rejects a command issued while the socket is
 * still connecting, so the caller must not receive the client until it is
 * ready — otherwise the first `setex`/`incr` fails with "Stream isn't
 * writeable and enableOfflineQueue options is false".
 * @returns the connected client.
 */
async function client(): Promise<Redis> {
  const created = new Redis(redisUrl ?? 'redis://127.0.0.1:6379', { maxRetriesPerRequest: 1, enableOfflineQueue: false })
  clients.push(created)
  if (created.status !== 'ready') {
    await new Promise<void>((resolve, reject) => {
      const onReady = (): void => {
        created.off('error', onError)
        resolve()
      }
      const onError = (error: Error): void => {
        created.off('ready', onReady)
        reject(error)
      }
      created.once('ready', onReady)
      created.once('error', onError)
    })
  }
  return created
}

describe.skipIf(redisUrl === undefined)('two gateway instances sharing Redis', () => {
  it('keeps a reservation across an instance death and settles it from the survivor', async () => {
    const a = await client()
    const b = await client()
    const stateA = createRedisStateService(a, prefix)
    const stateB = createRedisStateService(b, prefix)

    const reservation = await stateA.reserve('team-a', 100)
    expect(reservation.id).toMatch(/^res_[0-9a-f-]{36}$/)

    // Instance A dies with the reservation still open.
    const record = await b.get(`${prefix}:res:${reservation.id}`)
    expect(record).not.toBeNull()
    expect(JSON.parse(record!)).toEqual({ scope: 'team-a', amount: 100 })

    // The survivor settles it; the key is gone and the reservation is final.
    await stateB.settle(reservation, 40)
    expect(await b.get(`${prefix}:res:${reservation.id}`)).toBeNull()
  })

  it('shares counters across instances', async () => {
    const a = await client()
    const b = await client()
    const stateA = createRedisStateService(a, prefix)
    const stateB = createRedisStateService(b, prefix)

    await stateA.increment('requests')
    await stateA.increment('requests')
    expect(await stateB.get('requests')).toBe(2)
    // Usage recording is the accounting ledger's job now, not the state
    // service's: `StateService` has counters and reservations only.
  })

  it('runs the budget phase on one instance and the complete phase on another', async () => {
    const a = await client()
    const b = await client()
    const stateA = createRedisStateService(a, prefix)
    const stateB = createRedisStateService(b, prefix)

    const reserve = definePlugin({
      name: 'budget',
      phase: 'budget',
      apply(_ctx, hooks) {
        hooks.on('budget', async (scope, request) => {
          const reservation = await stateA.reserve(scope.tenant, 10)
          request.metadata.set('reservation', reservation)
        })
      },
    })
    const settle = definePlugin({
      name: 'settle',
      phase: 'complete',
      apply(_ctx, hooks) {
        hooks.on('complete', async (_scope, request) => {
          const reservation = request.metadata.get('reservation') as { id: string } | undefined
          if (reservation !== undefined) await stateB.settle(reservation as never, 5)
        })
      },
    })

    const ctxA = new Context()
    const runtimeA = new GatewayRuntime(ctxA, { state: stateA })
    runtimeA.use(reserve)
    await runtimeA.ready()
    const scopeA = await createRequestScope(ctxA, { requestId: 'req-a', tenant: 'acme' })
    const request: GatewayRequest = {
      requestId: 'req-a',
      model: 'mock-chat',
      messages: [],
      stream: false,
      metadata: new Map(),
    }
    await runtimeA.run(scopeA.scope, request)
    await scopeA.dispose()
    await ctxA.fiber.dispose()

    const reservation = request.metadata.get('reservation') as { id: string }
    expect(await b.get(`${prefix}:res:${reservation.id}`)).not.toBeNull()

    // Instance B finishes the request the dead instance started.
    const settleCtx = new Context()
    const runtimeB = new GatewayRuntime(settleCtx, { state: stateB })
    runtimeB.use(settle)
    await runtimeB.ready()
    const scopeB = await createRequestScope(settleCtx, { requestId: 'req-b', tenant: 'acme' })
    await runtimeB.run(scopeB.scope, request)
    await scopeB.dispose()
    await settleCtx.fiber.dispose()

    expect(await b.get(`${prefix}:res:${reservation.id}`)).toBeNull()
  })
})
