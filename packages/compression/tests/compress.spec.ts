// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@aifudogs/gateway-core'
import { estimateTextTokens } from '@aifudogs/gateway-core'
import { compressMessages, contentTypeOf, estimateTokens, resolveProfile } from '../src/index.ts'

const liveProfile = (overrides: Parameters<typeof resolveProfile>[0] = {}) =>
  resolveProfile({ minTokens: 1, minSavings: 0, ...overrides })

function user(content: string): ChatMessage {
  return { role: 'user', content }
}

describe('compression stage 1', () => {
  it('never touches the system prompt or an older turn', () => {
    const system = 'You must always answer in JSON. Never invent facts.'
    const older = 'x'.repeat(4_000)
    const live = JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ id: index, status: 'ok' })))
    const { messages, result } = compressMessages(
      [{ role: 'system', content: system }, { role: 'assistant', content: older }, user(live)],
      { profile: liveProfile() },
    )
    expect(result.applied).toBe(true)
    expect(messages[0]?.content).toBe(system)
    expect(messages[1]?.content).toBe(older)
    expect(messages[2]?.content).not.toBe(live)
    expect(result.instructionSurvival).toBe(1)
  })

  it('prunes a JSON array but keeps the error item and a parseable marker', () => {
    const payload = JSON.stringify(
      Array.from({ length: 80 }, (_, index) => ({
        id: index,
        status: 'ok',
        message: index === 61 ? 'fatal: upstream reset' : `result ${index}`,
      })),
    )
    const { messages, result } = compressMessages([user(payload)], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(result.contentType).toBe('json')
    const parsed = JSON.parse(messages[0]!.content) as Array<Record<string, unknown>>
    expect(parsed.length).toBeLessThan(80)
    expect(JSON.stringify(parsed)).toContain('fatal: upstream reset')
    expect(parsed.some(item => '__aifudogs_omitted__' in item)).toBe(true)
  })

  it('keeps log errors and stack traces, and elides the info lines', () => {
    const lines = Array.from({ length: 120 }, (_, index) => `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}Z INFO request ${index} ok`)
    lines.splice(70, 0, '2026-01-01T00:01:10Z ERROR fatal: database unavailable', '    at connect (db.ts:42:7)', '    at main (index.ts:10:3)')
    const { messages, result } = compressMessages([user(lines.join('\n'))], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(result.contentType).toBe('log')
    const compressed = messages[0]!.content
    expect(compressed).toContain('ERROR fatal: database unavailable')
    expect(compressed).toContain('at connect (db.ts:42:7)')
    expect(compressed).toContain('[aifudogs: omitted')
    expect(compressed.length).toBeLessThan(lines.join('\n').length)
  })

  it('drops exact duplicate lines from plain text', () => {
    const repeated = 'This repeated instruction line is long enough to deduplicate safely.'
    const content = Array.from({ length: 20 }, () => repeated).join('\n')
    const { messages, result } = compressMessages([user(content)], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(result.contentType).toBe('text')
    expect(messages[0]!.content.split(repeated).length - 1).toBe(1)
  })

  it('leaves code unchanged', () => {
    const content = [
      "import { readFile } from 'node:fs/promises'",
      'export async function load(path: string): Promise<string> {',
      '  const value = await readFile(path, "utf8")',
      '  return value',
      '}',
    ].join('\n')
    const { messages, result } = compressMessages([user(content)], { profile: liveProfile() })
    expect(result.applied).toBe(false)
    expect(result.contentType).toBe('code')
    expect(messages[0]!.content).toBe(content)
  })

  it('does nothing below the token floor', () => {
    const content = 'x'.repeat(100)
    const { messages, result } = compressMessages([user(content)], { profile: resolveProfile({ minTokens: 1_000 }) })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('below-min-tokens')
    expect(messages[0]!.content).toBe(content)
  })

  it('does nothing when the last message is not in the live zone', () => {
    const { result } = compressMessages([user('x'.repeat(2_000)), { role: 'assistant', content: 'ok' }], {
      profile: liveProfile(),
    })
    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no-live-zone')
  })

  it('compresses text parts and leaves image parts intact', () => {
    const repeated = 'A repeated tool result line that is long enough to deduplicate.'
    const message: ChatMessage = {
      role: 'user',
      content: '',
      parts: [
        { type: 'text', text: Array.from({ length: 10 }, () => repeated).join('\n') },
        { type: 'image_url', imageUrl: { url: 'https://example.test/a.png' } },
      ],
    }
    const { messages, result } = compressMessages([message], { profile: liveProfile() })
    expect(result.applied).toBe(true)
    expect(messages[0]!.parts?.[1]).toEqual({ type: 'image_url', imageUrl: { url: 'https://example.test/a.png' } })
    expect(messages[0]!.content).toContain('A repeated tool result line')
  })

  it('refuses to opt out of the live-zone rule (D-C05-9)', () => {
    expect(() => resolveProfile({ liveZoneOnly: false, minTokens: 1, minSavings: 0 }))
      .toThrow(/D-C05-9/)
  })

  it('routes content types deterministically', () => {
    expect(contentTypeOf('{"a":1}')).toBe('json')
    expect(contentTypeOf('2026-01-01T00:00:00Z ERROR boom\n2026-01-01T00:00:01Z INFO ok\n2026-01-01T00:00:02Z WARN slow\n2026-01-01T00:00:03Z INFO ok')).toBe('log')
    expect(contentTypeOf("import x from 'y'\nfunction f() {\n  return 1\n}")).toBe('code')
    expect(contentTypeOf('a normal sentence about the weather')).toBe('text')
  })
})

describe('compression profile', () => {
  it('refuses stages and options this cycle does not implement', () => {
    expect(() => resolveProfile({ stage: 'learned' })).toThrow(/stage "learned" is not implemented/)
    expect(() => resolveProfile({ stage: 'safety-aware' })).toThrow(/not implemented/)
    expect(() => resolveProfile({ order: 'after-prefix-hash' })).toThrow(/after-prefix-hash/)
    expect(() => resolveProfile({ sharedCacheEligible: true })).toThrow(/sharedCacheEligible/)
    expect(() => resolveProfile({ liveZoneOnly: false })).toThrow(/liveZoneOnly.*D-C05-9/)
  })

  it('still accepts stage off (serve.ts decides whether to register)', () => {
    expect(resolveProfile({ stage: 'off' }).stage).toBe('off')
  })

  it('validates numeric bounds', () => {
    expect(() => resolveProfile({ rate: 0 })).toThrow(/rate/)
    expect(() => resolveProfile({ rate: 2 })).toThrow(/rate/)
    expect(() => resolveProfile({ minTokens: -1 })).toThrow(/minTokens/)
    expect(() => resolveProfile({ minSavings: 2 })).toThrow(/minSavings/)
  })
})

describe('CJK-aware token estimate', () => {
  it('counts CJK characters 1:1 and agrees with the ledger estimate', () => {
    // Before the fix: Math.ceil('你好世界'.length / 4) === 1 in the compressor,
    // while the ledger counts the four CJK characters 1:1 === 4.
    expect(estimateTextTokens('你好世界')).toBe(4)
    expect(estimateTokens('你好世界')).toBe(4)
    expect(estimateTokens('你好世界')).toBe(estimateTextTokens('你好世界'))
  })

  it('keeps the ASCII four-characters-per-token parity', () => {
    // 'hello' -> ceil(5 / 4) === 2 for both estimators.
    expect(estimateTokens('hello')).toBe(2)
    expect(estimateTokens('hello')).toBe(estimateTextTokens('hello'))
  })

  it('feeds the CJK-aware count through the compressor default estimator', () => {
    // No injected countTokens: the compressor's default is the estimator under test.
    const { result } = compressMessages([user('你好世界')], { profile: liveProfile() })
    expect(result.tokensBefore).toBe(estimateTextTokens('你好世界'))
    expect(result.tokensBefore).toBe(4)
  })
})

/**
 * gate: the "four characters per token" arithmetic and the CJK range have a
 * single home. The scan is scoped to `src/` files and the character-length
 * estimator (a line with both `Math.ceil(` and `.length`), so the accumulator's
 * separate `outputChars / 4` estimate in `core/src/usage.ts` — a different
 * estimator, owned by a different workstream — is not a false positive.
 */
describe('token estimator source scan', () => {
  const gatewayRoot = fileURLToPath(new URL('../../', import.meta.url))

  function sourceFiles(dir: string, prefix = ''): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'lib', 'dist', 'tests'].includes(entry.name)) continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        out.push(...sourceFiles(join(dir, entry.name), rel))
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && rel.includes('/src/')) {
        out.push(rel)
      }
    }
    return out
  }

  it('keeps estimator arithmetic only in core/src/estimate.ts', () => {
    const cjkRange = /\\u3000-\\u9fff/
    const offenders = sourceFiles(gatewayRoot).filter((file) => {
      const text = readFileSync(join(gatewayRoot, file), 'utf8')
      const hasCjkRange = cjkRange.test(text)
      const hasCharLengthCeil = text.split('\n').some(line => line.includes('Math.ceil(') && line.includes('.length'))
      return hasCjkRange || hasCharLengthCeil
    })
    expect(offenders.sort()).toEqual(['core/src/estimate.ts'])
  })
})
