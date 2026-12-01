// SPDX-License-Identifier: Apache-2.0
/**
 * The Cordis service-resolution benchmark.
 *
 * The phase layer's hot path reads services off the request context. Cordis
 * resolves `ctx.<name>` through a `Proxy` trap (`ReflectService.handler`),
 * and `ctx.reflect.get(name)` exists as a non-Proxy fast path. The design's
 * p50 budget is < 5 ms of *added* latency per request; this benchmark records
 * the p50 cost of a synthetic request that reads ~15 services, on both paths,
 * so the choice is measured rather than assumed.
 *
 * Usage: `node scripts/bench-cordis-resolution.ts` — writes a report to
 * `data/benchmarks/cordis-service-resolution.md` (gitignored run output).
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@aifudogs/cordis'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The ~15 services a synthetic request reads. */
const SERVICES = [
  'logger', 'reflect', 'events', 'registry', 'fiber',
  'budget', 'routing', 'cache', 'guardrail', 'audit',
  'usage', 'policy', 'telemetry', 'credentials', 'metrics',
] as const

/** Median of a sorted sample. */
function p50(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
}

/** Measure one read path across N requests of 15 service reads. */
function measure(read: (ctx: Context) => void, requests: number): { p50Ms: number; meanMs: number } {
  const ctx = new Context()
  for (const service of SERVICES) ctx.provide(service, { name: service })
  const samples: number[] = []
  for (let index = 0; index < requests; index++) {
    const started = performance.now()
    for (let round = 0; round < 100; round++) read(ctx)
    samples.push((performance.now() - started) / 100)
  }
  return { p50Ms: p50(samples), meanMs: samples.reduce((sum, value) => sum + value, 0) / samples.length }
}

const requests = 20_000

const proxy = measure((ctx) => {
  for (const service of SERVICES) void (ctx as Record<string, unknown>)[service]
}, requests)

const reflect = measure((ctx) => {
  for (const service of SERVICES) ctx.reflect.get(service)
}, requests)

const proxyPerRequest = proxy.p50Ms
const reflectPerRequest = reflect.p50Ms

const report = `# Cordis Service-Resolution Cost

Measured on \`${new Date().toISOString()}\`, \`${requests}\` requests, ~15 service
reads each, on both resolution paths.

| Path | p50 / request (ms) | mean / request (ms) |
|---|---|---|
| \`ctx.<service>\` (Proxy) | ${proxyPerRequest.toFixed(4)} | ${proxy.meanMs.toFixed(4)} |
| \`ctx.reflect.get(name)\` (fast path) | ${reflectPerRequest.toFixed(4)} | ${reflect.meanMs.toFixed(4)} |

**Reading:** the gateway's phase layer resolves services off the request
context. The design's p50 budget is < 5 ms of *added* latency per request
. The measurement above is the raw resolution cost; decide with it,
not against an assumption.

\`\`\`
node scripts/bench-cordis-resolution.ts
\`\`\`
`

mkdirSync(join(root, 'data/benchmarks'), { recursive: true })
const reportPath = join(root, 'data/benchmarks/cordis-service-resolution.md')
writeFileSync(reportPath, report)

console.log(`proxy p50: ${proxyPerRequest.toFixed(4)} ms  ·  reflect p50: ${reflectPerRequest.toFixed(4)} ms`)
console.log('report written to data/benchmarks/cordis-service-resolution.md')
