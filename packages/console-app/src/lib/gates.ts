/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The request-path gate line's view model (D-C10-8).
 *
 * One node asks "how many reached this gate, how many did it stop, and is the
 * gate itself healthy?". The rate and the verdict come from the snapshot's
 * rolling window; the lifetime totals stay as context. A gate with no series,
 * or a window too small to mean anything, is named — never coloured.
 */

import type { DataPlaneTelemetry, GateLineConfig, PhaseTelemetry, PhaseWindow } from './api.ts'
import { ALWAYS_HEALTHY_PHASES, TOTAL_PHASES } from './manifest.ts'
import type { Phase } from './manifest.ts'
import { translate } from './translate.ts'

/**
 * What the icon means. `value` is a KPI that is not pass/fail (cache/savings);
 * `disabled` is a present config block that registers no producer.
 */
export type GateHealth = 'healthy' | 'watch' | 'critical' | 'value' | 'insufficient' | 'unreported' | 'absent' | 'disabled'

/**
 * `request` runs the guardrail classifier: it writes the data class `authorize`
 * reads and never refuses a caller — a block happens at `egressGuard`. Only a
 * broken classifier faults there, and that fault is visible in the refused
 * count and `gateway_plugin_error_total`. Colouring it by a fault rate would
 * put a health verdict on a step that has no refusal decision, so it is green
 * whenever it has been observed. The set itself now comes from the phase-policy
 * table in `manifest.ts`.
 */

/** One tally bubble under a node. The glyph is the non-colour cue (WCAG 1.4.1). */
export interface GateTally {
  /** Semantic colour family. */
  readonly kind: 'total' | 'done' | 'hit' | 'block' | 'error' | 'warn'
  /** Letter or glyph carried inside the bubble. */
  readonly glyph: string
  /** The count, formatted for display by the renderer. */
  readonly value: number
  /** Spelled-out accessible name, including any split the merged bubble hides. */
  readonly label: string
}

/** Rows of tallies; one row is one line under the phase name. */
export type GateTallies = readonly (readonly GateTally[])[]

/** Everything one node renders. */
export interface GateView {
  /** The phase name. */
  readonly phase: string
  /** The verdict the icon carries. */
  readonly health: GateHealth
  /** The primary number, in percent, or `null` when it was not observed. */
  readonly rate: number | null
  /** Lifetime requests that reached the gate; `null` when not reported. */
  readonly entered: number | null
  /** Lifetime requests the gate refused; `null` when not reported. */
  readonly refused: number | null
  /** The short verdict word for the title and the accessible name. */
  readonly status: string
  /** What the rate means: a pass rate, a fault/refusal verdict basis, a hit rate, or tokens saved. */
  readonly kind: 'pass' | 'hit' | 'count' | 'saved'
  /** The bubble rows; empty when the node has no series to show. */
  readonly tallies: GateTallies
}

const tally = (kind: GateTally['kind'], glyph: string, value: number, label: string): GateTally =>
  ({ kind, glyph, value, label })

/** Compact count for a bubble: 3.2k, never a fabricated decimal on a small n. */
export function formatTally(value: number): string {
  return value >= 1_000
    ? `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`
    : String(value)
}

/** Generic phase: total alone on its row, then processed and the merged failures. */
function phaseTallies(phase: Phase, entered: number, refused: number, faults: number): GateTallies {
  const rows: GateTally[][] = []
  if (TOTAL_PHASES.has(phase)) {
    rows.push([tally('total', 'Σ', entered, translate('console.lib.gates.nTotalRequests', { n: entered }))])
  }
  const processed = Math.max(0, entered - refused - faults)
  const stats = [tally('done', '✓', processed, translate('console.lib.gates.nProcessed', { n: processed }))]
  // One red bubble: a refusal and a contained fault are both "did not pass".
  // The accessible name keeps the split for anyone who needs it.
  const failures = refused + faults
  if (failures > 0) stats.push(tally('block', '✕', failures, translate('console.lib.gates.nBlockedAndMErrors', { n: refused, m: faults })))
  rows.push(stats)
  return rows
}

/** compress: applied, skipped and degraded share one line; no total here. */
function compressionTallies(compression: DataPlaneTelemetry['compression'] | undefined): GateTallies {
  if (compression === undefined) return []
  const stats = [tally('done', '✓', compression.applied, translate('console.lib.gates.nCompressed', { n: compression.applied }))]
  if (compression.skipped > 0) {
    stats.push(tally('warn', '⚠', compression.skipped, translate('console.lib.gates.nSkippedCompression', { n: compression.skipped })))
  }
  if (compression.degraded > 0) {
    stats.push(tally('error', '!', compression.degraded, translate('console.lib.gates.nDegradedCompression', { n: compression.degraded })))
  }
  return [stats]
}

/**
 * One request can touch both cache layers: L0 is the provider prompt cache,
 * L1 the gateway response cache. Count the layer that observed the request
 * (L0 when present, otherwise L1) — summing both double-counts every caller.
 */
export function cacheRequestCount(cache: DataPlaneTelemetry['cache'] | undefined): number {
  const l0 = (cache?.hits ?? 0) + (cache?.misses ?? 0)
  const l1 = (cache?.l1?.hits ?? 0) + (cache?.l1?.misses ?? 0)
  return l0 > 0 ? l0 : l1
}

/**
 * cacheLookup: the lookups that fed the hit rate, then one row per cache layer.
 * The `✓` count is hits + misses across every reported layer — the same
 * denominator the rate on this node uses — so the two numbers cannot disagree.
 * L1 is absent until the data plane reports it.
 */
function cacheTallies(cache: DataPlaneTelemetry['cache'] | undefined): GateTallies {
  if (cache === undefined) return []
  const l0Hits = cache.hits ?? 0
  const l0Misses = cache.misses ?? 0
  const l1 = cache.l1
  const l1Hits = l1?.hits ?? 0
  const l1Misses = l1?.misses ?? 0
  const requests = cacheRequestCount(cache)
  // Zero requests is "no observation", not a measured zero-hit cache. Draw no
  // green `L0: 0` bubble; the node's meta line shows the honest `—` instead.
  if (requests === 0) return []
  const rows: GateTally[][] = []
  rows.push([tally('done', '✓', requests, translate('console.lib.gates.nCacheLookupsProcessed', { n: requests }))])
  rows.push([tally('hit', 'L0:', l0Hits, translate('console.lib.gates.nL0CacheHits', { n: l0Hits }))])
  if (l1 !== undefined) rows.push([tally('hit', 'L1:', l1Hits, translate('console.lib.gates.nL1CacheHits', { n: l1Hits }))])
  return rows
}

/**
 * Read the gate knobs from the settings the control plane resolved.
 *
 * The SPA owns no numbers: `config.ts` resolves them from the
 * deployment, forwards them in `DeploymentSettings`, and this client only
 * carries them to the view. Until that answer arrives — or if an older control
 * plane sends an incomplete block — the result is `null`, which the Overview
 * renders as a named `not_configured` state instead of inventing a threshold.
 */
export function gateConfigOf(settings: { readonly console?: { readonly gates?: unknown } } | undefined): GateLineConfig | null {
  const gates: unknown = settings?.console?.gates
  if (gates === null || typeof gates !== 'object') return null
  const candidate = gates as Partial<GateLineConfig>
  const thresholds: unknown = candidate.thresholds
  if (thresholds === null || typeof thresholds !== 'object') return null
  const band = thresholds as Partial<GateLineConfig['thresholds']>
  if (typeof candidate.windowSeconds !== 'number' || !Number.isFinite(candidate.windowSeconds)
    || (candidate.basis !== 'fault' && candidate.basis !== 'refusal')
    || typeof band.healthyMax !== 'number' || !Number.isFinite(band.healthyMax)
    || typeof band.watchMax !== 'number' || !Number.isFinite(band.watchMax)
    || typeof candidate.minSamples !== 'number' || !Number.isFinite(candidate.minSamples)) return null
  return {
    windowSeconds: candidate.windowSeconds,
    basis: candidate.basis,
    thresholds: { healthyMax: band.healthyMax, watchMax: band.watchMax },
    minSamples: candidate.minSamples,
  }
}

/** Format a percentage: two decimals, no trailing zeros, never a bare `100.00`. */
export function formatRate(value: number): string {
  const fixed = value.toFixed(2)
  return `${fixed.replace(/\.?0+$/, '')}%`
}

/** The band a rate falls in, as the icon names it. */
export function bandOf(ratePercent: number, config: GateLineConfig): GateHealth {
  if (ratePercent > config.thresholds.watchMax) return 'critical'
  if (ratePercent > config.thresholds.healthyMax) return 'watch'
  return 'healthy'
}

/**
 * Provision, not telemetry health, decides whether a phase is on the path.
 * Mirrors the mockup's `producer === 'absent' && !provided` rule; callers fold
 * every proof of provision (inspector, counter series, config block) into the
 * producer before asking.
 */
export function isUnwired(producer: 'present' | 'disabled' | 'absent'): boolean {
  return producer === 'absent'
}

/** The phase's telemetry in the new object shape, or `undefined` for a legacy number. */
function phaseOf(
  telemetry: DataPlaneTelemetry,
  phase: Phase,
): PhaseTelemetry | undefined {
  const value = telemetry.phases[phase]
  return typeof value === 'object' && value !== null ? value : undefined
}

/**
 * Build one node's view.
 * @param input - the phase, whether a plugin produces it, the snapshot and the config.
 * @returns the view the node renders.
 */
export function gateView(input: {
  readonly phase: Phase
  readonly producer: 'present' | 'disabled' | 'absent'
  readonly telemetry: DataPlaneTelemetry | null | undefined
  readonly config: GateLineConfig
  /** A window published for the selected period; overrides the default one. */
  readonly window?: PhaseWindow
  /**
   * Whether `phases[*].window` may stand in for a missing period window.
   * Callers with a `windows` map set this to false: an empty 1m map means no
   * observation, not "reuse the 5m default". Older snapshots leave it true.
   */
  readonly allowDefaultWindow?: boolean
  /**
   * Whether the selected window has enough observations to judge any phase.
   * A savings/hit-rate KPI reads lifetime counters, so without this the two
   * value nodes stay green on a window where every other node is grey.
   */
  readonly windowSampled?: boolean
  /** The selected period's cache/compression counters, when the data plane publishes them. */
  readonly windowCache?: DataPlaneTelemetry['cache']
  readonly windowCompression?: DataPlaneTelemetry['compression']
}): GateView {
  const { phase, config } = input

  // The provider prompt cache is a cost KPI, not a gate: show the hit rate and
  // never colour it as a failure (a low hit rate is a spending signal).
  if (phase === 'cacheLookup') {
    const cache = input.windowCache ?? input.telemetry?.cache
    if (input.windowSampled === false) {
      // The window has no judged phase: withholding the rate also withholds
      // the bubbles, so no green label is read as a fresh measurement.
      return { phase, health: 'unreported', rate: null, entered: null, refused: null, status: translate('console.lib.gates.notReported'), kind: 'hit', tallies: [] }
    }
    const l0 = (cache?.hits ?? 0) + (cache?.misses ?? 0)
    const l1 = (cache?.l1?.hits ?? 0) + (cache?.l1?.misses ?? 0)
    const requests = cacheRequestCount(cache)
    // The ratio belongs to the layer that actually answered. L0 (the provider
    // prompt cache) takes precedence when it reported; when only L1 ran, read
    // L1's own ratio. Both ratios are derived by the producer — this
    // line only selects one, never re-derives it, and a null ratio is "no
    // observation", never a measured 0%.
    const observed = l0 > 0 ? cache : (l1 > 0 ? cache?.l1 : undefined)
    const hitRatio = observed?.hitRatio ?? null
    if (cache === undefined || requests === 0 || hitRatio == null) {
      return { phase, health: 'unreported', rate: null, entered: null, refused: null, status: translate('console.lib.gates.notReported'), kind: 'hit', tallies: cacheTallies(cache) }
    }
    return {
      phase,
      health: requests < config.minSamples ? 'insufficient' : 'value',
      rate: hitRatio * 100,
      entered: requests,
      refused: null,
      status: requests < config.minSamples ? translate('console.lib.gates.tooFewLookupsToJudge') : translate('console.lib.gates.hitRate'),
      kind: 'hit',
      tallies: cacheTallies(cache),
    }
  }

  // The compressor is a savings KPI, not a pass/fail gate — it has no refusal
  // decision. Resolve its catalog-derived producer state before the generic
  // absence check, so a disabled config block is not mistaken for "not present"
  // and an active one draws its token-saving ratio.
  if (phase === 'compress') {
    if (input.producer === 'absent') {
      return { phase, health: 'absent', rate: null, entered: null, refused: null, status: translate('console.lib.gates.notConfigured'), kind: 'saved', tallies: [] }
    }
    if (input.producer === 'disabled') {
      return { phase, health: 'disabled', rate: null, entered: null, refused: null, status: translate('console.lib.gates.disabledByConfig'), kind: 'saved', tallies: [] }
    }
    const compression = input.windowCompression ?? input.telemetry?.compression
    if (input.windowSampled === false) {
      return {
        phase, health: 'unreported', rate: null, entered: null, refused: null,
        status: translate('console.lib.gates.notReported'), kind: 'saved', tallies: [],
      }
    }
    if (compression === undefined || compression.requests === 0) {
      return { phase, health: 'unreported', rate: null, entered: null, refused: null, status: translate('console.lib.gates.notReported'), kind: 'saved', tallies: [] }
    }
    const rate = compression.savedRatio === null ? null : compression.savedRatio * 100
    const entered = compression.requests
    if (compression.requests < config.minSamples) {
      return {
        phase,
        health: 'insufficient',
        rate,
        entered,
        refused: null,
        status: translate('console.lib.gates.tooFewRequestsToJudgeNN', { n: compression.requests }),
        kind: 'saved',
        tallies: compressionTallies(compression),
      }
    }
    return {
      phase,
      health: 'value',
      rate,
      entered,
      refused: null,
      status: translate('console.lib.gates.tokensSaved'),
      kind: 'saved',
      tallies: compressionTallies(compression),
    }
  }

  if (input.producer !== 'present') {
    return { phase, health: 'absent', rate: null, entered: null, refused: null, status: translate('console.lib.gates.notPresent'), kind: 'count', tallies: [] }
  }
  if (input.telemetry == null) {
    return { phase, health: 'unreported', rate: null, entered: null, refused: null, status: translate('console.lib.gates.notReported'), kind: 'pass', tallies: [] }
  }

  const legacy = input.telemetry.phases[phase]
  if (typeof legacy === 'number') {
    // A data plane older than D-C10-8 reports refusals only: a count, no rate.
    return {
      phase,
      health: 'unreported',
      rate: null,
      entered: null,
      refused: legacy,
      status: translate('console.lib.gates.refusalsOnly'),
      kind: 'count',
      tallies: [],
    }
  }

  const entry = phaseOf(input.telemetry, phase)
  const window = input.window ?? (input.allowDefaultWindow === false ? undefined : entry?.window)
  // A period window is a complete observation on its own. A control plane may
  // publish `windows` without a lifetime `phases` row (or a phase with no
  // lifetime series); requiring the lifetime entry would leave every node
  // hollow on 1h/1d/1w even when the window has thousands of requests.
  if (window === undefined || window.entered === 0) {
    // Only the selected window counts here. Borrowing the lifetime phase's
    // default-window numbers would draw tallies on a period with no data.
    const entered = input.window?.entered
    const refused = input.window?.refused
    const faults = input.window?.faults
    // A reported all-zero phase has no observation: a green `✓ 0` (or `Σ 0`)
    // reads like a measured count. Leave the node with its `—` rate and meta.
    const observed = (entered ?? 0) > 0 || (refused ?? 0) > 0 || (faults ?? 0) > 0
    return {
      phase,
      health: 'unreported',
      rate: null,
      entered: observed ? entered ?? 0 : null,
      refused: observed ? refused ?? 0 : null,
      status: translate('console.lib.gates.notReported'),
      kind: 'pass',
      tallies: observed ? phaseTallies(phase, entered ?? 0, refused ?? 0, faults ?? 0) : [],
    }
  }

  const passRate = (1 - window.refused / window.entered) * 100
  // A classification step has no refusal decision of its own: it is green even
  // below the sample guard, because there is no gate verdict to withhold.
  if (ALWAYS_HEALTHY_PHASES.has(phase)) {
    return {
      phase,
      health: 'healthy',
      rate: passRate,
      entered: window.entered,
      refused: window.refused,
      status: translate('console.lib.gates.classificationStep'),
      kind: 'pass',
      tallies: phaseTallies(phase, window.entered, window.refused, window.faults),
    }
  }
  const verdictRate = (config.basis === 'fault' ? window.faults : window.refused) / window.entered * 100
  if (window.entered < config.minSamples) {
    return {
      phase,
      health: 'insufficient',
      rate: passRate,
      entered: window.entered,
      refused: window.refused,
      status: translate('console.lib.gates.tooFewRequestsToJudgeNN', { n: window.entered }),
      kind: 'pass',
      tallies: phaseTallies(phase, window.entered, window.refused, window.faults),
    }
  }
  return {
    phase,
    health: bandOf(verdictRate, config),
    rate: passRate,
    entered: window.entered,
    refused: window.refused,
    status: config.basis === 'fault' ? translate('console.lib.gates.faultRateInBand') : translate('console.lib.gates.refusalRateInBand'),
    kind: 'pass',
    tallies: phaseTallies(phase, window.entered, window.refused, window.faults),
  }
}

/** The accessible name for one node. */
export function gateAria(view: GateView): string {
  if (view.health === 'disabled') return translate('console.lib.gates.phaseDisabledByConfig', { phase: view.phase })
  if (view.kind === 'saved') {
    if (view.health === 'absent') return translate('console.lib.gates.phaseNotConfigured', { phase: view.phase })
    if (view.health === 'unreported' || view.rate === null) return translate('console.lib.gates.phaseNotReported', { phase: view.phase })
    return translate('console.lib.gates.phaseRateTokensSavedNRequestsStatus', {
      phase: view.phase, rate: formatRate(view.rate), n: view.entered ?? 0, status: view.status,
    })
  }
  if (view.health === 'absent') return translate('console.lib.gates.phaseNotPresent', { phase: view.phase })
  if (view.health === 'unreported') {
    return view.refused === null
      ? translate('console.lib.gates.phaseNotReported', { phase: view.phase })
      : translate('console.lib.gates.phaseNRefusedNoRate', { phase: view.phase, n: view.refused })
  }
  if (view.kind === 'hit') {
    return translate('console.lib.gates.phaseRateCacheHitNLookups', {
      phase: view.phase, rate: formatRate(view.rate ?? 0), n: view.entered ?? 0,
    })
  }
  return translate('console.lib.gates.phaseRatePassNEnteredMRefusedStatus', {
    phase: view.phase, rate: formatRate(view.rate ?? 0), n: view.entered ?? 0, m: view.refused ?? 0, status: view.status,
  })
}
