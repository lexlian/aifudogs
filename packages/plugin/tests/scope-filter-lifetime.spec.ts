// SPDX-License-Identifier: Apache-2.0
/**
 * Scope filtering is a **registration-lifetime** concern.
 *
 * `requestEventTarget` wraps `dsh-scope`'s `scopeTarget`; the gateway's request
 * path has no event emitter that dispatches against a per-request carrier, so
 * the filter is only observable through registrations made under a scope. This
 * suite pins that honest reading: a filtered dispatch reaches exactly the
 * registrations of one scope, and unwinds them at disposal, with no production
 * request-path caller required.
 *
 * Both carrier helpers assert the same contract. The cases are parameterized
 * once here and re-registered from `request-event-target.spec.ts` for the other
 * carrier, so no assertion is duplicated or lost.
 */

import { Context } from '@aifudogs/cordis'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { describe, expect, it } from 'vitest'
import { createRequestScope, requestEventTarget } from '@aifudogs/gateway-plugin'

type ScopeHandle = Awaited<ReturnType<typeof createRequestScope>>

/** One way of turning a request scope into the carrier a filtered dispatch uses. */
export interface DispatchSeam {
  readonly name: string
  readonly emit: (ctx: Context, handle: ScopeHandle, event: string) => void
}

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

/** The vendored `dsh-scope` carrier. */
export const scopeTargetSeam: DispatchSeam = {
  name: 'scopeTarget carrier',
  emit: (ctx, handle, event) => { ctx.emit(scopeTarget(ctx, handle.key) as Context, event) },
}

/** The plugin's test/support wrapper. */
export const requestEventTargetSeam: DispatchSeam = {
  name: 'requestEventTarget carrier',
  emit: (ctx, handle, event) => { ctx.emit(requestEventTarget(ctx, handle), event) },
}

export const DISPATCH_SEAMS: readonly DispatchSeam[] = [scopeTargetSeam, requestEventTargetSeam]

/** Register both contract cases for each supplied carrier seam. */
export function describeScopeFilter(seams: readonly DispatchSeam[]): void {
  describe.each(seams)('scope filtering via $name', ({ emit }) => {
    it('routes a filtered event to one scope\'s registrations and not a sibling\'s', async () => {
      const ctx = new Context()
      const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
      const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })

      const seen: string[] = []
      first.ctx.on('gateway/lifetime', () => { seen.push('first') })
      second.ctx.on('gateway/lifetime', () => { seen.push('second') })

      emit(ctx, first, 'gateway/lifetime')
      expect(seen).toEqual(['first'])

      emit(ctx, second, 'gateway/lifetime')
      expect(seen).toEqual(['first', 'second'])

      await first.dispose()
      await second.dispose()
    })

    it('unwinds a scope\'s registrations from filtered dispatch at disposal', async () => {
      const ctx = new Context()
      const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })

      let delivered = 0
      handle.ctx.on('gateway/lifetime', () => { delivered++ })

      emit(ctx, handle, 'gateway/lifetime')
      expect(delivered).toBe(1)

      await handle.dispose()
      emit(ctx, handle, 'gateway/lifetime')
      expect(delivered).toBe(1)
    })
  })
}

describeScopeFilter([scopeTargetSeam])
