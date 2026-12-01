// SPDX-License-Identifier: Apache-2.0
/**
 * The `cache.response` plugin — the L1 lookup and the write decision (D-C5, D-C7).
 *
 * It runs in the `route` phase after `route.registry` (priority 10), because
 * the key names the **served target**: two targets behind one logical model may
 * return different answers, so keying on the caller's alias would serve one
 * target's answer under the other's name. The prefix identity still runs at
 * `cacheLookup`, before the route; only the hit check moved.
 *
 * The plugin owns no cache state (A4): the store is injected by the composition
 * root, and the response it finds travels in a typed fact to the HTTP handler,
 * which decides whether to call the dispatch thunk at all.
 *
 * Fail-open throughout: a store timeout is a miss, and a failed write never
 * changes the response. When the composition root supplies `defer`, the write
 * is enqueued instead of awaited — a Redis round trip is never on the client's
 * critical path.
 */

import { cacheKey, canonicalRequestHash, DEFAULT_L1_POLICY, isCacheable } from '@aifudogs/gateway-cache'
import type { CacheEntry, CacheStore, L1Policy } from '@aifudogs/gateway-cache'
import { cacheDecision, definePlugin, guardrailFacts, responseChunks, setCacheDecision } from '@aifudogs/gateway-plugin'
import type { CacheDecisionFacts, CachedResponse, GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'

/** Enqueue a write in the background instead of awaiting it in `complete`. */
export type CacheWriteDefer = (label: string, task: () => Promise<void>, bytes?: number) => void

/** The options the response-cache plugin takes. */
export interface CacheResponseOptions {
  /** The plugin name; defaults to `cache.response`. */
  readonly name?: string
  /** The store; absent means L1 is not wired. */
  readonly store?: CacheStore
  /** The L1 policy. */
  readonly l1?: L1Policy
  /**
   * How long a lookup may take before it is treated as a miss.
   *
   * The request path must never block on the cache; `fail-open` covers a
   * rejection, not a slow socket. Defaults to 100 ms.
   */
  readonly lookupTimeoutMs?: number
  /**
   * How long a store write may hang before it is reported as failed. Mirrors
   * {@link lookupTimeoutMs}: fail-open covers a rejection, not a wedged socket.
   * Absent means the store's own behaviour, as it is for library callers.
   */
  readonly writeTimeoutMs?: number
  /**
   * Hand a completed write to a bounded background queue instead of awaiting
   * it. Injected by the composition root; the plugin owns no queue state (A4).
   * `bytes` is the encoded entry size so the queue can bound memory, not just
   * rows. Absent means the write is awaited, as it is for library callers.
   */
  readonly defer?: CacheWriteDefer
  /**
   * The L1 invalidation id, read **per key**. The composition root derives
   * it from `keySaltVersion` and `registry.generation`; a callback, not a
   * captured string, because a signed bundle install bumps the generation at
   * runtime. Callers that do not wire the root keep the salt-version id.
   */
  readonly invalidationIdOf?: () => string
}

/**
 * Why a request must not be cached, or `undefined` when it may be.
 *
 * Thin wrapper over the one predicate in `cache/src/policy.ts`: the lookup
 * view of the same rule table the write path uses. Kept for existing consumers
 * of this module's public surface.
 * @param request - the canonical request.
 * @param guardrailBlocked - whether a guardrail terminated the response.
 * @returns the reason, or `undefined`.
 */
export function uncacheableReason(request: GatewayRequest, guardrailBlocked = false): string | undefined {
  return isCacheable(request, { guardrailBlocked }, 'lookup')
}

/**
 * Parameter names that must never enter a cache key.
 *
 * They carry per-call identity or wall-clock time, not answer semantics. A
 * client that sent one would otherwise turn two identical prompts into two
 * different keys and destroy the hit rate.
 */
const VOLATILE_PARAMETER_KEYS = new Set(['requestId', 'request_id', 'timestamp', 'traceId', 'trace_id'])

/**
 * Project a request onto exactly the fields a cache key may bind to.
 *
 * `canonicalRequestHash` already ignores request id, stream, principal, route
 * and plugin metadata; this projection makes that contract explicit at the
 * lookup call site and additionally strips volatile parameter spellings. The
 * served target, tenant namespace and invalidation id stay in `cacheKey()` —
 * this function only fixes the **request** half of the key, so two identical
 * prompts under one credential and one target produce one hash.
 * @param request - the canonical inbound request.
 * @returns a stable, minimal request for hashing.
 */
export function stableCacheRequest(request: GatewayRequest): GatewayRequest {
  const parameters = request.parameters
  const stableParameters = parameters === undefined
    ? undefined
    : Object.fromEntries(
      Object.entries(parameters).filter(([key]) => !VOLATILE_PARAMETER_KEYS.has(key)),
    )
  const stable: GatewayRequest = {
    requestId: '',
    action: request.action ?? 'chat:complete',
    model: request.model,
    messages: request.messages,
    stream: false,
    metadata: new Map(),
  }
  if (stableParameters !== undefined) stable.parameters = stableParameters as NonNullable<GatewayRequest['parameters']>
  return stable
}

/** Map a stored entry to the fact the HTTP handler reads. */
export function toCachedResponse(entry: CacheEntry): CachedResponse {
  return {
    chunks: entry.chunks,
    model: entry.model,
    provider: entry.provider,
    servedModel: entry.servedModel,
    ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
    ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
    storedAt: entry.storedAt,
    expiresAt: entry.expiresAt,
  }
}

/**
 * Read the store, treating a slow answer as a miss.
 * @param store - the store.
 * @param key - the entry key.
 * @param timeoutMs - the deadline.
 * @returns the entry, or `undefined` on a miss or a timeout.
 */
async function lookupWithTimeout(
  store: CacheStore,
  key: string,
  timeoutMs: number,
): Promise<CacheEntry | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      store.get(key),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(1, timeoutMs))
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Write one entry, treating a wedged socket as a failure.
 * @param store - the store.
 * @param entry - the entry to cache.
 * @param timeoutMs - the deadline, or `undefined` for the store's own behaviour.
 * @returns when the store accepted the entry, or rejects on timeout.
 */
async function writeWithTimeout(store: CacheStore, entry: CacheEntry, timeoutMs?: number): Promise<void> {
  if (timeoutMs === undefined) {
    await store.set(entry)
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      store.set(entry),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('the L1 store write timed out')), Math.max(1, timeoutMs))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Look the request up in the L1 store and record the decision.
 * @param options - the store and the policy.
 * @returns the plugin.
 */
export function cacheResponsePlugin(options: CacheResponseOptions = {}): GatewayPlugin {
  return definePlugin({
    name: options.name ?? 'cache.response',
    // The hit check runs at `route` (after the target is resolved, D-C7) and
    // the write runs at `complete` (after the response is relayed, D-C5). The
    // declaration must name both: a contribution outside it is refused, which
    // is how this omission was found.
    phases: ['route', 'complete'],
    priority: 10,
    onError: 'fail-open',
    apply(_ctx, hooks) {
      hooks.on('route', async (scope, request) => {
        const l1 = options.l1 ?? {}
        if (options.store === undefined || l1.enabled !== true) return
        const namespace = scope.cacheNamespace
        const route = request.route
        if (route === undefined) {
          setCacheDecision(scope, { key: '', mode: 'bypass', namespace, reason: 'no route resolved' })
          return
        }
        const reason = isCacheable(request, {}, 'lookup')
        if (reason !== undefined) {
          setCacheDecision(scope, { key: '', mode: 'bypass', namespace, reason })
          return
        }
        const saltVersion = l1.keySaltVersion ?? DEFAULT_L1_POLICY.keySaltVersion
        const key = cacheKey({
          saltVersion,
          invalidationId: options.invalidationIdOf?.() ?? String(saltVersion),
          namespace,
          provider: route.provider ?? 'aifudogs',
          servedModel: route.model,
          ...(route.targetId !== undefined ? { targetId: route.targetId } : {}),
          requestHash: canonicalRequestHash(stableCacheRequest(request)),
        })
        let entry: CacheEntry | undefined
        try {
          entry = await lookupWithTimeout(options.store!, key, options.lookupTimeoutMs ?? 100)
        } catch (error) {
          // A store fault still *looked* the key up. Record the miss before the
          // plugin's fail-open policy contains the throw, so the handler can
          // count the lookup instead of silently losing the observation.
          setCacheDecision(scope, { key, mode: 'miss', namespace, reason: 'the L1 store failed' })
          throw error
        }
        const decision: CacheDecisionFacts = entry === undefined
          ? { key, mode: 'miss', namespace }
          : { key, mode: 'hit', namespace, entry: toCachedResponse(entry) }
        setCacheDecision(scope, decision)
      })

      // The write half (D-C5, D-C6). It runs at `complete`, after the response
      // has been relayed. With `defer` wired, not even a slow store delays the
      // span that closes the phase: the write is handed to a bounded queue and
      // any failure or eviction is reported there. Without it, a store failure
      // is contained by this plugin's `fail-open` policy.
      hooks.on('complete', async (scope, request) => {
        const l1 = options.l1 ?? {}
        if (options.store === undefined || l1.enabled !== true) return
        const decision = cacheDecision(scope)
        const collected = responseChunks(scope)
        if (decision === undefined || decision.mode !== 'miss' || collected === undefined) return
        const guardrail = guardrailFacts(scope)
        const entry = cacheEntryFor(request, scope, decision.key, collected.chunks, {
          l1,
          bytes: collected.bytes,
          streamed: collected.streamed,
          overflow: collected.overflow,
          guardrailBlocked: guardrail?.action === 'block',
        })
        if (entry === undefined) return
        const write = (): Promise<void> => writeWithTimeout(options.store!, entry, options.writeTimeoutMs)
        if (options.defer !== undefined) {
          // Fire-and-forget by contract: the composition root's queue owns the
          // retry, the bound and the error report. Drop-oldest there means a
          // stale pending write loses to a newer response, never the reverse.
          options.defer('cache.write', write, entry.bytes)
          return
        }
        await write()
      })
    },
  })
}

/** The inputs the store's write path and the flight's publish path share. */
export interface ResponseCacheabilityOptions {
  /** The L1 policy. */
  readonly l1?: L1Policy | undefined
  /** The measured response size. */
  readonly bytes?: number | undefined
  /** Whether the client asked for a stream. */
  readonly streamed?: boolean | undefined
  /** Whether a guardrail terminated the response. */
  readonly guardrailBlocked?: boolean | undefined
  /** Whether the collector stopped at its size bound. */
  readonly overflow?: boolean | undefined
}

/**
 * Why a completed response must not be cached, or `undefined` when it may be.
 *
 * Thin wrapper over the one predicate in `cache/src/policy.ts`: the write
 * view of the same rule table the lookup bypass reads. The flight publishes
 * exactly what the store accepts — the entry builder (`cacheEntryFor`)
 * and the check (`publishableResponse`) both go through this wrapper.
 * @param request - the canonical request.
 * @param chunks - the collected response.
 * @param options - the policy, measured size and stream verdict.
 * @returns the reason, or `undefined`.
 */
export function responseCacheabilityReason(
  request: GatewayRequest,
  chunks: readonly StreamChunk[],
  options: ResponseCacheabilityOptions = {},
): string | undefined {
  return isCacheable(request, {
    l1: options.l1,
    bytes: options.bytes,
    streamed: options.streamed,
    guardrailBlocked: options.guardrailBlocked,
    overflow: options.overflow,
    chunks,
  }, 'write')
}

/**
 * Whether a completed response may be published to single-flight followers.
 *
 * The flight publishes precisely what the store's write path accepts; callers
 * must not replay a response the store itself would refuse.
 * @param request - the canonical request.
 * @param chunks - the collected response.
 * @param options - the policy, measured size and stream verdict.
 * @returns whether the response is publishable.
 */
export function publishableResponse(
  request: GatewayRequest,
  chunks: readonly StreamChunk[],
  options: ResponseCacheabilityOptions = {},
): boolean {
  return responseCacheabilityReason(request, chunks, options) === undefined
}

/**
 * Build the entry a completed response is stored under.
 * @param request - the canonical request.
 * @param scope - its scope.
 * @param key - the key the lookup produced.
 * @param chunks - the canonical response.
 * @param options - the policy, clock, measured size and whether the client streamed.
 * @returns the entry, or `undefined` when the response must not be stored.
 */
export function cacheEntryFor(
  request: GatewayRequest,
  scope: RequestScope,
  key: string,
  chunks: readonly StreamChunk[],
  options: ResponseCacheabilityOptions & { readonly now?: () => number } = {},
): CacheEntry | undefined {
  const l1 = options.l1 ?? {}
  if (isCacheable(request, {
    l1,
    bytes: options.bytes,
    streamed: options.streamed,
    guardrailBlocked: options.guardrailBlocked,
    overflow: options.overflow,
    chunks,
    key,
  }, 'write') !== undefined) return undefined
  const route = request.route!
  const now = (options.now ?? Date.now)()
  const ttlSeconds = Math.max(1, l1.ttlSeconds ?? DEFAULT_L1_POLICY.ttlSeconds)
  const bytes = options.bytes ?? 0
  return {
    key,
    namespace: scope.cacheNamespace,
    storedAt: now,
    expiresAt: now + ttlSeconds * 1_000,
    bytes,
    model: request.model,
    provider: route.provider ?? 'aifudogs',
    servedModel: route.model,
    ...(route.targetId !== undefined ? { targetId: route.targetId } : {}),
    chunks,
    ...(request.usage !== undefined ? { usage: request.usage } : {}),
  }
}
