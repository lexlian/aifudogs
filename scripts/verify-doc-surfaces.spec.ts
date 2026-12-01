// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for `verify:doc-surfaces`. The gate reads four doc surfaces
 * against their code owners, so every failure mode is exercised with
 * in-memory sources: a gate nobody has seen fail may be a no-op
 * (a gate nobody has seen fail may be a no-op).
 */

import { describe, expect, it } from 'vitest'
import {
  chainStepsOf,
  checkCommandSurface,
  checkConfigFences,
  checkDefaultConfigPath,
  checkDocSurfaces,
  checkVerifyAllChain,
  commandsOf,
  fenceAfterHeading,
  helpFamiliesOf,
  parseConfigSchema,
  parseHelpText,
  topLevelKeys,
  type ConfigSchema,
} from './verify-doc-surfaces.ts'

const CONFIG_SOURCE = 'packages/cli/src/config.ts'
const MANIFEST = 'package.json'
const HELP = 'packages/i18n/src/locales/en.ts'
const GUIDE = 'docs/using-the-cli-and-test-client.md'
const AGENTS = 'AGENTS.md'

const CONFIG_SOURCE_TEXT = `
export const DEFAULT_CONFIG_PATH = 'config/gateway.config.yaml'
export const CONFIG_DOCUMENT_KEYS = [
  'bootstrap', 'deploymentConfig', 'accessPolicy', 'budget', 'modelRegistry', 'priceCatalog',
] as const
const BOOTSTRAP_KEYS: ReadonlySet<string> = new Set([
  'version', 'instanceId', 'host', 'port', 'dataDir', 'identityFile', 'apiKeys', 'controlPlane',
])
const DEPLOYMENT_KEYS: ReadonlySet<string> = new Set([
  'maxAttempts', 'egress', 'console', 'policy',
])
const FLAT_KEY_REPLACEMENTS: Readonly<Record<string, string>> = {
  host: 'bootstrap.host',
  port: 'bootstrap.port',
  dataDir: 'bootstrap.dataDir',
  models: 'registry.yaml',
}
function validateSection(
  value: unknown,
  configPath: string,
  name: string,
  keys: readonly string[],
): void {}
  const policy = validateSection(document.accessPolicy, configPath, 'accessPolicy', ['authority', 'org'])
  const budget = validateSection(document.budget, configPath, 'budget', [
    'authority', 'seed', 'source',
  ])
`

const HELP_TEXT = `aifudogs — enterprise LLM gateway

Usage:
  aifudogs serve   [--host H] [--json]
  aifudogs admin   [--no-open]
  aifudogs control serve [--host H]
  aifudogs doctor  [--config PATH] [--json]
  aifudogs config  check|dump [--config PATH] [--json]
  aifudogs audit   export-pack --out <dir> [--json]
  aifudogs org     kinds|units [--json]
  aifudogs keys    list|create [--json]
  aifudogs vendor  [--json]
  aifudogs version [--json]
`

const REFERENCE = `## 3. CLI reference

\`\`\`bash
aifudogs serve   [--host H] [--json]
aifudogs admin   [--no-open]
aifudogs control serve [--host H]
aifudogs doctor  [--config PATH] [--json]
aifudogs config  check|dump [--config PATH] [--json]
aifudogs audit   export-pack --out <dir> [--json]
aifudogs org     kinds|units [--json]
aifudogs keys    list|create [--json]
aifudogs vendor  [--json]
aifudogs version [--json]
\`\`\`
`

const CHAIN_BLOCK = `<!-- verify:all-chain:start -->
\`verify:one\`, \`verify:two\`
<!-- verify:all-chain:end -->
`

function schema(): ConfigSchema {
  const parsed = parseConfigSchema(CONFIG_SOURCE_TEXT)
  if (parsed === null) throw new Error('the fixture schema did not parse')
  return parsed
}

describe('the schema reader', () => {
  it('reads the default path, the document keys and the section keys', () => {
    const parsed = schema()
    expect(parsed.defaultPath).toBe('config/gateway.config.yaml')
    expect(parsed.documentKeys).toContain('bootstrap')
    expect(parsed.documentKeys).toHaveLength(6)
    expect(parsed.sectionKeys['bootstrap']).toContain('identityFile')
    expect(parsed.sectionKeys['deploymentConfig']).toContain('egress')
    expect(parsed.sectionKeys['accessPolicy']).toEqual(['authority', 'org'])
    expect(parsed.sectionKeys['budget']).toEqual(['authority', 'seed', 'source'])
  })

  it('reads the flat keys the six-key schema replaced', () => {
    expect(schema().flatKeys).toEqual(['host', 'port', 'dataDir', 'models'])
  })

  it('refuses a source it cannot read', () => {
    expect(parseConfigSchema('export const NOTHING = 1\n')).toBeNull()
  })
})

describe('the default config path', () => {
  it('accepts the owner literal', () => {
    const found: string[] = []
    checkDefaultConfigPath(
      new Map([
        [GUIDE, '# the config path defaults to `config/gateway.config.yaml` in the CWD\n'],
      ]),
      schema(),
      found,
    )
    expect(found).toEqual([])
  })

  it('rejects a bare file name that reads as the default', () => {
    const found: string[] = []
    checkDefaultConfigPath(
      new Map([
        [GUIDE, '# the config path defaults to `gateway.config.yaml` in the CWD\n'],
      ]),
      schema(),
      found,
    )
    expect(found.some(problem => problem.includes('not the default path'))).toBe(true)
  })

  it('accepts a path the operator chose explicitly', () => {
    const found: string[] = []
    checkDefaultConfigPath(
      new Map([
        [GUIDE, 'serve --config gateway.config.yaml\n'],
      ]),
      schema(),
      found,
    )
    expect(found).toEqual([])
  })

  it('reports the missing file', () => {
    const found: string[] = []
    checkDefaultConfigPath(new Map(), schema(), found)
    expect(found.some(problem => problem.includes('missing'))).toBe(true)
  })
})

describe('the config fences', () => {
  it('accepts a marked document', () => {
    const found: string[] = []
    checkConfigFences(
      new Map([
        [GUIDE, '```yaml\n# deployment-config\nbootstrap:\n  host: 127.0.0.1\ndeploymentConfig:\n  maxAttempts: 3\n```\n'],
      ]),
      schema(),
      found,
    )
    expect(found).toEqual([])
  })

  it('rejects an unmarked flat document', () => {
    const found: string[] = []
    checkConfigFences(
      new Map([
        [GUIDE, '```yaml\nhost: 127.0.0.1\nport: 8080\n```\n'],
      ]),
      schema(),
      found,
    )
    expect(found.some(problem => problem.includes('no marker'))).toBe(true)
  })

  it('rejects a flat heredoc that writes the config file', () => {
    const found: string[] = []
    checkConfigFences(
      new Map([
        [GUIDE, "cat > gateway.config.yaml <<'EOF'\nhost: 127.0.0.1\nEOF\n"],
      ]),
      schema(),
      found,
    )
    expect(found.some(problem => problem.includes('not a top-level key'))).toBe(true)
  })

  it('rejects a document without the required sections', () => {
    const found: string[] = []
    checkConfigFences(
      new Map([
        [GUIDE, '```yaml\n# deployment-config\nbootstrap:\n  host: 127.0.0.1\n```\n'],
      ]),
      schema(),
      found,
    )
    expect(found.some(problem => problem.includes('deploymentConfig'))).toBe(true)
  })

  it('accepts a fragment whose keys belong to the named section', () => {
    const found: string[] = []
    checkConfigFences(
      new Map([
        [GUIDE, '```yaml\n# deployment-config fragment: bootstrap\nhost: 127.0.0.1\napiKeys: []\n```\n'],
      ]),
      schema(),
      found,
    )
    expect(found).toEqual([])
  })

  it('rejects a fragment whose keys belong to another section', () => {
    const found: string[] = []
    checkConfigFences(
      new Map([
        [GUIDE, '```yaml\n# deployment-config fragment: bootstrap\negress:\n  allowPrivate: true\n```\n'],
      ]),
      schema(),
      found,
    )
    expect(found.some(problem => problem.includes('not a key of bootstrap'))).toBe(true)
  })

  it('leaves a registry seed alone', () => {
    const found: string[] = []
    checkConfigFences(
      new Map([
        [GUIDE, '```yaml\nversion: 1\nproviders:\n  - id: mock\nmodels:\n  - id: mock-chat\n```\n'],
      ]),
      schema(),
      found,
    )
    expect(found).toEqual([])
  })
})

describe('the verify:all chain', () => {
  it('reads the steps of a chain', () => {
    expect(chainStepsOf('bun run verify:a && bun run lint:b && pnpm run verify:c')).toEqual([
      'verify:a',
      'lint:b',
      'verify:c',
    ])
  })

  it('accepts a list that matches the chain', () => {
    const found: string[] = []
    checkVerifyAllChain(
      new Map([
        [MANIFEST, JSON.stringify({ scripts: { 'verify:all': 'bun run verify:one && bun run verify:two' } })],
        [AGENTS, CHAIN_BLOCK],
      ]),
      found,
    )
    expect(found).toEqual([])
  })

  it('rejects a list that misses a step', () => {
    const found: string[] = []
    checkVerifyAllChain(
      new Map([
        [MANIFEST, JSON.stringify({ scripts: { 'verify:all': 'bun run verify:one && bun run verify:two' } })],
        [AGENTS, '<!-- verify:all-chain:start -->\n`verify:one`\n<!-- verify:all-chain:end -->\n'],
      ]),
      found,
    )
    expect(found.some(problem => problem.includes('missing "verify:two"'))).toBe(true)
  })

  it('rejects a list in a different order', () => {
    const found: string[] = []
    checkVerifyAllChain(
      new Map([
        [MANIFEST, JSON.stringify({ scripts: { 'verify:all': 'bun run verify:one && bun run verify:two' } })],
        [AGENTS, '<!-- verify:all-chain:start -->\n`verify:two`, `verify:one`\n<!-- verify:all-chain:end -->\n'],
      ]),
      found,
    )
    expect(found.some(problem => problem.includes('different order'))).toBe(true)
  })

  it('rejects a file without the marked list', () => {
    const found: string[] = []
    checkVerifyAllChain(
      new Map([
        [MANIFEST, JSON.stringify({ scripts: { 'verify:all': 'bun run verify:one' } })],
        [AGENTS, 'no list here\n'],
      ]),
      found,
    )
    expect(found.some(problem => problem.includes('no chain list'))).toBe(true)
  })
})

describe('the command surface', () => {
  it('reads the family verbs from the help', () => {
    expect([...helpFamiliesOf(HELP_TEXT.split('\n'))].sort()).toEqual([
      'audit',
      'config',
      'control',
      'keys',
      'org',
    ])
  })

  it('does not read a description as a subcommand', () => {
    const families = helpFamiliesOf(HELP_TEXT.split('\n'))
    const tokens = commandsOf(['aifudogs admin              serve + open the console'], families)
    expect(tokens).toEqual([{ verb: 'admin' }])
  })

  it('ignores the banner line', () => {
    const families = helpFamiliesOf(HELP_TEXT.split('\n'))
    expect(commandsOf(['aifudogs — enterprise LLM gateway'], families)).toEqual([])
  })

  it('accepts a reference that matches the help', () => {
    const found: string[] = []
    checkCommandSurface(
      new Map([
        [HELP, `const en = {\n  'cli.help': \`${HELP_TEXT}\`,\n}\n`],
        [GUIDE, REFERENCE],
      ]),
      found,
    )
    expect(found).toEqual([])
  })

  it('rejects a reference that misses a command', () => {
    const found: string[] = []
    checkCommandSurface(
      new Map([
        [HELP, `const en = {\n  'cli.help': \`${HELP_TEXT}\`,\n}\n`],
        [GUIDE, REFERENCE.replace('aifudogs vendor  [--json]\n', '')],
      ]),
      found,
    )
    expect(found.some(problem => problem.includes('does not list "vendor"'))).toBe(true)
  })

})

describe('the gate as a whole', () => {
  it('reports the missing surfaces', () => {
    const result = checkDocSurfaces(new Map())
    expect(result.problems.length).toBeGreaterThan(0)
    expect(result.problems.some(problem => problem.includes('missing'))).toBe(true)
  })
})

describe('the fence helpers', () => {
  it('reads the top-level keys of a fence', () => {
    expect(topLevelKeys(['# a comment', 'bootstrap:', '  host: 127.0.0.1', '', 'deploymentConfig:'])).toEqual([
      'bootstrap',
      'deploymentConfig',
    ])
  })

  it('finds the fence after a heading', () => {
    const fence = fenceAfterHeading(REFERENCE, '## 3. CLI reference')
    expect(fence).not.toBeNull()
    expect(fence?.body[0]).toContain('aifudogs serve')
  })

  it('reads the shipped help text', () => {
    expect(parseHelpText("const en = {\n  'cli.help': `line one\\nline two`,\n}\n")).toContain('line one')
    expect(parseHelpText('const en = {}\n')).toBeNull()
  })
})
