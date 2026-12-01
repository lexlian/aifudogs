// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/** `useCan` answers through the same predicate as the rail and the router. */

import type { ReactNode } from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionContext, useCan } from '../src/app/session-context.ts'
import type { Session } from '../src/lib/api.ts'

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: [] },
  scope: { orgId: 'acme' },
  roles: [],
  capabilities: ['policy:read'],
}

function Probe({ required }: { readonly required: string | null }): ReactNode {
  return <span data-testid="answer">{String(useCan(required))}</span>
}

function renderProbe(required: string | null, value: Session = session): void {
  render(<SessionContext.Provider value={value}><Probe required={required} /></SessionContext.Provider>)
}

afterEach(() => cleanup())

describe('useCan', () => {
  it('delegates the wildcard, null and specific-capability rules to can()', () => {
    const { rerender } = render(<SessionContext.Provider value={session}><Probe required="policy:read" /></SessionContext.Provider>)
    expect(screen.getByTestId('answer').textContent).toBe('true')

    rerender(<SessionContext.Provider value={session}><Probe required="org:write" /></SessionContext.Provider>)
    expect(screen.getByTestId('answer').textContent).toBe('false')

    rerender(<SessionContext.Provider value={session}><Probe required={null} /></SessionContext.Provider>)
    expect(screen.getByTestId('answer').textContent).toBe('true')

    cleanup()
    renderProbe('org:write', { ...session, capabilities: ['*'] })
    expect(screen.getByTestId('answer').textContent).toBe('true')
  })
})
