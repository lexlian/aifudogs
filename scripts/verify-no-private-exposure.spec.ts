// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for the private-exposure gate.
 *
 * The exposure gate is the one gate whose failure mode is invisible: a gate
 * that never fires reports a clean tree forever, and the leak it was written
 * to catch reaches every clone. So each exposure class gets a synthetic tree
 * that must fail, and the shipped tree must pass (a
 * gate nobody has seen fail may be a no-op).
 *
 * The checker is a pure function of a set of facts, so the proofs here feed it
 * a synthetic tree. Nothing in this spec touches the disk or the network.
 */

import { describe, expect, it } from 'vitest'
import {
  addressVerdict,
  ALLOWLIST,
  checkAllowlist,
  checkExposure,
  collectFacts,
  isPrivateFile,
  PRIVATE_NETWORK_BASES,
  type ExposureFacts,
} from './verify-no-private-exposure.ts'

/** A tree with nothing in it, so each proof adds exactly one violation. */
function factsWith(files: Record<string, string>, tracked: readonly string[] = []): ExposureFacts {
  const map = new Map<string, string>(Object.entries(files))
  return { files: map, tracked: [...tracked], gitAvailable: true }
}

/** A synthetic absolute home path — the shape the gate must refuse. */
const HOME_PATH = '/Users/somebody/aifudogs/config.yaml'
/** A synthetic provider key — the shape the gate must refuse. */
const PROVIDER_KEY = 'sk-cp-0000000000000000000000000000000000'
/** A synthetic private host — the shape the gate must refuse. */
const PRIVATE_HOST = '10.0.0.11'

describe('the shipped tree', () => {
  it('carries no private exposure', () => {
    expect(checkExposure(collectFacts())).toEqual([])
  })

  it('reads a real tree', () => {
    const facts = collectFacts()
    expect(facts.gitAvailable).toBe(true)
    expect(facts.tracked.length).toBeGreaterThan(100)
    expect(facts.files.size).toBeGreaterThan(100)
  })

  it('names only files that exist in the allowlist', () => {
    const tracked = new Set(collectFacts().tracked)
    for (const entry of ALLOWLIST) {
      expect(tracked.has(entry.file), `${entry.file} is allowlisted but not tracked`).toBe(true)
    }
  })

  it('has no dead allowlist entry', () => {
    // An entry that excuses nothing is a permanent hole: it reads as a
    // deliberate decision, so nobody revisits it, and it silently widens the
    // class it covers for that file.
    expect(checkAllowlist(collectFacts())).toEqual([])
  })
})

describe('the path class', () => {
  it('fails on an absolute home path', () => {
    const violations = checkExposure(factsWith({ 'config/app.yaml': `host: ${HOME_PATH}\n` }))
    expect(violations.some(violation => violation.includes('absolute macOS home path'))).toBe(true)
  })

  it('fails on a Linux or a Windows home path', () => {
    const linux = checkExposure(factsWith({ 'config/app.yaml': 'host: /home/somebody/app\n' }))
    expect(linux.some(violation => violation.includes('absolute Linux home path'))).toBe(true)
    const windows = checkExposure(factsWith({ 'config/app.yaml': 'host: C:\\Users\\somebody\\app\n' }))
    expect(windows.some(violation => violation.includes('absolute Windows home path'))).toBe(true)
  })

  it('fails on a home-relative project path', () => {
    const violations = checkExposure(factsWith({ 'config/app.yaml': 'path: ~/workspace/aifudogs/config.yaml\n' }))
    expect(violations.some(violation => violation.includes('home-relative project path'))).toBe(true)
  })

  it('does not mistake a dotfile convention or a route segment for a home path', () => {
    expect(checkExposure(factsWith({ 'config/app.yaml': 'path: ~/.claude/skills\n' }))).toEqual([])
    expect(checkExposure(factsWith({ 'config/app.yaml': 'route: /scim/Users/ghost\n' }))).toEqual([])
  })

  it('fails on a link into a private GitHub organisation', () => {
    const repo = checkExposure(
      factsWith({ 'vendor/README.md': 'see https://github.com/deepseek-harness/cosmokit\n' }),
    )
    expect(repo.some(violation => violation.includes('private GitHub organisation'))).toBe(true)
    const bare = checkExposure(factsWith({ 'vendor/README.md': 'see https://github.com/deepseek-harness\n' }))
    expect(bare.some(violation => violation.includes('private GitHub organisation'))).toBe(true)
  })

  it('accepts a public GitHub organisation and a longer name that starts with a private one', () => {
    expect(
      checkExposure(
        factsWith({ 'vendor/README.md': 'see https://github.com/deepseek-ai/deepseek-harness\n' }),
      ),
    ).toEqual([])
    expect(
      checkExposure(
        factsWith({ 'vendor/README.md': 'see https://github.com/deepseek-harness-x/cosmokit\n' }),
      ),
    ).toEqual([])
  })
})

describe('the share class', () => {
  it('fails on a private shared-conversation link', () => {
    const violations = checkExposure(factsWith({ 'notes.md': 'see https://chatgpt.com/share/abc123\n' }))
    expect(violations.some(violation => violation.includes('private shared-conversation link'))).toBe(true)
  })
})

describe('the credential class', () => {
  it('fails on a provider key', () => {
    const violations = checkExposure(factsWith({ 'notes.md': `key: ${PROVIDER_KEY}\n` }))
    expect(violations.some(violation => violation.includes('provider API key'))).toBe(true)
  })

  it('fails on a private-key block and on a token', () => {
    const key = checkExposure(factsWith({ 'id.pem': '-----BEGIN RSA PRIVATE KEY-----\n' }))
    expect(key.some(violation => violation.includes('private-key block'))).toBe(true)
    const token = checkExposure(factsWith({ 'notes.md': 'token: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n' }))
    expect(token.some(violation => violation.includes('GitHub personal-access token'))).toBe(true)
  })
})

describe('the address class', () => {
  it('fails on a private host', () => {
    const violations = checkExposure(factsWith({ 'deploy/upstream.conf': `server ${PRIVATE_HOST}:8080;\n` }))
    expect(violations.some(violation => violation.includes('address outside the published ranges'))).toBe(true)
  })

  it('fails on a public address', () => {
    const violations = checkExposure(factsWith({ 'deploy/upstream.conf': 'server 8.8.8.8:8080;\n' }))
    expect(violations.some(violation => violation.includes('address outside the published ranges'))).toBe(true)
  })

  it('accepts loopback, the documentation ranges and the reserved blocks', () => {
    for (const literal of ['127.0.0.1', '0.0.0.0', '192.0.2.11', '198.51.100.7', '203.0.113.9', '169.254.169.254']) {
      expect(addressVerdict(literal, 'config/app.yaml'), literal).toBe('allowed')
    }
  })

  it('accepts an RFC 1918 base written as a range, but not a host in it', () => {
    for (const base of PRIVATE_NETWORK_BASES) {
      expect(addressVerdict(base, 'config/app.yaml'), base).toBe('allowed')
    }
    expect(addressVerdict('10.0.0.1', 'config/app.yaml')).toBe('violation')
    expect(addressVerdict('172.16.4.9', 'config/app.yaml')).toBe('violation')
    expect(addressVerdict('192.168.1.10', 'config/app.yaml')).toBe('violation')
  })

  it('does not read a malformed literal as an address', () => {
    expect(addressVerdict('999.1.1.1', 'config/app.yaml')).toBe('not-an-address')
    expect(addressVerdict('1.2.3.256', 'config/app.yaml')).toBe('not-an-address')
  })

  it('does not read an RFC section reference as an address', () => {
    expect(checkExposure(factsWith({ 'docs/spec.md': 'see RFC 7644 §3.4.2.2 for the rule\n' }))).toEqual([])
  })
})

describe('the private-file class', () => {
  it('fails when operator material is tracked', () => {
    expect(isPrivateFile('.env')).toBe(true)
    expect(isPrivateFile('config/local/keys/prod/config-bundle-signing.pem')).toBe(true)
    expect(isPrivateFile('config/local/registry.yaml')).toBe(true)
    expect(isPrivateFile('packages/http/src/index.ts')).toBe(false)

    const violations = checkExposure(factsWith({}, ['config/local/registry.yaml']))
    expect(violations.some(violation => violation.includes('operator material'))).toBe(true)
  })
})

describe('the allowlist', () => {
  it('does not excuse a shape outside the class it excuses', () => {
    // The server spec is allowlisted for the credential class; an address in
    // it is still a finding.
    const violations = checkExposure(factsWith({ 'packages/http/tests/server.spec.ts': `server ${PRIVATE_HOST};\n` }))
    expect(violations.some(violation => violation.includes('address outside the published ranges'))).toBe(true)
  })

  it('excuses a private host only in a file scoped to private ranges', () => {
    const scoped = checkExposure(factsWith({ 'packages/identity/src/cidr.ts': `host: ${PRIVATE_HOST}\n` }))
    expect(scoped).toEqual([])
  })

  it('refuses to prove anything when git cannot answer', () => {
    const violations = checkExposure({ files: new Map(), tracked: [], gitAvailable: false })
    expect(violations.some(violation => violation.includes('cannot prove anything'))).toBe(true)
  })

  it('reports an entry that excuses nothing', () => {
    // A synthetic entry for a file with no shape of that class: the detector
    // has to fire, or the shipped-tree assertion is a no-op.
    const dead = {
      file: 'docs/architecture.md',
      group: 'credential' as const,
      reason: 'a synthetic dead entry for the proof',
    }
    const findings = checkAllowlist(
      factsWith({ 'docs/architecture.md': '# nothing to see here\n' }),
      [dead],
    )
    expect(findings.some(finding => finding.includes('the entry is dead'))).toBe(true)
  })

  it('keeps an entry that still excuses something', () => {
    const live = {
      file: 'docs/architecture.md',
      group: 'credential' as const,
      reason: 'a synthetic live entry for the proof',
    }
    const findings = checkAllowlist(
      factsWith({ 'docs/architecture.md': 'key: AKIAIOSFODNN7EXAMPLE\n' }),
      [live],
    )
    expect(findings).toEqual([])
  })
})
