# 自建 Turnstile 打码服务

用自己的服务器求解 Cloudflare Turnstile，接口与 CapSolver 兼容。中继无需改
代码即可切换过来 —— 因为它本来就有 CapSolver 客户端。

## 为什么兼容 CapSolver 接口

`src/pool/captcha.mjs` 里的 `solveTurnstileAgainst(apiBase, …)` 本来就接受自
定义 base，所以只要实现 `createTask` / `getTaskResult` / `getBalance` 三个端
点，把 `CAPSOLVER_BASE` 指过来就能用。异步任务模型也正合适 —— 一次求解要
几秒，同步接口会长时间占着连接。

## 快速开始

### 直接运行

```bash
pip install websockets httpx
SOLVER_KEY=你的密钥 python python/solver_service.py
```

### Docker 一键部署（推荐）

```bash
cd python
./deploy.sh
```

脚本会：检查 docker 与内存 → 按内存生成 `.env`（含随机密钥与合适的并发数）
→ 构建镜像 → 启动 → **真发一次求解验证**。

最后一步是关键：容器"启动成功"不等于能求解。缺字体、沙箱权限不足、
`/dev/shm` 太小都会让 `createTask` 之后卡死，而 `/health` 依然返回 ok。所以
脚本会实际打一次 `createTask` 并等结果。

其他命令：

```bash
./deploy.sh status    # 状态 + 内存占用
./deploy.sh logs      # 跟踪日志
./deploy.sh test      # 再打一次真实求解
./deploy.sh restart
./deploy.sh down      # 移除容器
```

### 手动 Docker

```bash
cd python
docker build -t turnstile-solver .

# --shm-size 很关键：Docker 默认 /dev/shm 只有 64MB，Chrome 渲染中途会崩
docker run -d --name solver   --shm-size=1g --init --pids-limit 512 --memory 2g   -p 127.0.0.1:8191:8191   -e SOLVER_HOST=0.0.0.0   -e SOLVER_KEY=你的密钥   -e SOLVER_MAX_CONCURRENT=4   turnstile-solver
```

`SOLVER_HOST=0.0.0.0` 不能省 —— 容器内若监听 127.0.0.1，端口映射不通。

### 接入中继

```bash
# 中继侧只需两个变量，代码不用动
CAPTCHA_MODE=capsolver
CAPSOLVER_API_KEY=你的密钥        # 即服务的 SOLVER_KEY
CAPSOLVER_BASE=http://solver-host:8191
```

## 配置

| 变量 | 默认 | 说明 |
|---|---|---|
| `SOLVER_HOST` | `127.0.0.1` | 监听方式。`dual` = IPv4+IPv6，见下节 |
| `SOLVER_BIND` | `127.0.0.1` | 仅 Docker：宿主侧映射地址 |
| `SOLVER_PORT` | `8191` | 端口 |
| `SOLVER_KEY` | 空 | 共享密钥。留空则不鉴权 |
| `SOLVER_HEADLESS` | `true` | 无头模式 |
| `SOLVER_BROWSER_PATH` | 空 | 浏览器路径，留空自动探测 |
| `SOLVER_MAX_CONCURRENT` | `6` | 并发上限。**所有请求共用一个浏览器窗口** |
| `SOLVER_TIMEOUT` | `90` | 单次求解超时（秒） |
| `SOLVER_WINDOW_MAX_SOLVES` | `50` | 窗口重建阈值（求解次数） |
| `SOLVER_WINDOW_MAX_AGE` | `900` | 窗口重建阈值（秒） |
| `SOLVER_MEM_LIMIT` | `2g` | 仅 Docker：容器内存上限 |

## 监听地址与 IPv6

`SOLVER_HOST` 决定服务在**容器/进程内**监听什么：

| 值 | 实际接受 |
|---|---|
| `127.0.0.1` | 仅本机 IPv4（默认） |
| `::1` | 仅本机 IPv6 |
| `0.0.0.0` | 所有 IPv4 |
| `::` | **仅 IPv6** —— IPv4 客户端会被拒绝 |
| `dual` | **IPv4 + IPv6**（推荐） |

⚠ **`::` 不是双栈。** 实测 Python asyncio 绑 `::` 时 `IPV6_V6ONLY=1`，IPv4
客户端得到 `ECONNREFUSED`。这与 Linux 上"绑 `::` 自动兼容 IPv4"的常见预期
相反。要同时支持两者请用 `dual` —— asyncio 会为每个协议族各绑一个 socket。

实测三种模式：

```
SOLVER_HOST=127.0.0.1   IPv4 ✔   IPv6 ✖
SOLVER_HOST=::          IPv4 ✖   IPv6 ✔
SOLVER_HOST=dual        IPv4 ✔   IPv6 ✔
```

Docker 下另有 `SOLVER_BIND` 控制**宿主侧**映射地址（默认 `127.0.0.1`）。
若要让 IPv6 客户端从外部访问：

```bash
SOLVER_BIND=::          # 宿主监听 IPv6
SOLVER_HOST=dual        # 容器内双栈
```

Docker 的 IPv6 端口映射需要守护进程启用 `ip6tables`（`/etc/docker/daemon.json`
里设 `"ip6tables": true`），否则映射不生效 —— 这一条我没有实测。

## 性能与容量

实测（4 核机器，无头）：

```
首次求解   15.2s   ← 含浏览器启动
后续求解    4.5s   ← 复用会话
5 并发／上限 2      11.2s 全部成功，live_sessions 稳定为 2
```

**会话复用是主要优化**：启动 Chrome 约 4 秒，而在已打开的会话里求解不到 3
秒，所以每请求新开浏览器会让启动开销占主导。

并发上限按内存设置。实测峰值（Windows，偏保守 —— Linux 共享内存计算方式
不同，通常更低）：

| 场景 | Chrome | Python | 合计 |
|---|---|---|---|
| 空闲 | 0（按需启动） | 42 MB | ~42 MB |
| 4 并发 | 1652 MB | 73 MB | **~1.7 GB** |

| 物理内存 | 建议 `SOLVER_MAX_CONCURRENT` |
|---|---|
| 1 GB | 1 |
| 2 GB | 2 |
| 4 GB | 4（仅跑本服务）／2（与中继同机） |
| 8 GB+ | 6 |

超出上限的请求会排队而不是继续起窗口。

⚠ 与中继同机时注意：中继注册每个账号还会额外起两个浏览器（指纹 + 求解），
峰值会叠加，务必同时调低注册并发。

## 接口

```
POST /createTask
  {"clientKey":"…","task":{"type":"AntiTurnstileTaskProxyLess",
                           "websiteURL":"https://example.com/signup",
                           "websiteKey":"0x4AAA…"}}
  → {"errorId":0,"status":"idle","taskId":"…"}

POST /getTaskResult
  {"clientKey":"…","taskId":"…"}
  → {"errorId":0,"status":"processing"}
  → {"errorId":0,"status":"ready","solution":{"token":"…","type":"turnstile"}}
  → {"errorId":1,"errorCode":"ERROR_CAPTCHA_SOLVE_FAILED","errorDescription":"…"}

POST /getBalance
  → {"errorId":0,"balance":<空闲会话数>,"pool":{…}}

GET /health
  → {"status":"ok","live_sessions":1,"idle_sessions":1,…}
```

`getBalance` 返回的是**空闲容量而非金额**。返回一个编造的货币数字比返回真实
信息更糟。

## Linux 部署注意

代码在 Linux 上会自动追加这些参数，无需手动配置：

- `--no-sandbox` / `--disable-setuid-sandbox` —— 容器或 root 环境下 Chrome
  沙箱缺少所需权限，不加会**直接启动失败**
- `--disable-dev-shm-usage` —— Docker 默认 `/dev/shm` 仅 64MB，Chrome 渲染
  途中会崩

裸机安装浏览器：

```bash
apt install -y chromium fonts-liberation      # Debian / Ubuntu
# 或
dnf install -y chromium google-noto-sans-fonts
```

**字体不能省**。缺字体时文字渲染成方块，canvas 输出随之改变 —— 而 canvas
参与指纹计算。

## 已验证

- mock 测试 **13/13 通过**（`python python/test_turnstile_solver.py`，约 12 秒），
  其中含一条断言"不访问真实 Cloudflare、不发起任何注册请求"
- 真实 Cloudflare 连续三次求解：3.9s / 2.9s / 3.2s，令牌 816 字符
- 同一页面并发 render：3 个 5.8s、5 个 8.7s，令牌全部唯一
- 单窗口架构下 6 并发请求：13.2s 全部成功，**浏览器实例数 = 1**
- 中继现有 CapSolver 客户端指向本服务：**零改动直连成功**，4.1 秒
- `CAPSOLVER_BASE` 环境变量切换生效：7.1 秒取得令牌
- 内存实测：空闲 42MB，4 并发峰值约 1.7GB
- `deploy.sh` 与 `docker-compose.yml` 通过 bash 语法检查与 YAML 解析
- 三种监听模式实测：`127.0.0.1` 仅 IPv4、`::` 仅 IPv6、`dual` 两者皆通
  （`dual` 下 IPv4 与 IPv6 均返回 HTTP 200）

## 未验证

**没有在 Linux 上实际运行过，也没有构建过镜像**（本机无 Docker）。以下都是
按已知要求编写、但未经实测：

- Dockerfile 能否构建成功、chromium 包名是否随基础镜像版本变化
- `--no-sandbox` / `--disable-dev-shm-usage` 在你的容器环境是否足够
- `deploy.sh` 在 Linux 下的完整流程
- Docker 的 IPv6 端口映射（需守护进程启用 `ip6tables`）

`deploy.sh` 最后一步会**真发一次求解**，正是为此设计 —— 容器"启动成功"不等
于能求解，缺字体、沙箱权限、`/dev/shm` 太小都会让 `createTask` 卡死而
`/health` 仍返回 ok。若那一步失败，`./deploy.sh logs` 会给出原因。

## 安全

服务会执行浏览器并接受任意 `websiteURL`。**不要暴露到公网**：至少设置
`SOLVER_KEY`，并用防火墙或反向代理限制来源。监听非本地地址且未设密钥时，
启动横幅会打出警告。
