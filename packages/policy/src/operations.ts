// SPDX-License-Identifier: Apache-2.0
/**
 * The data-plane operation vocabulary — re-export only.
 *
 * The grammar lives in `@aifudogs/gateway-core`, the bottom of the package
 * graph, because both this package and `identity` already depend on it. This
 * module keeps the public names policy callers import; the implementation, the
 * closed `Operation` union, `expandAll`'s request-time evaluation and the
 * `All`-exclusivity refusal all have one home in `core/src/operations.ts`.
 * Nothing here should grow another copy of the grammar.
 *
 * ## What the grammar guarantees
 *
 * - A name outside the closed {@link OPERATIONS} vocabulary is a configuration
 *   error, refused at issue time, not a permission decision.
 * - `All` is a literal grant, never a wildcard: it expands to every
 *   pair-scoped, non-gateway operation plus `models:list`, evaluated at request
 *   time so a later vocabulary addition is auto-granted.
 * - `All` never implies a gateway-owned `files:*`, `batches:*` or
 *   `fine_tuning:*` verb; those must be named explicitly.
 */

export {
  GATEWAY_OPERATIONS,
  MODEL_OPERATIONS,
  OPERATIONS,
  allImplies,
  capabilityFor,
  expandAll,
  grantsOperation,
  isOperation,
  normaliseOperations,
  operationScope,
} from '@aifudogs/gateway-core'
export type { Operation, OperationCapability, OperationGrant } from '@aifudogs/gateway-core'
