// SPDX-License-Identifier: Apache-2.0
/**
 * The browser opener (D-C09-1).
 *
 * `admin` is `serve` plus one convenience: open the console. A headless host is
 * normal, so a failure is a warning, never an error. The spawn function is
 * injectable so the behaviour is testable without a browser.
 */

import { spawn } from 'node:child_process'
import { isLoopbackHost } from './config.ts'

/** The platform command that opens a URL. */
export interface BrowserCommand {
  /** The executable. */
  readonly command: string
  /** The argument vector, without the URL. */
  readonly args: readonly string[]
}

/** The minimal child-process surface the helper needs. */
export interface BrowserChild {
  once(event: 'spawn' | 'error', listener: (error?: Error) => void): unknown
  unref?(): void
}

/** The injectable spawn function. */
export type SpawnBrowser = (
  command: string,
  args: readonly string[],
  options: { readonly detached: boolean; readonly stdio: 'ignore' },
) => BrowserChild

/**
 * The console URL `admin` opens, signed in when the listener is loopback.
 *
 * The bootstrap token rides in the URL **fragment**: the browser never sends a
 * fragment to the server (not in the request line, not in a `Referer`), and the
 * SPA erases it before exchanging it, so the token cannot survive in history,
 * a reload or a copied link. A non-loopback console gets the plain URL — that
 * deployment needs SSO, and shipping an admin token to a network origin is not
 * a convenience.
 *
 * The trade-off is the platform opener: the URL is `spawn`ed, so the token is
 * briefly visible in the process table of the host that runs `admin`. That is
 * the operator's own loopback machine, and the alternative is an operator
 * pasting a secret from a terminal into a browser anyway.
 * @param consoleUrl - the console's URL.
 * @param token - the control plane's bootstrap admin token, when one exists.
 * @returns the URL to open.
 */
export function consoleLoginUrl(consoleUrl: string, token: string | undefined): string {
  if (token === undefined || token.length === 0) return consoleUrl
  let loopback = false
  try {
    loopback = isLoopbackHost(new URL(consoleUrl).hostname)
  } catch { loopback = false }
  if (!loopback) return consoleUrl
  const separator = consoleUrl.includes('#') ? '&' : '#'
  return `${consoleUrl}${separator}token=${encodeURIComponent(token)}`
}

/** The result of an attempt. */
export interface OpenResult {
  /** Whether the platform accepted the launch. */
  readonly opened: boolean
  /** Why it did not, for the warning. */
  readonly message?: string
}

/**
 * The command for a platform, or `undefined` when there is no desktop.
 * @param platform - `process.platform`.
 * @param environment - `process.env`, for the headless check.
 * @returns the command, or `undefined`.
 */
export function browserCommand(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): BrowserCommand | undefined {
  if (platform === 'darwin') return { command: 'open', args: [] }
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', ''] }
  if (platform === 'linux') {
    // A container or a CI runner has no display; spawning xdg-open would only
    // fail asynchronously, so treat it as the ordinary headless case.
    if (environment.DISPLAY === undefined && environment.WAYLAND_DISPLAY === undefined) return undefined
    return { command: 'xdg-open', args: [] }
  }
  return undefined
}

/**
 * Open a URL in the platform browser.
 * @param url - the URL.
 * @param options - platform, environment and spawn overrides for tests.
 * @returns whether the launch was accepted.
 */
export async function openBrowser(
  url: string,
  options: {
    readonly platform?: NodeJS.Platform
    readonly environment?: NodeJS.ProcessEnv
    readonly spawnFn?: SpawnBrowser
  } = {},
): Promise<OpenResult> {
  const command = browserCommand(
    options.platform ?? process.platform,
    options.environment ?? process.env,
  )
  if (command === undefined) {
    return { opened: false, message: 'this host has no desktop browser' }
  }
  const spawnFn = options.spawnFn ?? (spawn as unknown as SpawnBrowser)
  return await new Promise<OpenResult>((resolve) => {
    let settled = false
    const done = (result: OpenResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    try {
      const child = spawnFn(command.command, [...command.args, url], { detached: true, stdio: 'ignore' })
      child.once('spawn', () => {
        child.unref?.()
        done({ opened: true })
      })
      child.once('error', (error?: Error) => done({ opened: false, message: error?.message ?? 'the opener failed' }))
    } catch (error) {
      done({ opened: false, message: error instanceof Error ? error.message : String(error) })
    }
  })
}
