// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { GatewayAction } from '@aifudogs/gateway-core'
import {
  GATEWAY_OPERATIONS,
  MODEL_OPERATIONS,
  OPERATIONS,
  capabilityFor,
  expandAll,
  grantsOperation,
  isOperation,
  normaliseOperations,
  operationScope,
} from '@aifudogs/gateway-policy'
import type { Action, Operation, OperationGrant } from '@aifudogs/gateway-policy'

/**
 * The operation vocabulary (model groups v2 §3.3, contract §4).
 *
 * The module is loaded at import time: if a derived constant read a later one,
 * the whole suite would fail before its first case with a temporal-dead-zone
 * `ReferenceError`. The first case therefore asserts that both derived
 * constants are readable, which is the regression guard for that ordering.
 */

/** Compile-time: the entitlement vocabulary is a subset of core's action union. */
const operationsAreGatewayActions: readonly GatewayAction[] = OPERATIONS

/** Compile-time: every operation is also a policy rule action (ABAC narrows). */
const operationsArePolicyActions: readonly Action[] = OPERATIONS

describe('the operation catalogue', () => {
  it('loads its derived constants without a temporal-dead-zone error', () => {
    expect(OPERATIONS.length).toBeGreaterThan(0)
    expect(GATEWAY_OPERATIONS.length).toBeGreaterThan(0)
    expect(MODEL_OPERATIONS.length).toBeGreaterThan(0)
    expect(operationsAreGatewayActions).toEqual(OPERATIONS)
    expect(operationsArePolicyActions).toEqual(OPERATIONS)
  })

  it('lists every operation once', () => {
    expect(new Set(OPERATIONS).size).toBe(OPERATIONS.length)
  })

  it('partitions the vocabulary into model and gateway operations', () => {
    expect([...MODEL_OPERATIONS, ...GATEWAY_OPERATIONS].sort()).toEqual([...OPERATIONS].sort())
    for (const operation of GATEWAY_OPERATIONS) expect(MODEL_OPERATIONS).not.toContain(operation)
  })

  it('names the gateway-owned families and no model operation', () => {
    expect(GATEWAY_OPERATIONS).toEqual([
      'files:write',
      'files:read',
      'files:delete',
      'batches:create',
      'batches:read',
      'batches:cancel',
      'fine_tuning:create',
      'fine_tuning:read',
      'fine_tuning:cancel',
    ])
  })

  it('recognises only names in the vocabulary', () => {
    for (const operation of OPERATIONS) expect(isOperation(operation)).toBe(true)
    for (const name of ['', 'chat', 'CHAT:COMPLETE', 'images:upscale', 'All']) {
      expect(isOperation(name)).toBe(false)
    }
  })
})

describe('normaliseOperations', () => {
  it('lower-cases, trims, drops empties and dedupes a named list', () => {
    expect(normaliseOperations([' Chat:Complete ', 'chat:complete', '', '  ']))
      .toEqual(['chat:complete'])
  })

  it('accepts All as the sole meaningful entry', () => {
    expect(normaliseOperations(['All'])).toEqual(['All'])
    expect(normaliseOperations(['All', ''])).toEqual(['All'])
    expect(normaliseOperations(['All', '   '])).toEqual(['All'])
  })

  it('refuses All beside an operation it already implies, in either order', () => {
    expect(() => normaliseOperations(['All', 'chat:complete']))
      .toThrowError(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => normaliseOperations(['chat:complete', 'All']))
      .toThrowError(expect.objectContaining({ code: 'invalid_request' }))
  })

  it('refuses All beside discovery too, because All now implies it', () => {
    expect(() => normaliseOperations(['All', 'models:list']))
      .toThrowError(expect.objectContaining({ code: 'invalid_request' }))
    expect(() => normaliseOperations(['models:list', 'All']))
      .toThrowError(expect.objectContaining({ code: 'invalid_request' }))
  })

  it('keeps All beside a gateway-owned operation it does not imply', () => {
    expect(normaliseOperations(['All', 'files:read', 'batches:create']))
      .toEqual(['All', 'files:read', 'batches:create'])
    expect(normaliseOperations(['files:read', 'All'])).toEqual(['All', 'files:read'])
  })

  it('refuses an operation outside the vocabulary', () => {
    expect(() => normaliseOperations(['images:upscale']))
      .toThrowError(expect.objectContaining({ code: 'invalid_request', details: { operation: 'images:upscale' } }))
  })

  it('returns an empty grant for an empty list', () => {
    expect(normaliseOperations([])).toEqual([])
  })
})

describe('operation scope', () => {
  it('is key-scoped for discovery and the model-less gateway families', () => {
    expect(operationScope('models:list')).toBe('key')
    for (const operation of ['files:write', 'files:read', 'files:delete', 'batches:create', 'batches:read', 'batches:cancel']) {
      expect(operationScope(operation as Operation)).toBe('key')
    }
  })

  it('is pair-scoped for fine-tuning and token counting (Q28)', () => {
    expect(operationScope('fine_tuning:create')).toBe('pair')
    expect(operationScope('fine_tuning:read')).toBe('pair')
    expect(operationScope('fine_tuning:cancel')).toBe('pair')
    expect(operationScope('tokenize:count')).toBe('pair')
    expect(operationScope('chat:complete')).toBe('pair')
  })
})

describe('the capability an operation requires', () => {
  it('maps the design table', () => {
    expect(capabilityFor('chat:complete')).toBe('chat')
    expect(capabilityFor('messages:complete')).toBe('chat')
    expect(capabilityFor('responses:create')).toBe('chat')
    expect(capabilityFor('realtime:connect')).toBe('chat')
    expect(capabilityFor('embeddings:create')).toBe('embedding')
    expect(capabilityFor('rerank:create')).toBe('rerank')
    expect(capabilityFor('images:generate')).toBe('image')
    expect(capabilityFor('images:edit')).toBe('image')
    expect(capabilityFor('audio:speech')).toBe('audio')
    expect(capabilityFor('audio:transcribe')).toBe('audio')
    expect(capabilityFor('audio:translate')).toBe('audio')
    expect(capabilityFor('video:generate')).toBe('video')
    expect(capabilityFor('moderations:create')).toBe('moderation')
  })

  it('requires none for discovery, the gateway families or token counting', () => {
    for (const operation of [
      'models:list',
      'tokenize:count',
      'files:write',
      'files:read',
      'files:delete',
      'batches:create',
      'batches:read',
      'batches:cancel',
      'fine_tuning:create',
      'fine_tuning:read',
      'fine_tuning:cancel',
    ]) {
      expect(capabilityFor(operation as Operation)).toBeUndefined()
    }
  })
})

describe('the All grant', () => {
  it('expands to the pair-scoped, non-gateway operations', () => {
    const expanded = expandAll()
    expect(expanded).toContain('chat:complete')
    expect(expanded).toContain('embeddings:create')
    expect(expanded).toContain('tokenize:count')
  })

  it('implies discovery, and never a gateway operation', () => {
    const expanded = expandAll()
    expect(expanded).toContain('models:list')
    for (const operation of GATEWAY_OPERATIONS) expect(expanded).not.toContain(operation)
    expect(expanded).not.toContain('files:write')
    expect(expanded).not.toContain('batches:create')
    expect(expanded).not.toContain('fine_tuning:create')
  })

  it('is evaluated at request time: a later operation is auto-granted (Q8)', () => {
    const extended = OPERATIONS as Operation[]
    const added = 'images:upscale' as Operation
    expect(expandAll()).not.toContain(added)
    extended.push(added)
    try {
      expect(expandAll()).toContain(added)
      const grant: OperationGrant = ['All']
      expect(grantsOperation(grant, added)).toBe(true)
    } finally {
      extended.pop()
    }
    expect(expandAll()).not.toContain(added)
  })

  it('includes tokenize:count and models:list but no gateway operation', () => {
    expect(grantsOperation(['All'], 'tokenize:count')).toBe(true)
    expect(grantsOperation(['All'], 'models:list')).toBe(true)
    expect(grantsOperation(['All'], 'files:read')).toBe(false)
    expect(grantsOperation(['All'], 'fine_tuning:create')).toBe(false)
  })

  it('honours an explicit gateway operation', () => {
    expect(grantsOperation(['files:write'], 'files:write')).toBe(true)
    expect(grantsOperation(['files:write'], 'files:read')).toBe(false)
  })

  it('grants a named operation beside All, and still expands All', () => {
    const grant: OperationGrant = ['All', 'files:read']
    expect(grantsOperation(grant, 'models:list')).toBe(true)
    expect(grantsOperation(grant, 'files:read')).toBe(true)
    expect(grantsOperation(grant, 'chat:complete')).toBe(true)
    expect(grantsOperation(grant, 'files:write')).toBe(false)
  })
})
