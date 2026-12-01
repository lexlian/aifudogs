/* SPDX-License-Identifier: Apache-2.0 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent as ReactChangeEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Save, Trash2, X } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { can } from '../lib/manifest.ts'
import { displayPath } from '../lib/org-path.ts'
import {
  createOrgKind,
  createUnit,
  deleteOrgKind,
  deleteUnit,
  listOrgKinds,
  listOrgUnitChildren,
  renameUnit,
  setOrgCode,
  updateOrgKind,
} from '../lib/api.ts'
import type { OrgUnit, OrgUnitKind, OrgUnitNode } from '../lib/api.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { ReadOnlyBadge } from '../components/ui/ReadOnlyBadge.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { useUnitSearch, UnitSearchResults } from '../components/ui/UnitSearch.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { RowChevron } from '../components/ui/RowChevron.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'

type UnitKind = string
type OrgView = 'hierarchy' | 'org_unit_type'
type KindColumn = 'kind' | 'segment' | 'parents' | 'rank' | 'singleton'
const ORG_VIEWS: readonly OrgView[] = ['hierarchy', 'org_unit_type']
// The lazy tree walks pages of 100; tables use the shared ten-row pager.
const PAGE_SIZE = 100

/** Whole-row activation; inline controls keep their own clicks. */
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

interface OrgDetail {
  readonly title: string
  readonly items: ReadonlyArray<readonly [string, ReactNode]>
}

/** The seeded types' display labels; a tenant-defined type falls back to its id. */
const KIND_LABEL: Readonly<Record<string, string>> = {
  org: 'Organization',
  department: 'Department',
  team: 'Team',
  project: 'Project',
  application: 'Application',
  group: 'Group',
  subsidiary: 'Subsidiary',
  division: 'Division',
  person: 'Person',
}

/** The display label for a kind. */
export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true })
}

/** The scalar value a kind-matrix column sorts on. */
function kindText(kind: OrgUnitKind, column: KindColumn): string | number {
  switch (column) {
    case 'kind': return kind.kind
    case 'segment': return kind.segment
    case 'parents': return kind.allowedParents.length === 0 ? 'root' : kind.allowedParents.join(', ')
    case 'rank': return kind.rank
    case 'singleton': return kind.singletonPerParent ? 'one-per-parent' : ''
  }
}

/** Re-exported so the screen's tests keep one public entry point. */
export { displayPath }

/** The parent cell: the parent's full display path, then its name, then its id. */
function parentDisplay(parentId: string | undefined, known: ReadonlyMap<string, OrgUnit>): ReactNode {
  if (parentId === undefined) return <MissingValue />
  const parent = known.get(parentId)
  if (parent === undefined) return parentId
  if (parent.path.length > 0) return displayPath(parent.path, known)
  return parent.name.length > 0 ? parent.name : parentId
}

/**
 * The kinds that may sit under a parent kind.
 *
 * The server's kind registry is the authority (D80): a child is valid when its
 * `allowedParents` names the parent's kind. A tenant that adds `division` or
 * `squad` sees it here without a console release.
 */
export function childKindsOf(
  parentKind: string | undefined,
  kinds: readonly OrgUnitKind[],
): readonly OrgUnitKind[] {
  if (parentKind === undefined) return []
  return kinds.filter(kind => kind.kind !== 'org' && kind.allowedParents.includes(parentKind))
}

/**
 * The Organization screen: the lazily loaded unit tree, the tenant's org unit
 * types and unit CRUD.
 */
export function Organization(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const [kindSort, setKindSort] = useState<SortState<KindColumn> | null>(null)
  const [view, setView] = useState<OrgView>('hierarchy')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<OrgDetail | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [typeOpen, setTypeOpen] = useState(false)
  const [kindEditing, setKindEditing] = useState<OrgUnitKind | undefined>(undefined)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [revealFailedFor, setRevealFailedFor] = useState<OrgUnit | null>(null)
  const [known, setKnown] = useState<ReadonlyMap<string, OrgUnit>>(
    () => new Map([[session.scope.orgId, {
      id: session.scope.orgId, kind: 'org', name: session.scope.orgId, path: session.scope.orgId,
    }]]),
  )

  const tabId = useId()
  const tabIds: Readonly<Record<OrgView, string>> = {
    hierarchy: `${tabId}-tab-hierarchy`,
    org_unit_type: `${tabId}-tab-org-unit-type`,
  }
  const panelIds: Readonly<Record<OrgView, string>> = {
    hierarchy: `${tabId}-panel-hierarchy`,
    org_unit_type: `${tabId}-panel-org-unit-type`,
  }
  const tabRefs = useRef<Record<OrgView, HTMLButtonElement | null>>({ hierarchy: null, org_unit_type: null })
  const searchId = `${tabId}-search`
  const searchLabelId = `${tabId}-search-label`
  const searchListId = `${tabId}-search-list`

  const canWrite = can(session.capabilities, 'org:write')
  const canReadOrg = can(session.capabilities, 'org:read')
  const roots = useQuery({
    queryKey: ['org', 'units', 'children', 'root', PAGE_SIZE, 0],
    queryFn: ({ signal }) => listOrgUnitChildren(undefined, { limit: PAGE_SIZE, signal }),
    enabled: canReadOrg,
  })
  const kinds = useQuery({ queryKey: ['org', 'kinds'], queryFn: ({ signal }) => listOrgKinds(signal), enabled: canReadOrg })
  const allKinds = kinds.data ?? []
  const sortedKinds = kindSort === null ? allKinds : [...allKinds].sort((a, b) => {
    const direction = kindSort.dir === 'asc' ? 1 : -1
    const left = kindText(a, kindSort.column)
    const right = kindText(b, kindSort.column)
    return direction * (typeof left === 'number' && typeof right === 'number'
      ? left - right
      : compareText(String(left), String(right)))
  })
  const kindPage = usePagedRows(
    `${kindSort?.column ?? ''}:${kindSort?.dir ?? ''}|${allKinds.map(kind => kind.kind).join(',')}`,
    sortedKinds,
  )
  const onKindSort = (column: KindColumn): void => setKindSort(current => toggleSort(current, column))
  const search = useUnitSearch(canReadOrg)
  const delegated = [session.scope.departmentId, session.scope.teamId, session.scope.projectId, session.scope.applicationId]
    .some(part => part !== undefined)

  const indexUnits = useCallback((rows: readonly OrgUnit[]): void => {
    setKnown(previous => {
      const next = new Map(previous)
      for (const unit of rows) next.set(unit.id, unit)
      return next
    })
  }, [])

  useEffect(() => {
    if (roots.data !== undefined) indexUnits(roots.data.units)
  }, [roots.data, indexUnits])

  const selected = selectedId === null ? undefined : known.get(selectedId)
  const rootUnits = roots.data?.units ?? []

  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['org'] })
  }

  /** Focusing a unit opens its detail panel; the tree owns expansion state. */
  const selectUnit = (unit: OrgUnit): void => {
    indexUnits([unit])
    setSelectedId(unit.id)
    setView('hierarchy')
  }
  const toggle = useCallback((id: string): void => {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    const index = ORG_VIEWS.indexOf(view)
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % ORG_VIEWS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + ORG_VIEWS.length) % ORG_VIEWS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = ORG_VIEWS.length - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    const next = ORG_VIEWS[nextIndex]!
    setView(next)
    tabRefs.current[next]?.focus()
  }

  /**
   * Rebuild the walkable id chain from the parent links when a create response
   * omits its path. Only node ids are emitted — the mutable display segments
   * cannot be reconstructed from `known`, and `reveal` does not need them.
   */
  const pathFromKnown = (unit: OrgUnit): string[] => {
    const ids = [unit.id]
    let parentId = unit.parentId
    const seen = new Set<string>()
    while (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId)
      ids.unshift(parentId)
      parentId = known.get(parentId)?.parentId
    }
    return ids
  }

  /**
   * Follow a unit's materialized path from the root, loading one level at a
   * time and caching each page under the same key the lazy tree reads. The
   * grammar is `<org>/<segment>/<uuid>/<segment>/<uuid>/…`: after the org root
   * (index 0), the odd indices are mutable display slugs and the even indices
   * are node UUIDs. Only the ids can be asked of `/org/units/children`, so we
   * walk root -> first uuid -> second uuid … and expand those ancestors. The
   * leaf is the last UUID, which is selected by `selectUnit` above.
   */
  const reveal = async (unit: OrgUnit): Promise<void> => {
    selectUnit(unit)
    const parts = unit.path.split('/').filter(part => part.length > 0)
    const ids = unit.path.length > 0 ? parts.filter((_, index) => index % 2 === 0) : pathFromKnown(unit)
    if (ids.length < 2) { setRevealFailedFor(null); return }
    try {
      const toExpand: string[] = []
      // The first id names the visible root (the org node, or a delegated
      // grant's boundary), so walk from there — not from the parentless query,
      // which returns that root itself. Display segments are skipped entirely.
      for (let depth = 0; depth < ids.length - 1; depth++) {
        const parentId = ids[depth]!
        const parentKey = parentId
        const wanted = ids[depth + 1]!
        let found = false
        let offset = 0
        let total = Number.POSITIVE_INFINITY
        while (!found && offset < total) {
          const page = await listOrgUnitChildren(parentId, { limit: PAGE_SIZE, offset })
          total = page.total
          queryClient.setQueryData(['org', 'units', 'children', parentKey, PAGE_SIZE, offset], page)
          indexUnits(page.units)
          found = page.units.some(child => child.id === wanted)
          offset += PAGE_SIZE
        }
        if (!found) throw new Error(`the path to ${unit.name} could not be followed`)
        toExpand.push(parentId)
      }
      setExpanded(previous => new Set([...previous, ...toExpand]))
      setRevealFailedFor(null)
    } catch {
      setRevealFailedFor(unit)
    }
  }
  const pickSearchResult = (unit: OrgUnit): void => {
    search.clear()
    void reveal(unit)
  }

  const create = useMutation({
    mutationFn: createUnit,
    onSuccess: (unit: OrgUnit) => {
      setCreateOpen(false)
      invalidate()
      // Invalidation only refetches branches that are already open. Reveal the
      // new node explicitly so a child created under a collapsed parent still
      // appears immediately, with each ancestor level loaded on demand.
      void reveal(unit)
      toast(t('console.screen.organization.unitCreated'))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const edit = useMutation({
    mutationFn: async (input: {
      kind: UnitKind; id: string; name: string; orgCode: string
      nameChanged: boolean; codeChanged: boolean
    }) => {
      // Sequence the two independent PATCH bodies on the one unit: a name
      // change and a code change are both partial updates of the same row.
      if (input.nameChanged) await renameUnit(input.kind, input.id, input.name)
      if (input.codeChanged) await setOrgCode(input.id, input.orgCode)
    },
    onSuccess: (_data, input) => {
      setRenameOpen(false)
      invalidate()
      toast(input.nameChanged && input.codeChanged
        ? t('console.screen.organization.nameAndOrgCodeUpdatedTheUuidAndBudgetCountersAreUnchanged')
        : input.nameChanged
          ? t('console.screen.organization.unitRenamedTheUuidAndBudgetCountersAreUnchanged')
          : t('console.screen.organization.orgCodeSaved'))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const addKind = useMutation({
    mutationFn: createOrgKind,
    onSuccess: () => { setTypeOpen(false); invalidate(); toast(t('console.screen.organization.orgUnitTypeDefinedItIsDataSoNoSchemaChangeWasNeeded')) },
    onError: error => toast(error.message, 'danger'),
  })
  const editKind = useMutation({
    mutationFn: ({ kind, input }: { kind: string; input: KindFormInput }) => updateOrgKind(kind, {
      segment: input.segment,
      allowedParents: input.allowedParents,
      rank: input.rank,
      singletonPerParent: input.singletonPerParent,
    }),
    onSuccess: () => {
      setKindEditing(undefined)
      // The kind matrix and the child-kind selector both read this query; a
      // save must refresh both or a new segment stays invisible in the tree.
      invalidate()
      toast(t('console.screen.organization.orgUnitTypeUpdatedTheTypeIsDataSoNoSchemaChangeWasNeeded'))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const dropKind = useMutation({
    mutationFn: deleteOrgKind,
    onSuccess: () => { invalidate(); toast(t('console.screen.organization.orgUnitTypeDeleted')) },
    onError: error => toast(error.message, 'danger'),
  })
  const remove = useMutation({
    mutationFn: ({ kind, id }: { kind: UnitKind; id: string }) => deleteUnit(kind, id),
    onSuccess: () => { setDeleteOpen(false); setSelectedId(null); invalidate(); toast(t('console.screen.organization.unitDeleted')) },
    onError: error => toast(error.message, 'danger'),
  })

  if (!canReadOrg) {
    return (
      <>
        <ScreenHeading id="org" scope={session.scope} />
        <Region title={t('console.shell.router.notAvailableToYou')}>
          <StateBlock
            variant="forbidden"
            title={t('console.shell.router.thisScreenIsNotAvailableToYourSession')}
            body={<>{t('console.shell.router.yourSessionDoesNotCarry')} <code className="inline">org:read</code>. {t('console.screen.organization.theServerEnforcesThisOnEveryRequest')}</>}
            capability="org:read"
          />
        </Region>
      </>
    )
  }

  return (
    <>
      <ScreenHeading id="org" scope={session.scope} />

      <div className="tabs" role="tablist" aria-label={t('console.screen.organization.organizationViews')}>
        <button
          ref={(element) => { tabRefs.current.hierarchy = element }}
          className="tab"
          role="tab"
          type="button"
          id={tabIds.hierarchy}
          aria-controls={panelIds.hierarchy}
          aria-selected={view === 'hierarchy'}
          tabIndex={view === 'hierarchy' ? 0 : -1}
          onClick={() => setView('hierarchy')}
          onKeyDown={onTabKeyDown}
        >{t('console.screen.organization.orgUnit')}</button>
        <button
          ref={(element) => { tabRefs.current.org_unit_type = element }}
          className="tab"
          role="tab"
          type="button"
          id={tabIds.org_unit_type}
          aria-controls={panelIds.org_unit_type}
          aria-selected={view === 'org_unit_type'}
          tabIndex={view === 'org_unit_type' ? 0 : -1}
          onClick={() => setView('org_unit_type')}
          onKeyDown={onTabKeyDown}
        >{t('console.screen.organization.orgUnitType')}</button>
      </div>

      <div role="tabpanel" id={panelIds.hierarchy} aria-labelledby={tabIds.hierarchy} tabIndex={0} hidden={view !== 'hierarchy'}>
        <div className="grid org-split">
          <div className="org-split__tree">
            <Region title={t('console.screen.organization.allOrgUnits')} contentClassName="org-tree-body">
              {/* The search lives inside the left region so both section heads
                  start on the same row as the detail panel on the right. */}
              <div className="org-search">
                <label className="visually-hidden" htmlFor={searchId}>{t('console.screen.organization.searchOrgUnits')}</label>
                <input
                  className="input"
                  id={searchId}
                  type="search"
                  placeholder={t('console.screen.organization.nameOrOrgPath3Characters')}
                  value={search.query}
                  autoComplete="off"
                  role="combobox"
                  aria-expanded={search.ready}
                  aria-controls={searchListId}
                  aria-autocomplete="list"
                  {...(search.results.length > 0 ? { 'aria-activedescendant': search.optionId(Math.min(search.highlight, search.results.length - 1)) } : {})}
                  onChange={(event) => search.setQuery(event.target.value)}
                  onKeyDown={(event) => search.onKeyDown(event, pickSearchResult)}
                />
                <button className="btn btn--primary" type="button" aria-label={t('console.screen.organization.clearSearch')} disabled={search.query.length === 0} onClick={search.clear}><X size={12} aria-hidden="true" /> {t('console.screen.audit.clear')}</button>
              </div>
              {search.query.length > 0 ? (
                <>
                  <span className="u-label" id={searchLabelId}>{t('console.screen.organization.matchingOrgUnits')}</span>
                  <UnitSearchResults search={search} onPick={pickSearchResult} labelId={searchLabelId} listId={searchListId} />
                  <SectionSpacer />
                </>
              ) : null}
              {queryState(roots, { subject: 'the org tree', capability: 'org:read' }) ?? (
                rootUnits.length === 0
                  ? delegated
                    ? <StateBlock variant="empty" title={t('console.screen.organization.yourGrantCoversNoUnitHere')} body={t('console.screen.organization.aDelegatedAdminSeesTheSubtreeItsGrantNamesAGrantThatNamesNoExistingUnitIsStaleNotWider')} />
                    : <StateBlock variant="empty" title={t('console.screen.organization.theOrganizationHasNoUnitsYet')} body={t('console.screen.organization.createADepartmentTeamsProjectsAndApplicationsNestBeneathIt')} action={canWrite ? <button className="btn" type="button" onClick={() => setCreateOpen(true)}>{t('console.screen.organization.newUnit')}</button> : undefined} />
                  : <OrgTree
                    roots={rootUnits}
                    expanded={expanded}
                    selectedId={selectedId}
                    byId={known}
                    onToggle={toggle}
                    onSelect={selectUnit}
                    onKnown={indexUnits}
                  />
              )}
            </Region>
          </div>

          <div className="org-split__detail stack">
            <Region
              title={selected === undefined ? t('console.screen.organization.selectAUnit') : selected.name}
              contentClassName="org-detail-body"
              actions={selected !== undefined && canWrite ? (
                <>
                  {childKindsOf(selected.kind, kinds.data ?? []).length > 0 ? <button className="btn btn--primary" type="button" onClick={() => setCreateOpen(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.organization.newChild')}</button> : null}
                  <button className="btn btn--primary" type="button" onClick={() => setRenameOpen(true)}><Pencil size={12} aria-hidden="true" /> {t('console.common.edit')}</button>
                  <button className="btn btn--danger" type="button" onClick={() => setDeleteOpen(true)}>{t('console.common.delete')}</button>
                </>
              ) : undefined}
              footer={selected === undefined ? undefined : (
                <>
                  <span>{t('console.screen.organization.theUuidIsStableEditingTheNameChangesThePathBudgetCountersStayWithTheUuid')}</span>
                  {canWrite ? null : <ReadOnlyBadge label={t('console.screen.organization.needsOrgWrite')} />}
                </>
              )}
            >
              {selected === undefined ? (
                <StateBlock variant="empty" title={t('console.screen.organization.nothingSelected')} body={t('console.screen.organization.pickANodeInTheTreeOrSearchForAUnitToSeeItsOrgUnitTypeOrgPathParentAndChildren')} />
              ) : (
                <>
                  {revealFailedFor?.id === selected.id ? (
                    <Callout variant="warn" spaced title={t('console.screen.organization.theTreeCouldNotBeExpanded')}>
                      {t('console.screen.organization.theUnitIsOpenHereButItsAncestorsCouldNotBeLoaded')}{' '}
                      <button className="btn btn--ghost" type="button" onClick={() => { void reveal(revealFailedFor) }}>{t('console.screen.organization.revealInTree')}</button>
                    </Callout>
                  ) : null}
                  <DefinitionList items={[
                    ['UUID', selected.id],
                    [t('console.screen.organization.orgCode'), selected.orgCode ?? '-'],
                    [t('console.screen.organization.orgUnitType'), <Chip kind="mute" icon={false}>{kindLabel(selected.kind)}</Chip>],
                    [t('console.screen.keys.orgPath'), displayPath(selected.path, known)],
                    [t('console.screen.organization.parent'), parentDisplay(selected.parentId, known)],
                    [t('console.screen.organization.children'), <span key="children">{childCountOf(selected)}</span>],
                  ]} />
                </>
              )}
            </Region>
          </div>
        </div>
      </div>

      <div role="tabpanel" id={panelIds.org_unit_type} aria-labelledby={tabIds.org_unit_type} tabIndex={0} hidden={view !== 'org_unit_type'}>
        <div className="grid">
          <div className="c12">
            <Callout variant="warn" title={t('console.screen.organization.whyOrgUnitTypesMatter')}>
              {t('console.screen.organization.orgUnitTypesAre')} <strong>{t('console.screen.organization.tenantDefinedData')}</strong>, {t('console.screen.organization.notAFixedOrgDepthATenantAddsADivisionOrASquadWithoutAMigrationATypeS')} <span className="u-mono">rank</span> {t('console.screen.organization.isDisplayOrderInThisMatrix')}{' '}
              <strong>{t('console.screen.organization.not')}</strong> {t('console.screen.organization.aHierarchyLevelWhereAUnitMaySitIsDecidedByIts')}{' '}
              <span className="u-mono">allowedParents</span>.
            </Callout>
            <SectionSpacer />
            <Region
              title={t('console.screen.organization.orgUnitType')}
              flush
              actions={canWrite ? <button className="btn btn--primary" type="button" onClick={() => setTypeOpen(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.organization.defineOrgUnitType')}</button> : undefined}
            >
              {queryState(kinds, { subject: 'the org unit types', capability: 'org:read' }) ?? (<>
                <table className="tbl" aria-label={t('console.screen.organization.orgUnitType')}>
                  <thead><tr>
                    <SortHeader label={t('console.screen.organization.orgUnitType')} column="kind" sort={kindSort} onSort={onKindSort} />
                    <SortHeader label={t('console.screen.organization.segment')} column="segment" sort={kindSort} onSort={onKindSort} />
                    <SortHeader label={t('console.screen.organization.allowedParents')} column="parents" sort={kindSort} onSort={onKindSort} />
                    <SortHeader numeric label={t('console.screen.organization.displayOrder')} column="rank" sort={kindSort} onSort={onKindSort} />
                    <SortHeader label={t('console.screen.organization.singleton')} column="singleton" sort={kindSort} onSort={onKindSort} />
                    <th scope="col" />
                  </tr></thead>
                  <tbody>
                    {kindPage.rows.map(kind => (
                      <tr key={kind.kind} {...rowLinkProps(t('console.screen.organization.openDetailsForTheKindOrgUnitType', { kind: kind.kind }), () => setDetail({
                        title: t('console.screen.organization.orgUnitTypeKind', { kind: kind.kind }),
                        items: [
                          [t('console.screen.organization.orgUnitType'), kind.kind],
                          [t('console.screen.organization.orgPathSegment'), kind.segment],
                          [t('console.screen.organization.allowedParents'), kind.allowedParents.length === 0 ? 'root' : kind.allowedParents.join(', ')],
                          [t('console.screen.organization.rank'), String(kind.rank)],
                          [t('console.screen.organization.singletonPerParent'), kind.singletonPerParent ? t('console.screen.organization.onePerParent') : t('console.screen.organization.noRestriction')],
                        ],
                      }))}>
                        <td><Chip kind="accent">{kind.kind}</Chip></td>
                        <td><span className="u-mono">{kind.segment}</span></td>
                        <td><span className="u-mono u-label">{kind.allowedParents.length === 0 ? 'root' : kind.allowedParents.join(', ')}</span></td>
                        <td className="num">{kind.rank}</td>
                        <td>{kind.singletonPerParent ? <Chip kind="mute">{t('console.screen.organization.onePerParent')}</Chip> : <MissingValue />}</td>
                        <td className="actions">
                          <button
                            className="iconbtn"
                            type="button"
                            aria-label={t('console.screen.organization.editKind', { kind: kind.kind })}
                            disabled={!canWrite || kind.kind === 'org'}
                            title={kind.kind === 'org'
                              ? t('console.screen.organization.theOrganizationRootIsNotEditable')
                              : canWrite ? t('console.screen.organization.editThisOrgUnitType') : t('console.screen.organization.needsOrgWrite')}
                            onClick={() => setKindEditing(kind)}
                          >
                            <Pencil size={13} aria-hidden="true" />
                          </button>
                          <button
                            className="iconbtn iconbtn--danger"
                            type="button"
                            aria-label={t('console.screen.organization.deleteKind', { kind: kind.kind })}
                            disabled={!canWrite || kind.kind === 'org'}
                            title={kind.kind === 'org'
                              ? t('console.screen.organization.theOrganizationRootIsNotDeletable')
                              : canWrite ? t('console.screen.organization.deleteThisOrgUnitType') : t('console.screen.organization.needsOrgWrite')}
                            onClick={() => dropKind.mutate(kind.kind)}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                          <RowChevron />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {kindPage.rows.length > 0 ? kindPage.pager : null}
              </>)}
            </Region>
          </div>
        </div>
      </div>

      <Dialog
        open={detail !== null}
        onClose={() => setDetail(null)}
        title={detail?.title ?? t('console.common.details')}
        variant="drawer"
        footer={<button className="btn" type="button" onClick={() => setDetail(null)}>{t('console.common.close')}</button>}
      >
        {detail === null ? null : <DefinitionList items={detail.items} />}
      </Dialog>

      <CreateUnitDialog
        open={createOpen}
        parent={selected}
        units={[...known.values()]}
        known={known}
        kinds={kinds.data ?? []}
        busy={create.isPending}
        onClose={() => setCreateOpen(false)}
        onCreate={input => create.mutate(input)}
      />

      <EditDialog
        open={renameOpen && selected !== undefined}
        unit={selected}
        busy={edit.isPending}
        onClose={() => setRenameOpen(false)}
        onEdit={({ name, orgCode, nameChanged, codeChanged }) => {
          if (selected !== undefined) edit.mutate({
            kind: selected.kind as UnitKind,
            id: selected.id,
            name,
            orgCode,
            nameChanged,
            codeChanged,
          })
        }}
      />

      <DeleteDialog
        open={deleteOpen && selected !== undefined}
        unit={selected}
        busy={remove.isPending}
        onClose={() => setDeleteOpen(false)}
        onDelete={() => { if (selected !== undefined) remove.mutate({ kind: selected.kind as UnitKind, id: selected.id }) }}
      />

      <KindDialog
        open={typeOpen || kindEditing !== undefined}
        editing={kindEditing}
        kinds={kinds.data ?? []}
        busy={addKind.isPending || editKind.isPending}
        onClose={() => { setTypeOpen(false); setKindEditing(undefined) }}
        onSave={input => {
          if (kindEditing !== undefined) editKind.mutate({ kind: kindEditing.kind, input })
          else addKind.mutate(input)
        }}
      />
    </>
  )
}

function childCountOf(unit: OrgUnit): string {
  return 'childCount' in unit && typeof unit.childCount === 'number'
    ? String(unit.childCount)
    : 'unknown'
}

interface OrgTreeProps {
  readonly roots: readonly OrgUnitNode[]
  readonly expanded: ReadonlySet<string>
  readonly selectedId: string | null
  readonly byId: ReadonlyMap<string, OrgUnit>
  readonly onToggle: (id: string) => void
  readonly onSelect: (unit: OrgUnit) => void
  readonly onKnown: (units: readonly OrgUnit[]) => void
}

/** The lazy tree: a root level plus one `OrgTreeNode` per expanded branch. */
function OrgTree({ roots, expanded, selectedId, byId, onToggle, onSelect, onKnown }: OrgTreeProps): ReactNode {
  const { t } = useUiLocale()
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]')]
    const index = items.indexOf(document.activeElement as HTMLElement)
    if (index < 0) return
    const current = items[index]!
    const id = current.dataset.nodeId ?? ''
    if (event.key === 'ArrowDown') { event.preventDefault(); items[Math.min(index + 1, items.length - 1)]?.focus() }
    else if (event.key === 'ArrowUp') { event.preventDefault(); items[Math.max(index - 1, 0)]?.focus() }
    else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus() }
    else if (event.key === 'End') { event.preventDefault(); items.at(-1)?.focus() }
    else if (event.key === 'ArrowRight') {
      if (current.dataset.expandable === 'true') {
        event.preventDefault()
        if (current.dataset.expanded !== 'true') onToggle(id)
        else current.querySelector<HTMLElement>('[role="treeitem"]')?.focus()
      }
    } else if (event.key === 'ArrowLeft') {
      if (current.dataset.expanded === 'true') { event.preventDefault(); onToggle(id) }
      else current.parentElement?.closest<HTMLElement>('[role="treeitem"]')?.focus()
    } else if (event.key === 'Enter' || event.key === ' ') {
      const unit = byId.get(id)
      if (unit !== undefined) { event.preventDefault(); onSelect(unit) }
    }
  }
  return (
    <div className="org-tree" role="tree" aria-label={t('console.screen.organization.allOrgUnits')} tabIndex={0} onKeyDown={onKeyDown}>
      {roots.map(node => (
        <OrgTreeNode
          key={node.id}
          node={node}
          level={1}
          expandedIds={expanded}
          expanded={expanded.has(node.id)}
          selectedId={selectedId}
          onToggle={onToggle}
          onSelect={onSelect}
          onKnown={onKnown}
        />
      ))}
    </div>
  )
}

function OrgTreeNode({ node, level, expandedIds, expanded, selectedId, onToggle, onSelect, onKnown }: {
  readonly node: OrgUnitNode
  readonly level: number
  readonly expandedIds: ReadonlySet<string>
  readonly expanded: boolean
  readonly selectedId: string | null
  readonly onToggle: (id: string) => void
  readonly onSelect: (unit: OrgUnit) => void
  readonly onKnown: (units: readonly OrgUnit[]) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [offset, setOffset] = useState(0)
  // Pages are keyed by offset and REPLACED on refetch. An accumulating list
  // would keep a renamed or deleted row forever after an invalidation.
  const [pages, setPages] = useState<ReadonlyMap<number, readonly OrgUnitNode[]>>(() => new Map())
  const hasChildren = node.childCount > 0
  const children = useQuery({
    queryKey: ['org', 'units', 'children', node.id, PAGE_SIZE, offset],
    queryFn: ({ signal }) => listOrgUnitChildren(node.id, { limit: PAGE_SIZE, offset, signal }),
    enabled: expanded && hasChildren,
    // Collapse keeps the level cached: re-opening a branch is a UI toggle, not
    // a reason to read the same page again. Invalidation still refreshes it.
    staleTime: 30_000,
  })

  useEffect(() => {
    if (children.data === undefined) return
    setPages(previous => {
      const existing = previous.get(offset)
      if (existing !== undefined && existing === children.data!.units) return previous
      const next = new Map(previous)
      next.set(offset, children.data!.units)
      return next
    })
    onKnown(children.data.units)
  }, [children.data, offset, onKnown])

  const loaded = [...pages.entries()]
    .sort(([left], [right]) => left - right)
    .flatMap(([, units]) => units)

  const toggleNode = (): void => { if (hasChildren) onToggle(node.id) }
  const retry = (): void => { void children.refetch() }

  return (
    <div
      role="treeitem"
      aria-level={level}
      {...(hasChildren ? { 'aria-expanded': expanded } : {})}
      aria-selected={selectedId === node.id}
      data-node-id={node.id}
      data-parent-id={node.parentId ?? ''}
      data-expandable={hasChildren ? 'true' : 'false'}
      data-expanded={expanded ? 'true' : 'false'}
      tabIndex={0}
      className="org-tree__item"
    >
      <div className="org-tree__row">
        {hasChildren ? (
          <button
            className="org-tree__twisty"
            data-expanded={expanded ? 'true' : 'false'}
            type="button"
            tabIndex={-1}
            aria-label={expanded ? t('console.screen.organization.collapseName', { name: node.name }) : t('console.screen.organization.expandName', { name: node.name })}
            onClick={toggleNode}
          >{expanded ? '−' : '+'}</button>
        ) : <span className="org-tree__twisty" aria-hidden="true" />}
        <button className="org-tree__label" type="button" onClick={() => onSelect(node)}>{node.name}</button>
        <Chip kind="mute" icon={false}>{kindLabel(node.kind)}</Chip>
      </div>
      {expanded && hasChildren ? (
        <div role="group" className="org-tree__group">
          {loaded.map(child => (
            <OrgTreeNode
              key={child.id}
              node={child}
              level={level + 1}
              expandedIds={expandedIds}
              expanded={expandedIds.has(child.id)}
              selectedId={selectedId}
              onToggle={onToggle}
              onSelect={onSelect}
              onKnown={onKnown}
            />
          ))}
          {children.isError ? (
            <div role="none" className="org-tree__error">
              {t('console.screen.organization.couldnTLoadChildren')} · <button className="btn btn--ghost" type="button" onClick={retry}>{t('console.common.retry')}</button>
            </div>
          ) : null}
          {children.isPending && loaded.length === 0 && !children.isError ? (
            <div role="status" aria-busy="true" className="org-tree__placeholder">{t('console.screen.organization.loadingChildren')}</div>
          ) : null}
          {children.data !== undefined && loaded.length < children.data.total ? (
            <div role="none">
              <button className="org-tree__more" type="button" onClick={() => setOffset(value => value + PAGE_SIZE)}>{t('console.screen.organization.showMore')}</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function CreateUnitDialog({ open, parent, units, known, kinds, busy, onClose, onCreate }: {
  readonly open: boolean
  readonly parent: OrgUnit | undefined
  readonly units: readonly OrgUnit[]
  readonly known: ReadonlyMap<string, OrgUnit>
  readonly kinds: readonly OrgUnitKind[]
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCreate: (input: { kind: string; parentId: string; name: string; id?: string }) => void
}): ReactNode {
  const { t } = useUiLocale()
  // The root kind is `org`; a caller that has selected nothing creates under
  // it. An empty parent id is refused by the server, which is why the default
  // is the root node rather than `''`.
  const root = units.find(unit => unit.kind === 'org')
  const effectiveParent = parent ?? root
  const candidates = childKindsOf(effectiveParent?.kind, kinds)
  const firstKind = candidates[0]?.kind ?? ''
  const kindNames = candidates.map(kind => kind.kind).join(',')
  const [name, setName] = useState('')
  const [kind, setKind] = useState(firstKind)
  useEffect(() => {
    if (!open) return
    setName('')
    setKind(firstKind)
    // `kindNames` is the stable signature of the candidate list; the array is
    // rebuilt every render.
  }, [open, effectiveParent?.id, kindNames, firstKind])
  const effectiveKind = candidates.some(entry => entry.kind === kind) ? kind : firstKind
  const valid = name.trim().length > 0 && effectiveParent !== undefined && effectiveKind.length > 0
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.organization.newOrgUnitChild')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || !valid}
            onClick={() => onCreate({
              kind: effectiveKind,
              parentId: effectiveParent?.id ?? '',
              // The server assigns the immutable UUID; the operator enters a name.
              name: name.trim(),
            })}
          >
            <Plus size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.creating') : t('console.screen.organization.createUnit')}
          </button>
        </>
      )}
    >
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="unitParent">{t('console.screen.organization.parentOrgPath')}</label>
        <input
          className="input input--mono"
          id="unitParent"
          value={effectiveParent === undefined ? '' : displayPath(effectiveParent.path, known)}
          readOnly
          placeholder={t('console.screen.keys.theOrganizationRoot')}
        />
      </div>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="unitName">{t('console.common.name')}</label>
        <input className="input" id="unitName" value={name} onChange={event => setName(event.target.value)} placeholder="MLOps" />
      </div>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="unitKind">{t('console.screen.organization.orgUnitType')}</label>
        <select className="input" id="unitKind" value={effectiveKind} onChange={event => setKind(event.target.value)}>
          {candidates.map(entry => <option key={entry.kind} value={entry.kind}>{kindLabel(entry.kind)}</option>)}
        </select>
      </div>
      {candidates.length === 0 ? (
        <Callout variant="warn" spaced title={t('console.screen.organization.noOrgUnitTypeMaySitUnderThisNode')}>
          {t('console.screen.organization.theOrgUnitTypeRegistryAllowsNoChildTypeFor')} <span className="u-mono">{effectiveParent?.kind ?? 'this node'}</span>.
        </Callout>
      ) : null}
      <Callout variant="info" spaced title={t('console.screen.organization.theUuidIsStableTheNameAndPathCanChange')}>
        {t('console.screen.organization.aRenameChangesTheNameItsSlugSegmentAndEveryDescendantPathTheUnitSUuidAndTheBudgetCountersBoundToItNeverMove')}
      </Callout>
    </Dialog>
  )
}

function EditDialog({ open, unit, busy, onClose, onEdit }: {
  readonly open: boolean
  readonly unit: OrgUnit | undefined
  readonly busy: boolean
  readonly onClose: () => void
  readonly onEdit: (input: { name: string; orgCode: string; nameChanged: boolean; codeChanged: boolean }) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [name, setName] = useState(unit?.name ?? '')
  const [orgCode, setOrgCodeValue] = useState(unit?.orgCode ?? '')
  useEffect(() => {
    if (!open) return
    setName(unit?.name ?? '')
    setOrgCodeValue(unit?.orgCode ?? '')
  }, [open, unit?.id, unit?.name, unit?.orgCode])
  const trimmed = name.trim()
  const nameChanged = trimmed !== (unit?.name ?? '')
  const codeChanged = orgCode !== (unit?.orgCode ?? '')
  const valid = trimmed.length > 0 && (nameChanged || codeChanged)
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.organization.editName', { name: unit?.name ?? t('console.screen.organization.unit') })}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || !valid}
            onClick={() => onEdit({ name: trimmed, orgCode, nameChanged, codeChanged })}
          ><Save size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.saving') : t('console.common.save')}</button>
        </>
      )}
    >
      <Callout variant="info" spaced title={t('console.screen.organization.theUuidStaysPutNamePathAndOrgCodeAreEditable')}>
        {t('console.screen.organization.editingTheNameChangesItsSlugSegmentAndEveryDescendantPathTheOrgCodeIsAnIndependentClearableLabelEmptyClearsItTheUuidAndTheBudgetCountersBoundToItNeverMoveSoSpentAmountsAreUntouched')}
      </Callout>
      <div className="field">
        <label htmlFor="unitNewName">{t('console.common.name')}</label>
        <input className="input" id="unitNewName" value={name} onChange={event => setName(event.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="unitOrgCode">{t('console.screen.organization.orgCode')}</label>
        <input
          className="input"
          id="unitOrgCode"
          type="text"
          maxLength={16}
          value={orgCode}
          onChange={(event: ReactChangeEvent<HTMLInputElement>) => setOrgCodeValue(event.target.value)}
          placeholder={t('console.screen.organization.optionalUpTo16CharactersLeaveEmptyToClear')}
        />
      </div>
    </Dialog>
  )
}

function DeleteDialog({ open, unit, busy, onClose, onDelete }: {
  readonly open: boolean
  readonly unit: OrgUnit | undefined
  readonly busy: boolean
  readonly onClose: () => void
  readonly onDelete: () => void
}): ReactNode {
  const { t } = useUiLocale()
  const [typed, setTyped] = useState('')
  useEffect(() => {
    if (open) setTyped('')
  }, [open, unit?.id])
  const expected = unit?.name ?? ''
  const matches = expected.length > 0 && typed === expected
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.organization.deleteName', { name: unit?.name ?? t('console.screen.organization.unit') })}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--danger" type="button" disabled={busy || !matches} onClick={onDelete}>{busy ? t('console.screen.budgets.deleting') : t('console.common.delete')}</button>
        </>
      )}
    >
      <Callout variant="danger" spaced title={t('console.screen.organization.thisRemovesTheSubtree')}>
        {t('console.screen.organization.deletingTheOrgPath')} <span className="u-mono">{unit?.path}</span> {t('console.screen.organization.deletesEveryUnitBeneathItTypeTheNameToConfirm')}
      </Callout>
      <div className="field">
        <label htmlFor="deleteUnitName">{t('console.screen.organization.typeTheUnitName')}</label>
        <p className="u-label">{t('console.common.name')} <span className="u-mono">{unit?.name}</span></p>
        <input className="input" id="deleteUnitName" value={typed} onChange={event => setTyped(event.target.value)} placeholder={t('console.screen.organization.typeTheUnitName')} autoComplete="off" />
      </div>
    </Dialog>
  )
}

interface KindFormInput {
  readonly kind: string
  readonly rank: number
  readonly allowedParents: readonly string[]
  readonly segment: string
  readonly singletonPerParent: boolean
}

/**
 * Define a kind, or edit one through the same form (D80).
 *
 * The types are data: a tenant adds `division`, `squad` or anything else with
 * one form, and no migration follows. The matrix is what the store enforces, so
 * the dialog offers only the types the tenant already has as possible parents.
 * On edit the type name is immutable and the current values are pre-filled; the
 * store refuses a segment change while nodes of the type still exist.
 */
function KindDialog({ open, editing, kinds, busy, onClose, onSave }: {
  readonly open: boolean
  readonly editing: OrgUnitKind | undefined
  readonly kinds: readonly OrgUnitKind[]
  readonly busy: boolean
  readonly onClose: () => void
  readonly onSave: (input: KindFormInput) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [kind, setKind] = useState('')
  const [segment, setSegment] = useState('')
  const [parents, setParents] = useState<readonly string[]>([])
  const [singleton, setSingleton] = useState(false)
  useEffect(() => {
    if (!open) return
    setKind(editing?.kind ?? '')
    setSegment(editing?.segment ?? '')
    setParents(editing === undefined ? [] : [...editing.allowedParents])
    setSingleton(editing?.singletonPerParent ?? false)
  }, [open, editing])
  const isEdit = editing !== undefined
  const valid = /^[a-z][a-z0-9_]*$/.test(kind) && /^[a-z][a-z0-9_]*$/.test(segment) && parents.length > 0
  const changed = editing === undefined
    || segment !== editing.segment
    || singleton !== editing.singletonPerParent
    || parents.length !== editing.allowedParents.length
    || parents.some(parent => !editing.allowedParents.includes(parent))
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={editing !== undefined ? t('console.screen.organization.editOrgUnitTypeKind', { kind: editing.kind }) : t('console.screen.organization.defineAnOrgUnitType')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || !valid || !changed}
            onClick={() => onSave({
              kind,
              rank: editing !== undefined ? editing.rank : (kinds.at(-1)?.rank ?? 0) + 1,
              allowedParents: parents,
              segment,
              singletonPerParent: singleton,
            })}
          >
            {isEdit
              ? <><Save size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.saving') : t('console.common.save')}</>
              : <><Plus size={12} aria-hidden="true" />{busy ? t('console.screen.organization.defining') : t('console.screen.organization.defineOrgUnitType')}</>}
          </button>
        </>
      )}
    >
      {isEdit ? (
        <Callout variant="info" spaced title={t('console.screen.organization.theTypeNameIsStableItsMatrixIsEditable')}>
          {t('console.screen.organization.aSegmentChangeIsRefusedWhileNodesOfThisTypeExistBecauseAnOrgPathIsParsedBackIntoKindsAllowedParentsAndTheSingletonFlagCanChange')}
        </Callout>
      ) : null}
      <div className="formgrid">
        <div className="field">
          <label htmlFor="kindName">{t('console.screen.organization.orgUnitType')}</label>
          <input
            className="input input--mono"
            id="kindName"
            value={kind}
            readOnly={isEdit}
            onChange={event => setKind(event.target.value)}
            placeholder="division"
          />
        </div>
        <div className="field">
          <label htmlFor="kindSegment">{t('console.screen.organization.orgPathSegment')}</label>
          <input className="input input--mono" id="kindSegment" value={segment} onChange={event => setSegment(event.target.value)} placeholder="division" />
        </div>
      </div>
      <p className="u-label" style={{ marginTop: 'var(--afd-s3)' }}>{t('console.screen.organization.allowedParents')}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--afd-s2)' }}>
        {kinds.map(entry => (
          <label key={entry.kind} className="u-label" style={{ display: 'inline-flex', gap: '0.35rem', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={parents.includes(entry.kind)}
              onChange={(event) => {
                setParents(event.target.checked
                  ? [...parents, entry.kind]
                  : parents.filter(parent => parent !== entry.kind))
              }}
            />
            <span className="u-mono">{entry.kind}</span>
          </label>
        ))}
      </div>
      <label className="u-label" style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', marginTop: 'var(--afd-s3)' }}>
        <input type="checkbox" checked={singleton} onChange={event => setSingleton(event.target.checked)} />
        {t('console.screen.organization.oneNodePerParent')}
      </label>
      <p className="u-label" style={{ marginTop: 'var(--afd-s2)' }}>
        {t('console.screen.organization.theSegmentMustBeUniqueAnOrgPathIsParsedBackIntoOrgUnitTypesSoAnAmbiguousSegmentWouldMakeTheParseWrong')}
      </p>
    </Dialog>
  )
}
