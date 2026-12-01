// SPDX-License-Identifier: Apache-2.0
/**
 * The managed-document response envelope is a declared allowlist.
 *
 * `documentOf` used to unwrap three guessed shapes and then report "no managed
 * document" for anything else, which is a healthy-looking absence. Here the
 * three compatibility envelopes are pinned: a fourth shape, or a wrapper that
 * stops resolving, must fail with a contract diagnostic instead.
 */

import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { CliConfig } from '../src/config.ts'
import { BUNDLE_DOCUMENT_ENVELOPES, bundleDocumentOf, runConfigBundle } from '../src/config-bundle.ts'
import type { ConfigBundleCommand, RunConfigBundleOptions } from '../src/config-bundle.ts'

beforeAll(async () => { await initI18n('en') })

/** The document every fixture wraps. */
const DOCUMENT = { deploymentConfig: { host: '127.0.0.1' } }

/** Build a `config get` command that reads version 1 from the plane. */
function getCommand(): ConfigBundleCommand {
  return { kind: 'configBundle', sub: 'get', json: true, yes: false, version: 1, path: 'deploymentConfig.host' }
}

/** Runner options with an injected transport returning one body. */
function optionsFor(body: unknown, emitted: unknown[]): RunConfigBundleOptions {
  return {
    url: 'http://127.0.0.1:9080',
    org: 'default',
    config: {} as CliConfig,
    configPath: '/tmp/gateway.config.yaml',
    found: true,
    writeJson: value => { emitted.push(value) },
    fetch: (async () => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    })) as unknown as typeof fetch,
  }
}

describe('the bundle document envelope allowlist', () => {
  it('pins the three compatibility envelopes', () => {
    expect([...BUNDLE_DOCUMENT_ENVELOPES]).toEqual(['document', 'section', 'bare'])
  })

  it('resolves each allowed envelope and names it', () => {
    expect(bundleDocumentOf(DOCUMENT)).toEqual({ document: DOCUMENT, envelope: 'bare' })
    expect(bundleDocumentOf({ version: 1, document: DOCUMENT })).toEqual({ document: DOCUMENT, envelope: 'document' })
    expect(bundleDocumentOf({ sections: { deploymentConfig: { document: DOCUMENT } } })).toEqual({
      document: DOCUMENT,
      envelope: 'section',
    })
  })

  it('refuses a fourth envelope and a wrapper that stops resolving', () => {
    // A nested `document` under a key the CLI does not know is an envelope,
    // not a deployment key: reading it as a bare document would make every
    // lookup miss while looking healthy.
    expect(bundleDocumentOf({ payload: { document: DOCUMENT } })).toBeUndefined()
    expect(bundleDocumentOf({ sections: {} })).toBeUndefined()
    expect(bundleDocumentOf({ sections: { deploymentConfig: {} } })).toBeUndefined()
    // A wrapper whose `document` is not an object no longer falls through to
    // "the response is the document".
    expect(bundleDocumentOf({ document: 'not a document' })).toBeUndefined()
    expect(bundleDocumentOf(null)).toBeUndefined()
  })

  it('runs each allowed envelope through `config get` with the injected fetch', async () => {
    for (const body of [
      DOCUMENT,
      { version: 1, document: DOCUMENT },
      { sections: { deploymentConfig: { document: DOCUMENT } } },
    ]) {
      const emitted: unknown[] = []
      const code = await runConfigBundle(getCommand(), optionsFor(body, emitted))
      expect(code, JSON.stringify(body)).toBe(0)
      expect(emitted.at(-1)).toEqual({ path: 'deploymentConfig.host', value: '127.0.0.1' })
    }
  })

  it('fails the command with a contract diagnostic on a fourth envelope', async () => {
    const emitted: unknown[] = []
    const code = await runConfigBundle(getCommand(), optionsFor({ payload: { document: DOCUMENT } }, emitted))
    expect(code).toBe(1)
    const failure = emitted.at(-1) as { ok: boolean; error: { stage: string; cause: string; expected?: string } }
    expect(failure.ok).toBe(false)
    expect(failure.error.stage).toBe('config')
    expect(failure.error.cause).toContain('no managed document')
    expect(failure.error.expected).toContain('document, section, bare')
  })
})
