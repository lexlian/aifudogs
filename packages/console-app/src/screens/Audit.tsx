/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { AlertTriangle, Copy, Download, RefreshCw, ScanSearch, ShieldCheck, X } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { can } from '../lib/manifest.ts'
import { searchFor, useScreenSearch } from '../router.tsx'
import type { ScreenSearch } from '../router.tsx'
import { translate } from '../lib/translate.ts'
import { ApiError, exportAuditPack, getUsage, queryAudit, verifyAudit } from '../lib/api.ts'
import type { AuditEntry, AuditPackInput, AuditVerification } from '../lib/api.ts'
import { bytes, num, when } from '../lib/format.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { BusyButton } from '../components/ui/BusyButton.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'

const VERIFY_ACTION = 'audit:verify:audit'
type HistoryColumn = 'when' | 'result'
type TrailColumn = 'when' | 'actor' | 'action' | 'target' | 'outcome'
const TRAIL_LIMITS = [10, 25, 50, 100, 200] as const

/** The filter form staged by the operator, seeded from the searched URL. */
interface TrailForm {
  readonly q: string
  readonly actor: string
  readonly target: string
  readonly since: string
  readonly limit: number
}

/**
 * TanStack parses `?limit=25` into a number; `ScreenSearch` is strings.
 * Normalize so a deep link and a submitted form are the same URL state.
 */
function normalizeSearch(raw: ScreenSearch): ScreenSearch {
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value !== undefined && value !== null) next[key] = String(value)
  }
  return next as ScreenSearch
}

/** A `datetime-local` value for an ISO instant, in the operator's timezone. */
function localInput(iso: string | undefined): string {
  if (iso === undefined || iso.length === 0) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** The ISO instant for a `datetime-local` value, or `undefined`. */
function isoOf(value: string): string | undefined {
  if (value.length === 0) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function seedTrailForm(search: ScreenSearch): TrailForm {
  return {
    q: search.q ?? '',
    actor: search.actor ?? '',
    target: search.target ?? '',
    since: localInput(search.since),
    limit: Number(search.limit ?? '10') || 10,
  }
}

/** Whether the URL names a trail search (anything but a bare mount). */
function trailSearched(search: ScreenSearch): boolean {
  return [search.q, search.actor, search.target, search.since, search.limit]
    .some(value => value !== undefined && value.length > 0)
}

/** The fields a free-text keyword looks at in the loaded trail rows. */
function keywordFields(entry: AuditEntry): readonly string[] {
  return [entry.actor, entry.action, entry.target, entry.scope, entry.requestId, entry.outcome, entry.at, entry.payload]
}

/** The compact result persisted with each verification in the admin trail. */
interface RecordedCheck {
  readonly valid?: boolean
  readonly integrity?: 'verified' | 'broken' | 'unknown'
  readonly truncation?: 'none' | 'detected' | 'unknown'
  readonly headSeq?: number | null
  readonly reason?: string
  readonly diagnostic?: boolean
}

function recordedCheck(entry: AuditEntry): RecordedCheck | null {
  try {
    const parsed = JSON.parse(entry.payload) as RecordedCheck
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/** One fact, one label: the chip and the sort key cannot drift apart. */
interface RecordedResultValue {
  readonly label: string
  readonly kind: 'danger' | 'mute' | 'ok' | 'warn'
}

function recordedResult(entry: AuditEntry): RecordedResultValue {
  if (entry.outcome === 'error') return { label: 'failed', kind: 'danger' }
  const check = recordedCheck(entry)
  if (check === null || typeof check.valid !== 'boolean') return { label: 'result not recorded', kind: 'mute' }
  if (check.diagnostic === true) return { label: 'diagnostic', kind: 'mute' }
  if (check.valid) return { label: 'verified', kind: 'ok' }
  if (check.reason === 'no-witness') return { label: 'not verified (no witness)', kind: 'warn' }
  if (check.reason === 'unauthenticated-anchor') return { label: 'not verified (unauthenticated pin)', kind: 'warn' }
  if (check.reason === undefined && check.integrity === 'verified') return { label: 'not verified (no anchor)', kind: 'warn' }
  return { label: 'not valid', kind: 'danger' }
}

function RecordedResult({ entry }: { readonly entry: AuditEntry }): ReactNode {
  const result = recordedResult(entry)
  return <Chip kind={result.kind}>{result.label}</Chip>
}

/** Client-side sorting over the rows the control plane already returned. */
function compareText(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true })
}

function sortHistory(entries: readonly AuditEntry[], sort: SortState<HistoryColumn> | null): readonly AuditEntry[] {
  if (sort === null) return entries
  const direction = sort.dir === 'asc' ? 1 : -1
  return [...entries].sort((a, b) => direction * compareText(
    sort.column === 'when' ? a.at : recordedResult(a).label,
    sort.column === 'when' ? b.at : recordedResult(b).label,
  ))
}

function sortTrail(entries: readonly AuditEntry[], sort: SortState<TrailColumn> | null): readonly AuditEntry[] {
  if (sort === null) return entries
  const direction = sort.dir === 'asc' ? 1 : -1
  return [...entries].sort((a, b) => direction * compareText(
    sort.column === 'when' ? a.at : a[sort.column],
    sort.column === 'when' ? b.at : b[sort.column],
  ))
}

function download(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

function csvCell(value: string | number): string {
  const text = String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function downloadHistory(entries: readonly AuditEntry[]): void {
  const header = [
    translate('console.screen.audit.when'),
    translate('console.screen.audit.result'),
    translate('console.common.reason'),
    translate('console.screen.audit.integrity'),
    translate('console.screen.audit.truncation'),
    translate('console.screen.audit.headSeq'),
  ]
  const rows = entries.map(entry => {
    const check = recordedCheck(entry) ?? {}
    return [
      entry.at,
      entry.outcome === 'error' ? 'failed' : (check.valid === true ? 'verified' : (check.reason ?? 'not valid')),
      check.reason ?? '',
      check.integrity ?? '',
      check.truncation ?? '',
      check.headSeq ?? '',
    ]
  })
  const csv = [header, ...rows].map(row => row.map(csvCell).join(',')).join('\n')
  download('audit-verification-history.csv', new Blob([csv], { type: 'text/csv' }))
}

/**
 * The Audit screen: a usage ledger readout above a recorded inference chain.
 *
 * The ledger section shows what the source actually holds — rows of counts and
 * cost with their request-time bounds. The chain section carries a check action,
 * a verifiable pack export and the checks already recorded in the admin trail.
 */
export function Audit(): ReactNode {
  const session = useSession()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const { t } = useUiLocale()
  const navigate = useNavigate()
  const search = normalizeSearch(useScreenSearch())
  const canVerify = can(session.capabilities, 'audit:verify')
  const canReadUsage = can(session.capabilities, 'usage:read')
  const canReadAudit = can(session.capabilities, 'audit:read')
  const [verification, setVerification] = useState<{ result: AuditVerification; at: string } | null>(null)
  const [pinnedResult, setPinnedResult] = useState<AuditVerification | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [pinnedOpen, setPinnedOpen] = useState(false)
  const [trailForm, setTrailForm] = useState<TrailForm>(() => seedTrailForm(search))
  const [trailError, setTrailError] = useState<string | undefined>(undefined)
  const [historySort, setHistorySort] = useState<SortState<HistoryColumn> | null>(null)
  const [trailSort, setTrailSort] = useState<SortState<TrailColumn> | null>(null)
  const view = useRef<string | undefined>(undefined)
  if (view.current === undefined) view.current = `view_${crypto.randomUUID()}`

  const verify = useMutation({
    mutationFn: () => verifyAudit(),
    onSuccess: result => {
      setVerification({ result, at: new Date().toISOString() })
      void queryClient.invalidateQueries({ queryKey: ['audit', 'verification-history'] })
    },
  })

  const pinned = useMutation({
    mutationFn: (head: { seq: number; hash: string }) => verifyAudit({ expectedHead: head }),
    onSuccess: result => {
      setPinnedResult(result)
      void queryClient.invalidateQueries({ queryKey: ['audit', 'verification-history'] })
      setPinnedOpen(false)
    },
    onError: error => toast(error.message, 'danger'),
  })

  const exportPack = useMutation({
    mutationFn: (input: AuditPackInput) => exportAuditPack(input),
    onSuccess: pack => {
      const bytes = Uint8Array.from(atob(pack.base64), character => character.charCodeAt(0))
      download(pack.filename, new Blob([bytes], { type: 'application/zip' }))
      setExportOpen(false)
      toast(t('console.screen.audit.exportedRecordsRecordsWindow', { records: num(pack.records), window: pack.window }))
    },
    onError: error => toast(error instanceof Error ? error.message : t('console.screen.audit.theExportFailed'), 'danger'),
  })

  const usage = useQuery({
    queryKey: ['usage', 'count'],
    queryFn: ({ signal }) => getUsage(signal),
    enabled: canReadUsage,
  })

  const history = useQuery({
    queryKey: ['audit', 'verification-history'],
    queryFn: ({ signal }) => queryAudit({ action: VERIFY_ACTION, limit: 6 }, signal, view.current),
    enabled: canReadAudit,
  })

  const entries = history.data?.entries ?? []

  // The URL is the trail search. A back/forward move re-seeds the form; `seq`
  // is not a trail key, but re-seeding on every declared key is harmless here.
  useEffect(() => {
    setTrailForm(seedTrailForm(search))
    setTrailError(undefined)
  }, [search.q, search.actor, search.target, search.since, search.limit])

  const trailActive = trailSearched(search)
  const trailLimit = Number(search.limit ?? '10') || 10
  // `q` is a keyword over the rows the server returns; the control plane
  // applies actor/target/since/limit. The split is explicit: a keyword never
  // pretends to be a server-side index lookup.
  const trailFilter = {
    ...(search.actor === undefined || search.actor.length === 0 ? {} : { actor: search.actor }),
    ...(search.target === undefined || search.target.length === 0 ? {} : { target: search.target }),
    ...(search.since === undefined || search.since.length === 0 ? {} : { since: search.since }),
    limit: trailLimit,
  }
  const trail = useQuery({
    queryKey: ['audit', 'trail', trailFilter],
    queryFn: ({ signal }) => queryAudit(trailFilter, signal, view.current),
    enabled: canReadAudit && trailActive,
  })
  const keyword = (search.q ?? '').trim().toLowerCase()
  const trailEntries = (trail.data?.entries ?? []).filter(entry => keyword.length === 0
    || keywordFields(entry).some(field => field.toLowerCase().includes(keyword)))
  // Sorting is a view over the returned rows; it never re-queries the control
  // plane, so the fixed history action and the URL trail query stay unchanged.
  const historyRows = usePagedRows(
    `${historySort?.column ?? ''}:${historySort?.dir ?? ''}|${entries.map(entry => entry.seq).join(',')}`,
    sortHistory(entries, historySort),
  )
  const trailRows = usePagedRows(
    `${trailSort?.column ?? ''}:${trailSort?.dir ?? ''}|${trailEntries.map(entry => entry.seq).join(',')}`,
    sortTrail(trailEntries, trailSort),
  )
  const trailLabels = [
    ...(keyword.length === 0 ? [] : [t('console.screen.audit.keywordQ', { q: search.q!.trim() })]),
    ...(trailFilter.actor === undefined ? [] : [t('console.screen.audit.actorActor', { actor: trailFilter.actor })]),
    ...(trailFilter.target === undefined ? [] : [t('console.screen.audit.targetTarget', { target: trailFilter.target })]),
    ...(trailFilter.since === undefined ? [] : [t('console.screen.audit.sinceSince', { since: when(trailFilter.since) })]),
  ]

  const runTrail = (event: FormEvent): void => {
    event.preventDefault()
    const since = isoOf(trailForm.since)
    if (trailForm.since.length > 0 && since === undefined) {
      setTrailError(t('console.screen.audit.theStartIsNotAValidInstant'))
      return
    }
    setTrailError(undefined)
    const next = searchFor({
      q: trailForm.q.trim().length === 0 ? undefined : trailForm.q.trim(),
      actor: trailForm.actor.trim().length === 0 ? undefined : trailForm.actor.trim(),
      target: trailForm.target.trim().length === 0 ? undefined : trailForm.target.trim(),
      since,
      limit: trailForm.limit === 10 ? undefined : String(trailForm.limit),
    })
    void navigate({ to: '/$screen', params: { screen: 'audit' }, search: next })
  }

  const resetTrail = (): void => {
    setTrailError(undefined)
    void navigate({ to: '/$screen', params: { screen: 'audit' }, search: {} })
  }

  const failure = verify.error instanceof ApiError ? verify.error : null
  const headHash = verification?.result.head?.hash
  const copyHeadTitle = headHash !== undefined
    ? t('console.screen.audit.copyTheHeadHash')
    : verification === null
      ? t('console.screen.audit.verifyFirstToObtainAHead')
      : verification.result.checkpoint === null
        ? t('console.screen.audit.noHeadInThisResponseNoCheckpointIsPublished')
        : t('console.screen.audit.noHeadWasReturnedInThisResponse')

  const copyHead = (): void => {
    if (headHash === undefined) return
    void navigator.clipboard?.writeText(headHash).then(() => toast(t('console.screen.audit.headCopied'))).catch(() => toast(t('console.screen.audit.copyFailed'), 'danger'))
  }

  return (
    <>
      <ScreenHeading id="audit" scope={session.scope} />

      <div className="grid">
        <div className="c12">
          <Region title={t('console.screen.audit.usageLedger')}>
            {!canReadUsage
              ? <StateBlock variant="forbidden" title={t('console.screen.audit.theUsageLedgerIsNotAvailableToYourSession')} body={t('console.screen.audit.readingTheLedgerNeedsUsageRead')} capability="usage:read" />
              : queryState(usage, { subject: 'the usage ledger', capability: 'usage:read' }) ?? (
                <DefinitionList items={[
                  [t('console.screen.audit.records'), t('console.screen.audit.tokenCountsCostRequestIds')],
                  [t('console.screen.audit.ledgerRows'), num(usage.data!.count)],
                  [t('console.screen.audit.usageLedgerSize'), usage.data!.sizeBytes === undefined ? <MissingValue key="ledgerSize" /> : bytes(usage.data!.sizeBytes)],
                  [t('console.common.created'), when(usage.data!.createdAt)],
                  [t('console.screen.audit.lastUpdated'), when(usage.data!.updatedAt)],
                ]} />
              )}
          </Region>
        </div>

        <div className="c12">
          <Region
            title={t('console.screen.audit.inferenceChain')}
            actions={
              <>
                <BusyButton
                  className="btn btn--primary"
                  busy={verify.isPending}
                  busyLabel={t('console.screen.audit.verifying')}
                  icon={<ShieldCheck size={12} aria-hidden="true" />}
                  disabled={!canVerify}
                  title={canVerify ? t('console.screen.audit.checkTheRecordedChain') : t('console.screen.audit.needsAuditVerify')}
                  onClick={() => verify.mutate()}
                >
                  {t('console.screen.audit.verifyNow')}
                </BusyButton>
                <button className="btn btn--primary" type="button" disabled={headHash === undefined} title={copyHeadTitle} onClick={copyHead}>
                  <Copy size={12} aria-hidden="true" /> {t('console.screen.audit.copyHead')}
                </button>
                <button className="btn btn--primary" type="button" disabled={!canVerify || pinned.isPending} title={canVerify ? t('console.screen.audit.checkAgainstAHeadYouSupply') : t('console.screen.audit.needsAuditVerify')} onClick={() => setPinnedOpen(true)}>
                  <ScanSearch size={12} aria-hidden="true" /> {t('console.screen.audit.checkPinnedHead')}
                </button>
                <button className="btn btn--primary" type="button" disabled={!canReadAudit || exportPack.isPending} title={canReadAudit ? t('console.screen.audit.downloadASignedEvidencePack') : t('console.screen.audit.needsAuditRead')} onClick={() => setExportOpen(true)}>
                  <Download size={12} aria-hidden="true" /> {t('console.screen.audit.export')}
                </button>
              </>
            }
          >
            <DefinitionList mono items={[
              [t('console.screen.audit.chain'), verification?.result.chainId ?? history.data?.chainId ?? <MissingValue key="chain" />],
              [t('console.screen.audit.lastVerification'), verification?.at === undefined
                ? (entries[0] === undefined ? t('console.screen.audit.notRun') : when(entries[0]!.at))
                : when(verification.at)],
            ]} />
            <SectionSpacer />
            {verification === null && failure === null ? (
              <StateBlock
                variant="empty"
                title={t('console.screen.audit.verificationHasNotRun')}
                body={canVerify ? t('console.screen.audit.noCheckHasRunInThisSessionUseVerifyNowToCheckTheRecordedChain') : t('console.screen.audit.yourSessionCannotVerifyThisChain')}
              />
            ) : null}
            {failure !== null ? <VerificationFailure error={failure} canVerify={canVerify} /> : null}
            {verification !== null ? <VerificationSummary result={verification.result} /> : null}
            {pinnedResult !== null ? <PinnedDiagnostic result={pinnedResult} /> : null}
            <SectionSpacer />
            <div className="u-label" style={{ marginBottom: 'var(--afd-s2)' }}>{t('console.screen.audit.previousChecks')}</div>
            {!canReadAudit
              ? <StateBlock variant="forbidden" title={t('console.screen.audit.checkHistoryIsNotAvailableToYourSession')} body={t('console.screen.audit.readingTheTrailNeedsAuditRead')} capability="audit:read" />
              : queryState(history, { subject: 'the check history', capability: 'audit:read' }) ?? (
                entries.length === 0
                  ? <StateBlock variant="empty" title={t('console.screen.audit.noVerificationsRecordedYet')} body={t('console.screen.audit.aCompletedCheckWillAppearHereWithItsTimeAndResult')} />
                  : (
                    <>
                      <table className="tbl" aria-label={t('console.screen.audit.previousChecks')}>
                        <thead><tr>
                          <SortHeader label={t('console.screen.audit.when')} column="when" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} />
                          <SortHeader label={t('console.screen.audit.result')} column="result" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} />
                        </tr></thead>
                        <tbody>
                          {historyRows.rows.map(entry => (
                            <tr key={entry.seq}>
                              <td className="u-mono">{when(entry.at)}</td>
                              <td><RecordedResult entry={entry} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {historyRows.rows.length > 0 ? historyRows.pager : null}
                      <div style={{ marginTop: 'var(--afd-s3)' }}>
                        <button className="btn btn--primary" type="button" onClick={() => downloadHistory(entries)}><Download size={12} aria-hidden="true" /> {t('console.screen.audit.exportCheckHistoryCsv')}</button>
                      </div>
                    </>
                  )
              )}
            <SectionSpacer />
            <div className="u-label" style={{ marginBottom: 'var(--afd-s2)' }}>{t('console.screen.audit.auditTrailQuery')}</div>
            <p className="u-label" style={{ marginBottom: 'var(--afd-s3)' }}>
              {t('console.screen.audit.actorTargetAndSinceAreAppliedByTheControlPlaneTheKeywordFiltersTheRowsThisWindowReturnsTheVerificationHistoryAboveIsASeparateFixedActionAuditVerifyAuditView')}
            </p>
            {!canReadAudit
              ? <StateBlock variant="forbidden" title={t('console.screen.audit.theAuditTrailIsNotAvailableToYourSession')} body={t('console.screen.audit.queryingTheTrailNeedsAuditRead')} capability="audit:read" />
              : (
                <>
                  <form onSubmit={runTrail}>
                    <div className="filterbar" style={{ marginBottom: 'var(--afd-s2)' }}>
                      <input
                        className="input"
                        id="audit-trail-q"
                        type="search"
                        aria-label={t('console.screen.audit.keywordInLoadedRows')}
                        placeholder={t('console.screen.audit.actorActionTargetRequestId')}
                        value={trailForm.q}
                        onChange={event => setTrailForm(current => ({ ...current, q: event.target.value }))}
                      />
                      <input
                        className="input"
                        id="audit-trail-actor"
                        type="search"
                        aria-label={t('console.screen.audit.actor')}
                        placeholder={t('console.screen.audit.exactActor')}
                        value={trailForm.actor}
                        onChange={event => setTrailForm(current => ({ ...current, actor: event.target.value }))}
                      />
                      <input
                        className="input"
                        id="audit-trail-target"
                        type="search"
                        aria-label={t('console.screen.audit.target')}
                        placeholder={t('console.screen.audit.exactTarget')}
                        value={trailForm.target}
                        onChange={event => setTrailForm(current => ({ ...current, target: event.target.value }))}
                      />
                      <input
                        className="input"
                        id="audit-trail-since"
                        type="datetime-local"
                        aria-label={t('console.screen.audit.since')}
                        value={trailForm.since}
                        onChange={event => setTrailForm(current => ({ ...current, since: event.target.value }))}
                      />
                      <select
                        className="input"
                        id="audit-trail-limit"
                        aria-label={t('console.screen.audit.rowsPerPage')}
                        value={String(trailForm.limit)}
                        onChange={event => setTrailForm(current => ({ ...current, limit: Number(event.target.value) }))}
                      >
                        {TRAIL_LIMITS.map(value => <option key={value} value={value}>{t('console.screen.audit.nRows', { n: value })}</option>)}
                      </select>
                      <BusyButton className="btn btn--primary" type="submit" busy={trail.isFetching}>{t('console.screen.audit.queryTrail')}</BusyButton>
                      <button className="btn btn--primary" type="button" onClick={resetTrail}>{t('console.screen.audit.clear')}</button>
                    </div>
                    {trailError === undefined ? null : (
                      <div role="alert"><Callout variant="warn" title={t('console.screen.audit.theRangeIsNotUsable')}>{trailError}</Callout></div>
                    )}
                  </form>
                  {!trailActive
                    ? <StateBlock variant="empty" title={t('console.screen.audit.noTrailQueryHasRun')} body={t('console.screen.audit.nothingIsLoadedUntilYouQueryTheVerificationHistoryAboveStaysASeparateFixedView')} />
                    : queryState(trail, { subject: 'the audit trail', capability: 'audit:read' }) ?? (
                      trailEntries.length === 0
                        ? <StateBlock
                            variant="empty"
                            title={t('console.screen.audit.noAuditEntriesMatch')}
                            body={trailLabels.length === 0
                              ? t('console.screen.audit.theControlPlaneReturnedNoEntriesForThisWindow')
                              : t('console.screen.audit.noEntriesMatchFiltersWidenOrClearTheQuery', { filters: trailLabels.join(', ') })}
                          />
                        : (
                          <>
                            <table className="tbl" aria-label={t('console.screen.audit.auditTrailQuery')}>
                              <thead><tr>
                                <SortHeader label={t('console.screen.audit.when')} column="when" sort={trailSort} onSort={column => setTrailSort(current => toggleSort(current, column))} />
                                <SortHeader label={t('console.screen.audit.actor')} column="actor" sort={trailSort} onSort={column => setTrailSort(current => toggleSort(current, column))} />
                                <SortHeader label={t('console.screen.audit.action')} column="action" sort={trailSort} onSort={column => setTrailSort(current => toggleSort(current, column))} />
                                <SortHeader label={t('console.screen.audit.target')} column="target" sort={trailSort} onSort={column => setTrailSort(current => toggleSort(current, column))} />
                                <SortHeader label={t('console.screen.audit.outcome')} column="outcome" sort={trailSort} onSort={column => setTrailSort(current => toggleSort(current, column))} />
                              </tr></thead>
                              <tbody>
                                {trailRows.rows.map(entry => (
                                  <tr key={entry.seq}>
                                    <td className="u-mono">{when(entry.at)}</td>
                                    <td>{entry.actor}</td>
                                    <td>{entry.action}</td>
                                    <td>{entry.target}</td>
                                    <td><Chip kind={entry.outcome === 'allow' ? 'ok' : entry.outcome === 'deny' ? 'danger' : 'warn'}>{entry.outcome}</Chip></td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            {trailRows.rows.length > 0 ? trailRows.pager : null}
                            <div className="u-label" style={{ marginTop: 'var(--afd-s3)' }}>
                              {t('console.screen.audit.nEntriesLoadedForThisWindowSourcePostAdminAudit', { n: num(trailEntries.length) })}
                            </div>
                          </>
                        )
                    )}
                </>
              )}
          </Region>
        </div>
      </div>

      <ExportDialog
        open={exportOpen}
        busy={exportPack.isPending}
        onClose={() => setExportOpen(false)}
        onExport={input => exportPack.mutate(input)}
      />
      <PinnedDialog
        open={pinnedOpen}
        busy={pinned.isPending}
        onClose={() => setPinnedOpen(false)}
        onCheck={head => pinned.mutate(head)}
      />
    </>
  )
}

function ExportDialog({ open, busy, onClose, onExport }: {
  readonly open: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onExport: (input: AuditPackInput) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [mode, setMode] = useState<'last' | 'days' | 'seq'>('last')
  const [last, setLast] = useState('1000')
  const [days, setDays] = useState('7')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  useEffect(() => { if (open) setMode('last') }, [open])
  const integer = (value: string): number | undefined => {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
  }
  const count = integer(last)
  const dayCount = integer(days)
  const fromSeq = from.length > 0 ? integer(from) : undefined
  const toSeq = to.length > 0 ? integer(to) : undefined
  const valid = mode === 'last'
    ? count !== undefined && count <= 100_000
    : mode === 'days'
      ? dayCount !== undefined && dayCount <= 3650
      : fromSeq !== undefined && (toSeq === undefined || fromSeq <= toSeq)
  const submit = (): void => {
    if (mode === 'last' && count !== undefined) onExport({ last: count })
    else if (mode === 'days' && dayCount !== undefined) onExport({ days: dayCount })
    else if (fromSeq !== undefined) onExport({ from: fromSeq, ...(toSeq === undefined ? {} : { to: toSeq }) })
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.audit.exportSignedEvidencePack')}
      footer={
        <>
          <button className="btn btn--primary" type="button" onClick={onClose}><X size={12} aria-hidden="true" /> {t('console.common.cancel')}</button>
          <BusyButton className="btn btn--primary" busy={busy} busyLabel={t('console.screen.audit.preparing')} icon={<Download size={12} aria-hidden="true" />} disabled={!valid} onClick={submit}>
            {t('console.screen.audit.downloadZip')}
          </BusyButton>
        </>
      }
    >
      <p className="u-label" style={{ marginBottom: 'var(--afd-s3)' }}>
        {t('console.screen.audit.downloadsOneZipContainingTheRecordsCheckpointsWitnessReceiptAndPublicKeysExtractItAndRun')}{' '}
        <code className="inline">aifudogs audit verify &lt;dir&gt;</code>{' '}
        {t('console.screen.audit.toCheckThePackOffline')}
      </p>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="exportWindow">{t('console.common.window')}</label>
        <select className="input" id="exportWindow" value={mode} onChange={event => setMode(event.target.value as 'last' | 'days' | 'seq')}>
          <option value="last">{t('console.screen.audit.lastNRecords')}</option>
          <option value="days">{t('console.screen.audit.lastNDays')}</option>
          <option value="seq">{t('console.screen.audit.sequenceRange')}</option>
        </select>
      </div>
      {mode === 'last' ? (
        <div className="field">
          <label htmlFor="exportLast">{t('console.screen.audit.records1100000')}</label>
          <input className="input input--mono" id="exportLast" value={last} onChange={event => setLast(event.target.value)} />
        </div>
      ) : mode === 'days' ? (
        <div className="field">
          <label htmlFor="exportDays">{t('console.screen.audit.days13650')}</label>
          <input className="input input--mono" id="exportDays" value={days} onChange={event => setDays(event.target.value)} />
        </div>
      ) : (
        <div className="filterbar">
          <div className="field"><label htmlFor="exportFrom">{t('console.screen.audit.fromSeq')}</label><input className="input input--mono" id="exportFrom" value={from} onChange={event => setFrom(event.target.value)} /></div>
          <div className="field"><label htmlFor="exportTo">{t('console.screen.audit.toSeqOptional')}</label><input className="input input--mono" id="exportTo" value={to} onChange={event => setTo(event.target.value)} /></div>
        </div>
      )}
    </Dialog>
  )
}

function PinnedDialog({ open, busy, onClose, onCheck }: {
  readonly open: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCheck: (head: { seq: number; hash: string }) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [seq, setSeq] = useState('')
  const [hash, setHash] = useState('')
  useEffect(() => { if (open) { setSeq(''); setHash('') } }, [open])
  const seqNumber = Number(seq)
  const valid = Number.isSafeInteger(seqNumber) && seqNumber > 0 && /^[0-9a-f]{64}$/.test(hash.trim())
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.audit.checkAgainstAPinnedHead')}
      footer={
        <>
          <button className="btn btn--primary" type="button" onClick={onClose}><X size={12} aria-hidden="true" /> {t('console.common.cancel')}</button>
          <BusyButton className="btn btn--primary" busy={busy} busyLabel={t('console.screen.audit.checking')} icon={<ScanSearch size={12} aria-hidden="true" />} disabled={!valid} onClick={() => onCheck({ seq: seqNumber, hash: hash.trim() })}>{t('console.screen.audit.check')}</BusyButton>
        </>
      }
    >
      <p className="u-label" style={{ marginBottom: 'var(--afd-s3)' }}>{t('console.screen.audit.aHeadYouSupplyIsADiagnosticItCannotProveTheChainWasNotRewritten')}</p>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="pinnedSeq">{t('console.screen.audit.sequence')}</label>
        <input className="input input--mono" id="pinnedSeq" value={seq} onChange={event => setSeq(event.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="pinnedHash">{t('console.screen.audit.hash64HexCharacters')}</label>
        <input className="input input--mono" id="pinnedHash" value={hash} onChange={event => setHash(event.target.value)} />
      </div>
    </Dialog>
  )
}

function PinnedDiagnostic({ result }: { readonly result: AuditVerification }): ReactNode {
  const { t } = useUiLocale()
  return (
    <Callout variant="warn" style={{ marginTop: 'var(--afd-s3)' }}>
      <div className="callout__title">{t('console.screen.audit.pinnedHeadCheckDiagnosticOnly')}</div>
      <div className="state__row" style={{ marginBottom: 'var(--afd-s2)' }}>
        <Chip kind={result.integrity === 'verified' ? 'ok' : 'danger'}>integrity {result.integrity}</Chip>
        <Chip kind="warn">truncation {result.truncation}</Chip>
      </div>
      <p>{t('console.screen.audit.aHeadSuppliedByTheCallerCannotProveTheChainWasNotRewrittenNoValidVerdictIsProduced')}</p>
    </Callout>
  )
}

/** What a 501, 403 or broken call means for the panel. */
function VerificationFailure({ error, canVerify }: {
  readonly error: ApiError
  readonly canVerify: boolean
}): ReactNode {
  const { t } = useUiLocale()
  if (error.status === 501) {
    return (
      <StateBlock
        variant="not_configured"
        title={t('console.screen.audit.noAuditChainIsConfigured')}
        body={t('console.screen.audit.noChainIsConfiguredForThisControlPlane')}
      />
    )
  }
  if (error.status === 403) {
    return (
      <StateBlock
        variant="forbidden"
        title={t('console.screen.audit.thisSessionMayNotVerifyTheChain')}
        body={<>{t('console.screen.audit.theServerRefusedTheCallWith')} <code className="inline">{error.code || 'forbidden'}</code>.</>}
        capability="audit:verify"
      />
    )
  }
  return (
    <StateBlock
      variant="error"
      title={t('console.screen.audit.theVerifierCouldNotAnswer')}
      body={<>{error.message} <span className="u-mono u-label">{error.code}</span></>}
      requestId={error.requestId}
      action={canVerify ? <button className="btn btn--primary" type="button" onClick={() => { window.location.reload() }}><RefreshCw size={12} aria-hidden="true" /> {t('console.screen.audit.reload')}</button> : undefined}
    />
  )
}

/** Independent checks, reported together as one summary. */
function VerificationSummary({ result }: { readonly result: AuditVerification }): ReactNode {
  const { t } = useUiLocale()
  const integrity = result.integrity === 'verified'
    ? result.checked > 0
      ? <Chip kind="ok">
          <ShieldCheck size={11} aria-hidden="true" />
          {t('console.screen.audit.integrityVerifiedCheckedLinks', { checked: num(result.checked) })}
        </Chip>
      : <Chip kind="mute">
          {t('console.screen.audit.integrityNotVerifiedCheckedLinks', { checked: num(result.checked) })}
        </Chip>
    : result.integrity === 'broken'
      ? <Chip kind="danger"><AlertTriangle size={11} aria-hidden="true" /> {t('console.screen.audit.integrityBroken')}</Chip>
      : <Chip kind="mute">{t('console.screen.audit.integrityUnknown')}</Chip>
  const truncation = <Chip kind={result.truncation === 'none' ? 'ok' : result.truncation === 'detected' ? 'danger' : 'warn'}>
    {result.truncation === 'unknown'
      ? t(result.checkpoint === null
        ? 'console.screen.audit.tailTruncationUnknownNoCheckpoint'
        : 'console.screen.audit.tailTruncationUnknown')
      : t(`console.screen.audit.tailTruncation${result.truncation === 'none' ? 'None' : 'Detected'}`)}
  </Chip>
  const intactButUnanchored = result.integrity === 'verified' && result.truncation === 'unknown'
  const summary: ReactNode = result.valid
    ? <Chip key="summary" kind="ok">valid</Chip>
    : intactButUnanchored
      ? <Chip key="summary" kind="warn">
          {result.reason === 'no-witness'
            ? 'not verified (no witness)'
            : result.reason === 'unauthenticated-anchor'
              ? 'not verified (unauthenticated pin)'
              : 'not verified (no anchor)'}
        </Chip>
      : <Chip key="summary" kind="danger">not valid</Chip>
  return (
    <>
      <div className="state__row" style={{ marginBottom: 'var(--afd-s3)' }}>{integrity}</div>
      <div className="state__row" style={{ marginBottom: 'var(--afd-s3)' }}>{truncation}</div>
      <DefinitionList mono items={[
        [t('console.screen.audit.summary'), summary],
        [t('console.screen.audit.head'), result.head === null ? <MissingValue key="head" /> : <span className="u-mono" key="head">{result.head.seq} · {result.head.hash.slice(0, 16)}…</span>],
        ...(result.brokenAt === undefined ? [] : [[t('console.screen.audit.firstFailure'), <span className="u-mono" key="broken">{result.brokenAt}{result.reason === undefined ? '' : ` · ${result.reason}`}</span>] as const]),
        ...(result.reason === undefined || result.brokenAt !== undefined
          ? []
          : [[t('console.common.reason'), <span className="u-mono" key="reason">{result.reason}</span>] as const]),
        [t('console.screen.audit.anchor'), result.checkpoint === null
          ? <Chip key="anchor" kind="warn">none</Chip>
          : <span key="anchor">
              {result.checkpoint.anchor === 'request' ? t('console.screen.audit.requestPinDiagnostic') : result.checkpoint.anchor} @ {result.checkpoint.seq} ({when(result.checkpoint.at)})
            </span>],
        [t('console.screen.audit.signature'), result.checkpoint === null
          ? <MissingValue key="signature" />
          : result.checkpoint.signatureVerified
            ? <Chip key="signature" kind="ok">verified</Chip>
            : <Chip key="signature" kind="warn">not verified</Chip>],
        [t('console.screen.audit.anchorAge'), result.checkpointAgeSec === undefined ? <MissingValue key="anchorAge" /> : `${num(result.checkpointAgeSec)}s`],
      ]} />
      {result.warning === undefined ? null : (
        <Callout variant="warn" style={{ marginTop: 'var(--afd-s3)' }}>
          <div className="callout__title">{t('console.screen.audit.partialCheckResult')}</div>
          {result.warning}
        </Callout>
      )}
    </>
  )
}
