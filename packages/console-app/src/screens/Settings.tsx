/* SPDX-License-Identifier: Apache-2.0 */
import { Fragment, useMemo } from 'react'
import type { ReactNode } from 'react'
import { Copy } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { translate } from '../lib/translate.ts'
import { can } from '../lib/manifest.ts'
import { getSettings, listOrgUnits } from '../lib/api.ts'
import type { DeploymentSettings } from '../lib/api.ts'
import { displayPath } from '../lib/org-path.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { CodeBlock } from '../components/ui/CodeBlock.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { DefinitionList } from '../components/ui/Meter.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { queryState } from '../components/ui/QueryState.tsx'
import { useToast } from '../components/ui/Toast.tsx'

/**
 * The IANA zone plus its short UTC offset, e.g. `Asia/Shanghai (GMT+8)`.
 * The offset comes from `Intl`, never from a hand-written zone table; a zone
 * that cannot be resolved is still shown by its bare name.
 */
function timezoneLabel(zone: string | undefined): string | undefined {
  if (zone === undefined || zone.length === 0) return undefined
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'shortOffset',
    }).formatToParts(new Date())
    const offset = parts.find(part => part.type === 'timeZoneName')?.value
    return offset === undefined || offset.length === 0 ? zone : `${zone} (${offset})`
  } catch {
    return zone
  }
}

/**
 * The tokenizer row: the counting mode plus the encoder or provider model that
 * serves it. The control plane always resolves a mode (heuristic is the
 * dependency-free default), so an absent section reads as the built-in counter
 * rather than a blank.
 */
function tokenizerLabel(tokenizer: DeploymentSettings['tokenizer']): string {
  const mode = tokenizer?.mode ?? 'heuristic'
  if (mode === 'local') return `local (${tokenizer?.local?.encoding ?? 'o200k_base'})`
  if (mode === 'provider') return `provider (${tokenizer?.provider?.model ?? 'count API'})`
  return `heuristic (${translate('console.screen.settings.builtIn')})`
}

/** The Settings screen: the redacted deployment configuration and the session. */
export function Settings(): ReactNode {
  const session = useSession()
  const { toast } = useToast()
  const { locale: uiLocale, setLocale, t } = useUiLocale()
  const settings = useQuery({ queryKey: ['settings'], queryFn: ({ signal }) => getSettings(signal) })
  const configJson = useMemo(
    () => settings.data === undefined ? '' : JSON.stringify(settings.data, null, 2),
    [settings.data],
  )
  const copyConfig = (): void => {
    if (configJson.length === 0) return
    void navigator.clipboard.writeText(configJson)
      .then(() => toast(t('console.screen.settings.configurationCopied')))
      .catch(() => toast(t('console.screen.settings.theConfigurationCouldNotBeCopied'), 'danger'))
  }
  // The session's scope fields are unit ids. Org units are the only source of
  // their names, so this query stays behind the same org:read gate as the rest
  // of the organization data and introduces no new visible state on failure.
  const units = useQuery({
    queryKey: ['org', 'units'],
    queryFn: ({ signal }) => listOrgUnits(signal),
    enabled: can(session.capabilities, 'org:read'),
  })
  const byId = useMemo(() => new Map((units.data ?? []).map(unit => [unit.id, unit])), [units.data])
  const effectiveScope = useMemo((): string | undefined => {
    const parts = [session.scope.orgId, session.scope.departmentId, session.scope.teamId, session.scope.projectId]
      .filter((part): part is string => part !== undefined && part.length > 0)
    if (parts.length === 0) return undefined
    // Prefer the deepest id we can resolve; a partial unit list still yields a
    // readable path instead of an id chain.
    const deepest = [...parts].reverse().map(id => byId.get(id)).find(unit => unit !== undefined)
    if (deepest !== undefined) return displayPath(deepest.path, byId)
    const root = (units.data ?? []).find(unit => unit.kind === 'org')
    const rootSegment = root?.path.split('/')[0] ?? parts[0]!
    return displayPath([rootSegment, ...parts.slice(1)].join('/'), byId)
  }, [session.scope, byId, units.data])
  const capabilities = can(session.capabilities, '*') ? ['*'] : session.capabilities
  const gatewayLocale = settings.data?.locale
  const currency = gatewayLocale?.currency
  // The control plane is the only source of a glyph. Until it sends one, show
  // the currency code — the same fallback format.ts uses before settings load,
  // so the two can never disagree on a CNY first paint (candidate D4).
  const currencyLabel = currency === undefined
    ? undefined
    : `${currency} (${gatewayLocale?.currencySymbol ?? currency})`
  // Older control planes omit the version; the row still names its absence.
  const versionLabel = settings.data?.version

  return (
    <>
      <ScreenHeading id="settings" scope={session.scope} />
      <div className="grid">
        <div className="c6">
          <Region title={t('console.screen.settings.deployment')} footer={<span>{t('console.screen.settings.providerCredentialsAreRedactedByTheServerValuesComeFromTheControlPlane')}</span>}>
            {queryState(settings, { subject: t('console.screen.overview.theSettings'), capability: 'org:read' }) ?? (
              <DefinitionList items={[
                [t('console.screen.settings.deployEnvironment'), settings.data?.deployEnv ?? <MissingValue />],
                [t('console.screen.settings.strictVersionMode'), settings.data?.strictVersionMode === undefined
                  ? <MissingValue />
                  : `${settings.data.strictVersionMode.strictVersionMode ? t('console.screen.settings.on') : t('console.screen.settings.off')} (${settings.data.strictVersionMode.source})`],
                [t('console.common.version'), versionLabel ?? <MissingValue />],
                [t('console.screen.settings.host'), settings.data?.host ?? <MissingValue />],
                [t('console.screen.settings.port'), settings.data?.port ?? <MissingValue />],
                [t('console.screen.org.title'), settings.data?.controlPlane?.org ?? session.scope.orgId],
                [t('console.screen.settings.controlDatabase'), settings.data?.controlPlane?.database ?? <MissingValue />],
                [t('console.screen.overview.dataDirectory'), settings.data?.dataDir ?? <MissingValue />],
                [t('console.screen.settings.tokenizer'), tokenizerLabel(settings.data?.tokenizer)],
              ]} />
            )}
          </Region>
        </div>
        <div className="c6">
          <Region title={t('console.screen.settings.session')} footer={<span>{t('console.screen.settings.theSessionResponseIsTheAuthorityOracleForWhatTheShellShows')}</span>}>
            <DefinitionList items={[
              [t('console.screen.settings.subject'), session.subject.principalId],
              [t('console.screen.settings.principalType'), session.subject.principalType.replace('_', ' ')],
              [t('console.common.roles'), session.roles.length > 0 ? session.roles.join(', ') : <Chip key="bootstrap" kind="mute" icon={false}>{t('console.screen.overview.bootstrapAdmin')}</Chip>],
              [t('console.screen.settings.effectiveScope'), effectiveScope ?? <MissingValue />],
              [t('console.common.capabilities'), capabilities.length > 0
                ? <span>{capabilities.map((capability, index) => (
                  <Fragment key={capability}>
                    {index > 0 ? ' ' : null}
                    <Chip kind="mute" icon={false}>{capability}</Chip>
                  </Fragment>
                ))}</span>
                : <MissingValue />],
            ]} />
          </Region>
        </div>
        <div className="c6">
          <Region title={t('console.screen.settings.localization')} footer={<span>{t('console.screen.settings.resolvedFromGatewayConfigYamlEditTheFileAndRestartToChange')}</span>}>
            {queryState(settings, { subject: t('console.screen.overview.theSettings'), capability: 'org:read' }) ?? (
              <DefinitionList items={[
                [t('console.screen.settings.uiLanguage'), (
                  <select
                    aria-label={t('console.screen.settings.uiLanguage')}
                    value={uiLocale}
                    onChange={event => setLocale(event.target.value === 'zh' ? 'zh' : 'en')}
                  >
                    <option value="en">{t('console.screen.settings.english')}</option>
                    <option value="zh">中文</option>
                  </select>
                )],
                [t('console.screen.spend.timezone'), timezoneLabel(gatewayLocale?.timezone) ?? <MissingValue />],
                [t('console.screen.spend.currency'), currencyLabel ?? <MissingValue />],
              ]} />
            )}
          </Region>
        </div>
        <div className="c12">
          <Region
            title={t('console.screen.settings.jsonConfig')}
            actions={(
              <button className="btn btn--primary" type="button" disabled={configJson.length === 0} onClick={copyConfig}>
                <Copy size={12} aria-hidden="true" /> {t('console.common.copy')}
              </button>
            )}
            footer={<span>{t('console.screen.settings.aProviderKeyIsReplacedWithAMarkerNeverSentToTheBrowser')}</span>}
          >
            {settings.data === undefined
              ? <StateBlock variant="loading" title={t('console.screen.settings.readingTheConfiguration')} />
              : <CodeBlock scroll maxHeight={420}>{configJson}</CodeBlock>}
          </Region>
        </div>
      </div>
    </>
  )
}
