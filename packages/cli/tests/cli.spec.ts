import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { dump } from 'js-yaml'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { parseArgs, UsageError } from '../src/args.ts'
import { apiKeysConfig, federatedOidcConfig, isLoopbackHost } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/** The CLI. */

const run = promisify(execFile)
const mainPath = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url))
const directories: string[] = []

/** The package's own version, read from the manifest the CLI reads it from. */
async function manifestVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { version?: string }
  return manifest.version ?? '0.0.0'
}

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

async function directory(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), 'aifudogs-cli-'))
  directories.push(created)
  return created
}

/** The strict six-key document the loader accepts, with test-specific sections. */
function sixKey(document: {
  bootstrap?: Record<string, unknown>
  deploymentConfig?: Record<string, unknown>
}): string {
  return dump({
    bootstrap: { instanceId: 'test-gateway', ...document.bootstrap },
    deploymentConfig: document.deploymentConfig ?? {},
    accessPolicy: { authority: 'control-db', org: 'default' },
    budget: { authority: 'control-db' },
    modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
    priceCatalog: { authority: 'report' },
  }, { noRefs: true })
}

/** Run the CLI in a directory and capture stdout. */
async function cli(args: readonly string[], cwd = process.cwd()): Promise<{ stdout: string; code: number }> {
  try {
    const result = await run(process.execPath, [mainPath, ...args], { cwd, timeout: 30_000 })
    return { stdout: result.stdout, code: 0 }
  } catch (error) {
    const failure = error as { stdout?: string; code?: number }
    return { stdout: failure.stdout ?? '', code: failure.code ?? 1 }
  }
}

describe('the argument parser', () => {
  it('produces a discriminated union', () => {
    expect(parseArgs([])).toEqual({ kind: 'help' })
    expect(parseArgs(['version', '--json'])).toEqual({ kind: 'version', json: true })
    expect(parseArgs(['config', 'dump'])).toEqual({ kind: 'config', sub: 'dump', json: false, yaml: false })
    expect(parseArgs(['config', 'dump', '--yaml'])).toEqual({ kind: 'config', sub: 'dump', json: false, yaml: true })
    expect(parseArgs(['keys', 'create', '--name', 'ci', '--org', 'acme'])).toMatchObject({
      kind: 'keys',
      sub: 'create',
      name: 'ci',
      org: 'acme',
    })
    expect(parseArgs(['serve', '--port', '9000'])).toMatchObject({ kind: 'serve', port: 9000 })
  })

  it('treats --help anywhere in argv as a request for help', () => {
    // `aifudogs keys create --help` used to run the command: it reached the
    // control plane and returned 401 instead of printing the surface.
    expect(parseArgs(['keys', 'create', '--help'])).toEqual({ kind: 'help' })
    expect(parseArgs(['serve', '-h'])).toEqual({ kind: 'help' })
    expect(parseArgs(['doctor', '--config', 'x.yaml', '--help'])).toEqual({ kind: 'help' })
  })

  it('rejects an unknown command and a malformed option with a next step', () => {
    expect(() => parseArgs(['wat'])).toThrow(UsageError)
    expect(() => parseArgs(['serve', '--port', 'nope'])).toThrow(/non-negative integer/)
  })
})

describe('the CLI', () => {
  it('prints a version without loading the data plane', async () => {
    const result = await cli(['version', '--json'])
    const version = JSON.parse(result.stdout) as { version: string; node: string }
    expect(result.code).toBe(0)
    // The manifest is the authority, so a release bump never edits a test.
    expect(version.version).toBe(await manifestVersion())
    expect(version.node.length).toBeGreaterThan(0)
  })

  it('keeps the data-plane import lazy', async () => {
    const source = await readFile(mainPath, 'utf8')
    // The serve module is reached only through a dynamic import inside its case.
    expect(source).toContain("await import('./serve.ts')")
    const versionCase = source.indexOf("case 'version'")
    const serveCase = source.indexOf("case 'serve'")
    expect(versionCase).toBeGreaterThan(-1)
    expect(serveCase).toBeGreaterThan(versionCase)
  })

  it('checks and dumps config, redacting secrets, with --json', async () => {
    const dir = await directory()
    const path = join(dir, 'gateway.config.yaml')
    await writeFile(path, sixKey({
      bootstrap: {
        port: 9001,
        upstream: { baseUrl: 'http://x', apiKey: 'sk-secret' },
      },
    }))

    const check = await cli(['config', 'check', '--config', path, '--json'])
    expect(JSON.parse(check.stdout)).toEqual({ ok: true, path, found: true })

    const dump = await cli(['config', 'dump', '--config', path, '--json'])
    expect(JSON.parse(dump.stdout).bootstrap.upstream).toEqual({ baseUrl: 'http://x', apiKey: '[redacted]' })
  })

  it('redacts the key field of a bootstrap.apiKeys entry', async () => {
    const dir = await directory()
    const path = join(dir, 'gateway.config.yaml')
    await writeFile(path, [
      'bootstrap:',
      '  instanceId: keys',
      '  host: 127.0.0.1',
      '  port: 9003',
      '  apiKeys:',
      '    - key: sk-gw-dev-local',
      '      tenant: dev',
      '      virtualModels: [v_chat]',
      'deploymentConfig: {}',
      '',
    ].join('\n'))

    const dump = await cli(['config', 'dump', '--config', path, '--json'])
    const entry = JSON.parse(dump.stdout).bootstrap.apiKeys[0]
    expect(entry.key).toBe('[redacted]')
    expect(entry.tenant).toBe('dev')
  })

  it('dumps YAML with --yaml and keeps --json as the machine contract', async () => {
    const dir = await directory()
    const path = join(dir, 'gateway.config.yaml')
    await writeFile(path, sixKey({
      bootstrap: {
        port: 9002,
        upstream: { baseUrl: 'http://x', apiKey: 'sk-secret' },
      },
    }))

    const yaml = await cli(['config', 'dump', '--config', path, '--yaml'])
    expect(yaml.code).toBe(0)
    expect(yaml.stdout).toContain('port: 9002')
    // The secret is redacted on the human path too.
    expect(yaml.stdout).not.toContain('sk-secret')
    expect(yaml.stdout).toContain('[redacted]')

    const json = JSON.parse((await cli(['config', 'dump', '--config', path, '--json'])).stdout) as {
      bootstrap: { port: number; deployEnv: string }
    }
    expect(json.bootstrap.port).toBe(9002)
    expect(json.bootstrap.deployEnv).toBe('prod')
  })

  it('does not let a default override an explicit upstream or dataDir', async () => {
    const dir = await directory()
    const path = join(dir, 'gateway.config.yaml')
    await writeFile(path, sixKey({
      bootstrap: {
        dataDir: join(dir, 'custom-data'),
        upstream: { baseUrl: 'http://127.0.0.1:8000/v1', model: 'local-model' },
      },
    }))
    const dump = await cli(['config', 'dump', '--config', path, '--json'])
    const config = JSON.parse(dump.stdout) as { bootstrap: Record<string, unknown> }
    // Models are a registry fact now; the deployment config never carries them.
    expect(config.bootstrap.models).toBeUndefined()
    // A custom dataDir owns its ledger path rather than inheriting data/usage.jsonl.
    expect(config.bootstrap.ledger).toBeUndefined()
    expect(config.bootstrap.upstream).toEqual({ baseUrl: 'http://127.0.0.1:8000/v1', model: 'local-model' })
  })

  it('reports a malformed config as structured JSON', async () => {
    const dir = await directory()
    const path = join(dir, 'gateway.config.yaml')
    await writeFile(path, 'host: [unclosed\n')
    const result = await cli(['config', 'check', '--config', path, '--json'])
    expect(result.code).toBe(1)
    const body = JSON.parse(result.stdout) as { ok: boolean; error: { stage: string; expected: string; next: string } }
    expect(body.ok).toBe(false)
    expect(body.error.stage).toBe('config')
    expect(body.error.expected).toContain('YAML')
    expect(body.error.next).toContain('config check')
  })

  it('refuses a JSON config and names the YAML file', async () => {
    const dir = await directory()
    const jsonPath = join(dir, 'gateway.config.json')
    await writeFile(jsonPath, JSON.stringify({ port: 9003 }))
    const rejectedPath = await cli(['config', 'check', '--config', jsonPath, '--json'])
    expect(rejectedPath.code).toBe(1)
    const byPath = JSON.parse(rejectedPath.stdout) as { ok: boolean; error: { expected: string; received: string } }
    expect(byPath.ok).toBe(false)
    expect(byPath.error.expected).toBe('config/gateway.config.yaml')

    // A JSON document under a .yaml name is refused the same way: there is no
    // dual parser to fall back to (D70).
    const disguised = join(dir, 'disguised.yaml')
    await writeFile(disguised, JSON.stringify({ port: 9003 }))
    const rejectedContent = await cli(['config', 'check', '--config', disguised, '--json'])
    expect(rejectedContent.code).toBe(1)
    const byContent = JSON.parse(rejectedContent.stdout) as { ok: boolean; error: { received: string } }
    expect(byContent.error.received).toContain('JSON')
  })

  it('runs the whole key lifecycle and never persists the secret', async () => {
    const dir = await directory()
    const identity = join(dir, 'identity.json')
    const created = await cli(['keys', 'create', '--identity', identity, '--org', 'acme',
      '--department', 'eng', '--team', 'platform', '--project', 'gateway', '--application', 'api', '--json'])
    expect(created.code).toBe(0)
    const issued = JSON.parse(created.stdout) as { id: string; secret: string }
    expect(issued.secret).toMatch(/^sk-gw-live-/)

    const file = await readFile(identity, 'utf8')
    expect(file).not.toContain(issued.secret.split('.')[1])

    const list = await cli(['keys', 'list', '--identity', identity, '--json'])
    expect(JSON.parse(list.stdout)).toMatchObject([
      {
        id: issued.id,
        orgId: 'acme',
        orgUnitId: 'api',
        path: 'acme/eng/platform/gateway/api',
      },
    ])

    const rotated = await cli(['keys', 'rotate', '--identity', identity, '--id', issued.id, '--overlap-ms', '1000', '--json'])
    expect(rotated.code).toBe(0)
    expect((JSON.parse(rotated.stdout) as { secret: string }).secret).not.toBe(issued.secret)

    const revoked = await cli(['keys', 'revoke', '--identity', identity, '--id', issued.id, '--json'])
    expect(JSON.parse(revoked.stdout)).toMatchObject({ id: issued.id, disabled: true })
  })

  it('reports doctor checks as JSON', async () => {
    const dir = await directory()
    await writeFile(join(dir, 'gateway.config.yaml'), sixKey({
      bootstrap: {
        dataDir: join(dir, 'data'),
        ledger: join(dir, 'data/usage.jsonl'),
      },
    }))
    const result = await cli(['doctor', '--json'], dir)
    expect(result.code).toBe(0)
    const report = JSON.parse(result.stdout) as { ok: boolean; checks: Array<{ name: string; status: string }> }
    expect(report.ok).toBe(true)
    expect(report.checks.map(check => check.name)).toEqual(['config', 'identity', 'ledger', 'upstream', 'state-store', 'plugin-plan', 'spend-data', 'vendor-tree', 'price-source'])
  })

  it('lists the vendored tree', async () => {
    const result = await cli(['vendor', '--json'])
    const packages = JSON.parse(result.stdout) as Array<{ name: string; license: string }>
    expect(packages.length).toBeGreaterThanOrEqual(9)
    expect(packages.every(entry => entry.name.startsWith('@aifudogs/'))).toBe(true)
    expect(packages.every(entry => entry.license.length > 0)).toBe(true)
  })
})


describe('the federated identity config', () => {
  const oidc = {
    issuer: 'https://idp.example.com',
    audience: 'https://gateway.example.com',
    jwksUri: 'https://idp.example.com/jwks.json',
  }

  it('is inert when the section is absent', () => {
    expect(federatedOidcConfig({}, '/tmp/gateway.config.yaml')).toBeUndefined()
  })

  it('returns the section when it is complete', () => {
    const config = { identityFile: 'identity.json', federated: { oidc } }
    expect(federatedOidcConfig(config, '/tmp/gateway.config.yaml')).toEqual(oidc)
  })

  it('fails startup when a required field is missing', () => {
    const config = { identityFile: 'identity.json', federated: { oidc: { issuer: oidc.issuer, audience: oidc.audience } } }
    try {
      federatedOidcConfig(config, '/tmp/gateway.config.yaml')
      throw new Error('expected a startup error')
    } catch (error) {
      expect(error).toBeInstanceOf(StartupError)
      expect((error as StartupError).diagnostic.stage).toBe('config')
      expect((error as StartupError).diagnostic.received).toContain('jwksUri')
    }
  })

  it('refuses federated identity with no local identity file', () => {
    // A verifier with no org tree cannot resolve anything; silently ignoring
    // the section would be an unnoticed outage.
    expect(() => federatedOidcConfig({ federated: { oidc } }, '/tmp/gateway.config.yaml'))
      .toThrow(/identity file/)
  })
})

describe('the development key config (D31)', () => {
  const path = '/tmp/gateway.config.yaml'
  const key = { key: 'sk-gw-dev', tenant: 'dev' }

  it('is inert when the section is absent or empty', () => {
    expect(apiKeysConfig({}, path, '127.0.0.1')).toBeUndefined()
    expect(apiKeysConfig({ apiKeys: [] }, path, '127.0.0.1')).toBeUndefined()
  })

  it('returns the keys on a loopback listener', () => {
    expect(apiKeysConfig({ apiKeys: [key] }, path, '127.0.0.1')).toEqual([key])
    expect(apiKeysConfig({ apiKeys: [key] }, path, '::1')).toEqual([key])
    expect(apiKeysConfig({ apiKeys: [key] }, path, 'localhost')).toEqual([key])
  })

  it('retains the configured data region on a plaintext key', () => {
    const regionalKey = { ...key, dataRegion: 'eu-west-1' }
    expect(apiKeysConfig({ apiKeys: [regionalKey] }, path, '127.0.0.1')).toEqual([regionalKey])
  })

  it('refuses a plaintext key on a public interface', () => {
    // A development key on 0.0.0.0 is a production credential.
    expect(() => apiKeysConfig({ apiKeys: [key] }, path, '0.0.0.0'))
      .toThrow(/loopback/)
    expect(isLoopbackHost('0.0.0.0')).toBe(false)
    expect(isLoopbackHost('192.168.1.10')).toBe(false)
  })

  it('refuses two credential families in one process', () => {
    expect(() => apiKeysConfig({ apiKeys: [key], identityFile: 'identity.json' }, path, '127.0.0.1'))
      .toThrow(/both/)
  })

  it('refuses an unusable or duplicated key', () => {
    expect(() => apiKeysConfig({ apiKeys: [{ key: '', tenant: 'dev' }] }, path, '127.0.0.1'))
      .toThrow(/missing/)
    expect(() => apiKeysConfig({ apiKeys: [{ key: 'sk-gw-dev', tenant: '' }] }, path, '127.0.0.1'))
      .toThrow(/missing/)
    expect(() => apiKeysConfig({ apiKeys: [key, key] }, path, '127.0.0.1'))
      .toThrow(/twice/)
  })

  it('folds all to the All literal, so a lower-case config cannot grant nothing', () => {
    const [folded] = apiKeysConfig({
      apiKeys: [{ ...key, virtualModels: ['v_chat'], operations: ['all'] }],
    }, path, '127.0.0.1')!
    expect(folded?.operations).toEqual(['All'])
  })

  it('refuses an entitlement the listener would reject at request time', () => {
    // An unknown operation, a bare model id, a malformed virtual-model id,
    // or All beside an operation it already implies is a startup failure, not a
    // key that silently grants nothing.
    const diagnostic = (input: Parameters<typeof apiKeysConfig>[0]): { expected?: string; received?: string } => {
      try {
        apiKeysConfig(input, path, '127.0.0.1')
      } catch (error) {
        return (error as { diagnostic?: { expected?: string; received?: string } }).diagnostic ?? {}
      }
      throw new Error('the config was accepted')
    }
    expect(diagnostic({ apiKeys: [{ ...key, operations: ['completion'] }] }).expected)
      .toContain('apiKeys[0].operations')
    expect(diagnostic({ apiKeys: [{ ...key, models: ['gpt-4o'] }] }).expected)
      .toContain('apiKeys[0].models')
    expect(diagnostic({ apiKeys: [{ ...key, virtualModels: ['v_chat/x'] }] }).expected)
      .toContain('apiKeys[0].virtualModels')
    // The deprecated alias is read, and names itself in its diagnostic.
    expect(diagnostic({ apiKeys: [{ ...key, groups: ['v_chat/x'] }] }).expected)
      .toContain('apiKeys[0].groups')
    // Naming both spellings of one authority is refused rather than merged.
    expect(diagnostic({ apiKeys: [{ ...key, virtualModels: ['v_chat'], groups: ['v_other'] }] }).received)
      .toContain('both')
    expect(diagnostic({ apiKeys: [{ ...key, operations: ['All', 'models:list'] }] }).received)
      .toContain('already covers')
  })

  it('reads an empty list as the 0-N case, not an error', () => {
    const [folded] = apiKeysConfig({
      apiKeys: [{ ...key, models: [], virtualModels: ['v_chat'], operations: ['chat:complete'] }],
    }, path, '127.0.0.1')!
    expect(folded?.models).toBeUndefined()
    expect(folded?.virtualModels).toEqual(['v_chat'])
  })

  it('drops a role a config still carries', () => {
    const [folded] = apiKeysConfig({
      apiKeys: [{ ...key, roles: ['admin'] } as never],
    }, path, '127.0.0.1')!
    expect(folded).not.toHaveProperty('roles')
  })
})
