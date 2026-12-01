// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { estimateTokens } from '@aifudogs/gateway-core'
import { encode as encodeCl100k } from 'gpt-tokenizer/encoding/cl100k_base'
import { encode as encodeO200k } from 'gpt-tokenizer/encoding/o200k_base'
import { createSyncTokenizer } from '../src/index.ts'

const ASCII = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.'
const CJK = '这是一个用于测试的中文句子，用来验证CJK字符按一比一计数，而不是按四个字符一个token。'
const MIXED = `hello ${CJK} world 12345`

describe('createSyncTokenizer — heuristic', () => {
  it('defaults to heuristic and is synchronous', () => {
    const counter = createSyncTokenizer()
    expect(counter.source).toBe('heuristic')
    expect(typeof counter.count(ASCII)).toBe('number')
  })

  it('matches core.estimateTokens for empty, ASCII, CJK and mixed text', () => {
    const counter = createSyncTokenizer({ mode: 'heuristic' })
    expect(counter.source).toBe('heuristic')
    for (const text of ['', ASCII, CJK, MIXED]) {
      expect(counter.count(text)).toBe(estimateTokens(text))
    }
  })

  it('keeps the CJK 1:1 versus non-CJK ceil(chars/4) behaviour', () => {
    const counter = createSyncTokenizer()
    expect(counter.count('一二三四')).toBe(4)
    expect(counter.count('abcd')).toBe(1)
    expect(counter.count('abcde')).toBe(2)
  })
})

describe('createSyncTokenizer — local', () => {
  it('defaults to o200k_base and counts encoder.encode(text).length', () => {
    const counter = createSyncTokenizer({ mode: 'local' })
    expect(counter.source).toBe('local')
    for (const text of ['', ASCII, CJK, MIXED]) {
      expect(counter.count(text)).toBe(encodeO200k(text).length)
    }
  })

  it('honours an explicit o200k_base encoding', () => {
    const counter = createSyncTokenizer({ mode: 'local', local: { encoding: 'o200k_base' } })
    expect(counter.count(ASCII)).toBe(encodeO200k(ASCII).length)
    expect(counter.count(CJK)).toBe(encodeO200k(CJK).length)
  })

  it('honours the cl100k_base encoding', () => {
    const counter = createSyncTokenizer({ mode: 'local', local: { encoding: 'cl100k_base' } })
    expect(counter.count(ASCII)).toBe(encodeCl100k(ASCII).length)
    expect(counter.count(CJK)).toBe(encodeCl100k(CJK).length)
    expect(counter.count(MIXED)).toBe(encodeCl100k(MIXED).length)
  })

  it('the two encodings are independently selectable', () => {
    const o200k = createSyncTokenizer({ mode: 'local', local: { encoding: 'o200k_base' } })
    const cl100k = createSyncTokenizer({ mode: 'local', local: { encoding: 'cl100k_base' } })
    expect(cl100k.count(MIXED)).toBe(encodeCl100k(MIXED).length)
    expect(o200k.count(MIXED)).toBe(encodeO200k(MIXED).length)
  })
})

describe('createSyncTokenizer — provider', () => {
  it('throws a RangeError naming tokenizer.provider and explaining it is interface-only', () => {
    const factory = (): unknown => createSyncTokenizer({ mode: 'provider' })
    expect(factory).toThrowError(RangeError)
    expect(factory).toThrowError(/tokenizer\.provider/)
    expect(factory).toThrowError(/interface-only/)
  })
})
