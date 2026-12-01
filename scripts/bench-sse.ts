// SPDX-License-Identifier: Apache-2.0
/**
 * The SSE benchmark harness.
 *
 * The scanner is on the hot path of every streamed response, so its per-chunk
 * cost is a budgeted number rather than a vibe. The harness replays the
 * recorded corpus through the pure-JS scanner (deterministic across CI hosts)
 * and reports per-chunk p50/p99, throughput, and peak RSS.
 *
 * `--slow` injects a deliberate per-chunk stall. The CI gate uses it to prove
 * it can catch a regression instead of merely printing a number.
 */

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SSEByteScanner } from '@aifudogs/gateway-provider'

const root = fileURLToPath(new URL('..', import.meta.url))
const corpusDirectory = join(root, 'packages/provider/tests/fixtures/corpus')

/** The harness options. */
export interface BenchOptions {
  /** The chunk size fed to the scanner; defaults to 7 (splits frames and lines). */
  readonly chunkSize?: number
  /** Repetitions over the whole corpus; defaults to 5. */
  readonly iterations?: number
  /** Inject a deliberate per-chunk stall, to prove the gate catches regressions. */
  readonly slow?: boolean
}

/** One benchmark result. */
export interface BenchResult {
  /** The corpus files replayed. */
  readonly fixtures: number
  /** The bytes replayed per iteration. */
  readonly bytes: number
  /** The chunks pushed per iteration. */
  readonly chunks: number
  /** The events produced per iteration. */
  readonly events: number
  /** Per-chunk p50 in milliseconds. */
  readonly p50MsPerChunk: number
  /** Per-chunk p99 in milliseconds. */
  readonly p99MsPerChunk: number
  /** Throughput in bytes per second. */
  readonly bytesPerSecond: number
  /** Peak resident set size after the run, in bytes. */
  readonly peakRssBytes: number
  /** Whether the deliberate stall was active. */
  readonly slow: boolean
}

/** The corpus, loaded once. */
function loadCorpus(): Uint8Array[] {
  return readdirSync(corpusDirectory)
    .filter(name => name.endsWith('.sse'))
    .sort()
    .map(name => new Uint8Array(readFileSync(join(corpusDirectory, name))))
}

/** A cheap busy wait, used only by the slow scenario. */
function burn(): void {
  const until = performance.now() + 0.05
  while (performance.now() < until) {
    // Deliberate stall.
  }
}

/**
 * Run the harness.
 * @param options - the chunk size, iterations, and slow flag.
 * @returns the result.
 */
export function runBench(options: BenchOptions = {}): BenchResult {
  const chunkSize = options.chunkSize ?? 7
  const iterations = options.iterations ?? 5
  const slow = options.slow ?? false
  const corpus = loadCorpus()

  const timings: number[] = []
  let bytes = 0
  let chunks = 0
  let events = 0
  const start = performance.now()

  for (let iteration = 0; iteration < iterations; iteration++) {
    const scanner = new SSEByteScanner({ native: false })
    for (const fixture of corpus) {
      bytes += fixture.length
      for (let offset = 0; offset < fixture.length; offset += chunkSize) {
        const chunk = fixture.slice(offset, offset + chunkSize)
        const begun = performance.now()
        events += scanner.push(chunk).length
        timings.push(performance.now() - begun)
        chunks++
        if (slow) burn()
      }
      events += scanner.end().length
    }
  }

  const elapsedSeconds = (performance.now() - start) / 1_000
  timings.sort((left, right) => left - right)
  const percentile = (value: number): number => timings[Math.min(timings.length - 1, Math.floor(timings.length * value))] ?? 0

  return {
    fixtures: corpus.length,
    bytes,
    chunks,
    events,
    p50MsPerChunk: percentile(0.5),
    p99MsPerChunk: percentile(0.99),
    bytesPerSecond: bytes / elapsedSeconds,
    peakRssBytes: process.memoryUsage().rss,
    slow,
  }
}

/** The budget the CI gate enforces. */
export interface SseBudget {
  /** The maximum acceptable p99 per-chunk cost. */
  readonly maxP99MsPerChunk: number
  /** The minimum acceptable throughput. */
  readonly minBytesPerSecond: number
}

/**
 * Compare a result with the budget.
 * @param result - the benchmark result.
 * @param budget - the budget.
 * @returns the failures, empty when within budget.
 */
export function checkBudget(result: BenchResult, budget: SseBudget): string[] {
  const failures: string[] = []
  if (result.p99MsPerChunk > budget.maxP99MsPerChunk) {
    failures.push(`p99 per chunk ${result.p99MsPerChunk.toFixed(4)} ms exceeds ${budget.maxP99MsPerChunk} ms`)
  }
  if (result.bytesPerSecond < budget.minBytesPerSecond) {
    failures.push(`throughput ${Math.round(result.bytesPerSecond)} B/s is below ${budget.minBytesPerSecond} B/s`)
  }
  return failures
}

/** Render the markdown report. */
export function renderReport(result: BenchResult, budget: SseBudget, failures: readonly string[]): string {
  return [
    '# SSE scanner benchmark',
    '',
    'Generated by `pnpm run bench:sse`. The scanner under',
    'test is the pure-JS path; the native binding is measured by the equivalence',
    'suite for correctness, not here for portability.',
    '',
    '| Metric | Value | Budget |',
    '|---|---|---|',
    `| Corpus fixtures | ${result.fixtures} | — |`,
    `| Chunks replayed | ${result.chunks} | — |`,
    `| Bytes replayed | ${result.bytes} | — |`,
    `| Events produced | ${result.events} | — |`,
    `| p50 per chunk | ${result.p50MsPerChunk.toFixed(5)} ms | — |`,
    `| p99 per chunk | ${result.p99MsPerChunk.toFixed(5)} ms | ≤ ${budget.maxP99MsPerChunk} ms |`,
    `| Throughput | ${Math.round(result.bytesPerSecond).toLocaleString('en-US')} B/s | ≥ ${budget.minBytesPerSecond.toLocaleString('en-US')} B/s |`,
    `| Peak RSS | ${(result.peakRssBytes / 1024 / 1024).toFixed(1)} MiB | — |`,
    '',
    failures.length === 0
      ? '**Within budget.**'
      : `**Budget regression:**\n\n${failures.map(failure => `- ${failure}`).join('\n')}`,
    '',
  ].join('\n')
}

/** The CLI. */
function main(argv: readonly string[]): void {
  const slow = argv.includes('--slow')
  const write = argv.includes('--write')
  const budgetPath = join(root, 'config/gates/sse-budget.json')
  const budget = JSON.parse(readFileSync(budgetPath, 'utf8')) as SseBudget
  const result = runBench({ slow })
  const failures = checkBudget(result, budget)
  const report = renderReport(result, budget, failures)

  console.log(report)
  if (write && !slow) {
    const reportPath = join(root, 'data/benchmarks/sse-scanner.md')
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(reportPath, report)
    console.log(`wrote ${reportPath}`)
  }
  if (slow) {
    // The slow run's job is to fail the budget; exiting 0 means the gate saw it.
    console.log(failures.length > 0 ? 'slow scenario correctly exceeded the budget' : 'the gate did not catch the regression')
    process.exit(failures.length > 0 ? 0 : 1)
  }
  process.exit(failures.length === 0 ? 0 : 1)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2))
}
