/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The provider Add/Edit dialog (`/console/routing`, Providers section).
 *
 * The Providers table itself is read-only. This dialog owns the only writes:
 * endpoint facts, the server-side model retrieval, and the import of selected
 * discovered ids into the local registry draft. Nothing here publishes — the
 * operator presses Publish on Routing afterwards.
 */

import { useEffect, useMemo, useState } from 'react'
import { translateValue } from '../../lib/translate.ts'
import type { ReactNode } from 'react'
import { Download, Import, Save } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useSession } from '../../app/session-context.ts'
import { discoverProviderModels, getCatalog } from '../../lib/api.ts'
import type { ProviderDiscoveryReport } from '../../lib/api.ts'
import { can } from '../../lib/manifest.ts'
import { addImportedModels, seed, upsertProvider, useProviderWorkspace } from '../../lib/provider-workspace.ts'
import type { ProviderRecord } from '../../lib/provider-workspace.ts'
import type { DraftModel } from '../../lib/registry-draft.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { Region } from '../ui/Region.tsx'
import { Callout } from '../ui/Callout.tsx'
import { Chip } from '../ui/Chip.tsx'
import { StateBlock } from '../ui/StateBlock.tsx'
import { queryState } from '../ui/QueryState.tsx'
import { useToast } from '../ui/Toast.tsx'
import { useUiLocale } from '../../app/locale-context.tsx'

/** The id Add uses for a provider that is not in the workspace yet. */
export const NEW_PROVIDER_ID = 'new'

/** Capabilities an operator may state for a discovered model; never inferred. */
const IMPORT_CAPABILITIES = ['chat', 'embedding', 'tools'] as const
type ImportCapability = typeof IMPORT_CAPABILITIES[number]

/** The five named states of discovery, none of which may look like a blank list. */
type DiscoveryState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'success' }

/** One editable discovered row; the upstream id itself stays read-only. */
interface DiscoveredRow {
  readonly id: string
  readonly alias: string
  readonly capability: ImportCapability
  readonly tier: string
  readonly selected: boolean
}

/** The provider fields, as the operator typed them (never a secret). */
interface ProviderForm {
  readonly id: string
  readonly baseUrl: string
  readonly credentialRef: string
  readonly protocol: 'openai' | 'anthropic'
}

const EMPTY_FORM: ProviderForm = { id: '', baseUrl: '', credentialRef: '', protocol: 'openai' }

/**
 * Add (`id = 'new'`) or edit (`id = provider id`) a provider in a dialog.
 *
 * The provider record lives in the shared workspace so an import survives the
 * dialog closing; the dialog keeps only transient form and discovery state.
 */
export function ProviderDialog({ open, id, existingModelIds, onClose }: {
  readonly open: boolean
  readonly id: string
  /**
   * The effective draft's model ids when the parent owns a draft. A model the
   * draft deleted is importable again; the catalog fallback is only for a
   * dialog rendered without a draft.
   */
  readonly existingModelIds?: readonly string[]
  readonly onClose: () => void
}): ReactNode {
  const session = useSession()
  const { toast } = useToast()
  const { t } = useUiLocale()
  const canWrite = can(session.capabilities, 'registry:write')
  const workspace = useProviderWorkspace()
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })
  const isNew = id === NEW_PROVIDER_ID
  const saved = workspace.providers.find(provider => provider.id === id)
  const [form, setForm] = useState<ProviderForm>(EMPTY_FORM)
  const [discovery, setDiscovery] = useState<DiscoveryState>({ kind: 'idle' })
  const [rows, setRows] = useState<readonly DiscoveredRow[]>([])
  const [importedCount, setImportedCount] = useState(0)

  // A dialog can be opened directly on a provider the catalog has not seeded
  // yet; seeding is idempotent and never overwrites an operator edit.
  useEffect(() => {
    if (catalog.data !== undefined) seed(catalog.data)
  }, [catalog.data])

  // Switching from one provider to another must not carry stale form state.
  useEffect(() => {
    setForm(EMPTY_FORM)
    setDiscovery({ kind: 'idle' })
    setRows([])
    setImportedCount(0)
  }, [id])

  const record: ProviderRecord | undefined = isNew
    ? (form.id.trim().length === 0 ? undefined : { id: form.id.trim(), baseUrl: form.baseUrl, credentialRef: form.credentialRef, protocol: form.protocol })
    : saved

  const existingIds = useMemo(() => new Set([
    ...(existingModelIds ?? (catalog.data?.models ?? []).map(model => model.id)),
    ...workspace.importedModels.map(model => model.id),
  ]), [existingModelIds, catalog.data, workspace.importedModels])

  const setField = (field: keyof ProviderForm, value: string): void => {
    if (!canWrite) return
    setImportedCount(0)
    if (isNew) {
      setForm(current => ({ ...current, [field]: value }))
      return
    }
    if (saved === undefined) return
    upsertProvider({ ...saved, [field]: value })
  }

  const setProtocol = (value: 'openai' | 'anthropic'): void => {
    if (!canWrite) return
    setImportedCount(0)
    if (isNew) {
      setForm(current => ({ ...current, protocol: value }))
      return
    }
    if (saved !== undefined) upsertProvider({ ...saved, protocol: value })
  }

  const save = (): void => {
    if (!canWrite || record === undefined) return
    upsertProvider(record)
    setImportedCount(0)
    toast(t('console.component.providerdialog.providerIdSavedToTheLocalDraft', { id: record.id }))
  }

  const retrieve = async (): Promise<void> => {
    if (record === undefined || record.baseUrl.trim().length === 0 || record.credentialRef.trim().length === 0) {
      setDiscovery({ kind: 'error', message: t('console.component.providerdialog.stateTheBaseUrlAndTheCredentialReferenceBeforeRetrievingModels') })
      setRows([])
      return
    }
    setDiscovery({ kind: 'loading' })
    setRows([])
    try {
      const report: ProviderDiscoveryReport = await discoverProviderModels({
        id: record.id,
        baseUrl: record.baseUrl.trim(),
        credentialRef: record.credentialRef.trim(),
      })
      const next = report.models.map(model => ({ id: model.id, alias: '', capability: 'chat' as ImportCapability, tier: '', selected: false }))
      setRows(next)
      setDiscovery(next.length === 0 ? { kind: 'empty' } : { kind: 'success' })
    } catch (error) {
      setRows([])
      setDiscovery({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  const updateRow = (index: number, change: Partial<DiscoveredRow>): void => {
    setRows(current => current.map((row, at) => (at === index ? { ...row, ...change } : row)))
  }

  const importRows = (mode: 'all' | 'selected'): void => {
    if (!canWrite || record === undefined) return
    const chosen = rows.filter(row => !existingIds.has(row.id) && (mode === 'all' || row.selected))
    if (chosen.length === 0) {
      toast(mode === 'selected' ? t('console.component.providerdialog.selectANewModelToImport') : t('console.component.providerdialog.noNewModelToImport'), 'danger')
      return
    }
    // A new provider must exist in the workspace before its models are staged.
    if (isNew) upsertProvider(record)
    const claimed = new Set(existingIds)
    const models: DraftModel[] = []
    let skipped = 0
    for (const row of chosen) {
      const modelId = row.alias.trim().length > 0 ? row.alias.trim() : row.id
      // A duplicate logical id would be dropped when Routing merges the
      // workspace into its draft; refuse it here instead of faking an import.
      if (claimed.has(modelId)) { skipped += 1; continue }
      claimed.add(modelId)
      models.push({
        id: modelId,
        // The default grouping key is the upstream identity; the operator can
        // still edit it later in Routing.
        canonicalId: `${record.id}/${row.id}`,
        capabilities: [row.capability],
        tiers: row.tier.trim().length > 0 ? [row.tier.trim()] : [],
        targets: [{ provider: record.id, model: row.id, weight: 1 }],
      })
    }
    if (models.length === 0) {
      toast(t('console.component.providerdialog.everyChosenIdIsAlreadyInTheDraft'), 'danger')
      return
    }
    addImportedModels(models)
    setImportedCount(models.length)
    toast(skipped === 0
      ? t('console.component.providerdialog.countModelSAddedToTheLocalDraft', { count: models.length })
      : `${t('console.component.providerdialog.countModelSAddedToTheLocalDraft', { count: models.length })}; ${t('console.component.providerdialog.countDuplicateIdSSkipped', { count: skipped })}`)
  }

  const newCount = rows.filter(row => !existingIds.has(row.id)).length
  const selectedNewCount = rows.filter(row => !existingIds.has(row.id) && row.selected).length

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={isNew ? t('console.screen.routing.addProvider') : t('console.component.providerdialog.editProviderId', { id })}
      width="900px"
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.close')}</button>
          <button
            className="btn btn--primary"
            type="button"
            disabled={!canWrite || (isNew && record === undefined)}
            onClick={save}
          ><Save size={12} aria-hidden="true" /> {t('console.common.save')}</button>
        </>
      )}
    >
      <div className="stack">
        {!canWrite
          ? <Callout variant="warn" role="status">{t('console.component.providerdialog.yourSessionHasNo')}<span className="u-mono">registry:write</span>{t('console.component.providerdialog.youCanReadTheProviderFactsButNotEditOrImportThem')}</Callout>
          : null}
        <Region
          title={t('console.common.provider')}
          question={<Chip kind={isNew ? 'accent' : 'mute'}>{isNew ? t('console.component.providerdialog.newProvider') : t('console.component.providerdialog.savedLocally')}</Chip>}
          footer={<><span>{t('console.component.providerdialog.credentialrefNamesASecretItIsNeverASecretValue')}</span><span>{canWrite ? t('console.component.providerdialog.editsStayLocalUntilPublished') : t('console.component.providerdialog.needsRegistryWriteToEdit')}</span></>}
        >
          {!isNew && saved === undefined
            ? <StateBlock variant="empty" title={t('console.component.providerdialog.thisProviderIsNotInTheWorkspaceYet')} body={t('console.component.providerdialog.waitForTheCatalogOrAddItFromRouting')} />
            : (
              <div className="formgrid">
                <div className="field">
                  <label htmlFor="provider-id">{isNew ? t('console.component.modeldialog.providerId') : t('console.component.providerdialog.providerIdFixed')}</label>
                  <input
                    className="input"
                    id="provider-id"
                    required
                    readOnly={!isNew || !canWrite}
                    value={isNew ? form.id : (saved?.id ?? '')}
                    placeholder="omlx"
                    onChange={event => setField('id', event.target.value)}
                  />
                  <span className="u-muted">{isNew ? t('console.component.providerdialog.theIdOperatorsUseInAModelTarget') : t('console.component.providerdialog.anExistingProviderIdCannotBeRenamedHere')}</span>
                </div>
                <div className="field">
                  <label htmlFor="provider-protocol">{t('console.screen.routing.protocol')}</label>
                  <select
                    className="input"
                    id="provider-protocol"
                    aria-label={t('console.screen.routing.protocol')}
                    disabled={!canWrite}
                    value={isNew ? form.protocol : (saved?.protocol ?? 'openai')}
                    onChange={event => setProtocol(event.target.value as 'openai' | 'anthropic')}
                  >
                    <option value="openai">OpenAI</option>
                    <option value="anthropic">Anthropic</option>
                  </select>
                  <span className="u-muted">{t('console.component.providerdialog.aDisplayFamilyDispatchUsesTheOpenaiCompatibleAdapter')}</span>
                </div>
                <div className="field">
                  <label htmlFor="provider-base-url">{t('console.screen.routing.baseUrl')}</label>
                  <input
                    className="input"
                    id="provider-base-url"
                    type="url"
                    required
                    disabled={!canWrite}
                    value={isNew ? form.baseUrl : (saved?.baseUrl ?? '')}
                    placeholder="https://api.example.com/v1"
                    onChange={event => setField('baseUrl', event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="provider-credential-ref">{t('console.component.providerdialog.credentialReference')}</label>
                  <input
                    className="input"
                    id="provider-credential-ref"
                    required
                    disabled={!canWrite}
                    value={isNew ? form.credentialRef : (saved?.credentialRef ?? '')}
                    placeholder="OPENAI_API_KEY"
                    onChange={event => setField('credentialRef', event.target.value)}
                  />
                  <span className="u-muted">{t('console.component.providerdialog.aSecretManagerKeyNameDoNotPasteTheKeyValue')}</span>
                </div>
              </div>
            )}
        </Region>

        <Region
          title={t('console.component.providerdialog.models')}
          question={<Chip kind={discoveryChipKind(discovery.kind)}>{discovery.kind}</Chip>}
          flush
          actions={(
            <button
              className="btn btn--primary"
              type="button"
              disabled={discovery.kind === 'loading' || record === undefined}
              onClick={() => { void retrieve() }}
            ><Download size={12} aria-hidden="true" /> {t('console.component.providerdialog.retrieveModels')}</button>
          )}
          footer={(
            <div style={{ display: 'flex', gap: 'var(--afd-s3)' }}>
              <button
                className="btn btn--primary"
                style={{ flex: 1 }}
                type="button"
                disabled={!canWrite || newCount === 0}
                onClick={() => importRows('all')}
              ><Import size={12} aria-hidden="true" /> {t('console.component.providerdialog.importAll')}</button>
              <button
                className="btn btn--primary"
                style={{ flex: 1 }}
                type="button"
                disabled={!canWrite || selectedNewCount === 0}
                onClick={() => importRows('selected')}
              ><Import size={12} aria-hidden="true" /> {t('console.component.providerdialog.importSelected')}</button>
            </div>
          )}
        >
          {queryState(catalog, { subject: t('console.screen.overview.theCatalog'), capability: 'policy:read' })}
          <p className="u-label" style={{ margin: 'var(--afd-s3) 0' }}>
            {t('console.component.providerdialog.discoveryReturnsIdsOnlyCapabilitiesAreStatedBelowNeverGuessed')}
            {discovery.kind === 'success' ? t('console.component.providerdialog.countReportedNewNew', { count: rows.length, new: newCount }) : ''}
          </p>

          {discovery.kind === 'idle'
            ? <StateBlock variant="empty" title={t('console.component.providerdialog.noModelsRetrieved')} body={t('console.component.providerdialog.pressRetrieveModelsToListTheIdsThisEndpointReports')} />
            : null}
          {discovery.kind === 'loading'
            ? <StateBlock variant="empty" title={t('console.component.providerdialog.retrievingModels')} body={t('console.component.providerdialog.theControlPlaneResolvesTheCredentialReferenceAndReadsTheProviderSModelList')} />
            : null}
          {discovery.kind === 'empty'
            ? <StateBlock variant="empty" title={t('console.component.providerdialog.theProviderReportedNoModels')} body={t('console.component.providerdialog.checkTheEndpointOrAddModelsToTheDraftOnRouting')} />
            : null}
          {discovery.kind === 'error'
            ? <StateBlock variant="error" title={t('console.component.providerdialog.modelRetrievalFailed')} body={discovery.message} code="discovery_failed" />
            : null}
          {discovery.kind === 'success'
            ? (
              <>
                <Callout variant="warn" role="status" title={t('console.component.providerdialog.idsOnlyNoCapabilitiesInferred')}>
                  {t('console.component.providerdialog.aProviderListCarriesIdsOnlyChooseACapabilityAliasAndTierBeforeImporting')}
                </Callout>
                <div style={{ maxHeight: 320, overflowY: 'auto' }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th><span className="visually-hidden">{t('console.component.providerdialog.import')}</span></th>
                      <th>{t('console.component.providerdialog.providerModelId')}</th>
                      <th>{t('console.component.providerdialog.alias')}</th>
                      <th>{t('console.screen.usermanagement.capability')}</th>
                      <th>{t('console.component.providerdialog.tier')}</th>
                      <th>{t('console.screen.contentsafety.state')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, index) => {
                      const known = existingIds.has(row.id)
                      return (
                        <tr key={row.id}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={t('console.component.providerdialog.importId', { id: row.id })}
                              checked={row.selected}
                              disabled={known || !canWrite}
                              onChange={event => updateRow(index, { selected: event.target.checked })}
                            />
                          </td>
                          <td><span>{row.id}</span></td>
                          <td>
                            <input
                              className="input"
                              aria-label={t('console.component.providerdialog.aliasForId', { id: row.id })}
                              disabled={known || !canWrite}
                              value={row.alias}
                              placeholder={row.id}
                              onChange={event => updateRow(index, { alias: event.target.value })}
                            />
                          </td>
                          <td>
                            <select
                              className="input"
                              aria-label={t('console.component.providerdialog.capabilityForId', { id: row.id })}
                              disabled={known || !canWrite}
                              value={row.capability}
                              onChange={event => updateRow(index, { capability: event.target.value as ImportCapability })}
                            >
                              {IMPORT_CAPABILITIES.map(capability => <option key={capability} value={capability}>{translateValue(capability)}</option>)}
                            </select>
                          </td>
                          <td>
                            <input
                              className="input"
                              aria-label={t('console.component.providerdialog.tierForId', { id: row.id })}
                              disabled={known || !canWrite}
                              value={row.tier}
                              placeholder="balanced"
                              onChange={event => updateRow(index, { tier: event.target.value })}
                            />
                          </td>
                          <td>{known
                            ? <Chip kind="mute">{t('console.component.providerdialog.existing')}</Chip>
                            : <Chip kind="accent">{t('console.component.providerdialog.new')}</Chip>}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                </div>
              </>
            )
            : null}

          {importedCount > 0
            ? (
              <Callout variant="ok" role="status" title={t('console.component.providerdialog.countModelSAddedToTheLocalDraft', { count: importedCount })}>
                {t('console.component.providerdialog.nothingWasPublishedPressValidateDraftThenPublishOnRouting')}
              </Callout>
            )
            : null}
        </Region>
      </div>
    </Dialog>
  )
}

function discoveryChipKind(kind: DiscoveryState['kind']): 'mute' | 'info' | 'accent' | 'danger' | 'ok' {
  switch (kind) {
    case 'idle': return 'mute'
    case 'loading': return 'info'
    case 'empty': return 'mute'
    case 'error': return 'danger'
    case 'success': return 'ok'
  }
}
