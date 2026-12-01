// SPDX-License-Identifier: Apache-2.0
/**
 * One `aifudogs serve` process per spec: embedded control plane, data plane,
 * built console and an isolated temp dataDir. No synthetic wiring — this is
 * the deployment an operator actually runs (design doc §2 and §7).
 *
 * Addresses handed to specs:
 *   `gateway`   data plane ( /healthz, /v1/*, /metrics )
 *   `base`      control plane ( /console, /admin/api/admin/session )
 *   `controlApi` admin API root under `base` ( /admin/api/admin/* )
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sixKeyConfig, writeSixKeyConfig } from '../../helpers/config.ts'
import { writeRegistry } from '../../helpers/registry.ts'
import type { RegistryFixture, RegistryProviderFixture } from '../../helpers/registry.ts'
import { REPO_ROOT } from './config.ts'
import type { E2EConfig } from './config.ts'
import { startUpstream } from './upstream.ts'
import type { Upstream } from './upstream.ts'

/** Optional registry overrides, applied on top of the upstream-backed default. */
export interface StackOptions {
  readonly registry?: {
    providers?: readonly any[]
    models?: readonly any[]
    virtualModels?: readonly any[]
  }
  /**
   * bundle-outage seam. `false` starts the listener with
   * `AIFUDOGS_CONSOLE_DIR` pointing at a path that has no `index.html`, so
   * `/console/*` has no SPA; the admin API still comes up. Defaults to `true`.
   * Construction-time only: `restart()` re-spawns the same env.
   */
  readonly serveConsole?: boolean
  /**
   * Declare a second, non-selected price source (`e2e-registry`) in the
   * generated config so a scenario can activate it through the real Pricing
   * UI. Off by default: existing scenarios see the single built-in `seed`
   * source and are unaffected by the extra declaration.
   */
  readonly priceSources?: boolean
}

/** A running, owned stack. */
export interface Stack {
  /** Control-plane base URL (the console and admin session live here). */
  readonly base: string
  /** Data-plane base URL (the OpenAI-compatible API lives here). */
  readonly gateway: string
  /** Admin API root: `${base}/admin/api`. */
  readonly controlApi: string
  /** The bootstrap admin token (`e2e-admin`). */
  readonly adminToken: string
  /** The isolated temp dataDir. */
  readonly directory: string
  /** The owned upstream handle, for call-count assertions and reply scripting. */
  readonly upstream: Upstream
  /** The last 4 KiB of captured process output, for timeout diagnostics. */
  log(): string
  /**
   * Restart `aifudogs serve` against the same dataDir and ports. Needed for
   * guardrail changes whose `applyClass` is `restart`, and for persistence
   * scenarios; the console cookie survives because sessions are in SQLite.
   */
  restart(): Promise<void>
  /**
   * Optional harness-only clock seam for session expiry: rewrite every
   * live `admin_session.expires_at` in `<directory>/control.sqlite` to the
   * past. Returns the number of rows expired; the next authenticated request
   * deletes the row and is refused with 401. Not a general fake clock — see
   * harness/README.md for the precise limits.
   */
  expireSessions?(): Promise<number>
  /** Kill the whole process group, close the upstream and remove the temp dir. */
  dispose(): Promise<void>
}

/** The CLI entry point, relative to the repository root. */
const CLI = join(REPO_ROOT, 'packages/cli/bin/aifudogs.mjs')
const ADMIN_TOKEN = 'e2e-admin'
const SIGNING_SECRET = 'e2e-signing'

/** A free loopback TCP port. */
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

/** Poll a readiness probe until it answers, or throw with the process log. */
async function until<T>(
  read: () => Promise<T | undefined>,
  label: string,
  timeoutMs: number,
  log: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await read().catch(() => undefined)
    if (last !== undefined) return last
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  throw new Error(`timed out waiting for ${label} (last: ${String(last)})\n${log()}`)
}

/** The gateway-facing model id: lower-case and slash-free. */
function gatewayIdOf(served: string): string {
  return served.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'chat'
}

/** Fill in the upstream facts a caller's provider override left out. */
function providerWithUpstream(entry: any, baseUrl: string, credentialRef?: string): RegistryProviderFixture {
  const record = (entry !== null && typeof entry === 'object')
    ? entry as Record<string, unknown>
    : {}
  return {
    ...record,
    ...(typeof record.baseUrl === 'string' ? {} : { baseUrl }),
    ...(credentialRef === undefined || typeof record.credentialRef === 'string'
      ? {}
      : { credentialRef }),
  } as RegistryProviderFixture
}

/**
 * Start a complete local stack with two ephemeral loopback ports.
 *
 * Writes a strict six-key config and `registry.yaml` into a fresh temp dir,
 * starts any owned upstream, spawns `aifudogs serve` in its own process group,
 * and waits for both listeners before returning.
 * @param config - the resolved E2E config.
 * @param options - optional registry overrides.
 * @returns the owned stack; dispose it in `afterAll`.
 * @throws with the captured log when either listener does not come up.
 */
export async function startStack(config: E2EConfig, options: StackOptions = {}): Promise<Stack> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-console-e2e-'))
  let upstream: Upstream | undefined
  let child: ChildProcess | undefined
  let configPath = ''
  let gateway = ''
  let base = ''
  let output: string[] = []
  let disposed = false
  const log = (): string => output.join('').slice(-4_000)

  /** Kill the owned process group; the temp dataDir and upstream stay intact. */
  const stopChild = async (): Promise<void> => {
    const running = child
    child = undefined
    if (running === undefined || running.exitCode !== null || running.signalCode !== null) return
    // Negative pid signals the whole group, so a gateway the CLI spawned
    // cannot survive the process and keep a port bound for the next spec.
    try {
      if (running.pid !== undefined) process.kill(-running.pid, 'SIGKILL')
      else running.kill('SIGKILL')
    } catch {
      running.kill('SIGKILL')
    }
    await new Promise<void>((resolveExit, rejectExit) => {
      if (running.exitCode !== null || running.signalCode !== null) return resolveExit()
      const timer = setTimeout(
        () => rejectExit(new Error('aifudogs serve did not exit after SIGKILL; a port may still be held')),
        5_000,
      )
      running.once('exit', () => {
        clearTimeout(timer)
        resolveExit()
      })
    })
  }

  /** Spawn the CLI against the same config and wait for both listeners. */
  const startChild = async (): Promise<void> => {
    output = []
    child = spawn(process.execPath, [CLI, 'serve', '--config', configPath], {
      cwd: REPO_ROOT,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // the bundle-outage seam is an env override, not a config edit —
        // the CLI checks for <dir>/index.html and starts without the SPA when
        // it is absent. `restart()` re-spawns with this same value.
        AIFUDOGS_CONSOLE_DIR: options.serveConsole === false
          ? join(directory, 'console-not-installed')
          : resolve(REPO_ROOT, config.console.dist),
        AIFUDOGS_CONTROL_SIGNING_SECRET: SIGNING_SECRET,
        ...(process.env.AIFUDOGS_SCIM_TOKEN === undefined ? { AIFUDOGS_SCIM_TOKEN: 'e2e-scim' } : {}),
      },
    })
    const collect = (chunk: Buffer): void => {
      output.push(chunk.toString('utf8'))
      if (output.length > 400) output.splice(0, 200)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    await until(
      async () => (await fetch(`${gateway}/healthz`, { signal: AbortSignal.timeout(2_000) })).ok
        ? true
        : undefined,
      'the gateway listener',
      config.timeoutMs,
      log,
    )
    await until(
      async () => {
        const response = await fetch(`${base}/admin/api/admin/session`, {
          signal: AbortSignal.timeout(2_000),
        })
        // Any HTTP answer proves the admin router is live; GET is not the
        // bootstrap POST, so 401/405 here is readiness, not failure.
        return response.status > 0 ? true : undefined
      },
      'the control plane admin API',
      config.timeoutMs,
      log,
    )
  }

  /** Restart against the same dataDir and ports (restart-class config edits). */
  const restart = async (): Promise<void> => {
    if (disposed) throw new Error('a disposed stack cannot be restarted')
    await stopChild()
    await startChild()
  }

  /**
   * Harness-only clock seam: backdate every live admin session so the
   * next resolve() deletes the row and returns 401. Touching the store instead
   * of production code keeps the shipped expiry contract under test.
   */
  const expireSessions = async (): Promise<number> => {
    if (disposed) throw new Error('a disposed stack cannot expire sessions')
    const file = join(directory, 'control.sqlite')
    if (!existsSync(file)) throw new Error(`no control database at ${file}; bootstrap a session first`)
    const database = new DatabaseSync(file, { timeout: 5_000 })
    try {
      const result = database.prepare(
        'UPDATE admin_session SET expires_at = 0 WHERE expires_at > 0',
      ).run() as { readonly changes: number | bigint }
      return Number(result.changes)
    } finally {
      database.close()
    }
  }

  /** Idempotent teardown; always releases the ports and the temp dir. */
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await stopChild()
    if (upstream !== undefined) await upstream.close()
    await rm(directory, { recursive: true, force: true })
  }

  try {
    const [port, controlPort] = await Promise.all([freePort(), freePort()])
    upstream = await startUpstream(config)
    const upstreamBase = upstream.baseUrl
    const modelId = gatewayIdOf(config.upstream.model)
    const credentialRef = config.upstream.mode === 'omlx' ? config.upstream.apiKeyEnv : undefined

    const providers = (options.registry?.providers ?? [{
      id: 'e2e',
      baseUrl: upstreamBase,
      ...(credentialRef === undefined ? {} : { credentialRef }),
      probe: { enabled: true, healthPath: '/health', required: false },
    }]).map(entry => providerWithUpstream(entry, upstreamBase, credentialRef))
    const models = options.registry?.models ?? [{
      id: modelId,
      canonicalId: `local/${config.upstream.model}`,
      capabilities: ['chat'],
      targets: [{ provider: providers[0]?.id ?? 'e2e', model: config.upstream.model, weight: 1 }],
      pricing: { inputPer1k: 0.001, outputPer1k: 0.002 },
    }]
    const virtualModels = options.registry?.virtualModels ?? [{ id: 'grp_chat', models: [{ model: modelId }] }]
    const registry: RegistryFixture = {
      providers: [...providers],
      models: [...models],
      virtualModels: [...virtualModels],
    }
    await writeRegistry(directory, registry)

    // Ephemeral Ed25519 audit trust root: the console's Verify chain and
    // signed evidence-pack endpoints are named 501 without one. Keys live in
    // the temp dataDir, never in the repository's ignored key directory.
    const auditKeys = generateKeyPairSync('ed25519')
    const auditSigning = join(directory, 'audit-signing.pem')
    const auditPublic = join(directory, 'audit-public.pem')
    await Promise.all([
      writeFile(auditSigning, auditKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 }),
      writeFile(auditPublic, auditKeys.publicKey.export({ type: 'spki', format: 'pem' })),
      writeFile(join(directory, 'audit-anchors.jsonl'), ''),
      writeFile(join(directory, 'usage.jsonl'), ''),
    ])

    configPath = join(directory, 'gateway.config.yaml')
    await writeSixKeyConfig(configPath, sixKeyConfig({
      bootstrap: {
        version: '0.0.1',
        // dev auto-signs the config bundle, which the bundle lifecycle
        // scenarios need; prod would require an explicit signing key.
        deployEnv: 'dev',
        instanceId: 'console-e2e',
        host: '127.0.0.1',
        port,
        dataDir: directory,
        controlPlane: {
          host: '127.0.0.1',
          port: controlPort,
          adminToken: ADMIN_TOKEN,
          // `controlPlane.signingSecret` was removed from the shipped
          // six-key schema (it now hard-fails config validation), so the
          // e2e signing value is carried in the child's environment below.
          // `deployEnv: dev` auto-generates the Ed25519 bundle signer.
          // The evidence seam makes Audit's Verify route a real route rather
          // than an honest 501, so chain integrity can be exercised.
          audit: {
            chains: [{
              id: 'console-e2e-chain',
              ledgerId: 'console-e2e',
              // Rotation is off below, so the chain is one stable file. The
              // verifier reads the audit chain, not the usage ledger.
              ledger: join(directory, 'audit.jsonl'),
              anchors: join(directory, 'audit-anchors.jsonl'),
            }],
            defaultChainId: 'console-e2e-chain',
            witness: true,
          },
        },
        trustRoots: {
          audit: {
            ledgerId: 'console-e2e',
            signingKey: auditSigning,
            kid: 'e2e-audit',
            verifyKeys: { 'e2e-audit': auditPublic },
            witness: { database: join(directory, 'control.sqlite') },
          },
        },
      },
      deploymentConfig: {
        maxAttempts: 3,
        egress: { allowlist: ['127.0.0.1', 'localhost'] },
        // The embedded control plane is the usage sink; without shipping,
        // Spend and budget-consumption read only a stale roll-up.
        usageShip: { enabled: true },
        cache: {
          exposePlanHeader: true,
          l0: { enabled: true, maxBreakpoints: 4, ttl: '5m', openAiMode: 'implicit', openAiTtl: '30m' },
          l1: {
            enabled: true,
            ttlSeconds: 300,
            maxEntries: 1000,
            maxEntryBytes: 262144,
            store: 'memory',
            keySaltVersion: 1,
            streaming: true,
          },
        },
        audit: {
          // Verification reads one stable chain file; rotation would make the
          // configured ledger path stale as soon as the day flips.
          rotationDays: 0,
          rotationMaxBytes: 0,
          retentionDays: 365,
          queryWindowDays: 7,
        },
        auditCheckpoint: {
          enabled: true,
          everyRecords: 1,
          intervalSec: 0,
          retentionDays: 365,
          hold: false,
        },
        console: {
          gates: {
            windowSeconds: 300,
            basis: 'fault',
            thresholds: { healthyMax: 0.1, watchMax: 1 },
            minSamples: 2,
          },
        },
        ...(options.priceSources === true ? {
          // A declared-but-inert source: `seed` stays selected so every other
          // scenario bills the registry rates. The pricing-source journey
          // activates this one through the console and asserts the selection.
          pricing: {
            defaultSource: 'seed',
            sources: [{
              id: 'e2e-registry',
              kind: 'registry',
              file: 'registry.yaml',
              refresh: 'manual',
            }],
          },
        } : {}),
      },
      accessPolicy: { authority: 'control-db', org: 'acme' },
      budget: { authority: 'control-db', source: 'control-db' },
      modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
      priceCatalog: { authority: 'report' },
    }))

    gateway = `http://127.0.0.1:${String(port)}`
    base = `http://127.0.0.1:${String(controlPort)}`
    await startChild()

    return {
      base,
      gateway,
      controlApi: `${base}/admin/api`,
      adminToken: ADMIN_TOKEN,
      directory,
      upstream: upstream!,
      log,
      restart,
      expireSessions,
      dispose,
    }
  } catch (error) {
    await dispose().catch(() => undefined)
    throw error
  }
}
