// SPDX-License-Identifier: Apache-2.0
/**
 * The published asset boots.
 *
 * The first published 0.1.0 asset was broken and nobody noticed until a user
 * unpacked it: the staging recipe flattened `dist/aifudogs.mjs` to the tarball
 * root, so the bundle's own `new URL('../package.json', import.meta.url)`
 * resolved **outside** the tarball and every command died with `Cannot find
 * module '../package.json'`. The layout gate
 * (`scripts/verify-release-asset.ts`) proves the tree; this suite proves the
 * tree **runs** — the published bytes, unpacked from the published tarball,
 * starting a real gateway.
 *
 * It is the one thing a unit test cannot stand in for: the asset's own
 * relative resolution of its manifest (`../package.json`) and of its console
 * (`../console/`) only fail once the files sit beside the bundle.
 *
 * Everything here is built fresh into a temporary directory: the bundle is
 * compiled from the current source, staged by the release recipe, tarred and
 * unpacked exactly as a user would.
 */

import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'
import {
  assetName,
  buildStandalone,
  repositoryVersion,
  stageReleaseAsset,
} from '../../scripts/stage-release-asset.ts'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/** A port the OS just handed out and that nothing is listening on. */
async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolvePort(port))
    })
  })
}

/** Poll until the URL answers with the predicate, or fail with the process log. */
async function until(
  read: () => Promise<number | undefined>,
  label: string,
  timeoutMs = 60_000,
  log?: () => string,
): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let last: number | undefined
  while (Date.now() < deadline) {
    last = await read().catch(() => undefined)
    if (last !== undefined) return last
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  throw new Error(`timed out waiting for ${label} (last: ${String(last)})${log === undefined ? '' : `\n${log()}`}`)
}

/** The status a URL answers with, or `undefined` when it does not answer. */
async function status(url: string, headers: Record<string, string> = {}): Promise<number | undefined> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(2_000) }).catch(() => undefined)
  return response?.status
}

describe('the published release asset', () => {
  const version = repositoryVersion(root)
  const name = assetName(version)
  let workspace = ''
  let unpacked = ''
  let child: ChildProcess | undefined
  let dataPort = 0
  let controlPort = 0
  let output = ''

  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'aifudogs-release-asset-'))
    // The bundle is compiled from the current source into the workspace: the
    // suite proves the tree that would be published now, not a stale `dist/`.
    const bundleDir = join(workspace, 'bundle')
    buildStandalone(root, bundleDir)

    const asset = stageReleaseAsset({ root, outDir: join(workspace, 'stage'), bundleDir })
    const extracted = join(workspace, 'extracted')
    await mkdir(extracted, { recursive: true })
    execFileSync('tar', ['-xzf', asset.tarball, '-C', extracted], { stdio: 'pipe' })
    unpacked = join(extracted, name)

    dataPort = await freePort()
    controlPort = await freePort()
    const work = join(workspace, 'run')
    await mkdir(work, { recursive: true })
    const configPath = join(work, 'gateway.config.yaml')
    await writeSixKeyConfig(configPath, sixKeyConfig({
      bootstrap: {
        dataDir: join(work, 'data'),
        host: '127.0.0.1',
        port: dataPort,
        controlPlane: {
          host: '127.0.0.1',
          port: controlPort,
          adminToken: 'release-asset-admin',
        },
        apiKeys: [
          { key: 'sk-gw-release-asset', tenant: 'dev', principalId: 'developer' },
        ],
      },
    }))

    child = spawn(process.execPath, [join(unpacked, 'dist', 'aifudogs.mjs'), 'serve', '--config', configPath], {
      cwd: work,
      // A new process group, so the suite can SIGKILL the server it started
      // instead of leaving an orphan holding the port.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const collect = (chunk: Buffer): void => {
      output += chunk.toString('utf8')
      if (output.length > 8_000) output = output.slice(-4_000)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
  }, 180_000)

  afterAll(async () => {
    const running = child
    const exited = (candidate: ChildProcess): boolean => candidate.exitCode !== null || candidate.signalCode !== null
    if (running !== undefined && !exited(running)) {
      try {
        // Negative pid signals the whole process group.
        if (running.pid !== undefined) process.kill(-running.pid, 'SIGKILL')
        else running.kill('SIGKILL')
      } catch {
        running.kill('SIGKILL')
      }
      await new Promise<void>((resolveExit, rejectExit) => {
        if (exited(running)) return resolveExit()
        const timer = setTimeout(
          () => rejectExit(new Error('the asset server did not exit after SIGKILL; the port may still be held')),
          5_000,
        )
        running.once('exit', () => {
          clearTimeout(timer)
          resolveExit()
        })
      })
    }
    if (workspace !== '') await rm(workspace, { recursive: true, force: true })
  }, 30_000)

  it('starts a gateway from the unpacked tarball', async () => {
    const health = await until(
      async () => await status(`http://127.0.0.1:${dataPort}/healthz`),
      'the unpacked asset to serve /healthz',
      60_000,
      () => output,
    )
    expect(health).toBe(200)
  }, 120_000)

  it('refuses an unauthenticated data-plane call', async () => {
    // The gateway keeps its admission boundary: no credential, no models.
    expect(await status(`http://127.0.0.1:${dataPort}/v1/models`)).toBe(401)
    // The credential the config carries is admitted — the asset's own key
    // family works, so this is the operation gate, not a refused credential.
    const admitted = await status(`http://127.0.0.1:${dataPort}/v1/models`, {
      authorization: 'Bearer sk-gw-release-asset',
    })
    expect(admitted).not.toBe(401)
  }, 60_000)

  it('serves the console from beside the bundle', async () => {
    // The console is resolved as `../console/` relative to the bundle, so a
    // flattened asset answers 503 here instead of the SPA.
    const console_ = await until(
      async () => await status(`http://127.0.0.1:${controlPort}/console`),
      'the unpacked asset to serve its console',
      60_000,
      () => output,
    )
    expect(console_).toBe(200)
    const page = await fetch(`http://127.0.0.1:${controlPort}/console`).catch(() => undefined)
    const html = page === undefined ? '' : await page.text()
    expect(html).toContain('<html')
  }, 120_000)
})
