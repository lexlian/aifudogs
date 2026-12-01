/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { useSession } from '../app/session-context.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { VirtualModelsPanel } from '../components/registry/VirtualModelsPanel.tsx'

/**
 * The Virtual models screen.
 *
 * A virtual model is a name for 1-N models and the only address that can select
 * among them. The panel owns the reads and writes; the screen adds the
 * page header so the route reads like every other one.
 */
export function VirtualModels(): ReactNode {
  const session = useSession()
  return (
    <>
      <ScreenHeading id="virtual-models" scope={session.scope} />
      <VirtualModelsPanel />
    </>
  )
}
