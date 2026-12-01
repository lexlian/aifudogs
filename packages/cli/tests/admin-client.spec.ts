// SPDX-License-Identifier: Apache-2.0
/**
 * One admin transport.
 *
 * The client decodes the control plane's refusal once — `code`, `message` and
 * `details` — and every caller keeps its own timeout and its own byte-identical
 * formatter. The source scan is the part that keeps a seventh copy from
 * appearing: a raw `fetch(` in `cli/src` has to be in this allowlist.
 */

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { CliConfig } from '../src/config.ts'
import { AdminApiError, createAdminClient } from '../src/admin-client.ts'
import { runBudgets } from '../src/budgets.ts'
import { bundleCheck, pluginPlanCheck, priceSourceCheck } from '../src/doctor.ts'
import { OrgRequestError, runOrg } from '../src/org.ts'
import { usageCursorOf } from '../src/usage-ship-cursor.ts'
import { call } from '../src/config-bundle.ts'
import type { RunConfigBundleOptions } from '../src/config-bundle.ts'
import type { BudgetsCommandShape, RunBudgetsOptions } from '../src/budgets.ts'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src')

beforeAll(async () => { await initI18n('en') })

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A Response-shaped stub; the client never reads `text`. */
function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

/** A non-JSON refusal, which must still carry the status. */
function nonJson(status: number): Response {
  return {
    ok: false,
    status,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON')
    },
    text: async () => '<html>proxy error</html>',
  } as unknown as Response
}

function client(options: { token?: string; timeoutMs?: number; fetch: typeof fetch }) {
  return createAdminClient({
    baseUrl: 'http://plane.test/admin/api/admin',
    token: options.token ?? 't',
    timeoutMs: options.timeoutMs ?? 2_000,
    fetch: options.fetch,
  })
}

describe('the shared admin client', () => {
  it('returns undefined on 204', async () => {
    const calls = await client({ fetch: async () => response(204, undefined) }).call('DELETE', '/kinds/x')
    expect(calls).toBeUndefined()
  })

  it('carries status, code, message and details from the error body', async () => {
    const error = await client({
      fetch: async () => response(409, {
        error: { code: 'version_conflict', message: 'conflict', details: { version: 2, active: 3 } },
      }),
    }).call('POST', '/bundle/versions/2/activate').catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(AdminApiError)
    expect(error).toMatchObject({
      status: 409,
      code: 'version_conflict',
      message: 'conflict',
      details: { version: 2, active: 3 },
      method: 'POST',
      path: '/bundle/versions/2/activate',
    })
  })

  it('accepts the top-level code/message fallbacks the plane also sends', async () => {
    const error = await client({
      fetch: async () => response(403, { code: 'forbidden', message: 'no' }),
    }).call('GET', '/budgets').catch((thrown: unknown) => thrown)
    expect(error).toMatchObject({ status: 403, code: 'forbidden', message: 'no', details: {} })
  })

  it('keeps the status when the error body is not JSON', async () => {
    const error = await client({
      fetch: async () => nonJson(502),
    }).call('GET', '/budgets').catch((thrown: unknown) => thrown)
    expect(error).toMatchObject({ status: 502, code: undefined, message: 'HTTP 502', details: {} })
  })

  it('sends no bearer for an empty token and a bearer for a real one', async () => {
    const seen: Array<Record<string, string>> = []
    const fetchStub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push((init?.headers ?? {}) as Record<string, string>)
      return response(200, [])
    }) as typeof fetch
    await client({ token: '', fetch: fetchStub }).call('GET', '/budgets')
    await client({ token: 'abc123', fetch: fetchStub }).call('GET', '/budgets')
    expect(seen[0]?.authorization).toBeUndefined()
    expect(seen[1]?.authorization).toBe('Bearer abc123')
  })

  it('bounds every call with the caller timeout', async () => {
    let signal: AbortSignal | undefined
    const fetchStub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return response(204, undefined)
    }) as typeof fetch
    await client({ timeoutMs: 2_000, fetch: fetchStub }).call('DELETE', '/x')
    expect(signal).toBeInstanceOf(AbortSignal)
  })
})

describe('the six transports keep their own refusal text', () => {
  /** The minimal bundle-call options; only url/token/fetch are read. */
  function bundleOptions(fetchImpl: typeof fetch): RunConfigBundleOptions {
    return {
      url: 'http://plane.test',
      org: 'default',
      token: 't',
      config: {} as CliConfig,
      configPath: '/tmp/gateway.config.yaml',
      found: true,
      fetch: fetchImpl,
    }
  }

  it('config bundle exposes the typed code and details', async () => {
    const error = await call('POST', '/bundle/versions/2/activate', bundleOptions(async () => response(409, {
      error: { code: 'version_conflict', message: 'stale', details: { version: 2, active: 3 } },
    }))).catch((thrown: unknown) => thrown)
    expect(error).toMatchObject({
      status: 409,
      code: 'version_conflict',
      message: 'stale',
      details: { version: 2, active: 3 },
    })
  })

  it('budgets names the method, path and decoded message', async () => {
    const options: RunBudgetsOptions = {
      url: 'http://plane.test',
      org: 'default',
      token: 't',
      fetch: async () => response(401, { error: { code: 'unauthenticated', message: 'denied' } }),
      write: () => {},
      writeJson: () => {},
    }
    const command: BudgetsCommandShape = { sub: 'show', json: false, dryRun: false }
    await expect(runBudgets(command, options)).rejects.toThrow('GET /budgets: denied')
  })

  it('budgets keeps HTTP <status> when the body has no message', async () => {
    const options: RunBudgetsOptions = {
      url: 'http://plane.test',
      org: 'default',
      token: 't',
      fetch: async () => response(500, { error: { code: 'internal' } }),
      write: () => {},
      writeJson: () => {},
    }
    await expect(runBudgets({ sub: 'show', json: false, dryRun: false }, options))
      .rejects.toThrow('GET /budgets: HTTP 500')
  })

  it('org keeps the status, message and path on its own error type', async () => {
    const error = await runOrg(
      { sub: 'units', action: 'list', json: false },
      {
        url: 'http://plane.test/admin/api/admin/org',
        token: 't',
        fetch: async () => response(403, { error: { code: 'forbidden', message: 'no' } }),
        write: () => {},
        writeJson: () => {},
      },
    ).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(OrgRequestError)
    expect(error).toMatchObject({
      status: 403,
      message: 'no',
      path: '/admin/api/admin/org/units',
    })
  })

  it('doctor reports the status, not the body, for a refused probe', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(401, { error: { code: 'unauthenticated', message: 'no' } })))
    const plugin = await pluginPlanCheck({ host: '127.0.0.1', port: 8080 })
    const price = await priceSourceCheck({ host: '127.0.0.1', port: 8080 })
    const bundle = await bundleCheck({})
    expect(plugin).toMatchObject({ status: 'warn' })
    expect(plugin.detail).toContain('HTTP 401')
    expect(price.detail).toContain('HTTP 401')
    expect(bundle).toMatchObject({ status: 'fail' })
    expect(bundle.detail).toContain('HTTP 401')
  })

  it('doctor keeps a malformed bundle history as an unreadable fail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => nonJson(500)))
    const bundle = await bundleCheck({})
    expect(bundle).toMatchObject({ status: 'fail' })
    expect(bundle.detail).toContain('HTTP 500')
  })

  it('usage cursor names the route and status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(503, { error: { message: 'down' } })))
    await expect(usageCursorOf({ url: 'http://plane.test', token: 't' }))
      .rejects.toThrow('the control plane answered 503 for /admin/usage/cursor')
  })
})

describe('admin transport boundary', () => {
  /** Every `.ts` under `cli/src`, as paths relative to `src`. */
  async function sourceFiles(directory = SRC): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true })
    const files: string[] = []
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) files.push(...await sourceFiles(path))
      else if (entry.name.endsWith('.ts')) files.push(relative(SRC, path))
    }
    return files
  }

  /**
   * The files allowed to call `fetch(` directly.
   *
   * `admin-client.ts` is the transport; `serve.ts` is provider passthrough and
   * the data plane's own egress (budget snapshot, usage ship, runtime report);
   * `doctor.ts` probes the configured upstream provider, not an admin route.
   */
  const RAW_FETCH_ALLOWED: ReadonlySet<string> = new Set([
    'admin-client.ts',
    'serve.ts',
    'doctor.ts',
  ])

  it('keeps raw fetch inside the client and the allowlisted egress', async () => {
    const offenders: string[] = []
    for (const file of await sourceFiles()) {
      const text = await readFile(join(SRC, file), 'utf8')
      if (/\bfetch\(/.test(text) && !RAW_FETCH_ALLOWED.has(file)) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })

  it('builds every admin transport on the one client', async () => {
    const transports = [
      'config-bundle.ts',
      'budgets.ts',
      'org.ts',
      'doctor.ts',
      'audit-verify.ts',
      'usage-ship-cursor.ts',
    ]
    for (const file of transports) {
      const text = await readFile(join(SRC, file), 'utf8')
      expect(text, file).toContain('createAdminClient')
    }
  })
})
