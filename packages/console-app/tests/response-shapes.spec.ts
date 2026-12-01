// SPDX-License-Identifier: Apache-2.0
/**
 * The hand-written wire declarations are outside the OpenAPI response
 * schemas (those bodies are empty), so they are gated by a committed snapshot
 * instead. `gen-console-client.ts --check` enforces the same snapshot in CI;
 * this spec makes the gate visible to `pnpm test` and names the exact
 * declarations it protects — the four originals plus every bundle shape and
 * `PhaseTelemetry`, whose `byReason` map the Gate drawer reads.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { GATED_RESPONSE_INTERFACES, responseShapesOf } from '../../../scripts/gen-console-client.ts'

const apiSource = readFileSync(new URL('../src/lib/api.ts', import.meta.url), 'utf8')
const committed = JSON.parse(
  readFileSync(new URL('../../../scripts/fixtures/console-response-shapes.json', import.meta.url), 'utf8'),
) as Record<string, string>

describe('the console response-shape snapshot', () => {
  it('protects all nineteen hand-projected wire declarations', () => {
    expect([...GATED_RESPONSE_INTERFACES].sort()).toEqual([
      'AdminStatusSnapshot',
      'BundleApplyClass',
      'BundleSectionKey',
      'BundleSectionStatus',
      'BundleSectionSummary',
      'CatalogSnapshot',
      'DataPlaneTelemetry',
      'DeploymentSettings',
      'GateLineConfig',
      'GatewayBundleActivationResult',
      'GatewayBundleApproval',
      'GatewayBundleEnvelope',
      'GatewayBundleInstance',
      'GatewayBundleIssue',
      'GatewayBundleStatusReport',
      'GatewayBundleValidation',
      'GatewayBundleVersionResult',
      'GatewayBundleVersionRow',
      'PhaseTelemetry',
    ])
    expect(Object.keys(committed).sort()).toEqual([...GATED_RESPONSE_INTERFACES].sort())
    expect(Object.keys(committed)).toHaveLength(19)
  })

  it('fails when a wire field is renamed, added or removed', () => {
    expect(responseShapesOf(apiSource)).toEqual(committed)

    const drifted = apiSource.replace(
      'readonly windowSeconds: number',
      'readonly windowMs: number',
    )
    expect(drifted).not.toBe(apiSource)
    expect(responseShapesOf(drifted)).not.toEqual(committed)
  })

  it('protects the bundle envelope and the telemetry reason map', () => {
    const envelopeDrift = apiSource.replace('readonly formatVersion: number', 'readonly formatVersion: string')
    expect(envelopeDrift).not.toBe(apiSource)
    expect(responseShapesOf(envelopeDrift)['GatewayBundleEnvelope']).not.toEqual(committed['GatewayBundleEnvelope'])

    const reasonDrift = apiSource.replace(
      'readonly byReason?: Readonly<Record<string, number>>',
      'readonly byReason?: Readonly<Record<string, string>>',
    )
    expect(reasonDrift).not.toBe(apiSource)
    expect(responseShapesOf(reasonDrift)['PhaseTelemetry']).not.toEqual(committed['PhaseTelemetry'])
  })
})
