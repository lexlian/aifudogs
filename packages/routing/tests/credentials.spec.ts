// SPDX-License-Identifier: Apache-2.0
/**
 * The single credential-injection mechanism.
 *
 * One module builds the credential header, one redacts it, and one asserts it
 * never reached a body. These tests are the proof of the properties the
 * component doc relies on: a local route sends no authorization at all, a
 * custom header/prefix is honoured, an unresolved reference is structured
 * without a value, and redaction is case-insensitive.
 */

import { describe, expect, it } from 'vitest'
import {
  bodyCarriesNoSecret,
  createEnvironmentCredentialResolver,
  createProviderCredentialResolver,
  createStaticCredentialResolver,
  credentialFromProvider,
  GatewayError,
  injectCredential,
  redactHeaders,
} from '@aifudogs/gateway-core'

describe('injectCredential', () => {
  it('applies a bearer token in the default authorization header', async () => {
    const injected = await injectCredential(
      { credentialRef: 'OPENAI_API_KEY' },
      createStaticCredentialResolver({ OPENAI_API_KEY: 'sk-secret' }),
    )
    expect(injected.headers).toEqual({ authorization: 'Bearer sk-secret' })
    expect(injected.credentialRef).toBe('OPENAI_API_KEY')
  })

  it('honours a custom header and prefix (an Azure-style route)', async () => {
    const injected = await injectCredential(
      { credentialRef: 'AZURE_API_KEY', header: 'api-key', prefix: '' },
      createStaticCredentialResolver({ AZURE_API_KEY: 'azure-secret' }),
    )
    expect(injected.headers).toEqual({ 'api-key': 'azure-secret' })
  })

  it('keeps the base headers and applies the credential over them', async () => {
    const injected = await injectCredential(
      { credentialRef: 'OPENAI_API_KEY' },
      createStaticCredentialResolver({ OPENAI_API_KEY: 'sk-secret' }),
      { 'content-type': 'application/json', accept: 'text/event-stream' },
    )
    expect(injected.headers).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: 'Bearer sk-secret',
    })
  })

  it('replaces a stale header that differs only in case', async () => {
    const injected = await injectCredential(
      { credentialRef: 'OPENAI_API_KEY' },
      createStaticCredentialResolver({ OPENAI_API_KEY: 'sk-fresh' }),
      { Authorization: 'Bearer sk-stale' },
    )
    expect(injected.headers).toEqual({ authorization: 'Bearer sk-fresh' })
  })

  it('sends no authorization header for a local route', async () => {
    const injected = await injectCredential({}, createStaticCredentialResolver({}), {
      'content-type': 'application/json',
      Authorization: 'Bearer stale',
    })
    expect(injected.headers).toEqual({ 'content-type': 'application/json' })
    expect(injected.credentialRef).toBeUndefined()
  })

  it('removes a configured custom credential header when the reference is absent', async () => {
    const injected = await injectCredential(
      { header: 'api-key' },
      createStaticCredentialResolver({}),
      { 'content-type': 'application/json', 'API-Key': 'stale' },
    )
    expect(injected.headers).toEqual({ 'content-type': 'application/json' })
  })

  it('treats an empty reference as a local route', async () => {
    const injected = await injectCredential(
      { credentialRef: '' },
      createStaticCredentialResolver({ '': 'should-not-be-used' }),
    )
    expect(injected.headers).toEqual({})
    expect(injected.credentialRef).toBeUndefined()
  })

  it('reports an unresolved reference as a structured error without a value', async () => {
    const attempt = injectCredential({ credentialRef: 'MISSING' }, createStaticCredentialResolver({}))
    await expect(attempt).rejects.toBeInstanceOf(GatewayError)
    await expect(attempt).rejects.toMatchObject({
      code: 'upstream_error',
      status: 502,
      details: { credentialRef: 'MISSING' },
    })
    await expect(attempt).rejects.not.toThrowError(/secret/)
  })

  it('treats a resolver that yields an empty string as unconfigured', async () => {
    await expect(injectCredential({ credentialRef: 'EMPTY' }, createStaticCredentialResolver({ EMPTY: '' })))
      .rejects.toMatchObject({ code: 'upstream_error', details: { credentialRef: 'EMPTY' } })
  })

  it('resolves from the environment and from the harness credential seam', async () => {
    const env = createEnvironmentCredentialResolver({ OPENAI_API_KEY: 'sk-env' })
    expect((await injectCredential({ credentialRef: 'OPENAI_API_KEY' }, env)).headers)
      .toEqual({ authorization: 'Bearer sk-env' })

    const harness = createProviderCredentialResolver({
      async resolve(ref) {
        return ref === 'OPENAI_API_KEY' ? { value: 'sk-harness', source: 'env' } : undefined
      },
    })
    expect((await injectCredential({ credentialRef: 'OPENAI_API_KEY' }, harness)).headers)
      .toEqual({ authorization: 'Bearer sk-harness' })
  })
})

describe('credentialFromProvider', () => {
  it('maps a credentialRef descriptor to a target', () => {
    expect(credentialFromProvider({ credentialRef: 'OPENAI_API_KEY' }))
      .toEqual({ credentialRef: 'OPENAI_API_KEY' })
  })

  it('honours the header and prefix overrides', () => {
    expect(credentialFromProvider({ credentialRef: 'AZURE_API_KEY', header: 'api-key', prefix: '' }))
      .toEqual({ credentialRef: 'AZURE_API_KEY', header: 'api-key', prefix: '' })
  })

  it('maps a provider with no reference to a credential-free target', () => {
    expect(credentialFromProvider({})).toEqual({})
    expect(credentialFromProvider({ credentialRef: '' })).toEqual({})
  })

  it('round-trips through injection', async () => {
    const target = credentialFromProvider({ credentialRef: 'OPENAI_API_KEY', header: 'x-api-key', prefix: 'Key ' })
    const injected = await injectCredential(target, createStaticCredentialResolver({ OPENAI_API_KEY: 'sk-1' }))
    expect(injected.headers).toEqual({ 'x-api-key': 'Key sk-1' })
  })
})

describe('redactHeaders', () => {
  it('redacts every secret-bearing header case-insensitively', () => {
    expect(redactHeaders({
      Authorization: 'Bearer sk-a',
      'x-api-key': 'sk-b',
      'API-Key': 'sk-c',
      'Proxy-Authorization': 'Basic sk-d',
      Cookie: 'session=sk-e',
      'Set-Cookie': 'session=sk-f',
      'openai-api-key': 'sk-g',
    })).toEqual({
      Authorization: '[redacted]',
      'x-api-key': '[redacted]',
      'API-Key': '[redacted]',
      'Proxy-Authorization': '[redacted]',
      Cookie: '[redacted]',
      'Set-Cookie': '[redacted]',
      'openai-api-key': '[redacted]',
    })
  })

  it('leaves non-secret headers intact and does not mutate the input', () => {
    const headers = { 'content-type': 'application/json', accept: 'text/event-stream' }
    expect(redactHeaders(headers)).toEqual(headers)
    expect(headers).toEqual({ 'content-type': 'application/json', accept: 'text/event-stream' })
  })
})

describe('bodyCarriesNoSecret', () => {
  it('catches a secret accidentally placed in a JSON body', () => {
    const body = JSON.stringify({ model: 'm', metadata: { key: 'sk-leaked' } })
    expect(bodyCarriesNoSecret(body, { authorization: 'Bearer sk-leaked' })).toBe(false)
    expect(bodyCarriesNoSecret(body, { authorization: 'Bearer sk-other' })).toBe(true)
  })

  it('checks a custom header and a cookie value', () => {
    const body = JSON.stringify({ echo: 'azure-secret' })
    expect(bodyCarriesNoSecret(body, { 'api-key': 'azure-secret' })).toBe(false)
    expect(bodyCarriesNoSecret(JSON.stringify({ echo: 'session=sk-cookie' }), { Cookie: 'session=sk-cookie' }))
      .toBe(false)
  })

  it('ignores header names that are not secret-bearing', () => {
    const body = JSON.stringify({ echo: 'application/json' })
    expect(bodyCarriesNoSecret(body, { 'content-type': 'application/json' })).toBe(true)
  })

  it('accepts a body that contains no header value', () => {
    const injected = { authorization: 'Bearer sk-secret' }
    expect(bodyCarriesNoSecret(JSON.stringify({ model: 'm', stream: true }), injected)).toBe(true)
  })
})
