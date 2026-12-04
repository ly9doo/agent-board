#!/usr/bin/env bash
# 无需 Node 的启动引导。stdout 只返回可执行文件路径，进度写 stderr，供桌面窗口实时展示。
set -euo pipefail
RUNTIME_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${HOME}/.local/share/agent-board"
VERSION=v24.23.0
MIRROR="https://npmmirror.com/mirrors/node"

progress() { printf '%s\n' "$*" >&2; }
usable() {
  [[ -n "$1" && -x "$1" ]] || return 1
  "$1" --no-warnings -e 'const [a,b]=process.versions.node.split(".").map(Number);if(a<22||(a===22&&b<13))process.exit(1);const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(":memory:");db.prepare("SELECT 1").get();db.close()' >/dev/null 2>&1
}

progress '[检测] 正在检查 Node.js 与内置 SQLite…'
case "$(uname -s)" in Darwin) system=darwin ;; Linux) system=linux ;; *) progress '[失败] 当前系统不支持自动安装 Node'; exit 1 ;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) progress '[失败] 当前处理器架构不支持自动安装 Node'; exit 1 ;; esac
# Node 24 的 macOS 二进制要求 13.5；保持桌面应用原有 macOS 12 兼容范围。
if [[ "$system" == darwin && -x /usr/bin/sw_vers ]]; then
  mac_version="$(/usr/bin/sw_vers -productVersion)"
  mac_major="${mac_version%%.*}"
  mac_minor="${mac_version#*.}"; mac_minor="${mac_minor%%.*}"
  if (( mac_major < 13 || (mac_major == 13 && mac_minor < 5) )); then VERSION=v22.23.5; fi
fi
RELEASE="node-${VERSION}-${system}-${arch}"
MANAGED="${ROOT}/${RELEASE}/bin/node"
for candidate in "${AGENT_BOARD_NODE:-}" "${HOME}/.local/bin/node" "$MANAGED" "$(command -v node || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
  if usable "$candidate"; then
    progress '[就绪] Node.js / SQLite 检查通过'
    printf '%s\n' "$candidate"
    exit 0
  fi
done

for tool in curl tar awk mktemp; do
  if ! command -v "$tool" >/dev/null 2>&1; then progress "[失败] 缺少系统工具 ${tool}，请恢复系统工具后重试"; exit 1; fi
done
if command -v shasum >/dev/null 2>&1; then HASH_TOOL=shasum
elif command -v sha256sum >/dev/null 2>&1; then HASH_TOOL=sha256sum
else progress '[失败] 缺少系统 SHA-256 校验工具'; exit 1
fi

mkdir -p "$ROOT"
# 使用系统文件锁：进程退出后内核自动释放，无需回收 PID 锁，避免并发误删。
# macOS lockf 默认删除锁文件，必须 -k 保留文件以保证所有等待者锁同一 inode。
LOCK="${ROOT}/install.lock"
if [[ "${1:-}" != --runtime-locked ]]; then
  progress '[准备] 正在准备运行时（另一窗口安装中时会自动等待）…'
  if [[ "$system" == darwin ]]; then
    if ! command -v lockf >/dev/null 2>&1; then progress '[失败] 缺少系统文件锁工具 lockf'; exit 1; fi
    lockf -k -t 360 "$LOCK" /bin/bash "$RUNTIME_DIR/ensure-node.sh" --runtime-locked || { progress '[失败] 环境安装未完成或等待超时，请重试'; exit 1; }
  else
    if ! command -v flock >/dev/null 2>&1; then progress '[失败] 缺少系统文件锁工具 flock（util-linux），请安装后重试'; exit 1; fi
    flock --timeout 360 "$LOCK" /bin/bash "$RUNTIME_DIR/ensure-node.sh" --runtime-locked || { progress '[失败] 环境安装未完成或等待超时，请重试'; exit 1; }
  fi
  exit 0
fi
STAGE=''
cleanup() { [[ -z "$STAGE" ]] || rm -rf "$STAGE"; }
trap cleanup EXIT
trap 'exit 130' INT TERM
if usable "$MANAGED"; then printf '%s\n' "$MANAGED"; exit 0; fi

ARCHIVE="${RELEASE}.tar.gz"
EXPECTED="$(awk -v name="$ARCHIVE" '$2 == name { print $1 }' "$RUNTIME_DIR/SHASUMS256.txt")"
if ! [[ "$EXPECTED" =~ ^[a-f0-9]{64}$ ]]; then progress '[失败] 安装包缺少可信 Node 校验信息，请重新下载 Agent Board'; exit 1; fi
STAGE="$(mktemp -d "${ROOT}/.install.XXXXXX")"
progress "[下载] 未发现可用 Node，正在从国内镜像下载 Node.js ${VERSION}…"
if ! curl --fail --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 2 --connect-timeout 15 --max-time 300 --progress-bar --output "$STAGE/$ARCHIVE" "$MIRROR/$VERSION/$ARCHIVE"; then
  progress '[失败] Node 下载失败，请检查网络后重试（镜像：npmmirror.com）'; exit 1
fi
progress '[校验] 正在校验 SHA-256…'
if [[ "$HASH_TOOL" == shasum ]]; then ACTUAL="$(shasum -a 256 "$STAGE/$ARCHIVE" | awk '{print $1}')"
else ACTUAL="$(sha256sum "$STAGE/$ARCHIVE" | awk '{print $1}')"; fi
if [[ "$ACTUAL" != "$EXPECTED" ]]; then progress '[失败] Node 下载文件校验不符，已取消安装，请重试'; exit 1; fi
progress '[安装] 校验通过，正在解压运行时…'
tar -xzf "$STAGE/$ARCHIVE" -C "$STAGE"
if ! usable "$STAGE/$RELEASE/bin/node"; then progress '[失败] 下载的 Node 无法运行或 SQLite 不可用，请检查系统版本'; exit 1; fi
# 缓存位于用户目录，且已拿到安装锁；只移除本版本的不可用残留。
rm -rf "${ROOT:?}/$RELEASE"
mv "$STAGE/$RELEASE" "$ROOT/$RELEASE"
progress '[就绪] Node.js 与 SQLite 已准备完成，无需另装 Python / SQLite'
printf '%s\n' "$MANAGED"
