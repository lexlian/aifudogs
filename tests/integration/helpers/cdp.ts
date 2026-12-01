// SPDX-License-Identifier: Apache-2.0
/**
 * A minimal headless-Chrome driver over the DevTools protocol.
 *
 * Two suites need a browser: the console walk (`console-browser.spec.ts`, which
 * has its own richer driver) and the live-IdP round trip, which has to follow
 * a *cross-origin* redirect through a real login form and back. That second
 * case is what this helper is for: `evaluate` tolerates the execution context
 * being destroyed mid-navigation, so a poll can run across origins without the
 * test having to know when the context flipped.
 */

import { existsSync } from 'node:fs'

/** The Chrome builds a test host is likely to have. */
const CANDIDATES = [
  process.env.AIFUDOGS_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((value): value is string => value !== undefined)

/** The first Chrome on this host, when there is one. */
export function chromePath(): string | undefined {
  return CANDIDATES.find(candidate => existsSync(candidate))
}

/** The Chrome flags the harness uses: headless, isolated profile. */
export function chromeArgs(debugPort: number, profile: string): readonly string[] {
  return [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    // The CI container's `/dev/shm` is small and Chrome's renderer crashes
    // without it, which surfaces as a debug port that never binds.
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-first-run',
    `--remote-debugging-port=${String(debugPort)}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ]
}

/** One CDP message. */
interface CdpMessage {
  readonly id?: number
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: { readonly message?: string }
}

/** A connected page. */
export interface Browser {
  /** Evaluate in the page; `undefined` while a navigation has no context. */
  evaluate<T>(expression: string): Promise<T | undefined>
  /** Navigate and wait for the load event. */
  navigate(url: string): Promise<void>
  /** The page's current URL, when it has one. */
  href(): Promise<string | undefined>
  /** The uncaught exceptions the page reported. */
  exceptions(): readonly string[]
  /** Close the socket (the process is the caller's to kill). */
  close(): void
}

/** Wait for a condition, or fail with the label. */
export async function until<T>(
  read: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await read()
      last = value
      if (value !== undefined) return value
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${label} (last: ${String(last)})`)
}

/**
 * Connect to the page target of a running Chrome.
 * @param debugPort - the DevTools port the process was started with.
 * @param timeoutMs - how long to wait for the debug port to serve a target.
 * @returns the driver.
 */
export async function connect(debugPort: number, timeoutMs = 45_000): Promise<Browser> {
  interface Target {
    readonly type: string
    readonly webSocketDebuggerUrl: string
  }
  const target = await until(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${String(debugPort)}/json/list`)
      const targets = await response.json() as Target[]
      return targets.find(entry => entry.type === 'page')
    } catch {
      return undefined
    }
  }, `the browser target on port ${String(debugPort)}`, timeoutMs)

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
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
      const details = message.params as { exceptionDetails?: { text?: string; exception?: { description?: string } } } | undefined
      failures.push(details?.exceptionDetails?.exception?.description ?? details?.exceptionDetails?.text ?? 'an uncaught exception')
    }
  }

  const send = (method: string, params: Record<string, unknown> = {}): Promise<CdpMessage> =>
    new Promise((resolve) => {
      const id = ++next
      pending.set(id, resolve)
      socket.send(JSON.stringify({ id, method, params }))
    })

  await send('Page.enable')
  await send('Runtime.enable')

  const evaluate = async <T>(expression: string): Promise<T | undefined> => {
    const message = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    // A navigation destroys the context; the caller polls, so this is "not
    // yet" rather than a failure.
    if (message.error !== undefined) return undefined
    const result = message.result as {
      result?: { value?: T }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    } | undefined
    if (result?.exceptionDetails !== undefined) {
      // CDP's `text` is often just "Uncaught"; the thrown message lives in
      // `exception.description`, and without it a failed page expression
      // says nothing about what the page actually complained about.
      throw new Error(
        result.exceptionDetails.exception?.description
        ?? result.exceptionDetails.text
        ?? 'the page expression threw',
      )
    }
    return result?.result?.value
  }

  return {
    evaluate,
    async navigate(url: string): Promise<void> {
      await send('Page.navigate', { url })
      await until(async () => await evaluate<string>('document.readyState') === 'complete' || undefined, 'a loaded page')
    },
    href: () => evaluate<string>('location.href'),
    exceptions: () => failures,
    close: () => {
      socket.close()
    },
  }
}
