// SPDX-License-Identifier: Apache-2.0
/**
 * The unified gateway config bundle: wire envelope, verifier, HTTP client and
 * data-plane installer (decision 17).
 *
 * One signed envelope carries five sections. The control plane strips the
 * inner signatures from the policy / budget / registry artifacts before it
 * compiles this bundle, so the data plane verifies **once** — the outer
 * signature — and then hands each resolved section document to a callback:
 * `onLive` for the policy, the budget and the model registry, `onRefresh` for
 * the price catalog, and `onStage` for the deployment config.
 *
 * Boundaries are deliberate: this module has a *structural* verifier
 * port and does not import `audit`, `budget`, `registry`, `accounting` or
 * `control`. The audit package's `CheckpointKeyring` satisfies
 * {@link GatewayBundleVerifier} without a dependency edge, and the composition
 * root supplies the callbacks that do the real installs.
 *
 * **Verification order** (fixed): format → shape → signature → required
 * sections → unchanged-on-cold-start. A format this binary cannot read is
 * refused before a signature is even attempted; a `sha256:` digest on the wire
 * is authenticated by the signature over the payload that carries it, so
 * digest *recomputation* is the producer's job (recomputed generation and
 * section digests are part of the audit envelope contract) rather than
 * a second, divergent canonicalisation here.
 *
 * **Last-known-good.** A successful install writes
 * `data/gateway-config.bundle.json` atomically (`.tmp` + rename, mode 0600).
 * The cache stores the signed envelope plus the documents that were resolved
 * for `unchanged` sections, because those sections carry no document of their
 * own — without them a restart could not reconstruct the generation. The
 * envelope is still signature-verified on load; only the local resolved map is
 * trusted from disk. Start order is LKG → bounded initial fetch → SSE loop
 * with 500 ms → 30 s backoff. A cold start whose feed says `unchanged` is
 * refused loudly: there is nothing to stay unchanged from.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseSseBuffer } from './index.ts'
import type { PolicyFetch } from './index.ts'

// ---------------------------------------------------------------------------
// Wire envelope
// ---------------------------------------------------------------------------

/** The envelope format this data plane reads. */
export const GATEWAY_BUNDLE_FORMAT = 1

/** The five sections the control plane compiles into one bundle. */
export type BundleSectionName =
  | 'deploymentConfig'
  | 'accessPolicy'
  | 'budget'
  | 'modelRegistry'
  | 'priceCatalog'

/** Every section, in install order grouping (live → refresh → stage). */
export const ALL_BUNDLE_SECTIONS: readonly BundleSectionName[] = [
  'deploymentConfig',
  'accessPolicy',
  'budget',
  'modelRegistry',
  'priceCatalog',
]

/**
 * Sections the gateway cannot serve without. Each must be in the envelope and
 * carry a usable status; `priceCatalog` is the only section whose absence is a
 * reported degradation instead of a refusal.
 */
export const REQUIRED_BUNDLE_SECTIONS: readonly BundleSectionName[] = [
  'deploymentConfig',
  'accessPolicy',
  'budget',
  'modelRegistry',
]

/** Sections that may be absent (or `unchanged`) without refusing the bundle. */
export const OPTIONAL_BUNDLE_SECTIONS: readonly BundleSectionName[] = ['priceCatalog']

/** How a section reaches the data plane. */
export type ApplyClass = 'live' | 'restart' | 'refresh'

/** The apply class each section declares on the wire. */
export const SECTION_APPLY_CLASS: Readonly<Record<BundleSectionName, ApplyClass>> = {
  deploymentConfig: 'restart',
  accessPolicy: 'live',
  budget: 'live',
  modelRegistry: 'live',
  priceCatalog: 'refresh',
}

/**
 * One section descriptor. Discriminated by `status`:
 *
 * - `present` — `document` is on the wire and is installed;
 * - `unchanged` — resolve the document from the prior generation's digests;
 * - `absent` — no document; the consumer keeps its cached view and reports a
 *   degradation (never a silent fallback).
 */
export type BundleSection =
  | {
      readonly status: 'present'
      readonly digest: string
      readonly applyClass: ApplyClass
      readonly document: unknown
      readonly reason?: string
      readonly legacyVersion?: number
    }
  | {
      readonly status: 'unchanged'
      readonly digest: string
      readonly applyClass: ApplyClass
      readonly reason?: string
      readonly legacyVersion?: number
    }
  | {
      readonly status: 'absent'
      readonly digest: string
      readonly applyClass: ApplyClass
      readonly reason: string
      readonly legacyVersion?: number
    }

/** An artifact reference the compiler resolved when it built the bundle. */
export interface BundleArtifactDependency {
  readonly kind: string
  readonly id: string
  readonly digest: string
}

/** The signed, immutable artifact that crosses the control-plane boundary. */
export interface GatewayConfigBundle {
  readonly formatVersion: typeof GATEWAY_BUNDLE_FORMAT
  /** Monotonic revision within one control-plane lineage. */
  readonly version: number
  /** `sha256:` of the payload below; excludes itself, so there is no cycle. */
  readonly generation: string
  /** When the control plane compiled it, ISO 8601. */
  readonly compiledAt: string
  readonly sections: Record<BundleSectionName, BundleSection>
  readonly artifactDependencies: readonly BundleArtifactDependency[]
  /** The key identity the verifier selects (two-key rotation is supported). */
  readonly kid: string
  /** Signature over {@link gatewayBundlePayload}. */
  readonly signature: string
}

/**
 * Deterministic sorted-key JSON.
 *
 * Copied **verbatim** from `registry/src/bundle.ts` (its `canonicalJson`): the
 * wire payload bytes must be identical to what the registry compiler signs,
 * and importing the registry package would take a forbidden dependency across
 * the package boundary. The registry's note applies here too — this is deliberately
 * *not* the audit package's stricter serializer.
 * @param value - the value to serialize.
 * @returns the canonical JSON.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
  return `{${entries.join(',')}}`
}

/**
 * The canonical payload a signature covers: every field except `signature`
 * and `generation` (the generation is derived from this payload).
 * @param bundle - the signed or unsigned envelope.
 * @returns the canonical JSON.
 */
export function gatewayBundlePayload(bundle: GatewayConfigBundle): string {
  return canonicalJson({
    formatVersion: bundle.formatVersion,
    version: bundle.version,
    compiledAt: bundle.compiledAt,
    sections: bundle.sections,
    artifactDependencies: bundle.artifactDependencies,
    kid: bundle.kid,
  })
}

/**
 * Derive the generation id from the unsigned payload.
 * @param bundle - the envelope.
 * @returns the `sha256:`-prefixed generation.
 */
export function gatewayBundleGeneration(bundle: GatewayConfigBundle): string {
  return `sha256:${createHash('sha256').update(gatewayBundlePayload(bundle)).digest('hex')}`
}

/**
 * Recompute one section's digest: the canonical section minus its own digest.
 * Exported for producers and tests; verification authenticates the digest via
 * the outer signature rather than recomputing it with a second serializer.
 * @param section - the section descriptor.
 * @returns the `sha256:`-prefixed digest.
 */
export function sectionDigest(section: BundleSection): string {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(section)) {
    if (key !== 'digest' && value !== undefined) copy[key] = value
  }
  return `sha256:${createHash('sha256').update(canonicalJson(copy)).digest('hex')}`
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/**
 * The verifier port. `CheckpointKeyring` from the audit package satisfies this
 * structurally (`verify(canonical, signature, kid)`), including two-key
 * rotation; no import is needed.
 */
export interface GatewayBundleVerifier {
  verify(canonical: string, signature: string, kid?: string): boolean
}

/** Why a candidate was refused. */
export type BundleRejectionCode =
  | 'unsupported-format'
  | 'malformed'
  | 'tampered'
  | 'missing-required-section'
  | 'unchanged-without-baseline'
  | 'stale'
  | 'apply-failed'

/** A refusal a status or console surface can render. */
export interface BundleRejection {
  readonly code: BundleRejectionCode
  readonly reason: string
}

/** The verification policy: which sections are required and whether a baseline exists. */
export interface VerifyGatewayBundleOptions {
  /** Defaults to {@link REQUIRED_BUNDLE_SECTIONS}. */
  readonly requiredSections?: readonly BundleSectionName[]
  /**
   * Whether a prior generation exists to resolve `unchanged` sections from.
   * Defaults to `true`; the installer passes `false` on a genuine cold start.
   */
  readonly hasBaseline?: boolean
}

/** The result of verifying one candidate. */
export type GatewayBundleCheck =
  | { readonly ok: true; readonly bundle: GatewayConfigBundle }
  | { readonly ok: false; readonly code: BundleRejectionCode; readonly reason: string }

/** Whether a value is a `sha256:` digest. */
function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value)
}

/** Whether a value parses as an instant. */
function isInstant(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

/** Validate one section descriptor; return the problem, or `undefined`. */
function sectionProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'is not an object'
  }
  const section = value as Record<string, unknown>
  const status = section['status']
  if (status !== 'present' && status !== 'unchanged' && status !== 'absent') {
    return `has an unknown status "${String(status)}"`
  }
  if (!isDigest(section['digest'])) return 'has a malformed digest'
  const applyClass = section['applyClass']
  if (applyClass !== 'live' && applyClass !== 'restart' && applyClass !== 'refresh') {
    return `has an unknown applyClass "${String(applyClass)}"`
  }
  if (section['legacyVersion'] !== undefined
    && (typeof section['legacyVersion'] !== 'number' || !Number.isFinite(section['legacyVersion']))) {
    return 'has a malformed legacyVersion'
  }
  if (section['reason'] !== undefined && typeof section['reason'] !== 'string') {
    return 'has a malformed reason'
  }
  if (status === 'absent' && (typeof section['reason'] !== 'string' || section['reason'].length === 0)) {
    return 'is absent without a reason'
  }
  if (status === 'present' && !Object.prototype.hasOwnProperty.call(section, 'document')) {
    return 'is present without a document'
  }
  if (status !== 'present' && section['document'] !== undefined) {
    return 'carries a document its status does not allow'
  }
  return undefined
}

/** Validate the envelope's shape; return the first problem, or `undefined`. */
function bundleShapeProblem(value: Record<string, unknown>): string | undefined {
  if (!Number.isSafeInteger(value['version']) || (value['version'] as number) < 0) {
    return 'the version is not a non-negative integer'
  }
  if (!isDigest(value['generation'])) return 'the generation is not a sha256 digest'
  if (!isInstant(value['compiledAt'])) return 'compiledAt is not an ISO 8601 instant'
  if (typeof value['kid'] !== 'string' || value['kid'].length === 0) return 'the kid is empty'
  if (typeof value['signature'] !== 'string' || value['signature'].length === 0) {
    return 'the signature is empty'
  }
  const dependencies = value['artifactDependencies']
  if (!Array.isArray(dependencies)) return 'artifactDependencies must be an array'
  for (const [index, dependency] of dependencies.entries()) {
    if (typeof dependency !== 'object' || dependency === null || Array.isArray(dependency)) {
      return `artifactDependencies[${index}] is not an object`
    }
    const entry = dependency as Record<string, unknown>
    if (typeof entry['kind'] !== 'string' || entry['kind'].length === 0
      || typeof entry['id'] !== 'string' || entry['id'].length === 0
      || !isDigest(entry['digest'])) {
      return `artifactDependencies[${index}] is malformed`
    }
  }
  const sections = value['sections']
  if (typeof sections !== 'object' || sections === null || Array.isArray(sections)) {
    return 'sections must be an object'
  }
  const byName = sections as Record<string, unknown>
  for (const name of ALL_BUNDLE_SECTIONS) {
    // A missing required section is a named `missing-required-section` refusal
    // (after the signature), not a generic shape error.
    if (byName[name] === undefined) continue
    const problem = sectionProblem(byName[name])
    if (problem !== undefined) return `the section "${name}" ${problem}`
  }
  return undefined
}

/**
 * Verify one candidate in the fixed order: format → shape → signature →
 * required sections → unchanged-on-cold-start. Never throws; a verifier that
 * throws is a failed verification.
 * @param value - the parsed wire value.
 * @param verifier - the trusted verifier.
 * @param options - required sections and baseline presence.
 * @returns the verified bundle, or the reason it was refused.
 */
export function verifyGatewayBundle(
  value: unknown,
  verifier: GatewayBundleVerifier,
  options: VerifyGatewayBundleOptions = {},
): GatewayBundleCheck {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, code: 'malformed', reason: 'the candidate is not an object' }
  }
  const raw = value as Record<string, unknown>
  if (raw['formatVersion'] !== GATEWAY_BUNDLE_FORMAT) {
    return {
      ok: false,
      code: 'unsupported-format',
      reason: `the bundle is format ${String(raw['formatVersion'])}; this data plane reads format ${GATEWAY_BUNDLE_FORMAT}`,
    }
  }
  const problem = bundleShapeProblem(raw)
  if (problem !== undefined) return { ok: false, code: 'malformed', reason: problem }

  const bundle = raw as unknown as GatewayConfigBundle
  // The audit envelope prefixes Ed25519 signatures with `ed25519:` and hands
  // the raw base64 to the keyring. Strip it here so the structural verifier port
  // accepts a `CheckpointKeyring` directly, without an adapter in the caller.
  const rawSignature = bundle.signature.startsWith('ed25519:')
    ? bundle.signature.slice('ed25519:'.length)
    : bundle.signature
  let valid = false
  try {
    valid = verifier.verify(gatewayBundlePayload(bundle), rawSignature, bundle.kid)
  } catch {
    valid = false
  }
  if (!valid) {
    return {
      ok: false,
      code: 'tampered',
      reason: `the signature does not verify under the key "${bundle.kid}"`,
    }
  }

  for (const name of options.requiredSections ?? REQUIRED_BUNDLE_SECTIONS) {
    const section = bundle.sections[name]
    if (section === undefined || section.status === 'absent') {
      return { ok: false, code: 'missing-required-section', reason: `the required section "${name}" is absent` }
    }
  }

  if (options.hasBaseline === false) {
    for (const name of ALL_BUNDLE_SECTIONS) {
      if (bundle.sections[name]?.status === 'unchanged') {
        return {
          ok: false,
          code: 'unchanged-without-baseline',
          reason: `the section "${name}" is unchanged but no prior bundle exists`,
        }
      }
    }
  }

  return { ok: true, bundle }
}

// ---------------------------------------------------------------------------
// Section resolution
// ---------------------------------------------------------------------------

/**
 * One generation of a section's history, as far as resolving `unchanged` needs.
 *
 * A `BundleSection` satisfies this, so the control plane yields its stored
 * descriptors; the data plane yields its prior accepted document as a
 * `present` step. The structural type is what lets one rule serve both.
 */
export interface SectionHistoryStep {
  readonly status: 'present' | 'unchanged' | 'absent'
  readonly document?: unknown
  readonly reason?: string
}

/** The step that decided a section, or the cold-start refusal. */
export type SectionResolution<T extends SectionHistoryStep> =
  | { readonly ok: true; readonly step: T }
  | { readonly ok: false; readonly code: 'unchanged-without-baseline'; readonly reason: string }

/**
 * Resolve a section against its history, newest generation first.
 *
 * This is the format's `unchanged` rule in one place. The newest generation
 * decides when it is `present` or `absent`; `unchanged` defers to an earlier
 * `present` generation. An earlier `absent` is not a baseline — the compiler
 * never emits `unchanged` for an absence (it is a named degradation, not a
 * reuse) — so it is skipped rather than resolved. A history with no earlier
 * `present` has no baseline, and both readers report
 * `unchanged-without-baseline` rather than serving an empty policy set.
 * @param key - the section, for the refusal's reason.
 * @param history - the section at each generation, newest first; gaps are skipped.
 * @returns the step that decided the section, or the refusal.
 */
export async function resolveUnchangedSection<T extends SectionHistoryStep>(
  key: BundleSectionName,
  history: Iterable<T | undefined> | AsyncIterable<T | undefined>,
): Promise<SectionResolution<T>> {
  let newest = true
  for await (const step of history) {
    if (step === undefined) continue
    if (step.status === 'present') return { ok: true, step }
    if (step.status === 'absent' && newest) return { ok: true, step }
    newest = false
  }
  return {
    ok: false,
    code: 'unchanged-without-baseline',
    reason: `the section "${key}" is unchanged but no prior document exists`,
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/** The endpoint that serves the active unified bundle. */
export const GATEWAY_BUNDLE_PATH = '/admin/api/admin/bundle'
/** The control-plane SSE route carrying one complete bundle per emission. */
export const GATEWAY_BUNDLE_STREAM_PATH = '/admin/gateway-bundle/stream'
/** Where instance acknowledgements are POSTed. */
export const GATEWAY_BUNDLE_ACK_PATH = '/admin/api/admin/bundle/instances'
/** The default last-known-good cache, relative to the process working directory. */
export const DEFAULT_BUNDLE_CACHE_PATH = 'data/gateway-config.bundle.json'

/** The acknowledgement one instance sends after a successful install. */
export interface GatewayBundleAck {
  readonly instanceId: string
  readonly version: number
  readonly generation: string
  readonly appliedSections: readonly BundleSectionName[]
  readonly degradations: readonly string[]
  readonly at: string
}

/** The bundle source and acknowledgement sink. */
export interface GatewayBundleClient {
  /** Fetch the current bundle; returns the unverified parsed wire value. */
  bundle(): Promise<unknown>
  /** Stream bundles until the signal aborts. */
  stream(signal: AbortSignal): AsyncGenerator<unknown>
  /** Acknowledge an installed generation; failures never affect the install. */
  ack?(ack: GatewayBundleAck): Promise<void>
}

/** Options for {@link HttpGatewayBundleClient}. */
export interface HttpGatewayBundleClientOptions {
  /** The control-plane base, without `/admin/api`; a trailing stream path is normalized away. */
  readonly url: string
  /** The bearer token the data plane presents. */
  readonly token: string
  /** The fetch implementation; defaults to the global. */
  readonly fetch?: PolicyFetch
  /** The bundle fetch timeout; defaults to 5000 ms. */
  readonly timeoutMs?: number
  /** Override the bundle path; defaults to {@link GATEWAY_BUNDLE_PATH}. */
  readonly bundlePath?: string
  /** Override the stream path; defaults to {@link GATEWAY_BUNDLE_STREAM_PATH}. */
  readonly streamPath?: string
  /** Override the ack path; defaults to {@link GATEWAY_BUNDLE_ACK_PATH}. */
  readonly ackPath?: string
}

/** The HTTP client for the unified bundle. */
export class HttpGatewayBundleClient implements GatewayBundleClient {
  private readonly options: HttpGatewayBundleClientOptions
  private readonly base: string

  constructor(options: HttpGatewayBundleClientOptions) {
    this.options = options
    // Both the base URL and the derived stream URL name one deployment; accept
    // either so the composition root can pass `gatewayBundle.url` verbatim.
    const url = options.url.replace(/\/+$/, '')
    const stream = options.streamPath ?? GATEWAY_BUNDLE_STREAM_PATH
    this.base = url.endsWith(stream) ? url.slice(0, -stream.length) : url
  }

  private async request(path: string, signal: AbortSignal, accept: string, init: {
    readonly method?: string
    readonly body?: string
  } = {}): Promise<Response> {
    const fetchImpl = this.options.fetch ?? (globalThis.fetch as unknown as PolicyFetch)
    const response = await fetchImpl(`${this.base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.options.token}`,
        accept,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      signal,
    })
    if (!response.ok) throw new Error(`the control plane answered ${response.status} for ${path}`)
    return response as unknown as Response
  }

  async bundle(): Promise<unknown> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 5_000)
    try {
      const response = await this.request(
        this.options.bundlePath ?? GATEWAY_BUNDLE_PATH,
        controller.signal,
        'application/json',
      )
      return JSON.parse(await response.text()) as unknown
    } finally {
      clearTimeout(timer)
    }
  }

  async ack(ack: GatewayBundleAck): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 5_000)
    try {
      await this.request(
        this.options.ackPath ?? GATEWAY_BUNDLE_ACK_PATH,
        controller.signal,
        'application/json',
        { method: 'POST', body: JSON.stringify(ack) },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async *stream(signal: AbortSignal): AsyncGenerator<unknown> {
    const fetchImpl = this.options.fetch ?? (globalThis.fetch as unknown as PolicyFetch)
    const path = this.options.streamPath ?? GATEWAY_BUNDLE_STREAM_PATH
    const response = await fetchImpl(`${this.base}${path}`, {
      headers: { authorization: `Bearer ${this.options.token}`, accept: 'text/event-stream' },
      signal,
    })
    if (!response.ok) throw new Error(`the control plane answered ${response.status} for the gateway-bundle stream`)
    if (response.body === undefined || response.body === null) {
      throw new Error('the gateway-bundle stream has no body')
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      const parsed = parseSseBuffer(buffer)
      buffer = parsed.rest
      for (const frame of parsed.frames) {
        if (frame.event !== 'bundle' && frame.event !== 'gateway-bundle') continue
        yield JSON.parse(frame.data) as unknown
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Installer
// ---------------------------------------------------------------------------

/** The three sections installed before any request is admitted. */
export type LiveBundleSectionName = 'accessPolicy' | 'budget' | 'modelRegistry'

/** The section documents resolved for one installed generation. */
export interface InstalledSections {
  readonly version: number
  readonly generation: string
  readonly compiledAt: string
  /** Resolved documents, keyed by section name (absent sections are omitted). */
  readonly documents: Partial<Record<BundleSectionName, unknown>>
  /** Sections with no document; the consumer keeps its cached view. */
  readonly absent: readonly BundleSectionName[]
}

/** The status a readiness or console surface renders. */
export interface GatewayBundleStatus {
  readonly appliedVersion: number | undefined
  readonly generation: string | undefined
  readonly installedSections: InstalledSections | undefined
  /** `deploymentConfig` is staged, not live; it applies on the next restart. */
  readonly pendingSections: readonly BundleSectionName[]
  readonly degradations: readonly string[]
  /**
   * The last error for each named section: the failing callback's
   * message for a section whose apply threw, or the wire reason for an absent /
   * degraded section. A refused candidate keeps the entry of the section that
   * threw; a successful install replaces the whole map (clearing stale apply
   * errors) with the absent-section reasons of the newly serving generation.
   * `degradations` is kept unchanged for backward compatibility.
   */
  readonly sectionErrors: Partial<Record<BundleSectionName, string>>
  readonly lastRejection: BundleRejection | undefined
  readonly lastVerifiedAt: string | undefined
}

/** The result of one install candidate. */
export interface GatewayBundleInstallOutcome {
  readonly applied: boolean
  /** `applied`, `already-installed`, `up-to-date`, or a {@link BundleRejectionCode}. */
  readonly reason: string
  readonly version?: number
  readonly generation?: string
  readonly rejection?: BundleRejection
}

/** The on-disk last-known-good record. */
export interface GatewayBundleCache {
  readonly bundle: GatewayConfigBundle
  /** Documents resolved for `unchanged` sections, so a restart can rebuild the generation. */
  readonly resolved: Partial<Record<BundleSectionName, unknown>>
  readonly writtenAt: string
}

/** Extra context for one install (baseline documents and cache replay). */
export interface InstallGatewayBundleOptions {
  /** Prior resolved documents, used to resolve `unchanged` sections. */
  readonly baseline?: Partial<Record<BundleSectionName, unknown>>
  /** Replaying our own LKG: skip the monotonic guard, re-apply every section, do not ACK. */
  readonly fromCache?: boolean
}

/** Options for {@link GatewayBundleInstaller}. */
export interface GatewayBundleInstallerOptions {
  readonly verifier: GatewayBundleVerifier
  /** Used to POST the fire-and-forget ACK; optional in tests and local mode. */
  readonly client?: GatewayBundleClient
  /** The LKG path; pass `DEFAULT_BUNDLE_CACHE_PATH` for the deployed default. */
  readonly cachePath?: string
  /** The instance id carried in the ACK. */
  readonly instanceId?: string
  /**
   * Preflight one applicable section without committing it.
   *
   * Every planned section is prepared **before** the first commit, so an
   * invalid budget, registry or price document refuses the candidate while the
   * previous authorizer, budget and registry are still serving. Returning a
   * value hands it to the matching commit callback as its fourth argument.
   */
  readonly prepare?: (
    section: BundleSectionName,
    document: unknown,
    bundle: GatewayConfigBundle,
  ) => unknown | Promise<unknown>
  /** Live sections, committed in order: budget, modelRegistry, accessPolicy. */
  readonly onLive?: (
    section: LiveBundleSectionName,
    document: unknown,
    bundle: GatewayConfigBundle,
    prepared?: unknown,
  ) => void | Promise<void>
  /** Called only when `priceCatalog` is `present` (a `cached` card is untouched). */
  readonly onRefresh?: (
    section: 'priceCatalog',
    document: unknown,
    bundle: GatewayConfigBundle,
    prepared?: unknown,
  ) => void | Promise<void>
  /** Called when `deploymentConfig` is staged. */
  readonly onStage?: (
    section: 'deploymentConfig',
    document: unknown,
    bundle: GatewayConfigBundle,
    prepared?: unknown,
  ) => void | Promise<void>
  /**
   * Whether this node already runs a restart-only document.
   *
   * The plane marks a section `present` when it differs from the *plane's*
   * previous version, which is not the same question as "does this node need a
   * restart": a dev auto-sign re-compiles the document it just staged, and a
   * publish for an unrelated key carries the same `deploymentConfig` again. A
   * document the running process already has is neither staged nor reported in
   * `pendingSections`, because a restart would change nothing.
   */
  readonly isRestartOnlyApplied?: (
    section: BundleSectionName,
    document: unknown,
  ) => boolean
  readonly onStatus?: (status: GatewayBundleStatus) => void
  readonly onRejection?: (rejection: BundleRejection) => void
  /** Report a cache-write or ACK failure; never affects the install decision. */
  readonly onError?: (error: Error) => void
  readonly requiredSections?: readonly BundleSectionName[]
  readonly now?: () => Date
}

/**
 * Verify, order, resolve and install one bundle at a time.
 *
 * The monotonic guard is the installer's job, not the verifier's: a lower
 * version is a stale replay, an equal version with a different generation is a
 * replay of a version that should have been bumped, and an equal version with
 * the same generation is a no-op. `compiledAt` is the tie-break fact reported
 * in the refusal (a wall clock survives a revision counter reset).
 *
 * Every applicable section is preflighted with `prepare()` before the first
 * commit, so an invalid section refuses the candidate while the previous
 * authorizer, budget and registry still serve. Commits then run budget →
 * modelRegistry → accessPolicy → refresh → stage; a throw still refuses the
 * whole candidate (no cache write, status update or ACK) and only the failing
 * section is recorded on the previous status.
 */
export class GatewayBundleInstaller {
  private readonly options: GatewayBundleInstallerOptions
  private current: InstalledSections | undefined
  private currentBundle: GatewayConfigBundle | undefined
  private currentStatus: GatewayBundleStatus = {
    appliedVersion: undefined,
    generation: undefined,
    installedSections: undefined,
    pendingSections: [],
    degradations: [],
    sectionErrors: {},
    lastRejection: undefined,
    lastVerifiedAt: undefined,
  }

  constructor(options: GatewayBundleInstallerOptions) {
    this.options = options
  }

  /** Whether a verified generation is installed (or an explicit baseline was supplied). */
  hasBaseline(): boolean {
    return this.current !== undefined || this.currentStatus.installedSections !== undefined
  }

  /** The status a readiness or console surface renders. */
  status(): GatewayBundleStatus {
    return this.currentStatus
  }

  /** The generation currently serving, when one is. */
  currentGeneration(): string | undefined {
    return this.current?.generation
  }

  /**
   * Verify and install one candidate. Never throws for a refusal; a callback
   * that throws is recorded as `apply-failed` and reported through `onError`.
   * @param candidate - the parsed wire value.
   * @param options - optional baseline documents and cache-replay flag.
   * @returns the outcome; only `applied: true` changed the serving generation.
   */
  async install(
    candidate: unknown,
    options: InstallGatewayBundleOptions = {},
  ): Promise<GatewayBundleInstallOutcome> {
    const hasBaseline = this.hasBaseline() || options.baseline !== undefined
    const check = verifyGatewayBundle(candidate, this.options.verifier, {
      ...(this.options.requiredSections !== undefined
        ? { requiredSections: this.options.requiredSections }
        : {}),
      hasBaseline,
    })
    if (!check.ok) return this.refuse(check.code, check.reason)
    const bundle = check.bundle

    if (options.fromCache !== true && this.currentBundle !== undefined) {
      const guard = this.monotonic(bundle, this.currentBundle)
      if (guard !== undefined) return guard
    }

    const prior = options.baseline ?? this.current?.documents ?? {}
    const documents: Partial<Record<BundleSectionName, unknown>> = {}
    const absent: BundleSectionName[] = []
    const absentReasons: Partial<Record<BundleSectionName, string>> = {}
    const resolved = new Set<BundleSectionName>()
    for (const name of ALL_BUNDLE_SECTIONS) {
      const section = bundle.sections[name]
      if (section === undefined) continue // a caller narrowed requiredSections
      // The prior accepted document is this node's baseline; the shared rule
      // decides whether an `unchanged` section can be resolved from it.
      const history = (async function* (): AsyncGenerator<SectionHistoryStep> {
        yield section
        if (Object.prototype.hasOwnProperty.call(prior, name)) {
          yield { status: 'present', document: prior[name] }
        }
      })()
      const resolution = await resolveUnchangedSection(name, history)
      if (!resolution.ok) return this.refuse(resolution.code, resolution.reason)
      if (resolution.step.status === 'absent') {
        absent.push(name)
        absentReasons[name] = resolution.step.reason ?? ''
        continue
      }
      documents[name] = resolution.step.document
      resolved.add(name)
    }

    const shouldApply = (name: BundleSectionName): boolean => {
      if (!resolved.has(name)) return false
      if (options.fromCache === true) {
        // `deploymentConfig` is a restart-only stage: the composition root
        // merged the staged document *before* this installer replayed the LKG,
        // so staging it again would re-arm a pending restart forever.
        return name !== 'deploymentConfig'
      }
      // A refresh or a stage is a one-shot action: only a document on the wire
      // triggers it. Live sections are re-applied on every new generation so
      // the policy, budget and registry always agree with the admitted bundle.
      if (name === 'priceCatalog' || name === 'deploymentConfig') {
        if (bundle.sections[name]?.status !== 'present') return false
        // `present` is relative to the plane's previous version, not to what
        // this process is running. Staging or reporting a document the node
        // already has would ask for a restart that changes nothing.
        if (name === 'deploymentConfig' && this.options.isRestartOnlyApplied?.(name, documents[name]) === true) {
          return false
        }
        return true
      }
      return true
    }

    const appliedSections: BundleSectionName[] = []
    const degradations = absent.map(name =>
      name === 'priceCatalog'
        ? 'priceCatalog is absent; the cached rate card is retained'
        : `the section "${name}" is absent; the cached view is retained`)
    // A successful install clears stale apply errors: the new map starts with
    // only the absent-section reasons of this candidate.
    const sectionErrors: Partial<Record<BundleSectionName, string>> = { ...absentReasons }

    // Commit order puts admission last: a throw while swapping the cheaper
    // sections still leaves the authorizer on the previous generation.
    const planned: BundleSectionName[] = (['budget', 'modelRegistry', 'accessPolicy'] as const)
      .filter(name => shouldApply(name))
    if (shouldApply('priceCatalog')) planned.push('priceCatalog')
    if (shouldApply('deploymentConfig')) planned.push('deploymentConfig')

    /** Record the failure on the previous status; the serving generation stays. */
    const refuseApply = (section: BundleSectionName, error: unknown): GatewayBundleInstallOutcome => {
      const failure = error instanceof Error ? error : new Error(String(error))
      this.options.onError?.(failure)
      // The refused candidate never became the serving generation, so only the
      // failing section is added to the *previous* status's errors; its own
      // absent-section reasons are discarded with the rest of the candidate.
      this.currentStatus = {
        ...this.currentStatus,
        sectionErrors: { ...this.currentStatus.sectionErrors, [section]: failure.message },
      }
      return this.refuse('apply-failed', `a section callback refused the bundle: ${failure.message}`)
    }

    // Preflight every planned section before the first commit. A refused budget,
    // registry or price document therefore cannot follow a swapped policy.
    const prepared = new Map<BundleSectionName, unknown>()
    let preparing: BundleSectionName | undefined
    try {
      for (const name of planned) {
        preparing = name
        prepared.set(name, await this.options.prepare?.(name, documents[name], bundle))
      }
    } catch (error) {
      return refuseApply(preparing ?? 'accessPolicy', error)
    }

    let applying: BundleSectionName | undefined
    try {
      for (const name of planned) {
        applying = name
        if (name === 'priceCatalog') {
          await this.options.onRefresh?.(name, documents[name], bundle, prepared.get(name))
        } else if (name === 'deploymentConfig') {
          await this.options.onStage?.(name, documents[name], bundle, prepared.get(name))
        } else {
          await this.options.onLive?.(name, documents[name], bundle, prepared.get(name))
        }
        appliedSections.push(name)
      }
    } catch (error) {
      return refuseApply(applying ?? 'accessPolicy', error)
    }

    const installed: InstalledSections = {
      version: bundle.version,
      generation: bundle.generation,
      compiledAt: bundle.compiledAt,
      documents,
      absent,
    }
    this.current = installed
    this.currentBundle = bundle
    const verifiedAt = (this.options.now?.() ?? new Date()).toISOString()

    // Commit order: callbacks → cache → status → ACK. A cache failure is
    // reported but does not undo the verified generation or stop the status/ACK.
    if (this.options.cachePath !== undefined) {
      try {
        await this.writeCache(bundle, documents, verifiedAt)
      } catch (error) {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
      }
    }
    const nextStatus: GatewayBundleStatus = {
      appliedVersion: bundle.version,
      generation: bundle.generation,
      installedSections: installed,
      pendingSections: shouldApply('deploymentConfig') ? ['deploymentConfig'] : [],
      degradations,
      sectionErrors,
      lastRejection: undefined,
      lastVerifiedAt: verifiedAt,
    }
    this.currentStatus = nextStatus
    this.options.onStatus?.(nextStatus)

    if (options.fromCache !== true && this.options.client?.ack !== undefined) {
      const ack: GatewayBundleAck = {
        instanceId: this.options.instanceId ?? 'default',
        version: bundle.version,
        generation: bundle.generation,
        appliedSections: appliedSections,
        degradations,
        at: verifiedAt,
      }
      // Fire and forget: a control plane that is down must not undo a verified
      // install, and an ACK failure never throws into the stream loop.
      void Promise.resolve(this.options.client.ack(ack))
        .catch(error => this.options.onError?.(error instanceof Error ? error : new Error(String(error))))
    }

    return { applied: true, reason: 'applied', version: bundle.version, generation: bundle.generation }
  }

  /**
   * Load the last-known-good bundle, if any. The envelope is signature-verified
   * with `hasBaseline: true`: the cache carries the resolved documents itself,
   * so `unchanged` sections can be rebuilt without a second generation.
   * @returns whether a cached generation was installed.
   */
  async loadCache(): Promise<boolean> {
    const path = this.options.cachePath
    if (path === undefined) return false
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
      return false
    }
    let cached: GatewayBundleCache
    try {
      cached = JSON.parse(text) as GatewayBundleCache
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
      return false
    }
    if (typeof cached !== 'object' || cached === null
      || typeof cached.bundle !== 'object' || cached.bundle === null
      || typeof cached.resolved !== 'object' || cached.resolved === null) {
      this.options.onError?.(new Error('the gateway-bundle cache has an invalid shape'))
      return false
    }
    const check = verifyGatewayBundle(cached.bundle, this.options.verifier, {
      ...(this.options.requiredSections !== undefined
        ? { requiredSections: this.options.requiredSections }
        : {}),
      hasBaseline: true,
    })
    if (!check.ok) {
      this.options.onError?.(new Error(`the cached gateway bundle was refused (${check.code}): ${check.reason}`))
      return false
    }
    const outcome = await this.install(cached.bundle, { baseline: cached.resolved, fromCache: true })
    return outcome.applied
  }

  /** The monotonic guard; a returned outcome means the candidate was not applied. */
  private monotonic(
    candidate: GatewayConfigBundle,
    current: GatewayConfigBundle,
  ): GatewayBundleInstallOutcome | undefined {
    if (candidate.version > current.version) return undefined
    if (candidate.version < current.version) {
      return this.refuse(
        'stale',
        `the version ${candidate.version} is older than the installed ${current.version}`,
      )
    }
    if (candidate.generation === current.generation) {
      return {
        applied: false,
        reason: 'already-installed',
        version: current.version,
        generation: current.generation,
      }
    }
    return this.refuse(
      'stale',
      `the version ${candidate.version} repeats the installed version with a different generation `
      + `(compiledAt ${candidate.compiledAt} vs ${current.compiledAt}); replay refused`,
    )
  }

  /** Record a refusal and report it; the serving generation is unchanged. */
  private refuse(code: BundleRejectionCode, reason: string): GatewayBundleInstallOutcome {
    const rejection: BundleRejection = { code, reason }
    this.currentStatus = { ...this.currentStatus, lastRejection: rejection }
    this.options.onRejection?.(rejection)
    return {
      applied: false,
      reason: code,
      ...(this.current !== undefined
        ? { version: this.current.version, generation: this.current.generation }
        : {}),
      rejection,
    }
  }

  /** Atomic LKG write: `.tmp` + rename, mode 0600. */
  private async writeCache(
    bundle: GatewayConfigBundle,
    documents: Partial<Record<BundleSectionName, unknown>>,
    writtenAt: string,
  ): Promise<void> {
    const path = this.options.cachePath as string
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.tmp`
    const cache: GatewayBundleCache = { bundle, resolved: documents, writtenAt }
    await writeFile(temporary, `${JSON.stringify(cache)}\n`, { mode: 0o600 })
    await rename(temporary, path)
  }
}

// ---------------------------------------------------------------------------
// Remote channel
// ---------------------------------------------------------------------------

/** Options for {@link RemoteGatewayConfigBundle}. */
export interface RemoteGatewayConfigBundleOptions {
  /** The bundle source and ACK sink. */
  readonly client: GatewayBundleClient
  /** The verifying installer; holds the LKG path and the install callbacks. */
  readonly installer: GatewayBundleInstaller
  /** Report a transport, cache or verification failure; the last good stays. */
  readonly onError?: (error: Error) => void
  /** The first reconnect delay; defaults to 500 ms. */
  readonly initialRetryDelayMs?: number
  /** The reconnect delay ceiling; defaults to 30 seconds. */
  readonly maxRetryDelayMs?: number
}

/**
 * The live unified-bundle channel: LKG, one bounded initial fetch, then an SSE
 * loop with exponential backoff. A first boot with neither a cache nor a
 * reachable source rejects — there is no "last good" generation to serve, and
 * a cold-start bundle that says `unchanged` is a loud refusal rather than an
 * empty policy set.
 */
export class RemoteGatewayConfigBundle {
  private readonly options: RemoteGatewayConfigBundleOptions
  private controller: AbortController | undefined
  private loop: Promise<void> | undefined
  private stopped = false

  constructor(options: RemoteGatewayConfigBundleOptions) {
    this.options = options
  }

  /** The installer's current status. */
  status(): GatewayBundleStatus {
    return this.options.installer.status()
  }

  /** Verify and install one candidate directly (used by the stream loop and tests). */
  install(candidate: unknown): Promise<GatewayBundleInstallOutcome> {
    return this.options.installer.install(candidate)
  }

  /**
   * Start the channel.
   * @returns when the initial load finished and the stream loop started.
   * @throws {Error} when neither the cache nor the source yielded a verified bundle.
   */
  async start(): Promise<void> {
    try {
      await this.options.installer.loadCache()
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
    }
    try {
      await this.options.installer.install(await this.options.client.bundle())
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
    }
    if (!this.options.installer.hasBaseline()) {
      const rejection = this.options.installer.status().lastRejection
      throw new Error(rejection !== undefined
        ? `no verified gateway config bundle is available (${rejection.code}): ${rejection.reason}`
        : 'no verified gateway config bundle is available')
    }
    const controller = new AbortController()
    this.controller = controller
    this.loop = this.run(controller.signal)
  }

  /** Reconnect on every stream end, with backoff, until stopped. */
  private async run(signal: AbortSignal): Promise<void> {
    let delay = this.options.initialRetryDelayMs ?? 500
    while (!this.stopped && !signal.aborted) {
      try {
        for await (const bundle of this.options.client.stream(signal)) {
          delay = this.options.initialRetryDelayMs ?? 500
          await this.options.installer.install(bundle)
        }
      } catch (error) {
        if (signal.aborted) return
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)))
      }
      if (this.stopped || signal.aborted) return
      await new Promise(resolve => setTimeout(resolve, delay))
      delay = Math.min(this.options.maxRetryDelayMs ?? 30_000, delay * 2)
    }
  }

  /** Stop the stream. */
  async stop(): Promise<void> {
    this.stopped = true
    this.controller?.abort()
    await this.loop
  }
}
