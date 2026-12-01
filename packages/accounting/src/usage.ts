// SPDX-License-Identifier: Apache-2.0
/**
 * Provider usage normalization is a **core** contract (D-BILL-3).
 *
 * It moved to `@aifudogs/gateway-core` so the live provider and HTTP paths can
 * call the same normalizer the conformance fixtures exercise. This module keeps
 * the accounting package's public surface stable.
 */

import { canonicalFromClasses, classesFromCanonical, estimateTextTokens, normalizeUsage, validateUsageShape } from '@aifudogs/gateway-core'
import type { ProviderUsageShape, UsageClasses, UsageShapeReport } from '@aifudogs/gateway-core'

export {
  canonicalFromClasses,
  classesFromCanonical,
  estimateTextTokens,
  normalizeUsage,
  validateUsageShape,
}
export type { ProviderUsageShape, UsageClasses, UsageShapeReport }
