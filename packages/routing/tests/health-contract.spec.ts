// SPDX-License-Identifier: Apache-2.0
/**
 * The two-provider handshake.
 *
 * The registry drops a declared-unhealthy target before the failover walk sees
 * it. The source below refuses to dial the sick provider at all, so a regression
 * that re-admits it fails by deadlock/counter rather than by a timing margin.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { failoverDispatch } from '../src/index.ts'

const providers = [
  { id: 'sick', protocol: 'openai' as const, baseUrl: 'http://sick.test/v1' },
  { id: 'well', protocol: 'openai' as const, baseUrl: 'http://well.test/v1' },
]

async function collect(source: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

describe('the declared-health failover handshake', () => {
  it('dials only the healthy target when both providers are declared', async () => {
    const models = [
      {
        id: 'chat',
        capabilities: ['chat'] as const,
        // The unhealthy target is declared first and heaviest: health must
        // win over both declaration order and weight.
        targets: [
          { provider: 'sick', weight: 10, health: { state: 'unhealthy' as const } },
          { provider: 'well', weight: 1, health: { state: 'healthy' as const } },
        ],
      },
    ]
    const registry = new ModelRegistry(models, { providers })
    registry.applyBundle(models, { providers, virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat' }] }] })

    const candidates = registry.resolveAddress('grp_chat', { tenant: 'acme' })
    expect(candidates.map(candidate => candidate.provider)).toEqual(['well'])

    let acknowledged = false
    const dialled: string[] = []
    const chunks = await collect(failoverDispatch(candidates, candidate => (async function* () {
      dialled.push(candidate.provider ?? 'unknown')
      // The handshake: the healthy source will not emit until the caller has
      // acknowledged the candidate it was handed.
      expect(acknowledged).toBe(true)
      yield { type: 'text-delta', index: 0, text: 'served by well' }
      yield { type: 'finish', reason: 'stop' }
    })(), {
      onCandidate: () => { acknowledged = true },
    }))

    expect(dialled).toEqual(['well'])
    expect(chunks).toHaveLength(2)
  })

  it('names the 503 refusal instead of calling a single unhealthy provider', async () => {
    const models = [
      { id: 'chat', capabilities: ['chat'] as const, targets: [{ provider: 'sick', health: { state: 'unhealthy' as const } }] },
    ]
    const registry = new ModelRegistry(models, { providers })
    registry.applyBundle(models, { providers, virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat' }] }] })

    let error: unknown
    try {
      registry.resolveAddress('grp_chat', { tenant: 'acme' })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(GatewayError)
    expect(error).toMatchObject({ status: 503, details: { code: 'provider_unavailable' } })
  })
})
