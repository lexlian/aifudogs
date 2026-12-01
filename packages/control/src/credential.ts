// SPDX-License-Identifier: Apache-2.0
/**
 * Console credentials (self-service change).
 *
 * A signed-in principal may set a local credential for the console sign-in
 * card. The control plane stores only an Argon2id hash and its salt — the same
 * primitive virtual keys use — so a database read cannot recover a credential.
 * The configured `controlPlane.login.credential` remains the initial
 * credential; once a row exists for a principal it takes precedence.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import { Argon2idHasher, constantTimeEqualHex } from '@aifudogs/gateway-identity'
import type { KeyHasher } from '@aifudogs/gateway-identity'
import type { StoredCredential, TenantScope } from './store.ts'

/** The shortest accepted credential. */
export const CREDENTIAL_MIN_LENGTH = 12
/** The longest accepted credential. */
export const CREDENTIAL_MAX_LENGTH = 32

/**
 * The common credentials the form may not use.
 *
 * A deliberately small list: it catches the passwords an operator types when
 * the rule is "something long enough", not a substitute for a breached-password
 * feed.
 */
const COMMON_CREDENTIALS: ReadonlySet<string> = new Set([
  'password', 'password1', 'password123', 'passw0rd', 'p@ssw0rd',
  '123456', '123456789', '12345678910', 'qwerty', 'qwerty123',
  'letmein', 'welcome', 'welcome1', 'admin', 'admin123', 'administrator',
  'changeme', 'iloveyou', 'abc123', 'monkey', 'dragon', 'football',
])

/**
 * The reasons a credential is not acceptable.
 *
 * The first problem is what the API returns; the console renders the whole
 * list as a checklist. The rules are the same on both sides, so a disabled
 * submit and a server refusal cannot disagree about the basics.
 * @param principalId - the principal the credential belongs to.
 * @param credential - the candidate credential.
 * @returns the problems, in a stable order; empty when acceptable.
 */
export function credentialProblems(principalId: string, credential: string): string[] {
  const problems: string[] = []
  if (credential.length < CREDENTIAL_MIN_LENGTH) {
    problems.push(`The credential must be at least ${String(CREDENTIAL_MIN_LENGTH)} characters.`)
  }
  if (credential.length > CREDENTIAL_MAX_LENGTH) {
    problems.push(`The credential must be at most ${String(CREDENTIAL_MAX_LENGTH)} characters.`)
  }
  if (!/[a-z]/.test(credential)) problems.push('Add a lowercase letter.')
  if (!/[A-Z]/.test(credential)) problems.push('Add an uppercase letter.')
  if (!/[0-9]/.test(credential)) problems.push('Add a digit.')
  if (!/[^A-Za-z0-9]/.test(credential)) problems.push('Add a symbol.')
  const principal = principalId.trim().toLowerCase()
  if (principal.length >= 3 && credential.toLowerCase().includes(principal)) {
    problems.push('Do not include your principal id in the credential.')
  }
  if (COMMON_CREDENTIALS.has(credential.trim().toLowerCase())) {
    problems.push('Choose a less common credential.')
  }
  return problems
}

/** What the change form shows about the caller's stored credential. */
export interface CredentialStatus {
  readonly hasCredential: boolean
  readonly updatedAt?: string
}

/** The store operations a credential needs. */
export interface CredentialStore {
  getUserCredential(scope: TenantScope, principalId: string): Promise<StoredCredential | undefined>
  saveUserCredential(scope: TenantScope, principalId: string, credential: StoredCredential): Promise<void>
}

/** The sign-in verdict for a stored credential. */
export type CredentialVerdict = 'match' | 'mismatch' | 'absent'

/** Hash, verify and rotate one principal's console credential. */
export class UserCredentialService {
  private readonly store: CredentialStore
  private readonly hasher: KeyHasher
  private readonly now: () => Date

  constructor(
    store: CredentialStore,
    hasher: KeyHasher = new Argon2idHasher(),
    now: () => Date = () => new Date(),
  ) {
    this.store = store
    this.hasher = hasher
    this.now = now
  }

  /**
   * Whether the principal has a stored credential.
   * @param scope - the tenant.
   * @param principalId - the principal.
   * @returns the status and, when present, the last change instant.
   */
  async status(scope: TenantScope, principalId: string): Promise<CredentialStatus> {
    const record = await this.store.getUserCredential(scope, principalId)
    return record === undefined
      ? { hasCredential: false }
      : { hasCredential: true, updatedAt: record.updatedAt }
  }

  /**
   * Set a new credential, replacing an earlier one.
   * @param scope - the tenant.
   * @param principalId - the principal.
   * @param credential - the plaintext credential; never stored.
   * @returns the new status.
   * @throws {GatewayError} when the credential fails the strength policy.
   */
  async change(scope: TenantScope, principalId: string, credential: string): Promise<CredentialStatus> {
    const problems = credentialProblems(principalId, credential)
    if (problems.length > 0) throw new GatewayError('invalid_request', problems[0]!)
    const salt = this.hasher.salt()
    const hash = await this.hasher.derive(credential, salt)
    const updatedAt = this.now().toISOString()
    await this.store.saveUserCredential(scope, principalId, { hash, salt, updatedAt })
    return { hasCredential: true, updatedAt }
  }

  /**
   * Verify a presented credential without changing it.
   * @param scope - the tenant.
   * @param principalId - the principal.
   * @param credential - the presented plaintext.
   * @returns `absent` when no credential is stored, otherwise `match`/`mismatch`.
   */
  async verify(scope: TenantScope, principalId: string, credential: string): Promise<CredentialVerdict> {
    const record = await this.store.getUserCredential(scope, principalId)
    if (record === undefined) return 'absent'
    const derived = await this.hasher.derive(credential, record.salt)
    return constantTimeEqualHex(derived, record.hash) ? 'match' : 'mismatch'
  }
}
