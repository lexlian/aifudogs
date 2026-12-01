// SPDX-License-Identifier: Apache-2.0
/**
 * The Prometheus registry.
 *
 * The gateway's `/metrics` route used to concatenate six counters it happened
 * to keep as local variables, under names that did not match the design. That
 * is two defects in one: a dashboard written from the documented metric set
 * reads a series that does not exist, and a series that exists cannot be found
 * from the design.
 *
 * This is the registry the design's set is recorded into. It is deliberately
 * small and dependency-free — counters, gauges and histograms in the text
 * exposition format — because the contract that matters is the *names and
 * labels*, not a client library. A collector that wants OpenTelemetry builds
 * one over the same handles.
 *
 * **A series that was never observed is not rendered.** Prometheus treats an
 * absent series differently from a zero, and the console's gate line relies on
 * that: "not reported" must stay distinguishable from "reported zero".
 * The one intentional exception is a gauge whose value the caller sets every
 * scrape (in-flight requests, snapshot age): fabricating `0` there would be a
 * measurement, so the caller sets it and the registry renders what it holds.
 */

/** A label set. Labels are rendered in sorted order, so output is stable. */
export type LabelSet = Readonly<Record<string, string>>

/** What the exporter renders a family as. */
export type MetricType = 'counter' | 'gauge' | 'histogram'

/** One observed series, as the alert evaluator reads it. */
export interface MetricSample {
  /** The family name, e.g. `gateway_tokens_total`. */
  readonly name: string
  /** The type. */
  readonly type: MetricType
  /** The labels on this series. */
  readonly labels: LabelSet
  /** The value, for a counter or a gauge. */
  readonly value?: number
  /** The histogram's sum, for a histogram. */
  readonly sum?: number
  /** The histogram's observation count. */
  readonly count?: number
  /** The histogram's bucket bounds and cumulative counts. */
  readonly buckets?: readonly { readonly le: number; readonly count: number }[]
}

/** A counter handle. Counters only go up; a negative delta is a caller bug. */
export interface CounterHandle {
  /** The family name. */
  readonly name: string
  /**
   * Add to a series.
   * @param labels - the series' labels; `{}` for an unlabelled series.
   * @param by - the amount; must be non-negative.
   */
  inc(labels?: LabelSet, by?: number): void
  /** The current value of one series; `0` when it was never incremented. */
  value(labels?: LabelSet): number
}

/** A gauge handle. */
export interface GaugeHandle {
  /** The family name. */
  readonly name: string
  /** Set one series. */
  set(value: number, labels?: LabelSet): void
  /** Add to one series. */
  add(delta: number, labels?: LabelSet): void
  /** The current value of one series; `0` when it was never set. */
  value(labels?: LabelSet): number
}

/** A histogram handle. */
export interface HistogramHandle {
  /** The family name. */
  readonly name: string
  /** Record one observation. */
  observe(value: number, labels?: LabelSet): void
}

/**
 * The default histogram buckets, in milliseconds (p50 → 60 s).
 *
 * 100 ms steps across 100–1000 ms make p50/p90/p99 readable for the latency
 * families that live in that range (upstream, TTFT, request duration). The
 * sub-10 ms and multi-second ends stay coarse: the extra bucket series would
 * cost cardinality without helping those observations.
 */
export const DEFAULT_DURATION_BUCKETS = Object.freeze([
  5, 10, 25, 50,
  100, 200, 300, 400, 500, 600, 700, 800, 900, 1_000,
  2_500, 5_000, 10_000, 30_000, 60_000,
]) as readonly number[]

/** One family's storage. */
interface Family {
  readonly name: string
  readonly help: string
  readonly type: MetricType
  readonly buckets: readonly number[]
  readonly series: Map<string, { labels: LabelSet; value: number; sum: number; count: number; bucketCounts: number[] }>
}

/** The canonical key for a label set: sorted, so `{a,b}` and `{b,a}` are one series. */
function seriesKey(labels: LabelSet): string {
  const entries = Object.entries(labels).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return entries.map(([name, value]) => `${name}\u0000${value}`).join('\u0001')
}

/** Escape a label value per the text exposition format. */
function escapeLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
}

/** Render a label set, without the braces when it is empty. */
function renderLabels(labels: LabelSet): string {
  const entries = Object.entries(labels)
  if (entries.length === 0) return ''
  const body = entries
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}="${escapeLabel(value)}"`)
    .join(',')
  return `{${body}}`
}

/** The registry. */
export class MetricRegistry {
  private readonly families = new Map<string, Family>()

  /** A counter family; calling it twice returns handles to one family. */
  counter(name: string, help: string): CounterHandle {
    const family = this.family(name, help, 'counter', [])
    this.assertName(name, 'counter')
    return {
      name,
      inc: (labels = {}, by = 1) => {
        if (!Number.isFinite(by) || by < 0) throw new Error(`${name}: a counter cannot decrease (${by})`)
        const series = this.seriesOf(family, labels)
        series.value += by
      },
      value: (labels = {}) => family.series.get(seriesKey(labels))?.value ?? 0,
    }
  }

  /** A gauge family. */
  gauge(name: string, help: string): GaugeHandle {
    const family = this.family(name, help, 'gauge', [])
    this.assertName(name, 'gauge')
    return {
      name,
      set: (value, labels = {}) => {
        if (!Number.isFinite(value)) throw new Error(`${name}: a gauge must be finite (${value})`)
        this.seriesOf(family, labels).value = value
      },
      add: (delta, labels = {}) => {
        if (!Number.isFinite(delta)) throw new Error(`${name}: a gauge must be finite (${delta})`)
        this.seriesOf(family, labels).value += delta
      },
      value: (labels = {}) => family.series.get(seriesKey(labels))?.value ?? 0,
    }
  }

  /** A histogram family; the buckets default to {@link DEFAULT_DURATION_BUCKETS}. */
  histogram(name: string, help: string, buckets: readonly number[] = DEFAULT_DURATION_BUCKETS): HistogramHandle {
    if (buckets.length === 0) throw new Error(`${name}: a histogram needs at least one bucket`)
    for (let index = 1; index < buckets.length; index++) {
      if (buckets[index]! <= buckets[index - 1]!) throw new Error(`${name}: histogram buckets must increase`)
    }
    const family = this.family(name, help, 'histogram', buckets)
    this.assertName(name, 'histogram')
    return {
      name,
      observe: (value, labels = {}) => {
        if (!Number.isFinite(value)) throw new Error(`${name}: an observation must be finite (${value})`)
        const series = this.seriesOf(family, labels)
        series.sum += value
        series.count++
        for (let index = 0; index < buckets.length; index++) {
          if (value <= buckets[index]!) series.bucketCounts[index]!++
        }
      },
    }
  }

  /**
   * The families this registry knows about, observed or not.
   *
   * The name gate reads this: a declared family that never renders is still a
   * series the design can name, and the console gate line needs to know the
   * counter exists before the first refusal.
   * @returns the family names, sorted.
   */
  names(): readonly string[] {
    return [...this.families.keys()].sort()
  }

  /**
   * Every observed series, in family-name order then series-key order.
   * @returns the samples the alert evaluator reads.
   */
  samples(): readonly MetricSample[] {
    const out: MetricSample[] = []
    for (const name of [...this.families.keys()].sort()) {
      const family = this.families.get(name)!
      const keys = [...family.series.keys()].sort()
      for (const key of keys) {
        const series = family.series.get(key)!
        if (family.type === 'histogram') {
          out.push({
            name,
            type: 'histogram',
            labels: series.labels,
            sum: series.sum,
            count: series.count,
            buckets: family.buckets.map((le, index) => ({ le, count: series.bucketCounts[index]! })),
          })
        } else {
          out.push({ name, type: family.type, labels: series.labels, value: series.value })
        }
      }
    }
    return out
  }

  /**
   * One family's total across every label combination.
   * @param name - the family.
   * @returns the sum; `0` when the family was never observed.
   */
  total(name: string): number {
    const family = this.families.get(name)
    if (family === undefined) return 0
    let total = 0
    for (const series of family.series.values()) total += series.value
    return total
  }

  /**
   * Render the text exposition format.
   * @returns the body `/metrics` serves.
   */
  render(): string {
    const lines: string[] = []
    for (const name of [...this.families.keys()].sort()) {
      const family = this.families.get(name)!
      if (family.series.size === 0) continue
      lines.push(`# HELP ${name} ${family.help}`)
      lines.push(`# TYPE ${name} ${family.type}`)
      for (const key of [...family.series.keys()].sort()) {
        const series = family.series.get(key)!
        if (family.type === 'histogram') {
          for (let index = 0; index < family.buckets.length; index++) {
            lines.push(`${name}_bucket${renderLabels({ ...series.labels, le: String(family.buckets[index]!) })} ${series.bucketCounts[index]!}`)
          }
          // The +Inf bucket is the observation count, always present.
          lines.push(`${name}_bucket${renderLabels({ ...series.labels, le: '+Inf' })} ${series.count}`)
          lines.push(`${name}_sum${renderLabels(series.labels)} ${series.sum}`)
          lines.push(`${name}_count${renderLabels(series.labels)} ${series.count}`)
        } else {
          lines.push(`${name}${renderLabels(series.labels)} ${series.value}`)
        }
      }
    }
    return lines.length === 0 ? '' : `${lines.join('\n')}\n`
  }

  /** Find or create a family, refusing a type change. */
  private family(name: string, help: string, type: MetricType, buckets: readonly number[]): Family {
    const existing = this.families.get(name)
    if (existing !== undefined) {
      if (existing.type !== type) throw new Error(`${name}: family is a ${existing.type}, not a ${type}`)
      return existing
    }
    const created: Family = { name, help, type, buckets, series: new Map() }
    this.families.set(name, created)
    return created
  }

  /** Find or create a series. */
  private seriesOf(
    family: Family,
    labels: LabelSet,
  ): { labels: LabelSet; value: number; sum: number; count: number; bucketCounts: number[] } {
    const key = seriesKey(labels)
    const existing = family.series.get(key)
    if (existing !== undefined) return existing
    const created = {
      labels: Object.freeze({ ...labels }),
      value: 0,
      sum: 0,
      count: 0,
      bucketCounts: new Array<number>(family.buckets.length).fill(0),
    }
    family.series.set(key, created)
    return created
  }

  /**
   * Counters carry the `_total` suffix Prometheus and the design use.
   *
   * `gateway_cost_usd` is the one deliberate exception: the design names the
   * spend counter without `_total`, and that name is the contract a dashboard
   * reads. A first attempt at `gateway_cost_usd_total` would be exactly the
   * drift this registry exists to remove.
   */
  private assertName(name: string, type: MetricType): void {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`"${name}" is not a valid Prometheus metric name`)
    if (type === 'counter' && !name.endsWith('_total') && !name.endsWith('_usd')) {
      throw new Error(`${name}: a counter must end in "_total" (design §12.2)`)
    }
  }
}

/**
 * Read one gauge's value, or `undefined` when it was never set.
 *
 * The distinction matters for the alerts: an absent gauge is "not measured",
 * while a stale snapshot's age is a number that must be compared.
 * @param registry - the registry.
 * @param name - the family.
 * @returns the value of the unlabelled series, when it exists.
 */
export function gaugeOf(registry: MetricRegistry, name: string): number | undefined {
  return registry.samples().find(sample => sample.name === name && Object.keys(sample.labels).length === 0)?.value
}
