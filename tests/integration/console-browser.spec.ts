// SPDX-License-Identifier: Apache-2.0
/**
 * The console in a real headless browser.
 *
 * The rest of the console suite stops at the HTTP boundary: the cookie, the
 * CSRF check, the capability gate. This one renders the built SPA in headless
 * Chrome over the DevTools protocol and drives what a reader would do: sign in
 * with the loopback bootstrap token, visit every screen, tab to the skip link,
 * and run the audit verifier.
 *
 * It runs only when `AIFUDOGS_CONSOLE_E2E=1` and both a Chrome binary and
 * `console-app/dist` are present — the same opt-in shape as the L7, IdP and
 * load suites. The build is a prerequisite (`pnpm run build:console`), not
 * something a test should fake; the suite is nightly-only so a push/PR run
 * stays fast even on a machine where Chrome is installed.
 * Playwright would add a browser download and a large dependency; CDP is
 * already the interface this harness uses.
 */

import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import { SCREENS } from '../../packages/console-app/src/lib/manifest.ts'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  defineControlPlaneServer,
} from '@aifudogs/gateway-control'

const CHROME_CANDIDATES = [
  process.env.AIFUDOGS_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((value): value is string => value !== undefined)

const chrome = CHROME_CANDIDATES.find(candidate => existsSync(candidate))
const dist = resolve(fileURLToPath(new URL('../../packages/console-app/dist', import.meta.url)))
const enabled = process.env.AIFUDOGS_CONSOLE_E2E === '1' && chrome !== undefined && existsSync(join(dist, 'index.html'))

const signer = createHmacSigner('console-browser-test')
const ADMIN_TOKEN = 'browser-secret'

/** The policy: the bootstrap admin holds every action. */
function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/** A free TCP port. */
function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolvePort(port))
    })
  })
}

/** Poll until the read settles, or fail with the last observation. */
async function until<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await read()
    if (last !== undefined) return last
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  throw new Error(`timed out waiting for ${label} (last: ${String(last)})`)
}

interface CdpMessage {
  readonly id?: number
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
}

/** One node of the computed accessibility tree, flattened to what the tests assert. */
interface AxNode {
  readonly role?: string
  readonly name?: string
  readonly level?: number
  readonly live?: string
  readonly focused?: boolean
}

/** One CDP connection to the page target. */
interface Browser {
  evaluate<T>(expression: string): Promise<T>
  navigate(url: string): Promise<void>
  /** Navigate and wait for an arbitrary page condition, for a state `navigate` does not know. */
  navigateUntil(url: string, expression: string): Promise<void>
  /** Send one raw CDP command (network interception, etc.). */
  command(method: string, params?: Record<string, unknown>): Promise<unknown>
  /** Block (or, with an empty list, unblock) URLs matching these patterns. */
  blockUrls(urls: readonly string[]): Promise<void>
  pressTab(): Promise<void>
  pressEscape(): Promise<void>
  axTree(): Promise<readonly AxNode[]>
  exceptions(): readonly string[]
  close(): void
}

/** Connect to the first page target over CDP. */
async function connect(debugPort: number): Promise<Browser> {
  const target = await until(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
      const targets = await response.json() as Array<{ type: string; webSocketDebuggerUrl: string }>
      return targets.find(entry => entry.type === 'page')
    } catch {
      return undefined
    }
  }, 'the browser target')

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolveOpen, reject) => {
    socket.onopen = () => resolveOpen()
    socket.onerror = () => reject(new Error('the CDP socket refused the connection'))
  })

  let next = 0
  const pending = new Map<number, (message: CdpMessage) => void>()
  const failures: string[] = []
  socket.onmessage = (messageEvent) => {
    const message = JSON.parse(String((messageEvent as MessageEvent).data)) as CdpMessage
    if (message.id !== undefined) {
      pending.get(message.id)?.(message)
      pending.delete(message.id)
      return
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params as { exceptionDetails?: { text?: string } } | undefined
      failures.push(details?.exceptionDetails?.text ?? 'an uncaught exception')
    }
  }

  const send = (method: string, params: Record<string, unknown> = {}): Promise<CdpMessage> =>
    new Promise((resolveSend) => {
      const id = ++next
      pending.set(id, resolveSend)
      socket.send(JSON.stringify({ id, method, params }))
    })

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Accessibility.enable')

  const evaluate = async <T>(expression: string): Promise<T> => {
    const message = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    const result = message.result as {
      result?: { value?: T }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    } | undefined
    if (result?.exceptionDetails !== undefined) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text
      throw new Error(detail ?? 'the page expression threw')
    }
    return result?.result?.value as T
  }

  return {
    evaluate,
    async navigate(url: string): Promise<void> {
      await send('Page.navigate', { url })
      await until(async () => await evaluate<string>('document.readyState') === 'complete' || undefined, 'readyState')
      // The app renders after the session query settles: wait for either the
      // shell or the sign-in card, then let React finish the screen swap.
      await until(async () => await evaluate<boolean>(
        'Boolean(document.querySelector("h1") || document.querySelector(".login__card"))',
      ) || undefined, 'a rendered screen')
      await new Promise(resolveWait => setTimeout(resolveWait, 250))
    },
    async navigateUntil(url: string, expression: string): Promise<void> {
      await send('Page.navigate', { url })
      await until(async () => await evaluate<string>('document.readyState') === 'complete' || undefined, 'readyState')
      await until(async () => await evaluate<boolean>(expression) || undefined, expression)
    },
    command: (method: string, params: Record<string, unknown> = {}) => send(method, params),
    async blockUrls(urls: readonly string[]): Promise<void> {
      await send('Network.setBlockedURLs', { urls })
    },
    async pressTab(): Promise<void> {
      for (const type of ['rawKeyDown', 'char', 'keyUp']) {
        await send('Input.dispatchKeyEvent', {
          type,
          key: 'Tab',
          code: 'Tab',
          windowsVirtualKeyCode: 9,
          nativeVirtualKeyCode: 9,
          ...(type === 'char' ? { text: '\t' } : {}),
        })
      }
    },
    async pressEscape(): Promise<void> {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', {
          type,
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
        })
      }
    },
    async axTree(): Promise<readonly AxNode[]> {
      const message = await send('Accessibility.getFullAXTree')
      const tree = message.result as {
        nodes?: ReadonlyArray<{
          ignored?: boolean
          role?: { value?: string }
          name?: { value?: string }
          properties?: ReadonlyArray<{ name: string; value?: { value?: unknown } }>
        }>
      } | undefined
      const result: AxNode[] = []
      for (const node of tree?.nodes ?? []) {
        if (node.ignored === true) continue
        const property = (name: string): unknown => node.properties?.find(entry => entry.name === name)?.value?.value
        const level = property('level')
        const live = property('live')
        const focused = property('focused')
        result.push({
          ...(node.role?.value !== undefined ? { role: node.role.value } : {}),
          ...(node.name?.value !== undefined && node.name.value.length > 0 ? { name: node.name.value } : {}),
          ...(typeof level === 'number' ? { level } : {}),
          ...(typeof live === 'string' ? { live } : {}),
          ...(focused === true ? { focused: true } : {}),
        })
      }
      return result
    },
    exceptions: () => failures,
    close: () => socket.close(),
  }
}

let running: { readonly base: string; dispose: () => Promise<void> } | undefined
let browserProcess: ChildProcess | undefined
let directory = ''
let browser: Browser | undefined

/** The store and session outlive a listener restart, so a dropped stream can be resumed on the same cookie. */
let database: SqliteDatabase | undefined
let store: ControlPlaneStore | undefined
let sessions: MemorySessionStore | undefined
let api: ControlPlaneApi | undefined
/** The seeded catalog, restored after the disabled-config case mutates it. */
let seededCatalog: {
  readonly plugins?: readonly { readonly phases: readonly { readonly phase: string }[] }[]
  readonly [key: string]: unknown
} | undefined
let serverPort = 0
/** Admin API requests served; the reconnect test asserts this grows. */
let apiCalls = 0
/** Live SSE subscribers the server currently holds. */
let subscribers = 0
/** The listener, when one is bound. */
let listener: { dispose: () => Promise<void> } | undefined

/** Bind the control plane to a port (the same port on a restore). */
async function startListener(port: number): Promise<{ base: string; dispose: () => Promise<void> }> {
  if (api === undefined || sessions === undefined) throw new Error('the harness is not built')
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port })
  await webFiber
  const bound = (ctx as unknown as { webServer: { port?: number } }).webServer.port
  if (bound === undefined) throw new Error('the control plane did not bind a port')
  const serverFiber = ctx.plugin(defineControlPlaneServer({
    api,
    sessions,
    console: { directory: dist },
    events: {
      // The browser has no Authorization header: the session cookie
      // authenticates the stream (D23).
      authorize: async headers => String(headers.cookie ?? '').includes('aifudogs_admin='),
      subscribe: () => {
        subscribers += 1
        return () => { subscribers -= 1 }
      },
    },
    bootstrap: async (token: string) => token === ADMIN_TOKEN
      ? {
        kind: 'claims' as const,
        claims: { principalId: 'admin', principalType: 'user' as const, orgId: 'acme', roles: ['admin'] },
      }
      : undefined,
    secureCookies: false,
  }))
  await serverFiber
  listener = {
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  return {
    base: `http://127.0.0.1:${bound}`,
    dispose: async () => {
      await listener?.dispose()
      listener = undefined
      await database?.close()
    },
  }
}

/** Stop the listener without losing the store or the sessions. */
async function dropListener(): Promise<void> {
  await listener?.dispose()
  listener = undefined
}

/** Bind the same port again. */
async function restoreListener(): Promise<void> {
  await startListener(serverPort)
}

beforeAll(async () => {
  if (!enabled) return
  directory = await mkdtemp(join(tmpdir(), 'aifudogs-browser-'))

  database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  store = new ControlPlaneStore(database)
  // The Overview's telemetry panels read the data plane's snapshot. Seed one
  // so the browser test proves the panels render reported numbers, not only
  // their named empty states.
  seededCatalog = {
    generatedAt: new Date().toISOString(),
    models: [{
      id: 'mock-chat',
      capabilities: ['chat'],
      tiers: ['standard'],
      targets: [{ provider: 'mock', weight: 1 }],
    }],
    rateCard: null,
    plugins: [
      { name: 'auth', priority: 0, phases: [{ phase: 'auth', policy: 'fail-closed' }], streamInspector: false },
      { name: 'policy.bundle', priority: 0, phases: [{ phase: 'authorize', policy: 'fail-closed' }], streamInspector: false },
      { name: 'budget.limits', priority: 0, phases: [{ phase: 'budget', policy: 'fail-closed' }], streamInspector: false },
      // An active compressor: the compress gate paints a token-saving KPI,
      // which this suite asserts stays in slot 5 ahead of cacheLookup in 6.
      { name: 'compression.extractive', priority: 0, phases: [{ phase: 'compress', policy: 'fail-closed' }], streamInspector: false },
      { name: 'route.registry', priority: 0, phases: [{ phase: 'route', policy: 'fail-closed' }], streamInspector: false },
    ],
    guardrails: {
      decided: 3,
      blocked: 1,
      revised: 1,
      degraded: 0,
      byTier: { egressGuard: 3 },
      byRule: { 'secret-aws': 3 },
      terminated: 1,
    },
    // The compressor is active in this deployment: the console derives the
    // gate's tri-state producer from the inventory plus this status block.
    compression: { enabled: true, stage: 'extractive' },
    // The pack the data plane compiled. The Content safety screen renders the
    // categories the pack declares — including one the built-in rules do not
    // ship — instead of a hardcoded `pii`/`secret` pair.
    guardrailRules: [
      { id: 'pii.email', category: 'pii', description: 'An email address in the response', source: 'builtin' },
      { id: 'secret.aws-access-key', category: 'secret', description: 'An AWS access-key id', source: 'builtin' },
      { id: 'credentials.employee-number', category: 'credentials', description: 'An employee number from the deployment rule file', source: 'file' },
    ],
    telemetry: {
      reportedAt: new Date().toISOString(),
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      windowSeconds: 300,
      phases: {
        // 20 reached the budget gate and 2 were refused: a 90 % pass rate with
        // no faults, so the verdict is green (D-C10-8).
        budget: { entered: 20, refused: 2, faults: 0, window: { entered: 20, refused: 2, faults: 0 } },
        auth: { entered: 22, refused: 0, faults: 0, window: { entered: 22, refused: 0, faults: 0 } },
        authorize: { entered: 21, refused: 0, faults: 0, window: { entered: 21, refused: 0, faults: 0 } },
        route: { entered: 20, refused: 0, faults: 0, window: { entered: 20, refused: 0, faults: 0 } },
      },
      providers: { mock: 1 },
      latency: { p50Ms: 250, samples: 12 },
      plugins: { failures: 1 },
      fleet: { instances: 1, inFlight: 2 },
      cache: { hits: 40, misses: 60, hitRatio: 0.4 },
      // 30 requests, 30 % fewer tokens: the compress gate paints "30%" with a
      // "30 requests" meta line at index 5.
      compression: {
        requests: 30,
        applied: 27,
        skipped: 2,
        degraded: 1,
        tokensBefore: 10_000,
        tokensAfter: 7_000,
        savedRatio: 0.3,
      },
      // Per-bucket series for the two headline trend lines. Five minute points
      // for the Overview's default 5m window.
      trend: {
        '1m': [
          { at: '2026-11-20T09:59:00.000Z', admitted: 10, refused: 1 },
          { at: '2026-11-20T10:00:00.000Z', admitted: 12, refused: 0 },
        ],
        '5m': [
          { at: '2026-11-20T09:56:00.000Z', admitted: 8, refused: 1 },
          { at: '2026-11-20T09:57:00.000Z', admitted: 11, refused: 0 },
          { at: '2026-11-20T09:58:00.000Z', admitted: 9, refused: 2 },
          { at: '2026-11-20T09:59:00.000Z', admitted: 10, refused: 1 },
          { at: '2026-11-20T10:00:00.000Z', admitted: 12, refused: 0 },
        ],
      },
    },
  }
  await store.saveCatalog({ orgId: 'acme' }, seededCatalog)
  // Seed one compressed usage row dated this month for the ledger-backed
  // screens (Spend, usage). The Cache compression panel now reads live telemetry
  // instead, so this row does not drive that panel.
  const seededAt = new Date().toISOString()
  await store.upsertUsage({ orgId: 'acme' }, [{
    requestId: 'browser-compressed',
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: seededAt,
    completedAt: seededAt,
    durationMs: 10,
    costMicros: 4_200_000,
    skuId: 'mock:mock-chat:-:-:text',
    compression: {
      applied: true,
      stage: 'extractive',
      tokensBefore: 100,
      tokensAfter: 60,
      estimatedSavedMicros: 350_000,
    },
  }])
  // D-C2: the advisor prices against the registry bundle the control plane
  // publishes. Seed one so the Cache screen's economics half has a real card;
  // the lint half needs no registry.
  const registryModels = [{
    id: 'mock-chat',
    capabilities: ['chat'],
    pricing: { inputPer1k: 0.01, outputPer1k: 0.03, cacheReadPer1k: 0.001, cacheWritePer1k: 0.0125 },
  }]
  const registry = {
    signer,
    current: () => ({
      format: 1,
      alg: 'Ed25519',
      generation: 1,
      providers: [],
      models: registryModels,
      signature: 'test',
    }),
    publish: async () => { throw new Error('publishing is not part of this suite') },
  }
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  sessions = new MemorySessionStore()
  api = new ControlPlaneApi({
    store,
    audit,
    policy,
    sessions,
    registry,
    // The real composition root forwards the resolved deployment config here
    // (control.ts:667). The SPA takes the gate-line numbers only from
    // settings, so the harness must supply the same `console.gates` tuple it
    // used to get from the SPA's deleted fallback.
    settings: () => ({
      console: {
        gates: {
          windowSeconds: 300,
          basis: 'fault',
          thresholds: { healthyMax: 0.1, watchMax: 1 },
          minSamples: 2,
        },
      },
      // The CLI resolves the USD symbol before forwarding settings; without it
      // money() falls back to the currency code, which no deployment renders.
      locale: { currency: 'USD', currencySymbol: '$' },
    }),
    capabilities: () => ['*'],
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions!.resolve(token)
    },
  })
  // Count admin requests through the same object the server holds: the
  // reconnect test's refetch is observable here, not inferred from a delay.
  const handle = api.handle.bind(api)
  api.handle = async (request) => {
    apiCalls += 1
    return handle(request)
  }

  serverPort = await freePort()
  running = await startListener(serverPort)

  const debugPort = await freePort()
  browserProcess = spawn(chrome!, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${join(directory, 'chrome')}`,
    'about:blank',
  ], { stdio: 'ignore' })

  browser = await connect(debugPort)
}, 90_000)

afterAll(async () => {
  browser?.close()
  if (browserProcess !== undefined) {
    browserProcess.kill('SIGTERM')
    await new Promise(resolveExit => {
      if (browserProcess!.exitCode !== null) return resolveExit(undefined)
      browserProcess!.once('exit', () => resolveExit(undefined))
      setTimeout(() => { browserProcess!.kill('SIGKILL'); resolveExit(undefined) }, 5_000)
    })
  }
  await running?.dispose()
  if (directory.length > 0) await rm(directory, { recursive: true, force: true, maxRetries: 3 })
})

/** Sign in through the loopback bootstrap form, as a person would. */
async function signIn(): Promise<void> {
  await browser!.navigate(`${running!.base}/console/overview`)
  const card = await browser!.evaluate<boolean>('Boolean(document.querySelector(".login__card"))')
  if (!card) return // an earlier test already signed in; the cookie persists
  // The sign-in form is principal + credential: a stored per-principal
  // credential, a one-time token, or the loopback bootstrap admin token in the
  // credential field with the principal left blank.
  await browser!.evaluate(`(() => {
    const input = document.querySelector('#login-credential')
    if (!(input instanceof HTMLInputElement)) throw new Error('the credential field is missing')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(ADMIN_TOKEN)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await browser!.evaluate(`(() => {
    const button = document.querySelector('form.login__form button[type="submit"]')
    if (!(button instanceof HTMLElement)) throw new Error('the sign-in button is missing')
    button.click()
    return true
  })()`)
  // The login card keeps an `h1`, so wait for the shell itself: the skip link
  // and the app frame only mount once the session oracle has answered.
  await until(async () => await browser!.evaluate<boolean>(
    'document.querySelector(".skiplink") !== null',
  ) || undefined, 'the signed-in shell')
}

describe.skipIf(!enabled)('the console in headless Chrome', () => {
  // SCREENS owns screen identity: the sweep visits every shipped screen,
  // so a new manifest row is exercised without editing this list again. The
  // screen's level-1 heading is its name, so the sweep waits for that.
  const screens = SCREENS.map(screen => [screen.id, screen.title] as const)

  it('renders the error state when a screen chunk fails to load, then recovers', async () => {
    await signIn()
    // The Pricing chunk has not been requested yet: sign-in renders Overview.
    const pricingChunk = readdirSync(join(dist, 'assets')).find(name => /^Pricing-.*\.js$/.test(name))
    expect(pricingChunk, 'a Pricing chunk in the build').toBeDefined()

    await browser!.blockUrls([`*${pricingChunk}`])
    try {
      await browser!.navigateUntil(
        `${running!.base}/console/pricing`,
        'Boolean(document.querySelector(".state--error"))',
      )
      const body = await browser!.evaluate<string>('document.body.textContent ?? ""')
      expect(body).toContain('This screen could not be loaded')
      expect(body).toContain('/console/pricing')
      expect(body).toContain('screen_chunk_failed')
    } finally {
      await browser!.blockUrls([])
    }

    // The recovery action is a full reload: it fetches the current build and
    // the session cookie survives, so the real screen renders.
    await browser!.navigate(`${running!.base}/console/pricing`)
    await until(async () => {
      const title = await browser!.evaluate<string>('document.querySelector("h1")?.textContent ?? ""')
      return title === 'Pricing' ? title : undefined
    }, 'Pricing after recovery')
  }, 60_000)


  it('signs in and renders every screen without an uncaught exception', async () => {
    await signIn()
    for (const [route, title] of screens) {
      await browser!.navigate(`${running!.base}/console/${route}`)
      // The heading is read in a poll: a reload swaps execution contexts, so a
      // single read can land in the old one and see an empty document.
      const heading = await until(async () => {
        const text = await browser!.evaluate<string>('document.querySelector("h1")?.textContent ?? ""')
        return text === title ? text : undefined
      }, `${route} to render "${title}"`)
      expect(heading, route).toBe(title)
    }
    expect(browser!.exceptions()).toEqual([])
  }, 180_000)



  it('renders the detector pack\'s families, including one the built-in rules do not ship', async () => {
    await signIn()
    await browser!.navigate(`${running!.base}/console/content-safety`)
    await until(async () => await browser!.evaluate<string>(
      'document.querySelector("h1")?.textContent ?? ""',
    ) === 'Content safety' || undefined, 'Content safety to render')
    // The editor seeds its rows from the pack, not from a hardcoded pair: a
    // category the deployment's rule file declares (`credentials`) gets a row.
    // The Detectors pane shows one category at a time, so select that tab
    // before reading its rules; the `data-detector-category` attribute names
    // the family currently on screen.
    await until(async () => await browser!.evaluate<boolean>(`(() => {
      const tab = [...document.querySelectorAll('[role="tab"]')]
        .find(element => element.textContent?.includes('credentials'))
      if (!(tab instanceof HTMLElement)) return false
      tab.click()
      return true
    })()`) || undefined, 'the credentials detector tab')
    const view = await until(async () => {
      const found = await browser!.evaluate<{ row: string | null; warn: boolean; detectors: string | null }>(`(() => {
        const row = document.querySelector('tr[data-category="credentials"]')
        const detectors = document.querySelector('[data-detector-category="credentials"]')
        return {
          row: row === null ? null : row.textContent,
          warn: row === null ? false : row.textContent.includes('no detector produces this'),
          detectors: detectors === null ? null : detectors.textContent,
        }
      })()`)
      return found.row !== null && found.detectors !== null ? found : undefined
    }, 'the credentials detector family')
    expect(view.row).toContain('credentials')
    // The pack produces this category, so the row is not a stale policy key.
    expect(view.warn).toBe(false)
    expect(view.detectors).toContain('credentials.employee-number')
    expect(view.detectors).toContain('file')
  }, 60_000)

  it('makes the skip link the first tab stop', async () => {
    await browser!.navigate(`${running!.base}/console/overview`)
    await browser!.evaluate('document.activeElement instanceof HTMLElement && document.activeElement.blur()')
    await browser!.pressTab()
    const focused = await browser!.evaluate<string>('document.activeElement?.className ?? ""')
    expect(focused).toBe('skiplink')
  }, 60_000)


  it('renders the three families from the build, with no external request', async () => {
    await browser!.navigate(`${running!.base}/console/overview`)
    // `load()` resolves with the faces that actually loaded: a 404 or a broken
    // @font-face leaves the array empty, so this is not a presence check on the
    // stylesheet's text.
    const loaded = await browser!.evaluate<string[]>(`(async () => {
      const families = ['15.5px "Instrument Sans"', '19px "Archivo"', '13px "IBM Plex Mono"']
      const faces = (await Promise.all(families.map(font => document.fonts.load(font)))).flat()
      return [...new Set(faces.map(face => face.family.replace(/^["']|["']$/g, '')))]
    })()`)
    expect(new Set(loaded)).toEqual(new Set(['Instrument Sans', 'Archivo', 'IBM Plex Mono']))

    // The CSP is `font-src 'self'`; a request that leaves the origin would be
    // blocked in the browser but must never be attempted at all.
    const external = await browser!.evaluate<string[]>(
      `performance.getEntriesByType('resource').map(entry => entry.name).filter(name => !name.startsWith(location.origin))`,
    )
    expect(external).toEqual([])
    expect(browser!.exceptions()).toEqual([])
  }, 60_000)

  it('flips to Snapshot with an age when the stream drops, then reconnects and refetches', async () => {
    await browser!.navigate(`${running!.base}/console/overview`)
    await until(async () => {
      const text = await browser!.evaluate<string>('document.querySelector(".pulse")?.textContent ?? ""')
      return text.startsWith('Live') ? text : undefined
    }, 'the live pill', 30_000)
    const before = apiCalls

    await dropListener()
    const stale = await until(async () => {
      const text = await browser!.evaluate<string>('document.querySelector(".pulse")?.textContent ?? ""')
      return text.startsWith('Snapshot') ? text : undefined
    }, 'the Snapshot pill after the stream dropped', 20_000)
    // D59: a stale console names its state rather than pretending to be live.
    expect(stale).toBe('Snapshot')

    await restoreListener()
    const live = await until(async () => {
      const text = await browser!.evaluate<string>('document.querySelector(".pulse")?.textContent ?? ""')
      return text.startsWith('Live') ? text : undefined
    }, 'the Live pill after the listener returned', 30_000)
    expect(live).toContain('Live')

    // A reconnect refetches: the stream is a notification channel, and there is
    // no replay log, so the panels must re-read the routes that own the truth.
    await until(async () => apiCalls > before ? true : undefined, 'a refetch after reconnect', 20_000)
    expect(browser!.exceptions()).toEqual([])
  }, 120_000)

  it('aborts the stream on pagehide and reloads on a bfcache restore', async () => {
    await browser!.navigate(`${running!.base}/console/overview`)
    await until(async () => subscribers > 0 ? true : undefined, 'the stream subscriber')

    // `pagehide` is what a navigation or a tab close fires. Dispatching it is
    // the same listener a real unload runs, and the server's subscriber count
    // proves the socket really closed rather than the client merely forgetting.
    await browser!.evaluate(`window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))`)
    await until(async () => subscribers === 0 ? true : undefined, 'the server to see the pagehide abort', 20_000)

    // A bfcache restore resumes a frozen page whose stream was aborted; the
    // handler reloads instead of painting stale state as live.
    await browser!.evaluate('window.__afdBfcacheProbe = 1')
    await browser!.evaluate(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`)
    await until(async () => {
      try {
        return await browser!.evaluate<number | undefined>('window.__afdBfcacheProbe') === undefined ? true : undefined
      } catch {
        return true
      }
    }, 'the bfcache reload', 30_000)
    await until(async () => {
      const text = await browser!.evaluate<string>('document.querySelector("h1")?.textContent ?? ""')
      return text === 'Overview' ? text : undefined
    }, 'the shell after the reload', 30_000)
    await until(async () => {
      const text = await browser!.evaluate<string>('document.querySelector(".pulse")?.textContent ?? ""')
      return text.startsWith('Live') ? text : undefined
    }, 'the stream after the reload', 30_000)
  }, 120_000)


  it('creates a user with a role and shows the one-time sign-in token', async () => {
    await signIn()
    await browser!.navigate(`${running!.base}/console/user-management`)
    await until(async () => await browser!.evaluate<string>('document.querySelector("h1")?.textContent ?? ""') === 'User management' || undefined, 'the User management screen')

    await browser!.evaluate<boolean>(`(() => {
      const button = [...document.querySelectorAll('button')].find(node => node.textContent?.trim() === 'Create user')
      button?.click()
      return button !== undefined
    })()`)
    await until(async () => await browser!.evaluate<boolean>('Boolean(document.querySelector("#newUserLogin"))') || undefined, 'the Create user dialog')
    await browser!.evaluate<string>(`(() => {
      const set = (selector, value) => {
        const element = document.querySelector(selector)
        const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')
        descriptor.set.call(element, value)
        element.dispatchEvent(new Event('input', { bubbles: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
      }
      set('#newUserLogin', 'u.e2e.user')
      set('#newUserDisplay', 'E2E User')
      const role = document.querySelector('#newUserRole')
      role.value = 'viewer'
      role.dispatchEvent(new Event('change', { bubbles: true }))
      const dialog = document.querySelector('dialog[open]')
      const submit = [...dialog.querySelectorAll('button')].find(node => node.textContent?.trim() === 'Create user')
      submit?.click()
      return 'submitted'
    })()`)
    const token = await until(async () => {
      const value = await browser!.evaluate<string>('document.querySelector("#createdUserToken")?.value ?? ""')
      return value.startsWith('sess_') ? value : undefined
    }, 'the one-time sign-in token', 30_000)
    expect(token).toMatch(/^sess_/)
    expect(await browser!.evaluate<string>('document.body.innerText')).toContain('u.e2e.user')
  }, 90_000)

  it('traps focus in the key dialog and returns it on Escape', async () => {
    await browser!.navigate(`${running!.base}/console/keys`)
    await until(async () => await browser!.evaluate<boolean>(`(() => {
      const button = [...document.querySelectorAll('button')].find(entry => entry.textContent?.trim() === 'Issue key')
      if (button === undefined) return false
      button.focus()
      button.click()
      return true
    })()`) || undefined, 'the issue-key trigger')

    const inside = await until(async () => {
      const state = await browser!.evaluate<{ open: boolean; inside: boolean }>(`(() => {
        const dialog = document.querySelector('dialog[open]')
        if (dialog === null) return { open: false, inside: false }
        return { open: true, inside: dialog.contains(document.activeElement) }
      })()`)
      return state.open && state.inside ? state : undefined
    }, 'the dialog to open with focus inside')
    expect(inside.open).toBe(true)

    const dialog = (await browser!.axTree()).find(node => node.role === 'dialog')
    expect(dialog?.name).toBe('Issue a key')

    await browser!.pressEscape()
    await until(async () => await browser!.evaluate<boolean>(
      'document.querySelector("dialog[open]") === null',
    ) || undefined, 'the dialog to close on Escape')
    const focused = await browser!.evaluate<string>('document.activeElement?.textContent?.trim() ?? ""')
    expect(focused).toBe('Issue key')
  }, 60_000)


  it('lints a prefix and prices a prefix on the Cache screen', async () => {
    await browser!.navigate(`${running!.base}/console/cache`)
    await until(async () => await browser!.evaluate<string>('document.querySelector("h1")?.textContent ?? ""') === 'Cache' || undefined, 'the Cache screen')

    // React controlled inputs: set through the native setter so the change is
    // seen by the component, then let the form submit itself.
    await browser!.evaluate<string>(`(() => {
      const set = (selector, value) => {
        const element = document.querySelector(selector)
        const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')
        descriptor.set.call(element, value)
        element.dispatchEvent(new Event('input', { bubbles: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
      }
      set('#cache-lint-text', ['You are helpful.', 'Generated at 2026-11-10T12:34:56Z.'].join(String.fromCharCode(10)))
      document.querySelector('#cache-lint-text').form.requestSubmit()
      return 'submitted'
    })()`)

    const findings = await until(async () => await browser!.evaluate<string>(
      'document.querySelector("[data-testid=cache-lint-findings]")?.innerText ?? ""',
    ) || undefined, 'the lint findings')
    expect(findings).toContain('timestamp')
    expect(findings).toContain('2026-11-10T12:34:56Z')
    expect(findings).toContain('2:14')

    await browser!.evaluate<string>(`(() => {
      const set = (selector, value) => {
        const element = document.querySelector(selector)
        const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')
        descriptor.set.call(element, value)
        element.dispatchEvent(new Event('input', { bubbles: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
      }
      set('#cache-model', 'mock-chat')
      document.querySelector('#cache-model').form.requestSubmit()
      return 'submitted'
    })()`)

    const advice = await until(async () => await browser!.evaluate<string>(
      'document.querySelector("[data-testid=cache-advice]")?.innerText ?? ""',
    ) || undefined, 'the advisor result')
    // 1.25× write / 0.1× read at 100k tokens over 5 calls: break-even is 1 read.
    expect(advice).toContain('Break-even')
    expect(advice).toContain('1 read')
    expect(advice).toContain('pays')

    // The cache stat card is the first section and uses Overview's five live
    // windows. This harness seeds telemetry in the catalog, not the live
    // publish route, so the card names the unconfigured read rather than
    // drawing zeros.
    const stats = await until(async () => {
      const text = await browser!.evaluate<string>(
        'document.querySelector("[data-testid=cache-stats]")?.innerText ?? ""',
      )
      return text.includes('live telemetry') || text.includes('L0 lookups') ? text : undefined
    }, 'the cache stat card')
    if (stats.includes('could not be read')) {
      expect(stats).toContain('has not published live telemetry')
    } else {
      expect(stats).toContain('window not reported')
      expect(stats).toContain('L0 lookups')
    }
    expect(stats).not.toContain('Compression')
    const periods = await browser!.evaluate<string>(
      'document.querySelector("[aria-label=\\"Cache time window\\"]")?.innerText ?? ""',
    )
    expect(periods).toContain('1 min')
    expect(periods).toContain('1 week')
    expect(browser!.exceptions()).toEqual([])
  }, 60_000)



  it('names a disabled-by-config compressor from the catalog status', async () => {
    await signIn()
    await store!.saveCatalog({ orgId: 'acme' }, {
      ...seededCatalog!,
      compression: { enabled: false, stage: 'off' },
      // WS-A's serve.ts registers no producer when stage is off, so the
      // inventory has no compress handler either.
      plugins: seededCatalog!.plugins!.filter(plugin =>
        !plugin.phases.some(entry => entry.phase === 'compress')),
    })
    try {
      // Leave and re-enter the screen so the catalog query refetches the new
      // snapshot; the named state must never fall back to a generic pass rate.
      await browser!.navigate(`${running!.base}/console/cache`)
      await browser!.navigate(`${running!.base}/console/overview`)
      await until(async () => {
        const title = await browser!.evaluate<string>(
          `[...document.querySelectorAll('.gate')].find(node => node.textContent?.includes('compress'))?.getAttribute('title') ?? ''`,
        )
        return title.includes('disabled by config') ? title : undefined
      }, 'the disabled compressor gate')

      const titleClass = await browser!.evaluate<string>(
        `[...document.querySelectorAll('.gate')].find(node => (node.getAttribute('title') ?? '').includes('disabled by config'))?.className ?? ''`,
      )
      expect(titleClass).toContain('gate--disabled')
      const cacheRate = await browser!.evaluate<string>(
        `[...document.querySelectorAll('.gate')].find(node => (node.getAttribute('title') ?? '').startsWith('cacheLookup'))?.querySelector('.gate__rate')?.textContent?.trim() ?? ''`,
      )
      expect(cacheRate).toBe('40%')
      expect(browser!.exceptions()).toEqual([])
    } finally {
      await store!.saveCatalog({ orgId: 'acme' }, seededCatalog!)
    }
  }, 60_000)

  it('reports a missing audit chain instead of a green badge', async () => {
    await browser!.navigate(`${running!.base}/console/audit`)
    await until(async () => {
      const clicked = await browser!.evaluate<boolean>(`(() => {
        const button = [...document.querySelectorAll('button')].find(entry => entry.textContent?.includes('Verify now'))
        if (button === undefined) return false
        button.click()
        return true
      })()`)
      return clicked || undefined
    }, 'the verify button')
    const state = await until(async () => {
      const text = await browser!.evaluate<string>('document.body.innerText.slice(0, 800)')
      return text.includes('No audit chain is configured') ? text : undefined
    }, 'the not_configured panel')
    expect(state).not.toContain('integrity verified')
  }, 60_000)


  it('keeps the New org unit budget limit dialog open when the unit picker closes or picks', async () => {
    await signIn()
    await browser!.navigate(`${running!.base}/console/budgets`)
    await until(async () => await browser!.evaluate<string>(
      'document.querySelector("h1")?.textContent ?? ""',
    ) === 'Budgets' || undefined, 'the Budgets screen')

    await browser!.evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'New limit')?.click()`)
    const ownerOpen = async (): Promise<boolean> => await browser!.evaluate<boolean>(
      'Boolean([...document.querySelectorAll("dialog[open]")].find(dialog => dialog.querySelector("h2")?.textContent === "New org unit budget limit"))',
    )
    await until(async () => await ownerOpen() || undefined, 'the New org unit budget limit dialog')

    const openPicker = async (): Promise<void> => {
      await browser!.evaluate(`(() => {
        const owner = [...document.querySelectorAll('dialog[open]')].find(dialog => dialog.querySelector('h2')?.textContent === 'New org unit budget limit')
        const button = [...(owner?.querySelectorAll('button') ?? [])].find(entry => entry.textContent?.trim().startsWith('Choose a unit'))
        if (button === undefined) throw new Error('the choose-unit button is missing')
        button.click()
        return true
      })()`)
      await until(async () => await browser!.evaluate<boolean>(
        'Boolean([...document.querySelectorAll("dialog[open]")].find(dialog => dialog.querySelector("h2")?.textContent === "Choose a target unit"))',
      ) || undefined, 'the unit picker')
    }

    // Closing the picker must not close the dialog that owns it.
    await openPicker()
    await browser!.evaluate(`(() => {
      const picker = [...document.querySelectorAll('dialog[open]')].find(dialog => dialog.querySelector('h2')?.textContent === 'Choose a target unit')
      const cancel = [...(picker?.querySelectorAll('button') ?? [])].find(entry => entry.textContent?.trim() === 'Cancel')
      cancel?.click()
      return true
    })()`)
    await until(async () => (await browser!.evaluate<number>('document.querySelectorAll("dialog[open]").length')) === 1 || undefined, 'the picker to close')
    expect(await ownerOpen()).toBe(true)

    // Picking a searched unit must not close it either.
    await openPicker()
    await browser!.evaluate(`(() => {
      const picker = [...document.querySelectorAll('dialog[open]')].find(dialog => dialog.querySelector('h2')?.textContent === 'Choose a target unit')
      const input = picker?.querySelector('input[type=search]')
      if (!(input instanceof HTMLInputElement)) throw new Error('the picker search is missing')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, 'acm')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await until(async () => await browser!.evaluate<boolean>(
      'Boolean(document.querySelector("dialog[open] [role=option]"))',
    ) || undefined, 'a unit search result')
    await browser!.evaluate('document.querySelector("dialog[open] [role=option]").click()')
    await until(async () => (await browser!.evaluate<number>('document.querySelectorAll("dialog[open]").length')) === 1 || undefined, 'the picker to close after a pick')
    expect(await ownerOpen()).toBe(true)
    expect(browser!.exceptions()).toEqual([])
  }, 60_000)

  it('signs in from the fragment the CLI opens, then erases it', async () => {
    // The `admin` command opens `…/console#token=…`; the page exchanges the
    // token for the HttpOnly session cookie before rendering, so the operator
    // never sees the sign-in card — and the fragment is gone from the URL.
    await browser!.command('Network.clearBrowserCookies')
    await browser!.navigateUntil(
      `${running!.base}/console#token=${encodeURIComponent(ADMIN_TOKEN)}`,
      'Boolean(document.querySelector("h1"))',
    )
    expect(await browser!.evaluate<string>('window.location.hash')).toBe('')
    const body = await browser!.evaluate<string>('document.body.textContent ?? ""')
    expect(body).not.toContain('Bootstrap admin token')
    expect(browser!.exceptions()).toEqual([])
  }, 60_000)
})
