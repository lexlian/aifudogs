// SPDX-License-Identifier: Apache-2.0
/**
 * The data-plane operation vocabulary and its one grant grammar.
 *
 * An **operation** is the closed verb set a key may invoke. It is a separate
 * type from the console's `Action` catalogue: the console answers "may this
 * person administer the gateway?", the data plane answers "may this key
 * perform this model operation?". They share spellings where they overlap, but
 * neither is derived from the other.
 *
 * The vocabulary is deliberately closed. A name that is not in
 * {@link OPERATIONS} is a configuration error, not a permission decision: an
 * unknown operation on a key is refused when the key is issued, and an unknown
 * operation in this module is a compile error.
 *
 * Both `identity` and `policy` already depend on `core`, so the grammar lives
 * here once. `policy` re-exports it for its existing consumers; a new package
 * should import it from `core` directly. The module has no runtime dependencies
 * (it builds a `GatewayError` from the sibling error module).
 *
 * ## Key-scoped and pair-scoped operations
 *
 * Most operations name a model, so the key's `(provider, model)` entitlement is
 * part of the check. Three families do not:
 *
 * | Family | Scope | Why |
 * |---|---|---|
 * | `files:*`, `batches:*` | key | they name no model; the key's grant is the whole check |
 * | `models:list` | key | discovery names no model |
 * | `fine_tuning:*` | pair | the request names a model, so its pair must be held too |
 *
 * ## `All`
 *
 * `All` is a literal grant, never a wildcard string. It means "every operation
 * a model can perform at request time, plus discovery": the
 * pair-scoped, non-gateway operations and `models:list`. Discovery rides along
 * because an OpenAI-compatible client asks `/v1/models` before it asks for a
 * completion, and the answer is only ever the key's own entitlement — a 403
 * there breaks a client that is otherwise entitled to chat.
 *
 * `All` never implies a gateway-owned `files:*`, `batches:*` or `fine_tuning:*`
 * verb. The expansion is evaluated at request time, so an operation the
 * vocabulary gains later is auto-granted to every `All` key without a key edit.
 */

import { GatewayError } from './errors.ts'

/**
 * One data-plane operation.
 *
 * The union is the contract's operation list verbatim; `isOperation` is the runtime
 * counterpart and the two must be changed together.
 */
export type Operation =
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
 * A key's operation grant: named operations, optionally with the literal `All`.
 *
 * `All` covers every model-supported operation at request time **and**
 * `models:list`, so it is refused next to an operation it already implies
 * (`['All', 'chat:complete']` and `['All', 'models:list']` each have two
 * readings) but **allowed** next to one it does not: the gateway-owned
 * families (`files:*`, `batches:*`, `fine_tuning:*`), which are always
 * explicit.
 */
export type OperationGrant = readonly (Operation | 'All')[]

/**
 * Every operation, in the contract's family order.
 *
 * The array is `readonly` at the type level but **not frozen at runtime**:
 * `expandAll()` reads it per request, and the property that "a new operation
 * is auto-granted to an `All` key" is tested by extending it. Callers must treat
 * it as immutable.
 */
export const OPERATIONS: readonly Operation[] = [
  'chat:complete',
  'messages:complete',
  'responses:create',
  'embeddings:create',
  'rerank:create',
  'images:generate',
  'images:edit',
  'audio:speech',
  'audio:transcribe',
  'audio:translate',
  'video:generate',
  'moderations:create',
  'realtime:connect',
  'files:write',
  'files:read',
  'files:delete',
  'batches:create',
  'batches:read',
  'batches:cancel',
  'fine_tuning:create',
  'fine_tuning:read',
  'fine_tuning:cancel',
  'tokenize:count',
  'models:list',
]

/**
 * The gateway-owned operations: they name storage or a background job, not a
 * model. `All` never implies one; each must be granted by name.
 *
 * It is declared before {@link MODEL_OPERATIONS} because that constant is
 * derived from it; a const initialiser that reads a later const throws in the
 * temporal dead zone.
 */
export const GATEWAY_OPERATIONS: readonly Operation[] = Object.freeze([
  'files:write',
  'files:read',
  'files:delete',
  'batches:create',
  'batches:read',
  'batches:cancel',
  'fine_tuning:create',
  'fine_tuning:read',
  'fine_tuning:cancel',
])

/** Whether an operation is gateway-owned rather than model-supported. */
function isGatewayOperation(operation: Operation): boolean {
  return (GATEWAY_OPERATIONS as readonly string[]).includes(operation)
}

/**
 * The operations a model can perform.
 *
 * A model operation is filtered by the model's capability as well as the key's
 * grant. `All` expands to this list minus `models:list`, because discovery is
 * not something a model does.
 */
export const MODEL_OPERATIONS: readonly Operation[] = Object.freeze(
  OPERATIONS.filter(operation => !isGatewayOperation(operation)),
)

const OPERATION_SET: ReadonlySet<string> = new Set(OPERATIONS)

/**
 * Whether a string names an operation.
 *
 * The comparison is exact: operation names are stored lower-case,
 * and {@link normaliseOperations} folds a caller's input before this test.
 * @param name - the candidate name.
 * @returns whether the name is in the vocabulary.
 */
export function isOperation(name: string): name is Operation {
  return OPERATION_SET.has(name)
}

/**
 * Fold supplied operation names into the canonical grant order.
 *
 * This is the neutral fold behind every operation axis: trim, lower-case, drop
 * empties, keep the first occurrence of each name, and move the literal `All`
 * to the front. It deliberately does **not** check the vocabulary or the
 * `All`-exclusivity rule — those are the strict {@link normaliseOperations}
 * step. Two callers need the fold without the refusal:
 *
 * - the federated evaluator's union is additive across rules, so a rule naming
 *   `All` and another naming an operation it implies are kept side by side —
 *   the same grant under {@link grantsOperation}, not an authoring error;
 * - the control plane layers its own diagnostics and injected vocabulary
 *   guard on top, and must keep their wording and order.
 *
 * Keeping the fold here means a new spelling rule is edited once, not three
 * times.
 * @param names - the supplied names.
 * @returns the folded grant; an empty list, or `All` followed by the named
 * operations in first-seen order.
 */
export function foldOperationGrant(names: readonly string[]): OperationGrant {
  const folded: string[] = []
  for (const raw of names) {
    const name = raw.trim().toLowerCase()
    if (name.length > 0) folded.push(name)
  }
  if (folded.length === 0) return []
  const seen = new Set<string>()
  let all = false
  for (const name of folded) {
    if (name === 'all') {
      all = true
      continue
    }
    seen.add(name)
  }
  return all ? ['All', ...seen] as OperationGrant : [...seen] as OperationGrant
}

/**
 * Normalise a key's operation list to its stored form.
 *
 * Every named operation is trimmed and lower-cased, empty strings are dropped
 * and duplicates keep their first position. `All` is the one literal: it is
 * accepted next to an operation it does not imply (discovery, the
 * gateway-owned families), but refused next to one it does, because that has
 * two readings.
 * @param names - the supplied operation names.
 * @returns the folded grant: an empty list, or `All` followed by the named
 * operations in first-seen order.
 * @throws {GatewayError} `invalid_request` when a name is not in the
 * vocabulary, or when `All` is named next to an operation it already implies.
 */
export function normaliseOperations(names: readonly string[]): OperationGrant {
  const folded = foldOperationGrant(names)
  if (folded.length === 0) return []
  const all = folded[0] === 'All'
  const named = all ? folded.slice(1) : folded
  for (const name of named) {
    if (!isOperation(name)) {
      throw new GatewayError('invalid_request', `the operation "${name}" is not in the vocabulary`, { operation: name })
    }
  }
  if (all) {
    // Order does not matter: `['chat:complete', 'All']` is as ambiguous as
    // `['All', 'chat:complete']`.
    for (const name of named) {
      if (allImplies(name as Operation)) {
        throw new GatewayError(
          'invalid_request',
          `the operation grant "All" already covers "${name}"; name only the operations it does not imply`,
          { operation: name },
        )
      }
    }
  }
  return folded
}

/**
 * Whether an operation names a model.
 *
 * A key-scoped operation is checked against the key's grant alone: it has no
 * `(provider, model)` subject. A pair-scoped one is checked against the key's
 * model set as well — including `fine_tuning:*` and `tokenize:count`.
 * @param operation - the operation.
 * @returns `'key'` or `'pair'`.
 */
export function operationScope(operation: Operation): 'key' | 'pair' {
  if (operation === 'models:list') return 'key'
  if (operation.startsWith('files:') || operation.startsWith('batches:')) return 'key'
  return 'pair'
}

/** The capability a model must declare to perform an operation. */
export type OperationCapability =
  | 'chat'
  | 'embedding'
  | 'rerank'
  | 'image'
  | 'audio'
  | 'video'
  | 'moderation'

/**
 * The model capability an operation requires, when it requires one.
 *
 * The mapping is the design's capability table. `undefined` means "no capability
 * requirement": discovery, the gateway-owned families, and token counting say
 * nothing about what the model can do. The return type is a plain string union
 * rather than the registry's `ModelCapability`, because this package does not
 * depend on the registry: the caller supplies the model's capabilities as
 * plain strings.
 * @param operation - the operation.
 * @returns the required capability, or `undefined`.
 */
export function capabilityFor(operation: Operation): OperationCapability | undefined {
  switch (operation) {
    case 'chat:complete':
    case 'messages:complete':
    case 'responses:create':
    case 'realtime:connect':
      return 'chat'
    case 'embeddings:create':
      return 'embedding'
    case 'rerank:create':
      return 'rerank'
    case 'images:generate':
    case 'images:edit':
      return 'image'
    case 'audio:speech':
    case 'audio:transcribe':
    case 'audio:translate':
      return 'audio'
    case 'video:generate':
      return 'video'
    case 'moderations:create':
      return 'moderation'
    case 'files:write':
    case 'files:read':
    case 'files:delete':
    case 'batches:create':
    case 'batches:read':
    case 'batches:cancel':
    case 'fine_tuning:create':
    case 'fine_tuning:read':
    case 'fine_tuning:cancel':
    case 'tokenize:count':
    case 'models:list':
      return undefined
  }
}

/**
 * The operations `All` grants.
 *
 * It is every **pair-scoped, non-gateway** operation plus `models:list`, so it
 * excludes only {@link GATEWAY_OPERATIONS}. The expansion is a function of the
 * loaded vocabulary, evaluated at request time: a later addition to
 * {@link OPERATIONS} is auto-granted to an `All` key without editing the key
 * @returns the expanded grant.
 */
export function expandAll(): readonly Operation[] {
  return OPERATIONS.filter(operation =>
    operation === 'models:list'
    || (!isGatewayOperation(operation) && operationScope(operation) === 'pair'))
}

/**
 * Whether `All` already covers an operation.
 *
 * Naming an operation `All` implies has two readings — the union, or a named
 * list that happens to contain `All` — so issue, update and migration refuse
 * it. An operation `All` does **not** imply is legal next to it: discovery
 * (`models:list`) and the gateway-owned families (`files:*`, `batches:*`,
 * `fine_tuning:*`) are the only way a key can hold `All` and still reach them
 * @param operation - the operation to test.
 * @returns whether {@link expandAll} contains it.
 */
export function allImplies(operation: Operation): boolean {
  return expandAll().includes(operation)
}

/**
 * Whether a grant contains an operation.
 *
 * `All` is expanded through {@link expandAll}; a named grant is a plain
 * membership test.
 * @param grant - the key's grant.
 * @param operation - the operation to test.
 * @returns whether the grant permits it.
 */
export function grantsOperation(grant: OperationGrant, operation: Operation): boolean {
  if ((grant as readonly string[]).includes(operation)) return true
  return (grant as readonly string[]).includes('All') && expandAll().includes(operation)
}
