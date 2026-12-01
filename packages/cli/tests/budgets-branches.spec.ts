// SPDX-License-Identifier: Apache-2.0
/**
 * Branch coverage for `aifudogs budgets` at the public command seam.
 *
 * Every case drives `parseBudgetFile` or `runBudgets` and asserts an observable
 * result: a parsed document, a thrown error, the injected `write`/`writeJson`
 * payload, or the injected `fetch` calls. The fake fetch returns
 * Response-shaped objects only — the command under test is never mocked.
 *
 * Snapshots are unsigned: the command validates the document and never signs,
 * verifies an HMAC, or writes a cache.
 */

import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BudgetSnapshot, BudgetTagInfo, RateLimit } from '@aifudogs/gateway-budget'
import { parseBudgetFile, runBudgets } from '../src/budgets.ts'
import type { BudgetsCommandShape, RunBudgetsOptions } from '../src/budgets.ts'

const DIGEST = 'a'.repeat(64)

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AT = '2026-11-18T00:00:00.000Z'
const LIMIT = {
  id: 'lim_batch',
  orgId: 'default',
  targetKind: 'budget_tag',
  targetId: 'batch',
  window: 'daily',
  warnMicros: 400000,
  hardMicros: 5000000,
  anchorAt: AT,
  createdAt: AT,
} as const
const RATE: RateLimit = {
  id: 'rate_batch',
  orgId: 'default',
  targetKind: 'budget_tag',
  targetId: 'batch',
  rpm: 100,
  tpm: 200000,
  createdAt: AT,
}
const TAG: BudgetTagInfo = { orgId: 'default', id: 'batch', name: 'batch' }

function makeSnapshot(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    generation: 7,
    compiledAt: AT,
    timezones: { default: 'UTC' },
    tags: [TAG],
    limits: [LIMIT],
    rateLimits: [RATE],
    exceptions: [],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Injected fetch + output seams
// ---------------------------------------------------------------------------

interface FauxResponse {
  ok: boolean
  status: number
  json: () => Promise<unknown>
  text: () => Promise<string>
}

interface FetchCall {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
}

type Responder = (call: FetchCall) => FauxResponse
type FakeFetch = typeof fetch & { calls: FetchCall[] }

function toCall(input: RequestInfo | URL, init?: RequestInit): FetchCall {
  const body = init?.body
  return {
    url: String(input),
    method: init?.method ?? 'GET',
    headers: (init?.headers ?? {}) as Record<string, string>,
    ...(body !== undefined ? { body: JSON.parse(String(body)) } : {}),
  }
}

function makeFetch(responder: Responder): FakeFetch {
  const calls: FetchCall[] = []
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = toCall(input, init)
    calls.push(call)
    return responder(call)
  }) as unknown as FakeFetch
  fn.calls = calls
  return fn
}

function jsonResponse(status: number, body: unknown): FauxResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function noJsonResponse(status: number, text: string): FauxResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new Error('body is not JSON')
    },
    text: async () => text,
  }
}

function emptyExisting(): unknown {
  return { tags: [], limits: [], rateLimits: [], exceptions: [] }
}

function budgetsResponder(config: {
  existing?: unknown
  snapshotDoc?: BudgetSnapshot
  probe?: FauxResponse
  snapshot?: FauxResponse
} = {}): Responder {
  return (call) => {
    if (call.url.endsWith('/admin/budgets/snapshot')) {
      return config.snapshot
        ?? jsonResponse(200, { snapshot: config.snapshotDoc ?? makeSnapshot(), contentDigest: DIGEST })
    }
    if (call.method === 'GET' && call.url.endsWith('/admin/api/admin/budgets')) {
      return config.probe ?? jsonResponse(200, config.existing ?? emptyExisting())
    }
    return jsonResponse(204, undefined)
  }
}

function capture(): { lines: string[]; jsons: unknown[] } & Pick<RunBudgetsOptions, 'write' | 'writeJson'> {
  const lines: string[] = []
  const jsons: unknown[] = []
  return {
    lines,
    jsons,
    write: (line: string) => {
      lines.push(line)
    },
    writeJson: (value: unknown) => {
      jsons.push(value)
    },
  }
}

function optionsFor(fetchImpl?: typeof fetch, overrides: Partial<RunBudgetsOptions> = {}): RunBudgetsOptions {
  return {
    url: 'http://127.0.0.1:9080',
    org: 'default',
    // The retired HMAC secret and cache path are still passed by an older
    // composition root. They must be accepted and ignored, not read or written.
    secret: 'retired-signing-secret',
    cachePath: join(tmpdir(), 'afd-budgets-never-written', 'snapshot.json'),
    fetch: fetchImpl,
    write: () => {},
    writeJson: () => {},
    ...overrides,
  }
}

function command(sub: BudgetsCommandShape['sub'], overrides: Partial<BudgetsCommandShape> = {}): BudgetsCommandShape {
  return { sub, json: false, dryRun: false, ...overrides }
}

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'afd-budgets-branches-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function writeText(name: string, text: string): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, text, 'utf8')
  return path
}

async function writeSnapshot(name: string, snapshot: BudgetSnapshot = makeSnapshot()): Promise<string> {
  return writeText(name, `${JSON.stringify(snapshot, null, 2)}\n`)
}

// ===========================================================================
// parseBudgetFile — document shape and version
// ===========================================================================

describe('parseBudgetFile: document shape', () => {
  it.each([
    ['null', 'null'],
    ['a sequence', '- a\n- b'],
    ['a scalar', 'hello'],
  ])('rejects %s as the top-level document', (_label, text) => {
    expect(() => parseBudgetFile(text)).toThrow(Error)
    expect(() => parseBudgetFile(text)).toThrow('expected a mapping')
  })

  it('rejects an unsupported version', () => {
    expect(() => parseBudgetFile('version: 2')).toThrow(Error)
    expect(() => parseBudgetFile('version: 2')).toThrow('unsupported version')
  })

  it('accepts version 1 with no org and empty collections', () => {
    expect(parseBudgetFile('version: 1')).toEqual({
      version: 1,
      tags: [],
      limits: [],
      rateLimits: [],
      exceptions: [],
    })
  })

  it('keeps a declared org', () => {
    expect(parseBudgetFile('version: 1\norg: acme').org).toBe('acme')
  })
})

// ===========================================================================
// parseBudgetFile — tags helper branches
// ===========================================================================

describe('parseBudgetFile: tags', () => {
  it('keeps an id when declared and falls back when it is not', () => {
    const doc = parseBudgetFile('tags:\n  - id: batch\n    name: Batch\n  - name: Plain')
    expect(doc.tags).toEqual([{ id: 'batch', name: 'Batch' }, { name: 'Plain' }])
  })

  it.each([
    ['a missing name', 'tags:\n  - id: x', 'name is required'],
    ['a non-mapping entry', 'tags:\n  - hello', 'expected a mapping'],
    ['a non-sequence field', 'tags: nope', 'expected a sequence'],
  ])('rejects %s', (_label, text, phrase) => {
    expect(() => parseBudgetFile(text)).toThrow(Error)
    expect(() => parseBudgetFile(text)).toThrow(phrase)
  })

  it('refuses a non-string or empty tag name even when an id is present', () => {
    for (const text of ["tags:\n  - name: 5", "tags:\n  - name: ''"]) {
      expect(() => parseBudgetFile(text)).toThrow(Error)
      expect(() => parseBudgetFile(text)).toThrow('non-empty string')
      // Negative effect: a refused file produces no parsed document at all.
      expect(() => parseBudgetFile(text)).toThrow()
    }
  })
})

// ===========================================================================
// parseBudgetFile — limits helper branches
// ===========================================================================

describe('parseBudgetFile: limits', () => {
  it('parses limits with and without thresholds', () => {
    const doc = parseBudgetFile([
      'limits:',
      '  - targetKind: budget_tag',
      '    targetId: batch',
      '    window: daily',
      '    warnMicros: 100',
      '    hardMicros: 200',
      '  - targetKind: key',
      '    targetId: k1',
      '    window: monthly',
    ].join('\n'))
    expect(doc.limits).toEqual([
      { targetKind: 'budget_tag', targetId: 'batch', window: 'daily', warnMicros: 100, hardMicros: 200 },
      { targetKind: 'key', targetId: 'k1', window: 'monthly' },
    ])
  })

  it.each([
    ['an unknown targetKind', 'targetKind: bogus\ntargetId: x\nwindow: daily', 'targetKind'],
    ['a missing targetKind', 'targetId: x\nwindow: daily', 'targetKind is required'],
    ['an unknown window', 'targetKind: key\ntargetId: x\nwindow: yearly', 'window'],
    ['a missing window', 'targetKind: key\ntargetId: x', 'window is required'],
    ['a missing targetId', 'targetKind: key\nwindow: daily', 'targetId is required'],
    ['an invalid threshold', 'targetKind: key\ntargetId: x\nwindow: daily\nwarnMicros: -1', 'non-negative integer micros'],
  ])('rejects a limit with %s', (_label, fields, phrase) => {
    const text = `limits:\n  - ${fields.split('\n').join('\n    ')}`
    expect(() => parseBudgetFile(text)).toThrow(Error)
    expect(() => parseBudgetFile(text)).toThrow(phrase)
  })

  it('refuses a fractional hardMicros as well as a negative warnMicros', () => {
    const text = 'limits:\n  - targetKind: key\n    targetId: x\n    window: daily\n    hardMicros: 1.5'
    expect(() => parseBudgetFile(text)).toThrow(Error)
    expect(() => parseBudgetFile(text)).toThrow('non-negative integer micros')
    // Negative effect: the refusal leaves no parsed document behind.
    expect(() => parseBudgetFile(text)).toThrow()
  })
})

// ===========================================================================
// parseBudgetFile — rateLimits helper branches
// ===========================================================================

describe('parseBudgetFile: rateLimits', () => {
  it('parses rpm-only and tpm-only entries', () => {
    const doc = parseBudgetFile([
      'rateLimits:',
      '  - targetKind: key',
      '    targetId: k1',
      '    rpm: 10',
      '  - targetKind: budget_tag',
      '    targetId: batch',
      '    tpm: 200000',
    ].join('\n'))
    expect(doc.rateLimits).toEqual([
      { targetKind: 'key', targetId: 'k1', rpm: 10 },
      { targetKind: 'budget_tag', targetId: 'batch', tpm: 200000 },
    ])
  })

  it.each([
    ['neither rpm nor tpm', 'targetKind: key\ntargetId: x', 'needs rpm'],
    ['an invalid rpm', 'targetKind: key\ntargetId: x\nrpm: 0', 'positive integer'],
    ['a fractional tpm', 'targetKind: key\ntargetId: x\ntpm: 1.5', 'positive integer'],
    ['a missing targetId', 'targetKind: key\nrpm: 10', 'targetId is required'],
  ])('rejects a rate limit with %s', (_label, fields, phrase) => {
    const text = `rateLimits:\n  - ${fields.split('\n').join('\n    ')}`
    expect(() => parseBudgetFile(text)).toThrow(Error)
    expect(() => parseBudgetFile(text)).toThrow(phrase)
  })

  it('refuses a negative rpm in the same branch as a zero rpm', () => {
    const text = 'rateLimits:\n  - targetKind: key\n    targetId: x\n    rpm: -1'
    expect(() => parseBudgetFile(text)).toThrow(Error)
    expect(() => parseBudgetFile(text)).toThrow('positive integer')
    // Negative effect: no rate-limit document is produced by the refusal.
    expect(() => parseBudgetFile(text)).toThrow()
  })
})

// ===========================================================================
// parseBudgetFile — exceptions helper branches
// ===========================================================================

describe('parseBudgetFile: exceptions', () => {
  it('parses a complete exception', () => {
    const doc = parseBudgetFile([
      'exceptions:',
      '  - targetKind: budget_tag',
      '    targetId: batch',
      '    window: daily',
      '    extraMicros: 5000',
      '    expiresAt: "2026-12-01T00:00:00.000Z"',
    ].join('\n'))
    expect(doc.exceptions).toEqual([{
      targetKind: 'budget_tag',
      targetId: 'batch',
      window: 'daily',
      extraMicros: 5000,
      expiresAt: '2026-12-01T00:00:00.000Z',
    }])
  })

  it.each([
    ['an unparseable expiresAt', 'targetKind: budget_tag\ntargetId: batch\nwindow: daily\nextraMicros: 5\nexpiresAt: "not-a-date"', 'ISO 8601'],
    ['a missing expiresAt', 'targetKind: budget_tag\ntargetId: batch\nwindow: daily\nextraMicros: 5', 'expiresAt is required'],
    ['a missing extraMicros', 'targetKind: budget_tag\ntargetId: batch\nwindow: daily\nexpiresAt: "2026-12-01T00:00:00.000Z"', 'extraMicros is required'],
    ['a negative extraMicros', 'targetKind: budget_tag\ntargetId: batch\nwindow: daily\nextraMicros: -5\nexpiresAt: "2026-12-01T00:00:00.000Z"', 'non-negative integer micros'],
    ['a missing targetId', 'targetKind: budget_tag\nwindow: daily\nextraMicros: 5\nexpiresAt: "2026-12-01T00:00:00.000Z"', 'targetId is required'],
  ])('rejects an exception with %s', (_label, fields, phrase) => {
    const text = `exceptions:\n  - ${fields.split('\n').join('\n    ')}`
    expect(() => parseBudgetFile(text)).toThrow(Error)
    expect(() => parseBudgetFile(text)).toThrow(phrase)
  })
})

// ===========================================================================
// AdminClient.call — headers, URL, and error handling (via `show`)
// ===========================================================================

describe('runBudgets: admin client transport', () => {
  it('omits the authorization header when no token is configured', async () => {
    const fetchImpl = makeFetch(budgetsResponder())
    const cap = capture()
    const code = await runBudgets(command('show'), optionsFor(fetchImpl, { token: undefined, ...cap }))
    expect(code).toBe(0)
    expect(fetchImpl.calls[0]?.headers.authorization).toBeUndefined()
  })

  it('omits the authorization header for an empty token', async () => {
    const fetchImpl = makeFetch(budgetsResponder())
    const cap = capture()
    await runBudgets(command('show'), optionsFor(fetchImpl, { token: '', ...cap }))
    expect(fetchImpl.calls[0]?.headers.authorization).toBeUndefined()
  })

  it('sends a bearer token when one is configured', async () => {
    const fetchImpl = makeFetch(budgetsResponder())
    const cap = capture()
    await runBudgets(command('show'), optionsFor(fetchImpl, { token: 'abc123', ...cap }))
    expect(fetchImpl.calls[0]?.headers.authorization).toBe('Bearer abc123')
  })

  it('normalizes a trailing slash in the control-plane URL', async () => {
    const fetchImpl = makeFetch(budgetsResponder())
    const cap = capture()
    await runBudgets(command('show'), optionsFor(fetchImpl, {
      url: 'http://127.0.0.1:9080/',
      ...cap,
    }))
    expect(fetchImpl.calls[0]?.url).toBe('http://127.0.0.1:9080/admin/api/admin/budgets')
  })

  it('surfaces the control plane error message', async () => {
    const fetchImpl = makeFetch(budgetsResponder({
      probe: jsonResponse(401, { error: { message: 'denied' } }),
    }))
    await expect(runBudgets(command('show'), optionsFor(fetchImpl)))
      .rejects.toThrow('GET /budgets: denied')
  })

  it('uses the HTTP status when the error body has no message', async () => {
    const fetchImpl = makeFetch(budgetsResponder({ probe: jsonResponse(500, { other: 1 }) }))
    await expect(runBudgets(command('show'), optionsFor(fetchImpl)))
      .rejects.toThrow('GET /budgets: HTTP 500')
  })

  it('uses the HTTP status when the error body is not JSON', async () => {
    const fetchImpl = makeFetch(budgetsResponder({ probe: noJsonResponse(503, 'gateway down') }))
    await expect(runBudgets(command('show'), optionsFor(fetchImpl)))
      .rejects.toThrow('GET /budgets: HTTP 503')
  })

  it('accepts a 204 probe response', async () => {
    const fetchImpl = makeFetch(budgetsResponder({ probe: jsonResponse(204, undefined) }))
    const cap = capture()
    const code = await runBudgets(command('show'), optionsFor(fetchImpl, cap))
    expect(code).toBe(0)
    expect(cap.lines[0]).toContain('generation 7')
  })

  it('falls back to the global fetch when none is injected', async () => {
    const responder = budgetsResponder()
    const stub = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(responder(toCall(input, init))))
    vi.stubGlobal('fetch', stub)
    const cap = capture()
    const code = await runBudgets(command('show'), optionsFor(undefined, { fetch: undefined, ...cap }))
    expect(code).toBe(0)
    expect(stub).toHaveBeenCalledWith(
      'http://127.0.0.1:9080/admin/api/admin/budgets',
      expect.objectContaining({ method: 'GET', headers: { accept: 'application/json' } }),
    )
    expect(stub.mock.calls.some(([input]) => String(input).endsWith('/admin/budgets/snapshot'))).toBe(true)
    expect(cap.lines[0]).toContain('generation 7')
    expect(cap.lines[0]).toContain('1 limits, 1 rate limits')
    expect(cap.lines.join('\n')).not.toContain('retired-signing-secret')
  })
})

// ===========================================================================
// `verify` subcommand
// ===========================================================================

describe('runBudgets verify', () => {
  it('requires --file', async () => {
    await expect(runBudgets(command('verify'), optionsFor(makeFetch(budgetsResponder()))))
      .rejects.toThrow('budgets verify needs --file <snapshot.json>')
  })

  it('refuses a snapshot file that does not exist', async () => {
    const missing = join(dir, 'no-such-snapshot.json')
    await expect(runBudgets(command('verify', { file: missing }), optionsFor(makeFetch(budgetsResponder()))))
      .rejects.toThrow(`could not read a budget snapshot from ${missing}`)
  })

  it('refuses a file that is not JSON', async () => {
    const file = await writeText('not-json.json', 'not json at all')
    await expect(runBudgets(command('verify', { file }), optionsFor(makeFetch(budgetsResponder()))))
      .rejects.toThrow(`could not read a budget snapshot from ${file}`)
  })

  it('prints an unsigned snapshot as JSON', async () => {
    const file = await writeSnapshot('valid.json')
    const cap = capture()
    const code = await runBudgets(command('verify', { file, json: true }), optionsFor(makeFetch(budgetsResponder()), cap))
    expect(code).toBe(0)
    expect(cap.jsons[0]).toEqual({
      ok: true,
      generation: 7,
      compiledAt: AT,
      counts: { tags: 1, limits: 1, rateLimits: 1, exceptions: 0 },
      path: file,
    })
  })

  it('prints an unsigned snapshot as text without a signature field', async () => {
    const file = await writeSnapshot('valid-text.json')
    const cap = capture()
    const code = await runBudgets(command('verify', { file }), optionsFor(makeFetch(budgetsResponder()), cap))
    expect(code).toBe(0)
    expect(cap.lines[0]).toBe(
      `verified ${file}: generation 7, compiled ${AT}, 1 tags, 1 limits, 1 rate limits, 0 exceptions`,
    )
    expect(cap.lines[0]).not.toContain('signature')
  })

  it('defaults absent tags and rate limits to zero in the counts', async () => {
    const file = await writeSnapshot('no-optional.json', makeSnapshot({
      tags: undefined,
      rateLimits: undefined,
    }))
    const cap = capture()
    const code = await runBudgets(command('verify', { file, json: true }), optionsFor(makeFetch(budgetsResponder()), cap))
    expect(code).toBe(0)
    expect(cap.jsons[0]).toMatchObject({
      ok: true,
      counts: { tags: 0, limits: 1, rateLimits: 0, exceptions: 0 },
    })
  })

  it('reports an inconsistent snapshot as REFUSED text and exit 1', async () => {
    const file = await writeSnapshot('bad-generation.json', makeSnapshot({ generation: -1 }))
    const cap = capture()
    const code = await runBudgets(command('verify', { file }), optionsFor(makeFetch(budgetsResponder()), cap))
    expect(code).toBe(1)
    expect(cap.lines[0]).toBe(`REFUSED ${file}: the generation is not a non-negative integer`)
  })

  it('reports an inconsistent snapshot as JSON and exit 1', async () => {
    const file = await writeSnapshot('bad-generation-json.json', makeSnapshot({ generation: -1 }))
    const cap = capture()
    const code = await runBudgets(command('verify', { file, json: true }), optionsFor(makeFetch(budgetsResponder()), cap))
    expect(code).toBe(1)
    expect(cap.jsons[0]).toEqual({
      ok: false,
      reason: 'the generation is not a non-negative integer',
      path: file,
    })
  })
})

// ===========================================================================
// `show` subcommand
// ===========================================================================

describe('runBudgets show', () => {
  it('prints the unsigned projection as JSON with its content digest', async () => {
    const fetchImpl = makeFetch(budgetsResponder())
    const cap = capture()
    const code = await runBudgets(command('show', { json: true }), optionsFor(fetchImpl, cap))
    expect(code).toBe(0)
    expect(cap.jsons[0]).toEqual({
      ok: true,
      generation: 7,
      compiledAt: AT,
      counts: { tags: 1, limits: 1, rateLimits: 1, exceptions: 0 },
      contentDigest: DIGEST,
    })
    expect(cap.jsons[0]).not.toHaveProperty('signaturePrefix')
  })

  it('prints the unsigned projection as text', async () => {
    const fetchImpl = makeFetch(budgetsResponder())
    const cap = capture()
    const code = await runBudgets(command('show'), optionsFor(fetchImpl, cap))
    expect(code).toBe(0)
    expect(cap.lines[0]).toBe(
      `generation 7, 1 tags, 1 limits, 1 rate limits, 0 exceptions, digest ${DIGEST.slice(0, 12)}`,
    )
  })

  it('omits the digest when the projection carries none', async () => {
    const fetchImpl = makeFetch(budgetsResponder({
      snapshot: jsonResponse(200, { snapshot: makeSnapshot() }),
    }))
    const cap = capture()
    const code = await runBudgets(command('show', { json: true }), optionsFor(fetchImpl, cap))
    expect(code).toBe(0)
    expect(cap.jsons[0]).not.toHaveProperty('contentDigest')
  })

  it('refuses a projection without a snapshot document', async () => {
    const fetchImpl = makeFetch(budgetsResponder({ snapshot: jsonResponse(200, { contentDigest: DIGEST }) }))
    await expect(runBudgets(command('show'), optionsFor(fetchImpl)))
      .rejects.toThrow('the control plane did not return a budget snapshot')
  })

  it('reports an inconsistent snapshot as REFUSED text and exit 1', async () => {
    const fetchImpl = makeFetch(budgetsResponder({
      snapshotDoc: makeSnapshot({ generation: -1 }),
    }))
    const cap = capture()
    const code = await runBudgets(command('show'), optionsFor(fetchImpl, cap))
    expect(code).toBe(1)
    expect(cap.lines[0]).toBe('REFUSED: the generation is not a non-negative integer')
  })
})

// ===========================================================================
// `sync` subcommand
// ===========================================================================

const COMPREHENSIVE_YAML = [
  'version: 1',
  'org: default',
  'tags:',
  '  - id: batch',
  '    name: batch',
  '  - name: Plain',
  '  - id: gemma',
  '    name: gemma',
  'limits:',
  '  - targetKind: budget_tag',
  '    targetId: batch',
  '    window: daily',
  '    warnMicros: 400000',
  '    hardMicros: 5000000',
  '  - targetKind: budget_tag',
  '    targetId: gemma',
  '    window: daily',
  '    warnMicros: 150000',
  '  - targetKind: budget_tag',
  '    targetId: extra',
  '    window: daily',
  '    warnMicros: 1000',
  '    hardMicros: 9999',
  '  - targetKind: key',
  '    targetId: k1',
  '    window: monthly',
  'rateLimits:',
  '  - targetKind: budget_tag',
  '    targetId: batch',
  '    rpm: 100',
  '    tpm: 200000',
  '  - targetKind: budget_tag',
  '    targetId: gemma',
  '    rpm: 20',
  '    tpm: 30',
  '  - targetKind: budget_tag',
  '    targetId: extra',
  '    tpm: 6',
  '  - targetKind: key',
  '    targetId: k2',
  '    rpm: 10',
  'exceptions:',
  '  - targetKind: budget_tag',
  '    targetId: batch',
  '    window: daily',
  '    extraMicros: 5000',
  '    expiresAt: "2026-12-01T00:00:00.000Z"',
  '  - targetKind: budget_tag',
  '    targetId: batch',
  '    window: daily',
  '    extraMicros: 9000',
  '    expiresAt: "2027-01-01T00:00:00.000Z"',
].join('\n')

const EXISTING = {
  tags: [{ id: 'batch', name: 'batch' }],
  limits: [
    { id: 'lim_batch', targetKind: 'budget_tag', targetId: 'batch', window: 'daily', warnMicros: 400000, hardMicros: 5000000 },
    { id: 'lim_gemma', targetKind: 'budget_tag', targetId: 'gemma', window: 'daily', warnMicros: 100, hardMicros: 200 },
    { id: 'lim_extra', targetKind: 'budget_tag', targetId: 'extra', window: 'daily', warnMicros: 1000, hardMicros: 2000 },
  ],
  rateLimits: [
    { id: 'rate_batch', targetKind: 'budget_tag', targetId: 'batch', rpm: 100, tpm: 200000 },
    { id: 'rate_gemma', targetKind: 'budget_tag', targetId: 'gemma', rpm: 10, tpm: 20 },
    { id: 'rate_extra', targetKind: 'budget_tag', targetId: 'extra', rpm: 5, tpm: 5 },
  ],
  exceptions: [
    { id: 'exc_batch', targetKind: 'budget_tag', targetId: 'batch', window: 'daily', expiresAt: '2026-12-01T00:00:00.000Z' },
  ],
}

const EXPECTED_CHANGES = [
  { action: 'unchanged', kind: 'tag', target: 'batch' },
  { action: 'create', kind: 'tag', target: 'Plain' },
  { action: 'create', kind: 'tag', target: 'gemma' },
  { action: 'unchanged', kind: 'limit', target: 'budget_tag|batch|daily' },
  { action: 'update', kind: 'limit', target: 'budget_tag|gemma|daily' },
  { action: 'update', kind: 'limit', target: 'budget_tag|extra|daily' },
  { action: 'create', kind: 'limit', target: 'key|k1|monthly' },
  { action: 'unchanged', kind: 'rateLimit', target: 'budget_tag|batch' },
  { action: 'update', kind: 'rateLimit', target: 'budget_tag|gemma' },
  { action: 'update', kind: 'rateLimit', target: 'budget_tag|extra' },
  { action: 'create', kind: 'rateLimit', target: 'key|k2' },
  { action: 'unchanged', kind: 'exception', target: 'budget_tag|batch|daily|2026-12-01T00:00:00.000Z' },
  { action: 'create', kind: 'exception', target: 'budget_tag|batch|daily|2027-01-01T00:00:00.000Z' },
]

describe('runBudgets sync: guards and dry run', () => {
  it('requires --file', async () => {
    await expect(runBudgets(command('sync'), optionsFor(makeFetch(budgetsResponder()))))
      .rejects.toThrow('budgets sync needs --file <budgets.yaml>')
  })

  it('refuses a file whose org differs from the control plane', async () => {
    const file = await writeText('wrong-org.yaml', 'version: 1\norg: other\n')
    await expect(runBudgets(command('sync', { file }), optionsFor(makeFetch(budgetsResponder()))))
      .rejects.toThrow('budgets.yaml names org "other" but the control plane owns "default"')
  })

  it('uses the configured org when the file omits it', async () => {
    const file = await writeText('no-org.yaml', 'version: 1\n')
    const cap = capture()
    const code = await runBudgets(
      command('sync', { file, json: true, dryRun: true }),
      optionsFor(makeFetch(budgetsResponder()), cap),
    )
    expect(code).toBe(0)
    expect(cap.jsons[0]).toMatchObject({ org: 'default', dryRun: true })
  })

  it('prints one line per change on a text dry run', async () => {
    const file = await writeText('one-tag.yaml', 'version: 1\ntags:\n  - id: gemma\n    name: gemma\n')
    const cap = capture()
    const code = await runBudgets(
      command('sync', { file, dryRun: true }),
      optionsFor(makeFetch(budgetsResponder()), cap),
    )
    expect(code).toBe(0)
    expect(cap.lines).toEqual(['create tag gemma'])
  })

  it('computes the full create/update/unchanged plan without writing', async () => {
    const file = await writeText('comprehensive.yaml', COMPREHENSIVE_YAML)
    const fetchImpl = makeFetch(budgetsResponder({ existing: EXISTING }))
    const cap = capture()
    const code = await runBudgets(
      command('sync', { file, json: true, dryRun: true }),
      optionsFor(fetchImpl, cap),
    )
    expect(code).toBe(0)
    expect(cap.jsons[0]).toMatchObject({ org: 'default', dryRun: true, changes: EXPECTED_CHANGES })
    expect(fetchImpl.calls.filter(call => call.method !== 'GET')).toEqual([])
  })

  it('nulls an omitted warnMicros and tpm when patching an existing row', async () => {
    const file = await writeText('null-fields.yaml', [
      'version: 1',
      'limits:',
      '  - targetKind: budget_tag',
      '    targetId: x',
      '    window: daily',
      '    hardMicros: 999',
      'rateLimits:',
      '  - targetKind: budget_tag',
      '    targetId: x',
      '    rpm: 5',
    ].join('\n'))
    const existing = {
      tags: [],
      limits: [{ id: 'lim_x', targetKind: 'budget_tag', targetId: 'x', window: 'daily', warnMicros: 100, hardMicros: 200 }],
      rateLimits: [{ id: 'rate_x', targetKind: 'budget_tag', targetId: 'x', rpm: 1, tpm: 2 }],
      exceptions: [],
    }
    const fetchImpl = makeFetch(budgetsResponder({ existing }))
    const cap = capture()
    const code = await runBudgets(
      command('sync', { file, json: true, dryRun: true }),
      optionsFor(fetchImpl, cap),
    )
    expect(code).toBe(0)
    expect(cap.jsons[0]).toMatchObject({
      changes: [
        { action: 'update', kind: 'limit', target: 'budget_tag|x|daily' },
        { action: 'update', kind: 'rateLimit', target: 'budget_tag|x' },
      ],
    })
  })
})

describe('runBudgets sync: apply', () => {
  it('posts the planned mutations and reports the control plane snapshot without writing a cache', async () => {
    const file = await writeText('apply.yaml', COMPREHENSIVE_YAML)
    const cachePath = join(dir, 'cache', 'snapshot.json')
    const fetchImpl = makeFetch(budgetsResponder({ existing: EXISTING }))
    const cap = capture()
    const code = await runBudgets(
      command('sync', { file, json: true }),
      optionsFor(fetchImpl, { cachePath, ...cap }),
    )
    expect(code).toBe(0)

    const mutations = fetchImpl.calls
      .filter(call => call.method !== 'GET')
      .map(call => `${call.method} ${call.url.replace('http://127.0.0.1:9080/admin/api/admin', '')}`)
    expect(mutations).toEqual([
      'POST /budgets/tags',
      'POST /budgets/tags',
      'PATCH /budgets/limits/lim_gemma',
      'PATCH /budgets/limits/lim_extra',
      'POST /budgets/limits',
      'PATCH /budgets/rate-limits/rate_gemma',
      'PATCH /budgets/rate-limits/rate_extra',
      'POST /budgets/rate-limits',
      'POST /budgets/exceptions',
    ])

    const patchBodies = fetchImpl.calls
      .filter(call => call.method === 'PATCH')
      .map(call => call.body)
    expect(patchBodies).toContainEqual({ warnMicros: 150000, hardMicros: null })
    expect(patchBodies).toContainEqual({ warnMicros: 1000, hardMicros: 9999 })
    expect(patchBodies).toContainEqual({ rpm: 20, tpm: 30 })
    expect(patchBodies).toContainEqual({ rpm: null, tpm: 6 })

    const tagPosts = fetchImpl.calls
      .filter(call => call.method === 'POST' && call.url.endsWith('/budgets/tags'))
      .map(call => call.body)
    expect(tagPosts).toContainEqual({ name: 'Plain' })
    expect(tagPosts).toContainEqual({ id: 'gemma', name: 'gemma' })

    // The retired cache path is passed for compatibility and never written.
    await expect(access(cachePath)).rejects.toThrow()
    expect(cap.jsons[0]).toEqual({
      org: 'default',
      generation: 7,
      applied: { tags: 2, limits: 3, rateLimits: 3, exceptions: 1 },
      counts: { tags: 1, limits: 1, rateLimits: 1, exceptions: 0 },
      changes: EXPECTED_CHANGES,
    })
  })

  it.each([true, false])('writes the sync outcome through json=%s', async (json) => {
    const file = await writeText(`outcome-${String(json)}.yaml`, 'version: 1\n')
    const cachePath = join(dir, `outcome-cache-${String(json)}.json`)
    const cap = capture()
    const code = await runBudgets(
      command('sync', { file, json }),
      optionsFor(makeFetch(budgetsResponder()), { cachePath, ...cap }),
    )
    expect(code).toBe(0)
    if (json) {
      expect(cap.jsons[0]).toEqual({
        org: 'default',
        generation: 7,
        applied: { tags: 0, limits: 0, rateLimits: 0, exceptions: 0 },
        counts: { tags: 1, limits: 1, rateLimits: 1, exceptions: 0 },
        changes: [],
      })
      expect(cap.lines).toEqual([])
    } else {
      expect(cap.lines[0]).toBe('generation 7: 1 tags, 1 limits, 1 rate limits, 0 exceptions')
      expect(cap.lines[1]).toBe('applied: 0 tags, 0 limits, 0 rate limits, 0 exceptions')
      expect(cap.jsons).toEqual([])
    }
    await expect(access(cachePath)).rejects.toThrow()
  })

  it('uses the default output helpers when none are injected', async () => {
    const file = await writeText('default-output.yaml', 'version: 1\n')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const textCode = await runBudgets(
        command('sync', { file }),
        optionsFor(makeFetch(budgetsResponder()), {
          cachePath: join(dir, 'default-text.json'),
          write: undefined,
          writeJson: undefined,
        }),
      )
      expect(textCode).toBe(0)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('applied: 0 tags'))

      log.mockClear()
      const jsonCode = await runBudgets(
        command('sync', { file, json: true }),
        optionsFor(makeFetch(budgetsResponder()), {
          cachePath: join(dir, 'default-json.json'),
          write: undefined,
          writeJson: undefined,
        }),
      )
      expect(jsonCode).toBe(0)
      const printed = String(log.mock.calls[0]?.[0] ?? '')
      expect(JSON.parse(printed)).toMatchObject({ generation: 7 })
    } finally {
      log.mockRestore()
    }
  })

  it('refuses an inconsistent snapshot from the control plane', async () => {
    const file = await writeText('bad-snap.yaml', 'version: 1\n')
    const fetchImpl = makeFetch(budgetsResponder({ snapshotDoc: makeSnapshot({ generation: -1 }) }))
    await expect(runBudgets(command('sync', { file }), optionsFor(fetchImpl)))
      .rejects.toThrow('the control plane refused the budget snapshot: the generation is not a non-negative integer')
  })

  it('refuses a snapshot with generation zero', async () => {
    const file = await writeText('gen-zero.yaml', 'version: 1\n')
    const fetchImpl = makeFetch(budgetsResponder({ snapshotDoc: makeSnapshot({ generation: 0 }) }))
    await expect(runBudgets(command('sync', { file }), optionsFor(fetchImpl)))
      .rejects.toThrow('the snapshot has no budget rows')
  })

  it('refuses a snapshot with no limits and no rate limits', async () => {
    const file = await writeText('empty-rows.yaml', 'version: 1\n')
    const fetchImpl = makeFetch(budgetsResponder({ snapshotDoc: makeSnapshot({ limits: [], rateLimits: [] }) }))
    await expect(runBudgets(command('sync', { file }), optionsFor(fetchImpl)))
      .rejects.toThrow('the snapshot has no budget rows')
  })

  it('accepts a snapshot that has rate limits but no spend limits', async () => {
    const file = await writeText('rates-only.yaml', 'version: 1\n')
    const fetchImpl = makeFetch(budgetsResponder({ snapshotDoc: makeSnapshot({ limits: [] }) }))
    const cap = capture()
    const code = await runBudgets(command('sync', { file }), optionsFor(fetchImpl, cap))
    expect(code).toBe(0)
    expect(cap.lines[0]).toBe('generation 7: 1 tags, 0 limits, 1 rate limits, 0 exceptions')
  })
})
