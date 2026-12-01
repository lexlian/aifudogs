// SPDX-License-Identifier: Apache-2.0
/**
 * Wave 0 of the structured-logging contract: pin the observable logging
 * behaviour before relying on it.
 *
 * The evidence standard is strict — capture-only spies and merged
 * stdout/stderr do not count. This spec drives the real `serve` child process
 * with separate pipes, makes a real authenticated chat request, and inspects
 * the bytes on each stream. The one-shot `--json` case proves the machine
 * surface of a short-lived command is not polluted by the new pipeline.
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url))

interface CapturedProcess {
  readonly process: ChildProcess
  readonly stdout: () => string
  readonly stderr: () => string
}

const servers: CapturedProcess[] = []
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** Parse the JSON object lines a stream carries, ignoring human banner text. */
function jsonLines(stream: () => string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const line of stream().split('\n')) {
    const text = line.trim()
    if (text.length === 0 || !text.startsWith('{')) continue
    try {
      const value: unknown = JSON.parse(text)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        out.push(value as Record<string, unknown>)
      }
    } catch {
      // Human banner text is not part of the logging contract.
    }
  }
  return out
}

async function cliJson(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string }> {
  try {
    const result = await run(process.execPath, [cli, ...args], { cwd, timeout: 60_000 })
    return { code: 0, stdout: result.stdout }
  } catch (error) {
    const failure = error as { stdout?: string; code?: number }
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '' }
  }
}

async function createKey(cwd: string): Promise<string> {
  const created = await cliJson([
    'keys', 'create', '--identity', './data/identity.json',
    '--org', 'acme', '--department', 'eng', '--team', 'platform',
    '--project', 'gateway', '--application', 'api',
    '--name', 'logging-contract', '--json',
  ], cwd)
  expect(created.code).toBe(0)
  const key = JSON.parse(created.stdout) as { secret: string; id: string }
  const path = join(cwd, 'data', 'identity.json')
  const document = JSON.parse(await readFile(path, 'utf8')) as { keys: Array<Record<string, unknown>> }
  const record = document.keys.find(entry => entry.id === key.id)
  if (record === undefined) throw new Error('the created key is not in the identity document')
  record.models = ['mock/mock-chat']
  record.virtualModels = ['grp_all']
  record.operations = ['chat:complete', 'models:list']
  await writeFile(path, JSON.stringify(document))
  return key.secret
}

async function serve(cwd: string, env: NodeJS.ProcessEnv = {}): Promise<CapturedProcess & { base: string }> {
  const child = spawn(process.execPath, [cli, 'serve', '--only', 'data-plane', '--config', 'gateway.config.yaml'], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const captured: CapturedProcess = {
    process: child,
    stdout: () => stdout,
    stderr: () => stderr,
  }
  try {
    await waitFor(() => /http:\/\/127\.0\.0\.1:\d+/.test(stdout), 8_000)
  } catch {
    throw new Error(`the server did not print its base URL:\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
  }
  const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)
  if (match === null) throw new Error(`the server did not print its base URL:\n${stdout}\n${stderr}`)
  const base = `http://127.0.0.1:${match[1]}`
  await waitFor(async () => (await fetch(`${base}/healthz`).catch(() => undefined))?.status === 200)
  servers.push(captured)
  return Object.assign(captured, { base })
}

async function deployment(): Promise<{ cwd: string; secret: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'aifudogs-logging-'))
  directories.push(cwd)
  const secret = await createKey(cwd)
  await writeSixKeyConfig(join(cwd, 'gateway.config.yaml'), sixKeyConfig({
    bootstrap: {
      port: 0,
      dataDir: './data',
      identityFile: './data/identity.json',
      instanceId: 'logging-contract',
    },
    deploymentConfig: {
      observability: { metrics: { enabled: false } },
      logging: { level: 'info', format: 'json' },
    },
  }))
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
  return { cwd, secret }
}

describe('structured logging contract (design §12 acceptance 1, 2, 4, 10)', () => {
  it('emits one flat access record per request on stdout and none on stderr', async () => {
    const { cwd, secret } = await deployment()
    const server = await serve(cwd, { AIFUDOGS_ADMIN_KEY: 'admin-canary-9f3a' })
    const before = jsonLines(server.stdout).filter(line => line.type === 'access').length

    const response = await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        'x-request-id': 'logging-contract-1',
      },
      body: JSON.stringify({
        model: 'mock/mock-chat',
        messages: [{ role: 'user', content: 'canary-prompt-7b12' }],
      }),
    })
    expect(response.status).toBe(200)
    await response.text()
    await waitFor(() => jsonLines(server.stdout).filter(line => line.type === 'access').length === before + 1)

    const access = jsonLines(server.stdout).filter(line => line.type === 'access')
    expect(access).toHaveLength(before + 1)
    const record = access[access.length - 1]!
    expect(record).toMatchObject({
      v: 1,
      type: 'access',
      level: 'info',
      component: 'gateway.http',
      event: 'request.completed',
      requestId: 'logging-contract-1',
      tenant: 'acme',
      route: 'chat.completions',
      model: 'mock/mock-chat',
      status: 200,
      aborted: false,
    })
    expect(typeof record.ts).toBe('string')
    expect(typeof record.durationMs).toBe('number')
    expect(Array.isArray(record.phases)).toBe(true)

    // Diagnostics never masquerade as an access line on stderr.
    expect(jsonLines(server.stderr).filter(line => line.type === 'access')).toHaveLength(0)
  })

  it('keeps credentials and prompt content out of every captured stream', async () => {
    const { cwd, secret } = await deployment()
    const server = await serve(cwd, { AIFUDOGS_ADMIN_KEY: 'admin-canary-9f3a' })
    await fetch(`${server.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
        'x-request-id': 'logging-contract-2',
      },
      body: JSON.stringify({
        model: 'mock/mock-chat',
        messages: [{ role: 'user', content: 'canary-prompt-7b12' }],
      }),
    }).then(response => response.text())
    await waitFor(() => jsonLines(server.stdout).some(line => line.requestId === 'logging-contract-2'))

    const output = `${server.stdout()}\n${server.stderr()}`
    expect(output).not.toContain(secret)
    expect(output).not.toContain('admin-canary-9f3a')
    expect(output).not.toContain('canary-prompt-7b12')
  })

  it('leaves a one-shot --json command stdout unpolluted', async () => {
    const { cwd } = await deployment()
    const dump = await cliJson(['config', 'dump', '--config', 'gateway.config.yaml', '--json'], cwd)
    expect(dump.code).toBe(0)
    // The whole stdout is exactly one JSON document: no access or lifecycle
    // lines are interleaved with the command's machine surface.
    const parsed: unknown = JSON.parse(dump.stdout)
    expect(parsed).not.toBeNull()
    expect(jsonLines(() => dump.stdout).filter(line => line.type === 'access' || line.type === 'lifecycle')).toHaveLength(0)
  })
})
