// SPDX-License-Identifier: Apache-2.0
/**
 * The cli → llm-adapter edge, made visible.
 *
 * A relative import into a sibling package's built `lib/` bypasses the
 * workspace package graph entirely: no manifest declaration, no dependency
 * gate, and a build-order change can break the live `llm/stream` path silently.
 * These scans fail any such import in cli source and pin the replacement:
 * the package specifier plus a declared `workspace:*` dependency.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : (entry.name.endsWith('.ts') ? [path] : [])
  })
}

/** Strip block/line comments so a documented path is not counted as code. */
function codeOf(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** Any relative specifier that reaches a sibling package's built output. */
const CROSS_PACKAGE_LIB = /(?:from|import)\s*\(?\s*['"](\.[^'"]*\/lib\/[^'"]*)['"]/g

describe('the cli → llm-adapter package edge', () => {
  it('has no cross-package relative lib/ import in cli source', () => {
    const offenders = sourceFiles(srcDir).flatMap((path) => {
      return [...codeOf(path).matchAll(CROSS_PACKAGE_LIB)]
        .map(match => `${path.split('/').pop()}: ${match[1]}`)
    })
    expect(offenders).toEqual([])
  })

  it('imports the llm bridge by package specifier', () => {
    const serve = codeOf(join(srcDir, 'serve.ts'))
    expect(serve).toContain("from '@aifudogs/gateway-llm-adapter'")
  })

  it('declares the llm-adapter workspace dependency', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(manifest.dependencies?.['@aifudogs/gateway-llm-adapter']).toBe('workspace:*')
  })

  it('fails on a relative lib/ import (the scan can fail)', () => {
    const drifted = "import { GatewayLlmAdapter } from '../../llm-adapter/lib/index.js'\n"
    expect([...drifted.matchAll(CROSS_PACKAGE_LIB)].map(match => match[1]))
      .toEqual(['../../llm-adapter/lib/index.js'])
  })
})
