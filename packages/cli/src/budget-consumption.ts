// SPDX-License-Identifier: Apache-2.0
/**
 * Live budget consumption for the console's Spent bar.
 *
 * The control plane's ledger roll-up only sees usage rows that were shipped to
 * it. A deployment with `usageShip.enabled: false` still enforces budgets —
 * the reservation counters in {@link StateService} are authoritative — so the
 * console must read those counters instead of an empty ledger. The budget key
 * arithmetic is imported from `@aifudogs/gateway-budget`, the same package the
 * budget phase uses, so a counter read here is byte-identical to the one the
 * gate reserved.
 */

import { budgetKey, windowStart } from '@aifudogs/gateway-budget'
import type { BudgetSnapshot, BudgetTargetKind, BudgetWindow } from '@aifudogs/gateway-budget'
import type { StateService } from '@aifudogs/gateway-plugin'

/** One limit's live consumption. */
export interface LiveBudgetConsumptionEntry {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  readonly windowStart: string
  readonly spentMicros: number
  /**
   * `StateService` charges micros, not requests; the live view never fabricates
   * a request count. The console omits the count for this source.
   */
  readonly requests: number
}

/** The live view carried on the data plane's catalog report. */
export interface LiveBudgetConsumption {
  readonly computedAt: string
  readonly timezone: string
  readonly source: 'live'
  readonly entries: readonly LiveBudgetConsumptionEntry[]
}

/**
 * Read every limit in the verified snapshot from the state service.
 *
 * @param options - the current snapshot and the state service.
 * @returns the live view, or `null` when no snapshot has been loaded (a
 * missing source is a named state, never a fabricated zero).
 */
export async function liveBudgetConsumption(options: {
  readonly snapshot: BudgetSnapshot | undefined
  readonly state: StateService
  readonly at?: Date
}): Promise<LiveBudgetConsumption | null> {
  const snapshot = options.snapshot
  if (snapshot === undefined) return null
  const at = options.at ?? new Date()
  const orgIds = [...new Set(snapshot.limits.map(limit => limit.orgId))]
  const timezone = orgIds.length === 1 ? snapshot.timezones[orgIds[0]!] ?? 'UTC' : 'UTC'
  const entries: LiveBudgetConsumptionEntry[] = []
  for (const orgId of orgIds) {
    const orgTimezone = snapshot.timezones[orgId] ?? 'UTC'
    for (const limit of snapshot.limits) {
      if (limit.orgId !== orgId) continue
      const start = windowStart(limit.window, at, limit.anchorAt, orgTimezone)
      const key = budgetKey(orgId, limit.window, limit.targetKind, limit.targetId, start)
      entries.push({
        targetKind: limit.targetKind,
        targetId: limit.targetId,
        window: limit.window,
        windowStart: start,
        spentMicros: await options.state.used(key),
        requests: 0,
      })
    }
  }
  return { computedAt: at.toISOString(), timezone, source: 'live', entries }
}
