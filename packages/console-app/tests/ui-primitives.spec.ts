// SPDX-License-Identifier: Apache-2.0
/**
 * gate: the UI primitives are used and every class resolves.
 *
 * Four raw `<pre className="snippet">` blocks bypassed the tokenised
 * `CodeBlock`; a `.snippet` rule did not exist. Three more classes had no rule
 * at all. The scans below forbid the raw markup coming back and fail when a
 * static `className` names a class `console.css` does not style.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
const src = join(root, 'src')
const css = readFileSync(join(src, 'styles/console.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* sources(full)
    } else if (/\.tsx?$/.test(entry)) {
      yield full
    }
  }
}

/** Every class token `console.css` styles. */
const defined = new Set([...css.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map(match => match[1]!))

/** The tokens of a `className` string literal. */
function tokens(value: string): readonly string[] {
  return value.split(/\s+/).filter(token => /^[A-Za-z][\w-]*$/.test(token))
}

/** The end of a brace-delimited expression that starts at `open`. */
function closeOf(source: string, open: number): number {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** The static class tokens of one source file. */
function staticTokens(source: string): readonly string[] {
  const found: string[] = []
  for (const match of source.matchAll(/className="([^"]*)"/g)) found.push(...tokens(match[1]!))
  for (const match of source.matchAll(/className=\{'([^']*)'\}/g)) found.push(...tokens(match[1]!))
  for (const match of source.matchAll(/className=\{/g)) {
    const open = match.index! + match[0].length - 1
    const end = closeOf(source, open)
    if (end < 0) continue
    const expression = source.slice(open + 1, end)
    // A template literal is dynamic (a class name plus a value): allowlisted.
    if (expression.trimStart().startsWith('`')) continue
    for (const quoted of expression.matchAll(/'([^']*)'/g)) {
      if (/^[\s\w-]*$/.test(quoted[1]!)) found.push(...tokens(quoted[1]!))
    }
  }
  return found
}

describe('the UI primitives and their classes', () => {
  it('keeps every code block on CodeBlock', () => {
    const offenders: string[] = []
    for (const file of sources(src)) {
      if (file.endsWith(join('components', 'ui', 'CodeBlock.tsx'))) continue
      if (readFileSync(file, 'utf8').includes('<pre')) offenders.push(file.slice(root.length))
    }
    expect(offenders).toEqual([])
  })

  it('has no `.snippet` class left in the source', () => {
    const offenders: string[] = []
    for (const file of sources(src)) {
      const source = readFileSync(file, 'utf8')
      if (source.includes('className="snippet"') || source.includes("'snippet'")) offenders.push(file.slice(root.length))
    }
    expect(offenders).toEqual([])
  })

  it('keeps spacer markup on SectionSpacer', () => {
    const offenders: string[] = []
    for (const file of sources(src)) {
      if (file.endsWith(join('components', 'ui', 'SectionSpacer.tsx'))) continue
      if (/<div style=\{\{ height: 'var\(--afd-s/.test(readFileSync(file, 'utf8'))) offenders.push(file.slice(root.length))
    }
    expect(offenders).toEqual([])
  })

  it('resolves every static class token to a console.css rule', () => {
    const missing: string[] = []
    const seen = new Set<string>()
    for (const file of sources(src)) {
      for (const token of staticTokens(readFileSync(file, 'utf8'))) {
        seen.add(token)
        if (!defined.has(token)) missing.push(`${token} (${file.slice(root.length)})`)
      }
    }
    // The scan is not vacuous: the screens use most of the sheet.
    expect(seen.size).toBeGreaterThan(150)
    expect(missing).toEqual([])
  })

  it('defines the split and picker slots the screens name', () => {
    for (const selector of ['.org-split__tree', '.org-split__detail', '.picker__row', '.code-block']) {
      expect(defined.has(selector.slice(1)), selector).toBe(true)
    }
  })
})
