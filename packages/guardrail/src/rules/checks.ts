// SPDX-License-Identifier: Apache-2.0
/**
 * The named structural checks a declarative rule can ask for.
 *
 * A syntactic match is not a hit. A 16-digit number is only a card when it
 * passes Luhn; an SSN-shaped string is only an SSN when its ranges are real.
 * Those checks stay **code** even though the patterns are data: a rule pack can
 * name a check, but it can never supply a function. That is the boundary that
 * makes an operator-supplied pack safe to accept.
 *
 * The names are the public contract of the pack — renaming one is a breaking
 * change for every deployment's rule file, so they are documented in 06.
 */

/** A check a pack may name. */
export type GuardrailCheckName =
  | 'luhn'
  | 'ssn-ranges'
  | 'ipv4-octets'
  | 'iban-shape'
  | 'cn-id-mod11'
  | 'gb32100'
  | 'has-digit-and-letter'

/**
 * The Luhn checksum, which separates a card number from any 16 digits.
 * @param value - the candidate, possibly containing spaces or dashes.
 * @returns whether it passes Luhn.
 */
export function luhn(value: string): boolean {
  const digits = value.replace(/\D/g, '')
  if (digits.length < 13 || digits.length > 19) return false
  let sum = 0
  let double = false
  for (let index = digits.length - 1; index >= 0; index--) {
    let digit = digits.charCodeAt(index) - 48
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

/** The SSN ranges the SSA never issues: 000, 666, 900–999, and the all-zero groups. */
export function isSsn(value: string): boolean {
  const [area, group, serial] = value.split('-')
  if (area === undefined || group === undefined || serial === undefined) return false
  if (area === '000' || area === '666' || area.startsWith('9')) return false
  return group !== '00' && serial !== '0000'
}

/** Whether every dotted part is a real IPv4 octet. */
export function isIpv4(value: string): boolean {
  return value.split('.').every((part) => {
    if (part.length > 3) return false
    const octet = Number(part)
    return Number.isInteger(octet) && octet >= 0 && octet <= 255
  })
}

/** The structural check an IBAN has to pass: 15–34 characters, digits after the country code. */
export function isIban(value: string): boolean {
  return value.length >= 15 && value.length <= 34 && /\d/.test(value.slice(4))
}

/** The GB 11643 weights for the 18-character resident identity number. */
const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const

/** The GB 11643 check characters, indexed by `sum % 11`. */
const CN_ID_CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'] as const

/**
 * Whether an 18-character string is a valid 居民身份证号码 (GB 11643).
 *
 * A syntax match alone is not an identifier: the last character is an
 * ISO 7064 MOD 11-2 check digit, and the date segment must be a real date.
 * Without both checks the pattern fires on any 18 digits, which is the
 * false-positive rate that makes an operator disable the control.
 * @param value - the candidate.
 * @returns whether the check character and the date segment agree.
 */
export function isCnId(value: string): boolean {
  if (!/^\d{17}[\dXx]$/.test(value)) return false
  const year = Number(value.slice(6, 10))
  const month = Number(value.slice(10, 12))
  const day = Number(value.slice(12, 14))
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false
  let sum = 0
  for (let index = 0; index < 17; index++) {
    sum += Number(value[index]) * CN_ID_WEIGHTS[index]!
  }
  return CN_ID_CHECK[sum % 11] === value[17]!.toUpperCase()
}

/** The GB 32100 character set for a 统一社会信用代码. */
const USCC_ALPHABET = '0123456789ABCDEFGHJKLMNPQRTUWXY'

/** The GB 32100 weights for the 18-character code. */
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28] as const

/**
 * Whether an 18-character string is a valid 统一社会信用代码 (GB 32100).
 * @param value - the candidate.
 * @returns whether the check character agrees.
 */
export function isUscc(value: string): boolean {
  if (value.length !== 18) return false
  let sum = 0
  for (let index = 0; index < 17; index++) {
    const position = USCC_ALPHABET.indexOf(value[index]!.toUpperCase())
    if (position < 0) return false
    sum += position * USCC_WEIGHTS[index]!
  }
  const check = USCC_ALPHABET[(31 - (sum % 31)) % 31]
  return check === value[17]!.toUpperCase()
}

/** A long assigned value that mixes letters and digits, i.e. looks generated. */
export function hasDigitAndLetter(value: string): boolean {
  return /\d/.test(value) && /[A-Za-z]/.test(value)
}

/** The registry a pack's `checks` names resolve through. */
export const GUARDRAIL_CHECKS: Readonly<Record<GuardrailCheckName, (value: string) => boolean>> = {
  luhn,
  'ssn-ranges': isSsn,
  'ipv4-octets': isIpv4,
  'iban-shape': isIban,
  'cn-id-mod11': isCnId,
  'gb32100': isUscc,
  'has-digit-and-letter': hasDigitAndLetter,
}

/** Whether a value names a check this build implements. */
export function isGuardrailCheckName(value: unknown): value is GuardrailCheckName {
  return typeof value === 'string' && Object.hasOwn(GUARDRAIL_CHECKS, value)
}
