// SPDX-License-Identifier: Apache-2.0
/**
 * The CLI `--json` schema gate.
 *
 * Every machine-readable command is validated against the schema a consumer
 * can depend on. The shapes live in `docs/schemas/`; this gate runs the built
 * CLI and checks the real output, not a hand-written fixture.
 *
 * The command surface is the `COMMANDS` table in `cli/src/args.ts`
 * (decision 2). This gate derives its own coverage from it: every variant that
 * declares a CLI-owned `--json` schema must have a `validate()` call here and a
 * file in `docs/schemas/`, and this file may validate nothing the inventory
 * does not declare. A variant whose output is another API's document names
 * that owner in the inventory instead of gaining a fake schema.
 */

import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import Ajv from 'ajv'
import { jsonSchemaIds } from '../packages/cli/src/args.ts'

const execFileAsync = promisify(execFile)
const root = resolve(fileURLToPath(import.meta.url), '../..')
const bin = join(root, 'packages/cli/bin/aifudogs.mjs')
const schemas = join(root, 'docs/schemas')
const directory = mkdtempSync(join(tmpdir(), 'aifudogs-cli-json-'))
const ajv = new Ajv({ allErrors: true })

/**
 * The `--json` failure shapes. Four are allowlisted: the three
 * shared envelopes in `docs/schemas/envelopes/error.json` and the failed
 * *document* a command prints about its own subject (`registry validate`,
 * `budgets show|verify`), which its command schema pins. This table is the
 * allowlist: every `ok: false` line in `packages/cli/src` must match one row,
 * so a new shape or a new site fails the gate instead of shipping quietly.
 */
type FailureShape = 'diagnostic' | 'message' | 'code-message' | 'document'

const SHARED_ENVELOPE = 'envelopes/error'

const FAILURE_SITES: ReadonlyArray<{
  readonly file: string
  readonly shape: FailureShape
  readonly pattern: RegExp
}> = [
  { file: 'packages/cli/src/main.ts', shape: 'diagnostic', pattern: /error: error\.diagnostic/ },
  { file: 'packages/cli/src/main.ts', shape: 'message', pattern: /error: message/ },
  { file: 'packages/cli/src/config-bundle.ts', shape: 'diagnostic', pattern: /error: diagnostic/ },
  { file: 'packages/cli/src/keys.ts', shape: 'code-message', pattern: /error: \{ code: error\.code, message: error\.message \}/ },
  { file: 'packages/cli/src/audit-verify.ts', shape: 'diagnostic', pattern: /error \} satisfies Refusal/ },
  { file: 'packages/cli/src/audit-export-pack.ts', shape: 'diagnostic', pattern: /error \}/ },
  { file: 'packages/cli/src/commands/registry.ts', shape: 'document', pattern: /^\s*ok: false,$/ },
  { file: 'packages/cli/src/budgets.ts', shape: 'document', pattern: /return \{ ok: false, reason: result\.reason \}/ },
]

/**
 * Failure paths the gate runs live, one per reachable shape. `code-message`
 * needs a control-plane row a CLI invocation cannot create (a key whose budget
 * tag has vanished), so `packages/cli/tests/keys-entitlements.spec.ts` drives
 * that one through `runKeys` against the same envelope schema.
 */
/** The fixtures the failing invocations read; written later in the run. */
const badConfigPath = join(directory, 'bad-config.yaml')
const badRegistryPath = join(directory, 'bad-registry.yaml')
const badSnapshotPath = join(directory, 'bad-snapshot.json')

const FAILURE_PATHS: ReadonlyArray<{
  readonly shape: FailureShape
  readonly schema: string
  readonly args: readonly string[]
}> = [
  { shape: 'diagnostic', schema: SHARED_ENVELOPE, args: ['config', 'check', '--config', badConfigPath, '--json'] },
  { shape: 'message', schema: SHARED_ENVELOPE, args: ['budgets', 'show', '--url', 'http://127.0.0.1:9', '--json'] },
  { shape: 'document', schema: 'registry-validation', args: ['registry', 'validate', '--registry', badRegistryPath, '--json'] },
  { shape: 'document', schema: 'budgets-verify', args: ['budgets', 'verify', '--file', badSnapshotPath, '--json'] },
]

const IN_PROCESS_SHAPES: readonly FailureShape[] = ['code-message']

/** The file that exercises the one shape the spawned CLI cannot reach. */
const IN_PROCESS_SPEC = 'packages/cli/tests/keys-entitlements.spec.ts'

/**
 * Run the CLI and parse its JSON.
 *
 * A named refusal is a non-zero exit with a still-valid JSON object on stdout
 * (the audit family's `--json` error contract). `execFile` rejects in that
 * case, so capture its stdout rather than losing the shape the gate exists to
 * verify. Commands that exit 0 take the unchanged path.
 */
async function run(args: readonly string[], cwd = directory): Promise<unknown> {
  let output: string
  try {
    const result = await execFileAsync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' })
    output = String(result.stdout)
  } catch (error) {
    const stdout = (error as { stdout?: Buffer | string }).stdout
    if (typeof stdout !== 'string' && !Buffer.isBuffer(stdout)) throw error
    output = String(stdout)
  }
  return JSON.parse(output) as unknown
}

/** Validate one output against a schema path relative to `docs/schemas/`. */
function validateAt(relative: string, value: unknown): void {
  const schema = JSON.parse(readFileSync(join(schemas, `${relative}.json`), 'utf8')) as object
  const check = ajv.compile(schema)
  if (!check(value)) {
    console.error(`✗ ${relative} output does not match docs/schemas/${relative}.json`)
    for (const error of check.errors ?? []) console.error(`  ${error.instancePath || '/'} ${error.message ?? ''}`)
    process.exit(1)
  }
}

/** Validate one command output against its `docs/schemas/` document. */
function validate(name: string, value: unknown): void {
  validateAt(name, value)
}

/**
 * Name the failure shape a parsed output carries.
 *
 * An envelope is exactly `{ ok: false, error }`; anything else is the command's
 * own failed document, whose schema already pins its fields.
 */
function shapeOf(value: unknown): FailureShape {
  if (typeof value !== 'object' || value === null) return 'document'
  const record = value as Record<string, unknown>
  if (record.ok !== false || Object.keys(record).length !== 2 || !('error' in record)) return 'document'
  const error = record.error
  if (typeof error === 'string') return 'message'
  if (typeof error === 'object' && error !== null) {
    const detail = error as Record<string, unknown>
    if (typeof detail.code === 'string' && typeof detail.message === 'string') return 'code-message'
    if (typeof detail.cause === 'string' && typeof detail.next === 'string') return 'diagnostic'
  }
  return 'document'
}

/**
 * Check the allowlist against the source and the failure paths.
 *
 * A site that prints `ok: false` must match a row; a row must still be found
 * (so deleting a site without deleting its row fails); and every shape the
 * allowlist names must be exercised by a live failure path or the documented
 * in-process spec.
 */
function assertFailureSites(): void {
  const problems: string[] = []
  const hits = new Map<number, number>()
  const sourceRoot = join(root, 'packages/cli/src')
  for (const relative of readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' })) {
    if (!relative.endsWith('.ts')) continue
    const file = `packages/cli/src/${relative}`
    const lines = readFileSync(join(sourceRoot, relative), 'utf8').split('\n')
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim()
      // Comments and the `readonly ok: false` type literal print nothing.
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue
      if (trimmed.includes('readonly ok: false')) continue
      if (!/\bok: false\b/.test(line)) continue
      const site = FAILURE_SITES.findIndex(candidate => candidate.file === file && candidate.pattern.test(line))
      if (site === -1) {
        problems.push(`${file}:${String(index + 1)} prints ok: false in no allowlisted shape: ${trimmed}`)
        continue
      }
      hits.set(site, (hits.get(site) ?? 0) + 1)
    }
  }
  for (const [index, site] of FAILURE_SITES.entries()) {
    if ((hits.get(index) ?? 0) === 0) problems.push(`${site.file}: the allowlisted ${site.shape} site is gone; drop its row`)
  }

  const declared = new Set(FAILURE_SITES.map(site => site.shape))
  const exercised = new Set<FailureShape>([...FAILURE_PATHS.map(path => path.shape), ...IN_PROCESS_SHAPES])
  for (const shape of declared) {
    if (!exercised.has(shape)) problems.push(`${shape}: allowlisted but no failure path exercises it`)
  }
  for (const shape of exercised) {
    if (!declared.has(shape)) problems.push(`${shape}: a failure path names a shape no site prints`)
  }
  if (IN_PROCESS_SHAPES.length > 0) {
    const spec = readFileSync(join(root, IN_PROCESS_SPEC), 'utf8')
    if (!spec.includes(`docs/schemas/${SHARED_ENVELOPE}.json`)) {
      problems.push(`${IN_PROCESS_SPEC}: ${IN_PROCESS_SHAPES.join(', ')} must validate against docs/schemas/${SHARED_ENVELOPE}.json`)
    }
  }

  if (problems.length > 0) {
    console.error('✗ CLI --json failure shapes drifted')
    for (const problem of problems) console.error(`  ${problem}`)
    process.exit(1)
  }
}

/**
 * Check this gate's own coverage against the command inventory.
 *
 * Three sets must agree: the `validate()` calls below, the files in
 * `docs/schemas/`, and the inventory's `schemaId`s. Before this, the gate
 * compared only its own two lists, so an entire command family (the 11 bundle
 * subs and `budgets sync|show`) could be absent from all three and still pass.
 */
function assertCoverage(): void {
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const validated = [...source.matchAll(/\bvalidate\(\s*'([a-z0-9-]+)'/g)].map(match => match[1]!)
  const onDisk = readdirSync(schemas)
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -'.json'.length))
  const declared = jsonSchemaIds()
  const missing = (expected: readonly string[], actual: readonly string[]): string[] =>
    expected.filter(id => !actual.includes(id))

  const problems: string[] = []
  for (const id of missing(declared, onDisk)) problems.push(`${id}: the inventory declares it but docs/schemas/${id}.json is missing`)
  for (const id of missing(onDisk, declared)) problems.push(`${id}: docs/schemas/${id}.json is not declared in COMMANDS`)
  for (const id of missing(declared, validated)) problems.push(`${id}: declared in COMMANDS but this gate never validate()s it`)
  for (const id of missing(validated, declared)) problems.push(`${id}: validate()d here but not declared in COMMANDS`)
  if (problems.length > 0) {
    console.error('✗ CLI --json coverage drift (COMMANDS ↔ docs/schemas ↔ verify-cli-json)')
    for (const problem of problems) console.error(`  ${problem}`)
    process.exit(1)
  }
}

/** The snapshot the control-plane mock compiles, accepted by the data plane's check. */
const snapshot = {
  generation: 1,
  compiledAt: '2026-01-01T00:00:00Z',
  timezones: { dev: 'UTC' },
  tags: [],
  limits: [{
    id: 'gate-limit',
    orgId: 'dev',
    targetKind: 'budget_tag',
    targetId: 'batch',
    window: 'daily',
    hardMicros: 1000,
    anchorAt: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
  }],
  rateLimits: [],
  exceptions: [],
}

/** The managed document the mock control plane serves as the active bundle. */
const managed = { deploymentConfig: { host: '127.0.0.1', port: 18080 } }

/**
 * A control-plane stub for the commands that cannot run offline.
 *
 * `config diff` needs an "after" side, `budgets show` reads the compiled
 * snapshot, and `budgets sync` probes and then converges rows. The routes
 * answer the real envelopes the CLI resolves, so the gate exercises the same
 * code path a live plane drives, not a hand-built fixture.
 */
const control = createServer((request, response) => {
  const path = (request.url ?? '/').replace(/^\/admin\/api\/admin/, '')
  const send = (body: unknown, status = 200): void => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  if (path === '/bundle') return send({ version: 1, document: managed })
  if (path === '/bundle/versions') return send([{ version: 1, active: true }])
  if (path === '/bundle/versions/1') return send({ version: 1, document: managed })
  if (path === '/budgets') return send({ tags: [], limits: [], rateLimits: [], exceptions: [] })
  if (path === '/budgets/snapshot') return send({ snapshot, contentDigest: 'sha256:cli-json-gate' })
  if (request.method === 'POST' || request.method === 'PATCH') return send({}, 201)
  send({ error: { code: 'not_found', message: `no mock route for ${path}` } }, 404)
})

try {
  assertCoverage()
  assertFailureSites()

  // D70: the deployment config is YAML. A JSON file is refused, so this gate
  // writes the same fixture in the one format the CLI reads.
  mkdirSync(join(directory, 'config'), { recursive: true })
  writeFileSync(join(directory, 'config/gateway.config.yaml'), [
    'bootstrap:',
    '  version: 0.0.1',
    '  deployEnv: test',
    '  instanceId: cli-json-gate',
    '  host: 127.0.0.1',
    '  port: 18080',
    `  dataDir: '${join(directory, 'data')}'`,
    `  ledger: '${join(directory, 'data/usage.jsonl')}'`,
    'deploymentConfig: {}',
    'accessPolicy:',
    '  authority: control-db',
    '  org: dev',
    'budget:',
    '  authority: control-db',
    '  seed: budgets.yaml',
    '  enabled: true',
    'modelRegistry:',
    '  authority: control-db',
    '  seed: registry.yaml',
    'priceCatalog:',
    '  authority: report',
    '',
  ].join('\n'))

  // The one-shot workflow's offline half: validate an unsigned snapshot with
  // the same check the data plane uses. No control plane is involved.
  mkdirSync(join(directory, 'data'), { recursive: true })
  const snapshotPath = join(directory, 'data/budgets.snapshot.json')
  writeFileSync(snapshotPath, JSON.stringify(snapshot))

  validate('version', await run(['version', '--json']))
  validate('vendor', await run(['vendor', '--json']))
  validate('config-check', await run(['config', 'check', '--json']))
  validate('config', await run(['config', 'dump', '--json']))
  // §10.7: provenance is opt-in; the wrapper carries a source on every scalar.
  validate('config-provenance', await run(['config', 'dump', '--provenance', '--json']))
  validate('doctor', await run(['doctor', '--json']))

  // D-C09-5: the per-command `--json` contract. `serve`/`admin`/`control serve`
  // are long-running and are deliberately not here; their machine surface is
  // the HTTP API and the JSON-line log.
  writeFileSync(join(directory, 'prompt.txt'), 'You are a helpful assistant.\nAnswer concisely.\n')
  validate('cache-lint', await run(['cache', 'lint', join(directory, 'prompt.txt'), '--json']))
  validate('registry-validation', await run(['registry', 'validate', '--registry', join(root, 'config/registry.yaml'), '--json']))
  validate('reconcile-status', await run(['control', 'reconcile', '--status', '--json']))
  validate('budgets-verify', await run(['budgets', 'verify', '--file', snapshotPath, '--json']))

  // one failing invocation per allowlisted shape, validated against the
  // same document a consumer writes one failure branch against. The retired
  // `policy.remote` channel makes the diagnostic path deterministic.
  writeFileSync(badConfigPath, 'policy:\n  remote:\n    endpoint: http://example.test\n')
  writeFileSync(badRegistryPath, 'models: {\n')
  writeFileSync(badSnapshotPath, '{"schema": "nope"}\n')
  for (const path of FAILURE_PATHS) {
    const output = await run(path.args)
    validateAt(path.schema, output)
    if (shapeOf(output) !== path.shape) {
      console.error(`✗ ${path.args.join(' ')} printed a ${shapeOf(output)} failure, not ${path.shape}`)
      process.exit(1)
    }
  }

  // The managed-document half of the bundle CLI runs offline; the diff needs an
  // "after" side, so the mock control plane answers in the current envelope.
  const managedPath = join(directory, 'managed.yaml')
  writeFileSync(managedPath, 'deploymentConfig:\n  host: 127.0.0.1\n  port: 18080\n')
  const diffPath = join(directory, 'diff.yaml')
  writeFileSync(diffPath, 'deploymentConfig:\n  host: 127.0.0.1\n  cache:\n    l0:\n      enabled: true\n')
  validate('config-get', await run(['config', 'get', 'deploymentConfig.host', '--file', managedPath, '--json']))
  validate('config-mutation', await run(['config', 'set', 'deploymentConfig.host', '0.0.0.0', '--file', managedPath, '--json']))
  validate('config-mutation', await run(['config', 'unset', 'deploymentConfig.port', '--file', managedPath, '--json']))

  await new Promise<void>((ready, failed) => {
    control.once('error', failed)
    control.listen(0, '127.0.0.1', ready)
  })
  const base = `http://127.0.0.1:${String((control.address() as AddressInfo).port)}`
  validate('config-diff', await run(['config', 'diff', '--file', diffPath, '--url', base, '--json']))

  const budgetsPath = join(directory, 'budgets.yaml')
  writeFileSync(budgetsPath, [
    'version: 1',
    'tags:',
    '  - name: batch',
    'limits:',
    '  - targetKind: budget_tag',
    '    targetId: batch',
    '    window: daily',
    '    hardMicros: 1000',
    '',
  ].join('\n'))
  validate('budgets-show', await run(['budgets', 'show', '--url', base, '--json']))
  validate('budgets-sync', await run(['budgets', 'sync', '--file', budgetsPath, '--dry-run', '--url', base, '--json']))
  validate('budgets-sync', await run(['budgets', 'sync', '--file', budgetsPath, '--url', base, '--json']))

  // The audit family's `--json` error shapes are stable without a
  // configured ledger or an on-disk pack (no --out / no pack path). The success
  // verdict for `audit verify` is exercised against a real signed pack in
  // tests/integration/audit-verify-cli.spec.ts.
  validate('audit-export-pack', await run(['audit', 'export-pack', '--json']))
  validate('audit-verify', await run(['audit', 'verify', '--json']))

  // The human path parses and re-emits YAML; it is not a second writer.
  const dumped = await execFileAsync(process.execPath, [bin, 'config', 'dump', '--yaml'], { cwd: directory, encoding: 'utf8' })
  if (!String(dumped.stdout).includes('host: 127.0.0.1')) {
    console.error('✗ config dump --yaml did not round-trip the fixture')
    process.exit(1)
  }

  const identity = join(directory, 'identity.json')
  const created = await run(['keys', 'create', '--identity', identity, '--org', 'acme', '--json']) as { id: string }
  validate('key-created', created)
  validate('keys', await run(['keys', 'list', '--identity', identity, '--json']))
  validate('key-rotated', await run(['keys', 'rotate', '--id', created.id, '--identity', identity, '--json']))
  validate('key-revoked', await run(['keys', 'revoke', '--id', created.id, '--identity', identity, '--json']))

  console.log('✓ every CLI --json output matches its schema')
} finally {
  control.close()
  rmSync(directory, { recursive: true, force: true })
}
