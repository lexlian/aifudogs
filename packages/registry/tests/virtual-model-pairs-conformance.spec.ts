// SPDX-License-Identifier: Apache-2.0
/**
 * conformance corpus: one virtual-model → pair rule, four thin adapters.
 *
 * The registry owns the one predicate (`virtualModelPairs`); the policy grant,
 * the `/v1/models` listing, the control-plane preview and the route ring each
 * project it into their own output shape. This corpus runs the five documented
 * edge cases (omitted provider list, stale model id, region constraint,
 * duplicate providers, disabled VM) through all four adapters and asserts the
 * pair sets are equal where the rule is the same and pins the exact intended
 * difference where a consumer has no tenant/region to filter by.
 */

import { describe, expect, it } from 'vitest'
import {
  GatewayError,
} from '@aifudogs/gateway-core'
import {
  ModelRegistry,
  virtualModelPairs as registryPairs,
} from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, VirtualModel } from '@aifudogs/gateway-registry'
import {
  catalogueFacts,
  virtualModelPairs as controlPairs,
} from '@aifudogs/gateway-control'
import type { EntitlementCatalogue } from '@aifudogs/gateway-control'
import { virtualModelPairs as policyPairs } from '../../first-party-plugins/src/policy.ts'
import { virtualModelPairs as httpPairs } from '../../http/src/routes/models.ts'

const PROVIDERS: readonly ModelProvider[] = [
  { id: 'p-us', protocol: 'openai', region: 'us' },
  { id: 'p-eu', protocol: 'openai', region: 'eu' },
  { id: 'p-plain', protocol: 'openai' },
]

const MODELS: readonly ModelDescriptor[] = [
  { id: 'm-multi', capabilities: ['chat'], targets: [{ provider: 'p-us' }, { provider: 'p-eu' }] },
  { id: 'm-one', capabilities: ['chat'], targets: [{ provider: 'p-plain' }] },
  { id: 'm-hidden', capabilities: ['chat'], tenants: ['other'], targets: [{ provider: 'p-plain' }] },
]

const CONTEXT = { tenant: 'acme' }

/** The corpus. `v-stale` is intentionally not installed via applyBundle (which refuses stale ids). */
const CORPUS: readonly VirtualModel[] = [
  { id: 'v-omit', models: [{ model: 'm-multi' }] },
  { id: 'v-stale', models: [{ model: 'm-gone' }, { model: 'm-one' }] },
  { id: 'v-region', models: [{ model: 'm-multi' }] },
  { id: 'v-dupe', models: [{ model: 'm-multi', providers: ['p-eu', 'p-us', 'p-eu'] }] },
  { id: 'v-disabled', disabled: true, models: [{ model: 'm-one' }] },
  { id: 'v-visible', models: [{ model: 'm-one' }, { model: 'm-hidden' }] },
]

/** A registry over the valid models; providers are registered before the models. */
function registryOf(): ModelRegistry {
  return new ModelRegistry(MODELS, { providers: PROVIDERS })
}

/** The control-side projection of the same catalogue. */
function factsOf() {
  const catalogue: EntitlementCatalogue = {
    models: MODELS.map(model => ({
      id: model.id,
      targets: model.targets.map(target => ({ provider: target.provider })),
    })),
  }
  return catalogueFacts(catalogue)
}

/** A stable pair key from any adapter's output shape. */
function keysOf(pairs: readonly { provider: string; model: string }[]): readonly string[] {
  return pairs.map(pair => `${pair.provider}/${pair.model}`)
}

/** Every adapter sees the same pair set for every VM in the corpus. */
describe('the four VM→pair adapters agree', () => {
  it.each(CORPUS.map(vm => [vm.id, vm] as const))('%s', (_id, vm) => {
    const registry = registryOf()
    const facts = factsOf()
    const expected = keysOf(registryPairs(registry, vm))

    expect(expected).toEqual(keysOf(policyPairs(registry, vm)))
    expect(expected).toEqual(keysOf(httpPairs(registry, vm)))
    expect(expected).toEqual([...controlPairs(vm, facts)])
  })

  it('omitted provider list, stale model id and duplicate providers produce the documented pairs', () => {
    const registry = registryOf()
    const facts = factsOf()
    const vm = (id: string): VirtualModel => CORPUS.find(candidate => candidate.id === id)!

    // Omitted providers → every target, declaration order.
    expect([...controlPairs(vm('v-omit'), facts)]).toEqual(['p-us/m-multi', 'p-eu/m-multi'])
    // A stale model id contributes nothing; the live entry still does.
    expect([...controlPairs(vm('v-stale'), facts)]).toEqual(['p-plain/m-one'])
    // Duplicate providers dedupe, keeping the first occurrence in admin order.
    expect([...controlPairs(vm('v-dupe'), facts)]).toEqual(['p-eu/m-multi', 'p-us/m-multi'])
    expect(keysOf(registryPairs(registry, vm('v-dupe')))).toEqual(['p-eu/m-multi', 'p-us/m-multi'])
  })
})

/** The documented differences are encoded as context on the one predicate. */
describe('the intended per-consumer differences are explicit', () => {
  it('region is a hard filter on the route ring, not on the entitlement view', () => {
    const registry = registryOf()
    const vm = CORPUS.find(candidate => candidate.id === 'v-region')!

    expect(keysOf(registryPairs(registry, vm))).toEqual(['p-us/m-multi', 'p-eu/m-multi'])
    expect(keysOf(registryPairs(registry, vm, { region: 'us' }))).toEqual(['p-us/m-multi'])
    expect(keysOf(registryPairs(registry, vm, { region: 'eu' }))).toEqual(['p-eu/m-multi'])
    expect(keysOf(registryPairs(registry, vm, { region: 'apac' }))).toEqual([])
    // Control has no region in its data model; policy/http adapters take no
    // context at all. The entitlement view stays whole by design.
    expect([...controlPairs(vm, factsOf())]).toEqual(['p-us/m-multi', 'p-eu/m-multi'])
  })

  it('visibility filters the route ring but not the entitlement view', () => {
    const registry = registryOf()
    const vm = CORPUS.find(candidate => candidate.id === 'v-visible')!

    expect(keysOf(registryPairs(registry, vm))).toEqual(['p-plain/m-one', 'p-plain/m-hidden'])
    expect(keysOf(registryPairs(registry, vm, { visibility: CONTEXT }))).toEqual(['p-plain/m-one'])
    // The entitlement adapters have no tenant; they grant both pairs.
    expect(keysOf(policyPairs(registry, vm))).toEqual(['p-plain/m-one', 'p-plain/m-hidden'])
    expect(keysOf(httpPairs(registry, vm))).toEqual(['p-plain/m-one', 'p-plain/m-hidden'])
  })

  it('the disabled guard lives in the consumer, not in the predicate', () => {
    const vm = CORPUS.find(candidate => candidate.id === 'v-disabled')!
    // The predicate is total and does not consult `disabled` (the request path
    // checks it before expanding); the control catalogue has no such field.
    expect(keysOf(registryPairs(registryOf(), vm))).toEqual(['p-plain/m-one'])
    expect([...controlPairs(vm, factsOf())]).toEqual(['p-plain/m-one'])

    // The request path refuses the disabled VM with its own code.
    const installed = new ModelRegistry([], { providers: PROVIDERS })
    installed.applyBundle(MODELS, { providers: PROVIDERS, virtualModels: [vm] })
    let failure: GatewayError | undefined
    try {
      installed.resolveAddress('v-disabled', CONTEXT)
    } catch (error) {
      if (error instanceof GatewayError) failure = error
      else throw error
    }
    expect(failure?.details).toMatchObject({ code: 'virtual_model_disabled' })
  })
})
