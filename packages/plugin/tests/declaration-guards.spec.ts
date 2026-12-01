// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  PhaseContributionError,
  ToolCallAssembler,
  createConsoleErrorSink,
  createNoopErrorSink,
  definePlugin,
  emitGuarded,
} from '@aifudogs/gateway-plugin'
import type { PluginErrorReport } from '@aifudogs/gateway-plugin'
import { validateConfig } from '@aifudogs/gateway-plugin/sdk'

/**
 * The declaration-time guards.
 *
 * A plugin is third-party input: its declaration, its config, and its error
 * reports all cross the boundary. These cases pin the refusal paths — a
 * nameless plugin, a plugin with no phase, an absent required config field, a
 * dispatch that throws before any listener runs — so a malformed declaration
 * fails loudly at load time instead of producing a silently inert plugin.
 */

describe('the plugin declaration guards', () => {
  it('refuses a plugin with no name', () => {
    expect(() => definePlugin({ name: '   ', phase: 'auth', apply() { /* unused */ } }))
      .toThrow(/a plugin must have a name/)
  })

  it('refuses a plugin that declares no phase', () => {
    expect(() => definePlugin({ name: 'noop', apply() { /* unused */ } } as never))
      .toThrow(/must declare at least one phase/)
  })

  it('names "none" when the offending plugin declared no phases', () => {
    expect(new PhaseContributionError('p', 'auth', [], 'r').message).toMatch(/declared: none/)
  })
})

describe('the error sinks', () => {
  it('discards a report without failing', () => {
    expect(() => createNoopErrorSink().report({} as PluginErrorReport)).not.toThrow()
  })

  it('renders a non-Error failure as a string', () => {
    const lines: string[] = []
    const sink = createConsoleErrorSink((line) => { lines.push(line) })
    sink.report({
      plugin: 'p',
      phase: 'auth',
      policy: 'fail-closed',
      requestId: 'req-1',
      error: 'boom',
      at: 0,
    } as unknown as PluginErrorReport)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('boom')
  })
})

describe('the guarded event emitter', () => {
  it('contains a dispatch fault before any listener runs', () => {
    const ctx = new Context()
    Object.defineProperty(ctx.events, 'dispatch', {
      configurable: true,
      value: () => { throw new Error('bus down') },
    })
    const result = emitGuarded(ctx, 'evt')
    expect(result.delivered).toBe(0)
    expect(result.errors).toHaveLength(1)
  })
})

describe('the config schema validator', () => {
  it('reports a required field with no default', () => {
    const result = validateConfig({ type: 'string' }, undefined)
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('config is required')
  })

  it('recognises an array value', () => {
    expect(validateConfig({ type: 'array' }, [1, 2]).ok).toBe(true)
  })

  it('reports an enum mismatch', () => {
    const result = validateConfig({ type: 'string', enum: ['a', 'b'] }, 'c')
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('config must be one of a, b')
  })

  it('skips an absent optional property instead of inventing it', () => {
    const result = validateConfig({ type: 'object', properties: { a: { type: 'string' } } }, {})
    expect(result.ok).toBe(false)
    expect(result.value).toBeUndefined()
    expect(result.errors).toContain('config.a is required')
  })
})

describe('the tool-call assembler omits an absent name', () => {
  it('assembles a completed call that carried no name', () => {
    const assembler = new ToolCallAssembler()
    const calls = assembler.push({ type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta: '{"x":1}' } as never)
    expect(calls).toEqual([{ id: 'c1', arguments: '{"x":1}' }])
  })

  it('flushes a fragment that never parsed, without a name', () => {
    const assembler = new ToolCallAssembler()
    assembler.push({ type: 'tool-call-delta', index: 0, id: 'c1', argumentsDelta: '{"x"' } as never)
    expect(assembler.flush()).toEqual([{ id: 'c1', arguments: '{"x"' }])
  })
})
