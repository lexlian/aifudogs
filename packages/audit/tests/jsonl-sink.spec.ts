// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AuditChain, JsonlAuditSink, fromNdjson } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** The durable chain file must stay in `seq` order when requests append concurrently. */

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

describe('JsonlAuditSink under concurrency', () => {
  it('writes batches in call order, preserving the chain sequence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-audit-sink-'))
    directories.push(directory)
    const path = join(directory, 'audit.jsonl')

    const chain = new AuditChain({ clock: fixedClock() })
    const records = []
    for (let index = 0; index < 200; index += 1) records.push(chain.append(event({ action: `turn-${index}` })))

    const sink = new JsonlAuditSink(path)
    // All requests append their record at once. Without serialization the
    // file can hold a later seq before an earlier one, and resume fails with
    // a sequence gap on the next start.
    await Promise.all(records.map(record => sink.write([record])))

    const onDisk = fromNdjson(await readFile(path, 'utf8'))
    expect(onDisk).toHaveLength(records.length)
    expect(onDisk.map(record => record.seq)).toEqual(records.map(record => record.seq))
  })
})
