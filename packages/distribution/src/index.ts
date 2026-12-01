// SPDX-License-Identifier: Apache-2.0
/**
 * Streaming primitives shared by the data-plane distribution clients.
 *
 * The gateway config bundle (`gateway-bundle.ts`) is the **only** distribution
 * channel: the signed envelope carries the policy, the budget, the model
 * registry, the price catalog and the staged deployment config, and the outer
 * Ed25519 signature is the one trust root. The per-artifact policy stream and
 * the signed registry stream were retired with the HMAC trust domain
 * (`gateway-config-six-key-design.md`), so what remains here is the SSE
 * frame parser and the fetch port both the bundle client and its tests use.
 *
 * **One immutable snapshot (D-bundle-atomicity).** The same signed envelope
 * carries the policy, the key set, the revocation snapshot and the SCIM
 * directory. They are verified once, in `gateway-bundle.ts`, and installed as
 * one generation by the composition root.
 */

/** One SSE frame. */
export interface SseFrame {
  readonly event: string
  readonly data: string
}

/**
 * Split a buffer into complete SSE frames and the unterminated remainder.
 *
 * This is the third block parser pinned by the shared hostile-boundary corpus
 * (`scripts/lib/sse-conformance.ts`). Its `data:`/`event:` handling
 * mirrors the two console readers: a lone trailing CR is normalised per line
 * and exactly one leading space is stripped after the field colon. `id:` and
 * `retry:` are deliberately ignored — a signed bundle is identified by its
 * JSON payload, and {@link SseFrame} carries no such field. Data-less blocks
 * (heartbeats/comments) emit no frame; both consumers filter by `event` first.
 *
 * @param buffer - the decoded text received so far.
 * @returns the frames and the rest to keep.
 */
export function parseSseBuffer(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = []
  let rest = buffer
  for (;;) {
    const boundary = rest.indexOf('\n\n')
    if (boundary < 0) break
    const block = rest.slice(0, boundary)
    rest = rest.slice(boundary + 2)
    let event = 'message'
    const data: string[] = []
    for (const rawLine of block.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line.startsWith(':')) continue
      if (line.startsWith('event:')) event = line.slice('event:'.length).replace(/^ /, '')
      else if (line.startsWith('data:')) data.push(line.slice('data:'.length).replace(/^ /, ''))
    }
    if (data.length > 0) frames.push({ event, data: data.join('\n') })
  }
  return { frames, rest }
}

/** The subset of `fetch` the client needs. */
export type PolicyFetch = (url: string, init: {
  readonly headers: Record<string, string>
  readonly signal?: AbortSignal
}) => Promise<{
  readonly ok: boolean
  readonly status: number
  readonly body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } } | null
  text(): Promise<string>
}>

// ---------------------------------------------------------------------------
// The unified gateway config bundle. It lives in its own module
// so its structural verifier port stays free of the audit/budget/registry/
// accounting/control dependency edges.
// ---------------------------------------------------------------------------

export * from './gateway-bundle.ts'
