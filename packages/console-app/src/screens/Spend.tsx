/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, LockKeyhole } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { can } from '../lib/manifest.ts'
import {
  closePeriod,
  getStatement,
  getStatementFocus,
  getStatementPdf,
  getStatementXlsx,
  listStatements,
  spendBreakdown,
} from '../lib/api.ts'
import type { AllocationPolicy, SpendBreakdownRow, Statement, StatementLine, StatementSummary, TelemetryPeriod } from '../lib/api.ts'
import { money, num, when } from '../lib/format.ts'
import { BUDGET_TAG_NOTE, statementTags } from '../lib/budget-tags.ts'
import { displayPath } from '../lib/org-path.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Tag } from '../components/ui/Chip.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { PulseStrip } from '../components/ui/PulseStrip.tsx'
import { FilterChip } from '../components/ui/FilterChip.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { RowChevron } from '../components/ui/RowChevron.tsx'

const POLICIES: readonly AllocationPolicy[] = ['direct', 'budget-tag', 'weighted-token-share', 'equal-split', 'headcount-share']
type StatementColumn = 'period' | 'policy' | 'policyVersion' | 'closed'
type BreakdownColumn = 'name' | 'requests' | 'cost' | 'inputTokens' | 'outputTokens'
type LineColumn = 'pathTag' | 'tags' | 'cost' | 'requests' | 'unpriced'

/** One comparator for every scalar column on these tables. */
function sortedBy<T, C extends string>(
  rows: readonly T[],
  sort: SortState<C> | null,
  valueOf: (row: T, column: C) => string | number,
  idOf: (row: T) => string,
): readonly T[] {
  if (sort === null) return rows
  const { column, dir } = sort
  const factor = dir === 'asc' ? 1 : -1
  return [...rows].sort((left, right) => (
    String(valueOf(left, column)).localeCompare(String(valueOf(right, column)), undefined, { numeric: true, sensitivity: 'base' })
    || idOf(left).localeCompare(idOf(right))
  ) * factor)
}

/** The same five durations Overview offers, kept field-for-field. */
const PERIODS: readonly { readonly id: TelemetryPeriod; readonly label: string }[] = [
  { id: '1m', label: 'console.common.1Min' },
  { id: '5m', label: 'console.common.5Min' },
  { id: '1h', label: 'console.common.1Hr' },
  { id: '1d', label: 'console.common.1Day' },
  { id: '1w', label: 'console.common.1Week' },
]

/** The Spend screen: statements, close, exports, reconciliation. */
export function Spend(): ReactNode {
  const session = useSession()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const { t } = useUiLocale()
  const [selected, setSelected] = useState<StatementSummary | null>(null)
  const [closeOpen, setCloseOpen] = useState(false)
  const [exporting, setExporting] = useState<string | null>(null)
  // A pulse bucket narrows the statements already loaded; it never fetches a
  // second truth. Clearing it restores the full list.
  const [window, setWindow] = useState<{ from: string; to: string } | null>(null)
  // The Actual spend duration is its own state: changing it refetches the
  // breakdown, while the statement pulse above only filters what is loaded.
  const [period, setPeriod] = useState<TelemetryPeriod>('5m')

  const canClose = can(session.capabilities, 'usage:write')
  const breakdown = useQuery({
    queryKey: ['spend', 'breakdown', period],
    queryFn: () => spendBreakdown(period),
  })
  const statements = useQuery({ queryKey: ['statements'], queryFn: ({ signal }) => listStatements(signal) })
  const detail = useQuery({
    queryKey: ['statement', selected?.id ?? ''],
    queryFn: ({ signal }) => getStatement(selected!.id, signal),
    enabled: selected !== null,
  })

  const allStatements = statements.data ?? []
  const shown = window === null
    ? allStatements
    : allStatements.filter(statement => statement.closedAt >= window.from && statement.closedAt < window.to)
  const [statementSort, setStatementSort] = useState<SortState<StatementColumn> | null>(null)
  const sortedStatements = useMemo(() => sortedBy(shown, statementSort, (statement, column) => {
    switch (column) {
      case 'period': return statement.period
      case 'policy': return statement.policy
      case 'policyVersion': return statement.policyVersion
      case 'closed': return statement.closedAt
    }
  }, statement => statement.id), [shown, statementSort])
  const { rows: statementRows, pager: statementPager } = usePagedRows(sortedStatements.map(statement => statement.id).join(','), sortedStatements)

  const close = useMutation({
    mutationFn: closePeriod,
    onSuccess: () => {
      setCloseOpen(false)
      void queryClient.invalidateQueries({ queryKey: ['statements'] })
      toast(t('console.screen.spend.periodClosedTheStatementIsImmutable'), 'ok')
    },
    onError: error => toast(error.message, 'danger'),
  })

  const exportAs = async (kind: 'FOCUS' | 'XLSX' | 'PDF'): Promise<void> => {
    if (selected === null) return
    setExporting(kind)
    try {
      if (kind === 'FOCUS') {
        const { csv } = await getStatementFocus(selected.id)
        download(`chargeback-${selected.period}.csv`, new Blob([csv], { type: 'text/csv' }))
      } else {
        const result = kind === 'XLSX' ? await getStatementXlsx(selected.id) : await getStatementPdf(selected.id)
        const bytes = Uint8Array.from(atob(result.base64), character => character.charCodeAt(0))
        download(result.filename, new Blob([bytes], { type: kind === 'XLSX' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf' }))
      }
      toast(t('console.screen.spend.kindExportGeneratedFromTheClosedStatement', { kind }))
    } catch (error) {
      toast(error instanceof Error ? error.message : t('console.screen.audit.theExportFailed'), 'danger')
    } finally {
      setExporting(null)
    }
  }

  const breakdownWindow = breakdown.data?.window ?? period
  const breakdownAt = breakdown.data === undefined
    ? t('console.component.querystate.readingSubject', { subject: 'the actual spend breakdown' })
    : when(breakdown.data.computedAt, 'second')

  return (
    <>
      <ScreenHeading id="spend" scope={session.scope} />

      <Region
        title={t('console.screen.spend.actualSpend')}
        actions={(
          <div className="periods" role="group" aria-label={t('console.screen.spend.actualSpendTimeWindow')}>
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
        )}
        footer={(
          <>
            <span>{t('console.screen.spend.windowWindowComputedAtAt', { window: breakdownWindow, at: breakdownAt })}</span>
            <span>{t('console.screen.spend.settledLedgerRowsOnlyNotLiveReservations')}</span>
            <span>{t(BUDGET_TAG_NOTE)}</span>
            <span>{t('console.screen.spend.budgetTagRowsOverlapARequestWithNTagsIsCountedInEach')}</span>
          </>
        )}
      >
        {queryState(breakdown, { subject: 'the actual spend breakdown', capability: 'usage:read' }) ?? (
          <div className="stack">
            <SpendBreakdownSection title={t('console.screen.spend.orgUnitSpend')} column="Unit" rows={breakdown.data!.orgUnits} window={breakdownWindow} />
            <SpendBreakdownSection title={t('console.screen.spend.budgetTagSpend')} column="Tag" rows={breakdown.data!.budgetTags} window={breakdownWindow} />
            <SpendBreakdownSection title={t('console.screen.spend.apiKeySpend')} column="API key" rows={breakdown.data!.apiKeys} window={breakdownWindow} />
            <SpendBreakdownSection title={t('console.screen.spend.modelSpend')} column="Model" rows={breakdown.data!.models} window={breakdownWindow} />
          </div>
        )}
      </Region>

      <Region
        title={t('console.screen.spend.statements')}
        flush
        actions={(
          <button className="btn btn--primary" type="button" disabled={!canClose} title={canClose ? t('console.screen.spend.closeAPeriod') : t('console.screen.spend.needsUsageWrite')} onClick={() => setCloseOpen(true)}><LockKeyhole size={12} aria-hidden="true" /> {t('console.screen.spend.closePeriod')}</button>
        )}
        footer={<><span>{t('console.screen.spend.aClosedPeriodIsImmutable')}</span><span>{t('console.screen.spend.theCloseReconcilesTheStatementToTheLedgerByConstruction')}</span></>}
      >
        {queryState(statements, { subject: 'the statements', capability: 'usage:read' }) ?? (
          allStatements.length === 0
            ? <StateBlock variant="empty" title={t('console.screen.spend.noPeriodHasBeenClosed')} body={t('console.screen.spend.aStatementIsProducedByACloseOverTheLedgerCloseAMonthToCreateTheFirstOne')} />
            : (
              <>
                <PulseStrip
                  rows={allStatements.map(statement => ({ at: statement.closedAt }))}
                  onPick={(from, to) => setWindow({ from, to })}
                  source={t('console.screen.spend.theStatementsCurrentlyLoadedByCloseTime')}
                  hint={t('console.screen.spend.pickABucketToShowStatementsClosedInThatWindow')}
                />
                {window === null ? null : (
                  <div className="filterbar">
                    <FilterChip label={t('console.screen.spend.closedFromTo', { from: when(window.from), to: when(window.to) })} onRemove={() => setWindow(null)} />
                  </div>
                )}
                {shown.length === 0
                  ? <StateBlock variant="empty" title={t('console.screen.spend.noStatementInThatWindow')} body={t('console.screen.spend.noStatementWasClosedBetweenThoseTwoTimesClearTheFilterToSeeAllStatements')} />
                  : (
                    <>
                    <table className="tbl">
                      <caption className="visually-hidden">{t('console.screen.spend.statements')}</caption>
                      <thead><tr>
                        <SortHeader label={t('console.screen.spend.period')} column="period" sort={statementSort} onSort={column => setStatementSort(current => toggleSort(current, column))} />
                        <SortHeader label={t('console.screen.spend.policy')} column="policy" sort={statementSort} onSort={column => setStatementSort(current => toggleSort(current, column))} />
                        <SortHeader label={t('console.screen.spend.policyVersion')} column="policyVersion" sort={statementSort} onSort={column => setStatementSort(current => toggleSort(current, column))} />
                        <SortHeader label={t('console.screen.spend.closed')} column="closed" sort={statementSort} onSort={column => setStatementSort(current => toggleSort(current, column))} />
                        <th scope="col" />
                      </tr></thead>
                      <tbody>
                        {statementRows.map(statement => (
                          <tr
                            key={statement.id}
                            className="rowlink"
                            tabIndex={0}
                            aria-label={t('console.screen.spend.statementPeriodPolicyClosedClosed', { period: statement.period, policy: statement.policy, closed: when(statement.closedAt) })}
                            onClick={() => setSelected(statement)}
                            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(statement) } }}
                          >
                            <td><span className="u-mono">{statement.period}</span></td>
                            <td>{statement.policy}</td>
                            <td className="u-mono">{statement.policyVersion}</td>
                            <td className="u-mono">{when(statement.closedAt)}</td>
                            <td className="actions"><RowChevron /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {statementRows.length > 0 ? statementPager : null}
                    </>
                  )}
              </>
            )
        )}
      </Region>

      <Dialog
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={t('console.screen.spend.statementPeriod', { period: selected?.period ?? '' })}
        variant="drawer"
        footer={selected === null ? null : (
          <>
            <button className="btn" type="button" onClick={() => setSelected(null)}>{t('console.common.close')}</button>
            <button className="btn" type="button" disabled={exporting !== null} onClick={() => { void exportAs('FOCUS') }}>{exporting === 'FOCUS' ? t('console.screen.spend.exporting') : 'FOCUS'}</button>
            <button className="btn" type="button" disabled={exporting !== null} onClick={() => { void exportAs('XLSX') }}>{exporting === 'XLSX' ? t('console.screen.spend.exporting') : 'XLSX'}</button>
            <button className="btn" type="button" disabled={exporting !== null} onClick={() => { void exportAs('PDF') }}>{exporting === 'PDF' ? t('console.screen.spend.exporting') : 'PDF'}</button>
          </>
        )}
      >
        {selected === null ? null : queryState(detail, { subject: 'the statement', capability: 'usage:read' }) ?? <StatementDetail statement={detail.data!} />}
      </Dialog>

      <ClosePeriodDialog
        open={closeOpen}
        busy={close.isPending}
        onClose={() => setCloseOpen(false)}
        onClosePeriod={input => close.mutate(input)}
      />
    </>
  )
}

/** One dimension of actual spend: a named table or an honest empty state. */
function SpendBreakdownSection({ title, column, rows, window }: {
  readonly title: string
  readonly column: string
  readonly rows: readonly SpendBreakdownRow[]
  readonly window: TelemetryPeriod
}): ReactNode {
  const { t } = useUiLocale()
  return (
    <Region title={title} flush>
      {rows.length === 0
        ? (
          <StateBlock
            variant="empty"
            title={t('console.screen.spend.noTitleInThisWindow', { title: title.toLowerCase() })}
            body={t('console.screen.spend.noSettledLedgerRowInThisWindowCarriedThisDimensionAWindowWithoutRowsIsNamedNeverDrawnAsAZeroCostTable')}
          />
        )
        : <SpendBreakdownTable rows={rows} column={column} signature={`${window}:${column}:${rows.map(row => row.id).join('|')}`} />}
    </Region>
  )
}

/** The shared ten-row pager over one breakdown dimension. */
function SpendBreakdownTable({ rows, column, signature }: {
  readonly rows: readonly SpendBreakdownRow[]
  readonly column: string
  readonly signature: string
}): ReactNode {
  const { t } = useUiLocale()
  const [sort, setSort] = useState<SortState<BreakdownColumn> | null>(null)
  const ordered = useMemo(() => sortedBy(rows, sort, (row, col) => {
    switch (col) {
      case 'name': return row.name?.trim() ? row.name : 'unnamed'
      case 'requests': return row.requests
      case 'cost': return row.costMicros
      case 'inputTokens': return row.inputTokens
      case 'outputTokens': return row.outputTokens
    }
  }, row => row.id), [rows, sort])
  const { rows: visible, pager } = usePagedRows(`${signature}:${sort?.column ?? ''}:${sort?.dir ?? ''}`, ordered)
  return (
    <>
      <table className="tbl">
        <caption className="visually-hidden">{t(column)}</caption>
        <thead><tr>
          <SortHeader label={t(column)} column="name" sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.spend.requests')} column="requests" numeric sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.spend.cost')} column="cost" numeric sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.spend.inputTokens')} column="inputTokens" numeric sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.spend.outputTokens')} column="outputTokens" numeric sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
        </tr></thead>
        <tbody>
          {visible.map(row => (
            <tr key={row.id}>
              <td>
                {/* `name` is the API's display value; `id` is only a React
                    key. Only an absent or blank name is unnamed, and a path
                    is rendered through the shared name-only helper so no UUID
                    leaks into a label. */}
                <span>{row.name?.trim() ? row.name : 'unnamed'}</span>
                {row.path !== undefined && row.path.length > 0
                  ? <span className="u-label u-muted" style={{ display: 'block' }}>{displayPath(row.path)}</span>
                  : null}
              </td>
              <td className="num">{num(row.requests)}</td>
              <td className="num">{money(row.costMicros)}</td>
              <td className="num">{num(row.inputTokens)}</td>
              <td className="num">{num(row.outputTokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {visible.length > 0 ? pager : null}
    </>
  )
}

/** A close-time label, falling back from a raw path to its display form. */
function statementLineLabel(line: StatementLine): string {
  if (line.displayName !== undefined && line.displayName.length > 0) return line.displayName
  if (line.path !== undefined && line.path.length > 0) {
    const resolved = displayPath(line.path)
    if (resolved.length > 0) return resolved
  }
  const tags = statementTags(line)
  return tags.length === 0 ? 'unattributed' : tags.map(tag => tag.name ?? tag.id).join(', ')
}

function StatementDetail({ statement }: { readonly statement: Statement }): ReactNode {
  const { t } = useUiLocale()
  const [sort, setSort] = useState<SortState<LineColumn> | null>(null)
  const lines = useMemo(() => sortedBy(statement.lines.map((line, index) => ({ line, index })), sort, (entry, col) => {
    switch (col) {
      case 'pathTag': return statementLineLabel(entry.line)
      case 'tags': return statementTags(entry.line).map(tag => tag.name ?? tag.id).join(', ')
      case 'cost': return entry.line.costMicros
      case 'requests': return entry.line.requests
      case 'unpriced': return entry.line.unpricedRequests
    }
  }, entry => String(entry.index)), [statement.lines, sort])
  return (
    <>
      <DefinitionList items={[
        [t('console.screen.spend.period'), statement.period],
        [t('console.screen.spend.timezone'), statement.timezone],
        [t('console.screen.spend.policy'), <span key="policy">{statement.policy} <span className="u-label">v{statement.policyVersion}</span></span>],
        [t('console.screen.spend.closed'), when(statement.closedAt)],
        [t('console.screen.spend.currency'), statement.currency],
        [t('console.screen.spend.requests'), num(statement.totals.requests)],
        [t('console.screen.spend.cost'), money(statement.totals.costMicros)],
        [t('console.screen.spend.unpricedRequests'), num(statement.totals.unpricedRequests)],
      ]} />
      <SectionSpacer />
      <h3 className="region__title">{t('console.screen.spend.lines')}</h3>
      <table className="tbl">
        <caption className="visually-hidden">{t('console.screen.spend.lines')}</caption>
        <thead><tr>
          <SortHeader label={t('console.screen.spend.pathTag')} column="pathTag" sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.keys.budgetTags')} column="tags" sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.spend.cost')} column="cost" numeric sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.spend.requests')} column="requests" numeric sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
          <SortHeader label={t('console.screen.spend.unpriced')} column="unpriced" numeric sort={sort} onSort={col => setSort(current => toggleSort(current, col))} />
        </tr></thead>
        <tbody>
          {lines.map(({ line, index }) => {
            const tags = statementTags(line)
            return (
              <tr key={`${line.path ?? line.budgetTagId ?? 'line'}-${index}`}>
                <td>{statementLineLabel(line)}</td>
                <td>{tags.length === 0
                  ? <MissingValue />
                  : tags.map(tag => <Tag key={tag.id}>{tag.name ?? tag.id}</Tag>)}</td>
                <td className="num">{money(line.costMicros)}</td>
                <td className="num">{num(line.requests)}</td>
                <td className="num">{num(line.unpricedRequests)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <Callout variant="ok" title={t('console.screen.spend.theExportEqualsTheScreen')} spaced>
        <AlertTriangle aria-hidden="true" />
        {t('console.screen.spend.focusXlsxAndPdfAreGeneratedFromTheClosedStatementSoEveryFigureInAFileEqualsTheFigureAboveTheScreenAndTheExportsCannotDisagree')}
      </Callout>
    </>
  )
}

function ClosePeriodDialog({ open, busy, onClose, onClosePeriod }: {
  readonly open: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onClosePeriod: (input: { period: string; policy: AllocationPolicy; policyVersion: string }) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [period, setPeriod] = useState(previousMonth())
  const [policy, setPolicy] = useState<AllocationPolicy>('direct')
  const [version, setVersion] = useState('1')
  useEffect(() => { if (open) { setPeriod(previousMonth()); setPolicy('direct'); setVersion('1') } }, [open])
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.spend.closePeriod')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--danger" type="button" disabled={busy || !/^\d{4}-\d{2}$/.test(period)} onClick={() => onClosePeriod({ period, policy, policyVersion: version })}>{busy ? t('console.screen.spend.closing') : t('console.screen.spend.closePeriod')}</button>
        </>
      )}
    >
      <Callout variant="warn" style={{ marginBottom: 'var(--afd-s4)' }}>
        <div className="callout__title">{t('console.screen.spend.aClosedPeriodIsImmutable2')}</div>
        {t('console.screen.spend.theStatementIsStampedWithTheAllocationPolicyAndItsVersionItCannotBeReOpenedOrEditedOnlyReDerived')}
      </Callout>
      <div className="formgrid">
        <div className="field"><label htmlFor="period">{t('console.screen.spend.period')}</label><input className="input input--mono" id="period" value={period} onChange={event => setPeriod(event.target.value)} placeholder="2026-10" /></div>
        <div className="field"><label htmlFor="policyVersion">{t('console.screen.spend.policyVersion')}</label><input className="input input--mono" id="policyVersion" value={version} onChange={event => setVersion(event.target.value)} /></div>
        <div className="field full">
          <label htmlFor="policy">{t('console.screen.spend.allocationPolicy')}</label>
          <select className="input" id="policy" value={policy} onChange={event => setPolicy(event.target.value as AllocationPolicy)}>
            {POLICIES.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </div>
      </div>
    </Dialog>
  )
}

function previousMonth(): string {
  const now = new Date()
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

function download(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}
