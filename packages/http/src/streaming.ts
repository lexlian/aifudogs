// SPDX-License-Identifier: Apache-2.0
/**
 * The streaming writer: head, heartbeat, terminal frames and the ending.
 *
 * `serve()` was two concerns in one function — running the pipeline to a chunk
 * stream, and writing that stream to the wire. This module owns the second
 * one, so the terminal rules live in one place: the head goes out on the first
 * frame (or the first heartbeat), a pause emits a comment, and an abnormal
 * ending is a synthetic terminal frame followed by `data: [DONE]` — never a
 * truncated response.
 */

import type { ServerResponse } from 'node:http'
import { GatewayError, attemptsOf, renderChunkFrames, renderOpenAIStream, terminalChunk } from '@aifudogs/gateway-core'
import type { GatewayRequest, StreamChunk, TerminalAttempt, UsageOutcome } from '@aifudogs/gateway-core'
import { abortReasonOf, requestAbortSignal } from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import { requestOutcomeOf } from './outcome.ts'
import { withHeartbeat, writeHeartbeat, writeSSE, writeSSEHead } from './sse.ts'

/**
 * Compatibility aliases for the three names this module used to own.
 *
 * The key, the typed reader and the hop rule all live in core beside
 * `UsageAttempt`; HTTP reads through them and keeps no mirror or shadow
 * decoder. The old names remain as aliases so an outside importer does not
 * break, but they hold no second truth.
 *
 * D2 — behaviour change: `fallbackCount` used to count
 * `outcome === 'error'` ([error, error] → **2**). Core's `hopsOf` counts
 * transitions, `attempts − 1` ([error, error] → **1**); the ledger definition
 * wins. The request path calls `hopsOf` directly; this alias only
 * keeps the old name working on the new rule.
 */
export {
  FAILOVER_ATTEMPTS as FAILOVER_ATTEMPTS_KEY,
  attemptsOf as attemptsRecordedOn,
  hopsOf as fallbackCount,
} from '@aifudogs/gateway-core'

/**
 * The pairs the gateway attempted, in dispatch order.
 *
 * The walk records an attempt when it *finishes*, so at frame time the attempt
 * now serving — or the one that just threw — may not be in the array yet. The
 * resolved route names that pair, and it is appended when the list does not
 * already end with it: a failure after the first chunk is recorded by the walk
 * before it rethrows, so the two agree and no pair is listed twice.
 * @param request - the request the frame belongs to.
 * @returns the pairs, or `undefined` when none is known.
 */
function attemptedPairs(request: GatewayRequest): readonly TerminalAttempt[] | undefined {
  // `attemptsOf` is core's typed reader: every entry already has a string
  // provider and model, so there is nothing left to re-decode here.
  const pairs: TerminalAttempt[] = attemptsOf(request.metadata).map(({ provider, model }) => ({ provider, model }))
  const route = request.route
  if (route !== undefined) {
    const current: TerminalAttempt = { provider: route.provider ?? 'unknown', model: route.model }
    const last = pairs.at(-1)
    if (last === undefined || last.provider !== current.provider || last.model !== current.model) pairs.push(current)
  }
  return pairs.length > 0 ? pairs : undefined
}

/**
 * The failure class a recorded attempt carries.
 *
 * The failover walk classifies the error against the failure table before it
 * rethrows (or gives up), and writes the class on the attempt as `errorCode`.
 * Reading it back is why this layer needs no dependency on `routing`.
 * @param request - the request the frame belongs to.
 * @returns the class of the most recent failed attempt, when one recorded it.
 */
function failureClassOf(request: GatewayRequest): string | undefined {
  const attempts = attemptsOf(request.metadata)
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const errorCode = attempts[index]?.errorCode
    // Only a failed attempt carries a class; an `ok` attempt has none, so the
    // presence of the field is the whole test.
    if (typeof errorCode === 'string') return errorCode
  }
  return undefined
}

/**
 * Complete an abnormal terminal chunk with the facts only the HTTP layer has.
 *
 * The provider that converted a mid-stream fault into a terminal chunk knows
 * the failure class but not the address the caller asked for; the failover
 * walk knows the attempts; neither can render the whole picture. This function
 * is the one place those facts are joined, so a terminal frame names the
 * requested address, the attempted pairs and the failure class whatever layer
 * produced the chunk.
 *
 * It applies to `error` endings only. A guardrail cancellation and a client
 * abort keep the frames they already had: neither is an upstream failure, and
 * naming attempted pairs on them would misdescribe the ending.
 * @param chunk - a canonical chunk on its way to the wire.
 * @param request - the request the chunk belongs to.
 * @returns the chunk, completed when it is an error terminal.
 */
export function attributeTerminal(chunk: StreamChunk, request: GatewayRequest): StreamChunk {
  if (chunk.type !== 'finish' || chunk.reason !== 'error') return chunk
  const error = chunk.error
  const attempts = attemptedPairs(request)
  const failureClass = error?.failureClass ?? failureClassOf(request)
  return {
    type: 'finish',
    reason: 'error',
    error: {
      code: error?.code ?? 'upstream_error',
      message: error?.message ?? 'the upstream stream failed',
      // The address this caller asked for wins over anything a replayed
      // chunk carried: a cache entry must not report another request's
      // address back to this one.
      requestedModel: request.model,
      ...(attempts !== undefined ? { attempts } : {}),
      ...(failureClass !== undefined ? { failureClass } : {}),
    },
  }
}

/** Yield every chunk, completing an error terminal with the request's facts. */
async function* attributed(source: AsyncIterable<StreamChunk>, request: GatewayRequest): AsyncGenerator<StreamChunk> {
  for await (const chunk of source) yield attributeTerminal(chunk, request)
}

/** How a stream ended, as the caller needs to settle it. */
export interface StreamingOutcome {
  /** The abnormal ending, when there was one. */
  readonly outcome?: Extract<UsageOutcome, 'aborted' | 'guardrail' | 'error'>
  /** The error that ended the stream, when it threw. */
  readonly error?: unknown
}

/** The stream writer's contract. */
export interface RespondStreamOptions {
  readonly res: ServerResponse
  readonly request: GatewayRequest
  readonly scope: RequestScope
  /** The chunk source, already through the runtime's chunk waterfall. */
  readonly source: AsyncIterable<StreamChunk>
  readonly heartbeatMs: number
  /** Set the route-attribution headers, immediately before the head. */
  readonly beforeHead?: () => void
  /** Observe the head write (the caller's first-byte clock). */
  readonly onHead?: () => void
  /** Called once, with how the stream ended. */
  readonly onOutcome: (result: StreamingOutcome) => void
}

/**
 * Emit a synthetic terminal frame, then the `[DONE]` marker.
 *
 * The chunk is completed by {@link attributeTerminal} first, so the synthetic
 * frames carry the request's own address and attempted pairs exactly as a
 * frame that arrived from the source does.
 */
export async function writeTerminal(
  res: ServerResponse,
  request: GatewayRequest,
  chunk: StreamChunk,
): Promise<void> {
  for (const rendered of renderChunkFrames(attributeTerminal(chunk, request), request).frames) {
    await writeSSE(res, rendered.text)
  }
  await writeSSE(res, 'data: [DONE]\n\n')
}

/**
 * Write a rendered OpenAI stream to the response.
 *
 * The response head is deferred until the first frame so the opening phases'
 * attribution headers can precede it; once out, every failure is a terminal
 * frame rather than a second head. The returned outcome is what the caller
 * settles its usage record with.
 * @param options - the response, the source, and the caller's observations.
 * @returns how the stream ended.
 */
export async function respondStream(options: RespondStreamOptions): Promise<StreamingOutcome> {
  const { res, request, scope, source, heartbeatMs } = options
  let headWritten = false
  const ensureHead = (): void => {
    if (headWritten) return
    options.beforeHead?.()
    writeSSEHead(res)
    headWritten = true
    options.onHead?.()
  }

  let outcome: StreamingOutcome['outcome']
  let failure: unknown
  try {
    const beat = async (): Promise<void> => {
      ensureHead()
      await writeHeartbeat(res)
    }
    const stream = withHeartbeat(source, beat, heartbeatMs)
    for await (const frame of renderOpenAIStream(request, attributed(stream, request))) {
      ensureHead()
      await writeSSE(res, frame)
    }
  } catch (error) {
    // The response head is already out, so the only honest ending is a
    // structured terminal frame.
    const signal = requestAbortSignal(scope)
    // The stream writer read the abort reason and the error class, never the
    // facts: a disconnect that races a block fact still ends `aborted`.
    const ending = requestOutcomeOf(scope, signal, error, { consultFacts: false })
    outcome = ending
    if (ending === 'guardrail') {
      // `guardrail` covers two endings, and the reason is the narrower one —
      // the helper checked it first, so a reason-bearing abort keeps its frame
      // and a bare `ChunkAbort` names the inspector's reason instead.
      if (abortReasonOf(signal) === 'guardrail') {
        await writeTerminal(res, request, terminalChunk('cancelled', {
          error: { code: 'guardrail_terminated', message: 'the request was terminated by a guardrail' },
        }))
      } else {
        // A chunk inspector blocked the stream.
        await writeTerminal(res, request, terminalChunk('cancelled', {
          error: {
            code: 'content_blocked',
            message: error instanceof Error ? error.message : 'the content guardrail blocked the response',
          },
        }))
      }
    } else if (ending === 'aborted') {
      await writeTerminal(res, request, terminalChunk('cancelled', {
        error: { code: 'request_aborted', message: 'the client disconnected' },
      }))
    } else {
      failure = error
      ensureHead()
      const gatewayError = error instanceof GatewayError ? error : undefined
      await writeTerminal(res, request, terminalChunk('error', {
        error: {
          code: gatewayError?.code ?? 'upstream_error',
          message: error instanceof Error ? error.message : 'the upstream stream failed',
        },
      }))
    }
  }
  if (!res.writableEnded) res.end()
  const result: StreamingOutcome = {
    ...(outcome !== undefined ? { outcome } : {}),
    ...(failure !== undefined ? { error: failure } : {}),
  }
  options.onOutcome(result)
  return result
}
