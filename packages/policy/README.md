# @aifudogs/gateway-policy

RBAC and ABAC authorization, the resource-resolution discipline, and the
policy bundle compiler.

| Concern | Module |
|---|---|
| The authorization contract — subjects, actions, resources, decisions | `src/types.ts` |
| The in-house RBAC evaluator (deny by default) | `src/rbac.ts` |
| The Casbin-backed adapter behind the same interface | `src/rbac-casbin.ts` |
| The ABAC rule set — department, model, time, data class, application | `src/abac.ts` |
| Resource resolution before any lookup | `src/resources.ts` |
| Compiling the rules into the signed policy bundle | `src/compile.ts` |
| Evaluating a bundle in the data plane, with no control-plane round trip | `src/evaluate.ts` |

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
```

## Tests

```bash
pnpm test packages/policy/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
