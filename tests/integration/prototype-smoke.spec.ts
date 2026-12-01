// SPDX-License-Identifier: Apache-2.0
/**
 * The dependency-free data plane's smoke gate, ported verbatim
 * from scripts/smoke.mjs when the prototype CLI was retired. It boots the real
 * `http/src/server.mjs` in-process on an ephemeral port, drives every endpoint
 * and asserts all fifteen checks. The server and its temp data dir live for
 * the suite, not for a single case, so key rotation and drain stay ordered.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

type Gateway = {
  listen(): Promise<void>
  address(): { port: number }
  close(): Promise<void>
  keys: {
    create(input: { name: string; role: string }): Promise<{ secret: string; id: string }>
    rotate(id: string, input: { overlapMs: number }): Promise<{ secret: string }>
  }
}

const { createGatewayServer } = (await import('../../packages/http/src/server.mjs')) as {
  createGatewayServer(input: { host: string; port: number; dataDir: string }): Promise<Gateway>
}

let tmp: string
let gw: Gateway
let base: string
let auth: Record<string, string>

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'aifudogs-smoke-'))
  gw = await createGatewayServer({ host: '127.0.0.1', port: 0, dataDir: tmp })
  await gw.listen()
  base = `http://127.0.0.1:${gw.address().port}`
  const { secret } = await gw.keys.create({ name: 'smoke', role: 'admin' })
  auth = { authorization: `Bearer ${secret}` }
})

afterAll(async () => {
  await gw?.close()
  await rm(tmp, { recursive: true, force: true })
})

const checks: Array<{ name: string; ok: boolean; detail: string }> = []
const check = (name: string, ok: boolean, detail = '') => checks.push({ name, ok, detail })

describe('the dependency-free gateway smoke gate', () => {
  it('passes all fifteen checks', async () => {
    for (const [name, ep, want] of [
      ['healthz', '/healthz', 200],
      ['readyz', '/readyz', 200],
    ] as const) {
      const res = await fetch(base + ep)
      check(name, res.status === want, `HTTP ${res.status}`)
    }

    const modelsRes = await fetch(`${base}/v1/models`, { headers: auth })
    const modelsBody = await modelsRes.json()
    check('v1/models', modelsRes.status === 200 && modelsBody.data.length >= 2, `HTTP ${modelsRes.status}, ${modelsBody.data?.length} models`)

    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'smoke test' }] }),
    })
    const chatBody = await chatRes.json()
    check('chat (json)', chatRes.status === 200 && chatBody.choices?.[0]?.message?.content?.length > 0 && chatRes.headers.get('x-aifudogs-model-grammar') === 'address', `HTTP ${chatRes.status}`)

    const streamRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'smoke test stream' }], stream: true }),
    })
    const streamText = await streamRes.text()
    check('chat (stream)', streamRes.status === 200 && streamText.includes('data: [DONE]') && streamText.includes('chat.completion.chunk'), `HTTP ${streamRes.status}`)

    const bareRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'legacy' }] }),
    })
    await bareRes.text()
    check('chat (bare legacy)', bareRes.status === 200 && bareRes.headers.get('x-aifudogs-model-grammar') === 'bare', `HTTP ${bareRes.status}`)

    const unknownProvider = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ model: 'nope/mock-chat', messages: [] }),
    })
    const unknownProviderBody = await unknownProvider.json()
    check('unknown provider 404', unknownProvider.status === 404 && unknownProviderBody.error?.code === 'provider_not_found', `HTTP ${unknownProvider.status}, ${unknownProviderBody.error?.code}`)

    const groupRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ model: 'grp_chat/mock-chat', messages: [] }),
    })
    const groupBody = await groupRes.json()
    check('group address 404', groupRes.status === 404 && groupBody.error?.code === 'group_not_supported', `HTTP ${groupRes.status}, ${groupBody.error?.code}`)

    const noAuthRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-chat', messages: [] }),
    })
    check('auth fail-closed', noAuthRes.status === 401, `HTTP ${noAuthRes.status}`)

    const consoleRes = await fetch(`${base}/console`)
    check('console retired', consoleRes.status === 404, `HTTP ${consoleRes.status}`)

    const statusRes = await fetch(`${base}/admin/api/status`, { headers: auth })
    const statusBody = await statusRes.json()
    const panels = ['controlPlane', 'fleet', 'policy', 'providers', 'spend', 'audit', 'plugins', 'guardrails', 'cache']
    check('status nine panels', panels.every((p) => p in statusBody), Object.keys(statusBody).filter((k) => panels.includes(k)).length + ' panels')
    check('audit verified', statusBody.audit.verified === true && statusBody.audit.rows >= 2, `${statusBody.audit.rows} rows, head ${statusBody.audit.chainHead}`)

    const { secret, id: keyId } = await gw.keys.create({ name: 'smoke-rotate', role: 'admin' })
    const oldAuth = { authorization: `Bearer ${secret}` }
    const rotated = await gw.keys.rotate(keyId, { overlapMs: 0 })
    const newAuth = { authorization: `Bearer ${rotated.secret}` }
    const oldRes = await fetch(`${base}/v1/models`, { headers: oldAuth })
    const newRes = await fetch(`${base}/v1/models`, { headers: newAuth })
    check('key rotate (old rejected)', oldRes.status === 401, `HTTP ${oldRes.status}`)
    check('key rotate (new accepted)', newRes.status === 200, `HTTP ${newRes.status}`)

    await (await fetch(`${base}/drain`, { method: 'POST' })).text()
    const drainRes = await fetch(`${base}/readyz`)
    await drainRes.text()
    check('drain → readyz 503', drainRes.status === 503, `HTTP ${drainRes.status}`)

    expect(checks, checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name} ${c.detail}`).join('\n')).toHaveLength(15)
    for (const c of checks) expect(c.ok, `${c.name}: ${c.detail}`).toBe(true)
  })
})
