// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { GatewayMetrics, MetricRegistry } from '@aifudogs/gateway-http'

/**
 * The emitted names and design §12.2 are one decision.
 *
 * A dashboard written from the design used to read `gateway_cost_usd` from a
 * process that never emitted it, and `gateway_plugin_failures_total` never
 * appeared in the design. This gate fails when the two drift again: every
 * family the gateway declares must be in the §12.2 table, every table row must
 * have a producer, and no source may still carry a stale name.
 */

const root = fileURLToPath(new URL('../..', import.meta.url))

/** The families a gateway declares, observed or not. */
function declared(): readonly string[] {
  const registry = new MetricRegistry()
  new GatewayMetrics(registry)
  return registry.names()
}

/** The metric names §12.2's table declares. */
function documented(): readonly string[] {
  const text = readFileSync(join(root, 'docs/enterprise-llm-gateway-design.md'), 'utf8')
  const section = text.slice(text.indexOf('### 12.2 Metrics'), text.indexOf('### 12.3 Alerts'))
  // The table's first cell is the metric name. It is not always `gateway_*`:
  // `upstream_latency_ms` is a first-class histogram whose name deliberately
  // reads as upstream time, so anchoring on the prefix would hide it from this
  // gate (the drift it exists to catch).
  return [...section.matchAll(/^\| `([a-z0-9_]+)/gm)].map(match => match[1]!)
}

/** Every `.ts` file under a directory, recursively. */
function* walk(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules' || entry === 'lib') continue
    const full = join(directory, entry)
    if (statSync(full).isDirectory()) yield* walk(full)
    else if (entry.endsWith('.ts')) yield full
  }
}

describe('the emitted metric names are the design names', () => {
  it('declares every §12.2 family, and only §12.2 families', () => {
    const emitted = new Set(declared())
    const design = new Set(documented())
    expect([...emitted].filter(name => !design.has(name))).toEqual([])
    expect([...design].filter(name => !emitted.has(name))).toEqual([])
  })

  it('documents the two families that are deliberately absent', () => {
    const text = readFileSync(join(root, 'docs/enterprise-llm-gateway-design.md'), 'utf8')
    const section = text.slice(text.indexOf('### 12.2 Metrics'), text.indexOf('### 12.3 Alerts'))
    expect(section).toContain('gateway_fallback_total')
    expect(section).toContain('gateway_kv_prefix_hit_ratio')
    expect(section).toContain('Declared, not emitted')
  })

  it('leaves no stale name in a producer', () => {
    const retired = [
      'gateway_requests_total',
      'gateway_errors_total',
      'gateway_usage_records_total',
      'gateway_plugin_failures_total',
      'gateway_plugin_failure_mode_allowed_total',
    ]
    const offenders: string[] = []
    for (const packageDir of readdirSync(join(root, 'packages'))) {
      const src = join(root, 'packages', packageDir, 'src')
      try {
        for (const file of walk(src)) {
          const text = readFileSync(file, 'utf8')
          for (const name of retired) {
            if (text.includes(name)) offenders.push(`${file.slice(root.length)}: ${name}`)
          }
        }
      } catch {
        // A package without `src` (the prototype) has nothing to scan.
      }
    }
    for (const file of walk(join(root, 'scripts'))) {
      const text = readFileSync(file, 'utf8')
      for (const name of retired) {
        if (text.includes(name)) offenders.push(`${file.slice(root.length)}: ${name}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('gives the committed dashboard every emitted family', () => {
    const dashboard = readFileSync(join(root, 'deploy/observability/grafana-dashboard.json'), 'utf8')
    const missing = declared().filter(name => !dashboard.includes(name))
    expect(missing).toEqual([])
  })
})
