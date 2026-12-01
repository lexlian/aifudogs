/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Play, Plus } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { can } from '../lib/manifest.ts'
import { translate } from '../lib/translate.ts'
import { num, when } from '../lib/format.ts'
import {
  ApiError,
  activateGatewayBundleVersion,
  approveGatewayBundleVersion,
  createGatewayBundleDraft,
  getBundlePublishMode,
  getGatewayBundle,
  getGatewayBundleVersion,
  listGatewayBundleApprovals,
  listGatewayBundleVersions,
  publishGatewayBundle,
  rollbackGatewayBundleVersion,
  setBundlePublishMode,
  validateGatewayBundleVersion,
} from '../lib/api.ts'
import type { BundleSectionKey, GatewayBundleApproval, GatewayBundleVersionRow } from '../lib/api.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { CodeBlock } from '../components/ui/CodeBlock.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { isNotConfigured, queryState } from '../components/ui/QueryState.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'

/**
 * The five sections of `GatewayConfigBundle`, in the wire contract's order.
 * The names keep their `Bundle` suffix (design decision 9): they are sections
 * of one signed envelope, not five independent artifacts.
 */
const SECTIONS: ReadonlyArray<readonly [BundleSectionKey, string]> = [
  ['deploymentConfig', 'DeploymentConfigBundle'],
  ['accessPolicy', 'AccessPolicyBundle'],
  ['budget', 'BudgetBundle'],
  ['modelRegistry', 'ModelRegistryBundle'],
  ['priceCatalog', 'PriceCatalogBundle'],
]

type Action = 'draft' | 'validate' | 'approve' | 'activate' | 'rollback' | 'publish'

/** Every scalar column of the three bundle tables is a sort control. */
type SectionSortColumn = 'section' | 'status' | 'applyClass' | 'digest' | 'reason'
type HistorySortColumn = 'version' | 'state' | 'reason' | 'author' | 'confirmedBy' | 'derivedFrom' | 'activatedAt'
type ApprovalSortColumn = 'principal' | 'role' | 'reason' | 'at'

interface Notice {
  readonly action: Action
  readonly title: string
  readonly body: string
  readonly tone: 'ok' | 'warn' | 'danger'
}

const ACTION_LABEL: Readonly<Record<Action, string>> = {
  draft: 'console.common.createTheDraft',
  validate: 'console.common.validateTheDraft',
  approve: 'console.common.recordTheApproval',
  activate: 'console.common.activateTheBundle',
  rollback: 'console.common.rollTheBundleBack',
  publish: 'console.common.publishTheBundle',
}

/**
 * The named refusal for one mutation. A typed bundle code never falls through
 * to a generic "something went wrong": CAS conflicts, validation gaps,
 * approval gaps, unresolved artifacts and frozen price writes each get their
 * own title and recovery instruction.
 */
function refusalNotice(action: Action, error: Error): Notice {
  const api = error instanceof ApiError ? error : undefined
  const code = api?.detailCode ?? api?.code ?? 'internal_error'
  let title = translate('console.screen.gatewaybundleconfig.theControlPlaneRefusedTheAction', { action: translate(ACTION_LABEL[action]) })
  let tone: Notice['tone'] = 'danger'
  let recovery = 'console.screen.gatewaybundleconfig.recovery.theBundleHasNotMovedCorrectTheDraftOrTheRequestAndTryAgain'
  if (api?.status === 501 || code === 'not_configured') {
    title = translate('console.screen.gatewaybundleconfig.gatewayBundlePublishingIsNotConfigured')
    tone = 'warn'
    recovery = 'console.screen.gatewaybundleconfig.recovery.theControlPlaneHasNoBundleStoreOrSignerNothingWasWrittenConf'
  } else if (api?.unauthenticated === true || api?.forbidden === true) {
    title = translate('console.screen.gatewaybundleconfig.thisActionIsNotAvailableToYourSession')
    recovery = 'console.screen.gatewaybundleconfig.recovery.mutationsNeedPolicyWriteTheReadPanelsStillShowTheLastStateTh'
  } else if (code === 'version_conflict') {
    title = translate('console.screen.gatewaybundleconfig.theActiveBundleChangedWhileYouWereEditing')
    tone = 'warn'
    recovery = 'console.screen.gatewaybundleconfig.recovery.reloadTheHistoryCompareTheActiveVersionAgainThenRetryWithThe'
  } else if (code === 'not_validated') {
    title = translate('console.screen.gatewaybundleconfig.thisVersionHasNotBeenValidated')
    recovery = 'console.screen.gatewaybundleconfig.recovery.validateTheDraftAndReadItsDiagnosticsBeforeApprovingOrActiva'
  } else if (code === 'approval_required') {
    title = translate('console.screen.gatewaybundleconfig.aDistinctApproverIsRequired')
    recovery = 'console.screen.gatewaybundleconfig.recovery.theAuthorCannotApproveTheirOwnVersionAndATwoApproverDeployme'
  } else if (code === 'artifact_unresolved') {
    title = translate('console.screen.gatewaybundleconfig.anArtifactReferenceCouldNotBeResolved')
    recovery = 'console.screen.gatewaybundleconfig.recovery.theActivationWasRefusedRatherThanInstallingABundleWithAMissi'
  } else if (code === 'price_write_frozen') {
    title = translate('console.screen.gatewaybundleconfig.priceWritesAreFrozenForThisOrganization')
    recovery = 'console.screen.gatewaybundleconfig.recovery.clearTheReconciliationHoldBeforeActivatingABundleThatMovesTh'
  }
  return { action, title, body: translate('console.screen.gatewaybundleconfig.messageCodeRecovery', { message: error.message, code, recovery: translate(recovery) }), tone }
}

function successNotice(action: Action, body: string): Notice {
  return {
    action,
    title: action === 'draft'
      ? translate('console.screen.gatewaybundleconfig.draftCreated')
      : action === 'validate'
        ? translate('console.screen.gatewaybundleconfig.validationFinished')
        : action === 'approve'
          ? translate('console.screen.gatewaybundleconfig.approvalRecorded')
          : action === 'activate'
            ? translate('console.screen.gatewaybundleconfig.bundleActivated')
            : action === 'publish'
              ? translate('console.screen.gatewaybundleconfig.bundlePublished')
              : translate('console.screen.gatewaybundleconfig.bundleRolledBack'),
    body,
    tone: 'ok',
  }
}

/**
 * One read panel's four states, plus the named 501 and 401/403 variants the
 * generic helper cannot spell. A missing subsystem is never a blank table and
 * a refused read is never shown as an empty bundle.
 */
function bundleState<T>(query: UseQueryResult<T, Error>, subject: string, capability = 'policy:read'): ReactNode | null {
  if (query.isError) {
    const error = query.error
    if (error instanceof ApiError) {
      if (error.status === 501 || error.code === 'not_configured' || isNotConfigured(error)) {
        return <StateBlock variant="not_configured" title={translate('console.component.querystate.subjectIsNotConfigured', { subject: translate(subject) })} body={error.message} />
      }
      if (error.unauthenticated || error.forbidden) {
        return (
          <StateBlock
            variant="forbidden"
            title={translate('console.component.querystate.subjectIsNotAvailableToYourSession', { subject: translate(subject) })}
            body={translate('console.screen.gatewaybundleconfig.theControlPlaneRefusedThisReadNoCachedBundleIsPresentedAsCurrent')}
            capability={capability}
          />
        )
      }
    }
  }
  return queryState(query, { subject, capability })
}

function sectionChip(status: string | undefined): ReactNode {
  if (status === 'present') return <Chip kind="ok">present</Chip>
  if (status === 'absent') return <Chip kind="warn">absent</Chip>
  if (status === 'unchanged') return <Chip kind="info">unchanged</Chip>
  return <Chip kind="mute">not reported</Chip>
}

function stateChip(state: string): ReactNode {
  if (state === 'active') return <Chip kind="ok">active</Chip>
  if (state === 'validated') return <Chip kind="info">validated</Chip>
  if (state === 'draft') return <Chip kind="mute">draft</Chip>
  return <Chip kind="warn">{state}</Chip>
}

/**
 * A sha256 digest is about 71 characters and overruns a narrow cell. Keep the
 * `sha256:` prefix, a short head and the tail with `...` between; the full
 * value stays in the element's title, so shortening hides no information. An
 * absent digest uses the shared missing-value marker.
 */
function shortDigest(value: string | undefined): ReactNode {
  if (value === undefined) return <MissingValue />
  return value.length <= 18 ? value : `${value.slice(0, 13)}...${value.slice(-4)}`
}

/** The Gateway bundle config screen: one signed envelope and its history. */
export function GatewayBundleConfig(): ReactNode {
  const session = useSession()
  const queryClient = useQueryClient()
  const canWrite = can(session.capabilities, 'policy:write')
  const { t } = useUiLocale()

  const bundle = useQuery({ queryKey: ['gateway-bundle', 'current'], queryFn: ({ signal }) => getGatewayBundle(signal) })
  const versions = useQuery({ queryKey: ['gateway-bundle', 'versions'], queryFn: ({ signal }) => listGatewayBundleVersions(signal) })
  const mode = useQuery({ queryKey: ['gateway-bundle', 'mode'], queryFn: ({ signal }) => getBundlePublishMode(signal) })
  // Until the mode is known, keep the reviewed flow; it is the safer default.
  const strict = mode.data?.strictVersionMode !== false

  const [documentText, setDocumentText] = useState('')
  const [cloneFrom, setCloneFrom] = useState('')
  const [draftVersion, setDraftVersion] = useState<number | null>(null)
  const [reason, setReason] = useState('')
  const [approverRole, setApproverRole] = useState('')
  const [validation, setValidation] = useState<{ readonly ok: boolean; readonly issues?: readonly { readonly code: string; readonly message: string; readonly section?: string }[] } | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [rollbackTarget, setRollbackTarget] = useState<GatewayBundleVersionRow | null>(null)
  const [rollbackReason, setRollbackReason] = useState('')
  const [activateTarget, setActivateTarget] = useState<GatewayBundleVersionRow | null>(null)
  const [activateReason, setActivateReason] = useState('')
  const [inspect, setInspect] = useState<number | null>(null)
  // No sort is selected on first paint: the wire order stays the default and
  // `aria-sort="none"` says so. A header click takes over from there.
  const [sectionSort, setSectionSort] = useState<SortState<SectionSortColumn> | null>(null)
  const [historySort, setHistorySort] = useState<SortState<HistorySortColumn> | null>(null)
  const [approvalSort, setApprovalSort] = useState<SortState<ApprovalSortColumn> | null>(null)

  // The CAS token is the active version the server last reported, never a
  // fabricated zero. With no active bundle the valid token is 0.
  const expectedActive = bundle.data?.version ?? 0

  const approvals = useQuery({
    queryKey: ['gateway-bundle', 'approvals', draftVersion],
    queryFn: ({ signal }) => listGatewayBundleApprovals(draftVersion ?? 0, signal),
    enabled: strict && draftVersion !== null,
  })
  const inspected = useQuery({
    queryKey: ['gateway-bundle', 'version', inspect],
    queryFn: ({ signal }) => getGatewayBundleVersion(inspect ?? 0, signal),
    enabled: inspect !== null,
  })

  useEffect(() => {
    if (rollbackTarget !== null) setRollbackReason('')
    if (activateTarget !== null) setActivateReason('')
  }, [rollbackTarget, activateTarget])

  const invalidate = (): void => { void queryClient.invalidateQueries({ queryKey: ['gateway-bundle'] }) }

  const createDraft = useMutation({
    mutationFn: createGatewayBundleDraft,
    onSuccess: row => {
      setDraftVersion(row.version)
      setReason('')
      setValidation(null)
      setNotice(successNotice('draft', t('console.screen.gatewaybundleconfig.versionVersionIsADraftValidateItBeforeAskingForAnApprovalOrAnActivation', { version: num(row.version) })))
      invalidate()
    },
    onError: error => setNotice(refusalNotice('draft', error)),
  })
  const validate = useMutation({
    mutationFn: (version: number) => validateGatewayBundleVersion(version),
    onSuccess: (report, version) => {
      // A composer draft keeps its inline diagnostics; a history-row run only
      // has the shared notice, so the issue codes are named there.
      if (version === draftVersion) setValidation(report)
      const issues = report.issues ?? []
      const body = report.ok
        ? t('console.screen.gatewaybundleconfig.theSharedValidatorAcceptedTheDraftItCanBeApprovedAndActivated')
        : issues.length === 0
          ? t('console.screen.gatewaybundleconfig.theValidatorReportedProblemsInspectTheVersionAndCorrectTheDraft')
          : t('console.screen.gatewaybundleconfig.theValidatorReportedIssues', { issues: issues.map(issue => `${issue.code}${issue.section === undefined ? '' : ` (${issue.section})`}`).join(', ') })
      setNotice(successNotice('validate', body))
      invalidate()
    },
    onError: error => setNotice(refusalNotice('validate', error)),
  })
  const approve = useMutation({
    mutationFn: (input: { version: number; role?: string }) => approveGatewayBundleVersion(input.version, {
      ...(input.role === undefined ? {} : { role: input.role }),
      ...(reason.trim().length === 0 ? {} : { reason: reason.trim() }),
    }),
    onSuccess: () => { setNotice(successNotice('approve', t('console.screen.gatewaybundleconfig.theApprovalIsRecordedOnThisVersion'))); invalidate() },
    onError: error => setNotice(refusalNotice('approve', error)),
  })
  const activate = useMutation({
    mutationFn: (input: { version: number; expectedActive: number; reason: string }) =>
      activateGatewayBundleVersion(input.version, { expectedActive: input.expectedActive, reason: input.reason }),
    onSuccess: row => {
      setActivateTarget(null)
      setNotice(successNotice('activate', t('console.screen.gatewaybundleconfig.versionVersionIsActiveTheSignedBundleWasPublishedToTheFleet', { version: num(row.activeVersion) })))
      setReason('')
      setValidation(null)
      invalidate()
    },
    onError: error => setNotice(refusalNotice('activate', error)),
  })
  const publishActive = useMutation({
    mutationFn: (document: Record<string, unknown>) => publishGatewayBundle({
      document,
      reason: 'strictVersionMode=off console publish',
    }),
    onSuccess: row => {
      setDocumentText('')
      setNotice(successNotice('publish', t('console.screen.gatewaybundleconfig.versionVersionIsActiveTheSignedBundleWasPublishedToTheFleet', { version: num(row.activeVersion) })))
      invalidate()
      void queryClient.invalidateQueries({ queryKey: ['gateway-bundle', 'mode'] })
    },
    onError: error => setNotice(refusalNotice('publish', error)),
  })
  const toggleMode = useMutation({
    mutationFn: (next: boolean) => setBundlePublishMode(next),
    onSuccess: view => {
      setNotice({
        action: 'publish',
        title: view.strictVersionMode ? t('console.screen.gatewaybundleconfig.strictVersionModeOn') : t('console.screen.gatewaybundleconfig.strictVersionModeOff'),
        body: view.strictVersionMode
          ? t('console.screen.gatewaybundleconfig.mutationsStageADraftValidateAndActivateItExplicitly')
          : t('console.screen.gatewaybundleconfig.mutationsPublishImmediatelyHistoryAndRollbackStayAvailable'),
        tone: 'ok',
      })
      invalidate()
    },
    onError: error => {
      const api = error instanceof ApiError ? error : undefined
      setNotice({
        action: 'publish',
        title: api?.forbidden === true ? t('console.screen.gatewaybundleconfig.thisDeploymentLocksStrictVersionModeOn') : t('console.screen.gatewaybundleconfig.strictVersionModeWasNotChanged'),
        body: error.message,
        tone: api?.forbidden === true ? 'warn' : 'danger',
      })
    },
  })
  const rollback = useMutation({
    mutationFn: (input: { version: number; expectedActive: number; reason: string }) =>
      rollbackGatewayBundleVersion(input.version, { expectedActive: input.expectedActive, reason: input.reason }),
    onSuccess: row => {
      setRollbackTarget(null)
      setNotice(successNotice('rollback', t('console.screen.gatewaybundleconfig.versionVersionWasRestoredAsTheActiveBundle', { version: num(row.activeVersion) })))
      invalidate()
    },
    onError: error => setNotice(refusalNotice('rollback', error)),
  })

  const historyRows = versions.data ?? []
  const approvalRows = approvals.data ?? []
  const sectionValue = (key: BundleSectionKey, label: string, column: SectionSortColumn): string => {
    const section = bundle.data?.sections[key]
    switch (column) {
      case 'section': return label
      case 'status': return section?.status ?? ''
      case 'applyClass': return section?.applyClass ?? ''
      case 'digest': return section?.digest ?? ''
      case 'reason': return section?.reason ?? ''
    }
  }
  const sortedSections = sectionSort === null ? SECTIONS : [...SECTIONS].sort((left, right) => {
    const cmp = sectionValue(left[0], left[1], sectionSort.column)
      .localeCompare(sectionValue(right[0], right[1], sectionSort.column), 'en')
    return (cmp === 0 ? left[0].localeCompare(right[0]) : cmp) * (sectionSort.dir === 'asc' ? 1 : -1)
  })
  const historyValue = (row: GatewayBundleVersionRow, column: HistorySortColumn): string | number => {
    switch (column) {
      case 'version': return row.version
      case 'state': return row.state
      case 'reason': return row.reason ?? ''
      case 'author': return row.authoredBy ?? ''
      case 'confirmedBy': return row.confirmedBy ?? ''
      case 'derivedFrom': return row.derivedFrom ?? 0
      case 'activatedAt': return row.activatedAt ?? ''
    }
  }
  const sortedHistory = useMemo(() => (historySort === null ? historyRows : [...historyRows].sort((left, right) => {
    const a = historyValue(left, historySort.column)
    const b = historyValue(right, historySort.column)
    const cmp = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'en', { numeric: true })
    return (cmp === 0 ? left.version - right.version : cmp) * (historySort.dir === 'asc' ? 1 : -1)
  })), [historyRows, historySort])
  // Keep the composite signature: a new approval or a changed reason resets
  // the page, while an in-place edit on the same tuple does not.
  const { rows: historyPageRows, pager: historyPager } = usePagedRows(historyRows.map(row => row.version).join(','), sortedHistory)
  const approvalValue = (row: GatewayBundleApproval, column: ApprovalSortColumn): string => {
    switch (column) {
      case 'principal': return row.principalId
      case 'role': return row.role ?? ''
      case 'reason': return row.reason ?? ''
      case 'at': return row.at
    }
  }
  const sortedApprovals = approvalSort === null ? approvalRows : [...approvalRows].sort((left, right) => {
    const cmp = approvalValue(left, approvalSort.column).localeCompare(approvalValue(right, approvalSort.column), 'en')
    const tied = cmp === 0 ? `${left.version}:${left.principalId}:${left.at}`.localeCompare(`${right.version}:${right.principalId}:${right.at}`) : cmp
    return tied * (approvalSort.dir === 'asc' ? 1 : -1)
  })
  const { rows: approvalPageRows, pager: approvalPager } = usePagedRows(
    approvalRows.map(row => `${row.version}:${row.principalId}:${row.at}`).join(','),
    sortedApprovals,
  )
  const submitDocument = (): void => {
    let parsed: Record<string, unknown>
    try {
      parsed = parseManagedDocument(documentText)
    } catch (error) {
      setNotice({
        action: 'draft',
        title: t('console.screen.gatewaybundleconfig.theManagedDocumentCouldNotBeRead'),
        body: error instanceof Error ? error.message : String(error),
        tone: 'danger',
      })
      return
    }
    if (strict) {
      createDraft.mutate({ document: parsed })
    } else {
      publishActive.mutate(parsed)
    }
  }

  const submitClone = (): void => {
    const version = Number(cloneFrom.trim())
    if (!Number.isSafeInteger(version) || version < 1) {
      setNotice({ action: 'draft', title: t('console.screen.gatewaybundleconfig.theCloneSourceIsNotAVersion'), body: t('console.screen.gatewaybundleconfig.enterAPositiveVersionNumberFromTheHistoryBelow'), tone: 'danger' })
      return
    }
    createDraft.mutate({ from: version })
  }

  const issues = validation?.issues ?? []
  const canApprove = canWrite && draftVersion !== null && validation?.ok === true && !approve.isPending
  const canActivate = canApprove && reason.trim().length > 0 && !activate.isPending

  return (
    <>
      <ScreenHeading id="gateway-bundle-config" scope={session.scope} />

      <div className="grid">
        <div className="c12">
          <Region
            title={t('console.screen.gatewaybundleconfig.currentBundles')}
            actions={(
              <label className="switch">
                <span>{t('console.screen.gatewaybundleconfig.strictVersioning')}</span>
                <input
                  type="checkbox"
                  role="switch"
                  checked={mode.data?.strictVersionMode === true}
                  disabled={!canWrite || mode.data === undefined || mode.data.locked || toggleMode.isPending}
                  title={mode.data?.locked === true
                    ? t('console.screen.gatewaybundleconfig.prodRequiresTheReviewedFlow')
                    : canWrite ? t('console.screen.gatewaybundleconfig.switchStrictVersionMode') : t('console.screen.gatewaybundleconfig.needsPolicyWrite')}
                  onChange={() => toggleMode.mutate(mode.data?.strictVersionMode !== true)}
                />
                <span className="switch__track" aria-hidden="true"><span className="switch__thumb" /></span>
              </label>
            )}
            footer={(
              <span>
                {t('console.screen.gatewaybundleconfig.oneSignatureOneVersionAndFiveSectionsEveryValueComesFromTheSignedEnvelope')}
                {mode.data === undefined ? '' : ` · source: ${mode.data.source}${mode.data.locked ? ` · ${t('console.screen.gatewaybundleconfig.locked')}` : ''}`}
              </span>
            )}
          >
            {mode.data?.lastAutoPublishRefusal === undefined ? null : (
              <Callout variant="warn" spaced title={t('console.screen.gatewaybundleconfig.theLastAutoPublishWasRefused')}>
                {mode.data.lastAutoPublishRefusal.code} — {mode.data.lastAutoPublishRefusal.reason}. {t('console.screen.gatewaybundleconfig.theEditorChangeIsSavedButNotActiveTheArtifactReadsDrafted')}
              </Callout>
            )}
            {bundleState(bundle, 'console.common.theCurrentBundle') ?? (
              <DefinitionList items={[
                [t('console.common.version'), num(bundle.data!.version)],
                [t('console.screen.overview.generation'), <span title={bundle.data!.generation}>{shortDigest(bundle.data!.generation)}</span>],
                [t('console.screen.budgets.compiledAt'), when(bundle.data!.compiledAt)],
                [t('console.screen.gatewaybundleconfig.signingKeyId'), bundle.data!.kid],
                [t('console.screen.gatewaybundleconfig.formatVersion'), num(bundle.data!.formatVersion)],
              ]} />
            )}
            {bundle.data === undefined ? null : (
              <table className="tbl" aria-label={t('console.screen.gatewaybundleconfig.currentBundles')}>
                <thead><tr>
                  <SortHeader label={t('console.screen.gatewaybundleconfig.section')} column="section" sort={sectionSort} onSort={column => setSectionSort(current => toggleSort(current, column))} />
                  <SortHeader label={t('console.common.status')} column="status" sort={sectionSort} onSort={column => setSectionSort(current => toggleSort(current, column))} />
                  <SortHeader label={t('console.screen.gatewaybundleconfig.applyClass')} column="applyClass" sort={sectionSort} onSort={column => setSectionSort(current => toggleSort(current, column))} />
                  <SortHeader label={t('console.screen.gatewaybundleconfig.digest')} column="digest" sort={sectionSort} onSort={column => setSectionSort(current => toggleSort(current, column))} />
                  <SortHeader label={t('console.common.reason')} column="reason" sort={sectionSort} onSort={column => setSectionSort(current => toggleSort(current, column))} />
                </tr></thead>
                <tbody>
                  {sortedSections.map(([key, label]) => {
                    const section = bundle.data!.sections[key]
                    return (
                      <tr key={key}>
                        <td>{label}</td>
                        <td>{sectionChip(section?.status)}</td>
                        <td>{section?.applyClass ?? <MissingValue />}</td>
                        <td className="u-mono" title={section?.digest}>{shortDigest(section?.digest)}</td>
                        <td>{section?.reason ?? <MissingValue />}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </Region>
        </div>

        <div className="c12">
          <Region
            title={t('console.screen.gatewaybundleconfig.versionHistory')}
            flush
          >
            {bundleState(versions, 'console.common.theBundleHistory') ?? (
              historyRows.length === 0
                ? <StateBlock variant="empty" title={t('console.screen.gatewaybundleconfig.noBundleVersionHasBeenAuthored')} body={t('console.screen.gatewaybundleconfig.aVersionIsCreatedFromAManagedDocumentOrByCloningAnEarlierVersionInTheComposerBelow')} />
                : (
                  <>
                    <table className="tbl" aria-label={t('console.screen.gatewaybundleconfig.versionHistory')}>
                      <thead><tr>
                        <SortHeader label={t('console.common.version')} column="version" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} numeric />
                        <SortHeader label={t('console.screen.contentsafety.state')} column="state" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} />
                        <SortHeader label={t('console.common.reason')} column="reason" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} />
                        <SortHeader label={t('console.screen.gatewaybundleconfig.author')} column="author" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} />
                        <SortHeader label={t('console.screen.gatewaybundleconfig.confirmedBy')} column="confirmedBy" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} />
                        <SortHeader label={t('console.screen.gatewaybundleconfig.derivedFrom')} column="derivedFrom" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} numeric />
                        <SortHeader label={t('console.screen.gatewaybundleconfig.activatedAt')} column="activatedAt" sort={historySort} onSort={column => setHistorySort(current => toggleSort(current, column))} />
                        <th scope="col"><span className="visually-hidden">{t('console.common.actions')}</span></th>
                      </tr></thead>
                      <tbody>
                        {historyPageRows.map(row => (
                          <tr key={row.version}>
                            <td>{num(row.version)}</td>
                            <td>{stateChip(row.state)}</td>
                            <td>{row.reason ?? <MissingValue />}</td>
                            <td>{row.authoredBy ?? <MissingValue />}</td>
                            <td>{row.confirmedBy ?? <MissingValue />}</td>
                            <td className="num">{row.derivedFrom === undefined ? <MissingValue /> : num(row.derivedFrom)}</td>
                            <td>{row.activatedAt === undefined || row.activatedAt.length === 0 ? <MissingValue /> : when(row.activatedAt)}</td>
                            <td className="actions">
                              <button className="btn" type="button" onClick={() => setInspect(row.version)}>{t('console.screen.gatewaybundleconfig.inspect')}</button>{' '}
                              {strict ? <button
                                className="btn"
                                type="button"
                                disabled={!canWrite || row.state !== 'draft' || validate.isPending}
                                title={!canWrite
                                  ? t('console.screen.gatewaybundleconfig.needsPolicyWrite')
                                  : row.state === 'active'
                                    ? t('console.screen.gatewaybundleconfig.thisVersionIsAlreadyActive')
                                    : row.state !== 'draft'
                                      ? t('console.screen.gatewaybundleconfig.alreadyValidated')
                                      : t('console.screen.gatewaybundleconfig.validateVersionVersion', { version: row.version })}
                                onClick={() => validate.mutate(row.version)}
                              >
                                {validate.isPending && validate.variables === row.version ? t('console.screen.gatewaybundleconfig.validating') : t('console.screen.gatewaybundleconfig.validate')}
                              </button> : null}{' '}
                              {strict ? <button
                                className="btn"
                                type="button"
                                disabled={!canWrite || row.state !== 'validated' || row.version <= expectedActive || activate.isPending}
                                title={!canWrite
                                  ? t('console.screen.gatewaybundleconfig.needsPolicyWrite')
                                  : row.state === 'active'
                                    ? t('console.screen.gatewaybundleconfig.thisVersionIsAlreadyActive')
                                    : row.version <= expectedActive
                                      ? t('console.screen.gatewaybundleconfig.olderThanTheActiveVersionRollBackToRepublishIt')
                                      : row.state !== 'validated'
                                        ? t('console.screen.gatewaybundleconfig.validateThisVersionFirst')
                                        : t('console.screen.gatewaybundleconfig.activateVersionVersion', { version: row.version })}
                                onClick={() => setActivateTarget(row)}
                              >
                                {t('console.screen.gatewaybundleconfig.activate')}
                              </button> : null}{' '}
                              <button
                                className="btn"
                                type="button"
                                disabled={!canWrite}
                                title={canWrite ? t('console.screen.gatewaybundleconfig.restoreVersionVersion', { version: row.version }) : t('console.screen.gatewaybundleconfig.needsPolicyWrite')}
                                onClick={() => setRollbackTarget(row)}
                              >
                                {t('console.screen.gatewaybundleconfig.rollBack')}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {historyPager}
                  </>
                )
            )}
          </Region>
        </div>

        <div className="c12">
          <Region
            title={strict ? t('console.screen.gatewaybundleconfig.draftComposer') : t('console.screen.gatewaybundleconfig.publishAManagedDocument')}
            footer={<span>{strict
               ? t('console.screen.gatewaybundleconfig.theControlPlaneCompilesAndSignsTheDraftThisScreenNeverHoldsSigningMaterial')
              : t('console.screen.gatewaybundleconfig.theControlPlaneCompilesValidatesSignsAndActivatesInOneRequestThisScreenNeverHoldsSigningMaterial')}</span>}
          >
            {notice !== null
              ? <Callout variant={notice.tone} role="status" spaced title={notice.title}>{notice.body}</Callout>
              : null}
            <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
              <label htmlFor="bundleManagedDocument">{t('console.screen.gatewaybundleconfig.managedDocumentJsonOrYaml')}</label>
              <textarea
                className="input input--mono"
                id="bundleManagedDocument"
                rows={8}
                value={documentText}
                onChange={event => setDocumentText(event.target.value)}
                placeholder={'guardrail:\n  mode: monitor'}
              />
              <span className="u-label">{t('console.screen.gatewaybundleconfig.theManagedDeploymentKeysOnlyACloneReadsTheDeploymentSectionOfAnEarlierSignedVersion')}</span>
            </div>
            <div className="filterbar" style={{ marginBottom: 'var(--afd-s3)' }}>
              <button
                className="btn btn--primary"
                type="button"
                disabled={!canWrite || documentText.trim().length === 0 || createDraft.isPending || publishActive.isPending}
                title={canWrite
                  ? strict ? t('console.screen.gatewaybundleconfig.compileThePastedDocumentAsANewDraft') : t('console.screen.gatewaybundleconfig.compileValidateAndPublishThisDocumentNow')
                  : t('console.screen.gatewaybundleconfig.needsPolicyWrite')}
                onClick={submitDocument}
              >
                <Plus size={12} aria-hidden="true" />{strict
                   ? createDraft.isPending ? t('console.screen.budgets.creating') : t('console.screen.gatewaybundleconfig.createDraft')
                  : publishActive.isPending ? t('console.screen.pricing.publishing') : t('console.screen.gatewaybundleconfig.publishNow')}
              </button>
              {strict ? (
                <>
                  <input
                    className="input input--mono input--short"
                    aria-label={t('console.screen.gatewaybundleconfig.cloneVersion')}
                    type="number"
                    min={1}
                    placeholder={t('console.screen.gatewaybundleconfig.version')}
                    value={cloneFrom}
                    onChange={event => setCloneFrom(event.target.value)}
                  />
                  <button
                    className="btn"
                    type="button"
                    disabled={!canWrite || cloneFrom.trim().length === 0 || createDraft.isPending}
                    title={canWrite ? t('console.screen.gatewaybundleconfig.cloneTheDeploymentSectionOfThatVersion') : t('console.screen.gatewaybundleconfig.needsPolicyWrite')}
                    onClick={submitClone}
                  >
                    {t('console.screen.gatewaybundleconfig.cloneVersion')}
                  </button>
                </>
              ) : null}
            </div>

            {strict ? (draftVersion === null
              ? <StateBlock variant="empty" title={t('console.screen.gatewaybundleconfig.noDraftInThisSession')} body={t('console.screen.gatewaybundleconfig.createOrCloneADraftToValidateItRecordAnApprovalAndActivateIt')} />
              : (
                <>
                  <DefinitionList items={[
                    [t('console.screen.gatewaybundleconfig.draftVersion'), num(draftVersion)],
                    [t('console.screen.gatewaybundleconfig.expectedActive'), num(expectedActive)],
                    [t('console.screen.gatewaybundleconfig.validation'), validation === null ? t('console.screen.audit.notRun') : validation.ok ? t('console.screen.gatewaybundleconfig.accepted') : t('console.screen.gatewaybundleconfig.refused')],
                  ]} />
                  <div className="filterbar" style={{ marginBottom: 'var(--afd-s3)' }}>
                    <button
                      className="btn"
                      type="button"
                      disabled={!canWrite || validate.isPending}
                      title={canWrite ? t('console.screen.gatewaybundleconfig.runTheSharedValidator') : t('console.screen.gatewaybundleconfig.needsPolicyWrite')}
                      onClick={() => validate.mutate(draftVersion)}
                    >
                      {validate.isPending ? t('console.screen.gatewaybundleconfig.validating') : t('console.screen.gatewaybundleconfig.validate')}
                    </button>
                    <input
                      className="input input--mono input--short"
                      aria-label={t('console.screen.gatewaybundleconfig.approverRoleOptional')}
                      placeholder={t('console.screen.gatewaybundleconfig.approverRole')}
                      value={approverRole}
                      onChange={event => setApproverRole(event.target.value)}
                    />
                    <button
                      className="btn"
                      type="button"
                      disabled={!canApprove}
                      title={!canWrite ? t('console.screen.gatewaybundleconfig.needsPolicyWrite') : validation?.ok !== true ? t('console.screen.gatewaybundleconfig.validateTheDraftFirst') : t('console.screen.gatewaybundleconfig.recordAnApproval')}
                      onClick={() => approve.mutate({ version: draftVersion, ...(approverRole.trim().length === 0 ? {} : { role: approverRole.trim() }) })}
                    >
                      {approve.isPending ? t('console.screen.gatewaybundleconfig.approving') : t('console.screen.gatewaybundleconfig.approve')}
                    </button>
                  </div>
                  {validation === null ? null : validation.ok
                    ? <Callout variant="ok" spaced title={t('console.screen.gatewaybundleconfig.theDraftValidates')}>{t('console.screen.gatewaybundleconfig.theValidatorFoundNoProblemsInThisEnvelope')}</Callout>
                    : (
                      <Callout variant="danger" spaced title={t('console.screen.gatewaybundleconfig.theValidatorRefusedTheDraft')}>
                        {issues.length === 0
                          ? t('console.screen.gatewaybundleconfig.theValidatorNamedNoIndividualIssueCorrectTheManagedDocumentAndValidateAgain')
                          : <ul>{issues.map((issue, index) => (
                            <li key={`${issue.code}-${index}`}>
                              <code className="inline">{issue.code}</code>{issue.section === undefined ? '' : ` · ${issue.section}`} — {issue.message}
                            </li>
                          ))}</ul>}
                      </Callout>
                    )}
                  <div className="field" style={{ marginBottom: 'var(--afd-s3)' }}>
                    <label htmlFor="bundleActivationReason">{t('console.screen.gatewaybundleconfig.activationReason')}</label>
                    <input
                      className="input"
                      id="bundleActivationReason"
                      value={reason}
                      onChange={event => setReason(event.target.value)}
                      placeholder={t('console.screen.gatewaybundleconfig.whyThisVersionShouldBecomeActive')}
                      autoComplete="off"
                    />
                    <span className="u-label">{t('console.screen.gatewaybundleconfig.aTypedReasonIsRequiredAndIsRecordedWithTheActivation')}</span>
                  </div>
                  <button
                    className="btn btn--primary"
                    type="button"
                    disabled={!canActivate}
                    title={!canWrite ? t('console.screen.gatewaybundleconfig.needsPolicyWrite') : reason.trim().length === 0 ? t('console.screen.gatewaybundleconfig.typeAReasonFirst') : t('console.screen.gatewaybundleconfig.activateThisVersion')}
                    onClick={() => activate.mutate({ version: draftVersion, expectedActive, reason: reason.trim() })}
                  >
                    <Play size={12} aria-hidden="true" />{activate.isPending ? t('console.screen.gatewaybundleconfig.activating') : t('console.screen.gatewaybundleconfig.activate')}
                  </button>

                  <h3 className="u-label" style={{ marginTop: 'var(--afd-s4)' }}>{t('console.screen.gatewaybundleconfig.approvals')}</h3>
                  {bundleState(approvals, 'console.common.theBundleApprovals') ?? (
                    approvalRows.length === 0
                      ? <StateBlock variant="empty" title={t('console.screen.gatewaybundleconfig.noApprovalIsRecorded')} body={t('console.screen.gatewaybundleconfig.aTwoApproverDeploymentNeedsAPrincipalOtherThanTheAuthorBeforeActivation')} />
                      : (
                        <>
                          <table className="tbl" aria-label={t('console.screen.gatewaybundleconfig.approvals')}>
                            <thead><tr>
                              <SortHeader label={t('console.common.principal')} column="principal" sort={approvalSort} onSort={column => setApprovalSort(current => toggleSort(current, column))} />
                              <SortHeader label={t('console.screen.usermanagement.role')} column="role" sort={approvalSort} onSort={column => setApprovalSort(current => toggleSort(current, column))} />
                              <SortHeader label={t('console.common.reason')} column="reason" sort={approvalSort} onSort={column => setApprovalSort(current => toggleSort(current, column))} />
                              <SortHeader label={t('console.screen.gatewaybundleconfig.at')} column="at" sort={approvalSort} onSort={column => setApprovalSort(current => toggleSort(current, column))} />
                            </tr></thead>
                            <tbody>
                              {approvalPageRows.map(approval => (
                                <tr key={`${approval.version}-${approval.principalId}-${approval.at}`}>
                                  <td>{approval.principalId}</td>
                                  <td>{approval.role ?? <MissingValue />}</td>
                                  <td>{approval.reason ?? <MissingValue />}</td>
                                  <td>{approval.at.length === 0 ? <MissingValue /> : when(approval.at)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          {approvalPager}
                        </>
                      )
                  )}
                </>
              )) : (
              <StateBlock
                variant="info"
                title={t('console.screen.gatewaybundleconfig.strictVersionModeIsOff')}
                body={t('console.screen.gatewaybundleconfig.editorChangesPublishImmediatelyHistoryStaysReadOnlyAndRollbackPublishesANewForwardVersionThereIsNoDraftValidateOrApproveStep')}
              />
            )}
          </Region>
        </div>
      </div>

      <Dialog
        open={activateTarget !== null}
        onClose={() => setActivateTarget(null)}
        title={t('console.screen.gatewaybundleconfig.activateBundle')}
        footer={(
          <>
            <button className="btn" type="button" onClick={() => setActivateTarget(null)}>{t('console.common.cancel')}</button>
            <button
              className="btn btn--primary"
              type="button"
              disabled={!canWrite || activateReason.trim().length === 0 || activate.isPending}
              onClick={() => {
                if (activateTarget !== null) {
                  activate.mutate({ version: activateTarget.version, expectedActive, reason: activateReason.trim() })
                }
              }}
            >
              {activate.isPending ? t('console.screen.gatewaybundleconfig.activating') : t('console.screen.gatewaybundleconfig.activate')}
            </button>
          </>
        )}
      >
        <Callout variant="info" spaced title={t('console.screen.gatewaybundleconfig.activatingPublishesTheSignedBundle')}>
          {t('console.screen.gatewaybundleconfig.versionVersionBecomesActiveAndEveryDataPlaneVerifiesTheSameSignatureTheCompareAndSwapTokenIsToken', { version: activateTarget === null ? '—' : num(activateTarget.version), token: num(expectedActive) })}
        </Callout>
        <div className="field">
          <label htmlFor="bundleRowActivationReason">{t('console.screen.gatewaybundleconfig.typeAReasonToActivate')}</label>
          <input
            className="input"
            id="bundleRowActivationReason"
            value={activateReason}
            onChange={event => setActivateReason(event.target.value)}
            placeholder={t('console.screen.gatewaybundleconfig.whyThisVersionShouldBecomeActive')}
            autoComplete="off"
          />
        </div>
      </Dialog>

      <Dialog
        open={rollbackTarget !== null}
        onClose={() => setRollbackTarget(null)}
        title={t('console.screen.gatewaybundleconfig.rollBackBundle')}
        footer={(
          <>
            <button className="btn" type="button" onClick={() => setRollbackTarget(null)}>{t('console.common.cancel')}</button>
            <button
              className="btn btn--danger"
              type="button"
              disabled={!canWrite || rollbackReason.trim().length === 0 || rollback.isPending}
              onClick={() => { if (rollbackTarget !== null) rollback.mutate({ version: rollbackTarget.version, expectedActive, reason: rollbackReason.trim() }) }}
            >
              {rollback.isPending ? t('console.screen.gatewaybundleconfig.rollingBack') : t('console.screen.gatewaybundleconfig.rollBack')}
            </button>
          </>
        )}
      >
        <Callout variant="danger" spaced title={t('console.screen.gatewaybundleconfig.rollingBackRepublishesTheSignedBundle')}>
          {t('console.screen.gatewaybundleconfig.versionVersionBecomesActiveAgainEveryDataPlaneVerifiesTheSameSignatureTheCompareAndSwapTokenIsToken', { version: rollbackTarget === null ? '—' : num(rollbackTarget.version), token: num(expectedActive) })}
        </Callout>
        <div className="field">
          <label htmlFor="bundleRollbackReason">{t('console.screen.gatewaybundleconfig.typeAReasonToRollBack')}</label>
          <input
            className="input"
            id="bundleRollbackReason"
            value={rollbackReason}
            onChange={event => setRollbackReason(event.target.value)}
            placeholder={t('console.screen.gatewaybundleconfig.whyThisVersionMustBeRestored')}
            autoComplete="off"
          />
        </div>
      </Dialog>

      <Dialog
        open={inspect !== null}
        onClose={() => setInspect(null)}
        title={inspect === null ? t('console.screen.gatewaybundleconfig.bundleVersion') : t('console.screen.gatewaybundleconfig.bundleVersionVersion', { version: num(inspect) })}
        footer={<button className="btn" type="button" onClick={() => setInspect(null)}>{t('console.common.close')}</button>}
      >
        {bundleState(inspected, 'console.common.theVersionDocument') ?? (
          <CodeBlock scroll maxHeight={420}>{JSON.stringify(inspected.data, null, 2)}</CodeBlock>
        )}
      </Dialog>
    </>
  )
}

/** One YAML line, after comments and blank lines are removed. */
interface YamlLine {
  readonly indent: number
  readonly body: string
  readonly line: number
}

const YAML_KEY = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.\-/]+):(?:\s+(.*))?$/

/** Split a YAML map entry. Only the scalar-key subset used by managed config is accepted. */
function yamlPair(body: string, line: number): { readonly key: string; readonly rest: string } {
  const match = YAML_KEY.exec(body)
  if (match === null) throw new Error(translate('console.screen.gatewaybundleconfig.lineLineExpectedKeyValueOrItem', { line }))
  const raw = match[1]!
  const key = raw.startsWith('"')
    ? JSON.parse(raw) as string
    : raw.startsWith("'")
      ? raw.slice(1, -1).replace(/''/g, "'")
      : raw
  return { key, rest: (match[2] ?? '').trim() }
}

/** A scalar in the same subset: quoted strings, booleans, null, numbers and plain strings. */
function yamlScalar(raw: string, line: number): string | number | boolean | null {
  if (raw.startsWith('[') || raw.startsWith('{') || raw === '|' || raw === '>' || raw.startsWith('&') || raw.startsWith('*') || raw.startsWith('!')) {
    throw new Error(translate('console.screen.gatewaybundleconfig.lineLineFlowCollectionsBlockScalarsAnchorsAndTagsAreNotSupportedPasteJsonInstead', { line }))
  }
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string
    } catch {
      throw new Error(translate('console.screen.gatewaybundleconfig.lineLineTheQuotedValueIsNotValidJson', { line }))
    }
  }
  if (raw.startsWith("'")) return raw.slice(1, -1).replace(/''/g, "'")
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null' || raw === '~') return null
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw)
  return raw
}

/**
 * Parse the small YAML subset a managed deployment document needs: indented
 * maps and sequences with scalar or map entries. Anything richer is refused
 * with a named diagnostic instead of being silently mis-read; the
 * operator can paste the equivalent JSON or clone a version.
 */
function parseYaml(text: string): Record<string, unknown> {
  const lines: YamlLine[] = []
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (raw.includes('\t')) throw new Error(translate('console.screen.gatewaybundleconfig.lineLineUseSpacesForYamlIndentation', { line: index + 1 }))
    const body = raw.trim()
    if (body.length === 0 || body.startsWith('#')) continue
    lines.push({ indent: raw.length - raw.trimStart().length, body, line: index + 1 })
  }
  if (lines.length === 0) throw new Error(translate('console.screen.gatewaybundleconfig.pasteAManagedDocumentOrCloneAVersionFirst'))
  let cursor = 0
  const isItem = (line: YamlLine): boolean => line.body === '-' || line.body.startsWith('- ')

  function node(indent: number): unknown {
    const first = lines[cursor]
    if (first === undefined || first.indent < indent) return null
    if (isItem(first)) {
      const items: unknown[] = []
      while (lines[cursor]?.indent === indent && isItem(lines[cursor]!)) {
        const current = lines[cursor++]!
        const rest = current.body.slice(1).trim()
        if (rest.length === 0) {
          const child = lines[cursor]
          items.push(child !== undefined && child.indent > indent ? node(child.indent) : null)
        } else if (YAML_KEY.test(rest)) {
          const child = lines[cursor]
          const mapIndent = child !== undefined && child.indent > indent ? child.indent : indent + 2
          lines.splice(cursor, 0, { indent: mapIndent, body: rest, line: current.line })
          items.push(node(mapIndent))
        } else {
          items.push(yamlScalar(rest, current.line))
        }
      }
      return items
    }
    const map: Record<string, unknown> = {}
    while (lines[cursor]?.indent === indent && !isItem(lines[cursor]!)) {
      const current = lines[cursor++]!
      const { key, rest } = yamlPair(current.body, current.line)
      if (rest.length > 0) {
        map[key] = yamlScalar(rest, current.line)
      } else {
        const child = lines[cursor]
        map[key] = child !== undefined && child.indent > indent ? node(child.indent) : null
      }
    }
    return map
  }

  const value = node(lines[0]!.indent)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(translate('console.screen.gatewaybundleconfig.aManagedDocumentMustBeAYamlMapAtTheTopLevel'))
  }
  if (cursor !== lines.length) throw new Error(translate('console.screen.gatewaybundleconfig.lineLineInconsistentIndentation', { line: lines[cursor]!.line }))
  return value as Record<string, unknown>
}

/** JSON is the exact wire shape; YAML is the small, honest subset above. */
function parseManagedDocument(text: string): Record<string, unknown> {
  const trimmed = text.trim()
  if (trimmed.length === 0) throw new Error(translate('console.screen.gatewaybundleconfig.pasteAManagedDocumentOrCloneAVersionFirst'))
  if (!trimmed.startsWith('{')) return parseYaml(trimmed)
  const value: unknown = JSON.parse(trimmed)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(translate('console.screen.gatewaybundleconfig.aManagedDocumentMustBeAJsonObject'))
  }
  return value as Record<string, unknown>
}
