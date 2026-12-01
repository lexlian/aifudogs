// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-routing` — fallback classification, retry mapping, the
 * failover walk, per-target cooldown, and credential injection.
 *
 * | Concern | Module |
 * |---|---|
 * | Fallback table and retry policy | {@link failures.ts} |
 * | Retry scheduling inside one pair (D67) | {@link retry.ts} |
 * | The candidate walk (D73) | {@link failover.ts} |
 * | Credential injection | `@aifudogs/gateway-core`'s `credentials.ts` |
 * | Per-target cooldown (D72) | {@link cooldown.ts} |
 *
 * A model address — `<provider>/<model>` or `<virtual_model>` — is resolved by
 * the registry, which owns the model graph; this package consumes the ordered
 * pair list it returns. Tier-based routing and cost/latency candidate ordering
 * are gone: the VM's admin order is the order, and
 * health may skip a pair but never move it.
 *
 * The credential helpers moved to `gateway-core` so the provider adapter
 * can resolve its own reference without a cycle; they are re-exported here so
 * every existing import of this package keeps working.
 */

import {
  bodyCarriesNoSecret,
  createEnvironmentCredentialResolver,
  createProviderCredentialResolver,
  createStaticCredentialResolver,
  credentialFromProvider,
  injectCredential,
  redactHeaders,
} from '@aifudogs/gateway-core'
import type {
  CredentialProviderLike,
  CredentialResolver,
  CredentialTarget,
  InjectedCredential,
  ProviderCredentialDescriptor,
} from '@aifudogs/gateway-core'

export {
  FAILURE_TABLE,
  classifyFailure,
  nextHop,
  nextRetryDelay,
  retryPolicies,
  shouldFailover,
} from './failures.ts'
export type { FailureAction, FailureDecision, NextHop, RetryClassTuning, RetryTuning } from './failures.ts'

export {
  DEFAULT_MAX_RETRY_AFTER_MS,
  DEFAULT_RETRY_TOTAL_TIMEOUT_MS,
  retryDispatch,
} from './retry.ts'
export type { RetryDispatchOptions, RetryEvent } from './retry.ts'

// `FAILOVER_ATTEMPTS` is re-exported from failover.ts, which binds it to
// core's single key — the old public name stays valid without a second truth.
export { FAILOVER_ATTEMPTS, failoverDispatch } from './failover.ts'
export type { FailoverAttempt, FailoverOptions } from './failover.ts'

export {
  bodyCarriesNoSecret,
  createEnvironmentCredentialResolver,
  createProviderCredentialResolver,
  createStaticCredentialResolver,
  credentialFromProvider,
  injectCredential,
  redactHeaders,
}
export type {
  CredentialProviderLike,
  CredentialResolver,
  CredentialTarget,
  InjectedCredential,
  ProviderCredentialDescriptor,
}

export {
  DEFAULT_COOLDOWN_MAX_MS,
  DEFAULT_COOLDOWN_WINDOW_MS,
  MemoryCooldownStore,
  TargetCooldown,
  cooldownTargetId,
} from './cooldown.ts'
export type {
  CoolOptions,
  CooldownAwaitable,
  CooldownStore,
  CooldownTarget,
  MemoryCooldownStoreOptions,
  TargetCooldownOptions,
} from './cooldown.ts'
