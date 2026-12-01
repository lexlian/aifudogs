// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs doctor` — a live, structured diagnostic.
 *
 * Unlike `config check`, doctor touches the things a start would touch: the
 * identity document, the ledger directory, the configured upstream, the shared
 * state service, the running data plane's plugin plan and the vendored tree. It
 * exits non-zero when a check fails; `--strict` promotes a warning to a failure.
 *
 * D-C09-4: the three checks after `upstream` are read-only. A section that is
 * simply absent is a `warn` (the gateway is allowed to run without it); a
 * section that is configured and broken is a `fail`. The edge-tier streaming
 * probe is deliberately not here: it needs a live edge and lives in
 * `tests/integration/edge-probe.spec.ts`.
 */

import { access, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LocalIdentity } from '@aifudogs/gateway-identity'
import { createEnvironmentCredentialResolver, credentialFromProvider } from '@aifudogs/gateway-routing'
import { listProviderModels } from '@aifudogs/gateway-provider'
import { PHASE_ORDER } from '@aifudogs/gateway-plugin'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { t } from '@aifudogs/gateway-i18n'
import type { CliConfig, UsageShipConfig } from './config.ts'
import { consoleCredentialsOf, dataPlaneConnectionOf, deriveUsageShip, resolvePaths } from './config.ts'
import { controlConnectionOf } from './control.ts'
import { AdminApiError, createAdminClient } from './admin-client.ts'

/** The status vocabulary. Any other value is a defect, not a red mark. */
export const DOCTOR_STATUSES = ['ok', 'warn', 'fail'] as const

/** One doctor status. */
export type DoctorStatus = (typeof DOCTOR_STATUSES)[number]

/** One check. */
export interface DoctorCheck {
  /** The check's name. */
  readonly name: string
  /** `ok`, `warn`, or `fail`. */
  readonly status: DoctorStatus
  /** A one-line detail. */
  readonly detail: string
}

/** The doctor's report. */
export interface DoctorReport {
  /** Whether the run passed: no `fail`, and under `--strict` no `warn` either. */
  readonly ok: boolean
  /** The checks, in order. */
  readonly checks: readonly DoctorCheck[]
}

/** What a probe decides; the check's name comes from the table's i18n key. */
interface ProbeResult {
  readonly status: DoctorStatus
  readonly detail: string
}

/** The inputs every probe reads; `runDoctor` builds one context per run. */
interface DoctorContext {
  readonly config: CliConfig
  readonly configPath: string
  readonly models: readonly ModelDescriptor[]
  readonly providers: readonly ModelProvider[] | ReadonlyMap<string, ModelProvider>
}

/** One row of the doctor table: an id, its i18n key, and its probe. */
interface DoctorCheckDef {
  readonly key: string
  readonly probe: (ctx: DoctorContext) => Promise<ProbeResult> | ProbeResult
}

/** Attach the row's name to a probe's decision. */
function named(row: DoctorCheckDef, result: ProbeResult): DoctorCheck {
  return { name: t(row.key), ...result }
}

/**
 * The configured upstream, if any.
 *
 * The registry is the source of truth (D69, D71): the first target whose
 * provider declares an endpoint is the one a route can dial. The `upstream`
 * shorthand is the transitional fallback for a deployment with no registry
 * endpoint.
 * @param config - the deployment configuration.
 * @param models - the registry descriptors.
 * @param providers - the providers their targets name, as a list or an id-keyed map.
 * @returns the upstream, or `undefined` when the deployment is mock-only.
 */
function upstreamOf(
  config: CliConfig,
  models: readonly ModelDescriptor[],
  providers: readonly ModelProvider[] | ReadonlyMap<string, ModelProvider>,
): { baseUrl: string; apiKeyEnv?: string } | undefined {
  const byId = Array.isArray(providers)
    ? new Map((providers as readonly ModelProvider[]).map(provider => [provider.id, provider]))
    : providers as ReadonlyMap<string, ModelProvider>
  for (const model of models) {
    for (const target of model.targets ?? []) {
      const provider = byId.get(target.provider)
      if (provider?.baseUrl === undefined || provider.baseUrl.length === 0) continue
      return {
        baseUrl: provider.baseUrl,
        ...(provider.credentialRef !== undefined ? { apiKeyEnv: provider.credentialRef } : {}),
      }
    }
  }
  if (config.upstream !== undefined) return config.upstream
  return undefined
}

/**
 * Probe the configured shared state (D-C09-4).
 *
 * Absent is a warn. A configured Redis that cannot be constructed, connected
 * or pinged is a fail — the same failure a start would raise.
 * @param config - the deployment config.
 * @returns a check.
 */
async function stateProbe(config: CliConfig): Promise<ProbeResult> {
  const redis = config.state?.redis
  if (redis === undefined) return { status: 'warn', detail: t('cli.doctor.stateAbsent') }
  const url = (redis as { url?: unknown }).url
  if (typeof url !== 'string' || url.trim().length === 0) {
    return { status: 'fail', detail: t('cli.doctor.detail', { path: 'state.redis.url', message: t('cli.state.urlMissing') }) }
  }
  let Redis: (typeof import('ioredis'))['Redis']
  try {
    ({ Redis } = await import('ioredis'))
  } catch {
    return { status: 'fail', detail: t('cli.doctor.detail', { path: url, message: t('cli.state.driverMissing') }) }
  }
  const client = new Redis(url, {
    lazyConnect: true,
    retryStrategy: (attempt: number) => (attempt > 2 ? null : 200),
    connectTimeout: 2_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  })
  try {
    await client.connect()
    await client.ping()
    client.disconnect()
    return { status: 'ok', detail: t('cli.doctor.stateOk', { url }) }
  } catch (error) {
    client.disconnect()
    return {
      status: 'fail',
      detail: t('cli.doctor.detail', { path: url, message: error instanceof Error ? error.message : String(error) }),
    }
  }
}

/** Probe the shared state with the name from the table. */
export async function stateCheck(config: CliConfig): Promise<DoctorCheck> {
  return named(DOCTOR_CHECKS.state!, await stateProbe(config))
}

/** One entry of the runtime's reported plan. */
interface ReportedPlanEntry {
  readonly name?: unknown
  readonly phases?: readonly { readonly phase?: unknown }[]
}

/**
 * Read the running data plane's plugin plan and validate its phases.
 *
 * The plan is fixed at startup, so a read of `/admin/api/status` is the same
 * plan the gateway enforces (D60). Unreachable is a warn — `doctor` is useful
 * before the server starts — but a reported unknown phase is a fail.
 * @param config - the deployment config.
 * @returns a check.
 */
async function pluginProbe(config: CliConfig): Promise<ProbeResult> {
  const base = dataPlaneConnectionOf(config).url
  const key = consoleCredentialsOf(config).key
  const client = createAdminClient({ baseUrl: `${base}/admin/api`, token: key, timeoutMs: 2_000 })
  let body: { plugins?: { plan?: readonly ReportedPlanEntry[]; active?: unknown } }
  try {
    body = await client.call<typeof body>('GET', '/status')
  } catch (error) {
    const message = error instanceof AdminApiError
      ? `HTTP ${error.status}`
      : error instanceof Error ? error.message : String(error)
    return {
      status: 'warn',
      detail: t('cli.doctor.pluginsUnobserved', { message }),
    }
  }
  const plan = body.plugins?.plan
  if (plan === undefined) {
    return { status: 'warn', detail: t('cli.doctor.pluginsUnobserved', { message: 'the status route reported no plan' }) }
  }
  const known = new Set<string>(PHASE_ORDER)
  for (const entry of plan) {
    for (const phase of entry.phases ?? []) {
      const value = typeof phase.phase === 'string' ? phase.phase : ''
      if (!known.has(value)) {
        return {
          status: 'fail',
          detail: t('cli.doctor.pluginsInvalid', { message: `${String(entry.name ?? 'a plugin')} -> ${value || '(empty)'}` }),
        }
      }
    }
  }
  const handlers = plan.reduce((total, entry) => total + (entry.phases?.length ?? 0), 0)
  return { status: 'ok', detail: t('cli.doctor.pluginsOk', { plugins: plan.length, handlers }) }
}

/** Probe the running plan with the name from the table. */
export async function pluginPlanCheck(config: CliConfig): Promise<DoctorCheck> {
  return named(DOCTOR_CHECKS.plugins!, await pluginProbe(config))
}

/** The stable name of the live price-source row (not a table/i18n key). */
export const PRICE_SOURCE_CHECK_NAME = 'price-source'

/** The reported source status; every field is untrusted until checked. */
interface ReportedPriceSourceStatus {
  readonly id?: unknown
  readonly kind?: unknown
  readonly source?: unknown
  readonly state?: unknown
  readonly digest?: unknown
  readonly sha256?: unknown
  readonly website?: unknown
  readonly revision?: unknown
  readonly fetchedAt?: unknown
  readonly ageSeconds?: unknown
  readonly stale?: unknown
  readonly lastError?: unknown
}

/**
 * Report the source the running data plane actually bills from.
 *
 * This is a live check like the gateway-bundle one: it reads the data plane's
 * status route rather than guessing from config. An unreachable listener is a
 * warn (`doctor` is useful before `serve`); a source that reports `stale` is a
 * fail. The ETag is labelled a transport revision and is never described as a
 * digest or a version. `main` URLs and missing pins are named warnings.
 * @param config - the deployment config.
 * @returns the named check.
 */
export async function priceSourceCheck(config: CliConfig): Promise<DoctorCheck> {
  const base = dataPlaneConnectionOf(config).url
  const key = consoleCredentialsOf(config).key
  const client = createAdminClient({ baseUrl: `${base}/admin/api`, token: key, timeoutMs: 2_000 })
  let status: ReportedPriceSourceStatus | undefined
  // The effective exchange-rate source lives in the control plane: config
  // seeds it, the console can override it. Ask, rather than guessing from
  // the (possibly overridden) deployment file.
  let rateSource: string | undefined
  try {
    const body = await client.call<{ catalog?: ReportedPriceSourceStatus | null }>('GET', '/status')
    status = body.catalog ?? undefined
    try {
      const value = await client.call<{ source?: unknown }>('GET', '/admin/pricing/settings')
      if (typeof value.source === 'string') rateSource = value.source
    } catch (error) {
      // A non-ok settings route is not fatal here: the status report is the
      // primary answer. A transport failure still falls through to the warn.
      if (!(error instanceof AdminApiError)) throw error
    }
  } catch (error) {
    const message = error instanceof AdminApiError
      ? `HTTP ${error.status}`
      : error instanceof Error ? error.message : String(error)
    return {
      name: PRICE_SOURCE_CHECK_NAME,
      status: 'warn',
      detail: `the data plane did not report a price source: ${message}`,
    }
  }
  if (status === undefined) {
    return { name: PRICE_SOURCE_CHECK_NAME, status: 'warn', detail: 'no price source reported; no source is being acquired' }
  }
  const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined
  const id = text(status.id) ?? text(status.source) ?? 'unknown'
  const kind = text(status.kind) ?? 'unknown'
  const state = text(status.state) ?? (status.stale === true ? 'stale' : 'unknown')
  const digest = text(status.digest) ?? (text(status.sha256) !== undefined ? `pin ${text(status.sha256)}` : undefined) ?? 'none'
  const revision = text(status.revision)
  const age = typeof status.ageSeconds === 'number' ? `; age ${status.ageSeconds}s` : ''
  const extra = status.stale === true && text(status.lastError) !== undefined ? `; ${text(status.lastError)}` : ''
  const warnings: string[] = []
  const website = text(status.website)
  if (website !== undefined && website.includes('/main/')) {
    warnings.push('a rolling main URL is development only; pin a 40-hex commit')
  }
  if (text(status.sha256) === undefined && kind !== 'seed') {
    warnings.push('no sha256 pin configured')
  }
  const transport = revision !== undefined ? `; transport revision ${revision}` : ''
  const warningText = warnings.length > 0 ? `; warning: ${warnings.join('; ')}` : ''
  const effectiveRate = rateSource ?? (config.pricing?.exchange === undefined ? 'none' : 'config')
  const detail = `selected ${id} (${kind}); state ${state}; digest ${digest}${transport}${age}${extra}; rate source ${effectiveRate}${warningText}`
  return {
    name: PRICE_SOURCE_CHECK_NAME,
    status: status.stale === true ? 'fail' : 'ok',
    detail,
  }
}

/**
 * Compare the vendored tree with the manifest table (D-C09-4).
 *
 * A missing directory the manifest names is a fail; no `vendor/` at all is a
 * warn, because the published bundle has no checkout beside it.
 * @param root - the repository root.
 * @returns a check.
 */
async function vendorProbe(root: string): Promise<ProbeResult> {
  const vendor = join(root, 'vendor')
  const readme = join(vendor, 'README.md')
  if (!existsSync(readme)) return { status: 'warn', detail: t('cli.doctor.vendorAbsent') }
  let listed: string[]
  try {
    const text = await readFile(readme, 'utf8')
    listed = [...text.matchAll(/^\|\s*`([^`]+)\/\s*`/gm)].map(match => match[1] ?? '').filter(entry => entry.length > 0)
  } catch (error) {
    return {
      status: 'fail',
      detail: t('cli.doctor.detail', { path: readme, message: error instanceof Error ? error.message : String(error) }),
    }
  }
  const present = new Set(await readdir(vendor).catch(() => [] as string[]))
  const missing = listed.filter(entry => !present.has(entry))
  if (missing.length > 0) {
    return { status: 'fail', detail: t('cli.doctor.vendorMissing', { dirs: missing.join(', ') }) }
  }
  return { status: 'ok', detail: t('cli.doctor.vendorOk', { count: listed.length }) }
}

/** Probe the vendored tree with the name from the table. */
export async function vendorCheck(root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../')): Promise<DoctorCheck> {
  return named(DOCTOR_CHECKS.vendor!, await vendorProbe(root))
}

/** The four checks that used to be written inline in `runDoctor`. */
function configProbe(ctx: DoctorContext): ProbeResult {
  return { status: 'ok', detail: ctx.configPath }
}

async function identityProbe(ctx: DoctorContext): Promise<ProbeResult> {
  if (ctx.config.identityFile === undefined) {
    // Loopback development keys and control-plane virtual keys are credential
    // families too. Reporting "standalone" for them would contradict the
    // running gateway, which authenticates every request through one of them.
    const apiKeys = ctx.config.apiKeys?.length ?? 0
    if (apiKeys > 0) {
      return { status: 'ok', detail: t('cli.doctor.apiKeys', { count: apiKeys }) }
    }
    // D40: with no local family the control plane's signed key set is the
    // identity source, and `serve` runs the control plane by default. This is
    // the same family the startup banner reports.
    return { status: 'ok', detail: t('cli.doctor.bundleKeys') }
  }
  const path = resolve(ctx.config.identityFile)
  try {
    const identity = await LocalIdentity.load(path)
    return {
      status: 'ok',
      detail: t('cli.doctor.identityOk', { count: identity.keys.records.length, path }),
    }
  } catch (error) {
    return {
      status: 'fail',
      detail: t('cli.doctor.detail', { path, message: error instanceof Error ? error.message : String(error) }),
    }
  }
}

async function ledgerProbe(ctx: DoctorContext): Promise<ProbeResult> {
  const ledger = resolve(resolvePaths(ctx.config, ctx.configPath).ledger)
  try {
    await mkdir(dirname(ledger), { recursive: true })
    await access(dirname(ledger))
    return { status: 'ok', detail: ledger }
  } catch (error) {
    return {
      status: 'fail',
      detail: t('cli.doctor.detail', { path: ledger, message: error instanceof Error ? error.message : String(error) }),
    }
  }
}

async function upstreamProbe(ctx: DoctorContext): Promise<ProbeResult> {
  const upstream = upstreamOf(ctx.config, ctx.models, ctx.providers)
  if (upstream === undefined) {
    return { status: 'warn', detail: t('cli.doctor.noUpstream') }
  }
  try {
    const resolver = createEnvironmentCredentialResolver()
    const credentialTarget = credentialFromProvider(upstream.apiKeyEnv === undefined ? {} : { credentialRef: upstream.apiKeyEnv })
    const listed = await listProviderModels({
      baseUrl: upstream.baseUrl,
      credential: { resolver, ...credentialTarget },
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5_000) }),
    })
    return {
      status: 'ok',
      detail: t('cli.doctor.upstreamOk', { baseUrl: upstream.baseUrl, count: listed.length }),
    }
  } catch (error) {
    return {
      status: 'fail',
      detail: t('cli.doctor.detail', { path: upstream.baseUrl, message: error instanceof Error ? error.message : String(error) }),
    }
  }
}

/**
 * The one doctor table: id → i18n key → probe, in report order.
 *
 * The object's insertion order IS the check order; `runDoctor` and the
 * rendering test both read it, so neither keeps a second copy of the names.
 */
/**
 * The deployment preconditions for non-zero Overview spend.
 *
 * The shipped roll-up reads the usage ledger; without usage shipping there are
 * no rows, and without a budget source there is no target to attribute them to.
 * The live counter fallback is per-process and resets on restart, so a missing
 * shipped path is reported as a warning rather than hidden. A
 * *configured* path that cannot work is a failure, judged against the same
 * derivation `serve` uses rather than against the raw file.
 */
function spendProbe(config: CliConfig, configPath: string): ProbeResult {
  const budgets = config.budgets !== undefined
  const section = config.usageShip
  if (section === undefined || section.enabled === false) {
    return budgets
      ? { status: 'warn', detail: 'usage shipping off; only the per-process live counter can show spend, and it resets on restart' }
      : { status: 'warn', detail: 'usage shipping off and no budget source configured; Overview spend stays at no settled cost' }
  }
  // `usageShip` is split: the managed section carries the switch, and `serve`
  // derives the transport from the embedded control plane. Judging the raw file
  // here would fail a deployment the gateway starts happily, so derive too.
  const embedded = config.controlPlane === undefined ? undefined : controlConnectionOf(config)
  let shipping: UsageShipConfig | undefined = section
  if (embedded !== undefined) {
    const derived = deriveUsageShip(config, embedded.url, embedded.adminToken)
    if (derived.foreignUrl !== undefined) {
      return {
        status: 'fail',
        detail: `${configPath}: usageShip.url names ${derived.foreignUrl}, but the embedded control plane is `
          + `${embedded.url}/admin/api; point it at the embedded control plane or run serve --only data-plane`,
      }
    }
    shipping = derived.config.usageShip
  }
  if (shipping?.url === undefined) {
    return {
      status: 'fail',
      detail: `${configPath}: usage shipping is on but names no control-plane URL; `
        + 'set usageShip.url, or add a controlPlane block serve derives it from',
    }
  }
  // An embedded control plane mints an admin token at startup when the file
  // names none, so only a deployment shipping to a separate plane owes one here.
  const token = shipping.token
    ?? (shipping.tokenEnv !== undefined ? process.env[shipping.tokenEnv] : undefined)
    ?? process.env.AIFUDOGS_CONTROL_ADMIN_KEY
  if (token === undefined && embedded === undefined) {
    return {
      status: 'fail',
      detail: `${configPath}: usage shipping is on but names no token; `
        + 'set usageShip.token or usageShip.tokenEnv, or export AIFUDOGS_CONTROL_ADMIN_KEY',
    }
  }
  const derivedNote = embedded === undefined
    ? ''
    : ` (transport derived from the embedded control plane at ${embedded.url}/admin/api)`
  if (!budgets) {
    return {
      status: 'warn',
      detail: 'usage shipping on but no budget source configured; the consumption roll-up has no limits to sum'
        + derivedNote,
    }
  }
  return {
    status: 'ok',
    detail: 'usage shipping on and a budget source is configured; spend reads the shipped ledger' + derivedNote,
  }
}

/** Probe the spend preconditions with a stable check name, for reuse and tests. */
export function spendCheck(config: CliConfig, configPath = ''): DoctorCheck {
  return named(DOCTOR_CHECKS.spend!, spendProbe(config, configPath))
}

/** The name of the live GatewayConfigBundle check. */
export const BUNDLE_CHECK_NAME = 'gateway-bundle'

/** The part of a bundle version row the check reports. */
interface BundleVersionRow {
  readonly version?: unknown
  readonly state?: unknown
  readonly reason?: unknown
  readonly authoredBy?: unknown
  readonly confirmedBy?: unknown
  readonly pendingSections?: unknown
}

/** One row of the data-plane fleet table, for the pending-sections fallback. */
interface BundleInstanceRow {
  readonly pendingSections?: unknown
}

/** Render a reported list of pending section names. */
function pendingText(value: unknown): string {
  if (!Array.isArray(value)) return 'unknown'
  const names = value.filter((entry): entry is string => typeof entry === 'string')
  return names.length === 0 ? 'none' : names.join(', ')
}

/** One scalar from a version row, rendered for the operator. */
function fieldText(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : 'none'
}

/**
 * Read the control plane's signed-bundle state while it is reachable.
 *
 * Every refusal is named: an unreachable control plane or a 501
 * `not_configured` is a warn — a deployment may run without bundles, and
 * `doctor` is useful before the control plane starts. A reachable control
 * plane that reports no active version (or an HTTP error) is a fail: the
 * channel is configured, so an empty/stale answer is not benign.
 */
async function bundleProbe(config: CliConfig): Promise<ProbeResult> {
  const conn = controlConnectionOf(config)
  const prefix = `deployEnv: ${config.deployEnv ?? 'prod'}; `
  const client = createAdminClient({
    baseUrl: `${conn.url}/admin/api/admin`,
    token: conn.adminToken,
    timeoutMs: 2_000,
  })
  let body: unknown
  try {
    body = await client.call('GET', '/bundle/versions')
  } catch (error) {
    if (error instanceof AdminApiError) {
      if (error.status === 501) {
        return {
          status: 'warn',
          detail: `${prefix}the control plane does not serve GatewayConfigBundle versions (bundle channel not configured)`,
        }
      }
      return { status: 'fail', detail: `${prefix}the bundle versions route answered HTTP ${error.status}` }
    }
    if (error instanceof SyntaxError) {
      return {
        status: 'fail',
        detail: `${prefix}the bundle version history is unreadable: ${error.message}`,
      }
    }
    return {
      status: 'warn',
      detail: `${prefix}control plane unreachable at ${conn.url}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!Array.isArray(body)) {
    return {
      status: 'fail',
      detail: `${prefix}the bundle version history is unreadable: the version history is not an array`,
    }
  }
  const rows = body as readonly BundleVersionRow[]
  const active = rows.find(row => row.state === 'active' || row.state === 'activated')
  if (active === undefined || typeof active.version !== 'number') {
    return { status: 'fail', detail: `${prefix}no active GatewayConfigBundle version is published` }
  }
  let pending: unknown = active.pendingSections
  if (pending === undefined) {
    // Older services keep the pending marker on the instance ACKs, not the
    // version row. A failed fallback stays 'unknown' rather than inventing a
    // clean fleet.
    try {
      const instances = await client.call<unknown>('GET', '/bundle/instances')
      if (Array.isArray(instances)) {
        pending = [...new Set((instances as readonly BundleInstanceRow[])
          .flatMap(row => Array.isArray(row.pendingSections)
            ? row.pendingSections.filter((entry): entry is string => typeof entry === 'string')
            : []))]
      }
    } catch {
      // Keep 'unknown'.
    }
  }
  // The cap is a control-plane fact, but the operator reads it here so a
  // rollback that stops at 50 has an answer. A deliberately huge cap is named,
  // never silently clamped.
  const cap = config.gatewayBundle?.keepVersions ?? 50
  const retained = Math.min(rows.length, cap)
  const warning = cap > 10_000 ? `; warning: keepVersions=${cap} exceeds 10000` : ''
  return {
    status: 'ok',
    detail: `${prefix}active version ${active.version}; state: ${String(active.state)}; `
      + `pendingSections: ${pendingText(pending)}; last activation reason: ${fieldText(active.reason)}; `
      + `author: ${fieldText(active.authoredBy)}; confirmer: ${fieldText(active.confirmedBy)}; `
      + `bundle versions ${retained}/${cap} · pruning active${warning}`,
  }
}

/** Probe the live GatewayConfigBundle state with a stable check name. */
export async function bundleCheck(config: CliConfig): Promise<DoctorCheck> {
  return { name: BUNDLE_CHECK_NAME, ...await bundleProbe(config) }
}

export const DOCTOR_CHECKS: Readonly<Record<string, DoctorCheckDef>> = {
  config: { key: 'cli.doctor.check.config', probe: configProbe },
  identity: { key: 'cli.doctor.check.identity', probe: identityProbe },
  ledger: { key: 'cli.doctor.check.ledger', probe: ledgerProbe },
  upstream: { key: 'cli.doctor.check.upstream', probe: upstreamProbe },
  state: { key: 'cli.doctor.check.state', probe: ctx => stateProbe(ctx.config) },
  plugins: { key: 'cli.doctor.check.plugins', probe: ctx => pluginProbe(ctx.config) },
  spend: { key: 'cli.doctor.check.spend', probe: ctx => spendProbe(ctx.config, ctx.configPath) },
  vendor: { key: 'cli.doctor.check.vendor', probe: () => vendorProbe(resolve(dirname(fileURLToPath(import.meta.url)), '../../../')) },
}

/** Map a known status to its glyph; a new status is a defect, not a red mark. */
export function doctorMark(status: string): string {
  if (!(DOCTOR_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`unknown doctor status: ${status}`)
  }
  return status === 'ok' ? '✓' : status === 'warn' ? '!' : '✗'
}

/**
 * Run the checks.
 *
 * `ok` is the exit decision, so the JSON verdict and the process status cannot
 * disagree: any `fail` fails the run, and `strict` also fails on a `warn`.
 * `strict: false` keeps a deployment that is merely missing optional sections
 * (or a data plane that has not started yet) at exit 0.
 * @param config - the configuration.
 * @param configPath - the resolved config path.
 * @param models - the registry descriptors; defaults to none (mock-only).
 * @param providers - the providers their targets name; defaults to none.
 * @param strict - promote warnings to failures (`--strict`).
 * @returns the report.
 */
export async function runDoctor(
  config: CliConfig,
  configPath: string,
  models: readonly ModelDescriptor[] = [],
  providers: readonly ModelProvider[] | ReadonlyMap<string, ModelProvider> = new Map(),
  strict = false,
): Promise<DoctorReport> {
  const ctx: DoctorContext = { config, configPath, models, providers }
  const checks: DoctorCheck[] = []
  for (const row of Object.values(DOCTOR_CHECKS)) {
    checks.push(named(row, await row.probe(ctx)))
  }
  // Both live checks stay out of DOCTOR_CHECKS: the table's names/i18n keys are
  // a pinned contract, and neither check has a static source to probe until a
  // data plane (or a control plane) is reachable.
  checks.push(await priceSourceCheck(config))
  if (config.gatewayBundle !== undefined) {
    checks.push(await bundleCheck(config))
  }
  const ok = checks.every(check => check.status === 'ok' || (!strict && check.status === 'warn'))
  return { ok, checks }
}
