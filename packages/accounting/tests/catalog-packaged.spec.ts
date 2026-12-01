// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import { loadPriceCatalog } from '@aifudogs/gateway-accounting'

/**
 * The packaged read.
 *
 * `waitForUpdate()` is the only path that can report "no data"; the gateway
 * must refuse to start with an empty catalog rather than price everything as
 * zero.
 */

vi.mock('@pydantic/genai-prices', () => ({
  waitForUpdate: async () => null,
  REMOTE_DATA_JSON_URL: 'https://example.invalid/prices.json',
}))

describe('the packaged price data', () => {
  it('refuses an empty packaged catalog instead of starting with no prices', async () => {
    await expect(loadPriceCatalog()).rejects.toThrow(/the package reports no price data/)
  })
})
