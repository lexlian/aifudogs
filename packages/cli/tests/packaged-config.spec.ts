// SPDX-License-Identifier: Apache-2.0
/**
 * The packaged deployment answers a bare command.
 *
 * The published npm tarball carried code and no deployment, so
 * `npm install -g aifudogs && aifudogs serve` refused for want of an identity
 * (`no credential family`) — a refusal, not a crash, which is why the README's
 * one-liner was broken in plain sight.
 *
 * The fix has two halves and each needs its own proof:
 *
 *   - the **package** carries the deployment (`config/gateway.config.yaml` and
 *     the `config/registry.yaml` it points at) — the release-asset gate and
 *     the boot suite own that half;
 *   - the **CLI** finds it — the working directory first, the package second.
 *     This file owns that half.
 *
 * The rule that matters: the operator's deployment always wins. A working
 * directory with a `config/gateway.config.yaml` is the operator's, and a named
 * `--config` that does not exist is a missing file, never a silent fallback to
 * the package.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_CONFIG_PATH,
  loadConfig,
  packagedConfigCandidates,
  resolveDefaultConfigPath,
} from '../src/config.ts'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const drop of cleanup.splice(0)) await drop()
})

/** A temporary directory that is removed when the test ends. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-packaged-config-'))
  cleanup.push(async () => { await rm(directory, { recursive: true, force: true }) })
  return directory
}

describe('the packaged deployment', () => {
  it('is found beside the bundle and beside a source checkout', () => {
    const candidates = packagedConfigCandidates()
    expect(candidates.length).toBe(2)
    for (const candidate of candidates) {
      // Every candidate is absolute: a global install has no repository to be
      // relative to.
      expect(candidate.startsWith('/')).toBe(true)
      expect(candidate.endsWith(DEFAULT_CONFIG_PATH)).toBe(true)
    }
    // One of them is this repository's own configuration — the source layout
    // candidate — so the source checkout resolves too.
    expect(candidates.some(candidate => existsSync(candidate))).toBe(true)
  })

  it('answers a command whose working directory has no configuration', async () => {
    const empty = await workspace()
    const resolved = resolveDefaultConfigPath(empty)
    expect(resolved).not.toBe(join(empty, DEFAULT_CONFIG_PATH))
    expect(existsSync(resolved)).toBe(true)
    expect(packagedConfigCandidates()).toContain(resolved)
  })

  it('yields to the configuration the working directory carries', async () => {
    const directory = await workspace()
    await mkdir(join(directory, 'config'), { recursive: true })
    const local = join(directory, DEFAULT_CONFIG_PATH)
    await writeFile(local, [
      'bootstrap:',
      '  instanceId: operator',
      'deploymentConfig: {}',
      '',
    ].join('\n'))
    expect(resolveDefaultConfigPath(directory)).toBe(local)
  })

  it('is read by a bare load, and named paths never fall back', async () => {
    const directory = await workspace()
    // A bare load takes the working directory's configuration when it has
    // one, and the packaged one when it does not — never anything else.
    const bare = loadConfig()
    expect(bare.found).toBe(true)
    expect(existsSync(bare.path)).toBe(true)
    expect([resolve(process.cwd(), DEFAULT_CONFIG_PATH), ...packagedConfigCandidates()]).toContain(bare.path)

    // A named path is read exactly as named: a missing file is a missing
    // file, and the package does not paper over it.
    const missing = loadConfig(join(directory, 'absent.yaml'))
    expect(missing.found).toBe(false)
  })
})
