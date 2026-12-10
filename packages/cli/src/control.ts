// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs control serve` — the runnable control plane (decision D16).
 *
 * The control plane runs on its **own** listener, a separate failure domain
 * from the data plane. The CLI wires the same pieces the integration test
 * exercises: the SQLite store, the admin audit, the policy evaluator, the
 * admin SSO client, and the control plane's HTTP server.
 *
 * A bootstrap admin token is generated and printed once when the config does
 * not name one, so a fresh checkout has a way in before an IdP is
 * configured. The one distributed signature is the Ed25519
 * `GatewayConfigBundle` envelope; policy and registry generations travel
 * unsigned inside it.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GatewayError, scopePath } from '@aifudogs/gateway-core'
import { Context } from '@aifudogs/gateway-plugin'
import { DEFAULT_ROLES, PolicyEvaluator, compilePolicyBundle, isOperation, parseScopePath } from '@aifudogs/gateway-policy'
import type { GrantSpec, PolicyDocument } from '@aifudogs/gateway-policy'
import type { IncomingHttpHeaders } from 'node:http'
import {
  AdminOidcClient,
  ApiBundleError,
  ControlPlaneApi,
  ControlPlaneStore,
  InvoiceReconciler,
  SqliteSessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  UserCredentialService,
  defineControlPlaneServer,
  ControlKeyService,
  FileAuditChainSource,
  LiveAdminPolicy,
  PolicyDistributor,
  PricingCatalogService,
  rewritePlaceholders,
  scimChainResolver,
} from '@aifudogs/gateway-control'
import { bundleContentUnchanged, compileGatewayConfigBundle } from '@aifudogs/gateway-control'
import { CheckpointKeyring, parseCheckpoint } from '@aifudogs/gateway-audit'
import { GATEWAY_BUNDLE_SECTION_KEYS, canonicalJson } from '@aifudogs/gateway-audit'
import type { GatewayBundleSigner } from '@aifudogs/gateway-audit'
import type { AnchorStore, AuditCheckpoint, ChainHead, HighWaterMark, HighWaterMarkOutcome } from '@aifudogs/gateway-audit'
import { buildRegistryDocument, checkRegistryDocument } from '@aifudogs/gateway-registry'
import { probeUpstream } from '@aifudogs/gateway-http'
import type { BudgetSnapshot } from '@aifudogs/gateway-budget'
import type {
  ModelProvider,
  RegistryBundleDocument,
  RegistryBundleSource,
  VirtualModel,
} from '@aifudogs/gateway-registry'
import type { AdminAuditReadScope, ControlPlaneApiOptions, EffectivePricingSettings, EgressChainSource, GuardrailCustomRule, GuardrailPolicy, PriceSourceDocumentReader, RegistryDraftPort, RegistryDraftSnapshot, RegistryPublicationSource, RegistryPublishedSnapshot, SqlDatabase } from '@aifudogs/gateway-control'
import { skuId } from '@aifudogs/gateway-accounting'
import type { Subject } from '@aifudogs/gateway-policy'
import type { ClaimMapping } from '@aifudogs/gateway-identity'
import type { FederatedClaims } from '@aifudogs/gateway-identity'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { t } from '@aifudogs/gateway-i18n'
import { StartupError } from './diagnostics.ts'
import { diagnostic as standaloneDiagnostic } from './logging-diagnostics.ts'
import type { DiagnosticEmitter } from './logging-diagnostics.ts'
import { createDiagnostics } from './logging-diagnostics.ts'
import { createRuntimeLogger } from './logging-runtime.ts'
import { createArtifactStateProvider } from './artifact-state.ts'
import { resolveStrictVersionMode } from './strict-version-mode.ts'
import type { StrictVersionModeState } from './strict-version-mode.ts'
import { GatewayBundleService } from './gateway-bundle-service.ts'
import { managedDocumentOf, resolveBundleSigner } from './config-bundle-dev.ts'
import { auditExportOf } from './audit-export-web.ts'
import { discoverProviderModels } from './commands/registry-discover.ts'
import { auditConfig, checkpointConfig, consoleGatesOf, consoleTelemetryOf, controlSectionOf, isLoopbackHost, redactConfig, resolveLocale, resolvePaths, validateDeployEnvListener } from './config.ts'
import type { CliConfig } from './config.ts'
import type { Command } from './args.ts'
import { loadRegistry } from './registry-config.ts'

/** The discovery port, derived from the option so the two cannot drift. */
type ProviderModelsPort = NonNullable<ControlPlaneApiOptions['providerModels']>

/** The health-probe port, derived from the option so the two cannot drift. */
type ProviderHealthPort = NonNullable<ControlPlaneApiOptions['providerHealth']>

/**
 * The CLI-owned provider-discovery adapter for the control plane.
 *
 * Control cannot depend on `@aifudogs/gateway-provider`, so the composition
 * root owns the one call that resolves a credential *reference* and lists a
 * provider's models. The report is ids-only: no capability is inferred and no
 * credential value is returned to the browser.
 * @param deps - optional transport and environment, for focused tests.
 * @returns the callback the control plane invokes on a discovery request.
 */
export function providerModelsPort(deps: {
  readonly fetch?: typeof fetch
  readonly env?: NodeJS.ProcessEnv
} = {}): ProviderModelsPort {
  return async (input) => {
    const report = await discoverProviderModels({
      provider: { id: input.id, protocol: 'openai', baseUrl: input.baseUrl },
      ...(input.credentialRef === undefined ? {} : { credentialRef: input.credentialRef }),
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.env === undefined ? {} : { env: deps.env }),
    })
    return {
      provider: report.provider,
      baseUrl: report.baseUrl,
      models: report.models,
      capabilitiesInferred: false as const,
      warning: report.warning,
    }
  }
}

/**
 * The CLI-owned provider-health adapter for the control plane.
 *
 * Control cannot depend on the probe library or hold the data plane's registry,
 * so the composition root owns both: it resolves the request's provider id
 * against the loaded registry and dials the configured health path with a
 * **fresh** probe (no readiness TTL cache, so "poll now" really polls). Only an
 * id crosses the wire from the browser — never a URL, a header or a credential —
 * which keeps the SSRF-prone dial on this side of the boundary. An unknown
 * provider, or one with no base URL or probe block, yields `undefined` so the
 * route answers 501 instead of inventing a state.
 *
 * A published registry generation may have replaced the live provider list.
 * Its provider allowlist deliberately carries no `probe` block: probe config
 * stays in `registry.yaml`, which is what the data plane actually dials. So
 * the endpoint facts come from the live provider and the probe config from the
 * configured one — otherwise the first publish would silently break every
 * poll (the partial-record trap).
 * @param deps - the live and configured providers and optional transport.
 * @returns the callback the control plane invokes on a probe request.
 */
export function providerHealthPort(deps: {
  readonly providers: () => readonly ModelProvider[]
  readonly configuredProviders?: () => readonly ModelProvider[]
  readonly fetch?: typeof fetch
}): ProviderHealthPort {
  return async (input) => {
    const live = deps.providers().find(entry => entry.id === input.provider)
    const configured = deps.configuredProviders?.().find(entry => entry.id === input.provider)
    const provider = live ?? configured
    const probe = configured?.probe ?? provider?.probe
    if (provider === undefined
      || provider.baseUrl === undefined || provider.baseUrl.trim().length === 0
      || probe === undefined) {
      return undefined
    }
    const result = await probeUpstream({
      id: provider.id,
      baseUrl: provider.baseUrl,
      ...(probe.enabled === undefined ? {} : { enabled: probe.enabled }),
      ...(probe.healthPath === undefined ? {} : { healthPath: probe.healthPath }),
      ...(probe.required === undefined ? {} : { required: probe.required }),
      ...(probe.timeoutMs === undefined ? {} : { timeoutMs: probe.timeoutMs }),
      ...(configured?.headers === undefined ? {} : { headers: configured.headers }),
      ...(provider.headers === undefined ? {} : { headers: provider.headers }),
    }, deps.fetch === undefined ? {} : { fetch: deps.fetch })
    return {
      provider: result.id,
      state: result.state,
      detail: result.detail,
      ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
      checkedAt: result.checkedAt,
      required: result.required,
    }
  }
}

/** How often the control plane applies the bundle retention cap outside a publish. */
const BUNDLE_RETENTION_MAINTENANCE_MS = 60_000

/** The control plane's section of the config. */
export interface ControlPlaneConfig {
  /** The listen host; defaults to `127.0.0.1`. */
  readonly host?: string
  /** The listen port; defaults to {@link DEFAULT_CONTROL_PORT}. */
  readonly port?: number
  /** Wire compression for the control-plane listener; defaults to `none`. */
  readonly compression?: 'none' | 'gzip'
  /** The SQLite database path; defaults to `<dataDir>/control.sqlite`. */
  readonly database?: string
  /** The bootstrap admin's principal id. */
  readonly admin?: string
  /**
   * The built console directory to serve at `/console`.
   *
   * Defaults to `AIFUDOGS_CONSOLE_DIR`, then to `console-app/dist` produced by
   * `pnpm run build:console`, then to `console/` beside the bundled CLI in the
   * npm package. When no build is present `/console` answers
   * `503 console_not_built` naming the command.
   */
  readonly console?: string
  /** The static admin token; defaults to a generated one, printed once. */
  readonly adminToken?: string
  /**
   * A console sign-in credential, separate from the API admin token.
   *
   * `principal` is the account the credential signs in as; `credential` is the
   * secret, either inline or a `${ENV_NAME}` reference resolved at startup.
   * On a loopback listener the pair is also a bearer token for the control
   * plane API and bundle stream, so a local data plane can reuse it instead of
   * declaring a second `gatewayBundle.token`.
   */
  readonly login?: {
    readonly principal?: string
    readonly credential?: string
  }
  /**
   * The SCIM provisioning bearer token; defaults to `AIFUDOGS_SCIM_TOKEN`.
   *
   * Separate from `adminToken` on purpose: a directory connector provisions
   * users and groups, and must not be able to administer the plane. Absent
   * means `/scim/*` answers 404 rather than accepting a guessed token.
   */
  readonly scimToken?: string
  /**
   * The audit evidence the verify route reads (D56, D58).
   *
   * `ledger` names the read-only ledger purpose; in the standalone profile it
   * resolves to an NDJSON file. `anchors` is the control plane's append-only
   * checkpoint log. Unset means the route answers 501 `not_configured` and the
   * console renders that state instead of a green badge.
   */
  readonly audit?: {
    /** The chains this control plane can verify. */
    readonly chains: readonly {
      /** The chain id the route names. */
      readonly id: string
      /** The producer identity a trusted checkpoint must name (D4). */
      readonly ledgerId?: string
      /** The ledger file (the standalone projection of the `ledger` purpose). */
      readonly ledger: string
      /** The anchor log the control plane publishes checkpoints to. */
      readonly anchors: string
    }[]
    /** The chain a request names when it names none. */
    readonly defaultChainId?: string
    /** Trusted checkpoint public keys, by `kid` (SPKI PEM). */
    readonly keyring?: Readonly<Record<string, string>>
    /**
     * Read checkpoints and the verifier's high-water mark from this control
     * plane's database rather than the ledger-adjacent files. Set by the
     * embedded derivation when the data plane has a witness; a standalone
     * control plane opts in explicitly. Absent keeps the file profile — that
     * local-only anchor is still reported, but can never yield `valid: true`
     * (D7).
     */
    readonly witness?: boolean
  }
  /**
   * Which successful admin reads go into the admin audit trail (write-focused
   * default). Denials and errors are always recorded. An unknown value is a
   * startup error rather than a silent fallback.
   */
  readonly adminAuditReads?: AdminAuditReadScope
  /**
   * The admin SSO client (D50–D54).
   *
   * The claim names are configuration, not code: Keycloak and Entra disagree
   * about which claim carries the organization, and a provider-specific
   * branch in the client is the signal this surface is wrong.
   */
  readonly oidc?: {
    readonly issuerUrl: string
    readonly clientId: string
    readonly clientSecret?: string
    readonly redirectUri: string
    readonly allowHttp?: boolean
    /** The scopes requested; defaults to `openid profile email`. */
    readonly scope?: string
    /**
     * How the IdP's claims map onto the principal chain.
     *
     * Defaults to `{ principalId: 'sub', orgId: 'org' }`; a deployment that
     * does not control its IdP's claim names maps them here instead of
     * patching the client.
     */
    readonly mapping?: Partial<ClaimMapping>
  }
  /**
   * Bootstrap facts for the one signed `GatewayConfigBundle`: key path, key id
   * and confirmation strength. Never part of a bundle document.
   */
  readonly config?: {
    readonly signingKey?: string
    readonly kid?: string
    readonly approvals?: 'single' | 'two'
  }
}

/** The default control-plane port. */
export const DEFAULT_CONTROL_PORT = 9080

/**
 * The verifier an unsigned policy bundle is checked with.
 *
 * Bundle mode authenticates the enclosing `GatewayConfigBundle` envelope, so
 * the inner policy bundle carries `signature: ''`. `LiveAdminPolicy.swap` is
 * owned by the distribution module and still takes a verifier; the composition
 * root passes this explicit no-op rather than a config secret.
 */
const UNSIGNED_POLICY_BUNDLE = { sign: (_canonical: string): string => '' }

/** The connection facts every control-plane consumer dials, resolved once. */
export interface ControlConnection {
  /** The control-plane base URL (`http://host:port`). */
  readonly url: string
  /** The listen host. */
  readonly host: string
  /** The listen port. */
  readonly port: number
  /** The organization. */
  readonly org: string
  /** The admin principal a fresh control plane bootstraps with. */
  readonly admin: string
  /** The configured admin token, when one is set. */
  readonly adminToken: string | undefined
  /** The absolute SQLite database path. */
  readonly database: string
}

/** Command-line overrides for {@link controlConnectionOf}. */
export interface ControlConnectionOverrides {
  readonly host?: string | undefined
  readonly port?: number | undefined
  readonly org?: string | undefined
  readonly admin?: string | undefined
  readonly url?: string | undefined
  readonly adminToken?: string | undefined
}

/**
 * The organization a control-plane consumer administers.
 *
 * `accessPolicy.org` is the single authority. The
 * removed `controlPlane.org` key is never read; `default` covers a hand-built
 * config that names none, exactly as before.
 * @param config - the loaded config.
 * @returns the configured org, or `undefined` when the file names none.
 */
export function configuredOrgOf(config: CliConfig): string | undefined {
  const org = config.accessPolicy?.org
  return typeof org === 'string' && org.length > 0 ? org : undefined
}

/**
 * Pick the first candidate that actually holds a built SPA.
 *
 * An explicit configuration or environment value keeps its place even when
 * the build is absent, so the 503 still names the missing build instead of
 * silently switching to a different one.
 */
export function firstBuiltConsole(candidates: readonly string[]): string | undefined {
  return candidates.find(candidate => existsSync(join(resolve(candidate), 'index.html')))
}

/**
 * Resolve every control-plane connection fact from one guard and one default
 * table, so `org`, `keys`, `control`, `reconcile` and `serve` cannot disagree.
 */
export function controlConnectionOf(
  config: CliConfig,
  overrides: ControlConnectionOverrides = {},
): ControlConnection {
  const control = controlSectionOf<ControlPlaneConfig>(config)
  const host = overrides.host ?? control.host ?? '127.0.0.1'
  const port = overrides.port ?? control.port ?? DEFAULT_CONTROL_PORT
  const org = overrides.org ?? configuredOrgOf(config) ?? 'default'
  // The administrator a fresh control plane has before any IdP or authored
  // delegation: the static/boot token authenticates as this principal, and the
  // first policy bundle grants it. `admin` is the console's default sign-in
  // name; a deployment that wants another one sets `controlPlane.admin`.
  const admin = overrides.admin ?? control.admin ?? 'admin'
  const adminToken = overrides.adminToken ?? control.adminToken ?? process.env.AIFUDOGS_CONTROL_ADMIN_KEY
  return {
    host,
    port,
    org,
    admin,
    adminToken,
    url: overrides.url ?? `http://${host}:${port}`,
    database: resolve(resolvePaths(config).controlDb),
  }
}

/** A console sign-in pair, with any `${ENV_NAME}` reference already resolved. */
export interface ConsoleLogin {
  readonly principal: string
  readonly credential: string
}

/** A credential that is exactly one environment-variable reference. */
const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/

/**
 * Resolve `controlPlane.login` for the loopback console exchange.
 *
 * A credential written as `${NAME}` is read from the environment at startup;
 * anything else is the literal credential. A missing variable is a startup
 * failure, never a silently disabled login.
 */
export function resolveConsoleLogin(
  login: ControlPlaneConfig['login'],
  configPath: string,
): ConsoleLogin | undefined {
  if (login === undefined) return undefined
  const principal = typeof login.principal === 'string' ? login.principal.trim() : ''
  const source = typeof login.credential === 'string' ? login.credential : ''
  if (principal.length === 0 || source.trim().length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: 'controlPlane.login needs both a principal and a credential',
      path: configPath,
      expected: 'controlPlane.login.principal and controlPlane.login.credential',
      received: 'an incomplete controlPlane.login section',
      resolvedConfig: configPath,
      next: 'set both keys, or remove controlPlane.login',
    })
  }
  const reference = ENV_REFERENCE.exec(source.trim())
  const credential = reference === null ? source : process.env[reference[1] as string]
  if (credential === undefined || credential.length === 0) {
    const name = reference?.[1] ?? 'the credential source'
    throw new StartupError({
      stage: 'config',
      cause: `controlPlane.login.credential references ${name}, which is not set`,
      path: configPath,
      expected: `the ${name} environment variable`,
      received: 'unset',
      resolvedConfig: configPath,
      next: `export ${name}=… before starting the control plane`,
    })
  }
  return { principal, credential }
}

/** A running control plane. */
export interface RunningControlPlane {
  /** The base URL. */
  readonly base: string
  /** The effective bootstrap admin token (configured, or generated once). */
  readonly adminToken: string
  /**
   * Resolve the effective pricing settings for one organization.
   *
   * The data plane's budget pre-flight must price candidates in the same
   * reporting currency the console shows, including a stored override. The
   * control plane owns that value, so the embedded composition reads it here
   * rather than reconstructing a second, possibly stale, seed.
   */
  readonly pricingSettings: (orgId: string) => Promise<EffectivePricingSettings>
  /** The SQLite path the store opened. */
  readonly databasePath: string
  /** The organization this control plane serves. */
  readonly orgId: string
  /** The console URL, whether or not the build is present. */
  readonly consoleUrl: string
  /** Whether a built SPA was found and is being served. */
  readonly consoleBuilt: boolean
  /** The bootstrap admin token, when one was generated. */
  readonly generatedAdminToken?: string
  /** The active `GatewayConfigBundle` version, when bundle publishing is configured. */
  readonly configBundleVersion?: number
  /** The public half of the config-bundle signer, for the embedded data plane. */
  readonly configBundlePublicKey?: string
  /** The config-bundle signing key id. */
  readonly configBundleKid?: string
  /** Release every fiber and close the store. */
  dispose(): Promise<void>
}

/** The options {@link startControlPlane} accepts. */
export interface StartControlPlaneOptions {
  /** The config. */
  readonly config: CliConfig
  /** The config path, for diagnostics. */
  readonly configPath: string
  /**
   * The registry path to read instead of `registry.yaml` beside the config.
   *
   * The control plane reads it to seed the signed registry generation and to
   * validate key entitlements, so it must be the same file the data plane
   * serves.
   */
  readonly registryPath?: string
  /** Override the host. */
  readonly host?: string
  /** Override the port. */
  readonly port?: number
  /** Override the organization. */
  readonly org?: string
  /** Override the bootstrap admin. */
  readonly admin?: string
  /** Whether to open the console after a successful start (`admin`). */
  readonly open?: boolean
  /**
   * Explicitly discard gateway bundle versions outside `keepVersions` before
   * startup publishes, including validated ones that would otherwise refuse
   * the publish with `retention_conflict`. The removal is attributed in the
   * admin audit; the active version and its predecessor are never touched.
   */
  readonly forcePruneBundles?: boolean
  /**
   * The egress-result source.
   *
   * The embedded composition starts this control plane before the data plane
   * opens its audit chain, so the accessor is lazy and resolved per request.
   * A standalone control plane leaves it out; the route then reads the chain
   * named by `controlPlane.audit.chains`, and with neither it answers
   * `501 not_configured`.
   */
  readonly egress?: () => EgressChainSource | undefined
  /**
   * Runtime seam for authored guardrail rules. The composition root owns the
   * detector pack and merges new rules without a restart; absent means a rule
   * write is staged in the policy document only and the response says so.
   */
  readonly onGuardrailRules?: (rules: readonly GuardrailCustomRule[], policy: GuardrailPolicy) => void | Promise<void>
  /**
   * The one server-side read of the selected price source's parsed document.
   *
   * The composition root owns the acquired bytes; the admin routes never
   * fetch from a browser. Absent means no document is available, so a sync
   * refuses with an honest message instead of inventing prices.
   */
  readonly priceSourceDocument?: PriceSourceDocumentReader
  /**
   * Diagnostic channel. The embedded control plane shares the data plane's
   * facade; a standalone `control serve` builds its own from the same policy.
   */
  readonly diagnostic?: DiagnosticEmitter
}

/** Resolve and validate the admin read-audit scope. */
function adminAuditReadsOf(config: ControlPlaneConfig): AdminAuditReadScope {
  const value = config.adminAuditReads
  if (value === undefined) return 'sensitive'
  if (value === 'sensitive' || value === 'all' || value === 'none') return value
  throw new Error(
    `controlPlane.adminAuditReads must be "sensitive", "all" or "none", received "${String(value)}"`,
  )
}

/**
 * Build the policy document from the store's authored policy.
 *
 * The document is what the signed bundle carries: delegations (explicit
 * grants), role mappings (asserted roles become authority only through a
 * mapping, D-role-mapping), and ABAC rules (authored in the control plane and
 * validated by the producer linter, D-abac-authoring). The bootstrap admin is
 * a grant because it precedes any authored delegation.
 */
async function policyDocument(
  store: ControlPlaneStore,
  orgId: string,
  admin: string | undefined,
  consoleLogin?: ConsoleLogin,
): Promise<PolicyDocument> {
  const units = await store.listOrgUnits({ orgId })
  const delegationPath = new Map(units.map(unit => [unit.id, unit.path]))
  const grants: GrantSpec[] = (await store.listDelegations({ orgId }))
    // A legacy row wrote the lifecycle into the role. It is not a role and
    // would make the document uncompilable; the startup migration moves it to
    // principal_status, and this filter keeps a database opened by an older
    // binary serving until that migration runs.
    .filter(delegation => String(delegation.capability) !== 'revoked')
    .map(delegation => ({
      principalId: delegation.principalId,
      role: delegation.capability,
      // D84: the grant covers the subtree of the node the delegation names.
      scope: delegationPath.get(delegation.scopeUnitId) ?? scopePath({ orgId: delegation.orgId }),
    }))
  if (admin !== undefined) {
    grants.push({ principalId: admin, role: 'admin', scope: scopePath({ orgId }) })
  }
  // The configured console login is a second administrative principal. It is
  // a grant for the same reason as the bootstrap admin: the operator named it
  // in node-local config, before any authored delegation exists.
  if (consoleLogin !== undefined && consoleLogin.principal !== admin) {
    grants.push({ principalId: consoleLogin.principal, role: 'admin', scope: scopePath({ orgId }) })
  }
  const roleMappings = await store.policyRoleMappings({ orgId })
  const abac = await store.listAbacRules({ orgId })
  return {
    roles: Object.values(DEFAULT_ROLES).map(role => ({
      name: role.name,
      actions: role.actions,
      resources: role.resources,
    })),
    grants,
    denies: [],
    abac,
    ...(roleMappings.length > 0 ? { roleMappings } : {}),
  }
}

/**
 * The claims a locally stored credential signs in as.
 *
 * The bootstrap admin and the configured console login are full operators.
 * Any other principal gets the roles and the broadest scope of its active
 * delegations; with no active grant there is nothing to sign in *as*, so the
 * credential is not usable. The policy still authorizes every request, so this
 * is the session's home scope, not an extra grant.
 */
async function credentialClaims(
  store: ControlPlaneStore,
  orgId: string,
  principalId: string,
  admin: string,
  consoleLogin: ConsoleLogin | undefined,
): Promise<FederatedClaims | undefined> {
  if (principalId === admin || principalId === consoleLogin?.principal) {
    return { principalId, principalType: 'user', orgId, orgUnitId: orgId, path: scopePath({ orgId }), roles: [] }
  }
  const units = await store.listOrgUnits({ orgId })
  const paths = new Map(units.map(unit => [unit.id, unit.path]))
  const active = (await store.delegationsOf({ orgId }, principalId))
    // A legacy row wrote the lifecycle into the role; a disabled unit is
    // absent from the tree, so its grant cannot sign anyone in.
    .filter(delegation => String(delegation.capability) !== 'revoked' && paths.has(delegation.scopeUnitId))
  if (active.length === 0) return undefined
  const broadest = [...active].sort((left, right) =>
    (paths.get(left.scopeUnitId)?.length ?? 0) - (paths.get(right.scopeUnitId)?.length ?? 0))[0]!
  const scope = parseScopePath(paths.get(broadest.scopeUnitId) ?? scopePath({ orgId }))
  if (scope === undefined) return undefined
  return {
    principalId,
    principalType: 'user',
    ...scope,
    roles: [...new Set(active.map(delegation => delegation.capability))],
  }
}

/**
 * The verifier's witness copy of the signed anchor log (Stage 1 external anchor).
 *
 * The data plane appends to the same table through its own database handle; the
 * verifier reads it through the control plane's handle. A host that can rewrite
 * the ledger, the local anchor log and the local high-water mark still cannot
 * change the expected head the verifier uses. A repeated append of the same
 * checkpoint is a no-op; a **different** hash at the same sequence is a fork and
 * is refused rather than silently replacing evidence.
 */
export class SqlAuditWitness implements AnchorStore {
  private readonly database: SqlDatabase
  private readonly ready: Promise<void>

  constructor(database: SqlDatabase) {
    this.database = database
    this.ready = ensureWitnessSchema(database, 'audit_witness_anchor')
  }

  async append(checkpoint: AuditCheckpoint): Promise<void> {
    await this.ready
    await this.database.transaction(async () => {
      const existing = await this.database.get<{ readonly hash: string }>(
        rewritePlaceholders('SELECT hash FROM audit_witness_anchor WHERE chain_id = ? AND seq = ?', this.database.dialect),
        [checkpoint.chainId, checkpoint.seq],
      )
      if (existing !== undefined) {
        if (existing.hash !== checkpoint.hash) {
          throw new Error(`the witness anchor ${checkpoint.chainId}@${checkpoint.seq} forks the stored checkpoint`)
        }
        return
      }
      await this.database.run(
        rewritePlaceholders(
          'INSERT INTO audit_witness_anchor (chain_id, seq, hash, checkpoint) VALUES (?, ?, ?, ?)',
          this.database.dialect,
        ),
        [checkpoint.chainId, checkpoint.seq, checkpoint.hash, JSON.stringify(checkpoint)],
      )
    })
  }

  async read(chainId: string): Promise<AuditCheckpoint[]> {
    await this.ready
    const rows = await this.database.all<{ readonly checkpoint: string }>(
      rewritePlaceholders('SELECT checkpoint FROM audit_witness_anchor WHERE chain_id = ? ORDER BY seq ASC', this.database.dialect),
      [chainId],
    )
    return rows.map(row => parseCheckpoint(JSON.parse(row.checkpoint)))
  }

  async latest(chainId: string): Promise<AuditCheckpoint | undefined> {
    await this.ready
    const row = await this.database.get<{ readonly checkpoint: string }>(
      rewritePlaceholders('SELECT checkpoint FROM audit_witness_anchor WHERE chain_id = ? ORDER BY seq DESC LIMIT 1', this.database.dialect),
      [chainId],
    )
    return row === undefined ? undefined : parseCheckpoint(JSON.parse(row.checkpoint))
  }
}

/**
 * The verifier's high-water mark in the control plane's database.
 *
 * Same rules as {@link FileHighWaterMark} — only `advanced` and `unchanged` are
 * persisted, `rollback` and `fork` leave the evidence intact — but the
 * read-modify-write is serialized by the database, so two verifiers racing on
 * one chain cannot lose an advance.
 */
export class SqlAuditHighWaterMark implements HighWaterMark {
  private readonly database: SqlDatabase
  private readonly ready: Promise<void>

  constructor(database: SqlDatabase) {
    this.database = database
    this.ready = ensureWitnessSchema(database, 'audit_high_water_mark')
  }

  async read(chainId: string): Promise<ChainHead | undefined> {
    await this.ready
    const row = await this.database.get<{ readonly seq: number; readonly hash: string }>(
      rewritePlaceholders('SELECT seq, hash FROM audit_high_water_mark WHERE chain_id = ?', this.database.dialect),
      [chainId],
    )
    return row === undefined ? undefined : { seq: row.seq, hash: row.hash }
  }

  async observe(chainId: string, head: ChainHead): Promise<HighWaterMarkOutcome> {
    await this.ready
    return this.database.transaction(async () => {
      const current = await this.read(chainId)
      const outcome = compareHeads(current, head)
      if (outcome === 'advanced') {
        await this.database.run(
          rewritePlaceholders(
            'INSERT INTO audit_high_water_mark (chain_id, seq, hash) VALUES (?, ?, ?) '
            + 'ON CONFLICT (chain_id) DO UPDATE SET seq = excluded.seq, hash = excluded.hash',
            this.database.dialect,
          ),
          [chainId, head.seq, head.hash],
        )
      }
      return outcome
    })
  }
}

/** Create the witness table once; every operation awaits this first. */
function ensureWitnessSchema(
  database: SqlDatabase,
  table: 'audit_witness_anchor' | 'audit_high_water_mark',
): Promise<void> {
  const sql = table === 'audit_witness_anchor'
    ? `CREATE TABLE IF NOT EXISTS audit_witness_anchor (
        chain_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        hash TEXT NOT NULL,
        checkpoint TEXT NOT NULL,
        PRIMARY KEY (chain_id, seq)
      )`
    : `CREATE TABLE IF NOT EXISTS audit_high_water_mark (
        chain_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        hash TEXT NOT NULL
      )`
  return database.exec(sql)
}

/** Classify a candidate head against the recorded one. */
function compareHeads(current: ChainHead | undefined, next: ChainHead): HighWaterMarkOutcome {
  if (current === undefined) return 'advanced'
  if (next.seq > current.seq) return 'advanced'
  if (next.seq < current.seq) return 'rollback'
  return next.hash === current.hash ? 'unchanged' : 'fork'
}

/**
 * Derive the verifier's chain evidence from the data plane when the operator
 * named none. The data plane's resolved ledger path and anchor log are
 * the single source of truth; an explicit `controlPlane.audit` wins outright,
 * so a deployment that really has no chain still answers 501 `not_configured`
 * instead of a made-up verdict.
 */
export function derivedAuditEvidenceOf(
  config: CliConfig,
  configPath: string,
): ControlPlaneConfig['audit'] | undefined {
  const explicit = controlSectionOf<ControlPlaneConfig>(config).audit
  if (explicit !== undefined) return explicit
  const dataDir = resolve(resolvePaths(config, configPath).dataDir)
  const audit = auditConfig(config, configPath, dataDir)
  if (!audit.enabled) return undefined
  const checkpoints = checkpointConfig(config, configPath, dataDir)
  // No anchor log means no expected head: a "verified" verdict with unknown
  // truncation would be a green badge the evidence cannot support.
  if (checkpoints === undefined) return undefined
  const keyring = checkpoints.verifyKeys
  return {
    chains: [{
      id: checkpoints.chainId,
      ledgerId: checkpoints.ledgerId,
      ledger: resolve(audit.path),
      anchors: checkpoints.anchors,
    }],
    defaultChainId: checkpoints.chainId,
    ...(Object.keys(keyring).length === 0 ? {} : { keyring }),
    ...(checkpoints.witness === undefined ? {} : { witness: true }),
  }
}

/** The audit evidence seam, built from the control-plane config (D56). */
function auditEvidenceOf(
  config: ControlPlaneConfig['audit'],
  database: SqlDatabase,
  witness: boolean,
): ControlPlaneApiOptions['auditEvidence'] {
  if (config === undefined) return undefined
  const verifier = config.keyring === undefined
    ? undefined
    : new CheckpointKeyring({
      keys: Object.entries(config.keyring).map(([kid, publicKey]) => ({ kid, publicKey })),
    })
  const store = witness ? new SqlAuditWitness(database) : undefined
  const highWaterMark = witness ? new SqlAuditHighWaterMark(database) : undefined
  const chains = new Map(config.chains.map(chain => [chain.id, new FileAuditChainSource({
    chainId: chain.id,
    ...(chain.ledgerId === undefined ? {} : { ledgerId: chain.ledgerId }),
    ledger: resolve(chain.ledger),
    anchors: resolve(chain.anchors),
    ...(store === undefined ? {} : { checkpointStore: store }),
    ...(highWaterMark === undefined ? {} : { highWaterMark }),
    ...(verifier === undefined ? {} : { verifier }),
  })]))
  return {
    chains,
    ...(config.defaultChainId === undefined ? {} : { defaultChainId: config.defaultChainId }),
  }
}

/**
 * Start the control plane.
 * @param options - the config and listen overrides.
 * @returns the running control plane.
 * @throws {StartupError} with structured diagnostics.
 */
export async function startControlPlane(options: StartControlPlaneOptions): Promise<RunningControlPlane> {
  const { config, configPath } = options
  const diagnostic = options.diagnostic ?? standaloneDiagnostic
  // The gateway locale is resolved once, here at the composition root. An
  // invalid IANA zone or currency fails startup loudly instead of
  // leaving the budget windows and the console to disagree about defaults.
  const locale = resolveLocale(config, configPath)
  // The seed is config-file-relative, exactly as `serve` reads it, so the two
  // planes key-entitlement checks agree with the data plane.
  const registryPaths = resolvePaths(config, configPath)
  const registryPath = options.registryPath ?? registryPaths.registry
  const registryOptions = {
    required: options.registryPath !== undefined || registryPaths.registryRequired,
  } as const
  const control = controlSectionOf<ControlPlaneConfig>(config)
  // The optional console sign-in pair. Resolved before the store opens, so a
  // missing `${ENV}` reference fails startup without side effects.
  const consoleLogin = resolveConsoleLogin(control.login, configPath)
  const conn = controlConnectionOf(config, {
    host: options.host,
    port: options.port,
    org: options.org,
    admin: options.admin,
  })
  const host = conn.host
  const port = conn.port
  const orgId = conn.org
  // A bootstrap admin is always present: the static token authenticates as
  // it, so a fresh control plane has a way in before an IdP is configured.
  const admin = conn.admin
  const scimToken = control.scimToken ?? process.env.AIFUDOGS_SCIM_TOKEN
  const databasePath = conn.database
  // `node:sqlite` will not create a parent directory; the state directory is
  // the CLI's to create.
  mkdirSync(dirname(databasePath), { recursive: true })

  const database = new SqliteDatabase(databasePath)
  await ControlPlaneStore.migrate(database)
  // The control plane owns the durable hour retention; the data plane owns the
  // in-memory minute retention. Both resolve from the same deployment config.
  const store = new ControlPlaneStore(database, {
    telemetryHourBuckets: consoleTelemetryOf(config, configPath).hourBuckets,
    // Gateway timezone is the fallback for budget windows and period closes;
    // an org-level budget timezone still takes precedence.
    timezone: locale.timezone,
    // The control-plane-only publishing policy has to reach the store that
    // enforces it; otherwise the configured cap is validated and reported but
    // the store still retains the default 50 versions.
    ...(config.gatewayBundle?.keepVersions === undefined
      ? {}
      : { keepVersions: config.gatewayBundle.keepVersions }),
  })
  const credentials = new UserCredentialService(store)
  const audit = new SqliteAdminAudit(database)
  // The invoice reconciliation is the same job the nightly CLI runs, over
  // the same tables and audit trail. The route is the HTTP surface for it; the
  // reconciler owns the freeze and its own audit entries.
  const reconciler = new InvoiceReconciler(database, { usage: store, audit })

  /**
   * The current registry generation, when this control plane owns one.
   *
   * Declared here rather than beside the publication seam below because the
   * key service validates against it: a group edit publishes a new generation,
   * and a key issued straight afterwards must be validated against the
   * generation a data plane will actually install.
   */
  let currentRegistryBundle: RegistryBundleDocument | undefined
  // The key record's entitlement is validated against the registry catalogue at
  // issue/update time. `control` deliberately does not depend on `registry`, so
  // the catalogue is injected here, from the same file `serve` loads. It is a
  // **live projection**: before the first publish the YAML seed is the
  // catalogue, afterwards the installed bundle is. A snapshot taken once would
  // let a virtual-model edit and a key issue disagree until restart.
  const entitlementRegistry = loadRegistry(registryPath, registryOptions)
  /** The virtual models of the generation a data plane would install. */
  const currentVirtualModels = (): readonly VirtualModel[] =>
    currentRegistryBundle?.virtualModels ?? entitlementRegistry.virtualModels
  const registryCatalogue = {
    /**
     * The virtual models, in the port's v3 shape.
     *
     * Every field the console reads travels: `upstreamRouting` (the strategy
     * picker), `disabled` (the emergency stop), `maxAttempts` and the ordered
     * `models[]`. A projection that dropped `upstreamRouting` would render every
     * VM as `disabled` and make the picker a lie.
     */
    get virtualModels() {
      return currentVirtualModels().map(virtualModel => ({
        id: virtualModel.id,
        models: virtualModel.models.map(entry => ({
          model: entry.model,
          ...(entry.providers === undefined ? {} : { providers: entry.providers }),
        })),
        ...(virtualModel.upstreamRouting === undefined
          ? {}
          : { upstreamRouting: { ...virtualModel.upstreamRouting } }),
        ...(virtualModel.disabled === undefined ? {} : { disabled: virtualModel.disabled }),
        ...(virtualModel.maxAttempts === undefined ? {} : { maxAttempts: virtualModel.maxAttempts }),
      }))
    },
    get models() {
      return (currentRegistryBundle?.models ?? entitlementRegistry.models).map(model => ({
        id: model.id,
        targets: model.targets.map(target => ({ provider: target.provider })),
        capabilities: model.capabilities,
      }))
    },
  }
  const keys = new ControlKeyService(store, {
    entitlements: registryCatalogue,
    isOperation,
  })
  // One version counter, one signed bundle at a time, pushed to
  // subscribers on every change. The router calls the live evaluator, so a
  // swap is atomic and a failed verification never installs.
  //
  // The counter is seeded from the store and written back on every publish: a
  // data plane caches the last verified bundle and refuses a revision that is
  // not newer, so a control plane that restarted at 1 would leave every key
  // edit unapplied until it caught up.
  const distributor = new PolicyDistributor(async (version) => {
    const document = await policyDocument(store, orgId, admin, consoleLogin)
    // D40: keys travel in the same signed bundle, so a key change and a policy
    // change share one generation and one stream. D-credential-staging: the
    // service-account denylist and the SCIM snapshot ride in the same signed
    // payload, so offboarding is authoritative on the next bundle and works
    // while the control plane is unreachable. The bundle version is the
    // snapshot epoch: it only moves forward.
    const scim = await store.loadScim({ orgId })
    // The content-egress guardrail policy rides in the same signed bundle, so
    // an edit from the console reaches every data plane without a restart
    // Absent means the deployment
    // keeps its `gateway.config.yaml` policy.
    const guardrail = await store.loadGuardrailPolicy({ orgId })
    const revoked = (await store.listServiceAccountRevocations({ orgId }))
      .map(entry => ({
        jti: entry.jti,
        principalId: entry.principalId,
        expiresAt: entry.expiresAt,
      }))
    return compilePolicyBundle(version, document, undefined, {
      extraConfig: {
        keys: await keys.snapshot({ orgId }),
        revocations: { epoch: version, revoked },
        ...(scim === undefined ? {} : { scim }),
        ...(guardrail === undefined ? {} : { guardrail }),
      },
    })
  }, {
    initialVersion: await store.policyVersion({ orgId }),
    onPublished: version => store.savePolicyVersion({ orgId }, version),
  })
  const initialBundle = await distributor.refresh()
  const policy = new LiveAdminPolicy(await PolicyEvaluator.create(initialBundle))
  let policySwap = Promise.resolve()
  distributor.subscribe((bundle) => {
    policySwap = policySwap
      .then(() => policy.swap(bundle, UNSIGNED_POLICY_BUNDLE))
      .catch((error) => {
        diagnostic('error', {
          type: 'policy',
          event: 'swap-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      })
  })

  const adminToken = conn.adminToken
  const generatedAdminToken = adminToken === undefined ? randomBytes(18).toString('hex') : undefined
  const effectiveToken = adminToken ?? generatedAdminToken ?? ''

  // Sessions survive a restart, so a rolling deploy no longer logs
  // every administrator out. Expired rows are pruned on startup.
  const sessions = new SqliteSessionStore(database)
  await sessions.prune()
  const adminSubject: Subject = { principalId: admin, principalType: 'user', scope: { orgId }, roles: [], attributes: {} }

  const authenticate = async (
    headers: Record<string, string | readonly string[] | undefined>,
  ): Promise<Subject | undefined> => {
    const raw = headers.authorization
    const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
    if (token === undefined || token.length === 0) return undefined
    if (token === effectiveToken) return adminSubject
    // The loopback console sign-in pair is one credential for the whole local
    // deployment: the data plane sends it as the bundle stream's bearer token.
    // Keep the loopback guard from the console exchange — a public listener
    // never accepts a password where an admin token is expected.
    if (consoleLogin !== undefined && isLoopbackHost(host) && token === consoleLogin.credential) {
      return {
        principalId: consoleLogin.principal,
        principalType: 'user',
        scope: { orgId },
        roles: [],
        attributes: {},
      }
    }
    const subject = await sessions.resolve(token)
    if (subject === undefined) return undefined
    // A revoked principal cannot authenticate even if a session row survived
    // the revocation race. The bootstrap/console admin are node-local
    // operators and are not governed by the tenant's principal lifecycle.
    if (subject.principalId !== admin && subject.principalId !== consoleLogin?.principal) {
      const status = await store.principalStatus({ orgId }, subject.principalId)
      if (status?.status === 'revoked') return undefined
    }
    // A live session slides forward; an idle one still expires.
    await sessions.touch(token)
    return subject
  }

  /** The console's capability list; the server still enforces every request. */
  const capabilities = (subject: Subject): readonly string[] => {
    if (subject.principalId === admin || subject.principalId === consoleLogin?.principal) return ['*']
    const actions = new Set<string>()
    for (const role of subject.roles) {
      for (const action of DEFAULT_ROLES[role]?.actions ?? []) actions.add(action)
    }
    return [...actions]
  }

  // The control-plane event stream. It is an in-process hub: the
  // console refetches on an event, so a lost event costs freshness, not
  // correctness. A durable replay log is a later pass.
  type EventListener = (event: { readonly id: number; readonly type: string; readonly data: string }) => void
  const eventListeners = new Set<EventListener>()
  let eventId = 0
  const emit = (type: string, data: unknown): void => {
    const event = { id: ++eventId, type, data: JSON.stringify(data) }
    for (const listener of [...eventListeners]) listener(event)
  }
  const subscribeEvents = (listener: EventListener): (() => void) => {
    eventListeners.add(listener)
    return () => { eventListeners.delete(listener) }
  }

  /**
   * The managed document a gateway-config draft is compiled from.
   *
   * One owner for every draft producer: an admin policy write and a registry
   * publication must stage the same deployment document (guardrail included),
   * otherwise the two producers would disagree about what is pending.
   */
  const managedBundleDocument = async (): Promise<Parameters<typeof compileGatewayConfigBundle>[0]['deploymentConfig']> => {
    const guardrail = await store.loadGuardrailPolicy({ orgId })
    return {
      ...managedDocumentOf(config),
      ...(guardrail === undefined ? {} : { guardrail }),
    } as Parameters<typeof compileGatewayConfigBundle>[0]['deploymentConfig']
  }

  // The gateway-config bundle service is declared before registry publication
  // so the publication port can stage a draft through it. It is assigned in the
  // bundle channel block below; until then (and whenever no channel is
  // configured) it stays undefined and publication keeps the live-shape result.
  let bundleService: GatewayBundleService | undefined
  /** Effective strict-version mode and the persisted console override. */
  let publishMode: StrictVersionModeState | undefined
  let bundlePublishMode: NonNullable<ControlPlaneApiOptions['bundlePublishMode']> | undefined
  let lastAutoPublishRefusal: { at: string; code: string; reason: string } | undefined
  // The registry signing key is retired. A
  // generation is authoring data; the gateway-config bundle envelope is the
  // only distributed signature, so the durable row is an unsigned document
  // with a content digest. Startup refuses a torn or tampered row (R15/R17)
  // instead of letting it become the bundle's `modelRegistry` section.
  const registryListeners = new Set<(bundle: unknown) => void>()
  const subscribeRegistry = (listener: (bundle: unknown) => void): (() => void) => {
    registryListeners.add(listener)
    return () => { registryListeners.delete(listener) }
  }
  let registryPublication: NonNullable<ControlPlaneApiOptions['registry']>
  await database.exec(`
    CREATE TABLE IF NOT EXISTS registry_bundle (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      generation INTEGER NOT NULL,
      bundle TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS registry_model_updated (
      org_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (org_id, model_id)
    );
    CREATE TABLE IF NOT EXISTS registry_draft (
      org_id TEXT PRIMARY KEY,
      saved_at TEXT NOT NULL,
      document TEXT NOT NULL
    )
  `)
  const storedRegistry = await database.get<{ generation: number; bundle: string }>(
    'SELECT generation, bundle FROM registry_bundle WHERE singleton = 1',
  )
  if (storedRegistry !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(storedRegistry.bundle) as unknown
    } catch {
      throw new StartupError({
        stage: 'config',
        cause: 'the persisted registry document is not valid JSON',
        path: databasePath,
        expected: 'an unsigned registry document in the control database',
        received: 'invalid JSON',
        resolvedConfig: configPath,
        next: 'restore the last valid registry generation, or run `aifudogs control upgrade-registry-bundle`',
      })
    }
    const checked = checkRegistryDocument(parsed, { expectedGeneration: storedRegistry.generation })
    if (!checked.ok || checked.document === undefined) {
      throw new StartupError({
        stage: 'config',
        cause: checked.reason ?? 'the persisted registry document is unusable',
        path: databasePath,
        expected: 'an unsigned registry document whose content digest matches its row',
        received: checked.code ?? 'invalid',
        resolvedConfig: configPath,
        next: 'restore the last valid registry generation, or run `aifudogs control upgrade-registry-bundle`',
      })
    }
    currentRegistryBundle = checked.document
    // A legacy signed row (or one written before digests existed) is verified
    // once and re-stored unsigned, so the next start reads the new shape. The
    // decision is audited: the retired pin cannot be consulted, so the operator
    // must be able to see that the row was accepted on shape (R17).
    if (checked.migrated) {
      await database.run(
        'UPDATE registry_bundle SET bundle = ? WHERE singleton = 1',
        [JSON.stringify(checked.document)],
      )
      await audit.append({
        orgId,
        requestId: `registry-migration-${Date.now()}`,
        actor: 'registry-migration',
        action: 'registry.bundle.upgrade',
        target: `generation:${checked.document.generation}`,
        scope: orgId,
        outcome: 'allow',
        at: new Date().toISOString(),
        payload: JSON.stringify({
          from: 'signed',
          to: 'unsigned',
          generation: checked.document.generation,
          contentDigest: checked.document.contentDigest,
        }),
      })
      diagnostic('info', {
        type: 'registry',
        event: 'migrated-unsigned',
        generation: checked.document.generation,
        contentDigest: checked.document.contentDigest,
      })
    }
  } else {
    const seed = loadRegistry(registryPath, registryOptions)
    const seeded = buildRegistryDocument({
      generation: 1,
      providers: seed.providers,
      models: seed.models,
      virtualModels: seed.virtualModels,
    })
    currentRegistryBundle = seeded
    await database.run(
      'INSERT INTO registry_bundle (singleton, generation, bundle) VALUES (1, ?, ?)',
      [seeded.generation, JSON.stringify(seeded)],
    )
  }
  // Per-model update times are persisted so a reload shows the last real
  // change, not a session-only timestamp. Existing rows are stamped once on
  // upgrade; later publishes stamp only the models that changed.
  const registryModelUpdated = new Map<string, string>()
  for (const row of await database.all<{ readonly modelId: string; readonly updatedAt: string }>(
    'SELECT model_id AS modelId, updated_at AS updatedAt FROM registry_model_updated WHERE org_id = ?',
    [orgId],
  )) registryModelUpdated.set(row.modelId, row.updatedAt)

  // Both branches above assign the generation; the closure below keeps a
  // definite local because a captured `let` is not narrowed across `await`.
  const initialRegistry: RegistryBundleDocument = currentRegistryBundle
  if (registryModelUpdated.size === 0) {
    const stamped = new Date().toISOString()
    for (const model of initialRegistry.models) {
      registryModelUpdated.set(model.id, stamped)
      await database.run(
        `INSERT INTO registry_model_updated (org_id, model_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(org_id, model_id) DO NOTHING`,
        [orgId, model.id, stamped],
      )
    }
  }
  // The authoring draft is the console's working copy: it is deliberately not
  // validated here (a half-edited model must be saveable), and it never touches
  // the live generation. A save stamps only the ids the browser reports as
  // changed, so a reload can show the same per-model "Update time" and tell an
  // edited row from an untouched one. A publish clears it (below).
  const readRegistryDraft = async (): Promise<RegistryDraftSnapshot | undefined> => {
    const row = await database.get<{ document: string }>(
      'SELECT document FROM registry_draft WHERE org_id = ?',
      [orgId],
    )
    if (row === undefined) return undefined
    try {
      const parsed = JSON.parse(row.document) as Record<string, unknown>
      if (!Array.isArray(parsed['models']) || typeof parsed['savedAt'] !== 'string') return undefined
      if (parsed['updatedAt'] === null || typeof parsed['updatedAt'] !== 'object' || Array.isArray(parsed['updatedAt'])) return undefined
      return {
        models: parsed['models'],
        savedAt: parsed['savedAt'],
        updatedAt: parsed['updatedAt'] as Readonly<Record<string, string>>,
      }
    } catch {
      // A torn row is ignored rather than crashing the console: the catalog
      // still seeds a fresh draft and the operator can save again.
      return undefined
    }
  }
  const registryDraft: RegistryDraftPort = {
    read: readRegistryDraft,
    save: async (models, changed, _actor) => {
      const previous = await readRegistryDraft()
      const now = new Date().toISOString()
      const touched = new Set(changed)
      const updatedAt: Record<string, string> = {}
      for (const entry of models) {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        const id = (entry as { readonly id?: unknown }).id
        if (typeof id !== 'string' || id.length === 0) continue
        updatedAt[id] = touched.has(id)
          ? now
          : previous?.updatedAt[id] ?? registryModelUpdated.get(id) ?? now
      }
      const document = { models, savedAt: now, updatedAt }
      await database.run(
        `INSERT INTO registry_draft (org_id, saved_at, document) VALUES (?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET saved_at = excluded.saved_at, document = excluded.document`,
        [orgId, now, JSON.stringify(document)],
      )
      return document
    },
    clear: async () => {
      await database.run('DELETE FROM registry_draft WHERE org_id = ?', [orgId])
    },
  }
  registryPublication = {
    current: () => publishedRegistrySnapshot(currentRegistryBundle ?? initialRegistry),
    publish: async (source, actor = 'registry-publish') => {
      // The publication source names the list `virtualModels`; a caller on the
      // deprecated `groups` alias is read the same way.
      const virtualModels = publicationVirtualModels(source)
      const candidate = buildRegistryDocument({
        generation: source.generation,
        providers: source.providers as RegistryBundleSource['providers'],
        models: source.models as RegistryBundleSource['models'],
        virtualModels,
      })
      await database.transaction(async () => {
        const row = await database.get<{ generation: number }>(
          'SELECT generation FROM registry_bundle WHERE singleton = 1',
        )
        const expected = (row?.generation ?? 0) + 1
        if (source.generation !== expected) {
          throw new Error(`registry generation conflict: expected ${expected}, received ${source.generation}`)
        }
        await database.run(
          `INSERT INTO registry_bundle (singleton, generation, bundle) VALUES (1, ?, ?)
           ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation, bundle = excluded.bundle`,
          [candidate.generation, JSON.stringify(candidate)],
        )
      })
      const previousModels = new Map((currentRegistryBundle?.models ?? []).map(model => [model.id, JSON.stringify(model)]))
      const now = new Date().toISOString()
      const changed = candidate.models.filter(model => previousModels.get(model.id) !== JSON.stringify(model))
      for (const model of changed) {
        registryModelUpdated.set(model.id, now)
        await database.run(
          `INSERT INTO registry_model_updated (org_id, model_id, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(org_id, model_id) DO UPDATE SET updated_at = excluded.updated_at`,
          [orgId, model.id, now],
        )
      }
      const removed = [...previousModels.keys()].filter(id => !candidate.models.some(model => model.id === id))
      for (const id of removed) {
        registryModelUpdated.delete(id)
        await database.run('DELETE FROM registry_model_updated WHERE org_id = ? AND model_id = ?', [orgId, id])
      }
      // The generation is now the truth for every model, so the authoring draft
      // (and its per-model times) has served its purpose and is dropped.
      await database.run('DELETE FROM registry_draft WHERE org_id = ?', [orgId])
      currentRegistryBundle = candidate
      // When the gateway-config bundle channel is wired, a
      // registry publish is an authoring act. The generation is persisted and
      // becomes the draft compiler's source, but the change reaches the data
      // plane only through a validated, activated bundle — never through the
      // legacy live registry event.
      if (bundleService !== undefined) {
        const document = await managedBundleDocument()
        if (publishMode?.strictVersionMode === false) {
          const reason = 'strictVersionMode=off: registry publish'
          try {
            const published = await bundleService.publishNow({ document, actor, reason })
            lastAutoPublishRefusal = undefined
            emit('bundle.version.autopublished', { version: published.activeVersion, automatic: true })
            return {
              ...publishedRegistrySnapshot(candidate),
              published: true,
              activeVersion: published.activeVersion,
            }
          } catch (error) {
            lastAutoPublishRefusal = {
              at: new Date().toISOString(),
              code: error instanceof ApiBundleError ? error.code : 'internal_error',
              reason: error instanceof Error ? error.message : String(error),
            }
            diagnostic('warn', {
              stream: 'stderr',
              type: 'gateway-bundle',
              event: 'auto-publish-refused',
              ...lastAutoPublishRefusal,
            })
            return {
              ...publishedRegistrySnapshot(candidate),
              publishError: { code: lastAutoPublishRefusal.code, reason: lastAutoPublishRefusal.reason },
            }
          }
        }
        const draft = await bundleService.createDraft({ document, actor: 'registry-publish' })
        emit('bundle.draft.created', { version: draft.version })
        return { ...publishedRegistrySnapshot(candidate), draft: true, draftVersion: draft.version }
      }
      for (const listener of [...registryListeners]) listener(candidate)
      return publishedRegistrySnapshot(candidate)
    },
  }

  const authorizePolicyRead = async (
    controlApi: ControlPlaneApi,
    headers: IncomingHttpHeaders,
  ): Promise<'ok' | 'unauthorized' | 'forbidden'> => {
    const bag: Record<string, string | readonly string[] | undefined> = {}
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) bag[name] = value
    }
    const subject = await authenticate(bag)
    if (subject === undefined) return 'unauthorized'
    // The same subject, effective scope, resource resolution and audit path
    // the route table uses.
    const decision = await controlApi.authorizeCall(subject, 'policy:read', 'policy', subject.scope.orgId)
    return decision.allowed ? 'ok' : 'forbidden'
  }

  // The verify route reads the evidence through the seam. No chain
  // configured means the route answers `not_configured`, which is the honest
  // default for a deployment that has not granted evidence read access.
  const auditEvidence = auditEvidenceOf(control.audit, database, control.audit?.witness === true)
  // The console's signed-pack export uses the same durable evidence and keys
  // as the CLI; the port owns them so the control plane holds no signing key.
  const auditExport = auditExportOf(config, configPath, database)

  // ── The one signed GatewayConfigBundle ──────────────────────────────────────
  // The control plane owns the Ed25519 key; no client submits a private key.
  // `test` and `prod` require a configured key, `dev` generates one under dataDir.
  const registrySectionSource = (): Record<string, unknown> => {
    const source = currentRegistryBundle ?? entitlementRegistry
    // Do NOT annotate the models here: this is the document the bundle compiler
    // embeds, and its `contentDigest` was computed over the stored shape. An
    // extra field would make every install fail the digest check. The console's
    // per-model update time is added by the catalog projection below.
    return {
      ...(source as unknown as Record<string, unknown>),
      generation: currentRegistryBundle?.generation ?? 0,
      virtualModels: source.virtualModels ?? [],
    }
  }
  const bundleControl = control.config ?? {}
  // Without a signing key there is no bundle channel: the routes answer 501
  // rather than pretending an unconfigured deployment publishes one.
  const bundleEnabled = config.deployEnv === 'dev' || bundleControl.signingKey !== undefined
  let resolvedBundleSigner: ReturnType<typeof resolveBundleSigner> | undefined
  let bundleSigner: GatewayBundleSigner | undefined
  if (bundleEnabled) {
    const approvals = bundleControl.approvals ?? 'single'
    if (approvals !== 'single' && approvals !== 'two') {
      throw new StartupError({
        stage: 'config',
        cause: 'controlPlane.config.approvals must be single or two',
        path: configPath,
        expected: 'single | two',
        received: String(approvals),
        resolvedConfig: configPath,
        next: 'set controlPlane.config.approvals to single or two',
      })
    }
    const modeInput = async (): Promise<Parameters<typeof resolveStrictVersionMode>[0]> => ({
      deployEnv: config.deployEnv ?? 'prod',
      bootstrap: config.gatewayBundle?.strictVersionMode,
      override: await store.bundlePublishMode({ orgId }),
      approvals,
      configPath,
    })
    publishMode = resolveStrictVersionMode(await modeInput())
    bundlePublishMode = {
      read: async () => {
        publishMode = resolveStrictVersionMode(await modeInput())
        return {
          ...publishMode,
          ...(lastAutoPublishRefusal === undefined ? {} : { lastAutoPublishRefusal }),
        }
      },
      set: async (strictVersionMode, actor) => {
        const current = resolveStrictVersionMode(await modeInput())
        if (current.locked) throw new GatewayError('forbidden', 'strictVersionMode is locked on in prod')
        if (!strictVersionMode && approvals === 'two') {
          throw new GatewayError('invalid_request', 'strictVersionMode off cannot be combined with approvals: two')
        }
        const row = await store.setBundlePublishMode({ orgId }, strictVersionMode, actor)
        publishMode = resolveStrictVersionMode({ ...(await modeInput()), override: row })
        lastAutoPublishRefusal = undefined
        return publishMode
      },
    }
    resolvedBundleSigner = resolveBundleSigner({
      dataDir: resolvePaths(config, configPath).dataDir,
      deployEnv: config.deployEnv,
      ...(bundleControl.signingKey === undefined ? {} : { signingKey: bundleControl.signingKey }),
      ...(bundleControl.kid === undefined ? {} : { kid: bundleControl.kid }),
    })
    bundleSigner = { sign: canonical => resolvedBundleSigner!.signer.sign(canonical) }
    bundleService = new GatewayBundleService({
      store,
      audit,
      scope: { orgId },
      signer: bundleSigner,
      kid: resolvedBundleSigner.kid,
      approvals,
      sources: {
        deploymentConfig: managedDocumentOf(config) as Parameters<typeof compileGatewayConfigBundle>[0]['deploymentConfig'],
        // The keys, the SCIM snapshot and the revocation denylist live in the
        // store; the distributor's bundle is a cache of the last compile. An
        // authoring write that bypasses the admin API (`keys --offline`) never
        // reaches that cache, so a compile that reuses it publishes the keys
        // the plane last saw and drops the new one — the recovery step the CLI
        // names ("run config publish") would be a no-op for it. Reading the
        // store here is what makes that step true.
        accessPolicy: async () => (await distributor.refresh()).config,
        budget: async () => await store.budgetSnapshot({ orgId }) as unknown as Record<string, unknown>,
        modelRegistry: registrySectionSource,
        priceCatalog: async () => await store.loadCatalog({ orgId }) as Record<string, unknown>,
      },
      resolveArtifact: async dependency => ({
        kind: dependency.kind,
        id: dependency.id,
        resolved: dependency.kind === 'guardrail-pack'
          || (dependency.kind === 'registry-generation' && currentRegistryBundle !== undefined),
        digest: dependency.digest,
      }),
      priceFrozen: async () => {
        const row = await database.get<{ readonly frozen: number | string }>(
          'SELECT frozen FROM price_freeze WHERE org_id = ?',
          [orgId],
        )
        return Number(row?.frozen ?? 0) === 1
      },
      publish: async () => undefined,
      notify: bundle => emit('bundle.changed', { version: bundle.version, generation: bundle.generation }),
    })
  }

  // Explicit operator override for a stranded validated version. A publish that
  // would push an approval outside the window is normally refused; this flag
  // discards those rows before any startup publish so the gateway can start.
  // It runs once, off the request path, and leaves an attributed audit row.
  if (options.forcePruneBundles === true) {
    const actor = 'serve --force-prune-bundles'
    const pruned = await store.pruneBundleVersions({ orgId }, { force: true, actor })
    diagnostic('info', {
      type: 'config', event: 'force-pruned', deleted: pruned, actor,
    })
  }

  // The console's budget panel shows a content id, not a verification result.
  const bundleSnapshotDigest = (snapshot: BudgetSnapshot): string => createHash('sha256').update(canonicalJson({
    generation: snapshot.generation,
    timezones: snapshot.timezones,
    tags: snapshot.tags ?? [],
    limits: snapshot.limits,
    ...(snapshot.rateLimits === undefined ? {} : { rateLimits: snapshot.rateLimits }),
    exceptions: snapshot.exceptions,
  })).digest('hex')

  // `deployEnv: dev` auto-signs on restart when the effective document changed.
  if (config.deployEnv === 'dev' && bundleService !== undefined && resolvedBundleSigner !== undefined && bundleSigner !== undefined) {
    validateDeployEnvListener(config, host, configPath)
    const version = await store.nextBundleVersion({ orgId })
    const managed = managedDocumentOf(config)
    const candidate = compileGatewayConfigBundle({
      version,
      kid: resolvedBundleSigner.kid,
      deploymentConfig: managed as Parameters<typeof compileGatewayConfigBundle>[0]['deploymentConfig'],
      accessPolicy: distributor.current()?.config ?? {},
      budget: await store.budgetSnapshot({ orgId }) as unknown as Record<string, unknown>,
      modelRegistry: registrySectionSource(),
      priceCatalog: await store.loadCatalog({ orgId }) as Record<string, unknown>,
    }, bundleSigner)
    const active = await bundleService.current()
    // Compare effective content, not envelope timing. `compiledAt` on the
    // budget, the revocation epoch on accessPolicy and `fetchedAt` on the price
    // card move every restart; the control plane owns that rule
    // (`bundleContentUnchanged`), so a real key/budget/price/registry change is
    // what mints a new version.
    const unchanged = bundleContentUnchanged(active, candidate)
    if (unchanged) {
      diagnostic('info', {
        type: 'config', event: 'unchanged', version: active?.version,
        digest: candidate.sections.deploymentConfig.digest,
      })
    } else {
      const applied = await bundleService.activateSigned({
        bundle: candidate,
        authoredBy: 'dev-auto-sign',
        reason: 'deployEnv=dev restart auto-sign',
      })
      diagnostic('info', {
        type: 'config', event: 'auto-signed', version: applied.version,
        deployEnv: 'dev', source: 'file', digest: candidate.sections.deploymentConfig.digest, kid: resolvedBundleSigner.kid,
      })
    }
  }

  // The pricing backend. Config seeds the settings; the store
  // holds the console override, the one selected source and the sync draft.
  // The document reader is supplied by the composition root, which owns the
  // acquired bytes; the routes themselves never fetch.
  const pricing = new PricingCatalogService({
    store,
    seed: {
      currency: config.pricing?.currency ?? locale.currency,
      currencies: config.pricing?.currencies ?? ['USD', 'CNY'],
      baseCurrency: config.pricing?.baseCurrency ?? 'USD',
      exchange: config.pricing?.exchange,
      ...(config.pricing?.asOf === undefined ? {} : { asOf: config.pricing.asOf }),
    },
    ...(config.pricing?.defaultSource === undefined ? {} : { defaultSourceId: config.pricing.defaultSource }),
    sources: (config.pricing?.sources ?? []).map(source => ({
      id: source.id,
      kind: source.kind,
      loader: source.loader ?? (source.kind === 'registry' ? 'registry' : 'genai-prices'),
      ...(source.currency === undefined ? {} : { currency: source.currency }),
    })),
    reader: options.priceSourceDocument ?? { read: async () => undefined },
    registryModels: async () => {
      const source = currentRegistryBundle ?? entitlementRegistry
      return source.models.map(model => ({
        sku: skuId({
          provider: model.targets[0]?.provider ?? 'local',
          model: model.id,
        }),
        modelId: model.id,
      }))
    },
  })

  // Read the active version once so the effective-section cache exists before
  // the first projection call (prod never runs the dev auto-sign path).
  if (bundleService !== undefined) await bundleService.current()

  // Artifact publication state is derived from the active envelope, so the
  // console can render `drafted` between an editor write and activation.
  const artifactStates = bundleService === undefined
    ? undefined
    : createArtifactStateProvider({
      active: bundleService,
      keys: async () => await keys.snapshot({ orgId }),
      budget: async () => await store.budgetSnapshot({ orgId }) as unknown,
      registry: registrySectionSource,
      catalog: async () => await store.loadCatalog({ orgId }) as unknown,
    })

  const api = new ControlPlaneApi({
    store,
    pricing,
    credentials,
    audit,
    auditReads: adminAuditReadsOf(control),
    policy,
    keys,
    reconciler,
    capabilities,
    ...(options.onGuardrailRules === undefined ? {} : { onGuardrailRules: options.onGuardrailRules }),
    // The close route stamps the gateway currency onto statements/FOCUS rows;
    // a body may still name a currency explicitly.
    currency: locale.currency,
    ...(auditEvidence === undefined ? {} : { auditEvidence }),
    ...(auditExport === undefined ? {} : { auditExport }),
    ...(options.egress === undefined ? {} : { egress: options.egress }),
    // D-C10-8: the SPA reads the resolved gate-line knobs from this route; the
    // defaults live in config.ts, not in the browser.
    settings: () => {
      const redacted = redactConfig(config)
      return {
        ...redacted,
        // The deployment environment the console shows in the top bar. The
        // merged config always carries the default; the fallback covers a
        // hand-built CliConfig in tests and older callers.
        deployEnv: config.deployEnv ?? 'prod',
        // The deployment version the console shows on Settings and in the
        // top bar's centered label.
        version: config.version,
        // The active gateway config bundle revision, when the channel is
        // configured. Absent means "not configured" — the console shows a
        // dash rather than inventing a version.
        ...(bundleService?.bundle() === undefined
          ? {}
          : { gatewayBundleVersion: bundleService.bundle()!.version }),
        ...(publishMode === undefined ? {} : { strictVersionMode: publishMode }),
        ...(lastAutoPublishRefusal === undefined ? {} : { lastAutoPublishRefusal }),
        // The GUI default attempt cap for virtual-model forms (config.ts).
        maxAttempts: config.maxAttempts,
        // The shipped config omits `controlPlane.database`; resolve it to the
        // same absolute path the CLI opens at startup so the console shows the
        // real location instead of `—`. Spread the already-redacted section
        // first so `org` and every other secret stay redacted, then override
        // only `database` (no silent blank).
        controlPlane: {
          ...controlSectionOf<Record<string, unknown>>(redacted),
          database: resolve(resolvePaths(config).controlDb),
        },
        console: { gates: consoleGatesOf(config), telemetry: consoleTelemetryOf(config) },
        // The SPA reads the resolved locale from here; it never reads YAML.
        locale: {
          timezone: locale.timezone,
          currency: locale.currency,
          currencySymbol: locale.currencySymbol,
        },
      }
    },
    // The budget snapshot is unsigned: the bundle envelope is the only
    // distributed signature, and the route returns the raw document plus a
    // stable content id.
    policyBundle: () => distributor.current(),
    ...(bundleService === undefined ? {} : {
        gatewayBundle: bundleService,
        bundleProjection: () => {
        const bundle = bundleService.bundle()
        if (bundle === undefined) return undefined
        // A section marked `unchanged` carries no document; read the resolved
        // active section so a projection never falls back to an old store.
        const effective = bundleService.effectiveSections()
        const sectionOf = (key: (typeof GATEWAY_BUNDLE_SECTION_KEYS)[number]) => effective?.[key] ?? bundle.sections[key]
        return {
          policyBundle: () => {
            const section = sectionOf('accessPolicy')
            if (section.status === 'absent' || section.document === undefined) return undefined
            // The console reads the legacy signed-envelope fields (version,
            // generation, compiledAt) from this projection. Returning the bare
            // `config` map made `policy.data.version` undefined and crashed the
            // Overview screen on `num(undefined)` (keep the wire shape).
            return {
              formatVersion: 3,
              version: section.legacyVersion ?? bundle.version,
              generation: bundle.generation,
              compiledAt: bundle.compiledAt,
              config: section.document,
              signature: bundle.signature,
            } as unknown as NonNullable<ReturnType<NonNullable<ControlPlaneApiOptions['policyBundle']>>>
          },
          budgetSnapshot: () => {
            const section = sectionOf('budget')
            if (section.status === 'absent' || section.document === undefined) return undefined
            const snapshot = section.document as BudgetSnapshot
            return { snapshot, contentDigest: bundleSnapshotDigest(snapshot) }
          },
          catalog: () => {
            const section = sectionOf('priceCatalog')
            // The registry rows are the live authoring generation: a publish
            // stages a bundle draft, so the console must show the changed row
            // (marked `drafted` by the route) rather than hide it until
            // activation. The price card stays the active section.
            const live = registrySectionSource()
            // The console reads each model's last change time. Annotate a copy
            // here, never the bundle document: this projection is read-only and
            // does not carry the section's content digest.
            const liveModels = Array.isArray(live.models)
              ? live.models.map((model) => {
                if (model === null || typeof model !== 'object') return model
                const id = (model as { readonly id?: unknown }).id
                const updatedAt = typeof id === 'string' ? registryModelUpdated.get(id) : undefined
                return updatedAt === undefined ? model : { ...model, updatedAt }
              })
              : []
            const card = section.status === 'present' && section.document !== undefined
              ? section.document as {
                readonly version?: string
                readonly validFrom?: string
                readonly validTo?: string
                readonly skus?: unknown
                readonly source?: string
                readonly fetchedAt?: string
                readonly id?: string
                readonly kind?: string
                readonly state?: string
                readonly digest?: string
                readonly sha256?: string
                readonly website?: string
                readonly revision?: string
                readonly selected?: boolean
                readonly stale?: boolean
                readonly ageSeconds?: number
                readonly skipped?: number
                readonly lastError?: string
              }
              : undefined
            return {
              generatedAt: card?.fetchedAt ?? new Date(0).toISOString(),
              // The console's Routing and Pricing screens read the same
              // catalogue shape as the runtime report; a price-only projection
              // crashed them on `models.length`.
              models: liveModels,
              providers: Array.isArray(live.providers) ? live.providers : [],
              ...(card === undefined ? {} : {
                rateCard: {
                  version: card.version ?? 'bundle',
                  validFrom: card.validFrom ?? '1970-01-01T00:00:00.000Z',
                  ...(card.validTo === undefined ? {} : { validTo: card.validTo }),
                  skus: card.skus ?? {},
                },
              }),
              // Carry the runtime report's provenance and health through.
              // A field the section did not report stays absent — never invent
              // a healthy state or a digest for numbers we cannot attribute.
              catalog: {
                source: card?.source ?? 'bundle',
                ...(card?.fetchedAt === undefined ? {} : { fetchedAt: card.fetchedAt }),
                ...(card?.id === undefined ? {} : { id: card.id }),
                ...(card?.kind === undefined ? {} : { kind: card.kind }),
                ...(card?.state === undefined ? {} : { state: card.state }),
                ...(card?.digest === undefined ? {} : { digest: card.digest }),
                ...(card?.sha256 === undefined ? {} : { sha256: card.sha256 }),
                ...(card?.website === undefined ? {} : { website: card.website }),
                ...(card?.revision === undefined ? {} : { revision: card.revision }),
                ...(card?.selected === undefined ? {} : { selected: card.selected }),
                ...(card?.stale === undefined ? {} : { stale: card.stale }),
                ...(card?.ageSeconds === undefined ? {} : { ageSeconds: card.ageSeconds }),
                ...(card?.skipped === undefined ? {} : { skipped: card.skipped }),
                ...(card?.lastError === undefined ? {} : { lastError: card.lastError }),
              },
            }
          },
          registryBundle: () => {
            const section = sectionOf('modelRegistry')
            if (section.status === 'absent' || section.document === undefined) return undefined
            return {
              ...(section.document as Record<string, unknown>),
              generation: section.legacyVersion ?? bundle.version,
              signature: '',
            }
          },
        }
      },
    }),
    ...(artifactStates === undefined ? {} : { artifactStates }),
    ...(bundlePublishMode === undefined ? {} : { bundlePublishMode }),
    ...(registryPublication === undefined ? {} : { registry: registryPublication }),
    registryDraft,
    // The group routes and the delete guards read the
    // same live catalogue the key service validates against, so a preview, a
    // commit and a key issue can never disagree about the current generation.
    catalogue: registryCatalogue,
    // The browser names an endpoint and a credential reference; this adapter
    // resolves the reference with the CLI's environment and returns ids only.
    providerModels: providerModelsPort(),
    // The browser names only a provider id; this adapter resolves it against
    // the live catalogue and dials the configured health path server-side.
    providerHealth: providerHealthPort({
      providers: () => currentRegistryBundle?.providers ?? entitlementRegistry.providers,
      configuredProviders: () => entitlementRegistry.providers,
    }),
    onPolicyChanged: async (actor) => {
      const bundle = await distributor.refresh()
      emit('policy.changed', { version: bundle.version, generation: bundle.generation })
      // One producer for both generations: when the bundle channel is wired,
      // an admin write either stages a draft (strict) or auto-publishes.
      // Guardrail belongs to `deploymentConfig`, so read the value from the
      // store the guardrail route writes.
      if (bundleService === undefined) return
      const document = await managedBundleDocument()
      if (publishMode?.strictVersionMode === false) {
        const reason = 'strictVersionMode=off auto-publish'
        try {
          const published = await bundleService.publishNow({ document, actor, reason })
          lastAutoPublishRefusal = undefined
          emit('bundle.version.autopublished', { version: published.activeVersion, automatic: true })
          return { activeVersion: published.activeVersion }
        } catch (error) {
          // The editor's store write already happened. Keep it, leave the active
          // bundle in place, and surface the refusal instead of throwing a
          // failure that would invite the client to repeat a non-idempotent write.
          lastAutoPublishRefusal = {
            at: new Date().toISOString(),
            code: error instanceof ApiBundleError ? error.code : 'internal_error',
            reason: error instanceof Error ? error.message : String(error),
          }
          diagnostic('warn', {
            stream: 'stderr',
            type: 'gateway-bundle',
            event: 'auto-publish-refused',
            ...lastAutoPublishRefusal,
          })
          return
        }
        return
      }
      const draft = await bundleService.createDraft({ document, actor: 'policy-write' })
      emit('bundle.draft.created', { version: draft.version })
      return { draftVersion: draft.version }
    },
    onEvent: emit,
    authenticate,
    // D-offboarding: a SCIM disable or delete revokes that user's sessions.
    sessions,
    ...(scimToken === undefined || scimToken.length === 0
      ? {}
      : { scim: { token: scimToken, orgId } }),
  })

  const oidc = control.oidc !== undefined
    ? new AdminOidcClient({
      issuerUrl: control.oidc.issuerUrl,
      clientId: control.oidc.clientId,
      ...(control.oidc.clientSecret !== undefined ? { clientSecret: control.oidc.clientSecret } : {}),
      redirectUri: control.oidc.redirectUri,
      ...(control.oidc.allowHttp === true ? { allowHttp: true } : {}),
      ...(control.oidc.scope !== undefined ? { scope: control.oidc.scope } : {}),
      mapping: {
        principalId: 'sub',
        orgId: 'org',
        ...(control.oidc.mapping ?? {}),
      },
    })
    : undefined

  const ctx = new Context()
  let webFiber
  try {
    webFiber = ctx.plugin(WebServer, {
      host,
      port,
      ...(control.compression !== undefined ? { compression: control.compression } : {}),
    })
    await webFiber
  } catch (error) {
    await database.close()
    throw new StartupError({
      stage: 'listen',
      cause: t('cli.listen.failed'),
      expected: `${host}:${port}`,
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: `aifudogs control serve --port ${port + 1}`,
    })
  }
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer

  // D19/D22/D-C10-6: the console is the control plane's UI. Serving it here
  // (rather than only from the data plane) is what lets the admin session cookie
  // and the SPA share an origin, so the IdP round trip lands back on a page that
  // can use the session it was just given. The default is this package's
  // neighbour, `console-app/dist`, produced by `pnpm run build:console`; a
  // deployment can override it. A source checkout finds `console-app/dist`;
  // the npm tarball finds the built SPA at `<pkg>/console`. The warning is
  // only for a build that is genuinely absent.
  const configuredConsole = control.console ?? process.env.AIFUDOGS_CONSOLE_DIR
  // Source checkout / workspace build, then the npm package layout: from
  // <pkg>/dist/aifudogs.mjs the built SPA sits at <pkg>/console.
  const sourceConsole = fileURLToPath(new URL('../../console-app/dist/', import.meta.url))
  const packagedConsole = fileURLToPath(new URL('../console/', import.meta.url))
  const consoleDirectory = configuredConsole
    ?? firstBuiltConsole([sourceConsole, packagedConsole])
    ?? sourceConsole
  const consoleServed = existsSync(join(resolve(consoleDirectory), 'index.html'))

  const serverFiber = ctx.plugin(defineControlPlaneServer({
    api,
    ...(oidc !== undefined ? { oidc } : {}),
    sessions,
    afterLoginRedirect: '/console/overview',
    // Once a tenant has a SCIM directory, a provisioned user's chain is
    // what the session carries; an incomplete mapping is a denied sign-in.
    resolveChain: scimChainResolver(store),
    ...(consoleServed ? { console: { directory: resolve(consoleDirectory) } } : {}),
    // D23: the single-node operator never types the admin key into a page, so
    // that shortcut stays loopback-only. One-time tokens minted for a newly
    // provisioned user work on any listener; consume() makes each redeemable
    // once, and the cookie session it creates is a normal revocable session.
    // `controlPlane.login` is the console's own sign-in pair, also loopback-only.
    bootstrap: async (token: string, principal?: string) => {
      if (isLoopbackHost(host)) {
        // A principal named on the form can have a locally stored credential.
        // When it does, that credential is the only accepted one for that
        // principal; the configured fallback never reopens an old secret.
        if (principal !== undefined) {
          const verdict = await credentials.verify({ orgId }, principal, token)
          if (verdict === 'mismatch') return undefined
          if (verdict === 'match') {
            const claims = await credentialClaims(store, orgId, principal, admin, consoleLogin)
            return claims === undefined ? undefined : { kind: 'claims' as const, claims }
          }
        }
        if (token === effectiveToken) {
          return {
            kind: 'claims' as const,
            claims: { principalId: admin, principalType: 'user' as const, orgId, roles: [] },
          }
        }
        if (consoleLogin !== undefined && token === consoleLogin.credential) {
          return {
            kind: 'claims' as const,
            claims: { principalId: consoleLogin.principal, principalType: 'user' as const, orgId, roles: [] },
          }
        }
      }
      // A stored one-time token is redeemed atomically with the session mint:
      // a concurrent principal revocation cannot delete the token and then
      // leave the freshly minted session behind.
      const session = await sessions.redeem(token, undefined, principal)
      return session === undefined ? undefined : { kind: 'session' as const, session }
    },
    events: {
      authorize: async headers => (await authenticate(headers)) !== undefined,
      subscribe: subscribeEvents,
    },
    distribution: {
      bundle: () => distributor.current(),
      subscribe: listener => distributor.subscribe(listener),
      authorize: headers => authorizePolicyRead(api, headers),
    },
    ...(registryPublication === undefined
      ? {}
      : {
        registryDistribution: {
          bundle: () => currentRegistryBundle,
          subscribe: subscribeRegistry,
          authorize: headers => authorizePolicyRead(api, headers),
        },
      }),
    ...(bundleService === undefined
      ? {}
      : {
        gatewayBundleDistribution: {
          bundle: () => bundleService.bundle(),
          subscribe: listener => bundleService.subscribe(listener),
          authorize: headers => authorizePolicyRead(api, headers),
        },
      }),
  }))
  await serverFiber

  // Retention is a control-plane maintenance chore, never a request-path write
  // Publish and activation already prune in their own
  // transaction; this tick covers a deployment whose versions age without a
  // publish, and reports a failure rather than dropping it silently.
  const bundleRetentionTimer = setInterval(() => {
    void store.pruneBundleVersions({ orgId }).catch((error: unknown) => {
      diagnostic('error', {
        type: 'bundle',
        event: 'retention-maintenance-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    })
  }, BUNDLE_RETENTION_MAINTENANCE_MS)
  bundleRetentionTimer.unref()

  const boundPort = webServer.port ?? port
  return {
    base: `http://${host}:${boundPort}`,
    adminToken: effectiveToken,
    pricingSettings: org => pricing.settings({ orgId: org }),
    databasePath,
    orgId,
    consoleUrl: `http://${host}:${boundPort}/console`,
    consoleBuilt: consoleServed,
    ...(generatedAdminToken !== undefined ? { generatedAdminToken } : {}),
    ...(bundleService === undefined || (await bundleService.current())?.version === undefined
      ? {}
      : { configBundleVersion: (await bundleService.current())!.version }),
    ...(resolvedBundleSigner === undefined
      ? {}
      : {
        configBundlePublicKey: resolvedBundleSigner.publicKeyPem,
        configBundleKid: resolvedBundleSigner.kid,
      }),
    dispose: async () => {
      clearInterval(bundleRetentionTimer)
      await serverFiber.dispose()
      await webFiber.dispose()
      await database.close()
    },
  }
}

/**
 * The registry snapshot the admin API's publication port reads.
 *
 * A persisted generation is unsigned, but the admin API and the console still
 * read the format-3 wire shape. The inner signature is carried as an empty
 * string: it is not a verification result, and the bundle envelope — not this
 * field — is what authenticates the generation.
 * @param document - the persisted unsigned document.
 * @returns the snapshot shape the control API consumes.
 */
function publishedRegistrySnapshot(document: RegistryBundleDocument): RegistryPublishedSnapshot {
  return {
    format: document.format,
    alg: document.alg,
    generation: document.generation,
    issuedAt: document.issuedAt,
    ...(document.expiresAt === undefined ? {} : { expiresAt: document.expiresAt }),
    kid: document.kid,
    providers: document.providers,
    models: document.models,
    virtualModels: document.virtualModels,
    signature: document.signature ?? '',
    ...(document.contentDigest === undefined ? {} : { contentDigest: document.contentDigest }),
  }
}

/**
 * Fold the deprecated `groups` alias at the publication seam.
 *
 * The control API normalises a request body to `virtualModels`, but the port
 * is a public seam: a direct caller that still spells the v2 list must publish
 * the same generation, not silently drop it.
 * @param source - the publication source.
 * @returns the list under either spelling; empty when neither names one.
 */
export function publicationVirtualModels(
  source: RegistryPublicationSource,
): readonly VirtualModel[] {
  return (source.virtualModels as readonly VirtualModel[] | undefined)
    ?? (source.groups as readonly VirtualModel[] | undefined)
    ?? []
}

/**
 * Print the one-time admin-token hint both `control serve` and `serve` render.
 *
 * The two branches are the only operator-visible record of whether the token
 * was generated or came from config, so they live in one place.
 */
export function printAdminTokenHint(control: { readonly generatedAdminToken?: string }): void {
  if (control.generatedAdminToken !== undefined) {
    console.log(t('cli.control.adminToken', { token: control.generatedAdminToken }))
    console.log(t('cli.keys.shownOnce'))
  } else {
    console.log(t('cli.control.adminTokenConfigured', { source: t('cli.control.adminTokenSource') }))
  }
}

/**
 * Open the console with the auto sign-in fragment.
 *
 * The caller owns the `--no-open` flag and the "console not built" decision;
 * this helper prints the same opening line and headless warning for both
 * servers. The token rides in the URL fragment, which the browser never sends
 * to the server (see `consoleLoginUrl`).
 */
export async function openConsole(url: string, token: string | undefined): Promise<void> {
  console.log(t('cli.serve.opening', { url }))
  // Same auto sign-in for `serve`, `admin` and `control serve`.
  const { consoleLoginUrl, openBrowser } = await import('./open.ts')
  const opened = await openBrowser(consoleLoginUrl(url, token))
  if (!opened.opened) console.log(t('cli.serve.browserFailed', { message: opened.message ?? 'unknown' }))
}

/**
 * Run `control serve` until a signal arrives.
 * @param options - the config and listen overrides.
 * @returns when the process is asked to stop.
 */
export async function runControlServe(options: StartControlPlaneOptions): Promise<void> {
  // The standalone control plane owns its own facade instance; `serve` passes
  // its own channel when it embeds one. Both apply `deploymentConfig.logging`.
  const logger = createRuntimeLogger(options.config)
  const channel = createDiagnostics()
  channel.install(logger)
  try {
    const control = await startControlPlane({ ...options, diagnostic: channel.diagnostic })
    // Operator narrative stays on stdout exactly as shipped; it is console
    // output, not a log record.
    console.log(t('cli.control.banner', { base: control.base }))
    console.log(t('cli.control.api', { base: control.base }))
    console.log(t('cli.control.console', { base: control.base }))
    if (!control.consoleBuilt) console.log(t('cli.serve.consoleNotBuilt'))
    if (options.open === true && control.consoleBuilt) {
      await openConsole(control.consoleUrl, control.adminToken)
    }
    printAdminTokenHint(control)
    console.log(t('cli.control.bootstrapHint'))
    await new Promise<void>((resolvePromise) => {
      const shutdown = (signal: string): void => {
        console.log(`\n${t('cli.serve.draining', { signal })}`)
        void control.dispose().then(() => resolvePromise())
      }
      process.once('SIGINT', () => shutdown('SIGINT'))
      process.once('SIGTERM', () => shutdown('SIGTERM'))
    })
  } finally {
    channel.retire(logger)
    await logger.close()
  }
}

/** The command's shape. */
export type ControlCommand = Extract<Command, { kind: 'control' }>
