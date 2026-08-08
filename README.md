<div align="center">

# 🌉 Context2API

**把 Context.ai Gateway 包装成 Anthropic / OpenAI / Codex / Gemini 四套原生 API**

一个纯 Node.js 单体服务：协议中继 + 账号池 + 自动注册机，开箱即用。

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![AI SDK](https://img.shields.io/badge/Vercel_AI_SDK-v7-black?logo=vercel&logoColor=white)](https://ai-sdk.dev)
[![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)](https://expressjs.com)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![Tests](https://img.shields.io/badge/tests-223_passing-success)](#-测试)
[![License](https://img.shields.io/badge/license-ISC-blue)](#-许可)

</div>

---

## ✨ 这是什么

Context2API 把上游 **Context.ai Gateway**（Vercel AI Gateway 协议）翻译成四套主流客户端能直接用的 API。你可以让 Claude Code、Codex、Gemini CLI 等工具直接指向本服务，无需改动客户端代码。

```
┌─────────────┐     ┌──────────────────────────┐     ┌────────────────┐
│ Claude Code │     │       Context2API        │     │  Context.ai    │
│ Codex       │────▶│  协议转换 · 号池 · 路由    │────▶│   Gateway      │
│ Gemini CLI  │     │  缓存 · 粘性 · 故障转移    │     │  (315+ models) │
└─────────────┘     └──────────────────────────┘     └────────────────┘
```

---

## 🚀 核心特性

### 🔌 四套协议，一个服务

| 协议 | 端点 | 兼容客户端 |
|---|---|---|
| 🟣 **Anthropic Messages** | `POST /v1/messages` | Claude Code |
| 🟢 **OpenAI Chat** | `POST /v1/chat/completions` | 通用 OpenAI 客户端 |
| 🔵 **OpenAI Responses** | `POST /v1/responses` | Codex |
| 🔴 **Gemini 原生** | `POST /v1beta/models/{model}:{action}` | Gemini CLI / SDK |

流式与非流式全支持，含工具调用、多模态（图片 / PDF）、扩展思考。

### 💰 成本优化

- **📦 提示词缓存** — 三种策略可在 WebUI 实时切换，无需重启
  - `manual` 中继自己打断点（稳定前缀 + 会话尾部），号池多 key 部署推荐
  - `auto` 交给网关决定（`caching: 'auto'`），单 key 长会话更合适
  - `off` 完全关闭，仅适合一次性流量
- **🎯 会话粘性** — 同一会话绑定同一个 key，最大化缓存命中率
- **🧠 积分感知路由** — 新会话走「最富」的 key；haiku 等廉价请求走「最穷」的 key 榨干尾款；余额将尽时在上下文还小的时候主动迁移，避免满上下文被迫冷写
- **📊 用量统计** — 按 key / 按模型统计 token、缓存命中率与真实美元成本

### 🛡️ 可靠性

- **🔄 请求级故障转移** — 402/401 自动冷却该 key 并换下一个；流式仅在首字节前重试
- **⚡ 连接池调优** — 实测 64 连接为拐点：吞吐 +55%，P99 延迟 -73%
- **🚨 上游哨兵** — 额度耗尽时邮件 / Webhook 告警，并自动探测恢复
- **⏱️ 超时与中断** — 客户端断连即中止上游请求，不再为没人看的响应付费

### 🏦 账号池（内置）

- 批量自动注册 `workspace.context.ai` 账号，自动提取 `ctx_` key
- 内置临时邮箱对接（temporam / cloudflare_temp_email / VMAIL）
- 积分自动刷新、失效账号自动降级、可选自动补号
- 支持代理池轮换，失败自动冷却

### 🎨 管理后台

内置 React 控制台（`/admin`），单文件内联、零静态资源依赖：
总览 · 账号管理 · 批量注册（SSE 实时进度）· 用量图表 · 自动化 · 在线测试 · 设置

---

## 🧰 技术栈

**后端**

| 技术 | 用途 |
|---|---|
| ![Node.js](https://img.shields.io/badge/-Node.js_24-339933?logo=node.js&logoColor=white) | 运行时，使用内置 `node:sqlite` / `node:test` / `worker_threads` |
| ![Vercel AI SDK](https://img.shields.io/badge/-AI_SDK_v7-black?logo=vercel&logoColor=white) | 上游网关通信、流式与工具调用 |
| ![Express](https://img.shields.io/badge/-Express_5-000000?logo=express&logoColor=white) | HTTP 路由 |
| ![SQLite](https://img.shields.io/badge/-node:sqlite-003B57?logo=sqlite&logoColor=white) | 账号池存储，零外部依赖 |
| ![Zod](https://img.shields.io/badge/-Zod_4-3E67B1?logo=zod&logoColor=white) | 工具 schema 校验 |
| ![undici](https://img.shields.io/badge/-undici_8-000000) | 上游连接池调优 |

**前端**

| 技术 | 用途 |
|---|---|
| ![React](https://img.shields.io/badge/-React_19-61DAFB?logo=react&logoColor=black) | 管理后台 |
| ![TypeScript](https://img.shields.io/badge/-TypeScript-3178C6?logo=typescript&logoColor=white) | 类型安全 |
| ![Vite](https://img.shields.io/badge/-Vite-646CFF?logo=vite&logoColor=white) | 构建为单文件 HTML 内联进服务 |
| ![Tailwind](https://img.shields.io/badge/-Tailwind_CSS-06B6D4?logo=tailwindcss&logoColor=white) | 样式 |
| ![Radix UI](https://img.shields.io/badge/-Radix_UI-161618?logo=radixui&logoColor=white) | 无障碍组件基座 |
| ![Recharts](https://img.shields.io/badge/-Recharts-FF6384) | 用量图表 |

---

## 📦 快速开始

### 环境要求

- **Node.js ≥ 24**（依赖内置 `node:sqlite`，低版本无法运行）

### 安装

```bash
git clone https://github.com/Specia1z/Context2API-For-NodeJS.git
cd Context2API-For-NodeJS

npm install
cp .env.example .env      # 填入 CONTEXT_API_KEY
npm start
```

服务默认监听 `0.0.0.0:8010`，打开 http://localhost:8010/admin 进入控制台。

### 最小配置

```bash
# 上游 key，多个用逗号分隔
CONTEXT_API_KEY=ctx_xxxxxxxx

# 可选：给中继自身加鉴权
RELAY_API_KEY=your-secret

# 可选：启用内置账号池
POOL_MODE=embedded
```

完整配置见 [`.env.example`](.env.example)，每一项都有中文注释。

---

## 🔗 客户端接入

<details open>
<summary><b>Claude Code</b></summary>

```bash
export ANTHROPIC_BASE_URL=http://localhost:8010
export ANTHROPIC_AUTH_TOKEN=<RELAY_API_KEY>
```
</details>

<details>
<summary><b>Codex</b></summary>

```bash
export OPENAI_BASE_URL=http://localhost:8010/v1
export OPENAI_API_KEY=<RELAY_API_KEY>
```
</details>

<details>
<summary><b>OpenAI SDK</b></summary>

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8010/v1",
    api_key="<RELAY_API_KEY>",
)
resp = client.chat.completions.create(
    model="anthropic/claude-sonnet-4.6",
    messages=[{"role": "user", "content": "Hello"}],
)
```
</details>

<details>
<summary><b>Gemini</b></summary>

```bash
export GOOGLE_GEMINI_BASE_URL=http://localhost:8010
export GEMINI_API_KEY=<RELAY_API_KEY>
```
</details>

---

## 📖 API 一览

**中继**

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/v1/messages` | Anthropic Messages（Claude Code） |
| `POST` | `/v1/messages/count_tokens` | Token 计数 |
| `POST` | `/v1/chat/completions` | OpenAI Chat |
| `POST` | `/v1/responses` | OpenAI Responses（Codex） |
| `POST` | `/v1/images/generations` | 图片生成 |
| `POST` | `/v1beta/models/{model}:{action}` | Gemini 原生 |
| `GET` | `/v1/models` | 模型列表（从上游实时拉取） |
| `GET` | `/v1/usage` | 用量统计 |
| `GET` | `/health` | 健康检查 |

**账号池**（`POOL_MODE=embedded` 时启用，挂载于 `/api`）

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/accounts` | 账号列表 |
| `POST` | `/api/register` | 批量注册 |
| `GET` | `/api/register/stream` | 注册进度（SSE） |
| `GET` | `/api/keys` | 导出可用 key |
| `GET` | `/api/stats` | 池状态统计 |
| `GET`/`PUT` | `/api/settings` | 运行时配置读写 |

---

## 🛠️ 开发

```bash
npm run dev          # 热重载启动
npm test             # 全量测试（离线，无需 key）
npm run test:live    # 联网测试（消耗少量额度）
npm run dev:ui       # 前端开发服务器
npm run build:ui     # 构建前端并内联进 src/ui/bundle.mjs
npm run bench        # 性能基准
```

> 💡 修改 `frontend/` 后必须执行 `npm run build:ui`，否则后台不会更新 —— 服务加载的是内联后的 `src/ui/bundle.mjs`。

### 🧪 测试

223 个测试全部离线运行，不需要真实 key：

```bash
npm test
```

覆盖协议转换、上游线格式、缓存策略、扩展思考协商、并发原语、账号池业务逻辑与 UI 打包完整性。

---

## 🚢 部署

<details>
<summary><b>Docker</b></summary>

```bash
docker build -t context2api .
docker run -d -p 8010:8010 --env-file .env -v $(pwd)/data:/app/data context2api
```
</details>

<details>
<summary><b>systemd</b></summary>

```ini
[Unit]
Description=Context2API
After=network.target

[Service]
WorkingDirectory=/opt/context2api
ExecStart=/usr/bin/node server.mjs
Restart=always
EnvironmentFile=/opt/context2api/.env

[Install]
WantedBy=multi-user.target
```
</details>

---

## ⚠️ 已知问题

- **OpenAI / Gemini 端点的思考内容不回显** — `/v1/chat/completions` 未读取请求里的 `reasoning` 参数；Gemini 端点请求与响应两侧均未处理思考内容。Anthropic 端点正常。
- **Responses 端点思考内容不回显** — 请求参数被映射为 OpenAI 形状的 provider options，指向 Claude 模型时不生效。
- **上游文件部件兼容垫片** — AI SDK v7 发送带标签的 `data` 联合类型，上游仍按 V3 扁平格式校验，`src/gateway.mjs` 中有一层临时转换。上游升级后应移除，`scripts/probe-filepart.mjs` 可用于判定。

---

## 📚 文档

- [`.env.example`](.env.example) — 全部配置项（含中文注释）
- [`docs/MIGRATION.md`](docs/MIGRATION.md) — 从三语言架构迁移到纯 Node 的完整记录与实测数据
- [`bench/REPORT.md`](bench/REPORT.md) — 性能基准报告

---

## 🏷️ 标签

`ai-gateway` · `api-relay` · `anthropic` · `openai` · `gemini` · `claude-code` · `codex` ·
`vercel-ai-sdk` · `nodejs` · `express` · `react` · `typescript` · `sqlite` ·
`prompt-caching` · `load-balancing` · `failover` · `account-pool` · `proxy` · `llm`

---

## 📄 许可

ISC

---

## 🙏 致谢

本项目基于 [Vercel AI SDK](https://ai-sdk.dev) 构建，感谢其对多提供商协议的抽象。

<div align="center">
<sub>⭐ 如果这个项目对你有帮助，欢迎点个 Star</sub>
</div>
