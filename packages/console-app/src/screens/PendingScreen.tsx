/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import type { ScreenDefinition } from '../lib/manifest.ts'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { Region } from '../components/ui/Region.tsx'
import { Chip } from '../components/ui/Chip.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'

/** A screen that is in the manifest but not built yet. */
export function PendingScreen({ screen }: { readonly screen: ScreenDefinition }): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  return (
    <>
      <ScreenHeading id={screen.id} scope={session.scope} />
      <div className="grid">
        <div className="c12">
          <Region title={screen.title} question={<><span>{t('console.screen.pendingscreen.theRouteIsReadyItsPanelsAreNotWiredUpYet')}</span> <Chip kind="mute" icon={false}>{t('console.screen.pendingscreen.notBuiltYet')}</Chip></>} footer={<span>{t('console.screen.pendingscreen.theRouteIsGatedNowThePanelsAreStillToCome')}</span>}>
            <StateBlock
              variant="not_configured"
              title={t('console.screen.pendingscreen.titleIsNotWiredYet', { title: screen.title })}
              body={t('console.screen.pendingscreen.thisRouteExistsSoTheShellAndItsCapabilityGateAreRealItsPanelsAreNotWiredUpYetUntilThenTheConsoleRefusesToInventData')}
            />
          </Region>
        </div>
      </div>
    </>
  )
}
