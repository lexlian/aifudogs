// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway overhead benchmark.
 *
 * The scanner benchmark answers "how fast is the parser". This harness answers
 * the budget question: what does the gateway add to a request, and what does
 * one chunk inspector cost?
 *
 * It runs in-process so the numbers are not dominated by socket timing:
 *
 * - **baseline**: iterating the provider's chunks directly;
 * - **gateway**: request scope + every opening phase + the chunk waterfall +
 *   every closing phase + scope disposal;
 * - **chunk overhead**: the waterfall with one inspector minus the waterfall
 *   with none.
 *
 * `--slow` injects a per-chunk stall into the inspector so the gate's ability
 * to catch a regression is provable.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Context,
  CLOSING_PHASES,
  GatewayRuntime,
  OPENING_PHASES,
  createRequestScope,
  runChunkWaterfall,
} from '@aifudogs/gateway-plugin'
import type { ChunkInspector } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'

const root = fileURLToPath(new URL('..', import.meta.url))

/** The benchmark options. */
export interface GatewayBenchOptions {
  /** Requests to time; defaults to 60. */
  readonly requests?: number
  /** Chunks per request; defaults to 200. */
  readonly chunks?: number
  /** Inject a deliberate per-chunk inspector stall. */
  readonly slow?: boolean
}

/** The result. */
export interface GatewayBenchResult {
  /** Requests timed. */
  readonly requests: number
  /** Chunks per request. */
  readonly chunks: number
  /** Added latency p50 in milliseconds. */
  readonly addedP50Ms: number
  /** Added latency p99 in milliseconds. */
  readonly addedP99Ms: number
  /** Per-chunk inspector overhead p50 in milliseconds. */
  readonly chunkOverheadP50Ms: number
  /** Per-chunk inspector overhead p99 in milliseconds. */
  readonly chunkOverheadP99Ms: number
  /** Peak resident set size in bytes. */
  readonly peakRssBytes: number
  /** Whether the deliberate stall was active. */
  readonly slow: boolean
}

/** The budget the CI gate enforces. */
export interface GatewayBudget {
  readonly addedP50Ms: number
  readonly addedP99Ms: number
  readonly chunkOverheadP50Ms: number
  readonly chunkOverheadP99Ms: number
  readonly peakRssMb: number
}

/** Percentile of a sorted array. */
function percentile(values: readonly number[], at: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * at))] ?? 0
}

/** A deterministic chunk stream. */
function chunkStream(count: number): StreamChunk[] {
  const chunks: StreamChunk[] = []
  for (let index = 0; index < count; index++) {
    chunks.push({ type: 'text-delta', index: 0, text: `token-${index} ` })
  }
  chunks.push({ type: 'usage', usage: { inputTokens: count, outputTokens: count, totalTokens: count * 2 } })
  chunks.push({ type: 'finish', reason: 'stop' })
  return chunks
}

/** An async iterable over fixed chunks. */
async function* asIterable(chunks: readonly StreamChunk[]): AsyncIterable<StreamChunk> {
  for (const chunk of chunks) yield chunk
}

/** Time one full pass through the waterfall. */
async function timeWaterfall(chunks: readonly StreamChunk[], inspectors: readonly ChunkInspector[], scope: Awaited<ReturnType<typeof createRequestScope>>['scope']): Promise<number> {
  const started = performance.now()
  for await (const _chunk of runChunkWaterfall(asIterable(chunks), inspectors, scope)) {
    // Drain.
  }
  return performance.now() - started
}

/**
 * Run the harness.
 * @param options - request count, chunk count, and slow flag.
 * @returns the result.
 */
export async function runGatewayBench(options: GatewayBenchOptions = {}): Promise<GatewayBenchResult> {
  const requests = options.requests ?? 60
  const chunks = options.chunks ?? 200
  const slow = options.slow ?? false
  const stream = chunkStream(chunks)

  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx)
  await runtime.ready()
  const inspector: ChunkInspector = {
    name: 'bench',
    inspect(chunk) {
      if (slow) {
        const until = performance.now() + 0.4
        while (performance.now() < until) {
          // Deliberate stall.
        }
      }
      void chunk
      return { action: 'pass' }
    },
  }

  // Baseline: consume the chunks without any gateway machinery.
  const baselineSamples: number[] = []
  for (let iteration = 0; iteration < requests; iteration++) {
    const started = performance.now()
    for (const _chunk of stream) {
      // Drain.
    }
    baselineSamples.push(performance.now() - started)
  }
  const baseline = baselineSamples.reduce((total, value) => total + value, 0) / baselineSamples.length

  // Gateway: scope + opening phases + waterfall + closing phases + disposal.
  const gatewaySamples: number[] = []
  for (let iteration = 0; iteration < requests; iteration++) {
    const handle = await createRequestScope(ctx, { requestId: `bench-${iteration}`, tenant: 'bench' })
    const request: GatewayRequest = {
      requestId: `bench-${iteration}`,
      model: 'bench-model',
      messages: [],
      stream: true,
      metadata: new Map(),
    }
    const started = performance.now()
    await runtime.run(handle.scope, request, OPENING_PHASES)
    for await (const _chunk of runChunkWaterfall(asIterable(stream), [], handle.scope)) {
      // Drain.
    }
    await runtime.run(handle.scope, request, CLOSING_PHASES)
    await handle.dispose()
    gatewaySamples.push(performance.now() - started)
  }
  const added = gatewaySamples.map(value => Math.max(0, value - baseline))

  // Chunk overhead: one inspector vs none, over the same stream.
  const noInspector: number[] = []
  const oneInspector: number[] = []
  const overheadHandle = await createRequestScope(ctx, { requestId: 'bench-overhead', tenant: 'bench' })
  for (let iteration = 0; iteration < Math.max(10, Math.floor(requests / 4)); iteration++) {
    noInspector.push((await timeWaterfall(stream, [], overheadHandle.scope)) / stream.length)
    oneInspector.push((await timeWaterfall(stream, [inspector], overheadHandle.scope)) / stream.length)
  }
  await overheadHandle.dispose()

  const overhead = oneInspector.map((value, index) => Math.max(0, value - (noInspector[index] ?? 0)))
  const result: GatewayBenchResult = {
    requests,
    chunks: stream.length,
    addedP50Ms: percentile(added, 0.5),
    addedP99Ms: percentile(added, 0.99),
    chunkOverheadP50Ms: percentile(overhead, 0.5),
    chunkOverheadP99Ms: percentile(overhead, 0.99),
    peakRssBytes: process.memoryUsage().rss,
    slow,
  }
  await ctx.fiber.dispose()
  return result
}

/**
 * Compare a result with the budget.
 * @param result - the result.
 * @param budget - the budget.
 * @returns the failures, empty when within budget.
 */
export function checkGatewayBudget(result: GatewayBenchResult, budget: GatewayBudget): string[] {
  const failures: string[] = []
  if (result.addedP50Ms > budget.addedP50Ms) failures.push(`added p50 ${result.addedP50Ms.toFixed(3)} ms > ${budget.addedP50Ms} ms`)
  if (result.addedP99Ms > budget.addedP99Ms) failures.push(`added p99 ${result.addedP99Ms.toFixed(3)} ms > ${budget.addedP99Ms} ms`)
  if (result.chunkOverheadP50Ms > budget.chunkOverheadP50Ms) failures.push(`chunk overhead p50 ${result.chunkOverheadP50Ms.toFixed(4)} ms > ${budget.chunkOverheadP50Ms} ms`)
  if (result.chunkOverheadP99Ms > budget.chunkOverheadP99Ms) failures.push(`chunk overhead p99 ${result.chunkOverheadP99Ms.toFixed(4)} ms > ${budget.chunkOverheadP99Ms} ms`)
  if (result.peakRssBytes > budget.peakRssMb * 1024 * 1024) failures.push(`peak RSS ${(result.peakRssBytes / 1024 / 1024).toFixed(1)} MiB > ${budget.peakRssMb} MiB`)
  return failures
}

/** Render the markdown report. */
export function renderGatewayReport(result: GatewayBenchResult, budget: GatewayBudget, failures: readonly string[]): string {
  return [
    '# Gateway overhead benchmark',
    '',
    'Generated by `pnpm run bench:gateway`.',
    'Measured in-process so socket timing does not hide the pipeline cost.',
    '',
    '**The Peak RSS row is this benchmark harness\'s own process, not a `serve`',
    'gateway.** A real serve process is measured separately in',
    '[`serve-process-memory.md`](serve-process-memory.md): the in-process figure',
    'is not a process envelope and must not be compared with a container limit.',
    'Earlier snapshots of this row (~85 MiB) are the same in-process measurement.',
    '',
    '| Metric | Value | Budget |',
    '|---|---|---|',
    `| Requests | ${result.requests} | — |`,
    `| Chunks per request | ${result.chunks} | — |`,
    `| Added p50 | ${result.addedP50Ms.toFixed(3)} ms | ≤ ${budget.addedP50Ms} ms |`,
    `| Added p99 | ${result.addedP99Ms.toFixed(3)} ms | ≤ ${budget.addedP99Ms} ms |`,
    `| Chunk overhead p50 | ${result.chunkOverheadP50Ms.toFixed(4)} ms | ≤ ${budget.chunkOverheadP50Ms} ms |`,
    `| Chunk overhead p99 | ${result.chunkOverheadP99Ms.toFixed(4)} ms | ≤ ${budget.chunkOverheadP99Ms} ms |`,
    `| Peak RSS (in-process harness, ${result.requests} requests) | ${(result.peakRssBytes / 1024 / 1024).toFixed(1)} MiB | ≤ ${budget.peakRssMb} MiB |`,
    '',
    failures.length === 0
      ? '**Within budget.**'
      : `**Budget regression:**\n\n${failures.map(failure => `- ${failure}`).join('\n')}`,
    '',
  ].join('\n')
}

/** The CLI. */
async function main(argv: readonly string[]): Promise<void> {
  const slow = argv.includes('--slow')
  const write = argv.includes('--write')
  const budget = JSON.parse(readFileSync(join(root, 'config/gates/gateway-budget.json'), 'utf8')) as GatewayBudget
  const result = await runGatewayBench({ slow })
  const failures = checkGatewayBudget(result, budget)
  const report = renderGatewayReport(result, budget, failures)
  console.log(report)
  if (write && !slow) {
    const path = join(root, 'data/benchmarks/gateway-overhead.md')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, report)
    console.log(`wrote ${path}`)
  }
  if (slow) {
    console.log(failures.length > 0 ? 'slow scenario correctly exceeded the budget' : 'the gate did not catch the regression')
    process.exit(failures.length > 0 ? 0 : 1)
  }
  process.exit(failures.length === 0 ? 0 : 1)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main(process.argv.slice(2))
}
