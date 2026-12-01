# Console E2E harness — API contract

Local-only (L4) console suite. No Playwright, no new dependencies: headless Chrome over CDP, with `chromePath`/`chromeArgs`/`until` reused from `tests/integration/helpers/cdp.ts`. Specs import only the files below plus `config.ts`, `stack.ts` and `upstream.ts` from the same directory. Runner environment: `AIFUDOGS_E2E_CONFIG`, `AIFUDOGS_E2E_REPORT`, `AIFUDOGS_CONSOLE_E2E=1`.

## Locator policy

Roles, labels and visible text first; `data-testid` only as a last resort, and each exception must be justified in the page object that uses it. Prefer `button` text, `label` text, `h1` titles from `manifest.ts`, and ARIA accessible names. Waits are handshakes on observable state (an h1, a row, a counter), never fixed sleeps; use `until`-style polling. `browser.fill` and `browser.select` dispatch React-compatible native setter events, so form controls behave as a person's input does.

## Exports

### `browser.ts`

```ts
export interface BrowserDriver {
  evaluate<T>(expression: string): Promise<T>
  command(method: string, params?: Record<string, unknown>): Promise<unknown>
  navigate(url: string): Promise<void>
  gotoScreen(id: string): Promise<void>   // ${stack.base}/console/${id}, waits for h1
  signIn(adminToken: string): Promise<void> // real #login-credential (or legacy #admin-token) + "Sign in"
  waitForText(text: string, timeoutMs?: number): Promise<void>
  clickButton(text: string): Promise<void>  // first button whose trimmed text includes text
  fill(selector: string, value: string): Promise<void>
  select(selector: string, value: string): Promise<void>
  bodyText(): Promise<string>
  exceptions(): readonly string[]
  close(): Promise<void>
  setBase?(base: string): void
}
export async function launchBrowser(config: E2EConfig, baseOverride?: string): Promise<BrowserDriver>
```

`launchBrowser` picks a free debug port, makes an isolated temp profile, spawns Chrome with a detached process group, connects over CDP, enables `Page`/`Runtime`/`Network`/`Accessibility`, records uncaught `Runtime.exceptionThrown`, and kills the **process group** on `close()`. Chrome comes from `config.chrome`, `AIFUDOGS_CHROME` or the standard candidates in `cdp.ts`. The optional second argument (or `setBase`, or `AIFUDOGS_E2E_BASE`) supplies the console origin used by `gotoScreen`/`signIn`.

`command(method, params?)` is the raw CDP escape hatch: it forwards to the same `send` closure the driver uses, on the driver's own socket, so a spec can enable `Fetch`/`Network` domains without launching a second Chrome. It resolves with the **full** CDP response message (`{ id, result?, error? }`), not just `result`. Only `Runtime.exceptionThrown` is delivered as an event today; there is no general event subscription, so a spec must not arm an interception pattern (`Fetch.enable` with patterns, `Fetch.requestPaused`) it cannot resume — prefer command-only domains such as `Network.setBlockedURLs` and `Network.emulateNetworkConditions`, or keep the page-level `window.fetch` shim for JSON paths.

### `stack.ts`

```ts
export interface StackOptions {
  readonly registry?: { providers?, models?, virtualModels? }
  /** false => start with AIFUDOGS_CONSOLE_DIR pointing at a missing dist (bundle-outage seam). */
  readonly serveConsole?: boolean
}
export interface Stack {
  // base, gateway, controlApi, adminToken, directory, upstream, log()
  restart(): Promise<void>
  /** Optional: expire every live admin_session row in <directory>/control.sqlite. */
  expireSessions?(): Promise<number>
  dispose(): Promise<void>
}
```

`restart()` re-spawns `aifudogs serve` against the same dataDir and ports (config `applyClass: restart` scenarios); the console cookie survives because sessions live in SQLite. A spec that restarts must **re-read the screen** once both listeners are healthy.

Seam limits, stated precisely:

* **Clock:** there is no production clock/fake-time switch and no session-TTL field in the six-key config. `expireSessions()` is a harness-only clock seam: it rewrites `expires_at = 0` in `<directory>/control.sqlite`, so the next `resolve()` deletes the row and answers 401. It expires **all** sessions in the stack, including the bootstrap admin's — use a fresh stack (or re-bootstrap) afterwards. It is not a general time-travel seam: token expiry claims already minted in a one-time token are unaffected.
* **Bundle:** `startStack(config, { serveConsole: false })` starts the listener with no `index.html`; `/console/*` answers **503 `console_not_built`** while the admin API stays up (401 unauthenticated). This is a **construction-time** seam: `restart()` re-spawns the same env and cannot toggle it; use a new stack for the outage case. Cache/compression remain `deploymentConfig`-only — there is no admin route or console switch (document-only per the fix plan §8.2).

### `session.ts`

```ts
export interface AdminSession { readonly cookie: string; readonly csrf: string }
export async function bootstrapAdmin(stack: Stack): Promise<AdminSession>
export async function admin(
  stack: Stack,
  path: string,
  init?: { method?: string; body?: unknown; session?: AdminSession; token?: string },
): Promise<{ status: number; body: any; headers: Headers }>
```

`bootstrapAdmin` POSTs `{ token: stack.adminToken }` to `/admin/api/admin/session` and captures the `aifudogs_admin` + `aifudogs_csrf` cookies. `admin` accepts `/session` or `/admin/...` (relative to `/admin/api`, or an absolute URL); writes with a session send `X-CSRF-Token`, and `token` selects Bearer transport. Non-2xx responses are returned, not thrown, so specs can assert named refusals.

### `seed.ts`

```ts
export interface SeedUnit { readonly id: string; readonly name: string; readonly path: string }
export interface SeedResult {
  readonly units: readonly SeedUnit[]
  readonly keys: Record<string, string>
  readonly admin: AdminSession
  readonly issues: readonly string[]
}
export async function seedBaseline(stack: Stack, config: E2EConfig): Promise<SeedResult>
```

Creates an org root/department/team, four keys (`key-all`, `key-narrow`, `key-unit-scoped`, `key-budgeted`), a budget tag + monthly limit + rate limit, and entitlements matching the discovered registry (`grp_chat` plus the direct `<provider>/<model>` pair). The `keys` map holds plaintexts in memory only. Any seed the shipped API cannot express is appended to `issues` — never thrown, never invented. `PUT /admin/guardrail` also writes a `rules[]` array (literal substring match); the seed installs a `e2e.block-me` rule for `E2E_BLOCK_ME` and the composition root merges it into the live detector pack.

### `traffic.ts`

```ts
export interface TrafficResult {
  readonly status: number
  readonly body: any
  readonly usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
}
export async function sendChat(
  stack: Stack,
  key: string,
  opts: { model: string; prompt: string; stream?: boolean; maxTokens?: number },
): Promise<TrafficResult>
```

POSTs `${stack.gateway}/v1/chat/completions` with a Bearer key. For `stream: true` it requests `stream_options.include_usage`, parses SSE lines as they arrive, concatenates deltas and takes usage from the final chunk; for blocking calls it reads the reply's `usage` block. Usage is the provider's truth (AP3), never self-counted.

### `metrics.ts`

```ts
export async function readMetrics(stack: Stack): Promise<string>
export async function readLedger(stack: Stack): Promise<readonly any[]>
```

`readMetrics` is a verbatim `GET ${stack.gateway}/metrics`. `readLedger` reads `<stack.directory>/usage.jsonl`, returns `[]` when absent and skips torn JSON lines.

### `report.ts`

```ts
export interface CaseResult { readonly name: string; readonly passed: boolean; readonly detail: string }
export async function appendCase(name: string, passed: boolean, detail: string): Promise<void>
export async function writeReport(results: readonly CaseResult[]): Promise<{ json: string; md: string }>
```

Writes under `AIFUDOGS_E2E_REPORT ?? 'data/console-e2e'` into one UTC-stamped directory: `cases.jsonl` (streamed), then `run.json` and `run.md`. The returned object names the two final files.

## Deviations from the brief

- `launchBrowser` gains an optional `baseOverride` parameter and an optional `setBase` method, because `launchBrowser(config)` alone has no stack origin; the smoke spec passes `stack.base`.
- `SeedResult` gains a `readonly issues: readonly string[]` field so an inexpressible seed is recorded rather than thrown or faked.
- The guardrail sentinel rule cannot be seeded through the shipped admin API; it is recorded as an issue by `seedBaseline`.
