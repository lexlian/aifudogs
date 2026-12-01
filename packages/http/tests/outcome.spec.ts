// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ChunkAbort, setGuardrailFacts } from '@aifudogs/gateway-plugin'
import type { GuardrailFacts, RequestScope } from '@aifudogs/gateway-plugin'
import { requestOutcomeOf } from '../src/outcome.ts'

/**
 * One classification of a refusal, with each caller's evidence stated.
 *
 * The three call sites do not read the same inputs — chat's opening branch and
 * the Messages catch read the facts, the chat dispatch branch and the stream
 * writer read the abort reason, and only the stream writer reads the error
 * class — so the suite asserts the shared rule and each documented exception.
 */

/** A scope that satisfies the fact accessors without a live gateway. */
function scopeWithFacts(facts?: GuardrailFacts): RequestScope {
  const data = new Map<string, unknown>()
  const scope = {
    requestId: 'req-outcome',
    tenant: 'acme',
    cacheNamespace: 'acme',
    degradations: [],
    isDisabled: () => false,
    markDegraded: () => { /* not used here */ },
    disable: () => { /* not used here */ },
    setData: (key: string, value: unknown) => { data.set(key, value) },
    getData: (key: string) => data.get(key),
  }
  if (facts !== undefined) setGuardrailFacts(scope as unknown as RequestScope, facts)
  return scope as unknown as RequestScope
}

/** The decision a blocking guardrail settles. */
const blockFacts: GuardrailFacts = {
  mode: 'block',
  action: 'block',
  surface: 'egressGuard',
  layer: 1,
  ruleIds: ['pii.email'],
  hits: [{
    ruleId: 'pii.email',
    category: 'pii',
    surface: 'egressGuard',
    layer: 1,
    matches: 1,
    channel: 'text',
  }],
  redactions: 0,
  policyVersion: 'rules-v1:test',
}

/** The decision a guardrail that let the prompt through settles. */
const allowFacts: GuardrailFacts = {
  mode: 'monitor',
  action: 'allow',
  surface: 'egressGuard',
  layer: 1,
  ruleIds: [],
  hits: [],
  redactions: 0,
  policyVersion: 'rules-v1:test',
}

/** Chat's opening-phase options: the fact decided, the connection did not. */
const OPENING = { trustAbortReason: false, chunkAbortIsGuardrail: false } as const

/** Chat's dispatch options: the signal decided, the facts did not. */
const DISPATCH = { consultFacts: false, chunkAbortIsGuardrail: false } as const

/** The Messages catch options: the facts decided, the error class did not. */
const MESSAGES = { trustAbortReason: false, chunkAbortIsGuardrail: false } as const

/** The stream writer's options: the signal and the error class decided. */
const STREAM = { consultFacts: false } as const

describe('requestOutcomeOf', () => {
  it('classifies a block decision as guardrail', () => {
    const scope = scopeWithFacts(blockFacts)
    expect(requestOutcomeOf(scope, new AbortController().signal)).toBe('guardrail')
  })

  it('classifies a guardrail abort reason as guardrail', () => {
    const scope = scopeWithFacts(allowFacts)
    const controller = new AbortController()
    controller.abort('guardrail')
    expect(requestOutcomeOf(scope, controller.signal)).toBe('guardrail')
  })

  it('classifies a client abort as aborted', () => {
    const scope = scopeWithFacts(allowFacts)
    const controller = new AbortController()
    controller.abort('client')
    expect(requestOutcomeOf(scope, controller.signal)).toBe('aborted')
  })

  it('classifies a ChunkAbort as guardrail', () => {
    const scope = scopeWithFacts(allowFacts)
    const abort = new ChunkAbort('content-guard', 'the response was blocked')
    expect(requestOutcomeOf(scope, new AbortController().signal, abort)).toBe('guardrail')
  })

  it('classifies an unclassified failure as error', () => {
    const scope = scopeWithFacts(allowFacts)
    expect(requestOutcomeOf(scope, new AbortController().signal, new Error('upstream reset'))).toBe('error')
  })

  it('reads an opening refusal from the facts, not from the abort reason (chat)', () => {
    // A guardrail abort whose facts did not say `block` is an error before
    // dispatch: the decision is the fact the phase refused on.
    const scope = scopeWithFacts(allowFacts)
    const controller = new AbortController()
    controller.abort('guardrail')
    expect(requestOutcomeOf(scope, controller.signal, new Error('refused'), OPENING)).toBe('error')
  })

  it('reads the stream writer ending from the abort reason and the error class', () => {
    // The same input the chat opening branch calls an error is a guardrail
    // termination on the stream writer, which never consulted the facts.
    const scope = scopeWithFacts(allowFacts)
    const controller = new AbortController()
    controller.abort('guardrail')
    expect(requestOutcomeOf(scope, controller.signal, new Error('aborted'), STREAM)).toBe('guardrail')
  })

  it('leaves a buffered ChunkAbort as error where the route never read the error class', () => {
    // The buffered chat path and the Messages catch saw the guardrail's own
    // abort through the reason; a bare ChunkAbort stayed an error there.
    const scope = scopeWithFacts(allowFacts)
    const abort = new ChunkAbort('content-guard', 'the response was blocked')
    expect(requestOutcomeOf(scope, undefined, abort, MESSAGES)).toBe('error')
    expect(requestOutcomeOf(scope, undefined, abort, DISPATCH)).toBe('error')
  })

  it('keeps a client abort when the facts also say block and the caller does not read them', () => {
    // The stream writer and the chat dispatch branch settled from the signal,
    // so a disconnect that raced a block fact stayed `aborted`.
    const scope = scopeWithFacts(blockFacts)
    const controller = new AbortController()
    controller.abort('client')
    const abort = new ChunkAbort('content-guard', 'the response was blocked')
    expect(requestOutcomeOf(scope, controller.signal, abort, STREAM)).toBe('aborted')
    expect(requestOutcomeOf(scope, controller.signal, abort, DISPATCH)).toBe('aborted')
  })
})
