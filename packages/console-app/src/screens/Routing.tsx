/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { translateValue } from '../lib/translate.ts'
import type { ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleCheck, Pencil, Plus, Trash2, Undo2, Upload } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import type { Translate } from '../lib/translate.ts'
import { can } from '../lib/manifest.ts'
import { when } from '../lib/format.ts'
import {
  ApiError,
  getCatalog,
  getRegistryBundle,
  getRegistryDraft,
  listKeys,
  listVirtualModels,
  publishableVirtualModels,
  publishRegistry,
  registryDraftMessage,
  registryDraftToast,
  saveRegistryDraft,
} from '../lib/api.ts'
import type { CatalogModel } from '../lib/api.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { SortHeader, toggleSort } from '../components/ui/SortHeader.tsx'
import type { SortState } from '../components/ui/SortHeader.tsx'
import { NEW_PROVIDER_ID, ProviderDialog } from '../components/registry/ProviderDialog.tsx'
import { ModelDialog } from '../components/registry/ModelDialog.tsx'
import {
  REGISTRY_CAPABILITIES,
  addModel,
  deleteModel,
  draftFromCatalog,
  draftFromStored,
  pendingDeletions as pendingDeletionModels,
  validateDraft,
} from '../lib/registry-draft.ts'
import type { DraftModel, DraftProblem, DraftRegistry, RegistryCapability, RegistryHealthState } from '../lib/registry-draft.ts'
import { registryPublishInput } from '../lib/registry-publish.ts'
import { mergeImported, protocolLabel, publishableProviders, removeImportedModel, seed as seedWorkspace, useProviderWorkspace } from '../lib/provider-workspace.ts'
import type { ProviderRecord } from '../lib/provider-workspace.ts'
import { Callout } from '../components/ui/Callout.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip, PublicationChip, Tag } from '../components/ui/Chip.tsx'
import { Dialog } from '../components/ui/Dialog.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { useToast } from '../components/ui/Toast.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'

/** The publish outcome: a legacy generation, or a staged bundle draft. */
interface PublishNotice {
  readonly accepted: boolean
  readonly text: string
  /** Present only when the publish staged a draft instead of applying live. */
  readonly draft?: { readonly version: number | undefined }
}

/**
 * Routing: the data plane's effective model registry, and a **draft** editor.
 *
 * The read half is the catalog the data plane reported. The edit half is a
 * local draft published through the authenticated control-plane registry
 * endpoint. The endpoint signs it; this screen never handles signing material
 * and never posts to `POST /admin/catalog` (the data plane's report). The
 * catalog's provider facts seed the endpoint and credential-reference fields,
 * so an untouched draft validates as the registry it was loaded from.
 */
export function Routing(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const { toast } = useToast()
  const queryClient = useQueryClient()
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })
  // The saved authoring draft, if this control plane persists one. It is read
  // before the catalog seeds the editor so a reload keeps the operator's edits
  // (and their per-model update times) instead of reverting to the catalog.
  const savedDraft = useQuery({
    queryKey: ['registry', 'draft'],
    queryFn: ({ signal }) => getRegistryDraft(signal),
  })
  const virtualModels = useQuery({ queryKey: ['registry', 'virtual-models'], queryFn: ({ signal }) => listVirtualModels(signal) })
  // Deletion is refused when a model is still referenced; the key list is the
  // only place a direct-key reference is visible (behind key:read).
  const keys = useQuery({
    queryKey: ['keys'], queryFn: ({ signal }) => listKeys(signal),
    enabled: can(session.capabilities, 'key:read'),
  })
  const workspace = useProviderWorkspace()
  const providers = workspace.providers
  const [draft, setDraft] = useState<DraftRegistry | null>(null)
  const [problems, setProblems] = useState<readonly DraftProblem[] | null>(null)
  const [adding, setAdding] = useState(false)
  const [providerDialogId, setProviderDialogId] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ readonly modelId: string; readonly targetIndex: number } | null>(null)
  const [modelFacts, setModelFacts] = useState<Record<string, { pricing?: CatalogModel['pricing']; latencyMs?: number }>>({})
  const [publishing, setPublishing] = useState(false)
  const [publishMessage, setPublishMessage] = useState<PublishNotice | null>(null)
  const [publication, setPublication] = useState<'checking' | 'ready' | 'not-configured' | 'unknown'>('checking')
  const seeded = useRef(false)
  // Saves are serialized by the server's last-write-wins; the sequence only
  // stops an out-of-order response from overwriting a newer time in the table.
  const saveSeq = useRef(0)
  const persistenceWarned = useRef(false)

  // Model ids touched in this session; their bundle state reads "drafted"
  // until a publish (or a reset) reconciles them with the catalog.
  const [dirtyIds, setDirtyIds] = useState<ReadonlySet<string>>(new Set())
  // When the operator last touched a model this session; the catalog's own
  // generation time is the baseline for untouched rows.
  const [editedAt, setEditedAt] = useState<ReadonlyMap<string, string>>(new Map())

  // The store is the one home for provider facts and imported models, shared
  // with the nested detail route. Models imported there join this draft for
  // validation and publication but are never written to the server until the
  // operator presses Publish here.
  const effectiveDraft = useMemo<DraftRegistry | null>(
    () => (draft === null ? null : mergeImported(draft, workspace.importedModels)),
    [draft, workspace.importedModels],
  )
  // A deletion only takes effect at the next publish: the model is gone from
  // the draft but still in the active generation the catalog reports. Keep it
  // renderable (and restorable) instead of letting the row vanish silently.
  const pendingDeletions = useMemo<readonly DraftModel[]>(
    () => pendingDeletionModels(catalog.data?.models ?? [], effectiveDraft),
    [catalog.data, effectiveDraft],
  )
  const publishedProviders = useMemo(
    () => (effectiveDraft === null ? [] : publishableProviders(providers, effectiveDraft)),
    [providers, effectiveDraft],
  )
  // The workspace holds editable provider facts; the catalog carries the
  // publication state for the same id.
  const providerStates = useMemo(
    () => new Map((catalog.data?.providers ?? []).map(provider => [provider.id, provider.state])),
    [catalog.data],
  )

  // A draft can be validated locally, but only a control plane with a registry
  // signer can publish one. Probe the bundle once so the screen neither offers
  // a Publish that must answer 501 nor hides a working one.
  useEffect(() => {
    let cancelled = false
    getRegistryBundle()
      .then(() => { if (!cancelled) setPublication('ready') })
      .catch((error: unknown) => {
        if (cancelled) return
        setPublication(error instanceof ApiError && error.code === 'not_configured' ? 'not-configured' : 'unknown')
      })
    return () => { cancelled = true }
  }, [])

  // The draft starts as the operator's saved working copy, or a copy of what
  // the data plane reported. It seeds once, after both reads settle, so a
  // background refetch cannot overwrite an operator's edits.
  useEffect(() => {
    if (seeded.current || catalog.data === undefined || savedDraft.isPending) return
    seeded.current = true
    const saved = savedDraft.data
    if (saved !== null && saved !== undefined) {
      const stored = draftFromStored(saved.models)
      setDraft(stored)
      // A model whose saved time differs from the published one is an edit
      // waiting to be published; untouched models keep reading `active`.
      const published = new Map(catalog.data.models.map(model => [model.id, model.updatedAt]))
      const dirty = new Set<string>()
      const times = new Map<string, string>()
      for (const model of stored.models) {
        const at = saved.updatedAt[model.id]
        if (published.get(model.id) === undefined || at !== published.get(model.id)) {
          dirty.add(model.id)
          if (at !== undefined) times.set(model.id, at)
        }
      }
      setDirtyIds(dirty)
      setEditedAt(times)
    } else {
      setDraft(draftFromCatalog(catalog.data.models))
    }
    setModelFacts(Object.fromEntries(catalog.data.models.map(model => [model.id, {
      ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
      ...(model.latencyMs !== undefined ? { latencyMs: model.latencyMs } : {}),
    }])))
  }, [catalog.data, savedDraft.isPending, savedDraft.data])

  // Seed once per reported provider; a refetch must not overwrite an operator
  // edit made here or on the detail route (see provider-workspace.ts).
  useEffect(() => {
    if (catalog.data === undefined) return
    seedWorkspace(catalog.data)
  }, [catalog.data])

  const update = (next: DraftRegistry): void => {
    // Every model-level operation is a bundle change: mark the touched ids so
    // their Bundle state reads "drafted" until a publish reconciles them.
    const previous = effectiveDraft
    const changed = next.models
      .filter((model) => {
        const before = previous?.models.find(entry => entry.id === model.id)
        return before === undefined || JSON.stringify(before) !== JSON.stringify(model)
      })
      .map(model => model.id)
    if (changed.length > 0) {
      setDirtyIds(current => new Set([...current, ...changed]))
      const now = new Date().toISOString()
      setEditedAt(current => {
        const next = new Map(current)
        for (const id of changed) next.set(id, now)
        return next
      })
    }
    setDraft(next)
    setProblems(null)
    setPublishMessage(null)
    // Persist the working copy so a reload keeps this edit and its update time.
    // The local draft is already applied: a failed save is reported, never
    // allowed to roll the table back (the operator can publish or retry).
    const seq = ++saveSeq.current
    void saveRegistryDraft({ models: next.models, changed })
      .then((snapshot) => {
        if (seq !== saveSeq.current) return
        setEditedAt(current => {
          const merged = new Map(current)
          for (const id of changed) {
            const at = snapshot.updatedAt[id]
            if (at !== undefined) merged.set(id, at)
          }
          return merged
        })
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && (error.code === 'not_configured' || error.status === 404)) {
          if (persistenceWarned.current) return
          persistenceWarned.current = true
          toast(t('console.screen.routing.draftPersistenceIsNotConfiguredOnThisControlPlaneEditsStayInThisBrowserSession'), 'warn')
          return
        }
        toast(t('console.screen.routing.draftNotSavedReason', { reason: error instanceof Error ? error.message : String(error) }), 'danger')
      })
  }

  /** The bundle state a draft row displays: touched ids are drafted; others read the catalog. */
  const bundleStateOf = (model: DraftModel): string | undefined => {
    if (dirtyIds.has(model.id)) return 'drafted'
    // Added/imported models are not in the active catalog yet: they are drafts.
    const catalogModel = catalog.data?.models.find(entry => entry.id === model.id)
    return catalogModel === undefined ? 'drafted' : catalogModel.state
  }

  /** The time the row last changed: the local edit, or the catalog generation. */
  const updatedOf = (model: DraftModel): string | undefined => {
    const edited = editedAt.get(model.id)
    if (edited !== undefined) return edited
    // The server persists a per-model time. Do not fall back to the catalog's
    // generation time: that is the price snapshot's timestamp, not this model's,
    // and showing it made a reload look like the edit never persisted.
    return catalog.data?.models.find(entry => entry.id === model.id)?.updatedAt
  }

  /** Remove a model unless a key or a virtual model still references it. */
  const removeModel = (model: DraftModel): void => {
    if (effectiveDraft === null) return
    // A key grant names the logical address `<provider>/<model id>`, not the
    // upstream model id a target may carry.
    const pairs = model.targets.map(target => `${target.provider}/${model.id}`)
    const keyRefs = (keys.data ?? []).filter(key => (key.models ?? []).some(ref => pairs.includes(ref)))
    const vms = (virtualModels.data?.virtualModels ?? []).filter(vm => vm.models.some(entry => entry.model === model.id))
    const reasons: string[] = []
    if (keyRefs.length > 0) reasons.push(t('console.screen.routing.nApiKeyS', { n: keyRefs.length }))
    if (vms.length > 0) reasons.push(t('console.screen.routing.virtualModelSIds', { ids: vms.map(vm => vm.id).join(', ') }))
    if (reasons.length > 0) {
      toast(t('console.screen.routing.cannotDeleteIdItIsReferencedByReasonsRemoveThoseReferencesFirst', { id: model.id, reasons: reasons.join(' and ') }), 'danger')
      return
    }
    update(deleteModel(effectiveDraft, model.id))
    // An imported copy lives in the shared workspace too; drop both or the
    // merge puts it straight back.
    removeImportedModel(model.id)
    toast(t('console.screen.routing.modelIdRemovedFromTheDraftPublishToApply', { id: model.id }), 'ok')
  }

  /** Undo a pending deletion: put the catalog's descriptor back in the draft. */
  const restoreModel = (model: DraftModel): void => {
    if (effectiveDraft === null || effectiveDraft.models.some(entry => entry.id === model.id)) return
    update(addModel(effectiveDraft, model))
    toast(t('console.screen.routing.modelIdRestoredToTheDraftPublishToApply', { id: model.id }), 'ok')
  }

  // Validate/Publish do something only when the draft differs from the active
  // bundle: a drafted/added/imported model, a deletion, or a provider edit.
  const draftModels = effectiveDraft?.models.filter(model => bundleStateOf(model) === 'drafted') ?? []
  const providerChanged = providers.some((provider) => {
    // `providers` is optional on the catalog: it is absent on a data plane
    // that predates the field, which is a "not reported" state, not a reason
    // to throw out of render.
    const reported = (catalog.data?.providers ?? []).find(entry => entry.id === provider.id)
    return reported === undefined
      || (reported.protocol ?? 'openai') !== (provider.protocol ?? 'openai')
      || (reported.baseUrl ?? '') !== provider.baseUrl
      || (reported.credentialRef ?? '') !== provider.credentialRef
  })
  const hasDraftChanges = draftModels.length > 0 || pendingDeletions.length > 0 || providerChanged

  const check = (): void => {
    if (effectiveDraft === null) return
    if (!hasDraftChanges) {
      toast(t('console.screen.routing.nothingToValidateNoModelIsInTheDraftState'), 'ok')
      return
    }
    const found = [...validateDraft(effectiveDraft), ...providerProblems(publishedProviders, t)]
    setProblems(found)
    toast(found.length === 0 ? t('console.screen.routing.theDraftWouldInstall') : t('console.screen.routing.nProblemSSeeTheValidationPanel', { n: found.length }), found.length === 0 ? 'ok' : 'danger')
  }

  const publish = async (): Promise<void> => {
    if (effectiveDraft === null) return
    if (!hasDraftChanges) {
      toast(t('console.screen.routing.nothingToPublishNoModelIsInTheDraftState'), 'ok')
      return
    }
    const found = [...validateDraft(effectiveDraft), ...providerProblems(publishedProviders, t)]
    setProblems(found)
    setPublishMessage(null)
    if (found.length > 0) {
      setPublishMessage({ accepted: false, text: t('console.screen.routing.notPublishedSubjectFieldReason', {
        subject: found[0] === undefined ? t('console.screen.routing.provider') : problemName(found[0], t),
        field: found[0]?.field ?? '',
        reason: found[0]?.reason ?? t('console.screen.routing.validationFailed'),
      }) })
      toast(t('console.screen.pricing.nProblemSCorrectThemBeforePublishing', { n: found.length }), 'danger')
      return
    }

    setPublishing(true)
    try {
      const result = await publishRegistry(registryPublishInput(
        effectiveDraft,
        // Every known provider is published, not only the ones a model target
        // happens to reference — a new provider exists before its first model.
        publishedProviders.map(provider => ({
          id: provider.id,
          protocol: 'openai',
          baseUrl: provider.baseUrl.trim(),
          credentialRef: provider.credentialRef.trim(),
          ...(provider.region !== undefined ? { region: provider.region } : {}),
        })),
        // A publish replaces the whole generation: read the current virtual
        // models back into the candidate so a model edit cannot clear them.
        publishableVirtualModels(virtualModels.data?.virtualModels ?? []),
        id => modelFacts[id]?.latencyMs,
      ))
      // A bundle-configured publish stages a draft for the Gateway bundle
      // config screen; it is not live until an operator activates it. Legacy
      // responses still carry the accepted-and-signed generation wording.
      const staged = result.draft === true
      const version = staged && typeof result.draftVersion === 'number' ? result.draftVersion : undefined
      const autoPublished = result.published === true
      const refused = result.publishError
      setPublishMessage({
        accepted: refused === undefined,
        text: refused !== undefined
          ? t('console.screen.pricing.registryGenerationGenSavedButNotPublishedCodeReason', { gen: result.generation, code: refused.code, reason: refused.reason })
          : autoPublished
            ? t('console.screen.pricing.registryPublishedAsBundleVVStrictVersionModeIsOff', { v: result.activeVersion ?? '?' })
            : staged
              ? registryDraftMessage(version)
              : t('console.screen.pricing.registryGenerationGenAcceptedAndSignedByTheControlPlane', { gen: result.generation }),
        ...(staged ? { draft: { version } } : {}),
      })
      // A live publish reconciles the rows with the catalog; a staged draft
      // stays "drafted" until it is activated.
      if (refused === undefined && !staged) {
        setDirtyIds(new Set())
        // The server has stamped the changed models; read that value back
        // instead of continuing to show the session edit time.
        setEditedAt(new Map())
      }
      // A live publish changes the catalog the Bundle state reads from.
      if (refused === undefined) {
        void queryClient.invalidateQueries({ queryKey: ['catalog'] })
        // The server drops the authoring draft once the generation is stored.
        void queryClient.invalidateQueries({ queryKey: ['registry', 'draft'] })
      }
      if (refused !== undefined) toast(t('console.screen.routing.registrySavedButNotPublishedReason', { reason: refused.reason }), 'danger')
      else toast(autoPublished
        ? t('console.screen.routing.registryPublishedAsBundleVV', { v: result.activeVersion ?? '?' })
        : staged
          ? registryDraftToast(version)
          : t('console.screen.routing.registryGenerationGenPublished', { gen: result.generation }), 'ok')
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      setPublishMessage({ accepted: false, text: t('console.screen.pricing.registryPublishRejectedReason', { reason }) })
      toast(t('console.screen.pricing.registryPublishRejectedReason', { reason }), 'danger')
    } finally {
      setPublishing(false)
    }
  }

  return (
    <>
      {/*
        The rail names this screen, so there is no visible title header. The
        level-1 heading stays for assistive tech (and the CDP sweep), and a
        delegated admin keeps the scope marker that lived in that header.
      */}
      <ScreenHeading id="routing" scope={session.scope} />

      {publication === 'not-configured'
        ? (
          <Callout variant="warn" role="status" style={{ marginBottom: 'var(--afd-s4)' }}>
            <div className="callout__title">{t('console.screen.pricing.registryPublicationIsNotConfigured')}</div>
            {t('console.screen.pricing.theControlPlaneHasNo')} <span className="u-mono">controlPlane.registry.signingKey</span>{t('console.screen.routing.soThisDeploymentCannotSignARegistryGenerationTheDraftBelowCanStillBeValidatedPublishingNeedsASigner')}
          </Callout>
        )
        : null}

      <div className="stack">
        <Region
          title={t('console.screen.routing.modelProviders')}
          flush
          actions={<button className="btn btn--primary" type="button" onClick={() => setProviderDialogId(NEW_PROVIDER_ID)}><Plus size={12} aria-hidden="true" /> {t('console.screen.routing.addProvider')}</button>}
        >
          <ProviderTable
            providers={providers}
            draft={effectiveDraft}
            states={providerStates}
            onEdit={providerId => setProviderDialogId(providerId)}
          />
        </Region>

        <Region
          title={t('console.screen.keys.directModels')}
          flush
          actions={(
            <div className="filterbar" style={{ margin: 0 }}>
              <button className="btn btn--primary" type="button" disabled={effectiveDraft === null} onClick={() => setAdding(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.routing.addModel')}</button>
              <button className="btn btn--primary" type="button" disabled={effectiveDraft === null} onClick={check}><CircleCheck size={12} aria-hidden="true" /> {t('console.screen.routing.validateDraft')}</button>
              <button
                className="btn btn--primary"
                type="button"
                disabled={effectiveDraft === null || publishing || publication === 'not-configured'}
                title={publication === 'not-configured' ? t('console.screen.pricing.configureControlplaneRegistrySigningkeyToPublishASignedGeneration') : undefined}
                onClick={() => { void publish() }}
              ><Upload size={12} aria-hidden="true" /><span>{publishing ? t('console.screen.pricing.publishing') : t('console.screen.routing.publish')}</span></button>
            </div>
          )}
        >
          {effectiveDraft === null
            ? <StateBlock variant="empty" title={t('console.screen.pricing.waitingForTheCatalog')} body={t('console.screen.routing.theDraftSeedsFromTheCatalogTheDataPlaneReports')} />
            : effectiveDraft.models.length === 0 && pendingDeletions.length === 0
              ? <StateBlock variant="empty" title={t('console.screen.routing.theDraftHasNoModels')} body={t('console.screen.routing.addAModelOrWaitForTheDataPlaneToReportOne')} action={<button className="btn btn--primary" type="button" onClick={() => setAdding(true)}><Plus size={12} aria-hidden="true" /> {t('console.screen.routing.addModel')}</button>} />
              : (
                <>
                  <p className="u-label table-prompt">{t('console.screen.routing.modelsAreEditedInTheDraftAndPublishedInOneSignedGeneration')}</p>
                  {pendingDeletions.length > 0
                    ? <p className="u-label table-prompt">{t('console.screen.routing.rowsWithBundleStateDeletedAreStillInTheActiveBundleAndAreRemovedAtTheNextPublish')}</p>
                    : null}
                  <DraftTable draft={effectiveDraft} deleted={pendingDeletions} onEdit={setEditing} onDelete={removeModel} onRestore={restoreModel} stateOf={bundleStateOf} updatedOf={updatedOf} />
                </>
              )}
          {publishMessage !== null
            ? publishMessage.draft !== undefined
              ? (
                <Callout variant="ok" role="status" title={publishMessage.text}>
                  {t('console.screen.pricing.theChangeIsNotLiveYetValidateAndActivateThisDraftToApplyIt')}
                </Callout>
              )
              : <Callout variant={publishMessage.accepted ? 'ok' : 'warn'} role="status">{publishMessage.text}</Callout>
            : null}
          <div aria-live="polite">
            {problems === null
              ? null
              : problems.length === 0
                ? <StateBlock variant="empty" title={t('console.screen.routing.theDraftWouldInstall')} body={t('console.screen.routing.everyModelStatesACapabilityEveryTargetNamesAProviderAndEveryWeightIsANonNegativeNumber')} />
                : (
                  <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.9, fontSize: 14, color: 'var(--afd-ink-2)' }}>
                    {problems.map((problem, index) => (
                      <li key={`${problem.model}-${problem.field}-${index}`}>
                        {problemSubject(problem, t)}{' '}
                        <span className="u-label">{problem.field}</span>{' '}
                        {problem.reason}
                      </li>
                    ))}
                  </ul>
                )}
          </div>
        </Region>

      </div>

      <AddModelDialog
        open={adding}
        taken={effectiveDraft?.models.map(model => model.id) ?? []}
        providers={providers.map(provider => provider.id)}
        onClose={() => setAdding(false)}
        onCreate={(model) => {
          if (effectiveDraft === null) return
          update(addModel(effectiveDraft, model))
          setAdding(false)
          toast(t('console.screen.routing.draftModelIdAddedConfigureItsProviderValidateThenPublish', { id: model.id }), 'ok')
        }}
      />
      <ProviderDialog
        open={providerDialogId !== null}
        id={providerDialogId ?? NEW_PROVIDER_ID}
        existingModelIds={effectiveDraft === null ? undefined : effectiveDraft.models.map(model => model.id)}
        onClose={() => setProviderDialogId(null)}
      />
      {editing === null
        ? null
        : <ModelDialog
            open
            draft={effectiveDraft}
            modelId={editing.modelId}
            targetIndex={editing.targetIndex}
            onChange={update}
            onClose={() => setEditing(null)}
          />}
    </>
  )
}

/**
 * Join the models imported on the detail route to the catalog-seeded draft.
 * The base draft wins an id collision, so an operator's later edit to a model
 * cannot be reverted by the imported copy on the next render.
 */
/** Models whose targets can dispatch through this provider, imports included. */
function activeCount(draft: DraftRegistry | null, providerId: string): number {
  if (draft === null) return 0
  return draft.models.filter(model => model.targets.some(target => target.provider === providerId)).length
}

/** Every data column of the provider list orders the rows; Actions never does. */
type ProviderSortColumn = 'provider' | 'protocol' | 'baseUrl' | 'activeModels' | 'bundleState'

/** The provider list: a total count above the table and ten rows per page. */
function ProviderTable({ providers, draft, states, onEdit }: {
  readonly providers: readonly ProviderRecord[]
  readonly draft: DraftRegistry | null
  readonly states: ReadonlyMap<string, string | undefined>
  readonly onEdit: (providerId: string) => void
}): ReactNode {
  const { t } = useUiLocale()
  // The list opens in name order; clicking a header takes over from there.
  const [sort, setSort] = useState<SortState<ProviderSortColumn> | null>({ column: 'provider', dir: 'asc' })
  const sortValue = (provider: ProviderRecord, column: ProviderSortColumn): string | number => {
    switch (column) {
      case 'provider': return provider.id
      case 'protocol': return protocolLabel(provider)
      case 'baseUrl': return provider.baseUrl
      case 'activeModels': return activeCount(draft, provider.id)
      case 'bundleState': return states.get(provider.id) ?? ''
    }
  }
  const sorted = useMemo(() => sort === null ? providers : [...providers].sort((left, right) => {
    const a = sortValue(left, sort.column)
    const b = sortValue(right, sort.column)
    const cmp = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))
    return (cmp === 0 ? left.id.localeCompare(right.id) : cmp) * (sort.dir === 'asc' ? 1 : -1)
  }), [providers, draft, states, sort])
  const { rows, pager } = usePagedRows(sorted.map(provider => provider.id).join(','), sorted)
  return (
    <>
      {providers.length === 0
        ? <StateBlock variant="empty" title={t('console.screen.routing.noProviderIsConfigured')} body={t('console.screen.routing.addAProviderWithItsEndpointAndCredentialReference')} />
        : (
          <>
            <p className="u-label table-prompt">{t('console.screen.routing.modelsCouldBeAutomaticallyDiscoveredAndImportedFromProviderInEditDialog')}</p>
            <table className="tbl" aria-label={t('console.screen.routing.modelProviders')}>
              <thead><tr>
                <SortHeader label={t('console.common.provider')} column="provider" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
                <SortHeader label={t('console.screen.routing.protocol')} column="protocol" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
                <SortHeader label={t('console.screen.routing.baseUrl')} column="baseUrl" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
                <SortHeader label={t('console.screen.routing.activeModels')} column="activeModels" numeric sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
                <SortHeader label={t('console.screen.keys.bundleState')} column="bundleState" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
                <th scope="col"><span className="visually-hidden">{t('console.common.actions')}</span></th>
              </tr></thead>
              <tbody>
                {rows.map(provider => (
                  <tr key={provider.id}>
                    <td>{provider.id}</td>
                    <td><Tag>{protocolLabel(provider)}</Tag></td>
                    <td>{provider.baseUrl.trim().length === 0 ? <MissingValue /> : provider.baseUrl}</td>
                    <td className="num">{activeCount(draft, provider.id)}</td>
                    <td><PublicationChip state={states.get(provider.id)} /></td>
                    <td className="actions"><button className="iconbtn" type="button" aria-label={t('console.screen.routing.editId', { id: provider.id })} title={t('console.screen.routing.editId', { id: provider.id })} onClick={() => onEdit(provider.id)}><Pencil size={13} aria-hidden="true" /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {pager}
          </>
        )}
    </>
  )
}

/** Validate every known provider's endpoint and secret reference before sending a draft. */
function providerProblems(providers: readonly ProviderRecord[], t: Translate): DraftProblem[] {
  const problems: DraftProblem[] = []
  for (const value of providers) {
    const id = value.id
    if (value.baseUrl.trim().length === 0) {
      problems.push({ model: id, field: 'baseUrl', reason: t('console.screen.routing.theProviderNeedsAnHttpSBaseUrl') })
    } else {
      try {
        const url = new URL(value.baseUrl.trim())
        if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username.length > 0 || url.password.length > 0) {
          throw new Error('invalid provider URL')
        }
      } catch {
        problems.push({ model: id, field: 'baseUrl', reason: t('console.screen.routing.theProviderNeedsAValidCredentialFreeHttpSUrl') })
      }
    }
    if (value.credentialRef.trim().length === 0) {
      problems.push({ model: id, field: 'credentialRef', reason: t('console.screen.routing.theProviderNeedsACredentialReferenceNotASecretValue') })
    }
  }
  return problems
}

/**
 * The subject of a validation problem, as a name rather than a bare id.
 *
 * A provider problem stores the provider id in `problem.model`; qualifying it
 * keeps the operator from reading `openai` as a model. Model ids and provider
 * ids are the operator-facing names in this registry, so they render as plain
 * text — an id is not a copyable machine string here.
 */
function problemName(problem: DraftProblem, t: Translate): string {
  const provider = problem.field === 'baseUrl' || problem.field === 'credentialRef'
  return t('console.screen.routing.kindName', { kind: t(provider ? 'Provider' : 'Model'), name: problem.model })
}

function problemSubject(problem: DraftProblem, t: Translate): ReactNode {
  return <span>{problemName(problem, t)}</span>
}

/** One page row: a target, or the single "no target" row of a targetless model. */
interface DraftRow {
  readonly key: string
  readonly model: DraftModel
  readonly targetIndex: number | null
}

/** The chip tone of a declared health state; state is never colour-only. */
function healthChipKind(state: RegistryHealthState): 'ok' | 'warn' | 'danger' | 'info' {
  switch (state) {
    case 'healthy': return 'ok'
    case 'degraded': return 'warn'
    case 'unhealthy': return 'danger'
    case 'unknown': return 'info'
  }
}

/**
 * One row per target, ten rows per page. Model metadata keeps its rowSpan
 * grouping; Provider is per-target and sits second. Health is read-only here —
 * the Edit action opens the dialog where the operator may override it and edit
 * the model's notes.
 */
type DraftSortColumn = 'model' | 'provider' | 'canonical' | 'capabilities' | 'health' | 'updated' | 'bundle'

/**
 * One row per target, ten rows per page. Model-level metadata keeps its
 * rowSpan grouping, and the sort key is computed per model so a column sort
 * never splits a model's targets. Health is read-only here — the Edit action
 * opens the dialog where the operator may override it and edit notes.
 */
function DraftTable({ draft, deleted, onEdit, onDelete, onRestore, stateOf, updatedOf }: {
  readonly draft: DraftRegistry
  readonly deleted: readonly DraftModel[]
  readonly onEdit: (target: { readonly modelId: string; readonly targetIndex: number }) => void
  readonly onDelete: (model: DraftModel) => void
  readonly onRestore: (model: DraftModel) => void
  readonly stateOf: (model: DraftModel) => string | undefined
  readonly updatedOf: (model: DraftModel) => string | undefined
}): ReactNode {
  const { t } = useUiLocale()
  const [sort, setSort] = useState<SortState<DraftSortColumn>>({ column: 'model', dir: 'asc' })
  // Deletions still live in the active generation. They stay in this table so
  // the operator can see the blast radius before publishing, and restore one.
  const pending = new Set(deleted.map(model => model.id))
  const sortValue = (model: DraftModel, column: DraftSortColumn): string => {
    switch (column) {
      case 'model': return model.id
      case 'provider': return model.targets[0]?.provider ?? ''
      case 'canonical': return model.canonicalId ?? ''
      case 'capabilities': return model.capabilities.join(', ')
      case 'health': return model.targets.map(target => target.health ?? '').join(',')
      case 'updated': return updatedOf(model) ?? ''
      case 'bundle': return pending.has(model.id) ? 'deleted' : stateOf(model) ?? ''
    }
  }
  const sortedModels = [...draft.models, ...deleted].sort((left, right) => {
    // Pending deletions sort after the draft's own rows whatever the column is.
    const leftPending = pending.has(left.id)
    const rightPending = pending.has(right.id)
    if (leftPending !== rightPending) return leftPending ? 1 : -1
    const cmp = sortValue(left, sort.column).localeCompare(sortValue(right, sort.column), 'en', { numeric: true })
    const tied = cmp === 0 ? left.id.localeCompare(right.id) : cmp
    return sort.dir === 'asc' ? tied : -tied
  })
  const allRows: readonly DraftRow[] = sortedModels.flatMap((model): readonly DraftRow[] => (model.targets.length === 0
    ? [{ key: model.id, model, targetIndex: null }]
    : model.targets.map((_target, index) => ({ key: `${model.id}-${index}`, model, targetIndex: index }))))
  // The signature keeps the ordered model ids, so a content change resets the
  // page while a target-only edit does not strand the operator on a gone page.
  const { rows, pager } = usePagedRows(
    `${sort.column}:${sort.dir}:${sortedModels.map(model => model.id).join(',')}`,
    allRows,
  )
  return (
    <>
      <table className="tbl" aria-label={t('console.screen.keys.directModels')}>
        <thead>
          <tr>
            <SortHeader label={t('console.common.model')} column="model" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
            <SortHeader label={t('console.common.provider')} column="provider" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
            <SortHeader label={t('console.screen.routing.canonical')} column="canonical" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
            <SortHeader label={t('console.common.capabilities')} column="capabilities" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
            <SortHeader label={t('console.common.health')} column="health" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
            <SortHeader label={t('console.screen.routing.updateTime')} column="updated" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
            <SortHeader label={t('console.screen.keys.bundleState')} column="bundle" sort={sort} onSort={column => setSort(current => toggleSort(current, column))} />
            <th scope="col"><span className="visually-hidden">{t('console.common.actions')}</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, at) => {
            const model = row.model
            const isPending = pending.has(model.id)
            const canonical = model.canonicalId === undefined
              ? <MissingValue />
              : <span>{model.canonicalId}</span>
            const first = at === 0 || rows[at - 1]!.model.id !== model.id
            const span = rows.filter(candidate => candidate.model.id === model.id).length
            const idCell = <td rowSpan={span}>{model.id}</td>
            const canonicalCell = <td rowSpan={span}>{canonical}</td>
            const capabilitiesCell = <td rowSpan={span}>{model.capabilities.map(capability => <Tag key={capability}>{capability}</Tag>)}</td>
            const updatedCell = <td rowSpan={span}>{when(updatedOf(model), 'second')}</td>
            const bundleCell = <td rowSpan={span}><PublicationChip state={isPending ? 'deleted' : stateOf(model)} /></td>
            const actions = (targetIndex: number, withDelete: boolean, isFirstRow: boolean): ReactNode => (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                {isPending
                  ? (isFirstRow
                    ? (
                      <button
                        className="iconbtn"
                        type="button"
                        aria-label={t('console.screen.routing.restoreId', { id: model.id })}
                        title={t('console.screen.routing.restoreId', { id: model.id })}
                        onClick={() => onRestore(model)}
                      ><Undo2 size={13} aria-hidden="true" /></button>
                    )
                    : null)
                  : (
                    <>
                      <button
                        className="iconbtn"
                        type="button"
                        aria-label={t('console.screen.routing.editId', { id: model.id })}
                        title={t('console.screen.routing.editId', { id: model.id })}
                        onClick={() => onEdit({ modelId: model.id, targetIndex })}
                      ><Pencil size={13} aria-hidden="true" /></button>
                      {withDelete
                        ? (
                          <button
                            className="iconbtn iconbtn--danger"
                            type="button"
                            aria-label={t('console.screen.budgets.deleteId', { id: model.id })}
                            title={t('console.screen.budgets.deleteId', { id: model.id })}
                            onClick={() => onDelete(model)}
                          ><Trash2 size={13} aria-hidden="true" /></button>
                        )
                        : null}
                    </>
                  )}
              </span>
            )
            if (row.targetIndex === null) {
              return (
                <tr key={row.key}>
                  {idCell}
                  <td><span className="u-muted">{t('console.screen.routing.noTargetTheRegistryWouldRejectThisModel')}</span></td>
                  {canonicalCell}
                  {capabilitiesCell}
                  <td><MissingValue /></td>
                  {updatedCell}
                  {bundleCell}
                  <td className="actions">{actions(0, true, true)}</td>
                </tr>
              )
            }
            const index = row.targetIndex
            const target = model.targets[index]!
            return (
              <tr key={row.key}>
                {first ? idCell : null}
                <td><span>{target.provider}</span></td>
                {first ? canonicalCell : null}
                {first ? capabilitiesCell : null}
                <td>
                  {target.health === undefined
                    ? <span className="u-muted">{t('console.screen.routing.notDeclared')}</span>
                    : <Chip kind={healthChipKind(target.health)}>{target.health}</Chip>}
                </td>
                {first ? updatedCell : null}
                {first ? bundleCell : null}
                <td className="actions">{actions(index, first, first)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {pager}
    </>
  )
}

/** The add-model dialog: a new logical model with one target. */
function AddModelDialog({ open, taken, providers, onClose, onCreate }: {
  readonly open: boolean
  readonly taken: readonly string[]
  readonly providers: readonly string[]
  readonly onClose: () => void
  readonly onCreate: (model: DraftModel) => void
}): ReactNode {
  const { t } = useUiLocale()
  const [id, setId] = useState('')
  const [canonicalId, setCanonicalId] = useState('')
  const [capabilities, setCapabilities] = useState<readonly RegistryCapability[]>([])
  const [provider, setProvider] = useState('')
  const [upstream, setUpstream] = useState('')
  const [weight, setWeight] = useState('1')
  const [region, setRegion] = useState('')

  // The dialog seeds from every known provider, including one added before its
  // first model. The key is the list's content, not the array identity, so a
  // catalog refetch cannot reset a half-typed model.
  const providerKey = providers.join('\u0000')
  useEffect(() => {
    if (!open) return
    setId('')
    setCanonicalId('')
    // No default capability: the operator states one.
    setCapabilities([])
    setProvider(providers[0] ?? '')
    setUpstream('')
    setWeight('1')
    setRegion('')
  }, [open, providerKey])

  const trimmed = id.trim()
  const duplicate = taken.some(entry => entry.toLowerCase() === trimmed.toLowerCase())
  const canCreate = trimmed.length > 0 && !duplicate && provider.trim().length > 0 && capabilities.length > 0

  const toggle = (capability: RegistryCapability): void => {
    setCapabilities(current => (current.includes(capability) ? current.filter(entry => entry !== capability) : [...current, capability]))
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.screen.routing.addAModelToTheDraft')}
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={!canCreate}
            onClick={() => onCreate({
              id: trimmed,
              ...(canonicalId.trim().length > 0 ? { canonicalId: canonicalId.trim() } : {}),
              capabilities,
              tiers: [],
              targets: [{
                provider: provider.trim(),
                ...(upstream.trim().length > 0 && upstream.trim() !== trimmed ? { model: upstream.trim() } : {}),
                weight: Number(weight),
                ...(region.trim().length > 0 ? { region: region.trim() } : {}),
              }],
            })}
          >
            <Plus size={12} aria-hidden="true" /> {t('console.screen.routing.addModel')}
          </button>
        </>
      )}
    >
      <div className="formgrid">
        <div className="field">
          <label htmlFor="regId">{t('console.screen.routing.modelId')}</label>
          <input className="input" id="regId" value={id} onChange={event => setId(event.target.value)} placeholder="gemma-4-e4b-it-4bit" />
        </div>
        <div className="field">
          <label htmlFor="regCanonical">canonicalId</label>
          <input className="input" id="regCanonical" value={canonicalId} onChange={event => setCanonicalId(event.target.value)} placeholder="google/gemma-4-e4b" />
        </div>
        <div className="field full">
          <span className="u-label" id="regCapsLabel">{t('console.screen.routing.capabilitiesStatedNeverGuessed')}</span>
          <div role="group" aria-labelledby="regCapsLabel" style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--afd-s3)', marginTop: 4 }}>
            {REGISTRY_CAPABILITIES.map(capability => (
              <label key={capability} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={capabilities.includes(capability)}
                  onChange={() => toggle(capability)}
                />
                <span>{translateValue(capability)}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="field">
          <label htmlFor="regProvider">{t('console.common.provider')}</label>
          {providers.length === 0
            ? <input className="input" id="regProvider" value={provider} onChange={event => setProvider(event.target.value)} placeholder="omlx" />
            : (
              <>
                <input className="input" id="regProvider" list="regProviders" value={provider} onChange={event => setProvider(event.target.value)} placeholder="omlx" />
                <datalist id="regProviders">{providers.map(entry => <option key={entry} value={entry} />)}</datalist>
              </>
            )}
        </div>
        <div className="field">
          <label htmlFor="regUpstream">{t('console.screen.routing.upstreamModel')}</label>
          <input className="input" id="regUpstream" value={upstream} onChange={event => setUpstream(event.target.value)} placeholder={t('console.screen.routing.defaultsToTheModelId')} />
        </div>
        <div className="field">
          <label htmlFor="regWeight">{t('console.screen.routing.weight')}</label>
          <input className="input" id="regWeight" type="number" min={0} step={1} value={weight} onChange={event => setWeight(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="regRegion">{t('console.screen.egress.region')}</label>
          <input className="input" id="regRegion" value={region} onChange={event => setRegion(event.target.value)} placeholder={t('console.screen.routing.providerDefault')} />
        </div>
      </div>
      {duplicate ? <p className="u-label" role="status">{t('console.screen.routing.aModelWithThisIdIsAlreadyInTheDraft')}</p> : null}
      <p className="u-label">{t('console.screen.routing.addedToTheLocalDraftPressValidateDraftThenPublishToSignTheNextGeneration')}</p>
    </Dialog>
  )
}
