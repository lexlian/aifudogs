// SPDX-License-Identifier: Apache-2.0
/**
 * The prompt corpus for the perf traffic utility (D-PERF-2).
 *
 * A load run that sends one prompt measures one prompt: one token count, one
 * length, one guardrail outcome. The corpus replaces the single built-in
 * template with a **seeded, deterministic population** of real prompts, so the
 * run measures a distribution instead of a point.
 *
 * The source is a CSV with the columns `act,prompt,for_devs,type,contributor`
 * (the "Awesome ChatGPT Prompts" shape). It is parsed **here**, with no
 * dependency: the repo adds no runtime dependencies for a test utility, and a
 * CSV with quoted newlines needs a real parser rather than a `split(',')`.
 *
 * Two properties matter more than the format:
 *
 * 1. **Determinism.** The same `--seed` selects the same corpus entries in the
 *    same order. The selection is a seeded shuffle, not a random draw, so a
 *    plan is reproducible and a baseline stays comparable.
 * 2. **The nonce stays out of the corpus.** Uniqueness is the nonce's job
 *    (`tests/perf/lib/scenarios.ts`); the corpus supplies *diversity*. Keeping
 *    them separate is what lets a plan be both varied and reproducible.
 *
 * A CSV is loaded, never vendored: the file is deployment material, so it lives
 * outside the repository and the path is an explicit input. A missing or
 * malformed file is a **named failure**, never a silent fallback to a
 * one-prompt run (AP8).
 */

/** The columns the loader reads from a corpus CSV. */
export interface CorpusRow {
  /** The persona or title of the prompt. */
  readonly act: string
  /** The prompt text itself. */
  readonly prompt: string
  /** Whether the corpus marks the prompt as developer-oriented. */
  readonly forDevs: boolean
  /** The corpus's own kind: `TEXT`, `STRUCTURED` or `IMAGE`. */
  readonly type: string
  /** The corpus's contributor attribution. */
  readonly contributor: string
}

/** One corpus entry after selection, with its measured size. */
export interface CorpusEntry extends CorpusRow {
  /** The prompt's index in the source file, for a stable identity. */
  readonly index: number
  /** The estimated tokens in the prompt, by the gateway's own heuristic. */
  readonly tokens: number
}

/** A length band a corpus entry belongs to. */
export type CorpusBand = 'short' | 'medium' | 'long'

/** The band boundaries, in estimated tokens. */
export const CORPUS_BAND_BOUNDS = { short: 256, long: 1024 } as const

/** The estimated tokens per character, matching the gateway's heuristic. */
const CHARS_PER_TOKEN = 4

/**
 * The gateway's deterministic token heuristic, restated here.
 *
 * The corpus module must not depend on the gateway package (the perf harness
 * is standalone and runs before a gateway is even built), so the 4:1 ratio is
 * restated rather than imported. The gateway counts CJK characters one to one
 * (`core/src/estimate.ts:23-29`); the corpus is English, so the plain ratio is
 * accurate enough for *banding* — and the band is a heuristic by definition.
 * @param text - the text to measure.
 * @returns the estimated token count.
 */
export function estimateCorpusTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN))
}

/**
 * The band a prompt belongs to.
 *
 * `long` starts at the 1,024-token provider cache minimum, because a prompt
 * below it can never be a cacheable prefix — a band that stopped lower would
 * promise cache behaviour the provider cannot deliver.
 * @param tokens - the estimated token count.
 * @returns the band.
 */
export function corpusBand(tokens: number): CorpusBand {
  if (tokens < CORPUS_BAND_BOUNDS.short) return 'short'
  if (tokens < CORPUS_BAND_BOUNDS.long) return 'medium'
  return 'long'
}

/** Why a corpus file was refused. */
export type CorpusErrorCode =
  | 'not-found'
  | 'unreadable'
  | 'empty'
  | 'no-header'
  | 'missing-column'
  | 'no-prompts'

/** Raised when a corpus file cannot be used. */
export class CorpusError extends Error {
  /** The machine-readable cause. */
  readonly code: CorpusErrorCode

  /**
   * @param code - the machine-readable cause.
   * @param message - the human-readable explanation.
   */
  constructor(code: CorpusErrorCode, message: string) {
    super(message)
    this.name = 'CorpusError'
    this.code = code
  }
}

/**
 * Split one CSV line into fields, honouring quotes and escaped quotes.
 *
 * A quoted field may contain commas and newlines, so the scanner tracks
 * whether it is inside quotes rather than splitting on every comma.
 * @param line - the raw line (without its terminator).
 * @returns the fields.
 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!
    if (quoted) {
      if (character === '"') {
        if (line[index + 1] === '"') {
          current += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        current += character
      }
      continue
    }
    if (character === '"' && current.length === 0) {
      quoted = true
      continue
    }
    if (character === ',') {
      fields.push(current)
      current = ''
      continue
    }
    current += character
  }
  fields.push(current)
  return fields
}

/**
 * Parse a whole CSV document into rows.
 *
 * The parser handles quoted fields containing newlines by joining the physical
 * lines that belong to one logical record — the corpus's prompts contain
 * thousands of them.
 * @param text - the file contents.
 * @returns the rows, in file order, without the header.
 */
export function parseCorpusCsv(text: string): string[][] {
  const rows: string[][] = []
  let current: string[] = []
  let field = ''
  let quoted = false
  let index = 0
  let started = false

  const endField = (): void => {
    current.push(field)
    field = ''
  }
  const endRow = (): void => {
    endField()
    rows.push(current)
    current = []
    started = false
  }

  while (index < text.length) {
    const character = text[index]!
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        quoted = false
        index += 1
        continue
      }
      field += character
      index += 1
      continue
    }
    if (character === '"' && field.length === 0) {
      quoted = true
      started = true
      index += 1
      continue
    }
    if (character === ',') {
      endField()
      started = true
      index += 1
      continue
    }
    if (character === '\r') {
      index += 1
      continue
    }
    if (character === '\n') {
      if (started || field.length > 0 || current.length > 0) endRow()
      index += 1
      continue
    }
    field += character
    started = true
    index += 1
  }
  if (started || field.length > 0 || current.length > 0) endRow()
  return rows
}

/**
 * Parse a corpus CSV into typed rows.
 *
 * The header names the columns; a corpus that lacks a required column is
 * refused with a named error rather than read with empty values, because a
 * corpus with no prompts would silently degrade a load run into a constant one.
 * @param text - the file contents.
 * @returns the rows.
 * @throws {@link CorpusError} when the document has no usable header or no
 *   prompt-bearing rows.
 */
export function parseCorpus(text: string): CorpusRow[] {
  const records = parseCorpusCsv(text)
  if (records.length === 0) throw new CorpusError('empty', 'the corpus file is empty')
  const header = records[0]!.map(field => field.trim().toLowerCase())
  const indexOf = (name: string): number => header.indexOf(name)
  const actIndex = indexOf('act')
  const promptIndex = indexOf('prompt')
  if (actIndex < 0 || promptIndex < 0) {
    throw new CorpusError(
      'missing-column',
      `the corpus file needs an "act" and a "prompt" column (saw: ${header.join(', ')})`,
    )
  }
  const forDevsIndex = indexOf('for_devs')
  const typeIndex = indexOf('type')
  const contributorIndex = indexOf('contributor')

  const rows: CorpusRow[] = []
  for (const record of records.slice(1)) {
    const prompt = (record[promptIndex] ?? '').trim()
    if (prompt.length === 0) continue
    rows.push({
      act: (record[actIndex] ?? '').trim(),
      prompt,
      forDevs: (forDevsIndex >= 0 ? record[forDevsIndex] ?? '' : '').trim().toUpperCase() === 'TRUE',
      type: (typeIndex >= 0 ? record[typeIndex] ?? '' : '').trim().toUpperCase(),
      contributor: (contributorIndex >= 0 ? record[contributorIndex] ?? '' : '').trim(),
    })
  }
  if (rows.length === 0) {
    throw new CorpusError('no-prompts', 'the corpus file has no rows with a non-empty prompt')
  }
  return rows
}

/**
 * Select a seeded, deterministic subset of the corpus.
 *
 * The selection is a seeded **shuffle** rather than independent draws: every
 * selected entry is used once, so a run's prompt population is a spread over
 * the corpus instead of a random walk with a long tail (the round-robin
 * property xk6-sse uses over its corpus).
 * @param rows - the corpus rows.
 * @param seed - the master seed.
 * @param size - how many entries to select; more than the corpus selects all.
 * @returns the selected entries, in selection order.
 */
export function selectCorpus(rows: readonly CorpusRow[], seed: number, size: number): CorpusEntry[] {
  const measured = rows.map((row, index) => ({ ...row, index, tokens: estimateCorpusTokens(row.prompt) }))
  const shuffled = seededShuffle(measured, seed)
  const wanted = Math.max(1, Math.min(size, shuffled.length))
  return shuffled.slice(0, wanted)
}

/**
 * The seeded PRNG (mulberry32), the same generator the planner uses.
 *
 * Restated rather than imported so the corpus module stays standalone; the
 * algorithm and the seed derivation are identical, so a corpus selection is
 * reproducible from the seed alone.
 * @param seed - the seed.
 * @returns a function yielding values in [0, 1).
 */
function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/**
 * Shuffle a list with the seeded PRNG (Fisher-Yates).
 * @param items - the items to shuffle; the input is not mutated.
 * @param seed - the seed.
 * @returns the shuffled copy.
 */
export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const rng = makeRng(seed)
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1))
    const held = copy[index]!
    copy[index] = copy[swap]!
    copy[swap] = held
  }
  return copy
}

/**
 * Summarise a corpus for the run report.
 *
 * The report says which corpus ran and how big it was: a benchmark whose
 * prompt population is unknown is not comparable with another.
 * @param entries - the selected entries.
 * @returns the summary.
 */
export function summariseCorpus(entries: readonly CorpusEntry[]): {
  readonly count: number
  readonly bands: Readonly<Record<CorpusBand, number>>
  readonly minTokens: number
  readonly medianTokens: number
  readonly maxTokens: number
} {
  const bands: Record<CorpusBand, number> = { short: 0, medium: 0, long: 0 }
  const tokens = entries.map(entry => entry.tokens).sort((a, b) => a - b)
  for (const entry of entries) bands[corpusBand(entry.tokens)] += 1
  return {
    count: entries.length,
    bands,
    minTokens: tokens[0] ?? 0,
    medianTokens: tokens[Math.floor(tokens.length / 2)] ?? 0,
    maxTokens: tokens[tokens.length - 1] ?? 0,
  }
}
