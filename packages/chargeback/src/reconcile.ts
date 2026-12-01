// SPDX-License-Identifier: Apache-2.0
/**
 * Invoice reconciliation and drift.
 *
 * The provider's invoice is the outside truth. The gateway compares its own
 * per-SKU cost for the same period to it; a drift beyond the threshold (0.5%
 * by default) raises the result's `freeze` flag, which the control plane uses
 * to stop automated price updates until a human reviews the difference.
 *
 * The comparison is integer micros of one currency throughout: a 0.5% target
 * is not compatible with floating-point money. Both the ledger rows and the
 * invoice lines are converted into that currency once, with a supplied rate;
 * a mismatched invoice currency with no rate is refused, never silently billed
 * at an invented one.
 */

import type { FxRates, GatewayCurrency, LedgerRecord, Money } from '@aifudogs/gateway-accounting'
import { convert, costOf, isPriced, money } from '@aifudogs/gateway-accounting'
import { inPeriod } from './period.ts'

/** The drift threshold a reconciliation applies unless one is named: 0.5%. */
export const DEFAULT_DRIFT_THRESHOLD = 0.005

/** One line on the provider's invoice. */
export interface InvoiceLine {
  /** The SKU the provider billed. */
  readonly skuId: string
  /** The invoiced amount, in integer micros of {@link InvoiceLine.currency}. */
  readonly costMicros: number
  /** The currency of the invoice; an absent currency reads as USD. */
  readonly currency?: GatewayCurrency
}

/** One SKU's comparison. */
export interface SkuReconciliation {
  readonly skuId: string
  /** The gateway's cost from the ledger. */
  readonly gatewayMicros: number
  /** The provider's invoice. */
  readonly invoiceMicros: number
  /** `(gateway − invoice) / invoice`; 0 when both are 0. */
  readonly drift: number
  /** Whether the absolute drift exceeds the threshold. */
  readonly exceeds: boolean
}

/** The reconciliation result. */
export interface ReconciliationResult {
  readonly period: string
  readonly timezone: string
  /** The single currency every figure was compared in (the statement's). */
  readonly currency: GatewayCurrency
  /** The FX snapshot used, when a conversion was needed. */
  readonly fx?: FxRates
  /** The threshold applied. */
  readonly threshold: number
  /** Per-SKU comparisons, ordered by SKU. */
  readonly skus: readonly SkuReconciliation[]
  /** The absolute drift over the whole period. */
  readonly drift: number
  /** Whether any SKU crossed the threshold. */
  readonly exceeds: boolean
  /** Whether automated price updates should freeze. */
  readonly freeze: boolean
  /** Requests the gateway could not price; excluded from the drift. */
  readonly unpricedRequests: number
}

/** The options a reconciliation takes. */
export interface ReconcileOptions {
  /** The period (`YYYY-MM`). */
  readonly period: string
  /** The organization's IANA timezone; defaults to UTC. */
  readonly timezone?: string
  /** The drift threshold; defaults to 0.005 (0.5%). */
  readonly threshold?: number
  /** The statement's currency to compare in; defaults to USD. */
  readonly currency?: GatewayCurrency
  /** FX rates for converting ledger rows and invoice lines into `currency`. */
  readonly fx?: FxRates
}

/**
 * The rate that converts `from` into `to`.
 *
 * A rate is quoted as quote units per 1 USD, so the same number multiplies
 * USD → quote and divides quote → USD. `fx.rates[from] ?? fx.rates[to]`
 * finds it whether either side is USD.
 */
function rateFor(from: GatewayCurrency, to: GatewayCurrency, fx: FxRates | undefined): number | undefined {
  if (from === to) return 1
  return fx?.rates[from] ?? fx?.rates[to]
}

/** Convert one amount into the comparison currency, refusing an absent rate. */
function amountIn(amount: Money, target: GatewayCurrency, fx: FxRates | undefined, where: string): Money {
  if (amount.currency === target) return amount
  const rate = rateFor(amount.currency, target, fx)
  if (rate === undefined) {
    throw new Error(`no FX rate is available to reconcile ${where}: ${amount.currency} into ${target}`)
  }
  return convert(amount, target, rate)
}

/**
 * Reconcile the gateway's per-SKU cost against an invoice.
 * @param records - the ledger rows.
 * @param invoice - the provider's invoice lines.
 * @param options - the period and threshold.
 * @returns the comparison, with the freeze decision.
 */
export function reconcileInvoice(
  records: Iterable<LedgerRecord>,
  invoice: readonly InvoiceLine[],
  options: ReconcileOptions,
): ReconciliationResult {
  const timezone = options.timezone ?? 'UTC'
  const currency: GatewayCurrency = options.currency ?? 'USD'
  const fx = options.fx
  const threshold = options.threshold ?? DEFAULT_DRIFT_THRESHOLD
  if (!Number.isFinite(threshold) || threshold < 0) throw new Error('the drift threshold must be non-negative')

  const gateway = new Map<string, number>()
  let unpricedRequests = 0
  for (const record of records) {
    if (typeof record.completedAt !== 'string' || !inPeriod(record.completedAt, options.period, timezone)) continue
    const sku = record.skuId ?? 'unknown'
    if (!isPriced(record)) {
      unpricedRequests++
      continue
    }
    const cost = amountIn(costOf(record).contract, currency, fx, `the "${sku}" ledger row`)
    gateway.set(sku, (gateway.get(sku) ?? 0) + cost.micros)
  }

  const invoiced = new Map<string, number>()
  for (const line of invoice) {
    if (!Number.isSafeInteger(line.costMicros) || line.costMicros < 0) {
      throw new Error(`the invoice line "${line.skuId}" is not non-negative integer micros`)
    }
    // An invoice in another currency is a mismatch unless a rate was supplied
    // (and is recorded on the result); never compare raw micros.
    const amount = amountIn(money(line.costMicros, line.currency ?? 'USD'), currency, fx, `the invoice line "${line.skuId}"`)
    invoiced.set(line.skuId, (invoiced.get(line.skuId) ?? 0) + amount.micros)
  }

  const skuIds = [...new Set([...gateway.keys(), ...invoiced.keys()])].sort()
  let gatewayTotal = 0
  let invoiceTotal = 0
  const skus = skuIds.map((skuId): SkuReconciliation => {
    const gatewayMicros = gateway.get(skuId) ?? 0
    const invoiceMicros = invoiced.get(skuId) ?? 0
    gatewayTotal += gatewayMicros
    invoiceTotal += invoiceMicros
    const drift = invoiceMicros === 0
      ? (gatewayMicros === 0 ? 0 : 1)
      : (gatewayMicros - invoiceMicros) / invoiceMicros
    return {
      skuId,
      gatewayMicros,
      invoiceMicros,
      drift,
      exceeds: Math.abs(drift) > threshold,
    }
  })

  const drift = invoiceTotal === 0
    ? (gatewayTotal === 0 ? 0 : 1)
    : (gatewayTotal - invoiceTotal) / invoiceTotal
  const exceeds = skus.some(entry => entry.exceeds)
  return {
    period: options.period,
    timezone,
    currency,
    // The rate used is part of the comparison, not a live lookup.
    ...(fx !== undefined ? { fx } : {}),
    threshold,
    skus,
    drift,
    exceeds,
    freeze: exceeds,
    unpricedRequests,
  }
}
