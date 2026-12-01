// SPDX-License-Identifier: Apache-2.0
/**
 * One data-plane endpoint and one loopback predicate.
 *
 * `serve` binds one listener; `doctor` and `audit status` probe it. The default
 * port, the wildcard rewrite and the loopback set have one owner each, so a
 * change in `config.ts` cannot leave a probe asking a different address.
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PORT,
  dataPlaneConnectionOf,
  defaultConfigDocument,
  isLoopbackHost,
} from '../src/config.ts'
import { consoleLoginUrl } from '../src/open.ts'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src')

describe('dataPlaneConnectionOf', () => {
  it('matches the defaults serve binds', () => {
    expect(dataPlaneConnectionOf({})).toEqual({
      host: '127.0.0.1',
      port: 8080,
      url: 'http://127.0.0.1:8080',
    })
    // The built-in document and the constant cannot drift.
    expect(defaultConfigDocument().bootstrap.port).toBe(DEFAULT_PORT)
  })

  it('follows the configured port and host', () => {
    expect(dataPlaneConnectionOf({ port: 9090 })).toEqual({
      host: '127.0.0.1',
      port: 9090,
      url: 'http://127.0.0.1:9090',
    })
    expect(dataPlaneConnectionOf({ host: 'gateway.internal', port: 8443 }).url)
      .toBe('http://gateway.internal:8443')
  })

  it('probes a wildcard bind on the loopback the gateway listens on', () => {
    expect(dataPlaneConnectionOf({ host: '0.0.0.0' }).url).toBe('http://127.0.0.1:8080')
    expect(dataPlaneConnectionOf({ host: '::' }).url).toBe('http://127.0.0.1:8080')
  })
})

describe('isLoopbackHost', () => {
  it('accepts every loopback form and nothing else', () => {
    for (const host of ['127.0.0.1', '::1', '[::1]', 'localhost']) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
    for (const host of ['0.0.0.0', '[::]', 'example.com', '127.0.0.2', 'LOCALHOST']) {
      expect(isLoopbackHost(host), host).toBe(false)
    }
  })

  it('is the predicate the browser opener uses', () => {
    // A bare `::1` is not a URL authority; the bracketed form is.
    for (const host of ['127.0.0.1', '[::1]', 'localhost']) {
      expect(consoleLoginUrl(`http://${host}:9080/console`, 'tok'), host).toBe(`http://${host}:9080/console#token=tok`)
    }
    for (const host of ['0.0.0.0', 'example.com']) {
      expect(consoleLoginUrl(`http://${host}:9080/console`, 'tok'), host).toBe(`http://${host}:9080/console`)
    }
  })
})

describe('the owners', () => {
  /** The two names the copies used to spell out; only config.ts may hold them. */
  const OWNED = /(?:8080|\[::1\])/

  it('keeps the default port and the loopback set in config.ts', async () => {
    const offenders: string[] = []
    for (const file of ['serve.ts', 'doctor.ts', 'audit-verify.ts', 'control.ts', 'open.ts']) {
      const text = await readFile(join(SRC, file), 'utf8')
      if (OWNED.test(text)) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })

  it('imports the predicate instead of redeclaring it', async () => {
    for (const file of ['control.ts', 'open.ts']) {
      const text = await readFile(join(SRC, file), 'utf8')
      expect(text, file).toContain('isLoopbackHost')
      expect(text, file).not.toContain('function isLoopbackHost')
    }
  })
})
