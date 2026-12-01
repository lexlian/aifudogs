// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-control` — the control plane.
 *
 * | Concern | Module |
 * |---|---|
 * | The SQL seam (SQLite now, Postgres from day one) | {@link sql.ts} |
 * | The org tree, cost centres, delegations | {@link org.ts} |
 * | The tenant-scoped store | {@link store.ts} |
 * | The admin audit trail | {@link audit.ts} |
 * | The admin API, RBAC on every route | {@link api.ts} |
 * | The admin SSO round trip | {@link oidc.ts} |
 * | The admin session | {@link session.ts} |
 * | Budget tags, limits, exceptions, and the signed snapshot | {@link budget.ts} |
 * | The key-entitlement expansion rule (one implementation) | {@link entitlement.ts} |
 * | The control plane's own HTTP server | {@link server.ts} |
 */

export {
  POSTGRES_DIALECT,
  PostgresDatabase,
  SQLITE_DIALECT,
  SqliteDatabase,
  rewritePlaceholders,
} from './sql.ts'
export type {
  PostgresDriver,
  SqlDatabase,
  SqlDialect,
  SqlDialectName,
} from './sql.ts'

export {
  CONSOLE_ROLES,
  applicationScope,
  isConsoleRole,
  delegationScope,
  orgDelegation,
  OrgTreeError,
} from './org.ts'
export type {
  Application,
  ConsoleRole,
  CostCentre,
  CostCentreNode,
  CreateOrgUnitInput,
  DefineOrgUnitKindInput,
  Delegation,
  Department,
  Organization,
  OrgUnit,
  OrgUnitKind,
  OrgUnitRemoval,
  Project,
  Team,
  UpdateOrgUnitKindInput,
} from './org.ts'

export {
  BundleRetentionConflictError,
  ControlPlaneStore,
  DEFAULT_BUNDLE_KEEP_VERSIONS,
  TenantScopeError,
} from './store.ts'
export type {
  BundleApproval,
  BundleInstanceInput,
  BundleInstanceRow,
  BundlePublishModeRow,
  BundleVersionInput,
  BundleVersionState,
  ControlPlaneStoreOptions,
  CreatedRow,
  KeyEntitlementKind,
  KeyEntitlements,
  PriceSourceFetchInput,
  PriceSourceFetchRow,
  PriceSourceOutcome,
  PriceSourceStateInput,
  PriceSourceStateRow,
  PriceCatalogDraftRow,
  PriceCatalogKind,
  PriceCatalogRow,
  PriceSourceSelectionRow,
  PricingSettingsInput,
  PricingSettingsRow,
  StoredBundleVersion,
  TenantScope,
} from './store.ts'

export {
  PricingCatalogService,
  PublishInProgressError,
} from './pricing-catalog.ts'
export type {
  DeclaredPriceSource,
  EffectivePricingSettings,
  PriceCatalogStatus,
  PriceCatalogSyncInput,
  PriceCatalogSyncResult,
  PriceSourceDocument,
  PriceSourceDocumentReader,
  PriceSourceRates,
  PriceSourceView,
  PricingCatalogPort,
  PricingCatalogServiceOptions,
  PricingSettingsSeed,
  PricingSettingsUpdate,
  RegistryModelRef,
} from './pricing-catalog.ts'

export { ControlKeyService } from './keys.ts'
export type {
  ControlKeyServiceOptions,
  IssueControlKeyInput,
  PublicKeyRecord,
  UpdateControlKeyInput,
} from './keys.ts'

export {
  capabilityFilter,
  capabilitiesKnown,
  capabilityModels,
  catalogueFacts,
  catalogueVirtualModels,
  effectiveEntitlement,
  effectiveOperations,
  groupPairs,
  operationCoverage,
  virtualModelPairs,
} from './entitlement.ts'
export type {
  CapabilityModel,
  CatalogueFacts,
  EffectiveEntitlement,
  EntitlementCatalogue,
  EntitlementGroup,
  EntitlementModel,
  EntitlementRefs,
  EntitlementVirtualModel,
} from './entitlement.ts'

export {
  MIGRATE_ENTITLEMENTS_ACTION,
  migrateKeyEntitlements,
} from './migrate.ts'
export type {
  KeyEntitlementMigrationOptions,
  KeyEntitlementMigrationPreview,
  KeyEntitlementMigrationResult,
} from './migrate.ts'

export {
  isBudgetTargetKind,
  isBudgetWindow,
} from './budget.ts'
export type {
  BudgetTag,
  BudgetConsumptionEntry,
  BudgetTargetKind,
  BudgetUnit,
  BudgetWindowName,
  CreateBudgetExceptionInput,
  CreateBudgetLimitInput,
  CreateBudgetTagInput,
  CreateRateLimitInput,
  ServiceAccountRevocation,
  StoredBudgetException,
  StoredBudgetLimit,
  StoredRateLimit,
  UpdateBudgetLimitInput,
  UpdateRateLimitInput,
} from './budget.ts'

export {
  SqliteAdminAudit,
} from './audit.ts'
export type { AdminAudit, AuditEntry, NewAuditEntry } from './audit.ts'

export { LiveAdminPolicy, PolicyDistributor } from './distribution.ts'
export type { PolicyCompiler } from './distribution.ts'

// The content-egress policy document lives in the component that owns it; the
// control plane re-exports it so its API code and the data plane share one
// validator.
export { normalizeGuardrailPolicy } from '@aifudogs/gateway-guardrail'
export { normalizeGuardrailRules } from './api.ts'
export type { GuardrailPolicy, GuardrailReasoningMode } from '@aifudogs/gateway-guardrail'

export {
  BUNDLE_ERROR_STATUS,
  ApiBundleError,
  ApiGoneError,
  ControlPlaneApi,
  shouldRecordAdminAction,
  groupConsequences,
  groupImpact,
  impactOfConsequences,
  virtualModelConsequences,
  virtualModelImpact,
} from './api.ts'
export type {
  AdminAuditReadScope,
  AdminPolicy,
  ArtifactPublicationState,
  ArtifactStateProvider,
  BudgetArtifactStates,
  AuditPackExport,
  BundleErrorCode,
  BundlePublishModePort,
  BundlePublishModeSource,
  BundlePublishModeView,
  GatewayBundleAckInput,
  GatewayBundleActivationInput,
  GatewayBundleApiPort,
  GatewayBundleApproval,
  GatewayBundleDraftInput,
  GatewayBundleInstance,
  GatewayBundleProjection,
  GatewayBundleValidationResult,
  GatewayBundleVersionSummary,
  AuditPackExportPort,
  AuditPackWindow,
  ApiRequest,
  ApiResponse,
  CatalogueGroup,
  CatalogueModel,
  CatalogueVirtualModel,
  ControlPlaneApiOptions,
  GroupCataloguePort,
  GroupImpact,
  GroupImpactInput,
  GroupImpactKey,
  GroupImpactKeyRecord,
  GroupKeyConsequences,
  GuardrailCustomRule,
  GuardrailRuleSurface,
  HeaderBag,
  RegistryArtifactStates,
  RegistryDraftPort,
  RegistryDraftSnapshot,
  RegistryPublicationPort,
  RegistryPublicationSource,
  RegistryPublishedSnapshot,
  RouteContext,
  VirtualModelCataloguePort,
  VirtualModelEmptiness,
  VirtualModelImpact,
  VirtualModelImpactInput,
  VirtualModelImpactKey,
  VirtualModelImpactKeyRecord,
  VirtualModelKeyConsequences,
  VirtualModelKeyState,
} from './api.ts'

export {
  AdminOidcClient,
} from './oidc.ts'
export type { AdminOidcOptions, AuthorizationRedirect } from './oidc.ts'

export {
  DEFAULT_SESSION_TTL_SECONDS,
  MemorySessionStore,
  SqliteSessionStore,
  subjectFromClaims,
} from './session.ts'
export type { AdminSession, SessionStore, SqliteSessionStoreOptions } from './session.ts'
export {
  CREDENTIAL_MAX_LENGTH,
  CREDENTIAL_MIN_LENGTH,
  UserCredentialService,
  credentialProblems,
} from './credential.ts'
export type { CredentialStatus, CredentialStore, CredentialVerdict } from './credential.ts'

export {
  defineControlPlaneServer,
} from './server.ts'
export type { ControlPlaneServerOptions } from './server.ts'

export { scimChainResolver } from './scim-chain.ts'
export type { ScimChainSource } from './scim-chain.ts'

export {
  InvoiceReconciler,
  periodWindow,
  reconciliationReportJson,
  reconciliationRunId,
} from './reconcile.ts'
export { CatalogFrozenError, priceFingerprint } from './reconcile.ts'
export type {
  AcceptInput,
  FreezeReason,
  InvoiceReconcilerOptions,
  PriceFreeze,
  ReconcileInput,
  ReconcileOutcome,
  ReconcileReport,
  ReconcileUsageSource,
  ReconciliationRun,
} from './reconcile.ts'

export { FileAuditChainSource, verifyAuditChain } from './verify.ts'
export type {
  AuditChainSource,
  AuditVerification,
  FileAuditChainOptions,
  IntegrityVerdict,
  TruncationVerdict,
  VerifyAuditChainOptions,
} from './verify.ts'

export {
  BUNDLE_DIAGNOSTIC_CODES,
  DEFAULT_MAX_CATALOG_AGE_MS,
  MANAGED_DEPLOYMENT_KEYS,
  bundleContentUnchanged,
  compileAccessPolicySection,
  compileBudgetSection,
  compileDeploymentConfigSection,
  compileGatewayConfigBundle,
  compileModelRegistrySection,
  compilePriceCatalogSection,
  deriveArtifactDependencies,
  guardrailPackDependency,
  priceRelevantDigests,
  registryGenerationDependency,
  stableSectionDigest,
  validateBundleDocument,
} from './bundle.ts'
export type {
  ArtifactResolution,
  BundleCompileContext,
  BundleDiagnostic,
  BundleValidationContext,
  BundleValidationReport,
  CatalogRateCard,
  CatalogSnapshotLike,
  ManagedDeploymentConfig,
  PriceFrozenCheck,
  PriceRelevantDigests,
} from './bundle.ts'

export {
  EGRESS_MAX_LIMIT,
  EGRESS_MAX_OFFSET,
  EGRESS_MAX_QUERY,
  EGRESS_STATUSES,
  egressStatusOf,
  guardrailOf,
  parseEgressQuery,
  readEgress,
  searchEgress,
} from './egress.ts'
export type {
  EgressChainSource,
  EgressDetail,
  EgressEntry,
  EgressPage,
  EgressQuery,
  EgressStatus,
} from './egress.ts'
