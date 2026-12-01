// SPDX-License-Identifier: Apache-2.0
/**
 * The console's static accessibility gate (D61).
 *
 * `axe-core` and every wrapper around it are MPL-2.0 and denied by the licence
 * boundary, so the console proves accessibility with measured contrast, a
 * scripted keyboard traversal and this lint pass. ESLint is used **only** for
 * `eslint-plugin-jsx-a11y`; the repository's general lint stays oxlint.
 *
 * The rules are the plugin's recommended set. They catch the structural
 * failures a reviewer can miss — an image without alt text, a label that names
 * no control, a click handler on a non-interactive element, an invalid ARIA
 * prop — not the things that need a person: the reading order, the announced
 * name, or whether a live region is intelligible.
 */

import jsxA11y from 'eslint-plugin-jsx-a11y'
import tsParser from '@typescript-eslint/parser'

export default [
  {
    files: ['packages/console-app/src/**/*.tsx'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    plugins: { 'jsx-a11y': jsxA11y },
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
    },
  },
  {
    // The native <dialog> closes on a backdrop click as a convenience. Escape
    // (which fires `cancel`) and the Close button are the keyboard path, and
    // the element owns the focus trap, so the two rules' premise — that the
    // click handler is the only way in — does not hold for this element.
    files: ['packages/console-app/src/components/ui/Dialog.tsx'],
    rules: {
      'jsx-a11y/click-events-have-key-events': 'off',
      'jsx-a11y/no-noninteractive-element-interactions': 'off',
    },
  },
]
