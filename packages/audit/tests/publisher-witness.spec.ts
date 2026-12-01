// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { AuditChain, AuditPublisher } from '@aifudogs/gateway-audit'
import type { AnchorStore, AuditCheckpoint, ChainHead } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** Stage 1 external anchor: fan-out to a second store, failing closed on refusal. */

class MemoryAnchors implements AnchorStore {
  readonly anchors: AuditCheckpoint[] = []
  constructor(private readonly fail = false) {}

  async append(checkpoint: AuditCheckpoint): Promise<void> {
    if (this.fail) throw new Error('witness unavailable')
    this.anchors.push(checkpoint)
  }

  async read(chainId: string): Promise<AuditCheckpoint[]> {
    return this.anchors.filter(anchor => anchor.chainId === chainId)
  }

  async latest(chainId: string): Promise<AuditCheckpoint | undefined> {
    return this.anchors.filter(anchor => anchor.chainId === chainId).at(-1)
  }
}

function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

describe('checkpoint witness fan-out (Stage 1)', () => {
  it('appends the same signed checkpoint to the primary store and the witness', async () => {
    const chain = chainOf('one')
    const store = new MemoryAnchors()
    const witness = new MemoryAnchors()
    const publisher = new AuditPublisher({
      chain, store, witness,
      chainId: 'ledger-a', ledgerId: 'dp-1',
      policy: { everyRecords: 1 },
    })

    const published = await publisher.record()
    expect(published).toBeDefined()
    expect(witness.anchors).toEqual([published])
    expect(store.anchors).toEqual([published])
    expect(publisher.lastUndurableHead).toBeUndefined()
  })

  it('refuses the anchor when the witness fails, then recovers without duplicating it', async () => {
    const chain = chainOf('one', 'two')
    const witness = new MemoryAnchors(true)
    const store = new MemoryAnchors()
    const heads: ChainHead[] = []
    const publisher = new AuditPublisher({
      chain, store, witness,
      chainId: 'ledger-a', ledgerId: 'dp-1',
      policy: { everyRecords: 1 },
      onUndurableHead: head => heads.push(head),
    })

    const refused = await publisher.record()
    expect(refused).toBeUndefined()
    expect(publisher.latest).toBeUndefined()
    expect(publisher.lastUndurableHead?.seq).toBe(2)
    expect(heads).toHaveLength(1)
    // The primary append happened but is not a durable anchor on its own.
    expect(store.anchors).toHaveLength(1)
    expect(witness.anchors).toHaveLength(0)

    // Recovery retries the pending checkpoint, not the newer head, so the
    // primary log keeps a gap-free prev chain.
    witness.fail = false
    const recovered = await publisher.record()
    expect(recovered?.seq).toBe(2)
    expect(recovered?.prev).toBeUndefined()
    expect(store.anchors).toHaveLength(1)
    expect(witness.anchors).toEqual([recovered])
    expect(publisher.lastUndurableHead).toBeUndefined()
  })
})
