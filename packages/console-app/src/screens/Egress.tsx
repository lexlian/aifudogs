/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { UseQueryResult } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { RotateCcw, Search } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { getCatalog, listKeys, readEgressRecord, searchEgress } from '../lib/api.ts'
import type {
  EgressEntry,
  EgressQueryInput,
  EgressRecordDetail,
  EgressStatus,
  EgressGuardrail,
  KeyRecord,
} from '../lib/api.ts'
import { num, when } from '../lib/format.ts'
import { can } from '../lib/manifest.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip, Tag } from '../components/ui/Chip.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { SearchableTargetSelect } from '../components/ui/SearchableTargetSelect.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { CodeBlock } from '../components/ui/CodeBlock.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { Pager } from '../components/ui/Pager.tsx'
import { BusyButton } from '../components/ui/BusyButton.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { RowChevron } from '../components/ui/RowChevron.tsx'
import { patchSearch, useScreenSearch } from '../router.tsx'
import type { ScreenSearch } from '../router.tsx'

/**
 * The Guardrail decisions screen. The route id stays `egress`
 * so an old bookmark keeps working; only the visible title changed.
 *
 * The Content safety screen edits the guardrail policy; this screen reads what
 * the policy did. It is a search surface, not a feed: **nothing is fetched
 * until the operator submits a search**, so opening the console does not pull
 * customer payload into the browser and an empty table cannot be mistaken for
 * "the gateway blocked nothing".
 *
 * The data is the data plane's chained audit record per served request. The
 * control plane streams that chain and returns the newest matching page, which
 * is why the footer reports both `matched` and `scanned`: the cost of a broad
 * query is visible instead of hidden behind a spinner.
 */

const LIMITS = [10, 25, 50, 100, 200] as const

/** A decisions column: the headers drive both sorting and the row cells. */
type ColumnId = 'request' | 'when' | 'status' | 'guardrail' | 'rules' | 'key' | 'model' | 'outcome'

const COLUMNS: readonly { readonly id: ColumnId; readonly label: string }[] = [
  { id: 'request', label: 'console.screen.egress.request' },
  { id: 'when', label: 'console.screen.audit.when' },
  { id: 'status', label: 'console.common.status' },
  { id: 'guardrail', label: 'console.screen.egress.guardrail' },
  { id: 'rules', label: 'console.common.rules' },
  { id: 'key', label: 'console.screen.egress.keyActor' },
  { id: 'model', label: 'console.common.model' },
  { id: 'outcome', label: 'console.screen.audit.outcome' },
]

type Sort = SortState<ColumnId> | null

/**
 * TanStack parses `?degraded=true` into a boolean and `?limit=10` into a
 * number, while the URL contract (`ScreenSearch`) is strings. Normalize at the
 * read boundary so a deep link and a form submit are the same state — without
 * this, `degraded=true` never activates a search.
 */
function normalizeSearch(raw: ScreenSearch): ScreenSearch {
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value !== undefined && value !== null) next[key] = String(value)
  }
  return next as ScreenSearch
}

const PRESETS = [
  { id: 'any', label: 'console.screen.egress.anyTime', ms: undefined },
  { id: '15m', label: 'console.screen.egress.last15Minutes', ms: 15 * 60_000 },
  { id: '1h', label: 'console.screen.egress.lastHour', ms: 60 * 60_000 },
  { id: '24h', label: 'console.screen.egress.last24Hours', ms: 24 * 60 * 60_000 },
  { id: '7d', label: 'console.screen.egress.last7Days', ms: 7 * 24 * 60 * 60_000 },
  { id: 'custom', label: 'console.screen.egress.customRange', ms: undefined },
] as const

type Preset = typeof PRESETS[number]['id']

const STATUSES: readonly { readonly id: EgressStatus; readonly label: string }[] = [
  { id: 'blocked', label: 'console.screen.overview.blocked' },
  { id: 'revised', label: 'console.screen.overview.revised' },
  { id: 'monitored', label: 'console.screen.egress.monitored' },
  { id: 'clean', label: 'console.screen.egress.clean' },
]

const SURFACES = ['egressGuard', 'streamChunk'] as const

/** The form the operator stages before submitting. */
interface FormState {
  readonly q: string
  readonly statuses: readonly EgressStatus[]
  readonly preset: Preset
  readonly since: string
  readonly until: string
  readonly key: string
  readonly model: string
  readonly rule: string
  readonly surface: string
  readonly degraded: boolean
  readonly limit: number
}

/** Whether a value is a status the screen offers. */
function isStatus(value: string): value is EgressStatus {
  return value === 'blocked' || value === 'revised' || value === 'monitored' || value === 'clean'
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

/** Whether a value names a time preset. */
function isPreset(value: string | undefined): value is Preset {
  return PRESETS.some(preset => preset.id === value)
}

/** Seed the form from the searched URL. */
function seedForm(search: ScreenSearch): FormState {
  const statuses = (search.status ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(isStatus)
  const hasRange = (search.since ?? '').length > 0 || (search.until ?? '').length > 0
  // A preset search carries its own name, so the form returns as "Last hour"
  // rather than as a custom range whose bounds happen to match.
  const preset: Preset = isPreset(search.range) ? search.range : hasRange ? 'custom' : 'any'
  return {
    q: search.q ?? '',
    statuses,
    preset,
    since: localInput(search.since),
    until: localInput(search.until),
    key: search.key ?? '',
    model: search.model ?? '',
    rule: search.rule ?? '',
    surface: search.surface ?? '',
    degraded: search.degraded === 'true',
    limit: Number(search.limit ?? '10'),
  }
}

/** Whether the URL names a search (anything except a detail deep link). */
function searched(search: ScreenSearch): boolean {
  return [
    search.q, search.status, search.since, search.until, search.key,
    search.model, search.rule, search.surface, search.degraded, search.offset, search.range,
  ].some(value => value !== undefined && value.length > 0)
}

/** The displayed rule summary, shared by the table cell and its sort key. */
function rulesText(guardrail: EgressGuardrail): string {
  return guardrail.ruleIds.length === 0
    ? '—'
    : `${guardrail.ruleIds.slice(0, 2).join(', ')}${guardrail.ruleIds.length > 2 ? ` +${guardrail.ruleIds.length - 2}` : ''}`
}

/** The caller's name — never its raw key id or service id when a name exists. */
function keyNameOf(entry: EgressEntry, keys: readonly KeyRecord[]): string {
  const byId = entry.keyId === undefined ? undefined : keys.find(key => key.id === entry.keyId)
  if (byId !== undefined) return byId.name
  return keys.find(key => key.principalId === entry.actor)?.name ?? '—'
}

/** The text a decisions cell shows, used to sort the current page client-side. */
function cellText(entry: EgressEntry, column: ColumnId, keys: readonly KeyRecord[]): string {
  switch (column) {
    case 'request': return entry.requestId || `#${entry.seq}`
    case 'when': return when(entry.at)
    case 'status': return `${entry.status}${entry.guardrail.degraded === true ? ' degraded' : ''}`
    case 'guardrail': return `${entry.guardrail.mode} · ${entry.guardrail.surface}`
    case 'rules': return rulesText(entry.guardrail)
    case 'key': return keyNameOf(entry, keys)
    case 'model': return entry.servedModel ?? entry.model ?? '—'
    case 'outcome': return entry.outcome ?? '—'
  }
}

/** The status chip: colour plus its own word (never colour alone). */
function StatusChip({ entry }: { readonly entry: EgressEntry }): ReactNode {
  const kind = entry.status === 'blocked'
    ? 'danger'
    : entry.status === 'revised'
      ? 'warn'
      : entry.status === 'monitored'
        ? 'info'
        : 'ok'
  return (
    <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
      <Chip kind={kind}>{entry.status}</Chip>
      {entry.guardrail.degraded === true ? <Chip kind="warn">degraded</Chip> : null}
    </span>
  )
}

/** The guardrail decision's own facts, for the drawer. */
function GuardrailFacts({ guardrail }: { readonly guardrail: EgressGuardrail }): ReactNode {
  const { t } = useUiLocale()
  return (
    <>
      <DefinitionList items={[
        [t('console.screen.audit.action'), <Chip key="action" kind={guardrail.action === 'block' ? 'danger' : guardrail.action === 'revise' ? 'warn' : 'ok'}>{guardrail.action}</Chip>],
        [t('console.common.mode'), guardrail.mode],
        [t('console.screen.egress.surface'), guardrail.surface],
        [t('console.screen.egress.layer'), String(guardrail.layer)],
        [t('console.common.rules'), guardrail.ruleIds.length === 0 ? t('console.screen.egress.noneFired') : guardrail.ruleIds.join(', ')],
        [t('console.screen.egress.redactions'), num(guardrail.redactions)],
        [t('console.screen.spend.policyVersion'), guardrail.policyVersion || <MissingValue />],
        [t('console.screen.egress.degraded'), guardrail.degraded === true ? <Chip key="degraded" kind="warn">degraded</Chip> : t('console.screen.egress.no')],
      ]} />
      {guardrail.hits.length === 0 ? null : (
        <>
          <SectionSpacer size="sm" />
          <table className="tbl" aria-label={t('console.common.rules')}>
            <thead><tr><th scope="col">{t('console.common.rule')}</th><th scope="col">{t('console.common.category')}</th><th scope="col" className="num">{t('console.screen.egress.matches')}</th><th scope="col">{t('console.screen.egress.channel')}</th></tr></thead>
            <tbody>
              {guardrail.hits.map(hit => (
                <tr key={`${hit.ruleId}:${hit.surface}:${hit.channel ?? 'request'}`}>
                  <td><span className="u-mono">{hit.ruleId}</span></td>
                  <td>{hit.category}</td>
                  <td className="num">{num(hit.matches)}</td>
                  <td>{hit.channel ?? 'request'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  )
}

/** The record's phase path, when the HTTP layer recorded one. */
function phasesOf(detail: EgressRecordDetail): readonly { readonly phase: string; readonly outcome: string }[] {
  const metadata = detail.record.event.metadata ?? {}
  const raw = metadata['phaseOutcomes']
  if (!Array.isArray(raw)) return []
  const phases: { phase: string; outcome: string }[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record['phase'] !== 'string' || typeof record['outcome'] !== 'string') continue
    phases.push({ phase: record['phase'], outcome: record['outcome'] })
  }
  return phases
}

/** The drawer: one decision and the request record behind it. */
function DetailDrawer(props: {
  readonly detail: EgressRecordDetail | undefined
  readonly query: UseQueryResult<EgressRecordDetail, Error>
  readonly onClose: () => void
}): ReactNode {
  const { detail, query } = props
  const { t } = useUiLocale()
  const session = useSession()
  // The rail hides a screen the session cannot read, so do not offer a link to
  // the policy editor to a caller whose capabilities do not cover it either.
  const canEditPolicy = can(session.capabilities, 'policy:read')
  const entry = detail?.entry
  const phases = detail === undefined ? [] : phasesOf(detail)
  const input = detail?.record.event.input
  return (
    <Dialog
      open
      onClose={props.onClose}
      title={entry === undefined ? t('console.screen.egress.egressRecord') : entry.requestId || t('console.screen.egress.recordSeq', { seq: entry.seq })}
      variant="drawer"
      footer={<button className="btn" type="button" onClick={props.onClose}>{t('console.common.close')}</button>}
    >
      {queryState(query, {
        subject: 'the egress record',
        capability: 'audit:read',
      }) ?? (entry === undefined || detail === undefined ? <StateBlock variant="empty" title={t('console.screen.egress.noRecord')} body={t('console.screen.egress.theChainReturnedNoRecordAtThisPosition')} /> : (
        <div className="stack">
          <div className="state__row">
            <StatusChip entry={entry} />
            {entry.outcome === undefined ? null : <Chip kind={entry.outcome === 'allow' ? 'ok' : entry.outcome === 'deny' ? 'danger' : 'warn'}>{entry.outcome}</Chip>}
          </div>

          <DefinitionList items={[
            [t('console.screen.audit.when'), when(entry.at)],
            [t('console.screen.egress.seq'), num(entry.seq)],
            [t('console.screen.egress.operation'), entry.operation],
            [t('console.screen.audit.actor'), entry.actor],
            [t('console.screen.egress.apiKey'), entry.keyId ?? <MissingValue />],
            [t('console.screen.egress.requestedModel'), entry.model ?? <MissingValue />],
            [t('console.screen.egress.servedModel'), entry.servedModel ?? <MissingValue />],
            [t('console.common.provider'), entry.provider ?? <MissingValue />],
            [t('console.screen.egress.region'), entry.region ?? <MissingValue />],
            [t('console.screen.egress.dataClass'), entry.policy?.dataClass ?? <MissingValue />],
            [t('console.screen.egress.policyRule'), entry.policy?.rule ?? <MissingValue />],
            [t('console.screen.spend.cost'), entry.costMicros === undefined ? t('console.screen.egress.unpriced') : `${num(entry.costMicros)} µUSD`],
            [t('console.screen.audit.chain'), `${detail.chainId} · #${entry.seq}`],
            [t('console.screen.egress.recordHash'), `${detail.record.hash.slice(0, 20)}…`],
          ]} />

          <div>
            <div className="u-label" style={{ marginBottom: 'var(--afd-s2)' }}>{t('console.screen.egress.guardrailDecision')}</div>
            <GuardrailFacts guardrail={entry.guardrail} />
            {canEditPolicy ? (
              <div style={{ marginTop: 'var(--afd-s2)' }}>
                <Link className="btn btn--ghost" to="/$screen" params={{ screen: 'content-safety' }}>
                  {t('console.screen.egress.openTheGuardrailPolicy')}
                </Link>
              </div>
            ) : null}
          </div>

          {entry.toolCalls === undefined ? null : (
            <DefinitionList items={[
              [t('console.screen.egress.toolCalls'), entry.toolCalls.names.length === 0 ? t('console.screen.egress.none') : entry.toolCalls.names.join(', ')],
              [t('console.screen.egress.completed'), entry.toolCalls.completed ? t('console.screen.egress.yes') : t('console.screen.egress.no')],
            ]} />
          )}

          {phases.length === 0 ? null : (
            <div>
              <div className="u-label" style={{ marginBottom: 'var(--afd-s2)' }}>{t('console.screen.egress.phasePath')}</div>
              <div style={{ display: 'flex', gap: 'var(--afd-s2)', flexWrap: 'wrap' }}>
                {phases.map(phase => (
                  <Tag key={phase.phase}>
                    <span>{phase.phase}</span>
                    <span className="u-label">{phase.outcome}</span>
                  </Tag>
                ))}
              </div>
            </div>
          )}

          <div>
            <div className="u-label" style={{ marginBottom: 'var(--afd-s2)' }}>{t('console.screen.egress.requestText')}</div>
            {input === undefined ? (
              <StateBlock
                variant="empty"
                title={t('console.screen.egress.theDeploymentKeptTheDigestNotTheText')}
                body={<>
                  {t('console.screen.egress.theAuditModeIs')}{' '}<code className="inline">{detail.record.mode}</code>{t('console.screen.egress.theRecordRetainsTheInputHash')}
                  {entry.inputHash === undefined ? '' : <> (<span className="u-mono">{entry.inputHash.slice(0, 20)}…</span>)</>}
                  {t('console.screen.egress.whichJoinsThisDecisionToAFullPayloadCaptureElsewhereSet')}{' '}<code className="inline">audit.mode: full_payload</code>{t('console.screen.egress.toRetainTheTextHere')}
                </>}
              />
            ) : (
              <CodeBlock scroll wrap maxHeight={280}>{input}</CodeBlock>
            )}
          </div>

          <details>
            <summary className="u-label">{t('console.screen.egress.rawRecord')}</summary>
            <CodeBlock scroll maxHeight={320}>{JSON.stringify(detail.record, null, 2)}</CodeBlock>
          </details>
        </div>
      ))}
    </Dialog>
  )
}

/** The Guardrail decisions screen. */
export function Egress(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const navigate = useNavigate()
  const search = normalizeSearch(useScreenSearch())
  const [form, setForm] = useState<FormState>(() => seedForm(search))
  const [rangeError, setRangeError] = useState<string | undefined>(undefined)
  const [sort, setSort] = useState<Sort>(null)

  // The URL is the searched state; a back/forward move re-seeds the form.
  // `seq` is deliberately excluded: opening a drawer must not discard a staged
  // edit.
  useEffect(() => {
    setForm(seedForm(search))
    setRangeError(undefined)
  }, [
    search.q, search.status, search.since, search.until, search.key,
    search.model, search.rule, search.surface, search.degraded, search.limit, search.range,
  ])

  const offset = Math.max(0, Number(search.offset ?? '0') || 0)
  const limit = Number(search.limit ?? '10') || 10
  const statuses = useMemo(
    () => (search.status ?? '').split(',').map(value => value.trim()).filter(isStatus),
    [search.status],
  )
  const input: EgressQueryInput = {
    ...(search.q === undefined || search.q.length === 0 ? {} : { q: search.q }),
    ...(statuses.length === 0 ? {} : { status: statuses }),
    ...(search.since === undefined ? {} : { since: search.since }),
    ...(search.until === undefined ? {} : { until: search.until }),
    ...(search.key === undefined ? {} : { key: search.key }),
    ...(search.model === undefined ? {} : { model: search.model }),
    ...(search.rule === undefined ? {} : { rule: search.rule }),
    ...(search.surface === 'egressGuard' || search.surface === 'streamChunk' ? { surface: search.surface } : {}),
    ...(search.degraded === 'true' ? { degraded: true } : {}),
    limit,
    offset,
  }
  const active = searched(search)
  const page = useQuery({
    queryKey: ['egress', search.q, search.status, search.since, search.until, search.key, search.model, search.rule, search.surface, search.degraded, limit, offset],
    queryFn: ({ signal }) => searchEgress(input, signal),
    enabled: active,
    // A new page keeps the previous rows while the chain is walked, so the
    // table does not blank between two searches. The footer names the fetch.
    placeholderData: keepPreviousData,
  })

  const seq = search.seq === undefined ? undefined : Number(search.seq)
  const validSeq = seq !== undefined && Number.isSafeInteger(seq) && seq > 0
  const detail = useQuery({
    queryKey: ['egress-record', seq],
    queryFn: ({ signal }) => readEgressRecord(seq!, signal),
    enabled: validSeq,
  })

  // The two pickers read the same catalog/keys the rest of the console uses.
  // A refused key read stays a named disabled state (see the filter bar) rather
  // than a picker that pretends there are no keys.
  const canReadKeys = can(session.capabilities, 'key:read')
  const keys = useQuery({ queryKey: ['keys'], queryFn: ({ signal }) => listKeys(signal), enabled: canReadKeys })
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })
  const keyItems = (keys.data ?? []).filter(key => key.disabled === false).map(key => ({ id: key.id, name: key.name }))
  const allKeys = keys.data ?? []
  const modelChoices = (catalog.data?.models ?? []).map(model => model.id)
  // A URL-seeded value stays visible even when the catalog no longer lists it.
  if (form.model.length > 0 && !modelChoices.includes(form.model)) modelChoices.push(form.model)
  const ruleChoices = (catalog.data?.guardrailRules ?? []).map(rule => rule.id)
  if (form.rule.length > 0 && !ruleChoices.includes(form.rule)) ruleChoices.push(form.rule)

  const run = (event: FormEvent): void => {
    event.preventDefault()
    const preset = PRESETS.find(candidate => candidate.id === form.preset)
    let since: string | undefined
    let until: string | undefined
    if (form.preset === 'custom') {
      since = isoOf(form.since)
      until = isoOf(form.until)
      if (form.since.length > 0 && since === undefined) {
        setRangeError(t('console.screen.audit.theStartIsNotAValidInstant'))
        return
      }
      if (form.until.length > 0 && until === undefined) {
        setRangeError(t('console.screen.egress.theEndIsNotAValidInstant'))
        return
      }
      if (since !== undefined && until !== undefined && since > until) {
        setRangeError(t('console.screen.egress.theStartMustNotBeLaterThanTheEnd'))
        return
      }
    } else if (preset?.ms !== undefined) {
      since = new Date(Date.now() - preset.ms).toISOString()
    }
    setRangeError(undefined)
    const next: ScreenSearch = {
      ...(form.q.trim().length === 0 ? {} : { q: form.q.trim() }),
      ...(form.statuses.length === 0 ? {} : { status: form.statuses.join(',') }),
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
      ...(form.key.trim().length === 0 ? {} : { key: form.key.trim() }),
      ...(form.model.trim().length === 0 ? {} : { model: form.model.trim() }),
      ...(form.rule.trim().length === 0 ? {} : { rule: form.rule.trim() }),
      ...(form.surface.length === 0 ? {} : { surface: form.surface }),
      ...(form.degraded ? { degraded: 'true' } : {}),
      ...(form.preset === 'any' || form.preset === 'custom' ? {} : { range: form.preset }),
      ...(form.limit === 10 ? {} : { limit: String(form.limit) }),
    }
    void navigate({ to: '/$screen', params: { screen: 'egress' }, search: next })
  }

  const reset = (): void => {
    setRangeError(undefined)
    void navigate({ to: '/$screen', params: { screen: 'egress' }, search: {} })
  }

  const toggleStatus = (status: EgressStatus): void => {
    setForm(current => ({
      ...current,
      statuses: current.statuses.includes(status)
        ? current.statuses.filter(value => value !== status)
        : [...current.statuses, status],
    }))
  }

  // Sorting is a view-only concern: it orders the page already fetched, never
  // the server query. Repeating a header reverses its direction.
  const onSort = (column: ColumnId): void => {
    setSort(current => toggleSort(current, column))
  }

  const open = (entry: EgressEntry): void => {
    void navigate(patchSearch('egress', { seq: String(entry.seq) }))
  }

  const close = (): void => {
    void navigate(patchSearch('egress', { seq: undefined }))
  }

  const goto = (nextOffset: number): void => {
    // A second click while the page is loading is ignored rather than applied
    // to the offset the browser has not fetched yet. The button keeps its look
    // either way: a `disabled` attribute here would dim and re-light on every
    // fetch, which is the flash this guard exists to avoid.
    if (page.isFetching) return
    // Clearing the offset explicitly matters: omitting the key would keep the
    // old ?offset=… in the URL, so Previous at the first page was a no-op.
    void navigate(patchSearch('egress', { offset: nextOffset === 0 ? undefined : String(nextOffset) }))
  }

  const entries = page.data?.entries ?? []
  const sortedEntries = useMemo(() => {
    if (sort === null) return entries
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    return [...entries].sort((left, right) => {
      const result = collator.compare(cellText(left, sort.column, allKeys), cellText(right, sort.column, allKeys))
      return sort.dir === 'asc' ? result : -result
    })
  }, [entries, sort, allKeys])
  // The shared Pager is drawn whenever a table renders; `matched` is the page
  // contract's total and the URL offset is its position. Both stay stable
  // across pages of one search, so a placeholder page cannot flicker it.
  // A filter that matches nothing is a named state, not a table of the
  // rows the previous search left behind. `keepPreviousData` holds the old page
  // while a new search is walked, so both the stale rows and a matched=0 page
  // have to be named before the table is allowed to render.
  const noMatch = page.data !== undefined && page.data.matched === 0 && !page.isPlaceholderData
  const pendingPage = page.isPlaceholderData
  const emptyBody = page.data !== undefined && page.data.scanned > 0
    ? t('console.screen.egress.theWalkReadNRecordsAndNoneMatchedWidenTheTimeRangeClearAFilterOrSearchADifferentRule', { n: num(page.data.scanned) })
    : t('console.screen.egress.theChainHasNoRecordsInThisRangeTheAuditPhaseWritesOnePerServedRequestADeploymentWithAuditDisabledWritesNone')

  return (
    <>
      <ScreenHeading id="egress" scope={session.scope} />

      <div className="stack">
        <Region title={t('console.screen.keys.search')}>
          <form onSubmit={run}>
            <p className="u-label" style={{ marginBottom: 'var(--afd-s3)' }}>
              {t('console.screen.egress.theSearchStreamsTheAuditChainItDoesNotBuildAnIndexPromptTextIsSearchableOnlyWhen')}{' '}<code className="inline">audit.mode</code>{' '}{t('console.screen.egress.is')}{' '}<code className="inline">full_payload</code>{t('console.screen.egress.empty')}
            </p>
            <div className="filterbar" style={{ marginBottom: 'var(--afd-s3)' }}>
              <input
                className="input"
                id="egress-q"
                type="search"
                aria-label={t('console.screen.egress.fullTextSearch')}
                placeholder={t('console.screen.egress.requestIdActorModelRuleProvider')}
                value={form.q}
                onChange={event => setForm(current => ({ ...current, q: event.target.value }))}
              />
              <BusyButton
                className="btn btn--primary"
                type="submit"
                busy={page.isFetching}
                icon={<Search size={14} aria-hidden="true" />}
              >
                {t('console.screen.keys.search')}
              </BusyButton>
              <button className="btn btn--ghost" type="button" onClick={reset}>
                <RotateCcw size={14} aria-hidden="true" /> {t('console.screen.egress.reset')}
              </button>
            </div>

            <div className="filterbar" style={{ marginBottom: 'var(--afd-s2)' }} role="group" aria-label={t('console.common.status')}>
              <span className="u-label">{t('console.screen.egress.decisionStatus')}</span>
              {STATUSES.map((status) => {
                const pressed = form.statuses.includes(status.id)
                return (
                  <button
                    key={status.id}
                    className={pressed ? 'btn btn--primary' : 'btn'}
                    type="button"
                    aria-pressed={pressed}
                    onClick={() => toggleStatus(status.id)}
                  >
                    {t(status.label)}
                  </button>
                )
              })}
              <span className="u-label">{t('console.screen.egress.allStatusesWhenNoneIsSelected')}</span>
            </div>

            <div style={{ marginBottom: 'var(--afd-s2)' }}>
              <span className="u-label">{t('console.screen.egress.filterCriteria')}</span>
            </div>
            <div className="filterbar" style={{ marginBottom: 'var(--afd-s2)', alignItems: 'flex-start' }} role="group" aria-label={t('console.screen.egress.apiKey')}>
              <span className="u-label" style={{ paddingTop: 6 }}>{t('console.screen.egress.apiKey2')}</span>
              {canReadKeys ? (
                <div style={{ width: 240 }}>
                  <SearchableTargetSelect
                    id="egress-key-search"
                    kind={t('console.screen.egress.apiKey')}
                    showId={false}
                    keepSelected={false}
                    emptyLabel={t('console.screen.egress.anyKey')}
                    items={keyItems}
                    value={form.key}
                    onChange={key => setForm(current => ({ ...current, key }))}
                  />
                </div>
              ) : (
                <>
                  <input
                    className="input"
                    id="egress-key-search"
                    type="search"
                    disabled
                    readOnly
                    aria-label={t('console.screen.egress.apiKeyFilter')}
                    placeholder={t('console.screen.egress.unavailableNeedsKeyRead')}
                    style={{ width: 190 }}
                  />
                  <span className="u-label">{t('console.screen.egress.apiKeyPickerUnavailableKeyRead')}</span>
                </>
              )}
            </div>
            <div className="filterbar" style={{ marginBottom: 'var(--afd-s2)' }}>
              <select
                className="input"
                aria-label={t('console.screen.egress.timeRange')}
                value={form.preset}
                onChange={event => setForm(current => ({ ...current, preset: event.target.value as Preset }))}
              >
                {PRESETS.map(preset => <option key={preset.id} value={preset.id}>{t(preset.label)}</option>)}
              </select>
              {form.preset === 'custom' ? (
                <>
                  <input
                    className="input"
                    type="datetime-local"
                    aria-label={t('console.screen.egress.from')}
                    value={form.since}
                    onChange={event => setForm(current => ({ ...current, since: event.target.value }))}
                  />
                  <input
                    className="input"
                    type="datetime-local"
                    aria-label={t('console.screen.egress.to')}
                    value={form.until}
                    onChange={event => setForm(current => ({ ...current, until: event.target.value }))}
                  />
                </>
              ) : null}
              <select
                className="input"
                aria-label={t('console.common.model')}
                value={form.model}
                onChange={event => setForm(current => ({ ...current, model: event.target.value }))}
                style={{ width: 170 }}
              >
                <option value="">{t('console.screen.egress.anyModel')}</option>
                {modelChoices.map(model => <option key={model} value={model}>{model}</option>)}
              </select>
              <select
                className="input"
                aria-label={t('console.common.rule')}
                value={form.rule}
                onChange={event => setForm(current => ({ ...current, rule: event.target.value }))}
                style={{ width: 170 }}
              >
                <option value="">{t('console.screen.egress.anyRule')}</option>
                {ruleChoices.map(rule => <option key={rule} value={rule}>{rule}</option>)}
              </select>
              <select
                className="input"
                aria-label={t('console.screen.egress.surface')}
                value={form.surface}
                onChange={event => setForm(current => ({ ...current, surface: event.target.value }))}
              >
                <option value="">{t('console.screen.egress.anySurface')}</option>
                {SURFACES.map(surface => <option key={surface} value={surface}>{surface}</option>)}
              </select>
              <label className="u-label" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={form.degraded}
                  onChange={event => setForm(current => ({ ...current, degraded: event.target.checked }))}
                />
                {t('console.screen.egress.degradedOnly')}
              </label>
              <select
                className="input"
                aria-label={t('console.screen.audit.rowsPerPage')}
                value={String(form.limit)}
                onChange={event => setForm(current => ({ ...current, limit: Number(event.target.value) }))}
              >
                {LIMITS.map(value => <option key={value} value={value}>{t('console.screen.audit.nRows', { n: value })}</option>)}
              </select>
            </div>

            {rangeError === undefined ? null : (
              <div role="alert">
                <Callout variant="warn" title={t('console.screen.audit.theRangeIsNotUsable')}>{rangeError}</Callout>
              </div>
            )}
          </form>
        </Region>

        <Region
          title={t('console.screen.egress.decisions')}
          flush
          footer={active && page.data !== undefined ? (
            <span>
              {t('console.screen.egress.nShownMMatchedSRecordsScannedChain', { n: num(entries.length), m: num(page.data.matched), s: num(page.data.scanned) })} <span className="u-mono">{page.data.chainId}</span>
              {page.isFetching ? <span role="status" aria-live="polite">{' · '}{t('console.screen.egress.searching')}</span> : null}
            </span>
          ) : undefined}
        >
          {active ? (
            queryState(page, {
              subject: 'the egress decisions',
              capability: 'audit:read',
            }) ?? (pendingPage
              ? (
                <StateBlock
                  variant="loading"
                  title={t('console.screen.egress.readingTheEgressDecisions')}
                  body={t('console.screen.egress.thePreviousPageIsHeldWhileTheChainIsWalkedItIsNotTheResultOfThisSearch')}
                />
              )
              : noMatch || entries.length === 0
              ? (
                <StateBlock
                  variant="empty"
                  title={t('console.screen.egress.noDecisionMatches')}
                  body={emptyBody}
                />
              )
              : (
                <>
                <table className="tbl" aria-label={t('console.screen.egress.decisions')}>
                  <thead>
                    <tr>
                      {COLUMNS.map(column => (
                        <SortHeader
                          key={column.id}
                          label={t(column.label)}
                          column={column.id}
                          sort={sort}
                          onSort={onSort}
                        />
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedEntries.map(entry => (
                      <tr key={entry.seq}>
                        <td>
                          <button className="rowbtn" type="button" onClick={() => open(entry)}>
                            {entry.requestId || `#${entry.seq}`}<RowChevron />
                          </button>
                        </td>
                        <td>{when(entry.at)}</td>
                        <td><StatusChip entry={entry} /></td>
                        <td>{entry.guardrail.mode} · {entry.guardrail.surface}</td>
                        <td>{rulesText(entry.guardrail) === '—' ? <MissingValue /> : rulesText(entry.guardrail)}</td>
                        <td>{keyNameOf(entry, allKeys) === '—' ? <MissingValue /> : keyNameOf(entry, allKeys)}</td>
                        <td>{entry.servedModel ?? entry.model ?? <MissingValue />}</td>
                        <td>
                          {entry.outcome === undefined
                            ? <MissingValue />
                            : <Chip kind={entry.outcome === 'allow' ? 'ok' : entry.outcome === 'deny' ? 'danger' : 'warn'}>{entry.outcome}</Chip>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager
                  page={Math.floor(offset / limit)}
                  pageSize={limit}
                  total={page.data.matched}
                  onPrevious={() => goto(Math.max(0, offset - limit))}
                  onNext={() => goto(offset + limit)}
                  onPage={target => goto(target * limit)}
                />
                </>
              )))
            : (
              <StateBlock
                variant="empty"
                title={t('console.screen.egress.noSearchHasRun')}
                body={t('console.screen.egress.nothingIsLoadedUntilYouSearchSoThisTableStartsEmptyByDesignSearchARequestIdAnActorAModelOrARuleChooseAStatusAndATimeRangeToNarrowItABlockedRequestShowsItsRuleIdsAndOpensTheFullDecisionIncludingTheMatchedChannels')}
              />
            )}
        </Region>
      </div>

      {validSeq ? (
        <DetailDrawer detail={detail.data} query={detail} onClose={close} />
      ) : null}
    </>
  )
}
