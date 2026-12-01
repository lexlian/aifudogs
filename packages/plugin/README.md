# @aifudogs/gateway-plugin

The Cordis runtime adapter: phase layer, failure policy, **admission**, request
scope, typed request facts, state boundary, chunk hook, emit guard, config
bundles, and Tier 2 marshalling.

Part of the [aifudogs](../../README.md) workspace. The composition story is
§3.1 of [`docs/architecture.md`](../../docs/architecture.md).

## Use

```ts
import {
  GatewayRuntime,
  createRequestScope,
  definePlugin,
} from '@aifudogs/gateway-plugin'

const runtime = new GatewayRuntime(ctx)

runtime.use(definePlugin({
  name: 'identity.example',
  phase: 'auth',                      // the admission boundary
  apply(_ctx, hooks) {
    hooks.on('auth', (admission) => {
      admission.assign({ tenant: 'acme', principalId: 'user-1', roles: [] })
    })
  },
}))

// Admission runs the auth plugins; the scope is minted from the result.
const outcome = await runtime.admit({
  requestId: 'req-1',
  headers: {},                        // transport facts only — never the body
  clientAddress: '127.0.0.1',
  trusted: true,
  listener: 'data',
})
if (!outcome.ok) throw new Error(outcome.reason)   // unauthenticated | unavailable

const handle = await createRequestScope(ctx, {
  requestId: 'req-1',
  tenant: outcome.tenant,
  principal: outcome.principal,
  carry: outcome.state,
})
await runtime.run(handle.scope, request)            // auth is not part of a run
```

## The two entry points

| Entry point | Phases | When |
|---|---|---|
| `runtime.admit(input)` | `auth` (and only `auth`) | **Before** the request scope exists. Returns the principal or the reason there is none. A refusal mints no Cordis fiber |
| `runtime.run(scope, request, phases?)` | every phase except `auth` | After the scope exists. Naming `auth` is an error, not a silent skip |

`RequestScope.principal` and `.tenant` are required and immutable: the invariant
graph already says `auth` precedes `authorize`/`budget`/`route`, so the type says
it too.

## The phases

`request → auth → authorize → egressGuard → budget → compress → cacheLookup →
route → upstream → streamChunk → complete → audit`

`authorize` sits between `auth` and `budget` so a refused request never reserves
budget; the egress guard sits between `authorize` and `budget` so a blocked
request reserves nothing. `auth` is the only phase that runs outside a scope.
`compress` was retired (D63, R2-b) and then restored as the C1 stage-1 producer
(the `compression` package, D-C05-8); `cachePrefix` was retired (D-C1). The
canonical table is `src/phase.ts:23-41`.

## Typed request facts

A phase's contribution reaches the next one through the request, the scope, or a
typed fact (`src/facts.ts`): `CacheFacts`, `ToolCallFacts`, `GuardrailFacts`, and
the policy model filter. Producers and consumers never import each other's
package.

## The public SDK

Third-party plugin authors import the curated `./sdk` subpath, not the runtime
internals:

```ts
import { definePlugin, runPlugin } from '@aifudogs/gateway-plugin/sdk'
```

`runPlugin` executes a plugin through the real `GatewayRuntime` — phase
ordering, failure policy and the chunk waterfall — so a plugin can be tested
before it is installed. The subpath exports only `definePlugin`, the hook and
chunk types, the abort helpers, `PHASES`, the config-schema helper and the
runner; it deliberately does not re-export `Context`, the state service, the
marshalling boundary or admission internals.

The built declaration is snapshot-tested: `sdk-surface.md` is generated from
`lib/sdk.d.ts` by `pnpm run gen:sdk-surface`, and `verify:sdk-surface` fails on
an unreviewed API change.

## Tests

```bash
pnpm test packages/plugin/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
