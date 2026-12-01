import { describe, expect, it } from 'vitest'
import { EgressPolicy, isPrivateAddress } from '@aifudogs/gateway-http'
import { GatewayError } from '@aifudogs/gateway-core'

describe('the SSRF egress policy', () => {
  it('identifies private, loopback, link-local, and special-use addresses', () => {
    for (const address of [
      '10.0.0.1', '172.16.0.1', '192.168.1.1', '127.0.0.1', '169.254.169.254',
      '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fc00::1', 'fe80::1', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true)
    }
  })

  it('allows public addresses', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '203.0.113.10', '2606:4700::1111']) {
      expect(isPrivateAddress(address), address).toBe(false)
    }
  })

  it('refuses a provider that resolves to the metadata service', async () => {
    const policy = new EgressPolicy({
      resolve: async () => [{ address: '169.254.169.254', family: 4 }],
    })
    await expect(policy.assertAllowed('https://metadata.example/v1')).rejects.toThrow(GatewayError)
  })

  it('refuses a hostname that resolves to a private address after configuration', async () => {
    const policy = new EgressPolicy({
      resolve: async () => [{ address: '10.0.0.7', family: 4 }],
    })
    await expect(policy.assertAllowed('https://internal.example/v1')).rejects.toThrow(/private address/)
  })

  it('refuses a private address literal', async () => {
    const policy = new EgressPolicy()
    await expect(policy.assertAllowed('http://127.0.0.1:8080/v1')).rejects.toThrow(/private or special-use/)
  })

  it('allows a public hostname that resolves to a public address', async () => {
    const policy = new EgressPolicy({
      resolve: async () => [{ address: '203.0.113.10', family: 4 }],
    })
    const decision = await policy.assertAllowed('https://api.example/v1')
    expect(decision.addresses).toEqual(['203.0.113.10'])
    expect(decision.allowlisted).toBe(false)
  })

  it('honours an explicit allowlist', async () => {
    const policy = new EgressPolicy({
      allowlist: ['internal.example'],
      resolve: async () => [{ address: '10.0.0.7', family: 4 }],
    })
    const decision = await policy.assertAllowed('https://internal.example/v1')
    expect(decision.allowlisted).toBe(true)
  })

  it('refuses a non-HTTP protocol', async () => {
    const policy = new EgressPolicy()
    await expect(policy.assertAllowed('file:///etc/passwd')).rejects.toThrow(/http or https/)
  })

  it('refuses a hostname that does not resolve', async () => {
    const policy = new EgressPolicy({ resolve: async () => { throw new Error('ENOTFOUND') } })
    await expect(policy.assertAllowed('https://missing.example/v1')).rejects.toThrow(/does not resolve/)
  })
})
