// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-policy` — authorization.
 *
 * | Concern | Module |
 * |---|---|
 * | The authorization contract | {@link types.ts} |
 * | The data-plane operation vocabulary | {@link operations.ts} |
 * | The entitlement truth table | {@link entitlement.ts} |
 * | Scope paths and subtree comparison | {@link scope.ts} |
 * | Resource resolution before any lookup | {@link resources.ts} |
 * | The in-house RBAC evaluator (deny by default) | {@link rbac.ts} |
 * | The Casbin-backed adapter | {@link rbac-casbin.ts} |
 * | The ABAC rule set | {@link abac.ts} |
 * | The policy bundle compiler | {@link compile.ts} |
 * | The data-plane evaluator | {@link evaluate.ts} |
 */

export {
  ACTIONS,
  RESOURCE_KINDS,
  subjectOf,
  subjectOfScope,
} from './types.ts'
export type {
  Action,
  AuthorizationContext,
  AuthorizationDecision,
  AuthorizationEngine,
  AuthorizationRequest,
  ConsoleAction,
  Resource,
  ResourceKind,
  Scope,
  Subject,
} from './types.ts'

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
} from './operations.ts'
export type { Operation, OperationCapability, OperationGrant } from './operations.ts'

export { evaluateEntitlement } from './entitlement.ts'
export type {
  EntitlementAddress,
  EntitlementDecision,
  EntitlementPair,
  EntitlementRequest,
  EntitlementSubject,
} from './entitlement.ts'

export {
  parseScopePath,
  resourceScope,
  scopeCovers,
  scopePath,
  scopeWithin,
} from './scope.ts'

export {
  MAX_RESOURCE_ID_LENGTH,
  describeResolutionFailure,
  isValidResourceId,
  resolveResource,
  resolveResources,
} from './resources.ts'
export type { ResolveResourceOptions, ResolvedResources } from './resources.ts'

export {
  ANY,
  DEFAULT_ROLES,
  RbacEvaluator,
  mappedRoles,
} from './rbac.ts'
export type { DenyRule, RbacPolicy, RoleDefinition, RoleGrant, RoleMapping } from './rbac.ts'

export { DEFAULT_ABAC_PRODUCERS, lintAbacRules } from './lint.ts'
export type { AbacLintIssue, LintAbacOptions } from './lint.ts'

export {
  CASBIN_MODEL,
  CasbinEvaluator,
} from './rbac-casbin.ts'

export {
  DATA_CLASS_ORDER,
  abacAttributes,
  conditionsMatch,
  evaluateAbac,
  governs,
  localTime,
} from './abac.ts'
export type {
  AbacAttributes,
  AbacConditions,
  AbacPolicy,
  AbacRule,
  DataClass,
  DataClassCondition,
  ModelCondition,
  SetCondition,
  TimeCondition,
} from './abac.ts'

export {
  POLICY_CONFIG_KEY,
  POLICY_FORMAT_VERSION,
  PolicyCompilationError,
  compilePolicy,
  compilePolicyBundle,
  hydratePolicy,
  readCompiledPolicy,
  validatePolicy,
} from './compile.ts'
export type {
  CompilePolicyOptions,
  CompiledPolicy,
  DenySpec,
  GrantSpec,
  PolicyDocument,
  PolicyIssue,
  RoleMappingSpec,
  RoleSpec,
} from './compile.ts'

export { PolicyEvaluator } from './evaluate.ts'
export type { PolicyEvaluatorError, PolicyEvaluatorOptions, RbacEngineName } from './evaluate.ts'

export { createDataPlaneAuthorizer } from './data-plane.ts'
export type {
  DataPlaneAction,
  DataPlaneAuthorizationDecision,
  DataPlaneAuthorizationInput,
  DataPlaneAuthorizer,
} from './data-plane.ts'
