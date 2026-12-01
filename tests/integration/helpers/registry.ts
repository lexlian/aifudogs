// SPDX-License-Identifier: Apache-2.0
/**
 * A general `registry.yaml` writer for the integration suites.
 *
 * `writeIntegrationRegistry` in `entitlement.ts` covers the common case: one
 * model on the built-in mock behind the `grp_all` virtual model. The failover,
 * live-edit and catalogue-ceiling suites need several providers per model, an
 * explicit admin order, a `maxAttempts` cap and per-target health, so they
 * write the same three-level file with this writer.
 *
 * The registry is the model graph's one home (D69/D71): providers hold the
 * endpoint, models hold their ordered targets, and virtual models select those
 * targets by id. A suite must not describe a model in its deployment config.
 *
 * v3: the file writes `virtualModels:` (the v2 `groups:` spelling is accepted
 * as a one-release alias on read, but a fixture writes the current form).
 */

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One provider the fixture registry declares. */
export interface RegistryProviderFixture {
  /** The provider id a target names. */
  readonly id: string
  /** The OpenAI-compatible endpoint, when the suite dials a real stub. */
  readonly baseUrl?: string
  /**
   * The environment variable that holds the provider credential.
   *
   * A local server that gates `/v1/models` behind a key needs it, exactly as
   * a deployed registry names one per provider.
   */
  readonly credentialRef?: string
  /** The optional readiness probe. */
  readonly probe?: {
    readonly enabled?: boolean
    readonly healthPath?: string
    readonly required?: boolean
  }
}

/** One target of a model. */
export interface RegistryTargetFixture {
  /** The provider that serves it. */
  readonly provider: string
  /** The vendor's served-model name, when it differs from the gateway id. */
  readonly model?: string
  /** The routing weight, when the suite needs one. */
  readonly weight?: number
  /** The declared health state. */
  readonly health?: 'healthy' | 'degraded' | 'unknown' | 'unhealthy'
}

/** A model's price, when the suite asserts a ledger row. */
export interface RegistryPricingFixture {
  readonly inputPer1k: number
  readonly outputPer1k: number
}

/** One model the fixture registry declares. */
export interface RegistryModelFixture {
  /** The gateway model id: lower-case and slash-free. */
  readonly id: string
  /** The reporting identity (vendor/model); never parsed. */
  readonly canonicalId?: string
  /** The capabilities the model declares. */
  readonly capabilities: readonly string[]
  /** The ordered providers, which is the fallback group order. */
  readonly targets: readonly RegistryTargetFixture[]
  /** The model's registry price. */
  readonly pricing?: RegistryPricingFixture
}

/** One model entry inside a virtual model. */
export interface RegistryVirtualModelEntryFixture {
  /** The gateway model id. */
  readonly model: string
  /** The providers to try, in admin order; omitted means every target. */
  readonly providers?: readonly string[]
}

/** One virtual model the fixture registry declares. */
export interface RegistryVirtualModelFixture {
  /** The virtual-model id (legacy `grp_` ids are valid; `v_` is the convention). */
  readonly id: string
  /** The VM's model entries, in declaration order. */
  readonly models: readonly RegistryVirtualModelEntryFixture[]
  /** The rotation strategy; defaults to `disabled` (rotation off, failover on). */
  readonly strategy?: 'disabled' | 'round_robin'
  /** The pair-attempt cap; the registry default applies when omitted. */
  readonly maxAttempts?: number
  /** The emergency stop. */
  readonly disabled?: boolean
}

/** A complete fixture registry. */
export interface RegistryFixture {
  /** The providers the targets name. */
  readonly providers: readonly RegistryProviderFixture[]
  /** The models, in declaration order. */
  readonly models: readonly RegistryModelFixture[]
  /** The virtual models; omitted or empty means none. */
  readonly virtualModels?: readonly RegistryVirtualModelFixture[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly RegistryVirtualModelFixture[]
}

/** Render one provider block. */
function providerLines(provider: RegistryProviderFixture): string[] {
  const lines = [
    `  - id: ${provider.id}`,
    '    protocol: openai',
  ]
  if (provider.baseUrl !== undefined) lines.push(`    baseUrl: ${provider.baseUrl}`)
  if (provider.credentialRef !== undefined) lines.push(`    credentialRef: ${provider.credentialRef}`)
  if (provider.probe !== undefined) {
    lines.push('    probe:')
    if (provider.probe.enabled !== undefined) lines.push(`      enabled: ${String(provider.probe.enabled)}`)
    if (provider.probe.healthPath !== undefined) lines.push(`      healthPath: ${provider.probe.healthPath}`)
    if (provider.probe.required !== undefined) lines.push(`      required: ${String(provider.probe.required)}`)
  }
  return lines
}

/** Render one target block. */
function targetLines(target: RegistryTargetFixture): string[] {
  const lines = [`      - provider: ${target.provider}`]
  if (target.model !== undefined) lines.push(`        model: ${target.model}`)
  if (target.weight !== undefined) lines.push(`        weight: ${target.weight}`)
  if (target.health !== undefined) {
    lines.push('        health:')
    lines.push(`          state: ${target.health}`)
  }
  return lines
}

/** Render one model block. */
function modelLines(model: RegistryModelFixture): string[] {
  const lines = [
    `  - id: ${model.id}`,
    ...(model.canonicalId === undefined ? [] : [`    canonicalId: ${model.canonicalId}`]),
    `    capabilities: [${model.capabilities.join(', ')}]`,
    '    targets:',
    ...model.targets.flatMap(targetLines),
  ]
  if (model.pricing !== undefined) {
    lines.push('    pricing:')
    lines.push(`      inputPer1k: ${model.pricing.inputPer1k}`)
    lines.push(`      outputPer1k: ${model.pricing.outputPer1k}`)
  }
  return lines
}

/** Render one virtual-model block. */
function virtualModelLines(virtualModel: RegistryVirtualModelFixture): string[] {
  const lines = [`  - id: ${virtualModel.id}`]
  if (virtualModel.strategy !== undefined) {
    lines.push('    upstreamRouting:')
    lines.push(`      strategy: ${virtualModel.strategy}`)
  }
  if (virtualModel.maxAttempts !== undefined) lines.push(`    maxAttempts: ${virtualModel.maxAttempts}`)
  if (virtualModel.disabled !== undefined) lines.push(`    disabled: ${String(virtualModel.disabled)}`)
  lines.push('    models:')
  for (const entry of virtualModel.models) {
    lines.push(`      - model: ${entry.model}`)
    if (entry.providers !== undefined) lines.push(`        providers: [${entry.providers.join(', ')}]`)
  }
  return lines
}

/**
 * Write a fixture registry beside the deployment config.
 * @param directory - the directory that holds `gateway.config.yaml`.
 * @param fixture - the providers, models and virtual models.
 * @returns the written registry path.
 */
export async function writeRegistry(directory: string, fixture: RegistryFixture): Promise<string> {
  const lines = [
    'version: 1',
    'providers:',
    ...fixture.providers.flatMap(providerLines),
    'models:',
    ...fixture.models.flatMap(modelLines),
    ...((fixture.virtualModels ?? fixture.groups) === undefined
      || (fixture.virtualModels ?? fixture.groups ?? []).length === 0
      ? []
      : ['virtualModels:', ...(fixture.virtualModels ?? fixture.groups ?? []).flatMap(virtualModelLines)]),
    '',
  ]
  const path = join(directory, 'registry.yaml')
  await writeFile(path, lines.join('\n'))
  return path
}
