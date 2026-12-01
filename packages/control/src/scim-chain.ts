// SPDX-License-Identifier: Apache-2.0
/**
 * SCIM → principal chain at sign-in.
 *
 * SCIM provisions users and groups; the IdP proves who is signing in. This is
 * the seam between the two: when a provisioned user matches the authenticated
 * principal, the directory's organization/department/roles are the chain
 * the session carries.
 *
 * **Provisioning is authoritative when it exists.** A user the directory
 * knows must resolve through the directory, even if the IdP's claims happen to
 * carry an organization. That is what makes "remove the group" an offboarding
 * action rather than a hint: an incomplete SCIM mapping is a deny, not a
 * fallback to the claims. A user the directory does not know keeps the
 * IdP's own mapping, so a deployment that has not adopted SCIM is unchanged.
 *
 * The join key is the login name (`preferred_username` in the Keycloak
 * fixture), with the IdP's external id as the fallback.
 */

import { ScimDirectory, applyDirectory } from '@aifudogs/gateway-identity'
import type { FederatedClaims, ScimSnapshot } from '@aifudogs/gateway-identity'

/** The one store method the resolver needs. */
export interface ScimChainSource {
  /** Load a tenant's provisioned directory, or `undefined` when none exists. */
  loadScim(scope: { readonly orgId: string }): Promise<ScimSnapshot | undefined>
}

/**
 * Build the resolver the control plane's OIDC callback calls.
 *
 * The returned function is called *after* the IdP has authenticated the
 * caller and *before* a session is minted. It delegates to the identity
 * package's {@link applyDirectory}, so the control plane and the data plane
 * apply the same rules — including `active:false` — to the same snapshot.
 * @param source - the store's SCIM snapshot reader.
 * @returns the resolver: the chain to mint, or `undefined` to deny.
 */
export function scimChainResolver(
  source: ScimChainSource,
): (claims: FederatedClaims) => Promise<FederatedClaims | undefined> {
  return async (claims) => {
    const snapshot = await source.loadScim({ orgId: claims.orgId })
    // No directory for this tenant: keep the IdP mapping, unchanged.
    if (snapshot === undefined) return claims
    const directory = new ScimDirectory()
    directory.restore(snapshot)
    // One seam with the data plane: known user → the directory's chain (or a
    // deny when the mapping is incomplete or the account is inactive); an
    // unknown principal keeps the IdP mapping.
    return applyDirectory(claims, directory)
  }
}
