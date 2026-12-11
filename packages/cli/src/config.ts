// SPDX-License-Identifier: Apache-2.0
/**
 * Configuration loading for the CLI (D69/D70).
 *
 * The committed `gateway.config.yaml` is the documented default; a missing
 * file falls back to the built-in defaults so a fresh checkout still starts.
 * A malformed file is a fatal, structured startup error for `serve` and a
 * non-fatal report for `doctor`.
 *
 * YAML is a **hard cut** (D70): the JSON reader is gone rather than kept
 * beside it, because two parsers are two truths. A `.json` path — or a file
 * whose contents are a JSON document — is refused with a diagnostic naming the
 * YAML file. `models[]` is not read here at all: it lives in `registry.yaml`
 * (D69) and is loaded by `registry-config.ts`.
 */

import { createPublicKey } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dump } from 'js-yaml'
import { ElasticBulkSink, KafkaSink, LokiSink, NdjsonHttpSink, SplunkHecSink } from '@aifudogs/gateway-audit'
import type { AuditSink } from '@aifudogs/gateway-audit'
import { ControlMapError, Ed25519Signer, keyringFromVerifyKeys, parseSignedControlMap, verifyControlMap } from '@aifudogs/gateway-audit'
import type {
  AuditRedactionPolicy,
  CompiledControlMap,
  ControlMapVerifyReason,
  RedactionDetector,
  RedactionRule,
  SiemBatchSigner,
} from '@aifudogs/gateway-audit'
import { OPEN_AI_TTL_VALUES } from '@aifudogs/gateway-cache'
import type { L0Policy, L1Policy } from '@aifudogs/gateway-cache'
import { isValidTimeZone, systemTimezone } from '@aifudogs/gateway-budget'
import { CURRENCY_SYMBOLS, type GatewayCurrency } from '@aifudogs/gateway-accounting'
import {
  CACHE_STYLE_VALUES,
  CACHE_TTL_VALUES,
  GatewayError,
  isScopePath,
  L1_STORE_VALUES,
  OPEN_AI_MODE_VALUES,
} from '@aifudogs/gateway-core'
import { isGuardrailCategory } from '@aifudogs/gateway-plugin'
import { FAILURE_TABLE } from '@aifudogs/gateway-routing'
import { isAddressableId, parseModelAddress } from '@aifudogs/gateway-registry'
import { normaliseOperations } from '@aifudogs/gateway-policy'
import { t } from '@aifudogs/gateway-i18n'
import { StartupError } from './diagnostics.ts'
import { isRecord } from './record.ts'
import { DEFAULT_REGISTRY_PATH, registryPathFor } from './registry-config.ts'
import { loadYaml } from './yaml.ts'

// A relative source specifier keeps this tuple import out of the vitest barrel
// alias (which rewrites `@aifudogs/gateway-identity` to the index). The identity
// project is a declared reference, so tsc redirects this to its lib output.
import { FEDERATED_RULE_FIELDS, type FederatedEntitlementRule } from '@aifudogs/gateway-identity'

/**
 * One claim-mapped entitlement rule a federated family declares.
 *
 * At authentication the rules are evaluated against the verified claims, and
 * the union of every matching rule becomes the principal's lists. A credential
 * no rule matches gets nothing — there is no default grant and no role fallback.
 *
 * The shape is owned by the identity package, next to its field tuple; this is
 * that same type under the CLI's config-facing name, not a parallel interface.
 */
export type FederatedEntitlementRuleConfig = FederatedEntitlementRule

/** One federated identity provider. */
export interface FederatedOidcConfig {
  /** The expected issuer (`iss`). */
  readonly issuer: string
  /** The expected audience (`aud`). */
  readonly audience: string
  /** The JWKS endpoint. */
  readonly jwksUri: string
  /** The clock-skew tolerance, in seconds; defaults to 5. */
  readonly clockToleranceSec?: number
  /** The minimum interval between JWKS refetches, in milliseconds. */
  readonly cooldownMs?: number
  /**
   * How the IdP's claims map onto the principal chain. `orgId` defaults to
   * `org`; every other claim is only read when named.
   */
  readonly mapping?: {
    readonly principalId?: string
    readonly principalType?: string
    readonly orgId?: string
    readonly departmentId?: string
    readonly teamId?: string
    readonly projectId?: string
    readonly applicationId?: string
    readonly roles?: string
  }
  /**
   * The claim-mapped entitlements an OIDC principal may receive.
   *
   * Evaluated against the verified token's claims after authentication. The
   * union of every matching rule is the caller's model/group/operation grant;
   * no match means no entitlement, so the data plane refuses the call.
   */
  readonly entitlements?: readonly FederatedEntitlementRuleConfig[]
}

/**
 * A service-account assertion provider (D-credential-staging).
 *
 * A service account presents a signed, scoped, expiring JWT; the gateway
 * verifies it against the provider's JWKS and refuses it once its `jti` is
 * revoked. The denylist rides in the signed bundle, so revocation works while
 * the control plane is unreachable.
 */
export interface FederatedServiceAccountConfig {
  /** The expected issuer (`iss`). */
  readonly issuer: string
  /** The expected audience (`aud`). */
  readonly audience: string
  /** The JWKS endpoint. */
  readonly jwksUri: string
  /** The clock-skew tolerance, in seconds; defaults to 5. */
  readonly clockToleranceSec?: number
  /** The minimum interval between JWKS refetches, in milliseconds. */
  readonly cooldownMs?: number
  /**
   * The claim-mapped entitlements a service account may receive.
   *
   * The same rule shape as `federated.oidc.entitlements`, evaluated against the
   * assertion's claims. The two families' rules are evaluated separately, so an
   * OIDC token can never receive a grant declared for a service account.
   */
  readonly entitlements?: readonly FederatedEntitlementRuleConfig[]
}

/** The federated credential families the data plane accepts. */
export interface FederatedConfig {
  /** An OIDC/JWT provider. */
  readonly oidc?: FederatedOidcConfig
  /** The service-account assertion provider (D-credential-staging). */
  readonly serviceAccount?: FederatedServiceAccountConfig
}

/**
 * The workload-identity directory (D-credential-staging).
 *
 * mTLS is off unless `mtls: true`. When it is on, the listener (or a trusted
 * proxy in front of it) terminates the handshake and supplies the peer's
 * SPIFFE id; the directory maps that id onto a chain. A bearer header can
 * never select this family.
 */
export interface WorkloadIdentityConfig {
  /** Whether the workload family is accepted; defaults to false. */
  readonly mtls?: boolean
  /** The SPIFFE trust domain, without the `spiffe://` prefix. */
  readonly trustDomain?: string
  /** The ids a workload may present and the chain each resolves to. */
  readonly directory?: readonly WorkloadDirectoryEntry[]
}

/** One trusted workload identity. */
export interface WorkloadDirectoryEntry {
  /** The full SPIFFE id. */
  readonly spiffeId: string
  /** The principal the workload acts as. */
  readonly principalId: string
  /** The organization. */
  readonly orgId: string
  /** The materialized org-unit path (D26). */
  readonly path: string
  /** The department. */
  readonly departmentId?: string
  /** The team. */
  readonly teamId?: string
  /** The project. */
  readonly projectId?: string
  /** The application. */
  readonly applicationId?: string
  /** The roles the workload asserts (mapped through the control plane). */
  readonly roles?: readonly string[]
  /** The direct model refs (`<provider>/<model>`) the workload may call. */
  readonly models?: readonly string[]
  /** The virtual models the workload is entitled through. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations the workload may invoke, or `All`. */
  readonly operations?: readonly string[]
}

/**
 * One plaintext development key (D31).
 *
 * This is the only way to run the gateway without a credential store, and it
 * is deliberately readable: a development key is a convenience, not a secret
 * worth protecting. The composition root refuses it on a non-loopback
 * listener.
 */
export interface ApiKeyConfig {
  /** The key the client presents. */
  readonly key: string
  /** The tenant the key belongs to. */
  readonly tenant: string
  /** The principal the key represents; defaults to the tenant. */
  readonly principalId?: string
  /**
   * The application the key is scoped to, when it is scoped to one.
   *
   * This is an **org-scope** field (a node in the tree), not a role: it places
   * the key for budget and chargeback attribution.
   */
  readonly application?: string
  /**
   * The direct model refs (`<provider>/<model>`) the key may call.
   *
   * A development key's entitlement is the data plane's authority, exactly as
   * a control-plane key's is; there is no role to fall back on.
   */
  readonly models?: readonly string[]
  /** The virtual models the key may call by address. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /**
   * The operations the key may invoke, or `All`.
   *
   * `All` is the literal, folded from `all` and canonicalised at startup; it
   * implies the model-supported operations and discovery, never a
   * gateway-owned verb.
   */
  readonly operations?: readonly string[]
  /** The budget tag the key is bound to (D27); the tag travels on the credential. */
  readonly budgetTag?: string
  /** 0-N flat budget tags; every tag is an independent gate (D88). */
  readonly budgetTags?: readonly string[]
  /** The caller's permitted data-residency region (D74). */
  readonly dataRegion?: string
}

/**
 * The policy posture (D66).
 *
 * The signed gateway config bundle is the only policy source: its
 * `accessPolicy` section carries the compiled policy. The local HMAC bundle and
 * the remote policy stream were retired with the six-key schema, so this block
 * names only the deliberate opt-out.
 */
export interface PolicyConfig {
  /**
   * The posture when no bundle is configured (D66).
   *
   * `enforce` (the default): a network listener with no signed bundle refuses to
   * start. `off` is the deliberate, recorded opt-out: the gateway runs
   * unpoliced and says so.
   */
  readonly mode?: 'enforce' | 'off'
}

/** The policy posture a deployment runs under (D66). */
export type PolicyPosture = 'enforced' | 'unpoliced'

/** One redaction rule as written in YAML. */
export interface AuditRedactionRuleConfig {
  /** `regex` (with `pattern`/`flags`/`replacement`) or `detector` (with `detector`). */
  readonly kind: 'regex' | 'detector'
  /** The name recorded in the chain when this rule fires. */
  readonly name: string
  /** RegExp source, for a `regex` rule. */
  readonly pattern?: string
  /** RegExp flags, for a `regex` rule. `g` is added when absent. */
  readonly flags?: string
  /** A built-in detector name, for a `detector` rule. */
  readonly detector?: string
  /** A literal replacement token. `$` is refused so matched text is never echoed. */
  readonly replacement?: string
}

/** A versioned redaction policy. Absent means no redaction at all. */
export interface AuditRedactionConfig {
  /** An opaque but non-empty rule-set version, e.g. `pii-v1`. */
  readonly version: string
  /** Ordered rules; an empty array is a valid, explicitly versioned no-op. */
  readonly rules: readonly AuditRedactionRuleConfig[]
}

/**
 * The clause-level control map.
 *
 * G6 says a new compliance regime is a **config artifact**, not a code change:
 * this section names the signed artifact and the public keys that may sign it.
 * Absent means no clause binding at all and byte-identical audit records. The
 * artifact is a `{ document, signature }` JSON file produced by
 * `signControlMap`; verification is fail-closed on unsigned maps, unknown
 * `kid`s and duplicate/conflicting rules.
 */
export interface AuditControlMapConfig {
  /** Path to the signed control-map JSON artifact. */
  readonly path: string
  /** `kid` → path to an Ed25519 SPKI PEM public key. Required, never optional. */
  readonly verifyKeys?: Readonly<Record<string, string>>
}

/** The audit chain the data plane writes. */
export interface AuditConfig {
  /** Whether the chain is written; defaults to true. */
  readonly enabled?: boolean
  /** The logging mode; `metadata_only` (the default) drops the text. */
  readonly mode?: 'metadata_only' | 'full_payload'
  /**
   * Whether the durable write is awaited inside the audit phase. `async` (the
   * default) enqueues it; `sync` reproduces the durable-before-ack behaviour
   * for compliance deployments (D3).
   */
  readonly durability?: 'async' | 'sync'
  /**
   * What a full write buffer does when `durability` is `async`: `drop-tail`
   * (the default) refuses the arriving record, `block` holds the phase until
   * there is room (D4, D6).
   */
  readonly backpressure?: 'drop-tail' | 'block'
  /** Records per deferred write batch; defaults to 256. */
  readonly batchSize?: number
  /** Delay before a deferred write drains; defaults to 5 ms. */
  readonly flushMs?: number
  /** Byte bound of the deferred write buffer; defaults to 64 MiB (D5). */
  readonly maxBufferedBytes?: number
  /** Row bound of the deferred write buffer; defaults to 10,000 (D5). */
  readonly maxBufferedRecords?: number
  /** The NDJSON chain file; defaults to `<dataDir>/audit.jsonl`. */
  readonly path?: string
  /**
   * Days per rotation period; `0` disables period rotation. The committed YAML
   * sets 7; absent in a hand-written config the single-file layout is kept.
   */
  readonly rotationDays?: number
  /** Bytes per segment; `0` disables size rotation. Defaults to 0 (off). */
  readonly rotationMaxBytes?: number
  /** Days of durable records retained; `0` means unbounded (never prune). */
  readonly retentionDays?: number
  /** Days of records kept in the online query window; `0` means unbounded. */
  readonly queryWindowDays?: number
  /** The durable export cursor file; defaults to `<dataDir>/audit-export-cursor.json`. */
  readonly exportCursor?: string
  /** Checkpoint publication (D58); absent means the chain is never anchored. */
  readonly checkpoint?: AuditCheckpointConfig
  /** SIEM export; absent means the chain stays local. */
  readonly export?: AuditExportConfig
  /**
   * Versioned redaction applied before hashing and storing prompt/response text
   * Absent means **no redaction**: existing chains stay byte-identical.
   */
  readonly redaction?: AuditRedactionConfig
  /**
   * Signed clause-level control map. Absent means no control field is
   * chained: the deployment has no compliance regime configured.
   */
  readonly controlMap?: AuditControlMapConfig
}

/**
 * Checkpoint publication (D58).
 *
 * Publication on drain, chain close, rotation and before an export is
 * **mandatory** and has no switch: a chain that stops anchoring on shutdown
 * cannot detect a truncation of its own tail.
 */
export interface AuditCheckpointConfig {
  /** Whether checkpoints are published; defaults to true when the section exists. */
  readonly enabled?: boolean
  /** The chain id the verifier asks for; defaults to `default`. */
  readonly chainId?: string
  /** The producer identity recorded on each anchor; defaults to the host name. */
  readonly ledgerId?: string
  /** The anchor log; defaults to `<dataDir>/audit.anchors.jsonl`. */
  readonly anchors?: string
  /** The Ed25519 private key (PKCS#8 PEM) path. */
  readonly signingKey?: string
  /** The `kid` recorded on each anchor and pinned by the verifier. */
  readonly kid?: string
  /**
   * Publish an unsigned checkpoint. This is an explicit opt-out, not a
   * default: an unsigned anchor proves the head exists, not who published it.
   */
  readonly unsigned?: boolean
  /** Publish once this many records are unanchored; defaults to 1,000. */
  readonly everyRecords?: number
  /** Publish at most this often, in seconds; defaults to `0` (off). */
  readonly intervalSec?: number
  /**
   * Startup trust root: `kid` → path to an Ed25519 SPKI PEM public key. Paths
   * are resolved like every other deployment path (against the current working
   * directory). Keep old entries after a key rotation so retained anchors stay
   * verifiable; absent means no trust root, so startup verifies from genesis.
   */
  readonly verifyKeys?: Readonly<Record<string, string>>
  /**
   * Stage 1 external anchor: fan every signed checkpoint out to the control
   * plane's database, which the verifier reads with separate credentials. The
   * database defaults to the resolved `controlPlane.database`. Absent keeps the
   * local-only profile; a failed witness append fails the anchor closed.
   */
  readonly witness?: {
    /** The control-plane SQLite database the witness appends to. */
    readonly database?: string
  }
  /** Days of anchors retained; `0` means unbounded (the default: never prune). */
  readonly retentionDays?: number
  /** Incident hold; blocks every prune until explicitly removed. */
  readonly hold?: boolean
}

/** Which SIEM a deployment exports to (D62). */
export type AuditExportDriver = 'ndjson' | 'splunk' | 'elastic' | 'loki' | 'kafka'

/**
 * SIEM export.
 *
 * One driver per deployment. Secrets may be given inline or through an
 * environment variable; the `*Env` form wins so a config file can be committed.
 */
export interface AuditExportConfig {
  /** The driver. */
  readonly driver: AuditExportDriver
  /** The base URL (`ndjson`, `splunk`, `elastic`, `loki`). */
  readonly url?: string
  /** The Splunk HEC token, or the bearer token for `ndjson`. */
  readonly token?: string
  /** The environment variable holding the token. */
  readonly tokenEnv?: string
  /** The Elasticsearch index. */
  readonly index?: string
  /** The Splunk `source`; defaults to `aifudogs`. */
  readonly source?: string
  /** The Splunk `sourcetype`; defaults to `aifudogs:audit`. */
  readonly sourcetype?: string
  /** The Splunk `host`. */
  readonly host?: string
  /** The Elasticsearch API key. */
  readonly apiKey?: string
  /** The environment variable holding the API key. */
  readonly apiKeyEnv?: string
  /** An Elasticsearch basic-auth user. */
  readonly username?: string
  /** The basic-auth password. */
  readonly password?: string
  /** The environment variable holding the password. */
  readonly passwordEnv?: string
  /** The Loki tenant (`X-Scope-OrgID`). */
  readonly tenant?: string
  /** The Loki stream labels. */
  readonly labels?: Readonly<Record<string, string>>
  /** The Kafka topic. */
  readonly topic?: string
  /** The Kafka brokers. */
  readonly brokers?: readonly string[]
  /** The Kafka partition key; defaults to `aifudogs-audit`. */
  readonly key?: string
  /** Records per request; defaults to 200. */
  readonly batchSize?: number
  /** Flush unattended every this many milliseconds; defaults to `0` (off). */
  readonly intervalMs?: number
  /**
   * Path to an Ed25519 PKCS#8 PEM for signing SIEM batches. Absent means
   * batches are sent unsigned; the startup diagnostic names that state. The
   * generic `ndjson` driver has no header seam and refuses this setting.
   */
  readonly signingKey?: string
  /** The `kid` recorded on signed batches; defaults to `default`. */
  readonly kid?: string
}

/** How the data plane receives its budget definitions (D32). */
export interface BudgetsConfig {
  /** Whether enforcement is enabled; defaults to true when the section exists. */
  readonly enabled?: boolean
  /**
   * The transport. `control-db` reads a co-located `control.sqlite`;
   * `http` reads the control plane's signed snapshot.
   */
  readonly source?: 'control-db' | 'http'
  /** The co-located database; defaults to `<dataDir>/control.sqlite`. */
  readonly database?: string
  /** The control plane's API base URL, including `/admin/api`. */
  readonly url?: string
  /** The bearer token the data plane presents. */
  readonly token?: string
  /** The environment variable holding the token; preferred over the literal. */
  readonly tokenEnv?: string
  /** The output-token ceiling a pre-flight estimate assumes; defaults to 1024. */
  readonly maxOutputTokens?: number
}

/**
 * The cross-instance state every data plane in one deployment must agree on
 * (D59).
 *
 * Absent means process-local memory: correct for a single instance, and a
 * silent correctness bug behind a balancer — each instance would count only
 * its own requests, so two instances could each spend the whole budget.
 */
export interface StateConfig {
  /** A Redis-backed state service. */
  readonly redis?: {
    /** The Redis URL, e.g. `redis://127.0.0.1:6379`. */
    readonly url: string
    /**
     * The key prefix every instance of one deployment shares; defaults to
     * `aifudogs`. Instances with different prefixes do not share counters.
     */
    readonly prefix?: string
  }
}

/** Shipping the data plane's usage rows to the control plane (D39). */
export interface UsageShipConfig {  /** Whether shipping is enabled; defaults to true when the section exists. */
  readonly enabled?: boolean
  /** The control-plane API base URL, including `/admin/api`. */
  readonly url?: string
  /** The bearer token the data plane presents. */
  readonly token?: string
  /** The environment variable holding the token; preferred over the literal. */
  readonly tokenEnv?: string
  /** The maximum rows per batch; defaults to 200. */
  readonly batchSize?: number
  /** The maximum queued rows; defaults to 10,000. */
  readonly maxBuffered?: number
}

/** One failure class's retry tuning (D67). */
export interface RetryClassConfig {
  /** Retries after the first request. */
  readonly attempts?: number
  /** The first backoff delay, in milliseconds. */
  readonly initialDelayMs?: number
  /** The largest backoff delay, in milliseconds. */
  readonly maxDelayMs?: number
  /** The symmetric jitter ratio, 0–1. */
  readonly jitterRatio?: number
}

/**
 * The upstream retry policy (D67).
 *
 * A 429 is retried on the same candidate, never failed over. The budget is
 * bounded by the attempt count and by a wall-clock cap, so a provider that
 * asks for a two-minute pause cannot park a socket.
 */
export interface RetryConfig {
  /** Whether the data plane retries a retryable failure; defaults to `true`. */
  readonly enabled?: boolean
  /** Retries after the first, applied to every retry class. */
  readonly attempts?: number
  /** Per-class overrides, keyed by `rate-limited`, `local-loading` or `timeout`. */
  readonly classes?: Readonly<Record<string, RetryClassConfig>>
  /** The wall-clock budget across every attempt, in milliseconds; defaults to 30 000. */
  readonly totalTimeoutMs?: number
  /** The largest provider `Retry-After` the gateway honours, in milliseconds; defaults to 30 000. */
  readonly maxRetryAfterMs?: number
}

/** The Tier-A content guardrail (D-C06-8). */
export interface GuardrailConfig {
  /**
   * The deployment default mode.
   *
   * `monitor` is the rollout default for a new policy: it flags and records
   * but never blocks. `off` is recorded as a compliance exception. `redact` is
   * refused — the mode is called `revise` — and `block-and-review` is refused
   * until the review queue exists (D-C06-3, D-C06-4).
   */
  readonly mode?: string
  /** Per-category modes, keyed by detector family (`pii`, `secret`). */
  readonly categories?: Readonly<Record<string, string>>
  /** Per-tenant overrides, keyed by tenant id. */
  readonly tenants?: Readonly<Record<string, GuardrailTenantConfig>>
  /** The reasoning-channel policy (D-C06-5). */
  readonly reasoning?: { readonly mode?: string }
  /** The streaming window, in characters; defaults to 1 KiB. */
  readonly windowSize?: number
  /**
   * Data-class → required region.
   *
   * A request whose guardrail data class matches a key is pinned to a target in
   * that region (residency). Absent means no pinning.
   */
  readonly residency?: Readonly<Record<string, string>>
  /**
   * A deployment's detector pack.
   *
   * Absent means the shipped pack. The file is merged here, at startup, and
   * compiled before the listener opens; a rule this build cannot honour is a
   * startup failure, never a silently dropped detector.
   */
  /**
   * Either an operator rule-file descriptor, or the authored rules array from
   * the control plane's guardrail document. The array form is applied by the
   * runtime merge seam, not compiled at startup.
   */
  readonly rules?: GuardrailRulesConfig | readonly unknown[]
}

/** The operator rule pack, merged over the shipped one at startup. */
export interface GuardrailRulesConfig {
  /** The YAML rule file, resolved relative to this configuration file. */
  readonly file?: string
  /**
   * Whether the file extends the shipped pack (`extend`, default) or replaces
   * it (`replace`). `replace` is the only way to redefine a shipped rule id.
   */
  readonly mode?: 'extend' | 'replace'
  /** Shipped rule ids to switch off after the merge. */
  readonly disable?: readonly string[]
}

/** One tenant's guardrail overrides. */
export interface GuardrailTenantConfig {
  /** A default mode for every category this tenant does not name. */
  readonly mode?: string
  /** Per-category modes. */
  readonly categories?: Readonly<Record<string, string>>
}

/** The resolved guardrail configuration the data plane composes. */
export interface ResolvedGuardrailConfig {
  readonly mode: 'monitor' | 'revise' | 'block' | 'off'
  readonly categories: Readonly<Record<string, 'monitor' | 'revise' | 'block' | 'off'>>
  readonly tenants: Readonly<Record<string, {
    readonly mode?: 'monitor' | 'revise' | 'block' | 'off'
    readonly categories: Readonly<Record<string, 'monitor' | 'revise' | 'block' | 'off'>>
  }>>
  readonly reasoning: 'monitor' | 'block' | 'off'
  readonly windowSize?: number
  readonly residency?: Readonly<Record<string, string>>
  readonly rules?: {
    readonly file: string
    readonly mode: 'extend' | 'replace'
    readonly disable: readonly string[]
  }
}

/** The modes this build accepts. */
const GUARDRAIL_MODES = ['monitor', 'revise', 'block', 'off'] as const

// The category grammar has one home: `plugin/src/facts.ts`. The set of
// families belongs to the rule pack, which a deployment extends through
// `guardrail.rules.file`; a policy key for a family the pack does not produce
// is accepted here and reported by the data plane.

/** A bad guardrail setting, as a startup failure. */
function guardrailError(configPath: string, cause: string, received: string, expected: string, next: string): StartupError {
  return new StartupError({
    stage: 'guardrail',
    cause,
    path: configPath,
    expected,
    received,
    resolvedConfig: configPath,
    next,
  })
}

/**
 * Validate one guardrail mode, refusing the two values the product cannot honour.
 * @param value - the configured value.
 * @param configPath - the config path, for diagnostics.
 * @param where - the dotted location, for the message.
 * @returns the accepted mode.
 * @throws {StartupError} for `redact`, `block-and-review`, or anything unknown.
 */
function guardrailMode(
  value: string,
  configPath: string,
  where: string,
): 'monitor' | 'revise' | 'block' | 'off' {
  if (value === 'redact') {
    throw guardrailError(
      configPath,
      'the guardrail mode "redact" was renamed to "revise"',
      `${where}: redact`,
      'monitor, revise, block, or off',
      `set ${where}: revise (the mode is a policy, not the masking mechanism)`,
    )
  }
  if (value === 'block-and-review') {
    throw guardrailError(
      configPath,
      'the guardrail mode "block-and-review" is not available: the review queue is deferred (D-C06-4)',
      `${where}: block-and-review`,
      'monitor, revise, block, or off',
      'use block, or wait for the review queue',
    )
  }
  if (!(GUARDRAIL_MODES as readonly string[]).includes(value)) {
    throw guardrailError(
      configPath,
      `the guardrail mode "${value}" is not one this build supports`,
      `${where}: ${value}`,
      'monitor, revise, block, or off',
      `set ${where} to one of the supported modes`,
    )
  }
  return value as 'monitor' | 'revise' | 'block' | 'off'
}

/** Validate a category map. */
function guardrailCategoryMap(
  value: Readonly<Record<string, string>>,
  configPath: string,
  where: string,
): Readonly<Record<string, 'monitor' | 'revise' | 'block' | 'off'>> {
  const out: Record<string, 'monitor' | 'revise' | 'block' | 'off'> = {}
  for (const [category, mode] of Object.entries(value)) {
    if (!isGuardrailCategory(category)) {
      throw guardrailError(
        configPath,
        `the guardrail category "${category}" is not a detector family name`,
        `${where}.${category}`,
        'lowercase letters, digits and dashes, starting with a letter',
        `set ${where}.${category} to the family a rule declares`,
      )
    }
    out[category] = guardrailMode(mode, configPath, `${where}.${category}`)
  }
  return out
}

/**
 * Read and validate the guardrail section.
 *
 * Every mode the product cannot honour is a startup failure rather than a
 * silent downgrade (D-C06-8).
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the resolved policy, or `undefined` when the deployment set none.
 */
export function guardrailConfig(config: CliConfig, configPath: string): ResolvedGuardrailConfig | undefined {
  const section = config.guardrail
  if (section === undefined) return undefined
  const mode = guardrailMode(section.mode ?? 'monitor', configPath, 'guardrail.mode')
  const categories = guardrailCategoryMap(section.categories ?? {}, configPath, 'guardrail.categories')
  const tenants: Record<string, { mode?: 'monitor' | 'revise' | 'block' | 'off'; categories: Record<string, 'monitor' | 'revise' | 'block' | 'off'> }> = {}
  for (const [tenant, policy] of Object.entries(section.tenants ?? {})) {
    tenants[tenant] = {
      ...(policy.mode === undefined
        ? {}
        : { mode: guardrailMode(policy.mode, configPath, `guardrail.tenants.${tenant}.mode`) }),
      categories: guardrailCategoryMap(policy.categories ?? {}, configPath, `guardrail.tenants.${tenant}.categories`),
    }
  }
  const reasoning = section.reasoning?.mode ?? 'monitor'
  if (reasoning !== 'monitor' && reasoning !== 'block' && reasoning !== 'off') {
    throw guardrailError(
      configPath,
      `the reasoning policy "${reasoning}" is not one this build supports`,
      `guardrail.reasoning.mode: ${reasoning}`,
      'monitor, block, or off',
      'set guardrail.reasoning.mode',
    )
  }
  if (section.windowSize !== undefined && (!Number.isInteger(section.windowSize) || section.windowSize < 0)) {
    throw guardrailError(
      configPath,
      'the guardrail window must be a non-negative integer',
      `guardrail.windowSize: ${String(section.windowSize)}`,
      'a non-negative integer',
      'set guardrail.windowSize, or remove it for 1024',
    )
  }
  let residency: Record<string, string> | undefined
  if (section.residency !== undefined) {
    if (typeof section.residency !== 'object' || section.residency === null || Array.isArray(section.residency)) {
      throw guardrailError(
        configPath,
        'the guardrail residency map must be an object keyed by data class',
        'guardrail.residency',
        'a map of data class to region',
        'set guardrail.residency, or remove it',
      )
    }
    residency = {}
    for (const [dataClass, region] of Object.entries(section.residency)) {
      if (typeof region !== 'string' || region.length === 0) {
        throw guardrailError(
          configPath,
          `the residency region for "${dataClass}" must be a non-empty string`,
          `guardrail.residency.${dataClass}`,
          'a provider region id',
          `set guardrail.residency.${dataClass}`,
        )
      }
      residency[dataClass] = region
    }
  }
  const rules = guardrailRulesConfig(section.rules, configPath)
  return {
    mode,
    categories,
    tenants,
    reasoning,
    ...(section.windowSize === undefined ? {} : { windowSize: section.windowSize }),
    ...(residency === undefined ? {} : { residency }),
    ...(rules === undefined ? {} : { rules }),
  }
}

/**
 * Validate the `guardrail.rules` section.
 *
 * The file itself is read and compiled after the config parses
 * (`loadGuardrailRules`), so a missing file is reported with its resolved path
 * rather than this shape check.
 * @param section - the configured section.
 * @param configPath - the config path, for diagnostics.
 * @returns the resolved settings, or `undefined` when the deployment set none.
 * @throws {StartupError} for a shape this build cannot honour.
 */
function guardrailRulesConfig(
  section: GuardrailRulesConfig | readonly unknown[] | undefined,
  configPath: string,
): ResolvedGuardrailConfig['rules'] | undefined {
  if (section === undefined) return undefined
  // The authored-rule array is applied at runtime by the composition root's
  // merge seam; compiling it here would use the wrong (file) schema.
  if (Array.isArray(section)) return undefined
  if (typeof section !== 'object' || section === null) {
    throw guardrailError(
      configPath,
      'the guardrail rules section must be an object',
      'guardrail.rules',
      '{ file, mode, disable }',
      'set guardrail.rules, or remove it for the shipped pack',
    )
  }
  const descriptor = section as GuardrailRulesConfig
  if (typeof descriptor.file !== 'string' || descriptor.file.length === 0) {
    throw guardrailError(
      configPath,
      'the guardrail rule file must be a non-empty path',
      `guardrail.rules.file: ${String(descriptor.file)}`,
      'a path to a YAML rule file',
      'set guardrail.rules.file, or remove the section for the shipped pack',
    )
  }
  const mode = descriptor.mode ?? 'extend'
  if (mode !== 'extend' && mode !== 'replace') {
    throw guardrailError(
      configPath,
      `the guardrail rule merge mode "${String(mode)}" is not one this build supports`,
      `guardrail.rules.mode: ${String(mode)}`,
      'extend or replace',
      'set guardrail.rules.mode to extend (add to the shipped pack) or replace',
    )
  }
  const disable: string[] = []
  if (descriptor.disable !== undefined) {
    if (!Array.isArray(descriptor.disable) || descriptor.disable.some(entry => typeof entry !== 'string')) {
      throw guardrailError(
        configPath,
        'guardrail.rules.disable must be a list of rule ids',
        'guardrail.rules.disable',
        'an array of rule ids',
        'set guardrail.rules.disable to ids such as pii.phone-nanp, or remove it',
      )
    }
    for (const id of descriptor.disable) {
      if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(id)) {
        throw guardrailError(
          configPath,
          `"${id}" is not a rule id`,
          `guardrail.rules.disable: ${id}`,
          'a dot-separated id such as pii.phone-nanp',
          `fix or remove ${id} from guardrail.rules.disable`,
        )
      }
      disable.push(id)
    }
  }
  return { file: descriptor.file, mode, disable }
}

/**
 * C1 stage-1 prompt compression (D-C05-8, D-C05-9).
 *
 * Absent means the `compress` phase has no producer. Present means stage 1 is
 * enabled; the profile is validated by `resolveProfile`, so a stage or option
 * this cycle does not implement fails startup rather than falling back.
 */
export interface CompressionConfig {
  /** Whether the section enables the plugin; defaults to true when present. */
  readonly enabled?: boolean
  /** `extractive` (default) is the only implemented stage. */
  readonly stage?: 'off' | 'extractive'
  /** The target keep fraction; advisory in stage 1. */
  readonly rate?: number
  /** The live-zone token floor; defaults to 500. */
  readonly minTokens?: number
  /** The ordering contract; only `before-prefix-hash` is implemented. */
  readonly order?: 'before-prefix-hash' | 'after-prefix-hash'
  /** Not implemented; `true` fails startup. */
  readonly sharedCacheEligible?: boolean
  /** Compress only the live zone; defaults to true. */
  readonly liveZoneOnly?: boolean
  /** Items or lines kept at each end; defaults to 3. */
  readonly keepHead?: number
  readonly keepTail?: number
  /** The minimum fractional saving; defaults to 0.1. */
  readonly minSavings?: number
  /** The error/signal cap; defaults to 50. */
  readonly maxSignalItems?: number
}

/**
 * The listener's wire compression (D-C05-5).
 *
 * `none` is the default. `gzip` is applied by the HTTP substrate to
 * non-streaming responses only; an SSE response is never compressed.
 */
export interface ServerConfig {
  readonly compression?: 'none' | 'gzip'
}

/**
 * The cache policy (D-C1 … D-C7).
 *
 * L0 is on by default: provider cache markers are free where the provider
 * supports them and the gateway already pays to segment the prefix. L1 is off
 * by default, because a response cache is a correctness surface and turning it
 * on is a deployment's decision.
 */
export interface CacheConfig {
  /**
   * Whether the chat route reports the L0 plan in `X-Gateway-Cache-Plan`
   * (prefix, stable tokens, breakpoints, eligibility). Defaults to `true`; a
   * deployment that treats response headers as public surface turns it off.
   */
  readonly exposePlanHeader?: boolean
  /** L0 — provider-native prompt-cache markers; the core type is the DTO. */
  readonly l0?: L0Policy
  /** L1 — the gateway response cache; the core type is the DTO. */
  readonly l1?: L1Policy
}

/** The deployment's static price-card window. */
export interface PricingConfig {
  /** The first instant the card applies (ISO 8601). */
  readonly validFrom?: string
  /** The contract and tenant multipliers. */
  readonly serviceTier?: 'sync' | 'batch'
  readonly contractDiscount?: number
  readonly tenantDiscount?: number
  /** The global reporting currency and the default for a model's billing list. */
  readonly currency?: string
  /** The currencies an operator may author lists in. */
  readonly currencies?: readonly string[]
  /** The currency the exchange rates quote against. */
  readonly baseCurrency?: string
  /** Quote → rate: `{ CNY: 6.7 }` means 1 USD = 6.7 CNY. */
  readonly exchange?: Readonly<Record<string, number>>
  /** The as-of date of the configured exchange rate. */
  readonly asOf?: string
  /** The one price source that is selected by default: a declared id or `seed`. */
  readonly defaultSource?: string
  /** Acquisition settings shared by the declared sources. */
  readonly catalog?: {
    /** Whether the catalog source is loaded; defaults to true. */
    readonly enabled?: boolean
    /**
     * When the remote document is refreshed. `startup`/`interval` run in the
     * background; `manual` waits for `SIGHUP`. Absent uses the bundled seed.
     */
    readonly refresh?: 'startup' | 'interval' | 'manual'
    /** The interval refresh period in seconds; defaults to 21 600 (6 h). */
    readonly intervalSec?: number
    /** The remote document URL. @deprecated Use `website`. Kept for old configs. */
    readonly url?: string
    /** The remote document URL (renamed from `url`). */
    readonly website?: string
    /** The legacy body-digest pin; new pins live on a `sources` entry. */
    readonly sha256?: string
    /** The fetch timeout in milliseconds; defaults to 5000. */
    readonly timeoutMs?: number
    /** The last-known-good cache; defaults to `<dataDir>/price-catalog.json`. */
    readonly cachePath?: string
  }
  /** Declared sources; list order has no meaning and only `pricing.defaultSource` is acquired. */
  readonly sources?: readonly PriceSourceDefinition[]
}

/** One declared price source. It is inert until `pricing.defaultSource` selects it. */
export interface PriceSourceDefinition {
  /** Stable id quoted by the selection and by provenance. */
  readonly id: string
  /** How the bytes arrive: a website, a file, or the local model registry. */
  readonly kind: 'website' | 'file' | 'registry'
  /**
   * Who parses the bytes. Required for `website` and `file`; a `registry`
   * source uses the built-in `registry` loader when it is omitted.
   */
  readonly loader?: string
  /** Default currency of the numbers in the document. */
  readonly currency?: string
  /** The document URL for `kind: website`. */
  readonly website?: string
  /** @deprecated Use `website`; accepted so old configs keep loading. */
  readonly url?: string
  /** The document path for `kind: file`. */
  readonly path?: string
  /** The registry file for `kind: registry`, resolved beside the config. */
  readonly file?: string
  /** Body SHA-256 pin (bare 64 hex or `sha256:<hex>`), never an ETag. */
  readonly sha256?: string
  readonly refresh?: 'startup' | 'interval' | 'manual'
  readonly intervalSec?: number
  readonly timeoutMs?: number
  readonly cachePath?: string
}

/** A declared source with the selection resolved once, at startup. */
export interface ResolvedPriceSource {
  readonly id: string
  readonly kind: 'website' | 'file' | 'registry' | 'seed'
  readonly selected: boolean
  readonly loader: string
  readonly currency: string
  readonly website?: string
  readonly path?: string
  readonly file?: string
  readonly sha256?: string
  readonly refresh?: PriceSourceDefinition['refresh']
  readonly intervalSec?: number
  readonly timeoutMs?: number
  readonly cachePath?: string
}

/**
 * Resolve `pricing.defaultSource` against the declarations exactly once.
 *
 * Legacy `catalog: { url, ... }` compiles to one `website` definition with
 * `id: default`, selected when no default is named. The bundled seed is always
 * declared as the fallback and is the default when nothing selects it.
 */
export function priceSourcesOf(config: CliConfig): { readonly selected: string; readonly sources: readonly ResolvedPriceSource[] } {
  const catalog = config.pricing?.catalog
  const legacyAddress = catalog?.website ?? catalog?.url
  const defs: ResolvedPriceSource[] = []
  if (legacyAddress !== undefined) {
    defs.push({
      id: 'default',
      kind: 'website',
      selected: false,
      loader: 'genai-prices',
      currency: config.pricing?.currency ?? 'USD',
      website: legacyAddress,
      ...(catalog?.sha256 !== undefined ? { sha256: catalog.sha256 } : {}),
      ...(catalog?.refresh !== undefined ? { refresh: catalog.refresh } : {}),
      ...(catalog?.intervalSec !== undefined ? { intervalSec: catalog.intervalSec } : {}),
      ...(catalog?.timeoutMs !== undefined ? { timeoutMs: catalog.timeoutMs } : {}),
      ...(catalog?.cachePath !== undefined ? { cachePath: catalog.cachePath } : {}),
    })
  }
  for (const source of config.pricing?.sources ?? []) {
    const website = source.website ?? source.url
    defs.push({
      id: source.id,
      kind: source.kind,
      selected: false,
      // A registry source parses its own registry file; a website/file source
      // must name a loader this build understands (validated below).
      loader: source.loader ?? (source.kind === 'registry' ? 'registry' : 'genai-prices'),
      currency: source.currency ?? config.pricing?.currency ?? 'USD',
      ...(website !== undefined ? { website } : {}),
      ...(source.path !== undefined ? { path: source.path } : {}),
      ...(source.file !== undefined ? { file: source.file } : {}),
      ...(source.sha256 !== undefined ? { sha256: source.sha256 } : {}),
      ...(source.refresh !== undefined ? { refresh: source.refresh } : {}),
      ...(source.intervalSec !== undefined ? { intervalSec: source.intervalSec } : {}),
      ...(source.timeoutMs !== undefined ? { timeoutMs: source.timeoutMs } : {}),
      ...(source.cachePath !== undefined ? { cachePath: source.cachePath } : {}),
    })
  }
  const selected = config.pricing?.defaultSource ?? (legacyAddress !== undefined ? 'default' : 'seed')
  defs.push({
    id: 'seed',
    kind: 'seed',
    selected: false,
    loader: 'genai-prices',
    currency: config.pricing?.currency ?? 'USD',
  })
  const sources = defs.map(def => ({ ...def, selected: def.id === selected }))
  return { selected, sources }
}

/**
 * Deployment-wide structured-logging policy.
 *
 * Best effort with visible drops — not evidence, and never a second home for
 * the audit chain or the billing ledger. Level, format, rotation, queue bounds
 * and budgets are deployment policy, not node-local facts, so the section lives
 * under `deploymentConfig` and takes effect on the next restart (apply class
 * `restart`). There is no silent clamping: an impossible value is a startup
 * failure with a named field and a migration hint.
 */
export interface LoggingConfig {
  /** The minimum level emitted; `info` by default. */
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  /** Console format; `auto` resolves to `pretty` only on a TTY, else NDJSON. */
  readonly format: 'auto' | 'pretty' | 'json'
  /** The optional verbose NDJSON mirror; a best-effort file, not evidence. */
  readonly file: {
    /** Whether the mirror is written; off by default. */
    readonly enabled: boolean
    /** Relative to `dataDir`, like `observability.spans.path`; never CWD-relative. */
    readonly path: string
    /** Whole-segment rotation by size and UTC day. */
    readonly rotation: {
      readonly maxBytes: number
      readonly maxDays: number
      readonly retentionDays: number
    }
    /** Bounded, asynchronously drained queue; `block` is refused on the runtime path. */
    readonly queue: {
      readonly maxBufferedRecords: number
      readonly maxBufferedBytes: number
      readonly dropPolicy: 'drop-oldest'
    }
  }
  /** Bounded shutdown flush; 10,000 ms hard cap, and `close()` always resolves. */
  readonly shutdown: {
    readonly flushTimeoutMs: number
  }
  /** Serialization bounds applied on the caller before any sink enqueue. */
  readonly budgets: {
    readonly maxStringChars: number
    readonly maxDepth: number
    readonly maxArrayItems: number
    readonly maxStackChars: number
    readonly maxRecordBytes: number
  }
}

/**
 * The shipped structured-logging defaults.
 *
 * Exported so the composition root can fall back to the exact same values when
 * a hand-built `CliConfig` fixture omits the section — it must never invent a
 * second set of defaults that quietly disagrees with `config dump`.
 */
export function defaultLoggingConfig(): LoggingConfig {
  return {
    level: 'info',
    format: 'auto',
    file: {
      enabled: false,
      path: 'logs/gateway.ndjson',
      rotation: { maxBytes: 104_857_600, maxDays: 1, retentionDays: 14 },
      queue: { maxBufferedRecords: 10_000, maxBufferedBytes: 16_777_216, dropPolicy: 'drop-oldest' },
    },
    shutdown: { flushTimeoutMs: 3_000 },
    budgets: {
      maxStringChars: 512,
      maxDepth: 4,
      maxArrayItems: 32,
      maxStackChars: 2_048,
      maxRecordBytes: 65_536,
    },
  }
}

/**
 * Resolve the effective logging policy.
 *
 * Validation allows a partial `deploymentConfig.logging` so an operator can
 * override only `level`; the runtime still needs every leaf. Merging here (and
 * nowhere else) keeps the defaults in one place and makes a hand-built
 * `CliConfig` behave exactly like a loaded one.
 */
export function resolveLoggingConfig(config: CliConfig): LoggingConfig {
  const defaults = defaultLoggingConfig()
  const section = config.logging
  if (section === undefined) return defaults
  return {
    level: section.level ?? defaults.level,
    format: section.format ?? defaults.format,
    file: {
      enabled: section.file?.enabled ?? defaults.file.enabled,
      path: section.file?.path ?? defaults.file.path,
      rotation: { ...defaults.file.rotation, ...section.file?.rotation },
      queue: { ...defaults.file.queue, ...section.file?.queue },
    },
    shutdown: { ...defaults.shutdown, ...section.shutdown },
    budgets: { ...defaults.budgets, ...section.budgets },
  }
}

/**
 * Observability.
 *
 * Metrics are always served at `/metrics`; these two are the opt-in halves
 * that write a file or report an alert, because both have an ongoing cost a
 * single request does not.
 */
export interface ObservabilityConfig {
  /** The `gen_ai.*` span log (D42). */
  readonly spans?: {
    /** Whether spans are written; defaults to true when the section exists. */
    readonly enabled?: boolean
    /** The NDJSON log; defaults to `<dataDir>/spans.jsonl`. */
    readonly path?: string
  }
  /** In-process alert evaluation. Prometheus is the other consumer. */
  readonly alerts?: {
    /** Whether the rules are evaluated; defaults to true when the section exists. */
    readonly enabled?: boolean
    /** How often, in seconds; defaults to 60. */
    readonly intervalSec?: number
  }
}

/**
 * The admin console's gate line (D-C10-8).
 *
 * The verdict is computed in the browser from the snapshot's per-phase window,
 * so these knobs are deployment intent, not data-plane behaviour — except
 * `windowSeconds`, which the data plane uses to size the rolling window it
 * reports.
 */
export interface ConsoleGateConfig {
  /** The rolling window the rate and verdict use, in seconds. Defaults to 300. */
  readonly windowSeconds?: number
  /** Which rate the verdict follows: `fault` (recommended) or `refusal`. */
  readonly basis?: 'fault' | 'refusal'
  /** Band bounds in percent, inclusive upper limits. */
  readonly thresholds?: {
    /** Green at or below this percentage. Defaults to 0.1. */
    readonly healthyMax?: number
    /** Yellow at or below this percentage; red above. Defaults to 1. */
    readonly watchMax?: number
  }
  /** The minimum window samples before a node gets a verdict. Defaults to 2. */
  readonly minSamples?: number
}

/**
 * The request-path telemetry retention.
 *
 * A minute is folded into its hour when it ages out of the in-memory ring; a
 * completed hour is upserted into the control plane and pruned to this many
 * rows. Both counts stay in this resolver — the data plane reads `minuteBuckets`
 * for its ring and the control plane reads `hourBuckets` for its table — so no
 * second home can colour the same retention.
 */
export interface ConsoleTelemetryConfig {
  /** One-minute buckets kept in memory; defaults to 60 (one hour). */
  readonly minuteBuckets?: number
  /** Persisted hour rows; defaults to 168 (one week). */
  readonly hourBuckets?: number
}

/** The console's own configuration. */
export interface ConsoleConfig {
  /** The request-path gate line. */
  readonly gates?: ConsoleGateConfig
  /** The request-path retention split. */
  readonly telemetry?: ConsoleTelemetryConfig
}

/**
 * The global tokenizer mode.
 *
 * `heuristic` is the dependency-free default; `local` builds a `gpt-tokenizer`
 * encoder once at startup; `provider` is interface-only this cycle — the
 * composition root refuses it with a named reason rather than silently
 * falling back to a cheaper counter.
 */
export interface TokenizerConfig {
  /** The counting mode; defaults to `heuristic`. */
  readonly mode?: 'heuristic' | 'local' | 'provider'
  /** The local encoder's settings; defaults to `o200k_base`. */
  readonly local?: {
    readonly encoding?: 'o200k_base' | 'cl100k_base'
  }
  /** The Anthropic count API client's settings (interface-only this cycle). */
  readonly provider?: {
    /** The count API base URL; defaults to `https://api.anthropic.com`. */
    readonly baseUrl?: string
    /** The environment variable holding the API key; required for `provider`. */
    readonly apiKeyEnv?: string
    /** The model passed to the count API; required for `provider`. */
    readonly model?: string
    /** Request timeout in milliseconds; defaults to 2000, a positive integer. */
    readonly timeoutMs?: number
  }
}

/** The tokenizer modes this build accepts. */
const TOKENIZER_MODES = ['heuristic', 'local', 'provider'] as const

/** The local encodings this build accepts. */
const TOKENIZER_ENCODINGS = ['o200k_base', 'cl100k_base'] as const

/**
 * The display unit for money amounts (stored end to end as integer micro-USD).
 * Re-exported from `@aifudogs/gateway-accounting`, the canonical home.
 */
export type { GatewayCurrency } from '@aifudogs/gateway-accounting'

/** The deployment environment. Defaults to `prod`; only `dev` auto-signs bundles. */
export type DeployEnv = 'dev' | 'test' | 'prod'

/** The closed set accepted by `deployEnv`. */
const DEPLOY_ENVS: readonly DeployEnv[] = ['dev', 'test', 'prod']

/** The default bundle-version cap; exported for the store seam. */
export const DEFAULT_KEEP_VERSIONS = 50

/**
 * Data-plane client for the one signed `GatewayConfigBundle`. Absent means the
 * shipped per-artifact channels remain in authority; presence is the cut-over
 * gate (`unified-config-bundles-design.md`).
 */
export interface GatewayBundleConfig {
  /** Control-plane base URL, or the bundle stream URL. */
  readonly url: string
  readonly token?: string
  readonly tokenEnv?: string
  /**
   * Pinned SPKI Ed25519 public-key PEM paths, keyed by `kid`.
   *
   * Always inherited from `bootstrap.controlPlane.config.publicKeys`; the file
   * schema refuses a `gatewayBundle.publicKeys` of its own.
   */
  readonly publicKeys: Readonly<Record<string, string>>
  /** Inherited from `bootstrap.controlPlane.config.kid`; never a file key here. */
  readonly kid?: string
  /** LKG path; default `<dataDir>/gateway-config.bundle.json`. */
  readonly cachePath?: string
  /**
   * Publishing policy for console/admin mutations: `true` stages a draft and
   * requires an activate; `false` auto-publishes an internal version.
   *
   * Control-plane-only; data planes ignore it. Defaults per `deployEnv`
   * (`dev: false`, `test: true`, `prod: true`); `prod` refuses `false`.
   */
  readonly strictVersionMode?: boolean
  /**
   * How many `gateway_bundle_version` rows the control plane retains.
   *
   * Control-plane-only; data planes ignore it. The one table holds drafts and
   * published versions alike. Defaults to 50; values below 2 are refused at
   * startup because one row cannot hold both the active version and a rollback
   * target. Values above 10 000 are accepted (never a silent clamp) and
   * named by `doctor`.
   */
  readonly keepVersions?: number
  /** @deprecated Use `bootstrap.instanceId`; kept only for runtime compatibility. */
  readonly instanceId?: string
  /** Instance-ACK URL; defaults to the control API base. */
  readonly ackUrl?: string
}

/**
 * The node's single audit trust root (`bootstrap.trustRoots.audit`).
 *
 * There is no per-kid map layer and no `trustRef`: the ledger identity, the
 * signing-key path, the key id and the verification pins live here, outside the
 * signed `deploymentConfig` section.
 */
export interface AuditTrustRootConfig {
  /** The producer identity recorded on each anchor. */
  readonly ledgerId?: string
  /** The anchor log path; defaults to `<dataDir>/audit.anchors.jsonl`. */
  readonly anchors?: string
  /** The Ed25519 private key (PKCS#8 PEM) path. */
  readonly signingKey?: string
  /** The `kid` recorded on each anchor and pinned by the verifier. */
  readonly kid?: string
  /** `kid` → path to an Ed25519 SPKI PEM public key. */
  readonly verifyKeys?: Readonly<Record<string, string>>
  /** Publish unsigned anchors (explicit opt-out). */
  readonly unsigned?: boolean
  /** Optional control-plane witness database. */
  readonly witness?: { readonly database?: string }
}

/** The node-local trust roots in `bootstrap`. */
export interface BootstrapTrustRootsConfig {
  /** The single audit checkpoint trust root. */
  readonly audit?: AuditTrustRootConfig
}

/** `accessPolicy`: the compiled tenant selector (section 2). */
export interface AccessPolicyConfig {
  /** Who owns the compiled policy: `control-db` after the first migration. */
  readonly authority?: string
  /** The single tenant this deployment serves. */
  readonly org?: string
}

/**
 * `budget`: compiled budget descriptors plus the node's budget source.
 *
 * `authority` and `seed` are file metadata stripped before the section is
 * compiled. `source`, `database`, `url`, `token*` and `maxOutputTokens` are
 * node-local transport facts. `orgs` is not accepted: every consumer derives
 * it from `accessPolicy.org`.
 */
export interface BudgetDocumentConfig {
  readonly authority?: string
  readonly seed?: string
  readonly enabled?: boolean
  readonly source?: 'control-db' | 'http'
  readonly database?: string
  readonly url?: string
  readonly token?: string
  readonly tokenEnv?: string
  readonly maxOutputTokens?: number
}

/** `modelRegistry`: compiled registry descriptors (section 4). */
export interface ModelRegistryDocumentConfig {
  readonly authority?: string
  readonly seed?: string
}

/** `priceCatalog`: the reported rate-card authority (section 5). */
export interface PriceCatalogDocumentConfig {
  readonly authority?: string
}

/**
 * The strict six-key configuration document (`gateway.config.yaml`).
 *
 * Exactly these keys are accepted. `bootstrap` carries every node-local
 * runtime fact, `deploymentConfig` the managed section, and the remaining four
 * keys are the compiled bundle sections with their file metadata.
 */
export interface GatewayConfigDocument {
  readonly bootstrap: Record<string, unknown>
  readonly deploymentConfig: Record<string, unknown>
  readonly accessPolicy: AccessPolicyConfig
  readonly budget: BudgetDocumentConfig
  readonly modelRegistry: ModelRegistryDocumentConfig
  readonly priceCatalog: PriceCatalogDocumentConfig
  /** Any additional key is a schema error; this index only aids consumers. */
  readonly [key: string]: unknown
}

/**
 * The deployment configuration (`gateway.config.yaml`, D69).
 *
 * It carries the deployment and **not** the models: a model is a registry fact
 * and is defined once, in `registry.yaml`. Every field here is optional because
 * `defaultConfig()` fills the gaps.
 */
export interface CliConfig {
  /** The deployment environment reported to the console top bar (default `prod`). */
  readonly deployEnv?: DeployEnv
  /** The fleet identity of this booted data plane; required by the file schema. */
  readonly instanceId?: string
  /** The deployment version reported to the console (Settings). */
  readonly version?: string
  /** Default per-request attempt cap offered by the console's virtual-model forms. */
  readonly maxAttempts?: number
  /** The listen host. */
  readonly host?: string
  /** The listen port. */
  readonly port?: number
  /** The state directory. */
  readonly dataDir?: string
  /** IANA timezone for presentation and window boundaries; default = OS timezone. */
  readonly timezone?: string
  /** Display currency over micro-USD; default = 'USD'. */
  readonly currency?: GatewayCurrency
  /** The local identity document. */
  readonly identityFile?: string
  /**
   * Plaintext development keys (D31).
   *
   * Mutually exclusive with `identityFile`: two credential families in one
   * process would race to assign the principal. Loopback listeners only.
   */
  readonly apiKeys?: readonly ApiKeyConfig[]
  /** The federated credential families a local deployment also accepts. */
  readonly federated?: FederatedConfig
  /**
   * The socket addresses whose forwarding headers are trusted.
   *
   * The address is what is listed: a proxy is trusted by the network path it
   * arrives on, never by a header it sends. Workload identity requires at
   * least one trusted proxy, because the peer's SPIFFE id is forwarded by the
   * terminator and must not be claimable by a direct caller.
   */
  readonly trustedProxies?: readonly string[]
  /** The workload-identity family (D-credential-staging). */
  readonly identity?: {
    /** mTLS/SPIFFE, default off. */
    readonly workload?: WorkloadIdentityConfig
  }
  /** The local policy bundle the data plane enforces. */
  readonly policy?: PolicyConfig
  /** The static price card; models without rates stay unpriced. */
  readonly pricing?: PricingConfig
  /** The Tier-A content guardrail; absent means `monitor`. */
  readonly guardrail?: GuardrailConfig
  /** C1 stage-1 prompt compression; absent means off. */
  readonly compression?: CompressionConfig
  /** The global tokenizer mode; default heuristic. */
  readonly tokenizer?: TokenizerConfig
  /** The listener's wire compression; absent means none. */
  readonly server?: ServerConfig
  /** The cache policy; L0 on, L1 off by default. */
  readonly cache?: CacheConfig
  /** The upstream retry policy (D67); absent means the shipped defaults. */
  readonly retry?: RetryConfig
  /** SSRF-safe upstream egress controls. */
  readonly egress?: {
    /** Explicit hostnames allowed to resolve to private addresses. */
    readonly allowlist?: readonly string[]
    /** Allow private/link-local addresses without an allowlist. */
    readonly allowPrivate?: boolean
  }
  /** The control plane that owns this data plane's registry generation. */
  readonly registryRemote?: {
    /** Control-plane base URL, e.g. `http://127.0.0.1:<control port>`. */
    readonly url: string
    /** The bearer token; prefer `tokenEnv` in a committed config. */
    readonly token?: string
    /** Environment variable holding the distribution token. */
    readonly tokenEnv?: string
    /** SPKI Ed25519 public-key PEM path pinned by this data plane. */
    readonly publicKey: string
    /** The pinned key id. */
    readonly kid: string
    /** Request timeout for the initial bundle fetch. */
    readonly timeoutMs?: number
  }
  /** The single signed `GatewayConfigBundle` channel; absent means shipped channels. */
  readonly gatewayBundle?: GatewayBundleConfig
  /** Node-local trust roots (`bootstrap.trustRoots`). */
  readonly trustRoots?: BootstrapTrustRootsConfig
  /** The compiled access policy descriptors, including the single tenant. */
  readonly accessPolicy?: AccessPolicyConfig
  /** The `budget` section descriptors and node-local budget source. */
  readonly budget?: BudgetDocumentConfig
  /** The `modelRegistry` section descriptors. */
  readonly modelRegistry?: ModelRegistryDocumentConfig
  /** The `priceCatalog` section descriptors. */
  readonly priceCatalog?: PriceCatalogDocumentConfig
  /** Audit checkpoint policy (`deploymentConfig.auditCheckpoint`). */
  readonly auditCheckpoint?: AuditCheckpointConfig
  /** The audit chain; written by default. */
  readonly audit?: AuditConfig
  /** Budget enforcement; absent means no limits are evaluated. */
  readonly budgets?: BudgetsConfig
  /** The state shared by every data plane instance; absent means memory. */
  readonly state?: StateConfig
  /** Usage shipping to the control plane; absent means no shipping. */
  readonly usageShip?: UsageShipConfig
  /** Spans and in-process alerts; absent means neither. */
  readonly observability?: ObservabilityConfig
  /** Deployment-wide structured logging policy. */
  readonly logging?: LoggingConfig
  /** The admin console's own settings (D-C10-8). */
  readonly console?: ConsoleConfig
  /** The usage ledger path. */
  readonly ledger?: string
  /**
   * A single-upstream shorthand, for a deployment with no registry upstream.
   *
   * Transitional: the registry is the source of truth for where a model is
   * served (D68). This survives only until `upstream` becomes a registry
   * target in the two-level descriptor (D71).
   */
  readonly upstream?: {
    readonly baseUrl: string
    readonly model: string
    readonly apiKeyEnv?: string
  }
  /** Any extra keys are preserved for `config dump`. */
  readonly [key: string]: unknown
}

/** The six accepted top-level keys, in canonical order. */
export const CONFIG_DOCUMENT_KEYS = [
  'bootstrap', 'deploymentConfig', 'accessPolicy', 'budget', 'modelRegistry', 'priceCatalog',
] as const

/** Node-local runtime facts that live under `bootstrap`. */
const BOOTSTRAP_KEYS: ReadonlySet<string> = new Set([
  'version', 'deployEnv', 'instanceId', 'host', 'port', 'dataDir', 'timezone', 'currency',
  'identityFile', 'apiKeys', 'federated', 'identity', 'tokenizer', 'controlPlane',
  'gatewayBundle', 'trustRoots', 'state', 'usageShip', 'ledger', 'upstream', 'registryRemote',
])

/** Managed deployment facts that live under `deploymentConfig`. */
const DEPLOYMENT_KEYS: ReadonlySet<string> = new Set([
  'maxAttempts', 'guardrail', 'cache', 'compression', 'retry', 'egress', 'audit',
  'auditCheckpoint', 'observability', 'console', 'pricing', 'server', 'trustedProxies',
  'policy', 'usageShip', 'logging',
])

/** Every flat top-level key the six-key schema replaces, with its new home. */
const FLAT_KEY_REPLACEMENTS: Readonly<Record<string, string>> = {
  version: 'bootstrap.version',
  deployEnv: 'bootstrap.deployEnv',
  instanceId: 'bootstrap.instanceId',
  host: 'bootstrap.host',
  port: 'bootstrap.port',
  dataDir: 'bootstrap.dataDir',
  timezone: 'bootstrap.timezone',
  currency: 'bootstrap.currency',
  identityFile: 'bootstrap.identityFile',
  apiKeys: 'bootstrap.apiKeys',
  federated: 'bootstrap.federated',
  identity: 'bootstrap.identity',
  tokenizer: 'bootstrap.tokenizer',
  controlPlane: 'bootstrap.controlPlane',
  gatewayBundle: 'bootstrap.gatewayBundle',
  trustRoots: 'bootstrap.trustRoots',
  state: 'bootstrap.state',
  usageShip: 'bootstrap.usageShip (transport) and deploymentConfig.usageShip (enabled and bounds)',
  ledger: 'bootstrap.ledger',
  upstream: 'bootstrap.upstream',
  maxAttempts: 'deploymentConfig.maxAttempts',
  guardrail: 'deploymentConfig.guardrail',
  cache: 'deploymentConfig.cache',
  compression: 'deploymentConfig.compression',
  retry: 'deploymentConfig.retry',
  egress: 'deploymentConfig.egress',
  audit: 'deploymentConfig.audit',
  auditCheckpoint: 'deploymentConfig.auditCheckpoint',
  observability: 'deploymentConfig.observability',
  console: 'deploymentConfig.console',
  pricing: 'deploymentConfig.pricing',
  server: 'deploymentConfig.server',
  trustedProxies: 'deploymentConfig.trustedProxies',
  policy: 'deploymentConfig.policy',
  budgets: 'budget (descriptors and source)',
  priceCatalog: 'priceCatalog',
  models: 'registry.yaml',
}

/** The default listen port. */
export const DEFAULT_PORT = 8080

/** The built-in six-key document, before any file is read. */
export function defaultConfigDocument(): GatewayConfigDocument {
  return {
    bootstrap: {
      version: 'local-1',
      deployEnv: 'prod',
      instanceId: 'default',
      host: '127.0.0.1',
      port: DEFAULT_PORT,
      dataDir: 'data',
      timezone: systemTimezone(),
      currency: 'USD',
      ledger: 'data/usage.jsonl',
    },
    deploymentConfig: {
      maxAttempts: 3,
      // The one home for the four gate numbers is `consoleGatesOf`'s resolver;
      // the default config reuses it rather than repeating the literals.
      console: { gates: consoleGatesOf({}) },
      // Every value is explicit so `config dump` and the
      // runtime view agree on the effective policy without a half-built logger.
      logging: defaultLoggingConfig(),
    },
    accessPolicy: { authority: 'control-db', org: 'default' },
    budget: { authority: 'control-db' },
    modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
    priceCatalog: { authority: 'report' },
  }
}

/** The built-in runtime defaults, derived from {@link defaultConfigDocument}. */
export function defaultConfig(): CliConfig {
  return flattenedConfig(defaultConfigDocument())
}

/** The single tenant the deployment serves. */
export function orgOf(config: CliConfig): string {
  const org = config.accessPolicy?.org
  return typeof org === 'string' && org.trim().length > 0 ? org : 'default'
}

/**
 * Flatten a six-key document onto the runtime `CliConfig`.
 *
 * The file schema is strict; the runtime type stays flat so every existing
 * consumer keeps one view. `gatewayBundle` inherits its pins and key id from
 * `controlPlane.config`, and `budget.orgs` is derived from `accessPolicy.org`.
 */
function flattenedConfig(document: GatewayConfigDocument): CliConfig {
  const bootstrap = isRecord(document.bootstrap) ? document.bootstrap : {}
  const deployment = isRecord(document.deploymentConfig) ? document.deploymentConfig : {}
  const config: Record<string, unknown> = {}
  for (const key of BOOTSTRAP_KEYS) {
    if (bootstrap[key] !== undefined && key !== 'usageShip') config[key] = bootstrap[key]
  }
  for (const key of DEPLOYMENT_KEYS) {
    if (deployment[key] !== undefined && key !== 'usageShip' && key !== 'audit') config[key] = deployment[key]
  }
  // `usageShip` is split: transport is node-local, the switch and bounds are managed.
  const usage = {
    ...(isRecord(bootstrap.usageShip) ? bootstrap.usageShip : {}),
    ...(isRecord(deployment.usageShip) ? deployment.usageShip : {}),
  }
  if (Object.keys(usage).length > 0) config.usageShip = usage
  // `audit` carries chain policy; the checkpoint policy is its own section key.
  if (isRecord(deployment.audit)) {
    const { checkpoint, ...audit } = deployment.audit
    if (Object.keys(audit).length > 0) config.audit = audit
    if (deployment.auditCheckpoint === undefined && checkpoint !== undefined) config.auditCheckpoint = checkpoint
  }
  if (deployment.auditCheckpoint !== undefined) config.auditCheckpoint = deployment.auditCheckpoint
  // `gatewayBundle` carries transport and the control-plane retention cap.
  // The verification pins stay in `controlPlane.config` (the single home);
  // `serve` reads them from there. The cap's default is made explicit here so
  // `config dump` names the effective value even when the file omits it.
  if (isRecord(bootstrap.gatewayBundle)) {
    config.gatewayBundle = {
      keepVersions: DEFAULT_KEEP_VERSIONS,
      ...bootstrap.gatewayBundle,
    }
  }
  if (document.accessPolicy !== undefined) config.accessPolicy = document.accessPolicy
  if (document.budget !== undefined) config.budget = document.budget
  if (document.modelRegistry !== undefined) config.modelRegistry = document.modelRegistry
  if (document.priceCatalog !== undefined) config.priceCatalog = document.priceCatalog
  // The runtime budget section is derived only when the file declares a runtime
  // fact; descriptors alone do not switch enforcement on.
  if (isRecord(document.budget)) {
    const { authority: _authority, seed: _seed, ...runtime } = document.budget
    if (Object.keys(runtime).length > 0) {
      config.budgets = { ...runtime, orgs: [orgOf(config as unknown as CliConfig)] }
    }
  } else if (document.budget !== undefined) {
    config.budget = document.budget
  }
  return config as CliConfig
}

/**
 * Rebuild the six-key document from a runtime config.
 *
 * Used by `config dump --yaml`, `config dump --provenance` and
 * `managedDocumentOf`, so the nested schema has one renderer.
 */
export function documentOfConfig(config: CliConfig): GatewayConfigDocument {
  const record = config as unknown as Record<string, unknown>
  const bootstrap: Record<string, unknown> = isRecord(record.bootstrap) ? { ...record.bootstrap } : {}
  for (const key of BOOTSTRAP_KEYS) {
    if (record[key] !== undefined && key !== 'usageShip') bootstrap[key] = record[key]
  }
  const deployment: Record<string, unknown> = isRecord(record.deploymentConfig)
    ? { ...record.deploymentConfig }
    : {}
  for (const key of DEPLOYMENT_KEYS) {
    if (record[key] !== undefined && key !== 'usageShip' && key !== 'audit' && key !== 'auditCheckpoint') {
      deployment[key] = record[key]
    }
  }
  if (isRecord(record.audit)) {
    const { checkpoint, ...audit } = record.audit
    if (Object.keys(audit).length > 0) deployment.audit = audit
    if (record.auditCheckpoint === undefined && checkpoint !== undefined) deployment.auditCheckpoint = checkpoint
  }
  if (record.auditCheckpoint !== undefined) deployment.auditCheckpoint = record.auditCheckpoint
  if (isRecord(record.usageShip)) {
    const transport: Record<string, unknown> = {}
    const managed: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record.usageShip)) {
      if (key === 'url' || key === 'token' || key === 'tokenEnv') transport[key] = value
      else managed[key] = value
    }
    if (Object.keys(transport).length > 0) bootstrap.usageShip = transport
    if (Object.keys(managed).length > 0) deployment.usageShip = managed
  }
  const budget: Record<string, unknown> = isRecord(record.budget) ? { ...record.budget } : {}
  if (isRecord(record.budgets)) {
    const { orgs: _orgs, secret: _secret, ...runtime } = record.budgets
    Object.assign(budget, runtime)
  }
  return {
    bootstrap,
    deploymentConfig: deployment,
    accessPolicy: isRecord(record.accessPolicy)
      ? record.accessPolicy as unknown as AccessPolicyConfig
      : { authority: 'control-db', org: orgOf(config) },
    budget: budget as BudgetDocumentConfig,
    modelRegistry: isRecord(record.modelRegistry)
      ? record.modelRegistry as unknown as ModelRegistryDocumentConfig
      : { authority: 'control-db', seed: 'registry.yaml' },
    priceCatalog: isRecord(record.priceCatalog)
      ? record.priceCatalog as unknown as PriceCatalogDocumentConfig
      : { authority: 'report' },
  }
}

/** The resolved, deployment-wide presentation locale. */
export interface ResolvedLocale {
  /** Always set, IANA. */
  readonly timezone: string
  readonly currency: GatewayCurrency
  /** '$' for USD, '¥' for CNY. */
  readonly currencySymbol: string
}

/**
 * Validate and resolve the gateway's timezone and currency.
 *
 * Both are presentation facts: the timezone is the IANA zone used wherever the
 * code would otherwise read the host clock, and the currency is a display label
 * over unchanged integer micro-USD amounts (no FX conversion). An unset or empty
 * timezone falls back to the host zone; an unset currency is USD. A value that
 * is present but unusable is a structured startup failure, never a quiet
 * fallback.
 * @param config - the deployment configuration.
 * @param configPath - the file the values came from, for the diagnostic.
 * @returns the resolved locale.
 * @throws {StartupError} when a value is present but unusable.
 */
export function resolveLocale(config: Pick<CliConfig, 'timezone' | 'currency'>, configPath = DEFAULT_CONFIG_PATH): ResolvedLocale {
  const configuredZone = config.timezone
  const timezone = configuredZone === undefined || configuredZone.length === 0
    ? systemTimezone()
    : configuredZone
  if (!isValidTimeZone(timezone)) {
    throw new StartupError({
      stage: 'config',
      cause: 'timezone must be a valid IANA name',
      path: configPath,
      expected: 'an IANA timezone name (e.g. Asia/Shanghai)',
      received: timezone,
      resolvedConfig: configPath,
      next: 'set timezone to a valid IANA name, or remove it for the host timezone',
    })
  }
  const currency = config.currency ?? 'USD'
  if (currency !== 'USD' && currency !== 'CNY') {
    throw new StartupError({
      stage: 'config',
      cause: 'currency must be "USD" or "CNY"',
      path: configPath,
      expected: '"USD" or "CNY"',
      received: String(currency),
      resolvedConfig: configPath,
      next: 'set currency to USD or CNY, or remove it for USD',
    })
  }
  return { timezone, currency, currencySymbol: CURRENCY_SYMBOLS[currency] }
}

/** The resolved gate-line settings (D-C10-8). */
export interface ResolvedConsoleGates {
  readonly windowSeconds: number
  readonly basis: 'fault' | 'refusal'
  readonly thresholds: { readonly healthyMax: number; readonly watchMax: number }
  readonly minSamples: number
}

/**
 * Resolve the console's gate-line configuration.
 *
 * The defaults are the shipped intent: a five-minute window, a fault-rate
 * verdict, green at or below 0.1 % and yellow at or below 1 %, with a
 * two-sample guard so the element can be exercised on a quiet development
 * gateway. A production deployment should raise `minSamples`.
 * @param config - the deployment configuration.
 * @param configPath - the file the values came from, for the diagnostic.
 * @returns the four resolved knobs.
 * @throws {StartupError} when a value is present but unusable.
 */
export function consoleGatesOf(config: Pick<CliConfig, 'console'>, configPath = DEFAULT_CONFIG_PATH): ResolvedConsoleGates {
  const gates = config.console?.gates ?? {}
  const windowSeconds = gates.windowSeconds ?? 300
  if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) {
    throw new StartupError({
      stage: 'config',
      cause: 'console.gates.windowSeconds must be a positive integer',
      path: configPath,
      expected: 'a positive integer (seconds)',
      received: String(windowSeconds),
      resolvedConfig: configPath,
      next: 'set console.gates.windowSeconds, or remove it for 300',
    })
  }
  const basis = gates.basis ?? 'fault'
  if (basis !== 'fault' && basis !== 'refusal') {
    throw new StartupError({
      stage: 'config',
      cause: 'console.gates.basis must be "fault" or "refusal"',
      path: configPath,
      expected: '"fault" or "refusal"',
      received: String(basis),
      resolvedConfig: configPath,
      next: 'set console.gates.basis, or remove it for "fault"',
    })
  }
  const healthyMax = gates.thresholds?.healthyMax ?? 0.1
  const watchMax = gates.thresholds?.watchMax ?? 1
  if (!Number.isFinite(healthyMax) || !Number.isFinite(watchMax)
    || healthyMax < 0 || watchMax > 100 || healthyMax >= watchMax) {
    throw new StartupError({
      stage: 'config',
      cause: 'console.gates.thresholds must satisfy 0 <= healthyMax < watchMax <= 100',
      path: configPath,
      expected: 'two increasing percentages in [0, 100]',
      received: `healthyMax=${String(healthyMax)}, watchMax=${String(watchMax)}`,
      resolvedConfig: configPath,
      next: 'set console.gates.thresholds, or remove it for 0.1 and 1',
    })
  }
  const minSamples = gates.minSamples ?? 2
  if (!Number.isInteger(minSamples) || minSamples < 1) {
    throw new StartupError({
      stage: 'config',
      cause: 'console.gates.minSamples must be a positive integer',
      path: configPath,
      expected: 'a positive integer',
      received: String(minSamples),
      resolvedConfig: configPath,
      next: 'set console.gates.minSamples, or remove it for 2',
    })
  }
  return { windowSeconds, basis, thresholds: { healthyMax, watchMax }, minSamples }
}

/** The resolved request-path retention. */
export interface ResolvedConsoleTelemetry {
  readonly minuteBuckets: number
  readonly hourBuckets: number
}

/** The largest count either retention may take (one week of minutes, one year of hours). */
const MAX_MINUTE_BUCKETS = 7 * 24 * 60
const MAX_HOUR_BUCKETS = 365 * 24

/**
 * Resolve the console's request-path retention.
 *
 * The defaults — 60 minute buckets (one hour) in memory and 168 hour rows (one
 * week) in SQLite — live only here: the data plane reads {@link minuteBuckets}
 * and the control plane reads {@link hourBuckets} from this one answer, so a
 * deployment cannot size one side without the other.
 * @param config - the deployment configuration.
 * @param configPath - the file the values came from, for the diagnostic.
 * @returns the two resolved bucket counts.
 * @throws {StartupError} when a value is present but unusable.
 */
export function consoleTelemetryOf(config: Pick<CliConfig, 'console'>, configPath = DEFAULT_CONFIG_PATH): ResolvedConsoleTelemetry {
  const telemetry = config.console?.telemetry ?? {}
  const minuteBuckets = telemetry.minuteBuckets ?? 60
  if (!Number.isInteger(minuteBuckets) || minuteBuckets < 1 || minuteBuckets > MAX_MINUTE_BUCKETS) {
    throw new StartupError({
      stage: 'config',
      cause: 'console.telemetry.minuteBuckets must be a positive integer within one week',
      path: configPath,
      expected: `an integer in [1, ${MAX_MINUTE_BUCKETS}]`,
      received: String(minuteBuckets),
      resolvedConfig: configPath,
      next: 'set console.telemetry.minuteBuckets, or remove it for 60',
    })
  }
  const hourBuckets = telemetry.hourBuckets ?? 168
  if (!Number.isInteger(hourBuckets) || hourBuckets < 1 || hourBuckets > MAX_HOUR_BUCKETS) {
    throw new StartupError({
      stage: 'config',
      cause: 'console.telemetry.hourBuckets must be a positive integer within one year',
      path: configPath,
      expected: `an integer in [1, ${MAX_HOUR_BUCKETS}]`,
      received: String(hourBuckets),
      resolvedConfig: configPath,
      next: 'set console.telemetry.hourBuckets, or remove it for 168',
    })
  }
  return { minuteBuckets, hourBuckets }
}

/** Where one top-level config key came from. */
export type ConfigKeySource = 'default' | 'file'

/** A loaded configuration and where it came from. */
export interface LoadedConfig {
  /** The configuration. */
  readonly config: CliConfig
  /** The resolved path. */
  readonly path: string
  /** Whether the file existed. */
  readonly found: boolean
  /**
   * Per-top-level-key origin, recorded while merging defaults with the file.
   *
   * Additive: existing `loadConfig()` callers keep reading `config`/`path`/
   * `found` exactly as before. A key absent from the merged config (for example
   * the default `ledger` dropped when a file declares `dataDir`) has no entry.
   */
  readonly sources: Readonly<Record<string, ConfigKeySource>>
}

/** Read the per-top-level-key sources of a loaded config. */
export function sourcesOf(loaded: LoadedConfig): Readonly<Record<string, ConfigKeySource>> {
  return loaded.sources
}

/**
 * Record which leaf paths the YAML file actually declared.
 *
 * Default-only leaves stay `default` even when a file exists; a leaf the file
 * declared wins even when its value equals the built-in default. An empty file
 * is a file with no explicit keys, so every source stays `default`.
 */
function keySourcesOf(
  document: GatewayConfigDocument,
  explicit: Readonly<Record<string, unknown>>,
): Readonly<Record<string, ConfigKeySource>> {
  const sources: Record<string, ConfigKeySource> = {}
  const walk = (value: unknown, path: string): void => {
    if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) walk(child, path === '' ? key : `${path}.${key}`)
      return
    }
    if (Array.isArray(value)) {
      // An array is one declared value; wrapping its items individually would
      // report a source for indexes the file may not own.
      sources[path] = declaredAt(explicit, path) ? 'file' : 'default'
      return
    }
    sources[path] = declaredAt(explicit, path) ? 'file' : 'default'
  }
  walk(document, '')
  return sources
}

/** Whether the explicit document declares a dotted path. */
function declaredAt(document: unknown, path: string): boolean {
  let cursor: unknown = document
  for (const segment of path.split('.')) {
    if (!isRecord(cursor) || !(segment in cursor)) return false
    cursor = cursor[segment]
  }
  return true
}

/** The deployment-config filename (D70). */
export const DEFAULT_CONFIG_PATH = 'config/gateway.config.yaml'

/**
 * The packaged configuration candidates, in the order they are tried.
 *
 * A published package carries its own deployment. The npm tarball and the
 * release asset both ship `config/gateway.config.yaml` (and the
 * `registry.yaml` beside it) one level above the bundle, and the bundle finds
 * them relative to *itself* — `new URL(..., import.meta.url)` — the same way
 * it finds `../package.json` and `../console/`. A source checkout resolves the
 * repository's own `config/` instead.
 *
 * The candidates are absolute on purpose: a global install has no repository
 * to be relative to, and the working directory is not where a package keeps
 * its configuration.
 * @returns the candidate paths, most specific first.
 */
export function packagedConfigCandidates(): readonly string[] {
  return [
    // <pkg>/dist/aifudogs.mjs → <pkg>/config/gateway.config.yaml
    fileURLToPath(new URL('../config/gateway.config.yaml', import.meta.url)),
    // packages/cli/{src,lib}/config.ts → <repo>/config/gateway.config.yaml
    fileURLToPath(new URL('../../../config/gateway.config.yaml', import.meta.url)),
  ]
}

/**
 * The configuration a bare command reads.
 *
 * The working directory wins: a deployment that ships its own
 * `config/gateway.config.yaml` is the operator's, not the package's. Only when
 * the working directory has none does the packaged configuration answer, and
 * that is what makes `npm install -g aifudogs && aifudogs serve` boot instead
 * of refusing for want of an identity.
 *
 * An explicit `--config` never reaches this function: a named path is the
 * operator's decision, and a missing named file must stay a missing file.
 * @param cwd - the working directory to look in first.
 * @returns the path to read, absolute.
 */
export function resolveDefaultConfigPath(cwd: string = process.cwd()): string {
  const local = resolve(cwd, DEFAULT_CONFIG_PATH)
  if (existsSync(local)) return local
  for (const candidate of packagedConfigCandidates()) {
    if (existsSync(candidate)) return candidate
  }
  return local
}

/**
 * The control-plane section as a plain record.
 *
 * YAML can spell any config field as any shape, so this is the one guard every
 * control-plane consumer reads through: a malformed section is treated as
 * absent identically in `org`, `keys`, `control`, `reconcile` and `serve`.
 */
export function controlSectionOf<T extends object = Record<string, unknown>>(config: CliConfig): T {
  const section = (config as Record<string, unknown>).controlPlane
  return (isRecord(section) ? section : {}) as T
}

/** The config-bundle verification pins. */
export interface ConfigBundlePins {
  /** `kid` → public-key pin (a PEM path or the PEM text itself). */
  readonly publicKeys: Readonly<Record<string, unknown>>
  /** The kid the control plane signs with, when it is pinned. */
  readonly kid?: string
}

/**
 * Read the config-bundle verification pins from a `controlPlane.config` value.
 *
 * The six-key schema has exactly one home for them: `controlPlane.config`
 * (`kid` plus the `kid → SPKI PEM` map). `gatewayBundle` has no pin of its own
 * and cannot override this one, so validation and the data
 * plane's startup injection read this one map through the same guard.
 * @param section - the raw `controlPlane.config` value.
 * @returns the pins; an empty map when nothing was pinned.
 */
function pinsOfConfigSection(section: unknown): ConfigBundlePins {
  const record = isRecord(section) ? section : {}
  const rawKeys = record['publicKeys']
  const publicKeys: Record<string, unknown> = {}
  if (isRecord(rawKeys)) {
    for (const [kid, pin] of Object.entries(rawKeys)) publicKeys[kid] = pin
  }
  const rawKid = record['kid']
  return {
    publicKeys,
    ...(typeof rawKid === 'string' && rawKid.length > 0 ? { kid: rawKid } : {}),
  }
}

/**
 * Read the config-bundle verification pins from the deployment config.
 * @param config - the deployment config.
 * @returns the pins; an empty map when the deployment pinned none.
 */
export function configBundlePinsOf(config: CliConfig): ConfigBundlePins {
  return pinsOfConfigSection(controlSectionOf<{ readonly config?: unknown }>(config).config)
}

/** The filename of the control plane's co-located database. */
export const CONTROL_DATABASE_FILENAME = 'control.sqlite'

/** The four default paths every CLI command derives from a deployment config. */
export interface ResolvedPaths {
  /** The state directory (the configured `dataDir`, defaulting to `data`). */
  readonly dataDir: string
  /** The ledger (`config.ledger ?? <dataDir>/usage.jsonl`), as configured. */
  readonly ledger: string
  /** The control database (`controlPlane.database ?? <dataDir>/control.sqlite`), as configured. */
  readonly controlDb: string
  /**
   * The registry seed, resolved beside the deployment config.
   *
   * A configured `modelRegistry.seed` wins over the default `registry.yaml`;
   * either way the path is config-file-relative.
   */
  readonly registry: string
  /**
   * Whether the registry seed must exist.
   *
   * The default name is optional — a fresh checkout serves the built-in mock
   * until an operator writes `registry.yaml` — but a seed the config names must
   * be there. Serving a catalogue nobody asked for is the silent fallback
   * this flag exists to prevent.
   */
  readonly registryRequired: boolean
}

/**
 * Resolve the default paths once, so no command re-derives them.
 *
 * The values are the configured strings with the defaults applied, not
 * absolute paths — callers still apply `resolve()` where they always did. That
 * keeps rendered strings (and the relative `dataDir` in `keys`/`cache`) exactly
 * as they were before this seam existed.
 */
export function resolvePaths(config: CliConfig, configPath = DEFAULT_CONFIG_PATH): ResolvedPaths {
  const dataDir = config.dataDir ?? 'data'
  const control = controlSectionOf<{ readonly database?: string }>(config)
  const seed = config.modelRegistry?.seed ?? DEFAULT_REGISTRY_PATH
  return {
    dataDir,
    ledger: config.ledger ?? `${dataDir}/usage.jsonl`,
    controlDb: control.database ?? `${dataDir}/${CONTROL_DATABASE_FILENAME}`,
    registry: registryPathFor(configPath, seed),
    registryRequired: seed !== DEFAULT_REGISTRY_PATH,
  }
}

/** The console credential family, resolved from one source. */
export interface ConsoleCredentials {
  /** The key `doctor` and `serve` use against the data-plane admin routes. */
  readonly key: string | undefined
  /** The bootstrap token to sign a running console in with, when one exists. */
  readonly token: string | undefined
}

/**
 * Resolve the console credentials.
 * @param config - the deployment config.
 * @param running - a running control plane, when one exists.
 * @returns the status-route key and the console login token.
 */
export function consoleCredentialsOf(
  config: CliConfig,
  running?: { readonly adminToken?: string },
): ConsoleCredentials {
  return {
    key: typeof config.consoleKey === 'string' ? config.consoleKey : process.env.AIFUDOGS_ADMIN_KEY,
    token: running?.adminToken,
  }
}

/** Whether the text is a JSON document. */
function isJsonDocument(text: string): boolean {
  const trimmed = text.trimStart()
  // YAML accepts flow collections, so `{ host: x }` is valid YAML that is not
  // valid JSON. Only a document JSON.parse accepts is a JSON configuration.
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** The diagnostic for the retired JSON reader (D70). */
function jsonRetired(path: string, received: string): StartupError {
  return new StartupError({
    stage: 'config',
    cause: t('cli.config.jsonRetired'),
    path,
    expected: DEFAULT_CONFIG_PATH,
    received,
    resolvedConfig: path,
    next: `rename it to ${join(dirname(path), DEFAULT_CONFIG_PATH)}`,
  })
}

/** The diagnostic for `models[]` in the deployment config (D69). */
function modelsMoved(path: string): StartupError {
  const registry = join(dirname(path), DEFAULT_REGISTRY_PATH)
  return new StartupError({
    stage: 'config',
    cause: t('cli.config.modelsMoved'),
    path,
    expected: DEFAULT_REGISTRY_PATH,
    received: 'models[] in the deployment config',
    resolvedConfig: path,
    next: `move models[] to ${registry}`,
  })
}

/** Build a structured `config` startup failure for the six-key schema. */
function documentError(
  configPath: string,
  cause: string,
  expected: string,
  received: string,
  next: string,
): StartupError {
  return new StartupError({
    stage: 'config',
    cause,
    path: configPath,
    expected,
    received,
    resolvedConfig: configPath,
    next,
  })
}

/** Require a mapping, with a named diagnostic. */
function requireMapping(value: unknown, configPath: string, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw documentError(
      configPath,
      `${field} must be a mapping`,
      `a YAML mapping for ${field}`,
      renderValue(value),
      `write ${field} as a mapping`,
    )
  }
  return value
}

/** Require a non-empty string. */
function requireString(value: unknown, configPath: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw documentError(
      configPath,
      `${field} is required and must be a non-empty string`,
      `a non-empty string for ${field}`,
      renderValue(value),
      `set ${field}`,
    )
  }
  return value
}

/**
 * One config channel the six-key schema retires.
 *
 * One table decides the verdict for a file and for a config object handed to
 * `serve` by a test or an embedder. `validate*()` readers and
 * `refuseRemovedConfigKeys()` both read it, so a channel cannot be refused in
 * one shape and silently accepted in another, and there is one severity: a
 * retired key is a startup failure, never a warning.
 */
export interface RetiredConfigChannel {
  /**
   * The flattened runtime keys `refuseRemovedConfigKeys()` scans. The nested
   * `bootstrap.*` and `deploymentConfig.*` spellings are derived, so a channel
   * is listed once per runtime name.
   */
  readonly runtime: readonly string[]
  /**
   * The field name `validateGatewayConfigDocument()` reports for the channel.
   * It is the same string for most channels, but `bootstrap.registryRemote`
   * names the nested entry the loader sees.
   */
  readonly document: readonly string[]
  /** Where the setting lives now, or `nothing: …` when it has no replacement. */
  readonly replacement: string
  /** Why the channel was retired. */
  readonly why: string
}

export const RETIRED_CONFIG_CHANNELS: readonly RetiredConfigChannel[] = [
  {
    runtime: [
      'policy.remote', 'policy.bundle', 'policy.signerSecret', 'policy.signerSecretEnv',
    ],
    document: ['policy.remote', 'policy.bundle', 'policy.signerSecret', 'policy.signerSecretEnv'],
    replacement: 'the signed gateway config bundle is the only policy source',
    why: 'HMAC policy signing and the policy distribution channel were removed with the signed bundle',
  },
  {
    runtime: ['registryRemote', 'bootstrap.registryRemote'],
    document: ['bootstrap.registryRemote'],
    replacement: 'the modelRegistry section of the signed gateway config bundle is the only registry source',
    why: 'the signed bundle is the only registry distribution channel',
  },
  {
    runtime: ['controlPlane.org'],
    document: ['controlPlane.org'],
    replacement: 'accessPolicy.org',
    why: 'the tenant is a single compiled value',
  },
  {
    runtime: ['controlPlane.signingSecret', 'controlPlane.signingSecretEnv'],
    document: ['controlPlane.signingSecret', 'controlPlane.signingSecretEnv'],
    replacement: 'controlPlane.config.signingKey (Ed25519)',
    why: 'HMAC signing was removed',
  },
  {
    runtime: ['controlPlane.registry'],
    document: ['controlPlane.registry'],
    replacement: 'nothing: registry generations are unsigned',
    why: 'the registry signing key was removed',
  },
  {
    runtime: ['gatewayBundle.publicKeys'],
    document: ['gatewayBundle.publicKeys'],
    replacement: 'controlPlane.config.publicKeys',
    why: 'the bundle has no independent pin',
  },
  {
    runtime: ['gatewayBundle.kid'],
    document: ['gatewayBundle.kid'],
    replacement: 'controlPlane.config.kid',
    why: 'the bundle has no independent key id',
  },
  {
    runtime: ['gatewayBundle.instanceId'],
    document: ['gatewayBundle.instanceId'],
    replacement: 'bootstrap.instanceId',
    why: 'the instance identity is a node fact',
  },
  {
    runtime: ['trustRoots.trustRef'],
    document: ['trustRoots.trustRef'],
    replacement: 'trustRoots.audit',
    why: 'the single audit trust root is inline',
  },
  {
    runtime: ['budget.signerSecret', 'budgets.signerSecret', 'budget.signerSecretEnv', 'budgets.signerSecretEnv'],
    document: ['budget.signerSecret', 'budget.signerSecretEnv'],
    replacement: 'nothing: HMAC signing was removed',
    why: 'budget snapshots are unsigned',
  },
  {
    runtime: ['budget.orgs'],
    document: ['budget.orgs'],
    replacement: 'accessPolicy.org',
    why: 'the tenant is a single value',
  },
]

/** The table entry for a retired field; a name outside the table is a defect. */
function retiredChannel(field: string): RetiredConfigChannel {
  const channel = RETIRED_CONFIG_CHANNELS.find(
    entry => entry.runtime.includes(field) || entry.document.includes(field),
  )
  if (channel === undefined) throw new Error(`${field} is not a retired config channel`)
  return channel
}

/** Refuse a removed key with the replacement it now lives under. */
function removedKey(configPath: string, field: string): never {
  const channel = retiredChannel(field)
  throw documentError(
    configPath,
    `${field} is not accepted: ${channel.why}`,
    channel.replacement,
    field,
    `move the setting to ${channel.replacement}`,
  )
}

/** Resolve a dotted path, treating a non-record on the way as absent. */
function dottedValue(root: unknown, segments: readonly string[]): unknown {
  let current: unknown = root
  for (const segment of segments) {
    if (!isRecord(current)) return undefined
    current = current[segment]
  }
  return current
}

/**
 * Refuse every retired config channel in a runtime config.
 *
 * A file is already refused by `loadConfig()`, but `serve` also accepts a config
 * object from tests and embedders. Silently ignoring a `signerSecret` or a
 * `registryRemote` would leave a deployment believing it configured a channel
 * that does not exist, so every entry in {@link RETIRED_CONFIG_CHANNELS} is a
 * named startup failure naming its replacement — in the flattened shape and in
 * the nested document shape (`bootstrap.*`, `deploymentConfig.*`).
 * @param config - the deployment config.
 * @param configPath - the config path, for diagnostics.
 * @throws {StartupError} for any retired channel.
 */
export function refuseRemovedConfigKeys(config: CliConfig, configPath: string): void {
  const record = config as unknown as Record<string, unknown>
  for (const channel of RETIRED_CONFIG_CHANNELS) {
    for (const path of channel.runtime) {
      // A flattened config carries the runtime path; a document-shaped config
      // carries the same channel under `bootstrap.*` or `deploymentConfig.*`.
      const candidates = path.startsWith('bootstrap.') || path.startsWith('deploymentConfig.')
        ? [path]
        : [path, `bootstrap.${path}`, `deploymentConfig.${path}`]
      const location = candidates.find(
        candidate => dottedValue(record, candidate.split('.')) !== undefined,
      )
      if (location === undefined) continue
      throw new StartupError({
        stage: 'config',
        cause: `${location} is no longer part of the gateway configuration`,
        path: configPath,
        expected: channel.replacement,
        received: location,
        resolvedConfig: configPath,
        next: `remove ${location}; ${channel.replacement}`,
      })
    }
  }
}

/** Validate a `kid` → public-key-path map. */
function validatePublicKeyMap(value: unknown, configPath: string, field: string): void {
  const keys = requireMapping(value, configPath, field)
  if (Object.keys(keys).length === 0) {
    throw documentError(
      configPath,
      `${field} must pin at least one public key`,
      'a non-empty kid → SPKI PEM path map',
      '{}',
      `add the public half of the config-bundle signing key to ${field}`,
    )
  }
  for (const [kid, path] of Object.entries(keys)) {
    if (kid.trim().length === 0 || typeof path !== 'string' || path.trim().length === 0) {
      throw documentError(
        configPath,
        `${field} must map every kid to a non-empty path`,
        'a non-empty kid → SPKI PEM path map',
        `${kid}: ${renderValue(path)}`,
        `fix ${field}[${kid}]`,
      )
    }
    if (!existsSync(resolve(path))) continue
    const pem = readFileSync(resolve(path), 'utf8')
    if (!pem.includes('BEGIN PUBLIC KEY')) {
      throw documentError(
        configPath,
        `${field}[${kid}] is not an SPKI public key`,
        'a PEM public key (BEGIN PUBLIC KEY)',
        path,
        'point the pin at the public half of the signing key',
      )
    }
  }
}

/**
 * Validate the control plane's bundle signing pair when both halves are present.
 *
 * The public pin is the only verification home; a private key whose public half
 * does not match the pin would sign bundles the data plane refuses.
 */
function validateBundleKeyPair(inner: Readonly<Record<string, unknown>>, configPath: string): void {
  const signingKey = inner.signingKey
  if (typeof signingKey !== 'string' || !existsSync(resolve(signingKey))) return
  let derived: string
  try {
    derived = createPublicKey(readFileSync(resolve(signingKey), 'utf8'))
      .export({ type: 'spki', format: 'pem' })
      .toString()
  } catch (error) {
    throw documentError(
      configPath,
      'controlPlane.config.signingKey is not a readable Ed25519 private key',
      'an Ed25519 PKCS#8 PEM private key',
      error instanceof Error ? error.message : String(error),
      'generate the key with `openssl genpkey -algorithm ed25519`',
    )
  }
  const kid = typeof inner.kid === 'string' ? inner.kid : undefined
  // The same map `serve` injects: validation cannot accept a pair whose pin the
  // data plane would read as absent.
  const pinned = pinsOfConfigSection(inner).publicKeys[kid ?? '']
  if (typeof pinned !== 'string' || !existsSync(resolve(pinned))) return
  if (readFileSync(resolve(pinned), 'utf8').trim() !== derived.trim()) {
    throw documentError(
      configPath,
      'controlPlane.config.publicKeys does not match controlPlane.config.signingKey',
      `the public half of ${signingKey} at controlPlane.config.publicKeys[${kid ?? 'kid'}]`,
      pinned,
      'regenerate the pin with `openssl pkey -in <signing-key> -pubout`',
    )
  }
}

/** Validate the node-local `bootstrap` section. */
function validateBootstrap(value: unknown, configPath: string): void {
  const bootstrap = requireMapping(value, configPath, 'bootstrap')
  requireString(bootstrap.instanceId, configPath, 'bootstrap.instanceId')
  if (bootstrap.registryRemote !== undefined) {
    removedKey(configPath, 'bootstrap.registryRemote')
  }
  for (const key of Object.keys(bootstrap)) {
    if (BOOTSTRAP_KEYS.has(key)) continue
    const replacement = FLAT_KEY_REPLACEMENTS[key]
    if (DEPLOYMENT_KEYS.has(key) || replacement !== undefined) {
      throw documentError(
        configPath,
        `"${key}" does not belong under bootstrap`,
        replacement ?? `deploymentConfig.${key}`,
        `bootstrap.${key}`,
        `move the setting to ${replacement ?? `deploymentConfig.${key}`}`,
      )
    }
    throw documentError(
      configPath,
      `unknown key "bootstrap.${key}"`,
      [...BOOTSTRAP_KEYS].join(', '),
      `bootstrap.${key}`,
      'remove the unknown key',
    )
  }

  const controlPlane = bootstrap.controlPlane
  if (controlPlane !== undefined) {
    const section = requireMapping(controlPlane, configPath, 'bootstrap.controlPlane')
    if (section.org !== undefined) removedKey(configPath, 'controlPlane.org')
    if (section.signingSecret !== undefined) removedKey(configPath, 'controlPlane.signingSecret')
    if (section.signingSecretEnv !== undefined) removedKey(configPath, 'controlPlane.signingSecretEnv')
    if (section.registry !== undefined) removedKey(configPath, 'controlPlane.registry')
    if (section.login !== undefined) {
      const login = requireMapping(section.login, configPath, 'bootstrap.controlPlane.login')
      requireString(login.principal, configPath, 'controlPlane.login.principal')
      requireString(login.credential, configPath, 'controlPlane.login.credential')
    }
    if (section.config !== undefined) {
      const inner = requireMapping(section.config, configPath, 'bootstrap.controlPlane.config')
      if (inner.kid !== undefined) requireString(inner.kid, configPath, 'controlPlane.config.kid')
      if (inner.signingKey !== undefined) requireString(inner.signingKey, configPath, 'controlPlane.config.signingKey')
      if (inner.publicKeys !== undefined) {
        validatePublicKeyMap(inner.publicKeys, configPath, 'controlPlane.config.publicKeys')
      }
      validateBundleKeyPair(inner, configPath)
    }
  }

  const gatewayBundle = bootstrap.gatewayBundle
  if (gatewayBundle !== undefined) {
    const section = requireMapping(gatewayBundle, configPath, 'bootstrap.gatewayBundle')
    if (section.publicKeys !== undefined) {
      removedKey(configPath, 'gatewayBundle.publicKeys')
    }
    if (section.kid !== undefined) {
      removedKey(configPath, 'gatewayBundle.kid')
    }
    if (section.instanceId !== undefined) {
      removedKey(configPath, 'gatewayBundle.instanceId')
    }
    if (section.strictVersionMode !== undefined && typeof section.strictVersionMode !== 'boolean') {
      throw documentError(
        configPath,
        'gatewayBundle.strictVersionMode must be a boolean',
        'true or false',
        String(section.strictVersionMode),
        'set strictVersionMode to true or false, or omit it for the deployEnv default',
      )
    }
    if (section.keepVersions !== undefined) {
      if (typeof section.keepVersions !== 'number' || !Number.isInteger(section.keepVersions)) {
        throw documentError(
          configPath,
          'bootstrap.gatewayBundle.keepVersions must be an integer',
          'a whole number of retained bundle versions (at least 2)',
          String(section.keepVersions),
          'set bootstrap.gatewayBundle.keepVersions to an integer, or omit it for the default of 50',
        )
      }
      if (section.keepVersions < 2) {
        throw documentError(
          configPath,
          'bootstrap.gatewayBundle.keepVersions must be at least 2',
          'an integer >= 2 (one row cannot hold both the active version and a rollback target)',
          String(section.keepVersions),
          'set bootstrap.gatewayBundle.keepVersions to 2 or more, or omit it for the default of 50',
        )
      }
    }
    requireString(section.url, configPath, 'bootstrap.gatewayBundle.url')
    const control = isRecord(bootstrap.controlPlane) && isRecord(bootstrap.controlPlane.config)
      ? bootstrap.controlPlane.config
      : {}
    if (!isRecord(control.publicKeys) || Object.keys(control.publicKeys).length === 0) {
      throw documentError(
        configPath,
        'gatewayBundle requires a verification pin',
        'controlPlane.config.publicKeys',
        'no public keys',
        'pin the config-bundle public key at controlPlane.config.publicKeys; gatewayBundle cannot carry its own',
      )
    }
    // A pin without a publisher is a deployment that cannot ever issue a
    // bundle. Only dev may generate the signer (under dataDir); everywhere
    // else the control plane refuses to generate one, so a missing key here
    // would otherwise leave the routes answering `501` on a plane that still
    // looks healthy.
    if (control.signingKey === undefined && bootstrap.deployEnv !== 'dev') {
      throw documentError(
        configPath,
        'gatewayBundle requires controlPlane.config.signingKey outside deployEnv: dev',
        'controlPlane.config.signingKey',
        'no signing key',
        'point controlPlane.config.signingKey at the control plane Ed25519 signer; only deployEnv: dev may generate one',
      )
    }
  }

  const trustRoots = bootstrap.trustRoots
  if (trustRoots !== undefined) {
    const section = requireMapping(trustRoots, configPath, 'bootstrap.trustRoots')
    if (section.trustRef !== undefined) removedKey(configPath, 'trustRoots.trustRef')
    for (const key of Object.keys(section)) {
      if (key !== 'audit') {
        throw documentError(
          configPath,
          `unknown key "bootstrap.trustRoots.${key}"`,
          'audit',
          `bootstrap.trustRoots.${key}`,
          'the node has one audit trust root; remove the extra domain',
        )
      }
    }
    if (section.audit !== undefined) {
      const audit = requireMapping(section.audit, configPath, 'bootstrap.trustRoots.audit')
      const allowed = new Set(['ledgerId', 'anchors', 'signingKey', 'kid', 'verifyKeys', 'unsigned', 'witness'])
      for (const key of Object.keys(audit)) {
        if (!allowed.has(key)) {
          throw documentError(
            configPath,
            `"${key}" is not a field of the single audit trust root`,
            'ledgerId, anchors, signingKey, kid, verifyKeys',
            `bootstrap.trustRoots.audit.${key}`,
            'keep one audit trust root; there is no per-kid map layer and no trustRef',
          )
        }
      }
      requireString(audit.ledgerId, configPath, 'bootstrap.trustRoots.audit.ledgerId')
      requireString(audit.kid, configPath, 'bootstrap.trustRoots.audit.kid')
      requireString(audit.signingKey, configPath, 'bootstrap.trustRoots.audit.signingKey')
      validatePublicKeyMap(audit.verifyKeys, configPath, 'bootstrap.trustRoots.audit.verifyKeys')
    }
  }
}

/** The loaders this build can parse. An unknown id is a config error. */
const PRICE_SOURCE_LOADERS = ['genai-prices'] as const

/** The message for a reintroduced ordering key; one source is selected, always. */
const PRICE_SOURCE_ORDERING_ERROR = 'a deployment selects one source; declare the others and select one with `pricing.defaultSource`'

/** Validate the pricing selection and its declarations. */
function validatePricingConfig(value: unknown, configPath: string): void {
  const pricing = requireMapping(value, configPath, 'deploymentConfig.pricing')
  const ordering = ['priority', 'order']
  for (const key of ordering) {
    if (pricing[key] !== undefined) {
      throw documentError(configPath, PRICE_SOURCE_ORDERING_ERROR, 'pricing.defaultSource', `pricing.${key}`, 'remove the ordering key and select one source')
    }
  }
  // `catalog.source` was the old selector name. A full replacement means an
  // operator who leaves it behind gets a named migration error, never a silent
  // fall-back to `seed`.
  if (pricing.catalog !== undefined && isRecord(pricing.catalog)) {
    if (pricing.catalog['source'] !== undefined) {
      throw documentError(configPath, '`pricing.catalog.source` was replaced by `pricing.defaultSource`', 'pricing.defaultSource', 'pricing.catalog.source', 'move the selected id to pricing.defaultSource')
    }
  }
  // The currency settings seed the control plane; a console override
  // wins at runtime. Validate them here so a typo is a startup error, never a
  // silently wrong exchange rate on an invoice.
  const currencies = pricing.currencies
  if (currencies !== undefined) {
    if (!Array.isArray(currencies) || currencies.length === 0
      || currencies.some(code => typeof code !== 'string' || code.trim().length === 0)) {
      throw documentError(configPath, 'pricing.currencies must be a non-empty list of currency codes', 'a YAML list of codes', renderValue(currencies), 'set pricing.currencies to [USD, CNY]')
    }
    if (new Set(currencies).size !== currencies.length) {
      throw documentError(configPath, 'pricing.currencies contains a duplicate code', 'unique currency codes', renderValue(currencies), 'list each currency once')
    }
  }
  for (const key of ['currency', 'baseCurrency'] as const) {
    const value = pricing[key]
    if (value !== undefined) requireString(value, configPath, `deploymentConfig.pricing.${key}`)
    if (typeof value === 'string' && Array.isArray(currencies) && !currencies.includes(value)) {
      throw documentError(configPath, `pricing.${key} "${value}" is not in pricing.currencies`, 'a code from pricing.currencies', String(value), `add ${value} to pricing.currencies or change pricing.${key}`)
    }
  }
  if (pricing.asOf !== undefined) requireString(pricing.asOf, configPath, 'deploymentConfig.pricing.asOf')
  const exchange = pricing.exchange
  if (exchange !== undefined) {
    const rates = requireMapping(exchange, configPath, 'deploymentConfig.pricing.exchange')
    for (const [quote, rate] of Object.entries(rates)) {
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
        throw documentError(configPath, `pricing.exchange.${quote} must be a positive number`, 'a quote rate', renderValue(rate), 'set a finite positive rate')
      }
    }
  }
  const catalog = pricing.catalog === undefined
    ? undefined
    : requireMapping(pricing.catalog, configPath, 'deploymentConfig.pricing.catalog')
  if (catalog !== undefined) {
    for (const key of ordering) {
      if (catalog[key] !== undefined) {
        throw documentError(configPath, PRICE_SOURCE_ORDERING_ERROR, 'pricing.defaultSource', `pricing.catalog.${key}`, 'remove the ordering key and select one source')
      }
    }
  }
  const defaultSource = pricing.defaultSource
  if (defaultSource !== undefined) {
    if (Array.isArray(defaultSource)) {
      throw documentError(configPath, PRICE_SOURCE_ORDERING_ERROR, 'a single source id or `seed`', 'pricing.defaultSource: [...]', 'declare alternatives under pricing.sources and select one id')
    }
    requireString(defaultSource, configPath, 'pricing.defaultSource')
  }
  const declared = new Set<string>()
  const sources = pricing.sources
  if (sources !== undefined) {
    if (!Array.isArray(sources)) {
      throw documentError(configPath, 'pricing.sources must be a list of declarations', 'a YAML list', renderValue(sources), 'write pricing.sources as a list')
    }
    for (const [index, entry] of sources.entries()) {
      const field = `deploymentConfig.pricing.sources[${index}]`
      const def = requireMapping(entry, configPath, field)
      const id = requireString(def.id, configPath, `${field}.id`)
      if (declared.has(id)) {
        throw documentError(configPath, `duplicate price source id "${id}"`, 'unique ids', `${field}.id`, 'give each declaration a distinct id')
      }
      declared.add(id)
      for (const key of ordering) {
        if (def[key] !== undefined) {
          throw documentError(configPath, PRICE_SOURCE_ORDERING_ERROR, 'pricing.defaultSource', `${field}.${key}`, 'remove the ordering key and select one source')
        }
      }
      if (Array.isArray(def.source)) {
        throw documentError(configPath, PRICE_SOURCE_ORDERING_ERROR, 'a single source id or `seed`', `${field}.source`, 'declare alternatives under pricing.sources and select one id')
      }
      if (def.kind !== 'website' && def.kind !== 'file' && def.kind !== 'registry') {
        throw documentError(configPath, `${field}.kind must be website, file or registry`, 'website | file | registry', renderValue(def.kind), 'set kind to website, file or registry')
      }
      if (def.kind === 'registry') {
        // The built-in `registry` loader reads the local model registry; no
        // external loader or network address is involved.
        requireString(def.file, configPath, `${field}.file`)
        if (def.loader !== undefined) requireString(def.loader, configPath, `${field}.loader`)
        if (def.website !== undefined || def.url !== undefined || def.path !== undefined) {
          throw documentError(configPath, `${field} of kind registry must not declare a website or path`, 'only id, kind, file and currency', `${field}: website/path`, 'remove the website/path and set `file` to the registry file')
        }
      } else {
        const loader = requireString(def.loader, configPath, `${field}.loader`)
        if (!(PRICE_SOURCE_LOADERS as readonly string[]).includes(loader)) {
          throw documentError(configPath, `unknown price source loader "${loader}"`, `one of ${PRICE_SOURCE_LOADERS.join(', ')}`, `${field}.loader`, 'use a declared loader id')
        }
        const addressField = def.kind === 'website' ? `${field}.website` : `${field}.path`
        requireString(def.kind === 'website' ? def.website ?? def.url : def.path, configPath, addressField)
        if (def.file !== undefined) {
          throw documentError(configPath, `${field} of kind ${def.kind} must not declare a registry file`, 'path or website', `${field}.file`, 'remove `file`; it belongs to a registry source')
        }
      }
      if (def.sha256 !== undefined) {
        const pin = typeof def.sha256 === 'string' ? def.sha256.replace(/^sha256:/i, '') : ''
        if (!/^[0-9a-f]{64}$/i.test(pin)) {
          throw documentError(configPath, `${field}.sha256 must be 64 hex digits`, 'a SHA-256 body digest', renderValue(def.sha256), 'set sha256 to the digest of the document bytes')
        }
      }
      if (def.refresh !== undefined && def.refresh !== 'startup' && def.refresh !== 'interval'
        && def.refresh !== 'manual' && def.refresh !== 'once') {
        throw documentError(configPath, `${field}.refresh is not a known policy`, 'startup | interval | manual | once', renderValue(def.refresh), 'set a known refresh policy')
      }
    }
  }
  if (typeof defaultSource === 'string' && defaultSource !== 'seed' && !declared.has(defaultSource)) {
    // Legacy `catalog.url` compiles to one definition named `default`.
    const legacySelected = defaultSource === 'default' && (catalog?.website ?? catalog?.url) !== undefined
    if (!legacySelected) {
      const choices = [...declared, 'seed'].join(', ')
      throw documentError(configPath, `unknown price source "${defaultSource}"`, `one of ${choices}`, 'pricing.defaultSource', 'declare the source under pricing.sources or select `seed`')
    }
  }
}

/**
 * Validate the deployment-wide logging policy.
 *
 * Log bounds are deployment policy, not node-local facts, so the section is
 * validated in the strict document alongside `observability`/`pricing`. Every
 * rejected value names its dotted field, the accepted shape and the next step;
 * nothing is silently clamped. Partial sections are
 * allowed — the composition root fills the defaults — but every key that
 * *is* present must be usable and belongs to the closed shape.
 */
function validateLoggingConfig(value: unknown, configPath: string): void {
  const root = 'deploymentConfig.logging'
  const logging = requireMapping(value, configPath, root)

  /** Reject a key that would otherwise be accepted and silently ignored. */
  const onlyKeys = (section: Record<string, unknown>, field: string, allowed: readonly string[]): void => {
    for (const key of Object.keys(section)) {
      if (!allowed.includes(key)) {
        throw documentError(
          configPath,
          `unknown key "${field}.${key}"`,
          allowed.join(', '),
          `${field}.${key}`,
          `remove the unknown key from ${field}`,
        )
      }
    }
  }

  /** Validate a closed enum, when present. */
  const oneOf = (field: string, candidate: unknown, allowed: readonly string[]): void => {
    if (candidate === undefined) return
    if (typeof candidate !== 'string' || !allowed.includes(candidate)) {
      throw documentError(
        configPath,
        `${field} must be one of ${allowed.join(', ')}`,
        allowed.join(', '),
        renderValue(candidate),
        `set ${field} to one of ${allowed.join(', ')}`,
      )
    }
  }

  /** A whole, positive bound or interval; a bad value is never clamped. */
  const positive = (field: string, candidate: unknown): void => {
    if (candidate === undefined) return
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 1) {
      throw documentError(
        configPath,
        `${field} must be a positive integer`,
        'a positive integer',
        renderValue(candidate),
        `set ${field} to a positive integer, or omit it for the default`,
      )
    }
  }

  onlyKeys(logging, root, ['level', 'format', 'file', 'shutdown', 'budgets'])
  oneOf(`${root}.level`, logging.level, ['debug', 'info', 'warn', 'error'])
  oneOf(`${root}.format`, logging.format, ['auto', 'pretty', 'json'])

  if (logging.file !== undefined) {
    const fileField = `${root}.file`
    const file = requireMapping(logging.file, configPath, fileField)
    onlyKeys(file, fileField, ['enabled', 'path', 'rotation', 'queue'])
    if (file.enabled !== undefined && typeof file.enabled !== 'boolean') {
      throw documentError(
        configPath,
        `${fileField}.enabled must be a boolean`,
        'true or false',
        renderValue(file.enabled),
        `set ${fileField}.enabled to true or false, or omit it for the default (false)`,
      )
    }
    if (file.path !== undefined && typeof file.path !== 'string') {
      throw documentError(
        configPath,
        `${fileField}.path must be a string path relative to dataDir`,
        'a path relative to dataDir, e.g. logs/gateway.ndjson',
        renderValue(file.path),
        `set ${fileField}.path to a string, or omit it for logs/gateway.ndjson`,
      )
    }
    if (file.rotation !== undefined) {
      const rotationField = `${fileField}.rotation`
      const rotation = requireMapping(file.rotation, configPath, rotationField)
      onlyKeys(rotation, rotationField, ['maxBytes', 'maxDays', 'retentionDays'])
      for (const key of ['maxBytes', 'maxDays', 'retentionDays'] as const) {
        positive(`${rotationField}.${key}`, rotation[key])
      }
    }
    if (file.queue !== undefined) {
      const queueField = `${fileField}.queue`
      const queue = requireMapping(file.queue, configPath, queueField)
      onlyKeys(queue, queueField, ['maxBufferedRecords', 'maxBufferedBytes', 'dropPolicy'])
      positive(`${queueField}.maxBufferedRecords`, queue.maxBufferedRecords)
      positive(`${queueField}.maxBufferedBytes`, queue.maxBufferedBytes)
      // `block` would let a full sink stall the caller — forbidden by G1.
      if (queue.dropPolicy !== undefined && queue.dropPolicy !== 'drop-oldest') {
        throw documentError(
          configPath,
          `${queueField}.dropPolicy must be drop-oldest; block can stall the runtime path`,
          'drop-oldest',
          renderValue(queue.dropPolicy),
          `set ${queueField}.dropPolicy to drop-oldest`,
        )
      }
    }
  }

  if (logging.shutdown !== undefined) {
    const shutdownField = `${root}.shutdown`
    const shutdown = requireMapping(logging.shutdown, configPath, shutdownField)
    onlyKeys(shutdown, shutdownField, ['flushTimeoutMs'])
    const timeout = shutdown.flushTimeoutMs
    positive(`${shutdownField}.flushTimeoutMs`, timeout)
    if (typeof timeout === 'number' && timeout > 10_000) {
      throw documentError(
        configPath,
        `${shutdownField}.flushTimeoutMs exceeds the hard cap`,
        'an integer between 1 and 10000 milliseconds',
        renderValue(timeout),
        `set ${shutdownField}.flushTimeoutMs to 10000 or less`,
      )
    }
  }

  if (logging.budgets !== undefined) {
    const budgetsField = `${root}.budgets`
    const budgets = requireMapping(logging.budgets, configPath, budgetsField)
    const budgetKeys = ['maxStringChars', 'maxDepth', 'maxArrayItems', 'maxStackChars', 'maxRecordBytes'] as const
    onlyKeys(budgets, budgetsField, budgetKeys)
    for (const key of budgetKeys) positive(`${budgetsField}.${key}`, budgets[key])
    // A record cannot have a total-byte ceiling smaller than the bounded
    // fields it must contain. Ordering is rejected, never clamped upward.
    const record = budgets.maxRecordBytes
    if (typeof record === 'number' && typeof budgets.maxStringChars === 'number' && record < budgets.maxStringChars) {
      throw documentError(
        configPath,
        `${budgetsField}.maxRecordBytes is smaller than ${budgetsField}.maxStringChars`,
        `maxRecordBytes >= maxStringChars (${String(budgets.maxStringChars)})`,
        `${budgetsField}.maxRecordBytes: ${String(record)}`,
        `raise ${budgetsField}.maxRecordBytes or lower ${budgetsField}.maxStringChars`,
      )
    }
    if (typeof record === 'number' && typeof budgets.maxStackChars === 'number' && record < budgets.maxStackChars) {
      throw documentError(
        configPath,
        `${budgetsField}.maxRecordBytes is smaller than ${budgetsField}.maxStackChars`,
        `maxRecordBytes >= maxStackChars (${String(budgets.maxStackChars)})`,
        `${budgetsField}.maxRecordBytes: ${String(record)}`,
        `raise ${budgetsField}.maxRecordBytes or lower ${budgetsField}.maxStackChars`,
      )
    }
  }
}

/**
 * Validate the in-process alert interval.
 *
 * A zero or negative interval used to be clamped to one second in the
 * composition root, which hid a bad deployment policy behind a busy timer.
 * Invalid values are refused with a named field instead.
 */
function validateObservabilityAlerts(value: unknown, configPath: string): void {
  if (!isRecord(value) || value.alerts === undefined) return
  const root = 'deploymentConfig.observability.alerts'
  const alerts = requireMapping(value.alerts, configPath, root)
  if (alerts.intervalSec === undefined) return
  const candidate = alerts.intervalSec
  if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 1) {
    throw documentError(
      configPath,
      `${root}.intervalSec must be a positive integer`,
      'a positive integer number of seconds',
      renderValue(candidate),
      `set ${root}.intervalSec to at least 1, or remove it for the 60-second default`,
    )
  }
}

/** Validate the managed `deploymentConfig` section. */
function validateDeploymentConfig(value: unknown, configPath: string): void {
  const section = requireMapping(value, configPath, 'deploymentConfig')
  for (const key of Object.keys(section)) {
    if (DEPLOYMENT_KEYS.has(key)) continue
    const replacement = FLAT_KEY_REPLACEMENTS[key]
    if (BOOTSTRAP_KEYS.has(key) || replacement !== undefined) {
      throw documentError(
        configPath,
        `"${key}" does not belong under deploymentConfig`,
        replacement ?? `bootstrap.${key}`,
        `deploymentConfig.${key}`,
        `move the setting to ${replacement ?? `bootstrap.${key}`}`,
      )
    }
    throw documentError(
      configPath,
      `unknown key "deploymentConfig.${key}"`,
      [...DEPLOYMENT_KEYS].join(', '),
      `deploymentConfig.${key}`,
      'remove the unknown key',
    )
  }
  if (section.pricing !== undefined) validatePricingConfig(section.pricing, configPath)
  if (section.logging !== undefined) validateLoggingConfig(section.logging, configPath)
  if (section.observability !== undefined) validateObservabilityAlerts(section.observability, configPath)
  if (section.policy !== undefined) validatePolicyConfig(section.policy, configPath)
  if (isRecord(section.audit) && section.audit.checkpoint !== undefined) {
    throw documentError(
      configPath,
      'audit.checkpoint moved out of the deployment config',
      'deploymentConfig.auditCheckpoint',
      'deploymentConfig.audit.checkpoint',
      'move checkpoint policy to deploymentConfig.auditCheckpoint and its trust root to bootstrap.trustRoots.audit',
    )
  }
  if (section.auditCheckpoint !== undefined) {
    const checkpoint = requireMapping(section.auditCheckpoint, configPath, 'deploymentConfig.auditCheckpoint')
    for (const key of ['ledgerId', 'signingKey', 'kid', 'verifyKeys', 'trustRef', 'unsigned', 'anchors', 'witness']) {
      if (checkpoint[key] !== undefined) {
        throw documentError(
          configPath,
          `deploymentConfig.auditCheckpoint.${key} is node-local, not deployment policy`,
          'bootstrap.trustRoots.audit',
          `deploymentConfig.auditCheckpoint.${key}`,
          'keep ledgerId, the signing key, the kid and the verify keys under bootstrap.trustRoots.audit',
        )
      }
    }
  }
}

/**
 * Validate the `deploymentConfig.policy` block.
 *
 * The signed bundle's `accessPolicy` section is the only policy source, so the
 * block keeps `mode` and refuses the retired local/remote channels with the
 * replacement the rest of the schema names.
 */
function validatePolicyConfig(value: unknown, configPath: string): void {
  const policy = requireMapping(value, configPath, 'deploymentConfig.policy')
  for (const key of ['remote', 'bundle', 'signerSecret', 'signerSecretEnv']) {
    if (policy[key] !== undefined) removedKey(configPath, `policy.${key}`)
  }
  for (const key of Object.keys(policy)) {
    if (key === 'mode') continue
    throw documentError(
      configPath,
      `unknown key "deploymentConfig.policy.${key}"`,
      'mode',
      `deploymentConfig.policy.${key}`,
      'remove the unknown key; the signed gateway config bundle carries the policy',
    )
  }
  if (policy.mode !== undefined && policy.mode !== 'enforce' && policy.mode !== 'off') {
    throw documentError(
      configPath,
      'deploymentConfig.policy.mode must be "enforce" or "off"',
      '"enforce" or "off"',
      String(policy.mode),
      'set policy.mode to "off" to run unpoliced deliberately, or remove it',
    )
  }
}

/** Validate one compiled-section descriptor. */
function validateSection(
  value: unknown,
  configPath: string,
  field: string,
  allowed: readonly string[],
): Record<string, unknown> {
  const section = requireMapping(value, configPath, field)
  for (const key of Object.keys(section)) {
    if (!allowed.includes(key)) {
      throw documentError(
        configPath,
        `unknown key "${field}.${key}"`,
        allowed.join(', '),
        `${field}.${key}`,
        `remove the unknown key, or move it to ${field === 'budget' ? 'bootstrap' : 'deploymentConfig'}`,
      )
    }
  }
  return section
}

/**
 * Validate a parsed file against the strict six-key schema.
 *
 * Unknown keys, a flat key from the old document, a removed HMAC/registry
 * field, a missing `bootstrap.instanceId`, a missing verification pin and a
 * `gatewayBundle` that tries to carry its own pin are all startup failures with
 * a named diagnostic and a migration hint.
 * @param document - the parsed YAML mapping.
 * @param configPath - the file path, for diagnostics.
 * @throws {StartupError} on any schema violation.
 */
export function validateGatewayConfigDocument(
  document: unknown,
  configPath = DEFAULT_CONFIG_PATH,
): asserts document is GatewayConfigDocument {
  if (!isRecord(document)) {
    throw documentError(
      configPath,
      'the deployment config must be a mapping',
      'a six-key YAML mapping',
      renderValue(document),
      'write bootstrap, deploymentConfig, accessPolicy, budget, modelRegistry and priceCatalog',
    )
  }
  if (document.models !== undefined) throw modelsMoved(configPath)
  for (const key of Object.keys(document)) {
    if ((CONFIG_DOCUMENT_KEYS as readonly string[]).includes(key)) continue
    const replacement = FLAT_KEY_REPLACEMENTS[key]
    if (replacement !== undefined) {
      throw documentError(
        configPath,
        `"${key}" is not a top-level key in the six-key schema`,
        replacement,
        key,
        `move ${key} to ${replacement}`,
      )
    }
    throw documentError(
      configPath,
      `unknown top-level key "${key}"`,
      CONFIG_DOCUMENT_KEYS.join(', '),
      key,
      'move the setting under one of the six sections',
    )
  }
  if (document.bootstrap === undefined) {
    throw documentError(
      configPath,
      'bootstrap is required',
      'a bootstrap section with a non-empty instanceId',
      'no bootstrap section',
      'add bootstrap.instanceId, the listener and dataDir',
    )
  }
  validateBootstrap(document.bootstrap, configPath)
  if (document.deploymentConfig === undefined) {
    throw documentError(
      configPath,
      'deploymentConfig is required',
      'a deploymentConfig section',
      'no deploymentConfig section',
      'add deploymentConfig (managed policy, audit, console and pricing)',
    )
  }
  validateDeploymentConfig(document.deploymentConfig, configPath)
  if (document.accessPolicy !== undefined) {
    const policy = validateSection(document.accessPolicy, configPath, 'accessPolicy', ['authority', 'org'])
    if (policy.org !== undefined) requireString(policy.org, configPath, 'accessPolicy.org')
  }
  if (document.budget !== undefined) {
    const budget = validateSection(document.budget, configPath, 'budget', [
      'authority', 'seed', 'enabled', 'source', 'database', 'url', 'token', 'tokenEnv', 'maxOutputTokens',
      // The retired keys stay in the allow-list so the refusal names the
      // removal and its replacement instead of "unknown key".
      'signerSecret', 'signerSecretEnv', 'orgs',
    ])
    if (budget.signerSecret !== undefined) removedKey(configPath, 'budget.signerSecret')
    if (budget.signerSecretEnv !== undefined) removedKey(configPath, 'budget.signerSecretEnv')
    if (budget.orgs !== undefined) removedKey(configPath, 'budget.orgs')
  }
  if (document.modelRegistry !== undefined) {
    validateSection(document.modelRegistry, configPath, 'modelRegistry', ['authority', 'seed'])
  }
  if (document.priceCatalog !== undefined) {
    validateSection(document.priceCatalog, configPath, 'priceCatalog', ['authority'])
  }
}

/**
 * Validate the tokenizer section of a loaded config.
 *
 * An unknown mode, a `provider` block missing its key or model, and malformed
 * provider settings are startup failures naming the field, never a silent
 * fallback to `heuristic`. `mode: provider` with a complete block passes
 * here: the composition root refuses it separately, because no pre-route
 * credential exists yet.
 * @param config - the deployment configuration.
 * @param configPath - the config path, for diagnostics.
 * @throws {StartupError} when the section is present but unusable.
 */
export function validateTokenizerConfig(config: CliConfig, configPath = DEFAULT_CONFIG_PATH): void {
  const section = config.tokenizer
  if (section === undefined) return
  /** Throw one structured config error naming the offending field. */
  const invalid = (cause: string, field: string, value: unknown, expected: string, next: string): never => {
    throw new StartupError({
      stage: 'config',
      cause,
      path: configPath,
      expected,
      received: `${field}: ${renderValue(value)}`,
      resolvedConfig: configPath,
      next,
    })
  }

  if (typeof section !== 'object' || section === null || Array.isArray(section)) {
    invalid('tokenizer must be a mapping', 'tokenizer', section, '{ mode, local, provider }',
      'set tokenizer, or remove it to use the heuristic default')
  }
  const mode = section.mode
  if (mode !== undefined
    && (typeof mode !== 'string' || !(TOKENIZER_MODES as readonly unknown[]).includes(mode))) {
    invalid(`the tokenizer mode "${String(mode)}" is not one this build supports`,
      'tokenizer.mode', mode, TOKENIZER_MODES.join(', '),
      'set tokenizer.mode to heuristic, local, or provider, or remove it for heuristic')
  }
  const local = section.local
  if (local !== undefined) {
    if (typeof local !== 'object' || local === null || Array.isArray(local)) {
      invalid('tokenizer.local must be a mapping', 'tokenizer.local', local, '{ encoding }',
        'set tokenizer.local, or remove it for the o200k_base default')
    }
    const encoding = local.encoding
    if (encoding !== undefined
      && (typeof encoding !== 'string' || !(TOKENIZER_ENCODINGS as readonly unknown[]).includes(encoding))) {
      invalid(`the tokenizer encoding "${String(encoding)}" is not one this build supports`,
        'tokenizer.local.encoding', encoding, TOKENIZER_ENCODINGS.join(', '),
        'set tokenizer.local.encoding to o200k_base or cl100k_base, or remove it for o200k_base')
    }
  }
  const provider = section.provider
  if (provider !== undefined) {
    if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) {
      invalid('tokenizer.provider must be a mapping', 'tokenizer.provider', provider,
        '{ baseUrl, apiKeyEnv, model, timeoutMs }',
        'set tokenizer.provider, or remove the section')
    }
    for (const field of ['baseUrl', 'apiKeyEnv', 'model'] as const) {
      const value = provider[field]
      if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
        invalid(`tokenizer.provider.${field} must be a non-empty string`,
          `tokenizer.provider.${field}`, value, 'a non-empty string',
          `set tokenizer.provider.${field}, or remove it`)
      }
    }
    const timeoutMs = provider.timeoutMs
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      invalid('tokenizer.provider.timeoutMs must be a positive integer',
        'tokenizer.provider.timeoutMs', timeoutMs, 'a positive integer (milliseconds)',
        'set tokenizer.provider.timeoutMs, or remove it for 2000')
    }
  }
  if (mode === 'provider') {
    for (const field of ['apiKeyEnv', 'model'] as const) {
      if (provider?.[field] === undefined) {
        invalid(`tokenizer.mode is "provider" but tokenizer.provider.${field} is missing`,
          `tokenizer.provider.${field}`, 'missing',
          'tokenizer.provider.apiKeyEnv and tokenizer.provider.model when mode is "provider"',
          `set tokenizer.provider.${field}, or change tokenizer.mode`)
      }
    }
  }
}

/**
 * Validate the cache section of a loaded config.
 *
 * The deployment DTO's field set is the core policy type's, so this one
 * validator covers every declared field: the closed enums, the booleans and
 * the non-negative integers. A bad value is a startup failure naming the
 * field, never a quiet fallback to a default. The enums are the core
 * package's shared constants, so each grammar has one declaration.
 * @param config - the deployment configuration.
 * @param configPath - the config path, for diagnostics.
 * @throws {StartupError} when a declared cache value is unusable.
 */
export function validateCacheConfig(config: CliConfig, configPath = DEFAULT_CONFIG_PATH): void {
  const cache = config.cache
  if (cache === undefined) return
  const invalid = (cause: string, field: string, value: unknown, expected: string, next: string): never => {
    throw new StartupError({
      stage: 'config',
      cause,
      path: configPath,
      expected,
      received: `${field}: ${renderValue(value)}`,
      resolvedConfig: configPath,
      next,
    })
  }
  const bool = (field: string, value: unknown): void => {
    if (value !== undefined && typeof value !== 'boolean') {
      invalid(`${field} must be a boolean`, field, value, 'a boolean', `set ${field}, or remove it for the default`)
    }
  }
  const integer = (field: string, value: unknown, min: number): void => {
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < min)) {
      invalid(`${field} must be an integer >= ${min}`, field, value, `an integer >= ${min}`,
        `set ${field}, or remove it for the default`)
    }
  }
  const oneOf = (field: string, value: unknown, values: readonly string[], next: string): void => {
    if (value !== undefined && (typeof value !== 'string' || !values.includes(value))) {
      invalid(`${field} is not one this build supports`, field, value, values.join(', '), next)
    }
  }
  const mapping = (field: string, value: unknown): void => {
    if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      invalid(`${field} must be a mapping`, field, value, '{ ... }', `set ${field}, or remove the section`)
    }
  }

  bool('cache.exposePlanHeader', cache.exposePlanHeader)
  mapping('cache.l0', cache.l0)
  const l0 = cache.l0 ?? {}
  bool('cache.l0.enabled', l0.enabled)
  oneOf('cache.l0.style', l0.style, CACHE_STYLE_VALUES, 'set cache.l0.style to anthropic, openai or none')
  integer('cache.l0.minPrefixTokens', l0.minPrefixTokens, 0)
  integer('cache.l0.increment', l0.increment, 1)
  integer('cache.l0.maxBreakpoints', l0.maxBreakpoints, 0)
  oneOf('cache.l0.ttl', l0.ttl, CACHE_TTL_VALUES, 'set cache.l0.ttl to 5m or 1h')
  oneOf('cache.l0.openAiMode', l0.openAiMode, OPEN_AI_MODE_VALUES, 'set cache.l0.openAiMode to implicit or explicit')
  const ttl = l0.openAiTtl
  if (ttl !== undefined && (typeof ttl !== 'string' || !(OPEN_AI_TTL_VALUES as readonly unknown[]).includes(ttl))) {
    throw new StartupError({
      stage: 'config',
      cause: `the OpenAI cache TTL "${String(ttl)}" is not one this build supports`,
      path: configPath,
      expected: OPEN_AI_TTL_VALUES.join(', '),
      received: `cache.l0.openAiTtl: ${renderValue(ttl)}`,
      resolvedConfig: configPath,
      next: `set cache.l0.openAiTtl to ${OPEN_AI_TTL_VALUES.join(' or ')}, or remove it for 30m`,
    })
  }
  bool('cache.l0.supportsOptions', l0.supportsOptions)

  mapping('cache.l1', cache.l1)
  const l1 = cache.l1 ?? {}
  bool('cache.l1.enabled', l1.enabled)
  integer('cache.l1.ttlSeconds', l1.ttlSeconds, 1)
  integer('cache.l1.maxEntries', l1.maxEntries, 1)
  integer('cache.l1.maxEntryBytes', l1.maxEntryBytes, 1)
  oneOf('cache.l1.store', l1.store, L1_STORE_VALUES, 'set cache.l1.store to memory or redis')
  integer('cache.l1.keySaltVersion', l1.keySaltVersion, 0)
  bool('cache.l1.streaming', l1.streaming)
}

/**
 * `deployEnv` is a closed enum and fails startup when misspelled: an
 * unknown environment must never silently behave like `prod` or `dev`.
 */
export function validateDeployEnv(config: CliConfig, configPath = DEFAULT_CONFIG_PATH): void {
  const env = config.deployEnv
  if (env === undefined) return
  if (typeof env === 'string' && (DEPLOY_ENVS as readonly unknown[]).includes(env)) return
  throw new StartupError({
    stage: 'config',
    cause: `the deployment environment "${String(env)}" is not one this build supports`,
    path: configPath,
    expected: DEPLOY_ENVS.join(', '),
    received: `deployEnv: ${renderValue(env)}`,
    resolvedConfig: configPath,
    next: 'set deployEnv to dev, test or prod, or remove it for the prod default',
  })
}

/**
 * Load the configuration file.
 *
 * With no path, the working directory's `config/gateway.config.yaml` answers,
 * and the packaged configuration answers when the working directory has none
 * — see {@link resolveDefaultConfigPath}. A named path is read exactly as
 * named: a missing named file is still a missing file, never a silent
 * fallback.
 * @param path - the path; defaults to the working directory's, then the
 *   packaged, configuration.
 * @returns the loaded config and its source.
 * @throws {StartupError} when the path or the file is JSON, when the document
 *   does not parse, or when it still declares `models[]`.
 */
export function loadConfig(path?: string): LoadedConfig {
  const resolved = path === undefined ? resolveDefaultConfigPath() : resolve(path)
  if (/\.json$/i.test(resolved)) throw jsonRetired(resolved, 'a .json path')
  if (!existsSync(resolved)) {
    const document = defaultConfigDocument()
    const config = defaultConfig()
    return { config, path: resolved, found: false, sources: keySourcesOf(document, {}) }
  }
  const text = readFileSync(resolved, 'utf8')
  if (isJsonDocument(text)) throw jsonRetired(resolved, 'a JSON document')
  let parsed: unknown
  try {
    parsed = loadYaml(text, resolved)
  } catch (error) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.config.invalidYaml'),
      path: resolved,
      expected: t('cli.config.expectedMapping'),
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: resolved,
      next: `aifudogs config check --config ${resolved}`,
    })
  }
  // An empty file is an empty deployment: the defaults fill it.
  if (parsed === undefined || parsed === null) {
    const document = defaultConfigDocument()
    const config = defaultConfig()
    return { config, path: resolved, found: true, sources: keySourcesOf(document, {}) }
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.config.notMapping'),
      path: resolved,
      expected: t('cli.config.expectedMapping'),
      received: Array.isArray(parsed) ? t('cli.config.receivedArray') : typeof parsed,
      resolvedConfig: resolved,
      next: `aifudogs config check --config ${resolved}`,
    })
  }
  const explicit = parsed as Record<string, unknown>
  // The file schema is strict: unknown keys, flat managed keys and removed
  // signing fields are startup errors, not silently ignored settings.
  validateGatewayConfigDocument(explicit, resolved)
  const document = mergeDocument(explicit)
  const merged = flattenedConfig(document)
  // A default must not override an explicit intent: a custom dataDir owns its
  // ledger path.
  const explicitBootstrap = isRecord(explicit.bootstrap) ? explicit.bootstrap : {}
  if (explicitBootstrap.dataDir !== undefined && explicitBootstrap.ledger === undefined) {
    delete (merged as Record<string, unknown>).ledger
  }
  // A bad tokenizer mode is a startup failure, never a quiet fallback to the
  // heuristic counter.
  validateTokenizerConfig(merged, resolved)
  validateCacheConfig(merged, resolved)
  validateDeployEnv(merged, resolved)
  const sources: Record<string, ConfigKeySource> = { ...keySourcesOf(document, explicit) }
  // The effective cap is injected when the section is present, so inheritance
  // from a declared `gatewayBundle` ancestor would lie about its provenance.
  const explicitBundle = isRecord(explicit.bootstrap) ? explicit.bootstrap.gatewayBundle : undefined
  sources['bootstrap.gatewayBundle.keepVersions'] = isRecord(explicitBundle)
    && explicitBundle.keepVersions !== undefined ? 'file' : 'default'
  if (merged.ledger === undefined) delete sources['bootstrap.ledger']
  return { config: merged, path: resolved, found: true, sources }
}

/** Merge the built-in document with the explicit one, one section at a time. */
function mergeDocument(explicit: GatewayConfigDocument): GatewayConfigDocument {
  const defaults = defaultConfigDocument()
  return {
    bootstrap: { ...defaults.bootstrap, ...explicit.bootstrap },
    deploymentConfig: { ...defaults.deploymentConfig, ...explicit.deploymentConfig },
    accessPolicy: { ...defaults.accessPolicy, ...explicit.accessPolicy },
    budget: { ...defaults.budget, ...explicit.budget },
    modelRegistry: { ...defaults.modelRegistry, ...explicit.modelRegistry },
    priceCatalog: { ...defaults.priceCatalog, ...explicit.priceCatalog },
  }
}

/**
 * Render a configuration as YAML (D70).
 *
 * The human path of `config dump`. `--json` remains the machine-readable
 * contract, so this never replaces it.
 * @param config - the configuration, already redacted.
 * @returns the YAML document.
 */
export function dumpConfigYaml(config: CliConfig): string {
  // The file is offline, so it can only name its own seed — never a console
  // override, which lives in the control store. Say so explicitly
  // instead of letting the operator assume the file is the effective rate.
  const pricing = config.pricing
  const source = pricing?.exchange === undefined ? 'none' : 'file'
  const base = pricing?.baseCurrency ?? 'USD'
  const currency = pricing?.currency ?? base
  const rate = pricing?.exchange?.[currency]
  const rateText = rate === undefined ? '' : `; ${rate} ${currency} per ${base}`
  const asOf = pricing?.asOf === undefined ? '' : `; as of ${pricing.asOf}`
  const header = `# pricing rate source: ${source}${rateText}${asOf} (a console override wins at runtime)\n`
  return `${header}${dump(documentOfConfig(config), { noRefs: true, lineWidth: 120 })}`
}

/** Whether a listen host is a loopback address. */
export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost'
}

/**
 * The data plane's own endpoint, resolved from the deployment config.
 *
 * `serve` binds `host ?? 127.0.0.1` and `port ?? DEFAULT_PORT`; the probes must
 * ask the same listener. A wildcard bind is not a dialable address, so it is
 * probed on the loopback the gateway listens on — the rewrite `audit status`
 * has always applied.
 * @param config - the deployment config.
 * @returns the host, port and URL the running data plane answers on.
 */
export function dataPlaneConnectionOf(config: CliConfig): { readonly host: string; readonly port: number; readonly url: string } {
  const host = (config.host ?? '127.0.0.1').replace(/^(?:0\.0\.0\.0|::)$/, '127.0.0.1')
  const port = config.port ?? DEFAULT_PORT
  return { host, port, url: `http://${host}:${port}` }
}

/**
 * `deployEnv: dev` auto-signs config on restart and generates a signing key,
 * so it is only legal on a loopback listener (the same guard as `apiKeys`).
 */
export function validateDeployEnvListener(
  config: CliConfig,
  host: string,
  configPath = DEFAULT_CONFIG_PATH,
): void {
  if (config.deployEnv !== 'dev' || isLoopbackHost(host)) return
  throw new StartupError({
    stage: 'config',
    cause: 'deployEnv: dev requires a loopback listener',
    path: configPath,
    expected: 'host = 127.0.0.1, ::1, [::1] or localhost',
    received: host,
    resolvedConfig: configPath,
    next: 'bind a loopback host, or set deployEnv to test or prod with real identity',
  })
}

/**
 * Read and validate the audit configuration.
 *
 * A gateway that believes it keeps an audit chain and silently does not is the
 * exact failure the rule forbids, so an unknown mode is a startup error rather than
 * a quiet fallback to the default.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @param dataDir - the state directory the default path lives under.
 * @returns the resolved configuration.
 * @throws {StartupError} when the mode is not one of the two the design defines.
 */
export function auditConfig(
  config: CliConfig,
  configPath: string,
  dataDir: string,
): { readonly enabled: boolean; readonly mode: 'metadata_only' | 'full_payload'; readonly path: string } {
  const section = config.audit ?? {}
  const mode = section.mode ?? 'metadata_only'
  if (mode !== 'metadata_only' && mode !== 'full_payload') {
    throw new StartupError({
      stage: 'audit',
      cause: t('cli.audit.mode'),
      path: configPath,
      expected: 'metadata_only or full_payload',
      received: String(mode),
      resolvedConfig: configPath,
      next: 'set audit.mode, or remove it for the default',
    })
  }
  return {
    enabled: section.enabled !== false,
    mode,
    path: section.path ?? join(dataDir, 'audit.jsonl'),
  }
}

/** The resolved closing-path profile for the audit ledger. */
export interface ResolvedAuditDurabilityConfig {
  readonly durability: 'async' | 'sync'
  readonly backpressure: 'drop-tail' | 'block'
  readonly batchSize: number
  readonly flushMs: number
  readonly maxBufferedBytes: number
  readonly maxBufferedRecords: number
}

/**
 * Resolve and validate the audit durability profile.
 *
 * Kept separate from {@link auditConfig} so callers that only need the chain's
 * identity keep their contract. Two combinations are refused loudly: async +
 * `full_payload` (D9 — `AuditChain.entries` is unbounded, so ~2 MiB records
 * would grow RSS until OOM) and async + an export without a timer (D10, in
 * {@link auditExportConfig}). A bad bound is a `StartupError`, never a clamp.
 * @param config - the deployment config.
 * @param configPath - the resolved config path, for diagnostics.
 * @param mode - the already-resolved chain mode, for the D9 gate.
 * @returns the profile the composition root wires.
 */
export function auditDurabilityConfig(
  config: CliConfig,
  configPath: string,
  mode: 'metadata_only' | 'full_payload',
): ResolvedAuditDurabilityConfig {
  const section = config.audit ?? {}
  const durability = section.durability ?? 'async'
  if (durability !== 'async' && durability !== 'sync') {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.durability must be async or sync',
      path: configPath,
      expected: 'async or sync',
      received: String(durability),
      resolvedConfig: configPath,
      next: 'set audit.durability, or remove it for the default (async)',
    })
  }
  const backpressure = section.backpressure ?? 'drop-tail'
  if (backpressure !== 'drop-tail' && backpressure !== 'block') {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.backpressure must be drop-tail or block',
      path: configPath,
      expected: 'drop-tail or block',
      received: String(backpressure),
      resolvedConfig: configPath,
      next: 'set audit.backpressure, or remove it for the default (drop-tail)',
    })
  }
  /** A whole, positive bound or interval; a bad value is never silently clamped. */
  const positive = (value: number | undefined, key: string, fallback: number, next: string): number => {
    const resolved = value ?? fallback
    if (!Number.isSafeInteger(resolved) || resolved < 1) {
      throw new StartupError({
        stage: 'audit',
        cause: `audit.${key} must be a positive integer`,
        path: configPath,
        expected: 'a positive integer',
        received: String(resolved),
        resolvedConfig: configPath,
        next,
      })
    }
    return resolved
  }
  const batchSize = positive(section.batchSize, 'batchSize', 256, 'set audit.batchSize to a positive integer, or omit it for 256')
  const flushMs = positive(section.flushMs, 'flushMs', 5, 'set audit.flushMs to a positive integer, or omit it for 5')
  const maxBufferedBytes = positive(
    section.maxBufferedBytes, 'maxBufferedBytes', 64 * 1024 * 1024,
    'set audit.maxBufferedBytes to a positive integer, or omit it for 64 MiB',
  )
  const maxBufferedRecords = positive(
    section.maxBufferedRecords, 'maxBufferedRecords', 10_000,
    'set audit.maxBufferedRecords to a positive integer, or omit it for 10000',
  )
  if (durability === 'async' && mode === 'full_payload') {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.durability async cannot be combined with audit.mode full_payload',
      path: configPath,
      expected: 'durability: sync with full_payload, or mode: metadata_only with async',
      received: `durability ${durability}, mode ${mode}`,
      resolvedConfig: configPath,
      next: 'set audit.mode to metadata_only, or set audit.durability to sync',
    })
  }
  return { durability, backpressure, batchSize, flushMs, maxBufferedBytes, maxBufferedRecords }
}

/** The resolved scaling settings for the audit ledger. */
export interface ResolvedAuditScalingConfig {
  readonly rotationDays: number
  readonly rotationMaxBytes: number
  readonly retentionDays: number
  readonly queryWindowDays: number
  readonly exportCursor: string
}

/**
 * Read and validate the audit scaling section.
 *
 * Kept separate from {@link auditConfig} so a caller that only needs the chain
 * mode and path keeps its existing contract; the composition root resolves both.
 * A bad value is a loud `StartupError`, never a silent clamp.
 */
export function auditScalingConfig(config: CliConfig, configPath: string, dataDir: string): ResolvedAuditScalingConfig {
  const section = config.audit ?? {}
  /** A whole, non-negative audit horizon; a bad value is never silently clamped. */
  const days = (value: number | undefined, key: string, fallback: number, next: string): number => {
    const resolved = value ?? fallback
    if (!Number.isSafeInteger(resolved) || resolved < 0) {
      throw new StartupError({
        stage: 'audit',
        cause: `audit.${key} must be a non-negative integer (0 means unbounded where applicable)`,
        path: configPath,
        expected: 'a non-negative integer',
        received: String(resolved),
        resolvedConfig: configPath,
        next,
      })
    }
    return resolved
  }
  const retentionDays = days(section.retentionDays, 'retentionDays', 0, 'set audit.retentionDays to a non-negative integer, or omit it for unbounded')
  const queryWindowDays = days(section.queryWindowDays, 'queryWindowDays', 7, 'set audit.queryWindowDays to a non-negative integer, or omit it for 7')
  // The online window can never outlive the durable records it queries.
  // `0` means unbounded and outlives every finite horizon.
  if ((queryWindowDays > retentionDays && retentionDays !== 0) || (queryWindowDays === 0 && retentionDays > 0)) {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.queryWindowDays must be <= audit.retentionDays (0 means unbounded)',
      path: configPath,
      expected: `queryWindowDays <= ${String(retentionDays)}`,
      received: `queryWindowDays ${String(queryWindowDays)}, retentionDays ${String(retentionDays)}`,
      resolvedConfig: configPath,
      next: 'shorten audit.queryWindowDays or lengthen audit.retentionDays',
    })
  }
  return {
    // The single-file layout is the default for a hand-written config; the
    // committed YAML opts into 7-day / 256 MiB rotation explicitly.
    rotationDays: days(section.rotationDays, 'rotationDays', 0, 'set audit.rotationDays to a non-negative integer, or omit it'),
    rotationMaxBytes: days(
      section.rotationMaxBytes,
      'rotationMaxBytes',
      0,
      'set audit.rotationMaxBytes to a non-negative integer, or omit it',
    ),
    retentionDays,
    queryWindowDays,
    exportCursor: section.exportCursor ?? join(dataDir, 'audit-export-cursor.json'),
  }
}

/** The resolved checkpoint publication settings. */
export interface ResolvedCheckpointConfig {
  /** The chain id the verifier asks for. */
  readonly chainId: string
  /** The producer identity recorded on each anchor. */
  readonly ledgerId: string
  /** The anchor log path. */
  readonly anchors: string
  /** The signer, or `undefined` for an explicitly unsigned chain. */
  readonly signer: Ed25519Signer | undefined
  /** Publish once this many records are unanchored. */
  readonly everyRecords: number
  /** Publish at most this often, in seconds. */
  readonly intervalSec: number
  /** Startup trust root, resolved from `kid` → PEM text for the verifier. */
  readonly verifyKeys: Readonly<Record<string, string>>
  /** The control-plane witness database, when checkpoint fan-out is enabled. */
  readonly witness?: { readonly database: string }
  /** Days of anchors retained; `0` means unbounded (never prune). */
  readonly retentionDays: number
  /** Incident hold; blocks every prune until explicitly removed. */
  readonly hold: boolean
}

/**
 * The record cadence below which checkpoint publication outruns the writer.
 *
 * measured the deferred audit writer at ~2.7k records/s on the reference
 * host: the 1,000-record default dropped nothing, while `everyRecords: 5`
 * lost 59,605 audit records and 20,206 ledger rows in 30 s. One hundred leaves
 * distance from that cliff without rejecting a deliberate low-volume chain.
 */
export const CHECKPOINT_RATE_WARN_RECORDS = 100

/** A publication interval under one second has the same effect. */
export const CHECKPOINT_RATE_WARN_INTERVAL_SEC = 1

/** The measured ceiling every rate warning names. */
export const CHECKPOINT_MEASURED_CEILING =
  'at ~2.7k records/s the deferred audit writer sustained the 1,000-record default with no drops, '
  + 'while a 5-record cadence lost 59,605 audit records and 20,206 ledger rows in 30 s'

/** A checkpoint cadence that cannot keep up with a real request rate. */
export interface CheckpointRateRisk {
  /** A stable code for a machine consumer. */
  readonly code: 'audit-checkpoint-rate'
  /** The resolved record cadence. */
  readonly everyRecords: number
  /** The resolved interval cadence. */
  readonly intervalSec: number
  /** What was measured, so the warning is evidence and not taste. */
  readonly measured: string
  /** What is at risk and what to change. */
  readonly message: string
}

/**
 * Judge a *resolved* checkpoint cadence.
 *
 * This never rejects the config: a low cadence is valid, it is simply unsafe
 * above the writer's measured ceiling. The caller warns and starts.
 * @param policy - the resolved `everyRecords` and `intervalSec`.
 * @returns the risk, or `undefined` when the cadence is safe.
 */
export function checkpointRateRisk(policy: {
  readonly everyRecords: number
  readonly intervalSec: number
}): CheckpointRateRisk | undefined {
  const countRisk = policy.everyRecords > 0 && policy.everyRecords < CHECKPOINT_RATE_WARN_RECORDS
  const intervalRisk = policy.intervalSec > 0 && policy.intervalSec < CHECKPOINT_RATE_WARN_INTERVAL_SEC
  if (!countRisk && !intervalRisk) return undefined
  return {
    code: 'audit-checkpoint-rate',
    everyRecords: policy.everyRecords,
    intervalSec: policy.intervalSec,
    measured: CHECKPOINT_MEASURED_CEILING,
    message:
      `checkpoint publication every ${String(policy.everyRecords)} record(s)`
      + ` and/or every ${String(policy.intervalSec)}s can outrun the audit writer: ${CHECKPOINT_MEASURED_CEILING}.`
      + ' A full write buffer tail-drops audit records (counted by gateway_audit_dropped_records_total),'
      + ` so the chain stops at a gap. Raise audit.checkpoint.everyRecords to >= ${String(CHECKPOINT_RATE_WARN_RECORDS)}`
      + ' or set intervalSec >= 1, or run the sync durability profile.',
  }
}

/**
 * The config-check view of the same judgement, without resolving the trust root.
 * @param config - the deployment config.
 * @returns the risk, or `undefined` when checkpoints are off or safe.
 */
export function configuredCheckpointRateRisk(config: CliConfig): CheckpointRateRisk | undefined {
  const section = config.auditCheckpoint ?? config.audit?.checkpoint
  if (section === undefined || section.enabled === false) return undefined
  return checkpointRateRisk({
    everyRecords: section.everyRecords ?? 1000,
    intervalSec: section.intervalSec ?? 0,
  })
}

/**
 * Read and validate the checkpoint section (D58).
 *
 * Publication is signed by default and unsigned only through an explicit
 * `unsigned: true`: an anchor nobody signed proves the head existed, not who
 * published it. A missing key is a startup failure, never a silent downgrade.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @param dataDir - the state directory the default anchor path lives under.
 * @returns the resolved settings, or `undefined` when publication is off.
 * @throws {StartupError} when the section is enabled but unusable.
 */
export function checkpointConfig(
  config: CliConfig,
  configPath: string,
  dataDir: string,
): ResolvedCheckpointConfig | undefined {
  const policy = config.auditCheckpoint ?? config.audit?.checkpoint
  if (policy === undefined) return undefined
  const trust = config.trustRoots?.audit
  // The deployment section carries only policy (cadence, retention, hold); the
  // node's single audit trust root carries the ledger identity, key path, kid
  // and verification pins. `trust` wins when both name the same field.
  const section: AuditCheckpointConfig = {
    ...policy,
    ...(trust?.ledgerId !== undefined ? { ledgerId: trust.ledgerId } : {}),
    ...(trust?.anchors !== undefined ? { anchors: trust.anchors } : {}),
    ...(trust?.signingKey !== undefined ? { signingKey: trust.signingKey } : {}),
    ...(trust?.kid !== undefined ? { kid: trust.kid } : {}),
    ...(trust?.verifyKeys !== undefined ? { verifyKeys: trust.verifyKeys } : {}),
    ...(trust?.unsigned !== undefined ? { unsigned: trust.unsigned } : {}),
    ...(trust?.witness !== undefined ? { witness: trust.witness } : {}),
  }
  if (section.enabled === false) return undefined
  const chainId = section.chainId ?? 'default'
  if (chainId.trim().length === 0) {
    throw new StartupError({
      stage: 'audit',
      cause: t('cli.audit.chainId'),
      path: configPath,
      expected: 'a non-empty audit.checkpoint.chainId',
      resolvedConfig: configPath,
      next: 'name the chain, e.g. "default"',
    })
  }
  const everyRecords = section.everyRecords ?? 1_000
  if (!Number.isSafeInteger(everyRecords) || everyRecords < 0) {
    throw new StartupError({
      stage: 'audit',
      cause: t('cli.audit.everyRecords'),
      path: configPath,
      expected: 'a non-negative integer',
      received: String(everyRecords),
      resolvedConfig: configPath,
      next: 'set audit.checkpoint.everyRecords, or remove it for 1000',
    })
  }
  const intervalSec = section.intervalSec ?? 0
  if (!Number.isFinite(intervalSec) || intervalSec < 0) {
    throw new StartupError({
      stage: 'audit',
      cause: t('cli.audit.intervalSec'),
      path: configPath,
      expected: 'a non-negative number of seconds',
      received: String(intervalSec),
      resolvedConfig: configPath,
      next: 'set audit.checkpoint.intervalSec, or remove it to publish on count only',
    })
  }
  // Anchors must outlive the records they prove. The online-window rule is
  // checked by auditScalingConfig, which runs even when checkpoints are off.
  // `0` is unbounded, so it outlives every finite horizon.
  const auditRetention = config.audit?.retentionDays ?? 0
  const retentionDays = section.retentionDays ?? 0
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 0) {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.checkpoint.retentionDays must be a non-negative integer (0 means unbounded)',
      path: configPath,
      expected: 'a non-negative integer',
      received: String(retentionDays),
      resolvedConfig: configPath,
      next: 'set audit.checkpoint.retentionDays, or omit it to keep anchors forever',
    })
  }
  if (auditRetention > 0 && retentionDays > 0 && retentionDays < auditRetention) {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.checkpoint.retentionDays must be >= audit.retentionDays',
      path: configPath,
      expected: `checkpoint.retentionDays >= ${String(auditRetention)}`,
      received: `checkpoint.retentionDays ${String(retentionDays)} < retentionDays ${String(auditRetention)}`,
      resolvedConfig: configPath,
      next: 'keep anchors at least as long as the records they prove',
    })
  }
  if (auditRetention === 0 && retentionDays > 0) {
    throw new StartupError({
      stage: 'audit',
      cause: 'bounded anchor retention cannot back unbounded record retention',
      path: configPath,
      expected: 'checkpoint.retentionDays 0 when audit.retentionDays is 0',
      received: `checkpoint.retentionDays ${String(retentionDays)} with retentionDays 0`,
      resolvedConfig: configPath,
      next: 'set audit.checkpoint.retentionDays to 0, or make audit.retentionDays finite',
    })
  }
  const hold = section.hold ?? false
  if (typeof hold !== 'boolean') {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.checkpoint.hold must be a boolean',
      path: configPath,
      expected: 'true or false',
      received: String(hold),
      resolvedConfig: configPath,
      next: 'set audit.checkpoint.hold to true or false',
    })
  }
  if (section.unsigned === true && section.signingKey !== undefined) {
    throw new StartupError({
      stage: 'audit',
      cause: t('cli.audit.ambiguousKey'),
      path: configPath,
      expected: 'either audit.checkpoint.signingKey or unsigned: true, not both',
      resolvedConfig: configPath,
      next: 'choose one',
    })
  }
  let signer: Ed25519Signer | undefined
  if (section.unsigned !== true) {
    if (section.signingKey === undefined) {
      throw new StartupError({
        stage: 'audit',
        cause: t('cli.audit.needsSigningKey'),
        path: configPath,
        expected: 'audit.checkpoint.signingKey (an Ed25519 PKCS#8 PEM), or unsigned: true',
        resolvedConfig: configPath,
        next: 'point signingKey at the key, or opt out explicitly with unsigned: true',
      })
    }
    const keyPath = resolve(section.signingKey)
    let pem: string
    try {
      pem = readFileSync(keyPath, 'utf8')
    } catch {
      throw new StartupError({
        stage: 'audit',
        cause: t('cli.audit.signingKeyUnreadable'),
        path: keyPath,
        expected: 'a readable Ed25519 private key',
        resolvedConfig: configPath,
        next: 'fix audit.checkpoint.signingKey',
      })
    }
    try {
      signer = new Ed25519Signer({ privateKey: pem, kid: section.kid ?? 'default' })
    } catch (error) {
      throw new StartupError({
        stage: 'audit',
        cause: t('cli.audit.signingKeyInvalid'),
        path: keyPath,
        expected: 'an Ed25519 private key',
        received: error instanceof Error ? error.message : String(error),
        resolvedConfig: configPath,
        next: 'generate one with `openssl genpkey -algorithm ed25519`',
      })
    }
  }
  // Resolve the startup trust root. config.ts owns path resolution and file
  // reads; the audit package owns PEM parsing and the keyring (so the two trust
  // domains — registry bundles and audit checkpoints — stay explicit).
  const verifyKeys: Record<string, string> = {}
  for (const [kid, pemPath] of Object.entries(section.verifyKeys ?? {})) {
    const resolvedPath = resolve(pemPath)
    let pem: string
    try {
      pem = readFileSync(resolvedPath, 'utf8')
    } catch {
      throw new StartupError({
        stage: 'audit',
        cause: `audit.checkpoint.verifyKeys[${kid}] is not a readable SPKI PEM file`,
        path: resolvedPath,
        expected: 'a readable Ed25519 SPKI PEM public key',
        resolvedConfig: configPath,
        next: `fix audit.checkpoint.verifyKeys[${kid}]`,
      })
    }
    verifyKeys[kid] = pem
  }
  try {
    keyringFromVerifyKeys(verifyKeys)
  } catch (error) {
    throw new StartupError({
      stage: 'audit',
      cause: 'audit.checkpoint.verifyKeys is not a valid keyring',
      path: configPath,
      expected: 'an SPKI PEM public key for every kid',
      received: error instanceof Error ? error.message : String(error),
      resolvedConfig: configPath,
      next: 'generate a key with `openssl pkey -pubout` and check the kid is non-empty',
    })
  }
  return {
    chainId,
    ledgerId: section.ledgerId ?? hostname(),
    anchors: resolve(section.anchors ?? join(dataDir, 'audit.anchors.jsonl')),
    signer,
    everyRecords,
    intervalSec,
    verifyKeys,
    ...(section.witness === undefined
      ? {}
      : { witness: { database: resolve(section.witness.database ?? resolvePaths(config, configPath).controlDb) } }),
    retentionDays,
    hold,
  }
}

/** The resolved SIEM export settings. */
export interface ResolvedExportConfig {
  /** The sink the exporter writes to. */
  readonly sink: AuditSink
  /** Records per request. */
  readonly batchSize: number
  /** How often to flush unattended, in milliseconds. */
  readonly intervalMs: number
  /** The batch signer when `audit.export.signingKey` is configured. */
  readonly signer?: SiemBatchSigner
}

/** The built-in detector names, mirrored from the audit package for config checks. */
const AUDIT_REDACTION_DETECTORS = new Set<RedactionDetector>(['ssn', 'email', 'creditCard', 'apiKey'])

/** A malformed audit.redaction section, as a startup failure. */
function badRedaction(configPath: string, expected: string, received: string, next: string): StartupError {
  return new StartupError({
    stage: 'audit',
    cause: 'audit.redaction is not a usable redaction policy',
    path: configPath,
    expected,
    received,
    resolvedConfig: configPath,
    next,
  })
}

/**
 * Read and validate the optional audit redaction section.
 *
 * Redaction is opt-in: no section means no policy, so an existing chain's bytes
 * do not change. When a section exists, a bad version, rule, regex or detector
 * is a loud startup failure rather than a request-time surprise that would
 * have already hashed the raw text.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the policy, or `undefined` when redaction is not configured.
 * @throws {StartupError} when the section is present but unusable.
 */
export function auditRedactionConfig(config: CliConfig, configPath: string): AuditRedactionPolicy | undefined {
  const section = config.audit?.redaction
  if (section === undefined) return undefined
  if (typeof section.version !== 'string' || section.version.trim().length === 0) {
    throw badRedaction(configPath, 'a non-empty audit.redaction.version', String(section.version), 'set audit.redaction.version')
  }
  if (!Array.isArray(section.rules)) {
    throw badRedaction(configPath, 'an audit.redaction.rules array', String(section.rules), 'set audit.redaction.rules to a list')
  }
  const rules: RedactionRule[] = []
  for (const [index, candidate] of section.rules.entries()) {
    const at = `audit.redaction.rules[${index}]`
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw badRedaction(configPath, `an object at ${at}`, String(candidate), `fix ${at}`)
    }
    const name = candidate.name
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw badRedaction(configPath, `a non-empty ${at}.name`, String(name), `fix ${at}.name`)
    }
    if (candidate.kind === 'regex') {
      if (typeof candidate.pattern !== 'string' || candidate.pattern.length === 0) {
        throw badRedaction(configPath, `a ${at}.pattern`, String(candidate.pattern), `fix ${at}.pattern`)
      }
      if (typeof candidate.replacement !== 'string' || candidate.replacement.length === 0) {
        throw badRedaction(configPath, `a ${at}.replacement`, String(candidate.replacement), `fix ${at}.replacement`)
      }
      rules.push({
        kind: 'regex',
        name,
        pattern: candidate.pattern,
        ...(candidate.flags === undefined ? {} : { flags: candidate.flags }),
        replacement: candidate.replacement,
      })
    } else if (candidate.kind === 'detector') {
      if (typeof candidate.detector !== 'string' || candidate.detector.length === 0) {
        throw badRedaction(configPath, `a ${at}.detector name`, String(candidate.detector), `fix ${at}.detector`)
      }
      rules.push({
        kind: 'detector',
        name,
        detector: candidate.detector as RedactionDetector,
        ...(candidate.replacement === undefined ? {} : { replacement: candidate.replacement }),
      })
    } else {
      throw badRedaction(configPath, `${at}.kind of regex or detector`, String(candidate.kind), `fix ${at}.kind`)
    }
  }
  const policy: AuditRedactionPolicy = { version: section.version, rules }
  // Compile every rule at startup, not on the first request: a bad regex or an
  // unknown detector must fail loudly before any text has been hashed.
  // The audit package remains authoritative at request time; this is only the
  // config-facing projection, so a typo is named with its rule index.
  for (const rule of rules) {
    if (rule.kind === 'regex') {
      try {
        new RegExp(rule.pattern, rule.flags?.includes('g') ? rule.flags : `${rule.flags ?? ''}g`)
      } catch (error) {
        throw badRedaction(configPath, `a valid regex for ${rule.name}`, error instanceof Error ? error.message : String(error), `fix ${rule.name}`)
      }
      if (rule.replacement.includes('$')) {
        throw badRedaction(configPath, `a literal replacement for ${rule.name}`, rule.replacement, `remove the '$' from ${rule.name}.replacement`)
      }
    } else if (!AUDIT_REDACTION_DETECTORS.has(rule.detector)) {
      throw badRedaction(configPath, `a known detector for ${rule.name}`, rule.detector, `use one of ${[...AUDIT_REDACTION_DETECTORS].join(', ')}`)
    }
  }
  return policy
}

/** The resolved, verified control map handed to the audit producer. */
export interface ResolvedControlMapConfig {
  /** The compiled map: version, hash and deterministic rule lookups. */
  readonly map: CompiledControlMap
  /** The artifact path, for diagnostics. */
  readonly path: string
}

/** A startup failure for a control map that cannot be trusted. */
function badControlMap(configPath: string, expected: string, received: string, next: string, cause?: string): StartupError {
  return new StartupError({
    stage: 'audit',
    cause: cause ?? 'audit.controlMap is not a usable signed control map',
    path: configPath,
    expected,
    received,
    resolvedConfig: configPath,
    next,
  })
}

const CONTROL_MAP_FAILURE: Readonly<Record<ControlMapVerifyReason, string>> = {
  'bad-document': 'the control-map document is malformed',
  unsigned: 'the control map is unsigned',
  'unknown-kid': 'the control map names a signing key that is not in audit.controlMap.verifyKeys',
  'bad-signature': 'the control map signature does not verify — the artifact was changed after signing',
  'duplicate-rule': 'the control map has two bindings for the same rule and data class',
  'conflicting-rule': 'the control map has conflicting bindings for the same rule and data class',
}

/**
 * Read, parse and verify the optional clause-level control map.
 *
 * Control is disabled when the section is absent: no field is chained and every
 * existing record stays byte-identical. When it is present, the artifact must
 * be signed by a pinned Ed25519 key and free of duplicate/conflicting rules;
 * each failure is a loud startup error naming the defect, never a deployment
 * that records a verdict from an unverifiable map.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the compiled map, or `undefined` when control is not configured.
 * @throws {StartupError} when the section is present but cannot be trusted.
 */
export function auditControlMapConfig(config: CliConfig, configPath: string): ResolvedControlMapConfig | undefined {
  const section = config.audit?.controlMap
  if (section === undefined) return undefined
  if (typeof section.path !== 'string' || section.path.trim().length === 0) {
    throw badControlMap(configPath, 'a non-empty audit.controlMap.path', String(section.path), 'set audit.controlMap.path')
  }
  const path = resolve(section.path)
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    throw badControlMap(configPath, 'a readable signed control-map JSON file', path, `fix audit.controlMap.path (${path})`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw badControlMap(configPath, 'a JSON control-map artifact', path, 're-sign the artifact as JSON', error instanceof Error ? error.message : String(error))
  }

  const verifyKeys = section.verifyKeys ?? {}
  if (Object.keys(verifyKeys).length === 0) {
    throw badControlMap(
      configPath,
      'at least one audit.controlMap.verifyKeys entry',
      'none',
      'pin the public key that signs the control map; an unsigned map is refused',
      'an unsigned control map is never accepted',
    )
  }
  const keys: Record<string, string> = {}
  for (const [kid, pemPath] of Object.entries(verifyKeys)) {
    const resolvedPath = resolve(pemPath)
    try {
      keys[kid] = readFileSync(resolvedPath, 'utf8')
    } catch {
      throw badControlMap(configPath, `a readable SPKI PEM at audit.controlMap.verifyKeys[${kid}]`, resolvedPath, `fix audit.controlMap.verifyKeys[${kid}]`)
    }
  }
  let keyring
  try {
    keyring = keyringFromVerifyKeys(keys)
  } catch (error) {
    throw badControlMap(configPath, 'an Ed25519 SPKI PEM for every control-map kid', Object.keys(keys).join(', '), 'check the pinned public keys', error instanceof Error ? error.message : String(error))
  }
  if (keyring === undefined) {
    throw badControlMap(configPath, 'at least one pinned control-map verify key', 'none', 'add audit.controlMap.verifyKeys')
  }

  let signed
  try {
    signed = parseSignedControlMap(parsed)
  } catch (error) {
    const reason = error instanceof ControlMapError ? error.code : 'bad-document'
    throw badControlMap(configPath, 'a signed control-map envelope', path, 'sign the document with signControlMap', CONTROL_MAP_FAILURE[reason])
  }
  const result = verifyControlMap(signed, keyring)
  if (!result.valid || result.map === undefined) {
    const reason = result.reason ?? 'bad-document'
    throw badControlMap(configPath, 'a signed, unambiguous control map', path, 're-sign a corrected map and pin its key', CONTROL_MAP_FAILURE[reason])
  }
  return { map: result.map, path }
}

/** Resolve a secret from its inline value or its environment variable. */
function secretOf(inline: string | undefined, envName: string | undefined): string | undefined {
  if (envName !== undefined) {
    const value = process.env[envName]
    if (value !== undefined && value.length > 0) return value
  }
  return inline !== undefined && inline.length > 0 ? inline : undefined
}

/** A missing setting, as a startup failure. */
function missingExport(configPath: string, key: string): StartupError {
  return new StartupError({
    stage: 'audit',
    cause: t('cli.audit.exportMissing', { key }),
    path: configPath,
    expected: `audit.export.${key}`,
    resolvedConfig: configPath,
    next: `set audit.export.${key}, or remove the export section`,
  })
}

/**
 * Read and validate the SIEM export section (D62).
 *
 * One driver per deployment; each driver validates the settings it cannot work
 * without, so a typo is a startup failure rather than an export that silently
 * sends nothing.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the sink and its cadence, or `undefined` when export is off.
 * @throws {StartupError} when the section names an unknown driver or misses a setting.
 */
export function auditExportConfig(config: CliConfig, configPath: string): ResolvedExportConfig | undefined {
  const section = config.audit?.export
  if (section === undefined) return undefined
  const batchSize = section.batchSize ?? 200
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new StartupError({
      stage: 'audit',
      cause: t('cli.audit.exportBatch'),
      path: configPath,
      expected: 'a positive integer',
      received: String(batchSize),
      resolvedConfig: configPath,
      next: 'set audit.export.batchSize, or remove it for 200',
    })
  }
  const intervalMs = section.intervalMs ?? 0
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new StartupError({
      stage: 'audit',
      cause: t('cli.audit.exportInterval'),
      path: configPath,
      expected: 'a non-negative number of milliseconds',
      received: String(intervalMs),
      resolvedConfig: configPath,
      next: 'set audit.export.intervalMs, or remove it to flush on batch size only',
    })
  }
  // D10 is enforced by the composition root, where the timer is armed: a
  // zero interval is a valid resolver result for callers that only need the
  // sink (control exports, signing tools), and a named StartupError for a
  // serving gateway in the async profile.
  // An optional Ed25519 key signs every batch. Absent means unsigned —
  // sinks stay byte-identical to their previous wire form and the startup
  // diagnostic says so. A bad key or a driver with no header seam is a
  // loud StartupError, never a batch that claims integrity it does not have.
  let signer: SiemBatchSigner | undefined
  if (section.signingKey !== undefined) {
    const keyPath = resolve(section.signingKey)
    let pem: string
    try {
      pem = readFileSync(keyPath, 'utf8')
    } catch {
      throw new StartupError({
        stage: 'audit',
        cause: 'audit.export.signingKey is not a readable Ed25519 private key',
        path: keyPath,
        expected: 'a readable Ed25519 PKCS#8 PEM',
        resolvedConfig: configPath,
        next: 'fix audit.export.signingKey, or remove it to export unsigned batches',
      })
    }
    try {
      signer = new Ed25519Signer({ privateKey: pem, kid: section.kid ?? 'default' })
    } catch (error) {
      throw new StartupError({
        stage: 'audit',
        cause: 'audit.export.signingKey is not an Ed25519 private key',
        path: keyPath,
        expected: 'an Ed25519 private key',
        received: error instanceof Error ? error.message : String(error),
        resolvedConfig: configPath,
        next: 'generate one with `openssl genpkey -algorithm ed25519`',
      })
    }
  }
  const signature = signer === undefined ? {} : { signature: { signer } }
  const url = section.url
  let sink: AuditSink
  switch (section.driver) {
    case 'ndjson': {
      if (url === undefined) throw missingExport(configPath, 'url')
      if (signer !== undefined) {
        throw new StartupError({
          stage: 'audit',
          cause: 'the ndjson export driver cannot sign SIEM batches',
          path: configPath,
          expected: 'splunk, elastic, loki, or kafka when audit.export.signingKey is set',
          resolvedConfig: configPath,
          next: 'choose a driver with a header seam, or remove audit.export.signingKey',
        })
      }
      const token = secretOf(section.token, section.tokenEnv)
      sink = new NdjsonHttpSink({
        url,
        ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
      })
      break
    }
    case 'splunk': {
      if (url === undefined) throw missingExport(configPath, 'url')
      const token = secretOf(section.token, section.tokenEnv)
      if (token === undefined) throw missingExport(configPath, 'token')
      sink = new SplunkHecSink({
        url,
        token,
        ...signature,
        ...(section.index === undefined ? {} : { index: section.index }),
        ...(section.source === undefined ? {} : { source: section.source }),
        ...(section.sourcetype === undefined ? {} : { sourcetype: section.sourcetype }),
        ...(section.host === undefined ? {} : { host: section.host }),
      })
      break
    }
    case 'elastic': {
      if (url === undefined) throw missingExport(configPath, 'url')
      if (section.index === undefined) throw missingExport(configPath, 'index')
      const apiKey = secretOf(section.apiKey, section.apiKeyEnv)
      const password = secretOf(section.password, section.passwordEnv)
      sink = new ElasticBulkSink({
        url,
        index: section.index,
        ...signature,
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(apiKey !== undefined || section.username === undefined
          ? {}
          : { username: section.username, ...(password === undefined ? {} : { password }) }),
      })
      break
    }
    case 'loki': {
      if (url === undefined) throw missingExport(configPath, 'url')
      sink = new LokiSink({
        url,
        ...signature,
        ...(section.labels === undefined ? {} : { labels: section.labels }),
        ...(section.tenant === undefined ? {} : { tenant: section.tenant }),
      })
      break
    }
    case 'kafka': {
      if (section.topic === undefined) throw missingExport(configPath, 'topic')
      if (section.brokers === undefined || section.brokers.length === 0) throw missingExport(configPath, 'brokers')
      sink = new KafkaSink({
        topic: section.topic,
        brokers: section.brokers,
        ...signature,
        ...(section.key === undefined ? {} : { key: section.key }),
      })
      break
    }
    default: {
      const driver: never = section.driver
      throw new StartupError({
        stage: 'audit',
        cause: t('cli.audit.exportDriver', { driver: String(driver) }),
        path: configPath,
        expected: 'ndjson, splunk, elastic, loki, or kafka',
        received: String(driver),
        resolvedConfig: configPath,
        next: 'set audit.export.driver',
      })
    }
  }
  return { sink, batchSize, intervalMs, ...(signer === undefined ? {} : { signer }) }
}

/**
 * The resolved budget source, with the fields its transport requires.
 *
 * The union is what lets `serve` build the snapshot reader without re-deriving
 * the defaults: the `control-db` arm has a database, the `http` arm has a URL
 * and token, and neither can be read for the other source.
 */
export type ResolvedBudgetsConfig =
  | {
    readonly source: 'control-db'
    readonly maxOutputTokens: number
    readonly orgs: readonly string[]
    readonly database: string
  }
  | {
    readonly source: 'http'
    readonly maxOutputTokens: number
    readonly orgs: readonly string[]
    readonly url: string
    readonly token: string
  }

/**
 * Read and validate the budget section (D32).
 *
 * There is no "silently unenforced" outcome: if enforcement is enabled, a
 * missing signer secret is a startup failure rather than a gateway that
 * believes it enforces budgets and does not.
 *
 * This is the one resolver for both readers: `budgets show` and the data
 * plane's snapshot source read the same section, so they cannot disagree about
 * the transport, the database default or the organization.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @param dataDir - the state directory the defaults live under.
 * @returns the resolved configuration, or `undefined` when budgets are absent.
 * @throws {StartupError} when the section is enabled but unusable.
 */
export function budgetsConfig(
  config: CliConfig,
  configPath: string,
  dataDir: string,
): ResolvedBudgetsConfig | undefined {
  const section = config.budgets
  if (section === undefined || section.enabled === false) return undefined
  const source = section.source ?? 'control-db'
  if (source !== 'control-db' && source !== 'http') {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.budgets.source'),
      path: configPath,
      expected: 'control-db or http',
      received: String(source),
      resolvedConfig: configPath,
      next: 'set budgets.source, or remove it for the default',
    })
  }
  const base = {
    maxOutputTokens: section.maxOutputTokens ?? 1024,
    orgs: [orgOf(config)],
  }
  if (source === 'control-db') {
    return {
      source,
      ...base,
      database: section.database ?? join(dataDir, CONTROL_DATABASE_FILENAME),
    }
  }
  const token = section.token
    ?? (section.tokenEnv !== undefined ? process.env[section.tokenEnv] : undefined)
  if (section.url === undefined || token === undefined || token.length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.budgets.http'),
      path: configPath,
      expected: 'budgets.url and a token (budgets.token or budgets.tokenEnv)',
      received: 'an incomplete HTTP source',
      resolvedConfig: configPath,
      next: 'set budgets.url and the data-plane token',
    })
  }
  return { source, ...base, url: section.url, token }
}
/**
 * Read and validate the usage-shipping section (D39).
 *
 * Shipping is off when the section is absent. When it is present, a missing
 * URL or token is a startup failure: a gateway that believes it ships usage and
 * does not would make the control plane's close quietly incomplete.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the resolved configuration, or `undefined` when shipping is off.
 * @throws {StartupError} when the section is enabled but unusable.
 */
export function usageShipConfig(
  config: CliConfig,
  configPath: string,
): {
  readonly url: string
  readonly token: string
  readonly batchSize: number
  readonly maxBuffered: number
} | undefined {
  const section = config.usageShip
  if (section === undefined || section.enabled === false) return undefined
  if (typeof section.url !== 'string' || section.url.length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.usageShip.url'),
      path: configPath,
      expected: 'usageShip.url with /admin/api',
      received: 'no URL',
      resolvedConfig: configPath,
      next: 'set usageShip.url to the control plane API',
    })
  }
  const token = section.token
    ?? (section.tokenEnv !== undefined ? process.env[section.tokenEnv] : undefined)
    ?? process.env.AIFUDOGS_CONTROL_ADMIN_KEY
  if (token === undefined || token.length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.usageShip.token'),
      path: configPath,
      expected: 'usageShip.token, usageShip.tokenEnv, or AIFUDOGS_CONTROL_ADMIN_KEY',
      received: 'no token',
      resolvedConfig: configPath,
      next: 'set usageShip.token to the control plane admin token',
    })
  }
  return {
    url: section.url,
    token,
    batchSize: section.batchSize ?? 200,
    maxBuffered: section.maxBuffered ?? 10_000,
  }
}

/**
 * Derive the usage-shipping transport from the control plane this node runs.
 *
 * `usageShip` is split: the managed section carries the switch and the bounds,
 * while `url` and `token` are node-local and never travel in a bundle
 * (`STAGED_STRIPPED_SUBKEYS`). A node that starts the embedded control plane
 * fills both from it (D-C09-1, "derive, or refuse"), so the deployment does not
 * restate them — and `doctor` derives them the same way instead of judging the
 * raw file by `usageShipConfig()`, which a `serve` it accepts would pass.
 *
 * A configured URL that names a *different* control plane is returned as
 * `foreignUrl` rather than overwritten: silently retargeting shipping would
 * leave two truths, and each caller phrases its own refusal (a startup failure
 * in `serve`, a failed check in `doctor`). The catalog — and with it the
 * console's routing, pricing, plugin and telemetry panels — is reported through
 * the same shipping transport.
 * @param config - the deployment config.
 * @param controlBase - the control plane's base URL (`http://host:port`).
 * @param adminToken - the token it accepts, when one is already known.
 * @returns the config with the transport filled in, and any conflicting URL.
 */
export function deriveUsageShip(
  config: CliConfig,
  controlBase: string,
  adminToken: string | undefined,
): { readonly config: CliConfig; readonly foreignUrl?: string } {
  const section = config.usageShip
  if (section?.enabled === false) return { config }
  const url = `${controlBase.replace(/\/+$/, '')}/admin/api`
  if (section?.url !== undefined && section.url !== url) return { config, foreignUrl: section.url }
  const token = section?.token ?? adminToken
  return {
    config: {
      ...config,
      usageShip: {
        ...section,
        url,
        ...(token === undefined ? {} : { token }),
      },
    },
  }
}

/**
 * Read and validate the plaintext development keys (D31).
 *
 * A gateway with no credential family refuses every request, so a deployment
 * either configures a real identity file or this. The two together are a
 * misconfiguration, not a fallback chain: both plugins would try to assign the
 * principal and the second assignment is a loud failure.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @param host - the listen host the key set would be served on.
 * @returns the keys, or `undefined` when none are configured.
 * @throws {StartupError} when the keys are unusable or bound to a public interface.
 */
export function apiKeysConfig(
  config: CliConfig,
  configPath: string,
  host: string,
): readonly ApiKeyConfig[] | undefined {
  const keys = config.apiKeys
  if (keys === undefined || keys.length === 0) return undefined
  if (config.identityFile !== undefined) {
    throw new StartupError({
      stage: 'identity',
      cause: t('cli.identity.bothFamilies'),
      path: configPath,
      expected: 'apiKeys or identityFile, not both',
      received: 'both are configured',
      resolvedConfig: configPath,
      next: 'remove one of them',
    })
  }
  if (!isLoopbackHost(host)) {
    throw new StartupError({
      stage: 'identity',
      cause: t('cli.identity.devKeyNotLoopback'),
      path: configPath,
      expected: 'apiKeys only on 127.0.0.1, ::1, or localhost',
      received: host,
      resolvedConfig: configPath,
      next: 'bind a loopback address, or configure identityFile / federated.oidc',
    })
  }
  const seen = new Set<string>()
  const normalized: ApiKeyConfig[] = []
  for (const [index, entry] of keys.entries()) {
    if (typeof entry.key !== 'string' || entry.key.length === 0) {
      throw new StartupError({
        stage: 'identity',
        cause: t('cli.identity.keyUnusable'),
        path: configPath,
        expected: 'a non-empty key and tenant',
        received: JSON.stringify(entry),
        resolvedConfig: configPath,
        next: 'set both key and tenant',
      })
    }
    if (!entry.key.startsWith('sk-gw-')) {
      // The extractor recognises a virtual key by its prefix; a development
      // key that does not carry it would never authenticate.
      throw new StartupError({
        stage: 'identity',
        cause: t('cli.identity.keyUnusable'),
        path: configPath,
        expected: 'a development key that starts with sk-gw-',
        received: 'a key with another prefix',
        resolvedConfig: configPath,
        next: 'generate the key with aifudogs keys create, or prefix the development key with sk-gw-',
      })
    }
    if (typeof entry.tenant !== 'string' || entry.tenant.length === 0) {
      throw new StartupError({
        stage: 'identity',
        cause: t('cli.identity.keyUnusable'),
        path: configPath,
        expected: 'a non-empty key and tenant',
        received: JSON.stringify(entry),
        resolvedConfig: configPath,
        next: 'set both key and tenant',
      })
    }
    if (seen.has(entry.key)) {
      throw new StartupError({
        stage: 'identity',
        cause: t('cli.identity.duplicateKey'),
        path: configPath,
        expected: 'each key once',
        received: 'a duplicated key',
        resolvedConfig: configPath,
        next: 'remove the duplicate',
      })
    }
    seen.add(entry.key)
    // The entitlement is the data plane's authority, so it is validated here
    // rather than at the first request: an unknown operation or a bare model
    // id would otherwise grant nothing and look like a broken key.
    //
    // An empty list is the 0-N case ("no direct refs", "entitled through a
    // virtual model"), not an error; it is folded to absent so the validator
    // and the stored record agree.
    const present = (list: readonly string[] | undefined): readonly string[] | undefined =>
      list === undefined || list.length === 0 ? undefined : list
    const source = {
      ...(present(entry.models) !== undefined ? { models: entry.models } : {}),
      // `virtualModels` is the field; `groups` is the one-release alias.
      // Both are forwarded so `entitlementListsOf` can refuse a grant that
      // names both spellings instead of silently picking one.
      ...(present(entry.virtualModels) !== undefined ? { virtualModels: entry.virtualModels } : {}),
      ...(present(entry.groups) !== undefined ? { groups: entry.groups } : {}),
      ...(present(entry.operations) !== undefined ? { operations: entry.operations } : {}),
    }
    const entitlement = entitlementListsOf(`apiKeys[${index}]`, source, (expected, received) => {
      throw new StartupError({
        stage: 'identity',
        cause: t('cli.identity.keyEntitlement'),
        path: configPath,
        expected,
        received,
        resolvedConfig: configPath,
        next: 'name "<provider>/<model>" addresses, virtual-model ids (v_chat) and operations from the data-plane vocabulary',
      })
    })
    const budgetTags = entry.budgetTags === undefined || entry.budgetTags.length === 0
      ? undefined
      : stringListOf(`apiKeys[${index}].budgetTags`, entry.budgetTags, (expected, received) => {
        throw new StartupError({
          stage: 'identity',
          cause: t('cli.identity.keyEntitlement'),
          path: configPath,
          expected,
          received,
          resolvedConfig: configPath,
          next: 'name budget tag ids, or remove the list',
        })
      }, 'budget tag ids', raw => raw.trim())
    // `roles` is not a key field any more: a key's authority is its
    // entitlement. A config that still carries it is read and dropped rather
    // than forwarded to the principal.
    const {
      roles: _legacyRoles,
      models: _rawModels,
      virtualModels: _rawVirtualModels,
      groups: _rawGroups,
      operations: _rawOperations,
      budgetTags: _rawBudgetTags,
      ...rest
    } = entry as ApiKeyConfig & { roles?: unknown }
    normalized.push({ ...rest, ...entitlement, ...(budgetTags !== undefined ? { budgetTags } : {}) })
  }
  return normalized
}

/**
 * The fields a federated entitlement rule may carry.
 *
 * Strict on purpose: an unknown key is a typo the operator would otherwise
 * believe, and a rule that silently ignores `group:` (singular) grants nothing
 * while looking correct. The tuple is owned by the identity package beside the
 * rule shape, so the validator and the type cannot drift apart.
 */
const ENTITLEMENT_RULE_FIELDS: ReadonlySet<string> = new Set<string>(FEDERATED_RULE_FIELDS)

/** Render a config value for a diagnostic. */
function renderValue(value: unknown): string {
  if (typeof value === 'string') return `"${value}"`
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Read and validate the model/virtual-model/operation lists one grant names.
 *
 * The three axes share the data plane's grammar — `models` is the
 * `<provider>/<model>` form a direct ref must be, `virtualModels` is one
 * addressable segment (no prefix rule, so `grp_…` ids stay valid), and
 * `operations` is the policy vocabulary's own normaliser — because an
 * entitlement that the listener would reject at request time must be a startup
 * failure instead.
 *
 * `groups` is accepted as the deprecated v3 alias of `virtualModels` for one
 * release. A grant that names both is refused: the two lists would be one
 * authority with two spellings, and silently unioning them hides a half-done
 * rename.
 * @param prefix - the field path, for diagnostics (`…entitlements[0]`).
 * @param source - the object carrying the three optional lists.
 * @param fail - the family's diagnostic raiser.
 * @returns the canonical lists, each absent when the source omits it.
 */
function entitlementListsOf(
  prefix: string,
  source: { readonly models?: unknown; readonly virtualModels?: unknown; readonly groups?: unknown; readonly operations?: unknown },
  fail: (expected: string, received: string) => never,
): Pick<FederatedEntitlementRuleConfig, 'models' | 'virtualModels' | 'operations'> {
  const models: string[] | undefined = source.models === undefined
    ? undefined
    : stringListOf(`${prefix}.models`, source.models, fail, '"<provider>/<model>" addresses', (raw) => {
      // Grammar-only parser: a direct ref is exactly two segments.
      const segments = parseModelAddress(raw)?.segments
      if (segments === undefined || segments.length !== 2) {
        return fail(`${prefix}.models to name "<provider>/<model>" addresses`, `${prefix}.models names ${renderValue(raw)}`)
      }
      return `${segments[0]}/${segments[1]}`
    })
  if (source.virtualModels !== undefined && source.groups !== undefined) {
    return fail(
      `${prefix} to name either "virtualModels" or its deprecated alias "groups", not both`,
      `${prefix} names both`,
    )
  }
  const rawVirtualModels = source.virtualModels ?? source.groups
  const field = source.virtualModels !== undefined ? 'virtualModels' : 'groups'
  const virtualModels: string[] | undefined = rawVirtualModels === undefined
    ? undefined
    : stringListOf(`${prefix}.${field}`, rawVirtualModels, fail, 'virtual-model ids (one lower-case, slash-free segment)', (raw) => {
      const id = raw.trim().toLowerCase()
      if (!isAddressableId(id)) {
        return fail(
          `${prefix}.${field} to name virtual-model ids (one lower-case, slash-free segment, e.g. v_chat)`,
          `${prefix}.${field} names ${renderValue(raw)}`,
        )
      }
      return id
    })
  let operations: readonly string[] | undefined
  if (source.operations !== undefined) {
    const names = stringListOf(`${prefix}.operations`, source.operations, fail, 'operation names, optionally with All', raw => raw)
    try {
      operations = normaliseOperations(names)
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error
      return fail(
        `${prefix}.operations to name the operation vocabulary; All may ride beside an operation it does not imply`,
        `${prefix}.operations: ${error.message}`,
      )
    }
    if (operations.length === 0) {
      return fail(`${prefix}.operations to name at least one operation`, `${prefix}.operations names none`)
    }
  }
  return {
    ...(models !== undefined ? { models } : {}),
    ...(virtualModels !== undefined ? { virtualModels } : {}),
    ...(operations !== undefined ? { operations } : {}),
  }
}

/**
 * Read one list of non-empty strings.
 *
 * An empty list is refused rather than read as "no grant": a key present with
 * nothing in it is an operator error, and treating it as absent would hide it.
 * @param path - the field path, for diagnostics.
 * @param value - the raw value.
 * @param fail - the family's diagnostic raiser.
 * @param expected - what the entries should be, for the diagnostic.
 * @param convert - the per-entry canonicaliser.
 * @returns the canonical, de-duplicated list.
 */
function stringListOf(
  path: string,
  value: unknown,
  fail: (expected: string, received: string) => never,
  expected: string,
  convert: (raw: string) => string,
): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    return fail(`${path} as a non-empty list of ${expected}`, `${path} is not a non-empty list`)
  }
  const seen = new Set<string>()
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      return fail(`${path}[${index}] as ${expected}`, `${path}[${index}] is not a non-empty string`)
    }
    seen.add(convert(entry))
  }
  return [...seen]
}

/**
 * Read and validate one family's entitlement rules.
 *
 * The returned rules are the canonical form the evaluator consumes: claim names
 * and values stay exactly as written (matching is case-sensitive), while the
 * three grant lists are folded by the grammar that governs them.
 * @param family - the config path of the family (`federated.oidc`).
 * @param raw - the section's `entitlements` value.
 * @param configPath - the config path, for diagnostics.
 * @returns the rules, or `undefined` when the family declares none.
 * @throws {StartupError} when a rule is malformed, naming the rule and field.
 */
function federatedEntitlementsOf(
  family: 'federated.oidc' | 'federated.serviceAccount',
  raw: unknown,
  configPath: string,
): readonly FederatedEntitlementRuleConfig[] | undefined {
  if (raw === undefined) return undefined
  const fail = (expected: string, received: string): never => {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.federated.incomplete'),
      path: configPath,
      expected,
      received,
      resolvedConfig: configPath,
      next: 'aifudogs config check',
    })
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail(`${family}.entitlements as a non-empty list of claim rules`, `${family}.entitlements is not a non-empty list`)
  }
  const rules: FederatedEntitlementRuleConfig[] = []
  for (const [index, rule] of raw.entries()) {
    const prefix = `${family}.entitlements[${index}]`
    if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
      return fail(`${prefix} as a claim rule`, `${prefix} is not a mapping`)
    }
    const record = rule as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!ENTITLEMENT_RULE_FIELDS.has(key)) {
        return fail(
          `${prefix} to name only claim, values, models, virtualModels and operations`,
          `${prefix} names the unknown field "${key}"`,
        )
      }
    }
    const claim = record.claim
    if (typeof claim !== 'string' || claim.trim().length === 0) {
      return fail(`${prefix}.claim as a claim name`, `${prefix}.claim is not a non-empty string`)
    }
    const values = record.values
    if (!Array.isArray(values) || values.length === 0) {
      return fail(`${prefix}.values as a non-empty list of claim values`, `${prefix}.values is not a non-empty list`)
    }
    const claimValues: string[] = []
    for (const [valueIndex, value] of values.entries()) {
      if (typeof value !== 'string' || value.length === 0) {
        return fail(`${prefix}.values[${valueIndex}] as a claim value`, `${prefix}.values[${valueIndex}] is not a non-empty string`)
      }
      claimValues.push(value)
    }
    const lists = entitlementListsOf(prefix, record, fail)
    if (lists.models === undefined && lists.virtualModels === undefined && lists.operations === undefined) {
      return fail(`${prefix} to name models, virtualModels, or operations`, `${prefix} grants nothing`)
    }
    rules.push({ claim: claim.trim(), values: claimValues, ...lists })
  }
  return rules
}

/**
 * Validate one workload directory entry's entitlement lists.
 *
 * A workload has no claim set, so its directory entry names the lists directly.
 * They are validated by the same grammar a federated rule's lists are, so a
 * typo fails at startup rather than as a request-time `403`.
 * @param entry - the entry under test.
 * @param index - its position in the directory.
 * @param configPath - the config path, for diagnostics.
 * @returns the entry with canonical lists.
 * @throws {StartupError} when a list is malformed.
 */
function workloadEntryOf(
  entry: WorkloadDirectoryEntry,
  index: number,
  configPath: string,
): WorkloadDirectoryEntry {
  const prefix = `identity.workload.directory[${index}]`
  const lists = entitlementListsOf(prefix, entry, (expected, received): never => {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.identity.workload'),
      path: configPath,
      expected,
      received,
      resolvedConfig: configPath,
      next: 'fix the workload directory entry',
    })
  })
  if (lists.models === undefined && lists.virtualModels === undefined && lists.operations === undefined) return entry
  return { ...entry, ...lists }
}

/**
 * Read and validate the federated identity section.
 *
 * A misconfigured verifier must fail at startup, not silently fall back to
 * "no federated credential": a deployment that believes it accepts IdP
 * tokens and does not is a deployment with an unnoticed outage.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the OIDC configuration, or `undefined` when none is configured.
 * @throws {StartupError} when the section is present but unusable.
 */
export function federatedOidcConfig(config: CliConfig, configPath: string): FederatedOidcConfig | undefined {
  const oidc = config.federated?.oidc
  if (oidc === undefined) return undefined
  const missing = (['issuer', 'audience', 'jwksUri'] as const)
    .filter(key => typeof oidc[key] !== 'string' || oidc[key].length === 0)
  if (missing.length > 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.federated.incomplete'),
      path: configPath,
      expected: t('cli.federated.expected'),
      received: `federated.oidc is missing ${missing.join(', ')}`,
      resolvedConfig: configPath,
      next: 'aifudogs config check',
    })
  }
  // D40: a distributed deployment gets its keys from the control plane, so a
  // federated verifier attaches to that identity source rather than requiring
  // a local file.
  if (config.identityFile === undefined && config.gatewayBundle === undefined) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.federated.needsIdentityFile'),
      path: configPath,
      expected: 'identityFile or bootstrap.gatewayBundle alongside federated.oidc',
      received: 'federated.oidc without an identity source',
      resolvedConfig: configPath,
      next: 'set identityFile to the local identity document, or configure bootstrap.gatewayBundle',
    })
  }
  // The claim rules a federated principal's entitlement comes
  // from. Validated here so a typo is a startup failure, not a request-time 403.
  const entitlements = federatedEntitlementsOf('federated.oidc', oidc.entitlements, configPath)
  return entitlements === undefined ? oidc : { ...oidc, entitlements }
}

/**
 * Read and validate the service-account provider (D-credential-staging).
 *
 * The provider signs assertions; the gateway verifies them against its JWKS
 * and refuses any without `exp` and `jti` (enforced by the verifier). A
 * missing field is a config diagnosis rather than an ignored family.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the section, or `undefined` when the family is off.
 * @throws {StartupError} when the section is present but unusable.
 */
export function federatedServiceAccountConfig(
  config: CliConfig,
  configPath: string,
): FederatedServiceAccountConfig | undefined {
  const section = config.federated?.serviceAccount
  if (section === undefined) return undefined
  const missing = (['issuer', 'audience', 'jwksUri'] as const)
    .filter(key => typeof section[key] !== 'string' || section[key].length === 0)
  if (missing.length > 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.federated.incomplete'),
      path: configPath,
      expected: 'federated.serviceAccount with issuer, audience, and jwksUri',
      received: `federated.serviceAccount is missing ${missing.join(', ')}`,
      resolvedConfig: configPath,
      next: 'fix the service-account section, or remove it',
    })
  }
  if (config.identityFile === undefined && config.gatewayBundle === undefined) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.federated.needsIdentityFile'),
      path: configPath,
      expected: 'identityFile or bootstrap.gatewayBundle alongside federated.serviceAccount',
      received: 'federated.serviceAccount without an identity source',
      resolvedConfig: configPath,
      next: 'set identityFile, or configure bootstrap.gatewayBundle',
    })
  }
  // The same rule shape as OIDC, evaluated against the
  // assertion's claims and never against an OIDC token's.
  const entitlements = federatedEntitlementsOf('federated.serviceAccount', section.entitlements, configPath)
  return entitlements === undefined ? section : { ...section, entitlements }
}

/**
 * Read and validate the workload-identity family.
 *
 * mTLS is opt-in. When it is on, the trust domain and a directory are
 * required: a SPIFFE id with no mapping has no chain, and a trust domain is
 * configuration rather than a claim. A non-mTLS section is returned as-is so
 * diagnostics can show it is deliberately off.
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the section, or `undefined` when the family is absent.
 * @throws {StartupError} when mTLS is on but the section is incomplete.
 */
export function workloadIdentityConfig(config: CliConfig, configPath: string): WorkloadIdentityConfig | undefined {
  const section = config.identity?.workload
  if (section === undefined) return undefined
  // The entry's lists are its entitlement. They are validated
  // whether or not mTLS is on, so a typo cannot wait for the flag to be flipped.
  const validated: WorkloadIdentityConfig = section.directory === undefined
    ? section
    : { ...section, directory: section.directory.map((entry, index) => workloadEntryOf(entry, index, configPath)) }
  if (section.mtls !== true) return validated
  if (config.trustedProxies === undefined || config.trustedProxies.length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.identity.workload'),
      path: configPath,
      expected: 'trustedProxies when identity.workload.mtls is true',
      received: 'mTLS workload identity with no trusted proxy',
      resolvedConfig: configPath,
      next: 'list the mTLS terminator addresses, or set identity.workload.mtls to false',
    })
  }
  const trustDomain = typeof section.trustDomain === 'string' ? section.trustDomain.trim() : ''
  if (trustDomain.length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.identity.workload'),
      path: configPath,
      expected: 'identity.workload.trustDomain when mtls is true',
      received: 'identity.workload.mtls without a trust domain',
      resolvedConfig: configPath,
      next: 'set identity.workload.trustDomain, or set mtls to false',
    })
  }
  const entries = validated.directory ?? []
  if (entries.length === 0) {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.identity.workload'),
      path: configPath,
      expected: 'identity.workload.directory with at least one SPIFFE id',
      received: 'identity.workload.mtls with an empty directory',
      resolvedConfig: configPath,
      next: 'add the workloads the gateway accepts, or set mtls to false',
    })
  }
  const prefix = `spiffe://${trustDomain}/`
  for (const entry of entries) {
    if (typeof entry.spiffeId !== 'string' || !entry.spiffeId.startsWith(prefix) || entry.spiffeId.length === prefix.length) {
      throw new StartupError({
        stage: 'config',
        cause: t('cli.identity.workload'),
        path: configPath,
        expected: `a spiffeId under ${prefix}`,
        received: typeof entry.spiffeId === 'string' ? entry.spiffeId : 'a non-string id',
        resolvedConfig: configPath,
        next: 'fix the workload directory entry',
      })
    }
    if (typeof entry.principalId !== 'string' || entry.principalId.length === 0
      || typeof entry.orgId !== 'string' || entry.orgId.length === 0
      || typeof entry.path !== 'string' || !isScopePath(entry.path)) {
      throw new StartupError({
        stage: 'config',
        cause: t('cli.identity.workload'),
        path: configPath,
        expected: 'principalId, orgId, and a materialized path on every workload entry',
        received: 'an incomplete workload directory entry',
        resolvedConfig: configPath,
        next: 'fix the workload directory entry',
      })
    }
  }
  return validated
}

/**
 * The failure classes a retry can be configured for.
 *
 * Derived from the classification table so a new retry class is configurable
 * the day it is added, and a non-retry class (`auth`, `invalid`, `server`, …)
 * is rejected rather than silently ignored.
 */
const RETRY_CLASSES: ReadonlySet<string> = new Set(
  Object.entries(FAILURE_TABLE).filter(([, action]) => action === 'retry').map(([name]) => name),
)

/**
 * Read and validate the retry section (D67).
 * @param config - the configuration.
 * @param configPath - the config path, for diagnostics.
 * @returns the section, or `undefined` when the defaults apply.
 * @throws {StartupError} when a value is out of range or names a non-retry class.
 */
export function retryConfig(config: CliConfig, configPath = DEFAULT_CONFIG_PATH): RetryConfig | undefined {
  const retry = config.retry
  if (retry === undefined) return undefined
  /** Throw one structured config error. */
  const invalid = (field: string, value: unknown, expected: string): never => {
    throw new StartupError({
      stage: 'config',
      cause: t('cli.retry.invalid', { field }),
      path: configPath,
      expected,
      received: String(value),
      resolvedConfig: configPath,
      next: 'fix the retry section, or remove it to use the defaults',
    })
  }
  if (retry.enabled !== undefined && typeof retry.enabled !== 'boolean') {
    invalid('retry.enabled', retry.enabled, 'true or false')
  }
  assertCount(retry.attempts, 'retry.attempts', 20, invalid)
  assertCount(retry.totalTimeoutMs, 'retry.totalTimeoutMs', 300_000, invalid)
  assertCount(retry.maxRetryAfterMs, 'retry.maxRetryAfterMs', 300_000, invalid)
  for (const [name, entry] of Object.entries(retry.classes ?? {})) {
    if (!RETRY_CLASSES.has(name)) {
      invalid(`retry.classes.${name}`, name, `one of ${[...RETRY_CLASSES].join(', ')}`)
    }
    assertCount(entry.attempts, `retry.classes.${name}.attempts`, 20, invalid)
    assertCount(entry.initialDelayMs, `retry.classes.${name}.initialDelayMs`, 300_000, invalid)
    assertCount(entry.maxDelayMs, `retry.classes.${name}.maxDelayMs`, 300_000, invalid)
    const jitter = entry.jitterRatio
    if (jitter !== undefined && (typeof jitter !== 'number' || jitter < 0 || jitter > 1)) {
      invalid(`retry.classes.${name}.jitterRatio`, jitter, 'a number from 0 to 1')
    }
  }
  return retry
}

/** Validate one non-negative integer field. */
function assertCount(
  value: number | undefined,
  field: string,
  max: number,
  invalid: (field: string, value: unknown, expected: string) => never,
): void {
  if (value === undefined) return
  if (!Number.isInteger(value) || value < 0 || value > max) {
    invalid(field, value, `an integer from 0 to ${max}`)
  }
}

/**
 * Resolve the policy posture for a listener (D66).
 *
 * The signed gateway config bundle is the only policy source, so the posture is:
 *
 * - `policy.mode: 'off'` → **unpoliced**, deliberately and loudly;
 * - no bundle on a loopback listener → **unpoliced** (the development default);
 * - no bundle on a network listener → a **startup failure**.
 *
 * A caller that has already installed a bundle passes `enforced` instead of
 * asking this resolver (`serve` does that for `bootstrap.gatewayBundle`).
 * @param config - the configuration.
 * @param host - the listen host.
 * @param configPath - the config path, for diagnostics.
 * @returns the posture.
 * @throws {StartupError} when a network listener has no bundle and no explicit
 * opt-out.
 */
export function policyPosture(config: CliConfig, host: string, configPath = DEFAULT_CONFIG_PATH): PolicyPosture {
  if (config.policy?.mode === 'off') return 'unpoliced'
  if (isLoopbackHost(host)) return 'unpoliced'
  throw new StartupError({
    stage: 'policy',
    cause: t('cli.policy.unpolicedListener'),
    path: configPath,
    expected: 'bootstrap.gatewayBundle on a network listener',
    received: host,
    resolvedConfig: configPath,
    next: 'configure bootstrap.gatewayBundle, or set policy.mode to "off" to run unpoliced deliberately',
  })
}

/** A value safe to print. */
function redactValue(key: string, value: unknown): unknown {
  if (/apikey|api_key|secret|password|token|consolekey|credential/i.test(key) && typeof value === 'string') return '[redacted]'
  // A URL can carry a credential in its userinfo (`redis://:pw@host:6379`). The
  // key is only `url`, so redact the userinfo rather than the whole value: the
  // host is what a support conversation needs.
  if (typeof value === 'string' && /^[a-z][a-z0-9+.-]*:\/\/[^/@]*@/i.test(value)) {
    return value.replace(/\/\/[^/@]*@/, '//[redacted]@')
  }
  if (Array.isArray(value)) return value.map(entry => redactValue(key, entry))
  if (isRecord(value)) {
    const result: Record<string, unknown> = {}
    // `bootstrap.apiKeys[]` names its secret `key`, which the field-name rule
    // above does not match. Redact by position: inside a key list, `key` is the
    // credential a client presents, never an identifier worth printing.
    const keyList = /^(apikeys|api_keys|keys)$/i.test(key)
    for (const [childKey, child] of Object.entries(value)) {
      result[childKey] = keyList && childKey === 'key' && typeof child === 'string'
        ? '[redacted]'
        : redactValue(childKey, child)
    }
    return result
  }
  return value
}

/**
 * Redact secrets from a configuration for display.
 * @param config - the configuration.
 * @returns a redacted copy.
 */
export function redactConfig(config: CliConfig): CliConfig {
  return redactValue('', config) as CliConfig
}
