// SPDX-License-Identifier: Apache-2.0
/**
 * GatewayConfigBundle helpers for the integration suites.
 *
 * The bundle is the only distributed signature (six-key config design §3), so
 * a suite that exercises distributed policy, budget or registry state drives
 * the real admin surface: the write creates a draft, and the data plane only
 * installs a **validated, activated** version. These helpers keep that flow in
 * one place instead of duplicating four HTTP calls per case.
 */

import type { CliConfig } from '../../../packages/cli/src/config.ts'
import type { RunningControlPlane } from '../../../packages/cli/src/control.ts'
import { eventually } from './eventually.ts'
import type { EventuallyOptions } from './eventually.ts'

/** A control plane's bundle signing identity, as the data plane must pin it. */
export interface BundlePins {
  /** The config-bundle stream URL. */
  readonly url: string
  /** The bearer token the stream and ACK endpoints accept. */
  readonly token: string
  /** The signing key id, i.e. `control.configBundleKid`. */
  readonly kid: string
  /** The SPKI public key PEM the data plane pins, i.e. `control.configBundlePublicKey`. */
  readonly publicKey: string
}

/**
 * The `kid`/public-key pins a running control plane publishes.
 * @param control - a control plane with bundle signing enabled.
 * @returns the pins the data plane's `controlPlane.config` must carry.
 */
export function bundlePinsOf(control: RunningControlPlane, token: string): BundlePins {
  const kid = control.configBundleKid
  const publicKey = control.configBundlePublicKey
  if (kid === undefined || publicKey === undefined) {
    throw new Error('the control plane has no config-bundle signer; start it with deployEnv: dev or controlPlane.config.signingKey')
  }
  return { url: `${control.base}/admin/gateway-bundle/stream`, token, kid, publicKey }
}

/**
 * Add the one bundle channel to a hand-built data-plane config.
 *
 * The verification pin lives under `controlPlane.config` — the schema's only
 * pin home. `gatewayBundle` carries transport only: no `publicKeys`, no `kid`,
 * no `instanceId` (all three are startup errors).
 * @param config - the data-plane config to extend.
 * @param pins - the control plane's signing identity.
 * @param options - the cache path and fleet identity.
 * @returns the config with the bundle channel and its pin.
 */
export function withBundleChannel(
  config: CliConfig,
  pins: BundlePins,
  options: {
    readonly cachePath?: string
    readonly instanceId?: string
  } = {},
): CliConfig {
  return {
    ...config,
    instanceId: options.instanceId ?? config.instanceId ?? 'integration-data-plane',
    controlPlane: {
      ...(typeof config.controlPlane === 'object' && config.controlPlane !== null ? config.controlPlane : {}),
      config: {
        kid: pins.kid,
        publicKeys: { [pins.kid]: pins.publicKey },
      },
    },
    gatewayBundle: {
      url: pins.url,
      token: pins.token,
      ...(options.cachePath === undefined ? {} : { cachePath: options.cachePath }),
    },
  }
}

/** One row of the admin bundle-version list. */
export interface BundleVersionSummary {
  readonly version: number
  readonly state: 'draft' | 'validated' | 'active' | string
}

/** The admin headers the bundle routes take. */
function adminHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json',
  }
}

/**
 * Validate and activate the newest draft a write created.
 *
 * An admin write (a key issue, a policy edit, a registry publish) stages a
 * draft; the data plane never installs it until it is validated and activated.
 * This is the operator step the console performs, driven over the real API.
 * @param base - the control plane's base URL.
 * @param token - the admin token.
 * @param expectedActive - the version the caller believes is active.
 * @returns the activated version.
 */
export async function activateLatestDraft(
  base: string,
  token: string,
  expectedActive: number,
): Promise<number> {
  const headers = adminHeaders(token)
  const versionsResponse = await fetch(`${base}/admin/api/admin/bundle/versions`, { headers })
  if (!versionsResponse.ok) {
    throw new Error(`bundle versions answered ${versionsResponse.status}`)
  }
  const versions = await versionsResponse.json() as readonly BundleVersionSummary[]
  const draft = versions
    .filter(entry => entry.state === 'draft')
    .sort((left, right) => right.version - left.version)[0]
  if (draft === undefined) throw new Error('the admin write did not stage a bundle draft')
  const validated = await fetch(`${base}/admin/api/admin/bundle/versions/${draft.version}/validate`, {
    method: 'POST',
    headers,
    body: '{}',
  })
  if (!validated.ok) throw new Error(`bundle validate answered ${validated.status}`)
  const activated = await fetch(`${base}/admin/api/admin/bundle/versions/${draft.version}/activate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      expectedActive,
      reason: 'integration test activation',
      actor: 'integration-test',
    }),
  })
  if (!activated.ok) {
    throw new Error(`bundle activate answered ${activated.status}: ${await activated.text()}`)
  }
  return draft.version
}

/**
 * Poll until a predicate over the data-plane bundle status holds.
 *
 * The bundle status is `undefined` until the control plane has published one,
 * so a missing status is a "not yet" and not a failure.
 * @param status - a function returning the current bundle status.
 * @param check - the predicate to satisfy.
 * @param options - the deadline, the poll interval and the label.
 */
export async function eventuallyBundleStatus<T>(
  status: () => Promise<T | undefined>,
  check: (value: T) => boolean,
  options: EventuallyOptions = {},
): Promise<void> {
  await eventually(async () => {
    const value = await status()
    return value !== undefined && check(value)
  }, options)
}
