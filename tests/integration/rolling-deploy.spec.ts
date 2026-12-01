// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createServer as createTcpProbe } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

/**
 * A rolling deploy drops no in-flight request.
 *
 * The drain half is unit-tested (`in-flight.spec.ts`); this is the deployment
 * half, through a real nginx:
 *
 * 1. a stream is in flight through the edge tier;
 * 2. the instance is signalled to terminate (the same path as `/drain`), and
 *    its readiness leaves the rotation **before** its listener closes;
 * 3. the edge tier is reloaded to the replacement instance;
 * 4. the in-flight stream still ends with every token, and new traffic is
 *    served by the replacement;
 * 5. an idle `/drain` reports the outcome, readiness flips, and a new
 *    data-plane request is refused `503 unavailable`.
 *
 * A second test sends two signals: the first drains, the second is the
 * operator's hard stop.
 *
 * **Prerequisites.** `AIFUDOGS_L7_E2E=1` and an `nginx` binary
 * (`AIFUDOGS_NGINX` overrides the `PATH` lookup). No Redis: this is one
 * request's lifecycle, not shared accounting. It skips without the flag; with
 * the flag, a missing prerequisite fails loudly.
 */

const enabled = process.env.AIFUDOGS_L7_E2E === '1'
const apiKey = 'sk-gw-rolling-test'
const mainPath = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url))
const UPSTREAM_CHUNKS = 40
const UPSTREAM_GAP_MS = 100

/** One process, with a bounded output tail for failure messages. */
interface Proc {
  readonly name: string
  readonly child: ChildProcess
  readonly output: string[]
}

/** A port nobody is listening on. */
async function freePort(): Promise<number> {
  const server = createTcpProbe()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>(resolve => server.close(() => resolve()))
  if (port === 0) throw new Error('could not allocate a port')
  return port
}

/** Poll until a predicate holds, or fail. */
async function until(check: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Spawn one process, capturing a bounded tail of its output. */
function start(name: string, command: string, args: readonly string[], cwd: string): Proc {
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const output: string[] = []
  const collect = (chunk: Buffer): void => {
    output.push(chunk.toString('utf8'))
    if (output.length > 200) output.splice(0, 100)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  return { name, child, output }
}

/** Wait for a process to exit, then return its code. */
async function exited(proc: Proc, timeoutMs = 10_000): Promise<boolean> {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return true
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    proc.child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

/** A SIGKILL fallback, for teardown. */
async function stop(proc: Proc): Promise<void> {
  if (await exited(proc, 100)) return
  proc.child.kill('SIGKILL')
  await exited(proc, 5_000)
}

/** An OpenAI-compatible upstream that streams slowly enough to deploy into. */
function upstreamOf(): Server {
  return createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    request.resume()
    request.on('end', () => {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      let index = 0
      const tick = (): void => {
        if (response.destroyed || response.writableEnded) return
        if (index >= UPSTREAM_CHUNKS) {
          response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: UPSTREAM_CHUNKS } })}\n\n`)
          response.write('data: [DONE]\n\n')
          response.end()
          return
        }
        response.write(`data: ${JSON.stringify({
          id: 'chatcmpl-rolling',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: `token-${index} ` } }],
        })}\n\n`)
        index++
        setTimeout(tick, UPSTREAM_GAP_MS)
      }
      tick()
    })
  })
}

/** The pieces one test needs. */
interface Deployment {
  readonly directory: string
  readonly l7Port: number
  readonly upstream: Server
  readonly instances: Map<string, { proc: Proc; port: number }>
  nginx: Proc | undefined
}

/** Start an upstream, two idle gateways, and nginx pointed at one of them. */
async function deployable(name: string): Promise<Deployment> {
  const directory = await mkdtemp(join(tmpdir(), `aifudogs-${name}-`))
  const upstream = upstreamOf()
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
  const address = upstream.address()
  const upstreamPort = typeof address === 'object' && address !== null ? address.port : 0
  const l7Port = await freePort()
  const instances = new Map<string, { proc: Proc; port: number }>()
  for (const instance of ['a', 'b']) {
    await mkdir(join(directory, instance), { recursive: true })
    const port = await freePort()
    // D69/D70: the deployment config is YAML and names no models; the registry
    // beside it is the only place a model is defined.
    const config = sixKeyConfig({
      bootstrap: {
        instanceId: `rolling-${instance}`,
        host: '127.0.0.1',
        port,
        dataDir: join(directory, instance),
        ledger: join(directory, instance, 'usage.jsonl'),
        apiKeys: [{
          key: apiKey,
          tenant: 'acme',
          principalId: 'developer',
          // A key's authority is its entitlement (v3 §3.1), and a direct ref is
          // legal only while a virtual model declares its pair — hence the VM below.
          models: ['local/slow-chat'],
          operations: ['chat:complete'],
        }],
      },
      // The upstream is loopback, which the production-safe egress guard refuses.
      deploymentConfig: { egress: { allowPrivate: true } },
      accessPolicy: { authority: 'control-db', org: 'acme' },
    })
    const path = join(directory, instance, 'gateway.config.yaml')
    await writeSixKeyConfig(path, config)
    await writeFile(join(directory, instance, 'registry.yaml'), `version: 1
providers:
  - id: local
    protocol: openai
    baseUrl: http://127.0.0.1:${upstreamPort}/v1
models:
  - id: slow-chat
    capabilities: [chat]
    tiers: [balanced]
    pricing:
      inputPer1k: 1
      outputPer1k: 1
    targets:
      - provider: local
        model: slow-chat
virtualModels:
  - id: slow-models
    models:
      - model: slow-chat
`)
    const proc = start(instance, process.execPath, [mainPath, 'serve', '--only', 'data-plane', '--config', path], directory)
    instances.set(instance, { proc, port })
    await until(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/healthz`)).ok
      } catch {
        return false
      }
    }, `instance ${instance}`)
  }
  return { directory, l7Port, upstream, instances, nginx: undefined }
}

/** Write the nginx config for one upstream and (re)load it. */
async function configureEdge(deployment: Deployment, instance: string, nginxBin: string): Promise<void> {
  const port = deployment.instances.get(instance)!.port
  const config = `
worker_processes 1;
daemon off;
pid ${join(deployment.directory, 'nginx.pid')};
error_log ${join(deployment.directory, 'nginx-error.log')} warn;
events { worker_connections 128; }
http {
  access_log off;
  upstream gateway {
    server 127.0.0.1:${port} max_fails=1 fail_timeout=30s;
    keepalive 8;
  }
  server {
    listen 127.0.0.1:${deployment.l7Port};
    location / {
      proxy_pass http://gateway;
      proxy_http_version 1.1;
      proxy_set_header Connection "";
      proxy_buffering off;
      proxy_cache off;
      gzip off;
      proxy_read_timeout 300s;
      add_header X-Upstream $upstream_addr always;
    }
  }
}
`
  const path = join(deployment.directory, 'nginx.conf')
  await writeFile(path, config)
  if (deployment.nginx === undefined) {
    deployment.nginx = start('nginx', nginxBin, ['-c', path, '-p', deployment.directory], deployment.directory)
    await until(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${deployment.l7Port}/healthz`)).ok
      } catch {
        return false
      }
    }, 'nginx')
    return
  }
  // SIGHUP re-reads the config: new workers take new connections, old workers
  // finish the streams they already hold. That is a rolling deploy's edge half.
  deployment.nginx.child.kill('SIGHUP')
  await new Promise(resolve => setTimeout(resolve, 150))
}

/** One streamed chat request through the edge. */
async function openStream(deployment: Deployment): Promise<{ response: Response; read: () => Promise<string> }> {
  const response = await fetch(`http://127.0.0.1:${deployment.l7Port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    // The v3 address grammar accepts only `<provider>/<model>` or a
    // virtual-model id; a bare model id is refused by the `authorize` phase
    // with the one `404 not_found` body.
    body: JSON.stringify({ model: 'local/slow-chat', messages: [{ role: 'user', content: 'hello' }], stream: true }),
    signal: AbortSignal.timeout(30_000),
  })
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const read = async (): Promise<string> => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text
      text += decoder.decode(value, { stream: true })
      return text
    }
  }
  return { response, read }
}

describe.skipIf(!enabled)('a rolling deploy drops no in-flight request', () => {
  let nginxBin = ''
  const deployments: Deployment[] = []

  beforeAll(async () => {
    await initI18n('en')
    try {
      nginxBin = process.env.AIFUDOGS_NGINX ?? execFileSync('which', ['nginx'], { encoding: 'utf8' }).trim()
    } catch {
      throw new Error('AIFUDOGS_L7_E2E is set but no nginx binary was found; set AIFUDOGS_NGINX')
    }
  }, 30_000)

  afterAll(async () => {
    for (const deployment of deployments) {
      for (const { proc } of deployment.instances.values()) await stop(proc)
      if (deployment.nginx !== undefined) await stop(deployment.nginx)
      await new Promise<void>(resolve => deployment.upstream.close(() => resolve()))
      await rm(deployment.directory, { recursive: true, force: true })
    }
  }, 60_000)

  it('keeps the stream alive while readiness leaves rotation and the edge reloads', async () => {
    const deployment = await deployable('rolling')
    deployments.push(deployment)
    await configureEdge(deployment, 'a', nginxBin)
    const stream = await openStream(deployment)
    // The stream is established: the first content has arrived.
    const first = await stream.read()
    expect(first).toContain('token-0')

    // `SIGTERM` is the same drain the edge calls: readiness 503 first, then a
    // wait for the in-flight requests. The listener stays up for those.
    deployment.instances.get('a')!.proc.child.kill('SIGTERM')
    const portA = deployment.instances.get('a')!.port
    await until(async () => {
      const response = await fetch(`http://127.0.0.1:${portA}/readyz`)
      return response.status === 503
    }, 'readiness to leave rotation')
    // Liveness is never coupled to the drain.
    expect((await fetch(`http://127.0.0.1:${portA}/healthz`)).status).toBe(200)
    // A new data-plane request on the draining instance is refused.
    const refused = await fetch(`http://127.0.0.1:${portA}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'local/slow-chat', messages: [], stream: true }),
    })
    expect(refused.status).toBe(503)
    expect(await refused.json()).toMatchObject({ error: { code: 'unavailable' } })

    // The edge rotates to the replacement while the stream is still in flight.
    await configureEdge(deployment, 'b', nginxBin)

    // Drain the rest: every token arrived, and the stream ended normally.
    let body = first
    for (;;) {
      const next = await stream.read()
      if (next === body) break
      body = next
    }
    for (let index = 0; index < UPSTREAM_CHUNKS; index++) expect(body).toContain(`token-${index}`)
    expect(body).toContain('[DONE]')

    // The drained instance is gone, and the replacement serves new traffic.
    await until(async () => await exited(deployment.instances.get('a')!.proc, 100), 'the drained instance to exit')
    const served = await fetch(`http://127.0.0.1:${deployment.l7Port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'local/slow-chat', messages: [{ role: 'user', content: 'after' }], stream: false }),
      signal: AbortSignal.timeout(20_000),
    })
    expect(served.status).toBe(200)
    expect(served.headers.get('x-upstream')).toContain(String(deployment.instances.get('b')!.port))
  }, 90_000)

  it('reports an idle drain and refuses traffic after it', async () => {
    const deployment = await deployable('drain-route')
    deployments.push(deployment)
    await configureEdge(deployment, 'a', nginxBin)
    const portA = deployment.instances.get('a')!.port
    // `/drain` is POST-only (the CLI signal handler shares
    // the route): the shipped contract is POST → 200 `{ status: 'drained' }`.
    const drained = await fetch(`http://127.0.0.1:${portA}/drain`, { method: 'POST' })
    expect(drained.status).toBe(200)
    expect(await drained.json()).toMatchObject({ status: 'drained', inFlight: 0 })
    expect((await fetch(`http://127.0.0.1:${portA}/readyz`)).status).toBe(503)
    const refused = await fetch(`http://127.0.0.1:${portA}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'local/slow-chat', messages: [], stream: true }),
    })
    expect(refused.status).toBe(503)
  }, 60_000)

  it('treats a second signal as the operator’s hard stop', async () => {
    const deployment = await deployable('hard-stop')
    deployments.push(deployment)
    await configureEdge(deployment, 'a', nginxBin)
    const stream = await openStream(deployment)
    expect(await stream.read()).toContain('token-0')
    const instance = deployment.instances.get('a')!
    instance.proc.child.kill('SIGTERM')
    // The first signal drains; the second has the default disposition, which
    // terminates. A process still waiting on a 4-second stream must be gone
    // promptly, not after the grace window.
    instance.proc.child.kill('SIGTERM')
    expect(await exited(instance.proc, 5_000)).toBe(true)
    await stream.response.body?.cancel().catch(() => undefined)
  }, 60_000)
})
