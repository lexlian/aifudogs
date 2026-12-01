// SPDX-License-Identifier: Apache-2.0
/**
 * Upstream selection for the console E2E suite.
 *
 * `mock` and `replay` own a real HTTP listener, so the gateway dials a real
 * OpenAI-compatible provider and the suite can count what it actually sent.
 * `omlx` is a live local model: it is probed once, but the suite cannot close
 * it or script its replies, so the handle is deliberately inert.
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { E2EConfig } from './config.ts'
import { startFakeUpstream } from '../../helpers/upstream.ts'
import type { FakeUpstream } from '../../helpers/upstream.ts'

/** A provider the suite can count and (for local modes) script. */
export interface Upstream {
  /** The OpenAI-compatible base URL a registry provider names. */
  readonly baseUrl: string
  /** The selected mode. */
  readonly mode: 'mock' | 'replay' | 'omlx'
  /** How many chat calls reached the provider. */
  readonly requests: number
  /** The received chat calls, in order. */
  readonly calls: readonly unknown[]
  /** Replace the reply used for subsequent chat requests (local modes only). */
  setReply(reply: (call: any, response: any) => void | Promise<void>): void
  /** Stop the listener. A live oMLX server is never stopped by the suite. */
  close(): Promise<void>
}

/** The recorded fixture and its digest sidecar, shipped beside this harness. */
const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/omlx/', import.meta.url))
const FIXTURE_FILE = 'chat-stream.sse'

/**
 * Load the recorded SSE bytes, refusing a fixture whose digest moved.
 * @returns the bytes, or `undefined` when no recording is present (mock fallback).
 */
async function loadFixture(): Promise<Buffer | undefined> {
  let bytes: Buffer
  let sidecar: string
  try {
    ;[bytes, sidecar] = await Promise.all([
      readFile(join(FIXTURE_DIR, FIXTURE_FILE)),
      readFile(join(FIXTURE_DIR, `${FIXTURE_FILE}.sha256`), 'utf8'),
    ])
  } catch {
    return undefined
  }
  const expected = (sidecar.split(/\s+/, 1)[0] ?? '').toLowerCase()
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (expected !== actual) {
    throw new Error(`console E2E replay fixture digest mismatch: expected ${expected}, got ${actual}`)
  }
  return bytes
}

/** Adapt the shared fake provider to the suite's mode-tagged handle. */
function adapt(fake: FakeUpstream, mode: 'mock' | 'replay'): Upstream {
  return {
    baseUrl: fake.baseUrl,
    mode,
    get requests() {
      return fake.requests
    },
    get calls() {
      return fake.calls
    },
    setReply(reply) {
      fake.setReply((call, response) => reply(call, response))
    },
    close: () => fake.close(),
  }
}

/**
 * Start or probe the upstream named by the resolved config.
 * @param config - the resolved E2E config.
 * @returns the mode-tagged upstream handle.
 * @throws when a live oMLX server does not answer its `/models` probe, or when
 * a replay fixture's digest does not match.
 */
export async function startUpstream(config: E2EConfig): Promise<Upstream> {
  if (config.upstream.mode === 'omlx') {
    const key = process.env[config.upstream.apiKeyEnv]
    const url = `${config.upstream.url.replace(/\/+$/, '')}/models`
    let response: Response
    try {
      response = await fetch(url, {
        ...(key === undefined || key.length === 0 ? {} : { headers: { authorization: `Bearer ${key}` } }),
        signal: AbortSignal.timeout(config.timeoutMs),
      })
    } catch (error) {
      throw new Error(`cannot probe oMLX at ${url}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!response.ok) throw new Error(`oMLX probe at ${url} answered ${response.status}`)
    return {
      baseUrl: config.upstream.url,
      mode: 'omlx',
      requests: 0,
      calls: [],
      setReply() {
        throw new Error('a live oMLX upstream cannot be scripted; use mock or replay mode')
      },
      async close() {
        // The model server belongs to the operator, not to this suite.
      },
    }
  }

  if (config.upstream.mode === 'mock') {
    return adapt(await startFakeUpstream({ id: 'e2e' }), 'mock')
  }

  const fixture = await loadFixture()
  if (fixture === undefined) {
    // A recording is optional; without one replay stays deterministic rather
    // than pretending to be byte-for-byte oMLX.
    return adapt(await startFakeUpstream({ id: 'e2e' }), 'replay')
  }
  return adapt(await startFakeUpstream({
    id: 'e2e',
    reply: (_call, response) => {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      })
      response.end(fixture)
    },
  }), 'replay')
}
