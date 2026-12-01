/* SPDX-License-Identifier: Apache-2.0 */
import { Component } from 'react'
import type { ReactNode } from 'react'
import { Region } from '../ui/Region.tsx'
import { StateBlock } from '../ui/StateBlock.tsx'
import { translate } from '../../lib/translate.ts'

export interface ScreenErrorBoundaryProps {
  /** The screen the router was loading, from the manifest. */
  readonly title: string
  /** The route segment under `/console`, so the error names a URL. */
  readonly id: string
  readonly children: ReactNode
  /** Test seam: the recovery action. Defaults to a full page reload. */
  readonly reload?: () => void
}

interface ScreenErrorBoundaryState {
  readonly failed: boolean
  /** Whether a lazy import rejected, as opposed to a component throwing. */
  readonly chunkFailure: boolean
  /** The thrown error's message, when it had one. */
  readonly message?: string
}

/**
 * What a rejected `import()` looks like across browsers and bundlers.
 *
 * A missing hashed chunk (a deploy replaced the build) is one cause; a dropped
 * network is another. Both are recovery-by-reload. A render throw is a console
 * defect and must say so instead — naming a stale build for a component crash
 * sends the operator to reload a screen that will throw again.
 */
const CHUNK_FAILURE = /dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk \d+ failed/i

/** Whether the thrown value is a failed lazy import rather than a render error. */
function isChunkFailure(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'ChunkLoadError') return true
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return CHUNK_FAILURE.test(message)
}

/**
 * The boundary around one screen chunk.
 *
 * A lazy route makes the screen module a separate request. If that request
 * fails — a deploy replaced the hashed chunk while the tab was open, or the
 * network dropped — React throws at the Suspense boundary and, without this,
 * the whole console blanks. The recovery is a full reload: `React.lazy` caches
 * the rejected promise, so re-rendering the same lazy component cannot retry
 * it, while `index.html` is `no-cache` and therefore names the current build's
 * chunks. The session is an HttpOnly cookie and survives the reload.
 *
 * A **render** throw reaches the same boundary but is a different diagnosis
 * : the chunk loaded and the screen crashed, so the state names the screen
 * defect and carries the error message instead of blaming a stale build.
 *
 * The boundary is keyed by the route in `router.tsx`, so navigating to another
 * screen starts a fresh boundary rather than showing this screen's error.
 */
export class ScreenErrorBoundary extends Component<ScreenErrorBoundaryProps, ScreenErrorBoundaryState> {
  override state: ScreenErrorBoundaryState = { failed: false, chunkFailure: false }

  /** React's static hook: a thrown child becomes this state. */
  static getDerivedStateFromError(error: unknown): ScreenErrorBoundaryState {
    return {
      failed: true,
      chunkFailure: isChunkFailure(error),
      ...(error instanceof Error ? { message: error.message } : {}),
    }
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    const reload = this.props.reload ?? (() => { window.location.reload() })
    const action = <button className="btn" type="button" onClick={reload}>{translate('console.component.screenerrorboundary.reloadTheConsole')}</button>
    const route = `/console/${this.props.id}`

    return (
      <Region title={this.props.title} question={translate('console.component.screenerrorboundary.screenModuleRoute', { route })}>
        {this.state.chunkFailure
          ? (
            <StateBlock
              variant="error"
              title={translate('console.component.screenerrorboundary.thisScreenCouldNotBeLoaded')}
              code="screen_chunk_failed"
              body={(
                <>
                  {translate('console.component.screenerrorboundary.theConsoleCouldNotFetchTheCodeFor')} <code className="inline">{route}</code>{translate('console.component.screenerrorboundary.aDeployMayHaveReplacedTheBuildWhileThisTabWasOpenReloadingFetchesTheCurrentBuildYourSessionSurvives')}
                </>
              )}
              action={action}
            />
          )
          : (
            <StateBlock
              variant="error"
              title={translate('console.component.screenerrorboundary.thisScreenStoppedRendering')}
              code="screen_render_failed"
              body={(
                <>
                  {translate('console.component.screenerrorboundary.the')} <code className="inline">{route}</code>{translate('console.component.screenerrorboundary.screenThrewWhileRenderingItsCodeLoadedSoReloadingTheSameBuildRepeatsTheFailureThisIsAConsoleDefectNotAStaleBuild')}
                  {this.state.message === undefined
                    ? null
                    : <> {translate('console.component.screenerrorboundary.theErrorWas')} <span className="u-mono">{this.state.message}</span>.</>}
                </>
              )}
              action={action}
            />
          )}
      </Region>
    )
  }
}
