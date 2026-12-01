// SPDX-License-Identifier: Apache-2.0
/**
 * `SIGHUP` is the documented reload signal (CLI guide §2.9b).
 *
 * A gateway that dies on it is an outage, not a reload — most visibly when the
 * budget authority is the signed bundle, where the composition root installs no
 * source-specific listener. This suite starts the real CLI on an ephemeral port,
 * sends the signal, and proves both halves of the contract: the process is still
 * alive and the next request is served.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { writeIntegrationRegistry } from './helpers/entitlement.ts'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const cliPath = join(root, 'packages/cli/bin/aifudogs.mjs')
const KEY = 'sk-gw-sighup-test'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A free TCP port on loopback. */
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

/** Poll until the predicate holds, or fail with the process log. */
async function until(
  check: () => Promise<boolean>,
  label: string,
  log: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return
    await new Promise(done => setTimeout(done, 50))
  }
  throw new Error(`${label} did not happen in ${timeoutMs} ms:\n${log()}`)
}

/** Wait for a child to exit, force-killing it after the deadline. */
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolveExit => child.once('exit', () => resolveExit()))
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  await exited
  clearTimeout(timer)
}

describe('SIGHUP reloads without stopping the gateway', () => {
  it('survives the signal and serves the next chat request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-sighup-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const port = await freePort()

    await writeIntegrationRegistry(directory, ['mock-chat'])
    await writeSixKeyConfig(join(directory, 'gateway.config.yaml'), sixKeyConfig({
      bootstrap: {
        // `prod` keeps the bundle channel out of the fixture: the node-local
        // shape is the one with a `budget` source and no control-plane poll.
        deployEnv: 'prod',
        instanceId: 'sighup-test',
        host: '127.0.0.1',
        port,
        dataDir: directory,
        apiKeys: [{
          key: KEY,
          tenant: 'acme',
          principalId: 'developer',
          models: ['mock/mock-chat'],
          virtualModels: ['grp_all'],
          operations: ['chat:complete', 'models:list'],
        }],
      },
      accessPolicy: { authority: 'control-db', org: 'acme' },
      modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
      priceCatalog: { authority: 'report' },
    }))

    const child = spawn(process.execPath, [cliPath, 'serve', '--only', 'data-plane', '--config', 'gateway.config.yaml'], {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    cleanup.push(() => stop(child))
    const output: string[] = []
    const collect = (chunk: Buffer): void => { output.push(chunk.toString('utf8')) }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const log = (): string => output.join('').slice(-4_000)

    const base = `http://127.0.0.1:${port}`
    const chat = async (): Promise<number> => (await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'still there?' }] }),
    })).status

    await until(async () => (await fetch(`${base}/healthz`)).ok, 'the listener', log)
    expect(await chat()).toBe(200)

    // The signal that used to be Node's default terminate.
    process.kill(child.pid!, 'SIGHUP')
    await new Promise(done => setTimeout(done, 300))

    expect(child.exitCode).toBeNull()
    expect(child.signalCode).toBeNull()
    // A live PID is not enough: the listener and the request path must still work.
    expect(await chat()).toBe(200)
    expect(await (await fetch(`${base}/healthz`)).status).toBe(200)
  }, 60_000)
})
