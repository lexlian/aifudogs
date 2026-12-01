// SPDX-License-Identifier: Apache-2.0
/**
 * Ambient types for `js-yaml` v4 (D70).
 *
 * The package ships no type declarations. This is deliberately **narrow**: the
 * gateway uses `load` to parse a document into `unknown` — every shape check
 * after that is the loader's, not a library's — and `dump` to render the
 * human-readable `config dump --yaml` path. Declaring more of the API would
 * invite a caller to trust an unvalidated parse.
 */
declare module 'js-yaml' {
  /** A YAML schema; `CORE_SCHEMA` is YAML 1.2 core, without implicit timestamps. */
  export const CORE_SCHEMA: unknown

  /** Parse the first document. A malformed document throws. */
  export function load(input: string, options?: { readonly schema?: unknown; readonly filename?: string }): unknown

  /** Serialize a value. */
  export function dump(input: unknown, options?: {
    readonly indent?: number
    readonly lineWidth?: number
    readonly noRefs?: boolean
    readonly sortKeys?: boolean
  }): string
}
