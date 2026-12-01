// SPDX-License-Identifier: Apache-2.0
/**
 * The bundle wire-contract gate.
 *
 * The bundle endpoints had four homes each for facts the spec, the control
 * plane and the two clients must agree on: the verb, the request body, the
 * refusal status and the response shape. The verb is gated by
 * `verify-console-contract` (the console derives it from the generated map);
 * the response shape by `gen-console-client --check`. This gate closes the two
 * remaining dimensions:
 *
 * 1. **Body.** `docs/openapi.json`'s `BundleActivationInput` must declare
 *    exactly the fields the control route reads (`bundleActivationInput`),
 *    with the same `required` set; the CLI's `activationBody()` and the
 *    console's `GatewayBundleActivationRequest` may only fill those fields,
 *    and neither may name a client `actor` — the control plane records the
 *    actor from the authenticated session.
 * 2. **Status.** Every bundle error code in `BUNDLE_ERROR_STATUS` must appear
 *    in the activation docs under the status the control plane maps it to,
 *    and the CLI's explicit status branch must still match that map.
 *
 * Read-only and dependency-free apart from importing the control owner so the
 * status map and the body reader are the runtime ones, not restatements.
 *
 * Usage:
 *   node scripts/verify-bundle-contract.ts
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUNDLE_ERROR_STATUS, bundleActivationInput } from '../packages/control/src/api.ts'
import type { BundleErrorCode } from '../packages/control/src/api.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The input sources, as text so the comparisons can be exercised in a spec. */
export interface BundleContractSources {
  readonly spec: unknown
  readonly controlSource: string
  readonly cliSource: string
  readonly consoleSource: string
  /** The fields the route refuses to run without, probed through the real reader. */
  readonly routeRequired: readonly string[]
}

/** The gate's answer. */
export interface BundleContractResult {
  readonly problems: readonly string[]
  /** The fields the route reads, in source order. */
  readonly routeFields: readonly string[]
  /** The documented activation codes, in source order. */
  readonly documentedCodes: readonly string[]
}

/** The activate route's request-body schema, `$ref` resolved. */
function activationSchema(spec: unknown): Record<string, unknown> {
  const paths = (spec as { paths?: Record<string, Record<string, unknown>> }).paths
  const post = paths?.['/admin/api/admin/bundle/versions/{v}/activate']?.['post'] as
    | { requestBody?: { content?: Record<string, { schema?: Record<string, unknown> }> } }
    | undefined
  const schema = post?.requestBody?.content?.['application/json']?.schema
  if (schema === undefined) return {}
  const reference = schema['$ref']
  if (typeof reference !== 'string') return schema
  const name = reference.replace('#/components/schemas/', '')
  const schemas = (spec as { components?: { schemas?: Record<string, Record<string, unknown>> } }).components?.schemas
  return schemas?.[name] ?? {}
}

/** The balanced body of a named function declaration. */
function functionBody(source: string, signature: string): string | undefined {
  const start = source.indexOf(signature)
  if (start < 0) return undefined
  const opening = source.indexOf('{', start)
  let depth = 0
  for (let index = opening; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(opening, index + 1)
    }
  }
  return undefined
}

/** The fields the control route reads from the activation body. */
export function routeFieldsOf(controlSource: string): string[] {
  const body = functionBody(controlSource, 'export function bundleActivationInput')
  if (body === undefined) return []
  const cast = body.match(/const raw = \(body \?\? \{\}\) as \{([^}]*)\}/)
  if (cast === null) return []
  return [...cast[1]!.matchAll(/(\w+)\?:/g)].map(match => match[1]!)
}

/** The fields the CLI's `activationBody()` puts on the wire. */
export function cliFieldsOf(cliSource: string): string[] {
  const body = functionBody(cliSource, 'function activationBody(')
  if (body === undefined) return []
  const fields = new Set<string>()
  for (const match of body.matchAll(/(?:[{,\s])(reason|expectedActive|approver)\s*:/g)) fields.add(match[1]!)
  return [...fields]
}

/** Whether the CLI's activation body names a client `actor`. */
export function cliSendsActor(cliSource: string): boolean {
  const body = functionBody(cliSource, 'function activationBody(')
  return body !== undefined && /[{,\s]actor\s*:/.test(body)
}

/** The fields the console's `GatewayBundleActivationRequest` declares. */
export function consoleFieldsOf(consoleSource: string): string[] {
  const body = functionBody(consoleSource, 'export interface GatewayBundleActivationRequest')
  if (body === undefined) return []
  return [...body.matchAll(/readonly (\w+)\??:/g)].map(match => match[1]!)
}

/** The bundle codes named in a response description. */
function codesIn(description: string, statusMap: Readonly<Record<string, number>>): string[] {
  return Object.keys(statusMap).filter(code => new RegExp(`\\b${code}\\b`).test(description))
}

/** The codes the activation docs name, with the status each sits under. */
function documentedCodeStatuses(spec: unknown, statusMap: Readonly<Record<string, number>>): Map<string, number[]> {
  const paths = (spec as { paths?: Record<string, Record<string, unknown>> }).paths
  const found = new Map<string, number[]>()
  for (const route of [
    '/admin/api/admin/bundle/versions/{v}/activate',
    '/admin/api/admin/bundle/versions/{v}/rollback',
  ]) {
    const post = paths?.[route]?.['post'] as { responses?: Record<string, { description?: string }> } | undefined
    for (const [status, response] of Object.entries(post?.responses ?? {})) {
      const numeric = Number(status)
      if (!Number.isInteger(numeric)) continue
      for (const code of codesIn(response.description ?? '', statusMap)) {
        found.set(code, [...(found.get(code) ?? []), numeric])
      }
    }
  }
  return found
}

/** The statuses the CLI's error diagnostic branches on. */
export function cliStatusesOf(cliSource: string): number[] {
  return [...cliSource.matchAll(/error\.status === (\d+)/g)].map(match => Number(match[1]))
}

/**
 * Compare the spec, the control reader and both clients.
 * @param sources - the spec and source texts.
 * @returns every mismatch, in a stable order.
 */
export function checkBundleContract(sources: BundleContractSources): BundleContractResult {
  const problems: string[] = []
  const statusMap = BUNDLE_ERROR_STATUS as Readonly<Record<string, number>>
  const schema = activationSchema(sources.spec)
  const properties = Object.keys((schema['properties'] ?? {}) as Record<string, unknown>)
  const required = (schema['required'] ?? []) as string[]
  const routeFields = routeFieldsOf(sources.controlSource)
  const cliFields = cliFieldsOf(sources.cliSource)
  const consoleFields = consoleFieldsOf(sources.consoleSource)
  const documented = documentedCodeStatuses(sources.spec, statusMap)
  const documentedCodes = [...documented.keys()]

  // 1. The spec's body surface is the control reader's surface.
  if (properties.length === 0) problems.push('docs/openapi.json: BundleActivationInput declares no properties')
  for (const field of routeFields) {
    if (!properties.includes(field)) {
      problems.push(`the control route reads "${field}" but BundleActivationInput does not declare it`)
    }
  }
  for (const property of properties) {
    if (!routeFields.includes(property)) {
      problems.push(`BundleActivationInput declares "${property}" but the control route never reads it (silently ignored)`)
    }
  }
  if (properties.includes('actor')) {
    problems.push('BundleActivationInput still declares a client `actor`; the control plane records it from the session')
  }
  const expectedRequired = [...new Set(sources.routeRequired)].sort()
  const documentedRequired = [...new Set(required)].sort()
  if (JSON.stringify(documentedRequired) !== JSON.stringify(expectedRequired)) {
    problems.push(`BundleActivationInput required is [${documentedRequired.join(', ')}]; the control route refuses to run without [${expectedRequired.join(', ')}]`)
  }
  if (!routeFields.includes('reason')) problems.push('the control route no longer reads the required "reason" field')

  // 2. Both builders fill the spec, and neither invents a field.
  for (const field of cliFields) {
    if (!properties.includes(field)) problems.push(`the CLI activation body sends "${field}", which BundleActivationInput does not declare`)
  }
  if (!cliFields.includes('reason')) problems.push('the CLI activation body no longer sends "reason"')
  if (cliSendsActor(sources.cliSource)) {
    problems.push('the CLI activation body sends "actor"; the control plane records it from the session')
  }
  for (const field of consoleFields) {
    if (!properties.includes(field)) problems.push(`the console activation request declares "${field}", which BundleActivationInput does not declare`)
  }
  if (!consoleFields.includes('reason')) problems.push('the console activation request no longer declares "reason"')

  // 3. Every code is documented under the status the control plane maps it to.
  for (const [code, statuses] of documented) {
    const expected = statusMap[code]
    if (expected === undefined) continue
    for (const status of statuses) {
      if (status !== expected) {
        problems.push(`the docs place "${code}" under ${String(status)}; BUNDLE_ERROR_STATUS maps it to ${String(expected)}`)
      }
    }
  }
  for (const code of Object.keys(statusMap)) {
    if (!documented.has(code)) {
      problems.push(`BUNDLE_ERROR_STATUS names "${code}", but the activation docs never mention it`)
    }
  }

  // 4. The CLI's status branch still matches the control plane's map.
  const cliStatuses = cliStatusesOf(sources.cliSource)
  const declaredStatuses = new Set(Object.values(statusMap))
  for (const status of cliStatuses) {
    if (status === 401 || status === 403) continue
    if (!declaredStatuses.has(status)) {
      problems.push(`the CLI branches on error.status === ${String(status)}, which no BUNDLE_ERROR_STATUS code maps to`)
    }
  }

  return { problems: [...new Set(problems)], routeFields, documentedCodes }
}

/** Read the four sources from disk. */
function sourcesOf(): BundleContractSources {
  const spec = JSON.parse(readFileSync(join(root, 'docs/openapi.json'), 'utf8')) as unknown
  const consoleSource = readFileSync(join(root, 'packages/console-app/src/lib/api.ts'), 'utf8')
  const cliSource = readFileSync(join(root, 'packages/cli/src/config-bundle.ts'), 'utf8')
  const controlSource = readFileSync(join(root, 'packages/control/src/api.ts'), 'utf8')

  // Probe the real reader: a field is required exactly when the reader throws
  // without it. The values are valid, so only the omission can be refused.
  const valid: Record<string, unknown> = { reason: 'contract probe', expectedActive: 1, approver: 'reviewer@acme' }
  const routeRequired = Object.keys(valid).filter(field => {
    const body = Object.fromEntries(Object.entries(valid).filter(([name]) => name !== field))
    try {
      bundleActivationInput(body, 'admin@acme')
      return false
    } catch {
      return true
    }
  })
  const withActor = bundleActivationInput({ reason: 'contract probe', actor: 'intruder' }, 'session@acme')
  return {
    spec,
    controlSource,
    cliSource,
    consoleSource,
    routeRequired: withActor.actor === 'session@acme' ? routeRequired : [...routeRequired, 'actor'],
  }
}

/** The CLI. */
function main(): void {
  const sources = sourcesOf()
  const result = checkBundleContract(sources)
  if (result.problems.length > 0) {
    console.error('✗ the bundle wire contract does not hold:')
    for (const problem of result.problems) console.error(`  ${problem}`)
    process.exit(1)
  }
  const codes = Object.entries(BUNDLE_ERROR_STATUS as Record<BundleErrorCode, number>)
    .map(([code, status]) => `${code}:${String(status)}`)
    .join(', ')
  console.log(`✓ the bundle wire contract holds: body [${result.routeFields.join(', ')}] → docs/CLI/console, codes ${codes}`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
}
