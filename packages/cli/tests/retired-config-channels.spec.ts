// SPDX-License-Identifier: Apache-2.0
/**
 * The retired-channel table is one rule.
 *
 * A file is refused by `loadConfig()`; a config object handed to `serve` by a
 * test or an embedder is refused by `refuseRemovedConfigKeys()`. Both read
 * `RETIRED_CONFIG_CHANNELS`, so the same key cannot be fatal in one shape and
 * silently accepted in the other — the drift this table replaces.
 */
import { describe, expect, it } from 'vitest'
import {
  RETIRED_CONFIG_CHANNELS,
  defaultConfig,
  defaultConfigDocument,
  refuseRemovedConfigKeys,
  validateGatewayConfigDocument,
} from '../src/config.ts'

const PATH = 'gateway.config.yaml'

/** Set one dotted path on a fresh record. */
function withPath(path: string, value: unknown): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  setPath(root, path, value)
  return root
}

/** Set one dotted path in place, keeping the rest of the document. */
function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('.')
  let current = root
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment]
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      current[segment] = {}
    }
    current = current[segment] as Record<string, unknown>
  }
  current[segments[segments.length - 1]!] = value
}

/** The six-key document path that carries a document field. */
function documentPathOf(field: string): string {
  if (field.startsWith('bootstrap.')) return field
  if (field.startsWith('policy.')) return `deploymentConfig.${field}`
  if (field.startsWith('controlPlane.') || field.startsWith('gatewayBundle.') || field.startsWith('trustRoots.')) {
    return `bootstrap.${field}`
  }
  return field
}

/** Every runtime key the table names, in table order. */
const RUNTIME_PATHS = RETIRED_CONFIG_CHANNELS.flatMap(entry => entry.runtime)

/** Every document field the table names, in table order. */
const DOCUMENT_FIELDS = RETIRED_CONFIG_CHANNELS.flatMap(entry => entry.document)

/** A built-in document, deep-cloned so a case cannot leak into the next. */
function builtInDocument(): Record<string, unknown> {
  return structuredClone(defaultConfigDocument()) as unknown as Record<string, unknown>
}

describe('the retired-channel table', () => {
  it('names no runtime key or document field twice', () => {
    expect(new Set(RUNTIME_PATHS).size).toBe(RUNTIME_PATHS.length)
    expect(new Set(DOCUMENT_FIELDS).size).toBe(DOCUMENT_FIELDS.length)
  })

  it.each(RUNTIME_PATHS)('refuses %s from a config object', path => {
    expect(() => refuseRemovedConfigKeys(withPath(path, 'retired') as never, PATH))
      .toThrow(new RegExp(`${path.replaceAll('.', '\\.')} is no longer part`))
  })

  it.each(DOCUMENT_FIELDS)('refuses %s from a config file', field => {
    const document = builtInDocument()
    const documentPath = documentPathOf(field)
    setPath(document, documentPath, 'retired')
    expect(() => validateGatewayConfigDocument(document))
      .toThrow(new RegExp(`${field.replaceAll('.', '\\.')} is not accepted`))
  })

  it('refuses the same channel in the nested document shape', () => {
    // An embedder that hands `serve` a document rather than a flattened config
    // must not keep a retired key either.
    expect(() => refuseRemovedConfigKeys(
      { bootstrap: { registryRemote: { url: 'https://r.test' } } } as never,
      PATH,
    )).toThrow(/bootstrap\.registryRemote is no longer part/)
    expect(() => refuseRemovedConfigKeys(
      { deploymentConfig: { policy: { remote: { url: 'https://cp.test' } } } } as never,
      PATH,
    )).toThrow(/deploymentConfig\.policy\.remote is no longer part/)
  })

  it('accepts the built-in config on both paths', () => {
    expect(() => refuseRemovedConfigKeys(defaultConfig(), PATH)).not.toThrow()
    expect(() => validateGatewayConfigDocument(defaultConfigDocument())).not.toThrow()
  })

  it('refuses a retired budget secret instead of warning about it', () => {
    // The severity used to differ: fatal from a file, a warning from an object.
    expect(() => refuseRemovedConfigKeys({ budgets: { signerSecret: 'stale' } } as never, PATH))
      .toThrow(/budgets\.signerSecret is no longer part/)
  })
})
