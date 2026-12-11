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
 * The second published defect was quieter: the tarball carried code and no
 * **deployment**. `npm install -g aifudogs && aifudogs serve` had no identity
 * and no model to route, so the one-liner the README promises died with
 * `no credential family` — a refusal, not a crash, which is why nobody
 * noticed. The tree now carries `config/gateway.config.yaml` and the
 * `config/registry.yaml` it points at, and the bundle finds them relative to
 * *itself*. The second describe below proves it: an **empty** working
 * directory, **no** `--config`, and the published bytes boot a gateway whose
 * model list comes from the packaged registry.
 *
 * It is the one thing a unit test cannot stand in for: the asset's own
 * relative resolution of its manifest (`../package.json`), of its console
 * (`../console/`) and of its deployment (`../config/`) only fail once the
 * files sit beside the bundle.
 *
 * Everything here is built fresh into a temporary directory: the bundle is
 * compiled from the current source, staged by the release recipe, tarred and
 * unpacked exactly as a user would.
 */

import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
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
const version = repositoryVersion(root)
const name = assetName(version)

/** The temporary tree the published bytes are built into. */
let workspace = ''
/** The unpacked tarball — the tree a user ends up with. */
let unpacked = ''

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

/**
 * Start a command from the unpacked asset.
 *
 * The child gets its own process group, so the suite can SIGKILL the server
 * it started instead of leaving an orphan holding the port.
 * @param args - the command's arguments.
 * @param cwd - the working directory to run it in.
 * @param env - the environment overrides.
 * @returns the child process.
 */
function spawnAsset(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): ChildProcess {
  return spawn(process.execPath, [join(unpacked, 'dist', 'aifudogs.mjs'), ...args], {
    cwd,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * Stop a child and everything it spawned.
 * @param child - the child to stop.
 */
async function stop(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined) return
  const exited = (candidate: ChildProcess): boolean =>
    candidate.exitCode !== null || candidate.signalCode !== null
  if (exited(child)) return
  try {
    // Negative pid signals the whole process group.
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
  await new Promise<void>((resolveExit, rejectExit) => {
    if (exited(child)) return resolveExit()
    const timer = setTimeout(
      () => rejectExit(new Error('the asset server did not exit after SIGKILL; the port may still be held')),
      5_000,
    )
    child.once('exit', () => {
      clearTimeout(timer)
      resolveExit()
    })
  })
}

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
}, 180_000)

afterAll(async () => {
  if (workspace !== '') await rm(workspace, { recursive: true, force: true })
}, 30_000)

describe('the published release asset', () => {
  let child: ChildProcess | undefined
  let dataPort = 0
  let controlPort = 0
  let output = ''

  beforeAll(async () => {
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

    child = spawnAsset(['serve', '--config', configPath], work)
    const collect = (chunk: Buffer): void => {
      output += chunk.toString('utf8')
      if (output.length > 8_000) output = output.slice(-4_000)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
  }, 60_000)

  afterAll(async () => {
    await stop(child)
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

describe('the published one-liner', () => {
  /** The admin token the control plane starts with. */
  const adminToken = 'one-liner-admin'
  let cwd = ''
  let control: ChildProcess | undefined
  let data: ChildProcess | undefined
  let dataPort = 0
  let controlPort = 0
  let controlLog = ''
  let dataLog = ''

  beforeAll(async () => {
    // An empty working directory: no `config/` beside it, so the deployment
    // the CLI reads can only be the one the package carries.
    cwd = join(workspace, 'one-liner')
    await mkdir(cwd, { recursive: true })
    dataPort = await freePort()
    controlPort = await freePort()

    const collect = (chunk: Buffer, into: string): string => {
      const text = into + chunk.toString('utf8')
      return text.length > 8_000 ? text.slice(-4_000) : text
    }

    control = spawnAsset(['control', 'serve', '--port', String(controlPort)], cwd, {
      AIFUDOGS_CONTROL_ADMIN_KEY: adminToken,
    })
    control.stdout?.on('data', (chunk: Buffer) => { controlLog = collect(chunk, controlLog) })
    control.stderr?.on('data', (chunk: Buffer) => { controlLog = collect(chunk, controlLog) })

    // The control plane opens the shared control database the data plane
    // reads its budget snapshot from; the snapshot is the readiness signal.
    await until(
      async () => {
        const code = await status(`http://127.0.0.1:${controlPort}/admin/api/admin/budgets/snapshot`, {
          authorization: `Bearer ${adminToken}`,
        })
        return code === 200 ? code : undefined
      },
      'the control plane to publish a budget snapshot',
      60_000,
      () => controlLog,
    )

    data = spawnAsset(['serve', '--only', 'data-plane', '--port', String(dataPort)], cwd)
    data.stdout?.on('data', (chunk: Buffer) => { dataLog = collect(chunk, dataLog) })
    data.stderr?.on('data', (chunk: Buffer) => { dataLog = collect(chunk, dataLog) })

    await until(
      async () => await status(`http://127.0.0.1:${dataPort}/healthz`),
      'the one-liner to serve /healthz',
      60_000,
      () => dataLog,
    )
  }, 120_000)

  afterAll(async () => {
    await stop(data)
    await stop(control)
  }, 30_000)

  it('reads the deployment the package carries, not one beside the working directory', async () => {
    const report = execFileSync(
      process.execPath,
      [join(unpacked, 'dist', 'aifudogs.mjs'), 'config', 'check', '--json'],
      { cwd, encoding: 'utf8' },
    )
    const parsed = JSON.parse(report) as { ok?: boolean; path?: string; found?: boolean }
    expect(parsed.ok).toBe(true)
    expect(parsed.found).toBe(true)
    // The deployment is resolved relative to the bundle, one level up.
    expect(parsed.path).toBe(join(await realpath(unpacked), 'config', 'gateway.config.yaml'))
  }, 60_000)

  it('boots a gateway with no configuration at hand', async () => {
    expect(await status(`http://127.0.0.1:${dataPort}/healthz`)).toBe(200)
    // The identity family came from the packaged deployment, so the
    // admission boundary is the gateway's own and not an empty one.
    expect(await status(`http://127.0.0.1:${dataPort}/v1/models`)).toBe(401)
  }, 60_000)

  it('routes the models the packaged registry defines', async () => {
    const response = await fetch(`http://127.0.0.1:${dataPort}/v1/models`, {
      headers: { authorization: 'Bearer sk-gw-dev-local' },
      signal: AbortSignal.timeout(5_000),
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    // `v_chat` is defined in `config/registry.yaml` — the file that travels
    // *beside* the config, resolved from the config's own directory. A tarball
    // that shipped the config alone would answer with no model at all.
    expect(body).toContain('v_chat')
  }, 60_000)
})
