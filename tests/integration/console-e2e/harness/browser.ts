// SPDX-License-Identifier: Apache-2.0
/**
 * A headless-Chrome driver over CDP for the local console E2E suite.
 *
 * There is no Playwright dependency: the console uses the same DevTools
 * protocol interface as `tests/integration/console-browser.spec.ts`, with the
 * polling helper and Chrome discovery from `tests/integration/helpers/cdp.ts`.
 * The driver owns its process group and its isolated profile, so two specs can
 * run in parallel without sharing a browser, a cookie jar or a port.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { E2EConfig } from './config.ts'
import { chromeArgs, chromePath, until } from '../../helpers/cdp.ts'

interface CdpMessage {
  readonly id?: number
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: { readonly message?: string }
}

/** The operations a spec can drive through the rendered console. */
export interface BrowserDriver {
  /** Evaluate an expression in the live page context. */
  evaluate<T>(expression: string): Promise<T>
  /**
   * Send a raw CDP method on the driver's own socket — no second Chrome and no
   * second page target. Returns the full CDP response message (so a caller can
   * inspect `error` as well as `result`); a spec that only needs the value can
   * read `(await driver.command(...)).result`. Intended for enabling `Fetch`/
   * `Network` domains at the transport layer.
   *
   * Limitation: only `Runtime.exceptionThrown` is surfaced as an event today.
   * A spec must not enable an interception pattern it cannot resume — use
   * command-only domains (`Network.setBlockedURLs`, `Network.emulateNetworkConditions`)
   * or keep the request-level shim for JSON paths.
   */
  command(method: string, params?: Record<string, unknown>): Promise<unknown>
  /** Navigate and wait for a rendered h1 or the sign-in card. */
  navigate(url: string): Promise<void>
  /** Navigate to `${base}/console/${id}` and wait for the screen's h1. */
  gotoScreen(id: string): Promise<void>
  /** Sign in through the real bootstrap field and button. */
  signIn(adminToken: string): Promise<void>
  /** Poll until the visible body text contains `text`. */
  waitForText(text: string, timeoutMs?: number): Promise<void>
  /** Click the first button whose trimmed text includes `text`. */
  clickButton(text: string): Promise<void>
  /** Set an input/select value through the native React-aware setter. */
  fill(selector: string, value: string): Promise<void>
  /** Set a select value and dispatch the change event React listens for. */
  select(selector: string, value: string): Promise<void>
  /** The rendered page's text. */
  bodyText(): Promise<string>
  /** Uncaught exceptions the page reported over Runtime. */
  exceptions(): readonly string[]
  /**
   * Capture the current viewport as PNG evidence under
   * `<AIFUDOGS_E2E_REPORT>/screens/`. Returns the written path.
   */
  screenshot(name: string): Promise<string>
  /** Close the socket, kill the whole process group, remove the profile. */
  close(): Promise<void>
  /**
   * Set the console origin after construction. `launchBrowser` also accepts
   * the base as an optional second argument; this exists for runners that
   * construct the driver before the stack is bound.
   */
  setBase?(base: string): void
}

/**
 * Best-effort screenshot evidence for a failing case. A capture failure must
 * never hide the assertion that failed, so it is swallowed.
 * @param driver - the live driver, when one was created.
 * @param name - the case name used in the file name.
 * @returns the written path, or `undefined` when capture was not possible.
 */
export async function captureFailure(driver: BrowserDriver | undefined, name: string): Promise<string | undefined> {
  try {
    return await driver?.screenshot(`failure-${name}`)
  } catch {
    return undefined
  }
}

/** A free TCP port for the DevTools endpoint. */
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

/** Read an optional field off a config without coupling to its full shape. */
function configFacts(config: E2EConfig): { chrome?: string; base?: string; timeoutMs?: number } {
  const facts = config as unknown as {
    readonly chrome?: string | null
    readonly base?: string
    readonly timeoutMs?: number
    readonly run?: { readonly base?: string }
    readonly stack?: { readonly base?: string }
  }
  return {
    ...(typeof facts.chrome === 'string' && facts.chrome.length > 0 ? { chrome: facts.chrome } : {}),
    ...(typeof facts.base === 'string' ? { base: facts.base } : {}),
    ...(typeof facts.run?.base === 'string' ? { base: facts.run.base } : {}),
    ...(typeof facts.stack?.base === 'string' ? { base: facts.stack.base } : {}),
    ...(typeof facts.timeoutMs === 'number' ? { timeoutMs: facts.timeoutMs } : {}),
  }
}

/**
 * Launch one isolated headless Chrome and connect to its page target.
 * @param config - the resolved local config (explicit Chrome path, timeout).
 * @param baseOverride - the stack's console origin, when already known.
 */
export async function launchBrowser(config: E2EConfig, baseOverride?: string): Promise<BrowserDriver> {
  const facts = configFacts(config)
  const chrome = facts.chrome ?? chromePath()
  if (chrome === undefined) throw new Error('no Chrome binary: set AIFUDOGS_CHROME or config.chrome')
  const base = baseOverride ?? facts.base ?? process.env['AIFUDOGS_E2E_BASE']
  const timeoutMs = facts.timeoutMs ?? 30_000
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-console-e2e-'))
  const debugPort = await freePort()
  const child: ChildProcess = spawn(chrome, [...chromeArgs(debugPort, join(directory, 'chrome'))], {
    stdio: 'ignore',
    // A separate process group: Chrome leaves renderer children behind on a
    // plain kill(), so close() signals the group instead.
    detached: true,
  })

  const target = await until(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${String(debugPort)}/json/list`)
      const targets = await response.json() as Array<{ type: string; webSocketDebuggerUrl: string }>
      return targets.find(entry => entry.type === 'page')
    } catch {
      return undefined
    }
  }, 'the browser target', timeoutMs)

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolveOpen, reject) => {
    socket.onopen = () => resolveOpen()
    socket.onerror = () => reject(new Error('the CDP socket refused the connection'))
  })

  let next = 0
  const pending = new Map<number, (message: CdpMessage) => void>()
  const failures: string[] = []
  socket.onmessage = (event) => {
    const message = JSON.parse(String((event as MessageEvent).data)) as CdpMessage
    if (message.id !== undefined) {
      pending.get(message.id)?.(message)
      pending.delete(message.id)
      return
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params as {
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      } | undefined
      failures.push(
        details?.exceptionDetails?.exception?.description
        ?? details?.exceptionDetails?.text
        ?? 'an uncaught exception',
      )
    }
  }

  const send = (method: string, params: Record<string, unknown> = {}): Promise<CdpMessage> =>
    new Promise((resolveSend, reject) => {
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new Error(`the CDP socket is closed (${method})`))
        return
      }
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
    if (message.error !== undefined) throw new Error(message.error.message ?? 'the CDP evaluate failed')
    const result = message.result as {
      result?: { value?: T }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    } | undefined
    if (result?.exceptionDetails !== undefined) {
      throw new Error(
        result.exceptionDetails.exception?.description
        ?? result.exceptionDetails.text
        ?? 'the page expression threw',
      )
    }
    return result?.result?.value as T
  }

  let origin = base
  const requireBase = (): string => {
    if (origin === undefined) {
      throw new Error('no console base: pass stack.base to launchBrowser or set AIFUDOGS_E2E_BASE')
    }
    return origin.replace(/\/$/, '')
  }

  const bodyText = async (): Promise<string> =>
    await evaluate<string>('document.body && document.body.innerText !== undefined ? document.body.innerText : document.body.textContent')

  const driver: BrowserDriver = {
    evaluate,
    command: (method, params = {}) => send(method, params),
    async screenshot(name: string): Promise<string> {
      const message = await send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        fromSurface: true,
      })
      const result = message.result as { data?: string } | undefined
      if (result?.data === undefined) {
        throw new Error(`CDP did not return screenshot data: ${JSON.stringify(message.error ?? {})}`)
      }
      const directory = join(process.env['AIFUDOGS_E2E_REPORT'] ?? 'data/console-e2e', 'screens')
      await mkdir(directory, { recursive: true })
      const safe = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90) || 'screen'
      const file = join(directory, `${safe}-${Date.now()}.png`)
      await writeFile(file, Buffer.from(result.data, 'base64'))
      return file
    },
    async navigate(url: string): Promise<void> {
      await send('Page.navigate', { url })
      await until(async () => await evaluate<string>('document.readyState') === 'complete' || undefined, 'a loaded page', timeoutMs)
      await until(async () => await evaluate<boolean>(
        'Boolean(document.querySelector("h1") || document.querySelector(".login__card"))',
      ) || undefined, 'a rendered screen', timeoutMs)
    },
    async gotoScreen(id: string): Promise<void> {
      await driver.navigate(`${requireBase()}/console/${id}`)
      await until(async () => await evaluate<string>('document.querySelector("h1")?.textContent?.trim() ?? ""') || undefined,
        `the h1 of screen ${id}`, timeoutMs)
    },
    async signIn(adminToken: string): Promise<void> {
      await driver.navigate(`${requireBase()}/console/overview`)
      // The login form moved from `#admin-token` to `#login-credential` when
      // the console gained the optional principal field; accept both so the
      // harness serves an older built bundle too.
      const credential = '#login-credential, #admin-token'
      await until(async () => await evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(credential)}))`) || undefined,
        'the console credential field', timeoutMs)
      await driver.fill(credential, adminToken)
      await driver.clickButton('Sign in')
      await until(async () => await evaluate<boolean>(
        'Boolean(document.querySelector("h1")) && !document.querySelector(".login__card")',
      ) || undefined, 'the signed-in shell', timeoutMs)
    },
    async waitForText(text: string, timeoutMsOverride?: number): Promise<void> {
      await until(async () => (await bodyText()).includes(text) ? true : undefined,
        `the text "${text}"`, timeoutMsOverride ?? timeoutMs)
    },
    async clickButton(text: string): Promise<void> {
      await until(async () => await evaluate<boolean>(`(() => {
        const button = [...document.querySelectorAll('button')].find(entry =>
          (entry.textContent ?? '').trim().includes(${JSON.stringify(text)}))
        if (button === undefined) return false
        button.click()
        return true
      })()`) || undefined, `a button containing "${text}"`, timeoutMs)
    },
    async fill(selector: string, value: string): Promise<void> {
      await until(async () => await evaluate<boolean>(`(() => {
        const field = document.querySelector(${JSON.stringify(selector)})
        if (field === null) return false
        if (!(field instanceof HTMLInputElement) && !(field instanceof HTMLTextAreaElement) && !(field instanceof HTMLSelectElement)) {
          throw new Error('the selector did not resolve to a form field')
        }
        const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
          : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
        if (setter === undefined) throw new Error('the native value setter is missing')
        setter.call(field, ${JSON.stringify(value)})
        field.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`) || undefined, `the field ${selector}`, timeoutMs)
    },
    async select(selector: string, value: string): Promise<void> {
      await until(async () => await evaluate<boolean>(`(() => {
        const field = document.querySelector(${JSON.stringify(selector)})
        if (!(field instanceof HTMLSelectElement)) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
        if (setter === undefined) throw new Error('the native value setter is missing')
        setter.call(field, ${JSON.stringify(value)})
        field.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()`) || undefined, `the select ${selector}`, timeoutMs)
    },
    bodyText,
    exceptions: () => failures,
    setBase(base: string): void {
      origin = base.replace(/\/$/, '')
    },
    async close(): Promise<void> {
      socket.close()
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {
          // Already gone.
        }
        await new Promise<void>((resolveExit) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolveExit()
          const timer = setTimeout(() => {
            try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ }
            resolveExit()
          }, 5_000)
          timer.unref()
          child.once('exit', () => { clearTimeout(timer); resolveExit() })
        })
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    },
  }
  return driver
}
