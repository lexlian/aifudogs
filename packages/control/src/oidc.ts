// SPDX-License-Identifier: Apache-2.0
/**
 * The admin SSO round trip.
 *
 * The control plane's admins sign in through their IdP. `openid-client` is
 * the certified relying-party client; this module is the gateway's use of
 * it:
 *
 * ```
 * begin()      →  build the authorization URL (PKCE + state)
 * browser      →  the IdP's authorize endpoint
 * complete(url) →  exchange the code, fetch userinfo, map to the chain
 * ```
 *
 * The **flow** is control-plane only. The *result* — the user's chain — is a
 * valid data-plane credential, verified there by `JoseJwtVerifier` against
 * the same IdP's JWKS.
 *
 * The mock IdP in the tests is a real protocol peer, not a fake: discovery,
 * authorize, token, and userinfo all speak HTTP, so the round trip is
 * exercised end to end. Entra ID and a non-Microsoft IdP are the live
 * acceptance pair; the mock proves the protocol before a live IdP is
 * provisioned.
 */

import * as oidc from 'openid-client'
import type { UserInfoResponse } from 'openid-client'
import { mapClaims } from '@aifudogs/gateway-identity'
import type { ClaimMapping, FederatedClaims } from '@aifudogs/gateway-identity'

/** The options the SSO client is built with. */
export interface AdminOidcOptions {
  /** The IdP's issuer identifier. */
  readonly issuerUrl: string
  /** The client id the IdP issued. */
  readonly clientId: string
  /** The client secret, for a confidential client. */
  readonly clientSecret?: string
  /** The redirect URI the IdP sends the user back to. */
  readonly redirectUri: string
  /** The scopes requested; `openid profile email` by default. */
  readonly scope?: string
  /** How the userinfo claims map onto the chain. */
  readonly mapping: ClaimMapping
  /** Allow an `http://` issuer; for local IdPs and tests. */
  readonly allowHttp?: boolean
}

/** A prepared authorization request. */
export interface AuthorizationRedirect {
  /** The URL the browser should be sent to. */
  readonly url: URL
  /** The state the callback must echo. */
  readonly state: string
  /** The PKCE code verifier. */
  readonly codeVerifier: string
  /** The nonce, when a nonce is carried. */
  readonly nonce: string
}

/** The relying-party client. */
export class AdminOidcClient {
  private readonly options: AdminOidcOptions
  private readonly configuration: Promise<oidc.Configuration>

  constructor(options: AdminOidcOptions) {
    this.options = options
    this.configuration = oidc.discovery(
      new URL(options.issuerUrl),
      options.clientId,
      options.clientSecret ?? '',
      undefined,
      options.allowHttp === true ? { execute: [oidc.allowInsecureRequests] } : undefined,
    )
  }

  /**
   * Prepare an authorization request.
   *
   * The state and the PKCE verifier are minted here and must be echoed back
   * on the callback; the state is what proves the callback is the browser's,
   * and the verifier is what proves the code is the browser's.
   * @returns the redirect.
   */
  async begin(): Promise<AuthorizationRedirect> {
    const config = await this.configuration
    const state = oidc.randomState()
    const codeVerifier = oidc.randomPKCECodeVerifier()
    const nonce = oidc.randomNonce()
    const challenge = await oidc.calculatePKCECodeChallenge(codeVerifier)
    const url = oidc.buildAuthorizationUrl(config, {
      scope: this.options.scope ?? 'openid profile email',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: this.options.redirectUri,
      response_type: 'code',
    })
    return { url, state, codeVerifier, nonce }
  }

  /**
   * Complete the round trip from the callback URL.
   *
   * The callback carries the code; the code is exchanged with the PKCE
   * verifier, the expected state, and the nonce, and the userinfo endpoint
   * supplies the claims that map onto the principal chain. A mismatched
   * state or nonce, a failed exchange, or a userinfo that does not name an
   * organization all resolve to `undefined` — a failed sign-in.
   * @param callbackUrl - the URL the IdP redirected the browser to.
   * @param redirect - the authorization request that began the flow.
   * @returns the mapped claims, or `undefined`.
   */
  async complete(callbackUrl: URL, redirect: AuthorizationRedirect): Promise<FederatedClaims | undefined> {
    const config = await this.configuration
    // The token request's `redirect_uri` is derived from the callback URL, and
    // the IdP compares it byte for byte with the one the authorization request
    // carried. The HTTP layer only sees the request path, so its callback URL
    // carries a placeholder origin; rebase it onto the configured URI or a
    // strict IdP answers `invalid_grant: Incorrect redirect_uri`.
    const expected = new URL(this.options.redirectUri)
    const callback = new URL(`${expected.origin}${expected.pathname}${callbackUrl.search}`)
    const tokens = await oidc.authorizationCodeGrant(config, callback, {
      expectedState: redirect.state,
      expectedNonce: redirect.nonce,
      pkceCodeVerifier: redirect.codeVerifier,
    }, { redirect_uri: this.options.redirectUri })
    const idToken = tokens.claims()
    const userinfo: UserInfoResponse = await oidc.fetchUserInfo(
      config,
      tokens.access_token,
      idToken?.sub ?? oidc.skipSubjectCheck,
    )
    return mapClaims(userinfo as Parameters<typeof mapClaims>[0], this.options.mapping)
  }
}
