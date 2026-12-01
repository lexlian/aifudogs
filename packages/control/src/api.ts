// SPDX-License-Identifier: Apache-2.0
/**
 * The control-plane API.
 *
 * **Every route is an authorization decision.** The router resolves the
 * caller, resolves the resource the call touches, evaluates the policy, and
 * only then runs the handler. There is no route in this table that skips the
 * decision, because the decision is made here, not in each handler.
 *
 * Every route follows the same order:
 *
 * 1. resolve the caller from the credential,
 * 2. **resolve the resources from the validated arguments, before any
 *    lookup**,
 * 3. authorize, deny by default,
 * 4. audit the outcome with the actor and the target,
 * 5. run the handler.
 *
 * A malformed resource id is a deny, never an allow, and it is audited like
 * any other outcome — the trail records what was tried, not just what
 * succeeded.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { economicsFor, lintPrefix } from '@aifudogs/gateway-cache'
import type { CachePriceLookup } from '@aifudogs/gateway-cache'
import { skuId } from '@aifudogs/gateway-accounting'
import type { FxRates, GatewayCurrency } from '@aifudogs/gateway-accounting'
import { GatewayError } from '@aifudogs/gateway-core'
import {
  normalizeCatalogPricing,
  PUBLISH_PRICING_KEYS,
  registryPricingFromConsole,
} from './catalog-pricing.ts'
import {
  ACTIONS,
  DEFAULT_ROLES,
  isOperation,
  lintAbacRules,
} from '@aifudogs/gateway-policy'
import { describeResolutionFailure, parseScopePath, resolveResource, scopePath, scopeWithin } from '@aifudogs/gateway-policy'
import type { AbacRule } from '@aifudogs/gateway-policy'
import type {
  Action,
  AuthorizationDecision,
  AuthorizationRequest,
  AuthorizationContext,
  Resource,
  ResourceKind,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'
import type { ConfigBundle, GuardrailMode } from '@aifudogs/gateway-plugin'
import { isGuardrailCategory } from '@aifudogs/gateway-plugin'
import type { ChainHead, GatewayConfigBundle, BundleSectionKey } from '@aifudogs/gateway-audit'
import { verifyAuditChain } from './verify.ts'
import type { AuditChainSource, AuditVerification } from './verify.ts'
import { parseEgressQuery, readEgress, searchEgress } from './egress.ts'
import type { EgressChainSource } from './egress.ts'
import {
  ALLOCATION_POLICIES,
  assertReconciles,
  closePeriod,
  monthReadWindow,
  renderStatementPdf,
  renderStatementXlsx,
  toFocusCsv,
} from '@aifudogs/gateway-chargeback'
import type { AllocationPolicy, InvoiceLine } from '@aifudogs/gateway-chargeback'
import { canonicalJson, validateSnapshot } from '@aifudogs/gateway-budget'
import type { BudgetSnapshot } from '@aifudogs/gateway-budget'
import { isBudgetTargetKind, isBudgetWindow } from './budget.ts'
import type { BudgetTargetKind, BudgetWindowName } from './budget.ts'
import { delegationScope } from './org.ts'
import type { Delegation } from './org.ts'
import { OrgTreeError } from './org.ts'
import { DEFAULT_RULE_PACK, normalizeGuardrailPolicy } from '@aifudogs/gateway-guardrail'
import type { GuardrailPolicy } from '@aifudogs/gateway-guardrail'
import { SqliteAdminAudit } from './audit.ts'
import type { AdminAudit, NewAuditEntry } from './audit.ts'
import type { ControlPlaneStore, TelemetryHourRow, TelemetryPhaseCounts, TenantScope } from './store.ts'
import { BundleRetentionConflictError, isSpendWindow } from './store.ts'
import { CatalogFrozenError, reconciliationReportJson } from './reconcile.ts'
import type { InvoiceReconciler } from './reconcile.ts'
import { ControlKeyService } from './keys.ts'
import type { IssueControlKeyInput, UpdateControlKeyInput } from './keys.ts'
import { PublishInProgressError } from './pricing-catalog.ts'
import type { PricingCatalogPort, SavePriceCatalogDraftInput } from './pricing-catalog.ts'
import { catalogueFacts, effectiveEntitlement } from './entitlement.ts'
import { operationCoverage } from './entitlement.ts'
import type { CapabilityModel } from './entitlement.ts'
import type { SessionStore } from './session.ts'
import { ScimDirectory, ScimPatchError, normaliseEntitlementList } from '@aifudogs/gateway-identity'
import type { FederatedClaims, ScimGroup, ScimUser } from '@aifudogs/gateway-identity'

/** A request's headers. */
export interface HeaderBag {
  readonly [name: string]: string | readonly string[] | undefined
}

/** A transport-independent API request. */
export interface ApiRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** The path, relative to the control plane's mount point. */
  readonly path: string
  /** The decoded query parameters, when the transport supplies them. */
  readonly query?: Readonly<Record<string, string>>
  readonly headers: HeaderBag
  /** The parsed JSON body, when the request carries one. */
  readonly body?: unknown
  /** The client address, for the credential resolution. */
  readonly clientAddress?: string
}

/** A transport-independent API response. */
export interface ApiResponse {
  readonly status: number
  readonly body: unknown
}

/** The policy surface the admin router uses. */
export interface AdminPolicy {
  /** Decide one authorization request. */
  authorize(request: AuthorizationRequest): AuthorizationDecision
  /** Resolve a delegated admin's effective scope. */
  effectiveScope(principalId: string, orgId: string): Scope | undefined
}

/**
 * The single control-plane authorization decision, shared by the route table
 * and the stream / bundle entry points.
 *
 * `resource` is present exactly when the id resolved, and `decision` is
 * present exactly when `resource` is — a caller narrows on
 * `resource === undefined` to handle an invalid resource before it reads the
 * policy decision. Audit is deliberately left to the caller: a route records
 * on its response path (including the post-handler allow and the audit-view
 * dedupe), a stream records at decision time, but both audit the same facts.
 */
type AdminCallDecision =
  | { readonly effective: Scope; readonly resource: undefined }
  | { readonly effective: Scope; readonly resource: Resource; readonly decision: AuthorizationDecision }

/**
 * Which successful admin reads are appended to the admin audit trail.
 *
 * `sensitive` (the default) keeps reads with security value — access to the
 * audit trail and the SCIM directory — and drops the routine console reads
 * that otherwise dominate the table. A caller reading its *own* session
 * (`session:read`) is not security evidence: the console polls the session
 * oracle on every live-channel refetch, so recording it was a growth source.
 * `all` restores the original behaviour; `none` drops every successful read.
 * Denials and errors are always recorded, whatever the scope.
 */
export type AdminAuditReadScope = 'sensitive' | 'all' | 'none'

/** Reads that stay in the trail under the default `sensitive` scope. */
const SENSITIVE_READ_ACTIONS: ReadonlySet<string> = new Set(['audit:read', 'scim:read'])

/** The header a console sends with every request of one audit-page visit. */
const AUDIT_VIEW_HEADER = 'x-audit-view'
/** How long one view token stays known, so a back/forward visit is a new access. */
const AUDIT_VIEW_TTL_MS = 60 * 60 * 1000
/** Bound the in-memory view set — it is a dedupe cache, not evidence. */
const AUDIT_VIEW_MAX = 5_000

/** Whether one outcome earns an admin audit row. */
export function shouldRecordAdminAction(
  action: Action,
  outcome: NewAuditEntry['outcome'],
  reads: AdminAuditReadScope = 'sensitive',
): boolean {
  if (outcome !== 'allow') return true
  if (typeof action !== 'string' || !action.endsWith(':read')) return true
  if (reads === 'all') return true
  if (reads === 'none') return false
  return SENSITIVE_READ_ACTIONS.has(action)
}

/** A bounded window over the inference chain's records. */
export interface AuditPackWindow {
  /** The last N records. */
  readonly last?: number
  /** Records completed within the last N days. */
  readonly days?: number
  /** Inclusive first sequence. */
  readonly from?: number
  /** Inclusive last sequence. */
  readonly to?: number
}

/** A signed evidence pack, base64-encoded for the JSON admin API. */
export interface AuditPackExport {
  readonly format: 'zip'
  readonly filename: string
  readonly base64: string
  readonly bytes: number
  readonly records: number
  readonly signed: boolean
  readonly kid?: string
  readonly window: string
  readonly warning?: string
}

/**
 * The composition-root port that produces a verifiable evidence pack.
 *
 * The control plane holds no signing key and reads no data-plane file itself;
 * the owner of both assembles the pack from the durable ledger, the signed
 * anchor log, the independent witness copy and the configured public keys.
 * Absent means the export route answers 501 `not_configured`.
 */
export interface AuditPackExportPort {
  exportPack(window: AuditPackWindow): Promise<AuditPackExport>
}

/** The validated body of a provider-model discovery request. */
export interface ProviderModelsDiscoveryInput {
  /** The provider id the endpoint belongs to. */
  readonly id: string
  /** The credential-free OpenAI-compatible endpoint base. */
  readonly baseUrl: string
  /** A secret *reference*, resolved by the composition root, never a value. */
  readonly credentialRef?: string
}

/** One id a provider listed through its OpenAI-compatible `/models` route. */
export interface DiscoveredProviderModel {
  /** The provider's model id, verbatim. */
  readonly id: string
  /** The `owned_by` field, when the provider reports one. */
  readonly ownedBy?: string
  /** The `max_model_len` field, when the provider reports one. */
  readonly maxModelLen?: number
}

/** The ids-only report a provider-model discovery returns. */
export interface ProviderModelsReport {
  /** The provider that answered. */
  readonly provider: string
  /** The endpoint that answered. */
  readonly baseUrl: string
  /** The model ids, in the order the provider listed them. */
  readonly models: readonly DiscoveredProviderModel[]
  /** Discovery never infers a capability from a model id. */
  readonly capabilitiesInferred: false
  /** The curation warning, carried in-band for machine consumers. */
  readonly warning: string
}

/**
 * The composition-root port that lists one provider's models **server-side**.
 *
 * The control plane holds neither an HTTP client for providers nor the
 * environment that holds their credentials: it validates the endpoint and the
 * credential *reference*, then asks the owner of both to resolve the reference
 * and call the provider. Only ids come back — no capability is inferred and no
 * secret is echoed. Absent means the route answers 501 `not_configured` rather
 * than an empty list that would read as "this provider exposes no models".
 */
export interface ProviderModelsPort {
  (input: ProviderModelsDiscoveryInput): Promise<ProviderModelsReport>
}

/** The validated body of a provider-health probe request. */
export interface ProviderHealthInput {
  /** The provider id to resolve against the loaded registry. Never a URL. */
  readonly provider: string
}

/** One server-side probe observation, carried verbatim from the probe library. */
export interface ProviderHealthReport {
  /** The provider that was probed. */
  readonly provider: string
  /** The observed state. */
  readonly state: 'ready' | 'loading' | 'unreachable' | 'skipped'
  /** Human-readable detail: the status, the failure, or why it was skipped. */
  readonly detail: string
  /** The probe's round-trip time, when a request was made. */
  readonly latencyMs?: number
  /** When the probe was issued (ISO 8601). */
  readonly checkedAt: string
  /** Whether the operator marked this upstream required. */
  readonly required: boolean
}

/**
 * The composition-root port that probes one provider's runtime health
 * **server-side**.
 *
 * The browser names only a provider id. The composition root resolves that id
 * against the data plane's loaded registry — including the provider's `probe`
 * block (health path, timeout, required) — and calls `probeUpstream()` with a
 * **fresh, uncached** probe, so a "poll now" action observes the runtime rather
 * than a readiness cache. It never accepts a URL, a header or a credential from
 * the request, which keeps the SSRF-prone dial on the server side of the
 * boundary. Returning `undefined` means the provider is unknown or carries no
 * base URL/probe configuration: the route answers 501 `not_configured` rather
 * than fabricating a state. Absent port does the same.
 */
export interface ProviderHealthPort {
  (input: ProviderHealthInput): Promise<ProviderHealthReport | undefined>
}

/*
 * Gateway config bundle (unified-config-bundles-design.md).
 *
 * The envelope type is imported from the planned `@aifudogs/gateway-audit`
 * export; the surrounding port shapes are defined structurally here so this
 * package keeps no dependency on `control/src/bundle.ts` (which the envelope
 * workstream owns). The composition root adapts its store/compiler into this
 * port. `import type` is erased at runtime, so an absent export cannot change
 * behaviour — it is a compile-time contract only.
 */

/** One row of the bundle version history, as returned by the admin API. */
export interface GatewayBundleVersionSummary {
  readonly version: number
  readonly state: string
  readonly generation?: string
  readonly compiledAt?: string
  readonly derivedFrom?: number
  readonly authoredBy?: string
  readonly confirmedBy?: string
  readonly reason?: string
  readonly createdAt?: string
  readonly activatedAt?: string
}

/** One approval recorded against a bundle version. */
export interface GatewayBundleApproval {
  readonly version: number
  readonly principalId: string
  readonly role?: string
  readonly reason?: string
  readonly at: string
}

/** One data plane's last ACK, as shown in the fleet table. */
export interface GatewayBundleInstance {
  readonly instanceId: string
  readonly appliedVersion?: number
  readonly pendingSections?: readonly BundleSectionKey[] | readonly string[]
  readonly lastError?: string
  readonly restartedAt?: string
  readonly reportedAt?: string
}

/** The result of validating a draft, stored on the version row. */
export interface GatewayBundleValidationResult {
  readonly ok: boolean
  readonly issues?: readonly {
    readonly code: string
    readonly message: string
    readonly section?: BundleSectionKey | string
  }[]
  [key: string]: unknown
}

/** Draft creation input; a raw document and a clone-by-version are both accepted. */
export interface GatewayBundleDraftInput {
  readonly document?: unknown
  readonly from?: number
  readonly actor?: string
}

/** The activation / rollback input (the CAS guard and the human reason). */
export interface GatewayBundleActivationInput {
  readonly expectedActive?: number
  readonly reason: string
  readonly actor: string
  /**
   * A second approver supplied by the operator (`--approver OTHER`). The
   * service inserts/deduplicates the approval row and enforces
   * distinct-from-author for `approvals: two`; the API only forwards it.
   */
  readonly approver?: string
  /**
   * `rollback --force`: republish the target bundle even though it omits
   * credentials the active bundle carries. Activate ignores it.
   */
  readonly force?: boolean
}

/** An instance ACK. */
export interface GatewayBundleAckInput {
  readonly instanceId: string
  readonly appliedVersion?: number
  readonly pendingSections?: readonly string[] | readonly BundleSectionKey[]
  readonly lastError?: string
  readonly restartedAt?: string
  readonly orgId?: string
}

/**
 * The composition-root port behind the ten `/admin/api/admin/bundle*` routes.
 *
 * Absent means every route answers `501 not_configured`: a console must
 * never render an empty bundle as "nothing to publish". Typed refusals are
 * thrown as {@link ApiBundleError} by the adapter so the router maps them to
 * the documented 409/400 codes.
 */
export interface GatewayBundleApiPort {
  /** The currently active signed bundle, or `undefined` before the first activate. */
  current(): Promise<GatewayConfigBundle | undefined>
  /** Append-only version history (drafts and activated versions). */
  versions(): Promise<readonly GatewayBundleVersionSummary[]>
  /** One version's full document, before redaction. */
  version(version: number): Promise<unknown | undefined>
  /** Create a draft from a document or by cloning version `from`. */
  createDraft(input: GatewayBundleDraftInput): Promise<GatewayBundleVersionSummary>
  /** Validate a draft and persist its diagnostics; returns the report. */
  validate(version: number): Promise<GatewayBundleValidationResult>
  /** Record an approval; may throw `approval_required`. */
  approve(version: number, input: { readonly actor: string; readonly role?: string; readonly reason?: string }): Promise<unknown>
  /** Activate with a compare-and-swap on the active version; may throw a typed refusal. */
  activate(version: number, input: GatewayBundleActivationInput): Promise<unknown>
  /** Publish an older document as a new forward version. */
  rollback(version: number, input: GatewayBundleActivationInput): Promise<unknown>
  /** The fleet instance table. */
  instances(): Promise<readonly GatewayBundleInstance[]>
  /** Record one instance ACK. */
  ack(input: GatewayBundleAckInput): Promise<unknown>
  /** The approvals recorded for one version. */
  approvals(version: number): Promise<readonly GatewayBundleApproval[]>
  /** Compile, validate and activate in one request (`strictVersionMode: off`). */
  publishNow(input: {
    readonly document?: unknown
    readonly actor: string
    readonly reason?: string
  }): Promise<unknown>
}

/** Where the effective strict-version mode came from. */
export type BundlePublishModeSource = 'override' | 'bootstrap' | 'default' | 'prod-locked'

/** The console-facing strict-version mode state. */
export interface BundlePublishModeView {
  readonly strictVersionMode: boolean
  readonly source: BundlePublishModeSource
  readonly locked: boolean
  readonly deployEnv: 'dev' | 'test' | 'prod'
  /** The retention window the Rollback menu reports (`last N versions`). */
  readonly keepVersions?: number
  readonly updatedAt?: string
  readonly updatedBy?: string
  /** The most recent refused auto-publish, cleared by the next success. */
  readonly lastAutoPublishRefusal?: {
    readonly at: string
    readonly code: string
    readonly reason: string
  }
}

/** The persisted toggle behind `/admin/bundle/mode`. */
export interface BundlePublishModePort {
  read(): Promise<BundlePublishModeView>
  set(strictVersionMode: boolean, actor: string): Promise<BundlePublishModeView>
}

/**
 * A read-only projection of the active bundle's sections, built by the
 * composition root. Each factory returns the **byte-identical body** the legacy
 * endpoint already returned, so the console, CDP sweep and SDK surface do not
 * churn when distribution changes underneath. A factory returning
 * `undefined` makes its route fall back to the old store.
 */
export interface GatewayBundleProjection {
  readonly policyBundle?: () => ConfigBundle | undefined
  readonly budgetSnapshot?: () => unknown | undefined
  readonly catalog?: () => unknown | undefined
  readonly registryBundle?: () => unknown | undefined
}

/** Whether an authored artifact is in force (`active`) or only in a draft. */
export type ArtifactPublicationState = 'active' | 'drafted'

/** Per-item publication states for the budget section. */
export interface BudgetArtifactStates {
  readonly tags: ReadonlyMap<string, ArtifactPublicationState>
  readonly limits: ReadonlyMap<string, ArtifactPublicationState>
  readonly rateLimits: ReadonlyMap<string, ArtifactPublicationState>
  readonly exceptions: ReadonlyMap<string, ArtifactPublicationState>
}

/** Per-item publication states for the registry section. */
export interface RegistryArtifactStates {
  readonly providers: ReadonlyMap<string, ArtifactPublicationState>
  readonly models: ReadonlyMap<string, ArtifactPublicationState>
  readonly virtualModels: ReadonlyMap<string, ArtifactPublicationState>
}

/**
 * The publication state of authored artifacts, derived from the **active**
 * signed bundle.
 *
 * An artifact is `active` only when its content matches the active section
 * byte for byte; a changed, added or removed artifact is `drafted` until the
 * bundle carrying it is activated. Deriving the state keeps one truth (the
 * signed envelope) and flips it at activation with no extra write (editors are
 * draft producers, not publishers).
 */
export interface ArtifactStateProvider {
  /** `virtual_key.id` → state. */
  keys(): Promise<ReadonlyMap<string, ArtifactPublicationState>>
  /** Budget rows keyed by their store ids. */
  budget(): Promise<BudgetArtifactStates>
  /** Registry providers, models and virtual models keyed by their ids. */
  registry(): Promise<RegistryArtifactStates>
  /** Price-catalog SKU ids → state. */
  priceCatalog(): Promise<ReadonlyMap<string, ArtifactPublicationState>>
}

/** The options the API is built with. */
export interface ControlPlaneApiOptions {
  /** The store. */
  readonly store: ControlPlaneStore
  /** The audit index. */
  readonly audit: AdminAudit
  /**
   * Which successful reads are audited. Defaults to `sensitive`; the
   * composition root reads it from `controlPlane.adminAuditReads`.
   */
  readonly auditReads?: AdminAuditReadScope
  /** The policy evaluator every route runs through. */
  readonly policy: AdminPolicy
  /** The caller's capabilities, for the console's session oracle (D23). */
  readonly capabilities?: (subject: Subject) => readonly string[]
  /** The redacted deployment configuration, for the settings screen. */
  readonly settings?: () => unknown
  /** The gateway currency stamped into a close that names none in its body. */
  readonly currency?: GatewayCurrency
  /** The key service, when the control plane issues keys (D40). */
  readonly keys?: ControlKeyService
  /** The current signed policy bundle, for the distribution endpoint. */
  readonly policyBundle?: () => ConfigBundle | undefined
  /**
   * The signed gateway config bundle surface. Absent means the ten
   * `/admin/api/admin/bundle*` routes answer `501 not_configured`.
   */
  readonly gatewayBundle?: GatewayBundleApiPort
  /**
   * Read-only section projections for the four legacy read endpoints. When a
   * factory returns a value the route answers with it verbatim; otherwise the
   * route reads its old store. Absent means the old stores are always used.
   */
  readonly bundleProjection?: () => GatewayBundleProjection | undefined
  /**
   * Publication states for authored artifacts, derived from the active signed
   * bundle. Absent when no bundle channel is configured: the legacy channels
   * publish immediately, so there is no separate draft state to report.
   */
  readonly artifactStates?: ArtifactStateProvider
  /** The strict-version mode switch, when the bundle channel is configured. */
  readonly bundlePublishMode?: BundlePublishModePort
  /**
   * The registry publisher. Its composition must validate with
   * `buildRegistryDocument`, persist the unsigned generation with its content
   * digest, and replace its current snapshot only after validation succeeds.
   * The API deliberately holds no registry key and never accepts one from the
   * request; without this port publishing answers 501.
   */
  readonly registry?: RegistryPublicationPort
  /**
   * Durable storage for the registry **authoring draft**.
   *
   * The console's Direct models table writes every operator save here so a
   * reload keeps the edits and their per-model update times. It is not a
   * publication: only {@link ControlPlaneApiOptions.registry} can change the
   * live generation, and a successful publish clears this draft. Absent means
   * the draft routes answer 501 and the screen stays in-memory only.
   */
  readonly registryDraft?: RegistryDraftPort
  /**
   * The registry facts the virtual-model routes read.
   *
   * `GET /admin/registry/virtual-models` and
   * `GET /admin/registry/virtual-models/:id` read this projection rather than
   * holding a second copy of the registry. A **write** does not: a virtual-model
   * edit is an access-changing registry change, so it publishes through
   * {@link ControlPlaneApiOptions.registry} and this port stays read-only. The
   * control package must not depend on `@aifudogs/gateway-registry`, so the
   * composition root builds it from the loaded generation. Absent means a
   * virtual-model route answers `501 not_configured` rather than guessing a
   * catalogue.
   */
  readonly catalogue?: VirtualModelCataloguePort
  /**
   * Server-side provider-model discovery (the console's provider onboarding).
   *
   * The composition root owns the credential environment and the provider
   * client: it resolves the request's `credentialRef` there and returns ids
   * only. The control plane never holds a secret or calls an arbitrary URL from
   * the browser. Absent means discovery answers 501 `not_configured`.
   */
  readonly providerModels?: ProviderModelsPort
  /**
   * Server-side runtime-health probing (the console's "poll health" action).
   *
   * The composition root owns the loaded registry and the probe library: it
   * resolves the request's provider id there, dials the configured health path
   * fresh, and returns a named state. Absent means the route answers 501
   * `not_configured` rather than a made-up `ready`.
   */
  readonly providerHealth?: ProviderHealthPort
  /** Called after a policy-affecting write, so distribution can refresh. */
  readonly onPolicyChanged?: (actor: string) => Promise<{ readonly draftVersion?: number; readonly activeVersion?: number } | void> | { readonly draftVersion?: number; readonly activeVersion?: number } | void
  /**
   * Called after a successful mutation, so the console's live channel can
   * tell other browsers to refetch. The payload carries no tenant data.
   */
  readonly onEvent?: (type: string, data: unknown) => void
  /**
   * The audit evidence the verify route reads (D56). Absent means the
   * route answers 501 `not_configured` — the console then renders its named
   * state rather than a green badge nothing supports.
   */
  readonly auditEvidence?: {
    /** The chains by id. */
    readonly chains: ReadonlyMap<string, AuditChainSource>
    /** The chain a request names when it names none. */
    readonly defaultChainId?: string
  }
  /** The signed evidence-pack producer; absent means export answers 501. */
  readonly auditExport?: AuditPackExportPort
  /**
   * The runtime seam that merges stored custom guardrail rules into the data
   * plane's detector pack. Absent means a rule write is staged in the
   * signed policy document only — the response says so instead of implying a
   * live block. Category modes keep governing the built-in detectors either way.
   */
  readonly onGuardrailRules?: (rules: readonly GuardrailCustomRule[], policy: GuardrailPolicy) => void | Promise<void>
  /**
   * The source the egress-results search reads.
   *
   * A lazy factory because the embedded composition starts the control plane
   * before the data plane opens its audit chain; the route resolves it per
   * request. Absent falls back to {@link ControlPlaneApiOptions.auditEvidence}'s
   * default chain, and with neither the route answers `501 not_configured`
   * rather than an empty page that would read as "nothing was blocked".
   */
  readonly egress?: () => EgressChainSource | undefined
  /** The SSO session authenticator; resolves the caller from the headers. */
  readonly authenticate: (headers: HeaderBag, clientAddress?: string) => Promise<Subject | undefined>
  /** The id generator for new resources; defaults to a UUID. */
  readonly id?: () => string
  /** The clock; defaults to the wall clock. */
  readonly now?: () => Date
  /**
   * The invoice reconciler.
   *
   * Absent means the reconcile routes answer `501 not_configured`. The
   * reconciler owns its tables and its own audit entries, so the router is
   * only the HTTP surface: it must not duplicate either.
   */
  readonly reconciler?: InvoiceReconciler
  /**
   * The SCIM provisioning surface (D-scim-surface).
   *
   * SCIM authenticates with its own bearer token, never an admin session:
   * a directory connector is a provisioning credential, not a human. Absent
   * means `/scim/*` answers 404, so a deployment without provisioning says so
   * rather than accepting a guessed token.
   */
  readonly scim?: {
    /** The bearer token the connector presents. */
    readonly token: string
    /** The organization the directory belongs to. */
    readonly orgId: string
  }
  /**
   * The admin session store, when the control plane mints sessions.
   *
   * The SCIM mutation path revokes a disabled or deleted user's sessions here
   * (D-offboarding): a session is a store record so offboarding can end it,
   * rather than a signed cookie that stays valid until it expires. Absent
   * means no session can be revoked, which is honest for a control plane that
   * does not use sessions.
   */
  readonly sessions?: SessionStore
  /**
   * The self-service console credential store, when the API should expose it.
   *
   * Absent answers `501 not_configured` on `/admin/credential` rather than
   * pretending a credential change succeeded.
   */
  readonly credentials?: UserCredentialPort
  /**
   * Pricing settings, the declared source library and the sync.
   *
   * Absent answers `501 not_configured` rather than inventing an empty source
   * list or a zero rate. The service owns the decisions; the routes only gate
   * authority and translate refusals.
   */
  readonly pricing?: PricingCatalogPort
}

/** The self-service credential operations the admin API exposes. */
export interface UserCredentialPort {
  status(scope: TenantScope, principalId: string): Promise<{ readonly hasCredential: boolean; readonly updatedAt?: string }>
  change(scope: TenantScope, principalId: string, credential: string): Promise<{ readonly hasCredential: boolean; readonly updatedAt?: string }>
}

/** The provider/model source passed to the injected registry publisher. */
export interface RegistryPublicationSource {
  readonly generation: number
  readonly providers: readonly unknown[]
  readonly models: readonly unknown[]
  /** The virtual models the published generation declares, in order (v3 name). */
  readonly virtualModels?: readonly unknown[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly unknown[]
}

/** The published snapshot's facts the API relies on. */
export interface RegistryPublishedSnapshot {
  readonly format: number
  readonly alg: string
  readonly generation: number
  /** When the generation was issued (ISO 8601); with the fields below, the content digest can be recomputed. */
  readonly issuedAt?: string
  /** When the generation stops being valid (ISO 8601). */
  readonly expiresAt?: string
  /** The key identity the legacy envelope named; meaningless without a signature. */
  readonly kid?: string
  readonly providers: readonly unknown[]
  readonly models: readonly unknown[]
  /**
   * The virtual models the published generation declares.
   *
   * A format-3 bundle always carries the list; it is optional here only so a
   * snapshot restored from an older row still type-checks, and a consumer must
   * treat an absent list as "no virtual models" rather than "unknown".
   */
  readonly virtualModels?: readonly unknown[]
  /** @deprecated Alias of {@link virtualModels}; read as the same list. */
  readonly groups?: readonly unknown[]
  /**
   * The inner signature; empty on every generation published after signing was
   * retired. Kept on the wire shape because the console reads the field.
   */
  readonly signature: string
  /**
   * The sha-256 of the generation's payload, recorded when it was persisted.
   *
   * The integrity claim that replaces the retired registry signature
   * Absent on a snapshot restored from a build
   * that did not record one.
   */
  readonly contentDigest?: string
  /**
   * Set when the composition stages registry publication as a gateway-config
   * bundle draft. The generation is still persisted and authoritative;
   * `draftVersion` names the staged bundle version that must be validated and
   * activated before it reaches the data plane.
   */
  readonly draft?: true
  /** The staged bundle draft's version, present only when `draft` is set. */
  readonly draftVersion?: number
  /**
   * Set when `strictVersionMode: off` auto-published the generation in the
   * same request. `activeVersion` names the activated bundle.
   */
  readonly published?: true
  readonly activeVersion?: number
  /** A refused auto-publish; the generation is persisted but not active. */
  readonly publishError?: { readonly code: string; readonly reason: string }
}

/**
 * The read-only registry catalogue the virtual-model routes are handed.
 *
 * Virtual models are registry data, not tenant data, so the console's screen
 * reads them from the loaded generation. The control package cannot import
 * `@aifudogs/gateway-registry` (the package graph forbids the edge), so the
 * composition root projects the registry into this shape. It is a read model
 * only: `VirtualModel`, `VirtualModelEntry` and `validateVirtualModels` stay the
 * registry's, and a write still goes through the registry publication port.
 */
export interface VirtualModelCataloguePort {
  /**
   * Every virtual model the loaded generation declares, in declaration order
   * (v3 name).
   *
   * Optional only so a composition root that still projects the v2 `groups`
   * field type-checks during the one-release alias window; the route reads both
   * through one helper, and a port that declares neither is a named `501`.
   */
  readonly virtualModels?: readonly {
    /** A lower-case, slash-free id unique in the first-segment namespace. */
    readonly id: string
    /** The ordered entries; at least one. */
    readonly models: readonly {
      /** The gateway model id. */
      readonly model: string
      /** The providers to try, in admin order; omitted means every target. */
      readonly providers?: readonly string[]
    }[]
    /** How the VM address selects its first model; defaults to `disabled`. */
    readonly upstreamRouting?: { readonly strategy?: 'disabled' | 'round_robin' }
    /** The emergency stop; a disabled VM refuses at request time. */
    readonly disabled?: boolean
    /** The pair-attempt cap, 1..10. */
    readonly maxAttempts?: number
  }[]
  /** @deprecated Alias of {@link virtualModels}; accepted for one release. */
  readonly groups?: readonly {
    readonly id: string
    readonly models: readonly {
      readonly model: string
      readonly providers?: readonly string[]
    }[]
    readonly upstreamRouting?: { readonly strategy?: 'disabled' | 'round_robin' }
    readonly disabled?: boolean
    readonly maxAttempts?: number
  }[]
  /** Every model and the providers that serve it, in registry order. */
  readonly models: readonly {
    /** The gateway model id. */
    readonly id: string
    /** Where the model is served. */
    readonly targets: readonly { readonly provider: string }[]
    /**
     * What the model can do (`chat`, `embedding`, `rerank`, …).
     *
     * The routes need it to answer whether a key's remaining pairs can still
     * perform the operations it grants, without importing the registry's
     * `ModelCapability` union. The composition root's
     * `LoadedRegistry` already carries it on every descriptor.
     */
    readonly capabilities: readonly string[]
  }[]
}

/** @deprecated Use {@link VirtualModelCataloguePort}; kept for one release. */
export type GroupCataloguePort = VirtualModelCataloguePort

/**
 * The registry bundle format the control plane requires a publisher to return.
 *
 * Kept in step with `REGISTRY_BUNDLE_FORMAT` in `@aifudogs/gateway-registry`.
 * The control package deliberately does not depend on that package (the edge
 * would put routing types on the admin API), so the number is restated rather
 * than imported; a mismatch surfaces as a refused publish, not a silent swap.
 * Format 3 is the virtual-model payload: `groups` became
 * `virtualModels`, and a format-2 consumer must refuse it whole.
 */
const REGISTRY_BUNDLE_FORMAT = 3

/**
 * The control plane's registry snapshot/publish seam.
 *
 * A composition implements `publish` with `buildRegistryDocument` and persists
 * the returned unsigned generation with its content digest. Registry signing
 * is gone: the gateway config bundle envelope is the only distributed
 * signature, so the port holds no key and the API never accepts one from a
 * request. `current` must restore the authoritative last snapshot across
 * restarts, and `publish` must atomically reject a generation that is no
 * longer current+1 when multiple control-plane instances exist. The API
 * serializes calls in-process and assigns the next generation; the port owns
 * the cross-instance atomic snapshot replacement.
 */
export interface RegistryPublicationPort {
  /** The currently published unsigned generation, or none before the first publish. */
  current(): RegistryPublishedSnapshot | undefined
  /** Validate and atomically publish the requested generation. */
  publish(
    source: RegistryPublicationSource,
    actor?: string,
  ): RegistryPublishedSnapshot | Promise<RegistryPublishedSnapshot>
}

/**
 * The authoring draft of the registry — the console's Direct models table.
 *
 * A draft is deliberately **unvalidated**: an operator may save a half-edited
 * model and continue later. The port stores the models as authoring data and
 * only a publish runs `buildRegistryDocument`. `updatedAt` is the per-model time
 * the draft last changed that model, so a reload shows the same "Update time"
 * column and can tell an edited row (`drafted`) from an untouched one.
 */
export interface RegistryDraftSnapshot {
  /** The models exactly as the console sent them. */
  readonly models: readonly unknown[]
  /** When the draft was last saved, ISO-8601. */
  readonly savedAt: string
  /** Model id → the time the draft last changed that model. */
  readonly updatedAt: Readonly<Record<string, string>>
}

/**
 * Durable storage for the registry authoring draft.
 *
 * The writing browser computes which ids it touched; the port stamps those and
 * keeps the previous time for every untouched model. A publish clears the
 * draft because the generation is then the truth. Without this port the draft
 * routes answer `501 not_configured` and the console keeps its edits in memory
 * only, never pretending they were saved.
 */
export interface RegistryDraftPort {
  /** The saved draft, or `undefined` when none has been written. */
  read(): Promise<RegistryDraftSnapshot | undefined> | RegistryDraftSnapshot | undefined
  /** Replace the draft; returns the stored snapshot with its update times. */
  save(models: readonly unknown[], changed: readonly string[], actor: string): Promise<RegistryDraftSnapshot>
  /** Drop the draft after a publish, or on an operator reset. */
  clear(): Promise<void> | void
}

/** One virtual model of the read-only catalogue. */
export type CatalogueVirtualModel = NonNullable<VirtualModelCataloguePort['virtualModels']>[number]

/** @deprecated Use {@link CatalogueVirtualModel}; kept for one release. */
export type CatalogueGroup = CatalogueVirtualModel

/** One model of the read-only catalogue, with the capabilities the guards read. */
export type CatalogueModel = VirtualModelCataloguePort['models'][number]

/** A key's four entitlement lists, as the virtual-model impact reads them. */
export interface VirtualModelImpactKeyRecord {
  /** The key id. */
  readonly keyId: string
  /** The direct refs, `<provider>/<model>`. */
  readonly models: readonly string[]
  /** The live virtual-model references, one slash-free id each. */
  readonly virtualModels: readonly string[]
  /** The operation grant, or `['All']`. */
  readonly operations: readonly string[]
}

/** @deprecated Use {@link VirtualModelImpactKeyRecord}; kept for one release. */
export type GroupImpactKeyRecord = VirtualModelImpactKeyRecord

/** The consequences of a candidate virtual-model set for one referencing key. */
export interface VirtualModelImpactKey {
  /** The key id. */
  readonly keyId: string
  /** How many pairs the key would still resolve to. */
  readonly pairsSize: number
  /** How many granted operations a remaining pair could still perform. */
  readonly operationsSize: number
  /** Direct refs this change drops because their pair leaves the catalogue. */
  readonly droppedDirectRefs: readonly string[]
}

/** @deprecated Use {@link VirtualModelImpactKey}; kept for one release. */
export type GroupImpactKey = VirtualModelImpactKey

/** One `(key, virtual model)` pair the change would leave without a pair or operation. */
export interface VirtualModelEmptiness {
  /** The key that holds the reference. */
  readonly keyId: string
  /** The changed virtual model. */
  readonly virtualModel: string
}

/**
 * The consequences of a candidate virtual-model set for the keys that reference
 * it.
 *
 * The total guard (`emptyModels`, `emptyOperations`) protects a key from having
 * no model at all; the per-VM guard (`emptyVirtualModelModels`,
 * `emptyVirtualModelOperations`) protects each referencing key's VM address
 * even when the key also holds direct pairs or another VM.
 */
export interface VirtualModelImpact {
  /** How many keys reference one of the changed virtual models. */
  readonly referencingKeys: number
  /** One row per referencing key. */
  readonly keys: readonly VirtualModelImpactKey[]
  /** Keys that would have no pair at all (the total `|M|` guard). */
  readonly emptyModels: readonly string[]
  /** Keys whose remaining pairs support none of their pair-scoped operations. */
  readonly emptyOperations: readonly string[]
  /** `(key, VM)` rows whose VM ref would resolve to no pair (the per-VM guard). */
  readonly emptyVirtualModelModels: readonly VirtualModelEmptiness[]
  /** `(key, VM)` rows whose VM ref would keep no operation the key can perform. */
  readonly emptyVirtualModelOperations: readonly VirtualModelEmptiness[]
}

/** @deprecated Use {@link VirtualModelImpact}; kept for one release. */
export type GroupImpact = VirtualModelImpact

/** One changed virtual model, as one referencing key sees it. */
export interface VirtualModelKeyState {
  /** The virtual-model id, folded. */
  readonly id: string
  /** The pairs the VM granted this key before the change. */
  readonly pairsBefore: readonly string[]
  /** The pairs the VM would grant this key after the change. */
  readonly pairsAfter: readonly string[]
  /** The key's pair-scoped operations the VM's pairs supported before. */
  readonly operationsBefore: readonly string[]
  /** The key's pair-scoped operations the VM's pairs would support after. */
  readonly operationsAfter: readonly string[]
}

/**
 * One key's before/after view, and the primitive both the preview and the
 * write are built from.
 *
 * The aggregate {@link VirtualModelImpact} is folded from these rows, so the
 * numbers a preview reports and the numbers a write refuses on cannot disagree.
 */
export interface VirtualModelKeyConsequences {
  /** The key id. */
  readonly keyId: string
  /** The direct refs the key stores, unchanged (a direct ref is never mutated). */
  readonly models: readonly string[]
  /** The virtual-model refs the key stores, unchanged (a ref is live). */
  readonly virtualModels: readonly string[]
  /** The operations the key grants, as stored. */
  readonly operations: readonly string[]
  /** The pairs the key resolved to before the change. */
  readonly pairsBefore: readonly string[]
  /** The pairs the key would resolve to after the change. */
  readonly pairsAfter: readonly string[]
  /** The pair-scoped operations a pair could perform before the change. */
  readonly operationsBefore: readonly string[]
  /** The pair-scoped operations a remaining pair could still perform after. */
  readonly operationsAfter: readonly string[]
  /** Direct refs the change drops, because their pair leaves the catalogue. */
  readonly droppedDirectRefs: readonly string[]
  /** Whether the key references one of the changed virtual models. */
  readonly referencesChanged: boolean
  /** The changed virtual models this key references, one state each. */
  readonly virtualModelsAfter: readonly VirtualModelKeyState[]
}

/** @deprecated Use {@link VirtualModelKeyConsequences}; kept for one release. */
export type GroupKeyConsequences = VirtualModelKeyConsequences

/** The input both halves of the virtual-model guard read. */
export interface VirtualModelImpactInput {
  /** Every key record of the tenant; the function selects the affected ones. */
  readonly keys: readonly VirtualModelImpactKeyRecord[]
  /** The candidate catalogue: the VMs as they would stand after the write. */
  readonly virtualModels?: readonly CatalogueVirtualModel[]
  /** @deprecated Alias of {@link virtualModels}; accepted for one release. */
  readonly groups?: readonly CatalogueVirtualModel[]
  /** The models the candidate generation declares, with their capabilities. */
  readonly models: readonly CatalogueModel[]
  /** The virtual-model ids the write changes or removes. */
  readonly changed: readonly string[]
  /**
   * The catalogue as it stands before the write.
   *
   * Defaults to {@link VirtualModelImpactInput.virtualModels}, which reports
   * "nothing changed" — the shape a read of the live VM wants. A write always
   * passes the live generation, so a ref the write drops can be told apart from
   * one that was already outside the ceiling.
   */
  readonly previousVirtualModels?: readonly CatalogueVirtualModel[]
  /** @deprecated Alias of {@link previousVirtualModels}; accepted for one release. */
  readonly previousGroups?: readonly CatalogueVirtualModel[]
}

/** @deprecated Use {@link VirtualModelImpactInput}; kept for one release. */
export type GroupImpactInput = VirtualModelImpactInput

/**
 * The per-key consequences of a candidate virtual-model set.
 *
 * This is a pure function of the key records and the two catalogues; it writes
 * nothing, and it is the one place the empty-key questions are answered.
 *
 * - **The ceiling is live.** A direct ref counts only while its pair
 *   appears in the candidate catalogue. A ref the change drops is *reported* in
 *   `droppedDirectRefs`, never rewritten: the key record is left alone and
 *   resolves correctly against the next generation.
 * - **Virtual-model refs are live.** They expand from the candidate VMs, so an
 *   edit changes every referencing key without a key write. A key holding only
 *   a direct pair inside the VM is **not** a referencing key.
 * - **Affected** means one of: the key references a changed VM, or its pair
 *   set or operation set moves. A legacy key that was already empty is not
 *   "affected", which is what lets an operator repair a VM instead of being
 *   trapped by a pre-existing defect.
 *
 * The expansion itself comes from {@link ./entitlement.ts} — the one
 * implementation the key service's validation and the migration read as well —
 * so a preview cannot disagree with the commit it precedes, nor with the
 * validation that admits the write.
 * @param input - the key records, the candidate catalogue, and the changed ids.
 * @returns one row per affected key, in key-id order.
 */
export function virtualModelConsequences(input: VirtualModelImpactInput): readonly VirtualModelKeyConsequences[] {
  const models = new Map<string, CapabilityModel>(input.models.map(model => [model.id, model]))
  const changed = new Set(input.changed.map(id => id.trim().toLowerCase()))
  const candidate = input.virtualModels ?? input.groups ?? []
  const previous = input.previousVirtualModels ?? input.previousGroups ?? candidate

  // The two generations, each indexed once: the candidate the write would
  // publish, and the live one it replaces.
  const after = catalogueFacts({ virtualModels: candidate, models: input.models })
  const before = catalogueFacts({ virtualModels: previous, models: input.models })

  const rows: VirtualModelKeyConsequences[] = []
  for (const record of input.keys) {
    const refs = { models: record.models, virtualModels: record.virtualModels }
    const referencesChanged = record.virtualModels.some(id => changed.has(id.trim().toLowerCase()))
    const expansionBefore = effectiveEntitlement(refs, before)
    const expansionAfter = effectiveEntitlement(refs, after)
    const pairsBefore = expansionBefore.pairs
    const pairsAfter = expansionAfter.pairs
    // The operation half of the coverage guard: a key that names only
    // key-scoped operations is vacuous and is not blamed for a model change.
    const operationsBefore = operationCoverage(record.operations, pairsBefore, models).supported
    const operationsAfter = operationCoverage(record.operations, pairsAfter, models).supported
    // A ref the change drops: the live catalogue carried it, the candidate
    // does not. A ref neither carries was already outside the ceiling, so it
    // is not this change's doing.
    const droppedDirectRefs = record.models.filter(ref => before.ceiling.has(ref) && !after.ceiling.has(ref))
    // The per-VM guard: each changed VM this key holds the ref for
    // must keep a pair and an operation from that VM — the key's total is not
    // a substitute.
    const virtualModelsAfter: VirtualModelKeyState[] = []
    if (referencesChanged) {
      for (const id of record.virtualModels) {
        const folded = id.trim().toLowerCase()
        if (!changed.has(folded)) continue
        const vmPairsBefore = before.virtualModelPairs.get(folded) ?? new Set<string>()
        const vmPairsAfter = after.virtualModelPairs.get(folded) ?? new Set<string>()
        virtualModelsAfter.push({
          id: folded,
          pairsBefore: [...vmPairsBefore].sort(),
          pairsAfter: [...vmPairsAfter].sort(),
          operationsBefore: operationCoverage(record.operations, vmPairsBefore, models).supported,
          operationsAfter: operationCoverage(record.operations, vmPairsAfter, models).supported,
        })
      }
    }
    const affected = referencesChanged
      || droppedDirectRefs.length > 0
      || pairsBefore.size !== pairsAfter.size
      || operationsBefore.length !== operationsAfter.length
    if (!affected) continue
    rows.push({
      keyId: record.keyId,
      models: record.models,
      virtualModels: record.virtualModels,
      operations: record.operations,
      pairsBefore: [...pairsBefore].sort(),
      pairsAfter: [...pairsAfter].sort(),
      operationsBefore,
      operationsAfter,
      droppedDirectRefs,
      referencesChanged,
      virtualModelsAfter,
    })
  }
  return rows
}

/** @deprecated Use {@link virtualModelConsequences}; kept for one release. */
export const groupConsequences = virtualModelConsequences

/**
 * Fold {@link virtualModelConsequences} into the aggregate a route refuses on.
 *
 * The empty sets name only keys this change would *newly* empty: a key that was
 * already empty is shown in `keys` (so the operator sees it) but does not block
 * a repair that would otherwise be refused forever.
 * @param input - the key records, the candidate catalogue, and the changed ids.
 * @returns the referencing-key count, one row per referencing key, and the
 * empty sets the write is refused on.
 */
export function virtualModelImpact(input: VirtualModelImpactInput): VirtualModelImpact {
  return impactOfConsequences(virtualModelConsequences(input))
}

/** @deprecated Use {@link virtualModelImpact}; kept for one release. */
export const groupImpact = virtualModelImpact

/**
 * Fold per-key consequences into the aggregate a route refuses on.
 *
 * Split from {@link virtualModelImpact} so a route that already needs the
 * per-key rows (the impact preview) does not compute them twice.
 * @param rows - the rows {@link virtualModelConsequences} returned.
 * @returns the aggregate.
 */
export function impactOfConsequences(rows: readonly VirtualModelKeyConsequences[]): VirtualModelImpact {
  const referencing = rows.filter(row => row.referencesChanged)
  return {
    referencingKeys: referencing.length,
    keys: referencing.map(row => ({
      keyId: row.keyId,
      pairsSize: row.pairsAfter.length,
      operationsSize: row.operationsAfter.length,
      droppedDirectRefs: row.droppedDirectRefs,
    })),
    emptyModels: rows.filter(row => row.pairsBefore.length > 0 && row.pairsAfter.length === 0).map(row => row.keyId),
    emptyOperations: rows
      .filter(row => row.operationsBefore.length > 0 && row.operationsAfter.length === 0)
      .map(row => row.keyId),
    emptyVirtualModelModels: rows.flatMap(row => row.virtualModelsAfter
      .filter(state => state.pairsBefore.length > 0 && state.pairsAfter.length === 0)
      .map(state => ({ keyId: row.keyId, virtualModel: state.id }))),
    emptyVirtualModelOperations: rows.flatMap(row => row.virtualModelsAfter
      .filter(state => state.pairsAfter.length > 0
        && state.operationsBefore.length > 0
        && state.operationsAfter.length === 0)
      .map(state => ({ keyId: row.keyId, virtualModel: state.id }))),
  }
}

/** The context a route handler receives. */
export interface RouteContext {
  /** The request id. */
  readonly requestId: string
  /** The caller. */
  readonly subject: Subject
  /** The resolved resource the call touches. */
  readonly resource: Resource
  /** The tenant. */
  readonly tenant: TenantScope
  /** The body. */
  readonly body: unknown
  /** The decoded query parameters, as the transport supplied them. */
  readonly query?: Readonly<Record<string, string>>
}

/** One route. */
interface Route {
  readonly method: ApiRequest['method']
  readonly path: RegExp
  /** The path template, e.g. `/admin/org/departments`, for the test table. */
  readonly template: string
  readonly action: Action
  readonly kind: ResourceKind
  /** The capture-group index of `:id`, or -1 for a collection route. */
  readonly captureIndex: number
  /**
   * Set on a retired path: the collection it was replaced by, and whether the
   * route is an item route (whose replacement keeps the id).
   *
   * A retired route answers `410 gone` before authentication: the path is gone,
   * not the caller's authority over it, and an old client must be told what
   * replaced it rather than that it forgot a token.
   */
  readonly retired?: { readonly collection: string; readonly item: boolean }
  /**
   * Emit this event, with the handler's result as its data, instead of the
   * generic `admin.changed` mutation notice. High-frequency machine publishes
   * use it so a telemetry tick is not a refetch of every console query.
   */
  readonly event?: string
  /**
   * High-frequency machine routes opt out of the admin audit trail. Default
   * true: an operator action must still name its actor and target.
   */
  readonly auditable?: boolean
  /**
   * Name the resource a write actually touched in the audit trail.
   *
   * Collection routes resolve to the caller's organization, which is the
   * authority scope, not the row the operator created. A mutation that names
   * a stable resource (`budget_limit:<id>`, `rate_limit:<id>`, …) overrides it
   * so the trail distinguishes a limit write from a tag write. A handler
   * result may carry a server-generated id; a body may carry a caller id.
   */
  readonly auditTarget?: (args: string[], body: unknown, result?: unknown) => string | undefined
  readonly handler: (context: RouteContext, args: string[], body: unknown) => Promise<unknown>
}

/** The price fields the advisor needs, read off an untyped registry model. */
interface CachePriceShape {
  readonly inputPer1k: number
  readonly cacheReadPer1k?: number
  readonly cacheWritePer1k?: number
  readonly cacheWrite5mPer1k?: number
}

/**
 * Read a model's cache-relevant prices.
 * @param model - one entry of the registry bundle's untyped `models` array.
 * @returns the fields, or `undefined` when the card cannot price a cache.
 */
function cachePriceOf(model: unknown): CachePriceShape | undefined {
  if (typeof model !== 'object' || model === null) return undefined
  const pricing = (model as { pricing?: unknown }).pricing
  if (typeof pricing !== 'object' || pricing === null) return undefined
  const fields = pricing as Record<string, unknown>
  if (typeof fields.inputPer1k !== 'number' || fields.inputPer1k <= 0) return undefined
  const optional = (key: string): number | undefined => (typeof fields[key] === 'number' ? fields[key] as number : undefined)
  const read = optional('cacheReadPer1k')
  const write = optional('cacheWritePer1k')
  const write5m = optional('cacheWrite5mPer1k')
  return {
    inputPer1k: fields.inputPer1k,
    ...(read !== undefined ? { cacheReadPer1k: read } : {}),
    ...(write !== undefined ? { cacheWritePer1k: write } : {}),
    ...(write5m !== undefined ? { cacheWrite5mPer1k: write5m } : {}),
  }
}

/**
 * The path of a route, for the table.
 *
 * `captureToken` is the parameter that names the authorization resource. Most
 * routes use `:id`; the bundle routes use `:v` (a version number), so the token
 * is configurable rather than hard-coded. A route with no such token names the
 * caller's own organization as its resource.
 */
function route(method: ApiRequest['method'], path: string, captureToken = ':id'): { method: ApiRequest['method']; path: RegExp; template: string; captureIndex: number } {
  const tokens = path.split('/')
  const idTokenIndex = tokens.indexOf(captureToken)
  // A path's capture groups correspond to its parameter tokens, in order; the
  // capture index of the resource token is how many parameter tokens precede
  // it. A route whose only parameter is a `:kind` resolves no resource id, so
  // it names the caller's own organization.
  const captureIndex = idTokenIndex < 0 ? -1 : tokens.slice(0, idTokenIndex).filter(token => token.startsWith(':')).length
  const pattern = tokens.map(token => (token.startsWith(':') ? '([^/]+)' : token)).join('/')
  return { method, path: new RegExp(`^${pattern}/?$`), template: path, captureIndex }
}

/**
 * Build the stable audit target of a budget-family write.
 *
 * A POST names the id in its body (or the generated id in the handler result);
 * an item route names the captured id. The prefix makes the trail say *which*
 * budget fact moved, rather than recording only the caller's org on every
 * collection write.
 */
function budgetAuditTarget(prefix: 'budget_limit' | 'rate_limit' | 'budget_tag') {
  return (args: string[], body: unknown, result?: unknown): string => {
    const generated = (result as { id?: unknown } | undefined)?.id
    const supplied = (body as { id?: unknown } | undefined)?.id
    const id = [generated, supplied, args[0]].find(value => typeof value === 'string' && value.length > 0)
    return `${prefix}:${id ?? ''}`
  }
}

/** The content surfaces a custom guardrail rule may guard; `all` means both. */
export type GuardrailRuleSurface = 'egressGuard' | 'streamChunk' | 'all'

/**
 * One operator-authored rule in the `guardrail` policy document.
 *
 * `match` is a literal substring, not a regular expression: a caller-defined
 * sentinel is data, and a rule file must never become a route to a
 * catastrophic-pattern denial of service. The rule travels in the signed
 * policy document next to the category modes, so an existing mode matrix keeps
 * governing the built-in detectors while this rule adds one named decision.
 */
export interface GuardrailCustomRule {
  /** Stable id; it reaches the Egress record and the decision metrics. */
  readonly id: string
  /** Where the match is enforced. */
  readonly surface: GuardrailRuleSurface
  /** Literal text that fires the rule. */
  readonly match: string
  /** The mode to apply when it fires; the mode grammar stays the one truth. */
  readonly action: GuardrailMode
  /** A stored but disabled rule is kept visible rather than silently dropped. */
  readonly enabled: boolean
  /** Detector family the decision is attributed to, for the mode matrix. */
  readonly category: string
  /** Operator-facing description. */
  readonly description?: string
}

/** The maximum number of custom rules one policy may carry. */
const MAX_CUSTOM_GUARDRAIL_RULES = 64
/** A namespaced rule id; one segment is accepted for a local sentinel rule. */
const CUSTOM_RULE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/

/** The flat guardrail policy fields a `PUT /admin/guardrail` may carry. */
const GUARDRAIL_POLICY_KEYS: ReadonlySet<string> = new Set([
  'mode', 'categories', 'tenants', 'reasoning', 'windowSize', 'rules',
])

/** The resource envelope `GET /admin/guardrail` returns and `PUT` accepts. */
const GUARDRAIL_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['orgId', 'policy'])

/**
 * Validate the `rules[]` half of a guardrail policy write.
 *
 * Absent means "keep the existing rules" (handled by the caller); an explicit
 * empty array clears them. A malformed rule refuses the whole write, so a
 * policy cannot claim a control that the data plane could never enforce.
 * @param value - the candidate from the request body or the stored policy.
 * @returns the normalized rules.
 * @throws {GatewayError} `invalid_request` naming the offending field.
 */
export function normalizeGuardrailRules(value: unknown): readonly GuardrailCustomRule[] {
  if (!Array.isArray(value)) {
    throw new GatewayError('invalid_request', 'guardrail rules must be an array', { field: 'rules' })
  }
  if (value.length > MAX_CUSTOM_GUARDRAIL_RULES) {
    throw new GatewayError('invalid_request', `at most ${MAX_CUSTOM_GUARDRAIL_RULES} guardrail rules may be stored`, { field: 'rules' })
  }
  const shipped = new Set(DEFAULT_RULE_PACK.map(rule => rule.id))
  const seen = new Set<string>()
  return value.map((candidate, index) => {
    const at = `rules[${index}]`
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new GatewayError('invalid_request', `${at} must be an object`, { field: at })
    }
    const rule = candidate as Record<string, unknown>
    const id = rule.id
    if (typeof id !== 'string' || id.length === 0 || id.length > 120 || !CUSTOM_RULE_ID.test(id)) {
      throw new GatewayError('invalid_request', `${at}.id must be a lowercase rule id such as e2e.block-me`, { field: `${at}.id` })
    }
    if (shipped.has(id) || seen.has(id)) {
      throw new GatewayError('invalid_request', `${at}.id duplicates a rule id`, { field: `${at}.id` })
    }
    seen.add(id)
    const match = rule.match
    if (typeof match !== 'string' || match.length === 0 || match.length > 4096) {
      throw new GatewayError('invalid_request', `${at}.match must be non-empty literal text of at most 4096 characters`, { field: `${at}.match` })
    }
    const surface = rule.surface === undefined ? 'egressGuard' : rule.surface
    if (surface !== 'egressGuard' && surface !== 'streamChunk' && surface !== 'all') {
      throw new GatewayError('invalid_request', `${at}.surface must be egressGuard, streamChunk, or all`, { field: `${at}.surface` })
    }
    // Reuse the policy validator so a retired mode (`redact`, `block-and-review`)
    // is refused with the same named error on a rule as on a category.
    let action: GuardrailMode
    try {
      action = normalizeGuardrailPolicy({ mode: rule.action }).mode ?? 'monitor'
    } catch (error) {
      throw new GatewayError('invalid_request', `${at}.action: ${error instanceof Error ? error.message : String(error)}`, { field: `${at}.action` })
    }
    const category = rule.category === undefined ? 'custom' : rule.category
    if (!isGuardrailCategory(category)) {
      throw new GatewayError('invalid_request', `${at}.category must be a detector family name`, { field: `${at}.category` })
    }
    const enabled = rule.enabled === undefined ? true : rule.enabled
    if (typeof enabled !== 'boolean') {
      throw new GatewayError('invalid_request', `${at}.enabled must be a boolean`, { field: `${at}.enabled` })
    }
    if (rule.description !== undefined && (typeof rule.description !== 'string' || rule.description.length > 240)) {
      throw new GatewayError('invalid_request', `${at}.description must be text of at most 240 characters`, { field: `${at}.description` })
    }
    return {
      id,
      surface,
      match,
      action,
      enabled,
      category,
      ...(typeof rule.description === 'string' ? { description: rule.description } : {}),
    }
  })
}

/**
 * Read a list of strings from a request body.
 *
 * A field that is not a list of strings is refused by the caller; the
 * helper answers `undefined` rather than coercing, because a coerced value
 * would change what the request meant.
 * @param value - the candidate.
 * @returns the strings, or `undefined` when the value is not a list of them.
 */
function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: string[] = []
  for (const entry of value as readonly unknown[]) {
    if (typeof entry !== 'string') return undefined
    entries.push(entry)
  }
  return entries
}

/** Parse an invoice body: a non-empty array of SKU/token cost lines. */
function parseInvoiceLines(value: unknown): readonly InvoiceLine[] {
  if (!Array.isArray(value) || value.length === 0) throw new GatewayError('invalid_request', 'an invoice needs one or more lines')
  return value.map((line, index) => {
    const entry = line as { skuId?: unknown; costMicros?: unknown }
    if (typeof entry?.skuId !== 'string' || entry.skuId.length === 0) {
      throw new GatewayError('invalid_request', `invoice line ${index + 1} needs a skuId`)
    }
    if (typeof entry.costMicros !== 'number' || !Number.isSafeInteger(entry.costMicros) || entry.costMicros < 0) {
      throw new GatewayError('invalid_request', `invoice line ${index + 1} needs a non-negative integer costMicros`)
    }
    return { skuId: entry.skuId, costMicros: entry.costMicros }
  })
}

/**
 * Read the live budget counters a data plane attached to its catalog report.
 *
 * A malformed or stale-shaped field is ignored rather than echoed to the
 * console: the ledger roll-up stays the honest fallback.
 */
function liveBudgetConsumptionOf(catalog: unknown): {
  readonly computedAt: string
  readonly timezone: string
  readonly source: 'live'
  readonly entries: readonly {
    readonly targetKind: 'unit' | 'budget_tag' | 'key' | 'principal'
    readonly targetId: string
    readonly window: '5hour' | 'daily' | 'weekly' | 'monthly'
    readonly windowStart: string
    readonly spentMicros: number
    readonly requests: number
  }[]
} | undefined {
  if (catalog === null || typeof catalog !== 'object') return undefined
  const reported = (catalog as Record<string, unknown>)['budgetConsumption']
  if (reported === null || typeof reported !== 'object') return undefined
  const value = reported as Record<string, unknown>
  if (value['source'] !== 'live'
    || typeof value['computedAt'] !== 'string'
    || typeof value['timezone'] !== 'string'
    || !Array.isArray(value['entries'])) return undefined
  const entries = []
  for (const raw of value['entries']) {
    if (raw === null || typeof raw !== 'object') return undefined
    const entry = raw as Record<string, unknown>
    if (typeof entry['targetId'] !== 'string'
      || typeof entry['windowStart'] !== 'string'
      || typeof entry['spentMicros'] !== 'number'
      || !Number.isFinite(entry['spentMicros'])
      || typeof entry['requests'] !== 'number') return undefined
    entries.push({
      targetKind: entry['targetKind'] as 'unit' | 'budget_tag' | 'key' | 'principal',
      targetId: entry['targetId'],
      window: entry['window'] as '5hour' | 'daily' | 'weekly' | 'monthly',
      windowStart: entry['windowStart'],
      spentMicros: entry['spentMicros'],
      requests: entry['requests'],
    })
  }
  return { computedAt: value['computedAt'], timezone: value['timezone'], source: 'live', entries }
}

/** Parse a `YYYY-MM` period. */
function parsePeriod(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}$/.test(value)) {
    throw new GatewayError('invalid_request', 'a reconciliation needs a YYYY-MM period')
  }
  return value
}

/**
 * Parse and bound a registry **draft** save.
 *
 * A draft is not a publish: the registry's semantic rules must not run here, or
 * a half-edited model could never be saved. Only the shape the screen relies on
 * is checked — a bounded list of objects, each with a non-empty string id — so a
 * malformed body is a named `invalid_request` rather than an unreadable row that
 * breaks the table on the next reload.
 */
function registryDraftSave(value: unknown): {
  readonly models: readonly unknown[]
  readonly changed: readonly string[]
} {
  rejectSigningMaterial(value)
  const body = recordOf(value, 'a registry draft save needs an object')
  onlyKeys(body, ['models', 'changed'], 'registry draft save')
  const models = body['models']
  if (!Array.isArray(models)) {
    throw new GatewayError('invalid_request', 'a registry draft save needs a models list')
  }
  if (models.length > 5_000) {
    throw new GatewayError('invalid_request', 'a registry draft carries at most 5000 models')
  }
  for (const [index, entry] of models.entries()) {
    const model = recordOf(entry, `draft model ${index + 1} must be an object`)
    if (typeof model['id'] !== 'string' || model['id'].trim().length === 0) {
      throw new GatewayError('invalid_request', `draft model ${index + 1} needs a non-empty id`)
    }
    if (model['targets'] !== undefined && !Array.isArray(model['targets'])) {
      throw new GatewayError('invalid_request', `draft model "${model['id']}" has a non-list targets`)
    }
  }
  const changed = body['changed'] ?? []
  if (!Array.isArray(changed) || changed.some(id => typeof id !== 'string')) {
    throw new GatewayError('invalid_request', 'a registry draft save changed list must be a list of model ids')
  }
  return { models, changed }
}

/** Parse and whitelist the registry request so a caller cannot supply key material. */
function registryCandidate(value: unknown): {
  readonly providers: readonly unknown[]
  readonly models: readonly unknown[]
  readonly virtualModels: readonly unknown[]
} {
  rejectSigningMaterial(value)
  const body = recordOf(value, 'a registry publish needs an object')
  onlyKeys(body, ['providers', 'models', 'virtualModels', 'groups'], 'registry publish')
  if (!Array.isArray(body['providers']) || !Array.isArray(body['models']) || body['models'].length === 0) {
    throw new GatewayError('invalid_request', 'a registry publish needs providers and at least one model')
  }
  if (body['virtualModels'] !== undefined && body['groups'] !== undefined) {
    throw new GatewayError(
      'invalid_request',
      'a registry publish names both "virtualModels" and its deprecated alias "groups"; name only "virtualModels"',
    )
  }

  const providers = body['providers'].map((value, index) => {
    const provider = recordOf(value, `provider ${index + 1} must be an object`)
    onlyKeys(provider, ['id', 'protocol', 'baseUrl', 'credentialRef', 'region'], `provider ${index + 1}`)
    if (typeof provider['id'] !== 'string' || provider['id'].trim().length === 0) {
      throw new GatewayError('invalid_request', `provider ${index + 1} needs an id`)
    }
    if (provider['protocol'] !== 'openai') throw new GatewayError('invalid_request', `provider "${provider['id']}" needs protocol "openai"`)
    if (typeof provider['baseUrl'] !== 'string' || provider['baseUrl'].trim().length === 0) {
      throw new GatewayError('invalid_request', `provider "${provider['id']}" needs a baseUrl`)
    }
    let endpoint: URL
    try {
      endpoint = new URL(provider['baseUrl'])
    } catch {
      throw new GatewayError('invalid_request', `provider "${provider['id']}" needs a valid HTTP(S) baseUrl`)
    }
    if ((endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:')
      || endpoint.username.length > 0 || endpoint.password.length > 0 || endpoint.hash.length > 0 || endpoint.search.length > 0) {
      throw new GatewayError('invalid_request', `provider "${provider['id']}" needs a credential-free HTTP(S) baseUrl`)
    }
    if (typeof provider['credentialRef'] !== 'string' || provider['credentialRef'].trim().length === 0) {
      throw new GatewayError('invalid_request', `provider "${provider['id']}" needs a credentialRef (a secret reference, not a secret)`)
    }
    if (provider['region'] !== undefined && typeof provider['region'] !== 'string') {
      throw new GatewayError('invalid_request', `provider "${provider['id']}" has an invalid region`)
    }
    return provider
  })

  const models = body['models'].map((value, index) => {
    const model = recordOf(value, `model ${index + 1} must be an object`)
    onlyKeys(model, [
      'id', 'canonicalId', 'capabilities', 'tenants', 'tiers', 'targets', 'pricing', 'priceSource',
      'availableFrom', 'availableUntil', 'latencyMs', 'cache', 'notes',
    ], `model ${index + 1}`)
    if (Array.isArray(model['targets'])) {
      for (const [targetIndex, value] of model['targets'].entries()) {
        const target = recordOf(value, `model ${index + 1} target ${targetIndex + 1} must be an object`)
        onlyKeys(target, ['provider', 'model', 'snapshot', 'region', 'weight', 'health'], `model ${index + 1} target ${targetIndex + 1}`)
        if (target['health'] !== undefined && target['health'] !== null && typeof target['health'] === 'object' && !Array.isArray(target['health'])) {
          onlyKeys(target['health'] as Record<string, unknown>, ['state', 'inFlight', 'observedAt'], `model ${index + 1} target ${targetIndex + 1} health`)
        }
      }
    }
    let descriptor = model
    if (model['pricing'] !== undefined && model['pricing'] !== null && typeof model['pricing'] === 'object' && !Array.isArray(model['pricing'])) {
      const pricing = model['pricing'] as Record<string, unknown>
      // The console edits per 1M; the signed registry stores the form the
      // operator authored. Fold back here so a per-1K file is byte-stable and a
      // per-1M file keeps its `unit` + `rates` block.
      onlyKeys(pricing, PUBLISH_PRICING_KEYS, `model ${index + 1} pricing`)
      if (Array.isArray(pricing['tiers'])) {
        for (const [tierIndex, value] of pricing['tiers'].entries()) {
          const tier = recordOf(value, `model ${index + 1} pricing tier ${tierIndex + 1} must be an object`)
          onlyKeys(tier, [
            'fromInputTokens', ...PUBLISH_PRICING_KEYS.filter(key => key !== 'authoredUnit'),
          ], `model ${index + 1} pricing tier ${tierIndex + 1}`)
        }
      }
      descriptor = { ...model, pricing: registryPricingFromConsole(pricing) }
    }
    if (model['cache'] !== undefined && model['cache'] !== null && typeof model['cache'] === 'object' && !Array.isArray(model['cache'])) {
      // The block rides the signed payload, so the publish route must accept it
      // and refuse a misspelled field here rather than at install time.
      onlyKeys(model['cache'] as Record<string, unknown>, ['minPrefixTokens', 'increment', 'style'], `model ${index + 1} cache`)
    }
    return descriptor
  })

  const virtualModels = registryVirtualModels(body['virtualModels'] ?? body['groups'])

  return { providers, models, virtualModels }
}

/**
 * Parse and whitelist the `virtualModels` list of a registry publish.
 *
 * Shape only: the registry's own `validateVirtualModels` is the semantic
 * authority (grammar, membership, provider references, `maxAttempts`,
 * `upstreamRouting`) and runs inside `buildRegistryBundle` before anything is
 * signed. This boundary refuses an unknown field, a non-object entry and a VM
 * with no model entries, so a typo is a `400 invalid_request` rather than a
 * field silently ignored.
 * @param value - the parsed `virtualModels` (or legacy `groups`) member, or `undefined`.
 * @returns the whitelisted virtual models; `[]` when the caller named none.
 */
function registryVirtualModels(value: unknown): readonly unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new GatewayError('invalid_request', 'a registry publish\'s virtualModels must be a list')
  }
  return value.map((candidate, index) => {
    const virtualModel = recordOf(candidate, `virtual model ${index + 1} must be an object`)
    onlyKeys(
      virtualModel,
      ['id', 'models', 'upstreamRouting', 'disabled', 'maxAttempts'],
      `virtual model ${index + 1}`,
    )
    if (typeof virtualModel['id'] !== 'string' || virtualModel['id'].trim().length === 0) {
      throw new GatewayError('invalid_request', `virtual model ${index + 1} needs an id`)
    }
    if (!Array.isArray(virtualModel['models']) || virtualModel['models'].length === 0) {
      throw new GatewayError(
        'invalid_request',
        `virtual model "${virtualModel['id']}" needs at least one model entry`,
      )
    }
    for (const [entryIndex, candidate] of virtualModel['models'].entries()) {
      const entry = recordOf(
        candidate,
        `virtual model "${virtualModel['id']}" model ${entryIndex + 1} must be an object`,
      )
      onlyKeys(entry, ['model', 'providers'], `virtual model "${virtualModel['id']}" model ${entryIndex + 1}`)
      if (typeof entry['model'] !== 'string' || entry['model'].trim().length === 0) {
        throw new GatewayError(
          'invalid_request',
          `virtual model "${virtualModel['id']}" model ${entryIndex + 1} needs a model id`,
        )
      }
      if (entry['providers'] !== undefined
        && (!Array.isArray(entry['providers']) || entry['providers'].some(provider => typeof provider !== 'string'))) {
        throw new GatewayError(
          'invalid_request',
          `virtual model "${virtualModel['id']}" model ${entryIndex + 1} needs a list of provider ids`,
        )
      }
    }
    if (virtualModel['upstreamRouting'] !== undefined) {
      const routing = recordOf(
        virtualModel['upstreamRouting'],
        `virtual model "${virtualModel['id']}" upstreamRouting must be an object`,
      )
      onlyKeys(routing, ['strategy'], `virtual model "${virtualModel['id']}" upstreamRouting`)
      if (routing['strategy'] !== undefined
        && routing['strategy'] !== 'disabled'
        && routing['strategy'] !== 'round_robin') {
        throw new GatewayError(
          'invalid_request',
          `virtual model "${virtualModel['id']}" names an unknown upstream-routing strategy; use "disabled" or "round_robin"`,
        )
      }
    }
    return virtualModel
  })
}

/**
 * Validate a provider-model discovery body with the registry publish rules for
 * a provider endpoint, narrowed to the one provider a discovery addresses. A
 * browser may name an endpoint and a credential *reference*, never a secret, a
 * query string or a userinfo.
 * @param value - the parsed request body.
 * @returns the validated, narrow input for the port.
 * @throws {GatewayError} `invalid_request` naming the offending field.
 */
function validateProviderDiscoveryInput(value: unknown): ProviderModelsDiscoveryInput {
  rejectSigningMaterial(value)
  const body = recordOf(value, 'provider discovery needs an object')
  onlyKeys(body, ['id', 'baseUrl', 'credentialRef'], 'provider discovery')
  if (typeof body['id'] !== 'string' || body['id'].trim().length === 0) {
    throw new GatewayError('invalid_request', 'provider discovery needs an id')
  }
  if (typeof body['baseUrl'] !== 'string' || body['baseUrl'].trim().length === 0) {
    throw new GatewayError('invalid_request', 'provider discovery needs a baseUrl')
  }
  let endpoint: URL
  try {
    endpoint = new URL(body['baseUrl'])
  } catch {
    throw new GatewayError('invalid_request', 'provider discovery needs a valid HTTP(S) baseUrl')
  }
  if ((endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:')
    || endpoint.username.length > 0 || endpoint.password.length > 0 || endpoint.hash.length > 0 || endpoint.search.length > 0) {
    throw new GatewayError('invalid_request', 'provider discovery needs a credential-free HTTP(S) baseUrl')
  }
  if (typeof body['credentialRef'] !== 'string' || body['credentialRef'].trim().length === 0) {
    throw new GatewayError('invalid_request', 'provider discovery needs a credentialRef (a secret reference, not a secret)')
  }
  return {
    id: body['id'],
    baseUrl: body['baseUrl'],
    credentialRef: body['credentialRef'],
  }
}

/**
 * Validate a provider-health probe body.
 *
 * Strictly one field: the provider **id**. A URL, a health path, a header or a
 * credential from the browser is refused here, before the port is even
 * consulted — the port resolves the id against the loaded registry.
 * @param value - the parsed request body.
 * @returns the narrow input for the port.
 * @throws {GatewayError} `invalid_request` naming the offending field.
 */
function validateProviderHealthInput(value: unknown): ProviderHealthInput {
  rejectSigningMaterial(value)
  const body = recordOf(value, 'provider health probe needs an object')
  onlyKeys(body, ['provider'], 'provider health probe')
  if (typeof body['provider'] !== 'string' || body['provider'].trim().length === 0) {
    throw new GatewayError('invalid_request', 'provider health probe needs a non-empty "provider"')
  }
  return { provider: body['provider'] }
}

/** Require an ordinary object. */
function recordOf(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new GatewayError('invalid_request', message)
  return value as Record<string, unknown>
}

/** Refuse unrecognized keys, including private-key or API-secret injection. */
function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).find(key => !allowed.includes(key))
  if (unknown !== undefined) throw new GatewayError('invalid_request', `${label} has unsupported field "${unknown}"`)
}

/** Refuse signing-key-shaped material anywhere in a parsed request body. */
function rejectSigningMaterial(value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) rejectSigningMaterial(entry)
    return
  }
  if (typeof value !== 'object' || value === null) return
  for (const [key, entry] of Object.entries(value)) {
    if (/^(?:private.?key|signing.?key)$/i.test(key)) {
      throw new GatewayError('invalid_request', 'the registry signing key is configured on the control plane and cannot be supplied in a request')
    }
    rejectSigningMaterial(entry)
  }
}

/**
 * Assert the target every budget write needs.
 *
 * The store validates too, but its refusal is a plain `Error` indistinguishable
 * from a database failure. Validating here keeps bad input a `400` and leaves
 * every store throw a genuine `500`.
 * @param body - the request body.
 * @param label - what the request creates, for the message.
 */
function assertBudgetTarget(body: Record<string, unknown> | undefined, label: string): void {
  if (!isBudgetTargetKind(body?.['targetKind'])) {
    throw new GatewayError('invalid_request', `${label} needs a known target kind`)
  }
  if (String(body?.['targetId'] ?? '').length === 0) {
    throw new GatewayError('invalid_request', `${label} needs a target id`)
  }
}

/** Assert a limit body before the store sees it. */
function assertBudgetLimitBody(body: Record<string, unknown> | undefined): void {
  assertBudgetTarget(body, 'a limit')
  if (!isBudgetWindow(body?.['window'])) {
    throw new GatewayError('invalid_request', 'a limit needs a known window')
  }
  const warn = typeof body?.['warnMicros'] === 'number' ? body['warnMicros'] : undefined
  const hard = typeof body?.['hardMicros'] === 'number' ? body['hardMicros'] : undefined
  if (warn === undefined && hard === undefined) {
    throw new GatewayError('invalid_request', 'a limit needs a warning or a hard threshold')
  }
  for (const value of [warn, hard]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new GatewayError('invalid_request', 'a budget threshold must be a non-negative integer of micros')
    }
  }
  if (warn !== undefined && hard !== undefined && warn >= hard) {
    throw new GatewayError('invalid_request', 'a warning threshold must be below the hard threshold')
  }
  const anchor = typeof body?.['anchorAt'] === 'string' ? body['anchorAt'] : undefined
  if (anchor !== undefined && Number.isNaN(Date.parse(anchor))) {
    throw new GatewayError('invalid_request', 'the anchor is not an ISO 8601 instant')
  }
}

/** Assert a rate-limit body before the store sees it. */
function assertRateLimitBody(body: Record<string, unknown> | undefined): void {
  assertBudgetTarget(body, 'a rate limit')
  const rpm = typeof body?.['rpm'] === 'number' ? body['rpm'] : undefined
  const tpm = typeof body?.['tpm'] === 'number' ? body['tpm'] : undefined
  for (const value of [rpm, tpm]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new GatewayError('invalid_request', 'an RPM or TPM limit must be a positive integer')
    }
  }
  if (rpm === undefined && tpm === undefined) {
    throw new GatewayError('invalid_request', 'a rate limit needs an RPM or a TPM value')
  }
}

/** Assert a budget-exception body before the store sees it. */
function assertBudgetExceptionBody(body: Record<string, unknown> | undefined): void {
  assertBudgetTarget(body, 'an exception')
  if (!isBudgetWindow(body?.['window'])) {
    throw new GatewayError('invalid_request', 'an exception needs a known window')
  }
  const extra = Number(body?.['extraMicros'] ?? 0)
  if (!Number.isSafeInteger(extra) || extra <= 0) {
    throw new GatewayError('invalid_request', 'an exception needs a positive amount of micros')
  }
  const expiresAt = String(body?.['expiresAt'] ?? '')
  if (Number.isNaN(Date.parse(expiresAt))) {
    throw new GatewayError('invalid_request', 'an exception needs an ISO 8601 expiry')
  }
}

/**
 * A stable fingerprint of a snapshot's budget content.
 *
 * The store stamps `compiledAt` with a fresh clock reading on every load and
 * the HMAC covers that timestamp, so two reads of the same generation carry
 * different raw signatures. Operators need one value they can compare
 * between the Snapshot panel (GET) and Verify (POST); this digest mirrors the
 * signed payload minus the volatile `compiledAt`, so both calls agree for a
 * given generation. It is a content id, never a verification result — GET
 * stays unverified.
 */
function snapshotContentDigest(snapshot: BudgetSnapshot): string {
  return createHash('sha256').update(canonicalJson({
    generation: snapshot.generation,
    timezones: snapshot.timezones,
    tags: snapshot.tags ?? [],
    limits: snapshot.limits,
    // Include the key only when the producer declared it.
    ...(snapshot.rateLimits !== undefined ? { rateLimits: snapshot.rateLimits } : {}),
    exceptions: snapshot.exceptions,
  })).digest('hex')
}

/** The raw snapshot a bundle projection carries, when it carries a usable one. */
function projectedSnapshotOf(projected: unknown): BudgetSnapshot | undefined {
  if (typeof projected !== 'object' || projected === null) return undefined
  const snapshot = (projected as { readonly snapshot?: unknown }).snapshot
  if (typeof snapshot !== 'object' || snapshot === null) return undefined
  return snapshot as BudgetSnapshot
}

/** The digest a bundle projection already recorded, when it recorded one. */
function projectedDigestOf(projected: unknown): string | undefined {
  if (typeof projected !== 'object' || projected === null) return undefined
  const digest = (projected as { readonly contentDigest?: unknown }).contentDigest
  return typeof digest === 'string' ? digest : undefined
}

/** Assert a service-account revocation body before the store sees it. */
function assertRevocationBody(body: Record<string, unknown> | undefined): void {
  if (String(body?.['jti'] ?? '').length === 0) {
    throw new GatewayError('invalid_request', 'a revocation needs a jti')
  }
  if (String(body?.['principalId'] ?? '').length === 0) {
    throw new GatewayError('invalid_request', 'a revocation needs a principal id')
  }
  if (Number.isNaN(Date.parse(String(body?.['expiresAt'] ?? '')))) {
    throw new GatewayError('invalid_request', 'a revocation needs an ISO 8601 expiry')
  }
}

/** Bounds on a telemetry POST, checked before the store sees the batch. */
const MAX_TELEMETRY_HOURS = 1_000
const MAX_TELEMETRY_PHASES = 100

/** Normalise one posted telemetry hour, refusing anything the store cannot key. */
function telemetryHourOf(value: unknown): TelemetryHourRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GatewayError('invalid_request', 'a telemetry hour must be an object')
  }
  const input = value as Record<string, unknown>
  const hourStart = input['hourStart']
  if (typeof hourStart !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(hourStart)
    || Number.isNaN(Date.parse(hourStart))) {
    throw new GatewayError('invalid_request', 'a telemetry hour needs an ISO 8601 hour start')
  }
  const phases = input['phases']
  if (typeof phases !== 'object' || phases === null || Array.isArray(phases)) {
    throw new GatewayError('invalid_request', 'a telemetry hour needs a phases object')
  }
  const entries = Object.entries(phases)
  if (entries.length === 0 || entries.length > MAX_TELEMETRY_PHASES) {
    throw new GatewayError('invalid_request', 'a telemetry hour needs between 1 and 100 phases')
  }
  const result: Record<string, TelemetryPhaseCounts> = {}
  for (const [phase, counts] of entries) {
    if (phase.length === 0 || phase.length > 100 || typeof counts !== 'object' || counts === null || Array.isArray(counts)) {
      throw new GatewayError('invalid_request', 'a telemetry phase needs a name and a counters object')
    }
    const fields = counts as Record<string, unknown>
    const counters = {} as { entered: number; refused: number; faults: number }
    for (const key of ['entered', 'refused', 'faults'] as const) {
      const count = fields[key]
      if (!Number.isSafeInteger(count) || (count as number) < 0) {
        throw new GatewayError('invalid_request', `a telemetry phase's ${key} must be a non-negative integer`)
      }
      counters[key] = count as number
    }
    result[phase] = counters
  }
  // Cache/compression counters ride along on the same row. They are optional so
  // older data planes keep posting phase-only hours without a refusal.
  let kpis: TelemetryHourRow['kpis'] | undefined
  const rawKpis = input['kpis']
  if (rawKpis !== undefined) {
    if (typeof rawKpis !== 'object' || rawKpis === null || Array.isArray(rawKpis)) {
      throw new GatewayError('invalid_request', 'a telemetry hour needs a kpis object')
    }
    const source = rawKpis as Record<string, unknown>
    const group = (name: 'cache' | 'compression', keys: readonly string[]): Record<string, number> | undefined => {
      const raw = source[name]
      if (raw === undefined) return undefined
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new GatewayError('invalid_request', `a telemetry ${name} must be an object`)
      }
      const fields = raw as Record<string, unknown>
      const out: Record<string, number> = {}
      for (const key of keys) {
        const count = fields[key]
        if (count === undefined || count === null) continue
        if (!Number.isSafeInteger(count) || (count as number) < 0) {
          throw new GatewayError('invalid_request', `a telemetry ${name} ${key} must be a non-negative integer`)
        }
        out[key] = count as number
      }
      return out
    }
    const cache = group('cache', ['hits', 'misses', 'l1Hits', 'l1Misses'])
    const compression = group('compression', [
      'requests', 'applied', 'skipped', 'degraded', 'tokensBefore', 'tokensAfter',
    ])
    if (cache !== undefined || compression !== undefined) {
      kpis = {
        ...(cache === undefined ? {} : {
          cache: {
            hits: cache['hits'] ?? 0, misses: cache['misses'] ?? 0,
            l1Hits: cache['l1Hits'] ?? 0, l1Misses: cache['l1Misses'] ?? 0,
          },
        }),
        ...(compression === undefined ? {} : {
          compression: {
            requests: compression['requests'] ?? 0, applied: compression['applied'] ?? 0,
            skipped: compression['skipped'] ?? 0, degraded: compression['degraded'] ?? 0,
            tokensBefore: compression['tokensBefore'] ?? 0, tokensAfter: compression['tokensAfter'] ?? 0,
          },
        }),
      }
    }
  }
  return { hourStart, phases: result, ...(kpis === undefined ? {} : { kpis }) }
}

/**
 * Validate the live telemetry envelope without re-deriving its many nested
 * counters. The producer is the data plane itself (same credential as the
 * catalog report), so the shape check guards against a silent empty publish,
 * not against a hostile metric value.
 */
function liveTelemetryOf(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new GatewayError('invalid_request', 'a live telemetry publish must carry a telemetry object')
  }
  const telemetry = value as Record<string, unknown>
  if (typeof telemetry.reportedAt !== 'string' || telemetry.reportedAt.length === 0) {
    throw new GatewayError('invalid_request', 'a live telemetry publish needs a reportedAt instant')
  }
  if (telemetry.phases === null || typeof telemetry.phases !== 'object' || Array.isArray(telemetry.phases)) {
    throw new GatewayError('invalid_request', 'a live telemetry publish needs a phases object')
  }
  return telemetry
}

/** Run a SCIM patch, reporting the directory's own refusal as a client error. */
function patchDirectory<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof ScimPatchError) throw new GatewayError('invalid_request', error.message)
    throw error
  }
}

/** The longest id list a refusal or an audit record echoes (bounded). */
const MAX_ECHOED_KEY_IDS = 20

/**
 * Normalise a virtual-model id from a path segment.
 *
 * Ids are case-insensitive on input and stored lower-case, so
 * `V_CHAT` and `v_chat` name the same virtual model.
 * @param id - the path segment.
 * @returns the folded id.
 */
function normaliseVirtualModelId(id: string): string {
  return id.trim().toLowerCase()
}

/**
 * The virtual-model id grammar, restated from the registry.
 *
 * One lower-case, slash-free, addressable segment. There is **no** prefix
 * rule: `v_` is the convention, `grp_` ids from v2 stay valid, and a VM may
 * share an id with a model. It is restated rather than imported because the
 * control package must not depend on `@aifudogs/gateway-registry`; the
 * registry's own `validateVirtualModels` still runs inside the publisher and
 * stays the semantic authority for everything else (including the
 * first-segment collision with a provider id).
 */
const VIRTUAL_MODEL_ID_GRAMMAR = /^[a-z0-9][a-z0-9._-]*$/

/**
 * Parse and whitelist a new virtual model.
 *
 * Shape only, with two names worth keeping stable: the create route is the one
 * place a caller types a virtual-model id, so a bad id, a duplicate and an
 * empty membership all have to be field errors the console can render rather
 * than a generic refusal. Everything semantic — an unknown model, a provider
 * that is not a target of that model, a duplicate model entry, a `maxAttempts`
 * above the registry's maximum, an id that collides with a provider — is left
 * to the registry's `validateVirtualModels`, which runs inside the publisher
 * before anything is signed.
 * @param value - the request body.
 * @returns the candidate virtual model, folded and whitelisted.
 * @throws {GatewayError} `invalid_request` when the body is not an object, a
 * field has the wrong type, the id is outside the grammar (`details.code`
 * `virtual_model_exists` is the route's own check), or the membership is empty
 * (`details.code` `virtual_model_requires_members`).
 */
function parseNewVirtualModel(value: unknown): CatalogueVirtualModel {
  const body = recordOf(value, 'a new virtual model needs an object')
  onlyKeys(
    body,
    ['id', 'models', 'upstreamRouting', 'disabled', 'maxAttempts'],
    'a new virtual model',
  )
  const rawId = body['id']
  if (typeof rawId !== 'string' || rawId.trim().length === 0) {
    throw new GatewayError('invalid_request', 'a new virtual model needs an id')
  }
  const id = normaliseVirtualModelId(rawId)
  if (!VIRTUAL_MODEL_ID_GRAMMAR.test(id)) {
    throw new GatewayError(
      'invalid_request',
      `the id "${id}" must be a lower-case, slash-free segment matching [a-z0-9][a-z0-9._-]*, for example v_chat`,
      { code: 'invalid_virtual_model_id', id },
    )
  }
  const models = body['models']
  if (models !== undefined && !Array.isArray(models)) {
    throw new GatewayError('invalid_request', 'a new virtual model\'s "models" must be a list of entries')
  }
  if (models === undefined || models.length === 0) {
    throw new GatewayError(
      'invalid_request',
      `the virtual model "${id}" needs at least one model entry`,
      { code: 'virtual_model_requires_members', id },
    )
  }
  const disabled = body['disabled']
  if (disabled !== undefined && typeof disabled !== 'boolean') {
    throw new GatewayError('invalid_request', 'a new virtual model\'s "disabled" must be a boolean')
  }
  const maxAttempts = body['maxAttempts']
  if (maxAttempts !== undefined
    && (typeof maxAttempts !== 'number' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1)) {
    throw new GatewayError('invalid_request', 'a new virtual model\'s "maxAttempts" must be a positive integer')
  }
  // The entry list goes through the same whitelist a publish uses, so a typo in
  // an entry is the same refusal whether it arrives here or at the bundle.
  const [candidate] = registryVirtualModels([{
    id,
    models,
    ...(body['upstreamRouting'] === undefined ? {} : { upstreamRouting: body['upstreamRouting'] }),
    ...(disabled === undefined ? {} : { disabled }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
  }])
  return candidate as CatalogueVirtualModel
}

/**
 * The wire shape of one virtual model.
 *
 * The response always uses the v3 names: `virtualModels` on a list, and a
 * `virtualModel` entry carrying `models`, `upstreamRouting`, `disabled` and
 * `maxAttempts`. It is one function so the list, the read and the
 * create answer the same shape.
 * @param virtualModel - the catalogue entry.
 * @returns the response body's virtual-model member.
 */
function virtualModelResponse(virtualModel: CatalogueVirtualModel): {
  readonly id: string
  readonly models: readonly { readonly model: string; readonly providers?: readonly string[] }[]
  readonly upstreamRouting?: { readonly strategy?: 'disabled' | 'round_robin' }
  readonly disabled: boolean
  readonly maxAttempts?: number
} {
  return {
    id: virtualModel.id,
    models: virtualModel.models.map(entry => ({
      model: entry.model,
      ...(entry.providers === undefined ? {} : { providers: entry.providers }),
    })),
    ...(virtualModel.upstreamRouting === undefined ? {} : { upstreamRouting: virtualModel.upstreamRouting }),
    disabled: virtualModel.disabled === true,
    ...(virtualModel.maxAttempts === undefined ? {} : { maxAttempts: virtualModel.maxAttempts }),
  }
}

/**
 * A bounded, human-readable list of key ids for a refusal or an audit record.
 * @param ids - the ids.
 * @returns the first {@link MAX_ECHOED_KEY_IDS}, with a count when truncated.
 */
function echoedKeyIds(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_ECHOED_KEY_IDS)
  const suffix = ids.length > shown.length ? ` and ${ids.length - shown.length} more` : ''
  return `${shown.join(', ')}${suffix}`
}

/**
 * Parse and whitelist a virtual-model edit.
 *
 * Each field the caller names replaces the VM's field; a field that is omitted
 * is left as the published generation has it. Shape only: the registry's
 * `validateVirtualModels` remains the semantic authority (membership, provider
 * references, the `maxAttempts` maximum, the strategy) and runs inside the
 * publisher before anything is signed. A `maxAttempts` above the registry's
 * maximum is therefore refused by the registry, not restated here.
 * @param value - the request body.
 * @returns the patch, with only the fields the caller named.
 * @throws {GatewayError} `invalid_request` when a field has the wrong type.
 */
function parseVirtualModelPatch(value: unknown): {
  readonly models?: readonly unknown[]
  readonly upstreamRouting?: unknown
  readonly disabled?: boolean
  readonly maxAttempts?: number
} {
  const body = recordOf(value, 'a virtual-model edit needs an object')
  onlyKeys(body, ['models', 'upstreamRouting', 'disabled', 'maxAttempts'], 'a virtual-model edit')
  const models = body['models']
  if (models !== undefined && !Array.isArray(models)) {
    throw new GatewayError('invalid_request', 'a virtual-model edit\'s "models" must be a list of entries')
  }
  const upstreamRouting = body['upstreamRouting']
  if (upstreamRouting !== undefined) {
    const routing = recordOf(upstreamRouting, 'a virtual-model edit\'s "upstreamRouting" must be an object')
    onlyKeys(routing, ['strategy'], 'a virtual-model edit\'s upstreamRouting')
    if (routing['strategy'] !== undefined
      && routing['strategy'] !== 'disabled'
      && routing['strategy'] !== 'round_robin') {
      throw new GatewayError(
        'invalid_request',
        'a virtual-model edit names an unknown upstream-routing strategy; use "disabled" or "round_robin"',
      )
    }
  }
  const disabled = body['disabled']
  if (disabled !== undefined && typeof disabled !== 'boolean') {
    throw new GatewayError('invalid_request', 'a virtual-model edit\'s "disabled" must be a boolean')
  }
  const maxAttempts = body['maxAttempts']
  if (maxAttempts !== undefined
    && (typeof maxAttempts !== 'number' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1)) {
    throw new GatewayError('invalid_request', 'a virtual-model edit\'s "maxAttempts" must be a positive integer')
  }
  return {
    ...(models === undefined ? {} : { models: models as readonly unknown[] }),
    ...(upstreamRouting === undefined ? {} : { upstreamRouting }),
    ...(disabled === undefined ? {} : { disabled: disabled as boolean }),
    ...(maxAttempts === undefined ? {} : { maxAttempts: maxAttempts as number }),
  }
}

/**
 * Read a published bundle's virtual models as the read model the guards consume.
 *
 * The publish port hands back untyped JSON, so the same shape check the request
 * boundary applies is applied on the way in. An absent list is "no virtual
 * models" — the reading an older snapshot restored from storage requires —
 * never "unknown".
 * @param virtualModels - the snapshot's `virtualModels` (or legacy `groups`), or `undefined`.
 * @returns the virtual models, in declaration order.
 * @throws {GatewayError} `invalid_request` when a stored entry is malformed.
 */
function catalogueVirtualModelsOf(
  virtualModels: readonly unknown[] | undefined,
): readonly CatalogueVirtualModel[] {
  if (virtualModels === undefined) return []
  return registryVirtualModels(virtualModels) as readonly CatalogueVirtualModel[]
}

/**
 * Assert the publisher returned the generation it was asked for.
 *
 * The generation is unsigned now, so `signature` is expected to be the empty
 * string; only the envelope's format and algorithm stay checked, because a
 * format-2 document would install half a registry.
 * @param published - what the port returned.
 * @param generation - the generation the API requested.
 * @throws {GatewayError} `invalid_request` when the snapshot is not the one
 * requested or not a format-3 envelope.
 */
function assertPublishedGeneration(published: RegistryPublishedSnapshot, generation: number): void {
  if (published.generation !== generation
    || published.format !== REGISTRY_BUNDLE_FORMAT
    || published.alg !== 'Ed25519'
    || typeof published.signature !== 'string') {
    throw new GatewayError('invalid_request', 'the registry publisher did not return the generation it was asked to publish')
  }
}

/**
 * Whether a registry producer refused the candidate it was given.
 *
 * The port is implemented by the composition root, so this package cannot
 * import the producer's error class; the documented shape — a named
 * `RegistryBundleError` carrying a rejection `code` — is the contract. Only
 * `invalid` is the caller's candidate; the other codes describe the
 * deployment's own bundle state and stay server errors.
 */
function isRegistryRejection(error: unknown): error is Error & { readonly code: 'invalid' } {
  return error instanceof Error
    && error.name === 'RegistryBundleError'
    && (error as { readonly code?: unknown }).code === 'invalid'
}

/**
 * The control-plane API.
 */
export class ControlPlaneApi {
  private readonly options: ControlPlaneApiOptions
  private readonly routes: readonly Route[]
  private readonly scim: Map<string, ScimDirectory>
  /** Audit-page view tokens already recorded, with the time they were seen. */
  private readonly auditViews = new Map<string, number>()
  /**
   * The latest request-path telemetry published by the data plane. Ephemeral
   * by design: it is re-posted every 5 s, so a control-plane restart costs at
   * most one publish interval. The durable catalog copy remains the fallback.
   */
  private liveTelemetry?: Record<string, unknown>
  private registryPublishQueue: Promise<void> = Promise.resolve()
  /** One catalog publish at a time; a second write gets 409. */
  private catalogPublishInFlight = false

  constructor(options: ControlPlaneApiOptions) {
    this.options = options
    this.scim = new Map()
    this.routes = this.buildRoutes()
  }

  /** The reconciler, or a named not-configured answer (never a silent no-op). */
  private requireReconciler(): InvoiceReconciler {
    const reconciler = this.options.reconciler
    if (reconciler === undefined) {
      throw new ApiNotConfiguredError('invoice reconciliation is not configured')
    }
    return reconciler
  }

  /** The gateway-bundle port, or a named `501`. */
  private requireGatewayBundle(): GatewayBundleApiPort {
    const port = this.options.gatewayBundle
    if (port === undefined) throw new ApiNotConfiguredError('gateway config bundles are not configured')
    return port
  }

  /** The active projection, or `undefined` when the legacy stores are authoritative. */
  private bundleProjection(): GatewayBundleProjection | undefined {
    return this.options.bundleProjection?.()
  }

  /**
   * Append the explicit `config.activate` audit row for an activate/rollback.
   *
   * The generic `admin.changed` row is suppressed for bundle routes; the
   * activation's from/to versions, reason and actor are recorded here instead,
   * in the same request that flipped the active pointer.
   */
  private async recordBundleActivation(
    context: RouteContext,
    version: number,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.options.audit.append({
      orgId: context.tenant.orgId,
      requestId: context.requestId,
      actor: context.subject.principalId,
      action: 'config.activate',
      target: `gateway-bundle@${version}`,
      scope: scopePath(context.resource.scope),
      outcome: 'allow',
      at: (this.options.now?.() ?? new Date()).toISOString(),
      payload: JSON.stringify(detail),
    })
  }

  /**
   * The route table, for the per-route authorization test.
   *
   * The test walks this list rather than a hand-maintained copy: a route
   * added to the table is covered the day it is added, which is the property
   * the acceptance criterion is actually asking for.
   * @returns every route's method, path template, action, and resource kind.
   */
  get routeTable(): readonly {
    readonly method: ApiRequest['method']
    readonly template: string
    readonly action: Action
    readonly kind: ResourceKind
    /** Whether the path is retired and answers `410 gone` before authorization. */
    readonly retired: boolean
  }[] {
    return this.routes.map(entry => ({
      method: entry.method,
      template: entry.template,
      action: entry.action,
      kind: entry.kind,
      retired: entry.retired !== undefined,
    }))
  }

  /**
   * Handle one request.
   * @param request - the request.
   * @returns the response.
   */
  async handle(request: ApiRequest): Promise<ApiResponse> {
    const requestId = this.options.id?.() ?? `req_${cryptoRandom()}`
    const route = this.routes.find(entry =>
      entry.method === request.method && entry.path.test(request.path))
    if (route === undefined) {
      return { status: 404, body: { error: { code: 'not_found', message: `no route for ${request.method} ${request.path}` } } }
    }

    const match = request.path.match(route.path)
    const args = match?.slice(1) ?? []
    // A retired path answers `410 gone` before authentication: the
    // route is gone, so even a stale client with no credential must be told
    // what replaced it — a `401` or a `404` would hide the migration.
    if (route.retired !== undefined) {
      const replacement = route.retired.item
        ? `${route.retired.collection}/${args[0] ?? ''}`
        : route.retired.collection
      return {
        status: 410,
        body: {
          error: {
            code: 'gone',
            message: `the model-group API is gone; use ${replacement} (v3 renamed groups to virtual models)`,
            details: { replacement },
          },
        },
      }
    }
    // An item route names the resource in the path; a collection route names
    // the caller's own organization — the collection the caller is acting on
    // is the tenant they authenticate as.
    const id = route.captureIndex >= 0 ? (args[route.captureIndex] ?? '') : ''

    const subject = await this.options.authenticate(request.headers, request.clientAddress)
    if (subject === undefined) {
      return this.deny(requestId, route, 'unauthenticated', '', undefined)
    }

    // A principal without a tenant cannot be scoped, resolved or audited. An
    // unset `org` claim used to reach the audit insert as `undefined` and
    // turn a refusal into a 500; refuse it as unauthenticated instead.
    const orgId = subject.scope === undefined ? undefined : subject.scope.orgId
    if (typeof orgId !== 'string' || orgId.length === 0) {
      return this.deny(requestId, route, 'unauthenticated', '', undefined)
    }

    // The resource-resolution discipline: resolve from the validated
    // arguments, before any lookup. A malformed id is a deny. A delegated
    // admin's actions are scoped by its deepest grant, not by its position
    // in the org tree — all of that is decided by the one seam below, shared
    // with the stream / bundle surface. A collection route names the
    // caller's own organization; an item route names its captured id.
    const resourceId = route.captureIndex >= 0 ? id : subject.scope.orgId
    const call = this.decideAdminCall(subject, route.action, route.kind, resourceId)
    if (call.resource === undefined) {
      return this.deny(requestId, route, 'invalid_resource', describeResolutionFailure(route.kind, 'malformed id'), subject, call.effective)
    }
    const { effective, resource, decision } = call
    if (!decision.allowed) {
      return this.deny(requestId, route, decision.reason, decision.rule ?? decision.reason, subject, effective)
    }

    const tenant = { orgId: subject.scope.orgId }
    const context: RouteContext = {
      requestId,
      subject,
      resource,
      tenant,
      body: request.body,
      ...(request.query === undefined ? {} : { query: request.query }),
    }
    try {
      const result = await route.handler(context, args, request.body)
      const rawView = request.headers[AUDIT_VIEW_HEADER]
      const auditView = typeof rawView === 'string' && rawView.length > 0 ? rawView : undefined
      if (route.auditable !== false) {
        const target = route.auditTarget?.(args, request.body, result) ?? resource.id
        await this.recordAudit(requestId, subject, route.action, route.kind, target, 'allow', undefined, effective, auditView)
      }
      if (route.event !== undefined) {
        this.options.onEvent?.(route.event, result)
      } else if (request.method !== 'GET') {
        this.options.onEvent?.('admin.changed', { method: request.method, path: route.template, requestId })
      }
      return { status: 200, body: result }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const target = route.auditTarget?.(args, request.body) ?? resource.id
      await this.recordAudit(requestId, subject, route.action, route.kind, target, 'error', message, effective)
      if (error instanceof ApiGoneError) {
        return {
          status: 410,
          body: {
            error: {
              code: 'gone',
              message,
              details: { replacement: error.replacement },
            },
          },
        }
      }
      if (error instanceof ApiNotConfiguredError) {
        return { status: 501, body: { error: { code: 'not_configured', message } } }
      }
      if (error instanceof PublishInProgressError) {
        return { status: 409, body: { error: { code: 'publish_in_progress', message } } }
      }
      // Retention stops one publish rather than deleting an approval.
      if (error instanceof BundleRetentionConflictError) {
        return {
          status: 409,
          body: {
            error: {
              code: 'retention_conflict',
              message,
              details: { version: error.version, keepVersions: error.keepVersions },
            },
          },
        }
      }
      // A bundle port refusal carries its own stable code and status — a CAS
      // conflict is a 409, while an unresolved artifact / frozen price / missing
      // approval / unvalidated draft are all 400s with named codes.
      if (error instanceof ApiBundleError) {
        return {
          status: error.status,
          body: {
            error: {
              code: error.code,
              message,
              ...(Object.keys(error.details).length === 0 ? {} : { details: error.details }),
            },
          },
        }
      }
      // A frozen organization's price document cannot move until a human
      // accepts the reconciliation. The refusal is audited above (outcome
      // `error`) with the actor and the target, and the data plane treats a
      // non-2xx catalog report as a visible degraded state, not a crash.
      if (error instanceof CatalogFrozenError) {
        return {
          status: 409,
          body: {
            error: {
              code: 'catalog_frozen',
              message,
              ...(error.freeze.period === undefined ? {} : { period: error.freeze.period }),
              ...(error.freeze.drift === undefined ? {} : { drift: error.freeze.drift }),
              ...(error.freeze.runId === undefined ? {} : { runId: error.freeze.runId }),
            },
          },
        }
      }
      // A refusal the API itself raised for the caller's input is a client
      // error: the shared taxonomy owns both its code and its status. Its
      // structured `details` travel with it — the virtual-model, key and
      // budget-tag guards name their cause there (`empty_key_models`,
      // `virtual_model_referenced`, …), and a body without it would leave the
      // console guessing.
      if (error instanceof GatewayError) {
        const details = error.details
        return {
          status: error.status,
          body: {
            error: {
              code: error.code,
              message: error.message,
              ...(Object.keys(details).length === 0 ? {} : { details }),
            },
          },
        }
      }
      // A refusal from the org tree's own rules is the caller's mistake too:
      // the message names what was wrong, and the status says so.
      if (error instanceof OrgTreeError) {
        return { status: 400, body: { error: { code: 'invalid_request', message: error.message } } }
      }
      // Anything else is the deployment's failure, not the caller's. Say that
      // the control plane failed, and keep the message and stack off the wire
      // — the audit entry above is the record that carries them.
      return {
        status: 500,
        body: { error: { code: 'internal', message: 'the control plane could not complete the request' } },
      }
    }
  }

  /**
   * Handle one SCIM request (D-scim-surface).
   *
   * SCIM is mounted at `/scim/*` — not `/scim/v2` — and authenticates with a
   * provisioning bearer token, separate from an admin session. The directory
   * is tenant-scoped by configuration, because a connector provisions one
   * organization.
   *
   * The surface is RFC 7643/7644-shaped: discovery documents, `PUT` that
   * replaces, a paged list response, and the four filters an IdP sends. The
   * patch safety rules are the directory's (`ScimPatchError`), so this method
   * cannot weaken them.
   * @param request - the request.
   * @returns the response.
   */
  async handleScim(request: ApiRequest): Promise<ApiResponse> {
    const scim = this.options.scim
    if (scim === undefined) {
      return { status: 404, body: { error: { code: 'not_found', message: 'SCIM provisioning is not configured' } } }
    }
    const presented = bearerOf(request.headers)
    if (presented === undefined || !sameToken(presented, scim.token)) {
      return { status: 401, body: { error: { code: 'unauthenticated', message: 'the SCIM token is missing or invalid' } } }
    }
    const directory = await this.directory(scim.orgId)
    const path = request.path.replace(/^\/scim/, '').replace(/\/+$/, '') || '/'
    const query = request.query ?? {}

    try {
      if (request.method === 'GET' && path === '/ServiceProviderConfig') {
        return { status: 200, body: serviceProviderConfig() }
      }
      if (request.method === 'GET' && path === '/Schemas') {
        return { status: 200, body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 2, itemsPerPage: 2, startIndex: 1, Resources: [directory.userSchema, directory.groupSchema] } }
      }
      if (request.method === 'GET' && path === '/ResourceTypes') {
        return { status: 200, body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 2, itemsPerPage: 2, startIndex: 1, Resources: [resourceType('User', '/scim/Users'), resourceType('Group', '/scim/Groups')] } }
      }

      const userItem = /^\/Users\/([^/]+)$/.exec(path)
      if (request.method === 'GET' && path === '/Users') {
        const filtered = directory.listUsers(query['filter'])
        return { status: 200, body: page(filtered, query) }
      }
      if (request.method === 'POST' && path === '/Users') {
        const body = request.body as Partial<ScimUser> & { userName?: unknown } | undefined
        if (typeof body?.userName !== 'string' || body.userName.length === 0) {
          return scimInvalid('a SCIM user needs a userName')
        }
        const user = directory.createUser(body as ScimUser)
        await this.persistScim(scim.orgId)
        return { status: 201, body: user }
      }
      if (userItem !== null) {
        const id = decodeURIComponent(userItem[1]!)
        if (request.method === 'GET') {
          const user = directory.getUser(id)
          return user === undefined ? scimNotFound('user') : { status: 200, body: user }
        }
        if (request.method === 'PUT') {
          if (directory.getUser(id) === undefined) return scimNotFound('user')
          const body = request.body as Partial<ScimUser> & { userName?: unknown } | undefined
          if (typeof body?.userName !== 'string' || body.userName.length === 0) {
            return scimInvalid('a SCIM user needs a userName')
          }
          const user = directory.replaceUser(id, body as ScimUser)
          await this.persistScim(scim.orgId)
          if (!user.active) await this.revokeDirectorySessions(user, scim.orgId)
          return { status: 200, body: user }
        }
        if (request.method === 'PATCH') {
          if (directory.getUser(id) === undefined) return scimNotFound('user')
          const user = directory.patchUser(id, request.body)
          await this.persistScim(scim.orgId)
          if (!user.active) await this.revokeDirectorySessions(user, scim.orgId)
          return { status: 200, body: user }
        }
        if (request.method === 'DELETE') {
          const before = directory.getUser(id)
          if (before === undefined || !directory.deleteUser(id)) return scimNotFound('user')
          await this.persistScim(scim.orgId)
          await this.revokeDirectorySessions(before, scim.orgId)
          return { status: 204, body: undefined }
        }
      }

      const groupItem = /^\/Groups\/([^/]+)$/.exec(path)
      if (request.method === 'GET' && path === '/Groups') {
        const filtered = directory.listGroups(query['filter'])
        return { status: 200, body: page(filtered, query) }
      }
      if (request.method === 'POST' && path === '/Groups') {
        const body = request.body as Partial<ScimGroup> & { displayName?: unknown } | undefined
        if (typeof body?.displayName !== 'string' || body.displayName.length === 0) {
          return scimInvalid('a SCIM group needs a displayName')
        }
        const group = directory.createGroup(body as ScimGroup)
        await this.persistScim(scim.orgId)
        return { status: 201, body: group }
      }
      if (groupItem !== null) {
        const id = decodeURIComponent(groupItem[1]!)
        if (request.method === 'GET') {
          const group = directory.getGroup(id)
          return group === undefined ? scimNotFound('group') : { status: 200, body: group }
        }
        if (request.method === 'PUT') {
          if (directory.getGroup(id) === undefined) return scimNotFound('group')
          const body = request.body as Partial<ScimGroup> & { displayName?: unknown } | undefined
          if (typeof body?.displayName !== 'string' || body.displayName.length === 0) {
            return scimInvalid('a SCIM group needs a displayName')
          }
          const group = directory.replaceGroup(id, body as ScimGroup)
          await this.persistScim(scim.orgId)
          return { status: 200, body: group }
        }
        if (request.method === 'PATCH') {
          if (directory.getGroup(id) === undefined) return scimNotFound('group')
          const group = directory.patchGroup(id, request.body)
          await this.persistScim(scim.orgId)
          return { status: 200, body: group }
        }
        if (request.method === 'DELETE') {
          if (!directory.deleteGroup(id)) return scimNotFound('group')
          await this.persistScim(scim.orgId)
          return { status: 204, body: undefined }
        }
      }

      return { status: 404, body: { error: { code: 'not_found', message: `no SCIM route for ${request.method} ${path}` } } }
    } catch (error) {
      return scimInvalid(error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Decide an action that is not one of the route table's rows.
   *
   * The policy and registry bundle streams go through the same
   * {@link decideAdminCall} seam as a route — the same subject, effective scope
   * and resource resolution — so a delegated admin is scoped identically on
   * both surfaces by construction. Audit stays with the caller.
   * @param subject - the caller.
   * @param action - the action.
   * @param kind - the resource kind.
   * @param id - the resource id.
   * @param requestId - the correlation id for the audit record.
   * @returns the decision.
   */
  /**
   * Refuse an `All` operation grant from anyone but an admin.
   *
   * `All` auto-grants every model-supported operation the vocabulary knows at
   * request time, including one added later, so issuing it is an
   * escalation. The decision is the policy's, not the session's: a caller may
   * grant `All` only when it holds `policy:write` at the organization root —
   * in the shipped role catalogue that is the `admin` role and nobody else.
   * The check asks the evaluator directly rather than calling
   * {@link authorizeCall}, because a probe is not a policy write and must not
   * appear in the audit trail as one.
   * @param context - the route context.
   * @param operations - the requested grant, when the body named one.
   * @throws {GatewayError} `forbidden` with `code: all_operations_requires_admin`.
   */
  private async assertAllOperationsIssue(
    context: RouteContext,
    operations: readonly string[] | null | undefined,
  ): Promise<void> {
    if (operations === null || operations === undefined) return
    if (!operations.some(operation => operation === 'All' || operation === 'all')) return
    const subject = context.subject
    const effective = this.options.policy.effectiveScope(subject.principalId, subject.scope.orgId) ?? subject.scope
    const resource = resolveResource('policy', effective.orgId, effective)
    const allowed = resource !== undefined && this.options.policy.authorize({
      subject,
      action: 'policy:write',
      resource,
      context: { at: this.options.now?.() ?? new Date() },
    }).allowed
    if (allowed) return
    throw new GatewayError(
      'forbidden',
      'the operation grant "All" may only be issued by an admin',
      { code: 'all_operations_requires_admin' },
    )
  }

  /**
   * The one control-plane authorization decision.
   *
   * Effective scope, resource resolution and the policy evaluation live here
   * and nowhere else: both the route table ({@link handle}) and the stream /
   * bundle entry points ({@link authorizeCall}) go through this seam, so a
   * delegated admin is scoped identically on both surfaces by construction,
   * not by a copy of the decision.
   *
   * The decision is HTTP-independent. Audit stays with the caller: a route
   * records on its response path (including the post-handler allow and the
   * audit-view dedupe), a stream records at decision time. Both audit the
   * same facts because both get them from here.
   * @param subject - the caller.
   * @param action - the action.
   * @param kind - the resource kind.
   * @param id - the resource id, as derived by the caller (a route uses its
   *             capture index, a stream its explicit argument).
   * @returns the effective scope and, when the id resolves, the resource and
   *          the policy decision.
   */
  private decideAdminCall(
    subject: Subject,
    action: Action,
    kind: ResourceKind,
    id: string,
  ): AdminCallDecision {
    const effective = this.options.policy.effectiveScope(subject.principalId, subject.scope.orgId) ?? subject.scope
    const resource = resolveResource(kind, id, effective)
    if (resource === undefined) return { effective, resource: undefined }
    // requestFor is the one AuthorizationRequest builder: the injected `now`
    // clock is read there, so the two callers cannot drift on `context.at`.
    return { effective, resource, decision: this.options.policy.authorize(this.requestFor(subject, action, resource)) }
  }

  async authorizeCall(
    subject: Subject,
    action: Action,
    kind: ResourceKind,
    id: string,
    requestId = 'stream',
  ): Promise<{ readonly allowed: boolean; readonly reason?: string; readonly rule?: string }> {
    const call = this.decideAdminCall(subject, action, kind, id)
    if (call.resource === undefined) {
      await this.recordAudit(
        requestId, subject, action, kind, id, 'deny', 'invalid_resource', call.effective,
      )
      return { allowed: false, reason: 'invalid_resource' }
    }
    const { effective, resource, decision } = call
    await this.recordAudit(
      requestId, subject, action, kind, resource.id,
      decision.allowed ? 'allow' : 'deny', decision.reason, effective,
    )
    return {
      allowed: decision.allowed,
      reason: decision.reason,
      ...(decision.rule !== undefined ? { rule: decision.rule } : {}),
    }
  }

  /**
   * The authorization request one decision makes.
   *
   * The single builder for both the route table and the stream surface, so the
   * injected `now` clock cannot drift between them.
   * @param subject - the caller.
   * @param action - the action.
   * @param resource - the resolved resource.
   * @returns the request.
   */
  private requestFor(subject: Subject, action: Action, resource: Resource): AuthorizationRequest {
    const context: AuthorizationContext = { at: this.options.now?.() ?? new Date() }
    return { subject, action, resource, context }
  }

  /**
   * A denial response, audited.
   * @param requestId - the request id.
   * @param route - the route.
   * @param reason - the denial reason.
   * @param target - the target, for the audit record.
   * @param subject - the caller, when they were resolved.
   * @param scope - the authority the caller exercised, when known.
   * @returns the response.
   */
  private async deny(
    requestId: string,
    route: Route,
    reason: string,
    target: string,
    subject: Subject | undefined,
    scope?: Scope,
  ): Promise<ApiResponse> {
    if (subject !== undefined) {
      await this.recordAudit(requestId, subject, route.action, route.kind, target, 'deny', reason, scope)
    }
    const status = reason === 'unauthenticated' ? 401 : 403
    return { status, body: { error: { code: reason, message: 'the request is not authorized' } } }
  }

  /**
   * Whether this is the first request of one audit-page visit.
   *
   * The console sends a fresh `x-audit-view` token each time the Audit screen
   * mounts; every poll of that page carries the same token. One trail row per
   * visit is what "who opened the audit trail" means — a refetch is not a new
   * access, and recording it turns an idle browser tab into a write loop.
   */
  private claimAuditView(subject: Subject, view: string): boolean {
    const key = `${subject.scope.orgId}:${subject.principalId}:${view}`
    const now = (this.options.now?.() ?? new Date()).getTime()
    const seen = this.auditViews.get(key)
    if (seen !== undefined && now - seen < AUDIT_VIEW_TTL_MS) return false
    // Expire stale tokens first; then evict the oldest rather than growing
    // without bound. The cache is a dedupe aid, never the audit evidence.
    for (const [oldKey, at] of this.auditViews) {
      if (now - at >= AUDIT_VIEW_TTL_MS) this.auditViews.delete(oldKey)
    }
    if (this.auditViews.size >= AUDIT_VIEW_MAX) {
      const oldest = this.auditViews.keys().next().value
      if (oldest !== undefined) this.auditViews.delete(oldest)
    }
    this.auditViews.set(key, now)
    return true
  }

  /**
   * Append one outcome to the admin audit trail when the configured scope says
   * to. Denials and errors are always recorded — they are security events, not
   * traffic — while successful routine reads are the high-volume class the
   * console produces on every navigation and are filtered by action. A
   * successful `audit:read` is recorded only for an explicit page visit
   * (`auditView`), never for an unlabelled poll.
   */
  private async recordAudit(
    requestId: string,
    subject: Subject,
    action: Action,
    kind: ResourceKind,
    target: string,
    outcome: NewAuditEntry['outcome'],
    detail?: string,
    scope?: Scope,
    auditView?: string,
  ): Promise<void> {
    if (!shouldRecordAdminAction(action, outcome, this.options.auditReads ?? 'sensitive')) return
    if (action === 'audit:read' && outcome === 'allow') {
      if (auditView === undefined || !this.claimAuditView(subject, auditView)) return
    }
    await this.options.audit.append(this.auditEntry(requestId, subject, action, kind, target, outcome, detail, scope))
  }

  /**
   * Build an audit entry for one route outcome.
   * @param requestId - the request id.
   * @param subject - the caller.
   * @param route - the route.
   * @param target - the target.
   * @param outcome - the outcome.
   * @param detail - the detail, when there is one.
   * @param scope - the authority the caller exercised.
   * @returns the entry.
   */
  private auditEntry(
    requestId: string,
    subject: Subject,
    action: Action,
    kind: ResourceKind,
    target: string,
    outcome: NewAuditEntry['outcome'],
    detail?: string,
    scope?: Scope,
  ): NewAuditEntry {
    return {
      orgId: subject.scope.orgId,
      requestId,
      actor: subject.principalId,
      action: `${action}:${kind}`,
      target,
      scope: scopePath(scope ?? subject.scope),
      outcome,
      at: (this.options.now?.() ?? new Date()).toISOString(),
      payload: JSON.stringify(detail === undefined ? {} : { detail }),
    }
  }

  /**
   * The directory for one tenant.
   *
   * The cache is a latency optimization; the store is the truth. The first
   * use of a tenant restores its provisioned users and groups from the
   * control-plane database, so a restart — or a second instance sharing the
   * database — sees the same directory.
   * @param orgId - the tenant.
   * @returns the directory.
   */
  private async directory(orgId: string): Promise<ScimDirectory> {
    const cached = this.scim.get(orgId)
    if (cached !== undefined) return cached
    const directory = new ScimDirectory()
    const snapshot = await this.options.store.loadScim({ orgId })
    if (snapshot !== undefined) directory.restore(snapshot)
    this.scim.set(orgId, directory)
    return directory
  }

  /**
   * Persist a tenant's directory after a mutation.
   * @param orgId - the tenant.
   */
  private async persistScim(orgId: string): Promise<void> {
    const directory = this.scim.get(orgId)
    if (directory === undefined) return
    await this.options.store.saveScim({ orgId }, directory.snapshot())
  }

  /**
   * Revoke a disabled or deleted directory user's live sessions (D-offboarding).
   *
   * The session is keyed by the principal the IdP proved — the directory's
   * userName, or the externalId when the IdP sends that — so both join keys are
   * revoked. Called before the mutation returns, so a token minted moments
   * before the disable is refused on its next use instead of staying valid
   * until it expires.
   * @param user - the user that was disabled or deleted.
   * @param orgId - the directory's tenant.
   */
  private async revokeDirectorySessions(user: ScimUser, orgId: string): Promise<void> {
    const sessions = this.options.sessions
    if (sessions === undefined) return
    const keys = new Set([user.userName, ...(user.externalId === undefined ? [] : [user.externalId])])
    for (const key of keys) await sessions.revokeAllForSubject(key, orgId)
  }

  /**
   * Resolve an org unit and refuse one outside the caller's effective scope.
   *
   * The router resolves the caller's scope before the handler runs, but a
   * unit is named by an id the router does not look up — so the handler
   * resolves it, and refuses a node the caller's delegation does not cover.
   * @param context - the route context.
   * @param unitId - the unit's id.
   * @returns the unit.
   */
  private async unitWithinScope(
    context: RouteContext,
    unitId: string,
  ): Promise<{ readonly id: string; readonly kind: string; readonly path: string }> {
    const units = await this.options.store.listOrgUnits(context.tenant)
    const unit = units.find(entry => entry.id === unitId)
    if (unit === undefined) throw new GatewayError('invalid_request', `no org unit with the id "${unitId}"`)
    const root = scopePath(context.resource.scope)
    if (!pathWithin(root, unit.path)) {
      throw new GatewayError('forbidden', `the org unit "${unitId}" is outside the caller's scope`)
    }
    return unit
  }

  /**
   * The route table.
   * @returns the routes.
   */
  private buildRoutes(): readonly Route[] {
    const store = this.options.store
    const requireId = (body: unknown): string => {
      const id = (body as { id?: unknown } | undefined)?.id
      if (typeof id !== 'string' || id.length === 0) throw new GatewayError('invalid_request', 'a resource needs an id')
      return id
    }
    const requireName = (body: unknown): string => {
      const name = (body as { name?: unknown } | undefined)?.name
      if (typeof name !== 'string' || name.length === 0) throw new GatewayError('invalid_request', 'a resource needs a name')
      return name
    }

    const orgTree = route('GET', '/admin/org')
    const orgUnits = route('GET', '/admin/org/units')
    // The children/search reads are collection routes: no `:id` token, so the
    // router resolves the caller's own organization as the resource and the
    // handlers filter rows by the same effective scope. They are registered
    // before the `/admin/org/units/:id` item routes so path matching cannot
    // mistake "children"/"search" for a unit id.
    const orgUnitChildren = route('GET', '/admin/org/units/children')
    const searchOrgUnits = route('GET', '/admin/org/units/search')
    const createDepartment = route('POST', '/admin/org/departments')
    const createTeam = route('POST', '/admin/org/teams')
    const createProject = route('POST', '/admin/org/projects')
    const createApplication = route('POST', '/admin/org/applications')
    const listOrgKinds = route('GET', '/admin/org/kinds')
    const createOrgKind = route('POST', '/admin/org/kinds')
    const updateOrgKind = route('PATCH', '/admin/org/kinds/:kind')
    const deleteOrgKind = route('DELETE', '/admin/org/kinds/:kind')
    const createOrgUnit = route('POST', '/admin/org/units')
    const updateOrgUnit = route('PATCH', '/admin/org/units/:id')
    const deleteOrgUnit = route('DELETE', '/admin/org/units/:id')
    const listCostCentres = route('GET', '/admin/cost-centres')
    const createCostCentre = route('POST', '/admin/cost-centres')
    const createConsoleUser = route('POST', '/admin/users')
    const revokeConsoleUser = route('POST', '/admin/users/:principalId/revoke', ':principalId')
    const listDelegations = route('GET', '/admin/delegations')
    const createDelegation = route('POST', '/admin/delegations')
    const deleteDelegation = route('DELETE', '/admin/delegations/:id')
    const listRoleMappings = route('GET', '/admin/role-mappings')
    const createRoleMapping = route('POST', '/admin/role-mappings')
    const deleteRoleMapping = route('DELETE', '/admin/role-mappings/:id')
    const listAbacRules = route('GET', '/admin/policy/abac')
    const createAbacRule = route('POST', '/admin/policy/abac')
    const deleteAbacRule = route('DELETE', '/admin/policy/abac/:id')
    const queryAudit = route('GET', '/admin/audit')
    // The guardrail egress-results search. The detail route's `:seq` is a
    // position in the chain, not an authorization resource — a record belongs
    // to the caller's organization, so `captureIndex` stays -1 and the tenant
    // is both the resource and the filter.
    const searchEgressRoute = route('GET', '/admin/egress')
    const readEgressRoute = route('GET', '/admin/egress/:seq')
    const listUsers = route('GET', '/admin/scim/Users')
    const createUser = route('POST', '/admin/scim/Users')
    const readUser = route('GET', '/admin/scim/Users/:id')
    const patchUser = route('PATCH', '/admin/scim/Users/:id')
    const deleteUser = route('DELETE', '/admin/scim/Users/:id')
    const listGroups = route('GET', '/admin/scim/Groups')
    const createGroup = route('POST', '/admin/scim/Groups')
    const readGroup = route('GET', '/admin/scim/Groups/:id')
    const patchGroup = route('PATCH', '/admin/scim/Groups/:id')
    const deleteGroup = route('DELETE', '/admin/scim/Groups/:id')
    const readBudgets = route('GET', '/admin/budgets')
    const budgetVersion = route('GET', '/admin/budgets/version')
    const budgetSnapshot = route('GET', '/admin/budgets/snapshot')
    const verifyBudgetSnapshot = route('POST', '/admin/budgets/snapshot/verify')
    const listBudgetTags = route('GET', '/admin/budgets/tags')
    const createBudgetTag = route('POST', '/admin/budgets/tags')
    const deleteBudgetTag = route('DELETE', '/admin/budgets/tags/:id')
    const listBudgetLimits = route('GET', '/admin/budgets/limits')
    const createBudgetLimit = route('POST', '/admin/budgets/limits')
    const updateBudgetLimit = route('PATCH', '/admin/budgets/limits/:id')
    const deleteBudgetLimit = route('DELETE', '/admin/budgets/limits/:id')
    const listRateLimits = route('GET', '/admin/budgets/rate-limits')
    const createRateLimit = route('POST', '/admin/budgets/rate-limits')
    const updateRateLimit = route('PATCH', '/admin/budgets/rate-limits/:id')
    const deleteRateLimit = route('DELETE', '/admin/budgets/rate-limits/:id')
    const budgetConsumption = route('GET', '/admin/budgets/consumption')
    const listBudgetExceptions = route('GET', '/admin/budgets/exceptions')
    const createBudgetException = route('POST', '/admin/budgets/exceptions')
    const deleteBudgetException = route('DELETE', '/admin/budgets/exceptions/:id')
    const revokeServiceAccount = route('POST', '/admin/service-accounts/revoke')
    const listRevocations = route('GET', '/admin/service-accounts/revocations')
    const verifyAudit = route('POST', '/admin/audit/verify')
    const exportAuditPack = route('POST', '/admin/audit/export')
    const readSession = route('GET', '/admin/session')
    const readCredential = route('GET', '/admin/credential')
    const changeCredential = route('POST', '/admin/credential')
    const readSettings = route('GET', '/admin/settings')
    const readCatalog = route('GET', '/admin/catalog')
    // The price half of a Revert reads the active catalog section directly,
    // not the merged inventory the catalog route exposes.
    const readPriceCatalog = route('GET', '/admin/price-catalog')
    // Pricing settings, the declared source library, activation
    // and the draft-only sync. These are the five the console client names.
    const readPricingSettings = route('GET', '/admin/pricing/settings')
    const writePricingSettings = route('PUT', '/admin/pricing/settings')
    const listPriceSources = route('GET', '/admin/price-sources')
    // The inline editor reads a named source's numbers without touching the
    // draft; distinct from the selected-source catalog read above.
    const readPriceSourceRates = route('GET', '/admin/price-catalog/source-rates')
    const activatePriceSource = route('POST', '/admin/pricing/source')
    const syncPriceCatalog = route('POST', '/admin/price-catalog/sync')
    // Console row edits land in the same draft the sync fills; the save never
    // publishes. A client calls this PUT before the separate publish POST.
    const savePriceCatalogDraft = route('PUT', '/admin/price-catalog/draft')
    // The authored draft becomes the active generation. The same read
    // carries provenance in both deployment modes.
    const publishPriceCatalog = route('POST', '/admin/price-catalog/publish')
    // The console's Data plane status panel reads this same-origin route. The
    // data plane ships the installer status in its runtime report; the control
    // plane never proxies to the data plane (one credential, one truth).
    const readAdminStatus = route('GET', '/status')
    // Design decision 17: the data-plane report's authoritative route. The old
    // POST /admin/catalog stays registered only as a compatibility alias that
    // answers `410 gone` naming this path (no silent write). GET
    // /admin/catalog remains the read-only projection.
    const writeRuntimeReport = route('POST', '/admin/runtime-report')
    const writeCatalog = route('POST', '/admin/catalog')
    const lintCache = route('POST', '/admin/cache/lint')
    const readCacheEconomics = route('GET', '/admin/cache/economics')
    const updateDepartment = route('PATCH', '/admin/org/departments/:id')
    const deleteDepartmentRoute = route('DELETE', '/admin/org/departments/:id')
    const updateTeam = route('PATCH', '/admin/org/teams/:id')
    const deleteTeam = route('DELETE', '/admin/org/teams/:id')
    const updateProject = route('PATCH', '/admin/org/projects/:id')
    const deleteProject = route('DELETE', '/admin/org/projects/:id')
    const updateApplication = route('PATCH', '/admin/org/applications/:id')
    const deleteApplication = route('DELETE', '/admin/org/applications/:id')
    const listKeys = route('GET', '/admin/keys')
    const issueKey = route('POST', '/admin/keys')
    const updateKey = route('PATCH', '/admin/keys/:id')
    const rotateKey = route('POST', '/admin/keys/:id/rotate')
    const revokeKey = route('POST', '/admin/keys/:id/revoke')
    const readPolicyBundle = route('GET', '/admin/policy/bundle')
    const recompilePolicy = route('POST', '/admin/policy/recompile')
    const readGuardrail = route('GET', '/admin/guardrail')
    const writeGuardrail = route('PUT', '/admin/guardrail')
    const ingestUsage = route('POST', '/admin/usage')
    const readUsage = route('GET', '/admin/usage')
    const readUsageCursor = route('GET', '/admin/usage/cursor')
    const readSpendBreakdown = route('GET', '/admin/usage/breakdown')
    const readCompressionUsage = route('GET', '/admin/usage/compression')
    const saveTelemetryHours = route('POST', '/admin/telemetry/hours')
    const readTelemetryHours = route('GET', '/admin/telemetry/hours')
    const publishLiveTelemetry = route('POST', '/admin/telemetry/live')
    const readLiveTelemetry = route('GET', '/admin/telemetry/live')
    const closeChargeback = route('POST', '/admin/chargeback/close')
    const listStatements = route('GET', '/admin/chargeback/statements')
    const readStatement = route('GET', '/admin/chargeback/statements/:id')
    const statementFocus = route('GET', '/admin/chargeback/statements/:id/focus')
    const statementXlsx = route('GET', '/admin/chargeback/statements/:id/xlsx')
    const statementPdf = route('GET', '/admin/chargeback/statements/:id/pdf')
    const listReconciliations = route('GET', '/admin/chargeback/reconciliations')
    const readReconciliation = route('GET', '/admin/chargeback/reconciliations/:id')
    const runReconciliation = route('POST', '/admin/chargeback/reconciliations')
    const acceptReconciliation = route('POST', '/admin/chargeback/reconciliations/accept')
    const readRegistryBundle = route('GET', '/admin/registry/bundle')
    const publishRegistryBundle = route('POST', '/admin/registry/bundle')
    // The authoring draft is separate from the published generation: a save is
    // not a publication, and a publish clears it once the generation is stored.
    const readRegistryDraft = route('GET', '/admin/registry/draft')
    const saveRegistryDraft = route('PUT', '/admin/registry/draft')
    const clearRegistryDraft = route('DELETE', '/admin/registry/draft')
    // Ids-only discovery of one provider's /models endpoint. It is a read, so
    // it shares the registry bundle's authority even though it needs a body.
    const discoverProviderModels = route('POST', '/admin/registry/provider-models')
    // A fresh server-side probe of one provider's runtime health. Like
    // discovery it is a read with a body, so it shares the registry authority.
    const probeProviderHealth = route('POST', '/admin/registry/provider-health')
    // Virtual models are registry data, so they live under
    // /admin/registry and never under /admin/scim: the SCIM Groups surface is
    // the user directory, a different object with a different authority.
    const listVirtualModels = route('GET', '/admin/registry/virtual-models')
    const createVirtualModel = route('POST', '/admin/registry/virtual-models')
    const readVirtualModel = route('GET', '/admin/registry/virtual-models/:id')
    const updateVirtualModel = route('PUT', '/admin/registry/virtual-models/:id')
    const deleteVirtualModel = route('DELETE', '/admin/registry/virtual-models/:id')
    // The v2 group paths are retired. They stay registered so a
    // stale client gets an explicit `410 gone` naming the replacement rather
    // than a `404` that reads as "the server is older than my client".
    const retiredGroupCollection = route('GET', '/admin/registry/groups')
    const retiredGroupCreate = route('POST', '/admin/registry/groups')
    const retiredGroupRead = route('GET', '/admin/registry/groups/:id')
    const retiredGroupUpdate = route('PUT', '/admin/registry/groups/:id')
    const retiredGroupDelete = route('DELETE', '/admin/registry/groups/:id')

    // Gateway config bundles. Literal `/versions` and `/instances`
    // routes are declared before their `/:v` siblings so path matching can
    // never mistake the collection for a version. The item routes capture
    // `:v` as their resource id, so `route()` is given that token explicitly.
    const bundleCurrent = route('GET', '/admin/bundle')
    const bundleVersions = route('GET', '/admin/bundle/versions')
    const bundleInstances = route('GET', '/admin/bundle/instances')
    const bundleAck = route('POST', '/admin/bundle/instances')
    const bundleDraft = route('POST', '/admin/bundle/drafts')
    const bundleVersion = route('GET', '/admin/bundle/versions/:v', ':v')
    const bundleValidate = route('POST', '/admin/bundle/versions/:v/validate', ':v')
    const bundleApprove = route('POST', '/admin/bundle/versions/:v/approve', ':v')
    const bundleApprovals = route('GET', '/admin/bundle/versions/:v/approvals', ':v')
    const bundleActivate = route('POST', '/admin/bundle/versions/:v/activate', ':v')
    const bundleRollback = route('POST', '/admin/bundle/versions/:v/rollback', ':v')
    const bundleMode = route('GET', '/admin/bundle/mode')
    const bundleModeSet = route('PUT', '/admin/bundle/mode')
    const bundlePublish = route('POST', '/admin/bundle/publish')

    return [
      {
        ...orgTree,
        action: 'org:read',
        kind: 'org',
        handler: async (context) => {
          // A delegated admin reads its own subtree, never the tenant. The
          // rows are filtered by the same effective scope the decision used,
          // so a narrower grant cannot widen what a listing returns.
          const root = scopePath(context.resource.scope)
          const units = await store.listOrgUnits(context.tenant)
          const visible = visibleUnitIds(units, root)
          const departments = (await store.listDepartments(context.tenant))
            .filter(department => visible.has(department.id))
          const costCentres = root === scopePath({ orgId: context.tenant.orgId })
            ? await store.costCentreTree(context.tenant)
            : []
          const pathOf = new Map(units.map(unit => [unit.id, unit.path]))
          const delegations = visibleDelegations(await store.listDelegations(context.tenant), units, root)
            .map(delegation => delegationScope(
              delegation,
              pathOf.get(delegation.scopeUnitId) ?? scopePath({ orgId: context.tenant.orgId }),
            ))
          return { orgId: context.tenant.orgId, departments, costCentres, delegations }
        },
      },
      {
        ...orgUnits,
        action: 'org:read',
        kind: 'org',
        handler: async (context) => {
          const root = scopePath(context.resource.scope)
          return (await store.listOrgUnits(context.tenant))
            .filter(unit => pathWithin(root, unit.path))
        },
      },
      {
        ...orgUnitChildren,
        action: 'org:read',
        kind: 'org',
        handler: async (context) => {
          const root = scopePath(context.resource.scope)
          const limit = queryBoundedInt(context.query, 'limit', 100, 1, 200)
          const offset = queryBoundedInt(context.query, 'offset', 0, 0, Number.MAX_SAFE_INTEGER)
          return store.listOrgUnitChildren(context.tenant, {
            parentId: context.query?.['parentId'] ?? null,
            scopeRoot: root,
            scopePattern: scopePattern(root),
            limit,
            offset,
          })
        },
      },
      {
        ...searchOrgUnits,
        action: 'org:read',
        kind: 'org',
        handler: async (context) => {
          const keyword = (context.query?.['q'] ?? '').trim()
          if (keyword.length < 3) {
            throw new GatewayError('invalid_request', 'the search keyword needs at least three non-whitespace characters')
          }
          const root = scopePath(context.resource.scope)
          const limit = queryBoundedInt(context.query, 'limit', 20, 1, 100)
          const pattern = `%${escapeLike(keyword.toLowerCase())}%`
          return store.searchOrgUnits(context.tenant, {
            scopeRoot: root,
            scopePattern: scopePattern(root),
            namePattern: pattern,
            pathPattern: pattern,
            limit,
          })
        },
      },
      {
        ...createDepartment,
        action: 'org:write',
        kind: 'department',
        handler: async context => store.createDepartment(context.tenant, {
          id: requireId(context.body),
          name: requireName(context.body),
        }),
      },
      {
        ...createTeam,
        action: 'org:write',
        kind: 'team',
        handler: async (context) => {
          const body = context.body as { departmentId?: unknown } | undefined
          if (typeof body?.departmentId !== 'string') throw new GatewayError('invalid_request', 'a team needs a department id')
          return store.createTeam(context.tenant, {
            id: requireId(context.body),
            departmentId: body.departmentId,
            name: requireName(context.body),
          })
        },
      },
      {
        ...createProject,
        action: 'org:write',
        kind: 'project',
        handler: async (context) => {
          const body = context.body as { departmentId?: unknown; teamId?: unknown } | undefined
          if (typeof body?.departmentId !== 'string' || typeof body?.teamId !== 'string') {
            throw new GatewayError('invalid_request', 'a project needs a department and a team id')
          }
          return store.createProject(context.tenant, {
            id: requireId(context.body),
            departmentId: body.departmentId,
            teamId: body.teamId,
            name: requireName(context.body),
          })
        },
      },
      {
        ...createApplication,
        action: 'org:write',
        kind: 'application',
        handler: async (context) => {
          const body = context.body as { departmentId?: unknown; teamId?: unknown; projectId?: unknown } | undefined
          if (typeof body?.departmentId !== 'string' || typeof body?.teamId !== 'string' || typeof body?.projectId !== 'string') {
            throw new GatewayError('invalid_request', 'an application needs a department, a team, and a project id')
          }
          return store.createApplication(context.tenant, {
            id: requireId(context.body),
            departmentId: body.departmentId,
            teamId: body.teamId,
            projectId: body.projectId,
            name: requireName(context.body),
          })
        },
      },
      {
        ...listOrgKinds,
        action: 'org:read',
        kind: 'org',
        handler: async context => store.listOrgUnitKinds(context.tenant),
      },
      {
        ...createOrgKind,
        action: 'org:write',
        kind: 'org',
        handler: async (context) => {
          const body = context.body as Record<string, unknown> | undefined
          const kind = body?.['kind']
          if (typeof kind !== 'string' || kind.length === 0) throw new GatewayError('invalid_request', 'a kind needs a name')
          const segment = body?.['segment']
          if (typeof segment !== 'string' || segment.length === 0) throw new GatewayError('invalid_request', 'a kind needs a segment')
          const rank = body?.['rank']
          if (rank !== undefined && (typeof rank !== 'number' || !Number.isSafeInteger(rank) || rank < 0)) {
            throw new GatewayError('invalid_request', 'a kind needs a rank of zero or more')
          }
          const parents = stringList(body?.['allowedParents'])
          if (body?.['allowedParents'] !== undefined && parents === undefined) {
            throw new GatewayError('invalid_request', 'a kind needs a list of allowed parents')
          }
          const singleton = body?.['singletonPerParent']
          if (singleton !== undefined && typeof singleton !== 'boolean') {
            throw new GatewayError('invalid_request', 'a kind needs a singleton flag')
          }
          return store.defineOrgUnitKind(context.tenant, {
            kind,
            rank: typeof rank === 'number' ? rank : 0,
            allowedParents: parents ?? [],
            segment,
            singletonPerParent: typeof singleton === 'boolean' ? singleton : false,
          })
        },
      },
      {
        ...updateOrgKind,
        action: 'org:write',
        kind: 'org',
        handler: async (context, args) => {
          const body = context.body as Record<string, unknown> | undefined
          const rank = body?.['rank']
          if (rank !== undefined && (typeof rank !== 'number' || !Number.isSafeInteger(rank) || rank < 0)) {
            throw new GatewayError('invalid_request', 'a kind needs a rank of zero or more')
          }
          const parents = stringList(body?.['allowedParents'])
          if (body?.['allowedParents'] !== undefined && parents === undefined) {
            throw new GatewayError('invalid_request', 'a kind needs a list of allowed parents')
          }
          const segment = body?.['segment']
          if (segment !== undefined && (typeof segment !== 'string' || segment.length === 0)) {
            throw new GatewayError('invalid_request', 'a kind needs a segment')
          }
          const singleton = body?.['singletonPerParent']
          if (singleton !== undefined && typeof singleton !== 'boolean') {
            throw new GatewayError('invalid_request', 'a kind needs a singleton flag')
          }
          return store.updateOrgUnitKind(context.tenant, args[0] ?? '', {
            ...(rank === undefined ? {} : { rank }),
            ...(parents === undefined ? {} : { allowedParents: parents }),
            ...(segment === undefined ? {} : { segment }),
            ...(singleton === undefined ? {} : { singletonPerParent: singleton }),
          })
        },
      },
      {
        ...deleteOrgKind,
        action: 'org:write',
        kind: 'org',
        handler: async (context, args) => {
          const removed = await store.deleteOrgUnitKind(context.tenant, args[0] ?? '')
          return { deleted: removed }
        },
      },
      {
        ...createOrgUnit,
        action: 'org:write',
        kind: 'org',
        handler: async (context) => {
          const body = context.body as { parentId?: unknown; kind?: unknown; name?: unknown; id?: unknown } | undefined
          if (typeof body?.parentId !== 'string' || body.parentId.length === 0) {
            throw new GatewayError('invalid_request', 'a unit needs a parent id')
          }
          if (typeof body?.kind !== 'string' || body.kind.length === 0) {
            throw new GatewayError('invalid_request', 'a unit needs a kind')
          }
          if (typeof body?.name !== 'string' || body.name.length === 0) {
            throw new GatewayError('invalid_request', 'a unit needs a name')
          }
          // Ids are server-assigned UUIDs (D80/D81+). A caller-supplied id is
          // ignored so a name can never become the identity of a new unit.
          const parent = await this.unitWithinScope(context, body.parentId)
          return store.createOrgUnit(context.tenant, {
            parentId: parent.id,
            kind: body.kind,
            name: body.name,
          })
        },
      },
      {
        ...updateOrgUnit,
        action: 'org:write',
        kind: 'org',
        handler: async (context, args) => {
          const body = context.body as { name?: unknown; orgCode?: unknown } | undefined
          let name: string | undefined
          if (body?.name !== undefined) {
            if (typeof body.name !== 'string' || body.name.length === 0) {
              throw new GatewayError('invalid_request', 'a unit needs a name')
            }
            name = body.name
          }
          let codeInput: string | null | undefined
          if (body?.orgCode !== undefined) {
            if (body.orgCode !== null && typeof body.orgCode !== 'string') {
              throw new GatewayError('invalid_request', 'an org code must be a string or null')
            }
            if (typeof body.orgCode === 'string' && body.orgCode.length > 16) {
              throw new GatewayError('invalid_request', 'an org code may be at most 16 characters')
            }
            // An empty string clears the code, just like an explicit null.
            codeInput = body.orgCode === null || body.orgCode.length === 0 ? null : body.orgCode
          }
          if (name === undefined && codeInput === undefined) {
            throw new GatewayError('invalid_request', 'a unit needs a name or an org code')
          }
          const id = args[0] ?? ''
          await this.unitWithinScope(context, id)
          if (name !== undefined && !await store.renameUnit(context.tenant, id, name)) {
            throw new GatewayError('invalid_request', `no org unit with the id "${id}"`)
          }
          let orgCode: string | null
          if (codeInput !== undefined) {
            const written = await store.setOrgCode(context.tenant, id, codeInput)
            if (written === undefined) throw new GatewayError('invalid_request', `no org unit with the id "${id}"`)
            orgCode = written
          } else {
            orgCode = await store.orgCodeOf(context.tenant, id)
          }
          return { id, ...(name !== undefined ? { name } : {}), orgCode }
        },
      },
      {
        ...deleteOrgUnit,
        action: 'org:write',
        kind: 'org',
        handler: async (context, args) => {
          const id = args[0] ?? ''
          await this.unitWithinScope(context, id)
          return store.removeOrgUnit(context.tenant, id)
        },
      },
      {
        ...listCostCentres,
        action: 'budget:read',
        kind: 'budget',
        handler: async context => store.costCentreTree(context.tenant),
      },
      {
        ...createCostCentre,
        action: 'budget:write',
        kind: 'budget',
        handler: async (context) => {
          const body = context.body as { code?: unknown; parentId?: unknown } | undefined
          if (typeof body?.code !== 'string' || body.code.length === 0) throw new GatewayError('invalid_request', 'a cost centre needs a code')
          return store.createCostCentre(context.tenant, {
            id: requireId(context.body),
            code: body.code,
            name: requireName(context.body),
            ...(typeof body.parentId === 'string' ? { parentId: body.parentId } : {}),
          })
        },
      },
      {
        ...listDelegations,
        action: 'org:read',
        kind: 'org',
        handler: async (context) => {
          const root = scopePath(context.resource.scope)
          const [units, statuses] = await Promise.all([
            store.listOrgUnits(context.tenant),
            store.listPrincipalStatuses(context.tenant),
          ])
          const byPrincipal = new Map(statuses.map(status => [status.principalId, status.status]))
          return visibleDelegations(await store.listDelegations(context.tenant), units, root)
            // The role chip and the lifecycle chip are two facts; a revoked
            // principal keeps its role row for history but reads "revoked".
            .map(delegation => ({
              ...delegation,
              principalStatus: byPrincipal.get(delegation.principalId) ?? 'active',
            }))
        },
      },
      {
        ...createConsoleUser,
        action: 'org:write',
        kind: 'org',
        // One write owns the whole act: an identity without a role (or a role
        // without an identity) is never presented as a created user.
        handler: async (context) => {
          const sessions = this.options.sessions
          if (sessions === undefined) throw new ApiNotConfiguredError('one-time console sign-in tokens are not configured')
          const scimCall = this.decideAdminCall(context.subject, 'scim:write', 'scim', context.tenant.orgId)
          if (('decision' in scimCall ? scimCall.decision.allowed : false) !== true) {
            throw new GatewayError('forbidden', 'creating a user needs scim:write')
          }

          const body = context.body as {
            userName?: unknown; displayName?: unknown; capability?: unknown; scopeUnitId?: unknown
          } | undefined
          const userName = typeof body?.userName === 'string' ? body.userName.trim() : ''
          if (userName.length === 0) throw new GatewayError('invalid_request', 'a new user needs a userName')
          if (body?.capability !== 'admin' && body?.capability !== 'operator' && body?.capability !== 'viewer') {
            throw new GatewayError('invalid_request', 'a new user needs an admin, operator or viewer role')
          }
          const scopeUnitId = typeof body.scopeUnitId === 'string' && body.scopeUnitId.length > 0
            ? body.scopeUnitId
            : ''
          const units = await store.listOrgUnits(context.tenant)
          const unit = scopeUnitId === '' ? undefined : units.find(candidate => candidate.id === scopeUnitId)
          if (scopeUnitId.length > 0 && unit === undefined) {
            throw new GatewayError('invalid_request', 'no such org unit')
          }
          const grantedPath = unit?.path ?? scopePath(context.tenant)
          const grantedScope = parseScopePath(grantedPath)
          if (grantedScope === undefined || !scopeWithin(grantedScope, context.resource.scope)) {
            throw new GatewayError('invalid_request', 'the grant must stay inside the caller scope')
          }

          const directory = await this.directory(context.tenant.orgId)
          let user
          try {
            user = directory.createUser({
              userName,
              active: true,
              ...(typeof body.displayName === 'string' && body.displayName.trim().length > 0
                ? { displayName: body.displayName.trim() }
                : {}),
              ...(unit === undefined ? {} : { orgUnitId: unit.id }),
            })
          } catch (error) {
            // The directory reports a duplicate as a domain error; the API
            // must answer a named 400, not an opaque 500.
            throw new GatewayError('invalid_request', error instanceof Error ? error.message : 'could not provision the user')
          }
          await this.persistScim(context.tenant.orgId)
          let delegation
          try {
            delegation = await store.createDelegation(context.tenant, {
              id: `dlg_${randomUUID()}`,
              principalId: user.userName,
              capability: body.capability as never,
              ...(scopeUnitId.length > 0 ? { scopeUnitId } : {}),
            })
          } catch (error) {
            // An identity without its role would be an unusable account and a
            // stale directory row, so undo the provisioning.
            directory.deleteUser(user.id)
            await this.persistScim(context.tenant.orgId)
            throw error
          }
          await this.options.onPolicyChanged?.(context.subject.principalId)

          const claims: FederatedClaims = {
            principalId: user.userName,
            principalType: 'user',
            ...grantedScope,
            roles: [body.capability],
          }
          const token = await sessions.create(claims, 15 * 60)
          await store.setPrincipalStatus(context.tenant, {
            principalId: user.userName,
            status: 'active',
            updatedBy: context.subject.principalId,
          })
          return { user, delegation, token: token.token, expiresAt: token.expiresAt }
        },
      },
      {
        ...revokeConsoleUser,
        action: 'org:write',
        kind: 'org',
        // A user revocation is a principal-status write. It never changes a
        // delegation: a delegation is a role assignment, not a lifecycle.
        handler: async (context, args) => {
          const principalId = args[0] ?? ''
          if (principalId.length === 0) throw new GatewayError('invalid_request', 'a revoke needs a principal id')
          if (principalId === context.subject.principalId) {
            throw new GatewayError('invalid_request', 'a principal cannot revoke itself')
          }
          // Updating the directory projection needs the same authority as
          // provisioning; the status write alone would be a partial act.
          const scimCall = this.decideAdminCall(context.subject, 'scim:write', 'scim', context.tenant.orgId)
          if (('decision' in scimCall ? scimCall.decision.allowed : false) !== true) {
            throw new GatewayError('forbidden', 'revoking a user needs scim:write')
          }

          const status = await store.setPrincipalStatus(context.tenant, {
            principalId,
            status: 'revoked',
            reason: typeof (context.body as { reason?: unknown } | undefined)?.reason === 'string'
              ? String((context.body as { reason?: unknown }).reason)
              : 'console revocation',
            updatedBy: context.subject.principalId,
          })

          const directory = await this.directory(context.tenant.orgId)
          const user = directory.findUserByName(principalId) ?? directory.findUserByExternalId(principalId)
          if (user !== undefined && user.active) {
            patchDirectory(() => directory.patchUser(user.id, {
              schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
              Operations: [{ op: 'replace', value: { active: false } }],
            }))
            await this.persistScim(context.tenant.orgId)
          }
          // A revoked principal cannot keep a live console session, even one
          // minted before this write.
          await this.options.sessions?.revokeAllForSubject(principalId, context.tenant.orgId)
          return status
        },
      },
      {
        ...createDelegation,
        action: 'org:write',
        kind: 'org',
        handler: async (context) => {
          const body = context.body as {
            principalId?: unknown
            scopeUnitId?: unknown
            capability?: unknown
          } | undefined
          if (typeof body?.principalId !== 'string' || body.principalId.length === 0) {
            throw new GatewayError('invalid_request', 'a delegation needs a principal')
          }
          // D84: the delegation says WHERE. The capability is the principal's,
          // so there is no role to validate here — an unknown node is refused
          // by the store, naming the id.
          const created = await store.createDelegation(context.tenant, {
            id: requireId(context.body),
            principalId: body.principalId,
            ...(typeof body.scopeUnitId === 'string' ? { scopeUnitId: body.scopeUnitId } : {}),
            ...(typeof body.capability === 'string' ? { capability: body.capability as never } : {}),
          })
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return created
        },
      },
      {
        ...deleteDelegation,
        action: 'org:write',
        kind: 'org',
        auditTarget: args => `delegation:${args[0] ?? ''}`,
        handler: async (context, args) => {
          const id = args[0] ?? ''
          // DELETE is idempotent: an unknown id (and a root/dangling grant hidden
          // from this caller) is the same successful no-op. Include the current
          // bundle when the deployment has one, but do not require policy
          // distribution merely to confirm that nothing needs deleting.
          const alreadyAbsent = () => {
            const bundle = this.options.policyBundle?.()
            return {
              deleted: false,
              delegationId: id,
              ...(bundle === undefined ? {} : { bundle: { generation: bundle.generation, version: bundle.version } }),
            }
          }
          const [delegations, units] = await Promise.all([
            store.listDelegations(context.tenant),
            store.listOrgUnits(context.tenant),
          ])
          // A retry after a partial failure finds the grant row already gone
          // and a durable recovery snapshot in its place. The snapshot carries
          // what session invalidation and policy publication still need, so
          // the retry finishes the revocation rather than reporting a no-op.
          const live = delegations.find(candidate => candidate.id === id)
          const pending = live === undefined
            ? await store.pendingDelegationRevocation(context.tenant, id)
            : undefined
          const grant = live ?? pending
          if (grant === undefined) return alreadyAbsent()

          // The route id resolves against the caller's effective org scope.
          // Resolve the grant's node as well, so a delegated admin cannot
          // remove a sibling grant merely because its role carries org:write.
          const root = scopePath(context.resource.scope)
          if (visibleDelegations([grant], units, root).length === 0) {
            // Root grants are hidden from subtree callers, not disclosed as
            // out-of-scope siblings. Dangling grants are absent for the same
            // reason: neither may be used as an existence oracle.
            if (grant.scopeUnitId === context.tenant.orgId) return alreadyAbsent()
            const unit = units.find(candidate => candidate.id === grant.scopeUnitId)
            if (unit !== undefined) {
              if (!pathWithin(root, unit.path)) {
                throw new GatewayError('forbidden', 'the delegation is outside the caller scope')
              }
              return alreadyAbsent()
            }
            // The unit disappeared after the grant was removed. Only the
            // org-wide caller can finish that already-authorized revocation;
            // a subtree caller cannot prove scope over a path that is gone,
            // so it sees the same no-op as an unknown id.
            if (pending === undefined || root !== context.tenant.orgId) return alreadyAbsent()
          }

          // A successful revocation must deliver the new authority, not merely
          // delete a row. Refuse an unconfigured producer before the mutation;
          // the refreshed legacy bundle is authoritative even when strict mode
          // still projects an older active gateway-bundle version.
          const changePolicy = this.options.onPolicyChanged
          if (changePolicy === undefined) throw new ApiNotConfiguredError('policy distribution is not configured')
          const readPolicyBundle = this.options.policyBundle
          if (readPolicyBundle === undefined || readPolicyBundle() === undefined) {
            throw new GatewayError('invalid_request', 'no policy bundle has been compiled')
          }

          // The delete commits the grant removal and the recovery snapshot
          // together. On a retry the row is already gone and this is a no-op;
          // the snapshot still names the work that has to finish.
          await store.deleteDelegation(context.tenant, id)
          // Every live session for the grant target is now stale, including a
          // token minted before this write. Revoke before publishing the new
          // bundle so no old session survives into the refreshed policy.
          // A later sign-in derives its roles from the remaining delegations.
          await this.options.sessions?.revokeAllForSubject(grant.principalId, context.tenant.orgId)
          await changePolicy(context.subject.principalId)
          // Clear the recovery intent only after both external effects
          // committed. A failure above leaves it in place for the next retry.
          await store.completeDelegationRevocation(context.tenant, grant)
          const bundle = readPolicyBundle()
          if (bundle === undefined) throw new GatewayError('invalid_request', 'no policy bundle has been compiled')
          return {
            deleted: true,
            delegationId: grant.id,
            bundle: { generation: bundle.generation, version: bundle.version },
          }
        },
      },
      {
        ...listRoleMappings,
        action: 'policy:read',
        kind: 'policy',
        handler: async context => store.listRoleMappings(context.tenant),
      },
      {
        ...createRoleMapping,
        action: 'policy:write',
        kind: 'policy',
        handler: async (context) => {
          const body = context.body as {
            externalRole?: unknown
            gatewayRole?: unknown
            scope?: unknown
          } | undefined
          if (typeof body?.externalRole !== 'string' || body.externalRole.length === 0) {
            throw new GatewayError('invalid_request', 'a role mapping needs an external role')
          }
          if (typeof body?.gatewayRole !== 'string' || DEFAULT_ROLES[body.gatewayRole] === undefined) {
            throw new GatewayError('invalid_request', 'a role mapping needs a known gateway role')
          }
          const scope = typeof body.scope === 'string' && body.scope.trim().length > 0
            ? body.scope.trim()
            : scopePath({ orgId: context.tenant.orgId })
          const parsed = parseScopePath(scope)
          if (parsed === undefined) {
            throw new GatewayError('invalid_request', 'a role mapping needs a well-formed scope path')
          }
          if (parsed.orgId !== context.tenant.orgId) {
            throw new GatewayError('invalid_request', 'a role mapping scope must belong to the authenticated organization')
          }
          const externalRole = body.externalRole.trim()
          const existing = await store.listRoleMappings(context.tenant)
          if (existing.some(mapping =>
            mapping.externalRole === externalRole
            && mapping.gatewayRole === body.gatewayRole
            && mapping.scope === scope)) {
            throw new GatewayError('invalid_request', 'that role mapping already exists')
          }
          const created = await store.createRoleMapping(context.tenant, {
            ...(typeof (context.body as { id?: unknown } | undefined)?.id === 'string'
              ? { id: (context.body as { id: string }).id }
              : {}),
            externalRole: body.externalRole,
            gatewayRole: body.gatewayRole,
            ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
          })
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return created
        },
      },
      {
        ...deleteRoleMapping,
        action: 'policy:write',
        kind: 'policy',
        handler: async (context, args) => {
          const removed = await store.deleteRoleMapping(context.tenant, args[0] ?? '')
          if (!removed) throw new GatewayError('invalid_request', 'no such role mapping')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return { deleted: true }
        },
      },
      {
        ...listAbacRules,
        action: 'policy:read',
        kind: 'policy',
        handler: async context => store.listAbacRules(context.tenant),
      },
      {
        ...createAbacRule,
        action: 'policy:write',
        kind: 'policy',
        handler: async (context) => {
          const rule = context.body as Partial<AbacRule> | undefined
          if (rule === undefined || typeof rule !== 'object') throw new GatewayError('invalid_request', 'an ABAC rule is required')
          if (typeof rule.id !== 'string' || rule.id.length === 0) throw new GatewayError('invalid_request', 'an ABAC rule needs an id')
          if (rule.effect !== 'permit' && rule.effect !== 'forbid') {
            throw new GatewayError('invalid_request', 'an ABAC rule needs a permit or forbid effect')
          }
          if (rule.when === undefined || typeof rule.when !== 'object' || Array.isArray(rule.when)) {
            throw new GatewayError('invalid_request', 'an ABAC rule needs a condition object')
          }
          if (rule.actions !== undefined) {
            if (!Array.isArray(rule.actions)) throw new GatewayError('invalid_request', 'ABAC actions must be a list')
            for (const action of rule.actions) {
              // An ABAC rule scopes both consoles and data-plane requests: a
              // console action is in `ACTIONS`, a data-plane operation is in
              // the vocabulary. Refusing the latter would
              // make "forbid chat:complete under a data class" unexpressible.
              if (!(ACTIONS as readonly string[]).includes(String(action)) && !isOperation(String(action))) {
                throw new GatewayError('invalid_request', `"${String(action)}" is not a gateway action`)
              }
            }
          }
          const candidate: AbacRule = {
            id: rule.id,
            effect: rule.effect,
            when: rule.when,
            ...(rule.actions !== undefined ? { actions: rule.actions } : {}),
            ...(rule.exclusive !== undefined ? { exclusive: rule.exclusive } : {}),
          }
          // D-abac-authoring: a rule with no producer is dead policy. Refuse it
          // here, so it never reaches the store and the next bundle.
          const issues = lintAbacRules([candidate])
          if (issues.length > 0) {
            throw new GatewayError('invalid_request', issues.map(issue => `${issue.rule}: ${issue.message}`).join('; '))
          }
          const saved = await store.saveAbacRule(context.tenant, candidate)
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return saved
        },
      },
      {
        ...deleteAbacRule,
        action: 'policy:write',
        kind: 'policy',
        handler: async (context, args) => {
          const removed = await store.deleteAbacRule(context.tenant, args[0] ?? '')
          if (!removed) throw new GatewayError('invalid_request', 'no such ABAC rule')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return { deleted: true }
        },
      },
      {
        ...queryAudit,
        action: 'audit:read',
        kind: 'audit',
        handler: async (context, _args, body) => {
          const filter = body as { actor?: unknown; target?: unknown; since?: unknown; limit?: unknown; action?: unknown } | undefined
          return {
            entries: await this.options.audit.query(context.tenant, {
              ...(typeof filter?.actor === 'string' ? { actor: filter.actor } : {}),
              ...(typeof filter?.target === 'string' ? { target: filter.target } : {}),
              ...(typeof filter?.since === 'string' ? { since: filter.since } : {}),
              ...(typeof filter?.limit === 'number' ? { limit: filter.limit } : {}),
              ...(typeof filter?.action === 'string' ? { action: filter.action } : {}),
            }),
            count: await this.options.audit.count(context.tenant),
            chainId: this.options.auditEvidence?.defaultChainId
              ?? (this.options.auditEvidence === undefined ? undefined : [...this.options.auditEvidence.chains.keys()][0]),
          }
        },
      },
      {
        ...searchEgressRoute,
        action: 'audit:read',
        kind: 'audit',
        handler: async (context) => {
          const source = egressSourceOf(this.options)
          if (source === undefined) {
            throw new ApiNotConfiguredError(
              'the egress search is not configured: no data-plane audit chain is attached to this control plane; configure controlPlane.audit.chains, or run the embedded control plane',
            )
          }
          return searchEgress(source, parseEgressQuery(context.query ?? {}), context.tenant.orgId)
        },
      },
      {
        ...readEgressRoute,
        action: 'audit:read',
        kind: 'audit',
        handler: async (context, args) => {
          const source = egressSourceOf(this.options)
          if (source === undefined) {
            throw new ApiNotConfiguredError(
              'the egress search is not configured: no data-plane audit chain is attached to this control plane; configure controlPlane.audit.chains, or run the embedded control plane',
            )
          }
          const seq = Number(args[0])
          if (!Number.isSafeInteger(seq) || seq < 1) {
            throw new GatewayError('invalid_request', 'the egress record id must be a positive integer')
          }
          const detail = await readEgress(source, context.tenant.orgId, seq)
          if (detail === undefined) {
            throw new GatewayError('not_found', `no egress record at ${seq} for this organization`)
          }
          return detail
        },
      },
      {
        // The audit query also accepts a POST, so a filter body can ride on
        // a request that has one.
        method: 'POST',
        path: /^\/admin\/audit\/?$/,
        template: '/admin/audit',
        captureIndex: -1,
        action: 'audit:read',
        kind: 'audit',
        handler: async (context, _args, body) => {
          const filter = body as { actor?: unknown; target?: unknown; since?: unknown; limit?: unknown; action?: unknown } | undefined
          return {
            entries: await this.options.audit.query(context.tenant, {
              ...(typeof filter?.actor === 'string' ? { actor: filter.actor } : {}),
              ...(typeof filter?.target === 'string' ? { target: filter.target } : {}),
              ...(typeof filter?.since === 'string' ? { since: filter.since } : {}),
              ...(typeof filter?.limit === 'number' ? { limit: filter.limit } : {}),
              ...(typeof filter?.action === 'string' ? { action: filter.action } : {}),
            }),
            count: await this.options.audit.count(context.tenant),
            chainId: this.options.auditEvidence?.defaultChainId
              ?? (this.options.auditEvidence === undefined ? undefined : [...this.options.auditEvidence.chains.keys()][0]),
          }
        },
      },
      {
        ...listUsers,
        action: 'scim:read',
        kind: 'scim',
        handler: async (context, _args, body) => {
          const filter = (body as { filter?: unknown } | undefined)?.filter
          return (await this.directory(context.tenant.orgId)).listUsers(typeof filter === 'string' ? filter : undefined)
        },
      },
      {
        ...createUser,
        action: 'scim:write',
        kind: 'scim',
        handler: async (context) => {
          const body = context.body as Partial<ScimUser> & { userName?: unknown } | undefined
          if (typeof body?.userName !== 'string' || body.userName.length === 0) {
            throw new GatewayError('invalid_request', 'a SCIM user needs a userName')
          }
          const user = (await this.directory(context.tenant.orgId)).createUser(body as ScimUser)
          await this.persistScim(context.tenant.orgId)
          return user
        },
      },
      {
        ...readUser,
        action: 'scim:read',
        kind: 'scim',
        handler: async (context, args) => {
          const user = (await this.directory(context.tenant.orgId)).getUser(args[0] ?? '')
          if (user === undefined) throw new GatewayError('invalid_request', 'no such SCIM user')
          return user
        },
      },
      {
        ...patchUser,
        action: 'scim:write',
        kind: 'scim',
        handler: async (context, args) => {
          const directory = await this.directory(context.tenant.orgId)
          if (directory.getUser(args[0] ?? '') === undefined) {
            throw new GatewayError('invalid_request', 'no such SCIM user')
          }
          const user = patchDirectory(() => directory.patchUser(args[0] ?? '', context.body))
          await this.persistScim(context.tenant.orgId)
          return user
        },
      },
      {
        ...deleteUser,
        action: 'scim:write',
        kind: 'scim',
        handler: async (context, args) => {
          if (!(await this.directory(context.tenant.orgId)).deleteUser(args[0] ?? '')) {
            throw new GatewayError('invalid_request', 'no such SCIM user')
          }
          await this.persistScim(context.tenant.orgId)
          return { deleted: true }
        },
      },
      {
        ...listGroups,
        action: 'scim:read',
        kind: 'scim',
        handler: async context => (await this.directory(context.tenant.orgId)).listGroups(),
      },
      {
        ...createGroup,
        action: 'scim:write',
        kind: 'scim',
        handler: async (context) => {
          const body = context.body as Partial<ScimGroup> & { displayName?: unknown } | undefined
          if (typeof body?.displayName !== 'string' || body.displayName.length === 0) {
            throw new GatewayError('invalid_request', 'a SCIM group needs a displayName')
          }
          const group = (await this.directory(context.tenant.orgId)).createGroup(body as ScimGroup)
          await this.persistScim(context.tenant.orgId)
          return group
        },
      },
      {
        ...readGroup,
        action: 'scim:read',
        kind: 'scim',
        handler: async (context, args) => {
          const group = (await this.directory(context.tenant.orgId)).getGroup(args[0] ?? '')
          if (group === undefined) throw new GatewayError('invalid_request', 'no such SCIM group')
          return group
        },
      },
      {
        ...patchGroup,
        action: 'scim:write',
        kind: 'scim',
        handler: async (context, args) => {
          const directory = await this.directory(context.tenant.orgId)
          if (directory.getGroup(args[0] ?? '') === undefined) {
            throw new GatewayError('invalid_request', 'no such SCIM group')
          }
          const group = patchDirectory(() => directory.patchGroup(args[0] ?? '', context.body))
          await this.persistScim(context.tenant.orgId)
          return group
        },
      },
      {
        ...deleteGroup,
        action: 'scim:write',
        kind: 'scim',
        handler: async (context, args) => {
          if (!(await this.directory(context.tenant.orgId)).deleteGroup(args[0] ?? '')) {
            throw new GatewayError('invalid_request', 'no such SCIM group')
          }
          await this.persistScim(context.tenant.orgId)
          return { deleted: true }
        },
      },
      {
        ...readBudgets,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const [version, tags, limits, rateLimits, exceptions, units, states] = await Promise.all([
            store.budgetVersion(context.tenant),
            store.listBudgetTags(context.tenant),
            store.listBudgetLimits(context.tenant),
            store.listRateLimits(context.tenant),
            store.listBudgetExceptions(context.tenant),
            store.listOrgUnits(context.tenant),
            this.options.artifactStates?.budget(),
          ])
          return {
            version,
            tags: withPublicationState(tags, states?.tags),
            limits: withPublicationState(limits, states?.limits),
            rateLimits: withPublicationState(rateLimits, states?.rateLimits),
            exceptions: withPublicationState(exceptions, states?.exceptions),
            units,
          }
        },
      },
      {
        ...budgetVersion,
        action: 'budget:read',
        kind: 'budget',
        handler: async context => ({ generation: await store.budgetVersion(context.tenant) }),
      },
      {
        ...budgetSnapshot,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const projected = this.bundleProjection()?.budgetSnapshot?.()
          if (projected !== undefined) return projected
          const snapshot = await store.budgetSnapshot(context.tenant)
          // Signing is retired: the snapshot is the raw
          // document plus a stable content id. The bundle envelope is the only
          // signature, so the response carries no `signature` member.
          return {
            snapshot,
            contentDigest: snapshotContentDigest(snapshot),
          }
        },
      },
      {
        ...verifyBudgetSnapshot,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const projected = this.bundleProjection()?.budgetSnapshot?.()
          const projectedSnapshot = projectedSnapshotOf(projected)
          const snapshot = projectedSnapshot ?? await store.budgetSnapshot(context.tenant)
          const validation = validateSnapshot(snapshot)
          const contentDigest = snapshotContentDigest(snapshot)
          const projectedDigest = projectedDigestOf(projected)
          const digestMatches = projectedDigest === undefined || projectedDigest === contentDigest
          const ok = validation.ok && digestMatches
          return {
            ok,
            ...(validation.ok
              ? (digestMatches ? {} : { reason: 'the projected snapshot digest does not match its content' })
              : { reason: validation.reason }),
            generation: snapshot.generation,
            counts: {
              tags: snapshot.tags?.length ?? 0,
              limits: snapshot.limits.length,
              rateLimits: snapshot.rateLimits?.length ?? 0,
              exceptions: snapshot.exceptions.length,
            },
            // No HMAC is produced or checked; the bundle is the signature.
            contentDigest,
          }
        },
      },
      {
        ...listBudgetTags,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const states = await this.options.artifactStates?.budget()
          return withPublicationState(await store.listBudgetTags(context.tenant), states?.tags)
        },
      },
      {
        ...createBudgetTag,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('budget_tag'),
        handler: async (context) => {
          const body = context.body as { id?: unknown; name?: unknown } | undefined
          if (typeof body?.name !== 'string' || body.name.length === 0) throw new GatewayError('invalid_request', 'a budget tag needs a name')
          const created = await store.createBudgetTag(context.tenant, {
            ...(typeof body.id === 'string' ? { id: body.id } : {}),
            name: body.name,
          })
          // A budget write is an authoring act: stage the draft that carries it
          // so the change is publishable and reads as `drafted`.
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return created
        },
      },
      {
        ...deleteBudgetTag,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('budget_tag'),
        handler: async (context, args) => {
          if (!await store.deleteBudgetTag(context.tenant, args[0] ?? '')) throw new GatewayError('invalid_request', 'no such budget tag')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return { deleted: true }
        },
      },
      {
        ...listBudgetLimits,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const states = await this.options.artifactStates?.budget()
          return withPublicationState(await store.listBudgetLimits(context.tenant), states?.limits)
        },
      },
      {
        ...budgetConsumption,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const now = this.options.now?.() ?? new Date()
          // The data plane pushes live reservation counters with its catalog.
          // Prefer them: a deployment with usage shipping off still enforces
          // budgets, and an empty ledger must not read as zero spend.
          const shipped = {
            computedAt: now.toISOString(),
            timezone: await store.budgetTimezone(context.tenant),
            source: 'shipped' as const,
            entries: await store.budgetConsumption(context.tenant, now),
          }
          // The ledger roll-up is durable and windowed; when it has real spend,
          // it wins over the data plane's per-process counter (which restarts
          // at zero). The live view is the fallback for deployments that do
          // not ship usage at all.
          if (shipped.entries.some(entry => entry.spentMicros > 0)) return shipped
          const catalog = await store.loadCatalog(context.tenant)
          return liveBudgetConsumptionOf(catalog) ?? shipped
        },
      },
      {
        ...createBudgetLimit,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('budget_limit'),
        handler: async (context) => {
          const body = context.body as Record<string, unknown> | undefined
          assertBudgetLimitBody(body)
          const created = await store.createBudgetLimit(context.tenant, {
            ...(typeof body?.id === 'string' ? { id: body.id } : {}),
            targetKind: body?.targetKind as BudgetTargetKind,
            targetId: String(body?.targetId ?? ''),
            window: body?.window as BudgetWindowName,
            ...(typeof body?.warnMicros === 'number' ? { warnMicros: body.warnMicros } : {}),
            ...(typeof body?.hardMicros === 'number' ? { hardMicros: body.hardMicros } : {}),
            ...(typeof body?.anchorAt === 'string' ? { anchorAt: body.anchorAt } : {}),
          })
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return created
        },
      },
      {
        ...updateBudgetLimit,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('budget_limit'),
        handler: async (context, args) => {
          const body = context.body as { warnMicros?: unknown; hardMicros?: unknown } | undefined
          const input: { warnMicros?: number | null; hardMicros?: number | null } = {}
          if (body?.warnMicros === null || typeof body?.warnMicros === 'number') input.warnMicros = body.warnMicros as number | null
          if (body?.hardMicros === null || typeof body?.hardMicros === 'number') input.hardMicros = body.hardMicros as number | null
          const updated = await store.updateBudgetLimit(context.tenant, args[0] ?? '', input)
          if (updated === undefined) throw new GatewayError('invalid_request', 'no such budget limit')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return updated
        },
      },
      {
        ...deleteBudgetLimit,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('budget_limit'),
        handler: async (context, args) => {
          if (!await store.deleteBudgetLimit(context.tenant, args[0] ?? '')) throw new GatewayError('invalid_request', 'no such budget limit')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return { deleted: true }
        },
      },
      {
        ...listRateLimits,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const states = await this.options.artifactStates?.budget()
          return withPublicationState(await store.listRateLimits(context.tenant), states?.rateLimits)
        },
      },
      {
        ...createRateLimit,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('rate_limit'),
        handler: async (context) => {
          const body = context.body as Record<string, unknown> | undefined
          assertRateLimitBody(body)
          const created = await store.createRateLimit(context.tenant, {
            ...(typeof body?.id === 'string' ? { id: body.id } : {}),
            targetKind: body?.targetKind as BudgetTargetKind,
            targetId: String(body?.targetId ?? ''),
            ...(typeof body?.rpm === 'number' ? { rpm: body.rpm } : {}),
            ...(typeof body?.tpm === 'number' ? { tpm: body.tpm } : {}),
          })
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return created
        },
      },
      {
        ...updateRateLimit,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('rate_limit'),
        handler: async (context, args) => {
          const body = context.body as { rpm?: unknown; tpm?: unknown } | undefined
          const input: { rpm?: number | null; tpm?: number | null } = {}
          if (body?.rpm === null || typeof body?.rpm === 'number') input.rpm = body.rpm as number | null
          if (body?.tpm === null || typeof body?.tpm === 'number') input.tpm = body.tpm as number | null
          const updated = await store.updateRateLimit(context.tenant, args[0] ?? '', input)
          if (updated === undefined) throw new GatewayError('invalid_request', 'no such rate limit')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return updated
        },
      },
      {
        ...deleteRateLimit,
        action: 'budget:write',
        kind: 'budget',
        auditTarget: budgetAuditTarget('rate_limit'),
        handler: async (context, args) => {
          if (!await store.deleteRateLimit(context.tenant, args[0] ?? '')) throw new GatewayError('invalid_request', 'no such rate limit')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return { deleted: true }
        },
      },
      {
        ...listBudgetExceptions,
        action: 'budget:read',
        kind: 'budget',
        handler: async (context) => {
          const states = await this.options.artifactStates?.budget()
          return withPublicationState(await store.listBudgetExceptions(context.tenant), states?.exceptions)
        },
      },
      {
        ...createBudgetException,
        action: 'budget:write',
        kind: 'budget',
        handler: async (context) => {
          const body = context.body as Record<string, unknown> | undefined
          assertBudgetExceptionBody(body)
          const created = await store.createBudgetException(context.tenant, {
            ...(typeof body?.id === 'string' ? { id: body.id } : {}),
            targetKind: body?.targetKind as BudgetTargetKind,
            targetId: String(body?.targetId ?? ''),
            window: body?.window as BudgetWindowName,
            extraMicros: Number(body?.extraMicros ?? 0),
            expiresAt: String(body?.expiresAt ?? ''),
          })
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return created
        },
      },
      {
        ...deleteBudgetException,
        action: 'budget:write',
        kind: 'budget',
        handler: async (context, args) => {
          if (!await store.deleteBudgetException(context.tenant, args[0] ?? '')) throw new GatewayError('invalid_request', 'no such budget exception')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return { deleted: true }
        },
      },
      {
        ...revokeServiceAccount,
        action: 'key:revoke',
        kind: 'key',
        handler: async (context) => {
          const body = context.body as Record<string, unknown> | undefined
          assertRevocationBody(body)
          await store.revokeServiceAccount(context.tenant, {
            jti: String(body?.jti ?? ''),
            principalId: String(body?.principalId ?? ''),
            expiresAt: String(body?.expiresAt ?? ''),
            ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}),
          })
          // D-credential-staging: the denylist rides in the next signed bundle,
          // so revoke is visible to every data plane without a round trip.
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return { revoked: true }
        },
      },
      {
        ...listRevocations,
        action: 'key:read',
        kind: 'key',
        handler: async context => store.listServiceAccountRevocations(context.tenant),
      },
      {
        ...listKeys,
        action: 'key:read',
        kind: 'key',
        handler: async (context) => {
          if (this.options.keys === undefined) throw new GatewayError('invalid_request', 'key management is not configured')
          const states = await this.options.artifactStates?.keys()
          return withPublicationState(await this.options.keys.list(context.tenant), states)
        },
      },
      {
        ...issueKey,
        action: 'key:issue',
        kind: 'key',
        handler: async (context) => {
          if (this.options.keys === undefined) throw new GatewayError('invalid_request', 'key management is not configured')
          const body = context.body as Partial<IssueControlKeyInput> | undefined
          if (typeof body?.name !== 'string' || body.name.length === 0) throw new GatewayError('invalid_request', 'a key needs a name')
          await this.assertAllOperationsIssue(context, body.operations)
          const issued = await this.options.keys.issue(context.tenant, body as IssueControlKeyInput)
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return issued
        },
      },
      {
        ...updateKey,
        action: 'key:update',
        kind: 'key',
        handler: async (context, args) => {
          if (this.options.keys === undefined) throw new GatewayError('invalid_request', 'key management is not configured')
          const body = (context.body ?? {}) as UpdateControlKeyInput
          await this.assertAllOperationsIssue(context, body.operations)
          const updated = await this.options.keys.update(
            context.tenant,
            args[0] ?? '',
            body,
          )
          if (updated === undefined) throw new GatewayError('invalid_request', 'no such key')
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return updated
        },
      },
      {
        ...rotateKey,
        action: 'key:rotate',
        kind: 'key',
        handler: async (context, args) => {
          if (this.options.keys === undefined) throw new GatewayError('invalid_request', 'key management is not configured')
          const id = args[0] ?? ''
          if (!(await this.options.keys.list(context.tenant)).some(key => key.id === id)) {
            throw new GatewayError('invalid_request', 'no such key')
          }
          const body = context.body as { overlapMs?: unknown } | undefined
          const overlap = typeof body?.overlapMs === 'number' ? body.overlapMs : 0
          const rotated = await this.options.keys.rotate(context.tenant, id, overlap)
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return rotated
        },
      },
      {
        ...revokeKey,
        action: 'key:revoke',
        kind: 'key',
        handler: async (context, args) => {
          if (this.options.keys === undefined) throw new GatewayError('invalid_request', 'key management is not configured')
          const id = args[0] ?? ''
          if (!(await this.options.keys.list(context.tenant)).some(key => key.id === id)) {
            throw new GatewayError('invalid_request', 'no such key')
          }
          const revoked = await this.options.keys.revoke(context.tenant, id)
          await this.options.onPolicyChanged?.(context.subject.principalId)
          return revoked
        },
      },
      {
        ...verifyAudit,
        action: 'audit:verify',
        kind: 'audit',
        // The generic append records a bare 'allow'; this route writes its own
        // entry with the verdict so the history can show the actual result.
        auditable: false,
        handler: async (context): Promise<AuditVerification> => {
          const audit = this.options.auditEvidence
          if (audit === undefined) {
            // Name the chain: `GET /admin/api/status` reports the *ledger*
            // chain, so a bare "no audit chain" reads as a contradiction.
            throw new ApiNotConfiguredError(
              'no audit evidence chain is configured for verification (the ledger chain is what /admin/api/status reports)',
            )
          }
          const body = context.body as { chainId?: unknown; expectedHead?: unknown } | undefined
          const chainId = typeof body?.chainId === 'string'
            ? body.chainId
            : audit.defaultChainId ?? [...audit.chains.keys()][0]
          const source = chainId === undefined ? undefined : audit.chains.get(chainId)
          if (chainId === undefined || source === undefined) {
            throw new GatewayError('invalid_request', `no audit chain named "${chainId ?? ''}"`)
          }
          const expectedHead = parseChainHead(body?.expectedHead)
          const result = await verifyAuditChain(source, {
            ...(expectedHead === undefined ? {} : { expectedHead }),
            now: new Date(),
          })
          await this.options.audit.append({
            ...this.auditEntry(
              context.requestId, context.subject, 'audit:verify', 'audit',
              context.resource.id, 'allow', undefined, context.resource.scope,
            ),
            payload: verificationTrailPayload(result, expectedHead !== undefined),
          })
          return result
        },
      },
      {
        ...exportAuditPack,
        action: 'audit:read',
        kind: 'audit',
        // A read that produces a durable artefact is audited explicitly below,
        // with the window and record count in the payload.
        auditable: false,
        handler: async (context, _args, body): Promise<AuditPackExport> => {
          if (this.options.auditExport === undefined) {
            throw new ApiNotConfiguredError('audit evidence export is not configured')
          }
          const input = body as AuditPackWindow | undefined
          if (input?.last !== undefined && (!Number.isSafeInteger(input.last) || input.last < 1 || input.last > 100_000)) {
            throw new GatewayError('invalid_request', 'last must be an integer between 1 and 100000')
          }
          if (input?.days !== undefined && (!Number.isSafeInteger(input.days) || input.days < 1 || input.days > 3650)) {
            throw new GatewayError('invalid_request', 'days must be an integer between 1 and 3650')
          }
          if (input?.from !== undefined && (!Number.isSafeInteger(input.from) || input.from < 1)) {
            throw new GatewayError('invalid_request', 'from must be a positive integer sequence')
          }
          if (input?.to !== undefined && (!Number.isSafeInteger(input.to) || input.to < 1)) {
            throw new GatewayError('invalid_request', 'to must be a positive integer sequence')
          }
          if (input?.from !== undefined && input.to !== undefined && input.from > input.to) {
            throw new GatewayError('invalid_request', 'from must not exceed to')
          }
          const window: AuditPackWindow = {
            ...(input?.last === undefined ? {} : { last: input.last }),
            ...(input?.days === undefined ? {} : { days: input.days }),
            ...(input?.from === undefined ? {} : { from: input.from }),
            ...(input?.to === undefined ? {} : { to: input.to }),
          }
          const pack = await this.options.auditExport.exportPack(window)
          await this.options.audit.append(this.auditEntry(
            context.requestId, context.subject, 'audit:read', 'audit',
            context.resource.id, 'allow',
            `export pack: ${pack.window} · ${pack.records} records · signed=${pack.signed}`,
            context.resource.scope,
          ))
          return pack
        },
      },
      {
        ...readSession,
        action: 'session:read',
        kind: 'org',
        handler: async context => ({
          subject: context.subject,
          // The effective scope, not the account's home scope: a delegated
          // admin is entitled to its subtree, and the shell renders what the
          // session response says. `subject.scope` still carries the home
          // scope, so a reader can tell the two apart.
          scope: context.resource.scope,
          roles: context.subject.roles,
          capabilities: this.options.capabilities?.(context.subject) ?? [],
        }),
      },
      {
        ...readCredential,
        action: 'credential:write',
        kind: 'org',
        handler: async context => {
          const credentials = this.options.credentials
          if (credentials === undefined) throw new ApiNotConfiguredError('the console credential store is not configured')
          return {
            principalId: context.subject.principalId,
            ...await credentials.status(context.tenant, context.subject.principalId),
          }
        },
      },
      {
        ...changeCredential,
        action: 'credential:write',
        kind: 'org',
        handler: async context => {
          const credentials = this.options.credentials
          if (credentials === undefined) throw new ApiNotConfiguredError('the console credential store is not configured')
          const body = context.body as { credential?: unknown; confirm?: unknown } | undefined
          const credential = typeof body?.credential === 'string' ? body.credential : ''
          const confirm = typeof body?.confirm === 'string' ? body.confirm : ''
          if (credential.length === 0) throw new GatewayError('invalid_request', 'a new credential is required')
          if (credential !== confirm) throw new GatewayError('invalid_request', 'the confirmation does not match')
          return {
            principalId: context.subject.principalId,
            ...await credentials.change(context.tenant, context.subject.principalId, credential),
          }
        },
      },
      {
        ...readSettings,
        action: 'org:read',
        kind: 'org',
        handler: async () => {
          if (this.options.settings === undefined) throw new GatewayError('invalid_request', 'settings are not configured')
          return this.options.settings()
        },
      },
      {
        ...readCatalog,
        action: 'policy:read',
        kind: 'policy',
        handler: async (context) => {
          const projected = this.bundleProjection()?.catalog?.()
          // Once a price card is published, loadCatalog() becomes a price-only
          // projection: it no longer carries the runtime report's
          // plugins, telemetry or guardrail pack. Read the raw report as well,
          // so publishing prices cannot blank the Plugins and Content Safety
          // screens. The authored price fields still win in the merge below.
          const reported = await store.loadReportedCatalog(context.tenant)
          const snapshot = await store.loadCatalog(context.tenant)
          if (projected === undefined && snapshot === undefined && reported === undefined) {
            throw new GatewayError('invalid_request', 'the data plane has not reported a catalog yet')
          }
          const projectedRecord = isRecord(projected) ? projected : undefined
          // Freshness belongs to the data plane; fall back to the snapshot for
          // stores that have only ever held a legacy report.
          const reportedRecord = isRecord(reported) ? reported : isRecord(snapshot) ? snapshot : undefined
          // The bundle projection now carries the live registry generation;
          // the runtime report owns plugins, telemetry and guardrail tallies.
          // Both screens share one catalog shape, so merge rather than replace.
          const merged: Record<string, unknown> = {
            ...(reportedRecord ?? {}),
            ...(snapshot === undefined ? {} : snapshot as Record<string, unknown>),
            ...(projectedRecord ?? {}),
          }
          const registry = await this.options.artifactStates?.registry()
          if (registry !== undefined) {
            merged['models'] = withPublicationState(Array.isArray(merged['models']) ? merged['models'] : [], registry.models)
            merged['providers'] = withPublicationState(Array.isArray(merged['providers']) ? merged['providers'] : [], registry.providers)
          }
          // One wire unit for the screen: normalize after the merge so both the
          // runtime report and the signed registry projection are covered. Keep
          // per-model runtime provenance when the projection replaces the rows.
          merged['models'] = withReportedPriceSourceIds(
            withNormalizedPricing(withSku(merged['models'])),
            reportedRecord?.['models'],
          )
          merged['providers'] = withMockFacts(merged['providers'])
          // The bundle projection deliberately names only source and fetch time;
          // the runtime report owns freshness. A shallow spread would erase
          // `stale` and `ageSeconds`, so merge this one object field by field
          // and keep the honest value from whichever side reported it.
          const projectedCatalog = isRecord(projectedRecord?.['catalog']) ? projectedRecord!['catalog'] : undefined
          const reportedCatalog = isRecord(reportedRecord?.['catalog']) ? reportedRecord!['catalog'] : undefined
          if (projectedCatalog !== undefined || reportedCatalog !== undefined) {
            merged['catalog'] = {
              ...(reportedCatalog ?? {}),
              ...(projectedCatalog ?? {}),
              stale: isBoolean(projectedCatalog?.['stale'])
                ? projectedCatalog!['stale']
                : isBoolean(reportedCatalog?.['stale']) ? reportedCatalog!['stale'] : false,
            }
          }
          const priceStates = await this.options.artifactStates?.priceCatalog()
          const rateCard = merged['rateCard']
          if (priceStates !== undefined && typeof rateCard === 'object' && rateCard !== null && !Array.isArray(rateCard)) {
            const skus = (rateCard as Record<string, unknown>)['skus']
            if (typeof skus === 'object' && skus !== null && !Array.isArray(skus)) {
              const decorated: Record<string, unknown> = {}
              for (const [id, rate] of Object.entries(skus as Record<string, unknown>)) {
                decorated[id] = typeof rate === 'object' && rate !== null && !Array.isArray(rate)
                  ? { ...rate as Record<string, unknown>, state: priceStates.get(id) ?? 'drafted' }
                  : rate
              }
              merged['rateCard'] = { ...(rateCard as Record<string, unknown>), skus: decorated }
            }
          }
          return merged
        },
      },
      {
        ...readPriceCatalog,
        action: 'policy:read',
        kind: 'policy',
        // The price half of a Revert reads the section that bills, not the
        // merged inventory. Absent provenance stays absent; the route
        // is a read of what the control plane holds, never a fetch or a write.
        handler: async (context) => {
          const projected = this.bundleProjection()?.catalog?.()
          const snapshot = await store.loadCatalog(context.tenant)
          const section = isRecord(projected) ? projected : isRecord(snapshot) ? snapshot : undefined
          const catalog = isRecord(section?.['catalog']) ? section!['catalog'] as Record<string, unknown> : undefined
          const rateCard = isRecord(section?.['rateCard']) ? section!['rateCard'] as Record<string, unknown> : undefined
          const skus = isRecord(rateCard?.['skus']) ? Object.keys(rateCard!['skus'] as Record<string, unknown>) : []
          // Provenance. The service owns the active/loaded distinction;
          // this route only carries it to the console.
          const status = this.options.pricing === undefined
            ? undefined
            : await this.options.pricing.catalogStatus(context.tenant)
          // The prices the console edits live in the authored catalog, not in
          // the reported registry section above. Read the billed row so the
          // matrix can show persisted provenance (origin/sourceId) after a
          // reload or a publish instead of re-deriving it from descriptors.
          let authoredItems: unknown = undefined
          try {
            const activePrices = await store.loadPriceCatalogActive(context.tenant)
            if (activePrices !== undefined) {
              const parsed: unknown = JSON.parse(activePrices.document)
              if (isRecord(parsed) && Array.isArray(parsed['items'])) authoredItems = parsed['items']
            }
          } catch {
            // The reported section above still answers the route: an older
            // store, or a malformed row, must not turn a read into a 500.
            authoredItems = undefined
          }
          return {
            ...(Array.isArray(authoredItems) && authoredItems.length > 0
              ? { items: authoredItems.filter(item => isRecord(item)) }
              : {}),
            ...(typeof section?.['generation'] === 'number' ? { generation: section['generation'] } : {}),
            ...(catalog !== undefined && typeof catalog['source'] === 'string' ? { source: catalog['source'] } : {}),
            ...(catalog !== undefined && typeof catalog['fetchedAt'] === 'string' ? { fetchedAt: catalog['fetchedAt'] } : {}),
            ...(catalog !== undefined && isBoolean(catalog['stale']) ? { stale: catalog['stale'] } : {}),
            ...(skus.length > 0 ? { skus } : {}),
            ...(status === undefined ? {} : {
              activeGeneration: status.activeGeneration,
              loadedGeneration: status.loadedGeneration,
              ...(status.source === undefined ? {} : { source: status.source }),
              ...(status.publishedAt === undefined ? {} : { publishedAt: status.publishedAt }),
              ...(status.publishedBy === undefined ? {} : { publishedBy: status.publishedBy }),
            }),
          }
        },
      },
      // The service owns every decision; these handlers only
      // gate authority and translate an absent port into an honest 501. Both
      // reads use `price:read` so the billing viewer can see settings and the
      // source library; every write uses `registry:write`, so an operator can
      // change them and a caller without it gets a 403.
      {
        ...readPricingSettings,
        action: 'price:read',
        kind: 'price',
        handler: async (context) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('pricing settings are not configured')
          return this.options.pricing.settings(context.tenant)
        },
      },
      {
        ...writePricingSettings,
        action: 'registry:write',
        kind: 'price',
        handler: async (context, _args, body) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('pricing settings are not configured')
          const input = body as { exchange?: unknown; currency?: unknown } | undefined
          return this.options.pricing.updateSettings(context.tenant, {
            ...(typeof input?.exchange === 'number' ? { exchange: input.exchange } : {}),
            ...(typeof input?.currency === 'string' ? { currency: input.currency } : {}),
          }, context.subject.principalId)
        },
      },
      {
        ...listPriceSources,
        action: 'price:read',
        kind: 'price',
        handler: async (context) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('the price source library is not configured')
          return this.options.pricing.sources(context.tenant)
        },
      },
      {
        ...readPriceSourceRates,
        action: 'price:read',
        kind: 'price',
        handler: async (context) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('the price source library is not configured')
          const query = context.query ?? {}
          const source = query['source']
          const sku = query['sku']
          if (source === undefined || source.length === 0) throw new GatewayError('invalid_request', 'source is required')
          if (sku === undefined || sku.length === 0) throw new GatewayError('invalid_request', 'sku is required')
          return this.options.pricing.sourceRates(context.tenant, source, sku)
        },
      },
      {
        ...activatePriceSource,
        action: 'registry:write',
        kind: 'price',
        handler: async (context, _args, body) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('the price source library is not configured')
          const input = body as { sourceId?: unknown } | undefined
          if (typeof input?.sourceId !== 'string' || input.sourceId.length === 0) {
            throw new GatewayError('invalid_request', 'sourceId is required')
          }
          return this.options.pricing.activate(context.tenant, input.sourceId, context.subject.principalId)
        },
      },
      {
        ...syncPriceCatalog,
        action: 'registry:write',
        kind: 'price',
        handler: async (context, _args, body) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('the price catalog is not configured')
          const input = body as {
            convert?: unknown; overwriteProtected?: unknown; skus?: unknown
          } | undefined
          const query = context.query ?? {}
          const skus = Array.isArray(input?.skus)
            ? input.skus.filter((sku): sku is string => typeof sku === 'string')
            : undefined
          return this.options.pricing.sync(context.tenant, {
            convert: input?.convert === true || query['convert'] === '1' || query['convert'] === 'true',
            overwriteProtected: input?.overwriteProtected === true,
            ...(skus === undefined ? {} : { skus }),
          }, context.subject.principalId)
        },
      },
      {
        ...savePriceCatalogDraft,
        action: 'registry:write',
        kind: 'price',
        // A draft save is an audited pricing write, but it never moves money:
        // the service validates the mapped rows and carries the generation
        // through unchanged. Refuse it while a publish is in flight so an edit
        // cannot race the generation being signed.
        handler: async (context, _args, body) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('the price catalog is not configured')
          if (this.catalogPublishInFlight) throw new PublishInProgressError()
          return this.options.pricing.saveDraft(
            context.tenant, body as SavePriceCatalogDraftInput | undefined, context.subject.principalId,
          )
        },
      },
      {
        ...publishPriceCatalog,
        action: 'registry:write',
        kind: 'price',
        // The route writes the audit row (a committed publication, never a
        // transaction that may roll back). A second publish while one is in
        // flight is refused visibly rather than racing the generation.
        handler: async (context) => {
          if (this.options.pricing === undefined) throw new ApiNotConfiguredError('the price catalog is not configured')
          if (this.catalogPublishInFlight) throw new PublishInProgressError()
          this.catalogPublishInFlight = true
          try {
            const bundle = this.options.gatewayBundle
            // In bundle mode the publish also creates a version. Refuse a
            // retention conflict before moving the active price row at all.
            if (bundle !== undefined) {
              await this.options.store.assertBundlePublishRetention?.(context.tenant)
            }
            const result = await this.options.pricing.publish(context.tenant, context.subject.principalId)
            if (bundle !== undefined) {
              const current = await bundle.current()
              const deployment = current?.sections?.['deploymentConfig']?.document
              if (isRecord(deployment)) {
                await bundle.publishNow({
                  document: deployment,
                  actor: context.subject.principalId,
                  reason: `price catalog generation ${result.activeGeneration}`,
                })
              }
            }
            return result
          } finally {
            this.catalogPublishInFlight = false
          }
        },
      },
      {
        ...readAdminStatus,
        action: 'policy:read',
        kind: 'policy',
        // A status read is a diagnostic poll, not an admin action worth a row
        // in the audit trail; the report itself is the durable fact.
        auditable: false,
        handler: async (context) => {
          // The installer ships its status in the runtime report. Once a
          // price card is published loadCatalog() no longer carries it, so
          // read the raw report first and keep the snapshot as the fallback.
          const reported = await store.loadReportedCatalog(context.tenant) as { bundleStatus?: unknown } | undefined
          const snapshot = await store.loadCatalog(context.tenant) as { bundleStatus?: unknown } | undefined
          const bundleStatus = reported?.bundleStatus ?? snapshot?.bundleStatus
          if (bundleStatus === undefined) throw new ApiNotConfiguredError('gateway config bundle status is not configured')
          return { controlPlane: { gatewayConfigBundle: bundleStatus } }
        },
      },
      {
        ...writeRuntimeReport,
        action: 'policy:write',
        kind: 'policy',
        handler: async (context) => {
          await store.saveCatalog(context.tenant, context.body)
          return { accepted: true }
        },
      },
      {
        // Design decision 17: POST /admin/catalog was the data-plane runtime
        // report. The route stays registered so a stale publisher gets an
        // explicit `410 gone` naming the replacement rather than a `404` that
        // reads as "unknown route"; the named refusal never accepts a write.
        ...writeCatalog,
        action: 'policy:write',
        kind: 'policy',
        handler: async () => {
          throw new ApiGoneError(
            '/admin/api/admin/runtime-report',
            'the runtime report route moved; POST /admin/api/admin/runtime-report is the authoritative data-plane report',
          )
        },
      },
      {
        // D-C2: the prefix-discipline linter, over the control plane so the
        // console can run it. The command line and the data plane call the same
        // function, so the three surfaces cannot disagree about a span.
        ...lintCache,
        action: 'policy:read',
        kind: 'policy',
        handler: async (context) => {
          const text = (context.body as { text?: unknown } | undefined)?.text
          if (typeof text !== 'string' || text.length === 0) {
            throw new GatewayError('invalid_request', 'the body must carry a non-empty "text" string')
          }
          if (text.length > 1_000_000) throw new GatewayError('invalid_request', 'the text is too large to lint')
          const findings = lintPrefix(text)
          return { clean: findings.length === 0, findings }
        },
      },
      {
        // D-C2: the advisor. The multipliers come from the registry bundle the
        // control plane distributes, so the console prices against the same
        // card the data plane will bill with.
        ...readCacheEconomics,
        action: 'price:read',
        kind: 'price',
        handler: async (context) => {
          const model = context.query?.['model'] ?? ''
          if (model.length === 0) throw new GatewayError('invalid_request', 'the query needs a model')
          const prefixTokens = Number(context.query?.['prefixTokens'] ?? '10000')
          const calls = Number(context.query?.['calls'] ?? '5')
          if (!Number.isInteger(prefixTokens) || prefixTokens < 0) {
            throw new GatewayError('invalid_request', 'prefixTokens must be a non-negative integer')
          }
          if (!Number.isInteger(calls) || calls < 1) throw new GatewayError('invalid_request', 'calls must be an integer of at least 1')
          const registry = this.options.registry
          // The control plane's lookup reads the signed bundle; the
          // fallback chain and the envelope are the shared advisor's job.
          const priceOf: CachePriceLookup = (candidate) => {
            const bundle = registry?.current()
            if (bundle === undefined) {
              throw new ApiNotConfiguredError('no registry bundle has been published')
            }
            const descriptor = bundle.models.find(entry => (
              typeof entry === 'object' && entry !== null && (entry as { id?: unknown }).id === candidate
            ))
            if (descriptor === undefined) throw new GatewayError('invalid_request', `the registry has no model "${candidate}"`)
            const pricing = cachePriceOf(descriptor)
            if (pricing === undefined) {
              throw new GatewayError('invalid_request', `model "${candidate}" has no input price, so the cache multipliers cannot be derived`)
            }
            return pricing
          }
          return economicsFor(model, prefixTokens, calls, priceOf)
        },
      },
      {
        ...updateDepartment,
        action: 'org:write',
        kind: 'department',
        handler: async (context, args) => {
          const body = context.body as { name?: unknown } | undefined
          if (typeof body?.name !== 'string' || body.name.length === 0) throw new GatewayError('invalid_request', 'a unit needs a name')
          if (!await store.renameUnit(context.tenant, args[0] ?? '', body.name)) throw new GatewayError('invalid_request', 'no such department')
          return { id: args[0], name: body.name }
        },
      },
      {
        ...deleteDepartmentRoute,
        action: 'org:write',
        kind: 'department',
        handler: async (context, args) => {
          if (!await store.deleteUnitByKind(context.tenant, args[0] ?? '', 'department')) throw new GatewayError('invalid_request', 'no such department')
          return { deleted: true }
        },
      },
      {
        ...updateTeam,
        action: 'org:write',
        kind: 'team',
        handler: async (context, args) => {
          const body = context.body as { name?: unknown } | undefined
          if (typeof body?.name !== 'string' || body.name.length === 0) throw new GatewayError('invalid_request', 'a unit needs a name')
          if (!await store.renameUnit(context.tenant, args[0] ?? '', body.name)) throw new GatewayError('invalid_request', 'no such team')
          return { id: args[0], name: body.name }
        },
      },
      {
        ...deleteTeam,
        action: 'org:write',
        kind: 'team',
        handler: async (context, args) => {
          if (!await store.deleteUnitByKind(context.tenant, args[0] ?? '', 'team')) throw new GatewayError('invalid_request', 'no such team')
          return { deleted: true }
        },
      },
      {
        ...updateProject,
        action: 'org:write',
        kind: 'project',
        handler: async (context, args) => {
          const body = context.body as { name?: unknown } | undefined
          if (typeof body?.name !== 'string' || body.name.length === 0) throw new GatewayError('invalid_request', 'a unit needs a name')
          if (!await store.renameUnit(context.tenant, args[0] ?? '', body.name)) throw new GatewayError('invalid_request', 'no such project')
          return { id: args[0], name: body.name }
        },
      },
      {
        ...deleteProject,
        action: 'org:write',
        kind: 'project',
        handler: async (context, args) => {
          if (!await store.deleteUnitByKind(context.tenant, args[0] ?? '', 'project')) throw new GatewayError('invalid_request', 'no such project')
          return { deleted: true }
        },
      },
      {
        ...updateApplication,
        action: 'org:write',
        kind: 'application',
        handler: async (context, args) => {
          const body = context.body as { name?: unknown } | undefined
          if (typeof body?.name !== 'string' || body.name.length === 0) throw new GatewayError('invalid_request', 'a unit needs a name')
          if (!await store.renameUnit(context.tenant, args[0] ?? '', body.name)) throw new GatewayError('invalid_request', 'no such application')
          return { id: args[0], name: body.name }
        },
      },
      {
        ...deleteApplication,
        action: 'org:write',
        kind: 'application',
        handler: async (context, args) => {
          if (!await store.deleteUnitByKind(context.tenant, args[0] ?? '', 'application')) throw new GatewayError('invalid_request', 'no such application')
          return { deleted: true }
        },
      },
      {
        ...readPolicyBundle,
        action: 'policy:read',
        kind: 'policy',
        handler: async () => {
          const projected = this.bundleProjection()?.policyBundle?.()
          if (projected !== undefined) return projected
          const bundle = this.options.policyBundle?.()
          if (bundle === undefined) throw new GatewayError('invalid_request', 'no policy bundle has been compiled')
          return bundle
        },
      },
      {
        ...recompilePolicy,
        action: 'policy:write',
        kind: 'policy',
        handler: async (context) => {
          if (this.options.onPolicyChanged === undefined) throw new GatewayError('invalid_request', 'policy distribution is not configured')
          await this.options.onPolicyChanged(context.subject.principalId)
          const bundle = this.options.policyBundle?.()
          if (bundle === undefined) throw new GatewayError('invalid_request', 'no policy bundle has been compiled')
          return bundle
        },
      },
      {
        ...readGuardrail,
        action: 'policy:read',
        kind: 'policy',
        handler: async (context) => {
          const policy = await store.loadGuardrailPolicy(context.tenant)
          return { orgId: context.tenant.orgId, policy: policy ?? null }
        },
      },
      {
        ...writeGuardrail,
        action: 'policy:write',
        kind: 'policy',
        // Bundle era: the edit stages a version, it is not a live policy
        // change. Follow the bundle routes' pattern — a named draft event and
        // no generic admin.changed mutation notice. Legacy deployments keep
        // the old notice and the old live publish.
        ...(this.options.gatewayBundle === undefined
          ? {}
          : { event: 'bundle.guardrail.drafted', auditable: false }),
        handler: async (context) => {
          // GET returns the resource as `{orgId, policy}`, so a read-modify-
          // write client feeds that envelope straight back. Accept both that
          // envelope and the flat policy, and refuse an unrecognised top-level
          // key instead of ignoring the body — an ignored envelope would store
          // an empty policy and silently disable the guardrail.
          const request = context.body
          if (typeof request !== 'object' || request === null || Array.isArray(request)) {
            throw new GatewayError('invalid_request', 'the guardrail policy must be an object')
          }
          const record = request as Record<string, unknown>
          const envelope = Object.prototype.hasOwnProperty.call(record, 'policy')
          const allowed = envelope
            ? GUARDRAIL_ENVELOPE_KEYS
            : GUARDRAIL_POLICY_KEYS
          const unknown = Object.keys(record).filter(key => !allowed.has(key))
          if (unknown.length > 0) {
            throw new GatewayError(
              'invalid_request',
              `unknown guardrail field${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`,
              {
                field: unknown[0],
                expected: [...allowed],
                received: unknown,
              },
            )
          }
          if (envelope && record['orgId'] !== undefined && record['orgId'] !== context.tenant.orgId) {
            throw new GatewayError(
              'invalid_request',
              'the guardrail orgId must match the authenticated organization',
              { field: 'orgId', expected: context.tenant.orgId, received: record['orgId'] },
            )
          }
          const body = envelope
            ? record['policy'] as Record<string, unknown> | null | undefined
            : record
          const previous = await store.loadGuardrailPolicy(context.tenant)
          if (envelope && body === null) {
            // GET's empty shape is `{orgId, policy: null}`. Echoing it back
            // unchanged is a no-op, not an attempt to clear: there is no clear
            // route, and a stored policy must not be dropped by a returned
            // read. A non-empty policy with `null` is still refused.
            if (previous === undefined) return { orgId: context.tenant.orgId, policy: null }
            throw new GatewayError(
              'invalid_request',
              'the guardrail policy cannot be cleared through PUT; send the policy to replace it',
              { field: 'policy', expected: 'a guardrail policy object' },
            )
          }
          if (typeof body !== 'object' || body === null || Array.isArray(body)) {
            throw new GatewayError('invalid_request', 'the guardrail policy must be an object', {
              field: envelope ? 'policy' : undefined,
            })
          }
          // Validate before persisting: a refused mode must not leave a draft
          // behind that a later activation would try to compile.
          const normalized = normalizeGuardrailPolicy(body)
          // PUT replaces the policy, but a caller editing only the mode matrix
          // must not silently lose the sentinel rules another operator added.
          const hasRules = Object.prototype.hasOwnProperty.call(body, 'rules') || previous?.rules !== undefined
          const rawRules = Object.prototype.hasOwnProperty.call(body, 'rules') ? body.rules : previous?.rules
          const rules = rawRules === undefined ? [] : normalizeGuardrailRules(rawRules)
          const policy = {
            ...normalized,
            ...(hasRules ? { rules } : {}),
          }
          const producer = this.options.onPolicyChanged
          if (producer === undefined) {
            // A saved edit nobody can deliver would be a fake success.
            throw new ApiNotConfiguredError('guardrail distribution is not configured')
          }
          await store.saveGuardrailPolicy(context.tenant, policy)
          // One producer stages the next version. The bundle-mode composition
          // must make that producer create a draft of the signed envelope —
          // this route never swaps a live policy itself. The live data plane
          // sees guardrail only from `deploymentConfig` after activation +
          // restart. Without a bundle port, this stays the legacy live publish.
          const outcome = await producer(context.subject.principalId)
          const merge = this.options.onGuardrailRules
          const runtimeMerged = merge === undefined ? false : true
          // Always notify, including an empty list, so clearing rules restores
          // the compiled startup pack instead of leaving a live block in place.
          if (merge !== undefined) await merge(rules, policy)
          return {
            orgId: context.tenant.orgId,
            policy,
            ...(rules.length === 0
              ? {}
              : { customRules: { count: rules.length, runtimeMerged } }),
            ...(this.options.gatewayBundle === undefined || outcome?.draftVersion === undefined
              ? {}
              : { draft: true, draftVersion: outcome.draftVersion }),
            ...(this.options.gatewayBundle === undefined || outcome?.activeVersion === undefined
              ? {}
              : { published: true, activeVersion: outcome.activeVersion }),
          }
        },
      },
      {
        ...readRegistryBundle,
        action: 'policy:read',
        kind: 'policy',
        handler: async () => {
          const projected = this.bundleProjection()?.registryBundle?.()
          if (projected !== undefined) return projected
          const registry = this.options.registry
          if (registry === undefined) throw new ApiNotConfiguredError('registry distribution is not configured')
          const bundle = registry.current()
          if (bundle === undefined) throw new ApiNotConfiguredError('no registry bundle has been published')
          return bundle
        },
      },
      {
        ...discoverProviderModels,
        action: 'policy:read',
        kind: 'policy',
        // A read-only discovery: no admin.changed mutation notice for a list.
        event: 'registry.providerModels.discovered',
        handler: async (_context, _args, body) => this.discoverProviderModels(body),
      },
      {
        ...probeProviderHealth,
        action: 'policy:read',
        kind: 'policy',
        // A named probe, not a mutation: its own event avoids a console-wide
        // refetch on every "poll now" without hiding the actor in the audit.
        event: 'registry.providerHealth.probed',
        handler: async (_context, _args, body) => this.probeProviderHealth(body),
      },
      {
        ...publishRegistryBundle,
        action: 'policy:write',
        kind: 'policy',
        handler: async (context, _args, body) => this.publishRegistry(body, context.subject.principalId),
      },
      {
        ...readRegistryDraft,
        action: 'policy:read',
        kind: 'policy',
        handler: async () => {
          const draft = this.options.registryDraft
          if (draft === undefined) return { draft: null }
          return { draft: (await draft.read()) ?? null }
        },
      },
      {
        ...saveRegistryDraft,
        action: 'policy:write',
        kind: 'policy',
        // A draft save is authoring state, not a distributed change: a named
        // event keeps the live channel from refetching every screen on a save.
        event: 'registry.draft.saved',
        handler: async (context, _args, body) => {
          const draft = this.options.registryDraft
          if (draft === undefined) {
            throw new ApiNotConfiguredError('registry draft persistence is not configured')
          }
          const { models, changed } = registryDraftSave(body)
          return draft.save(models, changed, context.subject.principalId)
        },
      },
      {
        ...clearRegistryDraft,
        action: 'policy:write',
        kind: 'policy',
        event: 'registry.draft.cleared',
        handler: async () => {
          const draft = this.options.registryDraft
          if (draft === undefined) return { cleared: false }
          await draft.clear()
          return { cleared: true }
        },
      },
      {
        // The blast-radius count every virtual-model screen shows before a
        // commit. The count is `kind = 'virtual_model'` only:
        // a direct pair is a `model` row and is not a VM reference.
        // Absent catalogue is a named 501, never an empty list that reads as
        // "no virtual models".
        ...listVirtualModels,
        action: 'policy:read',
        kind: 'policy',
        handler: async (context) => {
          const catalogue = this.requireCatalogue()
          const virtualModels = []
          for (const virtualModel of this.catalogueVirtualModels(catalogue)) {
            const referencing = await store.keysReferencingValue(context.tenant, 'virtual_model', virtualModel.id)
            virtualModels.push({
              ...virtualModelResponse(virtualModel),
              referencingKeys: referencing.length,
            })
          }
          const states = await this.options.artifactStates?.registry()
          return { virtualModels: withPublicationState(virtualModels, states?.virtualModels) }
        },
      },
      {
        ...readVirtualModel,
        action: 'policy:read',
        kind: 'policy',
        handler: async (context, args) => this.readRegistryVirtualModel(context, args[0] ?? ''),
      },
      {
        // An access-changing registry write (guard 1): it publishes a new
        // generation, so it is not a tenant record edit.
        ...updateVirtualModel,
        action: 'registry:write',
        kind: 'policy',
        handler: async (context, args, body) => this.putRegistryVirtualModel(context, args[0] ?? '', body),
      },
      {
        ...deleteVirtualModel,
        action: 'registry:write',
        kind: 'policy',
        handler: async (context, args) => this.removeRegistryVirtualModel(context, args[0] ?? ''),
      },
      {
        // A create is access-changing too (guard 1): it widens the catalogue
        // ceiling every key's direct refs are judged against, and it publishes
        // a new generation.
        ...createVirtualModel,
        action: 'registry:write',
        kind: 'policy',
        handler: async (context, _args, body) => this.createRegistryVirtualModel(context, body),
      },
      // The retired v2 paths. They are registered so the refusal is
      // an explicit `410 gone` that names the replacement — not a `404`, which
      // would read as "unknown route". The 410 is decided before the handler
      // (and before authorization) because the path itself is gone, not the
      // caller's authority over it.
      ...[
        retiredGroupCollection,
        retiredGroupCreate,
        retiredGroupRead,
        retiredGroupUpdate,
        retiredGroupDelete,
      ].map(entry => ({
        ...entry,
        action: entry.method === 'GET' ? 'policy:read' as const : 'policy:write' as const,
        kind: 'policy' as const,
        retired: { collection: '/admin/registry/virtual-models', item: entry.template.endsWith(':id') },
        handler: async (_context: RouteContext, args: string[]) => {
          this.retiredGroupPath(args[0])
        },
      })),
      {
        ...ingestUsage,
        action: 'usage:write',
        kind: 'usage',
        handler: async (context) => {
          const body = context.body as { records?: unknown } | undefined
          if (!Array.isArray(body?.records)) throw new GatewayError('invalid_request', 'the usage batch must carry a records array')
          if (body.records.length > 1_000) throw new GatewayError('invalid_request', 'a usage batch carries at most 1000 rows')
          for (const record of body.records) {
            const tenant = (record as { tenant?: unknown }).tenant
            if (typeof tenant !== 'string' || tenant !== context.tenant.orgId) {
              throw new GatewayError('invalid_request', 'a usage row must belong to the authenticated organization')
            }
          }
          const accepted = await store.upsertUsage(context.tenant, body.records as never)
          return { accepted }
        },
      },
      {
        // The data plane posts the hours it retired from its in-memory ring.
        // Reusing the usage-write capability keeps this telemetry on an
        // existing authority; it never invents a new grant a deployment has to
        // learn before the Overview can show the last week.
        ...saveTelemetryHours,
        action: 'usage:write',
        kind: 'usage',
        handler: async (context) => {
          const body = context.body as { hours?: unknown } | undefined
          if (!Array.isArray(body?.hours)) throw new GatewayError('invalid_request', 'the telemetry batch must carry an hours array')
          if (body.hours.length > MAX_TELEMETRY_HOURS) {
            throw new GatewayError('invalid_request', `a telemetry batch carries at most ${MAX_TELEMETRY_HOURS} hours`)
          }
          const result = await store.saveTelemetryHours(context.tenant, body.hours.map(telemetryHourOf))
          return result
        },
      },
      {
        // A read for operators and for the data plane's startup restore. The
        // verdict data is deployment telemetry, so the existing policy:read
        // capability is the one that already gates other read-only views.
        ...readTelemetryHours,
        action: 'policy:read',
        kind: 'policy',
        handler: async (context) => ({ hours: await store.loadTelemetryHours(context.tenant, context.query?.['since']) }),
      },
      {
        // The data plane republishes this snapshot every 5 s. It is machine
        // telemetry, not an operator action: a dedicated event carries the
        // payload straight to the console and neither the audit trail nor the
        // generic `admin.changed` refetch stampede runs at that cadence.
        ...publishLiveTelemetry,
        action: 'usage:write',
        kind: 'usage',
        event: 'telemetry.updated',
        auditable: false,
        handler: async (context) => {
          const body = context.body as { telemetry?: unknown } | undefined
          const telemetry = liveTelemetryOf(body?.telemetry)
          this.liveTelemetry = telemetry
          return { telemetry }
        },
      },
      {
        ...readLiveTelemetry,
        action: 'policy:read',
        kind: 'policy',
        auditable: false,
        handler: async () => {
          if (this.liveTelemetry === undefined) {
            throw new ApiNotConfiguredError('the data plane has not published live telemetry yet')
          }
          return { telemetry: this.liveTelemetry }
        },
      },
      {
        ...readUsage,
        action: 'usage:read',
        kind: 'usage',
        handler: async context => store.usageSummary(context.tenant),
      },
      {
        ...readUsageCursor,
        action: 'usage:read',
        kind: 'usage',
        handler: async context => ({ completedAt: await store.usageCursor(context.tenant) ?? null }),
      },
      {
        ...readSpendBreakdown,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context) => {
          const window = context.query?.['window']
          if (!isSpendWindow(window)) {
            throw new GatewayError('invalid_request', 'a spend breakdown needs a window of 1m, 5m, 1h, 1d or 1w')
          }
          // The store applies the same effective-scope path predicate the other
          // collection reads use; the router already authorized `usage:read`.
          return store.spendBreakdown(context.tenant, window, scopePath(context.resource.scope))
        },
      },
      {
        ...readCompressionUsage,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context) => {
          const period = context.query?.['period']
          // The close route lets monthReadWindow reject an impossible month,
          // which surfaces as a 500. A read has no reason to do that: refuse it
          // here as a caller error instead.
          if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
            throw new GatewayError('invalid_request', 'a compression read needs a YYYY-MM period')
          }
          // The same superset window the close route reads: the local month can
          // begin up to a day either side of the UTC month. Aggregation is
          // deliberately in TypeScript — no dialect-specific JSON SQL.
          const { from, to } = monthReadWindow(period)
          const rows = await store.usageRecords(context.tenant, from, to)
          let requests = 0
          let applied = 0
          let skipped = 0
          let degraded = 0
          let tokensBefore = 0
          let tokensAfter = 0
          // Billed cost is the real, provider-reported amount on every row
          // that carries a compression block (whether or not the pass applied).
          // `estimatedSavedMicros` is a priced counterfactual — an estimate that
          // is NEVER added to billed cost, so there is no double counting. A row
          // with no compression block was skipped above; a row whose compression
          // block has no estimate contributes 0 to the estimate only.
          let billedCostMicros = 0
          let estimatedSavedMicros = 0
          const perModel = new Map<string, {
            model: string
            requests: number
            applied: number
            tokensBefore: number
            tokensAfter: number
          }>()
          for (const row of rows) {
            const facts = row.compression
            if (facts === undefined) continue
            const isApplied = facts.degraded !== true && facts.applied === true
            requests++
            if (facts.degraded === true) degraded++
            else if (isApplied) applied++
            else skipped++
            tokensBefore += facts.tokensBefore
            tokensAfter += facts.tokensAfter
            billedCostMicros += row.costMicros ?? 0
            estimatedSavedMicros += facts.estimatedSavedMicros ?? 0
            const model = perModel.get(row.model) ?? {
              model: row.model,
              requests: 0,
              applied: 0,
              tokensBefore: 0,
              tokensAfter: 0,
            }
            model.requests++
            if (isApplied) model.applied++
            model.tokensBefore += facts.tokensBefore
            model.tokensAfter += facts.tokensAfter
            perModel.set(row.model, model)
          }
          const savedTokens = tokensBefore - tokensAfter
          return {
            period,
            requests,
            applied,
            skipped,
            degraded,
            tokensBefore,
            tokensAfter,
            savedTokens,
            billedCostMicros,
            estimatedSavedMicros,
            savedRatio: requests === 0 || tokensBefore === 0 ? null : savedTokens / tokensBefore,
            byModel: [...perModel.values()]
              .map(model => ({ ...model, savedTokens: model.tokensBefore - model.tokensAfter }))
              .sort((left, right) => right.savedTokens - left.savedTokens || left.model.localeCompare(right.model)),
          }
        },
      },
      {
        ...closeChargeback,
        action: 'usage:write',
        kind: 'usage',
        handler: async (context) => {
          const body = context.body as {
            period?: unknown
            timezone?: unknown
            policy?: unknown
            policyVersion?: unknown
            headcounts?: unknown
          } | undefined
          const period = body?.period
          if (typeof period !== 'string' || !/^\d{4}-\d{2}$/.test(period)) {
            throw new GatewayError('invalid_request', 'a close needs a YYYY-MM period')
          }
          const timezone = typeof body?.timezone === 'string' ? body.timezone : await store.budgetTimezone(context.tenant)
          const policy = body?.policy
          if (policy !== undefined && !ALLOCATION_POLICIES.includes(policy as AllocationPolicy)) {
            throw new GatewayError('invalid_request', 'the close names an unknown allocation policy')
          }
          // One month window, owned by the chargeback package. The local
          // month can begin up to a day before the UTC month; the margin makes
          // the database read a superset, and the close filters exactly by the
          // organization timezone.
          const { from, to } = monthReadWindow(period)
          const rows = await store.usageRecords(context.tenant, from, to)
          // A cross-currency close must freeze the rate it used, and the
          // pricing settings are the one source of truth for that rate (config
          // seed plus any console override). A missing rate keeps the close
          // loud instead of inventing one.
          const settings = await this.options.pricing?.settings(context.tenant)
          const fx: FxRates | undefined = settings?.exchange === undefined || settings.asOf === undefined
            ? undefined
            : { rates: { [settings.currency]: settings.exchange }, asOf: settings.asOf }
          const statement = closePeriod(rows, {
            period,
            timezone,
            ...(fx === undefined ? {} : { fx }),
            ...(typeof policy === 'string' ? { policy: policy as AllocationPolicy } : {}),
            ...(typeof body?.policyVersion === 'string' ? { policyVersion: body.policyVersion } : {}),
            ...(body?.headcounts !== undefined
              ? { headcounts: body.headcounts as Readonly<Record<string, number>> }
              : {}),
            ...(this.options.currency !== undefined ? { currency: this.options.currency } : {}),
            now: () => this.options.now?.() ?? new Date(),
          })
          assertReconciles(statement, rows)
          const saved = await store.saveChargebackStatement(context.tenant, statement)
          return { id: saved.id, ...statement }
        },
      },
      {
        ...listReconciliations,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context) => {
          const reconciler = this.requireReconciler()
          const [latest, freeze] = await Promise.all([
            reconciler.latest(context.tenant),
            reconciler.freeze(context.tenant),
          ])
          return { latest: latest ?? null, freeze }
        },
      },
      {
        ...readReconciliation,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context, args) => {
          const reconciler = this.requireReconciler()
          const period = parsePeriod(args[0])
          const [latest, freeze] = await Promise.all([
            reconciler.latest(context.tenant, period),
            reconciler.freeze(context.tenant),
          ])
          return { latest: latest ?? null, freeze }
        },
      },
      {
        ...runReconciliation,
        action: 'usage:write',
        kind: 'usage',
        handler: async (context) => {
          const reconciler = this.requireReconciler()
          const body = context.body as {
            period?: unknown
            invoice?: unknown
            lines?: unknown
            timezone?: unknown
            threshold?: unknown
          } | undefined
          const period = parsePeriod(body?.period)
          const invoice = parseInvoiceLines(body?.invoice ?? body?.lines)
          const timezone = body?.timezone
          if (timezone !== undefined && typeof timezone !== 'string') {
            throw new GatewayError('invalid_request', 'a reconciliation timezone must be an IANA name')
          }
          const threshold = body?.threshold
          if (threshold !== undefined
            && (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1)) {
            throw new GatewayError('invalid_request', 'a drift threshold is a ratio between 0 and 1')
          }
          // The actor is the authenticated subject, never the body: a caller
          // must not be able to attribute a money action to someone else.
          const actor = context.subject.principalId
          const report = await reconciler.run(context.tenant, {
            period,
            invoice,
            actor,
            ...(typeof timezone === 'string' ? { timezone } : {}),
            ...(typeof threshold === 'number' ? { threshold } : {}),
          })
          // The reconciler audits a freeze it raises; the run itself is the
          // operator action here, so it is recorded with its own actor/target.
          await this.options.audit.append({
            orgId: context.tenant.orgId,
            requestId: context.requestId,
            actor,
            action: 'reconcile.run',
            target: period,
            scope: scopePath({ orgId: context.tenant.orgId }),
            outcome: 'allow',
            at: (this.options.now?.() ?? new Date()).toISOString(),
            payload: JSON.stringify({
              runId: report.run.runId,
              outcome: report.outcome,
              drift: report.run.result.drift,
              threshold: report.run.result.threshold,
              first: report.first,
            }),
          })
          return reconciliationReportJson(report)
        },
      },
      {
        ...acceptReconciliation,
        action: 'usage:write',
        kind: 'usage',
        handler: async (context) => {
          const reconciler = this.requireReconciler()
          const body = context.body as { reason?: unknown } | undefined
          const reason = body?.reason
          if (reason !== undefined && typeof reason !== 'string') {
            throw new GatewayError('invalid_request', 'a freeze clearance reason must be a string')
          }
          // `accept` appends `reconcile.accept` itself, with this actor and the
          // held period; the router must not write a second entry.
          return reconciler.accept(context.tenant, {
            actor: context.subject.principalId,
            ...(typeof reason === 'string' ? { reason } : {}),
          })
        },
      },
      {
        ...listStatements,
        action: 'usage:read',
        kind: 'usage',
        handler: async context => store.listChargebackStatements(context.tenant),
      },
      {
        ...readStatement,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context, args) => {
          const statement = await store.getChargebackStatement(context.tenant, args[0] ?? '')
          if (statement === undefined) throw new GatewayError('invalid_request', 'no such chargeback statement')
          return statement
        },
      },
      {
        ...statementFocus,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context, args) => {
          const statement = await store.getChargebackStatement(context.tenant, args[0] ?? '')
          if (statement === undefined) throw new GatewayError('invalid_request', 'no such chargeback statement')
          return { csv: toFocusCsv(statement) }
        },
      },
      {
        ...statementXlsx,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context, args) => {
          const statement = await store.getChargebackStatement(context.tenant, args[0] ?? '')
          if (statement === undefined) throw new GatewayError('invalid_request', 'no such chargeback statement')
          return {
            format: 'xlsx',
            filename: `chargeback-${statement.period}.xlsx`,
            base64: (await renderStatementXlsx(statement)).toString('base64'),
          }
        },
      },
      {
        ...statementPdf,
        action: 'usage:read',
        kind: 'usage',
        handler: async (context, args) => {
          const statement = await store.getChargebackStatement(context.tenant, args[0] ?? '')
          if (statement === undefined) throw new GatewayError('invalid_request', 'no such chargeback statement')
          return {
            format: 'pdf',
            filename: `chargeback-${statement.period}.pdf`,
            base64: (await renderStatementPdf(statement)).toString('base64'),
          }
        },
      },
      /*
       * Gateway config bundles. Every route reuses `policy:read` /
       * `policy:write` and `kind: 'policy'` — no new action or resource kind, so
       * RBAC and the SDK surface do not churn. The generic `admin.changed`
       * notice is replaced by a named event on mutations, and the generic
       * success audit is disabled: activation writes an explicit
       * `config.activate` row instead (the SCIM write's missing refresh is the
       * failure mode being designed out).
       */
      {
        ...bundleCurrent,
        action: 'policy:read',
        kind: 'policy',
        auditable: false,
        handler: async () => {
          const bundle = await this.requireGatewayBundle().current()
          if (bundle === undefined) throw new ApiNotConfiguredError('no gateway config bundle is active')
          return bundle
        },
      },
      {
        ...bundleVersions,
        action: 'policy:read',
        kind: 'policy',
        auditable: false,
        handler: async () => this.requireGatewayBundle().versions(),
      },
      {
        ...bundleInstances,
        action: 'policy:read',
        kind: 'policy',
        auditable: false,
        handler: async () => this.requireGatewayBundle().instances(),
      },
      {
        ...bundleAck,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'bundle.instance.acked',
        handler: async (context, _args, body) => {
          const input = (body ?? {}) as GatewayBundleAckInput
          if (typeof input.instanceId !== 'string' || input.instanceId.length === 0) {
            throw new GatewayError('invalid_request', 'an instance ACK needs an instanceId')
          }
          return this.requireGatewayBundle().ack({ ...input, orgId: context.tenant.orgId })
        },
      },
      {
        ...bundleDraft,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'bundle.draft.created',
        handler: async (context, _args, body) => {
          const raw = (body ?? {}) as { document?: unknown; from?: unknown }
          const shaped = raw.document !== undefined || raw.from !== undefined
          // A bare body is also accepted: the whole document is the draft.
          const input: GatewayBundleDraftInput = shaped
            ? {
              ...(raw.document !== undefined ? { document: raw.document } : {}),
              ...(raw.from !== undefined ? { from: parseBundleVersion(raw.from) } : {}),
              actor: context.subject.principalId,
            }
            : { document: body, actor: context.subject.principalId }
          return this.requireGatewayBundle().createDraft(input)
        },
      },
      {
        ...bundleVersion,
        action: 'policy:read',
        kind: 'policy',
        auditable: false,
        handler: async (_context, args) => {
          const document = await this.requireGatewayBundle().version(parseBundleVersion(args[0]))
          if (document === undefined) throw new GatewayError('not_found', 'no such bundle version')
          return redactBundleDocument(document)
        },
      },
      {
        ...bundleValidate,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'bundle.version.validated',
        handler: async (_context, args) => this.requireGatewayBundle().validate(parseBundleVersion(args[0])),
      },
      {
        ...bundleApprove,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'bundle.version.approved',
        handler: async (context, args, body) => {
          const raw = (body ?? {}) as { role?: unknown; reason?: unknown }
          return this.requireGatewayBundle().approve(parseBundleVersion(args[0]), {
            actor: context.subject.principalId,
            ...(typeof raw.role === 'string' ? { role: raw.role } : {}),
            ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
          })
        },
      },
      {
        ...bundleApprovals,
        action: 'policy:read',
        kind: 'policy',
        auditable: false,
        handler: async (_context, args) => this.requireGatewayBundle().approvals(parseBundleVersion(args[0])),
      },
      {
        ...bundleActivate,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'bundle.version.activated',
        handler: async (context, args, body) => {
          const version = parseBundleVersion(args[0])
          const input = bundleActivationInput(body, context.subject.principalId)
          const result = await this.requireGatewayBundle().activate(version, input)
          await this.recordBundleActivation(context, version, {
            operation: 'activate',
            version,
            ...(input.expectedActive === undefined ? {} : { expectedActive: input.expectedActive }),
            reason: input.reason,
          })
          return result
        },
      },
      {
        ...bundleRollback,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'bundle.version.rolled_back',
        handler: async (context, args, body) => {
          const version = parseBundleVersion(args[0])
          const input = bundleActivationInput(body, context.subject.principalId)
          const result = await this.requireGatewayBundle().rollback(version, input)
          await this.recordBundleActivation(context, version, {
            operation: 'rollback',
            version,
            ...(input.expectedActive === undefined ? {} : { expectedActive: input.expectedActive }),
            reason: input.reason,
          })
          return result
        },
      },
      {
        // The console reads the effective mode and its source; prod
        // reports `prod-locked` so the switch renders disabled.
        ...bundleMode,
        action: 'policy:read',
        kind: 'policy',
        auditable: false,
        handler: async () => {
          const mode = this.options.bundlePublishMode
          if (mode === undefined) throw new ApiNotConfiguredError('strict version mode is not configured')
          const view = await mode.read()
          // Both publishing policies live together, so the Rollback menu
          // reads the same cap `doctor` and `config dump` report. The optional
          // call keeps the read honest when a caller supplies no real store.
          const keepVersions = this.options.store.bundleKeepVersions?.()
          return { ...view, ...(keepVersions === undefined ? {} : { keepVersions }) }
        },
      },
      {
        ...bundleModeSet,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'config.strict_mode.changed',
        handler: async (context, _args, body) => {
          const mode = this.options.bundlePublishMode
          if (mode === undefined) throw new ApiNotConfiguredError('strict version mode is not configured')
          const raw = (body ?? {}) as { strictVersionMode?: unknown }
          if (typeof raw.strictVersionMode !== 'boolean') {
            throw new GatewayError('invalid_request', 'strictVersionMode must be a boolean')
          }
          const before = await mode.read()
          const after = await mode.set(raw.strictVersionMode, context.subject.principalId)
          await this.options.audit.append({
            orgId: context.tenant.orgId,
            requestId: context.requestId,
            actor: context.subject.principalId,
            action: 'config.strict_mode.changed',
            target: 'gateway-bundle-mode',
            scope: scopePath(context.resource.scope),
            outcome: 'allow',
            at: (this.options.now?.() ?? new Date()).toISOString(),
            payload: JSON.stringify({
              from: before.strictVersionMode,
              to: after.strictVersionMode,
              source: after.source,
            }),
          })
          return after
        },
      },
      {
        // Auto-publish: one compile → validate → sign → activate request.
        // The service writes the `config.activate` audit row with the real actor.
        ...bundlePublish,
        action: 'policy:write',
        kind: 'policy',
        auditable: false,
        event: 'bundle.version.autopublished',
        handler: async (context, _args, body) => {
          const raw = (body ?? {}) as { document?: unknown; reason?: unknown }
          return this.requireGatewayBundle().publishNow({
            ...(raw.document === undefined ? {} : { document: raw.document }),
            actor: context.subject.principalId,
            ...(typeof raw.reason === 'string' && raw.reason.trim().length > 0 ? { reason: raw.reason.trim() } : {}),
          })
        },
      },
    ]
  }

  /**
   * The registry catalogue the virtual-model routes read, or a named
   * not-configured answer.
   * @returns the catalogue.
   * @throws {ApiNotConfiguredError} when the deployment injected none.
   */
  private requireCatalogue(): VirtualModelCataloguePort {
    const catalogue = this.options.catalogue
    if (catalogue === undefined) {
      throw new ApiNotConfiguredError('the virtual-model catalogue is not configured')
    }
    if (catalogue.virtualModels === undefined && catalogue.groups === undefined) {
      throw new ApiNotConfiguredError(
        'the virtual-model catalogue declares neither "virtualModels" nor its deprecated alias "groups"',
      )
    }
    return catalogue
  }

  /**
   * The virtual models a catalogue port declares.
   *
   * `virtualModels` is the v3 name; `groups` is the one-release alias a
   * composition root that predates the rename still supplies.
   * @param catalogue - the port.
   * @returns the virtual models, in declaration order.
   */
  private catalogueVirtualModels(catalogue: VirtualModelCataloguePort): readonly CatalogueVirtualModel[] {
    return catalogue.virtualModels ?? catalogue.groups ?? []
  }

  /**
   * The registry publication port, or a named not-configured answer.
   * @returns the port.
   * @throws {ApiNotConfiguredError} when the composition holds no port.
   */
  private requireRegistry(): RegistryPublicationPort {
    const registry = this.options.registry
    if (registry === undefined || typeof registry.publish !== 'function') {
      throw new ApiNotConfiguredError('registry publishing is not configured')
    }
    return registry
  }

  /**
   * Refuse a retired v2 group path with `410 gone`, naming its replacement
   *
   * The path itself is gone, not the caller's authority over it, so the router
   * answers this before authentication and authorization: an old client must
   * be told what replaced the route, not that it forgot a token.
   * @param id - the group id from the path, when the retired route is an item.
   * @throws {ApiGoneError} always.
   */
  private retiredGroupPath(id?: string): never {
    const replacement = id === undefined || id.length === 0
      ? '/admin/registry/virtual-models'
      : `/admin/registry/virtual-models/${id}`
    throw new ApiGoneError(
      replacement,
      `the model-group API is gone; use ${replacement} (v3 renamed groups to virtual models)`,
    )
  }

  /**
   * Every key record of the tenant, as the virtual-model guards read it.
   *
   * The whole tenant is read, not only the keys that reference the VM: a
   * direct ref is a pair the *catalogue* declares, so a VM edit can move a
   * key that never named the VM (guard 10).
   * @param scope - the tenant.
   * @returns the key records' entitlement lists.
   */
  private async keyImpactRecords(scope: TenantScope): Promise<readonly VirtualModelImpactKeyRecord[]> {
    const records = await this.options.store.listKeyRecords(scope)
    return records.map(record => ({
      keyId: record.id,
      models: normaliseEntitlementList(record.models),
      virtualModels: normaliseEntitlementList(record.virtualModels ?? record.groups),
      operations: normaliseEntitlementList(record.operations),
    }))
  }

  /**
   * Refuse a virtual-model write made below the organization root.
   *
   * The route's `registry:write` decision is made at the caller's effective
   * scope, so a delegated admin holding `registry:write` in one subtree would
   * otherwise be allowed to change a VM every tenant key shares. A VM is
   * global registry data, so the write is root-only.
   * @param context - the route context.
   * @throws {GatewayError} `forbidden` when the caller's effective scope is not
   * the organization root.
   */
  private assertOrgRoot(context: RouteContext): void {
    if (scopePath(context.resource.scope) !== scopePath({ orgId: context.tenant.orgId })) {
      throw new GatewayError(
        'forbidden',
        'a virtual-model write needs registry:write at the organization root',
        { code: 'virtual_model_requires_org_root' },
      )
    }
  }

  /**
   * Publish one candidate virtual-model list as the next generation.
   *
   * The caller holds {@link withRegistryPublishLock} and has already read
   * `current`, so the generation this computes is the one the lock serialized.
   * Providers and models are carried forward verbatim: a VM edit changes
   * membership, never the provider facts.
   * @param registry - the publication port.
   * @param current - the generation being replaced.
   * @param virtualModels - the candidate virtual-model list.
   * @returns the published generation number.
   * @throws {GatewayError} when the generation is exhausted, when the publisher
   * rejects the candidate, or when it returns a different snapshot.
   */
  private async commitVirtualModels(
    registry: RegistryPublicationPort,
    current: RegistryPublishedSnapshot,
    virtualModels: readonly unknown[],
  ): Promise<number> {
    const currentGeneration = current.generation
    if (!Number.isSafeInteger(currentGeneration) || currentGeneration < 0) {
      throw new GatewayError('invalid_request', 'the current registry snapshot has an invalid generation')
    }
    const generation = currentGeneration + 1
    if (!Number.isSafeInteger(generation)) throw new GatewayError('invalid_request', 'the registry generation is exhausted')
    let published: RegistryPublishedSnapshot
    try {
      published = await registry.publish(
        { generation, providers: current.providers, models: current.models, virtualModels },
      )
    } catch (error) {
      // A rejected candidate is the caller's; a storage fault in the publisher
      // stays a server error.
      if (isRegistryRejection(error)) throw new GatewayError('invalid_request', error.message)
      throw error
    }
    assertPublishedGeneration(published, generation)
    return generation
  }

  /**
   * Audit one virtual-model write with its delta, its blast radius and its keys.
   *
   * The router appends its own outcome entry for the route; this is the
   * **change** record, and it is the one a reviewer reads to answer "what did
   * this edit do, and to whom?" (guards 1 and 5).
   * @param context - the route context.
   * @param change - `create`, `update` or `delete`.
   * @param virtualModelId - the virtual model.
   * @param before - the published entry, when there was one.
   * @param after - the published entry, or `undefined` for a removal.
   * @param impact - the consequences the write was judged on.
   * @param emergencyStop - whether `disabled` bypassed the empty-key guards.
   * @param generation - the generation the change published.
   */
  private async auditVirtualModelChange(
    context: RouteContext,
    change: 'create' | 'update' | 'delete',
    virtualModelId: string,
    before: unknown,
    after: unknown,
    impact: VirtualModelImpact,
    emergencyStop: boolean,
    generation: number,
  ): Promise<void> {
    const keyIds = impact.keys.map(key => key.keyId)
    const detail = [
      `virtualModel=${virtualModelId}`,
      `change=${change}`,
      `generation=${generation}`,
      `before=${JSON.stringify(before ?? null)}`,
      `after=${JSON.stringify(after ?? null)}`,
      `referencingKeys=${impact.referencingKeys}`,
      `affectedKeyIds=${keyIds.length === 0 ? 'none' : echoedKeyIds(keyIds)}`,
      ...(emergencyStop ? ['emergencyStop=true'] : []),
    ].join(' ')
    await this.options.audit.append(this.auditEntry(
      context.requestId,
      context.subject,
      'registry:write',
      'policy',
      virtualModelId,
      'allow',
      detail,
      context.resource.scope,
    ))
  }

  /**
   * Refuse a write that would leave a referencing key without a usable VM
   * address.
   *
   * This is the **per-VM** guard: a key that also holds direct pairs or another
   * VM does not make an emptied VM acceptable. It runs before the total guard,
   * because "this VM ref is dead" is the more precise diagnosis.
   * @param impact - the consequences the write was judged on.
   * @param verb - the operation, for the refusal.
   * @throws {GatewayError} `invalid_request` with `details.code`
   * `empty_virtual_model_models` or `empty_virtual_model_operations`.
   */
  private assertVirtualModelCoverage(impact: VirtualModelImpact, verb: string): void {
    if (impact.emptyVirtualModelModels.length > 0) {
      const keyIds = [...new Set(impact.emptyVirtualModelModels.map(row => row.keyId))]
      const virtualModels = [...new Set(impact.emptyVirtualModelModels.map(row => row.virtualModel))]
      throw new GatewayError(
        'invalid_request',
        `${verb} would leave ${keyIds.length} key(s) with no model from ${virtualModels.join(', ')}: ${echoedKeyIds(keyIds)}`,
        {
          code: 'empty_virtual_model_models',
          keyIds: keyIds.slice(0, MAX_ECHOED_KEY_IDS),
          virtualModels,
        },
      )
    }
    if (impact.emptyVirtualModelOperations.length > 0) {
      const keyIds = [...new Set(impact.emptyVirtualModelOperations.map(row => row.keyId))]
      const virtualModels = [...new Set(impact.emptyVirtualModelOperations.map(row => row.virtualModel))]
      throw new GatewayError(
        'invalid_request',
        `${verb} would leave ${keyIds.length} key(s) with no operation ${virtualModels.join(', ')} can perform: ${echoedKeyIds(keyIds)}`,
        {
          code: 'empty_virtual_model_operations',
          keyIds: keyIds.slice(0, MAX_ECHOED_KEY_IDS),
          virtualModels,
        },
      )
    }
  }

  /**
   * Refuse a write that would leave any key with no model or no operation at
   * all.
   *
   * This is the **total** guard: a direct ref dropped by the live ceiling can
   * empty a key that holds no VM ref. It protects the key from being dead, not
   * a particular VM ref.
   * @param impact - the consequences the write was judged on.
   * @param verb - the operation, for the refusal.
   * @throws {GatewayError} `invalid_request` with `details.code`
   * `empty_key_models` or `empty_key_operations`.
   */
  private assertTotalCoverage(impact: VirtualModelImpact, verb: string): void {
    if (impact.emptyModels.length > 0) {
      throw new GatewayError(
        'invalid_request',
        `${verb} would leave ${impact.emptyModels.length} key(s) with no model: ${echoedKeyIds(impact.emptyModels)}`,
        { code: 'empty_key_models', keyIds: impact.emptyModels.slice(0, MAX_ECHOED_KEY_IDS) },
      )
    }
    if (impact.emptyOperations.length > 0) {
      throw new GatewayError(
        'invalid_request',
        `${verb} would leave ${impact.emptyOperations.length} key(s) with no operation its remaining models can perform: ${echoedKeyIds(impact.emptyOperations)}`,
        { code: 'empty_key_operations', keyIds: impact.emptyOperations.slice(0, MAX_ECHOED_KEY_IDS) },
      )
    }
  }

  /**
   * Read one virtual model and the impact of its live membership.
   *
   * The preview and the write call the same {@link virtualModelConsequences}, so
   * a preview cannot disagree with the commit it precedes.
   * @param context - the route context.
   * @param id - the virtual-model id from the path.
   * @returns the virtual model, its referencing-key count, the aggregate
   * impact, and one row per referencing key with the pairs and operations it
   * would keep.
   * @throws {GatewayError} `not_found` for an unknown virtual model.
   * @throws {ApiNotConfiguredError} without a catalogue.
   */
  private async readRegistryVirtualModel(context: RouteContext, id: string): Promise<unknown> {
    const catalogue = this.requireCatalogue()
    const virtualModelId = normaliseVirtualModelId(id)
    const virtualModels = this.catalogueVirtualModels(catalogue)
    const virtualModel = virtualModels.find(entry => entry.id === virtualModelId)
    if (virtualModel === undefined) {
      throw new GatewayError('not_found', `no virtual model with the id "${virtualModelId}"`)
    }
    const rows = virtualModelConsequences({
      keys: await this.keyImpactRecords(context.tenant),
      virtualModels,
      models: catalogue.models,
      changed: [virtualModelId],
    })
    const states = await this.options.artifactStates?.registry()
    return {
      virtualModel: {
        ...virtualModelResponse(virtualModel),
        ...(states === undefined ? {} : { state: states.virtualModels.get(virtualModelId) ?? 'drafted' }),
      },
      impact: impactOfConsequences(rows),
      keys: rows.filter(row => row.referencesChanged).map(row => ({
        keyId: row.keyId,
        models: row.models,
        virtualModels: row.virtualModels,
        operations: row.operations,
        pairsAfter: row.pairsAfter,
        operationsAfter: row.operationsAfter,
        droppedDirectRefs: row.droppedDirectRefs,
      })),
    }
  }

  /**
   * Create one virtual model as a new signed registry generation.
   *
   * A create is the one VM write with no guard to run: the VM is new, so no
   * key references it and no key can be emptied by it. It only widens the
   * catalogue ceiling, which can make a direct ref resolve but can never
   * revoke one. The duplicate check is made against the published generation
   * **inside** the publish lock, so two concurrent creates of one id cannot
   * sign the same list twice: the second is a `400 virtual_model_exists`.
   *
   * The candidate carries the current generation's providers and models
   * forward verbatim, so a create changes membership, never a provider fact.
   * @param context - the route context.
   * @param body - `{ id, models, upstreamRouting?, disabled?, maxAttempts? }`.
   * @returns the accepted generation and the published entry, in the shape a
   * VM read returns without the impact table (a fresh VM has no referencing
   * keys).
   * @throws {GatewayError} `invalid_request` with `details.code`
   * `virtual_model_exists`, `virtual_model_requires_members` or
   * `invalid_virtual_model_id`, or the registry validator's message when the
   * candidate is semantically invalid — an unknown model, a provider that is
   * not a target of that model, a duplicate model entry, a `maxAttempts` above
   * the registry's maximum, or an id that collides with a provider.
   * @throws {ApiNotConfiguredError} without a catalogue or a publisher.
   */
  private async createRegistryVirtualModel(context: RouteContext, body: unknown): Promise<unknown> {
    const catalogue = this.requireCatalogue()
    const registry = this.requireRegistry()
    this.assertOrgRoot(context)
    const virtualModel = parseNewVirtualModel(body)

    return this.withRegistryPublishLock(async () => {
      const current = registry.current()
      if (current === undefined) throw new ApiNotConfiguredError('no registry bundle has been published')
      const virtualModels = catalogueVirtualModelsOf(current.virtualModels ?? current.groups)
      if (virtualModels.some(entry => entry.id === virtualModel.id)) {
        throw new GatewayError(
          'invalid_request',
          `a virtual model with the id "${virtualModel.id}" already exists`,
          { code: 'virtual_model_exists', id: virtualModel.id },
        )
      }
      const nextVirtualModels = [...virtualModels, virtualModel]
      // No key references a VM that did not exist a moment ago, so the count is
      // 0 by construction — asked of the same primitive the edit uses, so the
      // audit record cannot claim a blast radius it did not measure.
      const impact = virtualModelImpact({
        keys: await this.keyImpactRecords(context.tenant),
        virtualModels: nextVirtualModels,
        models: catalogue.models,
        changed: [virtualModel.id],
        previousVirtualModels: virtualModels,
      })
      const generation = await this.commitVirtualModels(registry, current, nextVirtualModels)
      await this.auditVirtualModelChange(
        context,
        'create',
        virtualModel.id,
        undefined,
        virtualModel,
        impact,
        false,
        generation,
      )
      // The read shape without the impact table: a fresh VM has no referencing
      // keys, and the operator's next click is its detail read.
      return {
        accepted: true,
        generation,
        virtualModel: virtualModelResponse(virtualModel),
      }
    })
  }

  /**
   * Edit one virtual model as a new signed registry generation.
   *
   * Order: read the current generation, build the candidate, run the guards,
   * publish, then audit — so nothing is signed that a referencing key could not
   * survive, and nothing is audited that was not published.
   *
   * **`disabled` versus the guards.** `{ disabled: true }` is the emergency
   * stop, so it is allowed even when the same edit would empty a
   * referencing key: the keys' records are untouched, the VM refuses at request
   * time with `403 virtual_model_disabled`, and the alternative — keeping a bad
   * membership live until every key is rewritten — is the trap the coverage
   * guard exists to avoid. The response still carries the impact, and the
   * audit entry says `emergencyStop=true`, so the consequence is visible
   * rather than silent.
   * @param context - the route context.
   * @param id - the virtual-model id from the path.
   * @param body - `{ models?, upstreamRouting?, disabled?, maxAttempts? }`.
   * @returns the accepted generation, the published entry, and the impact.
   * @throws {GatewayError} `not_found` for an unknown virtual model,
   * `invalid_request` with `details.code` `empty_virtual_model_models`,
   * `empty_virtual_model_operations`, `empty_key_models` or
   * `empty_key_operations` when the edit would empty a VM ref or a key, or a
   * registry rejection.
   * @throws {ApiNotConfiguredError} without a catalogue or a publisher.
   */
  private async putRegistryVirtualModel(context: RouteContext, id: string, body: unknown): Promise<unknown> {
    const catalogue = this.requireCatalogue()
    const registry = this.requireRegistry()
    this.assertOrgRoot(context)
    const virtualModelId = normaliseVirtualModelId(id)
    const patch = parseVirtualModelPatch(body)

    return this.withRegistryPublishLock(async () => {
      const current = registry.current()
      if (current === undefined) throw new ApiNotConfiguredError('no registry bundle has been published')
      const virtualModels = catalogueVirtualModelsOf(current.virtualModels ?? current.groups)
      const index = virtualModels.findIndex(entry => entry.id === virtualModelId)
      if (index < 0) {
        throw new GatewayError('not_found', `the published registry declares no virtual model "${virtualModelId}"`)
      }
      const before = virtualModels[index]!
      // The shape check the publish endpoint applies, over the merged entry: a
      // caller cannot make a VM that the registry would reject, and an empty
      // entry list is a 400 here rather than a publish call.
      const candidate = registryVirtualModels([{ ...before, ...patch }])[0] as CatalogueVirtualModel
      const nextVirtualModels = virtualModels.map((entry, at) => (at === index ? candidate : entry))
      const impact = virtualModelImpact({
        keys: await this.keyImpactRecords(context.tenant),
        virtualModels: nextVirtualModels,
        models: catalogue.models,
        changed: [virtualModelId],
        previousVirtualModels: virtualModels,
      })
      if (candidate.disabled !== true) {
        this.assertVirtualModelCoverage(impact, 'the virtual-model edit')
        this.assertTotalCoverage(impact, 'the virtual-model edit')
      }
      const generation = await this.commitVirtualModels(registry, current, nextVirtualModels)
      await this.auditVirtualModelChange(
        context,
        'update',
        virtualModelId,
        before,
        candidate,
        impact,
        candidate.disabled === true,
        generation,
      )
      return { accepted: true, generation, virtualModel: candidate, impact }
    })
  }

  /**
   * Delete one virtual model as a new signed registry generation.
   *
   * A delete is refused while any key references the VM: the
   * reference is live, so removing the VM would silently revoke the key.
   * `disabled` is the supported way to switch a VM off. A direct ref that only
   * this VM declared also stops resolving (guard 10); that is refused only when
   * it would leave the key with nothing, and otherwise reported.
   *
   * The reference count reads `kind = 'virtual_model'` only: a key holding a
   * direct pair inside the VM is **not** a referencing key, and the VM may
   * be deleted for it — the total guard then decides whether the direct ref
   * survives.
   * @param context - the route context.
   * @param id - the virtual-model id from the path.
   * @returns the accepted generation and the impact.
   * @throws {GatewayError} `not_found` for an unknown virtual model,
   * `invalid_request` with `details.code` `virtual_model_referenced` when a key
   * holds the ref, or `empty_key_models`/`empty_key_operations` when the
   * removal would newly empty a key that held no ref to it.
   * @throws {ApiNotConfiguredError} without a catalogue or a publisher.
   */
  private async removeRegistryVirtualModel(context: RouteContext, id: string): Promise<unknown> {
    const catalogue = this.requireCatalogue()
    const registry = this.requireRegistry()
    this.assertOrgRoot(context)
    const virtualModelId = normaliseVirtualModelId(id)

    return this.withRegistryPublishLock(async () => {
      const current = registry.current()
      if (current === undefined) throw new ApiNotConfiguredError('no registry bundle has been published')
      const virtualModels = catalogueVirtualModelsOf(current.virtualModels ?? current.groups)
      const index = virtualModels.findIndex(entry => entry.id === virtualModelId)
      if (index < 0) {
        throw new GatewayError('not_found', `the published registry declares no virtual model "${virtualModelId}"`)
      }
      const before = virtualModels[index]!
      const nextVirtualModels = virtualModels.filter(entry => entry.id !== virtualModelId)
      const referencing = await this.options.store.keysReferencingValue(
        context.tenant,
        'virtual_model',
        virtualModelId,
      )
      if (referencing.length > 0) {
        throw new GatewayError(
          'invalid_request',
          `the virtual model "${virtualModelId}" is still referenced by ${referencing.length} key(s): ${echoedKeyIds(referencing)}; disable it instead of deleting it`,
          {
            code: 'virtual_model_referenced',
            count: referencing.length,
            keyIds: referencing.slice(0, MAX_ECHOED_KEY_IDS),
          },
        )
      }
      const impact = virtualModelImpact({
        keys: await this.keyImpactRecords(context.tenant),
        virtualModels: nextVirtualModels,
        models: catalogue.models,
        changed: [virtualModelId],
        previousVirtualModels: virtualModels,
      })
      this.assertTotalCoverage(impact, 'deleting the virtual model')
      const generation = await this.commitVirtualModels(registry, current, nextVirtualModels)
      await this.auditVirtualModelChange(
        context,
        'delete',
        virtualModelId,
        before,
        undefined,
        impact,
        false,
        generation,
      )
      return { accepted: true, generation, deleted: true, id: virtualModelId, impact }
    })
  }

  /**
   * Ask the composition-owned port for one provider's model ids.
   *
   * Request validation happens first: a malformed endpoint or credential
   * reference is the caller's mistake even on a deployment with no port. The
   * report is returned unchanged (ids only, never a resolved credential), and
   * a failing provider is named in the taxonomy — never a generic 500 and
   * never an echo of the upstream error, which may carry a secret.
   * @param body - the parsed request body.
   * @returns the ids-only discovery report.
   * @throws {GatewayError} `invalid_request` for a bad body, `upstream_error`
   * for a failing provider.
   * @throws {ApiNotConfiguredError} when no discovery port was injected.
   */
  private async discoverProviderModels(body: unknown): Promise<ProviderModelsReport> {
    const input = validateProviderDiscoveryInput(body)
    const port = this.options.providerModels
    if (port === undefined) {
      throw new ApiNotConfiguredError('provider model discovery is not configured')
    }
    try {
      return await port(input)
    } catch {
      throw new GatewayError('upstream_error', 'the provider model list could not be read', { provider: input.id })
    }
  }

  /**
   * Ask the composition-owned port for one fresh provider-health observation.
   *
   * Body validation comes first (a malformed request is the caller's mistake
   * even with no port). The port returns `undefined` when the provider carries
   * no probe configuration; that and an absent port both answer 501 rather
   * than a fabricated state. The report is returned verbatim — the control
   * plane holds no probe library and invents no state of its own.
   * @param body - the parsed request body.
   * @returns the named observation.
   * @throws {GatewayError} `invalid_request` for a bad body.
   * @throws {ApiNotConfiguredError} when no probe is configured for the provider.
   */
  private async probeProviderHealth(body: unknown): Promise<ProviderHealthReport> {
    const input = validateProviderHealthInput(body)
    const port = this.options.providerHealth
    if (port === undefined) {
      throw new ApiNotConfiguredError('provider health probing is not configured')
    }
    const report = await port(input)
    if (report === undefined) {
      throw new ApiNotConfiguredError('provider health probing is not configured for this provider')
    }
    return report
  }

  /** Validate request shape and publish one monotonically numbered generation. */
  private async publishRegistry(body: unknown, actor: string): Promise<{
    readonly accepted: true
    readonly generation: number
    readonly draft?: true
    readonly draftVersion?: number
    readonly published?: true
    readonly activeVersion?: number
    readonly publishError?: { readonly code: string; readonly reason: string }
  }> {
    const registry = this.requireRegistry()
    const { providers, models, virtualModels } = registryCandidate(body)

    return this.withRegistryPublishLock(async () => {
      const current = registry.current()
      const currentGeneration = current?.generation ?? 0
      if (!Number.isSafeInteger(currentGeneration) || currentGeneration < 0) {
        throw new GatewayError('invalid_request', 'the current registry snapshot has an invalid generation')
      }
      const generation = currentGeneration + 1
      if (!Number.isSafeInteger(generation)) throw new GatewayError('invalid_request', 'the registry generation is exhausted')
      let published: RegistryPublishedSnapshot
      try {
        published = await registry.publish({ generation, providers, models, virtualModels }, actor)
      } catch (error) {
        // A rejected candidate is the caller's; anything else (a storage fault
        // in the publisher) stays a server error.
        if (isRegistryRejection(error)) throw new GatewayError('invalid_request', error.message)
        throw error
      }
      assertPublishedGeneration(published, generation)
      // When the composition stages the publication as a bundle draft, carry
      // that fact to the console so it can show "staged as draft" instead of
      // claiming the registry went live. Legacy publishers omit it.
      return {
        accepted: true,
        generation,
        ...(published.draft === true
          ? {
            draft: true as const,
            ...(typeof published.draftVersion === 'number' ? { draftVersion: published.draftVersion } : {}),
          }
          : {}),
        ...(published.published === true
          ? {
            published: true as const,
            ...(typeof published.activeVersion === 'number' ? { activeVersion: published.activeVersion } : {}),
          }
          : {}),
        ...(published.publishError === undefined ? {} : { publishError: published.publishError }),
      }
    })
  }

  /** Serialize publishes so concurrent admins cannot assign the same generation. */
  private async withRegistryPublishLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.registryPublishQueue
    let release!: () => void
    this.registryPublishQueue = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}

/**
 * Raised by a retired route handler.
 *
 * The router answers a retired path before the handler runs (so the `410` is
 * decided before authentication); this class is the handler's own honest
 * fallback, and the router's catch maps it to `410 gone` with the replacement
 * named. `gone` is not in the shared taxonomy because no data-plane path is
 * retired, so the status is carried here rather than widening
 * `GatewayErrorCode`.
 */
export class ApiGoneError extends Error {
  /** The path that replaced the retired one. */
  readonly replacement: string

  constructor(replacement: string, message: string) {
    super(message)
    this.name = 'ApiGoneError'
    this.replacement = replacement
  }
}

/**
 * Raised when a route needs a capability the deployment did not configure.
 *
 * `not_configured` is a first-class answer: the console can say what is
 * missing instead of rendering a zero that looks like a measurement.
 */
export class ApiNotConfiguredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ApiNotConfiguredError'
  }
}

/** The typed refusals the bundle routes return. */
export type BundleErrorCode =
  | 'version_conflict'
  | 'artifact_unresolved'
  | 'price_write_frozen'
  | 'approval_required'
  | 'not_validated'
  | 'keys_would_be_revoked'

/**
 * The status each bundle refusal maps to: only a CAS conflict is a 409.
 *
 * Exported so the contract gate can compare `docs/openapi.json`'s documented
 * bundle codes with the runtime answer instead of restating the numbers.
 */
export const BUNDLE_ERROR_STATUS: Readonly<Record<BundleErrorCode, number>> = {
  version_conflict: 409,
  artifact_unresolved: 400,
  price_write_frozen: 400,
  approval_required: 400,
  not_validated: 400,
  keys_would_be_revoked: 400,
}

/**
 * A refusal raised by the gateway-bundle port.
 *
 * `version_conflict` is not in the shared data-plane taxonomy (no data-plane
 * path performs a CAS), so the status and code are carried here, exactly as
 * `ApiGoneError` carries `gone`.
 */
export class ApiBundleError extends Error {
  readonly code: BundleErrorCode
  readonly status: number
  readonly details: Record<string, unknown>

  constructor(code: BundleErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ApiBundleError'
    this.code = code
    this.status = BUNDLE_ERROR_STATUS[code]
    this.details = details
  }
}

/** Parse a `:v` capture into a positive integer version. */
function parseBundleVersion(raw: unknown): number {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.length === 0)) {
    throw new GatewayError('invalid_request', 'a bundle version is required')
  }
  const version = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new GatewayError('invalid_request', 'a bundle version must be a positive integer')
  }
  return version
}

/** Whether a wire value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a wire value is a boolean. */
function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

/**
 * Attach the publication state to each listed artifact.
 *
 * The provider is absent when no bundle channel is configured; in that case the
 * row is returned untouched rather than claiming a state nobody computed.
 * @param rows - the live rows.
 * @param states - the map derived from the active bundle, when available.
 * @returns the rows with a `state` member.
 */
function withPublicationState<T>(
  rows: readonly T[],
  states: ReadonlyMap<string, ArtifactPublicationState> | undefined,
): readonly unknown[] {
  if (states === undefined) return rows
  return rows.map(row => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return row
    const record = row as Record<string, unknown>
    const id = record['id']
    if (typeof id !== 'string') return row
    return { ...record, state: states.get(id) ?? 'drafted' }
  })
}

/**
 * Keep the data plane's effective owning-source id when a signed projection
 * replaces the reported model rows. The projection owns registry facts; it does
 * not recompute runtime price provenance, and absence must stay absence.
 */
function withReportedPriceSourceIds(value: unknown, reported: unknown): unknown {
  if (!Array.isArray(value) || !Array.isArray(reported)) return value
  const ids = new Map<string, string>()
  for (const row of reported) {
    if (!isRecord(row) || typeof row['id'] !== 'string' || typeof row['priceSourceId'] !== 'string') continue
    ids.set(row['id'], row['priceSourceId'])
  }
  if (ids.size === 0) return value
  return value.map(row => {
    if (!isRecord(row) || typeof row['priceSourceId'] === 'string' || typeof row['id'] !== 'string') return row
    const sourceId = ids.get(row['id'])
    return sourceId === undefined ? row : { ...row, priceSourceId: sourceId }
  })
}

/**
 * Normalize every catalog model's pricing to per 1M for the console.
 *
 * The registry may author either unit; the screen reads exactly one. Models
 * without a pricing block are left alone so "unpriced" stays visible.
 * @param value - the raw `models` list.
 * @returns the list with normalized `pricing` blocks.
 */
function withNormalizedPricing(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map(model => {
    if (typeof model !== 'object' || model === null || Array.isArray(model)) return model
    const record = model as Record<string, unknown>
    const pricing = record['pricing']
    if (typeof pricing !== 'object' || pricing === null || Array.isArray(pricing)) return model
    return { ...record, pricing: normalizeCatalogPricing(pricing) }
  })
}

/**
 * Attach each model's active rate-card key.
 *
 * `skuId()` lives in accounting, which the browser cannot import; the control
 * plane computes it once from the primary target so the console can ask the
 * active card for the rate that actually bills.
 * @param value - the raw `models` list.
 * @returns the list with a `sku` on every model that has a primary target.
 */
function withSku(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map(model => {
    if (!isRecord(model)) return model
    const targets = Array.isArray(model['targets']) ? model['targets'] : []
    const target = targets[0]
    if (!isRecord(target) || typeof target['provider'] !== 'string') return model
    const id = typeof model['id'] === 'string' ? model['id'] : ''
    if (id.length === 0) return model
    return {
      ...model,
      sku: skuId({
        provider: target['provider'],
        model: typeof target['model'] === 'string' ? target['model'] : id,
        ...(typeof target['snapshot'] === 'string' ? { snapshot: target['snapshot'] } : {}),
        ...(typeof target['region'] === 'string' ? { region: target['region'] } : {}),
      }),
    }
  })
}

/**
 * Give the built-in `mock` provider publishable facts.
 *
 * The shipped registry declares `mock` without an endpoint or a credential: it
 * is a loopback fixture, not a network provider. The console cannot know that,
 * so the control plane reports inert facts for it. A real provider missing
 * either fact is still refused, and no console-side exemption is needed.
 * @param value - the raw `providers` list.
 * @returns the list with mock facts completed.
 */
function withMockFacts(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map(provider => {
    if (!isRecord(provider) || provider['id'] !== 'mock') return provider
    const baseUrl = provider['baseUrl']
    const credentialRef = provider['credentialRef']
    return {
      ...provider,
      baseUrl: typeof baseUrl === 'string' && baseUrl.trim().length > 0 ? baseUrl : 'http://127.0.0.1/mock/v1',
      credentialRef: typeof credentialRef === 'string' && credentialRef.trim().length > 0 ? credentialRef : 'MOCK_API_KEY',
    }
  })
}

/**
 * The activate/rollback body: the CAS guard, the human reason and the second
 * approver. This is the runtime owner of OpenAPI's `BundleActivationInput`;
 * the actor is never a client field — it is the authenticated session's
 * principal, so a body that names one has it ignored.
 * @param body - the request body.
 * @param actor - the authenticated principal.
 * @returns the validated input the bundle port receives.
 */
export function bundleActivationInput(body: unknown, actor: string): GatewayBundleActivationInput {
  const raw = (body ?? {}) as { expectedActive?: unknown; reason?: unknown; approver?: unknown; force?: unknown }
  if (typeof raw.reason !== 'string' || raw.reason.trim().length === 0) {
    throw new GatewayError('invalid_request', 'an activation needs a non-empty reason')
  }
  if (raw.approver !== undefined && typeof raw.approver !== 'string') {
    throw new GatewayError('invalid_request', 'approver must be a string')
  }
  if (raw.force !== undefined && typeof raw.force !== 'boolean') {
    throw new GatewayError('invalid_request', 'force must be a boolean')
  }
  let expectedActive: number | undefined
  if (raw.expectedActive !== undefined) {
    const value = Number(raw.expectedActive)
    // Zero is the valid CAS token for "nothing active yet".
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new GatewayError('invalid_request', 'expectedActive must be a non-negative integer')
    }
    expectedActive = value
  }
  return {
    reason: raw.reason,
    actor,
    ...(expectedActive === undefined ? {} : { expectedActive }),
    ...(typeof raw.approver === 'string' && raw.approver.trim().length > 0 ? { approver: raw.approver } : {}),
    ...(raw.force === true ? { force: true } : {}),
  }
}

/**
 * Redact a bundle version document for the history view.
 *
 * Mirrors `redactConfig`: secret-looking string values become `[redacted]`,
 * and credentials embedded in URLs are stripped. Bundles carry no secret
 * literals by design — this is a last line of defence for a hand-authored
 * draft, and only the history document is redacted (the current *signed*
 * bundle must stay byte-identical for data planes to verify it).
 */
function redactBundleDocument(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\/\/[^/@]*@/, '//[redacted]@')
  if (Array.isArray(value)) return value.map(entry => redactBundleDocument(entry))
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) {
      result[key] = /apikey|api_key|secret|password|token|consolekey|privatekey|credential/i.test(key) && typeof child === 'string'
        ? '[redacted]'
        : redactBundleDocument(child)
    }
    return result
  }
  return value
}

/** The egress search source: the live data plane, else the configured chain. */
function egressSourceOf(options: ControlPlaneApiOptions): EgressChainSource | undefined {
  const live = options.egress?.()
  if (live !== undefined) return live
  const evidence = options.auditEvidence
  if (evidence === undefined) return undefined
  const chainId = evidence.defaultChainId ?? [...evidence.chains.keys()][0]
  return chainId === undefined ? undefined : evidence.chains.get(chainId)
}

/** Validate an externally pinned head. A malformed one is a 400, not a guess. */
function parseChainHead(value: unknown): ChainHead | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) throw new GatewayError('invalid_request', 'a pinned head must be an object')
  const source = value as { seq?: unknown; hash?: unknown }
  if (typeof source.seq !== 'number' || !Number.isSafeInteger(source.seq) || source.seq < 0) {
    throw new GatewayError('invalid_request', 'a pinned head needs a non-negative integer `seq`')
  }
  if (typeof source.hash !== 'string' || !/^[0-9a-f]{64}$/.test(source.hash)) {
    throw new GatewayError('invalid_request', 'a pinned head needs a 64-character lowercase hex `hash`')
  }
  return { seq: source.seq, hash: source.hash }
}

/**
 * The compact verdict persisted with a verification in the admin trail.
 *
 * `outcome: 'allow'` only means the call succeeded — a red verdict is still a
 * 200 — so the trail must carry the result itself, never infer it from outcome.
 */
function verificationTrailPayload(result: AuditVerification, diagnostic = false): string {
  return JSON.stringify({
    ...(diagnostic ? { diagnostic: true } : {}),
    valid: result.valid,
    integrity: result.integrity,
    truncation: result.truncation,
    checked: result.checked,
    headSeq: result.head?.seq ?? null,
    anchor: result.checkpoint?.anchor ?? null,
    signatureVerified: result.checkpoint?.signatureVerified ?? false,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  })
}

/**
 * Escape SQL LIKE metacharacters in a keyword so a caller cannot widen a
 * match with `%` or `_`. The companion SQL uses `ESCAPE '\'`.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, character => `\\${character}`)
}

/**
 * Read a bounded integer query argument.
 *
 * A non-integer value is a client error; an integer outside the declared range
 * is clamped to it, so a paging argument cannot widen a page or turn negative.
 */
function queryBoundedInt(
  query: Readonly<Record<string, string>> | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = query?.[name]
  if (raw === undefined) return fallback
  if (!/^-?\d+$/.test(raw)) throw new GatewayError('invalid_request', `${name} must be an integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new GatewayError('invalid_request', `${name} must be an integer`)
  return Math.min(max, Math.max(min, value))
}

/** The SQL LIKE prefix that confines a search to one materialized-path scope. */
function scopePattern(root: string): string {
  return `${escapeLike(root)}/%`
}

/** Whether a materialized org-unit path lies inside a scope's path. */
function pathWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

/** The ids of the org units a scope can see, keyed off their materialized paths. */
function visibleUnitIds(
  units: readonly { readonly id: string; readonly path: string }[],
  root: string,
): Set<string> {
  const ids = new Set<string>()
  for (const unit of units) {
    if (pathWithin(root, unit.path)) ids.add(unit.id)
  }
  return ids
}

/**
 * The delegations that live inside a scope.
 *
 * A delegation with no unit id is an org-level grant: only an org-scoped
 * caller can see it. An id that names no unit is dropped rather than shown —
 * a dangling grant is a stale row, not a visible one.
 */
function visibleDelegations(
  delegations: readonly Delegation[],
  units: readonly { readonly id: string; readonly path: string }[],
  root: string,
): Delegation[] {
  const paths = new Map(units.map(unit => [unit.id, unit.path]))
  // The root of a path is the organization id; there is no `org` segment.
  const orgRoot = root.split('/')[0] ?? root
  return delegations.filter((delegation) => {
    // D84: the grant covers one node's subtree, of any kind.
    if (delegation.scopeUnitId === orgRoot) return root === orgRoot
    const path = paths.get(delegation.scopeUnitId)
    return path !== undefined && pathWithin(root, path)
  })
}

/** A SCIM invalid-request response. */
function scimInvalid(message: string): ApiResponse {
  return {
    status: 400,
    body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail: message, status: '400', scimType: 'invalidValue' },
  }
}

/** A SCIM not-found response. */
function scimNotFound(kind: string): ApiResponse {
  return {
    status: 404,
    body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail: `no such SCIM ${kind}`, status: '404' },
  }
}

/** The bearer token a request presents. */
function bearerOf(headers: HeaderBag): string | undefined {
  const authorization = headers.authorization
  const value = Array.isArray(authorization) ? authorization[0] : authorization
  if (typeof value !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(value)
  return match?.[1]
}

/** Compare two tokens without leaking their length or content by timing. */
function sameToken(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** A paged SCIM list response (RFC 7644 §3.4.2). */
function page(resources: readonly unknown[], query: Readonly<Record<string, string>>): unknown {
  const parsedStart = Number.parseInt(query['startIndex'] ?? '1', 10)
  const startIndex = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 1
  const parsedCount = Number.parseInt(query['count'] ?? '100', 10)
  const count = Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : 100
  const slice = count === 0 ? [] : resources.slice(startIndex - 1, startIndex - 1 + count)
  return {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
    totalResults: resources.length,
    itemsPerPage: slice.length,
    startIndex,
    Resources: slice,
  }
}

/** The RFC 7643 service-provider discovery document. */
function serviceProviderConfig(): unknown {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    documentationUri: 'https://aifudogs.dev/docs/scim',
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{
      type: 'oauthbearertoken',
      name: 'Bearer',
      description: 'A provisioning token issued by the control plane',
      primary: true,
    }],
    meta: { resourceType: 'ServiceProviderConfig', location: '/scim/ServiceProviderConfig' },
  }
}

/** One RFC 7643 resource-type document. */
function resourceType(name: 'User' | 'Group', endpoint: string): unknown {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
    id: name,
    name,
    endpoint,
    schema: `urn:ietf:params:scim:schemas:core:2.0:${name}`,
    meta: { resourceType: 'ResourceType', location: `/scim/ResourceTypes/${name}` },
  }
}

/** A random hex string. */
function cryptoRandom(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8))
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}


/** The audit index, for a store that does not own one. */
export { SqliteAdminAudit }

/** A delegation's scope, for the API's consumers. */
export function delegationToScope(delegation: Delegation, unitPath: string): Scope {
  return delegationScope(delegation, unitPath)
}
