// SPDX-License-Identifier: Apache-2.0
/**
 * The routing package's shared tables and seams.
 *
 * Model-address resolution and admin ordering live in the registry (model
 * groups v2 §4), so this file covers what routing still owns: the failure
 * classification table, retry mapping, and credential injection.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import {
  FAILURE_TABLE,
  classifyFailure,
  createEnvironmentCredentialResolver,
  createProviderCredentialResolver,
  createStaticCredentialResolver,
  injectCredential,
  nextRetryDelay,
  redactHeaders,
  shouldFailover,
} from '@aifudogs/gateway-routing'
import type { FailureAction } from '@aifudogs/gateway-routing'

describe('fallback classification', () => {
  const rows: Array<[string, GatewayError, FailureAction]> = [
    ['rate-limited', new GatewayError('rate_limited', 'slow down'), 'retry'],
    ['auth', new GatewayError('upstream_error', 'bad key', { class: 'auth', status: 401 }), 'give-up'],
    ['invalid', new GatewayError('invalid_request', 'bad body', { class: 'invalid', status: 400 }), 'give-up'],
    ['server', new GatewayError('upstream_error', 'boom', { class: 'server', status: 500 }), 'failover'],
    ['local-loading', new GatewayError('local_model_loading', 'warming'), 'retry'],
    ['transport', new GatewayError('upstream_error', 'unreachable', { class: 'transport' }), 'failover'],
    ['timeout', new GatewayError('upstream_error', 'timed out', { class: 'timeout' }), 'retry'],
    ['cancelled', new GatewayError('upstream_error', 'gone', { class: 'cancelled' }), 'give-up'],
  ]

  for (const [name, error, action] of rows) {
    it(`maps ${name} to ${action}`, () => {
      const decision = classifyFailure(error)
      expect(decision.failureClass).toBe(name)
      expect(decision.action).toBe(action)
      expect(decision.action).toBe(FAILURE_TABLE[name as keyof typeof FAILURE_TABLE])
    })
  }

  it('never retries a 400 and never fails over', () => {
    const decision = classifyFailure(new GatewayError('invalid_request', 'bad', { class: 'invalid', status: 400 }))
    expect(decision.action).toBe('give-up')
    expect(shouldFailover(decision)).toBe(false)
    expect(decision.policy).toBeUndefined()
    expect(nextRetryDelay(decision, 1)).toBeUndefined()
  })

  it('honours Retry-After on a 429', () => {
    const decision = classifyFailure(new GatewayError('rate_limited', 'slow', {
      class: 'rate-limited',
      status: 429,
      retryAfterMs: 2_000,
    }))
    expect(decision.action).toBe('retry')
    expect(decision.retryAfterMs).toBe(2_000)
    expect(nextRetryDelay(decision, 1, () => 0.5)).toBe(2_000)
  })

  it('uses the provider-429 backoff when no Retry-After is sent', () => {
    const decision = classifyFailure(new GatewayError('rate_limited', 'slow', { class: 'rate-limited', status: 429 }))
    expect(nextRetryDelay(decision, 1, () => 0.5)).toBe(500)
    expect(nextRetryDelay(decision, 2, () => 0.5)).toBe(1_000)
  })

  it('gives a local warm-up its own retry policy, not the 429 path', () => {
    const local = classifyFailure(new GatewayError('local_model_loading', 'warming'))
    const hosted = classifyFailure(new GatewayError('rate_limited', 'slow'))
    expect(local.policy?.mode).toBe('normal')
    if (local.policy?.mode !== 'normal' || hosted.policy?.mode !== 'normal') throw new Error('expected normal policies')
    expect(local.policy.retryableCodes).toEqual(['LOCAL_MODEL_LOADING'])
    expect(hosted.policy.retryableCodes).toEqual(['RATE_LIMIT'])
    expect(local.policy.initialDelayMs).toBe(1_000)
    expect(hosted.policy.initialDelayMs).toBe(500)
  })
})

describe('credential injection', () => {
  it('resolves a reference from the environment and headers only', async () => {
    const resolver = createEnvironmentCredentialResolver({ OPENAI_API_KEY: 'sk-secret' })
    const injected = await injectCredential({ credentialRef: 'OPENAI_API_KEY' }, resolver)
    expect(injected.headers).toEqual({ authorization: 'Bearer sk-secret' })
    expect(injected.credentialRef).toBe('OPENAI_API_KEY')
  })

  it('adapts the harness credential seam', async () => {
    const resolver = createProviderCredentialResolver({
      async resolve(ref) {
        return ref === 'OPENAI_API_KEY' ? { value: 'sk-from-harness', source: 'env' } : undefined
      },
    })
    expect((await injectCredential({ credentialRef: 'OPENAI_API_KEY' }, resolver)).headers)
      .toEqual({ authorization: 'Bearer sk-from-harness' })
  })

  it('reports an unresolved reference without leaking a value', async () => {
    await expect(injectCredential({ credentialRef: 'MISSING' }, createStaticCredentialResolver({})))
      .rejects.toMatchObject({ code: 'upstream_error', details: { credentialRef: 'MISSING' } })
  })

  it('redacts secret headers for logging', () => {
    expect(redactHeaders({
      authorization: 'Bearer sk-secret',
      'x-api-key': 'sk-other',
      'content-type': 'application/json',
    })).toEqual({
      authorization: '[redacted]',
      'x-api-key': '[redacted]',
      'content-type': 'application/json',
    })
  })
})
