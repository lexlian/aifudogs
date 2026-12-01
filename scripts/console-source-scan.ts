// SPDX-License-Identifier: Apache-2.0
/**
 * Source scans for the console contract gate.
 *
 * Kept dependency-free and separate from `verify-console-contract.ts` so the
 * same scan is exercised by both the CLI gate and a unit spec.
 */

/** Remove block and line comments, without touching `//` inside a URL string. */
export function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/** Every `/admin/api/admin/…` string literal in a source file. */
export function rawAdminPathLiterals(source: string): string[] {
  const found: string[] = []
  for (const match of stripComments(source).matchAll(/['"`](\/admin\/api\/admin\/[^'"`]*)['"`]/g)) {
    if (match[1] !== undefined) found.push(match[1])
  }
  return found
}

/** Raw admin-path literals that are neither an `OPERATIONS.*` reference nor allowlisted. */
export function disallowedAdminLiterals(source: string, allowed: readonly string[]): string[] {
  return rawAdminPathLiterals(source).filter(path => !allowed.includes(path))
}
