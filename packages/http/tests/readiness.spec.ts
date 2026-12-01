// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { Readiness } from '@aifudogs/gateway-http'

describe('readiness', () => {
  it('is ready immediately without a ramp', async () => {
    const readiness = new Readiness()
    const report = await readiness.report()
    expect(report.ready).toBe(true)
    expect(report.status).toBe('ok')
  })

  it('is not ready until the warm-up ramp elapses', async () => {
    let now = 1_000
    const readiness = new Readiness({ rampMs: 500, now: () => now })
    expect((await readiness.report()).ready).toBe(false)
    expect((await readiness.report()).status).toBe('ramp')

    now += 500
    expect((await readiness.report()).ready).toBe(true)
  })

  it('is not ready while draining', async () => {
    const readiness = new Readiness()
    readiness.drain()
    const report = await readiness.report()
    expect(report.ready).toBe(false)
    expect(report.status).toBe('drain')
  })

  it('is not ready when the state store is unreachable', async () => {
    const readiness = new Readiness({ stateStoreOk: () => false })
    const report = await readiness.report()
    expect(report.ready).toBe(false)
    expect(report.status).toBe('state-store')
  })

  it('is not ready without an active policy bundle', async () => {
    const readiness = new Readiness({ bundleGeneration: () => undefined })
    const report = await readiness.report()
    expect(report.ready).toBe(false)
    expect(report.status).toBe('policy-bundle')
  })

  it('reports every check in evaluation order', async () => {
    const readiness = new Readiness({ rampMs: 10, stateStoreOk: () => true, bundleGeneration: () => 'gen_1' })
    const report = await readiness.report()
    expect(report.checks.map(check => check.name)).toEqual(['ramp', 'drain', 'state-store', 'policy-bundle'])
  })

  it('reports the gateway bundle block without adding a failing check', async () => {
    const readiness = new Readiness({
      bundleStatus: () => ({
        appliedVersion: 42,
        pendingSections: ['deploymentConfig'],
        degradations: ['priceCatalog:feed unreachable'],
        sectionErrors: {
          budget: 'budget store down',
          priceCatalog: 'feed unreachable',
        },
        generation: 'sha256:abc',
        lastRejection: { code: 'tampered', reason: 'signature mismatch' },
        lastVerifiedAt: '2026-11-23T10:00:00Z',
      }),
    })
    const report = await readiness.report()
    // A staged restart and per-section errors are reported, never enforced: /readyz stays 200.
    expect(report.ready).toBe(true)
    expect(report.status).toBe('ok')
    expect(report.checks.map(check => check.name)).toEqual(['ramp', 'drain', 'state-store', 'policy-bundle'])
    expect(report.bundle).toEqual({
      appliedVersion: 42,
      pendingSections: ['deploymentConfig'],
      degradations: ['priceCatalog:feed unreachable'],
      sectionErrors: {
        budget: 'budget store down',
        priceCatalog: 'feed unreachable',
      },
      generation: 'sha256:abc',
      lastRejection: { code: 'tampered', reason: 'signature mismatch' },
      lastVerifiedAt: '2026-11-23T10:00:00Z',
    })
  })

  it('answers 200 when an optional section is absent and carried only in sectionErrors', async () => {
    const readiness = new Readiness({
      bundleStatus: () => ({
        appliedVersion: 7,
        pendingSections: [],
        degradations: ['priceCatalog is absent; the cached rate card is retained'],
        sectionErrors: { priceCatalog: 'control plane has no catalog' },
      }),
    })
    const report = await readiness.report()
    expect(report.ready).toBe(true)
    expect(report.status).toBe('ok')
    expect(report.checks.map(check => check.name)).toEqual(['ramp', 'drain', 'state-store', 'policy-bundle'])
    expect(report.bundle?.sectionErrors).toEqual({ priceCatalog: 'control plane has no catalog' })
  })

  it('omits the bundle block when no status source is configured', async () => {
    const report = await new Readiness().report()
    expect(report.bundle).toBeUndefined()
  })

  it('reports the installed registry generation and last rejection when configured', async () => {
    const readiness = new Readiness({
      registryStatus: () => ({
        installedGeneration: 3,
        registryGeneration: 'gen-3',
        lastRejection: { code: 'tampered', reason: 'signature mismatch' },
        providers: 2,
        models: 5,
      }),
    })
    expect((await readiness.report()).registry).toEqual({
      installedGeneration: 3,
      registryGeneration: 'gen-3',
      lastRejection: { code: 'tampered', reason: 'signature mismatch' },
      providers: 2,
      models: 5,
    })
  })
})
