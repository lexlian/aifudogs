/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Power, PowerOff, Save } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { getBundlePublishMode, getCatalog, getGatewayBundle, getGuardrailPolicy, saveGuardrailPolicy, stagedWriteMessage } from '../lib/api.ts'
import type { GuardrailMode, GuardrailPolicy, GuardrailRuleSummary } from '../lib/api.ts'
import { GUARDRAIL_MODES, draftMode, modeProblem } from '../lib/guardrail-draft.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { ReadOnlyBadge } from '../components/ui/ReadOnlyBadge.tsx'
import { Readout, Readouts } from '../components/ui/Readout.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { searchFor } from '../router.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'

type DetectorColumn = 'rule' | 'source' | 'description'
type CategoryColumn = 'category' | 'mode'

function compareText(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true })
}

/**
 * The Content safety screen.
 *
 * The content-egress guardrail policy is editable here and applied live: a save
 * is signed into the policy bundle, and every data plane picks it up without a
 * restart. The SSRF network-egress allowlist is deliberately **not** editable
 * here — it is a deployment/network control and stays in `gateway.config.yaml`.
 *
 * The category set is not closed. It is whatever detector pack the data plane
 * compiled, plus any key the saved policy already names, so the editor renders
 * the union rather than two hardcoded families.
 */

/** One row of the category editor. `enabled` decides whether it is saved. */
interface CategoryRow {
  readonly key: string
  readonly category: string
  readonly mode: GuardrailMode
  readonly enabled: boolean
}

let rowSeq = 0

/** A fresh, enabled row. Category names are fixed: only their mode and enabled state can change. */
function categoryRow(category: string, mode: GuardrailMode): CategoryRow {
  rowSeq += 1
  return { key: `cat-${rowSeq}`, category, mode, enabled: true }
}

/** The categories the reported pack produces, first-seen order, deduplicated. */
function packCategories(rules: readonly GuardrailRuleSummary[]): readonly string[] {
  return [...new Set(rules.map(rule => rule.category))]
}

/**
 * Seed the editor from the union of the pack's categories and the saved keys.
 *
 * Pack categories come first because they are the families an operator can
 * actually tune; a saved key the pack no longer produces follows, marked in the
 * row so it is visible rather than silently dropped.
 */
function seedRows(initial: GuardrailPolicy, known: readonly string[]): readonly CategoryRow[] {
  const saved = initial.categories ?? {}
  const modeFor = (category: string): GuardrailMode => draftMode(saved[category] ?? initial.mode)
  const extra = Object.keys(saved).filter(category => !known.includes(category))
  return [...known, ...extra].map(category => categoryRow(category, modeFor(category)))
}

/** A labelled select. */
function ModeSelect(props: {
  readonly id: string
  readonly label: string
  readonly value: GuardrailMode
  readonly onChange: (value: GuardrailMode) => void
}): ReactNode {
  return (
    <div className="field">
      <label htmlFor={props.id}>{props.label}</label>
      <select
        className="input"
        id={props.id}
        value={props.value}
        onChange={event => props.onChange(event.target.value as GuardrailMode)}
      >
        {GUARDRAIL_MODES.map(mode => <option key={mode} value={mode}>{mode}</option>)}
      </select>
    </div>
  )
}

/** A mode select for a category row; labelled by the row's current name. */
function RowModeSelect(props: {
  readonly category: string
  readonly value: GuardrailMode
  readonly disabled?: boolean
  readonly onChange: (value: GuardrailMode) => void
}): ReactNode {
  const { t } = useUiLocale()
  return (
    <select
      className="input"
      aria-label={t('console.screen.contentsafety.modeForCategory', { category: props.category.trim() === '' ? t('console.screen.contentsafety.thisCategory') : props.category })}
      value={props.value}
      disabled={props.disabled}
      onChange={event => props.onChange(event.target.value as GuardrailMode)}
    >
      {GUARDRAIL_MODES.map(mode => <option key={mode} value={mode}>{mode}</option>)}
    </select>
  )
}

/** The read-only detector pack the data plane reported, one category per tab. */
function Detectors({ rules, loading }: {
  readonly rules: readonly GuardrailRuleSummary[] | undefined
  readonly loading: boolean
}): ReactNode {
  const { t } = useUiLocale()
  if (rules === undefined) {
    // A pending read spins; a catalog that answered without a pack is genuinely
    // empty. The two conditions used to share one misleading empty state.
    return <StateBlock variant={loading ? 'loading' : 'empty'} title={t('console.screen.contentsafety.noDataPlaneHasReportedItsDetectorPackYet')} />
  }
  if (rules.length === 0) {
    return <StateBlock variant="empty" title={t('console.screen.contentsafety.theReportedDetectorPackIsEmpty')} />
  }
  const groups = new Map<string, GuardrailRuleSummary[]>()
  for (const rule of rules) {
    const list = groups.get(rule.category) ?? []
    list.push(rule)
    groups.set(rule.category, list)
  }
  // Pack order is the tab order. A refetch that drops the selected category
  // falls back to the first one rather than showing an empty tab set.
  const categories = [...groups.keys()]
  const [selected, setSelected] = useState(categories[0] ?? '')
  const [sort, setSort] = useState<SortState<DetectorColumn> | null>(null)
  const active = categories.includes(selected) ? selected : categories[0]!
  const tabs = useRef<Record<string, HTMLButtonElement | null>>({})
  const panelId = 'detector-rules'
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    const index = categories.indexOf(active)
    let next: number | undefined
    if (event.key === 'ArrowRight') next = (index + 1) % categories.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + categories.length) % categories.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = categories.length - 1
    if (next === undefined) return
    event.preventDefault()
    const category = categories[next]!
    setSelected(category)
    tabs.current[category]?.focus()
  }
  const shown = groups.get(active) ?? []
  const ordered = sort === null ? shown : [...shown].sort((a, b) => {
    const direction = sort.dir === 'asc' ? 1 : -1
    const left = sort.column === 'rule' ? a.id : sort.column === 'source' ? a.source : a.description
    const right = sort.column === 'rule' ? b.id : sort.column === 'source' ? b.source : b.description
    return direction * compareText(left, right)
  })
  const { rows: visible, pager } = usePagedRows(`${active}|${sort?.column ?? ''}:${sort?.dir ?? ''}|${shown.map(rule => rule.id).join(',')}`, ordered)
  const onSort = (column: DetectorColumn): void => setSort(current => toggleSort(current, column))
  return (
    <>
      <div className="tabs" role="tablist" aria-label={t('console.screen.contentsafety.detectorCategories')}>
        {categories.map(category => (
          <button
            key={category}
            ref={element => { tabs.current[category] = element }}
            className="tab"
            role="tab"
            type="button"
            id={`detector-tab-${category}`}
            aria-controls={panelId}
            aria-selected={category === active}
            tabIndex={category === active ? 0 : -1}
            onClick={() => setSelected(category)}
            onKeyDown={onTabKeyDown}
          >
            {category} <span className="tab__note">({groups.get(category)!.length})</span>
          </button>
        ))}
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={`detector-tab-${active}`}>
        <table className="tbl" aria-label={t('console.screen.contentsafety.detectorPack')}>
          <thead>
            <tr>
              <SortHeader label={t('console.common.rule')} column="rule" sort={sort} onSort={onSort} />
              <SortHeader label={t('console.common.source')} column="source" sort={sort} onSort={onSort} />
              <SortHeader label={t('console.common.description')} column="description" sort={sort} onSort={onSort} />
            </tr>
          </thead>
          {/* The attribute names the visible family for selectors. */}
          <tbody data-detector-category={active}>
            {visible.map(rule => (
              <tr key={rule.id}>
                <td>
                  <Link
                    className="u-mono"
                    to="/$screen"
                    params={{ screen: 'egress' }}
                    search={searchFor({ rule: rule.id })}
                    aria-label={t('console.screen.contentsafety.seeGuardrailDecisionsForId', { id: rule.id })}
                  >
                    {rule.id}
                  </Link>
                </td>
                <td><Chip kind={rule.source === 'file' ? 'accent' : 'mute'}>{rule.source}</Chip></td>
                <td>{rule.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {visible.length > 0 ? pager : null}
      </div>
    </>
  )
}

/** The policy editor, keyed on the fetched policy so it re-initializes on refetch. */
function PolicyForm({ initial, rules }: {
  readonly initial: GuardrailPolicy
  readonly rules: readonly GuardrailRuleSummary[] | undefined
}): ReactNode {
  const { t } = useUiLocale()
  const pack = rules ?? []
  const knownCategories = packCategories(pack)
  const known = new Set(knownCategories)
  const [mode, setMode] = useState<GuardrailMode>(draftMode(initial.mode))
  const [categorySort, setCategorySort] = useState<SortState<CategoryColumn> | null>(null)
  const [rows, setRows] = useState<readonly CategoryRow[]>(() => seedRows(initial, knownCategories))
  const [reasoning, setReasoning] = useState<'monitor' | 'block' | 'off'>(initial.reasoning?.mode ?? 'monitor')
  const [windowSize, setWindowSize] = useState(initial.windowSize === undefined ? '' : String(initial.windowSize))
  const [parseError, setParseError] = useState<string | undefined>()
  const client = useQueryClient()

  // A guardrail PUT stages a draft when the GatewayConfigBundle channel is up.
  // Probe once per editor; a 501 is legacy mode, not a visible error.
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

  const save = useMutation({
    mutationFn: (policy: GuardrailPolicy) => saveGuardrailPolicy(policy),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ['guardrail-policy'] }) },
  })

  // The catalog query may resolve after the policy: merge a newly reported
  // category in rather than leaving the operator unable to tune it. The effect
  // keys on the pack's category list, not on `initial`, so removing a known
  // row is not undone by the next render.
  const packSignature = knownCategories.join('\u0000')
  const initialMode = initial.mode
  const initialCategories = initial.categories
  useEffect(() => {
    setRows((current) => {
      const present = new Set(current.map(row => row.category))
      const missing = knownCategories.filter(category => !present.has(category))
      if (missing.length === 0) return current
      return [...current, ...missing.map(category => categoryRow(category, draftMode(initialCategories?.[category] ?? initialMode)))]
    })
  }, [packSignature, initialCategories, initialMode])

  const setRowMode = (key: string, value: GuardrailMode): void => {
    setRows(current => current.map(row => (row.key === key ? { ...row, mode: value } : row)))
  }
  // Disabling a category omits it from the saved map, so the deployment (or
  // tenant) default applies instead. The row stays visible and can be enabled
  // again, restoring the mode it kept while disabled.
  const toggleRow = (key: string): void => {
    setRows(current => current.map(row => (row.key === key ? { ...row, enabled: !row.enabled } : row)))
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    setParseError(undefined)
    const categories: Record<string, GuardrailMode> = {}
    for (const row of rows) {
      if (!row.enabled) continue
      const name = row.category.trim()
      if (name === '') {
        setParseError(t('console.screen.contentsafety.everyCategoryRowNeedsAName'))
        return
      }
      if (Object.hasOwn(categories, name)) {
        setParseError(t('console.screen.contentsafety.nameIsListedMoreThanOnce', { name }))
        return
      }
      categories[name] = row.mode
    }
    // The console has no tenant-override editor yet. Preserve any overrides a
    // saved bundle already carries rather than dropping them on an unrelated
    // edit; the server-side resolver still applies them (D-C06-3).
    const policy: GuardrailPolicy = {
      mode,
      categories,
      reasoning: { mode: reasoning },
      ...(windowSize.trim() === '' ? {} : { windowSize: Number(windowSize) }),
      ...(initial.tenants === undefined ? {} : { tenants: initial.tenants }),
    }
    save.mutate(policy)
  }

  const failure = save.error instanceof Error ? save.error.message : (save.error === null ? undefined : String(save.error))
  // A policy stored before the rename (or by a newer release) renders as an
  // empty select otherwise. Name it, and let the save replace it.
  const savedProblems = [
    ...(initial.mode === undefined ? [] : [modeProblem(initial.mode, 'mode')]),
    ...Object.entries(initial.categories ?? {}).map(([category, value]) => modeProblem(value, `categories.${category}`)),
  ].filter((problem): problem is string => problem !== undefined)

  // Sorting is view-only: `rows` keeps its seed order so a save still writes
  // categories in the same order whether or not the operator sorted the table.
  const orderedRows = categorySort === null ? rows : [...rows].sort((a, b) => {
    const direction = categorySort.dir === 'asc' ? 1 : -1
    const left = categorySort.column === 'category' ? a.category : a.mode
    const right = categorySort.column === 'category' ? b.category : b.mode
    return direction * compareText(left, right)
  })
  const onCategorySort = (column: CategoryColumn): void => setCategorySort(current => toggleSort(current, column))

  return (
    <form onSubmit={submit}>
      {savedProblems.length > 0 && (
        <Callout variant="warn" spaced>
          {t('console.screen.contentsafety.theSavedPolicyCarriesProblemSaveToReplaceIt', { problem: savedProblems[0] ?? '' })}
        </Callout>
      )}
      <div className="grid" style={{ gap: 'var(--afd-s3)' }}>
        <div className="c6"><ModeSelect id="guardrailMode" label={t('console.screen.contentsafety.deploymentDefault')} value={mode} onChange={setMode} /></div>
        <div className="c6">
          <div className="field">
            <label htmlFor="guardrailReasoning">{t('console.screen.contentsafety.reasoningChannel')}</label>
            <select
              className="input"
              id="guardrailReasoning"
              value={reasoning}
              onChange={event => setReasoning(event.target.value as 'monitor' | 'block' | 'off')}
            >
              <option value="monitor">monitor</option>
              <option value="block">block</option>
              <option value="off">off</option>
            </select>
          </div>
        </div>
        <div className="c12">
          <div className="field">
            <span style={{ fontSize: 'var(--afd-fs-label)', color: 'var(--afd-ink-2)', fontWeight: 500 }}>{t('console.screen.contentsafety.categoryModes')}</span>
            <span className="u-label">
              {t('console.screen.contentsafety.theReportedDetectorPackPlusAnySavedCategoryARowMarkedNoDetectorProducesThisIsAPolicyKeyThePackCannotHonour')}
            </span>
          </div>
          <table className="tbl" style={{ marginTop: 'var(--afd-s2)' }} aria-label={t('console.screen.contentsafety.categoryModes')}>
            <thead>
              <tr>
                <SortHeader label={t('console.common.category')} column="category" sort={categorySort} onSort={onCategorySort} />
                <SortHeader label={t('console.common.mode')} column="mode" sort={categorySort} onSort={onCategorySort} />
                <th scope="col">{t('console.screen.contentsafety.state')}</th>
              </tr>
            </thead>
            <tbody>
              {orderedRows.map((row) => {
                const produced = known.has(row.category.trim())
                return (
                  <tr key={row.key} data-category={row.category.trim()} data-enabled={row.enabled} style={{ opacity: row.enabled ? undefined : 0.55 }}>
                    <td>
                      <span className="u-mono">{row.category}</span>
                      {produced ? null : <div style={{ marginTop: 4 }}><Chip kind="warn">{t('console.screen.contentsafety.noDetectorProducesThis')}</Chip></div>}
                    </td>
                    <td><RowModeSelect category={row.category} value={row.mode} disabled={!row.enabled} onChange={value => setRowMode(row.key, value)} /></td>
                    <td className="actions">
                      <button
                        className="iconbtn"
                        type="button"
                        aria-pressed={!row.enabled}
                        aria-label={t('console.screen.contentsafety.actionCategory', { action: row.enabled ? t('console.screen.contentsafety.disable') : t('console.screen.contentsafety.enable'), category: row.category })}
                        title={row.enabled ? t('console.screen.contentsafety.disable') : t('console.screen.contentsafety.enable')}
                        onClick={() => toggleRow(row.key)}
                      >
                        {row.enabled
                          ? <PowerOff size={13} aria-hidden="true" />
                          : <Power size={13} aria-hidden="true" />}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className="c6">
          <div className="field">
            <label htmlFor="guardrailWindow">{t('console.screen.contentsafety.streamingWindowCharacters')}</label>
            <input
              className="input input--mono"
              id="guardrailWindow"
              type="number"
              min={0}
              value={windowSize}
              onChange={event => setWindowSize(event.target.value)}
              placeholder="1024"
            />
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 'var(--afd-s2)', alignItems: 'center', marginTop: 'var(--afd-s3)' }}>
        <button className="btn btn--primary" type="submit" disabled={save.isPending}>
          <Save size={12} aria-hidden="true" />{save.isPending ? t('console.screen.budgets.saving') : t('console.screen.contentsafety.savePolicy')}
        </button>
        {save.isSuccess && failure === undefined
          && <Chip kind="ok">{stagedWriteMessage('Guardrail policy', t('console.screen.contentsafety.savedAppliedOnTheNextBundle'), bundleConfigured, strictVersionMode)}</Chip>}
      </div>
      {parseError !== undefined && <Callout variant="warn" spaced>{parseError}</Callout>}
      {failure !== undefined && <Callout variant="danger" spaced>{failure}</Callout>}
    </form>
  )
}

/** The Content safety screen. */
export function ContentSafety(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const policy = useQuery({ queryKey: ['guardrail-policy'], queryFn: ({ signal }) => getGuardrailPolicy(signal) })
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal), retry: false })
  const tally = catalog.data?.guardrails ?? null
  const rules = catalog.data?.guardrailRules

  return (
    <>
      <ScreenHeading id="content-safety" scope={session.scope} />
      <div className="grid">
        {/* The decision tally is a full-width instrument strip above the panes. */}
        <div className="c12">
          <Region
            title={t('console.screen.egress.decisions')}
            footer={<span>{t('console.screen.contentsafety.theSsrfAllowlistIsDeploymentConfigAndIsNotEditableHere')} <ReadOnlyBadge /></span>}
          >
            {tally === null
              ? (
                <Callout variant="info">
                  {t('console.screen.contentsafety.theCatalogHasNotReportedADecisionTallyYet')}{' '}
                  <Link to="/$screen" params={{ screen: 'egress' }} search={searchFor({ surface: 'egressGuard' })}>
                    {t('console.screen.contentsafety.searchGuardrailDecisions')}
                  </Link>{' '}
                  {t('console.screen.contentsafety.toSeeWhatThePolicyDid')}
                </Callout>
              )
              : (
                <Readouts>
                  <Readout label={t('console.screen.egress.decisions')} value={<Link to="/$screen" params={{ screen: 'egress' }} search={searchFor({ surface: 'egressGuard' })} aria-label={t('console.screen.contentsafety.seeTheNContentEgressGuardrailDecisions', { n: tally.decided ?? 0 })}>{String(tally.decided ?? 0)}</Link>} />
                  <Readout label={t('console.screen.overview.blocked')} value={<Link to="/$screen" params={{ screen: 'egress' }} search={searchFor({ surface: 'egressGuard', status: 'blocked' })} aria-label={t('console.screen.contentsafety.seeTheNBlockedGuardrailDecisions', { n: tally.blocked ?? 0 })}>{String(tally.blocked ?? 0)}</Link>} />
                  <Readout label={t('console.screen.overview.revised')} value={<Link to="/$screen" params={{ screen: 'egress' }} search={searchFor({ surface: 'egressGuard', status: 'revised' })} aria-label={t('console.screen.contentsafety.seeTheNRevisedGuardrailDecisions', { n: tally.revised ?? 0 })}>{String(tally.revised ?? 0)}</Link>} />
                  <Readout label={t('console.screen.egress.degraded')} value={<Link to="/$screen" params={{ screen: 'egress' }} search={searchFor({ surface: 'egressGuard', degraded: 'true' })} aria-label={t('console.screen.contentsafety.seeTheNDegradedGuardrailDecisions', { n: tally.degraded ?? 0 })}>{String(tally.degraded ?? 0)}</Link>} />
                </Readouts>
              )}
          </Region>
        </div>
        {/* Two panes, each with its own fixed viewport: a long rule pack never
            stretches the policy editor, and the other way round. */}
        <div className="content-panes c12">
          <div className="content-pane">
            <Region
              title={t('console.screen.contentsafety.egressPolicy')}
              footer={(
                <span>
                  {t('console.screen.contentsafety.aSaveIsAuditedAndPublishedInTheSignedPolicyBundleRedactAndBlockAndReviewAreRefusedByTheServer')}
                </span>
              )}
            >
              {queryState(policy, { subject: 'the guardrail policy', capability: 'policy:read' })
                ?? <PolicyForm key={JSON.stringify(policy.data?.policy ?? {})} initial={policy.data?.policy ?? {}} rules={rules} />}
            </Region>
          </div>
          <div className="content-pane">
            <Region
              title={t('console.screen.contentsafety.detectors')}
              footer={(
                <span>
                  {t('console.screen.contentsafety.thePackTheDataPlaneCompiledFileRulesComeFromTheDeploymentSRuleFileBuiltinRulesShipWithTheGateway')}
                </span>
              )}
            >
              <Detectors rules={rules} loading={catalog.isPending} />
            </Region>
          </div>
        </div>
      </div>
    </>
  )
}
