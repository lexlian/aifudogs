// SPDX-License-Identifier: Apache-2.0
/**
 * The unified gateway config bundle installer and remote channel.
 *
 * These are the data-plane cut-over properties: callbacks fire in the live →
 * refresh → stage order, an `onLive` throw refuses the whole candidate, the LKG
 * is written atomically and loaded first, monotonic replay is refused, and a
 * cold start with `unchanged` sections fails loudly instead of serving an
 * empty policy set.
 */
import { createHmac } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  GatewayBundleInstaller,
  RemoteGatewayConfigBundle,
  gatewayBundleGeneration,
  gatewayBundlePayload,
  sectionDigest,
} from '../src/gateway-bundle.ts'
import type {
  BundleSection,
  BundleSectionName,
  GatewayBundleAck,
  GatewayBundleClient,
  GatewayBundleVerifier,
  GatewayConfigBundle,
  LiveBundleSectionName,
} from '../src/gateway-bundle.ts'

const verifier: GatewayBundleVerifier = {
  verify: (canonical, signatureValue, kid) =>
    createHmac('sha256', 'install-secret').update(kid ?? 'k1').update('\u0000').update(canonical).digest('hex')
      === signatureValue,
}

function sections(): Record<BundleSectionName, BundleSection> {
  const present = (name: BundleSectionName, marker: string): BundleSection => {
    const section = {
      status: 'present' as const,
      digest: 'sha256:' + '0'.repeat(64),
      applyClass: name === 'deploymentConfig' ? 'restart' as const
        : name === 'priceCatalog' ? 'refresh' as const : 'live' as const,
      document: { marker },
    }
    return { ...section, digest: sectionDigest(section) }
  }
  return {
    deploymentConfig: present('deploymentConfig', 'deployment'),
    accessPolicy: present('accessPolicy', 'policy'),
    budget: present('budget', 'budget'),
    modelRegistry: present('modelRegistry', 'registry'),
    priceCatalog: present('priceCatalog', 'catalog'),
  }
}

function bundle(version = 1, custom?: Record<BundleSectionName, BundleSection>): GatewayConfigBundle {
  const base = {
    formatVersion: 1 as const,
    version,
    compiledAt: new Date(Date.UTC(2026, 10, 23, 0, 0, version)).toISOString(),
    sections: custom ?? sections(),
    artifactDependencies: [],
    kid: 'k1',
  }
  const generation = gatewayBundleGeneration(base as GatewayConfigBundle)
  const unsigned = { ...base, generation }
  const signature = createHmac('sha256', 'install-secret').update('k1').update('\u0000')
    .update(gatewayBundlePayload(unsigned as GatewayConfigBundle)).digest('hex')
  return { ...unsigned, signature } as GatewayConfigBundle
}

function withSection(
  candidate: GatewayConfigBundle,
  name: BundleSectionName,
  patch: Partial<BundleSection>,
): GatewayConfigBundle {
  const changed = {
    ...candidate,
    sections: { ...candidate.sections, [name]: { ...candidate.sections[name], ...patch } as BundleSection },
  }
  const generation = gatewayBundleGeneration(changed)
  const unsigned = { ...changed, generation }
  const signature = createHmac('sha256', 'install-secret').update('k1').update('\u0000')
    .update(gatewayBundlePayload(unsigned as GatewayConfigBundle)).digest('hex')
  return { ...unsigned, signature } as GatewayConfigBundle
}

/** A client whose ACK is captured and whose source yields one bundle. */
function clientWith(ack: (value: GatewayBundleAck) => void, source?: GatewayConfigBundle): GatewayBundleClient {
  return {
    bundle: async () => {
      if (source === undefined) throw new Error('control plane unavailable')
      return source
    },
    // A stream that stays open without emitting: the channel holds it until stop().
    // eslint-disable-next-line require-yield
    stream: async function* (_signal: AbortSignal) {
      await new Promise<void>(resolve => setTimeout(resolve, 1_000))
    },
    ack: async value => ack(value),
  }
}

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'afd-gateway-bundle-'))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe('GatewayBundleInstaller', () => {
  it('preflights every section, then commits live → refresh → stage, status, cache and ACK', async () => {
    const order: string[] = []
    const acks: GatewayBundleAck[] = []
    const path = join(directory, 'nested', 'gateway-config.bundle.json')
    const installer = new GatewayBundleInstaller({
      verifier,
      cachePath: path,
      instanceId: 'gw-7',
      client: clientWith(value => { order.push('ack'); acks.push(value) }),
      prepare: (name: BundleSectionName) => { order.push(`prepare:${name}`) },
      onLive: (name: LiveBundleSectionName) => { order.push(`live:${name}`) },
      onRefresh: () => { order.push('refresh:priceCatalog') },
      onStage: () => { order.push('stage:deploymentConfig') },
      onStatus: () => { order.push('status') },
    })

    const outcome = await installer.install(bundle(1))

    expect(outcome).toEqual({ applied: true, reason: 'applied', version: 1, generation: bundle(1).generation })
    expect(order).toEqual([
      'prepare:budget', 'prepare:modelRegistry', 'prepare:accessPolicy',
      'prepare:priceCatalog', 'prepare:deploymentConfig',
      'live:budget', 'live:modelRegistry', 'live:accessPolicy',
      'refresh:priceCatalog', 'stage:deploymentConfig', 'status', 'ack',
    ])
    expect(installer.status()).toMatchObject({
      appliedVersion: 1,
      generation: bundle(1).generation,
      pendingSections: ['deploymentConfig'],
      degradations: [],
      sectionErrors: {},
      lastRejection: undefined,
    })
    expect(installer.status().lastVerifiedAt).toBeDefined()
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({
      instanceId: 'gw-7', version: 1, generation: bundle(1).generation,
      appliedSections: ['budget', 'modelRegistry', 'accessPolicy', 'priceCatalog', 'deploymentConfig'],
      degradations: [],
    })
  })

  it('neither stages nor reports a restart-only document this node already runs', async () => {
    const order: string[] = []
    const running = JSON.stringify(bundle(1).sections.deploymentConfig.document)
    const installer = new GatewayBundleInstaller({
      verifier,
      // The plane calls the section `present` (it differs from the plane's last
      // version) while the node already runs exactly this document.
      isRestartOnlyApplied: (section, document) =>
        section === 'deploymentConfig' && JSON.stringify(document) === running,
      onLive: (name: LiveBundleSectionName) => { order.push(`live:${name}`) },
      onRefresh: () => { order.push('refresh:priceCatalog') },
      onStage: () => { order.push('stage:deploymentConfig') },
    })

    const outcome = await installer.install(bundle(1))

    expect(outcome.applied).toBe(true)
    expect(order).toEqual([
      'live:budget', 'live:modelRegistry', 'live:accessPolicy', 'refresh:priceCatalog',
    ])
    expect(installer.status().pendingSections).toEqual([])
  })

  it('refuses before the first commit when a section preflight fails', async () => {
    const order: string[] = []
    const installer = new GatewayBundleInstaller({
      verifier,
      prepare: (name: BundleSectionName) => {
        order.push(`prepare:${name}`)
        if (name === 'budget') throw new Error('budget snapshot invalid')
      },
      onLive: (name: LiveBundleSectionName) => { order.push(`live:${name}`) },
      onRefresh: () => { order.push('refresh') },
      onStage: () => { order.push('stage') },
    })

    const outcome = await installer.install(bundle(2))

    expect(outcome.applied).toBe(false)
    expect(outcome.rejection?.code).toBe('apply-failed')
    // The authorizer was never swapped: nothing after the failed preflight ran.
    expect(order).toEqual(['prepare:budget'])
    expect(installer.status().appliedVersion).toBeUndefined()
    expect(installer.status().sectionErrors).toMatchObject({ budget: 'budget snapshot invalid' })
  })

  it('refuses the whole candidate when any onLive callback throws', async () => {
    const order: string[] = []
    const acks: GatewayBundleAck[] = []
    const path = join(directory, 'atomic.bundle.json')
    const installer = new GatewayBundleInstaller({
      verifier,
      cachePath: path,
      client: clientWith(value => acks.push(value)),
      onLive: name => {
        order.push(`live:${name}`)
        if (name === 'budget') throw new Error('budget store down')
      },
      onRefresh: () => order.push('refresh'),
      onStage: () => order.push('stage'),
    })

    const outcome = await installer.install(bundle(2))

    expect(outcome.applied).toBe(false)
    expect(outcome.rejection?.code).toBe('apply-failed')
    expect(outcome.rejection?.reason).toMatch(/budget store down/)
    expect(order).toEqual(['live:budget'])
    expect(installer.currentGeneration()).toBeUndefined()
    expect(installer.status().lastRejection?.code).toBe('apply-failed')
    expect(installer.status().appliedVersion).toBeUndefined()
    // The failing section is named and kept in status on refusal; the
    // rest of the candidate (cache, generation, ACK) is still refused atomically.
    expect(installer.status().sectionErrors).toEqual({ budget: 'budget store down' })
    expect(acks).toEqual([])
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('names the failing section for onRefresh and onStage throws too', async () => {
    const refreshFail = new GatewayBundleInstaller({
      verifier,
      onRefresh: () => { throw new Error('price feed down') },
    })
    await refreshFail.install(bundle(1))
    expect(refreshFail.status().sectionErrors).toEqual({ priceCatalog: 'price feed down' })
    expect(refreshFail.currentGeneration()).toBeUndefined()

    const stageFail = new GatewayBundleInstaller({
      verifier,
      onStage: () => { throw new Error('config stage down') },
    })
    await stageFail.install(bundle(1))
    expect(stageFail.status().sectionErrors).toEqual({ deploymentConfig: 'config stage down' })
    expect(stageFail.currentGeneration()).toBeUndefined()
  })

  it('clears a recorded section error on the next successful install', async () => {
    let fail = true
    const installer = new GatewayBundleInstaller({
      verifier,
      onLive: name => { if (fail && name === 'budget') throw new Error('budget store down') },
    })
    await installer.install(bundle(1))
    expect(installer.status().sectionErrors).toEqual({ budget: 'budget store down' })

    fail = false
    await expect(installer.install(bundle(2))).resolves.toMatchObject({ applied: true })
    expect(installer.status().sectionErrors).toEqual({})
  })

  it('keeps the cached price card on an absent priceCatalog and reports the degradation', async () => {
    const refreshed: unknown[] = []
    const absent = withSection(bundle(3), 'priceCatalog', {
      status: 'absent', reason: 'control plane has no catalog', applyClass: 'refresh',
      digest: 'sha256:' + '3'.repeat(64), document: undefined,
    })
    const installer = new GatewayBundleInstaller({ verifier, onRefresh: (_n, document) => refreshed.push(document) })

    const outcome = await installer.install(absent)

    expect(outcome.applied).toBe(true)
    expect(refreshed).toEqual([])
    expect(installer.status().degradations).toEqual(['priceCatalog is absent; the cached rate card is retained'])
    // The absent section's wire reason is also a named per-section error;
    // the legacy degradations array is unchanged.
    expect(installer.status().sectionErrors).toEqual({ priceCatalog: 'control plane has no catalog' })
  })

  it('refuses stale versions, equal-version replays, but accepts a no-op generation', async () => {
    const installer = new GatewayBundleInstaller({ verifier })
    await expect(installer.install(bundle(5))).resolves.toMatchObject({ applied: true })

    await expect(installer.install(bundle(4))).resolves.toMatchObject({
      applied: false, rejection: { code: 'stale', reason: expect.stringContaining('older') },
    })
    await expect(installer.install(bundle(5))).resolves.toMatchObject({ applied: false, reason: 'already-installed' })
    const replay = bundle(5, sections())
    await expect(installer.install(replay)).resolves.toMatchObject({ applied: false, reason: 'already-installed' })

    // Same version, a different generation (compiledAt changed) is a replay.
    const changed = withSection(bundle(5), 'budget', { document: { marker: 'changed' } })
    const replay2 = await installer.install(changed)
    expect(replay2.applied).toBe(false)
    expect(replay2.rejection?.code).toBe('stale')
    expect(replay2.rejection?.reason).toMatch(/different generation.*replay refused/)

    // A higher version wins even when compiledAt is older (the version is primary).
    const higher = { ...bundle(6), compiledAt: '2020-01-01T00:00:00.000Z' }
    const resignedBase = { ...higher, signature: '' }
    const resigned: GatewayConfigBundle = {
      ...higher,
      signature: createHmac('sha256', 'install-secret').update('k1').update('\u0000')
        .update(gatewayBundlePayload(resignedBase as GatewayConfigBundle)).digest('hex'),
    }
    await expect(installer.install(resigned)).resolves.toMatchObject({ applied: true, version: 6 })
  })

  it('resolves unchanged sections from the prior generation', async () => {
    const seen: Record<string, unknown> = {}
    const installer = new GatewayBundleInstaller({
      verifier,
      onLive: (name, document) => { seen[name] = document },
    })
    const first = bundle(1)
    await installer.install(first)

    const unchanged = withSection(bundle(2), 'budget', {
      status: 'unchanged',
      digest: sectionDigest(first.sections.budget),
      applyClass: 'live',
      document: undefined,
    })

    await expect(installer.install(unchanged)).resolves.toMatchObject({ applied: true })
    expect(seen['budget']).toEqual(first.sections.budget.document)
  })

  it('refuses unchanged sections on a cold start before any callback runs', async () => {
    const called: string[] = []
    const installer = new GatewayBundleInstaller({
      verifier,
      onLive: name => { called.push(name) },
      onRefresh: () => { called.push('refresh') },
      onStage: () => { called.push('stage') },
    })
    const cold = withSection(bundle(1), 'accessPolicy', {
      status: 'unchanged', digest: 'sha256:' + '9'.repeat(64), applyClass: 'live', document: undefined,
    })

    const outcome = await installer.install(cold)
    expect(outcome.rejection?.code).toBe('unchanged-without-baseline')
    expect(called).toEqual([])
    expect(installer.hasBaseline()).toBe(false)
  })
})

describe('last-known-good cache and RemoteGatewayConfigBundle', () => {
  it('writes the resolved documents and replays them first on a restart', async () => {
    const path = join(directory, 'restart.bundle.json')
    const first = bundle(1)
    const original = new GatewayBundleInstaller({ verifier, cachePath: path })
    await original.install(first)

    const cached = JSON.parse(await readFile(path, 'utf8')) as {
      bundle: GatewayConfigBundle
      resolved: Record<string, unknown>
      writtenAt: string
    }
    expect(cached.bundle).toEqual(first)
    expect(cached.resolved['budget']).toEqual(first.sections.budget.document)
    expect(cached.writtenAt).toBeDefined()

    const replayed: Record<string, unknown> = {}
    const staged: string[] = []
    const restarted = new GatewayBundleInstaller({
      verifier,
      cachePath: path,
      onLive: (name, document) => { replayed[name] = document },
      onStage: () => { staged.push('deploymentConfig') },
    })
    await expect(restarted.loadCache()).resolves.toBe(true)
    expect(replayed).toEqual({
      accessPolicy: first.sections.accessPolicy.document,
      budget: first.sections.budget.document,
      modelRegistry: first.sections.modelRegistry.document,
    })
    expect(restarted.currentGeneration()).toBe(first.generation)
    // A cache replay re-applies the live sections but not the restart-only
    // stage: the composition root already merged it before this replay. The
    // pending marker is therefore clear and no ACK is sent.
    expect(staged).toEqual([])
    expect(restarted.status().pendingSections).toEqual([])
  })

  it('starts from LKG before the bounded fetch and keeps a verified base on a fetch outage', async () => {
    const path = join(directory, 'start.bundle.json')
    const order: string[] = []
    const seed = new GatewayBundleInstaller({ verifier, cachePath: path })
    await seed.install(bundle(1))

    const remote = new RemoteGatewayConfigBundle({
      client: clientWith(() => {}, bundle(2)),
      installer: new GatewayBundleInstaller({
        verifier,
        cachePath: path,
        onLive: name => { order.push(`live:${name}`) },
      }),
    })
    await remote.start()
    await remote.stop()

    // LKG replay (version 1) preceded the source fetch (version 2).
    expect(order.filter(entry => entry === 'live:budget')).toHaveLength(2)
    expect(remote.status().appliedVersion).toBe(2)
  })

  it('starts from the LKG when the source is down', async () => {
    const path = join(directory, 'outage.bundle.json')
    const seed = new GatewayBundleInstaller({ verifier, cachePath: path })
    await seed.install(bundle(1))

    const remote = new RemoteGatewayConfigBundle({
      client: clientWith(() => {}), // bundle() throws
      installer: new GatewayBundleInstaller({ verifier, cachePath: path }),
      onError: () => {},
    })
    await expect(remote.start()).resolves.toBeUndefined()
    expect(remote.status().appliedVersion).toBe(1)
    await remote.stop()
  })

  it('fails loudly when neither cache nor source yields a verified bundle', async () => {
    const remote = new RemoteGatewayConfigBundle({
      client: clientWith(() => {}),
      installer: new GatewayBundleInstaller({ verifier, cachePath: join(directory, 'absent.json') }),
      onError: () => {},
    })
    await expect(remote.start()).rejects.toThrow(/no verified gateway config bundle is available/)
  })

  it('names the unchanged-cold-start refusal in the startup failure', async () => {
    const cold = withSection(bundle(1), 'budget', {
      status: 'unchanged', digest: 'sha256:' + '9'.repeat(64), applyClass: 'live', document: undefined,
    })
    const remote = new RemoteGatewayConfigBundle({
      client: clientWith(() => {}, cold),
      installer: new GatewayBundleInstaller({ verifier, cachePath: join(directory, 'cold.json') }),
      onError: () => {},
    })
    await expect(remote.start()).rejects.toThrow(/unchanged-without-baseline/)
  })
})
