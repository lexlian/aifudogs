// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ROTATION_DAYS,
  DEFAULT_ROTATION_MAX_BYTES,
  LEGACY_SEGMENT,
  RotationPolicy,
  parseSegmentName,
  periodOf,
  segmentName,
} from '../src/rotation.ts'

/** Period + size rotation with unambiguous, lexicographically ordered names. */

describe('segment naming', () => {
  it('uses UTC period labels and zero-padded suffixes', () => {
    expect(periodOf('2026-11-18T23:59:59.000Z')).toBe('2026-11-18')
    expect(periodOf('2026-11-19T00:00:00.000Z')).toBe('2026-11-19')
    expect(segmentName('audit', { period: '2026-11-18', suffix: 0 })).toBe('audit.2026-11-18.000.jsonl')
    expect(segmentName('audit', { period: '2026-11-18', suffix: 12 })).toBe('audit.2026-11-18.012.jsonl')
    expect(segmentName('audit', LEGACY_SEGMENT)).toBe('audit.jsonl')
  })

  it('names seven-day buckets by their first day', () => {
    const label = periodOf('2026-11-18T12:00:00.000Z', 7)
    const start = Date.parse(label)
    expect(periodOf(new Date(start + 6 * 86_400_000).toISOString(), 7)).toBe(label)
    expect(periodOf(new Date(start + 7 * 86_400_000).toISOString(), 7)).not.toBe(label)
  })

  it('round-trips and rejects suffixes that would break lexicographic order', () => {
    expect(parseSegmentName('audit.2026-11-18.007.jsonl', 'audit')).toEqual({ period: '2026-11-18', suffix: 7 })
    expect(parseSegmentName('audit.jsonl', 'audit')).toEqual(LEGACY_SEGMENT)
    expect(parseSegmentName('audit.2026-11-18.7.jsonl', 'audit')).toBeNull()
    expect(parseSegmentName('other.2026-11-18.007.jsonl', 'audit')).toBeNull()
    expect(() => segmentName('audit', { period: '2026-11-18', suffix: 1000 })).toThrow(RangeError)
  })

  it('has the documented defaults', () => {
    expect(DEFAULT_ROTATION_DAYS).toBe(7)
    expect(DEFAULT_ROTATION_MAX_BYTES).toBe(256 * 1024 * 1024)
  })
})

describe('rotation decisions', () => {
  const policy = new RotationPolicy({ path: 'data/audit.jsonl', rotationDays: 1, rotationMaxBytes: 1000 })

  it('opens a new file at a period boundary', () => {
    const current = { period: '2026-11-18', suffix: 3 }
    expect(policy.choose(current, '2026-11-19T00:00:00.000Z', 10, 10)).toEqual({
      segment: { period: '2026-11-19', suffix: 0 },
      rotated: true,
    })
  })

  it('increments the suffix at a size boundary', () => {
    expect(policy.choose({ period: '2026-11-18', suffix: 0 }, '2026-11-18T01:00:00.000Z', 995, 10)).toEqual({
      segment: { period: '2026-11-18', suffix: 1 },
      rotated: true,
    })
    expect(policy.choose({ period: '2026-11-18', suffix: 0 }, '2026-11-18T01:00:00.000Z', 990, 10)).toEqual({
      segment: { period: '2026-11-18', suffix: 0 },
      rotated: false,
    })
  })

  it('never moves back to an older period when `at` arrives out of order', () => {
    const current = { period: '2026-11-19', suffix: 0 }
    expect(policy.choose(current, '2026-11-17T23:59:59.000Z', 10, 10)).toEqual({ segment: current, rotated: false })
  })

  it('uses the configured path when both triggers are disabled', () => {
    const single = new RotationPolicy({ path: 'data/audit.jsonl', rotationDays: 0, rotationMaxBytes: 0 })
    expect(single.choose(undefined, '2026-11-18T00:00:00.000Z', 10, 10)).toEqual({
      segment: LEGACY_SEGMENT,
      rotated: false,
    })
    expect(single.file(LEGACY_SEGMENT)).toBe(single.path)
  })

  it('fails loudly when a period exhausts the three-digit suffix', () => {
    expect(() => policy.choose({ period: '2026-11-18', suffix: 999 }, '2026-11-18T01:00:00.000Z', 1000, 1)).toThrow(
      /suffix/,
    )
  })
})
