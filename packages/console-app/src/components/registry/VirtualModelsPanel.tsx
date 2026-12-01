/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The registry's virtual models.
 *
 * A virtual model names 1-N models and, per model, an ordered provider list;
 * it owns no provider facts. This panel lists every virtual model with its
 * blast radius, and edits one as a new signed registry generation. It
 * deliberately offers no weight or tier: cost/latency ordering was removed
 * from the design, and the provider order is the failover order.
 *
 * The upstream-routing strategy selects **models**, never providers: the
 * provider list inside each entry is the failover chain. `disabled` (the
 * default) turns rotation off and leaves failover on.
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Pencil, Plus, Power, PowerOff, Save, Upload, X } from 'lucide-react'
import { useSession } from '../../app/session-context.ts'
import { can } from '../../lib/manifest.ts'
import {
  ApiError,
  createVirtualModel,
  deleteVirtualModel,
  getCatalog,
  getRegistryBundle,
  getSettings,
  getVirtualModel,
  listVirtualModels,
  updateVirtualModel,
  VIRTUAL_MODEL_DISABLED,
} from '../../lib/api.ts'
import type {
  CatalogModel,
  CreateVirtualModelInput,
  UpstreamRoutingStrategy,
  UpdateVirtualModelInput,
  VirtualModelEntry,
  VirtualModelSummary,
} from '../../lib/api.ts'
import {
  previewVirtualModelImpact,
  virtualModelStrategy,
  virtualModelStrategyValue,
} from '../../lib/entitlement.ts'
import type { EntitlementVirtualModel, VirtualModelImpactRow } from '../../lib/entitlement.ts'
import { Region } from '../ui/Region.tsx'
import { SectionSpacer } from '../ui/SectionSpacer.tsx'
import { Chip, PublicationChip, Tag } from '../ui/Chip.tsx'
import { Callout } from '../ui/Callout.tsx'
import { Dialog } from '../ui/Dialog.tsx'
import { StateBlock } from '../ui/StateBlock.tsx'
import { queryState } from '../ui/QueryState.tsx'
import { useToast } from '../ui/Toast.tsx'
import { usePagedRows } from '../ui/Pager.tsx'
import { SortHeader, toggleSort } from '../ui/SortHeader.tsx'
import type { SortState } from '../ui/SortHeader.tsx'
import { MissingValue } from '../ui/MissingValue.tsx'
import { useUiLocale } from '../../app/locale-context.tsx'
import { translate } from '../../lib/translate.ts'

/**
 * The virtual-model id grammar: a lower-case, slash-free slug.
 *
 * `v_` is the documentation convention, not a requirement, and a v2 `grp_…`
 * id remains a valid id. The id shares the first-segment namespace with
 * provider ids, so it is global.
 */
const VIRTUAL_MODEL_ID_GRAMMAR = /^[a-z0-9][a-z0-9._-]*$/

/** The attempt cap's range: explicit 1–10; omitted means the eligible pair count. */
const MAX_ATTEMPTS_MIN = 1
const MAX_ATTEMPTS_MAX = 10

/** The two strategies the picker offers. */
const STRATEGIES: readonly UpstreamRoutingStrategy[] = ['disabled', 'round_robin']

/**
 * Whether this control plane can sign a registry generation.
 *
 * `not-configured` is the server's `501` for a deployment without
 * `controlPlane.registry.signingKey`; the panel names it before the click
 * instead of letting every write fail on send.
 */
type PublicationState = 'checking' | 'ready' | 'not-configured' | 'unknown'

/** Probe the registry bundle once; only a control plane with a signer publishes one. */
function usePublicationState(): PublicationState {
  const [state, setState] = useState<PublicationState>('checking')
  useEffect(() => {
    let cancelled = false
    getRegistryBundle()
      .then(() => { if (!cancelled) setState('ready') })
      .catch((error: unknown) => {
        if (cancelled) return
        setState(error instanceof ApiError && error.code === 'not_configured' ? 'not-configured' : 'unknown')
      })
    return () => { cancelled = true }
  }, [])
  return state
}

/** The virtual models section: list, inspect, create, edit and delete. */
export function VirtualModelsPanel(): ReactNode {
  const session = useSession()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const { t } = useUiLocale()
  const virtualModels = useQuery({ queryKey: ['registry', 'virtual-models'], queryFn: ({ signal }) => listVirtualModels(signal) })
  const settings = useQuery({ queryKey: ['settings'], queryFn: ({ signal }) => getSettings(signal) })
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const publication = usePublicationState()
  const canWrite = can(session.capabilities, 'registry:write')
  const canPublish = canWrite && publication !== 'not-configured'
  const live = virtualModels.data?.virtualModels ?? []
  // The control plane owns the form's attempt-cap default; 3 is the shipped
  // value when an older deployment does not report one.
  const defaultMaxAttempts = settings.data?.maxAttempts ?? 3

  // The row stop is a real signed write, never a local-only success: the list
  // and the open detail refetch from the control plane once the generation lands.
  const disable = useMutation({
    mutationFn: (id: string) => updateVirtualModel(id, { disabled: true }),
    onSuccess: (_result, id) => {
      toast(t('console.component.virtualmodelspanel.virtualModelIdDisabled', { id }))
      void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-models'] })
      void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-model', id] })
    },
    onError: (error, id) => {
      toast(t('console.component.virtualmodelspanel.couldNotDisableIdMessage', { id, message: error.message }), 'danger')
    },
  })

  // The emergency stop is a toggle: a disabled row offers the way back, and
  // re-enabling is the same signed write with `disabled: false`.
  const enable = useMutation({
    mutationFn: (id: string) => updateVirtualModel(id, { disabled: false }),
    onSuccess: (_result, id) => {
      toast(t('console.component.virtualmodelspanel.virtualModelIdEnabled', { id }))
      void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-models'] })
      void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-model', id] })
    },
    onError: (error, id) => {
      toast(t('console.component.virtualmodelspanel.couldNotEnableIdMessage', { id, message: error.message }), 'danger')
    },
  })

  return (
    <>
      <Region
        title={t('console.screen.virtualModels.title')}
        flush
        actions={(
          <button
            className="btn btn--primary"
            type="button"
            disabled={!canPublish}
            title={publication === 'not-configured'
              ? t('console.screen.pricing.configureControlplaneRegistrySigningkeyToPublishASignedGeneration')
              : canWrite ? t('console.component.virtualmodelspanel.createAVirtualModelAsANewSignedRegistryGeneration') : t('console.screen.pricing.needsRegistryWrite')}
            onClick={() => setCreating(true)}
          >
            <Plus size={12} aria-hidden="true" /> {t('console.component.virtualmodelspanel.createVirtualModel')}
          </button>
        )}
      >
        {publication === 'not-configured'
          ? (
            <Callout variant="warn" role="status" style={{ marginBottom: 'var(--afd-s4)' }}>
              <div className="callout__title">{t('console.component.virtualmodelspanel.registryPublishingIsNotConfigured')}</div>
              {t('console.component.virtualmodelspanel.theControlPlaneHasNo')}<span className="u-mono">controlPlane.registry.signingKey</span>{t('console.component.virtualmodelspanel.soItCannotSignTheGenerationAVirtualModelWriteMustPublishTheListBelowStillReadsCreateEditAndDeleteStayDisabledUntilASignerIsConfiguredAndTheControlPlaneRestarts')}
            </Callout>
          )
          : null}
        {queryState(virtualModels, { subject: t('console.screen.overview.theVirtualModels'), capability: 'policy:read' }) ?? (
          live.length === 0
            ? <StateBlock variant="empty" title={t('console.component.virtualmodelspanel.noVirtualModelIsPublished')} body={t('console.component.virtualmodelspanel.aVirtualModelIsTheOnlyAddressThatCanSelectAmongModelsCreateOneHereOrPublishOneInTheRegistryDraftADirectModelGrantNeedsNoVirtualModelOfItsOwnButItsPairMustAppearInOneTheCatalogueCeiling')} />
            : (
              <>
                <p className="u-label table-prompt">{t('console.component.virtualmodelspanel.aVirtualModelIsTheOnlyAddressThatSelectsAmongItsMemberModels')}</p>
                <VirtualModelsTable virtualModels={live} onOpen={setOpenId} onDisable={(id) => disable.mutate(id)} onEnable={(id) => enable.mutate(id)} />
              </>
            )
        )}
      </Region>

      <CreateVirtualModelDialog
        open={creating}
        publishing={publication !== 'not-configured'}
        existing={live.map(virtualModel => virtualModel.id)}
        defaultMaxAttempts={defaultMaxAttempts}
        onClose={() => setCreating(false)}
      />
      <VirtualModelDialog
        virtualModelId={openId}
        publishing={publication !== 'not-configured'}
        defaultMaxAttempts={defaultMaxAttempts}
        onClose={() => setOpenId(null)}
      />
    </>
  )
}

/** The columns the list sorts by; the trailing actions column has no sort control. */
type SortColumn = 'name' | 'members' | 'strategy' | 'attempts' | 'state' | 'bundleState' | 'keys'

const SORT_COLUMNS: readonly { readonly id: SortColumn; readonly label: string; readonly numeric?: boolean }[] = [
  { id: 'name', label: 'console.common.virtualModel' },
  { id: 'members', label: 'console.component.virtualmodelspanel.memberModels' },
  { id: 'strategy', label: 'console.component.virtualmodelspanel.upstreamRouting' },
  { id: 'attempts', label: 'console.common.attemptCap', numeric: true },
  { id: 'state', label: 'console.common.status' },
  { id: 'bundleState', label: 'console.screen.keys.bundleState' },
  { id: 'keys', label: 'console.common.referencingKeys', numeric: true },
]

type Sort = SortState<SortColumn>

/** The value each column orders on; every tie falls back to the virtual-model id. */
function sortValue(virtualModel: VirtualModelSummary, column: SortColumn): string | number {
  switch (column) {
    case 'name': return virtualModel.id
    case 'members': return virtualModel.models[0]?.model ?? ''
    case 'strategy': return virtualModelStrategy(virtualModel)
    case 'attempts': return virtualModel.maxAttempts ?? Number.MAX_SAFE_INTEGER
    case 'state': return virtualModel.disabled ? 1 : 0
    case 'bundleState': return virtualModel.state ?? ''
    case 'keys': return virtualModel.referencingKeys
  }
}

/** One row per virtual model: the first member, the strategy and the blast radius. */
function VirtualModelsTable({ virtualModels, onOpen, onDisable, onEnable }: {
  readonly virtualModels: readonly VirtualModelSummary[]
  readonly onOpen: (id: string) => void
  readonly onDisable: (id: string) => void
  readonly onEnable: (id: string) => void
}): ReactNode {
  const { t } = useUiLocale()
  // Sorting is a view-only concern over the full list, never a server query;
  // virtual-model name ascending is the first-paint default.
  const [sort, setSort] = useState<Sort>({ column: 'name', dir: 'asc' })
  const onSort = (column: SortColumn): void => {
    setSort(current => toggleSort(current, column))
  }
  const sorted = [...virtualModels].sort((left, right) => {
    const a = sortValue(left, sort.column)
    const b = sortValue(right, sort.column)
    let cmp = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))
    if (cmp === 0) cmp = left.id.localeCompare(right.id)
    return sort.dir === 'asc' ? cmp : -cmp
  })
  const { rows, pager } = usePagedRows(
    `${sort.column}:${sort.dir}:${virtualModels.map(virtualModel => virtualModel.id).join(',')}`,
    sorted,
  )
  return (
    <>
      <table className="tbl" aria-label={t('console.screen.virtualModels.title')}>
        <thead>
          <tr>
            {SORT_COLUMNS.map(column => (
              <SortHeader key={column.id} column={column.id} label={t(column.label)} numeric={column.numeric} sort={sort} onSort={onSort} />
            ))}
            <th scope="col" />
          </tr>
        </thead>
        <tbody>
          {rows.map(virtualModel => {
            const first = virtualModel.models[0]?.model ?? <MissingValue />
            return (
              <tr key={virtualModel.id}>
                <td><button className="rowbtn" type="button" onClick={() => onOpen(virtualModel.id)}>{virtualModel.id}</button></td>
                <td>{first} ({virtualModel.models.length})</td>
                <td><StrategyChip virtualModel={virtualModel} /></td>
                <td className="num">{virtualModel.maxAttempts === undefined ? <span className="u-muted">{t('console.component.virtualmodelspanel.eligiblePairsMax10')}</span> : virtualModel.maxAttempts}</td>
                <td>{virtualModel.disabled ? <Chip kind="mute">disabled</Chip> : <Chip kind="ok">enabled</Chip>}</td>
                <td><PublicationChip state={virtualModel.state} /></td>
                <td className="num">{virtualModel.referencingKeys}</td>
                <td className="actions">
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                    <button
                      className="iconbtn"
                      type="button"
                      aria-label={t('console.common.actionForId', { action: t('console.common.edit'), id: virtualModel.id })}
                      title={t('console.common.edit')}
                      onClick={() => onOpen(virtualModel.id)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </button>
                    {virtualModel.disabled
                      ? <button
                        className="iconbtn"
                        type="button"
                        aria-label={t('console.common.actionForId', { action: t('console.screen.contentsafety.enable'), id: virtualModel.id })}
                        title={t('console.screen.contentsafety.enable')}
                        onClick={() => onEnable(virtualModel.id)}
                      >
                        <Power size={13} aria-hidden="true" />
                      </button>
                      : <button
                        className="iconbtn"
                        type="button"
                        aria-label={t('console.common.actionForId', { action: t('console.screen.contentsafety.disable'), id: virtualModel.id })}
                        title={t('console.screen.contentsafety.disable')}
                        onClick={() => onDisable(virtualModel.id)}
                      >
                        <PowerOff size={13} aria-hidden="true" />
                      </button>}
                  </div>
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

/** The strategy, as a neutral peer label; an unknown value is a named warning. */
function StrategyChip({ virtualModel }: { readonly virtualModel: EntitlementVirtualModel }): ReactNode {
  const { t } = useUiLocale()
  const view = virtualModelStrategy(virtualModel)
  if (view === 'unknown') return <Chip kind="warn">{t('console.component.virtualmodelspanel.unknownStrategyRefusedByTheRegistry')}</Chip>
  return <Tag>{view === 'round_robin' ? t('console.component.virtualmodelspanel.roundRobinRotatesModels') : t('console.component.virtualmodelspanel.disabledFailoverOnly')}</Tag>
}

/** The refusal a virtual-model write returned, named the way the server named it. */
interface Refusal {
  readonly code: string
  readonly message: string
}

/** Map an API failure to the named state the dialog renders. */
function refusalOf(error: Error): Refusal {
  // The taxonomy code is coarse (`invalid_request`, `forbidden`); the cause the
  // dialog branches on is the server's `details.code` when it named one.
  if (error instanceof ApiError) return { code: error.detailCode ?? error.code, message: error.message }
  return { code: 'internal_error', message: error.message }
}

/** Whether a refusal belongs on the id field rather than the page. */
function isIdFieldCode(code: string): boolean {
  return code.endsWith('_exists') || code === 'invalid_group_id' || code === 'invalid_virtual_model_id'
}

/** Whether a refusal is the root-only registry-author rule (the v2 name ended in `_requires_org_root`). */
function isOrgRootRefusal(code: string): boolean {
  return code.endsWith('_requires_org_root')
}

/** Whether a refusal names an edit that would empty a referenced virtual model or key. */
function isEmptinessRefusal(code: string): boolean {
  return /empty|requires_members|requires_a_model|referenc/.test(code)
}

/** The provider order a catalog model declares, in registry order. */
function targetOrder(models: readonly CatalogModel[], modelId: string): readonly string[] {
  const model = models.find(entry => entry.id === modelId)
  return (model?.targets ?? []).map(target => target.provider)
}

/**
 * Swap a member model with its neighbour. The array order is the model order
 * the upstream-routing strategy reads, so moving an entry is a real edit.
 * An out-of-range move is a no-op rather than a dropped entry.
 */
function swapModels(
  models: readonly VirtualModelEntry[],
  index: number,
  delta: -1 | 1,
): readonly VirtualModelEntry[] {
  const target = index + delta
  if (target < 0 || target >= models.length) return models
  const next = [...models]
  const moved = next[index]!
  next[index] = next[target]!
  next[target] = moved
  return next
}

/**
 * What stops the id from being submitted, or `null` when it is usable.
 *
 * The fold matches the server's: input is case-insensitive and the stored id is
 * lower-case, so `V_Chat` is the same id as `v_chat` rather than a second
 * one.
 * @param id - the typed id.
 * @param existing - the virtual-model ids already published.
 * @returns the problem, or `null`.
 */
function virtualModelIdProblem(id: string, existing: readonly string[]): string | null {
  const folded = id.trim().toLowerCase()
  if (folded.length === 0) return translate('console.component.virtualmodelspanel.aVirtualModelNeedsAnId')
  if (!VIRTUAL_MODEL_ID_GRAMMAR.test(folded)) {
    return translate('console.component.virtualmodelspanel.theIdMustBeALowerCaseSlashFreeSlugSuchAsVChatVIsTheConventionNotARule')
  }
  if (existing.includes(folded)) return translate('console.component.virtualmodelspanel.theVirtualModelIdAlreadyExists', { id: folded })
  return null
}

/**
 * What stops a new virtual model from being submitted, or `null` when ready.
 *
 * The same shape the editor enforces before it sends: at least one entry and an
 * attempt cap inside the registry's range. The id is the part only a create can
 * type, so its grammar is checked here too — the server repeats the check, and
 * this one exists so the refusal is a field state instead of a round trip.
 * @param id - the typed id.
 * @param models - the chosen entries.
 * @param maxAttempts - the typed attempt cap, or `undefined` for the default.
 * @param existing - the virtual-model ids already published.
 * @returns the problem, or `null`.
 */
function createProblem(
  id: string,
  models: readonly VirtualModelEntry[],
  maxAttempts: number | undefined,
  existing: readonly string[],
): string | null {
  const idProblem = virtualModelIdProblem(id, existing)
  if (idProblem !== null) return idProblem
  if (models.length === 0) return translate('console.component.virtualmodelspanel.aVirtualModelNeedsAtLeastOneModelEntry')
  if (maxAttempts !== undefined && (!Number.isInteger(maxAttempts) || maxAttempts < MAX_ATTEMPTS_MIN || maxAttempts > MAX_ATTEMPTS_MAX)) {
    return translate('console.component.virtualmodelspanel.maxattemptsMustBeAnIntegerMinMax', { min: MAX_ATTEMPTS_MIN, max: MAX_ATTEMPTS_MAX })
  }
  return null
}

/**
 * A name-only picker for a long model list.
 *
 * The commit button sits to the right of the search input, on the same row.
 * Typing filters the catalogue names into a live result list below that row;
 * clicking a result moves it into a cancellable chip. Several chips can be
 * staged at once and the action button commits them all. Nothing is hidden in
 * a select: a query with no matches renders no result DOM at all.
 */
function ModelPicker({ label, searchLabel, names, values, onChange, onAdd, addLabel, disabled }: {
  readonly label: string
  readonly searchLabel: string
  readonly names: readonly string[]
  readonly values: readonly string[]
  readonly onChange: (values: readonly string[]) => void
  readonly onAdd: () => void
  readonly addLabel: string
  readonly disabled: boolean
}): ReactNode {
  const { t } = useUiLocale()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const matches = needle.length === 0
    ? []
    : names.filter(name => !values.includes(name) && name.toLowerCase().includes(needle))
  return (
    <div className="field">
      <span className="u-label">{label}</span>
      <div className="picker__row">
        <input
          className="input"
          type="search"
          aria-label={searchLabel}
          value={query}
          placeholder={t('console.screen.cache.searchModelsByName')}
          disabled={disabled}
          onChange={event => setQuery(event.target.value)}
          style={{ flex: '1 1 320px', width: 320, maxWidth: '100%' }}
        />
        <button
          className="btn"
          type="button"
          disabled={disabled || values.length === 0}
          onClick={onAdd}
        >{addLabel}</button>
      </div>
      {matches.length === 0
        ? null
        : (
          <div role="listbox" aria-label={t('console.component.virtualmodelspanel.labelResults', { label })} style={{ display: 'flex', flexDirection: 'column', marginTop: 4 }}>
            {matches.map(name => (
              <button
                key={name}
                className="btn btn--ghost"
                type="button"
                role="option"
                aria-selected="false"
                onClick={() => { onChange([...values, name]); setQuery('') }}
                style={{ textAlign: 'left' }}
              >{name}</button>
            ))}
          </div>
        )}
      {values.length === 0
        ? null
        : (
          <div role="group" aria-label={t('console.component.virtualmodelspanel.selectedModels')} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
            {values.map(name => (
              <Tag key={name}>
                <span>{name}</span>
                <button
                  className="iconbtn"
                  type="button"
                  aria-label={t('console.component.virtualmodelspanel.removeNameFromSelection', { name })}
                  disabled={disabled}
                  onClick={() => onChange(values.filter(value => value !== name))}
                >×</button>
              </Tag>
            ))}
          </div>
        )}
    </div>
  )
}

/** A strategy picker: two named strategies, plus an unknown published value when one exists. */
function StrategyPicker({ id, value, disabled, onChange }: {
  readonly id: string
  readonly value: string
  readonly disabled: boolean
  readonly onChange: (value: string) => void
}): ReactNode {
  const { t } = useUiLocale()
  const known = STRATEGIES.includes(value as UpstreamRoutingStrategy)
  return (
    <div className="field">
      <span className="u-label" id={`${id}-label`}>{t('console.component.virtualmodelspanel.upstreamRouting')}</span>
      <select className="input" id={id} aria-labelledby={`${id}-label`} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
        <option value="disabled">{t('console.component.virtualmodelspanel.disabledFailoverOnlyTheFirstModelStaysFirst')}</option>
        <option value="round_robin">{t('console.component.virtualmodelspanel.roundRobinRotateTheFirstModelPerRequest')}</option>
        {known ? null : <option value={value}>{t('console.component.virtualmodelspanel.valueUnknownTheRegistryRefusesIt', { value })}</option>}
      </select>
      <span className="u-muted">{t('console.component.virtualmodelspanel.theStrategySelectsModelsNeverProvidersWithinEachModelTheProviderListIsTheFailoverChain')}</span>
    </div>
  )
}

/**
 * The create dialog: a new virtual model as a new signed registry generation.
 *
 * A virtual model is registry data, so creating one publishes a generation; the
 * server owns the membership rules and the signature. The dialog offers a model
 * picker from the live catalogue — every entry starts with its providers
 * omitted, which means "every registry target, in that order" — plus the
 * strategy, an optional attempt cap and the stop. Provider order is left to the
 * editor, where an existing virtual model's order can be compared with the
 * impact it has.
 */
function CreateVirtualModelDialog({ open, publishing, existing, defaultMaxAttempts, onClose }: {
  readonly open: boolean
  /** Whether the control plane can sign the generation this dialog publishes. */
  readonly publishing: boolean
  readonly existing: readonly string[]
  /** The attempt cap the gateway config offers before the operator edits it. */
  readonly defaultMaxAttempts: number
  readonly onClose: () => void
}): ReactNode {
  const session = useSession()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })
  const { t } = useUiLocale()
  const [id, setId] = useState('')
  const [entries, setEntries] = useState<readonly VirtualModelEntry[]>([])
  const [strategy, setStrategy] = useState<UpstreamRoutingStrategy>('disabled')
  const [maxAttempts, setMaxAttempts] = useState<number | undefined>(defaultMaxAttempts)
  const maxAttemptsEdited = useRef(false)
  const [disabled, setDisabled] = useState(false)
  const [draftModels, setDraftModels] = useState<readonly string[]>([])
  const [touched, setTouched] = useState(false)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [refusal, setRefusal] = useState<Refusal | null>(null)

  // A fresh dialog starts from a fresh draft; a half-typed id must not survive
  // a close and reopen, or the next create would publish the wrong name.
  useEffect(() => {
    if (!open) return
    maxAttemptsEdited.current = false
    setId('')
    setEntries([])
    setStrategy('disabled')
    setMaxAttempts(defaultMaxAttempts)
    setDisabled(false)
    setDraftModels([])
    setTouched(false)
    setFieldError(null)
    setRefusal(null)
  }, [open])

  // The settings read can land after the dialog opens; adopt its cap only while
  // the operator has not typed one, so a late response never discards an edit.
  useEffect(() => {
    if (!maxAttemptsEdited.current) setMaxAttempts(defaultMaxAttempts)
  }, [defaultMaxAttempts])

  const canWrite = publishing && can(session.capabilities, 'registry:write')
  const problem = createProblem(id, entries, maxAttempts, existing)
  const idError = fieldError ?? (touched ? virtualModelIdProblem(id, existing) : null)

  const create = useMutation({
    mutationFn: (input: CreateVirtualModelInput) => createVirtualModel(input),
    onSuccess: (result, input) => {
      setFieldError(null)
      setRefusal(null)
      const published = result.virtualModel ?? result.group
      const createdId = published?.id ?? result.id ?? input.id
      toast(t('console.component.virtualmodelspanel.virtualModelIdPublishedAsGenerationGeneration', { id: createdId, generation: result.generation }))
      void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-models'] })
      void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-model', createdId] })
      // A create publishes and closes its own dialog; it never jumps the
      // operator into the editor for the model that was just created.
      onClose()
    },
    onError: (error) => {
      const failure = refusalOf(error)
      // A duplicate id is a field, not a page-level toast: the operator can fix
      // it without re-reading the whole candidate.
      if (isIdFieldCode(failure.code)) {
        setFieldError(failure.message)
        return
      }
      setRefusal(failure)
    },
  })

  const modelIds = (catalog.data?.models ?? []).map(model => model.id)

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.component.virtualmodelspanel.createAVirtualModel')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.close')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={create.isPending || !canWrite || problem !== null}
            title={problem ?? (!publishing
              ? t('console.screen.pricing.configureControlplaneRegistrySigningkeyToPublishASignedGeneration')
              : canWrite ? t('console.component.virtualmodelspanel.publishThisVirtualModelAsTheNextSignedGeneration') : t('console.screen.pricing.needsRegistryWrite'))}
            onClick={() => {
              setTouched(true)
              if (problem !== null) return
              create.mutate({
                id: id.trim().toLowerCase(),
                models: entries,
                ...(strategy === 'disabled' ? {} : { upstreamRouting: { strategy } }),
                ...(maxAttempts === undefined ? {} : { maxAttempts }),
                ...(disabled ? { disabled } : {}),
              })
            }}
          >
            <Upload size={12} aria-hidden="true" />{create.isPending ? t('console.screen.budgets.creating') : t('console.component.virtualmodelspanel.create')}
          </button>
        </>
      )}
    >
      <div className="field">
        <label htmlFor="newVirtualModelId">{t('console.component.virtualmodelspanel.virtualModelId')}</label>
        <input
          className="input u-mono"
          id="newVirtualModelId"
          value={id}
          placeholder="v_chat"
          spellCheck={false}
          autoComplete="off"
          aria-invalid={idError !== null}
          aria-describedby="newVirtualModelIdHelp"
          disabled={!canWrite}
          onChange={(event) => {
            setId(event.target.value)
            setFieldError(null)
            setTouched(true)
          }}
        />
        <span className="u-muted" id="newVirtualModelIdHelp">
          {t('console.component.virtualmodelspanel.aLowerCaseSlashFreeSlug')}<span className="u-mono">[a-z0-9][a-z0-9._-]*</span>{t('console.component.virtualmodelspanel.empty')}
          <span className="u-mono">v_</span>{t('console.component.virtualmodelspanel.isTheConventionNotARuleAV2')}<span className="u-mono">grp_…</span>{t('console.component.virtualmodelspanel.idStaysValidInputCaseIsFoldedTheStoredIdIsLowerCaseAndTheIdSharesTheFirstSegmentWithProviderIds')}
        </span>
        {idError === null ? null : <span className="u-label" role="alert" style={{ color: 'var(--afd-danger)' }}>{idError}</span>}
      </div>

      <fieldset className="field" style={{ border: 0, padding: 0, margin: 'var(--afd-s3) 0' }}>
        <legend>{t('console.component.virtualmodelspanel.memberModels')}</legend>
        <span className="u-muted">{t('console.component.virtualmodelspanel.theSameMemberModelTableAsTheEditorMoveAModelWithTheActionsIconsToChangeWhichOneIsFirstWithRoutingDisabledTheFirstModelTakesEveryCallEachEntryStartsWithEveryRegistryTargetInItsDeclaredOrderReorderProvidersInTheEditorAfterItExists')}</span>
        {entries.length === 0
          ? <p className="u-label" style={{ marginTop: 'var(--afd-s2)' }}>{t('console.component.virtualmodelspanel.noEntryYetAVirtualModelWithNoModelIsRefused')}</p>
          : (
            <table className="tbl" style={{ marginTop: 'var(--afd-s2)' }} aria-label={t('console.component.virtualmodelspanel.memberModels')}>
              <thead>
                <tr><th scope="col">{t('console.common.model')}</th><th scope="col">{t('console.component.virtualmodelspanel.providerOrder')}</th><th scope="col">{t('console.common.actions')}</th></tr>
              </thead>
              <tbody>
                {entries.map((entry, index) => (
                  <tr key={entry.model}>
                    <td>
                      <span>{entry.model}</span>
                      {entry.providers === undefined ? <Chip kind="mute">{t('console.component.virtualmodelspanel.registryTargetOrder')}</Chip> : null}
                    </td>
                    <td>
                      <div role="group" aria-label={t('console.component.virtualmodelspanel.providerOrderForModel', { model: entry.model })} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
                        {targetOrder(catalog.data?.models ?? [], entry.model).map(provider => <Tag key={provider}>{provider}</Tag>)}
                      </div>
                    </td>
                    <td className="actions">
                      <div
                        role="group"
                        aria-label={t('console.component.virtualmodelspanel.memberModelActionsForModel', { model: entry.model })}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
                      >
                        <button
                          className="iconbtn"
                          type="button"
                          aria-label={t('console.component.virtualmodelspanel.moveModelUp', { model: entry.model })}
                          title={t('console.component.virtualmodelspanel.moveModelUp', { model: entry.model })}
                          disabled={!canWrite || index === 0}
                          onClick={() => setEntries(current => swapModels(current, index, -1))}
                        >
                          <ArrowUp size={13} aria-hidden="true" />
                        </button>
                        <button
                          className="iconbtn"
                          type="button"
                          aria-label={t('console.component.virtualmodelspanel.moveModelDown', { model: entry.model })}
                          title={t('console.component.virtualmodelspanel.moveModelDown', { model: entry.model })}
                          disabled={!canWrite || index === entries.length - 1}
                          onClick={() => setEntries(current => swapModels(current, index, 1))}
                        >
                          <ArrowDown size={13} aria-hidden="true" />
                        </button>
                        <button
                          className="iconbtn"
                          type="button"
                          aria-label={t('console.component.virtualmodelspanel.removeModelFromThisVirtualModel', { model: entry.model })}
                          title={entries.length <= 1 ? t('console.component.virtualmodelspanel.aVirtualModelNeedsAtLeastOneModel') : t('console.component.virtualmodelspanel.removeModel', { model: entry.model })}
                          disabled={!canWrite || entries.length <= 1}
                          onClick={() => setEntries(current => current.filter(value => value.model !== entry.model))}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        <div style={{ marginTop: 'var(--afd-s2)' }}>
          <ModelPicker
            label={t('console.component.virtualmodelspanel.modelToAddToTheNewVirtualModel')}
            searchLabel={t('console.component.virtualmodelspanel.searchModelsForTheNewVirtualModel')}
            names={modelIds.filter(modelId => !entries.some(entry => entry.model === modelId))}
            values={draftModels}
            onChange={setDraftModels}
            onAdd={() => {
              setEntries(current => [...current, ...draftModels.map(model => ({ model }))])
              setDraftModels([])
            }}
            addLabel={t('console.component.virtualmodelspanel.addModelEntry')}
            disabled={!canWrite}
          />
        </div>
      </fieldset>

      <div style={{ marginTop: 'var(--afd-s4)' }}>
        <StrategyPicker
          id="newVirtualModelStrategy"
          value={strategy}
          disabled={!canWrite}
          onChange={value => setStrategy(value === 'round_robin' ? 'round_robin' : 'disabled')}
        />
      </div>

      <div className="formgrid" style={{ marginTop: 'var(--afd-s4)' }}>
        <div className="field">
          <span className="u-label" id="newVirtualModelMaxAttempts-label">maxAttempts</span>
          <input
            className="input"
            id="newVirtualModelMaxAttempts"
            aria-labelledby="newVirtualModelMaxAttempts-label"
            type="number"
            min={MAX_ATTEMPTS_MIN}
            max={MAX_ATTEMPTS_MAX}
            value={maxAttempts ?? ''}
            placeholder={t('console.component.virtualmodelspanel.eligiblePairs')}
            disabled={!canWrite}
            onChange={(event) => {
              maxAttemptsEdited.current = true
              const raw = event.target.value
              setMaxAttempts(raw === '' ? undefined : Math.min(MAX_ATTEMPTS_MAX, Math.max(MAX_ATTEMPTS_MIN, Math.round(Number(raw) || MAX_ATTEMPTS_MIN))))
            }}
          />
          <span className="u-muted">{t('console.component.virtualmodelspanel.minMaxClearTheFieldToOmitItAndUseTheEligiblePairCountCappedAtMax', { min: MAX_ATTEMPTS_MIN, max: MAX_ATTEMPTS_MAX })}</span>
        </div>
        <div className="field">
          <span className="u-label">{t('console.screen.contentsafety.state')}</span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={disabled} disabled={!canWrite} onChange={event => setDisabled(event.target.checked)} />
            <span>{t('console.component.virtualmodelspanel.disabledTheEmergencyStop')}</span>
          </label>
        </div>
      </div>

      {refusal === null
        ? null
        : refusal.code === 'not_configured'
          ? (
            <StateBlock
              variant="not_configured"
              title={t('console.component.virtualmodelspanel.registryPublishingIsNotConfigured')}
              body={<>{t('console.component.virtualmodelspanel.messageAVirtualModelCreatePublishesASignedGenerationSoTheControlPlaneNeeds', { message: refusal.message })}<span className="u-mono">controlPlane.registry.signingKey</span>{t('console.component.virtualmodelspanel.anEd25519Pkcs8KeyAndRestartsBeforeThisWriteCanSucceed')}</>}
            />
          )
          : isOrgRootRefusal(refusal.code)
            ? (
              <StateBlock
                variant="forbidden"
                title={t('console.component.virtualmodelspanel.aVirtualModelCreateNeedsRegistryWriteAtTheOrganizationRoot')}
                body={t('console.component.virtualmodelspanel.thisSessionIsDelegatedToASubtreeTheRegistryIsGlobalSoAVirtualModelCreateIsRootOnlyTheServerRefusedIt')}
                capability="registry:write at the organization root"
              />
            )
            : (
              <Callout variant="warn" role="alert" style={{ marginTop: 'var(--afd-s4)' }}>
                <div className="callout__title">{t('console.component.virtualmodelspanel.theCreateWasRefusedCode', { code: refusal.code })}</div>
                {refusal.message}
              </Callout>
            )}
    </Dialog>
  )
}

/** The virtual-model editor: membership, provider order, strategy, cap and the stop. */
function VirtualModelDialog({ virtualModelId, publishing, defaultMaxAttempts, onClose }: {
  readonly virtualModelId: string | null
  /** Whether the control plane can sign the generation this drawer publishes. */
  readonly publishing: boolean
  /** The attempt cap the gateway config offers when none was published. */
  readonly defaultMaxAttempts: number
  readonly onClose: () => void
}): ReactNode {
  const session = useSession()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const detail = useQuery({
    queryKey: ['registry', 'virtual-model', virtualModelId ?? ''],
    queryFn: ({ signal }) => getVirtualModel(virtualModelId!, signal),
    enabled: virtualModelId !== null,
  })
  const listed = useQuery({ queryKey: ['registry', 'virtual-models'], queryFn: ({ signal }) => listVirtualModels(signal) })
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })
  const { t } = useUiLocale()
  const [entries, setEntries] = useState<readonly VirtualModelEntry[]>([])
  const [strategy, setStrategy] = useState('disabled')
  const [maxAttempts, setMaxAttempts] = useState<number | undefined>(undefined)
  const maxAttemptsEdited = useRef(false)
  const [disabled, setDisabled] = useState(false)
  const [addModels, setAddModels] = useState<readonly string[]>([])
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [saved, setSaved] = useState(false)

  // The draft seeds once per loaded detail. A background refetch must not
  // overwrite an operator's edit, which is why the data, not the query, keys it.
  useEffect(() => {
    if (detail.data === undefined) return
    maxAttemptsEdited.current = false
    setEntries(detail.data.models)
    setStrategy(virtualModelStrategyValue(detail.data))
    setMaxAttempts(detail.data.maxAttempts ?? defaultMaxAttempts)
    setDisabled(detail.data.disabled)
    setAddModels([])
    setRefusal(null)
  }, [detail.data])

  // A saved marker belongs to one edit session. A post-save refetch must not
  // clear it; opening another model (or closing the drawer) does.
  useEffect(() => { setSaved(false) }, [virtualModelId])

  // A late settings read fills only a cap the published detail left open, and
  // never one the operator has since typed or cleared by hand.
  useEffect(() => {
    if (detail.data === undefined || detail.data.maxAttempts !== undefined || maxAttemptsEdited.current) return
    setMaxAttempts(defaultMaxAttempts)
  }, [defaultMaxAttempts, detail.data])

  const live: readonly EntitlementVirtualModel[] = listed.data?.virtualModels ?? (detail.data === undefined
    ? []
    : [detail.data])
  const next = live.map(virtualModel => (virtualModel.id === virtualModelId
    ? { ...virtualModel, models: entries, disabled, upstreamRouting: { strategy } }
    : virtualModel))
  const preview = previewVirtualModelImpact({
    keys: (detail.data?.keys ?? []).map(key => ({
      keyId: key.keyId,
      models: key.models,
      virtualModels: key.virtualModels ?? key.groups ?? [],
      operations: key.operations,
    })),
    live,
    next,
    changed: virtualModelId === null ? [] : [virtualModelId],
    models: catalog.data?.models ?? [],
  })
  const strategyKnown = STRATEGIES.includes(strategy as UpstreamRoutingStrategy)
  const blocksSave = !disabled && (
    !strategyKnown
    || preview.emptyModels.length > 0
    || preview.emptyOperations.length > 0
    || preview.emptyVirtualModels.length > 0
    || preview.emptyVirtualModelOperations.length > 0
  )

  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-models'] })
    if (virtualModelId !== null) void queryClient.invalidateQueries({ queryKey: ['registry', 'virtual-model', virtualModelId] })
  }

  const save = useMutation({
    mutationFn: (input: UpdateVirtualModelInput) => updateVirtualModel(virtualModelId!, input),
    onSuccess: (result) => {
      setRefusal(null)
      setSaved(true)
      toast(t('console.component.virtualmodelspanel.virtualModelIdPublishedAsGenerationGeneration', { id: virtualModelId ?? '', generation: result.generation }))
      invalidate()
    },
    onError: error => setRefusal(refusalOf(error)),
  })
  const remove = useMutation({
    mutationFn: () => deleteVirtualModel(virtualModelId!),
    onSuccess: (result) => {
      toast(t('console.component.virtualmodelspanel.virtualModelIdDeletedInGenerationGeneration', { id: virtualModelId ?? '', generation: result.generation }))
      invalidate()
      onClose()
    },
    onError: error => setRefusal(refusalOf(error)),
  })

  const modelIds = (catalog.data?.models ?? []).map(model => model.id)
  const canEdit = publishing && can(session.capabilities, 'registry:write')
  // The server's count is the delete gate; the preview only explains the edit.
  const referencingKeys = detail.data?.impact?.referencingKeys ?? detail.data?.referencingKeys ?? preview.referencingKeys
  const referenced = referencingKeys > 0

  // Member-model actions use functional updates so several clicks compose.
  // The last model cannot be removed: a virtual model needs at least one model,
  // and the server refuses to empty one that a key references.
  const moveModel = (index: number, delta: -1 | 1): void => {
    setEntries(current => swapModels(current, index, delta))
    setSaved(false)
  }
  const removeModel = (index: number): void => {
    setEntries(current => (current.length <= 1 ? current : current.filter((_entry, position) => position !== index)))
    setSaved(false)
  }

  // Every provider action computes its next order from the live `setEntries`
  // state, not from the `entries` captured by this render. Several clicks in
  // one interaction therefore compose instead of overwriting each other.
  const moveProvider = (index: number, at: number, delta: -1 | 1): void => {
    setEntries(current => {
      const entry = current[index]
      if (entry === undefined) return current
      const order = [...(entry.providers ?? targetOrder(catalog.data?.models ?? [], entry.model))]
      const target = at + delta
      if (target < 0 || target >= order.length) return current
      const moved = order[at]!
      order[at] = order[target]!
      order[target] = moved
      return current.map((value, position) => (position === index ? { ...value, providers: order } : value))
    })
    setSaved(false)
  }
  const removeProvider = (index: number, at: number): void => {
    setEntries(current => {
      const entry = current[index]
      if (entry === undefined) return current
      const order = [...(entry.providers ?? targetOrder(catalog.data?.models ?? [], entry.model))]
      if (order.length <= 1) return current
      const remaining = order.filter((_provider, position) => position !== at)
      return current.map((value, position) => (position === index ? { ...value, providers: remaining } : value))
    })
    setSaved(false)
  }
  const addProvider = (index: number, provider: string): void => {
    if (provider.length === 0) return
    setEntries(current => {
      const entry = current[index]
      if (entry === undefined) return current
      const order = [...(entry.providers ?? targetOrder(catalog.data?.models ?? [], entry.model))]
      return current.map((value, position) => (position === index ? { ...value, providers: [...order, provider] } : value))
    })
    setSaved(false)
  }

  return (
    <Dialog
      open={virtualModelId !== null}
      onClose={onClose}
      title={`${t('console.component.virtualmodelspanel.editVirtualModelId', { id: virtualModelId ?? '' })}${saved ? t('console.component.virtualmodelspanel.saved') : ''}`}
      variant="drawer"
      width="840px"
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.close')}</button>
          {detail.data === undefined ? null : (
            <>
              {referenced
                ? null
                : (
                  <button
                    className="btn btn--danger"
                    type="button"
                    disabled={remove.isPending || !canEdit}
                    title={!publishing
                      ? t('console.screen.pricing.configureControlplaneRegistrySigningkeyToPublishASignedGeneration')
                      : canEdit ? t('console.component.virtualmodelspanel.deleteThisUnreferencedVirtualModel') : t('console.screen.pricing.needsRegistryWrite')}
                    onClick={() => remove.mutate()}
                  >
                    {remove.isPending ? t('console.screen.budgets.deleting') : t('console.common.delete')}
                  </button>
                )}
              <button
                className="btn"
                type="button"
                disabled={save.isPending || !canEdit}
                title={!publishing
                  ? t('console.screen.pricing.configureControlplaneRegistrySigningkeyToPublishASignedGeneration')
                  : canEdit ? t('console.component.virtualmodelspanel.switchThisVirtualModelOffWithoutTouchingAKey') : t('console.screen.pricing.needsRegistryWrite')}
                onClick={() => save.mutate({ disabled: !disabled })}
              >
                {disabled ? t('console.screen.contentsafety.enable') : t('console.screen.contentsafety.disable')}
              </button>
              <button
                className="btn btn--primary"
                type="button"
                disabled={save.isPending || !canEdit || blocksSave}
                title={!publishing
                  ? t('console.screen.pricing.configureControlplaneRegistrySigningkeyToPublishASignedGeneration')
                  : blocksSave
                    ? t('console.component.virtualmodelspanel.thisEditWouldEmptyAKeyOrAReferencedVirtualModelDisableItInstead')
                    : canEdit ? t('console.component.virtualmodelspanel.publishThisMembership') : t('console.screen.pricing.needsRegistryWrite')}
                onClick={() => save.mutate({
                  models: entries,
                  ...(strategyKnown ? { upstreamRouting: { strategy: strategy as UpstreamRoutingStrategy } } : {}),
                  disabled,
                  ...(maxAttempts === undefined ? {} : { maxAttempts }),
                })}
              >
                <Save size={12} aria-hidden="true" />{save.isPending ? t('console.screen.budgets.saving') : t('console.common.save')}
              </button>
            </>
          )}
        </>
      )}
    >
      {detail.data === undefined
        ? (detail.isError ? <StateBlock variant="error" title={t('console.component.virtualmodelspanel.theVirtualModelCouldNotBeRead')} body={detail.error.message} code={detail.error instanceof ApiError ? detail.error.code : 'internal_error'} /> : <StateBlock variant="loading" title={t('console.component.virtualmodelspanel.readingTheVirtualModel')} body={t('console.component.virtualmodelspanel.thePanelShowsOnlyWhatTheControlPlaneReturns')} />)
        : (
          <Callout variant="info" role="status">
            <div className="callout__title">{t('console.component.virtualmodelspanel.notice')}</div>
            <div>
              {t('console.component.virtualmodelspanel.anEditThatWouldEmptyAReferencingKeyIsRefusedEveryReferencingKeyRecordStaysValidDisableIsTheEmergencyStopItKeepsTheKeysAndRefusesTheVirtualModelAddressAtRequestTimeWith')}
              <span className="u-mono">403 {VIRTUAL_MODEL_DISABLED}</span>.
            </div>
          </Callout>
        )}

      {refusal !== null
        ? refusal.code === 'not_configured'
          ? (
            <StateBlock
              variant="not_configured"
              title={t('console.component.virtualmodelspanel.registryPublishingIsNotConfigured')}
              body={<>{t('console.component.virtualmodelspanel.messageAVirtualModelWritePublishesASignedGenerationSoTheControlPlaneNeeds', { message: refusal.message })}<span className="u-mono">controlPlane.registry.signingKey</span>{t('console.component.virtualmodelspanel.anEd25519Pkcs8KeyAndRestartsBeforeThisWriteCanSucceed')}</>}
            />
          )
          : isOrgRootRefusal(refusal.code)
            ? (
              <StateBlock
                variant="forbidden"
                title={t('console.component.virtualmodelspanel.aVirtualModelEditNeedsRegistryWriteAtTheOrganizationRoot')}
                body={t('console.component.virtualmodelspanel.thisSessionIsDelegatedToASubtreeTheRegistryIsGlobalSoAVirtualModelEditIsRootOnlyTheServerRefusedIt')}
                capability="registry:write at the organization root"
              />
            )
            : (
              <Callout variant={isEmptinessRefusal(refusal.code) ? 'danger' : 'warn'} role="alert" style={{ marginTop: 'var(--afd-s4)' }}>
                <div className="callout__title">{t('console.component.virtualmodelspanel.theWriteWasRefusedCode', { code: refusal.code })}</div>
                {refusal.message}
                {isEmptinessRefusal(refusal.code)
                  ? <div>{t('console.component.virtualmodelspanel.aVirtualModelThatAKeyReferencesCannotBeEmptiedDisableItInsteadTheKeyRecordStaysValidAndRequestsNamingItAreRefusedWith')}<span className="u-mono">403 {VIRTUAL_MODEL_DISABLED}</span>{t('console.component.virtualmodelspanel.empty')}</div>
                  : null}
              </Callout>
            )
        : null}

      {detail.data === undefined ? null : (
        <>
          <SectionSpacer />
          <h3 className="region__title" style={{ marginBottom: 'var(--afd-s2)' }}>{t('console.component.virtualmodelspanel.memberModelsAndProviderOrder')}</h3>
          <p className="u-muted" style={{ margin: '0 0 var(--afd-s2)' }}>
            {t('console.component.virtualmodelspanel.moveAModelWithToChangeWhichOneIsFirstWithRoutingDisabledTheFirstModelTakesEveryCallTheProviderOrderIsTheFailoverChainInsideOneModelOnlyTheVirtualModelAddressCanSwitchToAnotherModelThePinnedFormNeverDoes')}
          </p>
          <table className="tbl" aria-label={t('console.component.virtualmodelspanel.memberModels')}>
            <thead>
              <tr><th scope="col">{t('console.common.model')}</th><th scope="col">{t('console.component.virtualmodelspanel.providerOrder')}</th><th scope="col">{t('console.common.actions')}</th></tr>
            </thead>
            <tbody>
              {entries.map((entry, index) => {
                const order = entry.providers ?? targetOrder(catalog.data?.models ?? [], entry.model)
                const available = targetOrder(catalog.data?.models ?? [], entry.model).filter(provider => !order.includes(provider))
                return (
                  <tr key={entry.model}>
                    <td>
                      <span>{entry.model}</span>
                      {entry.providers === undefined ? <Chip kind="mute">{t('console.component.virtualmodelspanel.registryTargetOrder')}</Chip> : null}
                    </td>
                    <td>
                      <div role="group" aria-label={t('console.component.virtualmodelspanel.providerOrderForModel', { model: entry.model })} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
                        {order.map((provider, at) => (
                          <span key={provider} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                            <Tag>{provider}</Tag>
                            {order.length > 1
                              ? (
                                <div
                                  role="group"
                                  aria-label={t('console.component.virtualmodelspanel.actionsForProviderInModel', { provider, model: entry.model })}
                                  style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
                                >
                                  <button
                                    className="iconbtn"
                                    type="button"
                                    aria-label={t('console.component.virtualmodelspanel.moveProviderEarlierInModel', { provider, model: entry.model })}
                                    title={t('console.component.virtualmodelspanel.moveProviderEarlier', { provider })}
                                    disabled={at === 0 || !canEdit}
                                    onClick={() => moveProvider(index, at, -1)}
                                  >
                                    <ArrowUp size={13} aria-hidden="true" />
                                  </button>
                                  <button
                                    className="iconbtn"
                                    type="button"
                                    aria-label={t('console.component.virtualmodelspanel.moveProviderLaterInModel', { provider, model: entry.model })}
                                    title={t('console.component.virtualmodelspanel.moveProviderLater', { provider })}
                                    disabled={at === order.length - 1 || !canEdit}
                                    onClick={() => moveProvider(index, at, 1)}
                                  >
                                    <ArrowDown size={13} aria-hidden="true" />
                                  </button>
                                  <button
                                    className="iconbtn"
                                    type="button"
                                    aria-label={t('console.component.virtualmodelspanel.removeProviderFromModel', { provider, model: entry.model })}
                                    title={t('console.component.virtualmodelspanel.removeProvider', { provider })}
                                    disabled={order.length <= 1 || !canEdit}
                                    onClick={() => removeProvider(index, at)}
                                  >
                                    <X size={13} aria-hidden="true" />
                                  </button>
                                </div>
                              )
                              : null}
                          </span>
                        ))}
                      </div>
                      {available.length === 0
                        ? null
                        : (
                          <select
                            className="input"
                            aria-label={t('console.component.virtualmodelspanel.addAProviderToModel', { model: entry.model })}
                            value=""
                            disabled={!canEdit}
                            onChange={event => addProvider(index, event.target.value)}
                            style={{ marginTop: 'var(--afd-s2)' }}
                          >
                            <option value="">{t('console.component.virtualmodelspanel.addAProvider')}</option>
                            {available.map(provider => <option key={provider} value={provider}>{provider}</option>)}
                          </select>
                        )}
                    </td>
                    <td className="actions">
                      <div
                        role="group"
                        aria-label={t('console.component.virtualmodelspanel.memberModelActionsForModel', { model: entry.model })}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
                      >
                        <button
                          className="iconbtn"
                          type="button"
                          aria-label={t('console.component.virtualmodelspanel.moveModelUp', { model: entry.model })}
                          title={t('console.component.virtualmodelspanel.moveModelUp', { model: entry.model })}
                          disabled={!canEdit || index === 0}
                          onClick={() => moveModel(index, -1)}
                        >
                          <ArrowUp size={13} aria-hidden="true" />
                        </button>
                        <button
                          className="iconbtn"
                          type="button"
                          aria-label={t('console.component.virtualmodelspanel.moveModelDown', { model: entry.model })}
                          title={t('console.component.virtualmodelspanel.moveModelDown', { model: entry.model })}
                          disabled={!canEdit || index === entries.length - 1}
                          onClick={() => moveModel(index, 1)}
                        >
                          <ArrowDown size={13} aria-hidden="true" />
                        </button>
                        <button
                          className="iconbtn"
                          type="button"
                          aria-label={t('console.component.virtualmodelspanel.removeModelFromThisVirtualModel', { model: entry.model })}
                          title={entries.length <= 1 ? t('console.component.virtualmodelspanel.aVirtualModelNeedsAtLeastOneModel') : t('console.component.virtualmodelspanel.removeModel', { model: entry.model })}
                          disabled={!canEdit || entries.length <= 1}
                          onClick={() => removeModel(index)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div style={{ marginTop: 'var(--afd-s2)' }}>
            <ModelPicker
              label={t('console.component.virtualmodelspanel.modelToAdd')}
              searchLabel={t('console.component.virtualmodelspanel.searchModelsToAdd')}
              names={modelIds.filter(id => !entries.some(entry => entry.model === id))}
              values={addModels}
              onChange={(models) => { setAddModels(models); setSaved(false) }}
              onAdd={() => {
                setEntries(current => [...current, ...addModels.map(model => ({ model }))])
                setAddModels([])
                setSaved(false)
              }}
              addLabel={t('console.component.virtualmodelspanel.addModelEntry')}
              disabled={!canEdit}
            />
          </div>

          <div className="formgrid" style={{ marginTop: 'var(--afd-s4)' }}>
            <StrategyPicker
              id="virtualModelStrategy"
              value={strategy}
              disabled={!canEdit}
              onChange={(value) => { setStrategy(value); setSaved(false) }}
            />
            <div className="field">
              <span className="u-label" id="virtualModelMaxAttempts-label">maxAttempts</span>
              <input
                className="input"
                id="virtualModelMaxAttempts"
                aria-labelledby="virtualModelMaxAttempts-label"
                type="number"
                min={MAX_ATTEMPTS_MIN}
                max={MAX_ATTEMPTS_MAX}
                value={maxAttempts ?? ''}
                placeholder={t('console.component.virtualmodelspanel.eligiblePairs')}
                disabled={!canEdit}
                onChange={(event) => {
                  maxAttemptsEdited.current = true
                  setSaved(false)
                  const raw = event.target.value
                  setMaxAttempts(raw === '' ? undefined : Math.min(MAX_ATTEMPTS_MAX, Math.max(MAX_ATTEMPTS_MIN, Math.round(Number(raw) || MAX_ATTEMPTS_MIN))))
                }}
              />
              <span className="u-muted">{t('console.component.virtualmodelspanel.minMaxClearTheFieldToOmitItAndUseTheEligiblePairCountCappedAtMax', { min: MAX_ATTEMPTS_MIN, max: MAX_ATTEMPTS_MAX })}</span>
            </div>
            <div className="field">
              <span className="u-label">{t('console.screen.contentsafety.state')}</span>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input type="checkbox" checked={disabled} disabled={!canEdit} onChange={event => { setDisabled(event.target.checked); setSaved(false) }} />
                <span>{t('console.component.virtualmodelspanel.disabledTheEmergencyStop')}</span>
              </label>
            </div>
          </div>

          {!strategyKnown
            ? (
              <Callout variant="danger" role="alert" style={{ marginTop: 'var(--afd-s4)' }}>
                <div className="callout__title">{t('console.component.virtualmodelspanel.saveIsDisabledThePublishedStrategyIsUnknown')}</div>
                {t('console.component.virtualmodelspanel.theRegistryRefusesAnUnknownStrategyRatherThanTreatingItAs')}<span className="u-mono">disabled</span>{t('console.component.virtualmodelspanel.chooseOneOfTheTwoNamedStrategies')}
              </Callout>
            )
            : null}

          {blocksSave
            ? (
              <Callout variant="danger" role="alert" style={{ marginTop: 'var(--afd-s4)' }}>
                <div className="callout__title">{t('console.component.virtualmodelspanel.saveIsDisabledThisEditWouldEmptyAKeyOrAReferencedVirtualModel')}</div>
                {preview.emptyVirtualModels.length > 0
                  ? (
                    <div>
                      {t('console.component.virtualmodelspanel.noPairFromTheVirtualModel')}
                      <span className="u-mono">{preview.emptyVirtualModels.join(', ')}</span>{t('console.component.virtualmodelspanel.theServerRefusesAnEditThatEmptiesAReferencedVirtualModel')}
                    </div>
                  )
                  : null}
                {preview.emptyVirtualModelOperations.length > 0
                  ? <div>{t('console.component.virtualmodelspanel.noOperationFromTheVirtualModel')}<span className="u-mono">{preview.emptyVirtualModelOperations.join(', ')}</span>{t('console.component.virtualmodelspanel.theServerRefusesThisEdit')}</div>
                  : null}
                {preview.emptyModels.length > 0 ? <div>{t('console.component.virtualmodelspanel.noModelAtAll')}<span className="u-mono">{preview.emptyModels.join(', ')}</span>{t('console.component.virtualmodelspanel.refusedWith')}<span className="u-mono">empty_key_models</span>{t('console.component.virtualmodelspanel.empty')}</div> : null}
                {preview.emptyOperations.length > 0 ? <div>{t('console.component.virtualmodelspanel.noOperationAtAll')}<span className="u-mono">{preview.emptyOperations.join(', ')}</span>{t('console.component.virtualmodelspanel.refusedWith')}<span className="u-mono">empty_key_operations</span>{t('console.component.virtualmodelspanel.empty')}</div> : null}
                <div>
                  {t('console.component.virtualmodelspanel.use')}<strong>{t('console.screen.contentsafety.disable')}</strong>{t('console.component.virtualmodelspanel.insteadItKeepsTheKeyRecordsAndRefusesTheVirtualModelAddressAtRequestTime')}
                </div>
              </Callout>
            )
            : null}

          <SectionSpacer />
          <h3 className="region__title" style={{ marginBottom: 'var(--afd-s2)' }}>{t('console.component.virtualmodelspanel.impactOnReferencingKeysCount', { count: referencingKeys })}</h3>
          <KeyImpactTable rows={preview.rows} />
          <p className="u-label" style={{ marginTop: 'var(--afd-s3)' }}>
            {t('console.component.virtualmodelspanel.thePreviewCoversTheKeysTheServerReportsHoldingThisReferenceAKeyHoldingOnlyADirectPairInTheVirtualModelIsNotAReferencingKeyThePairIsACatalogueSnapshotNotAVirtualModelGrantTheServerReChecksEveryKeyOnTheWrite')}
          </p>
        </>
      )}
    </Dialog>
  )
}

/** The per-key impact table: one key per row, ten rows per page. */
function KeyImpactTable({ rows }: { readonly rows: readonly VirtualModelImpactRow[] }): ReactNode {
  const { t } = useUiLocale()
  const { rows: shown, pager } = usePagedRows(rows.map(row => row.keyId).join(','), rows)
  if (rows.length === 0) {
    return <p className="u-label">{t('console.component.virtualmodelspanel.noKeyWouldChangeTheDraftEqualsThePublishedMembership')}</p>
  }
  return (
    <>
      <table className="tbl" aria-label={t('console.screen.virtualModels.title')}>
        <thead>
          <tr>
            <th scope="col">{t('console.screen.keys.key')}</th><th scope="col">{t('console.component.virtualmodelspanel.pairsBefore')}</th><th scope="col">{t('console.component.virtualmodelspanel.pairsAfter')}</th>
            <th scope="col">{t('console.component.virtualmodelspanel.operationsBefore')}</th><th scope="col">{t('console.component.virtualmodelspanel.operationsAfter')}</th><th scope="col">{t('console.component.virtualmodelspanel.droppedDirectRefs')}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map(row => (
            <tr key={row.keyId}>
              <td>
                <span>{row.keyId}</span>
                {row.referencesChanged ? null : <span className="u-label">{t('console.component.virtualmodelspanel.directRefsOnly')}</span>}
              </td>
              <td>
                {row.pairsBefore.length === 0
                  ? <span className="u-muted">{t('console.screen.egress.none')}</span>
                  : <span>{row.pairsBefore.join(', ')}</span>}
              </td>
              <td>
                {row.pairsAfter.length === 0
                  ? <Chip kind="danger">{t('console.screen.egress.none')}</Chip>
                  : <span>{row.pairsAfter.join(', ')}</span>}
              </td>
              <td>
                {row.operationsBefore.length === 0
                  ? <span className="u-muted">{t('console.screen.egress.none')}</span>
                  : <span>{row.operationsBefore.join(', ')}</span>}
              </td>
              <td>
                {row.operationsAfter.length === 0
                  ? <Chip kind="danger">{t('console.screen.egress.none')}</Chip>
                  : <span>{row.operationsAfter.join(', ')}</span>}
              </td>
              <td>
                {row.droppedDirectRefs.length === 0
                  ? <MissingValue />
                  : <span>{row.droppedDirectRefs.join(', ')}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {shown.length > 0 ? pager : null}
    </>
  )
}
