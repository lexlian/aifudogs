// SPDX-License-Identifier: Apache-2.0
/**
 * The SSRF-safe egress policy.
 *
 * A provider endpoint comes from configuration, but a hostile or mistaken
 * configuration must not turn the gateway into an SSRF relay: a provider that
 * resolves to `169.254.169.254` (the cloud metadata service) is refused, and
 * so is any other private, loopback, link-local, or multicast address.
 *
 * The check happens at **DNS-resolution time**, not at configuration-parse
 * time, because the dangerous case is a hostname that resolves privately
 * after the configuration was written.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { GatewayError } from '@aifudogs/gateway-core'

/** The DNS resolver the policy uses; injected so tests need no network. */
export type AddressResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>

/** The options an egress policy is built with. */
export interface EgressPolicyOptions {
  /** Exact hostnames explicitly allowed, even when they resolve private. */
  readonly allowlist?: readonly string[]
  /** Allow private addresses outright. Defaults to `false`. */
  readonly allowPrivate?: boolean
  /** The resolver; defaults to the system resolver. */
  readonly resolve?: AddressResolver
}

/** The outcome of an egress check. */
export interface EgressDecision {
  /** The parsed URL. */
  readonly url: URL
  /** Every address the hostname resolved to. */
  readonly addresses: readonly string[]
  /** Whether the host matched the explicit allowlist. */
  readonly allowlisted: boolean
}

/** The private and special-use ranges the gateway refuses to dial. */
const PRIVATE_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]

/** Parse an IPv4 address into a 32-bit integer. */
function ipv4ToInt(address: string): number {
  const parts = address.split('.').map(Number)
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

/** Test whether an IPv4 address is inside a CIDR block. */
function ipv4InCidr(address: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (ipv4ToInt(address) & mask) === (ipv4ToInt(base) & mask)
}

/**
 * Test whether an address is private, loopback, link-local, or otherwise
 * special-use.
 * @param address - the address to test.
 * @returns whether the gateway refuses to dial it.
 */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 4) {
    return PRIVATE_IPV4.some(([base, bits]) => ipv4InCidr(address, base, bits))
  }
  if (version === 6) {
    const normalized = address.toLowerCase()
    // IPv4-mapped IPv6 (`::ffff:127.0.0.1`) inherits the IPv4 rule.
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateAddress(mapped[1]!)
    if (normalized === '::' || normalized === '::1') return true
    // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
    const first = normalized.split(':')[0] ?? ''
    if (first.startsWith('fc') || first.startsWith('fd') || first.startsWith('fe8') || first.startsWith('fe9') || first.startsWith('fea') || first.startsWith('feb') || first.startsWith('ff')) {
      return true
    }
    return false
  }
  return false
}

/** A hostname, as opposed to an address literal. */
function isHostname(host: string): boolean {
  return isIP(host) === 0
}

/** The egress policy. */
export class EgressPolicy {
  private readonly allowlist: readonly string[]
  private readonly allowPrivate: boolean
  private readonly resolve: AddressResolver

  constructor(options: EgressPolicyOptions = {}) {
    this.allowlist = options.allowlist ?? []
    this.allowPrivate = options.allowPrivate ?? false
    this.resolve = options.resolve ?? (hostname => lookup(hostname, { all: true }))
  }

  /**
   * Assert that a URL may be dialled.
   * @param rawUrl - the URL to check.
   * @returns the decision, including the resolved addresses.
   * @throws {GatewayError} when the URL is not allowed.
   */
  async assertAllowed(rawUrl: string): Promise<EgressDecision> {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      throw new GatewayError('invalid_request', `the egress URL "${rawUrl}" is not a valid URL`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new GatewayError('forbidden', `the egress URL "${rawUrl}" must use http or https`)
    }
    const host = url.hostname.toLowerCase()
    const allowlisted = this.allowlist.some(entry => entry.toLowerCase() === host)
    if (allowlisted || this.allowPrivate) {
      return { url, addresses: [], allowlisted }
    }
    if (!isHostname(host)) {
      if (isPrivateAddress(host)) {
        throw new GatewayError('forbidden', `the egress host "${host}" is a private or special-use address`, { host })
      }
      return { url, addresses: [host], allowlisted: false }
    }
    let addresses: Array<{ address: string; family: number }>
    try {
      addresses = await this.resolve(host)
    } catch {
      throw new GatewayError('upstream_error', `the egress host "${host}" does not resolve`, { host })
    }
    if (addresses.length === 0) {
      throw new GatewayError('upstream_error', `the egress host "${host}" resolved to no addresses`, { host })
    }
    for (const { address } of addresses) {
      if (isPrivateAddress(address)) {
        throw new GatewayError(
          'forbidden',
          `the egress host "${host}" resolves to the private address ${address}`,
          { host, address },
        )
      }
    }
    return { url, addresses: addresses.map(entry => entry.address), allowlisted: false }
  }
}
