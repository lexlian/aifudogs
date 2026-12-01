// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs registry discover --provider <id>`.
 *
 * Discovery asks **one provider**, with **that provider's own credential**,
 * what its OpenAI-compatible `/models` endpoint lists. It is deliberately the
 * narrowest possible read:
 *
 * - it prints **ids only** — never a capability, a type, or a guess (the
 *   local catalogue is heterogeneous, so a model's kind cannot be inferred
 *   from the list);
 * - the credential comes from the provider's `credentialRef`, resolved through
 *   the same environment resolver the dispatch path uses, so the
 *   secret never enters the process twice;
 * - it performs no write. Curation is `registry generate` plus the operator.
 *
 * Prior art separates these two steps for the same reason: LiteLLM's Model
 * Discovery and FreeRouter's fetch-then-select both list first and let the
 * operator bind identity and capabilities afterwards.
 */

import { createEnvironmentCredentialResolver, credentialFromProvider } from '@aifudogs/gateway-routing'
import { listProviderModels } from '@aifudogs/gateway-provider'
import type { ModelProvider } from '@aifudogs/gateway-registry'
import { StartupError } from '../diagnostics.ts'

/**
 * The warning every discovery carries.
 *
 * It is part of the result — and of the `--json` document — so a script that
 * consumes the list cannot mistake it for a curated model catalogue.
 */
export const DISCOVERY_WARNING = 'the provider list carries ids only: capabilities are not inferred from it, so curate them in registry.yaml from a catalogue or an explicit flag'

/** One id a provider listed. */
export interface DiscoveredModel {
  /** The provider's model id, verbatim. */
  readonly id: string
  /** The `owned_by` field, when the provider reports one. */
  readonly ownedBy?: string
  /** The `max_model_len` field, when the provider reports one. */
  readonly maxModelLen?: number
}

/** A discovery's result. */
export interface DiscoveryReport {
  /** The provider the credentials belonged to. */
  readonly provider: string
  /** The endpoint that answered. */
  readonly baseUrl: string
  /** The credential reference that was resolved; never the value. */
  readonly credentialRef?: string
  /** The ids, in the order the provider listed them. */
  readonly models: readonly DiscoveredModel[]
  /** Whether any capability was derived from the listing (always false). */
  readonly capabilitiesInferred: false
  /** The curation warning, carried in-band for machine consumers. */
  readonly warning: string
}

/** The options a discovery runs with. */
export interface DiscoveryOptions {
  /** The provider declaration the credential and endpoint come from. */
  readonly provider: ModelProvider
  /** A credential-reference override; defaults to the provider's own. */
  readonly credentialRef?: string
  /** The `fetch` implementation, injected so the path is testable. */
  readonly fetch?: typeof fetch
  /** The environment the reference is resolved from. */
  readonly env?: NodeJS.ProcessEnv
  /** The request timeout; defaults to 10 s. */
  readonly timeoutMs?: number
}

/** A structured discovery failure. */
function discoveryError(cause: string, path: string, next: string, received?: string): StartupError {
  return new StartupError({
    stage: 'upstream',
    cause,
    path,
    ...(received !== undefined ? { received } : {}),
    expected: 'an OpenAI-compatible endpoint with a reachable /models route',
    resolvedConfig: path,
    next,
  })
}

/**
 * List the models one provider exposes.
 *
 * A provider with no `baseUrl` has no HTTP endpoint — only the built-in mock
 * can serve it — so discovery refuses rather than inventing one.
 * @param options - the provider, the endpoint override, and the transport.
 * @returns the ids and the curation warning.
 * @throws {StartupError} when the endpoint or credential is missing, or the
 *   request fails.
 */
export async function discoverProviderModels(options: DiscoveryOptions): Promise<DiscoveryReport> {
  const { provider } = options
  const baseUrl = provider.baseUrl
  if (baseUrl === undefined || baseUrl.length === 0) {
    throw discoveryError(
      `the provider "${provider.id}" declares no baseUrl, so it has no /models endpoint`,
      `providers.${provider.id}`,
      `add baseUrl to providers.${provider.id} in registry.yaml, or pass --base-url`,
    )
  }
  const credentialRef = options.credentialRef ?? provider.credentialRef
  const resolver = createEnvironmentCredentialResolver(options.env ?? process.env)
  const credentialTarget = credentialFromProvider(credentialRef === undefined ? {} : { credentialRef })

  let listed: Awaited<ReturnType<typeof listProviderModels>>
  try {
    listed = await listProviderModels({
      baseUrl,
      credential: { resolver, ...credentialTarget },
      fetch: (input, init) => (options.fetch ?? fetch)(input, { ...init, signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) }),
    })
  } catch (error) {
    throw discoveryError(
      `the model list of "${provider.id}" could not be read: ${error instanceof Error ? error.message : String(error)}`,
      baseUrl,
      `aifudogs registry discover --provider ${provider.id} --json`,
    )
  }

  const models = listed
    .filter(entry => entry.id.length > 0)
    .map(entry => ({
      id: entry.id,
      ...(entry.ownedBy !== undefined ? { ownedBy: entry.ownedBy } : {}),
      ...(entry.maxModelLen !== undefined ? { maxModelLen: entry.maxModelLen } : {}),
    }))
  return {
    provider: provider.id,
    baseUrl,
    ...(credentialRef !== undefined ? { credentialRef } : {}),
    models,
    capabilitiesInferred: false,
    warning: DISCOVERY_WARNING,
  }
}
