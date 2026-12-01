// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { parseArgs, UsageError } from '../src/args.ts'
import { OrgRequestError, runOrg } from '../src/org.ts'

beforeAll(async () => { await initI18n('en') })

/**
 * `aifudogs org` is an admin-API client (D80, D84).
 *
 * The tree lives in the control plane and a tenant's kinds are data, so the CLI
 * cannot enumerate them for itself. These tests pin the request it builds and
 * the failure it reports, not a real server: the control plane's own routes are
 * covered by its suite.
 */

const URL = 'http://127.0.0.1:9080'

/** A fetch that records the call and answers with `body`. */
function fake(body: unknown = {}, status = 200): {
  fetch: typeof fetch
  calls: Array<{ url: string; method: string; body?: string; authorization?: string }>
} {
  const calls: Array<{ url: string; method: string; body?: string; authorization?: string }> = []
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      ...(init?.headers !== undefined ? { authorization: (init.headers as Record<string, string>).authorization } : {}),
    })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { fetch: doFetch, calls }
}

/** A run that captures its output. */
function capture(): { write: (line: string) => void; writeJson: (value: unknown) => void; lines: string[]; json: unknown[] } {
  const lines: string[] = []
  const json: unknown[] = []
  return { write: line => lines.push(line), writeJson: value => json.push(value), lines, json }
}

describe('aifudogs org — list verb', () => {
  it('accepts the explicit `list` as the same request as the bare form', () => {
    expect(parseArgs(['org', 'kinds', 'list'])).toEqual(parseArgs(['org', 'kinds']))
    expect(parseArgs(['org', 'units', 'list'])).toEqual(parseArgs(['org', 'units']))
    expect(parseArgs(['org', 'units', 'list', '--json'])).toMatchObject({
      kind: 'org', sub: 'units', action: 'list', json: true,
    })
  })

  it('still refuses an unknown act with the add hint', () => {
    expect(() => parseArgs(['org', 'units', 'ls'])).toThrow(UsageError)
  })
})

describe('aifudogs org', () => {
  it('lists the kinds the control plane defines', async () => {
    const { fetch, calls } = fake([{ kind: 'division', segment: 'division', allowedParents: ['group'], rank: 3, singletonPerParent: false }])
    const out = capture()
    const code = await runOrg({ sub: 'kinds', action: 'list', json: true }, { url: URL, fetch, ...out })
    expect(code).toBe(0)
    expect(calls[0]).toMatchObject({ url: `${URL}/admin/api/admin/org/kinds`, method: 'GET' })
    expect(out.json[0]).toEqual([{ kind: 'division', segment: 'division', allowedParents: ['group'], rank: 3, singletonPerParent: false }])
  })

  it('sends the admin token as a bearer', async () => {
    const { fetch, calls } = fake([])
    await runOrg({ sub: 'units', action: 'list', json: true }, { url: URL, token: 'admin-secret', fetch, ...capture() })
    expect(calls[0]?.authorization).toBe('Bearer admin-secret')
  })

  it('creates a node of any kind through the generic route', async () => {
    const { fetch, calls } = fake({ id: 'squad_search', path: 'acme/eng/squad/search' })
    const out = capture()
    await runOrg({
      sub: 'units', action: 'add', json: false, parentId: 'eng', unitKind: 'squad', name: 'Search',
    }, { url: URL, fetch, ...out })
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${URL}/admin/api/admin/org/units` })
    expect(JSON.parse(calls[0]!.body!)).toEqual({ parentId: 'eng', kind: 'squad', name: 'Search' })
    expect(out.lines[0]).toBe('created squad_search at acme/eng/squad/search')
  })

  it('defines a kind with its matrix', async () => {
    const { fetch, calls } = fake({ kind: 'squad', segment: 'squad', allowedParents: ['department'] })
    await runOrg({
      sub: 'kinds', action: 'add', json: false, unitKind: 'squad', segment: 'squad',
      parents: ['department'], rank: 9, singleton: false,
    }, { url: URL, fetch, ...capture() })
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      kind: 'squad', segment: 'squad', allowedParents: ['department'], rank: 9,
    })
  })

  it('refuses to rename a kind, because no node may silently change kind', async () => {
    await expect(runOrg({ sub: 'kinds', action: 'rename', json: false, unitKind: 'squad' }, { url: URL, fetch: fake().fetch, ...capture() }))
      .rejects.toThrow(/not renamed/)
  })

  it('reports the control plane\'s refusal with its status and message', async () => {
    const { fetch } = fake({ error: { message: 'no org unit with the id "ghost"' } }, 400)
    await expect(runOrg(
      { sub: 'units', action: 'add', json: false, parentId: 'ghost', unitKind: 'team', name: 'X' },
      { url: URL, fetch, ...capture() },
    )).rejects.toMatchObject({ status: 400, message: 'no org unit with the id "ghost"' })
    await expect(runOrg(
      { sub: 'units', action: 'add', json: false, parentId: 'ghost', unitKind: 'team', name: 'X' },
      { url: URL, fetch, ...capture() },
    )).rejects.toBeInstanceOf(OrgRequestError)
  })

  it('names what a write is missing instead of sending a partial body', async () => {
    await expect(runOrg({ sub: 'units', action: 'add', json: false, parentId: 'eng' }, { url: URL, fetch: fake().fetch, ...capture() }))
      .rejects.toThrow(/--parent, --kind and --name/)
    await expect(runOrg({ sub: 'units', action: 'remove', json: false }, { url: URL, fetch: fake().fetch, ...capture() }))
      .rejects.toThrow(/--id/)
  })

  it('reports a deactivation distinctly from a deletion', async () => {
    const { fetch } = fake({ outcome: 'deactivated', id: 'platform' })
    const out = capture()
    await runOrg({ sub: 'units', action: 'remove', json: false, id: 'platform' }, { url: URL, fetch, ...out })
    expect(out.lines[0]).toBe('deactivated platform')
  })
})
