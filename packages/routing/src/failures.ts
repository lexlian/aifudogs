// SPDX-License-Identifier: Apache-2.0
/**
 * The failure policy reader and retry mapping.
 *
 * Every upstream failure has exactly one row in the provider's
 * {@link FAILURE_ROWS}: retry, failover, or give up. This module reads that
 * table — it does not restate it. The classification is data, not a chain of
 * `if`s, so "no retry" classes are provable: a test asserts that no failover
 * occurred, not merely that the request failed.
 *
 * Retry policies are mapped onto the harness's branded `ResolvedRetryPolicy`
 * (the type `dsh-llm-retry` executes), so the gateway does not grow a second,
 * divergent retry implementation.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayErrorCode } from '@aifudogs/gateway-core'
import { FAILURE_ROWS } from '@aifudogs/gateway-provider'
import type { FailureRow, UpstreamFailureAction, UpstreamFailureClass } from '@aifudogs/gateway-provider'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { ResolvedRetryPolicy, RetryPolicyConfig } from '@deepseek-ai/dsh-llm'

/** What to do about one failure class. */
export type FailureAction = UpstreamFailureAction

/** The table's rows, typed by their key rather than by their literal shape. */
const ROWS = Object.entries(FAILURE_ROWS) as Array<[UpstreamFailureClass, FailureRow]>

/**
 * The classification table, projected from the rows.
 *
 * Kept as a view so the existing `retry.classes` config surface still names the
 * retry classes; the rows stay the single source of the action.
 */
export const FAILURE_TABLE: Readonly<Record<UpstreamFailureClass, FailureAction>> = Object.freeze(
  Object.fromEntries(ROWS.map(([name, row]) => [name, row.action])) as Record<UpstreamFailureClass, FailureAction>,
)

/** One failure decision. */
export interface FailureDecision {
  /** The failure class. */
  readonly failureClass: UpstreamFailureClass
  /** What to do about it. */
  readonly action: FailureAction
  /** The provider's HTTP status, when one arrived. */
  readonly status?: number
  /** The provider-requested delay, when it sent one. */
  readonly retryAfterMs?: number
  /** The branded retry policy for a `retry` action. */
  readonly policy?: ResolvedRetryPolicy
}

/** Per-class retry tuning from the deployment's `retry` config (D67). */
export interface RetryClassTuning {
  /** Retries after the first request. */
  readonly attempts?: number
  /** The first backoff delay, in milliseconds. */
  readonly initialDelayMs?: number
  /** The largest backoff delay, in milliseconds. */
  readonly maxDelayMs?: number
  /** The symmetric jitter ratio. */
  readonly jitterRatio?: number
}

/** The deployment's retry tuning (D67). */
export interface RetryTuning {
  /** Retries after the first, applied to every retry class. */
  readonly attempts?: number
  /** Per-class overrides, keyed by failure class. */
  readonly classes?: Readonly<Record<string, RetryClassTuning>>
}

/**
 * The retry policies with the deployment's tuning applied.
 *
 * A class's own tuning wins over the global `attempts`; the shipped defaults
 * stay in place for anything the deployment does not name. This is what makes
 * "5 attempts" a configurable policy rather than a constant (D67).
 * @param tuning - the deployment's overrides.
 * @returns the policies, per retry class.
 */
export function retryPolicies(tuning: RetryTuning = {}): Partial<Record<UpstreamFailureClass, RetryPolicyConfig>> {
  const policies: Partial<Record<UpstreamFailureClass, RetryPolicyConfig>> = {}
  for (const [name, row] of ROWS) {
    const base = row.retry
    if (base === undefined) continue
    const override = tuning.classes?.[name] ?? {}
    const attempts = override.attempts ?? tuning.attempts
    const initialDelayMs = override.initialDelayMs ?? base.backoff.initialDelayMs
    const maxDelayMs = override.maxDelayMs ?? base.backoff.maxDelayMs
    const jitterRatio = override.jitterRatio ?? base.backoff.jitterRatio
    policies[name] = {
      mode: 'normal',
      retryableCodes: [...base.retryableCodes],
      ...(attempts !== undefined ? { maxRetries: attempts } : {}),
      backoff: {
        ...(initialDelayMs !== undefined ? { initialDelayMs } : {}),
        ...(maxDelayMs !== undefined ? { maxDelayMs } : {}),
        ...(jitterRatio !== undefined ? { jitterRatio } : {}),
      },
    }
  }
  return policies
}

/** The shipped policies, untuned, for a classification with no override. */
const SHIPPED_POLICIES: Partial<Record<UpstreamFailureClass, RetryPolicyConfig>> = {}
for (const [name, row] of ROWS) {
  if (row.retry === undefined) continue
  SHIPPED_POLICIES[name] = {
    mode: 'normal',
    retryableCodes: [...row.retry.retryableCodes],
    maxRetries: row.retry.maxRetries,
    backoff: { ...row.retry.backoff },
  }
}

/**
 * The row that owns each gateway error code, built once from the core spine.
 *
 * `GatewayError.taxonomy` is the single source of the code → failure-class
 * mapping; it replaces the old pass over the provider's `fallbackCodes` so the
 * class a code falls back to cannot drift from its status and i18n key. Every
 * code in the taxonomy carries a class, so this lookup is total: an error that
 * arrives without `details.class` lands on a row without a second mapping to
 * keep in step with the first.
 */
const CLASS_BY_CODE = new Map<GatewayErrorCode, UpstreamFailureClass>()
for (const code of Object.keys(GatewayError.taxonomy) as GatewayErrorCode[]) {
  const failureClass: string = GatewayError.taxonomy[code].failureClass
  if (failureClass !== 'none') CLASS_BY_CODE.set(code, failureClass as UpstreamFailureClass)
}

/**
 * The failure class an error code falls back to.
 *
 * A missing entry means the taxonomy grew a code that no row claims; that is a
 * programming error and fails loudly rather than guessing a policy.
 * @param code - the gateway error code.
 * @returns the owning failure class.
 */
function classFromCode(code: GatewayErrorCode): UpstreamFailureClass {
  const name = CLASS_BY_CODE.get(code)
  if (name === undefined) throw new Error(`no failure row owns the gateway error code "${code}"`)
  return name
}

/** The failure classes the routing layer understands. */
const CLASSES = new Set<string>(ROWS.map(([name]) => name))

/**
 * Classify a thrown failure and choose its action.
 * @param error - the thrown value.
 * @param policies - the retry policies to resolve against; defaults to the shipped table.
 * @returns the decision.
 */
export function classifyFailure(
  error: unknown,
  policies: Partial<Record<UpstreamFailureClass, RetryPolicyConfig>> = SHIPPED_POLICIES,
): FailureDecision {
  let failureClass: UpstreamFailureClass = 'transport'
  let status: number | undefined
  let retryAfterMs: number | undefined

  if (error instanceof GatewayError) {
    const declared = error.details.class
    failureClass = typeof declared === 'string' && CLASSES.has(declared)
      ? declared as UpstreamFailureClass
      : classFromCode(error.code)
    const declaredStatus = error.details.status
    if (typeof declaredStatus === 'number') status = declaredStatus
    const declaredDelay = error.details.retryAfterMs
    if (typeof declaredDelay === 'number') retryAfterMs = declaredDelay
  } else if (error instanceof Error && error.name === 'TimeoutError') {
    failureClass = 'timeout'
  } else if (error instanceof Error && error.name === 'AbortError') {
    failureClass = 'cancelled'
  }

  const action = FAILURE_TABLE[failureClass]
  const config = policies[failureClass]
  return {
    failureClass,
    action,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(action === 'retry' && config !== undefined
      ? { policy: resolveRetryPolicy(config, `aifudogs.retry.${failureClass}`) }
      : {}),
  }
}

/**
 * Whether the failure should try another candidate.
 * @param decision - the decision.
 * @returns whether to fail over.
 */
export function shouldFailover(decision: FailureDecision): boolean {
  return decision.action === 'failover'
}

/** The verdict the failover executor acts on. */
export type NextHop = 'retry' | 'failover' | 'give-up'

/**
 * Decide the next hop for a failure the failover executor just observed.
 *
 * The table is the only place the policy is written:
 *
 * - a `failover` row moves as long as a candidate is left;
 * - a `give-up` row rethrows;
 * - a `retry` row rethrows so the layer above can retry on the same candidate,
 *   except that a 429 with no healthy candidate to move to does move, and a
 *   retry row carrying `whenExhausted: 'failover'` (timeout) moves once it
 *   reaches this executor — the retry layer has already spent its budget by
 *   then.
 * @param decision - the failure decision.
 * @param remaining - how many candidates are left to move to.
 * @param isHealthy - whether any of those candidates is healthy.
 * @returns the verdict.
 */
export function nextHop(decision: FailureDecision, remaining: number, isHealthy: boolean): NextHop {
  if (remaining <= 0) return 'give-up'
  if (decision.action === 'failover') return 'failover'
  if (decision.action === 'give-up') return 'give-up'
  // A 429 may move only when every remaining candidate is unhealthy: a healthy
  // alternative makes the retry the better first move.
  if (decision.failureClass === 'rate-limited') return isHealthy ? 'retry' : 'failover'
  return (FAILURE_ROWS[decision.failureClass] as FailureRow).whenExhausted === 'failover' ? 'failover' : 'retry'
}

/**
 * The next retry delay, honouring a provider's `Retry-After`.
 *
 * The provider's value wins over local backoff — it is the server saying when
 * it will be ready. `attempt` is the 1-based retry number.
 * @param decision - the failure decision.
 * @param attempt - the retry attempt number.
 * @param random - a deterministic jitter source for tests.
 * @returns the delay in milliseconds, or `undefined` when no retry is due.
 */
export function nextRetryDelay(
  decision: FailureDecision,
  attempt: number,
  random: () => number = Math.random,
): number | undefined {
  if (decision.action !== 'retry' || decision.policy === undefined) return undefined
  if (decision.retryAfterMs !== undefined) return Math.min(decision.retryAfterMs, decision.policy.maxDelayMs)
  const exponent = Math.min(attempt - 1, 30)
  const exponential = Math.min(decision.policy.initialDelayMs * 2 ** exponent, decision.policy.maxDelayMs)
  const jitter = 1 - decision.policy.jitterRatio + 2 * decision.policy.jitterRatio * random()
  return Math.min(exponential * jitter, decision.policy.maxDelayMs)
}
