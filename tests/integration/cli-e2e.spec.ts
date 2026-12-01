// SPDX-License-Identifier: Apache-2.0
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

/**
 * The end-to-end flow from `docs/using-the-cli-and-test-client.md`.
 *
 * It drives the real CLI as a child process: create a key, diagnose the
 * config, serve, authenticate, stream, read the console, inspect the ledger,
 * run the test client, then rotate and revoke against the running server.
 *
 * The provider is the built-in mock, so the suite is deterministic and
 * CI-safe. A second, env-gated case runs the same test client against a real
 * OpenAI-compatible model.
 */

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url))
const testClient = fileURLToPath(new URL('../../scripts/test-client.mjs', import.meta.url))

/**
 * The gateway model id for one served model.
 *
 * A gateway model id is one lower-case, slash-free segment because it is the
 * second half of every model address (v3 §1.1); a local catalogue's served
 * names are not constrained that way.
 * @param served - the vendor's model id.
 * @returns the addressable gateway id.
 */
function gatewayModelIdOf(served: string): string {
  const slug = served.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '')
  return slug.length > 0 ? slug : 'local-chat'
}

interface RunningServer {
  readonly base: string
  readonly process: ChildProcess
  readonly output: () => string
}

const servers: RunningServer[] = []
const directories: string[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    server.process.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      if (server.process.exitCode !== null) return resolve()
      server.process.once('exit', () => resolve())
      setTimeout(() => {
        server.process.kill('SIGKILL')
        resolve()
      }, 5_000)
    })
  }
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/** Poll until a predicate holds. */
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** Run a CLI command and parse JSON. */
async function cliJson(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string }> {
  try {
    const result = await run(process.execPath, [cli, ...args], { cwd, timeout: 60_000 })
    return { code: 0, stdout: result.stdout }
  } catch (error) {
    const failure = error as { stdout?: string; code?: number }
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '' }
  }
}

/** Start `serve` on an ephemeral port and wait for the banner. */
async function serve(cwd: string, env: NodeJS.ProcessEnv = {}): Promise<RunningServer> {
  const child = spawn(process.execPath, [cli, 'serve', '--only', 'data-plane', '--config', 'gateway.config.yaml'], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const server: RunningServer = { base: '', process: child, output: () => `${stdout}\n${stderr}` }
  await waitFor(() => /aifudogs gateway on (http:\/\/[^\s]+)/.test(stdout))
  const match = /aifudogs gateway on (http:\/\/[^\s]+)/.exec(stdout)
  if (match === null) throw new Error(`the server did not print its base URL:\n${stdout}\n${stderr}`)
  ;(server as { base: string }).base = match[1]!
  await waitFor(async () => (await fetch(`${server.base}/healthz`).catch(() => undefined))?.status === 200)
  servers.push(server)
  return server
}

/** A ready-to-serve six-key config for one key set (D70). */
function config(port = 0): Record<string, unknown> {
  return sixKeyConfig({
    bootstrap: {
      port,
      dataDir: './data',
      identityFile: './data/identity.json',
      instanceId: 'cli-e2e-data-plane',
    },
  })
}

/** The entitlement one flow's key needs (v3 §3.1). */
interface KeyEntitlement {
  /** The direct `<provider>/<model>` refs the key may call. */
  readonly models: readonly string[]
  /** The virtual models the key may call by address. */
  readonly virtualModels?: readonly string[]
  /** The operations the flow performs. */
  readonly operations: readonly string[]
}

/**
 * Create a key and return its plaintext and id.
 *
 * `keys create` writes the key into the single-host identity document. That
 * document predates the entitlement model, so its CLI writer refuses the
 * entitlement axes; the record it writes is the same shape the plugin maps, so
 * the test seeds the entitlement the key needs (v3 §3.4) into the record it
 * just created. The entitlement is the caller's, because it names the address
 * of the deployment under test. The CLI path to an entitled key is the
 * control-plane store, which `serve --only data-plane` does not start here.
 * @param cwd - the deployment directory.
 * @param entitlement - the model refs, virtual models and operations to grant.
 * @returns the key's plaintext secret and id.
 */
async function createKey(cwd: string, entitlement: KeyEntitlement): Promise<{ secret: string; id: string }> {
  const created = await cliJson([
    'keys', 'create', '--identity', './data/identity.json',
    '--org', 'acme', '--department', 'eng', '--team', 'platform',
    '--project', 'gateway', '--application', 'api',
    '--name', 'e2e', '--json',
  ], cwd)
  expect(created.code).toBe(0)
  const key = JSON.parse(created.stdout) as { secret: string; id: string }
  const path = join(cwd, 'data', 'identity.json')
  const document = JSON.parse(await readFile(path, 'utf8')) as {
    keys: Array<Record<string, unknown>>
  }
  const record = document.keys.find(entry => entry.id === key.id)
  if (record === undefined) throw new Error('the created key is not in the identity document')
  record.models = [...entitlement.models]
  if (entitlement.virtualModels !== undefined) record.virtualModels = [...entitlement.virtualModels]
  record.operations = [...entitlement.operations]
  await writeFile(path, JSON.stringify(document))
  return key
}

describe('the documented CLI + test-client flow', () => {
  it('runs from key creation to a settled usage row, then rotates and revokes live', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aifudogs-e2e-'))
    directories.push(cwd)
    const { secret, id } = await createKey(cwd, {
      models: ['mock/mock-chat'],
      virtualModels: ['grp_all'],
      operations: ['chat:complete', 'models:list'],
    })
    await writeSixKeyConfig(join(cwd, 'gateway.config.yaml'), config())
    // The deployment's registry is the model's one home, and the key's virtual
    // model is declared here so the identity file's reference resolves.
    await writeFile(join(cwd, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: grp_all',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))

    // doctor and config dump
    const doctor = await cliJson(['doctor', '--config', 'gateway.config.yaml', '--json'], cwd)
    expect(doctor.code).toBe(0)
    expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true })

    const dump = await cliJson(['config', 'dump', '--config', 'gateway.config.yaml', '--json'], cwd)
    expect(JSON.parse(dump.stdout)).toMatchObject({
      bootstrap: {
        port: 0,
        identityFile: './data/identity.json',
        instanceId: 'cli-e2e-data-plane',
      },
    })

    // The console/admin key is a node-local environment fact now: the strict
    // six-key schema has no `consoleKey` field (design §1, R24).
    const server = await serve(cwd, { AIFUDOGS_ADMIN_KEY: 'admin-secret' })

    // Data plane authentication.
    const body = { model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }
    const unauthorized = await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(unauthorized.status).toBe(401)

    const auth = { authorization: `Bearer ${secret}` }
    const models = await fetch(`${server.base}/v1/models`, { headers: auth })
    expect(models.status).toBe(200)
    expect(await models.text()).toContain('mock-chat')

    const chat = await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth, 'x-request-id': 'e2e-chat' },
      body: JSON.stringify(body),
    })
    expect(chat.status).toBe(200)
    expect(chat.headers.get('x-request-id')).toBe('e2e-chat')
    const completion = await chat.json() as { choices: Array<{ message: { content: string } }>; usage: { total_tokens: number } }
    expect(completion.choices[0]?.message.content.length).toBeGreaterThan(0)
    expect(completion.usage.total_tokens).toBeGreaterThan(0)

    const stream = await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ ...body, stream: true }),
    })
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toBe('text/event-stream')
    expect(stream.headers.get('x-accel-buffering')).toBe('no')
    expect(await stream.text()).toContain('data: [DONE]')

    // The data plane has no browser surface; /console belongs to the SPA.
    // Removing the page must not open the admin API: no header and the wrong
    // (data-plane) key are both refused with AIFUDOGS_ADMIN_KEY configured.
    expect((await fetch(`${server.base}/console`)).status).toBe(404)
    expect((await fetch(`${server.base}/admin/api/status`)).status).toBe(401)
    expect((await fetch(`${server.base}/admin/api/status`, { headers: auth })).status).toBe(401)
    const statusResponse = await fetch(`${server.base}/admin/api/status`, {
      headers: { authorization: 'Bearer admin-secret' },
    })
    expect(statusResponse.status).toBe(200)
    const status = await statusResponse.json() as Record<string, unknown>
    expect(Object.keys(status)).toEqual(expect.arrayContaining([
      'controlPlane', 'fleet', 'policy', 'providers', 'spend', 'audit', 'plugins', 'guardrails', 'cache',
    ]))

    // Metrics and the access log.
    const metrics = await (await fetch(`${server.base}/metrics`)).text()
    expect(metrics).toContain('gateway_conversations_total')
    // Access records are drained asynchronously (G1); wait for the line rather
    // than assuming the response also flushed the console queue.
    await waitFor(() => server.output().includes('"type":"access"'))
    expect(server.output()).toContain('"requestId":"e2e-chat"')

    // The ledger row carries attribution and the provider usage.
    const ledgerPath = join(cwd, 'data/usage.jsonl')
    await waitFor(async () => {
      try {
        return (await readFile(ledgerPath, 'utf8')).trim().length > 0
      } catch {
        return false
      }
    })
    const row = JSON.parse((await readFile(ledgerPath, 'utf8')).trim().split('\n')[0]!) as Record<string, unknown>
    expect(row).toMatchObject({
      tenant: 'acme',
      model: 'mock-chat',
      estimated: false,
      attribution: { orgId: 'acme', orgUnitId: 'api', path: 'acme/eng/platform/gateway/api', keyId: id },
    })
    expect((row.usage as { totalTokens: number }).totalTokens).toBeGreaterThan(0)

    // The documented test client, end to end.
    const client = await run(process.execPath, [
      testClient, '--base', server.base, '--key', secret, '--admin-key', 'admin-secret',
      '--model', 'mock/mock-chat',
    ], { cwd, timeout: 60_000 })
    expect(client.stdout).toContain('all checks passed')

    // Rotate: both secrets work during the overlap, without a restart.
    const rotatedResult = await cliJson([
      'keys', 'rotate', '--identity', './data/identity.json', '--id', id, '--overlap-ms', '60000', '--json',
    ], cwd)
    expect(rotatedResult.code).toBe(0)
    const rotated = JSON.parse(rotatedResult.stdout) as { secret: string }
    for (const key of [secret, rotated.secret]) {
      const response = await fetch(`${server.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(200)
    }

    // Revoke: the running server sees it on the next request.
    const revoked = await cliJson([
      'keys', 'revoke', '--identity', './data/identity.json', '--id', id, '--json',
    ], cwd)
    expect(revoked.code).toBe(0)
    await waitFor(async () => {
      const response = await fetch(`${server.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rotated.secret}` },
        body: JSON.stringify(body),
      })
      return response.status === 401
    })
  }, 120_000)

  it.skipIf(process.env.AIFUDOGS_LOCAL_LLM_URL === undefined)('runs the same flow against a real model', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aifudogs-e2e-real-'))
    directories.push(cwd)
    const upstreamUrl = process.env.AIFUDOGS_LOCAL_LLM_URL!
    // The model the deployment config names is the vendor's served name; the
    // gateway model id is the address's second segment, one lower-case,
    // slash-free id (v3 §1.1). The target keeps the served name, which is what
    // the dispatcher dials.
    const served = process.env.AIFUDOGS_LOCAL_LLM_MODEL ?? 'gemma-4-e4b-it-4bit'
    const gatewayModel = gatewayModelIdOf(served)
    const address = `local/${gatewayModel}`
    // The key's authority is its entitlement, and a direct ref is legal only
    // while a virtual model declares its pair (v3 §3.2.1, Q10) — so the real
    // model's registry declares the VM that reviews it. The transitional
    // `upstream:` shorthand registers a model but no VM, so it cannot grant an
    // entitled key.
    const { secret } = await createKey(cwd, {
      models: [address],
      operations: ['chat:complete', 'models:list'],
    })
    await writeSixKeyConfig(join(cwd, 'gateway.config.yaml'), sixKeyConfig({
      bootstrap: {
        dataDir: './data',
        identityFile: './data/identity.json',
        instanceId: 'cli-e2e-real-model',
      },
      deploymentConfig: {
        // The local model server is a loopback address, which the egress guard
        // refuses by default (it is the production-safe posture).
        egress: { allowPrivate: true },
      },
    }))
    await writeFile(join(cwd, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: local',
      '    protocol: openai',
      `    baseUrl: ${JSON.stringify(upstreamUrl)}`,
      '    credentialRef: AIFUDOGS_LOCAL_LLM_KEY',
      'models:',
      `  - id: ${gatewayModel}`,
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: local',
      `        model: ${JSON.stringify(served)}`,
      'virtualModels:',
      '  - id: real-models',
      '    models:',
      `      - model: ${gatewayModel}`,
      '',
    ].join('\n'))

    const server = await serve(cwd, {
      AIFUDOGS_ADMIN_KEY: 'admin-secret',
      AIFUDOGS_LOCAL_LLM_KEY: process.env.AIFUDOGS_LOCAL_LLM_KEY ?? '',
    })
    // Use the address the gateway actually lists, not one the test assumed: the
    // deployment's registry is the model's one home.
    const listed = await fetch(`${server.base}/v1/models`, {
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(listed.status).toBe(200)
    const catalog = await listed.json() as { data: Array<{ id: string }> }
    expect(catalog.data.map(entry => entry.id)).toEqual([address])
    const model = catalog.data[0]!.id
    const client = await run(process.execPath, [
      testClient, '--base', server.base, '--key', secret, '--admin-key', 'admin-secret',
      '--model', model, '--message', 'Reply with exactly: pong',
    ], { cwd, timeout: 120_000 })
    expect(client.stdout).toContain('all checks passed')
  }, 180_000)
})
