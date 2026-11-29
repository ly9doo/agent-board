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
- **Codex 二进制**：ChatGPT.app 内置的 Codex CLI 优先，找不到时用 PATH 上的 \`codex\`；可用环境变量 \`CODEX_BIN\` 指定
- **封装脚本**：\`~/.gemini/config/plugins/shared-memory/skills/delegate-to-codex/scripts/codex-dispatch.sh\`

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

function delegateToZcodeSkillMd(memoryDir) {
  return `---
name: delegate-to-zcode
description: 从 Antigravity 直接通过本机 ZCode CLI（zcode.cjs）将开发、排查或续跑任务派发给智谱 ZCode 执行，无需手动复制粘贴。当用户说“让 ZCode 干”、“派给智谱”、“交给 ZCode”或要求跨工具派活时使用。
---

# 直接派发任务给本机 ZCode CLI

本机已安装 ZCode 桌面版内置 CLI，复用 \`~/.zcode\` 现有自建中转模型配置与历史会话：
- **ZCode CLI**：\`ZCode.app\` 内置的 \`zcode.cjs\`（先找 \`/Applications\`，再找 \`~/Applications\`），用 \`~/.local/bin/node\` 或 PATH 上的 \`node\` 运行；可用环境变量 \`AGENT_BOARD_ZCODE_APP\` / \`AGENT_BOARD_NODE\` 指定
- **封装脚本**：\`~/.gemini/config/plugins/shared-memory/skills/delegate-to-zcode/scripts/zcode-dispatch.sh\`

## 安全与边界红线（强制）

1. **默认只读**：未获用户明确要求改代码/写文件时，默认使用 \`--mode plan\`（只读分析/规划）。
2. **改代码需明确范围**：需要 ZCode 修改工作区文件或跑构建测试时，使用 \`--write\`（脚本会切到 \`--mode yolo\`：无头 \`--prompt\` 模式没有交互式权限客户端，\`build\` 档会被写文件确认拦住，\`yolo\` 才能真正落盘；只读分析仍是 \`--mode plan\`）。
3. **禁止泄露凭据**：严禁向 ZCode 提示词写入密码、Token 或完整 API Key，也不要让其读取 \`~/.zcode/v2/provider_config.json\`。

## 用哪个模型

- ZCode 的命令行没有指定模型的参数，派发时用的是 ZCode 自己的默认模型设置；本脚本不传模型参数。
- 各任务派给哪端由插件根 \`../../../dispatch-plan.json\` 的分工路由决定（\`tasks\` 里 \`agent\` 为 \`zcode\` 的条目是调配给 ZCode 的任务），路由里记录的模型只是给主 Agent 的参考：任务需要换模型时，提示用户在 ZCode 里切换默认模型，不要去改它的配置文件。路由由 Agent Board「记忆配置 → 3. 模型与分工」按任务调配后写入，不要手工改。
- 旧版按 Agent 勾选的派发偏好仍镜像在同目录 \`dispatch-models.json\`（\`models\` 的第一个是首选），与路由一起维护，同样只作参考。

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

/**
 * dispatchModels：用户保存的派发偏好（{ codex: [模型…], zcode: […] }），安装或保存后镜像进对应的派发技能包。
 * primaryAgent / dispatchPlan：当前的主 Agent 与「模型与分工」的分工配置快照，安装或保存后镜像到插件根 dispatch-plan.json。
 */
export function createSkillsInstaller({ home, dispatchModels = () => ({}), primaryAgent = () => null, dispatchPlan = () => ({}) }) {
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

  /** 与生成的派发脚本同一套查找规则（locate.mjs）：环境变量指定的优先，其次应用包内置，最后 PATH 上的同名命令。 */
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

  /** 一个技能包的状态：broken 有文件读不了 / up-to-date 与模板一致 / custom 文件齐全但被改过 / partial 装了一部分 / missing。 */
  function packageStatus(pkg) {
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
    return { status, installedFiles: existing, totalFiles: pkg.files.length, files };
  }

  /**
   * 已安装的这一包会不会参考偏好文件：模板里提到 dispatch-models.json 的文件（派发脚本、技能说明）都已装成当前版本。
   * 只看「任一文件提到过」不够——技能说明是新版、派发脚本还是旧版时，脚本照样不读偏好。
   */
  function usesPreference(pkg) {
    const aware = pkg.files.filter((fileSpec) => fileSpec.content.includes('dispatch-models.json'));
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

  /** 已安装的技能文件会不会参考插件根的分工路由：模板里提到 dispatch-plan.json 的文件（共享规则、两个派发技能的说明、Codex 派发脚本）都已装成当前版本。 */
  function usesDispatchPlan(packages) {
    const aware = packages.flatMap((pkg) => pkg.files.filter((fileSpec) => fileSpec.content.includes(PLAN_REL)));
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
