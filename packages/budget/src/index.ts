// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-budget` — budget snapshots and window arithmetic.
 *
 * | Concern | Module |
 * |---|---|
 * | The snapshot and its validation (D32) | {@link snapshot.ts} |
 * | Windows, the 5-hour anchor, and reservation keys | {@link window.ts} |
 * | The pre-verified install, single-flight, monotonic | {@link reload.ts} |
 *
 * The package has no SQL and no HTTP client of its own: the signed gateway
 * config bundle is the transport, and the `budget` phase plugin depends on
 * this package for the types and the window arithmetic, not for transport.
 */

export {
  BUDGET_TARGET_KINDS,
  BUDGET_WINDOWS,
  canonicalJson,
  mergeSnapshots,
  validateSnapshot,
} from './snapshot.ts'
export type {
  BudgetException,
  BudgetLimit,
  BudgetSnapshot,
  BudgetTagInfo,
  BudgetTargetKind,
  BudgetWindow,
  RateLimit,
  SnapshotVerification,
} from './snapshot.ts'

export {
  anchorAtFor,
  budgetKey,
  FIVE_HOURS_MS,
  isValidTimeZone,
  rateLimitKey,
  resolveTimezone,
  systemTimezone,
  targetSegment,
  WEEK_MS,
  windowSegment,
  windowStart,
  windowTtlSeconds,
} from './window.ts'
export type { RateLimitDimension } from './window.ts'

export { rateLabel, spendLabel, targetLabel, unitPathLabel } from './labels.ts'
export type { TargetIdentity } from './labels.ts'

export { budgetIndexFor, buildBudgetIndex } from './limits-index.ts'
export type { BudgetIndex } from './limits-index.ts'

export {
  createRedisOnceStore,
  MemoryOnceStore,
  onceWarningGate,
  WARNING_MARK_TTL_SECONDS,
} from './warning.ts'
export type { BudgetOnceStore, RedisSetNxLike } from './warning.ts'

export { BudgetReloader } from './reload.ts'
export type { BudgetReloaderOptions, ReloadOutcome, ReloadTrigger } from './reload.ts'
