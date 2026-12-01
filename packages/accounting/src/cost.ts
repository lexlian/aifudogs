// SPDX-License-Identifier: Apache-2.0
/**
 * The billability guard.
 *
 * A pre-flight estimate reserves budget; it never produces an invoice. This
 * module is the one place that enforces the distinction: `priceBillable()`
 * refuses a record flagged `estimated`, so an estimate cannot quietly become
 * a charge through a caller's mistake.
 */

import type { RequestUsage } from '@aifudogs/gateway-core'
import { classesFromCanonical } from './usage.ts'
import type { UsageClasses } from './usage.ts'
import { money, zero } from './money.ts'
import type { GatewayCurrency, Money } from './money.ts'
import { priceClasses } from './rate-card.ts'
import type { PricedUsage, PricingOverrides, RateCard } from './rate-card.ts'

/** The three amounts a settled row carries (D-BILL-5). */
export interface CostTriple {
  /** The undiscounted list cost. */
  readonly list: Money
  /** The cost after the batch and contract multipliers. */
  readonly effective: Money
  /** The final contract amount: what the invoice bills. */
  readonly contract: Money
}

/** The price fields any reader may find on a row. */
export interface PricedRow {
  /**
   * The row's currency. Absent on every historical row, which reads as USD
   * present on a row priced from a CNY billing list.
   */
  readonly currency?: GatewayCurrency
  /** The final contract amount, retained for readers older than the triple. */
  readonly costMicros?: number
  /** The undiscounted list cost. */
  readonly listCostMicros?: number
  /** The cost after the batch and contract multipliers. */
  readonly effectiveCostMicros?: number
  /** The final contract amount. */
  readonly contractCostMicros?: number
}

/**
 * Whether a row carries a price at all.
 *
 * One predicate for the whole component: the close, the reconciliation and the
 * budget view must not disagree about whether a row is charged. They did — the
 * close charged a `contractCostMicros`-only row **and** counted it as one
 * unpriced request, because it read the cost from one field and the
 * pricedness from another.
 * @param row - the row.
 * @returns `true` when a contract amount is present.
 */
export function isPriced(row: PricedRow): boolean {
  return row.contractCostMicros !== undefined || row.costMicros !== undefined
}

/**
 * The cost triple of a row, with the one fallback rule.
 *
 * A row written before the triple existed carries only `costMicros`, which is
 * the final contract amount (D-BILL-4). A row that carries neither is not
 * priced: every amount is zero and `isPriced()` says so, rather than an
 * invented rate.
 * @param row - the row.
 * @returns the list, effective and contract amounts.
 */
export function costOf(row: PricedRow): CostTriple {
  // The row's own currency is the billing truth; a row written before the
  // currency was stamped is a USD row, not a currency-less one.
  const currency = row.currency ?? 'USD'
  const contractMicros = row.contractCostMicros ?? row.costMicros
  if (contractMicros === undefined) {
    const empty = zero(currency)
    return { list: empty, effective: empty, contract: empty }
  }
  const contract = money(contractMicros, currency)
  return {
    list: money(row.listCostMicros ?? row.costMicros ?? contractMicros, currency),
    effective: money(row.effectiveCostMicros ?? row.costMicros ?? contractMicros, currency),
    contract,
  }
}

/**
 * Price a usage record, refusing an estimate.
 * @param classes - the disjoint token classes.
 * @param estimated - whether the counts are an estimate.
 * @param sku - the SKU id.
 * @param card - the rate card in force.
 * @param overrides - the batch/contract/tenant overrides.
 * @returns the priced usage.
 * @throws {Error} when the record is an estimate.
 */
export function priceBillable(
  classes: UsageClasses,
  estimated: boolean,
  sku: string,
  card: RateCard,
  overrides: PricingOverrides = {},
): PricedUsage {
  if (estimated) {
    throw new Error('an estimated usage record is not billable; the provider usage block is authoritative (AP3)')
  }
  return priceClasses(classes, sku, card, overrides)
}

/**
 * Price a settled request record.
 * @param usage - the usage record.
 * @param sku - the SKU id.
 * @param card - the rate card in force.
 * @param overrides - the batch/contract/tenant overrides.
 * @returns the priced usage.
 * @throws {Error} when the record is an estimate.
 */
export function priceRequestUsage(
  usage: RequestUsage,
  sku: string,
  card: RateCard,
  overrides: PricingOverrides = {},
): PricedUsage {
  return priceBillable(classesFromCanonical(usage.usage), usage.estimated, sku, card, overrides)
}

/**
 * Price a counterfactual against an already-priced row and return the saving.
 *
 * `transform` rewrites the usage classes into the hypothetical class set
 * ("what would this request have cost without optimization X?"), which is then
 * priced under the same `sku`, `card` and `overrides` as the real price. The
 * result is the non-negative difference in contract micros.
 *
 * This is an **estimate**, never a charge: it is not billed and never reaches
 * the invoice. The provider's usage block remains the billing truth.
 * @param priced - the already-priced row to compare against.
 * @param classes - the request's actual usage classes.
 * @param transform - maps the actual classes to the counterfactual classes.
 * @param sku - the SKU id.
 * @param card - the rate card in force.
 * @param overrides - the batch/contract/tenant overrides.
 * @returns the non-negative contract-micros difference (an estimate, never billed).
 */
export function counterfactualMicros(
  priced: PricedUsage,
  classes: UsageClasses,
  transform: (classes: UsageClasses) => UsageClasses,
  sku: string,
  card: RateCard,
  overrides: PricingOverrides = {},
): number {
  const result = priceClasses(transform(classes), sku, card, overrides)
  return Math.max(0, result.contract.micros - priced.contract.micros)
}
