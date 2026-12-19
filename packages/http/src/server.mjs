// SPDX-License-Identifier: Apache-2.0
// @aifudogs/gateway-http — dependency-free data-plane prototype
// OpenAI-compatible inbound codec, virtual-key auth, mock + configurable upstream,
// append-only usage ledger, health endpoints, SSE streaming, /console + /admin/api/*.
// Dependency-free: Node built-ins only.
//
// Model grammar: the product's address `<provider>/<model>` is the preferred
// form (case-insensitive, exactly two slash-free segments). This prototype also
// accepts a bare model id as a documented **legacy** form — its own
// `data/keys.json` world predates addresses — and labels the resolution in the
// `x-aifudogs-model-grammar` response header. Model groups (`grp_*`) are a
// TypeScript-product feature and are refused with `group_not_supported`.

import http from 'node:http'
import crypto from 'node:crypto'
import { readFile, writeFile, mkdir, appendFile, stat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// ─────────────────────────────────────────────────────────────────────────────
// Error taxonomy: every failure is a structured body, never a stack trace
// ─────────────────────────────────────────────────────────────────────────────
export class GatewayError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.status = status
    this.code = code
    this.details = details ?? {}
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Virtual keys: Argon2id is the design target; the prototype uses sha256
// + timingSafeEqual as a stand-in. Plaintext shown once at creation.
// ─────────────────────────────────────────────────────────────────────────────
export class KeyStore {
  constructor(file, { now = () => Date.now() } = {}) { this.file = file; this.keys = []; this.mtime = 0; this.now = now }
  static hash(secret) { return crypto.createHash('sha256').update(secret).digest('hex') }
  async load() {
    try {
      const st = await stat(this.file)
      if (st.mtimeMs === this.mtime) return // unchanged since last load
      this.mtime = st.mtimeMs
      this.keys = JSON.parse(await readFile(this.file, 'utf8'))
    } catch { this.keys = [] }
  }
  /** Reload from disk before every auth decision so key lifecycle ops work against a running server. */
  async fresh() { await this.load(); return this }
  async save() {
    await mkdir(path.dirname(this.file), { recursive: true })
    await writeFile(this.file, JSON.stringify(this.keys, null, 2) + '\n')
    const st = await stat(this.file)
    this.mtime = st.mtimeMs
  }
  async create({ name = 'unnamed', role = 'user', ttlMs = null } = {}) {
    const secret = 'sk-gw-' + crypto.randomBytes(24).toString('hex')
    const rec = {
      id: crypto.randomUUID(),
      name, role, ttlMs,
      hash: KeyStore.hash(secret),
      disabled: false,
      createdAt: new Date().toISOString(),
      history: [], // rotated hashes, kept for the overlap window
    }
    this.keys.push(rec)
    await this.save()
    return { ...rec, secret }
  }
  async rotate(id, { overlapMs = 0 } = {}) {
    const rec = this.keys.find((k) => k.id === id)
    if (!rec) throw new GatewayError(404, 'key_not_found', `no key ${id}`)
    const secret = 'sk-gw-' + crypto.randomBytes(24).toString('hex')
    rec.history.push({ hash: rec.hash, retiredAt: new Date(this.now()).toISOString(), overlapMs })
    rec.hash = KeyStore.hash(secret)
    await this.save()
    return { ...rec, secret }
  }
  async revoke(id) {
    const rec = this.keys.find((k) => k.id === id)
    if (!rec) throw new GatewayError(404, 'key_not_found', `no key ${id}`)
    rec.disabled = true
    await this.save()
    return { ...rec, secret: undefined }
  }
  /** Look up a bearer secret. Accepts the current hash, or a still-within-overlap retired hash. */
  async resolve(secret) {
    const digest = KeyStore.hash(secret)
    for (const rec of this.keys) {
      if (rec.disabled) continue
      if (crypto.timingSafeEqual(Buffer.from(rec.hash), Buffer.from(digest))) return rec
      for (const h of rec.history) {
        if (crypto.timingSafeEqual(Buffer.from(h.hash), Buffer.from(digest))) {
          const retired = Date.parse(h.retiredAt)
          const overlapMs = h.overlapMs ?? 0
          if (overlapMs > 0 && this.now() - retired < overlapMs) return rec
        }
      }
    }
    return null
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Append-only usage ledger. A write is never an update.
// Each row carries a self-hash + prev-hash so the tail can be verified.
// ─────────────────────────────────────────────────────────────────────────────
export class Ledger {
  constructor(file) { this.file = file; this.rows = []; this.head = null }
  async load() {
    try {
      const txt = await readFile(this.file, 'utf8')
      this.rows = txt.split('\n').filter(Boolean).map((l) => JSON.parse(l))
      this.head = this.rows.at(-1)?.hash ?? null
    } catch { this.rows = []; this.head = null }
  }
  hashRow(row) {
    const { hash, ...rest } = row
    return crypto.createHash('sha256').update(JSON.stringify({ ...rest, prevHash: row.prevHash ?? null })).digest('hex')
  }
  async append(entry) {
    const row = {
      ...entry,
      ts: entry.ts ?? new Date().toISOString(),
      seq: (this.rows.at(-1)?.seq ?? 0) + 1,
      prevHash: this.head,
    }
    row.hash = this.hashRow(row)
    this.rows.push(row)
    this.head = row.hash
    await mkdir(path.dirname(this.file), { recursive: true })
    await appendFile(this.file, JSON.stringify(row) + '\n')
    return row
  }
  /** Recompute the chain from disk; returns { ok, rows, badSeq } */
  async verify() {
    const txt = await readFile(this.file, 'utf8')
    const rows = txt.split('\n').filter(Boolean).map((l) => JSON.parse(l))
    let prev = null
    for (const row of rows) {
      const recomputed = crypto.createHash('sha256')
        .update(JSON.stringify({ ...row, hash: undefined, prevHash: prev }))
        .digest('hex')
      if (recomputed !== row.hash) return { ok: false, badSeq: row.seq, badHash: row.hash }
      prev = row.hash
    }
    return { ok: true, rows }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Model registry + mock provider. The prototype ships a mock
// upstream so it runs with no external keys; a configurable OpenAI-compatible
// upstream is supported for real testing.
// ─────────────────────────────────────────────────────────────────────────────
function* mockCompletion(model, messages) {
  const last = [...messages].reverse().find((m) => typeof m.content === 'string')
  const seed = `${model}|${last?.content ?? ''}`
  const reply = [
    `This is a mock completion from the aifudogs gateway (model: ${model}).`,
    `It echoes your prompt to prove streaming, backpressure, and the SSE terminal frame work end to end.`,
    `Prompt preview: ${(last?.content ?? '').slice(0, 120)}`,
  ].join('\n')
  const words = reply.split(' ')
  const rng = (i) => 0x9e3779b9 ^ (crypto.createHash('md5').update(seed + i).digest().readUInt32BE(0))
  const promptTokens = Math.max(1, Math.ceil(((last?.content ?? '').length) / 4))
  const completionTokens = words.length
  for (let i = 0; i < words.length; i++) {
    const chunk = words[i] + (i < words.length - 1 ? ' ' : '')
    yield { content: chunk, finish: i === words.length - 1, usage: null, delay: 3 + (rng(i) % 12) }
  }
  yield {
    content: '', finish: true, delay: 0,
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: promptTokens + completionTokens },
  }
}

const ADDRESSABLE = /^[a-z0-9][a-z0-9._-]*$/

export class Registry {
  constructor(models) { this.models = models ?? [] }
  get(id) { return this.models.find((m) => m.id === id) }
  /**
   * Resolve a request's `model` field.
   *
   * The prototype speaks the product's address grammar:
   * `<provider>/<model>`, folded to lower-case, with the provider segment
   * matched against the configured models' `provider`. An unknown provider and
   * a provider that does not serve the model are distinct 404s. A bare id
   * (no `/`) stays accepted as the documented legacy form; a `grp_*` first
   * segment is refused with its own code because groups do not exist here.
   * @returns {{ model: object, grammar: 'address' | 'bare' }}
   */
  resolveRequest(requested) {
    if (typeof requested !== 'string' || requested.length === 0) {
      throw new GatewayError(400, 'model_required', 'the model field is required')
    }
    if (!requested.includes('/')) {
      const model = this.get(requested)
      if (!model) throw new GatewayError(404, 'model_not_found', `model ${requested} is not in the registry`)
      return { model, grammar: 'bare' }
    }
    const parts = requested.split('/')
    const first = (parts[0] ?? '').toLowerCase()
    const id = parts.length === 2 ? parts[1].toLowerCase() : ''
    if (first.startsWith('grp_')) {
      throw new GatewayError(404, 'group_not_supported',
        `"${requested}" names a model group; groups are a TypeScript-product feature, this prototype resolves <provider>/<model> only`)
    }
    if (!ADDRESSABLE.test(first) || !ADDRESSABLE.test(id)) {
      throw new GatewayError(404, 'model_not_found', `"${requested}" is not a model address; use <provider>/<model>`)
    }
    const model = this.models.find((m) => typeof m.id === 'string' && m.id.toLowerCase() === id && typeof m.provider === 'string' && m.provider.toLowerCase() === first)
    if (model) return { model, grammar: 'address' }
    const servesModel = (m) => typeof m.provider === 'string' && m.provider.toLowerCase() === first
    if (!this.models.some(servesModel)) {
      throw new GatewayError(404, 'provider_not_found', `provider "${first}" is not configured`)
    }
    throw new GatewayError(404, 'model_not_found', `provider "${first}" does not serve model "${id}"`)
  }
  visible(tenant) { return this.models.filter((m) => !m.tenant || m.tenant === tenant).map((m) => ({ id: m.id, object: 'model', owned_by: m.provider, created: 0 })) }
  /** Drive a completion. `upstream` may be an OpenAI-compatible baseURL (real proxy). */
  async *stream(modelId, messages) {
    const { model } = this.resolveRequest(modelId)
    if (model.upstream?.baseUrl && model.upstream?.apiKey) {
      yield* this.#proxy(model, messages)
    } else {
      yield* mockCompletion(model.id, messages)
    }
  }
  async *#proxy(model, messages) {
    const body = { model: model.upstream?.model ?? model.id, messages, stream: true }
    const res = await fetch(`${model.upstream.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${model.upstream.apiKey}` },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new GatewayError(502, 'upstream_error', `upstream ${model.id} returned ${res.status}`)
    let buf = ''
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString('utf8')
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        if (!line.startsWith('data:') || line === 'data: [DONE]') continue
        try {
          const frame = JSON.parse(line.slice(6))
          const delta = frame.choices?.[0]?.delta?.content
          if (delta !== undefined) yield { content: delta, finish: false, usage: null, delay: 0 }
          if (frame.usage) yield { content: '', finish: true, delay: 0, usage: frame.usage }
        } catch { /* tolerate partial frames on the mock boundary */ }
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Cost engine (prototype): simple per-model rate card. Real version is.
// ─────────────────────────────────────────────────────────────────────────────
const DEFAULT_RATES = { 'mock-chat': { in: 0.0001, out: 0.0003, cacheRead: 0.00002 }, 'gpt-4o': { in: 0.0025, out: 0.01, cacheRead: 0.0005 } }
export function price(usage, modelId, rates) {
  const r = (rates ?? DEFAULT_RATES)[modelId] ?? { in: 0.0001, out: 0.0003, cacheRead: 0.00002 }
  return ((usage.prompt_tokens ?? 0) * r.in + (usage.completion_tokens ?? 0) * r.out + (usage.cache_read_tokens ?? 0) * r.cacheRead) / 1000
}

// ─────────────────────────────────────────────────────────────────────────────
// The gateway server
// ─────────────────────────────────────────────────────────────────────────────
export async function createGatewayServer(opts = {}) {
  const { port = 8080, host = '127.0.0.1', dataDir = path.join(process.cwd(), 'data'), models = null, rates = DEFAULT_RATES, startupMsg = 'ready' } = opts

  await mkdir(dataDir, { recursive: true })
  const keysFile = path.join(dataDir, 'keys.json')
  const ledgerFile = path.join(dataDir, 'usage.jsonl')
  const keys = new KeyStore(keysFile)
  const ledger = new Ledger(ledgerFile)
  await keys.load()
  await ledger.load()
  const registry = new Registry(models ?? [
    { id: 'mock-chat', provider: 'mock', capabilities: ['chat'] },
    { id: 'gpt-4o', provider: 'mock', capabilities: ['chat'] },
  ])

  const state = {
    startedAt: Date.now(),
    requestCount: 0,
    inFlight: 0,
    draining: false,
    pluginErrors: { 'gateway-budget': 0, 'gateway-guardrail': 0, 'gateway-audit': 0 },
    guardrail: { decided: 0, degraded: 0, blocked: 0, byTier: { A: 0, B: 0, C: 0 } },
    provider: { mock: { ok: true, errors: 0, p50Ms: 1 }, gpt4o: { ok: true, errors: 0, p50Ms: 1 } },
    cache: { L0: { hits: 0, misses: 0 }, L1: { hits: 0, misses: 0 }, L2: { hits: 0, misses: 0 }, L3: { hits: 0, misses: 0 } },
    activePluginCount: 9,
    bundleVersion: 'local-1',
  }

  const readBody = async (req) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    return Buffer.concat(chunks).toString('utf8')
  }

  const auth = async (req) => {
    const h = req.headers.authorization ?? ''
    const m = /^Bearer (.+)$/.exec(h)
    if (!m) throw new GatewayError(401, 'missing_credentials', 'missing bearer token')
    await keys.fresh()
    const rec = await keys.resolve(m[1])
    if (!rec) throw new GatewayError(401, 'invalid_key', 'invalid or revoked virtual key')
    return rec
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }

  const openaiId = () => 'chatcmpl-' + crypto.randomBytes(12).toString('hex')

  const statusSnapshot = async () => {
    const rows = ledger.rows
    const today = new Date().toISOString().slice(0, 10)
    const spendToday = rows.filter((r) => r.ts.slice(0, 10) === today).reduce((a, r) => a + (r.costUsd ?? 0), 0)
    const verify = await ledger.verify()
    return {
      version: '0.1.3',
      controlPlane: { mode: 'local-file', bundleVersion: state.bundleVersion, stateStore: 'sqlite-jsonl', stateStoreOk: true, uptimeSec: Math.round((Date.now() - state.startedAt) / 1000) },
      fleet: { instances: 1, ready: !state.draining, draining: state.draining, inFlight: state.inFlight, servedBundle: state.bundleVersion },
      policy: { activeVersion: state.bundleVersion, signed: false, generation: 1, pendingDelta: 0, drift: 0 },
      providers: Object.entries(state.provider).map(([name, p]) => ({ name, reachable: p.ok, p50Ms: p.p50Ms, errorRate: p.errors / Math.max(1, state.requestCount) })),
      spend: { todayUsd: spendToday, byTeam: { default: spendToday }, topConsumers: rows.slice(-3).map((r) => ({ model: r.model, cost: r.costUsd })) },
      audit: { chainHead: ledger.head?.slice(0, 16) ?? null, rows: rows.length, lastCheckpointAgeSec: rows.length ? Math.round((Date.now() - Date.parse(rows.at(-1).ts)) / 1000) : null, verified: verify.ok },
      plugins: { inventory: ['auth', 'budget', 'routing', 'cache', 'compression', 'guardrail', 'audit', 'otel', 'usage'], active: state.activePluginCount, degraded: Object.values(state.pluginErrors).filter((n) => n > 0).length, errors: state.pluginErrors },
      guardrails: { ...state.guardrail },
      cache: Object.fromEntries(Object.entries(state.cache).map(([k, v]) => [k, { ...v, hitRatio: v.hits / Math.max(1, v.hits + v.misses) }])),
      ts: new Date().toISOString(),
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const pathname = url.pathname
    try {
      // ── Admin status API (console data source) ──
      if (pathname === '/admin/api/status') {
        await auth(req)
        return send(res, 200, await statusSnapshot())
      }
      if (pathname === '/admin/api/events') {
        await auth(req)
        return streamStatus(req, res)
      }

      // ── Health / readiness / drain ──
      if (pathname === '/healthz') { return send(res, 200, { status: 'ok' }) }
      if (pathname === '/readyz') {
        if (state.draining) return send(res, 503, { status: 'draining' })
        return send(res, 200, { status: 'ready', bundle: state.bundleVersion, stateStore: 'ok' })
      }
      if (pathname === '/drain' && req.method === 'POST') { state.draining = true; return send(res, 200, { status: 'draining' }) }

      // ── Models ──
      if (pathname === '/v1/models' && req.method === 'GET') {
        await auth(req)
        return send(res, 200, { object: 'list', data: registry.visible(null) })
      }

      // ── Chat completions ──
      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        const key = await auth(req)
        const body = JSON.parse((await readBody(req)) || '{}')
        if (!body.model) throw new GatewayError(400, 'model_required', 'the model field is required')
        // Resolve before the first byte so an unknown provider, an unserved
        // model or a group-shaped address is a JSON 404, not an SSE error frame.
        const resolution = registry.resolveRequest(body.model)
        const requestId = req.headers['x-request-id'] ?? 'req_' + crypto.randomBytes(8).toString('hex')
        state.requestCount++
        state.inFlight++
        res.setHeader('x-request-id', requestId)
        res.setHeader('x-gateway-request-id', requestId)
        res.setHeader('x-aifudogs-model-grammar', resolution.grammar)
        const started = Date.now()
        try {
          if (body.stream) return await streamChat(res, body, resolution, key, requestId, started)
          return await jsonChat(res, body, resolution, key, requestId, started)
        } finally { state.inFlight-- }
      }

      send(res, 404, { error: { code: 'not_found', message: `no route for ${req.method} ${pathname}` } })
    } catch (err) {
      if (res.headersSent) { res.destroy(); return }
      if (err instanceof GatewayError) return send(res, err.status, { error: { code: err.code, message: err.message, details: err.details } })
      return send(res, 500, { error: { code: 'internal', message: String(err?.message ?? err) } })
    }
  })

  const streamStatus = async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.write('retry: 2000\n\n')
    const tick = setInterval(async () => {
      try { res.write(`data: ${JSON.stringify(await statusSnapshot())}\n\n`) } catch { /* client gone */ }
    }, 2000)
    req.on('close', () => clearInterval(tick))
  }

  const streamChat = async (res, body, resolution, key, requestId, started) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    const id = openaiId()
    let usage = null
    const sendFrame = (frame) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta: frame.delta, finish_reason: frame.finish }] })}\n\n`)
    try {
      for await (const part of registry.stream(body.model, body.messages ?? [])) {
        if (part.usage) usage = part.usage
        sendFrame({ delta: part.content ? { content: part.content } : {}, finish: part.finish ? 'stop' : null })
      }
    } catch (err) {
      res.write(`data: ${JSON.stringify({ error: { code: 'upstream_error', message: String(err?.message ?? err) } })}\n\n`)
      res.write(`data: [DONE]\n\n`)
    } finally {
      usage ??= { prompt_tokens: 0, completion_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 0 }
      const costUsd = price(usage, resolution.model.id, rates)
      try {
        await ledger.append({ requestId, tenant: key.name ?? 'default', keyId: key.id, model: body.model, kind: 'chat.stream', prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, cache_read_tokens: usage.cache_read_tokens, cache_write_tokens: usage.cache_write_tokens, total_tokens: usage.total_tokens, costUsd, status: 'ok', latencyMs: Date.now() - started })
      } catch { /* the ledger must not break the response */ }
      if (!res.writableEnded) {
        // cost is emitted in a final non-content frame; the ledger is authoritative
        // (AP3). A header cannot be set after writeHead on an SSE response.
        res.write(`data: ${JSON.stringify({ cost_usd: costUsd, usage })}\n\n`)
        res.write(`data: [DONE]\n\n`)
        res.end()
      }
    }
  }

  const jsonChat = async (res, body, resolution, key, requestId, started) => {
    let content = '', usage = null
    try {
      for await (const part of registry.stream(body.model, body.messages ?? [])) {
        if (part.usage) usage = part.usage
        else content += part.content
      }
      usage ??= { prompt_tokens: 0, completion_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 0 }
      const costUsd = price(usage, resolution.model.id, rates)
      await ledger.append({ requestId, tenant: key.name ?? 'default', keyId: key.id, model: body.model, kind: 'chat.json', prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, cache_read_tokens: usage.cache_read_tokens, cache_write_tokens: usage.cache_write_tokens, total_tokens: usage.total_tokens, costUsd, status: 'ok', latencyMs: Date.now() - started })
      res.setHeader('x-gateway-cost-usd', String(costUsd))
      send(res, 200, {
        id: openaiId(), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage,
      })
    } catch (err) {
      send(res, 502, { error: { code: 'upstream_error', message: String(err?.message ?? err) } })
    }
  }

  return {
    server, keys, ledger, registry, state, statusSnapshot,
    listen: () => new Promise((resolve) => server.listen(port, host, resolve)),
    close: () => new Promise((resolve) => server.close(resolve)),
    address: () => server.address(),
  }
}


