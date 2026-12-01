import { describe, expect, it } from 'vitest'
import { ipInCidr, resolveClientAddress } from '@aifudogs/gateway-http'

describe('the trusted-proxy list', () => {
  it('matches IPv4 and IPv6 CIDRs', () => {
    expect(ipInCidr('10.1.2.3', '10.0.0.0/8')).toBe(true)
    expect(ipInCidr('11.1.2.3', '10.0.0.0/8')).toBe(false)
    expect(ipInCidr('192.168.4.5', '192.168.0.0/16')).toBe(true)
    expect(ipInCidr('::1', '::1/128')).toBe(true)
    expect(ipInCidr('::2', '::1/128')).toBe(false)
  })

  it('trusts the socket peer when no proxy is configured', () => {
    const client = resolveClientAddress('203.0.113.7', '1.2.3.4', [])
    expect(client.address).toBe('203.0.113.7')
    expect(client.trusted).toBe(false)
  })

  it('ignores a spoofed X-Forwarded-For from an untrusted peer', () => {
    const client = resolveClientAddress('203.0.113.7', '10.9.9.9', ['10.0.0.0/8'])
    expect(client.address).toBe('203.0.113.7')
    expect(client.trusted).toBe(false)
  })

  it('honours X-Forwarded-For from a trusted proxy', () => {
    const client = resolveClientAddress('10.0.0.5', '1.2.3.4', ['10.0.0.0/8'])
    expect(client.address).toBe('1.2.3.4')
    expect(client.trusted).toBe(true)
  })

  it('walks the chain right-to-left and stops at the first untrusted hop', () => {
    // client -> trusted proxy A -> trusted proxy B -> peer (our socket)
    const client = resolveClientAddress('10.0.0.5', '1.2.3.4, 10.0.0.9, 10.0.0.8', ['10.0.0.0/8'])
    expect(client.address).toBe('1.2.3.4')
    expect(client.trusted).toBe(true)
    expect(client.forwardedFor).toEqual(['1.2.3.4', '10.0.0.9', '10.0.0.8'])
  })

  it('uses the leftmost entry when every hop is trusted', () => {
    const client = resolveClientAddress('10.0.0.5', '10.0.0.9, 10.0.0.8', ['10.0.0.0/8'])
    expect(client.address).toBe('10.0.0.9')
  })

  it('handles a missing peer address', () => {
    const client = resolveClientAddress(undefined, '1.2.3.4', ['10.0.0.0/8'])
    expect(client.address).toBeUndefined()
    expect(client.trusted).toBe(false)
  })
})
