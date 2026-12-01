// SPDX-License-Identifier: Apache-2.0
/**
 * The guardrail composition.
 *
 * One place owns the guardrail's lifecycle: the file policy, the compiled
 * detector pack, the legacy live policy an old signed policy bundle installs,
 * the inert-category report, the plugin options and the catalog projection.
 * The composition root wires it and keeps only the ordering.
 *
 * **Two eras, one policy.** In the GatewayConfigBundle era the only guardrail
 * source is `config.guardrail`, which the composition root has already merged
 * from the staged `deploymentConfig` section *before* this function runs. That
 * is a restart-to-apply policy. The `validateBundle`/`onBundle`
 * callbacks below exist only for the legacy HMAC policy channel; the
 * composition root never wires them when `config.gatewayBundle` is present.
 *
 * **The ordering is the seam.** A control-plane bundle can install before the
 * listener opens — that is why the live-policy holder used to be declared 600
 * lines above the pack. Here the pack compiles when the composition is created,
 * so the composition must be created *before* the policy client starts; a
 * bundle that arrives first then meets a compiled pack rather than an
 * undefined category set, and a bundle that arrives later swaps the policy on
 * the same plugin (read per request through `policySource`).
 */

import { compileRulePack, normalizeGuardrailPolicy } from '@aifudogs/gateway-guardrail'
import type { GuardrailPluginOptions, GuardrailPolicySettings, GuardrailRule, RuleSpec } from '@aifudogs/gateway-guardrail'
import type { GuardrailCustomRule, GuardrailPolicy } from '@aifudogs/gateway-control'
import type { ConfigBundle } from '@aifudogs/gateway-plugin'
import type { GatewayMetrics } from '@aifudogs/gateway-http'
import { guardrailConfig } from './config.ts'
import type { CliConfig, ResolvedGuardrailConfig } from './config.ts'
import { builtinGuardrailRules, loadGuardrailRules } from './guardrail-rules.ts'
import type { LoadedGuardrailRules } from './guardrail-rules.ts'
import { diagnostic as standaloneDiagnostic } from './logging-diagnostics.ts'
import type { DiagnosticEmitter } from './logging-diagnostics.ts'

/**
 * One rule as the catalog reports it to the console.
 *
 * The console renders the pack the data plane actually compiled and marks a
 * policy key no detector produces, so `source` says whether the rule came with
 * the gateway or from the deployment's rule file.
 */
export interface GuardrailRuleReport {
  /** The rule's stable id, e.g. `pii.email`. */
  readonly id: string
  /** The detector family the rule produces. */
  readonly category: string
  /** What the rule detects, for the operator reading it. */
  readonly description: string
  /** Whether the rule shipped with the gateway or came from the rule file. */
  readonly source: 'builtin' | 'file'
}

/** The composed guardrail: what `startGateway` wires, and nothing else. */
export interface GuardrailComposition {
  /** The compiled pack, with its provenance. */
  readonly pack: LoadedGuardrailRules
  /** The validated `guardrail:` section of the deployment config, if any. */
  readonly policy: ResolvedGuardrailConfig | undefined
  /** The data-class → region map the route phase pins to, if configured. */
  readonly residency: Readonly<Record<string, string>> | undefined
  /** The plugin options, shared by the request, egress, chunk and tool surfaces. */
  readonly options: GuardrailPluginOptions
  /**
   * Merge the control plane's authored custom rules into the live pack.
   *
   * The options hold one mutable array so a `PUT /admin/guardrail` can add or
   * clear rules without re-registering the plugin; an empty list restores the
   * compiled startup pack. Invalid specs are refused by the rule compiler.
   * @param rules - the authored rules from the guardrail policy document.
   */
  applyGuardrailRules(rules: readonly GuardrailCustomRule[], policy?: GuardrailPolicy): void
  /**
   * Validate a **legacy** signed policy bundle's `extraConfig.guardrail`.
   *
   * `RemotePolicy` calls this before `onSnapshot`, so a malformed section
   * refuses the whole generation: neither identity nor policy half installs and
   * the last good one keeps serving (D-bundle-atomicity). Never called in
   * bundle mode — the staged `deploymentConfig` is the only owner there.
   * @param bundle - the verified legacy bundle about to install.
   * @throws {Error} when the section names a mode or shape this build refuses.
   */
  validateBundle(bundle: ConfigBundle): void
  /**
   * Adopt a **legacy** bundle's guardrail section as the live policy.
   *
   * Runs on the same generation as the identity install. A bundle with no
   * section clears the live policy, so the deployment's own file policy is in
   * force again. Never called in bundle mode: `guardrailConfig()` reads the
   * staged policy at startup and the plugin options are fixed from then on.
   * @param bundle - the verified legacy bundle that installed.
   */
  onBundle(bundle: ConfigBundle): void
  /**
   * The pack, projected for the catalog report.
   * @returns one entry per compiled rule.
   */
  report(): readonly GuardrailRuleReport[]
}

/**
 * Read the guardrail policy carried in a signed bundle's `extraConfig.guardrail`.
 *
 * A malformed shape is a validation failure, not a silently ignored section:
 * the same validator the control plane applies on write is applied here, and
 * `validateBundle` turns the throw into a refused generation. The
 * bundle is the one policy channel that crosses releases, so a cast is not
 * enough — an unknown mode (the pre-rename `redact`, a mode from a newer
 * control plane) would otherwise resolve to no enforcement while the audit
 * record claims one.
 * @param config - the bundle's config.
 * @returns the policy, or `undefined` when the bundle carries none.
 * @throws {Error} when the section is present and invalid.
 */
function readGuardrailPolicy(
  config: Readonly<Record<string, unknown>>,
): GuardrailPolicySettings | undefined {
  const raw = config['guardrail']
  if (raw === undefined) return undefined
  try {
    return normalizeGuardrailPolicy(raw)
  } catch (error) {
    throw new Error(
      `the bundle's guardrail section is invalid: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Compose the guardrail: file policy, detector pack, live policy and reporters.
 *
 * Call this **before** the policy client is created: the pack compiles here, and
 * a bundle that installs during `RemotePolicy.start()` must find it already
 * built.
 * @param config - the deployment config, for the `guardrail:` section.
 * @param configPath - the config path, for rule-file diagnostics.
 * @param metrics - the sink every decision is reported to.
 * @param emit - diagnostic channel; standalone callers get the shared facade.
 * @returns the options, the pack, the live-policy callbacks and the catalog report.
 * @throws {StartupError} for an unreadable or unsafe rule file (via `loadGuardrailRules`),
 *   or an invalid `guardrail:` section (via `guardrailConfig`).
 */
export function composeGuardrail(
  config: CliConfig,
  configPath: string,
  metrics: GatewayMetrics,
  emit: DiagnosticEmitter = standaloneDiagnostic,
): GuardrailComposition {
  // D-C06-3/D-C06-8: the policy is validated at startup, so a legacy `redact`
  // or an unimplemented `block-and-review` fails loudly rather than silently
  // changing meaning.
  const policy = guardrailConfig(config, configPath)
  // The pack is compiled before the listener opens: an unreadable or unsafe
  // rule file fails startup rather than leaving a control the operator
  // believes is on. Absent `guardrail.rules` means the shipped pack.
  const pack = policy?.rules === undefined
    ? builtinGuardrailRules()
    : loadGuardrailRules(policy.rules, configPath)
  // The pack compiled successfully: this is informational, but operators and
  // log consumers already key on this line being on stderr. Keep the stream in
  // an explicit hint instead of mislabelling the level as an error.
  emit('info', {
    stream: 'stderr',
    type: 'guardrail', event: 'rules-loaded',
    source: pack.source,
    ...(pack.path === undefined ? {} : { path: pack.path }),
    rules: pack.rules.length,
    digest: pack.digest,
  })
  // The families the compiled pack produces. The policy is checked against it
  // at startup and on every bundle apply, so a key for a family no detector
  // produces is reported (inert, not an error — the control plane cannot know
  // a data plane's pack) rather than dropped silently.
  const categories = new Set(pack.rules.map(rule => rule.category))

  /**
   * Report a policy key for a family the pack does not produce.
   *
   * Inert, not an error: the control plane cannot know a data plane's pack. It
   * is logged rather than dropped silently.
   * @param policyInForce - the policy in force, or `undefined`.
   */
  function reportInert(policyInForce: {
    readonly categories?: Readonly<Record<string, unknown>>
    readonly tenants?: Readonly<Record<string, { readonly categories?: Readonly<Record<string, unknown>> }>>
  } | undefined): void {
    if (policyInForce === undefined) return
    const keys = new Set<string>(Object.keys(policyInForce.categories ?? {}))
    for (const tenant of Object.values(policyInForce.tenants ?? {})) {
      for (const key of Object.keys(tenant.categories ?? {})) keys.add(key)
    }
    for (const key of keys) {
      if (categories.has(key)) continue
      emit('warn', {
        type: 'guardrail', event: 'inert-category', category: key,
        cause: 'the policy names a detector family no rule in the pack produces',
      })
    }
  }

  // The guardrail policy a control-plane bundle carries, applied live. Absent
  // means the deployment's own file policy is in force.
  let live: GuardrailPolicySettings | undefined
  reportInert(policy)

  // One mutable array for the plugin: authored rules can be merged at runtime
  // without re-registering the plugin, and a clear restores the startup pack.
  const runtimeRules: GuardrailRule[] = [...pack.rules]

  function applyGuardrailRules(rules: readonly GuardrailCustomRule[], policy?: GuardrailPolicy): void {
    // The authored category modes are part of the same write: applying only
    // the rule array would let the detector fire while the startup policy
    // still says `monitor` (the E2E sentinel finding).
    if (policy !== undefined) live = normalizeGuardrailPolicy(policy)
    const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const specs: RuleSpec[] = rules
      .filter(rule => rule.enabled)
      .map(rule => ({
        id: rule.id,
        category: rule.category,
        description: rule.description ?? `custom rule ${rule.id}`,
        pattern: escape(rule.match),
      }))
    const compiled = specs.length === 0 ? [] : compileRulePack(specs, { subject: 'guardrail custom rules' })
    const mergedIds = new Set(compiled.map(rule => rule.id))
    runtimeRules.splice(
      0,
      runtimeRules.length,
      ...pack.rules.filter(rule => !mergedIds.has(rule.id)),
      ...compiled,
    )
  }

  const options: GuardrailPluginOptions = {
    ...(policy === undefined
      ? {}
      : {
        mode: policy.mode,
        categories: policy.categories,
        tenants: policy.tenants,
        reasoning: { mode: policy.reasoning },
        ...(policy.windowSize === undefined ? {} : { windowSize: policy.windowSize }),
      }),
    // The compiled pack is one array for every surface: the request
    // classification, `egressGuard`, the chunk window and the tool-call
    // inspector all judge by the same rules (D-C06-9).
    rules: runtimeRules,
    // Live policy from the signed bundle when a control plane serves one; the
    // file config above remains the fallback. Read per request, so a bundle
    // swap changes enforcement without re-registering the plugin.
    policySource: () => live,
    onDecision: (decision: Parameters<GatewayMetrics['decided']>[0]) => metrics.decided(decision),
  }

  return {
    pack,
    policy,
    residency: policy?.residency,
    options,
    applyGuardrailRules,
    validateBundle: (bundle) => { readGuardrailPolicy(bundle.config) },
    onBundle: (bundle) => {
      live = readGuardrailPolicy(bundle.config)
      reportInert(live)
    },
    report: () => pack.rules.map(rule => ({
      id: rule.id,
      category: rule.category,
      description: rule.description,
      source: pack.fileRuleIds.has(rule.id) ? 'file' : 'builtin',
    })),
  }
}
