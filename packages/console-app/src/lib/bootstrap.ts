// SPDX-License-Identifier: Apache-2.0
/**
 * The console's one-shot sign-in (bead `aifudogs-8x2`'s sibling UX fix).
 *
 * `aifudogs admin` opens the console already authenticated by appending the
 * bootstrap token to the URL as a **fragment** (`…/console#token=…`). A fragment
 * is never sent to the server — not in the request line, not in a `Referer`,
 * not in an access log — and the SPA erases it **before** it exchanges the token
 * for the HttpOnly session cookie, so a reload, a copied URL or a shared
 * history entry cannot replay it.
 *
 * The token is only ever a loopback development credential; a network listener
 * needs SSO and the CLI does not add a fragment for one.
 */

/** The fragment key the CLI uses. */
const TOKEN_KEY = 'token'

/** The one failed auto sign-in, read once by the login card. */
let failure: string | undefined

/**
 * Read the bootstrap token out of a URL fragment.
 * @param hash - `location.hash`, including the leading `#`.
 * @returns the decoded token, or `undefined` when the fragment carries none.
 */
export function tokenFromHash(hash: string): string | undefined {
  if (hash.length <= 1) return undefined
  const params = new URLSearchParams(hash.slice(1))
  const token = params.get(TOKEN_KEY)
  return token === null || token.length === 0 ? undefined : token
}

/**
 * The current URL with the fragment removed.
 * @param location - the browser location (path and query only).
 * @returns the path and query.
 */
export function urlWithoutFragment(location: { readonly pathname: string; readonly search: string }): string {
  return `${location.pathname}${location.search}`
}

/**
 * Exchange a fragment token, erasing the fragment first.
 *
 * The fragment is erased **before** the exchange, even when the exchange
 * fails: a wrong token left in the address bar is a credential a screenshot or
 * a shared link would carry.
 * @param options - the fragment, the location, the history, and the exchange.
 * @returns which of the three states the console starts in.
 */
export async function bootstrapFromFragment(options: {
  readonly hash: string
  readonly location: { readonly pathname: string; readonly search: string }
  readonly history: { replaceState: (data: unknown, unused: string, url?: string) => void }
  readonly bootstrap: (token: string) => Promise<unknown>
}): Promise<'none' | 'signed_in' | 'failed'> {
  const token = tokenFromHash(options.hash)
  if (token === undefined) return 'none'
  options.history.replaceState(null, '', urlWithoutFragment(options.location))
  try {
    await options.bootstrap(token)
    return 'signed_in'
  } catch (cause) {
    failure = cause instanceof Error ? cause.message : 'the control plane did not answer'
    return 'failed'
  }
}

/**
 * Take the failed auto sign-in, if there was one.
 *
 * Single-use: the login card reads it once, so a later manual attempt does not
 * keep showing an earlier refusal.
 * @returns the message, or `undefined`.
 */
export function takeBootstrapFailure(): string | undefined {
  const taken = failure
  failure = undefined
  return taken
}
