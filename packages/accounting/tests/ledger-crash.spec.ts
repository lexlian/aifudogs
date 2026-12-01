// SPDX-License-Identifier: Apache-2.0
/**
 * T-ACC-01 — the append-only ledger across a crash.
 *
 * The ledger is the billing record; a crash must not turn a complete row into
 * an unreadable file, and it must not rewrite what was already written. Two
 * shapes are tested:
 *
 * 1. a **torn tail** — the last append was interrupted mid-line;
 * 2. a **SIGKILL** — a real child process writes concurrently and is killed.
 *
 * The current reader parses every line with `JSON.parse`, so a torn tail makes
 * `readAll()` throw. That is the finding this suite records; it is not fixed
 * in this round.
 *
 * NOTE: this package is midway through a refactor; its shape may still move.
 * The suite is executed in the last batch for that reason.
 */

import { execFile } from 'node:child_process'
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import { JsonlLedger } from '@aifudogs/gateway-accounting'

const run = promisify(execFile)

/** A complete ledger row. */
function record(requestId: string): LedgerRecord {
  return {
    requestId,
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-11T00:00:00.000Z',
    completedAt: '2026-11-11T00:00:01.000Z',
    durationMs: 1_000,
    costMicros: 1,
    attribution: { orgId: 'acme' },
  }
}

/** A fresh directory for one test. */
async function directory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'aifudogs-ledger-'))
}

describe('the append-only ledger across a crash', () => {
  it('tolerates a torn final line after a crash', async () => {
    const dir = await directory()
    const path = join(dir, 'usage.jsonl')
    const ledger = new JsonlLedger(path)
    await ledger.append(record('req-1'))
    // Simulate the interruption: a partial line, no trailing newline.
    await appendFile(path, '{"requestId":"torn-')
    await ledger.close()

    // The complete row is still the billing record; the torn tail is not a
    // reason to lose the ability to read the file.
    await expect(ledger.count()).resolves.toBe(1)
    const rows: LedgerRecord[] = []
    for await (const row of ledger.readAll()) rows.push(row)
    expect(rows.map(row => row.requestId)).toEqual(['req-1'])
  })

  it('keeps every complete row readable after a real SIGKILL', async () => {
    const dir = await directory()
    const path = join(dir, 'usage.jsonl')
    const script = join(dir, 'writer.mjs')
    const ledgerUrl = new URL('../src/ledger.ts', import.meta.url).href

    await writeFile(script, `
import { JsonlLedger } from ${JSON.stringify(ledgerUrl)}
const ledger = new JsonlLedger(process.argv[2])
let index = 0
const timer = setInterval(() => {
  void ledger.append({
    requestId: 'req-' + index++,
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-11T00:00:00.000Z',
    completedAt: '2026-11-11T00:00:01.000Z',
    durationMs: 1,
    attribution: { orgId: 'acme' },
  })
}, 0)
setTimeout(() => { clearInterval(timer); process.kill(process.pid, 'SIGKILL') }, 25)
`)

    const result = await run(process.execPath, ['--experimental-strip-types', script, path], { timeout: 20_000 })
      .catch((error: unknown) => error as { signal?: string })
    expect((result as { signal?: string }).signal).toBe('SIGKILL')

    const text = await readFile(path, 'utf8').catch(() => '')
    const lines = text.split('\n').filter(line => line.length > 0)
    // Every line that reached the file is a complete JSON record; a torn
    // write would make this throw, which is the bug the previous test names.
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow()

    const ledger = new JsonlLedger(path)
    await expect(ledger.count()).resolves.toBe(lines.length)
    await ledger.close()
  })

  // The append-only schema and the duplicate-request-id row are proved, more
  // strongly, in `accounting.spec.ts` ("the append-only ledger"). They were
  // repeated here; the crash suite keeps only the torn-tail and SIGKILL cases
  // that no other file exercises.
  it('writes a batch without inventing or dropping a row', async () => {
    const dir = await directory()
    const ledger = new JsonlLedger(join(dir, 'usage.jsonl'))
    await ledger.appendMany([])
    await ledger.appendMany([record('a'), record('b'), record('c')])
    const ids: string[] = []
    for await (const row of ledger.readAll()) ids.push(row.requestId)
    expect(ids).toEqual(['a', 'b', 'c'])
    await ledger.close()
  })
})
