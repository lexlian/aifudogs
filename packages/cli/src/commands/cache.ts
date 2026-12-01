// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs cache` — the operator surface for the cache (D-C2).
 *
 * Three verbs, one implementation each:
 *
 * - `lint <file|->` runs the prefix-discipline linter over a prompt template and
 *   reports the exact span of every volatile token. This is the authoring loop:
 *   a template is a file, and a timestamp in the stable prefix is the single
 *   most common cause of a near-zero hit rate.
 * - `advisor --model <id> --prefix-tokens <n> --calls <m>` answers the only
 *   economics question that matters for a template: how many reads must the
 *   prefix earn before its write premium pays for itself. The multipliers come
 *   from the model's rate card, never from a flag.
 * - `purge --namespace <ns>` clears an L1 namespace. It needs the shared
 *   store: a memory store is process-local, so purging it from a second process
 *   would be a no-op reported as success.
 *
 * The console and the admin API call the same `lintPrefix` and shared advisor
 * functions, so there is one linter, one formula and one answer envelope.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { formatMoney } from '@aifudogs/gateway-accounting'
import { economicsFor as advisorEconomicsFor, formatFindings, lintPrefix, RedisCacheStore } from '@aifudogs/gateway-cache'
import type { CacheAdvisorEnvelope, CachePriceLookup, LintFinding } from '@aifudogs/gateway-cache'
import { loadConfig, resolvePaths } from '../config.ts'
import { loadRegistry } from '../registry-config.ts'
import { StartupError } from '../diagnostics.ts'
import { printJson } from '../output.ts'
import { purgeNamespace } from '../cache-purge.ts'
import type { Command } from '../args.ts'

/** The parsed `cache` command. */
type CacheCommand = Extract<Command, { kind: 'cache' }>

/** Read a prompt file, or stdin for `-`. */
function readPrompt(file: string): string {
  if (file === '-') return readFileSync(0, 'utf8')
  try {
    return readFileSync(resolve(file), 'utf8')
  } catch (error) {
    throw new StartupError({
      stage: 'config',
      cause: `the prompt file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      expected: 'a readable prompt template',
      received: file,
      next: 'aifudogs cache lint <file>, or pass - for stdin',
    })
  }
}

/** Run the linter and render it. */
function runLint(command: CacheCommand): number {
  const file = command.file ?? '-'
  const findings = lintPrefix(readPrompt(file))
  if (command.json) {
    printJson({
      file: file === '-' ? '<stdin>' : file,
      clean: findings.length === 0,
      findings: findings.map((finding: LintFinding) => ({
        kind: finding.kind,
        text: finding.text,
        start: finding.start,
        end: finding.end,
        line: finding.line,
        column: finding.column,
        message: finding.message,
      })),
    })
    return findings.length === 0 ? 0 : 1
  }
  console.log(formatFindings(findings))
  return findings.length === 0 ? 0 : 1
}

/**
 * The CLI's price lookup: read the model's rate card from `registry.yaml`.
 *
 * The advisor's whole point is that the numbers come from the deployment: a
 * model whose card prices the cache the same as input honestly reports that
 * caching cannot pay for itself. Lookup failures stay CLI diagnostics here;
 * the shared advisor owns only the fallback chain and the envelope.
 */
function registryPriceOf(registryPath: string): CachePriceLookup {
  return (modelId) => {
    const loaded = loadRegistry(registryPath)
    const model = loaded.models.find(candidate => candidate.id === modelId)
    if (model === undefined) {
      throw new StartupError({
        stage: 'config',
        cause: `the registry has no model "${modelId}"`,
        expected: 'a model id from registry.yaml',
        received: modelId,
        resolvedConfig: loaded.path,
        next: 'aifudogs registry validate',
      })
    }
    const pricing = model.pricing
    if (pricing === undefined || pricing.inputPer1k === undefined || pricing.inputPer1k <= 0) {
      throw new StartupError({
        stage: 'config',
        cause: `model "${modelId}" has no input price, so the cache multipliers cannot be derived`,
        expected: 'a rate card with inputPer1k and cacheReadPer1k',
        received: 'no pricing block',
        resolvedConfig: loaded.path,
        next: 'add a pricing block in registry.yaml',
      })
    }
    // The guard above narrows the optional rate; hand the advisor a card with
    // the required field present rather than a possibly-unpriced block.
    return { ...pricing, inputPer1k: pricing.inputPer1k }
  }
}

/**
 * The advisor's answer, as the JSON shape the CLI and the admin API share.
 *
 * Exported so `serve` can serve the same object over HTTP: one formula, one
 * shape, two transports. The formula, fallbacks and envelope now live in
 * `@aifudogs/gateway-cache`; this is the registry.yaml adapter.
 * @param model - the model whose rate card prices the prefix.
 * @param registryPath - the registry the card comes from.
 * @param prefixTokens - the stable prefix size.
 * @param calls - how many times the prefix is used.
 * @returns the advisor result.
 */
export function economicsFor(model: string, registryPath: string, prefixTokens: number, calls: number): CacheAdvisorEnvelope {
  return advisorEconomicsFor(model, prefixTokens, calls, registryPriceOf(registryPath))
}

/** Run the advisor and render it. */
function runAdvisor(command: CacheCommand): number {
  if (command.model === undefined) {
    throw new StartupError({
      stage: 'config',
      cause: 'cache advisor needs a model',
      expected: 'aifudogs cache advisor --model <id> --prefix-tokens <n> --calls <m>',
      next: 'aifudogs registry list',
    })
  }
  const loaded = loadConfig(command.config)
  const registryPath = command.registry ?? resolvePaths(loaded.config, loaded.path).registry
  const prefixTokens = command.prefixTokens ?? 10_000
  const calls = command.calls ?? 5
  const answer = economicsFor(command.model, registryPath, prefixTokens, calls)
  if (command.json) {
    printJson(answer)
    return 0
  }
  const result: CacheAdvisorEnvelope = answer
  console.log(`model            ${command.model}`)
  console.log(`prefix tokens    ${prefixTokens}`)
  console.log(`calls            ${calls}`)
  if (result.reason !== undefined) {
    console.log(`read multiplier  ${result.readMultiplier}`)
    console.log(`caching cannot pay off: ${result.reason}`)
    return 0
  }
  console.log(`write multiplier ${result.writeMultiplier}`)
  console.log(`read multiplier  ${result.readMultiplier}`)
  console.log(`break-even       ${result.breakEven!.reads} read(s) (exact ${result.breakEven!.exact.toFixed(3)})`)
  console.log(`no cache         ${formatMoney({ micros: result.noCacheMicros! })}`)
  console.log(`cached           ${formatMoney({ micros: result.cachedMicros! })}`)
  console.log(`saving           ${formatMoney({ micros: result.savingsMicros! })} ${result.worthwhile ? '' : '(caching loses money at this call count)'}`)
  return 0
}

/** Clear an L1 namespace in the shared store (D-C5 erasure). */
async function runPurge(command: CacheCommand): Promise<number> {
  if (command.namespace === undefined) {
    throw new StartupError({
      stage: 'config',
      cause: 'cache purge needs a namespace',
      expected: 'aifudogs cache purge --namespace <tenant[/application]>',
      next: 'aifudogs cache purge --namespace acme',
    })
  }
  const loaded = loadConfig(command.config)
  const redis = loaded.config.state?.redis
  if (loaded.config.cache?.l1?.store !== 'redis' || redis?.url === undefined) {
    // A memory store lives inside the serving process; deleting it from here
    // would either do nothing or delete a second, empty store. Say so rather
    // than report a success that erased nothing.
    throw new StartupError({
      stage: 'config',
      cause: 'cache purge needs the shared (Redis) L1 store',
      expected: 'cache.l1.store: redis and state.redis.url',
      received: loaded.config.cache?.l1?.store ?? 'memory',
      resolvedConfig: loaded.path,
      next: 'set cache.l1.store: redis, or let the running gateway expire the entries',
    })
  }
  const { Redis } = await import('ioredis')
  const client = new Redis(redis.url, { maxRetriesPerRequest: 2, enableOfflineQueue: false })
  try {
    const store = new RedisCacheStore(client as never)
    const dataDir = resolvePaths(loaded.config, loaded.path).dataDir
    const record = await purgeNamespace({
      store,
      namespace: command.namespace,
      // An erasure without a name is not auditable. `--actor` wins, then the
      // deployment's operator variable, then the OS user running the command.
      actor: command.actor ?? process.env.AIFUDOGS_OPERATOR ?? process.env.USER ?? 'unknown',
      ledgerPath: `${dataDir}/cache-purge.jsonl`,
      storeKind: 'redis',
    })
    if (command.json) printJson(record)
    else {
      console.log(`purged ${record.removed} entr${record.removed === 1 ? 'y' : 'ies'} from namespace ${record.namespace}`)
      console.log(`recorded in ${dataDir}/cache-purge.jsonl (actor: ${record.actor})`)
    }
    return 0
  } finally {
    client.disconnect()
  }
}

/**
 * Run one `cache` subcommand.
 * @param command - the parsed command.
 * @returns the exit code.
 */
export async function runCache(command: CacheCommand): Promise<number> {
  switch (command.sub) {
    case 'lint': return runLint(command)
    case 'advisor': return runAdvisor(command)
    case 'purge': return runPurge(command)
  }
}
