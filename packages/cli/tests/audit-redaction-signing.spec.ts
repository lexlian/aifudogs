// SPDX-License-Identifier: Apache-2.0
/**
 * Composition-root wiring.
 *
 * A seam is not a feature: these tests drive the same path `serve.ts` builds —
 * config resolver -> audit producer -> chain, and config resolver -> SIEM sink
 * -> captured wire request — to prove a configured deployment actually redacts
 * and signs, while an unconfigured one keeps its old bytes and stays unsigned.
 */

import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@aifudogs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuditChain,
  Ed25519Verifier,
  applyMode,
  SIEM_KID_HEADER,
  SIEM_SIGNATURE_HEADER,
  generateEd25519KeyPair,
  verifyBatchSignature,
} from '@aifudogs/gateway-audit'
import { auditPlugin } from '@aifudogs/gateway-first-party-plugins'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import {
  createMemoryErrorSink,
  createRequestScope,
  setAuditResponse,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import { StartupError } from '../src/diagnostics.ts'
import { auditExportConfig, auditRedactionConfig } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'

const SSN = '123-45-6789'
const principal: Principal = { tenant: 'acme', principalId: 'user-1', roles: [] }
const temporary: string[] = []
/** The composition root is a single file; guard its wiring without booting a gateway. */
const serveCode = readFileSync(new URL('../src/serve.ts', import.meta.url), 'utf8')

afterEach(async () => {
  while (temporary.length > 0) await rm(temporary.pop()!, { recursive: true, force: true })
})

async function keyFile(): Promise<{ path: string; publicKeyPem: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'afd-siem-signing-'))
  temporary.push(dir)
  const keys = generateEd25519KeyPair()
  const path = join(dir, 'audit-siem.pem')
  await writeFile(path, keys.privateKeyPem, 'utf8')
  return { path, publicKeyPem: keys.publicKeyPem }
}

function request(): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [{ role: 'user', content: `my ssn is ${SSN}` }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    route: { model: 'mock-chat' },
  }
}

/** Run the audit phase the way the composition root does, with its options. */
async function runProducer(options: { redaction?: ReturnType<typeof auditRedactionConfig> }): Promise<AuditChain> {
  const chain = new AuditChain({ mode: 'full_payload', clock: () => new Date('2026-11-11T00:00:00Z') })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(auditPlugin({ chain, ...(options.redaction === undefined ? {} : { redaction: options.redaction }) }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  setAuditResponse(handle.scope, { hash: 'a'.repeat(64), chars: 4, truncated: false, text: 'done' })
  await runtime.run(handle.scope, request(), ['audit'])
  return chain
}

describe('a configured redaction policy reaches the chain', () => {
  it('redacts before hashing and chains the decision', async () => {
    const config: CliConfig = {
      audit: {
        redaction: {
          version: 'pii-v1',
          rules: [{ kind: 'detector', name: 'ssn', detector: 'ssn' }],
        },
      },
    }
    const policy = auditRedactionConfig(config, '/config')
    expect(policy).toBeDefined()
    const chain = await runProducer({ redaction: policy })
    const record = chain.records()[0]!

    expect(JSON.stringify(chain.records())).not.toContain(SSN)
    expect(record.event.input).not.toContain(SSN)
    expect(record.event.metadata?.redaction).toMatchObject({
      applied: true,
      version: 'pii-v1',
      rules: ['ssn'],
      matches: 1,
      fields: ['input'],
    })
    expect(chain.verify().valid).toBe(true)
  })

  it('keeps byte-identical records when no policy is configured', async () => {
    expect(auditRedactionConfig({}, '/config')).toBeUndefined()
    const chain = await runProducer({})
    const record = chain.records()[0]!
    expect(record.event.input).toContain(SSN)
    expect(record.event.metadata).not.toHaveProperty('redaction')
    // Re-shaping the same event with the modes' no-policy path reproduces the
    // stored event exactly — the producer added no decision and changed no byte.
    const { inputHash: _inputHash, outputHash: _outputHash, ...unshaped } = record.event
    expect(applyMode(unshaped, 'full_payload')).toEqual(record.event)
    expect(chain.verify().valid).toBe(true)
  })

  it('serve.ts resolves the policy once and hands it to the audit producer', () => {
    expect(serveCode).toContain('const redactionPolicy = auditRedactionConfig(config, configPath)')
    expect(serveCode).toContain('...(redactionPolicy === undefined ? {} : { redaction: redactionPolicy })')
  })

  it('refuses a broken policy loudly', () => {
    expect(() => auditRedactionConfig({
      audit: { redaction: { version: 'bad', rules: [{ kind: 'regex', name: 'r', pattern: '[', replacement: '#' }] } },
    }, '/config')).toThrow(StartupError)
    expect(() => auditRedactionConfig({
      audit: { redaction: { version: 'bad', rules: [{ kind: 'detector', name: 'r', detector: 'nope' }] } },
    }, '/config')).toThrow(StartupError)
  })
})

describe('a configured signing key reaches the SIEM wire', () => {
  /** Capture the exact request the configured sink sends. */
  const capture = async (config: CliConfig): Promise<{
    headers: Readonly<Record<string, string>>
    body: string
    records: ReturnType<AuditChain['records']>
  }> => {
    const original = globalThis.fetch
    let captured: { headers: Readonly<Record<string, string>>; body: string; records: ReturnType<AuditChain['records']> } | undefined
    globalThis.fetch = (async (_url: unknown, init: { headers: Record<string, string>; body: string }) => {
      captured = { headers: { ...init.headers }, body: init.body, records: [] }
      return new Response('{}', { status: 200 })
    }) as typeof globalThis.fetch
    try {
      const resolved = auditExportConfig(config, '/config')
      expect(resolved).toBeDefined()
      const chain = new AuditChain({ clock: () => new Date('2026-11-11T00:00:00Z') })
      chain.append({ type: 'inference.request', actor: 'u', action: 'a', input: 'x' })
      chain.append({ type: 'inference.request', actor: 'u', action: 'b', input: 'y' })
      await resolved!.sink.write(chain.records())
      expect(captured).toBeDefined()
      return { ...captured!, records: chain.records() }
    } finally {
      globalThis.fetch = original
    }
  }

  it('emits a signature that verifies against the stored records', async () => {
    const key = await keyFile()
    const sent = await capture({
      audit: { export: { driver: 'loki', url: 'http://loki.test', signingKey: key.path, kid: 'siem-v1' } },
    })
    const verifier = new Ed25519Verifier({ publicKey: key.publicKeyPem, kid: 'siem-v1' })
    expect(sent.headers[SIEM_KID_HEADER]).toBe('siem-v1')
    expect(verifyBatchSignature(sent.records, sent.headers[SIEM_SIGNATURE_HEADER]!, verifier, 'siem-v1')).toBe(true)
  })

  it('injects the same signer into Splunk, Elastic and Loki', async () => {
    const key = await keyFile()
    const verifier = new Ed25519Verifier({ publicKey: key.publicKeyPem, kid: 'siem-v1' })
    const exports = [
      { driver: 'splunk', url: 'http://splunk.test', token: 't', signingKey: key.path, kid: 'siem-v1' },
      { driver: 'elastic', url: 'http://elastic.test', index: 'audit', signingKey: key.path, kid: 'siem-v1' },
      { driver: 'loki', url: 'http://loki.test', signingKey: key.path, kid: 'siem-v1' },
    ] as const
    for (const driverExport of exports) {
      const sent = await capture({ audit: { export: { ...driverExport } } })
      expect(sent.headers[SIEM_KID_HEADER], driverExport.driver).toBe('siem-v1')
      expect(verifyBatchSignature(sent.records, sent.headers[SIEM_SIGNATURE_HEADER]!, verifier, 'siem-v1'), driverExport.driver).toBe(true)
    }
  })

  it('stays unsigned when no key is configured', async () => {
    const sent = await capture({ audit: { export: { driver: 'loki', url: 'http://loki.test' } } })
    expect(sent.headers).not.toHaveProperty(SIEM_SIGNATURE_HEADER)
    expect(sent.headers).not.toHaveProperty(SIEM_KID_HEADER)
  })

  it('serve.ts states the signature posture at startup, signed or unsigned', () => {
    expect(serveCode).toContain("event: 'siem-batch-signature'")
    expect(serveCode).toContain('signed: exportConfig.signer !== undefined')
    expect(serveCode).toContain('no audit.export.signingKey configured; SIEM batches are unsigned')
  })

  it('refuses a signing key on the headerless ndjson driver', async () => {
    const key = await keyFile()
    expect(() => auditExportConfig({
      audit: { export: { driver: 'ndjson', url: 'http://x', signingKey: key.path } },
    }, '/config')).toThrow(StartupError)
  })
})
