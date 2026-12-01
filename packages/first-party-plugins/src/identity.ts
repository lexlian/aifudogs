// SPDX-License-Identifier: Apache-2.0
/**
 * Admission identity plugins (D29, D31).
 *
 * Every one of these is an `auth`-phase plugin: it receives the admission
 * record, never the parsed request, and it **assigns** the principal the rest
 * of the request acts as. A missing or invalid credential is not an exception —
 * it is the absence of an assignment, which the runtime reports as
 * `unauthenticated`.
 *
 * **There is no anonymous plugin.** An enterprise gateway inside the perimeter
 * still faces untrusted callers, so a deployment without a configured
 * credential family refuses every data-plane request. Development configures a
 * plaintext key through {@link apiKeyIdentity} (D31), and the composition root
 * pins that mode to a loopback listener.
 */

import { timingSafeEqual } from 'node:crypto'
import type { HeaderBag, Principal } from '@aifudogs/gateway-core'
import { buildChain, extractCredential, principalOf, toPrincipal } from '@aifudogs/gateway-identity'
import type { LocalIdentity } from '@aifudogs/gateway-identity'
import { definePlugin } from '@aifudogs/gateway-plugin'
import type { AdmissionInput, GatewayPlugin } from '@aifudogs/gateway-plugin'

/**
 * The header a trusted mTLS terminator uses to forward a verified SPIFFE id.
 *
 * It is read only when the admission record already says the peer is a
 * configured trusted proxy; a client-supplied header on a direct connection
 * is ignored, so a bearer cannot claim the workload family.
 */
export const WORKLOAD_IDENTITY_HEADER = 'x-aifudogs-spiffe-id'

/** Read the forwarded workload identity, when there is exactly one. */
function workloadIdentityOf(headers: HeaderBag): string | undefined {
  const value = headers[WORKLOAD_IDENTITY_HEADER]
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' && first.length > 0 ? first : undefined
}

/** One plaintext key a development deployment accepts (D31). */
export interface DevApiKey {
  /** The key the caller presents. Readable on purpose: it is a development key. */
  readonly key: string
  /** The tenant the key belongs to. */
  readonly tenant: string
  /** The principal the key represents; defaults to the tenant. */
  readonly principalId?: string
  /**
   * The application the key belongs to, when it is scoped to one.
   *
   * An org-scope node for attribution, not a role. A key carries no roles: its
   * authority is its entitlement.
   */
  readonly application?: string
  /** The budget tag the key is bound to (D27). @deprecated Use {@link budgetTags}. */
  readonly budgetTag?: string
  /** The budget tags the key is gated by; 0-N, flat. */
  readonly budgetTags?: readonly string[]
  /** The direct model refs (`<provider>/<model>`) the key may call. */
  readonly models?: readonly string[]
  /** The virtual models the key is entitled through. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations the key may invoke, or `['All']`. */
  readonly operations?: readonly string[]
  /** The caller's permitted data-residency region (D74). */
  readonly dataRegion?: string
}

/** The options the plaintext-key plugin takes. */
export interface ApiKeyIdentityOptions {
  /** The plugin name; defaults to `identity.api-key`. */
  readonly name?: string
  /** The keys the deployment accepts. At least one. */
  readonly keys: readonly DevApiKey[]
}

/** The options the resolver-adapter plugin takes. */
export interface IdentityPluginOptions {
  /** The plugin name; defaults to `identity.resolver`. */
  readonly name?: string
  /**
   * Resolve the principal from the admission record.
   *
   * Returning `undefined` means "no credential I recognise" — not an error.
   * Throwing means the resolver itself is broken; the request is refused as
   * `unavailable` rather than as a bad credential.
   */
  readonly resolve: (admission: AdmissionInput) => Promise<Principal | undefined> | Principal | undefined
}

/** Compare two secrets without leaking their contents through timing. */
function sameSecret(presented: string, expected: string): boolean {
  const left = Buffer.from(presented, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Validate a plaintext key set at construction.
 * @param keys - the configured keys.
 * @throws {Error} when a key is unusable or duplicated.
 */
function assertUsableKeys(keys: readonly DevApiKey[]): void {
  if (keys.length === 0) throw new Error('a plaintext key set must declare at least one key')
  const seen = new Set<string>()
  for (const entry of keys) {
    if (entry.key.length === 0) throw new Error('a plaintext key must not be empty')
    if (!entry.key.startsWith('sk-gw-')) {
      // The shared extractor recognises a virtual key by its prefix.
      throw new Error(`the development key "${entry.principalId ?? entry.key}" must start with sk-gw-`)
    }
    if (entry.tenant.length === 0) throw new Error(`the key "${entry.principalId ?? entry.key}" must name a tenant`)
    if (seen.has(entry.key)) throw new Error('the plaintext key set declares the same key twice')
    seen.add(entry.key)
  }
}

/**
 * Build a principal from a configured key.
 * @param entry - the key.
 * @returns the principal.
 */
function principalOfKey(entry: DevApiKey): Principal {
  const budgetTags = entry.budgetTags ?? (entry.budgetTag === undefined ? undefined : [entry.budgetTag])
  const chain = buildChain({
    orgId: entry.tenant,
    ...(entry.application !== undefined ? { applicationId: entry.application } : {}),
    keyId: 'dev-key',
    principalId: entry.principalId ?? entry.tenant,
    principalType: 'user',
    roles: [],
    ...(entry.budgetTag !== undefined ? { budgetTagId: entry.budgetTag } : {}),
    ...(budgetTags !== undefined ? { budgetTags } : {}),
    ...(entry.models !== undefined ? { models: entry.models } : {}),
    ...(entry.virtualModels !== undefined
      ? { virtualModels: entry.virtualModels }
      : entry.groups !== undefined ? { groups: entry.groups } : {}),
    ...(entry.operations !== undefined ? { operations: entry.operations } : {}),
    ...(entry.dataRegion !== undefined ? { dataRegion: entry.dataRegion } : {}),
  })
  return {
    ...toPrincipal(chain),
    credentialFamily: 'virtual_key',
    attributed: true,
  }
}

/**
 * The development identity plugin: a plaintext key set (D31).
 *
 * Intended for a loopback listener only; the composition root refuses to bind
 * it elsewhere. The keys are compared in constant time, and every entry is
 * compared even after a match so the response time does not reveal a position.
 * @param options - the keys.
 * @returns the plugin.
 */
export function apiKeyIdentity(options: ApiKeyIdentityOptions): GatewayPlugin {
  assertUsableKeys(options.keys)
  return definePlugin({
    name: options.name ?? 'identity.api-key',
    phase: 'auth',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('auth', (admission) => {
        // One extractor with the identity file mode: `x-api-key` wins, and a
        // development key is a virtual-key shaped credential (`sk-gw-…`).
        const evidence = extractCredential(admission.headers)
        if (evidence === undefined || evidence.family !== 'virtual_key') return
        const presented = evidence.presented
        let matched: DevApiKey | undefined
        for (const entry of options.keys) {
          if (sameSecret(presented, entry.key)) matched = entry
        }
        if (matched !== undefined) admission.assign(principalOfKey(matched))
      })
    },
  })
}

/**
 * Adapt any principal resolver into the `auth` phase.
 *
 * This is the seam the composition root uses for the virtual-key and federated
 * families: {@link LocalIdentity} already resolves the org tree, the key
 * records, and the OIDC verifier, so the plugin only has to place its answer
 * on the admission record.
 * @param options - the resolver.
 * @returns the plugin.
 */
export function identityPlugin(options: IdentityPluginOptions): GatewayPlugin {
  return definePlugin({
    name: options.name ?? 'identity.resolver',
    phase: 'auth',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('auth', async (admission) => {
        const principal = await options.resolve(admission)
        if (principal !== undefined) admission.assign(principal)
      })
    },
  })
}

/**
 * Admit the callers the local identity file describes.
 *
 * The identity service does the work — extraction, virtual-key verification,
 * the federated verifier, the org tree — and this plugin only hands it the
 * transport facts. A resolver outage throws, which admission reports as
 * `unavailable` rather than as a bad credential.
 * @param identity - the local identity service.
 * @param options - the plugin name.
 * @returns the plugin.
 */
export function localIdentityPlugin(
  identity: LocalIdentity,
  options: { readonly name?: string } = {},
): GatewayPlugin {
  return identityPlugin({
    name: options.name ?? 'identity.local',
    resolve: async (admission) => {
      // D-credential-staging: workload identity is selected by the transport,
      // never by a bearer. Only a trusted proxy's verdict is accepted, and
      // the id it forwards is verified against the configured trust domain by
      // `authenticateWorkload`; a direct caller cannot claim the family.
      const forwarded = admission.trusted ? workloadIdentityOf(admission.headers) : undefined
      const resolution = forwarded !== undefined
        ? await identity.authenticateWorkload(forwarded)
        : await identity.authenticate(admission.headers, admission.clientAddress)
      if (resolution === undefined) return undefined
      // D-bundle-atomicity: pin the identity generation the chain resolved
      // from, so authorization cannot apply a newer snapshot to it.
      return { ...principalOf(resolution), policyGeneration: identity.generation }
    },
  })
}
