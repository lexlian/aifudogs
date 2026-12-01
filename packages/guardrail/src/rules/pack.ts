// SPDX-License-Identifier: Apache-2.0
/**
 * The shipped Layer-1 detector pack — **data, not code**.
 *
 * Every rule is a `RuleSpec`; the engine is `engine.ts`, the compiler is
 * `compile.ts`, and the structural checks these rules name live in `checks.ts`.
 * A deployment extends this pack through `guardrail.rules.file` without
 * touching the repository.
 *
 * `examples` is the rule's own corpus: `verify:rules` proves every declared
 * match fires this rule and every ignore does not. A new detector without a
 * negative sample is a detector nobody has measured.
 *
 * A 银行卡 is covered by `pii.credit-card`: UnionPay and the commercial banks
 * issue 16–19 digit numbers with a Luhn check digit. A separate rule would
 * report the same span twice, so the Luhn rule is the CN card rule (D-C06-7).
 */

import { compileRulePack } from './compile.ts'
import type { RuleSpec } from './compile.ts'
import type { GuardrailRule } from './engine.ts'

/** The rules this build ships. */
export const DEFAULT_RULE_PACK: readonly RuleSpec[] = [
  // ── PII ──────────────────────────────────────────────────────────────────
  {
    id: 'pii.email',
    category: 'pii',
    description: 'An email address.',
    pattern: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}',
    examples: { matches: ['alice@example.com'], ignores: ['not-an-email'] },
  },
  {
    id: 'pii.credit-card',
    category: 'pii',
    description: 'A card number that passes Luhn.',
    pattern: '\\b\\d(?:[ -]?\\d){12,18}\\b',
    checks: ['luhn'],
    examples: { matches: ['4111 1111 1111 1111'], ignores: ['4111 1111 1111 1112'] },
  },
  {
    id: 'pii.ssn',
    category: 'pii',
    description: 'A US Social Security number in the issued ranges.',
    pattern: '\\b\\d{3}-\\d{2}-\\d{4}\\b',
    checks: ['ssn-ranges'],
    examples: { matches: ['123-45-6789'], ignores: ['000-45-6789'] },
  },
  {
    id: 'pii.phone',
    category: 'pii',
    description: 'An E.164 international phone number.',
    pattern: '\\+\\d{8,15}\\b',
    examples: { matches: ['+14155550123'], ignores: ['14155550123'] },
  },
  {
    id: 'pii.phone-nanp',
    category: 'pii',
    description: 'A North American phone number.',
    pattern: '\\b\\(?\\d{3}\\)?[ -]\\d{3}[ -]\\d{4}\\b',
    examples: { matches: ['(415) 555-0123'], ignores: ['415.555.0123'] },
  },
  {
    id: 'pii.iban',
    category: 'pii',
    description: 'An IBAN.',
    pattern: '\\b[A-Z]{2}\\d{2}[A-Z0-9]{5,30}\\b',
    checks: ['iban-shape'],
    examples: { matches: ['GB82WEST12345698765432'], ignores: ['GB82ABCDEFG'] },
  },
  {
    id: 'pii.ipv4',
    category: 'pii',
    description: 'An IPv4 address.',
    pattern: '\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b',
    checks: ['ipv4-octets'],
    examples: { matches: ['10.0.0.1'], ignores: ['999.1.1.1'] },
  },

  // ── CN identifiers (D-C06-7) ─────────────────────────────────────────────
  {
    id: 'pii.cn-id-card',
    category: 'pii',
    description: 'A 居民身份证号码 that passes the GB 11643 check.',
    pattern: '\\b\\d{17}[\\dXx]\\b',
    checks: ['cn-id-mod11'],
    examples: { matches: ['11010519491231002X'], ignores: ['110105194912310021'] },
  },
  {
    id: 'pii.cn-mobile',
    category: 'pii',
    description: 'A mainland China mobile number.',
    pattern: '\\b1[3-9]\\d{9}\\b',
    examples: { matches: ['13800138000'], ignores: ['12800138000'] },
  },
  {
    id: 'pii.cn-uscc',
    category: 'pii',
    description: 'A 统一社会信用代码 that passes the GB 32100 check.',
    pattern: '\\b[0-9A-HJ-NPQRTUWXY]{2}\\d{6}[0-9A-HJ-NPQRTUWXY]{10}\\b',
    checks: ['gb32100'],
    examples: { matches: ['91350100M000100Y43'], ignores: ['91350100M000100Y44'] },
  },

  // ── Secrets ──────────────────────────────────────────────────────────────
  {
    id: 'secret.aws-access-key',
    category: 'secret',
    description: 'An AWS access key id.',
    pattern: '\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b',
    examples: { matches: ['AKIAIOSFODNN7EXAMPLE'], ignores: ['AKIAIOSFODNN7EXAMPL'] },
  },
  {
    id: 'secret.aws-secret',
    category: 'secret',
    description: 'An AWS secret access key, in an assignment.',
    pattern: '\\baws_secret_access_key\\b\\s*[:=]\\s*["\']?[A-Za-z0-9/+=]{40}["\']?',
    flags: 'i',
    examples: {
      matches: ['aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"'],
      ignores: ['aws_secret_access_key = "short"'],
    },
  },
  {
    id: 'secret.github-token',
    category: 'secret',
    description: 'A GitHub token.',
    pattern: '\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\\b',
    examples: {
      matches: ['ghp_012345678901234567890123456789012345'],
      ignores: ['ghp_short'],
    },
  },
  {
    id: 'secret.openai-key',
    category: 'secret',
    description: 'An `sk-` style secret key (OpenAI, Anthropic, and compatible).',
    pattern: '\\bsk-[A-Za-z0-9_-]{20,}\\b',
    examples: { matches: ['sk-abcdefghijklmnopqrst'], ignores: ['sk-short'] },
  },
  {
    id: 'secret.google-api-key',
    category: 'secret',
    description: 'A Google API key.',
    pattern: '\\bAIza[0-9A-Za-z_-]{35}\\b',
    examples: {
      matches: ['AIzaSyA12345678901234567890123456789012'],
      ignores: ['AIza-too-short'],
    },
  },
  {
    id: 'secret.slack-token',
    category: 'secret',
    description: 'A Slack token.',
    pattern: '\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b',
    examples: { matches: ['xoxb-1234567890'], ignores: ['xoxb-short'] },
  },
  {
    id: 'secret.jwt',
    category: 'secret',
    description: 'A JSON Web Token.',
    pattern: '\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b',
    examples: {
      matches: ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
      ignores: ['eyJhbGci.short.token'],
    },
  },
  {
    id: 'secret.private-key',
    category: 'secret',
    description: 'A private-key block header.',
    pattern: '-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----',
    examples: { matches: ['-----BEGIN RSA PRIVATE KEY-----'], ignores: ['-----BEGIN PUBLIC KEY-----'] },
  },
  {
    id: 'secret.generic-assignment',
    category: 'secret',
    description: 'A long value assigned to an api-key, secret, token, or password field.',
    pattern: '\\b(?:api[_-]?key|secret|token|password)\\b\\s*[:=]\\s*["\']([A-Za-z0-9_\\-./+=]{16,})["\']',
    flags: 'i',
    checks: ['has-digit-and-letter'],
    examples: {
      matches: ['password = "abcdefghijklmnop1"'],
      ignores: ['password = "abcdefghijklmnop"'],
    },
  },
]

/**
 * The compiled shipped pack.
 *
 * A fresh array each call, because a caller may extend it per deployment
 * (`[...defaultRules(), ...extra]`) and must not mutate the shipped set.
 * @returns the compiled rules.
 */
export function defaultRules(): readonly GuardrailRule[] {
  return compileRulePack(DEFAULT_RULE_PACK, { subject: 'the built-in rule pack' })
}
