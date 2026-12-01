// SPDX-License-Identifier: Apache-2.0
/**
 * Budget provisioning for the `perf:traffic budget` scenario.
 *
 * The control plane owns budget truth, so the driver creates a tag, its spend
 * and rate limits, and a key that carries the tag. Everything is removed when
 * the run ends: a load run must not leave a tight ceiling on a shared key or
 * pollute the control database for the next run.
 */

const ADMIN = '/admin/api/admin'

/** What the run needs from the control plane. */
export interface BudgetProvisionInput {
  readonly controlUrl: string
  readonly adminKey: string
  readonly tag: string
  readonly modelAddress: string
  readonly warnUsd?: number
  readonly hardUsd?: number
  readonly rpm?: number
  readonly tpm?: number
}

/** A provisioned run: the key to drive traffic with, and a best-effort teardown. */
export interface BudgetProvisioning {
  readonly key: string
  readonly tagId: string
  cleanup(): Promise<void>
}

async function admin(
  base: string,
  key: string,
  path: string,
  method: 'POST' | 'DELETE',
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${base.replace(/\/+$/, '')}${ADMIN}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  let parsed: unknown
  try { parsed = text.length === 0 ? {} : JSON.parse(text) } catch { parsed = {} }
  if (!response.ok) {
    const error = parsed as { error?: { code?: string; message?: string } }
    throw new Error(
      `budget provisioning failed: ${method} ${path} answered ${response.status}`
      + (error.error?.message !== undefined ? ` (${error.error.code ?? 'error'}: ${error.error.message})` : ''),
    )
  }
  return parsed as Record<string, unknown>
}

/** Create a self-contained budget setup and return the key that carries it. */
export async function provisionBudget(input: BudgetProvisionInput): Promise<BudgetProvisioning> {
  const { controlUrl, adminKey } = input
  const created: Array<{ path: string }> = []
  const undo = async (): Promise<void> => {
    for (const entry of created.reverse()) {
      try { await admin(controlUrl, adminKey, entry.path, 'DELETE') } catch { /* best effort */ }
    }
  }
  try {
    const tag = await admin(controlUrl, adminKey, '/budgets/tags', 'POST', { name: input.tag })
    const tagId = String(tag['id'] ?? '')
    if (tagId.length === 0) throw new Error('budget provisioning: the tag response carried no id')
    created.push({ path: `/budgets/tags/${encodeURIComponent(tagId)}` })

    const warnMicros = input.warnUsd === undefined ? undefined : Math.round(input.warnUsd * 1_000_000)
    const hardMicros = input.hardUsd === undefined ? undefined : Math.round(input.hardUsd * 1_000_000)
    if (warnMicros !== undefined || hardMicros !== undefined) {
      const limit = await admin(controlUrl, adminKey, '/budgets/limits', 'POST', {
        targetKind: 'budget_tag', targetId: tagId, window: 'daily',
        ...(warnMicros === undefined ? {} : { warnMicros }),
        ...(hardMicros === undefined ? {} : { hardMicros }),
      })
      created.push({ path: `/budgets/limits/${encodeURIComponent(String(limit['id'] ?? ''))}` })
    }
    if (input.rpm !== undefined || input.tpm !== undefined) {
      const rate = await admin(controlUrl, adminKey, '/budgets/rate-limits', 'POST', {
        targetKind: 'budget_tag', targetId: tagId,
        ...(input.rpm === undefined ? {} : { rpm: input.rpm }),
        ...(input.tpm === undefined ? {} : { tpm: input.tpm }),
      })
      created.push({ path: `/budgets/rate-limits/${encodeURIComponent(String(rate['id'] ?? ''))}` })
    }

    const issued = await admin(controlUrl, adminKey, '/keys', 'POST', {
      name: `perf-budget-${input.tag}`,
      models: [input.modelAddress],
      operations: ['chat:complete'],
      budgetTags: [tagId],
    })
    const plaintext = String(issued['plaintext'] ?? '')
    if (plaintext.length === 0) throw new Error('budget provisioning: the key response carried no plaintext')
    const record = issued['record'] as { id?: unknown } | undefined
    if (typeof record?.id === 'string') {
      created.push({ path: `/keys/${encodeURIComponent(record.id)}` })
    }
    return { key: plaintext, tagId, cleanup: undo }
  } catch (error) {
    await undo()
    throw error
  }
}
