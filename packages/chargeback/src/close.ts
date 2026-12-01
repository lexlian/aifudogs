// SPDX-License-Identifier: Apache-2.0
/**
 * Period close and the allocation policies (D35).
 *
 * The close reads only the ledger's immutable snapshot: `attribution.path`, the
 * budget-tag list, and the priced `costMicros`. It never consults the current
 * org tree or the current tag registry, so a re-org or a rename cannot move a
 * closed period.
 *
 * **Copied, never recomputed.** The row's `budgetTagIds`/`budgetTagNames`
 * become the line's list — read through the core's `attributionBudgetTags` so a
 * legacy singular row closes to a one-element list — and the singular aliases
 * are written as element 0. Grouping is unchanged: the path and the **first**
 * tag still select the line, because making each tag its own line would repeat
 * a row N times and change the reconciliation.
 *
 * Every policy conserves integer micro-USD: the lines sum to the period's
 * ledger total exactly. A remainder from a proportional split is assigned by
 * largest fractional part, with the path order as the deterministic tiebreak —
 * never dropped.
 */

import type { CostTriple, FxRates, GatewayCurrency, LedgerRecord, Money } from '@aifudogs/gateway-accounting'
import { convert, costOf, isPriced } from '@aifudogs/gateway-accounting'
import { attributionBudgetTags } from '@aifudogs/gateway-core'
import { inPeriod } from './period.ts'
import { lineDisplayName, UNATTRIBUTED } from './lines.ts'
import type {
  AllocationPolicy,
  ChargebackStatement,
  ClosePeriodOptions,
  StatementLine,
  StatementTokens,
  StatementTotals,
} from './types.ts'

/** A normalized ledger row. */
interface Row {
  readonly path?: string
  readonly tagIds: readonly string[]
  readonly tagNames: readonly string[]
  readonly keyId?: string
  readonly costMicros: number
  readonly listCostMicros: number
  readonly effectiveCostMicros: number
  readonly tokens: StatementTokens
  readonly unpriced: number
}

/** A line under construction. */
interface MutableLine {
  path?: string
  tagIds: readonly string[]
  tagNames: readonly string[]
  costMicros: number
  listCostMicros: number
  effectiveCostMicros: number
  tokens: StatementTokens
  requests: number
  unpricedRequests: number
}

/** The zero token totals. */
function zeroTokens(): StatementTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
}

/**
 * Convert a row's cost triple into the statement's frozen currency.
 *
 * A close freezes the rate it used: once converted here, the stored
 * lines and totals no longer depend on the live rate. A same-currency row is
 * untouched; a cross-currency row with no rate is refused rather than billed at
 * an invented one.
 */
function convertCost(cost: CostTriple, target: GatewayCurrency, fx: FxRates | undefined): CostTriple {
  const one = (amount: Money): Money => {
    if (amount.currency === target) return amount
    const rate = fx?.rates[amount.currency] ?? fx?.rates[target]
    if (rate === undefined) {
      throw new Error(`no FX rate is available to close a ${amount.currency} row into ${target}`)
    }
    return convert(amount, target, rate)
  }
  return { list: one(cost.list), effective: one(cost.effective), contract: one(cost.contract) }
}

/** Sum tokens. */
function addTokens(left: StatementTokens, right: StatementTokens): StatementTokens {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    reasoning: left.reasoning + right.reasoning,
  }
}

/** The weight of a row for token-proportional allocation. */
function tokenWeight(tokens: StatementTokens): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite + tokens.reasoning
}

/** Normalize one ledger row into the statement's frozen currency. */
function rowOf(record: LedgerRecord, currency: GatewayCurrency, fx: FxRates | undefined): Row {
  const attribution = record.attribution
  const path = attribution?.path !== undefined && attribution.path.length > 0 ? attribution.path : undefined
  // One reading of the tag snapshot, shared with the ledger row's producer: a
  // v2 list wins, a legacy singular field reads as a one-element list.
  const tags = attributionBudgetTags(attribution)
  // One cost rule for the whole component: the close, the reconciliation
  // and the budget view read the same triple, and a row is either priced by all
  // of them or unpriced by all of them.
  const cost = convertCost(costOf(record), currency, fx)
  return {
    ...(path !== undefined ? { path } : {}),
    tagIds: tags.ids,
    tagNames: tags.names,
    ...(attribution?.keyId !== undefined ? { keyId: attribution.keyId } : {}),
    costMicros: cost.contract.micros,
    listCostMicros: cost.list.micros,
    effectiveCostMicros: cost.effective.micros,
    tokens: {
      input: record.usage.inputTokens,
      output: record.usage.outputTokens,
      cacheRead: record.usage.cacheReadTokens ?? 0,
      cacheWrite: record.usage.cacheWriteTokens ?? 0,
      reasoning: record.usage.reasoningTokens ?? 0,
    },
    unpriced: isPriced(record) ? 0 : 1,
  }
}

/** Add one row to a mutable line. */
function accumulate(line: MutableLine, row: Row): void {
  line.costMicros += row.costMicros
  line.listCostMicros += row.listCostMicros
  line.effectiveCostMicros += row.effectiveCostMicros
  line.tokens = addTokens(line.tokens, row.tokens)
  line.requests += 1
  line.unpricedRequests += row.unpriced
  // The first row that names a list fixes it. The list is a snapshot, never a
  // union: merging two credentials' lists would leave `budgetTagNames` out of
  // step with `budgetTagIds`, and a name paired with the wrong id would
  // misattribute the line.
  if (line.tagIds.length === 0 && row.tagIds.length > 0) {
    line.tagIds = row.tagIds
    line.tagNames = row.tagNames
  }
}

/** The map key for a line. */
function lineKey(path: string | undefined, tagId: string | undefined): string {
  return `${path ?? ''}\u0000${tagId ?? ''}`
}

/** The mutable line for a key, creating it. */
function lineAt(
  lines: Map<string, MutableLine>,
  path: string | undefined,
  tagIds: readonly string[],
  tagNames: readonly string[],
): MutableLine {
  const key = lineKey(path, tagIds[0])
  const existing = lines.get(key)
  if (existing !== undefined) return existing
  const line: MutableLine = {
    ...(path !== undefined ? { path } : {}),
    tagIds,
    tagNames,
    costMicros: 0,
    listCostMicros: 0,
    effectiveCostMicros: 0,
    tokens: zeroTokens(),
    requests: 0,
    unpricedRequests: 0,
  }
  lines.set(key, line)
  return line
}

/**
 * Split an integer total by weights, exactly.
 *
 * Floors are assigned first; the remainder goes to the largest fractional
 * parts, ties broken by the lower index. The result sums to `total`.
 * @param total - the integer to split (non-negative).
 * @param weights - the weights; all-zero or empty means equal shares.
 * @returns one share per weight.
 */
export function splitInteger(total: number, weights: readonly number[]): number[] {
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('a split total must be a non-negative integer')
  if (weights.length === 0) return []
  const safe = weights.map(weight => (Number.isFinite(weight) && weight > 0 ? weight : 0))
  const sum = safe.reduce((left, right) => left + right, 0)
  const effective = sum === 0 ? safe.map(() => 1) : safe
  const effectiveSum = sum === 0 ? safe.length : sum
  const exact = effective.map(weight => (total * weight) / effectiveSum)
  const shares = exact.map(Math.floor)
  let remainder = total - shares.reduce((left, right) => left + right, 0)
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((left, right) => (right.fraction - left.fraction) || (left.index - right.index))
  for (let index = 0; index < order.length && remainder > 0; index++) {
    shares[order[index]!.index]! += 1
    remainder--
  }
  return shares
}

/** The statement line, stripped of mutable bookkeeping. */
function freezeLine(line: MutableLine): StatementLine {
  const first = line.tagIds[0]
  return {
    ...(line.path !== undefined ? { path: line.path } : {}),
    // The list is the metadata; the singular pair stays as element 0 for one
    // format generation, so a reader written before 0-N keeps working.
    ...(line.tagIds.length > 0 ? { budgetTagIds: line.tagIds } : {}),
    ...(line.tagNames.length > 0 ? { budgetTagNames: line.tagNames } : {}),
    ...(first !== undefined ? { budgetTagId: first } : {}),
    ...(line.tagNames[0] !== undefined ? { budgetTagName: line.tagNames[0] } : {}),
    costMicros: line.costMicros,
    listCostMicros: line.listCostMicros,
    effectiveCostMicros: line.effectiveCostMicros,
    contractCostMicros: line.costMicros,
    tokens: line.tokens,
    requests: line.requests,
    unpricedRequests: line.unpricedRequests,
    // The human label is decided once, at close, so the console cannot render
    // a different name from the exports. The mutable line carries the tag
    // list under its own names, so the identity is built field by field.
    displayName: lineDisplayName({
      ...(line.path !== undefined ? { path: line.path } : {}),
      ...(line.tagIds.length > 0 ? { budgetTagIds: line.tagIds } : {}),
      ...(line.tagNames.length > 0 ? { budgetTagNames: line.tagNames } : {}),
      ...(first !== undefined ? { budgetTagId: first } : {}),
      ...(line.tagNames[0] !== undefined ? { budgetTagName: line.tagNames[0] } : {}),
    }),
  }
}

/** Group rows directly by `(path, first tag)`. */
function directLines(rows: readonly Row[], byTagOnly: boolean): Map<string, MutableLine> {
  const lines = new Map<string, MutableLine>()
  for (const row of rows) {
    const path = byTagOnly ? undefined : (row.path ?? UNATTRIBUTED)
    if (byTagOnly && row.tagIds.length === 0) {
      accumulate(lineAt(lines, UNATTRIBUTED, [], []), row)
      continue
    }
    accumulate(lineAt(lines, path, row.tagIds, row.tagNames), row)
  }
  return lines
}

/**
 * Allocate each key's cost across the paths that used it.
 *
 * A shared key is the reason the policy exists: the rows carry both the key
 * and the caller's path, so the key's total can be split by the chosen weight.
 * A key with no tag keeps no tag on its lines; a row with no path (or no key)
 * lands in `unattributed`.
 */
function sharedLines(
  rows: readonly Row[],
  policy: 'weighted-token-share' | 'equal-split' | 'headcount-share',
  headcounts: Readonly<Record<string, number>> | undefined,
): Map<string, MutableLine> {
  const lines = new Map<string, MutableLine>()
  const keys = new Map<string, Row[]>()
  for (const row of rows) {
    if (row.path === undefined || row.keyId === undefined) {
      accumulate(lineAt(lines, UNATTRIBUTED, row.tagIds, row.tagNames), row)
      continue
    }
    const key = `${row.keyId}\u0000${row.tagIds[0] ?? ''}`
    const group = keys.get(key) ?? []
    group.push(row)
    keys.set(key, group)
  }

  for (const group of keys.values()) {
    const first = group[0]!
    const paths = [...new Set(group.map(row => row.path!))].sort()
    if (policy === 'headcount-share') {
      if (headcounts === undefined) {
        throw new Error('the headcount-share policy needs a headcount for every path in the period')
      }
      for (const path of paths) {
        const count = headcounts[path]
        if (count === undefined || !Number.isFinite(count) || count <= 0) {
          throw new Error(`the headcount-share policy has no positive headcount for "${path}"`)
        }
      }
    }

    const perPath = paths.map((path) => {
      const rowsOfPath = group.filter(row => row.path === path)
      return {
        path,
        costMicros: rowsOfPath.reduce((total, row) => total + row.costMicros, 0),
        listCostMicros: rowsOfPath.reduce((total, row) => total + row.listCostMicros, 0),
        effectiveCostMicros: rowsOfPath.reduce((total, row) => total + row.effectiveCostMicros, 0),
        tokens: rowsOfPath.reduce((total, row) => addTokens(total, row.tokens), zeroTokens()),
        requests: rowsOfPath.length,
        unpriced: rowsOfPath.reduce((total, row) => total + row.unpriced, 0),
      }
    })
    const totalCost = perPath.reduce((total, entry) => total + entry.costMicros, 0)
    const totalListCost = perPath.reduce((total, entry) => total + entry.listCostMicros, 0)
    const totalEffectiveCost = perPath.reduce((total, entry) => total + entry.effectiveCostMicros, 0)
    const totalTokens = perPath.reduce((total, entry) => addTokens(total, entry.tokens), zeroTokens())
    const totalRequests = perPath.reduce((total, entry) => total + entry.requests, 0)
    const totalUnpriced = perPath.reduce((total, entry) => total + entry.unpriced, 0)

    const weights = policy === 'weighted-token-share'
      ? perPath.map(entry => tokenWeight(entry.tokens))
      : policy === 'equal-split'
        ? perPath.map(() => 1)
        : paths.map(path => headcounts![path]!)

    const costs = splitInteger(totalCost, weights)
    const listCosts = splitInteger(totalListCost, weights)
    const effectiveCosts = splitInteger(totalEffectiveCost, weights)
    const inputs = splitInteger(totalTokens.input, weights)
    const outputs = splitInteger(totalTokens.output, weights)
    const cacheReads = splitInteger(totalTokens.cacheRead, weights)
    const cacheWrites = splitInteger(totalTokens.cacheWrite, weights)
    const reasonings = splitInteger(totalTokens.reasoning, weights)
    const requests = splitInteger(totalRequests, weights)
    const unpriced = splitInteger(totalUnpriced, weights)

    perPath.forEach((entry, index) => {
      const line = lineAt(lines, entry.path, first.tagIds, first.tagNames)
      line.costMicros += costs[index]!
      line.listCostMicros += listCosts[index]!
      line.effectiveCostMicros += effectiveCosts[index]!
      line.tokens = addTokens(line.tokens, {
        input: inputs[index]!,
        output: outputs[index]!,
        cacheRead: cacheReads[index]!,
        cacheWrite: cacheWrites[index]!,
        reasoning: reasonings[index]!,
      })
      line.requests += requests[index]!
      line.unpricedRequests += unpriced[index]!
    })
  }
  return lines
}

/** Rank a line for deterministic ordering: paths, then tags, unattributed last. */
function lineOrder(left: MutableLine, right: MutableLine): number {
  const rank = (line: MutableLine): string => line.path ?? `tag:${line.tagIds[0] ?? ''}`
  const leftRank = left.path === UNATTRIBUTED ? `\uffff${rank(left)}` : rank(left)
  const rightRank = right.path === UNATTRIBUTED ? `\uffff${rank(right)}` : rank(right)
  if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1
  const leftTag = left.tagIds[0] ?? ''
  const rightTag = right.tagIds[0] ?? ''
  return leftTag < rightTag ? -1 : leftTag > rightTag ? 1 : 0
}

/**
 * Close one period.
 * @param records - the ledger rows; rows outside the period are ignored.
 * @param options - the period, timezone, and policy.
 * @returns the immutable statement.
 * @throws {Error} when a policy's inputs are missing or a row is malformed.
 */
export function closePeriod(
  records: Iterable<LedgerRecord>,
  options: ClosePeriodOptions,
): ChargebackStatement {
  const timezone = options.timezone ?? 'UTC'
  const currency: GatewayCurrency = options.currency ?? 'USD'
  const fx = options.fx
  const policy: AllocationPolicy = options.policy ?? 'direct'
  if ((policy as string) === 'tag-based') {
    throw new Error('the tag-based policy was replaced by budget-tag (D35)')
  }
  const rows: Row[] = []
  for (const record of records) {
    if (typeof record.completedAt !== 'string' || !inPeriod(record.completedAt, options.period, timezone)) continue
    rows.push(rowOf(record, currency, fx))
  }

  let lines: Map<string, MutableLine>
  switch (policy) {
    case 'direct':
      lines = directLines(rows, false)
      break
    case 'budget-tag':
      lines = directLines(rows, true)
      break
    case 'weighted-token-share':
    case 'equal-split':
    case 'headcount-share':
      lines = sharedLines(rows, policy, options.headcounts)
      break
    case 'unattributed':
      lines = new Map()
      for (const row of rows) accumulate(lineAt(lines, UNATTRIBUTED, [], []), row)
      break
    default:
      throw new Error(`the allocation policy "${String(policy)}" is not supported`)
  }

  const frozen = [...lines.values()].sort(lineOrder).map(freezeLine)
  const totals = frozen.reduce<StatementTotals>((total, line) => ({
    costMicros: total.costMicros + line.costMicros,
    listCostMicros: (total.listCostMicros ?? 0) + (line.listCostMicros ?? line.costMicros),
    effectiveCostMicros: (total.effectiveCostMicros ?? 0) + (line.effectiveCostMicros ?? line.costMicros),
    contractCostMicros: (total.contractCostMicros ?? 0) + (line.contractCostMicros ?? line.costMicros),
    tokens: addTokens(total.tokens, line.tokens),
    requests: total.requests + line.requests,
    unpricedRequests: total.unpricedRequests + line.unpricedRequests,
  }), {
    costMicros: 0,
    listCostMicros: 0,
    effectiveCostMicros: 0,
    contractCostMicros: 0,
    tokens: zeroTokens(),
    requests: 0,
    unpricedRequests: 0,
  })

  return {
    period: options.period,
    timezone,
    policy,
    policyVersion: options.policyVersion ?? '1',
    closedAt: (options.now?.() ?? new Date()).toISOString(),
    currency,
    // The rate used is part of the artifact, not a live lookup.
    ...(fx !== undefined ? { fx } : {}),
    lines: frozen,
    totals,
  }
}

/**
 * Prove a statement reconciles to its ledger period.
 *
 * The check is deliberately independent of the allocator: it recomputes the
 * period's total from the raw rows and compares. A close that loses a row —
 * or invents one — fails here.
 * @param statement - the close.
 * @param records - the ledger rows.
 * @returns the raw total, for a caller that wants to keep it.
 * @throws {Error} when the totals differ.
 */
export function assertReconciles(
  statement: ChargebackStatement,
  records: Iterable<LedgerRecord>,
): { readonly costMicros: number; readonly requests: number } {
  let costMicros = 0
  let requests = 0
  for (const record of records) {
    if (typeof record.completedAt !== 'string') continue
    if (!inPeriod(record.completedAt, statement.period, statement.timezone)) continue
    // The same cost rule the close applied, converted with the rate the
    // close froze; reading `costMicros` alone made a contract-only row
    // reconcile against zero.
    costMicros += convertCost(costOf(record), statement.currency, statement.fx).contract.micros
    requests++
  }
  if (costMicros !== statement.totals.costMicros) {
    throw new Error(`the statement does not reconcile: ledger ${costMicros} micros, statement ${statement.totals.costMicros}`)
  }
  if (requests !== statement.totals.requests) {
    throw new Error(`the statement does not reconcile: ledger ${requests} requests, statement ${statement.totals.requests}`)
  }
  return { costMicros, requests }
}
