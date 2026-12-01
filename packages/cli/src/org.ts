// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs org` - the org tree and its kind registry (D80, D84).
 *
 * The tree lives in the control plane, so this command is an admin-API client,
 * not a file editor: a tenant's kinds are data and an org unit may be of any
 * kind, which is exactly what a CLI cannot enumerate for itself.
 *
 * The token is the control plane's admin token. It is refused when the URL is
 * not loopback and no token is supplied, because a write to a remote control
 * plane without a credential cannot succeed and failing late would look like a
 * server fault.
 */

import { AdminApiError, createAdminClient } from './admin-client.ts'
import { printJson } from './output.ts'

/** The org command's shape. */
export interface OrgCommandShape {
  readonly sub: 'kinds' | 'units'
  readonly action: 'list' | 'add' | 'remove' | 'rename'
  readonly json: boolean
  readonly url?: string
  readonly token?: string
  readonly unitKind?: string
  readonly segment?: string
  readonly parents?: readonly string[]
  readonly rank?: number
  readonly singleton?: boolean
  readonly parentId?: string
  readonly id?: string
  readonly name?: string
}

/** One row of the tenant's kind registry, as the admin API returns it. */
interface KindRow {
  readonly kind: string
  readonly segment: string
  readonly allowedParents: readonly string[]
  readonly rank: number
  readonly singletonPerParent: boolean
}

/** The options `runOrg` takes. */
export interface RunOrgOptions {
  /** The control plane's base URL. */
  readonly url: string
  /** The admin token, when one is configured. */
  readonly token?: string
  /** The fetch implementation; injectable for tests. */
  readonly fetch?: typeof fetch
  /** The human-readable renderer; injectable for tests. */
  readonly write?: (line: string) => void
  /** The JSON renderer; injectable for tests. */
  readonly writeJson?: (value: unknown) => void
}

/** One control-plane failure, with the status the server returned. */
export class OrgRequestError extends AdminApiError {
  constructor(
    status: number,
    message: string,
    path: string,
  ) {
    super(status, undefined, message, {}, 'GET', path)
    this.name = 'OrgRequestError'
  }
}

/**
 * Call the admin API once.
 *
 * The body is always JSON and the token is always a bearer: the control plane's
 * admin surface takes neither a query token nor a form body.
 * @param options - the run options.
 * @param method - the HTTP method.
 * @param path - the path under the admin API.
 * @param body - the JSON body, when the call has one.
 * @returns the parsed response.
 */
async function call(
  options: RunOrgOptions,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<unknown> {
  const client = createAdminClient({
    baseUrl: options.url,
    token: options.token,
    timeoutMs: 10_000,
    fetch: options.fetch,
  })
  try {
    return await client.call(method, path, body)
  } catch (error) {
    // The org surface keeps its status-bearing error; the message is the
    // decoded refusal or `HTTP <status>`, exactly as before.
    if (error instanceof AdminApiError) {
      throw new OrgRequestError(error.status, error.message, path)
    }
    throw error
  }
}

/**
 * Run `aifudogs org ...`.
 * @param command - the parsed command.
 * @param options - the URL, the token and the renderers.
 * @returns the exit code.
 */
export async function runOrg(command: OrgCommandShape, options: RunOrgOptions): Promise<number> {
  const write = options.write ?? ((line: string) => console.log(line))
  const writeJson = options.writeJson ?? printJson
  const base = '/admin/api/admin/org'

  if (command.sub === 'kinds') {
    if (command.action === 'rename') {
      throw new Error('a kind is not renamed: delete it and define the new one, so no node silently changes kind')
    }
    if (command.action === 'list') {
      const kinds = await call(options, 'GET', `${base}/kinds`) as readonly KindRow[]
      if (command.json) writeJson(kinds)
      else for (const kind of kinds) {
        write(`${kind.kind.padEnd(14)} ${kind.segment.padEnd(12)} ${kind.allowedParents.length === 0 ? 'root' : kind.allowedParents.join(',')}${kind.singletonPerParent ? '  (one per parent)' : ''}`)
      }
      return 0
    }
    if (command.action === 'add') {
      if (command.unitKind === undefined || command.segment === undefined) {
        throw new Error('a kind needs --kind and --segment')
      }
      const created = await call(options, 'POST', `${base}/kinds`, {
        kind: command.unitKind,
        segment: command.segment,
        allowedParents: command.parents ?? [],
        rank: command.rank ?? 99,
        ...(command.singleton === true ? { singletonPerParent: true } : {}),
      })
      if (command.json) writeJson(created)
      else write(`defined the kind ${command.unitKind} (segment ${command.segment})`)
      return 0
    }
    if (command.unitKind === undefined) throw new Error('which kind? pass --kind')
    await call(options, 'DELETE', `${base}/kinds/${encodeURIComponent(command.unitKind)}`)
    if (command.json) writeJson({ deleted: command.unitKind })
    else write(`deleted the kind ${command.unitKind}`)
    return 0
  }

  if (command.action === 'list') {
    const units = await call(options, 'GET', `${base}/units`)
    if (command.json) writeJson(units)
    else for (const unit of units as readonly { id: string; kind: string; path: string }[]) {
      write(`${unit.kind.padEnd(14)} ${unit.path}`)
    }
    return 0
  }
  if (command.action === 'add') {
    if (command.parentId === undefined || command.unitKind === undefined || command.name === undefined) {
      throw new Error('a unit needs --parent, --kind and --name')
    }
    const created = await call(options, 'POST', `${base}/units`, {
      parentId: command.parentId,
      kind: command.unitKind,
      name: command.name,
      ...(command.id !== undefined ? { id: command.id } : {}),
    })
    if (command.json) writeJson(created)
    else {
      const unit = created as { id: string; path: string }
      write(`created ${unit.id} at ${unit.path}`)
    }
    return 0
  }
  if (command.id === undefined) throw new Error('which unit? pass --id')
  if (command.action === 'rename') {
    if (command.name === undefined) throw new Error('a rename needs --name')
    const renamed = await call(options, 'PATCH', `${base}/units/${encodeURIComponent(command.id)}`, { name: command.name })
    if (command.json) writeJson(renamed)
    else write(`renamed ${command.id} to ${command.name}`)
    return 0
  }
  const removed = await call(options, 'DELETE', `${base}/units/${encodeURIComponent(command.id)}`)
  if (command.json) writeJson(removed)
  else {
    const outcome = (removed as { outcome?: string } | undefined)?.outcome ?? 'deleted'
    write(`${outcome === 'deactivated' ? 'deactivated' : 'deleted'} ${command.id}`)
  }
  return 0
}
