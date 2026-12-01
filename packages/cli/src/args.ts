// SPDX-License-Identifier: Apache-2.0
/**
 * The CLI argument parser.
 *
 * Every command parses into a **discriminated union**, so an unknown flag or a
 * missing subcommand is a typed failure at the boundary rather than an
 * `undefined` used three functions later.
 */

import { t as defaultT } from '@aifudogs/gateway-i18n'

/** A translation function; injectable so the parser is testable before i18n init. */
export type Translate = (key: string, params?: Readonly<Record<string, string | number>>) => string

/** The subcommands of `aifudogs config <sub>` that own a signed bundle. */
export const CONFIG_BUNDLE_SUBS = [
  'import', 'export', 'diff', 'validate', 'publish', 'activate', 'rollback', 'history',
  'get', 'set', 'unset', 'dump',
] as const

/** The union of {@link CONFIG_BUNDLE_SUBS}. */
export type ConfigBundleSub = (typeof CONFIG_BUNDLE_SUBS)[number]

/**
 * One command variant of the shipped surface (decision 2).
 *
 * This table is the **one inventory**. The help text, the guide's CLI
 * reference and `scripts/verify-cli-json.ts` are compared with it by
 * `cli-surface-coverage.spec.ts`, so a variant cannot be added to one without
 * the others, and a `--json` output cannot ship without saying who owns its
 * shape.
 */
export interface CommandEntry {
  /** The top-level verb (`serve`, `config`, …). */
  readonly name: string
  /** The subcommand; absent for a verb that takes none. */
  readonly sub?: string
  /** Whether the variant declares a `--json` machine contract. */
  readonly json: boolean
  /**
   * The `docs/schemas/<id>.json` the `--json` output validates against.
   * Exactly one of `schemaId` and `serialisedBy` is set when `json` is true.
   */
  readonly schemaId?: string
  /**
   * The subsystem that serialises the output when the CLI does not own a
   * schema. Its value is the reason: it names the owner, so an unschematized
   * `--json` variant can only exist by naming where its shape comes from.
   */
  readonly serialisedBy?: string
  /**
   * The flags the usage line must show for this variant.
   *
   * This is the *contractual* set — the flags that change what the command
   * does — not every token the parser tolerates. The parser stays the
   * behavioural owner; the help text and the guide must show these.
   */
  readonly flags: readonly string[]
}

/** The shared connection flags of every control-plane-backed command. */
const REMOTE = ['--config', '--url', '--token', '--json'] as const

/** The key a command variant is addressed by: `verb` or `verb:sub`. */
export function commandKey(entry: { readonly name: string; readonly sub?: string }): string {
  return entry.sub === undefined ? entry.name : `${entry.name}:${entry.sub}`
}

/** The declared command surface; one entry per variant the help must render. */
export const COMMANDS: readonly CommandEntry[] = [
  { name: 'serve', json: false, flags: ['--only', '--host', '--port', '--config', '--registry', '--force-prune-bundles'] },
  { name: 'admin', json: false, flags: ['--only', '--host', '--port', '--config', '--registry', '--no-open', '--force-prune-bundles'] },
  { name: 'doctor', json: true, schemaId: 'doctor', flags: ['--config', '--registry', '--json', '--strict'] },
  { name: 'vendor', json: true, schemaId: 'vendor', flags: ['--json'] },
  { name: 'version', json: true, schemaId: 'version', flags: ['--json'] },

  // `config check` is its own machine contract; `config dump` carries the
  // plain document and the opt-in provenance wrapper.
  { name: 'config', sub: 'check', json: true, schemaId: 'config-check', flags: ['--config', '--json', '--yaml'] },
  { name: 'config', sub: 'dump', json: true, schemaId: 'config', flags: ['--config', '--json', '--yaml'] },
  {
    name: 'config',
    sub: 'dump',
    json: true,
    schemaId: 'config-provenance',
    flags: ['--provenance', '--config', '--json'],
  },

  // The signed bundle lifecycle. `import`/`export`/`validate`/`activate`/
  // `rollback`/`history` print the control plane's own response: its shape is
  // the control-plane contract (gated by the OpenAPI/bundle work), not a CLI
  // document, so the CLI adds no second schema for it here.
  {
    name: 'config',
    sub: 'import',
    json: true,
    serialisedBy: 'the control plane bundle API (POST /admin/api/admin/bundle/drafts)',
    flags: ['--file', '--from', ...REMOTE],
  },
  {
    name: 'config',
    sub: 'export',
    json: true,
    serialisedBy: 'the control plane bundle API (GET /admin/api/admin/bundle)',
    flags: ['--out', ...REMOTE],
  },
  { name: 'config', sub: 'diff', json: true, schemaId: 'config-diff', flags: ['--file', '--version', '--against', ...REMOTE] },
  {
    name: 'config',
    sub: 'validate',
    json: true,
    serialisedBy: 'the control plane bundle API (POST /bundle/versions/<n>/validate)',
    flags: ['--version', ...REMOTE],
  },
  {
    name: 'config',
    sub: 'publish',
    json: true,
    serialisedBy: 'the control plane bundle API (GET /bundle/mode, POST /bundle/publish)',
    flags: ['--reason', '--yes', ...REMOTE],
  },
  {
    name: 'config',
    sub: 'activate',
    json: true,
    serialisedBy: 'the control plane bundle API (POST /bundle/versions/<n>/activate)',
    flags: ['--version', '--reason', '--expected-active', '--approver', '--yes', ...REMOTE],
  },
  {
    name: 'config',
    sub: 'rollback',
    json: true,
    serialisedBy: 'the control plane bundle API (POST /bundle/versions/<n>/rollback)',
    flags: ['--to', '--reason', '--expected-active', '--approver', '--yes', '--force', ...REMOTE],
  },
  {
    name: 'config',
    sub: 'history',
    json: true,
    serialisedBy: 'the control plane bundle API (GET /admin/api/admin/bundle/versions)',
    flags: [...REMOTE],
  },
  { name: 'config', sub: 'get', json: true, schemaId: 'config-get', flags: ['--file', '--version', ...REMOTE] },
  { name: 'config', sub: 'set', json: true, schemaId: 'config-mutation', flags: ['--file', '--out', '--config', '--json'] },
  { name: 'config', sub: 'unset', json: true, schemaId: 'config-mutation', flags: ['--file', '--out', '--config', '--json'] },

  // Declarative budget seeding and snapshot inspection. `show`/`verify` share
  // one result shape; `sync` reports either a dry-run plan or the applied
  // counts, so its schema accepts both.
  { name: 'budgets', sub: 'sync', json: true, schemaId: 'budgets-sync', flags: ['--file', '--dry-run', ...REMOTE] },
  { name: 'budgets', sub: 'show', json: true, schemaId: 'budgets-show', flags: [...REMOTE] },
  { name: 'budgets', sub: 'verify', json: true, schemaId: 'budgets-verify', flags: ['--file', '--json'] },

  // Keys. The list row is the control key service's public record; `create`
  // adds the one-time secret and `rotate`/`revoke` are pinned by their own
  // schemas. `show`/`update` print that same record, and `migrate-entitlements`
  // prints the migration result, whose shape the key service owns.
  { name: 'keys', sub: 'list', json: true, schemaId: 'keys', flags: ['--config', '--identity', '--url', '--token', '--offline', '--json'] },
  {
    name: 'keys',
    sub: 'create',
    json: true,
    schemaId: 'key-created',
    flags: ['--name', '--model', '--virtual-model', '--operations', '--budget-tag', '--identity', '--url', '--token', '--offline', '--json'],
  },
  {
    name: 'keys',
    sub: 'update',
    json: true,
    serialisedBy: 'the control-plane key service public record (keys.ts keyDocument)',
    flags: ['--name', '--model', '--virtual-model', '--operations', '--budget-tag', '--url', '--token', '--offline', '--json'],
  },
  {
    name: 'keys',
    sub: 'show',
    json: true,
    serialisedBy: 'the control-plane key service public record (keys.ts keyDocument)',
    flags: ['--url', '--token', '--offline', '--json'],
  },
  { name: 'keys', sub: 'rotate', json: true, schemaId: 'key-rotated', flags: ['--id', '--overlap-ms', '--url', '--token', '--offline', '--json'] },
  { name: 'keys', sub: 'revoke', json: true, schemaId: 'key-revoked', flags: ['--id', '--url', '--token', '--offline', '--json'] },
  {
    name: 'keys',
    sub: 'migrate-entitlements',
    json: true,
    serialisedBy: 'the control-plane key service migration result',
    flags: ['--virtual-model', '--operations', '--actor', '--dry-run', '--apply', '--json'],
  },

  // The org tree is a control-plane admin-API client (D80, D84): every output is
  // the plane's document, so the route contract owns the shape.
  {
    name: 'org',
    sub: 'kinds',
    json: true,
    serialisedBy: 'the control-plane org admin API (/admin/api/admin/org/kinds)',
    flags: ['--url', '--token', '--parent', '--kind', '--segment', '--parents', '--rank', '--singleton', '--json'],
  },
  {
    name: 'org',
    sub: 'units',
    json: true,
    serialisedBy: 'the control-plane org admin API (/admin/api/admin/org/units)',
    flags: ['--url', '--token', '--parent', '--kind', '--name', '--json'],
  },

  // Cache and registry are local projections over the registry package.
  {
    name: 'cache',
    sub: 'lint',
    json: true,
    schemaId: 'cache-lint',
    flags: ['--config', '--registry', '--json'],
  },
  {
    name: 'cache',
    sub: 'advisor',
    json: true,
    serialisedBy: 'the cache advisor report (commands/cache.ts)',
    flags: ['--model', '--prefix-tokens', '--calls', '--registry', '--json'],
  },
  {
    name: 'cache',
    sub: 'purge',
    json: true,
    serialisedBy: 'the control-plane cache purge record',
    flags: ['--namespace', '--actor', '--json'],
  },
  {
    name: 'registry',
    sub: 'discover',
    json: true,
    serialisedBy: 'the provider discovery result (commands/registry.ts)',
    flags: ['--provider', '--base-url', '--credential-ref', '--registry', '--config', '--json'],
  },
  {
    name: 'registry',
    sub: 'generate',
    json: true,
    serialisedBy: 'the generated registry draft (commands/registry.ts)',
    flags: ['--provider', '--from', '--catalogue', '--capabilities', '--capability', '--out', '--json'],
  },
  {
    name: 'registry',
    sub: 'group',
    json: true,
    serialisedBy: 'the canonicalId report (commands/registry.ts)',
    flags: ['--registry', '--config', '--write', '--out', '--json'],
  },
  {
    name: 'registry',
    sub: 'virtual-models',
    json: true,
    serialisedBy: 'the virtual-model catalogue report (commands/registry.ts)',
    flags: ['--registry', '--config', '--json'],
  },
  { name: 'registry', sub: 'validate', json: true, schemaId: 'registry-validation', flags: ['--registry', '--config', '--json'] },

  // The audit family's error/verdict shapes are stable without a ledger.
  { name: 'audit', sub: 'export-pack', json: true, schemaId: 'audit-export-pack', flags: ['--out', '--key', '--unsigned', '--config', '--json'] },
  { name: 'audit', sub: 'verify', json: true, schemaId: 'audit-verify', flags: ['--json'] },
  {
    name: 'audit',
    sub: 'status',
    json: true,
    serialisedBy: 'the evidence-publisher health report (audit-verify.ts)',
    flags: ['--config', '--json'],
  },

  { name: 'control', sub: 'serve', json: false, flags: ['--host', '--port', '--config', '--registry'] },
  {
    name: 'control',
    sub: 'reconcile',
    json: true,
    schemaId: 'reconcile-status',
    flags: ['--period', '--invoice', '--accept', '--status', '--actor', '--threshold', '--org', '--timezone', '--json'],
  },
  {
    name: 'control',
    sub: 'audit-prune',
    json: true,
    serialisedBy: 'the audit-prune report (audit-prune.ts)',
    flags: ['--before', '--actor', '--org', '--json'],
  },
  {
    name: 'control',
    sub: 'upgrade-registry-bundle',
    json: true,
    serialisedBy: 'the registry bundle upgrade plan (upgrade-registry.ts)',
    flags: ['--dry-run', '--apply', '--actor', '--json'],
  },
]

/** The `--json` variants that declare a CLI-owned schema. */
export function jsonSchemaEntries(): readonly CommandEntry[] {
  return COMMANDS.filter(entry => entry.schemaId !== undefined)
}

/** The ids `docs/schemas/` must hold, one per CLI-owned `--json` output. */
export function jsonSchemaIds(): readonly string[] {
  return [...new Set(jsonSchemaEntries().map(entry => entry.schemaId!))]
}

/** Every distinct command key the shipped surface declares, in inventory order. */
export function commandKeys(): readonly string[] {
  return [...new Set(COMMANDS.map(commandKey))]
}

/** The union of the contractual flags, `--` prefixed and sorted. */
export function commandFlags(): readonly string[] {
  return [...new Set(COMMANDS.flatMap(entry => entry.flags))].sort()
}

/** A usage error with a suggested next command. */
export class UsageError extends Error {
  /** The next command to run. */
  readonly next: string

  constructor(message: string, next: string) {
    super(message)
    this.name = 'UsageError'
    this.next = next
  }
}

/** A parsed command. */
export type Command =
  | { readonly kind: 'help' }
  | { readonly kind: 'version'; readonly json: boolean }
  | {
    readonly kind: 'doctor'
    readonly json: boolean
    /** Promote a `warn` to a failure, so only an all-`ok` run exits 0. */
    readonly strict: boolean
    readonly config?: string
    readonly registry?: string
  }
  | { readonly kind: 'config'; readonly sub: 'check' | 'dump'; readonly json: boolean; readonly yaml: boolean; readonly path?: string }
  | {
    /**
     * Signed `GatewayConfigBundle` lifecycle. The control plane owns
     * the Ed25519 key, so `--key` is a usage error on every subcommand.
     */
    readonly kind: 'configBundle'
    readonly sub: ConfigBundleSub
    readonly json: boolean
    /** Required outside `deployEnv: dev` for activate/rollback. */
    readonly yes: boolean
    readonly config?: string
    readonly url?: string
    readonly token?: string
    /** The managed YAML document read by import/diff/set/unset/dump. */
    readonly file?: string
    /** `--from N`: seed a draft from version N. */
    readonly from?: number
    readonly version?: number
    readonly against?: number
    /** `--to N`: the version a **rollback** restores (activate uses `--version`). */
    readonly to?: number
    readonly expectedActive?: number
    readonly reason?: string
    readonly approver?: string
    /**
     * `rollback --force`: republish the old bundle even though it drops
     * credentials the active bundle carries. Without it the control plane
     * refuses and lists the keys that would disappear.
     */
    readonly force?: boolean
    /** The dotted path for get/set/unset. */
    readonly path?: string
    /** The scalar value for set. */
    readonly value?: string
    /** Write export/set/unset output here instead of stdout (`diff` ignores it). */
    readonly out?: string
  }
  | {
    /** Budget seeding and signed-snapshot provenance, over the control API. */
    readonly kind: 'budgets'
    readonly sub: 'sync' | 'show' | 'verify'
    readonly json: boolean
    /** The declarative `budgets.yaml`; required by `sync`. */
    readonly file?: string
    /** The deployment config; locates the signer and the snapshot cache. */
    readonly config?: string
    /** Control-plane base URL override. */
    readonly url?: string
    /** Admin bearer token override. */
    readonly token?: string
    /** Print the convergence plan without writing anything. */
    readonly dryRun: boolean
  }
  | {
    readonly kind: 'keys'
    readonly sub: 'list' | 'create' | 'update' | 'show' | 'rotate' | 'revoke' | 'migrate-entitlements'
    readonly json: boolean
    /** The deployment config; it locates both the registry and the control database. */
    readonly config?: string
    /** The legacy local identity document; its presence selects that store. */
    readonly identity?: string
    /** The control plane whose listener owns publication; defaults to the configured one. */
    readonly url?: string
    /** Admin bearer token override. */
    readonly token?: string
    /** Write the store directly instead of asking the listener to publish. */
    readonly offline: boolean
    readonly id?: string
    readonly name?: string
    readonly org?: string
    readonly department?: string
    readonly team?: string
    readonly project?: string
    readonly application?: string
    /** The budget tags the key is gated by; 0-N, flat. */
    readonly budgetTags: readonly string[]
    /** The direct model refs, `<provider>/<model>`; 0-N. */
    readonly models: readonly string[]
    /** The virtual models the key may call by address; 0-N. */
    readonly virtualModels: readonly string[]
    /** The operations the key may invoke; 0-N, or the literal `All`. */
    readonly operations: readonly string[]
    /** Clear the model axis on update. */
    readonly noModels: boolean
    /** Clear the virtual-model axis on update. */
    readonly noVirtualModels: boolean
    /** Clear the operation axis on update. */
    readonly noOperations: boolean
    /** Clear the budget-tag axis on update. */
    readonly noBudgetTags: boolean
    /** The human the entitlement migration is attributed to. */
    readonly actor?: string
    /** Whether the entitlement migration writes; absent means a dry run. */
    readonly apply: boolean
    /** A materialized org-unit path for a tenant-defined kind (D26). */
    readonly path?: string
    /** The org unit the key names (D81); the open form of the four legacy flags. */
    readonly unit?: string
    /** The kind of node to create when `--unit`/`--path` names a new one. */
    readonly unitKind?: string
    /** The caller's permitted data-residency region (D74). */
    readonly dataRegion?: string
    readonly overlapMs?: number
  }
  | {
    /**
     * The org tree and its kind registry, over the control plane's admin API.
     *
     * D80/D84: the kinds are data and an org unit may be of any kind, so the
     * CLI cannot enumerate them - it lists them from the plane.
     */
    readonly kind: 'org'
    readonly sub: 'kinds' | 'units'
    readonly action: 'list' | 'add' | 'remove' | 'rename'
    readonly json: boolean
    /** The control plane's base URL; defaults to the configured listener. */
    readonly url?: string
    /** The admin token; defaults to `AIFUDOGS_CONTROL_ADMIN_KEY`. */
    readonly token?: string
    /** The kind to create (`--kind`). */
    readonly unitKind?: string
    /** The path segment a new kind renders as. */
    readonly segment?: string
    /** The kinds a new kind may sit under. */
    readonly parents?: readonly string[]
    readonly rank?: number
    readonly singleton?: boolean
    /** The parent node a new unit sits under. */
    readonly parentId?: string
    readonly id?: string
    readonly name?: string
  }
  | {
    readonly kind: 'cache'
    readonly sub: 'lint' | 'advisor' | 'purge'
    readonly json: boolean
    /** The prompt file `lint` reads; `-` is stdin. */
    readonly file?: string
    /** The model whose rate card `advisor` prices against. */
    readonly model?: string
    readonly prefixTokens?: number
    readonly calls?: number
    /** The namespace `purge` clears. */
    readonly namespace?: string
    /** The operator recorded on a purge. */
    readonly actor?: string
    readonly config?: string
    readonly registry?: string
  }
  | {
    readonly kind: 'serve'
    readonly host?: string
    readonly port?: number
    readonly config?: string
    /** An explicit registry path; overrides the one the config implies. */
    readonly registry?: string
    /** `both` (default) starts the control plane and the data plane. */
    readonly only?: 'data-plane' | 'control-plane'
    /** Force-prune validated bundle versions outside the retention window at startup. */
    readonly forcePruneBundles?: boolean
  }
  | {
    readonly kind: 'admin'
    readonly host?: string
    readonly port?: number
    readonly config?: string
    /** An explicit registry path; overrides the one the config implies. */
    readonly registry?: string
    readonly only?: 'data-plane' | 'control-plane'
    /** `--no-open` keeps the console URL in the log instead of launching a browser. */
    readonly noOpen: boolean
    /** Force-prune validated bundle versions outside the retention window at startup. */
    readonly forcePruneBundles?: boolean
  }
  | {
    readonly kind: 'control'
    readonly sub: 'serve'
    readonly host?: string
    readonly port?: number
    readonly config?: string
    /** An explicit registry path; overrides the one the config implies. */
    readonly registry?: string
    readonly org?: string
    readonly admin?: string
  }
  | {
    readonly kind: 'control'
    /** The registry bundle format-1 upgrade. */
    readonly sub: 'upgrade-registry-bundle'
    readonly json: boolean
    readonly dryRun: boolean
    readonly actor?: string
    readonly config?: string
  }
  | {
    readonly kind: 'control'
    readonly sub: 'reconcile'
    readonly json: boolean
    readonly config?: string
    readonly org?: string
    readonly period?: string
    readonly invoice?: string
    readonly actor?: string
    readonly timezone?: string
    readonly threshold?: number
    readonly reason?: string
    readonly accept: boolean
    readonly status: boolean
  }
  | {
    readonly kind: 'control'
    readonly sub: 'audit-prune'
    readonly json: boolean
    readonly config?: string
    /** The tenant the `audit:prune` entry is attributed to; defaults to config. */
    readonly org?: string
    /** Mandatory ISO cut-off; rows with `at` strictly before it are deleted. */
    readonly before?: string
    readonly actor?: string
  }
  | {
    readonly kind: 'registry'
    readonly sub: 'discover' | 'generate' | 'group' | 'virtual-models' | 'validate'
    readonly json: boolean
    /** `virtual-models` only: list the catalogue, or show one virtual model. */
    readonly action?: 'list' | 'show'
    /** `virtual-models show` only: the virtual-model id. */
    readonly virtualModel?: string
    /**
     * Whether the subcommand was spelled with its deprecated v2 alias
     * (`registry groups`); the command warns and does the same work.
     */
    readonly deprecated?: boolean
    /** The deployment config the registry path is resolved beside. */
    readonly config?: string
    /** An explicit registry path; overrides the one the config implies. */
    readonly registry?: string
    /** The provider a discovery or a generation names. */
    readonly provider?: string
    /** An endpoint override for a provider that is not in the registry yet. */
    readonly baseUrl?: string
    /** A credential-reference override (`discover` only). */
    readonly credentialRef?: string
    /** The discovered model list `generate` reads. */
    readonly from?: string
    /** The optional pinned catalogue. */
    readonly catalogue?: string
    /** Where a draft is written; absent means stdout. */
    readonly out?: string
    /** Capabilities for every model the catalogue does not resolve. */
    readonly capabilities?: string
    /** Per-model capabilities, as repeated `--capability ID=caps`. */
    readonly capability: readonly string[]
    /** Per-model canonical ids, as repeated `--canonical ID=canonicalId`. */
    readonly canonical: readonly string[]
    /** `group` only: rewrite the file, not just report it. */
    readonly write: boolean
  }
  | {
    /** The signed portable evidence pack producer. */
    readonly kind: 'audit'
    readonly sub: 'export-pack'
    readonly json: boolean
    /** Destination directory for the pack (required). */
    readonly out?: string
    /** Path to an Ed25519 PKCS#8 PRIVATE key used to sign the manifest. */
    readonly key?: string
    /** Explicitly emit an unsigned pack (the verifier reports it as such). */
    readonly unsigned: boolean
    /** The deployment config that locates the ledger, anchors and witness. */
    readonly config?: string
  }
  | {
    /** The labelled self-check wrapper over the standalone verifier. */
    readonly kind: 'audit'
    readonly sub: 'verify'
    readonly json: boolean
    /** The exported pack directory to verify. */
    readonly path?: string
  }
  | {
    /** Publisher health, read from the running data plane's status route. */
    readonly kind: 'audit'
    readonly sub: 'status'
    readonly json: boolean
    /** The deployment config that names the listener and the console key. */
    readonly config?: string
  }
  | { readonly kind: 'vendor'; readonly json: boolean }

/** Read a `--flag value` or `--flag=value` option. */
function option(argv: readonly string[], name: string): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!
    if (token === name) return argv[index + 1]
    if (token.startsWith(`${name}=`)) return token.slice(name.length + 1)
  }
  return undefined
}

/** Whether a boolean flag is present. */
function flag(argv: readonly string[], name: string): boolean {
  return argv.includes(name)
}

/** Read every `--flag value` occurrence, for a repeatable option. */
function options(argv: readonly string[], name: string): string[] {
  const values: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!
    if (token === name) {
      const value = argv[index + 1]
      if (value !== undefined) values.push(value)
      index++
    } else if (token.startsWith(`${name}=`)) {
      values.push(token.slice(name.length + 1))
    }
  }
  return values
}

/** A strict ISO-8601 instant: `YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:mm)`. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/**
 * Validate an ISO timestamp without accepting Date's loose spellings.
 * @param value - the operator's value.
 * @returns whether it is a real ISO instant.
 */
export function isIsoTimestamp(value: string): boolean {
  return ISO_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))
}

/** Parse a numeric option, rejecting a malformed value. */
function numeric(argv: readonly string[], name: string, translate: Translate): number | undefined {
  const value = option(argv, name)
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new UsageError(translate('cli.numericOption', { option: name, value }), 'aifudogs --help')
  }
  return parsed
}

/**
 * Parse `--only data-plane|control-plane`.
 *
 * `serve` starts both planes by default (D-C09-1); the flag is the documented
 * split for a deployment that runs them on separate hosts.
 * @param argv - the arguments.
 * @param translate - the active translator.
 * @returns the plane to run alone, or `undefined` for both.
 * @throws {UsageError} on any other value.
 */
function only(
  argv: readonly string[],
  translate: Translate,
): 'data-plane' | 'control-plane' | undefined {
  const value = option(argv, '--only')
  if (value === undefined) return undefined
  if (value !== 'data-plane' && value !== 'control-plane') {
    throw new UsageError(
      translate('cli.serve.onlyInvalid', { value }),
      'aifudogs serve --only data-plane|control-plane',
    )
  }
  return value
}

/**
 * Parse the CLI arguments.
 * @param argv - arguments after the program name.
 * @returns the command.
 * @throws {UsageError} on an unknown command or malformed option.
 */
export function parseArgs(argv: readonly string[], translate: Translate = defaultT): Command {
  const [first] = argv
  // Help is not a subcommand argument. `aifudogs keys create --help` must print
  // the command surface, not fall through and try to reach the control plane.
  if (argv.includes('--help') || argv.includes('-h')) return { kind: 'help' }
  if (first === undefined || first === 'help') return { kind: 'help' }
  if (first === '--version' || first === '-v' || first === 'version') {
    return { kind: 'version', json: flag(argv, '--json') }
  }
  if (first === 'doctor') {
    return {
      kind: 'doctor',
      json: flag(argv, '--json'),
      strict: flag(argv, '--strict'),
      ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
      ...(option(argv, '--registry') !== undefined ? { registry: option(argv, '--registry')! } : {}),
    }
  }
  if (first === 'vendor') return { kind: 'vendor', json: flag(argv, '--json') }
  if (first === 'registry') return parseRegistry(argv.slice(1))
  if (first === 'cache') return parseCache(argv.slice(1), translate)
  if (first === 'audit') return parseAudit(argv.slice(1))
  if (first === 'serve') {
    return {
      kind: 'serve',
      ...(flag(argv, '--force-prune-bundles') ? { forcePruneBundles: true } : {}),
      ...(option(argv, '--host') !== undefined ? { host: option(argv, '--host')! } : {}),
      ...(numeric(argv, '--port', translate) !== undefined ? { port: numeric(argv, '--port', translate)! } : {}),
      ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
      ...(option(argv, '--registry') !== undefined ? { registry: option(argv, '--registry')! } : {}),
      ...(only(argv, translate) !== undefined ? { only: only(argv, translate)! } : {}),
    }
  }
  if (first === 'admin') {
    return {
      kind: 'admin',
      noOpen: flag(argv, '--no-open'),
      ...(flag(argv, '--force-prune-bundles') ? { forcePruneBundles: true } : {}),
      ...(option(argv, '--host') !== undefined ? { host: option(argv, '--host')! } : {}),
      ...(numeric(argv, '--port', translate) !== undefined ? { port: numeric(argv, '--port', translate)! } : {}),
      ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
      ...(option(argv, '--registry') !== undefined ? { registry: option(argv, '--registry')! } : {}),
      ...(only(argv, translate) !== undefined ? { only: only(argv, translate)! } : {}),
    }
  }
  if (first === 'control') {
    const sub = argv[1]
    if (sub === 'reconcile') return parseReconcile(argv.slice(2), translate)
    if (sub === 'audit-prune') return parseAuditPrune(argv.slice(2), translate)
    if (sub === 'upgrade-registry-bundle') return parseUpgradeRegistry(argv.slice(2))
    if (sub !== 'serve') {
      throw new UsageError(
        `control: expected "serve", "reconcile", "audit-prune" or "upgrade-registry-bundle", got "${sub ?? ''}"`,
        'aifudogs control serve',
      )
    }
    return {
      kind: 'control',
      sub: 'serve',
      ...(option(argv, '--host') !== undefined ? { host: option(argv, '--host')! } : {}),
      ...(numeric(argv, '--port', translate) !== undefined ? { port: numeric(argv, '--port', translate)! } : {}),
      ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
      ...(option(argv, '--registry') !== undefined ? { registry: option(argv, '--registry')! } : {}),
      ...(option(argv, '--org') !== undefined ? { org: option(argv, '--org')! } : {}),
      ...(option(argv, '--admin') !== undefined ? { admin: option(argv, '--admin')! } : {}),
    }
  }
  if (first === 'config') {
    const sub = argv[1]
    // The signed-bundle lifecycle and opt-in provenance live behind the same
    // `config` verb. `check`/`dump` without --provenance keep their exact
    // parse shape so existing consumers see no extra field.
    // Keep the historical bare-`config` refusal verbatim (commands-2.spec.ts).
    if (sub === undefined) {
      throw new UsageError('config: expected "check" or "dump", got ""', 'aifudogs config check')
    }
    if (sub !== 'check' && sub !== 'dump') return parseConfigBundle(argv.slice(1), translate)
    if (sub === 'dump' && flag(argv, '--provenance')) return parseConfigBundle(argv.slice(1), translate)
    return {
      kind: 'config',
      sub,
      json: flag(argv, '--json'),
      yaml: flag(argv, '--yaml'),
      ...(option(argv, '--config') !== undefined ? { path: option(argv, '--config')! } : {}),
    }
  }
  if (first === 'org') return parseOrg(argv.slice(1), translate)
  if (first === 'budgets') return parseBudgets(argv.slice(1))
  if (first === 'keys') return parseKeys(argv.slice(1), translate)
  throw new UsageError(translate('cli.unknownCommand', { command: first }), 'aifudogs --help')
}

/** The value-taking options of the bundle CLI, so positionals can be told apart. */
const CONFIG_BUNDLE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config', '--url', '--token', '--file', '--from', '--version', '--against',
  '--to', '--expected-active', '--reason', '--approver', '--path', '--value', '--out',
])

/** Read the positional tokens, skipping value flags and the token they consume. */
function configBundlePositionals(tokens: readonly string[]): string[] {
  const found: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.startsWith('--')) {
      if (CONFIG_BUNDLE_VALUE_FLAGS.has(token)) index++
      continue
    }
    if (token.startsWith('-')) continue
    found.push(token)
  }
  return found
}

/**
 * Parse `aifudogs config import|export|diff|validate|publish|activate|rollback|
 * history|get|set|unset` (and `config dump --provenance`).
 *
 * The parser is structural. Requirements that depend on runtime facts (the
 * deploy environment, the approval mode, the control plane's answer) are
 * checked by the runner, which reports them as JSON errors with stage `config`.
 * The one parser-level refusal is `--key`: the control plane owns signing.
 * @param argv - the arguments after `config`.
 * @param translate - the active translator.
 * @returns the parsed command.
 * @throws {UsageError} on an unknown subcommand or a forbidden flag.
 */
export function parseConfigBundle(argv: readonly string[], translate: Translate = defaultT): Command {
  const sub = argv[0]
  if (sub === undefined || !(CONFIG_BUNDLE_SUBS as readonly string[]).includes(sub)) {
    throw new UsageError(
      `config: expected ${CONFIG_BUNDLE_SUBS.join(', ')}, got "${sub ?? ''}"`,
      'aifudogs config history',
    )
  }
  if (flag(argv, '--key')) {
    throw new UsageError(
      `config ${sub}: --key is not accepted; the control plane owns bundle signing`,
      `aifudogs config ${sub} --help`,
    )
  }
  const positionals = configBundlePositionals(argv.slice(1))
  const path = sub === 'get' || sub === 'set' || sub === 'unset' ? positionals[0] : undefined
  const value = sub === 'set' ? positionals[1] : undefined
  const from = numeric(argv, '--from', translate)
  const version = numeric(argv, '--version', translate)
  const against = numeric(argv, '--against', translate)
  const to = numeric(argv, '--to', translate)
  const expectedActive = numeric(argv, '--expected-active', translate)
  return {
    kind: 'configBundle',
    sub: sub as ConfigBundleSub,
    json: flag(argv, '--json'),
    yes: flag(argv, '--yes'),
    ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    ...(option(argv, '--url') !== undefined ? { url: option(argv, '--url')! } : {}),
    ...(option(argv, '--token') !== undefined ? { token: option(argv, '--token')! } : {}),
    ...(option(argv, '--file') !== undefined ? { file: option(argv, '--file')! } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(against !== undefined ? { against } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(expectedActive !== undefined ? { expectedActive } : {}),
    ...(option(argv, '--reason') !== undefined ? { reason: option(argv, '--reason')! } : {}),
    ...(option(argv, '--approver') !== undefined ? { approver: option(argv, '--approver')! } : {}),
    ...(flag(argv, '--force') ? { force: true } : {}),
    ...(option(argv, '--path') !== undefined ? { path: option(argv, '--path')! } : path !== undefined ? { path } : {}),
    ...(option(argv, '--value') !== undefined ? { value: option(argv, '--value')! } : value !== undefined ? { value } : {}),
    ...(option(argv, '--out') !== undefined ? { out: option(argv, '--out')! } : {}),
  }
}

/** The single usage line each audit subcommand refusal points back to. */
export const AUDIT_EXPORT_PACK_USAGE = 'aifudogs audit export-pack --out <dir> [--key <ed25519-private.pem> | --unsigned] [--config <path>] [--json]'
export const AUDIT_VERIFY_USAGE = 'aifudogs audit verify <pack-dir> [--json]'
export const AUDIT_STATUS_USAGE = 'aifudogs audit status [--config <path>] [--json]'

/** The exact `audit` command types, shared with the lazy runners. */
export type AuditCommand = Extract<Command, { readonly kind: 'audit' }>
export type AuditExportPackCommand = Extract<Command, { readonly sub: 'export-pack' }>
export type AuditVerifyCommand = Extract<Command, { readonly sub: 'verify' }>
export type AuditStatusCommand = Extract<Command, { readonly sub: 'status' }>

/** Read the first positional token, skipping flags and their values. */
function positional(tokens: readonly string[]): string | undefined {
  for (const token of tokens) {
    if (token.startsWith('-')) continue
    return token
  }
  return undefined
}

/**
 * Parse `aifudogs audit export-pack|verify|status`.
 *
 * The parser is structural: required arguments (an output directory for
 * `export-pack`, a pack directory for `verify`) are reported by the runner so
 * a `--json` refusal is a stable JSON object rather than a usage error on
 * stderr. All heavy work stays behind a dynamic import in the runner.
 * @param argv - arguments after `audit`.
 * @returns the parsed command.
 * @throws {UsageError} on an unknown subcommand or conflicting flags.
 */
export function parseAudit(argv: readonly string[]): Command {
  const sub = argv[0]
  if (sub === 'export-pack') {
    if (flag(argv, '--key') && flag(argv, '--unsigned')) {
      throw new UsageError('audit export-pack: --key and --unsigned are mutually exclusive', AUDIT_EXPORT_PACK_USAGE)
    }
    return {
      kind: 'audit',
      sub: 'export-pack',
      json: flag(argv, '--json'),
      unsigned: flag(argv, '--unsigned'),
      ...(option(argv, '--out') !== undefined ? { out: option(argv, '--out')! } : {}),
      ...(option(argv, '--key') !== undefined ? { key: option(argv, '--key')! } : {}),
      ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    }
  }
  if (sub === 'verify') {
    return {
      kind: 'audit',
      sub: 'verify',
      json: flag(argv, '--json'),
      ...(positional(argv.slice(1)) !== undefined ? { path: positional(argv.slice(1))! } : {}),
    }
  }
  if (sub === 'status') {
    return {
      kind: 'audit',
      sub: 'status',
      json: flag(argv, '--json'),
      ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    }
  }
  throw new UsageError(
    `audit: expected "export-pack", "verify" or "status", got "${sub ?? ''}"`,
    AUDIT_EXPORT_PACK_USAGE,
  )
}

/** The budgets subcommands, in the order the help lists them. */
const BUDGETS_SUBS = ['sync', 'show', 'verify'] as const

/** Parse `aifudogs budgets ...` (subcommand + shared connection flags). */
function parseBudgets(argv: readonly string[]): Command {
  const sub = argv[0]
  if (sub !== 'sync' && sub !== 'show' && sub !== 'verify') {
    throw new UsageError(
      `budgets: expected ${BUDGETS_SUBS.join(', ')}, got "${sub ?? ''}"`,
      'aifudogs budgets sync --file budgets.yaml',
    )
  }
  return {
    kind: 'budgets',
    sub,
    json: flag(argv, '--json'),
    dryRun: flag(argv, '--dry-run'),
    ...(option(argv, '--file') !== undefined ? { file: option(argv, '--file')! } : {}),
    ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    ...(option(argv, '--url') !== undefined ? { url: option(argv, '--url')! } : {}),
    ...(option(argv, '--token') !== undefined ? { token: option(argv, '--token')! } : {}),
  }
}

/** The keys subcommands, in the order the help lists them. */
const KEYS_SUBS = ['list', 'create', 'update', 'show', 'rotate', 'revoke', 'migrate-entitlements'] as const

/** The `keys` options that consume the next token, so a positional can be told apart. */
const KEYS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config', '--identity', '--id', '--name', '--org', '--department', '--team', '--project',
  '--application', '--budget-tag', '--model', '--virtual-model', '--group', '--operations', '--actor',
  '--path', '--unit', '--kind', '--data-region', '--overlap-ms', '--url', '--token',
])

/**
 * Read every occurrence of a repeatable list option.
 *
 * A value may be repeated (`--model a/b --model c/d`), comma-separated
 * (`--model a/b,c/d`) or an `=` assignment (`--model=a/b`); the three forms mix
 * freely. Each element is trimmed, and an empty element is a usage error rather
 * than a silently dropped ref: `--model a/b,c/d` is a typo, not a request for
 * two models.
 * @param argv - the arguments.
 * @param names - the option names; a second name is a deprecated alias read
 *   into the same list (`--virtual-model` / `--group`).
 * @returns the values, in first-occurrence order (not de-duplicated; the
 * entitlement fold de-duplicates after case folding).
 * @throws {UsageError} when an occurrence has no value or an element is empty.
 */
function listValues(argv: readonly string[], names: string | readonly string[]): string[] {
  const accepted: readonly string[] = typeof names === 'string' ? [names] : names
  const label = accepted[0]!
  const values: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!
    let raw: string | undefined
    const matched = accepted.find(candidate => token === candidate || token.startsWith(`${candidate}=`))
    if (matched === undefined) continue
    if (token === matched) {
      raw = argv[index + 1]
      if (raw === undefined) {
        throw new UsageError(`keys: ${label} expects a value`, 'aifudogs keys --help')
      }
      index++
    } else {
      raw = token.slice(matched.length + 1)
    }
    if (raw.length === 0) {
      throw new UsageError(`keys: ${label} expects a value`, 'aifudogs keys --help')
    }
    for (const part of raw.split(',')) {
      const value = part.trim()
      if (value.length === 0) {
        throw new UsageError(`keys: ${label} has an empty element in "${raw}"`, 'aifudogs keys --help')
      }
      values.push(value)
    }
  }
  return values
}

/**
 * Read the first positional token, skipping the flags and their values.
 *
 * `keys show <id>` and `keys update <id>` read better than repeating `--id`;
 * the two forms are equivalent and `--id` wins when both are present.
 * @param tokens - the arguments after the subcommand.
 * @returns the positional, or `undefined`.
 */
function keysPositional(tokens: readonly string[]): string | undefined {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.startsWith('--')) {
      if (KEYS_VALUE_FLAGS.has(token)) index++
      continue
    }
    if (token.startsWith('-')) continue
    return token
  }
  return undefined
}

/**
 * Parse `keys list|create|update|show|rotate|revoke|migrate-entitlements`.
 *
 * The parser is structural only: it collects the entitlement lists and the
 * presence booleans. The address grammar, the operation vocabulary and the
 * `--model`/`--no-models` conflict are checked by the command, where the
 * registry and policy packages are already loaded, so `--version` stays light.
 * @param argv - the arguments after `keys`.
 * @returns the parsed command.
 * @throws {UsageError} on an unknown subcommand or a malformed list option.
 */
function parseKeys(argv: readonly string[], translate: Translate): Command {
  const sub = argv[0]
  if (sub === undefined || !(KEYS_SUBS as readonly string[]).includes(sub)) {
    throw new UsageError(
      `keys: expected ${KEYS_SUBS.join(', ')}, got "${sub ?? ''}"`,
      'aifudogs keys list',
    )
  }
  // A dry run is the migration's default; `--dry-run` is accepted so a script
  // can state it, but it is never a silent no-op on another subcommand.
  const dryRun = flag(argv, '--dry-run')
  if (dryRun && flag(argv, '--apply')) {
    throw new UsageError('keys: --dry-run and --apply are mutually exclusive', 'aifudogs keys migrate-entitlements --help')
  }
  if (dryRun && sub !== 'migrate-entitlements') {
    throw new UsageError(`keys ${sub}: --dry-run is a migrate-entitlements flag`, 'aifudogs keys migrate-entitlements --help')
  }
  // The listener connection and the local stores are exclusive: `--identity`
  // names a document with no publisher, and `--offline` says "do not use the
  // listener", so naming a URL with either would be an instruction to do two
  // contradictory things.
  const offline = flag(argv, '--offline')
  const listenerUrl = option(argv, '--url')
  const listenerToken = option(argv, '--token')
  if (offline && (listenerUrl !== undefined || listenerToken !== undefined)) {
    throw new UsageError('keys: --offline and --url/--token are mutually exclusive', 'aifudogs keys list --offline')
  }
  if (option(argv, '--identity') !== undefined && (offline || listenerUrl !== undefined || listenerToken !== undefined)) {
    throw new UsageError(
      'keys: --identity selects the local document; --url, --token and --offline belong to the control-plane store',
      'aifudogs keys list --identity identity.json',
    )
  }
  const tokens = argv.slice(1)
  const overlap = numeric(argv, '--overlap-ms', translate)
  const positional = keysPositional(tokens)
  const id = option(argv, '--id') ?? (sub === 'show' || sub === 'update' ? positional : undefined)
  return {
    kind: 'keys',
    sub: sub as (typeof KEYS_SUBS)[number],
    json: flag(argv, '--json'),
    budgetTags: listValues(argv, '--budget-tag'),
    models: listValues(argv, '--model'),
    // `--virtual-model` is the flag; `--group` is the one-release alias.
    virtualModels: listValues(argv, ['--virtual-model', '--group']),
    operations: listValues(argv, '--operations'),
    noModels: flag(argv, '--no-models'),
    noVirtualModels: flag(argv, '--no-virtual-models') || flag(argv, '--no-groups'),
    noOperations: flag(argv, '--no-operations'),
    noBudgetTags: flag(argv, '--no-budget-tags'),
    apply: flag(argv, '--apply'),
    offline,
    ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    ...(option(argv, '--identity') !== undefined ? { identity: option(argv, '--identity')! } : {}),
    ...(listenerUrl !== undefined ? { url: listenerUrl } : {}),
    ...(listenerToken !== undefined ? { token: listenerToken } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(option(argv, '--name') !== undefined ? { name: option(argv, '--name')! } : {}),
    ...(option(argv, '--org') !== undefined ? { org: option(argv, '--org')! } : {}),
    ...(option(argv, '--department') !== undefined ? { department: option(argv, '--department')! } : {}),
    ...(option(argv, '--team') !== undefined ? { team: option(argv, '--team')! } : {}),
    ...(option(argv, '--project') !== undefined ? { project: option(argv, '--project')! } : {}),
    ...(option(argv, '--application') !== undefined ? { application: option(argv, '--application')! } : {}),
    ...(option(argv, '--actor') !== undefined ? { actor: option(argv, '--actor')! } : {}),
    ...(option(argv, '--path') !== undefined ? { path: option(argv, '--path')! } : {}),
    ...(option(argv, '--unit') !== undefined ? { unit: option(argv, '--unit')! } : {}),
    ...(option(argv, '--kind') !== undefined ? { unitKind: option(argv, '--kind')! } : {}),
    ...(option(argv, '--data-region') !== undefined ? { dataRegion: option(argv, '--data-region')! } : {}),
    ...(overlap !== undefined ? { overlapMs: overlap } : {}),
  }
}

/**
 * Parse `org kinds` and `org units`.
 *
 * The sub-command names the collection and the second word the act; a missing
 * act is a list. `--json` is the machine contract, so every refusal names the
 * next step a human should run.
 */
function parseOrg(argv: readonly string[], translate: Translate): Command {
  const sub = argv[0]
  if (sub !== 'kinds' && sub !== 'units') {
    throw new UsageError(
      translate('cli.org.badSub', { sub: sub ?? '' }),
      'aifudogs org units --json',
    )
  }
  const second = argv[1]
  // A missing act is a list, and `list` is accepted as its explicit spelling:
  // the usage line has always advertised `[list|add|remove|rename]`, so the
  // bare form and `list` must be the same request.
  const action = second === undefined || second.startsWith('-') || second === 'list'
    ? 'list'
    : second === 'add' || second === 'remove' || second === 'rename'
      ? second
      : (() => { throw new UsageError(translate('cli.org.badAction', { action: second }), 'aifudogs org units add --help') })()
  const rankRaw = option(argv, '--rank')
  const rank = rankRaw === undefined ? undefined : Number(rankRaw)
  if (rank !== undefined && (!Number.isSafeInteger(rank) || rank < 0)) {
    throw new UsageError(translate('cli.org.badRank', { value: rankRaw ?? '' }), 'aifudogs org kinds add --rank 9')
  }
  const parents = option(argv, '--parents')
  return {
    kind: 'org',
    sub,
    action,
    json: flag(argv, '--json'),
    ...(option(argv, '--url') !== undefined ? { url: option(argv, '--url')! } : {}),
    ...(option(argv, '--token') !== undefined ? { token: option(argv, '--token')! } : {}),
    ...(option(argv, '--kind') !== undefined ? { unitKind: option(argv, '--kind')! } : {}),
    ...(option(argv, '--segment') !== undefined ? { segment: option(argv, '--segment')! } : {}),
    ...(parents !== undefined ? { parents: parents.split(',').map(entry => entry.trim()).filter(entry => entry.length > 0) } : {}),
    ...(rank !== undefined ? { rank } : {}),
    ...(flag(argv, '--singleton') ? { singleton: true } : {}),
    ...(option(argv, '--parent') !== undefined ? { parentId: option(argv, '--parent')! } : {}),
    ...(option(argv, '--id') !== undefined ? { id: option(argv, '--id')! } : {}),
    ...(option(argv, '--name') !== undefined ? { name: option(argv, '--name')! } : {}),
  }
}

/**
 * Parse a non-negative ratio, accepting `0.005` or `0.5%`.
 * @param argv - the arguments.
 * @param name - the option name.
 * @param translate - the active translator.
 * @returns the ratio, or `undefined`.
 * @throws {UsageError} on a malformed value.
 */
function ratio(argv: readonly string[], name: string, translate: Translate): number | undefined {
  const value = option(argv, name)
  if (value === undefined) return undefined
  const trimmed = value.trim()
  const isPercent = trimmed.endsWith('%')
  const parsed = Number(isPercent ? trimmed.slice(0, -1) : trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new UsageError(
      translate('cli.numericOption', { option: name, value: trimmed }),
      'aifudogs control reconcile --period 2026-10 --invoice invoice.json',
    )
  }
  return isPercent ? parsed / 100 : parsed
}

/**
 * Parse `control reconcile`.
 *
 * `--accept` and `--status` are the two acts that are not a run: clearing a
 * drift freeze (with an actor, because the trail must name a human) and
 * reading the current hold.
 */
function parseReconcile(argv: readonly string[], translate: Translate): Command {
  const period = option(argv, '--period')
  if (period !== undefined && !/^\d{4}-\d{2}$/.test(period)) {
    throw new UsageError(
      translate('cli.reconcile.badPeriod', { period }),
      'aifudogs control reconcile --period 2026-10 --invoice invoice.json',
    )
  }
  const threshold = ratio(argv, '--threshold', translate)
  return {
    kind: 'control',
    sub: 'reconcile',
    json: flag(argv, '--json'),
    accept: flag(argv, '--accept'),
    status: flag(argv, '--status'),
    ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    ...(option(argv, '--org') !== undefined ? { org: option(argv, '--org')! } : {}),
    ...(period !== undefined ? { period } : {}),
    ...(option(argv, '--invoice') !== undefined ? { invoice: option(argv, '--invoice')! } : {}),
    ...(option(argv, '--actor') !== undefined ? { actor: option(argv, '--actor')! } : {}),
    ...(option(argv, '--timezone') !== undefined ? { timezone: option(argv, '--timezone')! } : {}),
    ...(option(argv, '--reason') !== undefined ? { reason: option(argv, '--reason')! } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
  }
}

/**
 * Parse `control audit-prune`.
 *
 * The cut-off is structural here (a bad ISO spelling is a usage error before
 * a database is opened); `--before` being absent at all is reported by the
 * command so the error names the operator's next step.
 */
function parseAuditPrune(argv: readonly string[], translate: Translate): Command {
  const before = option(argv, '--before')
  if (before !== undefined && !isIsoTimestamp(before)) {
    throw new UsageError(
      translate('cli.auditPrune.badBefore', { before }),
      'aifudogs control audit-prune --before 2026-11-17T04:00:00.000Z',
    )
  }
  return {
    kind: 'control',
    sub: 'audit-prune',
    json: flag(argv, '--json'),
    ...(before !== undefined ? { before } : {}),
    ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    ...(option(argv, '--org') !== undefined ? { org: option(argv, '--org')! } : {}),
    ...(option(argv, '--actor') !== undefined ? { actor: option(argv, '--actor')! } : {}),
  }
}

/**
 * Parse `control upgrade-registry-bundle`.
 *
 * The upgrade re-signs the persisted registry bundle as format 3, keeping its
 * generation, so a deployment does not have to reseed (a reseed would publish
 * generation 1 — a downgrade for every data plane that installed a later one).
 * The default is a dry run: the operator sees the plan, then applies it.
 * @param argv - arguments after `upgrade-registry-bundle`.
 * @returns the parsed command.
 */
function parseUpgradeRegistry(argv: readonly string[]): Command {
  return {
    kind: 'control',
    sub: 'upgrade-registry-bundle',
    json: flag(argv, '--json'),
    dryRun: !flag(argv, '--apply'),
    ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    ...(option(argv, '--actor') !== undefined ? { actor: option(argv, '--actor')! } : {}),
  }
}

/**
 * Parse `cache lint|advisor|purge` (D-C2).
 * @param argv - arguments after `cache`.
 * @param translate - the message lookup.
 * @returns the parsed command.
 * @throws {UsageError} on an unknown subcommand or malformed option.
 */
function parseCache(argv: readonly string[], translate: Translate): Command {
  const [sub] = argv
  /** The value-taking flags, so a positional can be told from an option value. */
  const takesValue = new Set(['--file', '--model', '--prefix-tokens', '--calls', '--namespace', '--actor', '--config', '--registry'])
  const positional = (tokens: readonly string[]): string | undefined => {
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!
      if (token.startsWith('--')) {
        if (takesValue.has(token)) index++
        continue
      }
      if (token.startsWith('-')) continue
      return token
    }
    return undefined
  }
  if (sub !== 'lint' && sub !== 'advisor' && sub !== 'purge') {
    throw new UsageError(
      translate('cli.cache.subcommand', { got: sub ?? '' }),
      'aifudogs cache lint <file>',
    )
  }
  const rest = argv.slice(1)
  return {
    kind: 'cache',
    sub,
    json: flag(rest, '--json'),
    ...(option(rest, '--file') !== undefined
      ? { file: option(rest, '--file')! }
      : sub === 'lint' && positional(rest) !== undefined ? { file: positional(rest)! } : {}),
    ...(option(rest, '--model') !== undefined ? { model: option(rest, '--model')! } : {}),
    ...(numeric(rest, '--prefix-tokens', translate) !== undefined
      ? { prefixTokens: numeric(rest, '--prefix-tokens', translate)! }
      : {}),
    ...(numeric(rest, '--calls', translate) !== undefined
      ? { calls: numeric(rest, '--calls', translate)! }
      : {}),
    ...(option(rest, '--namespace') !== undefined ? { namespace: option(rest, '--namespace')! } : {}),
    ...(option(rest, '--actor') !== undefined ? { actor: option(rest, '--actor')! } : {}),
    ...(option(rest, '--config') !== undefined ? { config: option(rest, '--config')! } : {}),
    ...(option(rest, '--registry') !== undefined ? { registry: option(rest, '--registry')! } : {}),
  }
}

/**
 * Parse `registry discover|generate|group|virtual-models|validate`.
 *
 * The family shares the registry artifact: `discover` asks a provider what it
 * serves, `generate` drafts the file, `group` reports (and optionally applies)
 * the `canonicalId` grouping, `virtual-models` lists the v3 virtual-model
 * catalogue, and `validate` runs the same checks `ModelRegistry.applyBundle`
 * will run at install time.
 *
 * `groups` is the deprecated v2 spelling of `virtual-models`: it parses to the
 * same command, marked `deprecated`, and the runner warns on stderr so a script
 * that still calls it is not broken but is told.
 */
function parseRegistry(argv: readonly string[]): Command {
  const sub = argv[0]
  const alias = sub === 'groups'
  if (
    sub !== 'discover'
    && sub !== 'generate'
    && sub !== 'group'
    && sub !== 'groups'
    && sub !== 'virtual-models'
    && sub !== 'validate'
  ) {
    throw new UsageError(
      `registry: expected discover, generate, group, virtual-models, or validate, got "${sub ?? ''}"`,
      'aifudogs registry validate',
    )
  }
  if (sub === 'virtual-models' || alias) {
    const second = argv[1]
    const action = second === undefined || second.startsWith('-')
      ? 'list'
      : second === 'list' || second === 'show'
        ? second
        : (() => {
          throw new UsageError(
            `registry ${sub}: expected list or show, got "${second}"`,
            `aifudogs registry ${sub} list`,
          )
        })()
    const id = action === 'show' ? argv[2] : undefined
    if (action === 'show' && (id === undefined || id.startsWith('-'))) {
      throw new UsageError(
        `registry ${sub}: show needs a virtual-model id`,
        'aifudogs registry virtual-models show v_chat',
      )
    }
    return {
      kind: 'registry',
      sub: 'virtual-models',
      action,
      ...(id !== undefined ? { virtualModel: id } : {}),
      ...(alias ? { deprecated: true } : {}),
      json: flag(argv, '--json'),
      write: false,
      capability: [],
      canonical: [],
      ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
      ...(option(argv, '--registry') !== undefined ? { registry: option(argv, '--registry')! } : {}),
    }
  }
  return {
    kind: 'registry',
    sub,
    json: flag(argv, '--json'),
    write: flag(argv, '--write'),
    capability: options(argv, '--capability'),
    canonical: options(argv, '--canonical'),
    ...(option(argv, '--config') !== undefined ? { config: option(argv, '--config')! } : {}),
    ...(option(argv, '--registry') !== undefined ? { registry: option(argv, '--registry')! } : {}),
    ...(option(argv, '--provider') !== undefined ? { provider: option(argv, '--provider')! } : {}),
    ...(option(argv, '--base-url') !== undefined ? { baseUrl: option(argv, '--base-url')! } : {}),
    ...(option(argv, '--credential-ref') !== undefined ? { credentialRef: option(argv, '--credential-ref')! } : {}),
    ...(option(argv, '--from') !== undefined ? { from: option(argv, '--from')! } : {}),
    ...(option(argv, '--catalogue') !== undefined ? { catalogue: option(argv, '--catalogue')! } : {}),
    ...(option(argv, '--out') !== undefined ? { out: option(argv, '--out')! } : {}),
    ...(option(argv, '--capabilities') !== undefined ? { capabilities: option(argv, '--capabilities')! } : {}),
  }
}

/** The help text, from the active bundle. */
export function helpText(translate: Translate = defaultT): string {
  return translate('cli.help')
}
