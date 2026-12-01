// SPDX-License-Identifier: Apache-2.0
/**
 * The four read-only `doctor` checks (D-C09-4).
 *
 * Each fixture is the smallest state that proves the check distinguishes
 * "absent" (a warn) from "configured and broken" (a fail).
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { compilePolicyBundle, DEFAULT_ROLES } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import type { CliConfig } from '../src/config.ts'
import { pluginPlanCheck, stateCheck, vendorCheck } from '../src/doctor.ts'

const directories: string[] = []

beforeAll(async () => { await initI18n('en') })

afterEach(async () => {
  vi.unstubAllGlobals()
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-doctor-check-'))
  directories.push(directory)
  return directory
}

function policyDocument(): PolicyDocument {
  return {
    roles: Object.values(DEFAULT_ROLES).map(role => ({
      name: role.name,
      actions: role.actions,
      resources: role.resources,
    })),
    grants: [{ principalId: 'user-1', role: 'operator', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

describe('stateCheck', () => {
  it('warns when no shared state is configured', async () => {
    const check = await stateCheck({} satisfies CliConfig)
    expect(check).toMatchObject({ name: 'state-store', status: 'warn' })
  })
})

describe('pluginPlanCheck', () => {
  it('fails a reported plan that names an unknown phase', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      plugins: { plan: [{ name: 'rogue', phases: [{ phase: 'cachePrefix' }] }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const check = await pluginPlanCheck({ host: '127.0.0.1', port: 8080 })
    expect(check).toMatchObject({ name: 'plugin-plan', status: 'fail' })
    expect(check.detail).toContain('cachePrefix')
  })

  it('accepts a plan whose phases are the runtime order', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      plugins: { plan: [{ name: 'audit.chain', phases: [{ phase: 'audit', policy: 'fail-open' }] }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const check = await pluginPlanCheck({ host: '127.0.0.1', port: 8080 })
    expect(check).toMatchObject({ name: 'plugin-plan', status: 'ok' })
  })

  it('warns when the data plane is not running', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connection refused') }))
    const check = await pluginPlanCheck({ host: '127.0.0.1', port: 8080 })
    expect(check).toMatchObject({ name: 'plugin-plan', status: 'warn' })
  })
})

describe('vendorCheck', () => {
  it('warns when there is no vendored tree', async () => {
    const directory = await workspace()
    const check = await vendorCheck(directory)
    expect(check).toMatchObject({ name: 'vendor-tree', status: 'warn' })
  })

  it('fails a manifest entry whose directory is missing', async () => {
    const root = await workspace()
    await mkdir(join(root, 'vendor'), { recursive: true })
    await writeFile(join(root, 'vendor', 'README.md'), '| Directory | npm name |\n|---|---|\n| `cordis/` | x |\n')
    const check = await vendorCheck(root)
    expect(check).toMatchObject({ name: 'vendor-tree', status: 'fail' })
    expect(check.detail).toContain('cordis')
  })

  it('passes when every manifest entry exists', async () => {
    const root = await workspace()
    await mkdir(join(root, 'vendor', 'cordis'), { recursive: true })
    await writeFile(join(root, 'vendor', 'README.md'), '| Directory | npm name |\n|---|---|\n| `cordis/` | x |\n')
    const check = await vendorCheck(root)
    expect(check).toMatchObject({ name: 'vendor-tree', status: 'ok' })
  })
})
