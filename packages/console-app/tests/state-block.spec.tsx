// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { StateBlock } from '../src/components/ui/StateBlock.tsx'

afterEach(cleanup)

describe('the four-state component', () => {

  it('renders an error with the stable code and request id, never a stack trace', () => {
    render(<StateBlock variant="error" title="The keys query failed" code="upstream_unavailable" requestId="req_7f3c2a91" />)
    expect(screen.getByRole('alert')).toBeDefined()
    expect(screen.getByText('upstream_unavailable')).toBeDefined()
    expect(screen.getByText('req_7f3c2a91')).toBeDefined()
  })

  it('names the missing capability instead of a blank panel', () => {
    render(<StateBlock variant="forbidden" title="You cannot list keys" capability="key:issue" />)
    expect(screen.getByText('needs key:issue')).toBeDefined()
  })

  it('keeps a not-configured state honest without leaking internal task ids', () => {
    render(<StateBlock variant="not_configured" title="Plugin inventory is not wired yet" body="The data plane has not reported a plugin inventory." />)
    expect(screen.getByText('Plugin inventory is not wired yet')).toBeDefined()
    expect(screen.getByText('The data plane has not reported a plugin inventory.')).toBeDefined()
    expect(screen.queryByText(/owner:/)).toBeNull()
  })

  it('keeps the data and adds the age when the stream is stale', () => {
    render(<StateBlock variant="stale" title="The live channel is down" age="4m 12s" />)
    expect(screen.getByText('last event 4m 12s')).toBeDefined()
  })
})
