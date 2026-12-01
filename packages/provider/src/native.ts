// SPDX-License-Identifier: Apache-2.0
/**
 * The optional native binding loader.
 *
 * The binding is an `optionalDependency`: a deployment that never builds it
 * still runs, on the pure-JS scanner. `AIFUDOGS_REQUIRE_NATIVE=1` turns a
 * missing binding into a hard failure, which is how CI proves both paths are
 * the same scanner.
 */

import { createRequire } from 'node:module'

/** The native module's shape. */
export interface NativeSseBinding {
  /**
   * Find every LF byte in a chunk.
   * @param chunk - the bytes.
   * @returns the indices of `\n`.
   */
  findNewlines(chunk: Uint8Array): number[]
}

let cached: NativeSseBinding | null | undefined

/**
 * Load the native binding, once.
 * @returns the binding, or `undefined` when it is not built.
 */
export function loadNativeBinding(): NativeSseBinding | undefined {
  if (cached !== undefined) return cached ?? undefined
  if (process.env.AIFUDOGS_DISABLE_NATIVE === '1') {
    cached = null
    return undefined
  }
  try {
    const require = createRequire(import.meta.url)
    const binding = require('@aifudogs/gateway-sse-native') as NativeSseBinding
    cached = typeof binding.findNewlines === 'function' ? binding : null
  } catch {
    cached = null
  }
  return cached ?? undefined
}

/**
 * Whether the native binding is available.
 * @returns whether it loaded.
 */
export function nativeAvailable(): boolean {
  return loadNativeBinding() !== undefined
}

/**
 * Fail loudly when native acceleration was required but is missing.
 *
 * CI sets `AIFUDOGS_REQUIRE_NATIVE=1`, so a build that silently produced no
 * binding cannot pass the equivalence suite by falling back.
 */
export function assertNativeIfRequired(): void {
  if (process.env.AIFUDOGS_REQUIRE_NATIVE !== '1') return
  if (!nativeAvailable()) {
    throw new Error('AIFUDOGS_REQUIRE_NATIVE=1 but @aifudogs/gateway-sse-native did not load')
  }
}
