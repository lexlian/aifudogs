// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's canonical request, response, and usage types.
 *
 * These shapes mirror `dsh-llm`'s `TokenUsage` and `StreamChunk` rather than
 * duplicating them: the gateway extends the harness's canonical types at the
 * adapter boundary. Until `dsh-llm` enters the
 * dependency closure, the shapes are restated here with the same field
 * names and semantics, and the adapter task owns the reconciliation.
 *
 * The wire codec is a separate concern: an OpenAI-compatible request carries
 * `snake_case` fields on the wire, and the codec translates
 * between the wire form and these canonical forms.
 */

/** The lifetime a provider billed a prompt-cache write under (D-BILL-3). */
export type CacheWriteTtl = '5m' | '30m' | '1h' | '12h' | 'none'

/** One cache-write class: the lifetime and the tokens written under it. */
export interface CacheWriteTokens {
  /** The lifetime the provider reported, or `none` when it reported only a total. */
  readonly ttl: CacheWriteTtl
  /** Tokens written under this lifetime. */
  readonly tokens: number
}

/**
 * Token counts for one generation.
 *
 * `totalTokens` is the provider's own total when it reports one; a gateway
 * that derives a total marks the record `estimated` rather than presenting a
 * derived figure as authoritative — the provider's usage is the billing truth.
 */
export interface TokenUsage {
  /** Prompt tokens, including any that were served from a provider cache. */
  inputTokens: number
  /** Completion tokens. */
  outputTokens: number
  /** The provider's authoritative full-call total, when it reports one. */
  totalTokens?: number
  /** Prompt tokens read from a provider-side prompt cache. */
  cacheReadTokens?: number
  /** Prompt tokens written into a provider-side prompt cache. */
  cacheWriteTokens?: number
  /**
   * The write classes, when the provider reports a lifetime split.
   *
   * The tokens here sum to `cacheWriteTokens`; a reader must price the classes,
   * not the total and the classes together (D-BILL-3).
   */
  cacheWriteTtls?: readonly CacheWriteTokens[]
  /** Reasoning tokens, for providers that report them separately. */
  reasoningTokens?: number
}

/** A tool call's identifier within one generation. */
export type ToolCallId = string

/** A tool call's incremental arguments, as providers stream them. */
export interface ToolCallDelta {
  /** The provider's index for this call within the response. */
  index: number
  /** The call's identifier; providers repeat it across deltas. */
  id: ToolCallId
  /** The call's name, when the provider sends it in this delta. */
  name?: string
  /** A fragment of the JSON-encoded arguments. */
  argumentsDelta: string
}

/**
 * One upstream pair an abnormal terminal frame names as attempted.
 *
 * The pair is the provider and the model that were actually dialled, in
 * dispatch order — never the address the caller typed. It is the same fact the
 * ledger's {@link UsageAttempt} carries, projected onto the frame without the
 * billing fields a stream has no use for.
 */
export interface TerminalAttempt {
  /** The provider this attempt dialled. */
  readonly provider: string
  /** The model this attempt dialled — the served model of the hop. */
  readonly model: string
}

/**
 * Structured detail for an `error` or `cancelled` terminal frame.
 *
 * `code` and `message` are the original payload and never move. The optional
 * fields are **additive**: `requestedModel` is the address the caller asked
 * for (which a routed or failed-over request no longer names on its own),
 * `attempts` the pairs the gateway dialled in order, and `failureClass` the
 * classification-table row the failure fell into. A
 * payload that sets none of them renders exactly as it did before they
 * existed; the frame itself still carries the **served** model in its `model`
 * field.
 */
export interface TerminalError {
  /** A stable machine code. */
  readonly code: string
  /** A human-readable account. */
  readonly message: string
  /** The model address the caller asked for, before routing resolved it. */
  readonly requestedModel?: string
  /** The pairs the gateway attempted, in dispatch order. */
  readonly attempts?: readonly TerminalAttempt[]
  /** The failure-table class the ending fell into, when it classified. */
  readonly failureClass?: string
}

/** One canonical streaming delta. */
export type StreamChunk =
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: ToolCallId; name?: string; argumentsDelta: string }
  | { type: 'usage'; usage: TokenUsage }
  | {
    type: 'finish'
    reason: 'stop' | 'length' | 'tool-calls' | 'cancelled' | 'error'
    /** Structured detail for an `error` or `cancelled` ending. */
    error?: TerminalError
  }

/**
 * One part of a multimodal message's content.
 *
 * This is the OpenAI content-parts set, not a general block model: a text part
 * and an image reference are all the OpenAI-compatible wire carries. A part
 * type outside this union is refused by the codec with a structured 400 that
 * names the part's index.
 */
export type ContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image_url'
    readonly imageUrl: {
      /** An `https:` URL or a `data:` URI carrying the image bytes. */
      readonly url: string
      /** The provider's fidelity hint; omitted when the client sent none. */
      readonly detail?: 'auto' | 'low' | 'high'
    }
  }

/** A message in a canonical chat request. */
export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  /**
   * The message's text.
   *
   * For a string-content message this is the client's string verbatim. For a
   * multimodal message it is the concatenation of the `text` parts, so every
   * consumer that reads `.content` as text (audit, guardrail, cache, token
   * estimation) keeps working unchanged; the structured parts travel in
   * {@link ChatMessage.parts}.
   */
  content: string
  /**
   * The structured content parts, when the wire carried the OpenAI array form
   * (`content: [{ type: 'text' }, { type: 'image_url' }]`).
   *
   * Absent for an ordinary string message, so string-only consumers see
   * exactly the shape they always did.
   */
  parts?: readonly ContentPart[]
  /** The tool call this message carries, for `assistant` messages. */
  toolCalls?: ReadonlyArray<{ id: ToolCallId; name: string; arguments: string }>
  /** The tool call this message answers, for `tool` messages. */
  toolCallId?: ToolCallId
}

/** A tool the model may call, in the OpenAI wire shape. */
export interface ToolDefinition {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description?: string
    /** A JSON Schema for the call's arguments. */
    readonly parameters?: Readonly<Record<string, unknown>>
    readonly strict?: boolean
  }
}

/** How the model may choose a tool. */
export type ToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { readonly type: 'function'; readonly function: { readonly name: string } }

/** The response format the client asked for. */
export type ResponseFormat =
  | { readonly type: 'text' }
  | { readonly type: 'json_object' }
  | {
    readonly type: 'json_schema'
    readonly json_schema: {
      readonly name: string
      readonly description?: string
      readonly schema?: Readonly<Record<string, unknown>>
      readonly strict?: boolean
    }
  }

/**
 * The OpenAI sampling and control parameters a request carries.
 *
 * The codec accepts exactly this set and forwards it verbatim to the adapter,
 * which serializes it into the upstream body. Every other field is refused
 * with a structured 400 naming it: the gateway used to accept-and-ignore the
 * whole OpenAI parameter surface, which silently changed a client's intent
 * while returning a 200.
 *
 * The nested shapes (`tools`, `toolChoice`, `responseFormat`) stay in the
 * OpenAI wire form because the OpenAI-compatible adapter is the only consumer;
 * the scalars are camelCased and serialized back to `snake_case` at dispatch.
 *
 * Every field here has a declaration in `parameters.ts`, which drives both
 * the parser and the serializer. Adding a field without one is a build failure,
 * not a silently dropped parameter.
 */
export interface ChatParameters {
  /** Sampling temperature, `0`–`2`. */
  readonly temperature?: number
  /** Nucleus sampling probability, `0`–`1`. */
  readonly topP?: number
  /**
   * The completion ceiling.
   *
   * `maxTokensField` records which wire name the client used, because OpenAI's
   * newer models reject `max_tokens` and require `max_completion_tokens`; the
   * adapter echoes the name the client chose rather than picking one.
   */
  readonly maxTokens?: number
  /** The wire field `maxTokens` came from; defaults to `max_tokens`. */
  readonly maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  /** One stop sequence, or up to four. */
  readonly stop?: string | readonly string[]
  /** Presence penalty, `-2`–`2`. */
  readonly presencePenalty?: number
  /** Frequency penalty, `-2`–`2`. */
  readonly frequencyPenalty?: number
  /** The sampling seed, for reproducible sampling. */
  readonly seed?: number
  /** The structured-output request. */
  readonly responseFormat?: ResponseFormat
  /** The tools the model may call. */
  readonly tools?: readonly ToolDefinition[]
  /** How the model chooses a tool. */
  readonly toolChoice?: ToolChoice
  /** Whether the model may emit several tool calls in one turn. */
  readonly parallelToolCalls?: boolean
  /** The end-user identifier the provider may use for abuse detection. */
  readonly user?: string
  /**
   * The number of choices to generate. Only `1` is accepted: the streaming
   * scanner and the non-streaming collector both model one choice.
   */
  readonly n?: number
}

/**
 * The operation a data-plane request performs (D30).
 *
 * It is the **entitlement** vocabulary: the route that parses a request sets
 * it, the `authorize` phase reads it, and the key's operation grant is checked
 * against it. `gateway-core` keeps its own union rather than importing the
 * policy package (the dependency runs one way only); the policy package has a
 * compile-time test that its `Operation` is assignable to this type.
 */
export type GatewayAction =
  | 'chat:complete'
  | 'messages:complete'
  | 'responses:create'
  | 'embeddings:create'
  | 'rerank:create'
  | 'images:generate'
  | 'images:edit'
  | 'audio:speech'
  | 'audio:transcribe'
  | 'audio:translate'
  | 'video:generate'
  | 'moderations:create'
  | 'realtime:connect'
  | 'files:write'
  | 'files:read'
  | 'files:delete'
  | 'batches:create'
  | 'batches:read'
  | 'batches:cancel'
  | 'fine_tuning:create'
  | 'fine_tuning:read'
  | 'fine_tuning:cancel'
  | 'tokenize:count'
  | 'models:list'

/**
 * The provider call, resolved by the `upstream` phase (D68).
 *
 * The route phase has already chosen the target; the `upstream` phase turns
 * that decision into a callable thunk, and the caller — the HTTP handler, or a
 * test driving the plugin runtime — invokes it. The thunk closes over the
 * request and its scope, so it needs only the caller's abort signal: the
 * provider stream starts when the thunk is called, never when it is recorded,
 * which is what keeps the response head, the retry window, and the first
 * upstream byte in the order they were.
 */
export type DispatchThunk = (signal?: AbortSignal) => AsyncIterable<StreamChunk>

/** The canonical inbound request, after the wire codec has normalized it. */
export interface GatewayRequest {
  /** The gateway's request id; a client-supplied `X-Request-Id` is echoed. */
  requestId: string
  /**
   * The operation the request performs.
   *
   * Set by the route that parsed it, read by the `authorize` phase. It is not
   * on the wire: a client cannot choose its action (D30).
   */
  action?: GatewayAction
  /** The model the caller asked for, before routing resolves it. */
  model: string
  messages: readonly ChatMessage[]
  /** Whether the caller asked for a streamed response. */
  stream: boolean
  /**
   * The sampling and control parameters the client sent.
   *
   * Absent when the client sent none, which keeps a hand-built request (the
   * `dsh-llm` bridge, a plugin's synthetic call) exactly as it was.
   */
  parameters?: ChatParameters
  /** The resolved principal, filled in by the `auth` phase. */
  principal?: Principal
  /** The resolved route, filled in by the `route` phase. */
  route?: RouteDecision
  /**
   * Every target the `route` phase found eligible, best first (D71).
   *
   * An exact model id yields its ordered targets; a tier name yields the head
   * target of each ordered model. The failover executor walks this list, so
   * `route` is always `candidates[0]` when both are present.
   */
  candidates?: readonly RouteDecision[]
  /**
   * The provider call, recorded by the `upstream` phase (D68).
   *
   * The phase records it; the caller invokes it. A request that never ran the
   * phases (an embedded caller, a synthetic request) has no thunk and uses the
   * deployment's fallback dispatch instead.
   */
  dispatch?: DispatchThunk
  /** The usage, filled in by the `complete` phase. */
  usage?: TokenUsage
  /** Free-form, per-request scratch space for plugins. */
  metadata: Map<string, unknown>
}

/**
 * The resolved principal chain: the ancestry a request's authority is
 * evaluated against. The organization is required; the node the
 * credential names is optional, because the local-file mode has a single
 * tenant.
 */
export interface Principal {
  tenant: string
  organization?: string
  /**
   * The org unit this credential names (D81).
   *
   * **One** node per credential. The four fixed ids this replaced
   * (`department`, `team`, `project`, `application`) could not express a
   * tenant-defined kind, and an open tree is neither four levels deep nor
   * spelled the same way twice.
   */
  orgUnitId?: string
  /**
   * The materialized path of the org unit the credential names (D26).
   *
   * The path is the authority: it carries the lineage the id alone cannot,
   * and it is the snapshot a later re-org cannot rewrite.
   */
  path?: string
  /**
   * The budget tag the credential is bound to (D27).
   *
   * A budget tag has no parent and no roll-up: keys carrying the same tag
   * share one budget, and the tag travels on the credential so changing it
   * needs no snapshot reload.
   *
   * @deprecated Use {@link budgetTags} (0-N, D88). Kept as the first-tag alias
   * for one format generation.
   */
  budgetTagId?: string
  /**
   * The budget tags the credential is gated by (D88); 0-N, flat.
   *
   * Every tag is an independent AND gate; there is no parent, roll-up or
   * inheritance between tags, and `[]` is valid.
   */
  budgetTags?: readonly string[]
  /**
   * The direct model refs (`<provider>/<model>`) the credential may call.
   *
   * Copied from the verified key record at admission; a direct ref pins one
   * provider and disables failover.
   */
  models?: readonly string[]
  /**
   * The virtual models the credential is entitled through.
   *
   * A live reference: the effective pairs are expanded from the registry
   * generation in force at request time, and holding the ref is what grants
   * the `<virtual_model>` address.
   */
  virtualModels?: readonly string[]
  /**
   * @deprecated Use {@link virtualModels}; accepted as a one-release alias.
   */
  groups?: readonly string[]
  /**
   * The operations the credential may invoke, or `['All']`.
   *
   * `All` covers model-supported operations only; gateway-owned operations
   * are always named explicitly. An absent or empty list grants nothing.
   */
  operations?: readonly string[]
  /** The caller's permitted data-residency region (D74). */
  dataRegion?: string
  /** The virtual key that authenticated the request. */
  keyId?: string
  /** The principal (user or service account) the credential represents. */
  principalId?: string
  /** Whether the principal is a human or a service account. */
  principalType?: 'user' | 'service_account'
  /** The roles the principal carries. */
  roles: readonly string[]
  /**
   * The credential family that proved this principal (D-attribution).
   *
   * Carried from resolution, never inferred later from the presence of a
   * tenant or a key id: an unattributed request is a recordable state.
   */
  credentialFamily?: 'virtual_key' | 'oidc' | 'service_account' | 'workload' | 'ip'
  /** Whether the credential is attributable to a principal at all. */
  attributed?: boolean
  /**
   * The identity snapshot generation that resolved this principal.
   *
   * Admission pins it; the authorizer honors it so a request is never
   * authorized by a policy generation newer than the one that admitted it.
   */
  policyGeneration?: string
}

/** The route the `route` phase resolved. */
export interface RouteDecision {
  /**
   * The model that is dialled upstream (D71).
   *
   * A logical model has targets, and a target names the model the provider
   * knows; this is that name, not the client's alias. It is the one
   * served-model field: the wire renders it, `X-Gateway-Model-Resolved`
   * carries it, the dispatcher dials it, and the ledger records it.
   */
  model: string
  /** The provider that serves it. */
  provider?: string
  /**
   * The **gateway** model id this decision serves.
   *
   * `model` is the vendor's served-model name (D71); a VM address resolves to
   * pairs across several gateway models, so the entitlement filter and the
   * ledger need the gateway id beside the served name.
   */
  gatewayModel?: string
  /** The upstream base URL, when the route is a real provider call. */
  upstream?: string
  /** The credential reference resolved at dispatch, never the secret (D71). */
  credentialRef?: string
  /** The target's effective residency region, when it declares one (D71). */
  region?: string
  /**
   * The stable target id — `provider:model` — the cooldown is keyed by (D72).
   */
  targetId?: string
  /** Why this route was chosen — surfaced in traces and the console. */
  reason?: string
}
