/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ScanLine, Sparkles } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { ApiError, getCacheEconomics, getCatalog, getLiveTelemetry, lintCachePrompt, spendBreakdown } from '../lib/api.ts'
import { num, pct, usd } from '../lib/format.ts'
import type { CacheEconomicsResult, CacheLintResult, CacheStatus, TelemetryPeriod } from '../lib/api.ts'
import { PERIODS } from './Overview.tsx'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip, Tag } from '../components/ui/Chip.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { Readout, Readouts } from '../components/ui/Readout.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { SectionSpacer } from '../components/ui/SectionSpacer.tsx'
import { usePagedRows } from '../components/ui/Pager.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'

/**
 * A cache count of `null` means "not observed", never a measured zero.
 * It must not reach a number formatter: `num(null)` throws.
 */
function count(value: number | null | undefined): ReactNode {
  return value === null || value === undefined ? <MissingValue /> : num(value)
}

/** L0/L1 lookups need both counts; a missing half is not a zero. */
function lookups(status: CacheStatus | undefined): ReactNode {
  if (status === undefined || status.hits === null || status.misses === null) return <MissingValue />
  return num(status.hits + status.misses)
}

/**
 * Cache: does this prefix get cached, and does caching pay for it? (D-C2)
 *
 * Three operator tools in one screen, because they answer the halves of the
 * same question. The linter finds the volatile byte in a stable prefix that
 * silently destroys a hit rate; the advisor says how many reads a prefix must
 * earn before its write premium pays for itself; the savings panel reads what
 * the cache saved in the selected live window. All call the same functions the
 * CLI and the data plane use, so the three surfaces cannot disagree.
 */
export function Cache(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const [text, setText] = useState('')
  const [lint, setLint] = useState<CacheLintResult | null>(null)
  const [lintError, setLintError] = useState<{ message: string; forbidden: boolean } | null>(null)
  const [linting, setLinting] = useState(false)

  const [model, setModel] = useState('')
  const [prefixTokens, setPrefixTokens] = useState('10000')
  const [calls, setCalls] = useState('5')
  const [economics, setEconomics] = useState<CacheEconomicsResult | null>(null)
  const [economicsError, setEconomicsError] = useState<{ message: string; forbidden: boolean } | null>(null)
  const [advising, setAdvising] = useState(false)

  // The models the advisor can price, so the operator does not have to guess a
  // name. It is the same catalog the Routing screen reads.
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: ({ signal }) => getCatalog(signal) })

  // The first tool reads the data plane's live cache counters for the same
  // windows Overview offers. A window absent on an older data plane falls back
  // to the lifetime counters, and the panel names that fallback.
  const [period, setPeriod] = useState<TelemetryPeriod>('5m')
  const telemetry = useQuery({
    queryKey: ['telemetry', 'live'],
    queryFn: ({ signal }) => getLiveTelemetry(signal),
    retry: false,
  })
  // Cache hits are counted per window; the average settled request cost gives
  // them a money value. Both are estimates, not a billed saving.
  const spend = useQuery({
    queryKey: ['spend-breakdown', period],
    queryFn: () => spendBreakdown(period),
    retry: false,
  })

  const submitLint = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    setLinting(true)
    setLintError(null)
    try {
      setLint(await lintCachePrompt(text))
    } catch (error) {
      setLint(null)
      setLintError({
        message: error instanceof ApiError ? error.message : String(error),
        forbidden: error instanceof ApiError && error.forbidden,
      })
    } finally {
      setLinting(false)
    }
  }

  const submitAdvisor = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    setAdvising(true)
    setEconomicsError(null)
    try {
      setEconomics(await getCacheEconomics({
        model,
        prefixTokens: Number(prefixTokens),
        calls: Number(calls),
      }))
    } catch (error) {
      setEconomics(null)
      setEconomicsError({
        message: error instanceof ApiError ? error.message : String(error),
        forbidden: error instanceof ApiError && error.forbidden,
      })
    } finally {
      setAdvising(false)
    }
  }

  const live = telemetry.data?.telemetry
  const windowedCache = live?.windowsCache?.[period]
  const windowCache = windowedCache ?? live?.cache
  const cacheFallback = windowedCache === undefined && live?.cache !== undefined
  const spendModels = spend.data?.models ?? []
  const settledRequests = spendModels.reduce((sum, row) => sum + row.requests, 0)
  const settledCost = spendModels.reduce((sum, row) => sum + row.costMicros, 0)
  const avgCostMicros = settledRequests > 0 ? Math.round(settledCost / settledRequests) : undefined
  const savedMicros = (hits: number | null | undefined): number | undefined =>
    avgCostMicros === undefined || hits === null || hits === undefined ? undefined : hits * avgCostMicros
  const savedOf = (hits: number | null | undefined): ReactNode => {
    const value = savedMicros(hits)
    return value === undefined ? <MissingValue /> : usd(value)
  }
  const totalSaved = (): ReactNode => {
    const l0 = savedMicros(windowCache?.hits)
    const l1 = savedMicros(windowCache?.l1?.hits)
    return l0 === undefined || l1 === undefined ? <MissingValue /> : usd(l0 + l1)
  }

  return (
    <>
      <ScreenHeading id="cache" scope={session.scope} />

      <Region
        title={t('console.screen.cache.l0L1Cache')}
        actions={(
          <div className="periods" role="group" aria-label={t('console.screen.cache.cacheTimeWindow')}>
            {PERIODS.map(option => (
              <button
                className="periods__btn"
                key={option.id}
                type="button"
                aria-pressed={period === option.id}
                onClick={() => setPeriod(option.id)}
              >
                {t(option.label)}
              </button>
            ))}
          </div>
        )}
        footer={<span>{t('console.screen.cache.cacheCountersComeFromTheDataPlaneSLiveTelemetryForTheSelectedWindow')}</span>}
      >
        <div data-testid="cache-stats">
          {queryState(telemetry, { subject: 'the live telemetry', capability: 'observability:read' }) ?? (
            windowCache === undefined ? (
              <StateBlock
                variant="empty"
                title={t('console.screen.cache.noCacheFactsInThisWindow')}
                body={t('console.screen.cache.theDataPlaneHasNotReportedCacheCounters')}
              />
            ) : (
              <>
                {cacheFallback ? <p className="u-label" style={{ marginTop: 0 }}>{t('console.screen.cache.windowNotReportedShowingLifetimeCounters')}</p> : null}
                <div className="readouts-stack">
                  <Readouts>
                    <Readout label={t('console.screen.cache.totalSavedEst')} value={totalSaved()} />
                    <Readout label={t('console.screen.cache.savedL0Est')} value={savedOf(windowCache.hits)} />
                    <Readout label={t('console.screen.cache.savedL1GatewayEst')} value={savedOf(windowCache.l1?.hits)} />
                  </Readouts>
                  <Readouts>
                    <Readout label={t('console.screen.cache.l0Lookups')} value={lookups(windowCache)} />
                    <Readout label={t('console.screen.cache.l0Hits')} value={count(windowCache.hits)} />
                    <Readout label={t('console.screen.cache.l0HitRatio')} value={windowCache.hitRatio === null ? <MissingValue /> : pct(windowCache.hitRatio)} />
                  </Readouts>
                  <Readouts>
                    <Readout label={t('console.screen.cache.l1Lookups')} value={lookups(windowCache.l1)} />
                    <Readout label={t('console.screen.cache.l1Hits')} value={count(windowCache.l1?.hits)} />
                    <Readout label={t('console.screen.cache.l1HitRatio')} value={windowCache.l1 === undefined || windowCache.l1.hitRatio === null ? <MissingValue /> : pct(windowCache.l1.hitRatio)} />
                  </Readouts>
                </div>
                <p className="u-label" style={{ margin: 'var(--afd-s2) 0 0' }}>
                  {t('console.screen.cache.l0TheProviderSPromptCacheL1TheGatewaySResponseCacheSavedEstCacheHitsAverageSettledRequestCostInThisWindowAnEstimateNeverABilledAmount')}
                </p>
              </>
            )
          )}
        </div>
      </Region>

      <SectionSpacer />

      <Region
        title={t('console.screen.cache.prefixLinter')}
        footer={(
          <span>
            {t('console.screen.cache.aVolatileByteInTheStablePrefixChangesTheProviderSPrefixHashAndInvalidatesEverythingAfterIt')}
          </span>
        )}
      >
        <form onSubmit={(event) => { void submitLint(event) }}>
          <div className="field">
            <label htmlFor="cache-lint-text">{t('console.screen.cache.promptTemplate')}</label>
            <textarea
              className="input input--mono"
              id="cache-lint-text"
              rows={6}
              value={text}
              onChange={event => setText(event.target.value)}
              placeholder={t('console.screen.cache.pasteTheSystemPromptTemplatePrefix')}
            />
          </div>
          <div style={{ marginTop: 'var(--afd-s3)' }}>
            <button className="btn btn--primary" type="submit" disabled={linting || text.trim().length === 0}>
              <ScanLine size={12} aria-hidden="true" />{linting ? t('console.screen.cache.linting') : t('console.screen.cache.lintPrefix')}
            </button>
          </div>
        </form>

        <div aria-live="polite" style={{ marginTop: 'var(--afd-s3)' }}>
          {lintError !== null ? (
            <StateBlock
              variant={lintError.forbidden ? 'forbidden' : 'error'}
              title={lintError.forbidden ? t('console.screen.cache.thisSessionCannotRunTheLinter') : t('console.screen.cache.theLinterRefusedTheRead')}
              body={<>{lintError.message}</>}
              {...(lintError.forbidden ? { capability: 'policy:read' } : { code: 'lint_failed' })}
            />
          ) : linting ? (
            <StateBlock variant="loading" title={t('console.screen.cache.linting')} />
          ) : lint === null ? (
            <StateBlock variant="empty" title={t('console.screen.cache.noLintHasRunInThisSession')} />
          ) : lint.clean ? (
            <p style={{ margin: 0 }}>
              <Chip kind="ok">clean</Chip>{' '}
              <span className="u-muted">{t('console.screen.cache.noVolatileTokensInTheStablePrefix')}</span>
            </p>
          ) : <LintFindingsTable findings={lint.findings} />}
        </div>
      </Region>

      <SectionSpacer />

      <Region
        title={t('console.screen.cache.economics')}
        footer={<span>{t('console.screen.cache.theMultipliersComeFromTheModelSRateCardInThePublishedRegistryNeverFromAFlag')}</span>}
      >
        <form onSubmit={(event) => { void submitAdvisor(event) }}>
          <ModelPicker
            names={(catalog.data?.models ?? []).map(entry => entry.id)}
            value={model}
            onChange={setModel}
            action={(
              <button className="btn btn--primary" type="submit" disabled={advising || model.trim().length === 0}>
                <Sparkles size={12} aria-hidden="true" />{advising ? t('console.screen.cache.pricing') : t('console.screen.cache.advise')}
              </button>
            )}
          />
          <div className="field" style={{ marginTop: 'var(--afd-s3)' }}>
            <label htmlFor="cache-prefix-tokens">{t('console.screen.cache.prefixTokens')}</label>
            <input className="input" id="cache-prefix-tokens" type="number" min={0} value={prefixTokens} onChange={event => setPrefixTokens(event.target.value)} />
          </div>
          <div className="field" style={{ marginTop: 'var(--afd-s3)' }}>
            <label htmlFor="cache-calls">{t('console.screen.cache.calls')}</label>
            <input className="input" id="cache-calls" type="number" min={1} value={calls} onChange={event => setCalls(event.target.value)} />
          </div>
        </form>

        <div aria-live="polite" style={{ marginTop: 'var(--afd-s3)' }}>
          {economicsError !== null ? (
            <StateBlock
              variant={economicsError.forbidden ? 'forbidden' : 'error'}
              title={economicsError.forbidden ? t('console.screen.cache.thisSessionCannotReadPrices') : t('console.screen.cache.theAdvisorCouldNotPriceThisPrefix')}
              body={<>{economicsError.message}</>}
              {...(economicsError.forbidden ? { capability: 'price:read' } : { code: 'advisor_failed' })}
            />
          ) : advising ? (
            <StateBlock variant="loading" title={t('console.screen.cache.pricing')} />
          ) : economics === null ? (
            <StateBlock variant="empty" title={t('console.screen.cache.noAdvisorQueryHasRunInThisSession')} />
          ) : economics.reason !== undefined ? (
            <p style={{ margin: 0 }} data-testid="cache-advice">
              <Chip kind="warn">cannot pay off</Chip>{' '}
              <span className="u-muted">{economics.reason}</span>
            </p>
          ) : (
            <div className="readouts" style={{ border: 0 }} data-testid="cache-advice">
              <div className="readout"><div className="readout__label">{t('console.screen.cache.breakEven')}</div><div className="readout__value">{economics.breakEven === null ? <MissingValue /> : economics.breakEven.reads === 1 ? t('console.screen.cache.readsRead', { reads: economics.breakEven.reads }) : t('console.screen.cache.readsReads', { reads: economics.breakEven.reads })}</div></div>
              <div className="readout"><div className="readout__label">{t('console.screen.cache.noCache')}</div><div className="readout__value">{usd(economics.noCacheMicros ?? 0, 4)}</div></div>
              <div className="readout"><div className="readout__label">{t('console.screen.cache.cached')}</div><div className="readout__value">{usd(economics.cachedMicros ?? 0, 4)}</div></div>
              <div className="readout">
                <div className="readout__label">{t('console.screen.cache.savingL0Est')}</div>
                <div className="readout__value">{economics.worthwhile ? <Chip kind="ok">pays</Chip> : <Chip kind="warn">loses</Chip>} {usd(Math.abs(economics.savingsMicros ?? 0), 4)}</div>
              </div>
            </div>
          )}
          {economics !== null && economics.reason === undefined ? (
            <p className="u-label" style={{ margin: 'var(--afd-s2) 0 0' }}>
              {t('console.screen.cache.l0TheProviderSNativePromptCacheThisSavingIsAPricedCounterfactualFromTheRateCardSCacheWriteReadPricesAnEstimateNeverABilledAmount')}
            </p>
          ) : null}
        </div>
      </Region>

    </>
  )
}

/**
 * The economics model picker: a name-only search box above a dropdown that
 * shares the field's width, with the action below it. A query that hides the
 * current choice drops it and follows the first result, so Advise never prices
 * a hidden model.
 */
function ModelPicker({ names, value, onChange, action }: {
  readonly names: readonly string[]
  readonly value: string
  readonly onChange: (value: string) => void
  readonly action: ReactNode
}): ReactNode {
  const { t } = useUiLocale()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const matches = names.filter(name => name.toLowerCase().includes(needle))
  const effective = matches.includes(value) ? value : matches[0] ?? ''
  useEffect(() => {
    if (effective !== value) onChange(effective)
  }, [effective, value, onChange])
  return (
    <div className="field">
      <label htmlFor="cache-model-search">{t('console.screen.cache.searchModels')}</label>
      <input
        className="input"
        type="search"
        id="cache-model-search"
        value={query}
        placeholder={t('console.screen.cache.searchModelsByName')}
        autoComplete="off"
        aria-controls="cache-model"
        onChange={event => setQuery(event.target.value)}
      />
      <div className="filterbar org-search">
        <select
          className="input"
          id="cache-model"
          aria-label={t('console.common.model')}
          value={effective}
          onChange={event => onChange(event.target.value)}
        >
          {matches.length === 0
            ? <option value="" disabled>{t('console.screen.cache.noMatchingModel')}</option>
            : matches.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </div>
      <div className="picker__row">{action}</div>
    </div>
  )
}

/** The prefix findings: one row per volatile token, ten findings per page. */
function LintFindingsTable({ findings }: { readonly findings: CacheLintResult['findings'] }): ReactNode {
  const { t } = useUiLocale()
  const signature = findings.map(finding => `${finding.line}:${finding.column}:${finding.text}`).join(',')
  const { rows, pager } = usePagedRows(signature, findings)
  return (
    <>
      <table className="tbl" data-testid="cache-lint-findings">
        <caption className="u-muted" style={{ captionSide: 'top', textAlign: 'left' }}>
          {findings.length === 1
            ? t('console.screen.cache.countVolatileToken', { count: findings.length })
            : t('console.screen.cache.countVolatileTokens', { count: findings.length })}{' '}
          {t('console.screen.cache.eachOneResetsTheCacheFromItsOffset')}
        </caption>
        <thead><tr><th scope="col">{t('console.screen.cache.where')}</th><th scope="col">{t('console.screen.cache.kind')}</th><th scope="col">{t('console.screen.cache.text')}</th><th scope="col">{t('console.screen.cache.why')}</th></tr></thead>
        <tbody>
          {rows.map((finding, index) => (
            <tr key={`${finding.line}:${finding.column}:${index}`}>
              <td className="u-mono">{finding.line}:{finding.column}</td>
              <td><Tag>{finding.kind}</Tag></td>
              <td className="u-mono">{finding.text}</td>
              <td className="u-muted">{finding.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 0 ? pager : null}
    </>
  )
}
