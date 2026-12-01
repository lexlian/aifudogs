// SPDX-License-Identifier: Apache-2.0
/**
 * Deterministic traffic-plan builders for the perf utility.
 *
 * A plan is a pure function of its arguments and `--seed`: the same inputs
 * always produce the same ordered list of HTTP calls. The CLI turns each
 * `PlannedCall` into a real request; nothing here touches the network. Only the
 * OpenAI `/v1/chat/completions` wire shape is emitted (OpenAI first), plus the
 * handful of GET admin targets used by the `mixed` scenario.
 *
 * **The cache regime (D-PERF-1).** A load run measures the traffic it sends,
 * so the traffic's cache state must be a *declared* property of the plan, not
 * an accident of the prompt text. Two axes state it:
 *
 * - {@link CacheRegime} — where the per-request nonce lands, and therefore
 *   which cache layer the run defeats: `cold` busts both the gateway's L1
 *   response cache and the provider's L0 prefix cache; `warm` keeps the L0
 *   prefix warm and busts L1; `mixed` additionally repeats a declared fraction
 *   of requests verbatim so the hit path is measured too.
 * - {@link PrefixShape} — whether the conversation has a stable-prefix region
 *   at all. With one user turn and no system message there is **no** stable
 *   prefix, so the provider's prefix cache cannot engage and a `cold` run has
 *   nothing to bust. `shared` puts a stable system prefix in front, which is
 *   what makes L0 reachable.
 *
 * The nonce is what makes a request unique; the corpus (`./corpus.ts`) is what
 * makes it *varied*. Keeping them separate is what lets a plan be both
 * reproducible and representative.
 */

import { corpusBand, selectCorpus, estimateCorpusTokens } from './corpus.ts'
import type { CorpusEntry, CorpusRow } from './corpus.ts'

export type ScenarioId = 'chat' | 'duplicate' | 'agent' | 'spend' | 'budget' | 'mixed'

export type PromptClass = 'short' | 'long' | 'code'

/**
 * The declared cache regime (D-PERF-1).
 *
 * - `cold` — the nonce lands in the **system** message, so the L0 prefix hash
 *   differs per request and the L1 body hash differs too. The provider's
 *   prefill is paid in full on every call.
 * - `warm` — the nonce lands in the **last user turn**, so the stable prefix is
 *   reused (L0 hits) while the body differs (L1 misses).
 * - `mixed` — `warm`, plus a declared fraction of requests that repeat an
 *   earlier request verbatim, so the L1 hit path is measured at a known rate.
 */
export type CacheRegime = 'cold' | 'warm' | 'mixed'

/**
 * Whether the conversation carries a stable-prefix region (D-PERF-1).
 *
 * `none` reproduces the historical wire shape (one user turn, no system
 * message): the provider's prefix cache is then inert and the run measures the
 * L1 layer only. `shared` adds a stable system prefix, which is what makes the
 * L0 layer reachable at all.
 */
export type PrefixShape = 'none' | 'shared'

/** Every cache regime, in the order the documentation lists them. */
export const CACHE_REGIMES: readonly CacheRegime[] = ['cold', 'warm', 'mixed']

/** Every prefix shape, in the order the documentation lists them. */
export const PREFIX_SHAPES: readonly PrefixShape[] = ['none', 'shared']

/** The default regime: a load run should pay the provider's real cost. */
export const DEFAULT_CACHE_REGIME: CacheRegime = 'cold'

/** The default prefix shape: the historical wire shape. */
export const DEFAULT_PREFIX_SHAPE: PrefixShape = 'none'

export interface CallTags {
  scenario: string
  session: string
  tenant?: string
  kind?: string
  model?: string
  keyId?: string
  /** The declared cache regime of the plan. */
  cacheRegime?: string
  /** Whether the call reused an earlier request verbatim (`mixed` only). */
  repeated?: string
}

export interface PlannedCall {
  id: string
  method: 'GET' | 'POST'
  path: string
  headers: Record<string, string>
  body: unknown
  stream: boolean
  tags: CallTags
}

export interface StopConditions {
  targetTokens?: number
  targetUsd?: number
  maxCalls: number
}

export interface TrafficPlan {
  scenario: ScenarioId
  seed: number
  calls: PlannedCall[]
  /** Present only for `spend`; the runner owns the actual stop decision. */
  stop?: StopConditions
  /** The declared cache regime (D-PERF-1). */
  cacheRegime: CacheRegime
  /** The declared prefix shape (D-PERF-1). */
  prefixShape: PrefixShape
  /** The corpus entries the plan drew on; empty when no corpus was supplied. */
  corpus: readonly CorpusEntry[]
  /**
   * How many responses a working L1 cache would serve from the store (D-PERF-3).
   *
   * Computed exactly at plan time by counting the requests that repeat an
   * earlier one byte-for-byte. The driver compares the observed hit count
   * against it, so the gate asserts against the plan rather than against a
   * guess.
   */
  expectedCacheHits: number
  /**
   * How many distinct L0 prefix identities the plan should produce (D-PERF-3).
   *
   * `undefined` when the plan makes no claim — with `--prefix-shape none` and
   * one turn there is no stable prefix at all, so there is nothing to assert.
   */
  expectedDistinctPrefixes?: number
}

export interface PlanArgs {
  /** Master seed; every random draw is derived from it. */
  seed?: number
  /** Total number of data-plane calls (`mixed` distributes across classes). */
  count?: number
  /** Fraction of chat-style calls that use SSE (0..1). */
  streamRatio?: number
  /** Conversation depth carried in each request's `messages` array. */
  turns?: number
  /** Prompt class for `chat`. */
  promptClass?: PromptClass
  /** `max_tokens` for generated calls. */
  maxTokens?: number
  /** Model pool; one is chosen per call from the seeded RNG. */
  models?: string[]
  /** Primary model (used when `models` is absent). */
  model?: string
  /** `duplicate`: number of exact-repeat calls drawn from a shared prefix pool. */
  duplicates?: number
  /** `duplicate`: shared-prefix length in tokens (default 1024 for cache oracle). */
  prefixTokens?: number
  /** The declared cache regime (D-PERF-1). */
  cacheRegime?: CacheRegime
  /** Whether the conversation carries a stable-prefix region (D-PERF-1). */
  prefixShape?: PrefixShape
  /** `mixed`: the fraction of requests that repeat an earlier one verbatim. */
  cacheRepeatRate?: number
  /** The corpus rows the plan draws its prompt bodies from. */
  corpus?: readonly CorpusRow[]
  /** How many corpus entries the plan may use (default: all of them). */
  corpusSize?: number
  /** `agent`: number of independent tool-loop sessions. */
  sessions?: number
  /** `agent`: parallel tool calls emitted per assistant turn. */
  parallelTools?: number
  /** `agent`: upstream scenario marker appended to the first user message. */
  marker?: string
  /** `spend`: stop once this many total tokens were observed. */
  targetTokens?: number
  /** `spend`: stop once this estimated dollar spend was observed. */
  targetUsd?: number
  /** `budget`: warn threshold the driver provisions, in USD. */
  warnUsd?: number
  /** `budget`: hard ceiling the driver provisions, in USD. */
  hardUsd?: number
  /** `budget`: RPM limit the driver provisions. */
  rpm?: number
  /** `budget`: TPM limit the driver provisions. */
  tpm?: number
  /** `budget`: name of the budget tag the driver provisions. */
  budgetTag?: string
  /** Safety cap on executed calls (also used as the default planned count). */
  maxCalls?: number
  /** `mixed`: comma-separated `name=weight` pairs. */
  weights?: string
}

const DEFAULT_MODEL = 'gpt-4o-mini'
const DEFAULT_PREFIX_TOKENS = 1024
const ADMIN_PATHS = ['/v1/models', '/metrics', '/healthz', '/admin/api/admin/status'] as const

/**
 * The nonce shape (D-PERF-2).
 *
 * A letter at each end and a bounded digit run: the shipped guardrail pack
 * matches a 13–19 digit run as a credit card and a 17-digit run as a CN id
 * card, so a nonce of bare digits would turn a load run into a content-safety
 * run. The shape makes that impossible by construction; the test proves it
 * against the shipped rule pack.
 */
export const NONCE_PATTERN = /^p[0-9a-f]{12}q$/

/** How many hex characters the nonce carries between its two letters. */
const NONCE_HEX_LENGTH = 12

const DESCRIPTIONS: ReadonlyArray<{ id: ScenarioId; description: string }> = [
  { id: 'chat', description: 'N prompt-class chat calls with configurable stream ratio and turn depth.' },
  { id: 'duplicate', description: 'Shared-prefix calls with X exact repeats to exercise the prefix cache.' },
  { id: 'agent', description: 'MCP-shaped tools with multi-turn parallel tool_use/tool_result loops.' },
  { id: 'spend', description: 'Budget-bound calls stopped by target tokens, target dollars or a 402.' },
  { id: 'budget', description: 'Provisioned warn/hard/RPM/TPM limits driven in ordered phases; reads warning headers and 402/429 details.' },
  { id: 'mixed', description: 'Weighted mix of the four data-plane scenarios plus admin GET targets.' },
]

export function listScenarios(): Array<{ id: ScenarioId; description: string }> {
  return DESCRIPTIONS.map(entry => ({ id: entry.id, description: entry.description }))
}

/** Small, dependency-free PRNG (mulberry32). */
function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** FNV-1a hash: derive stable sub-seeds for mixed sub-scenarios. */
function hashString(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function clampInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.floor(value))
}

function clampUnit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

function modelsOf(args: PlanArgs): string[] {
  if (args.models !== undefined && args.models.length > 0) return args.models
  return [args.model ?? DEFAULT_MODEL]
}

function tagBase(scenario: string, index: number, model: string, rng: () => number, regime: CacheRegime): CallTags {
  const tenant = `tenant-${Math.floor(rng() * 4)}`
  const kind = rng() < 0.5 ? 'apps' : 'default'
  return {
    scenario,
    session: `${scenario}-${index}`,
    tenant,
    kind,
    model,
    keyId: `key-${Math.floor(rng() * 8)}`,
    cacheRegime: regime,
  }
}

function chatHeaders(stream: boolean): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
  }
}

/**
 * Draw a fresh nonce (D-PERF-2).
 *
 * Fixed-width and byte-unique per call: uniqueness is what defeats the L1 key
 * and the single-flight coalescer, and a fixed width keeps the prompt's token
 * count predictable across a run.
 * @param rng - the seeded PRNG.
 * @returns the nonce.
 */
export function makeNonce(rng: () => number): string {
  let hex = ''
  for (let index = 0; index < NONCE_HEX_LENGTH; index += 1) {
    hex += Math.floor(rng() * 16).toString(16)
  }
  const nonce = `p${hex}q`
  // The shape is a constant, so this cannot fail; it is here so that a future
  // change to the format cannot silently produce a PII-looking nonce.
  if (!NONCE_PATTERN.test(nonce)) throw new Error(`the nonce format is broken: ${nonce}`)
  return nonce
}

/**
 * The bodies the plan draws its prompts from.
 *
 * With a corpus, the bodies are the corpus entries of the requested class; a
 * class that the corpus cannot satisfy falls back to the whole corpus rather
 * than to nothing. Without a corpus, the built-in templates are used, so the
 * historical behaviour remains available.
 */
interface PromptPool {
  readonly bodies: readonly string[]
  readonly entries: readonly CorpusEntry[]
}

/**
 * Select the corpus entries a prompt class asks for.
 *
 * `short` and `long` are token bands; `code` is the corpus's own `for_devs`
 * flag, which is the only developer-oriented signal the format carries.
 * @param entries - the selected corpus entries.
 * @param cls - the requested class.
 * @returns the matching entries, or every entry when the class is empty.
 */
function entriesForClass(entries: readonly CorpusEntry[], cls: PromptClass): CorpusEntry[] {
  const matching = cls === 'code'
    ? entries.filter(entry => entry.forDevs)
    : entries.filter(entry => corpusBand(entry.tokens) === cls)
  return matching.length > 0 ? matching : [...entries]
}

/**
 * Build the prompt pool for a plan.
 * @param args - the plan arguments.
 * @param seed - the master seed.
 * @returns the pool.
 */
function buildPromptPool(args: PlanArgs, seed: number): PromptPool {
  const rows = args.corpus
  if (rows === undefined || rows.length === 0) return { bodies: [], entries: [] }
  const size = clampInt(args.corpusSize, rows.length, 1)
  const selected = selectCorpus(rows, seed, size)
  const cls = args.promptClass ?? 'short'
  const matching = entriesForClass(selected, cls)
  return { bodies: matching.map(entry => entry.prompt), entries: selected }
}

/**
 * The built-in prompt bodies, used when no corpus was supplied.
 * @param cls - the prompt class.
 * @param prefixTokens - the shared-prefix length for the `long` class.
 * @param rng - the seeded PRNG.
 * @returns the body.
 */
function builtinBody(cls: PromptClass, prefixTokens: number, rng: () => number): string {
  if (cls === 'code') {
    return [
      'Write a TypeScript function `sumTokens(counts: number[]): number` that returns the total.',
      'Include input validation and a short doc comment.',
      `Use seed marker ${Math.floor(rng() * 1e6)}.`,
    ].join(' ')
  }
  if (cls === 'long') {
    // ~4 characters per token; a long-but-bounded context fixture.
    const sentence = 'The quick brown fox jumps over the lazy dog while the perf harness measures latency. '
    const targetChars = Math.max(256, prefixTokens * 4)
    let text = ''
    while (text.length < targetChars) text += sentence
    return `${text.slice(0, targetChars)}\nQuestion: summarize the passage in one sentence.`
  }
  return 'Reply with exactly the word: pong'
}

/**
 * The stable system prefix for a `shared` prefix shape.
 *
 * It must reach the provider's minimum prefix size or the L0 layer is inert,
 * so the prefix is assembled from corpus entries until it does. With no corpus
 * the built-in long body is used.
 * @param pool - the prompt pool.
 * @param prefixTokens - the target size in tokens.
 * @param rng - the seeded PRNG.
 * @returns the stable prefix text.
 */
function buildSharedPrefix(pool: PromptPool, prefixTokens: number, rng: () => number): string {
  if (pool.bodies.length === 0) return builtinBody('long', prefixTokens, rng)
  // Longest first: a corpus's longest entries are the natural stable prefix,
  // and reaching the minimum with one entry keeps the prefix a single block.
  const ordered = [...pool.bodies].sort((a, b) => estimateCorpusTokens(b) - estimateCorpusTokens(a))
  let prefix = ''
  for (const body of ordered) {
    prefix = prefix.length === 0 ? body : `${prefix}\n\n${body}`
    if (estimateCorpusTokens(prefix) >= prefixTokens) break
  }
  return prefix
}

/**
 * The body for one call, drawn from the pool.
 *
 * The pool is walked round-robin so every entry is used evenly, and the corpus
 * was already shuffled by the seed — the two together give a spread over the
 * corpus rather than a random walk with a long tail.
 * @param pool - the prompt pool.
 * @param index - the call index.
 * @param cls - the prompt class.
 * @param prefixTokens - the shared-prefix length.
 * @param rng - the seeded PRNG.
 * @returns the body.
 */
function bodyFor(pool: PromptPool, index: number, cls: PromptClass, prefixTokens: number, rng: () => number): string {
  if (pool.bodies.length === 0) return builtinBody(cls, prefixTokens, rng)
  return pool.bodies[index % pool.bodies.length]!
}

/**
 * Where the nonce lands, given the regime and the prefix shape (D-PERF-1).
 *
 * The choice is the whole point of the axis: the L1 key covers the whole body,
 * so a nonce anywhere in the messages busts it, while the L0 prefix hash covers
 * only the stable region, so only a nonce in the system message busts that.
 */
interface NoncePlacement {
  /** The system message, or `undefined` when the shape carries none. */
  readonly system?: string
  /** Whether the nonce also lands in the last user turn. */
  readonly userTurn: boolean
  /**
   * The body the **history** turns carry.
   *
   * Every message before the last user turn is part of the stable prefix, so
   * a varying body there would change the prefix identity per request — the
   * `warm` regime would silently become `cold`. The history therefore uses a
   * shared body and only the last turn varies.
   */
  readonly historyBody?: string
}

/**
 * Build the message list for one call.
 *
 * The system message carries the stable prefix (when the shape has one). In
 * the `cold` regime the nonce rides in the system message, which is what makes
 * the L0 prefix hash differ per request while keeping the prefix's *shape*
 * constant. In the `warm` and `mixed` regimes the system message is byte-stable
 * across calls — that is what a warm prefix cache means — and the nonce lands
 * in the last user turn instead.
 *
 * The **history** turns carry the shared body, not the per-call one: every
 * message before the last user turn is part of the stable prefix
 * (`cache/src/prefix.ts:83-93`), so a varying body there would change the
 * prefix identity per request and the `warm` regime would silently become
 * `cold`. Only the last turn varies.
 *
 * The nonce is passed in rather than drawn here, because **its scope decides
 * what a repeat is**: a per-call nonce makes every request unique (so the L1
 * key never collides), while a per-body nonce lets the `duplicate` scenario
 * issue byte-identical requests and actually measure a cache hit.
 * @param body - the per-call prompt body.
 * @param turns - the conversation depth.
 * @param placement - where the nonce lands.
 * @param nonce - the nonce for this request.
 * @returns the messages.
 */
function buildMessages(
  body: string,
  turns: number,
  placement: NoncePlacement,
  nonce: string,
): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = []
  if (placement.system !== undefined) {
    // The cold regime varies the stable region per request; the warm regimes
    // leave it byte-identical so the provider can reuse it.
    const system = placement.userTurn ? placement.system : `${placement.system} [nonce ${nonce}]`
    messages.push({ role: 'system', content: system })
  }
  const userTurn = placement.userTurn ? `${body} [nonce ${nonce}]` : body
  const historyBody = placement.historyBody ?? body
  for (let turn = 0; turn < turns; turn += 1) {
    messages.push({
      role: 'user',
      content: turn === turns - 1 ? userTurn : `${historyBody} [turn ${turn}]`,
    })
    if (turn < turns - 1) messages.push({ role: 'assistant', content: 'Understood.' })
  }
  return messages
}

/**
 * Resolve the nonce placement for the plan (D-PERF-1).
 * @param regime - the declared regime.
 * @param prefixShape - the declared prefix shape.
 * @param sharedPrefix - the stable prefix text, when the shape has one.
 * @param historyBody - the body the history turns carry.
 * @returns the placement.
 */
function placementFor(
  regime: CacheRegime,
  prefixShape: PrefixShape,
  sharedPrefix: string | undefined,
  historyBody: string | undefined,
): NoncePlacement {
  const hasPrefix = prefixShape === 'shared' && sharedPrefix !== undefined
  if (regime === 'cold') {
    // A nonce in the system message busts both layers at once.
    return hasPrefix
      ? { system: sharedPrefix, userTurn: false, historyBody }
      : { userTurn: true, historyBody }
  }
  // `warm` and `mixed` keep the stable prefix reusable and bust the body.
  return hasPrefix
    ? { system: sharedPrefix, userTurn: true, historyBody }
    : { userTurn: true, historyBody }
}

/** Build a single chat-style POST call with a (possibly multi-turn) message array. */
function chatCall(
  id: string,
  scenario: string,
  index: number,
  args: PlanArgs,
  rng: () => number,
  messages: Array<{ role: string; content: string }>,
): PlannedCall {
  const models = modelsOf(args)
  const model = models[Math.floor(rng() * models.length)] ?? DEFAULT_MODEL
  const stream = rng() < clampUnit(args.streamRatio, 0)
  return {
    id,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: chatHeaders(stream),
    body: {
      model,
      messages,
      max_tokens: clampInt(args.maxTokens, 128, 1),
      // Not a limitation any more: `stream_options.include_usage` is accepted
      // and ignored (F4). The perf corpus still omits it, because the gateway
      // requests usage from the provider itself and a synthetic client field
      // would only vary the request body between otherwise identical calls.
      ...(stream ? { stream: true } : {}),
    },
    stream,
    tags: tagBase(scenario, index, model, rng, args.cacheRegime ?? DEFAULT_CACHE_REGIME),
  }
}

/**
 * One request's immutable shape: the body, the nonce and the model.
 *
 * The three travel together because the L1 key covers the whole canonical
 * request: a repeat only collides when the body, the nonce **and** the model
 * are all the same. (`stream` is excluded from the key — see
 * `cache/src/canonical.ts:88-111`.)
 */
interface RequestTemplate {
  readonly body: string
  readonly nonce: string
  readonly model: string
}

function buildChat(
  seed: number,
  args: PlanArgs,
  pool: PromptPool,
  placement: NoncePlacement,
  scenario: ScenarioId = 'chat',
  count?: number,
  subSeed?: number,
): PlannedCall[] {
  const rng = makeRng(subSeed ?? seed)
  const total = count ?? clampInt(args.count, 20, 1)
  const prefixTokens = clampInt(args.prefixTokens, DEFAULT_PREFIX_TOKENS, 1)
  const cls = args.promptClass ?? 'short'
  const calls: PlannedCall[] = []
  for (let i = 0; i < total; i += 1) {
    const body = bodyFor(pool, i, cls, prefixTokens, rng)
    const messages = buildMessages(body, clampInt(args.turns, 1, 1), placement, makeNonce(rng))
    calls.push(chatCall(`${scenario}-${i}`, scenario, i, args, rng, messages))
  }
  return calls
}

/**
 * `duplicate`: requests that repeat byte-for-byte, so the L1 key collides.
 *
 * The template — body, nonce **and** model — is drawn once per pool entry and
 * reused by every call that shares it. Drawing the nonce per *call* would make
 * every request unique and the scenario would measure nothing: the L1 key
 * covers the whole canonical request, so a repeat collides only when all
 * three travel together.
 */
function buildDuplicate(
  seed: number,
  args: PlanArgs,
  pool: PromptPool,
  placement: NoncePlacement,
  scenario: ScenarioId = 'duplicate',
  count?: number,
  subSeed?: number,
): PlannedCall[] {
  const rng = makeRng(subSeed ?? seed)
  const total = count ?? clampInt(args.count, 20, 1)
  const duplicates = Math.min(total, clampInt(args.duplicates, Math.floor(total / 2), 0))
  const prefixTokens = clampInt(args.prefixTokens, DEFAULT_PREFIX_TOKENS, 1)
  // The `duplicate` scenario exists to exercise the **prefix** cache, so its
  // bodies are always the long class: a short prompt never reaches the
  // provider's minimum prefix size and can never be a cacheable prefix.
  const cls: PromptClass = 'long'
  const models = modelsOf(args)
  // A small shared pool makes repeats frequent and the cache oracle observable.
  const poolSize = Math.max(1, Math.min(duplicates, 4))
  const templates: RequestTemplate[] = Array.from({ length: poolSize }, (_, index) => ({
    body: bodyFor(pool, index, cls, prefixTokens, rng),
    nonce: makeNonce(rng),
    model: models[Math.floor(rng() * models.length)] ?? DEFAULT_MODEL,
  }))
  const calls: PlannedCall[] = []
  for (let i = 0; i < total; i += 1) {
    const template = i < duplicates
      ? templates[i % poolSize]!
      : (() => {
          const body = bodyFor(pool, poolSize + i, cls, prefixTokens, rng)
          return {
            body,
            nonce: makeNonce(rng),
            model: models[Math.floor(rng() * models.length)] ?? DEFAULT_MODEL,
          }
        })()
    const messages = buildMessages(
      template.body,
      clampInt(args.turns, 1, 1),
      placement,
      template.nonce,
    )
    const call = chatCall(`${scenario}-${i}`, scenario, i, args, rng, messages)
    // The model travels with the template so a repeated request is identical.
    calls.push({ ...call, body: { ...(call.body as Record<string, unknown>), model: template.model } })
  }
  return calls
}

interface McpTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, { type: string; description: string }>
      required: string[]
    }
  }
}

/** MCP-shaped tool definitions: ordinary OpenAI tools with `mcp__server__tool` names. */
function mcpTools(): McpTool[] {
  return [
    {
      type: 'function',
      function: {
        name: 'mcp__filesystem__read_file',
        description: 'Read the full contents of a local file.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Absolute file path.' } },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'mcp__filesystem__list_directory',
        description: 'List entries in a directory.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Absolute directory path.' } },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'mcp__search__web_search',
        description: 'Search the web for a query.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query.' },
            limit: { type: 'string', description: 'Maximum results.' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'mcp__github__get_file',
        description: 'Fetch a file from a GitHub repository.',
        parameters: {
          type: 'object',
          properties: {
            owner: { type: 'string', description: 'Repository owner.' },
            repo: { type: 'string', description: 'Repository name.' },
            path: { type: 'string', description: 'File path.' },
          },
          required: ['owner', 'repo', 'path'],
        },
      },
    },
  ]
}

interface ChatMessage {
  role: string
  content: string | null
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
}

function buildAgent(
  seed: number,
  args: PlanArgs,
  pool: PromptPool,
  scenario: ScenarioId = 'agent',
  _count?: number,
  subSeed?: number,
): PlannedCall[] {
  const rng = makeRng(subSeed ?? seed)
  const sessions = clampInt(args.sessions, 2, 1)
  const turns = clampInt(args.turns, 3, 1)
  const parallel = clampInt(args.parallelTools, 2, 1)
  const prefixTokens = clampInt(args.prefixTokens, DEFAULT_PREFIX_TOKENS, 1)
  const cls = args.promptClass ?? 'short'
  // `mixed` allocates an exact call budget to this sub-scenario; keep the
  // session/turn wire shapes but honour that budget.
  const budget = _count === undefined ? undefined : Math.max(0, Math.floor(_count))
  const tools = mcpTools()
  const models = modelsOf(args)
  const calls: PlannedCall[] = []
  let callIndex = 0

  for (let session = 0; session < sessions; session += 1) {
    if (budget !== undefined && callIndex >= budget) break
    const model = models[Math.floor(rng() * models.length)] ?? DEFAULT_MODEL
    const marker = args.marker !== undefined && args.marker.length > 0 ? ` ${args.marker}` : ''
    const body = bodyFor(pool, session, cls, prefixTokens, rng)
    const history: ChatMessage[] = [
      {
        role: 'user',
        content: `Research the performance report for session ${session} and summarize findings.${marker}`,
      },
    ]

    for (let turn = 0; turn < turns; turn += 1) {
      if (budget !== undefined && callIndex >= budget) break
      const stream = rng() < clampUnit(args.streamRatio, 0)
      const id = `${scenario}-${callIndex}`
      calls.push({
        id,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: chatHeaders(stream),
        body: {
          model,
          messages: history.map(message => ({ ...message })),
          tools,
          tool_choice: 'auto',
          max_tokens: clampInt(args.maxTokens, 256, 1),
          // Omitted deliberately: the gateway requests usage itself (F4 makes a
          // client-supplied `stream_options` a no-op, not a 400).
          ...(stream ? { stream: true } : {}),
        },
        stream,
        tags: {
          ...tagBase(scenario, callIndex, model, rng, args.cacheRegime ?? DEFAULT_CACHE_REGIME),
          session: `${scenario}-session-${session}`,
        },
      })
      callIndex += 1

      // Synthesize the assistant's tool calls and their results, then carry
      // them into the next turn so the wire sees a real tool_use/tool_result loop.
      const assistantCalls = Array.from({ length: parallel }, (_, j) => {
        const tool = tools[Math.floor(rng() * tools.length)]!
        return {
          id: `call_${session}_${turn}_${j}_${Math.floor(rng() * 1e9).toString(36)}`,
          type: 'function' as const,
          function: { name: tool.function.name, arguments: '{}' },
        }
      })
      history.push({ role: 'assistant', content: null, tool_calls: assistantCalls })
      for (const toolCall of assistantCalls) {
        history.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({ ok: true, session, turn, tool: toolCall.function.name }),
        })
      }
      history.push({ role: 'user', content: `Continue with turn ${turn + 1}.` })
    }
  }
  return calls
}

function buildSpend(
  seed: number,
  args: PlanArgs,
  pool: PromptPool,
  placement: NoncePlacement,
  scenario: ScenarioId = 'spend',
  count?: number,
  subSeed?: number,
): PlannedCall[] {
  const rng = makeRng(subSeed ?? seed)
  const total = count ?? clampInt(args.count, clampInt(args.maxCalls, 20, 1), 1)
  const prefixTokens = clampInt(args.prefixTokens, DEFAULT_PREFIX_TOKENS, 1)
  const cls = args.promptClass ?? 'short'
  const calls: PlannedCall[] = []
  for (let i = 0; i < total; i += 1) {
    // A slightly rising max_tokens makes token/dollar accumulation predictable
    // for the runner's stop conditions.
    const bounded = clampInt(args.maxTokens, 200, 1) + i
    const body = bodyFor(pool, i, cls, prefixTokens, rng)
    const messages = buildMessages(body, clampInt(args.turns, 1, 1), placement, makeNonce(rng))
    const call = chatCall(`${scenario}-${i}`, scenario, i, args, rng, messages)
    const body_ = call.body as Record<string, unknown>
    body_.max_tokens = bounded
    calls.push({ ...call, body: body_ })
  }
  return calls
}

/**
 * `budget`: ordered phases against limits the CLI provisions before the run.
 *
 * Each phase is named in `tags.kind` so the driver can hand it the key whose
 * budget tag carries that phase's limit. The calls themselves are ordinary
 * chat traffic; the interesting output is the warning and refusal signals.
 */
function buildBudget(seed: number, args: PlanArgs, pool: PromptPool, placement: NoncePlacement): PlannedCall[] {
  const tag = args.budgetTag ?? `perf-budget-${seed}`
  const perPhase = Math.max(1, Math.floor(clampInt(args.count, 20, 1) / 5))
  const prefixTokens = clampInt(args.prefixTokens, DEFAULT_PREFIX_TOKENS, 1)
  const cls = args.promptClass ?? 'short'
  const phases: ReadonlyArray<{ name: string; tokens: number }> = [
    { name: 'warmup', tokens: 8 },
    { name: 'warn', tokens: clampInt(args.maxTokens, 64, 1) },
    { name: 'hard', tokens: clampInt(args.maxTokens, 128, 1) },
    { name: 'rpm', tokens: 8 },
    { name: 'tpm', tokens: 32 },
  ]
  const calls: PlannedCall[] = []
  for (const phase of phases) {
    for (let i = 0; i < perPhase; i += 1) {
      const phaseRng = makeRng(seed ^ hashString(phase.name) ^ i)
      const body = bodyFor(pool, i, cls, prefixTokens, phaseRng)
      const messages = buildMessages(body, clampInt(args.turns, 1, 1), placement, makeNonce(phaseRng))
      const call = chatCall(`${phase.name}-${i}`, 'budget', i, args, phaseRng, messages)
      const body_ = call.body as Record<string, unknown>
      body_.max_tokens = phase.tokens
      calls.push({
        ...call,
        tags: { ...call.tags, kind: phase.name, tenant: tag },
      })
    }
  }
  return calls
}

type Weights = Record<'chat' | 'duplicate' | 'agent' | 'spend' | 'admin', number>

const DEFAULT_WEIGHTS: Weights = { chat: 0.4, duplicate: 0.2, agent: 0.2, spend: 0.1, admin: 0.1 }

function parseWeights(raw: string | undefined): Weights {
  const result: Weights = { ...DEFAULT_WEIGHTS }
  if (raw === undefined || raw.trim().length === 0) return result
  const seen = new Set<keyof Weights>()
  for (const part of raw.split(',')) {
    const [name, value] = part.split('=')
    const key = (name ?? '').trim() as keyof Weights
    if (!(key in result)) continue
    const parsed = Number.parseFloat((value ?? '').trim())
    if (!Number.isFinite(parsed) || parsed < 0) continue
    result[key] = parsed
    seen.add(key)
  }
  // If a caller provided any recognized weight, drop the unmentioned defaults
  // so the provided list alone defines the mix (as the flag's docs imply).
  if (seen.size > 0) {
    for (const key of Object.keys(result) as Array<keyof Weights>) {
      if (!seen.has(key)) result[key] = 0
    }
  }
  const sum = Object.values(result).reduce((total, weight) => total + weight, 0)
  if (sum <= 0) return { ...DEFAULT_WEIGHTS }
  for (const key of Object.keys(result) as Array<keyof Weights>) result[key] /= sum
  return result
}

/** Largest-remainder allocation so the counts sum exactly to `total`. */
function allocate(weights: Weights, total: number): Record<keyof Weights, number> {
  const keys = Object.keys(weights) as Array<keyof Weights>
  const exact = keys.map(key => ({ key, value: weights[key] * total }))
  const counts = Object.fromEntries(keys.map(key => [key, Math.floor(weights[key] * total)])) as Record<keyof Weights, number>
  let remainder = total - keys.reduce((sum, key) => sum + counts[key], 0)
  exact
    .sort((a, b) => (b.value - Math.floor(b.value)) - (a.value - Math.floor(a.value)) || a.key.localeCompare(b.key))
    .forEach(entry => {
      if (remainder > 0) {
        counts[entry.key] += 1
        remainder -= 1
      }
    })
  return counts
}

function buildMixed(
  seed: number,
  args: PlanArgs,
  pool: PromptPool,
  placement: NoncePlacement,
): PlannedCall[] {
  const total = clampInt(args.count, 20, 1)
  const weights = parseWeights(args.weights)
  const counts = allocate(weights, total)
  const seedFor = (name: string) => (seed ^ hashString(name)) >>> 0
  const builders: Array<{
    key: keyof Weights
    build: (subSeed: number, count: number) => PlannedCall[]
  }> = [
    { key: 'chat', build: (s, c) => buildChat(seed, args, pool, placement, 'chat', c, s) },
    { key: 'duplicate', build: (s, c) => buildDuplicate(seed, args, pool, placement, 'duplicate', c, s) },
    { key: 'agent', build: (s, c) => buildAgent(seed, args, pool, 'agent', c, s) },
    { key: 'spend', build: (s, c) => buildSpend(seed, args, pool, placement, 'spend', c, s) },
  ]

  const calls: PlannedCall[] = []
  for (const entry of builders) {
    const count = counts[entry.key]
    if (count === 0) continue
    calls.push(...entry.build(seedFor(entry.key), count))
  }
  for (let i = 0; i < counts.admin; i += 1) {
    const path = ADMIN_PATHS[i % ADMIN_PATHS.length]!
    calls.push({
      id: `admin-${i}`,
      method: 'GET',
      path,
      headers: { accept: 'application/json' },
      body: null,
      stream: false,
      tags: {
        scenario: 'admin',
        session: `admin-${i}`,
        kind: 'admin',
        tenant: 'tenant-0',
        cacheRegime: args.cacheRegime ?? DEFAULT_CACHE_REGIME,
      },
    })
  }

  // Deterministic renumbering; tags retain the originating sub-scenario.
  return calls.map((call, index) => ({ ...call, id: `mixed-${index}` }))
}

/**
 * Repeat a declared fraction of the data-plane calls verbatim (D-PERF-1).
 *
 * A repeat must be **byte-identical** to hit the L1 key, so the whole request
 * body is copied from an earlier call — not just the nonce. The gate in the
 * driver then checks the observed hit rate against the declared rate.
 *
 * `spend` is excluded: its rising `max_tokens` is the stop mechanism, and a
 * repeated call would stop accumulating tokens.
 * @param calls - the planned calls.
 * @param rate - the fraction to repeat, in [0, 1].
 * @param seed - the master seed.
 * @returns the calls, with the repeats in place.
 */
function applyRepeatMix(calls: PlannedCall[], rate: number, seed: number): PlannedCall[] {
  if (rate <= 0) return calls
  const rng = makeRng(seed ^ hashString('cache-repeat-mix'))
  const dataPlane = calls.map((call, index) => ({ call, index })).filter(entry => entry.call.method === 'POST')
  if (dataPlane.length < 2) return calls
  const wanted = Math.floor(dataPlane.length * Math.min(1, rate))
  if (wanted === 0) return calls
  const result = [...calls]
  // Repeat the *last* `wanted` data-plane calls from earlier ones, so the
  // repeated requests are spread over the run rather than clustered at its head.
  const sources = dataPlane.slice(0, dataPlane.length - wanted)
  for (let offset = 0; offset < wanted; offset += 1) {
    const target = dataPlane[dataPlane.length - wanted + offset]!
    const source = sources[Math.floor(rng() * sources.length)]!
    const sourceBody = source.call.body as Record<string, unknown>
    result[target.index] = {
      ...result[target.index]!,
      body: structuredClone(sourceBody),
      stream: source.call.stream,
      tags: { ...result[target.index]!.tags, repeated: 'true' },
    }
  }
  return result
}

/**
 * Count the requests that repeat an earlier one byte-for-byte (D-PERF-3).
 *
 * This is the L1 hit count a working cache would produce: the first request
 * of each distinct body misses, and every later copy of it hits. The count is
 * derived from the plan's own bodies, so the driver's gate compares the
 * observation against the plan rather than against a guess.
 * @param calls - the planned calls.
 * @returns the expected hit count.
 */
export function expectedCacheHits(calls: readonly PlannedCall[]): number {
  const seen = new Set<string>()
  let hits = 0
  for (const call of calls) {
    if (call.method !== 'POST') continue
    const body = call.body as { messages?: unknown; model?: unknown; max_tokens?: unknown }
    // The L1 key covers the canonical request: the messages, the model and the
    // hashed parameters. `stream` is deliberately excluded — it is not in the
    // key (`cache/src/canonical.ts:88-111`).
    const key = JSON.stringify({
      model: body.model,
      messages: body.messages,
      max_tokens: body.max_tokens,
    })
    if (seen.has(key)) hits += 1
    else seen.add(key)
  }
  return hits
}

/**
 * Count the distinct stable prefixes the plan should produce (D-PERF-3).
 *
 * The stable prefix is the system message plus every message before the last
 * user turn (`cache/src/prefix.ts:83-93`), so it is computed here the same
 * way. `undefined` means the plan makes no claim: with no system message and
 * one user turn there is no stable prefix at all, so the L0 layer is inert
 * and there is nothing to assert.
 * @param calls - the planned calls.
 * @param prefixShape - the declared prefix shape.
 * @returns the expected distinct-prefix count, or undefined when unclaimed.
 */
export function expectedDistinctPrefixes(
  calls: readonly PlannedCall[],
  prefixShape: PrefixShape,
): number | undefined {
  if (prefixShape !== 'shared') return undefined
  const prefixes = new Set<string>()
  for (const call of calls) {
    if (call.method !== 'POST') continue
    const body = call.body as { messages?: Array<{ role?: string; content?: unknown }> }
    const messages = body.messages ?? []
    const lastUser = messages.map(message => message.role).lastIndexOf('user')
    const stable = messages
      .filter((_, index) => index < lastUser || (index === 0 && messages[0]?.role === 'system'))
      .map(message => JSON.stringify([message.role, message.content]))
      .join(' ')
    prefixes.add(stable)
  }
  return prefixes.size
}

/** Build a deterministic traffic plan. */
export function buildPlan(scenario: ScenarioId, args: PlanArgs = {}): TrafficPlan {
  const seed = clampInt(args.seed, 1, 0)
  const cacheRegime = args.cacheRegime ?? DEFAULT_CACHE_REGIME
  const prefixShape = args.prefixShape ?? DEFAULT_PREFIX_SHAPE
  const prefixTokens = clampInt(args.prefixTokens, DEFAULT_PREFIX_TOKENS, 1)
  const pool = buildPromptPool(args, seed)
  const sharedPrefix = prefixShape === 'shared'
    ? buildSharedPrefix(pool, prefixTokens, makeRng(seed ^ hashString('shared-prefix')))
    : undefined
  // The history turns carry one shared body, so the stable prefix does not
  // change identity from call to call.
  const historyBody = pool.bodies.length > 0 ? pool.bodies[0]! : undefined
  const placement = placementFor(cacheRegime, prefixShape, sharedPrefix, historyBody)
  let calls: PlannedCall[]
  switch (scenario) {
    case 'chat':
      calls = buildChat(seed, args, pool, placement)
      break
    case 'duplicate':
      calls = buildDuplicate(seed, args, pool, placement)
      break
    case 'agent':
      calls = buildAgent(seed, args, pool)
      break
    case 'spend':
      calls = buildSpend(seed, args, pool, placement)
      break
    case 'budget':
      calls = buildBudget(seed, args, pool, placement)
      break
    case 'mixed':
      calls = buildMixed(seed, args, pool, placement)
      break
  }
  if (cacheRegime === 'mixed' && scenario !== 'spend') {
    calls = applyRepeatMix(calls, clampUnit(args.cacheRepeatRate, 0.1), seed)
  }
  const plan: TrafficPlan = {
    scenario,
    seed,
    calls,
    cacheRegime,
    prefixShape,
    corpus: pool.entries,
    expectedCacheHits: expectedCacheHits(calls),
    ...(expectedDistinctPrefixes(calls, prefixShape) === undefined
      ? {}
      : { expectedDistinctPrefixes: expectedDistinctPrefixes(calls, prefixShape) }),
  }
  if (scenario === 'spend') {
    plan.stop = {
      ...(args.targetTokens !== undefined ? { targetTokens: args.targetTokens } : {}),
      ...(args.targetUsd !== undefined ? { targetUsd: args.targetUsd } : {}),
      maxCalls: clampInt(args.maxCalls, clampInt(args.count, 20, 1), 1),
    }
  }
  return plan
}

/** JSON Schema for the CLI's single-document machine output envelope. */
export function jsonSchema(): object {
  const percentiles = {
    type: 'object',
    additionalProperties: false,
    required: ['p50', 'p90', 'p99', 'max'],
    properties: {
      p50: { type: 'number' },
      p90: { type: 'number' },
      p99: { type: 'number' },
      max: { type: 'number' },
    },
  }
  const callOutcome = {
    type: 'object',
    required: ['id', 'scenario', 'session', 'method', 'path', 'status', 'ok', 'latencyMs', 'wireValid'],
    properties: {
      id: { type: 'string' },
      scenario: { type: 'string' },
      session: { type: 'string' },
      method: { type: 'string' },
      path: { type: 'string' },
      status: { type: 'integer' },
      ok: { type: 'boolean' },
      latencyMs: { type: 'number' },
      ttftMs: { type: 'number' },
      itlMs: { type: 'number' },
      promptTokens: { type: 'number' },
      completionTokens: { type: 'number' },
      totalTokens: { type: 'number' },
      finishReason: { type: 'string' },
      wireValid: { type: 'boolean' },
      error: { type: 'string' },
      planned: { type: 'boolean' },
      stream: { type: 'boolean' },
      tags: { type: 'object' },
      budgetWarnings: { type: 'array', items: { type: 'object' } },
      budgetRefusal: { type: 'object' },
      cacheState: { type: 'string' },
      cachePrefix: { type: 'string' },
    },
  }
  const phaseStat = {
    type: 'object',
    required: ['phase', 'count', 'meanMs', 'p50', 'p90', 'p99'],
    properties: {
      phase: { type: 'string' },
      count: { type: 'integer' },
      meanMs: { type: 'number' },
      p50: { type: 'number' },
      p90: { type: 'number' },
      p99: { type: 'number' },
    },
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'aifudogs perf-traffic envelope',
    type: 'object',
    required: ['schemaVersion', 'ok', 'data', 'meta'],
    properties: {
      schemaVersion: { const: 1, type: 'integer' },
      ok: { type: 'boolean' },
      data: {
        type: 'object',
        required: ['scenario', 'summary'],
        properties: {
          scenario: { type: 'string' },
          summary: {
            type: 'object',
            required: ['calls', 'completed', 'failed', 'validationFailures', 'cleanRate', 'totalTokens', 'latency'],
            properties: {
              calls: { type: 'integer' },
              completed: { type: 'integer' },
              failed: { type: 'integer' },
              validationFailures: { type: 'integer' },
              cleanRate: { type: 'number' },
              totalTokens: { type: 'integer' },
              promptTokens: { type: 'integer' },
              completionTokens: { type: 'integer' },
              estimatedUsd: { type: 'number' },
              throughputPerSec: { type: 'number' },
              budgetWarnings: { type: 'integer' },
              budgetRefusals: { type: 'integer' },
              budget402: { type: 'integer' },
              budget429: { type: 'integer' },
              stopReason: { type: 'string' },
              cacheHits: { type: 'integer' },
              cacheMisses: { type: 'integer' },
              cacheBypasses: { type: 'integer' },
              cacheOff: { type: 'integer' },
              distinctPrefixes: { type: 'integer' },
              providerCachedTokens: { type: ['integer', 'null'] },
              latency: percentiles,
              ttft: { ...percentiles, required: ['count', 'p50', 'p90', 'p99', 'max'] },
              itl: { ...percentiles, required: ['count', 'p50', 'p90', 'p99', 'max'] },
            },
          },
          perCall: { type: 'array', items: callOutcome },
          phases: { type: 'array', items: phaseStat },
          fallback: {
            type: 'object',
            required: ['from', 'to', 'reason'],
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              reason: { type: 'string' },
            },
          },
        },
      },
      meta: {
        type: 'object',
        required: ['seed', 'durationMs', 'upstreamKind', 'upstreamVersion'],
        properties: {
          seed: { type: 'integer' },
          durationMs: { type: 'integer' },
          upstreamKind: { type: 'string', enum: ['llmsim', 'inline', 'none'] },
          upstreamVersion: { type: 'string' },
          cacheRegime: { type: 'string', enum: ['cold', 'warm', 'mixed'] },
          prefixShape: { type: 'string', enum: ['none', 'shared'] },
          cacheRepeatRate: { type: 'number' },
          corpusSize: { type: 'integer' },
          corpusPath: { type: 'string' },
        },
      },
      error: {
        type: 'object',
        required: ['code', 'message', 'retryable'],
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          retryable: { type: 'boolean' },
        },
      },
      next: { type: 'array', items: { type: 'string' } },
    },
  }
}
