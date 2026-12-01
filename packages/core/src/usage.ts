// SPDX-License-Identifier: Apache-2.0
/**
 * Terminal-frame helpers and the usage record.
 *
 * A streamed response must always end with a well-formed terminal frame, even
 * when the upstream was truncated, the client hung up, or a guardrail aborted
 * the generation. The terminal chunk is the gateway's own statement about how
 * the stream ended, and the usage record is how that ending is reported to the
 * ledger.
 */

import type { RouteDecision, StreamChunk, TerminalError, TokenUsage } from './types.ts'

/** Why a stream ended. */
export type TerminalReason = Extract<StreamChunk, { type: 'finish' }>['reason']

/**
 * Structured detail for an abnormal terminal frame.
 *
 * The shape lives in `types.ts` beside {@link StreamChunk}, which carries it;
 * it is re-exported here because the terminal-chunk helpers and their callers
 * import it from the module that builds the frame.
 */
export type { TerminalError } from './types.ts'

/** Options for {@link terminalChunk}. */
export interface TerminalOptions {
  /** The error payload for an `error` or `cancelled` terminal. */
  readonly error?: TerminalError
}

/**
 * Build a terminal chunk.
 * @param reason - why the stream ended.
 * @param options - the error payload, for an abnormal ending.
 * @returns the terminal chunk.
 */
export function terminalChunk(reason: TerminalReason, options: TerminalOptions = {}): StreamChunk {
  return {
    type: 'finish',
    reason,
    ...(options.error !== undefined ? { error: options.error } : {}),
  }
}

/** How a request ended, as the ledger records it. */
export type UsageOutcome = 'completed' | 'aborted' | 'guardrail' | 'error'

/** What the cache phase learned, recorded on the row (D-BILL-4). */
export interface UsageCacheFacts {
  /** The SHA-256 of the stable prefix, when the lookup ran. */
  readonly prefixHash?: string
  /** How many characters of the conversation are stable. */
  readonly stableChars?: number
  /** Whether the prefix was long enough for a provider cache to help. */
  readonly eligible?: boolean
  /** Why it was not eligible, when it was not. */
  readonly reason?: string
  /** Whether the provider reported a cache read for this request. */
  readonly hit: 'provider' | 'gateway' | 'none'
  /**
   * The tenant namespace the prefix identity was bound to (D-C3).
   *
   * Recorded so an auditor can see that two rows with the same prompt text
   * belong to different tenants rather than to one shared cache.
   */
  readonly namespace?: string
  /** How many provider cache markers the request carried (D-C1). */
  readonly breakpoints?: number
  /**
   * The provider tokens a gateway hit avoided, from the stored usage block.
   *
   * Present only on an L1 hit: there is no provider call, so this is the
   * counterfactual the saving is computed from, not a billed figure.
   */
  readonly avoidedInputTokens?: number
  /** The provider output tokens a gateway hit avoided. */
  readonly avoidedOutputTokens?: number
}


/** What the `compress` phase did, recorded on the row (D-C05-8). */
export interface UsageCompressionFacts {
  /** Whether the request was rewritten. */
  readonly applied: boolean
  /** The stage that ran (or the configured stage when it did not). */
  readonly stage: string
  /** The live-zone token estimate before the pass. */
  readonly tokensBefore: number
  /** The live-zone token estimate after the pass; equal to before when not applied. */
  readonly tokensAfter: number
  /** The fraction of instruction markers retained. */
  readonly instructionSurvival?: number
  /** True when the compressor could not run and the request passed through. */
  readonly degraded?: boolean
  /** A stable reason when the pass did not apply or was degraded. */
  readonly reason?: string
  /** The content type the deterministic router selected, when a pass ran. */
  readonly contentType?: 'json' | 'log' | 'text' | 'code' | 'none'
  /**
   * The priced counterfactual for the live-zone delta, in integer micro-USD.
   * A priced ESTIMATE, never billed — never added to `costMicros`.
   */
  readonly estimatedSavedMicros?: number
}

/** The guardrail decision recorded on the row (D-BILL-4). */
export interface UsageGuardrailFacts {
  /** The mode in force when the decision was made, including `off`. */
  readonly mode: 'monitor' | 'revise' | 'block' | 'off'
  /** The strongest action the policy took. */
  readonly action: 'allow' | 'revise' | 'block'
  /** The phase that produced the decision (`egressGuard` / `streamChunk`). */
  readonly surface: string
  /** The moderation layer that decided. */
  readonly layer: number
  /** The rule ids that fired, in evaluation order. */
  readonly ruleIds: readonly string[]
  /** How many spans were masked. */
  readonly redactions: number
  /** The rule-set version in force. */
  readonly policyVersion: string
  /** True when a detector could not be evaluated; never silently clean. */
  readonly degraded?: boolean
}

/** The attribution vector the principal chain contributes to a usage record. */
export interface UsageAttribution {
  /** The organization. */
  readonly orgId: string
  /**
   * The node this row is attributed to (D81).
   *
   * One node per row, named by id; the path below carries the lineage.
   */
  readonly orgUnitId?: string
  /**
   * The department.
   *
   * @deprecated Legacy attribution (D81). A row written before the open tree
   * carries these four ids and is **read**, never rewritten — the ledger is
   * append-only and a closed period must not move.
   */
  readonly departmentId?: string
  /**
   * The team.
   *
   * @deprecated Legacy attribution (D81); see {@link UsageAttribution.departmentId}.
   */
  readonly teamId?: string
  /**
   * The project.
   *
   * @deprecated Legacy attribution (D81); see {@link UsageAttribution.departmentId}.
   */
  readonly projectId?: string
  /**
   * The application.
   *
   * @deprecated Legacy attribution (D81); see {@link UsageAttribution.departmentId}.
   */
  readonly applicationId?: string
  /**
   * The materialized org-unit path at request time (D26).
   *
   * The path is the snapshot: a later re-org cannot rewrite a closed period.
   */
  readonly path?: string
  /** The path's version, when the credential carries one. */
  readonly pathVersion?: number
  /**
   * The budget tag the credential was bound to at request time (D27).
   *
   * @deprecated Use {@link UsageAttribution.budgetTagIds} (0-N, D88). Kept as
   * the first-tag alias for one format generation; a writer that sets both must
   * make it `budgetTagIds[0]`.
   */
  readonly budgetTagId?: string
  /**
   * The tag's display name at request time, so a rename cannot rewrite a row.
   *
   * @deprecated Use {@link UsageAttribution.budgetTagNames} (0-N, D88). Kept as
   * the first tag's name for one format generation.
   */
  readonly budgetTagName?: string
  /**
   * Every budget tag the credential was gated by at request time, in the
   * principal's order (D88).
   *
   * The list is the request-time snapshot: a later key edit cannot rewrite a
   * closed row. `undefined` and `[]` say the same thing — the credential
   * carried no tag — and a row written before the list existed reads as the
   * one-element list its singular alias names through
   * {@link attributionBudgetTags}.
   */
  readonly budgetTagIds?: readonly string[]
  /**
   * The display names of {@link UsageAttribution.budgetTagIds}, index-aligned
   * (D88).
   *
   * A writer sets this list only when it knows **every** name: a partial list
   * could not be aligned with the ids without inventing a pairing, so a row with
   * one unknown name omits the field and the ids stay authoritative. Read both
   * lists through {@link attributionBudgetTags}.
   */
  readonly budgetTagNames?: readonly string[]
  /** Whether the principal was a human or a service account. */
  readonly principalType?: 'user' | 'service_account'
  /** The key. */
  readonly keyId?: string
  /** The principal. */
  readonly principalId?: string
  /**
   * The credential family that proved the principal (D-attribution).
   *
   * Carried, never inferred: a row that says `oidc` was authenticated by an
   * OIDC token even if a later change adds a key id to the record. A row
   * written before this field existed omits it, and reads as unattributed.
   */
  readonly credentialFamily?: 'virtual_key' | 'oidc' | 'service_account' | 'workload' | 'ip'
  /** Whether the credential was attributable to a principal at all. */
  readonly attributed?: boolean
  /** The identity snapshot generation that admitted the request. */
  readonly policyGeneration?: string
}

/**
 * One attempt the gateway made at serving a request (D73).
 *
 * A failover is only safe to account for if the attempt that failed is still
 * recorded: Ramp Router's rule is that a failed attempt which consumed tokens
 * is still billed. The list is therefore part of the record, not telemetry.
 */
export interface UsageAttempt {
  /** The model this attempt dialled — the served model of the hop. */
  readonly model: string
  /** The provider this attempt dialled. */
  readonly provider: string
  /** How the attempt ended. Only one attempt can be `ok`. */
  readonly outcome: 'ok' | 'error' | 'cancelled'
  /** The provider's usage block for the attempt, when it reported one. */
  readonly usage?: TokenUsage
  /** The failure class, for an attempt that did not serve the response. */
  readonly errorCode?: string
}

/**
 * The request-metadata key the failover walk records its attempts under (D73).
 *
 * One string owns this contract: the composition root installs the array here,
 * routing's `FAILOVER_ATTEMPTS` is this binding, and HTTP reads through
 * {@link attemptsOf}. A package that needs the key must import it from core
 * rather than repeat the literal — the three old copies (routing, http and the
 * tests) were the reason a rename silently blanked headers and frames.
 */
export const FAILOVER_ATTEMPTS = 'gateway.failover.attempts'

/**
 * The typed reader for {@link FAILOVER_ATTEMPTS}.
 *
 * The value is the mutable array the walk pushes to, so callers read it at the
 * moment a header or a frame needs it rather than capturing it. A request that
 * never walked a candidate list records none. Entries are {@link UsageAttempt}s
 * by contract; an absent or malformed value reads as empty, which lets an old
 * or partial record stay readable rather than inventing facts.
 * @param metadata - the request's metadata bag, when it has one.
 * @returns the recorded attempts in dispatch order; empty when there was no walk.
 */
export function attemptsOf(metadata: Map<string, unknown> | undefined): readonly UsageAttempt[] {
  const attempts = metadata?.get(FAILOVER_ATTEMPTS)
  return Array.isArray(attempts) ? attempts as readonly UsageAttempt[] : []
}

/**
 * Failover hops: the transitions the walk made between candidate pairs (D73).
 *
 * `attempts − 1`, clamped at zero — the ledger's definition. One served
 * attempt is no hop, `[error, ok]` is one, and an all-fail `[error, error]` is
 * one: the walk moved once, then had nowhere left to go. Counting `error`
 * outcomes instead overstates the last case (D2). Every consumer —
 * ledger, response header and terminal frame — calls this one rule.
 * @param attempts - the attempts in dispatch order, when any were recorded.
 * @returns the number of hops taken, never negative.
 */
export function hopsOf(attempts: readonly UsageAttempt[] | undefined): number {
  return Math.max(0, (attempts?.length ?? 0) - 1)
}

/**
 * One usage record — the ledger's unit.
 *
 * `usage` is the provider's authoritative block. When the provider sent
 * none, the record is marked `estimated: true` and the counts came from
 * pre-flight estimation, never billed on their own.
 *
 * **Model attribution.** `model` is the model that actually served the request
 * (the resolved route), so a reader that only knows the legacy field still
 * prices the right thing. `requestedModel` keeps the name the caller sent:
 * a route that resolves elsewhere, a tier name, or a failover makes the two
 * differ, and the difference is what the ledger has to explain (D71, D73).
 * Rows written before attribution existed carry only `model`; read them through
 * {@link requestedModelOf} and {@link servedModelOf} rather than assuming the
 * new fields are present.
 */
export interface RequestUsage {
  /** The gateway request id. */
  readonly requestId: string
  /** The tenant the request belonged to. */
  readonly tenant: string
  /**
   * The model that actually served the request.
   *
   * Equal to `servedModel` on a record written by {@link UsageAccumulator};
   * a hand-built record may set only this field.
   */
  readonly model: string
  /** The model id the caller asked for, before routing resolved it. */
  readonly requestedModel?: string
  /** The model the resolved route actually dialled. */
  readonly servedModel?: string
  /** Why the route picked the served model (`RouteDecision.reason`). */
  readonly routeReason?: string
  /**
   * Failover hops taken before an attempt succeeded.
   *
   * `0` when the first candidate served the request. A value is a measurement,
   * not a placeholder (`X-Gateway-Fallback-Count`, D73).
   */
  readonly failoverCount?: number
  /**
   * Every attempt, in dispatch order, including the failed ones.
   *
   * A failed attempt's provider-reported usage is already folded into `usage`;
   * the list is how a reader can see where the tokens went.
   */
  readonly attempts?: readonly UsageAttempt[]
  /** The provider that served it, when a route resolved one. */
  readonly provider?: string
  /** The target's residency region, when the route declared one (D-BILL-4). */
  readonly region?: string
  /** The service tier the request was billed under (D-BILL-4). */
  readonly serviceTier?: 'sync' | 'batch'
  /** The HTTP status the client received, when the HTTP layer settled it. */
  readonly status?: number
  /** The cache prefix facts and whether the provider reported a hit (D-BILL-4). */
  readonly cache?: UsageCacheFacts
  /** What the `compress` phase did, when a compressor ran. */
  readonly compression?: UsageCompressionFacts
  /** The guardrail decision, when a guardrail ran (D-BILL-4). */
  readonly guardrail?: UsageGuardrailFacts
  /** The principal chain that owned the request. */
  readonly attribution?: UsageAttribution
  /** The token accounting. */
  readonly usage: TokenUsage
  /** Whether the counts are a pre-flight estimate rather than the provider's. */
  readonly estimated: boolean
  /** How the request ended. */
  readonly outcome: UsageOutcome
  /**
   * Whether the response was aborted. Set for a client disconnect and for a
   * guardrail abort; `terminatedByGuardrail` distinguishes the two.
   */
  readonly aborted: boolean
  /** Whether the gateway cut the stream because a guardrail fired. */
  readonly terminatedByGuardrail: boolean
  /** The provider's finish reason, when one arrived. */
  readonly finishReason?: TerminalReason
  /** When the request was admitted (ISO 8601). */
  readonly startedAt: string
  /** When it settled (ISO 8601). */
  readonly completedAt: string
  /** Wall-clock duration in milliseconds. */
  readonly durationMs: number
  /** Time to the first content chunk, when content arrived. */
  readonly firstTokenMs?: number
}

/**
 * The price half of a settled row.
 *
 * One fact, one home: the `complete` phase produces a {@link BillingFact}, the
 * data plane projects it onto this shape exactly once, and the ledger's
 * {@link LedgerBilling} and the HTTP sink's record both extend it. A new price
 * field is therefore declared here and nowhere else — the drift this shape
 * ends was a field (`skuId`) dropped by both hand-written projections.
 *
 * `undefined` amounts and an `unpricedReason` are mutually exclusive with a
 * `costMicros`: zero would be a fabricated price, and a reason without a cost
 * is the honest shape for a row the gateway could not price.
 */
export interface UsagePrice {
  /** The SKU a rate card priced (or would have priced). */
  readonly skuId?: string
  /** The effective-dated rate-card version the cost was computed under. */
  readonly rateCardVersion?: string
  /**
   * Which price authority supplied the card (D-BILL-1).
   *
   * Widened to `string` so a row names the exact billing list's source id, e.g.
   * `contract-2026` or `upstream@USD`; the three legacy values keep their meaning
   */
  readonly priceSource?: string
  /**
   * The currency of every `*Micros` amount on this row. Absent on an unpriced
   * row or on a row written before this field existed, which reads as USD
   */
  readonly currency?: 'USD' | 'CNY'
  /** The final contract amount in integer micro-USD, when priced. */
  readonly costMicros?: number
  /** The undiscounted list cost in integer micro-USD (D-BILL-5). */
  readonly listCostMicros?: number
  /** The cost after batch/contract multipliers, before the tenant override. */
  readonly effectiveCostMicros?: number
  /** The final contract amount; equal to `costMicros` on a priced row. */
  readonly contractCostMicros?: number
  /** The long-context tier's lower bound, when a tier priced the request (D33). */
  readonly tierFromInputTokens?: number
  /**
   * What the provider cache saved against the same tokens billed as ordinary
   * input, in micro-USD.
   *
   * Derived from the card's cache-read/write rates, so a card that prices the
   * cache the same as input honestly reports zero.
   */
  readonly cacheSavingsMicros?: number
  /** Why a row has no cost, when it should have been priced. */
  readonly unpricedReason?: string
}

/**
 * The model the caller asked for, normalizing a pre-attribution row.
 * @param record - the record.
 * @returns the requested model id.
 */
export function requestedModelOf(record: Pick<RequestUsage, 'model' | 'requestedModel'>): string {
  return record.requestedModel ?? record.model
}

/**
 * The model that was actually called, normalizing a pre-attribution row.
 * @param record - the record.
 * @returns the served model id.
 */
export function servedModelOf(record: Pick<RequestUsage, 'model' | 'servedModel'>): string {
  return record.servedModel ?? record.model
}

/** The normalised budget tags a usage row carries (D88). */
export interface AttributionBudgetTags {
  /** The tag ids, in principal order; one element for a legacy row. */
  readonly ids: readonly string[]
  /**
   * The display names, index-aligned with {@link AttributionBudgetTags.ids}.
   *
   * Empty means the row named none of its tags; it is never partial, because a
   * name paired with the wrong id would misattribute a closed row.
   */
  readonly names: readonly string[]
}

/**
 * Read a row's budget tags, v2 or legacy, by one rule.
 *
 * `budgetTagIds` wins; a row that carries only the singular `budgetTagId` reads
 * as a one-element list (D88). The names follow the same shape:
 * `budgetTagNames` when the row carried them, and otherwise the legacy singular
 * pair. A v2 row that omitted its names reads as ids with no names rather than
 * borrowing the deprecated `budgetTagName`, which cannot say which tag it
 * belongs to.
 * @param attribution - the row's attribution, or `undefined` for an
 *   unattributed request.
 * @returns the ids and their aligned names; both empty when there is no tag.
 */
export function attributionBudgetTags(
  attribution: Pick<UsageAttribution, 'budgetTagId' | 'budgetTagName' | 'budgetTagIds' | 'budgetTagNames'> | undefined,
): AttributionBudgetTags {
  if (attribution === undefined) return { ids: [], names: [] }
  const pluralIds = attribution.budgetTagIds
  const ids = pluralIds !== undefined && pluralIds.length > 0
    ? pluralIds
    : attribution.budgetTagId === undefined ? [] : [attribution.budgetTagId]
  const pluralNames = attribution.budgetTagNames
  if (pluralNames !== undefined && pluralNames.length === ids.length) return { ids, names: pluralNames }
  // A legacy row pairs its one singular id with its one singular name. A v2 row
  // expresses that same pair through the two arrays instead.
  if (pluralIds === undefined && attribution.budgetTagName !== undefined) {
    return { ids, names: [attribution.budgetTagName] }
  }
  return { ids, names: [] }
}

/**
 * Add two provider usage blocks.
 *
 * `totalTokens` is the provider's own total, so it is only added when both
 * blocks reported one: a derived total must not be presented as authoritative
 * @param left - the first block.
 * @param right - the second block.
 * @returns the sum.
 */
export function addTokenUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  const cacheRead = (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0)
  const cacheWrite = (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0)
  const reasoning = (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0)
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(left.totalTokens !== undefined && right.totalTokens !== undefined
      ? { totalTokens: left.totalTokens + right.totalTokens }
      : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
}

/** The sum of the provider-reported usage blocks, or `undefined` when none. */
function sumTokenUsage(usages: readonly (TokenUsage | undefined)[]): TokenUsage | undefined {
  let total: TokenUsage | undefined
  for (const usage of usages) {
    if (usage === undefined) continue
    total = total === undefined ? usage : addTokenUsage(total, usage)
  }
  return total
}

/** The route the accumulator was told the request would take. */
interface RecordedRoute {
  readonly requestedModel: string
  readonly servedModel: string
  readonly provider?: string
  readonly reason?: string
}

/** The accumulator that turns a chunk stream into a usage record. */
export class UsageAccumulator {
  private readonly started = Date.now()
  private firstTokenAt: number | undefined
  private usage: TokenUsage | undefined
  private finishReason: TerminalReason | undefined
  private outcome: UsageOutcome = 'completed'
  private route: RecordedRoute | undefined
  private readonly attemptList: UsageAttempt[] = []
  private outputChars = 0

  /**
   * Observe one canonical chunk.
   * @param chunk - the chunk the client received.
   */
  observe(chunk: StreamChunk): void {
    if (this.firstTokenAt === undefined && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')) {
      this.firstTokenAt = Date.now()
    }
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') this.outputChars += chunk.text.length
    if (chunk.type === 'usage') {
      // The provider wire may send usage after finish — OpenAI does — and the
      // block is authoritative wherever it appears. The bridge adapters
      // that feed `dsh-llm` hold the terminal instead, so this ordering is not
      // a gateway contract violation.
      this.usage = chunk.usage
    }
    if (chunk.type === 'finish') {
      this.finishReason = chunk.reason
      if (chunk.reason === 'error') this.outcome = 'error'
      if (chunk.reason === 'cancelled') this.outcome = 'aborted'
    }
  }

  /**
   * Mark an abnormal ending the chunk stream could not express.
   * @param outcome - how the request ended.
   */
  mark(outcome: UsageOutcome): void {
    if (this.outcome === 'completed') this.outcome = outcome
  }

  /**
   * How the request has ended so far.
   *
   * Read before the closing phases so the audit record can decide its outcome
   * from the settled facts rather than inferring it from a usage block.
   * @returns the current outcome; `completed` until something changes it.
   */
  get settledOutcome(): UsageOutcome {
    return this.outcome
  }

  /**
   * Record the route the request is dispatched on.
   *
   * The requested name comes from the inbound request; the served name comes
   * from the route decision, which may resolve a tier, a canonical id, or a
   * failover candidate. Recording both is what keeps a routed request from
   * being billed as the model the caller typed.
   * @param requestedModel - the model id the caller asked for.
   * @param route - the resolved route, when one exists.
   */
  recordRoute(requestedModel: string, route: RouteDecision | undefined): void {
    this.route = {
      requestedModel,
      servedModel: route?.model ?? requestedModel,
      ...(route?.provider !== undefined ? { provider: route.provider } : {}),
      ...(route?.reason !== undefined ? { reason: route.reason } : {}),
    }
  }

  /**
   * Record one dispatch attempt, in order.
   *
   * A failed attempt that reported usage stays billable (D73), so the usage is
   * carried on the attempt rather than discarded with the error.
   * @param attempt - the attempt and, when the provider sent one, its usage.
   */
  recordAttempt(attempt: UsageAttempt): void {
    this.attemptList.push(attempt)
  }

  /** The attempts recorded so far, in dispatch order. */
  get attempts(): readonly UsageAttempt[] {
    return this.attemptList
  }

  /**
   * The usage observed, if any.
   * @returns the provider's usage block.
   */
  get observedUsage(): TokenUsage | undefined {
    return this.usage
  }

  /**
   * Settle the record.
   * @param identity - the request's identity.
   * @returns the usage record.
   */
  settle(identity: {
    requestId: string
    tenant: string
    /** The model id the caller asked for. */
    model: string
    /** The served model, when the caller knows it and did not record a route. */
    servedModel?: string
    /** Why the served model was picked, when the caller did not record a route. */
    routeReason?: string
    /** Failover hops taken; defaults to the attempts after the first. */
    failoverCount?: number
    /** The attempts, when the caller owns the list instead of the accumulator. */
    attempts?: readonly UsageAttempt[]
    provider?: string
    /** The route target's residency region, when it declared one. */
    region?: string
    /** The service tier the request was billed under. */
    serviceTier?: 'sync' | 'batch'
    /** The HTTP status the client received. */
    status?: number
    /** The cache prefix facts, when the cache phase ran. */
    cache?: UsageCacheFacts
    /** What the `compress` phase did, when a compressor ran. */
    compression?: UsageCompressionFacts
    /** The guardrail decision, when a guardrail ran. */
    guardrail?: UsageGuardrailFacts
    /** The pre-flight input estimate, used only when no provider usage arrived. */
    estimatedInputTokens?: number
    attribution?: UsageAttribution
  }): RequestUsage {
    const completed = Date.now()
    const attempts = identity.attempts ?? this.attemptList
    const requestedModel = this.route?.requestedModel ?? identity.model
    const servedModel = identity.servedModel ?? this.route?.servedModel ?? identity.model
    // The successful attempt's usage is the stream's own `usage` frame; an
    // attempt list that repeats it must not be added twice. Only the failed
    // and cancelled attempts — which never produced a usage frame — add to it.
    const served = this.usage ?? sumTokenUsage(attempts.filter(attempt => attempt.outcome === 'ok').map(attempt => attempt.usage))
    const failed = sumTokenUsage(attempts.filter(attempt => attempt.outcome !== 'ok').map(attempt => attempt.usage))
    // A provider that omitted usage leaves an estimate, never a zero-token
    // record. The estimate is flagged `estimated` and is never billed.
    const estimatedOutput = Math.max(0, Math.ceil(this.outputChars / 4))
    const estimate = identity.estimatedInputTokens !== undefined || estimatedOutput > 0
      ? {
        inputTokens: Math.max(0, identity.estimatedInputTokens ?? 0),
        outputTokens: estimatedOutput,
      }
      : undefined
    const usage = failed === undefined
      ? served ?? estimate ?? { inputTokens: 0, outputTokens: 0 }
      : addTokenUsage(served ?? estimate ?? { inputTokens: 0, outputTokens: 0 }, failed)
    const routeReason = identity.routeReason ?? this.route?.reason
    const provider = identity.provider ?? this.route?.provider
    return {
      requestId: identity.requestId,
      tenant: identity.tenant,
      // The legacy field follows the served model so a reader that predates
      // the attribution split still prices the model that ran.
      model: servedModel,
      requestedModel,
      servedModel,
      ...(routeReason !== undefined ? { routeReason } : {}),
      failoverCount: identity.failoverCount ?? hopsOf(attempts),
      attempts: [...attempts],
      ...(provider !== undefined ? { provider } : {}),
      ...(identity.region !== undefined ? { region: identity.region } : {}),
      ...(identity.serviceTier !== undefined ? { serviceTier: identity.serviceTier } : {}),
      ...(identity.status !== undefined ? { status: identity.status } : {}),
      ...(identity.cache !== undefined ? { cache: identity.cache } : {}),
      ...(identity.compression !== undefined ? { compression: identity.compression } : {}),
      ...(identity.guardrail !== undefined ? { guardrail: identity.guardrail } : {}),
      ...(identity.attribution !== undefined ? { attribution: identity.attribution } : {}),
      usage,
      // A self-counted figure is never presented as the provider's. An
      // attempt that reported its own tokens is the provider's figure too.
      estimated: served === undefined && failed === undefined,
      outcome: this.outcome,
      aborted: this.outcome === 'aborted' || this.outcome === 'guardrail',
      terminatedByGuardrail: this.outcome === 'guardrail',
      ...(this.finishReason !== undefined ? { finishReason: this.finishReason } : {}),
      startedAt: new Date(this.started).toISOString(),
      completedAt: new Date(completed).toISOString(),
      durationMs: completed - this.started,
      ...(this.firstTokenAt !== undefined ? { firstTokenMs: this.firstTokenAt - this.started } : {}),
    }
  }
}
