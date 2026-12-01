/* SPDX-License-Identifier: Apache-2.0 */
/**
 * The "explain this request" MVP: a gate node opens a drawer built only from
 * data the Overview already holds. No new endpoint, no invented trace — the
 * phase's meaning, its declared producers, the verdict band and the lifetime
 * counters are all read from the catalog snapshot and the resolved settings.
 *
 * Nothing here names an API path, a task id or a config key. Machine reason
 * codes are the exception the operator asked for: they are kept mono so they
 * are visibly data, not prose.
 */
import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { Callout } from './Callout.tsx'
import { Dialog } from './Dialog.tsx'
import { ReadOnlyBadge } from './ReadOnlyBadge.tsx'
import { SectionSpacer } from './SectionSpacer.tsx'
import { searchFor } from '../../router.tsx'
import { StateBlock } from './StateBlock.tsx'
import { num } from '../../lib/format.ts'
import { formatRate, formatTally } from '../../lib/gates.ts'
import type { GateView } from '../../lib/gates.ts'
import type { DataPlaneTelemetry, GateLineConfig, PhaseTelemetry, PluginInventoryEntry } from '../../lib/api.ts'
import { useUiLocale } from '../../app/locale-context.tsx'
import type { Phase } from '../../lib/manifest.ts'

/** Short operator prose: what the step measures and why it is on the path. */
const PHASE_NOTES: Readonly<Record<Phase, { readonly measures: string; readonly why: string }>> = {
  auth: {
    measures: 'Credentials are checked at admission, before a request scope exists.',
    why: 'Identity is decided first, so every later gate runs inside a known tenant.',
  },
  request: {
    measures: 'The guardrail classifier labels the request’s data class.',
    why: 'Authorization reads that label; a content block happens later, not here.',
  },
  authorize: {
    measures: 'Policy is applied to the principal, the tenant and the data class.',
    why: 'The request is allowed or refused before any provider is called.',
  },
  egressGuard: {
    measures: 'Output guardrail decisions on the response side.',
    why: 'It stops content that should not leave the gateway before it reaches the caller.',
  },
  budget: {
    measures: 'Spend and quota limits are checked for the request.',
    why: 'Limits are enforced on the request path, not only reported afterwards.',
  },
  compress: {
    measures: 'Prompt compression and the tokens it saves.',
    why: 'It runs before routing so fewer tokens reach the provider.',
  },
  cacheLookup: {
    measures: 'Cache hits and misses for the request.',
    why: 'A hit avoids an upstream call; the ratio is a cost signal, not a verdict.',
  },
  route: {
    measures: 'Which model and target the registry selected.',
    why: 'Routing names the provider before the upstream call is made.',
  },
  upstream: {
    measures: 'The provider call and its failures.',
    why: 'It records whether the chosen provider answered.',
  },
  streamChunk: {
    measures: 'Streamed output is inspected as each delta is emitted.',
    why: 'A guardrail can stop a delta mid-stream, after the response has begun.',
  },
  complete: {
    measures: 'Finalisation and usage recording for the response.',
    why: 'The ledger is written here, so billing truth comes from the provider’s own usage.',
  },
  audit: {
    measures: 'The request’s trail record is written.',
    why: 'The trail is what an operator can verify later.',
  },
}
// The notes are rendered by key; keep the declaration referenced so a
// dead-code pass cannot remove the data the mockup sync gate compares.
void PHASE_NOTES

export interface GateDrawerProps {
  readonly phase: Phase
  readonly onClose: () => void
  readonly config: GateLineConfig | null
  readonly telemetry: DataPlaneTelemetry | null
  readonly plugins: readonly PluginInventoryEntry[] | undefined
  /** The view the node already computed; its tallies are reused, not re-derived. */
  readonly view: GateView | null
}

const windowLabel = (seconds: number): string =>
  seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)} min`

export function GateDrawer({ phase, onClose, config, telemetry, plugins, view }: GateDrawerProps): ReactNode {
  const { t } = useUiLocale()
  const noteKeys = {
    measures: `console.component.gateDrawer.${phase}.measures`,
    why: `console.component.gateDrawer.${phase}.why`,
  } as const
  const producers = (plugins ?? []).filter(plugin => plugin.phases.some(entry => entry.phase === phase))
  const phaseData = telemetry?.phases[phase]
  const byReason = typeof phaseData === 'object' && phaseData !== null
    ? (phaseData as PhaseTelemetry).byReason
    : undefined
  const reasons = byReason === undefined ? [] : Object.entries(byReason)
  const hasDecisionView = phase === 'egressGuard' || phase === 'streamChunk'

  return (
    <Dialog open onClose={onClose} title={t('console.component.gatedrawer.explainPhase', { phase })} variant="drawer" footer={<ReadOnlyBadge label={t('console.component.gatedrawer.snapshotDataOnly')} />}>
      <Callout variant="info" title={t('console.component.gatedrawer.whatThisPhaseMeasures')}>
        <p>{t(noteKeys.measures)}</p>
        <p>{t(noteKeys.why)}</p>
      </Callout>

      <SectionSpacer />
      <h3>{t('console.component.gatedrawer.producersAndPolicies')}</h3>
      {producers.length === 0
        ? (
          <StateBlock
            variant="not_configured"
            title={t('console.component.gatedrawer.noHandlerReportedAtThisPhase')}
            body={t('console.component.gatedrawer.theCatalogSnapshotNamesNoProducerHereCountersMayStillProveTheStepRanTheConsoleWillNotNameAPluginItDidNotReceive')}
          />
        )
        : (
          <ul className="gate-drawer__list">
            {producers.map(plugin => (
              <li key={plugin.name}>
                <span className="u-mono">{plugin.name}</span>
                {' — '}
                <span className="u-mono">{plugin.phases.filter(entry => entry.phase === phase).map(entry => entry.policy).join(', ')}</span>
              </li>
            ))}
          </ul>
        )}

      <SectionSpacer />
      <h3>{t('console.component.gatedrawer.verdictWindow')}</h3>
      {config === null
        ? (
          <StateBlock
            variant="not_configured"
            title={t('console.screen.overview.gateSettingsAreNotConfigured')}
            body={t('console.component.gatedrawer.theControlPlaneHasNotReportedTheWindowBasisOrBandsNoThresholdIsAssumedHere')}
          />
        )
        : (
          <dl className="gate-drawer__dl">
            <dt>{t('console.common.basis')}</dt><dd>{config.basis} {t('console.component.gatedrawer.rate')}</dd>
            <dt>{t('console.common.window')}</dt><dd>{windowLabel(config.windowSeconds)}</dd>
            <dt>{t('console.component.gatedrawer.greenUpTo')}</dt><dd className="u-mono">{formatRate(config.thresholds.healthyMax)}</dd>
            <dt>{t('console.component.gatedrawer.watchUpTo')}</dt><dd className="u-mono">{formatRate(config.thresholds.watchMax)}</dd>
            <dt>{t('console.component.gatedrawer.sampleGuard')}</dt><dd>{t('console.component.gatedrawer.fewerThanNWithholdsTheVerdict', { n: num(config.minSamples) })}</dd>
          </dl>
        )}

      <SectionSpacer />
      <h3>{t('console.component.gatedrawer.lifetimeTallies')}</h3>
      {view === null
        ? <StateBlock variant="not_configured" title={t('console.component.gatedrawer.noTallyReported')} body={t('console.component.gatedrawer.theGateHasNotBeenObservedSoNoCountIsDrawn')} />
        : (
          <>
            <dl className="gate-drawer__dl">
              <dt>{t('console.component.gatedrawer.reached')}</dt><dd className="u-mono">{view.entered === null ? t('console.lib.gates.notReported') : num(view.entered)}</dd>
              <dt>{t('console.component.gatedrawer.refused')}</dt><dd className="u-mono">{view.refused === null ? t('console.lib.gates.notReported') : num(view.refused)}</dd>
            </dl>
            {view.tallies.length === 0
              ? <StateBlock variant="empty" title={t('console.component.gatedrawer.noSeriesReported')} />
              : (
                <ul className="gate-drawer__list">
                  {view.tallies.flat().map((item, index) => (
                    <li key={`${item.kind}-${index}`}>
                      <span className="u-mono" aria-hidden="true">{item.glyph}</span>
                      {' '}{formatTally(item.value)} — {item.label}
                    </li>
                  ))}
                </ul>
              )}
          </>
        )}

      {reasons.length > 0
        ? (
          <>
            <SectionSpacer />
            <h3>{t('console.component.gatedrawer.refusalReasons')}</h3>
            <p className="u-muted">{t('console.component.gatedrawer.lifetimeRefusalsByTheProducerSReasonCode')}</p>
            <dl className="gate-drawer__reasons">
              {reasons.map(([reason, count]) => (
                <div className="gate-drawer__reason" key={reason}>
                  <dt className="u-mono">{reason}</dt>
                  <dd className="u-mono">{num(count)}</dd>
                </div>
              ))}
            </dl>
          </>
        )
        : null}

      <SectionSpacer />
      <h3>{t('console.common.next')}</h3>
      <ul className="gate-drawer__list">
        <li><Link to="/$screen" params={{ screen: 'plugins' }}>{t('console.screen.overview.openPlugins')}</Link> {t('console.component.gatedrawer.toSeeThisPhaseSHandlers')}</li>
        {hasDecisionView
          ? <li><Link to="/$screen" params={{ screen: 'egress' }} search={searchFor({ surface: phase })}>{t('console.component.gatedrawer.reviewPhaseDecisions', { phase })}</Link>.</li>
          : <li className="u-muted">{t('console.component.gatedrawer.noDecisionViewIsPreFilteredForThisPhase')}</li>}
      </ul>
    </Dialog>
  )
}
