// SPDX-License-Identifier: Apache-2.0
/** Deterministic fixtures shared by the audit tests. */

import type { AuditEvent } from '@aifudogs/gateway-audit'

/** 2026-11-11T00:00:00.000Z. */
export const START = Date.UTC(2026, 10, 11, 0, 0, 0)

/**
 * A clock that advances one fixed step per reading.
 * @param stepMs - the step in milliseconds.
 * @returns the clock.
 */
export function fixedClock(stepMs = 1000): () => Date {
  let tick = 0
  return () => new Date(START + tick++ * stepMs)
}

/**
 * An audit event with sensible identity fields.
 * @param overrides - fields to replace.
 * @returns the event.
 */
export function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    type: 'administration.action',
    actor: 'admin:alice',
    action: 'delegation.create',
    target: 'acme/eng',
    outcome: 'allow',
    ...overrides,
  }
}
