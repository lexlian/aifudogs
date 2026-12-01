/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The Direct models row-edit dialog (`/console/routing`, Draft table).
 *
 * It owns only the two draft edits that do not fit in a table cell: the
 * operator's declared health override and the model's free-form notes. The
 * **Poll health** action is advisory — it reads the provider's live probe
 * through the control plane and shows the result beside the declaration, never
 * silently overwriting it (the two health vocabularies are unrelated). Nothing
 * here publishes; the operator presses Publish on Routing afterwards.
 */

import { useEffect, useRef, useState } from 'react'
import { translateValue } from '../../lib/translate.ts'
import type { ReactNode } from 'react'
import { HeartPulse } from 'lucide-react'
import { ApiError, probeProviderHealth } from '../../lib/api.ts'
import type { ProviderHealthReport } from '../../lib/api.ts'
import {
  REGISTRY_HEALTH_STATES,
  isHealthState,
  setModelNotes,
  setTargetHealth,
} from '../../lib/registry-draft.ts'
import type { DraftRegistry } from '../../lib/registry-draft.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { Chip, Tag } from '../ui/Chip.tsx'
import { useUiLocale } from '../../app/locale-context.tsx'

/** The five named states of a health probe, none of which may look like a blank status. */
type PollState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'result'; readonly report: ProviderHealthReport }
  | { readonly kind: 'not_configured'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string }

/** The chip tone of a probe result; state is never colour-only. */
function probeChipKind(state: ProviderHealthReport['state']): 'ok' | 'info' | 'danger' | 'mute' {
  switch (state) {
    case 'ready': return 'ok'
    case 'loading': return 'info'
    case 'unreachable': return 'danger'
    case 'skipped': return 'mute'
  }
}

/**
 * Edit one model's declared health and notes in the draft.
 *
 * `targetIndex` selects the target whose health the row displays. Both edits
 * call back with a whole new draft so the Routing screen stays the single owner
 * of draft state and its publish mappers see the same values.
 */
export function ModelDialog({ open, draft, modelId, targetIndex, onChange, onClose }: {
  readonly open: boolean
  readonly draft: DraftRegistry | null
  readonly modelId: string
  readonly targetIndex: number
  readonly onChange: (next: DraftRegistry) => void
  readonly onClose: () => void
}): ReactNode {
  const { t } = useUiLocale()
  const model = draft?.models.find(entry => entry.id === modelId)
  const target = model?.targets[targetIndex]
  const provider = target?.provider ?? ''
  const [poll, setPoll] = useState<PollState>({ kind: 'idle' })
  const controller = useRef<AbortController | null>(null)

  // Opening the dialog, or switching to a different row/provider, discards the
  // previous probe result — a result from another provider is not this one's.
  useEffect(() => {
    setPoll({ kind: 'idle' })
    return () => {
      controller.current?.abort()
      controller.current = null
    }
  }, [open, provider])

  const pollHealth = async (): Promise<void> => {
    if (provider.length === 0) return
    controller.current?.abort()
    const abort = new AbortController()
    controller.current = abort
    setPoll({ kind: 'loading' })
    try {
      const report = await probeProviderHealth({ provider }, abort.signal)
      if (abort.signal.aborted) return
      setPoll({ kind: 'result', report })
      // A probe is a health signal: reflect it in the declared-health choice
      // (still buffered until Save), so the operator can commit it deliberately.
      const declared = report.state === 'ready' ? 'healthy'
        : report.state === 'unreachable' ? 'unhealthy'
          : report.state === 'skipped' ? 'unknown'
            : undefined
      if (declared !== undefined) setHealth(declared)
    } catch (error) {
      if (abort.signal.aborted) return
      if (error instanceof ApiError && error.code === 'not_configured') {
        setPoll({ kind: 'not_configured', message: error.message })
      } else {
        setPoll({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  // Edits are buffered until Save, so Cancel really discards them; the dialog
  // is the only owner of the in-progress values.
  const [health, setHealth] = useState('')
  const [notes, setNotes] = useState('')
  useEffect(() => {
    setHealth(target?.health ?? '')
    setNotes(model?.notes ?? '')
  }, [open, modelId, targetIndex, target?.health, model?.notes])

  const changeHealth = (value: string): void => setHealth(value)
  const changeNotes = (value: string): void => setNotes(value)

  const save = (): void => {
    if (draft === null) return
    const withHealth = setTargetHealth(draft, modelId, targetIndex, isHealthState(health) ? health : undefined)
    onChange(setModelNotes(withHealth, modelId, notes))
    onClose()
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('console.component.modeldialog.editModel')}
      width="720px"
      footer={(
        <>
          <button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>
          <button className="btn btn--primary" type="button" disabled={draft === null} onClick={save}>{t('console.common.save')}</button>
        </>
      )}
    >
      <div className="stack">
        <div className="formgrid">
          <div className="field">
            <label htmlFor="edit-model-id">{t('console.component.modeldialog.modelIdReadOnly')}</label>
            <input className="input" id="edit-model-id" aria-label={t('console.component.modeldialog.modelIdReadOnly')} readOnly value={modelId} />
            <span className="u-muted">{t('console.component.modeldialog.theIdAClientAsksForFixedInThisDraft')}</span>
          </div>
          <div className="field">
            <label htmlFor="edit-model-provider">{t('console.component.modeldialog.providerId')}</label>
            <input className="input" id="edit-model-provider" readOnly value={provider} />
            <span className="u-muted">{t('console.component.modeldialog.readFromTheTargetTheProbeResolvesThisIdServerSide')}</span>
          </div>
          <div className="field full">
            <span className="u-label">{t('console.component.modeldialog.capabilitiesAndTiers')}</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--afd-s3)', marginTop: 4 }}>
              {(model?.capabilities ?? []).map(capability => <Tag key={capability}>{capability}</Tag>)}
              {(model?.tiers ?? []).map(tier => <Tag key={tier}>{tier}</Tag>)}
              {(model?.capabilities.length ?? 0) === 0 && (model?.tiers.length ?? 0) === 0
                ? <span className="u-muted">—</span>
                : null}
            </div>
          </div>
          <div className="field full">
            <label htmlFor="edit-model-health">{t('console.component.modeldialog.declaredHealth')}</label>
            <select
              className="input"
              id="edit-model-health"
              aria-label={t('console.component.modeldialog.declaredHealth')}
              disabled={target === undefined}
              value={health}
              onChange={event => changeHealth(event.target.value)}
            >
              <option value="">{t('console.screen.routing.notDeclared')}</option>
              {REGISTRY_HEALTH_STATES.map(state => <option key={state} value={state}>{translateValue(state)}</option>)}
            </select>
            <span className="u-muted">{t('console.component.modeldialog.whatRoutingAndTheSignedRegistryUseAProbeResultNeverSetsThisForYou')}</span>
          </div>
          <div className="field full">
            <label htmlFor="edit-model-notes">{t('console.component.modeldialog.notes')}</label>
            <textarea
              className="input"
              id="edit-model-notes"
              aria-label={t('console.component.modeldialog.notes')}
              rows={4}
              maxLength={240}
              disabled={model === undefined}
              value={notes}
              placeholder={t('console.component.modeldialog.operationalContextForThisModelMax240Characters')}
              onChange={event => changeNotes(event.target.value)}
            />
            <span className="u-label">{t('console.component.modeldialog.count240PublishedWithTheNextSignedRegistryGeneration', { count: notes.length })}</span>
          </div>
        </div>

        <div className="field full">
          <span className="u-label">{t('console.component.modeldialog.liveProviderHealth')}</span>
          <button
            className="btn btn--primary"
            type="button"
            style={{ alignSelf: 'flex-start' }}
            disabled={provider.length === 0 || poll.kind === 'loading'}
            onClick={() => { void pollHealth() }}
          ><HeartPulse size={12} aria-hidden="true" /> {t('console.component.modeldialog.pollHealth')}</button>
          <div
            role="status"
            aria-label={t('console.component.modeldialog.healthPollStatus')}
            data-state={poll.kind}
            style={{ marginTop: 'var(--afd-s3)', lineHeight: 1.8, fontSize: 14, color: 'var(--afd-ink-2)' }}
          >
            {poll.kind === 'idle'
              ? <span>{t('console.component.modeldialog.noProbeRunYetPollHealthReadsTheProviderSLiveState')}</span>
              : null}
            {poll.kind === 'loading'
              ? <span>{t('console.component.modeldialog.pollingHealthForProvider', { provider })}</span>
              : null}
            {poll.kind === 'result'
              ? (
                <>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--afd-s2)' }}>
                    <Chip kind={probeChipKind(poll.report.state)}>{poll.report.state}</Chip>
                    <span>{poll.report.latencyMs === undefined ? '—' : `${poll.report.latencyMs} ms`}</span>
                    <span>{t('console.component.modeldialog.checkedCheckedat', { checkedAt: poll.report.checkedAt })}</span>
                    <span>{poll.report.required ? t('console.component.modeldialog.required') : t('console.component.modeldialog.advisory')}</span>
                  </div>
                  <div className="u-muted">{poll.report.detail}</div>
                </>
              )
              : null}
            {poll.kind === 'not_configured'
              ? (
                <span>
                  {t('console.component.modeldialog.noHealthProbeIsConfiguredForThisProvider')}{' '}
                  <span className="u-label">not_configured</span> — {poll.message}
                </span>
              )
              : null}
            {poll.kind === 'error'
              ? <span>{t('console.component.modeldialog.healthProbeFailedMessage', { message: poll.message })}</span>
              : null}
          </div>
        </div>

        <p className="u-label">
          {t('console.component.modeldialog.healthAndNotesChangesAreSavedToTheLocalDraftHereNotPublishedPressPublishOnRoutingToSignTheNextGeneration')}
        </p>
      </div>
    </Dialog>
  )
}
