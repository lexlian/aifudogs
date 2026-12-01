import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'

/**
 * The plugin runtime, exercised through its **built** artefacts in a plain
 * Node process.
 *
 * The unit suites run against the TypeScript sources through vitest's
 * aliases. That hides two failures this test is written to catch:
 *
 * 1. **The build shape.** `tsc -b` emits `lib/`; the package manifests point
 *    at it. A broken emit or a wrong `exports` map breaks the published
 *    artefact while the source-level suites stay green.
 * 2. **The single-instance property.** The npm-published `dsh-scope` imports
 *    the harness's Cordis scope. In a real process the peer must resolve to
 *    the vendored copy — one physical directory, one module instance — or the
 *    scope filter's symbol key silently stops filtering.
 */

const root = fileURLToPath(new URL('../../', import.meta.url))

/** Run a script in a fresh Node process against the built workspace. */
function runNode(script: string): string {
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

describe('the built plugin runtime', () => {
  beforeAll(() => {
    if (!existsSync(join(root, 'packages/plugin/lib/index.js'))) {
      throw new Error('the workspace is not built — run `pnpm run build` before the integration suites')
    }
  })

  it('runs a plugin end to end from the built artefacts', () => {
    const output = runNode(`
      import { Context } from '@aifudogs/cordis'
      import { createRequestScope, definePlugin, GatewayRuntime } from '@aifudogs/gateway-plugin'

      const ctx = new Context()
      const runtime = new GatewayRuntime(ctx)
      const order = []
      runtime.use(definePlugin({
        name: 'audit',
        phase: 'audit',
        apply(_ctx, hooks) {
          hooks.on('audit', () => { order.push('audit') })
        },
      }))
      runtime.use(definePlugin({
        name: 'auth',
        phase: 'auth',
        apply(_ctx, hooks) {
          hooks.on('auth', () => { order.push('auth') })
        },
      }))
      await runtime.ready()
      // The auth phase is the admission boundary; it runs before the scope exists.
      await runtime.admit({
        requestId: 'req-1',
        headers: {},
        clientAddress: '127.0.0.1',
        trusted: true,
        listener: 'data',
      })
      const principal = { tenant: 'acme', principalId: 'tester', roles: [] }
      const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
      await runtime.run(handle.scope, {
        requestId: 'req-1',
        model: 'mock-chat',
        messages: [],
        stream: false,
        metadata: new Map(),
      })
      process.stdout.write(JSON.stringify(order))
    `)

    expect(JSON.parse(output)).toEqual(['auth', 'audit'])
  })

  it('shares one Cordis instance between the scope primitive and the gateway', () => {
    const output = runNode(`
      import { Context } from '@aifudogs/cordis'
      import { scopeOf } from '@deepseek-ai/dsh-scope'
      import { createRequestScope, requestEventTarget } from '@aifudogs/gateway-plugin'

      const ctx = new Context()
      const principal = { tenant: 'acme', principalId: 'tester', roles: [] }
      const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
      const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })
      const seen = []
      first.ctx.on('gateway/probe', () => { seen.push('first') })
      second.ctx.on('gateway/probe', () => { seen.push('second') })
      ctx.emit(requestEventTarget(ctx, first), 'gateway/probe')
      process.stdout.write(JSON.stringify({ seen, tagged: scopeOf(first.ctx) !== undefined }))
    `)

    expect(JSON.parse(output)).toEqual({ seen: ['first'], tagged: true })
  })
})
