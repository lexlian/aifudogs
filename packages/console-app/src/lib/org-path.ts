/* SPDX-License-Identifier: Apache-2.0 */
import type { OrgUnit } from './api.ts'

/** The canonical UUID shape used by the org identity column. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Whether a path segment is an immutable unit UUID rather than a name slug. */
export function isUuidSegment(segment: string): boolean {
  return UUID.test(segment)
}

/**
 * Turn a materialized org path into a name-only display string.
 *
 * The paired grammar is `<org>/<segment>/<uuid>/<segment>/<uuid>/…`: index 0
 * is the org root, the odd absolute indices are mutable display segments and
 * the even index after each one is that node's immutable UUID. The root is
 * kept as the leading segment; each odd-index segment is resolved to its
 * unit's friendly `name` through `known` (keyed by the following UUID), with
 * the segment text as fallback. UUIDs are never emitted. A root path (no
 * segments) is just the org id; a legacy all-id path keeps its root and id
 * segments rather than throwing or emitting a broken `//` path.
 *
 * `known` is optional: a keyword search returns only the matching units, so a
 * picker renders the mutable slug when it cannot resolve the friendly name.
 *
 * A path without a UUID at an even index is the legacy all-id grammar, so it
 * keeps every segment (resolving names when `known` has them) instead of
 * mistaking an id for a display segment.
 */
export function displayPath(path: string, known?: ReadonlyMap<string, OrgUnit>): string {
  const parts = path.split('/').filter(part => part.length > 0)
  if (parts.length === 0) return ''
  const paired = parts.some((part, index) => index >= 2 && index % 2 === 0 && UUID.test(part))
  if (!paired) {
    return parts
      .map((part, index) => (index === 0 ? part : known?.get(part)?.name ?? part))
      .join('/')
  }
  const names: string[] = [parts[0]!]
  for (let index = 1; index < parts.length; index += 2) {
    const segment = parts[index]!
    const uuid = parts[index + 1]
    // The paired key is the UUID at the index following this segment. A legacy
    // path stores the node id in the segment slot itself, so try that too
    // before falling back to the literal segment text.
    names.push((uuid === undefined ? undefined : known?.get(uuid)?.name)
      ?? known?.get(segment)?.name
      ?? segment)
  }
  return names.join('/')
}
