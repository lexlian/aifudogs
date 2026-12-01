// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs serve` starts both planes (D-C09-1).
 *
 * This is the composition the component contract promises and the unit test
 * cannot prove: one command, two real listeners, the console on the control
 * plane, and the data plane's catalog actually arriving at it. `--only` is the
 * documented split.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

const cli = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url))
const children: ChildProcess[] = []
const directories: string[] = []

afterEach(async () => {
  while (children.length > 0) {
    const child = children.pop()!
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      child.once('exit', () => resolve())
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        resolve()
      }, 5_000)
    })
  }
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/** A port the OS just handed out and that nothing is listening on. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** Poll until the predicate holds. */
async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Start the real CLI and collect its output for a failure message. */
function start(directory: string, args: readonly string[]): { child: ChildProcess; output: () => string } {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: directory,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let text = ''
  child.stdout?.on('data', (chunk: Buffer) => { text += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { text += chunk.toString() })
  children.push(child)
  return { child, output: () => text }
}

interface Fixture {
  readonly directory: string
  readonly config: string
  readonly dataPort: number
  readonly controlPort: number
}

async function fixture(withControlPlane: boolean): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-both-'))
  directories.push(directory)
  const dataPort = await freePort()
  const controlPort = await freePort()
  const config = join(directory, 'gateway.config.yaml')
  await writeSixKeyConfig(config, sixKeyConfig({
    bootstrap: {
      dataDir: join(directory, 'data'),
      host: '127.0.0.1',
      port: dataPort,
      ...(withControlPlane
        ? {
          controlPlane: {
            host: '127.0.0.1',
            port: controlPort,
            adminToken: 'integration-token',
          },
        }
        : {}),
      apiKeys: [
        {
          key: 'sk-gw-integration',
          tenant: 'dev',
          principalId: 'developer',
        },
      ],
    },
  }))
  return { directory, config, dataPort, controlPort }
}

async function status(url: string, token?: string): Promise<number> {
  try {
    const response = await fetch(url, {
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2_000),
    })
    return response.status
  } catch {
    return 0
  }
}

describe('serve composes both planes', () => {
  it('binds the control plane and the data plane and ships the catalog', async () => {
    const { directory, config, dataPort, controlPort } = await fixture(true)
    const server = start(directory, ['serve', '--config', config])

    await waitFor(async () => (await status(`http://127.0.0.1:${dataPort}/healthz`)) === 200)
    await waitFor(async () => (await status(`http://127.0.0.1:${controlPort}/admin/api/admin/session`, 'integration-token')) === 200)

    expect(await status(`http://127.0.0.1:${controlPort}/console`)).toBe(200)
    // The data plane keeps its own admission boundary.
    expect(await status(`http://127.0.0.1:${dataPort}/v1/models`)).toBe(401)

    // The catalog and the runtime plan travel from the data plane to the
    // control plane through the derived usage-shipping section. A fake pass
    // would have both listeners up and this object empty.
    await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${controlPort}/admin/api/admin/catalog`, {
          headers: { authorization: 'Bearer integration-token' },
          signal: AbortSignal.timeout(2_000),
        })
        if (!response.ok) return false
        const body = await response.json() as { plugins?: unknown[] }
        return Array.isArray(body.plugins) && body.plugins.length > 0
      } catch {
        return false
      }
    })

    expect(server.output()).toContain('(admin console)')
  }, 60_000)

  it('runs the data plane alone with --only data-plane', async () => {
    const { directory, config, dataPort, controlPort } = await fixture(true)
    start(directory, ['serve', '--only', 'data-plane', '--config', config])
    await waitFor(async () => (await status(`http://127.0.0.1:${dataPort}/healthz`)) === 200)
    // Give a wrong implementation time to bind: the assertion is that nothing
    // answers on the configured control-plane port.
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(await status(`http://127.0.0.1:${controlPort}/admin/api/admin/session`, 'integration-token')).toBe(0)
  }, 60_000)
})
