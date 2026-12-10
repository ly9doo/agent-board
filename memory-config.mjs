/**
 * 共享记忆配置中心：检测各端是否接入共享记忆，并在白名单路径内写入约定。
 *
 * 看板的采集部分始终只读；本模块是唯一会写文件的地方，写入原则：
 *  - 只写固定目标：记忆目录本身（只补缺失的模板）、四个全局指令文件
 *    （~/.gemini/GEMINI.md、~/.codex/AGENTS.md、~/.zcode/AGENTS.md、~/.claude/CLAUDE.md，各端写入的是同一段约定）、
 *    主目录内项目根目录的 AGENTS.md / CLAUDE.md，以及技能包目录（~/.gemini/config/plugins/shared-memory，
 *    见 skills-installer.mjs；其中的 dispatch-models.json 只写用户勾选的模型名）。
 *    路径逐段校验并解析真实路径，拒绝相对路径、「..」、主目录之外与敏感目录。
 *    ~/.zcode、~/.codex 与 ~/.claude 目录里的其它文件（含凭据、模型配置与会话记录）不读不写：全局指令文件按完整路径逐个放行。
 *  - 指令文件只改动 <!-- ai-memory:start --> … <!-- ai-memory:end --> 之间的内容，
 *    其余内容原样保留；首次修改已有文件前先留一份 .bak（已存在则不再覆盖）。
 *  - 除这些 Markdown 文件、ZCode 的 setting.json（只取其中的项目路径）与本看板自己的
 *    config.json 外，不读不写任何文件，各端的凭据一概不碰。派发偏好（每端勾选的模型清单，只是模型名）
 *    保存在 config.json 的 dispatchModels 里；「模型与分工」里按任务保存的分工配置（每个任务派给哪端、
 *    用什么模型与推理强度）保存在 config.json 的 dispatchPlan 里，并镜像到已安装派发技能包的插件根目录
 *    dispatch-plan.json（只有路由元信息，绝无凭据，见 skills-installer.mjs）。
 *    首页上隐藏哪些 Agent 保存在 config.json 的 hiddenAgents 里；隐藏哪些区块（目前只有「共享记忆」栏）保存在 hiddenPanels 里。
 *  - config.json 里唯一的凭据是看板自己检查 / 下载更新用的 GitHub 令牌（githubToken，用户在「记忆配置 →
 *    检查更新的令牌」里填写；环境变量 AGENT_BOARD_GITHUB_TOKEN / GH_TOKEN 优先于它）。它只在请求 GitHub 时
 *    进请求头，绝不出现在接口返回、页面、日志或共享记忆里：接口只回报「有没有、从哪来」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSkillsInstaller, SkillsError } from './skills-installer.mjs';

/** 请求本身不合法（路径越界、缺少参数等），对应 HTTP 400。 */
export class UserError extends Error {}

export const TEMPLATE_VERSION = 1;
export const START_MARK = '<!-- ai-memory:start -->';
export const END_MARK = '<!-- ai-memory:end -->';
export const PROJECT_FILES = Object.freeze({ agents: 'AGENTS.md', claude: 'CLAUDE.md' });
/** 可以提供 GitHub 令牌的环境变量（按顺序，优先于 config.json 里保存的）：看板自己检查 / 下载更新时用。 */
export const GITHUB_TOKEN_ENV_VARS = Object.freeze(['AGENT_BOARD_GITHUB_TOKEN', 'GH_TOKEN']);
/** GitHub 令牌的字符集与长度：classic 的 ghp_…、fine-grained 的 github_pat_…、旧式的 40 位十六进制都在内。 */
const GITHUB_TOKEN_PATTERN = /^[A-Za-z0-9_]{20,255}$/;

/** 用户明确允许写入的四个全局指令文件（相对主目录）。路径由传入的 home 拼出，不在代码里写死任何用户目录。 */
const GLOBAL_TARGETS = Object.freeze({
  antigravity: { dir: '.gemini', file: 'GEMINI.md' },
  codex: { dir: '.codex', file: 'AGENTS.md' },
  zcode: { dir: '.zcode', file: 'AGENTS.md' },
  claude: { dir: '.claude', file: 'CLAUDE.md' },
});
/** 可以被选作「主 Agent」的 Agent（Antigravity / Codex / ZCode）。Claude Code 只接入约定，不参与分工与派发。 */
const PRIMARY_AGENTS = Object.freeze(['antigravity', 'codex', 'zcode']);
const PLUGIN_RULE = ['config', 'plugins', 'shared-memory', 'rules', 'shared-memory.md'];
const MAX_INSTRUCTION_BYTES = 2 << 20;
const SETTING_MAX_BYTES = 1 << 20;
const MAX_MANUAL_PROJECTS = 20;
const CONVENTION_RE = /ai-memory|MEMORY\.md/i;
/** 首页上各有一列的 Agent。Claude Code 只接入约定：看板不监控它的会话，首页没有它的列。 */
export const BOARD_AGENTS = Object.freeze(['antigravity', 'codex', 'zcode']);
/** 可以保存派发偏好的 Agent（同上三个）；每个清单最多这么多模型，顺序即优先级（第一个是默认模型）。 */
const DISPATCH_AGENTS = Object.freeze(['antigravity', 'codex', 'zcode']);
const MAX_DISPATCH_MODELS = 12;
/** 模型名只认目录里出现过的写法（字母数字开头，不含空白与 shell 元字符）：它会原样写进偏好文件，并作为参数传给派发脚本。 */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,79}$/;

/**
 * 首页展示设置的规范化：首页上隐藏的 Agent（按固定顺序去重的数组）。
 * strict（来自请求）时不是数组、或出现首页没有列的 Agent 就报错；否则（来自 config.json）静默丢弃不合法的项，启动不因为一个字段坏了就失败。
 */
export function normalizeHiddenAgents(raw, strict = false) {
  if (!Array.isArray(raw)) {
    if (strict) throw new UserError('首页展示设置格式不正确');
    return [];
  }
  if (strict) {
    for (const item of raw) {
      if (typeof item !== 'string' || !BOARD_AGENTS.includes(item)) throw new UserError(`首页没有这个 Agent 的列：${String(item).slice(0, 40)}`);
    }
  }
  return BOARD_AGENTS.filter((key) => raw.includes(key));
}

/** 首页上可以单独隐藏的区块（Agent 列以外的）：目前只有右侧的「共享记忆」栏。 */
export const HOME_PANELS = Object.freeze(['memory']);
const PANEL_LABEL = Object.freeze({ memory: '共享记忆栏' });

/**
 * 首页上隐藏的区块的规范化（按固定顺序去重的数组）。
 * strict（来自请求）时不是数组、或出现首页没有的区块就报错；否则（来自 config.json）静默丢弃不合法的项，启动不因为一个字段坏了就失败。
 */
export function normalizeHiddenPanels(raw, strict = false) {
  if (!Array.isArray(raw)) {
    if (strict) throw new UserError('首页展示设置格式不正确');
    return [];
  }
  if (strict) {
    for (const item of raw) {
      if (typeof item !== 'string' || !HOME_PANELS.includes(item)) throw new UserError(`首页没有这个区块：${String(item).slice(0, 40)}`);
    }
  }
  return HOME_PANELS.filter((key) => raw.includes(key));
}

/**
 * 检查更新用的 GitHub 令牌的规范化（去掉首尾空白）。strict（来自请求）时不是 GitHub 令牌的字符集与长度就报错，
 * 提示是不是没复制完整；否则（来自 config.json）静默丢弃，启动不因为一个字段坏了就失败。
 */
export function normalizeGithubToken(raw, strict = false) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  if (!GITHUB_TOKEN_PATTERN.test(value)) {
    if (strict) throw new UserError('GitHub 令牌的格式不对：只含字母、数字和下划线，20–255 位（例如 ghp_… 或 github_pat_…），请检查是否复制完整');
    return '';
  }
  return value;
}

/**
 * 派发偏好的规范化：{ antigravity: [模型…], codex: […], zcode: […] }，每个清单按顺序去重，空清单去掉。
 * strict（来自请求）时格式不对就报错；否则（来自 config.json）静默丢弃不合法的项，启动不因为一个字段坏了就失败。
 */
export function normalizeDispatchModels(raw, strict = false) {
  const fail = (message) => {
    if (strict) throw new UserError(message);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('派发偏好格式不正确');
    return {};
  }
  const out = {};
  for (const [key, list] of Object.entries(raw)) {
    if (!DISPATCH_AGENTS.includes(key)) {
      fail(`未知的 Agent：${String(key).slice(0, 40)}`);
      continue;
    }
    if (!Array.isArray(list)) {
      fail('每个 Agent 的模型清单必须是数组');
      continue;
    }
    const ids = [];
    for (const id of list) {
      if (typeof id !== 'string' || !MODEL_ID_RE.test(id)) {
        fail(`${key} 的模型名格式不正确`);
        continue;
      }
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length > MAX_DISPATCH_MODELS) fail(`每个 Agent 最多勾选 ${MAX_DISPATCH_MODELS} 个模型`);
    if (ids.length) out[key] = ids.slice(0, MAX_DISPATCH_MODELS);
  }
  return out;
}

/** 两份派发偏好是否一样（与键的顺序无关；同一个清单内顺序不同算不一样，第一个是默认模型）。 */
const sameDispatchModels = (a, b) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
};

/** 「模型与分工」里可按任务调配的三个任务（执行 Agent、模型与推理强度都可以换）。 */
export const DISPATCH_TASK_KEYS = Object.freeze(['implement', 'debug', 'review']);
/** 分工配置里的全部键：多一个 orchestrate（理解需求与统筹）——执行 Agent 固定为主 Agent，但用的模型与推理强度可以自己选。 */
export const DISPATCH_PLAN_KEYS = Object.freeze(['orchestrate', ...DISPATCH_TASK_KEYS]);
/** 推理强度：小写字母、最多 24 个字符（与各端的档位名一致）。 */
export const EFFORT_RE = /^[a-z]{1,24}$/;

/**
 * 分工配置的规范化：{ implement: { agent, model, effort }, … }。model / effort 为空串表示「不指定，沿用该端默认」。
 * strict（来自请求）时格式不对就报错；否则（来自 config.json）静默丢弃不合法的项，启动不因为一个字段坏了就失败。
 * orchestrate 的 agent 记的是保存时的主 Agent：之后换了主 Agent，这一项就不再适用（向导按默认推荐显示并写明原因）。
 */
export function normalizeDispatchPlan(raw, strict = false) {
  const fail = (message) => {
    if (strict) throw new UserError(message);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('分工配置格式不正确');
    return {};
  }
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!DISPATCH_PLAN_KEYS.includes(key)) {
      fail(`未知的任务：${String(key).slice(0, 40)}`);
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail(`${key} 的配置格式不正确`);
      continue;
    }
    if (!DISPATCH_AGENTS.includes(value.agent)) {
      fail(`${key} 的执行 Agent 不正确`);
      continue;
    }
    const model = value.model ?? '';
    if (typeof model !== 'string' || (model && !MODEL_ID_RE.test(model))) {
      fail(`${key} 的模型名格式不正确`);
      continue;
    }
    const effort = value.effort ?? '';
    if (typeof effort !== 'string' || (effort && !EFFORT_RE.test(effort))) {
      fail(`${key} 的推理强度格式不正确`);
      continue;
    }
    out[key] = { agent: value.agent, model, effort };
  }
  return out;
}

/** 两份分工配置是否一样（与键的顺序无关；同一任务内 agent / model / effort 都相同才算一样）。 */
const sameDispatchPlan = (a, b) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
};

/** 主目录下不允许当作记忆目录或项目目录的路径段。 */
const SENSITIVE_COMPONENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.gpg', '.netrc', '.zcode', '.codex', '.gemini', '.config', '.kube', '.docker', '.npm',
  'Library', '.Trash', 'node_modules', '.passwordstore', '.vault', '.pgp', '.pki', '.acme.sh', '.azure', 'secrets', 'credentials',
]);

/** 手动填写的目录需在根目录或一级子目录里带有其中一项，才视为项目目录。 */
const PROJECT_MARKERS = [
  '.git', '.hg', '.svn', 'package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'go.mod', 'Cargo.toml', 'pyproject.toml',
  'requirements.txt', 'Gemfile', 'composer.json', 'Makefile', 'CMakeLists.txt', 'deno.json', 'mix.exs', 'AGENTS.md', 'CLAUDE.md',
  '.claude', '.cursor', '.idea', '.vscode',
];

const lstat = (target) => {
  try { return fs.lstatSync(target); } catch { return null; }
};

const normalizeEol = (text) => text.replace(/\r\n/g, '\n');

// ---------------------------------------------------------------------------
// 模板
// ---------------------------------------------------------------------------
/** 写进各端指令文件的标记块；memoryDir 变化时内容随之变化，据此判断是否需要更新。 */
export function renderConventionBlock(memoryDir) {
  return [
    START_MARK,
    '## AI 共享记忆约定',
    '',
    `> 本区块由 Agent Board「记忆配置」维护，只更新两个标记之间的内容。共享记忆真相源：\`${memoryDir}\`。`,
    '',
    `- **开始任务前**：只读读取 \`${memoryDir}/MEMORY.md\`，按其中的「项目记忆索引」找到当前工作目录对应的项目档案（\`${memoryDir}/projects/<project>.md\`）并读取；动手改具体模块或涉及历史决策前，先按关键词检索 \`${memoryDir}/projects/_archive/<project>-handoff.md\`（及 \`-history.md\`，若有）并查阅「归档索引」中的设计文档 / OpenSpec，避免偏离原设计。`,
    // 分工路由只对 Antigravity 有 always_on 的插件规则；Codex / ZCode / Claude 当主 Agent 时只有这一条常驻指令能告诉它们「按路由派活」
    '- **按分工路由派活**：本机装有 Agent Board 的派发技能时（`~/.agents/skills` 里有 `delegate-to-codex` / `delegate-to-zcode`），开始任务前再读分工路由 `~/.agents/skills/delegate-to-codex/scripts/dispatch-plan.json` 或 `~/.agents/skills/delegate-to-zcode/scripts/dispatch-plan.json`（两份内容相同；Antigravity 读插件根目录的 `dispatch-plan.json`）里的 `effective`。`primaryAgent` 是你、且环境变量里没有 `AGENT_BOARD_DISPATCHED` 时，你就是主 Agent：路由给别的 Agent 的任务（开发实现、排查问题、代码评审）用对应派发技能派出去，只派一层；路由给自己的自己做；用户当面指定了谁来做的听用户的。',
    // 日期时间写在条目本身：看板只解析档案，不读各端的会话内容，写法与下面的 HANDOFF_RE 对应
    '- **完成里程碑或结束任务时**：把最新进展、commit 与待办追加到对应项目档案底部的「交接日志」，一行一条，写成 `- 2026-12-09 17:40:05 [ZCode]：关键结论…` 这样的形式（日期时间取本机时钟：写之前运行 `date "+%Y-%m-%d %H:%M:%S"`，Windows PowerShell 用 `Get-Date -Format "yyyy-MM-dd HH:mm:ss"`，不要估算；方括号里是来源工具 `Antigravity` / `Codex` / `ZCode` / `Claude`）；凡涉及生效设计定案、架构/契约约束、关键分支变化或新文档 / OpenSpec 路径，同步写进「架构基线」或「归档索引」，禁止只留交接日志；项目尚未建档时按档案结构新建并在 `MEMORY.md` 登记。',
    '- **归档与防丢失红线**：瘦身只允许将更早交接日志原样追加到 `projects/_archive/<project>-handoff.md`（最新一天不归档），或将已被取代的旧阶段状态原样迁入 `projects/_archive/<project>-history.md`；严禁为凑体积删减或压缩生效设计基线、未完成待办或设计文档 / OpenSpec 路径。',
    '- **事实与推断分离**：写明哪些已验证、哪些未验证或待办；已 push 的 commit 不等于线上已部署。',
    `- **安全红线**：严禁把任何密码、Token、API Key 或私有凭证写入 \`${memoryDir}\`；引用记忆时只取与当前任务相关的内容。`,
    END_MARK,
  ].join('\n');
}

/**
 * 交接日志里一条记录的写法，与托管块教各端写的一致：`- 日期 [时间] [工具]：正文`。
 * 时间是后加的约定：此前各端只写日期，所以可有可无——写了就交给「最近交接」显示与排序，没写照旧只有日期。
 */
export const HANDOFF_RE = /^\s*[-*]\s+`?(\d{4}-\d{2}-\d{2})(?:`?[T\s]+`?(\d{2}:\d{2})(?::(\d{2}))?)?`?\s+`?\[([^\]\n]{1,24})\]`?\s*[：:]\s*(.+)$/;

/** 解析一行交接日志：不是记录返回 null；是则给出日期、时间（没写为 null）、原始工具名与正文，都不做加工。 */
export function parseHandoff(line) {
  const match = HANDOFF_RE.exec(line);
  if (!match) return null;
  return { date: match[1], time: match[2] ? (match[3] ? `${match[2]}:${match[3]}` : match[2]) : null, tool: match[4], text: match[5] };
}

/** 新建记忆目录时写入的 MEMORY.md；已有项目档案会直接登记进索引。 */
export function renderMemoryIndex(memoryDir, projectFiles = []) {
  const rows = projectFiles.map((name) => `| ${name} | — | [projects/${name}.md](projects/${name}.md) |`);
  return [
    '# AI Shared Memory',
    '',
    `> 本目录 \`${memoryDir}\` 是各 AI 工具共同读写的共享记忆真相源，由 Agent Board 初始化。`,
    '> **严禁**把任何密码、Token、OAuth 凭证、完整 API Key 或敏感连接串写入本目录。',
    '',
    '## 1. 用户画像与全局偏好',
    '',
    '- **语言偏好**：默认使用简体中文进行对话、编写实现计划、任务清单和代码解释。',
    '- **事实与推断分离**：动手前先核对仓库、分支和环境；区分「已验证」「推测 / 建议」与「未验证 / 待办」。',
    '',
    '## 2. 项目记忆索引',
    '',
    '切换项目或开始新对话时，按当前工作目录加载对应的项目档案。项目档案一个项目一个文件，放在 `projects/` 下，',
    '依次包含：架构基线与核心边界、最新代码与分支状态、未验证与待办事项、交接日志。',
    '',
    '<!-- 表格每行：| 项目 / 主题 | 本地主要路径 | [projects/<name>.md](projects/<name>.md) | -->',
    '',
    '| 项目 / 主题 | 本地主要路径 | 共享记忆文件 |',
    '| :--- | :--- | :--- |',
    ...(rows.length ? rows : []),
    '',
    '## 3. 跨工具记忆同步约定',
    '',
    '- **开始任务前**：先读取本文件与当前项目对应的 `projects/<name>.md`。',
    '- **阶段完成 / 准备切换软件前**：更新对应项目档案的当前状态、已验证 / 未验证事项与下一步待办。',
    '- 在项目档案底部的「交接日志」追加一条带日期时间（`YYYY-MM-DD HH:mm:ss`，取本机时钟）、来源工具（`[Antigravity]` / `[Codex]` / `[ZCode]` / `[Claude]`）和关键结论的简明记录。',
    '- 定期合并过时状态，保持每个项目档案精炼可读。',
    '',
    '## 4. 交接日志',
    '',
    '<!-- 全局记录写在这里：- `YYYY-MM-DD HH:mm:ss` `[工具]`：结论 -->',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 标记块：定位、判断、幂等替换
// ---------------------------------------------------------------------------
const START_TOKEN = /<!--[ \t]*ai-memory:start[ \t]*-->/g;
const END_TOKEN = /<!--[ \t]*ai-memory:end[ \t]*-->/g;

/** 标记必须成对且按 start → end 出现；出现嵌套、落单时视为损坏并拒绝改动。 */
export function locateBlocks(text) {
  const tokens = [];
  for (const match of text.matchAll(START_TOKEN)) tokens.push({ kind: 'start', at: match.index, end: match.index + match[0].length });
  for (const match of text.matchAll(END_TOKEN)) tokens.push({ kind: 'end', at: match.index, end: match.index + match[0].length });
  tokens.sort((a, b) => a.at - b.at);
  const blocks = [];
  let open = null;
  for (const token of tokens) {
    if (token.kind === 'start') {
      if (open) return { blocks: [], broken: true };
      open = token;
    } else if (open) {
      blocks.push({ start: open.at, end: token.end });
      open = null;
    } else {
      return { blocks: [], broken: true };
    }
  }
  return { blocks, broken: Boolean(open) };
}

/** 标记独占一行时把范围扩到整行（含行尾换行）；标记与其他内容同行时只取标记本身。 */
function expandToLines(text, block) {
  let { start } = block;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  if (!text.slice(lineStart, start).trim()) start = lineStart;
  let { end } = block;
  let cursor = end;
  while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\r')) cursor += 1;
  if (cursor < text.length && text[cursor] === '\n') end = cursor + 1;
  else if (cursor >= text.length) end = cursor;
  return { start, end };
}

/** absent：没有约定；manual：手工写过约定但没有标记块（不改动）；managed：由标记块托管。 */
export function inspectInstruction(text, memoryDir) {
  const { blocks, broken } = locateBlocks(text);
  if (broken) return { state: 'broken', upToDate: false };
  if (blocks.length) {
    const current = normalizeEol(text.slice(blocks[0].start, blocks[0].end)).trim();
    const upToDate = blocks.length === 1 && current === normalizeEol(renderConventionBlock(memoryDir)).trim();
    return { state: 'managed', upToDate };
  }
  return CONVENTION_RE.test(text) ? { state: 'manual', upToDate: false } : { state: 'absent', upToDate: false };
}

/** 把 block 写入 text：已有标记块就原位替换（多余的重复块一并去掉），没有就追加到末尾；换行符跟随原文件。 */
export function applyBlock(text, block) {
  const { blocks, broken } = locateBlocks(text);
  if (broken) throw new UserError('标记块不成对（缺少 ai-memory:start 或 ai-memory:end），已中止，请先手动修复');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const body = block.replace(/\n/g, eol);
  if (!blocks.length) {
    const head = text.replace(/\s+$/, '');
    return head ? `${head}${eol}${eol}${body}${eol}` : `${body}${eol}`;
  }
  const ranges = blocks.map((item) => expandToLines(text, item)).sort((a, b) => a.start - b.start);
  let out = text;
  for (let index = ranges.length - 1; index >= 0; index--) out = out.slice(0, ranges[index].start) + out.slice(ranges[index].end);
  return out.slice(0, ranges[0].start) + body + eol + out.slice(ranges[0].start);
}

function atomicWrite(file, data, mode) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件尚未生成 */ }
    throw err;
  }
}

/**
 * 把指令文件更新为 next。内容相同则不写；首次修改已有文件前留一份 .bak，
 * 之后的修改不再覆盖备份，让 .bak 始终是工具介入前的原文。
 */
export function commitInstruction(file, next) {
  const before = lstat(file);
  const prev = before ? fs.readFileSync(file, 'utf8') : null;
  if (prev === next) return { outcome: 'unchanged', backup: null };
  let backup = null;
  if (prev !== null) {
    const mode = before.mode & 0o777;
    const bak = `${file}.bak`;
    try {
      fs.writeFileSync(bak, prev, { mode, flag: 'wx' });
      backup = bak;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  atomicWrite(file, next, prev !== null ? before.mode & 0o777 : 0o644);
  return { outcome: prev === null ? 'created' : 'updated', backup };
}

// ---------------------------------------------------------------------------
// 路径白名单
// ---------------------------------------------------------------------------
function createPathPolicy(home) {
  let realHome;
  try { realHome = fs.realpathSync.native(home); } catch { realHome = path.resolve(home); }

  // 展示、落盘与读写都用用户填写的主目录形式；真实路径只用于安全校验
  const parseInput = (raw) => {
    if (typeof raw !== 'string') return { ok: false, reason: '路径格式不正确' };
    let text = raw.trim();
    if (text === '~' || text.startsWith('~/')) text = path.join(home, text.slice(1));
    if (!text) return { ok: false, reason: '路径不能为空' };
    if (text.length > 1024 || text.includes('\0')) return { ok: false, reason: '路径过长或包含非法字符' };
    if (!path.isAbsolute(text)) return { ok: false, reason: '必须填写绝对路径' };
    if (text.split('/').some((part) => part === '..')) return { ok: false, reason: '路径不能包含「..」' };
    const clean = path.resolve(text);
    if (clean === '/') return { ok: false, reason: '不能使用根目录' };
    return { ok: true, path: clean };
  };

  const checkReal = (real) => {
    const rel = path.relative(realHome, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: '路径必须位于当前用户主目录内' };
    const hit = rel.split(path.sep).find((part) => SENSITIVE_COMPONENTS.has(part));
    if (hit) return { ok: false, reason: `不允许使用目录：${hit}` };
    return { ok: true };
  };

  /** 找到第一个存在的上级并解析真实路径，再判断它是否仍在主目录内（符号链接指到外面也会被拦下）。 */
  const resolve = (clean, allowCreate) => {
    let cursor = clean;
    const missing = [];
    for (;;) {
      if (fs.existsSync(cursor)) break;
      const parent = path.dirname(cursor);
      if (parent === cursor) return { ok: false, reason: '无法访问该路径' };
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
    let realBase;
    try { realBase = fs.realpathSync.native(cursor); } catch { return { ok: false, reason: '无法解析真实路径' }; }
    const real = missing.length ? path.join(realBase, ...missing) : realBase;
    const check = checkReal(real);
    if (!check.ok) return check;
    if (!missing.length) return { ok: true, path: clean, real, exists: true };
    if (!allowCreate) return { ok: false, reason: '目录不存在' };
    if (missing.length > 1) return { ok: false, reason: '上级目录不存在，请先创建它' };
    return { ok: true, path: clean, real, exists: false };
  };

  const canWrite = (dir) => {
    try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; }
  };

  return {
    realHome,
    parseInput,
    canWrite,
    checkReal,

    resolveMemoryDir(raw) {
      const parsed = parseInput(raw);
      if (!parsed.ok) return parsed;
      const res = resolve(parsed.path, true);
      if (!res.ok) return res;
      if (res.exists && !fs.statSync(res.path).isDirectory()) return { ok: false, reason: '该路径不是目录' };
      return { ...res, writable: canWrite(res.exists ? res.path : path.dirname(res.path)) };
    },

    /** trusted：来自 ZCode 最近项目 / 任务工作区的目录，免查项目标志；手动填写的必须带有标志。 */
    resolveProjectDir(raw, trusted = false) {
      const parsed = parseInput(raw);
      if (!parsed.ok) return parsed;
      const res = resolve(parsed.path, false);
      if (!res.ok) return res;
      if (!fs.statSync(res.path).isDirectory()) return { ok: false, reason: '该路径不是目录' };
      let marker = null;
      try {
        const entries = fs.readdirSync(res.path, { withFileTypes: true }).slice(0, 300);
        const isMarker = (name) => PROJECT_MARKERS.includes(name) || /\.sln$|\.csproj$/i.test(name);
        const direct = entries.find((entry) => isMarker(entry.name));
        if (direct) marker = direct.name;
        else {
          for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            let child;
            try { child = fs.readdirSync(path.join(res.path, entry.name)); } catch { continue; }
            const hit = child.find(isMarker);
            if (hit) { marker = `${entry.name}/${hit}`; break; }
          }
        }
      } catch { marker = null; }
      if (!marker && !trusted) return { ok: false, reason: '未识别为项目目录：根目录或一级子目录需包含 .git、package.json、AGENTS.md 等标志' };
      return { ...res, marker };
    },

    instructionFile(projectReal, fileName) {
      const file = path.join(projectReal, fileName);
      const st = lstat(file);
      if (st?.isSymbolicLink()) return { ok: false, file, reason: '文件是符号链接，不改动' };
      if (st && !st.isFile()) return { ok: false, file, reason: '不是普通文件' };
      if (st && st.size > MAX_INSTRUCTION_BYTES) return { ok: false, file, reason: '文件超过 2MB，不改动' };
      return { ok: true, file };
    },
  };
}

// ---------------------------------------------------------------------------
// 配置中心
// ---------------------------------------------------------------------------
/**
 * @param {object} options
 * @param {string} options.home 用户主目录
 * @param {string} options.boardDir 本看板目录（config.json 所在处）
 * @param {(file: string) => void} [options.readGuard] 读取前的统一拦截（拒绝疑似凭据文件）
 * @param {() => string[]} [options.taskWorkspaces] 任务索引里出现过的项目目录
 * @param {() => void} [options.onMemoryDirChanged] 记忆目录切换后的回调（清缓存等）
 */
export function createMemoryConfig({ home, boardDir, readGuard = () => {}, taskWorkspaces = () => [], onMemoryDirChanged = () => {} }) {
  const policy = createPathPolicy(home);
  let dispatchModels = {};
  let dispatchPlan = {};
  let primaryAgent = null;
  let hiddenAgents = [];
  let hiddenAgentsError = null;
  // 首页上隐藏的区块（config.json 的 hiddenPanels）：快照每一拍都带上，页面据此藏起「共享记忆」栏
  let hiddenPanels = [];
  // 看板自己检查 / 下载更新用的 GitHub 令牌（config.json 的 githubToken）：只交给更新器放进请求头，不进任何返回值
  let githubToken = '';
  // 四步实际分工由向导算（server.mjs 建好向导后注册）：镜像分工路由时带上，主 Agent 据此决定自己做还是派发。
  // 算不出来时沿用同一主 Agent 下上一次的结果，免得一次读日志失败就把路由文件里的 effective 清掉；换了主 Agent 就作废。
  let effectivePlanProvider = null;
  let lastEffective = null;
  const effectivePlan = () => {
    if (!primaryAgent || !effectivePlanProvider) return null;
    try {
      lastEffective = effectivePlanProvider();
    } catch { /* 向导读目录失败等：沿用上一次的 */ }
    return lastEffective;
  };
  const skillsInstaller = createSkillsInstaller({
    home, dispatchModels: () => dispatchModels, primaryAgent: () => primaryAgent, dispatchPlan: () => dispatchPlan, effectivePlan,
  });
  const settingsFile = path.join(boardDir, 'config.json');
  const defaultMemoryDir = path.join(home, '.ai-memory');
  let memoryDir = defaultMemoryDir;
  let settingsError = null;

  const readText = (file) => {
    readGuard(file);
    return fs.readFileSync(file, 'utf8');
  };

  // config.json 里只认下面这些字段；没写记忆目录（或文件还不存在）就用默认目录，不算错误
  try {
    const saved = JSON.parse(readText(settingsFile));
    if (typeof saved?.memoryDir === 'string' && saved.memoryDir.trim()) {
      const res = policy.resolveMemoryDir(saved.memoryDir);
      if (!res.ok) settingsError = `config.json 里的记忆目录无效（${res.reason}），已回退到默认目录`;
      else memoryDir = res.path;
    }
    if (PRIMARY_AGENTS.includes(saved?.primaryAgent)) primaryAgent = saved.primaryAgent;
    dispatchModels = normalizeDispatchModels(saved?.dispatchModels);
    dispatchPlan = normalizeDispatchPlan(saved?.dispatchPlan);
    hiddenAgents = normalizeHiddenAgents(saved?.hiddenAgents);
    hiddenPanels = normalizeHiddenPanels(saved?.hiddenPanels);
    githubToken = normalizeGithubToken(saved?.githubToken);
    // 全部隐藏会让首页一列不剩：当作没保存过（全部展示），并在「首页展示」里说明
    if (hiddenAgents.length >= BOARD_AGENTS.length) {
      hiddenAgents = [];
      hiddenAgentsError = 'config.json 里把全部 Agent 都设成了隐藏，已回退到全部展示';
    }
  } catch (err) {
    if (err.code !== 'ENOENT') settingsError = 'config.json 无法解析，已回退到默认目录';
  }

  /** 整份读写、只覆盖传入的字段（omit 里的字段删掉）：记忆目录、主 Agent、派发偏好、分工配置、首页展示与 GitHub 令牌互不覆盖。
   *  写入后文件里带着令牌时，权限收紧为仅本用户可读写（macOS / Linux 上生效）。 */
  function saveSettings(patch, omit = []) {
    let current = null;
    try { current = JSON.parse(readText(settingsFile)); } catch { current = null; }
    const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    for (const key of omit) delete base[key];
    const next = { ...base, ...patch };
    atomicWrite(settingsFile, `${JSON.stringify(next, null, 2)}\n`, next.githubToken ? 0o600 : 0o644);
  }

  /** 给页面看的令牌状态：有没有、从哪来（环境变量优先）。令牌本身绝不在这里出现。 */
  const githubTokenStatus = () => {
    const envName = GITHUB_TOKEN_ENV_VARS.find((name) => process.env[name]?.trim()) ?? null;
    return { saved: Boolean(githubToken), source: envName ? 'env' : githubToken ? 'config' : null, envName };
  };

  function describeFile(file) {
    const st = lstat(file);
    const base = { path: file, exists: Boolean(st), sizeBytes: st?.size ?? 0, mtimeMs: st?.mtimeMs ?? null };
    if (!st) return { ...base, state: 'absent', upToDate: false };
    if (st.isSymbolicLink()) return { ...base, state: 'symlink', upToDate: false, note: '文件是符号链接，不改动' };
    if (!st.isFile()) return { ...base, state: 'notfile', upToDate: false, note: '不是普通文件' };
    if (st.size > MAX_INSTRUCTION_BYTES) return { ...base, state: 'toolarge', upToDate: false, note: '文件超过 2MB，不改动' };
    try {
      return { ...base, ...inspectInstruction(readText(file), memoryDir) };
    } catch (err) {
      return { ...base, state: 'unreadable', upToDate: false, note: `无法读取：${err.message}` };
    }
  }

  // write：文件不存在；update：托管块与当前模板不一致；adopt：已有手工写的约定，可在保留原文的前提下追加托管块
  const actionOf = (info) => (info.state === 'absent' ? 'write' : info.state === 'manual' ? 'adopt' : info.state === 'managed' && !info.upToDate ? 'update' : null);
  /** 各端统一的接入状态：state / action 与按钮一一对应，页面不必再按端区分。 */
  const channelOf = (info) => ({ state: info.state, upToDate: info.upToDate, action: actionOf(info), note: info.note ?? null, file: { path: info.path, exists: info.exists, mtimeMs: info.mtimeMs ?? null } });

  /** ZCode 设置里只取项目路径；其余字段解析后即丢弃，不输出。 */
  function readSettingProjects() {
    const file = path.join(home, '.zcode', 'v2', 'setting.json');
    const st = lstat(file);
    if (!st || st.size > SETTING_MAX_BYTES) return { file, exists: Boolean(st), items: [], error: null };
    let data;
    try { data = JSON.parse(readText(file)); } catch (err) {
      return { file, exists: true, items: [], error: `无法解析：${err.message}` };
    }
    const items = [];
    const push = (value, source) => {
      if (typeof value !== 'string' || !path.isAbsolute(value) || items.some((item) => item.path === value)) return;
      items.push({ path: path.resolve(value), source });
    };
    if (Array.isArray(data?.recentProjects)) for (const value of data.recentProjects) push(value, 'recentProjects');
    if (Array.isArray(data?.lastWorkspaceSession)) for (const entry of data.lastWorkspaceSession) if (entry && typeof entry === 'object') push(entry.workspacePath, 'session');
    return { file, exists: true, items, error: null };
  }

  /** 最近项目候选：setting.json 的 recentProjects / lastWorkspaceSession + 任务索引里出现过的目录，去重。 */
  function knownProjects() {
    const setting = readSettingProjects();
    const items = [...setting.items];
    for (const value of taskWorkspaces()) {
      if (typeof value !== 'string' || !path.isAbsolute(value) || items.some((item) => item.path === path.resolve(value))) continue;
      items.push({ path: path.resolve(value), source: 'tasks' });
    }
    return { setting, items };
  }

  function describeProjects(known) {
    // 候选项目（最近项目 / 任务工作区）免查项目标志；手动输入的必须带有标志
    const trusted = new Set(known.items.filter((item) => item.source !== 'manual').map((item) => item.path));
    return known.items.map((item) => {
      const res = policy.resolveProjectDir(item.path, trusted.has(item.path));
      const base = { path: item.path, source: item.source, valid: res.ok, reason: res.ok ? null : res.reason };
      if (!res.ok) return { ...base, files: null };
      return {
        ...base,
        marker: res.marker,
        files: Object.fromEntries(Object.entries(PROJECT_FILES).map(([kind, fileName]) => {
          const target = policy.instructionFile(res.path, fileName);
          const info = target.ok ? describeFile(target.file) : { path: target.file, exists: Boolean(lstat(target.file)), state: 'refused', note: target.reason, upToDate: false };
          return [kind, { ...info, action: actionOf(info) }];
        })),
      };
    });
  }

  /** @param {string[]} extraProjects 页面上手动输入的项目路径（仅接受绝对路径），只做检测，不保存 */
  function inspect(extraProjects = []) {
    const dirRes = policy.resolveMemoryDir(memoryDir);
    const memoryMd = path.join(memoryDir, 'MEMORY.md');
    const projectsDir = path.join(memoryDir, 'projects');
    const dirOk = dirRes.ok && dirRes.exists;
    const missing = [];
    if (!dirOk) missing.push('dir');
    if (!lstat(memoryMd)?.isFile()) missing.push('memoryMd');
    if (!lstat(projectsDir)?.isDirectory()) missing.push('projects');
    const gemini = path.join(home, GLOBAL_TARGETS.antigravity.dir, GLOBAL_TARGETS.antigravity.file);
    const codex = path.join(home, GLOBAL_TARGETS.codex.dir, GLOBAL_TARGETS.codex.file);
    const plugin = path.join(home, '.gemini', ...PLUGIN_RULE);
    const pluginStat = lstat(plugin);
    let pluginHas = false;
    if (pluginStat?.isFile() && pluginStat.size <= MAX_INSTRUCTION_BYTES) {
      try { pluginHas = CONVENTION_RE.test(readText(plugin)); } catch { pluginHas = false; }
    }
    const pluginEnabled = Boolean(pluginStat?.isFile()) && pluginHas;
    const geminiInfo = describeFile(gemini);
    const codexInfo = describeFile(codex);
    const zcodeInfo = describeFile(path.join(home, GLOBAL_TARGETS.zcode.dir, GLOBAL_TARGETS.zcode.file));
    const claudeInfo = describeFile(path.join(home, GLOBAL_TARGETS.claude.dir, GLOBAL_TARGETS.claude.file));
    const skills = skillsInstaller.inspect(memoryDir);
    const pluginRule = skills.items.find((item) => item.id === 'shared-memory-rule') ?? null;
    const known = knownProjects();
    for (const raw of extraProjects.slice(0, MAX_MANUAL_PROJECTS)) {
      const parsed = policy.parseInput(raw);
      if (!parsed.ok || known.items.some((item) => item.path === parsed.path)) continue;
      known.items.push({ path: parsed.path, source: 'manual' });
    }

    return {
      memoryDir,
      defaultMemoryDir,
      isDefault: memoryDir === defaultMemoryDir,
      settingsFile,
      settingsError,
      primaryAgent,
      // 用户保存的派发偏好：{ antigravity: [模型…], codex: […], zcode: […] }，顺序即优先级
      dispatchModels: { ...dispatchModels },
      // 用户保存的分工配置（只含调配过的任务）：{ implement: { agent, model, effort }, … }
      dispatchPlan: { ...dispatchPlan },
      // 首页上隐藏的 Agent（看板自己的设置，不写进任何 Agent 的文件）；hiddenAgentsError：保存的值不合法、已回退时的说明
      hiddenAgents: [...hiddenAgents],
      hiddenAgentsError,
      // 首页上隐藏的区块（「记忆配置 → 5. Agent 接入 → 首页展示」里取消勾选的）：目前只有 'memory'（共享记忆栏）
      hiddenPanels: [...hiddenPanels],
      // 检查更新用的 GitHub 令牌：{ saved, source: 'env' | 'config' | null, envName }——只告诉页面有没有、从哪来
      githubToken: githubTokenStatus(),
      memory: {
        dir: memoryDir,
        exists: dirOk,
        writable: dirRes.ok ? dirRes.writable : false,
        invalidReason: dirRes.ok ? null : dirRes.reason,
        missing,
        memoryMd: { path: memoryMd, exists: Boolean(lstat(memoryMd)?.isFile()), mtimeMs: lstat(memoryMd)?.mtimeMs ?? null },
        projects: { path: projectsDir, exists: Boolean(lstat(projectsDir)?.isDirectory()) },
      },
      targets: {
        antigravity: {
          plugin: { path: plugin, exists: Boolean(pluginStat?.isFile()), hasConvention: pluginHas, enabled: pluginEnabled },
          gemini: { ...geminiInfo, action: pluginEnabled && geminiInfo.state === 'absent' ? null : actionOf(geminiInfo), needed: !pluginEnabled },
        },
        codex: { ...codexInfo, action: actionOf(codexInfo) },
        zcode: { global: { ...zcodeInfo, action: actionOf(zcodeInfo), hasConvention: zcodeInfo.state === 'manual' || zcodeInfo.state === 'managed' } },
        claude: { ...claudeInfo, action: actionOf(claudeInfo) },
      },
      // 各端同一套状态，页面按同一种卡片展示。state 见 inspectInstruction；action 是页面上那颗按钮要做的事
      // （write 写入约定 / adopt 追加托管块 / update 更新托管块）；Antigravity 经技能包接入时 action 为 null，要更新走技能包安装。
      // Claude Code 只在这里出现：它不参与主 Agent、分工与派发，看板也不监控它的会话。
      agents: {
        antigravity: pluginEnabled
          ? { channel: 'plugin', state: 'managed', upToDate: pluginRule?.status === 'up-to-date', action: null, file: { path: plugin, exists: true } }
          : { channel: 'file', ...channelOf(geminiInfo) },
        codex: { channel: 'file', ...channelOf(codexInfo) },
        zcode: { channel: 'file', ...channelOf(zcodeInfo) },
        claude: { channel: 'file', ...channelOf(claudeInfo) },
      },
      projects: {
        setting: { path: known.setting.file, exists: known.setting.exists, error: known.setting.error },
        items: describeProjects(known),
      },
      skills,
      blockPreview: renderConventionBlock(memoryDir),
    };
  }

  function normalizeAction(body) {
    const action = body.action;
    if (action === 'set-memory-dir') {
      if (typeof body.dir !== 'string') throw new UserError('缺少目录路径');
      return { action, dir: body.dir };
    }
    if (action === 'init-memory') return { action };
    if (action === 'set-primary-agent') {
      if (!PRIMARY_AGENTS.includes(body.agent)) throw new UserError('未知的主 Agent');
      return { action, agent: body.agent };
    }
    if (action === 'set-dispatch-models') {
      // 整份替换：页面上每次都提交完整的勾选结果
      return { action, models: normalizeDispatchModels(body.models, true) };
    }
    if (action === 'set-dispatch-plan') {
      // 整份替换：页面上每次都提交完整的调配结果（只含与默认推荐不同的任务）
      return { action, plan: normalizeDispatchPlan(body.plan, true) };
    }
    if (action === 'set-hidden-agents') {
      // 整份替换：页面上每次都提交完整的勾选结果（被隐藏的那些）；全部隐藏会让首页一列不剩
      const agents = normalizeHiddenAgents(body.agents, true);
      if (agents.length >= BOARD_AGENTS.length) throw new UserError('首页至少保留一个 Agent');
      return { action, agents };
    }
    if (action === 'set-hidden-panels') {
      // 整份替换：页面上每次都提交完整的结果（被隐藏的那些区块）
      return { action, panels: normalizeHiddenPanels(body.panels, true) };
    }
    if (action === 'set-github-token') {
      const token = normalizeGithubToken(body.token, true);
      if (!token) throw new UserError('请填写 GitHub 令牌');
      return { action, token };
    }
    if (action === 'clear-github-token') return { action };
    if (action === 'write-global') {
      if (!Object.hasOwn(GLOBAL_TARGETS, body.target)) throw new UserError('未知的写入目标');
      return { action, target: body.target };
    }
    if (action === 'write-projects') {
      if (!Array.isArray(body.projects) || !body.projects.length || body.projects.length > 20) throw new UserError('请选择 1–20 个项目');
      const files = [...new Set((Array.isArray(body.files) ? body.files : []).filter((kind) => Object.hasOwn(PROJECT_FILES, kind)))];
      if (!files.length) throw new UserError('请选择要写入的文件（AGENTS.md / CLAUDE.md）');
      const projects = [...new Set(body.projects.filter((item) => typeof item === 'string'))];
      if (!projects.length) throw new UserError('项目路径格式不正确');
      return { action, projects, files };
    }
    if (action === 'install-skills') {
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 10) throw new UserError('请选择要安装的技能包');
      const items = [...new Set(body.items.filter((item) => typeof item === 'string'))];
      if (!items.length) throw new UserError('技能包参数格式不正确');
      return { action, items, overwrite: Boolean(body.overwrite) };
    }
    throw new UserError('未知的操作');
  }

  function writeGlobal(file) {
    const info = describeFile(file);
    if (info.state === 'broken') return { file, outcome: 'failed', message: '标记块不成对，已中止，请先手动修复' };
    if (['symlink', 'notfile', 'toolarge', 'unreadable'].includes(info.state)) return { file, outcome: 'skipped', message: info.note };
    if (!info.exists) fs.mkdirSync(path.dirname(file), { recursive: true });
    const next = applyBlock(info.exists ? readText(file) : '', renderConventionBlock(memoryDir));
    const result = commitInstruction(file, next);
    return { file, ...result, message: result.outcome === 'unchanged' ? '内容已是最新，未写入' : null };
  }

  function apply(body) {
    const action = normalizeAction(body);
    const results = [];
    if (action.action === 'set-memory-dir') {
      const res = policy.resolveMemoryDir(action.dir);
      if (!res.ok) throw new UserError(res.reason);
      if (res.path === memoryDir) results.push({ action: action.action, file: memoryDir, outcome: 'unchanged', message: '与当前目录相同' });
      else {
        saveSettings({ memoryDir: res.path });
        memoryDir = res.path;
        settingsError = null;
        onMemoryDirChanged();
        results.push({ action: action.action, file: memoryDir, outcome: 'updated', message: res.exists ? '已切换记忆目录' : '已切换记忆目录（目录尚不存在，可初始化标准模板）' });
      }
      return results;
    }
    if (action.action === 'set-primary-agent') {
      if (primaryAgent === action.agent) results.push({ action: action.action, outcome: 'unchanged', message: '主 Agent 未变' });
      else {
        saveSettings({ primaryAgent: action.agent });
        primaryAgent = action.agent;
        settingsError = null;
        lastEffective = null;
        results.push({ action: action.action, agent: action.agent, file: settingsFile, outcome: 'updated', message: '已保存主 Agent' });
        // 分工路由文件里记着主 Agent 与四步实际分工：切换后同步镜像到各安装位置（装了技能包才会写）
        for (const planRes of skillsInstaller.writeDispatchPlans(memoryDir)) results.push({ action: action.action, ...planRes });
      }
      return results;
    }
    if (action.action === 'set-dispatch-models') {
      if (sameDispatchModels(dispatchModels, action.models)) results.push({ action: action.action, outcome: 'unchanged', message: '派发偏好未变' });
      else {
        saveSettings({ dispatchModels: action.models });
        dispatchModels = action.models;
        settingsError = null;
        results.push({ action: action.action, file: settingsFile, outcome: 'updated', message: '已保存派发偏好' });
      }
      // 已安装的派发技能包里各镜像一份（派发脚本运行时读它）；每个安装位置、每端一条结果，包没装时不写
      for (const agent of ['codex', 'zcode']) {
        for (const res of skillsInstaller.writeDispatchPreferences(agent, memoryDir)) results.push({ action: action.action, agent, ...res });
      }
      return results;
    }
    if (action.action === 'set-dispatch-plan') {
      if (sameDispatchPlan(dispatchPlan, action.plan)) results.push({ action: action.action, outcome: 'unchanged', message: '分工配置未变' });
      else {
        saveSettings({ dispatchPlan: action.plan });
        dispatchPlan = action.plan;
        settingsError = null;
        results.push({ action: action.action, file: settingsFile, outcome: 'updated', message: '已保存分工配置' });
      }
      // 各安装位置再镜像一份路由文件（装了技能包才会写）；没装时不写
      for (const res of skillsInstaller.writeDispatchPlans(memoryDir)) results.push({ action: action.action, ...res });
      return results;
    }
    if (action.action === 'set-hidden-agents') {
      if (JSON.stringify(hiddenAgents) === JSON.stringify(action.agents)) results.push({ action: action.action, outcome: 'unchanged', message: '首页展示未变' });
      else {
        saveSettings({ hiddenAgents: action.agents });
        hiddenAgents = action.agents;
        hiddenAgentsError = null;
        results.push({ action: action.action, file: settingsFile, outcome: 'updated', message: hiddenAgents.length ? `首页已隐藏 ${hiddenAgents.length} 个 Agent` : '首页已恢复全部展示' });
      }
      return results;
    }
    // 首页上隐藏的区块（目前只有「共享记忆」栏）：只是不显示，记忆目录照常读取，各端照常读写
    if (action.action === 'set-hidden-panels') {
      const same = hiddenPanels.length === action.panels.length && hiddenPanels.every((key, index) => key === action.panels[index]);
      if (same) results.push({ action: action.action, outcome: 'unchanged', message: '首页展示的区块未变' });
      else {
        saveSettings({ hiddenPanels: action.panels });
        hiddenPanels = action.panels;
        results.push({ action: action.action, file: settingsFile, outcome: 'updated', message: hiddenPanels.length ? `首页已隐藏 ${hiddenPanels.map((key) => PANEL_LABEL[key]).join('、')}` : '首页已恢复显示全部区块' });
      }
      return results;
    }
    // 保存 / 清除 GitHub 令牌：结果里只有文件路径和一句话，令牌本身不回显
    if (action.action === 'set-github-token') {
      if (githubToken === action.token) results.push({ action: action.action, outcome: 'unchanged', message: '这个令牌已经保存过' });
      else {
        saveSettings({ githubToken: action.token });
        githubToken = action.token;
        settingsError = null;
        results.push({ action: action.action, file: settingsFile, outcome: 'updated', message: '已保存 GitHub 令牌' });
      }
      return results;
    }
    if (action.action === 'clear-github-token') {
      if (!githubToken) results.push({ action: action.action, outcome: 'unchanged', message: '没有保存过 GitHub 令牌' });
      else {
        saveSettings({}, ['githubToken']);
        githubToken = '';
        results.push({ action: action.action, file: settingsFile, outcome: 'updated', message: '已清除保存的 GitHub 令牌' });
      }
      return results;
    }
    if (action.action === 'init-memory') {
      const res = policy.resolveMemoryDir(memoryDir);
      if (!res.ok) throw new UserError(res.reason);
      if (!res.exists) {
        fs.mkdirSync(memoryDir);
        results.push({ action: action.action, file: memoryDir, outcome: 'created', message: '已创建目录' });
      }
      const projectsDir = path.join(memoryDir, 'projects');
      if (!lstat(projectsDir)?.isDirectory()) {
        fs.mkdirSync(projectsDir);
        results.push({ action: action.action, file: projectsDir, outcome: 'created', message: '已创建 projects/ 目录' });
      }
      const memoryMd = path.join(memoryDir, 'MEMORY.md');
      if (!lstat(memoryMd)?.isFile()) {
        const existing = (fs.readdirSync(projectsDir).filter((name) => name.endsWith('.md') && lstat(path.join(projectsDir, name))?.isFile())).map((name) => name.replace(/\.md$/, ''));
        atomicWrite(memoryMd, renderMemoryIndex(memoryDir, existing), 0o644);
        results.push({ action: action.action, file: memoryMd, outcome: 'created', message: '已写入标准模板' });
      }
      if (!results.length) results.push({ action: action.action, file: memoryDir, outcome: 'unchanged', message: '目录结构已完整，未写入' });
      onMemoryDirChanged();
      return results;
    }
    if (action.action === 'write-global') {
      const { dir, file } = GLOBAL_TARGETS[action.target];
      results.push({ action: action.action, target: action.target, ...writeGlobal(path.join(home, dir, file)) });
      return results;
    }
    if (action.action === 'install-skills') {
      try {
        return skillsInstaller.install({ items: action.items, overwrite: action.overwrite, memoryDir });
      } catch (err) {
        if (err instanceof SkillsError) throw new UserError(err.message);
        throw err;
      }
    }
    // write-projects
    const known = knownProjects();
    const trusted = new Set(known.items.map((item) => item.path));
    for (const raw of action.projects) {
      const res = policy.resolveProjectDir(raw, trusted.has(path.resolve(raw)));
      if (!res.ok) {
        results.push({ action: action.action, file: raw, outcome: 'skipped', message: res.reason });
        continue;
      }
      for (const kind of action.files) {
        const target = policy.instructionFile(res.path, PROJECT_FILES[kind]);
        if (!target.ok) {
          results.push({ action: action.action, file: target.file, outcome: 'skipped', message: target.reason });
          continue;
        }
        results.push({ action: action.action, project: res.path, file: target.file, ...writeGlobal(target.file) });
      }
    }
    return results;
  }

  return {
    memoryDir: () => memoryDir,
    memoryIndexPath: () => path.join(memoryDir, 'MEMORY.md'),
    projectsIndexPath: () => path.join(memoryDir, 'projects'),
    primaryAgent: () => primaryAgent,
    dispatchModels: () => dispatchModels,
    dispatchPlan: () => dispatchPlan,
    /** 首页上隐藏的 Agent（只读数组）：快照与 SSE 每一拍都带上它，页面据此显示或隐藏对应的列。 */
    hiddenAgents: () => [...hiddenAgents],
    /** 首页上隐藏的区块（只读数组，目前只有 'memory'）：快照与 SSE 每一拍都带上它，页面据此藏起对应的栏。 */
    hiddenPanels: () => [...hiddenPanels],
    /** 检查 / 下载更新用的 GitHub 令牌（可能为空串）：只交给更新器放进请求 GitHub 的请求头，不进任何接口返回。 */
    githubToken: () => githubToken,
    settingsFile,
    inspect,
    apply,
    /** 注册「四步实际分工」的来源（向导）；之后镜像分工路由时会写进 dispatch-plan.json 的 effective。 */
    setEffectivePlanProvider: (fn) => { effectivePlanProvider = typeof fn === 'function' ? fn : null; lastEffective = null; },
    /** 把分工路由重新镜像到各安装位置（装了技能包才写）：实际分工变了（默认推荐随日志变化等）时由 server.mjs 定时调用。 */
    writeDispatchPlans: () => skillsInstaller.writeDispatchPlans(memoryDir),
    /** 供自测使用：路径白名单的各个校验。 */
    policy,
  };
}
