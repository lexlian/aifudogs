// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for `verify:canonical-owners`. Each case injects one way a
 * canonical fact can lose its single home; the gate must name it.
 */

import { describe, expect, it } from 'vitest'
import {
  checkOwners,
  importsSymbol,
  type OwnerEntry,
  type SourceFile,
} from './verify-canonical-owners.ts'

const OWNER = 'packages/http/src/usage-record.ts'
const ADAPTER = 'packages/http/src/routes/chat.ts'

function entry(overrides: Partial<OwnerEntry> = {}): OwnerEntry {
  return {
    symbol: 'billingOf',
    owner: OWNER,
    declarationKind: 'function',
    adapters: [{ path: ADAPTER, reason: 'thin route projection' }],
    ...overrides,
  }
}

function file(path: string, content: string): SourceFile {
  return { path, content }
}

const declaration = file(OWNER, 'export function billingOf(facts: BillingFacts): UsagePrice { ... }')
const adapter = file(ADAPTER, `import { billingOf } from '../usage-record.ts'\nconst price = billingOf(facts)`)

describe('a healthy fact', () => {
  it('passes with one declaration in the owner and one listed adapter', () => {
    expect(checkOwners({ entries: [entry()] }, [declaration, adapter])).toEqual([])
  })

  it('does not count a declaration named in a comment', () => {
    const commented = file(ADAPTER, '// export function billingOf()\nconst x = 1')
    expect(checkOwners({ entries: [entry()] }, [declaration, commented])).toEqual([])
  })
})

describe('drifted declarations', () => {
  it('fails on a second declaration in another file', () => {
    const second = file('packages/accounting/src/cost.ts', 'export function billingOf() { return 1 }')
    const problems = checkOwners({ entries: [entry()] }, [declaration, adapter, second])
    expect(problems.some(problem => problem.includes('exactly one declaration, found 2'))).toBe(true)
  })

  it('fails when the only declaration is not in the owner file', () => {
    const moved = file(ADAPTER, 'export function billingOf() { return 1 }')
    const problems = checkOwners({ entries: [entry()] }, [moved])
    expect(problems.some(problem => problem.includes(`declared in ${ADAPTER}, owner is ${OWNER}`))).toBe(true)
  })

  it('fails when the declaration disappeared', () => {
    const problems = checkOwners({ entries: [entry()] }, [adapter])
    expect(problems.some(problem => problem.includes('found 0'))).toBe(true)
  })

  it('recognises const and type declarations as well as functions', () => {
    const asConst = file(OWNER, 'export const billingOf = (facts: BillingFacts) => 1')
    expect(checkOwners({ entries: [entry({ declarationKind: 'const' })] }, [asConst, adapter])).toEqual([])
    const asType = file(OWNER, 'export type billingOf = { skuId: string }')
    expect(checkOwners({ entries: [entry({ declarationKind: 'type' })] }, [asType, adapter])).toEqual([])
  })
})

describe('drifted consumers', () => {
  it('fails when an unlisted file imports the symbol', () => {
    const stranger = file('packages/budget/src/snapshot.ts', `import { billingOf } from '../http/usage-record.ts'`)
    const problems = checkOwners({ entries: [entry()] }, [declaration, adapter, stranger])
    expect(problems.some(problem => problem.includes(`${stranger.path} imports it`))).toBe(true)
  })

  it('treats import type and re-export as consumers', () => {
    expect(importsSymbol('billingOf', `import type { billingOf } from './x.ts'`)).toBe(true)
    expect(importsSymbol('billingOf', `export { billingOf } from './x.ts'`)).toBe(true)
    expect(importsSymbol('billingOf', 'const billingOf = 1')).toBe(false)
  })
})

describe('the manifest itself', () => {
  it('refuses a duplicate symbol', () => {
    const problems = checkOwners({ entries: [entry(), entry()] }, [declaration])
    expect(problems.some(problem => problem.includes('declared more than once'))).toBe(true)
  })

  it('refuses a stale owner or adapter path', () => {
    const problems = checkOwners({ entries: [entry({ owner: 'gone.ts', adapters: [{ path: 'also-gone.ts', reason: 'x' }] })] }, [declaration])
    expect(problems.some(problem => problem.includes('owner file does not exist'))).toBe(true)
    expect(problems.some(problem => problem.includes('adapter file does not exist'))).toBe(true)
  })

  it('refuses an adapter with no rationale', () => {
    const problems = checkOwners({ entries: [entry({ adapters: [{ path: ADAPTER, reason: '' }] })] }, [declaration, adapter])
    expect(problems.some(problem => problem.includes('has no reason'))).toBe(true)
  })

  it('refuses an unknown declaration kind', () => {
    const problems = checkOwners({ entries: [entry({ declarationKind: 'widget' as never })] }, [declaration])
    expect(problems.some(problem => problem.includes('unknown declarationKind'))).toBe(true)
  })
})
