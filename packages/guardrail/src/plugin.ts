// SPDX-License-Identifier: Apache-2.0
/**
 * The Layer-1 content guardrail producer.
 *
 * It contributes three surfaces, because "the guard inspects the conversation"
 * has three halves:
 *
 * - **`request`** — the payload is classified for the `authorize` phase, before
 *   anything is decided about the caller, so a `data_class` rule can see it.
 * - **`egressGuard`** — the request messages (and any tool-call arguments) are
 *   inspected *before* the provider call. This is the last phase before
 *   egress, so a blocked request never reaches a provider and never costs a
 *   token.
 * - **`streamChunk`** — the decoded response text is inspected with a
 *   {@link SlidingWindow}, so a pattern split across SSE frames is still
 *   caught, and a `revise` policy rewrites the chunk before the client sees it.
 *
 * The four policy modes follow D-C06-8. `monitor` is the rollout
 * default for a new policy: it flags and records but never blocks. `off` is
 * recorded as a compliance exception rather than quietly omitted, because an
 * auditor has to see that a control was deliberately disabled.
 *
 * The mode is resolved per **(tenant, category)** (D-C06-3): an explicit tenant
 * override wins, then the category default, then the deployment default, then
 * `monitor`. A request can therefore be strict about card numbers and relaxed
 * about email addresses at the same time; the action is the strongest over the
 * categories that actually fired.
 *
 * Failure semantics follow the mode in force (D-C06-2): a detector fault in
 * `monitor`/`revise` continues with `degraded: true`, and refuses in `block`
 * because a control that could not verify the payload has not verified it.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import type { ChatMessage, GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { DATA_CLASS_KEY, abortRequest, definePlugin, guardrailFacts, setGuardrailFacts } from '@aifudogs/gateway-plugin'
import type {
  ChunkVerdict,
  GatewayPlugin,
  GuardrailChannel,
  GuardrailFacts,
  GuardrailHit,
  GuardrailLayer,
  GuardrailMode,
  GuardrailSurface,
  RequestScope,
} from '@aifudogs/gateway-plugin'
import { digestOfRules, defaultRules, redactText, scan } from './rules/index.ts'
import type { GuardrailDataClass, GuardrailMatch, GuardrailRule } from './rules/index.ts'
import { DEFAULT_WINDOW_SIZE, SlidingWindow, redactChunk } from './window.ts'

/** The scope-data key prefix the streaming windows are kept under. */
const WINDOW_KEY = 'gateway.guardrail.window'

/**
 * The scope-data key the unfiltered scan results are memoised under.
 *
 * `request` and `egressGuard` inspect the same strings, and no transform runs
 * between the two phases, so the text cannot have moved. The scan runs once and
 * the matches are kept here; {@link inspectEgress} re-filters them by the policy
 * in force when it runs.
 */
const MATCHES_KEY = 'gateway.guardrail.matches'

/** The reasoning-channel policy (D-C06-5). */
export interface GuardrailReasoningPolicy {
  /**
   * Whether reasoning content may terminate a response.
   *
   * `monitor` records a hit and continues, `block` terminates, `off` does not
   * inspect. Revision of a reasoning span follows the category mode, so a
   * `revise` deployment masks reasoning too.
   */
  readonly mode?: 'monitor' | 'block' | 'off'
}

/** One tenant's policy overrides. */
export interface GuardrailTenantPolicy {
  /** A default mode for every category this tenant does not name. */
  readonly mode?: GuardrailMode
  /** Per-category modes, keyed by detector family (`pii`, `secret`). */
  readonly categories?: Readonly<Record<string, GuardrailMode>>
}

/** One decision a guardrail reported, for the metric series. */
export interface GuardrailObservation {
  /** The rule that decided; `layer-1` when a clean egress was evaluated. */
  readonly rule: string
  /** What it decided. `degraded` means a detector could not be evaluated. */
  readonly action: 'allow' | 'revise' | 'block' | 'degraded'
  /** Which surface decided. */
  readonly surface: GuardrailSurface
  /** How long the decision took. */
  readonly durationMs: number
}

/**
 * The live-swappable half of the policy.
 *
 * A policy bundle may change what the guard enforces without replacing the
 * plugin: {@link GuardrailPluginOptions.policySource} returns this shape, and
 * every decision re-reads it. It is a strict subset of the plugin options, so a
 * deployment can keep the static values as the fallback.
 */
export interface GuardrailPolicySettings {
  /** The deployment default mode; defaults to `monitor`. */
  readonly mode?: GuardrailMode
  /** Per-category defaults, keyed by detector family. */
  readonly categories?: Readonly<Record<string, GuardrailMode>>
  /** Per-tenant overrides, keyed by tenant id. */
  readonly tenants?: Readonly<Record<string, GuardrailTenantPolicy>>
  /** The reasoning-channel policy; defaults to `monitor`. */
  readonly reasoning?: GuardrailReasoningPolicy
  /** The streaming window, in characters; defaults to 1 KiB. */
  readonly windowSize?: number
}

/** The options the Layer-1 guardrail takes. */
export interface GuardrailPluginOptions extends GuardrailPolicySettings {
  /** The plugin name; defaults to `guardrail.layer-1`. */
  readonly name?: string
  /**
   * The live policy source.
   *
   * When present, every surface resolves the effective policy as
   * `policySource() ?? this`, on every request and every streamed chunk. A
   * bundle swap that updates the returned settings therefore changes
   * enforcement on the next request without re-registering the plugin; the
   * static options on this object remain the fallback when the source returns
   * `undefined`.
   */
  readonly policySource?: () => GuardrailPolicySettings | undefined
  /** The rule set; defaults to {@link defaultRules}. */
  readonly rules?: readonly GuardrailRule[]
  /**
   * The rule-set version reported on every decision; defaults to a digest of
   * the rule ids and patterns, so two processes with the same rules agree and
   * an auditor can tell a rule change from a policy change.
   */
  readonly policyVersion?: string
  /** Receives every decision, so a control that never fired is distinguishable. */
  readonly onDecision?: (decision: GuardrailObservation) => void
  /**
   * Map a scan's matches onto a data class (D-abac-authoring).
   *
   * Defaults to the canonical four-level order: a secret is `restricted`, any
   * other match is `confidential`, a clean payload is `public`. The verdict
   * is produced in the `request` phase, before `authorize`, and is never
   * read from a request header.
   */
  readonly classify?: (matches: readonly GuardrailMatch[]) => string
}

/** The strongest data class of two, by the canonical order (D-abac-authoring). */
const CLASS_RANK: Readonly<Record<GuardrailDataClass, number>> = {
  public: 1,
  confidential: 2,
  restricted: 3,
}

/**
 * The default classifier, derived from the compiled pack.
 *
 * A rule declares its data class; when it does not, a `secret` hit is
 * `restricted` and any other hit `confidential` — the behaviour the closed
 * two-category pack had, preserved for a pack that names a new family.
 * @param rules - the compiled rules.
 * @returns the classifier the plugin uses unless `classify` overrides it.
 */
function classifierOf(rules: readonly GuardrailRule[]): (matches: readonly GuardrailMatch[]) => string {
  const declared = new Map<string, GuardrailDataClass | undefined>(
    rules.map(rule => [rule.id, rule.dataClass]),
  )
  return (matches) => {
    let strongest: GuardrailDataClass = 'public'
    for (const match of matches) {
      const dataClass = declared.get(match.ruleId)
        ?? (match.category === 'secret' ? 'restricted' : 'confidential')
      if (CLASS_RANK[dataClass] > CLASS_RANK[strongest]) strongest = dataClass
    }
    return strongest
  }
}

/** How strict a mode is; the strongest over the fired categories wins. */
const MODE_RANK: Readonly<Record<GuardrailMode, number>> = { off: 0, monitor: 1, revise: 2, block: 3 }

/** The action a mode asks for once a rule fires. */
function actionOf(mode: GuardrailMode): GuardrailFacts['action'] {
  return mode === 'block' ? 'block' : mode === 'revise' ? 'revise' : 'allow'
}

/** The strongest action of two, by the mode ranking. */
function strongestAction(
  left: GuardrailFacts['action'],
  right: GuardrailFacts['action'],
): GuardrailFacts['action'] {
  const rank = { allow: 1, revise: 2, block: 3 } as const
  return rank[right] > rank[left] ? right : left
}

/** The policy resolved for one request's tenant. */
interface Resolution {
  /** The categories the rule set can produce. */
  readonly categories: readonly string[]
  /** The mode for one category. */
  modeFor(category: string): GuardrailMode
  /** The strongest mode over every category; the fault policy. */
  readonly strictest: GuardrailMode
  /** The mode reported when no rule fires. */
  readonly reported: GuardrailMode
  /** The reasoning-channel policy. */
  readonly reasoning: 'monitor' | 'block' | 'off'
}

/** The policy in force for one decision: the live source, or the static options. */
function policyOf(options: GuardrailPluginOptions): GuardrailPolicySettings {
  return options.policySource?.() ?? options
}

/**
 * The categories a rule set can produce.
 *
 * Invariant for the process: the rule array is immutable once the plugin is
 * registered, so this is computed once and carried in {@link InspectionContext}
 * rather than rebuilt per request and per streamed chunk. Only the modes
 * change when a bundle installs, and {@link resolvePolicy} re-reads those.
 * @param rules - the compiled rules.
 * @returns the distinct categories, in first-appearance order.
 */
function categoriesOf(rules: readonly GuardrailRule[]): readonly string[] {
  return [...new Set(rules.map(rule => rule.category))]
}

/** Resolve the policy for one tenant (D-C06-3). */
function resolvePolicy(
  tenant: string,
  options: GuardrailPluginOptions,
  categories: readonly string[],
): Resolution {
  // Re-read on every call: a bundle swap takes effect on the next request or
  // chunk, and the resolved policy is never cached across requests.
  const effective = policyOf(options)
  const tenantPolicy = effective.tenants?.[tenant]
  const modeFor = (category: string): GuardrailMode =>
    tenantPolicy?.categories?.[category]
    ?? effective.categories?.[category]
    ?? tenantPolicy?.mode
    ?? effective.mode
    ?? 'monitor'
  let strictest: GuardrailMode = 'off'
  for (const category of categories) {
    if (MODE_RANK[modeFor(category)] > MODE_RANK[strictest]) strictest = modeFor(category)
  }
  return {
    categories,
    modeFor,
    strictest,
    reported: strictest === 'off' ? 'off' : strictest,
    reasoning: effective.reasoning?.mode ?? 'monitor',
  }
}

/** What one inspected string contributes to the decision. */
interface Contribution {
  readonly matches: readonly GuardrailMatch[]
  readonly degraded: boolean
}

/**
 * Build the Layer-1 content guardrail plugin.
 * @param options - the policy matrix, the rule set, and the decision sink.
 * @returns the plugin, contributing to `request`, `egressGuard` and `streamChunk`.
 */
export function guardrailPlugin(options: GuardrailPluginOptions = {}): GatewayPlugin {
  const name = options.name ?? 'guardrail.layer-1'
  const rules = options.rules ?? defaultRules()
  const categories = categoriesOf(rules)
  const windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE
  const policyVersion = options.policyVersion ?? digestOfRules(rules)
  const classify = options.classify ?? classifierOf(rules)
  const layer: GuardrailLayer = 1
  return definePlugin({
    name,
    phases: ['request', 'egressGuard', 'streamChunk'],
    // The handlers catch their own faults and follow the resolved mode; the
    // only throw they make deliberately is a `block` refusal, which must reach
    // the client. This policy is the last-resort net for a fault that escapes
    // the handlers, and refusing is the safe direction (D-C06-2).
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      const inspection = { options, rules, categories, policyVersion, layer }
      // D-abac-authoring: classify in `request`, the first scope-bound phase,
      // so the verdict exists before `authorize` reads it.
      hooks.on('request', (scope, request) => {
        const resolution = resolvePolicy(scope.tenant, options, categories)
        const enabled = resolution.categories.filter(category => resolution.modeFor(category) !== 'off')
        if (enabled.length === 0) return
        const matches: GuardrailMatch[] = []
        try {
          for (const message of request.messages) {
            matches.push(...matchesFor(scope, message.content, rules, policyVersion).filter(match => enabled.includes(match.category)))
            for (const call of message.toolCalls ?? []) {
              matches.push(...matchesFor(scope, call.arguments, rules, policyVersion).filter(match => enabled.includes(match.category)))
            }
          }
        } catch {
          // A detector fault in `monitor`/`revise` is a degraded scan, recorded
          // by the egress surface; the classification is left unset so a rule
          // that requires a class denies rather than admitting unchecked data.
          return
        }
        scope.setData(DATA_CLASS_KEY, classify(matches))
      })
      hooks.on('egressGuard', (scope, request) => {
        inspectEgress(scope, request, inspection)
      })
      hooks.contributeChunk({
        name,
        inspect: (chunk: StreamChunk, scope: RequestScope): ChunkVerdict =>
          inspectChunk(chunk, scope, { ...inspection, windowSize }),
      })
    },
  })
}

/** The per-surface context, after defaults are applied. */
interface InspectionContext {
  readonly options: GuardrailPluginOptions
  readonly rules: readonly GuardrailRule[]
  /** The categories the rule set can produce; invariant for the process. */
  readonly categories: readonly string[]
  readonly policyVersion: string
  readonly layer: GuardrailLayer
}

/** The `egressGuard` half: inspect the request before it leaves. */
function inspectEgress(scope: RequestScope, request: GatewayRequest, context: InspectionContext): void {
  const started = performance.now()
  const resolution = resolvePolicy(scope.tenant, context.options, context.categories)
  const enabled = resolution.categories.filter(category => resolution.modeFor(category) !== 'off')
  if (enabled.length === 0) {
    record(scope, {
      mode: 'off',
      action: 'allow',
      surface: 'egressGuard',
      layer: context.layer,
      ruleIds: [],
      hits: [],
      redactions: 0,
      policyVersion: context.policyVersion,
    })
    report(context, { rule: 'layer-1', action: 'allow', surface: 'egressGuard', durationMs: performance.now() - started })
    return
  }

  const hits = new Map<string, GuardrailHit>()
  let degraded = false
  let fired = false
  let redactions = 0
  const next: ChatMessage[] = []

  const inspect = (text: string, channel: GuardrailChannel): Contribution => {
    let scanned: readonly GuardrailMatch[]
    try {
      // Memoised from `request` when it ran; scanned and stored otherwise. The
      // filter below runs every time, so the policy resolved *now* decides what
      // this surface enforces.
      scanned = matchesFor(scope, text, context.rules, context.policyVersion)
    } catch {
      degraded = true
      return { matches: [], degraded: true }
    }
    const matches = scanned.filter(match => enabled.includes(match.category))
    if (matches.length === 0) return { matches, degraded: false }
    fired = true
    collect(hits, matches, {
      surface: 'egressGuard',
      layer: context.layer,
      channel,
    })
    return { matches, degraded: false }
  }

  try {
    for (const message of request.messages) {
      const content = inspect(message.content, 'text')
      let toolCalls = message.toolCalls
      if (toolCalls !== undefined) {
        toolCalls = toolCalls.map((call) => {
          const args = inspect(call.arguments, 'tool-call')
          const mask = revisionMatches(args.matches, resolution)
          if (mask.length === 0) return call
          redactions += mask.length
          return { ...call, arguments: redactText(call.arguments, mask) }
        })
      }
      const mask = revisionMatches(content.matches, resolution)
      if (mask.length > 0) redactions += mask.length
      next.push(mask.length === 0
        ? { ...message, ...(toolCalls !== undefined ? { toolCalls } : {}) }
        : { ...message, content: redactText(message.content, mask), ...(toolCalls !== undefined ? { toolCalls } : {}) })
    }
  } catch {
    // An unexpected fault is the per-mode decision, not a silent pass.
    fault(scope, resolution, context, 'egressGuard', started)
    return
  }

  // Derived after the loop, not mutated inside it: the action is the strongest
  // over the categories that actually fired, and the loop must not narrow it.
  let action: GuardrailFacts['action'] = 'allow'
  for (const hit of hits.values()) action = strongestAction(action, actionOf(resolution.modeFor(hit.category)))

  const facts: GuardrailFacts = {
    mode: fired ? strictestFired(hits, resolution) : resolution.reported,
    action,
    surface: 'egressGuard',
    layer: context.layer,
    ruleIds: [...hits.keys()],
    hits: [...hits.values()],
    redactions,
    policyVersion: context.policyVersion,
    ...(degraded ? { degraded: true } : {}),
  }
  record(scope, facts)

  for (const hit of facts.hits) {
    report(context, {
      rule: hit.ruleId,
      action: degraded && action === 'allow' ? 'degraded' : action,
      surface: 'egressGuard',
      durationMs: performance.now() - started,
    })
  }
  if (facts.hits.length === 0) {
    report(context, {
      rule: 'layer-1',
      action: degraded ? 'degraded' : 'allow',
      surface: 'egressGuard',
      durationMs: performance.now() - started,
    })
  }

  // `block` refuses a hit *and* a degraded evaluation: a control that could not
  // verify the payload has not verified it. `monitor` and `revise` record
  // the degradation and continue, which is what the `degraded` flag is for.
  if (action === 'block' || (degraded && resolution.strictest === 'block')) {
    throw new GatewayError('forbidden', 'the request was blocked by the content guardrail', {
      guardrail: true,
      ruleIds: facts.ruleIds,
      ...(degraded ? { degraded: true } : {}),
    })
  }
  if (action === 'revise') request.messages = next
}

/** The `streamChunk` half: inspect decoded output with a bounded window. */
function inspectChunk(
  chunk: StreamChunk,
  scope: RequestScope,
  context: InspectionContext & { readonly windowSize: number },
): ChunkVerdict {
  // `usage` carries the billing payload and `finish` is terminal; neither is
  // content. `tool-call` arguments are reassembled and judged by the tool-call
  // inspector, which shares this rule set (`guardrailToolCallDecision`).
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return { action: 'pass' }
  const channel: GuardrailChannel = chunk.type === 'text-delta' ? 'text' : 'reasoning'
  const text = chunk.text

  const started = performance.now()
  const resolution = resolvePolicy(scope.tenant, context.options, context.categories)
  if (channel === 'reasoning' && resolution.reasoning === 'off') return { action: 'pass' }
  const enabled = resolution.categories.filter(category => resolution.modeFor(category) !== 'off')
  if (enabled.length === 0) return { action: 'pass' }

  const window = windowOf(scope, channel, policyOf(context.options).windowSize ?? context.windowSize)
  let result
  try {
    result = window.push(text, context.rules)
  } catch {
    // A detector fault is a degraded decision, never a silent pass: in `block`
    // mode the stream is stopped, elsewhere the degradation is recorded.
    mergeFacts(scope, {
      mode: resolution.reported,
      action: 'allow',
      surface: 'streamChunk',
      layer: context.layer,
      ruleIds: [],
      hits: [],
      redactions: 0,
      policyVersion: context.policyVersion,
      degraded: true,
    })
    report(context, {
      rule: 'layer-1',
      action: 'degraded',
      surface: 'streamChunk',
      durationMs: performance.now() - started,
    })
    if (resolution.strictest === 'block') {
      abortRequest(scope, 'guardrail')
      return { action: 'block', reason: 'the content guardrail could not evaluate the response' }
    }
    return { action: 'pass' }
  }

  const matches = result.matches.filter(match => enabled.includes(match.category))
  if (matches.length === 0) return { action: 'pass' }

  let action: GuardrailFacts['action'] = 'allow'
  for (const match of matches) action = strongestAction(action, actionOf(resolution.modeFor(match.category)))

  // D-C06-5: reasoning is monitored by default and terminates only when its
  // own policy says so. Revision still follows the category mode.
  const terminates = action === 'block' && (channel === 'text' || resolution.reasoning === 'block')
  const revision = revisionMatches(matches, resolution)
  const effective = terminates ? 'block' : revision.length > 0 ? 'revise' : 'allow'

  const hits = new Map<string, GuardrailHit>()
  collect(hits, matches, { surface: 'streamChunk', layer: context.layer, channel })
  mergeFacts(scope, {
    mode: strictestFired(hits, resolution),
    action: effective,
    surface: 'streamChunk',
    layer: context.layer,
    ruleIds: [...hits.keys()],
    hits: [...hits.values()],
    redactions: revision.length,
    policyVersion: context.policyVersion,
  })

  for (const hit of hits.values()) {
    report(context, { rule: hit.ruleId, action: effective, surface: 'streamChunk', durationMs: performance.now() - started })
  }

  if (terminates) {
    abortRequest(scope, 'guardrail')
    return { action: 'block', reason: `the response was blocked by the content guardrail (${[...hits.keys()].join(', ')})` }
  }
  if (revision.length > 0) return { action: 'rewrite', text: redactChunk(result, text, revision) }
  return { action: 'pass' }
}

/**
 * Decide one reassembled streamed tool call (D-C06-9).
 *
 * The tool-call inspector reassembles JSON arguments that may arrive in any
 * number of deltas. This is the seam that scans them with the same rules and
 * the same resolved mode as the request surface, so a card number split across
 * two deltas is still caught.
 * @param options - the policy matrix and rule set; defaults match the plugin's.
 * @returns a decision function for `toolCallInspector({ decide })`.
 */
export function guardrailToolCallDecision(
  options: GuardrailPluginOptions = {},
): (call: { readonly arguments: string }, scope: RequestScope) =>
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly reason: string } {
  const rules = options.rules ?? defaultRules()
  const categories = categoriesOf(rules)
  const policyVersion = options.policyVersion ?? digestOfRules(rules)
  return (call, scope) => {
    const resolution = resolvePolicy(scope.tenant, options, categories)
    const enabled = resolution.categories.filter(category => resolution.modeFor(category) !== 'off')
    if (enabled.length === 0) return { action: 'allow' }
    let matches: readonly GuardrailMatch[]
    try {
      matches = scan(call.arguments, rules).filter(match => enabled.includes(match.category))
    } catch {
      if (resolution.strictest === 'block') {
        return { action: 'block', reason: 'the content guardrail could not evaluate the tool call' }
      }
      return { action: 'allow' }
    }
    if (matches.length === 0) return { action: 'allow' }

    let action: GuardrailFacts['action'] = 'allow'
    for (const match of matches) action = strongestAction(action, actionOf(resolution.modeFor(match.category)))
    const hits = new Map<string, GuardrailHit>()
    collect(hits, matches, { surface: 'streamChunk', layer: 1, channel: 'tool-call' })
    mergeFacts(scope, {
      mode: strictestFired(hits, resolution),
      action,
      surface: 'streamChunk',
      layer: 1,
      ruleIds: [...hits.keys()],
      hits: [...hits.values()],
      redactions: 0,
      policyVersion,
    })
    if (action === 'block') {
      return { action: 'block', reason: `the tool call was blocked by the content guardrail (${[...hits.keys()].join(', ')})` }
    }
    return { action: 'allow' }
  }
}

/** The matches a `revise` category asks to mask, in scan order. */
function revisionMatches(matches: readonly GuardrailMatch[], resolution: Resolution): readonly GuardrailMatch[] {
  return matches.filter(match => resolution.modeFor(match.category) === 'revise')
}

/** The strictest mode among the categories that fired. */
function strictestFired(hits: Map<string, GuardrailHit>, resolution: Resolution): GuardrailMode {
  let mode: GuardrailMode = 'monitor'
  for (const hit of hits.values()) {
    const candidate = resolution.modeFor(hit.category)
    if (MODE_RANK[candidate] > MODE_RANK[mode] && candidate !== 'off') mode = candidate
  }
  return mode
}

/** Turn a detector fault into the per-mode outcome (D-C06-2). */
function fault(
  scope: RequestScope,
  resolution: Resolution,
  context: InspectionContext,
  surface: GuardrailSurface,
  started: number,
): void {
  mergeFacts(scope, {
    mode: resolution.reported,
    action: 'allow',
    surface,
    layer: context.layer,
    ruleIds: [],
    hits: [],
    redactions: 0,
    policyVersion: context.policyVersion,
    degraded: true,
  })
  report(context, { rule: 'layer-1', action: 'degraded', surface, durationMs: performance.now() - started })
  if (resolution.strictest === 'block') {
    throw new GatewayError('forbidden', 'the content guardrail could not evaluate the request', {
      guardrail: true,
      degraded: true,
    })
  }
}

/** Emit one decision to the metric sink. */
function report(context: InspectionContext, decision: GuardrailObservation): void {
  context.options.onDecision?.(decision)
}

/** Add matches to a per-rule tally. */
function collect(
  hits: Map<string, GuardrailHit>,
  matches: readonly GuardrailMatch[],
  where: { readonly surface: GuardrailSurface; readonly layer: GuardrailLayer; readonly channel: GuardrailChannel },
): void {
  for (const match of matches) {
    const existing = hits.get(match.ruleId)
    hits.set(match.ruleId, existing === undefined
      ? {
        ruleId: match.ruleId,
        category: match.category,
        surface: where.surface,
        layer: where.layer,
        matches: 1,
        channel: where.channel,
      }
      : { ...existing, matches: existing.matches + 1 })
  }
}

/** Write the decision, replacing anything an earlier surface recorded. */
function record(scope: RequestScope, facts: GuardrailFacts): void {
  setGuardrailFacts(scope, facts)
}

/** Merge a later surface's hits into the request's decision. */
function mergeFacts(scope: RequestScope, next: GuardrailFacts): void {
  const existing = guardrailFacts(scope)
  if (existing === undefined) {
    setGuardrailFacts(scope, next)
    return
  }
  const hits = new Map<string, GuardrailHit>()
  for (const hit of [...existing.hits, ...next.hits]) {
    const key = `${hit.surface}:${hit.channel ?? 'text'}:${hit.ruleId}`
    const previous = hits.get(key)
    hits.set(key, previous === undefined ? hit : { ...hit, matches: previous.matches + hit.matches })
  }
  const mode = MODE_RANK[next.mode] > MODE_RANK[existing.mode] ? next.mode : existing.mode
  setGuardrailFacts(scope, {
    mode,
    action: strongestAction(existing.action, next.action),
    // The stream surface is the later one, so it names the tier of the last hit.
    surface: next.surface,
    layer: next.layer,
    ruleIds: [...new Set([...existing.ruleIds, ...next.ruleIds])],
    hits: [...hits.values()],
    redactions: existing.redactions + next.redactions,
    policyVersion: next.policyVersion,
    ...(existing.degraded === true || next.degraded === true ? { degraded: true } : {}),
  })
}

/** The streaming window for one request and channel, created on first use. */
function windowOf(scope: RequestScope, channel: GuardrailChannel, size: number): SlidingWindow {
  const key = `${WINDOW_KEY}:${channel}`
  const existing = scope.getData(key) as SlidingWindow | undefined
  if (existing !== undefined) return existing
  const created = new SlidingWindow(size)
  scope.setData(key, created)
  return created
}

/**
 * The unfiltered matches for one string, scanned at most once per request.
 *
 * The `request` phase classifies the payload and `egressGuard` guards it; both
 * run the same rules over the same strings, and nothing between them rewrites
 * the request. The **unfiltered** result is stored so each surface can filter it
 * by the policy it resolved itself — a bundle swap between the phases therefore
 * still changes enforcement.
 *
 * A scan that throws is not memoised: the exception reaches the caller, which
 * records it on its own surface exactly as it did before.
 * @param scope - the request scope the memoised scan lives on.
 * @param text - the string to scan.
 * @param rules - the plugin's rule set.
 * @returns the matches for `text`, without any category filter.
 */
function matchesFor(
  scope: RequestScope,
  text: string,
  rules: readonly GuardrailRule[],
  version: string,
): readonly GuardrailMatch[] {
  // Keyed by the rule-set version as well as the text: the memo is one map per
  // scope, and two guardrail plugins on one scope may carry different packs. A
  // hit scanned under another version must not be reused.
  const key = `${version}\u0000${text}`
  const existing = scope.getData(MATCHES_KEY) as Map<string, readonly GuardrailMatch[]> | undefined
  const memo = existing ?? new Map<string, readonly GuardrailMatch[]>()
  if (existing === undefined) scope.setData(MATCHES_KEY, memo)
  const cached = memo.get(key)
  if (cached !== undefined) return cached
  const scanned = scan(text, rules)
  memo.set(key, scanned)
  return scanned
}
