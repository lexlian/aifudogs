// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { SortHeader } from '../src/components/ui/SortHeader.tsx'
import { BusyButton } from '../src/components/ui/BusyButton.tsx'
import { MissingValue } from '../src/components/ui/MissingValue.tsx'
import { usePagedRows } from '../src/components/ui/Pager.tsx'

afterEach(cleanup)

describe('the shared consistency primitives', () => {
  it('declares aria-sort="none" on an unsorted column and calls sort once', () => {
    let clicked = ''
    render(
      <table><thead><tr>
        <SortHeader label="Model" column="model" sort={null} onSort={column => { clicked = column }} />
      </tr></thead></table>,
    )
    const header = screen.getByRole('columnheader')
    expect(header.getAttribute('aria-sort')).toBe('none')
    fireEvent.click(screen.getByRole('button', { name: /Sort by Model/ }))
    expect(clicked).toBe('model')
  })

  it('names a busy button and disables it while work is in flight', () => {
    render(<BusyButton busy busyLabel="Saving" icon={null}>Save</BusyButton>)
    const button = screen.getByRole('button')
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('Saving')).toBeDefined()
  })

  it('names the missing-value marker rather than relying on the dash', () => {
    render(<MissingValue />)
    expect(screen.getByText('—').getAttribute('aria-label')).toBe('not reported')
  })

  it('draws a pager for a short list and slices the rows through one hook', () => {
    function Page(): ReactNode {
      const [signature] = useState('all')
      const { rows, pager } = usePagedRows(signature, ['a', 'b', 'c'])
      return <><div>{rows.join(',')}</div>{pager}</>
    }
    render(<Page />)
    expect(screen.getByText('a,b,c')).toBeDefined()
    expect(screen.getByText('1 - 3 of 3')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Previous' }).hasAttribute('disabled')).toBe(true)
  })
})
