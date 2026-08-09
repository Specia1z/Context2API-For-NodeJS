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

### Docker

```bash
cd python
docker build -t turnstile-solver .

# --shm-size 很关键：Docker 默认 /dev/shm 只有 64MB，Chrome 渲染中途会崩
docker run -d --name solver \
  --shm-size=1g \
  -p 8191:8191 \
  -e SOLVER_KEY=你的密钥 \
  -e SOLVER_MAX_SESSIONS=3 \
  turnstile-solver
```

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
| `SOLVER_HOST` | `127.0.0.1` | 监听地址。远程访问需改为 `0.0.0.0` |
| `SOLVER_PORT` | `8191` | 端口 |
| `SOLVER_KEY` | 空 | 共享密钥。留空则不鉴权 |
| `SOLVER_HEADLESS` | `true` | 无头模式 |
| `SOLVER_MAX_SESSIONS` | `3` | 并发上限，**每个会话一个浏览器进程** |
| `SOLVER_TIMEOUT` | `90` | 单次求解超时（秒） |
| `SOLVER_SESSION_MAX_SOLVES` | `20` | 会话退休阈值（次数） |
| `SOLVER_SESSION_MAX_AGE` | `900` | 会话退休阈值（秒） |

## 性能与容量

实测（4 核机器，无头）：

```
首次求解   15.2s   ← 含浏览器启动
后续求解    4.5s   ← 复用会话
5 并发／上限 2      11.2s 全部成功，live_sessions 稳定为 2
```

**会话复用是主要优化**：启动 Chrome 约 4 秒，而在已打开的会话里求解不到 3
秒，所以每请求新开浏览器会让启动开销占主导。

`SOLVER_MAX_SESSIONS` 请按内存设置，**每个 Chrome 约 200–400MB**。超出上限
的请求会排队而不是继续起浏览器 —— 无上限正是之前 40 并发注册全部超时的原因
（所有浏览器都抢不到 CPU）。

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

- mock 测试 **12/12 通过**（`python python/test_turnstile_solver.py`，9.7 秒）
- 真实 Cloudflare 连续三次求解：3.9s / 2.9s / 3.2s，令牌 816 字符
- 令牌提交上游 `sign-up` 返回 **HTTP 200**，账号真实创建
- 中继现有 CapSolver 客户端指向本服务：**零改动直连成功**，4.1 秒
- `CAPSOLVER_BASE` 环境变量切换生效：7.1 秒取得令牌

## 未验证

**服务本身只在 Windows 上跑过。** Linux 所需的参数已按 Chrome 的已知要求加
好，Dockerfile 也依此编写，但我没有 Linux 环境实测。首次部署请先看
`/health`，再用一次 `createTask` 确认。

## 安全

服务会执行浏览器并接受任意 `websiteURL`。**不要暴露到公网**：至少设置
`SOLVER_KEY`，并用防火墙或反向代理限制来源。监听非本地地址且未设密钥时，
启动横幅会打出警告。
