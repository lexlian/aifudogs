// SPDX-License-Identifier: Apache-2.0
/**
 * Readiness.
 *
 * `/healthz` answers "is the process alive?" and never consults a dependency.
 * `/readyz` answers "should this instance take traffic?" and does: it is ready
 * only after the warm-up ramp, while not draining, with the state store
 * reachable and a policy bundle active. A freshly started instance therefore
 * does not take full traffic immediately, and a draining one stops being
 * routed to before it stops answering.
 *
 * The optional `upstreams` source reports the local model servers an operator
 * opted to watch (`upstream-probe.ts`). It is reported, not enforced: a
 * `loading` upstream keeps the instance ready unless the operator marked that
 * upstream `required`, and a deployment with no probe omits the block entirely
 * — an absent probe is not a fault.
 */

import type { UpstreamProbeResult, UpstreamProbeSource } from './upstream-probe.ts'

/** A readiness check's outcome. */
export interface ReadinessCheck {
  /** The check's name. */
  readonly name: string
  /** Whether the check passed. */
  readonly ok: boolean
  /** Human-readable detail. */
  readonly detail?: string
}

/** The full readiness report. */
export interface ReadinessReport {
  /** Whether the instance should receive traffic. */
  readonly ready: boolean
  /** The first failed check's name, or `ok`. */
  readonly status: string
  /** Every check, in evaluation order. */
  readonly checks: readonly ReadinessCheck[]
  /**
   * The local runtimes this instance watches, when a probe was configured.
   * Absent — never an empty array — when no probe exists.
   */
  readonly upstreams?: readonly UpstreamProbeResult[]
  /** The registry bundle generation, when this data plane follows a control plane. */
  readonly registry?: RegistryReadinessStatus
  /**
   * The gateway config bundle report. A staged `deploymentConfig` is reported
   * here as `pendingSections`, and per-section faults as `sectionErrors`;
   * neither becomes a failing check, so a pending restart or an absent optional
   * section never fails `/readyz`.
   */
  readonly bundle?: GatewayBundleReadinessStatus
}

/** The signed gateway-config-bundle install state, reported but never enforced. */
export interface GatewayBundleReadinessStatus {
  readonly appliedVersion?: number
  readonly pendingSections?: readonly string[]
  readonly degradations?: readonly string[]
  /**
   * The last error for each named section: a failing apply
   * callback's message, or the wire reason for an absent / degraded section.
   * Reported only — a pending restart or an absent optional section still
   * answers 200 from `/readyz`.
   */
  readonly sectionErrors?: Partial<Record<string, string>>
  readonly generation?: string
  readonly lastRejection?: { readonly code: string; readonly reason: string }
  readonly lastVerifiedAt?: string
}

/** The registry-install state exposed without coupling HTTP to distribution. */
export interface RegistryReadinessStatus {
  readonly installedGeneration?: number
  readonly registryGeneration: string
  readonly lastRejection?: { readonly code: string; readonly reason: string }
  readonly providers: number
  readonly models: number
}

/** The options readiness is built with. */
export interface ReadinessOptions {
  /** The warm-up ramp; readiness reports `warming` until it elapses. */
  readonly rampMs?: number
  /** Whether the state store is reachable. */
  readonly stateStoreOk?: () => boolean | Promise<boolean>
  /** The active policy bundle's generation, when policy-driven. */
  readonly bundleGeneration?: () => string | undefined
  /** The clock, injected so the ramp is testable without waiting. */
  readonly now?: () => number
  /**
   * The opt-in probe over local model servers. When absent,
   * the report has no `upstreams` block and readiness never dials a provider.
   */
  readonly upstreams?: UpstreamProbeSource
  /** The signed-registry installer status, when configured. */
  readonly registryStatus?: () => RegistryReadinessStatus
  /** The gateway config bundle install status, when configured (report only). */
  readonly bundleStatus?: () => GatewayBundleReadinessStatus
}

/**
 * The instance's readiness state machine.
 */
export class Readiness {
  private readonly rampMs: number
  private readonly stateStoreOk: () => boolean | Promise<boolean>
  private readonly bundleGeneration: () => string | undefined
  private readonly now: () => number
  private readonly upstreams: UpstreamProbeSource | undefined
  private readonly registryStatus: (() => RegistryReadinessStatus) | undefined
  private readonly bundleStatus: (() => GatewayBundleReadinessStatus) | undefined
  private readonly startedAt: number
  private draining = false

  constructor(options: ReadinessOptions = {}) {
    this.rampMs = options.rampMs ?? 0
    this.stateStoreOk = options.stateStoreOk ?? (() => true)
    this.bundleGeneration = options.bundleGeneration ?? (() => 'local')
    this.now = options.now ?? (() => Date.now())
    this.upstreams = options.upstreams
    this.registryStatus = options.registryStatus
    this.bundleStatus = options.bundleStatus
    this.startedAt = this.now()
  }

  /**
   * Mark the instance as draining. Readiness reports not-ready from here on,
   * so a load balancer stops routing to it before it stops answering.
   */
  drain(): void {
    this.draining = true
  }

  /** Whether the instance is draining. */
  get isDraining(): boolean {
    return this.draining
  }

  /**
   * Evaluate every readiness check.
   * @returns the report.
   */
  async report(): Promise<ReadinessReport> {
    const checks: ReadinessCheck[] = []

    const elapsed = this.now() - this.startedAt
    checks.push({
      name: 'ramp',
      ok: elapsed >= this.rampMs,
      detail: elapsed >= this.rampMs ? 'warm' : `warming (${elapsed}ms of ${this.rampMs}ms)`,
    })

    checks.push({
      name: 'drain',
      ok: !this.draining,
      detail: this.draining ? 'draining' : 'serving',
    })

    let storeOk = false
    try {
      storeOk = await this.stateStoreOk()
    } catch {
      storeOk = false
    }
    checks.push({ name: 'state-store', ok: storeOk, detail: storeOk ? 'reachable' : 'unreachable' })

    const generation = this.bundleGeneration()
    checks.push({
      name: 'policy-bundle',
      ok: generation !== undefined,
      detail: generation ?? 'no active bundle',
    })

    // The upstream probe is opt-in: no source — or a source with no targets —
    // means no block and no check, so a deployment that never configured one
    // cannot fail readiness for it and cannot read a fabricated empty list.
    let upstreams: readonly UpstreamProbeResult[] | undefined
    if (this.upstreams !== undefined) {
      let probed: readonly UpstreamProbeResult[]
      try {
        probed = await this.upstreams.probe()
      } catch {
        // A broken probe is a reporting gap, not a readiness failure.
        probed = []
      }
      if (probed.length > 0) {
        upstreams = probed
        const required = probed.filter(result => result.required)
        // `skipped` and `loading` are states an operator opted to observe; only
        // a **required** upstream that is not serving makes the instance unready.
        const failing = required.filter(result => result.state === 'unreachable')
        const loading = required.filter(result => result.state === 'loading')
        checks.push({
          name: 'upstreams',
          ok: failing.length === 0 && loading.length === 0,
          detail: required.length === 0
            ? `${probed.length} probed, none required`
            : failing.length > 0
              ? `${failing.map(result => result.id).join(', ')} unreachable`
              : loading.length > 0
                ? `${loading.map(result => result.id).join(', ')} loading`
                : `${required.length} required, ready`,
        })
      }
    }

    const failed = checks.find(check => !check.ok)
    return {
      ready: failed === undefined,
      status: failed?.name ?? 'ok',
      checks,
      ...(upstreams === undefined ? {} : { upstreams }),
      ...(this.registryStatus === undefined ? {} : { registry: this.registryStatus() }),
      ...(this.bundleStatus === undefined ? {} : { bundle: this.bundleStatus() }),
    }
  }
}
