# Using the CLI and the Test Client

How to operate the aifudogs LLM gateway from the command line — start the data
plane, issue virtual keys, configure the registry and drive a running gateway.

**Scope:** how to start a gateway with the TypeScript CLI, create a key, and
drive the running gateway with `scripts/test-client.mjs`.

There is one `aifudogs` entry point:

| Entry point | When to use |
|---|---|
| `packages/cli/bin/aifudogs.mjs` | the product CLI — real data plane, identity, ledger, console |

The dependency-free `.mjs` data plane has no CLI of its own. Its 15-check gate
runs in-process under `pnpm run smoke`; the test client is for a running
gateway started by the product CLI.

---

## 1. Build once

```bash
pnpm install
pnpm run build            # emits lib/ for every package
pnpm run build:native     # optional: the N-API SSE binding
```

The CLI shim (`bin/aifudogs.mjs`) imports `lib/main.js`, so `pnpm run build` is
required before `serve`. `version` and `config check` still work from source
via `node packages/cli/src/main.ts …`.

---

## 2. Start the gateway

### 2.1 Quickstart with the mock provider

```bash
mkdir -p /tmp/aifudogs-demo/config && cd /tmp/aifudogs-demo

cat > config/gateway.config.yaml <<'EOF'
bootstrap:
  version: 0.0.1
  deployEnv: dev
  instanceId: local-demo
  host: 127.0.0.1
  port: 8080
  dataDir: ./data
  # There is no anonymous mode: a loopback deployment names a development key.
  apiKeys:
    - key: sk-gw-dev-local
      tenant: dev
      principalId: developer
      virtualModels:
        - v_chat
      operations:
        - chat:complete
        - models:list
deploymentConfig:
  maxAttempts: 3
accessPolicy:
  authority: control-db
  org: dev
modelRegistry:
  authority: control-db
  seed: registry.yaml
priceCatalog:
  authority: report
EOF

cat > config/registry.yaml <<'EOF'
version: 1
providers:
  - id: mock
    protocol: openai
models:
  - id: mock-chat
    canonicalId: mock/chat
    capabilities: [chat]
    tiers: [balanced]
    pricing:
      inputPer1k: 0.00015
      outputPer1k: 0.0006
    targets:
      - provider: mock
        weight: 1
virtualModels:
  - id: v_chat
    models:
      - model: mock-chat
EOF

node /path/to/aifudogs/packages/cli/bin/aifudogs.mjs serve
```

Two files, one owner each: the deployment is `config/gateway.config.yaml`, the
models are `config/registry.yaml` **beside it** — the registry is read from the
directory the config file lives in, not from the working directory. A model is
defined **only** in the registry, so the deployment config never carries
`models[]`. `--registry PATH` names a registry somewhere else; a relative path
resolves against the working directory, exactly like `--config`. When `serve`
runs both planes, that one path feeds the data plane and the embedded control
plane, so their registry is never two different files.

The deployment config is the **strict six-key document**: `bootstrap` (the
node-local facts), `deploymentConfig` (the managed policy), `accessPolicy` (the
one tenant), `budget`, `modelRegistry` and `priceCatalog`. A flat key such as
`host:` at the top level is a startup failure, not a deprecation — the loader
names the section it belongs to.

The YAML blocks in this guide that show only **part** of the document carry a
`# deployment-config fragment: <section>` marker: the keys shown belong under
that section. `scripts/verify-doc-surfaces.ts` checks every config block
against the schema the CLI reads.

The banner lists the endpoints:

```
aifudogs gateway on http://127.0.0.1:8080
  models       http://127.0.0.1:8080/v1/models
  chat         http://127.0.0.1:8080/v1/chat/completions
  messages     http://127.0.0.1:8080/v1/messages
  health       http://127.0.0.1:8080/healthz
  readiness    http://127.0.0.1:8080/readyz
aifudogs control plane on http://127.0.0.1:9080
  console      http://127.0.0.1:9080/console  (admin console)
  admin token  <64 hex characters>
  (shown once — store it now)
  identity     development key (apiKeys, loopback only)
  ledger       /tmp/aifudogs-demo/data/usage.jsonl
```

`serve` starts both planes by default (§2.1), so the control-plane block is
part of the same banner; with `--only data-plane` only the gateway lines print,
and a configured `adminToken` prints `configured (...)` instead of a generated
value. The `identity` line names whichever credential family the run has:
`development key (apiKeys, loopback only)`, the `identityFile` path, or
`control plane (signed bundle)` when neither is configured.

`--host`, `--port`, and `--config` override the config; `--registry PATH`
overrides the registry location (default `registry.yaml` beside the config).
The config path defaults to `config/gateway.config.yaml` in the **current
working directory** — the same path the committed deployment uses — and to the
**packaged** deployment the installed package carries when the working
directory has none: `<pkg>/config/gateway.config.yaml`, resolved relative to
the installed bundle exactly as `../console/` is. That is what makes
`npm install -g aifudogs && aifudogs serve` boot instead of refusing for want
of an identity. A `--config` path is read exactly as named — a missing named
file stays a missing file, never a fallback. A missing file uses the built-in
defaults (port 8080, `data/` state), and because **there is no anonymous mode**
(D31) those defaults carry no credential family: a gateway with no
`identityFile`, `federated` or `apiKeys` refuses to start. YAML is a hard cut: a
JSON config file is refused rather than parsed a second way.

`admin` is `serve` plus one convenience: it opens the control-plane console in
the platform browser. `--no-open` keeps the URL in the log instead, and a
headless host gets a warning, not an error:

```bash
node packages/cli/bin/aifudogs.mjs admin --port 8080
node packages/cli/bin/aifudogs.mjs admin --no-open
```

`serve` (and `admin`) starts **both** planes by default: the control plane on
`controlPlane.host:port` (default `127.0.0.1:9080`), then the data plane wired
to it. `--only data-plane` is the data plane alone (the old behaviour), and
`--only control-plane` is the control plane alone (the same path as
`control serve`). A deployment that names a *different* remote control plane in
the `budget` section's `url` or `usageShip.url` is refused at startup rather
than run against two truths.

### 2.2 Configuration fields

The names below are **section-qualified**: the six-key document puts a
node-local fact under `bootstrap` and a managed one under `deploymentConfig`. A
flat name (`host:`, not `bootstrap.host:`) is a startup failure, not a
deprecation — the loader names the section the field belongs to.

| Field | Default | Meaning |
|---|---|---|
| `bootstrap.deployEnv` | `prod` | deployment environment `dev` / `test` / `prod`; closed-enum startup guard, echoed in the admin settings response, the console Settings screen and the colour-coded top-bar indicator. Only `dev` is planned to auto-sign a config bundle on restart (target: the unified config bundle design) |
| `bootstrap.host` | `127.0.0.1` | listen host (`0.0.0.0` in a container) |
| `bootstrap.port` | `8080` | listen port |
| `bootstrap.dataDir` | `data` | state directory, relative to the CWD |
| `bootstrap.ledger` | `<dataDir>/usage.jsonl` | append-only usage ledger |
| `bootstrap.identityFile` | unset | local identity document (virtual keys, federated verifiers) |
| `bootstrap.apiKeys` | unset | plaintext development keys; loopback listeners only, mutually exclusive with `identityFile` |
| `bootstrap.federated` | unset | the federated families the data plane accepts: `oidc`/`serviceAccount` (`issuer`, `audience`, `jwksUri`, optional `clockToleranceSec`, `cooldownMs`, `mapping`) and per-family **entitlement rules** (`entitlements`) — see below |
| `bootstrap.identity.workload` | off | the mTLS/SPIFFE family: `mtls`, `trustDomain`, and a `directory[]` of verified ids, each naming the principal, org path, and its `models`/`virtualModels`/`operations` (`groups` is the one-release alias) |
| `AIFUDOGS_ADMIN_KEY` | unset | the data-plane admin API key. The strict six-key schema has no `consoleKey` field, so the environment variable is its only home |
| `deploymentConfig.pricing` | unset | the static price-card window: `validFrom` and the optional `serviceTier` / `contractDiscount` / `tenantDiscount`. Per-model rates live in `registry.yaml`, and the card's version is its registry generation (`registry@<generation>`). The signed gateway bundle carries its own `version`/`generation` |
| `deploymentConfig.egress` | deny private | the upstream SSRF policy: `allowlist` (hosts/CIDRs) and `allowPrivate` (opt in to RFC1918/link-local upstreams, for a local model server) |
| `bootstrap.state` | memory | shared state for a multi-instance data plane: `redis.url` (and optional `prefix`); a configured Redis that cannot be reached is a startup failure, never a silent fallback to memory |
| `deploymentConfig.policy` | off | the bundle the data plane enforces. **Target:** policy arrives only as the `accessPolicy` section of the signed `GatewayConfigBundle`; the legacy `signerSecret`/`signerSecretEnv` and `remote` channels are removed with HMAC. **Before the six-key cut:** `bundle` + a signer secret, or `remote` (`url`, `token`/`tokenEnv`, `failOpenTenants`, `cache`). **Posture:** a network listener with no signed source **refuses to start**; a loopback listener runs unpoliced; `mode: "off"` is the explicit opt-out on any listener |
| `deploymentConfig.retry` | enabled, shipped defaults | D67: `enabled`, `attempts` (applied to every retry class), `classes` (`rate-limited` / `local-loading` / `timeout`, each with `attempts`, `initialDelayMs`, `maxDelayMs`, `jitterRatio`), `totalTimeoutMs` (default 30 000), `maxRetryAfterMs` (default 30 000) |
| `deploymentConfig.audit` | enabled, `metadata_only` | the chain: `enabled`, `mode` (`metadata_only` / `full_payload`), and `path` (default `<dataDir>/audit.jsonl`); `checkpoint` (D58): `chainId`, `ledgerId`, `anchors` (default `<dataDir>/audit.anchors.jsonl`), `signingKey` (an Ed25519 PKCS#8 PEM) or the explicit `unsigned: true`, `kid`, `everyRecords` (default 1000), `intervalSec` (default 0, off); `export`: `driver` (`ndjson` / `splunk` / `elastic` / `loki` / `kafka`) plus that driver's settings, `batchSize` (default 200), `intervalMs` (default 0, off). A schema-valid cadence below 100 records per anchor (or under 1 s) is accepted, but `config check` and `serve` warn with the measured ceiling: at ~2.7k records/s a 5-record cadence dropped 59,605 audit records and 20,206 ledger rows in 30 s |
| `budget` | off | budget enforcement. **Target:** the `budget` section of the signed bundle; the org comes from `accessPolicy.org` and there is no `signerSecret` or `orgs` list. **Before the six-key cut:** `source` (`control-db` or `http`), `database` / `url` + `token`, a signer secret, `cachePath` (default `<dataDir>/budgets.snapshot.json`), `orgs`, and `maxOutputTokens` (the output ceiling the pre-flight estimate assumes when the request names no `max_tokens`, default 1024). `cachePath` is now **refused**: the snapshot cache is gone with the HMAC signing domain |
| `bootstrap.usageShip` / `deploymentConfig.usageShip` | off | the control-plane pipe: `url` (the control API base, including `/admin/api`), `token` (or `tokenEnv`), `batchSize` (default 200), and `maxBuffered` (default 10,000). The section is split: `deploymentConfig` carries the switch and bounds, `bootstrap` carries the transport, and a node that runs the embedded control plane derives `url`/`token` from it (`serve`, and `doctor`'s `spend-data` row) |
| `deploymentConfig.observability` | off | `spans` (`enabled`, `path` — default `<dataDir>/spans.jsonl`) and `alerts` (`enabled`, `intervalSec` — default 60). Metrics are always served at `/metrics` |
| `bootstrap.controlPlane` | started by `serve` | the control plane `serve` starts and the data plane reports to: `host`, `port`, `database`, `adminToken` (or `AIFUDOGS_CONTROL_ADMIN_KEY`), `login` (`principal`, `credential` — a `${ENV_NAME}` reference is resolved at startup; the loopback console sign-in pair, separate from the API admin token), `config` (`signingKey`, `kid`, `approvals`, and the verification pins `publicKeys` — the only pin home in the target; `gatewayBundle` inherits them), `console` (the built SPA directory, or `AIFUDOGS_CONSOLE_DIR`), `oidc`, and `audit` (`chains: [{ id, ledger, anchors }]`, `defaultChainId`, `keyring`) — without `audit.chains` the verify route answers `501 not_configured`. `signingSecret` and `registry` are removed in the target: no HMAC and no registry signer. `serve --only data-plane` runs without it. |
| `bootstrap.registryRemote` | off | retired in the target: the bundle's `modelRegistry` section replaces it. **Before the six-key cut:** follow a control-plane registry generation instead of the local `registry.yaml`: `url`, `token`/`tokenEnv`, `publicKey` (the pinned SPKI Ed25519 PEM path), `kid`, and optional `timeoutMs`. `/readyz` reports its generation and last rejection |
| `bootstrap.upstream` | unset | transitional shorthand for one OpenAI-compatible upstream. A registry provider/target is the supported form; the shorthand registers a `local` provider and one model |

The policy, budget, registry and price surfaces in this table describe **today's**
signed artifacts. The target is one signed `GatewayConfigBundle` with five
sections, one Ed25519 trust root and one SSE stream, plus the strict six-key
gateway file (`bootstrap` and the five sections) — see the unified config
bundle design and the six-key gateway config design.
Registry generations are unsigned authoring data in that target; the envelope is
the only distributed signature.

A model's `pricing` block in `registry.yaml` is USD per **1,000** tokens; the
accounting rate card is per million, so the composition root multiplies by
1,000. A model with rates is priced at the `complete` phase and its ledger row
carries `costMicros` and the card's version; a model without rates is left
unpriced rather than guessed. The committed registry prices `mock-chat`, so a
local conversation produces a costed row.

A custom `dataDir` owns its ledger path. `config dump` shows the merged
deployment config with secrets redacted.

**Federated entitlement (`federated.*.entitlements`, `identity.workload.directory`).**
An OIDC or service-account caller owns no virtual-key record, so the data plane
has no model set to consult; a claim rule supplies one. The union of every rule
whose claim carries one of its values becomes the caller's `models` / `virtualModels` /
`operations`, and no matching rule means no grant — the call is refused
`403 no_covering_grant`, never defaulted.

```yaml
# deployment-config fragment: bootstrap
federated:
  oidc:
    issuer: https://idp.example.com
    audience: https://gateway.example.com
    jwksUri: https://idp.example.com/.well-known/jwks.json
    mapping: { orgId: org }
    entitlements:
      - claim: groups                  # a claim the verifier exposes
        values: [llm-users]            # case-sensitive, exact
        virtualModels: [v_chat]
        operations: [chat:complete, models:list]
      - claim: groups
        values: [llm-embed]
        models: [openai/text-embedding-3-small]   # <provider>/<model> only
        operations: [embeddings:create]
  serviceAccount:
    issuer: https://idp.example.com
    audience: https://gateway.example.com
    jwksUri: https://idp.example.com/.well-known/jwks.json
    entitlements:
      - claim: scope
        values: [batch-writer]
        virtualModels: [v_chat]
        operations: [chat:complete]
```

`operations: [All]` grants the whole model-supported operation set **and**
discovery (`models:list`), so a client can ask `/v1/models` before it asks for
a completion. It may ride beside a gateway-owned operation it does not imply
(`files:*`, `batches:*`, `fine_tuning:*`); naming an operation it already
implies — a model operation or `models:list` — is a startup error, because the
list would have two readings. Unknown
rule fields, a bare model id, a virtual-model id outside the segment grammar, and
an operation outside the vocabulary are startup failures naming the family, the rule index and the
field. The two families' rules are evaluated separately, so a grant declared for
a service account never reaches an OIDC caller. A workload has no claim set: its
`identity.workload.directory[]` entry names `models`, `virtualModels` and
`operations` directly, validated by the same grammar:

```yaml
# deployment-config fragment: bootstrap
identity:
  workload:
    mtls: true
    trustDomain: acme
    directory:
      - spiffeId: spiffe://acme/ns/ci/sa/deploy
        principalId: ci-deploy
        orgId: acme
        path: acme/platform
        virtualModels: [v_chat]
        operations: [chat:complete]
```

A rule or entry is a **live** reference: a virtual model the registry generation
does not declare contributes no pair, so the call fails closed `403
no_covering_grant` (the dead reference appears in `details.droppedRefs`).

**The policy posture (D66).** A listener on anything other than `127.0.0.1` /
`::1` / `localhost` must name a `bootstrap.gatewayBundle`; without one `serve`
fails at the `policy` stage instead of serving unprotected. On loopback the
gateway starts unpoliced and prints a structured `policy: unpoliced` line; the
status snapshot's `policy.posture` says the same thing. `policy.mode: "off"` is
the deliberate opt-out for a network listener.

**The 429 policy (D67/D72/D73).** A `429` retries the same candidate with the
provider's `Retry-After` honoured, up to `retry.attempts` and the
`retry.totalTimeoutMs` wall-clock cap, and **cools** that target so the next
request skips it until the window expires. It fails over only when no healthy
alternative remains. A lone candidate is never cooled, because benching the only
route turns a provider's 429 into an outage. `local-loading` (a model warm-up)
and `timeout` have their own retry classes; `server`/`transport` remain failover
classes. Disable the retry path with `retry: { enabled: false }`.

### 2.3 Create a key (auth on)

```bash
node packages/cli/bin/aifudogs.mjs \
  keys create \
  --identity ./data/identity.json \
  --org acme --department eng --team platform \
  --project gateway --application api \
  --name local-dev
```

The plaintext (`sk-gw-live-…`) is printed **once**; only an Argon2id digest is
stored. Point the server at the same document:

```yaml
# deployment-config fragment: bootstrap
identityFile: ./data/identity.json
```

The org path renders the organization id as its first segment — there is no
leading `org` level and no kind segment: `default`, `default/eng`,
`default/eng/platform`. A path is `<orgId>` followed by node ids, and every id
must name a node the identity document's tree contains.

Restart `serve`. Every data-plane route now requires
`Authorization: Bearer sk-gw-…` or `X-Api-Key: sk-gw-…`; missing or invalid
credentials return a generic 401. The org path in the key must exist in the
identity document's tree (the `keys create` flags add it).

The identity document is the **legacy** store: it predates the entitlement
model, so its CLI writer refuses the entitlement axes and a key it writes
carries none. A key that may call a model comes from the control-plane store
(§3.1), which is what `keys create` writes when `--identity` is absent.

**There is no anonymous mode (D31).** A gateway with no credential family —
no `identityFile`, no `apiKeys`, no federated provider and no control-plane key
store (a `--only data-plane` deployment) — refuses to start, in every
environment. That is deliberate: the gateway is an enterprise network edge, not
a local-trust host.

### 2.3b A development key

For a loopback-only development instance, skip the key store and put a
readable key in the config:

```yaml
# deployment-config fragment: bootstrap
host: 127.0.0.1
apiKeys:
  - key: sk-gw-dev-local
    tenant: dev
    principalId: developer
    virtualModels:
      - v_chat
```

The key's `virtualModels` list and the registry's `virtualModels[]` must name
the same id: a key that names a virtual model the registry does not declare is
refused with `503 no_entitlement_generation`. The committed
`config/gateway.config.yaml` and `config/registry.yaml` name `v_chat` on both
sides, so a fresh checkout can use this path as it stands:

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-gw-dev-local' \
  -H 'content-type: application/json' \
  -d '{"model":"v_chat","messages":[{"role":"user","content":"hi"}]}'
```

A key that holds `v_chat` may not call `mock/mock-chat` directly: the virtual
model is the contract, and the direct address is a different entitlement. Ask
for the address the key lists in `/v1/models`.

`apiKeys` is refused on a non-loopback `host`, and refused together with
`identityFile`: two credential families racing to assign the principal is a
misconfiguration, not a fallback chain. For anything beyond a local instance,
use the identity document (2.3) or a federated provider (2.3a).

Key lifecycle:

```bash
aifudogs keys list   --identity ./data/identity.json
aifudogs keys rotate --identity ./data/identity.json --id <keyId> --overlap-ms 60000
aifudogs keys revoke --identity ./data/identity.json --id <keyId>
```

Rotation keeps the previous secret valid for the overlap window. A running
server reloads the identity document when its mtime changes, so create,
rotate, and revoke take effect on the next request without a restart.

### 2.4 Console

The data plane serves **no browser surface**. Its read-only status dashboard at
`/console` was removed (2026-11-26); only the authenticated admin API that fed
it remains:

```
GET /admin/api/status          (Authorization: Bearer <consoleKey>)
GET /admin/api/events          (Authorization: Bearer <consoleKey>, text/event-stream)
```

The console key is `AIFUDOGS_ADMIN_KEY` (the only home it has in the strict
six-key schema). It is sent as a bearer header by the CLI and test client; it is
never put in a URL by those clients.

The admin console is the SPA the **control plane** serves at
`http://127.0.0.1:9080/console`; it uses the HttpOnly session cookie described
in the console app's session handling. `serve` starts both planes by default, so that URL is
printed; with `--only data-plane` there is no browser console at all.

The console's **Keys** screen manages the control plane's `virtual_key` store,
and since the entitlement change `aifudogs keys create` writes **the same store**
(`<dataDir>/control.sqlite`) so a CLI-issued key is validated against the same
registry catalogue as a console-issued one. `--identity <path>` selects the
legacy local identity document instead. Use one family: a data plane with
`identityFile` or `apiKeys` ignores the signed bundle, while a data plane with
neither takes the console-issued keys from it. The
Issue-key dialog's **Org path** select binds the key to a tree node (the
control API's `POST /admin/api/admin/keys` takes the same `path` field).

The admin API still accepts `Authorization: Bearer <consoleKey>` for the CLI
and test client. The `?key=` query form remains only for non-browser clients
that cannot set a header.

Without a console key, the admin API is open — use that only on a loopback-bound
development instance.

The control plane's SPA directory is `controlPlane.console` /
`AIFUDOGS_CONSOLE_DIR`. The data-plane has no static assets to configure: the
status page's former `AIFUDOGS_STATUS_DIR` is gone with it.

The Overview's request-path **gate line** is tuned under `console.gates`
(D-C10-8). The four knobs reach the SPA through
`GET /admin/api/admin/settings`; `windowSeconds` also sizes the rolling window
the data plane reports:

```yaml
# deployment-config fragment: deploymentConfig
console:
  gates:
    windowSeconds: 300     # the rolling window the rate and verdict use
    basis: fault           # fault (health) | refusal (business)
    thresholds:            # inclusive upper bounds, in percent
      healthyMax: 0.1
      watchMax: 1
    minSamples: 2          # testing default; raise it in production
```

A window with fewer than `minSamples` entries is grey and annotated `n=…`,
never coloured; `cacheLookup` shows the provider-cache hit rate instead of a
pass rate.

### 2.5 A real upstream (oMLX, OpenAI, vLLM, …)

```yaml
# deployment-config
bootstrap:
  version: 0.0.1
  deployEnv: dev
  instanceId: local-omlx
  host: 127.0.0.1
  port: 8080
  dataDir: ./data
  identityFile: ./data/identity.json
deploymentConfig:
  maxAttempts: 3
  egress:
    allowPrivate: true
accessPolicy:
  authority: control-db
  org: dev
modelRegistry:
  authority: control-db
  seed: registry.yaml
priceCatalog:
  authority: report
```

and a provider plus target in `registry.yaml`, **beside the config file**:

```yaml
version: 1
providers:
  - id: omlx
    protocol: openai
    baseUrl: http://127.0.0.1:8000/v1
    credentialRef: OMLX_API_KEY
    region: local
models:
  - id: local-chat
    canonicalId: omlx/chat
    capabilities: [chat]
    tiers: [balanced]
    targets:
      - provider: omlx
        model: gemma-4-e4b-it-4bit
        weight: 1
```

```bash
OMLX_API_KEY=omlx_apikey \
  node packages/cli/bin/aifudogs.mjs serve --config config/gateway.config.yaml
```

`credentialRef` names an environment variable; the secret is resolved at
dispatch and sent as a header, never placed in the request body or a log. A
local upstream with no credential simply omits `credentialRef`, and then no
authorization header is sent. `egress.allowPrivate: true` is the explicit opt-in
for a private or loopback upstream; without it the SSRF policy refuses the dial.

Each model's `targets[]` decides its own endpoint: two models on two providers
reach two different upstreams in one process, and a model with two targets can
fail over between them.

### 2.6 Operations

| Endpoint | Purpose |
|---|---|
| `/healthz` | liveness; always 200 while the process runs |
| `/readyz` | readiness; 503 while draining or a check fails |
| `POST /drain` | stop taking new traffic; waits for the in-flight requests (30 s grace) |
| `/metrics` | Prometheus counters (requests, errors, in-flight, usage, plugin failures) |

Signals: `SIGINT`/`SIGTERM` drain, flush the buffered ledger, and exit.
Each served request writes one JSON access-log line to stdout with its
per-phase latency rows. The ledger writer batches off the request path, so a
row can appear a fraction of a second after the response.

### 2.7 Single-file build and container

```bash
pnpm run build:standalone
./dist/aifudogs serve --config config/gateway.config.yaml
```

```bash
docker build -t aifudogs/gateway:0.0.2 .
docker run --rm -p 8080:8080 -p 9080:9080 aifudogs/gateway:0.0.2
```

No image is published to a registry — the tag is built locally by the first
command, so `docker pull aifudogs/gateway:0.0.2` fails.

The entrypoint fills both listen addresses with the container's concrete IP —
the webserver refuses wildcard binds — generates a demo identity on first boot
and prints its key once. The key is also written to `/app/data/demo-key`. Use it
as a bearer credential and call the `v_chat` virtual model:

```bash
KEY=$(docker exec <container> cat /app/data/demo-key)
curl -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"v_chat","messages":[{"role":"user","content":"hi"}]}' \
  http://127.0.0.1:8080/v1/chat/completions
```

The data plane listens on 8080 and the console on 9080. The shipped deployment
is deliberately unpoliced (`deploymentConfig.policy.mode: off`) and grants only
`v_chat`; it is a smoke test, not a production identity.

For a real deployment, mount a config and identity and name the config through
`AIFUDOGS_CONFIG`. That config owns its listen addresses, registry and
credential family:

```bash
docker run --rm -p 8080:8080 -p 9080:9080 \
  -e AIFUDOGS_CONFIG=/app/gateway.config.yaml \
  -v "$PWD/deployment/gateway.config.yaml:/app/gateway.config.yaml:ro" \
  -v "$PWD/config/registry.yaml:/app/registry.yaml:ro" \
  -v "$PWD/data:/app/data" \
  aifudogs/gateway:0.0.2
```

The config's `identityFile` must name the path **inside** the container
(`/app/data/identity.json`), and its listen hosts must be concrete addresses,
not `0.0.0.0`. The registry is read from `registry.yaml` beside the config, or
from `--registry` after `serve`.

### 2.8 The dependency-free smoke gate (no CLI)

```bash
pnpm run smoke
```

This runs [`tests/integration/prototype-smoke.spec.ts`](../tests/integration/prototype-smoke.spec.ts):
it boots the `.mjs` data plane in-process on an ephemeral port with a temporary
data directory and checks all 15 properties (address grammar, streaming,
auth fail-closed, audit chain, key rotation, drain). The prototype CLI that
used to wrap it was retired on 2026-11-18; the TypeScript CLI is the product.

### 2.9 Policy distribution

Policy is the `accessPolicy` section of the signed `GatewayConfigBundle`. With
`bootstrap.gatewayBundle` configured, the data plane fetches the signed bundle
from the control plane at `/admin/gateway-bundle/stream` and keeps it current. A
delegation committed in the control plane reaches a running data plane without a
restart; a bundle that fails signature verification never installs; the verified
cache is the startup fallback. The JSON bundle is at
`/admin/api/admin/gateway-bundle`.

The separate `policy.remote` channel and the local HMAC bundle were removed with
the six-key schema: `policy.bundle`, `policy.remote`, `policy.signerSecret` and
`policy.signerSecretEnv` are refused at startup, and the `policy` block keeps
only `mode`. A tenant that must pass while no bundle is current is configured in
the bundle's `accessPolicy` section; every other tenant is denied with
`policy_unavailable` rather than admitted.

### 2.9a Usage shipping and chargeback

With `usageShip` configured, the data plane ships every settled ledger row to
the control plane. The JSONL ledger stays the durable copy; a restart replays
it, and the control plane upserts by request id. Once rows are there:

```bash
curl -X POST http://127.0.0.1:9080/admin/api/admin/chargeback/close \
  -H 'authorization: Bearer <admin-token>' -H 'content-type: application/json' \
  -d '{"period":"2026-11","policy":"direct"}'
```

The close returns the immutable statement; `/focus` returns the FOCUS v1.4 CSV,
and `/xlsx` / `/pdf` return base64 downloads. A re-close is a new statement, so
a changed policy never rewrites a closed period.

### 2.9b Budgets

The committed `config/gateway.config.yaml` ships a `budget` section, so
enforcement is **on** in the shipped deployment. The section is a descriptor
only:

```yaml
# deployment-config fragment: budget
authority: control-db
source: control-db
```

The tenant is `accessPolicy.org`; `signerSecret`/`signerSecretEnv` and `orgs` are
removed, and the loader refuses them. Budgets are enforced when the section is
present **and** at least one model has `pricing`; an unpriced model under a hard
limit is refused rather than silently admitted. The control plane owns the rows.

**Bootstrap — one command.** Declare the rows in `budgets.yaml`:

```yaml
version: 1
org: dev
tags:
  - id: batch
    name: batch
limits:
  - targetKind: budget_tag
    targetId: batch
    window: daily
    warnMicros: 400000
    hardMicros: 5000000
rateLimits: []
exceptions: []
```

Then, with a running control plane:

```bash
aifudogs control serve --config config/gateway.config.yaml     # in another shell
aifudogs budgets sync --file budgets.yaml --config config/gateway.config.yaml --json
aifudogs serve --config config/gateway.config.yaml             # data plane
```

`budgets sync` converges the file onto the control plane through the existing
admin API (re-running it is a no-op), refuses an empty result, and — in the
target — seeds rows only: there is no signed cache to fetch or write.
`budgets show --json` prints the current generation and counts;
`budgets verify --file <path> --json` checks a snapshot copied to another host.
`--dry-run` prints the convergence plan without writing anything. The admin
console's Budgets screen reads the generation, age and counts from the bundle's
`budget` section.

The equivalent manual route is still available:

```bash
curl -X POST http://127.0.0.1:9080/admin/api/admin/budgets/tags \
  -H 'authorization: Bearer <admin-token>' -H 'content-type: application/json' \
  -d '{"id":"batch","name":"batch"}'
curl -X POST http://127.0.0.1:9080/admin/api/admin/budgets/limits \
  -H 'authorization: Bearer <admin-token>' -H 'content-type: application/json' \
  -d '{"targetKind":"budget_tag","targetId":"batch","window":"daily","warnMicros":400000,"hardMicros":5000000}'
```

Startup needs the `budget` section (AP8), but note the trap: a fresh embedded
control plane publishes a valid *empty* generation-0 section, so the data plane
can bind with budgets registered and nothing enforced. `budgets sync` refuses an
empty seed for exactly this reason. With the default `aifudogs serve` (both
planes in one process) the data plane installs the section from the embedded
control plane — one writer, one API, no competing SQLite connection. A
standalone data plane reads the same section from the bundle stream or a
co-located `control.sqlite`.

Reload **as shipped** is event-driven: `SIGHUP` (`kill -HUP <pid>`) or the control
plane calling `reloadBudgets()` when both planes share a process. There is **no
timer**, and the retired Redis `aifudogs:budget:changed` channel is gone: a
`budgetChannel` option is now a named startup refusal, not an inert one.
**Target:** budgets travel as the `budget` section of the one signed
`GatewayConfigBundle` over SSE — no Redis budget channel, no polling timer. A
key is bound to a budget tag with
`"budgetTag": "batch"` (`aifudogs keys create --budget-tag batch` for a local
identity file); the tag travels on the credential, so changing it needs no
reload.

A deployment declares its budget rows in a `budgets.yaml` and seeds them into
the control DB with `aifudogs budgets sync`; a deployment that declares none is
unbudgeted until it does.

### 2.9c Admin SSO

The control plane signs admins in through any OIDC provider. The claim names are
configuration, so Keycloak and Entra need no code change:

```yaml
# deployment-config fragment: bootstrap
controlPlane:
  port: 9080
  oidc:
    issuerUrl: https://idp.example.com/realms/aifudogs
    clientId: aifudogs-control
    clientSecret: …
    redirectUri: http://127.0.0.1:9080/admin/oidc/callback
    mapping:
      principalId: preferred_username
      orgId: org
```

The sign-in card asks `GET /admin/oidc/status` and shows **Sign in with SSO**
only when this block is present, so an installation without an IdP has no dead
control. The redirect URI must be registered with the IdP exactly as written.

An IdP user also needs console authority. The bootstrap admin holds an admin
grant; every other principal needs a delegation naming the mapped principal id.
Create it with the admin token (or from Organization → User management while
signed in), otherwise the SSO callback succeeds but the console answers
`403 no_covering_grant`:

```bash
curl -X POST http://127.0.0.1:9080/admin/api/admin/delegations \
  -H "authorization: Bearer $AIFUDOGS_CONTROL_ADMIN_KEY" \
  -H 'content-type: application/json' \
  -d '{"id":"dlg_jules","principalId":"jules","capability":"admin"}'
```

The tenant is not a `controlPlane` key any more: `controlPlane.org` is refused
by the loader and the single tenant lives in `accessPolicy.org`.

`mapping` defaults to `{ principalId: sub, orgId: org }`; `scope`
defaults to `openid profile email`. The provider must put the internal
organization id in the `org` claim (Keycloak: an attribute mapper; a hosted
IdP: a custom claim — see the recorded evidence for the second-IdP exercise).

The round trip is two requests plus the IdP's own login:

```bash
curl -X POST http://127.0.0.1:9080/admin/oidc/begin
# open the returned url, sign in, and read the `code`/`state` the IdP appends
curl "http://127.0.0.1:9080/admin/oidc/callback?code=…&state=…"
# → { "token": "sess_…" }; use it as a bearer token
```

The Keycloak half is automated against **26.8.2** with a committed realm
fixture. It skips unless the flag is set, and starts its own container when it
is:

```bash
AIFUDOGS_IDP_E2E=1 pnpm run test:idp
```

On a host without Docker, point it at an unpacked distribution instead; the
suite runs `bin/kc.sh start-dev` directly, with the same realm fixture:

```bash
curl -LO https://github.com/keycloak/keycloak/releases/download/26.8.2/keycloak-26.8.2.zip
unzip -q keycloak-26.8.2.zip -d "$HOME/.cache/aifudogs"
AIFUDOGS_IDP_E2E=1 \
AIFUDOGS_IDP_KEYCLOAK_HOME="$HOME/.cache/aifudogs/keycloak-26.8.2" \
  pnpm run test:idp
```

The distribution needs Java 17+; the suite points Keycloak's H2 database at a
per-run temporary directory, so it never inherits a previous run's realm.

Back-channel logout and group-derived scopes are out of scope (D53, D54).

### 2.9d Registry generation

The registry is authoring data the control plane persists as a generation and
publishes in the `modelRegistry` section of the signed bundle. **Target:** a
generation is **unsigned** — a generation counter plus a content digest,
validated on load — because the `GatewayConfigBundle` envelope is the only
distributed signature. The registry signer, `/admin/registry/stream`,
`registryRemote` and `aifudogs control upgrade-registry-bundle` are removed with
it. Until that lands, the shipped control plane still signs generations with
`controlPlane.registry.signingKey`/`kid`, and a data plane can follow them
through `registryRemote`.

Control plane routes:

| Route | Purpose |
|---|---|
| `GET /admin/api/admin/registry/bundle` | the current generation (read projection of the bundle section in the target) |
| `POST /admin/api/admin/registry/bundle` | validate and publish the next generation (unsigned in the target) |

Both require the admin bearer token. A publish validates first and names its
rejection; signing material is never accepted in the request body. The console's
Routing screen publishes its validated draft through the POST route. A published
provider must name a credential-free HTTP(S) `baseUrl` and a `credentialRef` (a
reference, never a secret); provider `headers` and `probe` settings are
`registry.yaml`-only for now, and the route refuses them rather than dropping
them silently.

The data plane's catalog report carries each provider's `id`, `protocol`,
`baseUrl`, `credentialRef` and `region` — never `headers`, a probe, or a secret
value. The Routing draft seeds its endpoint fields from that report, so an
unchanged registry validates as the gateway actually runs it instead of reading
every provider as missing an endpoint.

Distribution: the data plane installs the `modelRegistry` section from
`/admin/gateway-bundle/stream`; a generation whose content digest does not match
is refused and the previous one stays live. `/readyz` reports
`registry.installedGeneration` and `registry.lastRejection`. Without a bundle
client the data plane reads `registry.yaml` beside the config.

To author a registry instead of hand-writing one:

```bash
aifudogs registry discover --provider omlx --json     # what one key can see
aifudogs registry generate --provider omlx --out registry.yaml
aifudogs registry group --json                        # group models by canonicalId
aifudogs registry validate --registry registry.yaml --json   # same validator applyBundle uses
```

`discover` lists a provider's models; `generate` writes a draft with explicit
capabilities and `canonicalId`; `validate` refuses a model whose capabilities
are unresolved and names the reason.

---

## 3. CLI reference

```bash
aifudogs serve   [--only data-plane|control-plane] [--host H] [--port N] [--config PATH] [--registry PATH] [--force-prune-bundles]
aifudogs admin   [--no-open] [--only data-plane|control-plane] [--host H] [--port N] [--config PATH] [--registry PATH] [--force-prune-bundles]
aifudogs control serve [--host H] [--port N] [--config PATH] [--registry PATH]
aifudogs control reconcile (--period YYYY-MM --invoice PATH | --accept --actor NAME | --status) [--threshold R] [--org ID] [--timezone TZ] [--json]
aifudogs control audit-prune --before ISO [--actor NAME] [--org ID] [--json]
aifudogs control upgrade-registry-bundle [--dry-run|--apply] [--actor NAME] [--json]
aifudogs doctor  [--config PATH] [--registry PATH] [--json] [--strict]
aifudogs config  check|dump [--config PATH] [--json|--yaml]
aifudogs config  dump --provenance [--config PATH] [--json]
aifudogs config  import --file managed.yaml [--from N] [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  export [--out FILE] [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  diff [--file managed.yaml] [--version N] [--against N] [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  validate --version N [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  publish --reason TEXT [--yes] [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  activate --version N --reason TEXT [--expected-active N] [--approver NAME] [--yes] [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  rollback --to N --reason TEXT [--expected-active N] [--approver NAME] [--yes] [--force] [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  history [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  get <dotted.path> [--file managed.yaml] [--version N] [--config PATH] [--url URL] [--token T] [--json]
aifudogs config  set <dotted.path> <value> --file managed.yaml [--out FILE] [--config PATH] [--json]
aifudogs config  unset <dotted.path> --file managed.yaml [--out FILE] [--config PATH] [--json]
aifudogs budgets sync --file budgets.yaml [--dry-run] [--config PATH] [--url URL] [--token T] [--json]
aifudogs budgets show [--config PATH] [--url URL] [--token T] [--json]
aifudogs budgets verify --file snapshot.json [--json]
aifudogs audit  export-pack --out <dir> [--key PEM|--unsigned] [--config PATH] [--json]
aifudogs audit  verify <pack-dir> [--json]  (self-check, not independent evidence)
aifudogs audit  status [--config PATH] [--json]
aifudogs registry discover [--provider ID] [--base-url URL] [--credential-ref REF] [--registry PATH] [--config PATH] [--json]
aifudogs registry generate [--provider ID] [--from FILE] [--catalogue FILE] [--capabilities FILE] [--capability ID=CAPS] [--out FILE] [--json]
aifudogs registry group [--registry PATH] [--config PATH] [--write] [--out FILE] [--json]
aifudogs registry virtual-models [list|show ID] [--registry PATH] [--config PATH] [--json]
aifudogs registry validate [--registry PATH] [--config PATH] [--json]
aifudogs cache   lint <file|-> [--config PATH] [--registry PATH] [--json]
aifudogs cache   advisor --model ID [--prefix-tokens N] [--calls N] [--registry PATH] [--json]
aifudogs cache   purge --namespace TENANT[/APP] [--actor NAME] [--json]
aifudogs org     kinds [list|add|remove|rename] [--url URL] [--token T] [--kind K] [--parent ID] [--parents K] [--segment S] [--rank N] [--singleton] [--json]
aifudogs org     units [list|add|remove|rename] [--url URL] [--token T] [--kind K] [--parent ID] [--name N] [--json]
aifudogs keys    list [--config PATH] [--identity PATH] [--url URL] [--token T] [--offline] [--json]
aifudogs keys    create --name N [--model <p>/<m>] [--virtual-model V] [--operations OP] [--budget-tag BT] [--identity PATH] [--url URL] [--token T] [--offline] [--json]
aifudogs keys    update <id> [--name N] [--model <p>/<m>] [--virtual-model V] [--operations OP] [--budget-tag BT] [--url URL] [--token T] [--offline] [--json]
aifudogs keys    show <id> [--url URL] [--token T] [--offline] [--json]
aifudogs keys    rotate --id ID [--overlap-ms N] [--url URL] [--token T] [--offline] [--json]
aifudogs keys    revoke --id ID [--url URL] [--token T] [--offline] [--json]
aifudogs keys    migrate-entitlements --virtual-model V --operations OP --actor NAME [--dry-run|--apply] [--json]
aifudogs vendor  [--json]
aifudogs version [--json]
```

- `serve`/`admin` accept `--force-prune-bundles` for a startup blocked by
  `retention_conflict`: a validated version outside `keepVersions` normally
  refuses the publish. The flag discards every version outside the window
  (validated ones included) before the startup publish, never the active
  version or its predecessor, and writes an attributed `config.bundle-prune`
  audit row naming the versions. It is an explicit, one-shot operator action:
  pass `--force-prune-bundles` once, by hand. Leaving the flag in a
  startup script means each restart may discard approvals.
- `doctor` checks the config, identity document, ledger directory, upstream
  reachability, the shared state store, the running data plane's plugin plan,
  and the vendored tree. Absent sections warn; broken
  sections fail. It exits `1` when a check is `fail`, and `0` when the worst
  result is `warn` — an unreachable data plane is a warning, which keeps
  `doctor` useful before `serve`. `--strict` promotes a warning to a failure,
  so only an all-`ok` run exits `0` (the JSON `ok` field follows the same
  rule). `doctor --json` is schema-validated in CI. The `spend-data` row judges
  usage shipping the way `serve` wires it: with a `controlPlane` block present
  it derives `usageShip.url` from it rather than requiring the file to restate
  the transport.
- `audit status` reads the running data plane's `/admin/api/status` aggregate
  and prints the audit publisher's live state: chain and ledger id, the head
  sequence and hash, records appended since the newest anchor, the last head a
  durability guard refused (or `none` with the reason), the anchor count and
  newest anchor, and the deferred writer's backlog and drop count. It exits `0`
  when the listener answers, and `1` with a named refusal when it does not
  (unreachable, refused credential, no audit section). `--config` names the
  listener and the console key; `AIFUDOGS_ADMIN_KEY` is the fallback. It is a
  read of the process's own counters, not a verification: `audit verify <pack>`
  is what proves the chain.
- `audit status` prints `unknown` for a counter the running build does not
  report, never `0`, so an old data plane cannot look like an idle one.
- `serve`, `admin`, `doctor`, and `control serve` accept `--registry PATH`: the
  one registry file the process reads. The data plane serves it, the embedded
  control plane seeds its signed generation and entitlement catalogue from it,
  and `doctor` checks it. Without the flag the path is `registry.yaml` beside
  `--config`.
- `config check` parses YAML; `config dump` prints the effective config with
  values whose field name matches `apiKey` / `secret` / `password` / `token` /
  `credential` replaced by `[redacted]`, and the `key` field of a
  `bootstrap.apiKeys[]` entry redacted by position. A `dataDir`-backed dump is
  still a secret-bearing document: treat it accordingly.
  `config dump --provenance --json` wraps each value as
  `{value, source: default | file | database@vN | feed}`; the default dump is
  unchanged.
- The `config` bundle subcommands publish the signed `GatewayConfigBundle`.
  The control plane owns the Ed25519 key (`controlPlane.config.signingKey` +
  `kid`); `--key` is a usage error. `publish` maps to
  `POST /admin/api/admin/bundle/publish`: it compiles the plane's current
  inputs and activates one version in a single request, so it is the
  auto-publish path and **never** a way around review. The CLI reads the
  plane's effective `strictVersionMode` from `GET /bundle/mode` and refuses
  while it is on, pointing at `config import` + `config activate`; outside
  `deployEnv: dev` a publish also needs `--reason` and `--yes`. It is the
  publish step a direct store write cannot perform on its own.
  `activate` takes `--version N`; `rollback` takes `--to N`. Both always need `--reason`, and both need `--yes` outside
  `deployEnv: dev` — inside `dev` the confirmation is implicit. `activate` is
  **forward-only**: it accepts a version newer than the currently active one
  (the data plane installs bundles monotonically), and a version at or below
  the active one is refused with `409 version_conflict` — use
  `config rollback --to N` to go back. A rollback **republishes** the target's
  sections as a new forward version, so a credential issued after that version
  and absent from its key set would disappear. Before writing that version the
  control plane names the keys it would drop and refuses with
  `400 keys_would_be_revoked`; `--force` accepts the loss. The refusal lists
  each key's id and name — never its secret — on the terminal and under
  `error.details.keys` in `--json`. `--expected-active N` is the
  **optional** compare-and-swap guard: it narrows that check to a specific
  expected active version, so a concurrent activation is refused instead of
  silently winning. The two refusals are reported distinctly: the forward-only
  one names the target and the active version and points at `config rollback`,
  while a stale CAS names `--expected-active`. A `two`-approver deployment also
  needs a distinct `--approver`. `--out FILE`
  writes the result of `export`/`set`/`unset`; `diff` prints its change set and
  reads no `--out`. `diff` and `get` take `--file` or `--version` for the
  "before" side, and `diff --against N` names a second version for the "after"
  side. In `deployEnv: dev`, saving the managed file and restarting the control
  plane auto-signs a version instead.
- `budgets` seeds and inspects the control plane's budget rows, over the admin
  API. `budgets sync --file budgets.yaml` converges the declared
  tags/limits/rate-limits/exceptions (`--dry-run` prints the plan and writes
  nothing); `budgets show` prints the compiled snapshot; `budgets verify --file
  snapshot.json` runs the data plane's own snapshot check offline. The signed
  `budget` section of the config bundle is the trust root: the CLI never signs
  and never writes a snapshot cache.
- `registry` never touches the control plane: exactly one of the file and the
  control-plane generation owns the registry. `discover` asks one provider what
  it serves with that provider's credential; `generate` writes a draft with
  explicit capabilities and `canonicalId`; `group` reports the `canonicalId`
  view; `validate` runs the same checks `applyBundle` runs.
- `control reconcile` is the nightly invoice reconciliation; exit `3`
  means the month did not reconcile or price writes are on hold.
- `control upgrade-registry-bundle` is retired with the registry signer. Once
  generations are unsigned there is nothing to re-sign: a legacy signed row is
  migrated once (verify it if the old pin exists, then re-store it unsigned with
  a content digest), and with no pin the control plane reseeds from
  `registry.yaml` and audits the decision.
- `org` is a **control-plane admin-API client** (D80, D84), not a file editor:
  the tree lives in the control plane and a tenant's kinds are data, so the CLI
  lists them from the plane rather than inventing them. `--url` defaults to the
  configured `controlPlane` listener (`127.0.0.1:9080`); the token comes from
  `--token`, `controlPlane.adminToken`, or `AIFUDOGS_CONTROL_ADMIN_KEY`.
  `org kinds add` defines a kind with its allowed parents and its path segment;
  `org units add --parent --kind --name` creates a node of any kind. A bare
  `org kinds` / `org units` is a list, and the explicit `list` verb is the same
  request. A kind is never renamed — delete it and define the new one, so no
  node silently changes kind. `keys create --unit PATH` issues a key at a node
  of any kind, and the legacy `--department/--team/--project/--application`
  flags still render the legacy path for an existing script.
- `vendor` lists the vendored Cordis tree with versions and licences.
- `--version` reads one JSON file and does not load the data plane.
- User-facing messages come from the locale bundle. There is no `--locale`
  flag: the CLI resolves `AIFUDOGS_LOCALE`, then `LC_ALL`, then `LANG`, falling
  back to English. `zh_CN.UTF-8` therefore selects the Chinese bundle; set
  `AIFUDOGS_LOCALE=en` to keep CLI output English on such a host. English and
  Simplified Chinese ship today.

Exit codes: `0` success, `1` a check/startup failure (for `doctor`, any `fail`,
or any `warn` under `--strict`), `2` a usage error.

### 3.1 Key entitlements (virtual models v3)

`keys` manages one key record with four independent axes — direct model refs,
virtual models, operations and budget tags — and reads the registry catalogue to
show what they resolve to. The **control-plane store is the default**: the
command opens `<dataDir>/control.sqlite` and drives the same
`ControlKeyService` the listener's admin API uses, so a CLI write and an
admin-API write are validated by one implementation. `--identity PATH` selects
the legacy local identity document instead; that document has no catalogue and
no operation vocabulary, so it keeps its original `--json` shape and refuses
the entitlement axes (its `--budget-tag` still works).

```bash
aifudogs keys create [--config PATH] [--name N] [--unit PATH] \
  --model <provider>/<model>     # repeatable, 0-N direct refs
  --virtual-model v_chat         # repeatable, 0-N VM refs (--group is the alias)
  --operations chat:complete     # repeatable, 0-N — or --operations All
  --budget-tag bt_prod           # repeatable, 0-N flat tags (D88)
  [--url URL] [--token T] [--offline] [--json]
aifudogs keys update <id> [--name N] \
  [--model …] [--virtual-model …] [--operations …] [--budget-tag …] \
  [--no-models | --no-virtual-models | --no-operations | --no-budget-tags] \
  [--url URL] [--token T] [--offline] [--json]
aifudogs keys show <id> [--url URL] [--token T] [--offline] [--json]
aifudogs registry virtual-models list [--json]
aifudogs registry virtual-models show <id> [--json]
aifudogs keys migrate-entitlements --virtual-model v_all --operations <op>… \
  --actor <name|email> [--dry-run | --apply] [--json]
```

- **The control-plane process publishes, and the CLI asks it to.** Every
  subcommand except `migrate-entitlements` first probes the listener
  (`GET /admin/api/admin/bundle/mode`, 2 s) and, when it answers, does the whole
  operation through the admin API (`--url`/`--token` override the configured
  connection). The plane then does what its mode says — auto-publish in
  `deployEnv: dev`, stage a draft under `strictVersionMode` — and the command
  prints `published: active bundle vN` or `staged: draft bundle vN — activate it
  with aifudogs config activate --version N` (under `--json` that line goes to
  stderr, so stdout stays one parseable document). `keys list` also shows each
  key's `active`/`drafted` state, which is what the console shows.
- `--offline` skips the probe and writes `<dataDir>/control.sqlite` directly.
  That write is an authoring act: the data plane keeps the last published
  bundle, so the command says so and names the command that publishes it. The
  same note appears when nothing is listening; a plane that answers with a
  refusal (a wrong token, a `5xx`) is reported, never bypassed.
- `--offline` and `--url`/`--token` are mutually exclusive, and `--identity`
  excludes all three: a local identity document has no publisher.

- `--model`, `--virtual-model` (alias `--group`), `--operations` and `--budget-tag` are **repeatable
  list** flags. One occurrence may be a comma-separated list
  (`--model a/b,c/d`) and the forms mix freely. Refs are case-folded and
  de-duplicated; an empty element (`--model a/b,,c/d`) is a usage error, not a
  dropped ref.
- `--model` is validated in the CLI against the address grammar: a bare id, a
  `<vm>/<model>` address or a three-segment pin is a usage error before the
  request reaches the listener. The listener still validates the catalogue
  (the pair must exist and be declared by a virtual model — the ceiling).
- `--operations` is the §3.3 vocabulary, lower-case after folding, or the
  literal `All` — which is **admin only** (Q11) and never implies `files:*`,
  `batches:*` or `fine_tuning:*`.
- An axis the caller does not name is **absent** on create and **unchanged** on
  update. `--no-models`/`--no-virtual-models`/`--no-operations`/
  `--no-budget-tags` clear one axis on update (mapped to `null`); `--model`
  together with `--no-models` is refused, and any `--no-…` on create is a usage
  error.
- `--unit PATH` must be the **materialized path** the tree itself wrote:
  `<org>/<segment>/<id>`, repeating `/<segment>/<id>` for each deeper level
  (the organization root is just `<org>`). A bare unit id or a path that names
  no existing node is a usage error — exit `2`, no key is written — and the
  refusal carries the expected shape. Validation reads the same tree the
  control plane serves, so a key cannot be stored against a node that does
  not exist.
- `--budget-tag` grew from one value to **0-N**; each tag is an independent
  gate (D88). With no tag given, the unit's default tag applies at issue; an
  explicit list replaces it.
- Human `keys list` gains a compact entitlements column. On the control store,
  `--json` rows add `models`, `virtualModels`, `operations`, `budgetTags` and
  `effective: { pairs, operations }`; the identity document's `keys` schema is
  unchanged.
- `keys show` prints the raw lists plus the **effective** pairs and operations;
  `create` and `update` print the same key document, and `create` adds the
  one-time `secret` — printed once and never again. The effective set is the
  direct refs plus each virtual model's live expansion, an omitted `providers`
  meaning every target of that model; the control plane recomputes the same set
  at request time. The two grants are shown separately: `models[]` grants
  `<provider>/<model>`, `virtualModels[]` grants `<virtual_model>`.
- `registry virtual-models` is the real VM catalogue: `list` shows each id, its
  members, providers, `upstreamRouting.strategy`, `disabled` and `maxAttempts`;
  `show` adds the entries and the resolved pairs in **admin order**. `registry
  groups` is the deprecated alias (it warns on stderr). It is unrelated to
  `registry group` (singular), which remains the `canonicalId` reporting view.
- `registry validate` reports `virtualModels` (the real VM ids) and
  `canonicalGroups` (the `canonicalId` view).
- `registry generate` slugs a provider id that contains `/` into the gateway
  id grammar (`MiniMaxAI/MiniMax-M3` → `minimaxai-minimax-m3`), keeps the vendor
  id on `targets[].model`, and reports the old → new mapping in the human output
  and `--json`.
- `keys migrate-entitlements` is the **explicit, audited** migration (Q21): no
  key widens silently, and it never grants `*`. It runs **with the listener
  down**, against the same database file. A dry run is the default and writes
  nothing; `--apply` writes, and `--dry-run` states the default explicitly (the
  two are mutually exclusive). `--group`, at least one `--operations` (`|O| = 0`
  is illegal, Q26) and `--actor` are required, and `--operations All` is
  accepted only when passed explicitly — the audit entry records that it was.
  `grp_all` is created by hand in `registry.yaml`; the command never creates a
  group, and the group must also be in the published bundle the data plane has.
  Exit codes: `0` completed (including a dry run that reports pending work),
  `3` `--apply` was refused, `2` a usage error, `1` a runtime failure.

---

## 4. The test client

`scripts/test-client.mjs` drives a **running** gateway over HTTP. It does not
start a server or create keys.

```bash
node scripts/test-client.mjs \
  --base http://127.0.0.1:8080 \
  --key sk-gw-live-... \
  [--admin-key change-me] \
  [--model mock-chat] \
  [--message "Hello"] \
  [--stream | --no-stream] \
  [--turns N] [--system "text"] [--pad CHARS] [--follow-up "text"] \
  [--repeat N] [--max-tokens N] [--ledger PATH] \
  [--probes auth,cache,routing,errors,embeddings,messages,budget,rate-limit,guardrail|all] \
  [--guardrail-text "text"] [--rate-limit-attempts N]
```

| Flag / env | Default | Meaning |
|---|---|---|
| `--base` | `http://127.0.0.1:8080` | gateway base URL |
| `--key` / `AIFUDOGS_KEY` | — (required) | data-plane virtual key |
| `--admin-key` / `AIFUDOGS_ADMIN_KEY` | the data key | console key, for `/admin/api/status` |
| `--model` | `mock-chat` | a **model address** on the TypeScript gateway: `<provider>/<model>` pins one provider, and a bare virtual-model id (`v_chat`) is the form that keeps its failover ring — a virtual-model first segment followed by a model is not an address. The bare default is only for the dependency-free prototype, which has no address grammar |
| `--message` | a default prompt | the first user message |
| `--stream` / `--no-stream` | both checks run | `--stream` runs only the SSE call, `--no-stream` only the blocking call (mutually exclusive) |
| `--turns N` | `1` | one conversation of N user turns instead of the two single-message checks. Each turn sends the whole transcript, which is what exercises the provider prefix cache |
| `--system "text"` | — | system prompt: the stable prefix |
| `--pad CHARS` | `0` | deterministic filler appended to the system prompt, to reach the 1024-token L0 minimum |
| `--follow-up "text"` | a default | the user text of every turn after the first |
| `--repeat N` | `1` | run the conversation N times (needs `--turns > 1`); pass 2 makes the second pass the warm case |
| `--max-tokens N` | unset | cap the answer so a probe stays short |
| `--ledger PATH` | unset | print the cache facts of the rows the gateway wrote (`eligible`, `breakpoints`, `stableChars`, `hit`) |
| `--probes LIST` | off | run the named black-box probes, or `all` (see below) |
| `--guardrail-text "text"` | a prompt-injection canary | the payload the `guardrail` probe sends |
| `--rate-limit-attempts N` | `12` | how many rapid calls the `rate-limit` probe may spend looking for a `429` |

### What it checks

1. `GET /healthz` → 200.
2. `GET /readyz` → 200.
3. `GET /v1/models` → 200 and contains `--model`. The whole answer is printed
   after the check report: one line per address the key may call, with the
   provider (`owned_by`) and the other form of the same pair
   (`also_available_as`). A key without `models:list` is refused, and the
   refusal is printed with the operation it is missing — that check fails on
   purpose, because the refusal is the truthful answer for that key.
4. `POST /v1/chat/completions` (JSON) → content and a provider usage block.
5. `POST /v1/chat/completions` (SSE) → at least three data frames and a
   terminal `data: [DONE]`.
6. `GET /admin/api/status` → 200 and all nine status panels are present.
7. The status snapshot's audit section reports a verdict and a row count: the
   data plane recomputes its in-memory chain on read, so `verified` is `true`
   for an intact chain, `false` for a broken one, and `null` when no chain was
   opened. The client does not re-read the ledger file itself.

With `--turns` the chat checks become one conversation, and every turn prints
`prompt`, `cached`, `ttft`, `total` and `X-Gateway-Cache`. A flat TTFT while the
prompt grows is the L0 signal; the provider's `cached_tokens` is it confirming.
`X-Gateway-Cache-Plan` (from the response, not the ledger) names the gateway's
own decision: `stable=0` means there is no stable prefix at all, and
`eligible=false` with `stable>0` means the prefix is below the model's minimum.

### Probes

The checks above are the smoke test. `--probes` adds sections for the rest of the
data-plane contract; every probe only **observes** — it sends requests and reads
the answer, and changes no policy, budget or cache state — so `--probes all` is
safe against a shared gateway. Each probe prints one of three marks:

| Mark | Meaning |
|---|---|
| `✓` | the answer is what the documented contract says it must be |
| `•` | depends on this gateway's policy (no guardrail rule matched, the key is not near its budget or limiter): reported, never fatal |
| `✗` | the answer contradicts the contract; this fails the run |

| Probe | What it exercises |
|---|---|
| `auth` | `401` without, with a bad secret and with the wrong scheme; `/healthz` without a credential |
| `cache` | `miss`→`hit` on an identical repeat (one 150 ms retry, because L1 is write-behind), `bypass` on a tool-bearing request, the plan-header facts |
| `routing` | `X-Gateway-Model-Resolved` is present; a rotating ring reports more than one pair |
| `errors` | the documented `400`/`404`/`405` matrix (missing model, missing messages, unknown role, empty messages, bad temperature, unknown field, `n>1`, malformed JSON, `GET` on the chat route, unknown address) plus `stream_options.include_usage` → `200`, which is the acceptance opencode needs |
| `embeddings` | `400 capability` for a chat-only model, `501` for a declared embedding model, `403` when the key is not entitled |
| `messages` | `404` (no Anthropic endpoint), `501` (no passthrough), `403` (no operation) |
| `budget` | the `402 budget_exceeded` shape and the warning header, or `•` when the key is not near a threshold |
| `rate-limit` | `429 rate_limited` with a numeric `Retry-After`, or `•` when the burst does not reach the limiter |
| `guardrail` | `403` with `details.guardrail`, or `•` when no configured rule matches |

The probes' own chats write ledger rows; with `--ledger` the table still shows only
the core run's rows and says how many probe rows it left out.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | every check passed (a `•` probe is not a failure) |
| 1 | one or more checks or probes failed |
| 2 | no key supplied, or an invalid flag value |

### Examples

```bash
# mock provider, open console
AIFUDOGS_KEY=sk-gw-... node scripts/test-client.mjs --stream

# protected console and a real model
AIFUDOGS_KEY=sk-gw-... AIFUDOGS_ADMIN_KEY=change-me \
  node scripts/test-client.mjs \
  --base http://127.0.0.1:8080 \
  --model omlx/gemma-4-e4b-it-4bit \
  --message "Reply with exactly: pong"

# fast path without the SSE check
AIFUDOGS_KEY=sk-gw-... node scripts/test-client.mjs --no-stream

# an L0 probe: a stable prefix above the minimum, four turns, two passes
node scripts/test-client.mjs --key sk-gw-... --model omlx/demo-sft2 \
  --turns 4 --repeat 2 --system "You are a terse assistant." --pad 6000 \
  --ledger data/usage.jsonl

# the whole black-box surface, read-only
node scripts/test-client.mjs --key sk-gw-... --model v_chat --no-stream --probes all
```

Expected shape:

```
✓ healthz              HTTP 200
✓ readyz               HTTP 200 (ready)
✓ v1/models            HTTP 200, 1 models
✓ chat (json)          14 tokens, 6 chars, ttft=135ms total=135ms
✓ admin/api/status     all 9 status panels present
✓ usage ledger         chain verified, 1 rows

── v1/models ──
object=list  1 model(s) this key may call
  v_chat                             owned_by=aifudogs  also_available_as=omlx/demo-sft2, omlx/gemma-4-e4b-it-4bit, volc-ark/deepseek-v4-flash, minimax/minimax-m3.1-flash, minimax/minimax-m3

── chat (json) ──
model=demo-sft2  finish_reason=stop  tokens=14 (prompt 11, completion 3)  cached=0  X-Gateway-Cache=miss  …
```

A held virtual model lists as **one** address (`owned_by=aifudogs`), with the
provider pairs in `also_available_as`; a directly entitled pair lists as
`<provider>/<model>` with `owned_by=<provider>`.

A narrow key — one scoped to `chat:complete` and a single address — prints the
refusal instead, and the chat checks still pass:

```
✗ v1/models            HTTP 403 role_lacks_permission: the key does not hold the operation "models:list"
✓ chat (json)          14 tokens, 6 chars, ttft=118ms total=118ms

── v1/models ──
HTTP 403  role_lacks_permission: the key does not hold the operation "models:list"
  the key is missing the operation: models:list
```

---

## 5. End-to-end walkthrough

```bash
# 1. build
pnpm install && pnpm run build

# 2. a workspace to run from
mkdir -p /tmp/aifudogs-demo/config && cd /tmp/aifudogs-demo

# 3. config and registry — the six-key document, and the registry beside it.
#    Write them BEFORE the key: the control store validates the key's model
#    refs against the registry seed and issues it in `accessPolicy.org`.
cat > config/gateway.config.yaml <<'EOF'
bootstrap:
  version: 0.0.1
  deployEnv: dev
  instanceId: local-demo
  host: 127.0.0.1
  port: 8080
  dataDir: ./data
deploymentConfig:
  maxAttempts: 3
accessPolicy:
  authority: control-db
  org: acme
modelRegistry:
  authority: control-db
  seed: registry.yaml
priceCatalog:
  authority: report
EOF

cat > config/registry.yaml <<'EOF'
version: 1
providers:
  - id: mock
    protocol: openai
models:
  - id: mock-chat
    canonicalId: mock/chat
    capabilities: [chat]
    tiers: [balanced]
    pricing:
      inputPer1k: 0.00015
      outputPer1k: 0.0006
    targets:
      - provider: mock
        weight: 1
virtualModels:
  - id: v_chat
    models:
      - model: mock-chat
EOF

# 4. a key (shown once) — the control-plane store is the default, and the
#    entitlement names what the key may call. Create it BEFORE `serve`: the
#    data plane reads the control plane's key store when it starts.
node /path/to/aifudogs/packages/cli/bin/aifudogs.mjs \
  keys create \
  --name local-dev \
  --model mock/mock-chat \
  --operations chat:complete --operations models:list

# On a fresh store the key lands at the organization root (`acme`): the control
# store seeds that root lazily and resolves the path against it. A deeper path
# names a node that must already exist (`org units add`, which needs the
# control-plane listener), otherwise the command refuses with
# `names no org unit`. The legacy --org/--department/… flags render such a
# path; against the local identity document they also add the nodes.

# 5. diagnose, then start — no --config: the default path is
#    config/gateway.config.yaml, relative to the working directory
node /path/to/aifudogs/packages/cli/bin/aifudogs.mjs doctor
node /path/to/aifudogs/packages/cli/bin/aifudogs.mjs serve

# 6. in another terminal, drive it
AIFUDOGS_KEY=sk-gw-live-... AIFUDOGS_ADMIN_KEY=change-me \
  node /path/to/aifudogs/scripts/test-client.mjs \
  --base http://127.0.0.1:8080 --model mock/mock-chat
```

---

## 6. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `401` on `/v1/*` | The key is missing, wrong, revoked, or its org path is not in the identity document. `aifudogs keys list`, then create/rotate. |
| `401` on `/admin/api/status` | The console key is set but the client sent the data key. Pass `--admin-key` (or `AIFUDOGS_ADMIN_KEY`) matching the console key. |
| `404 model not found` | The model is not configured, or not visible to the key's tenant. Check `/v1/models` with the same key. |
| `EADDRINUSE` | Another process owns the port. `serve --port 8081`, then `doctor`. |
| `identity failed` on `serve` | `identityFile` does not exist or is malformed. Run `keys create --identity <path>` or fix the path. |
| Upstream `502` / `unreachable` | `doctor --config` reports the actual cause. Check the registry provider's `baseUrl`, and that its `credentialRef` variable is exported. A private/loopback endpoint also needs `egress.allowPrivate: true` or an allowlist entry. |
| No ledger rows | The writer flushes every 200 ms; wait. The path is under the **server process's** CWD. |
| `/console` 404 on the data plane | Expected: the status page was removed (2026-11-26). The admin SPA is on the control plane (`aifudogs control serve`, or `serve` without `--only data-plane`); build it with `pnpm run build:console`. |
| Real model returns nothing | Some local servers need a non-empty prompt; the test client sends one. Check the model id with `/v1/models`. |

---

## 7. Notes and limits

- Each model's `targets[]` decides its own endpoint, so one process can reach
  many upstreams; a model with several targets fails over between them. The
  `upstream` shorthand is transitional and registers a single `local` provider.
- The test client asserts the provider returned a usage block; a model that
  streams without `stream_options.include_usage` is still accepted (the record
  is then flagged `estimated` in the ledger).
- The ledger is append-only; rows appear after the buffered flush, not inside
  the response.
- The console's **spend** screen is wired: it reads actual spend from
  `GET /admin/api/admin/usage/breakdown` on the control plane and the closed
  chargeback statements, so it shows its empty state until usage ships to the
  control plane and a period is closed. The data plane's status snapshot keeps
  `spend: null`; its other panels are populated from the registry, runtime and
  provider usage.

---

## 8. Testing this guide

`tests/integration/cli-e2e.spec.ts` follows this document end to end as a
child-process test: create a key, diagnose, serve, authenticate, stream, read
the console, inspect the ledger, run the test client, then rotate and revoke
against the running server. A second case runs the same test client against a
real model when `AIFUDOGS_LOCAL_LLM_URL` is set.

```bash
pnpm test tests/integration/cli-e2e.spec.ts

AIFUDOGS_LOCAL_LLM_URL=http://127.0.0.1:8000/v1 \
AIFUDOGS_LOCAL_LLM_KEY=omlx_apikey \
AIFUDOGS_LOCAL_LLM_MODEL=gemma-4-e4b-it-4bit \
pnpm test tests/integration/cli-e2e.spec.ts
```

---

*End of document.*
