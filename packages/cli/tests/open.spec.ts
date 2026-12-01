// SPDX-License-Identifier: Apache-2.0
/**
 * The browser opener (D-C09-1).
 *
 * `admin` is `serve` plus one convenience. A headless host is normal, so the
 * helper must report "not opened" rather than throw, and the platform choice
 * must be testable without a desktop.
 */

import { describe, expect, it } from 'vitest'
import { browserCommand, consoleLoginUrl, openBrowser } from '../src/open.ts'
import type { BrowserChild, SpawnBrowser } from '../src/open.ts'

/** A fake child that reports one event. */
function child(event: 'spawn' | 'error', error?: Error): BrowserChild {
  return {
    once: (name, listener) => {
      if (name === event) queueMicrotask(() => listener(error))
      return undefined
    },
    unref: () => undefined,
  }
}

describe('browserCommand', () => {
  it('uses open on macOS', () => {
    expect(browserCommand('darwin', {})).toEqual({ command: 'open', args: [] })
  })

  it('uses xdg-open only when a display exists', () => {
    expect(browserCommand('linux', { DISPLAY: ':0' })).toEqual({ command: 'xdg-open', args: [] })
    expect(browserCommand('linux', {})).toBeUndefined()
  })

  it('has no command on an unknown platform', () => {
    expect(browserCommand('aix', {})).toBeUndefined()
  })
})

describe('consoleLoginUrl', () => {
  it('puts the token in the fragment of a loopback console', () => {
    expect(consoleLoginUrl('http://127.0.0.1:9080/console', 'sk-gw-test-admin-token'))
      .toBe('http://127.0.0.1:9080/console#token=sk-gw-test-admin-token')
    expect(consoleLoginUrl('http://localhost:9080/console', 'a b'))
      .toBe('http://localhost:9080/console#token=a%20b')
    expect(consoleLoginUrl('http://[::1]:9080/console', 't'))
      .toBe('http://[::1]:9080/console#token=t')
  })

  it('leaves a network console alone: that deployment signs in through SSO', () => {
    expect(consoleLoginUrl('https://gateway.example.com/console', 'secret'))
      .toBe('https://gateway.example.com/console')
  })

  it('leaves the URL alone when there is no token', () => {
    expect(consoleLoginUrl('http://127.0.0.1:9080/console', undefined))
      .toBe('http://127.0.0.1:9080/console')
    expect(consoleLoginUrl('http://127.0.0.1:9080/console', ''))
      .toBe('http://127.0.0.1:9080/console')
  })
})

describe('openBrowser', () => {
  it('reports a launch the platform accepted', async () => {
    let argv: readonly string[] = []
    const spawnFn: SpawnBrowser = (command, args) => {
      argv = [command, ...args]
      return child('spawn')
    }
    const result = await openBrowser('http://127.0.0.1:9080/console', {
      platform: 'darwin',
      environment: {},
      spawnFn,
    })
    expect(result).toEqual({ opened: true })
    expect(argv).toEqual(['open', 'http://127.0.0.1:9080/console'])
  })

  it('turns a missing opener into a warning, not a throw', async () => {
    const result = await openBrowser('http://127.0.0.1:9080/console', {
      platform: 'linux',
      environment: { DISPLAY: ':0' },
      spawnFn: () => child('error', new Error('spawn xdg-open ENOENT')),
    })
    expect(result.opened).toBe(false)
    expect(result.message).toContain('ENOENT')
  })

  it('is a no-op on a headless host', async () => {
    const result = await openBrowser('http://127.0.0.1:9080/console', {
      platform: 'linux',
      environment: {},
      spawnFn: () => child('spawn'),
    })
    expect(result.opened).toBe(false)
    expect(result.message).toMatch(/no desktop/)
  })
})
