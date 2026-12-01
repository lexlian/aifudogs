// SPDX-License-Identifier: Apache-2.0
/**
 * Config generation semantics.
 *
 * A policy bundle is compiled, signed, and applied atomically: a partial
 * bundle is never observable, and an invalid candidate leaves the previous
 * generation fully active. State created under a generation stays scoped to
 * that generation, so a rollback returns to the previous generation's state,
 * not to a world the new generation partially prepared.
 */

import { createHmac } from 'node:crypto'

/**
 * The bundle **format** version this binary reads (D87).
 *
 * Distinct from `ConfigBundle.version`, which is a monotonic revision counter:
 * a revision orders generations, a format says whether a generation can be
 * read at all. A data plane refuses a bundle whose format it does not support
 * rather than mis-reading a credential record, which would deny every request
 * at admission instead of failing cleanly.
 */
export const BUNDLE_FORMAT_VERSION = 3

/** One signed, versioned configuration bundle. */
export interface ConfigBundle {
  /**
   * The format the bundle was written in (D87).
   *
   * Absent on a bundle written before the field existed, which is a **format
   * 1** bundle: a v2 data plane refused those, because their key records carry
   * the four fixed ids a v2 resolver cannot name.
   */
  readonly formatVersion?: number
  /** The monotonic revision number. */
  readonly version: number
  /** An opaque identifier, unique per compiled bundle. */
  readonly generation: string
  /** The plugin configuration, keyed by plugin name. */
  readonly config: Record<string, unknown>
  /** When the bundle was compiled. */
  readonly compiledAt: string
  /** The signature over the canonical payload. */
  readonly signature: string
}

/** Something that can sign and verify a canonical payload. */
export interface BundleSigner {
  /**
   * Sign a canonical payload.
   * @param canonical - the canonical JSON.
   * @returns the signature.
   */
  sign(canonical: string): string
}

/**
 * An HMAC-SHA256 signer over a shared secret.
 * @param key - the shared secret.
 * @returns the signer.
 */
export function createHmacSigner(key: string): BundleSigner {
  return {
    sign(canonical: string): string {
      return createHmac('sha256', key).update(canonical).digest('hex')
    },
  }
}

/**
 * Serialize a value deterministically.
 *
 * Object keys are sorted recursively, so two processes compiling the same
 * configuration produce the same bytes — which is what makes a signature
 * verifiable across the fleet.
 * @param value - the value.
 * @returns the canonical JSON.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
  return `{${entries.join(',')}}`
}

/** The canonical payload a signature covers. */
function payload(bundle: Omit<ConfigBundle, 'signature'>): string {
  return canonicalJson({
    ...(bundle.formatVersion !== undefined ? { formatVersion: bundle.formatVersion } : {}),
    version: bundle.version,
    generation: bundle.generation,
    config: bundle.config,
    compiledAt: bundle.compiledAt,
  })
}

/**
 * Compile a bundle.
 *
 * The signer is optional: bundle mode authenticates the gateway config
 * envelope, so a compiler that has no inner key emits `signature: ''` rather
 * than requiring one. A caller that still signs passes its signer unchanged.
 * @param version - the revision number.
 * @param config - the plugin configuration.
 * @param signer - the signer; omitted compiles an unsigned bundle.
 * @returns the bundle.
 */
export function compileBundle(
  version: number,
  config: Record<string, unknown>,
  signer?: BundleSigner,
): ConfigBundle {
  const unsigned = {
    formatVersion: BUNDLE_FORMAT_VERSION,
    version,
    generation: `gen_${version}_${Date.now()}`,
    config,
    compiledAt: new Date().toISOString(),
  }
  return { ...unsigned, signature: signer === undefined ? '' : signer.sign(payload(unsigned)) }
}

/**
 * Verify a bundle's signature.
 * @param bundle - the bundle.
 * @param signer - the signer.
 * @returns whether the signature holds.
 */
export function verifyBundle(bundle: ConfigBundle, signer: BundleSigner): { ok: true } | { ok: false; reason: string } {
  const { signature, ...unsigned } = bundle
  // D87: a format this binary cannot read is refused whole, before the
  // signature is even consulted — a well-signed bundle in the wrong format is
  // still unreadable.
  if ((bundle.formatVersion ?? 1) !== BUNDLE_FORMAT_VERSION) {
    return {
      ok: false,
      reason: `the bundle is format ${bundle.formatVersion ?? 1}; this data plane reads format ${BUNDLE_FORMAT_VERSION}`,
    }
  }
  const expected = signer.sign(payload(unsigned))
  if (signature !== expected) {
    return { ok: false, reason: `signature mismatch (expected ${expected.slice(0, 12)}…, got ${signature.slice(0, 12)}…)` }
  }
  return { ok: true }
}

/*
 * The generation holder is deliberately not here. A signed bundle is compiled
 * and verified by this module, but the *active* generation is owned by the
 * component that enforces it: `@aifudogs/gateway-policy` builds an immutable
 * `PolicyEvaluator` from a verified bundle, and `@aifudogs/gateway-control` +
 * `@aifudogs/gateway-distribution` own the publish/hold/last-known-good swap.
 * A second holder in this package was tested but never reached the request
 * path, which is exactly the drift this package avoids.
 */
