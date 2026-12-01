// SPDX-License-Identifier: Apache-2.0
/**
 * Ed25519 checkpoint signing (D58).
 *
 * The signature is what makes an anchor portable: an unsigned checkpoint only
 * proves something to a verifier that already trusts the store it came from.
 * Ed25519 over the canonical payload gives an auditor on another machine a
 * check that needs only the public key — no access to the control plane.
 *
 * Nothing here is a KMS. The production deployment may swap the
 * {@link CheckpointSigner} seam for a KMS adapter; the record format and the
 * canonical payload do not change, only where the private key lives.
 *
 * **Pin the trust root.** A keyring that ships beside the anchor log is itself
 * writable, so a substituted key forges everything. {@link CheckpointKeyring}
 * can pin public-key fingerprints; an unknown `kid` is a failure, never "trust
 * the new key".
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { sign as signWith, verify as verifyWith } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import type { CheckpointAlgorithm, CheckpointSigner, CheckpointVerifier } from './checkpoint.ts'

/** A fresh Ed25519 key pair, PEM-encoded. */
export interface Ed25519KeyPair {
  /** The private key (PKCS#8 PEM). Keep it out of the repository. */
  readonly privateKeyPem: string
  /** The public key (SPKI PEM) — the part that may be published. */
  readonly publicKeyPem: string
}

/** One trusted key: the identity the checkpoint names and its public key. */
export interface TrustedKey {
  /** The key identity written into `checkpoint.kid`. */
  readonly kid: string
  /** The public key, PEM. */
  readonly publicKey: string
}

/** Options for {@link CheckpointKeyring}. */
export interface CheckpointKeyringOptions {
  /** The keys that may sign checkpoints. */
  readonly keys: readonly TrustedKey[]
  /**
   * The fingerprints that are trusted out of band (`sha256:…`). When supplied,
   * every key must match one — a key swapped into the keyring fails at startup
   * rather than verifying forged anchors later.
   */
  readonly pinnedFingerprints?: readonly string[]
}

/** Raised when signing material is unusable. */
export class AuditSigningError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuditSigningError'
  }
}

/**
 * Generate a new Ed25519 key pair.
 * @returns the PEM pair.
 */
export function generateEd25519KeyPair(): Ed25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

/**
 * The stable fingerprint of a public key, for configuration pinning.
 * @param publicKey - a PEM string or a key object.
 * @returns `sha256:<hex>` over the SPKI DER encoding.
 */
export function publicKeyFingerprint(publicKey: string | KeyObject): string {
  const key = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey
  const der = key.export({ type: 'spki', format: 'der' })
  return `sha256:${createHash('sha256').update(der).digest('hex')}`
}

/** An Ed25519 signer over a private key. */
export class Ed25519Signer implements CheckpointSigner {
  /** The algorithm recorded on every checkpoint this signer publishes. */
  readonly alg: CheckpointAlgorithm = 'Ed25519'
  /** The key identity recorded on every checkpoint. */
  readonly kid: string
  private readonly key: KeyObject

  /**
   * @param options - the private key (PEM or key object) and its `kid`.
   * @throws AuditSigningError - when the key is not an Ed25519 private key.
   */
  constructor(options: { readonly privateKey: string | KeyObject; readonly kid: string }) {
    if (options.kid.length === 0) throw new AuditSigningError('a signing key needs a `kid`')
    const key = loadKey(options.privateKey, 'signing')
    if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
      throw new AuditSigningError('the checkpoint signer must be an Ed25519 private key')
    }
    this.key = key
    this.kid = options.kid
  }

  /**
   * Sign a canonical payload.
   * @param canonical - the canonical JSON text.
   * @returns the base64 signature.
   */
  sign(canonical: string): string {
    return signWith(null, Buffer.from(canonical, 'utf8'), this.key).toString('base64')
  }
}

/** An Ed25519 verifier over a public key. */
export class Ed25519Verifier implements CheckpointVerifier {
  /** The algorithm this verifier understands. */
  readonly alg: CheckpointAlgorithm = 'Ed25519'
  /** The key identity this verifier holds. */
  readonly kid: string
  private readonly key: KeyObject
  private readonly fingerprintHex: string

  /**
   * @param options - the public key (PEM or key object) and its `kid`.
   * @throws AuditSigningError - when the key is not an Ed25519 public key.
   */
  constructor(options: { readonly publicKey: string | KeyObject; readonly kid: string }) {
    if (options.kid.length === 0) throw new AuditSigningError('a verification key needs a `kid`')
    const key = loadKey(options.publicKey, 'verification')
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
      throw new AuditSigningError('the checkpoint verifier must be an Ed25519 public key')
    }
    this.key = key
    this.kid = options.kid
    this.fingerprintHex = publicKeyFingerprint(key)
  }

  /** The key's `sha256:…` fingerprint, for pinning. */
  get fingerprint(): string {
    return this.fingerprintHex
  }

  /**
   * Verify a signature.
   * @param canonical - the canonical JSON text.
   * @param signature - the base64 signature.
   * @param kid - the key the checkpoint names; a different key is a refusal.
   * @returns true when the signature is valid.
   */
  verify(canonical: string, signature: string, kid?: string): boolean {
    if (kid !== undefined && kid !== this.kid) return false
    try {
      return verifyWith(null, Buffer.from(canonical, 'utf8'), this.key, Buffer.from(signature, 'base64'))
    } catch {
      // A malformed signature is a failed verification, not a crash.
      return false
    }
  }
}

/** A verifier that selects the key a checkpoint names from a trusted key set. */
export class CheckpointKeyring implements CheckpointVerifier {
  private readonly verifiers = new Map<string, Ed25519Verifier>()

  /**
   * @param options - the trusted keys and the fingerprints pinned out of band.
   * @throws AuditSigningError - on a duplicate `kid` or an unpinned key.
   */
  constructor(options: CheckpointKeyringOptions) {
    const pinned = options.pinnedFingerprints === undefined ? undefined : new Set(options.pinnedFingerprints)
    for (const key of options.keys) {
      if (this.verifiers.has(key.kid)) {
        throw new AuditSigningError(`duplicate checkpoint key \`${key.kid}\``)
      }
      const verifier = new Ed25519Verifier({ publicKey: key.publicKey, kid: key.kid })
      if (pinned !== undefined && !pinned.has(verifier.fingerprint)) {
        throw new AuditSigningError(
          `checkpoint key \`${key.kid}\` (${verifier.fingerprint}) is not in audit.trustedKeys`,
        )
      }
      this.verifiers.set(key.kid, verifier)
    }
  }

  /** The key identities this keyring holds. */
  get kids(): readonly string[] {
    return [...this.verifiers.keys()]
  }

  /**
   * The verifier for a checkpoint's `kid`, when it is trusted.
   * @param kid - the key identity the checkpoint names.
   * @returns the verifier, or `undefined` for an unknown key.
   */
  verifierFor(kid: string | undefined): Ed25519Verifier | undefined {
    if (kid === undefined) return undefined
    return this.verifiers.get(kid)
  }

  /**
   * Verify a signature with the key the checkpoint names.
   * @param canonical - the canonical JSON text.
   * @param signature - the base64 signature.
   * @param kid - the key identity; unknown means false.
   * @returns true when the signature is valid.
   */
  verify(canonical: string, signature: string, kid?: string): boolean {
    return this.verifierFor(kid)?.verify(canonical, signature, kid) ?? false
  }
}

/**
 * Load a PEM key, or accept a key object as-is.
 *
 * An unreadable key is a startup failure with a name, not an OpenSSL error
 * surfacing at the first signature.
 * @param key - the PEM text or key object.
 * @param purpose - the role, for the message.
 * @returns the key object.
 * @throws AuditSigningError - when the PEM cannot be decoded.
 */
function loadKey(key: string | KeyObject, purpose: 'signing' | 'verification'): KeyObject {
  if (typeof key !== 'string') return key
  try {
    return purpose === 'signing' ? createPrivateKey(key) : createPublicKey(key)
  } catch (error) {
    throw new AuditSigningError(
      `the checkpoint ${purpose} key is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
