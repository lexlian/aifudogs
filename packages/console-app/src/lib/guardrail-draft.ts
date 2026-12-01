/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Draft validation for the Content safety editor.
 *
 * The server is the authority — the control plane applies the same rules on
 * write and the data plane applies them again when it installs a signed
 * bundle. This module exists so the operator sees the refusal **before** a
 * round trip, and so a stored policy that predates the `redact` → `revise`
 * rename is flagged in the editor instead of rendering as an empty select.
 *
 * The rules are duplicated here deliberately: the console is a browser bundle
 * and cannot import the server packages. Keep the messages identical to
 * `control/src/guardrail.ts` so a client-side refusal and a server-side one do
 * not read as two different products.
 */

import type { GuardrailMode } from './api.ts'

/** The modes this build accepts. */
export const GUARDRAIL_MODES: readonly GuardrailMode[] = ['monitor', 'revise', 'block', 'off']

/**
 * Why a value is not a mode this build accepts.
 * @param value - the candidate, from a saved policy or a tenant override.
 * @param where - the dotted location, for the message.
 * @returns the problem, or `undefined` when the value is a mode.
 */
export function modeProblem(value: unknown, where: string): string | undefined {
  if (value === 'redact') return `${where}: "redact" was renamed to "revise"`
  if (value === 'block-and-review') {
    return `${where}: "block-and-review" is refused until the review queue ships`
  }
  if (value !== 'monitor' && value !== 'revise' && value !== 'block' && value !== 'off') {
    return `${where}: "${String(value)}" is not one of monitor, revise, block, off`
  }
  return undefined
}

/**
 * The mode to put in a select for a value that may be out of date.
 * @param value - the saved or typed value.
 * @returns the value when it is a mode, otherwise `monitor`.
 */
export function draftMode(value: unknown): GuardrailMode {
  return value === 'monitor' || value === 'revise' || value === 'block' || value === 'off'
    ? value
    : 'monitor'
}

/**
 * Every mode problem in a policy's tenant overrides.
 * @param tenants - the parsed `tenants` value.
 * @returns the problems, in document order; empty when the block is usable.
 */
export function tenantModeProblems(tenants: unknown): string[] {
  if (tenants === undefined || tenants === null) return []
  if (typeof tenants !== 'object' || Array.isArray(tenants)) {
    return ['tenants must be an object keyed by tenant id']
  }
  const problems: string[] = []
  for (const [tenant, entry] of Object.entries(tenants as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      problems.push(`tenants.${tenant} must be an object`)
      continue
    }
    const fields = entry as Record<string, unknown>
    if (fields['mode'] !== undefined) {
      const problem = modeProblem(fields['mode'], `tenants.${tenant}.mode`)
      if (problem !== undefined) problems.push(problem)
    }
    const categories = fields['categories']
    if (categories === undefined) continue
    if (typeof categories !== 'object' || categories === null || Array.isArray(categories)) {
      problems.push(`tenants.${tenant}.categories must be an object`)
      continue
    }
    for (const [category, mode] of Object.entries(categories as Record<string, unknown>)) {
      const problem = modeProblem(mode, `tenants.${tenant}.categories.${category}`)
      if (problem !== undefined) problems.push(problem)
    }
  }
  return problems
}
