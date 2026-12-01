// SPDX-License-Identifier: Apache-2.0
/**
 * The regex profile a detector pattern must satisfy.
 *
 * The engine's guarantee is that a scan is **linear** in the inspected text
 * While the pack was code that guarantee was a code
 * review; once a deployment can supply a rule file it is a runtime
 * requirement, because JavaScript's `RegExp` cannot be interrupted — there is
 * no deadline to enforce. The profile is therefore checked **at compile time**:
 * a pattern that could backtrack catastrophically never reaches a request.
 *
 * The accepted subset is deliberately small and documented:
 *
 * | Refused | Why |
 * |---|---|
 * | Backreferences (`\1`, `\k<name>`) | can make matching non-regular |
 * | Lookbehind (`(?<=`, `(?<!`) | unbounded work before every position |
 * | Named groups (`(?<name>`) | no use in a detector, and easy to confuse |
 * | An unbounded quantifier over a group that already has one (`(a+)+`) | exponential |
 * | A bounded repeat above {@link MAX_REPEAT} | a large fixed repeat is a small DoS |
 * | A source longer than {@link MAX_SOURCE} | unreadable and unreviewable |
 *
 * Lookahead is allowed: it is a linear look over the same input. A bounded
 * repeat over a bounded body — `(?:[ -]?\d){12,18}`, the card-number rule — is
 * allowed, because the outer bound caps the work.
 */

/** The longest pattern source a rule may carry. */
export const MAX_SOURCE = 512

/** The largest finite repeat a pattern may declare. */
export const MAX_REPEAT = 4096

/** One open group while scanning the source. */
interface GroupFrame {
  /** Whether the group's body contains an unbounded quantifier. */
  unbounded: boolean
}

/**
 * Check one pattern source against the accepted profile.
 *
 * @param source - the `RegExp` source, without delimiters.
 * @returns the reason it is refused, or `undefined` when it is accepted.
 */
export function patternRejection(source: string): string | undefined {
  if (source.length === 0) return 'the pattern is empty'
  if (source.length > MAX_SOURCE) {
    return `the pattern is longer than ${MAX_SOURCE} characters`
  }
  // Checked before the generic `(?<` case so the message names the cause.
  if (source.includes('(?<=') || source.includes('(?<!')) {
    return 'the pattern uses lookbehind, which is not in the accepted profile'
  }
  if (/(?<!\\)\\[1-9]/.test(source) || source.includes('\\k<')) {
    return 'the pattern uses a backreference, which is not in the accepted profile'
  }
  if (/\(\?<[^=!]/.test(source)) {
    return 'the pattern uses a named group, which is not in the accepted profile'
  }

  const stack: GroupFrame[] = []
  let inClass = false
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!
    if (character === '\\') {
      // A backslash escapes exactly the next character (`\d`, `\.`, `\]`).
      index++
      continue
    }
    if (inClass) {
      if (character === ']') inClass = false
      continue
    }
    if (character === '[') {
      inClass = true
      continue
    }
    if (character === '(') {
      stack.push({ unbounded: false })
      continue
    }
    if (character === ')') {
      const group = stack.pop()
      if (group === undefined) return 'the pattern has an unbalanced group'
      const next = source[index + 1]
      const unboundedOuter = next === '*'
        || next === '+'
        || (next === '{' && /^\{\d+,\}/.test(source.slice(index + 1)))
      if (unboundedOuter && group.unbounded) {
        return 'the pattern nests an unbounded quantifier inside an unbounded group'
      }
      const parent = stack[stack.length - 1]
      if (unboundedOuter && parent !== undefined) parent.unbounded = true
      continue
    }
    if (character === '*' || character === '+') {
      const group = stack[stack.length - 1]
      if (group !== undefined) group.unbounded = true
      continue
    }
    if (character === '{') {
      const repeat = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index))
      if (repeat === null) continue
      const max = repeat[2] === undefined
        ? Number(repeat[1])
        : repeat[2] === '' ? Number.POSITIVE_INFINITY : Number(repeat[2])
      if (Number.isFinite(max) && max > MAX_REPEAT) {
        return `the pattern repeats more than ${MAX_REPEAT} times`
      }
      if (max === Number.POSITIVE_INFINITY) {
        const group = stack[stack.length - 1]
        if (group !== undefined) group.unbounded = true
      }
      index += repeat[0].length - 1
      continue
    }
  }
  if (stack.length > 0) return 'the pattern has an unbalanced group'
  return undefined
}
