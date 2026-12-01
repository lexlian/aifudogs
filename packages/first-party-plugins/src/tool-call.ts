// SPDX-License-Identifier: Apache-2.0
/**
 * The stream-chunk inspector.
 *
 * A provider streams a tool call's JSON arguments in fragments of arbitrary
 * size. The gateway cannot judge a tool call it cannot read, so the inspector
 * reassembles the fragments with the plugin package's assembler and hands each
 * completed call to the guardrail seam — **in the shipped path**, not only in
 * the assembler's own test.
 *
 * The inspector runs in the chunk waterfall, before the client sees the chunk,
 * and its verdict is the existing chunk contract: `block` stops the stream with
 * a structured terminal frame. With no `decide` supplied the seam allows
 * everything, but the reassembly still happens and is still recorded, so the
 * access log and the console show real tool-call activity.
 */

import { abortRequest, definePlugin, setToolCallFacts, ToolCallAssembler } from '@aifudogs/gateway-plugin'
import type { AssembledToolCall, ChunkInspector, ChunkVerdict, GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import type { StreamChunk } from '@aifudogs/gateway-core'

/** The scope-data key the inspector keeps its per-request assembler under. */
const ASSEMBLER_KEY = 'gateway.inspector.toolCall.assembler'

/** What the guardrail seam decides about one completed tool call. */
export type ToolCallVerdict =
  /** Let the call through unchanged. */
  | { readonly action: 'allow' }
  /** Stop the stream; the reason reaches the client as a terminal error. */
  | { readonly action: 'block'; readonly reason: string }

/** The guardrail decision seam. */
export type ToolCallDecision = (call: AssembledToolCall, scope: RequestScope) => ToolCallVerdict

/** The options the tool-call inspector takes. */
export interface ToolCallInspectorOptions {
  /** The contributing plugin's name; defaults to `guardrail.tool-calls`. */
  readonly name?: string
  /** The inspector's priority in the waterfall; lower runs earlier. */
  readonly priority?: number
  /**
   * The decision seam.
   *
   * Absent means "observe only": the calls are reassembled and counted, and
   * nothing blocks. A guardrail package supplies a real policy here.
   */
  readonly decide?: ToolCallDecision
  /**
   * Receives every decision, including the implicit `allow` of an
   * observe-only deployment and a decision policy that threw.
   *
   * This is the source the `gateway_guardrail_*` series read: a control that
   * is never asked to decide would otherwise look identical to one that is
   * broken.
   */
  readonly onDecision?: (decision: GuardrailObservation) => void
}

/** One observed guardrail decision. */
export interface GuardrailObservation {
  /** The rule that decided; `tool-call-assembly` when there is no policy. */
  readonly rule: string
  /** What it decided. `degraded` means the policy threw. */
  readonly action: 'allow' | 'block' | 'degraded'
  /** The surface the decision ran in. */
  readonly surface: 'streamChunk'
  /** How long the decision took. */
  readonly durationMs: number
}

/** The per-request inspector state. */
interface InspectorState {
  readonly assembler: ToolCallAssembler
  readonly names: string[]
}

/**
 * Build the tool-call inspector plugin.
 * @param options - the decision seam.
 * @returns the plugin, which contributes an inspector to the chunk waterfall.
 */
export function toolCallInspector(options: ToolCallInspectorOptions = {}): GatewayPlugin {
  const decide = options.decide
  return definePlugin({
    name: options.name ?? 'guardrail.tool-calls',
    phase: 'streamChunk',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      const inspector: ChunkInspector = {
        name: options.name ?? 'guardrail.tool-calls',
        inspect(chunk: StreamChunk, scope: RequestScope): ChunkVerdict {
          const state = stateOf(scope)
          const completed = state.assembler.push(chunk)
          if (completed.length === 0) return { action: 'pass' }
          for (const call of completed) {
            if (call.name !== undefined) state.names.push(call.name)
            const started = performance.now()
            let verdict: ToolCallVerdict | undefined
            try {
              verdict = decide?.(call, scope)
            } catch (error) {
              // Fail closed: a broken guardrail must not let the call through,
              // and the degradation is recorded rather than hidden.
              options.onDecision?.({
                rule: 'tool-call-policy',
                action: 'degraded',
                surface: 'streamChunk',
                durationMs: performance.now() - started,
              })
              throw error
            }
            options.onDecision?.({
              rule: decide === undefined ? 'tool-call-assembly' : 'tool-call-policy',
              action: verdict?.action === 'block' ? 'block' : 'allow',
              surface: 'streamChunk',
              durationMs: performance.now() - started,
            })
            if (verdict?.action === 'block') {
              // The abort reason is what turns the terminal frame into a
              // guardrail termination rather than an upstream error.
              abortRequest(scope, 'guardrail')
              setToolCallFacts(scope, { completed: state.names.length, names: [...state.names] })
              return { action: 'block', reason: verdict.reason }
            }
          }
          setToolCallFacts(scope, { completed: state.names.length, names: [...state.names] })
          return { action: 'pass' }
        },
      }
      hooks.contributeChunk(inspector, options.priority === undefined ? {} : { priority: options.priority })
    },
  })
}

/**
 * The inspector state for one request, created on first use.
 * @param scope - the request scope.
 * @returns the state.
 */
function stateOf(scope: RequestScope): InspectorState {
  const existing = scope.getData(ASSEMBLER_KEY) as InspectorState | undefined
  if (existing !== undefined) return existing
  const created: InspectorState = { assembler: new ToolCallAssembler(), names: [] }
  scope.setData(ASSEMBLER_KEY, created)
  return created
}
