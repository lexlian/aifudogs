// SPDX-License-Identifier: Apache-2.0
/**
 * The identity half of the composition root.
 *
 * `startGateway` used to interleave identity wiring with policy, budget and
 * registry setup: federated config validation and verifier construction, the
 * distributed identity, the local file identity and the plugin selection were
 * four blocks separated by unrelated startup. This module composes identity in
 * one place, so a new credential family is a verifier plus a config block here
 * rather than an edit in the middle of the request path's assembly.
 *
 * Only identity is built here. Policy, budgets, the registry and the cache stay
 * in `serve.ts`; the policy callback installs the bundle's identity snapshot
 * and then reports the bundle's revocation list through
 * {@link IdentityStack.setRevocation}.
 */

import { resolve } from 'node:path'
import {
  JoseJwtVerifier,
  LocalIdentity,
  entitlementFromRules,
  offlineRevocationCheck,
  spiffeWorkloadVerifier,
} from '@aifudogs/gateway-identity'
import type {
  FederatedClaims,
  FederatedEntitlementEvaluator,
  FederatedEntitlementGrant,
  FederatedEntitlementRule,
  FederatedVerifier,
  ServiceAccountRevocationSnapshot,
} from '@aifudogs/gateway-identity'
import { apiKeyIdentity, localIdentityPlugin } from '@aifudogs/gateway-first-party-plugins'
import type { GatewayPlugin } from '@aifudogs/gateway-plugin'
import { t } from '@aifudogs/gateway-i18n'
import { StartupError } from './diagnostics.ts'
import {
  apiKeysConfig,
  federatedOidcConfig,
  federatedServiceAccountConfig,
  workloadIdentityConfig,
} from './config.ts'
import type { CliConfig, WorkloadDirectoryEntry } from './config.ts'

/** The verifier per federated credential family (D-credential-staging). */
export interface FederatedVerifiers {
  /** The OIDC bearer verifier, when human SSO is configured. */
  readonly oidc?: FederatedVerifier
  /** The service-account assertion verifier. */
  readonly serviceAccount?: FederatedVerifier
  /** The workload-identity verifier. */
  readonly workload?: FederatedVerifier
}

/** The validated federated families: their verifiers and one entitlement seam. */
interface FederatedSetup {
  /** The verifiers both identity sources attach. */
  readonly verifiers: FederatedVerifiers
  /** The claim-mapped entitlement evaluator. */
  readonly entitlements: FederatedEntitlementEvaluator
}

/** The workload family's entitlement, read from its directory entry's lists. */
function workloadEntitlementOf(claims: FederatedClaims): FederatedEntitlementGrant | undefined {
  // The workload verifier copies the entry's lists onto the claims: a workload
  // has no claim set for a rule to match, so this is the one family whose
  // entitlement is read rather than computed. No list at all is no grant.
  const models = claims.models ?? []
  // The verifier copies the entry's lists onto the claims; a build that still
  // carries them on the deprecated `groups` claim is read the same way.
  const virtualModels = claims.virtualModels ?? claims.groups ?? []
  const operations = claims.operations ?? []
  if (models.length === 0 && virtualModels.length === 0 && operations.length === 0) return undefined
  return { models, virtualModels, operations }
}

/**
 * Build the one entitlement evaluator every federated family passes through.
 *
 * The resolver stamps the proving family onto the claims, and this dispatches
 * on it: an OIDC rule set can never grant a service-account caller, and a
 * workload's directory lists are not a claim mapping. A family the deployment
 * declared no rules for contributes nothing — fail closed, never a default.
 * @param oidc - the OIDC rules, when the family is configured.
 * @param serviceAccount - the service-account rules, when it is configured.
 * @returns the evaluator.
 */
export function entitlementEvaluatorOf(
  oidc: readonly FederatedEntitlementRule[] | undefined,
  serviceAccount: readonly FederatedEntitlementRule[] | undefined,
): FederatedEntitlementEvaluator {
  const oidcRules = oidc ?? []
  const serviceAccountRules = serviceAccount ?? []
  return (claims) => {
    const rules = claims.credentialFamily === 'oidc'
      ? oidcRules
      : claims.credentialFamily === 'service_account'
        ? serviceAccountRules
        : undefined
    if (rules !== undefined) return entitlementFromRules(claims, rules)
    if (claims.credentialFamily === 'workload') return workloadEntitlementOf(claims)
    return undefined
  }
}

/** The identity pieces the rest of startup needs. */
export interface IdentityStack {
  /** The federated verifiers both identity sources attach. */
  readonly federated: FederatedVerifiers
  /** The control-plane-fed identity, when the signed bundle is the source. */
  readonly distributedIdentity?: LocalIdentity
  /** The identity plugins: local file, distributed, and development keys. */
  readonly plugins: readonly GatewayPlugin[]
  /**
   * Report the revocation list a verified bundle carried.
   *
   * The service-account verifier closes over the holder, so the next token
   * sees the new check without rebuilding the verifier (D-credential-staging).
   * @param revocation - the bundle's snapshot; `undefined` clears the check.
   */
  setRevocation(revocation: ServiceAccountRevocationSnapshot | undefined): void
}

/** The mutable check the service-account verifier closes over. */
interface RevocationHolder {
  check: (jti: string) => boolean
}

/**
 * Validate the federated sections and build their verifiers.
 *
 * A bad section fails with a config diagnosis, and a family without an
 * identity source must not be silently ignored.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @param revocation - the holder the service-account verifier closes over.
 * @returns the verifiers per configured family and the one entitlement seam.
 */
function federatedOf(
  config: CliConfig,
  configPath: string,
  revocation: RevocationHolder,
): FederatedSetup {
  // Validate every section before building one verifier: a bad config must
  // fail with a config diagnosis, in the order the document declares them.
  const oidc = federatedOidcConfig(config, configPath)
  const serviceAccount = federatedServiceAccountConfig(config, configPath)
  const workload = workloadIdentityConfig(config, configPath)

  const oidcVerifier = oidc === undefined
    ? undefined
    : new JoseJwtVerifier({
      issuer: oidc.issuer,
      audience: oidc.audience,
      jwksUri: oidc.jwksUri,
      ...(oidc.clockToleranceSec !== undefined ? { clockToleranceSec: oidc.clockToleranceSec } : {}),
      ...(oidc.cooldownMs !== undefined ? { cooldownMs: oidc.cooldownMs } : {}),
      mapping: { ...oidc.mapping, orgId: oidc.mapping?.orgId ?? 'org' },
    })
  const serviceAccountVerifier = serviceAccount === undefined
    ? undefined
    : new JoseJwtVerifier({
      issuer: serviceAccount.issuer,
      audience: serviceAccount.audience,
      jwksUri: serviceAccount.jwksUri,
      ...(serviceAccount.clockToleranceSec !== undefined ? { clockToleranceSec: serviceAccount.clockToleranceSec } : {}),
      ...(serviceAccount.cooldownMs !== undefined ? { cooldownMs: serviceAccount.cooldownMs } : {}),
      // A service-account assertion carries `org`, `scp`, and `jti`; a missing
      // id would make the assertion unrevocable, and a missing `exp`/`iat`
      // would make it permanent, so the family refuses both. The family admits
      // machines only, so an assertion that omits `principal_type` is still a
      // service account — not the default human attribution.
      mapping: { orgId: 'org', roles: 'scp', defaultPrincipalType: 'service_account' },
      requireJti: true,
      requireLifetime: true,
      requireScopes: true,
      isRevoked: (jti: string): boolean => revocation.check(jti),
    })
  const workloadDirectory = new Map<string, WorkloadDirectoryEntry>(
    (workload?.directory ?? []).map(entry => [entry.spiffeId, entry]),
  )
  const workloadVerifier = workload?.mtls === true && workload.trustDomain !== undefined
    ? spiffeWorkloadVerifier({
      trustDomain: workload.trustDomain,
      claimsFor: spiffeId => workloadDirectory.get(spiffeId),
    })
    : undefined

  return {
    verifiers: {
      ...(oidcVerifier === undefined ? {} : { oidc: oidcVerifier }),
      ...(serviceAccountVerifier === undefined ? {} : { serviceAccount: serviceAccountVerifier }),
      ...(workloadVerifier === undefined ? {} : { workload: workloadVerifier }),
    },
    // Federated credentials own no virtual-key record, so this is
    // the only seam that gives them a model entitlement. Every family is
    // evaluated; a family with no rules yields no grant (fail closed) and the
    // data plane's existing 403 stands.
    entitlements: entitlementEvaluatorOf(oidc?.entitlements, serviceAccount?.entitlements),
  }
}

/**
 * Build the control-plane-fed identity when the signed bundle is the source.
 *
 * D40: with no local credential family, the control plane's signed key set is
 * the identity source. The first bundle installs it before the listener binds,
 * so there is never an anonymous window.
 * @param config - the configuration.
 * @param federated - the federated verifiers the source accepts.
 * @returns the identity, or `undefined` when a local family is configured.
 */
function distributedIdentityOf(
  config: CliConfig,
  federated: FederatedVerifiers,
  entitlements: FederatedEntitlementEvaluator,
): LocalIdentity | undefined {
  if (config.gatewayBundle === undefined) return undefined
  if (config.identityFile !== undefined) return undefined
  if (config.apiKeys !== undefined && config.apiKeys.length > 0) return undefined
  return new LocalIdentity({
    document: { version: 2, org: { orgId: 'default' }, keys: [] },
    ...federated,
    entitlements,
  })
}

/**
 * Load the local identity document, when one is configured.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @param federated - the federated verifiers the document accepts.
 * @returns the loaded identity, or `undefined` when no file is configured.
 */
async function fileIdentityOf(
  config: CliConfig,
  configPath: string,
  federated: FederatedVerifiers,
  entitlements: FederatedEntitlementEvaluator,
): Promise<LocalIdentity | undefined> {
  if (config.identityFile === undefined) return undefined
  const path = resolve(config.identityFile)
  try {
    return await LocalIdentity.load(path, { ...federated, entitlements })
  } catch (error) {
    throw new StartupError({
      stage: 'identity',
      cause: t('cli.identity.loadFailed'),
      path,
      expected: t('cli.identity.expected'),
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: `aifudogs keys list --identity ${path}`,
    })
  }
}

/**
 * Select the identity plugins, refusing a deployment with no credential family.
 *
 * D31: there is no anonymous mode. A deployment configures a real identity
 * file or a loopback development key, and a deployment with neither refuses
 * to start rather than accepting every request.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @param fileIdentity - the loaded local identity, when one is configured.
 * @param distributedIdentity - the control-plane-fed identity, when that is the source.
 * @returns the identity plugins.
 */
function identityPluginsOf(
  config: CliConfig,
  configPath: string,
  fileIdentity: LocalIdentity | undefined,
  distributedIdentity: LocalIdentity | undefined,
): readonly GatewayPlugin[] {
  const plugins: GatewayPlugin[] = []
  if (fileIdentity !== undefined) plugins.push(localIdentityPlugin(fileIdentity))
  if (distributedIdentity !== undefined) plugins.push(localIdentityPlugin(distributedIdentity))
  const apiKeys = apiKeysConfig(config, configPath, config.host ?? '127.0.0.1')
  if (apiKeys !== undefined) plugins.push(apiKeyIdentity({ keys: apiKeys }))
  if (plugins.length === 0) {
    throw new StartupError({
      stage: 'identity',
      cause: t('cli.identity.none'),
      path: configPath,
      expected: 'identityFile, federated.oidc, or apiKeys on a loopback listener',
      received: 'no credential family',
      resolvedConfig: configPath,
      next: 'set identityFile, or apiKeys for local development',
    })
  }
  return plugins
}

/**
 * Compose the identity half of startup.
 *
 * The steps run in the order the refusal should be reported: federated config,
 * then the control-plane-fed identity, then the local identity file, then the
 * development-key family, then the no-family refusal. Callers must pass the
 * effective listener host in `config.host` — the dev-key family is refused on
 * a non-loopback listener, and `startGateway` honours a `host` override that is
 * not in the file.
 * @param config - the configuration, with the effective listener host.
 * @param configPath - the config path, for diagnostics.
 * @returns the identity pieces the rest of startup consumes.
 */
export async function identityStackOf(config: CliConfig, configPath: string): Promise<IdentityStack> {
  // D-credential-staging: the service-account denylist rides in the signed
  // bundle. The check is built once per install, not rebuilt from the snapshot
  // on every token; the verifier closes over a holder whose current check
  // `setRevocation` replaces.
  const revocation: RevocationHolder = { check: () => false }
  const setup = federatedOf(config, configPath, revocation)
  const distributedIdentity = distributedIdentityOf(config, setup.verifiers, setup.entitlements)
  const fileIdentity = await fileIdentityOf(config, configPath, setup.verifiers, setup.entitlements)
  const plugins = identityPluginsOf(config, configPath, fileIdentity, distributedIdentity)
  return {
    federated: setup.verifiers,
    ...(distributedIdentity === undefined ? {} : { distributedIdentity }),
    plugins,
    setRevocation: (snapshot: ServiceAccountRevocationSnapshot | undefined): void => {
      revocation.check = offlineRevocationCheck(snapshot)
    },
  }
}
