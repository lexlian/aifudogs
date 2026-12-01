/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The console's admin-API client (D23, D24).
 *
 * Every request is same-origin and cookie-authenticated. The SPA never reads
 * the session cookie: it is HttpOnly. A mutation also sends the double-submit
 * `X-CSRF-Token`, read from its own non-HttpOnly cookie.
 */

import { OPERATIONS } from './generated/operations.ts'
import { translate } from './translate.ts'

/** Fill an operation's `{id}` capture. */
function withId(template: string, id: string): string {
  return template.replace('{id}', encodeURIComponent(id))
}

/** The API's error envelope. */
export interface ApiErrorBody {
  readonly error?: {
    readonly code?: string
    readonly message?: string
    /** The structured cause the server named: `virtual_model_exists`, `empty_key_models`, … */
    readonly details?: Readonly<Record<string, unknown>>
  }
}

/** A failed admin-API call. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly requestId: string
  /**
   * The refusal's structured `details`, when the server sent one.
   *
   * The taxonomy code is intentionally coarse (`invalid_request`, `forbidden`);
   * the cause a screen branches on is in here (`virtual_model_exists`,
   * `virtual_model_requires_members`, `empty_key_models`). Without it the
   * console has to match on prose, which is how a field error becomes a
   * generic toast.
   */
  readonly details?: Readonly<Record<string, unknown>>

  constructor(status: number, code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.requestId = `req_${Math.random().toString(16).slice(2, 10)}`
    if (details !== undefined) this.details = details
  }

  /** The `details.code` the server named, when it named one. */
  get detailCode(): string | undefined {
    const detail = this.details?.['code']
    return typeof detail === 'string' ? detail : undefined
  }

  /** Whether the caller is not signed in. */
  get unauthenticated(): boolean {
    return this.status === 401
  }

  /** Whether the caller lacks the capability. */
  get forbidden(): boolean {
    return this.status === 403
  }
}

/** Read a cookie by name, or `undefined`. */
export function readCookie(name: string): string | undefined {
  const prefix = `${encodeURIComponent(name)}=`
  for (const part of document.cookie.split(';')) {
    const value = part.trim()
    if (value.startsWith(prefix)) return decodeURIComponent(value.slice(prefix.length))
  }
  return undefined
}

/**
 * One operation in the generated map: the method and templated path the spec
 * declares. Taking the operation object (rather than a path string) is what
 * makes the verb and route unforgeable at the call site.
 */
export interface ApiOperation {
  readonly method: string
  readonly path: string
}

/** The values for an operation's `{name}` path captures. */
export type PathVars = Readonly<Record<string, string | number>>

/** The request facts not derived from the operation. */
export interface RequestOptions {
  readonly signal?: AbortSignal
  /** Extra headers, e.g. the per-page-view audit token. */
  readonly headers?: Readonly<Record<string, string>>
  /** An already-encoded query string, appended to the operation's path. */
  readonly query?: string
}

/** The request options for an optional abort signal — the usual read shape. */
export function signalOptions(signal?: AbortSignal): RequestOptions {
  return signal === undefined ? {} : { signal }
}

/** Fill an operation's `{name}` captures; a missing value is a programming error. */
function operationPath(operation: ApiOperation, vars: PathVars = {}): string {
  return operation.path.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => {
    const value = vars[name]
    if (value === undefined) throw new Error(`the ${name} capture is required for ${operation.path}`)
    return encodeURIComponent(String(value))
  })
}

/**
 * One API call. The method and path are read from the generated `OPERATIONS`
 * map, so a route that moves in the spec moves here when the map is
 * regenerated instead of leaving a hand-written verb behind. `vars` fills the
 * path captures and `body` is the request body; nothing else names a route.
 */
export function request<T>(
  operation: ApiOperation,
  vars?: PathVars,
  body?: unknown,
  options?: RequestOptions,
): Promise<T>
/**
 * A retired route's diagnostic read. Only {@link retiredGroupPath} uses this:
 * the route is absent from the spec, so there is no `OPERATIONS` entry, and a
 * bare path has no verb to derive — it is a read.
 */
export function request<T>(path: string, options?: RequestOptions): Promise<T>
export async function request<T>(
  target: ApiOperation | string,
  varsOrOptions?: PathVars | RequestOptions,
  body?: unknown,
  options?: RequestOptions,
): Promise<T> {
  const operation: ApiOperation = typeof target === 'string' ? { method: 'GET', path: target } : target
  const vars = typeof target === 'string' ? undefined : varsOrOptions as PathVars | undefined
  const settings = typeof target === 'string' ? (varsOrOptions as RequestOptions | undefined) ?? {} : options ?? {}
  const method = operation.method
  const query = settings.query === undefined || settings.query.length === 0 ? '' : `?${settings.query}`
  const path = `${operationPath(operation, vars)}${query}`
  const headers: Record<string, string> = { accept: 'application/json' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (method !== 'GET') {
    const csrf = readCookie('aifudogs_csrf')
    if (csrf !== undefined) headers['x-csrf-token'] = csrf
  }
  if (settings.headers !== undefined) Object.assign(headers, settings.headers)
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(settings.signal !== undefined ? { signal: settings.signal } : {}),
  })
  if (!response.ok) {
    let code = `http_${response.status}`
    let message = response.statusText || `HTTP ${response.status}`
    let details: Readonly<Record<string, unknown>> | undefined
    try {
      const body = (await response.json()) as ApiErrorBody
      if (body.error?.code !== undefined) code = body.error.code
      if (body.error?.message !== undefined) message = body.error.message
      if (body.error?.details !== undefined) details = body.error.details
    } catch {
      // A non-JSON error body is still an error; the status is the fact.
    }
    throw new ApiError(response.status, code, message, details)
  }
  if (response.status === 204) return undefined as T
  const type = response.headers.get('content-type') ?? ''
  if (!type.includes('application/json')) return (await response.text()) as T
  return (await response.json()) as T
}

/* ── session ─────────────────────────────────────────────────────────────── */

export interface SessionSubject {
  readonly principalId: string
  readonly principalType: 'user' | 'service_account'
  readonly scope: Scope
  readonly roles: readonly string[]
}

export interface Scope {
  readonly orgId: string
  readonly departmentId?: string
  readonly teamId?: string
  readonly projectId?: string
  readonly applicationId?: string
}

export interface Session {
  readonly subject: SessionSubject
  readonly scope: Scope
  readonly roles: readonly string[]
  readonly capabilities: readonly string[]
}

/** Read the session oracle. A 401 means "not signed in". */
export function getSession(signal?: AbortSignal): Promise<Session> {
  return request<Session>(OPERATIONS.readSession, {}, undefined, signalOptions(signal))
}

/** Exchange a loopback admin token for a cookie session. */
export function bootstrapSession(token: string, principal?: string): Promise<{ expiresAt: number }> {
  return request<{ expiresAt: number }>(OPERATIONS.bootstrapSession, {}, {
    token,
    ...(principal === undefined || principal.trim().length === 0 ? {} : { principal: principal.trim() }),
  })
}

/** Revoke the server session and clear the cookie. */
export function signOut(): Promise<void> {
  return request<void>(OPERATIONS.signOut)
}

/** The caller's locally stored console credential, if any. */
export interface CredentialStatus {
  readonly principalId: string
  readonly hasCredential: boolean
  readonly updatedAt?: string
}

/** Read whether the signed-in principal has a local console credential. */
export function readCredential(signal?: AbortSignal): Promise<CredentialStatus> {
  return request<CredentialStatus>(OPERATIONS.readCredential, {}, undefined, signalOptions(signal))
}

/** Replace the signed-in principal's console credential. */
export function changeCredential(credential: string, confirm: string): Promise<CredentialStatus> {
  return request<CredentialStatus>(OPERATIONS.changeCredential, {}, { credential, confirm })
}

/* ── keys ────────────────────────────────────────────────────────────────── */

/**
 * Whether an authored artifact is in force.
 *
 * `active` means the active signed bundle carries this exact content;
 * `drafted` means the store has a newer value that only a bundle draft holds.
 */
export type ArtifactPublicationState = 'active' | 'drafted'

export interface KeyRecord {
  readonly id: string
  readonly name: string
  readonly environment: string
  readonly principalId: string
  readonly principalType: 'user' | 'service_account'
  readonly orgId: string
  /** The org-tree node the key names (D81); absent is the organization root. */
  readonly orgUnitId?: string
  /** The materialized org path, without the retired leading organization level. */
  readonly path?: string
  /** 0-N direct model refs, `<provider>/<model>` — the provider-address grant. */
  readonly models?: readonly string[]
  /** 0-N live virtual-model references — the virtual-model-address grant. */
  readonly virtualModels?: readonly string[]
  /**
   * @deprecated v2 alias of {@link virtualModels}, accepted on read for one
   * release. Read it through `virtualModelRefs`, never directly.
   */
  readonly groups?: readonly string[]
  /** 0-N operations, or the single literal `All`. */
  readonly operations?: readonly string[]
  /** 0-N flat budget tags; every tag is an independent gate (D88). */
  readonly budgetTags?: readonly string[]
  /**
   * @deprecated Use {@link budgetTags} (0-N, D88). Kept as an alias for
   * `budgetTags[0]` for one format generation; read it through
   * `budgetTagList` so a legacy row and a plural row render alike.
   */
  readonly budgetTagId?: string
  readonly disabled: boolean
  /** Derived from the active bundle; absent when no bundle channel is configured. */
  readonly state?: ArtifactPublicationState
  readonly createdAt: string
  readonly updatedAt: string
}

export interface IssuedKey {
  readonly plaintext: string
  readonly record: KeyRecord
}

export function listKeys(signal?: AbortSignal): Promise<KeyRecord[]> {
  return request<KeyRecord[]>(OPERATIONS.listKeys, {}, undefined, signalOptions(signal))
}

export interface IssueKeyInput {
  readonly name: string
  readonly environment: string
  readonly applicationId?: string
  /** @deprecated Use {@link budgetTags}; `budgetTagId` is the first-tag alias. */
  readonly budgetTagId?: string
  /** 0-N flat budget tags (D88); an explicit list replaces a node default. */
  readonly budgetTags?: readonly string[]
  /** 0-N direct model refs, `<provider>/<model>` — the provider-address grant. */
  readonly models?: readonly string[]
  /** 0-N live virtual-model refs — the virtual-model-address grant. */
  readonly virtualModels?: readonly string[]
  /** @deprecated v2 alias of {@link virtualModels}; accepted on write for one release. */
  readonly groups?: readonly string[]
  /** 0-N operations, or the single literal `All`. */
  readonly operations?: readonly string[]
  readonly principalId?: string
  readonly role?: string
  /** The org-tree node the key names; absent is the organization root. */
  readonly orgUnitId?: string
  /** The node's materialized org path, without the retired `org` segment. */
  readonly path?: string
}

export function issueKey(input: IssueKeyInput): Promise<IssuedKey> {
  return request<IssuedKey>(OPERATIONS.issueKey, {}, input)
}

export function rotateKey(id: string, overlapMs: number): Promise<IssuedKey> {
  return request<IssuedKey>(OPERATIONS.rotateKey, { id }, { overlapMs })
}

export function revokeKey(id: string): Promise<KeyRecord> {
  return request<KeyRecord>(OPERATIONS.revokeKey, { id })
}

export function updateKey(id: string, input: { budgetTags?: readonly string[] }): Promise<KeyRecord> {
  return request<KeyRecord>(OPERATIONS.updateKey, { id }, input)
}

/* ── control-plane facts ─────────────────────────────────────────────────── */

export interface PolicyBundleSummary {
  readonly version: number
  readonly generation: string
  readonly compiledAt?: string
  readonly signature?: string
  readonly config?: Record<string, unknown>
}

export function getPolicyBundle(signal?: AbortSignal): Promise<PolicyBundleSummary> {
  return request<PolicyBundleSummary>(OPERATIONS.readPolicyBundle, {}, undefined, signalOptions(signal))
}

export interface BudgetVersion {
  readonly generation: number
}

export function getBudgetVersion(signal?: AbortSignal): Promise<BudgetVersion> {
  return request<BudgetVersion>(OPERATIONS.readBudgetVersion, {}, undefined, signalOptions(signal))
}

/** A tag carried in the signed snapshot, so a row can pin its name at request time. */
export interface BudgetSnapshotTag {
  readonly orgId: string
  readonly id: string
  readonly name: string
}

/**
 * The signed document the data plane verifies before applying a generation.
 *
 * The browser never holds the HMAC secret; it downloads this exact document to
 * place at the data plane's `budgets.cachePath` for the one-shot CLI path.
 */
export interface BudgetSnapshotDocument {
  readonly snapshot: {
    readonly generation: number
    readonly compiledAt: string
    readonly timezones: Readonly<Record<string, string>>
    readonly tags?: readonly BudgetSnapshotTag[]
    readonly limits: readonly BudgetLimit[]
    /** Absent on a snapshot written before rate limits existed. */
    readonly rateLimits?: readonly RateLimit[]
    readonly exceptions: readonly BudgetException[]
  }
  /**
   * Stable sha256 of the snapshot's budget content, excluding the per-read
   * `compiledAt`. Signing is retired for this section: the digest is the id the
   * operator compares, and the bundle envelope is the signature.
   */
  readonly contentDigest: string
}

/** Read the signed budget snapshot the control plane has compiled for this tenant. */
export function getBudgetSnapshot(signal?: AbortSignal): Promise<BudgetSnapshotDocument> {
  return request<BudgetSnapshotDocument>(OPERATIONS.readBudgetSnapshot, {}, undefined, signalOptions(signal))
}

/** The control plane's re-sign-and-verify answer; no HMAC is sent to the browser. */
export interface BudgetSnapshotVerification {
  readonly ok: boolean
  readonly reason?: string
  readonly generation: number
  readonly counts: {
    readonly tags: number
    readonly limits: number
    readonly rateLimits: number
    readonly exceptions: number
  }
  /** The same stable content digest the GET returned for this generation. */
  readonly contentDigest: string
}

/** Ask the control plane to verify the snapshot with its own signer (POST, CSRF-sent). */
export function verifyBudgetSnapshot(): Promise<BudgetSnapshotVerification> {
  return request<BudgetSnapshotVerification>(OPERATIONS.verifyBudgetSnapshot)
}

export interface UsageSummary {
  readonly count: number
  /** Earliest recorded request settlement; null when the ledger is empty. */
  readonly createdAt: string | null
  /** Latest recorded request settlement; null when the ledger is empty. */
  readonly updatedAt: string | null
  /** Exact UTF-8 byte length of the stored usage payloads. Absent on old servers. */
  readonly sizeBytes?: number
}

/** The number of ledger rows the control plane holds for this tenant. */
export function getUsage(signal?: AbortSignal): Promise<UsageSummary> {
  return request<UsageSummary>(OPERATIONS.readUsageCount, {}, undefined, signalOptions(signal))
}

/**
 * The redacted deployment configuration as the control plane actually sends it
 * (see `control.ts` → `settings: () => ({ ...redactConfig(config), ... })`).
 *
 * Host/port/dataDir are top-level, the org lives under `controlPlane`, and the
 * settings route carries no model list — the catalog route is that fact's
 * source. Reading a nested `control` object or a `models` array here produced
 * permanent `—` readouts while the raw JSON below them had the values.
 */
/** The deployment environment shown in the top bar; older control planes omit it. */
export type DeployEnv = 'dev' | 'test' | 'prod'

export interface DeploymentSettings {
  /** The deployment environment reported by the control plane (top bar). */
  readonly deployEnv?: DeployEnv
  /** The deployment version reported by the control plane (Settings). */
  readonly version?: string
  /**
   * The active gateway config bundle revision. Absent when the deployment has
   * no bundle channel — the top bar then shows a dash, never a fake version.
   */
  readonly gatewayBundleVersion?: number
  /** Default attempt cap offered by the console's virtual-model forms. */
  readonly maxAttempts?: number
  readonly host?: string
  readonly port?: number
  readonly dataDir?: string
  readonly controlPlane?: { readonly org?: string; readonly database?: string }
  readonly pricing?: { readonly validFrom?: string }
  /** The global tokenizer mode the control plane resolved. */
  readonly tokenizer?: {
    readonly mode?: 'heuristic' | 'local' | 'provider'
    readonly local?: { readonly encoding?: 'o200k_base' | 'cl100k_base' }
    readonly provider?: { readonly model?: string }
  }
  /** The console's own configuration the control plane resolved (D-C10-8). */
  readonly console?: { readonly gates?: GateLineConfig }
  /**
   * The gateway-level presentation locale the control plane resolved.
   * Absent on an older control plane; callers keep the historical defaults.
   */
  readonly locale?: {
    readonly timezone?: string
    readonly currency?: 'USD' | 'CNY'
    readonly currencySymbol?: string
  }
  readonly [key: string]: unknown
}

/** The gate line's four deployment knobs, resolved by the control plane. */
export interface GateLineConfig {
  /** The rolling window the rate and verdict use, in seconds. */
  readonly windowSeconds: number
  /** Which rate the verdict follows. */
  readonly basis: 'fault' | 'refusal'
  /** Inclusive upper bounds, in percent. */
  readonly thresholds: { readonly healthyMax: number; readonly watchMax: number }
  /** The minimum window samples before a node gets a verdict. */
  readonly minSamples: number
}

export function getSettings(signal?: AbortSignal): Promise<DeploymentSettings> {
  return request<DeploymentSettings>(OPERATIONS.readSettings, {}, undefined, signalOptions(signal))
}

/* ── content-egress guardrail policy ───────────────────────────────────────── */

/** A guardrail mode. `redact` is the retired spelling of `revise`. */
export type GuardrailMode = 'monitor' | 'revise' | 'block' | 'off'

/** The content-egress guardrail policy the control plane serves. */
export interface GuardrailPolicy {
  /** The deployment default mode; `monitor` when absent. */
  readonly mode?: GuardrailMode
  /**
   * Per-category modes, keyed by detector category.
   *
   * The category set is not closed: the detector pack declares it, so a key
   * here may name a family the shipped pack no longer produces. The Content
   * safety screen renders such a key rather than hiding it.
   */
  readonly categories?: Readonly<Record<string, GuardrailMode>>
  /** Per-tenant overrides. */
  readonly tenants?: Readonly<Record<string, {
    readonly mode?: GuardrailMode
    readonly categories?: Readonly<Record<string, GuardrailMode>>
  }>>
  /** The reasoning-channel policy. */
  readonly reasoning?: { readonly mode?: 'monitor' | 'block' | 'off' }
  /** The streaming window, in characters. */
  readonly windowSize?: number
}

/** The guardrail policy response. */
export interface GuardrailPolicyResponse {
  readonly orgId: string
  /** `null` means the deployment's file policy is in force. */
  readonly policy: GuardrailPolicy | null
}

/** Read the content-egress guardrail policy (GET /admin/api/admin/guardrail). */
export function getGuardrailPolicy(signal?: AbortSignal): Promise<GuardrailPolicyResponse> {
  return request<GuardrailPolicyResponse>(OPERATIONS.readGuardrail, {}, undefined, signalOptions(signal))
}

/** Replace the content-egress guardrail policy (PUT /admin/api/admin/guardrail). */
export function saveGuardrailPolicy(policy: GuardrailPolicy): Promise<GuardrailPolicyResponse> {
  return request<GuardrailPolicyResponse>(OPERATIONS.writeGuardrail, {}, policy)
}

/* ── egress results ────────────────────────────────────────── */

/** The status the results table filters on. */
export type EgressStatus = 'blocked' | 'revised' | 'monitored' | 'clean'

/** One rule hit on a decision. */
export interface EgressHit {
  readonly ruleId: string
  readonly category: string
  readonly surface: 'egressGuard' | 'streamChunk'
  readonly layer: number
  readonly matches: number
  readonly channel?: 'text' | 'reasoning' | 'tool-call'
}

/** The guardrail decision a record carries. */
export interface EgressGuardrail {
  readonly mode: GuardrailMode
  readonly action: 'allow' | 'revise' | 'block'
  readonly surface: 'egressGuard' | 'streamChunk'
  readonly layer: number
  readonly ruleIds: readonly string[]
  readonly hits: readonly EgressHit[]
  readonly redactions: number
  readonly policyVersion: string
  readonly terminated: boolean
  readonly degraded?: boolean
}

/** One row of the egress results table. */
export interface EgressEntry {
  readonly seq: number
  readonly at: string
  readonly requestId: string
  readonly traceId?: string
  readonly actor: string
  readonly keyId?: string
  readonly operation: string
  readonly outcome?: 'allow' | 'deny' | 'error'
  readonly model?: string
  readonly servedModel?: string
  readonly provider?: string
  readonly region?: string
  readonly status: EgressStatus
  readonly guardrail: EgressGuardrail
  readonly policy?: {
    readonly dataClass?: string
    readonly rule?: string
    readonly reason?: string
  }
  readonly toolCalls?: {
    readonly completed: boolean
    readonly names: readonly string[]
  }
  readonly costMicros?: number
  readonly responseChars?: number
  readonly inputHash?: string
  readonly hasInput: boolean
}

/** One page of a search. */
export interface EgressPage {
  readonly chainId: string
  readonly entries: readonly EgressEntry[]
  readonly matched: number
  readonly scanned: number
  readonly limit: number
  readonly offset: number
  readonly more: boolean
}

/** The raw audit record, as the detail read returns it. */
export interface EgressRecord {
  readonly seq: number
  readonly at: string
  readonly mode: 'metadata_only' | 'full_payload'
  readonly event: {
    readonly type: string
    readonly actor: string
    readonly action: string
    readonly target?: string
    readonly requestId?: string
    readonly traceId?: string
    readonly orgId?: string
    readonly outcome?: 'allow' | 'deny' | 'error'
    readonly metadata?: Readonly<Record<string, unknown>>
    readonly input?: string
    readonly output?: string
    readonly inputHash?: string
    readonly outputHash?: string
  }
  readonly prevHash: string
  readonly hash: string
}

/** One decision plus the record that carries it. */
export interface EgressRecordDetail {
  readonly chainId: string
  readonly entry: EgressEntry
  readonly record: EgressRecord
}

/** The filter the screen submits. `undefined` members are omitted. */
export interface EgressQueryInput {
  readonly q?: string
  readonly status?: readonly EgressStatus[]
  readonly since?: string
  readonly until?: string
  readonly key?: string
  readonly model?: string
  readonly rule?: string
  readonly surface?: 'egressGuard' | 'streamChunk'
  readonly degraded?: boolean
  readonly limit?: number
  readonly offset?: number
}

/**
 * Search the data plane's guardrail decisions.
 *
 * A 501 means the control plane is not attached to a data-plane chain; the
 * screen renders that named state rather than an empty result.
 */
export function searchEgress(input: EgressQueryInput, signal?: AbortSignal): Promise<EgressPage> {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      if (value.length > 0) params.set(name, value.join(','))
      continue
    }
    if (typeof value === 'boolean') {
      if (value) params.set(name, 'true')
      continue
    }
    params.set(name, String(value))
  }
  const query = params.toString()
  return request<EgressPage>(OPERATIONS.searchEgress, {}, undefined, { ...signalOptions(signal), ...(query.length > 0 ? { query } : {}) })
}

/** Read one decision and its record by chain position. */
export function readEgressRecord(seq: number, signal?: AbortSignal): Promise<EgressRecordDetail> {
  return request<EgressRecordDetail>(OPERATIONS.readEgressRecord, { seq }, undefined, signalOptions(signal))
}

/* ── catalog (D41) ───────────────────────────────────────────────────────── */

/** One place a logical model is served (D71). */
export interface CatalogTarget {
  readonly provider: string
  readonly model?: string
  readonly snapshot?: string
  readonly region?: string
  readonly weight?: number
  /**
   * The target's observed health. It rides the catalog because it is
   * a fact about the deployment, not about the model — the Routing screen's
   * draft editor round-trips it unchanged.
   */
  readonly health?: {
    readonly state: string
    readonly inFlight?: number
    readonly observedAt?: string
  }
}

/**
 * The model's L0 prompt-cache facts, as `registry.yaml` states
 * them. Absent fields fall back to `cache.l0` in the deployment config.
 */
export interface CatalogCachePolicy {
  /** The smallest prefix the model's provider caches, in tokens. */
  readonly minPrefixTokens?: number
  /** The cacheable-region granularity, in tokens. */
  readonly increment?: number
  /** The wire family the model caches with. */
  readonly style?: 'anthropic' | 'openai' | 'none'
}

/**
 * One model's price in the console's single unit — per 1,000,000 tokens.
 *
 * The control plane normalizes both registry-authored forms into this shape
 * before it answers `/admin/catalog`. The browser never converts
 * units; `authoredUnit` is a label for the file, not an instruction to divide.
 */
export interface CatalogPricing {
  readonly unit: 'per1m'
  /** The unit the operator wrote in `registry.yaml`. Defaults to legacy per 1K. */
  readonly authoredUnit?: 'per1k' | 'per1m'
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly cacheWrite5m?: number
  readonly cacheWrite30m?: number
  readonly cacheWrite1h?: number
  readonly cacheWrite12h?: number
  readonly reasoning?: number
  readonly currency?: string
  readonly billingCurrency?: string
  readonly tiers?: readonly {
    readonly fromInputTokens: number
    readonly input: number
    readonly output: number
    readonly cacheRead?: number
    readonly cacheWrite?: number
    readonly cacheWrite5m?: number
    readonly cacheWrite30m?: number
    readonly cacheWrite1h?: number
    readonly cacheWrite12h?: number
    readonly reasoning?: number
  }[]
}

export interface CatalogModel {
  readonly id: string
  /** Whether the active bundle already carries this row. */
  readonly state?: ArtifactPublicationState
  /**
   * The rate-card key computed by the control plane from the primary target
   * The browser never derives it: `skuId()` belongs to accounting.
   */
  readonly sku?: string
  /** Tenant ids allowed to use this model; registry data that must round-trip. */
  readonly tenants?: readonly string[]
  /** ISO availability window; registry data that must round-trip. */
  readonly availableFrom?: string
  readonly availableUntil?: string
  /** The grouping key for "the same model served elsewhere" (D71). */
  readonly canonicalId?: string
  /** When this model last changed, from the control plane's registry publication. */
  readonly updatedAt?: string
  readonly capabilities?: readonly string[]
  readonly tiers?: readonly string[]
  /**
   * The model's L0 prompt-cache facts, when the registry
   * declares them. Carried through the draft round-trip so a console publish
   * cannot silently drop the block.
   */
  readonly cache?: CatalogCachePolicy
  /**
   * Where the model is served (D71). The first target is the primary one; a
   * data plane that predates D71 reports the flat `provider`/`weight`/`region`
   * fields instead, which {@link primaryTarget} does not read.
   */
  readonly targets?: readonly CatalogTarget[]
  readonly latencyMs?: number
  /**
   * Free-form operator notes (max 240 chars). Registry data, so it rides the
   * signed bundle and round-trips through the catalog like a capability.
   */
  readonly notes?: string
  /** Which authority prices the model (D-BILL-1). */
  readonly priceSource?: 'catalog' | 'registry' | 'auto'
  /** The declared source id that owns the effective billed rate, when reported. */
  readonly priceSourceId?: string
  readonly pricing?: CatalogPricing
}

/** The primary target of a catalog model, when the data plane reported one. */
export function primaryTarget(model: CatalogModel): CatalogTarget | undefined {
  return model.targets?.[0]
}

export interface SkuRate {
  /** Whether the active price section already carries this SKU. */
  readonly state?: ArtifactPublicationState
  readonly inputPer1M: number
  readonly outputPer1M: number
  readonly cacheReadPer1M?: number
  readonly cacheWritePer1M?: number
  readonly cacheWrite5mPer1M?: number
  readonly cacheWrite30mPer1M?: number
  readonly cacheWrite1hPer1M?: number
  readonly cacheWrite12hPer1M?: number
  readonly reasoningPer1M?: number
}

/** The failure policy a handler runs under (D60). */
export type FailurePolicy = 'fail-closed' | 'fail-open' | 'skip'

/** One phase a plugin joins, with the policy the runtime applies there. */
export interface PluginPhaseEntry {
  readonly phase: string
  readonly policy: FailurePolicy
  /**
   * The effective handler priority in this phase (the minimum when several
   * handlers share it). Absent from catalog snapshots written before the data
   * plane reported per-phase priorities; the UI then shows the bare phase name
   * rather than inventing a priority from the plugin-level default.
   */
  readonly priority?: number
}

/**
 * One plugin in the data plane's reported plan.
 *
 * The runtime reports the declaration it enforces (`runtime.inventory()`), so
 * this list cannot drift from the order and policies the gateway actually
 * runs.
 */
export interface PluginInventoryEntry {
  readonly name: string
  readonly priority: number
  readonly phases: readonly PluginPhaseEntry[]
  readonly streamInspector: boolean
}

/**
 * The Tier-A guardrail tally the data plane reported (D63).
 *
 * A `null` field is "not measured" — the panel renders its named empty state
 * rather than a fabricated zero.
 */
export interface GuardrailTally {
  readonly decided: number | null
  readonly blocked: number | null
  /** Decisions that masked a span and continued (the data plane's `revised`). */
  readonly revised: number | null
  readonly degraded: number | null
  /** Decisions by surface (`egressGuard` / `streamChunk`). */
  readonly bySurface: Readonly<Record<string, number>>
  readonly byRule: Readonly<Record<string, number>>
  /** Requests whose usage record was marked terminated by a guardrail. */
  readonly terminated?: number
}

/**
 * One detector in the pack the data plane compiled.
 *
 * The pack is the authority on which categories exist: a rule's `category` is
 * a free string, not a closed `pii`/`secret` set, so the Content safety screen
 * renders whatever the pack reports. `source` says whether the rule came with
 * the gateway or from the deployment's rule file.
 */
export interface GuardrailRuleSummary {
  readonly id: string
  readonly category: string
  readonly description: string
  readonly source: 'builtin' | 'file'
}

/** One gate's counters (D-C10-8). */
export interface PhaseWindow {
  readonly entered: number
  readonly refused: number
  readonly faults: number
}

/** The five periods the Overview lets an operator select. */
export type TelemetryPeriod = '1m' | '5m' | '1h' | '1d' | '1w'

/**
 * One point of the Admitted/Refused trend line: the bucket start and the two
 * counts the headline cards show. The ratio of points to period is decided by
 * the producer (2 for 1m, 5 for 5m, up to 60 for 1h, 24 for 1d, 7 for 1w).
 */
export interface TelemetryTrendPoint {
  readonly at: string
  readonly admitted: number
  readonly refused: number
}

/** One gate's lifetime totals plus the rolling window the verdict uses. */
export interface PhaseTelemetry extends PhaseWindow {
  readonly window: PhaseWindow
  /** Lifetime refusals by reason code; absent when this phase refused nothing. */
  readonly byReason?: Readonly<Record<string, number>>
}

/**
 * The one cache-status shape every data-plane surface publishes.
 *
 * A structural mirror of `CacheStatus` in `http/src/observability.ts`: this SPA
 * has no workspace dependency edge on `http`, so the wire DTO is declared here
 * and kept field-for-field in step with the data plane. `hitRatio` is derived
 * once on the data plane; a renderer never re-derives it, and null always means
 * "no observation" rather than a measured 0%.
 */
export interface CacheStatus {
  /** `observed` means the counters exist; `not-observed` keeps nulls honest. */
  readonly status?: 'observed' | 'not-observed'
  readonly hits: number | null
  readonly misses: number | null
  readonly hitRatio: number | null
}

/** Both the lifetime and the per-period cache views use this shape. */
export type CacheTelemetry = CacheStatus & { readonly l1?: CacheStatus }

/** Both the lifetime and the per-period compression views use this shape. */
export interface CompressionTelemetry {
  readonly requests: number
  readonly applied: number
  readonly skipped: number
  readonly degraded: number
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly savedRatio: number | null
}

/**
 * The data plane's counters, as the Overview reads them.
 *
 * Every number is cumulative since `startedAt`, and a number absent from here
 * was not measured — the panel names it rather than drawing a zero. `phases`
 * accepts a bare number from a data plane that predates D-C10-8: it carries
 * refusals only, so the node shows a count and no rate.
 */
export interface DataPlaneTelemetry {
  readonly reportedAt: string
  readonly startedAt: string
  /** The rolling window the gate rates and verdicts use, in seconds. */
  readonly windowSeconds: number
  /**
   * Per-phase windows for the Overview's five selectable periods. Absent on a
   * snapshot from a data plane that predates them: fall back to
   * `phases[*].window` and label that window honestly rather than inventing a
   * number the producer did not send.
   */
  readonly windows?: Readonly<Record<TelemetryPeriod, Readonly<Record<string, PhaseWindow>>>>
  /**
   * The cache/compression counters for the same five periods. Absent on a data
   * plane that predates per-hour KPI bucketing; the console then keeps the
   * lifetime numbers and names that basis rather than inventing a window.
   */
  readonly windowsCache?: Readonly<Record<TelemetryPeriod, CacheTelemetry>>
  readonly windowsCompression?: Readonly<Record<TelemetryPeriod, CompressionTelemetry>>
  /**
   * Ordered admitted/refused points per period for the two headline trend
   * lines. Absent on a data plane that predates bucketing; the console hides
   * the line rather than inventing one.
   */
  readonly trend?: Readonly<Record<TelemetryPeriod, readonly TelemetryTrendPoint[]>>
  /** How many minute buckets and hour buckets the producer retains. */
  readonly retention: { readonly minuteBuckets: number; readonly hourBuckets: number }
  /**
   * Entries, refusals and faults at each gate, lifetime and windowed.
   *
   * A phase that has not run is **absent** — it has not been counted, which is
   * not the same as zero (D64). The Overview draws the named state, never a
   * fabricated zero.
   */
  readonly phases: Readonly<Record<string, PhaseTelemetry | number>>
  readonly providers: Readonly<Record<string, number>>
  readonly latency: { readonly p50Ms: number | null; readonly samples: number }
  readonly plugins: { readonly failures: number }
  readonly fleet: { readonly instances: number; readonly inFlight: number }
  /**
   * L0 is the provider prompt cache reported in the data-plane snapshot. A
   * deployment may also publish an L1 gateway-cache row; until then the L1
   * tally stays absent rather than being drawn as a measured zero. Both read
   * the one {@link CacheStatus} shape; the ratio is never re-derived here.
   */
  readonly cache: CacheTelemetry
  /**
   * Compression savings counters, computed from the two compression metric
   * families. A data plane that predates them omits the block; the console
   * names that as `not reported` rather than drawing a zero.
   */
  readonly compression: CompressionTelemetry
}

/**
 * One provider the data plane reported (D71).
 *
 * The endpoint and the credential reference are what re-publishing an
 * unchanged registry needs; `headers` and `probe` are registry.yaml-only and
 * are deliberately absent. `credentialRef` names an environment variable, not
 * a secret value.
 */
export interface CatalogProvider {
  readonly id: string
  /** Whether the active bundle already carries this provider. */
  readonly state?: ArtifactPublicationState
  readonly protocol?: string
  /** The credential-free HTTP(S) endpoint. */
  readonly baseUrl?: string
  /** The environment variable that holds the credential, never the credential. */
  readonly credentialRef?: string
  readonly region?: string
}

export interface CatalogSnapshot {
  readonly generatedAt: string
  readonly models: readonly CatalogModel[]
  /**
   * The provider facts the data plane runs.
   *
   * Absent on a data plane that predates this field; the Routing draft then
   * starts with empty endpoint fields, which is a "not reported" state rather
   * than an invalid registry.
   */
  readonly providers?: readonly CatalogProvider[]
  readonly rateCard: { readonly version: string; readonly validFrom: string; readonly validTo?: string; readonly skus: Readonly<Record<string, SkuRate>> } | null
  /** The catalog source's freshness (D-BILL-2). */
  readonly catalog?: {
    readonly source: string
    readonly fetchedAt?: string
    readonly ageSeconds?: number
    readonly stale: boolean
  } | null
  /** The runtime's plugin plan; absent on a data plane that has not reported it (D60). */
  readonly plugins?: readonly PluginInventoryEntry[]
  /** The Tier-A guardrail tally; `null` until the first decision is observed. */
  readonly guardrails?: GuardrailTally | null
  /**
   * The compressor's status in the data plane's runtime plan. Absent
   * when the config block is absent (`not configured`); `{ enabled: false }`
   * when it is present but off (`disabled by config`); otherwise active.
   */
  readonly compression?: {
    readonly enabled: boolean
    readonly stage: 'off' | 'extractive'
  }
  /**
   * The detector pack the data plane compiled.
   *
   * Absent on a data plane that predates this field; the Content safety screen
   * then says no pack has been reported rather than guessing the categories.
   */
  readonly guardrailRules?: readonly GuardrailRuleSummary[]
  /** The data plane's counters; absent until it reports a snapshot. */
  readonly telemetry?: DataPlaneTelemetry | null
  /**
   * The data plane's live budget counters, pushed with this catalog. Absent
   * when budgets are not configured or before the first report; `null` when no
   * verified budget snapshot is loaded.
   */
  readonly budgetConsumption?: BudgetConsumption | null
}

export function getCatalog(signal?: AbortSignal): Promise<CatalogSnapshot> {
  return request<CatalogSnapshot>(OPERATIONS.readCatalog, {}, undefined, signalOptions(signal))
}

/**
 * The data plane's newest telemetry snapshot (D64 live channel). The control
 * plane keeps it as ephemeral state and refreshes it every 5 s; a 501 means no
 * publish has landed yet, in which case the caller falls back to the catalog
 * copy rather than drawing a zero.
 */
export function getLiveTelemetry(signal?: AbortSignal): Promise<{ telemetry: DataPlaneTelemetry }> {
  return request<{ telemetry: DataPlaneTelemetry }>(OPERATIONS.readLiveTelemetry, {}, undefined, signalOptions(signal))
}

/* ── cache (D-C2) ────────────────────────────────────────────────────────── */

/** One volatile token the linter found in a stable prefix. */
export interface CacheLintFinding {
  readonly kind: string
  readonly text: string
  readonly line: number
  readonly column: number
  readonly message: string
}

/** The linter's answer. */
export interface CacheLintResult {
  readonly clean: boolean
  readonly findings: readonly CacheLintFinding[]
}

/** Lint a prompt template's stable prefix. */
export function lintCachePrompt(text: string, signal?: AbortSignal): Promise<CacheLintResult> {
  return request<CacheLintResult>(OPERATIONS.lintCache, {}, { text }, signalOptions(signal))
}

/** The advisor's answer, priced from the registry bundle's rate card. */
export interface CacheEconomicsResult {
  readonly model: string
  readonly prefixTokens: number
  readonly calls: number
  readonly inputPer1M: number
  readonly writeMultiplier: number
  readonly readMultiplier: number
  readonly noCacheMicros?: number
  readonly cachedMicros?: number
  readonly savingsMicros?: number
  readonly worthwhile: boolean
  readonly breakEven: { readonly exact: number; readonly reads: number } | null
  readonly reason?: string
}

/** Ask whether caching a prefix pays for itself. */
export function getCacheEconomics(
  query: { readonly model: string; readonly prefixTokens: number; readonly calls: number },
  signal?: AbortSignal,
): Promise<CacheEconomicsResult> {
  const params = new URLSearchParams({
    model: query.model,
    prefixTokens: String(query.prefixTokens),
    calls: String(query.calls),
  })
  return request<CacheEconomicsResult>(OPERATIONS.readCacheEconomics, {}, undefined, { ...signalOptions(signal), query: params.toString() })
}

/* ── compression savings ───────────────────────────────────────────── */

/** One model's contribution to a month's compression savings. */
export interface CompressionSavingsModel {
  readonly model: string
  readonly requests: number
  readonly applied: number
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly savedTokens: number
}

/** A month's compression savings, aggregated from the ledger (GET usage/compression). */
export interface CompressionSavings {
  readonly period: string
  readonly requests: number
  readonly applied: number
  readonly skipped: number
  readonly degraded: number
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly savedTokens: number
  /** Real provider-billed cost of the measured (compressed) requests, integer micro-USD. */
  readonly billedCostMicros: number
  /** Priced counterfactual of a month's compression delta, integer micro-USD. An estimate, never billed. */
  readonly estimatedSavedMicros: number
  /** `(before - after) / before`, or `null` for an empty period. */
  readonly savedRatio: number | null
  /** Sorted by `savedTokens` descending. */
  readonly byModel: readonly CompressionSavingsModel[]
}

/** Read a month's compression savings for the chargeback window. */
export function getCompressionSavings(period: string, signal?: AbortSignal): Promise<CompressionSavings> {
  const params = new URLSearchParams({ period })
  return request<CompressionSavings>(OPERATIONS.readCompressionSavings, {}, undefined, { ...signalOptions(signal), query: params.toString() })
}

/** A provider endpoint and secret-manager reference submitted with a registry draft. */
export interface RegistryPublishProvider {
  readonly id: string
  readonly protocol: 'openai'
  readonly baseUrl: string
  /** A reference name, never the provider's secret value. */
  readonly credentialRef: string
  /** The provider's residency region; registry data that must round-trip. */
  readonly region?: string
}

/** One model descriptor submitted by the Routing draft editor. */
export interface RegistryPublishModel {
  readonly id: string
  readonly canonicalId?: string
  readonly capabilities: readonly string[]
  readonly tiers: readonly string[]
  /** Free-form operator notes (max 240 chars); part of the signed registry. */
  readonly notes?: string
  readonly priceSource?: 'catalog' | 'registry' | 'auto'
  readonly pricing?: CatalogModel['pricing']
  readonly latencyMs?: number
  /** L0 prompt-cache facts; part of the signed registry. */
  readonly cache?: CatalogModel['cache']
  /** Access window and tenancy are registry data, not console-only state. */
  readonly tenants?: readonly string[]
  readonly availableFrom?: string
  readonly availableUntil?: string
  readonly targets: readonly {
    readonly provider: string
    readonly model?: string
    readonly snapshot?: string
    readonly region?: string
    readonly weight: number
    readonly health?: { readonly state: string }
  }[]
}

/** The complete candidate source; the control plane assigns generation and signs it. */
/** A virtual model in a complete publish candidate; `referencingKeys` is console-only. */
export interface RegistryPublishVirtualModel {
  readonly id: string
  readonly models: readonly { readonly model: string; readonly providers?: readonly string[] }[]
  readonly upstreamRouting?: { readonly strategy?: string }
  readonly disabled?: boolean
  readonly maxAttempts?: number
}

export interface RegistryPublishInput {
  readonly providers: readonly RegistryPublishProvider[]
  readonly models: readonly RegistryPublishModel[]
  /** Omitting this clears the generation's virtual models — always send the current set. */
  readonly virtualModels?: readonly RegistryPublishVirtualModel[]
}

/**
 * Project the console's virtual-model list into a publish candidate.
 *
 * The list route adds `referencingKeys` (a console-only blast-radius number)
 * that the publish validator refuses. A whole-registry publish is a complete
 * replacement, so both publishing screens must send this projection — omitting
 * it would silently clear every virtual model.
 */
export function publishableVirtualModels(
  summaries: readonly VirtualModelSummary[],
): readonly RegistryPublishVirtualModel[] {
  return summaries.map(summary => ({
    id: summary.id,
    models: summary.models,
    ...(summary.upstreamRouting === undefined ? {} : { upstreamRouting: summary.upstreamRouting }),
    disabled: summary.disabled,
    ...(summary.maxAttempts === undefined ? {} : { maxAttempts: summary.maxAttempts }),
  }))
}

/** The control plane's explicit publication result. */
export interface RegistryPublishResult {
  readonly accepted: true
  readonly generation: number
  /**
   * Set when the GatewayConfigBundle channel is configured: the publish staged
   * a draft for the Gateway bundle config screen instead of applying live.
   * Legacy responses omit it — the editor keeps its "accepted and signed"
   * wording rather than inventing a draft.
   */
  readonly draft?: boolean
  /** The staged bundle draft's version; present when `draft` is true. */
  readonly draftVersion?: number
  /** Set when strict-version mode auto-published the generation. */
  readonly published?: boolean
  /** The bundle activated by that auto-publish. */
  readonly activeVersion?: number
  /** A refused auto-publish; the generation is persisted but not active. */
  readonly publishError?: { readonly code: string; readonly reason: string }
}

/** Publish a complete registry source; the server validates and signs it. */
export function publishRegistry(input: RegistryPublishInput): Promise<RegistryPublishResult> {
  return request<RegistryPublishResult>(OPERATIONS.publishRegistryBundle, {}, input)
}

/**
 * A fresh, advisory probe of a provider's health endpoint.
 *
 * The control plane resolves the provider id server-side (the browser never
 * supplies a URL) and calls the probe configured in `registry.yaml`. The result
 * is shown beside, not substituted for, the operator's declared health state.
 */
export interface ProviderHealthReport {
  readonly provider: string
  readonly state: 'ready' | 'loading' | 'unreachable' | 'skipped'
  readonly detail: string
  readonly latencyMs?: number
  readonly checkedAt: string
  /** Whether the deployment requires a probe for this provider. */
  readonly required: boolean
}

/**
 * Ask the control plane to probe one provider by id.
 *
 * A deployment with no probe configured answers `501 not_configured`; the
 * caller names that state rather than inventing a health result.
 */
export function probeProviderHealth(input: { readonly provider: string }, signal?: AbortSignal): Promise<ProviderHealthReport> {
  return request<ProviderHealthReport>(OPERATIONS.probeProviderHealth, {}, input, signalOptions(signal))
}

/** The fields the publication probe reads; the rest of the bundle is opaque here. */
/** The provider facts a discovery request needs; the credential stays a reference. */
export interface ProviderDiscoveryInput {
  readonly id: string
  readonly baseUrl: string
  readonly credentialRef: string
}

/** One model id the provider endpoint reported — capabilities are not inferred. */
export interface DiscoveredProviderModel {
  readonly id: string
  readonly ownedBy?: string
  readonly maxModelLen?: number
}

/** The ids-only discovery result; the control plane never returns a secret. */
export interface ProviderDiscoveryReport {
  readonly provider: string
  readonly baseUrl: string
  readonly models: readonly DiscoveredProviderModel[]
  readonly capabilitiesInferred: false
  readonly warning: string
}

/**
 * Ask the control plane to read the provider's model list.
 *
 * The browser never calls an arbitrary URL: the control plane resolves the
 * credential reference and applies its endpoint validation server-side.
 */
export function discoverProviderModels(input: ProviderDiscoveryInput, signal?: AbortSignal): Promise<ProviderDiscoveryReport> {
  return request<ProviderDiscoveryReport>(OPERATIONS.discoverProviderModels, {}, input, signalOptions(signal))
}

/**
 * One model from the active registry document, in the registry's own shape.
 *
 * Revert reads this instead of the merged catalog: the catalog carries the
 * authoring copy of a staged publish, while this is the active generation
 * Pricing values are supplied from `/admin/catalog`, which normalizes
 * both authored units; the other descriptor fields are verbatim registry data.
 */
export interface RegistryDocumentModel {
  readonly id: string
  readonly canonicalId?: string
  readonly capabilities?: readonly string[]
  readonly tiers?: readonly string[]
  readonly cache?: CatalogCachePolicy
  readonly tenants?: readonly string[]
  readonly availableFrom?: string
  readonly availableUntil?: string
  readonly notes?: string
  readonly priceSource?: 'catalog' | 'registry' | 'auto'
  readonly pricing?: unknown
  readonly targets?: readonly {
    readonly provider: string
    readonly model?: string
    readonly snapshot?: string
    readonly region?: string
    readonly weight?: number
    readonly health?: { readonly state: string }
  }[]
}

/** The active signed generation, widened to what the route already answers. */
export interface RegistryBundleSummary {
  readonly generation: number
  readonly providers?: readonly CatalogProvider[]
  readonly models?: readonly RegistryDocumentModel[]
  readonly virtualModels?: readonly unknown[]
}

/** The active price catalog section, as reported by the control plane. */
export interface PriceCatalogSummary {
  /** The generation the active section belongs to, when one was published. */
  readonly generation?: number
  readonly source?: string
  readonly fetchedAt?: string
  readonly stale?: boolean
  readonly skus?: readonly string[]
}

/** Read the active price catalog section for a Revert. */
export function getPriceCatalog(signal?: AbortSignal): Promise<PriceCatalogSummary> {
  return request<PriceCatalogSummary>(OPERATIONS.readPriceCatalog, {}, undefined, signalOptions(signal))
}

/**
 * Read the current signed generation.
 *
 * Used to tell "publication is configured" from `501 not_configured` before the
 * Routing screen offers a Publish button that cannot work.
 */
export function getRegistryBundle(signal?: AbortSignal): Promise<RegistryBundleSummary> {
  return request<RegistryBundleSummary>(OPERATIONS.readRegistryBundle, {}, undefined, signalOptions(signal))
}

/* ── registry authoring draft ─────────────────────────────────────────────── */

/**
 * One persisted authoring draft of the registry (the Direct models table).
 *
 * `models` is the console's own draft shape, stored verbatim: the control plane
 * treats a draft as unvalidated authoring data and only a publish validates it.
 * `updatedAt` is the per-model time the draft last changed that model, which is
 * what makes the "Update time" column survive a reload.
 */
export interface RegistryDraftSnapshot {
  readonly models: readonly unknown[]
  readonly savedAt: string
  readonly updatedAt: Readonly<Record<string, string>>
}

/**
 * Read the saved draft, or `null` when none exists.
 *
 * A control plane without draft persistence (or an older one with no route)
 * answers 501/404; that is not an error for the screen — it falls back to the
 * catalog-seeded in-memory draft rather than hiding the editor.
 */
export async function getRegistryDraft(signal?: AbortSignal): Promise<RegistryDraftSnapshot | null> {
  try {
    const result = await request<{ readonly draft: RegistryDraftSnapshot | null }>(
      OPERATIONS.readRegistryDraft, {}, undefined, signalOptions(signal),
    )
    return result.draft ?? null
  } catch (error) {
    if (error instanceof ApiError && (error.code === 'not_configured' || error.code === 'not_found' || error.status === 404)) {
      return null
    }
    throw error
  }
}

/**
 * Persist the working copy. `changed` names the ids this save touched, so the
 * server stamps those and keeps the previous time for every untouched model.
 */
export function saveRegistryDraft(input: {
  readonly models: readonly unknown[]
  readonly changed: readonly string[]
}): Promise<RegistryDraftSnapshot> {
  return request<RegistryDraftSnapshot>(OPERATIONS.saveRegistryDraft, {}, input)
}

/** Drop the saved draft without touching the published generation. */
export function clearRegistryDraft(): Promise<{ readonly cleared: boolean }> {
  return request<{ readonly cleared: boolean }>(OPERATIONS.clearRegistryDraft, {}, undefined)
}

/* ── registry virtual models ──────────────────────────────────── */

/** The upstream-routing strategies a virtual model may declare. */
export type UpstreamRoutingStrategy = 'disabled' | 'round_robin'

/**
 * The refusal a request to a disabled virtual-model address receives.
 *
 * The v2 code was `group_disabled`; v3 renames it, and the console displays
 * the new name so an operator greps the code the data plane actually emits.
 */
export const VIRTUAL_MODEL_DISABLED = 'virtual_model_disabled'

/**
 * A virtual model's upstream routing.
 *
 * `strategy` is a plain string on the read shape: an unknown value is refused
 * by the registry's bundle validation, so the console renders it as a named
 * state rather than silently treating it as `disabled`.
 */
export interface VirtualModelUpstreamRouting {
  readonly strategy?: string
}

/** One entry of a virtual model: a model and its ordered provider list. */
export interface VirtualModelEntry {
  /** The gateway-local model id. */
  readonly model: string
  /** The admin-defined failover order; absent means every target, in registry order. */
  readonly providers?: readonly string[]
}

/** One virtual model as the list route reports it. */
export interface VirtualModelSummary {
  /** The id. No prefix is required; `v_` is the convention (`grp_…` stays valid). */
  readonly id: string
  /** Whether the active bundle already carries this virtual model. */
  readonly state?: ArtifactPublicationState
  /** The ordered entries; at least one. */
  readonly models: readonly VirtualModelEntry[]
  /** How the virtual-model address selects its first model; absent means `disabled`. */
  readonly upstreamRouting?: VirtualModelUpstreamRouting
  /** Whether the virtual model is the emergency stop; requests get `403 virtual_model_disabled`. */
  readonly disabled: boolean
  /** The attempt cap (1–10), present only when declared; default is the eligible pair count. */
  readonly maxAttempts?: number
  /** How many keys hold this virtual-model reference (the blast radius before a commit). */
  readonly referencingKeys: number
}

/** The list route's envelope. */
export interface VirtualModelList {
  readonly virtualModels: readonly VirtualModelSummary[]
}

/** A list body that may carry the v2 alias instead of the v3 name. */
interface VirtualModelListBody {
  readonly virtualModels?: readonly VirtualModelSummary[]
  /** @deprecated v2 alias, accepted on read only. */
  readonly groups?: readonly VirtualModelSummary[]
}

/**
 * The virtual models a list body carries.
 *
 * The response is `{ virtualModels }` in v3. A control plane mid-upgrade may
 * still answer `{ groups }`; that alias is read here and nowhere else, so a
 * legacy response cannot leak the retired vocabulary into a screen.
 * @param body - the envelope, a bare list, or nothing.
 * @returns the virtual models; `[]` when the body carries none.
 */
export function virtualModelsOf(
  body: VirtualModelListBody | readonly VirtualModelSummary[] | null | undefined,
): readonly VirtualModelSummary[] {
  if (body === null || body === undefined) return []
  if (Array.isArray(body)) return body as readonly VirtualModelSummary[]
  const envelope = body as VirtualModelListBody
  return envelope.virtualModels ?? envelope.groups ?? []
}

/** One key's consequences in a virtual-model read. */
export interface VirtualModelImpactKey {
  /** The key id. */
  readonly keyId: string
  /** How many pairs the key resolves to. */
  readonly pairsSize: number
  /** How many granted operations a remaining pair can still perform. */
  readonly operationsSize: number
  /** Direct refs this change drops because their pair leaves the catalogue. */
  readonly droppedDirectRefs: readonly string[]
}

/** The aggregate consequences a write is judged on. */
export interface VirtualModelImpact {
  /** How many keys hold a reference to one of the changed virtual models. */
  readonly referencingKeys: number
  /** One row per referencing key. */
  readonly keys: readonly VirtualModelImpactKey[]
  /** Keys that would have no pair at all. */
  readonly emptyModels: readonly string[]
  /** Keys whose remaining pairs support none of their granted operations. */
  readonly emptyOperations: readonly string[]
  /** Keys left with no pair **from the changed virtual model** (the per-VM guard). */
  readonly emptyVirtualModels?: readonly string[]
  /** Keys left with no operation the changed virtual model's pairs support. */
  readonly emptyVirtualModelOperations?: readonly string[]
}

/** One referencing key's raw entitlement and what it keeps after the change. */
export interface VirtualModelKeyDetail {
  /** The key id. */
  readonly keyId: string
  /** The key's stored direct refs, unchanged. */
  readonly models: readonly string[]
  /** The key's stored virtual-model refs, unchanged. */
  readonly virtualModels: readonly string[]
  /** @deprecated v2 alias of {@link virtualModels}. */
  readonly groups?: readonly string[]
  /** The key's stored operations. */
  readonly operations: readonly string[]
  /** The pairs the key resolves to after the change. */
  readonly pairsAfter: readonly string[]
  /** The operations a remaining pair can still perform after the change. */
  readonly operationsAfter: readonly string[]
  /** Direct refs the change drops because their pair leaves the catalogue. */
  readonly droppedDirectRefs: readonly string[]
}

/** One virtual model with its live impact and referencing keys. */
export interface VirtualModelDetail {
  /** The virtual model id. */
  readonly id: string
  /** Whether the active bundle already carries this virtual model. */
  readonly state?: ArtifactPublicationState
  /** The ordered entries. */
  readonly models: readonly VirtualModelEntry[]
  /** How the address selects its first model. */
  readonly upstreamRouting?: VirtualModelUpstreamRouting
  /** Whether the virtual model is switched off. */
  readonly disabled: boolean
  /** The attempt cap, present only when the virtual model declares one. */
  readonly maxAttempts?: number
  /** The referencing-key count, when the read reports it outside `impact`. */
  readonly referencingKeys?: number
  /** The aggregate impact of the live membership. */
  readonly impact?: VirtualModelImpact
  /** One row per key that holds the virtual-model reference. */
  readonly keys?: readonly VirtualModelKeyDetail[]
}

/** The patch a virtual-model edit sends; an absent field is unchanged. */
export interface UpdateVirtualModelInput {
  /** The ordered entries; replaces the published list. */
  readonly models?: readonly VirtualModelEntry[]
  /** The rotation strategy; `disabled` turns rotation off and leaves failover on. */
  readonly upstreamRouting?: { readonly strategy: UpstreamRoutingStrategy }
  /** The emergency stop; allowed even when it would empty a key. */
  readonly disabled?: boolean
  /** The attempt cap, 1–10; omit to use the eligible pair count (capped at 10). */
  readonly maxAttempts?: number
}

/** The body a virtual-model create sends. */
export interface CreateVirtualModelInput {
  /** A lower-case, slash-free id; `v_` is the convention, not a requirement. */
  readonly id: string
  /** The ordered entries; at least one, one per model id. */
  readonly models: readonly VirtualModelEntry[]
  /** The rotation strategy; omitted means `disabled`. */
  readonly upstreamRouting?: { readonly strategy: UpstreamRoutingStrategy }
  /** The emergency stop; a fresh virtual model is created enabled unless this is set. */
  readonly disabled?: boolean
  /** The attempt cap, 1–10; the registry default applies when omitted. */
  readonly maxAttempts?: number
}

/** The published entry a write returns. */
export interface VirtualModelPublished {
  /** The virtual model id. */
  readonly id: string
  /** The ordered entries as published. */
  readonly models: readonly VirtualModelEntry[]
  /** How the address selects its first model. */
  readonly upstreamRouting?: VirtualModelUpstreamRouting
  /** Whether the virtual model is switched off. */
  readonly disabled: boolean
  /** The attempt cap, present only when declared. */
  readonly maxAttempts?: number
}

/** A virtual-model edit's answer: the signed generation, the entry and its impact. */
export interface VirtualModelUpdate {
  readonly accepted: true
  /** The new signed registry generation. */
  readonly generation: number
  /** The published entry; a control plane mid-upgrade may name it `group`. */
  readonly virtualModel?: VirtualModelPublished
  /** @deprecated v2 alias of {@link virtualModel}. */
  readonly group?: VirtualModelPublished
  /** The impact the write was judged on, when the read reports it. */
  readonly impact?: VirtualModelImpact
}

/** A virtual-model deletion's answer: the signed generation and the removal's impact. */
export interface VirtualModelDeleted {
  readonly accepted: true
  /** The new signed registry generation. */
  readonly generation: number
  readonly deleted: true
  /** The removed virtual-model id. */
  readonly id: string
  /** The impact of the removal. */
  readonly impact?: VirtualModelImpact
}

/**
 * A virtual-model create's answer.
 *
 * The entry is the read shape without the impact table: a virtual model that
 * did not exist a moment ago is referenced by no key.
 */
export interface VirtualModelCreated {
  readonly accepted: true
  /** The new signed registry generation. */
  readonly generation: number
  /** The published entry; a control plane mid-upgrade may name it `group`. */
  readonly virtualModel?: VirtualModelPublished
  /** @deprecated v2 alias of {@link virtualModel}. */
  readonly group?: VirtualModelPublished
  /** The new id, when the response carries it outside the entry. */
  readonly id?: string
}

/**
 * The v2 group paths, retired in v3 and answered with `410 gone`.
 *
 * Kept as data, not as callable clients: the console must never call one. A
 * test asserts the refusal is surfaced rather than mistaken for an empty list.
 */
export const RETIRED_GROUP_ENDPOINTS = {
  collection: '/admin/api/admin/registry/groups',
  item: '/admin/api/admin/registry/groups/{id}',
} as const

/**
 * The retired group path for one id, for the 410 diagnostic.
 *
 * A bare path, not an `OPERATIONS` entry: the route is retired and absent from
 * the spec. {@link request} accepts it only through its diagnostic overload.
 */
export function retiredGroupPath(id?: string): string {
  return id === undefined
    ? RETIRED_GROUP_ENDPOINTS.collection
    : withId(RETIRED_GROUP_ENDPOINTS.item, id)
}

/** List every virtual model with its blast radius. */
export async function listVirtualModels(signal?: AbortSignal): Promise<VirtualModelList> {
  const body = await request<VirtualModelListBody | readonly VirtualModelSummary[]>(OPERATIONS.listRegistryVirtualModels, {}, undefined, signalOptions(signal))
  return { virtualModels: virtualModelsOf(body) }
}

/** The control plane's detail envelope: membership is nested, impact and keys are siblings. */
interface VirtualModelDetailBody {
  readonly virtualModel?: VirtualModelDetail
  /** @deprecated v2 alias of {@link virtualModel}; accepted for one release. */
  readonly group?: VirtualModelDetail
  readonly impact?: VirtualModelImpact
  readonly keys?: readonly VirtualModelKeyDetail[]
}

/**
 * Read one virtual model and the live impact of its membership.
 *
 * The route answers `{ virtualModel, impact, keys }`; this reader flattens the
 * envelope into {@link VirtualModelDetail} so a consumer never has to know
 * which facts were nested and which were siblings. A flat body is accepted
 * unchanged for a control plane that already projects the membership at the
 * top level.
 */
export async function getVirtualModel(id: string, signal?: AbortSignal): Promise<VirtualModelDetail> {
  const body = await request<VirtualModelDetail | VirtualModelDetailBody>(OPERATIONS.getRegistryVirtualModel, { id }, undefined, signalOptions(signal))
  const envelope = body as VirtualModelDetailBody
  const virtualModel = envelope.virtualModel ?? envelope.group
  if (virtualModel === undefined) return body as VirtualModelDetail
  return {
    ...virtualModel,
    ...(envelope.impact !== undefined ? { impact: envelope.impact } : {}),
    ...(envelope.keys !== undefined ? { keys: envelope.keys } : {}),
  }
}

/** Publish a virtual-model edit as a new signed registry generation. */
export function updateVirtualModel(id: string, input: UpdateVirtualModelInput): Promise<VirtualModelUpdate> {
  return request<VirtualModelUpdate>(OPERATIONS.updateRegistryVirtualModel, { id }, input)
}

/** Create a virtual model as a new signed registry generation. */
export function createVirtualModel(input: CreateVirtualModelInput): Promise<VirtualModelCreated> {
  return request<VirtualModelCreated>(OPERATIONS.createRegistryVirtualModel, {}, input)
}

/** Delete an unreferenced virtual model as a new signed registry generation. */
export function deleteVirtualModel(id: string): Promise<VirtualModelDeleted> {
  return request<VirtualModelDeleted>(OPERATIONS.deleteRegistryVirtualModel, { id })
}

/* ── audit ───────────────────────────────────────────────────────────────── */

export interface AuditEntry {
  readonly seq: number
  readonly orgId: string
  readonly requestId: string
  readonly actor: string
  readonly action: string
  readonly target: string
  readonly scope: string
  readonly outcome: 'allow' | 'deny' | 'error'
  readonly at: string
  readonly payload: string
}

export interface AuditPage {
  readonly entries: readonly AuditEntry[]
  readonly count: number
  /** The configured audit chain id, when the control plane has one. */
  readonly chainId?: string
}

/**
 * `auditView` is a fresh token per Audit-page mount. The control plane writes
 * one `audit:read` trail row per token, so polling this query while the page is
 * open no longer creates a row per request. Callers without a token (e.g. the
 * Overview widget) are not audited as a page visit.
 */
export function queryAudit(
  options: { actor?: string; target?: string; since?: string; limit?: number; action?: string } = {},
  signal?: AbortSignal,
  auditView?: string,
): Promise<AuditPage> {
  return request<AuditPage>(OPERATIONS.queryAuditWithFilter, {}, options, {
    ...signalOptions(signal),
    ...(auditView !== undefined ? { headers: { 'x-audit-view': auditView } } : {}),
  })
}

/* ── audit verification ──────────────────────────────────────────────────── */

/** The integrity verdict: did the walk recompute every record? */
export type IntegrityVerdict = 'verified' | 'broken' | 'unknown'
/** The truncation verdict: does the tail match a published anchor? */
export type TruncationVerdict = 'none' | 'unknown' | 'detected'

export interface AuditVerification {
  readonly chainId: string
  readonly valid: boolean
  readonly integrity: IntegrityVerdict
  readonly truncation: TruncationVerdict
  readonly checked: number
  readonly head: { readonly seq: number; readonly hash: string } | null
  readonly brokenAt?: number
  readonly reason?: string
  readonly checkpoint: {
    readonly seq: number
    readonly at: string
    readonly anchor: 'checkpoint' | 'request'
    readonly signatureVerified: boolean
  } | null
  readonly checkpointAgeSec?: number
  readonly warning?: string
}

export interface VerifyAuditInput {
  readonly chainId?: string
  readonly expectedHead?: { readonly seq: number; readonly hash: string }
}

/** Verify the audit evidence. A 501 means no chain is configured. */
export function verifyAudit(input: VerifyAuditInput = {}): Promise<AuditVerification> {
  return request<AuditVerification>(OPERATIONS.verifyAuditChain, {}, input)
}

/** A bounded window over the inference chain's records. */
export interface AuditPackInput {
  readonly last?: number
  readonly days?: number
  readonly from?: number
  readonly to?: number
}

/** A signed ZIP pack, base64-encoded for the JSON transport. */
export interface AuditPackResult {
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

/** Download a bounded, signed evidence pack. A 501 means no export is configured. */
export function exportAuditPack(input: AuditPackInput = {}): Promise<AuditPackResult> {
  return request<AuditPackResult>(OPERATIONS.exportAuditPack, {}, input)
}

/* ── organization ────────────────────────────────────────────────────────── */

export interface OrgUnit {
  readonly id: string
  readonly parentId?: string
  readonly kind: string
  readonly name: string
  /** The materialized path (`acme/eng/platform`); kinds are columns, not segments. */
  readonly path: string
  /** An optional, clearable operator label; `null` when unset, at most 16 chars. */
  readonly orgCode?: string | null
}

/** An org unit as a tree node: how many direct children it has (D80). */
export interface OrgUnitNode extends OrgUnit {
  readonly childCount: number
}

/** One level of the org tree, with the number of units at that level. */
export interface OrgUnitChildren {
  readonly units: readonly OrgUnitNode[]
  readonly total: number
}

/** A page of keyword matches; the id is the name, so only name and path match. */
export interface OrgUnitSearchResult {
  readonly units: readonly OrgUnit[]
  readonly total: number
}

export interface Department {
  readonly id: string
  readonly orgId: string
  readonly name: string
}

/** The console's operation roles (D84). Kind-agnostic by construction. */
export type ConsoleRole = 'admin' | 'operator' | 'viewer'
/** A principal's lifecycle state, separate from any role assignment. */
export type PrincipalStatus = 'active' | 'revoked'

export interface Delegation {
  readonly id: string
  readonly orgId: string
  readonly principalId: string
  /** The node whose subtree the grant covers (D84). */
  readonly scopeUnitId: string
  /** What the grant allows. A delegation is a role, never a lifecycle. */
  readonly capability: ConsoleRole
  /** The owning principal's lifecycle, joined by the API. */
  readonly principalStatus?: PrincipalStatus
}

export interface CostCentre {
  readonly id: string
  readonly orgId: string
  readonly code: string
  readonly name: string
  readonly parentId?: string
  readonly children?: readonly CostCentre[]
}

export interface OrgOverview {
  readonly orgId: string
  readonly departments: readonly Department[]
  readonly costCentres: readonly CostCentre[]
  readonly delegations: readonly unknown[]
}

export function getOrg(signal?: AbortSignal): Promise<OrgOverview> {
  return request<OrgOverview>(OPERATIONS.getOrg, {}, undefined, signalOptions(signal))
}

export function listOrgUnits(signal?: AbortSignal): Promise<OrgUnit[]> {
  return request<OrgUnit[]>(OPERATIONS.listOrgUnits, {}, undefined, signalOptions(signal))
}

/**
 * One level of the org tree. Omit `parentId` for the organizational root;
 * pass `offset` to page a level that has more than `limit` children.
 */
export function listOrgUnitChildren(
  parentId?: string,
  options: { readonly limit?: number; readonly offset?: number; readonly signal?: AbortSignal } = {},
): Promise<OrgUnitChildren> {
  const params = new URLSearchParams()
  if (parentId !== undefined) params.set('parentId', parentId)
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  if (options.offset !== undefined) params.set('offset', String(options.offset))
  const query = params.toString()
  return request<OrgUnitChildren>(OPERATIONS.listOrgUnitChildren, {}, undefined, {
    ...signalOptions(options.signal),
    ...(query.length === 0 ? {} : { query }),
  })
}

/**
 * Keyword search over org unit names and paths. The UI never calls this below
 * three characters; the server rejects a shorter keyword as well.
 */
export function searchOrgUnits(
  query: string,
  options: { readonly limit?: number; readonly signal?: AbortSignal } = {},
): Promise<OrgUnitSearchResult> {
  const params = new URLSearchParams({ q: query })
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  return request<OrgUnitSearchResult>(OPERATIONS.searchOrgUnits, {}, undefined, {
    ...signalOptions(options.signal),
    query: params.toString(),
  })
}

export function listDelegations(signal?: AbortSignal): Promise<Delegation[]> {
  return request<Delegation[]>(OPERATIONS.listDelegations, {}, undefined, signalOptions(signal))
}

/** One kind in the tenant's registry (D80). */
export interface OrgUnitKind {
  readonly kind: string
  readonly rank: number
  readonly allowedParents: readonly string[]
  readonly segment: string
  readonly singletonPerParent: boolean
}

export interface CreateUnitInput {
  readonly kind: string
  readonly parentId: string
  readonly name: string
  readonly id?: string
}

/** Create a node of ANY kind through the generic route (D80). */
export function createUnit(input: CreateUnitInput): Promise<OrgUnit> {
  return request<OrgUnit>(OPERATIONS.createOrgUnit, {}, input)
}

export function renameUnit(_kind: string, id: string, name: string): Promise<unknown> {
  return request(OPERATIONS.updateOrgUnit, { id }, { name })
}

/** Set or clear a unit's optional org code. An empty string clears it (`null` on the wire). */
export function setOrgCode(id: string, orgCode: string): Promise<{ id: string; orgCode: string | null }> {
  return request(OPERATIONS.updateOrgUnit, { id }, { orgCode })
}

export function deleteUnit(_kind: string, id: string): Promise<unknown> {
  return request(OPERATIONS.deleteOrgUnit, { id })
}

export function listOrgKinds(signal?: AbortSignal): Promise<OrgUnitKind[]> {
  return request<OrgUnitKind[]>(OPERATIONS.listOrgKinds, {}, undefined, signalOptions(signal))
}

export interface CreateKindInput {
  readonly kind: string
  readonly rank: number
  readonly allowedParents: readonly string[]
  readonly segment: string
  readonly singletonPerParent: boolean
}

export function createOrgKind(input: CreateKindInput): Promise<OrgUnitKind> {
  return request<OrgUnitKind>(OPERATIONS.createOrgKind, {}, input)
}

export function updateOrgKind(kind: string, input: Partial<Omit<CreateKindInput, 'kind'>>): Promise<OrgUnitKind> {
  return request<OrgUnitKind>(OPERATIONS.updateOrgKind, { kind }, input)
}

export function deleteOrgKind(kind: string): Promise<unknown> {
  return request(OPERATIONS.deleteOrgKind, { kind })
}

export interface CreateDelegationInput {
  readonly id: string
  readonly principalId: string
  readonly scopeUnitId?: string
  readonly capability?: ConsoleRole
}

export function createDelegation(input: CreateDelegationInput): Promise<Delegation> {
  return request<Delegation>(OPERATIONS.createDelegation, {}, input)
}

/** The result of an idempotent delegation revocation. */
export interface DelegationRevoked {
  /** `false` means the grant was already absent; no sessions or policy changed. */
  readonly deleted: boolean
  readonly delegationId: string
  /** The current bundle, when policy distribution is configured. */
  readonly bundle?: {
    readonly generation: string
    readonly version: number
  }
}

/** Remove one console grant, end its principal's sessions and refresh policy. */
export function deleteDelegation(id: string): Promise<DelegationRevoked> {
  return request<DelegationRevoked>(OPERATIONS.deleteDelegation, { id })
}

/** The principal-status row returned by a user revocation. */
export interface ConsoleUserRevoked {
  readonly orgId: string
  readonly principalId: string
  readonly status: 'revoked'
  readonly revokedAt?: string
  readonly reason?: string
  readonly updatedBy: string
  readonly updatedAt: string
}

/**
 * Revoke a user/principal: set the lifecycle status and end live sessions.
 * Role assignments are deliberately untouched.
 * @param principalId - the principal to revoke.
 * @param reason - an optional operator reason.
 */
export function revokeConsoleUser(principalId: string, reason?: string): Promise<ConsoleUserRevoked> {
  return request<ConsoleUserRevoked>(OPERATIONS.revokeConsoleUser, { principalId }, {
    ...(reason === undefined ? {} : { reason }),
  })
}

/**
 * One write provisions a SCIM user, grants a console role over a subtree and
 * mints a one-time sign-in token. The token is shown once by the console; the
 * control plane keeps only the revocable session it becomes on redemption.
 */
export interface CreateConsoleUserInput {
  readonly userName: string
  readonly capability: ConsoleRole
  readonly displayName?: string
  /** Absent means the organization root (org-wide grant). */
  readonly scopeUnitId?: string
}

export interface ConsoleUserCreated {
  readonly user: { readonly id: string; readonly userName: string; readonly displayName?: string; readonly active: boolean }
  readonly delegation: Delegation
  readonly token: string
  readonly expiresAt: number
}

export function createConsoleUser(input: CreateConsoleUserInput): Promise<ConsoleUserCreated> {
  return request<ConsoleUserCreated>(OPERATIONS.createConsoleUser, {}, input)
}

/* ── budgets ─────────────────────────────────────────────────────────────── */

export type BudgetTargetKind = 'unit' | 'budget_tag' | 'key' | 'principal'
export type BudgetWindow = '5hour' | 'daily' | 'weekly' | 'monthly'

/** One RPM/TPM limit (D-BILL-7). */
export interface RateLimit {
  /** Whether the active bundle already carries this row. */
  readonly state?: ArtifactPublicationState
  readonly id: string
  readonly orgId: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly rpm?: number
  readonly tpm?: number
  readonly createdAt: string
}

export interface BudgetTag {
  /** Whether the active bundle already carries this tag. */
  readonly state?: ArtifactPublicationState
  readonly orgId: string
  readonly id: string
  readonly name: string
  readonly createdAt: string
}

export interface BudgetLimit {
  /** Whether the active bundle already carries this limit. */
  readonly state?: ArtifactPublicationState
  readonly id: string
  readonly orgId: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  readonly warnMicros?: number
  readonly hardMicros?: number
  readonly anchorAt: string
  readonly createdAt: string
}

export interface BudgetException {
  /** Whether the active bundle already carries this exception. */
  readonly state?: ArtifactPublicationState
  readonly id: string
  readonly orgId: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  readonly extraMicros: number
  readonly expiresAt: string
  readonly createdAt: string
}

export interface BudgetsResponse {
  readonly version: number
  readonly tags: readonly BudgetTag[]
  readonly limits: readonly BudgetLimit[]
  readonly rateLimits: readonly RateLimit[]
  readonly exceptions: readonly BudgetException[]
  readonly units: readonly OrgUnit[]
}

export function getBudgets(signal?: AbortSignal): Promise<BudgetsResponse> {
  return request<BudgetsResponse>(OPERATIONS.readBudgets, {}, undefined, signalOptions(signal))
}

export function createBudgetTag(name: string): Promise<BudgetTag> {
  return request<BudgetTag>(OPERATIONS.createBudgetTag, {}, { name })
}

export function deleteBudgetTag(id: string): Promise<unknown> {
  return request(OPERATIONS.deleteBudgetTag, { id })
}

export interface CreateBudgetLimitInput {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  readonly warnMicros?: number
  readonly hardMicros?: number
}

export function createBudgetLimit(input: CreateBudgetLimitInput): Promise<BudgetLimit> {
  return request<BudgetLimit>(OPERATIONS.createBudgetLimit, {}, input)
}

export function updateBudgetLimit(id: string, input: { warnMicros?: number | null; hardMicros?: number | null }): Promise<BudgetLimit> {
  return request<BudgetLimit>(OPERATIONS.updateBudgetLimit, { id }, input)
}

export function deleteBudgetLimit(id: string): Promise<unknown> {
  return request(OPERATIONS.deleteBudgetLimit, { id })
}

/** One RPM/TPM limit creation. */
export interface CreateRateLimitInput {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly rpm?: number
  readonly tpm?: number
}

export function listRateLimits(signal?: AbortSignal): Promise<readonly RateLimit[]> {
  return request<readonly RateLimit[]>(OPERATIONS.listRateLimits, {}, undefined, signalOptions(signal))
}

export function createRateLimit(input: CreateRateLimitInput): Promise<RateLimit> {
  return request<RateLimit>(OPERATIONS.createRateLimit, {}, input)
}

export function updateRateLimit(id: string, input: { rpm?: number | null; tpm?: number | null }): Promise<RateLimit> {
  return request<RateLimit>(OPERATIONS.updateRateLimit, { id }, input)
}

export function deleteRateLimit(id: string): Promise<unknown> {
  return request(OPERATIONS.deleteRateLimit, { id })
}

export interface CreateBudgetExceptionInput {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  readonly extraMicros: number
  readonly expiresAt: string
}

/** One target's consumption in the window the data plane enforces. */
export interface BudgetConsumptionEntry {
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly window: BudgetWindow
  /** The window start, in the data plane's own key shape. */
  readonly windowStart: string
  readonly spentMicros: number
  readonly requests: number
}

export interface BudgetConsumption {
  readonly computedAt: string
  readonly timezone: string
  /**
   * `live` reads the data plane's reservation counters (pushed with its
   * catalog); `shipped` is the control plane's ledger roll-up. Absent on an
   * older control plane, which the console renders as the shipped view.
   */
  readonly source?: 'live' | 'shipped'
  readonly entries: readonly BudgetConsumptionEntry[]
}

/** Sum the shipped usage each limit would have seen (read-only roll-up). */
export function getBudgetConsumption(signal?: AbortSignal): Promise<BudgetConsumption> {
  return request<BudgetConsumption>(OPERATIONS.readBudgetConsumption, {}, undefined, signalOptions(signal))
}

export function createBudgetException(input: CreateBudgetExceptionInput): Promise<BudgetException> {
  return request<BudgetException>(OPERATIONS.createBudgetException, {}, input)
}

export function deleteBudgetException(id: string): Promise<unknown> {
  return request(OPERATIONS.deleteBudgetException, { id })
}

/* ── actual spend ────────────────────────────────────────────────────────── */

/** One row of an actual-spend dimension. `id` is a key, never the display value. */
export interface SpendBreakdownRow {
  readonly id: string
  readonly name: string
  /** A name-only, root-inclusive org path; absent for non-unit rows. */
  readonly path?: string
  readonly requests: number
  readonly costMicros: number
  readonly inputTokens: number
  readonly outputTokens: number
}

/** Actual spending over one fixed window, by four independent dimensions. */
export interface SpendBreakdown {
  readonly window: TelemetryPeriod
  readonly computedAt: string
  readonly orgUnits: readonly SpendBreakdownRow[]
  readonly budgetTags: readonly SpendBreakdownRow[]
  readonly apiKeys: readonly SpendBreakdownRow[]
  readonly models: readonly SpendBreakdownRow[]
}

/**
 * Read the actual spending roll-up.
 *
 * The four arrays overlap: a request with N budget tags contributes in full to
 * each tag row, and the same request is counted in every dimension it carries.
 * They are dimension views, not a partition, and must never be summed.
 */
export function spendBreakdown(window: TelemetryPeriod): Promise<SpendBreakdown> {
  return request<SpendBreakdown>(OPERATIONS.spendBreakdown, {}, undefined, { query: `window=${encodeURIComponent(window)}` })
}

/* ── chargeback ──────────────────────────────────────────────────────────── */

export type AllocationPolicy = 'direct' | 'budget-tag' | 'weighted-token-share' | 'equal-split' | 'headcount-share'

export interface StatementSummary {
  readonly id: string
  readonly period: string
  readonly policy: string
  readonly policyVersion: string
  readonly closedAt: string
}

export interface StatementTokens {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number
}

export interface StatementLine {
  readonly path?: string
  /** @deprecated Use {@link budgetTagIds} (0-N, D88). */
  readonly budgetTagId?: string
  /** @deprecated Use {@link budgetTagNames} (0-N, D88). */
  readonly budgetTagName?: string
  /** The 0-N flat tags this line carries; a legacy row has only the singular pair. */
  readonly budgetTagIds?: readonly string[]
  /** The display names of {@link budgetTagIds}, index-aligned. */
  readonly budgetTagNames?: readonly string[]
  /** The label the close decided; absent on a statement written before it. */
  readonly displayName?: string
  readonly costMicros: number
  readonly tokens: StatementTokens
  readonly requests: number
  readonly unpricedRequests: number
}

export interface Statement {
  readonly id?: string
  readonly period: string
  readonly timezone: string
  readonly policy: AllocationPolicy
  readonly policyVersion: string
  readonly closedAt: string
  /** The display unit stamped at close; older statements are always USD. */
  readonly currency: 'USD' | 'CNY'
  readonly lines: readonly StatementLine[]
  readonly totals: {
    readonly costMicros: number
    readonly tokens: StatementTokens
    readonly requests: number
    readonly unpricedRequests: number
  }
}

export function listStatements(signal?: AbortSignal): Promise<StatementSummary[]> {
  return request<StatementSummary[]>(OPERATIONS.listChargebackStatements, {}, undefined, signalOptions(signal))
}

export function getStatement(id: string, signal?: AbortSignal): Promise<Statement> {
  return request<Statement>(OPERATIONS.readChargebackStatement, { id }, undefined, signalOptions(signal))
}

export interface ClosePeriodInput {
  readonly period: string
  /**
   * The organization's IANA zone.
   *
   * Deliberately optional and normally omitted: the control plane defaults to
   * the organization's setting and then the host's zone, and a form that names
   * a zone could close a different month than the budget windows and the
   * invoice reconciliation use.
   */
  readonly timezone?: string
  readonly policy?: AllocationPolicy
  readonly policyVersion?: string
}

export function closePeriod(input: ClosePeriodInput): Promise<Statement> {
  return request<Statement>(OPERATIONS.closeChargebackPeriod, {}, input)
}

export interface StatementExport {
  readonly format: string
  readonly filename: string
  readonly base64: string
}

export function getStatementFocus(id: string): Promise<{ csv: string }> {
  return request<{ csv: string }>(OPERATIONS.readChargebackFocus, { id })
}

export function getStatementXlsx(id: string): Promise<StatementExport> {
  return request<StatementExport>(OPERATIONS.readChargebackXlsx, { id })
}

export function getStatementPdf(id: string): Promise<StatementExport> {
  return request<StatementExport>(OPERATIONS.readChargebackPdf, { id })
}

/* ── gateway config bundles ─────────────────────────────────── */

/** The five sections of one signed envelope, in wire order. */
export type BundleSectionKey =
  | 'deploymentConfig'
  | 'accessPolicy'
  | 'budget'
  | 'modelRegistry'
  | 'priceCatalog'

export type BundleSectionStatus = 'present' | 'absent' | 'unchanged'
export type BundleApplyClass = 'live' | 'restart' | 'refresh'

/** One section of the current signed bundle. Absent sections carry a reason. */
export interface BundleSectionSummary {
  readonly status: BundleSectionStatus
  readonly digest: string
  readonly applyClass: BundleApplyClass
  readonly reason?: string
  readonly legacyVersion?: number
}

/** The signed envelope the control plane publishes to data planes. */
export interface GatewayBundleEnvelope {
  readonly formatVersion: number
  readonly version: number
  readonly generation: string
  readonly compiledAt: string
  readonly sections: Partial<Record<BundleSectionKey, BundleSectionSummary>>
  readonly kid: string
  readonly signature: string
  readonly artifactDependencies?: readonly { readonly kind: string; readonly id: string; readonly digest: string }[]
}

/** One row of the append-only version history. */
export interface GatewayBundleVersionRow {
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

/** One diagnostic from the shared bundle validator. */
export interface GatewayBundleIssue {
  readonly code: string
  readonly message: string
  readonly section?: BundleSectionKey | string
}

export interface GatewayBundleValidation {
  readonly ok: boolean
  readonly issues?: readonly GatewayBundleIssue[]
}

export interface GatewayBundleApproval {
  readonly version: number
  readonly principalId: string
  readonly role?: string
  readonly reason?: string
  readonly at: string
}

/** One data plane's last ACK of the bundle. */
export interface GatewayBundleInstance {
  readonly instanceId: string
  readonly appliedVersion?: number
  readonly pendingSections?: readonly string[]
  readonly lastError?: string
  readonly restartedAt?: string
  readonly reportedAt?: string
}

/** The version summary returned by draft, activate and rollback. */
export interface GatewayBundleVersionResult {
  readonly version: number
  readonly state: string
  readonly generation?: string
  readonly reason?: string
  readonly authoredBy?: string
  readonly activatedAt?: string
}

/** The server's activation/rollback answer: the version that became active. */
export interface GatewayBundleActivationResult {
  readonly ok: boolean
  readonly activeVersion: number
  readonly generation?: string
  readonly derivedFrom?: number
  readonly kid?: string
}

/** The data-plane view echoed in `/admin/api/status`. Every field is optional: an older control plane omits it. */
export interface GatewayBundleStatusReport {
  readonly appliedVersion?: number
  readonly generation?: string
  readonly pendingSections?: readonly string[]
  readonly degradations?: readonly string[]
  readonly lastRejection?: { readonly code: string; readonly reason?: string }
  readonly lastVerifiedAt?: string
  readonly deployEnv?: string
  /** Per-section apply errors from the data plane; named keys are bundle sections, unknown keys are shown too. */
  readonly sectionErrors?: Partial<Record<string, string>>
}

/** Only the part of the status snapshot the bundle screen reads. */
export interface AdminStatusSnapshot {
  readonly controlPlane?: {
    readonly gatewayConfigBundle?: GatewayBundleStatusReport
  }
}

/** Where the effective strict-version mode came from. */
export type BundlePublishModeSource = 'override' | 'bootstrap' | 'default' | 'prod-locked'

/** The console-facing strict-version mode state. */
export interface BundlePublishMode {
  readonly strictVersionMode: boolean
  readonly source: BundlePublishModeSource
  readonly locked: boolean
  readonly deployEnv: 'dev' | 'test' | 'prod'
  readonly updatedAt?: string
  readonly updatedBy?: string
  readonly lastAutoPublishRefusal?: {
    readonly at: string
    readonly code: string
    readonly reason: string
  }
}

/** Read the effective mode and its source. */
export function getBundlePublishMode(signal?: AbortSignal): Promise<BundlePublishMode> {
  return request<BundlePublishMode>(OPERATIONS.getBundlePublishMode, {}, undefined, signalOptions(signal))
}

/** Persist the mode override; prod answers 403 because it is locked on. */
export function setBundlePublishMode(strictVersionMode: boolean): Promise<BundlePublishMode> {
  return request<BundlePublishMode>(OPERATIONS.setBundlePublishMode, {}, { strictVersionMode })
}

/** Compile, validate and activate one bundle in a single request. */
export function publishGatewayBundle(input: {
  readonly document?: unknown
  readonly reason?: string
} = {}): Promise<{ readonly ok: true; readonly activeVersion: number; readonly generation: string }> {
  return request<{ readonly ok: true; readonly activeVersion: number; readonly generation: string }>(
    OPERATIONS.publishGatewayBundle,
    {},
    input,
  )
}

/** Read the current signed envelope; a deployment with none answers 501. */
export function getGatewayBundle(signal?: AbortSignal): Promise<GatewayBundleEnvelope> {
  return request<GatewayBundleEnvelope>(OPERATIONS.getGatewayBundle, {}, undefined, signalOptions(signal))
}

/**
 * Shared staging wording for the section editors that now produce drafts
 * A configured GatewayConfigBundle channel turns a write into a draft
 * for the Gateway bundle config screen; a legacy control plane still applies
 * it directly. Keeping the words in one place stops Pricing, Routing, Budgets
 * and Content safety drifting on where a draft is activated.
 */

/** The screen an operator activates a staged draft from. */
export const BUNDLE_ACTIVATION_TARGET = 'console.common.gatewayBundleConfig'

/** The registry-publish callout title when the publish landed as a draft. */
export function registryDraftMessage(version: number | undefined): string {
  const target = translate(BUNDLE_ACTIVATION_TARGET)
  return version === undefined
    ? translate('console.lib.api.stagedAsABundleDraftActivateItInTarget', { target })
    : translate('console.lib.api.stagedAsBundleDraftVVActivateItInTarget', { v: version, target })
}

/** The short registry toast for a staged publish; never claims the change is live. */
export function registryDraftToast(version: number | undefined): string {
  return version === undefined
    ? translate('console.lib.api.registryStagedAsABundleDraft')
    : translate('console.lib.api.registryStagedAsBundleDraftVV', { v: version })
}

/**
 * A budget/guardrail write's success line. `bundleConfigured` is the screen's
 * one-time `GET /admin/api/admin/bundle` probe: `false` always keeps the legacy
 * wording, `true` says what was staged and where to activate it.
 */
export function stagedWriteMessage(
  subject: string,
  legacyMessage: string,
  bundleConfigured: boolean,
  strictVersionMode?: boolean,
): string {
  if (!bundleConfigured) return legacyMessage
  if (strictVersionMode === false) return translate('console.lib.api.subjectPublishedToTheActiveBundle', { subject })
  return translate('console.lib.api.subjectStagedAsABundleDraftActivateItInTarget', {
    subject, target: translate(BUNDLE_ACTIVATION_TARGET),
  })
}

/** Read the append-only version history, oldest first. */
export function listGatewayBundleVersions(signal?: AbortSignal): Promise<readonly GatewayBundleVersionRow[]> {
  return request<readonly GatewayBundleVersionRow[]>(OPERATIONS.listGatewayBundleVersions, {}, undefined, signalOptions(signal))
}

/** Read one version document; the server redacts secret-looking values. */
export function getGatewayBundleVersion(version: number, signal?: AbortSignal): Promise<unknown> {
  return request<unknown>(OPERATIONS.getGatewayBundleVersion, { v: version }, undefined, signalOptions(signal))
}

/** Read the approvals recorded against a version. */
export function listGatewayBundleApprovals(version: number, signal?: AbortSignal): Promise<readonly GatewayBundleApproval[]> {
  return request<readonly GatewayBundleApproval[]>(OPERATIONS.listGatewayBundleApprovals, { v: version }, undefined, signalOptions(signal))
}

/** Read the last ACK from every data plane. */
export function listGatewayBundleInstances(signal?: AbortSignal): Promise<readonly GatewayBundleInstance[]> {
  return request<readonly GatewayBundleInstance[]>(OPERATIONS.listGatewayBundleInstances, {}, undefined, signalOptions(signal))
}

/** Read the data-plane bundle report carried in the console status snapshot. */
export function getAdminStatus(signal?: AbortSignal): Promise<AdminStatusSnapshot> {
  return request<AdminStatusSnapshot>(OPERATIONS.adminStatus, {}, undefined, signalOptions(signal))
}

/** Compile and sign a draft from a managed document or by cloning a version. */
export function createGatewayBundleDraft(input: {
  readonly document?: unknown
  readonly from?: number
}): Promise<GatewayBundleVersionResult> {
  return request<GatewayBundleVersionResult>(OPERATIONS.createGatewayBundleDraft, {}, input)
}

/** Run the shared validator and persist its diagnostics on the version row. */
export function validateGatewayBundleVersion(version: number): Promise<GatewayBundleValidation> {
  return request<GatewayBundleValidation>(OPERATIONS.validateGatewayBundleVersion, { v: version })
}

/** Record an approval; the server names the actor from the session. */
export function approveGatewayBundleVersion(version: number, input: {
  readonly role?: string
  readonly reason?: string
} = {}): Promise<GatewayBundleApproval> {
  return request<GatewayBundleApproval>(OPERATIONS.approveGatewayBundleVersion, { v: version }, input)
}

/**
 * The activation/rollback body: the console mirror of OpenAPI's
 * `BundleActivationInput`.
 *
 * The actor is never sent — the control plane names it from the session — and
 * the console records a second approver as its own call, so `approver` (which
 * the wire schema accepts for the CLI) is not part of this projection.
 */
export interface GatewayBundleActivationRequest {
  readonly reason: string
  readonly expectedActive?: number
}

/** Activate a validated version under a compare-and-swap guard. */
export function activateGatewayBundleVersion(
  version: number,
  input: GatewayBundleActivationRequest,
): Promise<GatewayBundleActivationResult> {
  return request<GatewayBundleActivationResult>(OPERATIONS.activateGatewayBundleVersion, { v: version }, input)
}

/** Restore an earlier version under the same compare-and-swap guard. */
export function rollbackGatewayBundleVersion(
  version: number,
  input: GatewayBundleActivationRequest,
): Promise<GatewayBundleActivationResult> {
  return request<GatewayBundleActivationResult>(OPERATIONS.rollbackGatewayBundleVersion, { v: version }, input)
}
