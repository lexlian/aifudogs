// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  VirtualKeyStore,
  buildChain,
  entitlementFromRules,
  resolvePrincipal,
  spiffeWorkloadVerifier,
  toPrincipal,
} from '@aifudogs/gateway-identity'
import type {
  FederatedClaims,
  FederatedEntitlementRule,
  FederatedVerifier,
  KeyHasher,
  OrgTree,
} from '@aifudogs/gateway-identity'

/**
 * Claim-mapped federated entitlement.
 *
 * The evaluator is the pure half: the union of every matching rule, and
 * `undefined` — never an empty default grant — when nothing matches. The
 * resolver is the applied half: a federated chain carries the union, a virtual
 * key never consults the seam, and a workload's directory lists arrive through
 * the same path.
 */

/** A cheap deterministic hasher for the virtual-key cases. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

/** A tree the federated claims validate against. */
const tree: OrgTree = {
  orgId: 'acme',
  units: [
    { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
    { id: 'platform', parentId: 'acme', kind: 'team', name: 'platform', path: 'acme/platform' },
  ],
}

/** A verifier that proves a fixed set of claims. */
function verifierOf(claims: FederatedClaims | undefined): FederatedVerifier {
  return { async verify() { return claims } }
}

const ENGINEER: FederatedClaims = {
  principalId: 'user-1',
  principalType: 'user',
  orgId: 'acme',
  path: 'acme/platform',
  roles: [],
  attributes: { groups: ['llm-users'], email: 'user@acme.test' },
}

const EMBEDDER: FederatedClaims = {
  ...ENGINEER,
  attributes: { groups: ['llm-users', 'llm-embed'] },
}

const RULES: readonly FederatedEntitlementRule[] = [
  {
    claim: 'groups',
    values: ['llm-users'],
    virtualModels: ['v_chat'],
    operations: ['chat:complete', 'models:list'],
  },
  {
    claim: 'groups',
    values: ['llm-embed'],
    models: ['openai/text-embedding-3-small'],
    operations: ['embeddings:create'],
  },
]

describe('the claim-rule evaluator', () => {
  it('returns undefined when no rule matches — never a default grant', () => {
    expect(entitlementFromRules({ attributes: { groups: ['contractors'] } }, RULES)).toBeUndefined()
    // A claim the token does not carry is not a match either.
    expect(entitlementFromRules({ attributes: { email: 'user@acme.test' } }, RULES)).toBeUndefined()
    expect(entitlementFromRules({}, RULES)).toBeUndefined()
  })

  it('matches one rule and returns its three lists', () => {
    expect(entitlementFromRules(ENGINEER, RULES)).toEqual({
      models: [],
      virtualModels: ['v_chat'],
      groups: ['v_chat'],
      operations: ['chat:complete', 'models:list'],
    })
  })

  it('unions every matching rule, growing models and operations', () => {
    expect(entitlementFromRules(EMBEDDER, RULES)).toEqual({
      models: ['openai/text-embedding-3-small'],
      virtualModels: ['v_chat'],
      groups: ['v_chat'],
      operations: ['chat:complete', 'models:list', 'embeddings:create'],
    })
  })

  it('matches an array claim with several values when any one is named', () => {
    const rules: readonly FederatedEntitlementRule[] = [{
      claim: 'scp',
      values: ['batch-writer'],
      operations: ['chat:complete'],
    }]
    expect(entitlementFromRules({ attributes: { scp: ['reader', 'batch-writer'] } }, rules)).toEqual({
      models: [],
      virtualModels: [],
      groups: [],
      operations: ['chat:complete'],
    })
    // A string claim is the same fact as a one-element list.
    expect(entitlementFromRules({ attributes: { scp: 'batch-writer' } }, rules)?.operations)
      .toEqual(['chat:complete'])
  })

  it('matches claim values exactly, case-sensitively', () => {
    expect(entitlementFromRules({ attributes: { groups: ['LLM-Users'] } }, RULES)).toBeUndefined()
  })

  it('reads All as the whole model-supported operation set', () => {
    const rules: readonly FederatedEntitlementRule[] = [{
      claim: 'groups',
      values: ['llm-users'],
      virtualModels: ['v_chat'],
      operations: ['All'],
    }]
    expect(entitlementFromRules(ENGINEER, rules)).toEqual({
      models: [],
      virtualModels: ['v_chat'],
      groups: ['v_chat'],
      operations: ['All'],
    })
  })

  it('keeps an operation All does not imply beside it', () => {
    // `All` covers the model-supported set and discovery, never the
    // gateway-owned families; the union must not drop a named `files:read`.
    const rules: readonly FederatedEntitlementRule[] = [
      { claim: 'groups', values: ['llm-users'], virtualModels: ['v_chat'], operations: ['All'] },
      { claim: 'groups', values: ['llm-users'], operations: ['files:read'] },
    ]
    expect(entitlementFromRules(ENGINEER, rules)?.operations).toEqual(['All', 'files:read'])
  })

  it('reads a rule’s `groups` alias as virtual models', () => {
    // The alias is accepted for one release on both the rule and the result;
    // there is no second stored field.
    const rules: readonly FederatedEntitlementRule[] = [{
      claim: 'groups',
      values: ['llm-users'],
      groups: ['grp_legacy'],
      operations: ['chat:complete'],
    }]
    expect(entitlementFromRules(ENGINEER, rules)).toMatchObject({
      virtualModels: ['grp_legacy'],
      groups: ['grp_legacy'],
    })
  })
})

describe('the resolver applies the entitlement', () => {
  it('carries the union onto a federated chain', async () => {
    const resolution = await resolvePrincipal(
      { family: 'oidc', token: 'a-token' },
      {
        keys: new VirtualKeyStore({ hasher }),
        tree,
        oidc: verifierOf(EMBEDDER),
        entitlements: claims => entitlementFromRules(claims, RULES),
      },
    )
    expect(resolution?.family).toBe('oidc')
    expect(resolution?.chain.virtualModels).toEqual(['v_chat'])
    expect(resolution?.chain.models).toEqual(['openai/text-embedding-3-small'])
    expect(resolution?.chain.operations).toEqual(['chat:complete', 'models:list', 'embeddings:create'])
    // The projection onto the canonical principal copies the lists.
    expect(toPrincipal(resolution!.chain)).toMatchObject({
      virtualModels: ['v_chat'],
      operations: ['chat:complete', 'models:list', 'embeddings:create'],
    })
  })

  it('carries no entitlement when no rule matches', async () => {
    const resolution = await resolvePrincipal(
      { family: 'oidc', token: 'a-token' },
      {
        keys: new VirtualKeyStore({ hasher }),
        tree,
        oidc: verifierOf({ ...ENGINEER, attributes: { groups: ['contractors'] } }),
        entitlements: claims => entitlementFromRules(claims, RULES),
      },
    )
    expect(resolution).toBeDefined()
    expect(resolution!.chain.virtualModels).toBeUndefined()
    expect(resolution!.chain.models).toBeUndefined()
    expect(resolution!.chain.operations).toBeUndefined()
  })

  it('never consults the seam for a virtual key — its record wins', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'entitled', orgId: 'acme', models: ['p/chat'], operations: ['chat:complete'] })
    let consulted = 0
    const resolution = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      {
        keys: store,
        tree,
        entitlements: () => {
          consulted++
          return { models: ['other/model'], operations: ['All'] }
        },
      },
    )
    expect(consulted).toBe(0)
    expect(resolution?.chain.models).toEqual(['p/chat'])
    expect(resolution?.chain.operations).toEqual(['chat:complete'])
  })

  it('gives a workload principal its directory entry’s lists', async () => {
    const workload = spiffeWorkloadVerifier({
      trustDomain: 'acme',
      claimsFor: () => ({
        principalId: 'ci-deploy',
        orgId: 'acme',
        path: 'acme/platform',
        // The workload directory still speaks the `groups` alias, so the
        // resolver must fold it onto `virtualModels` (one release, §3.1).
        groups: ['v_chat'],
        operations: ['chat:complete'],
      }),
    })
    // The composition root's evaluator reads the lists a workload carries: a
    // workload has no claim set for a rule to match.
    const resolution = await resolvePrincipal(
      { family: 'workload', token: 'spiffe://acme/ns/ci/sa/deploy' },
      {
        keys: new VirtualKeyStore({ hasher }),
        tree,
        workload,
        entitlements: claims => (claims.credentialFamily === 'workload'
          ? { models: claims.models ?? [], virtualModels: claims.virtualModels ?? [], operations: claims.operations ?? [] }
          : undefined),
      },
    )
    expect(resolution?.family).toBe('workload')
    expect(resolution?.chain.virtualModels).toEqual(['v_chat'])
    expect(resolution?.chain.operations).toEqual(['chat:complete'])
    expect(resolution?.chain.models).toBeUndefined()
  })

  it('stamps the proving family on the claims the evaluator reads', async () => {
    const seen: string[] = []
    await resolvePrincipal(
      { family: 'service_account', token: 'a-token' },
      {
        keys: new VirtualKeyStore({ hasher }),
        tree,
        serviceAccount: verifierOf({ ...ENGINEER, principalType: 'service_account' }),
        entitlements: (claims) => {
          seen.push(claims.credentialFamily ?? 'none')
          return undefined
        },
      },
    )
    expect(seen).toEqual(['service_account'])
  })

  it('does not overwrite a chain’s list with an empty one', () => {
    const chain = buildChain({
      orgId: 'acme',
      keyId: 'oidc:user-1',
      principalId: 'user-1',
      principalType: 'user',
      roles: [],
      groups: ['v_chat'],
    })
    expect(chain.virtualModels).toEqual(['v_chat'])
  })
})
