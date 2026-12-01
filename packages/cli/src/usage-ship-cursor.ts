// SPDX-License-Identifier: Apache-2.0
/**
 * Restart cursor for usage shipping.
 *
 * The control plane is the authority on which rows it has accepted. It exposes
 * the newest `completedAt` it holds; the data plane uses that watermark to skip
 * the already-shipped prefix of its append-only ledger. Delivery stays
 * at-least-once: an overlap window covers rows whose completion instants are
 * not strictly ordered, and the control plane's `(org, request_id)` upsert
 * makes a repeated row harmless.
 */

import { AdminApiError, createAdminClient } from './admin-client.ts'

/** Rows this far before the watermark are re-sent; defaults to one minute. */
export const USAGE_SHIP_OVERLAP_MS = 60_000

/** The control-plane read must not hang the shipping loop; defaults to ten seconds. */
export const USAGE_CURSOR_TIMEOUT_MS = 10_000

/** Read the control plane's watermark. Throws on a failed or malformed reply. */
export async function usageCursorOf(options: {
  readonly url: string
  readonly token: string
  /** Bound the read; a stalled control plane must not hold the shipper open. */
  readonly timeoutMs?: number
}): Promise<string | undefined> {
  const client = createAdminClient({
    baseUrl: `${options.url.replace(/\/$/, '')}/admin`,
    token: options.token,
    timeoutMs: options.timeoutMs ?? USAGE_CURSOR_TIMEOUT_MS,
  })
  let body: { completedAt?: unknown }
  try {
    body = await client.call<{ completedAt?: unknown }>('GET', '/usage/cursor')
  } catch (error) {
    if (error instanceof AdminApiError) {
      throw new Error(`the control plane answered ${error.status} for /admin/usage/cursor`)
    }
    throw error
  }
  if (body.completedAt === null || body.completedAt === undefined) return undefined
  if (typeof body.completedAt !== 'string' || Number.isNaN(Date.parse(body.completedAt))) {
    throw new Error('the control plane reported an invalid usage cursor')
  }
  return body.completedAt
}

/**
 * Whether a ledger row is newer than the watermark (within the overlap).
 *
 * A cursor that cannot be read means "no watermark": ship everything, which is
 * the old at-least-once replay. A row with an unparseable instant is never
 * dropped on the strength of a guess.
 */
export function rowAfterCursor(
  completedAt: string | undefined,
  cursor: string | undefined,
  overlapMs: number = USAGE_SHIP_OVERLAP_MS,
): boolean {
  if (cursor === undefined || typeof completedAt !== 'string') return true
  const at = Date.parse(completedAt)
  if (Number.isNaN(at)) return true
  return at >= Date.parse(cursor) - overlapMs
}
