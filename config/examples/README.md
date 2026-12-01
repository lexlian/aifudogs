# Example gateway configurations

Three sanitized, bundle-mode deployments — `dev`, `test` and `prod` — for use
as a starting point. Each directory holds a `gateway.config.yaml` and the
`registry.yaml` it names through `modelRegistry.seed`; the registry is resolved
beside the config file, so the pair travels together.

These files are **templates, not a deployment**. They intentionally contain no
provider credential, no private model id and no key material:

- providers use the reserved `example.com` / `*.example.com` hosts;
- credentials are environment-variable names (`EXAMPLE_OPENAI_API_KEY`,
  `EXAMPLE_PRIMARY_API_KEY`, `EXAMPLE_SECONDARY_API_KEY`);
- models use `example-chat`, `example-chat-fast` and `example-embed`;
- the Ed25519 trust roots are generated locally under `config/examples/keys/`
  (covered by the repository's `*.pem` ignore rule).

| | dev | test | prod |
| --- | --- | --- | --- |
| Config | [`dev/gateway.config.yaml`](dev/gateway.config.yaml) | [`test/gateway.config.yaml`](test/gateway.config.yaml) | [`prod/gateway.config.yaml`](prod/gateway.config.yaml) |
| Registry | [`dev/registry.yaml`](dev/registry.yaml) | [`test/registry.yaml`](test/registry.yaml) | [`prod/registry.yaml`](prod/registry.yaml) |
| `deployEnv` | `dev` | `test` | `prod` |
| Data-plane port | 8080 | 8081 | 8082 |
| Control-plane port | 9080 | 9081 | 9082 |
| `dataDir` | `./data/examples/dev` | `./data/examples/test` | `./data/examples/prod` |
| Publishing | auto-publish (`strictVersionMode: false`) | staged draft (`true`) | staged draft (`true`, locked) |
| Approvals | `single` | `single` | `two` |
| Providers | one placeholder | one placeholder | primary + secondary failover |

## 1. Generate the trust roots

`serve` needs an Ed25519 config-bundle signer (and its pinned public half) plus
a separate audit keypair. The script below is idempotent: an existing private
key is reused and its public half is re-derived. Run it from the repository
root.

```bash
umask 077
for env in dev test prod; do
  dir="config/examples/keys/$env"
  mkdir -p "$dir"
  for domain in config-bundle audit; do
    if [ ! -e "$dir/$domain-signing.pem" ]; then
      openssl genpkey -algorithm ed25519 -out "$dir/$domain-signing.pem"
    fi
    openssl pkey -in "$dir/$domain-signing.pem" -pubout -out "$dir/$domain-public.pem"
    chmod 600 "$dir/$domain-signing.pem"
  done
done
```

The private halves are deployment material. Never commit them; the repository
ignores `*.pem`.

## 2. Replace the placeholders

At minimum, edit the registry you intend to use:

1. Set each provider's `baseUrl` to your OpenAI-compatible endpoint.
2. Set each `credentialRef` to the environment variable that holds the key.
3. Set each target's `model` to the provider's own model id.
4. Adjust `pricing` to your provider's rates. A model with no rate is
   **unpriced**, not free.

The `canonicalId` is the reporting identity (`vendor/model`) and is never
callable. The callable addresses are `<provider>/<model>` and the virtual-model
ids (`v_chat`, `v_embed`).

## 3. Run a deployment

From the repository root:

```bash
export AIFUDOGS_CONTROL_ADMIN_KEY="<admin credential>"
export EXAMPLE_OPENAI_API_KEY="<provider key>"

# dev
node packages/cli/bin/aifudogs.mjs \
  serve --config config/examples/dev/gateway.config.yaml

# test (separate shell, same exports)
node packages/cli/bin/aifudogs.mjs \
  serve --config config/examples/test/gateway.config.yaml

# prod (also export the primary/secondary keys the prod registry names)
node packages/cli/bin/aifudogs.mjs \
  serve --config config/examples/prod/gateway.config.yaml
```

`AIFUDOGS_CONTROL_ADMIN_KEY` authenticates the embedded control plane and the
data plane's bundle client. If it is unset, `serve` prints a one-time bootstrap
token. The data plane has no `apiKeys` block: client keys are issued in the
console (**Keys → Issue key**) and delivered inside the signed bundle.

`dataDir` is relative to the **current working directory**, not to the config
file. Run the CLI from the repository root, or the state lands somewhere else.

## 4. Validate without starting

`config check` parses the six-key document; `registry validate` checks the
providers, models and virtual models without contacting an upstream.

```bash
for env in dev test prod; do
  node packages/cli/bin/aifudogs.mjs \
    config check --config "config/examples/$env/gateway.config.yaml"
  node packages/cli/bin/aifudogs.mjs \
    registry validate --registry "config/examples/$env/registry.yaml" --json
done
```

## Environment differences

- **dev** is loopback-only and may generate a bundle signer; console mutations
  auto-publish.
- **test** is a staging shape: loopback, strict version mode, one approval.
- **prod** binds `0.0.0.0`, requires an existing signer, locks
  `strictVersionMode: true`, and requires two distinct approvers for an
  activation. Change `host` to your real listener address before deploying.

The full bundle-mode contract is in
[this directory's own key-generation and deployment notes](#1-generate-the-trust-roots).
