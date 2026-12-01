// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Callout } from '../src/components/ui/Callout.tsx'

afterEach(cleanup)

describe('the callout component', () => {

  it('lifts a callout__title child into the head without duplicating it', () => {
    render(
      <Callout variant="danger">
        <div className="callout__title">The write was refused — bad_code</div>
        The refusal message.
      </Callout>,
    )
    expect(screen.getAllByText('The write was refused — bad_code').length).toBe(1)
    const title = screen.getByText('The write was refused — bad_code')
    expect(title.parentElement?.classList.contains('callout__head')).toBe(true)
    expect(title.closest('.callout')?.querySelector('.callout__body')?.textContent).toBe('The refusal message.')
  })


  it('keeps spaced, role and text for a caller with no title', () => {
    render(<Callout variant="warn" spaced role="alert">Only a message.</Callout>)
    const callout = screen.getByText('Only a message.').closest('.callout')!
    expect(callout.classList.contains('callout--spaced')).toBe(true)
    expect(callout.getAttribute('role')).toBe('alert')
    expect(callout.querySelector('.callout__head svg')).not.toBeNull()
    expect(callout.querySelector('.callout__body')?.textContent).toBe('Only a message.')
  })
})
