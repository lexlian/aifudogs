// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for `verify:release-asset`.
 *
 * The gate is the answer to a shipped defect: the first published 0.1.0 asset
 * was flattened to the tarball root, so the bundle's own
 * `new URL('../package.json', import.meta.url)` resolved outside the tarball
 * and every command died with `Cannot find module '../package.json'`. A gate
 * nobody has seen fail may be a no-op, so the broken layout is built here and
 * the gate must refuse it.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkNpmStage,
  checkStagedTree,
  checkTarballEntries,
  mapFiles,
  parseSums,
} from './verify-release-asset.ts'
import { SEED_CONFIG_FILES } from './staged-config.mjs'

const workspaces: string[] = []

afterEach(() => {
  while (workspaces.length > 0) rmSync(workspaces.pop()!, { recursive: true, force: true })
})

/** A temporary directory the suite removes. */
function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aifudogs-asset-gate-'))
  workspaces.push(directory)
  return directory
}

/** Write a file, creating its directory. */
function write(path: string, text = 'x'): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

/** A tree with the layout the asset must ship. */
function goodTree(version = '0.1.0'): string {
  const tree = workspace()
  write(join(tree, 'package.json'), JSON.stringify({
    name: 'aifudogs',
    version,
    bin: { aifudogs: './dist/aifudogs.mjs' },
    files: ['dist', 'console', 'config'],
  }))
  write(join(tree, 'dist', 'aifudogs.mjs'))
  write(join(tree, 'console', 'index.html'))
  write(join(tree, 'dist', 'sbom.cdx.json'))
  // The deployment travels with the package: the published one-liner has
  // code and nothing to run it with otherwise.
  for (const file of SEED_CONFIG_FILES) write(join(tree, 'config', file))
  write(join(tree, 'LICENSE'))
  write(join(tree, 'NOTICE'))
  write(join(tree, 'README.md'))
  write(join(tree, 'README.zh.md'))
  return tree
}

describe('the staged-tree check', () => {
  it('accepts the package-root layout', () => {
    expect(checkStagedTree({ treeDir: goodTree(), version: '0.1.0', expectSbom: true })).toEqual([])
  })

  it('refuses the flattened layout the first 0.1.0 asset shipped', () => {
    // The bundle at the tree root: `../package.json` resolves outside the
    // tarball, so every command dies with "Cannot find module".
    const tree = workspace()
    write(join(tree, 'aifudogs.mjs'))
    write(join(tree, 'console', 'index.html'))
    write(join(tree, 'LICENSE'))
    write(join(tree, 'NOTICE'))
    write(join(tree, 'README.md'))
    write(join(tree, 'README.zh.md'))
    const problems = checkStagedTree({ treeDir: tree, version: '0.1.0', expectSbom: false })
    expect(problems.join('\n')).toContain('flattens the bundle to the package root')
    expect(problems.join('\n')).toContain('no package.json')
  })

  it('refuses a tree whose manifest disagrees with the repository', () => {
    const problems = checkStagedTree({ treeDir: goodTree('0.1.1'), version: '0.1.0', expectSbom: true })
    expect(problems.join('\n')).toContain('the repository says 0.1.0')
  })

  it('refuses a tree whose bin does not point at the bundle', () => {
    const tree = goodTree()
    write(join(tree, 'package.json'), JSON.stringify({
      name: 'aifudogs',
      version: '0.1.0',
      bin: { aifudogs: './aifudogs.mjs' },
    }))
    const problems = checkStagedTree({ treeDir: tree, version: '0.1.0', expectSbom: true })
    expect(problems.join('\n')).toContain('bin.aifudogs')
  })

  it('refuses a tree with no console', () => {
    const tree = goodTree()
    rmSync(join(tree, 'console'), { recursive: true, force: true })
    const problems = checkStagedTree({ treeDir: tree, version: '0.1.0', expectSbom: true })
    expect(problems.join('\n')).toContain('no console/index.html')
  })

  it('refuses a tree that carries no deployment', () => {
    // The published one-liner's failure: the tarball had code and no
    // `config/`, so `aifudogs serve` refused for want of an identity.
    const tree = goodTree()
    rmSync(join(tree, 'config'), { recursive: true, force: true })
    const problems = checkStagedTree({ treeDir: tree, version: '0.1.0', expectSbom: true })
    for (const file of SEED_CONFIG_FILES) {
      expect(problems.join('\n')).toContain(`no config/${file}`)
    }
  })

  it('refuses a tree whose manifest would drop the deployment', () => {
    // A tree that carries `config/` but whose manifest does not list it is a
    // tree npm drops on publish.
    const tree = goodTree()
    write(join(tree, 'package.json'), JSON.stringify({
      name: 'aifudogs',
      version: '0.1.0',
      bin: { aifudogs: './dist/aifudogs.mjs' },
      files: ['dist', 'console'],
    }))
    const problems = checkStagedTree({ treeDir: tree, version: '0.1.0', expectSbom: true })
    expect(problems.join('\n')).toContain('files list does not name config')
  })

  it('refuses a tree that dropped the SBOM the build produced', () => {
    const tree = goodTree()
    rmSync(join(tree, 'dist', 'sbom.cdx.json'), { force: true })
    const problems = checkStagedTree({ treeDir: tree, version: '0.1.0', expectSbom: true })
    expect(problems.join('\n')).toContain('sbom.cdx.json')
  })

  it('refuses a tree that ships source maps', () => {
    const tree = goodTree()
    write(join(tree, 'dist', 'aifudogs.mjs.map'))
    const problems = checkStagedTree({ treeDir: tree, version: '0.1.0', expectSbom: true })
    expect(problems.join('\n')).toContain('source map')
  })

  it('finds the maps it ships', () => {
    const tree = goodTree()
    write(join(tree, 'dist', 'aifudogs.mjs.map'))
    write(join(tree, 'console', 'assets', 'index.css.map'))
    expect(mapFiles(tree).sort()).toEqual([
      join('console', 'assets', 'index.css.map'),
      join('dist', 'aifudogs.mjs.map'),
    ])
  })
})

describe('the tarball check', () => {
  const name = 'aifudogs-0.1.0-node26'

  it('accepts one top-level directory holding the package', () => {
    const entries = [
      `${name}/`,
      `${name}/package.json`,
      `${name}/dist/aifudogs.mjs`,
      `${name}/console/index.html`,
      ...SEED_CONFIG_FILES.map(file => `${name}/config/${file}`),
    ]
    expect(checkTarballEntries(entries, name)).toEqual([])
  })

  it('refuses a tarball that carries no deployment', () => {
    // The published one-liner's failure: code, console, no `config/`.
    const entries = [
      `${name}/`,
      `${name}/package.json`,
      `${name}/dist/aifudogs.mjs`,
      `${name}/console/index.html`,
    ]
    const problems = checkTarballEntries(entries, name)
    for (const file of SEED_CONFIG_FILES) {
      expect(problems.join('\n')).toContain(`${name}/config/${file}`)
    }
  })

  it('refuses a tarball that scatters its files', () => {
    const entries = ['aifudogs.mjs', 'console/index.html', 'LICENSE']
    const problems = checkTarballEntries(entries, name)
    expect(problems.join('\n')).toContain('exactly one')
  })

  it('refuses the flattened bundle inside a named directory', () => {
    const entries = [`${name}/aifudogs.mjs`, `${name}/console/index.html`]
    const problems = checkTarballEntries(entries, name)
    expect(problems.join('\n')).toContain('flattens the bundle')
  })
})

describe('the npm publish tree check', () => {
  /** A staged npm tree that satisfies the published contract. */
  function goodNpmTree(version = '0.1.0'): string {
    const tree = workspace()
    write(join(tree, 'package.json'), JSON.stringify({
      name: 'aifudogs',
      version,
      bin: { aifudogs: './dist/aifudogs.mjs' },
      files: ['dist', 'console', 'config'],
    }))
    write(join(tree, 'dist', 'aifudogs.mjs'))
    for (const file of SEED_CONFIG_FILES) write(join(tree, 'config', file))
    return tree
  }

  it('accepts a tree that carries the deployment', () => {
    expect(checkNpmStage(goodNpmTree(), '0.1.0')).toEqual([])
  })

  it('refuses a tree that carries no deployment', () => {
    const tree = goodNpmTree()
    rmSync(join(tree, 'config'), { recursive: true, force: true })
    const problems = checkNpmStage(tree, '0.1.0')
    for (const file of SEED_CONFIG_FILES) {
      expect(problems.join('\n')).toContain(`no config/${file}`)
    }
  })

  it('refuses a tree whose manifest would drop the deployment', () => {
    const tree = goodNpmTree()
    write(join(tree, 'package.json'), JSON.stringify({
      name: 'aifudogs',
      version: '0.1.0',
      bin: { aifudogs: './dist/aifudogs.mjs' },
      files: ['dist', 'console'],
    }))
    expect(checkNpmStage(tree, '0.1.0').join('\n')).toContain('files list does not name config')
  })

  it('refuses a tree whose version disagrees with the repository', () => {
    expect(checkNpmStage(goodNpmTree('0.1.1'), '0.1.0').join('\n')).toContain('the repository says 0.1.0')
  })
})

describe('the checksum file', () => {
  it('reads the digest of the tarball', () => {
    const digest = 'a'.repeat(64)
    const sums = parseSums(`${digest}  aifudogs-0.1.0-node26.tar.gz\n`)
    expect(sums.get('aifudogs-0.1.0-node26.tar.gz')).toBe(digest)
  })

  it('reads the binary marker form too', () => {
    const digest = 'b'.repeat(64)
    const sums = parseSums(`${digest} *aifudogs-0.1.0-node26.tar.gz\n`)
    expect(sums.get('aifudogs-0.1.0-node26.tar.gz')).toBe(digest)
  })

  it('ignores a line that is not a checksum', () => {
    expect(parseSums('# a comment\nnot a checksum\n').size).toBe(0)
  })
})
