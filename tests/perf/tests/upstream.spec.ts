// SPDX-License-Identifier: Apache-2.0
/**
 * The upstream selection gate. A green perf run is only evidence if the
 * harness reports which mock upstream produced it — and falls back visibly.
 */

import { describe, expect, it, vi } from 'vitest'
import { selectUpstream } from '../lib/upstream.ts'
import type { UpstreamFactory, UpstreamHandle } from '../lib/types.ts'

function handle(kind: 'llmsim' | 'inline'): UpstreamHandle {
  return {
    kind,
    version: `${kind}-test`,
    openaiBaseUrl: `http://127.0.0.1:1/${kind}/v1`,
    upstreamModel: 'gpt-5',
    markerFor: (scenario) => `[[${kind}:${scenario}]]`,
    stats: () => ({ requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 }),
    close: async () => {},
  }
}

function factory(kind: 'llmsim' | 'inline', overrides: Partial<UpstreamFactory> = {}): UpstreamFactory {
  return {
    kind,
    available: () => true,
    start: async () => handle(kind),
    ...overrides,
  }
}

describe('upstream selection', () => {
  it('uses the explicitly requested inline factory', async () => {
    const llmsim = factory('llmsim', { start: vi.fn() })
    const inline = factory('inline')
    const result = await selectUpstream('inline', {}, { llmsim, inline })
    expect(result.handle.kind).toBe('inline')
    expect(result.fallback).toBeUndefined()
    expect(llmsim.start).not.toHaveBeenCalled()
  })

  it('uses the explicitly requested llmsim factory', async () => {
    const result = await selectUpstream('llmsim', {}, {
      llmsim: factory('llmsim'),
      inline: factory('inline'),
    })
    expect(result.handle.kind).toBe('llmsim')
  })

  it('fails loudly when an explicit llmsim request cannot start', async () => {
    await expect(selectUpstream('llmsim', {}, {
      llmsim: factory('llmsim', { start: async () => { throw new Error('native binding missing') } }),
      inline: factory('inline'),
    })).rejects.toThrow('native binding missing')
  })

  it('prefers llmsim in auto mode', async () => {
    const result = await selectUpstream('auto', {}, {
      llmsim: factory('llmsim'),
      inline: factory('inline'),
    })
    expect(result.handle.kind).toBe('llmsim')
    expect(result.fallback).toBeUndefined()
  })

  it('falls back visibly when llmsim cannot start (AP8)', async () => {
    const sink = vi.fn()
    const result = await selectUpstream('auto', {}, {
      llmsim: factory('llmsim', { start: async () => { throw new Error('port in use') } }),
      inline: factory('inline'),
    }, sink)
    expect(result.handle.kind).toBe('inline')
    expect(result.fallback).toEqual({ from: 'llmsim', to: 'inline', reason: 'port in use' })
    expect(sink).toHaveBeenCalledWith({
      type: 'upstream',
      event: 'fallback',
      from: 'llmsim',
      to: 'inline',
      reason: 'port in use',
    })
  })

  it('falls back visibly when llmsim is unavailable', async () => {
    const sink = vi.fn()
    const result = await selectUpstream('auto', {}, {
      llmsim: factory('llmsim', { available: () => false, start: vi.fn() }),
      inline: factory('inline'),
    }, sink)
    expect(result.handle.kind).toBe('inline')
    expect(result.fallback?.reason).toContain('not available')
    expect(sink).toHaveBeenCalledOnce()
  })

  it('truncates a long fallback reason so a log line stays bounded', async () => {
    const long = 'x'.repeat(500)
    const result = await selectUpstream('auto', {}, {
      llmsim: factory('llmsim', { start: async () => { throw new Error(long) } }),
      inline: factory('inline'),
    })
    expect(result.fallback?.reason).toHaveLength(240)
  })
})
