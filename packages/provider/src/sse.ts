// SPDX-License-Identifier: Apache-2.0
/**
 * The provider's SSE scanner.
 *
 * The grammar — the byte walk, the CR/LF terminators, the line and frame
 * bounds, the field parser and the frame accumulator — lives in
 * `@aifudogs/gateway-core` (one grammar, two consumers). This module is
 * the provider-facing surface over it:
 *
 * | Export | What it is |
 * |---|---|
 * | {@link SSEByteScanner} | the core scanner, with the optional N-API `findNewlines` walk injected |
 * | {@link SSEParser} | a string-shaped wrapper for tests and callers that already decoded |
 * | {@link parseSSE} | the async-generator decoder |
 *
 * The native binding is an accelerator for the hot loop only: it is
 * passed into the core scanner as `newlineFinder`, and the CR arm the binding
 * does not report stays in the core grammar. Core never loads a native module;
 * a deployment without the binding runs the same state machine in JS.
 *
 * `@aifudogs/gateway-provider`'s equivalence suite feeds the same corpus to
 * all of them and requires byte-identical output.
 */

import { SSEByteScanner as CoreSSEByteScanner } from '@aifudogs/gateway-core'
import type { SSEEvent } from '@aifudogs/gateway-core'
import { loadNativeBinding } from './native.ts'

export type { SSEEvent }

/** The scanner construction options. */
export interface SSEByteScannerOptions {
  /**
   * Whether to use the optional native binding when it is available.
   * Defaults to `true`; set `false` to force the pure-JS walk.
   */
  readonly native?: boolean
  /**
   * The maximum bytes one line may hold before the scanner refuses it.
   * Defaults to 1 MiB.
   */
  readonly maxLineBytes?: number
}

/**
 * The production scanner: the core state machine, natively accelerated when
 * the optional binding is built.
 *
 * The subclass owns nothing but the boundary finder; every grammar rule is the
 * core scanner's, so the two walks cannot drift.
 */
export class SSEByteScanner extends CoreSSEByteScanner {
  constructor(options: SSEByteScannerOptions = {}) {
    const native = (options.native ?? true) ? loadNativeBinding() : undefined
    super({
      ...(native === undefined
        ? {}
        : { newlineFinder: (chunk: Uint8Array) => native.findNewlines(chunk) }),
      ...(options.maxLineBytes === undefined ? {} : { maxLineBytes: options.maxLineBytes }),
    })
  }
}

/**
 * A string-shaped scanner: the same state machine, fed decoded text.
 *
 * It exists so a caller that already holds a string (a test, a fixture) need
 * not re-encode it. Production paths use {@link SSEByteScanner}.
 */
export class SSEParser {
  private readonly scanner = new SSEByteScanner()

  /**
   * Feed decoded text, returning the events it completed.
   * @param chunk - the decoded text.
   * @returns the completed events, in order.
   */
  push(chunk: string): SSEEvent[] {
    return this.scanner.push(new TextEncoder().encode(chunk))
  }

  /**
   * Finish the scan.
   * @returns any event the final line completed.
   */
  end(): SSEEvent[] {
    return this.scanner.end()
  }
}

/**
 * Scan an SSE byte stream into events.
 * @param source - the raw bytes.
 * @returns the decoded events.
 */
export async function* parseSSE(
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<SSEEvent> {
  const scanner = new SSEByteScanner()
  for await (const chunk of source) {
    for (const event of scanner.push(chunk)) yield event
  }
  for (const event of scanner.end()) yield event
}
