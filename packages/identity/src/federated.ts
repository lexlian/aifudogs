// SPDX-License-Identifier: Apache-2.0
/**
 * Federated identity.
 *
 * A federated bearer token is a valid **data-plane** credential: the gateway
 * verifies it against the IdP's JWKS and resolves it into the same principal
 * chain a virtual key resolves to. The IdP *flow* is control-plane only —
 * that is where `openid-client` lives.
 *
 * **The hot path performs no network I/O once warm.** The JWKS is fetched
 * once and cached; verification is a local signature check. A key the cache
 * does not hold (`ERR_JWKS_NO_MATCHING_KEY`) triggers exactly one refresh —
 * subject to `jose`'s cooldown — and never a silent fallback to "skip
 * verification".
 */

import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import type { JWTVerifyGetKey, JWTPayload } from 'jose'
import type { FederatedClaims, FederatedVerifier } from './principal.ts'

/** How the IdP's claims map onto the principal chain. */
export interface ClaimMapping {
  /** The claim carrying the principal id; defaults to `sub`. */
  readonly principalId?: string
  /** The claim carrying `user` or `service_account`; defaults to `principal_type`. */
  readonly principalType?: string
  /**
   * The principal type when the payload carries no type claim.
   *
   * The family decides this, not the token: a service-account assertion is a
   * machine credential and standard assertions do not repeat the fact, while
   * an OIDC token is a human sign-in. Defaulting both to `user` attributes a
   * machine as a human (and a human as a machine in the other direction), so
   * each family states which side it admits. Defaults to `user`.
   */
  readonly defaultPrincipalType?: 'user' | 'service_account'
  /** The claim carrying the organization. Required. */
  readonly orgId: string
  /** The claim carrying the department. */
  readonly departmentId?: string
  /** The claim carrying the team. */
  readonly teamId?: string
  /** The claim carrying the project. */
  readonly projectId?: string
  /** The claim carrying the application. */
  readonly applicationId?: string
  /** The claim carrying the caller's permitted data-residency region (D74). */
  readonly dataRegion?: string
  /** The claim carrying the roles; a space- or comma-separated list. */
  readonly roles?: string
  /** The claim carrying a materialized org-unit path (D26). */
  readonly path?: string
}

/** The options the verifier is built with. */
export interface JoseJwtVerifierOptions {
  /** The expected issuer. */
  readonly issuer: string
  /** The expected audience. */
  readonly audience: string
  /** The JWKS endpoint. */
  readonly jwksUri: string
  /** How the claims map onto the chain. */
  readonly mapping: ClaimMapping
  /** The clock-skew tolerance, in seconds; defaults to 5. */
  readonly clockToleranceSec?: number
  /**
   * The minimum interval between refetches, in milliseconds. `jose` defaults
   * to 30 s, which is the right production value: it keeps a hostile stream
   * of unknown `kid`s from becoming a refresh storm.
   */
  readonly cooldownMs?: number
  /** The JWKS fetch implementation; the default is `jose`'s remote set. */
  readonly jwks?: JWTVerifyGetKey
  /**
   * Whether an assertion id has been revoked (D-credential-staging).
   *
   * The check runs after signature and expiry verification and before the
   * claims are mapped, so a revoked service-account assertion is refused for
   * the rest of its bounded lifetime — including while the control plane is
   * unreachable, because the denylist rides in the signed bundle.
   */
  readonly isRevoked?: (jti: string) => boolean | Promise<boolean>
  /**
   * Require a `jti` claim.
   *
   * A service-account assertion without an id cannot be revoked, so the
   * family refuses it. OIDC tokens commonly omit `jti`; the default is off.
   */
  readonly requireJti?: boolean
  /**
   * Require a numeric `exp` and `iat` claim.
   *
   * `jose` validates `exp` only when it is present, so a token without one
   * verifies forever — a static secret with extra steps. A service-account
   * family must refuse it, and so must the assertion's issuance date, which
   * is what lets an operator see how long the credential has lived. Without
   * `iat` a token cannot be dated at all. Defaults to off for OIDC, whose
   * providers always send both.
   */
  readonly requireLifetime?: boolean
  /**
   * Require the mapped scope/role claim to carry at least one entry.
   *
   * A machine credential with no scopes proves an identity and authorizes
   * nothing; the family refuses it rather than admitting a principal with an
   * empty role list. Defaults to off.
   */
  readonly requireScopes?: boolean
}

/** A string claim, when it is one. */
function stringClaim(payload: JWTPayload, name: string | undefined): string | undefined {
  if (name === undefined) return undefined
  const value = payload[name]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * The claim values an entitlement rule can match.
 *
 * The token is the only place a federated credential's attributes live, so the
 * whole payload is copied: a string claim becomes a one-element value, an array
 * claim keeps its string elements, and every other value is skipped — a rule
 * matches strings, and a number or an object would be a claim nothing could
 * name. A mixed array keeps its strings rather than being dropped, because one
 * stray element must not silently unmatch the claim.
 *
 * The data-plane verifier attaches this; {@link mapClaims} deliberately does
 * not, because the control plane's sign-in flow uses it to build an admin
 * session payload that has no use for the token's remaining claims.
 * @param payload - the verified payload.
 * @returns the attributes, or `undefined` when the token carried none.
 */
function attributesOf(payload: JWTPayload): Readonly<Record<string, string | readonly string[]>> | undefined {
  const attributes: Record<string, string | readonly string[]> = {}
  for (const [name, value] of Object.entries(payload)) {
    if (typeof value === 'string') {
      attributes[name] = value
      continue
    }
    if (!Array.isArray(value)) continue
    const strings = value.filter((entry): entry is string => typeof entry === 'string')
    if (strings.length > 0) attributes[name] = strings
  }
  return Object.keys(attributes).length > 0 ? attributes : undefined
}

/**
 * Map a verified token's payload onto the principal chain's claims.
 *
 * A payload that does not carry the organization is not mapped: the chain
 * would be incomplete, and an incomplete chain is a deny, not a partial
 * grant.
 * @param payload - the verified payload.
 * @param mapping - the claim mapping.
 * @returns the claims, or `undefined` when the payload is incomplete.
 */
export function mapClaims(payload: JWTPayload, mapping: ClaimMapping): FederatedClaims | undefined {
  const orgId = stringClaim(payload, mapping.orgId)
  if (orgId === undefined) return undefined
  const principalId = stringClaim(payload, mapping.principalId ?? 'sub')
  if (principalId === undefined) return undefined
  const declaredType = stringClaim(payload, mapping.principalType ?? 'principal_type')
  // A claim the family does not recognise is not a type; the family's own
  // default applies, never a silent promotion to `user`.
  const principalType = declaredType === 'service_account' || declaredType === 'user'
    ? declaredType
    : (mapping.defaultPrincipalType ?? 'user')
  // An OIDC token carries roles as a space/comma string; a service-account
  // assertion carries `scp` as an array. Both are the same fact, and dropping
  // the array silently removed every scope from the live family.
  const rolesClaim = mapping.roles === undefined ? undefined : payload[mapping.roles]
  const roles = typeof rolesClaim === 'string'
    ? rolesClaim.split(/[\s,]+/).filter(entry => entry.length > 0)
    : Array.isArray(rolesClaim)
      ? rolesClaim.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : []
  const departmentId = stringClaim(payload, mapping.departmentId)
  const teamId = stringClaim(payload, mapping.teamId)
  const projectId = stringClaim(payload, mapping.projectId)
  const applicationId = stringClaim(payload, mapping.applicationId)
  const path = stringClaim(payload, mapping.path)
  const dataRegion = stringClaim(payload, mapping.dataRegion)
  return {
    principalId,
    principalType,
    orgId,
    ...(departmentId !== undefined ? { departmentId } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(applicationId !== undefined ? { applicationId } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(dataRegion !== undefined ? { dataRegion } : {}),
    ...(roles.length > 0 ? { roles } : {}),
  }
}

/**
 * The JWKS-backed bearer verifier.
 *
 * The verifier is the data plane's federated credential family: it verifies
 * a token, maps its claims onto the chain, and hands the result to the
 * principal resolver.
 */
export class JoseJwtVerifier implements FederatedVerifier {
  private readonly options: JoseJwtVerifierOptions
  private readonly jwks: JWTVerifyGetKey
  private fetches = 0

  constructor(options: JoseJwtVerifierOptions) {
    this.options = options
    this.jwks = options.jwks ?? createRemoteJWKSet(new URL(options.jwksUri), {
      // Counting the real fetches is the only accurate refresh metric: the
      // remote set decides when to refetch, so a counter incremented on a
      // failed verification measures failures, not refreshes.
      [customFetch]: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        this.fetches++
        return fetch(input, init)
      },
      ...(options.cooldownMs !== undefined ? { cooldownDuration: options.cooldownMs } : {}),
    })
  }

  /** How many times the JWKS was fetched: the initial load plus each refresh. */
  get refreshCount(): number {
    return this.fetches
  }

  /**
   * Verify a token and map its claims.
   *
   * A token that fails verification, is expired, or is not addressed to this
   * gateway returns `undefined` — a deny. There is no path here that returns
   * claims for an unverified token.
   *
   * Only an unknown key earns a second attempt. An expired token, a wrong
   * audience, or a bad signature is a deny on the first failure — retrying
   * those would double the cost of the most common failure and could not
   * change the outcome.
   * @param token - the bearer token.
   * @returns the claims, or `undefined`.
   */
  async verify(token: string): Promise<FederatedClaims | undefined> {
    try {
      return await this.verifyOnce(token)
    } catch (error) {
      if (codeOf(error) !== 'ERR_JWKS_NO_MATCHING_KEY') return undefined
      // The key may have rotated. `jose` refetches on a miss, within its
      // cooldown; the second call either finds the key or denies.
      try {
        return await this.verifyOnce(token)
      } catch {
        return undefined
      }
    }
  }

  /** One verification attempt. */
  private async verifyOnce(token: string): Promise<FederatedClaims | undefined> {
    const { payload } = await jwtVerify(token, this.jwks, {
      issuer: this.options.issuer,
      audience: this.options.audience,
      clockTolerance: this.options.clockToleranceSec ?? 5,
    })
    // `jose` enforces `exp` only when the claim exists. A family that requires
    // a lifetime refuses the token here, so an omitted `exp` and an expired
    // `exp` are the same deny — never a permanent credential.
    if (this.options.requireLifetime === true) {
      if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number') return undefined
    }
    const jti = typeof payload.jti === 'string' && payload.jti.length > 0 ? payload.jti : undefined
    if (this.options.requireJti === true && jti === undefined) return undefined
    if (jti !== undefined && this.options.isRevoked !== undefined && await this.options.isRevoked(jti)) {
      return undefined
    }
    const claims = mapClaims(payload, this.options.mapping)
    if (claims === undefined) return undefined
    if (this.options.requireScopes === true && (claims.roles === undefined || claims.roles.length === 0)) {
      return undefined
    }
    // The claim values the family's entitlement rules match. They
    // are attached here, after every verification gate, so an unverified token
    // can never contribute one.
    const attributes = attributesOf(payload)
    return attributes === undefined ? claims : { ...claims, attributes }
  }
}

/** The `code` a `jose` error carries, when it carries one. */
function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code as string | undefined
    : undefined
}
