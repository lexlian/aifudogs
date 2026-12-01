// SPDX-License-Identifier: Apache-2.0
/**
 * Policy-bundle distribution (D37).
 *
 * The control plane compiles and signs a bundle, keeps it in memory, and hands
 * it to every subscriber. A refresh is **single-flight** and **monotonic**: a
 * generation that failed to compile never becomes current, and a subscriber
 * sees whole bundles in order, never a partial one.
 *
 * The transport is chosen by the caller. This module owns the document
 * lifetime; the control server owns the SSE response and the data plane's
 * client owns the reconnect.
 */

import type { ConfigBundle } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator } from '@aifudogs/gateway-policy'
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  Scope,
} from '@aifudogs/gateway-policy'
import type { AdminPolicy } from './api.ts'

/** Compile one generation. The version is supplied by the distributor. */
export type PolicyCompiler = (version: number) => Promise<ConfigBundle>

/** The distributor's options. */
export interface PolicyDistributorOptions {
  /**
   * The revision this distributor continues from.
   *
   * The revision must outlive the process: a data plane caches the last
   * verified bundle and refuses one that is not newer, so a control plane that
   * restarted at 1 would have every change ignored until it caught up.
   * Defaults to 0 (a fresh deployment).
   */
  readonly initialVersion?: number
  /**
   * Record a revision that has been published.
   *
   * Called after the bundle becomes current and before `refresh()` resolves;
   * a rejection is the caller's to surface, and the in-memory revision has
   * already advanced so the next compile does not reuse the number.
   */
  readonly onPublished?: (version: number) => Promise<void> | void
}

/** The in-memory distributor. */
export class PolicyDistributor {
  private readonly compile: PolicyCompiler
  private readonly onPublished: (version: number) => Promise<void> | void
  private bundle: ConfigBundle | undefined
  private version: number
  private inflight: Promise<ConfigBundle> | undefined
  private readonly listeners = new Set<(bundle: ConfigBundle) => void>()

  constructor(compile: PolicyCompiler, options: PolicyDistributorOptions = {}) {
    this.compile = compile
    this.version = options.initialVersion ?? 0
    this.onPublished = options.onPublished ?? (() => { /* the caller keeps no record */ })
  }

  /** The current bundle, or `undefined` before the first compile. */
  current(): ConfigBundle | undefined {
    return this.bundle
  }

  /** The current version, 0 before the first compile. */
  currentVersion(): number {
    return this.version
  }

  /**
   * Compile the next generation and publish it.
   *
   * A concurrent refresh is joined: the policy store is read once per observed
   * change, not once per caller. A compile failure leaves the previous bundle
   * current and rejects the caller.
   * @returns the new bundle.
   */
  async refresh(): Promise<ConfigBundle> {
    if (this.inflight !== undefined) return this.inflight
    const promise = (async () => {
      const next = await this.compile(this.version + 1)
      this.bundle = next
      this.version = next.version
      // Persist before any subscriber sees it: a data plane that caches this
      // revision and a control plane that forgets it is the one combination
      // that cannot recover without a manual cache purge.
      await this.onPublished(this.version)
      for (const listener of this.listeners) listener(next)
      return next
    })().finally(() => {
      this.inflight = undefined
    })
    this.inflight = promise
    return promise
  }

  /**
   * Subscribe to published bundles.
   * @param listener - called for each new bundle.
   * @returns the unsubscribe function.
   */
  subscribe(listener: (bundle: ConfigBundle) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}


/**
 * The mutable admin policy the router calls.
 *
 * A swap builds the next evaluator first and assigns it as one reference, so a
 * request is decided against exactly one bundle; a bundle that fails to verify
 * never becomes current.
 */
export class LiveAdminPolicy implements AdminPolicy {
  private current: PolicyEvaluator

  constructor(initial: PolicyEvaluator) {
    this.current = initial
  }

  authorize(request: AuthorizationRequest): AuthorizationDecision {
    return this.current.authorize(request)
  }

  effectiveScope(principalId: string, orgId: string): Scope | undefined {
    return this.current.effectiveScope(principalId, orgId)
  }

  /**
   * Build and install the next evaluator.
   * @param bundle - the new signed bundle.
   * @param signer - the verifier.
   */
  async swap(bundle: ConfigBundle, signer: { sign(canonical: string): string }): Promise<void> {
    this.current = await PolicyEvaluator.create(bundle, { signer })
  }
}
