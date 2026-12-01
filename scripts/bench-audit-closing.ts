#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Compare the audit closing phase before and after deferral on one build.
 *
 * `sync` is the durable-before-ack path the gateway used before
 * The audit phase awaits the rotating file write and the
 * checkpoint-cadence check. `async` is the new default: `chain.append` is
 * still synchronous, but the same I/O is queued for a background drain.
 *
 * The harness starts a real in-process gateway with the bundled mock model,
 * sends the same deterministic traffic to both profiles, and reads
 * `gateway_phase_latency_ms{phase="audit"}` from `/metrics`. It writes a JSON
 * envelope and a Markdown report under `data/`.
 *
 *   node scripts/bench-audit-closing.ts [--count N] [--concurrency N]
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
// i18n is only linked in cli's node_modules, not the root one; import the
// source directly so this script runs under Node's native type stripping.
import { initI18n } from '../packages/i18n/src/index.ts'
import { startGateway } from '../packages/cli/src/serve.ts'
import type { RunningGateway } from '../packages/cli/src/serve.ts'
import type { CliConfig } from '../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from '../tests/integration/helpers/entitlement.ts'

type Durability = 'async' | 'sync'

interface Options {
  count: number
  concurrency: number
}

interface PhaseStat {
  readonly profile: Durability
  readonly requests: number
  readonly auditCount: number
  /** Exact `sum / count` from the histogram, in milliseconds. */
  readonly auditMeanMs: number
  readonly auditSumMs: number
  readonly clientP50Ms: number
  readonly clientP90Ms: number
  readonly clientP99Ms: number
  readonly clientMaxMs: number
  readonly throughputPerSec: number
}

function options(argv: readonly string[]): Options {
  const read = (name: string, fallback: number): number => {
    const index = argv.indexOf(`--${name}`)
    if (index < 0) return fallback
    const value = Number(argv[index + 1])
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`)
    return value
  }
  return { count: read('count', 300), concurrency: read('concurrency', 8) }
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)
  return sorted[index]!
}

/** Read the exact sum and count of one labelled histogram series. */
async function phaseOf(gateway: RunningGateway, profile: Durability): Promise<{ sum: number; count: number }> {
  const text = await (await fetch(`${gateway.base}/metrics`)).text()
  const lines = text.split('\n')
  // The histogram carries one label only: `phase` (observability.ts:1221).
  const sample = (suffix: string): number => {
    const prefix = `gateway_phase_latency_ms_${suffix}{phase="audit"} `
    const match = lines.find(line => line.startsWith(prefix))
    return match === undefined ? 0 : Number(match.slice(prefix.length))
  }
  const sum = sample('sum')
  const count = sample('count')
  if (count === 0) throw new Error(`no audit phase samples from the ${profile} profile`)
  return { sum, count }
}

async function run(profile: Durability, options: Options): Promise<PhaseStat> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-audit-bench-'))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  const config: CliConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [entitledApiKey({ key: 'sk-gw-audit-bench', tenant: 'acme', principalId: 'developer' })],
    models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
    audit: { durability: profile, mode: 'metadata_only' },
  }
  const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml') })
  const latencies: number[] = []
  try {
    const body = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'a bench prompt' }] })
    const send = async (): Promise<void> => {
      const at = performance.now()
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-audit-bench' },
        body,
      })
      if (response.status !== 200) throw new Error(`${profile} request failed with ${response.status}: ${await response.text()}`)
      await response.arrayBuffer()
      latencies.push(performance.now() - at)
    }
    // Warm the JIT and the HTTP keep-alive pool outside the measurement.
    for (let index = 0; index < 5; index += 1) await send()
    latencies.length = 0
    // Snapshot the cumulative histogram so warm-up samples are differenced
    // out: both profiles get identical cold-start work before this point.
    const before = await phaseOf(gateway, profile)

    const started = performance.now()
    let next = 0
    const workers = Array.from({ length: Math.min(options.concurrency, options.count) }, async () => {
      while (next < options.count) {
        const mine = next++
        await send()
        void mine
      }
    })
    await Promise.all(workers)
    const elapsed = performance.now() - started
    const end = await phaseOf(gateway, profile)
    const sum = end.sum - before.sum
    const count = end.count - before.count
    if (count !== options.count) throw new Error(`${profile}: ${count} audit samples for ${options.count} requests`)
    const sorted = [...latencies].sort((left, right) => left - right)
    return {
      profile,
      requests: options.count,
      auditCount: count,
      auditMeanMs: Number((sum / count).toFixed(4)),
      auditSumMs: Number(sum.toFixed(4)),
      clientP50Ms: Number(percentile(sorted, 0.5).toFixed(3)),
      clientP90Ms: Number(percentile(sorted, 0.9).toFixed(3)),
      clientP99Ms: Number(percentile(sorted, 0.99).toFixed(3)),
      clientMaxMs: Number((sorted.at(-1) ?? 0).toFixed(3)),
      throughputPerSec: Number((options.count / (elapsed / 1_000)).toFixed(2)),
    }
  } finally {
    await gateway.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}

function markdown(stats: readonly PhaseStat[], count: number, concurrency: number): string {
  const sync = stats.find(stat => stat.profile === 'sync')!
  const async = stats.find(stat => stat.profile === 'async')!
  const saved = sync.auditMeanMs - async.auditMeanMs
  return [
    '# Audit closing-phase latency: durable-before-ack vs deferred',
    '',
    `Generated by \`node scripts/bench-audit-closing.ts --count ${count} --concurrency ${concurrency}\`.`,
    '',
    'Both profiles run on the same build against the in-process mock model;',
    '`sync` is the pre-change path (the audit phase awaits the file write and',
    'the checkpoint check), `async` is the new default (the write is queued).',
    '',
    '| Profile | Requests | Audit samples | Audit mean ms | Audit total ms | Client p50 ms | Client p99 ms | Throughput req/s |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...stats.map(stat => `| ${stat.profile} | ${stat.requests} | ${stat.auditCount} | ${stat.auditMeanMs} | ${stat.auditSumMs} | ${stat.clientP50Ms} | ${stat.clientP99Ms} | ${stat.throughputPerSec} |`),
    '',
    `Mean audit-phase saving: **${saved.toFixed(4)} ms/request** (${((saved / sync.auditMeanMs) * 100).toFixed(1)}% of the old audit phase).`,
    '',
    'Histogram p50/p90/p99 are bucket upper bounds in the gateway exposition;',
    'the `mean` column is exact (`sum / count`). Client latency includes the',
    'whole request, so it is a sanity check, not the audit-phase measurement.',
  ].join('\n')
}

async function main(): Promise<void> {
  const config = options(process.argv.slice(2))
  await initI18n('en')
  const stats: PhaseStat[] = []
  // Sync first: it is the baseline, and the async queue must not inherit its
  // warm-up state. Each profile gets a fresh data directory.
  for (const profile of ['sync', 'async'] as const) {
    stats.push(await run(profile, config))
  }
  const envelope = {
    startedAt: new Date().toISOString(),
    count: config.count,
    concurrency: config.concurrency,
    build: 'feat/async-closing-path',
    stats,
  }
  await writeFile('data/audit-closing-latency.json', `${JSON.stringify(envelope, null, 2)}\n`)
  await writeFile('data/audit-closing-latency.md', `${markdown(stats, config.count, config.concurrency)}\n`)
  console.log(markdown(stats, config.count, config.concurrency))
}

await main()
