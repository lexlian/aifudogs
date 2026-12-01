// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { FEDERATED_RULE_FIELDS } from '@aifudogs/gateway-identity'
import type { FederatedEntitlementRule } from '@aifudogs/gateway-identity'
import { federatedOidcConfig } from '../src/config.ts'
import type { CliConfig, FederatedEntitlementRuleConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * The CLI's strict unknown-key refusal reads the tuple owned by the identity
 * package. These cases pin the observable contract: every declared field is
 * accepted, and a genuinely unknown field is refused with the same diagnostic
 * text as before the tuple was shared.
 */

beforeAll(async () => {
  await initI18n('en')
})

/** An OIDC section that is otherwise complete. */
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

describe('the shared federated rule field tuple', () => {
  it('the CLI rule type is the identity rule type', () => {
    type Assert<T extends true> = T
    type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
    const same: Assert<Same<FederatedEntitlementRuleConfig, FederatedEntitlementRule>> = true
    expect(same).toBe(true)
  })

  it('accepts a rule carrying every declared field', () => {
    const section = federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['LLM-Users'],
      models: ['OpenAI/Text-Embedding-3-Small'],
      virtualModels: ['V_Chat'],
      operations: ['Chat:Complete', 'models:list'],
    }]), 'c')
    expect(section?.entitlements).toEqual([{
      claim: 'groups',
      values: ['LLM-Users'],
      models: ['openai/text-embedding-3-small'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete', 'models:list'],
    }])
  })

  it('accepts the deprecated groups field the tuple also declares', () => {
    // `groups` cannot ride beside `virtualModels`; on its own it stays valid.
    expect(FEDERATED_RULE_FIELDS).toContain('groups')
    const section = federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      groups: ['grp_chat'],
      operations: ['chat:complete'],
    }]), 'c')
    expect(section?.entitlements[0]?.virtualModels).toEqual(['grp_chat'])
  })

  it('refuses a genuinely unknown field with the unchanged message', () => {
    const error = startupError(() => federatedOidcConfig(oidcConfig([{
      claim: 'groups',
      values: ['llm-users'],
      group: ['grp_chat'],
    }]), 'c'))
    expect(error.diagnostic.expected).toBe(
      'federated.oidc.entitlements[0] to name only claim, values, models, virtualModels and operations',
    )
    expect(error.diagnostic.received).toBe(
      'federated.oidc.entitlements[0] names the unknown field "group"',
    )
  })
})
