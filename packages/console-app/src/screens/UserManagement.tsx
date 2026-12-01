/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Plus, Trash2, UserX } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { can } from '../lib/manifest.ts'
import { createConsoleUser, createDelegation, deleteDelegation, listDelegations, listOrgUnits, queryAudit, revokeConsoleUser } from '../lib/api.ts'
import type { AuditEntry, ConsoleRole, ConsoleUserCreated, CreateConsoleUserInput, CreateDelegationInput, Delegation, OrgUnit } from '../lib/api.ts'
import { num, when } from '../lib/format.ts'
import { displayPath } from '../lib/org-path.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { FilterChip } from '../components/ui/FilterChip.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { UnitPicker } from '../components/ui/UnitPicker.tsx'
import type { UnitChoice } from '../components/ui/UnitPicker.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { RowChevron } from '../components/ui/RowChevron.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { patchSearch, useScreenSearch } from '../router.tsx'
import type { SearchPatch } from '../router.tsx'

type DelegationColumn = 'principal' | 'role' | 'scope' | 'status' | 'org'
type AuditColumn = 'seq' | 'actor' | 'action' | 'target' | 'scope' | 'outcome' | 'when'

function compareText(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true })
}

function delegationText(entry: Delegation, column: DelegationColumn, byId: ReadonlyMap<string, OrgUnit>, rootId: string | undefined): string {
  switch (column) {
    case 'principal': return namedValue(entry.principalId, byId)
    case 'role': return entry.capability
    case 'scope': return scopeLabel(entry, byId, rootId)
    case 'status': return entry.principalStatus ?? 'active'
    case 'org': return byId.get(entry.orgId)?.name ?? entry.orgId
  }
}

function auditText(entry: AuditEntry, column: AuditColumn, byId: ReadonlyMap<string, OrgUnit>): string | number {
  switch (column) {
    case 'seq': return entry.seq
    case 'actor': return namedValue(entry.actor, byId)
    case 'action': return entry.action
    case 'target': return namedValue(entry.target, byId)
    case 'scope': return namedValue(entry.scope, byId)
    case 'outcome': return entry.outcome
    case 'when': return entry.at
  }
}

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

interface UserDetail {
  readonly title: string
  readonly items: ReadonlyArray<readonly [string, ReactNode]>
}

const LIMITS = [10, 25, 50, 100] as const

/**
 * A readable label for a value the server sent: an org unit's name when the
 * value is one of its ids, else the name-shaped value itself. Raw ids are never
 * the primary label; an unresolvable stale id still surfaces rather than being
 * silently widened.
 */
function namedValue(value: string, byId: ReadonlyMap<string, OrgUnit>): string {
  if (value.length === 0) return '—'
  return byId.get(value)?.name ?? displayPath(value, byId)
}

/**
 * The scope a grant covers, in operator language.
 *
 * The server stores the org root as the scope when a delegation names no unit.
 * No unit id (or the org's own id) therefore means org-wide — never a raw id
 * that looks like a stale reference. A scope naming an unknown unit stays as
 * its id: stale is named, not silently widened or hidden.
 */
function scopeLabel(entry: Delegation, byId: ReadonlyMap<string, OrgUnit>, rootId: string | undefined): string {
  if (entry.scopeUnitId.length === 0 || entry.scopeUnitId === entry.orgId || entry.scopeUnitId === rootId) return 'org-wide'
  const unit = byId.get(entry.scopeUnitId)
  if (unit?.kind === 'org') return 'org-wide'
  return unit === undefined ? entry.scopeUnitId : displayPath(unit.path, byId)
}

/** The User management screen: the console grants held by principals. */
export function UserManagement(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const search = useScreenSearch()
  const [delegateOpen, setDelegateOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [created, setCreated] = useState<ConsoleUserCreated | null>(null)
  const [detail, setDetail] = useState<UserDetail | null>(null)
  const [revokeUserTarget, setRevokeUserTarget] = useState<Delegation | null>(null)
  const [revokeDelegationTarget, setRevokeDelegationTarget] = useState<Delegation | null>(null)

  // Delegation endpoints are `org:read` / `org:write`, never `policy:*`.
  const canReadOrg = can(session.capabilities, 'org:read')
  const canWrite = can(session.capabilities, 'org:write')

  const delegations = useQuery({
    queryKey: ['org', 'delegations'],
    queryFn: ({ signal }) => listDelegations(signal),
    enabled: canReadOrg,
  })
  const units = useQuery({
    queryKey: ['org', 'units'],
    queryFn: ({ signal }) => listOrgUnits(signal),
    enabled: canReadOrg,
  })

  // The admin trail sits beside the grants it records: who may administer the
  // console is a question about principals, and what they did is the same
  // subject. One token per visit; the control plane deduplicates refetches.
  const canReadAudit = can(session.capabilities, 'audit:read')
  const actor = search.actor ?? ''
  const target = search.target ?? ''
  const limit = Number(search.limit ?? '10')
  const since = search.since ?? ''
  const view = useRef<string | undefined>(undefined)
  if (view.current === undefined) view.current = `view_${crypto.randomUUID()}`

  const audit = useQuery({
    queryKey: ['audit', actor, target, since, limit],
    queryFn: ({ signal }) => queryAudit({
      ...(actor.length > 0 ? { actor } : {}),
      ...(target.length > 0 ? { target } : {}),
      ...(since.length > 0 ? { since } : {}),
      limit,
    }, signal, view.current),
    enabled: canReadAudit,
  })
  const entries = useMemo(() => audit.data?.entries ?? [], [audit.data])

  const byId = useMemo(() => new Map((units.data ?? []).map(unit => [unit.id, unit])), [units.data])
  const root = useMemo(() => (units.data ?? []).find(unit => unit.kind === 'org'), [units.data])

  const queryText = search.q ?? ''
  // `status` carries the role filter: a delegation has no lifecycle state, so
  // the only categorical cut is which console role the grant carries.
  const roleFilter = search.status === 'admin' || search.status === 'operator' || search.status === 'viewer'
    ? search.status
    : undefined
  const filtered = useMemo(() => {
    const needle = queryText.trim().toLowerCase()
    return (delegations.data ?? []).filter(entry => {
      if (roleFilter !== undefined && entry.capability !== roleFilter) return false
      if (needle.length === 0) return true
      return `${entry.principalId} ${scopeLabel(entry, byId, root?.id)}`.toLowerCase().includes(needle)
    })
  }, [delegations.data, queryText, roleFilter, byId, root?.id])

  const setSearch = (patch: SearchPatch): void => {
    void navigate(patchSearch('user-management', patch))
  }

  const invalidate = (): void => { void queryClient.invalidateQueries({ queryKey: ['org'] }) }

  const canProvision = canWrite && can(session.capabilities, 'scim:write')
  const createUser = useMutation({
    mutationFn: createConsoleUser,
    onSuccess: (result) => {
      setCreateOpen(false)
      // The token is returned once; keep it only in this transient dialog.
      setCreated(result)
      invalidate()
      toast(t('console.screen.usermanagement.userCreatedRoleGrantedAndOneTimeSignInTokenMinted'))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const delegate = useMutation({
    mutationFn: createDelegation,
    onSuccess: () => { setDelegateOpen(false); invalidate(); toast(t('console.screen.usermanagement.delegationCreatedThePolicyBundleWasRecompiled')) },
    onError: error => toast(error.message, 'danger'),
  })
  const revokeUser = useMutation({
    mutationFn: (principalId: string) => revokeConsoleUser(principalId),
    onSuccess: (row) => {
      setRevokeUserTarget(null)
      invalidate()
      toast(t('console.screen.usermanagement.principalRevokedThePrincipalCannotSignInAndLiveSessionsEndedRoleAssignmentsAreUnchanged', { principal: row.principalId }))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const revokeDelegation = useMutation({
    mutationFn: (id: string) => deleteDelegation(id),
    onSuccess: (result) => {
      setRevokeDelegationTarget(null)
      invalidate()
      void queryClient.invalidateQueries({ queryKey: ['audit'] })
      if (result.deleted) {
        toast(t('console.screen.usermanagement.delegationRevokedThePolicyBundleWasRecompiledAndLiveSessionsEnded', { delegation: result.delegationId }))
      }
    },
    onError: error => toast(error.message, 'danger'),
  })

  const openDetail = (entry: Delegation): void => {
    setDetail({
      title: t('console.screen.usermanagement.delegationPrincipal', { principal: entry.principalId }),
      items: [
        [t('console.common.principal'), namedValue(entry.principalId, byId)],
        [t('console.screen.usermanagement.role'), <Chip key="role" kind="mute" icon={false}>{entry.capability}</Chip>],
        [t('console.common.scope'), scopeLabel(entry, byId, root?.id)],
        [t('console.screen.usermanagement.delegationId'), entry.id],
        [t('console.screen.org.title'), namedValue(entry.orgId, byId)],
      ],
    })
  }

  return (
    <>
      <ScreenHeading id="user-management" scope={session.scope} />

      <div className="grid">
        <div className="c12">
        <Region
          title={t('console.screen.usermanagement.usersRoles')}
          flush
          actions={(
            <>
              <button
                className="btn btn--primary"
                type="button"
                disabled={!canProvision}
                title={canProvision ? t('console.screen.usermanagement.createAUserGrantAConsoleRoleAndShowAOneTimeSignInToken') : t('console.screen.usermanagement.needsOrgWriteAndScimWrite')}
                onClick={() => setCreateOpen(true)}
              >
                <Plus size={12} aria-hidden="true" /> {t('console.screen.usermanagement.createUser')}
              </button>
              <button
                className="btn btn--primary"
                type="button"
                disabled={!canWrite}
                title={canWrite ? t('console.screen.usermanagement.grantAPrincipalAConsoleRoleOverASubtree') : t('console.screen.organization.needsOrgWrite')}
                onClick={() => setDelegateOpen(true)}
              >
                {t('console.screen.usermanagement.delegate')}
              </button>
            </>
          )}
        >
          <div className="filterbar" style={{ padding: 'var(--afd-s3)' }}>
            <input
              className="input"
              id="delegationSearch"
              type="search"
              placeholder={t('console.screen.usermanagement.searchPrincipalOrScope')}
              value={queryText}
              onChange={event => setSearch({ q: event.target.value })}
            />
            <select
              className="input"
              id="delegationRoleFilter"
              aria-label={t('console.screen.usermanagement.roleFilter')}
              value={roleFilter ?? 'all'}
              onChange={event => setSearch({ status: event.target.value })}
            >
              <option value="all">{t('console.screen.usermanagement.allRoles')}</option>
              <option value="admin">admin</option>
              <option value="operator">operator</option>
              <option value="viewer">viewer</option>
            </select>
            {queryText.length > 0 ? (
              <FilterChip label={t('console.screen.usermanagement.searchQuery', { query: queryText })} onRemove={() => setSearch({ q: '' })} />
            ) : null}
            {roleFilter !== undefined ? (
              <FilterChip label={t('console.screen.usermanagement.roleRole', { role: roleFilter })} onRemove={() => setSearch({ status: '' })} />
            ) : null}
          </div>
          {!canReadOrg
            ? <StateBlock variant="forbidden" title={t('console.screen.usermanagement.delegationsAreNotAvailableToYourSession')} body={t('console.screen.usermanagement.readingConsoleGrantsNeedsTheOrganizationReadCapability')} capability="org:read" />
            : queryState(delegations, { subject: 'the delegations', capability: 'org:read' }) ?? (
              (delegations.data ?? []).length === 0
                ? (
                  <StateBlock
                    variant="empty"
                    title={t('console.screen.usermanagement.noDelegatedAdministrators')}
                    body={t('console.screen.usermanagement.aDelegationGrantsConsoleAuthorityOverOneOrgUnitAndEverythingBeneathItItDoesNotGateTheDataPlaneAnOrgAdminHoldsTheRootGrantAndAnApiClientNeedsNoneItsKeyIsTheDataPlaneGrant')}
                  />
                )
                : filtered.length === 0
                  ? (
                    <StateBlock
                      variant="empty"
                      title={t('console.screen.usermanagement.noDelegationMatchesThatFilter')}
                      body={t('console.screen.usermanagement.clearTheSearchOrTheRoleFilterToSeeEveryGrantInYourEffectiveScope')}
                      action={<button className="btn" type="button" onClick={() => setSearch({ q: '', status: '' })}>{t('console.screen.keys.clearFilter')}</button>}
                    />
                  )
                  : (
                    <DelegationsTable
                      rows={filtered}
                      byId={byId}
                      rootId={root?.id}
                      canWrite={canWrite}
                      onOpen={openDetail}
                      onRevokeUser={setRevokeUserTarget}
                      onRevokeDelegation={setRevokeDelegationTarget}
                    />
                  )
            )}
        </Region>
        </div>

        <div className="c12">
          <Region
            title={t('console.screen.usermanagement.administrativeTrail')}
            flush
          >
            <div className="filterbar" style={{ padding: 'var(--afd-s3)' }}>
              <input className="input" type="search" placeholder={t('console.screen.audit.actor')} aria-label={t('console.screen.audit.actor')} value={actor} onChange={event => setSearch({ actor: event.target.value })} />
              <input className="input" type="search" placeholder={t('console.screen.audit.target')} aria-label={t('console.screen.audit.target')} value={target} onChange={event => setSearch({ target: event.target.value })} />
              <select className="input" value={String(limit)} onChange={event => setSearch({ limit: event.target.value })} aria-label={t('console.screen.usermanagement.rowsToReturn')}>
                {LIMITS.map(value => <option key={value} value={value}>{t('console.screen.audit.nRows', { n: value })}</option>)}
              </select>
              {(actor.length > 0 || target.length > 0 || since.length > 0) ? <button className="btn btn--ghost" type="button" onClick={() => setSearch({ actor: '', target: '', since: '' })}>{t('console.screen.usermanagement.clearFilters')}</button> : null}
            </div>
            {!canReadAudit
              ? <StateBlock variant="forbidden" title={t('console.screen.usermanagement.theAdministrativeTrailIsNotAvailableToYourSession')} body={t('console.screen.usermanagement.readingTheTrailNeedsTheAuditReadCapability')} capability="audit:read" />
              : queryState(audit, { subject: 'the audit trail', capability: 'audit:read' }) ?? (
                entries.length === 0
                  ? <StateBlock variant="empty" title={t('console.screen.usermanagement.noAuditEntryMatches')} body={t('console.screen.usermanagement.everyAdministrativeActionIsRecordedClearTheFiltersOrWaitForTheNextAction')} />
                  : <AuditTable entries={entries} byId={byId} />
              )}
          </Region>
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

      <CreateUserDialog
        open={createOpen}
        units={units.data ?? []}
        root={root}
        canProvision={canProvision}
        canReadOrg={canReadOrg}
        busy={createUser.isPending}
        onClose={() => setCreateOpen(false)}
        onCreate={input => createUser.mutate(input)}
      />

      <Dialog
        open={created !== null}
        onClose={() => setCreated(null)}
        title={t('console.screen.usermanagement.oneTimeSignInToken')}
        footer={<button className="btn" type="button" onClick={() => setCreated(null)}>{t('console.screen.usermanagement.done')}</button>}
      >
        {created === null ? null : (
          <>
            <Callout variant="warn" spaced title={t('console.screen.usermanagement.copyThisTokenNow')}>
              {t('console.screen.usermanagement.itIsShownOnceTheControlPlaneStoresOnlyTheSessionItBecomesWhenRedeemedThereIsNoWayToRevealItAgain')}
            </Callout>
            <DefinitionList items={[
              [t('console.screen.usermanagement.user'), created.user.userName],
              [t('console.screen.usermanagement.role'), <Chip key="role" kind="mute" icon={false}>{created.delegation.capability}</Chip>],
              [t('console.common.scope'), scopeLabel(created.delegation, byId, root?.id)],
              [t('console.common.expires'), when(new Date(created.expiresAt).toISOString())],
            ]} />
            <div className="field">
              <label htmlFor="createdUserToken">{t('console.screen.usermanagement.signInToken')}</label>
              <input className="input input--mono" id="createdUserToken" readOnly value={created.token} />
              <span className="u-label">{t('console.screen.usermanagement.openTheConsoleWith')} <code className="inline">#token=&lt;this value&gt;</code>{t('console.screen.usermanagement.orHandItToTheUser')}</span>
            </div>
          </>
        )}
      </Dialog>

      <DelegateDialog
        open={delegateOpen}
        units={units.data ?? []}
        root={root}
        canWrite={canWrite}
        canReadOrg={canReadOrg}
        busy={delegate.isPending}
        onClose={() => setDelegateOpen(false)}
        onDelegate={input => delegate.mutate(input)}
      />

      <RevokeUserDialog
        open={revokeUserTarget !== null}
        delegation={revokeUserTarget}
        scope={revokeUserTarget === null ? '' : scopeLabel(revokeUserTarget, byId, root?.id)}
        canWrite={canWrite}
        busy={revokeUser.isPending}
        onClose={() => setRevokeUserTarget(null)}
        onRevoke={() => { if (revokeUserTarget !== null) revokeUser.mutate(revokeUserTarget.principalId) }}
      />

      <RevokeDelegationDialog
        open={revokeDelegationTarget !== null}
        delegation={revokeDelegationTarget}
        scope={revokeDelegationTarget === null ? '' : scopeLabel(revokeDelegationTarget, byId, root?.id)}
        canWrite={canWrite}
        busy={revokeDelegation.isPending}
        onClose={() => setRevokeDelegationTarget(null)}
        onRevoke={() => { if (revokeDelegationTarget !== null) revokeDelegation.mutate(revokeDelegationTarget.id) }}
      />
    </>
  )
}

function CreateUserDialog({ open, units, root, canProvision, canReadOrg, busy, onClose, onCreate }: {
  readonly open: boolean
  readonly units: readonly OrgUnit[]
  readonly root: OrgUnit | undefined
  readonly canProvision: boolean
  readonly canReadOrg: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCreate: (input: CreateConsoleUserInput) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [userName, setUserName] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [capability, setCapability] = useState<ConsoleRole>('viewer')
  const [scopeUnitId, setScopeUnitId] = useState('')
  const [scopePath, setScopePath] = useState('')

  useEffect(() => {
    if (!open) return
    setUserName('')
    setDisplayName('')
    setCapability('viewer')
    setScopeUnitId(root?.id ?? '')
    setScopePath(root?.path ?? '')
  }, [open, root?.id, root?.path])

  const valid = userName.trim().length > 0 && canProvision
  const submit = (): void => {
    onCreate({
      userName: userName.trim(),
      capability,
      ...(displayName.trim().length > 0 ? { displayName: displayName.trim() } : {}),
      // The org root is the server default; sending it adds no information.
      ...(scopeUnitId.length > 0 && scopeUnitId !== root?.id ? { scopeUnitId } : {}),
    })
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.usermanagement.createUser')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--primary" type="button" disabled={busy || !valid} onClick={submit}>
            <Plus size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.creating') : t('console.screen.usermanagement.createUser')}
          </button>
        </>
      )}
    >
      <Callout variant="info" spaced title={t('console.screen.usermanagement.oneWriteCreatesTheIdentityTheRoleAndTheSignInToken')}>
        {t('console.screen.usermanagement.theUserIsProvisionedInTheDirectoryReceivesAConsoleRoleOverTheChosenSubtreeAndGetsAOneTimeTokenYouCanHandToThem')}
      </Callout>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="newUserLogin">{t('console.screen.usermanagement.loginName')}</label>
        <input
          className="input input--mono"
          id="newUserLogin"
          value={userName}
          onChange={event => setUserName(event.target.value)}
          placeholder="u.jules.kim"
        />
      </div>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="newUserDisplay">{t('console.screen.usermanagement.displayNameOptional')}</label>
        <input
          className="input"
          id="newUserDisplay"
          value={displayName}
          onChange={event => setDisplayName(event.target.value)}
          placeholder="Jules Kim"
        />
      </div>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="newUserRole">{t('console.screen.usermanagement.consoleRole')}</label>
        <select className="input" id="newUserRole" value={capability} onChange={event => setCapability(event.target.value as ConsoleRole)}>
          <option value="viewer">{t('console.screen.usermanagement.viewerReadOnly')}</option>
          <option value="operator">{t('console.screen.usermanagement.operatorTreeKeysAndBudgets')}</option>
          <option value="admin">{t('console.screen.usermanagement.adminEverythingInTheSubtree')}</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="newUserScope">{t('console.screen.usermanagement.newUserScope')}</label>
        <div className="filterbar">
          <input
            className="input input--mono"
            id="newUserScope"
            value={scopePath === '' ? t('console.screen.keys.theOrganizationRoot') : displayPath(scopePath, new Map(units.map(unit => [unit.id, unit])))}
            readOnly
          />
          <button
            className="btn"
            type="button"
            disabled={!canProvision || !canReadOrg}
            title={canReadOrg ? t('console.screen.usermanagement.chooseTheSubtreeThisRoleCovers') : t('console.screen.keys.needsOrgRead')}
            onClick={() => setPickerOpen(true)}
          >
            {t('console.screen.keys.chooseUnit')}
          </button>
        </div>
        <span className="u-label">{t('console.screen.usermanagement.withNoUnitChosenTheRoleIsOrgWideTheSignInTokenCarriesThisRole')}</span>
      </div>
      <UnitPicker
        open={pickerOpen}
        title={t('console.screen.usermanagement.chooseTheNewUserSScopeUnit')}
        onClose={() => setPickerOpen(false)}
        onPick={(choice: UnitChoice) => {
          setScopeUnitId(choice.id)
          setScopePath(units.find(unit => unit.id === choice.id)?.path ?? choice.label)
        }}
      />
    </Dialog>
  )
}

function DelegateDialog({ open, units, root, canWrite, canReadOrg, busy, onClose, onDelegate }: {
  readonly open: boolean
  readonly units: readonly OrgUnit[]
  readonly root: OrgUnit | undefined
  readonly canWrite: boolean
  readonly canReadOrg: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onDelegate: (input: CreateDelegationInput) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [principalId, setPrincipalId] = useState('')
  const [capability, setCapability] = useState<ConsoleRole>('operator')
  const [scopeUnitId, setScopeUnitId] = useState('')
  const [scopePath, setScopePath] = useState('')

  useEffect(() => {
    if (!open) return
    setPrincipalId('')
    setCapability('operator')
    // No unit chosen means the organization root — the org-wide grant.
    setScopeUnitId(root?.id ?? '')
    setScopePath(root?.path ?? '')
  }, [open, root?.id, root?.path])

  const valid = principalId.trim().length > 0 && canWrite
  const submit = (): void => {
    onDelegate({
      id: `dlg_${Math.random().toString(36).slice(2, 10)}`,
      principalId: principalId.trim(),
      capability,
      // The server defaults an omitted scope to the org root; sending the
      // root id explicitly would say the same thing twice.
      ...(scopeUnitId.length > 0 && scopeUnitId !== root?.id ? { scopeUnitId } : {}),
    })
  }
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.usermanagement.delegateConsoleAuthority')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--primary" type="button" disabled={busy || !valid} onClick={submit}>
            <Plus size={12} aria-hidden="true" />{busy ? t('console.screen.usermanagement.delegating') : t('console.screen.usermanagement.createDelegation')}
          </button>
        </>
      )}
    >
      <Callout variant="info" spaced title={t('console.screen.usermanagement.thisGrantsConsoleAuthorityNotDataPlaneAccess')}>
        {t('console.screen.usermanagement.aDelegationGivesAPrincipalAConsoleRoleOverOneOrgUnitAndEverythingBeneathItCallingTheGatewayStillNeedsAKeyThisGrantDoesNotGateTheDataPlane')}
      </Callout>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="delegatePrincipal">{t('console.screen.usermanagement.principalId')}</label>
        <input
          className="input input--mono"
          id="delegatePrincipal"
          value={principalId}
          onChange={event => setPrincipalId(event.target.value)}
          placeholder="u.jules.kim"
        />
      </div>
      <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
        <label htmlFor="delegateRole">{t('console.screen.usermanagement.capability')}</label>
        <select className="input" id="delegateRole" value={capability} onChange={event => setCapability(event.target.value as ConsoleRole)}>
          <option value="admin">{t('console.screen.usermanagement.adminEverythingInTheSubtree')}</option>
          <option value="operator">{t('console.screen.usermanagement.operatorTreeKeysAndBudgets')}</option>
          <option value="viewer">{t('console.screen.usermanagement.viewerReadOnly')}</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="delegateScope">{t('console.screen.usermanagement.scopeUnit')}</label>
        <div className="filterbar">
          <input
            className="input input--mono"
            id="delegateScope"
            value={scopePath === '' ? t('console.screen.keys.theOrganizationRoot') : displayPath(scopePath, new Map(units.map(unit => [unit.id, unit])))}
            readOnly
          />
          <button
            className="btn"
            type="button"
            disabled={!canWrite || !canReadOrg}
            title={canReadOrg ? t('console.screen.usermanagement.chooseTheUnitThisGrantCovers') : t('console.screen.keys.needsOrgRead')}
            onClick={() => setPickerOpen(true)}
          >
            {t('console.screen.keys.chooseUnit')}
          </button>
        </div>
        <span className="u-label">{t('console.screen.usermanagement.anyUnitKindMayBeAScopeWithNoneChosenTheGrantIsOrgWide')}</span>
      </div>
      <UnitPicker
        open={pickerOpen}
        title={t('console.screen.usermanagement.chooseTheDelegationSScopeUnit')}
        onClose={() => setPickerOpen(false)}
        onPick={(choice: UnitChoice) => {
          setScopeUnitId(choice.id)
          setScopePath(units.find(unit => unit.id === choice.id)?.path ?? choice.label)
        }}
      />
      <SectionSpacer />
      <Callout variant="warn" spaced title={t('console.screen.usermanagement.creatingAGrantRecompilesTheSignedPolicyBundle')}>
        {t('console.screen.usermanagement.theControlPlaneRebuildsAndRedistributesTheBundleSoTheNewAuthorityTakesEffectForEveryInstance')}
      </Callout>
    </Dialog>
  )
}

function RevokeUserDialog({ open, delegation, scope, canWrite, busy, onClose, onRevoke }: {
  readonly open: boolean
  readonly delegation: Delegation | null
  readonly scope: string
  readonly canWrite: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onRevoke: () => void
}): ReactNode {
  const { t } = useUiLocale()
  const [typed, setTyped] = useState('')
  useEffect(() => { if (open) setTyped('') }, [open, delegation?.id])
  const expected = delegation?.principalId ?? ''
  const matches = expected.length > 0 && typed === expected
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.usermanagement.revokeUser')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--danger" type="button" disabled={busy || !canWrite || !matches} onClick={onRevoke}>
            {busy ? t('console.screen.keys.revoking') : t('console.screen.usermanagement.revokeUser')}
          </button>
        </>
      )}
    >
      <Callout variant="danger" spaced title={t('console.screen.usermanagement.theUserIsMarkedRevokedNotDeleted')}>
        {delegation?.principalId ?? '—'} {t('console.screen.usermanagement.cannotSignInTheDirectoryAccountIsDisabledAndLiveSessionsEndRoleAssignmentsAre')} <strong>{t('console.screen.organization.not')}</strong> {t('console.screen.usermanagement.changedRemoveARoleSeparatelyIfTheOffboardingAlsoEndsItsGrantsScopeShown')} <strong>{scope === '' ? t('console.screen.usermanagement.theOrganization') : scope}</strong>.
      </Callout>
      <div className="field">
        <label htmlFor="confirmPrincipal">{t('console.screen.usermanagement.typeThePrincipalIdToConfirm')}</label>
        <input
          className="input input--mono"
          id="confirmPrincipal"
          value={typed}
          onChange={event => setTyped(event.target.value)}
          placeholder={t('console.screen.usermanagement.typeThePrincipalIdToConfirm')}
          autoComplete="off"
        />
      </div>
    </Dialog>
  )
}

function RevokeDelegationDialog({ open, delegation, scope, canWrite, busy, onClose, onRevoke }: {
  readonly open: boolean
  readonly delegation: Delegation | null
  readonly scope: string
  readonly canWrite: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onRevoke: () => void
}): ReactNode {
  const { t } = useUiLocale()
  const [typed, setTyped] = useState('')
  useEffect(() => { if (open) setTyped('') }, [open, delegation?.id])
  const expected = delegation?.id ?? ''
  const matches = expected.length > 0 && typed === expected
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.usermanagement.revokeDelegation')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--danger" type="button" disabled={busy || !canWrite || !matches} onClick={onRevoke}>
            {busy ? t('console.screen.usermanagement.revokingDelegation') : t('console.screen.usermanagement.revokeDelegation')}
          </button>
        </>
      )}
    >
      <Callout variant="danger" spaced title={t('console.screen.usermanagement.theUserAccountAndOtherDelegationsAreUnchanged')}>
        {t('console.screen.usermanagement.principalLosesTheRoleOverScopeLiveSessionsEndAndTheSignedPolicyBundleIsRecompiledAndRedistributed', {
          principal: delegation?.principalId ?? '—',
          role: delegation?.capability ?? '—',
          scope: scope === '' ? t('console.screen.usermanagement.theOrganization') : scope,
        })}
      </Callout>
      <DefinitionList items={delegation === null ? [] : [
        [t('console.common.principal'), delegation.principalId],
        [t('console.screen.usermanagement.role'), delegation.capability],
        [t('console.common.scope'), scope],
        [t('console.screen.usermanagement.delegationId'), delegation.id],
      ]} />
      <div className="field">
        <label htmlFor="confirmDelegation">{t('console.screen.usermanagement.typeTheDelegationIdToConfirm')}</label>
        <input
          className="input input--mono"
          id="confirmDelegation"
          value={typed}
          onChange={event => setTyped(event.target.value)}
          placeholder={t('console.screen.usermanagement.typeTheDelegationIdToConfirm')}
          autoComplete="off"
        />
      </div>
    </Dialog>
  )
}

/** The grants table, paged independently of the trail beside it. */
function DelegationsTable({ rows, byId, rootId, canWrite, onOpen, onRevokeUser, onRevokeDelegation }: {
  readonly rows: readonly Delegation[]
  readonly byId: ReadonlyMap<string, OrgUnit>
  readonly rootId: string | undefined
  readonly canWrite: boolean
  readonly onOpen: (entry: Delegation) => void
  readonly onRevokeUser: (entry: Delegation) => void
  readonly onRevokeDelegation: (entry: Delegation) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [sort, setSort] = useState<SortState<DelegationColumn> | null>(null)
  const sorted = useMemo(() => sort === null ? rows : [...rows].sort((a, b) =>
    (sort.dir === 'asc' ? 1 : -1) * compareText(
      delegationText(a, sort.column, byId, rootId),
      delegationText(b, sort.column, byId, rootId),
    )), [rows, sort, byId, rootId])
  const { rows: visible, pager } = usePagedRows(`${sort?.column ?? ''}:${sort?.dir ?? ''}|${rows.map(entry => entry.id).join(',')}`, sorted)
  const onSort = (column: DelegationColumn): void => setSort(current => toggleSort(current, column))
  return (
    <>
      <table className="tbl" aria-label={t('console.screen.usermanagement.usersRoles')}>
        <thead><tr>
          <SortHeader label={t('console.common.principal')} column="principal" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.usermanagement.role')} column="role" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.common.scope')} column="scope" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.common.status')} column="status" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.org.title')} column="org" sort={sort} onSort={onSort} />
          <th scope="col" />
        </tr></thead>
        <tbody>
          {visible.map(entry => (
            <tr key={entry.id} {...rowLinkProps(t('console.screen.usermanagement.openDetailsForTheDelegationToPrincipal', { principal: entry.principalId }), () => onOpen(entry))}>
              <td>{namedValue(entry.principalId, byId)}</td>
              <td><Chip kind="mute" icon={false}>{entry.capability}</Chip></td>
              <td>{scopeLabel(entry, byId, rootId)}</td>
              <td>
                <Chip kind="mute" icon={false}>
                  {entry.principalStatus ?? 'active'}
                </Chip>
              </td>
              <td>{byId.get(entry.orgId)?.name ?? entry.orgId}</td>
              <td className="actions">
                <button
                  className="iconbtn iconbtn--danger"
                  type="button"
                  aria-label={t('console.screen.usermanagement.revokeDelegation')}
                  disabled={!canWrite}
                  title={!canWrite
                    ? t('console.screen.organization.needsOrgWrite')
                    : t('console.screen.usermanagement.revokeThisDelegationNotTheUser')}
                  onClick={() => onRevokeDelegation(entry)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
                <button
                  className="iconbtn iconbtn--danger"
                  type="button"
                  aria-label={t('console.screen.usermanagement.revokeUser')}
                  disabled={!canWrite || entry.principalStatus === 'revoked'}
                  title={!canWrite
                    ? t('console.screen.organization.needsOrgWrite')
                    : entry.principalStatus === 'revoked' ? t('console.screen.usermanagement.alreadyRevoked') : t('console.screen.usermanagement.revokeThisUserNotTheRole')}
                  onClick={() => onRevokeUser(entry)}
                >
                  <UserX size={13} aria-hidden="true" />
                </button>
                <RowChevron />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {visible.length > 0 ? pager : null}
    </>
  )
}

/** The admin trail: what the principals above actually did, newest first. */
function AuditTable({ entries, byId }: {
  readonly entries: readonly AuditEntry[]
  readonly byId: ReadonlyMap<string, OrgUnit>
}): ReactNode {
  const { t } = useUiLocale()
  const [sort, setSort] = useState<SortState<AuditColumn> | null>(null)
  const sorted = useMemo(() => {
    if (sort === null) return entries
    const direction = sort.dir === 'asc' ? 1 : -1
    return [...entries].sort((a, b) => {
      const left = auditText(a, sort.column, byId)
      const right = auditText(b, sort.column, byId)
      return direction * (typeof left === 'number' && typeof right === 'number'
        ? left - right
        : compareText(String(left), String(right)))
    })
  }, [entries, sort, byId])
  const { rows: visible, pager } = usePagedRows(`${sort?.column ?? ''}:${sort?.dir ?? ''}|${entries.map(entry => entry.seq).join(',')}`, sorted)
  const onSort = (column: AuditColumn): void => setSort(current => toggleSort(current, column))
  return (
    <>
      <table className="tbl" aria-label={t('console.screen.usermanagement.administrativeTrail')}>
        <thead><tr>
          <SortHeader numeric label={t('console.screen.egress.seq')} column="seq" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.audit.actor')} column="actor" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.audit.action')} column="action" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.audit.target')} column="target" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.common.scope')} column="scope" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.audit.outcome')} column="outcome" sort={sort} onSort={onSort} />
          <SortHeader label={t('console.screen.audit.when')} column="when" sort={sort} onSort={onSort} />
        </tr></thead>
        <tbody>
          {visible.map(entry => (
            <tr key={entry.seq}>
              <td className="num">{num(entry.seq)}</td>
              <td>{namedValue(entry.actor, byId)}</td>
              <td>{entry.action}</td>
              <td>{namedValue(entry.target, byId)}</td>
              <td>{namedValue(entry.scope, byId)}</td>
              <td>
                {entry.outcome === 'allow'
                  ? <Chip kind="ok">allow</Chip>
                  : entry.outcome === 'deny'
                    ? <Chip kind="danger">deny</Chip>
                    : <Chip kind="warn">error</Chip>}
              </td>
              <td>{when(entry.at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {visible.length > 0 ? pager : null}
    </>
  )
}
