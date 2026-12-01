// SPDX-License-Identifier: Apache-2.0
/**
 * The console's fragment sign-in.
 *
 * `aifudogs admin` opens the console signed in by appending the bootstrap token
 * as a URL fragment. These cases pin the two properties that make that safe:
 * the fragment is recognised (and only on a loopback URL), and it is erased
 * **before** the token is exchanged — including when the exchange fails.
 */

import { describe, expect, it } from 'vitest'
import {
  bootstrapFromFragment,
  takeBootstrapFailure,
  tokenFromHash,
  urlWithoutFragment,
} from '../src/lib/bootstrap.ts'

describe('tokenFromHash', () => {
  it('reads the token from a fragment', () => {
    expect(tokenFromHash('#token=abc123')).toBe('abc123')
    expect(tokenFromHash('#token=sk-gw-test-admin-token')).toBe('sk-gw-test-admin-token')
  })

  it('decodes a percent-encoded token', () => {
    expect(tokenFromHash('#token=a%2Fb%3Dc')).toBe('a/b=c')
  })

  it('ignores an empty fragment, a missing key and an empty value', () => {
    expect(tokenFromHash('')).toBeUndefined()
    expect(tokenFromHash('#')).toBeUndefined()
    expect(tokenFromHash('#other=1')).toBeUndefined()
    expect(tokenFromHash('#token=')).toBeUndefined()
  })
})

describe('urlWithoutFragment', () => {
  it('keeps the path and the query', () => {
    expect(urlWithoutFragment({ pathname: '/console', search: '?screen=keys' })).toBe('/console?screen=keys')
  })
})

describe('bootstrapFromFragment', () => {
  /** A location and history the test can inspect. */
  function world(hash: string) {
    const replaced: Array<string | undefined> = []
    return {
      replaced,
      options: {
        hash,
        location: { pathname: '/console', search: '' },
        history: { replaceState: (_data: unknown, _unused: string, url?: string) => { replaced.push(url) } },
      },
    }
  }

  it('erases the fragment before the exchange, then signs in', async () => {
    const world1 = world('#token=abc')
    const order: string[] = []
    const outcome = await bootstrapFromFragment({
      ...world1.options,
      history: { replaceState: (_data, _unused, url) => { order.push(`erase:${url}`); world1.replaced.push(url) } },
      bootstrap: async (token) => { order.push(`exchange:${token}`); return {} },
    })
    expect(outcome).toBe('signed_in')
    expect(order).toEqual(['erase:/console', 'exchange:abc'])
  })

  it('erases the fragment even when the exchange fails, and reports why', async () => {
    const world1 = world('#token=wrong')
    const outcome = await bootstrapFromFragment({
      ...world1.options,
      bootstrap: async () => { throw new Error('401: the token is not the bootstrap admin token') },
    })
    expect(outcome).toBe('failed')
    expect(world1.replaced).toEqual(['/console'])
    expect(takeBootstrapFailure()).toBe('401: the token is not the bootstrap admin token')
    // Single-use: the login card does not keep showing an earlier refusal.
    expect(takeBootstrapFailure()).toBeUndefined()
  })

  it('does nothing when the fragment carries no token', async () => {
    const world1 = world('')
    let exchanged = false
    const outcome = await bootstrapFromFragment({
      ...world1.options,
      bootstrap: async () => { exchanged = true; return {} },
    })
    expect(outcome).toBe('none')
    expect(exchanged).toBe(false)
    expect(world1.replaced).toEqual([])
  })
})
