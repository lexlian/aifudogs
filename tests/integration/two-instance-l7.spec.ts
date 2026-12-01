// SPDX-License-Identifier: Apache-2.0
import { spawn, execFileSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createServer as createTcpProbe } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Redis } from 'ioredis'
import { initI18n } from '@aifudogs/gateway-i18n'
import { budgetKey, windowStart } from '@aifudogs/gateway-budget'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

/**
 * Two data planes behind a real round-robin L7.
 *
 * `two-instance.spec.ts` proves the Redis primitives through the state
 * service; it never puts a balancer in front, so it cannot say whether the
 * *deployment* is stateless. This suite runs two real `aifudogs serve`
 * processes behind a real nginx and drives them through it:
 *
 * 1. one API key is served by both instances — no sticky session;
 * 2. an SSE response is streamed through the hop, not buffered into one lump;
 * 3. the budget counter is one counter: both instances charge the same budget,
 *    so a team cannot double its headroom by landing on the other instance;
 * 4. killing the instance that holds an open reservation mid-stream loses
 *    nothing: the reservation and the used amount stay in Redis, the survivor
 *    keeps serving, and the dead request is never settled twice.
 *
 * **Prerequisites.** `AIFUDOGS_L7_E2E=1`, a reachable Redis (`REDIS_URL`,
 * default `redis://127.0.0.1:6379`), and an `nginx` binary (`AIFUDOGS_NGINX`
 * overrides the `PATH` lookup). It skips without the flag; with the flag, a
 * missing prerequisite fails loudly rather than quietly skipping, because a
 * green run that proved nothing is worse than a red one.
 */

const enabled = process.env.AIFUDOGS_L7_E2E === '1'
const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
const apiKey = 'sk-gw-l7-test'
const orgId = 'acme'
const prefix = `aifudogs_l7_${Date.now()}`
const mainPath = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url))

/** The chunks the slow upstream emits, and the gap between them. */
const UPSTREAM_CHUNKS = 40
const UPSTREAM_GAP_MS = 100

/**
 * A producer/consumer handshake between the in-process upstream and the client
 * reading through the L7. The upstream withholds token N+1 until the client has
 * observed token N at the proxy — an ordering property, not a timing threshold.
 * The one deadline is a deadlock guard: if the hop buffers, the handshake stalls
 * and the guard fires (a failure), so it is never the deciding evidence.
 */
interface StreamHandshake {
  /** When the producer emitted token `index`. */
  readonly emittedAt: number[]
  /** When the client observed token `index` through the L7. */
  readonly observedAt: number[]
  wait(index: number): Promise<void>
  observe(index: number): void
}

/** Build a handshake with a generous per-token deadlock guard. */
function createStreamHandshake(deadlineMs: number): StreamHandshake {
  const emittedAt: number[] = []
  const observedAt: number[] = []
  const waiters: Array<{ index: number; release: () => void; timer: ReturnType<typeof setTimeout> }> = []
  let observed = 0
  return {
    emittedAt,
    observedAt,
    async wait(index) {
      if (observed > index) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`token ${index} never reached the client through the L7`)),
          deadlineMs,
        )
        waiters.push({ index, release: () => { clearTimeout(timer); resolve() }, timer })
      })
    },
    observe(index) {
      observedAt[index] = Date.now()
      observed = index + 1
      for (let position = waiters.length - 1; position >= 0; position--) {
        const waiter = waiters[position]!
        if (waiter.index < observed) {
          waiters.splice(position, 1)
          waiter.release()
        }
      }
    },
  }
}

/** The handshake the streaming test installs on the shared upstream. */
let activeHandshake: StreamHandshake | undefined

/** One process, with a bounded tail of its output for failure messages. */
interface Proc {
  readonly name: string
  readonly child: ChildProcess
  readonly output: string[]
}

/** An ephemeral port, released before the caller binds it. */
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

/** Poll until the URL answers, or fail with the processes' output. */
async function waitFor(url: string, procs: readonly Proc[], timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      const tail = procs.map(proc => `${proc.name}: ${proc.output.join('').slice(-800)}`).join('\n')
      throw new Error(`${url} did not answer in time\n${tail}`)
    }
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

/** Kill a process and wait for it to be gone. */
async function stopped(proc: Proc, timeoutMs = 5_000): Promise<void> {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    proc.child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    proc.child.kill('SIGKILL')
  })
}

/**
 * An OpenAI-compatible upstream that is instant for a buffered completion and
 * slow for a stream, so a stream lasts long enough to kill the instance
 * holding it while the other tests stay fast.
 */
function upstreamOf(): Server {
  return createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const stream = (JSON.parse(body === '' ? '{}' : body) as { stream?: boolean }).stream === true
      const usage = { prompt_tokens: 10, completion_tokens: UPSTREAM_CHUNKS, total_tokens: 10 + UPSTREAM_CHUNKS }
      if (!stream) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          id: 'chatcmpl-fast',
          object: 'chat.completion',
          model: 'slow-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          usage,
        }))
        return
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      let index = 0
      // A streaming test may install a handshake: the upstream then withholds
      // the next token until the client has acknowledged this one through the
      // L7. Every other test leaves this unset and keeps the paced stream.
      const handshake = activeHandshake
      const tick = async (): Promise<void> => {
        if (response.destroyed || response.writableEnded) return
        if (index >= UPSTREAM_CHUNKS) {
          response.write(`data: ${JSON.stringify({ id: 'chatcmpl-slow', choices: [], usage })}\n\n`)
          response.write('data: [DONE]\n\n')
          response.end()
          return
        }
        handshake?.emittedAt.push(Date.now())
        response.write(`data: ${JSON.stringify({
          id: 'chatcmpl-slow',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: `token-${index} ` } }],
        })}\n\n`)
        index++
        if (handshake !== undefined) {
          try {
            await handshake.wait(index - 1)
          } catch {
            // A stalled handshake closes the response; the test's ordering
            // assertions then fail on the short token count.
            response.end()
            return
          }
        }
        setTimeout(() => { void tick() }, UPSTREAM_GAP_MS)
      }
      void tick()
    })
  })
}

describe.skipIf(!enabled)('two instances behind a real round-robin L7', () => {
  let directory = ''
  let nginx: Proc | undefined
  let upstream: Server | undefined
  let client: Redis | undefined
  let instances: Proc[] = []
  const ports = new Map<number, Proc>()
  let l7Port = 0
  let counter = ''

  beforeAll(async () => {
    await initI18n('en')

    let nginxBin: string
    try {
      nginxBin = process.env.AIFUDOGS_NGINX ?? execFileSync('which', ['nginx'], { encoding: 'utf8' }).trim()
    } catch {
      throw new Error('AIFUDOGS_L7_E2E is set but no nginx binary was found; set AIFUDOGS_NGINX')
    }

    client = new Redis(redisUrl, { maxRetriesPerRequest: 2 })
    try {
      await client.ping()
    } catch (error) {
      throw new Error(`AIFUDOGS_L7_E2E is set but Redis at ${redisUrl} is unreachable: ${String(error)}`)
    }

    directory = await mkdtemp(join(tmpdir(), 'aifudogs-l7-'))

    // One budget tag and limit: the snapshot is a single document both
    // instances read. The counters are what must be shared, and they live in
    // Redis by way of `state.redis` (D59).
    const database = new SqliteDatabase(join(directory, 'control.sqlite'))
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    await store.createBudgetTag({ orgId }, { id: 'batch', name: 'batch' })
    await store.createBudgetLimit({ orgId }, {
      id: 'lim-batch',
      targetKind: 'budget_tag',
      targetId: 'batch',
      window: 'daily',
      warnMicros: 400_000,
      hardMicros: 50_000_000,
    })
    await database.close()
    const window = windowStart('daily', new Date(), '', 'UTC')
    counter = `${prefix}:used:${budgetKey(orgId, 'daily', 'budget_tag', 'batch', window)}`

    const slow = upstreamOf()
    upstream = slow
    await new Promise<void>(resolve => slow.listen(0, '127.0.0.1', () => resolve()))
    const address = slow.address()
    const upstreamPort = typeof address === 'object' && address !== null ? address.port : 0

    // D69/D70: YAML deployment config, models in the registry beside it. The
    // budget snapshot is the one document both instances read; the counters
    // they must share live in Redis by way of `bootstrap.state.redis`.
    const configFor = (port: number, name: string): Record<string, unknown> => sixKeyConfig({
      bootstrap: {
        instanceId: `l7-${name}`,
        host: '127.0.0.1',
        port,
        dataDir: join(directory, name),
        ledger: join(directory, name, 'usage.jsonl'),
        apiKeys: [{
          key: apiKey,
          tenant: orgId,
          principalId: 'developer',
          budgetTag: 'batch',
          // A key's authority is its entitlement (v3 §3.1), and a direct ref is
          // legal only while a virtual model declares its pair — hence the VM below.
          models: ['local/slow-chat'],
          operations: ['chat:complete'],
        }],
        state: { redis: { url: redisUrl, prefix } },
      },
      deploymentConfig: { egress: { allowPrivate: true } },
      accessPolicy: { authority: 'control-db', org: orgId },
      budget: {
        source: 'control-db',
        database: join(directory, 'control.sqlite'),
        maxOutputTokens: 1024,
      },
    })
    const registryFor = (): string => `version: 1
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
`
    const portA = await freePort()
    const portB = await freePort()
    l7Port = await freePort()
    for (const name of ['a', 'b']) {
      await mkdir(join(directory, name), { recursive: true })
      await writeFile(join(directory, name, 'registry.yaml'), registryFor())
    }
    const configA = join(directory, 'a', 'gateway.config.yaml')
    const configB = join(directory, 'b', 'gateway.config.yaml')
    await writeSixKeyConfig(configA, configFor(portA, 'a'))
    await writeSixKeyConfig(configB, configFor(portB, 'b'))

    const a = start('a', process.execPath, [mainPath, 'serve', '--only', 'data-plane', '--config', configA], directory)
    const b = start('b', process.execPath, [mainPath, 'serve', '--only', 'data-plane', '--config', configB], directory)
    instances = [a, b]
    ports.set(portA, a)
    ports.set(portB, b)
    const all = (): Proc[] => [...instances, ...(nginx === undefined ? [] : [nginx])]
    await waitFor(`http://127.0.0.1:${portA}/healthz`, all())
    await waitFor(`http://127.0.0.1:${portB}/healthz`, all())

    // The reference shape: round-robin (nginx's default), no sticky session,
    // no buffering, and the peer named in a header so a test can tell which
    // instance answered.
    const conf = `
worker_processes 1;
daemon off;
pid ${join(directory, 'nginx.pid')};
error_log ${join(directory, 'nginx-error.log')} warn;
events { worker_connections 128; }
http {
  access_log off;
  upstream gateway {
    server 127.0.0.1:${portA};
    server 127.0.0.1:${portB};
  }
  server {
    listen 127.0.0.1:${l7Port};
    location / {
      proxy_pass http://gateway;
      proxy_http_version 1.1;
      proxy_set_header Connection "";
      proxy_buffering off;
      proxy_cache off;
      gzip off;
      proxy_read_timeout 300s;
      proxy_connect_timeout 2s;
      add_header X-Upstream $upstream_addr always;
    }
  }
}
`
    const confPath = join(directory, 'nginx.conf')
    await writeFile(confPath, conf)
    nginx = start('nginx', nginxBin, ['-c', confPath, '-p', directory], directory)
    await waitFor(`http://127.0.0.1:${l7Port}/healthz`, all())
  }, 120_000)

  afterAll(async () => {
    for (const proc of instances) await stopped(proc)
    if (nginx !== undefined) await stopped(nginx)
    if (upstream !== undefined) await new Promise<void>(resolve => upstream!.close(() => resolve()))
    if (client !== undefined) {
      const keys = await client.keys(`${prefix}:*`)
      if (keys.length > 0) await client.del(...keys)
      await client.quit().catch(() => client?.disconnect())
    }
    if (directory !== '') await rm(directory, { recursive: true, force: true })
  }, 30_000)

  /** One chat request through the L7. */
  async function chat(stream: boolean): Promise<Response> {
    return fetch(`http://127.0.0.1:${l7Port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      // The v3 address grammar accepts only `<provider>/<model>` or a
      // virtual-model id; a bare model id is refused by the `authorize` phase
      // with the one `404 not_found` body.
      body: JSON.stringify({ model: 'local/slow-chat', messages: [{ role: 'user', content: 'hello' }], stream }),
      signal: AbortSignal.timeout(20_000),
    })
  }

  /** The used amount the shared counter holds. */
  async function used(): Promise<number> {
    return Number(await client!.get(counter) ?? 0)
  }

  /** One instance's ledger: how many rows it holds and what they cost. */
  async function ledger(name: string): Promise<{ lines: number; cost: number }> {
    const text = await readFile(join(directory, name, 'usage.jsonl'), 'utf8').catch(() => '')
    const rows = text.trim() === ''
      ? []
      : text.trim().split('\n').map(line => JSON.parse(line) as { costMicros?: number })
    return { lines: rows.length, cost: rows.reduce((sum, row) => sum + (row.costMicros ?? 0), 0) }
  }

  it('serves one key from both instances with no sticky session', async () => {
    const served = new Set<string>()
    for (let index = 0; index < 4; index++) {
      const response = await chat(false)
      expect(response.status).toBe(200)
      const peer = response.headers.get('x-upstream')
      expect(peer).toMatch(/^127\.0\.0\.1:\d+$/)
      served.add(peer!)
      await response.text()
    }
    // Round-robin over two peers: four requests must not all land on one.
    expect(served.size).toBe(2)
  }, 30_000)

  it('streams through the hop rather than buffering the response', async () => {
    // The upstream withholds token N+1 until the client has observed token N
    // through the L7. A buffering hop would stall the handshake until the
    // deadlock guard fired; the deciding assertion is the ordering below.
    const handshake = createStreamHandshake(5_000)
    activeHandshake = handshake
    try {
      const response = await chat(true)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      const body = response.body
      expect(body).not.toBeNull()

      const reader = body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let seen = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const match = /token-(\d+)/.exec(frame)
          if (match !== null) {
            handshake.observe(Number(match[1]))
            seen++
          }
          boundary = buffer.indexOf('\n\n')
        }
      }
      expect(seen).toBe(UPSTREAM_CHUNKS)
      expect(handshake.observedAt).toHaveLength(UPSTREAM_CHUNKS)
      for (let index = 0; index + 1 < UPSTREAM_CHUNKS; index++) {
        // The ack of token `index` precedes the emission of token `index + 1`.
        expect(handshake.observedAt[index]!).toBeLessThanOrEqual(handshake.emittedAt[index + 1]!)
      }
    } finally {
      activeHandshake = undefined
    }
  }, 30_000)

  it('charges one shared counter from both instances', async () => {
    const beforeA = await ledger('a')
    const beforeB = await ledger('b')
    const counterBefore = await used()
    const peers = new Set<string>()
    for (let index = 0; index < 4; index++) {
      const response = await chat(false)
      expect(response.status).toBe(200)
      peers.add(response.headers.get('x-upstream') ?? '')
      await response.text()
    }
    expect(peers.size).toBe(2)

    // The ledger writer flushes on a 100 ms timer.
    const expected = beforeA.lines + beforeB.lines + 4
    const deadline = Date.now() + 10_000
    let afterA = await ledger('a')
    let afterB = await ledger('b')
    while (afterA.lines + afterB.lines < expected && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
      afterA = await ledger('a')
      afterB = await ledger('b')
    }
    const settled = (afterA.cost - beforeA.cost) + (afterB.cost - beforeB.cost)
    expect(settled).toBeGreaterThan(0)
    // The counter moved by exactly what the two instances recorded. If each
    // instance had its own counter, this would be about half; if both wrote
    // without sharing, it would be double.
    expect(await used() - counterBefore).toBe(settled)
  }, 30_000)

  it('loses no budget reservation when the instance holding it dies mid-stream', async () => {
    const response = await chat(true)
    expect(response.status).toBe(200)
    const peer = response.headers.get('x-upstream') ?? ''
    const peerPort = Number(peer.split(':').pop())
    const target = ports.get(peerPort)
    expect(target).toBeDefined()

    // The budget phase reserves before dispatch, so the reservation exists
    // while the body is still streaming.
    const deadline = Date.now() + 10_000
    let reservations: string[] = []
    while (Date.now() < deadline) {
      reservations = await client!.keys(`${prefix}:res:*`)
      if (reservations.length > 0) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(reservations.length).toBeGreaterThan(0)
    const reserved = await used()
    expect(reserved).toBeGreaterThan(0)

    // Kill the instance serving this stream. The client losing its body is
    // correct; losing the accounting is not.
    await stopped(target!)
    await response.text().catch(() => '')

    // Nothing lost, nothing doubled: the used amount is exactly what the
    // reservation added, and the reservation itself is still in Redis for the
    // survivor (or a reconciler) to account for.
    expect(await used()).toBe(reserved)
    expect((await client!.keys(`${prefix}:res:*`)).length).toBeGreaterThan(0)

    // The survivor keeps serving; nginx marks the dead peer down and retries.
    const retryDeadline = Date.now() + 20_000
    let served = false
    while (Date.now() < retryDeadline) {
      try {
        const next = await chat(false)
        const body = await next.text()
        if (next.status === 200 && body.length > 0) {
          served = true
          break
        }
      } catch {
        // nginx has not marked the peer down yet
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    expect(served).toBe(true)
    // The survivor charged the same counter.
    expect(await used()).toBeGreaterThanOrEqual(reserved)
  }, 60_000)
})
