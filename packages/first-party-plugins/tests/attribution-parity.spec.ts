// SPDX-License-Identifier: Apache-2.0
/**
 * The audit producer consumes the one attribution projection.
 *
 * The audit record is canonical JSON, so the assertion is on exact bytes. The
 * pre-refactor hand projection is rebuilt here: if the producer adds, drops,
 * renames or re-values an identity key, this test fails even if every other
 * audit test still passes.
 */
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { AuditChain, canonicalJson } from '@aifudogs/gateway-audit'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { GatewayRuntime, createMemoryErrorSink, createRequestScope } from '@aifudogs/gateway-plugin'
import type { Principal } from '@aifudogs/gateway-core'
import { auditPlugin } from '../src/index.ts'

const principal: Principal = {
  tenant: 'acme',
  keyId: 'key-7',
  principalId: 'user-7',
  principalType: 'user',
  credentialFamily: 'oidc',
  attributed: true,
  policyGeneration: 'gen-7',
  path: 'acme/eng/platform',
  roles: ['admin', 'reader'],
}

const clock = () => new Date('2026-11-19T00:00:00Z')

async function run(admitted: Principal = principal): Promise<AuditRecord> {
  const chain = new AuditChain({ mode: 'metadata_only', clock })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(auditPlugin({ chain }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, {
    requestId: 'req-attribution',
    tenant: admitted.tenant,
    principal: admitted,
  })
  await runtime.run(handle.scope, {
    requestId: 'req-attribution',
    model: 'fast-chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
  }, ['audit'])
  await handle.dispose()
  const record = chain.records()[0]
  if (record === undefined) throw new Error('the audit phase appended no record')
  return record
}

/** The six identity keys the audit record declares in metadata. */
const METADATA_KEYS = [
  'principalType', 'keyId', 'credentialFamily', 'attributed', 'policyGeneration', 'principalPath',
] as const

describe('the audit record embeds the full attribution contract', () => {
  it('writes exactly the declared identity keys, byte for byte', async () => {
    const event = (await run()).event
    const metadata = event.metadata as Record<string, unknown>
    expect(event.actor).toBe(principal.principalId)
    expect(event.orgId).toBe(principal.tenant)
    expect(Object.keys(metadata).filter(key => METADATA_KEYS.includes(key as never)).sort())
      .toEqual([...METADATA_KEYS].sort())

    const picked: Record<string, unknown> = { actor: event.actor, orgId: event.orgId }
    for (const key of METADATA_KEYS) picked[key] = metadata[key]

    // The pre-refactor producer projected each of these eight keys by hand.
    const handProjected = {
      actor: principal.principalId ?? principal.keyId ?? principal.tenant,
      orgId: 'acme', // the old producer read scope.tenant (derived from the principal).
      principalType: principal.principalType,
      keyId: principal.keyId,
      credentialFamily: principal.credentialFamily,
      attributed: principal.attributed,
      policyGeneration: principal.policyGeneration,
      principalPath: principal.path,
    }
    expect(canonicalJson(picked)).toBe(canonicalJson(handProjected))
  })

  it('keeps the actor precedence principalId ?? keyId ?? tenant', async () => {
    expect((await run(principal)).event.actor).toBe('user-7')
    expect((await run({ ...principal, principalId: undefined })).event.actor).toBe('key-7')
    expect((await run({ ...principal, principalId: undefined, keyId: undefined })).event.actor)
      .toBe('acme')
  })

  it('carries no roles and no ledger-only alias into the record', async () => {
    const event = (await run()).event
    expect(canonicalJson(event)).not.toContain('roles')
    const metadata = event.metadata as Record<string, unknown>
    expect(metadata).not.toHaveProperty('roles')
    expect(metadata).not.toHaveProperty('path')
    expect(metadata).not.toHaveProperty('principalId')
  })
})
