# @aifudogs/gateway-identity

Argon2id virtual keys with rotation and revocation, the principal chain over a local org tree, five credential families, and the local-file identity mode.

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { VirtualKeyStore, LocalIdentity } from '@aifudogs/gateway-identity'
```

## Tests

```bash
pnpm test packages/identity/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
