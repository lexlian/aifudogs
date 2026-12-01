// SPDX-License-Identifier: Apache-2.0
/**
 * Service-account revocation (D-credential-staging).
 *
 * A service account presents a signed, scoped, expiring assertion; the data
 * plane verifies it with `JoseJwtVerifier` against the provider's JWKS. This
 * module owns the one thing the verifier cannot get from the token: the
 * **offline revocation snapshot** that rides in the signed policy bundle.
 *
 * The snapshot is what makes revocation work while the control plane is
 * unreachable. It is a seam, not a store: where the list lives (a table, a
 * cache, an admin API) is the deployment's choice.
 */

/**
 * A signed revocation snapshot, as it rides in the policy bundle.
 *
 * The data plane checks it locally: a revoked assertion is refused while the
 * control plane is unreachable, and the next bundle carries the revocation.
 */
export interface ServiceAccountRevocationSnapshot {
  /** A monotonic epoch; a lower epoch never replaces a higher one. */
  readonly epoch: number
  /** The revoked assertion ids, with the moment each would have expired. */
  readonly revoked: readonly { readonly jti: string; readonly principalId?: string; readonly expiresAt: string }[]
}

/**
 * Turn a snapshot into the `isRevoked` check the verifier takes.
 *
 * An entry whose `expiresAt` has passed is dropped: the assertion is dead on
 * its own `exp`, and keeping it would grow the snapshot forever. The check is
 * synchronous and local, so accepting an assertion never waits on a network
 * round trip.
 * @param snapshot - the bundle's revocation snapshot.
 * @param now - the clock, injected for tests.
 * @returns the check.
 */
export function offlineRevocationCheck(
  snapshot: ServiceAccountRevocationSnapshot | undefined,
  now: () => Date = () => new Date(),
): (jti: string) => boolean {
  if (snapshot === undefined) return () => false
  const at = now().getTime()
  const revoked = new Set(
    snapshot.revoked
      .filter(entry => new Date(entry.expiresAt).getTime() > at)
      .map(entry => entry.jti),
  )
  return (jti: string): boolean => revoked.has(jti)
}
