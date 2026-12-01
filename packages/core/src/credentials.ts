// SPDX-License-Identifier: Apache-2.0
/**
 * Credential injection at dispatch — the single mechanism.
 *
 * A route carries a **reference** — an environment-variable name — never a
 * value. The resolver turns the reference into a secret once per dispatch,
 * and the secret goes into a request header only:
 *
 * - it is never placed in a request body;
 * - it is never returned in a route, a trace, or a log line;
 * - {@link redactHeaders} is the only way a header bag is made loggable.
 *
 * ## One implementation
 *
 * This module is the **only** place a credential header is built and the only
 * place one is redacted. A provider adapter must call
 * {@link injectCredential} with a target from {@link credentialFromProvider}
 * rather than assembling an `authorization` header itself; a second builder is
 * how a provider key ends up on the wrong header, unredacted, or in a body.
 *
 * The module lives in `@aifudogs/gateway-core` on purpose (D71): both the
 * provider adapter and the routing package depend on core, so neither has to
 * pass a credential policy around in a data type to keep the graph acyclic.
 *
 * The resolver interface is structural, so the harness's `ctx.credentials`
 * service (`resolve(ref) → { value, source }`) plugs in without this package
 * importing the credential implementation.
 */

import { GatewayError } from './errors.ts'

/** The structural shape of `dsh-credentials`' provider. */
export interface CredentialProviderLike {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>
}

/** A resolved credential reference. */
export interface CredentialResolver {
  /**
   * Resolve one reference.
   * @param ref - the environment-variable-style reference.
   * @returns the secret, or `undefined` when it is not configured.
   */
  resolve(ref: string): Promise<string | undefined>
}

/** The route facts injection needs. */
export interface CredentialTarget {
  /** The credential reference; absent for a local route. */
  readonly credentialRef?: string
  /** The header name; defaults to `authorization`. */
  readonly header?: string
  /** The value prefix; defaults to `Bearer `. */
  readonly prefix?: string
}

/**
 * A provider descriptor's credential facts.
 *
 * One spelling (`credentialRef`): the registry's provider descriptor already
 * carries it, and the pre-D71 `apiKeyRef` alias is gone so a caller cannot
 * supply two names for one fact.
 */
export interface ProviderCredentialDescriptor {
  /** The credential reference. */
  readonly credentialRef?: string
  /** The header name; defaults to `authorization`. */
  readonly header?: string
  /** The value prefix; defaults to `Bearer `. */
  readonly prefix?: string
}

/** The headers a dispatch sends for one target. */
export interface InjectedCredential {
  /** The base headers with the credential applied; no secret when unset. */
  readonly headers: Record<string, string>
  /** The reference that was resolved, for diagnostics; never the value. */
  readonly credentialRef?: string
}

/**
 * Resolve references from the process environment.
 * @param env - the environment, injected for tests.
 * @returns the resolver.
 */
export function createEnvironmentCredentialResolver(env: NodeJS.ProcessEnv = process.env): CredentialResolver {
  return {
    async resolve(ref: string): Promise<string | undefined> {
      const value = env[ref]
      return typeof value === 'string' && value.length > 0 ? value : undefined
    },
  }
}

/**
 * Resolve references from a fixed record.
 * @param entries - the reference-to-value map.
 * @returns the resolver.
 */
export function createStaticCredentialResolver(entries: Readonly<Record<string, string>>): CredentialResolver {
  return {
    async resolve(ref: string): Promise<string | undefined> {
      return entries[ref]
    },
  }
}

/**
 * Adapt the harness's credential seam (`ctx.credentials`).
 * @param provider - the credential provider.
 * @returns the resolver.
 */
export function createProviderCredentialResolver(provider: CredentialProviderLike): CredentialResolver {
  return {
    async resolve(ref: string): Promise<string | undefined> {
      const resolved = await provider.resolve(ref)
      return resolved?.value
    },
  }
}

/**
 * Map a provider descriptor to the target injection needs.
 *
 * A descriptor with no reference is a local route: it yields a target with no
 * `credentialRef`, and {@link injectCredential} then sends no authorization at
 * all.
 * @param provider - the provider descriptor.
 * @returns the credential target.
 */
export function credentialFromProvider(provider: ProviderCredentialDescriptor): CredentialTarget {
  const ref = provider.credentialRef
  return {
    ...(ref !== undefined && ref.length > 0 ? { credentialRef: ref } : {}),
    ...(provider.header !== undefined ? { header: provider.header } : {}),
    ...(provider.prefix !== undefined ? { prefix: provider.prefix } : {}),
  }
}

/**
 * Set a header, replacing any existing spelling that differs only in case.
 *
 * HTTP header names are case-insensitive; leaving both `Authorization` and
 * `authorization` in the bag would send the stale value alongside the new one.
 */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase()
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower) delete headers[existing]
  }
  headers[name] = value
}

/**
 * Build the dispatch headers for a route.
 *
 * A local route has no reference and gets no authorization header at all —
 * the absence is not a credential fault. The credential is applied
 * over the caller's base headers, so the adapter has one header bag to send.
 * @param target - the route's credential facts.
 * @param resolver - the resolver.
 * @param baseHeaders - headers the dispatch already needs (content type, etc.).
 * @returns the headers to send, and the reference for diagnostics.
 * @throws {GatewayError} when a configured reference cannot be resolved.
 */
export async function injectCredential(
  target: CredentialTarget,
  resolver: CredentialResolver,
  baseHeaders: Readonly<Record<string, string>> = {},
): Promise<InjectedCredential> {
  const headers: Record<string, string> = { ...baseHeaders }
  if (target.credentialRef === undefined || target.credentialRef.length === 0) {
    const credentialHeader = (target.header ?? 'authorization').toLowerCase()
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === credentialHeader) delete headers[existing]
    }
    return { headers }
  }
  const value = await resolver.resolve(target.credentialRef)
  if (value === undefined || value.length === 0) {
    throw new GatewayError('upstream_error', `the provider credential "${target.credentialRef}" is not configured`, {
      credentialRef: target.credentialRef,
      // The gateway's own configuration is incomplete, not the provider's
      // fault: the routing table maps `config` to give-up, so a missing
      // credential fails closed instead of failing over.
      class: 'config',
    })
  }
  setHeader(headers, target.header ?? 'authorization', `${target.prefix ?? 'Bearer '}${value}`)
  return { headers, credentialRef: target.credentialRef }
}

/** The headers whose values must never be logged, matched case-insensitively. */
const SECRET_HEADERS = /^(?:authorization|proxy-authorization|x-api-key|api-key|openai-api-key|cookie|set-cookie)$/i

/**
 * Redact a header bag for logging.
 * @param headers - the headers.
 * @returns a copy whose secret values are replaced.
 */
export function redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const redacted: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] = SECRET_HEADERS.test(name) ? '[redacted]' : value
  }
  return redacted
}

/** Strip a credential scheme (`Bearer `, `Basic `, `Token `) from a value. */
function secretOf(headerValue: string): string {
  return headerValue.trim().replace(/^[A-Za-z][\w.-]*\s+/, '')
}

/**
 * Assert a serialized body carries no secret from the given header bag.
 *
 * Used on the dispatch path in tests and as a defensive check: a provider
 * adapter must never copy an authorization value into JSON. Both the full
 * header value and the value without its scheme are checked.
 * @param body - the serialized request body.
 * @param headers - the headers being sent.
 * @returns whether the body is clean.
 */
export function bodyCarriesNoSecret(body: string, headers: Readonly<Record<string, string>>): boolean {
  for (const [name, value] of Object.entries(headers)) {
    if (!SECRET_HEADERS.test(name)) continue
    const trimmed = value.trim()
    const secret = secretOf(trimmed)
    if (trimmed.length > 0 && body.includes(trimmed)) return false
    if (secret.length > 0 && body.includes(secret)) return false
  }
  return true
}
