# Web Content Accessibility Guidelines (WCAG) 2.2

**Status:** implemented (console AA checks)
**Version:** WCAG 2.2, W3C Recommendation (5 October 2023)
**Canonical URL:** <https://www.w3.org/TR/WCAG22/>
**Licence:** W3C; this page is our summary.

## What it defines

WCAG is organised around four principles — **P**erceivable, **O**perable,
**U**nderstandable, **R**obust — with testable success criteria at levels A,
AA, and AAA. The console targets **AA**.

Criteria the console explicitly satisfies:

| Criterion | Requirement |
|---|---|
| **1.4.1 Use of Color** | Colour is never the only carrier of meaning; a state has a badge, icon, or text too. |
| **1.4.3 Contrast (Minimum)** | Body text ≥ 4.5:1; large text ≥ 3:1. |
| **1.4.11 Non-text Contrast** | UI components and focus indicators ≥ 3:1. |
| **2.1.1 Keyboard** | Every interactive control is reachable and operable by keyboard. |
| **2.4.7 Focus Visible** | The keyboard focus indicator is visible. |
| **2.5.8 Target Size (Minimum)** | Pointer targets ≥ 24×24 CSS pixels (with the specified exceptions). |
| **4.1.2 Name, Role, Value** | Every control has an accessible name and the right role/state. |

ARIA is used to expose roles and states that native HTML does not, not to
replace native semantics. The rule of thumb: native element first, ARIA only
when there is no native equivalent.

## How aifudogs uses it

| Concern | File |
|---|---|
| Design tokens and contrast rules | `packages/console-app/src/styles/console.css` |
| The console's accessibility rules | `packages/console-app/src/` |
| Lint gate for JSX accessibility | `config/lint/eslint.config.mjs` (`eslint-plugin-jsx-a11y`, `pnpm run lint:a11y`) |
| Four-state component and non-colour state cues | `packages/console-app/src/` |
| Screen manifest and capability gate | `packages/console-app/src/` |

The contrast ratios are computed from the `--afd-*` token values, not asserted
by eye. A state is never encoded by colour alone: the badge, icon, and text
carry the same information.

## Conformance notes

- WCAG 2.2 is the target; 2.1 criteria remain in force because 2.2 is
  cumulative.
- The lint gate catches common JSX mistakes (click handler without a key
  handler, missing alt text), not every criterion; the evidence document and
  manual checks cover the rest.
- The console's live channel and cookie session are accessibility-relevant:
  `EventSource` reconnection must not steal focus or announce every update.

## References

- WCAG 2.2: <https://www.w3.org/TR/WCAG22/>
- WAI-ARIA: <https://www.w3.org/TR/wai-aria-1.2/>
- ARIA Authoring Practices: <https://www.w3.org/WAI/ARIA/apg/>
- Local: `config/lint/eslint.config.mjs`
