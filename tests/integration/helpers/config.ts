// SPDX-License-Identifier: Apache-2.0
/**
 * Six-key config helpers for the integration suites.
 *
 * `gateway.config.yaml` is a strict six-key document (`bootstrap`,
 * `deploymentConfig`, `accessPolicy`, `budget`, `modelRegistry`,
 * `priceCatalog`). A suite that starts the real CLI writes the nested shape
 * here instead of repeating the section layout, so a schema move lands in one
 * place rather than in every fixture.
 *
 * The helpers are deliberately thin: they fill only the two required facts
 * (`bootstrap.instanceId` and `deploymentConfig`) and otherwise write exactly
 * what the caller passes. A fixture must not hide the field under test.
 */

import { writeFile } from 'node:fs/promises'

/** Render a scalar as a YAML value. JSON strings are valid YAML quoted scalars. */
function scalar(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  throw new Error(`unsupported YAML scalar: ${typeof value}`)
}

/** Render one mapping or sequence body at the given indentation. */
function render(value: unknown, indent: number, lines: string[]): void {
  const pad = ' '.repeat(indent)
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (entry !== null && typeof entry === 'object') {
        lines.push(`${pad}-`)
        render(entry, indent + 2, lines)
      } else {
        lines.push(`${pad}- ${scalar(entry)}`)
      }
    }
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child === undefined) continue
      if (child !== null && typeof child === 'object' && Object.keys(child).length > 0) {
        lines.push(`${pad}${key}:`)
        render(child, indent + 2, lines)
      } else if (Array.isArray(child) && child.length === 0) {
        lines.push(`${pad}${key}: []`)
      } else if (child !== null && typeof child === 'object') {
        lines.push(`${pad}${key}: {}`)
      } else {
        lines.push(`${pad}${key}: ${scalar(child)}`)
      }
    }
    return
  }
  lines.push(`${pad}${scalar(value)}`)
}

/**
 * Serialise a document as YAML.
 *
 * A local emitter keeps the helper inside the test tree: `js-yaml` is the
 * CLI's dependency, not the root workspace's, and the fixtures only need
 * mappings, sequences and scalars.
 * @param document - the six-key document.
 * @returns the YAML text.
 */
function sixKeyYaml(document: Record<string, unknown>): string {
  const lines: string[] = []
  render(document, 0, lines)
  return `${lines.join('\n')}\n`
}

/** The sections a caller may set; every key is a top-level six-key section. */
export interface SixKeyConfigInput {
  readonly bootstrap: Record<string, unknown>
  readonly deploymentConfig?: Record<string, unknown>
  readonly accessPolicy?: Record<string, unknown>
  readonly budget?: Record<string, unknown>
  readonly modelRegistry?: Record<string, unknown>
  readonly priceCatalog?: Record<string, unknown>
}

/**
 * Build a complete six-key document.
 *
 * The three optional descriptors default to the shipped values, so a fixture
 * only states the facts it exercises. `accessPolicy.org` defaults to `acme`,
 * the tenant almost every integration fixture uses; a suite that seeds another
 * org must pass it explicitly.
 * @param input - the bootstrap section and any section overrides.
 * @returns the document, ready to serialise.
 */
export function sixKeyConfig(input: SixKeyConfigInput): Record<string, unknown> {
  return {
    bootstrap: {
      version: '0.0.1',
      deployEnv: 'prod',
      instanceId: 'integration-data-plane',
      host: '127.0.0.1',
      port: 0,
      ...input.bootstrap,
    },
    deploymentConfig: input.deploymentConfig ?? {},
    accessPolicy: input.accessPolicy ?? { authority: 'control-db', org: 'acme' },
    budget: input.budget ?? { authority: 'control-db' },
    modelRegistry: input.modelRegistry ?? { authority: 'control-db', seed: 'registry.yaml' },
    priceCatalog: input.priceCatalog ?? { authority: 'report' },
  }
}

/**
 * Serialise and write a six-key document.
 * @param path - the `gateway.config.yaml` path.
 * @param document - the document from {@link sixKeyConfig}, or a bespoke one.
 */
export async function writeSixKeyConfig(
  path: string,
  document: Record<string, unknown>,
): Promise<void> {
  await writeFile(path, sixKeyYaml(document), 'utf8')
}
