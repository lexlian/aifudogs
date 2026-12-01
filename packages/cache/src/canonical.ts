// SPDX-License-Identifier: Apache-2.0
/**
 * Canonical request identity (D-C3, D-C7).
 *
 * A cache key is only as good as its canonicalization. Without it a
 * whitespace difference, a reordered parameter, or the request id destroys the
 * hit rate — and, worse, a key that ignores a semantic field serves one
 * caller's answer to another. This module is the single definition of "the
 * same request", shared by the L1 store and by any future L3 affinity index.
 *
 * Two hashes exist, and they answer different questions:
 *
 * - {@link canonicalRequestHash} — "is this the same request?" The whole
 *   request, streaming flag excluded, so a streamed and a non-streamed call
 *   share one entry.
 * - {@link cacheKey} — "which stored entry answers it?" The request hash bound
 *   to its tenant namespace and the target that served it (D-C7).
 *
 * `user` is deliberately excluded from both: it is an abuse identifier the
 * provider uses for detection, not a field that changes the answer, and
 * letting it split the cache would turn a per-user signal into a per-user
 * bucket.
 */

import { createHash } from 'node:crypto'
import type { GatewayRequest } from '@aifudogs/gateway-core'

/** The fields a request hash covers, and the ones it refuses to look at. */
const PARAMETER_EXCLUSIONS = new Set(['user'])

/**
 * Recursively sort object keys so two structurally identical values serialize
 * identically. Arrays keep their order: a message list is ordered meaning, and
 * a tool list's order changes the prompt.
 * @param value - the value to canonicalize.
 * @returns the same value with object keys sorted and `undefined` dropped.
 */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => stableValue(item))
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const item = source[key]
      if (item !== undefined) sorted[key] = stableValue(item)
    }
    return sorted
  }
  return value
}

/** SHA-256 of a string, hex encoded. */
function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * A deterministically ordered copy of a value.
 *
 * Exported because a prefix hash covers the tool schema, and two spellings of
 * the same schema must hash the same.
 * @param value - the value to canonicalize.
 * @returns the canonical copy.
 */
export function canonicalValue(value: unknown): unknown {
  return stableValue(value)
}

/**
 * The canonical JSON text of a value, for hashing.
 * @param value - the value to canonicalize.
 * @returns the deterministic JSON string.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(stableValue(value))
}

/**
 * The canonical text of a request.
 *
 * Excluded on purpose: the gateway's request id (it changes per call), the
 * streaming flag (one stored entry serves both), the principal (it is the
 * namespace, not the request), the resolved route (it is the key's target
 * field), and every `metadata` entry (plugin scratch space).
 * @param request - the canonical request.
 * @returns a deterministic string for hashing and for tests to diff.
 */
export function canonicalRequestText(request: GatewayRequest): string {
  const parameters = request.parameters
  const canonicalParameters: Record<string, unknown> = {}
  if (parameters !== undefined) {
    for (const key of Object.keys(parameters).sort()) {
      if (PARAMETER_EXCLUSIONS.has(key)) continue
      const value = (parameters as Record<string, unknown>)[key]
      if (value !== undefined) canonicalParameters[key] = stableValue(value)
    }
  }
  const body = {
    action: request.action ?? 'chat:complete',
    model: request.model,
    messages: request.messages.map(message => stableValue({
      role: message.role,
      content: message.content,
      ...(message.parts !== undefined ? { parts: message.parts } : {}),
      ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    })),
    parameters: canonicalParameters,
  }
  return JSON.stringify(body)
}

/**
 * The hash of the whole request, independent of the target that serves it.
 * @param request - the canonical request.
 * @returns the SHA-256 hex digest.
 */
export function canonicalRequestHash(request: GatewayRequest): string {
  return sha256(canonicalRequestText(request))
}

/** What a cache key is bound to (D-C7). */
export interface CacheKeyInput {
  /** Bumped when the canonicalization rules change. */
  readonly saltVersion: number
  /**
   * The composition root's invalidation id (salt version + registry generation).
   * One version input for the key, read per request so a bundle install
   * that bumps `registry.generation` revokes old entries without a config edit.
   */
  readonly invalidationId: string
  /** The tenant namespace, from `scope.cacheNamespace`. */
  readonly namespace: string
  /** The provider family that will serve the request. */
  readonly provider: string
  /** The model the target will actually call. */
  readonly servedModel: string
  /** The deployment target id, when the registry names one. */
  readonly targetId?: string
  /** The hash of the canonical request. */
  readonly requestHash: string
}

/**
 * The storage key for one request.
 *
 * The namespace is inside the hash rather than beside it: tenant isolation is
 * structural, so that a key generated under one tenant cannot be read under
 * another even by a code path that forgot to check.
 * @param input - the key's fields.
 * @returns the SHA-256 hex digest used as the store key.
 */
export function cacheKey(input: CacheKeyInput): string {
  if (!Number.isInteger(input.saltVersion) || input.saltVersion < 0) {
    throw new Error('a cache key salt version must be a non-negative integer')
  }
  if (typeof input.invalidationId !== 'string' || input.invalidationId.length === 0) {
    throw new Error('a cache key needs an invalidation id')
  }
  if (input.namespace.length === 0) throw new Error('a cache key needs a namespace')
  const parts = [
    String(input.saltVersion),
    input.invalidationId,
    input.namespace,
    input.provider,
    input.servedModel,
    input.targetId ?? '',
    input.requestHash,
  ]
  return sha256(parts.join('\u0000'))
}

/**
 * The hash of a request's prefix, bound to its tenant namespace (D-C3).
 * @param namespace - the tenant namespace.
 * @param stableText - the canonical stable prefix.
 * @returns the SHA-256 hex digest.
 */
export function prefixHashFor(namespace: string, stableText: string): string {
  if (namespace.length === 0) throw new Error('a prefix hash needs a namespace')
  return sha256(`${namespace}\u0000${stableText}`)
}
