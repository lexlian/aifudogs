// SPDX-License-Identifier: Apache-2.0
/**
 * Evidence writer for the console E2E suite.
 *
 * Every spec process gets one UTC-stamped directory under
 * `AIFUDOGS_E2E_REPORT` (default `data/console-e2e`). `appendCase` streams each
 * case to `cases.jsonl` as it finishes, so a crash keeps the evidence gathered
 * so far; `writeReport` writes the final `run.json` and `run.md`.
 */

import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One assertion's evidence. */
export interface CaseResult {
  readonly name: string
  readonly passed: boolean
  readonly detail: string
}

let directory: string | undefined

/** The stamped report directory for this process. */
function reportDirectory(): string {
  if (directory === undefined) {
    const base = process.env['AIFUDOGS_E2E_REPORT'] ?? 'data/console-e2e'
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    directory = join(base, stamp)
  }
  return directory
}

/** Append one case to the streamed evidence file. */
export async function appendCase(name: string, passed: boolean, detail: string): Promise<void> {
  const dir = reportDirectory()
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, 'cases.jsonl'), `${JSON.stringify({ name, passed, detail })}\n`, 'utf8')
}

/**
 * Write the final JSON and Markdown evidence.
 * @returns the two absolute-or-relative paths, as `{ json, md }`.
 */
export async function writeReport(results: readonly CaseResult[]): Promise<{ json: string; md: string }> {
  const dir = reportDirectory()
  await mkdir(dir, { recursive: true })
  const passed = results.filter(result => result.passed).length
  const stamp = dir.split('/').at(-1) ?? ''
  const json = join(dir, 'run.json')
  const md = join(dir, 'run.md')
  await writeFile(json, `${JSON.stringify({
    stamp,
    generatedAt: new Date().toISOString(),
    total: results.length,
    passed,
    cases: results,
  }, null, 2)}\n`, 'utf8')
  const lines = [
    `# Console E2E report — ${stamp}`,
    '',
    `- Cases: ${results.length}`,
    `- Passed: ${passed}`,
    `- Failed: ${results.length - passed}`,
    '',
    '| Case | Result | Detail |',
    '| --- | --- | --- |',
    ...results.map(result => `| ${result.name.replace(/\|/g, '\\|')} | ${result.passed ? 'pass' : 'FAIL'} | ${result.detail.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`),
    '',
  ]
  await writeFile(md, lines.join('\n'), 'utf8')
  return { json, md }
}
