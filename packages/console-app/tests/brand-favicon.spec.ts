// SPDX-License-Identifier: Apache-2.0
/**
 * The browser tab icon is a real asset served by the control plane, not a data
 * URL or an external request: the console's CSP allows only 'self' images.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const icon = readFileSync(new URL('../public/favicon.svg', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/styles/console.css', import.meta.url), 'utf8')

describe('the console favicon', () => {
  it('is linked from index.html as a same-origin SVG', () => {
    expect(html).toMatch(/<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg" \/>/)
  })

  it('is the gateway-guardian mark on a 64-unit grid', () => {
    expect(icon).toContain('viewBox="0 0 64 64"')
    expect(icon).toContain('stroke="currentColor"')
    expect(icon).toContain('<title>AIFUDogs — gateway guardians, v6 (enlarged eyes and feet)</title>')
    expect(icon).toContain('id="afd-guardian"')
    expect(icon).toContain('rx="11" stroke-width="1.6"')
  })

  it('is shown at 48px, vertically centred with the brand name', () => {
    expect(css).toMatch(/\.brand \{[^}]*align-items: center/)
    expect(css).toContain('.brand__icon { width: 48px; height: 48px; flex: none; }')
    expect(css).toContain('html[data-theme="dark"] .brand__icon { filter: invert(1) hue-rotate(180deg); }')
  })
})
