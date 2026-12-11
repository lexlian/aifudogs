<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/aifudogs-mark-dark.svg" />
    <img src="docs/assets/aifudogs-mark-light.svg" width="88" height="88"
         alt="aifudogs：两只福犬守卫分列网关拱门两侧，水墨与金色" />
  </picture>
</p>

**语言：** 简体中文 · [English](README.md)

# aifudogs —— 企业级 LLM / 大模型 AI 网关

aifudogs 是一个自托管、以 Apache-2.0 许可发布的企业级大模型网关（LLM gateway /
AI gateway），面向试点之后的阶段。它是一个面向生产环境的大模型代理（LLM proxy /
AI proxy）：把公司使用的全部模型放到同一个 OpenAI 兼容端点之后，并让这个端点
能够回答四个问题：谁能调用、一次调用花多少、什么数据离开了机房、事后发生了什么。
请求路径是一条请求作用域的 Cordis 纤程，因此新增能力就是写一个插件，声明它所
在的阶段和失败策略，而不必维护一个分支（fork）。它可作为单文件、容器或一组
Kubernetes 清单运行，笔记本上的构建就是生产所用的同一份。

名字由 **AI** 与**福犬**组成。福犬是石制守护狮，通常成对出现，几个世纪以来一直
守在中国的门户之前。网关正是守望之地，不该有任何东西在无人察觉的情况下越过
LLM 这道边界。

---

## 1. 为什么需要它

演示只需要一个 API key 和一个模型。大多数大模型代理 / AI 网关只解决路由；
公司要回答的，是路由代理从来没有被设计来处理的问题：

- 密钥散落在 `.env` 文件里，没人说得清哪把密钥在谁手上，也拆不出账单上那一行
  到底是哪个团队花的钱。
- RPM 限制不是花费限制：一个请求消耗的容量可能是另一个的一千倍。
- 提示词里带着客户数据，而检查流式响应的常见做法（先缓冲）会破坏流式语义。
- 别名会漂移，故障转移会落到调用方根本叫不出名字的模型上，日志文件无法证明
  到底是哪个模型答的。

这些都不是模型的问题，而是网关的问题，所以只会路由的网关远远不够。

---

## 2. aifudogs 是什么

aifudogs 并不与个人代理竞争。个人代理回答的是“我怎么在笔记本上调用许多模型？”，
这是一个真实存在、并且已经解决的问题。aifudogs 是一家公司用的大模型代理：它
回答的是试点之后才开始的问题——一家公司如何调用许多模型，把每个 token 归属到
人，给每个部门封顶，检查每一条流，并且仍然能通过审计？网关是继续治理下去的代理，
下面的表格就是代理止步、网关开始的地方。

> 网关省不下多少时间。它决定谁能花多少钱、花在哪个模型、依据哪条策略，以及
> 事后如何证明。

| | 个人代理 | aifudogs |
|---|---|---|
| 它回答的问题 | “我怎么从这里调用许多模型？” | “一家公司如何调用许多模型，并且仍然通过审计？” |
| 凭据 | 配置文件里的一把 key | Argon2id 虚拟密钥、OIDC、服务账号、工作负载身份，在准入时决定 |
| 归属 | 一行日志 | 每个请求都带着它的组织节点、密钥、主体与预算标签 |
| 钱 | token 估算 | 提供商 usage 块、token 类别、价目表、分摊结算、账单核对 |
| 限制 | 每分钟请求数 | 子树花费上限，在花费发生之前就拒绝 |
| 内容 | 无 | 内联的 PII/密钥检查，以及对流式响应的窗口检查 |
| 证明 | 日志文件 | SHA-256 哈希链、头部检查点、签名证据包 |
| 扩展 | fork 一份 | 带声明阶段与失败策略的插件 |

单人开发同样完全支持。内嵌控制面加 SQLite，部署就是一条命令、一个文件，上面
那些能力没有一项需要先单独拉起服务。企业部署使用的也是同一条请求路径、同一本
账本、同一个策略引擎，而不是它们的削减版。

### 一个请求如何流动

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

整条流水线是一条请求作用域的纤程。每个阶段都是一个插件，排序依次按阶段、
优先级、名字。完整图谱见 [`docs/architecture.zh.md`](docs/architecture.zh.md) §3。

### 控制台

同一个构建自带管理控制台，位于 `/console`：控制平面是内嵌的，不需要另起一个
服务。每个面板都读取正在运行的进程；读不到的数据源会被点名，而不是画成 0。

![概览：请求流水线的实时阶段计数、准入与拒绝数、本窗口花费、缓存命中率与护栏决策](docs/assets/console/overview.png)

![API 密钥：每个密钥携带自己的操作集、虚拟模型与预算标签](docs/assets/console/api-keys.png)

![虚拟模型：每个契约在其成员模型之间如何选择、路由方式，以及引用它的密钥](docs/assets/console/virtual-models.png)

![组织：组织树，选中的团队及其路径、父级与类型](docs/assets/console/organization.png)

![预算：组织单元与预算标签的上限、各自的花费进度，以及已签名的策略包状态](docs/assets/console/budgets.png)

---

## 3. 它能做什么

八项路由代理通常不具备的能力。八项都已实现；列表之后的一段说明哪些没有。

### 1. 身份在读取请求体之前就已确定

鉴权在准入阶段依据传输层事实执行：请求头、客户端地址和代理判定；请求体不会被
读取。没有主体，就没有请求作用域，也不会调用提供商。五类凭据归一到同一条链
（虚拟密钥、OIDC、服务账号、工作负载身份、IP）。密钥是 Argon2id 摘要，支持
轮换与吊销；租户来自主体，不来自请求头，也不来自模型名。

### 2. 虚拟模型是契约

客户端只请求一个地址。网关在调用方的权益范围内展开它，并按管理员排定的顺序
依次尝试各个目标。故障转移无法到达调用方本来无权直呼的提供商；被密钥引用的
虚拟模型不会被清空；`maxAttempts` 有上界。把 `<provider>/<model>` 钉死即可
禁止故障转移，此时响应里写的模型就是实际被调用的模型。

### 3. 预算在花钱之前生效

一个单元的上限作用于它的整棵子树。预留会在每一级祖先上占用，并按实际用量结算；
子级上限不得超过父级尚未分配的余额。超预算时网关返回 `402` 并点名作用域，
此时一个 token 都还没花。预算以签名快照的形式下发，请求路径从不向控制面申请
许可。

### 4. 财务能直接结账的分摊结算

账期按组织自己的日历和时区结账。六种分摊策略（直接归属、预算标签、加权 token
份额、均分、人数份额、未归属）精确保持整数微美元守恒，余数按同一条确定性规则
分配。导出格式是 FOCUS v1.4 CSV，省略项显式声明。夜间核对在账单偏差超过 0.5%
时冻结价格写入，只有具名的人才能解除冻结。

### 5. 护栏读取流式响应

十九个确定性检测器覆盖个人身份信息、中国身份证与统一社会信用代码校验位，以及
提供商和云厂商凭据。它们在出口内联执行，并作用于响应的一段有界滑动窗口，因此
即便一个模式被拆散在多个 SSE 帧里也能被抓到，而无需缓冲整条流。命中后可选择
`block`（中止上游，一个 token 都不花）、`revise` 或 `monitor`。整个过程不调用
模型、不引入厂商 SDK、不发网络请求；一个 16 位数只有通过 Luhn 校验才会被当作
卡号。

### 6. 审计产出的是证据

每个已结算的请求都会成为 SHA-256 哈希链中的一条规范化 JSON。头部检查点会发布，
留存模式被哈希进记录（默认 `metadata_only`，可按租户设为 `full_payload`），
同样的记录可导出到 Splunk HEC、Elasticsearch、Loki 或 Kafka。SQLite 账本通过
触发器拒绝 `UPDATE` 和 `DELETE`；证据包附带独立的校验路由，因此“没有被改动过”
是一次检查，而不是一句声明。

### 7. 尊重前缀的缓存与压缩

L0 缓存感知会标注 Anthropic `cache_control` 与 OpenAI `prompt_cache_key` 的
断点；L1 是精确响应缓存，带 single-flight，因此突发并发只会产生一次上游调用。
压缩器是确定性的，只处理活跃区，绝不修改系统提示词或更早的轮次，因为重写热区
是用一次可靠的缓存命中去换一次投机性节省。前缀 linter 与经济性顾问会给出这条
策略的实际价值。

### 8. 无需 fork 即可扩展

请求路径是一张 Cordis 插件图：组装 DeepSeek harness 数百个包所用的同一套组合
运行时，以 vendored 副本引入，重新划分作用域并记录补丁，确保网关内只运行一个
框架版本。十二个阶段按声明顺序执行，准入在最前，因此 `authorize` 的拒绝发生在
`budget` 预留之前。每个插件按阶段声明 `fail-open`、`fail-closed`（默认）或
`skip`；只有 `plugin` 可以导入运行时，否则包依赖门禁会让构建失败。第三方面向
精挑过的 `@aifudogs/gateway-plugin/sdk` 编写，其公开表面有快照测试。

其余是基本盘，这里也都有：一个从不缓冲的 SSE 扫描器、一个 17 屏的控制台，以及
请求路径在本地验签的签名策略包（[`docs/architecture.zh.md`](docs/architecture.zh.md) §3）。

**没有构建，也没有声称：** 除那一个 OpenAI 兼容适配器之外的原生适配器、L2/L3
语义缓存、Postgres 账本后端、OpenTelemetry 导出器、`/v1/embeddings`（返回
`501`）、SCIM 供给（路由已退役，返回 `410`）以及开放组织树。设计文档是路线图，
代码才是产品；`bun run verify:shipped-state` 守护那些有代码锚点的声明。

---

## 4. 快速开始

npm 包是单个自包含文件（需要 Node 26 LTS 或更高版本）：

```bash
npm install -g aifudogs
aifudogs serve
```

这一行能跑起来，是因为发布出去的包**自带部署**：随 tarball 一起发布的还有
`config/gateway.config.yaml` 以及它指向的 `config/registry.yaml`，CLI 相对已
安装的 bundle 去找它们——和找 `../console/` 的方式一样。工作目录里如果有自己的
`config/gateway.config.yaml`，以它为准；显式 `--config` 永远按字面读取。

随包发布的部署是生产形态的那一份，所以要知道它会做什么：

- 数据面监听 `127.0.0.1:8080`，控制面监听 `127.0.0.1:9080`；
- `dataDir` 是 `./data`，相对**当前工作目录**解析——从 `$HOME` 跑这一行命令，
  数据就落在 `$HOME/data`；
- 凭据族是回环开发密钥 `sk-gw-dev-local`，而只允许回环的凭据族在公网监听器上
  会被拒绝；
- `deployEnv` 是 `prod`，因此经控制台或 CLI 签发的密钥只是一份暂存草稿，要等
  运维激活该版本。

在仓库里，测试覆盖的顺序是两个平面、一把持有虚拟模型的密钥、一次经由 mock
提供商的调用，最后是诊断。需要 Node 26 LTS 或更高版本，以及 pnpm 11.13.1（`packageManager` 固定的版本）。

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

第 3 步是快速开始容易断裂的地方，因为一把密钥记录了两个事实：

- **模型必须存在。** `--virtual-model v_chat` 指的是 `config/registry.yaml`
  里的契约，它路由到 `mock/mock-chat` 与 `mock/gpt-4o`。密钥指向注册表未声明
  的模型会被拒绝，返回 `503 no_entitlement_generation`；如果一把密钥没有任何
  可达模型能执行的操作，它在创建时就会被拒绝。直接地址（`--model mock/mock-chat`）
  同样可用，并且会钉住提供商。
- **写入必须被发布。** 控制面签一个 `GatewayConfigBundle`，数据面安装它。
  `config/quickstart/gateway.config.yaml` 设了 `deployEnv: dev`，在 dev 下密钥
  写入立即发布。在 `prod` 下同样的写入只是一份暂存草稿，数据面继续使用上一个
  配置包，新密钥在运维激活该版本之前返回 `401`。这是安全的默认值，也是快速
  开始使用一份独立 dev 配置、而不是去改生产配置的原因。

`config/quickstart/gateway.config.yaml` 只监听回环：`apiKeys` 与
`deployEnv: dev` 在公网监听器上会被拒绝。它从 `config/registry.yaml` 播种注册
表，不绑定任何提供商凭据，因此由 mock 作答。仓库里提交的
`config/gateway.config.yaml` 是生产形态的默认配置，用它的回环开发密钥服务同一
份注册表。

控制面需要管理员凭据。启动前设置 `AIFUDOGS_CONTROL_ADMIN_KEY`（或
`controlPlane.adminToken`），否则 `serve` 会打印一个一次性 bootstrap token。
什么凭据都没有时网关拒绝启动，没有匿名模式。

`bun run` 是首选的脚本启动器（Bun 1.4.4）。pnpm 负责安装与锁文件，`pnpm run`
依然可用，脚本由 Node 执行。

---

## 5. 部署

数据面被设计为坐落在任何标准 L7 负载均衡器之后（NGINX、HAProxy、Envoy 或云
厂商 LB），并且在不需要粘性会话的情况下继续工作。配置了
`bootstrap.state.redis` 之后，第二个实例必须达成一致的那部分状态就移过去：预算
预留作为一次原子 `EVAL` 执行，按目标的冷却截止时间变成两个实例都读取的绝对
时间戳。L1 响应缓存有自己的开关（`cache.l1.store: redis`）。没有 Redis 时，
网关以单实例运行，请求路径完全相同，内嵌档位里的账本是 SQLite 或 JSONL。

```bash
./dist/aifudogs serve --config config/quickstart/gateway.config.yaml
node packages/cli/bin/aifudogs.mjs serve --config config/quickstart/gateway.config.yaml
```

`./dist/aifudogs` 是 esbuild 产物及其启动器（`bun run build:standalone`），
接受与工作区 CLI 相同的配置和参数。

公网监听器是另一种部署，而且这个差异在启动时就被强制。`apiKeys` 与
`deployEnv: dev` 只允许回环；非回环监听器除非出示签名的网关配置包
（`controlPlane.config.publicKeys` 加 `gatewayBundle`），否则会被拒绝。此后由
配置包的密钥集合或一个联邦身份提供凭据族。那就是
[`docs/enterprise-llm-gateway-design.zh.md`](docs/enterprise-llm-gateway-design.zh.md)
里的生产拓扑。

`Dockerfile` 构建单文件包，运行时镜像里只装这个包，因此它默认的 `--host
0.0.0.0` 需要挂载那份部署配置及其信任材料，因为镜像自身不携带任何凭据族。
`deploy/k8s/` 下的清单与 `deploy/nginx.conf` 里的边缘配置是入口、探针与滚动
更新的参考形态，不是开箱即用的安装。无论什么挡在网关前面，都必须关掉
`proxy_buffering` 并按活跃连接数均衡，因为被缓冲的 SSE 流就是坏的流。

---

## 6. 配置

配置是 **YAML**，两个文件各有唯一归属者。文件缺失时回落到内置默认值，而这些
默认值不携带任何凭据族，所以在配置好 `apiKeys`、`identityFile`、联邦提供商或
控制面配置包之前，`serve` 拒绝启动。仓库里提交的 `config/gateway.config.yaml`
是可用的回环示例。

| 文件 | 拥有什么 |
|---|---|
| `config/gateway.config.yaml` | `bootstrap` 事实（监听器、身份、控制面客户端、审计信任根、分词器）以及五个配置包小节：`deploymentConfig`、`accessPolicy`、`budget`、`modelRegistry`、`priceCatalog` |
| `config/registry.yaml` | 提供商、模型、档位与虚拟模型；**模型只在这里定义** |

YAML 是硬切换：JSON 配置会被拒绝，而不是换一种方式再解析一遍。`aifudogs
config check` 只校验、不启动任何东西；`aifudogs config dump` 打印生效配置，
密钥已脱敏。凭据应放在 `tokenEnv` 引用或环境变量里，而不是提交进文件。

---

## 7. 开发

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

覆盖率是一道提交进仓库的棘轮。每个包的下限写在
`config/gates/coverage-thresholds.json` 里；新增源文件没有下限就失败；补丁门禁
要求改动行的 90%、这些行分支结果的 85%，以及本次新建文件的 80%。
`bun run verify:coverage` 测量并执行这道棘轮，它不在 `verify:all` 里。测量模型
与被否决的替代方案记录在设计文档中。

测试套件不只有单元测试。它包括一个活的 Keycloak、挡在两个真实网关进程前面的
真实 NGINX（带滚动部署检查）、一个真实 Redis、一次无头浏览器的可访问性运行，
以及一条录制下来的提供商流式响应逐字节重放。因此，改动流式就是改动测试。

---

## 8. 仓库结构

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
docs/                 the full design, research, plans and runbooks
data/                 runtime state (gitignored)
```

仍然并存的这两代是有意为之。无依赖的原型数据面（`packages/http`，`.mjs`）跑的
是免安装的 smoke 门禁；TypeScript 工作区才是产品。拥有 `aifudogs` 这个名字的
CLI 是 `packages/cli/` 里的 TypeScript 版本。

---

## 9. 文档

| 从这里开始 | 它给你什么 |
|---|---|
| [`docs/enterprise-llm-gateway-design.zh.md`](docs/enterprise-llm-gateway-design.zh.md) | 战略、功能地图、架构、安全模型、路线图 |
| [`docs/architecture.zh.md`](docs/architecture.zh.md) | 包依赖图、请求路径，以及代码实际做了什么 |
| [`docs/api-reference.zh.md`](docs/api-reference.zh.md) | 数据面与控制面路由、请求头、状态码 |
| [`docs/using-the-cli-and-test-client.zh.md`](docs/using-the-cli-and-test-client.zh.md) | 完整的启动、密钥、注册表与 test-client 演练 |

以上四篇的英文原文是同目录下的 `docs/*.md`。`docs/openapi.json` 与
`docs/gateway-catalog.json` 是生成产物，请不要手工编辑。

---

## 10. 许可证与贡献

Apache-2.0。许可证边界是被强制执行的：AGPL、SSPL、BSL 与 Unlicense 一律拒绝，
传递依赖与直接依赖同等对待。

- [`CONTRIBUTING.md`](CONTRIBUTING.md) —— 构建、门禁与提交形态
- [`SECURITY.md`](SECURITY.md) —— 如何私下报告漏洞
- [`SUPPORT.md`](SUPPORT.md) —— 去哪里提问
- [`CHANGELOG.md`](CHANGELOG.md) —— 每个版本改了什么
