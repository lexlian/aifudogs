// SPDX-License-Identifier: Apache-2.0
/**
 * The bundle operator surface, end to end through the real CLI.
 *
 * The control plane signs; the CLI only uploads documents. This suite proves
 * import → validate → activate → rollback over the admin API, the two-approver
 * rule, and the loopback guard for `deployEnv: dev`.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { Ed25519Verifier, gatewayBundleUnsignedPayload, generateEd25519KeyPair } from '@aifudogs/gateway-audit'
import type { GatewayConfigBundle } from '@aifudogs/gateway-audit'
import { loadConfig } from '../../packages/cli/src/config.ts'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { RunningControlPlane } from '../../packages/cli/src/control.ts'
import { writeIntegrationRegistry } from './helpers/entitlement.ts'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

const cli = fileURLToPath(new URL('../../packages/cli/src/main.ts', import.meta.url))
const children: ChildProcess[] = []
const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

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
  while (cleanup.length > 0) await cleanup.pop()!()
})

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

interface Fixture {
  readonly directory: string
  readonly configPath: string
  readonly adminToken: string
  readonly kid: string
  readonly publicKeyPem: string
  readonly control: RunningControlPlane
}

async function fixture(approvals: 'single' | 'two', deployEnv: 'dev' | 'test' = 'test'): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-bundle-cli-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  const keys = generateEd25519KeyPair()
  const keyPath = join(directory, 'config.key')
  await writeFile(keyPath, keys.privateKeyPem, { mode: 0o600 })
  const port = await freePort()
  const adminToken = 'bundle-cli-admin'
  const kid = 'integration-config-key'
  const configPath = join(directory, 'control.config.yaml')
  await writeSixKeyConfig(configPath, sixKeyConfig({
    bootstrap: {
      deployEnv,
      dataDir: directory,
      controlPlane: {
        host: '127.0.0.1',
        port,
        adminToken,
        config: {
          signingKey: keyPath,
          kid,
          approvals,
        },
      },
    },
    accessPolicy: { authority: 'control-db', org: 'acme' },
  }))
  const loaded = loadConfig(configPath)
  const control = await startControlPlane({ config: loaded.config, configPath })
  cleanup.push(() => control.dispose())
  return { directory, configPath, adminToken, kid, publicKeyPem: keys.publicKeyPem, control }
}

interface CliResult {
  readonly code: number | null
  readonly json: Record<string, unknown> | undefined
  readonly array: readonly unknown[] | undefined
  readonly output: string
}

async function runCli(group: 'config' | 'keys', configPath: string, args: readonly string[]): Promise<CliResult> {
  const child = spawn(process.execPath, [cli, group, ...args, '--config', configPath, '--json'], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  // Warnings go to stderr (Node prints the experimental-SQLite notice there on
  // 24.x). Only stdout is the JSON document; merging the two made the parse
  // depend on which Node version happened to warn.
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => resolve(child.exitCode), 20_000)
    child.once('exit', (value) => { clearTimeout(timer); resolve(value) })
  })
  const output = stdout + stderr
  let json: Record<string, unknown> | undefined
  let array: readonly unknown[] | undefined
  // `--json` is pretty-printed, so parse the whole stream first. Fall back to
  // the last JSON value on one line if the command also emitted a log line.
  try {
    const parsed: unknown = JSON.parse(stdout.trim())
    if (Array.isArray(parsed)) array = parsed
    else if (parsed !== null && typeof parsed === 'object') json = parsed as Record<string, unknown>
  } catch {
    // A command may print a note beside the JSON (`keys --offline` names the
    // publishing step), so take the object between the first `{` and the last
    // `}` before falling back to one-line values.
    const start = stdout.indexOf('{')
    const end = stdout.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed: unknown = JSON.parse(stdout.slice(start, end + 1))
        if (Array.isArray(parsed)) array = parsed
        else if (parsed !== null && typeof parsed === 'object') {
          json = parsed as Record<string, unknown>
        }
      } catch {
        // Not one embedded object; try the line-by-line fallback below.
      }
    }
    for (const line of stdout.trim().split('\n')) {
      try {
        const parsed: unknown = JSON.parse(line)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>
        }
      } catch {
        // Structured logs from the control plane are not the command result.
      }
    }
  }
  return { code, json, array, output }
}

/** Run `aifudogs config … --json`. */
async function runConfig(configPath: string, args: readonly string[]): Promise<CliResult> {
  return await runCli('config', configPath, args)
}

/** Run `aifudogs keys … --json`. */
async function runKeys(configPath: string, args: readonly string[]): Promise<CliResult> {
  return await runCli('keys', configPath, args)
}

describe('aifudogs config bundle commands', () => {
  it('imports, validates, activates and rolls back a signed version', async () => {
    const fx = await fixture('single')
    const managed = join(fx.directory, 'managed.yaml')
    await writeFile(managed, 'cache:\n  exposePlanHeader: false\n')
    const imported = await runConfig(fx.configPath, ['import', '--file', managed])
    expect(imported.code).toBe(0)
    expect(imported.json?.['version']).toBe(1)
    const validated = await runConfig(fx.configPath, ['validate', '--version', '1'])
    expect(validated.code).toBe(0)
    expect(validated.json?.['ok']).toBe(true)
    const activated = await runConfig(fx.configPath, [
      'activate', '--version', '1', '--reason', 'cli integration', '--yes',
    ])
    expect(activated.code).toBe(0)
    expect(activated.json?.['activeVersion']).toBe(1)

    const headers = { authorization: `Bearer ${fx.adminToken}` }
    const response = await fetch(`${fx.control.base}/admin/api/admin/bundle`, { headers })
    expect(response.status).toBe(200)
    const envelope = await response.json() as GatewayConfigBundle
    expect(envelope.version).toBe(1)
    expect(envelope.kid).toBe(fx.kid)
    expect(envelope.signature).toMatch(/^ed25519:/)
    const verifier = new Ed25519Verifier({ publicKey: fx.publicKeyPem, kid: fx.kid })
    expect(verifier.verify(
      gatewayBundleUnsignedPayload(envelope),
      envelope.signature.replace(/^ed25519:/, ''),
      fx.kid,
    )).toBe(true)

    const rolled = await runConfig(fx.configPath, [
      'rollback', '--to', '1', '--reason', 'cli rollback', '--yes',
    ])
    expect(rolled.code).toBe(0)
    expect(rolled.json?.['activeVersion']).toBe(2)
    const history = await runConfig(fx.configPath, ['history'])
    expect(history.code).toBe(0)
    expect(history.array?.length).toBeGreaterThanOrEqual(2)
  })

  it('requires a distinct approver in two-approver deployments', async () => {
    const fx = await fixture('two')
    const managed = join(fx.directory, 'managed.yaml')
    await writeFile(managed, 'retry:\n  maxAttempts: 2\n')
    expect((await runConfig(fx.configPath, ['import', '--file', managed])).code).toBe(0)
    expect((await runConfig(fx.configPath, ['validate', '--version', '1'])).code).toBe(0)
    const without = await runConfig(fx.configPath, [
      'activate', '--version', '1', '--reason', 'needs approval', '--yes',
    ])
    expect(without.code).toBe(1)
    const withApprover = await runConfig(fx.configPath, [
      'activate', '--version', '1', '--reason', 'approved', '--yes', '--approver', 'second-approver',
    ])
    expect(withApprover.code).toBe(0)
    expect(withApprover.json?.['activeVersion']).toBe(1)
  })

  it('publishes a key that `keys --offline` wrote straight to the store', async () => {
    const fx = await fixture('single', 'dev')
    // The offline path is an authoring act: the key lands in the store, and no
    // process recompiles the policy cache. The note the command prints names
    // `config publish` as the recovery step, so publish must re-read the store
    // rather than sign the plane's cached accessPolicy again.
    const created = await runKeys(fx.configPath, [
      'create', '--name', 'offline-key', '--virtual-model', 'grp_all',
      '--operations', 'chat:complete', '--offline',
    ])
    expect(created.code).toBe(0)
    const id = created.json?.['id']
    expect(typeof id).toBe('string')

    const published = await runConfig(fx.configPath, ['publish', '--reason', 'offline key', '--yes'])
    expect(published.code).toBe(0)

    const response = await fetch(`${fx.control.base}/admin/api/admin/bundle`, {
      headers: { authorization: `Bearer ${fx.adminToken}` },
    })
    expect(response.status).toBe(200)
    const envelope = await response.json() as GatewayConfigBundle
    const section = envelope.sections.accessPolicy as unknown as {
      readonly document?: { readonly keys?: ReadonlyArray<{ readonly id?: string }> }
    }
    expect(section.document?.keys?.map(key => key.id)).toContain(id)
  })

  it('refuses a dev listener on a non-loopback host', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-bundle-dev-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    await writeIntegrationRegistry(directory, ['mock-chat'])
    const configPath = join(directory, 'dev.config.yaml')
    await writeSixKeyConfig(configPath, sixKeyConfig({
      bootstrap: {
        deployEnv: 'dev',
        dataDir: directory,
        controlPlane: {
          host: '0.0.0.0',
          port: 0,
        },
      },
    }))
    const loaded = loadConfig(configPath)
    // The guard is intentional: dev auto-signs and generates a key, so it must
    // never be reachable from a non-loopback interface.
    await expect(startControlPlane({ config: loaded.config, configPath })).rejects.toThrow(/loopback/)
  })

  it('refuses a dev data-plane listener on a non-loopback host', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-bundle-dev-data-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    await writeIntegrationRegistry(directory, ['mock-chat'])
    const configPath = join(directory, 'dev.data.config.yaml')
    await writeSixKeyConfig(configPath, sixKeyConfig({
      bootstrap: {
        deployEnv: 'dev',
        host: '0.0.0.0',
        dataDir: directory,
      },
    }))
    const loaded = loadConfig(configPath)
    // A data-plane-only process never starts the control plane, so the guard
    // must run on this listener too; dev auto-sign only ever signs loopback code.
    await expect(startGateway({ config: loaded.config, configPath })).rejects.toThrow(/loopback/)
  })
})
