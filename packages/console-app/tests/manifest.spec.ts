// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ALWAYS_HEALTHY_PHASES,
  DISPATCH_CLUSTER,
  GATE_PHASES,
  GOVERNANCE_PHASES,
  PHASE_POLICY,
  PHASES,
  SCREENS,
  TOTAL_PHASES,
  can,
  clusterOf,
  gateLine,
  railGroups,
  screenOf,
  visibleScreens,
} from '../src/lib/manifest.ts'
import type { Phase } from '../src/lib/manifest.ts'

const catalog = JSON.parse(readFileSync(fileURLToPath(new URL('../../../docs/gateway-catalog.json', import.meta.url)), 'utf8')) as { phases: string[] }

describe('the screen manifest', () => {
  it('draws the phases the runtime actually exports, in order', () => {
    expect([...PHASES]).toEqual(catalog.phases)
  })
  it('draws the gate line with admission first, then request', () => {
    // `auth` runs in admit(), before the scope exists; the gate line shows that
    // order even though `request` holds the lower slot number.
    expect([...GATE_PHASES].slice(0, 3)).toEqual(['auth', 'request', 'authorize'])
    expect([...GATE_PHASES].sort()).toEqual([...PHASES].sort())
  })
  it('bands the dispatch leg without dropping, duplicating or reordering a node', () => {
    const entries = gateLine()
    expect(entries.flatMap(entry => entry.kind === 'cluster' ? [entry.cluster.id] : []))
      .toEqual(['dispatch'])
    // Flattening the rendered line must give the table back exactly: a band is
    // a wrapper, so the node count and the order are the table's.
    const flattened = entries.flatMap(entry =>
      entry.kind === 'phase' ? [entry.phase] : [...entry.cluster.phases])
    expect(flattened).toEqual([...GATE_PHASES])
    // Membership is a real slice of the line, not a second list of phases.
    for (const phase of DISPATCH_CLUSTER.phases) expect(GATE_PHASES).toContain(phase)
    expect(clusterOf('route')).toBe(DISPATCH_CLUSTER)
    expect(clusterOf('auth')).toBeUndefined()
  })
  it('is the single source for routes and capability gates', () => {
    // SCREENS owns the ids: the router cases, the screen files and the
    // headless sweep are derived from it and checked in screen-identity.spec.ts.
    const ids = SCREENS.map(screen => screen.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toHaveLength(17)
    expect(screenOf('keys').cap).toBe('key:read')
    // The bundle editor is a System screen: reads need policy:read; writes
    // still need policy:write and the server enforces that on every route.
    expect(screenOf('gateway-bundle-config')).toMatchObject({
      group: 'System',
      title: 'Gateway bundle',
      cap: 'policy:read',
    })
    // A rename changes the visible title, never the route (old bookmarks work).
    expect(screenOf('egress').id).toBe('egress')
    expect(screenOf('egress').title).toBe('Guardrail decisions')
    expect(screenOf('no-such-route').id).toBe('overview')
    // The retired v2 route still resolves, so an old bookmark is not a 404.
    expect(screenOf('groups').id).toBe('virtual-models')
  })

  it('ships every screen except the ones named as pending', () => {
    const pending = SCREENS.filter(screen => screen.status === 'pending')
    expect(pending.map(screen => screen.id)).toEqual([])
    expect(screenOf('plugins')).toMatchObject({
      status: 'implemented',
      endpoints: ['/admin/api/admin/catalog'],
    })
  })

  it('names the virtual-model routes the Routing and Keys screens read', () => {
    expect(screenOf('virtual-models').endpoints).toContain('/admin/api/admin/registry/virtual-models')
    expect(screenOf('virtual-models').endpoints).toContain('/admin/api/admin/registry/virtual-models/{id}')
    expect(screenOf('routing').endpoints).toContain('/admin/api/admin/registry/virtual-models')
    expect(screenOf('keys').endpoints).toContain('/admin/api/admin/registry/virtual-models')
    // The retired group paths are gone from every screen.
    for (const screen of SCREENS) {
      expect(screen.endpoints.some(endpoint => endpoint.includes('/registry/groups'))).toBe(false)
    }
  })

  it('hides rather than disables a route the session cannot read', () => {
    const billing = visibleScreens(['budget:read', 'price:read', 'usage:read'])
    expect(billing.map(screen => screen.id)).toEqual(['overview', 'spend', 'budgets', 'pricing'])
    // The Cache screen needs policy:read for its linter; a pricer alone sees
    // the economics of no screen, which is the rail avoiding an offer it cannot
    // complete (the endpoints enforce the same rule server-side).
    expect(visibleScreens(['policy:read']).map(screen => screen.id)).toContain('cache')
    expect(billing.some(screen => screen.id === 'keys')).toBe(false)
    expect(visibleScreens(['*'])).toHaveLength(SCREENS.length)
  })

  it('treats a null capability as visible to every caller', () => {
    expect(can([], null)).toBe(true)
    expect(can([], 'org:read')).toBe(false)
    expect(can(['*'], 'org:read')).toBe(true)
    expect(can(['org:read'], 'org:read')).toBe(true)
  })

  it('groups the rail in manifest order', () => {
    const groups = railGroups(visibleScreens(['*']))
    expect(groups.map(group => group.name)).toEqual(['Observe', 'Govern', 'Serve', 'System'])
    // Spend and Cache are read-only observation surfaces: Spend sits above
    // Cache, which sits directly under Guardrail decisions. The retired
    // Account section has no screens of its own.
    expect(groups[0]!.items.map(screen => screen.id)).toEqual(['overview', 'egress', 'spend', 'cache', 'audit'])
    expect(groups[1]!.items.map(screen => screen.id)).toEqual(['org', 'keys', 'budgets', 'content-safety'])
    expect(groups[2]!.items.map(screen => screen.id)).toEqual(['routing', 'virtual-models', 'pricing'])
    expect(groups[3]!.items.map(screen => screen.id)).toEqual(['gateway-bundle-config', 'user-management', 'credential', 'plugins', 'settings'])
  })
})

/**
 * The ungated phase-policy satellites are now rows of one table keyed by
 * the gated {@link PHASES} spine. No runtime order or verdict may move.
 */
describe('the phase policy', () => {
  it('gives every canonical phase exactly one policy row, and no row outside the spine', () => {
    expect(Object.keys(PHASE_POLICY).sort()).toEqual([...PHASES].sort())
    expect(Object.values(PHASE_POLICY)).toHaveLength(PHASES.length)
  })

  it('derives the always-healthy and total sets from the table', () => {
    expect([...ALWAYS_HEALTHY_PHASES].sort()).toEqual(['request'])
    expect([...TOTAL_PHASES].sort()).toEqual(['audit', 'auth', 'complete'])
  })

  it('keeps governance membership a subset of the spine, in canonical order', () => {
    expect(GOVERNANCE_PHASES).toEqual(['request', 'authorize', 'egressGuard', 'cacheLookup', 'route'])
    for (const phase of GOVERNANCE_PHASES) expect(PHASES).toContain(phase)
    const canonical = catalog.phases.filter(phase => (GOVERNANCE_PHASES as readonly string[]).includes(phase))
    expect(canonical).toEqual([...GOVERNANCE_PHASES])
  })

  it('pins the Messages route to the same membership through PHASE_ORDER', () => {
    const messages = readFileSync(fileURLToPath(new URL('../../../packages/http/src/routes/messages.ts', import.meta.url)), 'utf8')
    expect(messages).toContain('PHASE_ORDER,')
    expect(messages).toContain('PHASE_ORDER.filter(')
    for (const phase of GOVERNANCE_PHASES) {
      expect(messages).toContain(`phase === '${phase}'`)
    }
    expect(messages).not.toContain("['request', 'authorize', 'route', 'egressGuard']")
    // `budget` is enforced on both wire surfaces but the console reports its
    // refusals on the Budgets screen, so PHASE_POLICY does not classify it as
    // a governance phase. It is the one explicit addition to the pinned set.
    const named = [...messages.matchAll(/phase === '([a-zA-Z]+)'/g)].map(match => match[1] as Phase)
    expect(named.sort()).toEqual([...GOVERNANCE_PHASES, 'budget'].sort())
  })
})
