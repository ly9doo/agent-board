import fs from 'node:fs';
import path from 'node:path';
import { locateCodexCli, locateNode, locateZcodeCli } from './locate.mjs';

export class SkillsError extends Error {}

const MAX_READ_BYTES = 128 * 1024;
const PLUGIN_VERSION = '1.5.0';

export const SKILL_IDS = Object.freeze(['shared-memory-rule', 'sync-memory', 'delegate-to-codex', 'delegate-to-zcode']);

/** 派发技能包与被派发的一端一一对应；用户的派发偏好镜像在各自包的 scripts/ 下，派发技能运行时读它。 */
const DISPATCH_AGENT_OF = Object.freeze({ 'delegate-to-codex': 'codex', 'delegate-to-zcode': 'zcode' });
const DISPATCH_PACKAGE_OF = Object.freeze({ codex: 'delegate-to-codex', zcode: 'delegate-to-zcode' });
const DISPATCH_PREF_REL = Object.freeze({
  codex: 'skills/delegate-to-codex/scripts/dispatch-models.json',
  zcode: 'skills/delegate-to-zcode/scripts/dispatch-models.json',
});
const PREF_OWNER = 'agent-board';

/** 镜像进派发技能包的偏好文件：只有模型名；maintainedBy 用来认出看板自己写的文件（不是看板写的同名文件不覆盖）。 */
export function dispatchPreferenceJson(agent, models) {
  return `${JSON.stringify({
    maintainedBy: PREF_OWNER,
    agent,
    models: [...models],
    note: '由 Agent Board「记忆配置 → 3. 模型与分工」维护，请不要手工修改；models 里第一个是默认模型，其余是备选',
  }, null, 2)}\n`;
}

/** 插件根目录的分工路由文件相对路径：dispatch-plan.json。 */
const PLAN_REL = 'dispatch-plan.json';

/** 镜像到插件根目录的分工路由文件：只有主 Agent 与各任务派给哪端、用什么模型的元信息，绝无凭据。 */
export function dispatchPlanJson(primaryAgent, plan) {
  return `${JSON.stringify({
    maintainedBy: PREF_OWNER,
    primaryAgent: primaryAgent ?? null,
    tasks: {
      implement: plan.implement ?? null,
      debug: plan.debug ?? null,
      review: plan.review ?? null,
    },
    note: '由 Agent Board「记忆配置 → 3. 模型与分工」维护，请不要手工修改；tasks 只含调配过的任务（null = 按默认推荐），model / effort 为空串表示不指定、沿用该端默认',
  }, null, 2)}\n`;
}

function isOwnedPreference(text) {
  try { return JSON.parse(text)?.maintainedBy === PREF_OWNER; } catch { return false; }
}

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
   - 各任务派给哪端、用什么模型，按插件根目录 \`dispatch-plan.json\` 里的分工路由执行（由 Agent Board「记忆配置 → 3. 模型与分工」维护；没写的任务按主 Agent 当场的判断）；
   - 派发给 Codex 执行、续跑或评审时，使用 \`delegate-to-codex\` 技能，并带 \`--task <implement|debug|review>\`；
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
- **Codex 二进制**：macOS 上 ChatGPT.app 内置的 Codex CLI 优先，找不到时用 PATH 上的 \`codex\`；Windows 上先找 PATH 上的 \`codex\`（.exe / .cmd / .bat），再找 npm 全局目录与 WinGet 的 Links 目录。两个平台都可用环境变量 \`CODEX_BIN\` 指定
- **封装脚本**（两个平台同一套子命令与参数）：macOS / Linux 用 \`~/.gemini/config/plugins/shared-memory/skills/delegate-to-codex/scripts/codex-dispatch.sh\`；Windows 用同目录的 \`codex-dispatch.ps1\`，以 \`powershell -NoProfile -ExecutionPolicy Bypass -File\` 调用（不依赖 python3）

## 安全与边界红线（强制）

1. **默认只读**：未获用户明确要求改代码/写文件时，默认使用 \`read-only\` 沙箱。
2. **改代码需明确范围**：需要 Codex 修改工作区文件时，使用 \`--write\`（\`workspace-write\` 沙箱，并自动挂载 \`--add-dir ${memoryDir}\`）；并行开发时可加 \`--worktree\`。
3. **禁止盲开危险开关**：除非用户明确要求且已确认范围，不要使用 \`--dangerously-bypass-approvals-and-sandbox\`。
4. **生产与凭据红线**：严禁向 Codex 提示词写入密码、Token 或完整 API Key。

## 用哪个模型与推理强度

- 派发时带 \`--task <implement|debug|review>\`：脚本按插件根 \`../../../dispatch-plan.json\` 里对应任务的路由（\`tasks\` 里 \`agent\` 为 \`codex\` 的条目）选模型与推理强度——模型经 \`-m\` 传入，推理强度经 \`-c model_reasoning_effort=<档位>\` 传入。
- 临时换模型 / 档位：加 \`--model <模型名>\` 或 \`--effort <档位>\`（也可设环境变量 \`CODEX_DISPATCH_MODEL\` / \`CODEX_DISPATCH_EFFORT\`）。取值优先级：命令行 > 环境变量 > \`dispatch-plan.json\` 的任务路由 > 同目录旧版 \`dispatch-models.json\`（\`models\` 的第一个）> Codex 自身默认。
- 路由与清单由 Agent Board「记忆配置 → 3. 模型与分工」按任务调配并保存后写入，不要手工改这些文件。

## 常用派活模式

macOS / Linux：

\`\`\`bash
cat <<'EOF' | "$HOME/.gemini/config/plugins/shared-memory/skills/delegate-to-codex/scripts/codex-dispatch.sh" exec \\
  --cwd /path/to/repo \\
  --out /tmp/codex-last-msg.md
请先阅读 ${memoryDir}/MEMORY.md，然后只读排查 ...
EOF
\`\`\`

Windows（PowerShell）。提示词含中文时像这样作为参数传入，不要用管道：Windows PowerShell 5.1 往原生命令的管道默认按 ASCII 编码，中文会变成 \`?\`。

\`\`\`powershell
$prompt = @'
请先阅读 ${memoryDir}/MEMORY.md，然后只读排查 ...
'@
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\\.gemini\\config\\plugins\\shared-memory\\skills\\delegate-to-codex\\scripts\\codex-dispatch.ps1" exec \`
  --cwd C:\\path\\to\\repo \`
  --out "$env:TEMP\\codex-last-msg.md" \`
  $prompt
\`\`\`
`;
}

function codexDispatchSh(memoryDir) {
  return `#!/usr/bin/env bash
set -euo pipefail

# Codex CLI 的位置随机器不同：ChatGPT.app 内置的那份优先（与桌面端同一份），其次 PATH 上的 codex；可用 CODEX_BIN 指定
CODEX_BUNDLE="/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
CODEX_BIN="\${CODEX_BIN:-}"
if [[ -z "$CODEX_BIN" || ! -x "$CODEX_BIN" ]]; then
  if [[ -x "$CODEX_BUNDLE" ]]; then
    CODEX_BIN="$CODEX_BUNDLE"
  else
    CODEX_BIN="$(command -v codex || true)"
  fi
fi
AI_MEMORY_DIR="${memoryDir}"

# 脚本在 skills/delegate-to-codex/scripts/ 下，往上三级（scripts → delegate-to-codex → skills）才是插件根：看板维护的分工路由 dispatch-plan.json 在那里
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
PLAN_FILE="$PLUGIN_ROOT/dispatch-plan.json"
# 旧版偏好文件（与脚本同目录）：dispatch-plan.json 里没有对应任务时才轮到它
PREF_FILE="$SCRIPT_DIR/dispatch-models.json"
DEFAULT_MODEL=""
if [[ -f "$PREF_FILE" ]]; then
  DEFAULT_MODEL="$(python3 - "$PREF_FILE" 2>/dev/null <<'PY' || true
import json, sys
try:
    models = (json.load(open(sys.argv[1])) or {}).get("models") or []
    first = models[0] if isinstance(models, list) and models else ""
    print(first if isinstance(first, str) and first.strip() else "")
except Exception:
    pass
PY
)"
fi

# 从插件根的 dispatch-plan.json 里取某个任务的 model / effort（第三行 hit 表示该任务确实派给了 codex：
# 此时空的 model / effort 是明确配置的「不指定」，不再回落旧版偏好）。没给 --task、文件缺失、解析失败
# 或任务没派给 codex 时输出为空（回落到后面的旧版偏好与 Codex 默认）。
plan_pick() {
  local task="\${1:-}"
  [[ -n "$task" && -f "$PLAN_FILE" ]] || return 0
  python3 - "$PLAN_FILE" "$task" 2>/dev/null <<'PY' || true
import json, sys
try:
    data = json.load(open(sys.argv[1])) or {}
    task = (data.get("tasks") or {}).get(sys.argv[2]) or {}
    if task.get("agent") == "codex":
        print(task.get("model") or "")
        print(task.get("effort") or "")
        print("hit")
except Exception:
    pass
PY
}

if [[ -z "$CODEX_BIN" || ! -x "$CODEX_BIN" ]]; then
  echo "Error: Codex CLI not found (looked in the ChatGPT.app bundle and on PATH); set CODEX_BIN to override" >&2
  exit 1
fi

usage() {
  cat <<'EOF'
Usage:
  codex-dispatch.sh exec [--cwd DIR] [--write] [--worktree] [--ephemeral] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.sh resume (--thread ID_OR_NAME | --last) [--cwd DIR] [--write] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.sh review --cwd DIR [--uncommitted | --base BRANCH | --commit SHA] [PROMPT|-]
  codex-dispatch.sh list-threads [KEYWORD] [LIMIT]

模型与推理强度的取值优先级：--model / --effort > CODEX_DISPATCH_MODEL / CODEX_DISPATCH_EFFORT >
插件根 dispatch-plan.json 里对应 --task 的路由（agent 为 codex 时）> 同目录 dispatch-models.json（旧版）> Codex 自身默认。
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
    # 初值取环境变量（临时指定）；命令行 --model / --effort 在下面的循环里覆盖
    MODEL="\${CODEX_DISPATCH_MODEL:-}"
    EFFORT="\${CODEX_DISPATCH_EFFORT:-}"
    TASK=""
    OUT_FILE=""
    PROMPT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --cwd) CWD="$2"; shift 2 ;;
        --write) SANDBOX="workspace-write"; shift ;;
        --sandbox) SANDBOX="$2"; shift 2 ;;
        --worktree) WORKTREE=1; shift ;;
        --ephemeral) EPHEMERAL=1; shift ;;
        --task) TASK="$2"; shift 2 ;;
        --model) MODEL="$2"; shift 2 ;;
        --effort) EFFORT="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done

    # 缺的项按 dispatch-plan.json 里对应 --task 的路由补上（agent 为 codex 时）；没命中路由才回落旧版偏好
    PLAN_HIT=""
    if [[ -z "$MODEL" || -z "$EFFORT" ]]; then
      PLAN_PICKED="$(plan_pick "$TASK")"
      if [[ -n "$PLAN_PICKED" ]]; then
        if [[ -z "$MODEL" ]]; then MODEL="$(printf '%s\\n' "$PLAN_PICKED" | sed -n '1p')"; fi
        if [[ -z "$EFFORT" ]]; then EFFORT="$(printf '%s\\n' "$PLAN_PICKED" | sed -n '2p')"; fi
        PLAN_HIT="$(printf '%s\\n' "$PLAN_PICKED" | sed -n '3p')"
      fi
    fi
    if [[ -z "$MODEL" && "$PLAN_HIT" != "hit" ]]; then MODEL="$DEFAULT_MODEL"; fi

    ARGS=(exec -C "$CWD" -s "$SANDBOX")
    if [[ "$SANDBOX" != "read-only" && -d "$AI_MEMORY_DIR" ]]; then
      ARGS+=(--add-dir "$AI_MEMORY_DIR")
    fi
    if [[ "$WORKTREE" -eq 1 ]]; then ARGS+=(--worktree); fi
    if [[ "$EPHEMERAL" -eq 1 ]]; then ARGS+=(--ephemeral); fi
    if [[ -n "$MODEL" ]]; then ARGS+=(-m "$MODEL"); fi
    if [[ -n "$EFFORT" ]]; then ARGS+=(-c model_reasoning_effort="$EFFORT"); fi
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
    MODEL="\${CODEX_DISPATCH_MODEL:-}"
    EFFORT="\${CODEX_DISPATCH_EFFORT:-}"
    TASK=""
    OUT_FILE=""
    PROMPT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --thread) THREAD="$2"; shift 2 ;;
        --last) USE_LAST=1; shift ;;
        --cwd) CWD="$2"; shift 2 ;;
        --write) SANDBOX="workspace-write"; shift ;;
        --sandbox) SANDBOX="$2"; shift 2 ;;
        --task) TASK="$2"; shift 2 ;;
        --model) MODEL="$2"; shift 2 ;;
        --effort) EFFORT="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done

    # 与 exec 同一套取值优先级：命令行 / 环境变量 > dispatch-plan.json 的任务路由 > 旧版偏好
    PLAN_HIT=""
    if [[ -z "$MODEL" || -z "$EFFORT" ]]; then
      PLAN_PICKED="$(plan_pick "$TASK")"
      if [[ -n "$PLAN_PICKED" ]]; then
        if [[ -z "$MODEL" ]]; then MODEL="$(printf '%s\\n' "$PLAN_PICKED" | sed -n '1p')"; fi
        if [[ -z "$EFFORT" ]]; then EFFORT="$(printf '%s\\n' "$PLAN_PICKED" | sed -n '2p')"; fi
        PLAN_HIT="$(printf '%s\\n' "$PLAN_PICKED" | sed -n '3p')"
      fi
    fi
    if [[ -z "$MODEL" && "$PLAN_HIT" != "hit" ]]; then MODEL="$DEFAULT_MODEL"; fi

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
    if [[ -n "$EFFORT" ]]; then ARGS+=(-c model_reasoning_effort="$EFFORT"); fi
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

/**
 * Windows PowerShell 5.1 版的 Codex 派发脚本：与 codexDispatchSh 同一套子命令、参数与取值优先级
 * （命令行 > 环境变量 > dispatch-plan.json 的任务路由 > 旧版 dispatch-models.json > Codex 默认），不依赖 python3。
 * 以 UTF-8 BOM 开头：Windows PowerShell 5.1 靠它才按 UTF-8 读脚本。经 powershell -File 调用时宿主不接受单独的 - 参数，
 * 所以 PROMPT 省略即从标准输入读取（与 bash 版 PROMPT|- 的语义一致）。
 */
function codexDispatchPs1(memoryDir) {
  return `\uFEFF# Agent Board 生成的 Codex 派发脚本（Windows PowerShell 5.1 及以上）：与同目录的 codex-dispatch.sh 同一套子命令与参数，
# 取值优先级也相同——命令行 > 环境变量 > 插件根 dispatch-plan.json 的任务路由 > 同目录 dispatch-models.json（旧版）> Codex 自身默认。
# 不依赖 python3：JSON 一律用 ConvertFrom-Json 解析。调用方式：powershell -NoProfile -ExecutionPolicy Bypass -File codex-dispatch.ps1 <子命令> [参数]
$ErrorActionPreference = 'Stop'
# 原生命令的输出按 UTF-8 解码后再输出（Windows PowerShell 5.1 默认按控制台代码页解码）
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# Codex CLI 的位置随机器不同：CODEX_BIN 指定的优先，其次 PATH 上的 codex，最后 npm 全局目录与 WinGet 的 Links 目录（与看板的查找顺序一致）
$codexBin = $env:CODEX_BIN
if ($codexBin -and -not (Test-Path -LiteralPath $codexBin -PathType Leaf)) { $codexBin = $null }
if (-not $codexBin) {
  $onPath = Get-Command codex -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath -and $onPath.Source) { $codexBin = $onPath.Source }
}
if (-not $codexBin) {
  $dirs = @()
  if ($env:APPDATA) { $dirs += (Join-Path $env:APPDATA 'npm') }
  if ($env:LOCALAPPDATA) { $dirs += (Join-Path $env:LOCALAPPDATA 'Microsoft\\WinGet\\Links') }
  foreach ($dir in $dirs) {
    foreach ($ext in @('.exe', '.cmd', '.bat')) {
      $candidate = Join-Path $dir ('codex' + $ext)
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { $codexBin = $candidate }
    }
    if ($codexBin) { break }
  }
}
if (-not $codexBin) {
  [Console]::Error.WriteLine('Error: Codex CLI not found (looked in CODEX_BIN, on PATH, in the npm global dir and in the WinGet Links dir); set CODEX_BIN to override')
  exit 1
}
$aiMemoryDir = '${memoryDir.replace(/'/g, "''")}'

# 脚本在 skills/delegate-to-codex/scripts/ 下，往上三级（scripts → delegate-to-codex → skills）才是插件根：看板维护的分工路由 dispatch-plan.json 在那里
$scriptDir = $PSScriptRoot
$pluginRoot = (Resolve-Path -LiteralPath (Join-Path $scriptDir '..\\..\\..')).Path
$planFile = Join-Path $pluginRoot 'dispatch-plan.json'
# 旧版偏好文件（与脚本同目录）：dispatch-plan.json 里没有对应任务时才轮到它
$prefFile = Join-Path $scriptDir 'dispatch-models.json'

function Read-JsonSafe([string]$file) {
  if (-not $file -or -not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
  try { return (Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

# 旧版偏好文件里的默认模型：models 的第一个；文件缺失、坏了或清单为空时为空串
$defaultModel = ''
$pref = Read-JsonSafe $prefFile
if ($pref) {
  $models = $pref.models
  if ($models -is [array] -and $models.Count -gt 0) {
    $first = $models[0]
    if ($first -is [string] -and $first.Trim()) { $defaultModel = $first }
  }
}

# 从插件根的 dispatch-plan.json 里取某个任务的 model / effort：任务确实派给了 codex 时返回一条记录（model、effort、hit），
# 此时空的 model / effort 是明确配置的「不指定」，不再回落旧版偏好。没给 --task、文件缺失、解析失败或任务没派给 codex 时返回 $null。
function Get-PlanPick([string]$task) {
  if (-not $task) { return $null }
  $plan = Read-JsonSafe $planFile
  if (-not $plan) { return $null }
  $entry = $plan.tasks.$task
  if ($entry -and $entry.agent -eq 'codex') {
    return [pscustomobject]@{ model = [string]$entry.model; effort = [string]$entry.effort; hit = $true }
  }
  return $null
}

# 命令行 --model / --effort 在调用前已经覆盖了环境变量的初值；缺的项按 dispatch-plan.json 里对应 --task 的路由补上（agent 为 codex 时），
# 没命中路由才回落旧版偏好
function Resolve-ModelAndEffort([string]$task, [string]$model, [string]$effort) {
  if (-not $model -or -not $effort) {
    $pick = Get-PlanPick $task
    if ($pick) {
      if (-not $model) { $model = $pick.model }
      if (-not $effort) { $effort = $pick.effort }
    } elseif (-not $model) {
      $model = $defaultModel
    }
  }
  return [pscustomobject]@{ model = $model; effort = $effort }
}

# 当前目录在不在 git 工作区里：不在时 codex exec 需要 --skip-git-repo-check。git 没装或报错都按「不在」处理
function Test-InsideGitWorkTree([string]$dir) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & git -C $dir rev-parse --is-inside-work-tree 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  } finally {
    $ErrorActionPreference = $previous
  }
}

function Show-Usage {
$usage = @'
Usage:
  codex-dispatch.ps1 exec [--cwd DIR] [--write] [--worktree] [--ephemeral] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.ps1 resume (--thread ID_OR_NAME | --last) [--cwd DIR] [--write] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.ps1 review --cwd DIR [--uncommitted | --base BRANCH | --commit SHA] [PROMPT|-]
  codex-dispatch.ps1 list-threads [KEYWORD] [LIMIT]

模型与推理强度的取值优先级：--model / --effort > CODEX_DISPATCH_MODEL / CODEX_DISPATCH_EFFORT >
插件根 dispatch-plan.json 里对应 --task 的路由（agent 为 codex 时）> 同目录 dispatch-models.json（旧版）> Codex 自身默认。
PROMPT 省略时从标准输入读取。经 powershell -File 调用时省略即可，不要写 -（宿主不接受单独的 - 参数）。
'@
  Write-Output $usage
}

if ($args.Count -lt 1) { Show-Usage; exit 1 }
$subcmd = [string]$args[0]
$rest = @($args | Select-Object -Skip 1)

switch ($subcmd) {
  'list-threads' {
    $keyword = ''
    if ($rest.Count -ge 1) { $keyword = [string]$rest[0] }
    $limit = 20
    if ($rest.Count -ge 2) { $limit = [int][string]$rest[1] }
    $index = Join-Path $HOME '.codex\\session_index.jsonl'
    if (-not (Test-Path -LiteralPath $index -PathType Leaf)) {
      Write-Output 'No session_index.jsonl found.'
      exit 0
    }
    # 每个线程取 updated_at 最新的一行（键区分大小写，与 bash 版一致）；坏行跳过
    $latest = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    foreach ($line in [System.IO.File]::ReadLines($index)) {
      if (-not $line.Trim()) { continue }
      try { $record = $line | ConvertFrom-Json } catch { continue }
      $tid = [string]$record.id
      if (-not $tid) { $tid = [string]$record.thread_id }
      if (-not $tid) { continue }
      $updated = [string]$record.updated_at
      $name = [string]$record.thread_name
      if (-not $latest.ContainsKey($tid) -or $updated -ge $latest[$tid][0]) { $latest[$tid] = @($updated, $tid, $name) }
    }
    $rows = @($latest.Values | Sort-Object -Property { [string]$_[0] } -Descending)
    if ($keyword) {
      $kw = $keyword.ToLower()
      $rows = @($rows | Where-Object { ([string]$_[2]).ToLower().Contains($kw) -or ([string]$_[1]).ToLower().Contains($kw) })
    }
    $shown = 0
    foreach ($row in $rows) {
      if ($shown -ge $limit) { break }
      $updated = [string]$row[0]
      if ($updated.Length -gt 16) { $updated = $updated.Substring(0, 16) }
      Write-Output ('{0} | {1} | {2}' -f $updated, $row[1], $row[2])
      $shown++
    }
    exit 0
  }

  'exec' {
    $cwd = (Get-Location).Path
    $sandbox = 'read-only'
    $worktree = $false
    $ephemeral = $false
    # 初值取环境变量（临时指定）；命令行 --model / --effort 在下面的循环里覆盖
    $model = $env:CODEX_DISPATCH_MODEL
    $effort = $env:CODEX_DISPATCH_EFFORT
    $task = ''
    $outFile = ''
    $promptArg = ''
    while ($rest.Count -gt 0) {
      switch ([string]$rest[0]) {
        '--cwd' { $cwd = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--write' { $sandbox = 'workspace-write'; $rest = @($rest | Select-Object -Skip 1) }
        '--sandbox' { $sandbox = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--worktree' { $worktree = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--ephemeral' { $ephemeral = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--task' { $task = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--model' { $model = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--effort' { $effort = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--out' { $outFile = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '-h' { Show-Usage; exit 0 }
        '--help' { Show-Usage; exit 0 }
        default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
      }
    }
    $resolved = Resolve-ModelAndEffort $task $model $effort
    $codexArgs = @('exec', '-C', $cwd, '-s', $sandbox)
    if ($sandbox -ne 'read-only' -and (Test-Path -LiteralPath $aiMemoryDir -PathType Container)) { $codexArgs += @('--add-dir', $aiMemoryDir) }
    if ($worktree) { $codexArgs += '--worktree' }
    if ($ephemeral) { $codexArgs += '--ephemeral' }
    if ($resolved.model) { $codexArgs += @('-m', $resolved.model) }
    if ($resolved.effort) { $codexArgs += @('-c', ('model_reasoning_effort=' + $resolved.effort)) }
    if ($outFile) { $codexArgs += @('-o', $outFile) }
    if (-not (Test-InsideGitWorkTree $cwd)) { $codexArgs += '--skip-git-repo-check' }
    # PROMPT 省略时由 codex 自己读标准输入（原样透传，不经 PowerShell 解码）
    if ($promptArg) { & $codexBin @codexArgs $promptArg } else { & $codexBin @codexArgs '-' }
    exit $LASTEXITCODE
  }

  'resume' {
    $thread = ''
    $useLast = $false
    $cwd = ''
    $sandbox = ''
    $model = $env:CODEX_DISPATCH_MODEL
    $effort = $env:CODEX_DISPATCH_EFFORT
    $task = ''
    $outFile = ''
    $promptArg = ''
    while ($rest.Count -gt 0) {
      switch ([string]$rest[0]) {
        '--thread' { $thread = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--last' { $useLast = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--cwd' { $cwd = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--write' { $sandbox = 'workspace-write'; $rest = @($rest | Select-Object -Skip 1) }
        '--sandbox' { $sandbox = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--task' { $task = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--model' { $model = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--effort' { $effort = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--out' { $outFile = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '-h' { Show-Usage; exit 0 }
        '--help' { Show-Usage; exit 0 }
        default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
      }
    }
    # 与 exec 同一套取值优先级：命令行 / 环境变量 > dispatch-plan.json 的任务路由 > 旧版偏好
    $resolved = Resolve-ModelAndEffort $task $model $effort
    if (-not $useLast -and -not $thread) {
      [Console]::Error.WriteLine('Error: resume requires --thread <ID_OR_NAME> or --last')
      exit 1
    }
    $codexArgs = @('exec')
    if ($cwd) { $codexArgs += @('-C', $cwd) }
    if ($sandbox) {
      $codexArgs += @('-s', $sandbox)
      if ($sandbox -ne 'read-only' -and (Test-Path -LiteralPath $aiMemoryDir -PathType Container)) { $codexArgs += @('--add-dir', $aiMemoryDir) }
    }
    $codexArgs += @('resume', '--all')
    if ($resolved.model) { $codexArgs += @('-m', $resolved.model) }
    if ($resolved.effort) { $codexArgs += @('-c', ('model_reasoning_effort=' + $resolved.effort)) }
    if ($outFile) { $codexArgs += @('-o', $outFile) }
    if ($cwd -and -not (Test-InsideGitWorkTree $cwd)) { $codexArgs += '--skip-git-repo-check' }
    if ($useLast) { $codexArgs += '--last' } else { $codexArgs += $thread }
    if ($promptArg) { & $codexBin @codexArgs $promptArg } else { & $codexBin @codexArgs '-' }
    exit $LASTEXITCODE
  }

  'review' {
    $cwd = (Get-Location).Path
    $modeArgs = @()
    $promptArg = ''
    while ($rest.Count -gt 0) {
      switch ([string]$rest[0]) {
        '--cwd' { $cwd = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--uncommitted' { $modeArgs += '--uncommitted'; $rest = @($rest | Select-Object -Skip 1) }
        '--base' { $modeArgs += @('--base', [string]$rest[1]); $rest = @($rest | Select-Object -Skip 2) }
        '--commit' { $modeArgs += @('--commit', [string]$rest[1]); $rest = @($rest | Select-Object -Skip 2) }
        '-h' { Show-Usage; exit 0 }
        '--help' { Show-Usage; exit 0 }
        default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
      }
    }
    Set-Location -LiteralPath $cwd
    # 没给提示词且标准输入不是终端时，让 codex 从标准输入读
    if ($promptArg) { & $codexBin review @modeArgs $promptArg }
    elseif ([Console]::IsInputRedirected) { & $codexBin review @modeArgs '-' }
    else { & $codexBin review @modeArgs }
    exit $LASTEXITCODE
  }

  '-h' { Show-Usage }
  '--help' { Show-Usage }
  default {
    [Console]::Error.WriteLine("Error: unknown subcommand '$subcmd'")
    Show-Usage
    exit 1
  }
}
`;
}

function delegateToZcodeSkillMd(memoryDir) {
  return `---
name: delegate-to-zcode
description: 从 Antigravity 直接通过本机 ZCode CLI（zcode.cjs）将开发、排查或续跑任务派发给智谱 ZCode 执行，无需手动复制粘贴。当用户说“让 ZCode 干”、“派给智谱”、“交给 ZCode”或要求跨工具派活时使用。
---

# 直接派发任务给本机 ZCode CLI

本机已安装 ZCode 桌面版内置 CLI，复用 \`~/.zcode\` 现有自建中转模型配置与历史会话：
- **ZCode CLI**：macOS 上是 \`ZCode.app\` 内置的 \`zcode.cjs\`（先找 \`/Applications\`，再找 \`~/Applications\`）；Windows 上是安装目录里的 \`resources\\glm\\zcode.cjs\`（默认在 \`%LOCALAPPDATA%\\Programs\\ZCode\` 或 \`%ProgramFiles%\\ZCode\`）。两个平台都可用环境变量 \`AGENT_BOARD_ZCODE_APP\` 指定应用目录（Windows 上指安装根目录，即含 \`resources\\\` 的那一层），用 \`AGENT_BOARD_NODE\` 指定运行它的 Node
- **封装脚本**（两个平台同一套子命令与参数）：macOS / Linux 用 \`~/.gemini/config/plugins/shared-memory/skills/delegate-to-zcode/scripts/zcode-dispatch.sh\`；Windows 用同目录的 \`zcode-dispatch.ps1\`，以 \`powershell -NoProfile -ExecutionPolicy Bypass -File\` 调用（不依赖 python3）。Windows 上不建软链接：脚本启动前把 \`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE\` 指向应用包内置的提供方模板，zcode.cjs 才找得到它

## 安全与边界红线（强制）

1. **默认只读**：未获用户明确要求改代码/写文件时，默认使用 \`--mode plan\`（只读分析/规划）。
2. **改代码需明确范围**：需要 ZCode 修改工作区文件或跑构建测试时，使用 \`--write\`（脚本会切到 \`--mode yolo\`：无头 \`--prompt\` 模式没有交互式权限客户端，\`build\` 档会被写文件确认拦住，\`yolo\` 才能真正落盘；只读分析仍是 \`--mode plan\`）。
3. **禁止泄露凭据**：严禁向 ZCode 提示词写入密码、Token 或完整 API Key，也不要让其读取 \`~/.zcode/v2/provider_config.json\`。

## 用哪个模型

- ZCode 的命令行没有指定模型的参数，派发时用的是 ZCode 自己的默认模型设置；本脚本不传模型参数。
- 各任务派给哪端由插件根 \`../../../dispatch-plan.json\` 的分工路由决定（\`tasks\` 里 \`agent\` 为 \`zcode\` 的条目是调配给 ZCode 的任务），路由里记录的模型只是给主 Agent 的参考：任务需要换模型时，提示用户在 ZCode 里切换默认模型，不要去改它的配置文件。路由由 Agent Board「记忆配置 → 3. 模型与分工」按任务调配后写入，不要手工改。
- 旧版按 Agent 勾选的派发偏好仍镜像在同目录 \`dispatch-models.json\`（\`models\` 的第一个是首选），与路由一起维护，同样只作参考。

## 常用派活模式

macOS / Linux：

\`\`\`bash
cat <<'EOF' | "$HOME/.gemini/config/plugins/shared-memory/skills/delegate-to-zcode/scripts/zcode-dispatch.sh" exec \\
  --cwd /path/to/repo \\
  --out /tmp/zcode-last-msg.md
请先阅读 ${memoryDir}/MEMORY.md，然后只读分析 ...
EOF
\`\`\`

Windows（PowerShell）。提示词含中文时像这样作为参数传入，不要用管道：Windows PowerShell 5.1 往原生命令的管道默认按 ASCII 编码，中文会变成 \`?\`。

\`\`\`powershell
$prompt = @'
请先阅读 ${memoryDir}/MEMORY.md，然后只读分析 ...
'@
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\\.gemini\\config\\plugins\\shared-memory\\skills\\delegate-to-zcode\\scripts\\zcode-dispatch.ps1" exec \`
  --cwd C:\\path\\to\\repo \`
  --out "$env:TEMP\\zcode-last-msg.md" \`
  $prompt
\`\`\`
`;
}

function zcodeDispatchSh() {
  return `#!/usr/bin/env bash
set -euo pipefail

# Node 与 ZCode 的位置随机器不同：AGENT_BOARD_NODE → ~/.local/bin/node → PATH 上的 node；
# ZCode.app：AGENT_BOARD_ZCODE_APP → /Applications/ZCode.app → ~/Applications/ZCode.app
NODE_BIN="\${AGENT_BOARD_NODE:-}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  if [[ -x "$HOME/.local/bin/node" ]]; then
    NODE_BIN="$HOME/.local/bin/node"
  else
    NODE_BIN="$(command -v node || true)"
  fi
fi
ZCODE_APP="\${AGENT_BOARD_ZCODE_APP:-}"
if [[ -z "$ZCODE_APP" || ! -f "$ZCODE_APP/Contents/Resources/glm/zcode.cjs" ]]; then
  ZCODE_APP=""
  for candidate in "/Applications/ZCode.app" "$HOME/Applications/ZCode.app"; do
    if [[ -f "$candidate/Contents/Resources/glm/zcode.cjs" ]]; then
      ZCODE_APP="$candidate"
      break
    fi
  done
fi
ZCODE_CJS="$ZCODE_APP/Contents/Resources/glm/zcode.cjs"
ZCODE_PROVIDER_DIR="$ZCODE_APP/Contents/Resources/config/provider"
ZCODE_ENTRY="$HOME/.zcode/cli/zcode-entry.cjs"

if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "Error: Node binary not found (looked in ~/.local/bin/node and on PATH); set AGENT_BOARD_NODE to override" >&2
  exit 1
fi
if [[ -z "$ZCODE_APP" || ! -f "$ZCODE_CJS" ]]; then
  echo "Error: ZCode desktop app not found (looked in /Applications and ~/Applications); set AGENT_BOARD_ZCODE_APP to override" >&2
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
    # 无头 --prompt 模式没有交互式权限客户端：--write 要真正能改文件得用 yolo（build 档会被写确认拦住）；只读分析保持 plan
    MODE="plan"
    MAX_TURNS=""
    OUT_FILE=""
    SESSION_ID=""
    USE_LAST=0
    PROMPT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --cwd) CWD="$2"; shift 2 ;;
        --write) MODE="yolo"; shift ;;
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

/**
 * Windows PowerShell 5.1 版的 ZCode 派发脚本：与 zcodeDispatchSh 同一套子命令与参数，不依赖 python3（list-sessions 用运行 zcode.cjs 的 Node 查询）。
 * 以 UTF-8 BOM 开头。macOS 版靠软链接让 zcode.cjs 找到内置提供方模板；Windows 上建软链接要管理员权限，改为启动前设置
 * ZCODE_BUILTIN_PROVIDER_CONFIG_FILE——只传应用包内置模板的路径，不读也不传用户自己的提供方配置。
 */
function zcodeDispatchPs1() {
  return `\uFEFF# Agent Board 生成的 ZCode 派发脚本（Windows PowerShell 5.1 及以上）：与同目录的 zcode-dispatch.sh 同一套子命令与参数。
# 调用方式：powershell -NoProfile -ExecutionPolicy Bypass -File zcode-dispatch.ps1 <子命令> [参数]
$ErrorActionPreference = 'Stop'
# 原生命令的输出按 UTF-8 解码后再输出（Windows PowerShell 5.1 默认按控制台代码页解码）
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# Node 与 ZCode 的位置随机器不同：AGENT_BOARD_NODE → PATH 上的 node；
# ZCode 桌面版：AGENT_BOARD_ZCODE_APP（安装根目录，含 resources\\ 的那一层）→ %LOCALAPPDATA%\\Programs\\ZCode → %ProgramFiles%\\ZCode
$nodeBin = $env:AGENT_BOARD_NODE
if (-not $nodeBin -or -not (Test-Path -LiteralPath $nodeBin -PathType Leaf)) {
  $nodeBin = $null
  $onPath = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath -and $onPath.Source) { $nodeBin = $onPath.Source }
}

function Find-ZcodeApp([string]$app) {
  if ($app -and (Test-Path -LiteralPath (Join-Path $app 'resources\\glm\\zcode.cjs') -PathType Leaf)) { return $app }
  return $null
}
$zcodeApp = Find-ZcodeApp $env:AGENT_BOARD_ZCODE_APP
if (-not $zcodeApp) {
  $candidates = @()
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\\ZCode') }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'ZCode') }
  foreach ($candidate in $candidates) {
    $zcodeApp = Find-ZcodeApp $candidate
    if ($zcodeApp) { break }
  }
}
if (-not $nodeBin) {
  [Console]::Error.WriteLine('Error: Node binary not found (looked in AGENT_BOARD_NODE and on PATH); set AGENT_BOARD_NODE to override')
  exit 1
}
if (-not $zcodeApp) {
  [Console]::Error.WriteLine('Error: ZCode desktop app not found (looked in AGENT_BOARD_ZCODE_APP, %LOCALAPPDATA%\\Programs\\ZCode and %ProgramFiles%\\ZCode); set AGENT_BOARD_ZCODE_APP to override')
  exit 1
}
$zcodeCjs = Join-Path $zcodeApp 'resources\\glm\\zcode.cjs'
$providerFile = Join-Path $zcodeApp 'resources\\config\\provider\\zcode-builtin.json'
# macOS 版在这里给入口文件和提供方模板目录建软链接；Windows 上不建（需要管理员权限）。zcode.cjs 是按入口文件的真实路径去找
# 内置提供方模板的，在安装目录里找不到，所以启动前用环境变量直接指定应用包内置模板的路径。用户自己的提供方配置由 ZCode
# 自己读取，本脚本不读也不传。
if (-not $env:ZCODE_BUILTIN_PROVIDER_CONFIG_FILE -and (Test-Path -LiteralPath $providerFile -PathType Leaf)) {
  $env:ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = $providerFile
}

function Show-Usage {
$usage = @'
Usage:
  zcode-dispatch.ps1 exec [--cwd DIR] [--write] [--max-turns N] [--out FILE] [PROMPT|-]
  zcode-dispatch.ps1 resume (--session ID | --last) [--cwd DIR] [--write] [--max-turns N] [--out FILE] [PROMPT|-]
  zcode-dispatch.ps1 list-sessions [KEYWORD] [LIMIT]

PROMPT 省略时从标准输入读取。经 powershell -File 调用时省略即可，不要写 -（宿主不接受单独的 - 参数）。
'@
  Write-Output $usage
}

# 提示词为 - 时从标准输入读全部内容（按 UTF-8 解码，不随控制台代码页变化）；标准输入是终端说明没给提示词
function Read-Prompt([string]$promptArg) {
  if (-not $promptArg -or $promptArg -eq '-') {
    if (-not [Console]::IsInputRedirected) {
      [Console]::Error.WriteLine('Error: Prompt required via argument or stdin.')
      exit 1
    }
    $reader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
  }
  return $promptArg
}

function Invoke-Zcode([string]$subcmd, [object[]]$rest) {
  $cwd = (Get-Location).Path
  # 无头 --prompt 模式没有交互式权限客户端：--write 要真正能改文件得用 yolo（build 档会被写确认拦住）；只读分析保持 plan
  $mode = 'plan'
  $maxTurns = ''
  $outFile = ''
  $sessionId = ''
  $useLast = $false
  $promptArg = ''
  while ($rest.Count -gt 0) {
    switch ([string]$rest[0]) {
      '--cwd' { $cwd = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--write' { $mode = 'yolo'; $rest = @($rest | Select-Object -Skip 1) }
      '--mode' { $mode = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--max-turns' { $maxTurns = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--out' { $outFile = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--session' { $sessionId = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--last' { $useLast = $true; $rest = @($rest | Select-Object -Skip 1) }
      '-h' { Show-Usage; exit 0 }
      '--help' { Show-Usage; exit 0 }
      default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
    }
  }
  $resumeArgs = @()
  if ($subcmd -eq 'resume') {
    if ($useLast) { $resumeArgs = @('--continue') }
    elseif ($sessionId) { $resumeArgs = @('--resume', $sessionId) }
    else {
      [Console]::Error.WriteLine('Error: resume requires --session ID or --last')
      exit 1
    }
  }
  $promptText = Read-Prompt $promptArg
  # Windows 的命令行有长度上限（约 32K 字符），提示词是经参数传给 zcode.cjs 的：过长时给出明确的报错，而不是启动失败
  if ($promptText.Length -gt 30000) {
    [Console]::Error.WriteLine('Error: prompt is too long for a Windows command line (over 30000 characters); put the details in a file and reference it instead')
    exit 1
  }
  $zcodeArgs = @($zcodeCjs, '--cwd', $cwd, '--mode', $mode, '--locale', 'zh-CN', '--no-color')
  if ($maxTurns) { $zcodeArgs += @('--max-turns', $maxTurns) }
  $zcodeArgs += $resumeArgs
  $zcodeArgs += @('--prompt', $promptText)
  if ($outFile) {
    $outDir = Split-Path -Parent $outFile
    if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
    # 与 bash 版的 tee 一样：标准输出既打印又写进 --out 指定的文件（UTF-8、无 BOM、LF 换行），标准错误不进文件
    $captured = $null
    & $nodeBin @zcodeArgs | Tee-Object -Variable captured
    $code = $LASTEXITCODE
    $lines = @()
    if ($null -ne $captured) { $lines = @($captured | ForEach-Object { [string]$_ }) }
    $text = ''
    if ($lines.Count -gt 0) { $text = ($lines -join [string][char]10) + [char]10 }
    [System.IO.File]::WriteAllText($outFile, $text, [System.Text.UTF8Encoding]::new($false))
    exit $code
  }
  & $nodeBin @zcodeArgs
  exit $LASTEXITCODE
}

if ($args.Count -lt 1) { Show-Usage; exit 1 }
$subcmd = [string]$args[0]
$rest = @($args | Select-Object -Skip 1)

switch ($subcmd) {
  'exec' { Invoke-Zcode 'exec' $rest }
  'resume' { Invoke-Zcode 'resume' $rest }

  'list-sessions' {
    $keyword = ''
    if ($rest.Count -ge 1) { $keyword = [string]$rest[0] }
    $limit = 20
    if ($rest.Count -ge 2) { $limit = [int][string]$rest[1] }
    $env:ZCODE_LIST_KW = $keyword.ToLower()
    $env:ZCODE_LIST_LIMIT = [string]$limit
    # 查询与 bash 版相同，只是换成 Node 来做（zcode.cjs 本来就要用它运行），不依赖 python3。脚本经标准输入传给 node，避开命令行转义。
    # 只读：WAL 有内容时走 WAL 感知的只读连接，WAL 为空时用 immutable=1，保证不在 ~/.zcode/v2 下生成任何旁路文件。
    $query = @'
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
let DatabaseSync;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch { console.error('list-sessions needs Node 22.13 or newer (node:sqlite)'); process.exit(1); }
const kw = (process.env.ZCODE_LIST_KW || '').toLowerCase();
const limit = Number(process.env.ZCODE_LIST_LIMIT) || 20;
const db = path.join(os.homedir(), '.zcode', 'v2', 'tasks-index.sqlite');
if (!fs.existsSync(db)) { console.log('No tasks-index.sqlite found.'); process.exit(0); }
const wal = db + '-wal';
const hasWal = fs.existsSync(wal) && fs.statSync(wal).size > 0;
const target = hasWal ? db : 'file:' + encodeURI(db).replace(/[?#]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()) + '?immutable=1';
const conn = new DatabaseSync(target, { readOnly: true });
let rows = [];
try {
  rows = conn.prepare('SELECT task_id, task_status, title, workspace_path, updated_at FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit * 3);
} finally { conn.close(); }
let shown = 0;
for (const row of rows) {
  const id = row.task_id, status = row.task_status, title = row.title || '', ws = row.workspace_path || '';
  const text = (String(id) + ' ' + title + ' ' + ws).toLowerCase();
  if (kw && !text.includes(kw)) continue;
  console.log([String(row.updated_at).slice(0, 19), status || '-', id, title || '(untitled)', ws || '-'].join(' | '));
  if (++shown >= limit) break;
}
'@
    ($query + [Environment]::NewLine) | & $nodeBin --no-warnings -
    $code = $LASTEXITCODE
    Remove-Item Env:ZCODE_LIST_KW, Env:ZCODE_LIST_LIMIT -ErrorAction SilentlyContinue
    exit $code
  }

  '-h' { Show-Usage }
  '--help' { Show-Usage }
  default {
    [Console]::Error.WriteLine("Error: unknown subcommand '$subcmd'")
    Show-Usage
    exit 1
  }
}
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
        // Windows 专用：只在 Windows 上安装、也只计入 Windows 上的技能包状态（用 powershell -File 调用，不需要可执行位）
        { rel: 'skills/delegate-to-codex/scripts/codex-dispatch.ps1', mode: 0o644, content: codexDispatchPs1(memoryDir), platform: 'win32' },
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
        { rel: 'skills/delegate-to-zcode/scripts/zcode-dispatch.ps1', mode: 0o644, content: zcodeDispatchPs1(), platform: 'win32' },
      ],
    },
  ];
}

/**
 * dispatchModels：用户保存的派发偏好（{ codex: [模型…], zcode: […] }），安装或保存后镜像进对应的派发技能包。
 * primaryAgent / dispatchPlan：当前的主 Agent 与「模型与分工」的分工配置快照，安装或保存后镜像到插件根 dispatch-plan.json。
 * platform：运行看板的平台（process.platform）。带 platform 标记的模板文件（Windows 的 .ps1 派发脚本）只在对应的平台上安装、
 * 也只计入对应平台的技能包状态，其它平台上的安装结果与没有这些文件时完全一样。
 */
export function createSkillsInstaller({ home, dispatchModels = () => ({}), primaryAgent = () => null, dispatchPlan = () => ({}), platform = process.platform }) {
  const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'shared-memory');
  const appliesHere = (fileSpec) => fileSpec.platform == null || fileSpec.platform === platform;
  const filesOf = (pkg) => pkg.files.filter(appliesHere);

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

  /** 与生成的派发脚本同一套查找规则（locate.mjs）：环境变量指定的优先，其次应用包内置，然后 PATH 上的同名命令；Windows 上 Codex 在 PATH 之后补查常见安装位置。 */
  function inspectDependencies() {
    const codex = locateCodexCli({ home });
    const zcode = locateZcodeCli({ home });
    const node = locateNode({ home });
    return {
      codexCli: { path: codex.path, source: codex.source, ready: codex.ready },
      zcodeCli: { path: zcode.path, app: zcode.app, source: zcode.source, ready: zcode.ready },
      nodeBin: { path: node.path, source: node.source, ready: node.ready },
    };
  }

  /** 一个技能包的状态：broken 有文件读不了 / up-to-date 与模板一致 / custom 文件齐全但被改过 / partial 装了一部分 / missing。只看当前平台的文件。 */
  function packageStatus(pkg) {
    let existing = 0;
    let matching = 0;
    let broken = false;
    const files = filesOf(pkg).map((fileSpec) => {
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
    else if (matching === files.length) status = 'up-to-date';
    else if (existing === files.length) status = 'custom';
    else if (existing > 0) status = 'partial';
    return { status, installedFiles: existing, totalFiles: files.length, files };
  }

  /**
   * 已安装的这一包会不会参考偏好文件：模板里提到 dispatch-models.json 的文件（派发脚本、技能说明）都已装成当前版本。
   * 只看「任一文件提到过」不够——技能说明是新版、派发脚本还是旧版时，脚本照样不读偏好。
   */
  function usesPreference(pkg) {
    const aware = filesOf(pkg).filter((fileSpec) => fileSpec.content.includes('dispatch-models.json'));
    return aware.length > 0 && aware.every((fileSpec) => {
      const res = readSafeText(resolvePluginTarget(fileSpec.rel));
      return res.state === 'ok' && res.text === fileSpec.content;
    });
  }

  /** 看板镜像的偏好文件：在不在、是不是看板写的、已安装的这一包会不会参考它。 */
  function describePreferenceFile(agent, pkg) {
    const rel = DISPATCH_PREF_REL[agent];
    const target = resolvePluginTarget(rel);
    const res = readSafeText(target);
    return {
      agent, rel, path: target,
      exists: res.state !== 'missing',
      owned: res.state === 'ok' && isOwnedPreference(res.text),
      used: usesPreference(pkg),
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
      const agent = DISPATCH_AGENT_OF[pkg.id] ?? null;
      return {
        id: pkg.id,
        name: pkg.name,
        kind: pkg.kind,
        summary: pkg.summary,
        ...packageStatus(pkg),
        // 派发技能包多一项；其余技能包为 null
        preferenceFile: agent ? describePreferenceFile(agent, pkg) : null,
      };
    });

    return {
      pluginDir,
      manifestPath,
      manifestStatus,
      dependencies: inspectDependencies(),
      items,
      dispatchPlanFile: describePlanFile(packages),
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

  /**
   * 把某一端的派发偏好镜像进对应的派发技能包（scripts/dispatch-models.json）。包没装时返回 null（不写）；
   * 没装全、路径含符号链接、已有同名文件不是看板写的，都跳过并说明原因。文件里只有模型名。
   */
  function writeDispatchPreference(agent, memoryDir) {
    const pkg = buildPackages(memoryDir).find((item) => item.id === DISPATCH_PACKAGE_OF[agent]) ?? null;
    if (!pkg) return null;
    const state = packageStatus(pkg);
    if (state.status === 'missing') return null;
    const rel = DISPATCH_PREF_REL[agent];
    const target = resolvePluginTarget(rel);
    const base = { file: target, rel };
    if (state.status !== 'up-to-date' && state.status !== 'custom') {
      return { ...base, outcome: 'skipped', message: '派发技能包没有装全，偏好文件未写入；在「安装技能包」里装好后会自动写入' };
    }
    const sym = hasSymlinkAncestor(target, home);
    if (sym) return { ...base, outcome: 'skipped', message: `路径含符号链接（${sym}），已跳过` };
    const models = dispatchModels()[agent] ?? [];
    const content = dispatchPreferenceJson(agent, models);
    const cur = readSafeText(target);
    if (cur.state !== 'missing' && cur.state !== 'ok') return { ...base, outcome: 'skipped', message: `目标不可写（${cur.state}）` };
    // 已安装的是旧版技能包时，偏好文件写了也没人读：照写（重装后立即生效），但在结果里说明
    const effect = usesPreference(pkg) ? '' : '；已安装的派发技能包是旧版，不会读取它，重新安装（勾选覆盖）后才生效';
    if (cur.state === 'ok') {
      if (cur.text === content) return { ...base, outcome: 'unchanged', message: '偏好文件已是最新，未写入' };
      if (!isOwnedPreference(cur.text)) return { ...base, outcome: 'skipped', message: '已有同名文件不是看板维护的，未覆盖' };
      atomicWrite(target, content, 0o644);
      return { ...base, outcome: 'updated', message: `已更新派发技能包里的偏好文件${effect}` };
    }
    // 还没有勾选任何模型时不凭空建文件
    if (!models.length) return null;
    atomicWrite(target, content, 0o644);
    return { ...base, outcome: 'created', message: `已把派发偏好写进派发技能包${effect}` };
  }

  /** 已安装的技能文件会不会参考插件根的分工路由：模板里提到 dispatch-plan.json 的文件（共享规则、两个派发技能的说明、派发脚本）都已装成当前版本。 */
  function usesDispatchPlan(packages) {
    const aware = packages.flatMap((pkg) => filesOf(pkg).filter((fileSpec) => fileSpec.content.includes(PLAN_REL)));
    return aware.length > 0 && aware.every((fileSpec) => {
      const res = readSafeText(resolvePluginTarget(fileSpec.rel));
      return res.state === 'ok' && res.text === fileSpec.content;
    });
  }

  /** 插件根分工路由文件的状态：在不在、是不是看板写的、已安装的技能文件会不会读它。 */
  function describePlanFile(packages) {
    const target = resolvePluginTarget(PLAN_REL);
    const res = readSafeText(target);
    return {
      rel: PLAN_REL,
      path: target,
      exists: res.state !== 'missing',
      owned: res.state === 'ok' && isOwnedPreference(res.text),
      used: usesDispatchPlan(packages),
    };
  }

  /**
   * 把分工路由镜像到插件根目录的 dispatch-plan.json（原子写入）。装了任一技能包才会写（一个都没装时返回 null）；
   * 路径含符号链接、目标不可写、已有同名文件不是看板写的，都跳过并说明原因。文件里只有主 Agent 与任务路由元信息。
   */
  function writeDispatchPlan(memoryDir) {
    const packages = buildPackages(memoryDir);
    const target = resolvePluginTarget(PLAN_REL);
    const base = { file: target, rel: PLAN_REL };
    if (!packages.some((pkg) => packageStatus(pkg).status !== 'missing')) return null;
    const primary = primaryAgent();
    const plan = dispatchPlan();
    const cur = readSafeText(target);
    // 既没选主 Agent 也没调配过时没有可写的内容：不凭空建文件；已有文件则更新为空态（去掉过期路由）
    if (!primary && !Object.keys(plan).length && cur.state === 'missing') return null;
    const sym = hasSymlinkAncestor(target, home);
    if (sym) return { ...base, outcome: 'skipped', message: `路径含符号链接（${sym}），已跳过` };
    if (cur.state !== 'missing' && cur.state !== 'ok') return { ...base, outcome: 'skipped', message: `目标不可写（${cur.state}）` };
    const content = dispatchPlanJson(primary, plan);
    // 已安装的技能文件是旧版（不读路由文件）时照写，但在结果里说明要重装才生效
    const effect = usesDispatchPlan(packages) ? '' : '；已安装的技能文件是旧版，不会读取它，重新安装（勾选覆盖）后才生效';
    if (cur.state === 'ok') {
      if (cur.text === content) return { ...base, outcome: 'unchanged', message: '分工路由文件已是最新，未写入' };
      if (!isOwnedPreference(cur.text)) return { ...base, outcome: 'skipped', message: '已有同名文件不是看板维护的，未覆盖' };
      atomicWrite(target, content, 0o644);
      return { ...base, outcome: 'updated', message: `已更新插件目录里的分工路由文件${effect}` };
    }
    atomicWrite(target, content, 0o644);
    return { ...base, outcome: 'created', message: `已把分工路由写进插件目录${effect}` };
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
        if (!appliesHere(fileSpec)) continue;
        const res = writeManagedFile(fileSpec.rel, fileSpec.content, fileSpec.mode, Boolean(overwrite));
        results.push({ action: 'install-skills', item: pkg.id, ...res });
      }
      // 派发技能包：装到与模板一致（脚本会读偏好）时再镜像这一端的派发偏好；旧脚本没被覆盖时写了也没人读
      const agent = DISPATCH_AGENT_OF[pkg.id] ?? null;
      if (agent && packageStatus(pkg).status === 'up-to-date') {
        const res = writeDispatchPreference(agent, memoryDir);
        if (res) results.push({ action: 'install-skills', item: pkg.id, ...res });
      }
    }
    // 分工路由也镜像到插件根（装了任一技能包才会写）；还没选主 Agent 且没调配时返回 null，不写
    const planRes = writeDispatchPlan(memoryDir);
    if (planRes) results.push({ action: 'install-skills', item: PLAN_REL, ...planRes });
    return results;
  }

  return { inspect, install, writeDispatchPreference, writeDispatchPlan, pluginDir: () => pluginDir };
}
