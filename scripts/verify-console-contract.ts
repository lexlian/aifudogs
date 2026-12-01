// SPDX-License-Identifier: Apache-2.0
/**
 * The console contract gate.
 *
 * `verify:console-client` proves the generated operation map matches the
 * OpenAPI document. It does not prove the reverse — that the console only
 * calls operations that exist, that every endpoint a screen names is in the
 * spec, or that a new admin route is *accounted for*. This gate does.
 *
 * An admin operation may be unexposed to the console, but only deliberately:
 * the allowlist below names every such route with the reason it has no screen.
 * A new admin route therefore fails this gate until it gets a screen or an
 * entry, which is the point — silent drift is what the two-way check is for.
 *
 * The data-plane surface (`/v1/*`, `/healthz`, `/readyz`) is out of scope: the
 * console talks to the control plane, and those paths reach the browser
 * through the SPA's own `adminStatus` screen only via the control plane.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OPERATIONS } from '../packages/console-app/src/lib/generated/operations.ts'
import { SCREENS } from '../packages/console-app/src/lib/manifest.ts'
import { disallowedAdminLiterals, rawAdminPathLiterals, stripComments } from './console-source-scan.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const specPath = join(root, 'docs/openapi.json')
const appSource = join(root, 'packages/console-app/src')
const apiSourcePath = join(appSource, 'lib/api.ts')
const controlApiPath = join(root, 'packages/control/src/api.ts')

/** Admin operations with no screen, each with the reason it stays out of the console. */
const ALLOWED_UNUSED: Readonly<Record<string, string>> = {
  // The telemetry bridge writes hour rollups and restores them at startup;
  // operators read the result through the catalog snapshot, not a dedicated
  // screen. The routes exist for the data plane, not the console.
  readTelemetryHours: 'internal telemetry bridge: restores hour rollups at startup',
  saveTelemetryHours: 'internal telemetry bridge: persists completed hour rollups',
  publishLiveTelemetry: 'the data plane posts the 5 s live telemetry snapshot',
  // Superseded by the generic `POST /admin/org/units` (D80). The console now
  // creates, renames and deletes a node of ANY kind through one route; the
  // per-level routes stay for one release so an older integration still works.
  createDepartment: 'superseded by the generic org-unit route (D80)',
  updateDepartment: 'superseded by the generic org-unit route (D80)',
  deleteDepartment: 'superseded by the generic org-unit route (D80)',
  createTeam: 'superseded by the generic org-unit route (D80)',
  updateTeam: 'superseded by the generic org-unit route (D80)',
  deleteTeam: 'superseded by the generic org-unit route (D80)',
  createProject: 'superseded by the generic org-unit route (D80)',
  updateProject: 'superseded by the generic org-unit route (D80)',
  deleteProject: 'superseded by the generic org-unit route (D80)',
  createApplication: 'superseded by the generic org-unit route (D80)',
  updateApplication: 'superseded by the generic org-unit route (D80)',
  deleteApplication: 'superseded by the generic org-unit route (D80)',
  // The data plane reports these to the control plane; the browser is not a producer.
  reportCatalog: 'the data plane posts the catalog snapshot',
  ingestUsage: 'the data plane ships usage rows',
  streamPolicyBundles: 'the data plane holds the bundle stream',
  // Provisioning and key administration that the SDK/CLI performs.
  listScimUsers: 'directory provisioning is a SCIM client concern',
  getScimUser: 'directory provisioning is a SCIM client concern',
  createScimUser: 'directory provisioning is a SCIM client concern',
  patchScimUser: 'directory provisioning is a SCIM client concern',
  deleteScimUser: 'directory provisioning is a SCIM client concern',
  listScimGroups: 'directory provisioning is a SCIM client concern',
  getScimGroup: 'directory provisioning is a SCIM client concern',
  createScimGroup: 'directory provisioning is a SCIM client concern',
  patchScimGroup: 'directory provisioning is a SCIM client concern',
  deleteScimGroup: 'directory provisioning is a SCIM client concern',
  recompilePolicy: 'an operator action; the console shows the bundle it produced',
  revokeServiceAccount: 'a workload-credential action with no console screen yet',
  listServiceAccountRevocations: 'the revocation list has no console screen yet',
  // Reads whose consolidated route the screen uses instead.
  listBudgetTags: 'the Budgets screen reads the combined /budgets response',
  listBudgetLimits: 'the Budgets screen reads the combined /budgets response',
  listBudgetExceptions: 'the Budgets screen reads the combined /budgets response',
  // The reconciliation surfaces are operator actions; no screen yet.
  listReconciliations: 'invoice reconciliation has no console screen yet',
  readReconciliation: 'invoice reconciliation has no console screen yet',
  runReconciliation: 'an operator money action; the CLI and the route run it',
  acceptReconciliation: 'clearing a freeze needs a named human and has no screen yet',
  // No screen yet.
  listCostCentres: 'the budget tree does not render cost centres',
  createCostCentre: 'the budget tree does not render cost centres',
}

/**
 * The only admin-path string literals api.ts may carry. Both are retired
 * v2 routes kept as data for the explicit `410 gone` diagnostic, never called.
 * Every other admin path must be an `OPERATIONS.*` reference.
 */
const ALLOWED_PATH_LITERALS: Readonly<Record<string, string>> = {
  '/admin/api/admin/registry/groups': 'retired v2 group collection, kept for the 410 diagnostic',
  '/admin/api/admin/registry/groups/{id}': 'retired v2 group item, kept for the 410 diagnostic',
}

/** A spec operation. */
interface SpecOperation {
  readonly operationId: string
  readonly method: string
  readonly path: string
}

const failures: string[] = []

/** Every operation in the OpenAPI document. */
function specOperations(spec: unknown): SpecOperation[] {
  const paths = (spec as { paths?: Record<string, Record<string, { operationId?: string }>> }).paths ?? {}
  const operations: SpecOperation[] = []
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (operation.operationId === undefined) continue
      operations.push({ operationId: operation.operationId, method: method.toUpperCase(), path })
    }
  }
  return operations
}

/** The client source, minus the generated map it is checked against. */
function clientSource(directory: string): string {
  const parts: string[] = []
  for (const entry of readdirSync(directory)) {
    if (entry === 'generated') continue
    const full = join(directory, entry)
    if (statSync(full).isDirectory()) parts.push(clientSource(full))
    else if (/\.(ts|tsx)$/.test(entry)) parts.push(readFileSync(full, 'utf8'))
  }
  return parts.join('\n')
}

const spec = JSON.parse(readFileSync(specPath, 'utf8')) as unknown
const operations = specOperations(spec)
const byKey = new Map(operations.map(operation => [`${operation.method} ${operation.path}`, operation]))
const byId = new Map(operations.map(operation => [operation.operationId, operation]))
const source = clientSource(appSource)
const apiSource = readFileSync(apiSourcePath, 'utf8')

// 1. Every generated operation exists in the spec.
for (const [id, operation] of Object.entries(OPERATIONS)) {
  const found = byKey.get(`${operation.method} ${operation.path}`)
  if (found === undefined) {
    failures.push(`the client calls ${operation.method} ${operation.path} (${id}); the spec has no such operation`)
  } else if (found.operationId !== id) {
    failures.push(`the client names ${operation.method} ${operation.path} "${id}"; the spec calls it "${found.operationId}"`)
  }
}

// 2. Every endpoint a screen names exists in the spec.
const specPaths = new Set(operations.map(operation => operation.path))
for (const screen of SCREENS) {
  for (const endpoint of screen.endpoints) {
    if (!specPaths.has(endpoint)) {
      failures.push(`the ${screen.title} screen names ${endpoint}; the spec has no such path`)
    }
  }
}

// 3. Every admin operation is used by the console or deliberately unexposed.
for (const operation of operations) {
  if (!operation.path.startsWith('/admin/api/admin')) continue
  const used = source.includes(`OPERATIONS.${operation.operationId}`)
  if (used) continue
  if (ALLOWED_UNUSED[operation.operationId] !== undefined) continue
  failures.push(`${operation.method} ${operation.path} (${operation.operationId}) has no console caller and no allowlist entry: add a screen, or record why it has none`)
}

// 4. The allowlist does not outlive the gap.
for (const [id, reason] of Object.entries(ALLOWED_UNUSED)) {
  if (byId.get(id) === undefined) {
    failures.push(`the allowlist names ${id}, which is not in the spec; remove the entry (${reason})`)
  } else if (source.includes(`OPERATIONS.${id}`)) {
    failures.push(`the allowlist names ${id}, but the console now calls it; remove the entry`)
  }
}

/** The balanced-brace end of a function body, so the scan can name its own scope. */
function bodyEnd(source: string, opening: number): number {
  let depth = 0
  for (let index = opening; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return source.length
}

/**
 * the verb is derived from the generated map, so an explicit `method:` in
 * a request options object is exactly the second home the finding removed.
 * Only `request()`'s own implementation may name a method literal.
 */
export function explicitMethodOffences(source: string): string[] {
  const clean = stripComments(source)
  const implementation = clean.lastIndexOf('export async function request<')
  const start = implementation < 0 ? 0 : clean.indexOf('{', clean.indexOf(')', implementation))
  const end = implementation < 0 ? 0 : bodyEnd(clean, start)
  const offences: string[] = []
  for (const match of clean.matchAll(/(?:\{|,)\s*method\s*:/g)) {
    const index = match.index ?? 0
    if (index >= start && index <= end) continue
    const line = clean.slice(0, index).split('\n').length
    offences.push(`api.ts:${String(line)} names a request method; the verb comes from OPERATIONS`)
  }
  return offences
}

/**
 * every shipping call names an operation, so the method follows the spec.
 * A bare path is only the retired-route diagnostic, and it does not live here
 * (the one test that exercises it calls `request(retiredGroupPath())`).
 */
export function rawRequestTargetOffences(source: string): string[] {
  const clean = stripComments(source)
  const offences: string[] = []
  for (const match of clean.matchAll(/\brequest\s*(?:<[^(]*>)?\s*\(\s*([^,\n)]+)/g)) {
    const index = match.index ?? 0
    const lineStart = clean.lastIndexOf('\n', index) + 1
    const line = clean.slice(lineStart, clean.indexOf('\n', index) === -1 ? clean.length : clean.indexOf('\n', index))
    if (line.includes('function request')) continue
    const target = (match[1] ?? '').trim()
    if (target.startsWith('OPERATIONS.')) continue
    if (target.length === 0) continue
    const lineNumber = clean.slice(0, index).split('\n').length
    offences.push(`api.ts:${String(lineNumber)} calls request(${target}); name an OPERATIONS member so the verb comes from the spec`)
  }
  return offences
}

// 5. No raw admin path in api.ts: every call goes through OPERATIONS.*.
const literals = rawAdminPathLiterals(apiSource)
for (const literal of disallowedAdminLiterals(apiSource, Object.keys(ALLOWED_PATH_LITERALS))) {
  failures.push(`api.ts carries the raw admin path '${literal}'; use OPERATIONS.* instead`)
}
for (const literal of Object.keys(ALLOWED_PATH_LITERALS)) {
  if (!literals.includes(literal)) {
    failures.push(`the retired-path allowlist names ${literal}, which api.ts no longer carries; remove the entry`)
  }
}

// 6. The verb comes from the generated map: no explicit method, and every
//    shipping call names an OPERATIONS member rather than a path string.
for (const offence of explicitMethodOffences(apiSource)) failures.push(offence)
for (const offence of rawRequestTargetOffences(apiSource)) failures.push(offence)

// 7. The price publish path is generated from the spec, so drift between the
//    spec and the shipped control route leaves every other gate green while
//    every Publish click 404s. Pin that one seam to the server declaration.
const publish = OPERATIONS['publishPriceCatalog']
const shippedPublishRoute = `route('${publish.method}', '${publish.path.replace(/^\/admin\/api/, '')}')`
if (!readFileSync(controlApiPath, 'utf8').includes(shippedPublishRoute)) {
  failures.push(`the console publishes prices via ${shippedPublishRoute}, which the control plane does not declare`)
}

if (failures.length > 0) {
  console.error('✗ the console contract does not hold:')
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
console.log(`✓ the console contract holds: ${Object.keys(OPERATIONS).length} operations, ${SCREENS.length} screens, ${Object.keys(ALLOWED_UNUSED).length} deliberate omissions, ${Object.keys(ALLOWED_PATH_LITERALS).length} retired-path literals`)
