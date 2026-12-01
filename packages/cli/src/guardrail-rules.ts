// SPDX-License-Identifier: Apache-2.0
/**
 * The operator rule pack: read, merge, compile.
 *
 * This is the composition-root half of the refactor. The guardrail package owns
 * the engine, the named checks and the compiler; it does not read files, and it
 * does not know where a deployment keeps its rules. The CLI does, so the file is
 * loaded here and the compiled `GuardrailRule[]` is injected into the plugin.
 *
 * **The pack is data, the validation is code.** A rule file names patterns and
 * built-in checks; it cannot supply a function. Every fault becomes a
 * `StartupError` naming the resolved file, the field, what was expected and
 * what arrived, because a detector that silently did not load is a control the
 * operator believes is on.
 *
 * Patterns are YAML **single-quoted** strings by convention:
 * `pattern: '\bEMP-\d{6}\b'`. A double-quoted YAML string treats `\b` as a
 * backspace, which is the one mistake the schema cannot catch for you.
 */

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { CORE_SCHEMA, load } from 'js-yaml'
import {
  DEFAULT_RULE_PACK,
  MAX_RULES,
  RulePackError,
  compileRulePack,
  defaultRules,
  digestOfRules,
} from '@aifudogs/gateway-guardrail'
import type { GuardrailRule, RuleSpec } from '@aifudogs/gateway-guardrail'
import { StartupError } from './diagnostics.ts'
import type { ResolvedGuardrailConfig } from './config.ts'

/** The document schema this build reads. */
export const GUARDRAIL_RULES_SCHEMA = 'aifudogs.guardrail-rules/v1'

/** The compiled pack plus the provenance an operator needs to audit it. */
export interface LoadedGuardrailRules {
  /** The rules the plugin runs, shipped and operator rules merged. */
  readonly rules: readonly GuardrailRule[]
  /** Where the operator rules came from. */
  readonly source: 'builtin' | 'file'
  /** The resolved rule file, when one was configured. */
  readonly path?: string
  /** The ids the operator file declared; the rest are shipped rules. */
  readonly fileRuleIds: ReadonlySet<string>
  /** The digest the data plane reports as `policyVersion`. */
  readonly digest: string
}

/** A startup failure attributed to the rule file. */
function ruleError(
  configPath: string,
  filePath: string,
  cause: string,
  expected: string,
  received: string,
  next: string,
): StartupError {
  return new StartupError({
    stage: 'guardrail',
    plugin: 'guardrail.layer-1',
    cause,
    path: filePath,
    expected,
    received,
    resolvedConfig: configPath,
    next,
  })
}

/**
 * Read and validate the document's envelope.
 *
 * @param document - the parsed YAML.
 * @param configPath - the configuration path, for diagnostics.
 * @param filePath - the resolved rule file, for diagnostics.
 * @returns the rule specifications, unvalidated (the compiler owns that).
 */
function specsOf(document: unknown, configPath: string, filePath: string): readonly RuleSpec[] {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw ruleError(
      configPath,
      filePath,
      'the guardrail rule file must be a mapping',
      `{ schema: ${GUARDRAIL_RULES_SCHEMA}, rules: [...] }`,
      document === null ? 'empty document' : typeof document,
      'wrap the rules in a `rules:` list',
    )
  }
  const envelope = document as Record<string, unknown>
  if (envelope['schema'] !== undefined && envelope['schema'] !== GUARDRAIL_RULES_SCHEMA) {
    throw ruleError(
      configPath,
      filePath,
      `the guardrail rule file declares an unknown schema "${String(envelope['schema'])}"`,
      GUARDRAIL_RULES_SCHEMA,
      String(envelope['schema']),
      `set schema: ${GUARDRAIL_RULES_SCHEMA}, or remove it`,
    )
  }
  const rules = envelope['rules']
  if (!Array.isArray(rules) || rules.length === 0) {
    throw ruleError(
      configPath,
      filePath,
      'the guardrail rule file declares no rules',
      'a non-empty rules: list',
      rules === undefined ? 'no rules key' : `${String((rules as unknown[]).length)} rules`,
      'add at least one rule, or remove guardrail.rules',
    )
  }
  return rules as readonly RuleSpec[]
}

/**
 * Read, merge and compile a deployment's rule file.
 *
 * Merge semantics: `extend` (the default) appends the file's rules to the
 * shipped pack and refuses to redefine a shipped id — `replace` is the
 * deliberate opt-out, and it forfeits the shipped detectors. `disable` removes
 * ids after the merge, so an operator can switch off a noisy shipped rule
 * without copying the whole pack.
 *
 * @param settings - the resolved `guardrail.rules` section.
 * @param configPath - the configuration path, for diagnostics.
 * @returns the compiled rules and their provenance.
 * @throws {StartupError} for an unreadable, malformed or unsafe pack.
 */
export function loadGuardrailRules(
  settings: NonNullable<ResolvedGuardrailConfig['rules']>,
  configPath: string,
): LoadedGuardrailRules {
  const filePath = isAbsolute(settings.file) ? settings.file : resolve(dirname(configPath), settings.file)
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw ruleError(
      configPath,
      filePath,
      `the guardrail rule file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      'an existing, readable YAML file',
      error instanceof Error ? error.message : String(error),
      'create the file, fix its permissions, or remove guardrail.rules',
    )
  }

  let document: unknown
  try {
    document = load(text, { schema: CORE_SCHEMA })
  } catch (error) {
    throw ruleError(
      configPath,
      filePath,
      `the guardrail rule file is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
      'a YAML mapping with a rules list',
      'an unparseable document',
      'fix the YAML, and quote patterns with single quotes',
    )
  }

  const fromFile = specsOf(document, configPath, filePath)
  // Compile the file on its own first: a fault then names the index the
  // operator wrote (`rules[0]`), not its offset after the shipped pack.
  let fileRules: readonly GuardrailRule[]
  try {
    fileRules = compileRulePack(fromFile, { subject: 'guardrail.rules.file' })
  } catch (error) {
    if (!(error instanceof RulePackError)) throw error
    throw ruleError(
      configPath,
      filePath,
      error.message,
      error.expected,
      error.received,
      `fix ${error.field} in the rule file`,
    )
  }

  const shippedIds = new Set(DEFAULT_RULE_PACK.map(rule => rule.id))
  const fileIds = new Set(fileRules.map(rule => rule.id))
  if (settings.mode === 'extend') {
    for (const id of fileIds) {
      if (shippedIds.has(id)) {
        throw ruleError(
          configPath,
          filePath,
          `the rule "${id}" redefines a shipped detector`,
          'a new id, or guardrail.rules.mode: replace',
          id,
          'rename the rule, or set guardrail.rules.mode: replace to take over the shipped pack',
        )
      }
    }
  }

  const merged = settings.mode === 'replace'
    ? [...fileRules]
    : [...defaultRules(), ...fileRules]
  const disabled = new Set(settings.disable)
  for (const id of disabled) {
    if (!merged.some(rule => rule.id === id)) {
      throw ruleError(
        configPath,
        filePath,
        `guardrail.rules.disable names "${id}", which no rule in the merged pack declares`,
        'an id the shipped or operator pack declares',
        id,
        'fix the id, or remove it from guardrail.rules.disable',
      )
    }
  }
  const rules = Object.freeze(merged.filter(rule => !disabled.has(rule.id)))
  if (rules.length === 0) {
    throw ruleError(
      configPath,
      filePath,
      'the merged rule pack is empty: every detector is disabled',
      'at least one active rule',
      '0 active rules',
      'remove an id from guardrail.rules.disable',
    )
  }
  if (rules.length > MAX_RULES) {
    throw ruleError(
      configPath,
      filePath,
      `the merged pack carries more than ${MAX_RULES} rules`,
      `at most ${MAX_RULES} rules`,
      `${rules.length} rules`,
      'reduce the rule file, or disable shipped rules',
    )
  }

  return {
    rules,
    source: 'file',
    path: filePath,
    fileRuleIds: fileIds,
    digest: digestOfRules(rules),
  }
}

/**
 * The shipped pack, with the same provenance shape a file pack reports.
 * @returns the compiled shipped rules.
 */
export function builtinGuardrailRules(): LoadedGuardrailRules {
  const rules = compileRulePack(DEFAULT_RULE_PACK, { subject: 'the built-in rule pack' })
  return {
    rules,
    source: 'builtin',
    fileRuleIds: new Set(),
    digest: digestOfRules(rules),
  }
}
