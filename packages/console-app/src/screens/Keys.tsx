/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Check, Copy, Plus, RotateCw, Search } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import type { Translate } from '../lib/translate.ts'
import { can } from '../lib/manifest.ts'
import {
  getBudgets,
  getCatalog,
  issueKey,
  listKeys,
  listOrgUnits,
  listVirtualModels,
  revokeKey,
  rotateKey,
  VIRTUAL_MODEL_DISABLED,
} from '../lib/api.ts'
import type {
  BudgetTag,
  IssuedKey,
  IssueKeyInput,
  KeyRecord,
  OrgUnit,
  VirtualModelSummary,
} from '../lib/api.ts'
import {
  ALL_OPERATIONS,
  DIRECT_PAIR_GRANT_NOTE,
  GATEWAY_OPERATIONS,
  OPERATION_VOCABULARY,
  VIRTUAL_MODEL_LIVE_NOTE,
  allImplies,
  modelAddresses,
  resolveEntitlement,
  virtualModelRefs,
} from '../lib/entitlement.ts'
import type { EntitlementsCatalogue } from '../lib/entitlement.ts'
import { budgetTagDisplayName, budgetTagList } from '../lib/budget-tags.ts'
import { when } from '../lib/format.ts'
import { displayPath } from '../lib/org-path.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip, PublicationChip, Tag } from '../components/ui/Chip.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { FilterChip } from '../components/ui/FilterChip.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { UnitPicker } from '../components/ui/UnitPicker.tsx'
import type { UnitChoice } from '../components/ui/UnitPicker.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { PAGE_SIZE, Pager, pageRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { RowChevron } from '../components/ui/RowChevron.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { patchSearch, useScreenSearch } from '../router.tsx'
import type { SearchPatch } from '../router.tsx'


/** The sortable columns of the key table, and the direction of the active one. */
type KeySortColumn = 'id' | 'name' | 'models' | 'virtualModels' | 'operations' | 'tags' | 'status' | 'created' | 'state'
type KeySort = SortState<KeySortColumn>

/** The text a column sorts by; an empty value sorts before every other value. */
function sortValue(key: KeyRecord, column: KeySortColumn): string {
  switch (column) {
    case 'id': return key.id
    case 'name': return key.name
    case 'models': return (key.models ?? [])[0] ?? ''
    case 'virtualModels': return virtualModelRefs(key)[0] ?? ''
    case 'operations': return (key.operations ?? []).join(', ')
    case 'tags': return budgetTagList(key).join(', ')
    case 'status': return key.disabled ? 'revoked' : 'enabled'
    case 'created': return key.createdAt
    case 'state': return key.state ?? ''
  }
}

/** The Keys screen: list, issue, rotate, revoke. */
export function Keys(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const search = useScreenSearch()
  const [issueOpen, setIssueOpen] = useState(false)
  const [selected, setSelected] = useState<KeyRecord | null>(null)
  const [rotateOpen, setRotateOpen] = useState(false)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [secret, setSecret] = useState<{ title: string; plaintext: string; id: string } | null>(null)

  const keys = useQuery({ queryKey: ['keys'], queryFn: ({ signal }) => listKeys(signal) })
  const canReadOrg = can(session.capabilities, 'org:read')
  const units = useQuery({
    queryKey: ['org', 'units'],
    queryFn: ({ signal }) => listOrgUnits(signal),
    enabled: canReadOrg,
  })
  // A key's effective pairs need the virtual-model catalogue; a key admin
  // without policy:read still sees the raw lists, and the panel says what it
  // cannot resolve rather than drawing an empty entitlement.
  const canReadPolicy = can(session.capabilities, 'policy:read')
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal), enabled: canReadPolicy })
  const virtualModels = useQuery({ queryKey: ['registry', 'virtual-models'], queryFn: ({ signal }) => listVirtualModels(signal), enabled: canReadPolicy })
  const canReadBudgets = can(session.capabilities, 'budget:read')
  const budgets = useQuery({ queryKey: ['budgets'], queryFn: ({ signal }) => getBudgets(signal), enabled: canReadBudgets })
  const catalogue: EntitlementsCatalogue | undefined = catalog.data === undefined || virtualModels.data === undefined
    ? undefined
    : { virtualModels: virtualModels.data.virtualModels, models: catalog.data.models }
  const canIssue = can(session.capabilities, 'key:issue')
  const canRotate = can(session.capabilities, 'key:rotate')
  const canRevoke = can(session.capabilities, 'key:revoke')

  const showAll = search.status === 'all'
  // The URL holds the applied query; the input edits a draft until Search is
  // clicked. Typing alone never re-filters the table.
  const queryText = search.q ?? ''
  const [draft, setDraft] = useState(queryText)
  useEffect(() => { setDraft(queryText) }, [queryText])
  const filtered = useMemo(() => {
    const rows = keys.data ?? []
    const needle = queryText.trim().toLowerCase()
    return rows
      .filter(key => showAll || !key.disabled)
      .filter(key => needle.length === 0 || `${key.name} ${key.principalId} ${key.id}`.toLowerCase().includes(needle))
  }, [keys.data, queryText, showAll])

  const setSearch = (patch: SearchPatch): void => {
    void navigate(patchSearch('keys', patch))
  }

  // Name ascending is the default reading: a key list is scanned by name, and
  // an unsorted table would make an operator hunt for the one they mean.
  const [sort, setSort] = useState<KeySort | null>({ column: 'name', dir: 'asc' })
  const sorted = useMemo(() => {
    if (sort === null) return filtered
    const factor = sort.dir === 'asc' ? 1 : -1
    return [...filtered].sort((left, right) =>
      sortValue(left, sort.column).localeCompare(sortValue(right, sort.column), undefined, {
        numeric: true, sensitivity: 'base',
      }) * factor)
  }, [filtered, sort])
  const onSort = (column: KeySortColumn): void => {
    setSort(current => toggleSort(current, column))
    setSearch({ offset: '0' })
  }

  // The URL offset is the one page contract on this screen: a deep link seeds
  // the page, and every pager move writes the offset back. The shared Pager
  // renders from that same page, so there is no second piece of page state.
  const offset = Math.max(0, Number(search.offset ?? '0') || 0)
  const page = Math.floor(offset / PAGE_SIZE)
  const goToPage = (next: number): void => setSearch({ offset: String(Math.max(0, next) * PAGE_SIZE) })
  const shown = pageRows(sorted, page)
  const applySearch = (): void => setSearch({ q: draft.trim(), offset: '0' })

  const invalidate = (): void => { void queryClient.invalidateQueries({ queryKey: ['keys'] }) }

  const issue = useMutation({
    mutationFn: issueKey,
    onSuccess: (issued: IssuedKey) => {
      setIssueOpen(false)
      setSecret({ title: 'console.screen.keys.keyIssued', plaintext: issued.plaintext, id: issued.record.id })
      invalidate()
      toast(t('console.screen.keys.keyIssuedThePlaintextIsShownOnce'))
    },
    onError: error => toast(error.message, 'danger'),
  })

  const rotate = useMutation({
    mutationFn: ({ id, overlapMs }: { id: string; overlapMs: number }) => rotateKey(id, overlapMs),
    onSuccess: (issued: IssuedKey) => {
      setRotateOpen(false)
      setSelected(null)
      setSecret({ title: 'console.screen.keys.keyRotated', plaintext: issued.plaintext, id: issued.record.id })
      invalidate()
      toast(t('console.screen.keys.keyRotatedThePredecessorVerifiesThroughTheOverlap'))
    },
    onError: error => toast(error.message, 'danger'),
  })

  const revoke = useMutation({
    mutationFn: (id: string) => revokeKey(id),
    onSuccess: () => {
      setRevokeOpen(false)
      setSelected(null)
      invalidate()
      toast(t('console.screen.keys.keyRevokedPresentingItNowReturns401'), 'danger')
    },
    onError: error => toast(error.message, 'danger'),
  })

  return (
    <>
      <ScreenHeading id="keys" scope={session.scope} />

      <div className="filterbar">
        <input
          className="input"
          id="keySearch"
          type="search"
          placeholder={t('console.screen.keys.searchNameIdPrincipal')}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') applySearch() }}
        />
        <select
          className="input"
          id="keyStatus"
          value={showAll ? 'all' : 'active'}
          onChange={event => setSearch({ status: event.target.value, offset: '0' })}
        >
          <option value="active">{t('console.screen.keys.enabled')}</option>
          <option value="all">{t('console.screen.keys.all')}</option>
        </select>
        {queryText.length > 0 ? (
          <FilterChip label={t('console.screen.keys.searchQ', { q: queryText })} onRemove={() => { setSearch({ q: '', offset: '0' }); setDraft('') }} />
        ) : null}
        {showAll ? (
          <FilterChip label={t('console.screen.keys.statusAll')} onRemove={() => setSearch({ status: '', offset: '0' })} />
        ) : null}
        <button className="btn btn--primary" type="button" onClick={applySearch}>
          <Search size={13} aria-hidden="true" /> {t('console.screen.keys.search')}
        </button>
      </div>

      <Region
        title={t('console.screen.keys.title')}
        actions={(
          <button
            className="btn btn--primary"
            type="button"
            disabled={!canIssue}
            title={canIssue ? t('console.screen.keys.issueAKey') : t('console.screen.keys.needsKeyIssue')}
            onClick={() => setIssueOpen(true)}
          >
            <Plus size={12} aria-hidden="true" /> {t('console.screen.keys.issueKey')}
          </button>
        )}
        flush
      >
        {queryState(keys, { subject: t('console.screen.keys.theKeyList'), capability: 'key:read' }) ?? (
          filtered.length === 0
            ? (
              <StateBlock
                variant="empty"
                title={keys.data!.length === 0 ? t('console.screen.keys.noKeyHasBeenIssuedYet') : t('console.common.noKeyMatchesThatFilter')}
                body={keys.data!.length === 0
                  ? t('console.screen.keys.issueAKeyAndItAppearsHereThePlaintextIsReturnedOnceInTheDialog')
                  : t('console.screen.keys.clearTheFilterToSeeEveryKeyInThisTenant')}
                action={<button className="btn" type="button" onClick={() => { setSearch({ q: '', status: 'all', offset: '0' }); setDraft('') }}>{t('console.screen.keys.clearFilter')}</button>}
              />
            )
            : (
              <>
                <p className="u-label table-prompt">{t('console.screen.keys.thePlaintextIsShownOnceAndSpendIsAttributedByBudgetTag')}</p>
                <KeysTable keys={shown} catalogue={catalogue} tags={budgets.data?.tags ?? []} onOpen={setSelected} sort={sort} onSort={onSort} t={t} />
                <Pager page={page} total={filtered.length} onPrevious={() => goToPage(page - 1)} onNext={() => goToPage(page + 1)} onPage={goToPage} />
              </>
            )
        )}
      </Region>

      <IssueDialog
        open={issueOpen}
        busy={issue.isPending}
        units={units.data ?? []}
        catalogue={catalogue}
        virtualModels={virtualModels.data?.virtualModels ?? []}
        tags={budgets.data?.tags ?? []}
        canReadCatalogue={canReadPolicy}
        canReadTags={canReadBudgets}
        canReadOrg={canReadOrg}
        t={t}
        onClose={() => setIssueOpen(false)}
        onIssue={input => issue.mutate(input)}
      />

      <Dialog
        open={selected !== null && !rotateOpen && !revokeOpen}
        onClose={() => setSelected(null)}
        title={selected?.name ?? t('console.screen.keys.key')}
        variant="drawer"
        footer={selected === null ? null : (
          <>
            <button className="btn" type="button" onClick={() => setSelected(null)}>{t('console.common.close')}</button>
            <button className="btn" type="button" disabled={!canRotate} title={canRotate ? t('console.screen.keys.rotateThisKey') : t('console.screen.keys.needsKeyRotate')} onClick={() => setRotateOpen(true)}>{t('console.screen.keys.rotate')}</button>
            <button className="btn btn--danger" type="button" disabled={!canRevoke} title={canRevoke ? t('console.screen.keys.revokeThisKey') : t('console.screen.keys.needsKeyRevoke')} onClick={() => setRevokeOpen(true)}>{t('console.screen.keys.revoke')}</button>
          </>
        )}
      >
        {selected !== null ? <KeyDetails record={selected} catalogue={catalogue} tags={budgets.data?.tags ?? []} t={t} /> : null}
      </Dialog>

      <RotateDialog
        open={rotateOpen && selected !== null}
        record={selected}
        busy={rotate.isPending}
        t={t}
        onClose={() => setRotateOpen(false)}
        onRotate={(overlapMs) => { if (selected !== null) rotate.mutate({ id: selected.id, overlapMs }) }}
      />

      <RevokeDialog
        open={revokeOpen && selected !== null}
        record={selected}
        busy={revoke.isPending}
        t={t}
        onClose={() => setRevokeOpen(false)}
        onRevoke={() => { if (selected !== null) revoke.mutate(selected.id) }}
      />

      <SecretDialog
        secret={secret}
        t={t}
        onClose={() => setSecret(null)}
        onCopied={() => toast(t('console.screen.keys.copiedToTheClipboard'))}
      />
    </>
  )
}

/** The whole row is the detail affordance; nested controls keep their own clicks. */
function rowLinkProps(label: string, onOpen: () => void): {
  readonly className: string
  readonly tabIndex: number
  readonly 'aria-label': string
  readonly onClick: (event: ReactMouseEvent<HTMLTableRowElement>) => void
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLTableRowElement>) => void
} {
  return {
    className: 'rowlink',
    tabIndex: 0,
    'aria-label': label,
    onClick: (event) => {
      if ((event.target as HTMLElement).closest('button, a, input, select, textarea') !== null) return
      onOpen()
    },
    onKeyDown: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen() }
    },
  }
}

function KeysTable({ keys, catalogue, tags, onOpen, sort, onSort, t }: {
  readonly keys: readonly KeyRecord[]
  readonly catalogue: EntitlementsCatalogue | undefined
  readonly tags: readonly BudgetTag[]
  readonly onOpen: (key: KeyRecord) => void
  readonly sort: KeySort | null
  readonly onSort: (column: KeySortColumn) => void
  readonly t: Translate
}): ReactNode {
  const open = (key: KeyRecord): void => onOpen(key)
  return (
    <table className="tbl" aria-label={t('console.screen.keys.title')}>
      <thead>
        <tr>
          <SortHeader label={t('console.screen.keys.keyId')} column="id" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.common.name')} column="name" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.keys.directModels')} column="models" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.virtualModels.title')} column="virtualModels" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.common.operations')} column="operations" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.keys.budgetTags')} column="tags" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.common.status')} column="status" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.common.created')} column="created" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.keys.bundleState')} column="state" sort={sort} onSort={onSort} />
          <th scope="col" />
        </tr>
      </thead>
      <tbody>
        {keys.map(key => (
          <tr key={key.id} {...rowLinkProps(t('console.screen.keys.openDetailsForNameId', { name: key.name, id: key.id }), () => open(key))}>
            <td><button className="rowbtn u-mono" type="button" onClick={() => open(key)}>{key.id}</button></td>
            <td>{key.name}</td>
            <td><DirectModelsCell record={key} /></td>
            <td><VirtualModelsCell record={key} /></td>
            <td><OperationsCell record={key} catalogue={catalogue} t={t} /></td>
            <td><TagList tags={budgetTagList(key)} knownTags={tags} /></td>
            <td>{key.disabled ? <Chip kind="mute">revoked</Chip> : <Chip kind="ok">enabled</Chip>}</td>
            <td>{when(key.createdAt)}</td>
            <td><PublicationChip state={key.state} /></td>
            <td className="actions">
              <button
                className="iconbtn"
                type="button"
                aria-label={t('console.screen.keys.openDetailsForNameId', { name: key.name, id: key.id })}
                title={t('console.screen.keys.openDetailsForNameId', { name: key.name, id: key.id })}
                onClick={() => open(key)}
              ><RowChevron /></button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** The direct grant: the first `<provider>/<model>` pair with its total count. */
function DirectModelsCell({ record }: { readonly record: KeyRecord }): ReactNode {
  const direct = record.models ?? []
  if (direct.length === 0) return <MissingValue />
  return <>{direct[0]} ({direct.length})</>
}

/** The virtual-model grant: the live refs that make the VM addresses callable. */
function VirtualModelsCell({ record }: { readonly record: KeyRecord }): ReactNode {
  const refs = virtualModelRefs(record)
  if (refs.length === 0) return <MissingValue />
  return <span>{refs.map(id => <Tag key={id} kind="accent">{id}</Tag>)}</span>
}

/** The operation grant, plus the named state of a key that resolves to nothing. */
function OperationsCell({ record, catalogue, t }: {
  readonly record: KeyRecord
  readonly catalogue: EntitlementsCatalogue | undefined
  readonly t: Translate
}): ReactNode {
  const operations = record.operations ?? []
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span>{operations.length === 0 ? t('console.screen.keys.noOperation') : operations.join(', ')}</span>
      {failsClosed(record, catalogue)
        ? (
          <span>
            <Chip kind="warn">{t('console.screen.keys.failsClosedGrantIsNotCurrent')}</Chip>{' '}
            <span>{t('console.screen.keys.openThisKeyToReviewItsGrantAnOperatorWhoMayIssueKeysCanReissueItWithACurrentModelOrVirtualModelReference')}</span>
          </span>
        )
        : null}
    </div>
  )
}

/** A list of resolved tag chips, or the named empty state. */
function TagList({ tags, knownTags }: { readonly tags: readonly string[]; readonly knownTags: readonly BudgetTag[] }): ReactNode {
  if (tags.length === 0) return <MissingValue />
  return <span>{tags.map(tag => <Tag key={tag}>{budgetTagDisplayName(tag, knownTags)}</Tag>)}</span>
}

/** A value list that shows five rows and scrolls the rest inside the cell. */
function ValueList({ items }: { readonly items: readonly string[] }): ReactNode {
  return (
    <div className="value-list" role="list">
      {items.map(item => <div className="value-list__item" role="listitem" key={item}>{item}</div>)}
    </div>
  )
}

/**
 * Whether a key's entitlement resolves to nothing.
 *
 * The raw form answers without a catalogue; the resolved form also catches a
 * grant whose only pair left the live virtual-model ceiling. When the catalogue is
 * unreadable the panel does not pretend to know.
 */
function failsClosed(record: KeyRecord, catalogue: EntitlementsCatalogue | undefined): boolean {
  if ((record.operations ?? []).length === 0) return true
  if (catalogue === undefined) return (record.models ?? []).length === 0 && virtualModelRefs(record).length === 0
  return resolveEntitlement(record, catalogue).unmigrated
}

function KeyDetails({ record, catalogue, tags, t }: {
  readonly record: KeyRecord
  readonly catalogue: EntitlementsCatalogue | undefined
  readonly tags: readonly BudgetTag[]
  readonly t: Translate
}): ReactNode {
  const vmRefs = virtualModelRefs(record)
  const direct = record.models ?? []
  const operations = record.operations ?? []
  const effective = catalogue === undefined ? undefined : resolveEntitlement(record, catalogue)
  return (
    <>
      <DefinitionList items={[
        [t('console.screen.keys.keyId'), <span key="id">{record.id}</span>],
        [t('console.common.name'), record.name],
        [t('console.common.principal'), <span key="principal">{record.principalId} <span className="u-label">{record.principalType.replace('_', ' ')}</span></span>],
        [t('console.common.environment'), record.environment],
        [t('console.screen.keys.orgPath'), record.path === undefined ? <span className="u-muted" key="org-path">{t('console.screen.keys.theOrganizationRoot')}</span> : <span key="org-path">{displayPath(record.path)}</span>],
        [t('console.screen.virtualModels.title'), vmRefs.length === 0 ? <MissingValue key="vm" /> : vmRefs.map(id => <Tag key={id} kind="accent">{id}</Tag>)],
        [t('console.screen.keys.directModelRefs'), direct.length === 0 ? <MissingValue key="direct" /> : <ValueList items={direct} />],
        [t('console.common.operations'), operations.length === 0 ? <MissingValue key="operations" /> : operations.map(operation => <Tag key={operation}>{operation}</Tag>)],
        [t('console.screen.keys.effectivePairs'), effective === undefined
          ? <span className="u-muted" key="pairs">{t('console.screen.keys.notResolvedNeedsPolicyReadForTheVirtualModelCatalogue')}</span>
          : effective.pairs.length === 0
            ? <span className="u-muted" key="pairs">{t('console.screen.keys.noneTheKeyFailsClosed')}</span>
            : <ValueList items={effective.pairs} />],
        [t('console.screen.keys.budgetTags'), budgetTagList(record).length === 0
          ? <MissingValue key="tags" />
          : budgetTagList(record).map(tag => <Tag key={tag}>{budgetTagDisplayName(tag, tags)}</Tag>)],
        [t('console.common.status'), record.disabled ? <Chip key="status" kind="mute">revoked</Chip> : <Chip key="status" kind="ok">enabled</Chip>],
        [t('console.common.created'), when(record.createdAt)],
        [t('console.common.updated'), when(record.updatedAt)],
      ]} />
      <SectionSpacer />
      <Callout variant="info" title={t('console.screen.keys.thePlaintextIsNotRetrievable')}>
        {t('console.screen.keys.onlyTheArgon2idHashIsStoredIfTheSecretIsLostRotateTheKeyItCannotBeRecovered')}
      </Callout>
    </>
  )
}

function IssueDialog({ open, busy, units, catalogue, virtualModels, tags, canReadCatalogue, canReadTags, canReadOrg, t, onClose, onIssue }: {
  readonly open: boolean
  readonly busy: boolean
  readonly units: readonly OrgUnit[]
  readonly catalogue: EntitlementsCatalogue | undefined
  readonly virtualModels: readonly VirtualModelSummary[]
  readonly tags: readonly BudgetTag[]
  readonly canReadCatalogue: boolean
  readonly canReadTags: boolean
  readonly canReadOrg: boolean
  readonly t: Translate
  readonly onClose: () => void
  readonly onIssue: (input: IssueKeyInput) => void
}): ReactNode {
  const root = units.find(unit => unit.kind === 'org')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [unitId, setUnitId] = useState(root?.id ?? '')
  const [name, setName] = useState('')
  const [environment, setEnvironment] = useState('live')
  const [principalId, setPrincipalId] = useState('')
  const [models, setModels] = useState<readonly string[]>([])
  const [selectedVirtualModels, setSelectedVirtualModels] = useState<readonly string[]>([])
  const [operations, setOperations] = useState<readonly string[]>([])
  const [budgetTags, setBudgetTags] = useState<readonly string[]>([])
  const [orgPath, setOrgPath] = useState(root?.path ?? '')
  useEffect(() => {
    if (!open) return
    setName('')
    setPrincipalId('')
    setModels([])
    setSelectedVirtualModels([])
    setOperations([])
    setBudgetTags([])
    setOrgPath(root?.path ?? '')
    setUnitId(root?.id ?? '')
  }, [open, root?.path, root?.id])
  const selectedUnit = units.find(unit => unit.path === orgPath)
  const addresses = modelAddresses(catalogue?.models ?? [])
  const catalogueReady = canReadCatalogue && catalogue !== undefined
  const effective = resolveEntitlement(
    { models, virtualModels: selectedVirtualModels, operations },
    catalogue ?? { virtualModels: [], models: [] },
  )
  // The server refuses a zero-model or zero-operation key; say so before
  // submit rather than after a round trip. Without a catalogue the raw lists
  // are the only fact — never a fabricated empty resolution.
  const noModels = catalogueReady ? effective.pairs.length === 0 : models.length === 0 && selectedVirtualModels.length === 0
  const noOperations = operations.length === 0
  const valid = name.trim().length > 0 && !noModels && !noOperations
  const allOn = operations.includes(ALL_OPERATIONS)
  const toggleOperation = (operation: string): void => {
    if (operation === ALL_OPERATIONS) {
      // `All` is a grant beside the operations it does not imply, not a
      // replacement for them: clearing the named list here is what made a key
      // with `All` unable to list models.
      setOperations(current => (current.includes(ALL_OPERATIONS)
        ? current.filter(entry => entry !== ALL_OPERATIONS)
        : [ALL_OPERATIONS, ...current]))
      return
    }
    setOperations(current => (current.includes(operation)
      ? current.filter(entry => entry !== operation)
      : [...current, operation]))
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.keys.issueAKey')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || !valid}
            onClick={() => onIssue({
              name: name.trim(),
              environment,
              ...(principalId.trim().length > 0 ? { principalId: principalId.trim() } : {}),
              ...(models.length > 0 ? { models } : {}),
              ...(selectedVirtualModels.length > 0 ? { virtualModels: selectedVirtualModels } : {}),
              operations,
              ...(budgetTags.length > 0 ? { budgetTags } : {}),
              ...(orgPath.length > 0
                ? { path: orgPath, orgUnitId: unitId || selectedUnit?.id || orgPath.slice(orgPath.lastIndexOf('/') + 1) }
                : {}),
            })}
          >
            <Plus size={12} aria-hidden="true" />{busy ? t('console.screen.keys.issuing') : t('console.screen.keys.issueKey')}
          </button>
        </>
      )}
    >
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="kName">{t('console.common.name')}</label>
        <input className="input" id="kName" value={name} onChange={event => setName(event.target.value)} placeholder={t('console.screen.keys.chatApiStaging')} />
      </div>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="kOrgPath">{t('console.screen.keys.orgPath')}</label>
        <div className="filterbar">
          <input
            className="input input--mono"
            id="kOrgPath"
            value={orgPath === '' ? t('console.screen.keys.theOrganizationRoot') : displayPath(orgPath)}
            readOnly
          />
          <button
            className="btn"
            type="button"
            disabled={!canReadOrg}
            title={canReadOrg ? t('console.screen.keys.chooseTheUnitThisKeyBindsTo') : t('console.screen.keys.needsOrgRead')}
            onClick={() => setPickerOpen(true)}
          >
            {t('console.screen.keys.chooseUnit')}
          </button>
        </div>
      </div>
      <UnitPicker
        open={pickerOpen}
        title={t('console.screen.keys.chooseTheKeySOrgUnit')}
        onClose={() => setPickerOpen(false)}
        onPick={(choice: UnitChoice) => {
          const unit = units.find(entry => entry.id === choice.id)
          setOrgPath(unit?.path ?? orgPath)
          setUnitId(choice.id)
        }}
      />
      <div className="formgrid">
        <div className="field">
          <label htmlFor="kEnv">{t('console.common.environment')}</label>
          <select className="input" id="kEnv" value={environment} onChange={event => setEnvironment(event.target.value)}>
            <option value="live">live</option>
            <option value="test">test</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="kPrincipal">{t('console.common.principal')}</label>
          <input className="input" id="kPrincipal" value={principalId} onChange={event => setPrincipalId(event.target.value)} placeholder={t('console.screen.keys.svcChatApiOptional')} />
        </div>
      </div>

      <h3 className="region__title" style={{ marginTop: 'var(--afd-s4)', marginBottom: 'var(--afd-s2)' }}>{t('console.screen.keys.entitlement')}</h3>
      <p className="u-label" style={{ marginTop: 0 }}>
        {t('console.screen.keys.twoGrantsTwoAddressesAVirtualModelReferenceMakesTheVirtualModelAddressCallableAndExpandsToTheVirtualModelSPairsADirectPairMakesOnlyItsPinnedAddressCallableOperationsAreTheKeySOwnGrantAndAreNeverWidenedByAVirtualModel')}
      </p>

      <fieldset className="field" style={{ border: 0, padding: 0, margin: '0 0 var(--afd-s3)' }}>
        <legend>{t('console.screen.keys.virtualModelsTheVirtualModelAddressGrant')}</legend>
        <p className="u-label" style={{ marginTop: 0 }}>{t(VIRTUAL_MODEL_LIVE_NOTE)}</p>
        {!canReadCatalogue
          ? <span className="u-muted">{t('console.screen.keys.theVirtualModelCatalogueNeedsPolicyReadAVirtualModelCannotBePickedHere')}</span>
          : virtualModels.length === 0
            ? <span className="u-muted">{t('console.screen.keys.noVirtualModelIsPublishedADirectAddressStillNeedsAPairSomeVirtualModelCarriesTheCeiling')}</span>
            : (
              <div role="group" aria-label={t('console.screen.virtualModels.title')} style={{ maxHeight: 150, overflowY: 'auto' }}>
                {virtualModels.map(virtualModel => (
                  <label key={virtualModel.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      aria-label={virtualModel.id}
                      checked={selectedVirtualModels.includes(virtualModel.id)}
                      disabled={virtualModel.disabled}
                      onChange={() => setSelectedVirtualModels(current => (current.includes(virtualModel.id)
                        ? current.filter(entry => entry !== virtualModel.id)
                        : [...current, virtualModel.id]))}
                    />
                    <span className="u-mono">{virtualModel.id}</span>
                    <span className="u-label">{virtualModel.models.map(entry => entry.model).join(' → ')}</span>
                    {virtualModel.referencingKeys > 0 ? <span className="u-label">{t('console.screen.keys.nKeyS', { n: virtualModel.referencingKeys })}</span> : null}
                    {virtualModel.disabled ? <Chip kind="mute">{t('console.screen.keys.disabled403Code', { code: VIRTUAL_MODEL_DISABLED })}</Chip> : null}
                  </label>
                ))}
              </div>
            )}
      </fieldset>

      <fieldset className="field" style={{ border: 0, padding: 0, margin: '0 0 var(--afd-s3)' }}>
        <legend>{t('console.screen.keys.directModelAddressesTheProviderModelGrant')}</legend>
        <p className="u-label" style={{ marginTop: 0 }}>{t(DIRECT_PAIR_GRANT_NOTE)}</p>
        {!canReadCatalogue
          ? <span className="u-muted">{t('console.screen.keys.theModelCatalogueNeedsPolicyReadAnAddressCannotBePickedHere')}</span>
          : addresses.length === 0
            ? <span className="u-muted">{t('console.screen.keys.theRegistryReportsNoModelTargetYet')}</span>
            : (
              <div role="group" aria-label={t('console.screen.keys.directModelAddresses')} style={{ maxHeight: 150, overflowY: 'auto' }}>
                {addresses.map(address => (
                  <label key={address} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={models.includes(address)}
                      onChange={() => setModels(current => (current.includes(address)
                        ? current.filter(entry => entry !== address)
                        : [...current, address]))}
                    />
                    <span className="u-mono">{address}</span>
                  </label>
                ))}
              </div>
            )}
      </fieldset>

      <fieldset className="field" style={{ border: 0, padding: 0, margin: '0 0 var(--afd-s3)' }}>
        <legend>{t('console.common.operations')}</legend>
        <p className="u-label" style={{ marginTop: 0 }}>
          <strong>All</strong>{' '}{t('console.screen.keys.coversEveryModelSupportedOperationAndModelDiscovery')}
          {' ('}<span className="u-mono">models:list</span>{')'}{t('console.screen.keys.soAClientCanAsk')}{' '}
          <span className="u-mono">/v1/models</span>{' '}{t('console.screen.keys.beforeItAsksForACompletionTheGatewayOwnedFamiliesAreNeverImpliedTickThemBesideIt')}
        </p>
        <div role="group" aria-label={t('console.common.operations')} style={{ maxHeight: 170, overflowY: 'auto' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={operations.includes(ALL_OPERATIONS)} onChange={() => toggleOperation(ALL_OPERATIONS)} />
            <span><strong>All</strong> — {t('console.screen.keys.everyModelSupportedOperationAndModelDiscoveryNeverTheGatewayOwnedOnes')}</span>
          </label>
          {OPERATION_VOCABULARY.map((operation) => {
            // `All` already covers a model-supported operation, and the server
            // refuses a grant that names one anyway (two readings). Showing it
            // as covered, rather than letting a tick fail the request, is the
            // honest form.
            const covered = allOn && allImplies(operation)
            return (
              <label key={operation} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  aria-label={operation}
                  checked={covered || operations.includes(operation)}
                  disabled={covered}
                  onChange={() => toggleOperation(operation)}
                />
                <span className="u-mono">{operation}</span>
                {covered
                  ? <span className="u-label">{t('console.screen.keys.coveredByAll')}</span>
                  : GATEWAY_OPERATIONS.includes(operation)
                    ? <span className="u-label">{t('console.screen.keys.gatewayOwnedExplicitOnly')}</span>
                    : null}
              </label>
            )
          })}
        </div>
      </fieldset>

      <fieldset className="field" style={{ border: 0, padding: 0, margin: '0 0 var(--afd-s3)' }}>
        <legend>{t('console.screen.keys.budgetTags')}</legend>
        {!canReadTags
          ? <span className="u-muted">{t('console.screen.keys.theTagListNeedsBudgetRead')}</span>
          : tags.length === 0
            ? <span className="u-muted">{t('console.screen.keys.noBudgetTagExistsTheKeyIsLimitedByItsTreeNodeKeyAndPrincipalBudgetsOnly')}</span>
            : (
              <div role="group" aria-label={t('console.screen.keys.budgetTags')} style={{ maxHeight: 130, overflowY: 'auto' }}>
                {tags.map(tag => (
                  <label key={tag.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={budgetTags.includes(tag.id)}
                      onChange={() => setBudgetTags(current => (current.includes(tag.id)
                        ? current.filter(entry => entry !== tag.id)
                        : [...current, tag.id]))}
                    />
                    <span>{tag.name}</span> <span className="u-mono u-label">{tag.id}</span>
                  </label>
                ))}
              </div>
            )}
        <span className="u-muted">{t('console.screen.keys.eachTagIsAnIndependentGateWithNoneSelectedTheNodeSDefaultApplies')}</span>
      </fieldset>

      <SectionSpacer />
      <div role="status" aria-live="polite">
        <Callout variant="info" title={t('console.screen.keys.effectiveEntitlement')}>
          {!catalogueReady
            ? <div>{t('console.screen.keys.theEffectivePairsNeedTheVirtualModelCatalogue')} (<span className="u-mono">policy:read</span>{t('console.screen.keys.theRawListsAreSentUnchanged')}</div>
            : (
              <>
                <div>
                  {t('console.screen.keys.virtualModelAddresses')}{' '}
                  {effective.virtualModels.length === 0
                    ? <span className="u-muted">{t('console.screen.keys.noneADirectPairDoesNotGrantOne')}</span>
                    : <span className="u-mono">{effective.virtualModels.join(', ')}</span>}
                </div>
                {effective.pairs.length === 0
                  ? <StateBlock variant="empty" title={t('console.screen.keys.noModelResolves')} body={<>{t('console.screen.keys.theServerRefusesThisKeyWith')} <span className="u-mono">empty_key_models</span>.</>} />
                  : <div>{t('console.screen.keys.callablePairs')} <span className="u-mono">{effective.pairs.join(', ')}</span></div>}
              </>
            )}
          <div>
            {effective.operations.length === 0
              ? <StateBlock variant="empty" title={t('console.screen.keys.noOperationGranted')} body={<>{t('console.screen.keys.theServerRefusesThisKeyWith')} <span className="u-mono">empty_key_operations</span>.</>} />
              : <>{t('console.screen.keys.operations')} <span className="u-mono">{effective.operations.join(', ')}</span></>}
          </div>
        </Callout>
      </div>

      {noModels && (selectedVirtualModels.length > 0 || models.length > 0)
        ? <p role="alert" className="u-label">{t('console.screen.keys.thisSelectionResolvesToZeroModelsADirectRefCountsOnlyWhileAVirtualModelStillCarriesItsPairChooseAVirtualModelOrAnAddressAVirtualModelCarries')}</p>
        : null}
      {noOperations && operations.length > 0
        ? <p role="alert" className="u-label">{t('console.screen.keys.thisSelectionGrantsZeroOperationsTheServerAcceptsChooseAnOperationOrAll')}</p>
        : null}

      <Callout variant="warn" spaced title={t('console.screen.keys.thePlaintextIsShownOnce')}>
        {t('console.screen.keys.itIsStoredAsAnArgon2idHashIfItIsLostRotateTheKeyItCannotBeRecovered')}
      </Callout>
    </Dialog>
  )
}

function RotateDialog({ open, record, busy, t, onClose, onRotate }: {
  readonly open: boolean
  readonly record: KeyRecord | null
  readonly busy: boolean
  readonly t: Translate
  readonly onClose: () => void
  readonly onRotate: (overlapMs: number) => void
}): ReactNode {
  const [overlap, setOverlap] = useState(3_600_000)
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.keys.rotateKey')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--primary" type="button" disabled={busy} onClick={() => onRotate(overlap)}><RotateCw size={12} aria-hidden="true" />{busy ? t('console.screen.keys.rotating') : t('console.screen.keys.rotate')}</button>
        </>
      )}
    >
      <Callout variant="info" spaced title={t('console.screen.keys.theOldSecretStaysValidDuringTheOverlap')}>
        {t('console.screen.keys.aDeployThatCachedTheOldValueKeepsWorkingForTheWindowYouChooseAfterItThePredecessorIsRejected')}
      </Callout>
      <div className="field">
        <label htmlFor="overlapMs">{t('console.screen.keys.overlapWindow')}</label>
        <select className="input" id="overlapMs" value={overlap} onChange={event => setOverlap(Number(event.target.value))}>
          <option value={0}>{t('console.screen.keys.noOverlapCutOverImmediately')}</option>
          <option value={3_600_000}>{t('console.screen.keys.1Hour')}</option>
          <option value={86_400_000}>{t('console.screen.keys.24Hours')}</option>
          <option value={604_800_000}>{t('console.screen.keys.7Days')}</option>
        </select>
      </div>
      <p className="u-label" style={{ marginTop: 'var(--afd-s3)' }}>{t('console.screen.keys.key2')} <span className="u-mono">{record?.id ?? <MissingValue />}</span></p>
    </Dialog>
  )
}

function RevokeDialog({ open, record, busy, t, onClose, onRevoke }: {
  readonly open: boolean
  readonly record: KeyRecord | null
  readonly busy: boolean
  readonly t: Translate
  readonly onClose: () => void
  readonly onRevoke: () => void
}): ReactNode {
  const [typed, setTyped] = useState('')
  useEffect(() => { if (open) setTyped('') }, [open])
  const expected = record?.id ?? ''
  const matches = expected.length > 0 && typed === expected
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.keys.revokeKey')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--danger" type="button" disabled={busy || !matches} onClick={onRevoke}>{busy ? t('console.screen.keys.revoking') : t('console.screen.keys.revoke')}</button>
        </>
      )}
    >
      <Callout variant="danger" spaced title={t('console.screen.keys.revokingIsImmediate')}>
        {t('console.screen.keys.requestsPresentingThisKeyStartFailingWith401TheMomentThisIsConfirmedInFlightRequestsAreNotInterrupted')}
      </Callout>
      <div className="field">
        <label htmlFor="confirmKeyId">{t('console.screen.keys.typeTheKeyIdToConfirm')}</label>
        <p className="u-label">{t('console.screen.keys.keyId')} <span className="u-mono">{record?.id ?? <MissingValue />}</span></p>
        <input className="input input--mono" id="confirmKeyId" value={typed} onChange={event => setTyped(event.target.value)} placeholder={t('console.screen.keys.typeTheKeyIdToConfirm')} autoComplete="off" />
      </div>
    </Dialog>
  )
}

function SecretDialog({ secret, t, onClose, onCopied }: {
  readonly secret: { title: string; plaintext: string; id: string } | null
  readonly t: Translate
  readonly onClose: () => void
  readonly onCopied: () => void
}): ReactNode {
  const copy = async (): Promise<void> => {
    if (secret === null) return
    try {
      await navigator.clipboard.writeText(secret.plaintext)
    } catch {
      // A browser without the clipboard permission still shows the secret;
      // the operator can select it. Copy is a convenience, not the guarantee.
    }
    onCopied()
  }
  return (
    <Dialog
      open={secret !== null}
      onClose={onClose}
      title={secret?.title === 'console.screen.keys.keyRotated' ? t('console.screen.keys.keyRotated') : t('console.screen.keys.keyIssued')}
      footer={<button className="btn btn--primary" type="button" onClick={onClose}><Check size={12} aria-hidden="true" /> {t('console.screen.keys.iHaveCopiedIt')}</button>}
    >
      <Callout variant="danger" spaced title={t('console.screen.keys.copyItNow')}>
        {t('console.screen.keys.thisIsTheOnlyTimeThePlaintextIsShownClosingThisDialogDiscardsItPermanently')}
      </Callout>
      <div className="secret">
        <span id="secretText">{secret?.plaintext ?? ''}</span>
        <button className="btn btn--ghost" type="button" style={{ marginLeft: 'auto' }} onClick={() => { void copy() }}>
          <Copy size={13} aria-hidden="true" /><span>{t('console.common.copy')}</span>
        </button>
      </div>
      <DefinitionList items={[
        [t('console.screen.keys.keyId'), <span className="u-mono" key="id">{secret?.id ?? <MissingValue />}</span>],
        [t('console.screen.keys.shown'), <Chip key="once" kind="ok">{t('console.screen.keys.shownOnce')}</Chip>],
      ]} />
    </Dialog>
  )
}
