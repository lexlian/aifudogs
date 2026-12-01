// SPDX-License-Identifier: Apache-2.0
/**
 * The control store agrees with the shared validity rule.
 *
 * The corpus is the same one the helper and the snapshot validator are checked
 * against in `budget/tests/timezone-validity.spec.ts`. The CLI config call site
 * is covered by `cli/tests/locale-config.spec.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { isValidTimeZone } from '@aifudogs/gateway-budget/src/window.ts'

const VALID_ZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'Asia/Shanghai',
  'Australia/Lord_Howe',
]

const INVALID_ZONES: readonly string[] = [
  '',
  'Not/AZone',
  'GMT+99',
  'undefined',
]

const scope = { orgId: 'acme' }

const cleanup: SqliteDatabase[] = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!.close()
})

async function migrated(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  cleanup.push(database)
  await ControlPlaneStore.migrate(database)
  return new ControlPlaneStore(database, { now: () => new Date('2026-11-13T09:00:00.000Z') })
}

describe('the control store agrees with isValidTimeZone', () => {
  it.each([...VALID_ZONES, ...INVALID_ZONES])('agrees on %s', async (zone) => {
    const store = await migrated()
    const expected = isValidTimeZone(zone)
    if (expected) {
      await expect(store.setBudgetTimezone(scope, zone)).resolves.toBe(1)
      await expect(store.budgetTimezone(scope)).resolves.toBe(zone)
    } else {
      await expect(store.setBudgetTimezone(scope, zone)).rejects.toThrow(/"[^"]*" is not an IANA timezone/)
      // A refused zone must not have written a row.
      await expect(store.budgetVersion(scope)).resolves.toBe(0)
    }
  })
})

// The CLI config call site is covered by `cli/tests/locale-config.spec.ts`
// (owned by the orchestrator): importing config.ts here would pull the whole
// plugin/cordis graph into this package's narrow spec.
