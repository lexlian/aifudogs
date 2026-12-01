import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { emitGuarded } from '@aifudogs/gateway-plugin'

describe('the emit starvation guard (A7)', () => {
  it('runs every listener even when one throws', () => {
    const ctx = new Context()
    const log: string[] = []
    ctx.on('gateway/test', () => {
      log.push('first')
      throw new Error('listener exploded')
    })
    ctx.on('gateway/test', () => {
      log.push('second')
    })

    const result = emitGuarded(ctx, 'gateway/test')

    expect(log).toEqual(['first', 'second'])
    expect(result.delivered).toBe(1)
    expect(result.errors).toHaveLength(1)
  })

  it('does not let a listener starve the policy listeners behind it', () => {
    const ctx = new Context()
    const log: string[] = []
    ctx.on('gateway/policy', () => {
      throw new Error('notifier exploded')
    })
    ctx.on('gateway/policy', () => {
      log.push('policy')
    })

    emitGuarded(ctx, 'gateway/policy')

    expect(log).toEqual(['policy'])
  })

  it('reports no errors when every listener succeeds', () => {
    const ctx = new Context()
    ctx.on('gateway/ok', () => { /* succeeds */ })

    const result = emitGuarded(ctx, 'gateway/ok')

    expect(result.errors).toHaveLength(0)
    expect(result.delivered).toBe(1)
  })

  it('passes the event arguments to the listener', () => {
    const ctx = new Context()
    let seen: unknown
    ctx.on('gateway/args', (value: unknown) => {
      seen = value
    })

    emitGuarded(ctx, 'gateway/args', { id: 7 })

    expect(seen).toEqual({ id: 7 })
  })
})
