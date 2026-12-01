import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'
import { INTEGRATION_INCLUDES, UNIT_INCLUDES, carrierFiles, readRegister } from './scripts/lib/test-lanes.ts'

/**
 * Vitest resolves workspace packages to their TypeScript sources, so a test
 * run does not require a prior build. The aliases mirror `paths` in
 * `config/tsconfig.base.json`; the `@deepseek-ai/*` entries are the pnpm override
 * target (see `pnpm-workspace.yaml`) — the npm-published `dsh-scope` peer on
 * the harness's Cordis scope must reach OUR vendored copy, or two Cordis
 * instances would exist and service identity would break across the boundary.
 */
const root = fileURLToPath(new URL('.', import.meta.url))

const aliases = [
  ['@aifudogs/cordis-plugin-logger-console', 'vendor/logger-console/src/index.ts'],
  ['@aifudogs/cordis-plugin-hmr', 'vendor/hmr/src/index.ts'],
  ['@aifudogs/cordis-plugin-timer', 'vendor/timer/src/index.ts'],
  ['@aifudogs/cordis-plugin-group', 'vendor/group/src/index.ts'],
  ['@aifudogs/cordis-plugin-include', 'vendor/include/src/index.ts'],
  ['@aifudogs/cordis-plugin-loader', 'vendor/loader/src/index.ts'],
  ['@aifudogs/schemastery', 'vendor/schemastery/src/index.ts'],
  ['@aifudogs/cosmokit', 'vendor/cosmokit/src/index.ts'],
  ['@aifudogs/cordis', 'vendor/cordis/src/index.ts'],
  ['@deepseek-ai/schemastery', 'vendor/schemastery/src/index.ts'],
  ['@deepseek-ai/cosmokit', 'vendor/cosmokit/src/index.ts'],
  ['@deepseek-ai/cordis', 'vendor/cordis/src/index.ts'],
  // Subpath aliases precede the bare one: string aliases are prefix matches.
  ['@aifudogs/gateway-i18n/sync', 'packages/i18n/src/sync.ts'],
  ['@aifudogs/gateway-i18n', 'packages/i18n/src/index.ts'],
  ['@aifudogs/gateway-policy', 'packages/policy/src/index.ts'],
  ['@aifudogs/gateway-control', 'packages/control/src/index.ts'],
  ['@aifudogs/gateway-audit', 'packages/audit/src/index.ts'],
  ['@aifudogs/gateway-cache', 'packages/cache/src/index.ts'],
  ['@aifudogs/gateway-compression', 'packages/compression/src/index.ts'],
  ['@aifudogs/gateway-tokenizer', 'packages/tokenizer/src/index.ts'],
  ['@aifudogs/gateway-guardrail', 'packages/guardrail/src/index.ts'],
  ['@aifudogs/gateway-accounting', 'packages/accounting/src/index.ts'],
  ['@aifudogs/gateway-identity', 'packages/identity/src/index.ts'],
  ['@aifudogs/gateway-llm-adapter', 'packages/llm-adapter/src/index.ts'],
  ['@aifudogs/gateway-routing', 'packages/routing/src/index.ts'],
  ['@aifudogs/gateway-registry', 'packages/registry/src/index.ts'],
  ['@aifudogs/gateway-provider', 'packages/provider/src/index.ts'],
  ['@aifudogs/gateway-http', 'packages/http/src/index.ts'],
  ['@aifudogs/gateway-plugin/sdk', 'packages/plugin/src/sdk.ts'],
  ['@aifudogs/gateway-plugin', 'packages/plugin/src/index.ts'],
  ['@aifudogs/gateway-first-party-plugins', 'packages/first-party-plugins/src/index.ts'],
  ['@aifudogs/gateway-core', 'packages/core/src/index.ts'],
  // Subpath aliases must precede the bare ones: Vitest string aliases are
  // prefix matches, so `@aifudogs/gateway-budget/src/window.ts` would
  // otherwise resolve to `budget/src/index.ts/src/window.ts`.
  ['@aifudogs/gateway-budget/src', 'packages/budget/src'],
  ['@aifudogs/gateway-chargeback/src', 'packages/chargeback/src'],
  ['@aifudogs/gateway-distribution/src', 'packages/distribution/src'],
  ['@aifudogs/gateway-guardrail/src', 'packages/guardrail/src'],
  ['@aifudogs/gateway-budget', 'packages/budget/src/index.ts'],
  ['@aifudogs/gateway-chargeback', 'packages/chargeback/src/index.ts'],
  ['@aifudogs/gateway-distribution', 'packages/distribution/src/index.ts'],
  ['@aifudogs/gateway-guardrail', 'packages/guardrail/src/index.ts'],
]

const resolvedAliases = aliases.map(([find, file]) => ({ find, replacement: `${root}${file}` }))

// Read at config load, not at test runtime: the gate verifies the register
// derives from the sources, so a missing or stale row fails the whole run.
const carriers = carrierFiles(readRegister(root))

/**
 * Every project repeats these because Vitest 4 does not inherit root `test`
 * options into inline projects. Root `coverage` below does apply to all of them.
 */
const common = {
  setupFiles: ['./tests/setup-env.ts'],
  environment: 'node',
  testTimeout: 30_000,
  // CI log volume, not correctness: the default reporter echoes every test's
  // stdout/stderr, which turns the two full-suite runs into ~2.8 MB of log.
  // Silence the intercepted console on CI only; local runs keep their output,
  // and `vi.spyOn(console, …)` assertions still capture what they assert.
  silent: process.env.CI === 'true',
  server: {
    deps: {
      // The npm-published `dsh-scope` imports the harness's Cordis scope.
      // Inlining it routes that import through the alias above, so the
      // scope primitive and the gateway share ONE Cordis instance. Two
      // instances would give the scope filter a different symbol key, and
      // scope-filtered dispatch would silently admit every listener.
      inline: ['@deepseek-ai/dsh-scope'],
    },
  },
}

export default defineConfig({
  resolve: {
    alias: resolvedAliases,
  },
  test: {
    /**
     * The measurement half of the coverage policy. The scope is
     * the shipped library sources only: the `.mjs` prototype data plane
     * (`http/`), the browser console (`console-app/`), the C++ binding (`native-sse/`) and
     * the vendored framework are excluded, because a percentage computed over
     * them would move with unrelated work and prove nothing.
     *
     * The floors are NOT here. `config/gates/coverage-thresholds.json` holds the measured
     * per-package ratchet and `scripts/verify-coverage.ts` enforces it, since
     * Vitest's own `thresholds` are absolute values and cannot express a floor
     * that may only rise.
     */
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: [
        'packages/console-app/**',
        'packages/*/src/index.ts',
        'packages/*/src/**/*.d.ts',
      ],
      reporter: ['text-summary', 'json-summary', 'lcov'],
      reportsDirectory: 'coverage',
      // A red suite still produces a report: the numbers are what tell you
      // whether the failing path is even reached. The gate order in CI keeps
      // this honest — the test step fails the job before thresholds are read.
      reportOnFailure: true,
    },
    /**
     * Three lanes with one global task queue (no groupOrder). Names are
     * load-bearing: BaseSequencer.sort orders carriers < integration < unit,
     * putting the isolated lane first (measured 7.6 s vs 9.9 s unit-first).
     * The split is described by the lane table below.
     */
    projects: [
      {
        resolve: { alias: resolvedAliases },
        test: {
          ...common,
          name: 'carriers',
          include: carriers,
          isolate: true,
          pool: 'threads',
        },
      },
      {
        resolve: { alias: resolvedAliases },
        test: {
          ...common,
          name: 'integration',
          include: [...INTEGRATION_INCLUDES],
          isolate: true,
          pool: 'forks',
        },
      },
      {
        resolve: { alias: resolvedAliases },
        test: {
          ...common,
          name: 'unit',
          include: [...UNIT_INCLUDES],
          exclude: [...configDefaults.exclude, ...carriers],
          isolate: false,
          pool: 'threads',
        },
      },
    ],
  },
})
