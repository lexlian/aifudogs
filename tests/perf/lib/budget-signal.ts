// SPDX-License-Identifier: Apache-2.0
/**
 * Budget signals on the wire, parsed from a perf-traffic response.
 *
 * The gateway reports a warn crossing as a response header (before an SSE
 * body) and a hard/rate refusal as a JSON error envelope. Neither is part of
 * the OpenAI wire contract, so the driver reads them separately from the
 * usual validation and records them as first-class run facts.
 */

/** One `scope=…; remaining=…; window=…` warning entry. */
export interface BudgetWarning {
  readonly scope: string
  readonly remaining: number
  readonly window: string
  readonly raw: string
}

/** A 402/429 budget refusal and its named details. */
export interface BudgetRefusal {
  readonly code: 'budget_exceeded' | 'rate_limited'
  readonly message?: string
  readonly details: Readonly<Record<string, string | number>>
}

/** What one response said about budgets. */
export interface BudgetSignal {
  readonly warnings: readonly BudgetWarning[]
  readonly refusal?: BudgetRefusal
}

/** Split a comma-joined warning header into its entries. */
export function parseBudgetWarnings(header: string | null): readonly BudgetWarning[] {
  if (header === null || header.trim().length === 0) return []
  const warnings: BudgetWarning[] = []
  for (const raw of header.split(/,\s*/)) {
    const fields = new Map<string, string>()
    for (const part of raw.split(';')) {
      const index = part.indexOf('=')
      if (index < 0) continue
      fields.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
    }
    const scope = fields.get('scope')
    const window = fields.get('window')
    const remaining = Number(fields.get('remaining'))
    if (scope === undefined || window === undefined || !Number.isFinite(remaining)) continue
    warnings.push({ scope, remaining, window, raw: raw.trim() })
  }
  return warnings
}

/** Parse a budget error envelope; other statuses and shapes yield nothing. */
export function parseBudgetRefusal(status: number, body: unknown): BudgetRefusal | undefined {
  if (status !== 402 && status !== 429) return undefined
  if (body === null || typeof body !== 'object') return undefined
  const envelope = body as Record<string, unknown>
  const error = (envelope['error'] !== undefined ? envelope['error'] : envelope) as Record<string, unknown>
  const code = error['code']
  if (code !== 'budget_exceeded' && code !== 'rate_limited') return undefined
  const details: Record<string, string | number> = {}
  const rawDetails = error['details']
  if (rawDetails !== null && typeof rawDetails === 'object') {
    for (const [key, value] of Object.entries(rawDetails as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') details[key] = value
    }
  }
  return {
    code,
    ...(typeof error['message'] === 'string' ? { message: error['message'] } : {}),
    details,
  }
}

/** Combine the two sources; `body` is the parsed response body, when available. */
export function budgetSignalFrom(status: number, header: string | null, body?: unknown): BudgetSignal {
  const warnings = parseBudgetWarnings(header)
  const refusal = parseBudgetRefusal(status, body)
  return refusal === undefined ? { warnings } : { warnings, refusal }
}
