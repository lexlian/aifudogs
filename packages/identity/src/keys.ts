// SPDX-License-Identifier: Apache-2.0
/**
 * Virtual-key issuance and verification.
 *
 * A key is `sk-gw-<env>-<keyId>.<secret>`. The gateway stores only an
 * Argon2id hash of the secret, never the secret itself, and the plaintext is
 * returned exactly once at issuance. Verification derives the hash again with
 * the stored salt and compares the raw bytes with `crypto.timingSafeEqual` —
 * there is no `===` on key material anywhere on the path.
 *
 * Rotation keeps an overlap window: the old secret keeps verifying until its
 * `expiresAt`, so a rollout can replace a key without a synchronized cutover.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { argon2id } from 'hash-wasm'
import { normaliseOperations } from '@aifudogs/gateway-core'

/** The Argon2id parameters a key is hashed with. */
export interface Argon2idParams {
  /** Memory cost in KiB. */
  readonly memorySize?: number
  /** Time cost. */
  readonly iterations?: number
  /** Lanes. */
  readonly parallelism?: number
  /** Derived-key length in bytes. */
  readonly hashLength?: number
}

/** OWASP's baseline Argon2id settings. */
export const DEFAULT_ARGON2ID: Required<Argon2idParams> = Object.freeze({
  memorySize: 19_456,
  iterations: 2,
  parallelism: 1,
  hashLength: 32,
})

/** The hashing seam, injected so tests can use cheap parameters. */
export interface KeyHasher {
  /** Mint a fresh salt, hex-encoded. */
  salt(): string
  /**
   * Derive the hash for a secret.
   * @param secret - the plaintext secret.
   * @param salt - the hex-encoded salt.
   * @returns the hex-encoded derived key.
   */
  derive(secret: string, salt: string): Promise<string>
}

/** The production Argon2id hasher. */
export class Argon2idHasher implements KeyHasher {
  private readonly params: Required<Argon2idParams>

  constructor(params: Argon2idParams = {}) {
    this.params = { ...DEFAULT_ARGON2ID, ...params }
  }

  salt(): string {
    return randomBytes(16).toString('hex')
  }

  async derive(secret: string, salt: string): Promise<string> {
    return argon2id({
      password: secret,
      salt: Buffer.from(salt, 'hex'),
      memorySize: this.params.memorySize,
      iterations: this.params.iterations,
      parallelism: this.params.parallelism,
      hashLength: this.params.hashLength,
      outputType: 'hex',
    })
  }
}

/**
 * Compare two hex-encoded digests in constant time.
 * @param left - the first digest.
 * @param right - the second digest.
 * @returns whether they are equal.
 */
export function constantTimeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex')
  const b = Buffer.from(right, 'hex')
  // Both digests are the fixed configured length; a mismatch is a corrupted
  // record, not a user-visible timing channel.
  if (a.length !== b.length || a.length === 0) return false
  return timingSafeEqual(a, b)
}

/** One stored secret's hash and lifecycle. */
export interface KeySecret {
  /** Hex-encoded Argon2id digest. */
  readonly hash: string
  /** Hex-encoded salt. */
  readonly salt: string
  /** When the secret was minted (ISO 8601). */
  readonly createdAt: string
  /** When the secret stops verifying (ISO 8601), for a rotated predecessor. */
  readonly expiresAt?: string
}

/**
 * Normalise one **non-operation** entitlement list to its stored form.
 *
 * Provider, model, virtual-model and group names are case-insensitive on input
 * and stored lower-case (the model-groups design); `All` is a literal,
 * not a wildcard string, so its canonical capitalisation is preserved. Entries
 * are trimmed, empty strings are dropped, and duplicates keep their first
 * position. This helper is for the model axes only: the operations axis goes
 * through `normaliseOperations` in `core`, which adds the vocabulary check and
 * the `All`-exclusivity refusal that an authorization grant needs.
 * @param values - the supplied list, or `undefined`.
 * @returns the folded list; never `undefined`.
 */
export function normaliseEntitlementList(values: readonly string[] | undefined): readonly string[] {
  if (values === undefined) return []
  const seen = new Set<string>()
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed.length === 0) continue
    seen.add(trimmed.toLowerCase() === 'all' ? 'All' : trimmed.toLowerCase())
  }
  return [...seen]
}

/**
 * The budget tags a record carries, in one canonical reading.
 *
 * v2 stores 0-N tags in `budgetTags`; the singular `budgetTagId` is a
 * **deprecated alias for `budgetTags[0]`** kept for one format generation
 * Every reader must agree on this rule, so it lives here: a non-empty
 * `budgetTags` wins, and a legacy record with only `budgetTagId` reads as a
 * one-element list. A record with `budgetTags: []` and no alias carries no
 * tags, which is valid.
 * @param record - the key record, or any object with the two tag fields.
 * @returns the tag ids; never `undefined`.
 */
export function budgetTagList(record: {
  readonly budgetTags?: readonly string[]
  readonly budgetTagId?: string
}): readonly string[] {
  const tags = record.budgetTags
  if (tags !== undefined && tags.length > 0) return tags
  return record.budgetTagId === undefined ? [] : [record.budgetTagId]
}

/** The non-secret facts attached to a key. */
export interface VirtualKeyRecord {
  /** The key id embedded in the plaintext. */
  readonly id: string
  /** A human label. */
  readonly name: string
  /**
   * The environment segment (`live`, `test`, ...).
   *
   * There is deliberately **no role and no roles list** here: a key is a
   * data-plane credential, and what it may call is its entitlement. Console
   * authority is a session's, granted by a delegation — never by a key.
   */
  readonly environment: string
  /** The principal the key authenticates as. */
  readonly principalId: string
  /** Whether the principal is a human or a service account. */
  readonly principalType: 'user' | 'service_account'
  /** The organization. */
  readonly orgId: string
  /**
   * The org unit the key names (D81).
   *
   * **One** node per key. The four fixed ids this replaced could not express a
   * tenant-defined kind, and an open tree is neither four levels deep nor
   * spelled the same way twice.
   */
  readonly orgUnitId?: string
  /**
   * The materialized path of the node the key names (D26).
   *
   * The path is the authority: it carries the lineage the id alone cannot,
   * and it is the snapshot a later re-org cannot rewrite.
   */
  readonly path?: string
  /**
   * The direct model refs the key may call, `<provider>/<model>`.
   *
   * 0-N. A direct ref pins one provider and deliberately disables failover;
   * its pair must appear in at least one model group (the catalogue ceiling).
   * An absent or empty list contributes no models. Stored lower-case.
   */
  readonly models?: readonly string[]
  /**
   * The virtual models the key is entitled through.
   *
   * 0-N live refs. A VM reference is **live**: the effective pairs are
   * expanded from the registry generation in force at request time, so adding
   * a provider to a VM changes every referencing key without an edit. Holding
   * the ref is also what grants the `<virtual_model>` address.
   */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /**
   * The operations the key may invoke.
   *
   * 0-N operation names, or the single literal `All` for every
   * model-supported operation. Gateway-owned operations are never implied by
   * `All`. Stored lower-case; an absent or empty list grants nothing.
   */
  readonly operations?: readonly string[]
  /**
   * The flat budget tags the key is gated by (D88).
   *
   * 0-N tag ids. Every tag is an independent AND gate; there is no parent,
   * roll-up or inheritance between tags. `[]` is valid — the key is limited
   * by its org ancestors, key and principal budgets only.
   */
  readonly budgetTags?: readonly string[]
  /**
   * The budget tag the key is bound to (D27); flat, no parent.
   *
   * @deprecated Use {@link budgetTags} (0-N, D88). Kept as an alias for
   * `budgetTags[0]` for one format generation; read it through
   * {@link budgetTagList} so every caller applies the same rule.
   */
  readonly budgetTagId?: string
  /** The region in which this key's data may be processed (D74). */
  readonly dataRegion?: string
  /** Whether the key is revoked. */
  readonly disabled: boolean
  /** When the key was created (ISO 8601). */
  readonly createdAt: string
  /** When the key last changed (ISO 8601). */
  readonly updatedAt: string
  /** Every verifying secret, including a rotated predecessor during overlap. */
  readonly secrets: readonly KeySecret[]
}

/** The one-time issuance result. */
export interface IssuedKey {
  /** The plaintext, shown exactly once. */
  readonly plaintext: string
  /** The stored record — it contains no plaintext. */
  readonly record: VirtualKeyRecord
}

/**
 * The facts a caller supplies when issuing a key.
 *
 * The organization comes from the authenticated tenant; everything else is the
 * credential's shape. The control plane and the CLI reuse this type rather
 * than re-listing the fields.
 */
export type KeyFacts = Omit<IssueKeyOptions, 'orgId'>

/** What `issue` accepts. */
export interface IssueKeyOptions {
  /** A human label. */
  readonly name: string
  /** The environment segment; defaults to `live`. */
  readonly environment?: string
  /** The principal id; defaults to a fresh id. */
  readonly principalId?: string
  /** The principal type; defaults to `service_account`. */
  readonly principalType?: 'user' | 'service_account'
  /** The organization. */
  readonly orgId: string
  /** The org unit the key names (D81); the organization root when absent. */
  readonly orgUnitId?: string
  /** The materialized path of the node the key names (D26, D81). */
  readonly path?: string
  /** The direct model refs (`<provider>/<model>`) the key may call. */
  readonly models?: readonly string[]
  /** The virtual models the key is entitled through. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations the key may invoke, or `['All']`. */
  readonly operations?: readonly string[]
  /**
   * The budget tags the key is gated by; 0-N, flat.
   *
   * When omitted and {@link budgetTagId} is supplied instead, the singular
   * value becomes a one-element list.
   */
  readonly budgetTags?: readonly string[]
  /**
   * The budget tag the key is bound to (D27).
   *
   * @deprecated Use {@link budgetTags} (0-N, D88); a writer that sets both must
   * agree, and `issue` stores the singular alias as `budgetTags[0]`.
   */
  readonly budgetTagId?: string
  /** The region in which this key's data may be processed (D74). */
  readonly dataRegion?: string
}

/** A verified key. */
export interface VerifiedKey {
  /** The stored record. */
  readonly record: VirtualKeyRecord
  /** The key id. */
  readonly keyId: string
}

/** The key's wire shape: `sk-gw-<env>-<keyId>.<secret>`. */
const KEY_PATTERN = /^sk-gw-([a-z0-9]{1,16})-([a-z0-9]{6,32})\.([A-Za-z0-9_-]{20,128})$/

/** A parsed plaintext key. */
export interface ParsedKey {
  /** The environment segment. */
  readonly environment: string
  /** The key id. */
  readonly keyId: string
  /** The secret. */
  readonly secret: string
}

/**
 * Parse a presented key without touching the store.
 * @param presented - the plaintext.
 * @returns the parts, or `undefined` when the format is wrong.
 */
export function parseKey(presented: string): ParsedKey | undefined {
  const match = KEY_PATTERN.exec(presented)
  if (match === null) return undefined
  return { environment: match[1]!, keyId: match[2]!, secret: match[3]! }
}

/** Options for the store. */
export interface VirtualKeyStoreOptions {
  /** The hasher; defaults to Argon2id with OWASP parameters. */
  readonly hasher?: KeyHasher
  /** The clock, injected for rotation tests. */
  readonly now?: () => Date
  /** Records to start from (a loaded file). */
  readonly records?: readonly VirtualKeyRecord[]
  /** The id generator, injected for deterministic tests. */
  readonly keyId?: () => string
  /** The secret generator, injected for deterministic tests. */
  readonly secret?: () => string
  /**
   * Enable the verified-key cache.
   *
   * The identity set enables it on the data plane; the CLI and the control
   * plane construct stores without it. A hit costs one HMAC instead of an
   * Argon2id derivation; entries are invalidated by `updatedAt`, so rotation
   * and revocation take effect immediately.
   */
  readonly cache?: {
    /** The maximum entries kept; defaults to 10 000. */
    readonly maxEntries?: number
    /** How long a hit is trusted; defaults to 60 000 ms. */
    readonly ttlMs?: number
  }
}

/** One cached verification. */
interface CachedVerification {
  readonly keyId: string
  readonly updatedAt: string
  readonly expiresAt: number
}

/**
 * The in-memory key store.
 *
 * It is deliberately not backed by a mutable index keyed by the secret: the
 * only lookup key is the public key id, and the secret is verified with a
 * constant-time digest comparison.
 */
export class VirtualKeyStore {
  private readonly keys = new Map<string, VirtualKeyRecord>()
  private readonly hasher: KeyHasher
  private readonly now: () => Date
  private readonly mintKeyId: () => string
  private readonly mintSecret: () => string
  private readonly cache:
    | {
      readonly secret: Buffer
      readonly maxEntries: number
      readonly ttlMs: number
      readonly entries: Map<string, CachedVerification>
    }
    | undefined

  constructor(options: VirtualKeyStoreOptions = {}) {
    this.hasher = options.hasher ?? new Argon2idHasher()
    this.now = options.now ?? (() => new Date())
    this.mintKeyId = options.keyId ?? (() => randomBytes(6).toString('hex'))
    this.mintSecret = options.secret ?? (() => randomBytes(32).toString('base64url'))
    this.cache = options.cache === undefined
      ? undefined
      : {
        secret: randomBytes(32),
        maxEntries: options.cache.maxEntries ?? 10_000,
        ttlMs: options.cache.ttlMs ?? 60_000,
        entries: new Map(),
      }
    for (const record of options.records ?? []) this.keys.set(record.id, record)
  }

  /** The cache key: an HMAC of the presented value, never the value itself. */
  private cached(presented: string): string {
    return createHmac('sha256', this.cache!.secret).update(presented).digest('hex')
  }

  /** Drop every cached verification for a key that changed. */
  private forgetCached(id: string): void {
    if (this.cache === undefined) return
    for (const [hash, entry] of this.cache.entries) {
      if (entry.keyId === id) this.cache.entries.delete(hash)
    }
  }

  /** The records, plaintext-free. */
  get records(): readonly VirtualKeyRecord[] {
    return [...this.keys.values()]
  }

  /**
   * Read one record by id.
   * @param id - the key id.
   * @returns the record, or `undefined`.
   */
  get(id: string): VirtualKeyRecord | undefined {
    return this.keys.get(id)
  }

  /**
   * Issue a key. The plaintext is returned once and never stored.
   * @param options - the key's facts.
   * @returns the plaintext and the stored record.
   */
  async issue(options: IssueKeyOptions): Promise<IssuedKey> {
    const id = this.mintKeyId()
    const secret = this.mintSecret()
    const environment = options.environment ?? 'live'
    const now = this.now().toISOString()
    const salt = this.hasher.salt()
    const hash = await this.hasher.derive(secret, salt)
    const models = normaliseEntitlementList(options.models)
    const virtualModels = normaliseEntitlementList(options.virtualModels ?? options.groups)
    // The operations axis uses the one core grammar: vocabulary check, the
    // canonical `All` fold and the refusal of an operation `All` covers. The
    // model axes above keep this module's lower-case list fold.
    const operations = normaliseOperations(options.operations ?? [])
    const budgetTags = options.budgetTags === undefined
      ? (options.budgetTagId === undefined ? [] : [options.budgetTagId])
      : [...new Set(options.budgetTags.map(tag => tag.trim()).filter(tag => tag.length > 0))]
    // The contract is that a writer setting both forms agrees; a disagreement
    // is a caller bug, and storing either one silently would make the reader's
    // normalisation choose a tag the caller did not intend.
    if (options.budgetTagId !== undefined
      && budgetTags.length > 0
      && budgetTags[0] !== options.budgetTagId) {
      throw new Error(
        `the key names the budget tag "${budgetTags[0]}" first but its budgetTagId is "${options.budgetTagId}"`,
      )
    }
    const record: VirtualKeyRecord = {
      id,
      name: options.name,
      environment,
      principalId: options.principalId ?? `svc_${id}`,
      principalType: options.principalType ?? 'service_account',
      orgId: options.orgId,
      ...(options.orgUnitId !== undefined ? { orgUnitId: options.orgUnitId } : {}),
      ...(options.path !== undefined ? { path: options.path } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(virtualModels.length > 0 ? { virtualModels } : {}),
      ...(operations.length > 0 ? { operations } : {}),
      // The singular alias is written as `budgetTags[0]` so the payload and
      // the projection cannot disagree.
      ...(budgetTags.length > 0 ? { budgetTags, budgetTagId: budgetTags[0]! } : {}),
      ...(options.dataRegion !== undefined ? { dataRegion: options.dataRegion } : {}),
      disabled: false,
      createdAt: now,
      updatedAt: now,
      secrets: [{ hash, salt, createdAt: now }],
    }
    this.keys.set(id, record)
    return { plaintext: `sk-gw-${environment}-${id}.${secret}`, record }
  }

  /**
   * Verify a presented key.
   *
   * An unknown, malformed, revoked, or expired key all return `undefined`
   * with no hint about which condition applied — the caller reports a
   * generic 401.
   * @param presented - the plaintext.
   * @returns the record and key id, or `undefined`.
   */
  async verify(presented: string): Promise<VerifiedKey | undefined> {
    const parsed = parseKey(presented)
    if (parsed === undefined) return undefined
    const record = this.keys.get(parsed.keyId)
    if (record === undefined || record.disabled || record.environment !== parsed.environment) return undefined

    const at = this.now()
    // A hit proves the same presented value, for the same record version, was
    // verified recently: one HMAC instead of one Argon2id derivation.
    const cacheKey = this.cache === undefined ? undefined : this.cached(presented)
    if (cacheKey !== undefined) {
      const hit = this.cache!.entries.get(cacheKey)
      if (hit !== undefined
        && hit.keyId === record.id
        && hit.updatedAt === record.updatedAt
        && at.getTime() < hit.expiresAt) {
        // Refresh the LRU position.
        this.cache!.entries.delete(cacheKey)
        this.cache!.entries.set(cacheKey, hit)
        return { record, keyId: record.id }
      }
    }

    let matched = false
    for (const secret of record.secrets) {
      if (secret.expiresAt !== undefined && at >= new Date(secret.expiresAt)) continue
      const derived = await this.hasher.derive(parsed.secret, secret.salt)
      // Constant-time compare on every candidate; do not early-return before
      // the comparison has run.
      if (constantTimeEqualHex(derived, secret.hash)) matched = true
    }
    if (cacheKey !== undefined) {
      const entries = this.cache!.entries
      entries.delete(cacheKey)
      if (matched) {
        entries.set(cacheKey, {
          keyId: record.id,
          updatedAt: record.updatedAt,
          expiresAt: at.getTime() + this.cache!.ttlMs,
        })
        while (entries.size > this.cache!.maxEntries) {
          const oldest = entries.keys().next().value
          if (oldest === undefined) break
          entries.delete(oldest)
        }
      }
    }
    return matched ? { record, keyId: record.id } : undefined
  }

  /**
   * Rotate a key, keeping the previous secret valid for an overlap window.
   * @param id - the key id.
   * @param options - the overlap in milliseconds (default 0: immediate cutover).
   * @returns the new plaintext and the updated record.
   * @throws {Error} when the key is unknown or revoked.
   */
  async rotate(id: string, options: { overlapMs?: number } = {}): Promise<IssuedKey> {
    const record = this.keys.get(id)
    if (record === undefined) throw new Error(`the key "${id}" does not exist`)
    if (record.disabled) throw new Error(`the key "${id}" is revoked`)

    const now = this.now()
    const overlapMs = options.overlapMs ?? 0
    const expiresAt = new Date(now.getTime() + overlapMs).toISOString()
    const secret = this.mintSecret()
    const salt = this.hasher.salt()
    const hash = await this.hasher.derive(secret, salt)
    const secrets = [
      ...record.secrets.map(entry => (entry.expiresAt === undefined ? { ...entry, expiresAt } : entry)),
      { hash, salt, createdAt: now.toISOString() },
    ]
    const updated: VirtualKeyRecord = {
      ...record,
      updatedAt: now.toISOString(),
      secrets,
    }
    this.keys.set(id, updated)
    this.forgetCached(id)
    return { plaintext: `sk-gw-${record.environment}-${id}.${secret}`, record: updated }
  }

  /**
   * Revoke a key. In-flight requests complete; the next request fails.
   * @param id - the key id.
   * @returns the updated record.
   */
  revoke(id: string): VirtualKeyRecord {
    const record = this.keys.get(id)
    if (record === undefined) throw new Error(`the key "${id}" does not exist`)
    const updated: VirtualKeyRecord = { ...record, disabled: true, updatedAt: this.now().toISOString() }
    this.keys.set(id, updated)
    this.forgetCached(id)
    return updated
  }

  /**
   * Load records from a parsed JSON document.
   * @param document - the parsed document.
   * @returns the store.
   */
  static fromJSON(document: unknown, options: Omit<VirtualKeyStoreOptions, 'records'> = {}): VirtualKeyStore {
    if (typeof document !== 'object' || document === null) return new VirtualKeyStore(options)
    const keys = (document as { keys?: unknown }).keys
    return new VirtualKeyStore({
      ...options,
      records: Array.isArray(keys) ? keys as VirtualKeyRecord[] : [],
    })
  }

  /** The persistable document (no plaintext, no derived plaintext). */
  toJSON(): { version: 1; keys: VirtualKeyRecord[] } {
    return { version: 1, keys: this.records.map(record => ({ ...record })) }
  }
}
