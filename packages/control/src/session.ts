// SPDX-License-Identifier: Apache-2.0
/**
 * The admin session.
 *
 * The SSO round trip ends in a session token the browser carries; the
 * control-plane API resolves it back into the caller's subject.
 *
 * **Why not a stateless signed cookie.** A signed cookie would remove the store
 * and look attractive, and it is wrong for the one operation the control plane
 * needs: revocation. When an administrator's role changes or leaves, the
 * session must stop working *now* — not when its signature expires. A
 * server-side record can be deleted; a self-contained token cannot. The store
 * is therefore authoritative, and it survives a restart.
 *
 * Two implementations share the seam: the in-memory store for a single
 * ephemeral process, and the SQLite store, which is the shipped default because
 * a restart-surviving session is the cheap half of HA. A Redis-backed store can
 * fill the same interface when a load-balanced fleet needs one.
 */

import { randomUUID } from 'node:crypto'
import { pickScope } from '@aifudogs/gateway-core'
import { subjectOfScope } from '@aifudogs/gateway-policy'
import type { Subject } from '@aifudogs/gateway-policy'
import type { FederatedClaims } from '@aifudogs/gateway-identity'
import type { SqlDatabase } from './sql.ts'

/** The default session lifetime: 8 hours. */
export const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60

/** A minted session. */
export interface AdminSession {
  /** The bearer token the browser carries. */
  readonly token: string
  /** When the session expires. */
  readonly expiresAt: number
}

/** The session store's contract. */
export interface SessionStore {
  /** Mint a session for a set of claims. */
  create(claims: FederatedClaims, ttlSeconds?: number): Promise<AdminSession>
  /** Resolve a token into a subject, or `undefined` when it is absent or stale. */
  resolve(token: string): Promise<Subject | undefined>
  /**
   * Slide a live session's expiry forward.
   *
   * The caller touches after a successful authenticated request, so an active
   * operator is not logged out mid-task while an idle session still expires.
   * @param token - the session token.
   * @param ttlSeconds - the new lifetime from now; defaults to the original.
   * @returns the refreshed session, or `undefined` when the token is absent or stale.
   */
  touch(token: string, ttlSeconds?: number): Promise<AdminSession | undefined>
  /**
   * Redeem a one-time token: return the claims it was minted for and consume
   * it, so a second redemption cannot succeed. Expired tokens return nothing.
   */
  consume(token: string): Promise<FederatedClaims | undefined>
  /**
   * Consume a one-time token and mint its replacement session atomically with
   * respect to subject revocation. A revocation therefore either deletes the
   * one-time token before this exchange or deletes the newly minted session
   * after it; no stale session can appear in the gap between the two calls.
   *
   * `expectedPrincipalId` preserves the bootstrap form's named-principal check
   * without exposing the token's claims before the exchange commits.
   */
  redeem(token: string, ttlSeconds?: number, expectedPrincipalId?: string): Promise<AdminSession | undefined>
  /** Revoke a session. */
  revoke(token: string): Promise<void>
  /**
   * Revoke every session a principal holds.
   *
   * This is the operation a role change or an offboarding runs. It is why the
   * session is a store record rather than a signed cookie.
   * @param principalId - the principal.
   * @param orgId - restrict to one organization, when given.
   * @returns how many sessions were revoked.
   */
  revokeAllForSubject(principalId: string, orgId?: string): Promise<number>
}

/**
 * Build the policy subject a set of federated claims denotes.
 *
 * The claims carry the chain: organization, department, team, project,
 * application. The roles become the subject's roles, so the RBAC layer can
 * grant on them.
 * @param claims - the claims.
 * @returns the subject.
 */
export function subjectFromClaims(claims: FederatedClaims): Subject {
  return subjectOfScope(
    pickScope(claims),
    claims.principalId,
    claims.principalType,
    claims.roles ?? [],
  )
}

/** The in-memory session store. */
export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, { claims: FederatedClaims; expiresAt: number; ttlSeconds: number }>()
  private readonly clock: () => number

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock
  }

  async create(claims: FederatedClaims, ttlSeconds = DEFAULT_SESSION_TTL_SECONDS): Promise<AdminSession> {
    const token = `sess_${randomUUID()}`
    const expiresAt = this.clock() + ttlSeconds * 1000
    this.sessions.set(token, { claims, expiresAt, ttlSeconds })
    return { token, expiresAt }
  }

  async resolve(token: string): Promise<Subject | undefined> {
    const session = this.sessions.get(token)
    if (session === undefined) return undefined
    if (this.clock() > session.expiresAt) {
      this.sessions.delete(token)
      return undefined
    }
    return subjectFromClaims(session.claims)
  }

  async touch(token: string, ttlSeconds?: number): Promise<AdminSession | undefined> {
    const session = this.sessions.get(token)
    if (session === undefined) return undefined
    if (this.clock() > session.expiresAt) {
      this.sessions.delete(token)
      return undefined
    }
    const ttl = ttlSeconds ?? session.ttlSeconds
    session.ttlSeconds = ttl
    session.expiresAt = this.clock() + ttl * 1000
    return { token, expiresAt: session.expiresAt }
  }

  async consume(token: string): Promise<FederatedClaims | undefined> {
    const session = this.sessions.get(token)
    if (session === undefined) return undefined
    this.sessions.delete(token)
    return this.clock() > session.expiresAt ? undefined : session.claims
  }

  async redeem(token: string, ttlSeconds = DEFAULT_SESSION_TTL_SECONDS, expectedPrincipalId?: string): Promise<AdminSession | undefined> {
    const session = this.sessions.get(token)
    if (session === undefined) return undefined
    this.sessions.delete(token)
    if (this.clock() > session.expiresAt) return undefined
    if (expectedPrincipalId !== undefined && session.claims.principalId !== expectedPrincipalId) return undefined
    return this.create(session.claims, ttlSeconds)
  }

  async revoke(token: string): Promise<void> {
    this.sessions.delete(token)
  }

  async revokeAllForSubject(principalId: string, orgId?: string): Promise<number> {
    let revoked = 0
    for (const [token, session] of this.sessions) {
      if (session.claims.principalId !== principalId) continue
      if (orgId !== undefined && session.claims.orgId !== orgId) continue
      this.sessions.delete(token)
      revoked++
    }
    return revoked
  }
}

/** The options the SQLite session store is built with. */
export interface SqliteSessionStoreOptions {
  /** The clock; defaults to the wall clock. */
  readonly clock?: () => number
  /** The token generator; defaults to a UUID-backed token. */
  readonly token?: () => string
}

/** One row of the session table. */
interface SessionRow {
  readonly token: string
  readonly claims: string
  readonly expires_at: number
  readonly ttl_seconds: number
}

/**
 * The restart-surviving session store.
 *
 * The table is created on first use, so a control plane that adopts the store
 * needs no separate migration step. Expired rows are removed on resolution
 * (lazily) and by {@link prune}, which the control plane can call on startup.
 */
export class SqliteSessionStore implements SessionStore {
  private readonly database: SqlDatabase
  private readonly clock: () => number
  private readonly mintToken: () => string
  private ready: Promise<void> | undefined
  /** Redemptions are serialized: node:sqlite allows one transaction at a time. */
  private consumeQueue: Promise<unknown> = Promise.resolve()

  constructor(database: SqlDatabase, options: SqliteSessionStoreOptions = {}) {
    this.database = database
    this.clock = options.clock ?? (() => Date.now())
    this.mintToken = options.token ?? (() => `sess_${randomUUID()}`)
  }

  /** Create the table once. */
  private async schema(): Promise<void> {
    this.ready ??= this.database.exec(`
CREATE TABLE IF NOT EXISTS admin_session (
  token TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  claims TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_session_principal ON admin_session (principal_id, org_id)
`).then(() => undefined)
    await this.ready
  }

  async create(claims: FederatedClaims, ttlSeconds = DEFAULT_SESSION_TTL_SECONDS): Promise<AdminSession> {
    await this.schema()
    const token = this.mintToken()
    const now = this.clock()
    const expiresAt = now + ttlSeconds * 1000
    await this.database.run(
      `INSERT INTO admin_session
         (token, principal_id, org_id, claims, expires_at, ttl_seconds, created_at, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [token, claims.principalId, claims.orgId, JSON.stringify(claims), expiresAt, ttlSeconds, now, now],
    )
    return { token, expiresAt }
  }

  async resolve(token: string): Promise<Subject | undefined> {
    await this.schema()
    const row = await this.database.get<SessionRow>(
      'SELECT token, claims, expires_at, ttl_seconds FROM admin_session WHERE token = ?',
      [token],
    )
    if (row === undefined) return undefined
    if (this.clock() > row.expires_at) {
      await this.database.run('DELETE FROM admin_session WHERE token = ?', [token])
      return undefined
    }
    return subjectFromClaims(JSON.parse(row.claims) as FederatedClaims)
  }

  async touch(token: string, ttlSeconds?: number): Promise<AdminSession | undefined> {
    await this.schema()
    const row = await this.database.get<SessionRow>(
      'SELECT token, claims, expires_at, ttl_seconds FROM admin_session WHERE token = ?',
      [token],
    )
    if (row === undefined) return undefined
    const now = this.clock()
    if (now > row.expires_at) {
      await this.database.run('DELETE FROM admin_session WHERE token = ?', [token])
      return undefined
    }
    const ttl = ttlSeconds ?? row.ttl_seconds
    const expiresAt = now + ttl * 1000
    await this.database.run(
      'UPDATE admin_session SET expires_at = ?, ttl_seconds = ?, last_seen = ? WHERE token = ?',
      [expiresAt, ttl, now, token],
    )
    return { token, expiresAt }
  }

  async consume(token: string): Promise<FederatedClaims | undefined> {
    await this.schema()
    const consume = this.serial(async () => this.database.transaction(async () => {
      const row = await this.database.get<SessionRow>(
        'SELECT claims, expires_at FROM admin_session WHERE token = ?',
        [token],
      )
      if (row === undefined) return undefined
      await this.database.run('DELETE FROM admin_session WHERE token = ?', [token])
      return this.clock() > row.expires_at ? undefined : JSON.parse(row.claims) as FederatedClaims
    }))
    return consume
  }

  async redeem(token: string, ttlSeconds = DEFAULT_SESSION_TTL_SECONDS, expectedPrincipalId?: string): Promise<AdminSession | undefined> {
    await this.schema()
    return this.serial(async () => this.database.transaction(async () => {
      const row = await this.database.get<SessionRow>(
        'SELECT claims, expires_at FROM admin_session WHERE token = ?',
        [token],
      )
      if (row === undefined) return undefined
      await this.database.run('DELETE FROM admin_session WHERE token = ?', [token])
      if (this.clock() > row.expires_at) return undefined
      const claims = JSON.parse(row.claims) as FederatedClaims
      if (expectedPrincipalId !== undefined && claims.principalId !== expectedPrincipalId) return undefined
      const minted = this.mintToken()
      const now = this.clock()
      const expiresAt = now + ttlSeconds * 1000
      await this.database.run(
        `INSERT INTO admin_session (token, principal_id, org_id, claims, expires_at, ttl_seconds, created_at, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [minted, claims.principalId, claims.orgId, JSON.stringify(claims), expiresAt, ttlSeconds, now, now],
      )
      return { token: minted, expiresAt }
    }))
  }

  /**
   * Serialize one redemption transaction.
   *
   * `node:sqlite` allows one transaction at a time, and a redemption must not
   * interleave with another: the row read, the delete and (for `redeem`) the
   * insert form one atomic step.
   */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.consumeQueue.then(work)
    this.consumeQueue = next.catch(() => undefined)
    return next
  }

  async revoke(token: string): Promise<void> {
    await this.schema()
    await this.database.run('DELETE FROM admin_session WHERE token = ?', [token])
  }

  async revokeAllForSubject(principalId: string, orgId?: string): Promise<number> {
    await this.schema()
    return orgId === undefined
      ? this.database.run('DELETE FROM admin_session WHERE principal_id = ?', [principalId])
      : this.database.run('DELETE FROM admin_session WHERE principal_id = ? AND org_id = ?', [principalId, orgId])
  }

  /**
   * Delete every expired session.
   * @returns how many rows were removed.
   */
  async prune(): Promise<number> {
    await this.schema()
    return this.database.run('DELETE FROM admin_session WHERE expires_at < ?', [this.clock()])
  }
}
