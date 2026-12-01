// SPDX-License-Identifier: Apache-2.0
/**
 * An audit export failure reaches the error sink.
 *
 * The request path stays fail-open: a SIEM outage must not change a request's
 * outcome. But "fail open" is not "fail silent". `serve.ts` now reports
 * the failure to the same composite sink the runtime uses, so it is attributed
 * to a plugin/phase, counted in the fault metrics and visible to alert sinks.
 *
 * The behavioural half runs the exact sink shape `serve.ts` builds. The static
 * half guards the composition-root wiring, because the audit package's tests
 * cannot boot the whole CLI gateway (and this PR may only add tests here).
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createCompositeErrorSink, createMemoryErrorSink } from '@aifudogs/gateway-plugin'
import type { PluginErrorReport } from '@aifudogs/gateway-plugin'

const serveSource = readFileSync(fileURLToPath(new URL('../../cli/src/serve.ts', import.meta.url)), 'utf8')
const code = serveSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** The report shape serve.ts emits for an export failure. */
function exportFailure(error: unknown): PluginErrorReport {
  return {
    plugin: 'audit-exporter',
    phase: 'audit',
    policy: 'fail-open',
    requestId: 'audit-export',
    error,
    at: new Date().toISOString(),
  }
}

describe('audit export failures reach the error sink', () => {
  it('a report reaches every sink in the composite, including the metrics seam', () => {
    const memory = createMemoryErrorSink()
    const metricReports: PluginErrorReport[] = []
    const sink = createCompositeErrorSink(memory, { report: report => metricReports.push(report) })

    const failure = exportFailure(new Error('the SIEM rejected the batch'))
    sink.report(failure)

    expect(memory.reports).toEqual([failure])
    expect(metricReports).toEqual([failure])
    expect(memory.reports[0]).toMatchObject({
      plugin: 'audit-exporter',
      phase: 'audit',
      policy: 'fail-open',
      requestId: 'audit-export',
    })
  })

  it('the error sink never throws, even when one of its sinks is broken', () => {
    const memory = createMemoryErrorSink()
    const sink = createCompositeErrorSink({ report: () => { throw new Error('alert sink down') } }, memory)
    expect(() => sink.report(exportFailure(new Error('export failed')))).not.toThrow()
    expect(memory.reports).toHaveLength(1)
  })

  it('serve.ts routes the exporter onError through the shared runtime sink', () => {
    // One sink instance is created and used in both places: the exporter's
    // onError and the runtime's errorSink option.
    expect(code).toContain('const runtimeErrorSink = createCompositeErrorSink(')
    expect(code).toMatch(/onError: error => runtimeErrorSink\.report\(\{[\s\S]*?plugin: 'audit-exporter'/)
    expect(code).toMatch(/onError: error => runtimeErrorSink\.report\(\{[\s\S]*?policy: 'fail-open'/)
    expect(code).toContain('errorSink: runtimeErrorSink,')
  })

  it('serve.ts no longer writes export failures with a bare console.error', () => {
    expect(code).not.toMatch(/console\.error\(JSON\.stringify\(\{\s*type: 'audit',\s*event: 'export-failed'/)
  })
})
