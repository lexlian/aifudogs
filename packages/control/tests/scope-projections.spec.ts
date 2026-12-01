// SPDX-License-Identifier: Apache-2.0
/**
 * The two scope projections behind an admission decision.
 *
 * An application's scope names its whole unit chain, and an
 * organization-wide admin's delegation covers the root subtree with the
 * `admin` capability. Both are what a policy grant is matched against, so the
 * field set (including an absent unit) is the contract, not just the values.
 */

import { describe, expect, it } from 'vitest'
import { applicationScope, orgDelegation } from '@aifudogs/gateway-control'

describe('scope projections', () => {
  it('projects an application onto its whole unit chain', () => {
    expect(applicationScope({
      orgId: 'org-1',
      departmentId: 'dept-1',
      teamId: 'team-1',
      projectId: 'proj-1',
      id: 'app-1',
    })).toEqual({
      orgId: 'org-1',
      departmentId: 'dept-1',
      teamId: 'team-1',
      projectId: 'proj-1',
      applicationId: 'app-1',
    })
  })

  it('omits a unit the application does not sit under', () => {
    expect(applicationScope({ orgId: 'org-1', id: 'app-2' }).departmentId).toBeUndefined()
  })

  it('gives an organization-wide admin the root subtree', () => {
    expect(orgDelegation('p-1', 'org-1')).toEqual({
      id: 'org-1:org:p-1',
      orgId: 'org-1',
      principalId: 'p-1',
      scopeUnitId: 'org-1',
      capability: 'admin',
    })
  })
})
