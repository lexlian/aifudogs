// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs serve` / `admin` — the runnable composition root.
 *
 * It wires the composition root's pieces (Cordis, the web substrate, the
 * gateway routes, the runtime, the registry, the provider adapter, identity,
 * and the ledger), reads `gateway.config.yaml` and `registry.yaml`, and
 * renders structured diagnostics instead of a stack trace.
 */

import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { Context, createCompositeErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import type { ConfigBundle } from '@aifudogs/gateway-plugin'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import type { RouteDecision } from '@aifudogs/gateway-core'
import { createDataPlaneAuthorizer, PolicyEvaluator } from '@aifudogs/gateway-policy'
import {
  HttpGatewayBundleClient,
  GatewayBundleInstaller,
  RemoteGatewayConfigBundle,
  DEFAULT_BUNDLE_CACHE_PATH,
  GATEWAY_BUNDLE_STREAM_PATH,
} from '@aifudogs/gateway-distribution'
import type { GatewayBundleStatus } from '@aifudogs/gateway-distribution'
import { compileDeploymentConfigSection } from '@aifudogs/gateway-control'
import {
  AlertEvaluator,
  DEFAULT_DRAIN_GRACE_MS,
  GatewayMetrics,
  JsonlSpanExporter,
  EgressPolicy,
  createUpstreamProbes,
  defineGatewayServer,
} from '@aifudogs/gateway-http'
import type { AnthropicPassthrough, DrainResult, GatewayAuditStatus, GatewayServerControl, UpstreamDispatch } from '@aifudogs/gateway-http'
import type { Authorizer } from '@aifudogs/gateway-first-party-plugins'
import { guardrailToolCallDecision } from '@aifudogs/gateway-guardrail'
import { createOpenAICompatibleDispatch } from '@aifudogs/gateway-provider'
import { ModelRegistry, parseModelAddress } from '@aifudogs/gateway-registry'
import { RegistryBundleInstaller } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, PriceAuthority } from '@aifudogs/gateway-registry'
import { createEnvironmentCredentialResolver, credentialFromProvider, cooldownTargetId, DEFAULT_MAX_RETRY_AFTER_MS, DEFAULT_RETRY_TOTAL_TIMEOUT_MS, FAILOVER_ATTEMPTS, failoverDispatch, injectCredential, retryDispatch, retryPolicies, TargetCooldown } from '@aifudogs/gateway-routing'
import type { CooldownStore, CredentialResolver, RetryDispatchOptions, RetryEvent } from '@aifudogs/gateway-routing'
import { orgTreeFromRecordsIsolated } from '@aifudogs/gateway-identity'
import type { MalformedKeyPath, OrgTree, ScimSnapshot, ServiceAccountRevocationSnapshot, VirtualKeyRecord } from '@aifudogs/gateway-identity'
import { PriceSnapshotCache, resolveEffectivePrice } from './price-snapshot.ts'
import type { PriceSnapshot } from './price-snapshot.ts'
import { firstPartyPlugins, maxAttemptsOf, resolveRouteCandidates, routePlugin, upstreamPlugin } from '@aifudogs/gateway-first-party-plugins'
import type { BudgetEstimate, RoutePluginOptions } from '@aifudogs/gateway-first-party-plugins'
import { resolveProfile } from '@aifudogs/gateway-compression'
import { createSyncTokenizer } from '@aifudogs/gateway-tokenizer'
import {
  applyAnthropicBreakpoints,
  applyOpenAiCacheFields,
  cacheStyleFor,
  lintPrefix,
  MemoryCacheStore,
  RedisCacheStore,
  resolveCachePolicy,
  resolveOpenAiCache,
  SingleFlight,
} from '@aifudogs/gateway-cache'
import type { AnthropicBody, CacheStore, L0Policy, L1Policy, RedisCacheLike as CacheRedisLike } from '@aifudogs/gateway-cache'
import { cachePlanOf } from '@aifudogs/gateway-plugin'
import { economicsFor } from './commands/cache.ts'
import type { CachePlanFacts } from '@aifudogs/gateway-plugin'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { GatewayLlmAdapter, swapProviderRoutes } from '@aifudogs/gateway-llm-adapter'
import {
  AuditChain,
  AuditExporter,
  AuditLogExportSource,
  AuditLogReader,
  AuditPublisher,
  ChainWalk,
  DEFAULT_RETENTION_STATE,
  FileHighWaterMark,
  JsonFileExportCursorStore,
  JsonlAnchorStore,
  RotatingJsonlSink,
  WindowedAuditStore,
  canonicalJson,
  changeRetention,
  checkAnchorCoverage,
  CheckpointKeyring,
  keyringFromVerifyKeys,
  loadTrustedAnchor,
  parseCheckpoint,
  publishCheckpoint,
  pruneAnchorsFromStore,
  verifyChainAsync,
  GENESIS_HASH,
} from '@aifudogs/gateway-audit'
import type {
  AnchorStore,
  AuditCheckpoint,
  AuditEvent,
  AuditRecord,
  AuditSink,
  ChainHead,
} from '@aifudogs/gateway-audit'
import type { AuditPluginOptions } from '@aifudogs/gateway-first-party-plugins'
import {
  CatalogPriceSource,
  loadPriceCatalog,
  estimateTextTokens,
  FilePriceCatalogCache,
  JsonlLedger,
  LedgerWriter,
  priceClasses,
  skuId,
  UsageShipper,
} from '@aifudogs/gateway-accounting'
import type { FxRates, GatewayCurrency, Money, PriceCatalog, PricingOverrides, RateCard, SkuRate } from '@aifudogs/gateway-accounting'
import { ControlPlaneStore, SqliteDatabase, normalizeGuardrailRules } from '@aifudogs/gateway-control'
import type { EgressChainSource, EffectivePricingSettings, GuardrailCustomRule, GuardrailPolicy, PriceSourceDocumentReader } from '@aifudogs/gateway-control'
import { BudgetReloader, mergeSnapshots } from '@aifudogs/gateway-budget'
import type {
  BudgetSnapshot,
} from '@aifudogs/gateway-budget'
import { createMemoryStateService, createRedisStateService } from '@aifudogs/gateway-plugin'
import type { RedisLike, StateService } from '@aifudogs/gateway-plugin'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { t } from '@aifudogs/gateway-i18n'
import { StartupError } from './diagnostics.ts'
import { DeferredWork } from './deferred.ts'
import type { DeferredDropPolicy } from './deferred.ts'
import { createAuditDropLog } from './audit-rate-log.ts'
import { shutdownWithDeadline } from './shutdown.ts'
import { normalizeError } from './logging.ts'
import { createRuntimeLogger } from './logging-runtime.ts'
import { createDiagnostics } from './logging-diagnostics.ts'
import { createLoggingExporter } from './logging-bridge.ts'
import { liveBudgetConsumption } from './budget-consumption.ts'
import { rowAfterCursor, usageCursorOf } from './usage-ship-cursor.ts'
import { isRecord } from './record.ts'
import type { CliConfig, GatewayBundleConfig } from './config.ts'
import { openConsole, printAdminTokenHint, resolveConsoleLogin, SqlAuditWitness } from './control.ts'
import type { ControlPlaneConfig, RunningControlPlane } from './control.ts'
import { applyRegistry, loadRegistry } from './registry-config.ts'
import { registryCatalogLoaderOf } from './registry-price-source.ts'
import { DEV_CONFIG_KEY_ID, managedDocumentOf } from './config-bundle-dev.ts'
import {
  auditConfig,
  auditControlMapConfig,
  auditDurabilityConfig,
  auditExportConfig,
  auditRedactionConfig,
  auditScalingConfig,
  budgetsConfig,
  checkpointConfig,
  checkpointRateRisk,
  configBundlePinsOf,
  consoleCredentialsOf,
  consoleGatesOf,
  consoleTelemetryOf,
  controlSectionOf,
  DEFAULT_PORT,
  deriveUsageShip,
  guardrailConfig,
  orgOf,
  policyPosture,
  priceSourcesOf,
  refuseRemovedConfigKeys,
  resolvePaths,
  retryConfig,
  usageShipConfig,
  validateDeployEnvListener,
} from './config.ts'
import type { RetryConfig } from './config.ts'
import { identityStackOf } from './identity-stack.ts'
import { composeGuardrail } from './guardrail-compose.ts'

// Startup helpers run before the listener's logger exists and long-lived
// callbacks outlive it; the diagnostic channel covers both with one facade.
const { diagnostic, install: installDiagnostics, retire: retireDiagnostics } = createDiagnostics()

/** Write a small state file through a temp file and rename, so a crash leaves the old value. */
async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, text, 'utf8')
  await rename(temporary, path)
}

/**
 * Apply a retention plan's `keep` set to an append-only anchor log.
 *
 * The store cannot delete, so the composition root rewrites the file
 * atomically: anchors of other chains are preserved verbatim, this chain's
 * anchors are replaced by the verified `keep` set, and the whole file is
 * swapped in one rename. Any parse or count mismatch throws rather than
 * leaving a half-pruned spine on disk.
 */
async function rewriteAnchors(path: string, chainId: string, keep: readonly AuditCheckpoint[]): Promise<void> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`cannot rewrite the anchor log at ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed = text
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => parseCheckpoint(JSON.parse(line) as unknown))
  const others = parsed.filter(anchor => anchor.chainId !== chainId)
  if (parsed.length - others.length === 0) {
    throw new Error(`the retention plan has anchors to prune but ${path} holds none for ${chainId}`)
  }
  const next = [...others, ...keep]
  await atomicWrite(path, `${next.map(anchor => canonicalJson(anchor)).join('\n')}\n`)
}

// ---------------------------------------------------------------------------
// Unified gateway config bundle — composition helpers.
// Everything that imports a capability package lives here in the composition
// root; the distribution client/installer stay dependency-free.
// ---------------------------------------------------------------------------

/** The staged `deploymentConfig` document, applied only on the next restart. */
export const STAGED_DEPLOYMENT_CONFIG = 'gateway-config.bundle.staged.json'

/** Top-level keys the managed `deploymentConfig` section may carry. */
const MANAGED_STAGED_KEYS: ReadonlySet<string> = new Set([
  'maxAttempts', 'guardrail', 'cache', 'compression', 'retry', 'egress',
  'audit', 'auditCheckpoint', 'observability', 'pricing', 'usageShip', 'trustedProxies',
  'server', 'console', 'policy', 'logging',
])

/** The one nested key each structured managed section owns. */
const MANAGED_STAGED_NESTED: Readonly<Record<string, string>> = {
  server: 'compression',
  console: 'gates',
  policy: 'mode',
}

/**
 * Managed keys whose value is a scalar, not a block.
 *
 * `deploymentConfig.maxAttempts` is an integer setting; treating it like a
 * block refused every document our own control plane builds (aifudogs
 * integration failure). The type is checked here so a malformed scalar is
 * still a named refusal.
 */
const MANAGED_STAGED_SCALARS: ReadonlySet<string> = new Set([
  'maxAttempts',
])

/**
 * Managed keys whose value is a list, not a block.
 *
 * `deploymentConfig.trustedProxies` is the only one: a list of socket
 * addresses, replaced wholesale when a bundle stages a new one.
 */
const MANAGED_STAGED_ARRAYS: ReadonlySet<string> = new Set([
  'trustedProxies',
])

/** Whether a staged scalar value has the shape this build can apply. */
function isStagedScalar(key: string, value: unknown): boolean {
  if (key === 'maxAttempts') return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  return false
}

/**
 * Sub-keys inside a managed block that are node-local, not deployment policy.
 *
 * The block itself is managed, so it may appear in a staged document; these
 * children must not travel in a bundle. They are dropped from the
 * staged view and reported once, so a document our own control plane builds
 * from a config that carries them still installs, while a node-local fact is
 * never overwritten by a bundle.
 */
const STAGED_STRIPPED_SUBKEYS: Readonly<Record<string, readonly string[]>> = {
  audit: ['checkpoint'],
  auditCheckpoint: ['ledgerId', 'signingKey', 'kid', 'verifyKeys', 'unsigned', 'witness'],
  pricing: ['catalog'],
  usageShip: ['url', 'token', 'tokenEnv'],
}

/** Assert that a staged document carries only managed keys, never bootstrap facts. */
function assertManagedStagedDocument(document: unknown, configPath: string): Record<string, unknown> {
  const refuse = (detail: string): StartupError => new StartupError({
    stage: 'config',
    cause: `the staged deploymentConfig section ${detail}`,
    path: configPath,
    expected: 'a deploymentConfig section (guardrail, cache, compression, retry, egress, audit, auditCheckpoint, observability, pricing, usageShip, trustedProxies, server, console, policy, logging)',
    received: detail,
    resolvedConfig: configPath,
    next: 'move bootstrap keys back into gateway.config.yaml; they cannot be published in a bundle',
  })
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw refuse('is not an object')
  }
  const record = document as Record<string, unknown>
  const offenders: string[] = []
  const staged: Record<string, unknown> = {}
  const stripped: string[] = []
  for (const [key, value] of Object.entries(record)) {
    if (!MANAGED_STAGED_KEYS.has(key)) {
      offenders.push(key)
      continue
    }
    // A managed scalar or list passes through as-is; a managed block must be an
    // object. Rejecting the former misread `maxAttempts` as a block and refused
    // every staged document the control plane stages.
    if (MANAGED_STAGED_SCALARS.has(key)) {
      if (isStagedScalar(key, value)) staged[key] = value
      else offenders.push(`${key} (must be a non-negative integer)`)
      continue
    }
    if (MANAGED_STAGED_ARRAYS.has(key)) {
      if (Array.isArray(value) && value.every(entry => typeof entry === 'string')) staged[key] = value
      else offenders.push(`${key} (must be a list of strings)`)
      continue
    }
    if (!isRecord(value)) {
      // Any other managed key is a block; a scalar would replace the whole
      // block wholesale.
      offenders.push(`${key} (must be an object)`)
      continue
    }
    const children: Record<string, unknown> = { ...value }
    const nested = MANAGED_STAGED_NESTED[key]
    if (nested !== undefined) {
      for (const child of Object.keys(children)) {
        if (child === nested) continue
        const replacement = `${key}.${child}`
        stripped.push(replacement)
        delete children[child]
      }
    }
    for (const child of STAGED_STRIPPED_SUBKEYS[key] ?? []) {
      if (children[child] === undefined) continue
      stripped.push(`${key}.${child}`)
      delete children[child]
    }
    staged[key] = children
  }
  if (offenders.length > 0) throw refuse(`carries keys this build cannot stage: ${offenders.join(', ')}`)
  if (stripped.length > 0) {
    // Visible, not silent: the section installed, and the operator learns which
    // node-local fields were kept out of it.
    diagnostic('warn', {
      stream: 'stderr',
      type: 'gateway-bundle',
      event: 'staged-ignored',
      keys: stripped,
      message: 'node-local deployment facts are not staged by a gateway config bundle',
    })
  }
  return staged
}

/**
 * Merge a staged `deploymentConfig` into the bootstrap config **before** any
 * resolver runs. A bad or bootstrap-carrying staged file is a named startup
 * failure, never a silent ignore.
 */
async function mergeStagedDeploymentConfig(config: CliConfig, configPath: string): Promise<CliConfig> {
  const stagedPath = resolve(resolvePaths(config, configPath).dataDir, STAGED_DEPLOYMENT_CONFIG)
  let text: string
  try {
    text = await readFile(stagedPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return config
    throw new StartupError({
      stage: 'config',
      cause: 'the staged deploymentConfig could not be read',
      path: stagedPath,
      expected: 'a readable JSON document',
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: 'remove or repair the staged file',
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new StartupError({
      stage: 'config',
      cause: 'the staged deploymentConfig is not JSON',
      path: stagedPath,
      expected: 'a JSON document written by this gateway',
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: 'remove the staged file and re-stage the section',
    })
  }
  const document = assertManagedStagedDocument(parsed, configPath)
  const merged: Record<string, unknown> = { ...(config as unknown as Record<string, unknown>) }
  for (const [key, value] of Object.entries(document)) {
    const nested = MANAGED_STAGED_NESTED[key]
    // The audit checkpoint is deployment policy, but the runtime object also
    // carries the node's single `bootstrap.trustRoots.audit` resolution
    // (ledgerId, signing key, verify keys). Merge the policy fields over it so
    // a staged section can never drop a node-local trust fact (R30).
    // `usageShip` is split: transport is node-local and the switch/bounds are
    // managed. Overlaying the staged object must keep the embedded URL/token or
    // a pending restart drops them and fails the next bind.
    if ((nested !== undefined || key === 'auditCheckpoint' || key === 'usageShip')
      && isRecord(value)) {
      const existing = merged[key]
      merged[key] = {
        ...(isRecord(existing) ? existing : {}),
        ...value,
      }
    } else {
      merged[key] = value
    }
  }
  // Guardrail is restart-to-apply: the staged document is its only owner in
  // bundle mode. A malformed policy is a named startup refusal naming the
  // staged file, not a section that is silently ignored. The same
  // validator runs again in `composeGuardrail` for the effective config.
  if (document['guardrail'] !== undefined) {
    try {
      guardrailConfig(merged as CliConfig, stagedPath)
    } catch (error) {
      throw new StartupError({
        stage: 'config',
        cause: `the staged deploymentConfig carries an invalid guardrail section: ${error instanceof Error ? error.message : String(error)}`,
        path: stagedPath,
        expected: 'a valid guardrail policy (monitor, revise, block or off modes)',
        received: JSON.stringify(document['guardrail']),
        resolvedConfig: configPath,
        next: 'repair or remove the staged deploymentConfig, then re-stage the section',
      })
    }
  }
  return merged as CliConfig
}

/**
 * The fleet identity of this booted data plane (`bootstrap.instanceId`).
 *
 * The ACK row is keyed by `(org, instanceId)`, so this is a bootstrap fact: two
 * processes must not share it. `gatewayBundle.instanceId` is removed (R21).
 * @param config - the deployment config.
 * @returns the non-empty instance id, or `undefined`.
 */
export function bootstrapInstanceIdOf(config: CliConfig): string | undefined {
  const mapped = (config as Record<string, unknown>)['instanceId']
  if (typeof mapped === 'string' && mapped.trim().length > 0) return mapped
  const bootstrap = (config as Record<string, unknown>)['bootstrap']
  const nested = isRecord(bootstrap) ? bootstrap['instanceId'] : undefined
  return typeof nested === 'string' && nested.trim().length > 0 ? nested : undefined
}

/**
 * The credential set and org tree one `accessPolicy` section installs.
 *
 * A malformed path on a single key used to refuse the whole signed key set, so
 * every credential 401'd until the bad record was removed by hand. The record
 * is instead skipped here and named through `onMalformedPath`; the remaining
 * keys keep serving against the tree they build. A section in which every key
 * is malformed is still refused (installing zero credentials would look like a
 * working gateway that rejects everything).
 * @param config - the accessPolicy document the control plane compiled.
 * @param configuredOrg - the organization this data plane serves, when known.
 * @param onMalformedPath - called once per skipped key.
 * @returns the installable keys and their tree.
 * @throws {Error} on a multi-org bundle, a wrong-org bundle, or all-malformed keys.
 */
export function bundleIdentityOf(
  config: Readonly<Record<string, unknown>>,
  configuredOrg: string | undefined,
  onMalformedPath: (issue: MalformedKeyPath) => void,
): { readonly keys: VirtualKeyRecord[]; readonly tree: OrgTree } {
  const rawKeys = config['keys']
  const keys: VirtualKeyRecord[] = Array.isArray(rawKeys)
    ? rawKeys.filter((entry): entry is VirtualKeyRecord =>
      isRecord(entry)
      && typeof (entry as { id?: unknown }).id === 'string'
      && typeof (entry as { orgId?: unknown }).orgId === 'string')
    : []
  const isolated = orgTreeFromRecordsIsolated(keys, configuredOrg, onMalformedPath)
  return { keys: isolated.records, tree: isolated.tree ?? { orgId: 'default' } }
}

// The retired-key list lives in `config.ts`; `serve` re-exports the refusal so
// a caller that composes the data plane keeps one import.
export { refuseRemovedConfigKeys }

/**
 * Build the Ed25519 keyring from the pinned public keys.
 *
 * The pins come from `controlPlane.config.publicKeys`, the one home the schema
 * allows; `gatewayBundle` has no independent pin and no override. A pin may be
 * a path to an SPKI PEM (the deployed form) or the PEM text itself (the
 * in-memory pin the embedded dev control plane hands over). Multiple kids are
 * accepted so key rotation pins both during a cut-over.
 */
async function bundleKeyringOf(config: CliConfig, configPath: string): Promise<CheckpointKeyring> {
  const pins = configBundlePinsOf(config)
  const entries = Object.entries(pins.publicKeys)
  if (entries.length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: 'controlPlane.config.publicKeys is empty',
      path: configPath,
      expected: 'at least one kid → SPKI Ed25519 PEM pin under controlPlane.config.publicKeys',
      received: '{}',
      resolvedConfig: configPath,
      next: 'pin the control-plane config-bundle public key by kid under controlPlane.config.publicKeys',
    })
  }
  const keys: Array<{ kid: string; publicKey: string }> = []
  for (const [kid, pin] of entries) {
    if (kid.length === 0) {
      throw new StartupError({
        stage: 'config',
        cause: 'controlPlane.config.publicKeys carries an empty kid',
        path: configPath,
        expected: 'a non-empty key id',
        received: '""',
        resolvedConfig: configPath,
        next: 'name the pin by the control-plane signing kid',
      })
    }
    if (typeof pin !== 'string' || pin.length === 0) {
      throw new StartupError({
        stage: 'config',
        cause: `the controlPlane.config.publicKeys pin for "${kid}" is not a path or PEM string`,
        path: configPath,
        expected: 'an SPKI Ed25519 public-key PEM path or PEM text',
        received: typeof pin,
        resolvedConfig: configPath,
        next: 'pin the control-plane config-bundle public key by kid',
      })
    }
    let publicKey: string
    if (pin.includes('BEGIN')) {
      publicKey = pin
    } else {
      try {
        publicKey = await readFile(resolve(pin), 'utf8')
      } catch (error) {
        throw new StartupError({
          stage: 'config',
          cause: 'a controlPlane.config.publicKeys pin could not be read',
          path: resolve(pin),
          expected: 'an SPKI Ed25519 public-key PEM',
          received: error instanceof Error ? error.message : String(error),
          resolvedConfig: configPath,
          next: 'fix controlPlane.config.publicKeys or use the embedded dev pin',
        })
      }
    }
    keys.push({ kid, publicKey })
  }
  if (pins.kid !== undefined && !keys.some(key => key.kid === pins.kid)) {
    throw new StartupError({
      stage: 'config',
      cause: 'controlPlane.config.kid is not present in controlPlane.config.publicKeys',
      path: configPath,
      expected: `a public key pinned for kid "${pins.kid}"`,
      received: keys.map(key => key.kid).join(', '),
      resolvedConfig: configPath,
      next: 'pin the public key for the configured kid',
    })
  }
  try {
    return new CheckpointKeyring({ keys })
  } catch (error) {
    throw new StartupError({
      stage: 'config',
      cause: 'a controlPlane.config.publicKeys pin is not a valid Ed25519 verification key',
      path: configPath,
      expected: 'an SPKI Ed25519 public-key PEM per kid',
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: 'replace the pin with the control-plane config-bundle public key',
    })
  }
}

/** A `${NAME}` secret reference, the same spelling `login.credential` accepts. */
const SECRET_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/

/** Resolve one secret, accepting either a literal or a `${NAME}` reference. */
function secretValueOf(source: string | undefined): string | undefined {
  if (source === undefined) return undefined
  const reference = SECRET_REFERENCE.exec(source.trim())
  const value = reference === null ? source : process.env[reference[1] as string]
  return value === undefined || value.length === 0 ? undefined : value
}

/**
 * Resolve the bundle client's bearer token, refusing anonymous mode.
 *
 * A local deployment already has one operator credential: the loopback
 * `controlPlane.login` pair the console signs in with, and the control plane
 * accepts that credential as a bearer token on the bundle stream. Repeating it
 * as `gatewayBundle.tokenEnv` is optional, not a second secret to manage.
 * Explicit transport settings still win, so a remote data plane that shares
 * only the admin key keeps working unchanged.
 */
export function bundleTokenOf(config: CliConfig, configPath: string): string {
  const gatewayBundle = config.gatewayBundle as GatewayBundleConfig
  // `tokenEnv` may name a variable directly or spell the `${NAME}` reference
  // used by login.credential; both resolve to the same secret.
  const fromEnv = gatewayBundle.tokenEnv === undefined
    ? undefined
    : secretValueOf(SECRET_REFERENCE.test(gatewayBundle.tokenEnv.trim())
      ? gatewayBundle.tokenEnv
      : `\${${gatewayBundle.tokenEnv.trim()}}`)
  const configured = secretValueOf(gatewayBundle.token) ?? fromEnv
  if (configured !== undefined) return configured

  const control = controlSectionOf<ControlPlaneConfig>(config)
  const fromLogin = control.login === undefined
    ? undefined
    : resolveConsoleLogin(control.login, configPath)?.credential
  if (fromLogin !== undefined) return fromLogin

  const fromAdmin = secretValueOf(control.adminToken)
    ?? secretValueOf(process.env.AIFUDOGS_CONTROL_ADMIN_KEY)
  if (fromAdmin !== undefined) return fromAdmin

  throw new StartupError({
    stage: 'config',
    cause: 'the gatewayBundle token is not configured',
    path: configPath,
    expected: 'gatewayBundle.token, gatewayBundle.tokenEnv, controlPlane.login.credential, or AIFUDOGS_CONTROL_ADMIN_KEY',
    received: gatewayBundle.tokenEnv ?? 'no token',
    resolvedConfig: configPath,
    next: 'reuse the console login credential, or pin the control-plane admin token for the bundle channel',
  })
}

/**
 * The `next` line for a data plane that could not install a bundle.
 *
 * `unchanged-without-baseline` is the one failure where the documented
 * credential checks are the wrong answer: the plane reached the control plane
 * and verified a bundle, and only this node's missing cache stopped it. The
 * recovery is a version that carries the section in full.
 * @param rejection - the installer's last rejection, when it recorded one.
 * @returns the startup diagnostic's next step.
 */
export function bundleStartupNext(rejection: { readonly code: string } | undefined): string {
  if (rejection?.code === 'unchanged-without-baseline') {
    return 'activate a version that carries the section in full: this node has no cached bundle to resolve an unchanged section from'
  }
  return 'check gatewayBundle.url/token and controlPlane.config.publicKeys, or seed the LKG cache'
}

/** The local budget snapshot source: unsigned, no HMAC, no signed cache. */
export interface BudgetSnapshotSource {
  /** Read and merge the current snapshot. */
  read(): Promise<BudgetSnapshot>
  /** Release an open database, when the source owns one. */
  close(): Promise<void> | void
}

/**
 * Build the node-local budget source the deployment names.
 *
 * The six-key design retires the HMAC signing domain, not the co-located
 * transport: a `budget.source: control-db` deployment reads the shared
 * `control.sqlite` rows and installs the merged snapshot through
 * `BudgetReloader.installVerified()`, and `http` reads the control plane's
 * unsigned `{snapshot}` projection. Neither path carries a secret or trusts a
 * signed cache; the bundle is the only signed budget channel.
 * @param config - the deployment config.
 * @param configPath - the config path, for diagnostics.
 * @returns the source, or `undefined` when budgets are off.
 * @throws {StartupError} for an unusable section.
 */
export function budgetSnapshotSourceOf(config: CliConfig, configPath: string): BudgetSnapshotSource | undefined {
  // One resolver for both readers: the transport, the database
  // default, the HTTP refusal and the org filter are `budgetsConfig`'s, so the
  // data plane cannot read a different section than `budgets show`.
  const resolved = budgetsConfig(config, configPath, resolve(resolvePaths(config, configPath).dataDir))
  if (resolved === undefined) return undefined
  if (resolved.source === 'control-db') {
    const { database, orgs } = resolved
    if (!existsSync(database)) {
      // A configured co-located source that is not there is an outage, not an
      // empty limit set: refuse loudly at startup.
      return {
        read: async (): Promise<never> => {
          throw new Error(`no control database at ${database}`)
        },
        close: () => undefined,
      }
    }
    const sqlite = new SqliteDatabase(database)
    const store = new ControlPlaneStore(sqlite)
    return {
      read: async () => {
        const snapshots = await Promise.all(orgs.map(orgId => store.budgetSnapshot({ orgId })))
        return mergeSnapshots(snapshots)
      },
      close: () => sqlite.close(),
    }
  }
  const { url, token } = resolved
  return {
    read: async () => {
      const response = await fetch(`${url.replace(/\/$/, '')}/admin/budgets/snapshot`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`the control plane answered ${response.status} for /admin/budgets/snapshot`)
      const body = await response.json() as { snapshot?: unknown }
      if (body.snapshot === undefined) throw new Error('the control plane did not return a budget snapshot')
      return body.snapshot as BudgetSnapshot
    },
    close: () => undefined,
  }
}

/** A generation-pinned authorizer over the live accessPolicy section. */
interface PinnedBundleAuthorizer {
  readonly authorize: Authorizer
  install(generation: string, authorizer: Authorizer): void
}

function createPinnedBundleAuthorizer(): PinnedBundleAuthorizer {
  let current: Authorizer | undefined
  const retained = new Map<string, Authorizer>()
  const authorize: Authorizer = (input) => {
    const pinned = (input as { generation?: string }).generation
      ?? ((input as { principal?: { policyGeneration?: string } }).principal?.policyGeneration)
    const authorizer = pinned === undefined ? current : (retained.get(pinned) ?? current)
    if (authorizer === undefined) return { allowed: false, reason: 'policy_unavailable' }
    return authorizer(input)
  }
  return {
    authorize,
    install(generation, authorizer) {
      current = authorizer
      retained.delete(generation)
      retained.set(generation, authorizer)
      while (retained.size > 4) retained.delete(retained.keys().next().value as string)
    },
  }
}

/** Read the service-account revocation snapshot from a policy config map. */
function readBundleRevocations(value: unknown): ServiceAccountRevocationSnapshot | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('the accessPolicy section carries a malformed revocations snapshot')
  }
  const raw = value as { epoch?: unknown; revoked?: unknown }
  if (typeof raw.epoch !== 'number' || !Array.isArray(raw.revoked)) {
    throw new Error('the accessPolicy section carries a malformed revocations snapshot')
  }
  const revoked = raw.revoked.map((entry) => {
    if (typeof entry !== 'object' || entry === null
      || typeof (entry as { jti?: unknown }).jti !== 'string'
      || typeof (entry as { expiresAt?: unknown }).expiresAt !== 'string') {
      throw new Error('the accessPolicy section carries a malformed revocation entry')
    }
    const record = entry as { jti: string; expiresAt: string; principalId?: unknown }
    return {
      jti: record.jti,
      expiresAt: record.expiresAt,
      ...(typeof record.principalId === 'string' ? { principalId: record.principalId } : {}),
    }
  })
  return { epoch: raw.epoch, revoked }
}

/**
 * Adapt a `priceCatalog` section into the provider array `loadPriceCatalog()`
 * validates. The control plane publishes the effective rate card
 * (`{source, version, validFrom, skus}`); the raw feed shape is also accepted
 * so a hand-authored bundle can carry the provider array verbatim.
 *
 * The published SKUs carry the authored rate shape (`input`, `output`,
 * `cacheRead`, …) — the same shape a source's `ratesOf()` produces. Older
 * cards carry the accounting shape (`inputPer1M`, `outputPer1M`, …). Both are
 * accepted: a card that arrives in either spelling must install a real rate
 * card, never an empty one whose every SKU is skipped as unpriced.
 */
export function priceCatalogInputFromBundleSection(document: unknown): unknown {
  if (Array.isArray(document)) return document
  if (typeof document !== 'object' || document === null) {
    throw new Error('the priceCatalog section is neither a rate card nor a provider array')
  }
  const card = document as Record<string, unknown>
  const skus = card['skus']
  if (typeof skus !== 'object' || skus === null || Array.isArray(skus)) {
    throw new Error('the priceCatalog rate card has no "skus" object')
  }
  const validFrom = typeof card['validFrom'] === 'string' ? card['validFrom'] : '1970-01-01T00:00:00Z'
  const startDate = validFrom.slice(0, 10)
  /** [upstream unit key, authored field, accounting field] */
  const units: ReadonlyArray<readonly [string, string, string]> = [
    ['input_mtok', 'input', 'inputPer1M'],
    ['output_mtok', 'output', 'outputPer1M'],
    ['cache_read_mtok', 'cacheRead', 'cacheReadPer1M'],
    ['cache_write_mtok', 'cacheWrite', 'cacheWritePer1M'],
    ['cache_write_5m_mtok', 'cacheWrite5m', 'cacheWrite5mPer1M'],
    ['cache_write_1h_mtok', 'cacheWrite1h', 'cacheWrite1hPer1M'],
    ['output_reasoning_mtok', 'reasoning', 'reasoningPer1M'],
  ]
  const rateOf = (record: Record<string, unknown>, short: string, long: string): number | undefined => {
    const value = record[short] ?? record[long]
    return typeof value === 'number' ? value : undefined
  }
  const byProvider = new Map<string, Array<Record<string, unknown>>>()
  for (const [sku, rawRate] of Object.entries(skus)) {
    const [provider, model] = sku.split(':')
    if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
      throw new Error(`the priceCatalog rate card has a malformed SKU "${sku}"`)
    }
    if (typeof rawRate !== 'object' || rawRate === null || Array.isArray(rawRate)) {
      throw new Error(`the priceCatalog rate card has a malformed rate for "${sku}"`)
    }
    const rate = rawRate as Record<string, unknown>
    const tiers = Array.isArray(rate['tiers']) ? rate['tiers'] as unknown[] : undefined
    const prices: Record<string, unknown> = {}
    for (const [unitKey, short, long] of units) {
      const base = rateOf(rate, short, long)
      if (base === undefined) continue
      // Only tier a unit when every tier names it with the shared boundary,
      // otherwise `loadPriceCatalog` would refuse mismatched boundaries.
      const tiered = tiers !== undefined && tiers.length > 0 && tiers.every(tier =>
        isRecord(tier)
        && rateOf(tier as Record<string, unknown>, short, long) !== undefined
        && typeof (tier as Record<string, unknown>)['fromInputTokens'] === 'number')
      prices[unitKey] = tiered
        ? {
          base,
          tiers: (tiers as Array<Record<string, unknown>>).map(tier => ({
            start: tier['fromInputTokens'],
            price: rateOf(tier as Record<string, unknown>, short, long) ?? base,
          })),
        }
        : base
    }
    const models = byProvider.get(provider) ?? []
    models.push({
      id: model,
      prices: [{ prices, constraint: { type: 'start_date', start_date: startDate } }],
    })
    byProvider.set(provider, models)
  }
  return [...byProvider.entries()].map(([id, models]) => ({ id, models }))
}

/** The default listen port, owned by the config defaults. */
export { DEFAULT_PORT } from './config.ts'

/** A running gateway. */
export interface RunningGateway {
  /** The base URL. */
  readonly base: string
  /** The actual port (0 resolves to the bound port). */
  readonly port: number
  /**
   * Stop taking new data-plane traffic and wait for the in-flight requests
   * The `SIGTERM` path calls this before {@link dispose}.
   * @param graceMs - the grace window; the server's default when omitted.
   * @returns what the wait observed.
   */
  drain(graceMs?: number): Promise<DrainResult>
  /**
   * The grace window the drain contract advertises on `/drain`.
   *
   * `SIGTERM` bounds the whole shutdown by this same value: a backlog
   * cannot keep the process alive past the deadline it promised.
   */
  readonly drainGraceMs: number
  /**
   * Audit records still queued for a durable write.
   *
   * Read at the deadline to report what stayed unwritten. Zero in the `sync`
   * profile and when the chain is disabled.
   */
  auditBacklog(): { readonly records: number; readonly bytes: number; readonly dropped: number }
  /** Flush the ledger and release every fiber. */
  dispose(): Promise<void>
  /**
   * Reload the budget snapshot now.
   *
   * The co-located-writer event from D32: a control plane that shares
   * this process calls it after a commit instead of sending `SIGHUP`.
   */
  reloadBudgets(): Promise<void>
  /** The policy bundle version the data plane is serving. */
  policyVersion(): number | undefined
  /** The signed `GatewayConfigBundle` status, when the bundle channel is active. */
  bundleStatus(): GatewayBundleStatus | undefined
}

/** The mock provider, so a fresh checkout serves without an upstream. */
function mockDispatch(): UpstreamDispatch {
  return async function* (_request: GatewayRequest, _scope: RequestScope): AsyncIterable<StreamChunk> {
    for (const text of ['This is ', 'the aifudogs ', 'gateway.']) {
      yield { type: 'text-delta', index: 0, text }
    }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 6, totalTokens: 9 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

/** A cache-marker transform the provider adapter applies to its body (D-C1). */
type CacheTransform = (body: Record<string, unknown>, request: GatewayRequest) => unknown

/**
 * The facts that decide which upstream endpoint a request dials.
 *
 * Both the OpenAI-compatible dispatcher and the Anthropic passthrough read
 * these. The passthrough ignores `model`: it forwards the caller's body, so
 * the model in that body is the one the provider sees.
 */
interface EndpointFacts {
  /** The endpoint base, without the API path. */
  readonly baseUrl: string
  /** The model id the provider knows (D71), not the client's alias. */
  readonly model: string
  /** The credential reference; absent for a local route. */
  readonly credentialRef?: string
  /** The extra headers the provider declares. */
  readonly headers?: Readonly<Record<string, string>>
  /** The egress policy consulted before every dial. */
  readonly egress: EgressPolicy
  /** The cache-marker transform applied to an assembled body. */
  readonly transformBody?: CacheTransform
}

/**
 * The upstream environment one process dials with.
 *
 * One credential resolver, one egress policy and one cache transform serve
 * every endpoint: the two protocol paths used to build their own pair, so a
 * policy change was two edits and one path could dial under a stale policy.
 */
interface UpstreamEnvironment {
  /** The resolver for a route's credential reference. */
  readonly credentials: CredentialResolver
  /** The egress policy. */
  readonly egress: EgressPolicy
  /** The cache transform; a no-op when L0 is off or the request has no plan. */
  readonly transformBody: CacheTransform
}

/**
 * Build the cache-marker transform the provider adapter applies (D-C1).
 *
 * `provider` depends on `core` alone, so the plan is read from the request and
 * the transform comes from this package. One closure serves both dispatcher
 * branches: a deployment that has not written a `registry.yaml` must not
 * silently lose its markers.
 * @param l0 - the L0 policy.
 * @returns the transform; identity when L0 is off or the request has no plan.
 */
function cacheTransformOf(l0: L0Policy): CacheTransform {
  return (body, request) => {
    const plan = cachePlanOf(request)
    if (l0.enabled === false || plan === undefined || plan.breakpointCount === 0) return body
    return applyOpenAi(body, plan, l0)
  }
}

/**
 * Build the one upstream environment a process dials with.
 * @param config - the deployment config, for egress controls.
 * @param l0 - the L0 policy.
 * @returns the environment.
 */
function upstreamEnvironmentOf(config: CliConfig, l0: L0Policy): UpstreamEnvironment {
  return {
    credentials: createEnvironmentCredentialResolver(),
    egress: new EgressPolicy({
      ...(config.egress?.allowlist !== undefined ? { allowlist: config.egress.allowlist } : {}),
      ...(config.egress?.allowPrivate !== undefined ? { allowPrivate: config.egress.allowPrivate } : {}),
    }),
    transformBody: cacheTransformOf(l0),
  }
}

/**
 * Resolve the endpoint facts for a route, or for the transitional shorthand.
 *
 * The route phase already picked a target, so this dials that route's own
 * endpoint, served model, headers and credential reference — never "the first
 * config entry with an upstream", which is the LiteLLM #36619 bug the design
 * survey called out. A provider's credential reference wins over the route's
 * copy of it.
 * @param registry - the registry the provider facts are read from.
 * @param route - the resolved route, or `undefined` for the `upstream` shorthand.
 * @param config - the deployment config, for the shorthand.
 * @param environment - the process-wide upstream environment.
 * @returns the endpoint, or `undefined` when there is nothing to dial.
 */
function endpointOf(
  registry: ModelRegistry,
  route: RouteDecision | undefined,
  config: CliConfig,
  environment: UpstreamEnvironment,
): EndpointFacts | undefined {
  const provider = route?.provider === undefined ? undefined : registry.getProvider(route.provider)
  const baseUrl = route === undefined ? config.upstream?.baseUrl : (provider?.baseUrl ?? route.upstream)
  if (baseUrl === undefined || baseUrl.length === 0) return undefined
  const model = route === undefined ? config.upstream?.model : route.model
  if (model === undefined) return undefined
  const credentialRef = route === undefined
    ? config.upstream?.apiKeyEnv
    : (provider?.credentialRef ?? route.credentialRef)
  return {
    baseUrl,
    model,
    ...(credentialRef !== undefined && credentialRef.length > 0 ? { credentialRef } : {}),
    ...(provider?.headers !== undefined ? { headers: provider.headers } : {}),
    egress: environment.egress,
    transformBody: environment.transformBody,
  }
}

/**
 * Write the plan into an OpenAI-compatible body (D-C1).
 *
 * The mode and TTL are resolved once from the policy and the model's declared
 * capability. `prompt_cache_options` reaches the wire in **both** implicit and
 * explicit mode when the model advertises support, because its TTL applies to
 * every breakpoint; a model without the capability gets no option field at
 * all, rather than one the provider would silently ignore.
 * @param body - the body the provider adapter assembled.
 * @param plan - the request's cache plan.
 * @param l0 - the L0 policy (including the model's capability flag).
 * @returns the body to send.
 */
function applyOpenAi(body: Record<string, unknown>, plan: CachePlanFacts, l0: L0Policy): Record<string, unknown> {
  const resolved = resolveOpenAiCache(l0, l0.supportsOptions === true)
  const result = applyOpenAiCacheFields(body, plan, {
    ...resolved,
    ...(l0.maxBreakpoints !== undefined ? { maxBreakpoints: l0.maxBreakpoints } : {}),
  })
  return result.body as Record<string, unknown>
}

/**
 * Build the Anthropic Messages passthrough (D-C1).
 *
 * The route is byte-exact by default: the caller's body is forwarded unchanged.
 * When L0 is on and the target's provider family is Anthropic, the body is
 * parsed, planned and re-serialized with `cache_control` markers — the one case
 * where the gateway deliberately changes the caller's bytes, and only because a
 * marker at the end of the stable prefix is worth real money.
 * @param registry - the registry the model resolves against.
 * @param config - the deployment config, for the transitional shorthand.
 * @param l0 - the L0 policy that decides whether a body may be re-serialized.
 * @param environment - the process-wide upstream environment.
 * @returns the passthrough the HTTP server calls.
 */
function anthropicPassthroughOf(
  registry: ModelRegistry,
  config: CliConfig,
  l0: L0Policy,
  environment: UpstreamEnvironment,
): AnthropicPassthrough {
  return async (body, headers, context) => {
    let parsed: AnthropicBody
    try {
      parsed = JSON.parse(body) as AnthropicBody
    } catch {
      throw new GatewayError('invalid_request', 'the request body is not valid JSON')
    }
    const model = typeof parsed.model === 'string' ? parsed.model : undefined
    if (model === undefined) throw new GatewayError('invalid_request', 'the request does not name a model')
    // The route phase resolved the address before the body was handed over,
    // and the body now names the **served** model id rather than the caller's
    // address — so the pair to dial travels with the call.
    // The registry is the fallback for a caller that hands the passthrough a
    // body of its own, where the model is still an address.
    const route = context?.route
      ?? registry.resolveAddress(model, { tenant: context?.scope.tenant ?? 'default' })[0]
    if (route === undefined) {
      throw new GatewayError('not_found', `model "${model}" has no Anthropic-compatible endpoint`)
    }
    const endpoint = endpointOf(registry, route, config, environment)
    if (endpoint === undefined) {
      throw new GatewayError('not_found', `model "${model}" has no Anthropic-compatible endpoint`)
    }

    let outgoing = body
    const style = cacheStyleFor(route.provider ?? 'anthropic')
    // The plan is computed once by `cacheLookup`, before `route`, and
    // handed to the adapter. Recomputing it here made chat and Messages
    // disagree on stableTokens/eligible and gave `breakpoints` two meanings.
    // The wire family is the one thing the adapter still decides, because it
    // knows the provider it is about to dial.
    const plan = context?.cachePlan
    if (l0.enabled !== false && style === 'anthropic' && plan !== undefined) {
      // The canonical request counts Anthropic system blocks as leading
      // messages; the adapter's indices address body.messages only. Translate
      // once here instead of recomputing the plan from the raw body.
      const systemBlocks = typeof parsed.system === 'string'
        ? (parsed.system.length > 0 ? 1 : 0)
        : Array.isArray(parsed.system)
          ? parsed.system.filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0).length
          : 0
      const adapterPlan: CachePlanFacts = {
        ...plan,
        style,
        targets: {
          system: plan.targets.system,
          ...(plan.targets.toolIndex !== undefined ? { toolIndex: plan.targets.toolIndex } : {}),
          ...(plan.targets.lastStableMessageIndex !== undefined
            ? { lastStableMessageIndex: plan.targets.lastStableMessageIndex - systemBlocks }
            : {}),
        },
      }
      const applied = applyAnthropicBreakpoints(parsed, adapterPlan, {
        ...(l0.ttl !== undefined ? { ttl: l0.ttl } : {}),
        ...(l0.maxBreakpoints !== undefined ? { maxBreakpoints: l0.maxBreakpoints } : {}),
      })
      if (applied.breakpoints > 0) outgoing = JSON.stringify(applied.body)
    }

    const target = credentialFromProvider(
      endpoint.credentialRef === undefined ? {} : { credentialRef: endpoint.credentialRef },
    )
    const baseHeaders: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': typeof headers['anthropic-version'] === 'string' ? headers['anthropic-version'] : '2023-06-01',
      ...(typeof headers['anthropic-beta'] === 'string' ? { 'anthropic-beta': headers['anthropic-beta'] } : {}),
      ...(endpoint.headers ?? {}),
    }
    const { headers: outbound } = await injectCredential(target, environment.credentials, baseHeaders)
    const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/messages`
    await endpoint.egress.assertAllowed(url)
    const response = await fetch(url, { method: 'POST', headers: outbound, body: outgoing })
    const responseHeaders: Record<string, string> = {}
    for (const name of ['content-type', 'request-id', 'retry-after']) {
      const value = response.headers.get(name)
      if (value !== null) responseHeaders[name] = value
    }
    const empty = async function* (): AsyncGenerator<Uint8Array> {}
    return {
      status: response.status,
      headers: responseHeaders,
      body: response.body === null ? empty() : response.body as unknown as AsyncIterable<Uint8Array>,
    }
  }
}

/**
 * Build the provider dispatch from the registry (D68, D71).
 *
 * One dispatcher is built per `(providerId, model)` and cached; a
 * different model on the same provider and upstream id is the same call, and a
 * different provider is never reused even when the served model name matches.
 * A route that carries no target falls back to the transitional `upstream`
 * shorthand, and a deployment with neither gets the in-process mock: a
 * provider with no `baseUrl` has no HTTP surface to dial, and a fresh checkout
 * serves before an operator names one.
 * @param registry - the registry the provider facts are read from.
 * @param config - the deployment config, for the transitional shorthand.
 * @param environment - the process-wide upstream environment.
 * @returns the dispatch the HTTP server calls.
 */
function dispatchOf(
  registry: ModelRegistry,
  config: CliConfig,
  environment: UpstreamEnvironment,
): UpstreamDispatch {
  const dispatchers = new Map<string, UpstreamDispatch>()
  const mock = mockDispatch()
  let shorthand: UpstreamDispatch | undefined

  /** Build the adapter for one endpoint; the credential is resolved by it. */
  const adapterFor = (endpoint: EndpointFacts): UpstreamDispatch =>
    createOpenAICompatibleDispatch({
      baseUrl: endpoint.baseUrl,
      model: endpoint.model,
      credential: {
        resolver: environment.credentials,
        ...(endpoint.credentialRef !== undefined ? { credentialRef: endpoint.credentialRef } : {}),
      },
      ...(endpoint.headers !== undefined ? { headers: endpoint.headers } : {}),
      egress: endpoint.egress,
      timeoutMs: 120_000,
      ...(endpoint.transformBody !== undefined ? { transformBody: endpoint.transformBody } : {}),
    })

  const dispatcherFor = (route: RouteDecision): UpstreamDispatch => {
    const endpoint = endpointOf(registry, route, config, environment)
    if (endpoint === undefined) return mock
    // The cache key is the design's pair (D68). The base URL joins it only
    // when no provider names the endpoint, so two unregistered routes cannot
    // collide on a shared model name.
    const key = `${route.provider ?? endpoint.baseUrl}\u0000${endpoint.model}`
    const cached = dispatchers.get(key)
    if (cached !== undefined) return cached
    const created = adapterFor(endpoint)
    dispatchers.set(key, created)
    return created
  }

  /** The transitional `upstream` shorthand, or the mock when none is set. */
  const shorthandDispatch = (): UpstreamDispatch => {
    if (shorthand !== undefined) return shorthand
    const endpoint = endpointOf(registry, undefined, config, environment)
    if (endpoint === undefined) return mock
    shorthand = adapterFor(endpoint)
    return shorthand
  }

  return async function* dispatch(request, scope, signal) {
    // A request that reached dispatch has resolved a route (the `route` phase
    // is fail-closed). A route with no target facts — an embedded caller's
    // synthetic route — keeps the shorthand behaviour rather than dialling a
    // guess.
    const route = request.route
    if (route === undefined || (route.provider === undefined && route.upstream === undefined)) {
      yield* shorthandDispatch()(request, scope, signal)
      return
    }
    yield* dispatcherFor(route)(request, scope, signal)
  }
}

/** A shared state service and the client it owns. */
interface SharedState {
  /** The service the runtime and the budget plugin reach. */
  readonly state: StateService
  /** Redis-backed cooldown deadlines, when the deployment configured Redis. */
  readonly cooldownStore: CooldownStore
  /** The same client, for the shared L1 store (D-C5). */
  readonly cache: CacheRedisLike
  /** Close the client on shutdown. */
  close(): Promise<void>
}

/**
 * Build the shared state service the config names (D59).
 *
 * Absent means process-local memory, which is right for one instance. A
 * configured Redis that cannot be reached is a **startup failure**, never a
 * fallback to memory: a data plane that silently runs alone behind a balancer
 * lets every instance spend the whole budget.
 * @param config - the loaded config.
 * @param configPath - the config path, for diagnostics.
 * @returns the service, or `undefined` when the deployment is single-instance.
 * @throws {StartupError} when the driver is missing or Redis is unreachable.
 */
async function sharedStateOf(config: CliConfig, configPath: string): Promise<SharedState | undefined> {
  const redis = config.state?.redis
  if (redis === undefined) return undefined
  // A bare `"state": { "redis": {} }` would otherwise let ioredis fall back to
  // localhost:6379 and silently share a cache the operator never named.
  const url = (redis as { url?: unknown }).url
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.state.urlMissing'),
      expected: 'state.redis.url, e.g. redis://cache:6379',
      resolvedConfig: configPath,
      next: 'set state.redis.url, or remove the state section',
    })
  }
  let Redis: (typeof import('ioredis'))['Redis']
  try {
    ({ Redis } = await import('ioredis'))
  } catch {
    throw new StartupError({
      stage: 'state',
      cause: t('cli.state.driverMissing'),
      expected: 'the ioredis package, for a shared state service',
      received: 'the import failed',
      resolvedConfig: configPath,
      next: 'pnpm add ioredis',
    })
  }
  const client = new Redis(url, {
    lazyConnect: true,
    // Bounded, so an unreachable cache is a quick, structured startup failure
    // rather than a process that hangs on ioredis's default endless retry.
    retryStrategy: (attempt: number) => (attempt > 3 ? null : Math.min(attempt * 200, 500)),
    connectTimeout: 2_000,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
  })
  try {
    // `connect()` resolves once the socket is ready, so the reachability check
    // cannot race the connection (an offline-queue-disabled client rejects any
    // command issued before `ready`).
    await client.connect()
    await client.ping()
  } catch (error) {
    client.disconnect()
    throw new StartupError({
      stage: 'state',
      cause: t('cli.state.unreachable'),
      expected: 'a reachable Redis at state.redis.url',
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: 'check state.redis.url, or remove the section to run a single instance',
    })
  }
  const prefix = redis.prefix ?? 'aifudogs'
  return {
    // `ioredis`'s `set` is an overload set that also carries a callback form,
    // so the class does not *structurally* match the minimal `RedisLike` even
    // though it implements it exactly. The cast is at this one boundary, where
    // the client is created; nothing downstream sees an `any`.
    state: createRedisStateService(client as unknown as RedisLike, prefix),
    cache: client as unknown as CacheRedisLike,
    cooldownStore: {
      get: async (targetId) => {
        const value = await client.get(`${prefix}:cooldown:${encodeURIComponent(targetId)}`)
        if (value === null) return null
        const expiresAt = Number(value)
        return Number.isFinite(expiresAt) ? expiresAt : null
      },
      set: async (targetId, expiresAt, ttlMs) => {
        await client.set(
          `${prefix}:cooldown:${encodeURIComponent(targetId)}`,
          String(expiresAt),
          'PX',
          Math.max(1, Math.ceil(ttlMs)),
        )
      },
      delete: async (targetId) => {
        await client.del(`${prefix}:cooldown:${encodeURIComponent(targetId)}`)
      },
    },
    close: async () => {
      await client.quit().catch(() => {
        client.disconnect()
      })
    },
  }
}

/** Where the console catalog snapshot is posted (D41, D60). */
export interface CatalogTarget {
  /** The control-plane API base, e.g. `http://127.0.0.1:9080/admin/api`. */
  readonly url: string
  /** The admin bearer token. */
  readonly token: string
}

/**
 * The `GatewayMetrics` options the composition root builds from deployment
 * config. Exported so a test can prove the resolved retention reaches the
 * metrics instance without starting a whole gateway.
 */
export function gatewayMetricsOptionsOf(config: CliConfig, configPath: string): {
  windowSeconds: number
  minuteBuckets: number
  hourBuckets: number
} {
  const gateConfig = consoleGatesOf(config, configPath)
  const telemetry = consoleTelemetryOf(config, configPath)
  return {
    windowSeconds: gateConfig.windowSeconds,
    minuteBuckets: telemetry.minuteBuckets,
    hourBuckets: telemetry.hourBuckets,
  }
}

/** One persisted telemetry hour, structurally shared with the control store. */
export interface TelemetryHourRow {
  /** The hour's ISO 8601 start. */
  readonly hourStart: string
  /** Per-phase counters for the hour. */
  readonly phases: Readonly<Record<string, {
    readonly entered: number
    readonly refused: number
    readonly faults: number
  }>>
  /** Cache/compression counters for the same hour, when the producer reports them. */
  readonly kpis?: {
    readonly cache?: { readonly hits: number; readonly misses: number; readonly l1Hits: number; readonly l1Misses: number }
    readonly compression?: {
      readonly requests: number
      readonly applied: number
      readonly skipped: number
      readonly degraded: number
      readonly tokensBefore: number
      readonly tokensAfter: number
    }
  }
}

/** The metrics seam the telemetry bridge needs (no silent success). */
export interface TelemetryMetrics {
  /** Fold rows loaded from the control plane into the 1d/1w windows. */
  setHourRows(rows: readonly TelemetryHourRow[]): void
  /** Take the completed hour rows accumulated since the last drain. */
  retiredHours(): TelemetryHourRow[]
  /**
   * The still-open hour, rebuilt each call, so a mid-hour restart can restore
   * counters that were never retired. Optional for test doubles.
   */
  openHourRow?(): TelemetryHourRow | undefined
}

/** Options for {@link startTelemetryBridge}. */
export interface TelemetryBridgeOptions {
  /** The metrics instance whose retired hours are published. */
  readonly metrics: TelemetryMetrics
  /** The control-plane API base and token. */
  readonly target: CatalogTarget
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch
  /** Drain interval in milliseconds; defaults to one minute. */
  readonly intervalMs?: number
}

/**
 * Connect the data plane's hour buckets to the control plane.
 *
 * Two jobs, both off the request hot path: restore the persisted hours once at
 * startup so the trailing hour and 1d/1w windows have history, then periodically
 * publish the open hour and the hours the metrics instance retired. An outage never drops a row:
 * a failed POST keeps the batch in memory and the next interval retries it, and
 * a failed startup restore is retried until it succeeds.
 * @param options - the metrics, transport and test seams.
 * @returns a stop function that clears the interval.
 */
export function startTelemetryBridge(options: TelemetryBridgeOptions): () => void {
  const httpFetch = options.fetch ?? fetch
  const base = options.target.url.replace(/\/$/, '')
  const authorization = `Bearer ${options.target.token}`
  let pending: TelemetryHourRow[] = []
  let restored = false
  let stopped = false

  const restore = async (): Promise<void> => {
    const response = await httpFetch(`${base}/admin/telemetry/hours`, { headers: { authorization } })
    if (!response.ok) throw new Error(`the control plane answered ${response.status} for /admin/telemetry/hours`)
    const body = await response.json() as { hours?: unknown }
    if (Array.isArray(body?.hours)) options.metrics.setHourRows(body.hours as TelemetryHourRow[])
  }

  const flush = async (): Promise<void> => {
    const drained = options.metrics.retiredHours()
    if (drained.length > 0) pending.push(...drained)
    // Publish the open hour too: an hour is only retired after the minute ring
    // ages out, which would leave a restart mid-hour with a blank trailing hour.
    const open = options.metrics.openHourRow?.()
    if (open !== undefined && !pending.some(row => row.hourStart === open.hourStart)) pending.push(open)
    if (stopped || pending.length === 0) return
    try {
      const response = await httpFetch(`${base}/admin/telemetry/hours`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization },
        body: JSON.stringify({ hours: pending }),
      })
      if (!response.ok) throw new Error(`the control plane answered ${response.status} for /admin/telemetry/hours`)
      pending = []
    } catch (error) {
      // The rows stay in memory; the next interval posts them again.
      diagnostic('error', {
        type: 'telemetry',
        event: 'ship-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const tick = async (): Promise<void> => {
    if (!restored) {
      try {
        await restore()
        restored = true
      } catch (error) {
        diagnostic('error', {
          type: 'telemetry',
          event: 'restore-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    await flush()
  }

  void tick()
  const timer = setInterval(() => { void tick() }, options.intervalMs ?? 60_000)
  timer.unref?.()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/** How often the data plane republishes request-path telemetry for the console. */
export const LIVE_TELEMETRY_INTERVAL_MS = 5_000

/** Options for {@link startLiveTelemetryPublisher}. */
export interface LiveTelemetryPublisherOptions {
  /** The control-plane API base and token (the same one the catalog uses). */
  readonly target: CatalogTarget
  /** Pull the current in-memory counters; called only off the request path. */
  readonly snapshot: () => unknown
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch
  /** Publish interval in milliseconds; defaults to five seconds. */
  readonly intervalMs?: number
}

/**
 * Publish the data plane's live telemetry snapshot to the control plane.
 *
 * The 30 s catalog report carries the same counters for durability and for
 * older consoles, but a gate panel that waits for it is up to 30 s stale. This
 * loop ships only the small telemetry object on a short interval; the control
 * plane fans it out as `telemetry.updated` so open consoles update without a
 * full refetch. A failed POST is logged and the next tick republishes — no
 * batch to buffer, because the snapshot is current at publish time.
 * @param options - the snapshot, transport and test seams.
 * @returns a stop function that clears the interval.
 */
export function startLiveTelemetryPublisher(options: LiveTelemetryPublisherOptions): () => void {
  const httpFetch = options.fetch ?? fetch
  const url = `${options.target.url.replace(/\/$/, '')}/admin/telemetry/live`
  const authorization = `Bearer ${options.target.token}`
  let stopped = false

  const publish = async (): Promise<void> => {
    if (stopped) return
    try {
      const response = await httpFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization },
        body: JSON.stringify({ telemetry: options.snapshot() }),
      })
      if (!response.ok) throw new Error(`the control plane answered ${response.status} for /admin/telemetry/live`)
    } catch (error) {
      diagnostic('error', {
        type: 'telemetry',
        event: 'live-publish-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  void publish()
  const timer = setInterval(() => { void publish() }, options.intervalMs ?? LIVE_TELEMETRY_INTERVAL_MS)
  timer.unref?.()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/** The options {@link startGateway} accepts. */
export interface StartOptions {
  /** The config. */
  readonly config: CliConfig
  /** The config path, for diagnostics. */
  readonly configPath: string
  /**
   * The registry path to read instead of `registry.yaml` beside the config.
   *
   * A relative path resolves against the working directory, exactly like
   * `--config`. When the deployment runs both planes this one path feeds the
   * data plane and the embedded control plane, so they cannot disagree.
   */
  readonly registryPath?: string
  /**
   * The model descriptors to serve (D69).
   *
   * Defaults to `registry.yaml` beside the config, and to the built-in mock
   * when that file is absent. A test or an embedding caller that already holds
   * descriptors injects them here rather than writing a file.
   */
  readonly models?: readonly ModelDescriptor[]
  /**
   * The providers the injected descriptors name (D71).
   *
   * Defaults to the ones `registry.yaml` declares, so a caller that only
   * overrides the models keeps the file's endpoints.
   */
  readonly providers?: readonly ModelProvider[]
  /** Override the host. */
  readonly host?: string
  /** Override the port. */
  readonly port?: number
  /**
   * The state service the budget counters live in.
   *
   * Defaults to the in-process store; a cluster supplies the Redis-backed one
   * so every instance draws on the same counters. Tests inject it directly.
   */
  readonly state?: StateService
  /**
   * The retired HA change channel.
   *
   * It reloaded an HMAC-signed budget snapshot from a source. The bundle's
   * `budget` section is the only budget path now, so supplying this is a named
   * startup refusal rather than an inert option. The type is
   * `unknown` because the channel's own contract is gone with it.
   */
  readonly budgetChannel?: unknown
  /**
   * Where to publish the console's catalog snapshot.
   *
   * Usage shipping is the transport when enabled, but an embedded control
   * plane supplies this even with usage shipping disabled: the console's
   * plugin and gate-line views must reflect the runtime that is actually
   * serving, not the last report from a previous process.
   */
  readonly catalogTarget?: CatalogTarget
  /**
   * Which plane {@link runServe} starts.
   *
   * `undefined` starts both: the embedded control plane first, then the data
   * plane wired to it (D-C09-1). `data-plane` is the pre-decision behaviour.
   */
  readonly only?: 'data-plane' | 'control-plane'
  /** Whether to open the console after a successful start (`admin`). */
  readonly open?: boolean
  /**
   * Force-prune gateway bundle versions outside the retention window before
   * dev auto-sign. Normally a validated version outside the window blocks the
   * publish (`retention_conflict`); this explicit flag discards it, with an
   * attributed `config.bundle-prune` audit entry, so startup can proceed.
   */
  readonly forcePruneBundles?: boolean
  /**
   * Receives the audit chain the data plane opens, for the console's egress
   * search.
   *
   * The embedded control plane starts first and holds a lazy accessor, so this
   * is how the composition root hands it the chain once the data plane has
   * opened it. Called only when the audit chain is enabled; a deployment with
   * `audit.enabled: false` leaves the screen's named not-configured state.
   */
  readonly onAuditChain?: (source: EgressChainSource) => void
  /**
   * Receives the guardrail pack's runtime merge once the composition exists.
   * The embedded control plane starts first, so its API holds a forwarding
   * callback until the data plane registers the real seam.
   */
  readonly onGuardrailRulesReady?: (apply: (rules: readonly GuardrailCustomRule[], policy: GuardrailPolicy) => void) => void
  /**
   * Receives the price-document reader once the data plane owns a catalog.
   *
   * The embedded control plane starts first and holds a forwarding reader, so
   * this is how the composition root installs the one that reads its bytes.
   */
  readonly onPriceSourceDocumentReady?: (reader: PriceSourceDocumentReader) => void
  /**
   * The embedded control plane's effective pricing settings.
   *
   * Budget admission prices candidate models before the route runs, in the
   * reporting currency the console has in force. `serve` wires this to the
   * control plane; a standalone data plane falls back to the config seed.
   */
  readonly pricingSettings?: (orgId: string) => Promise<EffectivePricingSettings>
}

/**
 * Wire a data-plane config to the control plane `serve` just started (D-C09-1).
 *
 * The rule is "derive, or refuse": a section the deployment did not name is
 * filled from the running control plane; a section that names a *different*
 * control plane is a startup failure, because two truths are worse than a
 * visible gap. A local policy bundle is refused for the same reason: the
 * embedded control plane is the policy source in this shape.
 * @param config - the deployment config.
 * @param control - the running control plane.
 * @param configPath - for diagnostics.
 * @returns the config the data plane starts with.
 * @throws {StartupError} when the deployment names a different control plane.
 */
export function withEmbeddedControlPlane(
  config: CliConfig,
  control: RunningControlPlane,
  configPath: string,
): CliConfig {
  // A deployment that still names a retired channel is refused here as well as
  // in `startGateway`, so no caller gets a config that only *looks* configured.
  refuseRemovedConfigKeys(config, configPath)
  const conflict = (section: string, configured: string): StartupError => new StartupError({
    stage: 'config',
    cause: t('cli.serve.conflict', { local: control.base, section, configured }),
    path: configPath,
    expected: `the embedded control plane at ${control.base}`,
    received: configured,
    resolvedConfig: configPath,
    next: 'aifudogs serve --only data-plane',
  })

  // Policy and budget distribution are bundle sections. The signed envelope is
  // the one source in this shape, so nothing is derived for them here; a
  // deployment that still carries the retired channels is refused by
  // `refuseRemovedConfigKeys()` before either plane serves.

  const derived = deriveUsageShip(config, control.base, control.adminToken)
  if (derived.foreignUrl !== undefined) throw conflict('usageShip.url', derived.foreignUrl)
  const usageShip = derived.config.usageShip

  // The signed gateway config bundle. Only `dev` auto-signs, so only
  // the embedded dev control plane can hand its data plane a client. Test/prod
  // never derive one: the bootstrap file names `gatewayBundle` explicitly.
  const bundleStreamUrl = `${control.base}${GATEWAY_BUNDLE_STREAM_PATH}`
  const bundleBaseOf = (url: string): string => {
    const trimmed = url.replace(/\/+$/, '')
    return trimmed.endsWith(GATEWAY_BUNDLE_STREAM_PATH)
      ? trimmed.slice(0, -GATEWAY_BUNDLE_STREAM_PATH.length)
      : trimmed
  }
  const existingBundle = config.gatewayBundle
  if (existingBundle !== undefined && bundleBaseOf(existingBundle.url) !== bundleBaseOf(bundleStreamUrl)) {
    throw conflict('gatewayBundle.url', existingBundle.url)
  }
  // The generated client carries transport only: `GatewayBundleConfig` has no
  // `publicKeys`, `kid` or `instanceId` in the six-key schema, so the shape is
  // pinned locally until the config type catches up (reported to the owner).
  const gatewayBundle: GatewayBundleConfig | undefined = existingBundle ?? (
    config.deployEnv === 'dev' && control.configBundlePublicKey !== undefined
      ? { url: bundleStreamUrl, token: control.adminToken } as unknown as GatewayBundleConfig
      : undefined
  )

  // The embedded dev control plane generated its config-bundle signing key in
  // this very process, so its public half is injected into the schema's one pin
  // home: `controlPlane.config.publicKeys` (in memory, never a file). It is
  // never written into `gatewayBundle` — a bundle-local pin would be a second
  // trust root that a rotation cannot see.
  let controlPlane = (config as Record<string, unknown>)['controlPlane']
  if (control.configBundlePublicKey !== undefined) {
    const kid = control.configBundleKid ?? DEV_CONFIG_KEY_ID
    const section = isRecord(controlPlane) && isRecord(controlPlane['config']) ? controlPlane['config'] : {}
    const pins = isRecord(section['publicKeys']) ? section['publicKeys'] : {}
    if (pins[kid] === undefined) {
      controlPlane = {
        ...(isRecord(controlPlane) ? controlPlane : {}),
        config: {
          ...section,
          kid: section['kid'] ?? kid,
          publicKeys: { ...pins, [kid]: control.configBundlePublicKey },
        },
      }
    }
  }

  return {
    ...config,
    ...(usageShip !== undefined ? { usageShip } : {}),
    ...(gatewayBundle !== undefined ? { gatewayBundle } : {}),
    ...(controlPlane !== undefined ? { controlPlane } : {}),
  }
}

/**
 * A cheap over-estimate of a record's wire size, for the deferred buffer's
 * byte budget. The canonical serialisation happens once in the background
 * writer; doing it again here would put CPU back on the request path.
 */
function auditRecordBytes(record: AuditRecord): number {
  const metadata = JSON.stringify(record.event.metadata ?? {})
  return 512
    + 2 * (record.event.input?.length ?? 0)
    + 2 * (record.event.output?.length ?? 0)
    + 2 * metadata.length
}

/** One resource a failed startup must release, in the order it was acquired. */
interface StartupCleanup {
  /** A short name for the unwind log line. */
  readonly name: string
  /** Release the resource; must tolerate being called after a partial start. */
  readonly run: () => Promise<void> | void
}

/**
 * Release everything a failed startup acquired, most recent first.
 *
 * A startup failure throws instead of returning a handle, so `dispose()` never
 * runs. Every resource that outlives the call — a reconnect loop, a refresh
 * timer, a signal listener, an open database, a ledger writer — is registered
 * when it starts, and this runs the stack. One failing release must not strand
 * the rest, so each is contained and reported.
 * @param cleanups - the stack, oldest first; consumed.
 */
async function unwindStarted(cleanups: StartupCleanup[]): Promise<void> {
  while (cleanups.length > 0) {
    const step = cleanups.pop()!
    try {
      await step.run()
    } catch (error) {
      diagnostic('error', {
        type: 'startup',
        event: 'unwind-failed',
        step: step.name,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/**
 * Start a gateway from configuration.
 * @param options - the config and listen overrides.
 * @returns the running gateway.
 * @throws {StartupError} with structured diagnostics.
 */
export async function startGateway(options: StartOptions): Promise<RunningGateway> {
  const cleanups: StartupCleanup[] = []
  try {
    return await startGatewayInner(options, cleanups)
  } catch (error) {
    // Any throw after the first background start must not leave it running
    // The caller never receives a handle to dispose.
    await unwindStarted(cleanups)
    throw error
  }
}

/**
 * The retry policy table is a startup fact. `retryPolicies` allocates a
 * fresh table on every call, so rebuilding it per failover candidate was a
 * per-request cost; this factory computes it once. The two things that really
 * vary per call are explicit parameters: `route` (which route the retry event
 * is attributed to — `request.route` for the plain wrapper, the candidate for
 * a failover attempt) and `forCandidate` (a failover candidate carries
 * `enabled: false` when retries are off; the plain wrapper never builds retry
 * options in that case). One factory therefore serves every upstream path.
 */
export function retryOptionsFactory(
  retrySettings: RetryConfig | undefined,
  onRetry: (event: RetryEvent, route?: RouteDecision) => void | Promise<void>,
): (route: RouteDecision | undefined, signal: AbortSignal | undefined, forCandidate: boolean) => RetryDispatchOptions {
  const policies = retryPolicies({
    ...(retrySettings?.attempts !== undefined ? { attempts: retrySettings.attempts } : {}),
    ...(retrySettings?.classes !== undefined ? { classes: retrySettings.classes } : {}),
  })
  const totalTimeoutMs = retrySettings?.totalTimeoutMs ?? DEFAULT_RETRY_TOTAL_TIMEOUT_MS
  const maxRetryAfterMs = retrySettings?.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
  return (route, signal, forCandidate) => ({
    ...(forCandidate && retrySettings?.enabled === false ? { enabled: false } : {}),
    policies,
    totalTimeoutMs,
    maxRetryAfterMs,
    ...(signal !== undefined ? { signal } : {}),
    onRetry: event => onRetry(event, route),
  })
}

/** One structured line of loader status; startup and on-demand, never per request. */
export function logPriceSourceStatus(source: CatalogPriceSource, event: string): void {
  const status = source.status()
  // Both counts come from the same catalog, so the line cannot say
  // `models: 0, prices: 2`: a status that omits `skus` (no active document
  // recorded yet) still reports the models the acquired catalog carries.
  const models = source.current()?.models ?? []
  let prices = 0
  for (const model of models) {
    for (const card of model.cards) {
      for (const sku of Object.values(card.skus)) {
        for (const [field, value] of Object.entries(sku)) {
          if (field === 'tiers' || field === 'currency') continue
          if (typeof value === 'number') prices += 1
        }
      }
    }
  }
  diagnostic('info', {
    type: 'catalog',
    event,
    source: status.id,
    kind: status.kind,
    version: status.version,
    delivery: status.delivery,
    state: status.state,
    models: models.length,
    prices,
    skipped: status.skipped ?? 0,
    ...(status.digest === undefined ? {} : { digest: status.digest }),
    ...(status.lastError === undefined ? {} : { lastError: status.lastError }),
  })
}

/**
 * The one server-side read of a price catalog document.
 *
 * The composition root owns the acquired bytes, so this reader only reports
 * what is already in memory: it never fetches, never invents prices and never
 * publishes. Selection is checked here as well as in the store, so a stale
 * selection cannot read another source's bytes. Provenance comes from the
 * source's own status; its ETag (`revision`) is a transport revision and is
 * deliberately never used as `digest`.
 *
 * `catalog()` is the bundle-first authority, used only when no declared source
 * owns the id (a bundle-mode deployment has no second acquisition clock). A
 * declared source always reports its own acquired document, so a Price sources
 * table or inline editor never shows the authority under that source's name.
 */
export function priceSourceDocumentReaderOf(options: {
  readonly sourceId: string
  readonly currency?: string
  /** Every declared source, keyed by id, so non-default sources have documents too. */
  readonly sources?: ReadonlyMap<string, Pick<CatalogPriceSource, 'status' | 'current' | 'refresh'>>
  readonly catalog: () => PriceCatalog | undefined
  /** Lets the composition root log a source acquired after startup. */
  readonly onAcquired?: (sourceId: string) => void
}): PriceSourceDocumentReader {
  const documentCurrencyOf = (value: string | undefined): GatewayCurrency => {
    if (value === undefined || value === 'CNY' || value === 'USD') return value ?? 'USD'
    throw new Error(`price source "${options.sourceId}" declares unsupported currency "${value}"`)
  }
  // Acquisition is attempted at most once per source: a failed website fetch
  // must not turn every console poll or sync into a new 30 s timeout.
  const ensured = new Set<string>()
  return {
    async ensure(sourceId: string) {
      if (ensured.has(sourceId)) return
      ensured.add(sourceId)
      const source = options.sources?.get(sourceId)
      const status = source?.status()
      if (status !== undefined && (status.delivery === 'live' || status.delivery === 'cache')) return
      await source?.refresh()
      options.onAcquired?.(sourceId)
    },
    async read(sourceId: string) {
      const source = options.sources?.get(sourceId)
      const status = source?.status()
      // Only acquired bytes are a document. The bundled seed is a fallback for
      // the selected id, never an acquisition of a declared source. A source
      // acquired for metadata only is a document even when it is not selected.
      if (status !== undefined && status.delivery !== 'live' && status.delivery !== 'cache') return undefined
      const selected = sourceId === options.sourceId
      // A declared source owns its document even when it is the config default;
      // the authority is the fallback for the id no source acquired. Otherwise
      // a stale config selection makes the console read the bundle's card
      // instead of that source's real catalog (e.g. local-dev showing 0/0).
      const catalog = source === undefined && selected ? options.catalog() : source?.current()
      if (catalog === undefined) return undefined
      return {
        sourceId,
        currency: documentCurrencyOf(selected ? options.currency ?? status?.currency : status?.currency),
        catalog,
        ...(status?.version === undefined ? {} : { version: status.version }),
        ...(status?.digest === undefined ? {} : { digest: status.digest }),
        ...(status?.fetchedAt === undefined ? {} : { fetchedAt: status.fetchedAt }),
      }
    },
  }
}

/**
 * A late-bound reader for the embedded control plane.
 *
 * `runServe` starts the control plane before the data plane acquires its
 * catalog, so the admin routes hold a forwarder until `startGateway` installs
 * the reader backed by the real source.
 */
function lateBoundPriceSourceDocumentReader(): {
  readonly reader: PriceSourceDocumentReader
  readonly install: (reader: PriceSourceDocumentReader) => void
} {
  let installed: PriceSourceDocumentReader | undefined
  return {
    reader: {
      async read(sourceId: string) {
        return await installed?.read(sourceId)
      },
      async ensure(sourceId: string) {
        await installed?.ensure?.(sourceId)
      },
    },
    install(reader: PriceSourceDocumentReader): void {
      installed = reader
    },
  }
}

/**
 * The startup body, with the resource stack the wrapper unwinds on failure.
 * @param options - the config and listen overrides.
 * @param cleanups - where each started resource registers its release.
 * @returns the running gateway.
 */
async function startGatewayInner(
  options: StartOptions,
  cleanups: StartupCleanup[],
): Promise<RunningGateway> {
  const { configPath } = options
  const startedAt = Date.now()
  // The retired per-artifact channels are refused before anything else reads
  // the config: an operator who still configured an HMAC secret or a registry
  // stream must see why it no longer has an effect.
  refuseRemovedConfigKeys(options.config, configPath)
  // A staged `deploymentConfig` from the last installed bundle merges into the
  // bootstrap config before any resolver reads it. Bootstrap keys in
  // the staged document are a named startup failure, never a silent ignore.
  const config = await mergeStagedDeploymentConfig(options.config, configPath)
  const bundleMode = config.gatewayBundle !== undefined
  const host = options.host ?? config.host ?? '127.0.0.1'
  // `deployEnv: dev` is loopback-only on every listener, including a
  // data-plane-only process that never starts the control plane. The control
  // plane validates its own listener separately (it can bind a different host).
  validateDeployEnvListener(config, host, configPath)
  const port = options.port ?? config.port ?? DEFAULT_PORT
  /** Register a release for a resource that outlives this call. */
  const defer = (name: string, run: () => Promise<void> | void): void => {
    cleanups.push({ name, run })
  }
  // D69/D70/D71: models and their providers are a registry fact. The registry
  // file beside the config is read before anything binds; a malformed one is a
  // startup failure, and a descriptor the validator rejects — including a
  // target that names an undeclared provider — leaves the previous generation
  // intact.
  const registryPaths = resolvePaths(config, configPath)
  const registryFile = loadRegistry(options.registryPath ?? registryPaths.registry, {
    // A registry the operator named — by flag or by `modelRegistry.seed` — must
    // exist. Only the default `registry.yaml` may be absent, so a fresh
    // checkout still serves the built-in mock.
    required: options.registryPath !== undefined || registryPaths.registryRequired,
  })
  const providers = options.providers ?? registryFile.providers
  const registry = new ModelRegistry([], { providers })
  const bundle = options.models ?? registryFile.models
  applyRegistry(registry, bundle, registryFile.path, providers, registryFile.virtualModels)
  // D68 transitional: a deployment that still names one model with the
  // `upstream` shorthand (no registry.yaml, no injected descriptors) gets that
  // model registered, so the `route` phase can resolve it. This is the same
  // fallback `doctor` reports; it disappears when every deployment ships a
  // registry.yaml.
  if (
    options.models === undefined
    && !registryFile.found
    && config.upstream !== undefined
    && registry.get(config.upstream.model) === undefined
  ) {
    registry.registerProvider({
      id: 'local',
      protocol: 'openai',
      baseUrl: config.upstream.baseUrl,
      ...(config.upstream.apiKeyEnv !== undefined ? { credentialRef: config.upstream.apiKeyEnv } : {}),
    })
    registry.register({
      id: config.upstream.model,
      capabilities: ['chat'],
      tiers: ['balanced'],
      targets: [{ provider: 'local', weight: 1 }],
    })
  }
  // The registry generation is a bundle section (`modelRegistry`), installed
  // below through `RegistryBundleInstaller.installVerified`. The separate signed
  // registry stream and its pin are retired with the registry signing key
  // There is no second registry distribution path here.
  // D-BILL-1/D-BILL-2: the catalog is a real price source. The bundled data is
  // the offline seed; a configured refresh runs in the background, so an
  // unreachable remote never delays the listener.
  const catalogConfig = config.pricing?.catalog
  const { sources: declaredSources } = priceSourcesOf(config)
  const selectedDef = declaredSources.find(def => def.selected)
  const catalogSources: CatalogPriceSource[] = []
  let catalogSource: CatalogPriceSource | undefined
  /** The authoritative rate card installed from the bundle's priceCatalog section. */
  let bundleCatalog: PriceCatalog | undefined
  /** The owning source id carried by that verified bundle section, when present. */
  let bundleCatalogSourceId: string | undefined
  let catalogTimer: NodeJS.Timeout | undefined
  let onCatalogSighup: (() => void) | undefined
  // With the bundle authoritative there is no second price clock: no feed
  // fetch, no refresh timer and no SIGHUP listener.
  if (catalogConfig?.enabled !== false) {
    const defaultCachePath = resolve(`${resolvePaths(config, configPath).dataDir}/price-catalog.json`)
    for (const def of declaredSources) {
      // Every declaration is acquired once at startup, including a website
      // that is not the default: the Price sources table needs real models,
      // prices and a last-update. Only the selected catalog bills. A
      // non-default source gets its own cache so it never reads the selected
      // source's last-known-good document, and it has no refresh timer.
      const independentCache = resolve(dirname(defaultCachePath), `price-catalog-${def.id}.json`)
      const cachePath = resolve(def.cachePath ?? catalogConfig?.cachePath
        ?? (def.selected ? defaultCachePath : independentCache))
      const source = new CatalogPriceSource({
        id: def.id,
        kind: def.kind,
        selected: def.selected,
        acquire: true,
        loader: def.loader,
        currency: def.currency,
        cache: new FilePriceCatalogCache(cachePath),
        ...(def.website !== undefined ? { website: def.website } : {}),
        ...(def.path !== undefined ? { path: def.path } : {}),
        ...(def.file !== undefined ? { file: resolve(dirname(configPath), def.file) } : {}),
        ...(def.kind === 'registry'
          ? { catalogLoader: registryCatalogLoaderOf(registry.all, registry.generation) }
          : {}),
        ...(def.sha256 !== undefined ? { sha256: def.sha256 } : {}),
        ...(def.timeoutMs !== undefined
          ? { timeoutMs: def.timeoutMs }
          : catalogConfig?.timeoutMs !== undefined ? { timeoutMs: catalogConfig.timeoutMs } : {}),
        onError: error => diagnostic('error', {
          type: 'catalog',
          source: def.id,
          event: 'refresh-failed',
          message: error instanceof Error ? error.message : String(error),
        }),
      })
      catalogSources.push(source)
      if (def.selected) catalogSource = source
    }
    await Promise.all(catalogSources.map(source => source.start()))
    for (const source of catalogSources) logPriceSourceStatus(source, 'started')
    const refresh = catalogSource === undefined ? undefined : selectedDef?.refresh ?? catalogConfig?.refresh
    if (refresh === 'startup' || refresh === 'interval') {
      const selected = catalogSource
      if (selected !== undefined) void selected.refresh().then(() => logPriceSourceStatus(selected, 'acquired'))
    }
    // Metadata-only acquisition: a non-default source is fetched/read once at
    // startup so its counts and last update are real, but it never becomes a
    // second billing clock (no interval, no SIGHUP, no authority).
    for (const source of catalogSources) {
      if (source !== catalogSource) void source.refresh().then(() => logPriceSourceStatus(source, 'acquired'))
    }
    if (refresh === 'interval') {
      catalogTimer = setInterval(
        () => { void catalogSource?.refresh() },
        Math.max(300, selectedDef?.intervalSec ?? catalogConfig?.intervalSec ?? 21_600) * 1_000,
      )
      catalogTimer.unref()
    }
    if (refresh === 'manual') {
      onCatalogSighup = () => { void catalogSource?.refresh() }
      process.on('SIGHUP', onCatalogSighup)
    }
    defer('price-catalog', () => {
      if (catalogTimer !== undefined) {
        clearInterval(catalogTimer)
        catalogTimer = undefined
      }
      if (onCatalogSighup !== undefined) {
        process.off('SIGHUP', onCatalogSighup)
        onCatalogSighup = undefined
      }
    })
  }

  /** The price authority a served SKU declares (D-BILL-1). */
  /**
   * The price facts of the current generation: the SKU→authority map and the
   * registry's card, built once per (registry generation, catalog) pair.
   */
  const priceSnapshots = new PriceSnapshotCache()
  const currentCatalog = (): PriceCatalog | undefined => bundleCatalog ?? catalogSource?.current()
  // Hand the admin routes the one read of the bytes acquired above. In bundle
  // mode there is no `catalogSource`; `currentCatalog()` still hands them the
  // installed `bundleCatalog` when a source is selected.
  options.onPriceSourceDocumentReady?.(priceSourceDocumentReaderOf({
    sourceId: selectedDef?.id ?? 'seed',
    ...(selectedDef?.currency === undefined ? {} : { currency: selectedDef.currency }),
    sources: new Map(catalogSources.map(source => [source.status().id, source])),
    catalog: currentCatalog,
    onAcquired: sourceId => {
      const source = catalogSources.find(entry => entry.status().id === sourceId)
      if (source !== undefined) logPriceSourceStatus(source, 'acquired-on-demand')
    },
  }))
  const priceSnapshotOf = (): PriceSnapshot =>
    priceSnapshots.for(registry.generation, currentCatalog(), config, registry.all)

  /** The authority a served SKU declares (D-BILL-1). */
  const priceSourceOf = (sku: string): PriceAuthority =>
    priceSnapshotOf().authorities.get(sku) ?? 'catalog'

  /** Resolve the billed card and its owning source through one effective path. */
  const effectivePriceOf = (sku: string, at: Date) => resolveEffectivePrice(
    sku,
    at,
    priceSnapshotOf(),
    currentCatalog(),
    bundleMode ? bundleCatalogSourceId : selectedDef?.id,
    bundleMode || selectedDef?.kind !== 'registry' ? undefined : selectedDef.id,
  )

  /** Resolve one SKU's card at an instant, honoring its declared authority. */
  const rateFor = (sku: string, at: Date): RateCard | undefined => effectivePriceOf(sku, at).card

  // The posted-price multipliers are one deployment fact. The pre-flight
  // reservation and the billed `complete` phase must apply the same ones, or a
  // budget admits against a price the ledger never charges.
  const pricingOverrides: PricingOverrides = {
    ...(config.pricing?.serviceTier !== undefined ? { serviceTier: config.pricing.serviceTier } : {}),
    ...(config.pricing?.contractDiscount !== undefined ? { contractDiscount: config.pricing.contractDiscount } : {}),
    ...(config.pricing?.tenantDiscount !== undefined ? { tenantDiscount: config.pricing.tenantDiscount } : {}),
  }

  /**
   * The effective card the console reports: one entry per served SKU, selected
   * from its declared authority at the report instant.
   */
  const currentRateCard = (at = new Date()): RateCard | undefined => {
    const skus: Record<string, SkuRate> = {}
    for (const model of registry.all) {
      for (const target of model.targets) {
        const sku = skuId({ provider: target.provider, model: target.model ?? model.id })
        const card = rateFor(sku, at)
        const rate = card?.skus[sku]
        if (rate !== undefined) skus[sku] = rate
      }
    }
    if (Object.keys(skus).length === 0) return undefined
    const sorted = Object.entries(skus).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    const canonical = JSON.stringify(Object.fromEntries(sorted))
    const version = `effective-${createHash('sha256').update(canonical).digest('hex').slice(0, 12)}`
    return {
      version,
      validFrom: config.pricing?.validFrom ?? '1970-01-01T00:00:00Z',
      skus,
    }
  }

  /**
   * The effective owning source for each model's console-visible SKU.
   *
   * A model may declare several targets and only a later one may be priced, so
   * the report walks targets in order and keeps the first one that resolves to
   * a real card. Nothing is invented for an unpriced model.
   */
  const currentModelPriceSourceIds = (at = new Date()): ReadonlyMap<string, string> => {
    const ids = new Map<string, string>()
    for (const model of registry.all) {
      for (const target of model.targets) {
        const sku = skuId({ provider: target.provider, model: target.model ?? model.id })
        const effective = effectivePriceOf(sku, at)
        if (effective.sourceId === undefined || effective.card?.skus[sku] === undefined) continue
        ids.set(model.id, effective.sourceId)
        break
      }
    }
    return ids
  }
  // The state service is shared or process-local. A deployment that
  // names a Redis gets it before anything else binds, so a two-instance
  // rollout never runs for a moment with per-instance counters.
  const shared = options.state === undefined ? await sharedStateOf(config, configPath) : undefined
  if (shared !== undefined) defer('shared-state', () => shared.close())
  // D72: one opt-in probe group is shared by /readyz and the route phase. Its
  // short TTL prevents request routing from probing on every request.
  const upstreamProbes = createUpstreamProbes(
    registry.allProviders.flatMap(provider => provider.probe?.enabled === true && provider.baseUrl !== undefined
      ? [{
        id: provider.id,
        baseUrl: provider.baseUrl,
        ...(provider.probe.healthPath !== undefined ? { healthPath: provider.probe.healthPath } : {}),
        ...(provider.probe.required !== undefined ? { required: provider.probe.required } : {}),
        ...(provider.probe.timeoutMs !== undefined ? { timeoutMs: provider.probe.timeoutMs } : {}),
        ...(provider.headers !== undefined ? { headers: provider.headers } : {}),
      }]
      : []),
    { ttlMs: 1_000 },
  )
  // Redis shares absolute cooldown deadlines between data-plane instances;
  // single-process deployments use the in-memory store.
  const cooldown = new TargetCooldown(shared?.cooldownStore === undefined ? {} : { store: shared.cooldownStore })

  // Budget admission and the route phase must resolve the same eligible set:
  // visibility, residency, capability, entitlement, readiness and cooldown all
  // narrow a virtual model's ring. VM round-robin stays inside `routePlugin`,
  // so a pre-flight estimate never advances the router's counter.
  const routeOptions: RoutePluginOptions = {
    registry,
    isTargetReady: async (route) => {
      const observation = (await upstreamProbes.probe()).find(result => result.id === route.provider)
      return observation === undefined || observation.state === 'skipped' || observation.state === 'ready'
    },
    selectCandidates: async (candidates) => {
      const keyed = candidates.map(route => ({
        route,
        id: route.targetId ?? cooldownTargetId(route.provider ?? 'unknown', route.model),
      }))
      return (await cooldown.selectable(keyed)).map(candidate => candidate.route)
    },
  }

  // Metrics are always recorded; the span log and the in-process alerts
  // are opt-in because both have a cost a single request does not.
  // D-C10-8: the console's rolling window and retention are deployment knobs,
  // resolved once and handed to the same metrics instance the server renders.
  const metrics = new GatewayMetrics(undefined, gatewayMetricsOptionsOf(config, configPath))
  // Structured logging: one canonical record, one bounded queue
  // per sink, no logging I/O on a request fiber. Sink lifecycle is registered
  // and awaited here — never a fire-and-forget `ctx.effect()`.
  // The shared factory resolves `deploymentConfig.logging` for both listeners.
  const logger = createRuntimeLogger(config, {
    metrics: {
      droppedTotal: ({ sink, reason }) => metrics.logDropped(sink, reason),
      queueBytes: (sink, bytes) => metrics.logQueueBytes(sink, bytes),
      sinkErrors: sink => metrics.logSinkError(sink),
      flushMs: (sink, ms) => metrics.logFlush(sink, ms),
    },
  })
  installDiagnostics(logger)

  // One error sink for the whole process. The runtime reports contained
  // plugin failures here; the background audit exporter uses the same sink so
  // an export failure is attributed, counted and alerted like any other fault
  // instead of vanishing into a bare console.error. Its console half now goes
  // through the facade (no console call on the request path).
  const runtimeErrorSink = createCompositeErrorSink(
    {
      report: report => logger.emit({
        level: 'error',
        type: 'plugin_error',
        component: 'gateway.plugin',
        event: 'plugin.failed',
        requestId: report.requestId,
        plugin: report.plugin,
        phase: report.phase,
        policy: report.policy,
        data: { error: normalizeError(report.error), at: report.at },
      }),
    },
    { report: report => metrics.pluginFailed(report) },
  )
  // The embedded control plane supplies `catalogTarget`; a standalone data
  // plane posts through the same shipping transport it reports its catalog on.
  // With neither, there is no control plane to persist hours to and the bridge
  // stays off — the in-memory hour bucket still serves 1h windows.
  const telemetryTarget = options.catalogTarget ?? usageShipConfig(config, configPath)
  if (telemetryTarget !== undefined) {
    defer('telemetry-bridge', startTelemetryBridge({ metrics, target: telemetryTarget }))
  }
  const spansConfig = config.observability?.spans
  const spanExporter = spansConfig !== undefined && spansConfig.enabled !== false
    ? new JsonlSpanExporter({ path: resolve(spansConfig.path ?? `${resolvePaths(config, configPath).dataDir}/spans.jsonl`) })
    : undefined
  if (spanExporter !== undefined) defer('span-exporter', () => spanExporter.close())

  // Identity composition lives in `identity-stack.ts`. It runs before the
  // bundle channel so the control-plane-fed identity exists for the
  // `accessPolicy` callback; the effective listener host rides in `config.host`
  // because the dev-key family is refused on a non-loopback listener. The
  // signed bundle is the identity source when no local credential family exists.
  const identityStack = await identityStackOf({ ...config, host }, configPath)

  // One seam owns the guardrail's lifecycle — the file policy, the compiled
  // detector pack, the live policy a signed bundle installs, the inert-category
  // report, the plugin options and the catalog projection.
  //
  // It is created here, before the bundle channel, because it compiles the pack:
  // a bundle that installs during `remoteBundle.start()` must meet a compiled
  // pack, not an undefined category set.
  const guardrail = composeGuardrail(config, configPath, metrics, diagnostic)
  options.onGuardrailRulesReady?.((rules, policy) => guardrail.applyGuardrailRules(rules, policy))

  // The bundle's `accessPolicy` section is the policy source. The legacy local
  // bundle and the HMAC-pushed policy stream are gone, so there is
  // no per-artifact source to resolve here.
  let authorize: Authorizer | undefined
  /** The generation-pinned policy installed from the bundle's accessPolicy section. */
  let bundleAuthorizer: PinnedBundleAuthorizer | undefined
  /** The policy-bundle revision carried by the serving accessPolicy section. */
  let installedPolicyVersion: number | undefined

  // A startup failure after a background loop begins must unwind what it
  // started: startGateway() throws instead of returning a handle, so dispose()
  // never runs and the loop (and its timers/listeners) would outlive the call.
  // The stack is owned by the wrapper; each acquisition below registers itself.
  // The org *constraint* on an incoming identity bundle is only present when
  // the deployment names one (`accessPolicy.org`); `orgOf()`'s `default` must
  // not turn an unconstrained data plane into a constrained one by
  // drift. Absent still means "accept the bundle's own org".
  const namedOrg = config.accessPolicy?.org
  const expectedOrg = typeof namedOrg === 'string' && namedOrg.trim().length > 0 ? namedOrg : undefined
  // D66: the posture is resolved before the listener binds, but after identity
  // — a deployment with neither a credential family nor a policy is refused for
  // the identity first, which is the more fundamental defect. The bundle is the
  // policy source in the six-key schema, so a deployment with no bootstrap
  // `policy` block is still enforced — not an unpoliced listener.
  const posture = bundleMode ? 'enforced' : policyPosture(config, host, configPath)
  if (posture === 'unpoliced') {
    diagnostic('warn', {
      stream: 'stderr',
      type: 'policy',
      event: 'unpoliced',
      host,
      message: 'no policy bundle is configured; every request is allowed',
    })
  }

  // Budget enforcement has two readers, neither HMAC-signed:
  // - the `budget` section of the signed bundle (bundle mode), installed through
  //   `BudgetReloader.installVerified()`, which is the only install path;
  // - the node-local `budget.source` transport (a co-located control database or
  //   the control plane's unsigned projection), used when the deployment runs
  //   against a local control plane.
  // A budget whose requests cannot be priced cannot be enforced, so the pair is
  // refused at startup rather than degraded into a no-op.
  const budgetSection = isRecord(config.budgets) ? config.budgets : undefined
  const budgetsEnabled = budgetSection !== undefined && budgetSection['enabled'] !== false
  // In bundle mode the rate card arrives with the priceCatalog section, and an
  // `absent` section is a named degradation rather than a startup failure. The
  // gate below is for the node-local catalog path, which must be priced before
  // it binds; applying it here refused every cold bundle start.
  if (!bundleMode && budgetsEnabled && currentRateCard() === undefined) {
    throw new StartupError({
      stage: 'budget',
      cause: t('cli.budgets.pricing'),
      path: configPath,
      expected: 'at least one model with pricing when budgets are enabled',
      received: 'no model has rates',
      resolvedConfig: configPath,
      next: 'set models[].pricing, or remove budgets',
    })
  }
  let budgetOptions: import('@aifudogs/gateway-first-party-plugins').BudgetPluginOptions | false = false
  let budgetReloader: BudgetReloader | undefined
  /** Re-read the node-local budget source and install it. */
  let readBudgetSnapshot: (() => Promise<void>) | undefined
  /** The process-level reload handler, removed on dispose. */
  let onBudgetSighup: (() => void) | undefined
  if (bundleMode) {
    budgetReloader = new BudgetReloader({
      onError: (error) => {
        metrics.budgetSnapshotFailed()
        diagnostic('error', { type: 'budget', event: 'install-failed', message: error.message })
      },
    })
  } else {
    const source = budgetSnapshotSourceOf(config, configPath)
    if (source !== undefined) {
      defer('budget-source', () => source.close())
      budgetReloader = new BudgetReloader({
        onError: (error) => {
          metrics.budgetSnapshotFailed()
          diagnostic('error', {
            type: 'budget', event: 'reload-failed', message: error.message,
          })
        },
      })
      const install = async (trigger: 'startup' | 'sighup' | 'manual'): Promise<void> => {
        let snapshot: BudgetSnapshot
        try {
          snapshot = await source.read()
        } catch (error) {
          if (trigger === 'startup') {
            throw new StartupError({
              stage: 'budget',
              cause: t('cli.budgets.unavailable'),
              expected: 'a readable budget snapshot from the configured source',
              received: error instanceof Error ? error.message : String(error),
              resolvedConfig: configPath,
              next: 'start the control plane, or run `aifudogs budgets sync`',
            })
          }
          diagnostic('error', {
            type: 'budget',
            event: 'reload-failed',
            message: error instanceof Error ? error.message : String(error),
          })
          return
        }
        const outcome = await budgetReloader!.installVerified(snapshot, trigger)
        if (!outcome.applied) {
          if (trigger === 'startup') {
            throw new StartupError({
              stage: 'budget',
              cause: t('cli.budgets.unavailable'),
              path: configPath,
              expected: 'a valid budget snapshot from the configured source',
              received: outcome.reason,
              resolvedConfig: configPath,
              next: 'repair the budget rows in the control database',
            })
          }
          diagnostic('warn', {
            stream: 'stderr',
            type: 'budget', event: 'reload-refused', reason: outcome.reason,
          })
        }
      }
      await install('startup')
      readBudgetSnapshot = async () => install('manual')
    }
  }
  // `SIGHUP` is the documented reload signal, so it must never take the
  // process down. One handler covers every authority: a node-local source
  // re-reads its snapshot, and a bundle-authority deployment has no poll to
  // force (the next signed generation installs its `budget` section) but keeps
  // serving instead of dying on Node's default disposition. Registering it once
  // outside the source branch means the signal cannot reload twice when the
  // source-specific path exists.
  onBudgetSighup = () => { void readBudgetSnapshot?.() }
  process.on('SIGHUP', onBudgetSighup)
  defer('budget-sighup', () => {
    if (onBudgetSighup !== undefined) process.off('SIGHUP', onBudgetSighup)
    onBudgetSighup = undefined
  })
  // The HA change channel existed to reload the HMAC-signed snapshot. It has no
  // reader now, so an operator who configured one is told rather than left with
  // a channel that never fires.
  if (options.budgetChannel !== undefined) {
    throw new StartupError({
      stage: 'budget',
      cause: 'budgetChannel is no longer a gateway option',
      expected: 'the budget section of the signed gateway config bundle, or the node-local budget source',
      received: 'budgetChannel',
      resolvedConfig: configPath,
      next: 'remove budgetChannel; re-read the source through the control plane or the bundle stream',
    })
  }

  // ── The one signed GatewayConfigBundle ──────────────────────
  // `config.gatewayBundle` is the channel. A config without one (a hand-built
  // test or embedded deployment) serves the local registry and seed prices, but
  // no policy, budget or control-plane identity is installed. With one, this
  // loop is the single authority for all five sections: it starts after the
  // registry/price seeds and before any listener binds. All capability imports
  // and callbacks live here.
  let remoteBundle: RemoteGatewayConfigBundle | undefined
  if (bundleMode) {
    const gatewayBundle = config.gatewayBundle as GatewayBundleConfig
    const dataDir = resolvePaths(config, configPath).dataDir
    const installerCachePath = resolve(gatewayBundle.cachePath ?? join(dataDir, basename(DEFAULT_BUNDLE_CACHE_PATH)))
    const verifier = await bundleKeyringOf(config, configPath)
    const token = bundleTokenOf(config, configPath)
    // The fleet identity is a bootstrap fact: the ACK row is keyed by
    // (org, instanceId), so two processes sharing one id overwrite each other's
    // applied/pending/error state (R21). `gatewayBundle.instanceId` is gone.
    const instanceId = bootstrapInstanceIdOf(config)
    if (instanceId === undefined) {
      throw new StartupError({
        stage: 'config',
        cause: 'bootstrap.instanceId is not configured',
        path: configPath,
        expected: 'a non-empty fleet identity unique to this process',
        received: 'no instance id',
        resolvedConfig: configPath,
        next: 'set bootstrap.instanceId (it was gatewayBundle.instanceId) to a value unique per process',
      })
    }
    // An absolute ACK URL is reduced to its path; the client's base still
    // carries the control-plane host from `gatewayBundle.url`.
    let ackPath: string | undefined
    if (gatewayBundle.ackUrl !== undefined) {
      try {
        ackPath = new URL(gatewayBundle.ackUrl).pathname
      } catch {
        ackPath = gatewayBundle.ackUrl
      }
    }
    const transport = new HttpGatewayBundleClient({
      url: gatewayBundle.url,
      token,
      ...(ackPath === undefined ? {} : { ackPath }),
    })
    // The installer's wire ACK names `version`/`appliedSections`; the control
    // plane's fleet table stores `appliedVersion`/`pendingSections`/`lastError`.
    // Bridge the two here, at the one boundary that owns both. The
    // installer already fire-and-forgets this call and reports failures via
    // onError, so an ACK outage never affects serving.
    type BundleAck = Parameters<HttpGatewayBundleClient['ack']>[0]
    const client = {
      bundle: () => transport.bundle(),
      stream: (signal: AbortSignal) => transport.stream(signal),
      ack: async (ack: BundleAck): Promise<void> => {
        const status = remoteBundle?.status()
        const fleetAck = {
          ...ack,
          appliedVersion: ack.version,
          pendingSections: status?.pendingSections ?? [],
          lastError: status?.lastRejection?.reason,
        } as BundleAck
        await transport.ack(fleetAck)
      },
    }
    bundleAuthorizer = createPinnedBundleAuthorizer()
    const bundleRegistryInstaller = new RegistryBundleInstaller({ registry, verifier })
    interface PreparedIdentity {
      readonly keys: VirtualKeyRecord[]
      readonly tree: { readonly orgId: string }
      readonly scim?: ScimSnapshot
      readonly revocations: ReturnType<typeof readBundleRevocations>
    }
    interface PreparedAccessPolicy {
      readonly view: ConfigBundle
      readonly authorizer: ReturnType<typeof createDataPlaneAuthorizer>
      readonly identity?: PreparedIdentity
      readonly sectionVersion: number | undefined
    }
    const stagedPath = resolve(dataDir, STAGED_DEPLOYMENT_CONFIG)
    const configuredOrg = typeof expectedOrg === 'string' ? expectedOrg : undefined
    let identityFailure: Error | undefined

    // The managed `deploymentConfig` this process is actually running: the
    // bootstrap merged with any stage consumed at this start, projected by the
    // same compiler that writes the section (the managed key list drops facts
    // the bundle may not carry, so comparing the raw config would call every
    // document different). A bundle that carries the same document is not a
    // pending restart, whatever the plane calls its section (dev auto-sign
    // re-compiles what it just staged).
    const runningDeploymentConfig = canonicalJson(
      (compileDeploymentConfigSection(
        managedDocumentOf(config) as Parameters<typeof compileDeploymentConfigSection>[0],
      ) as { readonly document?: unknown }).document,
    )

    const installer = new GatewayBundleInstaller({
      verifier,
      client,
      cachePath: installerCachePath,
      instanceId,
      isRestartOnlyApplied: (section, document) =>
        section === 'deploymentConfig' && canonicalJson(document) === runningDeploymentConfig,
      // Live sections are installed in order; a throw refuses the whole
      // candidate and the last verified generation keeps serving.
      // Preflight builds every section's candidate without swapping anything.
      // A refused budget/registry/price therefore never follows a swapped
      // authorizer (the installer runs this before the first commit).
      prepare: async (section, document, envelope) => {
        if (section === 'accessPolicy') {
          // The control plane stripped the inner HMAC; wrap the config map in
          // a legacy-shaped view so PolicyEvaluator hydrates the same compiled
          // policy — but verify against the OUTER signature only (no signer).
          const sectionVersion = envelope.sections.accessPolicy.legacyVersion
          const view: ConfigBundle = {
            version: typeof sectionVersion === 'number' ? sectionVersion : envelope.version,
            generation: envelope.generation,
            config: (isRecord(document)
              ? document
              : {}) as Record<string, unknown>,
            compiledAt: envelope.compiledAt,
            signature: '',
          }
          const authorizer = createDataPlaneAuthorizer(await PolicyEvaluator.create(view))
          let identity: PreparedIdentity | undefined
          if (identityStack.distributedIdentity !== undefined) {
            const bundleIdentity = bundleIdentityOf(view.config, configuredOrg, issue => {
              // One bad key record used to take the whole signed key set down.
              // Name the skipped key on stderr so the operator can revoke it;
              // the remaining keys keep serving.
              diagnostic('warn', {
                stream: 'stderr',
                type: 'gateway-bundle',
                event: 'malformed-key-path',
                keyId: issue.id,
                path: issue.path,
                message: issue.message,
              })
            })
            identity = {
              keys: bundleIdentity.keys,
              tree: bundleIdentity.tree,
              // Keys, org tree, generation, revocation and SCIM come from the
              // one verified payload, installed as one generation (D-bundle-atomicity).
              ...(view.config['scim'] === undefined ? {} : { scim: view.config['scim'] as ScimSnapshot }),
              revocations: readBundleRevocations(view.config['revocations']),
            }
          }
          return { view, authorizer, ...(identity === undefined ? {} : { identity }), sectionVersion } satisfies PreparedAccessPolicy
        }
        if (section === 'budget') {
          if (budgetReloader === undefined) throw new Error('the budget section has no reloader')
          const check = budgetReloader.preflightVerified(document as BudgetSnapshot)
          if (!check.ok) throw new Error(`the budget snapshot was refused: ${check.reason}`)
          return check
        }
        if (section === 'modelRegistry') {
          const check = bundleRegistryInstaller.preflightVerified(document)
          if (check.rejection !== undefined) throw new Error(`the registry was refused: ${check.rejection.reason}`)
          return check
        }
        if (section === 'priceCatalog') {
          return await loadPriceCatalog(priceCatalogInputFromBundleSection(document))
        }
        return assertManagedStagedDocument(document, configPath)
      },
      onLive: async (section, document, _envelope, prepared) => {
        if (section === 'accessPolicy') {
          const policy = prepared as PreparedAccessPolicy
          if (policy.identity !== undefined) {
            try {
              identityStack.distributedIdentity!.installSnapshot(
                policy.identity.keys,
                policy.identity.tree,
                policy.view.generation,
                policy.identity.scim,
              )
              identityStack.setRevocation(policy.identity.revocations)
            } catch (error) {
              const failure = error instanceof Error ? error : new Error(String(error))
              identityFailure ??= failure
              throw failure
            }
          }
          if (typeof policy.sectionVersion === 'number') installedPolicyVersion = policy.sectionVersion
          bundleAuthorizer!.install(policy.view.generation, policy.authorizer)
          authorize = bundleAuthorizer!.authorize
          return
        }
        if (section === 'budget') {
          if (budgetReloader === undefined) throw new Error('the budget section has no reloader')
          const outcome = await budgetReloader.installVerified(document as BudgetSnapshot, 'event')
          if (!outcome.applied) {
            diagnostic('warn', {
              stream: 'stderr',
              type: 'gateway-bundle', event: 'budget-install-refused', reason: outcome.reason,
            })
          }
          return
        }
        const outcome = bundleRegistryInstaller.installVerified(document)
        if (!outcome.applied) {
          diagnostic('warn', {
            stream: 'stderr',
            type: 'gateway-bundle', event: 'registry-install-refused', reason: outcome.reason,
          })
        }
      },
      // Only a present priceCatalog replaces the view; `absent` reaches no
      // callback, so the cached card stays and the installer records the
      // named degradation in status.
      onRefresh: async (_section, document, _envelope, prepared) => {
        bundleCatalog = prepared === undefined
          ? await loadPriceCatalog(priceCatalogInputFromBundleSection(document))
          : prepared as PriceCatalog
        // The control plane's rate-card document names its owning source as
        // `source`; older hand-authored sections carried `id`. Read both so a
        // published catalog keeps its provenance.
        const sourceId = isRecord(document) ? document['source'] ?? document['id'] : undefined
        bundleCatalogSourceId = typeof sourceId === 'string' && sourceId.length > 0 ? sourceId : undefined
      },
      // deploymentConfig is staged atomically and never hot-applied. The
      // installer marks it as pending; the next start merges the file above.
      onStage: async (_section, document, _envelope, prepared) => {
        const staged = prepared ?? assertManagedStagedDocument(document, configPath)
        await atomicWrite(stagedPath, `${JSON.stringify(staged)}\n`)
      },
      onError: (error) => {
        diagnostic('error', {
          type: 'gateway-bundle', event: 'install-error', message: error.message,
        })
      },
      onRejection: (rejection) => {
        diagnostic('warn', {
          type: 'gateway-bundle', event: 'rejected', ...rejection, stream: 'stderr',
        })
      },
    })
    remoteBundle = new RemoteGatewayConfigBundle({
      client,
      installer,
      onError: (error) => {
        diagnostic('error', {
          type: 'gateway-bundle', event: 'channel-error', message: error.message,
        })
      },
    })
    // Registered before start(): a later startup failure unwinds the stream.
    defer('gateway-bundle', () => remoteBundle?.stop())
    try {
      await remoteBundle.start()
    } catch (error) {
      throw new StartupError({
        stage: 'config',
        cause: 'no verified gateway config bundle is available from the cache or control plane',
        path: installerCachePath,
        expected: 'a signed GatewayConfigBundle from the LKG cache or the control plane',
        received: error instanceof Error ? error.message : String(error),
        resolvedConfig: configPath,
        next: bundleStartupNext(installer.status().lastRejection),
      })
    }
    if (identityFailure !== undefined) {
      throw new StartupError({
        stage: 'identity',
        cause: t('cli.identity.multiOrg'),
        path: configPath,
        expected: 'one organization per data plane',
        received: identityFailure.message,
        resolvedConfig: configPath,
        next: 'split the accessPolicy section per organization, or run one data plane per organization',
      })
    }
    if (authorize === undefined) {
      throw new StartupError({
        stage: 'policy',
        cause: 'the accessPolicy section did not install a policy',
        path: configPath,
        expected: 'a verified accessPolicy section in the gateway config bundle',
        received: 'no authorizer was installed',
        resolvedConfig: configPath,
        next: 'publish an accessPolicy section in the signed bundle',
      })
    }
  }

  const state = options.state ?? shared?.state ?? createMemoryStateService()

  // One resolved cache policy, built here at the composition root and
  // handed to the plugins and the handler. Defaults are applied once by the
  // resolver; no consumer re-declares them. D-C1/D-C5: the store and the
  // single-flight group are built here too, for the same reason.
  const policy = resolveCachePolicy(config)
  const l0Policy: L0Policy = policy.l0
  const l1Policy: L1Policy = policy.l1
  // One resolved cap set for both backends: `maxEntryBytes` is the byte bound,
  // not a hint to multiply into a second, hidden limit. Read the declared
  // fields here: when a deployment declares no bound, the store keeps its own
  // total-byte default — resolving the policy must not silently tighten it.
  const declaredL1 = config.cache?.l1
  const cacheCaps = {
    ...(declaredL1?.maxEntries !== undefined ? { maxEntries: declaredL1.maxEntries } : {}),
    ...(declaredL1?.maxEntryBytes !== undefined ? { maxBytes: declaredL1.maxEntryBytes } : {}),
  }
  const cacheStore: CacheStore | undefined = l1Policy.enabled !== true
    ? undefined
    : l1Policy.store === 'redis'
      ? shared?.cache === undefined
        ? undefined
        : new RedisCacheStore(shared.cache, cacheCaps)
      : new MemoryCacheStore(cacheCaps)
  if (l1Policy.enabled === true && l1Policy.store === 'redis' && shared?.cache === undefined) {
    // A shared cache named without a shared client would silently run
    // process-local and miss across instances.
    throw new StartupError({
      stage: 'config',
      cause: 'cache.l1.store is "redis" but state.redis is not configured',
      expected: 'state.redis.url, for a shared L1 store',
      resolvedConfig: configPath,
      next: 'set state.redis.url, or use cache.l1.store: memory',
    })
  }
  // D-C5 / the closing path: a store write is not on the client's critical
  // path. One queue per concern, with drop-oldest so a stale pending write
  // loses to a newer response and a wedged Redis socket cannot stop caching.
  // The plugin's `defer` injection keeps first-party-plugins free of any
  // dependency on the composition root (A4).
  const cacheWrites = new DeferredWork<() => Promise<void>, 'drop-oldest'>({
    send: async batch => {
      for (const write of batch) await write()
    },
    maxBatch: 16,
    maxBufferedRecords: 256,
    maxBufferedBytes: 16 * 1024 * 1024,
    dropPolicy: 'drop-oldest',
    flushMs: 5,
    onError: (error, dropped) => {
      runtimeErrorSink.report({
        plugin: 'cache.response',
        phase: 'complete',
        policy: 'fail-open',
        requestId: 'cache-write',
        error,
        at: new Date().toISOString(),
      })
      if (dropped > 0) {
        // A named counter, not just a log line: a drop counter that silently
        // stops moving is the HAProxy issue #1861 failure mode.
        metrics.recordCacheDropped(dropped)
        diagnostic('error', {
          type: 'cache',
          event: 'write-dropped',
          dropped,
          buffered: cacheWrites.pendingRecords,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    },
    onBacklogChange: records => metrics.setCacheBacklog(records),
    onBacklog: (high, records) => diagnostic(high ? 'error' : 'info', {
      stream: 'stderr',
      type: 'cache',
      event: high ? 'backlog-high' : 'backlog-normal',
      buffered: records,
      at: new Date().toISOString(),
    }),
  })
  defer('cache-writes', () => cacheWrites.close())

  const cacheFlight = new SingleFlight<readonly StreamChunk[]>({ timeoutMs: 30_000 })

  /**
   * The L0 cache facts the model behind an address declares.
   *
   * Resolved from the caller's address because `cacheLookup` runs **before**
   * `route`: a plan computed after the route could not let a hit skip the
   * provider call. A pinned `<provider>/<model>` address names one model; a
   * virtual model uses its first member, the same rule the budget pre-flight
   * uses above.
   */
  const cachePolicyOf = (address: string): L0Policy | undefined => {
    const segments = parseModelAddress(address)?.segments
    // A bare model id is not an address the route accepts, so it resolves to
    // nothing here too — the policy follows the same grammar as the call.
    const modelId = segments !== undefined && segments.length === 2
      ? segments[1]
      : registry.virtualModel(address)?.models[0]?.model
    // Resolve the model block against the deployment once, here, instead
    // of letting each consumer re-merge two partials. The resolver keeps the
    // operator's `enabled: false` authoritative.
    const modelBlock = modelId === undefined ? undefined : registry.get(modelId)?.cache
    return modelBlock === undefined ? undefined : resolveCachePolicy(config, modelBlock).l0
  }

  /**
   * The effective settings for one request's organization.
   *
   * `serve` supplies the embedded control plane's live service, so a console
   * currency/exchange override applies without a restart. A standalone data
   * plane has no control-plane override and reads the validated config seed.
   */
  const pricingSettingsFor = options.pricingSettings ?? (async (): Promise<EffectivePricingSettings> => {
    const currency = (config.pricing?.currency ?? 'USD') as GatewayCurrency
    const baseCurrency = (config.pricing?.baseCurrency ?? 'USD') as GatewayCurrency
    const exchange = currency === baseCurrency ? undefined : config.pricing?.exchange?.[currency]
    return {
      currency,
      currencies: config.pricing?.currencies ?? ['USD', 'CNY'],
      baseCurrency,
      ...(exchange === undefined ? {} : { exchange }),
      source: exchange === undefined ? 'none' : 'config',
      ...(config.pricing?.asOf === undefined ? {} : { asOf: config.pricing.asOf }),
    }
  })

  /**
   * Convert one priced amount into the reporting currency.
   *
   * `pricing.exchange` quotes the reporting currency against `baseCurrency`.
   * Only two gateway currencies exist, so when the amount is not in the base
   * it is the reporting-side currency and the inverse applies. Missing FX is a
   * named refusal, never an invented 1:1 comparison.
   */
  const reportingAmount = (amount: Money, settings: EffectivePricingSettings): Money => {
    if (amount.currency === settings.currency) return amount
    const exchange = settings.exchange
    if (exchange === undefined || !Number.isFinite(exchange) || exchange <= 0) {
      throw new GatewayError(
        'unavailable',
        `no FX rate is available to price a ${amount.currency} model in ${settings.currency}`,
        { reason: 'fx-unavailable', from: amount.currency, to: settings.currency },
      )
    }
    const factor = amount.currency === settings.baseCurrency ? exchange : 1 / exchange
    return { micros: Math.round(amount.micros * factor), currency: settings.currency }
  }

  /** The FX snapshot the budget gate needs for limits stamped in other currencies. */
  const fxOf = (settings: EffectivePricingSettings): FxRates | undefined => {
    if (settings.currency === settings.baseCurrency || settings.exchange === undefined) return undefined
    // `FxRates` is anchored to USD; invert when the deployment quotes against CNY.
    const quote = settings.baseCurrency === 'USD' ? settings.exchange : 1 / settings.exchange
    return {
      rates: { [settings.currency]: quote },
      asOf: settings.asOf ?? new Date().toISOString().slice(0, 10),
    }
  }

  /**
   * The output-token ceiling a pre-flight estimate assumes when the request
   * names none.
   *
   * A request that sets `max_tokens` / `max_completion_tokens` is estimated
   * against **its own** ceiling: the reserve is a bound on the worst case,
   * so ignoring the client's bound would over-reserve a one-token request and
   * under-reserve a 4,000-token one. `budgets.maxOutputTokens` (default 1,024)
   * is the fallback for a request that names none.
   */
  const configuredMaxOutputTokens = budgetSection?.['maxOutputTokens']
  const budgetMaxOutputTokens = typeof configuredMaxOutputTokens === 'number'
    && Number.isFinite(configuredMaxOutputTokens)
    && configuredMaxOutputTokens > 0
    ? configuredMaxOutputTokens
    : 1_024

  /**
   * The pre-flight estimate (an estimate is never billed).
   *
   * A virtual model is a ring, so admission reserves the highest priced cost
   * across every candidate the route can reach after entitlement, capability,
   * readiness and cooldown filtering. A reachable candidate with no price is a
   * named refusal: reserving only the priced subset could admit a failover the
   * budget cannot cover.
   */
  const budgetEstimate = budgetReloader === undefined
    ? undefined
    : async (scope: RequestScope, request: GatewayRequest): Promise<BudgetEstimate | undefined> => {
      let candidates: readonly RouteDecision[]
      try {
        ({ candidates } = await resolveRouteCandidates(routeOptions, scope, request))
      } catch (error) {
        // An address the registry does not know is refused by the route phase
        // with its own `not_found`; a disabled VM is refused there too. The
        // pre-flight has nothing to reserve in either case and must not turn a
        // discovery refusal into a budget one.
        if (error instanceof GatewayError && (error.code === 'not_found' || error.code === 'forbidden')) {
          return undefined
        }
        throw error
      }
      if (candidates.length === 0) return undefined
      const at = new Date()
      const settings = await pricingSettingsFor(scope.tenant)
      const input = request.messages.reduce((total, message) => total + estimateTextTokens(message.content), 0)
      // the client's own output ceiling when it set one, so the pre-flight
      // bound tracks the request instead of a constant.
      const output = request.parameters?.maxTokens ?? budgetMaxOutputTokens
      const tokens = input + output
      const classes = {
        input,
        cacheRead: 0,
        cacheWrite: 0,
        output,
        reasoning: 0,
      }
      const seen = new Set<string>()
      let micros = 0
      for (const candidate of candidates) {
        if (candidate.provider === undefined) {
          throw new GatewayError(
            'unavailable',
            `no provider is recorded for model "${candidate.gatewayModel ?? candidate.model}", so its budget cannot be enforced`,
            {
              model: request.model,
              reason: 'unpriced',
              candidateModel: candidate.model,
              ...(candidate.gatewayModel === undefined ? {} : { gatewayModel: candidate.gatewayModel }),
            },
          )
        }
        const sku = skuId({ provider: candidate.provider, model: candidate.model })
        if (seen.has(sku)) continue
        seen.add(sku)
        const card = rateFor(sku, at)
        if (card?.skus[sku] === undefined) {
          throw new GatewayError(
            'unavailable',
            `no price is configured for model "${candidate.gatewayModel ?? candidate.model}", so its budget cannot be enforced`,
            {
              model: request.model,
              reason: 'unpriced',
              provider: candidate.provider,
              candidateModel: candidate.model,
              sku,
              ...(candidate.gatewayModel === undefined ? {} : { gatewayModel: candidate.gatewayModel }),
            },
          )
        }
        const priced = priceClasses(classes, sku, card, pricingOverrides)
        micros = Math.max(micros, reportingAmount(priced.contract, settings).micros)
      }
      const fx = fxOf(settings)
      return { micros, tokens, currency: settings.currency, ...(fx === undefined ? {} : { fx }) }
    }
  if (budgetReloader !== undefined && budgetEstimate !== undefined) {
    budgetOptions = {
      snapshot: () => budgetReloader?.current(),
      estimate: budgetEstimate,
      state,
    }
  }

  // The audit chain is written by default. The three scaling PRs change
  // what "verified on startup" means:
  //   Stream the ledger through a segment-ordered reader, keep only a
  //          bounded tail in memory and a 7-day online window;
  //   Trust a signed checkpoint prefix only after its log, signature,
  //          identities, high-water mark and record coverage all check out;
  //   Hold/prune anchors without breaking the signed prev spine.
  // A chain we cannot trust is a loud StartupError, never a silent downgrade
  const audit = auditConfig(config, configPath, resolve(resolvePaths(config, configPath).dataDir))
  // D3/D9: one validated closing-path profile, resolved before anything is
  // constructed so a dangerous combination fails as a named startup error.
  const durability = auditDurabilityConfig(config, configPath, audit.mode)
  const scaling = auditScalingConfig(config, configPath, resolve(resolvePaths(config, configPath).dataDir))
  // Resolve the optional redaction policy once, before the chain exists.
  // Absent means no policy: the plugin and every existing chain stay byte-identical.
  const redactionPolicy = auditRedactionConfig(config, configPath)
  // Resolve the signed clause-level control map once, before the
  // producer exists. Verification is fail-closed at startup; absent means no
  // control field is chained and records stay byte-identical.
  const controlMap = auditControlMapConfig(config, configPath)
  let auditOptions: AuditPluginOptions | false = false
  let auditStatus: (() => GatewayAuditStatus) | undefined
  // D58: publication on drain, chain close, rotation and before an export is
  // mandatory, so the publisher and the exporter are built with the chain and
  // the shutdown path always drives them.
  let publisher: AuditPublisher | undefined
  let exporter: AuditExporter | undefined
  /** The deferred file writer, present only in the `async` profile. */
  let auditWrites: DeferredWork<AuditRecord, DeferredDropPolicy> | undefined
  /**
   * drops are counted per record but logged at most once per interval.
   * The shared error sink still carries one stack per *failed batch*; it must
   * not carry one per dropped record as well.
   */
  const auditDrops = createAuditDropLog({
    emit: line => diagnostic('error', line),
    buffered: () => auditWrites?.pendingRecords ?? 0,
  })
  /** The durable tail, so every mandatory publish names what is on disk (D8). */
  let auditReader: AuditLogReader | undefined
  /** The witness's separate connection to the control-plane database. */
  let witnessDatabase: SqliteDatabase | undefined
  /** Drain the file writer first, then publish the durable head, then export. */
  const flushAudit = async (reason: string): Promise<void> => {
    try {
      await auditWrites?.flush()
    } catch (error) {
      diagnostic('error', {
        type: 'audit',
        event: 'write-drain-failed',
        reason,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    try {
      const durable = await auditReader?.lastHead()
      // D8: with an empty durable ledger there is no head to anchor. Passing
      // `undefined` would make the publisher fall back to the in-memory head,
      // which is exactly the undurable reference this profile must not name.
      if (durable !== null && durable !== undefined) await publisher?.publish(reason, durable)
    } catch (error) {
      diagnostic('error', {
        type: 'audit',
        event: 'checkpoint-failed',
        reason,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    // A drop count accumulated since the last line is part of what is left
    // unwritten; report it before the writer goes quiet for good.
    auditDrops.flush()
    await exporter?.flush()
  }
  if (audit.enabled) {
    const path = resolve(audit.path)
    const dataDir = resolve(resolvePaths(config, configPath).dataDir)
    const { rotationDays, rotationMaxBytes, queryWindowDays, exportCursor } = scaling
    // The reader enumerates segments with readdir; a fresh deployment has no
    // data directory yet, so create it before any startup verification reads.
    await mkdir(dirname(path), { recursive: true })
    const reader = new AuditLogReader({ path })
    auditReader = reader
    const checkpoints = checkpointConfig(config, configPath, dataDir)
    // a schema-valid cadence can still outrun the writer. Warn with the
    // measured ceiling and start; a rejection here would make a legal config
    // unstartable, and the drop counter is the honest signal at runtime.
    const checkpointRisk = checkpoints === undefined
      ? undefined
      : checkpointRateRisk({ everyRecords: checkpoints.everyRecords, intervalSec: checkpoints.intervalSec })
    if (checkpointRisk !== undefined) {
      diagnostic('warn', {
        stream: 'stderr',
        type: 'audit',
        event: 'checkpoint-rate-risk',
        code: checkpointRisk.code,
        everyRecords: checkpointRisk.everyRecords,
        intervalSec: checkpointRisk.intervalSec,
        measured: checkpointRisk.measured,
        message: checkpointRisk.message,
      })
    }
    const anchorStore = checkpoints === undefined ? undefined : new JsonlAnchorStore(checkpoints.anchors)
    const verifier = checkpoints === undefined ? undefined : keyringFromVerifyKeys(checkpoints.verifyKeys)
    const highWaterMark = new FileHighWaterMark(join(dataDir, 'audit.high-water-mark.json'))
    /** A named, structured failure for a chain we cannot honestly serve. */
    const tampered = (cause: string, detail: string): StartupError => new StartupError({
      stage: 'audit',
      cause,
      path,
      expected: 'a chain whose every record verifies',
      received: detail,
      resolvedConfig: configPath,
      next: 'investigate the chain, or restore it from a checkpoint',
    })

    // The live status is a verifier, not a cached boolean: a ChainWalk seeded
    // at the trusted head is stepped on every append, so a fail-open write or a
    // broken link shows up on the very next console snapshot.
    let statusValid = true
    let statusWalk: ChainWalk
    const stepStatus = (record: AuditRecord): void => {
      if (statusWalk.step(record) !== undefined) statusValid = false
    }

    const trusted = anchorStore === undefined || checkpoints === undefined
      ? undefined
      : await loadTrustedAnchor({
        store: anchorStore,
        highWaterMark,
        chainId: checkpoints.chainId,
        ledgerId: checkpoints.ledgerId,
        ...(verifier === undefined ? {} : { verifier }),
      })
    // The anchor log is append-only, but retention can rewrite it; the count
    // starts from what the trusted load actually read and is recomputed after
    // pruning, so the status route never reports a count the store disagrees with.
    let anchorCount = trusted?.anchors.length ?? 0
    let chain: AuditChain
    try {
      if (trusted?.start !== undefined && checkpoints !== undefined) {
        const start = trusted.start
        const durable = await reader.lastHead()
        const earliest = await reader.earliestSeq()
        // Coverage is O(anchors): stream only the anchor sequences and hold them
        // in a small map, so a deleted anchored prefix cannot be skipped.
        const wanted = new Set<number>()
        for (const anchor of trusted.anchors) {
          if (anchor.seq >= earliest && anchor.seq <= start.seq) wanted.add(anchor.seq)
        }
        const bySeq = new Map<number, AuditRecord>()
        if (wanted.size > 0) {
          for await (const record of reader.window(earliest, start.seq)) {
            if (wanted.has(record.seq)) bySeq.set(record.seq, record)
          }
        }
        const coverage = await checkAnchorCoverage(trusted.anchors, {
          earliestSeq: earliest,
          latestSeq: start.seq,
          recordAt: seq => bySeq.get(seq),
        })
        if (!coverage.covered) {
          throw tampered(
            'a retained anchor no longer has a matching record',
            `missing ${coverage.missing.join(', ') || 'none'}; mismatched ${coverage.mismatched.join(', ') || 'none'}`,
          )
        }
        const tail: AuditRecord[] = []
        for await (const record of reader.tailFrom(start.seq + 1)) tail.push(record)
        const verified = await verifyChainAsync((async function* () { yield* tail })(), {
          start,
          ...(durable === null ? {} : { expectedHead: durable }),
        })
        if (!verified.valid) {
          throw tampered('the unanchored tail does not verify', `${verified.reason ?? 'invalid'} at ${verified.brokenAt ?? '?'}`)
        }
        chain = AuditChain.resumeFrom(start, tail, { mode: audit.mode })
        statusWalk = new ChainWalk({ start, ...(durable === null ? {} : { expectedHead: durable }) })
        for (const record of tail) stepStatus(record)
        diagnostic('info', {
          stream: 'stderr',
          type: 'audit', event: 'trusted-prefix', chainId: checkpoints.chainId,
          seq: start.seq, tail: tail.length,
        })
      } else {
        // No verifiable signed anchor: stream-verify the whole history (O(1)
        // memory) and emit a visible diagnostic saying why the fast path was off.
        const durable = await reader.lastHead()
        const verified = await verifyChainAsync(reader.streamAll(), {
          ...(durable === null ? {} : { expectedHead: durable }),
        })
        if (!verified.valid) {
          throw tampered('the audit chain did not verify', `${verified.reason ?? 'invalid'} at ${verified.brokenAt ?? '?'}`)
        }
        // Resume only the durable tail: a rolling bounded buffer keeps startup
        // memory independent of total history.
        const tail: AuditRecord[] = []
        for await (const record of reader.streamAll()) {
          tail.push(record)
          if (tail.length > 1_000) tail.shift()
        }
        const seed: ChainHead = tail[0] === undefined
          ? { seq: 0, hash: GENESIS_HASH }
          : { seq: tail[0].seq - 1, hash: tail[0].prevHash }
        chain = tail.length === 0
          ? AuditChain.resume([], { mode: audit.mode })
          : AuditChain.resumeFrom(seed, tail, { mode: audit.mode })
        statusWalk = new ChainWalk({ start: seed })
        for (const record of tail) stepStatus(record)
        diagnostic('info', {
          stream: 'stderr',
          type: 'audit', event: 'full-verification', checked: verified.checked,
          ...(trusted?.reason === undefined ? {} : { reason: trusted.reason, detail: trusted.detail }),
        })
      }
    } catch (error) {
      // A torn or non-NDJSON line must be a named startup failure, not a raw
      // SyntaxError escaping from the reader.
      if (error instanceof StartupError) throw error
      throw tampered('the audit chain is not valid NDJSON', error instanceof Error ? error.message : String(error))
    }
    auditStatus = () => {
      const head = chain.head()
      const latest = publisher?.latest
      const undurable = publisher?.lastUndurableHead
      return {
        verified: statusValid && undurable === undefined,
        checkedAt: new Date().toISOString(),
        chainHead: head?.hash ?? null,
        // the publisher's own view, so `audit status` does not have to
        // infer an unanchored count or an undurable head from the ledger.
        chainId: checkpoints?.chainId ?? null,
        ledgerId: checkpoints?.ledgerId ?? null,
        head: head === null ? null : { seq: head.seq, hash: head.hash },
        unanchored: publisher?.unanchored ?? null,
        lastUndurableHead: undurable === undefined ? null : { seq: undurable.seq, hash: undurable.hash },
        lastUndurableHeadReason: publisher === undefined
          ? 'checkpoints are not enabled for this chain'
          : undurable === undefined ? 'none' : null,
        anchors: {
          count: anchorCount,
          latest: latest === undefined ? null : { seq: latest.seq, hash: latest.hash, at: latest.at },
        },
        // Visible before any loss: the gauge says how close the buffer is to
        // its bound, the counter says what the process has already refused.
        backlogRecords: auditWrites?.pendingRecords ?? 0,
        backlogBytes: auditWrites?.pendingBytes ?? 0,
        dropped: auditWrites?.droppedItems ?? 0,
      }
    }

    // The online window is derived state: seed it from the durable ledger, and
    // report an explicit boundary so the console never mistakes it for all of
    // history. Trimming is by seq order, never by a timestamp cut.
    const windowStore = new WindowedAuditStore({ queryWindowDays })
    const cutoff = queryWindowDays === 0 ? Number.NEGATIVE_INFINITY : Date.now() - queryWindowDays * 86_400_000
    for await (const record of reader.streamAll()) {
      if (Date.parse(record.at) >= cutoff) windowStore.append(record)
    }
    diagnostic('info', { type: 'audit', event: 'window-boundary', ...windowStore.boundary(), stream: 'stderr' })

    if (checkpoints !== undefined && anchorStore !== undefined) {
      // Stage 1 external anchor: the same signed checkpoint also goes to the
      // control plane's database through its own handle, so a rewrite of the
      // ledger-adjacent anchor log cannot choose the verifier's expected head.
      let witness: SqlAuditWitness | undefined
      if (checkpoints.witness !== undefined) {
        witnessDatabase = new SqliteDatabase(checkpoints.witness.database)
        defer('audit-witness', () => witnessDatabase?.close())
        witness = new SqlAuditWitness(witnessDatabase)
      }
      publisher = new AuditPublisher({
        chain,
        // Count appends for `audit status` without reading the whole log on
        // every console poll; the count is recomputed after retention prunes.
        store: {
          append: async checkpoint => {
            await anchorStore.append(checkpoint)
            anchorCount += 1
          },
          read: chainId => anchorStore.read(chainId),
          latest: chainId => anchorStore.latest(chainId),
        } satisfies AnchorStore,
        ...(witness === undefined ? {} : { witness }),
        chainId: checkpoints.chainId,
        ledgerId: checkpoints.ledgerId,
        ...(checkpoints.signer === undefined ? {} : { signer: checkpoints.signer }),
        // Resume the anchor chain across restarts: a fresh publisher without
        // this writes the next anchor with no `prev` and breaks
        // verifyCheckpointLog on every subsequent start.
        ...(trusted?.start === undefined || trusted.checkpoint === undefined
          ? {}
          : { published: trusted.checkpoint }),
        policy: { everyRecords: checkpoints.everyRecords, intervalSec: checkpoints.intervalSec },
        // An anchor may only name a head that is actually in the durable log.
        // A deferred batch writes several records before the publisher is
        // asked about each one, so the durable tail is ahead of an early head
        // in that batch. Read the exact seq instead of comparing with the tail;
        // a record that was never written still fails closed.
        headIsDurable: async (head) => {
          const tail = await reader.lastHead()
          if (tail === null || head.seq > tail.seq) return false
          if (head.seq === tail.seq) return head.hash === tail.hash
          for await (const record of reader.window(head.seq, head.seq)) {
            return record.hash === head.hash
          }
          return false
        },
        onUndurableHead: head => diagnostic('error', {
          type: 'audit', event: 'undurable-head', seq: head.seq, hash: head.hash,
        }),
      })
    }

    // Retention is evaluated at startup with the reader's own earliest seq:
    // an anchor whose records are gone may only be removed behind a signed
    // spine, and the spine is written with this deployment's signer.
    const startupEvents: AuditEvent[] = []
    if (anchorStore !== undefined && checkpoints !== undefined) {
      try {
        const retentionPath = join(dataDir, 'audit-retention.json')
        let state = DEFAULT_RETENTION_STATE
        if (existsSync(retentionPath)) {
          try {
            const parsed = JSON.parse(await readFile(retentionPath, 'utf8')) as {
              readonly retentionDays?: unknown; readonly hold?: unknown
              readonly holdSince?: unknown; readonly holdReason?: unknown
            }
            const retentionDays = parsed.retentionDays
            const hold = parsed.hold
            if (typeof retentionDays !== 'number' || typeof hold !== 'boolean') {
              throw new Error('retentionDays must be a number and hold a boolean')
            }
            state = {
              policy: { retentionDays, hold },
              ...(typeof parsed.holdSince === 'string' ? { holdSince: parsed.holdSince } : {}),
              ...(typeof parsed.holdReason === 'string' ? { holdReason: parsed.holdReason } : {}),
            }
          } catch (error) {
            throw new StartupError({
              stage: 'audit', cause: 'the persisted audit retention state is unusable',
              path: retentionPath, expected: 'a retention state written by this gateway',
              received: error instanceof Error ? error.message : String(error),
              resolvedConfig: configPath, next: 'restore the state from a backup, or move it aside',
            })
          }
        }
        const now = new Date()
        const change = changeRetention(state, {
          retentionDays: checkpoints.retentionDays,
          hold: checkpoints.hold,
          chainId: checkpoints.chainId,
        }, now)
        if (change.changed) {
          state = change.state
          await atomicWrite(retentionPath, canonicalJson({
            retentionDays: state.policy.retentionDays,
            hold: state.policy.hold,
            ...(state.holdSince === undefined ? {} : { holdSince: state.holdSince }),
            ...(state.holdReason === undefined ? {} : { holdReason: state.holdReason }),
          }))
          startupEvents.push(change.event)
        }
        const earliest = await reader.earliestSeq()
        const plan = await pruneAnchorsFromStore({
          anchorStore,
          chainId: checkpoints.chainId,
          policy: state.policy,
          recordsStillExist: anchor => anchor.seq >= earliest,
          ...(verifier === undefined ? {} : { verifier }),
          now,
          createSpine: request => publishCheckpoint({
            chainId: request.chainId,
            ledgerId: request.ledgerId,
            genesis: request.genesis,
            head: { seq: request.lastPruned.seq, hash: request.lastPruned.hash },
            at: request.now,
            ...(request.before === undefined ? {} : { prev: request.before }),
            ...(request.kid === undefined ? {} : { kid: request.kid }),
            ...(checkpoints!.signer === undefined ? {} : { signer: checkpoints!.signer }),
          }),
        })
        if (plan.pruned.length > 0) {
          // The store is append-only, so applying `keep` means rewriting the
          // anchor log atomically. A failure here is loud, never a silent skip.
          await rewriteAnchors(checkpoints.anchors, checkpoints.chainId, plan.keep)
          startupEvents.push(plan.event)
        }
      } catch (error) {
        if (error instanceof StartupError) throw error
        throw new StartupError({
          stage: 'audit',
          cause: 'the audit anchor retention plan could not be applied safely',
          path: checkpoints.anchors,
          expected: 'a verifiable retention plan with a signed spine for every pruned range',
          received: error instanceof Error ? error.message : String(error),
          resolvedConfig: configPath,
          next: 'restore the anchor log, or disable checkpoint retention',
        })
      }
    }

    // Retention may have rewritten the anchor log; the live count is the
    // store's, not the append counter's.
    if (anchorStore !== undefined && checkpoints !== undefined) {
      anchorCount = (await anchorStore.read(checkpoints.chainId)).length
    }

    const innerSink = new RotatingJsonlSink({
      path,
      rotationDays,
      rotationMaxBytes,
      // Runs inside the sink's append queue: the rotation checkpoint is
      // ordered with the swap, so it can never name a retired segment (D58).
      // The record that triggered the rotation is still in this queue, so the
      // chain head is ahead of the durable log. Name the last record actually
      // on disk (the retiring segment's head) instead: the durability guard
      // would refuse the in-flight head and leave a spurious undurable-head
      // that makes `audit.verified` false even though the chain verifies.
      onRotate: async () => {
        const durable = await reader.lastHead()
        if (durable !== null) await publisher?.publish('rotation', durable)
      },
    })
    let sink: AuditSink
    if (durability.durability === 'sync') {
      // Parity profile: the file write and the cadence check stay inside the
      // phase, so a 200 carries a durable record as it did before the change.
      sink = {
        write: async records => {
          await innerSink.write(records)
          await publisher?.record()
        },
      }
    } else {
      // Async profile: `chain.append` and the span hash already happened in
      // the plugin, so only the file I/O and checkpoint cadence move here.
      // Write first, publish second — `headIsDurable` reads this very file and
      // an inverted order would leave a spurious undurable head (D8).
      auditWrites = new DeferredWork<AuditRecord, DeferredDropPolicy>({
        send: async batch => {
          await innerSink.write(batch)
          // Observe every record, not just the batch head: a cadence of
          // `everyRecords: 1` must still anchor seq 1 and 2 when both were
          // drained in one batch. The publisher decides which heads are due.
          for (const record of batch) {
            await publisher?.record(undefined, { seq: record.seq, hash: record.hash })
          }
        },
        sizeOf: auditRecordBytes,
        maxBufferedRecords: durability.maxBufferedRecords,
        maxBufferedBytes: durability.maxBufferedBytes,
        maxBatch: durability.batchSize,
        flushMs: durability.flushMs,
        dropPolicy: durability.backpressure,
        fullMessage: 'the audit write buffer is full',
        leftoverMessage: 'audit records remain unwritten at close',
        onError: (error, dropped) => {
          if (dropped > 0) {
            // a drop is counted per record (the counter name is part of
            // the metric contract) but reported at most once per interval by
            // `auditDrops`. The shared sink still reports a *failed batch*;
            // a stack per dropped record amplified the overload it reported.
            metrics.recordAuditDropped(dropped)
            auditDrops.record(error, dropped)
            return
          }
          // A write that failed without dropping anything is a fault, not
          // backpressure: keep the plugin attribution and the trace.
          runtimeErrorSink.report({
            plugin: 'audit-sink',
            phase: 'audit',
            policy: 'fail-open',
            requestId: 'audit-write',
            error,
            at: new Date().toISOString(),
          })
          diagnostic('error', {
            type: 'audit',
            event: 'write-failed',
            dropped: 0,
            buffered: auditWrites?.pendingRecords ?? 0,
            message: error instanceof Error ? error.message : String(error),
          })
        },
        onBacklogChange: (records, bytes) => metrics.setAuditBacklog(records, bytes),
        // Kong's two-notice pattern: warn at 80% and say when the queue is
        // normal again, so an operator can tell a transient burst from a
        // writer that never caught up (no silent degradation).
        onBacklog: (high, records, bytes) => diagnostic(high ? 'error' : 'info', {
          stream: 'stderr',
          type: 'audit',
          event: high ? 'backlog-high' : 'backlog-normal',
          buffered: records,
          bufferedBytes: bytes,
          at: new Date().toISOString(),
        }),
      })
      let latched = false
      sink = {
        write: async records => {
          // A refused record leaves a gap in `seq`; a later write would make
          // the on-disk chain permanently unverifiable at restart. Latch the
          // tail instead: the file keeps a contiguous prefix and the drop
          // counter says what this process lost (D4).
          if (latched) {
            // The gate stays latched to keep the file a contiguous prefix,
            // but every record it refuses must still be counted.
            auditWrites!.noteDropped(records.length)
            return
          }
          for (let index = 0; index < records.length; index += 1) {
            if (!(await auditWrites!.push(records[index]!))) {
              latched = true
              auditWrites!.noteDropped(records.length - index - 1)
              break
            }
          }
        },
      }
    }
    for (const event of startupEvents) {
      const record = chain.append(event)
      await sink.write([record])
      windowStore.append(record)
      stepStatus(record)
    }

    // The egress/console source reads the bounded online window. An explicit
    // boundary is reported at startup so "no record" never means "no history".
    options.onAuditChain?.({
      chainId: checkpoints?.chainId ?? 'gateway',
      records: async function* () { yield* windowStore.records() },
    })

    const exportConfig = auditExportConfig(config, configPath)
    // D10: `exporter.record()` is off the request path in async mode, so a
    // zero interval makes `start()` a no-op and export happens only at drain.
    // Refuse that silent loss here rather than at config resolution, which
    // callers that never arm a timer legitimately share.
    if (exportConfig !== undefined && durability.durability === 'async' && exportConfig.intervalMs === 0) {
      throw new StartupError({
        stage: 'audit',
        cause: 'audit.export.intervalMs must be positive when durability is async',
        path: configPath,
        expected: 'a positive number of milliseconds',
        received: String(exportConfig.intervalMs),
        resolvedConfig: configPath,
        next: 'set audit.export.intervalMs to a positive number, or set audit.durability to sync',
      })
    }
    if (exportConfig !== undefined) {
      // State the signature posture explicitly at startup. An unsigned
      // batch is a real deployment state, never something an operator has to
      // infer from a missing header. This is startup-only, not the hot path.
      diagnostic('info', {
        stream: 'stderr',
        type: 'audit',
        event: 'siem-batch-signature',
        driver: config.audit?.export?.driver,
        signed: exportConfig.signer !== undefined,
        ...(exportConfig.signer === undefined
          ? { detail: 'no audit.export.signingKey configured; SIEM batches are unsigned' }
          : { kid: exportConfig.signer.kid }),
      })
      exporter = new AuditExporter({
        chain,
        sink: exportConfig.sink,
        batchSize: exportConfig.batchSize,
        intervalMs: exportConfig.intervalMs,
        source: new AuditLogExportSource({ reader, window: windowStore }),
        cursorStore: new JsonFileExportCursorStore({ path: exportCursor }),
        // D58/D8: publication before an export is mandatory, and it names the
        // durable head — the in-memory chain may be ahead after a tail drop.
        ...(publisher === undefined ? {} : {
          beforeFlush: async () => {
            const durable = await reader.lastHead()
            if (durable !== null) await publisher!.publish('export', durable)
          },
        }),
        // Fail-open on the request path — an export failure never
        // changes a request's outcome — but the failure is reported to the
        // same error sink the runtime uses, so it is visible rather than silent
        // The sink, not this call site, owns the console writer.
        onError: error => runtimeErrorSink.report({
          plugin: 'audit-exporter',
          phase: 'audit',
          policy: 'fail-open',
          requestId: 'audit-export',
          error,
          at: new Date().toISOString(),
        }),
      })
      try {
        await exporter.init()
      } catch (error) {
        throw new StartupError({
          stage: 'audit', cause: 'the audit export cursor predates the retained history',
          path: exportCursor, expected: 'a cursor at or after the earliest retained seq',
          received: error instanceof Error ? error.message : String(error),
          resolvedConfig: configPath,
          next: 'restore the missing records, or advance the cursor deliberately after review',
        })
      }
      defer('audit-exporter', async () => { await exporter?.stop() })
      exporter.start()
    }
    // `defer()` is LIFO: register the writer after the exporter so a failed
    // startup releases it before the exporter it depends on. The real drain
    // is `flushAudit`, called on /drain and dispose.
    defer('audit-writer', async () => { await auditWrites?.close() })
    auditOptions = {
      chain,
      sink,
      mode: audit.mode,
      ...(redactionPolicy === undefined ? {} : { redaction: redactionPolicy }),
      ...(controlMap === undefined ? {} : { controlMap: controlMap.map }),
      // Everything here stays synchronous: the record is already in the
      // in-memory chain and its hash is on the span. Checkpoint cadence moved
      // into the deferred send (async) or the sink wrapper (sync), and SIEM
      // export runs on its own timer (D10).
      onRecord: (record) => {
        stepStatus(record)
        windowStore.append(record)
      },
    }
  }

  const ledgerPath = resolve(resolvePaths(config, configPath).ledger)
  const jsonlLedger = new JsonlLedger(ledgerPath)
  const ledger = new LedgerWriter(jsonlLedger, {
    flushIntervalMs: 200,
    onError: (error, dropped) => {
      metrics.ledgerDropped(dropped)
      diagnostic('error', {
        type: 'ledger',
        event: 'write-failed',
        dropped,
        message: error instanceof Error ? error.message : String(error),
      })
    },
  })
  defer('ledger', () => ledger.close())

  // The control plane's close reads the rows it has received, so the
  // data plane ships every row to it. The JSONL ledger stays the durable copy;
  // a restart replays it, and the control plane upserts by request id.
  const usageShipping = usageShipConfig(config, configPath)
  let shipper: UsageShipper | undefined
  if (usageShipping !== undefined) {
    shipper = new UsageShipper({
      maxBatch: usageShipping.batchSize,
      maxBuffered: usageShipping.maxBuffered,
      send: async (records) => {
        const response = await fetch(`${usageShipping.url.replace(/\/$/, '')}/admin/usage`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${usageShipping.token}`,
          },
          body: JSON.stringify({ records }),
        })
        if (!response.ok) {
          // The refusal's own words: "answered 400" alone told an operator
          // nothing about which row the control plane would never accept.
          const body = await response.text().catch(() => '')
          let detail = body.slice(0, 200)
          try {
            const parsed = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } }
            const parts = [parsed.error?.code, parsed.error?.message]
              .filter((part): part is string => typeof part === 'string' && part.length > 0)
            if (parts.length > 0) detail = parts.join(': ')
          } catch { /* the body was not JSON; the slice is the best detail */ }
          const error = new Error(
            `the control plane answered ${response.status} for /admin/usage${detail.length > 0 ? ` (${detail})` : ''}`,
          ) as Error & { status?: number }
          error.status = response.status
          throw error
        }
      },
      // A 4xx (other than a retryable timeout/rate limit) is the receiver's
      // final answer: the same batch will be refused every time, and keeping it
      // at the front of the queue blocks every row behind it. The ledger still
      // holds the rows on disk.
      isPermanent: (error) => {
        const status = (error as { status?: unknown }).status
        return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429
      },
      onError: (error, dropped) => diagnostic('error', {
        type: 'usage-ship',
        event: 'failed',
        message: error instanceof Error ? error.message : String(error),
        dropped,
        buffered: shipper?.buffered ?? 0,
      }),
    })
    defer('usage-shipper', () => shipper?.close())
    void (async () => {
      // The ledger is one file per deployment, and a deployment can change its
      // organization. The control plane of one organization refuses another
      // organization's rows by design, so replaying them would fill the log
      // with a permanent 400 forever: name them once and leave them on disk.
      // The control plane's organization is resolved exactly as
      // `startControlPlane` resolves it (`options.org ?? controlPlane.org ??
      // 'default'`); `startGateway` has no `options.org`, so it is the section
      // or the default.
      const shipOrg = orgOf(config)
      // Read the control plane's watermark before replaying. A failed read is
      // visible and falls back to the old full replay: duplicate rows are
      // harmless (upsert by request id), but silently shipping nothing is not.
      let cursor: string | undefined
      try {
        cursor = await usageCursorOf({ url: usageShipping.url, token: usageShipping.token })
      } catch (error) {
        diagnostic('error', {
          type: 'usage-ship',
          event: 'cursor-failed',
          message: error instanceof Error ? error.message : String(error),
          next: 'replaying the full ledger',
        })
      }
      const foreign = new Map<string, number>()
      let rows = 0
      let skipped = 0
      for await (const row of jsonlLedger.readAll()) {
        if (typeof row.tenant === 'string' && row.tenant !== shipOrg) {
          foreign.set(row.tenant, (foreign.get(row.tenant) ?? 0) + 1)
          continue
        }
        if (!rowAfterCursor(row.completedAt, cursor)) {
          skipped++
          continue
        }
        shipper!.enqueue(row)
        rows++
        if (rows % 500 === 0) await shipper!.flush()
      }
      await shipper!.flush()
      diagnostic('info', { type: 'usage-ship', event: 'replayed', rows, skipped, cursor: cursor ?? null })
      for (const [tenant, count] of foreign) {
        diagnostic('info', {
          type: 'usage-ship',
          event: 'skipped',
          rows: count,
          tenant,
          reason: `the ledger holds ${tenant} rows; this control plane owns "${shipOrg}" and refuses another organization's usage`,
        })
      }
    })().catch((error) => {
      diagnostic('error', {
        type: 'usage-ship',
        event: 'replay-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    })
  }

  const consoleKey = consoleCredentialsOf(config).key

  const ctx = new Context()
  // Wave 2: one guarded exporter. Cordis invokes exporters synchronously in
  // the caller with no exception isolation; the bridge owns that isolation.
  // Cordis' own diagnostics stay registered (coexist decision).
  const removeLoggingExporter = ctx.logger.exporter(createLoggingExporter(logger))
  defer('logging-bridge', () => removeLoggingExporter())
  let webFiber: { dispose(): Promise<void> } | undefined
  try {
    webFiber = ctx.plugin(WebServer, {
      host,
      port,
      // D-C05-5: gzip is opt-in and the substrate already excludes SSE.
      ...(config.server?.compression !== undefined ? { compression: config.server.compression } : {}),
    })
    defer('web-server', () => webFiber?.dispose())
    await webFiber
  } catch (error) {
    // The outer unwind closes the ledger and everything else the stack holds;
    // closing it here too would double-close a retired writer.
    throw new StartupError({
      stage: 'listen',
      cause: t('cli.listen.failed'),
      expected: `${host}:${port}`,
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: `aifudogs serve --port ${port + 1}`,
    })
  }

  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, {
    errorSink: runtimeErrorSink,
    state,
    // D-C10-8: the phase-entry denominator the console's pass rate needs. The
    // runtime stays metric-free; this injection is the seam. `auth` is counted
    // at admission instead, so a refused caller is included and no attempt is
    // counted twice.
    onPhase: phase => { if (phase !== 'auth') metrics.phaseEntered(phase) },
    // The phase span is both an
    // export and a metric, so the per-phase histogram is fed even when no
    // span exporter is configured; the exporter stays optional.
    spanSink: (span) => {
      metrics.observedPhase(span.phase, span.outcome, span.durationMs, span.requestId)
      spanExporter?.exportPhase(span)
    },
  })
  // D69: the registry built at startup from `registry.yaml` is the one the
  // runtime, the console and `X-Gateway-Model-Resolved` all read.
  // The request path is composed from first-party plugins.
  // The guardrail's own composition — the validated policy, the compiled pack,
  // the live bundle policy — is `composeGuardrail` above. The tool-call
  // inspector shares the same matrix, so reassembled arguments are judged by
  // the same rules (D-C06-9).
  // D-C05-8/D-C05-9: resolve the compress profile once here so plugin
  // registration and the catalog status report read the same validated stage.
  // Absent config means the `compress` phase has no producer; `resolveProfile`
  // refuses values stage 1 cannot honour (including liveZoneOnly: false).
  const compressionProfile = config.compression === undefined
    ? undefined
    : resolveProfile(config.compression)
  // Global tokenizer modes: resolve the configured counter once at startup,
  // beside the other startup profiles. The `provider` mode has no pre-route
  // credential/route seam yet, so the factory throws a named RangeError;
  // let it propagate so startup fails loudly rather than silently falling back
  // to the heuristic counter.
  const tokenizer = createSyncTokenizer(config.tokenizer)
  for (const plugin of firstPartyPlugins({
    identity: identityStack.plugins,
    registry,
    // The guardrail seams report every decision, including the
    // implicit allow of an observe-only deployment.
    guardrail: guardrail.options,
    // Gap 4: a guardrail data class can pin the route to a region.
    ...(guardrail.residency === undefined ? {} : { residency: guardrail.residency }),
    toolCalls: {
      decide: guardrailToolCallDecision(guardrail.options),
      onDecision: decision => metrics.decided(decision),
    },
    ...(authorize !== undefined ? { authorize } : {}),
    ...(cacheStore === undefined ? {} : {
      cacheL1: {
        store: cacheStore,
        l1: l1Policy,
        // One invalidation id, read per key. `registry.generation` changes
        // when a signed bundle installs, so a VM edit revokes cached answers
        // without waiting for keySaltVersion or TTL.
        invalidationIdOf: () => `${l1Policy.keySaltVersion}:${String(registry.generation)}`,
        // A hung Redis socket is a timed-out write in the background queue,
        // never a delayed response (the lookup has the same deadline).
        writeTimeoutMs: 100,
        defer: (_label, task, bytes) => cacheWrites.push(task, bytes),
      },
    }),
    // D-C1: the deployment's L0 policy plus each model's own facts. The plugin
    // runs at `cacheLookup`, before `route`, so the lookup is by address. The
    // global tokenizer's counter is injected as the stable-prefix estimator.
    cacheLookup: { l0: l0Policy, policyOf: request => cachePolicyOf(request.model), estimateTokens: tokenizer.count },
    ...(auditOptions === false ? {} : { audit: auditOptions }),
    ...(budgetOptions === false ? {} : { budget: budgetOptions }),
    // D-C05-8/D-C05-9: the compress phase has a producer only when the
    // deployment enabled it and the resolved stage is not `off`. A stage-off
    // config registers nothing, so the gate does not read a fake 100 % pass.
    // The global tokenizer's counter is injected for the fact's token counts.
    ...(compressionProfile !== undefined
      && config.compression?.enabled !== false
      && compressionProfile.stage !== 'off'
      ? { compression: { profile: compressionProfile, countTokens: tokenizer.count } }
      : {}),
    // The pricing step is always composed (decision 2, 2026-11-14): a
    // deployment whose models have no price still settles every row with an
    // `unpricedReason` instead of looking like an omission. `rateFor`
    // returns `undefined` for a SKU with no card, and the plugin records why.
    pricing: {
      // The card is resolved per request instant: a catalog refresh or a
      // registry generation can change the price without changing the
      // request path (D-BILL-1, D-BILL-2).
      rateFor: (sku, at) => rateFor(sku, at),
      sourceFor: sku => priceSourceOf(sku),
      ...(Object.keys(pricingOverrides).length === 0 ? {} : { overrides: pricingOverrides }),
    },
  })) {
    // The default set's route producer is replaced below so this composition
    // root can inject the deployment's readiness probe and cooldown. Skipping by
    // phase would also drop `cache.response`, which shares the slot on purpose
    // (D-C7: the L1 key names the served target).
    if (plugin.name === 'route.registry') continue
    runtime.use(plugin)
  }
  // A name the registry does not hold is no longer a route: the request names a
  // model address (`<provider>/<model>` or `<virtual_model>`), which the
  // registry resolves to its ordered pair list.
  runtime.use(routePlugin(routeOptions))
  // D67: a retryable upstream failure is retried on the same candidate, before
  // the stream commits. `retry.enabled: false` is the explicit opt-out; the
  // shipped defaults (5 attempts for a 429) apply otherwise, and every decision
  // is counted so a retry is never invisible.
  const retrySettings = retryConfig(config, configPath)
  // One egress policy, one credential resolver and one cache transform
  // serve every upstream path in this process.
  const upstreamEnvironment = upstreamEnvironmentOf(config, l0Policy)
  const baseDispatch = dispatchOf(registry, config, upstreamEnvironment)
  const onRetry = async (event: RetryEvent, route?: RouteDecision): Promise<void> => {
    metrics.retried(event)
    if (event.failureClass !== 'rate-limited' || route === undefined) return
    const targetId = route.targetId ?? cooldownTargetId(route.provider ?? 'unknown', route.model)
    await cooldown.cool(targetId, { ...(event.retryAfterMs !== undefined ? { retryAfterMs: event.retryAfterMs } : {}) })
  }
  const retryOptionsFor = retryOptionsFactory(retrySettings, onRetry)
  const retrying: UpstreamDispatch = retrySettings?.enabled === false
    ? baseDispatch
    : (request, scope, signal) => retryDispatch(() => baseDispatch(request, scope, signal), retryOptionsFor(request.route, signal, false))
  const dispatchWithFailover: UpstreamDispatch = (request, scope, signal) => {
    const candidates = request.candidates ?? (request.route === undefined ? [] : [request.route])
    if (candidates.length === 0) return retrying(request, scope, signal)
    const attempts: unknown[] = []
    request.metadata.set(FAILOVER_ATTEMPTS, attempts)
    return failoverDispatch(candidates, (candidate) => {
      request.route = candidate
      return retryDispatch(() => baseDispatch({ ...request, route: candidate }, scope, signal), retryOptionsFor(candidate, signal, true))
    }, {
      // The group's walk cap bounds the distinct providers one request may
      // touch; D67 still bounds retries inside one pair. A provider-form
      // address publishes no cap, and `maxAttemptsOf` then returns the default.
      maxAttempts: maxAttemptsOf(request),
      ...(signal !== undefined ? { signal } : {}),
      onCandidate: (candidate) => {
        // The route is re-pointed at the candidate being dialled; the attempt
        // counter is the `attempts` array (FAILOVER_ATTEMPTS), which
        // `X-Gateway-Fallback-Count` reads at head time. The old
        // `gateway.failover.count` metadata was a candidate index, never an
        // attempt count, and nothing reads it any more.
        request.route = candidate
      },
      onAttempt: attempt => attempts.push(attempt),
    })
  }
  // The product composition root owns the dsh-llm bridge. Provider
  // routes are replaced atomically when the registry commits a new generation;
  // model discovery remains backed by the live registry snapshot.
  //
  // dsh-llm is supplied by the harness and resolves to a second copy of its
  // package in cli's build graph. The adapter and the `llm/stream` hook are
  // structurally identical but nominally distinct across that copy, so these
  // two named casts cross only the branded type-identity boundary — runtime
  // validation still happens in registerAdapter/replace and in the runtime's
  // own hook dispatch. Keeping them together here (rather than scattered in
  // the composition root) gives a future bridge change one place to update.
  const asDshLlmAdapter = (adapter: GatewayLlmAdapter): never => adapter as never
  const asDshLlmStreamHook = (
    hook: (request: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>,
  ): never => hook as never
  await ctx.plugin(LlmRuntime)
  const llmAdapter = new GatewayLlmAdapter({
    dispatch: (request, scope, signal) => retrying(request, scope as RequestScope, signal),
    models: registry,
  })
  let llmGeneration = registry.generation
  const llmRegistration = ctx.llm.registerAdapter(
    registry.allProviders.map(provider => provider.id),
    asDshLlmAdapter(llmAdapter),
  )
  ctx.on('llm/stream', asDshLlmStreamHook(async function* (_request: unknown, next: () => AsyncIterable<unknown>) {
    if (registry.generation !== llmGeneration) {
      swapProviderRoutes(llmRegistration, registry.allProviders.map(provider => provider.id))
      llmGeneration = registry.generation
    }
    yield* next()
  }))
  // D68: the provider call is a phase contribution. The `upstream` phase
  // records the thunk for the route the previous phase selected; nothing dials
  // until the handler calls it.
  runtime.use(upstreamPlugin({
    dispatchFor: (request, scope) => (signal?: AbortSignal) => dispatchWithFailover(request, scope, signal),
  }))
  await runtime.ready()

  // D41/D60: the console's routing, pricing and plugin screens are read-only
  // views of the data plane's effective configuration. It is reported as a
  // snapshot — not a control surface — and the plugin inventory is the
  // runtime's own plan (runtime.inventory()).
  //
  // D63: the snapshot also carries the guardrail tally, so the console's
  // guardrail panel reports a real decision count. A startup-only
  // report would show zero forever, which is the exact lie the rule forbids, so the
  // snapshot is re-sent on a modest interval.
  const catalogTarget = options.catalogTarget ?? usageShipping
  if (catalogTarget !== undefined) {
    const reportCatalog = async (): Promise<void> => {
      const at = new Date()
      const priceSourceIds = currentModelPriceSourceIds(at)
      const response = await fetch(`${catalogTarget.url.replace(/\/$/, '')}/admin/runtime-report`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${catalogTarget.token}`,
        },
        body: JSON.stringify({
          generatedAt: at.toISOString(),
          models: registry.all.map(model => {
            const sourceId = priceSourceIds.get(model.id)
            return sourceId === undefined ? model : { ...model, priceSourceId: sourceId }
          }),
          // The console's Routing draft needs the provider facts to re-publish
          // an unchanged registry; without them every loaded provider reads as
          // missing an endpoint. A credentialRef is a reference name, never a
          // secret, and `headers`/`probe` stay registry.yaml-only, so this
          // report is not a second provider surface.
          providers: registry.allProviders.map(provider => ({
            id: provider.id,
            protocol: provider.protocol,
            ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
            ...(provider.credentialRef !== undefined ? { credentialRef: provider.credentialRef } : {}),
            ...(provider.region !== undefined ? { region: provider.region } : {}),
          })),
          rateCard: currentRateCard(at) ?? null,
          catalog: catalogSource?.status() ?? null,
          // Every declared source is listed, but only the selected one is ever
          // acquired; the others report `inactive` with no counts.
          sources: catalogSources.map(source => source.status()),
          // The console is served by the control plane, so its Data plane
          // status panel cannot read this process's /admin/api/status directly.
          // Ship the same installer status in the runtime report; the control
          // plane projects it back on GET /admin/api/status. Absent means no
          // bundle channel, never an invented status.
          ...(remoteBundle?.status() === undefined ? {} : { bundleStatus: remoteBundle.status() }),
          plugins: runtime.inventory(),
          guardrails: metrics.guardrailSnapshot() ?? null,
          // D-C05-8: the console reads the compress producer's status beside
          // the guardrails. An absent config block omits the field entirely
          // ("not configured"); a configured-but-disabled or stage-off data
          // plane reports enabled:false with its resolved stage.
          ...(config.compression === undefined
            ? {}
            : {
              compression: {
                enabled: config.compression.enabled !== false && compressionProfile?.stage !== 'off',
                stage: compressionProfile?.stage ?? 'off',
              },
            }),
          // The pack the data plane actually compiled, so the console can
          // render the real category set and mark a policy key that no
          // detector produces. A read-only snapshot, like the plugin plan.
          guardrailRules: guardrail.report(),
          // The same report carries the counters the Overview's gate
          // line, fleet, provider and cache panels read. The counters began
          // when the process did (`timeOrigin`), so the panel can say what
          // window its numbers cover.
          telemetry: metrics.telemetrySnapshot(new Date(performance.timeOrigin)),
          // The console's Spent bar reads the live reservation counters, not
          // the shipped-usage roll-up: a deployment with usage shipping off
          // still enforces budgets, so an empty ledger would be a false zero.
          // `null` means no verified snapshot is loaded yet.
          budgetConsumption: await liveBudgetConsumption({
            snapshot: budgetReloader?.current(),
            state,
          }),
        }),
      })
      if (!response.ok) throw new Error(`the control plane answered ${response.status} for /admin/runtime-report`)
    }
    const report = (): void => {
      reportCatalog().catch((error) => {
        diagnostic('error', {
          type: 'catalog',
          event: 'report-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      })
    }
    report()
    // `unref` so a data plane with no other work can still exit on a signal.
    setInterval(report, 30_000).unref()

    // The catalog carries the same counters every 30 s for durability and for
    // older consoles; the Overview's live panels need them sooner. Publish the
    // telemetry object alone on a short interval so a gate reads at most
    // LIVE_TELEMETRY_INTERVAL_MS old without re-sending the whole catalog.
    defer('live-telemetry', startLiveTelemetryPublisher({
      target: catalogTarget,
      snapshot: () => metrics.telemetrySnapshot(new Date(performance.timeOrigin)),
    }))
  }

  let control: GatewayServerControl | undefined
  // The seam the HTTP server was built against. It prefers the thunk the
  // `upstream` phase recorded, so the phase — not this function — owns the
  // endpoint decision; a request that never ran the phases keeps the retrying
  // fallback rather than dialling a guess.
  const dispatch: UpstreamDispatch = (request, scope, signal) =>
    request.dispatch === undefined ? dispatchWithFailover(request, scope, signal) : request.dispatch(signal)
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch,
    // D-C1: the Messages interface. The route returns 501 without this, which
    // is why the L0 claim had no call site before.
    anthropic: anthropicPassthroughOf(registry, config, l0Policy, upstreamEnvironment),
    metrics,
    // A proxy is trusted by its socket address, not by a header.
    // Workload identity depends on this verdict, so the list is explicit.
    ...(config.trustedProxies === undefined ? {} : { trustedProxies: config.trustedProxies }),
    // The L0 plan header is not an L1 fact: the plan is what `cacheLookup`
    // recorded before the route, so the opt-out has to hold with L1 off too.
    // Hoisting it here is what makes the L1-off branch obey it — the flag used
    // to travel only inside `cache`, which is passed only when a store exists.
    planHeader: policy.exposePlanHeader,
    ...(cacheStore === undefined
      ? {}
      : {
        cache: {
          // The same resolved L1 object the plugins received, not a
          // second hand-built projection with its own defaults.
          l1: l1Policy,
          singleFlight: cacheFlight,
          ...(cacheStore === undefined ? {} : { stats: () => cacheStore.stats() }),
          // D-C2: the same linter and advisor the CLI exposes, so the console
          // and a CI job cannot disagree with the command line.
          api: {
            lint: (text: string) => {
              const findings = lintPrefix(text)
              return { clean: findings.length === 0, findings }
            },
            economics: (query: { model: string; prefixTokens: number; calls: number }) =>
              economicsFor(query.model, registryFile.path, query.prefixTokens, query.calls),
          },
        },
      }),
    ...(upstreamProbes.configured || bundleMode
      ? {
        readiness: {
          ...(upstreamProbes.configured ? { upstreams: upstreamProbes } : {}),
          ...(!bundleMode ? {} : {
            bundleStatus: () => {
              const status = remoteBundle!.status()
              // Project away explicit `undefined`: the readiness port declares
              // optional fields without it (exactOptionalPropertyTypes).
              return {
                ...(status.appliedVersion === undefined ? {} : { appliedVersion: status.appliedVersion }),
                ...(status.generation === undefined ? {} : { generation: status.generation }),
                // The bundle report is a state, not a sparse set of events:
                // an empty list says "no pending restart / no degradation",
                // which is different from "not reported".
                pendingSections: status.pendingSections,
                degradations: status.degradations,
                // Per-section apply failures are reported, never enforced: a
                // failing section still answers 200 from /readyz. Keep
                // it absent rather than `undefined` for exactOptionalPropertyTypes.
                ...(status.sectionErrors === undefined ? {} : { sectionErrors: status.sectionErrors }),
                ...(status.lastRejection === undefined ? {} : { lastRejection: status.lastRejection }),
                ...(status.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: status.lastVerifiedAt }),
              }
            },
          }),
        },
      }
      : {}),
    // D66: the status snapshot reports the posture the startup check resolved.
    policyPosture: posture,
    ...(spanExporter === undefined ? {} : { spanSink: span => spanExporter.export(span) }),
    policyVersion: () => {
      return installedPolicyVersion === undefined ? undefined : String(installedPolicyVersion)
    },
    onScrape: () => {
      metrics.setLedgerPending(ledger.buffered)
      metrics.setBudgetSnapshotAge(budgetReloader?.ageSeconds())
    },
    onControl: (value) => {
      control = value
    },
    ...(auditStatus === undefined ? {} : { auditStatus }),
    onUsage: (record) => {
      if (ledger.record(record)) metrics.ledgerAccepted(1)
      shipper?.enqueue(record)
    },
    // One JSON line per request, carrying the per-phase latency rows.
    // The access fields stay flat; the facade adds only envelope keys.
    accessLog: entry => logger.emit({
      level: 'info',
      type: 'access',
      component: 'gateway.http',
      event: 'request.completed',
      ...entry,
    }),
    // The response text is retained only for `full_payload`.
    captureAuditPayload: audit.enabled && audit.mode === 'full_payload',
    console: {
      ...(consoleKey !== undefined ? { key: consoleKey } : {}),
    },
  }))
  defer('gateway-server', () => serverFiber.dispose())
  await serverFiber

  // The staged `deploymentConfig` was merged at the top of this start,
  // so it is applied once. Clear the marker only now that the listeners are
  // bound: an earlier failure must leave the stage in place for the next
  // attempt, and this runs only on the successful startup path — never from a
  // generic cleanup. A non-ENOENT failure is a named startup refusal rather
  // than a silent re-apply on the next restart.
  if (bundleMode) {
    const stagedPath = resolve(resolvePaths(config, configPath).dataDir, STAGED_DEPLOYMENT_CONFIG)
    try {
      await unlink(stagedPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new StartupError({
          stage: 'config',
          cause: 'the applied staged deploymentConfig could not be cleared',
          path: stagedPath,
          expected: 'the staged file to be removed after a successful bind',
          received: error instanceof Error ? error.message : String(error),
          resolvedConfig: configPath,
          next: 'remove the staged file so the next restart does not re-apply it',
        })
      }
    }
  }

  // The in-process evaluator is the air-gapped half of the rule set.
  // It is opt-in, because Prometheus is the production consumer and a second
  // alerting loop on every pod is duplicate paging unless the operator asked.
  const alertsConfig = config.observability?.alerts
  let alertsTimer: NodeJS.Timeout | undefined
  if (alertsConfig !== undefined && alertsConfig.enabled !== false) {
    const evaluator = new AlertEvaluator()
    // Validation refuses a non-positive interval; never clamp a bad policy
    // into a busy timer.
    const intervalMs = (alertsConfig.intervalSec ?? 60) * 1_000
    alertsTimer = setInterval(() => {
      for (const alert of evaluator.evaluate(metrics.registry)) {
        logger.emit({
          level: 'warn',
          type: 'alert',
          component: 'gateway.alert',
          event: 'alert.fired',
          alert: alert.id,
          summary: alert.summary,
          severity: alert.severity,
          value: alert.value,
          at: alert.at,
        })
      }
    }, intervalMs)
    alertsTimer.unref()
    defer('alerts', () => {
      if (alertsTimer !== undefined) {
        clearInterval(alertsTimer)
        alertsTimer = undefined
      }
    })
  }

  const boundPort = webServer.port ?? port
  logger.emit({
    level: 'info',
    type: 'lifecycle',
    component: 'gateway.lifecycle',
    event: 'lifecycle.ready',
    durationMs: Date.now() - startedAt,
    port: boundPort,
  })
  return {
    base: `http://${host}:${boundPort}`,
    port: boundPort,
    drainGraceMs: DEFAULT_DRAIN_GRACE_MS,
    auditBacklog: () => ({
      records: auditWrites?.pendingRecords ?? 0,
      bytes: auditWrites?.pendingBytes ?? 0,
      dropped: auditWrites?.droppedItems ?? 0,
    }),
    drain: async (graceMs?: number) => {
      const result = await (control?.drain(graceMs) ?? { drained: true, inFlight: 0, waitedMs: 0 })
      await cacheWrites.flush()
      await flushAudit('drain')
      // Logging flush is last: requests have settled and the evidence queues
      // have drained. Its own 3 s budget is a sub-budget of the 30 s grace.
      logger.emit({
        level: 'info',
        type: 'lifecycle',
        component: 'gateway.lifecycle',
        event: 'lifecycle.drained',
        durationMs: result.waitedMs,
        aborted: !result.drained,
      })
      await logger.flush('drain')
      return result
    },
    reloadBudgets: async () => {
      // A co-located writer calls this after a commit instead of signalling.
      // Bundle mode has no poll to force: the next emitted generation installs
      // its `budget` section.
      await readBudgetSnapshot?.()
    },
    policyVersion: () => installedPolicyVersion,
    bundleStatus: () => remoteBundle?.status(),
    dispose: async () => {
      await remoteBundle?.stop()
      if (alertsTimer !== undefined) {
        clearInterval(alertsTimer)
        alertsTimer = undefined
      }
      if (catalogTimer !== undefined) {
        clearInterval(catalogTimer)
        catalogTimer = undefined
      }
      if (onCatalogSighup !== undefined) {
        process.off('SIGHUP', onCatalogSighup)
        onCatalogSighup = undefined
      }
      if (onBudgetSighup !== undefined) {
        process.off('SIGHUP', onBudgetSighup)
        onBudgetSighup = undefined
      }
      // The logger closes before the fibers go; close() always resolves and
      // reports leftovers instead of wedging the SIGTERM chain.
      retireDiagnostics(logger)
      await logger.close()
      // The span log is evidence like the ledger: flush it before the fibers go.
      await spanExporter?.close().catch(() => undefined)
      // The chain close is the last mandatory publication point: anchor the
      // final head and ship what is left before the process stops.
      await flushAudit('close')
      await cacheWrites.close()
      await exporter?.stop()
      await serverFiber.dispose()
      await webFiber.dispose()
      await shipper?.close()
      await ledger.close()
      await witnessDatabase?.close()
      await shared?.close()
    },
  }
}

/**
 * Run `serve` until a signal arrives.
 *
 * With no `only`, the embedded control plane starts first and the data plane
 * is wired to it (D-C09-1). A failure in either plane unwinds the one that did
 * start; a signal drains the data plane, then disposes the control plane.
 * @param options - the config and listen overrides.
 * @returns when the process is asked to stop.
 */
export async function runServe(options: StartOptions): Promise<void> {
  if (options.only === 'control-plane') {
    const { runControlServe } = await import('./control.ts')
    await runControlServe({
      config: options.config,
      configPath: options.configPath,
      ...(options.registryPath !== undefined ? { registryPath: options.registryPath } : {}),
      ...(options.open === true ? { open: true } : {}),
    })
    return
  }

  let control: RunningControlPlane | undefined
  let applyGuardrailRules: ((rules: readonly GuardrailCustomRule[], policy: GuardrailPolicy) => void) | undefined
  /**
   * The chain the data plane will open, handed to the control plane's egress
   * search. Declared before the control plane starts because the accessor is
   * lazy: the data plane does not exist yet.
   */
  let egressSource: EgressChainSource | undefined
  /**
   * The price source's document is acquired in `startGateway`, after the
   * control plane has started. Hold a forwarder until that reader is installed.
   */
  const priceDocument = lateBoundPriceSourceDocumentReader()
  let startOptions = options
  if (options.only !== 'data-plane') {
    const { startControlPlane, derivedAuditEvidenceOf } = await import('./control.ts')
    // Composition-root handoff: with no explicit chain, the data plane's
    // resolved audit path and checkpoint anchor log are the verifier's chain.
    const derivedAudit = derivedAuditEvidenceOf(options.config, options.configPath)
    const controlConfig: CliConfig = derivedAudit === undefined
      ? options.config
      : {
        ...options.config,
        controlPlane: { ...controlSectionOf(options.config), audit: derivedAudit },
      }
    try {
      control = await startControlPlane({
        config: controlConfig,
        configPath: options.configPath,
        diagnostic,
        ...(options.registryPath !== undefined ? { registryPath: options.registryPath } : {}),
        ...(options.forcePruneBundles ? { forcePruneBundles: true } : {}),
        egress: () => egressSource,
        onGuardrailRules: (rules, policy) => applyGuardrailRules?.(rules, policy),
        priceSourceDocument: priceDocument.reader,
      })
    } catch (error) {
      // The control plane owns no part of the data plane; there is nothing to
      // unwind here. Re-throw the structured diagnostic unchanged.
      throw error
    }
    const runningControl = control
    startOptions = {
      ...options,
      config: withEmbeddedControlPlane(options.config, control, options.configPath),
      // The console reads its catalog from the control plane. Report to it
      // even when usage replication is disabled, so the plugin inventory (and
      // therefore the Overview's gate line) reflects this data plane.
      catalogTarget: { url: `${control.base}/admin/api`, token: control.adminToken },
      pricingSettings: org => runningControl.pricingSettings(org),
      onGuardrailRulesReady: (apply) => { applyGuardrailRules = apply },
      onPriceSourceDocumentReady: priceDocument.install,
      onAuditChain: (source) => {
        egressSource = source
        options.onAuditChain?.(source)
      },
    }
  }

  let gateway: RunningGateway
  try {
    gateway = await startGateway(startOptions)
  } catch (error) {
    await control?.dispose().catch(() => undefined)
    throw error
  }

  // The guardrail pack is composed inside startGateway, after the control
  // plane starts. Re-apply any stored authored rules now so a restart keeps
  // the same enforcement instead of silently reverting to the startup pack.
  if (applyGuardrailRules !== undefined && control !== undefined) {
    const evidence = new SqliteDatabase(control.databasePath)
    try {
      await ControlPlaneStore.migrate(evidence)
      const store = new ControlPlaneStore(evidence)
      const stored = await store.loadGuardrailPolicy({ orgId: control.orgId })
      if (stored !== undefined) {
        const rules = normalizeGuardrailRules((stored as { rules?: unknown }).rules)
        if (rules.length > 0) applyGuardrailRules(rules, stored)
      }
    } finally {
      await evidence.close()
    }
  }

  console.log(t('cli.serve.banner', { base: gateway.base }))
  console.log(t('cli.serve.models', { base: gateway.base }))
  console.log(t('cli.serve.chat', { base: gateway.base }))
  console.log(t('cli.serve.messages', { base: gateway.base }))
  console.log(t('cli.serve.health', { base: gateway.base }))
  console.log(t('cli.serve.readiness', { base: gateway.base }))
  if (control !== undefined) {
    console.log(t('cli.serve.controlPlane', { base: control.base }))
    console.log(t('cli.serve.consoleAdmin', { base: control.base }))
    if (!control.consoleBuilt) console.log(t('cli.serve.consoleNotBuilt'))
    // Without the configured branch an `admin` run whose token is configured
    // prints no credential at all; the shared hint keeps both servers honest.
    printAdminTokenHint(control)
  }
  console.log(t('cli.serve.identity', {
    identity: options.config.identityFile
      ?? ((options.config.apiKeys?.length ?? 0) > 0 ? t('cli.serve.devKey') : t('cli.serve.identityBundle')),
  }))
  console.log(t('cli.serve.ledger', { ledger: resolve(resolvePaths(options.config, options.configPath).ledger) }))

  if (options.open === true) {
    const url = control?.consoleUrl ?? `${gateway.base}/console`
    // The banner already named a missing build; opening a 503 is not a
    // convenience. The helper owns the opening line and the headless warning.
    if (control === undefined || control.consoleBuilt) {
      await openConsole(url, consoleCredentialsOf(options.config, control).token)
    }
  }

  await new Promise<void>((resolvePromise) => {
    // One listener pair, removed on the first signal: the second SIGTERM (or
    // SIGINT) then takes the default disposition and terminates at once. That
    // is the operator's hard stop, and it is why the first path must not leave
    // a listener behind.
    const shutdown = (signal: string): void => {
      signalStop()
      console.log(`\n${t('cli.serve.draining', { signal })}`)
      // The same drain the edge tier triggers, under the same grace deadline
      //. A backlog that outlives the window is reported as unwritten and
      // the process exits non-zero, rather than staying alive indefinitely.
      void shutdownWithDeadline({
        graceMs: gateway.drainGraceMs,
        drain: async () => {
          const result = await gateway.drain()
          if (!result.drained) {
            console.log(t('cli.serve.drainTimeout', { inFlight: result.inFlight, waitedMs: Math.round(result.waitedMs) }))
          }
        },
        dispose: async () => {
          await gateway.dispose()
          await control?.dispose().catch(() => undefined)
        },
        remainder: () => gateway.auditBacklog(),
        report: text => console.error(`aifudogs: ${text}`),
        exit: code => process.exit(code),
      }).then(() => resolvePromise())
    }
    const onSigint = (): void => shutdown('SIGINT')
    const onSigterm = (): void => shutdown('SIGTERM')
    function signalStop(): void {
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
    }
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)
  })
}
