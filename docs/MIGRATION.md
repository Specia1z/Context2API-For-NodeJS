# Context2API v2 — 纯 Node 单体重写

将现有的 **Node relay + Go 号池 + Python 注册机** 三语言项目，合并为单一 Node.js 项目。

> **状态**：阶段 0 ✅ · 阶段 1（relay 升 v7）✅ · 阶段 2a（存储/迁移/代理池）✅ · 阶段 2b（号池业务逻辑）← 下一步

---

## 为什么是纯 Node

| | Go 单体 | **纯 Node 单体** |
|---|---|---|
| Vercel AI SDK v7 | ❌ 不存在（官方纯 TS） | ✅ 真正用上 `ai@7.0.58` |
| relay 5838 行业务逻辑 | 全部重写 | ✅ **保留** |
| 号池 5888 行 | 保留 | 移植（可砍 623 行未启用的 WARP） |
| 注册机 | 已有 Go 版 | 移植（`worker_threads` 解 PoW） |
| 数据库 | modernc sqlite | ✅ Node 24 内置 `node:sqlite`，零依赖 |
| 单文件部署 | 原生 | ✅ Node SEA（已有 `build-linux.sh`） |

决定性因素是那 5838 行 relay：四套协议转换、缓存断点、积分感知路由、会话粘性、failover、tool-call salvaging。这是项目里调得最细的部分，Go 方案要全部重做。

---

## 阶段 0：协议探针结论（已实测验证）

所有结论均由**真实 key 打真实上游**得出，非推测。

### 上游 gateway 协议

```
POST https://workspace.context.ai/api/inference/vercel/v1/ai/language-model

ai-gateway-protocol-version: 0.0.1              ← v5/v7 相同，未变化
ai-gateway-auth-method: api-key
ai-language-model-specification-version: 2 或 4  ← 两者皆返回 200 ✅
ai-language-model-id: anthropic/claude-haiku-4.5
ai-language-model-streaming: true               → text/event-stream
```

**关键结论：上游同时支持 spec 2（v5）和 spec 4（v7），升级路径畅通。**

> ⚠️ 踩坑记录：只发 `ai-language-model-specification-version` 而漏掉
> `ai-gateway-protocol-version` 会得到误导性的 400
> `"Unsupported gateway protocol version"` —— 报的是 gateway 协议版本，
> 不是 language-model spec 版本。两个 header 都必须带。

### v7 SDK 实测结果

| 能力 | 结果 |
|---|---|
| `generateText` | ✅ 正常 |
| `streamText` | ✅ 正常 |
| `providerMetadata.gateway.cost` | ✅ 存在（积分路由依赖它） |
| tool calling + `jsonSchema` | ✅ 正常，`finishReason: "tool-calls"` |
| **prompt caching** | ✅ 实测 4404 tokens 写入 → 读回 |
| `extractUsage()`（现有代码） | ✅ **无需修改**即兼容 v7 usage 结构 |

### v7 破坏性变更

**1. `experimental_generateImage` → `generateImage`**（已稳定，去掉前缀）

**2. system message 默认被拒绝**

```js
// v7 直接报错：
// "System messages are not allowed in the prompt or messages fields.
//  Use the instructions option instead."
messages: [{ role: 'system', content: '...' }]
```

三种可用写法，**relay 现有代码走的是第三种，无需改动**：

```js
// ① 新推荐：instructions 选项
generateText({ model, instructions: '...', messages: [...] })

// ② part 级 cacheControl
messages: [{ role:'user', content:[{ type:'text', text:'...',
  providerOptions:{ anthropic:{ cacheControl:{ type:'ephemeral' }}}}]}]

// ③ relay 现用：显式放行 system-in-messages（v7 仍支持 ✅）
generateText({ model, allowSystemInMessages: true, messages:[
  { role:'system', content:'...', providerOptions:{...} }, ...
]})
```

> 为什么 relay 必须用 ③：`withCacheBreakpoints()` 要把 system 折叠成一条带
> `cacheControl` 的 system message 来吃 Anthropic ephemeral 缓存。
> `instructions` 选项目前无法挂载 per-message 的 cache 断点。
> 实测确认 `allowSystemInMessages: true` 在 v7 下缓存正常命中。

### 环境实测

- Node **v24.18.0**
- `node:sqlite` 可用 → 已成功直读现有 `pool.db`
- PoW 单线程：12 bits ≈ 24ms · 16 bits ≈ 105ms · 20 bits ≈ 3.4s
  （比 Go 慢约 10x，但注册瓶颈是 429 限流而非 CPU；用 `worker_threads` 池化足够）
- 现有号池 `egress_mode=direct` → 623 行 WARP/WireGuard 代码**不移植**

---

## 阶段 1：relay 升 v7（已完成 ✅）

### 实际改动量：2 处

全部 5838 行业务逻辑**原样保留**，只改了两处：

```diff
- import { experimental_generateImage as generateImage } from "ai";
+ import { generateImage } from "ai";
```

```diff
- "type": "commonjs"     ← npm init -y 的默认值，会导致 admin.html.js 无法 import
+ "type": "module"
```

`extractUsage()` 因为早已做了多版本防御，**未修改即兼容 v7**。

### 四协议端到端验证（真实上游）

| 端点 | 结果 |
|---|---|
| `POST /v1/chat/completions` | ✅ |
| `POST /v1/messages` | ✅ |
| `POST /v1/messages`（stream） | ✅ SSE 事件序列完整 |
| `POST /v1/responses` | ✅ |
| `POST /v1beta/models/{m}:generateContent` | ✅ |
| tool calling（经 relay） | ✅ `stop_reason: tool_use` |
| **prompt caching（经 relay）** | ✅ 4402 tokens 命中，`ephemeral_5m` 拆分正确 |
| `/v1/usage` 用量与积分统计 | ✅ `creditsSpent` 正常累加 |
| 上游模型列表 | ✅ 拉取到 315 个 |

### 回归测试

```bash
node --test test/live.test.mjs     # 6/6 通过
```

打真实上游，消耗极少量积分。无 key 时自动跳过。专门守护三件事：
gateway cost 字段存在（积分路由依赖）、`allowSystemInMessages` 仍可用、
以及**反向断言** —— 不加该 flag 时 system message 仍被拒绝（防止注释失效）。

### ⚠️ 排查记录：缓存"失效"是误报

测试中一度观察到缓存完全不命中（`cacheWriteTokens: 0`），
排查后确认**并非 v7 回归，而是测试载荷太小**。

> **Anthropic 有最小缓存阈值（Haiku ≈ 2048 tokens），低于此值静默不缓存 ——
> 表现和"缓存功能坏了"一模一样。**

1810 tokens 的载荷三种写法（system / user-part / instructions）全部不缓存；
换成 4400 tokens 后全部正常。已在 `test/live.test.mjs` 里以
`CACHE_MIN_TOKENS` 常量固化这个坑。



```json
{
  "ai": "^7.0.58",
  "@ai-sdk/gateway": "^4.0.46",
  "zod": "^4.4.3",
  "express": "^5.2.1"
}
```

注意 express 已是 **5.x**（原项目 4.x），路由与错误处理行为有差异，移植时需留意。

---

## 阶段 2a：存储 / 迁移 / 代理池（已完成 ✅）

```
src/pool/store.mjs     node:sqlite 存储层（零依赖）
src/pool/migrate.mjs   旧 Go 库迁移（只读源、幂等）
src/pool/proxy.mjs     全新代理池
test/pool.test.mjs     19 项测试全部通过（离线，可随处运行）
```

### 数据迁移（已执行）

```bash
node src/pool/migrate.mjs ../account-pool/backend/data/pool.db data/pool.db
# → 136 账号 / 100 active / 55296 积分 / 570 条时序 / 51 条用量全部关联
```

- **源库只读**，旧 Go 号池仍可运行，可反复重跑
- **幂等**：按 email UNIQUE 去重，重跑为 `+0 new, 136 updated`
- **保留原始 `created_at`** —— 否则迁移后所有账号看起来都"刚注册"，
  会瞬间打满自动补号的每日上限
- 丢弃 WARP/egress 设置（新代理池模型不同，旧值也无信息量）

### schema 相比 Go 版的改进

| 变更 | 原因 |
|---|---|
| 新增 `last_used_at` | 旧库无法回答"哪个 key 最久没用"，做不了 LRU，也查不出静默不被调度的 key |
| 新增 `proxies` 表 | 代理健康状态持久化，不再是重启即丢的内存 + 逗号分隔字符串 |
| `key_usage.account_id` | 旧版靠**两种语言各自生成的 masked key 字符串**对账，两边实现必须永远逐字节一致，否则行会静默失配 |

### 代理池（重新实现）

砍掉 623 行从未启用的 WARP/WireGuard（`egress_mode=direct`）。相比 Go 版：

- **失败的代理会退出轮换** —— Go 版盲目轮询，429 或挂掉的代理不跳过，
  每 N 次注册就固定撞一次同一个坏出口。现在失败即进入定时冷却。
- **健康状态持久化**，重启不丢
- **定期健康检查**，不再只能手动点按钮

### ⚠️ 重大陷阱记录（3 个，全部实测踩中）

**1. 全局 `fetch` 不支持 `dispatcher`**

```js
fetch(url, { dispatcher })      // ❌ UND_ERR_INVALID_ARG
import { fetch } from 'undici'  // ✅ 必须用 undici 自带的
```

**2. `socks-proxy-agent` 桥接会被静默忽略 —— 最危险的一个**

```js
new Agent({ connect: new SocksProxyAgent(url) })  // ❌ 请求直连出网
```

undici 的 `connect` 期望的是**连接函数**，传 http.Agent 会被无声丢弃，
流量全部走本机直连。后果极其隐蔽：**一个指向 `127.0.0.1:9`（无监听）的
死代理，健康检查显示"可用"** —— 因为成功的其实是本机连接。
所有注册以为自己在轮换出口，实际共用同一个 IP。

改用 undici 内置的 `Socks5ProxyAgent`（实测：死代理正确报 `ECONNREFUSED`），
已在测试中加回归守护。

**3. `Socks5ProxyAgent` 的两个调用形态坑**

```js
new Socks5ProxyAgent({ uri: url })             // ❌ 报 "must use socks5://"，看着像代理配错
new Socks5ProxyAgent(url, { connect: {...} })  // ❌ 请求时 this[kConnector] is not a function
new Socks5ProxyAgent(url, { keepAliveTimeout })// ✅ URL 位置参数，且不能传 connect
```

另外 undici 把传输层错误包成裸的 `TypeError: fetch failed`，真实原因藏在
`.cause` 链里。已加 `describeFetchError()` 逐层展开，否则界面只显示
"fetch failed"，运维无法判断是拒绝、超时还是认证失败。

---

## PoW：可选的降级路径（已实测确认不需要）

`src/pool/pow.mjs` + `src/pool/pow-worker.mjs`

**实测结论（2026-08）**：完整的合法注册请求返回 **200，全程零 PoW 挑战**。

```
POST /api/auth/sign-up/email  (合法 payload + 真实邮箱域名)
→ 200, X-PoW-Challenge: (none)
```

所以 PoW 按**纯降级路径**实现，正常流程零开销：

- 只有上游真的返回 **423 + `X-PoW-Challenge`** 才会触发
- worker 线程**惰性创建** —— 从未遇到挑战的部署永远不会 spawn 线程
- `POW_ENABLED=false` 可直接拒绝挑战（快速失败，不烧 CPU）

### 为什么仍要用 worker_threads

难度指数增长，求解是一个紧凑的同步哈希循环。单线程实测：

| 难度 | 耗时 |
|---|---|
| 12 bits | 24 ms |
| 16 bits | 105 ms |
| 20 bits | **3.4 s** |

20 bits 在主线程上会**卡死事件循环 3.4 秒** —— 阻塞的不只是注册，
而是整个 relay 的请求处理。一个罕见的降级路径不该有能力拖垮整个服务。

实测放到 worker 后：**848ms 完成，主线程最大延迟 11ms**。

并发上限 `min(4, CPU-1)`：PoW 是纯 CPU 负载，放任 N 个注册各抢一个核心会
饿死事件循环，表现出来像网络故障而非 CPU 问题。超出上限的请求排队而非丢弃。

---

## 阶段 2c：基础设施重写（进行中）

为"可维护 / 高并发"重写的地基，全部基于实测数据而非假设。

```
src/core/logger.mjs       结构化日志（scope 化，支持 JSON）
src/core/config.mjs       集中配置 + 启动校验（43 个变量）
src/core/snapshot.mjs     快照缓存（TTL + 失效 + 降级 serve-stale）
src/core/concurrency.mjs  Semaphore / mapLimit / retry+jitter / 熔断器
src/core/transport.mjs    上游连接池调优
src/pool/view.mjs         存储读视图（集中失效）
src/pool/contextai.mjs    上游客户端（可注入 baseUrl，全离线可测）
```

### 性能：实测数据

**发现 1 — `node:sqlite` 是同步的，这是高并发头号杀手**

10k 账号下一次全表读 = 7-9ms **阻塞事件循环**。不是"请求变慢"，是所有在途请求一起卡住。

| 场景 | p95 事件循环卡顿 |
|---|---|
| 直读 SQLite，50 并发 | **440 ms** |
| 快照层，200 并发 | **18 ms**（基线） |

缓存命中率 99.5%。写入实测 0.03ms/op，确认不是瓶颈 → 写直写、读走快照。

**发现 2 — 上游连接池未配置（Node 默认无界）**

本地 mock 上游，排除网络抖动，3 轮取中位数：

| connections | 吞吐 | p99 |
|---|---|---|
| 无界（默认） | 1745 req/s | **388 ms** |
| 32 | 2672 req/s | 103 ms |
| **64（采用）** | **2706 req/s** | **105 ms** |
| 128 | 2204 req/s | 137 ms |
| 512 | 1939 req/s | 170 ms |

裸 HTTP 层 **吞吐 +55%、p99 -73%**；经完整 SDK 链路 **+17.5% / p99 -16%**（SDK 序列化开销摊薄了收益）。

> ⚠️ **连接数不是越大越好**：512 比 64 慢 30%。无界 socket 不增加容量，只增加竞争。
> 首轮单次测量得出"128 最优"，跑 3 轮中位数后发现是噪声 —— **这类调优必须用中位数**。

**发现 3 — relay 转发热路径本身不是瓶颈**

`nextEntry()` 0.66µs、`recordUsage()` 0.60µs，且从 10 个到 5000 个 key **不退化**。

### ⚠️ 抓到的严重 Bug

**Semaphore 限流完全失效：`limit=3` 实际放行 19 个。**

`#drain()` 唤醒等待者后，等待者的 `active++` 在**下一个微任务**才执行，循环仍看到旧计数，于是把整个队列一次性放行。

后果：所有并发限制静默失效（注册并发、PoW worker 上限、代理轮换），要到上游限流或 OOM 才会暴露。修复方式是在 `#drain()` 里**同步占位**再唤醒。已加 limit=1/3/8 回归测试。

### 可靠性设计

- **快照加载失败 → 继续服务旧数据**：key 查询挂掉会让整个 relay 下线，积分数字旧 30 秒不会
- **`touchKey` 不失效缓存**：否则每请求炸缓存，440ms 卡顿立刻回来
- **retry 带 full jitter**：确定性退避会让客户端同步成重试波，把上游二次打死
- **熔断器半开只放一个探针**：依赖恢复瞬间不被积压请求二次打死
- **上游错误三分类**：`dead`（401/403/凭据失效 → 永久停用）· `transient`（429/5xx → 重试）· 其他（400 → 不重试，重试也不会成功）
- **配置启动校验**：`PORT=abc`、`AUTOFILL_TARGET < MIN` 等 7 类错误在启动时报错退出，而非运行时诡异行为

### 阶段 2d：号池业务逻辑

```
src/pool/mail.mjs         邮箱提供方（cfmail / vmail）
src/pool/registrar.mjs    注册编排 + JobRunner（单槽、可断线重连）
src/pool/credits.mjs      积分刷新状态机
src/pool/autofill.mjs     自动补号（四道闸门）
```

**安全不变量（最重要的一条）**：账号只在**权威余额读取成功**（HTTP 200 + 数字余额）时才标记为 `exhausted`。超时、429、5xx、解析失败一律记为 `transient`，**状态不变**。

实测验证：模拟上游全挂，10 个账号全部返回 500 → 全部 `transient`，池子 10 个 active **一个不少**。若无此保护，一次上游抖动就会清空整个号池，relay 开始 503，而数据库里全是可用的 key。

其他关键设计：
- **DB 行在首次网络调用前创建** —— 崩溃后留下可见的 `failed` 行，而不是一个烧掉的邮箱和零线索
- **积分查询失败不丢 key** —— metering 端点抖动不该作废刚花邮箱换来的 key
- **邮箱服务挂掉立即中止整批** —— 对每个账号都会同样失败，重试只是浪费
- **relay 上报的模糊错误会重新探测** —— 单次请求失败远弱于权威余额读取，直接相信会误杀有余额的账号
- **每日上限计入失败注册** —— 失败同样消耗邮箱和 IP 信誉

### 阶段 2e：API 与服务装配

```
src/pool/api.mjs        REST + SSE（与 Go 版线兼容）
src/pool/service.mjs    服务装配 + 后台定时任务 + 生命周期
```

与 Go 版**线兼容**，现有 relay 指向 `ACCOUNT_POOL_URL` 无需改动：
`GET /api/keys?format=detail|plain|env` · `POST /api/keys/report` · `POST /api/usage/ingest`

安全细节：
- 静态 token 用**常量时间比较** —— `===` 会通过时序泄漏长度和前缀，而它守护着池里所有 key
- `/api/accounts` **永不返回 `session_cookies`**（活跃会话凭据），只给 `has_cookies` 布尔
- 批量删除**拒绝 `status=active`** —— 一个手滑的查询参数不该能清空所有可用 key
- SSE **必须有心跳**：注册轮次可能静默数分钟，无心跳会被反代掐断
- 客户端断开**不取消任务** —— 那是在花真钱

### ⚠️ 装配时抓到的缓存一致性 Bug

批量注册明明成功（日志显示 2 个账号 600 积分），但 `/api/stats` 返回全 0。

原因：注册直接写 `store`，而 API 读的是快照视图 —— **8 处写入路径全部绕过了缓存失效**。

修复方式不是在调用处逐个补 `invalidate()`（下次加写入路径必然再漏），而是**让 store 自己广播变更**：

```js
store.onMutate(() => views.invalidate(ACCOUNT_VIEWS));
```

`touchKey` 刻意**不广播** —— 它每个转发请求都触发，失效缓存会让 440ms 卡顿立刻回来。两条不变量都已加回归测试。

---

## 阶段 3：单进程合并

```
src/pool/backend.mjs   key 来源抽象（RemoteBackend / EmbeddedBackend）
```

三种拓扑，**一套代码路径**。`gateway.mjs` 不再感知部署形态：

| 模式 | 配置 | key 来源 |
|---|---|---|
| `static` | 仅 `CONTEXT_API_KEY` | 静态 key |
| `remote` | `ACCOUNT_POOL_URL` | HTTP 轮询独立号池服务 |
| **`embedded`** | `POOL_MODE=embedded` | **同进程直读，零 HTTP** |

### 实测：单进程模式

```bash
POOL_MODE=embedded DB_PATH=data/pool.db node server.mjs
# → 号池已启动 accounts=136 credits=55296
# → Key Source: embedded(data/pool.db)
# → API Keys: 100 loaded, strategy=credit-aware
```

号池 API（`/api/*`）、relay 四协议、404 全部在**同一端口**共存。真实推理已验证。

### embedded 的三个实际收益

1. **零延迟可见性**：远程模式轮询间隔 60s —— 新注册的 key 要等一分钟才可用，被停用的 key 还会继续被派发一分钟。嵌入模式实测 **200ms 内生效**（事件驱动，非轮询）。
2. **无 masked-key 往返**：远程用量上报靠 12 字符掩码串关联，**两套代码库必须永远逐字节一致**，漂移则所有用量行静默失配。嵌入模式直接传 account id。
3. 无序列化、无 socket、无需给自己发认证 token。

### ⚠️ 装配时抓到的两个 Bug

**1. 404 catch-all 吃掉了整个号池路由**

Express 按注册顺序匹配。catch-all 注册在 `app.use("/api", …)` 之前，导致所有 `/api/*` 返回 `Unknown endpoint` —— 而路由明明挂载了。已移到最后并加注释说明为何必须最后注册。

**2. embedded 模式只在启动时同步一次，之后永不更新**

比远程模式更糟（至少那个还轮询）。实测：删掉一个账号后池里 100→99，relay 仍是 100。

修复用**事件驱动**而非再加一个定时器 —— store 本就广播自身变更：

```js
poolService.store.onMutate(() => queueMicrotask(resync));
```

用 microtask 合并：一次批量注册会触发数百次 mutation，逐行重建网关映射纯属浪费。已加测试验证 40 次 mutation 被合并成个位数 resync。

---

## 阶段 4：WebUI

```
frontend/              React 19 + TypeScript + Tailwind v4 + Recharts
scripts/build-ui.mjs   构建产物内联进 src/ui/bundle.mjs
```

六个面板，覆盖后端全部 23 个端点：

| 面板 | 内容 |
|---|---|
| **总览** | 关键指标 · 24h 流量图 · 哨兵/缓存/账号健康 |
| **账号** | 筛选/搜索/分页 · 单个或批量刷新积分 · 恢复误判 · 导出 |
| **注册** | 按数量或目标额度 · **SSE 实时日志** · 进度条 · 可中途取消 |
| **用量** | 模型 Top12 · 每 key 消耗/缓存命中/剩余积分 |
| **自动化** | 补号水位线可视化 · 每日配额 · 退避状态 · 代理池健康 |
| **测试** | 模型浏览 · 在线对话 · curl / 客户端接入片段 |

### 设计取舍

- **单文件内联**：Vite 产物是一个自包含 HTML（JS+CSS 全内联），
  再嵌成 JS 字符串。无需静态文件中间件，`build-linux.sh`（Node SEA）
  产出的仍是真正独立的单二进制。
- **SSE + 轮询**：注册进度走已有 SSE；其余面板轮询（5s/10s）。
  轮询成本极低 —— 读的全是内存快照（实测 200 并发 p95 18ms）。
- **图表画增量而非累计值**：存储的是生命周期累计计数，直接画会得到
  一条单调上升的斜线，完全看不出流量**何时**发生。
- **控制台本身不鉴权**：浏览器导航无法携带 `Authorization` 头，
  拦截 HTML 会导致设了 `RELAY_API_KEY` 后界面直接打不开。
  页面是惰性外壳，所有数据来自受保护的 `/api/*` 与 `/v1/*`。
- **表单只初始化一次**：5 秒轮询若持续覆盖表单，用户输入会被清空。

### 构建

```bash
npm run build:ui   # 编译前端并内联（657 KB）
npm run dev:ui     # HMR 开发（5173，API 代理到后端）
```

### 测试

```bash
npm test          # 147 项，全部通过，23s（离线）
npm run test:live # 6 项，打真实上游，消耗极少积分
```

全部离线（内存 SQLite + 本地 mock 上游），无需网络、积分或真实账号。
`ContextClient` 的 `baseUrl` / `backoffBaseMs` 均可注入 —— 否则退避路径单个测试就要跑 10 秒。

---

## 推进计划

```
阶段 0  协议探针 ......................................... ✅ 完成
阶段 1  relay 升 v7（保留业务逻辑）+ 四协议端到端验证 ......... ✅ 完成
阶段 2a 存储 + 数据迁移 + 代理池重写 ....................... ✅ 完成
阶段 2b PoW 降级路径（可选，惰性） ......................... ✅ 完成
阶段 2c 基础设施重写（日志/配置/快照/并发/传输/上游客户端） .... ✅ 完成
阶段 2d 号池业务逻辑（注册编排/积分状态机/自动补号） ......... ✅ 完成
阶段 2e REST + SSE API + 服务装配 .......................... ✅ 完成
阶段 3  合并单进程（三种拓扑：static / remote / embedded） ... ✅ 完成
阶段 4  WebUI 重构（React + TS + Tailwind v4 + Recharts） ... ✅ 完成
```

**数据决策**：不迁移旧 `pool.db`，全新开始。

---

## WebUI 说明

现有前端**实质上已是 shadcn/ui**（Radix + CVA + tailwind-merge + lucide），
但组件是手抄的，缺 `components.json`，无法用 `npx shadcn add`。

重构目标：正规 shadcn/ui 初始化 + React Bits，补齐现有 UI 未暴露的数据
（每 key 剩余积分、cooldown 状态、sentinel 状态、自动补号面板 —— 后端
`/v1/usage` 早已返回 `creditsLeft` 等字段，前端从未渲染）。

前端产物是静态文件，与后端语言无关。
