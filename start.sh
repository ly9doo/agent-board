#!/usr/bin/env bash
# Agent Board 一键启动 / 后台托管（仅监听 127.0.0.1，启动后打印本地访问地址）
#
# 用法：
#   ./start.sh                          前台启动，Ctrl+C 停止
#   ./start.sh --open                   就绪后用默认浏览器打开看板
#   ./start.sh --install-launchd        安装为 macOS 后台服务（登录自启 + 退出后自动拉起）并立即启动
#   ./start.sh --uninstall-launchd      停止并卸载后台服务
#   ./start.sh --restart                平滑重启：端口不长时间中断，已打开的页面自动重连
#   ./start.sh --status                 查看运行方式、进程与待生效的代码更新
#   AGENT_BOARD_PORT=18800 ./start.sh   换端口
#   AGENT_BOARD_NODE=/path/to/node ./start.sh   指定 Node 可执行文件（默认依次找 ~/.local/bin/node、PATH 上的 node）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Node 的查找顺序与看板里的派发脚本一致：AGENT_BOARD_NODE → 当前用户主目录下的 ~/.local/bin/node → PATH 上的 node
NODE_BIN="${AGENT_BOARD_NODE:-}"
if [[ -z "$NODE_BIN" ]]; then
  if [[ -x "${HOME}/.local/bin/node" ]]; then NODE_BIN="${HOME}/.local/bin/node"
  else NODE_BIN="$(command -v node || true)"
  fi
fi
PORT="${AGENT_BOARD_PORT:-18765}"
export AGENT_BOARD_PORT="$PORT"
URL="http://127.0.0.1:${PORT}"
OPEN=0
# launchd 服务名与配置文件；AGENT_BOARD_LAUNCHD_LABEL 仅供沙箱测试时区分，平时不用改
LABEL="${AGENT_BOARD_LAUNCHD_LABEL:-com.local.agent-board}"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="${HOME}/Library/Logs/agent-board"
LOG_FILE="${LOG_DIR}/server.log"
ACTION=run
UID_NUM="$(id -u)"
SERVICE="gui/${UID_NUM}/${LABEL}"

for arg in "$@"; do
  case "$arg" in
    --open|-o) OPEN=1 ;;
    --install-launchd) ACTION=install ;;
    --uninstall-launchd) ACTION=uninstall ;;
    --restart) ACTION=restart ;;
    --status) ACTION=status ;;
    -h|--help) sed -n '2,/^set -euo pipefail/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
    *) echo "未知参数：${arg}（用 --help 查看用法）" >&2; exit 2 ;;
  esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "端口无效：${PORT}（需为 1–65535 的整数，用 AGENT_BOARD_PORT 指定）" >&2
  exit 2
fi

if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "找不到 Node 可执行文件（需要 v22.13 及以上）：当前找的是「${NODE_BIN:-未找到}」。请把 node 装到 ~/.local/bin/node 或 PATH 上的目录，或用 AGENT_BOARD_NODE 指定" >&2
  exit 1
fi
# launchd 里没有当前目录的概念，Node 路径必须是绝对路径
if [[ "$NODE_BIN" != /* ]]; then
  NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"
fi

if [[ "$ACTION" == install || "$ACTION" == uninstall ]] && [[ "$(uname)" != Darwin ]]; then
  echo "后台托管依赖 macOS 的 launchd，当前系统不支持" >&2
  exit 2
fi

has_curl=0
if command -v curl >/dev/null 2>&1; then has_curl=1; fi

is_agent_board() {
  [[ "$has_curl" == 1 ]] \
    && curl -fsS --max-time 1 "$URL/api/health" 2>/dev/null | grep -q '"name":"agent-board"'
}

http_json() { # $1：接口路径；失败时无输出并返回非 0
  [[ "$has_curl" == 1 ]] || return 1
  curl -fsS --max-time 3 -H 'Accept: application/json' "$URL$1" 2>/dev/null
}

json_get() { # 标准输入：JSON；$1：取值表达式（变量 d）。解析失败时无输出
  "$NODE_BIN" -e 'let s="";process.stdin.on("data",(c)=>{s+=c}).on("end",()=>{try{const v=new Function("d","return ("+process.argv[1]+")")(JSON.parse(s));process.stdout.write(v==null?"":typeof v==="string"?v:JSON.stringify(v))}catch{}})' "$1"
}

server_field() { http_json /api/state | json_get "d.$1"; }

service_loaded() { launchctl print "$SERVICE" >/dev/null 2>&1; }

# launchctl bootout 返回时服务往往还在收尾，这时装载同名服务会报「5: Input/output error」；
# 等服务从 launchd 移除、旧进程也退出以后再装载
wait_service_gone() { # $1：要等它退出的进程 PID（可空）
  local i
  for i in $(seq 1 100); do
    if ! service_loaded && { [[ -z "$1" ]] || ! kill -0 "$1" 2>/dev/null; }; then return 0; fi
    sleep 0.1
  done
  return 1
}

port_owner() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sed -n '2p' | awk '{print $1" (PID "$2")"}'; }

xml_escape() {
  local s=$1
  s=${s//&/&amp;}
  s=${s//</&lt;}
  s=${s//>/&gt;}
  printf '%s' "$s"
}

open_page() {
  if [[ "$OPEN" != 1 ]]; then return; fi
  if command -v open >/dev/null 2>&1; then open "$URL" >&2
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >&2
  else echo "未找到 open / xdg-open，请手动打开：$URL" >&2
  fi
}

# ---- launchd 后台托管 ---------------------------------------------------------
write_plist() { # $1：输出文件
  local extra="" name value
  for name in AGENT_BOARD_TICK_MS AGENT_BOARD_ACTIVE_WINDOW_MS AGENT_BOARD_ZCODE_LIMIT AGENT_BOARD_CODEX_LIMIT AGENT_BOARD_ANTIGRAVITY_LIMIT AGENT_BOARD_ZCODE_CLI_PENDING_MAX_MS; do
    value="${!name:-}"
    [[ -n "$value" ]] || continue
    if ! [[ "$value" =~ ^[0-9]+$ ]]; then echo "${name} 需为整数：$value" >&2; exit 2; fi
    extra+="    <key>${name}</key><string>${value}</string>"$'\n'
  done
  # 环境扫描与派发脚本按这几个变量找可执行文件。launchd 里没有当前 shell 的环境：
  # 启动服务用的 Node 原样带过去，另外两个装了再带，否则托管实例会与前台启动时的检测结果不一致
  extra+="    <key>AGENT_BOARD_NODE</key><string>$(xml_escape "$NODE_BIN")</string>"$'\n'
  for name in CODEX_BIN AGENT_BOARD_ZCODE_APP; do
    value="${!name:-}"
    [[ -n "$value" ]] || continue
    extra+="    <key>${name}</key><string>$(xml_escape "$value")</string>"$'\n'
  done
  cat > "$1" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$(xml_escape "$LABEL")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$NODE_BIN")</string>
    <string>$(xml_escape "${SCRIPT_DIR}/server.mjs")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml_escape "$SCRIPT_DIR")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENT_BOARD_MANAGED</key><string>launchd</string>
    <key>AGENT_BOARD_PORT</key><string>${PORT}</string>
    <key>HOME</key><string>$(xml_escape "$HOME")</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
${extra}  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>3</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(xml_escape "$LOG_FILE")</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$LOG_FILE")</string>
</dict>
</plist>
EOF
}

install_launchd() {
  local managed="" pid="" owner="" err="" attempt
  mkdir -p "$(dirname "$PLIST")" "$LOG_DIR"
  if is_agent_board; then
    # 前台启动的实例占着端口时托管实例会一直绑定失败，所以先请它退出
    managed=$(http_json /api/health | json_get 'd.managed' || true)
    pid=$(http_json /api/state | json_get 'd.server.pid' || true)
    if [[ "$managed" == standalone ]]; then
      echo "端口 ${PORT} 上有前台启动的 Agent Board（PID ${pid:-未知}）：先停止它，再由 launchd 接管"
      if [[ -n "$pid" ]] && ps -p "$pid" -o command= 2>/dev/null | grep -q 'server\.mjs'; then kill "$pid" 2>/dev/null || true; fi
      for _ in $(seq 1 50); do is_agent_board || break; sleep 0.1; done
    fi
  else
    # lsof 在端口空闲时返回 1，不能让 set -e 把「没人占用」当成失败
    owner=$(port_owner || true)
    if [[ -n "$owner" ]]; then echo "端口 ${PORT} 已被其他程序占用，未安装：${owner}" >&2; exit 1; fi
  fi

  if [[ -f "$PLIST" ]]; then
    cp -p "$PLIST" "${PLIST}.bak"
    echo "已备份原有配置：${PLIST}.bak"
  fi
  local tmp="${PLIST}.tmp.$$"
  write_plist "$tmp"
  if ! plutil -lint "$tmp" >/dev/null; then rm -f "$tmp"; echo "生成的配置未通过校验，已取消安装" >&2; exit 1; fi
  mv -f "$tmp" "$PLIST"
  chmod 600 "$PLIST"

  launchctl bootout "$SERVICE" >/dev/null 2>&1 || true
  wait_service_gone "$pid" || true
  for attempt in 1 2 3 4 5 6 7 8; do
    if err=$(launchctl bootstrap "gui/${UID_NUM}" "$PLIST" 2>&1); then err=""; break; fi
    sleep 0.5
  done
  if [[ -n "$err" ]]; then
    echo "launchd 装载失败，后台服务当前未在运行：${PLIST}" >&2
    echo "  ${err}" >&2
    echo "  稍后重试：./start.sh --install-launchd" >&2
    exit 1
  fi
  for _ in $(seq 1 60); do is_agent_board && break; sleep 0.1; done
  if is_agent_board; then
    echo "已安装为后台服务并启动：${URL}"
  else
    echo "配置已写入并由 launchd 装载，但服务尚未就绪；稍后用 ./start.sh --status 查看" >&2
  fi
  echo "  配置文件：${PLIST}"
  echo "  日志：    ${LOG_FILE}"
  echo "  登录后自动启动，退出后由 launchd 自动拉起；卸载：./start.sh --uninstall-launchd"
  open_page
}

uninstall_launchd() {
  local running=0 installed=0
  launchctl bootout "$SERVICE" 2>/dev/null && running=1 || true
  if [[ -f "$PLIST" ]]; then
    installed=1
    rm -f "$PLIST"
  fi
  if [[ "$running" == 1 ]]; then echo "已停止并卸载后台服务：${LABEL}（下次登录不再自动启动）"
  else echo "后台服务未在运行：${LABEL}"; fi
  if [[ "$installed" == 1 ]]; then echo "  已移除配置：${PLIST}"; fi
  echo "  需要时可用 ./start.sh 前台启动"
}

request_restart() {
  # 与页面上的「重启服务」走同一个接口：先取进程级令牌，再以同源身份提交
  local nonce
  nonce=$(http_json /api/memory-config | json_get 'd.nonce' || true)
  [[ -n "$nonce" ]] || return 1
  curl -fsS --max-time 5 -X POST -H 'Content-Type: application/json' -H "Origin: ${URL}" -H 'Sec-Fetch-Site: same-origin' \
    --data "{\"nonce\":\"${nonce}\"}" "${URL}/api/restart" >/dev/null 2>&1
}

restart_service() {
  local old managed new how='独立运行'
  if ! is_agent_board; then
    echo "Agent Board 未在运行（${URL}）。前台启动：./start.sh；后台托管：./start.sh --install-launchd" >&2
    exit 1
  fi
  old=$(http_json /api/state | json_get 'd.server.pid' || true)
  managed=$(http_json /api/health | json_get 'd.managed' || true)
  if [[ "$managed" == launchd ]]; then how='launchd 托管'; fi
  if ! request_restart; then echo "重启请求未被接受，服务保持运行" >&2; exit 1; fi
  echo "正在重启（${how}）…"
  for _ in $(seq 1 150); do
    sleep 0.1
    new=$(server_field server.pid || true)
    if [[ -n "$new" && "$new" != "$old" ]]; then
      echo "已重启：PID ${old:-未知} → ${new}，版本 v$(http_json /api/health | json_get 'd.version' || true)；已打开的页面会自动重连"
      return 0
    fi
  done
  echo "重启超时：服务尚未恢复。launchd 托管时会自动重新拉起；也可稍后执行 ./start.sh --status 查看。" >&2
  exit 1
}

show_status() {
  local managed version pid uptime clients update how='独立运行，未托管'
  if is_agent_board; then
    managed=$(http_json /api/health | json_get 'd.managed' || true)
    version=$(http_json /api/health | json_get 'd.version' || true)
    pid=$(http_json /api/state | json_get 'd.server.pid' || true)
    uptime=$(http_json /api/health | json_get 'd.uptimeSec' || true)
    clients=$(http_json /api/health | json_get 'd.clients' || true)
    if [[ "$managed" == launchd ]]; then how='launchd 托管'; fi
    echo "Agent Board v${version} 运行中（${how}）"
    echo "  地址：${URL}"
    echo "  进程：PID ${pid:-未知} · 已运行 ${uptime:-?} 秒 · 在线页面 ${clients:-?}"
    update=$(http_json /api/state | json_get 'd.update' || true)
    if [[ "$update" == *'"serverChanged":true'* ]]; then echo "  代码更新：服务端有改动，重启后生效 → ./start.sh --restart"
    elif [[ "$update" == *'"assetsChanged":true'* ]]; then echo "  代码更新：页面文件有改动，刷新页面即生效"
    else echo "  代码更新：无待生效的改动"; fi
  else
    echo "Agent Board 未运行（${URL}）"
  fi
  if service_loaded; then echo "  后台服务：${LABEL} 已装载（查看：launchctl print ${SERVICE}）"
  elif [[ -f "$PLIST" ]]; then echo "  后台服务：配置已安装但未装载（启动：launchctl bootstrap gui/${UID_NUM} ${PLIST}）"
  else echo "  后台服务：未安装（./start.sh --install-launchd）"; fi
  echo "  日志：    ${LOG_FILE}"
}

case "$ACTION" in
  install) install_launchd ;;
  uninstall) uninstall_launchd ;;
  restart) restart_service ;;
  status) show_status ;;
esac
[[ "$ACTION" == run ]] || exit 0

# ---- 前台启动 -----------------------------------------------------------------
# 端口上已有本服务的实例时直接复用，不再重复启动
if is_agent_board; then
  echo "Agent Board 已在运行：$URL"
  open_page
  exit 0
fi

# 装了后台服务却没在跑（比如刚被手动结束）：交给 launchd 拉起，避免前台实例和它抢端口
if service_loaded; then
  echo "后台服务已安装但未运行，正在由 launchd 拉起…"
  launchctl kickstart "$SERVICE" >/dev/null 2>&1 || true
  for _ in $(seq 1 50); do is_agent_board && break; sleep 0.1; done
  if is_agent_board; then
    echo "Agent Board 已在运行：$URL"
    open_page
    exit 0
  fi
fi

echo "Agent Board 启动中…（仅本机可访问，Ctrl+C 停止）"
echo "  本地访问地址：$URL"
echo "  备用地址：    http://localhost:${PORT}"

"$NODE_BIN" "$SCRIPT_DIR/server.mjs" &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT

# 等到接口就绪再打开浏览器；进程提前退出（如端口被其他程序占用）时由 server.mjs 打印原因
if [[ "$has_curl" == 1 ]]; then
  for _ in $(seq 1 50); do
    if is_agent_board; then break; fi
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
    sleep 0.1
  done
fi
open_page
wait "$SERVER_PID"
