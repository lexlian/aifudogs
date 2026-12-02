// SPDX-License-Identifier: Apache-2.0
/**
 * YAML loading with the empty-document contract the CLI relies on.
 *
 * js-yaml 5.5.0 throws "expected a document, but the input is empty" for a
 * whitespace-only file; version 4 returned `undefined`. Every caller treats
 * `undefined` as an empty document — defaults for the gateway config, a named
 * refusal for the registry, a missing section for the managed documents — so
 * the wrapper restores that one behaviour at the place the CLI loads YAML.
 */

import { CORE_SCHEMA, load } from 'js-yaml'

/**
 * Parse a YAML document, reporting whitespace-only input as `undefined`.
 * @param text - the file contents.
 * @param filename - the path used in parse errors, when one is known.
 * @returns the parsed document, or `undefined` for an empty file.
 */
export function loadYaml(text: string, filename?: string): unknown {
  if (text.trim() === '') return undefined
  return filename === undefined
    ? load(text, { schema: CORE_SCHEMA })
    : load(text, { schema: CORE_SCHEMA, filename })
}
