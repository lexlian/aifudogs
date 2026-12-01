// SPDX-License-Identifier: Apache-2.0
/**
 * The only two readers of price documents: a URL and a file.
 *
 * Both return the same `LoadedDocument`, so a loader cannot tell — and must
 * not care — which transport produced the bytes. That is what makes an
 * air-gapped copy of a website document parse identically to the live one.
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import type { LoadedDocument, SourceTransport } from './types.ts'

/** The default network budget for one price document. */
export const DEFAULT_TIMEOUT_MS = 10_000

/**
 * The digest of a byte sequence.
 * @param bytes - the bytes.
 * @returns `sha256:<64 lowercase hex>`.
 */
export function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/** Options shared by both readers. */
interface ReaderOptions {
  /** The clock, injectable so a test states its own instant. */
  readonly now?: () => Date
}

/** Options for {@link readPriceDocumentFile}. */
export interface ReadFileOptions extends ReaderOptions {}

/** Options for {@link readPriceDocumentWebsite}. */
export interface ReadWebsiteOptions extends ReaderOptions {
  /** The fetch implementation, injectable for tests. Defaults to the global. */
  readonly fetch?: typeof globalThis.fetch
  /** The network budget in milliseconds. */
  readonly timeoutMs?: number
  /** An external cancellation signal, composed with the timeout. */
  readonly signal?: AbortSignal
  /** Extra request headers (an `Authorization` for a private mirror). */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * Read a price document from disk.
 * @param path - an absolute path, or one relative to the process's working directory.
 * @param options - the clock, for a deterministic `fetchedAt`.
 * @returns the bytes and their provenance.
 * @throws {Error} when the file cannot be read or is empty.
 */
export async function readPriceDocumentFile(
  path: string,
  options: ReadFileOptions = {},
): Promise<LoadedDocument> {
  const absolute = resolve(path)
  const metadata = await stat(absolute)
  if (!metadata.isFile()) throw new Error(`file price source: ${absolute} is not a regular file`)
  const bytes = new Uint8Array(await readFile(absolute))
  if (bytes.byteLength === 0) throw new Error(`file price source: ${absolute} is empty`)
  return {
    bytes,
    digest: digestOf(bytes),
    uri: absolute,
    fetchedAt: (options.now ?? (() => new Date()))().toISOString(),
    transport: { kind: 'file', mtimeMs: metadata.mtimeMs },
  }
}

/**
 * Fetch a price document over HTTP(S).
 * @param url - the absolute URL.
 * @param options - the fetch implementation, timeout, headers and clock.
 * @returns the bytes and their provenance.
 * @throws {Error} when the request fails or the response is not a 2xx.
 */
export async function readPriceDocumentWebsite(
  url: string,
  options: ReadWebsiteOptions = {},
): Promise<LoadedDocument> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const budget = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeout = AbortSignal.timeout(budget)
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const init: RequestInit =
    options.headers === undefined ? { signal } : { signal, headers: { ...options.headers } }
  const response = await fetchImpl(url, init)
  if (!response.ok) {
    throw new Error(`website price source: ${url} returned ${response.status} ${response.statusText}`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength === 0) throw new Error(`website price source: ${url} returned an empty body`)
  const transport: SourceTransport = {
    kind: 'website',
    status: response.status,
    ...(response.headers.get('etag') === null ? {} : { etag: response.headers.get('etag')! }),
    ...(response.headers.get('last-modified') === null
      ? {}
      : { lastModified: response.headers.get('last-modified')! }),
  }
  return {
    bytes,
    digest: digestOf(bytes),
    uri: url,
    fetchedAt: (options.now ?? (() => new Date()))().toISOString(),
    transport,
  }
}

/**
 * The file name a URL would be saved under, for a fetch script's default path.
 * @param url - the absolute URL.
 * @returns the last path segment, or `prices.json` when the URL has none.
 */
export function suggestedFileName(url: string): string {
  const last = basename(new URL(url).pathname)
  return last === '' || last === '/' ? 'prices.json' : last
}
