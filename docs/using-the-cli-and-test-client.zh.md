# 使用 CLI 与测试客户端

如何从命令行操作 aifudogs 企业级大模型网关（LLM gateway / AI gateway）——启动
数据面、签发虚拟密钥、配置注册表并驱动一个正在运行的网关。

**范围：** 如何用 TypeScript CLI 启动网关、创建密钥，并用
`scripts/test-client.mjs` 驱动正在运行的网关。

只有一个 `aifudogs` 入口：

| 入口 | 使用场景 |
|---|---|
| `packages/cli/bin/aifudogs.mjs` | 产品 CLI：真实数据面、身份、账本、控制台 |

无依赖的 `.mjs` 数据面没有自己的 CLI。它的 15 项检查门禁在
`pnpm run smoke` 下以进程内方式运行。测试客户端用于由产品 CLI 启动、正在运行的网关。

---

## 1. 构建一次

```bash
pnpm install
pnpm run build            # emits lib/ for every package
pnpm run build:native     # optional: the N-API SSE binding
```

CLI 中间层（`bin/aifudogs.mjs`）导入 `lib/main.js`，因此 `serve` 之前必须先执行
`pnpm run build`。`version` 和 `config check` 仍然可以直接从源码运行：
`node packages/cli/src/main.ts …`。

---

## 2. 启动网关

### 2.1 使用 mock 提供方的快速上手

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

两个文件，各有一个归属方：部署配置是 `config/gateway.config.yaml`，模型是
**与它并列的** `config/registry.yaml`。注册表从配置文件所在的目录读取，而不是从
工作目录读取。模型**只在**注册表中定义，因此部署配置里从不携带
`models[]`。`--registry PATH` 指向放在别处的注册表；相对路径按工作目录解析，
与 `--config` 完全一致。`serve` 同时运行两个面时，这同一个路径同时供数据面和
内嵌控制面使用，因此两者的注册表永远不会是两个不同的文件。

部署配置是**严格的六键文档**：`bootstrap`（节点本地事实）、`deploymentConfig`（受管策略）、
`accessPolicy`（唯一租户）、`budget`、`modelRegistry` 和 `priceCatalog`。
顶层若出现 `host:` 这样的扁平键，启动会直接失败，不会降级处理：加载器会
指出它属于哪一节。

本指南中，只展示文档**一部分**的 YAML 块带有
`# deployment-config fragment: <section>` 标记，块里的键就归属于
该节。`scripts/verify-doc-surfaces.ts` 会用 CLI 读取的 schema 检查每一个配置块。

启动横幅会列出各端点：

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

`serve` 默认同时启动两个面（§2.1），因此控制面那一段属于同一个横幅；使用
`--only data-plane` 时只打印网关部分，而已配置的 `adminToken` 会打印
`configured (...)`，而不是生成值。`identity` 行指明本次运行采用哪一族凭证：
`development key (apiKeys, loopback only)`、`identityFile` 路径，或两者都未配置时的
`control plane (signed bundle)`。

`--host`、`--port` 和 `--config` 覆盖配置；`--registry PATH`
覆盖注册表位置（默认是与配置并列的 `registry.yaml`）。
配置路径默认是**当前工作目录**下的 `config/gateway.config.yaml`，
与已提交部署使用的路径相同；当工作目录没有配置时，回落到已安装包自带的**部署**：
`<pkg>/config/gateway.config.yaml`，相对已安装的 bundle 解析，和找 `../console/`
的方式一样。正是这一点让 `npm install -g aifudogs && aifudogs serve` 能启动，
而不是因为缺少身份直接拒绝。`--config` 指定的路径按字面读取——指定的文件缺失
仍然是缺失，绝不回落。文件缺失时使用内置默认值（端口 8080、`data/` 状态）。
这些默认值不携带任何凭证族，因为**没有匿名模式**（D31）：既没有 `identityFile`、
也没有 `federated` 或 `apiKeys` 的网关会拒绝启动。YAML 是硬性切割：
JSON 配置文件会被拒绝，不会用第二种方式解析。

`admin` 是 `serve` 加一项便利：它在平台浏览器中打开控制面控制台。
`--no-open` 则改为把 URL 留在日志中，无头主机会得到警告而非错误：

```bash
node packages/cli/bin/aifudogs.mjs admin --port 8080
node packages/cli/bin/aifudogs.mjs admin --no-open
```

`serve`（以及 `admin`）默认启动**两个**面：先启动 `controlPlane.host:port`
上的控制面（默认 `127.0.0.1:9080`），再启动连接到它的数据面。`--only data-plane`
只启动数据面（旧行为），`--only control-plane` 只启动控制面（与
`control serve` 同一条路径）。如果在 `budget` 节的 `url` 或 `usageShip.url` 中声明了
*另一个*远程控制面，该部署会在启动时被拒绝，不会同时运行两个真相源。

### 2.2 配置字段

下面的名称都**带节限定**：六键文档把节点本地事实放在 `bootstrap` 下，
把受管事实放在 `deploymentConfig` 下。使用扁平名称（`host:` 而非 `bootstrap.host:`）
会启动失败，不会降级处理：加载器会指出该字段属于哪一节。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `bootstrap.deployEnv` | `prod` | 部署环境 `dev` / `test` / `prod`；封闭枚举的启动期校验，会回显在管理设置响应、控制台 Settings 界面和带颜色标记的顶栏指示器中。只有 `dev` 计划在重启时自动签署配置包（目标：统一配置包设计） |
| `bootstrap.host` | `127.0.0.1` | 监听主机（容器中为 `0.0.0.0`） |
| `bootstrap.port` | `8080` | 监听端口 |
| `bootstrap.dataDir` | `data` | 状态目录，相对于当前工作目录 |
| `bootstrap.ledger` | `<dataDir>/usage.jsonl` | 追加写入的用量账本 |
| `bootstrap.identityFile` | 未设置 | 本地身份文档（虚拟密钥、联邦校验器） |
| `bootstrap.apiKeys` | 未设置 | 明文开发密钥；仅限环回监听器，与 `identityFile` 互斥 |
| `bootstrap.federated` | 未设置 | 数据面接受的联邦族：`oidc`/`serviceAccount`（`issuer`、`audience`、`jwksUri`，可选的 `clockToleranceSec`、`cooldownMs`、`mapping`）以及按族的**权益规则**（`entitlements`），见下文 |
| `bootstrap.identity.workload` | 关闭 | mTLS/SPIFFE 族：`mtls`、`trustDomain`，以及一个由已校验 id 组成的 `directory[]`，每一项指明主体、组织路径，以及它的 `models`/`virtualModels`/`operations`（`groups` 是保留一个版本的别名） |
| `AIFUDOGS_ADMIN_KEY` | 未设置 | 数据面 admin API 密钥。严格的六键 schema 没有 `consoleKey` 字段，因此环境变量是它唯一的归宿 |
| `deploymentConfig.pricing` | 未设置 | 静态价目表窗口：`validFrom` 以及可选的 `serviceTier` / `contractDiscount` / `tenantDiscount`。逐模型费率位于 `registry.yaml`，价目表的版本是它的注册表代次（`registry@<generation>`）。已签署的网关配置包携带自己的 `version`/`generation` |
| `deploymentConfig.egress` | 拒绝私有地址 | 上游 SSRF 策略：`allowlist`（主机/CIDR）和 `allowPrivate`（选择接受 RFC1918/链路本地上游，用于本地模型服务器） |
| `bootstrap.state` | memory | 多实例数据面的共享状态：`redis.url`（以及可选的 `prefix`）；已配置但无法连通的 Redis 是启动失败，绝不会静默回退到内存 |
| `deploymentConfig.policy` | 关闭 | 数据面所执行的配置包。**目标：** 策略只以已签署 `GatewayConfigBundle` 的 `accessPolicy` 节到达；遗留的 `signerSecret`/`signerSecretEnv` 和 `remote` 通道随 HMAC 一并移除。**六键切割之前：** `bundle` 加一个签名密钥，或 `remote`（`url`、`token`/`tokenEnv`、`failOpenTenants`、`cache`）。**姿态：** 没有已签署来源的网络监听器**拒绝启动**；环回监听器在无策略下运行；`mode: "off"` 是任意监听器上显式的退出选项 |
| `deploymentConfig.retry` | 启用，随包默认值 | D67：`enabled`、`attempts`（应用于每个重试类别）、`classes`（`rate-limited` / `local-loading` / `timeout`，各自带有 `attempts`、`initialDelayMs`、`maxDelayMs`、`jitterRatio`）、`totalTimeoutMs`（默认 30 000）、`maxRetryAfterMs`（默认 30 000） |
| `deploymentConfig.audit` | 启用，`metadata_only` | 哈希链：`enabled`、`mode`（`metadata_only` / `full_payload`），以及 `path`（默认 `<dataDir>/audit.jsonl`）；`checkpoint`（D58）：`chainId`、`ledgerId`、`anchors`（默认 `<dataDir>/audit.anchors.jsonl`）、`signingKey`（一个 Ed25519 PKCS#8 PEM）或显式的 `unsigned: true`、`kid`、`everyRecords`（默认 1000）、`intervalSec`（默认 0，即关闭）；`export`：`driver`（`ndjson` / `splunk` / `elastic` / `loki` / `kafka`）加上该驱动的设置、`batchSize`（默认 200）、`intervalMs`（默认 0，即关闭）。schema 合法但低于每个锚点 100 条记录（或低于 1 秒）的节奏会被接受，但 `config check` 和 `serve` 会用实测上限发出警告：在约 2.7k 记录/秒下，5 条记录的节奏在 30 秒内丢弃了 59,605 条审计记录和 20,206 行账本 |
| `budget` | 关闭 | 预算执行。**目标：** 已签署配置包的 `budget` 节；组织来自 `accessPolicy.org`，没有 `signerSecret`，也没有 `orgs` 列表。**六键切割之前：** `source`（`control-db` 或 `http`）、`database` / `url` + `token`、一个签名密钥、`cachePath`（默认 `<dataDir>/budgets.snapshot.json`）、`orgs`，以及 `maxOutputTokens`（当请求未指定 `max_tokens` 时，预检估算所假定的输出上限，默认 1024）。`cachePath` 现在会被**拒绝**：快照缓存随 HMAC 签名域一并消失 |
| `bootstrap.usageShip` / `deploymentConfig.usageShip` | 关闭 | 控制面管道：`url`（控制 API 基址，包含 `/admin/api`）、`token`（或 `tokenEnv`）、`batchSize`（默认 200），以及 `maxBuffered`（默认 10,000）。该节被拆分：`deploymentConfig` 携带开关与边界，`bootstrap` 携带传输，而运行内嵌控制面的节点会从它推导 `url`/`token`（`serve`，以及 `doctor` 的 `spend-data` 行） |
| `deploymentConfig.observability` | 关闭 | `spans`（`enabled`、`path`，默认 `<dataDir>/spans.jsonl`）和 `alerts`（`enabled`、`intervalSec`，默认 60）。指标始终在 `/metrics` 提供 |
| `bootstrap.controlPlane` | 由 `serve` 启动 | `serve` 启动、数据面汇报的控制面：`host`、`port`、`database`、`adminToken`（或 `AIFUDOGS_CONTROL_ADMIN_KEY`）、`login`（`principal`、`credential`；`${ENV_NAME}` 引用在启动时解析；环回控制台的登录对，与 API 管理令牌分开）、`config`（`signingKey`、`kid`、`approvals`，以及钉扎所用的 `publicKeys`，这是目标中唯一存放钉扎的地方；`gatewayBundle` 继承它们）、`console`（构建后的 SPA 目录，或 `AIFUDOGS_CONSOLE_DIR`）、`oidc`，以及 `audit`（`chains: [{ id, ledger, anchors }]`、`defaultChainId`、`keyring`）。没有 `audit.chains` 时，校验路由返回 `501 not_configured`。`signingSecret` 和 `registry` 在目标中被移除：没有 HMAC，也没有注册表签名器。`serve --only data-plane` 不依赖它运行。 |
| `bootstrap.registryRemote` | 关闭 | 在目标中已退役：配置包的 `modelRegistry` 节取代它。**六键切割之前：** 跟随控制面的注册表代次而不是本地 `registry.yaml`：`url`、`token`/`tokenEnv`、`publicKey`（钉扎的 SPKI Ed25519 PEM 路径）、`kid`，以及可选的 `timeoutMs`。`/readyz` 报告它的代次与最后一次拒绝 |
| `bootstrap.upstream` | 未设置 | 面向单个 OpenAI 兼容上游的过渡期简写。注册表提供方/目标是受支持的形式；该简写会注册一个 `local` 提供方和一个模型 |

本表中的策略、预算、注册表和价目表描述的是**当下**的
已签署产物。目标是单一的已签署 `GatewayConfigBundle`：五个
节、一个 Ed25519 信任根、一条 SSE 流，再加上严格的六键
网关文件（`bootstrap` 与那五个节）。详见
统一配置包设计和六键网关配置设计。
在该目标中，注册表代次是未签署的编写数据，信封才是
唯一的分布式签名。

`registry.yaml` 中模型的 `pricing` 块是以美元计、每 **1,000** token 的价格；
计费价目表按百万 token 计，因此组合根会乘以
1,000。带费率的模型在 `complete` 阶段定价，其账本行
携带 `costMicros` 和价目表版本；没有费率的模型保持
未定价，不会被猜一个值。已提交的注册表给 `mock-chat` 定了价，因此
跑一次本地对话就会产出一行已计价记录。

自定义 `dataDir` 有自己的账本路径。`config dump` 展示合并后的
部署配置，机密已脱敏。

**联邦权益（`federated.*.entitlements`、`identity.workload.directory`）。**
OIDC 或服务账号调用方没有虚拟密钥记录，因此数据面
没有可查询的模型集合；声明规则负责提供。所有“声明值匹配”
的规则会取并集，成为调用方的 `models` / `virtualModels` /
`operations`。没有匹配的规则就等于没有授权：该调用会被拒绝为
`403 no_covering_grant`，绝不会默认放行。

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

`operations: [All]` 授予模型支持的全部操作**以及**
发现操作（`models:list`），因此客户端可以先问 `/v1/models`，再请求补全。
它还能和网关自有、但这份授予并不涵盖的操作并列（`files:*`、`batches:*`、
`fine_tuning:*`）。如果命名的操作已经被涵盖（某个模型操作或 `models:list`），
启动就会报错，因为那样这个列表会有两种读法。未知的
规则字段、裸模型 id、不符合分段语法的虚拟模型 id，以及
超出词表的操作，都会导致启动失败，并指出该族、规则序号和
字段。两个族的规则分别评估，因此为
服务账号声明的授权永远不会落到 OIDC 调用方。工作负载没有声明集合：
`identity.workload.directory[]` 条目直接命名 `models`、`virtualModels` 和
`operations`，走同一套语法校验：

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

规则或条目是**活引用**：注册表代次里没有声明的虚拟模型不贡献任何
配对，因此调用会失败关闭为 `403
no_covering_grant`。失效的引用会出现在 `details.droppedRefs` 中。

**策略姿态（D66）。** 监听器若绑定到 `127.0.0.1` /
`::1` / `localhost` 之外的地址，必须指定 `bootstrap.gatewayBundle`。没有它，`serve`
会在 `policy` 阶段失败，不会在无保护的情况下对外服务。绑定环回地址时，
网关在没有策略的情况下启动，并打印一行结构化的 `policy: unpoliced`；
状态快照的 `policy.posture` 表达同样的信息。`policy.mode: "off"` 是
网络监听器上的刻意退出选项。

**429 策略（D67/D72/D73）。** 遇到 `429` 时，网关会尊重提供方的 `Retry-After`，
重试同一候选，上限是 `retry.attempts`，以及
`retry.totalTimeoutMs` 这个墙钟上限。它还会**冷却**该目标，让后续
请求在窗口过期前跳过它。只有不存在健康替代时才会故障转移。
唯一候选永远不会被冷却，因为把唯一路由打入冷宫，会把提供方的 429 变成故障。
`local-loading`（模型预热）
和 `timeout` 各有自己的重试类别；`server`/`transport` 仍属故障转移
类别。要关闭重试路径，用 `retry: { enabled: false }`。

### 2.3 创建密钥（开启认证）

```bash
node packages/cli/bin/aifudogs.mjs \
  keys create \
  --identity ./data/identity.json \
  --org acme --department eng --team platform \
  --project gateway --application api \
  --name local-dev
```

明文（`sk-gw-live-…`）只打印**一次**，库里只存 Argon2id 摘要。然后让服务器指向
同一个文档：

```yaml
# deployment-config fragment: bootstrap
identityFile: ./data/identity.json
```

组织路径以组织 id 作为第一个分段，没有前导的
`org` 层级，也没有种类分段：`default`、`default/eng`、
`default/eng/platform`。路径由 `<orgId>` 后跟节点 id 组成，每个 id
都必须指向身份文档树中已有的节点。

重启 `serve`。现在每个数据面路由都要求
`Authorization: Bearer sk-gw-…` 或 `X-Api-Key: sk-gw-…`；缺失或无效的
凭证一律返回通用的 401。密钥中的组织路径必须存在于
身份文档的树中（`keys create` 的各个标志会把它加上）。

身份文档是**遗留**存储：它早于权益
模型，因此它的 CLI 写入器不接受权益维度，写出的密钥
也不携带任何权益。能够调用模型的密钥来自控制面存储
（§3.1），`--identity` 缺失时 `keys create` 写入的也正是那里。

**没有匿名模式（D31）。** 没有任何凭证族的网关（没有
`identityFile`、没有 `apiKeys`、没有联邦提供方，也没有控制面密钥
存储，例如 `--only data-plane` 部署）会拒绝启动，在任何
环境中都是如此。这是有意为之：网关是企业网络边缘，而不是
本地信任主机。

### 2.3b 开发密钥

只跑环回开发实例时，跳过密钥存储，直接把一个可读的密钥写进配置：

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

密钥的 `virtualModels` 列表必须和注册表的 `virtualModels[]` 指向
同一个 id。密钥若指向注册表未声明的虚拟模型，请求会
以 `503 no_entitlement_generation` 被拒绝。已提交的
`config/gateway.config.yaml` 和 `config/registry.yaml` 两侧都写了 `v_chat`，
因此全新检出的代码可以直接走这条路径：

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-gw-dev-local' \
  -H 'content-type: application/json' \
  -d '{"model":"v_chat","messages":[{"role":"user","content":"hi"}]}'
```

持有 `v_chat` 的密钥不能直接调用 `mock/mock-chat`：虚拟
模型才是契约，直接地址属于另一种权益。请改成
请求该密钥在 `/v1/models` 中列出的地址。

`apiKeys` 在非环回的 `host` 上会被拒绝，和
`identityFile` 同时出现时也会被拒绝：两个凭证族争抢分配主体属于
配置错误，不是回退链。本地实例之外，
请使用身份文档（2.3）或联邦提供方（2.3a）。

密钥生命周期：

```bash
aifudogs keys list   --identity ./data/identity.json
aifudogs keys rotate --identity ./data/identity.json --id <keyId> --overlap-ms 60000
aifudogs keys revoke --identity ./data/identity.json --id <keyId>
```

轮换后，旧密钥在重叠窗口内仍然有效。运行中的
服务器会在身份文档 mtime 变化时重新加载它，因此创建、
轮换和吊销都在下一个请求生效，无需重启。

### 2.4 控制台

数据面**不提供任何浏览器界面**。`/console`
的只读状态面板已经移除（2026-11-26），只剩下当初为它提供数据的
已认证 admin API：

```
GET /admin/api/status          (Authorization: Bearer <consoleKey>)
GET /admin/api/events          (Authorization: Bearer <consoleKey>, text/event-stream)
```

控制台密钥是 `AIFUDOGS_ADMIN_KEY`，在严格的
六键 schema 里它只能放在这里。CLI 和测试客户端把它作为 bearer 头发送，
从不把它放进 URL。

管理控制台是**控制面**在
`http://127.0.0.1:9080/console` 提供的 SPA，使用控制台应用的会话处理中描述的
HttpOnly 会话 cookie。`serve` 默认启动两个面，因此会打印该 URL；
用 `--only data-plane` 时则完全没有浏览器控制台。

控制台的 **Keys** 界面管理控制面的 `virtual_key` 存储。
自权益变更以来，`aifudogs keys create` 写入的是**同一个存储**
（`<dataDir>/control.sqlite`），因此 CLI 签发的密钥与控制台签发的密钥
按同一份注册表目录校验。`--identity <path>` 则改为选中
遗留的本地身份文档。请只用一族：带
`identityFile` 或 `apiKeys` 的数据面会忽略已签署配置包；两者都没有的数据面
则从配置包里取控制台签发的密钥。
Issue-key 对话框的 **Org path** 选择器把密钥绑定到某个树节点（控制
API 的 `POST /admin/api/admin/keys` 接受同样的 `path` 字段）。

admin API 仍然接受 `Authorization: Bearer <consoleKey>`，供 CLI
和测试客户端使用。`?key=` 查询形式只保留给无法设置请求头的
非浏览器客户端。

没有控制台密钥时，admin API 是开放的。只在绑定环回的
开发实例上这样做。

控制面的 SPA 目录是 `controlPlane.console` /
`AIFUDOGS_CONSOLE_DIR`。数据面没有需要配置的静态资源：状态页面原先的
`AIFUDOGS_STATUS_DIR` 也随它一起消失了。

Overview 的请求路径**门禁行**在 `console.gates`
下调整（D-C10-8）。这四个旋钮经
`GET /admin/api/admin/settings` 到达 SPA；`windowSeconds` 还决定数据面上报的
滚动窗口大小：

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

条目数少于 `minSamples` 的窗口显示为灰色并标注 `n=…`，
从不上色；`cacheLookup` 显示提供方缓存命中率，而不是
通过率。

### 2.5 真实上游（oMLX、OpenAI、vLLM 等）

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

并在**配置文件旁边**的 `registry.yaml` 中写一个提供方加目标：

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

`credentialRef` 指向一个环境变量；机密在
分发时解析，作为请求头发送，绝不进入请求体或日志。本地上游
不需要凭证时，省略 `credentialRef` 即可，这样就不会发送
authorization 头。`egress.allowPrivate: true` 是对私有或环回上游的显式选择加入；
没有它，SSRF 策略会拒绝拨号。

每个模型的 `targets[]` 决定它自己的端点：两个提供方上的两个模型，
可以在同一个进程里到达两个不同的上游；带两个目标的模型则在二者之间
故障转移。

### 2.6 运维

| 端点 | 用途 |
|---|---|
| `/healthz` | 存活检查；进程运行期间始终 200 |
| `/readyz` | 就绪检查；排空中或某项检查失败时返回 503 |
| `POST /drain` | 停止接收新流量；等待在途请求（30 秒宽限） |
| `/metrics` | Prometheus 计数器（请求、错误、在途、用量、插件失败） |

信号：`SIGINT`/`SIGTERM` 会排空、刷新缓冲的账本并退出。
每个被服务的请求都会向 stdout 写一行 JSON 访问日志，附带
逐阶段延迟。账本写入器在请求路径之外批量写入，因此
某一行可能在响应之后零点几秒才出现。

### 2.7 单文件构建与容器

```bash
pnpm run build:standalone
./dist/aifudogs serve --config config/gateway.config.yaml
```

```bash
docker build -t aifudogs/gateway:0.0.2 .
docker run --rm -p 8080:8080 -e AIFUDOGS_ADMIN_KEY=change-me aifudogs/gateway:0.0.2
```

没有任何镜像被发布到镜像仓库——这个标签是由上面第一条命令在本地构建的，
所以 `docker pull aifudogs/gateway:0.0.2` 会失败。

要用真实的配置和身份，请挂载它们，并在 `serve` 之后传入配置：

```bash
docker run --rm -p 8080:8080 \
  -v "$PWD/config/gateway.config.yaml:/app/gateway.config.yaml:ro" \
  -v "$PWD/config/registry.yaml:/app/registry.yaml:ro" \
  -v "$PWD/data:/data" \
  aifudogs/gateway:0.0.2 serve --host 0.0.0.0 --port 8080 --config /app/gateway.config.yaml
```

配置中的 `identityFile` 必须指明**容器内部**的路径
（`/data/identity.json`）。注册表从配置旁边的 `registry.yaml` 读取，
因此要挂载两者，或者挂载到别处再用 `--registry`
指明它（例如 `--registry /app/models/registry.yaml`）。

### 2.8 无依赖冒烟门禁（无 CLI）

```bash
pnpm run smoke
```

这会运行 [`tests/integration/prototype-smoke.spec.ts`](../tests/integration/prototype-smoke.spec.ts)：
它用临时数据目录、在临时端口上以进程内方式启动 `.mjs` 数据面，
检查全部 15 项属性（地址语法、流式、认证失败关闭、审计链、密钥轮换、排空）。
原先包装它的原型 CLI 已于 2026-11-18 退役，TypeScript CLI 才是产品。

### 2.9 策略分发

策略是已签署 `GatewayConfigBundle` 的 `accessPolicy` 节。配置了
`bootstrap.gatewayBundle` 后，数据面从控制面的
`/admin/gateway-bundle/stream` 获取已签署配置包，并保持最新。在控制面提交的
委派无需重启就能到达运行中的数据面。签名验证失败的配置包
永远不会被安装；已验证的缓存是启动时的回退。JSON 配置包位于
`/admin/api/admin/gateway-bundle`。

独立的 `policy.remote` 通道和本地 HMAC 配置包随
六键 schema 一并移除：`policy.bundle`、`policy.remote`、`policy.signerSecret` 和
`policy.signerSecretEnv` 在启动时被拒绝，`policy` 块只保留
`mode`。若某租户在缺少当前配置包时仍需放行，应在
配置包的 `accessPolicy` 节中配置它；其他租户一律
以 `policy_unavailable` 拒绝，不会准入。

### 2.9a 用量上报与分摊结算

配置了 `usageShip` 后，数据面把每一行已结算的账本记录上报给
控制面。JSONL 账本仍是持久副本；重启会重放
它，控制面按请求 id 做 upsert。记录到位之后：

```bash
curl -X POST http://127.0.0.1:9080/admin/api/admin/chargeback/close \
  -H 'authorization: Bearer <admin-token>' -H 'content-type: application/json' \
  -d '{"period":"2026-11","policy":"direct"}'
```

关闭会返回不可变的对账单；`/focus` 返回 FOCUS v1.4 CSV，
`/xlsx` / `/pdf` 返回 base64 下载。再次关闭会产生新的对账单，因此
策略变更永远不会重写已关闭的期间。

### 2.9b 预算

已提交的 `config/gateway.config.yaml` 带有 `budget` 节，因此在随包部署中
预算执行是**开启**的。该节只是一个描述符：

```yaml
# deployment-config fragment: budget
authority: control-db
source: control-db
```

租户是 `accessPolicy.org`；`signerSecret`/`signerSecretEnv` 和 `orgs` 已
移除，加载器会拒绝它们。只有该节存在**且**至少一个模型带有 `pricing` 时，
预算才会执行。在硬性限额下，未定价的模型会被拒绝，绝不会静默准入。
这些记录由控制面持有。

**引导：一条命令。** 在 `budgets.yaml` 中声明记录：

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

然后，等控制面跑起来之后：

```bash
aifudogs control serve --config config/gateway.config.yaml     # in another shell
aifudogs budgets sync --file budgets.yaml --config config/gateway.config.yaml --json
aifudogs serve --config config/gateway.config.yaml             # data plane
```

`budgets sync` 通过现有 admin API 把文件收敛到控制面（重复运行是
无操作），拒绝空结果，并且在目标中只播种记录：没有可获取或写入的
已签署缓存。
`budgets show --json` 打印当前代次和计数；
`budgets verify --file <path> --json` 校验复制到另一台主机上的快照。
`--dry-run` 打印收敛计划，不写入任何内容。管理
控制台的 Budgets 界面从配置包的 `budget` 节读取代次、年龄和计数。

等价的手工路线仍然可用：

```bash
curl -X POST http://127.0.0.1:9080/admin/api/admin/budgets/tags \
  -H 'authorization: Bearer <admin-token>' -H 'content-type: application/json' \
  -d '{"id":"batch","name":"batch"}'
curl -X POST http://127.0.0.1:9080/admin/api/admin/budgets/limits \
  -H 'authorization: Bearer <admin-token>' -H 'content-type: application/json' \
  -d '{"targetKind":"budget_tag","targetId":"batch","window":"daily","warnMicros":400000,"hardMicros":5000000}'
```

启动需要 `budget` 节（AP8），但这里有个陷阱：全新的内嵌
控制面会发布一个合法却*空*的第 0 代节。数据面因此
可以在预算已经登记、实际并未执行的情况下完成绑定。正因如此，
`budgets sync` 会拒绝空的种子。用默认的 `aifudogs serve`（两个面在同一进程）时，
数据面从内嵌控制面安装该节：一个写入方、一个 API、没有竞争的
SQLite 连接。独立数据面则从配置包流或
同址的 `control.sqlite` 读取同一节。

**按随包状态**的重载是事件驱动的：`SIGHUP`（`kill -HUP <pid>`），或在两个面共享同一进程时
由控制面调用 `reloadBudgets()`。**没有定时器**，
已退役的 Redis `aifudogs:budget:changed` 通道也没了：`budgetChannel` 选项
现在是具名的启动拒绝，不再是一个没有效果的设置。
**目标：** 预算作为唯一已签署 `GatewayConfigBundle` 的 `budget` 节
经 SSE 传输：没有 Redis 预算通道，没有轮询定时器。密钥通过
`"budgetTag": "batch"` 绑定到预算标签（本地
身份文件用 `aifudogs keys create --budget-tag batch`）；该标签随凭证一起走，因此改它
无需重载。

部署在 `budgets.yaml` 中声明预算记录，并用 `aifudogs budgets sync` 播种到
控制数据库；没有声明的部署在声明之前不受预算约束。

### 2.9c 管理后台 SSO

控制面通过任意 OIDC 提供方让管理员登录。声明名称是
配置项，因此接入 Keycloak 和 Entra 无需改代码：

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

登录卡片会请求 `GET /admin/oidc/status`，只有这个块存在时才显示
**Sign in with SSO**，因此没有 IdP 的安装不会出现点不动的
控件。重定向 URI 必须原样注册到 IdP。

IdP 用户还需要控制台权限。引导管理员本身持有 admin
授权；其他主体都需要一条委派，指明映射后的主体 id。
用管理令牌创建（也可以登录后从 Organization → User management 创建）。
否则 SSO 回调会成功，但控制台会返回
`403 no_covering_grant`：

```bash
curl -X POST http://127.0.0.1:9080/admin/api/admin/delegations \
  -H "authorization: Bearer $AIFUDOGS_CONTROL_ADMIN_KEY" \
  -H 'content-type: application/json' \
  -d '{"id":"dlg_jules","principalId":"jules","capability":"admin"}'
```

租户不再是 `controlPlane` 的键：`controlPlane.org` 会被加载器
拒绝，唯一租户位于 `accessPolicy.org`。

`mapping` 默认为 `{ principalId: sub, orgId: org }`；`scope`
默认为 `openid profile email`。提供方必须把内部
组织 id 放进 `org` 声明（Keycloak：一个属性映射器；托管
IdP：一个自定义声明，见第二次 IdP 演练的记录证据）。

往返是两次请求加上 IdP 自身的登录：

```bash
curl -X POST http://127.0.0.1:9080/admin/oidc/begin
# open the returned url, sign in, and read the `code`/`state` the IdP appends
curl "http://127.0.0.1:9080/admin/oidc/callback?code=…&state=…"
# → { "token": "sess_…" }; use it as a bearer token
```

Keycloak 这一半针对 **26.8.2** 做了自动化，并带已提交的 realm
固件。除非设置了标志，否则这个用例会跳过；设置后会启动自己的容器：

```bash
AIFUDOGS_IDP_E2E=1 pnpm run test:idp
```

没有 Docker 的主机，改为指向解压后的发行版即可：套件会
直接运行 `bin/kc.sh start-dev`，用的还是同一个 realm 固件：

```bash
curl -LO https://github.com/keycloak/keycloak/releases/download/26.8.2/keycloak-26.8.2.zip
unzip -q keycloak-26.8.2.zip -d "$HOME/.cache/aifudogs"
AIFUDOGS_IDP_E2E=1 \
AIFUDOGS_IDP_KEYCLOAK_HOME="$HOME/.cache/aifudogs/keycloak-26.8.2" \
  pnpm run test:idp
```

该发行版需要 Java 17+。套件把 Keycloak 的 H2 数据库指向
每次运行独立的临时目录，因此永远不会继承上一次运行的 realm。

反向通道登出和基于组的范围不在范围内（D53、D54）。

### 2.9d 注册表代次

注册表是编写数据。控制面把它持久化为一个代次，并在已签署配置包的
`modelRegistry` 节中发布。**目标：** 代次是**未签署的**，由一个代次计数器
加一个内容摘要组成，在加载时校验；`GatewayConfigBundle` 信封才是
唯一的分布式签名。注册表签名器、`/admin/registry/stream`、
`registryRemote` 和 `aifudogs control upgrade-registry-bundle` 都随它一起移除。
在它落地之前，随包的控制面仍用
`controlPlane.registry.signingKey`/`kid` 签署代次，数据面可以通过 `registryRemote`
跟随。

控制面路由：

| 路由 | 用途 |
|---|---|
| `GET /admin/api/admin/registry/bundle` | 当前代次（目标中是配置包节的读投影） |
| `POST /admin/api/admin/registry/bundle` | 校验并发布下一代（目标中未签署） |

两者都需要 admin bearer 令牌。发布先做校验，被拒时指出
原因；请求体里永远不会接受签名材料。控制台的
Routing 界面通过 POST 路由发布其已验证草稿。已发布的
提供方必须给出不含凭证的 HTTP(S) `baseUrl` 和一个
`credentialRef`（一个引用，绝不是机密）。提供方的 `headers` 和 `probe` 设置目前
只在 `registry.yaml` 中生效，该路由会直接拒绝，不会
静默丢弃。

数据面的目录报告携带每个提供方的 `id`、`protocol`、
`baseUrl`、`credentialRef` 和 `region`，绝不含 `headers`、探针或机密
值。Routing 草稿以该报告填充端点字段，因此
一份未改动的注册表能按网关实际运行它的方式通过校验，不会把
每个提供方都读成缺少端点。

分发：数据面从
`/admin/gateway-bundle/stream` 安装 `modelRegistry` 节；内容摘要不匹配的代次
会被拒绝，原来的代次继续生效。`/readyz` 报告
`registry.installedGeneration` 和 `registry.lastRejection`。没有配置包
客户端时，数据面读取配置旁边的 `registry.yaml`。

想生成注册表而不是手写时：

```bash
aifudogs registry discover --provider omlx --json     # what one key can see
aifudogs registry generate --provider omlx --out registry.yaml
aifudogs registry group --json                        # group models by canonicalId
aifudogs registry validate --registry registry.yaml --json   # same validator applyBundle uses
```

`discover` 列出提供方的模型；`generate` 写出带有显式
能力与 `canonicalId` 的草稿；`validate` 拒绝能力未解析的模型
并指出原因。

---

## 3. CLI 参考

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

- `serve`/`admin` 接受 `--force-prune-bundles`，用于被
  `retention_conflict` 卡住的启动：超出 `keepVersions` 的已验证版本通常会
  拒绝发布。该标志会在启动发布之前，丢弃窗口之外的每个版本
  （包括已验证的版本），但绝不会丢弃活动版本或它的前一个版本，并写一行
  带归属的 `config.bundle-prune` 审计记录，指明被丢弃的版本。这是一次显式、
  一次性的运维动作：手动传入一次 `--force-prune-bundles`。
  把该标志留在启动脚本里，意味着每次重启都可能丢掉审批。
- `doctor` 检查配置、身份文档、账本目录、上游
  可达性、共享状态存储、运行中数据面的插件计划，
  以及 vendor 目录树。缺失的节给出警告，损坏的
  节则失败。某项检查为 `fail` 时退出 `1`，最差
  结果为 `warn` 时退出 `0`。不可达的数据面只算警告，这让
  `doctor` 在 `serve` 之前依然有用。`--strict` 把警告提升为失败，
  因此只有全部 `ok` 的运行才会退出 `0`（JSON 的 `ok` 字段遵循同一
  规则）。`doctor --json` 在 CI 中做 schema 校验。`spend-data` 行
  按 `serve` 的实际接线方式评判用量上报：存在 `controlPlane` 块时，
  它从中推导 `usageShip.url`，不要求文件再声明一遍
  传输。
- `audit status` 读取运行中数据面的 `/admin/api/status` 聚合，
  打印审计发布器的实时状态：链与账本 id、头部
  序号与哈希、自最新锚点以来追加的记录数、持久性守卫上一次拒绝的头部
  （或 `none` 加原因）、锚点数量与
  最新锚点，以及延迟写入器的积压与丢弃计数。监听器有应答时退出 `0`，
  否则以具名的拒绝退出 `1`（不可达、凭证被拒、没有审计节）。
  `--config` 指明监听器与控制台密钥，`AIFUDOGS_ADMIN_KEY` 是
  回退。这里读的是进程自己的计数器，不构成验证；要证明哈希链，
  用 `audit verify <pack>`。
- `audit status` 对运行中构建未上报的计数器打印 `unknown`，绝不打印 `0`，
  因此旧数据面不会看起来像空闲数据面。
- `serve`、`admin`、`doctor` 和 `control serve` 接受 `--registry PATH`：
  指定进程读取的那一个注册表文件。数据面提供它，内嵌
  控制面用它播种自己的已签署代次与权益目录，
  `doctor` 检查它。不带该标志时，路径是与
  `--config` 并列的 `registry.yaml`。
- `config check` 解析 YAML；`config dump` 打印生效配置。字段名匹配
  `apiKey` / `secret` / `password` / `token` /
  `credential` 的值会替换为 `[redacted]`，
  `bootstrap.apiKeys[]` 条目的 `key` 字段按位置脱敏。带 `dataDir` 的 dump
  仍然是一份含有机密的文档：请照此对待。
  `config dump --provenance --json` 把每个值包装为
  `{value, source: default | file | database@vN | feed}`；默认 dump
  不变。
- `config` 的配置包子命令发布已签署的 `GatewayConfigBundle`。
  控制面持有 Ed25519 密钥（`controlPlane.config.signingKey` +
  `kid`），`--key` 属于用法错误。`publish` 映射到
  `POST /admin/api/admin/bundle/publish`：它编译该面的当前
  输入，在单个请求中激活一个版本。因此它走的是
  自动发布路径，**绝不是**绕过评审的手段。CLI 从
  `GET /bundle/mode` 读取该面生效的 `strictVersionMode`，开启时
  直接拒绝，并指向 `config import` + `config activate`。在
  `deployEnv: dev` 之外，发布还需要 `--reason` 和 `--yes`。直接写存储
  做不到的发布步骤，就靠它补上。
  `activate` 接受 `--version N`，`rollback` 接受 `--to N`。两者始终需要 `--reason`，
  在 `deployEnv: dev` 之外还需要 `--yes`；`dev` 内的确认是隐式的。
  `activate` 是
  **仅向前的**：它只接受比当前活动版本更新的版本
  （数据面单调安装配置包）。等于或低于活动版本的版本会被
  以 `409 version_conflict` 拒绝，请用
  `config rollback --to N` 回退。回滚会把目标的
  各节**重新发布**为一个新的向前版本，因此在该版本之后签发、
  又不在其密钥集中的凭证会消失。写入该版本之前，
  控制面会指出它将要丢弃的密钥，并以
  `400 keys_would_be_revoked` 拒绝；`--force` 接受这一损失。拒绝信息会在终端
  列出每个密钥的 id 和名称（绝不含机密），在 `--json` 下则位于
  `error.details.keys`。`--expected-active N` 是
  **可选的**比较并交换守卫：它把检查收窄到某个
  预期活动版本，因此并发激活会被拒绝，不会
  静默胜出。两种拒绝分开报告：仅向前的那种会指出目标与
  活动版本，并指向 `config rollback`；过期的 CAS 会指出
  `--expected-active`。`two` 审批人部署还需要一个
  不同的 `--approver`。`--out FILE`
  写入 `export`/`set`/`unset` 的结果；`diff` 打印变更集，
  不读取 `--out`。`diff` 和 `get` 接受 `--file` 或 `--version` 作为
  “之前”一侧，`diff --against N` 为“之后”一侧指明第二个版本。在
  `deployEnv: dev` 中，保存受管文件并重启控制面
  反而会自动签署一个版本。
- `budgets` 通过 admin API 播种并检视控制面的预算记录。
  `budgets sync --file budgets.yaml` 收敛所声明的
  tags/limits/rate-limits/exceptions（`--dry-run` 只打印计划，
  不写入任何内容）；`budgets show` 打印编译后的快照；`budgets verify --file
  snapshot.json` 离线运行数据面自己的快照检查。配置包中已签署的
  `budget` 节是信任根：CLI 从不签署，
  也从不写入快照缓存。
- `registry` 从不接触控制面：注册表只属于二者之一，要么是文件，
  要么是控制面代次。`discover` 用该提供方的凭证询问单个提供方
  能提供什么；`generate` 写出带显式能力与 `canonicalId` 的草稿；
  `group` 报告 `canonicalId` 视图；`validate` 运行
  `applyBundle` 所运行的同一批检查。
- `control reconcile` 是夜间发票对账；退出 `3`
  意味着该月未对平，或价格写入被暂停。
- `control upgrade-registry-bundle` 随注册表签名器退役。一旦
  代次未签署，就没有什么需要重新签署：遗留的已签署行会被
  迁移一次（旧钉扎存在则校验它，然后用内容摘要以未签署形式重新存储）；
  没有钉扎时，控制面从
  `registry.yaml` 重新播种，并审计该决定。
- `org` 是**控制面 admin-API 客户端**（D80、D84），不是文件编辑器：
  树位于控制面，租户的种类也是数据，因此 CLI
  从该面列出它们，不自己发明。`--url` 默认为
  已配置的 `controlPlane` 监听器（`127.0.0.1:9080`）；令牌来自
  `--token`、`controlPlane.adminToken` 或 `AIFUDOGS_CONTROL_ADMIN_KEY`。
  `org kinds add` 定义一个种类，以及它允许的父级和路径分段；
  `org units add --parent --kind --name` 创建任意种类的节点。裸的
  `org kinds` / `org units` 就是列出，显式的 `list` 动词是同一个
  请求。种类永远不会被重命名：删掉它，再定义新的，
  这样没有节点会静默改变种类。`keys create --unit PATH` 在任意种类的节点
  签发密钥，而遗留的 `--department/--team/--project/--application`
  标志仍为现有脚本渲染遗留路径。
- `vendor` 列出 vendor 化的 Cordis 树及其版本和许可证。
- `--version` 读取一个 JSON 文件，不加载数据面。
- 面向用户的消息来自 locale 包。没有 `--locale`
  标志：CLI 依次解析 `AIFUDOGS_LOCALE`、`LC_ALL`、`LANG`，最后
  回退到英语。因此 `zh_CN.UTF-8` 会选中中文包；在这类主机上
  设置 `AIFUDOGS_LOCALE=en` 可让 CLI 输出保持英语。目前随包提供英语和
  简体中文。

退出码：`0` 成功，`1` 检查/启动失败（`doctor` 下则是任何 `fail`，
或 `--strict` 下的任何 `warn`），`2` 用法错误。

### 3.1 密钥权益（虚拟模型 v3）

`keys` 管理一条密钥记录，有四个独立维度：直接模型引用、
虚拟模型、操作和预算标签。它还会读取注册表目录，
展示这些维度解析成什么。**控制面存储是默认选项**：
该命令打开 `<dataDir>/control.sqlite`，驱动与监听器 admin API 相同的
`ControlKeyService`，因此 CLI 写入与
admin-API 写入由同一实现校验。`--identity PATH` 则改为选中
遗留的本地身份文档；该文档没有目录，也没有
操作词表，因此它保持原有的 `--json` 形态，并拒绝
权益维度（它的 `--budget-tag` 仍然有效）。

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

- **由控制面进程发布，CLI 请它发布。** 除 `migrate-entitlements` 之外的每个
  子命令都会先探测监听器
  （`GET /admin/api/admin/bundle/mode`，2 秒）。有应答时，整个操作
  通过 admin API 完成（`--url`/`--token` 覆盖已配置的
  连接）。该面随后按自己的模式行事（`deployEnv: dev` 中自动发布，
  `strictVersionMode` 下暂存草稿），命令会
  打印 `published: active bundle vN` 或 `staged: draft bundle vN — activate it
  with aifudogs config activate --version N`（在 `--json` 下该行输出到
  stderr，因此 stdout 仍是一份可解析的文档）。`keys list` 还会显示每个
  密钥的 `active`/`drafted` 状态，与控制台显示的一致。
- `--offline` 跳过探测，直接写入 `<dataDir>/control.sqlite`。
  这种写入属于编写操作：数据面保留最后发布的
  配置包，因此命令会说明这一点，并指出发布它的命令。完全找不到监听器时，
  也会出现同样的说明；以拒绝应答的面（令牌错误、`5xx`）会
  如实报告，绝不会被绕过。
- `--offline` 与 `--url`/`--token` 互斥，`--identity`
  又排除这三者：本地身份文档没有发布器。

- `--model`、`--virtual-model`（别名 `--group`）、`--operations` 和 `--budget-tag` 是**可重复的
  列表**标志。一次出现可以是逗号分隔的列表
  （`--model a/b,c/d`），各形式可自由混用。引用会做大小写折叠并
  去重；空元素（`--model a/b,,c/d`）是用法错误，不会被
  悄悄丢弃。
- `--model` 在 CLI 中按地址语法校验：裸 id、
  `<vm>/<model>` 地址或三段钉扎，在请求到达监听器之前就是用法错误。
  监听器仍会校验目录（该配对必须存在，且由某个虚拟模型声明，这是天花板）。
- `--operations` 是 §3.3 的词表，折叠后为小写，或者是
  字面的 `All`；后者**仅限管理员**（Q11），且从不蕴含 `files:*`、
  `batches:*` 或 `fine_tuning:*`。
- 调用方未指明的维度在创建时是**缺失的**，在
  更新时是**不变的**。`--no-models`/`--no-virtual-models`/`--no-operations`/
  `--no-budget-tags` 在更新时清除某个维度（映射为 `null`）；`--model`
  与 `--no-models` 同时使用会被拒绝，创建时的任何 `--no-…` 都是用法
  错误。
- `--unit PATH` 必须是树自己写出的**物化路径**：
  `<org>/<segment>/<id>`，每深入一层重复 `/<segment>/<id>`
  （组织根就是 `<org>`）。裸单元 id，或指向
  不存在节点的路径，都是用法错误（退出 `2`，不写入任何密钥）。
  拒绝信息会给出期望的形态。校验读的是控制面提供的同一棵树，
  因此密钥无法被存到不存在的节点上。
- `--budget-tag` 从单值扩展为 **0-N**；每个标签都是独立的
  门禁（D88）。未指定标签时，签发时适用该单元的默认标签；
  显式列表会取代它。
- 人类可读的 `keys list` 新增一个精简的权益列。在控制面存储上，
  `--json` 行新增 `models`、`virtualModels`、`operations`、`budgetTags` 和
  `effective: { pairs, operations }`；身份文档的 `keys` schema
  不变。
- `keys show` 打印原始列表，外加**生效的**配对与操作；
  `create` 和 `update` 打印同样的密钥文档，`create` 还会附加
  一次性的 `secret`，只打印一次，之后不再显示。生效集合是
  直接引用加上每个虚拟模型的活展开，省略的 `providers`
  表示该模型的每个目标；控制面在请求时重新计算同一集合。
  两项授权分开显示：`models[]` 授予
  `<provider>/<model>`，`virtualModels[]` 授予 `<virtual_model>`。
- `registry virtual-models` 是真正的 VM 目录：`list` 显示每个 id、
  其成员、提供方、`upstreamRouting.strategy`、`disabled` 和 `maxAttempts`；
  `show` 按**管理顺序**补充条目与已解析的配对。`registry
  groups` 是已弃用的别名（它会在 stderr 上警告）。它与
  `registry group`（单数）无关，后者仍是 `canonicalId` 报告视图。
- `registry validate` 报告 `virtualModels`（真正的 VM id）和
  `canonicalGroups`（`canonicalId` 视图）。
- `registry generate` 把含 `/` 的提供方 id 换成网关
  id 语法（`MiniMaxAI/MiniMax-M3` → `minimaxai-minimax-m3`），保留厂商
  id 于 `targets[].model`，并在人类可读输出
  和 `--json` 中报告旧 → 新映射。
- `keys migrate-entitlements` 是**显式、可审计的**迁移（Q21）：没有
  密钥会被静默加宽，它也从不授予 `*`。它**在监听器关闭时**
  针对同一个数据库文件运行。默认是试运行，不写入
  任何内容；`--apply` 执行写入，`--dry-run` 显式声明默认值（两者
  互斥）。`--group`、至少一个 `--operations`（`|O| = 0`
  非法，Q26）和 `--actor` 是必需的；`--operations All` 仅在
  显式传入时才被接受，审计条目会记录这一点。
  `grp_all` 在 `registry.yaml` 中手工创建；该命令从不创建
  组，且该组也必须出现在数据面持有的已发布配置包中。
  退出码：`0` 完成（包括报告待办工作的试运行），
  `3` 表示 `--apply` 被拒绝，`2` 用法错误，`1` 运行时失败。

---

## 4. 测试客户端

`scripts/test-client.mjs` 通过 HTTP 驱动**正在运行的**网关。它不
启动服务器，也不创建密钥。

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

| 标志 / 环境变量 | 默认值 | 含义 |
|---|---|---|
| `--base` | `http://127.0.0.1:8080` | 网关基址 URL |
| `--key` / `AIFUDOGS_KEY` | 无（必需） | 数据面虚拟密钥 |
| `--admin-key` / `AIFUDOGS_ADMIN_KEY` | 数据密钥 | 控制台密钥，用于 `/admin/api/status` |
| `--model` | `mock-chat` | TypeScript 网关上的**模型地址**：`<provider>/<model>` 钉扎一个提供方，而裸虚拟模型 id（`v_chat`）是保留其故障转移环的形式；以虚拟模型为首段、后接模型不算地址。裸默认值仅适用于无依赖原型，它没有地址语法 |
| `--message` | 一个默认提示词 | 第一条用户消息 |
| `--stream` / `--no-stream` | 两项检查都运行 | `--stream` 只运行 SSE 调用，`--no-stream` 只运行阻塞调用（互斥） |
| `--turns N` | `1` | 一次含 N 个用户轮次的对话，取代两条单消息检查。每一轮都发送完整转写，这正是用来检验提供方前缀缓存的方式 |
| `--system "text"` | 无 | 系统提示词：稳定前缀 |
| `--pad CHARS` | `0` | 追加到系统提示词后的确定性填充，用来达到 1024 token 的 L0 下限 |
| `--follow-up "text"` | 一个默认值 | 第一轮之后每一轮的用户文本 |
| `--repeat N` | `1` | 把对话运行 N 次（需要 `--turns > 1`）；传 2 会让第二遍成为热缓存情形 |
| `--max-tokens N` | 未设置 | 限制回答长度，让探针保持简短 |
| `--ledger PATH` | 未设置 | 打印网关所写记录的缓存事实（`eligible`、`breakpoints`、`stableChars`、`hit`） |
| `--probes LIST` | 关闭 | 运行指定的黑盒探针，或 `all`（见下文） |
| `--guardrail-text "text"` | 一个提示词注入金丝雀 | `guardrail` 探针所发送的载荷 |
| `--rate-limit-attempts N` | `12` | `rate-limit` 探针在寻找 `429` 时最多可发起的快速调用次数 |

### 检查内容

1. `GET /healthz` → 200。
2. `GET /readyz` → 200。
3. `GET /v1/models` → 200 且包含 `--model`。完整应答在检查报告之后
   打印：该密钥可调用的每个地址一行，附提供方（`owned_by`）
   与同一配对的另一种形式（`also_available_as`）。没有 `models:list` 的密钥会被拒绝，
   拒绝信息会连同它缺失的操作一起打印。该项检查是
   故意失败的，因为拒绝才是该密钥的真实答案。
4. `POST /v1/chat/completions`（JSON）→ 内容与提供方用量块。
5. `POST /v1/chat/completions`（SSE）→ 至少三个数据帧以及一个
   终止 `data: [DONE]`。
6. `GET /admin/api/status` → 200 且九个状态面板全部存在。
7. 状态快照的审计节报告一个结论与一个行数：数据面
   在读取时重新计算其内存中的链，因此完整链的 `verified` 为 `true`，
   损坏的链为 `false`，未开启任何链时为 `null`。客户端不自行重读
   账本文件。

使用 `--turns` 时，聊天检查变为一次对话，每一轮都会打印
`prompt`、`cached`、`ttft`、`total` 和 `X-Gateway-Cache`。提示词增长而 TTFT 持平
就是 L0 信号；提供方的 `cached_tokens` 是它的确认。
`X-Gateway-Cache-Plan`（来自响应，而非账本）指明网关
自己的判断：`stable=0` 表示根本没有稳定前缀，而
`eligible=false` 且 `stable>0` 表示前缀低于该模型的最小值。

### 探针

上面的检查是冒烟测试。`--probes` 为数据面契约的其余部分补上
分节。每个探针只**观察**：它发送请求、读取
应答，不改变任何策略、预算或缓存状态。因此 `--probes all` 对
共享网关是安全的。每个探针打印三种标记之一：

| 标记 | 含义 |
|---|---|
| `✓` | 应答符合文档化契约所要求的样子 |
| `•` | 取决于本网关的策略（没有匹配的护栏规则、密钥未接近其预算或限流器）：会被报告，但绝不致命 |
| `✗` | 应答与契约矛盾；这会使本次运行失败 |

| 探针 | 检验内容 |
|---|---|
| `auth` | 不带凭证、带错误机密以及带错误方案时的 `401`；不带凭证访问 `/healthz` |
| `cache` | 相同重复请求上的 `miss`→`hit`（一次 150 ms 重试，因为 L1 是写后缓存）、带工具请求上的 `bypass`、计划头事实 |
| `routing` | `X-Gateway-Model-Resolved` 存在；轮转环报告了不止一个配对 |
| `errors` | 文档化的 `400`/`404`/`405` 矩阵（缺失 model、缺失 messages、未知 role、空 messages、错误 temperature、未知字段、`n>1`、畸形 JSON、对聊天路由用 `GET`、未知地址）外加 `stream_options.include_usage` → `200`，即 opencode 所需的验收条件 |
| `embeddings` | 仅聊天模型返回 `400 capability`，已声明的嵌入模型返回 `501`，密钥无权益时返回 `403` |
| `messages` | `404`（无 Anthropic 端点）、`501`（无透传）、`403`（无操作） |
| `budget` | `402 budget_exceeded` 形态与警告头，或密钥未接近阈值时的 `•` |
| `rate-limit` | 带数字 `Retry-After` 的 `429 rate_limited`，或突发流量未触及限流器时的 `•` |
| `guardrail` | 带 `details.guardrail` 的 `403`，或没有已配置规则匹配时的 `•` |

探针自身的聊天会写入账本记录；使用 `--ledger` 时，表格仍只显示
核心运行的记录，并说明它略去了多少条探针记录。

### 退出码

| 代码 | 含义 |
|---|---|
| 0 | 每项检查都通过（`•` 探针不是失败） |
| 1 | 一项或多项检查或探针失败 |
| 2 | 未提供密钥，或标志值无效 |

### 示例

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

预期形态：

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

持有的虚拟模型会列为**一个**地址（`owned_by=aifudogs`），各
提供方配对放在 `also_available_as` 里；直接授权的配对会列为
`<provider>/<model>`，`owned_by=<provider>`。

窄权限密钥（作用域为 `chat:complete` 和单个地址）则改为打印
拒绝信息，而聊天检查仍然通过：

```
✗ v1/models            HTTP 403 role_lacks_permission: the key does not hold the operation "models:list"
✓ chat (json)          14 tokens, 6 chars, ttft=118ms total=118ms

── v1/models ──
HTTP 403  role_lacks_permission: the key does not hold the operation "models:list"
  the key is missing the operation: models:list
```

---

## 5. 端到端演练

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

## 6. 故障排查

| 症状 | 原因 / 修复 |
|---|---|
| `/v1/*` 上的 `401` | 密钥缺失、错误、已吊销，或其组织路径不在身份文档中。运行 `aifudogs keys list`，然后创建/轮换。 |
| `/admin/api/status` 上的 `401` | 设置了控制台密钥但客户端发送了数据密钥。传入与控制台密钥匹配的 `--admin-key`（或 `AIFUDOGS_ADMIN_KEY`）。 |
| `404 model not found` | 模型未配置，或对密钥的租户不可见。用同一密钥检查 `/v1/models`。 |
| `EADDRINUSE` | 另一个进程占用了端口。`serve --port 8081`，然后 `doctor`。 |
| `serve` 上的 `identity failed` | `identityFile` 不存在或格式错误。运行 `keys create --identity <path>` 或修正路径。 |
| 上游 `502` / `unreachable` | `doctor --config` 会报告实际原因。检查注册表提供方的 `baseUrl`，以及它的 `credentialRef` 变量是否已导出。私有/环回端点还需要 `egress.allowPrivate: true` 或一条 allowlist 条目。 |
| 没有账本记录 | 写入器每 200 ms 刷新一次，请稍等。路径相对**服务器进程**的工作目录。 |
| 数据面上 `/console` 404 | 符合预期：状态页面已被移除（2026-11-26）。管理 SPA 位于控制面（`aifudogs control serve`，或去掉 `--only data-plane` 的 `serve`）；用 `pnpm run build:console` 构建它。 |
| 真实模型没有返回内容 | 某些本地服务器需要非空提示词；测试客户端会发送一条。用 `/v1/models` 核对模型 id。 |

---

## 7. 说明与限制

- 每个模型的 `targets[]` 决定它自己的端点，因此一个进程可以到达
  多个上游；带多个目标的模型会在它们之间故障转移。
  `upstream` 简写是过渡性的，只注册一个 `local` 提供方。
- 测试客户端断言提供方返回了用量块。即使模型在没有
  `stream_options.include_usage` 的情况下流式输出，也仍然接受（该记录
  随后在账本中标记为 `estimated`）。
- 账本是追加写入的：记录出现在缓冲刷新之后，不在
  响应内部。
- 控制台的 **spend** 界面已经接线：它从
  控制面上的 `GET /admin/api/admin/usage/breakdown` 和已关闭的
  分摊结算对账单读取实际支出。因此在用量上报到
  控制面、并关闭一个期间之前，它显示空状态。数据面的状态快照保持
  `spend: null`；其他面板由注册表、运行时和
  提供方用量填充。

---

## 8. 测试本文档

`tests/integration/cli-e2e.spec.ts` 以子进程的方式端到端跟着本文档走：
创建密钥、诊断、启动服务、认证、流式请求、读取
控制台、检视账本、运行测试客户端，最后针对运行中的服务器轮换并吊销。
设置了 `AIFUDOGS_LOCAL_LLM_URL` 时，第二个用例会让同一个测试客户端跑
真实模型。

```bash
pnpm test tests/integration/cli-e2e.spec.ts

AIFUDOGS_LOCAL_LLM_URL=http://127.0.0.1:8000/v1 \
AIFUDOGS_LOCAL_LLM_KEY=omlx_apikey \
AIFUDOGS_LOCAL_LLM_MODEL=gemma-4-e4b-it-4bit \
pnpm test tests/integration/cli-e2e.spec.ts
```

---

*文档结束。*

