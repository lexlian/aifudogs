// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  federatedOidcConfig,
  federatedServiceAccountConfig,
  workloadIdentityConfig,
} from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'
import { entitlementEvaluatorOf } from '../src/identity-stack.ts'
import type { FederatedClaims } from '@aifudogs/gateway-identity'

/**
 * Claim-mapped federated entitlement — the config half.
 *
 * A rule is a grant, so a malformed one is a startup failure in the family, the
 * index and the field that carries it: a rule that names a bare model id or an
 * operation outside the vocabulary would otherwise grant nothing at request
 * time and look correct in the file. The evaluator cases prove the
 * dispatch the composition root builds: rules never cross families, and a
 * workload's directory lists are read rather than mapped.
 */

beforeAll(async () => {
  await initI18n('en')
})

/** Run a call that must fail at startup. */
function startupError(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
}

/** An OIDC section that is otherwise complete and has an identity source. */
function oidcConfig(entitlements: unknown): CliConfig {
  return {
    identityFile: 'identity.json',
    federated: {
      oidc: {
        issuer: 'https://idp.test',
        audience: 'https://gateway.test',
        jwksUri: 'https://idp.test/jwks.json',
        entitlements: entitlements as never,
      },
    },
  }
}

/** A service-account section that is otherwise complete and has an identity source. */
function serviceAccountConfig(entitlements: unknown): CliConfig {
  return {
    identityFile: 'identity.json',
    federated: {
      serviceAccount: {
        issuer: 'https://idp.test',
        audience: 'https://gateway.test',
        jwksUri: 'https://idp.test/jwks.json',
        entitlements: entitlements as never,
      },
    },
  }
}

const ENGINEER: FederatedClaims = {
  principalId: 'user-1',
  principalType: 'user',
  orgId: 'acme',
  attributes: { groups: ['llm-users'], scope: ['batch-writer'] },
}

describe('parsing federated entitlement rules', () => {

  it('parses the same rule shape for a service account', () => {
    const section = federatedServiceAccountConfig(serviceAccountConfig([{
      claim: 'scope',
      values: ['batch-writer'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete'],
    }]), 'c')
    expect(section?.entitlements).toEqual([{
      claim: 'scope',
      values: ['batch-writer'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete'],
    }])
  })

  it('reads `groups` as the deprecated alias of `virtualModels`', () => {
    // A legacy `grp_` id is still a valid id: v3 removed the prefix rule, not
    // the ids. The rule is stored under the v3 name either way.
    const section = federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      groups: ['grp_chat'],
      operations: ['chat:complete'],
    }]), 'c')
    expect(section?.entitlements[0]?.virtualModels).toEqual(['grp_chat'])
    expect(section?.entitlements[0]).not.toHaveProperty('groups')
  })

  it('refuses a rule that names both spellings of the grant', () => {
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      virtualModels: ['v_chat'],
      groups: ['v_other'],
      operations: ['chat:complete'],
    }]), 'c'))
    expect(error.diagnostic.received).toContain('federated.oidc.entitlements[0]')
    expect(error.diagnostic.expected).toContain('not both')
  })

  it('refuses an unknown field, naming the family, the index and the field', () => {
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      group: ['grp_chat'],
    }]), 'c'))
    expect(error.diagnostic.received).toContain('federated.oidc.entitlements[0]')
    expect(error.diagnostic.received).toContain('group')
    expect(error.diagnostic.expected).toContain('federated.oidc.entitlements[0]')
  })

  it('refuses a bare model id, naming the rule and the field', () => {
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      models: ['gpt-4o'],
    }]), 'c'))
    expect(error.diagnostic.expected).toContain('federated.oidc.entitlements[0].models')
    expect(error.diagnostic.received).toContain('federated.oidc.entitlements[0].models')
    expect(error.diagnostic.received).toContain('gpt-4o')
  })

  it('refuses a malformed virtual-model id', () => {
    // One addressable segment: a slash is not part of an id.
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      virtualModels: ['v_chat/model'],
    }]), 'c'))
    expect(error.diagnostic.expected).toContain('federated.oidc.entitlements[0].virtualModels')
  })

  it('refuses an operation outside the vocabulary', () => {
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      operations: ['completion'],
    }]), 'c'))
    expect(error.diagnostic.received).toContain('federated.oidc.entitlements[0].operations')
    expect(error.diagnostic.received).toContain('not in the vocabulary')
  })

  it('refuses All beside an operation it already implies', () => {
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      operations: ['All', 'chat:complete'],
    }]), 'c'))
    expect(error.diagnostic.received).toContain('federated.oidc.entitlements[0].operations')
    expect(error.diagnostic.received).toContain('already covers')
  })

  it('accepts All beside a gateway-owned operation it does not imply', () => {
    const rule = federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      virtualModels: ['v_chat'],
      operations: ['All', 'files:read'],
    }]), 'c')!.entitlements[0]!
    expect(rule.operations).toEqual(['All', 'files:read'])
  })

  it('refuses All beside discovery, because All now implies it', () => {
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      virtualModels: ['v_chat'],
      operations: ['All', 'models:list'],
    }]), 'c'))
    expect(error.diagnostic.received).toContain('already covers')
  })

  it('refuses a rule with no claim, no values, or no grant', () => {
    expect(startupError(() => federatedOidcConfig(oidcConfig([{
      values: ['llm-users'], virtualModels: ['v_chat'],
    }]), 'c')).diagnostic.expected).toContain('federated.oidc.entitlements[0].claim')
    expect(startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups', values: [], virtualModels: ['v_chat'],
    }]), 'c')).diagnostic.expected).toContain('federated.oidc.entitlements[0].values')
    expect(startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups', values: ['llm-users'],
    }]), 'c')).diagnostic.received).toContain('grants nothing')
  })

  it('refuses a section whose entitlements is not a list', () => {
    expect(startupError(() => federatedOidcConfig(oidcConfig({ claim: 'groups' }), 'c'))
      .diagnostic.received).toContain('federated.oidc.entitlements is not a non-empty list')
    expect(startupError(() => federatedServiceAccountConfig(serviceAccountConfig([]), 'c'))
      .diagnostic.received).toContain('federated.serviceAccount.entitlements')
  })
})

describe('parsing the workload directory entitlement', () => {
  const complete = {
    mtls: true,
    trustDomain: 'acme',
    directory: [{
      spiffeId: 'spiffe://acme/ns/ci/sa/deploy',
      principalId: 'ci-deploy',
      orgId: 'acme',
      path: 'acme/platform',
      virtualModels: ['V_Chat'],
      operations: ['Chat:Complete'],
    }],
  }

  it('canonicalises the lists an entry names directly', () => {
    const section = workloadIdentityConfig({ identity: { workload: complete }, trustedProxies: ['10.0.0.1'] }, 'c')
    expect(section?.directory?.[0]?.virtualModels).toEqual(['v_chat'])
    // The normalized entry names the v3 field only; the verifier reads the
    // deprecated `groups` claim as a fallback, not as a second stored field.
    expect(section?.directory?.[0]).not.toHaveProperty('groups')
    expect(section?.directory?.[0]?.operations).toEqual(['chat:complete'])
  })

  it('refuses a malformed list on an entry, naming the entry and the field', () => {
    const error = startupError(() => workloadIdentityConfig({
      identity: { workload: { ...complete, directory: [{ ...complete.directory[0]!, models: ['gpt-4o'] }] } },
      trustedProxies: ['10.0.0.1'],
    }, 'c'))
    expect(error.diagnostic.expected).toContain('identity.workload.directory[0].models')
  })

  it('validates the lists even while mTLS is off', () => {
    expect(startupError(() => workloadIdentityConfig({
      identity: { workload: { ...complete, mtls: false, directory: [{ ...complete.directory[0]!, virtualModels: ['v_chat/model'] }] } },
    }, 'c')).diagnostic.expected).toContain('identity.workload.directory[0].virtualModels')
  })
})

describe('the composed evaluator', () => {
  const oidcRules = [{ claim: 'groups', values: ['llm-users'], virtualModels: ['v_chat'], operations: ['chat:complete'] }]
  const serviceAccountRules = [{ claim: 'scope', values: ['batch-writer'], virtualModels: ['v_embed'], operations: ['embeddings:create'] }]

  it('evaluates each family against its own rules only', () => {
    const evaluate = entitlementEvaluatorOf(oidcRules, serviceAccountRules)
    expect(evaluate({ ...ENGINEER, credentialFamily: 'oidc' })).toMatchObject({
      models: [],
      virtualModels: ['v_chat'],
      operations: ['chat:complete'],
    })
    expect(evaluate({
      ...ENGINEER,
      credentialFamily: 'service_account',
      attributes: { scope: 'batch-writer' },
    })).toMatchObject({ models: [], virtualModels: ['v_embed'], operations: ['embeddings:create'] })
    // An OIDC token carrying a service account's claim value does not receive
    // the service account's grant.
    expect(evaluate({ ...ENGINEER, credentialFamily: 'oidc', attributes: { scope: 'batch-writer' } }))
      .toBeUndefined()
  })

  it('reads a workload entry’s lists rather than mapping a claim', () => {
    const evaluate = entitlementEvaluatorOf(oidcRules, serviceAccountRules)
    expect(evaluate({
      principalId: 'ci-deploy',
      principalType: 'service_account',
      orgId: 'acme',
      path: 'acme/platform',
      credentialFamily: 'workload',
      groups: ['v_chat'],
      operations: ['chat:complete'],
    })).toMatchObject({ models: [], virtualModels: ['v_chat'], operations: ['chat:complete'] })
    // No lists is no grant, not an empty one.
    expect(evaluate({
      principalId: 'ci-deploy',
      principalType: 'service_account',
      orgId: 'acme',
      path: 'acme/platform',
      credentialFamily: 'workload',
    })).toBeUndefined()
  })

  it('grants nothing when a family has no rules', () => {
    const evaluate = entitlementEvaluatorOf(undefined, undefined)
    expect(evaluate({ ...ENGINEER, credentialFamily: 'oidc' })).toBeUndefined()
  })
})
