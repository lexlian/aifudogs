// SPDX-License-Identifier: Apache-2.0
/**
 * One command inventory, and the gates that check it.
 *
 * The help/docs parity spec that used to live here was deleted in `fd582a3`
 * and replaced with `commands.size > 0`. This restores a real assertion from
 * the runtime surface: `COMMANDS` in `args.ts` is the one inventory, and the
 * shipped help, the guide's CLI reference and the `--json` schema gate are
 * compared with it rather than with each other.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n, t } from '@aifudogs/gateway-i18n'
import {
  COMMANDS,
  CONFIG_BUNDLE_SUBS,
  commandFlags,
  commandKey,
  commandKeys,
  helpText,
  jsonSchemaIds,
} from '../src/args.ts'
import { configBundleHandlers } from '../src/config-bundle.ts'
import {
  GUIDE_REFERENCE_HEADING,
  commandsOf,
  fenceAfterHeading,
  helpFamiliesOf,
  parseHelpText,
  tokenKey,
} from '../../../scripts/verify-doc-surfaces.ts'

beforeAll(async () => { await initI18n('en') })

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Read a repository-relative file. */
function read(relative: string): string {
  return readFileSync(join(root, relative), 'utf8')
}

/** The command tokens a block of usage lines declares, using the doc gate's parser. */
function tokensOf(lines: readonly string[]): Set<string> {
  return new Set(commandsOf(lines, helpFamiliesOf(helpText(t).split('\n'))).map(tokenKey))
}

/** Every `--flag` token in a block of text. */
function flagsIn(text: string): Set<string> {
  return new Set([...text.matchAll(/(--[a-z][a-z0-9-]*)/g)].map(match => match[1]!))
}

/** The flags shown on the usage line(s) that declare each command key. */
function flagsByCommand(lines: readonly string[]): Map<string, Set<string>> {
  const families = helpFamiliesOf(helpText(t).split('\n'))
  const found = new Map<string, Set<string>>()
  for (const line of lines) {
    if (!line.trim().startsWith('aifudogs ')) continue
    const flags = flagsIn(line)
    for (const token of commandsOf([line], families)) {
      const key = tokenKey(token)
      const current = found.get(key) ?? new Set<string>()
      for (const flag of flags) current.add(flag)
      found.set(key, current)
    }
  }
  return found
}

describe('one inventory declares the shipped command surface', () => {
  it('gives every variant exactly one path for its --json output', () => {
    for (const entry of COMMANDS) {
      const key = commandKey(entry)
      const hasSchema = entry.schemaId !== undefined
      const hasOwner = entry.serialisedBy !== undefined
      expect(hasSchema && hasOwner, `${key} cannot have both a schema and a serialiser`).toBe(false)
      if (entry.json) {
        expect(hasSchema || hasOwner, `${key} declares --json with no schema and no owner`).toBe(true)
      } else {
        expect(hasSchema || hasOwner, `${key} is not --json`).toBe(false)
      }
      if (entry.serialisedBy !== undefined) {
        expect(entry.serialisedBy.trim().length, `${key} needs a reason, not an empty string`).toBeGreaterThan(0)
      }
    }
  })

  it('pins every CLI-owned --json output to a schema and a validate() call', () => {
    const ids = jsonSchemaIds()
    const gate = read('scripts/verify-cli-json.ts')
    const validated = new Set([...gate.matchAll(/\bvalidate\(\s*'([a-z0-9-]+)'/g)].map(match => match[1]!))
    const onDisk = readdirSync(join(root, 'docs/schemas'))
      .filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -'.json'.length))

    expect([...ids].sort(), 'the inventory and docs/schemas/ must name the same set').toEqual([...onDisk].sort())
    for (const id of ids) expect(validated.has(id), `${id} has no validate() call in verify-cli-json`).toBe(true)
    for (const id of validated) expect(ids, `${id} is validate()d but not declared in COMMANDS`).toContain(id)
  })

  it('declares all eleven bundle subcommands', () => {
    for (const sub of CONFIG_BUNDLE_SUBS) {
      const entry = COMMANDS.find(candidate => candidate.name === 'config' && candidate.sub === sub)
      expect(entry, `config ${sub} is missing from COMMANDS`).toBeDefined()
      expect(entry!.json, `config ${sub} must declare --json`).toBe(true)
    }
  })
})

describe('the help text and the guide derive from the inventory', () => {


  it('gives every declared flag a home in the help and in the guide', () => {
    const declared = commandFlags()
    const helpFlags = flagsIn(helpText(t))
    const fence = fenceAfterHeading(read('docs/using-the-cli-and-test-client.md'), GUIDE_REFERENCE_HEADING)
    const guideFlags = flagsIn(fence?.body.join('\n') ?? '')

    for (const flag of declared) expect(helpFlags.has(flag), `${flag} is missing from the help text`).toBe(true)
    for (const flag of declared) expect(guideFlags.has(flag), `${flag} is missing from the guide's CLI reference`).toBe(true)
    for (const flag of helpFlags) expect(declared, `${flag} is shown in help but not declared in COMMANDS`).toContain(flag)
  })

  it('shows each flag on the subcommand the inventory attaches it to', () => {
    // The union check above cannot see a flag on the wrong subcommand — the
    // jyps drift (`--to` on activate, `--out` on diff). This compares per key
    // in both directions: a declared flag must be shown, and a shown flag must
    // be declared for that key.
    const declaredByCommand = new Map<string, Set<string>>()
    for (const entry of COMMANDS) {
      const key = commandKey(entry)
      const current = declaredByCommand.get(key) ?? new Set<string>()
      for (const flag of entry.flags) current.add(flag)
      declaredByCommand.set(key, current)
    }
    const helpByCommand = flagsByCommand(helpText(t).split('\n'))
    const guideByCommand = flagsByCommand(
      fenceAfterHeading(read('docs/using-the-cli-and-test-client.md'), GUIDE_REFERENCE_HEADING)?.body ?? [],
    )
    for (const entry of COMMANDS) {
      const key = commandKey(entry)
      for (const flag of entry.flags) {
        expect(helpByCommand.get(key)?.has(flag), `help: ${key} does not show ${flag}`).toBe(true)
        expect(guideByCommand.get(key)?.has(flag), `guide: ${key} does not show ${flag}`).toBe(true)
      }
    }
    for (const [key, flags] of helpByCommand) {
      for (const flag of flags) {
        expect(declaredByCommand.get(key), `help: ${key} shows ${flag}, which its inventory entries do not declare`).toContain(flag)
      }
    }
    for (const [key, flags] of guideByCommand) {
      for (const flag of flags) {
        expect(declaredByCommand.get(key), `guide: ${key} shows ${flag}, which its inventory entries do not declare`).toContain(flag)
      }
    }
  })

  it('keeps the parsed help owner readable by the doc gate', () => {
    // `verify:doc-surfaces` parses `'cli.help'` from the English bundle; the
    // inventory comparison above is only meaningful while that parse works.
    expect(parseHelpText(read('packages/i18n/src/locales/en.ts'))).toBe(helpText(t))
  })

  it('names budgets in the help and in the guide reference', () => {
    expect(tokensOf(helpText(t).split('\n')).has('budgets:sync')).toBe(true)
    const guide = read('docs/using-the-cli-and-test-client.md')
    const reference = fenceAfterHeading(guide, '## 3. CLI reference')
    expect(reference?.body.join('\n')).toContain('aifudogs budgets')
  })
})

describe('the bundle runner is exhaustive over CONFIG_BUNDLE_SUBS', () => {
  it('dispatches every declared subcommand and nothing else', () => {
    expect([...configBundleHandlers()].sort()).toEqual([...CONFIG_BUNDLE_SUBS].sort())
  })

  it('shows the bundle flags the docs used to omit', () => {
    // `--to` (rollback), `--out` (export/set/unset) and the confirmation flags
    // were the drift: documented on the wrong sub or not at all.
    const help = helpText(t)
    for (const flag of ['--to', '--out', '--yes', '--reason', '--expected-active', '--approver']) {
      expect(help).toContain(flag)
    }
  })
})
