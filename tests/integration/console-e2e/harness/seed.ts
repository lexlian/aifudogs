// SPDX-License-Identifier: Apache-2.0
/**
 * Baseline metadata for the console E2E suite.
 *
 * Everything here goes through the real admin API, against the spec's own
 * isolated dataDir. A seed that the shipped API cannot express is recorded as
 * an issue on the result (never thrown, never faked): a later spec must be able
 * to tell "this row exists" from "the API has no route for it".
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { E2EConfig } from './config.ts'
import type { Stack } from './stack.ts'
import { admin, bootstrapAdmin } from './session.ts'
import type { AdminSession } from './session.ts'

/** One seeded org-tree node. */
export interface SeedUnit {
  readonly id: string
  readonly name: string
  readonly path: string
}

/** What the baseline built. Plaintexts live only in this in-memory result. */
export interface SeedResult {
  readonly units: readonly SeedUnit[]
  readonly keys: Record<string, string>
  readonly admin: AdminSession
  /** Seeds the shipped API could not express; empty when everything landed. */
  readonly issues: readonly string[]
}

interface Row {
  readonly id?: string
  readonly name?: string
  readonly path?: string
  readonly kind?: string
  readonly models?: readonly string[]
  readonly [key: string]: unknown
}

interface Catalogue {
  readonly models?: readonly {
    readonly id?: string
    readonly targets?: readonly { readonly provider?: string; readonly model?: string }[]
  }[]
}

/** Read the configured model id without depending on E2EConfig's full shape. */
function configuredModel(config: E2EConfig): string | undefined {
  const facts = config as unknown as {
    readonly upstream?: { readonly model?: string }
    readonly model?: string
  }
  const value = facts.upstream?.model ?? facts.model
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Read the generated registry fixture, which is the authority before the data
 * plane has published a catalog snapshot. Returns the first provider and model
 * ids and the virtual-model ids written by the stack.
 */
async function registryFixture(stack: Stack): Promise<{
  provider?: string
  model?: string
  virtualModels: readonly string[]
}> {
  let raw: string
  try {
    raw = await readFile(join(stack.directory, 'registry.yaml'), 'utf8')
  } catch {
    return { virtualModels: [] }
  }
  const providers = raw.split(/^models:/m)[0] ?? ''
  const models = (raw.split(/^models:/m)[1] ?? '').split(/^virtualModels:/m)[0] ?? ''
  const virtual = raw.split(/^virtualModels:/m)[1] ?? ''
  const firstId = (block: string): string | undefined => /^\s+- id:\s*(\S+)/m.exec(block)?.[1]
  const provider = firstId(providers)
  const model = firstId(models)
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    virtualModels: [...virtual.matchAll(/^\s+- id:\s*(\S+)/gm)].map(match => match[1] ?? ''),
  }
}

/** Extract a row id and name from an admin response, ignoring odd shapes. */
function rows(value: unknown): readonly Row[] {
  return Array.isArray(value) ? value as Row[] : []
}

/**
 * Build the baseline: org tree, four keys, one budget tag/limit/rate limit,
 * and the entitlements matching the generated registry.
 */
export async function seedBaseline(stack: Stack, config: E2EConfig): Promise<SeedResult> {
  const session = await bootstrapAdmin(stack)
  const issues: string[] = []
  const units: SeedUnit[] = []
  const keys: Record<string, string> = {}

  const attempt = async (label: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run()
    } catch (error) {
      issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Discover the registry the stack generated instead of assuming a provider
  // prefix; a key whose entitlement names a model that was not published is
  // worse than a seed that honestly records the gap.
  let directModel = ''
  let grpChat = ''
  await attempt('registry discovery', async () => {
    const fixture = await registryFixture(stack)
    let model = fixture.model
    let provider = fixture.provider
    if (model === undefined || provider === undefined) {
      const catalogue = await admin(stack, '/admin/catalog', { session })
      const models = (catalogue.body as Catalogue | undefined)?.models ?? []
      const first = models.find(entry => typeof entry.id === 'string') ?? models[0]
      if (first?.id !== undefined) {
        model ??= first.id
        provider ??= first.targets?.[0]?.provider ?? 'mock'
      }
    }
    if (model === undefined || provider === undefined) {
      const configured = configuredModel(config) ?? 'chat'
      const pair = configured.includes('/') ? configured.split('/') : ['mock', configured]
      provider = pair[0] ?? 'mock'
      model = pair[1] ?? configured
      issues.push('registry discovery: no fixture or catalog model; using a configured fallback')
    }
    directModel = `${provider}/${model}`
    const virtual = await admin(stack, '/admin/registry/virtual-models', { session })
    const summaries = rows((virtual.body as { virtualModels?: unknown } | undefined)?.virtualModels)
    if (summaries.some(row => row.id === 'grp_chat') || fixture.virtualModels.includes('grp_chat')) grpChat = 'grp_chat'
    else issues.push('virtual model grp_chat: not present in the generated registry')
  })

  await attempt('org tree', async () => {
    const listed = await admin(stack, '/admin/org/units', { session })
    const all = rows(listed.body)
    const root = all.find(row => row.id === (listed.body as { orgId?: string } | undefined)?.orgId)
      ?? all.find(row => row.kind === 'org')
      ?? all[0]
    if (root?.id === undefined) throw new Error('the admin API returned no organization root')
    units.push({ id: root.id, name: root.name ?? 'e2e-org', path: root.path ?? root.id })
    const department = await admin(stack, '/admin/org/units', {
      method: 'POST',
      session,
      body: { parentId: root.id, kind: 'department', name: 'e2e-department' },
    })
    if (department.status >= 400) throw new Error(`department: HTTP ${department.status} ${JSON.stringify(department.body)}`)
    const deptRow = department.body as Row
    if (deptRow.id === undefined) throw new Error('department: the API returned no id')
    units.push({ id: deptRow.id, name: deptRow.name ?? 'e2e-department', path: deptRow.path ?? '' })
    const team = await admin(stack, '/admin/org/units', {
      method: 'POST',
      session,
      body: { parentId: deptRow.id, kind: 'team', name: 'e2e-team' },
    })
    if (team.status >= 400) throw new Error(`team: HTTP ${team.status} ${JSON.stringify(team.body)}`)
    const teamRow = team.body as Row
    if (teamRow.id === undefined) throw new Error('team: the API returned no id')
    units.push({ id: teamRow.id, name: teamRow.name ?? 'e2e-team', path: teamRow.path ?? '' })
  })

  let tagId = ''
  await attempt('budget tag', async () => {
    const created = await admin(stack, '/admin/budgets/tags', {
      method: 'POST',
      session,
      body: { id: 'e2e-budget-tag', name: 'E2E budget tag' },
    })
    if (created.status >= 400) throw new Error(`HTTP ${created.status} ${JSON.stringify(created.body)}`)
    tagId = String((created.body as Row | undefined)?.id ?? 'e2e-budget-tag')
  })

  await attempt('budget limit', async () => {
    const created = await admin(stack, '/admin/budgets/limits', {
      method: 'POST',
      session,
      body: {
        id: 'e2e-monthly-limit',
        targetKind: 'budget_tag',
        targetId: tagId,
        window: 'monthly',
        warnMicros: 1_000_000,
        hardMicros: 100_000_000,
      },
    })
    if (created.status >= 400) throw new Error(`HTTP ${created.status} ${JSON.stringify(created.body)}`)
  })

  await attempt('rate limit', async () => {
    const created = await admin(stack, '/admin/budgets/rate-limits', {
      method: 'POST',
      session,
      body: { id: 'e2e-rate-limit', targetKind: 'budget_tag', targetId: tagId, rpm: 60 },
    })
    if (created.status >= 400) throw new Error(`HTTP ${created.status} ${JSON.stringify(created.body)}`)
  })

  const issueKey = async (name: string, body: Record<string, unknown>): Promise<void> => {
    const created = await admin(stack, '/admin/keys', { method: 'POST', session, body: { name, ...body } })
    if (created.status >= 400) throw new Error(`HTTP ${created.status} ${JSON.stringify(created.body)}`)
    const plaintext = (created.body as { plaintext?: unknown } | undefined)?.plaintext
    if (typeof plaintext !== 'string' || plaintext.length === 0) throw new Error('no plaintext in the issue response')
    keys[name] = plaintext
  }

  await attempt('key-all', async () => {
    await issueKey('key-all', {
      environment: 'test',
      principalId: 'e2e-all',
      operations: ['All'],
      ...(grpChat.length > 0 ? { virtualModels: [grpChat] } : {}),
    })
  })
  await attempt('key-narrow', async () => {
    await issueKey('key-narrow', {
      environment: 'test',
      principalId: 'e2e-narrow',
      operations: ['chat:complete', 'models:list'],
      models: [directModel],
    })
  })
  await attempt('key-unit-scoped', async () => {
    const team = units.find(unit => unit.name === 'e2e-team')
    await issueKey('key-unit-scoped', {
      environment: 'test',
      principalId: 'e2e-unit',
      operations: ['chat:complete'],
      models: [directModel],
      ...(team === undefined ? {} : { orgUnitId: team.id, path: team.path }),
    })
  })
  await attempt('key-budgeted', async () => {
    await issueKey('key-budgeted', {
      environment: 'test',
      principalId: 'e2e-budgeted',
      operations: ['chat:complete'],
      models: [directModel],
      ...(tagId.length > 0 ? { budgetTags: [tagId] } : {}),
      ...(grpChat.length > 0 ? { virtualModels: [grpChat] } : {}),
    })
  })

  // A literal custom detector for the sentinel. It travels in the signed
  // guardrail document and is merged into the live pack by the composition
  // root, so a blocked Egress decision becomes observable.
  await attempt('guardrail-rule', async () => {
    const response = await admin(stack, '/admin/guardrail', {
      method: 'PUT',
      session,
      body: {
        // Keep the global default at monitor: only the sentinel's category
        // and custom rule block, so unrelated numeric prompts stay admitted.
        mode: 'monitor',
        categories: { secret: 'block' },
        rules: [{
          id: 'e2e.block-me',
          surface: 'egressGuard',
          match: 'E2E_BLOCK_ME',
          action: 'block',
          enabled: true,
          category: 'secret',
          description: 'E2E sentinel',
        }],
      },
    })
    if (response.status >= 400) throw new Error(`guardrail rule: ${JSON.stringify(response.body)}`)
  })

  return { units, keys, admin: session, issues }
}
