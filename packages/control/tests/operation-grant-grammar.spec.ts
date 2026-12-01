// SPDX-License-Identifier: Apache-2.0
/**
 * the equivalence gate: one operation-grant grammar, three call sites.
 *
 * The canonical grammar now lives in `core`. The three homes this finding
 * removed are exercised as a user would: `policy`'s re-export (the authoring
 * seam `cli/src/config.ts` imports), `identity`'s virtual-key issue path,
 * and the federated `entitlementFromRules` evaluator. On every generated name
 * set the authoring grammar accepts, all three must return the same canonical
 * grant; the federation's `All` must expand through `core`'s `expandAll()`,
 * not a local copy. `config.ts` calls this same policy re-export, so pinning
 * its refusal of `['All','chat:complete']` and a validated-grant → key-record
 * round-trip pins the unchanged authoring behaviour at the seam itself, without
 * pulling the CLI application into a control-plane unit test.
 */

import { describe, expect, it } from 'vitest'
import {
  OPERATIONS,
  expandAll,
  grantsOperation,
  isOperation,
  normaliseOperations,
} from '@aifudogs/gateway-core'
import type { Operation } from '@aifudogs/gateway-core'
import { normaliseOperations as authoringNormaliseOperations } from '@aifudogs/gateway-policy'
import {
  VirtualKeyStore,
  entitlementFromRules,
} from '@aifudogs/gateway-identity'
import type { KeyHasher } from '@aifudogs/gateway-identity'

/** A cheap deterministic hasher: only the entitlement fold is under test. */
const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

const CLAIMS = { attributes: { grp: 'yes' } } as const

/** A matching rule whose operation list is the set under test. */
const ruleOf = (operations: readonly string[]) => ({
  claim: 'grp',
  values: ['yes'],
  operations,
})

/** A tiny reproducible LCG so the generated corpus is stable across runs. */
function generator(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 0x1_0000_0000
  }
}

/** Valid names, casing/spacing variants, and names authoring must refuse. */
const POOL: readonly string[] = [
  ...OPERATIONS,
  'All',
  'all',
  ' ALL ',
  'Chat:Complete',
  ' chat:complete ',
  'FILES:READ',
  'models:LIST',
  'ghost:do',
  'chat',
  '',
  '   ',
]

/** Generate operation-name sets, including duplicates and empty entries. */
function generatedSets(count: number): readonly (readonly string[])[] {
  const next = generator(0xC0FFEE)
  const sets: (readonly string[])[] = []
  for (let index = 0; index < count; index += 1) {
    const size = Math.floor(next() * 7)
    const names: string[] = []
    for (let slot = 0; slot < size; slot += 1) names.push(POOL[Math.floor(next() * POOL.length)]!)
    sets.push(names)
  }
  return sets
}

/**
 * The authoring-valid subset, defined from the vocabulary and `expandAll()`
 * directly rather than by calling `normaliseOperations` (which would make the
 * property tautological). Every name is in the vocabulary or is `All`, and
 * `All` may not sit beside an operation it already implies.
 */
function isAuthoringValid(names: readonly string[]): boolean {
  const folded = names.map(name => name.trim().toLowerCase()).filter(name => name.length > 0)
  const hasAll = folded.includes('all')
  const named = folded.filter(name => name !== 'all')
  if (named.some(name => !isOperation(name))) return false
  if (hasAll && named.some(name => expandAll().includes(name as Operation))) return false
  return true
}

describe('one operation-grant grammar across all three homes', () => {
  it('gives identical canonical grants for generated authoring-valid name sets', async () => {
    const store = new VirtualKeyStore({ hasher })
    // The generated corpus plus the two interesting hand-built cases: `All`
    // beside a gateway verb (legal) and beside discovery (not authoring-valid).
    const sets = [...generatedSets(400), ['all', 'files:read'], [' All ', 'batches:create']]
    const valid = sets.filter(isAuthoringValid)
    expect(valid.length).toBeGreaterThan(20)

    for (const [index, names] of valid.entries()) {
      const expected = normaliseOperations(names)
      // Home 1 — policy's re-export, the seam CLI authoring imports.
      expect(authoringNormaliseOperations(names), `authoring home, set ${index}`).toEqual([...expected])
      // Home 2 — the identity virtual-key issue path, through the real store.
      const issued = await store.issue({ name: `k${index}`, orgId: 'acme', operations: names })
      expect(issued.record.operations ?? [], `key issue home, set ${index}`).toEqual([...expected])
      // Home 3 — the federated evaluator's additive union.
      const granted = entitlementFromRules(CLAIMS, [ruleOf(names)])
      expect(granted?.operations ?? [], `federated home, set ${index}`).toEqual([...expected])
    }
  })

  it('expands a federated All through the core vocabulary, never a local copy', () => {
    const grant = entitlementFromRules(CLAIMS, [ruleOf(['all'])])?.operations ?? []
    expect(grant).toEqual(['All'])
    const covered = OPERATIONS.filter(operation => grantsOperation(grant, operation))
    expect(new Set(covered)).toEqual(new Set(expandAll()))

    // A named gateway verb rides beside All without widening it.
    const mixed = entitlementFromRules(CLAIMS, [ruleOf(['ALL', 'files:read'])])?.operations ?? []
    expect(mixed).toEqual(['All', 'files:read'])
    const mixedCovered = OPERATIONS.filter(operation => grantsOperation(mixed, operation))
    expect(new Set(mixedCovered)).toEqual(new Set([...expandAll(), 'files:read' as Operation]))
  })

  it('keeps the config authoring seam’s refusal of All beside an implied operation', () => {
    // config.ts imports normaliseOperations from @aifudogs/gateway-policy; the
    // re-export must forward core's exact function, so authoring cannot pick up
    // a second grammar. No edit to the reserved config.ts was needed.
    expect(authoringNormaliseOperations).toBe(normaliseOperations)
    expect(() => authoringNormaliseOperations(['All', 'chat:complete']))
      .toThrowError(expect.objectContaining({ code: 'invalid_request', details: { operation: 'chat:complete' } }))
  })

  it('carries an authoring-validated grant into a key record unchanged', async () => {
    const authored = authoringNormaliseOperations(['ALL', 'files:read'])
    expect(authored).toEqual(['All', 'files:read'])
    const issued = await new VirtualKeyStore({ hasher }).issue({
      name: 'authored',
      orgId: 'acme',
      operations: authored,
    })
    expect(issued.record.operations).toEqual(['All', 'files:read'])
    expect(grantsOperation(issued.record.operations as readonly Operation[], 'chat:complete')).toBe(true)
    expect(grantsOperation(issued.record.operations as readonly Operation[], 'files:read')).toBe(true)
  })
})
