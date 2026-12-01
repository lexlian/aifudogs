/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { translateValue } from '../lib/translate.ts'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { CircleMinus, Download, Pencil, Plus, Save, ShieldCheck, TagX, Trash2 } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { can } from '../lib/manifest.ts'
import { translate } from '../lib/translate.ts'
import {
  createBudgetException,
  createBudgetLimit,
  createBudgetTag,
  createRateLimit,
  deleteBudgetException,
  deleteRateLimit,
  getBudgetConsumption,
  deleteBudgetLimit,
  deleteBudgetTag,
  getBudgetSnapshot,
  getBudgets,
  getSettings,
  getBundlePublishMode,
  getGatewayBundle,
  listKeys,
  stagedWriteMessage,
  updateBudgetLimit,
  updateKey,
  verifyBudgetSnapshot,
} from '../lib/api.ts'
import type {
  BudgetConsumption,
  BudgetConsumptionEntry,
  BudgetException,
  BudgetLimit,
  BudgetSnapshotDocument,
  BudgetSnapshotVerification,
  BudgetTag,
  BudgetTargetKind,
  BudgetWindow,
  KeyRecord,
  OrgUnit,
  RateLimit,
} from '../lib/api.ts'
import { currencySymbol, money, microsFromUsd, num, usdFromMicros, when } from '../lib/format.ts'
import type { Currency } from '../lib/pricing-catalog.ts'
import { spendText as spendMoneyText } from '../lib/pricing-catalog.ts'
import { readPricingSettings, settingsOf } from '../lib/pricing-catalog-api.ts'
import { displayPath } from '../lib/org-path.ts'
import { budgetTagList } from '../lib/budget-tags.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip, PublicationChip, Tag } from '../components/ui/Chip.tsx'
import { Meter } from '../components/ui/Meter.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { UnitPicker } from '../components/ui/UnitPicker.tsx'
import type { UnitChoice } from '../components/ui/UnitPicker.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { FilterChip } from '../components/ui/FilterChip.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { RowChevron } from '../components/ui/RowChevron.tsx'
import { SearchableTargetSelect } from '../components/ui/SearchableTargetSelect.tsx'
import { patchSearch, useScreenSearch } from '../router.tsx'

const WINDOWS: readonly BudgetWindow[] = ['5hour', 'daily', 'weekly', 'monthly']
const BUDGET_TABS = ['tree', 'tags'] as const
type BudgetTab = typeof BUDGET_TABS[number]
type ExceptionColumn = 'target' | 'window' | 'extra' | 'expires' | 'bundleState'
type AllocationColumn = 'unit' | 'ceiling' | 'childrenReserve' | 'unallocated' | 'uncappedChildren'
type LimitColumn = 'target' | 'activeKeys' | 'window' | 'spent' | 'warn' | 'hard' | 'anchor' | 'bundleState'
type RateColumn = 'target' | 'rpm' | 'tpm' | 'created' | 'bundleState'

/**
 * One comparator for every scalar column on these tables. Keys are compared as
 * strings with numeric chunks, so a micros amount or a row count sorts by its
 * value, not its digit count; the stable id breaks ties in either direction.
 */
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

/** Whole-row activation: opens the same read-only detail as the row's controls. */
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

/** One read-only drawer for every budget table row. */
interface BudgetDetail {
  readonly title: string
  readonly items: ReadonlyArray<readonly [string, ReactNode]>
}

/** The unit chooser used by every "binds to a tree node" dialog. */
function UnitChoiceButton({ canReadOrg, onPick, label }: {
  readonly canReadOrg: boolean
  readonly onPick: (choice: UnitChoice) => void
  readonly label?: string
}): ReactNode {
  const { t } = useUiLocale()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        className="btn"
        type="button"
        disabled={!canReadOrg}
        title={canReadOrg ? t('console.screen.budgets.chooseAUnitFromTheOrganizationTree') : t('console.screen.keys.needsOrgRead')}
        onClick={() => setOpen(true)}
      >{label ?? t('console.screen.budgets.chooseAUnit')}</button>
      <UnitPicker
        open={open}
        title={t('console.screen.budgets.chooseATargetUnit')}
        onClose={() => setOpen(false)}
        onPick={onPick}
      />
    </>
  )
}

/** The Budgets screen: tree node limits and flat budget tags (D27). */
export function Budgets(): ReactNode {
  const session = useSession()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const { t } = useUiLocale()
  const search = useScreenSearch()
  const tab: BudgetTab = search.tab === 'tags' ? 'tags' : 'tree'
  const tabId = useId()
  const tabIds: Readonly<Record<BudgetTab, string>> = { tree: `${tabId}-tab-tree`, tags: `${tabId}-tab-tags` }
  const panelIds: Readonly<Record<BudgetTab, string>> = { tree: `${tabId}-panel-tree`, tags: `${tabId}-panel-tags` }
  const tabRefs = useRef<{ tree: HTMLButtonElement | null; tags: HTMLButtonElement | null }>({ tree: null, tags: null })
  const [detail, setDetail] = useState<BudgetDetail | null>(null)
  const [limitOpen, setLimitOpen] = useState(false)
  const [tagOpen, setTagOpen] = useState(false)
  const [exceptionOpen, setExceptionOpen] = useState(false)
  const [editing, setEditing] = useState<BudgetLimit | null>(null)
  const [deleting, setDeleting] = useState<BudgetLimit | null>(null)
  const [deletingTag, setDeletingTag] = useState<string | null>(null)
  const [tagLimitFor, setTagLimitFor] = useState<BudgetTag | null>(null)
  const [deletingException, setDeletingException] = useState<BudgetException | null>(null)
  const [rateOpen, setRateOpen] = useState(false)
  const [deletingRate, setDeletingRate] = useState<RateLimit | null>(null)

  const canWrite = can(session.capabilities, 'budget:write')
  const canReadOrg = can(session.capabilities, 'org:read')
  const canReadKeys = can(session.capabilities, 'key:read')
  const budgets = useQuery({ queryKey: ['budgets'], queryFn: ({ signal }) => getBudgets(signal) })
  // Totals convert live at the current rate and name its date. Without
  // a settings answer the plain money format is kept — no rate is ever guessed.
  const settings = useQuery({ queryKey: ['settings'], queryFn: ({ signal }) => getSettings(signal), retry: false })
  const pricingSettings = useQuery({
    queryKey: ['pricing-settings'], queryFn: ({ signal }) => readPricingSettings(signal), retry: false,
  })
  // Keys can be numerous, so the New limit dialog picks one through a search
  // box. A refused read stays a named empty list rather than a fake selection.
  const keys = useQuery({
    queryKey: ['keys'], queryFn: ({ signal }) => listKeys(signal),
    enabled: canReadKeys,
  })
  const consumption = useQuery({
    queryKey: ['budgets', 'consumption'],
    queryFn: ({ signal }) => getBudgetConsumption(signal),
    enabled: budgets.data !== undefined,
  })
  const snapshot = useQuery({
    queryKey: ['budgets', 'snapshot'],
    queryFn: ({ signal }) => getBudgetSnapshot(signal),
    enabled: budgets.data !== undefined,
  })
  const [verification, setVerification] = useState<BudgetSnapshotVerification | undefined>(undefined)
  const [verifyError, setVerifyError] = useState<string | undefined>(undefined)

  const pricing = pricingSettings.data === undefined ? undefined : settingsOf(pricingSettings.data)
  const reporting: Currency = settings.data?.locale?.currency ?? 'USD'
  const quote: Currency = pricing?.baseCurrency ?? 'USD'
  const spendText = (micros: number): string => spendMoneyText(micros, quote, reporting, pricing)

  // Budget writes stage a draft when the GatewayConfigBundle channel is up.
  // Probe once per screen: a 501 means legacy mode, which is not an error to
  // surface. Every write toast below reuses this one answer.
  const [bundleConfigured, setBundleConfigured] = useState(false)
  const [strictVersionMode, setStrictVersionMode] = useState(true)
  useEffect(() => {
    let cancelled = false
    getGatewayBundle()
      .then(async () => {
        if (cancelled) return
        setBundleConfigured(true)
        try {
          const mode = await getBundlePublishMode()
          if (!cancelled) setStrictVersionMode(mode.strictVersionMode)
        } catch {
          // A control plane without the mode route keeps the reviewed wording.
        }
      })
      .catch(() => { if (!cancelled) setBundleConfigured(false) })
    return () => { cancelled = true }
  }, [])

  const units = useMemo(() => new Map((budgets.data?.units ?? []).map(unit => [unit.id, unit])), [budgets.data])
  const tagIds = useMemo(() => new Set((budgets.data?.tags ?? []).map(tag => tag.id)), [budgets.data])
  const tagById = useMemo(() => new Map((budgets.data?.tags ?? []).map(tag => [tag.id, tag])), [budgets.data])
  const keyById = useMemo(() => new Map((keys.data ?? []).map(key => [key.id, key])), [keys.data])
  const exceptions = budgets.data?.exceptions ?? []
  const [exceptionsSort, setExceptionsSort] = useState<SortState<ExceptionColumn> | null>(null)
  const sortedExceptions = useMemo(() => sortedBy(exceptions, exceptionsSort, (exception, column) => {
    switch (column) {
      case 'target': return targetLabel(exception.targetKind, exception.targetId, units, undefined, keyById, tagById)
      case 'window': return exception.window
      case 'extra': return exception.extraMicros
      case 'expires': return exception.expiresAt
      case 'bundleState': return exception.state ?? ''
    }
  }, exception => exception.id), [exceptions, exceptionsSort, units, keyById, tagById])
  const { rows: exceptionRows, pager: exceptionPager } = usePagedRows(sortedExceptions.map(entry => entry.id).join(','), sortedExceptions)
  const consumed = useMemo(() => {
    const map = new Map<string, BudgetConsumptionEntry>()
    for (const entry of consumption.data?.entries ?? []) {
      map.set(consumptionKey(entry.targetKind, entry.targetId, entry.window), entry)
    }
    return map
  }, [consumption.data])
  const invalidate = (): void => { void queryClient.invalidateQueries({ queryKey: ['budgets'] }) }
  const createLimit = useMutation({
    mutationFn: createBudgetLimit,
    onSuccess: () => {
      setLimitOpen(false)
      invalidate()
      toast(stagedWriteMessage(t('console.screen.budgets.budgetLimit'), t('console.screen.budgets.limitCreatedItBindsFromItsAnchor'), bundleConfigured, strictVersionMode))
    },
    onError: error => toast(error.message, 'danger'),
  })
  // Setting a limit again on a tag that has none: the tag outlives its limits,
  // so the tag list offers this after the last cap on it was removed.
  const createTagLimit = useMutation({
    mutationFn: createBudgetLimit,
    onSuccess: () => {
      setTagLimitFor(null)
      invalidate()
      toast(stagedWriteMessage(t('console.screen.budgets.budgetLimit'), t('console.screen.budgets.limitCreatedItBindsFromItsAnchor'), bundleConfigured, strictVersionMode))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const editLimit = useMutation({
    mutationFn: ({ id, warnMicros, hardMicros }: EditLimitVars) => updateBudgetLimit(id, { warnMicros, hardMicros }),
    onSuccess: () => {
      setEditing(null)
      invalidate()
      toast(stagedWriteMessage(t('console.screen.budgets.budgetLimit'), t('console.screen.budgets.limitUpdatedTheAnchorIsUnchanged'), bundleConfigured, strictVersionMode))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const removeLimit = useMutation({
    mutationFn: deleteBudgetLimit,
    onSuccess: () => { setDeleting(null); invalidate(); toast(stagedWriteMessage(t('console.screen.budgets.budgetLimit'), t('console.screen.budgets.limitDeleted'), bundleConfigured), 'ok') },
    onError: error => toast(error.message, 'danger'),
  })
  // Deleting a tag is a separate operation from deleting the limit bound to
  // it. The store refuses while a key or a limit still references the tag; its
  // named message is shown verbatim rather than replaced with a generic toast.
  const removeTag = useMutation({
    mutationFn: deleteBudgetTag,
    onSuccess: () => {
      setDeletingTag(null)
      invalidate()
      toast(stagedWriteMessage(t('console.screen.budgets.budgetTag'), t('console.screen.budgets.budgetTagDeleted'), bundleConfigured), 'ok')
    },
    onError: error => toast(error.message, 'danger'),
  })
  const createTag = useMutation({
    mutationFn: async ({ name, warnMicros, hardMicros, keyIds }: CreateTagVars) => {
      const tag = await createBudgetTag(name)
      const patched: string[] = []
      try {
        if (warnMicros !== undefined || hardMicros !== undefined) {
          await createBudgetLimit({
            targetKind: 'budget_tag',
            targetId: tag.id,
            window: 'monthly',
            ...(warnMicros !== undefined ? { warnMicros } : {}),
            ...(hardMicros !== undefined ? { hardMicros } : {}),
          })
        }
        for (const keyId of keyIds) {
          await updateKey(keyId, { budgetTags: [tag.id] })
          patched.push(keyId)
        }
      } catch (error) {
        // No orphan tag or half-bound key: undo every write that landed, then
        // let the mutation's onError toast report the real failure (
        // degrade visibly, never silently). Rollback errors are ignored: the
        // operator needs the original cause, not a cascade of cleanup noise.
        await deleteBudgetTag(tag.id).catch(() => undefined)
        for (const keyId of patched) {
          await updateKey(keyId, { budgetTags: [] }).catch(() => undefined)
        }
        throw error
      }
      return tag
    },
    onSuccess: (_tag, { keyIds }) => {
      setTagOpen(false)
      invalidate()
      toast(stagedWriteMessage(t('console.screen.budgets.budgetTag'), keyIds.length === 0
        ? t('console.screen.budgets.budgetTagCreated')
        : t(keyIds.length === 1 ? 'console.common.budgetTagCreatedNApiKeyBound' : 'console.common.budgetTagCreatedNApiKeysBound', { n: num(keyIds.length) }), bundleConfigured, strictVersionMode))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const createException = useMutation({
    mutationFn: createBudgetException,
    onSuccess: () => {
      setExceptionOpen(false)
      invalidate()
      toast(stagedWriteMessage(t('console.screen.budgets.exception'), t('console.screen.budgets.exceptionCreated'), bundleConfigured, strictVersionMode))
    },
    onError: error => toast(error.message, 'danger'),
  })
  const removeException = useMutation({
    mutationFn: deleteBudgetException,
    onSuccess: () => { setDeletingException(null); invalidate(); toast(stagedWriteMessage(t('console.screen.budgets.exception'), t('console.screen.budgets.exceptionRemoved'), bundleConfigured), 'ok') },
    onError: error => toast(error.message, 'danger'),
  })
  const createRate = useMutation({
    mutationFn: createRateLimit,
    onSuccess: () => { setRateOpen(false); invalidate(); toast(stagedWriteMessage(t('console.screen.budgets.rateLimit'), t('console.screen.budgets.rateLimitCreated'), bundleConfigured, strictVersionMode)) },
    onError: error => toast(error.message, 'danger'),
  })
  const removeRate = useMutation({
    mutationFn: deleteRateLimit,
    onSuccess: () => { setDeletingRate(null); invalidate(); toast(stagedWriteMessage(t('console.screen.budgets.rateLimit'), t('console.screen.budgets.rateLimitDeleted'), bundleConfigured), 'ok') },
    onError: error => toast(error.message, 'danger'),
  })
  const verify = useMutation({
    mutationFn: () => verifyBudgetSnapshot(),
    onSuccess: (result) => {
      setVerifyError(undefined)
      setVerification(result)
      if (result.ok) toast(t('console.screen.budgets.snapshotVerifiedGenerationGeneration', { generation: result.generation }), 'ok')
      else toast(result.reason ?? t('console.screen.budgets.theSnapshotDidNotVerify'), 'danger')
    },
    onError: (error) => {
      setVerification(undefined)
      setVerifyError(error.message)
      toast(error.message, 'danger')
    },
  })
  const downloadSnapshot = (): void => {
    void getBudgetSnapshot()
      .then((doc) => {
        downloadBudgetSnapshot(doc)
        toast(t('console.screen.budgets.signedSnapshotGenerationDownloaded', { generation: doc.snapshot.generation }), 'ok')
      })
      .catch((error: unknown) => {
        toast(error instanceof Error ? error.message : t('console.screen.budgets.theSignedSnapshotCouldNotBeRead'), 'danger')
      })
  }

  const tagLimits = (budgets.data?.limits ?? []).filter(limit => limit.targetKind === 'budget_tag')
  const treeLimits = (budgets.data?.limits ?? []).filter(limit => limit.targetKind === 'unit' || limit.targetKind === 'key' || limit.targetKind === 'principal')
  // A tag is a first-class row: removing its last limit must leave the tag in
  // the list, ready for a new cap, rather than delete the row with the limit.
  const tags = budgets.data?.tags ?? []
  const tagRows: readonly LimitRow[] = [
    ...tagLimits.map(limit => ({ kind: 'limit', limit } as const)),
    ...tags
      .filter(tag => !tagLimits.some(limit => limit.targetId === tag.id))
      .map(tag => ({ kind: 'tag', tag } as const)),
  ]
  const treeRows: readonly LimitRow[] = treeLimits.map(limit => ({ kind: 'limit', limit } as const))
  const rateLimits = budgets.data?.rateLimits ?? []
  const signed = snapshot.data?.snapshot

  const setTab = (next: BudgetTab): void => {
    void navigate(patchSearch('budgets', { tab: next }))
  }
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    const index = BUDGET_TABS.indexOf(tab)
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % BUDGET_TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + BUDGET_TABS.length) % BUDGET_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = BUDGET_TABS.length - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    const next = BUDGET_TABS[nextIndex]!
    setTab(next)
    tabRefs.current[next]?.focus()
  }

  return (
    <>
      <ScreenHeading id="budgets" scope={session.scope} />

      <p className="u-label" style={{ marginBottom: 'var(--afd-s4)', fontSize: 'calc(var(--afd-fs-label) * 1.2)' }}>
        {t('console.screen.budgets.everyRequestClearsTwoIndependentGatesTheBudgetTagLimitOnItsApiKeyAndTheOrgUnitLimitInheritedFromItsAncestorsAndIsAdmittedOnlyWhenBothPass')}
      </p>

      <div style={{ marginBottom: 'var(--afd-s4)' }}>
        <Region
          title={t('console.screen.budgets.snapshot')}
          actions={(
            <>
              <button className="btn btn--primary" type="button" disabled={verify.isPending} onClick={() => verify.mutate()}><ShieldCheck size={12} aria-hidden="true" />{verify.isPending ? t('console.screen.audit.verifying') : t('console.screen.budgets.verify')}</button>
              <button className="btn btn--primary" type="button" disabled={snapshot.isPending} onClick={downloadSnapshot}><Download size={12} aria-hidden="true" />{t('console.screen.budgets.downloadJson')}</button>
            </>
          )}
          footer={(
            <>
              <span>{t('console.screen.budgets.theSignedBundleCarriesThisSectionTheDataPlaneVerifiesItBeforeApplyingPast15MinutesASnapshotIsStale')}</span>
              <span>{t('console.screen.budgets.readOnlyOneShotSeedingFromAFileIs')} <code className="u-mono">aifudogs budgets sync</code></span>
            </>
          )}
        >
          {snapshot.isError
            ? <StateBlock variant="error" title={t('console.screen.budgets.theBudgetSnapshotCouldNotBeRead')} body={snapshot.error.message} />
            : (
              <>
                <div className="readouts-stack">
                  <div className="readouts">
                    <div className="readout"><div className="readout__label">{t('console.screen.budgets.totalLimits')}</div><div className="readout__value">{signed?.limits.length ?? <MissingValue />}</div></div>
                    <div className="readout"><div className="readout__label">{t('console.screen.budgets.orgUnitLimits')}</div><div className="readout__value">{treeLimits.length}</div></div>
                    <div className="readout"><div className="readout__label">{t('console.screen.budgets.budgetTagLimits')}</div><div className="readout__value">{tagLimits.length}</div></div>
                    <div className="readout"><div className="readout__label">{t('console.screen.budgets.rateLimits')}</div><div className="readout__value">{signed?.rateLimits?.length ?? <MissingValue />}</div></div>
                    <div className="readout"><div className="readout__label">{t('console.screen.budgets.exceptions')}</div><div className="readout__value">{budgets.data?.exceptions.length ?? 0}</div></div>
                  </div>
                  <div className="readouts">
                    <div className="readout"><div className="readout__label">{t('console.common.version')}</div><div className="readout__value">{signed?.generation ?? budgets.data?.version ?? <MissingValue />}</div></div>
                    <div className="readout"><div className="readout__label">{t('console.screen.budgets.compiledAt')}</div><div className="readout__value">{when(signed?.compiledAt)}</div></div>
                    <div className="readout"><div className="readout__label">{t('console.screen.budgets.contentDigest')}</div><div className="readout__value">{snapshot.data?.contentDigest?.slice(0, 12) ?? <MissingValue />}</div></div>
                  </div>
                </div>
                {verification !== undefined || verifyError !== undefined
                  ? (
                    <>
                      <SectionSpacer />
                      <div className="u-label" role={verification?.ok === true ? 'status' : 'alert'}>
                        {verification?.ok === true
                          ? (
                            <>
                              <Chip kind="ok">{t('console.screen.budgets.verified')}</Chip>{' '}
                              {t('console.screen.budgets.generationGeneration', { generation: verification.generation })} · {t('console.screen.budgets.nLimits', { n: verification.counts.limits })} ·{' '}
                              {t('console.screen.budgets.nRateLimits', { n: verification.counts.rateLimits })} ·{' '}
                              {verification.contentDigest === undefined
                                ? <>{t('console.screen.budgets.digestDigest', { digest: '' }).trim()} <MissingValue /></>
                                : t('console.screen.budgets.digestDigest', { digest: verification.contentDigest.slice(0, 12) })}
                            </>
                          )
                          : null}
                        {verification?.ok === false
                          ? <><Chip kind="danger">{t('console.screen.budgets.verificationFailed')}</Chip> {verification.reason ?? t('console.screen.budgets.theSignatureDidNotVerify')}</>
                          : null}
                        {verifyError !== undefined ? <><Chip kind="danger">{t('console.screen.budgets.verifyFailed')}</Chip> {verifyError}</> : null}
                      </div>
                    </>
                  )
                  : null}
              </>
            )}
        </Region>
      </div>

      <div className="tabs" role="tablist" aria-label={t('console.screen.budgets.budgetViews')}>
        <button
          ref={(element) => { tabRefs.current.tree = element }}
          className="tab"
          role="tab"
          type="button"
          id={tabIds.tree}
          aria-controls={panelIds.tree}
          aria-selected={tab === 'tree'}
          tabIndex={tab === 'tree' ? 0 : -1}
          onClick={() => setTab('tree')}
          onKeyDown={onTabKeyDown}
        >{t('console.screen.budgets.budgetRateLimits')}</button>
        <button
          ref={(element) => { tabRefs.current.tags = element }}
          className="tab"
          role="tab"
          type="button"
          id={tabIds.tags}
          aria-controls={panelIds.tags}
          aria-selected={tab === 'tags'}
          tabIndex={tab === 'tags' ? 0 : -1}
          onClick={() => setTab('tags')}
          onKeyDown={onTabKeyDown}
        >{t('console.screen.budgets.allocationException')}</button>
      </div>

      <div role="tabpanel" id={panelIds.tags} aria-labelledby={tabIds.tags} tabIndex={0} hidden={tab !== 'tags'}>
        {tab === 'tags' ? queryState(budgets, { subject: 'the budget definitions', capability: 'budget:read' }) ?? (
          <div className="stack">
            <Region
              title={t('console.screen.budgets.allocation')}
              footer={<span>{t('console.screen.budgets.aParentSHardLimitIsACeilingForItsWholeSubtreeTheRemainderIsWhatItsUncappedChildrenAndItsOwnKeysMaySpend')}</span>}
            >
              <AllocationTable limits={treeLimits} units={units} onDetail={setDetail} format={spendText} />
            </Region>

            <Region
              title={t('console.screen.budgets.exceptions')}
              flush
              actions={canWrite ? <button className="btn btn--primary" type="button" onClick={() => setExceptionOpen(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.budgets.newException')}</button> : undefined}
              footer={<span>{t('console.screen.budgets.anExceptionAddsHeadroomToOneTargetForAFixedWindow')}</span>}
            >
              {exceptions.length === 0
                ? <StateBlock variant="empty" title={t('console.screen.budgets.noActiveException')} body={t('console.screen.budgets.aTemporaryOverrunIsAnExceptionWithAnExpiryNotASilentEditOfTheLimit')} />
                : (
                  <>
                  <table className="tbl">
                    <caption className="visually-hidden">{t('console.screen.budgets.exceptions')}</caption>
                    <thead><tr>
                      <SortHeader label={t('console.screen.audit.target')} column="target" sort={exceptionsSort} onSort={column => setExceptionsSort(current => toggleSort(current, column))} />
                      <SortHeader label={t('console.common.window')} column="window" sort={exceptionsSort} onSort={column => setExceptionsSort(current => toggleSort(current, column))} />
                      <SortHeader label={t('console.common.extra')} column="extra" numeric sort={exceptionsSort} onSort={column => setExceptionsSort(current => toggleSort(current, column))} />
                      <SortHeader label={t('console.common.expires')} column="expires" sort={exceptionsSort} onSort={column => setExceptionsSort(current => toggleSort(current, column))} />
                      <SortHeader label={t('console.screen.keys.bundleState')} column="bundleState" sort={exceptionsSort} onSort={column => setExceptionsSort(current => toggleSort(current, column))} />
                      <th scope="col" />
                    </tr></thead>
                    <tbody>
                      {exceptionRows.map(exception => {
                        const name = targetName(exception.targetKind, exception.targetId, units, tagById, keyById)
                        return (
                          <tr key={exception.id} {...rowLinkProps(t('console.screen.budgets.openDetailsForTheWindowExceptionOnTargetid', { window: exception.window, targetId: name }), () => setDetail({
                            title: t('console.screen.budgets.exceptionWindow', { window: exception.window }),
                            items: [
                              [t('console.screen.audit.target'), targetLabel(exception.targetKind, exception.targetId, units, undefined, keyById, tagById)],
                              [t('console.common.window'), exception.window],
                              [t('console.screen.budgets.extraHeadroom'), money(exception.extraMicros)],
                              [t('console.common.expires'), when(exception.expiresAt)],
                            ],
                          }))}>
                            <td>{targetLabel(exception.targetKind, exception.targetId, units, undefined, keyById, tagById)}</td>
                            <td>{translateValue(exception.window)}</td>
                            <td className="num">{spendText(exception.extraMicros)}</td>
                            <td className="u-mono">{when(exception.expiresAt)}</td>
                            <td><PublicationChip state={exception.state} /></td>
                            <td className="actions">
                              <button className="iconbtn iconbtn--danger" type="button" disabled={!canWrite} aria-label={t('console.screen.budgets.removeExceptionForTargetid', { targetId: name })} title={t('console.screen.budgets.removeException')} onClick={() => setDeletingException(exception)}><Trash2 size={13} aria-hidden="true" /></button>
                              <RowChevron />
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                  {exceptionRows.length > 0 ? exceptionPager : null}
                  </>
                )}
            </Region>
          </div>
        ) : null}
      </div>
      <div role="tabpanel" id={panelIds.tree} aria-labelledby={tabIds.tree} tabIndex={0} hidden={tab !== 'tree'}>
        {tab === 'tree' ? queryState(budgets, { subject: 'the budget definitions', capability: 'budget:read' }) ?? (
          <div className="stack">
            <Region
              title={t('console.screen.budgets.orgUnitLimits')}
              flush
              actions={canWrite ? <button className="btn btn--primary" type="button" title={canWrite ? t('console.screen.budgets.createALimit') : t('console.screen.budgets.needsBudgetWrite')} onClick={() => setLimitOpen(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.budgets.newLimit')}</button> : undefined}
            >
              <LimitsTable
                prompt={<p className="u-label table-prompt">{t('console.screen.budgets.aUnitHardLimitCapsItsWholeSubtreeChildrenAndKeysShareTheRemainder')}</p>}
                rows={treeRows}
                units={units}
                keys={keys.data ?? []}
                keyById={keyById}
                tagIds={tagIds}
                tagById={tagById}
                consumed={consumed}
                consumption={consumption.data}
                canWrite={canWrite}
                onEdit={setEditing}
                onDelete={setDeleting}
                onDeleteTag={setDeletingTag}
                onDetail={setDetail}
                format={spendText}
              />
            </Region>
            <Region
              title={t('console.screen.budgets.tagLimits')}
              flush
              actions={canWrite ? <button className="btn btn--primary" type="button" title={canWrite ? t('console.screen.budgets.createABudgetTag') : t('console.screen.budgets.needsBudgetWrite')} onClick={() => setTagOpen(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.budgets.newBudgetTag')}</button> : undefined}
            >
              <LimitsTable
                prompt={<p className="u-label table-prompt">{t('console.screen.budgets.aTagIsFlatNoParentNoRollUpEachTagOnAKeyIsAnIndependentGate')}</p>}
                rows={tagRows}
                units={units}
                keys={keys.data ?? []}
                keyById={keyById}
                tagIds={tagIds}
                tagById={tagById}
                consumed={consumed}
                consumption={consumption.data}
                canWrite={canWrite}
                onEdit={setEditing}
                onDelete={setDeleting}
                onDeleteTag={setDeletingTag}
                onAddLimit={setTagLimitFor}
                onDetail={setDetail}
                format={spendText}
              />
            </Region>

            <Region
              title={t('console.screen.budgets.rateLimits')}
              flush
              actions={canWrite ? <button className="btn btn--primary" type="button" onClick={() => setRateOpen(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.budgets.newRateLimit')}</button> : undefined}
              footer={(
                <span>
                  {t('console.screen.budgets.rpmTpmAreTumblingUtcMinuteCountersARequestMustClearSpendAndRateLimitsInOneAtomicReservation')}
                </span>
              )}
            >
              <RateLimitsTable
                limits={rateLimits}
                units={units}
                keyById={keyById}
                tagIds={tagIds}
                tagById={tagById}
                canWrite={canWrite}
                onNew={() => setRateOpen(true)}
                onDelete={setDeletingRate}
                onDetail={setDetail}
              />
            </Region>
          </div>
        ) : null}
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

      <LimitDialog
        open={limitOpen}
        units={budgets.data?.units ?? []}
        canReadOrg={canReadOrg}
        busy={createLimit.isPending}
        onClose={() => setLimitOpen(false)}
        onCreate={input => createLimit.mutate(input)}
      />
      <EditLimitDialog
        limit={editing}
        targetName={editing === null ? undefined : targetName(editing.targetKind, editing.targetId, units, tagById, keyById)}
        busy={editLimit.isPending}
        onClose={() => setEditing(null)}
        onSave={(warnMicros, hardMicros) => { if (editing !== null) editLimit.mutate({ id: editing.id, warnMicros, hardMicros }) }}
      />
      <DeleteLimitDialog
        limit={deleting}
        targetName={deleting === null ? undefined : targetName(deleting.targetKind, deleting.targetId, units, tagById, keyById)}
        busy={removeLimit.isPending}
        onClose={() => setDeleting(null)}
        onDelete={() => { if (deleting !== null) removeLimit.mutate(deleting.id) }}
      />
      <DeleteTagDialog
        tagId={deletingTag}
        name={deletingTag === null ? undefined : budgets.data?.tags.find(tag => tag.id === deletingTag)?.name}
        busy={removeTag.isPending}
        onClose={() => setDeletingTag(null)}
        onDelete={() => { if (deletingTag !== null) removeTag.mutate(deletingTag) }}
      />
      <TagLimitDialog
        tag={tagLimitFor}
        busy={createTagLimit.isPending}
        onClose={() => setTagLimitFor(null)}
        onCreate={input => createTagLimit.mutate(input)}
      />
      <NewTagDialog
        open={tagOpen}
        tags={budgets.data?.tags ?? []}
        keys={keys.data ?? []}
        busy={createTag.isPending}
        onClose={() => setTagOpen(false)}
        onCreate={input => createTag.mutate(input)}
      />
      <NewExceptionDialog
        open={exceptionOpen}
        units={budgets.data?.units ?? []}
        tags={budgets.data?.tags ?? []}
        canReadOrg={canReadOrg}
        busy={createException.isPending}
        onClose={() => setExceptionOpen(false)}
        onCreate={input => createException.mutate(input)}
      />
      <DeleteExceptionDialog
        exception={deletingException}
        targetName={deletingException === null ? undefined : targetName(deletingException.targetKind, deletingException.targetId, units, tagById, keyById)}
        busy={removeException.isPending}
        onClose={() => setDeletingException(null)}
        onDelete={() => { if (deletingException !== null) removeException.mutate(deletingException.id) }}
      />
      <RateLimitDialog
        open={rateOpen}
        units={budgets.data?.units ?? []}
        tags={budgets.data?.tags ?? []}
        keys={keys.data ?? []}
        canReadOrg={canReadOrg}
        busy={createRate.isPending}
        onClose={() => setRateOpen(false)}
        onCreate={input => createRate.mutate(input)}
      />
      <DeleteRateLimitDialog
        limit={deletingRate}
        targetName={deletingRate === null ? undefined : targetName(deletingRate.targetKind, deletingRate.targetId, units, tagById, keyById)}
        busy={removeRate.isPending}
        onClose={() => setDeletingRate(null)}
        onDelete={() => { if (deletingRate !== null) removeRate.mutate(deletingRate.id) }}
      />
    </>
  )
}

/** Save the exact signed document, as the data plane's cache file expects it. */
function downloadBudgetSnapshot(doc: BudgetSnapshotDocument): void {
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `budgets-${doc.snapshot.generation}.json`
  anchor.click()
  URL.revokeObjectURL(url)
}

interface EditLimitVars {
  readonly id: string
  readonly warnMicros: number | null
  readonly hardMicros: number | null
}

interface CreateTagVars {
  readonly name: string
  readonly warnMicros?: number
  readonly hardMicros?: number
  readonly keyIds: readonly string[]
}

/**
 * The delegated ceiling, rendered (D82).
 *
 * A unit's hard limit is a ceiling for its whole subtree. A child's limit may
 * not exceed the parent's unallocated remainder, so this table shows what is
 * left after the capped children take their share - and which children have no
 * cap at all, because an uncapped child may still consume the remainder at
 * runtime.
 */
function AllocationTable({ limits, units, onDetail, format }: {
  readonly limits: readonly BudgetLimit[]
  readonly units: ReadonlyMap<string, OrgUnit>
  readonly onDetail: (detail: BudgetDetail) => void
  readonly format: (micros: number) => string
}): ReactNode {
  const { t } = useUiLocale()
  const window = 'monthly' as const
  const capOf = new Map(
    limits
      .filter(limit => limit.targetKind === 'unit' && limit.window === window && limit.hardMicros !== undefined)
      .map(limit => [limit.targetId, limit.hardMicros as number]),
  )
  const childrenOf = new Map<string, string[]>()
  for (const unit of units.values()) {
    if (unit.parentId === undefined) continue
    const list = childrenOf.get(unit.parentId) ?? []
    list.push(unit.id)
    childrenOf.set(unit.parentId, list)
  }
  const rows = [...capOf.entries()].map(([id, cap]) => {
    const children = childrenOf.get(id) ?? []
    const allocated = children.reduce((sum, child) => sum + (capOf.get(child) ?? 0), 0)
    const uncapped = children.filter(child => !capOf.has(child))
    return { id, cap, allocated, remainder: cap - allocated, uncapped }
  })
  const [sort, setSort] = useState<SortState<AllocationColumn> | null>(null)
  const ordered = useMemo(() => sortedBy(rows, sort, (row, column) => {
    switch (column) {
      case 'unit': return displayPath(units.get(row.id)?.path ?? row.id, units)
      case 'ceiling': return row.cap
      case 'childrenReserve': return row.allocated
      case 'unallocated': return row.remainder
      case 'uncappedChildren': return row.uncapped.length
    }
  }, row => row.id), [rows, sort, units])
  const { rows: visible, pager } = usePagedRows(ordered.map(row => row.id).join(','), ordered)
  if (ordered.length === 0) {
    return <StateBlock variant="empty" title={t('console.screen.budgets.noMonthlyCeiling')} body={t('console.screen.budgets.aUnitWithAMonthlyHardLimitBecomesACeilingForItsWholeSubtreeSetOneToSeeTheAllocation')} />
  }
  return (
    <>
    <table className="tbl">
      <caption className="visually-hidden">{t('console.screen.budgets.allocation')}</caption>
      <thead>
        <tr>
          <SortHeader label={t('console.screen.budgets.unit')} column="unit" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.ceiling')} column="ceiling" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.childrenReserve')} column="childrenReserve" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.unallocated')} column="unallocated" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.uncappedChildren')} column="uncappedChildren" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
        </tr>
      </thead>
      <tbody>
        {visible.map(row => (
          <tr key={row.id} {...rowLinkProps(t('console.screen.budgets.openAllocationDetailsForPath', { path: displayPath(units.get(row.id)?.path ?? row.id, units) }), () => onDetail({
            title: t('console.screen.budgets.allocationUnit', { unit: units.get(row.id)?.name ?? row.id }),
            items: [
              [t('console.screen.budgets.unit'), <span className="u-mono">{displayPath(units.get(row.id)?.path ?? row.id, units)}</span>],
              [t('console.screen.budgets.ceiling'), money(row.cap)],
              [t('console.screen.budgets.childrenReserve'), money(row.allocated)],
              [t('console.screen.budgets.unallocated'), money(row.remainder)],
              [t('console.screen.budgets.uncappedChildren'), row.uncapped.length === 0 ? t('console.screen.egress.none') : t('console.screen.budgets.nMayConsumeTheRemainder', { n: row.uncapped.length })],
            ],
          }))}>
            <td><span className="u-mono">{displayPath(units.get(row.id)?.path ?? row.id, units)}</span></td>
            <td className="num">{format(row.cap)}</td>
            <td className="num">{format(row.allocated)}</td>
            <td className="num">{format(row.remainder)}</td>
            <td>
              {row.uncapped.length === 0
                ? <Chip kind="mute">{t('console.screen.egress.none')}</Chip>
                : <Chip kind="warn">{t('console.screen.budgets.nMayConsumeTheRemainder', { n: row.uncapped.length })}</Chip>}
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

/** Active API keys that carry a budget tag, whether or not it has a limit. */
function boundTagKeyCount(tagId: string, keys: readonly KeyRecord[]): number {
  return keys.filter(key => key.disabled === false && budgetTagList(key).includes(tagId)).length
}

/**
 * How many API keys can spend under a limit's target — the console-side mirror
 * of the data-plane binding. A key binds to a budget tag through its flat tag
 * list, to a unit through its org node or any descendant (ancestor-cumulative),
 * to itself by id, and to a principal through its principalId. A key with no
 * orgUnitId is root-bound and counts under no unit.
 */
function boundKeyCount(limit: BudgetLimit, keys: readonly KeyRecord[], units: ReadonlyMap<string, OrgUnit>): number {
  // A disabled key cannot spend, so it never counts as bound — for any target
  // kind, including a direct key binding.
  const active = keys.filter(key => key.disabled === false)
  switch (limit.targetKind) {
    case 'budget_tag':
      return boundTagKeyCount(limit.targetId, keys)
    case 'unit': {
      // Close the set of target + every descendant via the parentId links.
      const bound = new Set<string>([limit.targetId])
      let grew = true
      while (grew) {
        grew = false
        for (const unit of units.values()) {
          if (unit.parentId !== undefined && bound.has(unit.parentId) && !bound.has(unit.id)) {
            bound.add(unit.id)
            grew = true
          }
        }
      }
      return active.filter(key => key.orgUnitId !== undefined && bound.has(key.orgUnitId)).length
    }
    case 'key':
      return active.some(key => key.id === limit.targetId) ? 1 : 0
    case 'principal':
      return active.filter(key => key.principalId === limit.targetId).length
  }
}

/**
 * A row in a limits table. A budget tag with no cap today is still a row: the
 * tag is the registry object and a limit is just one window's cap on it.
 */
type LimitRow =
  | { readonly kind: 'limit'; readonly limit: BudgetLimit }
  | { readonly kind: 'tag'; readonly tag: BudgetTag }

function LimitsTable({ rows, units, keys, keyById, tagIds, tagById, consumed, consumption, canWrite, onEdit, onDelete, onDeleteTag, onAddLimit, onDetail, prompt, format }: {
  readonly rows: readonly LimitRow[]
  readonly units: ReadonlyMap<string, OrgUnit>
  readonly keys: readonly KeyRecord[]
  readonly keyById: ReadonlyMap<string, KeyRecord>
  readonly tagIds: ReadonlySet<string>
  readonly tagById: ReadonlyMap<string, BudgetTag>
  readonly consumed: ReadonlyMap<string, BudgetConsumptionEntry>
  readonly consumption: BudgetConsumption | undefined
  readonly canWrite: boolean
  readonly onEdit: (limit: BudgetLimit) => void
  readonly onDelete: (limit: BudgetLimit) => void
  readonly onDeleteTag: (tagId: string) => void
  readonly onAddLimit?: (tag: BudgetTag) => void
  readonly onDetail: (detail: BudgetDetail) => void
  readonly prompt?: ReactNode
  readonly format: (micros: number) => string
}): ReactNode {
  const { t } = useUiLocale()
  const [sort, setSort] = useState<SortState<LimitColumn> | null>(null)
  const idOf = (row: LimitRow): string => row.kind === 'limit' ? row.limit.id : `tag:${row.tag.id}`
  const ordered = useMemo(() => sortedBy(rows, sort, (row, column) => {
    if (row.kind === 'tag') {
      switch (column) {
        case 'target': return targetLabel('budget_tag', row.tag.id, units, tagIds, keyById, tagById)
        case 'activeKeys': return boundTagKeyCount(row.tag.id, keys)
        default: return ''
      }
    }
    const limit = row.limit
    switch (column) {
      case 'target': return targetLabel(limit.targetKind, limit.targetId, units, tagIds, keyById, tagById)
      case 'activeKeys': return boundKeyCount(limit, keys, units)
      case 'window': return limit.window
      case 'spent': return consumed.get(consumptionKey(limit.targetKind, limit.targetId, limit.window))?.spentMicros ?? -1
      case 'warn': return limit.warnMicros ?? -1
      case 'hard': return limit.hardMicros ?? -1
      case 'anchor': return limit.anchorAt
      case 'bundleState': return limit.state ?? ''
    }
  }, idOf), [rows, sort, units, tagIds, keyById, tagById, keys, consumed])
  const { rows: visible, pager } = usePagedRows(ordered.map(idOf).join(','), ordered)
  if (ordered.length === 0) {
    return <StateBlock variant="empty" title={t('console.screen.budgets.noLimitOnThisSide')} body={t('console.screen.budgets.aRequestStillHasToClearTheOtherMechanismCreateALimitToBindThisSide')} />
  }
  return (
    <>
      {prompt ?? null}
      <table className="tbl">
        <caption className="visually-hidden">{t('console.screen.budgets.budgetLimit')}</caption>
        <thead><tr>
          <SortHeader label={t('console.screen.audit.target')} column="target" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.activeKeys')} column="activeKeys" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.common.window')} column="window" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.spent')} column="spent" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.warn')} column="warn" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.hard')} column="hard" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.audit.anchor')} column="anchor" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.keys.bundleState')} column="bundleState" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <th scope="col" />
        </tr></thead>
        <tbody>
          {visible.map(row => {
            if (row.kind === 'tag') {
              const tag = row.tag
              const name = targetName('budget_tag', tag.id, units, tagById, keyById)
              return (
                <tr key={`tag:${tag.id}`}>
                  <td>{targetLabel('budget_tag', tag.id, units, tagIds, keyById, tagById)}</td>
                  <td className="num">{num(boundTagKeyCount(tag.id, keys))}</td>
                  <td><MissingValue /></td>
                  <td><MissingValue /></td>
                  <td><MissingValue /></td>
                  <td className="num"><MissingValue /></td>
                  <td className="u-mono"><MissingValue /></td>
                  <td><Chip kind="mute">{t('console.screen.budgets.noLimit')}</Chip></td>
                  <td className="actions">
                    <button className="iconbtn" type="button" disabled={!canWrite} aria-label={t('console.screen.budgets.setLimitForTargetid', { targetId: name })} title={canWrite ? t('console.screen.budgets.setLimit') : t('console.screen.budgets.needsBudgetWrite')} onClick={() => onAddLimit?.(tag)}><Plus size={13} aria-hidden="true" /></button>
                    <button className="iconbtn iconbtn--danger" type="button" disabled={!canWrite} aria-label={t('console.screen.budgets.deleteTagTargetid', { targetId: name })} title={canWrite ? t('console.screen.budgets.deleteTagLimitsBoundToItAreNotDeleted') : t('console.screen.budgets.needsBudgetWrite')} onClick={() => onDeleteTag(tag.id)}><TagX size={13} aria-hidden="true" /></button>
                  </td>
                </tr>
              )
            }
            const limit = row.limit
            // Every string about this row names the target the way the cell
            // does; the id never leaks into a tooltip or a screen-reader label.
            const name = targetName(limit.targetKind, limit.targetId, units, tagById, keyById)
            return (
              <tr key={limit.id} {...rowLinkProps(t('console.screen.budgets.openDetailsForTheWindowLimitOnTargetid', { window: limit.window, targetId: name }), () => onDetail({
                title: t('console.screen.budgets.limitWindow', { window: limit.window }),
                items: [
                  [t('console.screen.audit.target'), targetLabel(limit.targetKind, limit.targetId, units, tagIds, keyById, tagById)],
                  [t('console.screen.budgets.activeKeysBound'), num(boundKeyCount(limit, keys, units))],
                  [t('console.common.window'), limit.window],
                  [t('console.screen.budgets.warn'), limit.warnMicros === undefined ? <MissingValue /> : money(limit.warnMicros)],
                  [t('console.screen.budgets.hard'), limit.hardMicros === undefined ? <MissingValue /> : money(limit.hardMicros)],
                  [t('console.screen.audit.anchor'), when(limit.anchorAt)],
                ],
              }))}>
                <td>{targetLabel(limit.targetKind, limit.targetId, units, tagIds, keyById, tagById)}</td>
                <td className="num">{num(boundKeyCount(limit, keys, units))}</td>
                <td><Tag>{limit.window}</Tag></td>
                <td>
                  <ConsumptionCell
                    limit={limit}
                    entry={consumed.get(consumptionKey(limit.targetKind, limit.targetId, limit.window))}
                    reported={consumption !== undefined}
                    source={consumption?.source}
                  />
                </td>
                <td className="num">{limit.warnMicros === undefined ? <MissingValue /> : format(limit.warnMicros)}</td>
                <td className="num">{limit.hardMicros === undefined ? <MissingValue /> : format(limit.hardMicros)}</td>
                <td className="u-mono">{when(limit.anchorAt)}</td>
                <td><PublicationChip state={limit.state} /></td>
                <td className="actions">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                    <button className="iconbtn" type="button" disabled={!canWrite} aria-label={t('console.screen.budgets.editTargetid', { targetId: name })} title={t('console.screen.budgets.editLimit')} onClick={() => onEdit(limit)}><Pencil size={13} aria-hidden="true" /></button>
                    <button className="iconbtn" type="button" disabled={!canWrite} aria-label={t('console.screen.budgets.deleteTargetid', { targetId: name })} title={t('console.screen.budgets.deleteLimit')} onClick={() => onDelete(limit)}><CircleMinus size={13} aria-hidden="true" /></button>
                    {limit.targetKind === 'budget_tag' ? (
                      <button
                        className="iconbtn iconbtn--danger"
                        type="button"
                        disabled={!canWrite}
                        aria-label={t('console.screen.budgets.deleteTagTargetid', { targetId: name })}
                        title={canWrite ? t('console.screen.budgets.deleteTagLimitsBoundToItAreNotDeleted') : t('console.screen.budgets.needsBudgetWrite')}
                        onClick={() => onDeleteTag(limit.targetId)}
                      ><TagX size={13} aria-hidden="true" /></button>
                    ) : null}
                  </span>
                  <RowChevron />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {visible.length > 0 ? pager : null}
    </>
  )
}

/** The rate-limits section: same 10-row paging as the two limits tables. */
function RateLimitsTable({ limits, units, keyById, tagIds, tagById, canWrite, onNew, onDelete, onDetail }: {
  readonly limits: readonly RateLimit[]
  readonly units: ReadonlyMap<string, OrgUnit>
  readonly keyById: ReadonlyMap<string, KeyRecord>
  readonly tagIds: ReadonlySet<string>
  readonly tagById: ReadonlyMap<string, BudgetTag>
  readonly canWrite: boolean
  readonly onNew: () => void
  readonly onDelete: (limit: RateLimit) => void
  readonly onDetail: (detail: BudgetDetail) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [sort, setSort] = useState<SortState<RateColumn> | null>(null)
  const ordered = useMemo(() => sortedBy(limits, sort, (limit, column) => {
    switch (column) {
      case 'target': return targetLabel(limit.targetKind, limit.targetId, units, tagIds, keyById, tagById)
      case 'rpm': return limit.rpm ?? -1
      case 'tpm': return limit.tpm ?? -1
      case 'created': return limit.createdAt
      case 'bundleState': return limit.state ?? ''
    }
  }, limit => limit.id), [limits, sort, units, tagIds, keyById, tagById])
  const { rows, pager } = usePagedRows(ordered.map(limit => limit.id).join(','), ordered)
  if (ordered.length === 0) {
    return <StateBlock variant="empty" title={t('console.screen.budgets.noRpmTpmLimit')} body={t('console.screen.budgets.addARateLimitToCapRequestOrTokenThroughputPerMinute')} action={canWrite ? <button className="btn btn--primary" type="button" onClick={onNew}><Plus size={12} aria-hidden="true" /> {t('console.screen.budgets.newRateLimit')}</button> : undefined} />
  }
  return (
    <>
      <table className="tbl">
        <caption className="visually-hidden">{t('console.screen.budgets.rateLimit')}</caption>
        <thead><tr>
          <SortHeader label={t('console.screen.audit.target')} column="target" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.rpm')} column="rpm" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.budgets.tpm')} column="tpm" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.common.created')} column="created" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <SortHeader label={t('console.screen.keys.bundleState')} column="bundleState" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
          <th scope="col" />
        </tr></thead>
        <tbody>
          {rows.map(limit => {
            const name = targetName(limit.targetKind, limit.targetId, units, tagById, keyById)
            return (
              <tr key={limit.id} {...rowLinkProps(t('console.screen.budgets.openDetailsForTheRateLimitOnTargetid', { targetId: name }), () => onDetail({
                title: t('console.screen.budgets.rateLimit'),
                items: [
                  [t('console.screen.audit.target'), targetLabel(limit.targetKind, limit.targetId, units, tagIds, keyById, tagById)],
                  [t('console.screen.budgets.rpm'), limit.rpm === undefined ? <MissingValue /> : num(limit.rpm)],
                  [t('console.screen.budgets.tpm'), limit.tpm === undefined ? <MissingValue /> : num(limit.tpm)],
                  [t('console.common.created'), when(limit.createdAt)],
                ],
              }))}>
                <td>{targetLabel(limit.targetKind, limit.targetId, units, tagIds, keyById, tagById)}</td>
                <td className="num">{limit.rpm === undefined ? <MissingValue /> : num(limit.rpm)}</td>
                <td className="num">{limit.tpm === undefined ? <MissingValue /> : num(limit.tpm)}</td>
                <td className="u-mono">{when(limit.createdAt)}</td>
                <td><PublicationChip state={limit.state} /></td>
                <td className="actions">
                  <button className="iconbtn iconbtn--danger" type="button" disabled={!canWrite} aria-label={t('console.screen.budgets.deleteId', { id: name })} title={t('console.screen.budgets.deleteRateLimit')} onClick={() => onDelete(limit)}><Trash2 size={13} aria-hidden="true" /></button>
                  <RowChevron />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {rows.length > 0 ? pager : null}
    </>
  )
}

/** One limit's spent bar, or the named state when no roll-up was read. */
function ConsumptionCell({ limit, entry, reported, source }: {
  readonly limit: BudgetLimit
  readonly entry: BudgetConsumptionEntry | undefined
  readonly reported: boolean
  readonly source: BudgetConsumption['source']
}): ReactNode {
  const { t } = useUiLocale()
  if (!reported) return <span className="u-muted">{t('console.lib.gates.notReported')}</span>
  if (entry === undefined) {
    return <span className="u-muted">{source === 'live' ? t('console.screen.budgets.noSpendInThisWindow') : t('console.screen.budgets.noUsageShippedForThisWindow')}</span>
  }
  return (
    <>
      <Meter
        used={entry.spentMicros}
        {...(limit.warnMicros === undefined ? {} : { warn: limit.warnMicros })}
        {...(limit.hardMicros === undefined ? {} : { hard: limit.hardMicros })}
      />
      <span className="u-label">
        {source === 'live'
          ? <>{t('console.screen.budgets.liveReservationCountersSinceStart', { start: entry.windowStart })}</>
          : <>{t(entry.requests === 1 ? 'console.common.nRequestSinceStart' : 'console.common.nRequestsSinceStart', { n: num(entry.requests), start: entry.windowStart })}</>}
      </span>
    </>
  )
}

/** The join key between a limit and its roll-up entry. */
function consumptionKey(kind: BudgetTargetKind, targetId: string, window: BudgetWindow): string {
  return `${kind}:${targetId}:${window}`
}

/**
 * What the console calls a budget target in prose: its human name. The opaque
 * id stays in the row keys, the request bodies and the API, never on screen —
 * an operator scans for "Production", not for a UUID. An unknown target (a tag
 * that was deleted under a stale limit, say) falls back to the id because there
 * is nothing better to print.
 */
function targetName(
  kind: BudgetTargetKind,
  id: string,
  units: ReadonlyMap<string, OrgUnit>,
  tagById: ReadonlyMap<string, BudgetTag> | undefined,
  keyById: ReadonlyMap<string, KeyRecord> | undefined,
): string {
  const name = kind === 'budget_tag'
    ? tagById?.get(id)?.name
    : kind === 'unit'
      ? units.get(id)?.name
      : kind === 'key'
        ? keyById?.get(id)?.name
        : undefined
  return name !== undefined && name.length > 0 ? name : id
}

function targetLabel(
  kind: BudgetTargetKind,
  id: string,
  units: ReadonlyMap<string, OrgUnit>,
  tagIds?: ReadonlySet<string>,
  keyById?: ReadonlyMap<string, KeyRecord>,
  tagById?: ReadonlyMap<string, BudgetTag>,
): ReactNode {
  if (kind === 'unit') {
    const unit = units.get(id)
    return (
      <span>
        <span>{unit?.name ?? id}</span>{' '}
        <span className="u-mono u-label">{displayPath(unit?.path ?? id, units)}</span>{' '}
        <Chip kind="mute">{translate('console.screen.budgets.treeNode')}</Chip>
      </span>
    )
  }
  if (kind === 'budget_tag') {
    return (
      <span>
        <span>{targetName(kind, id, units, tagById, keyById)}</span>{' '}
        <Chip kind="mute">{translate('console.screen.budgets.budgetTag2')}</Chip>
        {tagIds !== undefined && !tagIds.has(id) ? <Chip kind="warn">{translate('console.screen.budgets.tagMissing')}</Chip> : null}
      </span>
    )
  }
  if (kind === 'key') {
    return (
      <span>
        <span>{keyById?.get(id)?.name ?? id}</span>{' '}
        <Chip kind="mute">{translate('console.screen.egress.apiKey')}</Chip>
      </span>
    )
  }
  return (
    <span>
      <span className="u-mono">{id}</span>{' '}
      <Chip kind="mute">{translate('console.screen.budgets.principal')}</Chip>
    </span>
  )
}

function LimitDialog({ open, units, canReadOrg, busy, onClose, onCreate }: {
  readonly open: boolean
  readonly units: readonly OrgUnit[]
  readonly canReadOrg: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCreate: (input: {
    targetKind: BudgetTargetKind
    targetId: string
    window: BudgetWindow
    warnMicros?: number
    hardMicros?: number
  }) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [targetId, setTargetId] = useState('')
  const [picked, setPicked] = useState<UnitChoice | null>(null)
  const [window, setWindow] = useState<BudgetWindow>('daily')
  const [warn, setWarn] = useState('80.00')
  const [hard, setHard] = useState('150.00')
  // Every dialog on this screen is mounted at once; scope field ids per
  // instance so a <label for> can never resolve to a hidden dialog's input.
  const fieldId = useId()
  const windowId = `${fieldId}-window`
  const targetFieldId = `${fieldId}-target`
  const warnId = `${fieldId}-warn`
  const hardId = `${fieldId}-hard`
  useEffect(() => { if (open) { setTargetId(units[0]?.id ?? ''); setPicked(null); setWindow('daily'); setWarn('80.00'); setHard('150.00') } }, [open, units])
  const unitOptions = units.map(unit => ({ id: unit.id, label: `${unit.name} · ${displayPath(unit.path)}` }))
  // Blank means "no threshold", not zero: microsFromUsd('') is 0, and the
  // create API distinguishes an omitted threshold from a real $0 cap.
  const warnValue = warn.trim()
  const hardValue = hard.trim()
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.budgets.newOrgUnitBudgetLimit')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || targetId.length === 0}
            onClick={() => onCreate({
              targetKind: 'unit',
              targetId,
              window,
              ...(warnValue.length === 0 ? {} : { warnMicros: microsFromUsd(warnValue) }),
              ...(hardValue.length === 0 ? {} : { hardMicros: microsFromUsd(hardValue) }),
            })}
          ><Plus size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.creating') : t('console.screen.budgets.createLimit')}</button>
        </>
      )}
    >
      <div className="formgrid">
        <div className="field">
          <label htmlFor={windowId}>{t('console.common.window')}</label>
          <select className="input" id={windowId} value={window} onChange={event => setWindow(event.target.value as BudgetWindow)}>
            {WINDOWS.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </div>
        <div className="field full">
          <label htmlFor={targetFieldId}>{t('console.screen.audit.target')}</label>
          {/* The dropdown and the tree chooser share one row: the button
              sits immediately to the right of the target select. */}
          <div className="filterbar">
            {unitOptions.length > 0 ? (
              <select className="input" id={targetFieldId} value={targetId} onChange={event => setTargetId(event.target.value)}>
                {unitOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            ) : (
              <input
                className="input"
                id={targetFieldId}
                value={targetId}
                placeholder={t('console.screen.budgets.orgUnitId')}
                onChange={event => setTargetId(event.target.value)}
              />
            )}
            <UnitChoiceButton
              canReadOrg={canReadOrg}
              onPick={(choice) => { setTargetId(choice.id); setPicked(choice) }}
            />
          </div>
          {picked === null ? null : <span className="u-label">{picked.label}</span>}
        </div>
        <div className="field">
          <label htmlFor={warnId}>{t('console.screen.budgets.warnCurrency', { currency: currencySymbol() })}</label>
          <input className="input" id={warnId} type="number" value={warn} onChange={event => setWarn(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={hardId}>{t('console.screen.budgets.hardCurrency', { currency: currencySymbol() })}</label>
          <input className="input" id={hardId} type="number" value={hard} onChange={event => setHard(event.target.value)} />
        </div>
      </div>
    </Dialog>
  )
}

/**
 * A limit on a tag that has none: the tag rows outlive their limits, so the
 * table offers this instead of forcing the tag through New budget tag again.
 * The target is the tag itself, chosen by the row, so there is no picker.
 */
function TagLimitDialog({ tag, busy, onClose, onCreate }: {
  readonly tag: BudgetTag | null
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCreate: (input: {
    targetKind: BudgetTargetKind
    targetId: string
    window: BudgetWindow
    warnMicros?: number
    hardMicros?: number
  }) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [window, setWindow] = useState<BudgetWindow>('daily')
  const [warn, setWarn] = useState('80.00')
  const [hard, setHard] = useState('150.00')
  const fieldId = useId()
  const windowId = `${fieldId}-window`
  const warnId = `${fieldId}-warn`
  const hardId = `${fieldId}-hard`
  const open = tag !== null
  useEffect(() => { if (open) { setWindow('daily'); setWarn('80.00'); setHard('150.00') } }, [open, tag?.id])
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.budgets.newBudgetTagLimit')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || tag === null}
            onClick={() => {
              if (tag === null) return
              onCreate({ targetKind: 'budget_tag', targetId: tag.id, window, warnMicros: microsFromUsd(warn), hardMicros: microsFromUsd(hard) })
            }}
          ><Plus size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.creating') : t('console.screen.budgets.createLimit')}</button>
        </>
      )}
    >
      <div className="formgrid">
        <div className="field full">
          <span className="u-label">{t('console.screen.audit.target')}</span>
          <span>{tag?.name ?? tag?.id}</span>
        </div>
        <div className="field">
          <label htmlFor={windowId}>{t('console.common.window')}</label>
          <select className="input" id={windowId} value={window} onChange={event => setWindow(event.target.value as BudgetWindow)}>
            {WINDOWS.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor={warnId}>{t('console.screen.budgets.warnCurrency', { currency: currencySymbol() })}</label>
          <input className="input" id={warnId} type="number" value={warn} onChange={event => setWarn(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={hardId}>{t('console.screen.budgets.hardCurrency', { currency: currencySymbol() })}</label>
          <input className="input" id={hardId} type="number" value={hard} onChange={event => setHard(event.target.value)} />
        </div>
      </div>
    </Dialog>
  )
}

function RateLimitDialog({ open, units, tags, keys, canReadOrg, busy, onClose, onCreate }: {
  readonly open: boolean
  readonly units: readonly OrgUnit[]
  readonly tags: readonly BudgetTag[]
  readonly keys: readonly KeyRecord[]
  readonly canReadOrg: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCreate: (input: {
    targetKind: BudgetTargetKind
    targetId: string
    rpm?: number
    tpm?: number
  }) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [targetKind, setTargetKind] = useState<BudgetTargetKind>('unit')
  const [targetId, setTargetId] = useState('')
  const [picked, setPicked] = useState<UnitChoice | null>(null)
  const [rpm, setRpm] = useState('')
  const [tpm, setTpm] = useState('')
  const fieldId = useId()
  const kindId = `${fieldId}-kind`
  const targetFieldId = `${fieldId}-target`
  const rpmId = `${fieldId}-rpm`
  const tpmId = `${fieldId}-tpm`
  useEffect(() => {
    if (!open) return
    setTargetKind('unit')
    setTargetId(units[0]?.id ?? '')
    setPicked(null)
    setRpm('')
    setTpm('')
  }, [open, units])
  const unitOptions = units.map(unit => ({ id: unit.id, label: `${unit.name} · ${displayPath(unit.path)}` }))
  const activeKeys = keys.filter(key => key.disabled === false)
  const chooseKind = (next: BudgetTargetKind): void => {
    setTargetKind(next)
    setTargetId(next === 'unit' ? units[0]?.id ?? '' : next === 'budget_tag' ? tags[0]?.id ?? '' : activeKeys[0]?.id ?? '')
    setPicked(null)
  }
  const rpmValue = rpm.trim() === '' ? undefined : Number(rpm)
  const tpmValue = tpm.trim() === '' ? undefined : Number(tpm)
  const valid = targetId.length > 0
    && ((rpmValue !== undefined && Number.isSafeInteger(rpmValue) && rpmValue > 0)
      || (tpmValue !== undefined && Number.isSafeInteger(tpmValue) && tpmValue > 0))
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.budgets.newRateLimit')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || !valid}
            onClick={() => onCreate({
              targetKind,
              targetId,
              ...(rpmValue !== undefined ? { rpm: rpmValue } : {}),
              ...(tpmValue !== undefined ? { tpm: tpmValue } : {}),
            })}
          ><Plus size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.creating') : t('console.screen.budgets.createRateLimit')}</button>
        </>
      )}
    >
      <Callout variant="warn" spaced title={t('console.screen.budgets.tumblingUtcMinutes')}>
        {t('console.screen.budgets.rpmAndTpmAreSeparateCountersARequestThatFailsEitherChargesNeitherTheSpendReservationNorTheOtherRateCounter')}
      </Callout>
      <div className="formgrid">
        <div className="field">
          <label htmlFor={kindId}>{t('console.screen.budgets.bindsTo')}</label>
          <select className="input" id={kindId} value={targetKind} onChange={event => chooseKind(event.target.value as BudgetTargetKind)}>
            <option value="unit">{t('console.screen.budgets.orgUnitNode')}</option>
            <option value="budget_tag">{t('console.screen.budgets.budgetTag')}</option>
            <option value="key">{t('console.screen.egress.apiKey')}</option>
          </select>
        </div>
        <div className="field full">
          <label htmlFor={targetFieldId}>{t('console.screen.audit.target')}</label>
          {targetKind === 'unit' ? (
            <>
              {/* Same row as the New limit dialog: the tree chooser sits
                  beside the unit dropdown, its caption below the row. */}
              <div className="filterbar">
                {unitOptions.length > 0 ? (
                  <select className="input" id={targetFieldId} value={targetId} onChange={event => setTargetId(event.target.value)}>
                    {unitOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
                  </select>
                ) : (
                  <input
                    className="input"
                    id={targetFieldId}
                    value={targetId}
                    placeholder={t('console.screen.budgets.orgUnitId')}
                    onChange={event => setTargetId(event.target.value)}
                  />
                )}
                <UnitChoiceButton
                  canReadOrg={canReadOrg}
                  onPick={(choice) => { setTargetId(choice.id); setPicked(choice) }}
                />
              </div>
              {picked === null ? null : <span className="u-label">{picked.label}</span>}
            </>
          ) : (
            <SearchableTargetSelect
              key={`${targetFieldId}-${targetKind}`}
              id={targetFieldId}
              kind={targetKind === 'budget_tag' ? t('console.screen.budgets.budgetTag2') : t('console.screen.egress.apiKey')}
              showId={false}
              keepSelected={false}
              items={targetKind === 'budget_tag'
                ? tags.map(tag => ({ id: tag.id, name: tag.name }))
                : activeKeys.map(key => ({ id: key.id, name: key.name }))}
              value={targetId}
              onChange={setTargetId}
            />
          )}
        </div>
        <div className="field">
          <label htmlFor={rpmId}>{t('console.screen.budgets.rpmOptional')}</label>
          <input className="input" id={rpmId} type="number" min={1} value={rpm} onChange={event => setRpm(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={tpmId}>{t('console.screen.budgets.tpmOptional')}</label>
          <input className="input" id={tpmId} type="number" min={1} value={tpm} onChange={event => setTpm(event.target.value)} />
        </div>
      </div>
    </Dialog>
  )
}

function DeleteRateLimitDialog({ limit, targetName, busy, onClose, onDelete }: {
  readonly limit: RateLimit | null
  readonly targetName: string | undefined
  readonly busy: boolean
  readonly onClose: () => void
  readonly onDelete: () => void
}): ReactNode {
  const { t } = useUiLocale()
  return (
    <Dialog
      open={limit !== null}
      onClose={onClose}
      title={t('console.screen.budgets.deleteRateLimit')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--danger" type="button" disabled={busy} onClick={onDelete}>{busy ? t('console.screen.budgets.deleting') : t('console.common.delete')}</button>
        </>
      )}
    >
      <p>{t('console.screen.budgets.theRpmTpmCounterFor')} <span>{targetName ?? limit?.targetId}</span> {t('console.screen.budgets.stopsBindingItsMinuteKeysExpire')}</p>
    </Dialog>
  )
}

function EditLimitDialog({ limit, targetName, busy, onClose, onSave }: {
  readonly limit: BudgetLimit | null
  readonly targetName: string | undefined
  readonly busy: boolean
  readonly onClose: () => void
  readonly onSave: (warnMicros: number | null, hardMicros: number | null) => void
}): ReactNode {
  const { t } = useUiLocale()
  // A blank field means "no threshold", not zero: a 0 warn threshold warns on
  // every request, and the API distinguishes null (clear) from 0 (a real cap).
  const [warn, setWarn] = useState('')
  const [hard, setHard] = useState('')
  const fieldId = useId()
  const warnId = `${fieldId}-warn`
  const hardId = `${fieldId}-hard`
  useEffect(() => {
    if (limit !== null) {
      setWarn(limit.warnMicros === undefined ? '' : usdFromMicros(limit.warnMicros))
      setHard(limit.hardMicros === undefined ? '' : usdFromMicros(limit.hardMicros))
    }
  }, [limit])
  const warnValue = warn.trim()
  const hardValue = hard.trim()
  return (
    <Dialog
      open={limit !== null}
      onClose={onClose}
      title={t('console.screen.budgets.editLimitWindow', { window: limit?.window ?? '' })}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy || (warnValue.length === 0 && hardValue.length === 0)}
            onClick={() => onSave(
              warnValue.length === 0 ? null : microsFromUsd(warnValue),
              hardValue.length === 0 ? null : microsFromUsd(hardValue),
            )}
          ><Save size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.saving') : t('console.common.save')}</button>
        </>
      )}
    >
      <p className="u-label">{t('console.screen.budgets.target')} <span>{targetName ?? limit?.targetId}</span></p>
      <p className="u-label">{t('console.screen.budgets.anchor')} <span className="u-mono">{when(limit?.anchorAt)}</span></p>
      <p className="u-label">{t('console.screen.budgets.leaveAFieldBlankForNoThresholdAtLeastOneIsRequired')}</p>
      <div className="formgrid" style={{ marginTop: 'var(--afd-s3)' }}>
        <div className="field"><label htmlFor={warnId}>{t('console.screen.budgets.warnCurrency', { currency: currencySymbol() })}</label><input className="input" id={warnId} type="number" value={warn} onChange={event => setWarn(event.target.value)} /></div>
        <div className="field"><label htmlFor={hardId}>{t('console.screen.budgets.hardCurrency', { currency: currencySymbol() })}</label><input className="input" id={hardId} type="number" value={hard} onChange={event => setHard(event.target.value)} /></div>
      </div>
    </Dialog>
  )
}

function DeleteLimitDialog({ limit, targetName, busy, onClose, onDelete }: {
  readonly limit: BudgetLimit | null
  readonly targetName: string | undefined
  readonly busy: boolean
  readonly onClose: () => void
  readonly onDelete: () => void
}): ReactNode {
  const { t } = useUiLocale()
  return (
    <Dialog
      open={limit !== null}
      onClose={onClose}
      title={t('console.screen.budgets.deleteLimit')}
      footer={<><button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button><button className="btn btn--danger" type="button" disabled={busy} onClick={onDelete}>{busy ? t('console.screen.budgets.deleting') : t('console.common.delete')}</button></>}
    >
      <Callout variant="danger" title={t('console.screen.budgets.deletingALimitLiftsTheCap')}>
        {t('console.screen.budgets.requestsOn')} <span>{targetName ?? limit?.targetId}</span> {t('console.screen.budgets.stopBeingBoundedByThisWindowTheOtherMechanismStillApplies')}
      </Callout>
    </Dialog>
  )
}

/**
 * Delete the tag itself, not the limit bound to it.
 *
 * The store refuses while a live key carries the tag or a limit targets it and
 * answers with a named message; the mutation's error toast carries that message
 * verbatim. Limits bound to the tag are deliberately left untouched.
 */
function DeleteTagDialog({ tagId, name, busy, onClose, onDelete }: {
  readonly tagId: string | null
  readonly name: string | undefined
  readonly busy: boolean
  readonly onClose: () => void
  readonly onDelete: () => void
}): ReactNode {
  const { t } = useUiLocale()
  return (
    <Dialog
      open={tagId !== null}
      onClose={onClose}
      title={t('console.screen.budgets.deleteBudgetTag')}
      footer={<>
        <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
        <button className="btn btn--danger" type="button" disabled={busy} onClick={onDelete}>{busy ? t('console.screen.budgets.deleting') : t('console.screen.budgets.deleteTag')}</button>
      </>}
    >
      <Callout variant="danger" title={t('console.screen.budgets.thisRemovesTheTagDefinition')}>
        {t('console.screen.budgets.theTag')} <span className="u-mono">{name ?? tagId}</span> {t('console.screen.budgets.isRemovedFromTheBudgetRegistryLimitsBoundToItAreNotDeletedALiveKeyOrLimitStillReferencingTheTagIsRefusedWithANamedError')}
      </Callout>
    </Dialog>
  )
}

function NewTagDialog({ open, tags, keys, busy, onClose, onCreate }: {
  readonly open: boolean
  readonly tags: readonly BudgetTag[]
  readonly keys: readonly KeyRecord[]
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCreate: (input: CreateTagVars) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [name, setName] = useState('')
  const [soft, setSoft] = useState('')
  const [hard, setHard] = useState('')
  const [selectedKey, setSelectedKey] = useState('')
  const [keyIds, setKeyIds] = useState<string[]>([])
  // Every dialog on this screen is mounted at once; scope field ids per
  // instance so a <label for> can never resolve to a hidden dialog's input.
  const fieldId = useId()
  const nameId = `${fieldId}-name`
  const duplicateId = `${fieldId}-duplicate`
  const softId = `${fieldId}-soft`
  const hardId = `${fieldId}-hard`
  const keyFieldId = `${fieldId}-key`
  useEffect(() => {
    if (!open) return
    setName(''); setSoft(''); setHard(''); setSelectedKey(''); setKeyIds([])
  }, [open])
  const softValue = soft.trim()
  const hardValue = hard.trim()
  const warnMicros = softValue.length === 0 ? undefined : microsFromUsd(softValue)
  const hardMicros = hardValue.length === 0 ? undefined : microsFromUsd(hardValue)
  const badRange = warnMicros !== undefined && hardMicros !== undefined && warnMicros >= hardMicros
  const nameValue = name.trim()
  // Names are global: refuse a local duplicate before it reaches the control
  // plane (the server-side check is authoritative, this is the fast feedback).
  const duplicateName = nameValue.length > 0
    && tags.some(tag => tag.name.trim().toLowerCase() === nameValue.toLowerCase())
  // Only an active, untagged key can be bound here — the singular alias counts
  // too. Default to the first one lazily: the keys query may still be in flight
  // when this dialog opens, so a snapshot taken in the open effect would be
  // empty and leave Add permanently disabled.
  const untaggedKeys = keys.filter(key => key.disabled === false && budgetTagList(key).length === 0)
  const currentKey = selectedKey.length > 0 && untaggedKeys.some(key => key.id === selectedKey)
    ? selectedKey
    : untaggedKeys[0]?.id ?? ''
  const addDisabled = busy || currentKey.length === 0 || keyIds.includes(currentKey)
  const keyLabel = (key: KeyRecord): string => key.name.length === 0 ? key.id : key.name
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.budgets.newBudgetTag')}
      footer={<><button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button><button className="btn btn--primary" type="button" disabled={busy || nameValue.length === 0 || duplicateName || badRange} onClick={() => onCreate({
        name: nameValue,
        ...(warnMicros !== undefined ? { warnMicros } : {}),
        ...(hardMicros !== undefined ? { hardMicros } : {}),
        keyIds,
      })}><Plus size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.creating') : t('console.screen.budgets.createTag')}</button></>}
    >
      <div className="field">
        <label htmlFor={nameId}>{t('console.common.name')}</label>
        <input
          className="input"
          id={nameId}
          value={name}
          maxLength={16}
          aria-invalid={duplicateName}
          aria-describedby={duplicateName ? duplicateId : undefined}
          onChange={event => setName(event.target.value)}
          placeholder={t('console.screen.budgets.productionTraffic')}
        />
        {duplicateName ? <span className="u-label" id={duplicateId} role="alert">{t('console.screen.budgets.aBudgetTagWithThisNameAlreadyExists')}</span> : null}
      </div>
      <p className="u-label">{t('console.screen.budgets.optionalThresholdsBindAMonthlyLimitToTheNewTagLeaveBlankForNoThreshold')}</p>
      <div className="field">
        <label htmlFor={softId}>{t('console.screen.budgets.softLimit')}</label>
        <input className="input" id={softId} type="number" value={soft} onChange={event => setSoft(event.target.value)} placeholder={`${currencySymbol()}0.00`} />
      </div>
      <div className="field">
        <label htmlFor={hardId}>{t('console.screen.budgets.hardLimit')}</label>
        <input className="input" id={hardId} type="number" value={hard} onChange={event => setHard(event.target.value)} placeholder={`${currencySymbol()}0.00`} />
      </div>
      <div className="field">
        <label htmlFor={keyFieldId}>{t('console.screen.budgets.boundApiKeys')}</label>
        <SearchableTargetSelect
          id={keyFieldId}
          kind={t('console.screen.egress.apiKey')}
          showId={false}
          keepSelected={false}
          items={untaggedKeys.map(key => ({ id: key.id, name: key.name }))}
          value={currentKey}
          onChange={setSelectedKey}
          action={(
            <button
              className="btn"
              type="button"
              disabled={addDisabled}
              onClick={() => setKeyIds([...keyIds, currentKey])}
            >{t('console.screen.budgets.add')}</button>
          )}
        />
        {untaggedKeys.length === 0
          ? <span className="u-label" role="status">{t('console.screen.budgets.noActiveUntaggedApiKeysAvailable')}</span>
          : null}
        {keyIds.length === 0 ? null : (
          <div className="state__row">
            {keyIds.map(keyId => {
              const key = untaggedKeys.find(candidate => candidate.id === keyId)
              return (
                <FilterChip
                  key={keyId}
                  label={key === undefined ? keyId : keyLabel(key)}
                  onRemove={() => setKeyIds(keyIds.filter(id => id !== keyId))}
                />
              )
            })}
          </div>
        )}
      </div>
    </Dialog>
  )
}

function NewExceptionDialog({ open, units, tags, canReadOrg, busy, onClose, onCreate }: {
  readonly open: boolean
  readonly units: readonly OrgUnit[]
  readonly tags: readonly BudgetTag[]
  readonly canReadOrg: boolean
  readonly busy: boolean
  readonly onClose: () => void
  readonly onCreate: (input: {
    targetKind: BudgetTargetKind
    targetId: string
    window: BudgetWindow
    extraMicros: number
    expiresAt: string
  }) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [targetKind, setTargetKind] = useState<BudgetTargetKind>('budget_tag')
  const [targetId, setTargetId] = useState('')
  const [picked, setPicked] = useState<UnitChoice | null>(null)
  const [window, setWindow] = useState<BudgetWindow>('monthly')
  const [extra, setExtra] = useState('10.00')
  const [expiresAt, setExpiresAt] = useState(new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10))
  useEffect(() => { if (open) { setTargetKind('budget_tag'); setTargetId(tags[0]?.id ?? ''); setPicked(null); setWindow('monthly'); setExtra('10.00') } }, [open, tags])
  const chooseKind = (next: BudgetTargetKind): void => {
    setTargetKind(next)
    setTargetId(next === 'unit' ? units[0]?.id ?? '' : tags[0]?.id ?? '')
    setPicked(null)
  }
  const options = targetKind === 'unit'
    ? units.map(unit => ({ id: unit.id, label: `${unit.name} · ${displayPath(unit.path)}` }))
    : tags.map(tag => ({ id: tag.id, label: tag.name }))
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.budgets.newBudgetException')}
      footer={<><button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button><button className="btn btn--primary" type="button" disabled={busy || targetId.length === 0} onClick={() => onCreate({ targetKind, targetId, window, extraMicros: microsFromUsd(extra), expiresAt: `${expiresAt}T23:59:59Z` })}><Plus size={12} aria-hidden="true" />{busy ? t('console.screen.budgets.creating') : t('console.screen.budgets.createException')}</button></>}
    >
      <div className="formgrid">
        <div className="field">
          <label htmlFor="excKind">{t('console.screen.budgets.bindsTo')}</label>
          <select className="input" id="excKind" value={targetKind} onChange={event => chooseKind(event.target.value as BudgetTargetKind)}>
            <option value="budget_tag">{t('console.screen.budgets.budgetTag')}</option>
            <option value="unit">{t('console.screen.budgets.orgUnitNode')}</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="excWindow">{t('console.common.window')}</label>
          <select className="input" id="excWindow" value={window} onChange={event => setWindow(event.target.value as BudgetWindow)}>
            {WINDOWS.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </div>
        <div className="field full">
          <label htmlFor="excTarget">{t('console.screen.audit.target')}</label>
          <select className="input" id="excTarget" value={targetId} onChange={event => setTargetId(event.target.value)}>
            {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            {picked !== null && targetKind === 'unit' && !options.some(option => option.id === picked.id)
              ? <option value={picked.id}>{picked.label}</option>
              : null}
          </select>
          {targetKind === 'unit' ? (
            <>
              <SectionSpacer />
              <UnitChoiceButton
                canReadOrg={canReadOrg}
                onPick={(choice) => { setTargetKind('unit'); setTargetId(choice.id); setPicked(choice) }}
              />
            </>
          ) : null}
        </div>
        <div className="field"><label htmlFor="excExtra">{t('console.screen.budgets.extraCurrency', { currency: currencySymbol() })}</label><input className="input" id="excExtra" type="number" value={extra} onChange={event => setExtra(event.target.value)} /></div>
        <div className="field"><label htmlFor="excExpires">{t('console.common.expires')}</label><input className="input" id="excExpires" type="date" value={expiresAt} onChange={event => setExpiresAt(event.target.value)} /></div>
      </div>
    </Dialog>
  )
}

function DeleteExceptionDialog({ exception, targetName, busy, onClose, onDelete }: {
  readonly exception: BudgetException | null
  readonly targetName: string | undefined
  readonly busy: boolean
  readonly onClose: () => void
  readonly onDelete: () => void
}): ReactNode {
  const { t } = useUiLocale()
  return (
    <Dialog
      open={exception !== null}
      onClose={onClose}
      title={t('console.screen.budgets.removeException')}
      footer={<><button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button><button className="btn btn--danger" type="button" disabled={busy} onClick={onDelete}>{busy ? t('console.screen.budgets.removing') : t('console.screen.budgets.remove')}</button></>}
    >
      <Callout variant="warn" title={t('console.screen.budgets.theHeadroomEndsNow')}>
        {t('console.screen.budgets.removingTheExceptionOn')} <span>{targetName ?? exception?.targetId}</span> {t('console.screen.budgets.returnsTheTargetToItsHardLimitImmediately')}
      </Callout>
    </Dialog>
  )
}
