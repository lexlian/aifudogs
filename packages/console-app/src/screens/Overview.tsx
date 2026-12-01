/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Check, RefreshCw } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import type { Translate } from '../lib/translate.ts'
import {
  getBudgetConsumption, getBudgets, getCatalog, getLiveTelemetry, getPolicyBundle, getSettings,
  getUsage, listKeys, listOrgUnits, listVirtualModels,
} from '../lib/api.ts'
import type { BudgetConsumptionEntry, BudgetLimit, BudgetTag, BudgetWindow, CacheTelemetry, CompressionTelemetry, DataPlaneTelemetry, GateLineConfig, PhaseWindow, TelemetryPeriod } from '../lib/api.ts'
import { budgetTagDisplayName } from '../lib/budget-tags.ts'
import { money, num, pct, when } from '../lib/format.ts'
import type { Currency } from '../lib/pricing-catalog.ts'
import { spendText as spendMoneyText } from '../lib/pricing-catalog.ts'
import { readPricingSettings, settingsOf } from '../lib/pricing-catalog-api.ts'
import { cacheRequestCount, formatTally, gateAria, gateConfigOf, gateView, formatRate, isUnwired } from '../lib/gates.ts'
import { GATE_PHASES, can, gateLine } from '../lib/manifest.ts'
import type { GateLineEntry, Phase } from '../lib/manifest.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { GateDrawer } from '../components/ui/GateDrawer.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Readout, Readouts, Sparkline } from '../components/ui/Readout.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { BusyButton } from '../components/ui/BusyButton.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { DefinitionList, Meter } from '../components/ui/Meter.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { streamChunkCoverage } from './Plugins.tsx'

/** The live telemetry windows offered by both Overview and Cache. */
export const PERIODS: readonly { readonly id: TelemetryPeriod; readonly label: string }[] = [
  { id: '1m', label: 'console.common.1Min' },
  { id: '5m', label: 'console.common.5Min' },
  { id: '1h', label: 'console.common.1Hr' },
  { id: '1d', label: 'console.common.1Day' },
  { id: '1w', label: 'console.common.1Week' },
]

/** Budget windows, shortest first. Spend/limits ship in these windows, not in telemetry periods. */
const BUDGET_WINDOWS: readonly BudgetWindow[] = ['5hour', 'daily', 'weekly', 'monthly']

/**
 * The budget windows nearest a telemetry period, closest first.
 *
 * The period picker is 1m/5m/1h/1d/1w but the budget roll-ups are
 * 5hour/daily/weekly/monthly; sub-day periods have no finer shipped window.
 * The caller walks the result in order and uses the first window that has data
 * (or the first configured org limit), so the card always names the window it
 * actually read.
 */
function nearestBudgetWindows(period: TelemetryPeriod): readonly BudgetWindow[] {
  const target: BudgetWindow = period === '1d' ? 'daily' : period === '1w' ? 'weekly' : '5hour'
  const targetIndex = BUDGET_WINDOWS.indexOf(target)
  return [...BUDGET_WINDOWS].sort((left, right) => {
    const distance = Math.abs(BUDGET_WINDOWS.indexOf(left) - targetIndex)
      - Math.abs(BUDGET_WINDOWS.indexOf(right) - targetIndex)
    return distance !== 0 ? distance : BUDGET_WINDOWS.indexOf(left) - BUDGET_WINDOWS.indexOf(right)
  })
}

/** Whether the selected window's value KPIs have enough observations to colour. */
function kpisSampled(cache: CacheTelemetry | undefined, compression: CompressionTelemetry | undefined, minSamples: number): boolean {
  return cacheRequestCount(cache) >= minSamples || (compression?.requests ?? 0) >= minSamples
}

/** The Overview. Every number names the endpoint it came from. */
export function Overview(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const queryClient = useQueryClient()

  const settings = useQuery({ queryKey: ['settings'], queryFn: ({ signal }) => getSettings(signal) })
  // Spend converts live at the current rate and prints its date beside every
  // total. An older control plane with no settings endpoint keeps the
  // un-converted money format rather than guessing a rate.
  const pricingSettings = useQuery({
    queryKey: ['pricing-settings'], queryFn: ({ signal }) => readPricingSettings(signal), retry: false,
  })
  const policy = useQuery({ queryKey: ['policy-bundle'], queryFn: ({ signal }) => getPolicyBundle(signal) })
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal), retry: false })
  // D64 live channel: the data plane republishes telemetry every 5 s and the
  // shell writes `telemetry.updated` straight into this cache. The catalog copy
  // stays as the fallback for an older control plane or before the first
  // publish, so a missing live slot never reads as a measured zero.
  const liveTelemetry = useQuery({
    queryKey: ['telemetry', 'live'], queryFn: ({ signal }) => getLiveTelemetry(signal), retry: false,
  })
  const usage = useQuery({ queryKey: ['usage'], queryFn: ({ signal }) => getUsage(signal) })
  // Counting surfaces are capability-gated; a refused read renders a named
  // state in its own cell, never a fabricated zero (D49).
  const keys = useQuery({
    queryKey: ['keys'], queryFn: ({ signal }) => listKeys(signal),
    enabled: can(session.capabilities, 'key:read'),
  })
  // Same key as Organization, so one read serves both screens. The org endpoint
  // narrows to the caller's subtree; the budget response's `units` does not.
  const orgUnits = useQuery({
    queryKey: ['org', 'units'], queryFn: ({ signal }) => listOrgUnits(signal),
    enabled: can(session.capabilities, 'org:read'),
  })
  const virtualModels = useQuery({
    queryKey: ['registry', 'virtual-models'], queryFn: ({ signal }) => listVirtualModels(signal),
    enabled: can(session.capabilities, 'policy:read'),
  })
  const budgetLimits = useQuery({
    queryKey: ['budgets'], queryFn: ({ signal }) => getBudgets(signal),
    enabled: can(session.capabilities, 'budget:read'),
  })
  const consumption = useQuery({
    queryKey: ['budgets', 'consumption'], queryFn: ({ signal }) => getBudgetConsumption(signal),
    enabled: can(session.capabilities, 'budget:read'),
  })

  // Reporting is the deployment's display currency; the ledger's quote side is
  // the pricing base. Both default to USD, so an absent settings answer changes
  // nothing for an older control plane.
  const pricing = pricingSettings.data === undefined ? undefined : settingsOf(pricingSettings.data)
  const reporting: Currency = settings.data?.locale?.currency ?? 'USD'
  const quote: Currency = pricing?.baseCurrency ?? 'USD'
  const spendText = (micros: number): string => spendMoneyText(micros, quote, reporting, pricing)

  // React Query keeps `data` when a refetch fails, so reading `.data`
  // first would keep painting the previous answer as current. Every panel
  // below consults the shared helper before it draws a number. These calls
  // are all unconditional (the helper reads locale context) and the gated
  // reads decide whether a state is used in the panel that owns it.
  const catalogState = queryState(catalog, { subject: t('console.screen.overview.theCatalog') })
  const settingsState = queryState(settings, { subject: t('console.screen.overview.theSettings'), capability: 'org:read' })
  const policyState = queryState(policy, { subject: t('console.screen.overview.theGatewayBundle'), capability: 'policy:read' })
  const usageState = queryState(usage, { subject: t('console.screen.overview.theUsageLedger'), capability: 'usage:read' })
  const consumptionState = queryState(consumption, { subject: t('console.screen.overview.budgetConsumption'), capability: 'budget:read' })
  const keysState = queryState(keys, { subject: t('console.screen.keys.theKeyList'), capability: 'key:read' })
  const orgUnitsState = queryState(orgUnits, { subject: t('console.screen.overview.theOrgTree'), capability: 'org:read' })
  const virtualModelsState = queryState(virtualModels, { subject: t('console.screen.overview.theVirtualModels'), capability: 'policy:read' })
  const budgetLimitsState = queryState(budgetLimits, { subject: t('console.screen.overview.theBudgetDefinitions'), capability: 'budget:read' })
  // Live telemetry is best-effort: the catalog copy is the documented
  // fallback for an older control plane. Gate on the live read only when it
  // owns the numbers; otherwise fall back to the catalog's state.
  const liveState = queryState(liveTelemetry, { subject: t('console.screen.overview.liveTelemetry') })
  /** Only a failure replaces a panel; a first load keeps its existing state. */
  const failed = (query: { readonly isError: boolean; readonly isRefetchError: boolean }, state: ReactNode): ReactNode =>
    query.isError || query.isRefetchError ? state : null
  const telemetryState = liveTelemetry.data === undefined
    ? failed(catalog, catalogState)
    : failed(liveTelemetry, liveState)

  const plugins = catalog.data?.plugins
  const guardrails = catalog.data?.guardrails ?? null
  const telemetry = liveTelemetry.data?.telemetry ?? catalog.data?.telemetry ?? null
  // The SPA owns no gate numbers: until the control plane answers, the request
  // path renders its named not_configured state (decision 2).
  const gates = gateConfigOf(settings.data)
  const handled = new Set((plugins ?? []).flatMap(plugin => plugin.phases.map(entry => entry.phase)))
  // One predicate drives the gate line and the Plugins coverage strip. A
  // per-delta stream inspector covers `streamChunk` without appearing in the
  // runtime's scoped phase inventory; a scoped counter is the other proof.
  const streamChunk = streamChunkCoverage(plugins, telemetry)
  if (streamChunk.produced) handled.add('streamChunk')
  const inventoryKnown = plugins !== undefined
  const providerFailures = Object.entries(telemetry?.providers ?? {})
  const handlers = (plugins ?? []).reduce((total, plugin) => total + plugin.phases.length, 0)
  const nonBlocking = (plugins ?? []).reduce(
    (total, plugin) => total + plugin.phases.filter(entry => entry.policy !== 'fail-closed').length,
    0,
  )
  // A click is not silent. The button names its in-flight state and the
  // success confirmation sits at the top of the content until the next click;
  // a failure keeps its named danger toast instead of claiming a fresh screen.
  const { toast } = useToast()
  const [refreshing, setRefreshing] = useState(false)
  const [refreshNotice, setRefreshNotice] = useState(false)
  // The confirmation is transient: it overlays the header row for three seconds
  // and then clears itself, leaving the header exactly as it was.
  useEffect(() => {
    if (!refreshNotice) return
    const timer = window.setTimeout(() => setRefreshNotice(false), 3000)
    return () => window.clearTimeout(timer)
  }, [refreshNotice])
  const refresh = (): void => {
    if (refreshing) return
    setRefreshing(true)
    setRefreshNotice(false)
    void queryClient.invalidateQueries()
      .then(() => {
        setRefreshing(false)
        setRefreshNotice(true)
      })
      .catch(() => {
        setRefreshing(false)
        toast(t('console.screen.overview.somePanelsCouldNotBeRefreshed'), 'danger')
      })
  }
  // A gate node opens the explanation drawer. The phase is selection state, not
  // a route: the drawer is an overlay on the same snapshot the line just drew.
  const [selected, setSelected] = useState<Phase | null>(null)
  const [period, setPeriod] = useState<TelemetryPeriod>('5m')
  // A snapshot that publishes `windows` owns the period selection: an empty
  // 1m map means "no 1m observation", never an excuse to reuse the lifetime
  // default window and paint a solid verdict. Only older snapshots without a
  // windows map fall back to the per-phase default window.
  const windowFor = (phase: Phase): PhaseWindow | undefined => {
    if (telemetry?.windows !== undefined) return telemetry.windows[period]?.[phase]
    const entry = telemetry?.phases[phase]
    return typeof entry === 'object' && entry !== null ? entry.window : undefined
  }
  // The two value KPIs have their own per-period counters; an older data plane
  // simply omits them and the lifetime numbers remain the honest fallback.
  const windowCache = telemetry?.windowsCache?.[period]
  const windowCompression = telemetry?.windowsCompression?.[period]
  const viewCache = windowCache ?? telemetry?.cache
  const viewCompression = windowCompression ?? telemetry?.compression

  // Provision is the same rule the mockup draws: an inventory handler proves a
  // phase, and so does its own telemetry (cache counters, a stream inspector,
  // a compression config block). Only 'absent' phases are hidden.
  const producerOf = (phase: Phase): 'present' | 'disabled' | 'absent' => {
    if (phase === 'compress') {
      return handled.has('compress') ? 'present' : (catalog.data?.compression !== undefined ? 'disabled' : 'absent')
    }
    if (phase === 'cacheLookup') {
      return handled.has('cacheLookup') || telemetry?.cache !== undefined ? 'present' : 'absent'
    }
    return inventoryKnown ? (handled.has(phase) ? 'present' : 'absent') : 'present'
  }
  // Unwired phases are not drawn: a dashed "not present" node claims a step
  // the gateway does not run. The manifest still describes the whole plan;
  // only this render filters it. Reported-but-unobserved phases stay visible.
  const hiddenPhases = GATE_PHASES.filter(phase => isUnwired(producerOf(phase)))
  // The selected window is judged only when a phase reached the sample guard.
  // Without that, the two lifetime KPIs would stay green on an empty window.
  const windowSampled = gates !== null
    && (GATE_PHASES.some(phase => (windowFor(phase)?.entered ?? 0) >= gates.minSamples)
      || kpisSampled(windowCache, windowCompression, gates.minSamples))
  // Reuse the very view the selected node drew: the drawer never recomputes a tally.
  const selectedView = selected === null || gates === null
    ? null
    : (() => {
      const window = windowFor(selected)
      return gateView({ phase: selected, producer: producerOf(selected), telemetry, config: gates, windowSampled, windowCache: viewCache, windowCompression: viewCompression, allowDefaultWindow: telemetry?.windows === undefined, ...(window === undefined ? {} : { window }) })
    })()

  // Second-row statistics. Each cell keeps its own named absence: Overview is
  // ungated, so a restricted session sees "needs …" rather than a zero.
  const periodLabel = PERIODS.find(option => option.id === period)?.label ?? period
  const admittedWindow = windowFor('auth')
  const refusedByPhase = GATE_PHASES
    .map(phase => ({ phase, refused: windowFor(phase)?.refused ?? 0 }))
    .filter(entry => entry.refused > 0)
  const refusedTotal = refusedByPhase.reduce((sum, entry) => sum + entry.refused, 0)
  // The trend is a real bucket series from the data plane (2/5/60 minute
  // points, or 24 hours / 7 days). A snapshot that predates it simply has no
  // line — the headline number still comes from the windowed total.
  const trend = telemetry?.trend?.[period] ?? []
  const spendEntries = consumption.data?.entries ?? []
  const unitParent = new Map((budgetLimits.data?.units ?? []).map(unit => [unit.id, unit.parentId]))
  /**
   * The rows that sum to one total. Org-unit rows are ancestor-cumulative: a
   * request attributed to a team is counted again on every ancestor up to the
   * root, so summing them all would multiply the tenant's spend by the depth of
   * the path it came from. The roots partition the ledger when the window
   * carries them; when it carries only the rows the reservation touched, the
   * deepest rows are the partition. A child row is the same money seen through
   * a narrower path, and tag rows are a non-additive dimension view, so neither
   * is added to a total. Without a unit list (an older control plane, or a
   * session that cannot read budgets) the rows keep their reported shape rather
   * than losing the cell.
   */
  const totalBasis = (rows: readonly BudgetConsumptionEntry[]): readonly BudgetConsumptionEntry[] => {
    const units = rows.filter(entry => entry.targetKind === 'unit')
    if (units.length === 0) return rows
    const known = units.filter(entry => unitParent.has(entry.targetId))
    if (known.length === 0) return units
    const roots = known.filter(entry => unitParent.get(entry.targetId) === undefined)
    if (roots.length > 0) return roots
    // A window can carry the attributed rows without the root (the data plane
    // records the units a reservation touched). Then the deepest units are the
    // partition: no row in the window sits below them.
    const parents = new Set(known.map(entry => unitParent.get(entry.targetId)))
    const leaves = known.filter(entry => !parents.has(entry.targetId))
    return leaves.length > 0 ? leaves : known
  }
  const spendWindows = [...new Set(spendEntries.map(entry => entry.window))]
  const spendBasis = spendWindows.flatMap(window => totalBasis(spendEntries.filter(entry => entry.window === window)))
  // An older control plane omits `source`, which the API documents as the
  // shipped ledger roll-up. Name it in every money cell.
  const spendSource = consumption.data?.source ?? 'shipped'
  const consumptionByKey = new Map(spendEntries.map(entry => [`${entry.targetKind}:${entry.targetId}:${entry.window}`, entry]))
  // The hero cards follow the request-pipeline period: the nearest budget
  // window that actually has data for it, so a sub-day selection reads the
  // closest shipped roll-up instead of an empty cell. The delta names the
  // window that was used, so the number is never presented as a finer measure.
  const budgetWindows = nearestBudgetWindows(period)
  const periodWindow = budgetWindows.find(window => spendEntries.some(entry => entry.window === window)) ?? budgetWindows[0]
  const periodEntries = spendEntries.filter(entry => entry.window === periodWindow)
  const periodBasis = totalBasis(periodEntries)
  const periodSpendTotal = periodBasis.reduce((sum, entry) => sum + entry.spentMicros, 0)
  const periodSpendRequests = periodBasis.reduce((sum, entry) => sum + entry.requests, 0)
  // Org limit: the root org unit's hard ceiling for its whole subtree (D82),
  // in the budget window nearest the selected period. The root is the unit
  // with no parent; the budgets response carries every unit, so this cell does
  // not depend on org:read. A deployment with no org-level hard limit has no
  // ratio to draw, and says N/A rather than borrowing a child's ceiling.
  const rootUnit = budgetLimits.data?.units.find(unit => unit.parentId === undefined)
    ?? orgUnits.data?.find(unit => unit.parentId === undefined)
  const orgLimits = budgetLimits.data?.limits ?? []
  const orgLimit = rootUnit === undefined
    ? undefined
    : budgetWindows.flatMap(window => {
      const limit = orgLimits.find(entry => entry.targetKind === 'unit'
        && entry.targetId === rootUnit.id
        && entry.window === window
        && entry.hardMicros !== undefined
        && entry.hardMicros > 0)
      if (limit === undefined) return []
      const entry = consumptionByKey.get(`unit:${limit.targetId}:${window}`)
      const spentMicros = entry?.spentMicros ?? 0
      return [{ limit, spentMicros, ratio: spentMicros / (limit.hardMicros as number) }]
    })[0]
  const activeKeys = keys.data?.filter(key => !key.disabled).length

  // Each statement card names its total on the first line and its parts below.
  // A denied or unread endpoint keeps a named state, never a fabricated zero.
  const canReadOrg = can(session.capabilities, 'org:read')
  // A denied or failed read owns its card; a query the session cannot read is
  // disabled and stays pending forever, so it never claims a card (D49).
  const modelsState = failed(virtualModels, virtualModelsState) ?? failed(catalog, catalogState)
  const orgState = canReadOrg ? failed(orgUnits, orgUnitsState) : null
  const keysCardState = can(session.capabilities, 'key:read') ? failed(keys, keysState) : null
  const budgetsCardState = can(session.capabilities, 'budget:read') ? failed(budgetLimits, budgetLimitsState) : null
  const spendCardState = can(session.capabilities, 'budget:read') ? failed(consumption, consumptionState) : null
  const modelCount = catalog.data?.models.length
  const virtualCount = virtualModels.data?.virtualModels.length
  const modelsTotal = modelCount !== undefined && virtualCount !== undefined ? num(modelCount + virtualCount) : '—'
  const modelsLine = t('console.screen.overview.allModelsN', { n: modelsTotal })
  const modelsParts = t('console.screen.overview.modelsModelsVirtualsVirtuals', {
    models: modelCount === undefined ? '—' : num(modelCount),
    virtuals: virtualCount === undefined ? '—' : num(virtualCount),
  })
  const orgTotal = orgUnits.data === undefined ? '—' : num(orgUnits.data.length)
  const orgLine = t('console.screen.overview.organizationN', { n: orgTotal })
  const orgParts = orgUnits.data === undefined
    ? (canReadOrg ? <MissingValue /> : t('console.screen.keys.needsOrgRead'))
    : t('console.screen.overview.unitsInTheOrgTree')
  const keysTotal = keys.data === undefined ? '—' : num(activeKeys ?? 0)
  const keysLine = t('console.screen.overview.apiKeysN', { n: keysTotal })
  const keysParts = keys.data === undefined
    ? t('console.screen.overview.needsKeyRead')
    : t('console.screen.overview.activeActiveOfTotalIssued', { active: num(activeKeys ?? 0), total: num(keys.data.length) })
  const limits = budgetLimits.data?.limits ?? []
  const unitCount = limits.filter(limit => limit.targetKind === 'unit').length
  const tagCount = limits.filter(limit => limit.targetKind === 'budget_tag').length
  const budgetsLine = t('console.screen.overview.budgetsN', { n: budgetLimits.data === undefined ? '—' : num(limits.length) })
  const budgetsParts = budgetLimits.data === undefined
    ? t('console.screen.overview.needsBudgetRead')
    : t('console.screen.overview.orgLevelOrgBudgetTagsTags', { org: num(unitCount), tags: num(tagCount) })

  return (
    <>
      <ScreenHeading id="overview" scope={session.scope} />

      <HeroRegion
        label={t('console.screen.overview.requestPipeline')}
        title={t('console.screen.overview.requestPipeline')}
        notice={refreshNotice ? (
          <div className="refresh-banner" role="status" aria-live="polite">
            <Check size={15} aria-hidden="true" />
            <span>{t('console.screen.overview.everyPanelRefreshedAsFreshAsItsEndpointAllows')}</span>
          </div>
        ) : undefined}
        actions={(
          <div className="hero-actions">
            <BusyButton
              className="btn btn--primary"
              busy={refreshing}
              busyLabel={t('console.common.working')}
              icon={<RefreshCw size={13} aria-hidden="true" />}
              title={t('console.screen.overview.refresh')}
              onClick={refresh}
            >
              {t('console.screen.overview.refresh')}
            </BusyButton>
            <div className="periods" role="group" aria-label={t('console.screen.overview.requestPathTimeWindow')}>
              {PERIODS.map(option => (
                <button
                  className="periods__btn"
                  key={option.id}
                  type="button"
                  aria-pressed={period === option.id}
                  onClick={() => setPeriod(option.id)}
                >
                  {t(option.label)}
                </button>
              ))}
            </div>
          </div>
        )}
        footer={(
          <>
            {hiddenPhases.length > 0 ? <span>{t('console.screen.overview.notWiredAndHiddenPhases', { phases: hiddenPhases.join(', ') })}</span> : null}
            <span className="gate-legend">
              <b className="gate-legend__total">Σ</b> {t('console.screen.overview.total')} ·
              <b className="gate-legend__done">✓ ↳</b> {t('console.screen.overview.processedHit')} ·
              <b className="gate-legend__block">✕</b> {t('console.screen.overview.blockedErrors')} ·
              <b className="gate-legend__warn">⚠</b> {t('console.screen.overview.skipped')} ·
              <b className="gate-legend__error">!</b> {t('console.screen.overview.degraded')}
            </span>
            {telemetry === null ? <span>{t('console.screen.overview.noTelemetryReported')}</span> : null}
          </>
        )}
      >
        {failed(catalog, catalogState) ?? failed(settings, settingsState) ?? (gates === null
          ? (
            <StateBlock
              variant="not_configured"
              title={t('console.screen.overview.gateSettingsAreNotConfigured')}
              body={t('console.screen.overview.theControlPlaneHasNotReportedItsGateSettingsTheVerdictBandsAndSampleGuardComeOnlyFromThatAnswerNoThresholdIsGuessedHere')}
            />
          )
          : <RequestPathLine config={gates} telemetry={telemetry} producerOf={producerOf} onOpen={setSelected} windowFor={windowFor} viewCache={viewCache} viewCompression={viewCompression} t={t} />)}
      </HeroRegion>

      <SectionSpacer />

      <div className="readouts-stack">
      <Readouts>
        {modelsState ?? <Readout lines label={modelsLine} delta={modelsParts} />}
        {orgState ?? <Readout lines label={orgLine} delta={orgParts} />}
        {keysCardState ?? <Readout lines label={keysLine} delta={keysParts} />}
        {budgetsCardState ?? <Readout lines label={budgetsLine} delta={budgetsParts} />}
      </Readouts>
      <Readouts>
        {telemetryState ?? (
          <Readout
            lines
            label={t('console.screen.overview.admittedN', { n: admittedWindow === undefined ? '—' : num(admittedWindow.entered) })}
            delta={t('console.screen.overview.lastPeriod', { period: t(periodLabel) })}
            spark={trend.length > 0 ? <Sparkline points={trend.map(point => point.admitted)} /> : undefined}
          />
        )}
        {telemetryState ?? (
          <Readout
            lines
            label={t('console.screen.overview.refusedN', { n: refusedTotal === 0 && admittedWindow === undefined ? '—' : num(refusedTotal) })}
            delta={t('console.screen.overview.lastPeriod', { period: t(periodLabel) })}
            spark={trend.length > 0 ? <Sparkline points={trend.map(point => point.refused)} /> : undefined}
          />
        )}
        {spendCardState ?? (
          <Readout
            lines
            label={t('console.screen.overview.spendTotalN', {
              n: consumption.data === undefined || periodBasis.length === 0
                ? '—'
                : (periodSpendTotal === 0 && periodSpendRequests === 0 ? t('console.screen.overview.noSettledCost') : spendText(periodSpendTotal)),
            })}
            delta={consumption.data === undefined
              ? t('console.screen.overview.needsBudgetRead')
              : (periodBasis.length === 0
                ? (spendEntries.length === 0 ? t('console.screen.overview.noConsumptionReported') : t('console.screen.overview.noWindowConsumptionReported', { window: periodWindow ?? '—' }))
                : t('console.screen.overview.windowWindowSourceNRequests', { window: periodWindow ?? '—', source: spendSource, n: num(periodSpendRequests) }))}
          />
        )}
        {budgetsCardState ?? orgState ?? spendCardState ?? (
          <Readout
            lines
            label={t('console.screen.overview.orgLimitN', { n: orgLimit === undefined ? t('console.screen.overview.nA') : pct(orgLimit.ratio) })}
            delta={orgLimit === undefined
              ? t('console.screen.overview.noOrgLevelLimitConfigured')
              : t('console.screen.overview.spentOfHardWindow', {
                spent: spendText(orgLimit.spentMicros),
                hard: spendText(orgLimit.limit.hardMicros as number),
                window: orgLimit.limit.window,
              })}
            spark={orgLimit === undefined ? undefined : <Meter used={orgLimit.spentMicros} {...(orgLimit.limit.warnMicros === undefined ? {} : { warn: orgLimit.limit.warnMicros })} hard={orgLimit.limit.hardMicros as number} />}
          />
        )}
      </Readouts>
      </div>

      <SectionSpacer />

      <div className="grid overview-grid">
        <div className="c3">
          <Region contentClassName="section-body"
            title={t('console.screen.spend.title')}
            actions={<Link className="btn btn--primary" to="/$screen" params={{ screen: 'spend' }}><ArrowUpRight size={12} aria-hidden="true" /> {t('console.screen.overview.openSpend')}</Link>}
          >
            {/* A disabled query stays pending forever; only ask for its state
                when the session can actually read it, so a restricted session
                still sees the ledger rows instead of a permanent "Reading…". */}
            {(can(session.capabilities, 'budget:read') ? consumptionState : null)
              ?? usageState
              ?? (
                <DefinitionList items={[
                  [t('console.screen.overview.today'), spendCell(spendBasis, 'daily', spendSource, t, spendText)],
                  [t('console.screen.overview.monthToDate'), spendCell(spendBasis, 'monthly', spendSource, t, spendText)],
                  [t('console.screen.overview.topBudgetTag'), topTagCell(spendEntries, budgetLimits.data?.limits ?? [], budgetLimits.data?.tags ?? [], spendSource, t, spendText)],
                  [t('console.screen.audit.ledgerRows'), <span key="rows">{num(usage.data!.count)}</span>],
                ]} />
              )}
          </Region>
        </div>

        <div className="c3">
          <Region contentClassName="section-body"
            title={t('console.screen.overview.performance')}
          >
            {telemetryState ?? (telemetry === null
              ? (
                <StateBlock
                  variant="not_configured"
                  title={t('console.screen.overview.noProviderTelemetry')}
                  body={t('console.screen.overview.theDataPlaneHasNotReportedItsCountersTheCatalogListsTheConfiguredModelsButAConfiguredModelIsNotAMeasuredOne')}
                />
              )
              : (
                <DefinitionList items={[
                  [t('console.screen.overview.requestP50'), telemetry.latency.p50Ms === null
                    ? <span className="u-muted" key="p50">{t('console.screen.overview.notMeasured')}</span>
                    : <span key="p50">{num(telemetry.latency.p50Ms)} ms</span>],
                  [t('console.screen.overview.observations'), <span key="samples">{num(telemetry.latency.samples)}</span>],
                  [t('console.screen.overview.upstreamFailures'), providerFailures.length === 0
                    ? <Chip key="none" kind="ok">{t('console.screen.overview.0Observed')}</Chip>
                    : <span key="failures">{providerFailures.map(([provider, count]) => `${provider} ${num(count)}`).join(' · ')}</span>],
                ]} />
              ))}
          </Region>
        </div>

        <div className="c3">
          <Region contentClassName="section-body"
            title={t('console.screen.cache.title')}
            actions={<Link className="btn btn--primary" to="/$screen" params={{ screen: 'cache' }}><ArrowUpRight size={12} aria-hidden="true" /> {t('console.screen.overview.openCache')}</Link>}
          >
            {telemetryState ?? (viewCache === undefined || (viewCache.hitRatio === null && viewCache.l1 === undefined)
              ? (
                <StateBlock
                  variant="not_configured"
                  title={t('console.screen.overview.noCacheObservations')}
                  body={t('console.screen.overview.noRequestHasReportedACacheLookupYetAControlThatHasNotRunIsNamedNeverDrawnAsZero')}
                />
              )
              : (
                <DefinitionList items={[
                  [t('console.screen.cache.l0HitRatio'), <span key="ratio">{viewCache.hitRatio === null ? <MissingValue /> : pct(viewCache.hitRatio)}</span>],
                  [t('console.screen.overview.l0HitsMisses'), <span key="counts">{num(viewCache.hits ?? 0)} / {num(viewCache.misses ?? 0)}</span>],
                  [t('console.screen.cache.l1HitRatio'), <span key="l1">{viewCache.l1?.hitRatio == null ? <MissingValue /> : pct(viewCache.l1.hitRatio)}</span>],
                  [t('console.screen.overview.l1HitsMisses'), <span key="l1counts">{num(viewCache.l1?.hits ?? 0)} / {num(viewCache.l1?.misses ?? 0)}</span>],
                  [t('console.screen.overview.totalLookups'), <span key="total">{num(cacheRequestCount(viewCache))}</span>],
                ]} />
              ))}
          </Region>
        </div>

        <div className="c3">
          <Region contentClassName="section-body"
            title={t('console.screen.overview.guardrails')}
            actions={<Link className="btn btn--primary" to="/$screen" params={{ screen: 'egress' }}><ArrowUpRight size={12} aria-hidden="true" /> {t('console.screen.overview.openDecisions')}</Link>}
          >
            {failed(catalog, catalogState) ?? (guardrails === null || guardrails.decided === null ? (
              <StateBlock
                variant="not_configured"
                title={t('console.screen.overview.noGuardrailDecisionsYet')}
                body={t('console.screen.overview.theDataPlaneHasNotReportedADecisionAControlThatHasNotRunIsNamedNeverDrawnAsZero')}
              />
            ) : (
              <DefinitionList items={[
                [t('console.screen.egress.decisions'), num(guardrails.decided)],
                [t('console.screen.overview.blocked'), num(guardrails.blocked ?? 0)],
                [t('console.screen.overview.revised'), num(guardrails.revised ?? 0)],
                [t('console.screen.egress.degraded'), <Chip key="degraded" kind={(guardrails.degraded ?? 0) > 0 ? 'warn' : 'ok'}>{num(guardrails.degraded ?? 0)}</Chip>],
              ]} />
            ))}
          </Region>
        </div>

        <div className="c3">
          <Region contentClassName="section-body" title={t('console.screen.overview.controlPlane')}>
            {settingsState ?? (
              <DefinitionList items={[
                [t('console.screen.org.title'), session.scope.orgId],
                [t('console.screen.overview.listener'), <span key="listener">{settings.data?.host ?? <MissingValue />}:{settings.data?.port ?? <MissingValue />}</span>],
                [t('console.screen.overview.dataDirectory'), <span key="data">{settings.data?.dataDir ?? <MissingValue />}</span>],
                [t('console.common.roles'), session.roles.length > 0 ? session.roles.join(', ') : t('console.screen.overview.bootstrapAdmin')],
              ]} />
            )}
          </Region>
        </div>

        <div className="c3">
          <Region contentClassName="section-body" title={t('console.screen.gatewayBundleConfig.title')}>
            {policyState ?? (
              <DefinitionList items={[
                [t('console.common.version'), <span key="version">{num(policy.data!.version)}</span>],
                [t('console.screen.overview.generation'), <span key="generation">{policy.data!.generation.slice(0, 12)}…</span>],
                [t('console.screen.overview.compiled'), when(policy.data!.compiledAt)],
                [t('console.screen.audit.signature'), <Chip key="signature" kind="ok">{t('console.screen.overview.present')}</Chip>],
              ]} />
            )}
          </Region>
        </div>

        <div className="c3">
          <Region contentClassName="section-body"
            title={t('console.screen.plugins.title')}
            actions={<Link className="btn btn--primary" to="/$screen" params={{ screen: 'plugins' }}><ArrowUpRight size={12} aria-hidden="true" /> {t('console.screen.overview.openPlugins')}</Link>}
          >
            {failed(catalog, catalogState) ?? (plugins === undefined
              ? (
                <StateBlock
                  variant="not_configured"
                  title={t('console.screen.overview.theDataPlaneReportedNoPluginPlan')}
                  body={t('console.screen.overview.theCatalogSnapshotCarriesTheRuntimeSPlanWithoutItTheConsoleRefusesToDrawAPassOrFailCountItDidNotReceive')}
                />
              )
              : (
                <>
                  <DefinitionList items={[
                    [t('console.screen.plugins.title'), <span key="plugins">{num(plugins.length)}</span>],
                    [t('console.screen.overview.phaseHandlers'), <span key="handlers">{num(handlers)}</span>],
                    [t('console.screen.overview.nonBlockingPolicies'), <span key="open">{num(nonBlocking)}</span>],
                    [t('console.screen.overview.failuresCounted'), telemetry === null
                      ? <MissingValue key="counters" />
                      : <span key="counters">{t('console.screen.overview.nContained', { n: num(telemetry.plugins.failures) })}</span>],
                  ]} />
                </>
              ))}
          </Region>
        </div>


      </div>

      {selected !== null ? (
        <GateDrawer
          phase={selected}
          onClose={() => { setSelected(null) }}
          config={gates}
          telemetry={telemetry}
          plugins={plugins}
          view={selectedView}
        />
      ) : null}
    </>
  )
}

/**
 * A spend amount exists only for a window the consumption answer carries.
 * A real zero with zero priced requests is named instead of drawn as currency;
 * the source and request count travel with any figure that is shown.
 */
function spendCell(
  entries: readonly BudgetConsumptionEntry[],
  window: BudgetWindow,
  source: string,
  t: Translate,
  amount: (micros: number) => string = money,
): ReactNode {
  const inWindow = entries.filter(entry => entry.window === window)
  if (inWindow.length === 0) return <MissingValue />
  const spent = inWindow.reduce((sum, entry) => sum + entry.spentMicros, 0)
  const requests = inWindow.reduce((sum, entry) => sum + entry.requests, 0)
  if (spent === 0 && requests === 0) {
    return <span className="u-muted">{t('console.screen.overview.noSettledCost0RequestsPriced')}</span>
  }
  return <span >{t('console.screen.overview.amountNRequestsSource', { amount: amount(spent), n: num(requests), source })}</span>
}

/** The largest budget tag, with its share of a configured hard limit when one was reported. */
function topTagCell(
  entries: readonly BudgetConsumptionEntry[],
  limits: readonly BudgetLimit[],
  budgetTags: readonly BudgetTag[],
  source: string,
  t: Translate,
  amount: (micros: number) => string = money,
): ReactNode {
  const tags = entries.filter(entry => entry.targetKind === 'budget_tag')
  const top = tags.slice().sort((left, right) => right.spentMicros - left.spentMicros)[0]
  if (top === undefined) return <MissingValue />
  const label = budgetTagDisplayName(top.targetId, budgetTags)
  if (top.spentMicros === 0 && top.requests === 0) {
    return <span >{t('console.screen.overview.idNoSettledCost', { id: label })}</span>
  }
  const limit = limits.find(entry =>
    entry.targetKind === top.targetKind && entry.targetId === top.targetId
    && entry.window === top.window && entry.hardMicros !== undefined && entry.hardMicros > 0)
  const share = limit?.hardMicros === undefined ? null : top.spentMicros / limit.hardMicros
  return (
    <span >
      {label} · {amount(top.spentMicros)}
      {share === null
        ? <> · {t('console.screen.overview.nRequestsSource', { n: num(top.requests), source })}</>
        : <> · {t('console.screen.overview.pctOfWindowLimit', { pct: pct(share), window: top.window })}</>}
    </span>
  )
}

/**
 * The one surface that earns the hero treatment (V4): the tinted well sits
 * directly behind the gate line. Mirrors `Region` field for field; the class is
 * local because this is the only region that needs it and the shared primitive
 * stays untouched for every other screen.
 */
function HeroRegion({ label, title, question, actions, notice, footer, children }: {
  /** The section's accessible name. */
  readonly label: string
  /** The visible heading; a section whose content names it leaves this out. */
  readonly title?: string
  readonly question?: string
  readonly actions?: ReactNode
  /** A transient notice overlaid on the head row. */
  readonly notice?: ReactNode
  readonly footer?: ReactNode
  readonly children: ReactNode
}): ReactNode {
  return (
    <section className="region region--hero" aria-label={label}>
      <div className="region__head">
        {title !== undefined ? <h2 className="region__title">{title}</h2> : null}
        {question !== undefined ? <span className="region__q">{question}</span> : null}
        <span className="region__spacer" />
        {actions}
        {notice}
      </div>
      <div className="region__body region__body--flush">{children}</div>
      {footer !== undefined ? <div className="region__foot region__foot--hero">{footer}</div> : null}
    </section>
  )
}

/**
 * The request-path gate line. Split out so it is only constructed once the
 * control plane's four numbers have arrived; when they have not, Overview
 * renders the named not_configured state instead.
 */
function RequestPathLine({ config, telemetry, producerOf, onOpen, windowFor, viewCache, viewCompression, t }: {
  readonly config: GateLineConfig
  readonly telemetry: DataPlaneTelemetry | null
  readonly producerOf: (phase: Phase) => 'present' | 'disabled' | 'absent'
  readonly onOpen: (phase: Phase) => void
  readonly windowFor: (phase: Phase) => PhaseWindow | undefined
  readonly viewCache: CacheTelemetry | undefined
  readonly viewCompression: CompressionTelemetry | undefined
  readonly t: Translate
}): ReactNode {
  const viewOf = (phase: Phase) => {
    const window = windowFor(phase)
    const windowSampled = GATE_PHASES.some(candidate => (windowFor(candidate)?.entered ?? 0) >= config.minSamples)
      || kpisSampled(viewCache, viewCompression, config.minSamples)
    return gateView({
      phase, producer: producerOf(phase), telemetry, config, windowSampled,
      windowCache: viewCache, windowCompression: viewCompression,
      allowDefaultWindow: telemetry?.windows === undefined,
      ...(window === undefined ? {} : { window }),
    })
  }

  const drawn = gateLine().flatMap((entry): GateLineEntry[] => {
    if (entry.kind === 'phase') return isUnwired(producerOf(entry.phase)) ? [] : [entry]
    const phases = entry.cluster.phases.filter(phase => !isUnwired(producerOf(phase)))
    return phases.length === 0
      ? []
      : [{ kind: 'cluster', cluster: { ...entry.cluster, phases } }]
  })

  // Two rows, cut at the dispatch leg. If the band was hidden entirely, every
  // phase stays on the first row rather than losing its last node to slice(-1).
  const dispatchAt = drawn.findIndex(entry => entry.kind === 'cluster' && entry.cluster.id === 'dispatch')
  const split = dispatchAt < 0 ? drawn.length : dispatchAt
  const firstRow = drawn.slice(0, split)
  const secondRow = drawn.slice(split)
  const renderEntry = (entry: GateLineEntry): ReactNode => entry.kind === 'phase'
    ? gate(entry.phase)
    : (
      <div
        className="gateline__band"
        key={`band-${entry.cluster.id}`}
        role="group"
        aria-label={t('console.screen.overview.clusterPhases', { cluster: t(entry.cluster.titleKey), phases: entry.cluster.phases.join(', ') })}
      >
        {/* Visible caption, not a tooltip; the group's own label names the
            steps for a screen reader. */}
        <div className="gateline__band__label" aria-hidden="true">{t(entry.cluster.titleKey)}</div>
        <div className="gateline__band__nodes">{entry.cluster.phases.map(phase => gate(phase))}</div>
      </div>
    )

  /**
   * One node: label, verdict icon, rate, then its tally bubbles.
   *
   * A band wraps three of these; it never replaces them, so every phase keeps
   * its own verdict, its own tallies, and its own accessible name. Every tally
   * carries a glyph and an accessible name — colour is never the only cue.
   */
  const gate = (phase: Phase): ReactNode => {
    // The compressor title names its token savings; every other node names
    // its verdict. Unwired phases never reach this function.
    const view = viewOf(phase)
    const compression = phase === 'compress' && producerOf(phase) === 'present' ? viewCompression : undefined
    const title = compression !== undefined
      ? t('console.screen.overview.phaseStatusBeforeAfterTok', {
        phase, status: view.status,
        before: num(compression.tokensBefore), after: num(compression.tokensAfter),
      })
      : t('console.screen.overview.phaseStatus', { phase, status: view.status })
    // A node is an activation target: pointer, Enter and Space all open the
    // explanation. The accessible name names the phase and the action, so the
    // signature visual is no longer a dead end for a keyboard reader.
    const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (event.target !== event.currentTarget) return
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(phase) }
    }
    return (
      <div
        className={`gate gate--${view.health}`}
        key={phase}
        title={title}
        role="button"
        tabIndex={0}
        aria-label={t('console.screen.overview.explainPhaseStatus', { phase, status: view.status })}
        onClick={() => onOpen(phase)}
        onKeyDown={onKeyDown}
      >
        <div className="gate__name">{phase}</div>
        <span
          className={`gate__icon gate__icon--${view.health}`}
          role="img"
          aria-label={gateAria(view)}
        />
        <div className={`gate__rate${view.health === 'insufficient' || view.health === 'unreported' || view.health === 'absent' || view.health === 'disabled' ? ' gate__rate--muted' : ''}`}>
          {view.rate === null ? <MissingValue /> : formatRate(view.rate)}
        </div>
        {view.tallies.length > 0
          ? (
            <div className="gate__tallies">
              {view.tallies.map((row, index) => (
                <div className="tally" key={index}>
                  {row.map(item => (
                    <span
                      className={`bubble bubble--${item.kind}`}
                      key={`${item.kind}-${item.glyph}`}
                      role="img"
                      title={item.label}
                      aria-label={item.label}
                    >
                      <span className="bubble__k" aria-hidden="true">{item.glyph}</span>
                      {formatTally(item.value)}
                    </span>
                  ))}
                </div>
              ))}
            </div>
          )
          : <div className="gate__meta">{view.refused === null ? <MissingValue /> : t('console.screen.overview.nRefused', { n: num(view.refused) })}</div>}
      </div>
    )
  }

  return (
    <div className="gateline">
      <div className="gateline__rows">
        <div className="gateline__track">{firstRow.map(renderEntry)}</div>
        {secondRow.length > 0 ? <div className="gateline__track">{secondRow.map(renderEntry)}</div> : null}
      </div>
    </div>
  )
}
