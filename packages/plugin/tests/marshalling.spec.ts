import { describe, expect, it } from 'vitest'
import {
  BOUNDARY_PROTOCOL,
  BOUNDARY_VERSION,
  decodeEnvelope,
  encodeRequestView,
  parseDecision,
} from '@aifudogs/gateway-plugin'
import type { Tier2RequestView } from '@aifudogs/gateway-plugin'

const view: Tier2RequestView = {
  requestId: 'req-1',
  tenant: 'acme',
  model: 'mock-chat',
  phase: 'route',
  principal: { tenant: 'acme', roles: ['admin'] },
  body: { messages: [{ role: 'user', content: 'hi' }] },
}

describe('the tier 2 boundary', () => {
  it('round-trips a request view through the envelope', () => {
    const envelope = decodeEnvelope(encodeRequestView(view))
    expect(envelope).not.toBeNull()
    expect(envelope?.protocol).toBe(BOUNDARY_PROTOCOL)
    expect(envelope?.version).toBe(BOUNDARY_VERSION)
    expect(envelope?.payload).toEqual(view)
  })

  it('parses the four closed decisions', () => {
    const decisions = [
      { action: 'allow' },
      { action: 'block', reason: 'policy' },
      { action: 'redact', field: 'messages.0.content', value: '***' },
      { action: 'error', code: 'boom', message: 'exploded' },
    ]
    for (const decision of decisions) {
      const envelope = { protocol: BOUNDARY_PROTOCOL, version: BOUNDARY_VERSION, payload: decision }
      expect(parseDecision(JSON.stringify(envelope))).toEqual(decision)
    }
  })

  it('never throws on malformed input', () => {
    const garbage = [
      '',
      '{',
      'null',
      '42',
      '"hello"',
      '{"protocol":"aifudogs.tier2"}',
      '{"protocol":"aifudogs.tier2","version":2,"payload":{}}',
      '{"protocol":"other","version":1,"payload":{}}',
      '{"protocol":"aifudogs.tier2","version":1,"payload":"nope"}',
      '{"protocol":"aifudogs.tier2","version":1,"payload":{"action":"explode"}}',
    ]
    for (const input of garbage) {
      expect(() => parseDecision(input)).not.toThrow()
    }
  })

  it('treats malformed input as an error, never as allow', () => {
    const garbage = [
      '',
      '{',
      'null',
      '{"protocol":"aifudogs.tier2","version":1,"payload":{"action":"explode"}}',
    ]
    for (const input of garbage) {
      const decision = parseDecision(input)
      expect(decision.action).not.toBe('allow')
      expect(decision.action).toBe('error')
    }
  })

  it('rejects envelopes over the byte budget', () => {
    const big = JSON.stringify({ protocol: BOUNDARY_PROTOCOL, version: BOUNDARY_VERSION, payload: { filler: 'x'.repeat(70_000) } })
    expect(decodeEnvelope(big)).toBeNull()
  })

  it('survives a deterministic fuzz corpus without crashing and never allows', () => {
    // A small, reproducible pseudo-random byte generator. The boundary must
    // treat every one of these inputs as a closed failure, not an allow, and
    // never throw.
    let seed = 0x5eed1234
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed
    }
    const corpus: Uint8Array[] = []
    for (let round = 0; round < 400; round++) {
      const length = next() % 256
      const bytes = new Uint8Array(length)
      for (let index = 0; index < length; index++) bytes[index] = next() % 256
      corpus.push(bytes)
    }
    for (const bytes of corpus) {
      let decision: ReturnType<typeof parseDecision>
      expect(() => {
        decision = parseDecision(bytes)
      }).not.toThrow()
      if (decision!.action === 'allow') {
        // Allow is only legal for a byte-exact, correctly-signed allow decision,
        // which a random corpus cannot produce — but if one slips through the
        // assertion tells us the boundary opened.
        expect(decision!.action).not.toBe('allow')
      }
    }
  })
})
