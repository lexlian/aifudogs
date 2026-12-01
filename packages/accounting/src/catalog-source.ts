// SPDX-License-Identifier: Apache-2.0
/**
 * The catalog price source (D-BILL-1, D-BILL-2).
 *
 * One declared source is selected; the others are inert. The bundled
 * `@pydantic/genai-prices` data is the selectable `seed` and the default. A
 * selected `website`/`file` source is acquired on its own refresh policy; the
 * bytes are pinned by their SHA-256, validated through `loadPriceCatalog()`
 * before they replace the in-memory catalog, and cached atomically. A failed
 * refresh or a pin mismatch keeps the last-known-good document, marks the
 * source `stale` and never fails startup.
 *
 * The HTTP ETag is a *transport revision*: it decides whether a conditional
 * GET is worth spending bytes on. It is never compared with `sha256:` and is
 * never merged into `digest`.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { REMOTE_DATA_JSON_URL } from '@pydantic/genai-prices'
import { loadPriceCatalog, PRICE_CATALOG_SOURCE } from './catalog.ts'
import type { PriceCatalog } from './catalog.ts'
import { unwrapGenaiPricesDocument } from './sources/genai-prices.ts'

/** The kinds a declared source can be. `seed` is the built-in, not a feed. */
export const PRICE_SOURCE_KINDS = ['website', 'file', 'registry', 'seed'] as const
export type PriceSourceKind = (typeof PRICE_SOURCE_KINDS)[number]

/** The source's acquisition state; selection and health are both reported. */
export type PriceSourceState = 'selected' | 'inactive' | 'stale' | 'absent'

/** SHA-256 of the exact bytes, in the `sha256:<hex>` form used everywhere else. */
export function digestOfBytes(bytes: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/** Normalise a configured pin: bare 64 hex or `sha256:<hex>`. */
export function normalisePin(pin: string): string {
  return `sha256:${pin.replace(/^sha256:/i, '').toLowerCase()}`
}

/** The body bound for a source that declares none: 8 MiB. */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

/** Render an enforced byte bound the way the diagnostics elsewhere spell it. */
function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`
  return `${bytes} bytes`
}

/** The 40-hex git ref in a website URL, or `undefined` for a rolling ref. */
export function pinnedRefOf(url: string): string | undefined {
  const match = /\/([0-9a-f]{40})(?:\/|$)/i.exec(url)
  return match?.[1]?.toLowerCase()
}

/** The honest version of a source: a pinned ref, `main@<digest>`, or the package. */
export function priceSourceVersionOf(url: string | undefined, digest: string | undefined): string {
  if (url === undefined) return PRICE_CATALOG_SOURCE
  return pinnedRefOf(url) ?? `main@${digest ?? 'unknown'}`
}

/** A cached remote document. The cache is a transport, not a second source. */
export interface CatalogSnapshot {
  /** The ingestion source that produced it. */
  readonly source: string
  /**
   * The URL it was fetched from. This cache/wire form stays `url`: it is read
   * by older builds and is the name the catalog format pins; the renamed
   * `website` lives on source definitions and on `status()`.
   */
  readonly url?: string
  /** SHA-256 of the fetched bytes; never an ETag. */
  readonly digest?: string
  /** The transport revision (ETag) of the representation. */
  readonly revision?: string
  /** When the fetch completed (ISO 8601). */
  readonly fetchedAt: string
  /** The untrusted provider array, validated on read. */
  readonly data: unknown
}

/** A durable last-known-good catalog. */
export interface PriceCatalogCache {
  /** Read the cached snapshot, when there is one. */
  read(): Promise<CatalogSnapshot | undefined>
  /** Write a snapshot atomically. */
  write(snapshot: CatalogSnapshot): Promise<void>
}

/** The on-disk cache. */
export class FilePriceCatalogCache implements PriceCatalogCache {
  constructor(private readonly path: string) {}

  async read(): Promise<CatalogSnapshot | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as Partial<CatalogSnapshot>
      if (typeof parsed.fetchedAt !== 'string' || parsed.data === undefined) return undefined
      return {
        source: typeof parsed.source === 'string' ? parsed.source : PRICE_CATALOG_SOURCE,
        ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
        ...(typeof parsed.digest === 'string' ? { digest: parsed.digest } : {}),
        ...(typeof parsed.revision === 'string' ? { revision: parsed.revision } : {}),
        fetchedAt: parsed.fetchedAt,
        data: parsed.data,
      }
    } catch {
      // A missing or unreadable cache is the normal first-boot case.
      return undefined
    }
  }

  async write(snapshot: CatalogSnapshot): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.tmp`
    await writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 })
    await rename(temporary, this.path)
  }
}

/** The subset of `fetch` the source needs; the headers are optional in tests. */
export interface CatalogFetchResponse {
  readonly ok: boolean
  readonly status: number
  readonly text: () => Promise<string>
  readonly headers?: { get(name: string): string | null }
}

export type CatalogFetch = (url: string, init: {
  readonly headers: Record<string, string>
  readonly signal?: AbortSignal
}) => Promise<CatalogFetchResponse>

/** The source's options. */
export interface CatalogPriceSourceOptions {
  /** The cache; omit for no durable copy. */
  readonly cache?: PriceCatalogCache
  /** The document URL. @deprecated Use `website`. */
  readonly url?: string
  /** The website document URL, renamed from `url`. */
  readonly website?: string
  /** A local document, for `kind: file`. */
  readonly path?: string
  /** The local registry file, for `kind: registry`. */
  readonly file?: string
  /**
   * Parses a registry document into a catalog. Injected by the composition
   * root because this package has no YAML dependency; a `registry` source
   * cannot start without it.
   */
  readonly catalogLoader?: (text: string, defaultCurrency?: string) => Promise<PriceCatalog>
  /** The declared id; defaults to `seed`. */
  readonly id?: string
  /** Defaults to `website` when an address is present, else `seed`. */
  readonly kind?: PriceSourceKind
  /** Whether this instance is the one selected; defaults to true. */
  readonly selected?: boolean
  /**
   * Acquire the document even when this source is not selected. Metadata-only
   * declarations still report models, prices and last update; selection alone
   * decides which catalog bills. Defaults to `selected`.
   */
  readonly acquire?: boolean
  /** The loader that parses the document, for provenance only. */
  readonly loader?: string
  /** The source's default currency. */
  readonly currency?: string
  /** Body digest pin: bare 64 hex or `sha256:<hex>`. A mismatch is stale, never a throw. */
  readonly sha256?: string
  /** Refuse a body larger than this many bytes; defaults to 8 MiB. */
  readonly maxBytes?: number
  /** The request timeout; defaults to 5 seconds. */
  readonly timeoutMs?: number
  /** The fetch implementation; defaults to the global. */
  readonly fetch?: CatalogFetch
  /** File bytes reader, injected for tests; defaults to `node:fs`. */
  readonly readFile?: (path: string) => Promise<string>
  /** The clock, injected for tests. */
  readonly now?: () => Date
  /** Receives a refresh failure; defaults to a no-op. */
  readonly onError?: (error: unknown) => void
}

/** The source's current status, including provenance and selection. */
export interface CatalogPriceStatus {
  /** The parsed catalog's ingestion label, kept for wire compatibility. */
  readonly source: string
  /** The declared source id. */
  readonly id: string
  /** How the bytes arrive. */
  readonly kind: PriceSourceKind
  /** The source's default currency. */
  readonly currency: string
  /** Whether this is the selected source. */
  readonly selected: boolean
  /** Selection first, health second; an inactive source is never acquired. */
  readonly state: PriceSourceState
  /** A pinned git ref, `main@<digest>`, or the seed package version. */
  readonly version: string
  /** SHA-256 of the active document bytes; never an ETag. */
  readonly digest?: string
  /** The configured body-digest pin, normalised. */
  readonly sha256?: string
  /** The website URL, when this is a website source. */
  readonly website?: string
  /** The file path, when this is a file source. */
  readonly path?: string
  /** Who authored the numbers. */
  readonly origin: PriceSourceKind
  /** Where the active document came from. */
  readonly delivery: 'none' | 'bundled' | 'cache' | 'live'
  /** The transport revision (ETag). Never a digest, never a version. */
  readonly revision?: string
  /** When the active document was fetched. */
  readonly fetchedAt?: string
  /** How old the active document is, in seconds. */
  readonly ageSeconds?: number
  /** Whether the last refresh failed or a pin refused the body. */
  readonly stale: boolean
  /** Number of priced models in the active document. */
  readonly skus?: number
  /** Number of rows the loader skipped. */
  readonly skipped?: number
  /** The last refusal, when there was one. */
  readonly lastError?: string
}

/** The catalog source. */
export class CatalogPriceSource {
  private catalog: PriceCatalog | undefined
  private fetchedAt: string | undefined
  private stale = false
  private digest: string | undefined
  private revision: string | undefined
  private lastError: string | undefined
  private delivery: CatalogPriceStatus['delivery'] = 'none'
  private readonly options: CatalogPriceSourceOptions
  private readonly id: string
  private readonly kind: PriceSourceKind
  private readonly selected: boolean
  private readonly acquire: boolean
  private readonly currency: string

  constructor(options: CatalogPriceSourceOptions = {}) {
    this.options = options
    // A bare instance keeps the legacy website behaviour (the packaged URL is
    // the refresh default); `priceSourcesOf` always passes the explicit kind,
    // and the config-level default selection is `seed`.
    this.kind = options.kind ?? (options.path !== undefined ? 'file' : 'website')
    this.id = options.id ?? (this.kind === 'seed' ? 'seed' : 'default')
    this.selected = options.selected ?? true
    this.acquire = options.acquire ?? this.selected
    this.currency = options.currency ?? 'USD'
  }

  /** The active catalog, or `undefined` before `start()`. */
  current(): PriceCatalog | undefined {
    return this.catalog
  }

  /** The active document's status: selected source, health and provenance. */
  status(): CatalogPriceStatus {
    const fetchedAt = this.fetchedAt
    const ageSeconds = fetchedAt === undefined
      ? undefined
      : Math.max(0, Math.floor(((this.options.now?.() ?? new Date()).getTime() - Date.parse(fetchedAt)) / 1_000))
    const website = this.options.website ?? this.options.url
    const path = this.options.path ?? this.options.file
    const state: PriceSourceState = !this.selected
      ? 'inactive'
      : this.stale
        ? 'stale'
        : this.catalog === undefined ? 'absent' : 'selected'
    return {
      source: this.catalog?.source ?? PRICE_CATALOG_SOURCE,
      id: this.id,
      kind: this.kind,
      currency: this.currency,
      selected: this.selected,
      state,
      version: this.kind === 'registry'
        ? this.catalog?.source ?? 'registry'
        : priceSourceVersionOf(website, this.digest),
      ...(this.digest !== undefined ? { digest: this.digest } : {}),
      ...(this.options.sha256 !== undefined ? { sha256: normalisePin(this.options.sha256) } : {}),
      ...(website !== undefined ? { website } : {}),
      ...(path !== undefined ? { path } : {}),
      origin: this.kind,
      delivery: this.delivery,
      ...(this.revision !== undefined ? { revision: this.revision } : {}),
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
      ...(ageSeconds !== undefined ? { ageSeconds } : {}),
      stale: this.stale,
      ...(this.catalog !== undefined ? {
        skus: this.catalog.models.length,
        skipped: this.catalog.skipped.length,
      } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    }
  }

  /**
   * Load the cache, then the bundled seed, without a network call.
   *
   * A declaration that is neither selected nor acquire-enabled never reaches
   * its cache or its reader. The bundled seed is not an acquisition of the
   * declared source, so it is the fallback even for such an instance when this
   * is called defensively.
   */
  async start(): Promise<PriceCatalog> {
    // A registry source has no packaged fallback: its bytes are the registry
    // file the composition root already loaded. Acquiring it is the start.
    if (this.kind === 'registry') {
      await this.refresh()
      if (this.catalog === undefined) throw new Error(`the registry price source "${this.id}" has no catalog`)
      return this.catalog
    }
    if (this.acquire) {
      const cached = await this.options.cache?.read()
      if (cached !== undefined) {
        try {
          this.catalog = await loadPriceCatalog(cached.data)
          this.fetchedAt = cached.fetchedAt
          this.digest = cached.digest
          this.revision = cached.revision
          this.delivery = 'cache'
          // A pin that no longer matches the cached bytes is a stale source,
          // but the cached document stays live: it is the last-known-good.
          const pin = this.options.sha256 === undefined ? undefined : normalisePin(this.options.sha256)
          const mismatch = pin !== undefined && cached.digest !== pin
          this.stale = mismatch
          if (mismatch) {
            this.lastError = `sha256 pin mismatch: expected ${pin}, cached ${cached.digest ?? 'none'}`
            this.options.onError?.(new Error(this.lastError))
          }
          return this.catalog
        } catch (error) {
          this.options.onError?.(error)
        }
      }
    }
    this.catalog = await loadPriceCatalog()
    // The bundled seed has no fetch instant; the console renders the age as
    // unknown rather than claiming it was refreshed now.
    this.fetchedAt = undefined
    this.digest = undefined
    this.revision = undefined
    this.delivery = 'bundled'
    this.stale = false
    this.lastError = undefined
    return this.catalog
  }

  /**
   * Acquire the selected source: fetch or read, pin-check, parse, cache, swap.
   *
   * A pin mismatch, an oversized body, a parse failure and a transport failure
   * all keep the current catalog and mark it stale. Nothing is thrown: the
   * caller is a startup/interval/manual refresh path, not a request. A source
   * that is neither selected nor acquire-enabled, and the seed, are never
   * acquired at all.
   */
  async refresh(): Promise<boolean> {
    if (!this.acquire || this.kind === 'seed') return false
    if (this.catalog === undefined && this.kind !== 'registry') await this.start()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 5_000)
    try {
      let text: string
      let revision: string | undefined
      if (this.kind === 'file' || this.kind === 'registry') {
        const path = this.options.file ?? this.options.path
        if (path === undefined) throw new Error(`a ${this.kind} price source needs a ${this.kind === 'registry' ? 'file' : 'path'}`)
        text = this.options.readFile !== undefined
          ? await this.options.readFile(path)
          : await readFile(path, 'utf8')
      } else {
        const fetchImpl = this.options.fetch ?? (globalThis.fetch as unknown as CatalogFetch)
        const website = this.options.website ?? this.options.url ?? REMOTE_DATA_JSON_URL
        const response = await fetchImpl(website, {
          headers: {
            accept: 'application/json',
            // A stable ETag: the gzip representation has a different one.
            'accept-encoding': 'identity',
            ...(this.revision !== undefined ? { 'if-none-match': this.revision } : {}),
          },
          signal: controller.signal,
        })
        revision = response.headers?.get('etag') ?? undefined
        if (response.status === 304) {
          // The representation did not change: zero body bytes, keep the digest.
          // A pin mismatch is not cured by a 304 — the bytes we keep are still
          // the ones the pin refused — so health state is left untouched.
          this.revision = revision ?? this.revision
          return true
        }
        if (!response.ok) throw new Error(`the price catalog answered ${response.status}`)
        text = await response.text()
      }
      const size = Buffer.byteLength(text, 'utf8')
      const maxBytes = this.options.maxBytes ?? DEFAULT_MAX_BYTES
      if (size > maxBytes) {
        throw new Error(`the price catalog body is ${size} bytes, over the ${formatByteLimit(maxBytes)} limit`)
      }
      const digest = digestOfBytes(text)
      const pin = this.options.sha256 === undefined ? undefined : normalisePin(this.options.sha256)
      if (pin !== undefined && digest !== pin) {
        // The one failure that says "the thing you pinned is not what arrived".
        // Both digests are named in one warning; last-known-good stays live.
        const error = new Error(`sha256 pin mismatch: expected ${pin}, received ${digest}`)
        this.stale = true
        this.lastError = error.message
        this.options.onError?.(error)
        return false
      }
      let catalog: PriceCatalog
      let data: unknown
      if (this.kind === 'registry') {
        const loader = this.options.catalogLoader
        if (loader === undefined) throw new Error('a registry price source needs a catalogLoader')
        catalog = await loader(text, this.currency)
      } else {
        // A file source ships the same cache-wrapper shape as a saved remote
        // document (`{source, url, fetchedAt, data}`), while a website serves
        // the bare provider array. `loadPriceCatalog` only accepts arrays, so
        // unwrap here — and cache the unwrapped array, which is what `start()`
        // hands to the validator on the next boot.
        data = unwrapGenaiPricesDocument(JSON.parse(text)).data
        catalog = await loadPriceCatalog(data)
      }
      const fetchedAt = (this.options.now?.() ?? new Date()).toISOString()
      const website = this.options.website ?? this.options.url
      // A registry source reloads from its live descriptors on every start and
      // refresh (it is a local file, not a fetched document), so persisting a
      // genai-shaped cache snapshot would be a stale second truth.
      if (this.kind !== 'registry') {
        const snapshot: CatalogSnapshot = {
          source: this.catalog?.source ?? PRICE_CATALOG_SOURCE,
          ...(website !== undefined ? { url: website } : {}),
          ...(digest !== undefined ? { digest } : {}),
          ...(revision !== undefined ? { revision } : {}),
          fetchedAt,
          data,
        }
        await this.options.cache?.write(snapshot)
      }
      this.catalog = catalog
      this.fetchedAt = fetchedAt
      this.digest = digest
      // The ETag is a transport revision only; it never enters `digest`.
      this.revision = revision
      this.delivery = 'live'
      this.stale = false
      this.lastError = undefined
      return true
    } catch (error) {
      this.stale = true
      this.lastError = error instanceof Error ? error.message : String(error)
      this.options.onError?.(error)
      return false
    } finally {
      clearTimeout(timer)
    }
  }
}
