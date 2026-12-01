// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs config <bundle-subcommand>` — the operator surface of the signed
 * `GatewayConfigBundle`.
 *
 * The control plane owns the Ed25519 key and the version counter, so this
 * command never signs and never opens the store: every lifecycle action goes
 * through `/admin/api/admin/bundle*`. `get`/`set`/`unset` and `import` operate
 * on a local managed document; `diff`, `validate` and the history come from
 * the plane. `config dump --provenance` is served here too so that the plain
 * `config dump` parse result stays byte-identical.
 *
 * Every refusal is a structured diagnostic with `stage: 'config'` so `--json`
 * consumers see the same shape as a bad `config check`.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CORE_SCHEMA, load } from 'js-yaml'
import { BUNDLE_ERROR_STATUS, MANAGED_DEPLOYMENT_KEYS } from '@aifudogs/gateway-control'
import { AdminApiError, createAdminClient, routeAbsent } from './admin-client.ts'
import { CONFIG_BUNDLE_SUBS } from './args.ts'
import type { Command, ConfigBundleSub } from './args.ts'
import { controlSectionOf, documentOfConfig, redactConfig } from './config.ts'
import type { CliConfig, ConfigKeySource } from './config.ts'
import { renderDiagnostic } from './diagnostics.ts'
import type { StartupDiagnostic } from './diagnostics.ts'
import { isRecord } from './record.ts'
import { printJson } from './output.ts'

/** The exact parsed command this runner consumes. */
export type ConfigBundleCommand = Extract<Command, { readonly kind: 'configBundle' }>

/** Everything the composition root resolves once for the runner. */
export interface RunConfigBundleOptions {
  /** The control-plane base URL (`http://host:port`). */
  readonly url: string
  /** The organization the control plane administers. */
  readonly org: string
  /** The admin bearer token. */
  readonly token?: string
  /** The deployment config (carries `deployEnv` and approval mode). */
  readonly config: CliConfig
  /** The resolved config path, for diagnostics. */
  readonly configPath: string
  /** Whether the config file existed (drives provenance `default` vs `file`). */
  readonly found: boolean
  /** Per-top-level-key origin captured by `loadConfig()`; falls back to `found`. */
  readonly sources?: Readonly<Record<string, ConfigKeySource>>
  /** What the composition root learned about the signed-bundle channel. */
  readonly bundleProvenance?: BundleProvenanceInput
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch
  readonly write?: (line: string) => void
  readonly writeJson?: (value: unknown) => void
}

/** A typed control-API failure; the admin client's error, under the bundle name. */
export { AdminApiError as BundleApiError } from './admin-client.ts'

/** A refusal that is already a structured `config` diagnostic. */
export class BundleFailure extends Error {
  readonly diagnostic: StartupDiagnostic

  constructor(diagnostic: StartupDiagnostic) {
    super(diagnostic.cause)
    this.name = 'BundleFailure'
    this.diagnostic = diagnostic
  }
}

/** Build a refusal, keeping optional diagnostic fields out when absent. */
function bundleFailure(cause: string, fields: {
  readonly expected?: string
  readonly received?: string
  readonly path?: string
  readonly resolvedConfig?: string
  readonly next?: string
} = {}): BundleFailure {
  return new BundleFailure({
    stage: 'config',
    cause,
    next: fields.next ?? 'aifudogs config history',
    ...(fields.expected !== undefined ? { expected: fields.expected } : {}),
    ...(fields.received !== undefined ? { received: fields.received } : {}),
    ...(fields.path !== undefined ? { path: fields.path } : {}),
    ...(fields.resolvedConfig !== undefined ? { resolvedConfig: fields.resolvedConfig } : {}),
  })
}

/** One HTTP call to the control plane's bundle API. */
export async function call(
  method: 'GET' | 'POST',
  path: string,
  options: RunConfigBundleOptions,
  body?: unknown,
): Promise<unknown> {
  const client = createAdminClient({
    baseUrl: `${options.url.replace(/\/$/, '')}/admin/api/admin`,
    token: options.token,
    timeoutMs: 10_000,
    fetch: options.fetch,
  })
  return client.call(method, path, body)
}

/** The prototype keys a dotted path may never address. */
const FORBIDDEN_PATH_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** The six section roots a managed path may address. */
const DOCUMENT_SECTIONS: ReadonlySet<string> = new Set([
  'bootstrap', 'deploymentConfig', 'accessPolicy', 'budget', 'modelRegistry', 'priceCatalog',
])

/** Refuse a path outside the six-key document. */
function assertSectionPath(path: string): void {
  const root = path.split('.')[0] ?? ''
  if (!DOCUMENT_SECTIONS.has(root)) {
    throw bundleFailure(`"${path}" is not section-prefixed`, {
      expected: `a path starting with one of ${[...DOCUMENT_SECTIONS].join(', ')}`,
      received: path,
      next: 'prefix managed paths with deploymentConfig. and node facts with bootstrap.',
    })
  }
}

/**
 * Resolve a section-prefixed CLI path against the document actually held.
 *
 * Control-plane bundle versions and `--file` imports carry the managed
 * `deploymentConfig` content directly, so their paths drop that prefix; a
 * local six-key document keeps it.
 */
function pathInDocument(document: Record<string, unknown>, path: string): string {
  assertSectionPath(path)
  if (Object.keys(document).some(key => DOCUMENT_SECTIONS.has(key))) return path
  if (path.startsWith('deploymentConfig.')) {
    return path.slice('deploymentConfig.'.length)
  }
  throw bundleFailure(`a managed document exposes only deploymentConfig paths`, {
    expected: 'deploymentConfig.<key>',
    received: path,
    next: 'address managed content with a deploymentConfig. prefix',
  })
}

/** Split and validate a dotted path. */
function pathSegments(path: string): string[] {
  const segments = path.split('.')
  if (segments.some(segment => segment.length === 0)) {
    throw bundleFailure(`invalid dotted path "${path}"`, { expected: 'a.b.c' })
  }
  for (const segment of segments) {
    if (FORBIDDEN_PATH_KEYS.has(segment)) {
      throw bundleFailure(`dotted path "${path}" names a prototype key "${segment}"`, {
        expected: 'a path without __proto__, constructor or prototype',
      })
    }
  }
  return segments
}

/** Read a value at a dotted path. */
export function getAtPath(document: Record<string, unknown>, path: string): unknown {
  let cursor: unknown = document
  for (const segment of pathSegments(path)) {
    if (!isRecord(cursor) || !(segment in cursor)) {
      throw bundleFailure(`no value at "${path}"`, { path })
    }
    cursor = cursor[segment]
  }
  return cursor
}

/** Return a copy of a document with a dotted path set. */
export function setAtPath(document: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const next = structuredClone(document) as Record<string, unknown>
  const segments = pathSegments(path)
  const leaf = segments.pop()!
  let cursor = next
  for (const segment of segments) {
    const child = cursor[segment]
    if (!isRecord(child)) cursor[segment] = {}
    cursor = cursor[segment] as Record<string, unknown>
  }
  cursor[leaf] = value
  return next
}

/** Return a copy of a document with a dotted path removed. */
export function unsetAtPath(document: Record<string, unknown>, path: string): Record<string, unknown> {
  const next = structuredClone(document) as Record<string, unknown>
  const segments = pathSegments(path)
  const leaf = segments.pop()!
  let cursor = next
  for (const segment of segments) {
    const child = cursor[segment]
    if (!isRecord(child)) return next
    cursor = child
  }
  delete cursor[leaf]
  return next
}

/** Parse a CLI scalar: booleans, null, numbers and JSON containers, else text. */
export function parseScalarValue(raw: string): unknown {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null') return null
  if (/^-?\d+$/.test(raw) || /^-?\d*\.\d+$/.test(raw)) {
    const value = Number(raw)
    if (Number.isFinite(value)) return value
  }
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      // A malformed JSON literal is kept as text rather than silently dropped.
    }
  }
  return raw
}

/** One structural change between two documents. */
export interface DocumentChange {
  readonly path: string
  readonly kind: 'added' | 'removed' | 'changed'
  readonly before?: unknown
  readonly after?: unknown
}

/** Compare two documents recursively; arrays are compared element by element. */
export function diffDocuments(before: unknown, after: unknown, base = ''): DocumentChange[] {
  const changes: DocumentChange[] = []
  const at = (segment: string): string => base === '' ? segment : `${base}.${segment}`
  if (isRecord(before) && isRecord(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const had = key in before
      const has = key in after
      const path = at(key)
      if (had && !has) changes.push({ path, kind: 'removed', before: before[key] })
      else if (!had && has) changes.push({ path, kind: 'added', after: after[key] })
      else changes.push(...diffDocuments(before[key], after[key], path))
    }
    return changes
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length)
    for (let index = 0; index < length; index++) {
      const path = at(String(index))
      if (index >= before.length) changes.push({ path, kind: 'added', after: after[index] })
      else if (index >= after.length) changes.push({ path, kind: 'removed', before: before[index] })
      else changes.push(...diffDocuments(before[index], after[index], path))
    }
    return changes
  }
  if (!Object.is(before, after)) {
    changes.push({
      path: base === '' ? '$' : base,
      kind: 'changed',
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    })
  }
  return changes
}

/** Read a managed YAML document with the core schema (no implicit dates). */
export async function readManagedDocument(file: string): Promise<Record<string, unknown>> {
  const text = await readFile(resolve(file), 'utf8')
  let parsed: unknown
  try {
    parsed = load(text, { schema: CORE_SCHEMA })
  } catch (error) {
    throw bundleFailure(`managed document ${file} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`, {
      path: file,
      expected: 'a YAML mapping',
    })
  }
  if (!isRecord(parsed)) {
    throw bundleFailure(`managed document ${file} is not a YAML mapping`, { path: file, expected: 'a YAML mapping' })
  }
  return parsed
}

/** What the composition root learned about the signed-bundle channel. */
export interface BundleProvenanceInput {
  /** Local bootstrap config says the signed bundle channel is in use. */
  readonly channelActive: boolean
  /** The active version the control API reported, when it reported one. */
  readonly activeVersion?: number
  /** The control API answered the probe (even to say "no active bundle"). */
  readonly reachable: boolean
}

/** A named note attached to the provenance dump when a source could not be resolved. */
export interface ProvenanceNote {
  /** Stable machine-readable name. */
  readonly code: 'active-bundle-version-unavailable' | 'bundle-channel-unreachable'
  /** Human explanation of why managed keys fell back. */
  readonly message: string
}

/** The managed deployment keys, owned by the control plane. */
const MANAGED_KEYS: ReadonlySet<string> = new Set<string>(MANAGED_DEPLOYMENT_KEYS)

/** Config keys whose values come from the external price feed, not the node. */
const FEED_PATHS: ReadonlySet<string> = new Set([
  'priceCatalog', 'catalog', 'catalogSnapshot', 'catalog_snapshot', 'feed',
  'deploymentConfig.pricing.catalog',
  'deploymentConfig.pricing.defaultSource',
  'deploymentConfig.pricing.validFrom',
])

/** Whether a dotted key path belongs to the price feed. */
function isFeedPath(path: string): boolean {
  return FEED_PATHS.has(path)
    || path.startsWith('priceCatalog.')
    || path.startsWith('deploymentConfig.pricing.catalog.')
    || path.startsWith('catalog.')
    || path.startsWith('feed.')
}

/** Section roots whose values enter the signed bundle. */
const MANAGED_SECTIONS: ReadonlySet<string> = new Set(['deploymentConfig', 'accessPolicy', 'budget', 'modelRegistry'])

/** Managed `deploymentConfig` subkeys that are not in the shared whitelist. */
const EXTRA_MANAGED_KEYS: ReadonlySet<string> = new Set(['auditCheckpoint'])

/** Whether a dotted path belongs to the managed tier. */
function isManagedPath(path: string): boolean {
  const root = path.split('.')[0] ?? path
  if (!MANAGED_SECTIONS.has(root)) return false
  if (root !== 'deploymentConfig') return true
  const sub = path.split('.')[1]
  return sub === undefined || MANAGED_KEYS.has(sub) || EXTRA_MANAGED_KEYS.has(sub)
}

/**
 * Resolve the source of managed keys and collect a named note when the active
 * version is unavailable. `database@unknown` is only claimed when the channel
 * is configured but the control plane could not be reached — never on an
 * inactive channel, which has no database authority to report.
 */
function managedSourceOf(input: BundleProvenanceInput, notes: ProvenanceNote[]): ConfigKeySource | `database@${string}` | undefined {
  if (input.activeVersion !== undefined && Number.isInteger(input.activeVersion) && input.activeVersion > 0) {
    return `database@v${String(input.activeVersion)}`
  }
  if (input.channelActive && !input.reachable) {
    notes.push({
      code: 'bundle-channel-unreachable',
      message: 'the bundle channel is configured but the control plane could not be reached; managed keys report database@unknown',
    })
    return 'database@unknown'
  }
  notes.push({
    code: 'active-bundle-version-unavailable',
    message: 'no active GatewayConfigBundle version was reported; managed keys keep their file/default source',
  })
  return undefined
}

/** Resolve the source of one scalar at a dotted key path. */
function sourceFor(
  path: string,
  sources: Readonly<Record<string, ConfigKeySource>>,
  managedSource: ConfigKeySource | `database@${string}` | undefined,
): string {
  if (isFeedPath(path)) return 'feed'
  if (managedSource !== undefined && isManagedPath(path)) return managedSource
  // Sources are recorded per declared path; a nested leaf inherits the nearest
  // declared ancestor (`deploymentConfig.cache` covers `…cache.l0.enabled`).
  let cursor = path
  while (cursor.length > 0) {
    const found = sources[cursor]
    if (found !== undefined) return found
    const index = cursor.lastIndexOf('.')
    if (index < 0) break
    cursor = cursor.slice(0, index)
  }
  return 'default'
}

/**
 * Redact first, wrap second — never leak a secret into a `{value, source}`
 * leaf. Redaction lives here (not only in the caller) so the wrapper cannot be
 * misused with a raw config: the wrapper echoes the value, so an unredacted
 * secret would otherwise be copied straight into the output.
 *
 * Default `config dump` never reaches this function; only `--provenance` does.
 */
export function withProvenance(
  config: CliConfig,
  sources: Readonly<Record<string, ConfigKeySource>>,
  input: BundleProvenanceInput = { channelActive: false, reachable: false },
): Record<string, unknown> {
  // One renderer for the nested six-key document, redacted first and wrapped
  // second so no secret reaches a `{value, source}` leaf.
  const document = documentOfConfig(config) as unknown as CliConfig
  const redacted = redactConfig(document)
  const notes: ProvenanceNote[] = []
  const managedSource = managedSourceOf(input, notes)
  const wrap = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) {
      return value.map((entry, index) => wrap(entry, path === '' ? String(index) : `${path}.${index}`))
    }
    if (isRecord(value)) {
      const wrapped: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) {
        wrapped[key] = wrap(entry, path === '' ? key : `${path}.${key}`)
      }
      return wrapped
    }
    return { value, source: sourceFor(path, sources, managedSource) }
  }
  const wrapped = wrap(redacted, '') as Record<string, unknown>
  if (notes.length > 0) wrapped.notes = notes
  return wrapped
}

/**
 * Best-effort probe of the control plane's current bundle route.
 *
 * Never throws: provenance is an observation surface, not a startup gate. A
 * timeout or a DNS failure means "unreachable"; any HTTP answer (including 404
 * "no active bundle" and 501 "not configured") means "reachable" so the caller
 * can distinguish an outage from a healthy plane with nothing active.
 */
export async function probeBundleChannel(
  config: CliConfig,
  connection: { readonly url: string; readonly adminToken?: string | undefined },
  fetchImpl: typeof fetch = fetch,
): Promise<BundleProvenanceInput> {
  const control = controlSectionOf<{ readonly config?: { readonly signingKey?: string } }>(config)
  const channelActive = config.gatewayBundle !== undefined
    || config.deployEnv === 'dev'
    || control.config?.signingKey !== undefined
  try {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (connection.adminToken !== undefined && connection.adminToken.length > 0) {
      headers.authorization = `Bearer ${connection.adminToken}`
    }
    const response = await fetchImpl(`${connection.url.replace(/\/$/, '')}/admin/api/admin/bundle`, {
      headers,
      signal: AbortSignal.timeout(2000),
    })
    if (!response.ok) return { channelActive, reachable: true }
    const body = await response.json() as { readonly version?: unknown }
    const version = typeof body.version === 'number' && Number.isInteger(body.version) && body.version > 0
      ? body.version
      : undefined
    return {
      channelActive,
      reachable: true,
      ...(version === undefined ? {} : { activeVersion: version }),
    }
  } catch {
    return { channelActive, reachable: false }
  }
}

/** The approval mode is bootstrap config; read it defensively. */
function approvalsOf(config: CliConfig): string {
  const section = controlSectionOf<{ readonly config?: unknown }>(config)
  const inner = section.config
  if (!isRecord(inner) || typeof inner.approvals !== 'string') return 'single'
  return inner.approvals
}

/** Outside dev an activation is an explicit operator act. */
function requireConfirmation(command: ConfigBundleCommand, options: RunConfigBundleOptions): void {
  const deployEnv = options.config.deployEnv ?? 'prod'
  if (deployEnv === 'dev' || command.yes) return
  throw bundleFailure(`${command.sub} outside deployEnv: dev requires --yes`, {
    expected: '--yes',
    received: deployEnv,
    next: `aifudogs config ${command.sub} --yes`,
  })
}

/** Two-mode approval needs a distinct approver (the server enforces distinctness). */
function requireApprover(command: ConfigBundleCommand, options: RunConfigBundleOptions): void {
  if (approvalsOf(options.config) !== 'two' || command.approver !== undefined) return
  throw bundleFailure('approvals: two requires --approver', {
    expected: '--approver NAME',
    received: approvalsOf(options.config),
    next: `aifudogs config ${command.sub} --approver NAME`,
  })
}

/** The reason/guard body shared by activate and rollback. */
function activationBody(command: ConfigBundleCommand): Record<string, unknown> {
  if (command.reason === undefined || command.reason.length === 0) {
    throw bundleFailure(`config ${command.sub} requires --reason`, {
      expected: '--reason "why"',
      received: 'no reason',
      next: `aifudogs config ${command.sub} --reason "why"`,
    })
  }
  if (command.force === true && command.sub !== 'rollback') {
    throw bundleFailure(`config ${command.sub} does not take --force`, {
      expected: '--force on config rollback only; it authorises dropping credentials the target bundle omits',
      received: `config ${command.sub} --force`,
      next: `aifudogs config ${command.sub} --reason "why"`,
    })
  }
  return {
    reason: command.reason,
    ...(command.expectedActive !== undefined ? { expectedActive: command.expectedActive } : {}),
    ...(command.approver !== undefined ? { approver: command.approver } : {}),
    // `--force` overrides the rollback guard that refuses to drop active
    // credentials. It has no meaning on activate, so refuse it there rather
    // than forwarding a flag the control plane would ignore.
    ...(command.force === true ? { force: true } : {}),
  }
}

/**
 * The response envelopes a control plane may answer a bundle document in.
 *
 * These three are a **compatibility allowlist**, not a guess: an older control
 * plane wrapped the managed document differently, and dropping an entry would
 * break that fleet. A fourth shape is a contract break, so it must fail loudly
 *  rather than be read as a deployment document with no keys.
 */
export type BundleDocumentEnvelope = 'bare' | 'document' | 'section'

/** The three allowed envelopes, in resolution order. */
export const BUNDLE_DOCUMENT_ENVELOPES: readonly BundleDocumentEnvelope[] = ['document', 'section', 'bare']

/**
 * Resolve the managed document from a bundle response.
 *
 * `document` and `section` are recognised wrappers; a bare response is the
 * managed deployment document itself. A response that names a wrapper but does
 * not carry the document, or nests a `document` under an unknown key, resolves
 * to `undefined` — never to the envelope as if it were deployment keys.
 * @param raw - the control plane's response body.
 * @returns the document and the envelope it arrived in, or `undefined`.
 */
export function bundleDocumentOf(
  raw: unknown,
): { readonly document: Record<string, unknown>; readonly envelope: BundleDocumentEnvelope } | undefined {
  if (!isRecord(raw)) return undefined
  if (isRecord(raw.document)) return { document: raw.document, envelope: 'document' }
  if (isRecord(raw.sections)) {
    const deployment = raw.sections.deploymentConfig
    if (isRecord(deployment) && isRecord(deployment.document)) {
      return { document: deployment.document, envelope: 'section' }
    }
    // A `sections` wrapper that does not carry `deploymentConfig.document`.
    return undefined
  }
  if ('document' in raw || 'sections' in raw) return undefined
  // An unknown envelope (`{payload: {document}}`): a nested `document` at the
  // first level is not a deployment key, so refuse it instead of returning an
  // object whose lookups all miss.
  if (Object.values(raw).some(value => isRecord(value) && isRecord(value.document))) return undefined
  return { document: raw, envelope: 'bare' }
}

/** Read a managed document from a file or a control-plane version. */
async function documentOf(
  selection: { readonly file?: string | undefined; readonly version?: number | undefined },
  options: RunConfigBundleOptions,
): Promise<Record<string, unknown>> {
  if (selection.file !== undefined) return readManagedDocument(selection.file)
  const raw = selection.version !== undefined
    ? await call('GET', `/bundle/versions/${selection.version}`, options)
    : await call('GET', '/bundle', options)
  const resolved = bundleDocumentOf(raw)
  if (resolved === undefined) {
    throw bundleFailure('the control plane returned no managed document', {
      expected: `one of the ${BUNDLE_DOCUMENT_ENVELOPES.join(', ')} document envelopes`,
      received: isRecord(raw) ? Object.keys(raw).join(', ') || '(an empty object)' : typeof raw,
    })
  }
  return resolved.document
}

/**
 * The publishing policy the control plane is actually running.
 *
 * `POST /bundle/publish` compiles and activates in one request, so it is the
 * auto-publish path — never a way around the reviewed flow. `strictVersionMode`
 * is the plane's fact (a bootstrap value plus a console override), not the
 * CLI's, so it is read from `GET /bundle/mode` rather than inferred from the
 * local file. A plane that predates the route falls back to the file, which is
 * the same resolution order the plane itself uses; an authentication refusal
 * is rethrown, because it means the operator cannot act at all.
 * @param options - the runner options carrying the config and transport.
 * @returns whether the plane publishes only through a reviewed activation.
 */
async function strictPublishing(options: RunConfigBundleOptions): Promise<boolean> {
  const deployEnv = options.config.deployEnv ?? 'prod'
  const fileValue = options.config.gatewayBundle?.strictVersionMode
  const fallback = deployEnv === 'prod' ? true : fileValue ?? deployEnv !== 'dev'
  try {
    const mode = await call('GET', '/bundle/mode', options)
    if (isRecord(mode) && typeof mode.strictVersionMode === 'boolean') return mode.strictVersionMode
    return fallback
  } catch (error) {
    // A plane that predates the route keeps the file's policy: absence is not
    // a refusal.
    if (routeAbsent(error)) return fallback
    throw error
  }
}

/** One bundle subcommand's handler. */
type BundleHandler = (
  command: ConfigBundleCommand,
  options: RunConfigBundleOptions,
) => Promise<unknown>

/** Shared handler for `set` and `unset`, which differ only in the edit. */
async function mutate(command: ConfigBundleCommand): Promise<unknown> {
  if (command.file === undefined) {
    throw bundleFailure(`config ${command.sub} requires --file <managed.yaml>`, {
      expected: '--file <managed.yaml>',
      next: `aifudogs config ${command.sub} a.b --file managed.yaml`,
    })
  }
  if (command.path === undefined) {
    throw bundleFailure(`config ${command.sub} requires a dotted path`, {
      expected: `config ${command.sub} <dotted.path>`,
    })
  }
  if (command.sub === 'set' && command.value === undefined) {
    throw bundleFailure('config set requires a value', { expected: 'config set <dotted.path> <value>' })
  }
  const document = await readManagedDocument(command.file)
  const path = pathInDocument(document, command.path)
  const next = command.sub === 'set'
    ? setAtPath(document, path, parseScalarValue(command.value!))
    : unsetAtPath(document, path)
  if (command.out !== undefined) {
    await writeFile(resolve(command.out), `${JSON.stringify(next)}\n`, 'utf8')
    return { written: command.out, path: command.path }
  }
  return next
}

/**
 * The dispatch table.
 *
 * Typed `Record<ConfigBundleSub, …>`, so adding a sub to `CONFIG_BUNDLE_SUBS`
 * without a handler is a compile error. Before this table the `switch` fell
 * through a twelfth sub, and `writeJson(undefined)` printed `undefined` with
 * exit 0 — a false success.
 */
const HANDLERS: Readonly<Record<ConfigBundleSub, BundleHandler>> = {
  dump: async (_command, options) => {
    const sources = options.sources ?? {}
    return withProvenance(options.config, sources, options.bundleProvenance)
  },
  import: async (command, options) => {
    if (command.file === undefined && command.from === undefined) {
      throw bundleFailure('config import requires --file <managed.yaml> or --from N', {
        expected: '--file <managed.yaml> [--from N]',
        next: 'aifudogs config import --file managed.yaml',
      })
    }
    const document = command.file === undefined ? undefined : await readManagedDocument(command.file)
    return call('POST', '/bundle/drafts', options, {
      ...(document !== undefined ? { document } : {}),
      ...(command.from !== undefined ? { from: command.from } : {}),
    })
  },
  export: async (command, options) => {
    const bundle = await call('GET', '/bundle', options)
    if (command.out !== undefined) {
      await writeFile(resolve(command.out), `${JSON.stringify(bundle)}\n`, 'utf8')
      return { written: command.out }
    }
    return bundle
  },
  diff: async (command, options) => {
    const before = await documentOf({ file: command.file, version: command.version }, options)
    // `--out` is not a diff flag: the CLI prints the change set (its schema is
    // the contract), so a script asking for a file is not silently obeyed.
    const after = command.against === undefined
      ? await documentOf({}, options)
      : await documentOf({ version: command.against }, options)
    return {
      from: command.file ?? (command.version === undefined ? 'active' : `v${String(command.version)}`),
      to: command.against === undefined ? 'active' : `v${String(command.against)}`,
      changes: diffDocuments(before, after),
    }
  },
  validate: async (command, options) => {
    if (command.version === undefined) {
      throw bundleFailure('config validate requires --version N', {
        expected: '--version N',
        next: 'aifudogs config validate --version 1',
      })
    }
    return call('POST', `/bundle/versions/${String(command.version)}/validate`, options)
  },
  publish: async (command, options) => {
    if (await strictPublishing(options)) {
      // Publishing compiles the plane's current inputs and activates them in
      // one request: with strict mode on there is no draft row, no validation
      // report and no approval. Refusing here keeps the CLI from becoming the
      // bypass the reviewed flow exists to prevent.
      throw bundleFailure('config publish is refused while strictVersionMode is on', {
        expected: 'the reviewed flow: config import --file managed.yaml (or --from N), then activate the version',
        received: `strictVersionMode on (deployEnv: ${options.config.deployEnv ?? 'prod'})`,
        next: 'aifudogs config import --file managed.yaml, then aifudogs config activate --version N --reason "why"',
      })
    }
    requireConfirmation(command, options)
    const deployEnv = options.config.deployEnv ?? 'prod'
    const reason = command.reason?.trim()
    if (deployEnv !== 'dev' && (reason === undefined || reason.length === 0)) {
      throw bundleFailure('config publish outside deployEnv: dev requires --reason', {
        expected: '--reason "why"',
        received: reason === undefined || reason.length === 0 ? 'no reason' : reason,
        next: 'aifudogs config publish --reason "why"',
      })
    }
    return call('POST', '/bundle/publish', options, reason === undefined ? {} : { reason })
  },
  activate: async (command, options) => {
    if (command.version === undefined) {
      throw bundleFailure('config activate requires --version N', {
        expected: '--version N',
        next: 'aifudogs config activate --version 1 --reason "why"',
      })
    }
    requireConfirmation(command, options)
    requireApprover(command, options)
    const body = activationBody(command)
    return call('POST', `/bundle/versions/${String(command.version)}/activate`, options, body)
  },
  rollback: async (command, options) => {
    const target = command.to ?? command.version
    if (target === undefined) {
      throw bundleFailure('config rollback requires --to N', {
        expected: '--to N',
        next: 'aifudogs config rollback --to 1 --reason "why"',
      })
    }
    requireConfirmation(command, options)
    requireApprover(command, options)
    const body = activationBody(command)
    return call('POST', `/bundle/versions/${String(target)}/rollback`, options, body)
  },
  history: async (_command, options) => call('GET', '/bundle/versions', options),
  get: async (command, options) => {
    if (command.path === undefined) {
      throw bundleFailure('config get requires a dotted path', { expected: 'config get <dotted.path>' })
    }
    const document = await documentOf({ file: command.file, version: command.version }, options)
    return { path: command.path, value: getAtPath(document, pathInDocument(document, command.path)) }
  },
  set: mutate,
  unset: mutate,
}

/** The subcommands the table dispatches; the gate compares it with the union. */
export function configBundleHandlers(): readonly ConfigBundleSub[] {
  return Object.keys(HANDLERS) as ConfigBundleSub[]
}

/** Dispatch one subcommand; a thrown failure is rendered by {@link runConfigBundle}. */
async function execute(command: ConfigBundleCommand, options: RunConfigBundleOptions): Promise<unknown> {
  const handler: BundleHandler | undefined = HANDLERS[command.sub]
  if (handler === undefined) {
    // Unreachable while the record is complete. A command object built by hand
    // (a test, a stale caller) still gets a diagnostic, never `undefined`.
    throw bundleFailure(`config ${command.sub} is not a known subcommand`, {
      expected: CONFIG_BUNDLE_SUBS.join(', '),
      received: command.sub,
    })
  }
  return handler(command, options)
}

/**
 * The bundle refusal codes that mean "the credential was not accepted".
 *
 * The control plane answers an unauthenticated admin call with `unauthenticated`
 * and a scoped denial with `forbidden`; `unauthorized` is kept because the
 * console/admin surface uses it.
 */
const AUTH_REFUSAL_CODES: ReadonlySet<string> = new Set(['unauthenticated', 'unauthorized', 'forbidden'])

/**
 * The HTTP statuses an auth refusal arrives under when the body carried no code.
 *
 * Only used for a non-JSON refusal (`call()` swallows the body, so `code` is
 * undefined); a coded refusal is decided by {@link AUTH_REFUSAL_CODES}.
 */
const AUTH_REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403])

/** Convert any thrown value into the stable `config` diagnostic. */
function toDiagnostic(error: unknown, command: ConfigBundleCommand, options: RunConfigBundleOptions): StartupDiagnostic {
  if (error instanceof BundleFailure) return error.diagnostic
  if (error instanceof AdminApiError) {
    const cause = `${command.sub}: ${error.message}`
    const received = `HTTP ${String(error.status)}${error.code === undefined ? '' : ` ${error.code}`}`
    // The refusal *code* is the typed decision; the shared status map owns the
    // HTTP number, so a remap in `control` does not silently change the hint.
    const authRefused = error.code === undefined
      ? AUTH_REFUSAL_STATUSES.has(error.status)
      : AUTH_REFUSAL_CODES.has(error.code)
    if (authRefused) {
      return {
        stage: 'config',
        cause,
        expected: 'a valid admin bearer token (--token or AIFUDOGS_CONTROL_ADMIN_KEY)',
        received,
        resolvedConfig: options.configPath,
        next: 'aifudogs config history --json',
      }
    }
    // `version_conflict` is the bundle-level refusal code. Two refusals share
    // it: the monotonic activation rule ("not newer than the active version",
    // details carry both numbers) and a stale compare-and-swap (`--expected-active`
    // no longer matches). They need different next steps, so the details —
    // not the message text — decide which one the operator is reading.
    // A code-less body still maps through the control plane's own table,
    // never a literal 409.
    const conflict = error.code === undefined
      ? error.status === BUNDLE_ERROR_STATUS.version_conflict
      : error.code === 'version_conflict'
    if (conflict) {
      const target = error.details['version']
      const active = error.details['active']
      if (command.sub === 'activate' && typeof target === 'number' && typeof active === 'number') {
        return {
          stage: 'config',
          cause: `${cause} (activation only moves forward)`,
          expected: `a version newer than the active version ${String(active)}, or "aifudogs config rollback --to ${String(target)}"`,
          received,
          resolvedConfig: options.configPath,
          next: `aifudogs config rollback --to ${String(target)} --reason "why"`,
        }
      }
      return {
        stage: 'config',
        cause,
        expected: 'a matching --expected-active CAS token',
        received,
        resolvedConfig: options.configPath,
        next: 'aifudogs config history --json',
      }
    }
    // A rollback that would drop live credentials. The control plane lists
    // the keys (ids and names, never secrets); print them and name the flag
    // that accepts the loss.
    if (error.code === 'keys_would_be_revoked') {
      const keys = Array.isArray(error.details['keys'])
        ? error.details['keys'].flatMap(entry => {
          if (!isRecord(entry) || typeof entry['id'] !== 'string') return []
          return [{ id: entry['id'], name: typeof entry['name'] === 'string' ? entry['name'] : entry['id'] }]
        })
        : []
      const target = typeof error.details['version'] === 'number' ? String(error.details['version']) : '<target>'
      return {
        stage: 'config',
        cause: keys.length === 0
          ? cause
          : `${cause}: ${keys.map(key => `${key.name} (${key.id})`).join(', ')}`,
        expected: 'a target bundle that still carries these keys, or --force to republish without them',
        received,
        resolvedConfig: options.configPath,
        ...(keys.length === 0 ? {} : { details: { keys } }),
        next: `aifudogs config rollback --to ${target} --reason "why" --force`,
      }
    }
    return {
      stage: 'config',
      cause,
      received,
      resolvedConfig: options.configPath,
      next: 'aifudogs config history --json',
    }
  }
  return {
    stage: 'config',
    cause: error instanceof Error ? error.message : String(error),
    resolvedConfig: options.configPath,
    next: 'aifudogs config history --json',
  }
}

/** Run `aifudogs config <bundle-subcommand>`; return the process exit code. */
export async function runConfigBundle(command: ConfigBundleCommand, options: RunConfigBundleOptions): Promise<number> {
  const writeJson = options.writeJson ?? printJson
  const write = options.write ?? ((line: string) => console.log(line))
  try {
    const result = await execute(command, options)
    // These commands have no bespoke human renderer: the shared JSON printer
    // is the one output policy, for `--json` and the plain path alike.
    writeJson(result)
    return 0
  } catch (error) {
    const diagnostic = toDiagnostic(error, command, options)
    if (command.json) writeJson({ ok: false, error: diagnostic })
    else write(renderDiagnostic(diagnostic))
    return 1
  }
}
