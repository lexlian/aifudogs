// SPDX-License-Identifier: Apache-2.0
/**
 * Integer micro-dollars to a float, for a sink that requires one.
 *
 * The ledger, the statement and the reconciliation hold amounts as integer
 * micros; a metric value and a span attribute are the two places that must be a
 * float. Labelling the conversion once keeps "this is lossy on purpose" a fact
 * a reader can see, instead of a `/ 1_000_000` in two files that looks like an
 * accident.
 */

/**
 * The USD value of an amount in integer micro-dollars.
 *
 * Never use this for an amount that is compared, stored or reconciled — the
 * whole point of the micro unit is that those stay integral.
 * @param micros - integer micro-dollars.
 * @returns the amount in USD as a float.
 */
export function microsToUsdFloat(micros: number): number {
  return micros / 1_000_000
}
