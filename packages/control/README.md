# @aifudogs/gateway-control

The control plane: the org tree, cost centres, delegated administration, the
tenant-scoped store, the admin API, and the admin audit index.

| Concern | Module |
|---|---|
| The org tree, the cost-centre entity, the delegation rules | `src/org.ts` |
| The tenant-scoped store over a SQL seam | `src/store.ts` |
| The named SQL statements (authored `.sql`, generated module) | `src/sql/*.sql`, `src/sql/render.ts`, `src/sql/generated.ts` |
| The admin API surface, RBAC on every route | `src/api.ts` |
| The admin SSO round trip | `src/oidc.ts` |
| The delegated-admin audit trail | `src/audit.ts` |
| The nightly invoice reconciliation and its price-write hold | `src/reconcile.ts` |
| The control plane's own HTTP server | `src/server.ts` |

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { ControlPlaneStore, createControlPlaneApi } from '@aifudogs/gateway-control'
```

## SQL statements

The queries are authored in `src/sql/{schema,org,budget,identity,ledger}.sql`;
`src/store.ts` names them through `this.sql()`. Regenerate the checked module
after a `.sql` edit:

```bash
pnpm run gen:sql        # writes src/sql/generated.ts
pnpm run verify:sql     # fails on drift (part of verify:all)
```

## Tests

```bash
pnpm test packages/control/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
