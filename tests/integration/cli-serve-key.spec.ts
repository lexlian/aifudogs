// SPDX-License-Identifier: Apache-2.0
/**
 * The CLI, a real key and a real local model — the operator's whole loop.
 *
 * `aifudogs serve` is what an operator runs, and `scripts/test-client.mjs` is
 * what they run against it. This suite is the two together: the CLI starts an
 * embedded control plane and a data plane, keys are issued through the control
 * API with **direct pairs and virtual models** and **different operation
 * grants**, and the test client drives streaming and blocking completions
 * through a live OpenAI-compatible model server.
 *
 * It is the scenario the entitlement work exists for, and it only holds
 * together end to end: a key with `All` must discover its models and chat; a
 * narrow key must chat and be told by name that it may not list; `All` plus a
 * gateway-owned operation must keep both facts; and the console's own issuance
 * path must refuse the redundant `All` + `models:list`.
 *
 * It skips when no local model server answers. Point it at one with:
 *
 *   AIFUDOGS_LOCAL_LLM_URL=http://127.0.0.1:8000/v1 \
 *   AIFUDOGS_LOCAL_LLM_KEY=... \
 *   AIFUDOGS_LOCAL_LLM_MODEL=gemma-4-e4b-it-4bit \
 *   pnpm exec vitest run tests/integration/cli-serve-key.spec.ts
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listProviderModels } from '@aifudogs/gateway-provider'
import { writeRegistry } from './helpers/registry.ts'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const clientPath = join(root, 'scripts/test-client.mjs')
const cliPath = join(root, 'packages/cli/bin/aifudogs.mjs')

const baseUrl = process.env.AIFUDOGS_LOCAL_LLM_URL ?? 'http://127.0.0.1:8000/v1'
const apiKey = process.env.AIFUDOGS_LOCAL_LLM_KEY

/** Model ids that are not chat models. */
const NOT_CHAT = /tts|asr|audio|ocr|whisper|music|demucs|embed|voice|sound|image|vl-ocr/i

/** Pick a chat model from a heterogeneous local catalogue. */
function pickChatModel(ids: readonly string[]): string | undefined {
  const configured = process.env.AIFUDOGS_LOCAL_LLM_MODEL
  if (configured !== undefined) return configured
  const chat = ids.filter(id => !NOT_CHAT.test(id))
  return chat.find(id => /gemma|qwen|llama|instruct|chat/i.test(id)) ?? chat[0]
}

interface LocalLlm {
  readonly baseUrl: string
  readonly apiKey?: string
  readonly model: string
}

/** Probe the local server once, at module load, so the suite can skip. */
async function probeLocalLlm(): Promise<LocalLlm | null> {
  try {
    const models = await listProviderModels({
      baseUrl,
      // The provider takes a credential *reference* and a resolver, not a
      // bare key: `apiKey` is not an option here, and passing one silently
      // leaves the probe unauthenticated (the local server answers 401).
      ...(apiKey !== undefined
        ? {
          credential: {
            credentialRef: 'AIFUDOGS_LOCAL_LLM_KEY',
            resolver: { async resolve() { return apiKey } },
          },
        }
        : {}),
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(2_000) }),
    })
    const model = pickChatModel(models.map(entry => entry.id))
    if (model === undefined) return null
    return { baseUrl, ...(apiKey !== undefined ? { apiKey } : {}), model }
  } catch {
    return null
  }
}

const local = await probeLocalLlm()

/** The gateway id for the served model: lower-case and slash-free. */
function gatewayIdOf(served: string): string {
  return served.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Settled ledger rows, tolerating a not-yet-created file. */
async function ledgerRows(directory: string): Promise<number> {
  const text = await readFile(join(directory, 'usage.jsonl'), 'utf8').catch(() => '')
  return text.trim() === '' ? 0 : text.trim().split('\n').length
}

/** A free TCP port. */
function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolvePort(port))
    })
  })
}

/** Poll until the URL answers with the predicate, or fail with the process log. */
async function until<T>(
  read: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 30_000,
  log?: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await read().catch(() => undefined)
    if (last !== undefined) return last
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  throw new Error(`timed out waiting for ${label} (last: ${String(last)})${log === undefined ? '' : `\n${log()}`}`)
}

/** A running `aifudogs serve` the suite owns. */
interface Serve {
  readonly child: ChildProcess
  readonly base: string
  readonly control: string
  readonly log: () => string
}

/** Spawn the CLI, wait for both listeners, and hand back their bases. */
async function startServe(directory: string, target: LocalLlm, id: string): Promise<Serve> {
  const port = await freePort()
  const controlPort = await freePort()
  const adminToken = 'cli-key-admin'
  const configPath = join(directory, 'gateway.config.yaml')
  await writeFile(configPath, [
    'host: 127.0.0.1',
    `port: ${port}`,
    `dataDir: ${directory}`,
    `ledger: ${join(directory, 'usage.jsonl')}`,
    'egress:',
    '  allowlist:',
    '    - 127.0.0.1',
    '    - localhost',
    'controlPlane:',
    '  host: 127.0.0.1',
    `  port: ${controlPort}`,
    `  adminToken: ${adminToken}`,
    '  signingSecret: cli-key-signing',
    '',
  ].join('\n'))
  await writeRegistry(directory, {
    providers: [{
      id: 'omlx',
      baseUrl: target.baseUrl,
      credentialRef: 'OMLX_API_KEY',
    }],
    models: [
      {
        id,
        canonicalId: `local/${target.model}`,
        capabilities: ['chat'],
        targets: [{ provider: 'omlx', model: target.model, weight: 1 }],
        pricing: { inputPer1k: 0, outputPer1k: 0 },
      },
      // A model no virtual model declares. It exists and is served, so a direct
      // ref to it is refused by the **ceiling** (§3.1), not as an unknown model.
      {
        id: 'outside',
        canonicalId: 'local/outside-the-ceiling',
        capabilities: ['chat'],
        targets: [{ provider: 'omlx', model: target.model, weight: 1 }],
        pricing: { inputPer1k: 0, outputPer1k: 0 },
      },
    ],
    virtualModels: [{ id: 'grp_chat', models: [{ model: id }] }],
  })

  const child = spawn(process.execPath, [cliPath, 'serve', '--config', configPath], {
    cwd: directory,
    // A new process group so the suite can SIGKILL the CLI *and* the gateway it
    // spawns, rather than leaving an orphan holding the listener port.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(target.apiKey !== undefined ? { OMLX_API_KEY: target.apiKey } : {}),
    },
  })
  const output: string[] = []
  const collect = (chunk: Buffer): void => {
    output.push(chunk.toString('utf8'))
    if (output.length > 400) output.splice(0, 200)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  const log = (): string => output.join('').slice(-2_000)

  const base = `http://127.0.0.1:${port}`
  const control = `http://127.0.0.1:${controlPort}`
  await until(
    async () => (await fetch(`${base}/healthz`)).ok ? true : undefined,
    'the gateway listener',
    30_000,
    log,
  )
  return { child, base, control, log }
}

/** The session cookies a control mutation needs. */
interface Jar {
  readonly cookie: string
  readonly csrf: string
}

/** Sign in with the bootstrap admin token. */
async function bootstrap(control: string, token: string): Promise<Jar> {
  const response = await fetch(`${control}/admin/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  if (!response.ok) throw new Error(`bootstrap answered ${response.status}`)
  const cookies = response.headers.getSetCookie()
  const session = cookies.find(value => value.startsWith('aifudogs_admin='))?.split(';')[0]
  const csrfPair = cookies.find(value => value.startsWith('aifudogs_csrf='))?.split(';')[0]
  if (session === undefined || csrfPair === undefined) throw new Error('the bootstrap did not set both cookies')
  return { cookie: `${session}; ${csrfPair}`, csrf: decodeURIComponent(csrfPair.split('=')[1] ?? '') }
}

/** Issue one key through the control API, as the console does. */
async function issueKey(
  serve: Serve,
  jar: Jar,
  body: Record<string, unknown>,
): Promise<{ status: number; plaintext?: string; record?: Record<string, unknown>; body: unknown }> {
  const response = await fetch(`${serve.control}/admin/api/admin/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: jar.cookie, 'x-csrf-token': jar.csrf },
    body: JSON.stringify(body),
  })
  const parsed = await response.json() as { plaintext?: string; record?: Record<string, unknown>; error?: unknown }
  return { status: response.status, ...(parsed.plaintext !== undefined ? { plaintext: parsed.plaintext } : {}), ...(parsed.record !== undefined ? { record: parsed.record } : {}), body: parsed }
}

/**
 * Wait until the data plane admits a key.
 *
 * A 200 or a 403 both prove admission resolved it (the 403 is the operation
 * gate, not the credential); a 401 means the new bundle has not arrived yet.
 */
async function keyIsLive(serve: Serve, key: string): Promise<void> {
  await until(async () => {
    const response = await fetch(`${serve.base}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
    return response.status === 200 || response.status === 403 ? response.status : undefined
  }, 'the data plane to admit the new key')
}

/** Run the operator's test client and collect its report. */
function runClient(args: readonly string[], timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [clientPath, ...args], { cwd: root })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolveRun({ code: code ?? -1, stdout, stderr })
    })
  })
}

describe.skipIf(local === null)('the CLI, a key and a real local model', () => {
  const id = gatewayIdOf(local?.model ?? 'chat')
  const vmAddress = 'grp_chat'
  const directAddress = `omlx/${id}`
  let directory: string
  let serve: Serve | undefined
  let jar: Jar
  let allKey: string
  let narrowKey: string
  let filesKey: string

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'aifudogs-cli-key-'))
    serve = await startServe(directory, local!, id)
    jar = await bootstrap(running().control, 'cli-key-admin')

    // A virtual-model key with `All`: the common case, and the one an
    // OpenAI-compatible client is written against.
    const all = await issueKey(running(), jar, { name: 'all-vm', virtualModels: ['grp_chat'], operations: ['All'] })
    expect(all.status).toBe(200)
    allKey = all.plaintext!

    // A direct address with one named operation: no discovery.
    const narrow = await issueKey(running(), jar, {
      name: 'narrow-direct',
      models: [directAddress],
      operations: ['chat:complete'],
    })
    expect(narrow.status).toBe(200)
    narrowKey = narrow.plaintext!

    // `All` beside a gateway-owned operation it does not imply.
    const files = await issueKey(running(), jar, { name: 'all-plus-files', virtualModels: ['grp_chat'], operations: ['All', 'files:read'] })
    expect(files.status).toBe(200)
    filesKey = files.plaintext!

    await keyIsLive(running(), allKey)
    await keyIsLive(running(), narrowKey)
    await keyIsLive(running(), filesKey)
  }, 120_000)

  afterAll(async () => {
    const child = serve?.child
    // A process that died from a signal has a null exitCode and a set
    // signalCode; only a child with neither is still alive.
    const exited = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null
    if (child !== undefined && !exited(child)) {
      // Negative pid signals the whole process group, so a gateway the CLI
      // spawned cannot survive and keep the port bound for the next run.
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      // Await the real exit event. The deadline rejects instead of resolving:
      // a child that never exits is a failure the suite must surface, not a
      // cleanup that pretends it succeeded.
      await new Promise<void>((resolveExit, rejectExit) => {
        if (exited(child)) return resolveExit()
        const timer = setTimeout(
          () => rejectExit(new Error('aifudogs serve did not exit after SIGKILL; the port may still be held')),
          5_000,
        )
        child.once('exit', () => {
          clearTimeout(timer)
          resolveExit()
        })
      })
    }
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }, 30_000)

  /** The running deployment. The cases only run after `beforeAll`. */
  function running(): Serve {
    if (serve === undefined) throw new Error('the deployment did not start')
    return serve
  }

  it('lists the models an All key may call, and chats both ways through the test client', async () => {
    const streamed = await runClient(['--base', running().base, '--key', allKey, '--model', vmAddress, '--stream'])
    expect(streamed.code, streamed.stdout + streamed.stderr).toBe(0)
    expect(streamed.stdout).toContain('✓ v1/models')
    expect(streamed.stdout).toContain('✓ chat (stream SSE)')
    expect(streamed.stdout).toContain('all checks passed')
    // The model list is shown, not only counted: the VM address and the pinned
    // form of its pair.
    expect(streamed.stdout).toContain('── v1/models ──')
    expect(streamed.stdout).toContain(vmAddress)
    expect(streamed.stdout).toContain('owned_by=aifudogs')
    expect(streamed.stdout).toContain(`also_available_as=${directAddress}`)

    const blocking = await runClient(['--base', running().base, '--key', allKey, '--model', vmAddress, '--no-stream'])
    expect(blocking.code, blocking.stdout + blocking.stderr).toBe(0)
    expect(blocking.stdout).toContain('✓ chat (json)')
    expect(blocking.stdout).toContain('all checks passed')
  }, 180_000)

  it('lists only the key\'s own entitlement, not the whole registry', async () => {
    const response = await fetch(`${running().base}/v1/models`, { headers: { authorization: `Bearer ${allKey}` } })
    expect(response.status).toBe(200)
    const body = await response.json() as {
      object: string
      data: Array<{ id: string; object: string; owned_by?: string; also_available_as?: string[] }>
    }
    expect(body.object).toBe('list')
    // One entry for the held VM; the pinned form of its pair is the alternate,
    // never a second entry (v3 §4.1).
    expect(body.data.map(entry => entry.id)).toEqual([vmAddress])
    expect(body.data[0]).toMatchObject({
      object: 'model',
      owned_by: 'aifudogs',
      also_available_as: [directAddress],
    })

    // The VM detail names its models and the strategy that picks the first;
    // a VM has no single serving model.
    const detail = await fetch(`${running().base}/v1/models/${vmAddress}`, {
      headers: { authorization: `Bearer ${allKey}` },
    })
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
      id: vmAddress,
      object: 'model',
      models: [{ model: id, providers: ['omlx'] }],
      upstream_routing: { strategy: 'disabled' },
      also_available_as: [directAddress],
    })

    // The provider detail is the pinned form: it names the upstream model that
    // actually runs, and the VM that also reaches the pair.
    const pinned = await fetch(`${running().base}/v1/models/${directAddress}`, {
      headers: { authorization: `Bearer ${allKey}` },
    })
    expect(pinned.status).toBe(200)
    expect(await pinned.json()).toMatchObject({
      id: directAddress,
      object: 'model',
      serving_model: local!.model,
      also_available_as: [vmAddress],
    })
  }, 60_000)

  it('lets a narrow key chat and refuses discovery by name', async () => {
    // The same client run, against a key that holds one model and one
    // operation: the chat checks pass, and the one failure is the truthful
    // refusal, with the operation named.
    const run = await runClient(['--base', running().base, '--key', narrowKey, '--model', directAddress, '--no-stream'])
    expect(run.code, run.stdout + run.stderr).toBe(1)
    expect(run.stdout).toContain('✓ chat (json)')
    expect(run.stdout).toContain('✗ v1/models')
    expect(run.stdout).toContain('role_lacks_permission')
    expect(run.stdout).toContain('models:list')
    expect(run.stdout).toContain('the key is missing the operation: models:list')

    const rowsBefore = await ledgerRows(directory)
    const listed = await fetch(`${running().base}/v1/models`, { headers: { authorization: `Bearer ${narrowKey}` } })
    expect(listed.status).toBe(403)
    const listedBody = await listed.json()
    expect(listedBody).toMatchObject({
      error: { code: 'forbidden', details: { code: 'role_lacks_permission', operation: 'models:list' } },
    })
    // A refused discovery neither leaks the key nor reaches the ledger (no
    // dispatch was admitted).
    expect(JSON.stringify(listedBody)).not.toContain(narrowKey)
    expect(await ledgerRows(directory)).toBe(rowsBefore)
  }, 120_000)

  it('keeps All beside a gateway-owned operation, and still discovers and chats', async () => {
    const listed = await fetch(`${running().base}/v1/models`, { headers: { authorization: `Bearer ${filesKey}` } })
    expect(listed.status).toBe(200)
    const run = await runClient(['--base', running().base, '--key', filesKey, '--model', vmAddress, '--stream'])
    expect(run.code, run.stdout + run.stderr).toBe(0)
    expect(run.stdout).toContain('✓ v1/models')
    expect(run.stdout).toContain('✓ chat (stream SSE)')
  }, 180_000)

  it('enforces the operation matrix on a live key', async () => {
    // The narrow key holds one chat operation: a different operation on the
    // same address is refused by the grant.
    const rowsBefore = await ledgerRows(directory)
    const narrowEmbed = await fetch(`${running().base}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${narrowKey}` },
      body: JSON.stringify({ model: directAddress, input: 'hello' }),
    })
    expect(narrowEmbed.status).toBe(403)
    const narrowEmbedBody = await narrowEmbed.json()
    expect(narrowEmbedBody).toMatchObject({
      error: { details: { code: 'role_lacks_permission', operation: 'embeddings:create' } },
    })
    expect(JSON.stringify(narrowEmbedBody)).not.toContain(narrowKey)
    expect(await ledgerRows(directory)).toBe(rowsBefore)

    // The `All` key holds the operation, but this model declares only `chat`,
    // so the capability is the next check: a 400, never a 403.
    const allEmbed = await fetch(`${running().base}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${allKey}` },
      body: JSON.stringify({ model: vmAddress, input: 'hello' }),
    })
    expect(allEmbed.status).toBe(400)
    expect(await allEmbed.json()).toMatchObject({
      error: { details: { code: 'capability', operation: 'embeddings:create' } },
    })
  }, 60_000)

  it('tells a chat caller why, and discovery nothing', async () => {
    // The registry serves `outside`, and no virtual model declares it: the
    // address is real but this key does not hold it. The chat path names the missing
    // pair; discovery answers the one 404 body it uses for every miss.
    const rowsBefore = await ledgerRows(directory)
    const chat = await fetch(`${running().base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${allKey}` },
      body: JSON.stringify({ model: 'omlx/outside', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(chat.status).toBe(403)
    const chatBody = await chat.json()
    expect(chatBody).toMatchObject({
      error: { details: { code: 'no_covering_grant', model: 'omlx/outside' } },
    })
    // No dispatch and no key leak: the refusal neither settles a ledger row
    // nor echoes the caller's credential.
    expect(JSON.stringify(chatBody)).not.toContain(allKey)
    expect(await ledgerRows(directory)).toBe(rowsBefore)

    const detail = await fetch(`${running().base}/v1/models/omlx/outside`, {
      headers: { authorization: `Bearer ${allKey}` },
    })
    expect(detail.status).toBe(404)
    expect(await detail.json()).toMatchObject({
      error: { code: 'not_found', details: { model: 'omlx/outside' } },
    })
  }, 60_000)

  it('refuses a direct ref outside the virtual-model ceiling at issuance', async () => {
    // `omlx/outside` exists and is served, but no virtual model declares the
    // pair, so the key service refuses it: an operator may only grant what an
    // admin already approved (Q10).
    const refused = await issueKey(running(), jar, {
      name: 'outside-ceiling',
      models: ['omlx/outside'],
      operations: ['chat:complete'],
    })
    expect(refused.status).toBe(400)
    const message = (refused.body as { error?: { message?: string } }).error?.message ?? ''
    expect(message).toContain('is not declared by any virtual model')
  }, 60_000)

  it('refuses All beside models:list, because All already implies it', async () => {
    const refused = await issueKey(running(), jar, {
      name: 'redundant',
      virtualModels: ['grp_chat'],
      operations: ['All', 'models:list'],
    })
    expect(refused.status).toBe(400)
    const message = (refused.body as { error?: { message?: string } }).error?.message ?? ''
    expect(message).toContain('already covers')
    expect(message).toContain('models:list')
  }, 60_000)
})
