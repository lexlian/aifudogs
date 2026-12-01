// SPDX-License-Identifier: Apache-2.0
/**
 * Budget warning headers, shared by the two request surfaces.
 *
 * A warning is a header, not a body field: it must precede an SSE body, which
 * is why it cannot live in the response payload. One header per warning; the
 * phase has already suppressed repeats for the same (target, window).
 */

import type { ServerResponse } from 'node:http'
import { budgetFacts } from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'

/** Emit the warnings the `budget` phase recorded, before the response head. */
export function applyBudgetHeaders(res: ServerResponse, scope: RequestScope): void {
  const facts = budgetFacts(scope)
  if (facts === undefined || facts.warnings.length === 0) return
  res.setHeader('X-Gateway-Budget-Warning', facts.warnings.map(warning => warning.header))
}
