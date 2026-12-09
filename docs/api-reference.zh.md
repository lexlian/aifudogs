# API 参考 —— 数据面与控制面

aifudogs 企业级大模型网关（LLM gateway / AI gateway）的 HTTP 表面：数据面与
控制面的每一条路由、请求头与状态码。

**语言：** 简体中文 · [English](api-reference.md)

**状态：** 当前有效，由已发布的路由表生成（2026-11-16）。
**事实来源：** `packages/http/src/transport.ts`（`ROUTES`）、
`packages/http/src/server.ts`（准入表）、
`packages/control/src/api.ts`（151 条控制路由表：5 条已退役行，
以及 10 条被服务器以 `410` 遮蔽的 SCIM 行）、
`packages/control/src/server.ts`（控制面挂载点）。
**目标变更：** `/admin/registry/stream` 的退役遵循网关配置六键设计记录。
注册表发布与预算投影已经不再签名，配置包外层信封是唯一的分布式签名。
与已发布行为不同的行会标记为 *目标态*。
**规范性设计：** 虚拟模型权益设计记录
（虚拟模型 v3，2026-11-16 发布）、
开放组织树设计记录（组织树、委派、
预算标签）、[`enterprise-llm-gateway-design.md`](enterprise-llm-gateway-design.md)
（请求路径）。

---

## 1. 两个平面

| | 数据面 | 控制面 |
|---|---|---|
| 默认监听地址 | `127.0.0.1:8080`（`port`） | `127.0.0.1:9080`（`controlPlane.port`） |
| 调用方 | API 客户端、SDK、模型服务路径 | 控制台、CLI、CI、目录连接器 |
| 凭据 | 虚拟密钥，`Authorization: Bearer sk-gw-…` | 管理员 bearer 令牌、管理员会话 Cookie，或 SCIM 供给令牌 |
| 授权依据 | **密钥的权益**（模型 × 操作 × 能力） | **RBAC**（角色 + 作用域） |
| 启动方式 | `aifudogs serve` | `aifudogs serve`（内嵌）或 `aifudogs control serve` |
| 控制台 | 无，只有管理 API | `/console` 处的管理控制台 |

`aifudogs serve --only data-plane` 与 `--only control-plane` 可以把两个平面拆到不同
主机上。此时数据面从控制面拉取自己已签名的配置包：控制面发布配置包时，只需一个
`/admin/gateway-bundle/stream`；在六键切换之前，则用按产物划分的
`/admin/policy/stream` 与 `/admin/registry/stream`。

**两种授权依据永不交叉。** 数据面从不读取角色，控制台从不读取权益。

---

## 2. 约定

### 2.1 错误信封

数据面（`/v1/messages` 除外）与控制面上的所有 JSON 错误统一如下：

```json
{ "error": { "code": "forbidden", "message": "…", "details": { } } }
```

- `code` 是**稳定的、机器可读的**类别（`forbidden`、
  `invalid_request`、`not_found`、`unauthenticated`、`unavailable` 等）。
- `details` 承载更细的原因。权益被拒时，稳定原因放在 `details.code`
  （`no_covering_grant`、`role_lacks_permission`、
  `capability`、`virtual_model_disabled`），并附带所涉地址或操作。
- 意外失败是 `500`，`code: "internal"`。

`/v1/messages` 改用 Anthropic 的信封：
`{ "type": "error", "error": { "type": "invalid_request_error" | …, "message": "…" } }`。

### 2.2 请求 id

每个通过准入的数据面请求都会在响应上获得 `x-request-id`。调用方可以自己提供，
否则由网关生成 `req_<uuid>`。这个 id 会出现在账本行、审计记录以及每一条结构化
日志中。

### 2.3 状态码

| 状态码 | 在此处的含义 |
|---|---|
| `200` | 已服务 |
| `204` | 无内容（`DELETE /admin/api/admin/session`） |
| `400` | 请求格式错误，或该模型无法执行该操作（`capability`） |
| `401` | 凭据缺失或无效 |
| `402` | 预算拒绝：`scope=budget-tag/<id>` 或某个节点路径 |
| `403` | 已认证但无权限（`no_covering_grant`、`role_lacks_permission`、`virtual_model_disabled`、CSRF/来源校验） |
| `404` | 地址或对象不存在，或对该调用方不可见 |
| `405` | 方法不被允许 |
| `409` | 冲突（存在在线引用、重复） |
| `410` | 已退役的接口面（`/admin/api/admin/scim`） |
| `429` | 限流拒绝；携带 `Retry-After` |
| `501` | 已通过准入，但当前构建对该路由没有实现（在 `/v1/embeddings` 上声明了 `embedding` 的模型；当构建**完全没有**组合 Anthropic 透传时的 `/v1/messages`；没有 Anthropic 兼容端点的模型会返回 `404`，见 §3.3） |
| `503` | 未就绪、正在排空，或 `no_entitlement_generation` |

### 2.4 网关设置的响应头

| 响应头 | 出现于 | 含义 |
|---|---|---|
| `x-request-id` | 每个数据面响应 | 关联 id |
| `X-Gateway-Model-Resolved` | chat | **实际服务的模型 id**（例如 `chat`），而非地址 |
| `X-Gateway-Fallback-Count` | chat | 所走的故障转移跳数 = 尝试次数 − 1（首个组合即服务时为 `0`） |
| `X-Gateway-Budget-Warning` | chat / messages | 每个标签在其告警阈值处一条：`scope=…; remaining=…; window=…`（重复出现的响应头） |
| `X-Gateway-Cache` | chat | L1 判定：`hit`、`miss`、`bypass`（被某条规则拒绝）或 `off`（该层已禁用） |
| `X-Gateway-Cache-Plan` | chat | L0 计划：`prefix=<12 hex>;stable=<tokens>;bp=<markers>;eligible=<bool>`，或该阶段未运行时为 `none`。`cache.exposePlanHeader: false` 会省略它 |
| `X-Accel-Buffering` | SSE 响应 | 始终为 `no`（AP2：流式保真） |
| `Retry-After` | `429` | 秒数，来自上游提供方或限流器 |

---

## 3. 数据面

### 3.1 认证

```
Authorization: Bearer sk-gw-<env>-<keyId>.<secret>
```

密钥在**准入**处解析，此时请求作用域尚未创建。准入被拒不会创建 fiber。
凭据错误是 `401 unauthorized`；身份插件抛错是 `503 unavailable`。

密钥记录承载权益：`models[]`、`virtualModels[]`、
`operations[]` 与 `budgetTags[]`（见 §5）。其 `principalType` 默认为
`service_account`。

### 3.2 模型地址

只有两种形式可调用：

| 形式 | 含义 |
|---|---|
| `<provider>/<model>` | 单个提供方，**无故障转移**（固定） |
| `<virtual_model>` | 该 VM 的环：按策略顺序排列的模型，每个模型的提供方按管理顺序排列 |

裸模型 id、裸提供方、未知虚拟模型、`<vm>/<model>` 以及三段式路径都返回 `404`。
VM 环按密钥的组合集合与 VM 引用过滤：密钥只对一个提供方有权益，就永远到不了另一个；
没有该 VM 引用的密钥，根本无法调用这个 VM 地址。

### 3.3 路由

| 方法 | 路径 | 操作 | 说明 |
|---|---|---|---|
| `POST` | `/v1/chat/completions` | `chat:complete` | OpenAI chat completions；JSON 或 SSE（`"stream": true`） |
| `POST` | `/v1/messages` | `messages:complete` | Anthropic Messages；需要一个具备 Anthropic 兼容端点的模型，否则返回 `404 not_found` |
| `POST` | `/v1/embeddings` | `embeddings:create` | 已完成准入与授权；在纯聊天模型上返回 `400 invalid_request`（`details.code: "capability"`），仅当模型声明 `embedding` 时才返回 `501 not_implemented` |
| `GET`、`HEAD` | `/v1/models` | `models:list` | 该密钥可以调用的地址 |
| `GET`、`HEAD` | `/v1/models/{address}` | `models:list` | 单个地址、其提供方，以及另一种形式 |
| `GET`、`HEAD` | `/healthz` | — | `{ "status": "ok" }`，从不经过准入 |
| `GET`、`HEAD` | `/readyz` | — | 就绪报告；未就绪时返回 `503` |
| `POST` | `/drain` | — | 翻转就绪状态并等待在途请求；`200` 表示已排空 / `503` 表示仍在排空中 |
| `GET`、`HEAD` | `/metrics` | — | Prometheus 抓取 |

**`/v1/embeddings` 与 `/v1/messages` 按模型拒绝，不按构建拒绝。** 两者都会先通过
准入，再走常规治理阶段，所以密钥、操作或模型组合缺失时，得到的仍是通常的
`401`/`403`。之后 `/v1/embeddings` 才去模型的注册表条目里查 `embedding` 能力：
纯聊天模型回应 `400 invalid_request` 且 `details.code: "capability"`；只有声明了
`embedding` 的模型才会走到 `501 not_implemented`。当前发布的起始路由是纯聊天的，
该能力虽然存在，却还没有任何实现来服务它。
`/v1/messages` 则解析实际服务组合的提供方端点：模型没有 Anthropic 兼容端点时，
会在 Anthropic 错误信封中回应 `404 not_found`
（`model "<address>" has no Anthropic-compatible endpoint`）；构建里完全没有组合
透传时，则回应 `501`。

**`/v1/models`** 返回该密钥可以调用的地址。每个持有的虚拟模型一条（id 即 VM id），
带上它的提供方备选项；后面是每个未被任何持有 VM 覆盖的 `<provider>/<model>` 条目。
`<vm>/<model>` 从不列出，因为它不是一个地址。

```json
{"object":"list","data":[
  {"id":"v_chat","object":"model","owned_by":"aifudogs","created":0,
   "also_available_as":["azure-us/gpt-4o","azure-eu/gpt-4o",
                        "volc-ark/deepseek-v4-flash"]},
  {"id":"omlx/demo-sft2","object":"model","owned_by":"omlx","created":0}
]}
```

同属两个 VM 的组合会出现在两边的备选项里；它是一个组合、两个地址。只持有 VM 内
某个直接组合的密钥，看到的是提供方地址而非 VM：授予的是 VM 引用。提供方详情会附加
`capabilities`、`tiers`、`region`、`serving_model` 以及能到达该组合的已持有 VM；
VM 详情则附加 `capabilities`、`models[]`、`upstream_routing.strategy` 与固定的
备选组合。

**所有发现类未命中都用同一个 404 响应体。** 裸模型 id、裸提供方、未知虚拟模型、
`<vm>/<model>`、三段式路径、未知地址、不可见地址以及无权益的地址，都这样回应：

```json
{"error":{"code":"not_found","message":"model \"<the caller's text>\" is not available to this tenant","details":{"model":"<the caller's text>"}}}
```

聊天路径可以说出*原因*（`details.code` 为 `model_not_found` 或
`no_covering_grant`）；发现路径不能。

### 3.4 权益真值表

| 密钥持有该组合 | 操作在 key.O 中 | 模型支持该操作 | 结果 |
|---|---|---|---|
| 否 | — | — | `403 no_covering_grant` |
| 是 | 否 | — | `403 role_lacks_permission` |
| 是 | 是 | 否 | `400 capability` |
| 是 | 是 | 是 | 已服务，已路由 |

`All` 表示每个模型支持的操作**加上** `models:list`；它从不隐含 `files:*`、
`batches:*` 或 `fine_tuning:*`。`/v1/models` 与 `/v1/models/{id}` 都要求
`models:list`；权限过窄的密钥得到 `403`，不会得到空列表。

### 3.5 流式

SSE 响应是 `text/event-stream`，带 `X-Accel-Buffering: no`，没有
`content-encoding`。OpenAI 流以终结性的 `data: [DONE]` 收尾，Messages 透传则以
Anthropic 的 `message_stop` 收尾。故障转移只发生在**第一个分片之前**；
分片一旦发出，流就会以结构化错误终止，该错误在 `error` 内附加 `requested_model`、
`attempts[]` 与 `failure_class`（属于附加字段，护栏拦截或客户端中断渲染的仍是
原来那个双键信封）。已经到达的用量照常计费（AP3）。

### 3.6 数据面上的状态管理 API

数据面**没有浏览器界面**：只读状态页及其 `/console` 资源已被移除（2026-11-26）。
给它供数的管理 API 仍然保留，配置了 `consoleKey` 时继续受它保护
（`Authorization: Bearer <consoleKey>`，或 `?key=<consoleKey>`）；没有
`consoleKey` 时它对外开放，这也是回环地址下的默认形态。管理 SPA 由控制面提供
（第 4 节）。

| 方法 | 路径 | 用途 |
|---|---|---|
| `GET` | `/admin/api/status` | 状态快照：`controlPlane`、`fleet`、`audit`、`usage`、`policy`、`providers`、`spend`、`plugins`、`guardrails`、`cache` |
| `GET` | `/admin/api/events` | SSE：按节奏推送该快照 |
| `POST` | `/admin/api/cache/lint` | 检查提示词的可缓存性 |
| `GET` | `/admin/api/cache/economics` | 某个前缀的缓存盈亏平衡点 |

---

## 4. 控制面

### 4.1 挂载点与认证

| 挂载点 | 用途 |
|---|---|
| `/admin/api` + §4.4 中的路径 | 管理 API，包括 `GatewayConfigBundle` 路由 |
| `/admin/policy/stream` | SSE：完整的策略/身份配置包（`signature: ''`；配置包外层信封才是签名） |
| `/admin/registry/stream` | SSE：注册表代次（`signature: ''`；在目标态中已退役，改由配置包承载第 4 节） |
| `/admin/gateway-bundle/stream` | SSE：一个已签名的 `GatewayConfigBundle`，`event: bundle` |
| `/admin/api/admin/runtime-report` | 权威的数据面运行时报告（POST） |
| `/admin/api/admin/events` | SSE：控制台变更事件 |
| `/admin/oidc/begin`、`/admin/oidc/callback` | 浏览器 SSO 握手 |
| `/admin/oidc/status` | 未经认证的能力探测：`{ "configured": boolean }` |
| `/scim` + `/scim/v2/...` | SCIM 2.0 目录接口面 |
| `/console`（前缀） | 管理控制台 SPA |

**管理 API 凭据，只能使用以下之一：**

1. `Authorization: Bearer <adminToken>`：用于 CLI、CI 和数据面的上报进程。
   不做 CSRF 校验，也不做 Origin 校验。
2. 会话 Cookie `aifudogs_admin`（HttpOnly）。以 Cookie 认证的**变更**请求还必须
   发送与可读的 `aifudogs_csrf` Cookie 相匹配的 `X-CSRF-Token`，并且 `Origin`
   必须是本控制面。不匹配则为 `403 csrf_failed` / `403 forbidden_origin`。
3. 由 OIDC 建立的浏览器会话（`/admin/oidc/begin`）。

**SCIM** 是独立的凭据：针对 `/scim` 使用 `Authorization: Bearer <scim token>`。
它不经过管理员会话中间件。已退役的管理端挂载接口面（`/admin/api/admin/scim/...`）
回应 `410 gone`。

### 4.2 会话

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/admin/api/admin/session` | 用回环引导令牌换取两个 Cookie；`{ "token": "…" }` → `{ expiresAt }`；`401 invalid_bootstrap_token` |
| `DELETE` | `/admin/api/admin/session` | 退出登录；吊销会话并清除两个 Cookie（`204`） |
| `GET` | `/admin/api/admin/session` | 调用方的会话：主体、角色、作用域、能力 |
| `GET` | `/admin/api/admin/credential` | 调用方是否存在本地存储的控制台凭据：`{ principalId, hasCredential, updatedAt? }` |
| `POST` | `/admin/api/admin/credential` | 替换调用方的控制台凭据：`{ credential, confirm }`；12–32 个字符，需含大写/小写/数字/符号；服务器只存储 Argon2id 哈希 |

### 4.3 流

| 方法 | 路径 | 认证 | 帧 |
|---|---|---|---|
| `GET` | `/admin/policy/stream` | 管理员 bearer | `event: bundle` + `ConfigBundle`；`formatVersion: 3`、`signature: ''`（网关信封才是签名） |
| `GET` | `/admin/registry/stream` | 管理员 bearer | `event: registry` + 注册表代次；`signature: ''`（目标态中已退役） |
| `GET` | `/admin/gateway-bundle/stream` | 管理员 bearer | `event: bundle` + 经 Ed25519 签名的 `GatewayConfigBundle`（五个分节） |
| `GET` | `/admin/api/admin/events` | bearer 或 Cookie | 供控制台使用的 `event: <kind>` 变更通知 |

数据面按退避策略重连；配置包被拒绝或无法验证时，它保留上一个已知良好的代次，
并失败关闭。

### 4.4 管理 API

路径都是**完整路径**（挂载点即 `/admin/api`）。`Action` 是该路由所需的 RBAC
操作；`Kind` 是策略解析的资源类型。

#### 组织树与类型

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/org` | `org:read` | org | 组织树（按调用方的委派收窄） |
| `GET` | `/admin/api/admin/org/units` | `org:read` | org | 节点列表 |
| `GET` | `/admin/api/admin/org/kinds` | `org:read` | org | 类型注册表 |
| `POST` | `/admin/api/admin/org/kinds` | `org:write` | org | 定义一种类型：`{kind, rank, allowedParents[], segment, singletonPerParent}` |
| `PATCH` | `/admin/api/admin/org/kinds/:kind` | `org:write` | org | 修改 `allowedParents`/`rank`/`segment` |
| `DELETE` | `/admin/api/admin/org/kinds/:kind` | `org:write` | org | 该类型下仍存在任何节点时拒绝 |
| `POST` | `/admin/api/admin/org/units` | `org:write` | org | 创建节点：`{parentId, kind, name, id?, defaultBudgetTagId?}` → `{id, path}` |
| `PATCH` | `/admin/api/admin/org/units/:id` | `org:write` | org | 重命名 `{name}` |
| `DELETE` | `/admin/api/admin/org/units/:id` | `org:write` | org | 节点仍持有子节点/密钥/限额/委派时拒绝；产生过支出的节点改为**停用** |
| `POST` | `/admin/api/admin/org/departments` | `org:write` | department | 遗留简写：`{id?, name}` |
| `PATCH` | `/admin/api/admin/org/departments/:id` | `org:write` | department | 重命名 |
| `DELETE` | `/admin/api/admin/org/departments/:id` | `org:write` | department | 删除/停用 |
| `POST` | `/admin/api/admin/org/teams` | `org:write` | team | 遗留：`{id?, name, departmentId}` |
| `PATCH` | `/admin/api/admin/org/teams/:id` | `org:write` | team | 重命名 |
| `DELETE` | `/admin/api/admin/org/teams/:id` | `org:write` | team | 删除/停用 |
| `POST` | `/admin/api/admin/org/projects` | `org:write` | project | 遗留：`{id?, name, departmentId, teamId}` |
| `PATCH` | `/admin/api/admin/org/projects/:id` | `org:write` | project | 重命名 |
| `DELETE` | `/admin/api/admin/org/projects/:id` | `org:write` | project | 删除/停用 |
| `POST` | `/admin/api/admin/org/applications` | `org:write` | application | 遗留：`{id?, name, departmentId, teamId, projectId}` |
| `PATCH` | `/admin/api/admin/org/applications/:id` | `org:write` | application | 重命名 |
| `DELETE` | `/admin/api/admin/org/applications/:id` | `org:write` | application | 删除/停用 |

这四个遗留简写通过同一棵组织树创建内置类型；租户自定义的类型使用
`POST /admin/org/units`。

#### 委派与成本中心

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/delegations` | `org:read` | org | 对调用方可见的委派 |
| `POST` | `/admin/api/admin/delegations` | `org:write` | org | `{id?, principalId, scopeUnitId?, capability?}`；capability 为 `admin` \| `operator` \| `viewer` |
| `POST` | `/admin/api/admin/users/:principalId/revoke` | `org:write` | org | 将主体状态置为 `revoked`；委派是只追加的 |
| `GET` | `/admin/api/admin/cost-centres` | `budget:read` | budget | 列表 |
| `POST` | `/admin/api/admin/cost-centres` | `budget:write` | budget | 创建 `{id?, code, name, parentId?}` |

#### 密钥

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/keys` | `key:read` | key | 列表（公开记录；不含密钥明文，也不含哈希） |
| `POST` | `/admin/api/admin/keys` | `key:issue` | key | 签发：请求体见 §4.5 → `{plaintext, record}`（明文只展示一次） |
| `PATCH` | `/admin/api/admin/keys/:id` | `key:update` | key | 修改 `name`、`orgUnitId`/`path`、`models`、`virtualModels`（或已弃用的 `groups` 别名）、`operations`、`budgetTags`、`dataRegion`；`null` 清空某个维度 |
| `POST` | `/admin/api/admin/keys/:id/rotate` | `key:rotate` | key | `{overlapMs?}` → `{plaintext, record}`；旧密钥在重叠期内仍然有效 |
| `POST` | `/admin/api/admin/keys/:id/revoke` | `key:revoke` | key | 立即吊销 |

`All` 只能由管理员签发（组织根上的 `policy:write`）：
否则返回 `403 all_operations_requires_admin`。密钥必须至少解析到一个模型与一个
操作；`All` 不得与它已经隐含的操作同时出现（包括 `models:list`）。

#### 策略（RBAC、ABAC、配置包）

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/role-mappings` | `policy:read` | policy | 列出外部角色 → 网关角色的映射 |
| `POST` | `/admin/api/admin/role-mappings` | `policy:write` | policy | 创建 `{id?, externalRole, role, scope}` |
| `DELETE` | `/admin/api/admin/role-mappings/:id` | `policy:write` | policy | 删除 |
| `GET` | `/admin/api/admin/policy/abac` | `policy:read` | policy | 列出 ABAC 规则 |
| `POST` | `/admin/api/admin/policy/abac` | `policy:write` | policy | 创建 `{id, effect, when, actions?, resources?}` |
| `DELETE` | `/admin/api/admin/policy/abac/:id` | `policy:write` | policy | 删除 |
| `GET` | `/admin/api/admin/policy/bundle` | `policy:read` | policy | 当前策略配置包的投影 |
| `POST` | `/admin/api/admin/policy/recompile` | `policy:write` | policy | 重新编译并发布下一代 |
| `GET` | `/admin/api/admin/guardrail` | `policy:read` | policy | 内容出口护栏策略（`{ orgId, policy }`；`policy: null` 表示使用部署文件中的策略） |
| `PUT` | `/admin/api/admin/guardrail` | `policy:write` | policy | 替换护栏策略（模式、类别、租户、推理开关、窗口）并发布 |
| `GET` | `/admin/api/admin/catalog` | `policy:read` | policy | 活动配置包中各 catalog 分节的只读投影 |
| `POST` | `/admin/api/admin/catalog` | `policy:write` | policy | 已退役；回应 `410 gone` 并指向 `/admin/api/admin/runtime-report` |
| `POST` | `/admin/api/admin/cache/lint` | `policy:read` | policy | 检查提示词的可缓存性 |
| `GET` | `/admin/api/admin/cache/economics` | `price:read` | price | 缓存盈亏平衡点 |

#### 注册表（配置包与虚拟模型）

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/registry/bundle` | `policy:read` | policy | 当前注册表代次（读取投影；不签名，配置包外层信封才是签名） |
| `POST` | `/admin/api/admin/registry/bundle` | `policy:write` | policy | 发布一个注册表代次（创作数据不签名；配置包外层信封是唯一的签名） |
| `GET` | `/admin/api/admin/registry/virtual-models` | `policy:read` | policy | 列出虚拟模型及其被密钥引用的数量 |
| `POST` | `/admin/api/admin/registry/virtual-models` | `registry:write` | policy | 创建 `{id, models:[{model, providers?}], upstreamRouting?, maxAttempts?, disabled?}` |
| `GET` | `/admin/api/admin/registry/virtual-models/:id` | `policy:read` | policy | 读取单个 VM 及其在线引用的影响面 |
| `PUT` | `/admin/api/admin/registry/virtual-models/:id` | `registry:write` | policy | 替换该 VM；若会导致引用它的 VM 或密钥变空则拒绝 |
| `DELETE` | `/admin/api/admin/registry/virtual-models/:id` | `registry:write` | policy | 任何密钥仍持有该引用时拒绝；要停用请设 `disabled` |
| `*` | `/admin/api/admin/registry/groups*` | — | — | 已退役：`410 gone`，并指明 `/admin/registry/virtual-models` |

#### 预算

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/budgets` | `budget:read` | budget | 预算视图 |
| `GET` | `/admin/api/admin/budgets/version` | `budget:read` | budget | 快照代次 |
| `GET` | `/admin/api/admin/budgets/snapshot` | `budget:read` | budget | 预算投影（`{snapshot, contentDigest}`；不签名） |
| `GET` | `/admin/api/admin/budgets/tags` | `budget:read` | budget | 列出标签 |
| `POST` | `/admin/api/admin/budgets/tags` | `budget:write` | budget | 创建 `{id?, name}` |
| `DELETE` | `/admin/api/admin/budgets/tags/:id` | `budget:write` | budget | 仍有密钥引用它或有限额指向它时拒绝 |
| `GET` | `/admin/api/admin/budgets/limits` | `budget:read` | budget | 列出限额 |
| `POST` | `/admin/api/admin/budgets/limits` | `budget:write` | budget | 创建 `{id?, targetKind, targetId, window, warnMicros?, hardMicros?, anchorAt?}` |
| `PATCH` | `/admin/api/admin/budgets/limits/:id` | `budget:write` | budget | 修改 `warnMicros`/`hardMicros`（`null` 清空） |
| `DELETE` | `/admin/api/admin/budgets/limits/:id` | `budget:write` | budget | 删除 |
| `GET` | `/admin/api/admin/budgets/rate-limits` | `budget:read` | budget | 列表 |
| `POST` | `/admin/api/admin/budgets/rate-limits` | `budget:write` | budget | 创建 `{id?, targetKind, targetId, rpm?, tpm?}` |
| `PATCH` | `/admin/api/admin/budgets/rate-limits/:id` | `budget:write` | budget | 修改 `rpm`/`tpm` |
| `DELETE` | `/admin/api/admin/budgets/rate-limits/:id` | `budget:write` | budget | 删除 |
| `GET` | `/admin/api/admin/budgets/consumption` | `budget:read` | budget | 各作用域的消耗 |
| `GET` | `/admin/api/admin/budgets/exceptions` | `budget:read` | budget | 列出例外 |
| `POST` | `/admin/api/admin/budgets/exceptions` | `budget:write` | budget | 创建 `{id?, targetKind, targetId, window, extraMicros, expiresAt}` |
| `DELETE` | `/admin/api/admin/budgets/exceptions/:id` | `budget:write` | budget | 删除 |

`targetKind` 为 `unit` \| `budget_tag` \| `key` \| `principal` 之一；`window`
为 `5hour` \| `daily` \| `weekly` \| `monthly` 之一。子级限额不得超过父级尚未分配的
余额（D82）；单元的默认标签只在签发密钥、且未显式指定标签时生效（D83/D88）。

#### 用量、分摊结算与对账

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `POST` | `/admin/api/admin/usage` | `usage:write` | usage | 数据面的上报进程：`{records:[…]}`，≤ 1000 行，每一行的租户都必须是调用方的 |
| `GET` | `/admin/api/admin/usage` | `usage:read` | usage | 行数 |
| `GET` | `/admin/api/admin/usage/cursor` | `usage:read` | usage | 最新的已接受 `completedAt`，或 `null`；数据面重启时的水位线 |
| `POST` | `/admin/api/admin/chargeback/close` | `usage:write` | usage | 关闭一个周期：`{period:"YYYY-MM", timezone?, policy?}` |
| `GET` | `/admin/api/admin/chargeback/statements` | `usage:read` | usage | 列出账单 |
| `GET` | `/admin/api/admin/chargeback/statements/:id` | `usage:read` | usage | 单个账单 |
| `GET` | `/admin/api/admin/chargeback/statements/:id/focus` | `usage:read` | usage | FOCUS 导出 |
| `GET` | `/admin/api/admin/chargeback/statements/:id/xlsx` | `usage:read` | usage | XLSX 导出 |
| `GET` | `/admin/api/admin/chargeback/statements/:id/pdf` | `usage:read` | usage | PDF 导出 |
| `GET` | `/admin/api/admin/chargeback/reconciliations` | `usage:read` | usage | 列出对账记录 |
| `GET` | `/admin/api/admin/chargeback/reconciliations/:id` | `usage:read` | usage | 单次对账 |
| `POST` | `/admin/api/admin/chargeback/reconciliations` | `usage:write` | usage | 执行：`{period, invoice \| lines, timezone?, threshold?}` |
| `POST` | `/admin/api/admin/chargeback/reconciliations/accept` | `usage:write` | usage | `{reason?}`；操作者即调用方 |

#### 审计

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/audit` | `audit:read` | audit | 过滤 `{actor?, target?, since?, limit?}`（以 JSON 请求体发送） |
| `POST` | `/admin/api/admin/audit/verify` | `audit:verify` | audit | 重算并验证**证据**链（已签名的审计记录；**账本**链是 `GET /admin/api/status` 所报告的内容，两者从不是同一事实）：`{chainId?, expectedHead?}`；仅当 `integrity: verified` **且**针对见证副本的 `truncation: none` 时才是 `valid: true`；`expectedHead` 仅用于诊断；未配置证据链时返回 `501` |

验证器把 `integrity` 与 `truncation` 当作两个独立的结论分别报告，只有**两者**都
通过时才把 `valid` 置为 true：`integrity: verified`，以及针对检查点日志的
**独立见证副本**的 `truncation: none`。`truncation: unknown`（没有见证锚点：
未发布检查点、仅有本地副本，或请求钉死了 `expectedHead`）与
`truncation: detected`（链在锚点之前就结束）都会让 `valid: false`，即使完整性
已经验证。一条完整却没有可信锚点的链，仍可能已经丢掉了尾部。调用方不得只凭
`integrity: verified` 就认为通过。

拒绝时，原因写在 `reason` 里：`checkpoint-no-verifier`（已签名的检查点但没有配置
密钥）、`checkpoint-signature`、`checkpoint-identity`（锚点指向另一条链或另一个
账本）、`checkpoint-log`（`prev` 主干断裂，或某个更早检查点发生回滚）、
`no-witness`（仅本地锚点）、`unauthenticated-anchor`（请求钉死的头部）、
`evidence-unavailable`，以及高水位回滚。没有验证器的已签名检查点、指向外来链的
锚点以及损坏的检查点日志，一律硬拒绝；仅本地锚点与请求钉死仍作为诊断信息可见，
并带有 `truncation: unknown` 与 `valid: false`。这与独立的
`aifudogs-verify-chain` 验证器遵循同一契约。

#### 服务账号

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `POST` | `/admin/api/admin/service-accounts/revoke` | `key:revoke` | key | `{jti, principalId, expiresAt, reason?}`；随下一个已签名配置包下发 |
| `GET` | `/admin/api/admin/service-accounts/revocations` | `key:read` | key | 黑名单 |

#### SCIM（已退役的管理端镜像）

管理端挂载的 SCIM 接口面已退役：`/admin/api/admin/scim` 下的每个路径都在认证之前
回应 `410 gone`，并指明 `/scim` 是替代者（§4.1、§4.6）。控制台的用户/组界面与
目录连接器使用 `/scim` 接口面及其供给令牌。

#### 会话、设置

| 方法 | 路径 | Action | Kind | 用途 |
|---|---|---|---|---|
| `GET` | `/admin/api/admin/session` | `session:read` | org | 调用方的会话 |
| `GET` | `/admin/api/admin/credential` | `credential:write` | org | 调用方已存储凭据的状态 |
| `POST` | `/admin/api/admin/credential` | `credential:write` | org | 设置调用方的控制台凭据 |
| `GET` | `/admin/api/admin/settings` | `org:read` | org | 部署设置 |

#### GatewayConfigBundle

所有路由都使用 `policy:read` / `policy:write` 与 `kind: 'policy'`。控制面持有
Ed25519 签名密钥；没有客户端提交私钥。这是**唯一**的签名密钥：注册表代次是不签名
的创作数据，预算投影不携带 HMAC 签名。

| 方法 | 路径 | 用途 |
|---|---|---|
| `GET` | `/admin/api/admin/bundle` | 当前已签名配置包 |
| `GET` | `/admin/api/admin/bundle/versions` | 只追加的版本历史 |
| `GET` | `/admin/api/admin/bundle/versions/:v` | 已脱敏的版本文档 |
| `POST` | `/admin/api/admin/bundle/drafts` | 从 `{document}` 或 `{from: v}` 创建草稿 |
| `POST` | `/admin/api/admin/bundle/versions/:v/validate` | 共享校验 + 诊断 |
| `POST` | `/admin/api/admin/bundle/versions/:v/approve` | 第二审批人（`approvals: two`） |
| `POST` | `/admin/api/admin/bundle/versions/:v/activate` | CAS 激活，要求 `reason` |
| `POST` | `/admin/api/admin/bundle/versions/:v/rollback` | 将较旧的文档作为新的前向版本发布 |
| `GET` | `/admin/api/admin/bundle/instances` | 实例群表：已应用/待处理/错误 |
| `POST` | `/admin/api/admin/bundle/instances` | 数据面 ACK |
| `GET` | `/admin/api/admin/bundle/mode` | 生效的严格版本模式及其来源 |
| `PUT` | `/admin/api/admin/bundle/mode` | 持久化模式覆盖（开发/测试用；生产返回 403） |
| `POST` | `/admin/api/admin/bundle/publish` | 在单个请求中编译、校验并激活一个版本 |
| `POST` | `/admin/api/admin/runtime-report` | 来自各数据面的权威运行时报告（取代 `POST /admin/catalog`） |

`GET /admin/api/admin/policy/bundle`、`/admin/api/admin/budgets/snapshot`、
`/admin/api/admin/catalog` 与 `/admin/api/admin/registry/bundle` 仍是活动配置包
各分节的字节兼容读取投影。

### 4.5 密钥请求体

`POST /admin/api/admin/keys` 与 `PATCH /admin/api/admin/keys/:id`：

```json
{
  "name": "ci",
  "environment": "live",
  "principalId": "svc:chat-api",
  "principalType": "service_account",
  "orgUnitId": "api",
  "path": "acme/eng/platform/gateway/api",
  "models": ["azure-us/gpt-4o"],
  "virtualModels": ["v_chat"],
  "operations": ["All"],
  "budgetTags": ["bt_prod", "bt_team_mlops"],
  "dataRegion": "eu-west-1"
}
```

- `models` 是 `<provider>/<model>` 地址，必须由某个虚拟模型声明（即活动目录的上限）；
  `virtualModels` 是活动的、不含斜线的 VM id（`groups` 是已弃用一版的别名）；
  `operations` 是 0-N 个名称或 `All`；`budgetTags` 是 0-N 个扁平 id。
- `PATCH` 里传 `null` 会清空对应维度（`{"models": null}`）。
- 签发或轮换时，响应体是 `{plaintext, record}`；明文此后不会再返回。

### 4.6 SCIM

`/scim`（以及 `/scim/v2/...`）使用自己的 bearer 令牌，协议是 SCIM 2.0。它会供给
`Users` 与 `Groups`；供给用户的令牌之后通过该目录解析。它刻意放在管理员会话
之外。

### 4.7 内容护栏规则

护栏**策略**是 API 对象（§4.4，`GET`/`PUT
/admin/api/admin/guardrail`），检测器**规则**不是。规则就是一条模式，而
JavaScript 的 `RegExp` 无法中断，所以规则包属于部署配置，由数据面在启动时编译。
已签名的配置包没法在请求进行中把它换掉。

`config/gateway.config.yaml`（`file` 相对于配置文件解析）：

```yaml
guardrail:
  rules:
    file: guardrail.rules.yaml   # required when the section is present
    mode: extend                 # extend (default) | replace
    disable: [pii.phone-nanp]    # shipped ids to switch off
```

- `extend` 会把文件中的规则追加到随附的 19 条规则之后，并拒绝重复的 id；
  `replace` 放弃随附规则包，是刻意留出的退出方式。
- `disable` 在合并**之后**移除 id。没有任何已合并规则声明的 id、合并后为空的规则包，
  以及超过 256 条规则的规则包，都会被拒绝。
- 规则只能引用随附的结构化检查（`luhn`、`ssn-ranges`、
  `ipv4-octets`、`iban-shape`、`cn-id-mod11`、`gb32100`、
  `has-digit-and-letter`）；它永远无法提供自定义函数。

该文件为 `schema: aifudogs.guardrail-rules/v1`，包含一个非空的 `rules:`
列表，元素为 `{id, category, description, pattern, flags?, checks?, dataClass?,
examples?}`。请用**单**引号包裹 `pattern`：双引号的 YAML 字符串会把 `\b` 变成
退格符。`dataClass` 在 `secret` 类别下默认为 `restricted`，其他情况默认为
`confidential`。

**任何故障都会启动失败，不会降级成警告。** 文件在监听器打开之前就已读取、合并、
编译完毕：文件不可读、schema 未知、列表为空、检查名称未知、模式超出可接受范围，或
`disable` id 有误，都会让 `aifudogs serve` 以 `StartupError`（阶段为 `guardrail`）
停止，并指出解析后的路径、字段（`rules[0].pattern`）、期望的内容与实际收到的内容。
编译后集合的摘要即每个决策上的 `policyVersion`
（`rules-v1:<12 hex>`），因此生效中的规则集是可审计的。

控制面的 `categories` 映射校验的是类别**名称**，不校验规则包：为某个没有任何规则
产出的类别设置策略键，在这里会被接受，并由数据面报告
（启动时以及每次应用配置包时的 `{type:'guardrail', event:'inert-category'}`）。
目录快照在 `guardrailRules` 下列出每一条已编译规则，并带
`source: 'builtin' | 'file'`。

---

## 5. 密钥记录

公开记录（密钥哈希/盐值永不返回）：

```ts
{
  id: string
  name: string
  environment: string            // "live" | "test"
  principalId: string
  principalType: 'user' | 'service_account'
  orgId: string
  orgUnitId?: string             // one node (D81)
  path?: string                  // the materialized path snapshot
  models?: readonly string[]     // 0-N <provider>/<model>
  virtualModels?: readonly string[] // 0-N live VM ids (`groups` is the deprecated alias)
  operations?: readonly string[] // 0-N, or ["All"]
  budgetTags?: readonly string[] // 0-N flat tags (D88)
  budgetTagId?: string           // deprecated alias for budgetTags[0]
  dataRegion?: string
  disabled: boolean
  createdAt: string
  updatedAt: string
}
```

**密钥上既没有 `role`，也没有 `roles`，也没有 `applicationId`。** 密钥是数据面
凭据；控制台权限属于会话，由委派授予。

`All` 展开为模型支持的操作加上 `models:list`，绝不会是网关自有的 `files:*`、
`batches:*` 或 `fine_tuning:*`。

---

## 6. 完整示例

```bash
# 1. a key, through the control API (bearer admin token)
curl -s -X POST http://127.0.0.1:9080/admin/api/admin/keys \
  -H 'authorization: Bearer '"$AIFUDOGS_CONTROL_ADMIN_KEY" \
  -H 'content-type: application/json' \
  -d '{"name":"ci","virtualModels":["v_chat"],"operations":["All"]}'

# 2. what it may call
curl -s http://127.0.0.1:8080/v1/models \
  -H 'authorization: Bearer sk-gw-live-…'

# 3. a completion, streamed
curl -sN http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-gw-live-…' \
  -H 'content-type: application/json' \
  -d '{"model":"v_chat","stream":true,
       "messages":[{"role":"user","content":"hi"}]}'

# 4. the same pair, pinned to one provider (no failover)
curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-gw-live-…' \
  -H 'content-type: application/json' \
  -d '{"model":"azure-us/gpt-4o","messages":[{"role":"user","content":"hi"}]}'

# 5. the console: sign in with the loopback bootstrap token
curl -s -i -X POST http://127.0.0.1:9080/admin/api/admin/session \
  -H 'content-type: application/json' -d "{\"token\":\"$AIFUDOGS_CONTROL_ADMIN_KEY\"}"

# 6. the operator's check gate
node scripts/test-client.mjs --base http://127.0.0.1:8080 \
  --key sk-gw-live-… --model v_chat --stream
```

---

## 7. 刻意缺省的内容

- 没有匿名模式：没有凭据族时网关拒绝启动，
  并且在非回环监听地址上会拒绝 `apiKeys`。
- 虚拟模型自己的环之外没有跨模型故障转移：遍历只覆盖其 `models[]` 声明的模型 id。
- 没有裸模型 id：`model: "gpt-4o"` 返回 `404`。
- 没有三段式地址：`<provider>/<model>/<x>` 返回 `404`。
- 密钥上没有角色：控制台权限来自对某个节点的委派。
- 没有 `models:read` 的拆分：`models:list` 同时覆盖列表与详情。
- 没有 `x-aifudogs-model` / `x-aifudogs-attempts` 别名：发布的响应头是
  `X-Gateway-Model-Resolved` 与 `X-Gateway-Fallback-Count`。
