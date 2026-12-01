// SPDX-License-Identifier: Apache-2.0
/**
 * gate: the CI parity check is itself proven to fail on drift.
 *
 * The script reads the four homes; here the same helpers are fed deliberately
 * drifted sources so a check that only ever returns "ok" cannot pass.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  configGateDefaultsOf,
  gateTuple,
  observabilityWindowOf,
  spaDefaultLiteralsOf,
  verifyConsoleGateDefaults,
  yamlGateDefaultsOf,
} from '../../../scripts/verify-console-gate-defaults.ts'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

const sources = {
  config: read('../../../packages/cli/src/config.ts'),
  gates: read('../src/lib/gates.ts'),
  yaml: read('../../../config/gateway.config.yaml'),
  observability: read('../../../packages/http/src/observability.ts'),
}

describe('the console gate defaults parity gate', () => {
  it('reads the shipped tuple from each numeric home', () => {
    expect(gateTuple(configGateDefaultsOf(sources.config))).toEqual([300, 'fault', 0.1, 1, 2])
    expect(gateTuple(yamlGateDefaultsOf(sources.yaml))).toEqual([300, 'fault', 0.1, 1, 2])
    expect(observabilityWindowOf(sources.observability)).toBe(300)
    expect(spaDefaultLiteralsOf(sources.gates)).toEqual([])
  })

  it('passes on the committed sources', () => {
    expect(verifyConsoleGateDefaults(sources)).toEqual([])
  })

  it('fails when a config.ts default changes', () => {
    expect(verifyConsoleGateDefaults({
      ...sources,
      config: sources.config.replace('gates.windowSeconds ?? 300', 'gates.windowSeconds ?? 600'),
    })).toContain('config.ts [600,"fault",0.1,1,2] != gateway.config.yaml [300,"fault",0.1,1,2]')
  })

  it('fails when the YAML overlay drifts', () => {
    expect(verifyConsoleGateDefaults({
      ...sources,
      yaml: sources.yaml.replace('healthyMax: 0.1', 'healthyMax: 0.5'),
    })).toContain('config.ts [300,"fault",0.1,1,2] != gateway.config.yaml [300,"fault",0.5,1,2]')
  })

  it('fails when the data-plane window drifts', () => {
    expect(verifyConsoleGateDefaults({
      ...sources,
      observability: sources.observability.replace('options.windowSeconds ?? 300', 'options.windowSeconds ?? 120'),
    })).toContain('observability.ts windowSeconds=120 != config.ts 300')
  })

  it('fails if the SPA grows its own default numbers again', () => {
    const drifted = 'export const DEFAULT_GATE_CONFIG = { windowSeconds: 300, basis: "fault", thresholds: { healthyMax: 0.1, watchMax: 1 }, minSamples: 2 }'
    expect(spaDefaultLiteralsOf(drifted)).toContain('DEFAULT_GATE_CONFIG')
    expect(verifyConsoleGateDefaults({ ...sources, gates: drifted }).some(problem => problem.includes('owns default numbers'))).toBe(true)
  })

  it('fails if defaultConfig stops deriving from the resolver', () => {
    const drifted = sources.config.replace(
      'console: { gates: consoleGatesOf({}) },',
      "console: { gates: { windowSeconds: 300, basis: 'fault', thresholds: { healthyMax: 0.1, watchMax: 1 }, minSamples: 2 } },",
    )
    expect(verifyConsoleGateDefaults({ ...sources, config: drifted }))
      .toContain('defaultConfig() no longer derives console.gates from consoleGatesOf({})')
  })
})
