import fs from 'node:fs';
import path from 'node:path';

export class SkillsError extends Error {}

const MAX_READ_BYTES = 128 * 1024;
const PLUGIN_VERSION = '1.2.0';

export const SKILL_IDS = Object.freeze(['shared-memory-rule', 'sync-memory', 'delegate-to-codex', 'delegate-to-zcode']);

function lstat(target) {
  try { return fs.lstatSync(target); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function hasSymlinkAncestor(target, root) {
  let cur = target;
  while (true) {
    const st = lstat(cur);
    if (st?.isSymbolicLink()) return cur;
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function atomicWrite(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, { mode, encoding: 'utf8' });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function readSafeText(file) {
  const st = lstat(file);
  if (!st) return { state: 'missing', text: null };
  if (st.isSymbolicLink()) return { state: 'symlink', text: null };
  if (!st.isFile()) return { state: 'notfile', text: null };
  if (st.size > MAX_READ_BYTES) return { state: 'toolarge', text: null };
  try {
    return { state: 'ok', text: fs.readFileSync(file, 'utf8') };
  } catch {
    return { state: 'unreadable', text: null };
  }
}

function pluginManifestJson() {
  return `${JSON.stringify({
    name: 'shared-memory',
    displayName: 'Shared Memory (Antigravity ↔ Codex ↔ ZCode)',
    version: PLUGIN_VERSION,
    description: 'Antigravity、Codex 与 ZCode 三端共享记忆规则、同步技能（sync-memory）及跨工具直派技能（delegate-to-codex / delegate-to-zcode）。',
  }, null, 2)}\n`;
}

function sharedMemoryRuleMd(memoryDir) {
  return `---
trigger: always_on
---

# 全局偏好与多端共享记忆规则（Antigravity ↔ Codex ↔ ZCode）

## 1. 语言与交互偏好

- **始终使用简体中文**：所有回复、代码解释、实现计划、任务清单和总结均默认使用简体中文（除非用户明确要求其他语言）。
- **核心操作红线**：
  - 生产环境变更、发布、履约操作、账号/凭证变更一律视为按任务单独授权，执行前核实范围。
  - 只读排查时保持线上服务、数据库与配置现状不变，未经明确授权不做任何修改。
  - 严禁暴露或写入任何密码、Token、OAuth 凭证或完整 API Key。
  - 生产数据库诊断坚持最小范围只读采样，说明范围和成本，避免高频轮询。
  - 动手前核对仓库、分支与环境；严格区分已观察/已验证、推测/建议与未验证/待办；已 push commit 不代表线上已部署。

## 2. 多端共享记忆（\`${memoryDir}\`）

本机使用 \`${memoryDir}\` 作为 **Antigravity**、**Codex** 与 **ZCode** 共同读写的共享记忆真相源：

1. **开始项目工作前先读取**：
   - 先读取 \`${memoryDir}/MEMORY.md\` 以及对应的 \`${memoryDir}/projects/<project>.md\`。
2. **Codex 原生记忆只读兜底**：
   - 如需补充近期 Codex 会话背景，可**只读**查阅 \`~/.codex/memories_v2/memory_summary.md\`（及 \`rollout_summaries/\`）。
   - **严禁写入、修改或删除** \`~/.codex/memories_v2/\` 内的任何文件。
3. **里程碑完成或切换软件前同步写入**：
   - 使用 \`sync-memory\` 技能将最新进展、分支/commit、已验证结论与待办更新到 \`${memoryDir}\` 对应档案中（在交接日志中标注 \`[Antigravity]\` / \`[Codex]\` / \`[ZCode]\` 与日期）。
   - **严禁**将任何密码、Token 或完整 API Key 写入 \`${memoryDir}\`。
4. **跨工具派活**：
   - 派发给 Codex 执行、续跑或评审时，使用 \`delegate-to-codex\` 技能；
   - 派发给智谱 ZCode 执行或续跑时，使用 \`delegate-to-zcode\` 技能。
`;
}

function syncMemorySkillMd(memoryDir) {
  return `---
name: sync-memory
description: 将当前会话的项目进展、关键决策、最新分支/commit、已验证结论和未完成待办同步写入 ${memoryDir} 共享记忆库，便于在 Antigravity、Codex 与 ZCode 之间无缝切换继续工作。当用户说“更新记忆”、“同步记忆”、“写交接记录”或准备切换工具时使用。
---

# 同步多端共享记忆（\`${memoryDir}\`）

本技能用于将当前工作状态沉淀到 \`${memoryDir}\`，让 **Antigravity**、**Codex** 与 **ZCode** 都能无缝接着做。

## 执行步骤

1. **定位目标档案**：
   - 先读取 \`${memoryDir}/MEMORY.md\`，确认当前工作目录或主题对应的项目记忆文件（\`${memoryDir}/projects/<project>.md\`）。
   - 若当前项目尚无对应档案，在 \`${memoryDir}/projects/\` 下新建一个语义清晰的 Markdown 文件，并同步更新 \`MEMORY.md\` 中的项目索引表。
2. **核实事实（避免写入过时或猜测信息）**：
   - 严格区分 **已观察/已验证** 与 **未验证/待办**，切勿把已 push commit 写成已线上部署。
3. **精炼更新项目档案**：
   - 更新顶部的「最后同步时间」与来源工具标记（\`[Antigravity]\`、\`[Codex]\` 或 \`[ZCode]\`）。
   - 合并更新「当前状态」「关键决策」「未验证与待办事项」，并在底部「交接日志」追加 1 条带日期、工具标签和核心结论的简明记录。
4. **安全脱敏检查（强制）**：
   - 写入前确保**绝不包含**密码、Token、OAuth 凭证或完整 API Key。
   - **绝不修改** \`~/.codex/memories_v2/\` 内的任何文件。
`;
}

function delegateToCodexSkillMd(memoryDir) {
  return `---
name: delegate-to-codex
description: 从 Antigravity 直接通过本机 Codex CLI 将开发、排查、代码评审或续跑旧会话的任务派发给 Codex 执行，无需用户手动复制粘贴。当用户说“让 Codex 干”、“交给 Codex”、“让 Codex 接着上次会话做”、“让 Codex 做 Code Review”或要求跨工具派活时使用。
---

# 直接派发任务给本机 Codex CLI

本机已安装 Codex CLI，复用 \`~/.codex\` 现有登录态、模型配置、技能与历史会话：
- **Codex 二进制**：\`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex\`
- **封装脚本**：\`~/.gemini/config/plugins/shared-memory/skills/delegate-to-codex/scripts/codex-dispatch.sh\`

## 安全与边界红线（强制）

1. **默认只读**：未获用户明确要求改代码/写文件时，默认使用 \`read-only\` 沙箱。
2. **改代码需明确范围**：需要 Codex 修改工作区文件时，使用 \`--write\`（\`workspace-write\` 沙箱，并自动挂载 \`--add-dir ${memoryDir}\`）；并行开发时可加 \`--worktree\`。
3. **禁止盲开危险开关**：除非用户明确要求且已确认范围，不要使用 \`--dangerously-bypass-approvals-and-sandbox\`。
4. **生产与凭据红线**：严禁向 Codex 提示词写入密码、Token 或完整 API Key。

## 常用派活模式

\`\`\`bash
cat <<'EOF' | "$HOME/.gemini/config/plugins/shared-memory/skills/delegate-to-codex/scripts/codex-dispatch.sh" exec \\
  --cwd /path/to/repo \\
  --out /tmp/codex-last-msg.md
请先阅读 ${memoryDir}/MEMORY.md，然后只读排查 ...
EOF
\`\`\`
`;
}

function codexDispatchSh(memoryDir) {
  return `#!/usr/bin/env bash
set -euo pipefail

CODEX_BIN="/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
AI_MEMORY_DIR="${memoryDir}"

if [[ ! -x "$CODEX_BIN" ]]; then
  echo "Error: Codex CLI binary not found or not executable at $CODEX_BIN" >&2
  exit 1
fi

usage() {
  cat <<'EOF'
Usage:
  codex-dispatch.sh exec [--cwd DIR] [--write] [--worktree] [--ephemeral] [--model MODEL] [--out FILE] [PROMPT|-]
  codex-dispatch.sh resume (--thread ID_OR_NAME | --last) [--cwd DIR] [--write] [--model MODEL] [--out FILE] [PROMPT|-]
  codex-dispatch.sh review --cwd DIR [--uncommitted | --base BRANCH | --commit SHA] [PROMPT|-]
  codex-dispatch.sh list-threads [KEYWORD] [LIMIT]
EOF
}

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

SUBCMD="$1"
shift

case "$SUBCMD" in
  list-threads)
    KEYWORD="\${1:-}"
    LIMIT="\${2:-20}"
    python3 - "$KEYWORD" "$LIMIT" <<'PY'
import json, pathlib, sys

kw = sys.argv[1].lower()
limit = int(sys.argv[2])
idx = pathlib.Path.home() / ".codex/session_index.jsonl"
if not idx.exists():
    print("No session_index.jsonl found.")
    sys.exit(0)

latest = {}
for line in idx.read_text().splitlines():
    if not line.strip():
        continue
    r = json.loads(line)
    tid = r.get("id") or r.get("thread_id")
    if not tid:
        continue
    upd = r.get("updated_at", "")
    name = r.get("thread_name", "")
    prev = latest.get(tid)
    if prev is None or upd >= prev[0]:
        latest[tid] = (upd, tid, name)

rows = sorted(latest.values(), key=lambda x: x[0], reverse=True)
if kw:
    rows = [r for r in rows if kw in r[2].lower() or kw in r[1].lower()]

for upd, tid, name in rows[:limit]:
    print(f"{upd[:16]} | {tid} | {name}")
PY
    ;;

  exec)
    CWD="$(pwd)"
    SANDBOX="read-only"
    WORKTREE=0
    EPHEMERAL=0
    MODEL=""
    OUT_FILE=""
    PROMPT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --cwd) CWD="$2"; shift 2 ;;
        --write) SANDBOX="workspace-write"; shift ;;
        --sandbox) SANDBOX="$2"; shift 2 ;;
        --worktree) WORKTREE=1; shift ;;
        --ephemeral) EPHEMERAL=1; shift ;;
        --model) MODEL="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done

    ARGS=(exec -C "$CWD" -s "$SANDBOX")
    if [[ "$SANDBOX" != "read-only" && -d "$AI_MEMORY_DIR" ]]; then
      ARGS+=(--add-dir "$AI_MEMORY_DIR")
    fi
    if [[ "$WORKTREE" -eq 1 ]]; then ARGS+=(--worktree); fi
    if [[ "$EPHEMERAL" -eq 1 ]]; then ARGS+=(--ephemeral); fi
    if [[ -n "$MODEL" ]]; then ARGS+=(-m "$MODEL"); fi
    if [[ -n "$OUT_FILE" ]]; then ARGS+=(-o "$OUT_FILE"); fi
    if ! git -C "$CWD" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      ARGS+=(--skip-git-repo-check)
    fi

    if [[ -n "$PROMPT_ARG" ]]; then
      exec "$CODEX_BIN" "\${ARGS[@]}" "$PROMPT_ARG"
    else
      exec "$CODEX_BIN" "\${ARGS[@]}" -
    fi
    ;;

  resume)
    THREAD=""
    USE_LAST=0
    CWD=""
    SANDBOX=""
    MODEL=""
    OUT_FILE=""
    PROMPT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --thread) THREAD="$2"; shift 2 ;;
        --last) USE_LAST=1; shift ;;
        --cwd) CWD="$2"; shift 2 ;;
        --write) SANDBOX="workspace-write"; shift ;;
        --sandbox) SANDBOX="$2"; shift 2 ;;
        --model) MODEL="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done

    if [[ "$USE_LAST" -eq 0 && -z "$THREAD" ]]; then
      echo "Error: resume requires --thread <ID_OR_NAME> or --last" >&2
      exit 1
    fi

    ARGS=(exec)
    if [[ -n "$CWD" ]]; then ARGS+=(-C "$CWD"); fi
    if [[ -n "$SANDBOX" ]]; then
      ARGS+=(-s "$SANDBOX")
      if [[ "$SANDBOX" != "read-only" && -d "$AI_MEMORY_DIR" ]]; then
        ARGS+=(--add-dir "$AI_MEMORY_DIR")
      fi
    fi
    ARGS+=(resume --all)
    if [[ -n "$MODEL" ]]; then ARGS+=(-m "$MODEL"); fi
    if [[ -n "$OUT_FILE" ]]; then ARGS+=(-o "$OUT_FILE"); fi
    if [[ -n "$CWD" ]] && ! git -C "$CWD" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      ARGS+=(--skip-git-repo-check)
    fi
    if [[ "$USE_LAST" -eq 1 ]]; then
      ARGS+=(--last)
    else
      ARGS+=("$THREAD")
    fi

    if [[ -n "$PROMPT_ARG" ]]; then
      exec "$CODEX_BIN" "\${ARGS[@]}" "$PROMPT_ARG"
    else
      exec "$CODEX_BIN" "\${ARGS[@]}" -
    fi
    ;;

  review)
    CWD="$(pwd)"
    MODE_ARGS=()
    PROMPT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --cwd) CWD="$2"; shift 2 ;;
        --uncommitted) MODE_ARGS+=(--uncommitted); shift ;;
        --base) MODE_ARGS+=(--base "$2"); shift 2 ;;
        --commit) MODE_ARGS+=(--commit "$2"); shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done

    cd "$CWD"
    if [[ -n "$PROMPT_ARG" ]]; then
      exec "$CODEX_BIN" review "\${MODE_ARGS[@]}" "$PROMPT_ARG"
    elif [[ ! -t 0 ]]; then
      exec "$CODEX_BIN" review "\${MODE_ARGS[@]}" -
    else
      exec "$CODEX_BIN" review "\${MODE_ARGS[@]}"
    fi
    ;;

  -h|--help)
    usage
    ;;

  *)
    echo "Error: unknown subcommand '$SUBCMD'" >&2
    usage
    exit 1
    ;;
esac
`;
}

function delegateToZcodeSkillMd(memoryDir) {
  return `---
name: delegate-to-zcode
description: 从 Antigravity 直接通过本机 ZCode CLI（zcode.cjs）将开发、排查或续跑任务派发给智谱 ZCode 执行，无需手动复制粘贴。当用户说“让 ZCode 干”、“派给智谱”、“交给 ZCode”或要求跨工具派活时使用。
---

# 直接派发任务给本机 ZCode CLI

本机已安装 ZCode 桌面版内置 CLI，复用 \`~/.zcode\` 现有自建中转模型配置与历史会话：
- **ZCode CLI**：\`/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs\`（通过 \`~/.local/bin/node\` 运行）
- **封装脚本**：\`~/.gemini/config/plugins/shared-memory/skills/delegate-to-zcode/scripts/zcode-dispatch.sh\`

## 安全与边界红线（强制）

1. **默认只读**：未获用户明确要求改代码/写文件时，默认使用 \`--mode plan\`（只读分析/规划）。
2. **改代码需明确范围**：需要 ZCode 修改工作区文件或跑构建测试时，使用 \`--write\`（切换为 \`--mode build\`）。
3. **禁止泄露凭据**：严禁向 ZCode 提示词写入密码、Token 或完整 API Key，也不要让其读取 \`~/.zcode/v2/provider_config.json\`。

## 常用派活模式

\`\`\`bash
cat <<'EOF' | "$HOME/.gemini/config/plugins/shared-memory/skills/delegate-to-zcode/scripts/zcode-dispatch.sh" exec \\
  --cwd /path/to/repo \\
  --out /tmp/zcode-last-msg.md
请先阅读 ${memoryDir}/MEMORY.md，然后只读分析 ...
EOF
\`\`\`
`;
}

function zcodeDispatchSh() {
  return `#!/usr/bin/env bash
set -euo pipefail

NODE_BIN="\${AGENT_BOARD_NODE:-$HOME/.local/bin/node}"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node || true)"
fi
ZCODE_CJS="/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"
ZCODE_PROVIDER_DIR="/Applications/ZCode.app/Contents/Resources/config/provider"
ZCODE_ENTRY="$HOME/.zcode/cli/zcode-entry.cjs"

if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "Error: Node binary not found" >&2
  exit 1
fi
if [[ ! -f "$ZCODE_CJS" ]]; then
  echo "Error: ZCode CLI not found at $ZCODE_CJS" >&2
  exit 1
fi

mkdir -p "$HOME/.zcode/cli"
ln -sf "$ZCODE_CJS" "$ZCODE_ENTRY"
if [[ -d "$ZCODE_PROVIDER_DIR" && ! -e "$HOME/.zcode/cli/provider" ]]; then
  ln -s "$ZCODE_PROVIDER_DIR" "$HOME/.zcode/cli/provider"
fi

usage() {
  cat <<'EOF'
Usage:
  zcode-dispatch.sh exec [--cwd DIR] [--write] [--max-turns N] [--out FILE] [PROMPT|-]
  zcode-dispatch.sh resume (--session ID | --last) [--cwd DIR] [--write] [--max-turns N] [--out FILE] [PROMPT|-]
  zcode-dispatch.sh list-sessions [KEYWORD] [LIMIT]
EOF
}

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

SUBCMD="$1"
shift

read_prompt() {
  local arg="\${1:-}"
  if [[ -z "$arg" || "$arg" == "-" ]]; then
    if [[ -t 0 ]]; then
      echo "Error: Prompt required via argument or stdin." >&2
      exit 1
    fi
    cat
  else
    printf '%s' "$arg"
  fi
}

case "$SUBCMD" in
  list-sessions)
    KEYWORD="\${1:-}"
    LIMIT="\${2:-20}"
    python3 - "$KEYWORD" "$LIMIT" <<'PY'
import os, sqlite3, sys

kw = sys.argv[1].lower()
limit = int(sys.argv[2])
db = os.path.expanduser("~/.zcode/v2/tasks-index.sqlite")
if not os.path.exists(db):
    print("No tasks-index.sqlite found.")
    sys.exit(0)

conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
cur = conn.cursor()
rows = cur.execute(
    "SELECT task_id, task_status, title, workspace_path, updated_at FROM tasks ORDER BY updated_at DESC LIMIT ?",
    (limit * 3,)
).fetchall()
conn.close()

shown = 0
for tid, status, title, ws, upd in rows:
    text = f"{tid} {title or ''} {ws or ''}".lower()
    if kw and kw not in text:
        continue
    print(f"{str(upd)[:19]} | {status or '-'} | {tid} | {title or '(untitled)'} | {ws or '-'}")
    shown += 1
    if shown >= limit:
        break
PY
    ;;

  exec|resume)
    CWD="$(pwd)"
    MODE="plan"
    MAX_TURNS=""
    OUT_FILE=""
    SESSION_ID=""
    USE_LAST=0
    PROMPT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --cwd) CWD="$2"; shift 2 ;;
        --write) MODE="build"; shift ;;
        --mode) MODE="$2"; shift 2 ;;
        --max-turns) MAX_TURNS="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        --session) SESSION_ID="$2"; shift 2 ;;
        --last) USE_LAST=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done

    PROMPT_TEXT="$(read_prompt "$PROMPT_ARG")"
    ARGS=("$ZCODE_ENTRY" --cwd "$CWD" --mode "$MODE" --locale zh-CN --no-color)

    if [[ -n "$MAX_TURNS" ]]; then ARGS+=(--max-turns "$MAX_TURNS"); fi
    if [[ "$SUBCMD" == "resume" ]]; then
      if [[ "$USE_LAST" -eq 1 ]]; then
        ARGS+=(--continue)
      elif [[ -n "$SESSION_ID" ]]; then
        ARGS+=(--resume "$SESSION_ID")
      else
        echo "Error: resume requires --session ID or --last" >&2
        exit 1
      fi
    fi

    ARGS+=(--prompt "$PROMPT_TEXT")

    if [[ -n "$OUT_FILE" ]]; then
      mkdir -p "$(dirname "$OUT_FILE")"
      "$NODE_BIN" "\${ARGS[@]}" | tee "$OUT_FILE"
    else
      "$NODE_BIN" "\${ARGS[@]}"
    fi
    ;;

  *)
    usage
    exit 1
    ;;
esac
`;
}

function buildPackages(memoryDir) {
  return [
    {
      id: 'shared-memory-rule',
      name: 'shared-memory 全局规则',
      kind: 'rule',
      summary: '在 Antigravity 中自动加载的多端共享记忆与安全红线规则',
      files: [{ rel: 'rules/shared-memory.md', mode: 0o644, content: sharedMemoryRuleMd(memoryDir) }],
    },
    {
      id: 'sync-memory',
      name: 'sync-memory 同步技能',
      kind: 'skill',
      summary: '沉淀进展、分支状态与交接日志到共享记忆库',
      files: [{ rel: 'skills/sync-memory/SKILL.md', mode: 0o644, content: syncMemorySkillMd(memoryDir) }],
    },
    {
      id: 'delegate-to-codex',
      name: 'delegate-to-codex 派发技能',
      kind: 'skill',
      summary: '从 Antigravity 直接调用本机 Codex CLI 执行、续跑或评审',
      files: [
        { rel: 'skills/delegate-to-codex/SKILL.md', mode: 0o644, content: delegateToCodexSkillMd(memoryDir) },
        { rel: 'skills/delegate-to-codex/scripts/codex-dispatch.sh', mode: 0o755, content: codexDispatchSh(memoryDir) },
      ],
    },
    {
      id: 'delegate-to-zcode',
      name: 'delegate-to-zcode 派发技能',
      kind: 'skill',
      summary: '从 Antigravity 直接调用本机 ZCode CLI（zcode.cjs）执行或续跑',
      files: [
        { rel: 'skills/delegate-to-zcode/SKILL.md', mode: 0o644, content: delegateToZcodeSkillMd(memoryDir) },
        { rel: 'skills/delegate-to-zcode/scripts/zcode-dispatch.sh', mode: 0o755, content: zcodeDispatchSh() },
      ],
    },
  ];
}

export function createSkillsInstaller({ home }) {
  const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'shared-memory');

  function resolvePluginTarget(rel) {
    const cleaned = path.posix.normalize(rel);
    if (path.posix.isAbsolute(cleaned) || cleaned.startsWith('..')) {
      throw new SkillsError(`非法相对路径：${rel}`);
    }
    const target = path.resolve(pluginDir, ...cleaned.split('/'));
    if (target !== pluginDir && !target.startsWith(`${pluginDir}${path.sep}`)) {
      throw new SkillsError(`路径越界：${rel}`);
    }
    return target;
  }

  function inspectDependencies() {
    const codexPath = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
    const zcodePath = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';
    const nodePath = path.join(home, '.local', 'bin', 'node');
    const exists = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
    return {
      codexCli: { path: codexPath, ready: exists(codexPath) },
      zcodeCli: { path: zcodePath, ready: exists(zcodePath) },
      nodeBin: { path: nodePath, ready: exists(nodePath) },
    };
  }

  function inspect(memoryDir) {
    const packages = buildPackages(memoryDir);
    const manifestPath = resolvePluginTarget('plugin.json');
    const manifestRead = readSafeText(manifestPath);
    let manifestStatus = 'missing';
    if (manifestRead.state === 'ok') {
      manifestStatus = manifestRead.text === pluginManifestJson() ? 'up-to-date' : 'custom';
    } else if (manifestRead.state !== 'missing') {
      manifestStatus = 'broken';
    }

    const items = packages.map((pkg) => {
      let existing = 0;
      let matching = 0;
      let broken = false;
      const files = pkg.files.map((fileSpec) => {
        const target = resolvePluginTarget(fileSpec.rel);
        const res = readSafeText(target);
        if (res.state === 'ok') {
          existing += 1;
          if (res.text === fileSpec.content) matching += 1;
        } else if (res.state !== 'missing') {
          broken = true;
        }
        return { rel: fileSpec.rel, state: res.state, matchesTemplate: res.state === 'ok' && res.text === fileSpec.content };
      });
      let status = 'missing';
      if (broken) status = 'broken';
      else if (matching === pkg.files.length) status = 'up-to-date';
      else if (existing === pkg.files.length) status = 'custom';
      else if (existing > 0) status = 'partial';

      return {
        id: pkg.id,
        name: pkg.name,
        kind: pkg.kind,
        summary: pkg.summary,
        status,
        installedFiles: existing,
        totalFiles: pkg.files.length,
        files,
      };
    });

    return {
      pluginDir,
      manifestPath,
      manifestStatus,
      dependencies: inspectDependencies(),
      items,
    };
  }

  function writeManagedFile(rel, content, mode, overwrite) {
    const target = resolvePluginTarget(rel);
    const sym = hasSymlinkAncestor(target, home);
    if (sym) return { file: target, outcome: 'skipped', message: `路径含符号链接（${sym}），已跳过` };

    const cur = readSafeText(target);
    if (cur.state !== 'missing' && cur.state !== 'ok') {
      return { file: target, outcome: 'skipped', message: `目标不可写（${cur.state}）` };
    }
    if (cur.state === 'ok') {
      if (cur.text === content) return { file: target, outcome: 'unchanged', message: '已是最新模板，未写入' };
      if (!overwrite) return { file: target, outcome: 'skipped', message: '已存在自定义文件，如需更新请勾选覆盖' };
      const bak = `${target}.bak`;
      if (!lstat(bak)) fs.copyFileSync(target, bak);
      atomicWrite(target, content, mode);
      return { file: target, outcome: 'updated', message: '已备份原文件（.bak）并更新' };
    }
    atomicWrite(target, content, mode);
    return { file: target, outcome: 'created', message: '已安装' };
  }

  function install({ items, overwrite = false, memoryDir }) {
    if (!Array.isArray(items) || !items.length) throw new SkillsError('请至少选择一个要安装的技能包');
    const selectedIds = new Set(items.filter((item) => typeof item === 'string'));
    for (const id of selectedIds) {
      if (!SKILL_IDS.includes(id)) throw new SkillsError(`未知的技能包：${id}`);
    }

    const symRoot = hasSymlinkAncestor(pluginDir, home);
    if (symRoot) throw new SkillsError(`插件目录含符号链接（${symRoot}），已拒绝写入`);

    const results = [];
    const manifestRes = writeManagedFile('plugin.json', pluginManifestJson(), 0o644, Boolean(overwrite));
    results.push({ action: 'install-skills', item: 'plugin.json', ...manifestRes });

    for (const pkg of buildPackages(memoryDir)) {
      if (!selectedIds.has(pkg.id)) continue;
      for (const fileSpec of pkg.files) {
        const res = writeManagedFile(fileSpec.rel, fileSpec.content, fileSpec.mode, Boolean(overwrite));
        results.push({ action: 'install-skills', item: pkg.id, ...res });
      }
    }
    return results;
  }

  return { inspect, install, pluginDir: () => pluginDir };
}
