/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The screen manifest (D49).
 *
 * A screen is a route, a capability, a title, and the endpoints it reads.
 * The rail, the capability gate, the breadcrumb and the not-configured
 * fallback are all generated from this table. Adding a screen adds a row.
 */

export interface ScreenDefinition {
  /** The route segment under `/console`. */
  readonly id: string
  /** The rail group (display only). */
  readonly group: 'Observe' | 'Govern' | 'Serve' | 'System'
  /** The rail label and page title. */
  readonly title: string
  /** The i18n key for the visible title (source text stays for the mockup gate). */
  readonly titleKey: string
  /** The i18n key for the rail group. */
  readonly groupKey: string
  /** The capability the session must carry; `null` means every caller. */
  readonly cap: string | null
  /** The admin endpoints the screen reads. */
  readonly endpoints: readonly string[]
  /**
   * `implemented` means every panel reads a real endpoint.
   * `partial` means some panels render a named not-configured state.
   * `pending` means the screen is in the manifest but has no build yet.
   */
  readonly status: 'implemented' | 'partial' | 'pending'
  /** The owning task for a pending screen. */
  readonly owner?: string
}

/**
 * The plugin phases, in runtime order (D-C1 retired `cachePrefix`;
 * `egressGuard` sits between `authorize` and `budget`).
 */
export const PHASES = [
  'request', 'auth', 'authorize', 'egressGuard', 'budget', 'compress', 'cacheLookup',
  'route', 'upstream', 'streamChunk',
  'complete', 'audit',
] as const

export type Phase = typeof PHASES[number]

/**
 * The gate line's display order.
 *
 * `auth` runs at admission, before the request scope exists, so it precedes
 * `request` on screen even though `request` holds the lower slot number. The
 * rest is the runtime order. `PHASES` stays the canonical runtime/catalog order
 * — this is the only place the two differ.
 */
export const GATE_PHASES: readonly Phase[] = [
  'auth', 'request', 'authorize', 'egressGuard', 'budget', 'compress', 'cacheLookup',
  'route', 'upstream', 'streamChunk',
  'complete', 'audit',
]

/**
 * The phases with a counter the console can name today.
 *
 * `gateway_phase_refusal_total{phase,reason}` is exported: the
 * runtime records a refusal at the phase that refused, so every gate in the
 * table has a counter. The counts ride the catalog snapshot's `telemetry`
 * object (D64) with the instant the counters began, so the gate line can say
 * what window its numbers cover. A counter that has not been observed keeps
 * its named state; it is never drawn as a fabricated zero.
 */
export const REPORTED_PHASES: readonly Phase[] = [...PHASES]

/**
 * A display band on the gate line.
 *
 * A band groups sibling phases that answer one question. It is **display
 * only**: every phase keeps its own node, its own verdict, its own snapshot
 * row and its own order slot. The band never merges a rate, because the three
 * steps inside it fail for different reasons and a merged rate would hide
 * which one failed.
 */
export interface PhaseCluster {
  /** The band's stable id: the DOM id and the test handle. */
  readonly id: string
  /** The visible band caption. */
  readonly title: string
  /** The i18n key for the band caption. */
  readonly titleKey: string
  /**
   * The phases the band spans.
   *
   * Every member must be drawn by {@link GATE_PHASES}, and the members must be
   * consecutive there — the band wraps a slice of the line, it does not
   * reorder it.
   */
  readonly phases: readonly Phase[]
}

/**
 * The gate line's one band: the dispatch leg.
 *
 * `route` names the target, `upstream` records the provider call, and
 * `streamChunk` inspects what comes back. They stay three nodes because they
 * are three failure classes — a registry that produced no target, a provider
 * that did not answer, a delta a guardrail stopped — and the line's job is to
 * say which one it was.
 */
export const DISPATCH_CLUSTER: PhaseCluster = {
  id: 'dispatch',
  title: 'dispatch',
  titleKey: 'console.lib.manifest.dispatch',
  phases: ['route', 'upstream', 'streamChunk'],
}

/** Every display band, in gate-line order. */
export const PHASE_CLUSTERS: readonly PhaseCluster[] = [DISPATCH_CLUSTER]

/**
 * The band a phase belongs to.
 * @param phase - the phase.
 * @returns the band, or `undefined` for a standalone node.
 */
export function clusterOf(phase: Phase): PhaseCluster | undefined {
  return PHASE_CLUSTERS.find(cluster => cluster.phases.includes(phase))
}

/** One entry on the rendered gate line: a band or a lone node. */
export type GateLineEntry =
  | { readonly kind: 'phase'; readonly phase: Phase }
  | { readonly kind: 'cluster'; readonly cluster: PhaseCluster }

/**
 * The gate line as rendered.
 *
 * Derived from {@link GATE_PHASES} and {@link PHASE_CLUSTERS}, so a band can
 * never name a phase the line does not draw and a new phase cannot fall out of
 * the line by being added to the table alone. The result flattens back to
 * `GATE_PHASES` exactly — no phase is dropped, duplicated or reordered.
 *
 * @throws {Error} when a band's members are not consecutive on the line.
 */
export function gateLine(): readonly GateLineEntry[] {
  const entries: GateLineEntry[] = []
  for (const phase of GATE_PHASES) {
    const cluster = clusterOf(phase)
    if (cluster === undefined) {
      entries.push({ kind: 'phase', phase })
      continue
    }
    const start = GATE_PHASES.indexOf(cluster.phases[0]!)
    if (GATE_PHASES.slice(start, start + cluster.phases.length).some(member => !cluster.phases.includes(member))) {
      throw new Error(`aifudogs: the "${cluster.id}" band is not a contiguous slice of the gate line`)
    }
    if (!entries.some(entry => entry.kind === 'cluster' && entry.cluster.id === cluster.id)) {
      entries.push({ kind: 'cluster', cluster })
    }
  }
  return entries
}

/**
 * The screen manifest.
 *
 * Row order is the rail order: `railGroups()` keeps groups in first-seen order,
 * so a row's position decides both its own place and its group's place. The
 * route id is the URL and stays stable across a rename; only `title` is visible.
 */
export const SCREENS: readonly ScreenDefinition[] = [
  { id: 'overview', group: 'Observe', title: 'Overview', titleKey: 'console.screen.overview.title', groupKey: 'console.group.observe', cap: null, endpoints: ['/admin/api/admin/session', '/admin/api/admin/settings', '/admin/api/admin/catalog', '/admin/api/admin/policy/bundle', '/admin/api/admin/audit', '/admin/api/admin/budgets/version'], status: 'partial' },
  { id: 'egress', group: 'Observe', title: 'Guardrail decisions', titleKey: 'console.screen.egress.title', groupKey: 'console.group.observe', cap: 'audit:read', endpoints: ['/admin/api/admin/egress', '/admin/api/admin/egress/{seq}'], status: 'implemented' },
  { id: 'spend', group: 'Observe', title: 'Spend', titleKey: 'console.screen.spend.title', groupKey: 'console.group.observe', cap: 'usage:read', endpoints: ['/admin/api/admin/chargeback/statements'], status: 'implemented' },
  { id: 'cache', group: 'Observe', title: 'Cache', titleKey: 'console.screen.cache.title', groupKey: 'console.group.observe', cap: 'policy:read', endpoints: ['/admin/api/admin/cache/lint', '/admin/api/admin/cache/economics', '/admin/api/admin/usage/compression'], status: 'implemented' },
  { id: 'audit', group: 'Observe', title: 'Audit', titleKey: 'console.screen.audit.title', groupKey: 'console.group.observe', cap: 'audit:read', endpoints: ['/admin/api/admin/audit'], status: 'partial' },
  { id: 'org', group: 'Govern', title: 'Organization', titleKey: 'console.screen.org.title', groupKey: 'console.group.govern', cap: 'org:read', endpoints: ['/admin/api/admin/org/units', '/admin/api/admin/org/units/children', '/admin/api/admin/org/units/search', '/admin/api/admin/org/kinds'], status: 'implemented' },
  { id: 'keys', group: 'Govern', title: 'API Keys', titleKey: 'console.screen.keys.title', groupKey: 'console.group.govern', cap: 'key:read', endpoints: ['/admin/api/admin/keys', '/admin/api/admin/keys/{id}/rotate', '/admin/api/admin/keys/{id}/revoke', '/admin/api/admin/catalog', '/admin/api/admin/registry/virtual-models', '/admin/api/admin/budgets'], status: 'implemented' },
  { id: 'budgets', group: 'Govern', title: 'Budgets', titleKey: 'console.screen.budgets.title', groupKey: 'console.group.govern', cap: 'budget:read', endpoints: ['/admin/api/admin/budgets', '/admin/api/admin/budgets/limits', '/admin/api/admin/budgets/exceptions'], status: 'partial' },
  { id: 'content-safety', group: 'Govern', title: 'Content safety', titleKey: 'console.screen.contentSafety.title', groupKey: 'console.group.govern', cap: 'policy:read', endpoints: ['/admin/api/admin/guardrail', '/admin/api/admin/catalog'], status: 'implemented' },
  { id: 'routing', group: 'Serve', title: 'Routing', titleKey: 'console.screen.routing.title', groupKey: 'console.group.serve', cap: 'policy:read', endpoints: ['/admin/api/admin/catalog', '/admin/api/admin/registry/virtual-models'], status: 'implemented' },
  { id: 'virtual-models', group: 'Serve', title: 'Virtual models', titleKey: 'console.screen.virtualModels.title', groupKey: 'console.group.serve', cap: 'policy:read', endpoints: ['/admin/api/admin/registry/virtual-models', '/admin/api/admin/registry/virtual-models/{id}', '/admin/api/admin/catalog'], status: 'implemented' },
  { id: 'pricing', group: 'Serve', title: 'Pricing', titleKey: 'console.screen.pricing.title', groupKey: 'console.group.serve', cap: 'price:read', endpoints: ['/admin/api/admin/catalog', '/admin/api/admin/price-catalog', '/admin/api/admin/price-catalog/source-rates'], status: 'implemented' },
  { id: 'gateway-bundle-config', group: 'System', title: 'Gateway bundle', titleKey: 'console.screen.gatewayBundleConfig.title', groupKey: 'console.group.system', cap: 'policy:read', endpoints: ['/admin/api/admin/bundle', '/admin/api/admin/bundle/versions', '/admin/api/admin/bundle/versions/{v}', '/admin/api/admin/bundle/drafts', '/admin/api/admin/bundle/versions/{v}/validate', '/admin/api/admin/bundle/versions/{v}/approve', '/admin/api/admin/bundle/versions/{v}/approvals', '/admin/api/admin/bundle/versions/{v}/activate', '/admin/api/admin/bundle/versions/{v}/rollback', '/admin/api/admin/bundle/mode', '/admin/api/admin/bundle/publish'], status: 'implemented' },
  { id: 'user-management', group: 'System', title: 'User management', titleKey: 'console.screen.userManagement.title', groupKey: 'console.group.system', cap: 'org:read', endpoints: ['/admin/api/admin/users', '/admin/api/admin/delegations', '/admin/api/admin/org/units', '/admin/api/admin/audit'], status: 'implemented' },
  { id: 'credential', group: 'System', title: 'Change credential', titleKey: 'console.screen.credential.title', groupKey: 'console.group.system', cap: 'credential:write', endpoints: ['/admin/api/admin/credential'], status: 'implemented' },
  { id: 'plugins', group: 'System', title: 'Plugins', titleKey: 'console.screen.plugins.title', groupKey: 'console.group.system', cap: 'policy:read', endpoints: ['/admin/api/admin/catalog'], status: 'implemented' },
  { id: 'settings', group: 'System', title: 'Settings', titleKey: 'console.screen.settings.title', groupKey: 'console.group.system', cap: 'org:read', endpoints: ['/admin/api/admin/settings', '/admin/api/admin/session'], status: 'implemented' },
] as const

/** Look up a screen, or the first screen when the route is unknown. */
export function screenOf(id: string | undefined): ScreenDefinition {
  const resolved = id === undefined ? undefined : LEGACY_SCREEN_ALIASES[id] ?? id
  return SCREENS.find(screen => screen.id === resolved) ?? SCREENS[0]!
}

/**
 * A retired route that still resolves, so an old bookmark is not a 404.
 *
 * The v2 console edited model groups inside Routing and had no `groups` screen,
 * but a deployment may still link `/console/groups`. It resolves to the
 * virtual-model screen; the API paths it used are gone.
 */
const LEGACY_SCREEN_ALIASES: Readonly<Record<string, string>> = {
  groups: 'virtual-models',
}

/**
 * Whether a capability set covers a requirement.
 * @param capabilities - the session's capabilities.
 * @param required - the requirement; `null` passes.
 */
export function can(capabilities: readonly string[], required: string | null): boolean {
  if (required === null) return true
  return capabilities.includes('*') || capabilities.includes(required)
}

/**
 * One policy row per canonical phase.
 *
 * `gateBasis` names how a node's verdict is drawn: `always-healthy` for a step
 * with no refusal decision, `windowed` for a real gate, `total` for the two ends
 * of the request that carry a denominator. `governance` marks the phases an
 * LLM route must run. The table is keyed by the gated {@link PHASES} spine, so
 * a new phase cannot appear without taking a policy position.
 */
export interface PhasePolicy {
  readonly gateBasis: 'always-healthy' | 'windowed' | 'total'
  readonly governance: boolean
}

export const PHASE_POLICY = {
  request: { gateBasis: 'always-healthy', governance: true },
  auth: { gateBasis: 'total', governance: false },
  authorize: { gateBasis: 'windowed', governance: true },
  egressGuard: { gateBasis: 'windowed', governance: true },
  budget: { gateBasis: 'windowed', governance: false },
  compress: { gateBasis: 'windowed', governance: false },
  cacheLookup: { gateBasis: 'windowed', governance: true },
  route: { gateBasis: 'windowed', governance: true },
  upstream: { gateBasis: 'windowed', governance: false },
  streamChunk: { gateBasis: 'windowed', governance: false },
  complete: { gateBasis: 'total', governance: false },
  audit: { gateBasis: 'total', governance: false },
} as const satisfies Record<Phase, PhasePolicy>

/** The phases whose verdict is a fixed health, never a rate band. */
export const ALWAYS_HEALTHY_PHASES: ReadonlySet<Phase> = new Set(
  PHASES.filter(phase => PHASE_POLICY[phase].gateBasis === 'always-healthy'),
)

/** The only nodes that carry a denominator: the two ends of the request. */
export const TOTAL_PHASES: ReadonlySet<Phase> = new Set(
  PHASES.filter(phase => PHASE_POLICY[phase].gateBasis === 'total'),
)

/** The governance phases in canonical order (runtime reorders them anyway). */
export const GOVERNANCE_PHASES: readonly Phase[] = PHASES.filter(phase => PHASE_POLICY[phase].governance)

/** The screens the session's capabilities permit, in manifest order. */
export function visibleScreens(capabilities: readonly string[]): readonly ScreenDefinition[] {
  return SCREENS.filter(screen => can(capabilities, screen.cap))
}

/** Group visible screens for the rail. */
export function railGroups(screens: readonly ScreenDefinition[]): Array<{ name: string; key: string; items: ScreenDefinition[] }> {
  const groups: Array<{ name: string; key: string; items: ScreenDefinition[] }> = []
  for (const screen of screens) {
    const group = groups.find(entry => entry.name === screen.group)
    if (group) group.items.push(screen)
    else groups.push({ name: screen.group, key: screen.groupKey, items: [screen] })
  }
  return groups
}
