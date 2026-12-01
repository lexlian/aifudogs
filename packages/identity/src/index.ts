// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-identity` — virtual keys and the principal chain.
 *
 * | Concern | Module |
 * |---|---|
 * | Key issuance, Argon2id hashing, rotation, revocation | {@link keys.ts} |
 * | The principal chain and credential families | {@link principal.ts} |
 * | The local-file identity mode | {@link config.ts} |
 * | The org-tree builders | {@link tree.ts} |
 * | The federated bearer verifier | {@link federated.ts} |
 * | Service-account assertions | {@link service-account.ts} |
 * | Claim-mapped federated entitlement | {@link entitlement.ts} |
 * | SCIM — the schemas, the safe PATCH, the directory | {@link scim/} |
 */

export {
  Argon2idHasher,
  DEFAULT_ARGON2ID,
  VirtualKeyStore,
  budgetTagList,
  constantTimeEqualHex,
  normaliseEntitlementList,
  parseKey,
} from './keys.ts'
export type {
  Argon2idParams,
  IssuedKey,
  IssueKeyOptions,
  KeyFacts,
  KeyHasher,
  KeySecret,
  ParsedKey,
  VerifiedKey,
  VirtualKeyRecord,
  VirtualKeyStoreOptions,
} from './keys.ts'

export {
  OrgTreeIndex,
  applyDirectory,
  buildChain,
  resolvePrincipal,
  toPrincipal,
} from './principal.ts'
export type {
  BearerEvidence,
  ChainFacts,
  CredentialEvidence,
  CredentialFamily,
  FederatedClaims,
  FederatedFamily,
  FederatedVerifier,
  IpEvidence,
  OrgApplication,
  OrgDepartment,
  OrgProject,
  OrgTeam,
  OrgTree,
  PrincipalChain,
  PrincipalResolution,
  PrincipalResolverOptions,
  VirtualKeyEvidence,
  WorkloadEvidence,
} from './principal.ts'

export { entitlementFromRules, FEDERATED_RULE_FIELDS } from './entitlement.ts'
export type {
  FederatedEntitlement,
  FederatedEntitlementEvaluator,
  FederatedEntitlementGrant,
  FederatedEntitlementRule,
} from './entitlement.ts'

export {
  LocalIdentity,
  extractCredential,
  migrateIdentityDocument,
  principalOf,
} from './config.ts'
export type { LocalIdentityDocument, LocalIdentityOptions } from './config.ts'

export { ensureOrgTreePath, ensureOrgUnit, orgTreeFromRecords, orgTreeFromRecordsIsolated } from './tree.ts'
export type { IsolatedOrgTree, MalformedKeyPath } from './tree.ts'

export { JoseJwtVerifier, mapClaims } from './federated.ts'
export type { ClaimMapping, JoseJwtVerifierOptions } from './federated.ts'

export { cidrMatcher, parseCidr } from './cidr.ts'
export { spiffeWorkloadVerifier } from './workload.ts'
export type { WorkloadIdentityOptions } from './workload.ts'

export {
  offlineRevocationCheck,
} from './service-account.ts'
export type {
  ServiceAccountRevocationSnapshot,
} from './service-account.ts'

export {
  GROUP_SCHEMA,
  USER_SCHEMA,
  findAttribute,
  findSubAttribute,
  schemaFor,
} from './scim/schema.ts'
export type {
  ScimAttributeDefinition,
  ScimAttributeType,
  ScimMutability,
  ScimSchema,
} from './scim/schema.ts'

export {
  SCIM_PATCH_OP_SCHEMA,
  ScimPatchError,
  applyPatch,
  isReservedName,
  parsePatchPath,
  validatePatchDocument,
} from './scim/patch.ts'
export type {
  ScimPatchErrorType,
  ScimPatchOperation,
  ScimPathSegment,
} from './scim/patch.ts'

export { ScimDirectory } from './scim/directory.ts'
export type {
  ScimDirectoryOptions,
  ScimGroup,
  ScimMeta,
  ScimReference,
  ScimSnapshot,
  ScimUser,
} from './scim/directory.ts'
