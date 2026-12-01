// SPDX-License-Identifier: Apache-2.0
/**
 * The optional N-API binding.
 *
 * This package is an **optional** dependency of the provider. Its loader
 * throws when the binary has not been built, and the provider catches that
 * throw and keeps the pure-JS scanner. The scanner contract is identical, so
 * an unbuilt binary costs throughput, never correctness.
 */

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

let binding
try {
  binding = require('../build/Release/sse_scanner.node')
} catch (error) {
  throw new Error(`@aifudogs/gateway-sse-native is not built: ${error instanceof Error ? error.message : String(error)}`)
}

/**
 * Find every LF byte in a chunk.
 * @param {Buffer|Uint8Array} chunk - the bytes.
 * @returns {number[]} the 0-based indices of `\n`.
 */
export function findNewlines(chunk) {
  return binding.findNewlines(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
}
