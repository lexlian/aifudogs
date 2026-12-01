// SPDX-License-Identifier: Apache-2.0
/**
 * Workload identity: SPIFFE (D-credential-staging).
 *
 * A workload proves itself with a certificate, not a bearer token. The
 * **terminator** — the listener's mTLS layer or a proxy in front of it —
 * verifies the peer certificate and forwards the verified SPIFFE id in
 * `x-aifudogs-spiffe-id`. The gateway does not terminate mTLS itself; it
 * accepts the header only from a socket in `trustedProxies`, re-checks the
 * trust domain, and maps the id through the deployment's directory.
 *
 * ```
 * spiffe://acme.internal/ns/gateway/sa/worker
 * ```
 *
 * The trust domain is configuration, not a claim: a certificate from another
 * domain never maps, even if its path looks right. The family is behind
 * `identity.workload.mtls` and is refused when the flag is off, so enabling
 * it is an explicit deployment decision.
 */

import type { FederatedClaims } from './principal.ts'

/** The options a workload verifier is built with. */
export interface WorkloadIdentityOptions {
  /** The SPIFFE trust domain, without the `spiffe://` prefix. */
  readonly trustDomain: string
  /**
   * Map a verified SPIFFE id onto the claims the chain resolver validates.
   *
   * Returning `undefined` is a deny: a workload with no directory mapping has
   * no chain. The trust domain and path are already verified when this runs.
   */
  readonly claimsFor: (spiffeId: string) => {
    readonly principalId: string
    readonly orgId: string
    readonly path: string
    readonly departmentId?: string
    readonly teamId?: string
    readonly projectId?: string
    readonly applicationId?: string
    readonly roles?: readonly string[]
    /** The direct model refs the entry grants. */
    readonly models?: readonly string[]
    /** The virtual models the entry grants. */
    readonly virtualModels?: readonly string[]
    /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
    readonly groups?: readonly string[]
    /** The operations the entry grants. */
    readonly operations?: readonly string[]
  } | undefined
}

/**
 * Build the verifier the principal resolver uses for the workload family.
 *
 * `verify` receives the SPIFFE id that a trusted mTLS terminator extracted;
 * it re-checks the trust domain, maps the id through the deployment's
 * directory, and returns the same claims shape every other family produces.
 * @param options - the trust domain and the directory mapping.
 * @returns the verifier.
 */
export function spiffeWorkloadVerifier(options: WorkloadIdentityOptions): {
  verify(token: string): Promise<FederatedClaims | undefined>
} {
  const prefix = `spiffe://${options.trustDomain}/`
  return {
    async verify(token: string) {
      if (!token.startsWith(prefix) || token.length === prefix.length) return undefined
      const claims = options.claimsFor(token)
      if (claims === undefined) return undefined
      return {
        principalId: claims.principalId,
        principalType: 'service_account',
        orgId: claims.orgId,
        path: claims.path,
        ...(claims.departmentId !== undefined ? { departmentId: claims.departmentId } : {}),
        ...(claims.teamId !== undefined ? { teamId: claims.teamId } : {}),
        ...(claims.projectId !== undefined ? { projectId: claims.projectId } : {}),
        ...(claims.applicationId !== undefined ? { applicationId: claims.applicationId } : {}),
        ...(claims.roles !== undefined ? { roles: claims.roles } : {}),
        // A workload has no claim set to match a rule against: the directory is
        // its entitlement, so the entry's lists travel on the claims and the
        // resolver's seam hands them to the chain unchanged.
        ...(claims.models !== undefined ? { models: claims.models } : {}),
        ...(claims.virtualModels !== undefined
          ? { virtualModels: claims.virtualModels }
          : claims.groups !== undefined ? { groups: claims.groups } : {}),
        ...(claims.operations !== undefined ? { operations: claims.operations } : {}),
      }
    },
  }
}
