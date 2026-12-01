// SPDX-License-Identifier: Apache-2.0
/**
 * Deterministic content-type detection (stage 1, D-C05-8).
 *
 * The router is deliberately small and explainable: JSON, logs, code, text.
 * A learned router (Headroom's ContentRouter uses the same four-way split) is
 * stage 2 work; stage 1 must be predictable enough to run on every request and
 * to explain in a ledger row.
 */

import type { CompressionContentType } from './types.ts'

/** Error/exception/stack markers that must survive elision. */
export const SIGNAL_PATTERN = new RegExp(
  String.raw`\b(?:error|fatal|exception|fail(?:ed|ure)?|panic|critical`
  + String.raw`|warn(?:ing)?|denied|timeout|stack(?:\s*trace)?|caused by)\b`,
  'i',
)

/** A stack-frame or traceback continuation. */
export const STACK_PATTERN = /^\s*(?:at\s+\S+|Caused by:|Traceback\b|File\s+")/i

/** A line that looks like a log record. */
const LOG_PATTERN = new RegExp(
  String.raw`(?:^|\s)(?:\[?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\]?\b`
  + String.raw`|(?:level|severity)\s*=\s*(?:trace|debug|info|warn|warning|error|fatal|critical)\b`
  + String.raw`|\[\d{4}-\d{2}-\d{2}[T ])`,
  'i',
)

/** A line that looks like source code. */
const CODE_PATTERN = new RegExp(
  String.raw`^\s*(?:import\s|from\s+\S+\s+import\s|def\s|class\s|function\s|const\s|let\s|var\s`
  + String.raw`|return\s|if\s*\(|for\s*\(|while\s*\(|public\s|private\s|protected\s|package\s`
  + String.raw`|#include\b|using\s+namespace\b|func\s)`,
)

/**
 * Test whether the text is a JSON document.
 * @param text - the candidate.
 * @returns whether `JSON.parse` accepts it.
 */
export function isJson(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

/**
 * Test whether the text is predominantly log output.
 * @param text - the candidate.
 * @returns whether at least half of the non-empty lines look like log records.
 */
export function isLog(text: string): boolean {
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  if (lines.length < 4) return false
  const matches = lines.filter(line => LOG_PATTERN.test(line) || STACK_PATTERN.test(line)).length
  return matches / lines.length >= 0.5
}

/**
 * Test whether the text is predominantly source code.
 *
 * Code is load-bearing token for token; stage 1 skips it rather than guessing
 * which braces and identifiers matter. A fenced block lowers the threshold
 * because the fence itself is a strong signal.
 * @param text - the candidate.
 * @returns whether the text should be treated as code.
 */
export function isCode(text: string): boolean {
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  if (lines.length < 3) return false
  const codeLines = lines.filter(line => CODE_PATTERN.test(line) || /[{};]\s*$/.test(line)).length
  const density = codeLines / lines.length
  return text.includes('```') ? density >= 0.2 : density >= 0.45
}

/**
 * Route the text to its deterministic content type.
 * @param text - the candidate.
 * @returns the content type.
 */
export function contentTypeOf(text: string): CompressionContentType {
  if (text.trim().length === 0) return 'none'
  if (isJson(text)) return 'json'
  if (isLog(text)) return 'log'
  if (isCode(text)) return 'code'
  return 'text'
}
