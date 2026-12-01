// SPDX-License-Identifier: Apache-2.0
/**
 * In-process coverage for `requestEventTarget`, the plugin's test/support seam.
 *
 * The built-artefact integration suite drives this helper inside a child Node
 * process, which V8 coverage cannot see. These cases register the shared,
 * parameterized scope-filter contract for this carrier directly in the Vitest
 * process. The assertions themselves live in one place —
 * `scope-filter-lifetime.spec.ts` — so the two helpers cannot drift.
 */

import { describeScopeFilter, requestEventTargetSeam } from './scope-filter-lifetime.spec.ts'

describeScopeFilter([requestEventTargetSeam])
