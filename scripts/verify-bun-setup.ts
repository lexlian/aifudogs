// SPDX-License-Identifier: Apache-2.0
/**
 * The Bun runner guardrail gate (bun-runner-adoption Phase 0).
 *
 * pnpm remains the package manager and Node remains the script executor;
 * in this phase Bun is only a process launcher. This gate proves those
 * guardrails hold before any runner swap is attempted:
 *
 * - no `bun.lock` / `bun.lockb` crept into the tree;
 * - `pnpm-lock.yaml` is byte-for-byte the committed one;
 * - the installed Bun matches the `.bun-version` pin;
 * - `bun run` is a launcher — the script body still starts with `node`;
 * - `node` and `pnpm` are both resolvable.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** Run a command from the repo root and return its stdout. Throws on failure. */
function capture(command: string, args: readonly string[]): string {
  return execFileSync(command, [...args], { cwd: root, encoding: 'utf8' })
}

/** Fail with a clear ✓/✗ message. */
function fail(message: string): never {
  console.error(`✗ ${message}`)
  process.exit(1)
}

/** sha256 of a utf8 string, as hex. */
function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

// pnpm owns the lockfile: no Bun lockfile may exist.
for (const lock of ['bun.lock', 'bun.lockb']) {
  if (existsSync(join(root, lock))) fail(`${lock} exists — pnpm must own the lockfile`)
}

// The working-tree lockfile is byte-for-byte the committed one. Compute the
// expected bytes from git rather than hard-coding a hash, so a legitimate
// lockfile update does not turn this gate into a stale constant.
const committed = capture('git', ['show', 'HEAD:pnpm-lock.yaml'])
const working = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')
if (sha256(working) !== sha256(committed)) {
  fail('pnpm-lock.yaml differs from HEAD — the lockfile must not drift')
}

// The installed Bun matches the pin.
const version = capture('bun', ['--version']).trim()
const pin = readFileSync(join(root, '.bun-version'), 'utf8').trim()
if (version !== pin) fail(`Bun ${version} does not match the .bun-version pin ${pin}`)

// `bun run` is a launcher only: its script body still starts with `node`.
// Probe a gate that is PERMANENTLY on Node — verify:cordis-boundary is a pure
// static check and must never be converted to the Bun runtime (Phase 2
// converted verify:docs to `bun scripts/verify-docs.ts`, so it can no longer
// serve as this proof). Bun echoes the launched command to stderr while the
// gate writes its ✓ line to stdout, so read both streams.
const probeScript = 'verify:cordis-boundary'
const probeBody = 'node scripts/verify-cordis-import-boundary.ts'
const probe = spawnSync('bun', ['run', '--no-install', probeScript], { cwd: root, encoding: 'utf8' })
if (probe.error) fail(`could not start bun: ${probe.error.message}`)
if (probe.status !== 0) {
  fail(`bun run --no-install ${probeScript} failed (exit ${probe.status}): ${probe.stderr.trim()}`)
}
const probeOutput = `${probe.stdout}${probe.stderr}`
if (!probeOutput.includes(probeBody)) {
  fail(`bun run did not launch ${probeScript} via \`${probeBody}\``)
}

// node and pnpm are both resolvable.
for (const command of ['node', 'pnpm']) {
  try {
    capture(command, ['-v'])
  } catch {
    fail(`${command} is not resolvable on PATH`)
  }
}

console.log(`✓ bun runner guardrails hold (pin ${version}, pnpm owns the lockfile, node executes scripts).`)
