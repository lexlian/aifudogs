// SPDX-License-Identifier: Apache-2.0
/**
 * The route phase resolves a **model address**.
 *
 * `<provider>/<model>` is a list of one — the caller pinned a provider, so no
 * sibling provider or model is attempted. `<virtual_model>` is the VM's **ring**
 * — every model in admin order, each entry's providers in admin order — and the
 * strategy selects only the ring's start. Readiness and cooldown may skip a
 * candidate but never move one ahead.
 *
 * These cases run the real runtime and a real request scope, because the
 * contribution has to arrive through the phase machinery. The order properties
 * use a **handshake**: the fake upstream withholds the next attempt until the
 * test acknowledges the previous one, so a reordering bug fails by deadlock
 * rather than by a timing tolerance.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createMemoryErrorSink, createRequestScope, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, Principal, RouteDecision, StreamChunk } from '@aifudogs/gateway-core'
import { DEFAULT_MAX_ATTEMPTS, MAX_MAX_ATTEMPTS, ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, ModelTarget, VirtualModel } from '@aifudogs/gateway-registry'
import { failoverDispatch } from '@aifudogs/gateway-routing'
import { maxAttemptsOf, routePlugin } from '../src/index.ts'

const principal: Principal = { tenant: 'acme', principalId: 'caller', roles: [] }

const PROVIDERS: readonly ModelProvider[] = [
  { id: 'azure-us', protocol: 'openai', region: 'us' },
  { id: 'azure-eu', protocol: 'openai', region: 'eu' },
  { id: 'volc-ark', protocol: 'openai', region: 'cn-beijing' },
  { id: 'p1', protocol: 'openai' },
  { id: 'p2', protocol: 'openai' },
  { id: 'p3', protocol: 'openai' },
  { id: 'p4', protocol: 'openai' },
  { id: 'p5', protocol: 'openai' },
  { id: 'p6', protocol: 'openai' },
]

/** The six providers the wide fixture uses. */
const SIX_PROVIDERS: readonly ModelTarget[] = [
  { provider: 'p1' },
  { provider: 'p2' },
  { provider: 'p3' },
  { provider: 'p4' },
  { provider: 'p5' },
  { provider: 'p6' },
]

/**
 * `gpt-4o` declares its United States target at weight 1 and its European one
 * at weight 10, so a VM that lists the United States provider first would be
 * reordered by either weight or cost ordering. It must not be.
 */
const MODELS: readonly ModelDescriptor[] = [
  {
    id: 'gpt-4o',
    capabilities: ['chat', 'tools'],
    targets: [{ provider: 'azure-us', weight: 1 }, { provider: 'azure-eu', weight: 10 }],
  },
  { id: 'deepseek-v4-flash', capabilities: ['chat'], targets: [{ provider: 'volc-ark' }] },
  { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'azure-us' }] },
  // Two deployments behind one provider: a provider address is still one pair.
  {
    id: 'twin',
    capabilities: ['chat'],
    targets: [{ provider: 'azure-us', model: 'twin-a' }, { provider: 'azure-us', model: 'twin-b' }],
  },
  { id: 'alpha', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
  // `beta` is served by p1 and p2; a VM entry may select only p2, and a failure
  // at (p1, alpha) must then never reach (p1, beta).
  { id: 'beta', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] },
  { id: 'gamma', capabilities: ['chat'], targets: [{ provider: 'p3' }] },
  // Twelve pairs: two models, each on six providers. The default cap is 10.
  { id: 'wide-a', capabilities: ['chat'], targets: SIX_PROVIDERS },
  { id: 'wide-b', capabilities: ['chat'], targets: SIX_PROVIDERS },
]

const VIRTUAL_MODELS: readonly VirtualModel[] = [
  {
    id: 'v_chat',
    models: [
      { model: 'gpt-4o', providers: ['azure-us', 'azure-eu'] },
      { model: 'deepseek-v4-flash' },
    ],
  },
  { id: 'v_open', models: [{ model: 'gpt-4o' }] },
  { id: 'v_off', disabled: true, models: [{ model: 'gpt-4o' }] },
  { id: 'v_cap', maxAttempts: 2, models: [{ model: 'alpha' }, { model: 'beta' }, { model: 'gamma' }] },
  // Three models, one pair each: the ring is the admin order.
  { id: 'v_trio', models: [{ model: 'alpha' }, { model: 'beta', providers: ['p2'] }, { model: 'gamma' }] },
  // Three models where one contributes two pairs: the attempt unit is a pair.
  { id: 'v_pairs', models: [{ model: 'beta' }, { model: 'gamma' }] },
  // The same provider for two models: both pairs are declared, so both are in
  // the ring — a provider id never expands a model, but a declared pair is used.
  { id: 'v_expand', models: [{ model: 'alpha' }, { model: 'beta', providers: ['p1'] }] },
  // Rotation fixtures: three single-pair models, so a start index names a model.
  { id: 'v_plain', models: [{ model: 'alpha' }, { model: 'beta', providers: ['p2'] }, { model: 'gamma' }] },
  // Twelve eligible pairs, so the default cap has to bite at 10.
  { id: 'v_wide', models: [{ model: 'wide-a' }, { model: 'wide-b' }] },
  {
    id: 'v_round_robin',
    upstreamRouting: { strategy: 'round_robin' },
    models: [{ model: 'alpha' }, { model: 'beta', providers: ['p2'] }, { model: 'gamma' }],
  },
]

/** A registry over the fixture, installed through the bundle boundary. */
function registryOf(): ModelRegistry {
  const registry = new ModelRegistry([], { providers: PROVIDERS })
  registry.applyBundle(MODELS, { providers: PROVIDERS, virtualModels: VIRTUAL_MODELS })
  return registry
}

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-virtual-models',
    model: 'v_chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    ...overrides,
  }
}

/** Run the route phase once, returning the request it wrote. */
async function route(
  model: string,
  options: Omit<Parameters<typeof routePlugin>[0], 'registry'> = {},
  registry: ModelRegistry = registryOf(),
): Promise<GatewayRequest> {
  const run = await routeRuntime(registry, options)
  return run(model)
}

/**
 * One plugin instance (one process) behind a reusable route call.
 *
 * The round-robin counter is per plugin instance, so consecutive calls must
 * share the instance to observe rotation — exactly as one gateway process
 * shares it across requests.
 * @param registry - the generation to route over.
 * @param options - the plugin options.
 * @returns a function that runs one request through the same phase.
 */
async function routeRuntime(
  registry: ModelRegistry,
  options: Omit<Parameters<typeof routePlugin>[0], 'registry'> = {},
): Promise<(model: string) => Promise<GatewayRequest>> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(routePlugin({ registry, ...options }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-virtual-models', tenant: 'acme', principal })
  return async (model: string) => {
    const parsed = request({ model })
    await runtime.run(handle.scope, parsed, ['route'])
    return parsed
  }
}

/** The `provider/gatewayModel` spelling of a candidate, the pair key. */
function pairOf(candidate: RouteDecision): string {
  return `${candidate.provider ?? ''}/${candidate.gatewayModel ?? candidate.model}`
}

/**
 * A handshake between the test and the fake upstream.
 *
 * `begin` records the pair and then blocks until the test acknowledges it, so
 * the walk cannot start attempt N+1 before attempt N has been released. A
 * reordering bug deadlocks the test instead of racing a timeout.
 */
class RingHandshake {
  private readonly queued: string[] = []
  private readonly waiters: Array<(pair: string) => void> = []
  private release: (() => void) | undefined

  async begin(pair: string): Promise<void> {
    const waiter = this.waiters.shift()
    if (waiter === undefined) this.queued.push(pair)
    else waiter(pair)
    await new Promise<void>((resolve) => { this.release = resolve })
  }

  next(): Promise<string> {
    const queued = this.queued.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    return new Promise((resolve) => { this.waiters.push(resolve) })
  }

  ack(): void {
    const release = this.release
    this.release = undefined
    release?.()
  }
}

/** A source that handshakes every attempt, failing the pairs it is given. */
function handshakeSource(
  handshake: RingHandshake,
  failing: ReadonlySet<string>,
): (candidate: RouteDecision) => AsyncGenerator<StreamChunk> {
  return candidate => (async function* (): AsyncGenerator<StreamChunk> {
    const pair = pairOf(candidate)
    await handshake.begin(pair)
    if (failing.has(pair)) throw new GatewayError('upstream_error', `the ${pair} pair failed`)
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: 'stop' }
  })()
}

/** Walk every candidate with a source that records the pair and always fails. */
async function walkAllFailing(candidates: readonly RouteDecision[]): Promise<string[]> {
  const attempted: string[] = []
  const source = (candidate: RouteDecision) => (async function* (): AsyncGenerator<StreamChunk> {
    const pair = pairOf(candidate)
    attempted.push(pair)
    throw new GatewayError('upstream_error', `the ${pair} pair failed`)
  })()
  await expect((async () => {
    for await (const _chunk of failoverDispatch(candidates, source)) { /* unreachable */ }
  })()).rejects.toBeInstanceOf(GatewayError)
  return attempted
}

describe('the provider form pins one pair', () => {
  it('returns exactly one candidate when the provider serves two deployments', async () => {
    const parsed = await route('azure-us/twin')

    expect(parsed.candidates?.map(candidate => candidate.model)).toEqual(['twin-a'])
    expect(parsed.route).toMatchObject({ provider: 'azure-us', model: 'twin-a', targetId: 'azure-us:twin-a' })
  })

  it('does not fail over to a sibling provider of the model', async () => {
    const parsed = await route('azure-eu/gpt-4o')

    expect(parsed.candidates).toHaveLength(1)
    expect(parsed.route?.provider).toBe('azure-eu')
  })

  it('never attempts another model', async () => {
    const parsed = await route('p1/alpha')
    expect(parsed.candidates?.map(candidate => candidate.gatewayModel)).toEqual(['alpha'])
    expect(await walkAllFailing(parsed.candidates ?? [])).toEqual(['p1/alpha'])
  })
})

describe('the virtual-model form walks the ring in admin order', () => {
  it('returns the admin order, not the weight order', async () => {
    const registry = registryOf()
    // The fixture's weights are the inverse of the admin order, so this test
    // fails if any ordering reads them.
    expect(registry.get('gpt-4o')?.targets.map(target => target.weight)).toEqual([1, 10])

    const parsed = await route('v_chat', {}, registry)
    expect(parsed.candidates?.map(pairOf)).toEqual([
      'azure-us/gpt-4o',
      'azure-eu/gpt-4o',
      'volc-ark/deepseek-v4-flash',
    ])
    expect(parsed.route?.provider).toBe('azure-us')
  })

  it('is deterministic for a fixed generation', async () => {
    const registry = registryOf()
    const first = await route('v_chat', {}, registry)
    const second = await route('v_chat', {}, registry)
    expect(second.candidates?.map(candidate => candidate.targetId))
      .toEqual(first.candidates?.map(candidate => candidate.targetId))
  })

  it('falls back to target declaration order when the entry omits providers', async () => {
    const parsed = await route('v_open')
    expect(parsed.candidates?.map(pairOf)).toEqual(['azure-us/gpt-4o', 'azure-eu/gpt-4o'])
  })

  it('names the gateway model beside the served name on every candidate', async () => {
    const parsed = await route('v_chat')
    expect(parsed.candidates?.map(candidate => [candidate.gatewayModel, candidate.model])).toEqual([
      ['gpt-4o', 'gpt-4o'],
      ['gpt-4o', 'gpt-4o'],
      ['deepseek-v4-flash', 'deepseek-v4-flash'],
    ])
  })
})

describe('the address refusals pass through unchanged', () => {
  it('refuses a virtual-model first segment plus a model as not_found', async () => {
    await expect(route('v_chat/embed')).rejects.toMatchObject({ code: 'not_found', status: 404 })
  })

  it('refuses a disabled virtual model as forbidden with virtual_model_disabled', async () => {
    await expect(route('v_off')).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
      details: { code: 'virtual_model_disabled', virtualModel: 'v_off' },
    })
  })

  it.each(['v_chat/gpt-4o', 'v_chat/gpt-4o/azure-us', 'ghost/gpt-4o', 'gpt-4o', 'azure-us'])(
    'refuses "%s" as not_found',
    async (address) => {
      await expect(route(address)).rejects.toMatchObject({
        code: 'not_found',
        status: 404,
        details: { model: address },
      })
    },
  )
})

describe('selectors skip, and never reorder', () => {
  it('skips a loading candidate and keeps the rest in order', async () => {
    const parsed = await route('v_trio', {
      isTargetReady: candidate => candidate.gatewayModel !== 'beta',
    })
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/alpha', 'p3/gamma'])
  })

  it('applies the cooldown selector as a skip, not a reorder', async () => {
    const parsed = await route('v_trio', {
      selectCandidates: candidates => candidates.filter(candidate => candidate.gatewayModel !== 'beta'),
    })
    expect(parsed.candidates?.map(pairOf)).toEqual(['p1/alpha', 'p3/gamma'])
  })

  it('applies residency as a filter and keeps the remaining order', async () => {
    const parsed = await route('v_chat', { region: 'eu' })
    expect(parsed.candidates?.map(pairOf)).toEqual(['azure-eu/gpt-4o'])
    expect(parsed.metadata.get('route.region')).toBe('eu')
  })

  it('refuses with a structured 400 when every candidate is excluded', async () => {
    await expect(route('azure-us/twin', { isTargetReady: async () => false })).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: { model: 'azure-us/twin' },
    })
    await expect(route('v_chat', { region: 'apac' })).rejects.toMatchObject({
      code: 'invalid_request',
      status: 400,
      details: { model: 'v_chat' },
    })
  })
})

describe('the rotation strategy selects only the ring’s start', () => {
  it('starts at the first model every time when the strategy is disabled', async () => {
    for (const _call of [0, 1, 2]) {
      const parsed = await route('v_plain')
      expect(parsed.candidates?.map(pairOf)).toEqual(['p1/alpha', 'p2/beta', 'p3/gamma'])
      expect(parsed.metadata.get('route.strategy')).toBe('disabled')
    }
  })

  it('rotates A, B, C, A across consecutive calls with round_robin', async () => {
    const run = await routeRuntime(registryOf())
    const starts: string[] = []
    for (const _call of [0, 1, 2, 3]) {
      const parsed = await run('v_round_robin')
      starts.push(pairOf(parsed.candidates![0]!))
      expect(parsed.metadata.get('route.strategy')).toBe('round_robin')
    }
    expect(starts).toEqual(['p1/alpha', 'p2/beta', 'p3/gamma', 'p1/alpha'])
  })

  it('honours a seeded counter and advances it once per VM request', async () => {
    const calls: Array<{ virtualModel: string; eligible: number }> = []
    const seeded = [0, 1, 2]
    let index = 0
    const run = await routeRuntime(registryOf(), {
      roundRobin: (virtualModel: string, eligible: number): number => {
        calls.push({ virtualModel, eligible })
        return seeded[index++]!
      },
    })
    const starts: string[] = []
    for (const _call of [0, 1, 2]) {
      const parsed = await run('v_round_robin')
      starts.push(pairOf(parsed.candidates![0]!))
    }
    expect(starts).toEqual(['p1/alpha', 'p2/beta', 'p3/gamma'])
    // The counter is per VM and advances once, at selection.
    expect(calls).toEqual([
      { virtualModel: 'v_round_robin', eligible: 3 },
      { virtualModel: 'v_round_robin', eligible: 3 },
      { virtualModel: 'v_round_robin', eligible: 3 },
    ])
  })

  it('wraps the ring from the selected model', async () => {
    const parsed = await route('v_round_robin', { roundRobin: () => 1 })
    expect(parsed.candidates?.map(pairOf)).toEqual(['p2/beta', 'p3/gamma', 'p1/alpha'])
  })

  it('rotates over the eligible set, skipping a model whose only pair is unhealthy', async () => {
    const run = await routeRuntime(registryOf(), {
      isTargetReady: candidate => candidate.gatewayModel !== 'beta',
    })
    const starts: string[] = []
    for (const _call of [0, 1, 2]) {
      const parsed = await run('v_round_robin')
      starts.push(pairOf(parsed.candidates![0]!))
    }
    // Two eligible models: the counter advances over A, C only.
    expect(starts).toEqual(['p1/alpha', 'p3/gamma', 'p1/alpha'])
  })

  it('rings from the selected model over the eligible set', async () => {
    const parsed = await route('v_round_robin', {
      roundRobin: () => 1,
      isTargetReady: candidate => candidate.gatewayModel !== 'beta',
    })
    // Start index 1 of [alpha, gamma] is gamma; the ring wraps to alpha.
    expect(parsed.candidates?.map(pairOf)).toEqual(['p3/gamma', 'p1/alpha'])
  })

  it('does not consult the strategy on a provider address', async () => {
    const parsed = await route('azure-eu/gpt-4o', { roundRobin: () => 2 })
    expect(parsed.candidates?.map(pairOf)).toEqual(['azure-eu/gpt-4o'])
    expect(parsed.metadata.has('route.strategy')).toBe(false)
  })
})

describe('the route metadata', () => {
  it('records the requested address, the target, and the eligible-pair cap', async () => {
    const parsed = await route('v_chat')

    expect(parsed.metadata.get('route.requested')).toBe('v_chat')
    expect(parsed.metadata.get('route.targetId')).toBe('azure-us:gpt-4o')
    expect(parsed.metadata.get('route.virtualModel')).toBe('v_chat')
    // Default = the eligible pairs after the entitlement and health filters.
    expect(parsed.metadata.get('route.maxAttempts')).toBe('3')
    expect(maxAttemptsOf(parsed)).toBe(3)
  })

  it('records a virtual model that declares its own cap', async () => {
    const parsed = await route('v_cap')

    expect(parsed.metadata.get('route.maxAttempts')).toBe('2')
    expect(maxAttemptsOf(parsed)).toBe(2)
  })

  it('counts pairs, not models, for the default cap', async () => {
    // `v_pairs` is two models but three pairs (beta is served by p1 and p2).
    const parsed = await route('v_pairs')

    expect(parsed.candidates).toHaveLength(3)
    expect(maxAttemptsOf(parsed)).toBe(3)
  })

  it('caps a ring wider than MAX_MAX_ATTEMPTS at 10', async () => {
    const parsed = await route('v_wide')

    expect(parsed.candidates).toHaveLength(12)
    expect(parsed.metadata.get('route.maxAttempts')).toBe(String(MAX_MAX_ATTEMPTS))
    expect(maxAttemptsOf(parsed)).toBe(MAX_MAX_ATTEMPTS)

    // The cap bounds pair attempts, so ten pairs are attempted, not twelve.
    const attempted: string[] = []
    const source = (candidate: RouteDecision) => (async function* (): AsyncGenerator<StreamChunk> {
      attempted.push(pairOf(candidate))
      throw new GatewayError('upstream_error', 'failed')
    })()
    await expect((async () => {
      for await (const _chunk of failoverDispatch(parsed.candidates ?? [], source, {
        maxAttempts: maxAttemptsOf(parsed),
      })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(GatewayError)
    expect(attempted).toHaveLength(MAX_MAX_ATTEMPTS)
    expect(new Set(attempted).size).toBe(MAX_MAX_ATTEMPTS)
  })

  it('records no cap for a provider form and falls back to the default', async () => {
    const parsed = await route('azure-us/gpt-4o')

    expect(parsed.metadata.has('route.maxAttempts')).toBe(false)
    expect(maxAttemptsOf(parsed)).toBe(DEFAULT_MAX_ATTEMPTS)
  })

  it('falls back to the default when the recorded cap is not a positive integer', () => {
    for (const value of [undefined, 'fast', 0, -2, 2.5]) {
      const parsed = request({ metadata: new Map(value === undefined ? [] : [['route.maxAttempts', value]]) })
      expect(maxAttemptsOf(parsed)).toBe(DEFAULT_MAX_ATTEMPTS)
    }
  })

  it('never records a tier', async () => {
    for (const address of ['v_chat', 'azure-us/gpt-4o']) {
      const parsed = await route(address)
      expect(parsed.metadata.has('route.tier')).toBe(false)
    }
  })
})

describe('the ring walk is ordered, complete, and free of repeats', () => {
  it('walks B, C, A from a start at B, one handshaked attempt at a time', async () => {
    const parsed = await route('v_round_robin', { roundRobin: () => 1 })
    const handshake = new RingHandshake()
    const attempted: string[] = []
    const drain = (async () => {
      for await (const _chunk of failoverDispatch(
        parsed.candidates ?? [],
        handshakeSource(handshake, new Set(['p1/alpha', 'p2/beta', 'p3/gamma'])),
      )) { /* unreachable: every pair fails */ }
    })()
    const failure = drain.then(() => undefined, (error: unknown) => error)

    // Each `next()` can only resolve after the previous attempt was released,
    // so this loop is the handshake: no attempt overlaps or reorders another.
    for (const _step of [0, 1, 2]) {
      attempted.push(await handshake.next())
      handshake.ack()
    }

    expect(attempted).toEqual(['p2/beta', 'p3/gamma', 'p1/alpha'])
    expect(new Set(attempted).size).toBe(attempted.length)
    await expect(failure).resolves.toBeInstanceOf(GatewayError)
  })

  it('serves the first healthy pair after a handshaked failure', async () => {
    const parsed = await route('v_round_robin', { roundRobin: () => 1 })
    const handshake = new RingHandshake()
    const attempted: string[] = []
    const served: StreamChunk[] = []
    const drain = (async () => {
      for await (const chunk of failoverDispatch(
        parsed.candidates ?? [],
        handshakeSource(handshake, new Set(['p2/beta'])),
      )) served.push(chunk)
    })()
    const completion = drain.then(() => 'served', (error: unknown) => error)

    attempted.push(await handshake.next())
    handshake.ack()
    attempted.push(await handshake.next())
    handshake.ack()

    expect(attempted).toEqual(['p2/beta', 'p3/gamma'])
    await expect(completion).resolves.toBe('served')
    expect(served.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
  })

  it('never expands a provider to an undeclared model', async () => {
    // `beta` is also served by p1, but v_trio declares it on p2 only.
    const parsed = await route('v_trio')
    expect(await walkAllFailing(parsed.candidates ?? [])).toEqual(['p1/alpha', 'p2/beta', 'p3/gamma'])
  })

  it('does use a declared pair on the same provider', async () => {
    const parsed = await route('v_expand')
    expect(await walkAllFailing(parsed.candidates ?? [])).toEqual(['p1/alpha', 'p1/beta'])
  })

  it('does not switch models after the first chunk', async () => {
    const parsed = await route('v_trio')
    const attempted: string[] = []
    const source = (candidate: RouteDecision) => (async function* (): AsyncGenerator<StreamChunk> {
      attempted.push(pairOf(candidate))
      yield { type: 'text-delta', index: 0, text: 'partial' }
      throw new GatewayError('upstream_error', 'the stream was reset')
    })()

    await expect((async () => {
      for await (const _chunk of failoverDispatch(parsed.candidates ?? [], source)) { /* unreachable */ }
    })()).rejects.toThrow(/stream was reset/)
    // The first chunk committed the candidate: the ring is not walked further.
    expect(attempted).toEqual(['p1/alpha'])
  })
})
