// SPDX-License-Identifier: Apache-2.0
/**
 * Observability reads for the console E2E suite: the data plane's Prometheus
 * scrape and the append-only usage ledger in the spec's own dataDir.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Stack } from './stack.ts'

/** GET /metrics from the gateway, verbatim. */
export async function readMetrics(stack: Stack): Promise<string> {
  const response = await fetch(`${stack.gateway}/metrics`, { headers: { accept: 'text/plain' } })
  const text = await response.text()
  if (!response.ok) throw new Error(`the metrics scrape failed: HTTP ${response.status} ${text.slice(0, 400)}`)
  return text
}

/**
 * Parse `usage.jsonl` safely: a missing ledger is empty, and a torn line is
 * skipped rather than failing the whole read.
 */
export async function readLedger(stack: Stack): Promise<readonly any[]> {
  let raw: string
  try {
    raw = await readFile(join(stack.directory, 'usage.jsonl'), 'utf8')
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ENOENT') return []
    throw error
  }
  const rows: any[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      rows.push(JSON.parse(line))
    } catch {
      // A partial append is not a ledger row.
    }
  }
  return rows
}
