#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Human- and agent-callable performance traffic driver.
 *
 *   node scripts/perf-traffic.ts [--format text|json] <command> [options]
 *
 * Six commands: chat, duplicate, agent, spend, budget, mixed. The CLI plans calls
 * deterministically from `--seed`, executes them against `--base-url` with a
 * bounded worker pool, and renders either a Markdown table (text) or a single
 * JSON envelope (json / --json). All logs go to stderr in machine mode.
 *
 * A mock upstream is started via `selectUpstream` only so the gateway has
 * something to dispatch to and so the agent scenario can use `markerFor()`;
 * this CLI itself always talks to `--base-url`. The chosen upstream's kind,
 * version and any fallback are recorded in the report's meta.
 *
 * Categorized exit codes: 0 ok, 2 usage, 3 auth, 4 network/retryable,
 * 5 protocol/tool, 6 wire-validation.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  buildPlan,
  jsonSchema,
  listScenarios,
  CACHE_REGIMES,
  PREFIX_SHAPES,
  type PlanArgs,
  type PlannedCall,
  type PromptClass,
  type CacheRegime,
  type PrefixShape,
  type ScenarioId,
  type TrafficPlan,
} from '../tests/perf/lib/scenarios.ts'
import {
  renderEnvelope,
  renderMarkdown,
  summariseSamples,
  type CallOutcome,
  type RunError,
  type RunResult,
  type Summary,
} from '../tests/perf/lib/report.ts'
import { parseCorpus, CorpusError } from '../tests/perf/lib/corpus.ts'
import type { CorpusRow } from '../tests/perf/lib/corpus.ts'
import { parseCachePrefix, cacheStateField, verifyCacheRegime } from '../tests/perf/lib/cache-regime.ts'
import { selectUpstream, type UpstreamSelection } from '../tests/perf/lib/upstream.ts'
import type { UpstreamFallback, UpstreamHandle, UpstreamStartOptions } from '../tests/perf/lib/types.ts'
import { budgetSignalFrom } from '../tests/perf/lib/budget-signal.ts'
import { provisionBudget, type BudgetProvisioning } from '../tests/perf/lib/budget-provision.ts'

const COMMANDS: ReadonlyArray<ScenarioId> = ['chat', 'duplicate', 'agent', 'spend', 'budget', 'mixed']
const DEFAULT_BASE_URL = 'http://127.0.0.1:8080'
const DEFAULT_CONTROL_URL = 'http://127.0.0.1:9080'
const DEFAULT_MODEL = 'gpt-4o-mini'
const CALL_TIMEOUT_MS = 30_000
const SAMPLE_LIMIT = 250
const CALL_SAMPLE_LIMIT = 200

const USAGE = [
  'Usage: node scripts/perf-traffic.ts [--format text|json] <command> [options]',
  '',
  'Commands: chat | duplicate | agent | spend | budget | mixed',
  '',
  'Global options:',
  '  --base-url URL        gateway base (default http://127.0.0.1:8080)',
  '  --control-url URL     control plane base for budget provisioning (default http://127.0.0.1:9080)',
  '  --key KEY             virtual key (or AIFUDOGS_KEY)',
  '  --model MODEL         chat model (default gpt-4o-mini)',
  '  --concurrency N       worker pool size (default 8)',
  '  --duration SEC        wall-clock deadline (default 60)',
  '  --seed N              deterministic seed',
  '  --upstream auto|llmsim|inline   mock upstream (default auto)',
  '  --out PATH            report base path (writes PATH.json and PATH.md)',
  '  --error-mix           enable intentional errors (429/5xx and bad keys)',
  '  --max-calls N         safety cap on executed calls',
  '  --format text|json    output mode (--json alias)',
  '  --dry-run             plan only, send nothing',
  '  --validate            check /v1/models and upstream, then exit',
  '  --list-scenarios      list scenario ids and descriptions',
  '  --schema              print the machine envelope JSON Schema',
  '',
  'Scenario options:',
  '  --count N             number of calls',
  '  --stream-ratio F      fraction of calls using SSE (0..1)',
  '  --turns N             conversation depth',
  '  --prompt-class short|long|code',
  '  --max-tokens N        max_tokens per call',
  '  --duplicates N        exact-repeat calls (duplicate)',
  '  --prefix-tokens N     shared-prefix length (default 1024)',
  '  --cache-regime cold|warm|mixed  declared cache regime (default cold)',
  '  --prefix-shape none|shared      stable-prefix region (default none)',
  '  --cache-repeat-rate F  mixed regime: fraction of repeated requests (default 0.1)',
  '  --corpus PATH         prompt corpus CSV (act,prompt,for_devs,type,contributor)',
  '  --corpus-size N       how many corpus entries the plan may use (default: all)',
  '  --sessions N          parallel tool-loop sessions (agent)',
  '  --parallel-tools N    tools per assistant turn (agent)',
  '  --target-tokens N     stop after N tokens (spend)',
  '  --target-usd Z        stop after $Z estimated spend (spend)',
  '  --warn-usd Z          warn threshold to provision (budget; needs AIFUDOGS_CONTROL_ADMIN_KEY)',
  '  --hard-usd Z          hard ceiling to provision (budget)',
  '  --rpm N               requests-per-minute limit to provision (budget)',
  '  --tpm N               tokens-per-minute limit to provision (budget)',
  '  --budget-tag NAME     budget tag to provision (budget; default perf-budget-<seed>)',
  '  --weights chat=.5,duplicate=.2,...   mix weights (mixed)',
].join('\n')

class UsageError extends Error {}

interface CliOptions {
  format: 'text' | 'json'
  command?: ScenarioId
  baseUrl: string
  controlUrl: string
  key?: string
  model: string
  models?: string[]
  concurrency: number
  duration: number
  seed: number
  upstream: UpstreamSelection
  out?: string
  errorMix: boolean
  maxCalls?: number
  dryRun: boolean
  validate: boolean
  listScenarios: boolean
  schema: boolean
  help: boolean
  count?: number
  streamRatio?: number
  turns?: number
  promptClass?: PromptClass
  maxTokens?: number
  duplicates?: number
  prefixTokens?: number
  cacheRegime?: CacheRegime
  prefixShape?: PrefixShape
  cacheRepeatRate?: number
  corpus?: string
  corpusSize?: number
  sessions?: number
  parallelTools?: number
  marker?: string
  targetTokens?: number
  targetUsd?: number
  warnUsd?: number
  hardUsd?: number
  rpm?: number
  tpm?: number
  budgetTag?: string
  weights?: string
}

const BOOL_FLAGS = new Set([
  'json', 'error-mix', 'dry-run', 'validate', 'list-scenarios', 'schema', 'help',
])
const VALUE_FLAGS = new Set([
  'format', 'base-url', 'control-url', 'key', 'model', 'models', 'concurrency', 'duration', 'seed',
  'upstream', 'out', 'max-calls', 'count', 'stream-ratio', 'turns', 'prompt-class',
  'max-tokens', 'duplicates', 'prefix-tokens', 'cache-regime', 'prefix-shape', 'cache-repeat-rate',
  'corpus', 'corpus-size', 'sessions',
  'parallel-tools', 'marker', 'target-tokens', 'target-usd', 'warn-usd', 'hard-usd',
  'rpm', 'tpm', 'budget-tag', 'weights',
])

/** Detect json mode from raw argv, used when parsing itself failed. */
function requestedFormat(argv: string[]): 'text' | 'json' {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--json') return 'json'
    if (token === '--format' && argv[i + 1] === 'json') return 'json'
    if (token?.startsWith('--format=json') === true) return 'json'
  }
  return 'text'
}

function envInt(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim().length === 0) return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) ? value : undefined
}

function defaults(): CliOptions {
  return {
    format: 'text',
    baseUrl: process.env.PERF_BASE_URL ?? DEFAULT_BASE_URL,
    controlUrl: process.env.PERF_CONTROL_URL ?? DEFAULT_CONTROL_URL,
    key: process.env.AIFUDOGS_KEY,
    model: process.env.PERF_MODEL ?? DEFAULT_MODEL,
    concurrency: envInt('PERF_CONCURRENCY') ?? 8,
    duration: envInt('PERF_DURATION_SEC') ?? 60,
    seed: envInt('PERF_SEED') ?? 1,
    upstream: 'auto',
    errorMix: false,
    dryRun: false,
    validate: false,
    listScenarios: false,
    schema: false,
    help: false,
  }
}

function intFlag(name: string, value: string, min: number): number {
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed < min) throw new UsageError(`--${name} must be an integer >= ${min}`)
  return parsed
}

function floatFlag(name: string, value: string, min: number, max: number): number {
  const parsed = Number.parseFloat(value)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new UsageError(`--${name} must be a number in [${min}, ${max}]`)
  }
  return parsed
}

function choiceFlag<T extends string>(name: string, value: string, allowed: ReadonlyArray<T>): T {
  if (!(allowed as ReadonlyArray<string>).includes(value)) {
    throw new UsageError(`--${name} must be one of: ${allowed.join(', ')}`)
  }
  return value as T
}

function parseArgs(argv: string[]): CliOptions {
  const opt = defaults()
  let i = 0
  while (i < argv.length) {
    const token = argv[i]!
    i += 1
    if (!token.startsWith('--')) {
      if (opt.command !== undefined) throw new UsageError(`unexpected argument: ${token}`)
      opt.command = choiceFlag('command', token, COMMANDS)
      continue
    }
    let name = token.slice(2)
    let inline: string | undefined
    const eq = name.indexOf('=')
    if (eq >= 0) {
      inline = name.slice(eq + 1)
      name = name.slice(0, eq)
    }
    if (BOOL_FLAGS.has(name) && name !== 'json') {
      if (inline !== undefined) throw new UsageError(`--${name} does not take a value`)
      switch (name) {
        case 'error-mix': opt.errorMix = true; break
        case 'dry-run': opt.dryRun = true; break
        case 'validate': opt.validate = true; break
        case 'list-scenarios': opt.listScenarios = true; break
        case 'schema': opt.schema = true; break
        case 'help': opt.help = true; break
      }
      continue
    }
    if (name === 'json') {
      opt.format = 'json'
      continue
    }
    // The old boolean could not say which cache layer it was busting, and the
    // answer changes what a run measures. It is refused with a named error
    // rather than silently reinterpreted (AGENTS.md: a changed public option
    // must fail loudly).
    if (name === 'cache-bust') {
      throw new UsageError(
        '--cache-bust was replaced by --cache-regime (and --prefix-shape): '
        + 'a boolean cannot say which cache layer it defeats. '
        + 'Use --cache-regime cold|warm|mixed '
        + '(--cache-bust none is closest to warm, --cache-bust all to cold).',
      )
    }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown flag: --${name}`)
    let value = inline
    if (value === undefined) {
      value = argv[i]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} requires a value`)
      i += 1
    }
    switch (name) {
      case 'format': opt.format = choiceFlag(name, value, ['text', 'json']); break
      case 'base-url': opt.baseUrl = value.replace(/\/+$/, ''); break
      case 'control-url': opt.controlUrl = value.replace(/\/+$/, ''); break
      case 'key': opt.key = value; break
      case 'model': opt.model = value; break
      case 'models': opt.models = value.split(',').map(part => part.trim()).filter(part => part.length > 0); break
      case 'concurrency': opt.concurrency = intFlag(name, value, 1); break
      case 'duration': opt.duration = intFlag(name, value, 0); break
      case 'seed': opt.seed = intFlag(name, value, 0); break
      case 'upstream': opt.upstream = choiceFlag(name, value, ['auto', 'llmsim', 'inline'] as const); break
      case 'out': opt.out = value; break
      case 'max-calls': opt.maxCalls = intFlag(name, value, 1); break
      case 'count': opt.count = intFlag(name, value, 1); break
      case 'stream-ratio': opt.streamRatio = floatFlag(name, value, 0, 1); break
      case 'turns': opt.turns = intFlag(name, value, 1); break
      case 'prompt-class': opt.promptClass = choiceFlag(name, value, ['short', 'long', 'code'] as const); break
      case 'max-tokens': opt.maxTokens = intFlag(name, value, 1); break
      case 'duplicates': opt.duplicates = intFlag(name, value, 0); break
      case 'prefix-tokens': opt.prefixTokens = intFlag(name, value, 1); break
      case 'cache-regime': opt.cacheRegime = choiceFlag(name, value, CACHE_REGIMES); break
      case 'prefix-shape': opt.prefixShape = choiceFlag(name, value, PREFIX_SHAPES); break
      case 'cache-repeat-rate': opt.cacheRepeatRate = floatFlag(name, value, 0, 1); break
      case 'corpus': opt.corpus = value; break
      case 'corpus-size': opt.corpusSize = intFlag(name, value, 1); break
      case 'sessions': opt.sessions = intFlag(name, value, 1); break
      case 'parallel-tools': opt.parallelTools = intFlag(name, value, 1); break
      case 'marker': opt.marker = value; break
      case 'target-tokens': opt.targetTokens = intFlag(name, value, 1); break
      case 'target-usd': opt.targetUsd = floatFlag(name, value, 0, Number.MAX_SAFE_INTEGER); break
      case 'warn-usd': opt.warnUsd = floatFlag(name, value, 0, Number.MAX_SAFE_INTEGER); break
      case 'hard-usd': opt.hardUsd = floatFlag(name, value, 0, Number.MAX_SAFE_INTEGER); break
      case 'rpm': opt.rpm = intFlag(name, value, 1); break
      case 'tpm': opt.tpm = intFlag(name, value, 1); break
      case 'budget-tag': opt.budgetTag = value; break
      case 'weights': opt.weights = value; break
    }
  }
  return opt
}

/** Bounded reservoir: keeps at most `limit` samples without growing per request. */
class Reservoir {
  private readonly values: number[] = []
  private readonly limit: number
  private readonly rng: () => number

  constructor(limit: number, rng: () => number) {
    this.limit = limit
    this.rng = rng
  }

  add(value: number): void {
    if (this.values.length < this.limit) {
      this.values.push(value)
      return
    }
    this.values[Math.floor(this.rng() * this.values.length)] = value
  }

  data(): number[] {
    return this.values
  }
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

interface Usage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /**
   * The provider's own cache-read tokens, when the upstream reported them.
   *
   * The gateway renders them as `usage.prompt_tokens_details.cached_tokens`
   * (`core/src/codec.ts:617`). `undefined` means the upstream did not report
   * them, which is not the same as zero — the inline stub never does.
   */
  providerCachedTokens?: number
}

interface StreamInfo {
  text: string
  firstTokenMs?: number
  lastTokenMs?: number
  contentDeltas: number
  sawToolCall: boolean
  finishReason?: string
  usage?: Usage
}

/** Read an SSE body to completion, recording content-delta timing and usage. */
async function readSse(response: Response, started: number): Promise<StreamInfo> {
  const info: StreamInfo = { text: '', contentDeltas: 0, sawToolCall: false }
  const reader = response.body?.getReader()
  if (reader === undefined) return info
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      const decoded = decoder.decode(chunk.value, { stream: true })
      info.text += decoded
      buffer += decoded
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const event = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        for (const line of event.split('\n')) {
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          if (data.length === 0 || data === '[DONE]') continue
          try {
            const payload = JSON.parse(data) as {
              choices?: Array<{
                delta?: { content?: string; tool_calls?: unknown[] }
                finish_reason?: string
              }>
              usage?: {
                prompt_tokens?: number
                completion_tokens?: number
                total_tokens?: number
                prompt_tokens_details?: { cached_tokens?: number }
              }
            }
            if (payload.usage !== undefined) {
              const cached = payload.usage.prompt_tokens_details?.cached_tokens
              info.usage = {
                promptTokens: payload.usage.prompt_tokens ?? 0,
                completionTokens: payload.usage.completion_tokens ?? 0,
                totalTokens: payload.usage.total_tokens ?? 0,
                ...(typeof cached === 'number' ? { providerCachedTokens: cached } : {}),
              }
            }
            const choice = payload.choices?.[0]
            if (choice === undefined) continue
            if (typeof choice.finish_reason === 'string') info.finishReason = choice.finish_reason
            const delta = choice.delta
            if (delta === undefined) continue
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) info.sawToolCall = true
            if (typeof delta.content === 'string' && delta.content.length > 0) {
              const now = performance.now()
              if (info.firstTokenMs === undefined) info.firstTokenMs = now - started
              info.lastTokenMs = now - started
              info.contentDeltas += 1
            }
          } catch {
            // A non-JSON data frame cannot carry a token.
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
  return info
}

interface Validation {
  valid: boolean
  usage?: Usage
  finishReason?: string
  error?: string
}

/**
 * The provider's cache-read tokens for a usage block, when reported.
 * @param usage - the usage block.
 * @returns the cached token count, or undefined when unreported.
 */
function providerCachedTokensOf(usage: Usage | undefined): number | undefined {
  return usage?.providerCachedTokens
}

/**
 * Read a usage block off the wire.
 * @param body - the parsed chat completion.
 * @returns the usage, or undefined when the reply carried none.
 */
function usageOf(body: {
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
}): Usage | undefined {
  if (body.usage === undefined) return undefined
  const cached = body.usage.prompt_tokens_details?.cached_tokens
  return {
    promptTokens: body.usage.prompt_tokens ?? 0,
    completionTokens: body.usage.completion_tokens ?? 0,
    totalTokens: body.usage.total_tokens ?? 0,
    ...(typeof cached === 'number' ? { providerCachedTokens: cached } : {}),
  }
}

/** Wire validation. Tool-call-only replies with empty content are VALID. */
function validateJson(body: {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: unknown[] }
    finish_reason?: string
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
}): Validation {
  const choice = body.choices?.[0]
  const message = choice?.message
  const hasContent = typeof message?.content === 'string' && message.content.length > 0
  const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0
  if (!hasContent && !hasToolCalls) return { valid: false, error: 'reply had neither content nor tool_calls' }
  return {
    valid: true,
    usage: usageOf(body),
    finishReason: choice?.finish_reason,
  }
}

function estimateUsd(promptTokens: number, completionTokens: number): number {
  // Client-side estimate only; the ledger remains authoritative for dollars.
  return (promptTokens / 1_000_000) * 0.15 + (completionTokens / 1_000_000) * 0.6
}

interface RunState {
  nextIndex: number
  completed: number
  failed: number
  validationFailures: number
  authFailures: number
  networkFailures: number
  promptTokens: number
  completionTokens: number
  budgetWarnings: number
  budgetRefusals: number
  budget402: number
  budget429: number
  stopReason?: string
  /** The gateway's L1 verdicts observed on the wire (D-PERF-3). */
  cacheHits: number
  cacheMisses: number
  cacheBypasses: number
  cacheOff: number
  /** The distinct L0 prefix hashes observed (D-PERF-3). */
  prefixes: Set<string>
  /** The provider's cache-read tokens, when the upstream reported them. */
  providerCachedTokens: number
  /** Whether any response reported provider-side cache reads. */
  sawProviderCachedTokens: boolean
}

function buildPlanArgs(opt: CliOptions, marker?: string, corpus?: readonly CorpusRow[]): PlanArgs {
  const args: PlanArgs = {
    seed: opt.seed,
    streamRatio: opt.streamRatio,
    turns: opt.turns,
    promptClass: opt.promptClass,
    maxTokens: opt.maxTokens,
    duplicates: opt.duplicates,
    prefixTokens: opt.prefixTokens,
    cacheRegime: opt.cacheRegime,
    prefixShape: opt.prefixShape,
    cacheRepeatRate: opt.cacheRepeatRate,
    sessions: opt.sessions,
    parallelTools: opt.parallelTools,
    marker: opt.marker ?? marker,
    targetTokens: opt.targetTokens,
    targetUsd: opt.targetUsd,
    warnUsd: opt.warnUsd,
    hardUsd: opt.hardUsd,
    rpm: opt.rpm,
    tpm: opt.tpm,
    budgetTag: opt.budgetTag,
    weights: opt.weights,
  }
  if (opt.count !== undefined) args.count = opt.count
  if (opt.maxCalls !== undefined) args.maxCalls = opt.maxCalls
  if (opt.models !== undefined) args.models = opt.models
  if (opt.corpusSize !== undefined) args.corpusSize = opt.corpusSize
  if (corpus !== undefined) args.corpus = corpus
  args.model = opt.model
  return args
}

/**
 * Read the prompt corpus (D-PERF-2).
 *
 * The corpus is **deployment material**, not source: it is read from an
 * explicit path and never vendored. A missing or malformed file is a named
 * failure — falling back to the built-in one-prompt template would quietly
 * reduce a load run to a constant-prompt run, which is exactly the defect the
 * corpus exists to remove (AP8).
 * @param path - the CSV path.
 * @returns the corpus rows.
 */
async function loadCorpus(path: string): Promise<CorpusRow[]> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new CategorizedError(
      'corpus_unreadable',
      `the prompt corpus at ${path} could not be read: ${reason}. `
      + 'Pass --corpus PATH to a CSV with the columns act,prompt,for_devs,type,contributor.',
      false,
    )
  }
  try {
    return parseCorpus(text)
  } catch (error) {
    if (error instanceof CorpusError) {
      throw new CategorizedError('corpus_invalid', `the prompt corpus at ${path} is unusable: ${error.message}`, false)
    }
    throw error
  }
}

async function probeModels(opt: CliOptions): Promise<{ readonly ids: string[]; readonly addresses: string[] }> {
  const response = await fetch(`${opt.baseUrl}/v1/models`, {
    headers: { authorization: `Bearer ${opt.key ?? ''}` },
    signal: AbortSignal.timeout(5_000),
  })
  if (response.status === 401 || response.status === 403) {
    throw new CategorizedError('auth', `model probe refused: HTTP ${response.status}`, false)
  }
  if (!response.ok) throw new CategorizedError('network', `model probe failed: HTTP ${response.status}`, true)
  const body = await response.json() as { data?: Array<{ id: string; also_available_as?: string[] }> }
  const ids = (body.data ?? []).flatMap(entry => [entry.id, ...(entry.also_available_as ?? [])])
  if (!ids.includes(opt.model)) {
    throw new CategorizedError(
      'model_unavailable',
      `model "${opt.model}" is not advertised by ${opt.baseUrl}/v1/models (saw: ${ids.join(', ')})`,
      false,
    )
  }
  // A key entitlement needs `<provider>/<model>`; a bare id is not an address.
  return { ids, addresses: ids.filter(id => id.includes('/')) }
}

class CategorizedError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, retryable: boolean) {
    super(message)
    this.code = code
    this.retryable = retryable
  }
}

async function startUpstream(opt: CliOptions): Promise<{
  handle: UpstreamHandle
  fallback?: UpstreamFallback
}> {
  const sink = (event: unknown): void => { console.error(JSON.stringify(event)) }
  const options: UpstreamStartOptions = opt.errorMix
    ? { errorRates: { rateLimit: 0.05, serverError: 0.02, timeout: 0.01 } }
    : {}
  try {
    return await selectUpstream(opt.upstream, options, undefined, sink)
  } catch (error) {
    if (opt.upstream !== 'auto') throw error
    // A missing/unloadable preferred factory must not sink an `auto` run;
    // degrade visibly to the inline implementation (AP8).
    const reason = error instanceof Error ? error.message : String(error)
    sink({ type: 'upstream', event: 'fallback', from: 'llmsim', to: 'inline', reason })
    return await selectUpstream('inline', options, undefined, sink)
  }
}

function emptySummary(calls = 0): Summary {
  return {
    calls,
    completed: 0,
    failed: 0,
    validationFailures: 0,
    cleanRate: 0,
    totalTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    estimatedUsd: 0,
    throughputPerSec: 0,
    budgetWarnings: 0,
    budgetRefusals: 0,
    budget402: 0,
    budget429: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheBypasses: 0,
    cacheOff: 0,
    distinctPrefixes: 0,
    providerCachedTokens: null,
    latency: summariseSamples([]),
    ttft: summariseSamples([]),
    itl: summariseSamples([]),
  }
}

function plannedOutcome(call: PlannedCall): CallOutcome {
  const tags = call.tags as Record<string, string>
  return {
    id: call.id,
    scenario: tags.scenario ?? '',
    session: tags.session ?? '',
    method: call.method,
    path: call.path,
    status: 0,
    ok: true,
    latencyMs: 0,
    wireValid: true,
    planned: true,
    stream: call.stream,
    tags,
  }
}

function resultOf(
  opt: CliOptions,
  scenario: string,
  summary: Summary,
  upstream: { handle: UpstreamHandle; fallback?: UpstreamFallback } | undefined,
  extra: Partial<RunResult> = {},
): RunResult {
  return {
    scenario,
    seed: opt.seed,
    durationMs: Math.round(summary.latency.count > 0 ? summary.latency.max : 0),
    upstreamKind: upstream?.handle.kind ?? 'none',
    upstreamVersion: upstream?.handle.version ?? 'none',
    ...(upstream?.fallback !== undefined ? { fallback: upstream.fallback } : {}),
    ok: true,
    summary,
    ...extra,
  }
}

async function executeCall(
  call: PlannedCall,
  opt: CliOptions,
  state: RunState,
  rng: () => number,
  latency: Reservoir,
  ttft: Reservoir,
  itl: Reservoir,
  callSamples: CallOutcome[],
): Promise<void> {
  const started = performance.now()
  const headers: Record<string, string> = {
    authorization: `Bearer ${opt.key ?? ''}`,
    ...call.headers,
  }
  // Opt-in error mix: a small deterministic slice carries an invalid key.
  const badKey = opt.errorMix && rng() < 0.05
  if (badKey) headers.authorization = 'Bearer sk-invalid-perf-key'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS)
  let status = 0
  let validation: Validation = { valid: false, error: 'no response' }
  let warningHeader: string | null = null
  let refusalBody: string | undefined
  let cacheState: string | undefined
  let cachePrefix: string | undefined
  let firstTokenMs: number | undefined
  let itlMs: number | undefined
  try {
    const response = await fetch(`${opt.baseUrl}${call.path}`, {
      method: call.method,
      headers,
      body: call.body === null ? undefined : JSON.stringify(call.body),
      signal: controller.signal,
    })
    status = response.status
    // Budget facts are not part of the OpenAI wire contract: capture them
    // before the body is consumed by the SSE reader or the JSON validator.
    warningHeader = response.headers.get('x-gateway-budget-warning')
    // The gateway's own cache verdict (D-PERF-3). It is the only proof of
    // what the L1 layer did — `hit` means the answer was replayed from the
    // store without calling the provider, `bypass` means a never-cache rule
    // fired, and `off` means the layer is disabled.
    cacheState = response.headers.get('x-gateway-cache') ?? undefined
    // The L0 prefix identity: two responses with different prefix hashes
    // cannot share a provider-side prefix-cache entry.
    cachePrefix = parseCachePrefix(response.headers.get('x-gateway-cache-plan'))
    if (status === 402 || status === 429) refusalBody = await response.text()
    const isChat = call.method === 'POST' && call.path === '/v1/chat/completions'
    if (refusalBody !== undefined) {
      const parsed = tryJson(refusalBody)
      const message = (parsed as { error?: { message?: unknown } })?.error?.message
      validation = {
        valid: false,
        ...(typeof message === 'string' ? { error: message } : { error: `HTTP ${status}` }),
      }
    } else if (call.stream) {
      const info = await readSse(response, started)
      firstTokenMs = info.firstTokenMs
      if (info.contentDeltas > 1 && info.firstTokenMs !== undefined && info.lastTokenMs !== undefined) {
        itlMs = (info.lastTokenMs - info.firstTokenMs) / (info.contentDeltas - 1)
      }
      const valid = (info.contentDeltas > 0 || info.sawToolCall) && response.ok
      validation = {
        valid,
        usage: info.usage,
        finishReason: info.finishReason,
        ...(valid ? {} : { error: 'stream carried no content/tool delta or a non-200 status' }),
      }
    } else if (isChat) {
      const text = await response.text()
      try {
        const body = JSON.parse(text) as Parameters<typeof validateJson>[0]
        validation = validateJson(body)
        if (!response.ok) validation = { ...validation, valid: false, error: `HTTP ${status}` }
      } catch {
        validation = { valid: false, error: 'non-JSON chat response' }
      }
    } else {
      // Admin GET target: a 2xx with a body is enough for load purposes.
      const text = await response.text()
      validation = {
        valid: response.ok && text.length > 0,
        ...(response.ok && text.length > 0 ? {} : { error: `admin target returned HTTP ${status} or empty body` }),
      }
    }
  } catch (error) {
    validation = { valid: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }

  const latencyMs = performance.now() - started
  const signal = budgetSignalFrom(status, warningHeader, refusalBody === undefined ? undefined : tryJson(refusalBody))
  const usage = validation.usage
  const promptTokens = usage?.promptTokens ?? 0
  const completionTokens = usage?.completionTokens ?? 0
  const totalTokens = usage?.totalTokens ?? 0
  const ok = responseOk(status) && validation.valid
  const tags = call.tags as Record<string, string>
  const outcome: CallOutcome = {
    id: call.id,
    scenario: tags.scenario ?? '',
    session: tags.session ?? '',
    method: call.method,
    path: call.path,
    status,
    ok,
    latencyMs,
    wireValid: validation.valid,
    stream: call.stream,
    tags,
    ...(firstTokenMs === undefined ? {} : { ttftMs: firstTokenMs }),
    ...(itlMs === undefined ? {} : { itlMs }),
    ...(usage === undefined ? {} : { promptTokens, completionTokens, totalTokens }),
    ...(validation.finishReason === undefined ? {} : { finishReason: validation.finishReason }),
    ...(validation.error === undefined ? {} : { error: validation.error }),
    ...(signal.warnings.length === 0 ? {} : { budgetWarnings: signal.warnings }),
    ...(signal.refusal === undefined ? {} : { budgetRefusal: signal.refusal }),
    ...(cacheState === undefined ? {} : { cacheState }),
    ...(cachePrefix === undefined ? {} : { cachePrefix }),
  }

  latency.add(latencyMs)
  if (firstTokenMs !== undefined) ttft.add(firstTokenMs)
  if (itlMs !== undefined) itl.add(itlMs)
  if (callSamples.length < CALL_SAMPLE_LIMIT) callSamples.push(outcome)

  if (status === 401 || status === 403) state.authFailures += 1
  if (status === 0 || status >= 500 || status === 429) state.networkFailures += 1
  if (status === 402 && state.stopReason === undefined) state.stopReason = 'budget_exceeded'
  state.budgetWarnings += signal.warnings.length
  if (signal.refusal !== undefined) {
    state.budgetRefusals += 1
    if (signal.refusal.code === 'budget_exceeded') state.budget402 += 1
    else state.budget429 += 1
  }
  if (!validation.valid && responseOk(status)) state.validationFailures += 1
  // `completed` counts HTTP 200s including wire-invalid ones, so the clean
  // rate formula (completed - validationFailures) / calls does not double-count.
  if (responseOk(status)) {
    state.completed += 1
  } else {
    state.failed += 1
  }
  state.promptTokens += promptTokens
  state.completionTokens += completionTokens
  // The cache observation (D-PERF-3). `bypass` and `off` are counted apart
  // from `miss`: a bypass means the store was never consulted, and `off`
  // means the layer is disabled — neither is a miss.
  const cacheField = cacheStateField(cacheState ?? '')
  if (cacheField === 'hits') state.cacheHits += 1
  else if (cacheField === 'misses') state.cacheMisses += 1
  else if (cacheField === 'bypasses') state.cacheBypasses += 1
  else if (cacheField === 'off') state.cacheOff += 1
  if (cachePrefix !== undefined) state.prefixes.add(cachePrefix)
  const providerCached = providerCachedTokensOf(usage)
  if (providerCached !== undefined) {
    state.sawProviderCachedTokens = true
    state.providerCachedTokens += providerCached
  }
}

function responseOk(status: number): boolean {
  return status >= 200 && status < 300
}

/** Parse a body for signal extraction; malformed JSON is just no signal. */
function tryJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

interface RunOutcome {
  summary: Summary
  callSamples: CallOutcome[]
  state: RunState
  durationMs: number
}

async function runCalls(plan: TrafficPlan, opt: CliOptions): Promise<RunOutcome> {
  const rng = makeRng(opt.seed ^ 0x9e3779b9)
  const latency = new Reservoir(SAMPLE_LIMIT, rng)
  const ttft = new Reservoir(SAMPLE_LIMIT, rng)
  const itl = new Reservoir(SAMPLE_LIMIT, rng)
  const callSamples: CallOutcome[] = []
  const state: RunState = {
    nextIndex: 0,
    completed: 0,
    failed: 0,
    validationFailures: 0,
    authFailures: 0,
    networkFailures: 0,
    promptTokens: 0,
    completionTokens: 0,
    budgetWarnings: 0,
    budgetRefusals: 0,
    budget402: 0,
    budget429: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheBypasses: 0,
    cacheOff: 0,
    prefixes: new Set<string>(),
    providerCachedTokens: 0,
    sawProviderCachedTokens: false,
  }
  const deadline = Date.now() + opt.duration * 1_000
  const maxCalls = opt.maxCalls ?? plan.stop?.maxCalls ?? plan.calls.length

  const stopMet = (): boolean => {
    const stop = plan.stop
    if (stop === undefined) return false
    const tokens = state.promptTokens + state.completionTokens
    if (stop.targetTokens !== undefined && tokens >= stop.targetTokens) {
      state.stopReason ??= 'target_tokens'
      return true
    }
    const usd = estimateUsd(state.promptTokens, state.completionTokens)
    if (stop.targetUsd !== undefined && usd >= stop.targetUsd) {
      state.stopReason ??= 'target_usd'
      return true
    }
    return state.stopReason === 'budget_exceeded'
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      if (Date.now() >= deadline) {
        state.stopReason ??= 'deadline'
        return
      }
      if (state.nextIndex >= plan.calls.length || state.nextIndex >= maxCalls || stopMet()) return
      const index = state.nextIndex
      state.nextIndex += 1
      const call = plan.calls[index]
      if (call === undefined) return
      await executeCall(call, opt, state, rng, latency, ttft, itl, callSamples)
    }
  }
  await Promise.all(Array.from({ length: opt.concurrency }, () => worker()))

  const calls = state.nextIndex
  const totalTokens = state.promptTokens + state.completionTokens
  const durationMs = Date.now() - (deadline - opt.duration * 1_000)
  const latencyStats = summariseSamples(latency.data())
  const summary: Summary = {
    calls,
    completed: state.completed,
    failed: state.failed,
    validationFailures: state.validationFailures,
    cleanRate: calls === 0 ? 0 : (state.completed - state.validationFailures) / calls,
    totalTokens,
    promptTokens: state.promptTokens,
    completionTokens: state.completionTokens,
    estimatedUsd: estimateUsd(state.promptTokens, state.completionTokens),
    throughputPerSec: durationMs > 0 ? calls / (durationMs / 1_000) : 0,
    budgetWarnings: state.budgetWarnings,
    budgetRefusals: state.budgetRefusals,
    budget402: state.budget402,
    budget429: state.budget429,
    cacheHits: state.cacheHits,
    cacheMisses: state.cacheMisses,
    cacheBypasses: state.cacheBypasses,
    cacheOff: state.cacheOff,
    distinctPrefixes: state.prefixes.size,
    // `null` when no response reported provider cache reads — the upstream
    // does not report them. Zero would claim the provider cached nothing.
    providerCachedTokens: state.sawProviderCachedTokens ? state.providerCachedTokens : null,
    latency: latencyStats,
    ttft: summariseSamples(ttft.data()),
    itl: summariseSamples(itl.data()),
    ...(state.stopReason === undefined ? {} : { stopReason: state.stopReason }),
  }
  return { summary, callSamples, state, durationMs }
}

interface Decision {
  ok: boolean
  exit: number
  error?: RunError
  next?: string[]
}

/**
 * The budget scenario expects refusals and warnings. The clean-rate gate is
 * the wrong verdict here: a 402 is the point of the run, not a failure.
 */
function budgetDecision(summary: Summary, state: RunState): Decision {
  if (summary.calls === 0) {
    return { ok: false, exit: 5, error: { code: 'no_requests', message: 'no requests were executed', retryable: false } }
  }
  if (state.authFailures > 0) {
    return { ok: false, exit: 3, error: { code: 'auth', message: `${state.authFailures} request(s) were refused for authentication`, retryable: false } }
  }
  // 429s are intentional budget refusals, but the run still counts them in
  // `networkFailures`; everything beyond those is a real transport failure.
  if (state.networkFailures > state.budget429) {
    return { ok: false, exit: 4, error: { code: 'network', message: 'transport failures during the budget run', retryable: true } }
  }
  if (summary.budgetWarnings === 0 && summary.budgetRefusals === 0) {
    return {
      ok: false, exit: 5,
      error: { code: 'budget_signals_missing', message: 'no warning header or budget refusal was observed', retryable: false },
    }
  }
  return { ok: true, exit: 0 }
}

function decide(opt: CliOptions, run: RunOutcome, plan?: TrafficPlan): Decision {
  const { summary, state } = run
  const next: string[] = []
  let decision: Decision

  if (opt.command === 'budget') {
    decision = budgetDecision(summary, state)
  } else if (summary.calls === 0) {
    decision = {
      ok: false,
      exit: 5,
      error: { code: 'no_requests', message: 'no requests were executed', retryable: false },
    }
  } else if (opt.errorMix && state.validationFailures === 0) {
    // In error-mix mode 401/402/429/5xx are the point of the run; the report
    // carries the status distribution instead of a clean-rate gate.
    decision = { ok: true, exit: 0 }
  } else if (state.validationFailures > 0) {
    decision = {
      ok: false,
      exit: 6,
      error: {
        code: 'wire_validation',
        message: `${state.validationFailures} response(s) broke the OpenAI wire contract`,
        retryable: false,
      },
    }
  } else if (state.authFailures > 0) {
    decision = {
      ok: false,
      exit: 3,
      error: { code: 'auth', message: `${state.authFailures} request(s) were refused for authentication`, retryable: false },
    }
  } else if (state.failed > 0 && state.failed === state.networkFailures) {
    decision = {
      ok: false,
      exit: 4,
      error: { code: 'network', message: `${state.failed} request(s) failed at the network/retryable layer`, retryable: true },
    }
  } else if (!opt.errorMix && summary.cleanRate < 0.99) {
    decision = {
      ok: false,
      exit: 5,
      error: {
        code: 'low_clean_rate',
        message: `clean rate ${(summary.cleanRate * 100).toFixed(2)}% is below 99% in clean mode`,
        retryable: false,
      },
    }
  } else {
    decision = { ok: true, exit: 0 }
  }

  // The cache-regime gate runs after the wire gates: a run whose traffic
  // broke the contract cannot also prove anything about the cache (D-PERF-3).
  if (decision.ok && plan !== undefined) {
    const violation = verifyCacheRegime(plan, {
      hits: state.cacheHits,
      misses: state.cacheMisses,
      bypasses: state.cacheBypasses,
      off: state.cacheOff,
      distinctPrefixes: state.prefixes.size,
      calls: summary.calls,
    })
    if (violation !== undefined) {
      decision = { ok: false, exit: 6, error: violation }
    }
  }

  if (decision.error?.retryable === true) next.push('Check --base-url and gateway health, then re-run.')
  if (state.validationFailures > 0) next.push('Inspect perCall entries; tool-call replies must include tool_calls.')
  if (opt.errorMix) next.push('Error mix is on: compare the status distribution, not the clean rate.')
  if (decision.error?.code === 'cache_regime_violated') {
    next.push('The run did not observe the cache regime it declared; check the cache observation rows in the report.')
    next.push('A gateway without X-Gateway-Cache cannot verify a regime; treat that run as unverified.')
  }
  next.push('Re-run with the same --seed to reproduce this plan.')
  return { ...decision, next }
}

/**
 * The plan's declared cache facts, for the report's metadata (D-PERF-1).
 *
 * The report says which regime and which prefix shape the run declared, so a
 * baseline is never compared with a run that measured a different thing.
 * @param opt - the CLI options.
 * @param plan - the executed plan.
 * @returns the metadata fields.
 */
function planMeta(opt: CliOptions, plan: TrafficPlan): Partial<RunResult> {
  return {
    cacheRegime: plan.cacheRegime,
    prefixShape: plan.prefixShape,
    ...(plan.cacheRegime === 'mixed'
      ? { cacheRepeatRate: opt.cacheRepeatRate ?? 0.1 }
      : {}),
    ...(plan.corpus.length > 0 ? { corpusSize: plan.corpus.length } : {}),
    ...(opt.corpus !== undefined ? { corpusPath: opt.corpus } : {}),
  }
}

function emit(opt: CliOptions, result: RunResult): void {
  if (opt.format === 'json') {
    process.stdout.write(`${JSON.stringify(renderEnvelope(result))}\n`)
    return
  }
  process.stdout.write(`${renderMarkdown(result)}\n`)
}

async function writeOut(opt: CliOptions, result: RunResult): Promise<void> {
  if (opt.out === undefined) return
  await mkdir(dirname(opt.out), { recursive: true })
  await writeFile(`${opt.out}.json`, `${JSON.stringify(renderEnvelope(result), null, 2)}\n`)
  await writeFile(`${opt.out}.md`, `${renderMarkdown(result)}\n`)
  console.error(`[perf-traffic] report: ${opt.out}.json / ${opt.out}.md`)
}

function errorResult(
  opt: CliOptions,
  error: CategorizedError,
  scenario = '',
  upstream?: { handle: UpstreamHandle; fallback?: UpstreamFallback },
): RunResult {
  return resultOf(opt, scenario, emptySummary(), upstream, {
    ok: false,
    error: { code: error.code, message: error.message, retryable: error.retryable },
    next: ['Check --base-url, --key and --model, then re-run.'],
  })
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  let opt: CliOptions
  try {
    opt = parseArgs(argv)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`${message}\n\n${USAGE}`)
    const fallback = defaults()
    fallback.format = requestedFormat(argv)
    emit(fallback, resultOf(fallback, '', emptySummary(), undefined, {
      ok: false,
      error: { code: 'usage', message, retryable: false },
      next: ['Run with --help for usage.'],
    }))
    return 2
  }

  if (opt.help) {
    console.error(USAGE)
    return 0
  }
  if (opt.schema) {
    process.stdout.write(`${JSON.stringify(jsonSchema(), null, 2)}\n`)
    return 0
  }
  if (opt.listScenarios) {
    const scenarios = listScenarios()
    if (opt.format === 'json') {
      process.stdout.write(`${JSON.stringify(scenarios)}\n`)
    } else {
      process.stdout.write(`${scenarios.map(item => `${item.id}: ${item.description}`).join('\n')}\n`)
    }
    return 0
  }
  if (opt.command === undefined) {
    console.error(`a command is required (${COMMANDS.join(', ')})\n\n${USAGE}`)
    emit(opt, resultOf(opt, '', emptySummary(), undefined, {
      ok: false,
      error: { code: 'usage', message: 'a command is required', retryable: false },
      next: ['Run with --list-scenarios or --help.'],
    }))
    return 2
  }
  if (opt.key === undefined || opt.key.length === 0) {
    console.error('a virtual key is required via --key or AIFUDOGS_KEY')
    emit(opt, resultOf(opt, opt.command, emptySummary(), undefined, {
      ok: false,
      error: { code: 'auth', message: 'missing virtual key', retryable: false },
      next: ['Set AIFUDOGS_KEY or pass --key.'],
    }))
    return 3
  }

  let upstream: { handle: UpstreamHandle; fallback?: UpstreamFallback }
  try {
    upstream = await startUpstream(opt)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[perf-traffic] upstream start failed: ${message}`)
    emit(opt, resultOf(opt, opt.command, emptySummary(), undefined, {
      ok: false,
      error: { code: 'upstream_start', message, retryable: false },
      next: ['Try --upstream inline, or check the mock-upstream installation.'],
    }))
    return 5
  }

  let provisioning: BudgetProvisioning | undefined
  try {
    const marker = opt.marker ?? upstream.handle.markerFor('research-3-tools', { seed: opt.seed })
    // The corpus is loaded before the plan is built: a corpus that cannot be
    // read must fail the run, not silently reduce it to a constant prompt.
    let corpus: CorpusRow[] | undefined
    if (opt.corpus !== undefined) {
      try {
        corpus = await loadCorpus(opt.corpus)
        console.error(`[perf-traffic] loaded ${corpus.length} prompt(s) from ${opt.corpus}`)
      } catch (error) {
        const categorized = error instanceof CategorizedError
          ? error
          : new CategorizedError('corpus_invalid', error instanceof Error ? error.message : String(error), false)
        const result = errorResult(opt, categorized, opt.command, upstream)
        emit(opt, result)
        await writeOut(opt, result)
        return 2
      }
    }
    const plan = buildPlan(opt.command, buildPlanArgs(opt, marker, corpus))

    if (opt.dryRun) {
      console.error(`[perf-traffic] dry run: ${plan.calls.length} planned call(s), none sent`)
      const summary = emptySummary(plan.calls.length)
      const result = resultOf(opt, opt.command, summary, upstream, {
        perCall: plan.calls.map(plannedOutcome),
        ...planMeta(opt, plan),
        next: ['Drop --dry-run to execute this plan.'],
      })
      emit(opt, result)
      await writeOut(opt, result)
      return 0
    }

    let probed: { readonly ids: string[]; readonly addresses: string[] } = { ids: [], addresses: [] }
    try {
      probed = await probeModels(opt)
    } catch (error) {
      const categorized = error instanceof CategorizedError
        ? error
        : new CategorizedError('network', error instanceof Error ? error.message : String(error), true)
      const result = errorResult(opt, categorized, opt.command, upstream)
      emit(opt, result)
      await writeOut(opt, result)
      return categorized.code === 'auth' ? 3 : categorized.code === 'network' ? 4 : 5
    }

    if (opt.command === 'budget') {
      const adminKey = process.env.AIFUDOGS_CONTROL_ADMIN_KEY
      if (adminKey === undefined || adminKey.length === 0) {
        const result = resultOf(opt, opt.command, emptySummary(), upstream, {
          ok: false,
          error: { code: 'auth', message: 'budget provisioning needs AIFUDOGS_CONTROL_ADMIN_KEY', retryable: false },
          next: ['Export the control-plane admin key, then re-run.'],
        })
        emit(opt, result)
        await writeOut(opt, result)
        return 3
      }
      try {
        provisioning = await provisionBudget({
          controlUrl: opt.controlUrl,
          adminKey,
          tag: opt.budgetTag ?? `perf-budget-${opt.seed}`,
          modelAddress: probed.addresses[0] ?? opt.model,
          ...(opt.warnUsd === undefined ? {} : { warnUsd: opt.warnUsd }),
          ...(opt.hardUsd === undefined ? {} : { hardUsd: opt.hardUsd }),
          ...(opt.rpm === undefined ? {} : { rpm: opt.rpm }),
          ...(opt.tpm === undefined ? {} : { tpm: opt.tpm }),
        })
        console.error(`[perf-traffic] provisioned budget tag ${provisioning.tagId}`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const result = resultOf(opt, opt.command, emptySummary(), upstream, {
          ok: false,
          error: { code: 'provisioning', message, retryable: false },
          next: ['Check --control-url and the admin key, then re-run.'],
        })
        emit(opt, result)
        await writeOut(opt, result)
        return 5
      }
    }

    if (opt.validate) {
      const summary = emptySummary()
      const result = resultOf(opt, opt.command, summary, upstream, {
        next: ['Validation passed; drop --validate to run traffic.'],
      })
      emit(opt, result)
      await writeOut(opt, result)
      return 0
    }

    const runOpt = provisioning === undefined ? opt : { ...opt, key: provisioning.key }
    const run = await runCalls(plan, runOpt)
    const decision = decide(runOpt, run, plan)
    const result = resultOf(opt, opt.command, run.summary, upstream, {
      ok: decision.ok,
      durationMs: run.durationMs,
      perCall: run.callSamples,
      ...planMeta(opt, plan),
      ...(decision.error === undefined ? {} : { error: decision.error }),
      ...(decision.next === undefined ? {} : { next: decision.next }),
    })
    emit(opt, result)
    await writeOut(opt, result)
    return decision.exit
  } finally {
    if (provisioning !== undefined) {
      await provisioning.cleanup()
      console.error(`[perf-traffic] removed budget tag ${provisioning.tagId}`)
    }
    await upstream.handle.close()
  }
}

void main().then(
  (exit: number) => { process.exitCode = exit },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[perf-traffic] fatal: ${message}`)
    const fallback = defaults()
    fallback.format = requestedFormat(process.argv.slice(2))
    emit(fallback, resultOf(fallback, '', emptySummary(), undefined, {
      ok: false,
      error: { code: 'fatal', message, retryable: false },
    }))
    process.exitCode = 5
  },
)
