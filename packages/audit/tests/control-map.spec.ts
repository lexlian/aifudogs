// SPDX-License-Identifier: Apache-2.0
/**
 * Clause-level control binding with a deterministic verdict and a named
 * approver. The sample clauses below are deliberately fake — no regulatory
 * content ships in the repository (G6: a regime is a deployment config artifact).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  CheckpointKeyring,
  ControlMapError,
  Ed25519Signer,
  applyMode,
  compileControlMap,
  controlMapHash,
  generateEd25519KeyPair,
  parseSignedControlMap,
  resolveControl,
  signControlMap,
  verifyChain,
  verifyControlMap,
} from '@aifudogs/gateway-audit'
import type {
  CompiledControlMap,
  ControlFact,
  ControlMapDocument,
  ControlRule,
  SignedControlMap,
} from '@aifudogs/gateway-audit'
import {
  createMemoryErrorSink,
  createRequestScope,
  GatewayRuntime,
  POLICY_DECISION_KEY,
  setControlContext,
} from '@aifudogs/gateway-plugin'
import type { ControlContextFacts, PolicyDecisionRecord } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { auditPlugin } from '../../first-party-plugins/src/index.ts'
import { auditControlMapConfig, defaultConfig } from '../../cli/src/config.ts'
import type { CliConfig } from '../../cli/src/config.ts'
import { event, fixedClock } from './helpers.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures — fake clause ids only
// ─────────────────────────────────────────────────────────────────────────────

const KEYS = generateEd25519KeyPair()
const KID = 'control-test-2026'

function signer(kid = KID): Ed25519Signer {
  return new Ed25519Signer({ privateKey: KEYS.privateKeyPem, kid })
}

function keyring(kid = KID): CheckpointKeyring {
  return new CheckpointKeyring({ keys: [{ kid, publicKey: KEYS.publicKeyPem }] })
}

const RULES: readonly ControlRule[] = [
  {
    rule: 'sample.pii',
    clause: 'SAMPLE-CLAUSE-A',
    requires: { residency: 'eu', modelClass: 'tier-a' },
    verdict: 'VALID',
  },
  {
    rule: 'sample.pii',
    dataClass: 'restricted',
    clause: 'SAMPLE-CLAUSE-A2',
    verdict: 'MANUAL',
  },
  { rule: 'sample.payment', clause: 'SAMPLE-CLAUSE-B', verdict: 'BLOCKED' },
  { rule: 'sample.export', clause: 'SAMPLE-CLAUSE-C', verdict: 'INVALID' },
]

function document(rules: readonly ControlRule[] = RULES, version = 'sample-2026-1'): ControlMapDocument {
  return { version, rules }
}

function signed(rules: readonly ControlRule[] = RULES): SignedControlMap {
  return signControlMap(document(rules), signer())
}

function map(rules: readonly ControlRule[] = RULES): CompiledControlMap {
  return compileControlMap(document(rules))
}

// ─────────────────────────────────────────────────────────────────────────────
// The signed artifact
// ─────────────────────────────────────────────────────────────────────────────

describe('signed control-map artifact', () => {
  it('verifies a map signed by a pinned Ed25519 key', () => {
    const artifact = signed()
    expect(artifact.signature).toMatchObject({ alg: 'Ed25519', kid: KID })
    const result = verifyControlMap(artifact, keyring())
    expect(result.valid).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(result.map?.version).toBe('sample-2026-1')
    expect(result.map?.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses a map changed after signing', () => {
    const artifact = signed()
    const tampered: SignedControlMap = {
      ...artifact,
      document: {
        ...artifact.document,
        rules: [{ ...RULES[0]!, clause: 'SAMPLE-CLAUSE-FORGERY' }, ...RULES.slice(1)],
      },
    }
    const result = verifyControlMap(tampered, keyring())
    expect(result).toMatchObject({ valid: false, reason: 'bad-signature' })
  })

  it('refuses an unsigned map and an unknown kid', () => {
    expect(verifyControlMap({ document: document(), signature: undefined as never }, keyring()).reason).toBe('unsigned')
    expect(verifyControlMap({ ...signed(), signature: { ...signed().signature, alg: 'none' as 'Ed25519' } }, keyring()).reason).toBe('unsigned')
    expect(verifyControlMap(signed(), keyring('some-other-kid')).reason).toBe('unknown-kid')
  })

  it('refuses duplicate and conflicting bindings instead of letting order decide', () => {
    const duplicate = [RULES[2]!, { ...RULES[2]! }]
    expect(() => compileControlMap(document(duplicate))).toThrowError(ControlMapError)
    try {
      compileControlMap(document(duplicate))
    } catch (error) {
      expect((error as ControlMapError).code).toBe('duplicate-rule')
    }
    const conflicting = [RULES[2]!, { ...RULES[2]!, clause: 'SAMPLE-CLAUSE-OTHER' }]
    try {
      compileControlMap(document(conflicting))
    } catch (error) {
      expect((error as ControlMapError).code).toBe('conflicting-rule')
    }
    // A bad map never acquires a signature that would make it look authoritative.
    expect(() => signControlMap(document(conflicting), signer())).toThrowError(ControlMapError)
  })

  it('parses a signed artifact from JSON and rejects a malformed envelope', () => {
    const artifact = signed()
    expect(parseSignedControlMap(JSON.parse(JSON.stringify(artifact)))).toEqual(artifact)
    expect(() => parseSignedControlMap({ document: document() })).toThrowError(ControlMapError)
  })

  it('hashes the document deterministically; a rule change changes the hash', () => {
    expect(controlMapHash(document())).toBe(controlMapHash(document()))
    expect(controlMapHash(document())).not.toBe(controlMapHash(document(RULES.slice(1))))
    expect(controlMapHash(document())).toBe(verifyControlMap(signed(), keyring()).map?.hash)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic resolution
// ─────────────────────────────────────────────────────────────────────────────

describe('deterministic verdict resolution', () => {
  it('maps a rule to a clause deterministically, preferring the data-class binding', () => {
    const compiled = map()
    const specific = { rule: 'sample.pii', dataClass: 'restricted' }
    expect(resolveControl(compiled, specific)).toEqual(resolveControl(compiled, specific))
    expect(resolveControl(compiled, specific)?.clause).toBe('SAMPLE-CLAUSE-A2')
    expect(resolveControl(compiled, { rule: 'sample.pii', dataClass: 'general' })?.clause).toBe('SAMPLE-CLAUSE-A')
  })

  it('records VALID when the declared model class and residency hold', () => {
    const fact = resolveControl(map(), {
      rule: 'sample.pii',
      dataClass: 'general',
      modelClass: 'tier-a',
      residency: 'eu',
    })
    expect(fact).toMatchObject({
      clause: 'SAMPLE-CLAUSE-A',
      verdict: 'VALID',
      version: 'sample-2026-1',
      required: { residency: 'eu', modelClass: 'tier-a' },
    })
    expect(fact?.controlMapHash).toBe(controlMapHash(document()))
    expect(fact).not.toHaveProperty('approver')
  })

  it('records INVALID when a declared requirement is not met', () => {
    const fact = resolveControl(map(), {
      rule: 'sample.pii',
      modelClass: 'tier-a',
      residency: 'us',
    })
    expect(fact).toMatchObject({ verdict: 'INVALID', reason: 'requirement:residency-mismatch' })
  })

  it('records BLOCKED for a blocked rule, and for an unmapped rule', () => {
    expect(resolveControl(map(), { rule: 'sample.payment' })).toMatchObject({
      clause: 'SAMPLE-CLAUSE-B',
      verdict: 'BLOCKED',
    })
    expect(resolveControl(map(), { rule: 'never.heard.of' })).toMatchObject({
      clause: 'UNMAPPED',
      verdict: 'BLOCKED',
      reason: 'control-rule-unmapped',
    })
    // No internal rule at all means there is nothing to bind.
    expect(resolveControl(map(), {})).toBeUndefined()
  })

  it('records MANUAL with a named approver', () => {
    const fact = resolveControl(map(), { rule: 'sample.pii', dataClass: 'restricted', approver: 'alice@example.com' })
    expect(fact).toMatchObject({ verdict: 'MANUAL', approver: 'alice@example.com' })
  })

  it('fails closed as BLOCKED when MANUAL has no named approver', () => {
    for (const approver of [undefined, '', '   ']) {
      const fact = resolveControl(map(), { rule: 'sample.pii', dataClass: 'restricted', approver })
      expect(fact).toMatchObject({ verdict: 'BLOCKED', reason: 'manual-approver-missing' })
      expect(fact).not.toHaveProperty('approver')
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The chained record
// ─────────────────────────────────────────────────────────────────────────────

const controlFact: ControlFact = resolveControl(map(), {
  rule: 'sample.pii',
  modelClass: 'tier-a',
  residency: 'eu',
})!

describe('the control fact in the chained record', () => {
  it('is preserved by applyMode in both modes', () => {
    for (const mode of ['metadata_only', 'full_payload'] as const) {
      const shaped = applyMode(event({ control: controlFact, input: 'secret', output: 'secret too' }), mode)
      expect(shaped.control).toEqual(controlFact)
    }
  })

  it('appears in the record and is covered by the chain hash', () => {
    const chain = new AuditChain({ clock: fixedClock() })
    const record = chain.append(event({ control: controlFact }))
    expect(record.event.control).toEqual(controlFact)
    expect(record.event.control?.controlMapHash).toBe(controlMapHash(document()))
    expect(chain.verify().valid).toBe(true)

    // Changing the map the record claims to have used breaks verification.
    const changed: ControlFact = { ...controlFact, controlMapHash: 'f'.repeat(64) }
    const tampered = [{ ...record, event: { ...record.event, control: changed } }]
    expect(verifyChain(tampered)).toMatchObject({ valid: false, reason: 'record-hash' })
  })

  it('adds no control field when the deployment is unconfigured', () => {
    const chain = new AuditChain({ clock: fixedClock() })
    const record = chain.append(event({ input: 'the prompt' }))
    expect(record.event.control).toBeUndefined()
    expect(record.event.input).toBeUndefined()
    expect(record.event.inputHash).toMatch(/^[0-9a-f]{64}$/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The shipped producer (first-party-plugins)
// ─────────────────────────────────────────────────────────────────────────────

const principal: Principal = { tenant: 'acme', principalId: 'user-1', keyId: 'key-1', roles: [] }

function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'the prompt' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    route: { model: 'mock-chat', provider: 'mock', region: 'eu' },
    ...overrides,
  }
}

async function runProducer(options: {
  controlMap?: CompiledControlMap
  policy?: PolicyDecisionRecord
  context?: ControlContextFacts
} = {}) {
  const chain = new AuditChain({ clock: () => new Date('2026-11-11T00:00:00Z') })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(auditPlugin({ chain, ...(options.controlMap === undefined ? {} : { controlMap: options.controlMap }) }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  if (options.policy !== undefined) handle.scope.setData(POLICY_DECISION_KEY, options.policy)
  if (options.context !== undefined) setControlContext(handle.scope, options.context)
  await runtime.run(handle.scope, request(), ['audit'])
  return chain.records()[0]!
}

describe('control binding in the shipped audit producer', () => {
  it('leaves the record unchanged when no control map is configured', async () => {
    const record = await runProducer({ policy: { allowed: true, rule: 'sample.pii' } })
    expect(record.event.control).toBeUndefined()
    expect(record.event.metadata).toMatchObject({ policyRule: 'sample.pii' })
    expect(record.event.metadata).not.toHaveProperty('control')
  })

  it('chains a control fact derived from the policy rule and data class', async () => {
    const record = await runProducer({
      controlMap: map(),
      policy: { allowed: true, rule: 'sample.pii', dataClass: 'general' },
      // Model class can only come from an explicit control context; residency
      // falls back to the route's region ('eu' in the test request).
      context: { modelClass: 'tier-a' },
    })
    expect(record.event.control).toMatchObject({
      clause: 'SAMPLE-CLAUSE-A',
      verdict: 'VALID',
      controlMapHash: controlMapHash(document()),
    })
  })

  it('records MANUAL only with a named approver from the request scope', async () => {
    const withApprover = await runProducer({
      controlMap: map(),
      policy: { allowed: true, rule: 'sample.pii', dataClass: 'restricted' },
      context: { approver: 'bob@example.com' },
    })
    expect(withApprover.event.control).toMatchObject({ verdict: 'MANUAL', approver: 'bob@example.com' })

    const withoutApprover = await runProducer({
      controlMap: map(),
      policy: { allowed: true, rule: 'sample.pii', dataClass: 'restricted' },
    })
    expect(withoutApprover.event.control).toMatchObject({ verdict: 'BLOCKED', reason: 'manual-approver-missing' })
    expect(withoutApprover.event.control).not.toHaveProperty('approver')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Config resolution (cli) — fail closed, disabled by default
// ─────────────────────────────────────────────────────────────────────────────

function configWith(artifact: unknown, withKeys = true): { config: CliConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'afd-control-map-'))
  const artifactPath = join(dir, 'control-map.json')
  writeFileSync(artifactPath, JSON.stringify(artifact))
  const keyPath = join(dir, 'control-map.pub.pem')
  writeFileSync(keyPath, KEYS.publicKeyPem)
  const config: CliConfig = {
    ...defaultConfig(),
    audit: {
      controlMap: {
        path: artifactPath,
        ...(withKeys ? { verifyKeys: { [KID]: keyPath } } : {}),
      },
    },
  }
  return { config, dir }
}

describe('audit.controlMap config resolution', () => {
  it('is disabled when the section is absent', () => {
    expect(auditControlMapConfig(defaultConfig(), 'config.yaml')).toBeUndefined()
  })

  it('resolves a valid signed artifact into the compiled map', () => {
    const { config, dir } = configWith(signed())
    try {
      const resolved = auditControlMapConfig(config, 'config.yaml')
      expect(resolved?.map.hash).toBe(controlMapHash(document()))
      expect(resolved?.path).toBe(join(dir, 'control-map.json'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a tampered artifact, an unsigned map and a missing trust root', () => {
    const cases: Array<{ artifact: unknown; withKeys?: boolean }> = [
      { artifact: { ...signed(), document: { ...document(), rules: [{ ...RULES[3]!, clause: 'FORGED' }] } } },
      { artifact: { document: document() }, withKeys: false },
      { artifact: signed(), withKeys: false },
    ]
    for (const { artifact, withKeys } of cases) {
      const { config, dir } = configWith(artifact, withKeys)
      try {
        expect(() => auditControlMapConfig(config, 'config.yaml')).toThrow()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})
