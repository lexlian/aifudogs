// SPDX-License-Identifier: Apache-2.0
/**
 * The plugin runtime — the composition root of the gateway's policy layer.
 *
 * The runtime owns three things the plugin contract forbids a plugin from
 * owning:
 *
 * 1. **The order.** Handlers run phase by phase, and within a phase by
 *    priority and then by plugin name. The order is therefore a total order
 *    that does not depend on registration order.
 * 2. **The failure policy.** A throwing plugin is contained, attributed, and
 *    turned into the outcome its policy declares. The policy may be
 *    narrowed per route (the Envoy-shaped surface).
 * 3. **The lifetime.** Every registration a plugin makes is owned by that
 *    plugin's context, so unloading a plugin unwinds exactly what it made.
 *
 * The runtime also records one **span** per phase execution — plugin, phase,
 * duration, and outcome — so the access log carries per-phase latency and a
 * contained failure leaves a trace, not just a counter.
 */

import type { Context, Fiber } from '@aifudogs/cordis'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import type { ChunkInspector } from './chunk.ts'
import { containFailure, DEFAULT_FAILURE_POLICY, resolvePolicy } from './failure.ts'
import type { FailurePolicy, FailureScope } from './failure.ts'
import type { GatewayPlugin } from './define-plugin.ts'
import { emitGuarded } from './emit.ts'
import type { PluginErrorReport } from './error-sink.ts'
import { createConsoleErrorSink } from './error-sink.ts'
import type { ErrorSink } from './error-sink.ts'
import type { AdmissionHandler, HookHandler, HookOptions, HookRegistry } from './hooks.ts'
import { assertPhaseDeclaration, PhaseContributionError, PHASE_ORDER, resolvePhaseOrder } from './phase.ts'
import type { Phase } from './phase.ts'
import { createAdmissionScope } from './admission.ts'
import type { AdmissionInput, AdmissionOutcome } from './admission.ts'
import type { RequestScope } from './scope.ts'
import { createMemoryStateService } from './state.ts'
import type { StateService } from './state.ts'

/** The options a runtime is constructed with. */
export interface GatewayRuntimeOptions {
  /** Where plugin failures are reported. */
  readonly errorSink?: ErrorSink
  /** The state service plugins reach through the runtime. */
  readonly state?: StateService
  /**
   * Receives every phase span — including a contained failure's span, so the
   * trace records what the counter counted.
   */
  readonly spanSink?: (span: PhaseSpan) => void
  /**
   * How many phase spans the runtime retains for {@link GatewayRuntime.phaseSpans}.
   *
   * The buffer is a bounded window: once it is full each new span pushes the
   * oldest one out. Defaults to 512. Must be a positive integer; any other
   * value throws at construction rather than being silently coerced, because a
   * zero or fractional cap would either retain nothing or trim unpredictably.
   */
  readonly maxRetainedSpans?: number
  /**
   * Called once when a request enters a phase that has at least one handler.
   *
   * The runtime stays metric-free: the composition root decides what a phase
   * entry means (a rate denominator, a trace, nothing). `auth` is reported by
   * {@link GatewayRuntime.admit}, because it runs before the request scope
   * exists. A phase with no handler is not reported — there is no gate to
   * measure.
   */
  readonly onPhase?: (phase: Phase) => void
}

/** One handler in the runtime's plan. */
export interface PlannedHandler {
  /** The contributing plugin's name. */
  readonly plugin: string
  /** The phase the handler runs in. */
  readonly phase: Phase
  /** The handler's priority within the phase. */
  readonly priority: number
  /**
   * The handler.
   *
   * An `auth`-phase entry holds an {@link AdmissionHandler} and every other
   * phase holds a {@link HookHandler}; the registry's overloads guarantee the
   * pairing, so the runtime casts at the two call sites rather than carrying a
   * discriminated union through the plan.
   */
  readonly handler: HookHandler | AdmissionHandler
}

/** One inspector in the runtime's chunk plan. */
export interface PlannedInspector {
  /** The contributing plugin's name. */
  readonly plugin: string
  /** The inspector's priority. */
  readonly priority: number
  /** The failure policy the inspector runs under (from its `streamChunk` phase). */
  readonly policy: FailurePolicy
  /** The inspector, carrying the policy so a direct waterfall call obeys it. */
  readonly inspector: ChunkInspector
}

/** The runtime's plan, as reported to the console and to traces. */
export interface PluginOrderEntry {
  /** The contributing plugin's name. */
  readonly plugin: string
  /** The phase the entry belongs to. */
  readonly phase: Phase
  /** The entry's priority within the phase. */
  readonly priority: number
}

/**
 * The immutable projection of the static plugin total order.
 *
 * The order (phase → priority → plugin name) changes only when a plugin
 * registers or disposes. This snapshot is built lazily once the plugins are
 * ready and reused for every request; any contribution change invalidates it,
 * so a snapshot always reflects the current order. The arrays and the map are
 * frozen so a consumer cannot mutate the plan the runtime enforces.
 */
export interface RuntimePlanSnapshot {
  /** Ordered handlers per phase, in execution order. */
  readonly handlers: ReadonlyMap<Phase, readonly PlannedHandler[]>
  /** Ordered chunk inspectors, in execution order. */
  readonly inspectors: readonly PlannedInspector[]
  /** The canonical order of every contribution, as reported to the console. */
  readonly ordering: readonly PluginOrderEntry[]
}

/**
 * One plugin's declaration, as reported to the console.
 *
 * The inventory is the runtime's own plan: the kind the console renders is the
 * plan the runtime enforces, not a second description that can drift.
 */
export interface PluginInventoryEntry {
  /** The plugin's name. */
  readonly name: string
  /** Its declared priority within each phase. */
  readonly priority: number
  /**
   * The phases it joins, in canonical order, with the policy each one runs
   * under and its effective handler priority.
   */
  readonly phases: readonly {
    readonly phase: Phase
    readonly policy: FailurePolicy
    /**
     * The effective handler priority in this phase — the priority of the first
     * handler to run there. When several handlers share a phase, this is their
     * MINIMUM priority, because the first one sets the phase's position in the
     * total order. This is distinct from this plugin's own default `priority`
     * above: a single handler may declare a different priority than the plugin.
     */
    readonly priority: number
  }[]
  /** Whether it also contributes a stream-chunk inspector. */
  readonly streamInspector: boolean
}

/** How one phase execution ended. */
export type PhaseSpanOutcome = 'ok' | 'fail-closed' | 'fail-open' | 'skip'

/** One recorded phase execution — the access log's per-phase latency row. */
export interface PhaseSpan {
  /** The contributing plugin's name. */
  readonly plugin: string
  /** The phase that ran. */
  readonly phase: Phase
  /** The route the request was served on, when one was named. */
  readonly route?: string
  /**
   * The request the span belongs to.
   *
   * The request-level `gen_ai.*` span uses the same id, so a trace joins the
   * phase rows to the request row without a second mapping.
   */
  readonly requestId?: string
  /** The handler's execution time. */
  readonly durationMs: number
  /** How the execution ended. */
  readonly outcome: PhaseSpanOutcome
  /** The failure message, when the execution failed. */
  readonly error?: string
  /** When the phase ran. */
  readonly at: string
  /** The monotonic sequence number; the access log uses it as a cursor. */
  readonly seq?: number
}

/** The options one `run` invocation carries. */
export interface RunOptions {
  /**
   * The route the request was served on.
   *
   * A route may carry per-route failure-policy overrides (the Envoy-shaped
   * surface), so naming the route lets the runtime resolve the
   * policy that applies to this request.
   */
  readonly route?: string
}

/**
 * A per-route failure-policy override, the Envoy-shaped surface.
 *
 * The map is `route → plugin → policy`. A route names its plugin instances
 * in the config; here it also names the policies those instances run under
 * on this route, so a request that a route has protected stays protected
 * even when the plugin's default policy is `fail-open`.
 */
export type RoutePolicyOverrides = Map<string, Partial<Record<string, FailurePolicy>>>

/** The event name the runtime emits with the canonical plugin order. */
export const PLUGIN_ORDER_EVENT = 'gateway/plugin-order'

/** The event name the runtime emits for every contained plugin failure. */
export const PLUGIN_ERROR_EVENT = 'gateway/plugin-error'

/** The counter that counts contained plugin failures. */
export const PLUGIN_ERROR_METRIC = 'gateway_plugin_error_total'

/** The counter that counts failures that a policy allowed to pass. */
export const PLUGIN_DEGRADED_ALLOWED_METRIC = 'gateway_plugin_degraded_allowed_total'

/** The phases that run after the upstream stream has ended. */
export const CLOSING_PHASES: readonly Phase[] = ['complete', 'audit']

/**
 * How many phase spans the runtime retains by default.
 *
 * `phaseSpans()` is a debugging and access-log window, not a ledger: the
 * production path uses `spanSink`, so retaining an unbounded history would be a
 * per-request leak in a long-running gateway.
 */
const DEFAULT_MAX_RETAINED_SPANS = 512

/**
 * The phases a scoped run executes.
 *
 * `auth` is absent because it is the admission boundary: it runs before the
 * request scope exists (D29), through {@link GatewayRuntime.admit}. A run that
 * names it is refused rather than silently skipped.
 *
 * `streamChunk` is absent because it is not a per-request phase: a chunk
 * inspector is contributed with `contributeChunk` and evaluated per delta by
 * `runChunkWaterfall`. Running it once in a scoped pass would be the exact
 * bug the contribution check refuses.
 */
export const REQUEST_PHASES: readonly Phase[] = PHASE_ORDER.filter(
  phase => phase !== 'auth' && phase !== 'streamChunk',
)

/** The phases that run before the first upstream chunk. */
export const OPENING_PHASES: readonly Phase[] = REQUEST_PHASES.filter(phase => !CLOSING_PHASES.includes(phase))

/**
 * The total-order comparator: priority, then plugin name. Never registration
 * order — a plan's entries are sorted with this before they are cached.
 */
function byPriorityThenPlugin(entry: { priority: number; plugin: string }, other: { priority: number; plugin: string }): number {
  if (entry.priority !== other.priority) return entry.priority - other.priority
  if (entry.plugin !== other.plugin) return entry.plugin < other.plugin ? -1 : 1
  return 0
}

/**
 * The composition root for the gateway's first-party policy layer.
 */
export class GatewayRuntime {
  /** The context the runtime composes into. */
  readonly ctx: Context
  /** Where plugin failures are reported. */
  readonly errorSink: ErrorSink
  /** The state service plugins reach through the runtime. */
  readonly state: StateService

  private readonly handlers = new Map<Phase, PlannedHandler[]>()
  private readonly inspectors: PlannedInspector[] = []
  private readonly plugins = new Map<string, GatewayPlugin>()
  private readonly fibers: Fiber[] = []
  private readonly overrides: RoutePolicyOverrides = new Map()
  private readonly spans: PhaseSpan[] = []
  private spanSequence = 0
  private readonly maxSpans: number
  private readonly onPhase: ((phase: Phase) => void) | undefined
  private readonly failureModeAllowedCounts = new Map<string, number>()
  private readonly spanSink: ((span: PhaseSpan) => void) | undefined
  private failures = 0
  /** The cached, frozen total order — invalidated on every contribution change. */
  private snapshotCache: RuntimePlanSnapshot | undefined
  /** How many times the cached plan has been built (a built-once diagnostic). */
  private planBuilds = 0

  constructor(ctx: Context, options: GatewayRuntimeOptions = {}) {
    this.ctx = ctx
    this.errorSink = options.errorSink ?? createConsoleErrorSink()
    this.state = options.state ?? createMemoryStateService()
    this.spanSink = options.spanSink
    const maxSpans = options.maxRetainedSpans ?? DEFAULT_MAX_RETAINED_SPANS
    if (!Number.isInteger(maxSpans) || maxSpans <= 0) {
      throw new Error(
        `aifudogs: maxRetainedSpans must be a positive integer, got ${String(maxSpans)}`,
      )
    }
    this.maxSpans = maxSpans
    this.onPhase = options.onPhase
  }

  /**
   * Register a plugin.
   *
   * The plugin's phase declaration is validated here — an invalid
   * combination throws at registration, not at request time.
   * @param plugin - the plugin.
   * @returns a disposer that unloads the plugin.
   */
  use(plugin: GatewayPlugin): () => void {
    assertPhaseDeclaration(plugin.name, plugin.phases)
    if (this.plugins.has(plugin.name)) {
      throw new Error(`aifudogs: a plugin named "${plugin.name}" is already registered`)
    }
    const fiber = this.ctx.plugin((pluginCtx: Context) => {
      const hooks = this.createRegistry(plugin, pluginCtx)
      return plugin.apply(pluginCtx, hooks)
    })
    this.plugins.set(plugin.name, plugin)
    this.fibers.push(fiber)
    this.emitPluginOrder()
    return () => {
      void fiber.dispose()
      this.plugins.delete(plugin.name)
    }
  }

  /**
   * Override a plugin's failure policy for one route.
   *
   * A route names its plugin instances; here it also names the policies they
   * run under on this route. The override wins over the plugin's declared
   * policy for requests served on the route.
   * @param route - the route name.
   * @param plugin - the plugin name.
   * @param policy - the policy the plugin runs under on the route.
   */
  setRouteOverride(route: string, plugin: string, policy: FailurePolicy): void {
    let entries = this.overrides.get(route)
    if (!entries) {
      entries = {}
      this.overrides.set(route, entries)
    }
    entries[plugin] = policy
  }

  /** The registered plugins, in registration order. */
  get registeredPlugins(): readonly GatewayPlugin[] {
    return [...this.plugins.values()]
  }

  /** How many plugin failures the runtime has contained. */
  get pluginFailureCount(): number {
    return this.failures
  }

  /**
   * How many times the cached plan has been built since construction.
   *
   * A diagnostic sibling of {@link pluginFailureCount}. With no registration
   * change, N requests add exactly one build — the built-once equivalence gate
   *  uses this counter rather than a timing threshold.
   */
  get planBuildCount(): number {
    return this.planBuilds
  }

  /**
   * How many times a plugin's failure was allowed through by its policy —
   * the `failure_mode_allowed` counter.
   * @param plugin - the plugin name.
   * @returns the count.
   */
  failureModeAllowed(plugin: string): number {
    return this.failureModeAllowedCounts.get(plugin) ?? 0
  }

  /**
   * The phase spans recorded so far — the access log's per-phase latency rows.
   *
   * This is a **bounded window**: at most `maxRetainedSpans` spans, oldest
   * first, with older spans trimmed as new ones arrive. A caller that needs one
   * request's complete set takes {@link phaseSpanCursor} before the request and
   * reads {@link phaseSpansSince}, rather than indexing into this array.
   * @returns the retained spans, oldest first.
   */
  phaseSpans(): readonly PhaseSpan[] {
    return this.spans
  }

  /**
   * The cursor for a request's spans.
   *
   * The buffer is bounded, so a caller must take a cursor before the request
   * and ask for the spans after it rather than using an array index.
   * @returns the next span's absolute sequence number.
   */
  phaseSpanCursor(): number {
    return this.spanSequence
  }

  /**
   * The spans recorded after a cursor, oldest first.
   * @param cursor - a value returned by {@link phaseSpanCursor}.
   * @returns the spans newer than the cursor.
   */
  phaseSpansSince(cursor: number): readonly PhaseSpan[] {
    return this.spans.filter(span => (span.seq ?? 0) > cursor)
  }

  /**
   * The handlers that will run in one phase, in execution order.
   *
   * The order is priority, then plugin name — never registration order.
   * @param phase - the phase.
   * @returns the ordered handlers.
   */
  plan(phase: Phase): readonly PlannedHandler[] {
    return this.snapshot().handlers.get(phase) ?? []
  }

  /**
   * The plugin inventory: every registered plugin, its phases, the failure
   * policy that applies in each one and the effective handler priority there.
   *
   * Sorted by name so the report is stable across registrations. The same
   * declaration the runtime enforces is the one reported — a console that
   * rendered a separate list could describe a plan the gateway does not run.
   * @returns the inventory, by plugin name.
   */
  inventory(): readonly PluginInventoryEntry[] {
    const inspectors = new Set(this.inspectors.map(entry => entry.plugin))
    // The phases reported are the phases the runtime will execute, not the
    // declaration. Registration refuses a contribution outside the
    // declaration, so the two agree by construction; deriving from the plan
    // means a declared phase that contributes nothing is not reported as if
    // it ran.
    // Each phase's effective priority is the minimum of its handlers': the
    // first handler to run sets the phase's position in the total order. A Map
    // keeps the first-seen (canonical) phase order even when a later handler
    // lowers the recorded priority.
    const phasesByPlugin = new Map<string, Map<Phase, number>>()
    for (const entry of this.ordering()) {
      const phases = phasesByPlugin.get(entry.plugin) ?? new Map<Phase, number>()
      const recorded = phases.get(entry.phase)
      if (recorded === undefined || entry.priority < recorded) phases.set(entry.phase, entry.priority)
      phasesByPlugin.set(entry.plugin, phases)
    }
    return [...this.plugins.values()]
      .map(plugin => ({
        name: plugin.name,
        priority: plugin.priority,
        phases: [...(phasesByPlugin.get(plugin.name) ?? [])].map(([phase, priority]) => ({
          phase,
          policy: plugin.policyFor(phase),
          priority,
        })),
        streamInspector: inspectors.has(plugin.name),
      }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  }

  /**
   * The chunk inspectors, in execution order.
   * @returns the ordered inspectors.
   */
  chunkInspectors(): readonly PlannedInspector[] {
    return this.snapshot().inspectors
  }

  /**
   * The chunk inspectors a request should run, from the cached plan.
   *
   * The http call sites use this instead of sorting on every stream. It is the
   * same projection as {@link chunkInspectors}; the distinct name marks the
   * per-request seam the routes consume.
   * @returns the ordered inspectors.
   */
  inspectorsForRequest(): readonly PlannedInspector[] {
    return this.snapshot().inspectors
  }

  /**
   * The canonical order of every registered contribution.
   * @returns the order, as the console and traces report it.
   */
  ordering(): readonly PluginOrderEntry[] {
    return this.snapshot().ordering
  }

  /**
   * The cached, frozen total order — built at most once per registration
   * generation.
   *
   * Callers on the request path call this only after {@link ready}, so a build
   * never captures a plugin body that has not run yet; and every contribution
   * change invalidates the cache, so it can never go stale.
   * @returns the frozen plan snapshot.
   */
  snapshot(): RuntimePlanSnapshot {
    return (this.snapshotCache ??= this.buildSnapshot())
  }

  /** Discard the cached plan after a contribution was added or removed. */
  private invalidatePlan(): void {
    this.snapshotCache = undefined
  }

  /** Build the frozen plan from the live contributions, once per generation. */
  private buildSnapshot(): RuntimePlanSnapshot {
    const handlers = new Map<Phase, readonly PlannedHandler[]>()
    for (const phase of resolvePhaseOrder()) {
      handlers.set(phase, Object.freeze([...(this.handlers.get(phase) ?? [])].sort(byPriorityThenPlugin)))
    }
    const ordering: PluginOrderEntry[] = []
    for (const phase of resolvePhaseOrder()) {
      for (const handler of handlers.get(phase) ?? []) {
        ordering.push({ plugin: handler.plugin, phase, priority: handler.priority })
      }
    }
    this.planBuilds++
    return {
      handlers: Object.freeze(handlers) as ReadonlyMap<Phase, readonly PlannedHandler[]>,
      inspectors: Object.freeze([...this.inspectors].sort(byPriorityThenPlugin)),
      ordering: Object.freeze(ordering),
    }
  }

  /**
   * Wait until every registered plugin's body has run.
   *
   * Cordis loads a plugin asynchronously, so a plugin's contributions appear
   * one tick after it is registered. The runtime awaits the pending loads
   * before it runs a request; this method exposes the same wait to a caller
   * that inspects the plan.
   */
  async ready(): Promise<void> {
    await Promise.all(this.fibers.map(fiber => Promise.resolve(fiber)))
  }

  /**
   * Run a request through the phases.
   *
   * Every phase runs in the canonical order; within a phase, the handlers run
   * in the plan's order. A handler that throws is contained and its policy
   * decides the outcome.
   * @param scope - the request's scope.
   * @param request - the canonical request.
   * @param phases - the phases to run; defaults to all of them.
   * @param options - the invocation's options, including the route.
   */
  async run(
    scope: RequestScope,
    request: GatewayRequest,
    phases: readonly Phase[] = REQUEST_PHASES,
    options: RunOptions = {},
  ): Promise<void> {
    if (phases.includes('auth')) {
      throw new Error(
        'aifudogs: the "auth" phase runs only through GatewayRuntime.admit(), before the request scope exists',
      )
    }
    if (phases.includes('streamChunk')) {
      throw new Error(
        'aifudogs: the "streamChunk" surface is per-delta; run chunkInspectors() through runChunkWaterfall instead',
      )
    }
    await this.ready()
    // Build the cached plan once per registration generation, not once per
    // phase or per request. `await ready()` above guarantees every plugin body
    // has contributed before the snapshot is taken.
    const plan = this.snapshot().handlers
    for (const phase of resolvePhaseOrder()) {
      if (!phases.includes(phase)) continue
      const handlers = plan.get(phase) ?? []
      // A phase nobody handles has no gate to measure: reporting it would be a
      // fabricated 100 % (D-C10-8).
      if (handlers.length === 0) continue
      this.onPhase?.(phase)
      for (const entry of handlers) {
        if (scope.isDisabled(entry.plugin)) continue
        const started = performance.now()
        try {
          await (entry.handler as HookHandler)(scope, request)
          this.recordSpan(entry, options.route, { outcome: 'ok', durationMs: performance.now() - started }, scope.requestId)
        } catch (error) {
          const durationMs = performance.now() - started
          await this.handleFailure(entry, scope, error, options.route, durationMs)
        }
      }
    }
  }

  /**
   * Admit one request: run the `auth`-phase plugins and report the principal.
   *
   * This is the identity boundary (D29). It deliberately runs **before** the
   * request scope is minted, so the scope can carry a required, immutable
   * principal, and so a rejected request never allocates a Cordis fiber.
   *
   * A plugin that throws is contained by its failure policy. A `fail-closed`
   * auth plugin therefore refuses the request; admission reports it as
   * `unavailable` rather than as a bad credential, because the caller did
   * nothing wrong.
   * @param input - the admission record.
   * @param options - the invocation's options, including the route.
   * @returns the admitted principal, or the reason there is none.
   */
  async admit(input: AdmissionInput, options: RunOptions = {}): Promise<AdmissionOutcome> {
    await this.ready()
    const admission = createAdmissionScope(input)
    // Auth is admitted from the same cached plan the request phases use. A
    // snapshot is only taken after `ready()`, so no registration is missed.
    const handlers = this.snapshot().handlers.get('auth') ?? []
    // The admission gate is measured once per attempt, before the scope exists
    // (D-C10-8). A phase with no handler has no gate to measure.
    if (handlers.length > 0) this.onPhase?.('auth')
    let authFailed = false
    for (const entry of handlers) {
      if (admission.scope.isDisabled(entry.plugin)) continue
      const started = performance.now()
      try {
        await (entry.handler as AdmissionHandler)(admission.scope)
        this.recordSpan(entry, options.route, { outcome: 'ok', durationMs: performance.now() - started }, admission.scope.requestId)
      } catch (error) {
        // Any auth handler that throws means the gateway could not decide —
        // whether the policy refuses the admission or lets it continue without
        // the plugin's effect. The failure is not the caller's fault.
        authFailed = true
        const durationMs = performance.now() - started
        try {
          await this.handleFailure(entry, admission.scope, error, options.route, durationMs)
        } catch {
          // A `fail-closed` auth plugin refuses the admission. That is a
          // refusal to report, not an exception to throw at the edge: the
          // request simply has no principal.
        }
      }
    }
    const principal = admission.principal()
    if (principal !== undefined) {
      return { ok: true, principal, tenant: principal.tenant, state: admission.state() }
    }
    // A contained auth failure is an outage, not a bad credential: the caller
    // supplied whatever they supplied, and *we* could not decide. The record is
    // a local, not a scan of the span buffer, because the buffer is bounded and
    // trims older spans.
    return { ok: false, reason: authFailed ? 'unavailable' : 'unauthenticated', state: admission.state() }
  }

  /**
   * Emit the canonical plugin order for observability.
   */
  emitPluginOrder(): void {
    const result = emitGuarded(this.ctx, PLUGIN_ORDER_EVENT, this.ordering())
    for (const error of result.errors) {
      this.errorSink.report({
        plugin: PLUGIN_ORDER_EVENT,
        phase: 'request',
        policy: 'fail-open',
        requestId: '',
        error,
        at: new Date().toISOString(),
      })
    }
  }

  /**
   * Contain a plugin failure and apply the policy that governs it.
   *
   * The policy is resolved route-first: a per-route override wins over the
   * plugin's declaration, which wins over the default.
   * @param entry - the failing handler.
   * @param scope - the request's scope.
   * @param error - the thrown value.
   * @param route - the route the request was served on, when one was named.
   * @param durationMs - the handler's execution time.
   * @throws a `GatewayError` when the governing policy is `fail-closed`.
   */
  private async handleFailure(
    entry: PlannedHandler,
    scope: FailureScope,
    error: unknown,
    route: string | undefined,
    durationMs: number,
  ): Promise<void> {
    const policy = this.policyFor(entry.plugin, entry.phase, route)
    this.failures++
    await this.state.increment(`${PLUGIN_ERROR_METRIC}:${entry.plugin}`)
    const message = error instanceof Error ? error.message : String(error)
    await containFailure({
      plugin: entry.plugin,
      phase: entry.phase,
      error,
      policy,
      scope,
      // Route data is a caller-side fact: the waterfall has no route to pass.
      details: { route },
      onReport: (report) => {
        const pluginReport: PluginErrorReport = {
          plugin: report.plugin,
          phase: report.phase,
          policy: report.policy,
          requestId: report.requestId,
          error: report.error,
          deliberate: report.deliberate,
          at: report.at,
        }
        this.errorSink.report(pluginReport)
        const emitted = emitGuarded(this.ctx, PLUGIN_ERROR_EVENT, pluginReport)
        for (const emittedError of emitted.errors) {
          this.errorSink.report({
            plugin: PLUGIN_ERROR_EVENT,
            phase: report.phase,
            policy: 'fail-open',
            requestId: report.requestId,
            error: emittedError,
            at: new Date().toISOString(),
          })
        }
      },
      onOutcome: async (outcome) => {
        if (outcome === 'fail-closed') {
          this.recordSpan(entry, route, { outcome: 'fail-closed', durationMs, error: message }, scope.requestId)
          // A plugin that refused deliberately (a 403 from the authorize phase,
          // a 402 from the budget phase) keeps its own status and code: the
          // shared executor rethrows it unchanged rather than wrapping it as
          // `plugin_failure`, which would turn a decision into a 500.
          return
        }
        // The request continues without the plugin's effect. Both `fail-open` and
        // `skip` allow the failure through, so both feed the failure-mode counter.
        this.failureModeAllowedCounts.set(entry.plugin, (this.failureModeAllowedCounts.get(entry.plugin) ?? 0) + 1)
        await this.state.increment(`${PLUGIN_DEGRADED_ALLOWED_METRIC}:${entry.plugin}`)
        this.recordSpan(entry, route, { outcome, durationMs, error: message }, scope.requestId)
      },
    })
  }

  /**
   * Resolve the failure policy that governs one plugin on one phase of one
   * route: the route override first, then the plugin's declaration, then the
   * default.
   * @param plugin - the plugin name.
   * @param phase - the phase.
   * @param route - the route, when one was named.
   * @returns the policy.
   */
  private policyFor(plugin: string, phase: Phase, route: string | undefined): FailurePolicy {
    if (route !== undefined) {
      const override = this.overrides.get(route)?.[plugin]
      if (override !== undefined) return override
    }
    const declared = this.plugins.get(plugin)?.policyFor(phase)
    return declared ?? resolvePolicy(DEFAULT_FAILURE_POLICY, phase)
  }

  /**
   * Record one phase span.
   * @param entry - the executed handler.
   * @param route - the route, when one was named.
   * @param span - the execution's outcome and duration.
   */
  private recordSpan(
    entry: PlannedHandler,
    route: string | undefined,
    span: { outcome: PhaseSpanOutcome; durationMs: number; error?: string },
    requestId?: string,
  ): void {
    const record: PhaseSpan = {
      plugin: entry.plugin,
      phase: entry.phase,
      ...(route !== undefined ? { route } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      durationMs: span.durationMs,
      outcome: span.outcome,
      ...(span.error !== undefined ? { error: span.error } : {}),
      at: new Date().toISOString(),
      seq: ++this.spanSequence,
    }
    this.spans.push(record)
    if (this.spans.length > this.maxSpans) this.spans.shift()
    try {
      this.spanSink?.(record)
    } catch {
      // A broken tracer must not take the request down.
    }
  }

  /**
   * Build the contribution surface handed to one plugin.
   *
   * Every contribution is registered through the plugin's own context, so it
   * unwinds with the plugin.
   * @param plugin - the plugin the surface belongs to.
   * @param pluginCtx - the plugin's own context.
   * @returns the registry.
   */
  private createRegistry(plugin: GatewayPlugin, pluginCtx: Context): HookRegistry {
    const runtime = this
    const registry: HookRegistry = {
      on(phase: Phase, handler: HookHandler | AdmissionHandler, options?: HookOptions): () => void {
        if (phase === 'streamChunk') {
          throw new PhaseContributionError(
            plugin.name,
            phase,
            plugin.phases,
            'streamChunk is a per-delta contribution; use contributeChunk()',
          )
        }
        if (!plugin.phases.includes(phase)) {
          throw new PhaseContributionError(plugin.name, phase, plugin.phases, 'the declared phases are the only phases a plugin may join')
        }
        const entry: PlannedHandler = {
          plugin: plugin.name,
          phase,
          priority: options?.priority ?? plugin.priority,
          handler,
        }
        const disposable = pluginCtx.effect(() => {
          const list = runtime.handlers.get(phase) ?? []
          list.push(entry)
          runtime.handlers.set(phase, list)
          runtime.invalidatePlan()
          return () => {
            const current = runtime.handlers.get(phase)
            if (!current) return
            const index = current.indexOf(entry)
            if (index >= 0) {
              current.splice(index, 1)
              runtime.invalidatePlan()
            }
          }
        }, `gateway.hook(${plugin.name}, ${phase})`)
        return () => {
          void disposable()
        }
      },
      contributeChunk(inspector: ChunkInspector, options?: HookOptions): () => void {
        if (!plugin.phases.includes('streamChunk')) {
          throw new PhaseContributionError(
            plugin.name,
            'streamChunk',
            plugin.phases,
            'a chunk inspector requires the streamChunk phase in the declaration',
          )
        }
        const policy = plugin.policyFor('streamChunk')
        const entry: PlannedInspector = {
          plugin: plugin.name,
          priority: options?.priority ?? plugin.priority,
          policy,
          // The policy rides on the inspector so a caller that maps
          // `entry.inspector` into the waterfall (as the routes do) cannot
          // drop the failure direction.
          inspector: { ...inspector, policy },
        }
        const disposable = pluginCtx.effect(() => {
          runtime.inspectors.push(entry)
          runtime.invalidatePlan()
          return () => {
            const index = runtime.inspectors.indexOf(entry)
            if (index >= 0) {
              runtime.inspectors.splice(index, 1)
              runtime.invalidatePlan()
            }
          }
        }, `gateway.chunk(${plugin.name})`)
        return () => {
          void disposable()
        }
      },
    }
    return registry
  }
}
