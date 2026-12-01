// SPDX-License-Identifier: Apache-2.0
/**
 * The pricing-source loader seam.
 *
 * A pricing source has two independent axes: its **kind** says how the bytes
 * arrive (`website` or `file`), and its **loader** says who knows their shape.
 * A loader is a pure `bytes → rows` function — it never opens a socket, reads
 * config or touches a database — so the same parser provably handles a live
 * URL and the saved copy of it. Acquisition lives in `read.ts`, which is the
 * only place that performs I/O and computes the digest.
 */

import type { GatewayCurrency } from '../money.ts'
import type { CatalogSkip, PriceCatalog } from '../catalog.ts'

/** Options a caller passes to a loader's `parse`. */
export interface ParsePriceDocumentOptions {
  /** The currency to stamp on every row that does not state one. */
  readonly defaultCurrency?: GatewayCurrency
}

/** Where a document's bytes came from, and what the transport reported. */
export interface SourceTransport {
  /** The kind of transport that produced the bytes. */
  readonly kind: 'website' | 'file'
  /** The HTTP validator, when the server supplied one. */
  readonly etag?: string
  /** The HTTP `Last-Modified` value, when the server supplied one. */
  readonly lastModified?: string
  /** The file's modification time in epoch milliseconds, for `kind: 'file'`. */
  readonly mtimeMs?: number
  /** The HTTP status, for `kind: 'website'`. */
  readonly status?: number
}

/** One document, read but not yet parsed. */
export interface LoadedDocument {
  /** The exact bytes; the digest is computed over these, not over a re-encoding. */
  readonly bytes: Uint8Array
  /** `sha256:<64 hex>` over `bytes`. */
  readonly digest: string
  /** The URL or absolute path the bytes came from. */
  readonly uri: string
  /** When the document was read (ISO 8601). */
  readonly fetchedAt: string
  /** The transport's own metadata. */
  readonly transport: SourceTransport
}

/** A loaded document, parsed and validated into catalog rows. */
export interface ParsedPriceDocument {
  /** The loader that parsed it. */
  readonly loader: string
  /** The document format the loader recognised. */
  readonly format: string
  /**
   * Where the numbers came from, in the form stamped on every card version:
   * a package version, a pinned git ref, or the document digest.
   */
  readonly version: string
  /** The bytes' digest, carried through so a card can name them. */
  readonly digest: string
  /** The URL or path the bytes came from. */
  readonly uri: string
  /** When the bytes were read (ISO 8601). */
  readonly fetchedAt: string
  /** The validated catalog. */
  readonly catalog: PriceCatalog
  /** The rows the parser refused, with the reason for each. */
  readonly skipped: readonly CatalogSkip[]
}

/** A document-format adapter. Pure: no I/O, no clock, no config. */
export interface PriceSourceLoader {
  /** The id a source config names (`loader: genai-prices`). */
  readonly id: string
  /** The document format this loader understands. */
  readonly format: string
  /**
   * Parse a loaded document.
   * @param document - the bytes and their provenance.
   * @param options - the source's default currency (a per-model row may override).
   * @returns the validated catalog plus the provenance to report.
   * @throws {Error} when the document is not the format this loader knows; a
   *   per-row failure is a `skipped` entry, never a throw.
   */
  parse(document: LoadedDocument, options?: ParsePriceDocumentOptions): Promise<ParsedPriceDocument>
}
