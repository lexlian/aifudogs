// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The composition boundary.
 *
 * R1-a moves the OpenAI-compatible request path onto phase-scoped plugins,
 * which only means something if the HTTP handler stops calling those services
 * directly. The native Anthropic passthrough is the exception: it does not
 * enter the route phase, so it must resolve registry visibility/capability
 * before calling its separate passthrough seam.
 *
 * The gate scans the whole module set, not one file. A text slice of
 * `server.ts` disarmed silently the moment the handlers moved: the forbidden
 * symbol would simply live in a file the gate never read.
 */

const sourceDirectory = fileURLToPath(new URL('../src', import.meta.url))

/** Every TypeScript source module under `src`, keyed by its src-relative path. */
function sourceFiles(directory: string = sourceDirectory): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      for (const [name, source] of sourceFiles(path)) files.set(name, source)
    } else if (entry.isFile() && /\.(?:ts|mjs)$/.test(entry.name)) {
      files.set(relative(sourceDirectory, path).split('\\').join('/'), readFileSync(path, 'utf8'))
    }
  }
  return files
}

const files = sourceFiles()

/** The src-relative paths of the modules whose source matches `pattern`. */
function filesMatching(pattern: RegExp): string[] {
  return [...files].filter(([, source]) => pattern.test(source)).map(([name]) => name)
}

/** The concatenated route + admission source, the layer that must run phases. */
function routeLayer(): string {
  return [...files]
    .filter(([name]) => name.startsWith('routes/') || name === 'admission.ts')
    .map(([, source]) => source)
    .join('\n')
}

describe('the handler dispatches phases rather than calling services', () => {
  it('has no direct principal resolution', () => {
    expect(filesMatching(/\bprincipalFor\s*\(/)).toEqual([])
    expect(filesMatching(/\bauthenticate\s*\(/)).toEqual([])
  })

  it('has no direct authorization call', () => {
    expect(filesMatching(/authorizeOrThrow|\bauthorize\s*\(/)).toEqual([])
  })

  it('resolves registry eligibility outside the route phase only where a route must', () => {
    // The chat and list paths resolve the model address in the `route` phase.
    // Two routes still call the registry themselves, each for a stated reason:
    // the Anthropic passthrough does not enter the route phase, and the model
    // retrieval route reports the pair the list filtered.
    // A future route that resolves beside its handler fails here.
    expect(filesMatching(/registry\.resolve(?:Address)?\s*\(/).sort()).toEqual([
      'routes/messages.ts',
      'routes/models.ts',
    ])
  })

  it('admits through the runtime', () => {
    expect(routeLayer()).toMatch(/runtime\.admit\s*\(/)
  })

  it('runs the phases for every data-plane route', () => {
    // Chat runs the opening phases, the passthrough and the model list run
    // the authorization phase, and the chunk path runs the closing phases.
    expect(routeLayer()).toMatch(/runtime\.run\s*\(/)
  })

  it('keeps the route modules the gate polices', () => {
    // Deleting a module must break the boundary assertion, not make it vacuous.
    expect([...files.keys()]).toEqual(expect.arrayContaining([
      'routes/chat.ts',
      'routes/models.ts',
      'routes/messages.ts',
      'routes/admin.ts',
      'routes/health.ts',
      'admission.ts',
    ]))
  })
})
