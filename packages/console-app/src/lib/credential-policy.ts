// SPDX-License-Identifier: Apache-2.0
import { translate } from './translate.ts'

/**
 * The console credential checklist.
 *
 * The server is the authority; this module only lets the form explain and
 * disable before a round trip. Keep the rules in step with
 * `control/src/credential.ts` (`credentialProblems`).
 */

/** The shortest accepted credential. */
export const MIN_CREDENTIAL_LENGTH = 12
/** The longest accepted credential. */
export const MAX_CREDENTIAL_LENGTH = 32

/** The common credentials the form may not use. */
const COMMON_CREDENTIALS = new Set([
  'password', 'password1', 'password123', 'passw0rd', 'p@ssw0rd',
  '123456', '123456789', '12345678910', 'qwerty', 'qwerty123',
  'letmein', 'welcome', 'welcome1', 'admin', 'admin123', 'administrator',
  'changeme', 'iloveyou', 'abc123', 'monkey', 'dragon', 'football',
])

/** One requirement, shown as a checked or open line in the form. */
export interface CredentialRequirement {
  readonly id: string
  readonly label: string
  readonly ok: boolean
}

/**
 * The checklist for one candidate credential.
 * @param principalId - the signed-in principal.
 * @param credential - the candidate.
 * @returns every requirement, with its current verdict.
 */
export function credentialRequirements(principalId: string, credential: string): readonly CredentialRequirement[] {
  const principal = principalId.trim().toLowerCase()
  return [
    { id: 'length', label: translate('console.lib.credentialPolicy.atLeastNCharacters', { n: MIN_CREDENTIAL_LENGTH }), ok: credential.length >= MIN_CREDENTIAL_LENGTH },
    { id: 'max', label: translate('console.lib.credentialPolicy.atMostNCharacters', { n: MAX_CREDENTIAL_LENGTH }), ok: credential.length <= MAX_CREDENTIAL_LENGTH },
    { id: 'lower', label: translate('console.lib.credentialPolicy.aLowercaseLetter'), ok: /[a-z]/.test(credential) },
    { id: 'upper', label: translate('console.lib.credentialPolicy.anUppercaseLetter'), ok: /[A-Z]/.test(credential) },
    { id: 'digit', label: translate('console.lib.credentialPolicy.aDigit'), ok: /[0-9]/.test(credential) },
    { id: 'symbol', label: translate('console.lib.credentialPolicy.aSymbol'), ok: /[^A-Za-z0-9]/.test(credential) },
    {
      id: 'principal',
      label: translate('console.lib.credentialPolicy.doesNotContainYourPrincipalId'),
      ok: principal.length < 3 || !credential.toLowerCase().includes(principal),
    },
    {
      id: 'common',
      label: translate('console.lib.credentialPolicy.isNotACommonPassword'),
      ok: !COMMON_CREDENTIALS.has(credential.trim().toLowerCase()),
    },
  ]
}

/** Whether every requirement holds. */
export function credentialAccepted(principalId: string, credential: string): boolean {
  return credentialRequirements(principalId, credential).every(requirement => requirement.ok)
}
