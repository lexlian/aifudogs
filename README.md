<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/aifudogs-mark-dark.svg" />
    <img src="docs/assets/aifudogs-mark-light.svg" width="88" height="88"
         alt="aifudogs: two fu-dog guardians flanking a gateway arch, in ink and gold" />
  </picture>
</p>

**Language:** English · [简体中文](README.zh.md)

# aifudogs — Enterprise LLM AI Gateway

aifudogs is a self-hosted LLM gateway under Apache-2.0, built for the stage after
a pilot. It is an LLM proxy and AI gateway for production: one OpenAI-compatible
endpoint in front of every model a company uses, and an endpoint that is
answerable — who may call it, what the call costs, what left the building, and
what happened afterwards. The request path is a single request-scoped Cordis
fiber, so a capability arrives as a plugin with a declared phase and failure
policy rather than as a fork. It runs as a single file, a container or a set of
Kubernetes manifests, and the same build serves a laptop and a production
deployment.

The name combines **AI** with the **fu dog**, the stone guardian lion that has
stood in pairs at Chinese gateways for centuries. A gateway is where you keep
watch, and nothing should cross the LLM edge unseen.

---

## 1. Why this exists

A demo needs one API key and one model. Most LLM proxies, AI proxies and AI
gateways stop at routing; a company needs answers to the questions a routing
proxy was never designed for:

- Keys live in `.env` files, so nobody can say who holds one, or which team
  spent the money when the provider sends a single invoice line.
- An RPM limit is not a spend limit: one request can consume a thousand times
  the capacity of another.
- Prompts carry customer data, and the usual way to inspect a stream, buffering
  it, breaks the streaming guarantee.
- Aliases drift and fallbacks land on models the caller cannot name, so a log
  file cannot prove which model answered.

None of these is a model problem. They are gateway problems, which is why a
gateway that only routes is not enough.

---

## 2. What aifudogs is

aifudogs does not compete with personal proxies. A personal proxy answers "how do
I call many models from my laptop?", a real problem that is already solved.
aifudogs is an LLM proxy for companies: it answers the question that starts after
the pilot — how does a company call many models, attribute every token, cap every
department, inspect every stream, and still pass an audit? A gateway is a proxy
that also governs; the table below is where a proxy stops and a gateway starts.

> A gateway saves little time. It is where you decide who may spend what, on
> which model, under which policy, and how you prove it afterwards.

| | A personal proxy | aifudogs |
|---|---|---|
| The question it answers | "How do I call many models from here?" | "How does a company call many models and still pass an audit?" |
| Credential | one key in a config file | Argon2id virtual keys, OIDC, service accounts, workload identity; decided at admission |
| Attribution | a log line | every request carries its org node, key, principal and budget tags |
| Money | a token estimate | provider usage block, token class, rate card, chargeback, invoice reconciliation |
| Limits | requests per minute | subtree spend ceilings that refuse before the spend |
| Content | none | inline PII/secret inspection and a window over the stream |
| Proof | log files | SHA-256 hash chain, head checkpoints, signed evidence pack |
| Extension | fork it | a plugin with a declared phase and failure policy |

Single-developer use is fully supported. The embedded control plane and SQLite
mean one command and one file, and nothing above is a separate service that must
be started first. An enterprise deploys the same request path, the same ledger
and the same policy engine, not a cut-down edition.

### How a request flows

```
client ── Authorization: Bearer sk-gw-…
   │
   ▼
admission ── principal + tenant fixed; no principal, no request scope
   │
   ▼
request phases: authorize → egress guard → budget → compress → cache → route
   │
   ▼
provider ── byte-level SSE scanner ── canonical chunks
   │                                   │
   │                                   └─ guardrail window (per chunk)
   ▼
codec + SSE writer (backpressure, heartbeat, X-Accel-Buffering: no)
   │
   ├── usage row  → provider usage block → price → append-only ledger
   └── audit row  → hash chain → checkpoint → SIEM / evidence pack
```

The pipeline is one request-scoped fiber. Every phase is a plugin, ordered by
phase, then priority, then name. The full graph is in
[`docs/architecture.md`](docs/architecture.md) §3.

### The console

The same build serves the admin console at `/console`: the control plane is
embedded, so there is no second service to start. Every panel reads the running
process, and a source it cannot read is named instead of drawn as a zero.

![Overview: the request pipeline with live phase counters, admitted and refused requests, spend for the window, cache hit ratios and guardrail decisions](docs/assets/console/overview.png)

![API keys: each key carries its operation set, virtual models and budget tags](docs/assets/console/api-keys.png)

![Virtual models: the member models each contract selects among, its routing mode and the keys that reference it](docs/assets/console/virtual-models.png)

![Organization: the org tree, with a team selected and its path, parent and type](docs/assets/console/organization.png)

![Budgets: org-unit and budget-tag limits, with spend against each ceiling and the signed bundle state](docs/assets/console/budgets.png)

---

## 3. What it does

Eight capabilities that a routing proxy usually lacks. All of them are
implemented; the paragraph after the list records what is not.

### 1. Identity is fixed before the body is read

Authentication runs at admission against transport facts: headers, client
address and the proxy verdict. The request body is not read. Without a
principal there is no request scope and no provider call. Five credential
families resolve onto one chain (virtual key, OIDC, service account, workload
identity, IP). Keys are Argon2id digests with rotation and revocation, and the
tenant comes from the principal, never from a header or the model name.

### 2. Virtual models are contracts

A client asks for one address. The gateway expands it inside the caller's
entitlement and walks the admin-ordered targets. A fallback cannot reach a
provider the caller could not name directly, a virtual model cannot be emptied
under a key that references it, and `maxAttempts` is bounded. Pinning
`<provider>/<model>` forbids failover, so the model named in the response is the
model that was called.

### 3. Budgets cap spend before it happens

A unit's limit applies to its whole subtree. A reservation is taken at every
ancestor and settled against actual usage, and a child's limit may not exceed
the parent's unallocated remainder. When a request is over budget the gateway
returns `402` naming the scope, before a token is spent. Budgets arrive as a
signed snapshot, so the request path never asks the control plane for
permission.

### 4. Chargeback that finance can close

Statements close on the organisation's calendar and timezone. Six allocation
policies conserve integer micro-USD exactly and share one deterministic
remainder rule: direct, budget tag, weighted token share, equal split, headcount
share and unattributed. The export is FOCUS v1.4 CSV with its omissions
declared. Nightly reconciliation holds price writes when the invoice drifts past
0.5%, and only a named human can clear the hold.

### 5. Guardrails that read the stream

Nineteen deterministic detectors cover PII, Chinese ID and USCC checksums, and
provider and cloud credentials. They run inline at egress and over a bounded
rolling window of the response, so a pattern split across SSE frames is caught
without buffering the stream. A hit can `block` (the upstream is aborted and no
token is spent), `revise` or `monitor`. No model, vendor SDK or network call is
involved, and a 16-digit number is only treated as a card number when it passes
Luhn.

### 6. Audit produces evidence

Every settled request becomes canonical JSON in a SHA-256 hash chain. Head
checkpoints are published, the retention mode is hashed into the record
(`metadata_only` by default, `full_payload` per tenant), and the same records
export to Splunk HEC, Elasticsearch, Loki or Kafka. The SQLite ledger refuses
`UPDATE` and `DELETE` through triggers, and the evidence pack ships with an
independent verification route, so "nothing was altered" is a check rather than
a claim.

### 7. Cache and compression that respect the prefix

L0 cache awareness marks Anthropic `cache_control` and OpenAI
`prompt_cache_key` breakpoints, while L1 is an exact response cache with
single-flight, so a stampede costs one upstream call. The compressor is
deterministic and touches only the live zone, never the system prompt or older
turns, because rewriting the hot zone trades a reliable cache hit for a
speculative saving. A prefix linter and an economics advisor report what the
policy is actually worth.

### 8. Extend it without a fork

The request path is a Cordis plugin graph: the same composition runtime that
assembles the DeepSeek harness at a few hundred packages, vendored, rescoped and
patch-logged so exactly one framework version runs inside the gateway. Twelve
phases run in a declared order, with admission first so that `authorize` refuses
before `budget` reserves. Each plugin declares `fail-open`, `fail-closed` (the
default) or `skip` per phase, and only `plugin` imports the runtime; a
package-dependency gate fails the build otherwise. Third parties write against
the curated `@aifudogs/gateway-plugin/sdk`, whose published surface is
snapshot-tested.

The rest is table stakes, and it is included: an SSE scanner that never buffers,
a 17-screen console, and a signed policy bundle that the request path verifies
locally ([`docs/architecture.md`](docs/architecture.md) §3).

**Not built and not claimed:** native adapters beyond the one OpenAI-compatible
adapter, L2/L3 semantic cache, a Postgres ledger backend, the OpenTelemetry
exporter, `/v1/embeddings` (returns `501`), SCIM provisioning (the route is
retired and returns `410`) and the open org tree. The design documents are the
roadmap; the code is the product, and `bun run verify:shipped-state` holds the
claims that have a code anchor.

---

## 4. Quick start

The published package is one self-contained file (Node 26 LTS or newer):

```bash
npm install -g aifudogs
aifudogs serve
```

That one-liner works because the published package carries its own
**deployment**: `config/gateway.config.yaml` and the `config/registry.yaml` it
points at travel with the tarball, and the CLI finds them relative to the
installed bundle — the same way it finds `../console/`. The working directory
wins when it has a `config/gateway.config.yaml` of its own, and an explicit
`--config` is always read exactly as named.

The packaged deployment is the production-shaped one, so know what it does:

- the data plane listens on `127.0.0.1:8080`, the control plane on
  `127.0.0.1:9080`;
- `dataDir` is `./data`, resolved against the **current working directory** —
  a one-liner run from `$HOME` writes `$HOME/data`;
- the credential family is the loopback development key `sk-gw-dev-local`, and
  a loopback-only family is refused on a public listener;
- `deployEnv` is `prod`, so a key issued through the console or the CLI is a
  staged draft until an operator activates the version.

From a clone, the sequence the repository is tested against is both planes, a
key that holds a virtual model, a call through the mock provider, then the
diagnostics. It needs Node 26 LTS or newer and pnpm 11.13.1, the version
`packageManager` pins.

```bash
# 1. install and build once — the bin shim loads lib/main.js
pnpm install
bun run build

# 2. start the data plane on :8080 and the control plane on :9080
export AIFUDOGS_CONTROL_ADMIN_KEY="$(openssl rand -hex 16)"
node packages/cli/bin/aifudogs.mjs serve \
  --config config/quickstart/gateway.config.yaml

# 3. in a second shell: issue a key for the v_chat virtual model
export AIFUDOGS_CONTROL_ADMIN_KEY=…          # the value from step 2
node packages/cli/bin/aifudogs.mjs keys create \
  --config config/quickstart/gateway.config.yaml \
  --name my-app \
  --virtual-model v_chat \
  --operations chat:complete --operations models:list
# → sk-gw-live-…, printed once

# 4. call the model the key resolves — the registry's target is the mock provider
curl -sN http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-gw-…' \
  -H 'content-type: application/json' \
  -d '{"model":"v_chat","stream":true,
       "messages":[{"role":"user","content":"hi"}]}'

# 5. verify the deployment
node packages/cli/bin/aifudogs.mjs doctor \
  --config config/quickstart/gateway.config.yaml
node scripts/test-client.mjs --base http://127.0.0.1:8080 --key sk-gw-… --stream
```

Step 3 is where a quickstart usually breaks, because a key records two facts:

- **The model must exist.** `--virtual-model v_chat` names the contract in
  `config/registry.yaml`, which routes to `mock/mock-chat` and `mock/gpt-4o`. A
  key that names a model the registry does not declare is refused with
  `503 no_entitlement_generation`, and a key with no operation a reachable model
  can perform is refused at creation. A direct address (`--model mock/mock-chat`)
  also works, and pins the provider.
- **The write must be published.** The control plane signs a
  `GatewayConfigBundle` and the data plane installs it.
  `config/quickstart/gateway.config.yaml` sets `deployEnv: dev`, where a key
  write publishes immediately. Under `prod` the same write is a staged draft,
  the data plane keeps the previous bundle, and the new key returns `401` until
  an operator activates the version. That is the safe default, and it is why
  the quickstart uses a separate dev config instead of editing the production
  one.

`config/quickstart/gateway.config.yaml` is loopback-only: `apiKeys` and
`deployEnv: dev` are refused on a public listener. It seeds the registry from
`config/registry.yaml` and binds no provider credential, so the mock answers.
The committed `config/gateway.config.yaml` is the production-shaped default and
serves the same registry with its loopback development key.

The control plane needs an admin credential. Set
`AIFUDOGS_CONTROL_ADMIN_KEY` (or `controlPlane.adminToken`) before starting, or
`serve` prints a one-time bootstrap token. With no credential at all the gateway
refuses to start; there is no anonymous mode.

`bun run` is the preferred script launcher (Bun 1.4.4). pnpm owns install and
the lockfile, `pnpm run` remains valid, and Node executes the scripts.

---

## 5. Deployment

The data plane is designed to sit behind any standard L7 balancer (NGINX,
HAProxy, Envoy, a cloud LB) and to keep working without sticky sessions. With
`bootstrap.state.redis` configured, the state a second instance must agree on
moves there: budget reservations run as one atomic `EVAL`, and the per-target
cooldown deadlines become absolute timestamps that both instances read. The L1
response cache has its own switch (`cache.l1.store: redis`). Without Redis the
gateway runs as a single instance with the same request path, and the ledger is
SQLite or JSONL in the embedded tier.

```bash
./dist/aifudogs serve --config config/quickstart/gateway.config.yaml
node packages/cli/bin/aifudogs.mjs serve --config config/quickstart/gateway.config.yaml
```

`./dist/aifudogs` is the esbuild bundle and its launcher (`bun run
build:standalone`); it takes the same config and flags as the workspace CLI.

A public listener is a different deployment, and the difference is enforced at
startup. `apiKeys` and `deployEnv: dev` are loopback-only, and a non-loopback
listener is refused unless it presents a signed gateway bundle
(`controlPlane.config.publicKeys` plus `gatewayBundle`). The bundle's key set or
a federated identity then supplies the credential family. That is the production
topology in
[`docs/enterprise-llm-gateway-design.md`](docs/enterprise-llm-gateway-design.md).

A `Dockerfile` builds the single-file bundle and ships only that bundle in the
runtime image, so its default `--host 0.0.0.0` needs the deployment config and
its trust material mounted, because the image carries no credential family of
its own. The manifests under `deploy/k8s/` and the edge configuration in
`deploy/nginx.conf` are the reference shape for the ingress, the probes and the
rolling update, not a turnkey install. Whatever fronts the gateway must turn
`proxy_buffering` off and balance by active connection, because a buffered SSE
stream is a broken one.

---

## 6. Configuration

Configuration is **YAML**, in two files with one owner each. A missing file
falls back to built-in defaults, and those defaults carry no credential family,
so `serve` refuses to start until `apiKeys`, `identityFile`, a federated provider
or a control-plane bundle is configured. The committed
`config/gateway.config.yaml` is the working loopback example.

| File | Owns |
|---|---|
| `config/gateway.config.yaml` | `bootstrap` facts (listener, identity, control-plane client, audit trust root, tokenizer) and the five bundle sections: `deploymentConfig`, `accessPolicy`, `budget`, `modelRegistry`, `priceCatalog` |
| `config/registry.yaml` | providers, models, tiers and virtual models; **the only place a model is defined** |

YAML is a hard cut: a JSON config is refused rather than parsed a second way.
`aifudogs config check` validates without starting anything, and `aifudogs
config dump` prints the effective configuration with secrets redacted.
Credentials belong in `tokenEnv` references or the environment, not in the
committed file.

---

## 7. Developing

```bash
pnpm install
bun run build               # tsc -b — emits lib/ for every package, then the console bundle
bun run test                # vitest: unit + carriers + integration, 7,251 cases in 608 spec files (2026-12-11)
bun run test:unit           # carriers + unit only; the <10 s developer loop
bun run lint                # oxlint
bun run verify:all          # 38 gates: boundary, deps, layout, licences, vendor ×2,
                            # catalog, SQL, SSE + gateway budgets, edge, FOCUS,
                            # console ×5, a11y, NOTICE, headers, docs, brand mark,
                            # SBOM, release asset, SDK surface, ...
bun run coverage            # Vitest + v8 → coverage/ (gitignored)
node scripts/coverage-gaps.ts   # what to test next, per package
bun run build:standalone    # dist/aifudogs.mjs + dist/aifudogs
bun run build:native        # optional N-API SSE binding
bun run smoke               # 15 checks on the dependency-free data plane
```

Coverage is a committed ratchet. A per-package floor lives in
`config/gates/coverage-thresholds.json`, a new source file with no floor fails,
and the patch gate requires 90% of changed lines, 85% of their branch outcomes,
and 80% for a file the change creates. `bun run verify:coverage` measures and
enforces the ratchet, and it is not part of `verify:all`. The measurement model
and the rejected alternatives are recorded in the design documents.

The suite is more than unit tests. It includes a live Keycloak, a real NGINX in
front of two real gateway processes with a rolling-deploy check, a real Redis, a
headless-browser accessibility run, and a recorded provider stream replayed byte
for byte. A change to streaming is therefore a change to the tests.

---

## 8. Repository layout

```
packages/
  core/               canonical types, codec, errors, usage records
  plugin/             the Cordis adapter — phases, policies, scope, chunks; ./sdk is the public surface
  http/               the data plane, SSE writer, console/admin routes
  provider/           OpenAI-compatible dispatch, byte-level scanner, failure classes
  registry/           descriptors, visibility, atomic bundle swap
  routing/            candidate walks, failover, retries, cooldown, credentials
  llm-adapter/        the dsh-llm bridge and route swap
  identity/           Argon2id keys, principal chain, federated families
  accounting/         usage normalization, rate cards, ledger, estimator
  budget/             versioned snapshots, windows, reservation keys, reload
  chargeback/         period close, allocation, FOCUS export, reconciliation
  cache/              prefix segmentation, cache_control, linter, economics, L1 store
  compression/        deterministic live-zone compression
  guardrail/          PII/secret detectors, egress + streaming window
  policy/             RBAC + ABAC, resource resolution, policy bundle
  control/            org tree, admin API, SSO, SCIM chain, audit trail, reconciliation
  audit/              canonical JSON, hash chain, checkpoints, SIEM export, index
  distribution/       gateway-bundle distribution
  tokenizer/          token counting seams
  console-app/        the control-plane SPA at /console
  first-party-plugins/ the plugin set that fills the request phases
  cli/            the TypeScript `aifudogs` CLI
  native-sse/         the optional N-API scanner binding
  i18n/               console and CLI message catalogs
vendor/               the Cordis framework layer — patched, rescoped, patch-logged
deploy/               NGINX, Kubernetes, systemd and observability references
scripts/              test-client, scanners, benchmarks, gates
docs/                 the design, architecture, API reference and runbooks
data/                 runtime state (gitignored)
```

The two generations present are deliberate. The dependency-free prototype data
plane (`packages/http`, `.mjs`) exercises the no-install smoke gate, while the
TypeScript workspace is the product. The CLI that owns the `aifudogs` name is
the TypeScript one in `packages/cli/`.

---

## 9. Documentation

| Start here | What it gives you |
|---|---|
| [`docs/enterprise-llm-gateway-design.md`](docs/enterprise-llm-gateway-design.md) | Strategy, feature map, architecture, security model, roadmap |
| [`docs/architecture.md`](docs/architecture.md) | The package graph, the request path and what the code actually does |
| [`docs/api-reference.md`](docs/api-reference.md) | Data-plane and control-plane routes, headers, status codes |
| [`docs/using-the-cli-and-test-client.md`](docs/using-the-cli-and-test-client.md) | Full startup, key, registry and test-client walkthrough |

`docs/openapi.json` and `docs/gateway-catalog.json` are generated artifacts; do
not hand-edit them.

---

## 10. Licence and contributing

Apache-2.0. The licence boundary is enforced: AGPL, SSPL, BSL and Unlicense are
denied, transitively as well as directly.

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — the build, the gates and the commit shape
- [`SECURITY.md`](SECURITY.md) — how to report a vulnerability, privately
- [`SUPPORT.md`](SUPPORT.md) — where to ask
- [`CHANGELOG.md`](CHANGELOG.md) — what changed, by release
