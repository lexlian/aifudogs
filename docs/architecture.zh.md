# 架构

> aifudogs 企业级大模型网关（LLM gateway / AI gateway）的架构：包依赖图、请求
> 路径，以及实现它们的代码。

**语言：** 简体中文 · [English](architecture.md)

**日期：** 2026-11-11
**状态：** 数据面、控制面与管理控制台均已实现。控制台 SPA 已经有了自己的设计系统、
外壳、Cookie 会话、实时通道和全部页面，包括 Plugins（D60）。
span 构建器、告警规则与排空路径已经落地，多区域/DR 姿态仍未确定。
设计文档仍然是路线图，本文件描述代码实际做了什么。**虚拟模型 v3 已于 2026-11-16 发布**（§3、§6），
取代了模型组；开放组织树是剩余的破坏性发布，**已决策并部分构建**（§8）。

## 1. 两代实现

仓库中同时存在无依赖原型和逐包取代它的 TypeScript 工作区。

| 代际 | 位置 | 它是什么 |
|---|---|---|
| 原型数据面 | `packages/http/src/server.mjs`（`.mjs`；自身没有 manifest） | 无依赖；由 smoke 门禁验证 |
| 工作区 | `packages/*`，带 manifest | 产品本体：带类型的包、测试、门禁 |

原型 **CLI** 已于 2026-11-18 退役：它的 15 项检查现在作为
[`tests/integration/prototype-smoke.spec.ts`](../tests/integration/prototype-smoke.spec.ts) 运行，
而 `aifudogs` 只有一个归属者，即 `packages/cli/` 中的 TypeScript CLI。

## 2. 包依赖图

本文档中有两张依赖图，它们不可互换：

| 图 | 一条边意味着 | 事实来源 |
|---|---|---|
| **包依赖图**（本节） | 工作区包之间的一条构建期 import | `package.json` 加上源码中的 import |
| **插件图**（§3.1） | 插件实例之间运行期的阶段顺序或类型化事实依赖 | `definePlugin()` 加上 `@aifudogs/gateway-plugin/src/facts.ts` |

两者可能不一致。`budget.limits` 和 `pricing.rate-card` 位于同一个
包（`first-party-plugins`）中，所以包依赖图在它们之间没有边，但
插件图有：`budget.limits` 依据 `pricing.rate-card` 的
`BillingFacts` 结算。反过来，`guardrail` 是 `first-party-plugins` 的一个包依赖，
但 `guardrail.layer-1` 是请求管道中的一个运行期插件。包依赖图的
边表示「这个模块 import 那个模块」；插件图的边表示「这个阶段
在该阶段之后运行，或读取该阶段写入的事实」。

图中 `A --> B` 读作 **「B 依赖 A」**：箭头指向
依赖方，所以包依赖图读作「构建于……之上」。依赖门禁
（`scripts/verify-package-dependencies.ts`）强制 Cordis 边界和
核心的纯净性；这张图只是描述性的。

```mermaid
flowchart LR
  subgraph Foundation
    core["core"]
    audit["audit"]
    i18n["i18n"]
    native["native-sse"]
    console["console-app"]
  end

  subgraph Capability
    plugin["plugin"]
    accounting["accounting"]
    budget["budget"]
    identity["identity"]
    provider["provider"]
    registry["registry"]
    cache["cache"]
    compression["compression"]
    chargeback["chargeback"]
    guardrail["guardrail"]
    policy["policy"]
    routing["routing"]
    llm["llm-adapter"]
    distribution["distribution"]
    tokenizer["tokenizer"]
  end

  subgraph Composition
    http["http"]
    plugins["first-party-plugins"]
    control["control"]
    cli["cli"]
  end

  core --> plugin
  core --> accounting
  core --> chargeback
  core --> budget
  core --> identity
  core --> provider
  core --> registry
  core --> cache
  core --> compression
  core --> guardrail
  core --> policy
  core --> http
  core --> routing
  core --> llm
  core --> distribution
  core --> control
  core --> plugins
  core --> cli

  plugin --> guardrail
  plugin --> policy
  plugin --> http
  plugin --> distribution
  plugin --> control
  plugin --> plugins
  plugin --> cli

  identity --> control
  identity --> distribution
  identity --> plugins
  identity --> cli

  accounting --> cache
  accounting --> chargeback
  accounting --> control
  accounting --> plugins
  accounting --> cli

  budget --> control
  budget --> plugins
  budget --> cli

  audit --> control
  audit --> plugins
  audit --> cli

  registry --> http
  registry --> routing
  registry --> llm
  registry --> plugins
  registry --> cli

  provider --> routing
  provider --> cli

  routing --> llm
  routing --> cli
  llm --> cli

  guardrail --> plugins
  guardrail --> cli

  policy --> control
  policy --> plugins
  policy --> distribution
  policy --> cli

  cache --> plugins
  cache --> cli
  compression --> plugins
  compression --> cli

  chargeback --> control
  cache --> control
  guardrail --> control
  chargeback --> cli

  i18n --> cli
  i18n --> console
  distribution --> cli
  control --> cli
  plugins --> cli
  plugins --> http
  http --> cli

  core --> tokenizer
  tokenizer --> cli
```

`native-sse` 没有工作区依赖边：`provider` 在运行期加载它。
`console-app` 构建的 SPA 由 `control` 提供服务，唯一的工作区
依赖是 `i18n`。

`first-party-plugins` 是第一方能力包的扇入点：它依赖
`core`、`plugin`、`identity`、`registry`、`guardrail`、
`policy`、`accounting`、`budget`、`cache`、`compression` 和 `audit`，
不依赖任何其他工作区包。策略插件接收一个可选的授权器，但
密钥的权益检查始终会注册（D-C07-4）。因此该集合不会仅仅因为
没有配置编译后的配置包而处于无权益状态。`routing` 是
唯一同时依赖 `provider` 和 `registry` 的包：它消费
适配器产生的失败类别和 registry 拥有的描述符，
自身不增长任何 provider 代码。`llm-adapter` 由 `cli` 消费。
组合根把它注册为 `dsh-llm` 桥接，并在 registry 提交一代时
原子地切换 provider 路由。因此它属于
CLI 的组合，而不是一个终端库。公开的第三方接口
是 `plugin` 的 `./sdk` 子路径，而不是一个独立的包：它重新导出
经过挑选的子集并添加本地运行器，因此这个门面不会漂移成
第二个 tsconfig/构建目标。

有两条 `cli` 边来自源码 import，而不是它的 manifest。它的
组合根 import 了 `@aifudogs/gateway-audit` 和
`@aifudogs/gateway-distribution`，而它的 `package.json` 尚未
声明它们。`http` 的一条边也是同样情况：它的 chat 路由 import 了
`@aifudogs/gateway-first-party-plugins`，而 `http` 的 manifest 并未
声明它。

- **`core`**：规范的请求/用量类型、错误分类法、线上
  编解码器、请求 id、trace 上下文、终止帧和用量记录。无
  运行期依赖。
- **`plugin`**：唯一 import Cordis 的包（AP6）。它拥有阶段层、
  **准入边界**（`admit()`，在作用域存在之前完成身份判定，D29）、失败策略、
  请求作用域、类型化请求事实、
  状态边界、chunk 钩子、emit 守卫、配置包，以及
  Tier 2 编组边界。
- **`first-party-plugins`**：第一方插件集合，也是唯一装配整条请求路径的包：
  身份族（`auth`）、策略闸门
  （`authorize`，D30）、预算强制执行（`budget` + `complete`）、
  registry 路由（`route`）、缓存前缀事实（`cacheLookup`）、C1
  阶段 1 压缩器（`compress`）、来自 `guardrail` 的 Tier-A
  护栏（`egressGuard` + 每 chunk 检查器）、
  工具调用检查器（`streamChunk`）、L1 响应缓存（`route` 命中检查
  和 `complete` 写入）、计价（`complete`），以及审计链（`audit`）。它依赖这些能力包（`accounting`、`audit`、
  `budget`、`cache`、`compression`、`guardrail`、`identity`、`policy`、`registry`）；
  授权器通过其 options 传入。组合根注册
  它；不存在匿名默认值（D31）。
- **`http`**：数据面，包含 `dsh-host-webserver` 上的路由、SSE 写入器、
  SSRF 出口、可信代理、就绪检查、取消，以及控制台/admin
  端点。
- **`core`**：规范类型、线上编解码器、token 用量模型、
  错误分类法、凭据注入，以及每个适配器都实现的 dispatch 接缝
  （后两者移到这里，使 provider 和 routing 共享它们）。
- **`provider`**：OpenAI 兼容/local/oMLX 适配器、SSE 扫描器的
  原生加速器和面向 provider 的表面、`eventsource-parser`
  预言机，以及失败分类。
- **`registry`**：模型描述符、能力、tier/权重/区域/成本/
  延迟/健康、租户可见性、生效日期窗口、路由
  解析，以及先校验后提交的配置包切换。它声明
  `VirtualModel` 条目（1-N 个模型，每个 VM 的 `upstreamRouting`），并在
  **format-3** 签名配置包中解析两种地址形式：
  `<provider>/<model>` 钉选和 `<virtual_model>` 环；`canonicalId` 仅用于报表。
- **`routing`**：回退表、到 `dsh-llm` 的重试策略映射、
  冷却，以及地址解析遍历。tier 解析已从
  请求路径中移除：provider 地址钉选一个对，VM 地址按
  策略顺序遍历该 VM 的模型（VM 地址可以切换模型；
  `<provider>/<model>` 钉选永不切换）。`tiers` 保留为展示元数据。
- **`llm-adapter`**：进入 `dsh-llm` 的 `LlmRuntime`
  （`llm/stream`）的 `LlmAdapter` 桥接，以及原子路由切换。
- **`identity`**：Argon2id 虚拟密钥、主体链、五种凭据
  族、本地文件模式，以及密钥→预算标签绑定（D27/D83，在 D88 下为 **0-N**）。
  密钥携带 `models[]`、`virtualModels[]` 和 `operations[]`；
  VM 引用是 `<vm>` 地址的**独立授权**（直接对只
  授权 `<provider>/<model>`），`groups[]` 是保留一个版本的别名。一个
  凭据命名开放组织树中的**一个**节点（D81）；树的 kind 是
  数据，因此租户无需迁移即可定义自己的 kind（D80）。
- **`accounting`**：用量归一化、带长上下文 tier 的价目表、
  成本组合、只追加账本、缓冲写入器，以及
  估算器。
- **`chargeback`**：基于账本不可变路径和
  预算标签快照的期末结算、分摊策略与 `unattributed` 桶、
  FOCUS v1.4 CSV、XLSX/PDF 对账单，以及带
  漂移冻结的发票对账。
- **`distribution`**：数据面分发客户端，负责拉取签名
  配置包、保持 SSE 流、校验并切换单个配置包引用，并保留
  最后已知良好缓存。配置了 `gatewayBundle` 时，客户端是单个
  `GatewayConfigBundle`，覆盖全部五个小节
  （统一 config-bundles 设计）；按工件划分的客户端随
  六键切割一并退役。
- **`cache`**：L0 前缀切分、`cache_control` 断点、前缀
  linter、最小前缀检查，以及经济性顾问。
- **`compression`**：C1 阶段 1（D-C05-8），以确定性、类型感知的方式
  删除活跃区（最后一条 user/tool 消息）中的内容，
  包括 JSON 数组裁剪、日志过滤、重复行移除，以及代码跳过。无
  模型、无网络、无线程；阶段 2–4 与 C2 推迟。
- **`guardrail`**：Tier-A 内容护栏（R2-a），包括 `egressGuard` 阶段的
  确定性 PII 与密钥检测器，以及作用在流式响应上的有界滑动窗口
  检查器。
- **`plugin` 还暴露 `./sdk`**：公开的第三方表面（精选
  再导出加上 `runPlugin` 本地运行器），作为 `plugin` 的子路径，因此
  门面保持单一构建目标，不会与运行期类型漂移。
- **`policy`**：授权契约、作用域路径、任何查找之前的资源解析、
  自研 RBAC 求值器加上 `casbin` 适配器、
  ABAC 规则集、签名的策略包编译器，以及 HTTP 服务器的 `authorize`
  接缝所采用的数据面求值器。
- **`budget`**：预算强制执行的交付部分，包含带严格
  校验的版本化快照、三个窗口和锚定的预留键，以及
  对单个 `GatewayConfigBundle` 中 `budget` 小节的
  预校验安装（`installVerified()`，单飞且单调，无定时器）。配置包的
  Ed25519 签名是信任根：没有内部 HMAC、没有快照
  缓存，也没有 Redis 变更通道（统一 config-bundles 设计
  决策 3）。
- **`control`**：控制面。它拥有**开放、带类型的组织树**（一个 kind
  注册表、一个 `parent_id` 邻接表和一条物化路径）、成本中心
  与委托、基于 SQL 方言接缝的租户作用域存储、admin
  审计追踪、`/admin/*` API、admin SSO 往返、
  重启后存活的 admin 会话、预算标签/限制/例外
  表与签名快照路由、持久化的服务账号
  吊销、registry 配置包 API（v3 下的虚拟模型）、
  `key_entitlement` 投影（v3 下的每 VM 与总量空态守卫），
  以及它自己的监听器（`aifudogs control serve`）。它还在 `/console` 提供
  控制台构建产物，并拥有 loopback 引导交换、
  HttpOnly 会话 Cookie、CSRF/Origin 检查，以及控制台跟随的
  Cookie 认证事件流（D23）。
- **`console-app`**：管理控制台 SPA，用 React + TypeScript 写成，由
  Vite 构建到 `packages/console-app/dist`，包含 `--afd-*` 设计 token、
  区域/读数/浮层三种表面类型、四态组件，以及
  生成侧栏和能力闸门的页面清单（D22、D49、
  D57）。
- **`audit`**：规范 JSON、只追加 SHA-256 哈希链、
  头部检查点、`metadata_only` / `full_payload` 模式、SIEM 汇
  接缝（含 NDJSON-over-HTTP 汇，以及 Splunk HEC、Elasticsearch
  `_bulk`、Loki 和 Kafka 的驱动（D62；Kafka 的客户端由部署注入或安装），
  以及可重建查询索引。除 `node:crypto` 外无运行期依赖（D21）。
- **`native-sse`**：可选的 N-API 行遍历；纯 JS 回退始终
  存在。
- **`tokenizer`**：tokenizer 模式和一个冻结的契约
  （tokenizer-modes 设计）；它构建在 `core` 的 token
  估算之上，由 CLI 消费。以
  `@aifudogs/gateway-tokenizer`发布。
- **`i18n`**：区域解析、动态消息包加载器，以及
  英文 `locales/en.ts`。CLI、诊断和控制台都从一个包中读取
  每一条面向用户的字符串；添加一个区域就是一个文件。

`vendor/` 是 harness 打过补丁的 Cordis，重定作用域为 `@aifudogs`。它是
框架层，不是构建产物；`vendor/README.md` 是 manifest 和
补丁日志。

## 3. 请求路径

```
client
  │  Authorization: Bearer / X-Api-Key
  ▼
http route ──► runtime.admit(admission record)          ← auth plugins (D29)
  │              │  no principal ⇒ 401 / 503; no fiber is minted
  │              ▼
  │           request scope { principal, tenant }       ← minted after admission
  │
  ├─ opening phases: request → authorize → egressGuard → budget → compress →
  │   cacheLookup → route → upstream
  │
  ├─ provider dispatch (streaming): SSE scanner → canonical chunks
  │
  ├─ chunk hook (per chunk, in-process): guardrail.layer-1, guardrail.tool-calls
  │
  ├─ closing phases: complete → audit
  ▼
codec (OpenAI wire shape) ──► SSE writer (backpressure, heartbeat, X-Accel-Buffering)
  │
  └─ usage record ──► buffered ledger writer (off the hot path)
```

**已提议，尚未发布：** 审计 JSONL 追加、检查点发布和
L1 缓存写入也移出响应路径；`chain.append` 保持同步，
以便记录在 ack 时已在内存中。收尾路径有自己的设计记录，
并附有一份先例调研。

填充这些阶段的第一方集合是 `@aifudogs/gateway-first-party-plugins`；其
插件级依赖图在 §3.1 中。

`route` 阶段针对 registry 解析请求的名称，并记录
它选择的目标：provider、上游模型、凭据引用、区域。
`upstream` 阶段拨号**那个**目标；配置始终来自 registry 的
来源，绝不绕过它，因此响应头中声明的模型
就是实际被调用的模型。当路由产出一个有序候选列表时，
分类表称为 `failover` 的失败会遍历这个列表；
分类表称为 `retry` 的失败会在配置的预算内重新调用同一目标。一个目标
失败足够多次后会被冷却，下一个请求就不必再付出
相同的退避。

**模型地址（虚拟模型 v3）。** 客户端的 `model` 是两种
地址之一。`<provider>/<model>` 钉选一个 provider，没有故障转移；
`<virtual_model>` 命名一个 VM，其 1-N 个模型按
`upstreamRouting.strategy` 顺序遍历（`disabled` = 第一个符合条件的模型，
`round_robin` = 下一个符合条件的），每个模型的 provider 按 admin 顺序。
`<vm>/<model>`、裸模型 id、裸 provider 和三段路径
都是 `404`，且响应体相同。`authorize` 阶段对地址分类，检查
VM 形式对应的密钥 `virtualModels[]` 引用，将其展开为具体
`(provider, model)` 对，按密钥的 `M` 和操作的
能力过滤，并记录结果。`route` 阶段应用 VM 环和
轮询，且只能尝试已记录的对，因此回退永远不会到达
调用方无法直接命名的 provider。尝试单位是一个已声明的
`(provider, model)` 对，`maxAttempts` 默认为符合条件的对数量
（≤10）。只持有 `azure-us/gpt-4o` 的密钥可以调用 provider 形式，但不能
调用 `<vm>`，即使该 VM 只包含那个模型。被引用的 VM 不能被
清空（每个 VM 的 `|M_vm|`/`|O_effective_vm|` 守卫），此外还有总量的
`|M|` 规则。`canonicalId` 保持为报表身份（vendor/model）：它从不
被解析用于路由，也不可调用。

管道是一个请求作用域的 Cordis 纤程；每个阶段处理器按
**阶段 → 优先级 → 插件名**排序，失败由
插件声明的策略（`fail-closed`、`fail-open`、`skip`）隔离。

### 3.1 插件依赖图

这是 Cordis 插件图，不是包依赖图。没有任何第一方插件
import 另一个插件，也没有任何一个声明对另一个插件的 `ctx.inject` 服务依赖。
Cordis `inject` 表达的是服务可用性，不是请求
路径所需的优先顺序。因此这里的边只有两种：阶段顺序（实线）和请求作用域上的
类型化事实（虚线）。事实键和类型位于
`@aifudogs/gateway-plugin`（`src/facts.ts`），因此生产者与消费者
永远不共享同一个包。

```mermaid
flowchart TD
  identity["identity.*<br/>auth · 0"]
  policy["policy.bundle<br/>authorize · 0"]
  budget["budget.limits<br/>budget · 0"]
  compression["compression.extractive<br/>compress · 0"]
  cache["cache.lookup<br/>cacheLookup · 0"]
  cacheResponse["cache.response<br/>route · 10"]
  route["route.registry<br/>route · 0"]
  egress["guardrail.layer-1<br/>egressGuard · 0"]
  upstream["upstream dispatch<br/>(host)"]
  stream["guardrail.layer-1<br/>streamChunk · 0"]
  tools["guardrail.tool-calls<br/>streamChunk · 0"]
  pricing["pricing.rate-card<br/>complete · 0"]
  settle["budget.limits<br/>complete · 10"]
  audit["audit.chain<br/>audit · 0"]
  handler["HTTP handler<br/>(host)"]
  usage["provider usage block<br/>(host)"]
  cacheFacts["CacheFacts<br/>→ usage row"]
  compressionFacts["CompressionFacts<br/>→ usage row"]
  guardrailFacts["GuardrailFacts<br/>→ usage row + audit"]
  toolFacts["ToolCallFacts<br/>→ usage row + audit"]

  identity -->|"phase + scope"| policy
  policy -->|"phase"| budget
  budget -->|"phase"| compression
  compression -->|"phase"| cache
  cache -->|"phase"| route
  cacheResponse -->|"phase"| egress
  route -->|"phase"| egress
  egress -->|"phase"| upstream
  upstream -->|"phase"| stream
  stream -->|"phase"| tools
  tools -->|"phase"| pricing
  pricing -->|"phase"| settle
  settle -->|"phase"| audit

  identity -.->|"principal + tenant"| budget
  identity -.->|"principal + tenant"| cache
  identity -.->|"principal + tenant"| route
  identity -.->|"principal + tenant"| egress
  identity -.->|"principal + tenant"| stream
  identity -.->|"principal + tenant"| tools
  identity -.->|"principal + tenant"| pricing
  identity -.->|"principal + tenant"| settle
  identity -.->|"principal + tenant"| audit

  route -.->|"request.route"| pricing
  route -.->|"request.route"| audit
  budget -.->|"reservation"| settle
  pricing -.->|"BillingFacts"| settle
  pricing -.->|"BillingFacts"| audit
  egress -.->|"GuardrailFacts"| stream

  policy -.->|"PolicyDecision"| audit
  budget -.->|"BudgetFacts"| handler
  pricing -.->|"BillingFacts"| handler
  usage -.->|"request.usage"| pricing
  handler -.->|"auditResponse"| audit

  cache -.->|"prefixHash + eligibility"| cacheFacts
  compression -.->|"applied + token deltas"| compressionFacts
  cache -.->|"L1 decision → handler"| handler
  stream -.-> guardrailFacts
  tools -.-> toolFacts
```

两种边样式要分开读：

- **实线**：阶段表的顺序。`auth` 在 `authorize` 之前运行，后者
  又在 `budget` 之前运行，依此类推直到 `audit`。`upstream` 框是
  宿主的 provider dispatch；它不是插件。
- **虚线**：一个插件写入、另一个插件读取的类型化事实。
  `identity.*` 建立作用域，之后每个阶段都要读取它；
  `route.registry` 写入 `request.route`，由 `pricing.rate-card` 和
  `audit.chain` 读取；`pricing.rate-card` 写入 `BillingFacts`，由
  `budget.limits`（在 `complete` 阶段，优先级 10）和 `audit.chain` 读取。`budget`
  处理器留下一个预留，由同一插件的 `complete`
  处理器结算。

`cache.response` 按设计跨两个阶段：`route`（优先级 10）在
目标存在后记录 L1 命中决策，而 `complete`（优先级 10）在
响应转发后写入条目。插件的声明同时命名两者，因此
清单会同时报告两者。

事实分成三类。`budget.limits` 的 `BudgetFacts` 和
`pricing.rate-card` 的 `BillingFacts` 传给 HTTP 处理器，由它读取
并在 `audit` 阶段之前写入 `auditResponse`；`policy.bundle` 的决策
留在作用域上，由 `audit` 阶段本身读取。`cache.lookup` 的
`CacheFacts` 和 `cache.response` 的 `CacheDecisionFacts` 也传给 HTTP
处理器：前者搭载用量行（前缀身份、资格、断点
数量），后者决定是否调用 dispatch thunk。`guardrail.layer-1` 的最终
`GuardrailFacts` 和 `guardrail.tool-calls` 的 `ToolCallFacts` 传给 HTTP
处理器（用量行的 moderation 块）和 `audit` 阶段；后者把
模式、规则 id、脱敏计数、策略版本和终止写入
链接记录（D-C06-6）。出口护栏的 `GuardrailFacts` 也是
同一插件后续阶段在 `streamChunk` 读取的唯一事实，用来合并
两种表面的决策。宿主还写入 provider 用量块，由
`pricing.rate-card` 读取为 `request.usage`。详细的组合，
包括准入边界，见
插件组合设计。

### 3.2 逐文件的请求路径

§3 的管道位于 `packages/http`（数据面）、
`packages/plugin`（阶段引擎），以及
`packages/cli/src/serve.ts`（把它们连接起来的组合根）。

| 阶段 | 文件 | 关键代码 |
|---|---|---|
| 路由表 + 传输原语 | `packages/http/src/transport.ts` | `ROUTES`（l.21）、`readBody`（l.37）、`parseJson`（l.130）、`sendError`（l.70） |
| 组合根，在 `dsh-host-webserver` 上注册路由 | `packages/http/src/server.ts` | `defineGatewayServer`（l.365）、`server.register`（l.562–577） |
| 准入：在 body 之前、在作用域之前完成身份判定（D29） | `packages/http/src/admission.ts` | `withAdmission`（l.233）→ `runtime.admit`（l.193） |
| chat 管道：中止、开启阶段、L1 单飞、dispatch thunk、chunk 瀑布 | `packages/http/src/routes/chat.ts` | `createChatRoute`（l.175）、`serve()`（l.205）：`AbortController`（l.208）、`runtime.run(OPENING_PHASES)`（l.539）、`cacheDecision`（l.556）、单飞汇合（l.563）、上游源（l.605）、`runChunkWaterfall`（l.616） |
| 阶段引擎：全序、隔离、`admit()` | `packages/plugin/src/runtime.ts` | `CLOSING_PHASES`（l.228）、`OPENING_PHASES`（l.256）、`plan`（l.427）、`run`（l.561）、`admit`（l.618）、`handleFailure`（l.689） |
| 每 chunk 检查器 + 工具调用重组 | `packages/plugin/src/chunk.ts` | `runChunkWaterfall`（l.103）、`ToolCallAssembler`（l.173） |
| 默认第一方集合 | `packages/first-party-plugins/src/defaults.ts` | `firstPartyPlugins`（l.133） |
| `route` 与 `upstream` 阶段生产者 | `packages/first-party-plugins/src/route.ts` | `routePlugin`（l.277）、`upstreamPlugin`（l.387）；后者记录 dispatch thunk（l.394） |
| dispatch 接缝 | `packages/core/src/dispatch.ts` | `UpstreamDispatch`（l.34） |
| OpenAI 兼容 provider 适配器 | `packages/provider/src/openai-compatible.ts` | `createOpenAICompatibleDispatch`（l.264）：凭据（l.253）、出口（l.273）、`include_usage`（l.279）、SSE→规范 chunk（l.320） |
| SSE 写入器：背压、心跳、`X-Accel-Buffering: no` | `packages/http/src/sse.ts` | `SSE_HEADERS`（l.18）、`writeSSE`（l.41）、`withHeartbeat`（l.76） |
| 流式写入器：终止帧，绝不产生被截断的流 | `packages/http/src/streaming.ts` | `writeTerminal`（l.159）、`respondStream`（l.180） |
| 用量记录构建器 | `packages/http/src/usage-record.ts` | `buildUsageRecord`（l.297） |
| 端到端接线：dispatcher 缓存、重试/故障转移、插件、服务器 | `packages/cli/src/serve.ts` | `dispatchOf`（l.1165）、`upstreamPlugin`（l.4027）、`defineGatewayServer`（l.4146） |

这张表具体化了两件事：

- **身份在 body 之前决定。** `withAdmission` 针对仅含传输信息的记录
  运行 `runtime.admit()`，记录里只有 headers、客户端地址、
  代理判定和监听器。被拒绝的准入不会创建作用域，路由也从不
  解析未认证请求的 body。
- **结算由一条记录驱动。** `serve()` 的 `finish()` 运行
  收尾阶段（`complete` → `audit`），然后 `buildUsageRecord` 生成
  同一行记录，计价、指标、span、用量汇和访问日志都读它。
  因此面板不可能与它所汇总的账本行不一致。

## 4. 流式不变量

- 路径上任何地方都**不缓冲**（AP2）。SSE 响应携带
  `X-Accel-Buffering: no`；边缘参考配置是 `proxy_buffering off`。
- **背压是强制的**：`res.write()` 返回 `false` 时等待
  `drain`（或 `close`，以便断连时释放写入器）。
- **手写的字节级扫描器**，绝不用正则切分（R1）。一个不完整
  的行和一个不完整的帧都能跨越 chunk 边界存活。
- **终止帧始终存在**：截断、流中失败、护栏
  中止和被拦截内容，每种都以结构化帧结束。
- **取消**：每个请求一个 `AbortController`，传给 `fetch`，因此
  客户端挂断会销毁 provider socket。
- **用量以 provider 的块为准**（AP3）。缺失该块时标记为
  `estimated: true`，且 `priceBillable()` 拒绝为其开票。

## 5. 身份与计费

- 虚拟密钥形如 `sk-gw-<env>-<keyId>.<secret>`；只存储
  Argon2id 摘要。轮换保留双密钥重叠期。
- 主体链针对组织树校验；未知节点
  **拒绝请求**，而不是授予部分链；节点无法解析的凭据
  会在准入时被拒绝（D85）。
- 用量记录携带归因向量：组织、它被归因到的**那一个**节点
  （`orgUnitId`）、不可变的 `path` 快照、密钥绑定的
  预算标签（`budgetTagIds[]` 列表；今天的
  单数 `budgetTagId` 仍作为首标签别名）、密钥和
  主体。记录还携带 provider 用量块和结果。
- 账本是只追加的：单文件层用 JSONL，嵌入层用 SQLite 加
  `UPDATE`/`DELETE` 触发器。缓冲写入器让磁盘
  远离响应路径。
- 单元的预算上限是**其整棵子树的天花板**（D82）：
  预留会在每个祖先上取出。创建时规则要求子项上限
  不得超过父项未分配的余量，这条规则已设计但**未强制执行**；
  目前只交付了祖先预留。

## 6. 配置与部署

配置是 **YAML**，分布在两个文件里，各有一个归属者。缺失文件
回退到内置默认值，因此全新检出即可服务 mock provider。
网关文件的目标形态是
gateway-config 六键设计中的严格六键文档：
`bootstrap` 用于节点本地事实，然后是五个配置包小节。今天的加载器
仍接受扁平布局；`deployEnv` 已经是 bootstrap 字段，会回显
在 admin 设置响应和控制台顶栏中。所有权分层见
统一 config-bundles 设计。

| 文件 | 拥有 |
|---|---|
| `config/gateway.config.yaml` | `bootstrap` 事实（监听器、身份、控制面客户端、校验钉、审计信任根、tokenizer）以及五个小节：`deploymentConfig`、`accessPolicy`、`budget`、`modelRegistry`、`priceCatalog` |
| `config/registry.yaml` | 模型 registry：provider、模型、tier 与模型选择（`virtualModels`；`groups` 是保留一个版本的别名），也是 `modelRegistry` 的种子 |

这种拆分是刻意的。registry 成为独立工件后，
`models[]` 离开了部署配置：代数计数器跟踪它，
`ModelRegistry.applyBundle` 安装它。它不再是单独签名的
工件：在目标形态中，代是未签名的创作数据，
`modelRegistry` 小节由那一个配置包的签名来认证。模型只
定义一次，就在 registry 中，别处不再定义。这与 LiteLLM 记为
「为模型选择一个事实来源」的规则相同。

这两个文件必须一起走，而且要跟着**包**一起走：npm tarball 与便携资产
都会携带 `config/gateway.config.yaml` 以及它指向的 `config/registry.yaml`，
位置在 bundle 上一层，因此 bundle 相对自身解析它们
（`new URL('../config/gateway.config.yaml', import.meta.url)`）——和解析
`../package.json`、`../console/` 是同一手法。没有 `--config` 的命令先读工作
目录下的 `config/`，再读包自带的部署；显式 `--config` 永远按字面读取。正是
这一点让 `npm install -g aifudogs && aifudogs serve` 能启动，而不是因为缺少
身份直接拒绝。

```yaml
# config/gateway.config.yaml — target six-key shape
bootstrap:
  host: 127.0.0.1
  port: 8080
  deployEnv: prod
  dataDir: data
  ledger: data/usage.jsonl
  identityFile: data/identity.json
```

```yaml
# config/registry.yaml — the shape; the committed scaffold ships only `mock`
version: 1
providers:
  - id: omlx
    protocol: openai
    baseUrl: http://127.0.0.1:8000/v1
    # no credentialRef: a local route sends no authorization header at all
    region: local
    probe:
      enabled: true
      healthPath: /health
      required: false
models:
  - id: gemma-4-e4b-it-4bit
    capabilities: [chat]
    tiers: [balanced]
    targets:
      - provider: omlx
        weight: 1
```

`deploymentConfig.logging` 是普通日志策略的唯一归属地，管级别、
控制台格式、可选的 NDJSON 镜像（相对 `dataDir`，绝不相对 CWD）、
队列上限和关停截止时间。它属于部署策略，应用类别为
`restart`：部分小节继承默认值，非法值会成为一个
具名的启动失败。镜像按 UTC 日和大小轮转，并裁剪整个
保留分段。它是尽力而为的，丢弃也是可见的，但绝不是审计链、
计费账本或 span 日志的第二个归属地。脱敏在扇出之前对
调用方的快照运行一次，因此 prompt、body、认证头和密钥
永远不会到达任何汇（结构化日志设计）。

模型是一个逻辑实体，包含 `id`、`canonicalId`、能力、tier、计价、
可用性和它的 L0 `cache` 事实（`minPrefixTokens`、`increment`、`style`）。
它带有 `targets[]`，每个 target 命名一个 provider、一个上游模型、一个权重、一个
区域和健康状态。provider 只持有一个端点和一次凭据引用，
因此多个模型共享一个端点和一个密钥。客户端的名称与
provider 的模型 id 是不同字段；审计记录和
`X-Gateway-Model-Resolved` 报告实际运行的内容。

**虚拟模型与地址（v3，已发布）。** 客户端的 `model` 是一个
**模型地址**：`<provider>/<model>`（一个钉选，一个对）或 `<virtual_model>`
（该 VM 的环）。虚拟模型是一个具名、有序的 1-N 模型集合，每个
模型带一个 provider 顺序。它选择并排序现有的 `targets[]`，不
拥有 provider 事实（权重、区域、凭据、价格、健康留在
target 上）。VM 是 registry 数据：它随代一起校验；在
目标形态中，未签名的代随 `modelRegistry` 小节传输，
由那一个配置包的签名覆盖（已发布的记录仍携带 registry 配置包格式 3 加上
一个 Ed25519 签名）。控制 API 将其编辑视为改变访问权限的 registry
发布。密钥**实时**引用 VM：对在请求时刻
从生效的代展开，因此 VM 编辑会改变每个引用它的密钥，而无需编辑密钥。
因此，编辑会连同其引用密钥数量一起审计；如果编辑
会使某个引用密钥从该 VM 得不到任何对，或得不到任何操作，
它就会被拒绝（每 VM 守卫）。这些之外还有总量的 `|M|`/`|O_effective|` 规则。
VM 引用在被引用期间既不能删除也不能清空；`disabled` 是紧急停止。
`/v1/models` 返回密钥可以调用的地址：每个持有的 VM 一个条目，带上其 provider
备选，加上任何持有的 VM 未覆盖的对的 provider 地址；这个接口要求
`models:list` 操作。组概念及其 API 路径已退役
（`groups:`/`groups[]` 是保留一个版本的别名；旧路径返回 `410`）。
`canonicalId` 是**报表**身份，即用于在 provider 之间
对同一模型分组的 vendor/model 对，从不被解析用于路由，也
不可调用。

如果一代归控制面所有，控制面会把它持久化
在控制数据库中，并发布到
`GatewayConfigBundle` 的 `modelRegistry` 小节中。目标形态移除独立的 registry 签名器：
代是**未签名**的创作数据，与代数计数器和
内容摘要一起存储，加载时校验，仅由信封
签名认证（`controlPlane.config.publicKeys`，一个 `kid`）。已发布的
`controlPlane.registry.signingKey`/`kid`、`/admin/registry/stream` SSE 路由
和数据面 `registryRemote` 钉随之移除，遗留的签名
记录会迁移一次。没有配置包客户端时，数据面读取
`config/registry.yaml`。签名材料绝不从控制台或
发布 body 中接受。

YAML 是硬切割：JSON 读取器直接删除，而不是弃用，因为两个
解析器就是两个真相。无依赖的原型数据面仍遵守无依赖的
约定，但没有自己的 CLI；迁移的只有工作区。

部署路径：

| 路径 | 命令 |
|---|---|
| 源码 | `pnpm run build && ./packages/cli/bin/aifudogs.mjs serve` |
| 单文件 | `pnpm run build:standalone && ./dist/aifudogs serve` |
| 容器 | `docker build -t aifudogs/gateway:0.0.2 .`，然后 `docker run -p 8080:8080 aifudogs/gateway:0.0.2` |
| 原型数据面 | `pnpm run smoke`（15 项检查，进程内；无 CLI） |

容器镜像只包含单文件打包产物；运行期镜像没有
工具链（管理 SPA 属于控制面的构建）。**没有任何镜像被发布到镜像仓库**：
上面的标签是用本仓库的 `Dockerfile` 在本地构建的，所以 `docker pull` 会失败。
边缘参考配置在 `deploy/`。分步的启动、身份、上游
和测试客户端指南是 [`using-the-cli-and-test-client.md`](using-the-cli-and-test-client.md)；
两个平面的逐端点接口是 [`api-reference.md`](api-reference.md)。

## 7. 门禁

`pnpm run verify:all` 按顺序运行：

1. Cordis import 边界；
2. 包依赖规则、扁平的 `packages/<name>/` 布局，以及
   规范归属者登记表；
3. 源码字面量白名单；
4. 许可证白名单（生产闭包，含传递依赖）；
5. 仓库卫生审计；
6. vendor manifest 与 vendored 树审计；
7. 网关事件目录；
8. 护栏规则包检查；
9. 生成的 SQL 检查；
10. SSE 性能预算和网关开销预算（新增的 p50/p99、
    每 chunk 检查），各带一个 `--slow` 证明，表明该门禁能够失败；
11. 边缘配置 lint；
12. FOCUS 一致性检查；
13. 控制台的五个门禁：客户端漂移、闸门默认值、契约、打包
    预算和 mockup 同步；
14. 控制台无障碍 lint；
15. NOTICE 新鲜度检查；
16. header 审计、文档门禁和品牌标记检查；
17. SBOM 门禁（CycloneDX，完整组件闭包）；
18. 发布资产门禁：便携 tarball 与 npm 发布树都被暂存、解包并检查——解包后的
    bundle 回答 `--version`，两棵树都携带部署（`config/gateway.config.yaml`
    以及它指向的 `config/registry.yaml`）；
19. 插件 SDK 类型表面快照；
20. CLI `--json` schema 门禁；
21. Bun 环境、作用域键和已发布状态门禁；
22. 配置包线上契约与跨包配置包格式门禁；
23. 文档表面门禁和两个测试隔离门禁（import 别名、
    fork 隔离）。

这些门禁绑定的外部标准包括 FOCUS、CycloneDX、SPDX、OSV、
身份与审计背后的 RFC，以及各汇背后的 vendor API；
索引在 [`docs/specs/README.md`](specs/README.md) 中。

截至 2026-12-11，`bun run test` 在 608 个 spec 文件上运行 7,251 个用例
（7,065 通过 / 186 跳过），没有本地模型服务器
（旧的 8,178 / 553、带 oMLX 的 354 / 360 和 4,904 / 442 计数已过时）；
`AIFUDOGS_REQUIRE_NATIVE=1` 让原生绑定测试失败而不是回退。
推送/PR 的 CI 只运行 carriers 与 unit 通道；集成通道、完整套件以及
覆盖率 ratchet/diff 门禁在 nightly 工作流中运行。
nightly 运行真实的 Redis 服务，因此状态契约和双实例
无状态测试在那里永远不会跳过。

### Redis 测试

三个实现共享一个契约：内存状态、基于最小内存桩的 Redis 状态，
以及基于 `ioredis-mock` 的 Redis 状态。
桩用于故障注入，没有 `EVAL`；因此受限预留
路径在真正重要的地方得到了证明：针对真实 Redis，在限额下发起 50 个
并发预留。预留 id 是 UUID，因此两个
网关实例不会碰撞。

## 8. 尚未构建的部分

阶段 0 结束时还有四项差距。
其中三项已经发布：控制面配置包
（`packages/control/src/bundle.ts`）、联合 JWT 校验
（`packages/identity/src/federated.ts`，由
`packages/cli/src/identity-stack.ts` 接线）和企业控制台视图
（`console-app` 的 17 屏清单）。有一项已记录的偏差仍然存在：没有
`dsh-storage` 账本后端，因为只追加不是 KV 的一个面。账本
是 `node:sqlite` 加上 JSONL 写入器
（`packages/accounting/src/ledger.ts`）。

有一个破坏性发布**已决策并部分构建**：开放组织树
（D80–D87，开放组织树设计）。它把
固定的五级组织词汇替换为带类型、可写的 kind 注册表，并使
凭据恰好命名**一个**节点。带类型的注册表及其写入路径
（`POST /admin/org/kinds`）、单节点凭据，以及节点无法解析的凭据
在准入时被拒绝，这些都已交付。因为组织树和密钥
记录在同一个签名配置包中传输，该发布带有一个显式的配置包
**`formatVersion`**：数据面拿到它不支持的格式时
整体拒绝该配置包，保留其最后已知良好的代，并失败关闭。
整个集群绝不会在升级到一半时陷入认证中断。本地身份
文件位于 `version: 2`，并原地迁移。有两项决策尚未交付：
D82 的创建时天花板规则（只强制祖先预留）和
D83 的单元默认预算标签（密钥的标签是显式发放的）。四个
固定 id 作为弃用的遗留字段继续存在。预算快照
不受影响：它不携带凭据。


## 9. 运维陷阱

从 `AGENTS.md` 移出，以保持 agent 策略文件精简；规则
本身未改变。

**插件顺序。** `definePlugin({ name, phase | phases, priority, onError, apply })`
按**全序**运行处理器：阶段 → 优先级 → 插件名。注册顺序
因此永远无关紧要；每次抛出都按插件的
策略隔离，并报告给错误汇。

**Vendoring。** `vendor/` 是 harness 树的副本，不是 fork：从
[`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) 的检出中复制
`vendor/<name>`，然后 `bun run rescope:vendor` →
`node scripts/prepare-vendor.ts` → 重新应用补丁日志 → 更新
`vendor/README.md` → `pnpm run verify:all`。每一处分歧都需要在补丁日志中有一个稳定的 ID，
门禁会检查每个 ID 都命名一个存在的文件。

**单实例陷阱。** `@deepseek-ai/dsh-scope` 以 harness 的
Cordis 作用域为 peer。如果该 peer 从 registry 解析，就会存在**两个 Cordis 实例**，
作用域过滤器的模块本地符号会静默停止过滤，
结果是每个监听器都被准入。`pnpm-workspace.yaml` 将作用域 override 为
`link:vendor/cordis`，根依赖同一个 link，且 `vitest.config.ts`
内联 `dsh-scope`，使其框架 import 使用同一个别名。
`packages/plugin/tests/instance.spec.ts` 证明了这一性质。

**打过补丁的 node-gyp。** tar 8 移除了 `extract()` 的流式形式，但 node-gyp 13
仍把 headers 下载流经过校验和变换后管道进它，因此冷 `--devdir` 会以
`extract needs input or file` 失败。`patches/node-gyp@13.1.0.patch` 把流交给
使用 `fs/promises` 的 `Unpack`，Docker 构建阶段在
`pnpm install --frozen-lockfile` 之前复制 `patches/`。升级 node-gyp 或 tar
会使该陷阱复现，直到在冷 devdir 上重新验证 `bun run build:native`。
