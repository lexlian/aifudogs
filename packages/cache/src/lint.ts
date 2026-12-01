// SPDX-License-Identifier: Apache-2.0
/**
 * The prefix-discipline linter.
 *
 * The most common cause of a near-zero prompt-cache hit rate is one volatile
 * byte in the stable prefix — a timestamp, a UUID, a request id. The provider
 * hashes the prefix, so a changed byte invalidates everything after it.
 *
 * This linter reports the **exact span** of each volatile token in the stable
 * region, with a line and column, so the offending prompt line is obvious.
 */

import type { PrefixSegmentation } from './prefix.ts'

/** A class of volatile token. */
export type VolatileKind = 'timestamp' | 'date' | 'uuid' | 'request-id' | 'epoch-ms' | 'long-hex'

/** One finding. */
export interface LintFinding {
  /** What kind of volatile token it is. */
  readonly kind: VolatileKind
  /** The matched text. */
  readonly text: string
  /** The 0-based start offset in the stable text. */
  readonly start: number
  /** The 0-based end offset (exclusive). */
  readonly end: number
  /** The 1-based line. */
  readonly line: number
  /** The 1-based column. */
  readonly column: number
  /** A human-readable explanation. */
  readonly message: string
}

/** The patterns, in a fixed order so findings are deterministic. */
const PATTERNS: ReadonlyArray<{ kind: VolatileKind; pattern: RegExp; message: string }> = [
  {
    kind: 'timestamp',
    pattern: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/g,
    message: 'an ISO timestamp changes on every request and invalidates the prefix',
  },
  {
    kind: 'date',
    pattern: /\b\d{4}-\d{2}-\d{2}\b/g,
    message: 'a date in the stable prefix changes daily and invalidates the cache',
  },
  {
    kind: 'uuid',
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    message: 'a UUID in the stable prefix is per-request and cannot be cached',
  },
  {
    kind: 'request-id',
    pattern: /\b(?:req|chatcmpl|msg|run|trace|span)[_-][A-Za-z0-9_-]{6,}\b/gi,
    message: 'a request/span id in the stable prefix is unique per request',
  },
  {
    kind: 'epoch-ms',
    pattern: /\b1[6-9]\d{11}\b/g,
    message: 'an epoch-millisecond timestamp changes on every request',
  },
  {
    kind: 'long-hex',
    pattern: /\b[0-9a-f]{24,}\b/gi,
    message: 'a long hex digest is usually a nonce and defeats the prefix cache',
  },
]

/** Compute line and column for an offset. */
function position(text: string, offset: number): { line: number; column: number } {
  let line = 1
  let lineStart = 0
  for (let index = 0; index < offset; index++) {
    if (text.charCodeAt(index) === 0x0a) {
      line++
      lineStart = index + 1
    }
  }
  return { line, column: offset - lineStart + 1 }
}

/**
 * Lint a stable prefix for volatile tokens.
 * @param text - the stable prefix.
 * @returns the findings, sorted by offset.
 */
export function lintPrefix(text: string): LintFinding[] {
  const findings: LintFinding[] = []
  for (const { kind, pattern, message } of PATTERNS) {
    // A fresh matcher per call keeps the shared regex stateless.
    const matcher = new RegExp(pattern.source, pattern.flags)
    for (const match of text.matchAll(matcher)) {
      const start = match.index ?? 0
      const end = start + match[0].length
      findings.push({
        kind,
        text: match[0],
        start,
        end,
        ...position(text, start),
        message,
      })
    }
  }
  return findings.sort((left, right) => left.start - right.start)
}

/**
 * Lint only the stable region of a segmentation.
 * @param segmentation - the split.
 * @returns the findings.
 */
export function lintSegmentation(segmentation: PrefixSegmentation): LintFinding[] {
  return lintPrefix(segmentation.stableText)
}

/**
 * Render findings as the operator-facing report.
 * @param findings - the findings.
 * @returns one line per finding.
 */
export function formatFindings(findings: readonly LintFinding[]): string {
  if (findings.length === 0) return 'no volatile tokens in the stable prefix'
  return findings
    .map(finding => `${finding.line}:${finding.column} ${finding.kind} "${finding.text}" — ${finding.message}`)
    .join('\n')
}
