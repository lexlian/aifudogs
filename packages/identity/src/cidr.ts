// SPDX-License-Identifier: Apache-2.0
/**
 * CIDR matching for the address condition (D-credential-staging).
 *
 * The allowlist is a condition on a verified credential, so it is matched as
 * a network, not as a string: `10.0.0.0/8` must cover `10.1.2.3`, and
 * `2001:db8::/32` must cover `2001:db8::1`. Exact string equality was the
 * shipped behaviour and silently denied every CIDR entry.
 *
 * The parser is deliberately strict about the address family: an IPv4 entry
 * cannot match an IPv6 address (or an IPv4-mapped one, unless it was written
 * as such), because a lenient matcher is an allowlist bypass.
 */

/** One parsed network. */
interface Network {
  /** The address family. */
  readonly family: 4 | 6
  /** The network, as a 32- or 128-bit unsigned integer. */
  readonly value: bigint
  /** The prefix length. */
  readonly prefix: number
}

/** Parse a dotted-quad IPv4 address into a 32-bit integer. */
function parseIpv4(address: string): bigint | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  let value = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const octet = Number(part)
    if (octet > 255) return undefined
    value = (value << 8n) | BigInt(octet)
  }
  return value
}

/** Expand an IPv6 address into its eight 16-bit groups. */
function parseIpv6(address: string): bigint | undefined {
  const zone = address.indexOf('%')
  const text = zone >= 0 ? address.slice(0, zone) : address
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const head = halves[0] === '' ? [] : halves[0]!.split(':')
  const tail = halves.length === 2 ? (halves[1] === '' ? [] : halves[1]!.split(':')) : []
  const groups: string[] = []
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length
    if (missing < 1) return undefined
    groups.push(...head, ...Array.from({ length: missing }, () => '0'), ...tail)
  } else {
    groups.push(...head)
  }
  if (groups.length !== 8) return undefined
  let value = 0n
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined
    value = (value << 16n) | BigInt(parseInt(group, 16))
  }
  return value
}

/** Parse one address, without a prefix. */
function parseAddress(address: string): { family: 4 | 6; value: bigint } | undefined {
  if (address.includes(':')) {
    const value = parseIpv6(address)
    return value === undefined ? undefined : { family: 6, value }
  }
  const value = parseIpv4(address)
  return value === undefined ? undefined : { family: 4, value }
}

/**
 * Parse a network entry: `10.0.0.0/8`, `2001:db8::/32`, or a bare address.
 *
 * A bare address is an implicit `/32` or `/128` — explicit in the type, so a
 * configuration that meant a CIDR and wrote an address is a one-host rule,
 * not a silent whole-subnet grant.
 * @param entry - the configured entry.
 * @returns the network, or `undefined` when the entry is malformed.
 */
export function parseCidr(entry: string): Network | undefined {
  const slash = entry.lastIndexOf('/')
  if (slash < 0) {
    const address = parseAddress(entry.trim())
    return address === undefined
      ? undefined
      : { ...address, prefix: address.family === 4 ? 32 : 128 }
  }
  const address = parseAddress(entry.slice(0, slash).trim())
  if (address === undefined) return undefined
  const raw = entry.slice(slash + 1).trim()
  if (!/^\d{1,3}$/.test(raw)) return undefined
  const prefix = Number(raw)
  const max = address.family === 4 ? 32 : 128
  if (prefix < 0 || prefix > max) return undefined
  return { ...address, prefix }
}

/** Whether an address falls inside a parsed network. */
function contains(network: Network, address: { family: 4 | 6; value: bigint }): boolean {
  if (network.family !== address.family) return false
  const bits = network.family === 4 ? 32n : 128n
  if (network.prefix === 0) return true
  const shift = bits - BigInt(network.prefix)
  return (network.value >> shift) === (address.value >> shift)
}

/**
 * Build the matcher a deployment's allowlist describes.
 *
 * A malformed entry throws at construction: a typo in an allowlist must fail
 * startup, not silently match nothing.
 * @param entries - the configured networks.
 * @returns the matcher.
 * @throws {Error} when an entry is malformed.
 */
export function cidrMatcher(entries: readonly string[]): (address: string) => boolean {
  const networks = entries.map((entry) => {
    const parsed = parseCidr(entry)
    if (parsed === undefined) throw new Error(`the address entry "${entry}" is not a valid address or CIDR`)
    return parsed
  })
  return (address: string): boolean => {
    const parsed = parseAddress(address)
    if (parsed === undefined) return false
    return networks.some(network => contains(network, parsed))
  }
}
