#!/usr/bin/env bash
#
# 一键部署 Turnstile 打码服务。
#
# 做四件事：检查环境 → 生成配置 → 构建镜像 → 启动并验证。
# 最后一步是重点：容器"启动成功"不等于能求解，所以脚本会真发一次
# createTask 确认端到端可用，而不是只看进程活着。
#
#   ./deploy.sh              安装或更新
#   ./deploy.sh logs         跟踪日志
#   ./deploy.sh status       查看状态与内存占用
#   ./deploy.sh test         打一次真实求解
#   ./deploy.sh restart|stop|down
#
set -euo pipefail

cd "$(dirname "$0")"

RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; DIM=$'\033[2m'; OFF=$'\033[0m'
ok()   { printf '%s✔%s %s\n' "$GREEN" "$OFF" "$1"; }
warn() { printf '%s⚠%s %s\n' "$YELLOW" "$OFF" "$1"; }
die()  { printf '%s✖%s %s\n' "$RED" "$OFF" "$1" >&2; exit 1; }
step() { printf '\n%s──%s %s\n' "$DIM" "$OFF" "$1"; }

# docker compose v2 与旧版 docker-compose 都支持
compose() {
  if docker compose version >/dev/null 2>&1; then
    docker compose "$@"
  elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose "$@"
  else
    die "未找到 docker compose，请先安装 Docker"
  fi
}

check_env() {
  step "检查环境"
  command -v docker >/dev/null 2>&1 || die "未安装 docker"
  docker info >/dev/null 2>&1 || die "docker 守护进程未运行（或当前用户无权限，试试 sudo）"
  ok "docker 可用"

  # 内存是这个服务的硬约束，值得在部署前就说清楚
  local total_mb=0
  if [[ -r /proc/meminfo ]]; then
    total_mb=$(( $(awk '/MemTotal/{print $2}' /proc/meminfo) / 1024 ))
  fi
  if (( total_mb > 0 )); then
    printf '  物理内存 %s MB\n' "$total_mb"
    if (( total_mb < 1500 )); then
      warn "内存偏低，建议 SOLVER_MAX_CONCURRENT=1"
    elif (( total_mb < 3000 )); then
      warn "内存约 2G，建议 SOLVER_MAX_CONCURRENT=2"
    fi
  fi
}

# 首次运行生成 .env；已存在则不覆盖，避免把用户改过的密钥冲掉
init_config() {
  step "准备配置"
  if [[ -f .env ]]; then
    ok ".env 已存在，保留原有配置"
    return
  fi

  local key
  if command -v openssl >/dev/null 2>&1; then
    key=$(openssl rand -hex 24)
  else
    key=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
  fi

  # 按内存给出并发默认值，而不是一律用 4
  local conc=4 mem=2g
  if [[ -r /proc/meminfo ]]; then
    local mb=$(( $(awk '/MemTotal/{print $2}' /proc/meminfo) / 1024 ))
    if   (( mb < 1500 )); then conc=1; mem=800m
    elif (( mb < 3000 )); then conc=2; mem=1200m
    elif (( mb < 6000 )); then conc=4; mem=2g
    else                       conc=6; mem=3g
    fi
  fi

  cat > .env <<EOF
# 打码服务配置。SOLVER_KEY 已自动生成，接入方需使用同一个值。
SOLVER_KEY=$key

# 宿主监听地址。127.0.0.1 = 仅本机（最安全）；0.0.0.0 = 所有 IPv4；
# :: = 所有 IPv6（Docker 需 ip6tables）；留空 = 全部地址。
SOLVER_BIND=127.0.0.1
SOLVER_PORT=8191

# 容器内监听方式。dual = 同时接受 IPv4 与 IPv6。
# 不要写 "::"：实测 IPV6_V6ONLY=1，IPv4 客户端会被拒绝。
SOLVER_HOST=dual

# 并发上限。共用单个浏览器窗口，实测 4 并发峰值约 1.7GB。
SOLVER_MAX_CONCURRENT=$conc

# 容器内存上限。超出会被 OOM kill，所以留了余量。
SOLVER_MEM_LIMIT=$mem

# 无头模式。服务器无显示器时必须为 true。
# 实测无头可用（关键是覆盖 UA，代码已处理），且比有头更快。
SOLVER_HEADLESS=true

# 浏览器可执行文件路径。留空则自动探测常见位置。
# Docker 镜像里已固定为 /usr/bin/chromium。
SOLVER_BROWSER_PATH=

# 单次求解超时（秒）
SOLVER_TIMEOUT=90

# 窗口重建阈值：达到次数或存活秒数后重开页面
SOLVER_WINDOW_MAX_SOLVES=50
SOLVER_WINDOW_MAX_AGE=900
EOF
  chmod 600 .env
  ok "已生成 .env（并发 $conc，内存上限 $mem）"
  printf '  %sSOLVER_KEY=%s%s\n' "$DIM" "$key" "$OFF"
}

build_up() {
  step "构建镜像"
  compose build
  ok "镜像构建完成"

  step "启动服务"
  compose up -d
  ok "容器已启动"
}

wait_healthy() {
  step "等待服务就绪"
  local port; port=$(grep -E '^SOLVER_PORT=' .env | cut -d= -f2 || echo 8191)
  for i in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
      ok "健康检查通过"
      curl -fsS "http://127.0.0.1:${port}/health" | sed 's/^/  /'
      return 0
    fi
    sleep 2
  done
  warn "40 秒内未就绪，最近日志："
  compose logs --tail 30
  die "服务未就绪"
}

# 真发一次求解。容器活着不代表浏览器能工作 —— 缺字体、沙箱权限、/dev/shm
# 太小都会让 createTask 之后卡死，而 /health 依然返回 ok。
smoke_test() {
  step "端到端验证（真实求解）"
  local port key
  port=$(grep -E '^SOLVER_PORT=' .env | cut -d= -f2 || echo 8191)
  key=$(grep -E '^SOLVER_KEY=' .env | cut -d= -f2)

  local created task_id
  created=$(curl -fsS -X POST "http://127.0.0.1:${port}/createTask" \
    -H 'Content-Type: application/json' \
    -d "{\"clientKey\":\"$key\",\"task\":{\"type\":\"AntiTurnstileTaskProxyLess\",\"websiteURL\":\"https://workspace.context.ai/sign-up\",\"websiteKey\":\"0x4AAAAAAEK81_bky6MwoH4U\"}}") \
    || die "createTask 请求失败"

  task_id=$(printf '%s' "$created" | sed -n 's/.*"taskId":"\([^"]*\)".*/\1/p')
  [[ -n "$task_id" ]] || die "createTask 未返回 taskId：$created"
  printf '  任务已创建 %s\n' "$task_id"

  local t0=$SECONDS
  for i in $(seq 1 45); do
    sleep 2
    local res; res=$(curl -fsS -X POST "http://127.0.0.1:${port}/getTaskResult" \
      -H 'Content-Type: application/json' \
      -d "{\"clientKey\":\"$key\",\"taskId\":\"$task_id\"}") || continue
    case "$res" in
      *'"status":"ready"'*)
        local n; n=$(printf '%s' "$res" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p' | wc -c)
        ok "求解成功，耗时 $((SECONDS - t0))s，令牌 $((n - 1)) 字符"
        return 0 ;;
      *'"errorId":1'*)
        printf '%s\n' "$res" | sed 's/^/  /'
        die "求解失败" ;;
    esac
  done
  die "90 秒内未返回结果"
}

show_usage() {
  local port key
  port=$(grep -E '^SOLVER_PORT=' .env | cut -d= -f2 || echo 8191)
  key=$(grep -E '^SOLVER_KEY=' .env | cut -d= -f2)
  cat <<EOF

$(printf '%s' "$GREEN")部署完成$(printf '%s' "$OFF")

  地址      http://127.0.0.1:${port}
  密钥      ${key}

  中继接入（无需改代码）：
    CAPTCHA_MODE=capsolver
    CAPSOLVER_API_KEY=${key}
    CAPSOLVER_BASE=http://127.0.0.1:${port}

  常用命令：
    ./deploy.sh logs      跟踪日志
    ./deploy.sh status    状态与内存
    ./deploy.sh test      再打一次求解
    ./deploy.sh restart   重启

EOF
}

case "${1:-deploy}" in
  deploy|"")
    check_env
    init_config
    build_up
    wait_healthy
    smoke_test
    show_usage
    ;;
  logs)    compose logs -f --tail 100 ;;
  restart) compose restart && wait_healthy ;;
  stop)    compose stop && ok "已停止" ;;
  down)    compose down && ok "已移除容器" ;;
  test)    smoke_test ;;
  status)
    compose ps
    step "资源占用"
    docker stats --no-stream --format \
      'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.CPUPerc}}' turnstile-solver 2>/dev/null \
      || warn "容器未运行"
    step "服务状态"
    port=$(grep -E '^SOLVER_PORT=' .env | cut -d= -f2 || echo 8191)
    curl -fsS "http://127.0.0.1:${port}/health" | sed 's/^/  /' || warn "无法访问 /health"
    ;;
  *)
    die "未知命令：$1（可用：deploy logs status test restart stop down）" ;;
esac
