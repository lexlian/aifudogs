// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import { createAnthropicCountClient } from '../src/index.ts'

const response = (body: unknown, init: { ok?: boolean; status?: number; statusText?: string } = {}): Response =>
  ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    json: async () => body,
  }) as unknown as Response

describe('createAnthropicCountClient', () => {
  it('makes no network call at construction time', () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
    createAnthropicCountClient({ apiKey: 'sk-ant-test', model: 'claude-test', fetch: fetchMock })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('POSTs the right method, URL, headers and body and returns Number(input_tokens)', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => response({ input_tokens: 42 }))
    const client = createAnthropicCountClient({
      baseUrl: 'https://count.example',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-6',
      fetch: fetchMock,
    })
    expect(client.source).toBe('provider')
    await expect(client.count('hello world')).resolves.toBe(42)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://count.example/v1/messages/count_tokens')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toMatchObject({
      'x-api-key': 'sk-ant-test',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    })
    expect(JSON.parse(init?.body as string)).toEqual({
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: 'hello world' }],
    })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('uses the default base URL and AbortSignal.timeout with the default 2000ms', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => response({ input_tokens: 1 }))
    try {
      await createAnthropicCountClient({ apiKey: 'k', model: 'm', fetch: fetchMock }).count('x')
      expect(fetchMock.mock.calls[0]![0]).toBe('https://api.anthropic.com/v1/messages/count_tokens')
      expect(timeoutSpy).toHaveBeenCalledWith(2000)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('uses a custom timeoutMs verbatim', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => response({ input_tokens: 7 }))
    try {
      await createAnthropicCountClient({ apiKey: 'k', model: 'm', timeoutMs: 750, fetch: fetchMock }).count('x')
      expect(timeoutSpy).toHaveBeenCalledWith(750)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('throws on a non-2xx response', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () =>
      response({ error: 'unauthorized' }, { ok: false, status: 401, statusText: 'Unauthorized' }),
    )
    const client = createAnthropicCountClient({ apiKey: 'bad', model: 'm', fetch: fetchMock })
    await expect(client.count('x')).rejects.toThrow(/401/)
  })

  it('throws on a malformed body (non-object, missing or non-numeric input_tokens)', async () => {
    const malformed: unknown[] = [null, [], {}, { input_tokens: 'abc' }, { input_tokens: null }]
    for (const body of malformed) {
      const fetchMock = vi.fn<typeof globalThis.fetch>(async () => response(body))
      const client = createAnthropicCountClient({ apiKey: 'k', model: 'm', fetch: fetchMock })
      await expect(client.count('x'), JSON.stringify(body)).rejects.toThrow(/malformed body/)
    }
  })

  it('throws on an unparseable body', async () => {
    const badJson = {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => {
        throw new SyntaxError('Unexpected token')
      },
    } as unknown as Response
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => badJson)
    const client = createAnthropicCountClient({ apiKey: 'k', model: 'm', fetch: fetchMock })
    await expect(client.count('x')).rejects.toThrow(SyntaxError)
  })

  it('propagates transport failures (including timeout aborts) instead of swallowing them', async () => {
    const timeoutError = Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    })
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => {
      throw timeoutError
    })
    const client = createAnthropicCountClient({ apiKey: 'k', model: 'm', fetch: fetchMock })
    await expect(client.count('x')).rejects.toBe(timeoutError)
  })
})
