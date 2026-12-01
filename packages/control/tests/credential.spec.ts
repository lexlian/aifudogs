// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { Argon2idHasher } from '@aifudogs/gateway-identity'
import { UserCredentialService, credentialProblems } from '@aifudogs/gateway-control'
import type { CredentialStore } from '@aifudogs/gateway-control'
import type { StoredCredential, TenantScope } from '../src/store.ts'

const scope: TenantScope = { orgId: 'acme' }
const fast = new Argon2idHasher({ memorySize: 1_024, iterations: 1, parallelism: 1, hashLength: 32 })

/** A store that holds one tenant's credentials in memory. */
class MemoryCredentialStore implements CredentialStore {
  readonly rows = new Map<string, StoredCredential>()

  async getUserCredential(_scope: TenantScope, principalId: string): Promise<StoredCredential | undefined> {
    return this.rows.get(principalId)
  }

  async saveUserCredential(_scope: TenantScope, principalId: string, credential: StoredCredential): Promise<void> {
    this.rows.set(principalId, credential)
  }
}

describe('the console credential policy', () => {
  it('accepts a long mixed credential that is not the principal', () => {
    expect(credentialProblems('bootstrap', 'Correct-Horse-9!')).toEqual([])
  })

  it('names every missing class and refuses a common password', () => {
    expect(credentialProblems('bootstrap', 'short')).toEqual(expect.arrayContaining([
      'The credential must be at least 12 characters.',
      'Add an uppercase letter.',
      'Add a digit.',
      'Add a symbol.',
    ]))
    expect(credentialProblems('bootstrap', 'p@ssw0rd')).toContain('Choose a less common credential.')
    expect(credentialProblems('bootstrap', 'Aa1!xxxx')).toContain('The credential must be at least 12 characters.')
    expect(credentialProblems('bootstrap', `Aa1!${'x'.repeat(29)}`)).toContain('The credential must be at most 32 characters.')
    expect(credentialProblems('alex', 'Alex-Credential-9!')).toContain('Do not include your principal id in the credential.')
  })
})

describe('the user credential service', () => {
  it('stores only a hash and verifies the plaintext against it', async () => {
    const store = new MemoryCredentialStore()
    const service = new UserCredentialService(store, fast)
    const status = await service.change(scope, 'alex', 'Correct-Horse-9!')
    expect(status.hasCredential).toBe(true)

    const stored = store.rows.get('alex')
    expect(stored?.hash).not.toContain('Correct-Horse-9!')
    expect(stored?.salt).toHaveLength(32)
    expect(await service.verify(scope, 'alex', 'Correct-Horse-9!')).toBe('match')
    expect(await service.verify(scope, 'alex', 'Wrong-Horse-9!')).toBe('mismatch')
    expect(await service.verify(scope, 'unknown', 'Correct-Horse-9!')).toBe('absent')
  })

  it('refuses to store a credential that fails the policy', async () => {
    const service = new UserCredentialService(new MemoryCredentialStore(), fast)
    await expect(service.change(scope, 'alex', 'password')).rejects.toThrow(/12 characters/)
  })
})
