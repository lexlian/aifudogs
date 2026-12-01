/* SPDX-License-Identifier: Apache-2.0 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { getCatalog } from '../lib/api.ts'
import type { DataPlaneTelemetry, FailurePolicy, PluginInventoryEntry } from '../lib/api.ts'
import { PHASES } from '../lib/manifest.ts'
import type { Phase } from '../lib/manifest.ts'
import { num } from '../lib/format.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { ReadOnlyBadge } from '../components/ui/ReadOnlyBadge.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { Readout, Readouts } from '../components/ui/Readout.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'

/**
 * The one rule that decides whether the runtime covers `streamChunk`.
 *
 * A skipped response delta is observed by a *stream inspector*, not by a
 * scoped phase handler: the runtime has no `streamChunk` slot in the scoped
 * phase inventory. Both the Overview gate line and this screen's coverage
 * strip read this predicate, so one says "covered / not reported" while the
 * other says "covered by an inspector", never "not present" on a live path.
 */
export function streamChunkCoverage(
  plugins: readonly PluginInventoryEntry[] | undefined,
  telemetry: DataPlaneTelemetry | null | undefined,
): { readonly produced: boolean; readonly inspectors: number; readonly scopedHandlers: number } {
  const inspectors = (plugins ?? []).filter(plugin => plugin.streamInspector).length
  const scopedHandlers = (plugins ?? []).reduce(
    (total, plugin) => total + plugin.phases.filter(entry => entry.phase === 'streamChunk').length,
    0,
  )
  const reported = telemetry?.phases.streamChunk !== undefined
  return { produced: inspectors > 0 || scopedHandlers > 0 || reported, inspectors, scopedHandlers }
}

/**
 * Plugins: the data plane's runtime plan, read-only (D60).
 *
 * The inventory is the declaration the runtime enforces — name, phases,
 * priority and the failure policy per phase — reported once at startup in the
 * catalog snapshot. There is no live introspection route, because the plan is
 * fixed at startup: a mutation would be a restart with extra steps.
 */
export function Plugins(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })
  const inventory = catalog.data?.plugins
  const content = inventory === undefined
    ? (
      <StateBlock
        variant="not_configured"
        title={t('console.screen.plugins.theDataPlaneDidNotReportAPluginInventory')}
        body={t('console.screen.plugins.theCatalogSnapshotCarriesTheRuntimeSPlanAnOlderDataPlaneReportsOnlyModelsAndRatesSoTheConsoleShowsThisRatherThanAGuessedList')}
      />
    )
    : inventory.length === 0
      ? (
        <StateBlock
          variant="not_configured"
          title={t('console.screen.plugins.theReportedPlanIsEmpty')}
          body={t('console.screen.plugins.aGatewayWithNoPluginsCannotAuthenticateAuthorizeOrRouteAnEmptyPlanIsABrokenReportNotAWorkingGateway')}
        />
      )
      : <Inventory inventory={inventory} telemetry={catalog.data?.telemetry ?? null} />

  return (
    <>
      <ScreenHeading id="plugins" scope={session.scope} />
      <Region
        title={t('console.screen.plugins.runtimePlan')}
        question={<ReadOnlyBadge />}
        flush
      >
        {queryState(catalog, {
          subject: 'the plugin inventory',
          capability: 'policy:read',
        }) ?? content}
      </Region>
    </>
  )
}

/** The column a header sorts by, and the view-only sort state. */
type SortColumn = 'name' | 'priority' | 'phases' | 'policies' | 'extra'
type Sort = SortState<SortColumn>

/** The value each column orders on; ties fall back to the plugin name. */
function sortValue(plugin: PluginInventoryEntry, column: SortColumn): string | number {
  switch (column) {
    case 'name': return plugin.name
    case 'priority': return plugin.priority
    case 'phases': return plugin.phases.length
    case 'policies': return plugin.phases.filter(entry => entry.policy !== 'fail-closed').length
    case 'extra': return plugin.streamInspector ? 1 : 0
  }
}

/** The readouts, the phase conduit, and one row per plugin. */
function Inventory({ inventory, telemetry }: {
  readonly inventory: readonly PluginInventoryEntry[]
  readonly telemetry: DataPlaneTelemetry | null
}): ReactNode {
  const { t } = useUiLocale()
  // Sorting is a view-only concern over the full inventory, never a server
  // query. Plugin name ascending is the first-paint default.
  const [sort, setSort] = useState<Sort>({ column: 'name', dir: 'asc' })
  const onSort = (column: SortColumn): void => {
    setSort(current => toggleSort(current, column))
  }
  const sorted = [...inventory].sort((left, right) => {
    const a = sortValue(left, sort.column)
    const b = sortValue(right, sort.column)
    let cmp = typeof a === 'number' && typeof b === 'number'
      ? a - b
      : String(a).localeCompare(String(b))
    if (cmp === 0) cmp = left.name.localeCompare(right.name)
    return sort.dir === 'asc' ? cmp : -cmp
  })
  const { rows, pager } = usePagedRows(`${sort.column}:${sort.dir}`, sorted)
  const streamChunk = streamChunkCoverage(inventory, telemetry)
  const handlers = inventory.reduce((total, plugin) => total + plugin.phases.length, 0)
  const failOpen = inventory.reduce(
    (total, plugin) => total + plugin.phases.filter(entry => entry.policy !== 'fail-closed').length,
    0,
  )
  const failClosed = handlers - failOpen
  const inspectors = inventory.filter(plugin => plugin.streamInspector).length
  const byPhase = new Map<Phase, PluginInventoryEntry[]>()
  for (const plugin of inventory) {
    for (const entry of plugin.phases) {
      const phase = entry.phase as Phase
      const list = byPhase.get(phase) ?? []
      list.push(plugin)
      byPhase.set(phase, list)
    }
  }

  return (
    <div>
      {/* Overview first-row statement style: the label names the total, the
          delta names its parts or its source. No large number, no second row. */}
      <Readouts>
        <Readout lines label={t('console.screen.plugins.pluginsCount', { count: num(inventory.length) })} delta={t('console.screen.plugins.declaredInTheStartupCatalogSnapshot')} />
        <Readout lines label={t('console.screen.plugins.phaseHandlersCount', { count: num(handlers) })} delta={byPhase.size === 1 ? t('console.screen.plugins.acrossCountPhase', { count: num(byPhase.size) }) : t('console.screen.plugins.acrossCountPhases', { count: num(byPhase.size) })} />
        <Readout lines label={t('console.screen.plugins.nonBlockingPoliciesCount', { count: num(failOpen) })} delta={handlers === 1 ? t('console.screen.plugins.closedFailClosedOfTotalHandler', { closed: num(failClosed), total: num(handlers) }) : t('console.screen.plugins.closedFailClosedOfTotalHandlers', { closed: num(failClosed), total: num(handlers) })} />
        <Readout lines label={t('console.screen.plugins.streamInspectorsCount', { count: num(inspectors) })} delta={inspectors === 0 ? t('console.screen.plugins.noneReported') : (inventory.length - inspectors === 1 ? t('console.screen.plugins.countPluginWithout', { count: num(inventory.length - inspectors) }) : t('console.screen.plugins.countPluginsWithout', { count: num(inventory.length - inspectors) }))} />
      </Readouts>

      {/* Two rows, cut after `cacheLookup`: the first holds the opening
          phases, the second starts at `route`. The order inside a row is the
          canonical runtime order (`PHASES`); the Overview gate line draws the
          same phases through `GATE_PHASES`, which displays `auth` first
          because it runs at admission — the cut is shared, the order is not. */}
      <div className="stack" style={{ margin: 'var(--afd-s4)', marginBottom: 0 }}>
        {[PHASES.slice(0, PHASES.indexOf('route')), PHASES.slice(PHASES.indexOf('route'))].map((row, index) => (
          <div className="binding" key={index}>
            {row.map((phase) => {
              const plugins = byPhase.get(phase) ?? []
              // `streamChunk` has no scoped handler on the live path — a
              // stream inspector covers it. Read the same predicate the
              // Overview gate line uses instead of counting handlers only.
              const covered = phase === 'streamChunk' ? streamChunk.produced : plugins.length > 0
              const value = phase === 'streamChunk' && streamChunk.produced && streamChunk.scopedHandlers === 0
                ? (streamChunk.inspectors === 1 ? t('console.screen.plugins.countStreamInspector', { count: num(streamChunk.inspectors) }) : t('console.screen.plugins.countStreamInspectors', { count: num(streamChunk.inspectors) }))
                : (plugins.length === 0 ? t('console.lib.gates.notPresent') : (plugins.length === 1 ? t('console.screen.plugins.countHandler', { count: num(plugins.length) }) : t('console.screen.plugins.countHandlers', { count: num(plugins.length) })))
              return (
                <div className="binding__step" key={phase} style={covered ? undefined : { opacity: 0.55 }}>
                  <div className="binding__k">{phase}</div>
                  <div className="binding__v" style={covered ? undefined : { color: 'var(--afd-ink-4)' }}>
                    {value}
                  </div>
                </div>
              )
            })}
          </div>
        ))}
      </div>
      {streamChunk.produced && streamChunk.scopedHandlers === 0 ? (
        <p className="u-muted" style={{ margin: 'var(--afd-s3) var(--afd-s4) 0' }}>
          {t('console.screen.plugins.streamInspectorsCover')} <span className="u-mono">streamChunk</span>, {t('console.screen.plugins.noScopedHandlerIsRegisteredTheOverviewGateLineThereforeReportsItRatherThanCallingItAbsent')}
          <br/>{t('console.screen.plugins.thePluginsAreReportedByTheRuntimeAtStartupAFailOpenHandlerContinuesTheRequestAndRecordsTheDegradation')}
        </p>
      ) : null}

      <table className="tbl" style={{ marginTop: 'var(--afd-s4)' }} aria-label={t('console.screen.plugins.runtimePlan')}>
        <thead>
          <tr>
            <SortHeader label={t('console.common.plugin')} column="name" sort={sort} onSort={onSort} />
            <SortHeader label={t('console.screen.plugins.defaultPriority')} column="priority" sort={sort} onSort={onSort} numeric />
            <SortHeader label={t('console.screen.plugins.phases')} column="phases" sort={sort} onSort={onSort} />
            <SortHeader label={t('console.screen.plugins.policies')} column="policies" sort={sort} onSort={onSort} />
            <SortHeader label={t('console.common.extra')} column="extra" sort={sort} onSort={onSort} />
          </tr>
        </thead>
        <tbody>
          {rows.map(plugin => (
            <tr key={plugin.name}>
              <td>{plugin.name}</td>
              <td className="num">{plugin.priority}</td>
              <td>
                <div className="plugin-policy-list">
                  {plugin.phases.map(entry => <Tag key={entry.phase} phase={entry.phase} priority={entry.priority} />)}
                </div>
              </td>
              <td>
                <div className="plugin-policy-list">
                  {plugin.phases.map(entry => (
                    <Policy key={`${entry.phase}-${entry.policy}`} policy={entry.policy} phase={entry.phase} />
                  ))}
                </div>
              </td>
              <td>{plugin.streamInspector ? <Chip kind="mute" icon={false}>stream inspector</Chip> : <MissingValue />}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 0 ? pager : null}
    </div>
  )
}

/**
 * The phase name, with its effective handler priority when the data plane
 * reported one. A snapshot without a priority (written before it was reported)
 * shows only the bare phase name — the plugin-level default is a different
 * number and must not stand in. Phase and policy are peer labels, so both use
 * the one neutral chip style; colour is reserved for state.
 */
function Tag({ phase, priority }: { readonly phase: string; readonly priority: number | undefined }): ReactNode {
  return <Chip kind="mute" icon={false}>{typeof priority === 'number' ? `${phase} · p${priority}` : phase}</Chip>
}

/**
 * A failure policy is a configuration choice, not a health verdict: plain
 * text on a neutral chip. The phase is named in the accessible label because
 * the two columns align by row.
 */
function Policy({ policy, phase }: { readonly policy: FailurePolicy; readonly phase: string }): ReactNode {
  return (
    <Chip kind="mute" icon={false}>
      <span title={`${phase}: ${policy}`}>{policy}</span>
      <span className="visually-hidden">{` at ${phase}`}</span>
    </Chip>
  )
}
