/* SPDX-License-Identifier: Apache-2.0 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Pencil, RotateCcw, Star, Upload } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import {
  ApiError,
  getCatalog,
  getRegistryBundle,
  getRegistryDraft,
  listVirtualModels,
  publishableVirtualModels,
  publishRegistry,
  registryDraftMessage,
  registryDraftToast,
} from '../lib/api.ts'
import type { CatalogModel } from '../lib/api.ts'
import {
  activatePriceSource,
  catalogItemOf,
  listPriceSources,
  publishCatalog,
  readPricingSettings,
  readPriceCatalogDocument,
  readPriceSourceRates,
  saveCatalogDraft,
  settingsOf,
  syncPriceCatalog,
  writePricingSettings,
} from '../lib/pricing-catalog-api.ts'
import { can } from '../lib/manifest.ts'
import { when } from '../lib/format.ts'
import { patchSearch, useScreenSearch } from '../router.tsx'
import type { SearchPatch } from '../router.tsx'
import {
  billingSourceId,
  billingSourceType,
  billingSwitchRatio,
  convert,
  filterItems,
  listChip,
  overviewTiles,
  rateCell,
  rateDate,
  sortItems,
  staleCalculatedCount,
} from '../lib/pricing-catalog.ts'
import type {
  BundleState,
  CatalogDocument,
  CatalogItem,
  CatalogMode,
  Currency,
  EffectivePriceSource,
  PriceList,
  PricingSettings,
  RateField,
  SortKey,
  SourceKind,
  SourceRow,
} from '../lib/pricing-catalog.ts'
import {
  draftFromCatalog,
  draftFromStored,
  validateDraft,
} from '../lib/registry-draft.ts'
import type { DraftRegistry } from '../lib/registry-draft.ts'
import { registryPublishInput } from '../lib/registry-publish.ts'
import { mergeImported, publishableProviders, useProviderWorkspace } from '../lib/provider-workspace.ts'
import type { ProviderRecord } from '../lib/provider-workspace.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { Region } from '../components/ui/Region.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { Chip, PublicationChip, Tag } from '../components/ui/Chip.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { BusyButton } from '../components/ui/BusyButton.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'

/** Whether this control plane can sign the generation a price edit publishes. */
type PublicationState = 'checking' | 'ready' | 'not-configured' | 'unknown'

const DEFAULT_SETTINGS: PricingSettings = {
  currency: 'USD', currencies: ['USD', 'CNY'], baseCurrency: 'USD', source: 'config',
}

/**
 * A source-rate read is an operator gesture, not a background poll. If the
 * source never answers, the editor must fail visibly instead of leaving Update
 * stuck on "…" forever. The abort only ends the browser wait; it never
 * writes a draft.
 */
export const SOURCE_READ_TIMEOUT_MS = 15_000

/**
 * Fixed matrix widths, shared by the table columns and the inline editor grid.
 * Columns five to eight are the four `/1M` prices; the editor leaves the
 * Source type track empty and places its inputs in the same tracks so each left
 * edge sits under its column header. The table is pinned to the exact sum so a
 * fixed layout cannot redistribute the spare width and break that alignment
 * (the region scrolls when narrower). The price tracks are sized for their
 * nowrap sort-header buttons — the two cache labels need the most room so they
 * cannot bleed into the Bundle state header.
 */
export const MATRIX_WIDTHS = [180, 96, 169, 88, 104, 108, 142, 146, 110, 56] as const
const MATRIX_TOTAL = MATRIX_WIDTHS.reduce((sum, width) => sum + width, 0)
const MATRIX_STYLE = {
  width: MATRIX_TOTAL,
  '--pricing-col-model': `${MATRIX_WIDTHS[0]}px`,
  '--pricing-col-source-type': `${MATRIX_WIDTHS[1]}px`,
  '--pricing-col-source': `${MATRIX_WIDTHS[2]}px`,
  '--pricing-col-bills': `${MATRIX_WIDTHS[3]}px`,
  '--pricing-col-input': `${MATRIX_WIDTHS[4]}px`,
  '--pricing-col-output': `${MATRIX_WIDTHS[5]}px`,
  '--pricing-col-cache-read': `${MATRIX_WIDTHS[6]}px`,
  '--pricing-col-cache-write': `${MATRIX_WIDTHS[7]}px`,
} as CSSProperties

/** Order-insensitive JSON for comparing price lists by value, not key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, current: unknown) => (
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)))
      : current
  ))
}

/** One catalog model as a matrix row when no authored price item names it. */
function derivedItemOf(model: CatalogModel, currency: Currency): CatalogItem {
  const pricing = model.pricing
  const effectiveSource: EffectivePriceSource | undefined = model.priceSourceId === undefined ? undefined : {
    id: model.priceSourceId,
    ...(model.priceSource === 'registry' ? { type: 'registry' as const } : {}),
  }
  const hasRate = pricing?.input !== undefined || pricing?.output !== undefined
  const list: PriceList | undefined = hasRate
    ? {
      currency,
      origin: model.priceSource === 'registry' ? 'registry' : 'upstream',
      // `manual` is only the unnamed-list sentinel for an older data plane. A
      // reported owning source is display provenance, not an authored draft.
      sourceId: model.priceSourceId ?? (model.priceSource === 'registry' ? 'manual' : 'upstream'),
      rates: {
        ...(pricing?.input === undefined ? {} : { input: pricing.input }),
        ...(pricing?.output === undefined ? {} : { output: pricing.output }),
        ...(pricing?.cacheRead === undefined ? {} : { cacheRead: pricing.cacheRead }),
        ...(pricing?.cacheWrite === undefined ? {} : { cacheWrite: pricing.cacheWrite }),
      },
    }
    : undefined
  return {
    id: model.id,
    ...(model.sku === undefined ? {} : { sku: model.sku }),
    lists: list === undefined ? {} : { [currency]: list },
    billingCurrency: currency,
    state: model.state === 'drafted' ? 'draft' : 'same',
    ...(effectiveSource === undefined ? {} : { effectiveSource }),
    ...(model.state === undefined ? {} : { bundleState: model.state }),
  }
}

/** How many real numbers a row carries; an empty list is not a price. */
function rateCount(item: CatalogItem): number {
  return Object.values(item.lists)
    .reduce((total, list) => total + (list === undefined ? 0 : Object.keys(list.rates).length), 0)
}

/**
 * Several registry SKUs can share one model id. Index by id keeping a priced
 * row over an empty placeholder, so a source with no lookup result cannot
 * hide the model's authored prices behind a second, empty row.
 */
function indexedById(items: readonly CatalogItem[]): Map<string, CatalogItem> {
  const byId = new Map<string, CatalogItem>()
  for (const item of items) {
    const prior = byId.get(item.id)
    if (prior !== undefined && rateCount(item) === 0 && rateCount(prior) > 0) continue
    byId.set(item.id, item)
  }
  return byId
}

/**
 * The matrix lists the whole inventory, not just the rows that happen to have
 * an authored price. Routing reads the same catalog models, so hiding the ones
 * without an authored item would make the two screens disagree about how many
 * models the deployment has and leave those rows impossible to edit. Authored
 * list provenance wins per model; the derived row fills inventory gaps while
 * runtime effective-source metadata remains independent of either list.
 */
function mergeItems(
  models: readonly CatalogModel[], authored: readonly CatalogItem[], currency: Currency,
): readonly CatalogItem[] {
  const byId = indexedById(authored)
  const rows = models.map(model => {
    const row = byId.get(model.id)
    if (row === undefined) return derivedItemOf(model, currency)
    const fallback = derivedItemOf(model, currency)
    const effectiveSource = fallback.effectiveSource ?? row.effectiveSource
    return {
      ...fallback, ...row,
      ...(effectiveSource === undefined ? {} : { effectiveSource }),
      ...(row.sku === undefined && fallback.sku !== undefined ? { sku: fallback.sku } : {}),
    }
  })
  const known = new Set(models.map(model => model.id))
  for (const item of authored) if (!known.has(item.id)) rows.push(item)
  return rows
}

/**
 * A sync or row save replaces only the rows it names. Every other model keeps
 * its place in the matrix, so a source that prices one model cannot make the
 * rest of the inventory disappear until the next read.
 */
function overlayItems(base: readonly CatalogItem[], local: readonly CatalogItem[]): readonly CatalogItem[] {
  if (local.length === 0) return base
  const byId = indexedById(local)
  const rows = base.map(row => {
    const next = byId.get(row.id)
    if (next === undefined) return row
    const overlaid = rateCount(next) === 0 && rateCount(row) > 0 ? row : next
    return {
      ...overlaid,
      ...(row.effectiveSource === undefined ? {} : { effectiveSource: row.effectiveSource }),
    }
  })
  const known = new Set(base.map(row => row.id))
  for (const item of local) if (!known.has(item.id)) rows.push(item)
  return rows
}

/** Effective source is console-joined metadata, never part of the authored draft. */
function authoredItemOf(item: CatalogItem): CatalogItem {
  const { effectiveSource: _effectiveSource, ...authored } = item
  return authored
}

/** Data columns in the matrix; `edit` is an unlabeled action column. */
const SORT_COLUMNS: readonly { readonly key: SortKey | 'edit'; readonly label: string }[] = [
  { key: 'model', label: 'Model' },
  { key: 'sourceType', label: 'Source type' },
  { key: 'source', label: 'Source' },
  { key: 'bills', label: 'Bills in' },
  { key: 'input', label: 'Read /1M' },
  { key: 'output', label: 'Write /1M' },
  { key: 'cacheRead', label: 'Cache read /1M' },
  { key: 'cacheWrite', label: 'Cache write /1M' },
  { key: 'state', label: 'Bundle state' },
  { key: 'edit', label: '' },
]

/** Every labelled column of the price sources table orders the rows. */
type SourceSortColumn = 'name' | 'currency' | 'type' | 'state' | 'models' | 'prices' | 'lastUpdate'

/**
 * The source inventory in name order, ten rows per page. The pager is drawn
 * even for a short list: a control that appears only after a threshold is a
 * control the operator never learned to look for.
 */
function SourcesTable({ sources, canWrite, onActivate }: {
  readonly sources: readonly SourceRow[]
  readonly canWrite: boolean
  readonly onActivate: (sourceId: string) => void
}): ReactNode {
  const { t } = useUiLocale()
  // The id is the operator-facing name. Opening in name order makes the first
  // page predictable even when the control plane reports a different order.
  const [sort, setSort] = useState<SortState<SourceSortColumn>>({ column: 'name', dir: 'asc' })
  const kindLabel = (source: SourceRow): string => source.kind === 'website'
    ? t('console.screen.pricing.website')
    : source.kind === 'file' ? t('console.screen.pricing.file')
    : source.kind === 'registry' ? t('console.screen.pricing.registry')
    : t('console.screen.pricing.builtIn')
  const sortValue = (source: SourceRow, column: SourceSortColumn): string | number => {
    switch (column) {
      case 'name': return source.id
      case 'currency': return source.currency
      case 'type': return kindLabel(source)
      case 'state': return source.selected ? 0 : 1
      case 'models': return source.models ?? 0
      case 'prices': return source.prices ?? 0
      case 'lastUpdate': return source.lastUpdate ?? ''
    }
  }
  const sorted = useMemo(() => [...sources].sort((left, right) => {
    const a = sortValue(left, sort.column)
    const b = sortValue(right, sort.column)
    const cmp = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))
    return (cmp === 0 ? left.id.localeCompare(right.id) : cmp) * (sort.dir === 'asc' ? 1 : -1)
  }), [sources, sort])
  const { rows, pager } = usePagedRows(sorted.map(source => source.id).join(','), sorted)
  const header = (column: SourceSortColumn, label: string): ReactNode => (
    <SortHeader
      label={label}
      column={column}
      sort={sort}
      onSort={next => setSort(current => toggleSort(current, next))}
      numeric={column === 'models' || column === 'prices'}
    />
  )
  return (
    <>
      <table className="tbl" aria-label={t('console.screen.pricing.priceSources')}>
        <thead><tr>
          {header('name', t('console.screen.pricing.source'))}
          {header('currency', t('console.screen.pricing.currency'))}
          {header('type', t('console.screen.pricing.type'))}
          {header('state', t('console.screen.pricing.state'))}
          {header('models', t('console.screen.pricing.models'))}
          {header('prices', t('console.screen.pricing.prices'))}
          {header('lastUpdate', t('console.screen.pricing.lastUpdate'))}
          <th className="actions" scope="col" />
        </tr></thead>
        <tbody>
          {rows.map(source => (
            <tr key={source.id}>
              <td>{source.id}</td>
              <td>{source.currency}</td>
              <td>{kindLabel(source)}</td>
              <td>{source.selected
                ? <Chip kind="mute" icon={false}>{t('console.screen.pricing.default')}</Chip>
                : <MissingValue />}</td>
              <td className="num">{(source.models ?? 0).toLocaleString('en-US')}</td>
              <td className="num">{(source.prices ?? 0).toLocaleString('en-US')}</td>
              <td>{when(source.lastUpdate)}{source.comment === undefined ? null : <span className="u-label"> {source.comment}</span>}</td>
              <td className="actions">
                {source.selected ? null : (
                  <button
                    className="iconbtn" type="button" disabled={!canWrite}
                    aria-label={t('console.screen.pricing.defaultAction')}
                    title={t('console.screen.pricing.defaultAction')}
                    onClick={() => onActivate(source.id)}
                  ><Star size={13} aria-hidden="true" /></button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {pager}
    </>
  )
}

/**
 * Pricing: four rows — what is priced, where it came from, what the money is
 * worth, and what exactly bills per model.
 *
 * Only one row is editable at a time. Every write lands in a draft; nothing
 * changes what bills until Publish. A mode changes the lens, never storage.
 */
export function Pricing(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const { toast } = useToast()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const search = useScreenSearch()

  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })
  // The saved authoring draft, if this control plane persists one. Membership
  // is seeded from it so Pricing never publishes a catalog snapshot that
  // resurrects a model another screen deleted (see registry-draft.ts).
  const savedDraft = useQuery({
    queryKey: ['registry', 'draft'],
    queryFn: ({ signal }) => getRegistryDraft(signal),
  })
  const settingsQuery = useQuery({ queryKey: ['pricing', 'settings'], queryFn: ({ signal }) => readPricingSettings(signal) })
  const sourcesQuery = useQuery({ queryKey: ['pricing', 'sources'], queryFn: ({ signal }) => listPriceSources(signal) })
  const priceQuery = useQuery({ queryKey: ['pricing', 'catalog'], queryFn: ({ signal }) => readPriceCatalogDocument(signal) })
  const virtualModels = useQuery({ queryKey: ['registry', 'virtual-models'], queryFn: ({ signal }) => listVirtualModels(signal) })
  const workspace = useProviderWorkspace()

  const [publication, setPublication] = useState<PublicationState>('checking')
  const [activeGeneration, setActiveGeneration] = useState<number | null>(null)
  const [draftRegistry, setDraftRegistry] = useState<DraftRegistry | null>(null)
  const [items, setItems] = useState<readonly CatalogItem[] | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [problems, setProblems] = useState<readonly string[] | null>(null)
  const [publishMessage, setPublishMessage] = useState<string | null>(null)
  const [publishing, setPublishing] = useState(false)
  const [reverting, setReverting] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [rateOpen, setRateOpen] = useState(false)
  const [rateText, setRateText] = useState('')
  const [rateProblem, setRateProblem] = useState<string | null>(null)
  const [selectionCallout, setSelectionCallout] = useState<string | null>(null)
  const [dismissedStale, setDismissedStale] = useState(false)
  const seeded = useRef(false)

  const settings = useMemo<PricingSettings>(
    () => (settingsQuery.data === undefined ? DEFAULT_SETTINGS : settingsOf(settingsQuery.data)),
    [settingsQuery.data],
  )

  /** The signed bundle state of each model, joined from the reported catalog. */
  const bundleStates = useMemo(() => {
    const states = new Map<string, BundleState>()
    for (const model of catalog.data?.models ?? []) {
      if (model.state === 'active' || model.state === 'drafted') states.set(model.id, model.state)
    }
    return states
  }, [catalog.data])

  useEffect(() => {
    let cancelled = false
    getRegistryBundle()
      .then(bundle => {
        if (cancelled) return
        setActiveGeneration(bundle.generation)
        setPublication('ready')
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setPublication(error instanceof ApiError && error.code === 'not_configured' ? 'not-configured' : 'unknown')
      })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (seeded.current || catalog.data === undefined || savedDraft.isPending) return
    seeded.current = true
    const saved = savedDraft.data
    setDraftRegistry(saved === null || saved === undefined
      ? draftFromCatalog(catalog.data.models)
      : draftFromStored(saved.models))
    setRateText(settings.exchange === undefined ? '' : String(settings.exchange))
  }, [catalog.data, savedDraft.isPending, savedDraft.data, settings.exchange])

  const effectiveDraft = useMemo<DraftRegistry | null>(
    () => (draftRegistry === null ? null : mergeImported(draftRegistry, workspace.importedModels)),
    [draftRegistry, workspace.importedModels],
  )

  /**
   * Ids the effective draft no longer carries. The catalog and the price
   * document can still name a model whose deletion has not been published, and
   * those rows are read-only here: they bill until a publish, and membership is
   * restored on Routing, which owns it. Before the draft seeds, nothing is
   * deleted — the table is showing the active generation.
   */
  const deletedIds = useMemo<ReadonlySet<string>>(() => {
    if (effectiveDraft === null) return new Set<string>()
    const present = new Set(effectiveDraft.models.map(model => model.id))
    const ids = new Set<string>()
    for (const model of catalog.data?.models ?? []) if (!present.has(model.id)) ids.add(model.id)
    for (const item of priceQuery.data?.items ?? []) if (!present.has(item.id)) ids.add(item.id)
    for (const item of items ?? []) if (!present.has(item.id)) ids.add(item.id)
    return ids
  }, [catalog.data, priceQuery.data, items, effectiveDraft])

  /** The catalog document: one row per model, with authored provenance on top. */
  const document = useMemo<CatalogDocument>(() => {
    const reported = priceQuery.data
    const models = catalog.data?.models ?? []
    const authored = reported?.items?.map(item => {
      const bundleState = deletedIds.has(item.id) ? 'deleted' as const : bundleStates.get(item.id)
      return bundleState === undefined ? item : { ...item, bundleState }
    }) ?? []
    const inventory = mergeItems(models, authored, settings.currency)
    const visible = overlayItems(inventory, items ?? []).map(item => (
      deletedIds.has(item.id) ? { ...item, bundleState: 'deleted' as const } : item
    ))
    return {
      ...(reported?.generation === undefined ? {} : { generation: reported.generation }),
      ...(reported?.source === undefined ? {} : { source: reported.source }),
      ...(reported?.author === undefined ? {} : { author: reported.author }),
      ...(reported?.publishedAt === undefined ? {} : { publishedAt: reported.publishedAt }),
      ...(reported?.digest === undefined ? {} : { digest: reported.digest }),
      items: visible,
      // The tiles describe the registry that stays; a row leaving it is not a
      // configured model, even though its prices are still visible.
      totalModels: visible.filter(item => !deletedIds.has(item.id)).length,
    }
  }, [catalog.data, priceQuery.data, items, settings.currency, bundleStates, deletedIds])
  const canWrite = can(session.capabilities, 'registry:write')
  const tiles = useMemo(() => overviewTiles(document), [document])
  const sources = sourcesQuery.data?.sources ?? []
  const sourceTypeOptions = useMemo(() => [...new Set(document.items
    .map(item => billingSourceType(item, sources))
    .filter((kind): kind is SourceKind => kind !== undefined))], [document.items, sources])
  const sourceOptions = useMemo(() => [...new Set(document.items
    .map(item => billingSourceId(item))
    .filter((id): id is string => id !== undefined))], [document.items])
  const bundleStateOptions = useMemo(() => [...new Set(document.items
    .map(item => item.bundleState)
    .filter((state): state is BundleState => state !== undefined))], [document.items])

  const sort = (search.sort ?? 'model') as SortKey
  const dir = search.dir === 'desc' ? 'desc' : 'asc'
  const mode = (search.mode ?? 'all') as CatalogMode
  const sourceTypeFilter = (search.sourceType ?? 'all') as SourceKind | 'all'
  const sourceFilter = search.source ?? 'all'
  const bundleStateFilter = (search.bundleState ?? 'all') as BundleState | 'all'
  const currencyFilter = (search.currency ?? 'all') as Currency | 'all'
  const query = search.q ?? ''

  const filtered = useMemo(
    () => sortItems(filterItems(document.items, {
      q: query, sourceType: sourceTypeFilter, source: sourceFilter,
      bundleState: bundleStateFilter, currency: currencyFilter, mode,
    }, sources), sort, dir, settings, sources),
    [document.items, query, sourceTypeFilter, sourceFilter, bundleStateFilter, currencyFilter, mode, sort, dir, settings, sources],
  )
  // The signature carries every filter and sort input plus the row count, so a
  // changed query never leaves the operator on an empty page (T3).
  const { rows, pager } = usePagedRows(
    `${sort}:${dir}:${mode}:${query}:${sourceTypeFilter}:${sourceFilter}:${bundleStateFilter}:${currencyFilter}:${filtered.length}`,
    filtered,
  )

  const patch = (next: SearchPatch): void => {
    void navigate(patchSearch('pricing', next))
  }
  const toggleSort = (key: SortKey): void => {
    if (sort === key) patch({ dir: dir === 'asc' ? 'desc' : 'asc' })
    else patch({ sort: key, dir: 'asc' })
  }

  const updateItems = (next: readonly CatalogItem[]): void => {
    setItems(next)
    setProblems(null)
    setPublishMessage(null)
  }

  /** Save one row: the billing pointer and the editor's fields move only here. */
  const saveRow = async (
    item: CatalogItem, _reason: string, bills: Currency, lists: Partial<Record<Currency, PriceList>>,
  ): Promise<void> => {
    const nextItems = document.items.map(existing => existing.id === item.id
      ? {
        ...item, lists, billingCurrency: bills,
        state: 'draft' as const, bundleState: 'drafted' as const,
      }
      : existing)
    updateItems(nextItems)
    setEditing(null)
    setProblems(null)
    try {
      await saveCatalogDraft(nextItems.map(authoredItemOf))
      toast(t('console.screen.pricing.rowSavedAsDraft'), 'ok')
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      toast(t('console.screen.pricing.draftSaveFailedReason', { reason }), 'danger')
    }
  }

  const doSync = async (convert: boolean, overwriteProtected: boolean): Promise<void> => {
    setSyncing(true)
    try {
      const result = await syncPriceCatalog({ convert, overwriteProtected })
      if (result.items !== undefined) {
        // A sync writes the draft, not a signed generation. A row whose prices
        // actually changed shows as `drafted` in Bundle state until Publish.
        const before = new Map(document.items.map(item => [item.id, item]))
        updateItems(result.items.map(raw => {
          const item = catalogItemOf(raw, bundleStates.get(raw.modelId))
          const prior = before.get(raw.modelId)
          // A source with no lookup result returns an empty row for the SKU.
          // It must not replace the model's authored prices or stamp them as
          // a draft just because another SKU of that model was unpriced.
          if (rateCount(item) === 0 && prior !== undefined && rateCount(prior) > 0) return { ...prior }
          // Both sides are console view models here (wire origins and
          // calculated lists are normalised by `catalogItemOf`), so the
          // comparison reflects a real price change, not a shape mismatch.
          const changed = prior === undefined
            ? Object.keys(item.lists).length > 0
            : canonical(prior.lists) !== canonical(item.lists)
              || prior.billingCurrency !== item.billingCurrency
          // A row already drafted — by an earlier sync or a row save — stays
          // drafted until Publish. Re-deriving it from the active catalog on
          // an identical second sync would otherwise flip it back to active.
          const wasDrafted = prior?.bundleState === 'drafted' || prior?.state === 'draft'
          return changed || wasDrafted
            ? { ...item, state: 'draft' as const, bundleState: 'drafted' as const }
            : item
        }))
      }
      if (result.firstPrice !== undefined && result.firstPrice.length > 0) {
        toast(t('console.screen.pricing.firstPriceBillsIn', { models: result.firstPrice.join(', ') }), 'ok')
      } else {
        toast(t('console.screen.pricing.syncFilledTheDraft'), 'ok')
      }
    } catch (error) {
      toast(t('console.screen.pricing.syncFailedReason', { reason: error instanceof Error ? error.message : String(error) }), 'danger')
    } finally {
      setSyncing(false)
    }
  }

  const doActivate = async (sourceId: string): Promise<void> => {
    try {
      const result = await activatePriceSource(sourceId)
      const author = document.source
      if (result.generation !== undefined && author !== undefined && author !== result.sourceId) {
        setSelectionCallout(t('console.screen.pricing.selectionChangedGenerationStillBills', { gen: result.generation, source: author }))
      } else {
        setSelectionCallout(null)
      }
      void queryClient.invalidateQueries({ queryKey: ['pricing', 'sources'] })
      toast(t('console.screen.pricing.sourceActivated', { source: sourceId }), 'ok')
    } catch (error) {
      toast(t('console.screen.pricing.activationFailedReason', { reason: error instanceof Error ? error.message : String(error) }), 'danger')
    }
  }

  const doSaveRate = async (): Promise<void> => {
    const trimmed = rateText.trim()
    const value = Number(trimmed)
    if (trimmed === '' || !Number.isFinite(value) || value <= 0) {
      setRateProblem(t('console.screen.pricing.rateMustBePositiveNumber'))
      return
    }
    setRateProblem(null)
    try {
      await writePricingSettings({ exchange: value })
      void queryClient.invalidateQueries({ queryKey: ['pricing', 'settings'] })
      setRateOpen(false)
      setProblems(null)
      toast(t('console.screen.pricing.rateSavedForNextConversion'), 'ok')
    } catch (error) {
      toast(t('console.screen.pricing.rateSaveFailedReason', { reason: error instanceof Error ? error.message : String(error) }), 'danger')
    }
  }

  const doRevert = async (): Promise<void> => {
    setReverting(true)
    try {
      // Revert is a price gesture: membership is re-read from the saved draft
      // (catalog fallback), never rebuilt from the active generation, or a
      // pending deletion would be silently discarded.
      const [active, refreshed, saved] = await Promise.all([
        getRegistryBundle(),
        queryClient.fetchQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) }),
        queryClient.fetchQuery({ queryKey: ['registry', 'draft'], queryFn: ({ signal }) => getRegistryDraft(signal) }),
      ])
      setDraftRegistry(saved === null ? draftFromCatalog(refreshed.models) : draftFromStored(saved.models))
      setItems(null)
      setActiveGeneration(active.generation)
      setEditing(null)
      setProblems(null)
      setPublishMessage(null)
      setDismissedStale(false)
      toast(t('console.screen.pricing.revertedToActive', { gen: active.generation }))
      if (saved !== null) {
        toast(t('console.screen.pricing.revertedToActiveStagedDraftUnchanged', { saved: saved.savedAt }))
      }
    } catch (error) {
      toast(t('console.screen.pricing.revertFailedReason', { reason: error instanceof Error ? error.message : String(error) }), 'danger')
    } finally {
      setReverting(false)
    }
  }

  const publishDisabled = effectiveDraft === null
    || effectiveDraft.models.length === 0
    || publishing
    || !canWrite
  const staleCount = dismissedStale ? 0 : staleCalculatedCount(document, document.generation)

  const doPublish = async (): Promise<void> => {
    if (effectiveDraft === null || catalog.data === undefined) return
    const found = validateDraft(effectiveDraft)
    if (found.length > 0) {
      setProblems(found.map(problem => `${problem.model} ${problem.field}: ${problem.reason}`))
      setPublishMessage(t('console.screen.pricing.nProblemSCorrectThemBeforePublishing', { n: found.length }))
      return
    }
    setPublishing(true)
    setPublishOpen(false)
    const latency = new Map(catalog.data.models.map(model => [model.id, model.latencyMs]))
    try {
      const result = await publishRegistry(registryPublishInput(
        effectiveDraft,
        providersFor(effectiveDraft, catalog.data, workspace.providers).providers,
        publishableVirtualModels(virtualModels.data?.virtualModels ?? []),
        id => latency.get(id),
      ))
      const staged = result.draft === true
      const version = staged && typeof result.draftVersion === 'number' ? result.draftVersion : undefined
      const refused = result.publishError
      setPublishMessage(refused !== undefined
        ? t('console.screen.pricing.registryGenerationGenSavedButNotPublishedCodeReason', { gen: result.generation, code: refused.code, reason: refused.reason })
        : staged
          ? registryDraftMessage(version)
          : t('console.screen.pricing.registryGenerationGenAcceptedAndSignedByTheControlPlane', { gen: result.generation }))
      if (refused === undefined) {
        // The registry publish is not a price publish: the authored catalog is
        // a separate generation, so report both honestly instead of claiming
        // the matrix moved when only the descriptors did.
        try {
          const status = await publishCatalog()
          const published = t('console.screen.pricing.priceCatalogPublishedGenLoaded', {
            gen: status.activeGeneration,
            loaded: status.loadedGeneration,
          })
          setPublishMessage(current => `${current ?? ''} ${published}`.trim())
          // The local overlay still carries each edited row's `drafted` chip.
          // The authored document is now the active one, so read it back
          // instead of masking the server's provenance and bundle state.
          setItems(null)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          const failed = t('console.screen.pricing.priceCatalogPublishFailedReason', { reason })
          setPublishMessage(current => `${current ?? ''} ${failed}`.trim())
        }
        void queryClient.invalidateQueries({ queryKey: ['settings'] })
        void queryClient.invalidateQueries({ queryKey: ['gateway-bundle'] })
        void queryClient.invalidateQueries({ queryKey: ['registry', 'draft'] })
        // Await both reads: the Bundle state chips join the catalog's model
        // states, so a fire-and-forget refetch leaves them on `drafted`.
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['catalog'] }),
          queryClient.invalidateQueries({ queryKey: ['pricing', 'catalog'] }),
        ])
        setDismissedStale(false)
      }
      toast(staged ? registryDraftToast(version) : t('console.screen.pricing.pricesPublishedAsRegistryGenerationGen', { gen: result.generation }), 'ok')
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      setPublishMessage(t('console.screen.pricing.registryPublishRejectedReason', { reason }))
      toast(t('console.screen.pricing.registryPublishRejectedReason', { reason }), 'danger')
    } finally {
      setPublishing(false)
    }
  }

  const queryFailed = catalog.isError || settingsQuery.isError || sourcesQuery.isError

  return (
    <>
      <ScreenHeading id="pricing" scope={session.scope} />

      {publication === 'not-configured' ? (
        <Callout variant="warn" role="status" style={{ marginBottom: 'var(--afd-s4)' }}>
          <div className="callout__title">{t('console.screen.pricing.registryPublicationIsNotConfigured')}</div>
          {t('console.screen.pricing.theControlPlaneHasNo')} <span className="u-mono">controlPlane.config.signingKey</span>{t('console.screen.pricing.soAPriceEditCannotBecomeASignedGenerationTheTableStillReadsPublishingStaysDisabledUntilASignerIsConfigured')}
        </Callout>
      ) : null}

      {queryFailed ? (
        <StateBlock variant="error" title={t('console.screen.pricing.waitingForTheCatalog')} body={t('console.screen.pricing.thePriceTableSeedsFromTheModelsTheDataPlaneReports')} />
      ) : null}

      {/* Row 1 — Price catalog overview */}
      <Region title={t('console.screen.pricing.priceCatalogOverview')} flush>
        {catalog.isPending || priceQuery.isPending ? (
          <StateBlock variant="loading" title={t('console.component.querystate.readingSubject', { subject: 'the price catalog' })} />
        ) : (
          <>
            <div className="readouts">
              <OverviewTile label={t('console.screen.pricing.modelsPriced')} value={`${tiles.priced} / ${tiles.total}`} sub={`${(tiles.total === 0 ? 0 : (tiles.priced / tiles.total) * 100).toFixed(1)} %`} />
              <OverviewTile label={t('console.screen.pricing.unpriced')} value={String(tiles.unpriced)} />
              <OverviewTile label={t('console.screen.pricing.priceLists')} value={String(tiles.lists)} title={`${tiles.priced} models · ${tiles.lists} lists`} />
              <OverviewTile label={t('console.screen.pricing.draftChanges')} value={`${tiles.changed} changed`} sub={`${tiles.unpriced} unpriced · ${tiles.pins} pins`} />
            </div>
            <p className="u-label table-prompt">
              {sources.length === 0
                ? t('console.screen.pricing.notReported')
                : t('console.screen.pricing.selectedSourceHealth', { source: sources.find(source => source.selected)?.id ?? t('console.screen.pricing.notReported'), health: sources.find(source => source.selected)?.health ?? 'never' })}
            </p>
          </>
        )}
      </Region>

      <SectionSpacer />

      {selectionCallout === null ? null : (
        <Callout variant="warn" role="status" style={{ marginBottom: 'var(--afd-s4)' }}>{selectionCallout}</Callout>
      )}

      {/* Row 2 — Price sources */}
      <Region title={t('console.screen.pricing.priceSources')} flush actions={canWrite ? (
        <button className="btn btn--primary" type="button" onClick={() => setRateOpen(open => !open)}>{t('console.screen.pricing.editRate')}</button>
      ) : undefined}>
        {settings.exchange === undefined ? (
          <p className="u-label table-prompt">{t('console.screen.pricing.noRateSet')} — {t('console.screen.pricing.reportingCurrencyConversionDisabled')}</p>
        ) : (
          <p className="u-label table-prompt">
            {t('console.screen.pricing.exchangeRatePrompt', {
              base: settings.baseCurrency,
              exchange: String(settings.exchange),
              currency: settings.currency,
              date: settings.asOf === undefined ? t('console.screen.pricing.notReported') : rateDate(settings.asOf),
              source: settings.source === 'console' || settings.source === 'manual' ? t('console.screen.pricing.byConsole') : settings.source,
            })}
          </p>
        )}
        {rateOpen ? (
          <div style={{ marginTop: 'var(--afd-s3)' }}>
            <label className="filterbar" style={{ margin: 0 }}>
              <span className="u-label">{t('console.screen.pricing.usdToCnyRate')}</span>
              <input className="input input--short" type="number" min={0} step="0.0001" value={rateText} onChange={event => { setRateText(event.target.value); setRateProblem(null) }} />
            </label>
            {rateProblem === null ? null : <Callout variant="warn" role="status">{rateProblem}</Callout>}
            <p className="u-label">{t('console.screen.pricing.rateChangesNextConversionOnly')}</p>
            <div className="filterbar" style={{ margin: 0 }}>
              <button className="btn btn--primary" type="button" onClick={() => { void doSaveRate() }}>{t('console.common.save')}</button>
              <button className="btn" type="button" onClick={() => { setRateOpen(false); setRateProblem(null) }}>{t('console.common.cancel')}</button>
            </div>
          </div>
        ) : null}
        {sourcesQuery.isPending ? (
          <StateBlock variant="loading" title={t('console.component.querystate.readingSubject', { subject: 'the price sources' })} />
        ) : sources.length === 0 ? (
          <StateBlock variant="empty" title={t('console.screen.pricing.notReported')} />
        ) : (
          <SourcesTable
            sources={sources}
            canWrite={canWrite}
            onActivate={sourceId => { void doActivate(sourceId) }}
          />
        )}
      </Region>

      <SectionSpacer />

      {/* Row 3 — Model prices */}
      <Region title={t('console.screen.pricing.modelPrices')} flush actions={(
        <div className="filterbar" style={{ margin: 0 }}>
          {canWrite ? (
            <>
              <button className="btn btn--primary" type="button" disabled={syncing} title={t('console.screen.pricing.syncAllFillsTheDraft')} onClick={() => { void doSync(false, false) }}>{t('console.screen.pricing.syncAll')}</button>
              <button className="btn" type="button" disabled={syncing} title={t('console.screen.pricing.syncConvertHint')} onClick={() => { void doSync(true, false) }}>{t('console.screen.pricing.syncConvert')}</button>
              <button className="btn" type="button" disabled={syncing} title={t('console.screen.pricing.overwriteProtectedHint')} onClick={() => { void doSync(true, true) }}>{t('console.screen.pricing.overwriteProtected')}</button>
            </>
          ) : null}
          <button className="btn btn--primary" type="button" disabled={reverting || queryFailed} title={t('console.screen.pricing.revertToActiveTitle', { n: activeGeneration ?? '?' })} onClick={() => { void doRevert() }}>
            <RotateCcw size={12} aria-hidden="true" /> {t(reverting ? 'console.screen.pricing.reverting' : 'console.screen.pricing.revert')}
          </button>
          <button
            className="btn btn--primary" type="button" disabled={publishDisabled}
            title={publishDisabled ? t('console.screen.pricing.needsRegistryWrite') : t('console.screen.pricing.publishThesePricesAsTheNextSignedRegistryGeneration')}
            onClick={() => setPublishOpen(true)}
          ><Upload size={12} aria-hidden="true" /> {t('console.screen.pricing.publish')}…</button>
        </div>
      )}>
        {queryState(catalog, { subject: 'the price catalog', capability: 'price:read' }) ?? (
          <>
            <div aria-live="polite">
              {staleCount > 0 ? (
                <Callout variant="warn" role="status" style={{ marginBottom: 'var(--afd-s4)' }}>
                  {t('console.screen.pricing.calculatedListsDeriveFromOlderDocument', { n: staleCount })}{' '}
                  <button className="btn" type="button" onClick={() => { void doSync(true, false) }}>{t('console.screen.pricing.refreshConverted')}</button>{' '}
                  <button className="btn" type="button" onClick={() => setDismissedStale(true)}>{t('console.screen.pricing.dismiss')}</button>
                </Callout>
              ) : null}
              {problems?.map(problem => <Callout key={problem} variant="warn" role="status">{problem}</Callout>)}
              {publishMessage === null ? null : <Callout role="status">{publishMessage}</Callout>}
            </div>

            <p className="u-label table-prompt">{t('console.screen.pricing.matrixPrompt')}</p>
            <p className="u-label table-prompt">{t('console.screen.pricing.syncPrompt')}</p>
            {deletedIds.size === 0 ? null : (
              <p className="u-label table-prompt">
                {t('console.screen.pricing.nModelsPendingDeletionReadOnlyHere', { n: deletedIds.size })}
              </p>
            )}

            <div className="filterbar" style={{ marginBottom: 'var(--afd-s3)' }}>
              <input className="input" type="search" aria-label={t('console.screen.pricing.searchModel')} placeholder={t('console.screen.pricing.searchModel')} value={query} onChange={event => patch({ q: event.target.value.length === 0 ? undefined : event.target.value })} />
              <select className="input" aria-label={t('console.screen.pricing.sourceTypeFilter')} value={sourceTypeFilter} onChange={event => patch({ sourceType: event.target.value === 'all' ? undefined : event.target.value })}>
                <option value="all">{t('console.screen.pricing.allSourceTypes')}</option>
                {sourceTypeOptions.map(kind => <option key={kind} value={kind}>{kind}</option>)}
              </select>
              <select className="input" aria-label={t('console.screen.pricing.source')} value={sourceFilter} onChange={event => patch({ source: event.target.value === 'all' ? undefined : event.target.value })}>
                <option value="all">{t('console.screen.pricing.allSources')}</option>
                {sourceOptions.map(id => <option key={id} value={id}>{id}</option>)}
              </select>
              <select className="input" aria-label={t('console.screen.pricing.bundleState')} value={bundleStateFilter} onChange={event => patch({ bundleState: event.target.value === 'all' ? undefined : event.target.value })}>
                <option value="all">{t('console.screen.pricing.allBundleStates')}</option>
                {bundleStateOptions.map(state => <option key={state} value={state}>{state}</option>)}
              </select>
              <select className="input" aria-label={t('console.screen.pricing.billingCurrency')} value={currencyFilter} onChange={event => patch({ currency: event.target.value === 'all' ? undefined : event.target.value })}>
                <option value="all">{t('console.screen.pricing.allCurrencies')}</option>
                {settings.currencies.map(code => <option key={code} value={code}>{code}</option>)}
              </select>
              {mode === 'reporting' ? <span className="u-label">{settings.currency}</span> : null}
            </div>

            <table className="tbl pricing-matrix" style={MATRIX_STYLE} aria-label={t('console.screen.pricing.modelPrices')}>
              <colgroup>
                {MATRIX_WIDTHS.map((width, index) => <col key={index} style={{ width }} />)}
              </colgroup>
              <thead>
                <tr>
                  {SORT_COLUMNS.map(column => {
                    const numeric = column.key === 'input' || column.key === 'output' || column.key === 'cacheRead' || column.key === 'cacheWrite'
                    const label = column.key === 'state' ? t('console.screen.pricing.bundleState') : column.label
                    return column.key === 'edit'
                      ? <th key={column.key} className="actions" scope="col" />
                      : <SortHeader
                          key={column.key}
                          label={label}
                          column={column.key}
                          sort={sort === column.key ? { column: column.key, dir } : null}
                          onSort={next => toggleSort(next)}
                          numeric={numeric}
                        />
                  })}
                </tr>
              </thead>
              <tbody>
                {rows.map(item => {
                  const open = editing === item.id
                  const deleted = item.bundleState === 'deleted'
                  const sourceType = billingSourceType(item, sources)
                  const sourceId = billingSourceId(item)
                  return (
                    <Fragment key={item.id}>
                      <tr>
                        <td>{item.id}</td>
                        <td>{sourceType === undefined ? <MissingValue /> : <Tag kind="mute">{sourceType}</Tag>}</td>
                        <td>{sourceId ?? <MissingValue />}</td>
                        <td className="num">{item.billingCurrency}</td>
                        {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map(field => {
                          const cell = rateCell(item, field, mode, settings)
                          return <td key={field} className="num"><span title={cell.title}>{cell.text}</span></td>
                        })}
                        <td><PublicationChip {...(item.state === 'stale-source' || item.bundleState === undefined ? {} : { state: item.bundleState })} />{item.state === 'stale-source' ? t('console.screen.pricing.staleSource') : null}</td>
                        <td className="actions">
                          <button
                            className="iconbtn" type="button" disabled={deleted || (editing !== null && !open)}
                            aria-label={t('console.screen.pricing.actionForId', { action: t('console.common.editPrices'), id: item.id })}
                            title={deleted
                              ? t('console.screen.pricing.deletedRowReadOnlyRestoreOnRouting')
                              : t('console.common.editPrices')}
                            onClick={() => { if (!deleted) setEditing(open ? null : item.id) }}
                          >{open ? <Check size={13} aria-hidden="true" /> : <Pencil size={13} aria-hidden="true" />}</button>
                        </td>
                      </tr>
                      {open ? (
                        <tr>
                          <td colSpan={SORT_COLUMNS.length}>
                            <RowEditor
                              item={item} settings={settings} generation={document.generation}
                              sources={sourcesQuery.data?.sources ?? []}
                              onCancel={() => setEditing(null)}
                              onSave={(reason, bills, lists) => saveRow(item, reason, bills, lists)}
                            />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
            {pager}
          </>
        )}
      </Region>

      {publishOpen ? (
        <PublishDialog
          document={document} settings={settings} sources={sources} staleCount={staleCount}
          onCancel={() => setPublishOpen(false)} onConfirm={() => { void doPublish() }}
        />
      ) : null}
    </>
  )
}

/** One overview tile: a plain stat card, styled like the Budgets readouts. */
function OverviewTile({ label, value, sub, title }: {
  readonly label: string
  readonly value: string
  readonly sub?: string
  readonly title?: string
}): ReactNode {
  return (
    <div className="readout" title={title}>
      <div className="readout__label">{label}</div>
      <div className="readout__value">{value}</div>
      {sub === undefined ? null : <div className="readout__delta">{sub}</div>}
    </div>
  )
}

/** The two synthetic entries every currency row's source picker offers. */
const MANUAL_SOURCE = 'manual'
const CALCULATE_SOURCE = 'calculate'
const EDIT_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const

/** Which picker value an already-stored list corresponds to. */
function sourceValueOf(list: PriceList | undefined, ids: readonly string[]): string {
  if (list === undefined || list.origin === 'manual' || list.sourceId === MANUAL_SOURCE) return MANUAL_SOURCE
  if (list.origin === 'calculated') return CALCULATE_SOURCE
  const base = list.sourceId.split('@')[0]?.split(' · ')[0] ?? ''
  return base.length > 0 ? base : MANUAL_SOURCE
}

/**
 * One row's inline editor, in four rows: billing currency, one per-currency
 * source/price block, and the closing actions. Edits stay in the editor until
 * Save; nothing here publishes or bills. A source's numbers are fetched from
 * the source document itself, never invented as a placeholder pin.
 */
function RowEditor({ item, settings, sources, generation, onCancel, onSave }: {
  readonly item: CatalogItem
  readonly settings: PricingSettings
  readonly sources: readonly SourceRow[]
  readonly generation: number | undefined
  readonly onCancel: () => void
  readonly onSave: (reason: string, bills: Currency, lists: Partial<Record<Currency, PriceList>>) => void
}): ReactNode {
  const { t } = useUiLocale()
  const currencies = settings.currencies
  const ids = sources.map(source => source.id)
  const [pick, setPick] = useState<Readonly<Record<Currency, string>>>(() => ({
    CNY: sourceValueOf(item.lists.CNY, ids),
    USD: sourceValueOf(item.lists.USD, ids),
  }))
  // The editor buffers its edits. Nothing reaches the draft — and no row
  // changes bundle state — until Save. Clear can therefore empty the fields
  // without touching the row's drafted/same state.
  const [lists, setLists] = useState<Partial<Record<Currency, PriceList>>>(() => ({ ...item.lists }))
  const [bills, setBills] = useState<Currency>(item.billingCurrency)
  const [reason, setReason] = useState('')
  const [confirmRatio, setConfirmRatio] = useState(false)
  const [busy, setBusy] = useState<Currency | null>(null)
  const [error, setError] = useState<string | null>(null)

  const ratio = bills !== item.billingCurrency
    ? billingSwitchRatio({ ...item, lists }, bills, settings)
    : undefined
  const needsConfirm = ratio !== undefined && (ratio < 0.5 || ratio > 2) && !confirmRatio
  const manualRows = currencies.filter(currency => pick[currency] === MANUAL_SOURCE)

  const withList = (currency: Currency, list: PriceList | undefined): void => {
    setLists(previous => {
      const next = { ...previous }
      if (list === undefined) delete next[currency]
      else next[currency] = list
      return next
    })
  }

  const setRate = (currency: Currency, field: RateField, value: string): void => {
    const parsed = value.trim() === '' ? undefined : Number(value)
    if (parsed !== undefined && (!Number.isFinite(parsed) || parsed < 0)) return
    const rates: Partial<Record<RateField, number>> = { ...lists[currency]?.rates }
    if (parsed === undefined) delete rates[field]
    else rates[field] = parsed
    // A hand-edited list is manual: no upstream version, digest or frozen rate
    // may survive the edit and masquerade as its authority.
    withList(currency, { currency, origin: 'manual', sourceId: MANUAL_SOURCE, rates })
  }

  const rateValue = (currency: Currency, field: RateField): string => {
    const value = lists[currency]?.rates[field]
    return value === undefined ? '' : String(value)
  }

  const otherOf = (currency: Currency): Currency | undefined => currencies.find(entry => entry !== currency)

  const selectSource = (currency: Currency, source: string): void => {
    setPick(previous => ({ ...previous, [currency]: source }))
    setError(null)
    if (source === MANUAL_SOURCE && lists[currency] === undefined) {
      // Opening manual editing materializes an empty list; fields stay blank
      // until an operator types, and Clear can empty it later.
      withList(currency, { currency, origin: 'manual', sourceId: MANUAL_SOURCE, rates: {} })
    }
  }

  const update = (currency: Currency): void => {
    const source = pick[currency]
    setError(null)
    if (source === MANUAL_SOURCE) return // the fields are already editable
    if (source === CALCULATE_SOURCE) {
      const fromCurrency = otherOf(currency)
      const from = fromCurrency === undefined ? undefined : lists[fromCurrency]
      if (from === undefined || settings.exchange === undefined) {
        setError(t('console.screen.pricing.calculateUnavailable'))
        return
      }
      const rates: Partial<Record<RateField, number>> = {}
      for (const field of EDIT_FIELDS) {
        const value = from.rates[field]
        if (value !== undefined) rates[field] = Number(convert(value, fromCurrency!, currency, settings)?.toFixed(4) ?? value)
      }
      const base = from.sourceId.split('@')[0] || settings.source || MANUAL_SOURCE
      withList(currency, {
        currency,
        origin: 'calculated',
        // Keep the upstream id's currency suffix verbatim: the rate belongs in
        // `calculatedFrom`, not in the source label.
        sourceId: `${base}@${fromCurrency}`,
        rates,
        calculatedFrom: {
          from: fromCurrency!,
          rate: settings.exchange,
          asOf: settings.asOf ?? new Date().toISOString(),
          ...(generation === undefined ? {} : { generation }),
        },
      })
      return
    }
    setBusy(currency)
    const controller = new AbortController()
    // Bound the wait here as well as in the transport: a source adapter that
    // ignores `AbortSignal` — or throws before it returns a promise — must not
    // strand Update on "…". The abort still cancels network work; the
    // local deadline guarantees the glyph settles either way.
    let expire: (reason: Error) => void = () => {}
    const deadline = new Promise<never>((_resolve, reject) => { expire = reject })
    const timer = setTimeout(() => {
      controller.abort()
      expire(new Error('source read timed out'))
    }, SOURCE_READ_TIMEOUT_MS)
    const settle = (): void => {
      clearTimeout(timer)
      setBusy(null)
    }
    void Promise.race([
      Promise.resolve().then(() => readPriceSourceRates(source, item.sku ?? item.id, controller.signal)),
      deadline,
    ])
      .then(result => {
        if (result.state === 'unavailable') {
          setError(t('console.screen.pricing.sourceUnavailable', { source }))
          return
        }
        if (result.state === 'unpriced') {
          // The chosen source is still this model's author even when its SKU
          // has no card. Stage an unpriced list so Save persists the source id
          // instead of silently forgetting the operator's selection. Never
          // restamp a list that already carries real rates from another source.
          if (lists[result.currency] === undefined) {
            withList(result.currency, {
              currency: result.currency,
              origin: result.kind ?? 'contract',
              sourceId: result.sourceId,
              rates: {},
            })
          }
          setError(result.candidates === undefined
            ? t('console.screen.pricing.sourceUnpriced', { source, id: item.id })
            : t('console.screen.pricing.sourceUnpricedAmbiguous', {
              source, id: item.id, candidates: result.candidates.join(', '),
            }))
          return
        }
        const rates: Partial<Record<RateField, number>> = {}
        for (const field of EDIT_FIELDS) {
          const value = result.rates?.[field]
          if (value !== undefined) rates[field] = value
        }
        // The numbers belong to the source's currency, never to the row that
        // happened to request them; move that row's picker to the real source.
        setPick(previous => ({ ...previous, [result.currency]: source }))
        withList(result.currency, {
          currency: result.currency,
          origin: result.kind ?? 'contract',
          sourceId: result.sourceId,
          rates,
          ...(result.version === undefined ? {} : { version: result.version }),
          ...(result.digest === undefined ? {} : { digest: result.digest }),
        })
      })
      .catch(() => setError(t(controller.signal.aborted
        ? 'console.screen.pricing.sourceReadTimeout'
        : 'console.screen.pricing.sourceReadFailed', { source })))
      .finally(settle)
  }

  const clear = (): void => {
    // Clear is a local editor gesture: it empties the four fields of every
    // currency currently in manual mode, leaves the other currencies alone and
    // never writes a draft. Save is the only gesture that changes the row.
    setLists(previous => {
      const next = { ...previous }
      for (const currency of manualRows) {
        const list = next[currency]
        if (list !== undefined) next[currency] = { ...list, rates: {} }
      }
      return next
    })
    setError(null)
  }

  const billsPreview = bills === item.billingCurrency ? null : (
    <span>{t('console.screen.pricing.billsInPreview', { from: item.billingCurrency, to: bills })}{' '}{t('console.screen.pricing.recordedRowsStay', { currency: item.billingCurrency })}</span>
  )

  return (
    <div className="region__body price-editor" style={{ padding: 'var(--afd-s3) 0' }}>
      {/* Row 1 — what bills. */}
      <div className="price-editor__bills">
        <span className="u-label">{t('console.screen.pricing.billsIn')}:</span>
        <select
          className="input" aria-label={t('console.screen.pricing.billsInFor', { id: item.id })}
          value={bills} onChange={event => { setBills(event.target.value as Currency); setConfirmRatio(false) }}
        >
          {currencies.map(currency => (
            <option key={currency} value={currency} disabled={lists[currency] === undefined}
              title={lists[currency] === undefined ? t('console.screen.pricing.noListAddFirst') : undefined}>{currency}</option>
          ))}
        </select>
        {billsPreview === null ? null : <span className="u-label">{billsPreview}</span>}
        {needsConfirm ? (
          <label className="price-editor__confirm">
            <input type="checkbox" checked={confirmRatio} onChange={event => setConfirmRatio(event.target.checked)} />
            {t('console.screen.pricing.billingRatioWarning', { ratio: ratio?.toFixed(2) ?? '?' })} {t('console.screen.pricing.iUnderstandContinue')}
          </label>
        ) : null}
      </div>

      {/* Rows 2 and 3 — a source picker and four fields in the same grid
          tracks as the Read/Write/Cache-read/Cache-write columns above. The
          headers name the unit, so the inputs carry no visible label. */}
      {currencies.map(currency => {
        const source = pick[currency]
        const fromCurrency = otherOf(currency)
        const canCalculate = fromCurrency !== undefined
          && lists[fromCurrency] !== undefined
          && settings.exchange !== undefined
        return (
          <div className="price-editor__row" key={currency}>
            <span className="price-editor__currency u-label">{currency}</span>
            {/* The Source type column has no editor control; keep its grid track. */}
            <span aria-hidden="true" />
            <select
              className="input" aria-label={t('console.screen.pricing.sourceFor', { currency })}
              value={source} disabled={busy === currency}
              onChange={event => selectSource(currency, event.target.value)}
            >
              <option value={MANUAL_SOURCE}>* {t('console.screen.pricing.manualSource')}</option>
              <option value={CALCULATE_SOURCE} disabled={!canCalculate} title={canCalculate ? undefined : t('console.screen.pricing.calculateUnavailable')}>
                * {t('console.screen.pricing.calculateSource')}
              </option>
              {/* A source only authors lists in its declared currency; pulling
                  its USD numbers into a CNY row would invent a price. */}
              {sources.filter(entry => entry.currency === currency).map(entry => (
                <option key={entry.id} value={entry.id}>{entry.id} ({entry.currency})</option>
              ))}
            </select>
            <BusyButton
              className="btn btn--primary" type="button" busy={busy === currency}
              busyLabel={t('console.common.working')}
              disabled={source === CALCULATE_SOURCE && !canCalculate}
              onClick={() => update(currency)}
            >{t('console.screen.pricing.update')}</BusyButton>
            {EDIT_FIELDS.map(field => (
              <input
                key={field} className="input input--short" type="number" min={0} step="0.0001"
                aria-label={`${field} ${currency} for ${item.id}`}
                value={rateValue(currency, field)} disabled={source !== MANUAL_SOURCE}
                onChange={event => setRate(currency, field, event.target.value)}
              />
            ))}
          </div>
        )
      })}
      {error === null ? null : <p className="u-label" role="alert">{error}</p>}

      {/* Row 4 — the reason gate and the closing actions. */}
      <div className="price-editor__actions">
        {manualRows.length === 0 ? null : (
          <label className="field">
            <span>{t('console.screen.pricing.reason')}</span>
            <input className="input" aria-label={t('console.screen.pricing.reason')} value={reason} onChange={event => setReason(event.target.value)} />
          </label>
        )}
        <button className="btn btn--primary" type="button" disabled={needsConfirm || busy !== null} onClick={() => onSave(reason, bills, lists)}>{t('console.common.save')}</button>
        <button className="btn" type="button" onClick={onCancel}>{t('console.common.cancel')}</button>
        <button className="btn" type="button" disabled={manualRows.length === 0} onClick={clear}>{t('console.screen.pricing.remove')}</button>
      </div>
    </div>
  )
}

/** The publish decision point: the whole diff, with warnings above confirm. */
function PublishDialog({ document, settings, sources, staleCount, onCancel, onConfirm }: {
  readonly document: CatalogDocument
  readonly settings: PricingSettings
  readonly sources: readonly SourceRow[]
  readonly staleCount: number
  readonly onCancel: () => void
  readonly onConfirm: () => void
}): ReactNode {
  const { t } = useUiLocale()
  const changed = document.items.filter(item => item.state === 'draft')
  return (
    <Dialog
      open
      onClose={onCancel}
      title={t('console.screen.pricing.publishPrices')}
      footer={
        <>
          <button className="btn btn--primary" type="button" onClick={onConfirm}>{t('console.screen.pricing.applyNow')}</button>
          <button className="btn" type="button" onClick={onCancel}>{t('console.common.cancel')}</button>
        </>
      }
    >
      {staleCount > 0 ? <Callout variant="warn" role="status">{t('console.screen.pricing.calculatedListsDeriveFromOlderDocument', { n: staleCount })}</Callout> : null}
      {changed.length > 0 ? (
        <p className="u-label">{t('console.screen.pricing.nModelPricesChanged', { n: changed.length })}</p>
      ) : null}
      <table className="tbl" aria-label={t('console.screen.pricing.publishPrices')}>
        <thead><tr>
          <th scope="col">{t('console.screen.pricing.publishChangedModel')}</th>
          <th scope="col">{t('console.screen.pricing.sourceTypeFilter')}</th>
          <th scope="col">{t('console.screen.pricing.source')}</th>
          <th scope="col">{t('console.screen.pricing.billsIn')}</th>
        </tr></thead>
        <tbody>
          {changed.map(item => {
            const list = item.lists[item.billingCurrency]
            const chip = list === undefined ? undefined : listChip(item, list)
            const rate = rateCell(item, 'input', 'billing', settings).text
            return (
              <tr key={item.id}>
                <td title={item.sku}>{item.id}</td>
                <td>{billingSourceType(item, sources) ?? <MissingValue />}</td>
                <td title={chip === undefined ? rate : `${chip.title} · ${rate}`}>{billingSourceId(item) ?? <MissingValue />}</td>
                <td>{item.billingCurrency}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {changed.length === 0 ? <p className="u-label">{t('console.screen.pricing.noChanges')}</p> : null}
    </Dialog>
  )
}

/* ── legacy publish helpers: a price publish still sends a complete registry ── */

function providersFor(
  draft: DraftRegistry,
  snapshot: CatalogSnapshot,
  known: readonly ProviderRecord[],
): { readonly providers: readonly RegistryPublishProvider[]; readonly missing: readonly string[] } {
  const reported = new Map((snapshot.providers ?? []).map(provider => [provider.id, provider]))
  const facts = new Map<string, { readonly baseUrl: string; readonly credentialRef: string; readonly region?: string }>()
  for (const provider of publishableProviders(known, draft)) {
    facts.set(provider.id, { baseUrl: provider.baseUrl, credentialRef: provider.credentialRef, ...(provider.region !== undefined ? { region: provider.region } : {}) })
  }
  for (const model of draft.models) {
    for (const target of model.targets) {
      if (target.provider.length === 0 || facts.has(target.provider)) continue
      const provider = reported.get(target.provider)
      facts.set(target.provider, { baseUrl: provider?.baseUrl?.trim() ?? '', credentialRef: provider?.credentialRef?.trim() ?? '' })
    }
  }
  const providers: RegistryPublishProvider[] = []
  const missing: string[] = []
  for (const [id, value] of facts) {
    const baseUrl = value.baseUrl.trim()
    const credentialRef = value.credentialRef.trim()
    if (baseUrl.length === 0 || credentialRef.length === 0) { missing.push(id); continue }
    const reportedProvider = reported.get(id)
    const region = value.region ?? reportedProvider?.region
    providers.push({ id, protocol: 'openai', baseUrl, credentialRef, ...(region !== undefined ? { region } : {}) })
  }
  return { providers, missing }
}

