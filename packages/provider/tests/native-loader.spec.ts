// SPDX-License-Identifier: Apache-2.0
/**
 * The optional native binding loader.
 *
 * The binding is an optional dependency, so the loader's contract is about the
 * two ways it can be absent: explicitly disabled, and demanded by CI. Each test
 * reloads the module, because the loader caches its verdict for the process.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { nativeAvailable } from '../src/native.ts'

/** Reload the loader so it re-reads the environment. */
async function load(): Promise<typeof import('../src/native.ts')> {
  vi.resetModules()
  return import('../src/native.ts')
}

afterEach(() => {
  delete process.env.AIFUDOGS_DISABLE_NATIVE
  delete process.env.AIFUDOGS_REQUIRE_NATIVE
})

describe('the native SSE binding loader', () => {
  it('honours AIFUDOGS_DISABLE_NATIVE even when the binding is built', async () => {
    process.env.AIFUDOGS_DISABLE_NATIVE = '1'

    const native = await load()

    expect(native.loadNativeBinding()).toBeUndefined()
    expect(native.nativeAvailable()).toBe(false)
  })

  it('fails loudly when native acceleration is required but disabled', async () => {
    process.env.AIFUDOGS_DISABLE_NATIVE = '1'
    process.env.AIFUDOGS_REQUIRE_NATIVE = '1'

    const native = await load()

    expect(() => native.assertNativeIfRequired()).toThrow(
      /AIFUDOGS_REQUIRE_NATIVE=1 but @aifudogs\/gateway-sse-native did not load/,
    )
  })

  it('does nothing when the requirement is not set', async () => {
    process.env.AIFUDOGS_DISABLE_NATIVE = '1'

    const native = await load()

    expect(() => native.assertNativeIfRequired()).not.toThrow()
  })

  it.skipIf(!nativeAvailable())('exposes the built binding through the loader', async () => {
    const native = await load()
    const binding = native.loadNativeBinding()

    expect(native.nativeAvailable()).toBe(true)
    expect(binding?.findNewlines(new TextEncoder().encode('a\nb\n'))).toEqual([1, 3])
  })
})
