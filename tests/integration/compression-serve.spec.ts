// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatMessage } from '@aifudogs/gateway-core'
import { liveZoneIndexOf } from '@aifudogs/gateway-core'
import { segmentPrefix } from '@aifudogs/gateway-cache'
import { compressMessages, resolveProfile } from '@aifudogs/gateway-compression'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

/**
 * Component 05, end to end: a real `aifudogs serve` process reads the
 * `compression` config, runs the `compress` phase before `cacheLookup`, writes
 * the compression facts to the ledger, and applies gzip to non-streaming
 * responses only.
 *
 * The provider is the built-in mock, so this needs no model server. The
 * ledger is the observable: a green unit test on the compressor would not
 * prove the composition root passed it to the request path (AP8 lesson).
 */

const cli = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url))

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
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** Start `serve` on an ephemeral port and wait for the banner. */
async function serve(cwd: string): Promise<RunningServer> {
  const child = spawn(process.execPath, [cli, 'serve', '--only', 'data-plane', '--config', 'gateway.config.yaml'], {
    cwd,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const server: RunningServer = { base: '', process: child, output: () => `${stdout}\n${stderr}` }
  await waitFor(() => /aifudogs gateway on (http:\/\/[^\s]+)/.test(stdout))
  const match = /aifudogs gateway on (http:\/\/[^\s]+)/.exec(stdout)
  if (match === null) throw new Error(`the server did not print its base URL:\n${stdout}\n${stderr}`)
  ;(server as { base: string }).base = match[1]!
  await waitFor(async () => (await fetch(`${server.base}/healthz`).catch(() => undefined))?.status === 200)
  servers.push(server)
  return server
}

/** Run `serve` until it exits; return its exit code and combined output. */
async function serveFailure(cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, [cli, 'serve', '--only', 'data-plane', '--config', 'gateway.config.yaml'], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const code = await new Promise<number | null>((resolve) => {
    child.once('exit', (exitCode) => resolve(exitCode))
    setTimeout(() => {
      child.kill('SIGKILL')
      resolve(child.exitCode)
    }, 15_000)
  })
  return { code, output: `${stdout}\n${stderr}` }
}

/** A local stand-in for the control plane that captures the catalog POST. */
interface CatalogCapture {
  readonly url: string
  readonly bodies: () => Array<Record<string, unknown>>
  readonly close: () => Promise<void>
}

async function captureCatalog(): Promise<CatalogCapture> {
  const bodies: Array<Record<string, unknown>> = []
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => { raw += chunk.toString() })
    req.on('end', () => {
      if (req.method === 'POST' && req.url?.endsWith('/admin/runtime-report') === true) {
        try {
          bodies.push(JSON.parse(raw) as Record<string, unknown>)
        } catch {
          // A malformed body is a failure the test will surface via waitFor.
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/admin/api`,
    bodies: () => bodies,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => (error === undefined ? resolve() : reject(error)))
      server.closeAllConnections()
    }),
  }
}

/** A registry with enough models to make `/v1/models` clear the gzip threshold. */
function registry(): string {
  const models = Array.from({ length: 80 }, (_, index) => [
    `  - id: mock-${index}`,
    `    canonicalId: mock/model-${index}`,
    '    capabilities:',
    '      - chat',
    '    targets:',
    '      - provider: mock',
    '        weight: 1',
  ].join('\n')).join('\n')
  return [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    models,
    'virtualModels:',
    '  - id: grp_all',
    '    models:',
    ...Array.from({ length: 80 }, (_, index) => `      - model: mock-${index}`),
    '',
  ].join('\n')
}

/** The compression block the end-to-end test uses (stage-1 defaults lowered). */
const ENABLED_COMPRESSION = {
  enabled: true,
  stage: 'extractive',
  minTokens: 1,
  minSavings: 0,
}

/** Global tokenizer mode `local` (gpt-tokenizer), wired by the composition root. */
const LOCAL_TOKENIZER = {
  mode: 'local',
}

/**
 * A complete `provider` block: it passes config validation, so the startup
 * failure comes from the factory's named RangeError (the mode is not wired on
 * the pre-route request path), not from a missing field.
 */
const PROVIDER_TOKENIZER = {
  mode: 'provider',
  provider: {
    apiKeyEnv: 'AIFUDOGS_TEST_PROVIDER_KEY',
    model: 'claude-3-5-sonnet',
  },
}

/**
 * A six-key config for the data plane. An empty `compressionBlock` omits the
 * section entirely; a `usageShipUrl` makes `serve` POST its catalog snapshot
 * there; a non-empty `tokenizerBlock` selects the global tokenizer mode.
 */
function config(
  compressionBlock: Record<string, unknown> = ENABLED_COMPRESSION,
  usageShipUrl?: string,
  tokenizerBlock?: Record<string, unknown>,
): Record<string, unknown> {
  return sixKeyConfig({
    bootstrap: {
      dataDir: './data',
      apiKeys: [
        {
          key: 'sk-gw-compress',
          tenant: 'acme',
          principalId: 'developer',
          // The key entitlement is the data-plane authority (v3 §3.4).
          virtualModels: ['grp_all'],
          operations: ['chat:complete', 'models:list'],
        },
      ],
      ...(tokenizerBlock === undefined || Object.keys(tokenizerBlock).length === 0
        ? {}
        : { tokenizer: tokenizerBlock }),
      ...(usageShipUrl === undefined ? {} : { usageShip: { url: usageShipUrl, token: 'sk-test' } }),
    },
    deploymentConfig: {
      ...(Object.keys(compressionBlock).length === 0 ? {} : { compression: compressionBlock }),
      server: { compression: 'gzip' },
    },
  })
}

const AUTH = { authorization: 'Bearer sk-gw-compress' }

/** Start a data plane against a capture server and read its catalog status. */
async function catalogCompressionStatus(compressionBlock: Record<string, unknown>): Promise<unknown> {
  const capture = await captureCatalog()
  try {
    const cwd = await mkdtemp(join(tmpdir(), 'aifudogs-compression-catalog-'))
    directories.push(cwd)
    await writeSixKeyConfig(join(cwd, 'gateway.config.yaml'), config(compressionBlock, capture.url))
    await writeFile(join(cwd, 'registry.yaml'), registry())
    await serve(cwd)
    await waitFor(() => capture.bodies().length > 0)
    return capture.bodies()[0]!.compression
  } finally {
    await capture.close()
  }
}

describe('the compression plugin on a live gateway', () => {
  it('runs the compress phase from config, records the fact, and gzips JSON only', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'aifudogs-compression-'))
    directories.push(cwd)
    await writeSixKeyConfig(join(cwd, 'gateway.config.yaml'), config())
    await writeFile(join(cwd, 'registry.yaml'), registry())
    const server = await serve(cwd)

    const system = 'You must answer in JSON.'
    const live = JSON.stringify(
      Array.from({ length: 120 }, (_, index) => ({
        id: index,
        status: 'ok',
        message: index === 61 ? 'fatal: upstream reset' : `result ${index}`,
      })),
    )
    const chat = await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock/mock-0',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: live },
        ],
      }),
    })
    expect(chat.status).toBe(200)

    const ledgerPath = join(cwd, 'data/usage.jsonl')
    await waitFor(async () => {
      try {
        return (await readFile(ledgerPath, 'utf8')).trim().length > 0
      } catch {
        return false
      }
    })
    const row = JSON.parse((await readFile(ledgerPath, 'utf8')).trim().split('\n')[0]!) as {
      compression?: { applied: boolean; stage: string; tokensBefore: number; tokensAfter: number; contentType?: string }
    }
    expect(row.compression).toMatchObject({ applied: true, stage: 'extractive', contentType: 'json' })
    expect(row.compression!.tokensBefore).toBeGreaterThan(row.compression!.tokensAfter)

    // C3: a non-streaming JSON response is gzipped when the config says so.
    const models = await fetch(`${server.base}/v1/models`, {
      headers: { ...AUTH, 'accept-encoding': 'gzip' },
    })
    expect(models.status).toBe(200)
    expect(models.headers.get('content-encoding')).toBe('gzip')
    // v3 §4.1: the held VM is one address and its pairs are the pinned
    // alternates, so the body is still large enough to clear the threshold.
    const body = await models.json() as { data: Array<{ id: string; also_available_as?: string[] }> }
    expect(body.data).toHaveLength(1)
    expect(body.data[0]!.id).toBe('grp_all')
    expect(body.data[0]!.also_available_as).toHaveLength(80)

    // SSE is never compressed by the gateway, even when gzip is enabled.
    const stream = await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: JSON.stringify({ model: 'mock/mock-0', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    expect(stream.headers.get('content-encoding')).toBeNull()
    expect(await stream.text()).toContain('data: [DONE]')
  }, 120_000)

  it('reports compression as enabled in the catalog when configured', async () => {
    expect(await catalogCompressionStatus(ENABLED_COMPRESSION))
      .toEqual({ enabled: true, stage: 'extractive' })
  }, 120_000)

  it('reports compression as disabled in the catalog when config disables it', async () => {
    expect(await catalogCompressionStatus({ enabled: false, stage: 'extractive' }))
      .toEqual({ enabled: false, stage: 'extractive' })
  }, 120_000)

  it('omits catalog compression status when the config block is absent', async () => {
    expect(await catalogCompressionStatus({})).toBeUndefined()
  }, 120_000)

  it('uses the configured local tokenizer for the compression fact counts on CJK text', async () => {
    const cjkLive = JSON.stringify(
      Array.from({ length: 120 }, (_, index) => ({
        id: index,
        status: index === 61 ? '严重错误：上游连接重置' : '处理成功',
        message: index === 61 ? '致命错误：上游服务已重置' : `第 ${index} 项处理结果正常完成`,
      })),
    )
    const messages: ChatMessage[] = [
      { role: 'system', content: '请始终以 JSON 格式回答。' },
      { role: 'user', content: cjkLive },
    ]

    // Heuristic baseline: compress the same messages in-process with the
    // compressor's default counter (core estimateTokens — the `heuristic`
    // mode the gateway uses when no tokenizer is configured).
    const baseline = compressMessages(messages, { profile: resolveProfile({ minTokens: 1, minSavings: 0 }) })
    expect(baseline.result.applied).toBe(true)

    // The same request through a real server whose config selects the local
    // tokenizer. Only the counter differs; the compression itself is structural.
    const cwd = await mkdtemp(join(tmpdir(), 'aifudogs-compression-tokenizer-'))
    directories.push(cwd)
    await writeSixKeyConfig(join(cwd, 'gateway.config.yaml'), config(ENABLED_COMPRESSION, undefined, LOCAL_TOKENIZER))
    await writeFile(join(cwd, 'registry.yaml'), registry())
    const server = await serve(cwd)

    const chat = await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-0', messages }),
    })
    expect(chat.status).toBe(200)

    const ledgerPath = join(cwd, 'data/usage.jsonl')
    await waitFor(async () => {
      try {
        return (await readFile(ledgerPath, 'utf8')).trim().length > 0
      } catch {
        return false
      }
    })
    const row = JSON.parse((await readFile(ledgerPath, 'utf8')).trim().split('\n')[0]!) as {
      compression?: { applied: boolean; stage: string; tokensBefore: number; tokensAfter: number }
    }
    expect(row.compression?.applied).toBe(true)

    // o200k_base scores CJK text differently from the CJK-1:1 heuristic, so the
    // injected counter changes the recorded counts. Assert a concrete
    // difference, not a direction — a shorter/more accurate count is fine.
    expect(row.compression!.tokensBefore).not.toBe(baseline.result.tokensBefore)
    expect(row.compression!.tokensAfter).not.toBe(baseline.result.tokensAfter)
  }, 120_000)

  it('fails startup loudly when tokenizer mode is provider', async () => {
    // A complete provider block passes config validation, so the failure must
    // come from createSyncTokenizer's named RangeError (not a missing field,
    // and never a silent fallback to heuristic) — AP8.
    const cwd = await mkdtemp(join(tmpdir(), 'aifudogs-tokenizer-provider-'))
    directories.push(cwd)
    await writeSixKeyConfig(join(cwd, 'gateway.config.yaml'), config(ENABLED_COMPRESSION, undefined, PROVIDER_TOKENIZER))
    await writeFile(join(cwd, 'registry.yaml'), registry())
    const outcome = await serveFailure(cwd, { ...process.env, AIFUDOGS_TEST_PROVIDER_KEY: 'sk-test' })
    expect(outcome.code).not.toBe(0)
    expect(outcome.output).toContain('tokenizer.provider')
    // Startup failed before the banner: there is no running gateway to hand back.
    expect(outcome.output).not.toMatch(/aifudogs gateway on http/)
  }, 30_000)
})

/**
 * Live-zone / stable-prefix invariant (§2.1). These are pure functions, but the
 * contract spans the compressor and the prefix segmenter: a unit test inside
 * either package alone would only prove half of it. The compressor may rewrite
 * exactly the live zone, and the segmenter must never mark any of it stable.
 */
describe('live zone / stable prefix invariant', () => {
  /** A payload large and structured enough for the extractive stage to prune. */
  const compressible = (): string => JSON.stringify(
    Array.from({ length: 120 }, (_, index) => ({
      id: index,
      status: 'ok',
      message: index === 61 ? 'fatal: upstream reset' : `result ${index}`,
    })),
  )

  const profile = resolveProfile({ minTokens: 1, minSavings: 0 })
  const tool = (content: string): ChatMessage => ({ role: 'tool', content, toolCallId: 'call_1' })

  const shapes: ReadonlyArray<{
    readonly name: string
    readonly messages: readonly ChatMessage[]
    readonly live: number
  }> = [
    {
      name: 'user-last',
      messages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: compressible() }],
      live: 1,
    },
    {
      name: 'tool-last-with-user',
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: compressible() },
        { role: 'assistant', content: 'Let me look that up.' },
        tool(compressible()),
      ],
      live: 3,
    },
    {
      name: 'tool-last-without-user',
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'assistant', content: 'Calling the tool now.' },
        tool(compressible()),
      ],
      live: 2,
    },
    {
      name: 'assistant-last',
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: compressible() },
        { role: 'assistant', content: 'Here is the answer.' },
      ],
      // D-C05-9: the live zone is the last message only when its role is
      // user/tool. A trailing assistant means there is no live zone.
      live: -1,
    },
    { name: 'system-only', messages: [{ role: 'system', content: 'You are helpful.' }], live: -1 },
    { name: 'empty', messages: [], live: -1 },
  ]

  it('never puts the live-zone message in the stable prefix, nor rewrites a stable message', () => {
    for (const shape of shapes) {
      const { messages, live, name } = shape
      expect(liveZoneIndexOf(messages), name).toBe(live)
      const { stableMessages } = segmentPrefix(messages)
      const liveMessage = live >= 0 ? messages[live] : undefined
      if (liveMessage !== undefined) expect(stableMessages.includes(liveMessage), name).toBe(false)
      const { messages: compressed, result } = compressMessages(messages, { profile })
      if (live < 0) {
        // No live zone: the compressor must rewrite nothing at all.
        expect(result.applied, name).toBe(false)
        expect(compressed, name).toEqual(messages)
      }
      for (let index = 0; index < messages.length; index++) {
        if (!stableMessages.includes(messages[index]!)) continue
        expect(compressed[index], `${name}: stable message ${index}`).toEqual(messages[index])
      }
    }
  })

  it('leaves the prefix hash unchanged for a user-less, tool-last conversation', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'assistant', content: 'Calling the tool now.' },
      tool(compressible()),
    ]
    // The last message is a tool, so it is still the live zone despite there
    // being no user message at all.
    expect(liveZoneIndexOf(messages)).toBe(2)
    const before = segmentPrefix(messages)
    // Without the shared live-zone guard, no user meant the whole conversation
    // was stable — including the very tool message the compressor rewrites.
    expect(before.stableMessages.includes(messages[2]!)).toBe(false)
    expect(before.variableMessages.includes(messages[2]!)).toBe(true)
    const after = compressMessages(messages, { profile })
    expect(after.result.applied).toBe(true)
    expect(segmentPrefix(after.messages).prefixHash).toBe(before.prefixHash)
  })
})
