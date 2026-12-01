// SPDX-License-Identifier: Apache-2.0
/**
 * `audit status` reads the running data plane's status aggregate.
 *
 * The test opens a real listener on an ephemeral port and serves the snapshot
 * shape `packages/http` produces, so the command is exercised end to end:
 * config resolution, the bearer credential, the human render and the `--json`
 * passthrough. The refusal paths (unreachable, refused credential) are the
 * point of the finding, so both are covered.
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dump } from 'js-yaml'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { runAuditCommand } from '../src/audit-verify.ts'
import type { AuditStatusCommand } from '../src/args.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-audit-status-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** The strict six-key document the loader accepts, pinned to a listener. */
function configDocument(port: number): string {
  return dump({
    bootstrap: { instanceId: 'status-gateway', host: '127.0.0.1', port },
    deploymentConfig: {},
    modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
    priceCatalog: { authority: 'report' },
  }, { noRefs: true })
}

/** The status snapshot the data plane's audit section reports. */
function snapshot(): Record<string, unknown> {
  return {
    audit: {
      rows: 12,
      verified: true,
      checkedAt: '2026-12-01T10:00:00.000Z',
      chainHead: 'hash-12',
      chainId: 'audit-chain',
      ledgerId: 'gateway-a',
      head: { seq: 12, hash: 'hash-12' },
      unanchored: 7,
      lastUndurableHead: null,
      lastUndurableHeadReason: 'none',
      anchors: { count: 2, latest: { seq: 5, hash: 'hash-5', at: '2026-12-01T09:00:00.000Z' } },
      backlogRecords: 3,
      backlogBytes: 120,
      dropped: 4,
      lastCheckpointAgeSec: null,
    },
  }
}

/** A listener that answers `/admin/api/status` with a fixed status. */
async function statusServer(
  options: { readonly body?: unknown; readonly status?: number; readonly key?: string } = {},
): Promise<{ readonly port: number; readonly seen: Array<string | undefined>; close(): Promise<void> }> {
  const seen: Array<string | undefined> = []
  const server: Server = createServer((request, response) => {
    seen.push(request.headers.authorization)
    if (options.key !== undefined && request.headers.authorization !== `Bearer ${options.key}`) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'unauthorized' } }))
      return
    }
    response.writeHead(options.status ?? 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(options.body ?? snapshot()))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  cleanup.push(close)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the test listener did not bind')
  return { port: address.port, seen, close }
}

/** Capture what the command writes. */
function capture(): { readonly logs: string[]; readonly errors: string[]; json: () => unknown } {
  const logs: string[] = []
  const errors: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
    logs.push(values.map(value => String(value)).join(' '))
  })
  vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => {
    errors.push(values.map(value => String(value)).join(' '))
  })
  return { logs, errors, json: () => JSON.parse(logs.join('\n')) as unknown }
}

/** Write the config and build the parsed command. */
async function commandFor(port: number, json: boolean): Promise<{ command: AuditStatusCommand; path: string }> {
  const directory = await workspace()
  const path = join(directory, 'gateway.config.yaml')
  await writeFile(path, configDocument(port), 'utf8')
  return { command: { kind: 'audit', sub: 'status', json, config: path }, path }
}

describe('audit status', () => {
  it('reports the publisher counters as JSON and exits 0', async () => {
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', 'status-key')
    const server = await statusServer({ key: 'status-key' })
    const { command } = await commandFor(server.port, true)
    const output = capture()

    expect(await runAuditCommand(command)).toBe(0)
    const body = output.json() as {
      ok: boolean
      base: string
      audit: { chainId: string; unanchored: number; lastUndurableHead: null; anchors: { count: number } }
    }
    expect(body.ok).toBe(true)
    expect(body.base).toBe(`http://127.0.0.1:${server.port}`)
    expect(body.audit.chainId).toBe('audit-chain')
    expect(body.audit.unanchored).toBe(7)
    expect(body.audit.lastUndurableHead).toBeNull()
    expect(body.audit.anchors.count).toBe(2)
    // The credential is the one the console uses, sent as a bearer token.
    expect(server.seen).toEqual(['Bearer status-key'])
  })

  it('renders the human view with the chain, head, unanchored count and anchors', async () => {
    const server = await statusServer()
    const { command } = await commandFor(server.port, false)
    const output = capture()

    expect(await runAuditCommand(command)).toBe(0)
    const text = output.logs.join('\n')
    expect(text).toContain('aifudogs audit status')
    expect(text).toContain('audit-chain')
    expect(text).toContain('gateway-a')
    expect(text).toContain('seq 12 hash-12')
    expect(text).toContain('7 record(s) since the newest anchor')
    expect(text).toContain('none (none)')
    expect(text).toContain('2 anchor(s), latest seq 5 hash-5')
    expect(text).toContain('3 record(s) / 120 B unwritten')
    expect(text).toContain('4 record(s) refused by the writer')
  })

  it('exits non-zero with a named refusal when the listener is down', async () => {
    // Bind and release a port so the address is certainly unused.
    const server = await statusServer()
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, configDocument(server.port), 'utf8')
    await server.close()

    const output = capture()
    const code = await runAuditCommand({ kind: 'audit', sub: 'status', json: true, config: path })
    expect(code).toBe(1)
    const body = output.json() as { ok: boolean; error: { stage: string; cause: string; next: string } }
    expect(body.ok).toBe(false)
    expect(body.error.stage).toBe('audit-status')
    expect(body.error.cause).toContain('unreachable')
    expect(body.error.next).toContain('start the gateway')
  })

  it('names a refused credential instead of reporting a clean snapshot', async () => {
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', 'wrong-key')
    const server = await statusServer({ key: 'right-key' })
    const { command } = await commandFor(server.port, false)
    const output = capture()

    expect(await runAuditCommand(command)).toBe(1)
    expect(output.errors.join('\n')).toContain('refused the console credential')
    expect(output.errors.join('\n')).toContain('HTTP 401')
  })
})
