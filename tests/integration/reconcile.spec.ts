// SPDX-License-Identifier: Apache-2.0
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { loadConfig } from '../../packages/cli/src/config.ts'
import { parseArgs } from '../../packages/cli/src/args.ts'
import { runControlReconcile } from '../../packages/cli/src/reconcile.ts'
import type { ReconcileCommand } from '../../packages/cli/src/reconcile.ts'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

/**
 * The nightly invoice reconciliation over a replayed month.
 *
 * A real control plane serves the replayed ledger (a committed month of
 * shipped usage) and the real CLI reconcile command runs against the same
 * database. The test proves the whole contract, not just the arithmetic:
 *
 * 1. a month within 0.5% reconciles and leaves price writes open;
 * 2. replaying the same invoice is idempotent (same run, no repeated audit);
 * 3. a month outside 0.5% freezes the organization's price writes, records
 *    the freeze with the actor, and the control plane refuses a *changed*
 *    catalog report with 409 while an unchanged one still lands;
 * 4. the freeze is sticky — a later run that reconciles does not clear it;
 * 5. `--accept` clears it with attribution, and is idempotent.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** The committed replay fixture. */
const LEDGER = fileURLToPath(new URL('../fixtures/reconcile/2026-10-ledger.jsonl', import.meta.url))
const INVOICE = fileURLToPath(new URL('../fixtures/reconcile/2026-10-invoice.json', import.meta.url))
const INVOICE_DRIFT = fileURLToPath(new URL('../fixtures/reconcile/2026-10-invoice-drift.json', import.meta.url))

/** The rate card the data plane reports (D41: a report, not a control surface). */
const RATE_CARD = {
  version: 'local-1',
  validFrom: '2026-01-01T00:00:00Z',
  skus: {
    'mock:mock-chat:-:-:text': { inputPer1M: 1000, outputPer1M: 2000 },
    'mock:mock-embed:-:-:text': { inputPer1M: 10, outputPer1M: 0 },
  },
}

/** The same card with one price raised. */
const RATE_CARD_RAISED = {
  ...RATE_CARD,
  version: 'local-2',
  skus: {
    ...RATE_CARD.skus,
    'mock:mock-chat:-:-:text': { inputPer1M: 1200, outputPer1M: 2400 },
  },
}

/** A temporary workspace with a committed config file. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-reconcile-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/**
 * Write a control-plane deployment config as YAML (D70).
 *
 * The CLI and the control plane read the same file through `loadConfig`, so
 * writing it here and loading it back proves they agree on the database.
 * @param directory - the workspace.
 * @param database - the SQLite path.
 * @param adminToken - the admin credential.
 * @returns the config path.
 */
async function writeControlConfig(
  directory: string,
  database: string,
  adminToken: string,
): Promise<string> {
  const configPath = join(directory, 'gateway.config.yaml')
  await writeSixKeyConfig(configPath, sixKeyConfig({
    bootstrap: {
      dataDir: directory,
      instanceId: 'reconcile-control',
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        adminToken,
        database,
      },
    },
    accessPolicy: { authority: 'control-db', org: 'acme' },
  }))
  return configPath
}

/** Read the replay fixture. */
async function ledgerRows(): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(LEDGER, 'utf8')
  return text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
}

/** Capture what a command prints. */
function capture(): { readonly lines: () => string[] } {
  const written: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }) as typeof process.stdout.write)
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    written.push(`${args.map(String).join(' ')}\n`)
  })
  return { lines: () => written }
}

/** Parse the JSON a `--json` run wrote. */
function jsonOf<T>(written: readonly string[]): T {
  return JSON.parse(written.join('')) as T
}

/** The JSON shape a `--json` run prints. */
interface ReconcileJson {
  outcome: string
  period: string
  runId: string
  runs: number
  first: boolean
  threshold: number
  drift: number
  timezone: string
  unpricedRequests: number
  skus: Array<{
    skuId: string
    gatewayMicros: number
    invoiceMicros: number
    drift: number
    exceeds: boolean
  }>
  freeze: {
    frozen: boolean
    period?: string
    runId?: string
    drift?: number
    frozenBy?: string
    clearedBy?: string
    clearedReason?: string
  }
}

describe('the nightly invoice reconciliation over a replayed month', () => {
  it('reconciles, freezes on drift, and clears only through an attributed accept', async () => {
    const directory = await workspace()
    const database = join(directory, 'control.sqlite')
    const adminToken = 'reconcile-admin'
    // The CLI reads the same config the control plane does; writing it and
    // loading it through `loadConfig` proves the two agree on the database.
    const configPath = await writeControlConfig(directory, database, adminToken)

    const loaded = loadConfig(configPath)
    const control = await startControlPlane({ config: loaded.config, configPath })
    cleanup.push(() => control.dispose())

    // --- the replayed month, shipped through the real ingest route ---
    const rows = await ledgerRows()
    expect(rows).toHaveLength(210)
    const ingest = await fetch(`${control.base}/admin/api/admin/usage`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ records: rows }),
    })
    expect(ingest.status).toBe(200)
    expect(await ingest.json()).toEqual({ accepted: rows.length })

    const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }
    const reportCatalog = async (rateCard: unknown): Promise<Response> =>
      fetch(`${control.base}/admin/api/admin/runtime-report`, {
        method: 'POST',
        headers,
        // `generatedAt` moves on every report; it is not a price.
        body: JSON.stringify({ generatedAt: new Date().toISOString(), models: [], rateCard }),
      })
    const audit = async (): Promise<Array<{ action: string; actor: string; target: string; outcome: string }>> => {
      const response = await fetch(`${control.base}/admin/api/admin/audit`, { headers })
      return ((await response.json()) as { entries: Array<{ action: string; actor: string; target: string; outcome: string }> }).entries
    }

    // The data plane reports its catalog at startup; that is the price
    // document the freeze protects.
    expect((await reportCatalog(RATE_CARD)).status).toBe(200)

    /** Run the real command and return its exit code and output. */
    const reconcile = async (args: readonly string[]): Promise<{ code: number; out: string[] }> => {
      const captured = capture()
      const command = parseArgs(args) as ReconcileCommand
      const code = await runControlReconcile(command, loaded.config)
      vi.restoreAllMocks()
      return { code, out: captured.lines() }
    }

    // --- 1. the month reconciles ---
    const first = await reconcile([
      'control', 'reconcile', '--config', configPath, '--period', '2026-10',
      '--invoice', INVOICE, '--actor', 'nightly-job', '--json',
    ])
    const firstReport = jsonOf<ReconcileJson>(first.out)
    expect(first.code).toBe(0)
    expect(firstReport.outcome).toBe('reconciled')
    expect(firstReport.period).toBe('2026-10')
    expect(firstReport.runs).toBe(1)
    expect(firstReport.first).toBe(true)
    expect(firstReport.unpricedRequests).toBe(0)
    expect(firstReport.freeze).toEqual({ frozen: false })
    // Gateway 1,215,000 micros against an invoiced 1,213,060: 0.16%, inside
    // the 0.5% threshold. The comparison is integer micro-USD throughout.
    expect(firstReport.drift).toBeCloseTo((1_215_000 - 1_213_060) / 1_213_060, 12)
    const skus = firstReport.skus
    expect(skus.map(sku => sku.skuId)).toEqual([
      'mock:mock-chat:-:-:text',
      'mock:mock-embed:-:-:text',
      'mock:mock-mini:-:-:text',
    ])
    expect(skus.every(sku => !sku.exceeds)).toBe(true)
    expect(skus.find(sku => sku.skuId === 'mock:mock-chat:-:-:text')).toMatchObject({
      gatewayMicros: 1_080_000,
      invoiceMicros: 1_078_000,
    })

    // --- 2. replaying the same invoice is idempotent ---
    const replay = await reconcile([
      'control', 'reconcile', '--config', configPath, '--period', '2026-10',
      '--invoice', INVOICE, '--actor', 'nightly-job', '--json',
    ])
    const replayReport = jsonOf<ReconcileJson>(replay.out)
    expect(replay.code).toBe(0)
    expect(replayReport.runId).toBe(firstReport.runId)
    expect(replayReport.runs).toBe(2)
    expect(replayReport.first).toBe(false)
    expect((await audit()).filter(entry => entry.action.startsWith('reconcile.'))).toEqual([])

    // --- 3. a month outside the threshold freezes price writes ---
    const drift = await reconcile([
      'control', 'reconcile', '--config', configPath, '--period', '2026-10',
      '--invoice', INVOICE_DRIFT, '--actor', 'nightly-job', '--json',
    ])
    const driftReport = jsonOf<ReconcileJson>(drift.out)
    expect(drift.code).toBe(3)
    expect(driftReport.outcome).toBe('drift')
    const freeze = driftReport.freeze
    expect(freeze.frozen).toBe(true)
    expect(freeze.period).toBe('2026-10')
    expect(freeze.frozenBy).toBe('nightly-job')
    expect(freeze.runId).toBe(driftReport.runId)
    expect(freeze.drift).toBeCloseTo((1_215_000 - 1_135_060) / 1_135_060, 12)

    const frozenAudit = (await audit()).filter(entry => entry.action === 'reconcile.freeze')
    expect(frozenAudit).toHaveLength(1)
    expect(frozenAudit[0]).toMatchObject({ actor: 'nightly-job', target: '2026-10', outcome: 'deny' })

    // Replaying the drift does not repeat the trail entry.
    const driftAgain = await reconcile([
      'control', 'reconcile', '--config', configPath, '--period', '2026-10',
      '--invoice', INVOICE_DRIFT, '--actor', 'nightly-job', '--json',
    ])
    expect(driftAgain.code).toBe(3)
    expect((await audit()).filter(entry => entry.action === 'reconcile.freeze')).toHaveLength(1)

    // --- the freeze is what the catalog write path consults ---
    const refused = await reportCatalog(RATE_CARD_RAISED)
    expect(refused.status).toBe(409)
    const refusal = await refused.json() as { error: { code: string; period?: string; runId?: string } }
    expect(refusal.error.code).toBe('catalog_frozen')
    expect(refusal.error.period).toBe('2026-10')
    // The refusal is attributed: the route audits the failed report.
    expect((await audit()).some(entry => entry.action.startsWith('policy:write') && entry.outcome === 'error')).toBe(true)

    // An unchanged rate card still lands: a data-plane restart is not a price.
    expect((await reportCatalog(RATE_CARD)).status).toBe(200)

    // --- 4. the freeze is sticky: reconciling does not clear it ---
    const corrected = await reconcile([
      'control', 'reconcile', '--config', configPath, '--period', '2026-10',
      '--invoice', INVOICE, '--actor', 'nightly-job', '--json',
    ])
    const correctedReport = jsonOf<ReconcileJson>(corrected.out)
    expect(correctedReport.outcome).toBe('reconciled')
    expect(correctedReport.freeze.frozen).toBe(true)
    expect(corrected.code).toBe(3)

    // --- `--status` reports the hold ---
    const status = await reconcile(['control', 'reconcile', '--config', configPath, '--status', '--json'])
    expect(status.code).toBe(3)
    expect(jsonOf<{ orgId: string; freeze: ReconcileJson['freeze']; run: { period: string } }>(status.out)).toMatchObject({
      orgId: 'acme',
      freeze: { frozen: true, period: '2026-10', frozenBy: 'nightly-job' },
      run: { period: '2026-10' },
    })

    // --- 5. a human clears it, with attribution ---
    const accepted = await reconcile([
      'control', 'reconcile', '--config', configPath, '--accept', '--actor', 'cfo@example', '--reason', 'provider credit note', '--json',
    ])
    expect(accepted.code).toBe(0)
    expect(jsonOf<{ accepted: boolean; freeze: ReconcileJson['freeze'] }>(accepted.out)).toMatchObject({
      accepted: true,
      freeze: { frozen: false, clearedBy: 'cfo@example', clearedReason: 'provider credit note' },
    })
    const acceptAudit = (await audit()).filter(entry => entry.action === 'reconcile.accept')
    expect(acceptAudit).toHaveLength(1)
    expect(acceptAudit[0]).toMatchObject({ actor: 'cfo@example', target: '2026-10', outcome: 'allow' })

    // Accepting again changes and records nothing.
    const acceptedAgain = await reconcile([
      'control', 'reconcile', '--config', configPath, '--accept', '--actor', 'cfo@example', '--json',
    ])
    expect(acceptedAgain.code).toBe(0)
    expect(jsonOf<{ accepted: boolean; freeze: ReconcileJson['freeze'] }>(acceptedAgain.out)).toMatchObject({
      accepted: false,
      freeze: { frozen: false },
    })
    expect((await audit()).filter(entry => entry.action === 'reconcile.accept')).toHaveLength(1)

    // With the hold cleared, the raised price lands.
    expect((await reportCatalog(RATE_CARD_RAISED)).status).toBe(200)
  })

  it('refuses to clear a freeze without an actor', async () => {
    const directory = await workspace()
    const database = join(directory, 'control.sqlite')
    const configPath = await writeControlConfig(directory, database, 'a')
    const loaded = loadConfig(configPath)
    const command = parseArgs(['control', 'reconcile', '--config', configPath, '--accept']) as ReconcileCommand
    // The actor is required before anything is read or cleared, so a caller
    // can never lift a hold without being named — not even on a no-op.
    await expect(runControlReconcile({ ...command, actor: '  ' }, loaded.config)).rejects.toThrow(/actor/)
  })
})
