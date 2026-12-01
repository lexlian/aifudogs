import { describe, expect, it } from 'vitest'
import {
  defineConfigSchema,
  definePlugin,
  runPlugin,
  validateConfig,
} from '@aifudogs/gateway-plugin/sdk'

/** The plugin SDK: a third party can define, validate, and test. */

describe('the public plugin SDK', () => {
  it('validates a config with defaults and required fields', () => {
    const schema = defineConfigSchema({
      type: 'object',
      required: ['threshold'],
      properties: {
        threshold: { type: 'number' },
        mode: { type: 'string', enum: ['block', 'warn'], default: 'warn' },
      },
    })
    expect(validateConfig(schema, { threshold: 10 })).toEqual({
      ok: true,
      value: { threshold: 10, mode: 'warn' },
      errors: [],
    })
    const invalid = validateConfig(schema, { threshold: 'ten', extra: true })
    expect(invalid.ok).toBe(false)
    expect(invalid.errors.join('\n')).toMatch(/threshold must be a number/)
    expect(invalid.errors.join('\n')).toMatch(/extra is not a known setting/)
  })

  it('runs a plugin through the real runtime', async () => {
    const plugin = definePlugin({
      name: 'sdk-demo',
      // A chunk inspector requires the streamChunk declaration; the runner
      // then exercises both the scoped phase and the per-delta seam.
      phases: ['route', 'streamChunk'],
      onError: 'fail-open',
      apply(_ctx, hooks) {
        hooks.on('route', (_scope, request) => {
          request.metadata.set('routed', true)
        })
        hooks.contributeChunk({
          name: 'sdk-demo',
          inspect(chunk) {
            return chunk.type === 'text-delta' ? { action: 'rewrite', text: chunk.text.toUpperCase() } : { action: 'pass' }
          },
        })
      },
    })

    const result = await runPlugin(plugin, {
      chunks: [{ type: 'text-delta', index: 0, text: 'hello' }],
    })
    expect(result.metadata.get('routed')).toBe(true)
    expect(result.spans.map(span => `${span.plugin}:${span.phase}`)).toEqual(['sdk-demo:route'])
    expect(result.chunks[0]).toEqual({ type: 'text-delta', index: 0, text: 'HELLO' })
  })

  it('reports a contained failure through the declared policy', async () => {
    const plugin = definePlugin({
      name: 'sdk-boom',
      phase: 'route',
      onError: 'fail-open',
      apply(_ctx, hooks) {
        hooks.on('route', () => {
          throw new Error('boom')
        })
      },
    })
    const result = await runPlugin(plugin)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatchObject({ plugin: 'sdk-boom', phase: 'route', policy: 'fail-open' })
    expect(result.spans[0]).toMatchObject({ outcome: 'fail-open', error: 'boom' })
  })
})
