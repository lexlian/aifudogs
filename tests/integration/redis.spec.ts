import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The Redis state service against a real Redis.
 *
 * The unit suites prove the Redis implementation against an in-memory
 * Redis-like surface; this suite proves it against the real thing. It
 * requires a running Redis — set `REDIS_URL` (defaults to `redis://127.0.0.1:6379`)
 * and run with `pnpm test` to exercise it. Without one, it skips.
 */

const root = fileURLToPath(new URL('../../', import.meta.url))
const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'

describe('the Redis state service', () => {
  it.skipIf(!process.env.REDIS_URL)('passes the state contract against a real Redis', () => {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { createRedisStateService, createMemoryRedis } from '@aifudogs/gateway-plugin'
      import { Redis } from 'ioredis'
      const client = new Redis('${redisUrl}')
      try {
        const state = createRedisStateService(client, 'aifudogs_test')
        await state.increment('requests')
        await state.increment('requests')
        if (state.get === undefined) throw new Error('unreachable')
        const reservation = await state.reserve('team-a', 100)
        await state.settle(reservation, 40)
        const released = await state.reserve('team-b', 10)
        await state.release(released)
        // Usage recording is the accounting ledger's job now, not the state
        // service's: StateService has counters and reservations only.
        process.stdout.write(JSON.stringify({ ok: true }))
      } finally {
        await client.quit()
      }
    `], { cwd: root, encoding: 'utf8' })

    expect(JSON.parse(output)).toEqual({ ok: true })
  })

  it.skipIf(!process.env.REDIS_URL)('enforces a budget limit atomically under concurrency', () => {
    // Ten reservations of 10 fit inside 100; the other forty must be denied.
    // A read-then-write implementation would grant all fifty.
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { createRedisStateService } from '@aifudogs/gateway-plugin'
      import { Redis } from 'ioredis'
      const client = new Redis('${redisUrl}', { maxRetriesPerRequest: 1, enableOfflineQueue: false })
      try {
        // enableOfflineQueue: false rejects a command issued before the socket
        // is ready, so wait for the connection before the first one.
        await new Promise((resolve, reject) => {
          client.once('ready', resolve)
          client.once('error', reject)
        })
        const state = createRedisStateService(client, 'aifudogs_budget_' + Date.now())
        const outcomes = await Promise.allSettled(
          Array.from({ length: 50 }, () => state.reserve('team', 10, { limit: 100 })),
        )
        const granted = outcomes.filter(outcome => outcome.status === 'fulfilled').length
        const denied = outcomes.length - granted
        process.stdout.write(JSON.stringify({ granted, denied }))
      } finally {
        await client.quit()
      }
    `], { cwd: root, encoding: 'utf8' })

    expect(JSON.parse(output)).toEqual({ granted: 10, denied: 40 })
  })

  it.skipIf(!process.env.REDIS_URL)('reserves spend, RPM, and TPM with per-target amounts atomically (D-BILL-7)', () => {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { createRedisStateService } from '@aifudogs/gateway-plugin'
      import { Redis } from 'ioredis'
      const client = new Redis('${redisUrl}', { maxRetriesPerRequest: 1, enableOfflineQueue: false })
      const prefix = 'aifudogs_mixed_' + Date.now()
      try {
        // enableOfflineQueue: false rejects a command issued before the socket
        // is ready, so wait for the connection before the first one.
        await new Promise((resolve, reject) => {
          client.once('ready', resolve)
          client.once('error', reject)
        })
        const state = createRedisStateService(client, prefix)
        const spend = prefix + ':spend'
        const rpm = prefix + ':rpm'
        const tpm = prefix + ':tpm'
        const targets = [
          { key: spend, limit: 100, amount: 10, ttlSeconds: 60 },
          { key: rpm, limit: 1, amount: 1, ttlSeconds: 120 },
          { key: tpm, limit: 1000, amount: 500, ttlSeconds: 120 },
        ]
        const first = await state.reserveMany(targets, 10)
        const second = await state.reserveMany(targets, 10).then(() => 'granted').catch(error => error.code)
        process.stdout.write(JSON.stringify({
          first: first.targets,
          second,
          spend: await state.used(spend),
          rpm: await state.used(rpm),
          tpm: await state.used(tpm),
        }))
      } finally {
        await client.quit()
      }
    `], { cwd: root, encoding: 'utf8' })

    expect(JSON.parse(output)).toEqual({
      first: [
        { key: expect.any(String), amount: 10 },
        { key: expect.any(String), amount: 1 },
        { key: expect.any(String), amount: 500 },
      ],
      second: 'budget_exceeded',
      spend: 10,
      rpm: 1,
      tpm: 500,
    })
  })

  it.skipIf(!process.env.REDIS_URL)('reserves an ancestor set and a budget tag in one atomic script', () => {
    // Two counters: the node (limit 100) and the tag (limit 100). Ten
    // reservations of 10 fit; the other forty must charge neither counter.
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { createRedisStateService } from '@aifudogs/gateway-plugin'
      import { Redis } from 'ioredis'
      const client = new Redis('${redisUrl}', { maxRetriesPerRequest: 1, enableOfflineQueue: false })
      const prefix = 'aifudogs_multi_' + Date.now()
      try {
        // enableOfflineQueue: false rejects a command issued before the socket
        // is ready, so wait for the connection before the first one.
        await new Promise((resolve, reject) => {
          client.once('ready', resolve)
          client.once('error', reject)
        })
        const state = createRedisStateService(client, prefix)
        const node = prefix + ':node'
        const tag = prefix + ':tag'
        const targets = [{ key: node, limit: 100 }, { key: tag, limit: 100 }]
        const outcomes = await Promise.allSettled(
          Array.from({ length: 50 }, () => state.reserveMany(targets, 10)),
        )
        const granted = outcomes.filter(outcome => outcome.status === 'fulfilled').length
        const denied = outcomes.length - granted
        process.stdout.write(JSON.stringify({
          granted,
          denied,
          node: await state.used(node),
          tag: await state.used(tag),
        }))
      } finally {
        await client.quit()
      }
    `], { cwd: root, encoding: 'utf8' })

    expect(JSON.parse(output)).toEqual({ granted: 10, denied: 40, node: 100, tag: 100 })
  })
})
