# 企业级 LLM AI 网关 —— 产品与架构设计

aifudogs 企业级大模型网关（LLM gateway / AI gateway）的产品与架构设计：虚拟密钥、
预算、分摊结算、护栏与审计。

> **更新（2026-11-26）。** 数据面状态看板已移除；控制面 SPA（D16）现在是唯一的浏览器控制台，见移除计划。下文分阶段的控制台任务属于历史记录。

**项目名称：** `aifudogs`
**状态：** 设计记录；建成后的实际状态记录在 [`architecture.md`](architecture.md) 中，已知偏差会就地标注。
**日期：** 2026-11-10
**范围：** 产品特性 + 系统架构。本文档不含实现内容。

---

## 文档地图

本文档是战略与设计记录。建成后的包图与请求路径见
[`architecture.md`](architecture.md)，HTTP 接口见
[`api-reference.md`](api-reference.md)，运维指南见
[`using-the-cli-and-test-client.md`](using-the-cli-and-test-client.md)。

---

## 目录

1. [背景与前期研究](#1-背景与前期研究)
2. [战略与定位](#2-战略与定位)
3. 目标、非目标与角色（§3）
4. [产品特性地图](#4-产品特性地图)
5. [系统架构](#5-系统架构)
6. 插件架构 —— Cordis（§6）
7. [请求生命周期与性能预算](#7-请求生命周期与性能预算)
8. Node.js 数据面工程约束（§8）
9. [数据模型](#9-数据模型)
10. [API 接口面](#10-api-接口面)
11. [安全模型](#11-安全模型)
12. [可观测性](#12-可观测性)
13. 打包：OSS 核心与企业版（§13）
14. [交付路线图](#14-交付路线图)
15. [风险](#15-风险)
16. [待决问题](#16-待决问题)
17. 附录 A —— 合规映射（附录 A）
18. 附录 B —— 研究来源（附录 B）

---

## 1. 背景与前期研究

本设计综合了四份研究：

| 来源 | 贡献 |
|---|---|
| 内部市场与产品全景调研（2026） | 企业 LLM 网关市场分析：需求驱动因素、市场规模测算、产品全景（商业 + OSS）、六个新产品机会、六层参考架构 |
| 内部网关架构综述（2026） | 网关/代理架构综述（NGINX/Kong/APISIX/Envoy/Traefik）、抽象出的插件设计最佳实践、LLM 特有的网关设计约束、四平面/两层参考架构 |
| OSS 组件复用分析 | 按层梳理可采纳的开源组件，附许可证、成熟度与自建还是采纳的结论 |
| Cordis 插件架构研究 | 基于源码的 Cordis 分析、它在 `deepseek-harness` 中约 380 个包规模上的使用，以及业界扩展模型综述 |

### 1.1 项目是一个新仓库

网关是**一个独立的 git 项目**，拥有自己的 Apache-2.0 许可证边界、NOTICE、SBOM 和发布节奏，不是 `deepseek-harness` 内的一组包。复用 harness 代码与 Cordis 框架的机制（通过 npm 导入、通过带补丁日志的 vendor 源码，以及两者各自如何挺过未来的上游 rebase），连同这样做的理由与仓库布局，都在 仓库与复用策略 中。

### 1.2 带入本设计的关键发现

**市场。** LLM 网关市场增长迅速（平台细分 2026 年约 $4.2B，CAGR 约 27%；更窄的网关细分 CAGR 约 47%），但厂商格局正在激烈整合：Portkey 被 Palo Alto Networks 收购（$140M，2026 年 5 月完成，现为 Prisma AIRS AI Gateway），Helicone 被 Mintlify 收购，TensorZero 已归档，Pydantic AI Gateway 并入 Logfire，Envoy AI Gateway 更名为 Agent Router 并退出 CNCF。Gartner：到 2028 年，构建多模型应用的团队中有 70% 会使用 AI 网关，相比 2025 年的 25% 上升。该细分市场预测从 $251M（2026）增至 $429M（2027），+70.9%。

**架构层面。** LLM 网关并不等同于挂了一个 AI 插件的通用代理。有三个属性使继承而来的 API 网关假设失效：

1. **流式保真与检查深度**：如果拒绝查看流的内容，就无法在其中做 PII 脱敏或 token 计数；而缓冲一条流是正确性失败，不是性能退化。
2. **基于 token 的计量**：一次请求可能消耗另一次请求 1000 倍的容量，此时按请求数限流实际上没有意义。
3. **单请求成本差异**：可达数量级之差，根源是供应商按不同倍率对缓存类别计费。

**插件设计。** 从 NGINX/Envoy/Kong/APISIX/Traefik 抽象出的最佳实践：不可变的薄核心拥有生命周期与阶段顺序；无状态插件；窄的、经 schema 校验的契约；声明式排序；执行模型与延迟/隔离权衡相匹配；可观测性作为一等插件要求。**Cordis 研究表明业界尚未收敛到单一答案**：Bifrost 弃用了 Wasm，Portkey 转向捆绑插件 + webhook，Kong 转向声明式 AI Policies；主导模式则是*声明式配置加一个窄小、边界良好的进程外扩展点*。

---

## 2. 战略与定位

### 2.1 护城河在哪里

路由本身已是商品：OpenAI 兼容协议是事实标准，OpenRouter/LiteLLM/Portkey 都在提供它。在"更多模型"或"更快路由"上竞争注定要输。

可防御的位置，按强度排序：

1. **开箱即用的合规套件。** 研究明确指出*没有任何厂商交付这个*。中国的网关（阿里、百度、火山、Higress）各自交付的只是*积木*（内容审核、水印参数、审计 API），但每一家在端到端标识、证据打包和可证明的不可篡改性上都有据可查的缺口。这是一片蓝海，受监管的垂直行业（金融、医疗、政府）尤其如此。
2. **计费正确性 + 部门级分摊结算。** 多数网关仍在做朴素的 `input + output` 成本计算。把供应商缓存类别语义做对，以及把*共享成本分摊*做对，既不光鲜又价值极高，而且尚未解决。FOCUS v1.4（2026 年 6 月）刚刚补充了相应的标准列。
3. **Token 效率。** 增长最快的品类：提示压缩、前缀缓存亲和、语义缓存。

### 2.2 产品姿态已确定

**开源核心 + 商业企业版。**

| 层 | 许可证 | 理由 |
|---|---|---|
| 数据面（代理、路由、插件 SDK、流式核心） | Apache-2.0 | 驱动采纳；插件 SDK 是生态护城河 |
| 控制面（多租户 SaaS、FinOps、合规） | 商业 | 价值所在：OSS 核心无法承载的合规证据、分摊结算、SLA |

维护者风险：买家会把项目是否有人维护当成基本选型标准，而 OSS 核心背后的商业实体本身就是一种缓解。

### 2.3 目标细分市场

| 细分市场 | 主要需求 | 特性权重 |
|---|---|---|
| 受监管企业（金融/医疗/政府） | 合规、审计、数据驻留、本地部署 | P2（合规）、P1（认证）、P4（自托管） |
| 多团队产品组织 | 成本归因、预算强制执行 | P1（计费）、P0（路由） |
| 平台/AI 基础设施团队 | 治理、模型生命周期、扩展 | P0（路由）、P5（插件/MCP） |
| 智能体与编码工具 | Token 效率、限流、流式 | P0、P3（缓存/压缩） |

### 2.4 总体架构原则

这些约束在每一层、每一种部署上都会被校验。它们不是愿景；每一条都有具体后果，也都有负责它的组件。

| # | 原则 | 后果 | 负责方 |
|---|---|---|---|
| **AP1** | **网关必须能在标准 L7 负载均衡器之后水平扩展，并且无论哪个实例服务某个请求，结果都必须正确。** | 数据面是无状态的：预算、计数器、缓存和用量记录都在 Redis/Postgres 中。**因此不需要粘性会话**：没有亲和、没有 cookie、没有 `ip_hash`。边缘层是可替换的基础设施（NGINX、HAProxy、Envoy、云 LB 或某个 Gateway API 实现）；网关从不依赖它是哪一个。 | 边缘与负载均衡 |
| **AP2** | **流式保真是正确性属性，不是性能属性。** | 缓冲一条流是正确性失败，不是慢路径。客户端到供应商之间的每一层（网关、LB、CDN）都必须原样透传字节。边缘层获得 `proxy_buffering off`、基于连接数的路由方法和提高的读超时，网关发出 `X-Accel-Buffering: no`，使该要求随响应一起传播。 | 边缘与负载均衡、供应商代理与路由 |
| **AP3** | **供应商上报的用量是计费事实。** | 自己计数 token 只用于预检*估算*。每一个成本数字都可追溯到供应商的 usage 块，按 token 类别归一化，用带生效日期的价目表定价，并盖上限目表版本号以便可重算。 | 计费与分摊结算 |
| **AP4** | **复用的开源代码保留其来源。** | 每个复用组件都在 NOTICE 清单中声明其来源 URL、许可证和版本。Vendor 的代码保留自己的许可证文本和头部。版权声明永不剥离，vendor 的 git 历史永不压缩。 | §13.4 |
| **AP5** | **项目的许可证边界是 Apache-2.0。** | 对企业采纳足够宽松，带明确专利授权，且与入站的 MIT/BSD/Apache-2.0/Cordis/许可证集合兼容。每个依赖都必须在允许清单上；AGPL、SSPL、Unlicense 和 BSL 被排除。 | §13.5 |
| **AP6** | **任何网关模块都不得直接导入插件运行时。** | 对组合运行时的所有访问都通过适配器/SDK 边界。一次运行时升级只触及一个包。 | 插件运行时 |
| **AP7** | **核心是不可变的薄骨架；能力是插件。** | 每个横切行为（认证、预算、路由、缓存、压缩、DLP、审计）都是一个插件，带声明的阶段、声明的失败策略和可逆的注册。 | 插件运行时 |
| **AP8** | **降级要可见，绝不静默。** | 每条失败路径都要留下*它*降级的记录：决策上的 `degraded` 标记、`fail-open`/`fail-closed` 计数器、`plugin_error` 指标。一个静默失去保护的会话，比一个明确报错的会话更糟。 | 内容安全与审计、插件运行时 |

---

## 3. 目标、非目标与角色

### 3.1 目标

| ID | 目标 | 成功度量 |
|---|---|---|
| G1 | 所有模型访问的单一 OpenAI 兼容入口；应用代码中零供应商凭证 | 100% 的组织流量经过网关 |
| G2 | 按部门的成本可见性与可强制执行的预算，精确到 token 类别 | 分摊结算与供应商发票对账误差在 0.5% 以内 |
| G3 | 企业级身份：SSO/SCIM、委派管理员、按主体策略 | 100% 的人类用户联邦化；应用代码中无共享密钥 |
| G4 | 完整的四层缓存 + 压缩以削减支出 | 每租户可衡量的单任务成本下降 |
| G5 | 双向内容治理，附防篡改审计 | 在中文类别测试集上拒答正确率 ≥95%；审计链可被独立验证 |
| G6 | 无需 fork 即可扩展：插件、供应商适配器、策略包 | 新供应商适配器是第三方 PR；新合规制度是一份配置产物 |

### 3.2 非目标（v1）

- 不是面向非 LLM 流量的通用 API 网关。
- 不是模型服务引擎。Tier 2 *路由到* vLLM/SGLang；它不替代它们。
- 不是智能体运行时。它治理智能体流量；它不托管智能体。
- 不是通用可观测性产品。它发出 OTel；不替代你的 collector。
- v1 没有 Wasm 插件层，修正后的推理见 §6.5。
- 不做 GPU 集群生命周期管理（Kubeflow/Volcano）；Tier 2 只路由到已纳管的端点。
- 不是对单体仓库中供应商抽象、token 计量、上下文压缩、存储或作业系统的重新实现。**网关是一个新仓库（`aifudogs`），其中的包通过 npm 导入与 vendor 方式构建在它们之上。**

### 3.3 角色

| 角色 | 需求 | 主要界面 |
|---|---|---|
| 平台工程师 | 部署、扩缩、扩展、调试 | OSS 数据面、插件 SDK、OTel |
| 安全/合规官 | 策略、证据、审计、驻留 | 控制面、策略包、审计导出 |
| 财务 / FinOps | 分摊结算、预算、差异分析 | 对账单、FOCUS 导出、告警 |
| 团队负责人 / 预算负责人 | 我的支出流向哪里；能否提高额度 | 仪表盘、配额自助服务 |
| 应用开发者 | 稳定 API、良好的错误、快速迭代 | OpenAI 兼容 API、SDK、文档 |
| 审计员 | 可复现的证据 | 哈希链审计账本、报送证据包 |

---

## 4. 产品特性地图

### 4.1 十大支柱

| # | 支柱 | 核心能力 | 层级 | 深度设计 |
|---|---|---|---|---|
| 1 | **统一模型访问** | OpenAI 兼容 API + 原生透传。供应商适配器、模型注册表、别名、版本、快照、层级。 | OSS | 供应商代理与路由 |
| 2 | **路由与韧性** | 加权/优先级路由、按层级路由、带错误类别区分的回退、灰度与加权迁移、熔断、批处理/异步队列、区域固定。 | OSS | 供应商代理与路由 |
| 3 | **身份与访问** | OIDC/SSO、SCIM、服务账户、虚拟密钥、工作负载身份、RBAC + ABAC、IP 允许清单、密钥轮换、委派管理员。 | Ent | 身份与访问 |
| 4 | **配额与预算** | 层级化限额、基于 token 的 RPM/TPM、支出上限、软告警与硬阻断、临时提额、先预留再结算。 | Ent | 计费与分摊结算 |
| 5 | **计费与 FinOps** | Token 类别成本引擎、带生效日期的价格目录、分摊结算、分摊策略、FOCUS 导出、发票对账。 | Ent | 计费与分摊结算 |
| 6 | **缓存与成本优化** | L0–L3 缓存、提示压缩、前缀纪律 lint、缓存经济学顾问。 | OSS（L0/L1）/ Ent（L2/L3） | 缓存、压缩 |
| 7 | **内容安全与 DLP** | 双向、三层审核、可中断的流式检查、PII 脱敏、注入防御、标识。 | Ent | 内容安全与审计 |
| 8 | **审计与合规** | 防篡改哈希链账本、WORM 存储、实名关联、保留策略、SIEM 导出、报送证据包。 | Ent | 内容安全与审计 |
| 9 | **可观测性** | OTel GenAI 语义约定、TTFT/ITL 分位数、缓存命中率、回退率、审核延迟、成本仪表盘。 | OSS（OTel）/ Ent（UI） | §12 |
| 10 | **管理与开发者体验** | `aifudogs` CLI（serve / admin / doctor / config / keys / vendor）、浏览器控制台（控制面 SPA，D16）、管理视图、密钥自助、受治理的对话门户、插件 SDK + 注册表、OpenAPI + SDK、请求重放。 | OSS（CLI）/ Ent（控制台） | CLI 与控制台、Web 管理控制台 |

### 4.2 需求追溯

| 来自需求简报的要求 | 支柱 | 深度设计 |
|---|---|---|
| 代理到各种 LLM 模型 | 1, 2 | 供应商代理与路由 |
| 按部门/团队计费 | 5 | 计费与分摊结算 |
| 面向不同用户的认证 | 3 | 身份与访问 |
| 支持 K/V 缓存 | 6 | 缓存（L0/L1/L2/L3） |
| 压缩 | 6 | 压缩（C1–C4） |
| 出站内容审查和/或审计 | 7, 8 | 内容安全与审计 |

### 4.3 特性优先级

```
P0 (must ship to be usable)     P1 (must ship to be sellable)     P2 (differentiator)        P3 (efficiency)
─────────────────────────       ─────────────────────────────     ────────────────────       ─────────────────
Unified proxy + adapters        Multi-tenant control plane        Compliance engine           Cache L2/L3
Model registry + tiers          SSO/SCIM + RBAC                    DLP + moderation             Compression
Virtual keys                    Budget/quota hierarchy             Tamper-evident audit        Prefix linter
Usage ledger (token-class)      Chargeback + FOCUS                Labeling + watermark        Cache economics
Cordis plugin runtime           Admin console                     Review + appeals            Canary/A-B
Streaming passthrough           Cost dashboard                    Policy packs (CN + Global)  MCP gateway
```

---

## 5. 系统架构

### 5.1 四个平面，两条数据路径层级

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  EDGE TIER  —  replaceable L7 load balancer (NGINX / HAProxy / Envoy / cloud) │
│                                                                              │
│  TLS termination · least_conn routing · health checks · graceful drain       │
│  proxy_buffering off · raised read timeout · X-Accel-Buffering: no            │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │
                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  CONTROL PLANE  —  SaaS, multi-tenant, HA                                    │
│                                                                              │
│  Admin Console │ Identity (OIDC/SSO/SCIM) │ Org·Dept·Team·Cost Centers     │
│  Policy Packs (CN | Global) │ Price Catalog │ Budget Engine │ Plugin Reg.   │
│  Routing Config │ Compliance Templates │ Billing & Chargeback Engine         │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │
                │   Signed, versioned policy bundles (xDS-style incremental push)
                │◄───────────────  control-plane-issued data-plane config
                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  DATA PLANE — TIER 1:  Edge Gateway  (customer VPC / on-prem)                │
│                                                                              │
│  Cordis runtime:                                                            │
│  [Request] → [Auth] → [Authorize] → [Egress Guard/DLP]                       │
│            → [Budget] → [Compress] → [Cache L0/L1] → [Route]                 │
│            → [Upstream] → [Stream Inspector] → [Complete] → [Audit Emit]     │
└───────────────┬──────────────────────────────────────────────────────────────┘
                │  (self-hosted inference only)
                ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  DATA PLANE — TIER 2:  Model-Serving Gateway  (optional)                    │
│                                                                              │
│  Model Registry Sync │ Prefix / KV Indexer │ Affinity Router                │
│  vLLM (Automatic Prefix Caching) · SGLang (RadixAttention)                  │
│  Disaggregated Prefill / Decode awareness                                   │
└──────────────────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────────────────┐
│  ASYNC PLANE  —  Observability + FinOps + Audit Ledger  (never on hot path)  │
│                                                                              │
│  OTel Collector │ Usage Ledger (append-only) │ Aggregates │ Chargeback      │
│  Tamper-Evident Audit Chain │ WORM Object Store │ SIEM Fan-out              │
└──────────────────────────────────────────────────────────────────────────────┘
```

**两条数据路径层级的理由。** 把*外部访问治理*（Tier 1）与*模型服务内部*（Tier 2）分开，平台团队就能轮换 vLLM 副本、改变 prefill/decode 拓扑，或升级模型快照，而不必触碰面向客户的网关。纯云部署下，Tier 2 收缩为一个逻辑路由层。

**四个平面的理由。** 异步平面被有意放在请求路径之外。审计写入、成本聚合和分摊结算收口，历来是网关延迟与可用性相互耦合的主要来源；把它们隔离之后，慢的审计存储就不会拖慢 TTFT，账单回填也不需要重启数据面。

### 5.2 与 `deepseek-harness` 的关系

**网关是一个独立仓库（`aifudogs`），通过导入和 vendor 方式复用 harness 的代码，而不是 harness 单体仓库内的一组包。** 这是本方案中最具决定性的一个决策，因为它把一大部分"自建"转化为"组装"，同时保持两个产品的许可证边界、发布节奏和安全姿态彼此独立。复用机制（T1 npm 导入 / T2 vendor 源码 / T3 拒绝）在 仓库与复用策略 中。

| 既有包 | 复用于 |
|---|---|
| `@deepseek-ai/cordis`（vendored） | Tier 1 组合运行时，见 §6 |
| `dsh-host-webserver` | HTTP 基座：`register({kind, path, handler}) → disposer`、精确/前缀路由、已排除 `text/event-stream` 的 gzip |
| `dsh-llm` | `LlmAdapter` 抽象基类、`llm/stream` 瀑布接缝、`StreamChunk`、`TokenUsage` |
| `dsh-llm-pi-ai` | 三个协议适配器（`openai-completions`、`openai-responses`、`anthropic-messages`）背后的 45+ 供应商，**不在本仓库的依赖闭包内**（D3，2026-11-12 更正）；已交付的路线是经由一个 OpenAI 兼容适配器的本地优先 |
| `dsh-llm-retry` | 品牌化的重试策略、`RateLimitError` 语义 |
| `dsh-token-meter` | Token 计量、`route-pricing.ts`（`priceSurface`）、用量投影 |
| `dsh-compaction*` | 上下文压缩；压缩类型 C2 已存在 |
| `dsh-credentials*` | 凭证解析与密钥引用 |
| `dsh-storage*` | 存储抽象；`storage-sqlite` 是 OSS 单二进制后端 |
| `dsh-otel` | OTel 导出（包名是 `dsh-otel`，不存在 `dsh-telemetry-otel`） |
| `dsh-jobs*` | 异步平面的作业队列抽象 |
| `dsh-scope` | `ScopedLayers`，作用域遮蔽原语 |
| `dsh-api-remote-access` | `ctx.remoteAccess.decide()`，默认拒绝的访问控制 |
| `dsh-api-gateway` | `callResources()`，任何查找之前的资源解析 |
| `dsh-mcp-*` | MCP 客户端/管理器/资源，P5 工具治理界面 |
| `dsh-host-plugin-inventory` | 供合规证据包使用的插件清单 |
| `dsh-tool-call-timeout-policy`、`dsh-repeat-tool-reminder`（`packages/guard/*` 组） | Guard 式策略先例；组名是 `guard`，包名并非 `dsh-guard/*` |

**按建成状态，其中只有三个在依赖闭包内：** `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-host-webserver` 和 `@deepseek-ai/dsh-scope`，外加 vendor 的 Cordis 树。其余只是设计上的复用候选：`dsh-storage`、`dsh-compaction`、`dsh-token-meter`、`dsh-otel`、`dsh-credentials`、`dsh-jobs`、`dsh-api-*`、`dsh-mcp-*`、`dsh-llm-retry` 和 `dsh-llm-pi-ai` 都**不是**依赖，它们本应提供的能力要么已在树内自建，要么缺失（§13.1、§12.2）。

**这对方案意味着什么。** `accounting` 的 token 类别模型已存在（`TokenUsage` 携带 `cacheReadTokens` 和 `cacheWriteTokens`）。`compression` 的 C2 已存在（`dsh-compaction`）。`provider` 包的供应商覆盖原本预期来自 pi-ai 的 45+ 供应商，但 pi-ai **不在本仓库的闭包内**（D3，2026-11-12 更正）：已交付的适配器仅支持 chat，且本地优先。构建工作量集中在研究预测的那一处，也就是**在中间**：token 类别的*解释*、分摊结算的分配、合规包、流式检查器和插件契约。

### 5.3 控制面 ↔ 数据面契约

| 属性 | 决策 |
|---|---|
| 传输 | 通过 HTTPS 拉取签名的 `GatewayConfigBundle`（单个 JSON 信封）。设计中的长连接 gRPC / HTTP/2 双向流**未构建** |
| 粒度 | 数据面拉取**签名的策略包**，按其租户/区域/角色划定作用域；增量推送已设计但未构建 |
| 版本 | 单调递增的配置包版本 + etag；数据面上报它正在服务的版本 |
| 漂移处理 | 数据面上报其生效版本；控制面检测并纠正漂移 |
| 降级模式 | 控制面不可达时，数据面使用最后一次已知良好的配置包继续服务 |
| 失败放行与失败关闭 | 按租户设置（默认：路由/策略失败放行，认证与预算失败关闭） |
| 生成语义 | 配置包**仅在整代有效时**发布。部分有效的生成永不可见。复用 `LlmRuntime.registerAdapter(...).replace(providers)` 实现原子路由切换。 |
| 密钥材料 | 供应商凭证解析为密钥存储引用；数据面通过密钥存储、使用工作负载身份解引用 |

### 5.4 复用的 OSS 组件

完整调研在OSS 组件复用分析中。采纳与自建结论汇总如下：

| 层 | 覆盖率 | 采纳 | 自建 |
|---|---|---|---|
| 供应商适配器 | ~80% | `dsh-llm` 的 `LlmAdapter`（`pi-ai` 本身不在闭包内，见 D3） | 网关特有的策略层 |
| 流式 / SSE | ~70% | `eventsource-parser`（参考 + 回退）、`better-sse`（出站）、`partial-json-parser-js` | 手写 Buffer 扫描器（热路径） |
| 分词 | ~75% | `gpt-tokenizer`、`@lenml/tokenizers`、`js-tiktoken` | 无；但分词结果**绝不**用于计费 |
| HTTP | ~90% | `undici`（含 `ProxyAgent`、用于 Kerberos 的 `proxy-agent-negotiate`） | 无 |
| 身份 | ~90% OIDC / 自研 SCIM | `jose`、`openid-client`、`node-saml`/`samlify` | 主体链、自研 SCIM 服务与 PATCH（D20） |
| 授权 | ~85% | `casbin` v5.51.1（仅作适配器）、`@cedar-policy/cedar-wasm`（企业版选项） | **默认的自研求值器**与 ABAC 规则集（D17） |
| 定价 | ~85% | `@pydantic/genai-prices`（JS 包，带日期历史） | SKU 抽象、倍率组合、价目表版本化 |
| FinOps 导出 | ~40% | FOCUS v1.4 schema | 导出器 + 分配算法 |
| 审计 | ~60% | `@pametan/audit-log`、规范 JSON 哈希、Sigstore | 账本、检查点、验证服务 |
| **内容安全** | **~25%** | `openredaction`（570+ PII 模式）、经由 ONNX 的 DeBERTa v2、NeMo Guardrails（sidecar）、Azure AI Content Safety | **分层引擎、策略模式、中断语义、合规包** |
| 语义缓存 | ~70% | `pgvector` + `pgvector-node` | 缓存策略 + 安全语义 |
| 压缩 | ~60% | `@atjsh/llmlingua-2`、`dsh-compaction*` | 抽取式阶段 1、安全感知阶段 4 |
| 插件运行时 | ~70% | **Cordis**（Tier 1）、Extism（Tier 3，后期） | 阶段层、失败策略、请求作用域、Tier 2 契约 |
| 队列 | ~90% | `dsh-jobs`、`bullmq` | — |
| 可观测性 | ~80% | `dsh-otel`、OTel JS、OpenInference JS | GenAI span 发出 |
| 管理控制台 | ~50% | 以 Backstage 作为*范例*（非依赖）；shadcn/ui | 控制台本身 |
| **边缘 / 负载均衡** | **~95%** | **NGINX OSS**（BSD-2）、**NGINX Gateway Fabric**（Apache-2.0）、HAProxy（MIT）、Envoy（Apache-2.0）、Kubernetes Gateway API（Apache-2.0） | 参考配置、Kubernetes 清单、流式探测 |
| 本地推理 | ~80% | **oMLX**（Apache-2.0）、Ollama（MIT）、vLLM/SGLang（Apache-2.0）、llm-d（Apache-2.0） | 供应商路由、前缀亲和打分器 |
| **许可证审计** | — | 每个依赖都在 Apache-2.0 兼容的允许清单上 | NOTICE 清单、允许清单门禁、SBOM |

**"采纳"列是研究结论，不是已交付的依赖闭包。** 已交付的外部依赖是 `casbin`、`eventsource-parser`、`gpt-tokenizer`、`hash-wasm`、`ioredis`、`jose`、`openid-client`、`@pydantic/genai-prices`、`js-yaml`、`fflate`，外加控制台的 React/exceljs/pdfkit 技术栈；`better-sse`、`partial-json-parser-js`、`@lenml/tokenizers`、`js-tiktoken`、`undici`、`node-saml`/`samlify`、`@cedar-policy/cedar-wasm`、`openredaction`、ONNX 模型、`pgvector`、`@atjsh/llmlingua-2` 和 `bullmq` 都不是依赖。点名它们的行描述的是目标，不是构建结果。

**许可证纪律。** AGPL/SSPL/BSL 项目（theopenco、croits/llm-gateway、Permify、NocoBase、Directus）仅作参考，见OSS 组件复用分析。`scim-patch`/`scimgateway` 已**由 D20 移除**：SCIM 完全自研，因此那个 Unlicense 依赖及其 CVE 历史都不在闭包内。CI 强制：许可证允许清单、`osv-scanner`、每次发布的 SBOM。

### 5.5 组件清单

> **仓库与打包。** 上面的组件清单映射到仓库与复用策略的包布局，那份策略同时决定了哪些组件通过 npm 导入消费、哪些以源码 vendor 引入。

| 组件 | 部署 | 技术 | 职责 |
|---|---|---|---|
| 边缘 / 负载均衡 | 客户 VPC / 本地 | NGINX OSS、NGINX Gateway Fabric、HAProxy、Envoy 或云 LB | TLS 终止、连接路由、健康检查、排水、流式安全的代理配置。**可替换，网关不依赖它。** |
| 网关数据面 | 客户 VPC / 本地 | Node.js（TypeScript） | L7 代理、流式、路由、内联策略、用量归一化 |
| 策略分发服务 | SaaS | Node.js | 配置包组装、签名、增量推送、版本跟踪 |
| 身份服务 | SaaS | Node.js（自研 SCIM，D20） | OIDC、SCIM、claims→主体链映射 |
| 组织与策略服务 | SaaS | Node.js + Postgres | 组织树、角色、绑定、配额、预算、策略编写 |
| 价格目录服务 | SaaS | Node.js + Postgres + `genai-prices` | 带生效日期的 SKU、价目表、覆盖规则 |
| 用量账本 | SaaS | Postgres（分区）+ 列式 | 只追加的用量记录、聚合、分摊结算收口 |
| 预算引擎 | SaaS + Redis | Node.js + Redis | 层级限额求值、预留、告警 |
| 审计服务 | SaaS | Node.js + WORM 存储 | 哈希链接、检查点签名、保留、SIEM 扇出 |
| 插件注册表 | SaaS | Node.js + Postgres | Schema 校验、签名、版本生命周期、灰度 |
| KV 索引器 | 自托管集群 | Go（llm-d 风格） | 前缀哈希 → 副本映射、KV 事件 |
| 亲和路由器 | 自托管集群 | Node.js 或 Go | 前缀重叠 + 负载打分 |
| 可观测性 | 客户或 SaaS | OTel Collector + Prometheus/Grafana/Loki | 追踪、指标、日志 |

---

## 6. 插件架构 —— Cordis

### 6.1 结论

> **把 Cordis 作为首要架构原则采纳，用于内部的、第一方策略组合层，同时明确拒绝把它当作第三方扩展边界。**

有两种失败模式要避免：

- ❌ *"我们的网关就是 Cordis。"* 这会把整个信任面变成一个进程内命名空间，第三方插件因此无法存在，还会继承一个上游声明为不稳定的 API。
- ❌ *"我们的网关没有插件架构。"* 这会丢弃一个真正优秀的方案，而它恰好解决了问题中最难的部分：可逆的、依赖响应式的策略组合。

### 6.2 为什么 Cordis 是正确的内部运行时

Cordis（MIT，约 9.8k stars）**已经 vendor 在 harness 单体仓库中**，带有 27 个有记录的本地补丁（V1–V27），在约 380 个包、133 个 `Service` 子类和约 113 个声明事件上得到验证。

它的 `ctx.effect()` 原语是*时态可组合性*（arXiv:2608.25512，北大 + DeepSeek-AI）的形式化：每个注册都携带其逆操作，拆卸按相反顺序展开。它恰好满足本设计对"无状态插件"和"热重载"的要求，而**没有任何在售网关的插件 API 提供它**。

差距分析：Cordis 原生覆盖 26 项网关要求中大约 **8 项**，约 6 项部分覆盖，剩下约 12 项需要自建。它覆盖的 8 项是*架构上昂贵*的部分（生命周期、可逆性、依赖响应式、类型化接缝、schema 校验、热重载）。它缺失的 12 项，在接缝存在之后都是机械性工作。

### 6.3 三个层级

| 层级 | 机制 | 用途 | 状态 |
|---|---|---|---|
| **1：内部组合** | **Cordis**，进程内 | 第一方可信插件：认证、配额、路由、缓存、压缩、DLP、审计、OTel、供应商适配器 | **已采纳** |
| **2：公开插件 API** | 进程外 **gRPC**、go-plugin 形态的生命周期、`ext_proc` 形态的请求契约 | 第三方：客户护栏、DLP 厂商、审计/SIEM 转发器。语言无关、完整进程隔离、**有界的请求/响应视图** | **已采纳** |
| **3：Wasm** | 通过 `jco` 在 Node 原生 `WebAssembly` 之上使用 Component Model | 可选，后期。Tier 2 契约的*投影*。**仅在契约是双向时可行** | 推迟 |

**Tier 2 是公开 API，Tier 1 是内部的。** 第三方插件作者针对 Tier 2 的契约编写，绝不针对 Cordis。

**护城河是 Tier 2 的契约**，而不是运行时。这个契约是一套窄的、带版本的、沙箱化的、语言无关的插件 API，具有声明式排序、显式失败策略和有界请求视图。

**Tier 2 契约上的两条硬约束：**

1. **`onChunk` 不能跨越 Tier 2 或 Tier 3 边界。** 逐块检查是*性能*约束，不是安全约束：它会破坏背压不变量和 p99 预算，最终以 p99 事故的形式暴露，而不是 CVE。**逐块检查必须留在进程内。** 所以 Tier 2 契约只暴露请求/响应级别的拦截，需要逐块检查的插件会被引导到进程内的 Tier 1 API。
2. **边界必须是窄的、类型化的、经过模糊测试的。** 研究过的每一起 2026 年沙箱逃逸都发生在*编组胶水层*，而不是沙箱原语：`isolated-vm` 的 V8 隔离边界守住了，但 `ExternalCopy` 中的类型混淆攻破了宿主；workerd 的隔离边界也守住了，而其 JavaScript Glue 层中的五个内存破坏缺陷同样攻破了宿主。**宿主↔客体的编组代码就是安全边界。** 网关中任何跨层级边界搬运数据的代码都是安全关键代码。

**MCP 是工具契约，不是中间件契约，两个界面应当保持分离。** MCP 建模的是*工具*（离散的、有 schema 的、由模型调用的）。它没有"转换每个请求体"，没有"检查每个块"，没有"失败关闭"，而且它的信任模型假设*服务器*不可信，而中间件插件比供应商更可信。但 2026 年 7 月的修订让 MCP **无状态**，这正是水平扩展的 Node 数据面所需要的，而 `Mcp-Method` / `Mcp-Name` / `Mcp-Param-*` 头提供了免解析请求体的路由与租户提取。P5 的工具界面用 MCP；中间件用 Tier 2 契约。

### 6.4 八项必要的适配

| # | 新增 | 工作量 |
|---|---|---|
| **A1** | **阶段/优先级排序层。** 用声明的 `phase` + `priority` 包装 `ctx.on`/`ctx.waterfall`。**交付一份已发布的规范默认顺序**：配置列出的是插件*实例*，不是顺序。 | M |
| **A2** | **按插件的失败策略。** `fail-open` / `fail-closed` / `skip`，按插件声明，带按路由覆盖、计数器，以及访问日志中的分阶段延迟。 | M |
| **A3** | **请求作用域上下文。** 一个 `RequestScope`，携带主体链、预算预留和缓存命名空间，具有请求生命周期。 | **L** |
| **A4** | **持久状态边界。** 计数器、预算、令牌桶和用量记录位于注入的服务接口之后。 | M |
| **A5** | **流块钩子。** 一个针对规范化块的异步可迭代对象的瀑布。**仅限进程内**，它不能跨越 Wasm 或 RPC 边界。 | M |
| **A6** | **配置生成语义。** 带版本、签名的配置包；仅在整代就绪时发布。 | M |
| **A7** | **`emit` 饥饿防护。** Cordis 的 `emit` 使用 `Array.map`，一次同步抛出就会饿死后续监听器。 | S |
| **A8** | **Vendor 固定 + 补丁纪律。** 按 harness 的方式 vendor，附编号补丁日志。 | S |

**A1：排序必须是已发布的规范默认值。** Envoy Gateway 交付了一份 28 个位置的默认 `filterOrder`，其中路由器不可移动地位于最后，因此*"我的插件放在哪里？"*这类问题不必读完其他每个插件的配置就能回答。OTel 的纯列表顺序之所以可行，是因为只有一方编写整个列表。Kong 则不得不在排序 bug *之后*，把过滤器执行排序系统当作产品特性交付。网关的阶段表就是那个规范顺序；配置列出插件实例，从不列出顺序编号。

**A2：失败策略是业界最大的未解决治理缺口，而解决它的成本很低。** 在调查的十个系统中，Envoy 的 `failure_mode_allow`（带按路由覆盖、`failure_mode_allowed` 计数器和访问日志中的分阶段延迟）是唯一完整的实现。LiteLLM 在不支持的护栏模式上*失败放行*，静默地让实时会话失去保护。**所调查的网关中没有一个暴露按插件的失败策略。** 这是一个真正的差异化点。

**A3 风险最高，必须最先做原型**，并且只带三个消费者（认证、预算、缓存命名空间）来验证生命周期模型。如果请求作用域的 Cordis 上下文被证明不可行，安全的默认方案是把请求作用域作为普通对象**放在** Cordis 上下文旁边，再传给钩子。

### 6.5 为什么 Wasm 继续推迟

**对本文档早前一处解读的更正。** 原来的推理是"Bifrost 弃用 Wasm 是因为 Wasm 契约是单向的"，这是**归因错误**：约束是真实的，归因不是：

> Bifrost 的弃用在文档中逐字写着：*"The WASM contract is one-way: the host calls into your exports and passes JSON, and your plugin returns JSON. There are no host functions to call back into."* 但 **WASI Component Model 把宿主导入作为一等特性支持，Extism 把宿主函数作为一等特性支持。** 缺陷在于 Bifrost 的*契约设计*，而不是 WASM 的限制。`jco`（Bytecode Alliance，Apache-2.0 + LLVM 例外，v1.0.3）把 Component Model 组件转译为基于 Node 原生 `WebAssembly` API 的普通 ES 模块，无需原生插件，宿主中也不需要 Wasmtime，宿主导入以普通 TypeScript 提供。

**推迟的正确理由：**

1. **WASM 契约形态尚未确定，ABI 尚未最终定稿。** WASI 1.0 / Component Model 1.0 的最终版*仍无排期*。在未定稿的 ABI 之上交付一个 Wasm 层级，是一个现在还无法做出的承诺。
2. **Wasm 契约必须是 Tier 2 契约的*投影***，因此只应在 Tier 2 的契约被证明稳定之后构建。
3. **`onChunk` 不能跨越 Wasm 或 RPC 边界。** 这是*性能*陷阱，不是安全陷阱：它破坏背压不变量和 p99 预算，只会以 p99 事故的形式暴露，而不是 CVE。任何逐块检查都必须留在进程内。

**Tier 3 如果最终落地，使用 `jco`**（而不是宿主中的原生 Wasm 运行时）**和 Extism 风格的宿主函数**，并继承 Tier 2 的契约形态。

### 6.6 架构规则

**任何网关模块都不得直接导入 `cordis`。** 所有访问都通过适配器/SDK 边界。这让一次 Cordis 升级只涉及一个包，防止 Cordis 类型泄漏到边界之外，并使"不存在特权核心"这一原则可以被强制执行，而不只是愿景。

---

## 7. 请求生命周期与性能预算

### 7.1 逐阶段分解

| # | 阶段 | 阶段名 | 执行 | 实现 | p50 预算 |
|---|---|---|---|---|---|
| 1 | TLS 终止 + HTTP 解析 | — | — | `node:http`、`setNoDelay` | ~0.3 ms |
| 2 | 虚拟密钥 / JWT 校验 | `auth` | 内联 | `jose`、LRU 密钥缓存、`timingSafeEqual` | ~0.1 ms |
| 3 | 主体解析 | `auth` | 内联 | 内存组织树，TTL 30 s | ~0.05 ms |
| 4 | 出站护栏（DLP、注入、密钥） | `egressGuard` | 内联正则 + worker 模型 | 混合 | 0.5–30 ms |
| 5 | 配额 + 预算检查 + 预留 | `budget` | 内联 + Redis | `ioredis` pipeline、Lua 脚本 | ~0.5 ms |
| 6 | 提示压缩（阶段 1） | `compress` | 内联 | `@aifudogs/gateway-compression` | < 1 ms |
| 7 | 缓存 L1 查找 | `cacheLookup` | 内联 | 进程内 LRU + Redis | ~0.2 ms |
| 8 | 缓存 L2 语义查找 | `cacheLookup` | 进程外 | pgvector | *路径外* |
| 9 | 缓存前缀哈希 + 断点放置 | `cacheLookup`（规划）+ 线路适配器 | 内联 | `@aifudogs/gateway-cache` | ~0.3 ms |
| 10 | 路由解析 | `route` | 内联 | 内存注册表 | ~0.05 ms |
| 11 | 上游派发 + 凭证注入 | `upstream` | 内联 | `undici` 池化 agent | — |
| 12 | **流块检查** | `streamChunk` | 内联 | 手写 SSE 状态机 | **< 0.3 ms/块** |
| 13 | 用量结算 | `complete` | 内联 | 解析 `usage` 块 → 规范化记录 | ~0.1 ms |
| 14 | 审计发出 | `audit` | 异步（批处理） | 批量追加 | 路径外 |
| 15 | 用量账本追加 | `complete` | 异步（批处理） | 批量插入 | 路径外 |

阶段列是已交付的顺序（`packages/plugin/src/phase.ts`）：出站护栏在 `budget` 之前运行，因此被拦截的请求不预留任何东西；压缩在缓存查找之前运行，因此前缀身份看到的是压缩后的字节（D-C05-2）。p50 列是目标，不是实测值。

**目标：**
- 增加的 p50 开销（不含压缩与基于模型的护栏）：**< 5 ms**
- 增加的 p99 开销（不含上述阶段）：**< 25 ms**
- 逐块检查开销：**< 0.3 ms**
- 流式保真：首个上游字节在到达后 **< 2 ms** 内中继

**关于 Cordis Proxy 的说明。** `ReflectService.handler` 是对每一次 `ctx.<key>` 访问的 Proxy 陷阱。每请求约 10–20 次服务读取，这很可能远在预算之内，但**必须实测**，不能假设。`ctx.reflect.get(name)` 提供了一条非 Proxy 的快路径。

### 7.2 流式正确性不变量

不可协商，并由基准测试框架断言：

1. **流式路径上不做整响应缓冲。** 网关最多持有一个有界滑动窗口加上当前帧。
2. **字节序保持。** 变换不得破坏跨块边界分割的多字节 UTF-8。
3. **终止帧语义。** 每条被终止的流都以格式良好的终止帧结束，护栏中断也不例外：它使用一个合成的错误帧，后跟终止帧。
4. **不做流中故障转移。** 一旦首个上游字节被中继，供应商故障转移就不可能，此时应当暴露清晰的错误。
5. **遵守背压。** 慢速客户端会停止上游读取；不做无界缓冲。
6. **中断时的用量记账。** 被护栏中断的流仍结算供应商上报的任何用量。

---

## 8. Node.js 数据面工程约束

数据面是 **Node.js（TypeScript、ESM、Node ≥ 24.9）**。这样选是为了生态速度与插件编写的人体工程学，代价是真实的性能成本，必须靠纪律来管理。

参考点：一个解释型 Python 代理实测约 15 ms/请求开销；一个调优过的 Rust 代理约 0.05 ms。Node 配合手写热路径的目标是**每块 50–300 µs**。

| # | 规则 | 理由 |
|---|---|---|
| R1 | **手写 SSE 扫描器。** 在原始 `Buffer` 之上做字节级状态机。绝不用正则切分流。仅在完整帧的 payload 切片上做 `JSON.parse`。 | 逐块的正则 + `JSON.parse` 是朴素代理中的主要成本。 |
| R2 | **块路径上不对非 I/O 做 `await`。** | 对已决议 promise 的 `await` 仍会让出到微任务队列。 |
| R3 | **背压是强制的。** `res.write()` 返回 `false` 时必须 `await once(res, 'drain')`。 | 慢速客户端上内存膨胀的第一大原因。 |
| R4 | **有界缓冲。** 非流式上游响应体设上限（默认 32 MB）；超限拒绝。 | 恶意或故障的上游不得耗尽 worker。 |
| R5 | **通过 `worker_threads` 做 CPU 隔离。** 分词器、嵌入、重正则、压缩。 | 事件循环阻塞不得超过约 1 ms。 |
| R6 | **可选的原生加速。** 一个小的 N-API 模块（Rust 或 C）用于 SSE 扫描器 + token 计数器，置于 `optionalDependencies`，带行为完全一致的纯 JS 回退。 | 在不脱离生态的前提下弥合性能差距。CI 同时运行两者并逐字节比较输出。 |
| R7 | **供应商 usage 块对计费具有权威性。** 绝不用自计数来计费；自分词仅用于预检估算。 | 自计数无法与供应商计费一致；不一致会引发争议。 |
| R8 | 在所有 socket 上 **`socket.setNoDelay(true)`**。 | Nagle + SSE = 不可接受的 TTFT。 |
| R9 | **结构化日志，带异步缓冲写入。** 一个规范 `LogRecord`，每个 sink 一个有界队列和一个非阻塞的 `emit()`；访问、告警、插件失败和生命周期经由门面到达控制台。热路径上无 `console.log`。 | 同步 stdout 写入会串行化事件循环；丢失一条普通日志是可见的，但绝不阻塞响应。审计、计费和 span 保持独立的证据管道。 |
| R10 | **CI 基准门禁。** 如果逐块或 p50 开销回退超出预算，构建失败。 | 性能回退必须由流水线捕获，而不是生产环境。 |
| R11 | **流式响应携带 `X-Accel-Buffering: no`，并在停顿期间发送 SSE 心跳。** | 要求随响应一起传播，因此配置正确的中间件即使没有为我们专门配置也会行为正确。心跳使空闲的流不会被中间件的空闲超时杀掉。 |

### 8.1 基准语料

长上下文单次提示（1K–200K tokens）· 带稳定前缀的多轮对话 · 带碎片化 JSON 参数的工具调用流 · 在恶劣边界处切分的 SSE 帧（UTF-8 中间、JSON 中间、`data:` 前缀中间）· 被中断的流（客户端断开）· 护栏触发的中断（双向）。

测量项：增加的 p50/p99 延迟、逐块开销（均值、p99）、吞吐、峰值 RSS，以及纯 JS 与原生扫描器之间的**逐字节等价性**。

### 8.2 集群与生命周期

`node:cluster` 配合小型 worker，或在 Service 之后运行多个 Kubernetes 副本；不需要粘性会话，网关无状态，所有状态都外置。**优雅排水：** 停止接受 → `server.close()` → 完成在途请求 → 30 s 时硬停。`UV_THREADPOOL_SIZE` 按 worker 数调优，分词器/嵌入池作为独立的显式池，而不是共享的 libuv 池。

### 8.3 诚实的安全说明

Node 的 `vm` 模块**不是安全沙箱**：它是一种隔离机制，已有大量记录在案的逃逸，Node 自己的文档也这样说。因此插件分层**不**提供 `vm`，不可信的第三方插件必须进程外运行（Tier 2）。这一点在插件 SDK 文档中写明，没有粉饰。

---

## 9. 数据模型

### 9.1 实体层次

```
Organization ── Department ── Team ── Project ── Application ── VirtualKey
      │              │           │         │            │              │
      │              └───────────┴─────────┴────────────┴──── Principal (User | ServiceAccount)
      │                                    │
      │                                    ├── Budget / Quota / RateLimit (hierarchical, inherited)
      │                                    ├── CostCenter (billing dimension)
      │                                    └── PolicyBinding
      │
      ├── Provider ── ProviderCredential (secret-store reference)
      ├── Model ── ModelAlias ── Tier ── CapabilityDescriptor
      ├── Route ── RoutingPolicy ── FallbackPolicy
      ├── PriceCatalog (effective-dated) ── SKU ── RateCard ── RateCardVersion
      ├── UsageRecord (append-only, partitioned by day) ── ChargebackStatement ── AllocationPolicy
      ├── CompliancePack (CN | Global | custom) ── GuardrailRule ── DLPProfile ── LabelingPolicy
      ├── AuditEvent (hash-chained) ── RetentionPolicy ── Checkpoint
      ├── CacheNamespace ── CachePolicy ── CompressionProfile ── PrefixIndex
      └── Plugin ── PluginVersion (schema, signature, canary)
```

### 9.2 存储选型

| 存储 | 技术 | 理由 |
|---|---|---|
| 控制面配置 | PostgreSQL | 事务性配置、组织树、价格目录 |
| 用量账本 | 按天分区的 PostgreSQL + 列式导出 | 只追加、可查询、过期廉价 |
| 热计数器与预算 | Redis | 亚毫秒配额检查、经 Lua 的原子预留 |
| 审计账本 | 只追加/WORM 对象存储 + 可重建的查询索引 | 防篡改证据、长保留、高容量 |
| 缓存 L1 | Redis + 进程内 LRU | 低延迟，可跨重启存活 |
| 缓存 L2 | pgvector（默认）或规模化时的专用向量存储 | 相似度检索；pgvector 在早期避免引入新的运维依赖 |
| KV 索引 | 专用索引器服务 | 前缀 → 副本映射，高写入速率 |
| 密钥 | 外部密钥存储 | 供应商凭证绝不出现在应用数据库或策略包中 |
| 遥测 | OTel → Prometheus/Grafana + Loki | 厂商中立 |
| OSS 层存储 | `node:sqlite` + JSONL | 单二进制分发 |

**已交付的偏差。** 单二进制构建把控制面状态存放在 `node:sqlite`（`data/control.sqlite`），用量账本则追加到 `data/usage.jsonl`（同时也交付了一个 `node:sqlite` 账本实现）。`dsh-storage`/`storage-sqlite` **不在依赖闭包内**；PostgreSQL 与 Redis 那几行描述的是多实例 SaaS 的目标，不是已交付的 OSS 存储。§11.2 记录了它在租户隔离上的后果。

### 9.3 关注点分离

- **绝不**把供应商 API 密钥存放在应用数据库中，只存密钥存储引用和凭证版本。
- **绝不**把提示/响应负载存进用量账本，只存 token 计数、哈希和成本。负载存放在审计账本中，遵循租户的保留模式。
- 用量账本与审计账本具有不同的保留期、访问控制和导出路径。合并它们要么过度保留负载，要么对控制变更审计不足。

---

## 10. API 接口面

### 10.1 数据面 —— 面向客户端

| 端点 | 状态 | 备注 |
|---|---|---|
| `POST /v1/chat/completions` | **已交付** | 主端点。流式与非流式。 |
| `POST /v1/messages` | **已交付** | Anthropic 原生透传，保留 `cache_control`、思考块、工具语义。没有 Anthropic 兼容端点的模型返回 `404`；未组合该透传的构建返回 `501`。 |
| `POST /v1/responses` | 未构建 | OpenAI Responses API 透传 |
| `POST /v1/embeddings` | **先准入，再拒绝** | 已完成准入与授权，随后在仅支持 chat 的模型上返回 `400 invalid_request`（`details.code: "capability"`），在模型声明 `embedding` 时返回 `501 not_implemented`；已交付的路线仅支持 chat |
| `POST /v1/rerank` | 未构建 | 供应商支持之处 |
| `POST /v1/batches` | 未构建 | 异步批提交与获取 |
| `GET /v1/models` | **已交付** | 该密钥可调用的地址，由注册表与策略派生 |
| `GET /v1/models/{address}` | **已交付** | 单个地址、其供应商，以及另一种形式 |

### 10.2 请求头

| 请求头 | 方向 | 用途 | 状态 |
|---|---|---|---|
| `Authorization: Bearer sk-gw-...` | 入 | 虚拟密钥或联邦令牌 | **已交付** |
| `X-Request-Id` | 入/出 | 客户端关联；网关沿用既有值并回显 | **已交付** |
| `X-Gateway-Cost-Center` | 入 | 显式计费覆盖（基于标签的分配） | **已放弃**（D27：密钥自带其预算标签） |
| `X-Gateway-Session-Id` | 入 | 分组一次对话；启用会话作用域缓存 | 推迟（需要 L1/L2，P3） |
| `X-Gateway-Trace-Id` | 入/出 | W3C 追踪传播 | **以 `traceparent` 形式交付** |
| `X-Gateway-No-Cache` | 入 | 单次请求退出 L1/L2 | 推迟（需要 L1/L2，P3） |
| `X-Gateway-Policy-Version` | 出 | 所应用的策略包版本 | 推迟（后续） |

### 10.3 响应头

| 响应头 | 用途 | 状态 |
|---|---|---|
| `X-Gateway-Request-Id` | 网关侧请求 id | **已交付** |
| `X-Gateway-Model-Resolved` | 实际服务该请求的具体模型/快照 | **已交付**（R4） |
| `X-Gateway-Route-Reason` | 为何选择此路由 | **已交付**（R4） |
| `X-Gateway-Cache` | `hit` / `miss` / `bypass` / `off` | **已交付**（L1；`off` 表示层被禁用） |
| `X-Gateway-Cache-Plan` | L0 规划：`prefix`;`stable`;`bp`;`eligible` | **已交付**（`cache` 包；`cache.exposePlanHeader: false` 时省略） |
| `X-Gateway-Budget-Warning` | 每个达到告警阈值的预算标签一条：`scope=…; remaining=…; window=…`（重复头） | **已交付**（D28） |
| `X-Gateway-Cache-Tokens` | 观察到的缓存读/写 token 计数 | 推迟（P3） |
| `X-Gateway-Cost-USD` | 估算成本（仅供参考；账本具有权威性） | 推迟（价格在 `complete` 阶段、响应头之后才结算） |
| `X-Gateway-Compression` | `tokensBefore:tokensAfter` | 不发出；用量行携带 `compression`（`compression` 包，D-C05-8） |
| `X-Gateway-Fallback-Count` | 已采用的故障转移跳数 | **已交付**（R4；attempts − 1，因此首个候选成功时为 `0`） |
| `X-Gateway-Trace-Id` | 追踪关联 | **以 `traceparent` 形式交付** |

**十五个 `X-Gateway-*` 头中有八个已交付。** 该表是契约的状态记录（R4，2026-11-12；两个缓存头随 `cache` 包的可观测性改动落地）；推迟的行是 P3/P5 的后续项，放弃的行已被某项决策取代。

### 10.4 控制面

| 域 | 端点（按建成状态，在 `/admin/api` 挂载前缀之前） |
|---|---|
| 组织与层次 | `/admin/org/units`、`/admin/org/departments`、`/admin/org/teams`、`/admin/org/projects`、`/admin/org/applications`、`/admin/cost-centres` |
| 身份 | `/admin/session`、`/admin/users`、`/admin/role-mappings`、`/admin/service-accounts/revoke`、`/admin/service-accounts/revocations`、`/admin/scim/Users`、`/admin/scim/Groups` |
| 密钥 | `/admin/keys`、`/admin/keys/{id}/rotate`、`/admin/keys/{id}/revoke` |
| 策略 | `/admin/policy/abac`、`/admin/policy/bundle`、`/admin/policy/recompile` |
| 路由 | `/admin/registry/virtual-models`、`/admin/registry/provider-models`、`/admin/registry/groups`、`/admin/registry/provider-health` |
| 预算 | `/admin/budgets/limits`、`/admin/budgets/rate-limits`、`/admin/budgets/tags`、`/admin/budgets/exceptions` |
| 价格目录 | `/admin/price-catalog`、`/admin/price-catalog/draft`、`/admin/price-catalog/publish`、`/admin/price-sources` |
| 计费 | `/admin/chargeback/statements`、`/admin/chargeback/statements/{id}/focus`、`/admin/chargeback/reconciliations`、`/admin/chargeback/close` |
| 合规 | `/admin/guardrail`、`/admin/egress`、`/admin/egress/{seq}` |
| 审计 | `/admin/audit`、`/admin/audit/verify`、`/admin/audit/export` |
| 插件 | `/admin/catalog`；没有插件注册表路由 |

所有管理端点都需认证、按 RBAC/ABAC 模型授权，并产生审计事件。

---

## 11. 安全模型

| 威胁 | 控制 |
|---|---|
| 开发者持有供应商凭证 | 凭证从不离开网关；在派发时注入 |
| 供应商密钥经日志或配置包泄漏 | 配置包中只有密钥存储引用，绝无材料 |
| 经缓存的跨租户泄漏 | 缓存键与命名空间在构造上即按租户划定 |
| 经语义缓存的跨租户泄漏 | 同上，外加插入前的 PII 筛查与按租户的选择加入 |
| PII 外泄到外部供应商 | 带脱敏/令牌化的出站 DLP；对涉密流量做驻留固定 |
| 提示注入绕过策略 | 分层防御（分类器 + 出站 DLP + 输出检查）；模型被当作不可信的下游 |
| 经流分块绕过护栏 | 滑动窗口检查器跨块边界重建模式 |
| 审计篡改 | 哈希链账本 + 签名检查点 + WORM 存储 + 独立验证 |
| 不可信插件代码 | 仅限进程外 Tier 2；签名产物；明确不提供 `vm` |
| Token/凭证重放 | 虚拟密钥哈希、`timingSafeEqual`、带重叠的轮换、紧急吊销传播 |
| 经多密钥规避预算 | 层级预算：团队聚合被限顶，与密钥数量无关 |
| 经供应商端点的 SSRF | 出站策略：默认阻断私有网段与内部主机名，可信主机走允许清单，连接前对解析地址做 **DNS 解析时校验** |
| 插件供应链 | 签名产物、默认拒绝安装并要求理由、带负责人 + 移除计划的完整清单 |
| Cordis 上游不稳定 | Vendor + 固定 + 编号补丁日志；适配器边界吸收 API 变化 |

### 11.1 加密

| 数据 | 静态 | 传输中 |
|---|---|---|
| 供应商凭证 | 密钥存储，KMS 背书 | 到密钥存储的 mTLS |
| 策略包 | 加密 + 签名 | 到控制面的 mTLS |
| 用量账本 | 加密 | TLS |
| 审计账本 | 加密，WORM | TLS |
| 提示/响应负载 | 加密，按租户的密钥 | TLS |

### 11.2 租户隔离

数据面实例的作用域是一个租户，除非显式共享（仅限 OSS 单租户部署）。每个缓存键、账本分区和审计事件都携带租户 id。跨租户的管理访问是一项独立的、显式审计的能力。

**租户作用域是应用层的，不是 Postgres 行级安全。** 每个存储方法都要求租户作用域，缺少它的查询会抛出；该检查位于 `control/src/store.ts`，覆盖在 `sql.ts` 方言接缝之上。数据库 RLS **未**交付，这是有记录的偏差：SQLite 没有 RLS，而 Postgres 的 `CREATE POLICY` 会是一条未测试的第二执行路径。Postgres 策略可以随后在存储层加入，作为*同一应用层不变量之上的纵深防御*，绝不作为它的替代。

---

## 12. 可观测性

### 12.1 OpenTelemetry GenAI 语义约定

网关使用 GenAI 约定发出 OTel span 和指标，因此可观测性平面不与专有格式耦合。Chat 与 embeddings 属性是稳定的；**agent 与工具编排约定仍在收敛，按临时性处理。**

**每请求的 span 属性：** `gen_ai.system`、`gen_ai.operation.name`、`gen_ai.request.model`、`gen_ai.response.model`、`gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`、`gen_ai.usage.cached_tokens`、`gen_ai.request.temperature`、`gen_ai.request.max_tokens`、`gen_ai.response.finish_reasons`，外加网关属性（`gateway.route_reason`、`gateway.cache_hit`、`gateway.cost`、`gateway.tenant`、`gateway.org_unit` / `gateway.organization`、`gateway.policy_version`）。

**直接发出网关自己的 span。** 任何插桩库都无法观察路由原因、故障转移链、护栏决策、缓存层或成本；网关是请求生命周期的记录系统。OpenInference JS 只用于下层供应商 SDK 层。

### 12.2 指标

下面的名称就是契约：`/metrics` 恰好发出这些指标族（外加每行点名的 `gateway_*` 标签），已提交的仪表盘和告警规则读取它们。`gateway_cost_usd` 有意不带 `_total` 后缀：它是某个支出仪表盘编写时使用的名称，重命名它正是指标名门禁要防止的漂移。

| 指标 | 类型 | 用途 |
|---|---|---|
| `gateway_conversations_total{route,outcome}` | counter | 已结算的 chat 请求，按路由与结果 |
| `gateway_requests_in_flight` | gauge | 进程当前正在服务的数据面请求 |
| `gateway_request_duration_ms` | histogram | 端到端延迟 |
| `gateway_ttft_ms` | histogram | 首 token 时间（流式与缓冲） |
| `gateway_itl_ms` | histogram | 块间延迟 |
| `gateway_latency_ms` | histogram | 网关自身耗时：阶段处理器求和，不含 `upstream` 等待与逐增量 `streamChunk` 检查 |
| `upstream_latency_ms` | histogram | 上游等待：从派发到最后一个上游块（含生成） |
| `gateway_chunk_overhead_ms` | histogram | 逐块检查成本 |
| `gateway_phase_latency_ms` | histogram | 按阶段的处理器延迟（结果位于拒绝/错误计数器与 span 中） |
| `gateway_tokens_total{class}` | counter | 按类别的 token：input / output / cache_read / cache_write / reasoning |
| `gateway_cost_usd{tenant,team,model}` | counter | 支出 |
| `gateway_cache_hits_total{layer}` | counter | 发生供应商提示缓存读取的请求（L0） |
| `gateway_cache_misses_total{layer}` | counter | 未发生的请求（L0） |
| `gateway_cache_l1_lookup_total{result}` | counter | 网关响应缓存查找，按 `hit` / `miss`；bypass 不算一次查找 |
| `gateway_cache_hit_ratio{layer}` | gauge | 每层缓存的命中率，在抓取时派生 |
| `gateway_cache_savings_usd_total` | counter | 相比把同样 token 按 input 计费，供应商缓存省下的部分 |
| `gateway_compression_total{outcome}` | counter | 压缩器结果：`applied` / `skipped` / `degraded`，按已结算请求 |
| `gateway_compression_tokens_total{side}` | counter | 压缩器处理前后的活跃区 token 估算 |
| `gateway_guardrail_total{rule,action,surface}` | counter | 护栏决策 |
| `gateway_guardrail_degraded_total{surface}` | counter | **降级的护栏决策：静默控制失效指标** |
| `gateway_budget_rejections_total{scope}` | counter | 预算强制拒绝 |
| `gateway_budget_snapshot_age_seconds` | gauge | 网关正在执行的快照的年龄 |
| `gateway_budget_snapshot_failures_total` | counter | 加载失败的快照；最后一个良好的继续生效 |
| `gateway_provider_error_total{provider,code}` | counter | 上游错误 |
| `gateway_retry_total{failure_class,outcome}` | counter | 重试决策：`retry`、`exhausted`、`gave-up`（D67） |
| `gateway_plugin_error_total{plugin,phase,policy}` | counter | **按声明失败策略的插件失败** |
| `gateway_plugin_degraded_allowed_total{plugin}` | counter | 被失败放行/skip 策略放过的失败 |
| `gateway_phase_refusal_total{phase,reason}` | counter | 某个阶段拒绝的请求；控制台的每门计数器 |
| `gateway_phase_entered_total{phase}` | counter | 到达该门的请求；控制台通过率的分母（D-C10-8） |
| `gateway_policy_verification_failures_total` | counter | 验证失败的签名配置包 |
| `gateway_ledger_records_total` | counter | 账本接受的用量行 |
| `gateway_ledger_pending_records` | gauge | 等待写入器的用量行 |
| `gateway_ledger_write_failures_total` | counter | 写入失败后被丢弃的用量行 |
| `gateway_audit_pending_records` | gauge | 等待持久写入的审计记录（在 `sync` 配置下为零） |
| `gateway_audit_pending_bytes` | gauge | 等待持久写入的审计记录字节数 |
| `gateway_audit_dropped_records_total` | counter | 被延迟写入器拒绝的审计记录；与一条 error-sink 报告配对 |
| `gateway_cache_pending_records` | gauge | 等待存储的响应缓存写入 |
| `gateway_cache_dropped_records_total` | counter | 被延迟写入器逐出或拒绝的响应缓存写入 |
| `gateway_log_dropped_total{sink,reason}` | counter | 被有界的每 sink 队列丢弃的日志记录，按 sink 与丢弃原因 |
| `gateway_log_queue_bytes{sink}` | gauge | 每 sink 队列中等待的日志记录字节数 |
| `gateway_log_sink_errors_total{sink}` | counter | 日志 sink 的写入、刷新或关闭失败，按 sink |
| `gateway_log_flush_ms{sink}` | histogram | 排空某个日志 sink 所耗时间，按 sink |

所有延迟直方图共用一套桶（`DEFAULT_DURATION_BUCKETS`）：5、10、25、50，然后以 100 ms 步进到 1000，再接 2.5 s / 5 s / 10 s / 30 s / 60 s。有了 100 ms 这一档，100–1000 ms 区间的分位数才读得出来；从 `_bucket` 读出的分位数是桶上界，除非消费者做插值，而 `_sum / _count` 是精确的。

**已声明，未发出。** 早期草案中有两个指标尚无生产者，因此它们缺席，而不是以零上报：`gateway_fallback_total`（已交付的网关没有故障转移链）和 `gateway_kv_prefix_hit_ratio`（没有 KV 前缀缓存）。L2–L3 缓存层出于同样原因缺席；`gateway_cache_hit_ratio` 只携带某个请求实际观察到的层。L1 现在有自己的指标族 `gateway_cache_l1_lookup_total`：一次网关命中不携带供应商缓存读取 token，因此把它折进 `gateway_cache_hits_total` 会丢失这次命中并污染 L0 比率。遥测快照仅在确实观察到查找时才发布 `cache.l1`。零值会宣称"已测量，没有发生"，而运维人员会据此行动（AP8）。

### 12.3 告警

| 告警 | 条件 |
|---|---|
| 支出失控 | 某团队在预期周期结束之前就超出其预算的一定比例 |
| 成本漂移 | 网关派生的支出与供应商发票偏离 > 0.5% |
| 缓存回退 | 命中率相对过去 7 天基线下降 > 20% |
| 前缀 lint 回退 | 某租户的前缀纪律违规数量急剧上升 |
| **护栏降级** | `gateway_guardrail_degraded_total` 出现任何持续上升；坏掉的护栏就是静默的控制失效 |
| **插件降级** | 某插件的错误率上升，其失败策略可能正在掩盖一次真实故障 |
| 供应商降级 | 某供应商的错误率或 TTFT 超过阈值 |
| 审计管道停滞 | 审计事件未在保留 SLA 内排空 |
| 队列深度 | 预算预留队列或异步平面积压在增长 |

### 12.4 关联

`X-Request-Id` / `trace_id` 端到端流动：客户端 → 网关 → 供应商 → 审计事件 → 用量记录。一个 id 即可重建整条路径，包括生效中的策略包版本、解析出的路由、每一次护栏决策和每一次插件失败。它是关联 id，**绝不**是去重键：每一次请求尝试都是证据并被追加（包括重试与客户端重放）。

### 12.5 审计账本：有界启动、可信前缀、保留

一次持续负载运行把单个 `audit.jsonl` 撑到约 480 MB，启动时必须把它全部载入内存。账本现在按 UTC 周期分段，并带大小触发（`audit.<period>.<nnn>.jsonl`）；轮转前的单文件保留为最老的分段，任何历史都不被重写。文件名按 `seq` 顺序排序，分段选择依据文件 + `seq`，绝不用 `at`：并发追加会乱序写入 `at`，按墙钟切分可能落在链的中间。

启动经由流式 `AuditLogReader` 读取：在没有信任根时以 O(1) 内存用 `verifyChainAsync` 流式校验全量历史，并从有界的持久尾部恢复内存中的链。在线查询窗口（`audit.queryWindowDays`，默认 7）是对最新记录的派生状态；控制台报告一个明确的边界，而完整历史仍可离线验证。SIEM 导出使用持久的 `seq` 游标（`audit.exportCursor`）而不是数组下标；如果游标早于最早保留的记录，启动会明确报错，而不是跳过缺口（AP8）。

在存在签名检查点的地方，启动先验证锚日志（签名、`prev` 链接、高水位标记、`chainId`/`ledgerId`/`genesis`），再校验记录范围内每个保留的锚仍有一条匹配记录，否则一个被锚定前缀的删除，对尾部遍历来说就是不可见的。只有此后才以该头部为种子流式校验 `seq > trustedHead.seq`。因此完整性是**签名检查点链加上已校验的未锚定尾部**，而不是每次启动都对每条记录重新哈希；信任窗口由 `checkpoint.everyRecords`（默认 1,000）界定，它与尾部成线性关系，**不是** Merkle/CT 式的一致性证明。未签名、未知密钥或无法验证的锚会回退到全量校验，并给出可见的诊断，绝不静默信任。状态快照是一个以可信头为种子、在每次追加时步进的实时 `ChainWalk`，而锚只能指向持久日志实际持有的头。

保留策略镜像对象锁：`audit.retentionDays`（0 = 无界）与 `checkpoint.retentionDays`（必须 ≥ 记录范围）界定基于年龄的删除，而 `checkpoint.hold` 阻断每一次裁剪，直到被显式移除。默认是**永不裁剪锚**。锚是完整性脊梁，因此中间删除不能用普通缺口表示：每个被裁剪的范围都用一条脊检查点重新签名，该检查点重签其最后一个头部，并且每个保留的 `kid` 的验证密钥都必须保持可用。裁剪与 hold 变更本身就是审计事件。

---

## 13. 打包：OSS 核心与企业版

### 13.1 OSS 核心（Apache-2.0）

| 组件 | 包含内容 |
|---|---|
| 网关数据面 | 完整：代理、适配器、路由、回退、流式、用量归一化 |
| 插件运行时 | Tier 1（Cordis）+ Tier 2 进程外契约 + SDK |
| L0 供应商缓存感知 | 完整：用量归一化、断点注入、前缀 linter |
| L1 响应缓存 | 完整 |
| 单租户控制面 | 基础：本地配置文件、单个组织、虚拟密钥、无 SSO |
| 遥测 | 完整 OTel 导出 |
| 存储 | `node:sqlite` + 只追加的 JSONL 用量账本 |

部署：单二进制或容器；`docker run` 或 Kubernetes；无外部 SaaS 依赖。

### 13.2 企业版（商业）

| 能力 | 价值 |
|---|---|
| 多租户 SaaS 控制面 | 组织、部门、团队、项目、应用 |
| 身份 | OIDC/SSO、SCIM、委派管理员、RBAC + ABAC、IP 允许清单、工作负载身份 |
| 计费与 FinOps | Token 类别成本引擎、价格目录、分摊结算、分配策略、FOCUS 导出、发票对账 |
| 预算与配额 | 层级限额、预留语义、告警、临时例外 |
| 合规 | 策略包（中国 / 全球）、DLP、三层审核、标识、防篡改审计、复核控制台、报送证据包 |
| 缓存与效率 | L2 语义缓存、L3 前缀缓存亲和、压缩、缓存经济学顾问 |
| 自托管层 | Tier 2、KV 索引器、亲和路由器、vLLM/SGLang 适配器 |
| 运维 | 多区域控制面、HA、支持 SLA、SIEM 导出 |

### 13.3 许可证边界原则

1. **数据路径**完全开放，任何人都可以拿自己的供应商密钥独立运行网关。
2. **治理与钱**是商业的，包括合规证据、分摊结算正确性与 FinOps。
3. **不做人为削弱** OSS 核心。它本身必须真正有用。
4. **插件 SDK** 是开放的，这能壮大生态；商业层从需要企业服务的插件中获取价值。

### 13.4 署名政策 —— 复用代码保留其来源

> **复用发生在哪里，以及如何处理。** 下面的机制适用于两种复用层级：npm 导入的包（自带许可证与头部）与 vendor 的源码（带上游 `LICENSE`、一行清单记录和一条编号补丁日志条目）。见 仓库与复用策略。

**规则：任何复用代码都不得冒充我们自己的代码。** 这既是 Apache-2.0 §4 下的法律义务，也是企业采购所期望的商业要求。

**复用代码的来源，以及各自的处理方式：**

| 来源 | 其许可证 | 复用方式 | 必须保留的内容 |
|---|---|---|---|
| **deepseek-harness 各包**（`dsh-llm`、`dsh-host-webserver`、`dsh-token-meter`、`dsh-compaction`、`dsh-credentials`、`dsh-storage`、`dsh-otel`、`dsh-jobs`、`dsh-scope`、`dsh-api-remote-access`、`dsh-api-gateway`、`dsh-mcp-*`、`dsh-host-plugin-inventory`） | **MIT** | 作为工作区包 vendor，或在其基础上扩展重构 | 每个文件中的 MIT 版权声明；包 `repository` 块中的上游仓库 URL；NOTICE 文件中的署名 |
| **Cordis**（上游 `cordiverse/cordis`，从 `@deepseek-ai/cordis` 重新划定作用域） | **MIT** | 经 rescope codemod 与编号补丁日志，vendor 到 `@aifudogs/*` 作用域下 | MIT 声明、vendor 的 README、补丁日志 |
| **其他 npm 依赖** | MIT / BSD-2 / BSD-3 / Apache-2.0 | 从注册表安装 | 生成的第三方声明中的许可证文本；SBOM 中的包名与版本 |
| **Vendor 的源码**（任何被复制进树的组件） | 按组件 | `third-party/<name>/`，带自己的 `LICENSE` 文件、未经改动的上游源码，以及一份 `README` 说明来源、上游 URL、版本和所施加的本地补丁 | 上游 `LICENSE` 文件原文；上游 commit 引用 |

**具体规则：**

1. **NOTICE 文件是生成的，不是手写的。** 一个 CI 脚本遍历依赖树、vendor 目录和工作区包图，产出 `NOTICE`，包含每个组件的名称、来源 URL、许可证和版本。人加叙述，机器加清单。
2. **版权头永不剥离。** 派生自 MIT 或 Apache-2.0 源码的文件保留其头部，而在其之上*新增*的文件保留原头部并加一行说明派生关系。
3. **Vendor 的 git 历史永不压缩。** 补丁历史就是"改了什么、为什么改"的审计轨迹。这与 deepseek-harness 已经对 Cordis 采用的纪律相同（一个 vendor 树，附编号补丁日志）。
4. **不做混淆来源的重构。** 标识符不整体重命名，文件不为掩盖来源而重组，vendor 代码不经过会改动它的格式化器。关键点在于读者能找到上游。
5. **每个复用组件都在允许清单上。** CI 许可证门禁在 AGPL、SSPL、Unlicense、BSL 或任何未明确批准的许可证上使构建失败，传递依赖也不例外。
6. **SBOM 是发布产物。** 每次发布跑 `@cyclonedx/cyclonedx-npm`，这样企业客户无需询问我们就能生成自己的 SBOM。
7. **商业层不制造许可证断点。** OSS 核心保持 Apache-2.0。企业版是商业许可证下的一组独立包；OSS 核心不依赖它，商业层也不 fork 它。

### 13.5 为什么是 Apache-2.0

| 要求 | Apache-2.0 | MIT | BSD | AGPL |
|---|---|---|---|---|
| 明确的**专利授权** | ✅ §3 | ❌（仅隐含） | ❌ | ✅ |
| 对商业再分发宽松 | ✅ | ✅ | ✅ | ❌（copyleft） |
| 企业采购的熟悉度 | ✅ | ✅ | ✅ | ⚠️ |
| 与入站依赖集合兼容 | ✅（MIT/BSD/Apache 入站） | ✅ | ✅ | — |
| **不约束商业层** | ✅ | ✅ | ✅ | ❌ |
| 对 OSS 核心的 copyleft | ❌ | ❌ | ❌ | ✅ |

**Apache-2.0 是正确的边界。** 它带有 MIT 所缺的明确专利授权，而这是大型企业法务团队拒绝 MIT 依赖最常见的原因；同时它不约束商业层的授权方式，因为 OSS 核心从不依赖商业层。入站依赖集合绝大多数是 MIT/BSD/Apache-2.0，Apache-2.0 都能干净地吸收。

**唯一真正的摩擦：Unlicense。** `scim-patch` 及其依赖 `scim2-parse-filter` 是 Unlicense，属于公有领域奉献，**无明示专利授权**，并且有两次原型污染公告的历史。Apache-2.0 §3 无法被一个不授予专利权的依赖满足。**解决方案是 D20：SCIM 完全自研。** PATCH 实现依照 RFC 7644 §3.5.2 编写，带 schema 驱动的路径解析和**自研路径解析器**；`scim2-ast` 也未使用，因为该文法小到可以自持，而解析器就是安全边界。这一举措移除了那个 Unlicense 依赖、那段 CVE 历史，以及一个周下载量 99k 的依赖带来的维护风险。

---

## 14. 交付路线图

| 阶段 | 时长 | 范围 | 退出标准 |
|---|---|---|---|
| **P0：OSS 核心** | 6–8 周 | Node.js 数据面；一个 OpenAI 兼容适配器（本地优先：oMLX、Ollama、vLLM/SGLang）；模型注册表与层级；虚拟密钥；带 token 类别归一化的用量账本；**Cordis 插件运行时**；流式透传；L0 缓存感知 + 前缀 linter | p50 开销 < 5 ms；逐块 < 0.3 ms；基准门禁通过；扫描器逐字节等价 |
| **P1：控制面 v1** | 8–10 周 | SaaS 控制面；组织/部门/团队树；OIDC SSO + SCIM；RBAC/ABAC；预算/配额引擎；价格目录；成本仪表盘；基础审计 | 分摊结算与供应商发票对账误差在 0.5% 以内；SSO + SCIM 往返通过 |
| **P2：合规引擎** | 8 周 | 策略包框架；中国包（内容审核、标识、报送证据）；全球包（SOC2/HIPAA/GDPR/EU AI Act）；DLP；三层审核；流式中断；防篡改审计；SIEM 导出；复核控制台 | 在中文类别测试集上拒答正确率 ≥95%；审计链可被独立验证；中断语义在全部协议风格下干净 |
| **P3：缓存与压缩** | 8 周 | 缓存经济学顾问；前缀 linter；L1 响应缓存（已交付，选择加入，见 `packages/cache`）；L2 语义缓存；压缩**阶段 2**（阶段 1 于 2026-11-13 交付）；A/B 框架 | 每租户可见命中率与节省；按工作负载类别满足压缩准确率门禁 |
| **P4：自托管层** | 6–8 周 | Tier 2；vLLM + SGLang 适配器；KV 索引器；亲和路由器；容量感知准入 | 在重放的长上下文语料上测得 p90 TTFT 改善 |
| **P5：扩展** | 持续 | MCP 网关；智能体控制面；灰度/A-B；学习型路由器；多区域控制面；Tier 3（Wasm）评估 | — |

### 14.1 排序理由

- **P0–P1 建立产品。** 没有计费和身份的网关只是代理；没有网关的计费系统只是一张电子表格。
- **P2 是差异化点**，在打包中应给予最重的权重，因为没有任何竞争者开箱交付这样的能力。
- **P3 与 P4 让客户愿意买单。** 成本下降，正是客户容忍"治理税"的理由。
- **P5 放大插件生态，形成复利。**

### 14.2 指示性团队构成

| 角色 | 人数 | 关注点 |
|---|---|---|
| 后端（Node.js） | 3 | 数据面、适配器、流式、插件运行时 |
| 后端（Node.js/TS） | 2 | 控制面、身份、计费 |
| 平台 / SRE | 1–2 | 部署、可观测性、HA |
| 安全 / 合规工程师 | 1 | 策略包、DLP、审计 |
| 前端 / 控制台 | 1–2 | 管理、仪表盘、复核控制台 |
| ML / 推理 | 1 | Tier 2、KV 索引器、亲和路由（P4） |

---

## 15. 风险

### 15.1 产品与市场风险

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | **Node.js 性能天花板** | 逐块开销约为 Rust 的 10 倍；`vm` 不是沙箱 | 手写 SSE 扫描器（R1）；带纯 JS 回退的可选 N-API 原生模块（R6）；CI 基准门禁（R10）；不可信插件强制进程外 |
| R2 | **缓存正确性** | 一次错误的语义缓存命中会返回错误答案，比没有缓存更糟 | 按租户选择加入；保守阈值；写/破坏性操作排除；A/B 等价门禁；插入前 PII 筛查 |
| R3 | **计费争议** | 与供应商发票的任何不一致都会摧毁信任 | 供应商 usage 块具权威性（R7）；带生效日期的价目表；带漂移告警的夜间对账；确定性的对账单重推导 |
| R4 | **静默的缓存破坏者** | 系统提示中一个多余的时间戳就能让缓存命中率塌到约 0%，且无任何报错 | 前缀纪律 linter 显著呈现；命中率回退告警 |
| R5 | **审核误报** | 过度拦截会扼杀采纳 | 先 Tier A；Tier B/C 按类别选择加入；`monitor` 模式作为上线默认；按租户阈值；申诉工作流 |
| R6 | **市场整合** | 独立网关厂商正在被吸收 | OSS 核心建立可防御的装机量；商业层获取 OSS 核心无法承载的价值 |
| R7 | **"第一天就支持两种合规制度"使 P2 翻倍** | 进度压力 | 可插拔策略包架构：一个核心引擎，两个包。先做中国包（蓝海）；全球包复用大部分机制 |
| R8 | **提示注入防御的局限** | 没有输入过滤器能捕获每一次注入 | 分层防御；模型被当作不可信的下游；残余风险会记录在案，不会被暗示已经消除 |
| R9 | **供应商 usage 格式变动** | 供应商改变 usage 形态（OpenAI 随 GPT-5.6 改了计费） | 带按供应商一致性夹具的归一化层；当某供应商的 usage schema 漂移时套件使构建失败 |
| R10 | **前缀亲和索引陈旧** | TTFT 退化 | 设计为降级为缓存未命中，绝不降级为错误行为；索引器事件可靠性受监控 |
| R11 | **合规越界** | 网关被当作它无法提供的认证 | 控制台与文档声明：报送、法律依据和应急响应的责任仍属客户 |

### 15.2 Cordis 特有风险

来自 Cordis 插件架构研究：

| # | 风险 | 严重度 | 缓解 |
|---|---|---|---|
| C1 | **Cordis API 不稳定。** 上游称：*"The API is not yet stable and may change without notice."* 该框架约 3 个月大。 | 高 | A8：vendor + 固定 + 补丁日志；自持适配层，使一次 Cordis 升级只触及一个包。 |
| C2 | **框架只靠一个人维护。** 核心作者只有一个。 | 高 | 适配层 + 自持接缝。不让 Cordis 类型泄漏出适配器边界。 |
| C3 | **进程内插件的爆炸半径。** 一个第一方插件的 bug 会崩溃网关。 | 高 | A2（失败策略）+ A7（emit 防护）+ 进程级监督。 |
| C4 | **Cordis 的 `emit` 饥饿 bug。** 一个抛出的监听器会禁用后续监听器。 | 中 | A7。 |
| C5 | **作用域蔓延到"Cordis 就是网关"。** | 中 | 架构规则：任何网关模块都不得直接导入 `cordis`。 |
| C6 | **排序冲突**：Cordis 注册顺序与阶段模型之间。 | 中 | A1：在第一个第三方插件交付*之前*就实现阶段层，而不是之后。 |
| C7 | **请求作用域生命周期模型未经验证。** | 中 | A3 是工作量最大的项。**最先做原型**，只带认证 + 配额 + 缓存命名空间。 |
| C8 | **两套扩展系统 = 两种安全姿态。** | 中 | 把 Tier 2 作为有文档的公开 API；把 Tier 1 记录为内部。 |
| C9 | **配置漂移**：控制面与数据面之间。 | 中 | A6（按代作用域、签名配置包）+ 上报所服务的版本。 |
| C10 | **厂商基准数字互相矛盾。** Bifrost 声称 11 µs 开销；LiteLLM 的网站引用 Bifrost 为 4.54 ms。**不存在独立基准。** | — | 一律当作营销口径；发布我们自己实测的数字。 |

---

## 16. 待决问题

产品级的问题放在这里。组件级的问题放在各自的组件文档中。

| # | 问题 | 为何重要 | 建议默认 |
|---|---|---|---|
| Q1 | v1 暴露哪些供应商？pi-ai 已覆盖 45+；网关决定哪些*暴露*、哪些仅可用。 | 适配器界面、审核覆盖 | **本地优先，经由一个 OpenAI 兼容适配器**：oMLX（Apache-2.0，OpenAI 兼容）、Ollama、vLLM/SGLang。任何讲 OpenAI 线格式的托管端点（OpenAI、Azure OpenAI、DeepSeek、Qwen……）都可经同一适配器到达，无需单独实现；Anthropic 原生 `/v1/messages`、Bedrock、Vertex 与 Gemini 原生适配器推迟。`pi-ai` 不在本仓库的闭包内（D3，2026-11-12 更正）。 |
| Q2 | 网关讲 OpenAI 线格式、单体仓库的规范 `GenerateOptions`，还是两者？ | 公开 API 界面 | 两者：公开边缘 OpenAI 兼容，内部规范 |
| Q3 | L2 的向量存储用 pgvector 还是专用存储？ | 运维负担与规模 | v1 用 pgvector，藏在一个接口之后 |
| Q4 | Tier 2 是否管理 GPU 集群生命周期，还是只路由到已纳管的 vLLM/SGLang 端点？ | 范围差异显著 | v1 仅路由 |
| Q5 | 默认审计负载保留期？ | 存储成本、PII 负担、取证能力 | 默认 `metadata_only`；按租户选择加入 `full_payload` |
| Q6 | 企业定价模式怎么选：按席位、按 token 加价，还是固定平台费 + BYOK？ | 塑造控制面与商业激励 | 治理部分为固定平台费 + BYOK；可选按 token 加价 |
| Q7 | 策略包是纯配置，还是可以携带代码（自定义分类器）？ | 合规引擎能否不 fork 就扩展 | 配置优先，留一个插件逃生口 |
| Q8 | OSS 核心能否完全无控制面运行？ | 本地配置范围与离线降级模式 | 能：单租户文件配置模式是 P0 要求 |
| Q9 | MCP / 工具调用治理放在 v1 还是 P5？ | 工具调用绕过模型但到达外部系统 | P5，但审计 schema 从第一天就容纳工具调用事件 |
| Q10 | **Cordis 是否有按请求的上下文/生命周期机制？** | 项目中最有价值的待决问题。决定 A3 是一项适配还是一次重建。 | **承诺之前先做 2 天技术验证** |
| Q11 | 阶段/优先级层能否构建在 Cordis 的 `prepend`/`global` 之上，还是 `events.ts` 需要结构性改动？ | A1 的工作量与风险 | 先测量；`events.ts` 每个事件名只有一个扁平的 `_hooks` 数组 |
| Q12 | Cordis 基于 Proxy 的服务解析在热路径上的真实成本是多少？ | p50 预算 | `ctx.reflect.get(name)` 是非 Proxy 快路径。**测量，不要假设** |
| Q13 | 网关是否应把其插件模型发表为论文？ | 不存在关于 AI 网关插件架构的同行评审工作 | 是：这是一个差异化机会，且没有在位文献需要取代 |

---

## 附录 A —— 合规映射

### A.1 中国

| 要求 | 网关特性 | 证据产物 | 深度设计 |
|---|---|---|---|
| 生成式人工智能服务管理暂行办法：内容治理 | 双向审核、中文类别分类法 | 每请求的审核决策日志 | 内容安全与审计 |
| （同上）算法备案 / 登记 | 带版本 + `produceID` 的模型注册表；变更检测 | 报送证据包导出 | 内容安全与审计 |
| （同上）内容安全架构 | 三层审核 + 人工复核队列 | 架构文档 + 复核 SLA 指标 | 内容安全与审计 |
| （同上）实名验证 | 与审计事件关联的主体身份引用 | 带身份引用的审计记录 | 身份与访问 |
| （同上）投诉 / 下架与应急响应 | 带 SLA 计时器的复核控制台；紧急阻断 | 复核 + 操作员审计轨迹 | 内容安全与审计 |
| AI生成内容标识办法 (2025-09-01) / GB 45438-2025 | 显式标签注入 + 隐式 `ProduceID` / `ContentProducer` 元数据 | 标识配置 + 响应元数据审计 | 内容安全与审计 |
| 数据出境安全评估 | 路由器中的驻留固定；出站前的 DLP | 驻留分类日志 | 供应商代理与路由 |
| 审计保留与可追溯性 | 哈希链账本、签名检查点、WORM 存储、可导出 | 可验证的审计导出 + 验证报告 | 内容安全与审计 |

### A.2 全球

| 要求 | 网关特性 | 证据产物 |
|---|---|---|
| SOC 2 Type II | RBAC、策略包的变更管理、不可变审计、加密、HA | 来自审计账本的控制证据 |
| GDPR | 目的限定保留、最小化、擦除（缓存清除 + 墓碑）、驻留 | 擦除日志、驻留日志 |
| HIPAA | PHI 检测 + 脱敏、免日志路由模式、加密、BAA | DLP 发现、路由配置 |
| PCI DSS | 出站护栏上的 PAN 检测与阻断 | DLP 发现 |
| EU AI Act | 风险分级打标、模型透明度元数据、足以留档的日志记录。**第 50(2) 条的机器可读标识自 2026 年 8 月 2 日起生效**，而它并不是所调查产品中的标准特性 | 应用风险标签 + 审计导出 |
| NIST AI RMF 1.0 / GenAI Profile (AI 600-1) | *Measure* → GenAI 追踪与指标；*Manage* → 护栏、预算、kill-switch；*Govern* → 策略、清单、审计日志 | 策略 + 清单 + 审计 |

### A.3 横切控制

| 控制 | 实现 |
|---|---|
| 传输中加密 | TLS 1.3（到控制面与密钥存储的 mTLS） |
| 静态加密 | KMS 背书加密；负载使用按租户的密钥 |
| 密钥管理 | 外部密钥存储；轮换；配置包或数据库中无凭证材料 |
| 访问控制 | RBAC + ABAC；最小权限；委派管理员；管理操作受审计 |
| 事件响应 | 紧急阻断 / 密钥吊销传播；审计链验证 |
| 漏洞管理 | 签名、经 schema 校验的插件；签名策略包；CI 中的依赖扫描 |

---

## 附录 B —— 研究来源

**前期研究**
- 内部市场与产品全景调研（2026）：市场分析、产品全景、新产品机会、六层参考架构
- 内部网关架构综述（2026）：网关/代理架构综述、插件设计最佳实践、四平面两层参考架构

**厂商文档**
- Cloudflare AI Gateway · LiteLLM · Kong AI Gateway · Envoy AI Gateway / Agent Router · Tyk AI Studio · Apache APISIX AI Gateway · Portkey / Prisma AIRS · Bifrost · vLLM Router · SGLang Model Gateway · llm-d · Traefik Hub AI Gateway · OpenRouter · AWS Bedrock · Google Cloud API Gateway
- Anthropic：提示缓存（断点、TTL、usage 字段、价格倍率）
- OpenAI：提示缓存（自动/显式、usage 字段、价格倍率）

**市场与合规**
- Gartner：AI Gateways Market Guide（2025 年 10 月 13 日）、Market Overview（2026 年 5 月 13 日）、How to Select an AI-Ready API Gateway（2026 年 6 月 1 日）
- PANW SEC 文件：Portkey 收购（$140M，2026 年 5 月 29 日完成）
- TBRC / QYResearch 市场报告
- CAC（cac.gov.cn）：生成式人工智能服务管理暂行办法（2023-07-13）
- GB 45438-2025：网络安全技术 人工智能生成合成内容标识方法
- AI 内容标识办法（2025-09-01 生效）
- EU AI Act 执行时间表 + 委员会透明度义务指引（2026 年 7 月 20 日）
- NIST AI 100-1（AI RMF 1.0）与 NIST AI 600-1（GenAI Profile）
- FOCUS Specification v1.4（Linux Foundation，2026-06-04）

**学术**
- Shi, Zhang, Cui：*A Programming Paradigm for Spatiotemporal Composability*，arXiv:2608.25512（cs.PL），2026 年 8 月 26 日
- RouterArena（ICLR 2026）· vLLM Semantic Router（arXiv:2510.08731）· LLMLingua（arXiv:2310.05736）· LLMLingua-2（arXiv:2403.12968）

---

*文档结束。*
