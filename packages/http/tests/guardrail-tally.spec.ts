// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { GatewayMetrics } from '../src/observability.ts'
import type { GuardrailDecision } from '../src/observability.ts'

/**
 * The guardrail tally is a typed read, not a second parse of the exposition.
 *
 * `decided()` writes the same observation twice: into the registry, which is
 * what `/metrics` renders, and into the in-memory tally the console panel
 * reads. This suite drives one set of decisions through that method and proves
 * the two agree — by total, by action, by surface and by rule — so a renamed
 * label or a forgotten branch fails here rather than silently moving counts
 * into `unknown`.
 */

/** The observations the tally and the exposition must both account for. */
const observations: readonly GuardrailDecision[] = [
  // A clean egress scan is still a decision, and it is attributed to `layer-1`.
  { rule: 'layer-1', action: 'allow', surface: 'egressGuard', durationMs: 0.4 },
  { rule: 'pii.email', action: 'allow', surface: 'egressGuard', durationMs: 0.3 },
  { rule: 'pii.email', action: 'block', surface: 'egressGuard', durationMs: 0.5 },
  { rule: 'secret.aws-access-key', action: 'revise', surface: 'streamChunk', durationMs: 0.2 },
  { rule: 'pii.email', action: 'degraded', surface: 'streamChunk', durationMs: 0.1 },
]

/** One rendered series: its labels and its value. */
interface RenderedSeries {
  readonly labels: Readonly<Record<string, string>>
  readonly value: number
}

/**
 * Read one counter family out of the text exposition.
 * @param text - the `/metrics` body.
 * @param family - the family name to keep.
 * @returns every series of that family, as the text states it.
 */
function renderedSeries(text: string, family: string): readonly RenderedSeries[] {
  const out: RenderedSeries[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${family}{`)) continue
    const match = new RegExp(`^${family}\\{([^}]*)\\} (\\d+)$`).exec(line)
    if (match === null) continue
    const labels: Record<string, string> = {}
    for (const pair of match[1]!.split(',')) {
      const [name, quoted] = pair.split('=')
      labels[name!] = quoted!.slice(1, -1)
    }
    out.push({ labels, value: Number(match[2]) })
  }
  return out
}

/** Sum every series in a family. */
function sumOf(series: readonly RenderedSeries[]): number {
  let total = 0
  for (const entry of series) total += entry.value
  return total
}

/** Sum a series family, keeping only entries whose label has the given value. */
function sumWhere(series: readonly RenderedSeries[], label: string, value: string): number {
  let total = 0
  for (const entry of series) {
    if (entry.labels[label] === value) total += entry.value
  }
  return total
}

/** Sum a series family keyed by one label. */
function byLabel(series: readonly RenderedSeries[], label: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const entry of series) {
    const key = entry.labels[label] ?? 'unknown'
    out[key] = (out[key] ?? 0) + entry.value
  }
  return out
}

describe('the guardrail tally', () => {
  it('is undefined before the first decision', () => {
    expect(new GatewayMetrics().guardrailSnapshot()).toBeUndefined()
  })

  it('counts every decision, including the clean layer-1 allow', () => {
    const metrics = new GatewayMetrics()
    for (const observation of observations) metrics.decided(observation)

    expect(metrics.guardrailSnapshot()).toEqual({
      decided: 5,
      blocked: 1,
      revised: 1,
      degraded: 1,
      bySurface: { egressGuard: 3, streamChunk: 2 },
      byRule: { 'layer-1': 1, 'pii.email': 3, 'secret.aws-access-key': 1 },
    })
  })

  it('agrees with the series /metrics renders, decision for decision', () => {
    const metrics = new GatewayMetrics()
    for (const observation of observations) metrics.decided(observation)
    const snapshot = metrics.guardrailSnapshot()
    expect(snapshot).toBeDefined()

    const text = metrics.render()
    const decisions = renderedSeries(text, 'gateway_guardrail_total')
    const degraded = renderedSeries(text, 'gateway_guardrail_degraded_total')

    // One series per {rule, action, surface}; the sums below are what the
    // tally claims, so the label names have to match for this to hold.
    expect(decisions).toHaveLength(5)
    expect(sumOf(decisions)).toBe(snapshot!.decided)
    expect(sumWhere(decisions, 'action', 'block')).toBe(snapshot!.blocked)
    expect(sumWhere(decisions, 'action', 'revise')).toBe(snapshot!.revised)
    expect(byLabel(decisions, 'surface')).toEqual(snapshot!.bySurface)
    expect(byLabel(decisions, 'rule')).toEqual(snapshot!.byRule)
    expect(sumOf(degraded)).toBe(snapshot!.degraded)
  })
})
