// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { resolveCachePolicy } from '@aifudogs/gateway-cache'
import { DEFAULT_L0_POLICY, DEFAULT_L1_POLICY } from '@aifudogs/gateway-core'
import type { CacheConfig, CliConfig } from '../src/config.ts'
import { loadConfig, validateCacheConfig } from '../src/config.ts'

/**
 * One resolved cache policy.
 *
 * The base types and defaults live in core; the cache package re-exports them
 * so every existing consumer keeps its import path. `resolveCachePolicy`
 * applies the defaults once and merges the deployment block with the registry
 * model block in the documented order.
 */

describe('one resolved cache policy', () => {
  it('resolveCachePolicy({}) equals the shipped §2.3 defaults', () => {
    expect(resolveCachePolicy({})).toEqual({
      exposePlanHeader: true,
      l0: {
        enabled: true,
        maxBreakpoints: 4,
        ttl: '5m',
        openAiMode: 'implicit',
        openAiTtl: '30m',
      },
      l1: {
        enabled: false,
        ttlSeconds: 300,
        maxEntries: 1_000,
        maxEntryBytes: 262_144,
        store: 'memory',
        keySaltVersion: 1,
        streaming: true,
      },
    })
    // The defaults are core's single declarations, not cache-local copies.
    expect(DEFAULT_L0_POLICY.maxBreakpoints).toBe(4)
    expect(DEFAULT_L1_POLICY.maxEntryBytes).toBe(262_144)
  })

  it('the committed gateway.config.yaml ships values equal to the effective defaults', () => {
    const { config } = loadConfig('config/gateway.config.yaml')
    expect(resolveCachePolicy(config)).toEqual(resolveCachePolicy({}))
  })

  it('merges the model block over the deployment block, but enabled:false still wins', () => {
    const config: CacheConfig = {
      exposePlanHeader: false,
      l0: { enabled: false, minPrefixTokens: 900, increment: 64, maxBreakpoints: 2 },
      l1: { enabled: true, maxEntryBytes: 4_096 },
    }
    const resolved = resolveCachePolicy(
      { cache: config },
      { minPrefixTokens: 256, increment: 32, style: 'openai', enabled: true },
    )
    expect(resolved.exposePlanHeader).toBe(false)
    expect(resolved.l0).toMatchObject({
      enabled: false,
      minPrefixTokens: 256,
      increment: 32,
      style: 'openai',
      maxBreakpoints: 2,
      ttl: '5m',
    })
    expect(resolved.l1).toMatchObject({ enabled: true, maxEntryBytes: 4_096, ttlSeconds: 300 })
  })

  it('the deployment DTO derives its field set from core and carries l0.increment', () => {
    const dto: CacheConfig = { l0: { increment: 64 }, l1: { streaming: false } }
    expect(dto.l0?.increment).toBe(64)
    expect(resolveCachePolicy({ cache: dto }).l0.increment).toBe(64)
  })

  it('validateCacheConfig covers the full policy', () => {
    const invalid = (cache: CacheConfig): (() => void) =>
      () => validateCacheConfig({ cache } as CliConfig, 'gateway.config.yaml')
    expect(invalid({ l0: { openAiTtl: '1h' as never } })).toThrow(/OpenAI cache TTL/)
    expect(invalid({ l0: { style: 'bogus' as never } })).toThrow(/cache\.l0\.style/)
    expect(invalid({ l0: { openAiMode: 'magic' as never } })).toThrow(/cache\.l0\.openAiMode/)
    expect(invalid({ l0: { ttl: '9h' as never } })).toThrow(/cache\.l0\.ttl/)
    expect(invalid({ l0: { increment: 0 } })).toThrow(/cache\.l0\.increment/)
    expect(invalid({ l0: { maxBreakpoints: -1 } })).toThrow(/cache\.l0\.maxBreakpoints/)
    expect(invalid({ l1: { ttlSeconds: 0 } })).toThrow(/cache\.l1\.ttlSeconds/)
    expect(invalid({ l1: { store: 'disk' as never } })).toThrow(/cache\.l1\.store/)
    expect(invalid({ exposePlanHeader: 'yes' as never })).toThrow(/cache\.exposePlanHeader/)
    expect(() => validateCacheConfig({ cache: { l0: { increment: 128 } } } as CliConfig, 'gateway.config.yaml')).not.toThrow()
  })

  it('each numeric default literal has one declaration in the owned sources', () => {
    const owned = [
      'packages/core/src/cache-policy.ts',
      'packages/cache/src/plan.ts',
      'packages/cache/src/min-prefix.ts',
      'packages/cache/src/policy.ts',
      'packages/cli/src/config.ts',
    ]
    const text = owned.map(path => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')).join('\n')
    const count = (literal: string): number => text.split(literal).length - 1
    expect(count('256 * 1_024')).toBe(1)
    expect(count('ttlSeconds: 300')).toBe(1)
    expect(count('keySaltVersion: 1')).toBe(1)
    expect(count('maxBreakpoints: 4')).toBe(1)
    expect(count('= 1_024')).toBe(1)
  })
})
