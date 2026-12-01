// SPDX-License-Identifier: Apache-2.0
/**
 * The trusted-proxy list.
 *
 * `X-Forwarded-For` is client-controlled unless the peer that sent it is a
 * proxy the operator trusts. The gateway honours the header only when the
 * socket peer is inside a configured CIDR, walks it right-to-left, and stops
 * at the first untrusted hop — the address that actually connected to the
 * trusted chain, not an address the client wrote.
 */

import { isIP } from 'node:net'

/** Parse an IPv4 address into a 32-bit integer. */
function ipv4ToInt(address: string): number {
  const parts = address.split('.').map(Number)
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

/**
 * Test whether an address is inside a CIDR block.
 *
 * IPv4 and IPv6 literals are both accepted; an IPv6 CIDR is compared by
 * text prefix after normalization, which is sufficient for the /32–/128
 * ranges trusted-proxy lists use in practice.
 * @param address - the address to test.
 * @param cidr - the CIDR block, for example `10.0.0.0/8` or `::1/128`.
 * @returns whether the address is inside the block.
 */
export function ipInCidr(address: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/')
  if (!base) return false
  const bits = bitsRaw === undefined ? (isIP(base) === 4 ? 32 : 128) : Number(bitsRaw)
  if (!Number.isInteger(bits)) return false
  if (isIP(address) === 4 && isIP(base) === 4) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (ipv4ToInt(address) & mask) === (ipv4ToInt(base) & mask)
  }
  if (isIP(address) === 6 && isIP(base) === 6) {
    return normalizeIpv6(address).startsWith(normalizeIpv6(base).slice(0, Math.max(0, normalizeIpv6(base).length * bits / 128)))
  }
  return false
}

/** Normalize an IPv6 literal to its full 8-group form, for prefix comparison. */
function normalizeIpv6(address: string): string {
  const [head, tail = ''] = address.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const missing = 8 - left.length - right.length
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  return groups.map(group => group.padStart(4, '0')).join(':')
}

/** The result of resolving the client address. */
export interface ClientAddress {
  /** The address the gateway attributes the request to. */
  readonly address?: string
  /** Whether the socket peer was a trusted proxy. */
  readonly trusted: boolean
  /** The raw `X-Forwarded-For` chain, when one was present. */
  readonly forwardedFor: readonly string[]
}

/**
 * Resolve the client address of one request.
 *
 * The socket peer is authoritative unless it is a trusted proxy. A trusted
 * proxy's `X-Forwarded-For` is honoured right-to-left: the first address that
 * is not itself a trusted proxy is the client.
 * @param peerAddress - the socket peer address.
 * @param forwardedFor - the `X-Forwarded-For` header value, if any.
 * @param trustedProxies - the CIDRs trusted to set the header.
 * @returns the resolved client address.
 */
export function resolveClientAddress(
  peerAddress: string | undefined,
  forwardedFor: string | undefined,
  trustedProxies: readonly string[] = [],
): ClientAddress {
  const chain = (forwardedFor ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
  if (peerAddress === undefined) return { trusted: false, forwardedFor: chain }
  const peerTrusted = trustedProxies.some(cidr => ipInCidr(peerAddress, cidr))
  if (!peerTrusted || chain.length === 0) {
    return { address: peerAddress, trusted: peerTrusted, forwardedFor: chain }
  }
  for (let index = chain.length - 1; index >= 0; index--) {
    const candidate = chain[index]!
    const candidateTrusted = trustedProxies.some(cidr => ipInCidr(candidate, cidr))
    if (!candidateTrusted) {
      return { address: candidate, trusted: true, forwardedFor: chain }
    }
  }
  // Every hop is a trusted proxy; the leftmost entry is the origin.
  const origin = chain[0]
  return origin === undefined
    ? { trusted: true, forwardedFor: chain }
    : { address: origin, trusted: true, forwardedFor: chain }
}
