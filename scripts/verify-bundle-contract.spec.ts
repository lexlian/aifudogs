// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for `verify:bundle-contract`. The gate compares a spec, the
 * control reader and two clients, so every mismatch is exercised with
 * in-memory sources: a contract gate nobody has seen fail may be a no-op.
 */

import { describe, expect, it } from 'vitest'
import {
  checkBundleContract,
  cliFieldsOf,
  consoleFieldsOf,
  routeFieldsOf,
  type BundleContractSources,
} from './verify-bundle-contract.ts'

const CONTROL = `
export function bundleActivationInput(body: unknown, actor: string): unknown {
  const raw = (body ?? {}) as { expectedActive?: unknown; reason?: unknown; approver?: unknown }
  return { reason: raw.reason, actor }
}
`

const CLI = `
function activationBody(command: unknown): Record<string, unknown> {
  return {
    reason: command.reason,
    ...(command.expectedActive !== undefined ? { expectedActive: command.expectedActive } : {}),
    ...(command.approver !== undefined ? { approver: command.approver } : {}),
  }
}
function toDiagnostic(error: { status: number }) {
  if (error.status === 401) return 'a'
  if (error.status === 403) return 'b'
  if (error.status === 409) return 'c'
  return 'd'
}
`

const CONSOLE = `
export interface GatewayBundleActivationRequest {
  readonly reason: string
  readonly expectedActive?: number
}
`

const RESPONSES = {
  '200': { description: 'ok' },
  '400': { description: 'Typed refusal: not_validated, approval_required, artifact_unresolved, price_write_frozen or keys_would_be_revoked' },
  '401': { description: 'No authenticated session' },
  '403': { description: 'policy:write is not granted' },
  '409': { description: 'Another activation moved the active version (version_conflict)' },
  '501': { description: 'No bundle signer or publisher is configured (not_configured)' },
}

function specWith(schema: Record<string, unknown>): unknown {
  const overrides = (schema['responses'] ?? {}) as Record<string, unknown>
  const operation = {
    requestBody: {
      required: true,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/BundleActivationInput' } } },
    },
    responses: { ...RESPONSES, ...overrides },
  }
  return {
    paths: {
      '/admin/api/admin/bundle/versions/{v}/activate': { post: operation },
      '/admin/api/admin/bundle/versions/{v}/rollback': { post: operation },
    },
    components: { schemas: { BundleActivationInput: schema } },
  }
}

const SCHEMA = {
  type: 'object',
  properties: { reason: { type: 'string' }, expectedActive: { type: 'integer' }, approver: { type: 'string' } },
  required: ['reason'],
}

function sources(overrides: Partial<BundleContractSources> = {}): BundleContractSources {
  return {
    spec: specWith(SCHEMA),
    controlSource: CONTROL,
    cliSource: CLI,
    consoleSource: CONSOLE,
    routeRequired: ['reason'],
    ...overrides,
  }
}

function problems(overrides: Partial<BundleContractSources> = {}): string[] {
  return [...checkBundleContract(sources(overrides)).problems]
}

describe('the bundle body readers', () => {
  it('read the fields each side declares', () => {
    expect(routeFieldsOf(CONTROL).sort()).toEqual(['approver', 'expectedActive', 'reason'])
    expect(cliFieldsOf(CLI).sort()).toEqual(['approver', 'expectedActive', 'reason'])
    expect(consoleFieldsOf(CONSOLE).sort()).toEqual(['expectedActive', 'reason'])
  })
})

describe('the bundle wire-contract gate', () => {
  it('passes on the declared contract', () => {
    expect(problems()).toEqual([])
  })

  it('fails when the spec declares a field the route ignores', () => {
    const drifted = specWith({ ...SCHEMA, properties: { ...SCHEMA.properties, actor: { type: 'string' } } })
    expect(problems({ spec: drifted })).toEqual(expect.arrayContaining([
      expect.stringContaining('declares "actor" but the control route never reads it'),
      expect.stringContaining('still declares a client `actor`'),
    ]))
  })

  it('fails when the route reads a field the spec omits', () => {
    const drifted = specWith({ ...SCHEMA, properties: { reason: { type: 'string' }, expectedActive: { type: 'integer' } } })
    expect(problems({ spec: drifted })).toContain(
      'the control route reads "approver" but BundleActivationInput does not declare it',
    )
  })

  it('fails when required does not match what the route refuses to run without', () => {
    const drifted = specWith({ ...SCHEMA, required: ['reason', 'expectedActive'] })
    expect(problems({ spec: drifted })).toContain(
      'BundleActivationInput required is [expectedActive, reason]; the control route refuses to run without [reason]',
    )
  })

  it('fails when a CLI or console builder invents a field', () => {
    expect(problems({ cliSource: CLI.replace('reason: command.reason,', 'reason: command.reason,\n    actor: "x",') }))
      .toContain('the CLI activation body sends "actor"; the control plane records it from the session')
    expect(problems({ consoleSource: CONSOLE.replace('readonly reason: string', 'readonly reason: string\n  readonly actor: string') }))
      .toContain('the console activation request declares "actor", which BundleActivationInput does not declare')
  })

  it('fails when the docs put a code under the wrong status', () => {
    const drifted = specWith({
      ...SCHEMA,
      responses: {
        '400': { description: 'Typed refusal: not_validated, approval_required or artifact_unresolved' },
        '409': { description: 'version_conflict or price_write_frozen' },
      },
    })
    expect(problems({ spec: drifted })).toContain(
      'the docs place "price_write_frozen" under 409; BUNDLE_ERROR_STATUS maps it to 400',
    )
  })

  it('fails when the CLI branches on a status no code maps to', () => {
    expect(problems({ cliSource: CLI.replace('error.status === 409', 'error.status === 422') })).toContain(
      'the CLI branches on error.status === 422, which no BUNDLE_ERROR_STATUS code maps to',
    )
  })

  it('fails when a control code is undocumented', () => {
    const drifted = specWith({
      ...SCHEMA,
      responses: {
        '400': { description: 'Typed refusal: not_validated, approval_required or artifact_unresolved' },
      },
    })
    expect(problems({ spec: drifted })).toContain(
      'BUNDLE_ERROR_STATUS names "price_write_frozen", but the activation docs never mention it',
    )
  })
})
