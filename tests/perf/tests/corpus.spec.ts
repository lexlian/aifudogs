// SPDX-License-Identifier: Apache-2.0
/**
 * Tests for the prompt corpus loader (D-PERF-2).
 *
 * The corpus is the one part of the perf harness that reads untrusted bytes:
 * a CSV with quoted newlines, escaped quotes and commas inside fields. These
 * tests pin the parser against those cases, and pin the selection's
 * determinism — a plan that is not reproducible is not comparable.
 */

import { describe, expect, it } from 'vitest'

import {
  CorpusError,
  corpusBand,
  estimateCorpusTokens,
  parseCorpus,
  parseCorpusCsv,
  parseCsvLine,
  selectCorpus,
  seededShuffle,
  summariseCorpus,
  CORPUS_BAND_BOUNDS,
  type CorpusRow,
} from '../lib/corpus.ts'

const HEADER = 'act,prompt,for_devs,type,contributor'

function row(act: string, prompt: string, forDevs = 'FALSE', type = 'TEXT'): string {
  return `${act},"${prompt}",${forDevs},${type},someone`
}

describe('parseCsvLine', () => {
  it('splits plain fields on commas', () => {
    expect(parseCsvLine('a,b,c')).toEqual(['a', 'b', 'c'])
  })

  it('keeps commas inside a quoted field', () => {
    expect(parseCsvLine('a,"b,c",d')).toEqual(['a', 'b,c', 'd'])
  })

  it('unescapes a doubled quote inside a quoted field', () => {
    expect(parseCsvLine('a,"say ""hi""",c')).toEqual(['a', 'say "hi"', 'c'])
  })

  it('keeps an empty trailing field', () => {
    expect(parseCsvLine('a,b,')).toEqual(['a', 'b', ''])
  })
})

describe('parseCorpusCsv', () => {
  it('joins the physical lines of a quoted field that spans lines', () => {
    const text = `${HEADER}\n"Act","line one\nline two",FALSE,TEXT,x\n`
    const rows = parseCorpusCsv(text)
    expect(rows).toHaveLength(2)
    expect(rows[1]![1]).toBe('line one\nline two')
  })

  it('does not split a quoted field on an embedded comma', () => {
    const text = `${HEADER}\n"Act","a, b, c",FALSE,TEXT,x\n`
    const rows = parseCorpusCsv(text)
    expect(rows[1]![1]).toBe('a, b, c')
  })

  it('tolerates CRLF line endings', () => {
    const rows = parseCorpusCsv(`${HEADER}\r\n"Act","body",FALSE,TEXT,x\r\n`)
    expect(rows).toHaveLength(2)
    expect(rows[1]![1]).toBe('body')
  })
})

describe('parseCorpus', () => {
  it('reads the declared columns', () => {
    const rows = parseCorpus(`${HEADER}\n${row('Act', 'the body', 'TRUE', 'TEXT')}\n`)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({
      act: 'Act',
      prompt: 'the body',
      forDevs: true,
      type: 'TEXT',
      contributor: 'someone',
    })
  })

  it('accepts a corpus without the optional columns', () => {
    const rows = parseCorpus('act,prompt\nAct,the body\n')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.forDevs).toBe(false)
    expect(rows[0]!.type).toBe('')
  })

  it('skips rows with an empty prompt rather than recording a blank body', () => {
    const rows = parseCorpus(`${HEADER}\n${row('Act', '   ')}\n${row('Act', 'real')}\n`)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.prompt).toBe('real')
  })

  it('refuses a corpus with no prompt column by name', () => {
    expect(() => parseCorpus('act,body\nAct,text\n')).toThrow(CorpusError)
    try {
      parseCorpus('act,body\nAct,text\n')
    } catch (error) {
      expect((error as CorpusError).code).toBe('missing-column')
      expect((error as Error).message).toContain('prompt')
    }
  })

  it('refuses an empty corpus', () => {
    expect(() => parseCorpus('')).toThrow(CorpusError)
  })

  it('refuses a corpus whose rows are all blank prompts', () => {
    try {
      parseCorpus(`${HEADER}\n${row('Act', '')}\n`)
      expect.unreachable('an empty corpus must be refused')
    } catch (error) {
      expect((error as CorpusError).code).toBe('no-prompts')
    }
  })
})

describe('estimateCorpusTokens', () => {
  it('estimates four characters per token', () => {
    expect(estimateCorpusTokens('abcd')).toBe(1)
    expect(estimateCorpusTokens('a'.repeat(400))).toBe(100)
  })

  it('counts an empty text as zero and a short one as at least one', () => {
    expect(estimateCorpusTokens('')).toBe(0)
    expect(estimateCorpusTokens('a')).toBe(1)
  })
})

describe('corpusBand', () => {
  it('bands a prompt by its token count', () => {
    expect(corpusBand(10)).toBe('short')
    expect(corpusBand(CORPUS_BAND_BOUNDS.short - 1)).toBe('short')
    expect(corpusBand(CORPUS_BAND_BOUNDS.short)).toBe('medium')
    expect(corpusBand(CORPUS_BAND_BOUNDS.long - 1)).toBe('medium')
    expect(corpusBand(CORPUS_BAND_BOUNDS.long)).toBe('long')
  })

  it('starts the long band at the provider cache minimum', () => {
    // A prompt below the minimum can never be a cacheable prefix, so a band
    // that stopped lower would promise cache behaviour the provider cannot
    // deliver.
    expect(CORPUS_BAND_BOUNDS.long).toBe(1024)
  })
})

const rows: CorpusRow[] = Array.from({ length: 20 }, (_, index) => ({
  act: `Act ${index}`,
  prompt: `body ${index} ${'x'.repeat(index * 10)}`,
  forDevs: index % 2 === 0,
  type: 'TEXT',
  contributor: 'x',
}))

describe('selectCorpus', () => {
  it('selects the requested number of entries', () => {
    expect(selectCorpus(rows, 1, 5)).toHaveLength(5)
  })

  it('selects every entry when the size exceeds the corpus', () => {
    expect(selectCorpus(rows, 1, 100)).toHaveLength(rows.length)
  })

  it('is deterministic for a seed', () => {
    const first = selectCorpus(rows, 42, 8).map(entry => entry.index)
    const second = selectCorpus(rows, 42, 8).map(entry => entry.index)
    expect(second).toEqual(first)
  })

  it('differs for a different seed', () => {
    const first = selectCorpus(rows, 42, 8).map(entry => entry.index)
    const second = selectCorpus(rows, 43, 8).map(entry => entry.index)
    expect(second).not.toEqual(first)
  })

  it('never selects an entry twice', () => {
    const selected = selectCorpus(rows, 7, 20)
    expect(new Set(selected.map(entry => entry.index)).size).toBe(20)
  })

  it('measures each entry', () => {
    const selected = selectCorpus(rows, 1, 3)
    for (const entry of selected) {
      expect(entry.tokens).toBe(estimateCorpusTokens(entry.prompt))
    }
  })
})

describe('seededShuffle', () => {
  it('keeps every element', () => {
    const items = [1, 2, 3, 4, 5]
    expect([...seededShuffle(items, 3)].sort()).toEqual(items)
  })

  it('does not mutate its input', () => {
    const items = [1, 2, 3]
    seededShuffle(items, 3)
    expect(items).toEqual([1, 2, 3])
  })

  it('is deterministic for a seed', () => {
    expect(seededShuffle([1, 2, 3, 4, 5], 9)).toEqual(seededShuffle([1, 2, 3, 4, 5], 9))
  })
})

describe('summariseCorpus', () => {
  it('counts the bands and the token range', () => {
    const summary = summariseCorpus(selectCorpus(rows, 1, 20))
    expect(summary.count).toBe(20)
    expect(summary.bands.short + summary.bands.medium + summary.bands.long).toBe(20)
    expect(summary.minTokens).toBeLessThanOrEqual(summary.medianTokens)
    expect(summary.medianTokens).toBeLessThanOrEqual(summary.maxTokens)
  })
})
