// SPDX-License-Identifier: Apache-2.0
/**
 * The phase layer.
 *
 * Cordis orders listeners by registration order, which the gateway's contract
 * forbids: *"registration order is never relied upon."* The phase layer
 * replaces that with a declared slot — the plugin names a phase, the registry
 * owns the number. The pattern is copied from the harness's own
 * `ctx.systemPrompt.getSectionOrder(...)`.
 *
 * Two tables drive this module:
 *
 * - `PHASES` — the canonical total order. The numbers are the published
 *   default order: "where does my plugin go?" is answerable without reading
 *   every other plugin's config.
 * - `PHASE_INVARIANTS` — the *documented* constraints ("auth always precedes
 *   budget/route/upstream"). The runtime derives the execution order from
 *   this graph and uses the numbers only as the deterministic tiebreak, so a
 *   constraint can never be violated by accident.
 */

/** The canonical phase slots and their published order numbers. */
export const PHASES = {
  request: 10,
  auth: 20,
  authorize: 25,
  // The egress guard sits between `authorize` and `budget`: a blocked
  // request must not reserve budget, spend CPU on compression, or hash the
  // cache key, and the guardrail's `revise` must precede the cache key so
  // the key covers the bytes that actually egress.
  egressGuard: 28,
  budget: 30,
  compress: 35,
  cacheLookup: 40,
  route: 70,
  upstream: 90,
  streamChunk: 100,
  complete: 110,
  audit: 120,
} as const

/** A phase slot. */
export type Phase = keyof typeof PHASES

/** The default priority within a phase. Lower numbers run earlier. */
export const DEFAULT_PRIORITY = 0

/** The phases in canonical order. */
export const PHASE_ORDER: readonly Phase[] = Object.keys(PHASES).sort(
  (left, right) => PHASES[left as Phase] - PHASES[right as Phase],
) as Phase[]

/** A documented ordering constraint between two phases. */
export interface PhaseInvariant {
  /** The phase that must run first. */
  readonly before: Phase
  /** The phases that must run after it. */
  readonly after: readonly Phase[]
  /** Why the constraint exists. */
  readonly rationale: string
}

/**
 * The ordering constraints the gateway enforces. These are the invariants the
 * phase table documents; the runtime executes phases in an order derived from
 * this graph, so a violation is impossible rather than merely discouraged.
 */
export const PHASE_INVARIANTS: readonly PhaseInvariant[] = [
  {
    before: 'request',
    after: PHASE_ORDER.filter(p => p !== 'request'),
    // D29: admission is the identity boundary and runs the `auth` handlers
    // before a request scope exists. `request` is therefore first among the
    // scope-bound phases, not before admission — no unauthenticated request
    // ever reaches it.
    rationale: 'The first scope-bound phase. Admission runs auth before the scope exists, so nothing scope-bound runs for a refused admission.',
  },
  { before: 'auth', after: ['authorize', 'budget', 'route', 'upstream'], rationale: 'Always before authorize, budget, route, and upstream.' },
  { before: 'authorize', after: ['budget'], rationale: 'A refused request must not reserve budget or consume a provider call.' },
  // The egress guard inspects the parsed request, which exists once the body
  // is decoded. It runs after the caller is authorized (the cheap entitlement
  // refusal first) and before any budget or cache work.
  { before: 'authorize', after: ['egressGuard'], rationale: 'The guard inspects the parsed request, so it runs after the caller is authorized.' },
  { before: 'egressGuard', after: ['budget'], rationale: 'A blocked request must not reserve budget, spend CPU on compression, or key the cache.' },
  { before: 'budget', after: ['route'], rationale: 'An over-budget request must not consume a provider call.' },
  { before: 'budget', after: ['compress'], rationale: 'An over-budget request must not spend CPU on compression.' },
  { before: 'compress', after: ['cacheLookup'], rationale: 'The prefix identity must see the compressed bytes (D-C05-2).' },
  { before: 'cacheLookup', after: ['route'], rationale: 'A hit short-circuits the provider call.' },
  { before: 'route', after: ['upstream'], rationale: 'A route must exist before the provider call.' },
  { before: 'egressGuard', after: ['upstream'], rationale: 'The guard inspects what leaves, so it still runs before the upstream call.' },
  { before: 'upstream', after: ['streamChunk'], rationale: 'Chunks exist only after the upstream call.' },
  { before: 'streamChunk', after: ['complete'], rationale: 'Usage is reconciled after the stream ends.' },
  { before: 'complete', after: ['audit'], rationale: 'Audit is last.' },
]

/**
 * Thrown when a plugin contributes to a phase it did not declare.
 *
 * The declaration is a capability grant, not a description: a plugin that
 * declares `upstream` cannot observe a `route` event, and a plugin that does
 * not declare `streamChunk` cannot contribute a chunk inspector. The check
 * happens when the contribution is made, so the mismatch fails at load time
 * rather than producing an inventory the runtime does not enforce.
 */
export class PhaseContributionError extends Error {
  /** The offending plugin's name. */
  readonly plugin: string
  /** The phase it tried to contribute to. */
  readonly phase: Phase
  /** The phases it declared. */
  readonly declared: readonly Phase[]

  constructor(plugin: string, phase: Phase, declared: readonly Phase[], reason: string) {
    super(
      `aifudogs: plugin "${plugin}" contributes to phase "${phase}" it did not declare `
      + `(declared: ${declared.length === 0 ? 'none' : declared.join(', ')}): ${reason}`,
    )
    this.name = 'PhaseContributionError'
    this.plugin = plugin
    this.phase = phase
    this.declared = declared
  }
}

/** Thrown when a plugin declares a phase combination the invariants forbid. */
export class PhaseOrderError extends Error {
  /** The offending plugin's name. */
  readonly plugin: string
  /** The phases it declared, in declaration order. */
  readonly phases: readonly Phase[]

  constructor(plugin: string, phases: readonly Phase[], reason: string) {
    super(`aifudogs: plugin "${plugin}" declares an invalid phase combination (${phases.join(', ')}): ${reason}`)
    this.name = 'PhaseOrderError'
    this.plugin = plugin
    this.phases = phases
  }
}

/**
 * Test whether a value names a phase.
 * @param value - the candidate.
 * @returns whether it is a phase name.
 */
export function isPhase(value: unknown): value is Phase {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PHASES, value)
}

/**
 * The canonical order number of a phase.
 * @param phase - the phase.
 * @returns its published order number.
 */
export function phaseOrder(phase: Phase): number {
  return PHASES[phase]
}

/**
 * Test whether the invariants require `before` to precede `after`.
 * @param before - the earlier phase.
 * @param after - the later phase.
 * @returns whether the constraint exists.
 */
export function requiresBefore(before: Phase, after: Phase): boolean {
  return PHASE_INVARIANTS.some(invariant => invariant.before === before && invariant.after.includes(after))
}

/**
 * Validate a plugin's declared phases.
 *
 * A plugin may participate in several phases; the declaration must list them
 * in ascending canonical order, and every adjacent pair must satisfy the
 * invariants. Declaring `['budget', 'auth']` or `['upstream', 'route']`
 * is a contradiction with the published order and is rejected.
 * @param plugin - the plugin's name, for the error message.
 * @param phases - the declared phases, in declaration order.
 * @throws {PhaseOrderError} when the declaration is invalid.
 */
export function assertPhaseDeclaration(plugin: string, phases: readonly Phase[]): void {
  if (phases.length === 0) {
    throw new PhaseOrderError(plugin, phases, 'a plugin must declare at least one phase')
  }
  const seen = new Set<Phase>()
  for (const phase of phases) {
    if (!isPhase(phase)) {
      throw new PhaseOrderError(plugin, phases, `"${String(phase)}" is not a phase`)
    }
    if (seen.has(phase)) {
      throw new PhaseOrderError(plugin, phases, `"${phase}" is declared twice`)
    }
    seen.add(phase)
  }
  for (let index = 1; index < phases.length; index++) {
    const previous = phases[index - 1]!
    const current = phases[index]!
    if (PHASES[previous] > PHASES[current]) {
      throw new PhaseOrderError(plugin, phases, `"${previous}" (${PHASES[previous]}) must not follow "${current}" (${PHASES[current]})`)
    }
    if (requiresBefore(current, previous)) {
      throw new PhaseOrderError(plugin, phases, `"${current}" must precede "${previous}"`)
    }
  }
}

/**
 * The execution order derived from the invariant graph.
 *
 * The graph is topologically sorted, with the published phase numbers as the
 * tiebreak, so the result is the canonical order and is total: two phases
 * unrelated by any invariant still have a stable relative position.
 * @returns the phases in execution order.
 */
export function resolvePhaseOrder(): readonly Phase[] {
  const incoming = new Map<Phase, Set<Phase>>()
  for (const phase of PHASE_ORDER) incoming.set(phase, new Set())
  for (const invariant of PHASE_INVARIANTS) {
    for (const after of invariant.after) {
      incoming.get(after)?.add(invariant.before)
    }
  }
  const remaining = new Set<Phase>(PHASE_ORDER)
  const ordered: Phase[] = []
  while (remaining.size > 0) {
    const ready = PHASE_ORDER.filter(phase => remaining.has(phase))
      .filter(phase => [...(incoming.get(phase) ?? [])].every(before => !remaining.has(before)))
    if (ready.length === 0) {
      // A cycle in the invariant graph would make the order undefined. The
      // table ships acyclic; failing loudly beats a silently wrong order.
      throw new Error(`aifudogs: phase invariants contain a cycle among ${[...remaining].join(', ')}`)
    }
    const next = ready[0]!
    ordered.push(next)
    remaining.delete(next)
  }
  return ordered
}
