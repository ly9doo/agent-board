import fs from 'node:fs';
import path from 'node:path';
import { AGENT_CAPABILITIES, AGENT_KEYS } from './agent-registry.mjs';
import { locateCodexCli, locateNode, locateZcodeCli } from './locate.mjs';

export class SkillsError extends Error {}

const MAX_READ_BYTES = 128 * 1024;
const PLUGIN_VERSION = '1.6.4';

/**
 * ZCode 派发助手的源码：随看板一起打包的 zcode-protocol-dispatch.mjs，安装时原样复制进 delegate-to-zcode 技能包的 scripts/ 下。
 * ZCode 命令行没有指定模型的参数，派发脚本要按分工路由给会话指定模型时靠它走 ZCode 的 app-server 协议。
 * 读不到（极旧的打包漏了这个文件）时技能包里就不带助手，脚本会提示并按 ZCode 默认模型派发。
 * 助手是统一核心的薄封装：真正派发时动态 import 同目录的几个模块（统一核心、ZCode 适配器、桌面索引、协议客户端、调用方身份、注册表），
 * 所以这些传递依赖也要一起复制进 scripts/——只拷助手一个文件时它能回答 --help，但派发会报「必须整包安装」。
 */
const HELPER_NAME = 'zcode-dispatch.mjs';
let HELPER_SOURCE = '';
try { HELPER_SOURCE = fs.readFileSync(new URL('./zcode-protocol-dispatch.mjs', import.meta.url), 'utf8'); } catch { /* 见上 */ }
/** 相对导入：from './x.mjs' / import './x.mjs' / import('./x.mjs')。只认同目录下单个 .mjs 文件名，不跟随路径。 */
const RELATIVE_IMPORT_RE = /(?:from\s*|import\s*\(\s*|import\s*)['"]\.\/([^'"]+)['"]/g;
/**
 * 一个随技能包走的源码文件的全部传递依赖（不含它自己）：从源码里的相对导入一路追到底；
 * 任何一个读不到就不带它（安装目录缺模块时入口会如实报错，不会静默跑成别的方式）。
 */
function transitiveDependencies(source, selfName) {
  const sources = new Map();
  const queue = [source];
  while (queue.length) {
    const text = queue.pop();
    for (const [, name] of text.matchAll(RELATIVE_IMPORT_RE)) {
      if (!/^[A-Za-z0-9._-]+\.mjs$/.test(name) || name === selfName || sources.has(name)) continue;
      try { sources.set(name, fs.readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')); } catch { sources.set(name, null); continue; }
      queue.push(sources.get(name));
    }
  }
  return [...sources].filter(([, text]) => text !== null).map(([name, text]) => ({ name, source: text }));
}
const HELPER_DEPS = HELPER_SOURCE ? transitiveDependencies(HELPER_SOURCE, HELPER_NAME) : [];

/**
 * 统一派发入口的源码：随看板一起打包的 native-dispatch-cli.mjs。Codex 派发脚本的缺省方式靠它走 Codex 的原生协议（app-server），
 * 并在发送前确认这个会话已在 Codex 桌面端的列表里；所以它和它的全部传递依赖（统一核心、三端适配器、桌面索引、协议客户端、
 * 调用方身份、定位、注册表）一起复制进 delegate-to-codex 的 scripts/ 下。读不到时技能包里不带入口：脚本的缺省方式如实阻断（退出码 6），不回退到旧方式。
 */
const CLI_NAME = 'native-dispatch-cli.mjs';
let CLI_SOURCE = '';
try { CLI_SOURCE = fs.readFileSync(new URL(`./${CLI_NAME}`, import.meta.url), 'utf8'); } catch { /* 见上 */ }
const CLI_DEPS = CLI_SOURCE ? transitiveDependencies(CLI_SOURCE, CLI_NAME) : [];

/**
 * 走派发技能包的目标：注册表里派发入口为 skills 的一端（Codex / ZCode），包名 delegate-to-<agent>。
 * Gemini 走本地 MCP 工具（agent-board-mcp.mjs，见 AGENT_CAPABILITIES.gemini.entry），不装技能包；Antigravity 只当派发方。
 */
const SKILL_TARGETS = Object.freeze(AGENT_KEYS.filter((key) => AGENT_CAPABILITIES[key].entry === 'skills'));
const packageOf = (key) => `delegate-to-${key}`;
const byTarget = (render) => Object.freeze(Object.fromEntries(SKILL_TARGETS.map((key) => [key, render(key)])));

export const SKILL_IDS = Object.freeze(['shared-memory-rule', 'sync-memory', ...SKILL_TARGETS.map(packageOf)]);

/** 派发技能包与被派发的一端一一对应；用户的派发偏好镜像在各自包的 scripts/ 下，派发技能运行时读它。 */
const DISPATCH_AGENT_OF = Object.freeze(Object.fromEntries(SKILL_TARGETS.map((key) => [packageOf(key), key])));
const DISPATCH_PACKAGE_OF = byTarget(packageOf);
/**
 * 两个安装位置：plugin = Antigravity 的插件目录（包在 skills/<包名>/ 下）；agents = 用户级技能目录 ~/.agents/skills
 * （Codex 与 ZCode 都从这里读取技能，包在 <包名>/ 下）。两个派发技能包在两处各装一份，这样无论主 Agent 选哪一端都能派发。
 */
const PREF_REL = Object.freeze({
  plugin: byTarget((key) => `skills/${packageOf(key)}/scripts/dispatch-models.json`),
  agents: byTarget((key) => `${packageOf(key)}/scripts/dispatch-models.json`),
});
/** 用户级技能目录里只允许写派发技能包自己的文件夹。 */
const AGENTS_ROOT_ALLOWED = Object.freeze(SKILL_TARGETS.map((key) => `${packageOf(key)}/`));
/** 用户级技能目录里，分工路由跟着每个派发脚本走（脚本同目录）。 */
const PACKAGE_PLAN_REL = byTarget((key) => `${packageOf(key)}/scripts/dispatch-plan.json`);
const ROOT_LABEL = Object.freeze({ plugin: 'Antigravity 插件目录', agents: 'Codex / ZCode 技能目录' });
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

/**
 * 镜像到插件根目录的分工路由文件：只有主 Agent 与各任务派给哪端、用什么模型的元信息，绝无凭据。
 * effective：当前主 Agent 下四步的实际执行者（含默认推荐，向导算出）。传了才写这一项——主 Agent 开始任务前按它决定自己做还是派发；
 * 不传时输出与旧版一致。
 */
export function dispatchPlanJson(primaryAgent, plan, effective = null) {
  const body = {
    maintainedBy: PREF_OWNER,
    primaryAgent: primaryAgent ?? null,
    // 第 1 步（理解需求与统筹）：主 Agent 自己做时建议用的模型与推理强度（agent 记保存时的主 Agent）
    orchestrate: plan.orchestrate ?? null,
    tasks: {
      implement: plan.implement ?? null,
      debug: plan.debug ?? null,
      review: plan.review ?? null,
    },
  };
  if (effective) {
    body.effective = {
      orchestrate: effective.orchestrate ?? null,
      implement: effective.implement ?? null,
      debug: effective.debug ?? null,
      review: effective.review ?? null,
    };
    body.effectiveNote = 'effective 是当前主 Agent 下四步的实际执行者（含默认推荐；customized 为 true 的是你手动调配过的）：primaryAgent 是你、且环境里没有 AGENT_BOARD_DISPATCHED 时，你就是主 Agent，路由给别的 Agent 的任务用派发技能派出去（只派一层），路由给自己的自己做；用户当面指定了谁来做的听用户的';
  }
  body.note = '由 Agent Board「记忆配置 → 3. 模型与分工」维护，请不要手工修改；tasks 只含调配过的任务（null = 按默认推荐），model / effort 为空串表示不指定、沿用该端默认';
  return `${JSON.stringify(body, null, 2)}\n`;
}

/** 向导算出的四步实际分工整理成路由文件里的样子（每步只留 agent / model / effort / customized）；拿不到时为 null，文件里就不写 effective。 */
function normalizeEffective(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const key of ['orchestrate', 'implement', 'debug', 'review']) {
    const row = value[key];
    out[key] = row && typeof row.agent === 'string'
      ? { agent: row.agent, model: row.model || null, effort: row.effort || null, customized: Boolean(row.customized) }
      : null;
  }
  return out;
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
   - 各任务派给哪端、用什么模型，按插件根目录 \`dispatch-plan.json\` 里的分工路由执行（由 Agent Board「记忆配置 → 3. 模型与分工」维护）：\`effective\` 是四步的实际执行者（含默认推荐），路由给其它 Agent 的任务用派发技能派出去，路由给自己的自己做，用户当面指定了谁来做的听用户的；
   - 主 Agent 自己做理解需求、拆分任务与验收时，建议用同一路由里 \`orchestrate\` 记的模型与推理强度（在 Agent Board「记忆配置 → 3. 模型与分工」第 1 步配置；只是建议，模型在你自己的界面里切换）；
   - 派发给 Codex 执行、续跑或评审时，使用 \`delegate-to-codex\` 技能，并带 \`--task <implement|debug|review>\`；
   - 派发给智谱 ZCode 执行或续跑时，使用 \`delegate-to-zcode\` 技能，并带 \`--task <implement|debug|review>\`（脚本据此按路由给会话指定模型）；
   - **只有主 Agent 发起派发，且只派一层**：被派发出去的会话只是执行者，它们的环境里带着 \`AGENT_BOARD_DISPATCHED\`，不得再派发（派发脚本会直接拒绝）。你自己就是被派发来的执行者时，请自己完成任务。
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

/** 派发技能包装在两个位置：Antigravity 插件目录，以及 Codex 与 ZCode 都读取技能的用户级技能目录。说明里的路径与口吻跟着位置走。 */
const SKILL_HOME = Object.freeze({
  plugin: Object.freeze({ where: 'Antigravity 的插件目录', script: '~/.gemini/config/plugins/shared-memory/skills', scriptWin: '.gemini\\config\\plugins\\shared-memory\\skills' }),
  agents: Object.freeze({ where: '用户级技能目录（Codex 与 ZCode 都从这里读取技能）', script: '~/.agents/skills', scriptWin: '.agents\\skills' }),
});

/** 技能说明里「什么时候派、谁可以派发」两节：按分工路由主动派发与防循环派发的规则，两个派发技能、两个安装位置都一样。 */
function dispatchRuleMd(selfAgent) {
  return `## 什么时候该用本技能（不用用户开口）

- 先看分工路由 \`dispatch-plan.json\`（脚本同目录，没有再看 Antigravity 插件根）里的 \`primaryAgent\` 与 \`effective\`：\`primaryAgent\` 是你、且环境里没有 \`AGENT_BOARD_DISPATCHED\` 时，你就是主 Agent。
- \`effective\` 里路由给 ${selfAgent} 的任务类型（\`implement\` 开发实现、\`debug\` 排查问题与解 bug、\`review\` 代码评审），用户没有另说时直接用本技能派给 ${selfAgent}，不要自己做完再汇报；派发时带上 \`--task <implement|debug|review>\`，脚本会按路由给会话指定模型。路由给自己的任务自己做，要派给另一端的用另一个派发技能。
- 用户当面指定了谁来做的（“你自己做”“让 ${selfAgent} 干”），听用户的；只是追问已派发任务的结论、或改一句话这类小事，自己回也行。

## 谁可以派发（强制）

- **只有主 Agent 发起派发，且只派一层。** 主 Agent 是 Agent Board「记忆配置 → 2. 选择主 Agent」里选定的那一端（分工路由 \`dispatch-plan.json\` 的 \`primaryAgent\`）；被派发出去的会话只是执行者，由它自己完成任务。
- **你自己就是被派发来的执行者时**（环境里有 \`AGENT_BOARD_DISPATCHED\`），不要使用任何派发技能：派发脚本会直接拒绝从这类会话里再发起派发（只读的 list-* 除外）。
- **调用派发脚本必须带 \`--primary <你的身份>\`**（bash 与 PowerShell 脚本一样，两个派发技能一样）：按你当前所在的客户端固定填写——从 Codex 里调用填 \`codex\`，从 ZCode 里填 \`zcode\`，从 Gemini 里填 \`gemini\`，从 Antigravity 里填 \`antigravity\`。脚本把它原样透传给派发入口，入口再与分工路由里的主 Agent 核对，一致才发出。缺失或不合法 → 参数错误（退出码 2），什么都不启动；与路由里的主 Agent 不一致 → 阻断（退出码 6），任务不发出。身份不从路由文件里读、不由任务说明自报——同一个技能包可以由不同的主 Agent 读取，只有调用方自己知道自己在哪一端。这是本机的编排约定，不是操作系统级鉴权。
- 主 Agent 是 ${selfAgent} 时不要用本技能（那是派给你自己）：要把任务派给另一端，用另一个派发技能。
- 派发脚本会自动在任务说明前加一段「你是被派发的执行者，不要再派发」的前言，并把 \`AGENT_BOARD_DISPATCHED\` 传给被派发的会话，不需要你自己写。
- **在受限沙箱里派发会被拦**（例如 Codex 默认的只读沙箱）：被派发的命令行要联网，还要写它自己的会话目录（ZCode 写 \`~/.zcode\`，Codex 写 \`~/.codex\`），沙箱会报 \`Operation not permitted\` 或 \`can't create temp file for here document\`。遇到这类报错时，用你的审批机制向用户申请**在沙箱外运行这一条命令**（或请用户以允许联网与写入的权限启动你），不要换别的方式绕过。把任务说明作为参数传入（\`exec … "$prompt"\`，\`prompt\` 是一个多行的 shell 变量）可以避开 heredoc 的临时文件问题。
`;
}

function delegateToCodexSkillMd(memoryDir, root = 'plugin') {
  const home = SKILL_HOME[root];
  return `---
name: delegate-to-codex
description: 当你是主 Agent 时，直接通过本机 Codex CLI 将开发、排查、代码评审或续跑旧会话的任务派发给 Codex 执行，无需用户手动复制粘贴。当用户说“让 Codex 干”、“交给 Codex”、“让 Codex 接着上次会话做”、“让 Codex 做 Code Review”或要求跨工具派活时使用；分工路由（dispatch-plan.json 的 effective）把开发、排查、评审这类任务派给 Codex、而你是主 Agent 时也使用。
---

# 直接派发任务给本机 Codex CLI

本机已安装 Codex CLI，复用 \`~/.codex\` 现有登录态、模型配置、技能与历史会话：
- **Codex 二进制**：macOS 上 ChatGPT.app 内置的 Codex CLI 优先，找不到时用 PATH 上的 \`codex\`；Windows 上先找 PATH 上的 \`codex\`（.exe / .cmd / .bat），再找 npm 全局目录与 WinGet 的 Links 目录。两个平台都可用环境变量 \`CODEX_BIN\` 指定
- **封装脚本**（两个平台同一套子命令与参数）：macOS / Linux 用 \`${home.script}/delegate-to-codex/scripts/codex-dispatch.sh\`；Windows 用同目录的 \`codex-dispatch.ps1\`，以 \`powershell -NoProfile -ExecutionPolicy Bypass -File\` 调用（不依赖 python3）。同目录还有统一派发入口 \`native-dispatch-cli.mjs\` 与它依赖的统一核心模块（缺省方式整条路都走它，用 Node 运行，两个平台同一份；技能包必须整包安装）。装在${home.where}

${dispatchRuleMd('Codex')}## 缺省方式：原生会话 + 发送前确认（client-required）

- 缺省（不带 \`--board-visible\`）时，\`exec\` 走 Codex 自带的 app-server 协议在 Codex 桌面端建一个原生线程，**发任务之前**先在 Codex 桌面端自己的会话目录里按本次线程 ID 精确确认它已收录，确认了才把任务发过去，然后等这一轮结束，把最后一条回复的精简摘要打印到标准输出（\`--out\` 指定的文件里也是它）。被派发的线程会出现在 Codex 桌面端的线程列表里，用户可以直接在 Codex 里接着看。
- **确认不了就阻断**（退出码 6）：任务没有发出，脚本不会退回 \`codex exec\`——\`codex exec\` 建的线程不保证出现在 Codex 客户端的列表里。任务说明只经临时文件和协议标准输入传递，不进任何进程的命令行参数。
- **退出码**：0 成功 · 1 任务已发出但失败（线程已经跑过，**不要原样再派一遍**，先看线程）· 2 参数错误 · 6 阻断（未发出，不回退）· 130 被中断。遇到 6 时把标准错误里的原因如实告诉用户；需要用户在 Codex 客户端列表里看到这个任务时，不要改用 \`--board-visible\` 绕过。
- **显式兼容模式 \`--board-visible\`**：旧的 \`codex exec\` 命令行方式，不确认 Codex 客户端的列表（线程可能不出现在列表里）。续跑旧会话（\`resume\`）、\`codex review\`、\`--worktree\`、\`--ephemeral\` 与自定义 \`--sandbox\` 只在这种模式下支持。只有用户明确接受「不用出现在 Codex 客户端列表里」时才用。
- **代码评审**：缺省方式用 \`exec --task review --cwd DIR\`，把评审要求（范围、基准分支或提交）写进任务说明（只读沙箱）；要用 \`codex review\` 的专用流程时显式加 \`--board-visible\`。

## 安全与边界红线（强制）

1. **默认只读**：未获用户明确要求改代码/写文件时，默认使用 \`read-only\` 沙箱（缺省方式下线程与这一轮都跑在只读沙箱里，审批一律 never）。
2. **改代码需明确范围**：需要 Codex 修改工作区文件时，使用 \`--write\`（\`workspace-write\` 沙箱）。缺省方式下可写线程**只开放工作区这一个目录**（共享记忆目录等别处不可写，需要写时显式 \`--board-visible\`，那一路会自动挂载 \`--add-dir ${memoryDir}\`）；并行开发时可加 \`--worktree\`（仅 \`--board-visible\`）。
3. **禁止盲开危险开关**：除非用户明确要求且已确认范围，不要使用 \`--dangerously-bypass-approvals-and-sandbox\`。
4. **生产与凭据红线**：严禁向 Codex 提示词写入密码、Token 或完整 API Key。

## 用哪个模型与推理强度

- 派发时带 \`--task <implement|debug|review>\`：脚本按分工路由 \`dispatch-plan.json\`（先找脚本同目录，没有再找 Antigravity 插件根）里对应任务的路由选模型与推理强度（\`tasks\` 里手动调配过的条目优先，没有就看 \`effective\` 里的默认推荐；两者都要求这一任务派给了 Codex），再交给统一派发入口：缺省方式建线程时就切到这个模型（模型不在 Codex 的可用列表里就阻断、任务不发出，退出码 6）；\`--board-visible\` 下模型经 \`-m\` 传入，推理强度经 \`-c model_reasoning_effort=<档位>\` 传入。
- 临时换模型 / 档位：加 \`--model <模型名>\` 或 \`--effort <档位>\`（也可设环境变量 \`CODEX_DISPATCH_MODEL\` / \`CODEX_DISPATCH_EFFORT\`）。取值优先级：命令行 > 环境变量 > \`dispatch-plan.json\` 的任务路由 > 同目录旧版 \`dispatch-models.json\`（\`models\` 的第一个）> Codex 自身默认。
- 路由与清单由 Agent Board「记忆配置 → 3. 模型与分工」按任务调配并保存后写入，不要手工改这些文件。

## 常用派活模式

下面两个例子按「从 ZCode 里调用」写成（\`--primary zcode\`）；从 Gemini 或 Antigravity 里调用时换成你自己的身份（\`gemini\` / \`antigravity\`）。

\`\`\`bash
cat <<'EOF' | "$HOME/${root === 'plugin' ? '.gemini/config/plugins/shared-memory/skills' : '.agents/skills'}/delegate-to-codex/scripts/codex-dispatch.sh" exec \\
  --primary zcode \\
  --task review \\
  --cwd /path/to/repo \\
  --out /tmp/codex-last-msg.md
请先阅读 ${memoryDir}/MEMORY.md，然后只读评审当前的改动 ...
EOF
\`\`\`
\nWindows（PowerShell）。提示词含中文时像这样作为参数传入，不要用管道：Windows PowerShell 5.1 往原生命令的管道默认按 ASCII 编码，中文会变成 \`?\`。\n\n\`\`\`powershell
$prompt = @'
请先阅读 ${memoryDir}/MEMORY.md，然后只读排查 ...
'@
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\\${home.scriptWin}\\delegate-to-codex\\scripts\\codex-dispatch.ps1" exec \`
  --primary zcode \`
  --task debug \`
  --cwd C:\\path\\to\\repo \`
  --out "$env:TEMP\\codex-last-msg.md" \`
  $prompt
\`\`\``;
}

function codexDispatchSh(memoryDir) {
  return `#!/usr/bin/env bash
set -euo pipefail

# Node 与 Codex 的位置随机器不同：AGENT_BOARD_NODE → ~/.local/bin/node → PATH 上的 node（缺省方式用 Node 运行统一派发入口）；
# Codex CLI：ChatGPT.app 内置的那份优先（与桌面端同一份），其次 PATH 上的 codex；可用 CODEX_BIN 指定（两种方式都用它）
NODE_BIN="\${AGENT_BOARD_NODE:-}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  if [[ -x "$HOME/.local/bin/node" ]]; then
    NODE_BIN="$HOME/.local/bin/node"
  else
    NODE_BIN="$(command -v node || true)"
  fi
fi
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

# 分工路由 dispatch-plan.json 先找脚本同目录（装在 Codex / ZCode 技能目录时，每个派发脚本各带一份），
# 没有再找往上三级的插件根（scripts → delegate-to-codex → skills；装在 Antigravity 插件目录时在共享记忆插件的根下）。
# 缺省方式把这个文件指给统一派发入口（--plan-file）：路由里的主 Agent 只从它里面读；调用方自己的身份另由 --primary 声明，入口核对两者
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
PLAN_FILE="$SCRIPT_DIR/dispatch-plan.json"
if [[ ! -f "$PLAN_FILE" && -f "$PLUGIN_ROOT/dispatch-plan.json" ]]; then
  PLAN_FILE="$PLUGIN_ROOT/dispatch-plan.json"
fi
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
# 此时空的 model / effort 是明确配置的「不指定」，不再回落旧版偏好）。tasks 只记手动调配过的条目，没有时看 effective
# （四步实际分工，含默认推荐）。没给 --task、文件缺失、解析失败或任务没派给 codex 时输出为空（回落到后面的旧版偏好与 Codex 默认）。
plan_pick() {
  local task="\${1:-}"
  [[ -n "$task" && -f "$PLAN_FILE" ]] || return 0
  python3 - "$PLAN_FILE" "$task" 2>/dev/null <<'PY' || true
import json, sys
try:
    data = json.load(open(sys.argv[1])) or {}
    name = sys.argv[2]
    task = ((data.get("tasks") or {}).get(name)) or ((data.get("effective") or {}).get(name)) or {}
    if task.get("agent") == "codex":
        print(task.get("model") or "")
        print(task.get("effort") or "")
        print("hit")
except Exception:
    pass
PY
}

# 分工路由里记的主 Agent（只在显式 --board-visible 的旧方式里用来核对入口身份；路由读不到或没选时输出 unknown）
plan_primary() {
  python3 - "$PLAN_FILE" 2>/dev/null <<'PY' || printf 'unknown'
import json, sys
try:
    data = json.load(open(sys.argv[1])) or {}
    print(str(data.get("primaryAgent") or "unknown"))
except Exception:
    print("unknown")
PY
}

# 入口身份：调用方通过 --primary 固定自己的身份（按当前客户端填写），脚本原样透传给统一入口，由入口与分工路由核对。
# 不从路由里读、不由任务说明自报：同一个技能包可以由不同的主 Agent 读取，身份只能由调用方自己声明。缺失或不在注册表里 → 参数错误，什么都不启动
require_primary() {
  PRIMARY="\${PRIMARY:-}"
  case "$PRIMARY" in
    codex|zcode|gemini|antigravity) ;;
    *)
      echo "Error: 缺少 --primary：调用入口必须由调用方明确给出自己的身份（可用：codex | zcode | gemini | antigravity，按当前客户端填写），再与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权" >&2
      usage >&2
      exit 2
      ;;
  esac
}

# 显式兼容方式（--board-visible）不经过统一入口：在这里核对入口身份与路由里的主 Agent 一致（不一致 / 路由读不到 / 没选 → 阻断，任务不发出）
# 报错里的变量一律带花括号：macOS 自带的 bash 3.2 在 UTF-8 locale 下会把紧跟在 $VAR 后面的多字节字符的第一个字节当成变量名的一部分，报 unbound variable
require_route_match() {
  ROUTED_PRIMARY="$(plan_primary)"
  if [[ "$ROUTED_PRIMARY" != "$PRIMARY" ]]; then
    echo "Error: 入口身份 --primary \${PRIMARY} 与分工路由里的主 Agent（\${ROUTED_PRIMARY}）不一致：只有主 Agent 能发起派发，任务没有发出（阻断，不回退）。在 Agent Board「记忆配置 → 2. 选择主 Agent」里核对后重试；这是本机的编排约定，不是操作系统级鉴权" >&2
    exit 6
  fi
}

# 显式兼容方式（--board-visible）直接起 codex 命令行：先确认找得到。缺省方式不在这里拦：统一入口自己定位 Codex，找不到按阻断（退出码 6）如实报告
need_codex_cli() {
  if [[ -z "$CODEX_BIN" || ! -x "$CODEX_BIN" ]]; then
    echo "Error: Codex CLI not found (looked in the ChatGPT.app bundle and on PATH); set CODEX_BIN to override" >&2
    exit 1
  fi
}

usage() {
  cat <<'EOF'
Usage:
  codex-dispatch.sh exec --primary <codex|zcode|gemini|antigravity> [--cwd DIR] [--write] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.sh list-threads [KEYWORD] [LIMIT]
  显式兼容模式（旧的 codex exec 命令行，不确认 Codex 客户端的线程列表）：加 --board-visible
  codex-dispatch.sh exec --primary <codex|zcode|gemini|antigravity> --board-visible [--cwd DIR] [--write] [--sandbox MODE] [--worktree] [--ephemeral] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.sh resume --primary <codex|zcode|gemini|antigravity> (--thread ID_OR_NAME | --last) --board-visible [--cwd DIR] [--write] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.sh review --primary <codex|zcode|gemini|antigravity> --board-visible --cwd DIR [--uncommitted | --base BRANCH | --commit SHA] [PROMPT|-]

--primary（必填）：调用方固定自己的身份，按当前客户端填写（从 Codex 里调用填 codex，从 ZCode 里填 zcode，从 Gemini 里填 gemini，
  从 Antigravity 里填 antigravity）。脚本把它透传给统一入口，入口再与分工路由核对——只有路由里的主 Agent 能发起派发。
  缺失或不合法 → 参数错误（退出码 2），什么都不启动。这是本机的编排约定，不是操作系统级鉴权。

缺省（client-required）：exec 走 Codex 自带的 app-server 协议建原生线程，发任务之前先在 Codex 桌面端的会话目录里确认线程已收录；
确认不了就阻断（退出码 6），任务不发出，也不回退到 codex exec——codex exec 建的线程不保证出现在 Codex 客户端的列表里。
续跑旧会话（resume）、codex review、--worktree、--ephemeral 与自定义 --sandbox 只在 --board-visible 下支持。
退出码：0 成功 · 1 任务已发出但失败或脚本错误 · 2 参数错误 · 6 阻断（未发出，不回退）· 130 被中断

模型与推理强度的取值优先级：--model / --effort > CODEX_DISPATCH_MODEL / CODEX_DISPATCH_EFFORT >
dispatch-plan.json 里对应 --task 的路由（先找脚本同目录，再找插件根；agent 为 codex 时）> 同目录 dispatch-models.json（旧版）> Codex 自身默认。

防循环派发：只有主 Agent 发起派发，且只派一层。被派发出去的会话带着 AGENT_BOARD_DISPATCHED，
从这类会话里再调用本脚本会被拒绝（list-threads 除外）。
EOF
}

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

# 防循环派发：当前会话本身就是被派发来的执行者时，不许再派发；list-threads 是只读查询，不受限制
if [[ -n "\${AGENT_BOARD_DISPATCHED:-}" && "$1" != "list-threads" ]]; then
  echo "Error: 当前会话本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=\${AGENT_BOARD_DISPATCHED}），不允许再派发——这是为了防止 Agent 之间循环派发；请自己完成这个任务" >&2
  exit 1
fi

# 防循环标记（AGENT_BOARD_DISPATCHED / _DEPTH）只在显式 --board-visible 启动 codex exec / codex review 时才传给被派发的会话
# （见各处内联的环境变量，值是调用方通过 --primary 声明并经 require_route_match 核对过的身份）；缺省的协议路径由统一入口给
# app-server 子进程带上。脚本自己不 export：入口要靠干净的环境核对调用方确实是主 Agent，提前 export 会让它把这次调用当成被派发来的会话而拒绝
# 被派发的会话只做执行者：任务说明前自动加这段前言（用参数或标准输入传入的任务说明都适用）
PREAMBLE="【被派发的执行任务】这个会话由主 Agent 通过 Agent Board 派发，你只是执行者：只完成下面的任务并给出结果，不要再把任务派发给其它 Agent，也不要使用任何 delegate-to-* 派发技能。"
# 统一派发入口（与脚本同目录；技能包整包安装时连同它依赖的统一核心模块一起装）
ENTRY="$SCRIPT_DIR/native-dispatch-cli.mjs"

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

# 显式 --board-visible 才支持的选项在缺省方式下的统一说法
reject_legacy_only() {
  echo "Error: $1 只在显式 --board-visible 的 codex exec 方式下支持：$2" >&2
  exit 1
}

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
    SANDBOX_SET=0
    WORKTREE=0
    EPHEMERAL=0
    BOARD_VISIBLE=0
    PRIMARY=""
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
        --sandbox) SANDBOX="$2"; SANDBOX_SET=1; shift 2 ;;
        --worktree) WORKTREE=1; shift ;;
        --ephemeral) EPHEMERAL=1; shift ;;
        --board-visible) BOARD_VISIBLE=1; shift ;;
        --primary)
          # 值缺失时留给 require_primary 拦下（退出码 2），不让 set -u 报未定义变量；去空白、转小写用 POSIX 字符类并固定 C locale
          # （macOS 自带的 BSD tr 不认 GNU 的 [:A-Z:] 写法，UTF-8 locale 下遇到非 ASCII 字节还会报 Illegal byte sequence）
          if [[ $# -ge 2 ]]; then
            PRIMARY="$(printf '%s' "$2" | LC_ALL=C tr -d '[:space:]' | LC_ALL=C tr '[:upper:]' '[:lower:]')"
            shift 2
          else
            shift
          fi
          ;;
        --task) TASK="$2"; shift 2 ;;
        --model) MODEL="$2"; shift 2 ;;
        --effort) EFFORT="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done
    # 入口身份缺失 / 不合法：在读任务说明、起任何进程之前就拦下（退出码 2）
    require_primary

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

    # 缺省（client-required）：整条路都走统一派发入口（统一核心 + Codex 原生适配器）。模型按上面的取值优先级解析后交给入口；
    # 发任务之前先在 Codex 桌面端的会话目录里确认线程已收录，确认不了就阻断（退出码 6），任务不发出，也不回退到 codex exec
    if [[ "$BOARD_VISIBLE" -eq 0 ]]; then
      if [[ "$WORKTREE" -eq 1 ]]; then
        reject_legacy_only "--worktree" "worktree 里的线程不保证进入 Codex 客户端的列表，缺省方式没法在发送前确认"
      fi
      if [[ "$EPHEMERAL" -eq 1 ]]; then
        reject_legacy_only "--ephemeral" "临时线程不会进入 Codex 客户端的列表，缺省方式没法在发送前确认"
      fi
      if [[ "$SANDBOX_SET" -eq 1 && "$SANDBOX" != "read-only" && "$SANDBOX" != "workspace-write" ]]; then
        reject_legacy_only "自定义 --sandbox" "缺省方式的线程只有只读沙箱与 workspace-write 两种，别的沙箱不保证符合只读 / 可写的约定"
      fi
      if [[ ! -f "$ENTRY" ]]; then
        echo "Error: 没找到统一派发入口 \${ENTRY}：缺省方式发任务之前要靠它在 Codex 桌面端的会话目录里确认线程已收录，没有它就发不出去（阻断，不回退）。在 Agent Board「6. 安装技能包」里覆盖重装后可用" >&2
        exit 6
      fi
      if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
        echo "Error: Node binary not found (looked in AGENT_BOARD_NODE, ~/.local/bin/node and on PATH); 缺省方式要靠 Node 运行统一派发入口，任务没有发出（阻断，不回退）；set AGENT_BOARD_NODE to override" >&2
        exit 6
      fi
      if [[ "$SANDBOX" != "read-only" ]]; then
        echo "Notice: 缺省方式的可写线程只开放工作区这一个目录（\`$CWD\`）：共享记忆目录等别处不可写，需要写时请显式 --board-visible" >&2
      fi
      # 任务说明只经临时文件传给入口（再由入口经协议的标准输入传给 Codex），不进任何进程的命令行参数
      PROMPT_TEXT="$PREAMBLE

$(read_prompt "$PROMPT_ARG")"
      PROMPT_FILE="$(mktemp "\${TMPDIR:-/tmp}/codex-dispatch.XXXXXX")"
      # 被中断（Ctrl-C）时也要把这个临时文件清掉
      trap 'rm -f "$PROMPT_FILE"' EXIT
      printf '%s' "$PROMPT_TEXT" > "$PROMPT_FILE"
      ENTRY_ARGS=("$ENTRY" dispatch --target codex --primary "$PRIMARY" --task "\${TASK:-implement}" --workspace "$CWD" --plan-file "$PLAN_FILE" --prompt-file "$PROMPT_FILE" --visibility client-required)
      if [[ -n "$MODEL" ]]; then ENTRY_ARGS+=(--model "$MODEL"); fi
      if [[ -n "$EFFORT" ]]; then ENTRY_ARGS+=(--effort "$EFFORT"); fi
      if [[ "$SANDBOX" != "read-only" ]]; then ENTRY_ARGS+=(--write); fi
      set +e
      if [[ -n "$OUT_FILE" ]]; then
        mkdir -p "$(dirname "$OUT_FILE")"
        CODEX_BIN="$CODEX_BIN" "$NODE_BIN" "\${ENTRY_ARGS[@]}" | tee "$OUT_FILE"
        ENTRY_CODE="\${PIPESTATUS[0]}"
      else
        CODEX_BIN="$CODEX_BIN" "$NODE_BIN" "\${ENTRY_ARGS[@]}"
        ENTRY_CODE=$?
      fi
      set -e
      rm -f "$PROMPT_FILE"
      # 入口的退出码原样往外传（0 成功 · 1 已发出但失败 · 2 参数错误 · 6 阻断 · 130 被中断）：任何情况都不回退
      exit "$ENTRY_CODE"
    fi

    # 显式兼容模式（--board-visible）：旧的 codex exec 方式，不确认客户端列表。不经过统一入口，入口身份与路由的核对在这里做
    require_route_match
    need_codex_cli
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

    # 防循环标记只传给 codex exec 启动的这个子进程：被派发的会话据此认出自己是被谁派来的，派发脚本据此拒绝再派发
    if [[ -n "$PROMPT_ARG" ]]; then
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" exec "$CODEX_BIN" "\${ARGS[@]}" "$PREAMBLE

$PROMPT_ARG"
    else
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" exec "$CODEX_BIN" "\${ARGS[@]}" - < <(printf '%s\\n\\n' "$PREAMBLE"; cat)
    fi
    ;;

  resume)
    THREAD=""
    USE_LAST=0
    CWD=""
    SANDBOX=""
    BOARD_VISIBLE=0
    PRIMARY=""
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
        --board-visible) BOARD_VISIBLE=1; shift ;;
        --primary)
          # 值缺失时留给 require_primary 拦下（退出码 2），不让 set -u 报未定义变量；去空白、转小写用 POSIX 字符类并固定 C locale
          # （macOS 自带的 BSD tr 不认 GNU 的 [:A-Z:] 写法，UTF-8 locale 下遇到非 ASCII 字节还会报 Illegal byte sequence）
          if [[ $# -ge 2 ]]; then
            PRIMARY="$(printf '%s' "$2" | LC_ALL=C tr -d '[:space:]' | LC_ALL=C tr '[:upper:]' '[:lower:]')"
            shift 2
          else
            shift
          fi
          ;;
        --task) TASK="$2"; shift 2 ;;
        --model) MODEL="$2"; shift 2 ;;
        --effort) EFFORT="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done
    require_primary

    if [[ "$BOARD_VISIBLE" -eq 0 ]]; then
      reject_legacy_only "续跑旧会话（resume）" "旧线程不保证还在 Codex 客户端的列表里，缺省方式没法在发送前确认；新任务请用 exec"
    fi
    require_route_match
    need_codex_cli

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
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" exec "$CODEX_BIN" "\${ARGS[@]}" "$PREAMBLE

$PROMPT_ARG"
    else
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" exec "$CODEX_BIN" "\${ARGS[@]}" - < <(printf '%s\\n\\n' "$PREAMBLE"; cat)
    fi
    ;;

  review)
    CWD="$(pwd)"
    # 展开时写成 \${MODE_ARGS[@]+"\${MODE_ARGS[@]}"}：set -u 下 bash 4.4 之前（macOS 自带的 3.2）把空数组当未定义变量，review 不带模式参数时会直接报错
    MODE_ARGS=()
    PROMPT_ARG=""
    BOARD_VISIBLE=0
    PRIMARY=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --cwd) CWD="$2"; shift 2 ;;
        --uncommitted) MODE_ARGS+=(--uncommitted); shift ;;
        --base) MODE_ARGS+=(--base "$2"); shift 2 ;;
        --commit) MODE_ARGS+=(--commit "$2"); shift 2 ;;
        --board-visible) BOARD_VISIBLE=1; shift ;;
        --primary)
          # 值缺失时留给 require_primary 拦下（退出码 2），不让 set -u 报未定义变量；去空白、转小写用 POSIX 字符类并固定 C locale
          # （macOS 自带的 BSD tr 不认 GNU 的 [:A-Z:] 写法，UTF-8 locale 下遇到非 ASCII 字节还会报 Illegal byte sequence）
          if [[ $# -ge 2 ]]; then
            PRIMARY="$(printf '%s' "$2" | LC_ALL=C tr -d '[:space:]' | LC_ALL=C tr '[:upper:]' '[:lower:]')"
            shift 2
          else
            shift
          fi
          ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done
    require_primary

    if [[ "$BOARD_VISIBLE" -eq 0 ]]; then
      reject_legacy_only "codex review" "它走的是普通命令行，不确认 Codex 客户端的线程列表；缺省方式请用 exec --task review --cwd DIR，把评审要求写进任务说明（只读沙箱）"
    fi
    require_route_match
    need_codex_cli

    cd "$CWD"
    if [[ -n "$PROMPT_ARG" ]]; then
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" exec "$CODEX_BIN" review \${MODE_ARGS[@]+"\${MODE_ARGS[@]}"} "$PROMPT_ARG"
    elif [[ ! -t 0 ]]; then
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" exec "$CODEX_BIN" review \${MODE_ARGS[@]+"\${MODE_ARGS[@]}"} -
    else
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" exec "$CODEX_BIN" review \${MODE_ARGS[@]+"\${MODE_ARGS[@]}"}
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
 * 缺省（client-required）用 Node 运行同目录的统一派发入口 native-dispatch-cli.mjs；显式 -BoardVisible 才是旧的 codex exec 方式。
 * 以 UTF-8 BOM 开头：Windows PowerShell 5.1 靠它才按 UTF-8 读脚本。经 powershell -File 调用时宿主不接受单独的 - 参数，
 * 所以 PROMPT 省略即从标准输入读取（与 bash 版 PROMPT|- 的语义一致）。
 */
function codexDispatchPs1(memoryDir) {
  return `\uFEFF# Agent Board 生成的 Codex 派发脚本（Windows PowerShell 5.1 及以上）：与同目录的 codex-dispatch.sh 同一套子命令与参数，
# 缺省（client-required）走同目录的统一派发入口 native-dispatch-cli.mjs（用 Node 运行，发任务前先在 Codex 桌面端的会话目录里确认线程已收录）；
# 显式 --board-visible 才是旧的 codex exec 方式。取值优先级：命令行 > 环境变量 > dispatch-plan.json 的任务路由 > 同目录 dispatch-models.json（旧版）> Codex 自身默认。
# 不依赖 python3：JSON 一律用 ConvertFrom-Json 解析。调用方式：powershell -NoProfile -ExecutionPolicy Bypass -File codex-dispatch.ps1 <子命令> [参数]
$ErrorActionPreference = 'Stop'
# 原生命令的输出按 UTF-8 解码后再输出（Windows PowerShell 5.1 默认按控制台代码页解码）
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# Node 的位置随机器不同：AGENT_BOARD_NODE → PATH 上的 node（缺省方式用 Node 运行统一派发入口）
$nodeBin = $env:AGENT_BOARD_NODE
if (-not $nodeBin -or -not (Test-Path -LiteralPath $nodeBin -PathType Leaf)) {
  $nodeBin = $null
  $onPathNode = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPathNode -and $onPathNode.Source) { $nodeBin = $onPathNode.Source }
}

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
# 显式兼容方式（--board-visible）直接起 codex 命令行：先确认找得到。缺省方式不在这里拦：统一入口自己定位 Codex，找不到按阻断（退出码 6）如实报告
function Assert-CodexCli {
  if (-not $codexBin) {
    [Console]::Error.WriteLine('Error: Codex CLI not found (looked in CODEX_BIN, on PATH, in the npm global dir and in the WinGet Links dir); set CODEX_BIN to override')
    exit 1
  }
}
$aiMemoryDir = '${memoryDir.replace(/'/g, "''")}'

# 分工路由 dispatch-plan.json 先找脚本同目录（装在 Codex / ZCode 技能目录时，每个派发脚本各带一份），没有再找往上三级的插件根
# （scripts → delegate-to-codex → skills；装在 Antigravity 插件目录时在共享记忆插件的根下）。缺省方式把它指给统一派发入口（--plan-file）
$scriptDir = $PSScriptRoot
$pluginRoot = $null
try { $pluginRoot = (Resolve-Path -LiteralPath (Join-Path $scriptDir '..\\..\\..')).Path } catch {}
$planFile = Join-Path $scriptDir 'dispatch-plan.json'
if (-not (Test-Path -LiteralPath $planFile -PathType Leaf) -and $pluginRoot -and (Test-Path -LiteralPath (Join-Path $pluginRoot 'dispatch-plan.json') -PathType Leaf)) {
  $planFile = Join-Path $pluginRoot 'dispatch-plan.json'
}
# 旧版偏好文件（与脚本同目录）：dispatch-plan.json 里没有对应任务时才轮到它
$prefFile = Join-Path $scriptDir 'dispatch-models.json'

function Read-JsonSafe([string]$file) {
  if (-not $file -or -not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
  try { return (Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

# 分工路由里记的主 Agent：只在显式 -BoardVisible 的旧方式里用来核对入口身份（路由读不到或没选时记为 unknown）。缺省方式不用它：
# 统一入口自己从同一个路由文件里读主 Agent，并给 app-server 子进程带上标记。调用方通过 --primary 固定自己的身份（各子命令解析后记在
# $entryPrimary），不从路由里读、不由任务说明自报——同一个技能包可以由不同的主 Agent 读取，身份只能由调用方自己声明。
# 先把当前会话带进来的标记值记下来：后面的防循环检查看的是带进来的值；标记只在启动旧方式的子进程前后临时设进 $env:（启动完立刻恢复），
# 不在这里设——统一入口要靠干净的环境核对调用方确实是主 Agent
$planPrimary = 'unknown'
$planForSource = $null
if (Test-Path -LiteralPath $planFile -PathType Leaf) {
  try { $planForSource = Get-Content -LiteralPath $planFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $planForSource = $null }
}
if ($planForSource -and $planForSource.primaryAgent) { $planPrimary = [string]$planForSource.primaryAgent }
$entryPrimary = ''
$dispatchedInbound = $env:AGENT_BOARD_DISPATCHED
$dispatchDepth = 0
[void][int]::TryParse([string]$env:AGENT_BOARD_DISPATCH_DEPTH, [ref]$dispatchDepth)
$dispatchDepth = $dispatchDepth + 1
# 被派发的会话只做执行者：任务说明前自动加这段前言。单行的任务说明用空格接上（经 npm 装出来的 .cmd 包装会让多行参数被截断），多行的空一行
$preamble = '【被派发的执行任务】这个会话由主 Agent 通过 Agent Board 派发，你只是执行者：只完成下面的任务并给出结果，不要再把任务派发给其它 Agent，也不要使用任何 delegate-to-* 派发技能。'
function Add-Preamble([string]$promptText) {
  $separator = if ($promptText.Contains([string][char]10)) { [string][char]10 + [char]10 } else { ' ' }
  return $preamble + $separator + $promptText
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
# 此时空的 model / effort 是明确配置的「不指定」，不再回落旧版偏好。tasks 只记手动调配过的条目，没有时看 effective（四步实际分工，
# 含默认推荐）。没给 --task、文件缺失、解析失败或任务没派给 codex 时返回 $null。
function Get-PlanPick([string]$task) {
  if (-not $task) { return $null }
  $plan = Read-JsonSafe $planFile
  if (-not $plan) { return $null }
  $entry = $plan.tasks.$task
  if (-not $entry) { $entry = $plan.effective.$task }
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

# 在旧方式（codex exec / codex review）的子进程里带上防循环标记：设进环境、启动完立刻恢复。block 是启动它的脚本块；
# 它的输出照常流向本脚本的输出（不在这里截留），退出码记在 $script:legacyCode 里由调用处读（不作为函数返回值，免得混进输出）
$script:legacyCode = 1
function Invoke-Legacy([scriptblock]$block) {
  $savedDispatched = $env:AGENT_BOARD_DISPATCHED
  $savedDepth = $env:AGENT_BOARD_DISPATCH_DEPTH
  $env:AGENT_BOARD_DISPATCHED = $script:entryPrimary
  $env:AGENT_BOARD_DISPATCH_DEPTH = [string]$dispatchDepth
  $script:legacyCode = 1
  try {
    & $block
    $script:legacyCode = $LASTEXITCODE
  } finally {
    $env:AGENT_BOARD_DISPATCHED = $savedDispatched
    $env:AGENT_BOARD_DISPATCH_DEPTH = $savedDepth
  }
}

# 启动 codex 并传入任务说明。Windows 上任务说明不走命令行参数，而是按 UTF-8 写进标准输入、让 codex 自己读（参数位置传 -）：
# CODEX_BIN 是 .cmd / .bat 包装（npm 全局安装的 codex.cmd 就是）时，参数要经过 cmd.exe 重新解析——参数里的换行会被截断
# （多行的任务说明只剩下第一行）、%变量% 会被展开；而且命令行有约 32K 字符的上限。标准输入没有这些问题。
function Invoke-Codex([string[]]$codexArgs, [string]$promptText) {
  if (-not $promptText) { & $codexBin @codexArgs '-' }
  else {
    # 字符串写进原生命令的标准输入时按 $OutputEncoding 编码：UTF-8、不带 BOM
    $previousEncoding = $OutputEncoding
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    try { $promptText | & $codexBin @codexArgs '-' } finally { $OutputEncoding = $previousEncoding }
  }
}

# 显式 --board-visible 才支持的子命令 / 选项在缺省方式下的统一说法
function Reject-LegacyOnly([string]$what, [string]$why) {
  [Console]::Error.WriteLine('Error: ' + $what + ' 只在显式 --board-visible 的 codex exec 方式下支持：' + $why)
  exit 1
}

# 入口身份：调用方通过 --primary 固定自己的身份（按当前客户端填写），脚本原样透传给统一入口，由入口与分工路由核对。
# 不从路由里读、不由任务说明自报：同一个技能包可以由不同的主 Agent 读取，身份只能由调用方自己声明。缺失或不在注册表里 → 参数错误（退出码 2），什么都不启动
function Assert-Primary([string]$primary) {
  if (@('codex', 'zcode', 'gemini', 'antigravity') -notcontains $primary) {
    [Console]::Error.WriteLine('Error: 缺少 --primary：调用入口必须由调用方明确给出自己的身份（可用：codex | zcode | gemini | antigravity，按当前客户端填写），再与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权')
    Show-Usage | ForEach-Object { [Console]::Error.WriteLine($_) }
    exit 2
  }
}

# 显式兼容方式（-BoardVisible）不经过统一入口：在这里核对入口身份与路由里的主 Agent 一致（不一致 / 路由读不到 / 没选 → 阻断，任务不发出）
function Assert-RouteMatch([string]$primary) {
  if ($primary -ne $planPrimary) {
    [Console]::Error.WriteLine('Error: 入口身份 --primary ' + $primary + ' 与分工路由里的主 Agent（' + $planPrimary + '）不一致：只有主 Agent 能发起派发，任务没有发出（阻断，不回退）。在 Agent Board「记忆配置 → 2. 选择主 Agent」里核对后重试；这是本机的编排约定，不是操作系统级鉴权')
    exit 6
  }
}

function Show-Usage {
$usage = @'
Usage:
  codex-dispatch.ps1 exec --primary <codex|zcode|gemini|antigravity> [--cwd DIR] [--write] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.ps1 list-threads [KEYWORD] [LIMIT]
  显式兼容模式（旧的 codex exec 命令行，不确认 Codex 客户端的线程列表）：加 --board-visible
  codex-dispatch.ps1 exec --primary <codex|zcode|gemini|antigravity> --board-visible [--cwd DIR] [--write] [--sandbox MODE] [--worktree] [--ephemeral] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.ps1 resume --primary <codex|zcode|gemini|antigravity> (--thread ID_OR_NAME | --last) --board-visible [--cwd DIR] [--write] [--task implement|debug|review] [--model MODEL] [--effort LEVEL] [--out FILE] [PROMPT|-]
  codex-dispatch.ps1 review --primary <codex|zcode|gemini|antigravity> --board-visible --cwd DIR [--uncommitted | --base BRANCH | --commit SHA] [PROMPT|-]

--primary（必填）：调用方固定自己的身份，按当前客户端填写（从 Codex 里调用填 codex，从 ZCode 里填 zcode，从 Gemini 里填 gemini，
  从 Antigravity 里填 antigravity）。脚本把它透传给统一入口，入口再与分工路由核对——只有路由里的主 Agent 能发起派发。
  缺失或不合法 → 参数错误（退出码 2），什么都不启动。这是本机的编排约定，不是操作系统级鉴权。

缺省（client-required）：exec 走 Codex 自带的 app-server 协议建原生线程，发任务之前先在 Codex 桌面端的会话目录里确认线程已收录；
确认不了就阻断（退出码 6），任务不发出，也不回退到 codex exec——codex exec 建的线程不保证出现在 Codex 客户端的列表里。
续跑旧会话（resume）、codex review、--worktree、--ephemeral 与自定义 --sandbox 只在 --board-visible 下支持。
退出码：0 成功 · 1 任务已发出但失败或脚本错误 · 2 参数错误 · 6 阻断（未发出，不回退）· 130 被中断

模型与推理强度的取值优先级：--model / --effort > CODEX_DISPATCH_MODEL / CODEX_DISPATCH_EFFORT >
dispatch-plan.json 里对应 --task 的路由（agent 为 codex 时）> 同目录 dispatch-models.json（旧版）> Codex 自身默认。
PROMPT 省略时从标准输入读取。经 powershell -File 调用时省略即可，不要写 -（宿主不接受单独的 - 参数）。
防循环派发：只有主 Agent 发起派发，且只派一层。被派发出去的会话带着 AGENT_BOARD_DISPATCHED，从这类会话里再调用本脚本会被拒绝（list-threads 除外）。
'@
  Write-Output $usage
}

if ($args.Count -lt 1) { Show-Usage; exit 1 }
$subcmd = [string]$args[0]
$rest = @($args | Select-Object -Skip 1)

# 防循环派发：当前会话本身就是被派发来的执行者时，不许再派发；list-threads 是只读查询，不受限制
if ($dispatchedInbound -and $subcmd -ne 'list-threads') {
  [Console]::Error.WriteLine("Error: 当前会话本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=$dispatchedInbound），不允许再派发——这是为了防止 Agent 之间循环派发；请自己完成这个任务")
  exit 1
}

# 统一派发入口（与脚本同目录；技能包整包安装时连同它依赖的统一核心模块一起装）
$entry = Join-Path $scriptDir 'native-dispatch-cli.mjs'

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
    $sandboxSet = $false
    $worktree = $false
    $ephemeral = $false
    $boardVisible = $false
    $primary = ''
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
        '--sandbox' { $sandbox = [string]$rest[1]; $sandboxSet = $true; $rest = @($rest | Select-Object -Skip 2) }
        '--worktree' { $worktree = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--ephemeral' { $ephemeral = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--board-visible' { $boardVisible = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--primary' { $primary = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--task' { $task = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--model' { $model = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--effort' { $effort = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--out' { $outFile = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '-h' { Show-Usage; exit 0 }
        '--help' { Show-Usage; exit 0 }
        default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
      }
    }
    # 入口身份缺失 / 不合法：在读任务说明、起任何进程之前就拦下（退出码 2）
    $entryPrimary = $primary.Trim().ToLowerInvariant()
    Assert-Primary $entryPrimary
    $resolved = Resolve-ModelAndEffort $task $model $effort

    if (-not $boardVisible) {
      # 缺省（client-required）：整条路都走统一派发入口（统一核心 + Codex 原生适配器）。模型按上面的取值优先级解析后交给入口；
      # 发任务之前先在 Codex 桌面端的会话目录里确认线程已收录，确认不了就阻断（退出码 6），任务不发出，也不回退到 codex exec。与 bash 版同一套规则
      if ($worktree) { Reject-LegacyOnly '--worktree' 'worktree 里的线程不保证进入 Codex 客户端的列表，缺省方式没法在发送前确认' }
      if ($ephemeral) { Reject-LegacyOnly '--ephemeral' '临时线程不会进入 Codex 客户端的列表，缺省方式没法在发送前确认' }
      if ($sandboxSet -and $sandbox -ne 'read-only' -and $sandbox -ne 'workspace-write') { Reject-LegacyOnly '自定义 --sandbox' '缺省方式的线程只有只读沙箱与 workspace-write 两种，别的沙箱不保证符合只读 / 可写的约定' }
      if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
        [Console]::Error.WriteLine('Error: 没找到统一派发入口 ' + $entry + '：缺省方式发任务之前要靠它在 Codex 桌面端的会话目录里确认线程已收录，没有它就发不出去（阻断，不回退）。在 Agent Board「6. 安装技能包」里覆盖重装后可用')
        exit 6
      }
      if (-not $nodeBin) {
        [Console]::Error.WriteLine('Error: Node binary not found (looked in AGENT_BOARD_NODE and on PATH); 缺省方式要靠 Node 运行统一派发入口，任务没有发出（阻断，不回退）；set AGENT_BOARD_NODE to override')
        exit 6
      }
      if ($sandbox -ne 'read-only') {
        [Console]::Error.WriteLine('Notice: 缺省方式的可写线程只开放工作区这一个目录（' + $cwd + '）：共享记忆目录等别处不可写，需要写时请显式 --board-visible')
      }
      $promptText = Add-Preamble (Read-Prompt $promptArg)
      # 任务说明只经临时文件传给入口（UTF-8、无 BOM；再由入口经协议的标准输入传给 Codex），不进任何进程的命令行参数
      $promptFile = [System.IO.Path]::GetTempFileName()
      [System.IO.File]::WriteAllText($promptFile, $promptText, [System.Text.UTF8Encoding]::new($false))
      $taskType = if ($task) { $task } else { 'implement' }
      $entryArgs = @($entry, 'dispatch', '--target', 'codex', '--primary', $entryPrimary, '--task', $taskType, '--workspace', $cwd, '--plan-file', $planFile, '--prompt-file', $promptFile, '--visibility', 'client-required')
      if ($resolved.model) { $entryArgs += @('--model', $resolved.model) }
      if ($resolved.effort) { $entryArgs += @('--effort', $resolved.effort) }
      if ($sandbox -ne 'read-only') { $entryArgs += '--write' }
      # 入口按 CODEX_BIN 找 Codex 命令行：把脚本已经定位到的那个传给它
      $env:CODEX_BIN = $codexBin
      # 入口会把会话与阻断原因写到标准错误：原生命令的标准错误在 Stop 档下被重定向时会当成终止性错误，这一段先放宽
      $savedPreference = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      $entryCode = 1
      try {
        if ($outFile) {
          $outDir = Split-Path -Parent $outFile
          if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
          # 与 bash 版的 tee 一样：标准输出既打印又写进 --out 指定的文件（UTF-8、无 BOM、LF 换行），标准错误不进文件
          $captured = $null
          & $nodeBin @entryArgs | Tee-Object -Variable captured
          $entryCode = $LASTEXITCODE
          $lines = @()
          if ($null -ne $captured) { $lines = @($captured | ForEach-Object { [string]$_ }) }
          $text = ''
          if ($lines.Count -gt 0) { $text = ($lines -join [string][char]10) + [char]10 }
          [System.IO.File]::WriteAllText($outFile, $text, [System.Text.UTF8Encoding]::new($false))
        } else {
          & $nodeBin @entryArgs
          $entryCode = $LASTEXITCODE
        }
      } finally {
        $ErrorActionPreference = $savedPreference
        Remove-Item -LiteralPath $promptFile -Force -ErrorAction SilentlyContinue
      }
      # 入口的退出码原样往外传（0 成功 · 1 已发出但失败 · 2 参数错误 · 6 阻断 · 130 被中断）：任何情况都不回退
      exit $entryCode
    }

    # 显式兼容方式（--board-visible）：旧的 codex exec 方式，不确认客户端列表。不经过统一入口，入口身份与路由的核对在这里做
    Assert-RouteMatch $entryPrimary
    Assert-CodexCli
    $codexArgs = @('exec', '-C', $cwd, '-s', $sandbox)
    if ($sandbox -ne 'read-only' -and (Test-Path -LiteralPath $aiMemoryDir -PathType Container)) { $codexArgs += @('--add-dir', $aiMemoryDir) }
    if ($worktree) { $codexArgs += '--worktree' }
    if ($ephemeral) { $codexArgs += '--ephemeral' }
    if ($resolved.model) { $codexArgs += @('-m', $resolved.model) }
    if ($resolved.effort) { $codexArgs += @('-c', ('model_reasoning_effort=' + $resolved.effort)) }
    if ($outFile) { $codexArgs += @('-o', $outFile) }
    if (-not (Test-InsideGitWorkTree $cwd)) { $codexArgs += '--skip-git-repo-check' }
    # 任务说明：给了参数就用它；没给且标准输入有内容就读进来（按 UTF-8 解码）；两者都没有时交给 codex 自己读标准输入。
    # 任务说明前加上前言（被派发的会话只做执行者，不要再派发）
    if ($promptArg) {
      $promptText = Add-Preamble $promptArg
    } elseif ([Console]::IsInputRedirected) {
      $stdinText = Read-Prompt '-'
      $promptText = if ($stdinText.Trim()) { Add-Preamble $stdinText } else { '' }
    } else {
      $promptText = ''
    }
    # 防循环标记只传给 codex exec 启动的这个子进程（设进环境、启动完立刻恢复）
    Invoke-Legacy { Invoke-Codex $codexArgs $promptText }
    exit $script:legacyCode
  }

  'resume' {
    $thread = ''
    $useLast = $false
    $cwd = ''
    $sandbox = ''
    $boardVisible = $false
    $primary = ''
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
        '--board-visible' { $boardVisible = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--primary' { $primary = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--task' { $task = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--model' { $model = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--effort' { $effort = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--out' { $outFile = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '-h' { Show-Usage; exit 0 }
        '--help' { Show-Usage; exit 0 }
        default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
      }
    }
    $entryPrimary = $primary.Trim().ToLowerInvariant()
    Assert-Primary $entryPrimary
    if (-not $boardVisible) {
      Reject-LegacyOnly '续跑旧会话（resume）' '旧线程不保证还在 Codex 客户端的列表里，缺省方式没法在发送前确认；新任务请用 exec'
    }
    Assert-RouteMatch $entryPrimary
    Assert-CodexCli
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
    if ($promptArg) {
      $promptText = Add-Preamble $promptArg
    } elseif ([Console]::IsInputRedirected) {
      $stdinText = Read-Prompt '-'
      $promptText = if ($stdinText.Trim()) { Add-Preamble $stdinText } else { '' }
    } else {
      $promptText = ''
    }
    Invoke-Legacy { Invoke-Codex $codexArgs $promptText }
    exit $script:legacyCode
  }

  'review' {
    $cwd = (Get-Location).Path
    $modeArgs = @()
    $promptArg = ''
    $boardVisible = $false
    $primary = ''
    while ($rest.Count -gt 0) {
      switch ([string]$rest[0]) {
        '--cwd' { $cwd = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '--uncommitted' { $modeArgs += '--uncommitted'; $rest = @($rest | Select-Object -Skip 1) }
        '--base' { $modeArgs += @('--base', [string]$rest[1]); $rest = @($rest | Select-Object -Skip 2) }
        '--commit' { $modeArgs += @('--commit', [string]$rest[1]); $rest = @($rest | Select-Object -Skip 2) }
        '--board-visible' { $boardVisible = $true; $rest = @($rest | Select-Object -Skip 1) }
        '--primary' { $primary = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
        '-h' { Show-Usage; exit 0 }
        '--help' { Show-Usage; exit 0 }
        default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
      }
    }
    $entryPrimary = $primary.Trim().ToLowerInvariant()
    Assert-Primary $entryPrimary
    if (-not $boardVisible) {
      Reject-LegacyOnly 'codex review' '它走的是普通命令行，不确认 Codex 客户端的线程列表；缺省方式请用 exec --task review --cwd DIR，把评审要求写进任务说明（只读沙箱）'
    }
    Assert-RouteMatch $entryPrimary
    Assert-CodexCli
    Set-Location -LiteralPath $cwd
    # 没给提示词且标准输入不是终端时，让 codex 从标准输入读；给了提示词也经标准输入传进去（原因见 Invoke-Codex）
    if ($promptArg) {
      Invoke-Legacy { Invoke-Codex (@('review') + $modeArgs) $promptArg }
    } elseif ([Console]::IsInputRedirected) {
      Invoke-Legacy { & $codexBin review @modeArgs '-' }
    } else {
      Invoke-Legacy { & $codexBin review @modeArgs }
    }
    exit $script:legacyCode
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

function delegateToZcodeSkillMd(memoryDir, root = 'plugin') {
  const home = SKILL_HOME[root];
  return `---
name: delegate-to-zcode
description: 当你是主 Agent 时，直接通过本机 ZCode CLI（zcode.cjs）将开发、排查或续跑任务派发给智谱 ZCode 执行，无需手动复制粘贴。当用户说“让 ZCode 干”、“派给智谱”、“交给 ZCode”或要求跨工具派活时使用；分工路由（dispatch-plan.json 的 effective）把排查、开发这类任务派给 ZCode、而你是主 Agent 时也使用。
---

# 直接派发任务给本机 ZCode CLI

本机已安装 ZCode 桌面版内置 CLI，复用 \`~/.zcode\` 现有自建中转模型配置与历史会话：
- **ZCode CLI**：macOS 上是 \`ZCode.app\` 内置的 \`zcode.cjs\`（先找 \`/Applications\`，再找 \`~/Applications\`）；Windows 上是安装目录里的 \`resources\\glm\\zcode.cjs\`（默认在 \`%LOCALAPPDATA%\\Programs\\ZCode\` 或 \`%ProgramFiles%\\ZCode\`）。两个平台都可用环境变量 \`AGENT_BOARD_ZCODE_APP\` 指定应用目录（Windows 上指安装根目录，即含 \`resources\\\` 的那一层），用 \`AGENT_BOARD_NODE\` 指定运行它的 Node
- **封装脚本**（两个平台同一套子命令与参数）：macOS / Linux 用 \`${home.script}/delegate-to-zcode/scripts/zcode-dispatch.sh\`；Windows 用同目录的 \`zcode-dispatch.ps1\`，以 \`powershell -NoProfile -ExecutionPolicy Bypass -File\` 调用（不依赖 python3；Windows 上不建软链接，脚本启动前把 \`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE\` 指向应用包内置的提供方模板，用户自己的提供方配置不读也不传）。同目录还有派发助手 \`zcode-dispatch.mjs\` 与它依赖的统一核心模块（缺省方式整条路都走它，用 Node 运行，两个平台同一份；技能包必须整包安装）。装在${home.where}

${dispatchRuleMd('ZCode')}## 缺省方式：原生会话 + 发送前确认（client-required）

- 缺省（不带 \`--board-visible\`）时，脚本走 ZCode 自带的应用协议在 ZCode 桌面端建一个原生会话，**发任务之前**先在 ZCode 桌面端自己的任务索引里按本次会话 ID 精确确认它已收录，确认了才把任务发过去，然后等这一轮结束，把最后一条回复的精简摘要打印到标准输出（\`--out\` 指定的文件里也是它）。被派发的会话会出现在 ZCode 桌面端的任务列表里，用户可以直接在 ZCode 里接着看。
- **确认不了就阻断**（退出码 6）：任务没有发出，脚本不会退回无头命令行——无头命令行建的会话不保证出现在 ZCode 客户端的列表里。任务说明只经临时文件和协议标准输入传递，不进任何进程的命令行参数。
- **退出码**：0 成功 · 1 任务已发出但失败（会话已经跑过，**不要原样再派一遍**，先看会话）· 2 参数错误 · 6 阻断（未发出，不回退）· 130 被中断。遇到 6 时把标准错误里的原因如实告诉用户；需要用户在 ZCode 客户端列表里看到这个任务时，不要改用 \`--board-visible\` 绕过。
- **显式兼容模式 \`--board-visible\`**：旧的无头命令行方式，不确认 ZCode 客户端的任务列表（会话可能不出现在列表里），续跑旧会话（\`resume\`）、\`--max-turns\` 与 \`build\` / \`edit\` / \`guarded\` 模式只在这种模式下支持；要指定模型时同样先走应用协议，只有任务还没发出（退出码 3 / 4 / 5）才退回无头方式。只有用户明确接受「不用出现在 ZCode 客户端列表里」时才用。

## 安全与边界红线（强制）

1. **默认只读**：未获用户明确要求改代码/写文件时，默认使用 \`--mode plan\`（只读分析/规划）。
2. **改代码需明确范围**：需要 ZCode 修改工作区文件或跑构建测试时，使用 \`--write\`（脚本会切到 \`--mode yolo\`：无头 \`--prompt\` 模式没有交互式权限客户端，\`build\` 档会被写文件确认拦住，\`yolo\` 才能真正落盘；只读分析仍是 \`--mode plan\`）。
3. **禁止泄露凭据**：严禁向 ZCode 提示词写入密码、Token 或完整 API Key，也不要让其读取 ZCode 的提供方配置文件。

## 用哪个模型

- **按 \`--task\` 走分工路由**：派发时带 \`--task <implement|debug|review>\`，脚本按分工路由 \`dispatch-plan.json\` 的 \`effective\` 里这个任务的路由，给被派发的会话指定模型与推理强度（就是主 Agent 在 Agent Board「3. 模型与分工」里看到的那个）。ZCode 命令行本身没有指定模型的参数，缺省方式整条路走 ZCode 自带的应用协议（脚本同目录的派发助手 \`zcode-dispatch.mjs\` + 统一核心），建会话时就切到路由里的模型。路由里的模型在 ZCode 里不可选时阻断并说明原因（退出码 6，任务不发出）：请到 Agent Board「记忆配置 → 3. 模型与分工」改路由，或显式 \`--model\` 指定一个可选的模型。
- 临时换模型 / 档位：加 \`--model <模型名>\` 或 \`--effort <档位>\`（也可设环境变量 \`ZCODE_DISPATCH_MODEL\` / \`ZCODE_DISPATCH_EFFORT\`）。路由里没写推理强度、或写的档位这个模型没有时，用这个模型的默认档位。
- 模型名要和 ZCode 里可选的模型名一致（例如 \`glm-5.4\`，或带提供方的全名 \`new-provider/glm-5.4\`）；同一个名字在两个提供方下都有时，取当前默认模型所在的提供方，不会跨提供方猜。
- 续跑旧会话（\`resume\`）只在显式 \`--board-visible\` 下支持（见上节）：\`resume --last\`（续跑最近一次会话）不能指定模型，要指定请用 \`resume --session <ID> --board-visible\`。路由与清单由 Agent Board「记忆配置 → 3. 模型与分工」维护，不要手工改这些文件；同目录的 \`dispatch-models.json\` 是旧版按 Agent 勾选的偏好镜像，本脚本不读它，只作参考。

## 常用派活模式

下面两个例子按「从 Codex 里调用」写成（\`--primary codex\`）；从 Gemini 或 Antigravity 里调用时换成你自己的身份（\`gemini\` / \`antigravity\`）。

\`\`\`bash
cat <<'EOF' | "$HOME/${root === 'plugin' ? '.gemini/config/plugins/shared-memory/skills' : '.agents/skills'}/delegate-to-zcode/scripts/zcode-dispatch.sh" exec \\
  --primary codex \\
  --task debug \\
  --cwd /path/to/repo \\
  --out /tmp/zcode-last-msg.md
请先阅读 ${memoryDir}/MEMORY.md，然后只读分析 ...
EOF
\`\`\`
\nWindows（PowerShell）。提示词含中文时像这样作为参数传入，不要用管道：Windows PowerShell 5.1 往原生命令的管道默认按 ASCII 编码，中文会变成 \`?\`。\n\n\`\`\`powershell\n$prompt = @'\n请先阅读 ${memoryDir}/MEMORY.md，然后只读分析 ...\n'@\npowershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\\${home.scriptWin}\\delegate-to-zcode\\scripts\\zcode-dispatch.ps1" exec \`\n  --primary codex \`\n  --task debug \`\n  --cwd C:\\path\\to\\repo \`\n  --out "$env:TEMP\\zcode-last-msg.md" \`\n  $prompt\n\`\`\``;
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
ZCODE_BUILTIN_PROVIDER_CONFIG="$ZCODE_PROVIDER_DIR/zcode-builtin.json"
ZCODE_ENTRY="$HOME/.zcode/cli/zcode-entry.cjs"

if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "Error: Node binary not found (looked in ~/.local/bin/node and on PATH); set AGENT_BOARD_NODE to override" >&2
  exit 1
fi
if [[ -z "$ZCODE_APP" || ! -f "$ZCODE_CJS" ]]; then
  echo "Error: ZCode desktop app not found (looked in /Applications and ~/Applications); set AGENT_BOARD_ZCODE_APP to override" >&2
  exit 1
fi

# macOS 的应用包模板位于 Resources/config/provider；两个派发入口都需要显式路径。
if [[ -z "\${ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:-}" && -f "$ZCODE_BUILTIN_PROVIDER_CONFIG" ]]; then
  export ZCODE_BUILTIN_PROVIDER_CONFIG_FILE="$ZCODE_BUILTIN_PROVIDER_CONFIG"
fi

# 分工路由里记的主 Agent（只在显式 --board-visible 的旧方式里用来核对入口身份；路由读不到或没选时输出 unknown）。
# 路由文件先找脚本同目录（装在 Codex / ZCode 技能目录时），没有再找往上三级的插件根（装在 Antigravity 插件目录时）
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
PLAN_FILE="$SCRIPT_DIR/dispatch-plan.json"
if [[ ! -f "$PLAN_FILE" && -f "$SCRIPT_DIR/../../../dispatch-plan.json" ]]; then
  PLAN_FILE="$SCRIPT_DIR/../../../dispatch-plan.json"
fi
plan_primary() {
  python3 - "$PLAN_FILE" 2>/dev/null <<'PY' || printf 'unknown'
import json, sys
try:
    data = json.load(open(sys.argv[1])) or {}
    print(str(data.get("primaryAgent") or "unknown"))
except Exception:
    print("unknown")
PY
}

# 入口身份：调用方通过 --primary 固定自己的身份（按当前客户端填写），脚本原样透传给派发助手，由助手与分工路由核对。
# 不从路由里读、不由任务说明自报：同一个技能包可以由不同的主 Agent 读取，身份只能由调用方自己声明。缺失或不在注册表里 → 参数错误，什么都不启动
require_primary() {
  PRIMARY="\${PRIMARY:-}"
  case "$PRIMARY" in
    codex|zcode|gemini|antigravity) ;;
    *)
      echo "Error: 缺少 --primary：调用入口必须由调用方明确给出自己的身份（可用：codex | zcode | gemini | antigravity，按当前客户端填写），再与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权" >&2
      usage >&2
      exit 2
      ;;
  esac
}

# 显式兼容方式（--board-visible）的无头路径不经过派发助手：在这里核对入口身份与路由里的主 Agent 一致（不一致 / 路由读不到 / 没选 → 阻断，任务不发出）
# 报错里的变量一律带花括号：macOS 自带的 bash 3.2 在 UTF-8 locale 下会把紧跟在 $VAR 后面的多字节字符的第一个字节当成变量名的一部分，报 unbound variable
require_route_match() {
  ROUTED_PRIMARY="$(plan_primary)"
  if [[ "$ROUTED_PRIMARY" != "$PRIMARY" ]]; then
    echo "Error: 入口身份 --primary \${PRIMARY} 与分工路由里的主 Agent（\${ROUTED_PRIMARY}）不一致：只有主 Agent 能发起派发，任务没有发出（阻断，不回退）。在 Agent Board「记忆配置 → 2. 选择主 Agent」里核对后重试；这是本机的编排约定，不是操作系统级鉴权" >&2
    exit 6
  fi
}

# 防循环派发：当前会话本身就是被派发来的执行者时，不许再派发；list-sessions 是只读查询，不受限制
if [[ -n "\${AGENT_BOARD_DISPATCHED:-}" && "\${1:-}" != "list-sessions" ]]; then
  echo "Error: 当前会话本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=\${AGENT_BOARD_DISPATCHED}），不允许再派发——这是为了防止 Agent 之间循环派发；请自己完成这个任务" >&2
  exit 1
fi

# 防循环标记（AGENT_BOARD_DISPATCHED / _DEPTH）只在显式 --board-visible 的无头方式启动子进程时才传给被派发的会话（见文件末尾，
# 值是调用方通过 --primary 声明并经 require_route_match 核对过的身份）；缺省的协议路径由派发助手给 app-server 子进程带上。
# 脚本自己不 export：助手要靠干净的环境核对调用方确实是主 Agent，提前 export 会让它把这次调用当成被派发来的会话而拒绝
# 被派发的会话只做执行者：任务说明前自动加这段前言
PREAMBLE="【被派发的执行任务】这个会话由主 Agent 通过 Agent Board 派发，你只是执行者：只完成下面的任务并给出结果，不要再把任务派发给其它 Agent，也不要使用任何 delegate-to-* 派发技能。"

# 入口软链接（无头方式用的 zcode-entry.cjs）：只在 exec / resume 里、入口身份校验通过之后才建——参数错误时不往 ~/.zcode 写任何东西
ensure_entry_link() {
  mkdir -p "$HOME/.zcode/cli"
  # 已经指向应用包里的 zcode.cjs 就不动它：每次派发都重建的话，在只读沙箱里会直接失败
  # （真实测试里 Codex 默认的只读沙箱就是在这里报 Operation not permitted）
  if [[ "$(readlink "$ZCODE_ENTRY" 2>/dev/null || true)" != "$ZCODE_CJS" ]]; then
    if ! ln -sf "$ZCODE_CJS" "$ZCODE_ENTRY" 2>/dev/null; then
      echo "Error: 无法创建入口软链接 \${ZCODE_ENTRY}（多半是在只读沙箱里运行）。被派发的 ZCode 命令行还要联网并写 ~/.zcode：请让主 Agent 申请在沙箱外运行这一条命令，或允许写入 ~/.zcode/cli" >&2
      exit 1
    fi
  fi
  if [[ -d "$ZCODE_PROVIDER_DIR" && ! -e "$HOME/.zcode/cli/provider" ]]; then
    ln -s "$ZCODE_PROVIDER_DIR" "$HOME/.zcode/cli/provider"
  fi
}

usage() {
  cat <<'EOF'
Usage:
  zcode-dispatch.sh exec --primary <codex|zcode|gemini|antigravity> [--cwd DIR] [--write] [--task implement|debug|review] [--model NAME] [--effort LEVEL] [--out FILE] [PROMPT|-]
  zcode-dispatch.sh list-sessions [KEYWORD] [LIMIT]
  显式兼容模式（旧的无头命令行，不确认 ZCode 客户端的任务列表）：加 --board-visible
  zcode-dispatch.sh exec|resume --primary <codex|zcode|gemini|antigravity> (--session ID | --last) --board-visible [--cwd DIR] [--write] [--task implement|debug|review] [--model NAME] [--effort LEVEL] [--max-turns N] [--out FILE] [PROMPT|-]

--primary（必填）：调用方固定自己的身份，按当前客户端填写（从 Codex 里调用填 codex，从 ZCode 里填 zcode，从 Gemini 里填 gemini，
  从 Antigravity 里填 antigravity）。脚本把它透传给派发助手，助手再与分工路由核对——只有路由里的主 Agent 能发起派发。
  缺失或不合法 → 参数错误（退出码 2），什么都不启动。这是本机的编排约定，不是操作系统级鉴权。

缺省（client-required）：走 ZCode 自带的应用协议建原生会话，发任务之前先在 ZCode 桌面端的任务索引里确认会话已收录；确认不了就阻断
（退出码 6），任务不发出，也不回退到无头命令行——无头命令行建的会话不保证出现在 ZCode 客户端的列表里。续跑旧会话、--max-turns
与 build / edit / guarded 模式只在 --board-visible 下支持。
退出码：0 成功 · 1 任务已发出但失败或脚本错误 · 2 参数错误 · 6 阻断（未发出，不回退）· 130 被中断

--task：按分工路由（dispatch-plan.json 的 effective）给这个任务类型的会话指定模型；--model / --effort 临时覆盖。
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
    # 协议路径：只读任务 plan、可写任务 yolo；无头 --prompt 模式同样要 yolo（build 档会被写确认拦住）
    MODE="plan"
    MAX_TURNS=""
    OUT_FILE=""
    SESSION_ID=""
    USE_LAST=0
    BOARD_VISIBLE=0
    PRIMARY=""
    PROMPT_ARG=""
    TASK=""
    MODEL_ARG=""
    EFFORT_ARG=""

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --cwd) CWD="$2"; shift 2 ;;
        --write) MODE="yolo"; shift ;;
        --mode) MODE="$2"; shift 2 ;;
        --max-turns) MAX_TURNS="$2"; shift 2 ;;
        --out) OUT_FILE="$2"; shift 2 ;;
        --session) SESSION_ID="$2"; shift 2 ;;
        --task) TASK="$2"; shift 2 ;;
        --model) MODEL_ARG="$2"; shift 2 ;;
        --effort) EFFORT_ARG="$2"; shift 2 ;;
        --last) USE_LAST=1; shift ;;
        --board-visible) BOARD_VISIBLE=1; shift ;;
        --primary)
          # 值缺失时留给 require_primary 拦下（退出码 2），不让 set -u 报未定义变量；去空白、转小写用 POSIX 字符类并固定 C locale
          # （macOS 自带的 BSD tr 不认 GNU 的 [:A-Z:] 写法，UTF-8 locale 下遇到非 ASCII 字节还会报 Illegal byte sequence）
          if [[ $# -ge 2 ]]; then
            PRIMARY="$(printf '%s' "$2" | LC_ALL=C tr -d '[:space:]' | LC_ALL=C tr '[:upper:]' '[:lower:]')"
            shift 2
          else
            shift
          fi
          ;;
        -h|--help) usage; exit 0 ;;
        *) PROMPT_ARG="$1"; shift ;;
      esac
    done
    # 入口身份缺失 / 不合法：在读任务说明、起任何进程之前就拦下（退出码 2）
    require_primary
    # 显式兼容方式的无头路径不经过派发助手：入口身份与路由的核对在这里做（助手那一路自己核对）
    if [[ "$BOARD_VISIBLE" -eq 1 ]]; then require_route_match; fi
    ensure_entry_link

    # 被派发的会话只做执行者：任务说明前加上前言（参数或标准输入传入的任务说明都适用）
    PROMPT_TEXT="$PREAMBLE

$(read_prompt "$PROMPT_ARG")"

    HELPER="$SCRIPT_DIR/zcode-dispatch.mjs"

    # 缺省（client-required）：整条路都走派发助手（统一核心 + ZCode 原生适配器）。模型由助手按 --model > 环境变量 > 分工路由解析，
    # 都没有就用 ZCode 自己的默认模型；发任务之前先在 ZCode 桌面端的任务索引里确认会话已收录，确认不了就阻断（退出码 6），
    # 任务不发出，也不回退到无头命令行
    if [[ "$BOARD_VISIBLE" -eq 0 ]]; then
      if [[ "$SUBCMD" == "resume" ]]; then
        echo "Error: 续跑旧会话（resume）只在显式 --board-visible 下支持：旧会话不保证还在 ZCode 客户端的任务列表里，缺省方式没法在发送前确认。新任务请用 exec" >&2
        exit 1
      fi
      if [[ -n "$MAX_TURNS" ]]; then
        echo "Error: --max-turns 只在显式 --board-visible 的无头方式下支持" >&2
        exit 1
      fi
      if [[ ! -f "$HELPER" ]]; then
        echo "Error: 没找到派发助手 \${HELPER}：缺省方式发任务之前要靠它在 ZCode 桌面端的任务索引里确认会话已收录，没有它就发不出去（阻断，不回退）。在 Agent Board「6. 安装技能包」里覆盖重装后可用" >&2
        exit 6
      fi
      # 任务说明只经临时文件传给助手（再由助手经协议的标准输入传给 ZCode），不进任何进程的命令行参数
      PROMPT_FILE="$(mktemp "\${TMPDIR:-/tmp}/zcode-dispatch.XXXXXX")"
      printf '%s' "$PROMPT_TEXT" > "$PROMPT_FILE"
      HELPER_ARGS=("$HELPER" "$SUBCMD" --primary "$PRIMARY" --zcode "$ZCODE_CJS" --cwd "$CWD" --mode "$MODE" --plan-file "$PLAN_FILE" --prompt-file "$PROMPT_FILE" --visibility client-required)
      if [[ -n "$TASK" ]]; then HELPER_ARGS+=(--task "$TASK"); fi
      if [[ -n "$MODEL_ARG" ]]; then HELPER_ARGS+=(--model "$MODEL_ARG"); fi
      if [[ -n "$EFFORT_ARG" ]]; then HELPER_ARGS+=(--effort "$EFFORT_ARG"); fi
      set +e
      if [[ -n "$OUT_FILE" ]]; then
        mkdir -p "$(dirname "$OUT_FILE")"
        "$NODE_BIN" "\${HELPER_ARGS[@]}" | tee "$OUT_FILE"
        HELPER_CODE="\${PIPESTATUS[0]}"
      else
        "$NODE_BIN" "\${HELPER_ARGS[@]}"
        HELPER_CODE=$?
      fi
      set -e
      rm -f "$PROMPT_FILE"
      # 助手的退出码原样往外传（0 成功 · 1 已发出但失败 · 2 参数错误 · 6 阻断 · 130 被中断）：任何情况都不回退
      exit "$HELPER_CODE"
    fi

    # 显式兼容模式（--board-visible）：旧的流程，不确认客户端列表。要指定模型时先走助手，助手只在任务还没有发出时才允许退回
    # （退出码 3 / 4 / 5）：那就按下面的无头方式（ZCode 默认模型）再派一次；任务发出后失败（退出码 1 / 130）不退回
    WANT_MODEL=0
    if [[ -n "$MODEL_ARG" || -n "\${ZCODE_DISPATCH_MODEL:-}" || -n "$TASK" ]]; then WANT_MODEL=1; fi
    if [[ "$SUBCMD" == "resume" && "$USE_LAST" -eq 1 ]]; then
      if [[ "$WANT_MODEL" -eq 1 ]]; then echo "Notice: resume --last 不能指定模型，按 ZCode 默认模型续跑；要指定模型请用 --session ID" >&2; fi
      WANT_MODEL=0
    fi
    if [[ -n "$MAX_TURNS" ]]; then
      if [[ "$WANT_MODEL" -eq 1 ]]; then echo "Notice: --max-turns 与指定模型不能同时用，这次不指定模型" >&2; fi
      WANT_MODEL=0
    fi
    if [[ "$WANT_MODEL" -eq 1 && ! -f "$HELPER" ]]; then
      echo "Notice: 没找到派发助手 \${HELPER}（技能包是旧版），按 ZCode 默认模型派发；在 Agent Board「6. 安装技能包」里覆盖重装后可用" >&2
      WANT_MODEL=0
    fi
    if [[ "$WANT_MODEL" -eq 1 ]]; then
      PROMPT_FILE="$(mktemp "\${TMPDIR:-/tmp}/zcode-dispatch.XXXXXX")"
      printf '%s' "$PROMPT_TEXT" > "$PROMPT_FILE"
      HELPER_ARGS=("$HELPER" "$SUBCMD" --primary "$PRIMARY" --zcode "$ZCODE_CJS" --cwd "$CWD" --mode "$MODE" --plan-file "$PLAN_FILE" --prompt-file "$PROMPT_FILE" --visibility board-visible)
      if [[ -n "$TASK" ]]; then HELPER_ARGS+=(--task "$TASK"); fi
      if [[ -n "$MODEL_ARG" ]]; then HELPER_ARGS+=(--model "$MODEL_ARG"); fi
      if [[ -n "$EFFORT_ARG" ]]; then HELPER_ARGS+=(--effort "$EFFORT_ARG"); fi
      if [[ -n "$SESSION_ID" ]]; then HELPER_ARGS+=(--session "$SESSION_ID"); fi
      set +e
      if [[ -n "$OUT_FILE" ]]; then
        mkdir -p "$(dirname "$OUT_FILE")"
        "$NODE_BIN" "\${HELPER_ARGS[@]}" | tee "$OUT_FILE"
        HELPER_CODE="\${PIPESTATUS[0]}"
      else
        "$NODE_BIN" "\${HELPER_ARGS[@]}"
        HELPER_CODE=$?
      fi
      set -e
      rm -f "$PROMPT_FILE"
      case "$HELPER_CODE" in
        0) exit 0 ;;
        3|4|5) echo "Notice: 没能按分工路由指定模型（见上面的说明），改用 ZCode 自己的默认模型派发" >&2 ;;
        *) exit "$HELPER_CODE" ;;
      esac
    fi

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

    # 防循环标记只传给无头方式启动的这个子进程：被派发的会话据此认出自己是被谁派来的，派发脚本据此拒绝再派发
    if [[ -n "$OUT_FILE" ]]; then
      mkdir -p "$(dirname "$OUT_FILE")"
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" "$NODE_BIN" "\${ARGS[@]}" | tee "$OUT_FILE"
    else
      AGENT_BOARD_DISPATCHED="$PRIMARY" AGENT_BOARD_DISPATCH_DEPTH="$(( \${AGENT_BOARD_DISPATCH_DEPTH:-0} + 1 ))" "$NODE_BIN" "\${ARGS[@]}"
    fi
    ;;

  -h|--help)
    usage
    exit 0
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

# 路由文件先找脚本同目录（装在 Codex / ZCode 技能目录时），没有再找往上三级的插件根（装在 Antigravity 插件目录时）；用途见下一段注释
$scriptDir = $PSScriptRoot
$pluginRoot = $null
try { $pluginRoot = (Resolve-Path -LiteralPath (Join-Path $scriptDir '..\\..\\..')).Path } catch {}
$planFile = Join-Path $scriptDir 'dispatch-plan.json'
if (-not (Test-Path -LiteralPath $planFile -PathType Leaf) -and $pluginRoot -and (Test-Path -LiteralPath (Join-Path $pluginRoot 'dispatch-plan.json') -PathType Leaf)) {
  $planFile = Join-Path $pluginRoot 'dispatch-plan.json'
}
# 分工路由里记的主 Agent：只在显式 -BoardVisible 的旧方式里用来核对入口身份（路由读不到或没选时记为 unknown）。调用方通过 --primary
# 固定自己的身份（Invoke-Zcode 解析后记在 $entryPrimary），不从路由里读、不由任务说明自报——同一个技能包可以由不同的主 Agent 读取，
# 身份只能由调用方自己声明。缺省方式由派发助手自己与路由核对
$planPrimary = 'unknown'
$planForSource = $null
if (Test-Path -LiteralPath $planFile -PathType Leaf) {
  try { $planForSource = Get-Content -LiteralPath $planFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $planForSource = $null }
}
if ($planForSource -and $planForSource.primaryAgent) { $planPrimary = [string]$planForSource.primaryAgent }
# 防循环标记（AGENT_BOARD_DISPATCHED / _DEPTH）只在显式 -BoardVisible 的无头方式启动子进程时才传给被派发的会话（设进环境、启动完立刻恢复，
# 值是调用方通过 --primary 声明并经 Assert-RouteMatch 核对过的身份）；缺省的协议路径由派发助手给 app-server 子进程带上。脚本自己不提前设 $env:：
# 助手要靠干净的环境核对调用方确实是主 Agent。先把当前会话带进来的标记值记下来，后面的防循环检查看的是带进来的值
$dispatchedInbound = $env:AGENT_BOARD_DISPATCHED
$dispatchDepth = 0
[void][int]::TryParse([string]$env:AGENT_BOARD_DISPATCH_DEPTH, [ref]$dispatchDepth)
$dispatchDepth = $dispatchDepth + 1
# 被派发的会话只做执行者：任务说明前自动加这段前言。单行的任务说明用空格接上（经 npm 装出来的 .cmd 包装会让多行参数被截断），多行的空一行
$preamble = '【被派发的执行任务】这个会话由主 Agent 通过 Agent Board 派发，你只是执行者：只完成下面的任务并给出结果，不要再把任务派发给其它 Agent，也不要使用任何 delegate-to-* 派发技能。'
function Add-Preamble([string]$promptText) {
  $separator = if ($promptText.Contains([string][char]10)) { [string][char]10 + [char]10 } else { ' ' }
  return $preamble + $separator + $promptText
}

function Show-Usage {
$usage = @'
Usage:
  zcode-dispatch.ps1 exec --primary <codex|zcode|gemini|antigravity> [--cwd DIR] [--write] [--task implement|debug|review] [--model NAME] [--effort LEVEL] [--out FILE] [PROMPT|-]
  zcode-dispatch.ps1 list-sessions [KEYWORD] [LIMIT]
  显式兼容模式（旧的无头命令行，不确认 ZCode 客户端的任务列表）：加 --board-visible
  zcode-dispatch.ps1 exec|resume --primary <codex|zcode|gemini|antigravity> (--session ID | --last) --board-visible [--cwd DIR] [--write] [--task implement|debug|review] [--model NAME] [--effort LEVEL] [--max-turns N] [--out FILE] [PROMPT|-]

--primary（必填）：调用方固定自己的身份，按当前客户端填写（从 Codex 里调用填 codex，从 ZCode 里填 zcode，从 Gemini 里填 gemini，
  从 Antigravity 里填 antigravity）。脚本把它透传给派发助手，助手再与分工路由核对——只有路由里的主 Agent 能发起派发。
  缺失或不合法 → 参数错误（退出码 2），什么都不启动。这是本机的编排约定，不是操作系统级鉴权。

缺省（client-required）：走 ZCode 自带的应用协议建原生会话，发任务之前先在 ZCode 桌面端的任务索引里确认会话已收录；确认不了就阻断
（退出码 6），任务不发出，也不回退到无头命令行——无头命令行建的会话不保证出现在 ZCode 客户端的列表里。续跑旧会话、--max-turns
与 build / edit / guarded 模式只在 --board-visible 下支持。
退出码：0 成功 · 1 任务已发出但失败或脚本错误 · 2 参数错误 · 6 阻断（未发出，不回退）· 130 被中断

--task：按分工路由（dispatch-plan.json 的 effective）给这个任务类型的会话指定模型；--model / --effort 临时覆盖。
PROMPT 省略时从标准输入读取。经 powershell -File 调用时省略即可，不要写 -（宿主不接受单独的 - 参数）。
防循环派发：只有主 Agent 发起派发，且只派一层。被派发出去的会话带着 AGENT_BOARD_DISPATCHED，从这类会话里再调用本脚本会被拒绝（list-sessions 除外）。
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

# 入口身份：调用方通过 --primary 固定自己的身份（按当前客户端填写），脚本原样透传给派发助手，由助手与分工路由核对。
# 不从路由里读、不由任务说明自报：同一个技能包可以由不同的主 Agent 读取，身份只能由调用方自己声明。缺失或不在注册表里 → 参数错误（退出码 2），什么都不启动
function Assert-Primary([string]$primary) {
  if (@('codex', 'zcode', 'gemini', 'antigravity') -notcontains $primary) {
    [Console]::Error.WriteLine('Error: 缺少 --primary：调用入口必须由调用方明确给出自己的身份（可用：codex | zcode | gemini | antigravity，按当前客户端填写），再与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权')
    Show-Usage | ForEach-Object { [Console]::Error.WriteLine($_) }
    exit 2
  }
}

# 显式兼容方式（-BoardVisible）的无头路径不经过派发助手：在这里核对入口身份与路由里的主 Agent 一致（不一致 / 路由读不到 / 没选 → 阻断，任务不发出）
function Assert-RouteMatch([string]$primary) {
  if ($primary -ne $planPrimary) {
    [Console]::Error.WriteLine('Error: 入口身份 --primary ' + $primary + ' 与分工路由里的主 Agent（' + $planPrimary + '）不一致：只有主 Agent 能发起派发，任务没有发出（阻断，不回退）。在 Agent Board「记忆配置 → 2. 选择主 Agent」里核对后重试；这是本机的编排约定，不是操作系统级鉴权')
    exit 6
  }
}

function Invoke-Zcode([string]$subcmd, [object[]]$rest) {
  $cwd = (Get-Location).Path
  # 协议路径：只读任务 plan、可写任务 yolo；无头 --prompt 模式同样要 yolo（build 档会被写确认拦住）
  $mode = 'plan'
  $maxTurns = ''
  $outFile = ''
  $sessionId = ''
  $useLast = $false
  $boardVisible = $false
  $primary = ''
  $promptArg = ''
  $task = ''
  $modelArg = ''
  $effortArg = ''
  while ($rest.Count -gt 0) {
    switch ([string]$rest[0]) {
      '--cwd' { $cwd = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--write' { $mode = 'yolo'; $rest = @($rest | Select-Object -Skip 1) }
      '--mode' { $mode = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--max-turns' { $maxTurns = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--out' { $outFile = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--session' { $sessionId = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--task' { $task = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--model' { $modelArg = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--effort' { $effortArg = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '--last' { $useLast = $true; $rest = @($rest | Select-Object -Skip 1) }
      '--board-visible' { $boardVisible = $true; $rest = @($rest | Select-Object -Skip 1) }
      '--primary' { $primary = [string]$rest[1]; $rest = @($rest | Select-Object -Skip 2) }
      '-h' { Show-Usage; exit 0 }
      '--help' { Show-Usage; exit 0 }
      default { $promptArg = [string]$rest[0]; $rest = @($rest | Select-Object -Skip 1) }
    }
  }
  # 入口身份缺失 / 不合法：在读任务说明、起任何进程之前就拦下（退出码 2）。显式兼容方式的无头路径不经过派发助手：入口身份与路由的核对在这里做
  $entryPrimary = $primary.Trim().ToLowerInvariant()
  Assert-Primary $entryPrimary
  if ($boardVisible) { Assert-RouteMatch $entryPrimary }
  $promptText = Add-Preamble (Read-Prompt $promptArg)
  $helper = Join-Path $scriptDir 'zcode-dispatch.mjs'

  if (-not $boardVisible) {
    # 缺省（client-required）：整条路都走派发助手（统一核心 + ZCode 原生适配器）。模型由助手按 --model > 环境变量 > 分工路由解析，
    # 都没有就用 ZCode 自己的默认模型；发任务之前先在 ZCode 桌面端的任务索引里确认会话已收录，确认不了就阻断（退出码 6），
    # 任务不发出，也不回退到无头命令行。与 bash 版同一套规则
    if ($subcmd -eq 'resume') {
      [Console]::Error.WriteLine('Error: 续跑旧会话（resume）只在显式 --board-visible 下支持：旧会话不保证还在 ZCode 客户端的任务列表里，缺省方式没法在发送前确认。新任务请用 exec')
      exit 1
    }
    if ($maxTurns) {
      [Console]::Error.WriteLine('Error: --max-turns 只在显式 --board-visible 的无头方式下支持')
      exit 1
    }
    if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
      [Console]::Error.WriteLine('Error: 没找到派发助手 ' + $helper + '：缺省方式发任务之前要靠它在 ZCode 桌面端的任务索引里确认会话已收录，没有它就发不出去（阻断，不回退）。在 Agent Board「6. 安装技能包」里覆盖重装后可用')
      exit 6
    }
    # 任务说明只经临时文件传给助手（UTF-8、无 BOM；再由助手经协议的标准输入传给 ZCode），不进任何进程的命令行参数
    $promptFile = [System.IO.Path]::GetTempFileName()
    [System.IO.File]::WriteAllText($promptFile, $promptText, [System.Text.UTF8Encoding]::new($false))
    $helperArgs = @($helper, $subcmd, '--primary', $entryPrimary, '--zcode', $zcodeCjs, '--cwd', $cwd, '--mode', $mode, '--plan-file', $planFile, '--prompt-file', $promptFile, '--visibility', 'client-required')
    if ($task) { $helperArgs += @('--task', $task) }
    if ($modelArg) { $helperArgs += @('--model', $modelArg) }
    if ($effortArg) { $helperArgs += @('--effort', $effortArg) }
    # 助手会把用的哪个模型写到标准错误：原生命令的标准错误在 Stop 档下被重定向时会当成终止性错误，这一段先放宽
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $helperCode = 1
    try {
      if ($outFile) {
        $outDir = Split-Path -Parent $outFile
        if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
        $captured = $null
        & $nodeBin @helperArgs | Tee-Object -Variable captured
        $helperCode = $LASTEXITCODE
        $lines = @()
        if ($null -ne $captured) { $lines = @($captured | ForEach-Object { [string]$_ }) }
        $text = ''
        if ($lines.Count -gt 0) { $text = ($lines -join [string][char]10) + [char]10 }
        [System.IO.File]::WriteAllText($outFile, $text, [System.Text.UTF8Encoding]::new($false))
      } else {
        & $nodeBin @helperArgs
        $helperCode = $LASTEXITCODE
      }
    } finally {
      $ErrorActionPreference = $savedPreference
      Remove-Item -LiteralPath $promptFile -Force -ErrorAction SilentlyContinue
    }
    # 助手的退出码原样往外传（0 成功 · 1 已发出但失败 · 2 参数错误 · 6 阻断 · 130 被中断）：任何情况都不回退
    exit $helperCode
  }

  # 显式兼容模式（--board-visible）：旧的流程，不确认客户端列表。要指定模型时先走助手（--visibility board-visible），助手只在任务
  # 还没有发出时才允许退回（退出码 3 / 4 / 5）：那就按下面的无头方式（ZCode 默认模型）再派一次；任务发出后失败（退出码 1 / 130）不退回
  $resumeArgs = @()
  if ($subcmd -eq 'resume') {
    if ($useLast) { $resumeArgs = @('--continue') }
    elseif ($sessionId) { $resumeArgs = @('--resume', $sessionId) }
    else {
      [Console]::Error.WriteLine('Error: resume requires --session ID or --last')
      exit 1
    }
  }
  $wantModel = [bool]($modelArg -or $env:ZCODE_DISPATCH_MODEL -or $task)
  if ($subcmd -eq 'resume' -and $useLast) {
    if ($wantModel) { [Console]::Error.WriteLine('Notice: resume --last 不能指定模型，按 ZCode 默认模型续跑；要指定模型请用 --session ID') }
    $wantModel = $false
  }
  if ($maxTurns) {
    if ($wantModel) { [Console]::Error.WriteLine('Notice: --max-turns 与指定模型不能同时用，这次不指定模型') }
    $wantModel = $false
  }
  if ($wantModel -and -not (Test-Path -LiteralPath $helper -PathType Leaf)) {
    [Console]::Error.WriteLine('Notice: 没找到派发助手 ' + $helper + '（技能包是旧版），按 ZCode 默认模型派发；在 Agent Board「6. 安装技能包」里覆盖重装后可用')
    $wantModel = $false
  }
  if ($wantModel) {
    # 任务说明经临时文件传给助手（UTF-8、无 BOM）：不受 Windows 命令行长度上限与 .cmd 包装截断多行参数的影响
    $promptFile = [System.IO.Path]::GetTempFileName()
    [System.IO.File]::WriteAllText($promptFile, $promptText, [System.Text.UTF8Encoding]::new($false))
    $helperArgs = @($helper, $subcmd, '--primary', $entryPrimary, '--zcode', $zcodeCjs, '--cwd', $cwd, '--mode', $mode, '--plan-file', $planFile, '--prompt-file', $promptFile, '--visibility', 'board-visible')
    if ($task) { $helperArgs += @('--task', $task) }
    if ($modelArg) { $helperArgs += @('--model', $modelArg) }
    if ($effortArg) { $helperArgs += @('--effort', $effortArg) }
    if ($sessionId) { $helperArgs += @('--session', $sessionId) }
    # 助手会把用的哪个模型写到标准错误：原生命令的标准错误在 Stop 档下被重定向时会当成终止性错误，这一段先放宽
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $helperCode = 1
    try {
      if ($outFile) {
        $outDir = Split-Path -Parent $outFile
        if ($outDir -and -not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
        $captured = $null
        & $nodeBin @helperArgs | Tee-Object -Variable captured
        $helperCode = $LASTEXITCODE
        $lines = @()
        if ($null -ne $captured) { $lines = @($captured | ForEach-Object { [string]$_ }) }
        $text = ''
        if ($lines.Count -gt 0) { $text = ($lines -join [string][char]10) + [char]10 }
        [System.IO.File]::WriteAllText($outFile, $text, [System.Text.UTF8Encoding]::new($false))
      } else {
        & $nodeBin @helperArgs
        $helperCode = $LASTEXITCODE
      }
    } finally {
      $ErrorActionPreference = $savedPreference
      Remove-Item -LiteralPath $promptFile -Force -ErrorAction SilentlyContinue
    }
    if ($helperCode -eq 0) { exit 0 }
    if ($helperCode -ne 3 -and $helperCode -ne 4 -and $helperCode -ne 5) { exit $helperCode }
    [Console]::Error.WriteLine('Notice: 没能按分工路由指定模型（见上面的说明），改用 ZCode 自己的默认模型派发')
  }

  # Windows 的命令行有长度上限（约 32K 字符），提示词是经参数传给 zcode.cjs 的：过长时给出明确的报错，而不是启动失败
  if ($promptText.Length -gt 30000) {
    [Console]::Error.WriteLine('Error: prompt is too long for a Windows command line (over 30000 characters); put the details in a file and reference it instead')
    exit 1
  }
  # Node 是 .cmd / .bat 包装时，参数要经过 cmd.exe 重新解析，多行的任务说明会在第一个换行处被截断（只剩前言）。
  # zcode.cjs 的提示词只能经参数传入，所以这种组合下直接报错，而不是让任务悄悄丢掉
  $nodeExtension = [System.IO.Path]::GetExtension($nodeBin).ToLowerInvariant()
  if ($promptText.Contains([string][char]10) -and ($nodeExtension -eq '.cmd' -or $nodeExtension -eq '.bat')) {
    [Console]::Error.WriteLine('Error: a multi-line prompt cannot be passed through a .cmd / .bat wrapper of node (cmd.exe cuts it at the first line break); point AGENT_BOARD_NODE at node.exe instead')
    exit 1
  }
  $zcodeArgs = @($zcodeCjs, '--cwd', $cwd, '--mode', $mode, '--locale', 'zh-CN', '--no-color')
  if ($maxTurns) { $zcodeArgs += @('--max-turns', $maxTurns) }
  $zcodeArgs += $resumeArgs
  $zcodeArgs += @('--prompt', $promptText)
  # 防循环标记只传给无头方式启动的这个子进程（被派发的会话据此认出自己是被谁派来的）：设进环境、启动完立刻恢复
  $savedDispatched = $env:AGENT_BOARD_DISPATCHED
  $savedDepth = $env:AGENT_BOARD_DISPATCH_DEPTH
  $env:AGENT_BOARD_DISPATCHED = $entryPrimary
  $env:AGENT_BOARD_DISPATCH_DEPTH = [string]$dispatchDepth
  $code = 1
  try {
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
    } else {
      & $nodeBin @zcodeArgs
      $code = $LASTEXITCODE
    }
  } finally {
    $env:AGENT_BOARD_DISPATCHED = $savedDispatched
    $env:AGENT_BOARD_DISPATCH_DEPTH = $savedDepth
  }
  exit $code
}

if ($args.Count -lt 1) { Show-Usage; exit 1 }
$subcmd = [string]$args[0]
$rest = @($args | Select-Object -Skip 1)

# 防循环派发：当前会话本身就是被派发来的执行者时，不许再派发；list-sessions 是只读查询，不受限制
if ($dispatchedInbound -and $subcmd -ne 'list-sessions') {
  [Console]::Error.WriteLine("Error: 当前会话本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=$dispatchedInbound），不允许再派发——这是为了防止 Agent 之间循环派发；请自己完成这个任务")
  exit 1
}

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

/** 带 platform 标记的模板文件（Windows 的 .ps1 派发脚本）只在对应的平台上安装、也只计入对应平台的技能包状态，其它平台上与没有这些文件时完全一样。 */
const appliesTo = (platform) => (fileSpec) => fileSpec.platform == null || fileSpec.platform === platform;

function buildPackages(memoryDir, platform = process.platform) {
  const keep = appliesTo(platform);
  // 随技能包走的源码：入口 + 它的全部传递依赖（两个平台都用 Node 运行，不需要可执行位）。源码读不到时整个不装（platform: 'never'）
  const shippedSources = (dir, name, source, deps) => [
    { rel: `${dir}/${name}`, mode: 0o644, content: source },
    ...deps.map((dep) => ({ rel: `${dir}/${dep.name}`, mode: 0o644, content: dep.source })),
  ].map((file) => ({ ...file, platform: source ? undefined : 'never' }));
  const helperFiles = (dir) => shippedSources(dir, HELPER_NAME, HELPER_SOURCE, HELPER_DEPS);
  const cliFiles = (dir) => shippedSources(dir, CLI_NAME, CLI_SOURCE, CLI_DEPS);
  const codexScript = codexDispatchSh(memoryDir);
  const codexWinScript = codexDispatchPs1(memoryDir);
  const zcodeScript = zcodeDispatchSh();
  const zcodeWinScript = zcodeDispatchPs1();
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
      summary: '主 Agent 把任务派发给本机 Codex（缺省走原生会话并在发送前确认桌面端可见）执行、续跑或评审',
      // files：Antigravity 插件目录里的那一份；agentFiles：Codex / ZCode 技能目录里的那一份（脚本相同，说明按读取它的那一端的口吻）
      files: [
        { rel: 'skills/delegate-to-codex/SKILL.md', mode: 0o644, content: delegateToCodexSkillMd(memoryDir, 'plugin') },
        { rel: 'skills/delegate-to-codex/scripts/codex-dispatch.sh', mode: 0o755, content: codexScript },
        // 统一派发入口 + 它的全部传递依赖：脚本的缺省方式（原生会话 + 发送前确认）靠它，不回退到旧方式
        ...cliFiles('skills/delegate-to-codex/scripts'),
        // Windows 专用：只在 Windows 上安装、也只计入 Windows 上的技能包状态（用 powershell -File 调用，不需要可执行位）
        { rel: 'skills/delegate-to-codex/scripts/codex-dispatch.ps1', mode: 0o644, content: codexWinScript, platform: 'win32' },
      ].filter(keep),
      agentFiles: [
        { rel: 'delegate-to-codex/SKILL.md', mode: 0o644, content: delegateToCodexSkillMd(memoryDir, 'agents') },
        { rel: 'delegate-to-codex/scripts/codex-dispatch.sh', mode: 0o755, content: codexScript },
        ...cliFiles('delegate-to-codex/scripts'),
        // Windows 专用：只在 Windows 上安装、也只计入 Windows 上的技能包状态（用 powershell -File 调用，不需要可执行位）
        { rel: 'delegate-to-codex/scripts/codex-dispatch.ps1', mode: 0o644, content: codexWinScript, platform: 'win32' },
      ].filter(keep),
    },
    {
      id: 'delegate-to-zcode',
      name: 'delegate-to-zcode 派发技能',
      kind: 'skill',
      summary: '主 Agent 直接调用本机 ZCode CLI（zcode.cjs）执行或续跑',
      files: [
        { rel: 'skills/delegate-to-zcode/SKILL.md', mode: 0o644, content: delegateToZcodeSkillMd(memoryDir, 'plugin') },
        { rel: 'skills/delegate-to-zcode/scripts/zcode-dispatch.sh', mode: 0o755, content: zcodeScript },
        // 派发助手 + 它的全部传递依赖（统一核心 / 适配器 / 桌面索引 / 协议客户端 / 调用方身份 / 注册表）：两个平台都用 Node 运行（不需要可执行位）
        ...helperFiles('skills/delegate-to-zcode/scripts'),
        // Windows 专用：只在 Windows 上安装、也只计入 Windows 上的技能包状态（用 powershell -File 调用，不需要可执行位）
        { rel: 'skills/delegate-to-zcode/scripts/zcode-dispatch.ps1', mode: 0o644, content: zcodeWinScript, platform: 'win32' },
      ].filter(keep),
      agentFiles: [
        { rel: 'delegate-to-zcode/SKILL.md', mode: 0o644, content: delegateToZcodeSkillMd(memoryDir, 'agents') },
        { rel: 'delegate-to-zcode/scripts/zcode-dispatch.sh', mode: 0o755, content: zcodeScript },
        ...helperFiles('delegate-to-zcode/scripts'),
        // Windows 专用：只在 Windows 上安装、也只计入 Windows 上的技能包状态（用 powershell -File 调用，不需要可执行位）
        { rel: 'delegate-to-zcode/scripts/zcode-dispatch.ps1', mode: 0o644, content: zcodeWinScript, platform: 'win32' },
      ].filter(keep),
    },
  ];
}

/**
 * dispatchModels：用户保存的派发偏好（{ codex: [模型…], zcode: […] }），安装或保存后镜像进对应的派发技能包。
 * primaryAgent / dispatchPlan：当前的主 Agent 与「模型与分工」的分工配置快照，安装或保存后镜像到各安装位置的 dispatch-plan.json。
 * effectivePlan：向导算出的当前主 Agent 下四步实际分工（{ orchestrate, implement, debug, review } 每步 { agent, model, effort, customized }），
 * 没选主 Agent 时为 null；镜像时写进同一个文件的 effective，主 Agent 据此决定自己做还是派发。
 */
export function createSkillsInstaller({ home, dispatchModels = () => ({}), primaryAgent = () => null, dispatchPlan = () => ({}), effectivePlan = () => null, platform = process.platform }) {
  const roots = Object.freeze({
    plugin: Object.freeze({ id: 'plugin', label: ROOT_LABEL.plugin, dir: path.join(home, '.gemini', 'config', 'plugins', 'shared-memory') }),
    agents: Object.freeze({ id: 'agents', label: ROOT_LABEL.agents, dir: path.join(home, '.agents', 'skills') }),
  });

  /** 某个安装位置里的目标路径；相对路径不能越出该位置的根，用户级技能目录里还只能写两个派发技能包自己的文件夹。 */
  function resolveTarget(rootId, rel) {
    const root = roots[rootId].dir;
    const cleaned = path.posix.normalize(rel);
    if (path.posix.isAbsolute(cleaned) || cleaned.startsWith('..')) {
      throw new SkillsError(`非法相对路径：${rel}`);
    }
    if (rootId === 'agents' && !AGENTS_ROOT_ALLOWED.some((prefix) => cleaned.startsWith(prefix))) {
      throw new SkillsError(`Codex / ZCode 技能目录里只允许写入两个派发技能包：${rel}`);
    }
    const target = path.resolve(root, ...cleaned.split('/'));
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw new SkillsError(`路径越界：${rel}`);
    }
    return target;
  }
  const resolvePluginTarget = (rel) => resolveTarget('plugin', rel);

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

  /** 一组文件在某个安装位置的状态：broken 有文件读不了 / up-to-date 与模板一致 / custom 文件齐全但被改过 / partial 装了一部分 / missing。 */
  function filesStatus(files, rootId) {
    let existing = 0;
    let matching = 0;
    let broken = false;
    const rows = files.map((fileSpec) => {
      const target = resolveTarget(rootId, fileSpec.rel);
      const res = readSafeText(target);
      if (res.state === 'ok') {
        existing += 1;
        if (res.text === fileSpec.content) matching += 1;
      } else if (res.state !== 'missing') {
        broken = true;
      }
      return { rel: fileSpec.rel, path: target, state: res.state, matchesTemplate: res.state === 'ok' && res.text === fileSpec.content };
    });
    let status = 'missing';
    if (broken) status = 'broken';
    else if (matching === files.length) status = 'up-to-date';
    else if (existing === files.length) status = 'custom';
    else if (existing > 0) status = 'partial';
    return { status, installedFiles: existing, totalFiles: files.length, files: rows };
  }

  /** 一个技能包在 Antigravity 插件目录里的状态。 */
  const packageStatus = (pkg) => filesStatus(pkg.files, 'plugin');
  /** 派发技能包在 Codex / ZCode 技能目录里的状态；其余技能包没有这一份，返回 null。 */
  const agentPackageStatus = (pkg) => (pkg.agentFiles ? filesStatus(pkg.agentFiles, 'agents') : null);
  const filesAt = (pkg, rootId) => (rootId === 'plugin' ? pkg.files : pkg.agentFiles ?? []);

  /**
   * 已安装的这一包会不会参考偏好文件：模板里提到 dispatch-models.json 的文件（派发脚本、技能说明）都已装成当前版本。
   * 只看「任一文件提到过」不够——技能说明是新版、派发脚本还是旧版时，脚本照样不读偏好。
   */
  function usesPreference(pkg, rootId) {
    const files = filesAt(pkg, rootId);
    const aware = files.filter((fileSpec) => fileSpec.content.includes('dispatch-models.json'));
    return aware.length > 0 && aware.every((fileSpec) => {
      const res = readSafeText(resolveTarget(rootId, fileSpec.rel));
      return res.state === 'ok' && res.text === fileSpec.content;
    });
  }

  /** 看板镜像的偏好文件：在不在、是不是看板写的、已安装的这一包会不会参考它。 */
  function describePreferenceFile(agent, pkg, rootId) {
    const rel = PREF_REL[rootId][agent];
    const target = resolveTarget(rootId, rel);
    const res = readSafeText(target);
    return {
      agent, root: rootId, rel, path: target,
      exists: res.state !== 'missing',
      owned: res.state === 'ok' && isOwnedPreference(res.text),
      used: usesPreference(pkg, rootId),
    };
  }

  function inspect(memoryDir) {
    const packages = buildPackages(memoryDir, platform);
    const manifestPath = resolveTarget('plugin', 'plugin.json');
    const manifestRead = readSafeText(manifestPath);
    let manifestStatus = 'missing';
    if (manifestRead.state === 'ok') {
      manifestStatus = manifestRead.text === pluginManifestJson() ? 'up-to-date' : 'custom';
    } else if (manifestRead.state !== 'missing') {
      manifestStatus = 'broken';
    }

    const items = packages.map((pkg) => {
      const agent = DISPATCH_AGENT_OF[pkg.id] ?? null;
      const plugin = packageStatus(pkg);
      const agents = agentPackageStatus(pkg);
      return {
        id: pkg.id,
        name: pkg.name,
        kind: pkg.kind,
        summary: pkg.summary,
        ...plugin,
        // 两个安装位置都装到与模板一致，才算这一包是最新
        upToDate: plugin.status === 'up-to-date' && (!agents || agents.status === 'up-to-date'),
        // 派发技能包在 Codex / ZCode 技能目录里的那一份；其余技能包为 null
        agents: agents ? { dir: roots.agents.dir, ...agents } : null,
        // 偏好文件：插件目录里的（旧字段，保留）与 Codex / ZCode 技能目录里的
        preferenceFile: agent ? describePreferenceFile(agent, pkg, 'plugin') : null,
        agentsPreferenceFile: agent ? describePreferenceFile(agent, pkg, 'agents') : null,
      };
    });

    return {
      pluginDir: roots.plugin.dir,
      agentsDir: roots.agents.dir,
      manifestPath,
      manifestStatus,
      dependencies: inspectDependencies(),
      items,
      dispatchPlanFile: describePlanFile(packages),
      dispatchPlanFiles: describePlanFiles(packages),
    };
  }

  function writeManagedFile(rootId, rel, content, mode, overwrite) {
    const target = resolveTarget(rootId, rel);
    const sym = hasSymlinkAncestor(target, home);
    if (sym) return { root: rootId, file: target, outcome: 'skipped', message: `路径含符号链接（${sym}），已跳过` };

    const cur = readSafeText(target);
    if (cur.state !== 'missing' && cur.state !== 'ok') {
      return { root: rootId, file: target, outcome: 'skipped', message: `目标不可写（${cur.state}）` };
    }
    if (cur.state === 'ok') {
      if (cur.text === content) return { root: rootId, file: target, outcome: 'unchanged', message: '已是最新模板，未写入' };
      if (!overwrite) return { root: rootId, file: target, outcome: 'skipped', message: '已存在自定义文件，如需更新请勾选覆盖' };
      const bak = `${target}.bak`;
      if (!lstat(bak)) fs.copyFileSync(target, bak);
      atomicWrite(target, content, mode);
      return { root: rootId, file: target, outcome: 'updated', message: '已备份原文件（.bak）并更新' };
    }
    atomicWrite(target, content, mode);
    return { root: rootId, file: target, outcome: 'created', message: '已安装' };
  }

  /**
   * 把一份由看板维护的 JSON 镜像写进某个安装位置（原子写入）：路径含符号链接、目标不可写、已有同名文件不是看板写的，都跳过并说明原因。
   * effect 为空表示已安装的脚本会读它；不为空时附在结果说明里（旧版脚本不读，要重装才生效）。
   * skipMissing：还没有可写的内容且文件不存在时不凭空建文件（返回 null）。
   */
  function writeOwnedJson(rootId, rel, content, { createdMessage, updatedMessage, effect = '', skipMissing = false }) {
    const target = resolveTarget(rootId, rel);
    const base = { root: rootId, file: target, rel };
    const sym = hasSymlinkAncestor(target, home);
    if (sym) return { ...base, outcome: 'skipped', message: `路径含符号链接（${sym}），已跳过` };
    const cur = readSafeText(target);
    if (cur.state !== 'missing' && cur.state !== 'ok') return { ...base, outcome: 'skipped', message: `目标不可写（${cur.state}）` };
    if (cur.state === 'ok') {
      if (cur.text === content) return { ...base, outcome: 'unchanged', message: '内容已是最新，未写入' };
      if (!isOwnedPreference(cur.text)) return { ...base, outcome: 'skipped', message: '已有同名文件不是看板维护的，未覆盖' };
      atomicWrite(target, content, 0o644);
      return { ...base, outcome: 'updated', message: `${updatedMessage}${effect}` };
    }
    if (skipMissing) return null;
    atomicWrite(target, content, 0o644);
    return { ...base, outcome: 'created', message: `${createdMessage}${effect}` };
  }

  /**
   * 把某一端的派发偏好镜像进对应派发技能包的 scripts/dispatch-models.json（指定安装位置）。包没装时返回 null（不写）；
   * 没装全、路径含符号链接、已有同名文件不是看板写的，都跳过并说明原因。文件里只有模型名。
   */
  function writePreferenceTo(agent, memoryDir, rootId) {
    const pkg = buildPackages(memoryDir, platform).find((item) => item.id === DISPATCH_PACKAGE_OF[agent]) ?? null;
    if (!pkg) return null;
    const files = filesAt(pkg, rootId);
    const state = filesStatus(files, rootId);
    if (state.status === 'missing') return null;
    const rel = PREF_REL[rootId][agent];
    if (state.status !== 'up-to-date' && state.status !== 'custom') {
      return { root: rootId, file: resolveTarget(rootId, rel), rel, outcome: 'skipped', message: '派发技能包没有装全，偏好文件未写入；在「安装技能包」里装好后会自动写入' };
    }
    const models = dispatchModels()[agent] ?? [];
    // 已安装的是旧版技能包时，偏好文件写了也没人读：照写（重装后立即生效），但在结果里说明
    const effect = usesPreference(pkg, rootId) ? '' : '；已安装的派发技能包是旧版，不会读取它，重新安装（勾选覆盖）后才生效';
    return writeOwnedJson(rootId, rel, dispatchPreferenceJson(agent, models), {
      createdMessage: '已把派发偏好写进派发技能包',
      updatedMessage: '已更新派发技能包里的偏好文件',
      effect,
      // 还没有勾选任何模型时不凭空建文件
      skipMissing: models.length === 0,
    });
  }

  /** 只管 Antigravity 插件目录里那一份（旧接口，保留）。 */
  const writeDispatchPreference = (agent, memoryDir) => writePreferenceTo(agent, memoryDir, 'plugin');
  /** 两个安装位置各镜像一份（装了才写），返回结果数组。 */
  const writeDispatchPreferences = (agent, memoryDir) => ['plugin', 'agents'].map((rootId) => writePreferenceTo(agent, memoryDir, rootId)).filter(Boolean);

  /**
   * 已安装的技能文件会不会参考分工路由：模板里提到 dispatch-plan.json 的文件，在某个安装位置里已经装了的那些是不是都是当前版本
   * （没装的不算；一个都没装时为 false）。
   */
  function usesDispatchPlan(packages, rootId) {
    const aware = packages.flatMap((pkg) => filesAt(pkg, rootId).filter((fileSpec) => fileSpec.content.includes(PLAN_REL)));
    const installed = aware
      .map((fileSpec) => ({ fileSpec, res: readSafeText(resolveTarget(rootId, fileSpec.rel)) }))
      .filter(({ res }) => res.state !== 'missing');
    return installed.length > 0 && installed.every(({ fileSpec, res }) => res.state === 'ok' && res.text === fileSpec.content);
  }

  /** Antigravity 插件根分工路由文件的状态：在不在、是不是看板写的、已安装的技能文件会不会读它。 */
  function describePlanFile(packages) {
    const target = resolveTarget('plugin', PLAN_REL);
    const res = readSafeText(target);
    return {
      root: 'plugin',
      rel: PLAN_REL,
      path: target,
      exists: res.state !== 'missing',
      owned: res.state === 'ok' && isOwnedPreference(res.text),
      used: usesDispatchPlan(packages, 'plugin'),
    };
  }

  /** 全部分工路由文件：Antigravity 插件根一份，加上 Codex / ZCode 技能目录里每个已安装的派发技能包各一份（只列装了的）。 */
  function describePlanFiles(packages) {
    const files = [describePlanFile(packages)];
    for (const pkg of packages) {
      const agent = DISPATCH_AGENT_OF[pkg.id] ?? null;
      const state = agentPackageStatus(pkg);
      if (!agent || !state || state.status === 'missing') continue;
      const rel = PACKAGE_PLAN_REL[agent];
      const target = resolveTarget('agents', rel);
      const res = readSafeText(target);
      files.push({
        root: 'agents', item: pkg.id, rel, path: target,
        exists: res.state !== 'missing',
        owned: res.state === 'ok' && isOwnedPreference(res.text),
        used: usesDispatchPlan(packages, 'agents'),
      });
    }
    return files;
  }

  // 既没选主 Agent 也没调配过时没有可写的内容
  const hasPlanContent = () => Boolean(primaryAgent()) || Object.keys(dispatchPlan()).length > 0;

  /** 四步实际分工（向导现算）；算不出来（向导读目录失败等）时为 null，路由文件里就不写 effective，不影响保存与安装。 */
  const currentEffective = () => {
    try { return normalizeEffective(effectivePlan()); } catch { return null; }
  };

  /**
   * 把分工路由镜像到 Antigravity 插件根目录的 dispatch-plan.json（旧接口，保留；那里装的派发脚本读它）。装了任一技能包才会写；
   * 路径含符号链接、目标不可写、已有同名文件不是看板写的，都跳过并说明原因。文件里只有主 Agent 与任务路由元信息。
   */
  function writeDispatchPlan(memoryDir, effective = currentEffective()) {
    const packages = buildPackages(memoryDir, platform);
    if (!packages.some((pkg) => packageStatus(pkg).status !== 'missing')) return null;
    if (!hasPlanContent() && readSafeText(resolveTarget('plugin', PLAN_REL)).state === 'missing') return null;
    // 已安装的技能文件是旧版（不读路由文件）时照写，但在结果里说明要重装才生效
    const effect = usesDispatchPlan(packages, 'plugin') ? '' : '；已安装的技能文件是旧版，不会读取它，重新安装（勾选覆盖）后才生效';
    return writeOwnedJson('plugin', PLAN_REL, dispatchPlanJson(primaryAgent(), dispatchPlan(), effective), {
      createdMessage: '已把分工路由写进插件目录',
      updatedMessage: '已更新插件目录里的分工路由文件',
      effect,
    });
  }

  /** Codex / ZCode 技能目录里每个已安装的派发技能包各带一份分工路由（脚本同目录）；还没选主 Agent 且没调配时不凭空建。 */
  function writeAgentPlanFiles(memoryDir, effective = currentEffective()) {
    const packages = buildPackages(memoryDir, platform);
    const results = [];
    for (const pkg of packages) {
      const agent = DISPATCH_AGENT_OF[pkg.id] ?? null;
      const state = agentPackageStatus(pkg);
      if (!agent || !state || state.status === 'missing') continue;
      const rel = PACKAGE_PLAN_REL[agent];
      if (!hasPlanContent() && readSafeText(resolveTarget('agents', rel)).state === 'missing') continue;
      const effect = usesDispatchPlan(packages, 'agents') ? '' : '；已安装的派发脚本是旧版，不会读取它，重新安装（勾选覆盖）后才生效';
      const res = writeOwnedJson('agents', rel, dispatchPlanJson(primaryAgent(), dispatchPlan(), effective), {
        createdMessage: '已把分工路由写进 Codex / ZCode 技能目录里的派发技能包',
        updatedMessage: '已更新 Codex / ZCode 技能目录里的分工路由文件',
        effect,
      });
      if (res) results.push({ ...res, item: pkg.id });
    }
    return results;
  }

  /** 所有安装位置的分工路由一起镜像（装了才写），返回结果数组；四步实际分工只算一次，几处内容一致。 */
  const writeDispatchPlans = (memoryDir) => {
    const effective = currentEffective();
    return [writeDispatchPlan(memoryDir, effective), ...writeAgentPlanFiles(memoryDir, effective)].filter(Boolean);
  };

  function install({ items, overwrite = false, memoryDir }) {
    if (!Array.isArray(items) || !items.length) throw new SkillsError('请至少选择一个要安装的技能包');
    const selectedIds = new Set(items.filter((item) => typeof item === 'string'));
    for (const id of selectedIds) {
      if (!SKILL_IDS.includes(id)) throw new SkillsError(`未知的技能包：${id}`);
    }

    for (const root of Object.values(roots)) {
      const symRoot = hasSymlinkAncestor(root.dir, home);
      if (symRoot) throw new SkillsError(`${root.label}含符号链接（${symRoot}），已拒绝写入`);
    }

    const results = [];
    const manifestRes = writeManagedFile('plugin', 'plugin.json', pluginManifestJson(), 0o644, Boolean(overwrite));
    results.push({ action: 'install-skills', item: 'plugin.json', ...manifestRes });

    for (const pkg of buildPackages(memoryDir, platform)) {
      if (!selectedIds.has(pkg.id)) continue;
      // 共享记忆规则、同步技能与派发技能都有一份在 Antigravity 插件目录；派发技能另有一份在 Codex / ZCode 技能目录
      for (const fileSpec of pkg.files) {
        const res = writeManagedFile('plugin', fileSpec.rel, fileSpec.content, fileSpec.mode, Boolean(overwrite));
        results.push({ action: 'install-skills', item: pkg.id, ...res });
      }
      for (const fileSpec of pkg.agentFiles ?? []) {
        const res = writeManagedFile('agents', fileSpec.rel, fileSpec.content, fileSpec.mode, Boolean(overwrite));
        results.push({ action: 'install-skills', item: pkg.id, ...res });
      }
      // 派发技能包：装到与模板一致（脚本会读偏好）的位置再镜像这一端的派发偏好；旧脚本没被覆盖时写了也没人读
      const agent = DISPATCH_AGENT_OF[pkg.id] ?? null;
      if (agent) {
        for (const rootId of ['plugin', 'agents']) {
          if (filesStatus(filesAt(pkg, rootId), rootId).status !== 'up-to-date') continue;
          const res = writePreferenceTo(agent, memoryDir, rootId);
          if (res) results.push({ action: 'install-skills', item: pkg.id, ...res });
        }
      }
    }
    // 分工路由镜像到各安装位置（装了任一技能包才会写）；还没选主 Agent 且没调配时不写
    for (const res of writeDispatchPlans(memoryDir)) results.push({ action: 'install-skills', item: res.item ?? PLAN_REL, ...res });
    return results;
  }

  return {
    inspect, install,
    writeDispatchPreference, writeDispatchPreferences,
    writeDispatchPlan, writeDispatchPlans,
    pluginDir: () => roots.plugin.dir,
    agentsDir: () => roots.agents.dir,
  };
}
