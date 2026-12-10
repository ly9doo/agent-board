#!/usr/bin/env node
/**
 * Agent Board —— 本地多 Agent（Antigravity / Codex / ZCode）实时进度监控看板。
 *
 * 安全约束：
 *  - 仅监听 127.0.0.1；每个请求校验 Host / Origin，防 DNS 重绑定。
 *  - 监控数据源全程只读：只 stat 明确列出的路径、只读打开白名单文件；所有读取经
 *    assertSafeToRead() 拦截疑似凭据文件（provider_config.json、auth.json、.env 等）。
 *    ZCode rollout（模型 I/O 日志，含请求头与完整对话）、Codex rollout 与 Antigravity transcript
 *    只增量提取每条记录的状态元数据（事件类型、完成原因、时间、工具名、token 用量），用来判定
 *    卡片上的「实时阶段」；请求头、提示词、思考过程、回复正文、工具参数与工具输出解析完即丢弃，
 *    不会输出。Antigravity step 输出只取文件元数据（mtime / size），不读内容。
 *  - 用量看板（usage.mjs）同样只读：从上述三类日志提取每次模型调用的耗时、token 用量、模型名与限额
 *    数字，并只读 Antigravity 的 language_server.log 尾部里「额度用尽 … 多久后重置」的时间戳与时长。
 *    日志里没有的限额 / 重置时间如实留空，不用任何密钥去查询余额。
 *  - 模型目录（model-catalog.mjs）同样只读：Codex 客户端缓存的模型清单（~/.codex/models_cache.json）、
 *    ZCode 与 Antigravity 应用包内置的模型清单。只取模型名、推理档位、上下文窗口、提供方模板名；
 *    清单里的账号标识等其余字段解析后即丢弃，不输出。目录里有不等于账号一定能用，含凭据的配置一律不读。
 *  - 会写文件的只有「记忆配置中心」（memory-config.mjs）：只写白名单路径，只改动标记块，
 *    首次修改前留 .bak。派发偏好写在本看板的 config.json，并镜像到已安装的派发技能包里看板自己维护的
 *    dispatch-models.json（派发脚本运行时读它决定默认模型）。写接口在 Host / Origin / Sec-Fetch-Site 之外还要求同源标识、
 *    JSON 请求体与进程级随机数，并限制请求体大小。不经写接口的只有一处：分工路由 dispatch-plan.json（含四步实际分工）
 *    在启动后与定时自动镜像一次，路径与属主保护与保存时相同，内容没变不写。
 *  - 发往前端的全部字符串经 redact() 脱敏。
 *
 * 用法：node server.mjs            启动服务（端口见下）
 *       node server.mjs --dump     只打印一次聚合快照 JSON 并退出（调试用）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createMemoryConfig, UserError, parseHandoff } from './memory-config.mjs';
import { createUsageCollector } from './usage.mjs';
import { createProcessInspector } from './processes.mjs';
import { createSetupWizard } from './setup-wizard.mjs';
import {
  fetchLatestRelease,
  isNewerVersion,
  selectReleaseAsset,
  downloadReleaseAsset,
  githubTokenReason,
} from './update-manager.mjs';

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const VERSION = '1.6.9';
const HOST = '127.0.0.1';
const PORT = resolvePort();
const TICK_MS = intEnv('AGENT_BOARD_TICK_MS', 1000, 250, 60_000);
/** 判定「运行中」的时间窗：数据源在此窗口内有写入即视为活跃。 */
const ACTIVE_WINDOW_MS = intEnv('AGENT_BOARD_ACTIVE_WINDOW_MS', 120_000, 1000);
const LIMITS = {
  zcode: intEnv('AGENT_BOARD_ZCODE_LIMIT', 10, 1, 100),
  codex: intEnv('AGENT_BOARD_CODEX_LIMIT', 8, 1, 50),
  antigravity: intEnv('AGENT_BOARD_ANTIGRAVITY_LIMIT', 8, 1, 50),
  handoffs: 14,
};
/**
 * 「实时阶段」的耗时提醒：同一阶段持续超过 slow 毫秒变黄（耗时较长），超过 stall 毫秒变红（疑似卡住）。
 * 阈值按实测分布留足余量：模型思考 p99 约 2 分钟，长命令与子 Agent 可以跑到十几分钟。
 * 变红还要求这段时间里日志没有任何新输出，仍在输出的只算「耗时较长」。
 */
const PHASE_LIMITS = {
  thinking: { slow: 3 * 60_000, stall: 10 * 60_000 },
  tool: { slow: 10 * 60_000, stall: 30 * 60_000 },
  compacting: { slow: 2 * 60_000, stall: 10 * 60_000 },
};

const HOME = os.homedir();
const PATHS = Object.freeze({
  zcodeDb: path.join(HOME, '.zcode', 'v2', 'tasks-index.sqlite'),
  zcodeRollout: path.join(HOME, '.zcode', 'cli', 'rollout'),
  codexHome: path.join(HOME, '.codex'),
  codexSessionIndex: path.join(HOME, '.codex', 'session_index.jsonl'),
  codexSessions: path.join(HOME, '.codex', 'sessions'),
  codexSummaries: path.join(HOME, '.codex', 'memories_v2', 'rollout_summaries'),
  codexDispatchDir: os.tmpdir(),
  brain: path.join(HOME, '.gemini', 'antigravity', 'brain'),
  // Antigravity 服务端日志：用量看板只看尾部里额度用尽 / 重置时间那一行
  antigravityServerLog: process.platform === 'darwin'
    ? path.join(HOME, 'Library', 'Logs', 'Antigravity', 'language_server.log')
    : process.platform === 'win32'
      ? path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Antigravity', 'logs', 'language_server.log')
      : null,
});
const BOARD_DIR = fileURLToPath(new URL('./', import.meta.url));
const PUBLIC_DIR = path.join(BOARD_DIR, 'public');
const UPDATE_RUNNER = path.join(BOARD_DIR, 'update-runner.mjs');
/** launchd 托管（start.sh --install-launchd）：重启 = 直接退出，由 KeepAlive 拉起新进程。 */
const MANAGED = process.env.AGENT_BOARD_MANAGED === 'launchd';
/** 重启接管：由前一个进程拉起，前任最多再占用端口约 1.5 秒，期间持续重试监听。 */
const TAKEOVER = process.env.AGENT_BOARD_RESTART_TAKEOVER === '1';
const LOG_DIR = process.platform === 'darwin' ? path.join(HOME, 'Library', 'Logs', 'agent-board') : path.join(os.tmpdir(), 'agent-board');

// ---- 代码指纹：启动后文件有改动时，前端提示重启服务 / 刷新页面 ----------------------
const CODE_FILES = [
  ['server', ['server.mjs', 'memory-config.mjs', 'skills-installer.mjs', 'zcode-protocol-dispatch.mjs', 'update-manager.mjs', 'update-runner.mjs', 'usage.mjs', 'processes.mjs', 'setup-wizard.mjs', 'model-catalog.mjs', 'locate.mjs']],
  ['assets', ['public/index.html', 'public/app.js', 'public/style.css', 'public/config-panel.js']],
];
function fingerprintOf(files) {
  return files.map((rel) => {
    const st = statSafe(path.join(BOARD_DIR, rel));
    return `${rel}:${st ? `${st.size}:${Math.trunc(st.mtimeMs)}` : '-'}`;
  }).join('|');
}
const START_FINGERPRINT = Object.fromEntries(CODE_FILES.map(([group, files]) => [group, fingerprintOf(files)]));
/** 两个布尔值是「相对本进程启动」的变化；assetsSig 是页面文件此刻的指纹，页面用它和自己加载时的指纹比对。 */
function codeUpdate() {
  const sig = Object.fromEntries(CODE_FILES.map(([group, files]) => [group, fingerprintOf(files)]));
  return { serverChanged: sig.server !== START_FINGERPRINT.server, assetsChanged: sig.assets !== START_FINGERPRINT.assets, assetsSig: sig.assets };
}

const AGENT_KEYS = ['antigravity', 'codex', 'zcode'];
const AGENT_META = {
  antigravity: { label: 'Antigravity', root: PATHS.brain, source: '~/.gemini/antigravity/brain', policy: '只读 messages/*.json、subagents/*.json、task.md 与产物文件名；transcript 增量提取每步的类型、状态、时间、工具名与 token 用量（用于实时阶段与用量看板），回复正文、思考过程、用户输入与工具参数不输出；steps 仅取修改时间；另只读 ~/Library/Logs/Antigravity/language_server.log 尾部，仅取额度用尽事件的时间戳与重置倒计时' },
  codex: { label: 'Codex', root: PATHS.codexHome, source: '~/.codex + /tmp/codex-*.md', policy: '只读 session_index.jsonl、rollout 头部与尾部、rollout_summaries 与派发结果；rollout 另增量提取工具调用 / 输出事件、生命周期事件与 token 用量 / 限额快照（用于实时阶段与用量看板），提示词、推理、工具参数与工具输出不输出；等价于 codex-dispatch.sh list-threads' },
  zcode: { label: 'ZCode', sub: '智谱', root: PATHS.zcodeDb, source: '~/.zcode/v2/tasks-index.sqlite + rollout', policy: 'sqlite 只读查询 tasks / task_groups；rollout 增量提取每次模型调用的状态元数据（完成原因、时间、耗时、工具名、token 用量与限额类响应头），请求头的其余字段、提示词、思考过程、回复正文与其余工具参数不输出' },
};
const STARTED_AT = Date.now();
let updateInProgress = false;

function intEnv(name, fallback, lo, hi) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= lo && (hi == null || n <= hi) ? n : fallback;
}

function resolvePort() {
  // 只认专用变量：通用名 PORT 常被其他开发工具导出，会让端口意外漂移
  const raw = process.env.AGENT_BOARD_PORT;
  if (raw == null || raw === '') return 18765;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`端口配置无效：${raw}（需为 1–65535 的整数，可用 AGENT_BOARD_PORT 覆盖）`);
    process.exit(2);
  }
  return n;
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------
const now = () => Date.now();
const clip = (text, max) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…` : s;
};
const collapseWs = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

function statSafe(target) {
  try { return fs.statSync(target); } catch { return null; }
}

function readdirSafe(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

const sigOfStat = (st) => (st ? `${st.size}:${Math.trunc(st.mtimeMs)}` : '');

/** 目录内直接子项的「名字:大小:时间」签名，以及其中最新的修改时间。 */
function scanDir(dir) {
  let sig = '';
  let latestMs = 0;
  for (const entry of readdirSafe(dir)) {
    const st = statSafe(path.join(dir, entry.name));
    sig += `${entry.name}:${sigOfStat(st)}|`;
    if (st && st.mtimeMs > latestMs) latestMs = st.mtimeMs;
  }
  return { sig, latestMs };
}

function toMs(value, fallback = 0) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : fallback;
}

// ---- 只读文件访问（唯一的读取入口） -----------------------------------------
const SENSITIVE_FILE = /(?:^|\/)(?:auth\.json|provider_config\.json|config\.toml|\.env(?:\.[^/]*)?|credentials?[^/]*|secrets?[^/]*|id_(?:rsa|ecdsa|ed25519)|[^/]*\.(?:pem|p12|pfx|key))$/i;

function assertSafeToRead(file) {
  if (SENSITIVE_FILE.test(file)) {
    throw new Error(`拒绝读取疑似凭据文件：${path.basename(file)}`);
  }
}

function readSlice(file, maxBytes, fromEnd = false) {
  assertSafeToRead(file);
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const start = fromEnd ? size - length : 0;
    const buf = Buffer.allocUnsafe(length);
    if (length) fs.readSync(fd, buf, 0, length, start);
    return { buf, partial: fromEnd && start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function readTextSync(file, maxBytes = 1 << 20) {
  return readSlice(file, maxBytes).buf.toString('utf8');
}

// ---- 脱敏 -------------------------------------------------------------------
const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[已脱敏:私钥]'],
  [/\bsk-(?:ant-|proj-|org-)?[A-Za-z0-9_-]{16,}/g, '[已脱敏:密钥]'],
  [/\b[0-9a-f]{32}\.[A-Za-z0-9]{12,32}\b/g, '[已脱敏:密钥]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[已脱敏:JWT]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[已脱敏:密钥]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[已脱敏:密钥]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[已脱敏:令牌]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[已脱敏:令牌]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [已脱敏]'],
  [/\b([a-z0-9._%+-]+):([^@\s/]{3,})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi, '$1:[已脱敏]@$3'],
  [/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|authorization|set[_-]?cookie|cookie)\s*[=:]\s*)(["']?)[^\s"',;|)}\]]{4,}\2/gi, '$1[已脱敏]'],
  [/((?:密码|口令|密钥|令牌|凭证)\s*(?:为|是|[:：=])\s*)(?![已脱敏])[^\s，。；,;]{4,}/g, '$1[已脱敏]'],
  [/\b[A-Za-z0-9]{40,}\b/g, '[已脱敏:长串]'],
];

function redact(text) {
  let out = String(text);
  for (const [pattern, replacement] of SECRET_RULES) out = out.replace(pattern, replacement);
  return out;
}

function sanitize(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = sanitize(inner);
    return out;
  }
  return value;
}

// ---- Markdown → 纯文本 --------------------------------------------------------
/** 行内代码先摘出来占位，避免代码里的 `<artifactId>` 之类被当成 HTML 标签删掉。 */
const CODE_SLOT = /\u0000(\d+)\u0000/g;

function mdToText(src) {
  const codes = [];
  return String(src ?? '')
    .replace(/(`+)(.+?)\1/g, (_, fence, body) => {
      codes.push(body.replace(/\s+/g, ' ').trim());
      return `\u0000${codes.length - 1}\u0000`;
    })
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?[a-zA-Z][^<>]*>/g, '')
    .replace(/:[a-z][\w-]*\{[^}]*\}/g, '')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(^|[\s(])([*_])(?=\S)([^_*]+?)(?<=\S)\2(?=$|[\s).,，。;；:：])/g, '$1$3')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(CODE_SLOT, (_, index) => codes[Number(index)] ?? '');
}

const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;

/** Markdown → 单行摘要：段落以空格相接，同一段里的列表项去标记后用「 · 」连接。 */
function flattenParagraph(paragraph) {
  const items = paragraph.split('\n').map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim()).filter(Boolean);
  return mdToText(items.length > 1 ? items.join(' · ') : items.join(' '));
}

function flattenMarkdown(text) {
  return String(text ?? '').split(/\n\s*\n/).map(flattenParagraph).filter(Boolean).join(' ');
}

/** 取文本最后一段作为「最新结论」。 */
function lastParagraph(text, max) {
  const paragraphs = String(text ?? '').split(/\n\s*\n/).map(flattenParagraph).filter(Boolean);
  return paragraphs.length ? clip(paragraphs[paragraphs.length - 1], max) : '';
}

// ---------------------------------------------------------------------------
// 共享记忆（~/.ai-memory）
// ---------------------------------------------------------------------------
// 共享记忆目录可在「记忆配置」里改，采集时按当前配置取路径；切换后清掉解析缓存。
// 创建时会读取 config.json，必须排在只读守卫之后。
const memoryConfig = createMemoryConfig({
  home: HOME,
  boardDir: BOARD_DIR,
  readGuard: assertSafeToRead,
  taskWorkspaces: () => (zcodeState.rows ?? []).map((row) => row.workspace_path),
  onMemoryDirChanged: () => {
    memoryState.indexSig = null;
    memoryState.index = [];
    memoryState.indexHandoffs = [];
    memoryState.projects.clear();
  },
});
const SECTION_KINDS = [
  [/交接日志/, 'handoff'],
  [/待办|下一步|接着做|未验证/, 'todo'],
  [/状态|最新|近期|核心记录|基线观察|现状|进展/, 'status'],
];
const TOOL_NAMES = [[/antigravity/i, 'Antigravity'], [/codex/i, 'Codex'], [/zcode/i, 'ZCode'], [/claude/i, 'Claude'], [/gemini/i, 'Gemini']];
const normalizeTool = (raw) => {
  const name = String(raw).trim();
  return (TOOL_NAMES.find(([re]) => re.test(name)) ?? [null, name])[1];
};

function parseMemoryIndex(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = /^\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*\[[^\]]*\]\(([^)]+)\)\s*\|\s*$/.exec(line);
    if (!m) continue;
    rows.push({
      project: mdToText(m[1]),
      paths: m[2].replace(/`/g, '').split(/[、,，]/).map((p) => p.trim()).filter(Boolean),
      file: path.normalize(path.isAbsolute(m[3]) ? m[3] : path.join(memoryConfig.memoryDir(), m[3])),
    });
  }
  return rows;
}

function parseProjectMemory(text) {
  const project = { name: '', status: [], todos: [], handoffs: [] };
  const seen = new Set();
  let kind = null;
  let fence = false;
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (/^(```|~~~)/.test(line.trim())) { fence = !fence; continue; }
    if (fence) continue;

    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) {
      kind = (SECTION_KINDS.find(([re]) => re.test(heading[1])) ?? [null, null])[1];
      continue;
    }
    if (!project.name && /^#\s+/.test(line)) {
      project.name = mdToText(line.replace(/^#+\s*/, '')).replace(/(?:项目)?共享记忆$/, '').trim();
      continue;
    }

    const handoff = parseHandoff(line);
    if (handoff) {
      const key = [handoff.date, handoff.time ?? '', handoff.tool, handoff.text].join('|');
      if (!seen.has(key)) {
        seen.add(key);
        project.handoffs.push({ date: handoff.date, time: handoff.time, tool: normalizeTool(handoff.tool), text: clip(mdToText(handoff.text), 600) });
      }
      continue;
    }

    const sub = /^#{3,}\s+(.*)$/.exec(line);
    if (sub) {
      if (kind === 'status' && project.status.length < LIMITS.handoffs) project.status.push(clip(mdToText(sub[1]), 120));
      continue;
    }
    const tableRow = /^\|(.+)\|$/.exec(line.trim());
    if (tableRow) {
      // Markdown 表格：跳过分隔行，数据行按「单元格 ｜ 单元格」合并成一条状态
      if (kind === 'status' && !/^\|[\s:|-]+\|$/.test(line.trim()) && project.status.length < LIMITS.handoffs) {
        const cells = tableRow[1].split('|').map((cell) => clip(mdToText(cell), 160).trim()).filter(Boolean);
        if (cells.length) project.status.push(clip(cells.join(' ｜ '), 320));
      }
      continue;
    }
    if (!line.trim() || /^---+\s*$/.test(line)) continue;

    if (kind === 'todo') {
      // 只收顶层条目，缩进的子项视为该条目的补充说明
      if (LIST_MARKER.test(line) && project.todos.length < 12) project.todos.push(clip(mdToText(line.replace(LIST_MARKER, '')), 280));
    } else if (kind === 'status' && project.status.length < LIMITS.handoffs) {
      const summary = clip(mdToText(line.trim().replace(LIST_MARKER, '')), 320);
      if (summary) project.status.push(summary);
    }
  }
  return project;
}

/** MEMORY.md 自身的交接日志（跨项目的工具与流程记录），并入「最近交接」时间线。 */
const INDEX_HANDOFF_PROJECT = 'MEMORY.md（全局）';
const memoryState = { indexSig: null, index: [], indexHandoffs: [], projects: new Map() };

function parseIndexHandoffs(text) {
  const handoffs = [];
  const seen = new Set();
  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const match = parseHandoff(line.trim());
    if (!match) continue;
    const key = [match.date, match.time ?? '', match.tool, match.text].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    handoffs.push({ date: match.date, time: match.time, tool: normalizeTool(match.tool), text: clip(mdToText(match.text), 600) });
  }
  return handoffs;
}

function collectMemory() {
  const dir = memoryConfig.memoryDir();
  const indexFile = memoryConfig.memoryIndexPath();
  const projectsDir = memoryConfig.projectsIndexPath();
  const dirStat = statSafe(dir);
  if (!dirStat) return { available: false, root: dir, indexFile, indexMtimeMs: null, projects: [], recentHandoffs: [] };

  const indexStat = statSafe(indexFile);
  const indexSig = sigOfStat(indexStat);
  if (indexSig !== memoryState.indexSig) {
    memoryState.indexSig = indexSig;
    const indexText = indexStat ? readTextSync(indexFile, 512 << 10) : '';
    memoryState.index = indexStat ? parseMemoryIndex(indexText) : [];
    memoryState.indexHandoffs = parseIndexHandoffs(indexText);
  }

  const projects = [];
  for (const entry of readdirSafe(projectsDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(projectsDir, entry.name);
    const st = statSafe(file);
    if (!st) continue;
    const sig = sigOfStat(st);
    let cached = memoryState.projects.get(file);
    if (!cached || cached.sig !== sig) {
      let data;
      try {
        data = parseProjectMemory(readTextSync(file, 4 << 20));
      } catch (err) {
        data = { name: '', status: [], todos: [], handoffs: [], error: redact(err.message) };
      }
      cached = { sig, data };
      memoryState.projects.set(file, cached);
    }
    const indexed = memoryState.index.find((row) => row.file === file);
    projects.push({
      id: entry.name.replace(/\.md$/, ''),
      file,
      name: cached.data.name || indexed?.project || entry.name,
      localPaths: indexed?.paths ?? [],
      indexed: Boolean(indexed),
      mtimeMs: st.mtimeMs,
      sizeBytes: st.size,
      status: cached.data.status,
      todos: cached.data.todos,
      handoffs: cached.data.handoffs,
      error: cached.data.error ?? null,
    });
  }
  projects.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const recentHandoffs = [
    ...projects.flatMap((project) => project.handoffs.map((entry, order) => ({ ...entry, project: project.name, projectId: project.id, order }))),
    ...(memoryState.indexHandoffs ?? []).map((entry, order) => ({ ...entry, project: INDEX_HANDOFF_PROJECT, projectId: '__index__', order })),
  ]
    // 同一天里带时间的在前、按时间倒序；没写时间的（这条约定之前的条目）排在当天最后，仍按档案里的先后
    .sort((a, b) => b.date.localeCompare(a.date) || (b.time ?? '').localeCompare(a.time ?? '') || b.order - a.order)
    .slice(0, LIMITS.handoffs);

  return { available: true, root: dir, indexFile, indexMtimeMs: indexStat?.mtimeMs ?? null, projects, recentHandoffs };
}

// ---------------------------------------------------------------------------
// ZCode（智谱）
// ---------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZCODE_ROLLOUT_RE = /^(?:model-io-)?(sess_[0-9a-zA-Z-]+)\.jsonl$/;
const ZCODE_TASKS_SQL = `
  SELECT task_id, title, task_status, mode, model, workspace_path, created_at, updated_at, pinned, archived, meta_json,
         CASE WHEN task_status = 'completed' OR task_status = 'error' THEN substr(searchable_text, -800) ELSE '' END AS tail
  FROM tasks WHERE deleted = 0
  ORDER BY pinned DESC, updated_at DESC
  LIMIT 80`;
const ZCODE_GROUPS_SQL = `
  SELECT m.task_id, g.title AS group_title, g.color AS group_color
  FROM task_group_members m JOIN task_groups g ON g.group_id = m.group_id`;

const zcodeState = { dbSig: null, queriedAt: 0, rows: null, groups: new Map(), growth: new Map(), runs: new Map(), titles: new Map(), procOf: new Map() };
const inspectCliProcesses = createProcessInspector();
/** 派发的 ZCode CLI 启动后这么久还没有任何模型调用记录，就不再算运行中（多半停在初始化或等待输入）。 */
const ZCODE_CLI_PENDING_MAX_MS = intEnv('AGENT_BOARD_ZCODE_CLI_PENDING_MAX_MS', 5 * 60_000, 10_000, 30 * 60_000);

function extractPromptTitle(raw) {
  const lines = String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean);
  // 1. 优先匹配显式任务标签：[任务: xxx] 或 【任务：xxx】
  for (const line of lines.slice(0, 5)) {
    const tag = /^[\[【]任务[:：]\s*(.+?)[\]】]$/.exec(line);
    if (tag) return clip(mdToText(tag[1]).replace(/`/g, ''), 72);
  }
  // 2. 收集 Markdown 标题（### 1. xxx），跳过“验证与交付要求”等收尾节
  const headings = [];
  for (const line of lines) {
    const h = /^#{1,4}\s*(?:[一二三四五六七八九十\d]+[、.)]\s*)?(.+)$/.exec(line);
    if (!h) continue;
    const text = mdToText(h[1]).replace(/`/g, '').trim();
    if (!text || /验证|交付|安全约束|注意事项/.test(text)) continue;
    headings.push(text);
    if (headings.length >= 3) break;
  }
  if (headings.length) return clip(headings.join(' · '), 72);
  // 3. 回退到第一条非“请先阅读 MEMORY.md”前置套话的实质性文本
  for (const line of lines) {
    if (/^请先阅读.*MEMORY\.md/.test(line)) {
      const rest = line.replace(/^请先阅读[^，。；\n]*[，。；]\s*(?:然后|再)?\s*/, '').trim();
      if (rest && !/^在\s*`?\/Users\//.test(rest)) return clip(mdToText(rest).replace(/`/g, ''), 72);
      continue;
    }
    const clean = clip(mdToText(line).replace(/`/g, ''), 72);
    if (clean) return clean;
  }
  return null;
}

function zcodeRolloutTitle(taskId, rolloutInfo) {
  const cached = zcodeState.titles.get(taskId);
  if (cached) return cached;
  const file = path.join(PATHS.zcodeRollout, rolloutInfo.file);
  let title = null;
  try {
    const text = readSlice(file, 512 << 10).buf.toString('utf8');
    const nl = text.indexOf('\n');
    const line = nl === -1 ? text : text.slice(0, nl);
    const first = JSON.parse(line);
    for (const msg of first?.request?.messages ?? []) {
      if (msg?.role !== 'user') continue;
      const c = msg.content;
      const parts = typeof c === 'string' ? [c] : Array.isArray(c) ? c.map((x) => (x && typeof x.text === 'string' ? x.text : '')) : [];
      for (const raw of parts) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('<system-reminder>') || trimmed.startsWith('<environment_context>')) continue;
        const clean = extractPromptTitle(trimmed);
        if (clean) { title = clean; break; }
      }
      if (title) break;
    }
  } catch { /* 首行尚未写完整时下一拍重试 */ }
  if (title) zcodeState.titles.set(taskId, title);
  return title;
}
let nodeSqlite;

function getNodeSqlite() {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try { nodeSqlite = createRequire(import.meta.url)('node:sqlite'); } catch { nodeSqlite = null; }
  return nodeSqlite;
}

/**
 * 只读查询 tasks-index.sqlite。ZCode 运行期间 WAL 非空，必须走 WAL 感知的只读连接才能看到
 * 最新数据；WAL 为空时用 immutable=1 打开，保证不在 ~/.zcode/v2 下生成任何旁路文件。
 */
function queryZcode(sql) {
  const walStat = statSafe(`${PATHS.zcodeDb}-wal`);
  const hasWalContent = Boolean(walStat && walStat.size > 0);
  const dbUri = `file:${encodeURI(PATHS.zcodeDb).replace(/[?#]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
  const target = hasWalContent ? PATHS.zcodeDb : `${dbUri}?immutable=1`;

  const DatabaseSync = getNodeSqlite()?.DatabaseSync;
  if (DatabaseSync) {
    const db = new DatabaseSync(target, { readOnly: true });
    try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
  }
  const run = spawnSync('sqlite3', ['-readonly', '-json', target, sql], { encoding: 'utf8', timeout: 8000, maxBuffer: 32 << 20 });
  if (run.error || run.status !== 0) throw new Error(`sqlite3 查询失败：${run.error?.message ?? run.stderr.trim()}`);
  const out = run.stdout.trim();
  return out ? JSON.parse(out) : [];
}

/** 按 ≥20s 的窗口估算文件增长速度（字节 / 分钟），避免每秒抖动。 */
function sampleGrowth(cache, key, size, mtimeMs) {
  const previous = cache.get(key);
  if (!previous || size < previous.size) {
    cache.set(key, { size, mtimeMs, rate: null });
    return null;
  }
  if (mtimeMs - previous.mtimeMs >= 20_000) {
    const rate = Math.round(((size - previous.size) / (mtimeMs - previous.mtimeMs)) * 60_000);
    cache.set(key, { size, mtimeMs, rate });
    return rate;
  }
  return previous.rate;
}

// ---- rollout 增量解析 --------------------------------------------------------
/**
 * 任务索引只在界面发起的一轮开始、结束时改写状态：上下文压缩后的自动续跑不会被标成「运行中」。
 * rollout 每完成一次模型调用就追加一条记录（以换行结尾），据此补判运行状态并统计本轮进度。
 */
const ZCODE_BASIS = { running: '任务索引标记为运行中', completed: '任务已结束，摘录最终回复', error: '任务出错中断', idle: '未在运行' };
/** 首次纳入某个会话时从文件尾部回看的范围，之后每拍只读新增的字节。 */
const ZCODE_ROLLOUT_LOOKBACK = 8 << 20;
/** 回看范围内找不到本轮起点而本轮仍在进行时，整份重扫的文件大小上限。 */
const ZCODE_ROLLOUT_RESCAN_MAX = 64 << 20;
const ZCODE_ROLLOUT_PIECE = 4 << 20;
/** 最后一条记录是「请求工具调用」时，等工具执行完并发起下一次模型调用的最长时限。 */
const ZCODE_RUN_STALE_MS = 30 * 60_000;
/** 最后一条记录是上下文压缩时，等续跑的模型回复的最长时限。 */
const ZCODE_COMPACT_PENDING_MS = 5 * 60_000;

function readRange(file, start, end) {
  assertSafeToRead(file);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(end - start);
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start));
  } finally {
    fs.closeSync(fd);
  }
}

/** 往前逐行处理 [from, to) 内完整的行：开头的残缺行与末尾没写完的行都跳过；长行只解码开头 LINE_HEAD 个字节
 *  （headOnly 为真）。visit(文本, headOnly, 行的起始位置) 返回 true 表示已找齐、不必再往前。
 *  返回 { next, first }：next 是最后一条完整行的结束位置，其后是还没写完的行，留给之后的增量读取；first 是第一条完整行的起始位置。 */
const LINE_HEAD = 256 << 10;

function scanLinesBackward(file, from, to, visit) {
  const buf = readRange(file, from, to);
  const first = from > 0 ? buf.indexOf(0x0a) + 1 : 0;
  // 回看范围内一个换行都没有：只有一条残缺记录
  if (from > 0 && first === 0) return { next: to, first: to };
  let end = buf.length;
  // 末尾没有换行：最后一条记录还没写完
  if (end > first && buf[end - 1] !== 0x0a) end = buf.lastIndexOf(0x0a, end - 1) + 1;
  const next = end;
  const text = (a, b) => buf.toString('utf8', a, b);
  while (end > first) {
    const cut = end >= 2 ? buf.lastIndexOf(0x0a, end - 2) : -1;
    const lineStart = Math.max(cut + 1, first);
    const whole = end - 1 - lineStart <= LINE_HEAD;
    if (visit(text(lineStart, whole ? end - 1 : lineStart + LINE_HEAD), !whole, from + lineStart)) break;
    if (cut < first) break;
    end = cut + 1;
  }
  return { next: from + next, first: from + first };
}

/** 从 from 读到 to，逐行处理以换行结尾的完整行，返回最后一条完整行的结束位置；没写完的尾部留到下一拍。长行的处理同 scanLinesBackward。
 *  一行比分段（piece）还长时，先留下它的开头，读到换行确认写完后只处理这个开头，再接着处理换行之后的行。 */
function scanLinesForward(file, from, to, visit, piece) {
  let next = from;
  // 下一条记录的起点，以及它比分段还长时留下的开头
  let lineAt = from;
  let head = null;
  while (lineAt < to) {
    const buf = readRange(file, lineAt, Math.min(to, lineAt + piece));
    const cut = buf.lastIndexOf(0x0a);
    const text = (a, b) => buf.toString('utf8', a, b);
    if (cut < 0) {
      // 读到 to 都没有换行：这条记录还没写完，等下一拍（一个字节都没读到也在此退出，免得空转）
      if (!buf.length || lineAt + buf.length >= to) break;
      // 整段都没有换行、后面还有内容：这是一条比分段还长的记录，留下开头继续读
      head ??= text(0, Math.min(buf.length, LINE_HEAD));
      lineAt += buf.length;
      continue;
    }
    let lineStart = 0;
    if (head) {
      // 之前几段是同一条超长记录：到第一个换行处写完，只处理留下的开头，它在本段里的余下部分跳过
      visit(head, true);
      head = null;
      lineStart = buf.indexOf(0x0a) + 1;
    }
    let nl = buf.indexOf(0x0a, lineStart);
    while (nl >= 0 && nl <= cut) {
      const whole = nl - lineStart <= LINE_HEAD;
      visit(text(lineStart, whole ? nl : lineStart + LINE_HEAD), !whole);
      lineStart = nl + 1;
      nl = buf.indexOf(0x0a, lineStart);
    }
    next = lineAt + cut + 1;
    // 本段末尾是没写完的记录：到此为止
    if (next < lineAt + buf.length) break;
    lineAt = next;
  }
  return next;
}

/**
 * 跟踪一个只追加的日志：首次纳入（或文件被截断重写）时从尾部回看 lookback 字节重建状态，之后每拍只读新增的字节。
 * parse(line, headOnly) 把一行归纳成事件（headOnly 为真时只给了长行的开头）。anchor(event) 为真的事件能单独决定之后的状态（轮次边界、规划回复）：
 * 回看时只用来定位，找到最近一条后就从它开始按时间顺序调用 feed 重放，与逐拍增量走同一套逻辑，重启前后结果一致。
 * 从文件或窗口中间起读时第一行是残缺的，parse 应当认不出而返回 null。
 */
function trackLogFile(cache, key, file, st, { lookback, piece, init, parse, anchor, feed }) {
  const sig = sigOfStat(st);
  let state = cache.get(key);
  if (state && state.sig === sig) return state;
  let from = state?.offset;
  if (!state || st.size < from) {
    state = init();
    let found = null;
    const window = scanLinesBackward(file, Math.max(0, st.size - lookback), st.size, (line, headOnly, lineStart) => {
      const event = parse(line, headOnly);
      if (event && anchor(event)) {
        found = lineStart;
        return true;
      }
      return false;
    });
    from = found ?? window.first;
  }
  state.offset = scanLinesForward(file, from, st.size, (line, headOnly) => {
    const event = parse(line, headOnly);
    if (event) feed(state, event);
  }, piece);
  state.sig = sig;
  cache.set(key, state);
  return state;
}

// ---- 实时阶段 -----------------------------------------------------------------
/** 工具名 → 卡片上显示的动作类别（不带工具参数）。 */
const TOOL_ACTIONS = [
  [/^(?:edit|write|notebook_?edit|multi_edit|apply_patch|edit_file|write_file|create_file|multi_replace_file_range|replace_file_content)$/i, '修改文件'],
  [/^(?:read|read_file|notebook_?read|list_dir|list_files|ls)$/i, '读取文件'],
  [/^(?:grep|glob|grep_search|glob_file_search|search_files|codebase_search|file_search|search)$/i, '搜索代码'],
  [/^(?:bash|shell|zsh|powershell|run_command|exec_command|exec|shell_command|command|write_stdin)$/i, '执行命令'],
  [/^(?:web_?search|search_web)$/i, '搜索网页'],
  [/^(?:web_?fetch|fetch|http_request|curl)$/i, '抓取网页'],
  [/^(?:webview_browser|browser|browser_.*)$/i, '操作浏览器'],
  [/^(?:task|agent|subagent|dispatch|invoke_subagent|run_subagent|spawn_agent|delegate|manage_subagents)$/i, '运行子 Agent'],
  [/^(?:todo_?write|todo_?read|update_steps|update_focus|update_plan|manage_task|schedule)$/i, '更新任务清单'],
  [/^(?:enter_plan_mode|exit_plan_mode)$/i, '规划任务'],
  [/^(?:ask_question|ask_?user.*|request_user_input.*)$/i, '等待用户输入'],
  [/^(?:send_message|message|notify)$/i, '发送消息'],
  [/^(?:js|js_reset|node_repl|python|code_interpreter|run_code|execute_code)$/i, '运行脚本'],
  [/^(?:sleep|wait)$/i, '等待'],
  [/^mcp__/i, '调用外部工具'],
];
const toolAction = (name) => (TOOL_ACTIONS.find(([re]) => re.test(name)) ?? [null, '调用工具'])[1];

/** 多个工具只列前两种动作：['修改文件', '执行命令', '读取文件'] → '修改文件、执行命令 等'。 */
function actionList(actions) {
  const unique = [...new Set(actions)];
  return `${unique.slice(0, 2).join('、')}${unique.length > 2 ? ' 等' : ''}`;
}

const PHASE_LABELS = { thinking: '正在思考', waiting: '等待用户输入', compacting: '正在压缩上下文', answered: '已输出回复', error: '已出错' };

/** 补上提醒级别：0 正常，1 耗时较长，2 疑似卡住。aliveMs 是日志最近一次输出的时间，缺失时按阶段起点算。 */
function phaseField(phase, nowMs, aliveMs = phase?.sinceMs) {
  if (!phase?.sinceMs) return null;
  const elapsed = Math.max(0, nowMs - phase.sinceMs);
  const limits = PHASE_LIMITS[phase.key];
  const quiet = Math.max(0, nowMs - (aliveMs ?? phase.sinceMs));
  const level = limits && elapsed >= limits.stall && quiet >= limits.slow ? 2 : limits && elapsed >= limits.slow ? 1 : 0;
  return { ...phase, aliveMs, level };
}

/** 日志记录里的模型：有的记成字符串，有的记成 { modelId, providerId }（2026-11-30 实测 ZCode 0.18 是后者）；只取模型名。 */
function zcodeModelName(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return clip(collapseWs(value), 80);
    if (value && typeof value === 'object' && typeof value.modelId === 'string' && value.modelId.trim()) return clip(collapseWs(value.modelId), 80);
  }
  return '';
}

/**
 * 日志里含请求头、提示词、思考过程、回复正文和工具参数，解析后只保留下面的元数据，其余随原始对象一起丢弃。
 */
function zcodeRecordMeta(record) {
  const response = record?.response;
  const usage = response?.usage;
  const count = (value) => (Number.isFinite(value) ? value : 0);
  const tools = [];
  for (const call of Array.isArray(response?.toolCalls) ? response.toolCalls : []) {
    const name = collapseWs(String(call?.name ?? ''));
    if (name) tools.push(clip(name, 40));
  }
  return {
    at: toMs(record.completedAt, toMs(record.startedAt, 0)),
    startedAt: toMs(record.startedAt, 0),
    durationMs: Number.isFinite(record.durationMs) ? record.durationMs : null,
    source: typeof record.querySource === 'string' ? record.querySource : '',
    finish: typeof response?.finishReason === 'string' ? response.finishReason : '',
    turnId: typeof record.turnId === 'string' ? record.turnId : '',
    // 这一次调用实际用的模型：派发出去的 CLI 会话不在任务索引里，卡片上的模型只能从这里来
    model: zcodeModelName(record?.model, response?.modelId),
    // 日志超过 64MB 会被 ZCode 清空重写，新文件首条记录带此标记，同一轮接着往下写
    reset: Boolean(record.modelIOReset),
    tools,
    outputTokens: count(usage?.outputTokens),
    // 输入 token 有的提供方已含缓存命中，有的分列：取两者较大的那个作为当前上下文规模
    contextTokens: Math.max(count(usage?.inputTokens), count(usage?.cacheReadTokens) + count(usage?.cacheWriteTokens)),
  };
}

const newZcodeTracker = (size) => ({ sig: null, startOffset: Math.max(0, size - ZCODE_ROLLOUT_LOOKBACK), offset: Math.max(0, size - ZCODE_ROLLOUT_LOOKBACK), rescanned: false, sawClose: false, carry: null, current: null });

/** 当前没有进行中的一轮时新建。上一条记录已经结束了一轮（或从文件开头读起）时，起点是确切的。 */
function startZcodeRun(tracker, meta) {
  let run = tracker.current;
  if (!run || run.closed) {
    run = tracker.current = { turnId: '', sinceMs: 0, lastAt: 0, lastSource: '', lastFinish: '', lastTools: [], lastDurationMs: null, model: '', calls: 0, toolCalls: 0, compactions: 0, outputTokens: 0, contextTokens: 0, closed: false, partial: !(tracker.sawClose || tracker.startOffset === 0) };
    tracker.sawClose = false;
  }
  if (!run.sinceMs) {
    run.turnId = meta.turnId;
    run.sinceMs = meta.startedAt || meta.at;
  }
  return run;
}

function applyZcodeRecord(tracker, meta) {
  let carried = null;
  if (meta.reset) {
    const candidate = tracker.carry;
    tracker.carry = null;
    if (candidate && !candidate.closed && candidate.turnId === meta.turnId) carried = candidate;
  }
  if (meta.source === 'compact') {
    const run = carried ? (tracker.current = carried) : startZcodeRun(tracker, meta);
    run.compactions += 1;
    run.lastAt = meta.at;
    run.lastSource = 'compact';
    return;
  }
  if (meta.source !== 'main_turn') return;
  const run = carried ? (tracker.current = carried) : startZcodeRun(tracker, meta);
  if (meta.reset && !carried) run.partial = true;
  run.calls += 1;
  run.toolCalls += meta.tools.length;
  run.outputTokens += meta.outputTokens;
  run.contextTokens = meta.contextTokens || run.contextTokens;
  run.lastAt = meta.at;
  run.lastSource = 'main_turn';
  run.lastFinish = meta.finish;
  run.lastTools = meta.tools;
  run.lastDurationMs = meta.durationMs;
  // 一轮里换过模型时，卡片上显示最近一次调用用的
  if (meta.model) run.model = meta.model;
  // 模型只要还在请求工具，这一轮就没完；其余完成原因都算结束
  run.closed = meta.finish !== 'tool-calls';
  if (run.closed) tracker.sawClose = true;
}

/** 从 offset 读到 size，只处理以换行结尾的完整记录；没写完的尾部留到下一拍。 */
function feedZcodeTracker(tracker, file, size) {
  let pos = tracker.offset;
  while (pos < size) {
    const length = Math.min(size - pos, ZCODE_ROLLOUT_PIECE);
    const buf = readRange(file, pos, pos + length);
    const cut = buf.lastIndexOf(0x0a);
    // 读到了文件末尾都没有换行：这条记录还没写完
    if (cut < 0) {
      if (buf.length < ZCODE_ROLLOUT_PIECE) break;
      pos += buf.length;
      continue;
    }
    for (const line of buf.toString('utf8', 0, cut).split('\n')) {
      let record;
      // 从文件中间起读时，第一行是残缺记录
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.querySource) applyZcodeRecord(tracker, zcodeRecordMeta(record));
    }
    pos += cut + 1;
  }
  tracker.offset = pos;
}

function trackZcodeRun(taskId, info) {
  const file = path.join(PATHS.zcodeRollout, info.file);
  const sig = `${info.file}:${sigOfStat(info.st)}`;
  let tracker = zcodeState.runs.get(taskId);
  if (tracker && tracker.sig === sig) return tracker;
  if (tracker && info.st.size < tracker.offset) {
    // 文件被清空重写：是同一轮就接着累计
    const carry = tracker.current;
    tracker = newZcodeTracker(info.st.size);
    tracker.carry = carry;
  } else if (!tracker) {
    tracker = newZcodeTracker(info.st.size);
  }
  tracker.sig = sig;
  feedZcodeTracker(tracker, file, info.st.size);
  const run = tracker.current;
  if (!tracker.rescanned && run && !run.closed && run.partial && info.st.size <= ZCODE_ROLLOUT_RESCAN_MAX) {
    tracker = newZcodeTracker(info.st.size);
    tracker.offset = tracker.startOffset = 0;
    tracker.rescanned = true;
    tracker.sig = sig;
    feedZcodeTracker(tracker, file, info.st.size);
  }
  zcodeState.runs.set(taskId, tracker);
  return tracker;
}

/**
 * ZCode 的实时阶段只能推断：rollout 在每次模型调用结束时才写一条记录，调用进行中没有任何落盘信号。
 * 模型请求工具后的一个短窗口内算「执行工具」，其后算「等待模型回复」。窗口按工具类型区分：读取、编辑类
 * 实测都在 1 秒内完成，命令、联网、外部工具与子 Agent 可能跑很久。
 */
const ZCODE_SLOW_TOOL = /^(?:bash|shell|powershell|web_?(?:search|fetch)|mcp__|task$|agent$|subagent)/i;
const ZCODE_DELEGATED_TOOL = /^(?:agent|task|subagent)/i;
const ZCODE_TOOL_WINDOW_MS = 1500;
const ZCODE_SLOW_TOOL_WINDOW_MS = 8000;
const ZCODE_PHASE_NOTE = 'ZCode 日志在每次模型调用结束时才写入，调用进行中没有记录：工具请求后的头几秒按工具类型推断为执行工具，其后算等待模型回复；长时间没有新记录，也可能是停在权限确认上';

function zcodePhase(run, indexUpdatedAt, nowMs) {
  // 上一轮早已结束、任务索引之后才标记运行中：新一轮的第一次模型调用还没写完
  const noRecord = !run || !run.lastAt || (run.closed && indexUpdatedAt > run.lastAt + 250);
  if (noRecord) {
    return phaseField({ key: 'thinking', label: PHASE_LABELS.thinking, sinceMs: indexUpdatedAt, detail: '本轮还没有模型调用记录', note: '任务索引已标记运行中，日志里还没有本轮的模型调用记录' }, nowMs, indexUpdatedAt);
  }
  if (run.lastSource === 'compact') {
    return phaseField({ key: 'compacting', label: PHASE_LABELS.compacting, sinceMs: run.lastAt, detail: '上下文压缩后等待续跑', note: '最近一条记录是上下文压缩，续跑的模型回复还没有写入日志' }, nowMs, run.lastAt);
  }
  if (run.closed) {
    const failed = run.lastFinish !== 'stop';
    return phaseField({ key: failed ? 'error' : 'answered', label: PHASE_LABELS[failed ? 'error' : 'answered'], sinceMs: run.lastAt, detail: failed ? '上一次模型调用没有正常结束，等待重试或收尾' : '模型已给出最终回复，等待任务收尾', note: '最近一次模型调用已经结束，任务索引尚未更新' }, nowMs, run.lastAt);
  }
  if (!run.lastTools.length) {
    return phaseField({ key: 'thinking', label: PHASE_LABELS.thinking, sinceMs: run.lastAt, note: ZCODE_PHASE_NOTE }, nowMs, run.lastAt);
  }
  const names = [...new Set(run.lastTools)].slice(0, 3).join('、');
  const actions = run.lastTools.map(toolAction);
  if (actions.includes('等待用户输入')) {
    return phaseField({ key: 'waiting', label: PHASE_LABELS.waiting, sinceMs: run.lastAt, detail: `模型发起了 ${names}，用户作答后才会有下一条记录`, note: ZCODE_PHASE_NOTE }, nowMs, run.lastAt);
  }
  const slow = run.lastTools.some((name) => ZCODE_SLOW_TOOL.test(name));
  const windowMs = slow ? ZCODE_SLOW_TOOL_WINDOW_MS : ZCODE_TOOL_WINDOW_MS;
  // 子 Agent 一跑就是几分钟：等它返回之前一直是执行工具，不切到等待模型回复
  const delegated = run.lastTools.every((name) => ZCODE_DELEGATED_TOOL.test(name));
  if (nowMs - run.lastAt < windowMs || delegated) {
    const detail = delegated && nowMs - run.lastAt >= windowMs ? `${names} 返回后才会写下一条记录` : `模型刚请求了 ${names}`;
    return phaseField({ key: 'tool', label: `正在${actionList(actions)}`, sinceMs: run.lastAt, inferred: true, detail, note: ZCODE_PHASE_NOTE }, nowMs, run.lastAt);
  }
  return phaseField({
    key: 'thinking',
    label: PHASE_LABELS.thinking,
    sinceMs: run.lastAt + windowMs,
    inferred: true,
    detail: slow ? `${names} 可能仍在执行，或已在等待模型回复` : `模型请求了 ${names}，之后应在等待模型回复`,
    note: ZCODE_PHASE_NOTE,
  }, nowMs, run.lastAt);
}

function collectZCode() {
  if (!statSafe(PATHS.zcodeDb)) throw new Error(`未找到 ${PATHS.zcodeDb}`);

  const dbSig = `${sigOfStat(statSafe(PATHS.zcodeDb))}|${sigOfStat(statSafe(`${PATHS.zcodeDb}-wal`))}`;
  if (!zcodeState.rows || dbSig !== zcodeState.dbSig || now() - zcodeState.queriedAt > 15_000) {
    zcodeState.rows = queryZcode(ZCODE_TASKS_SQL);
    zcodeState.groups = new Map(queryZcode(ZCODE_GROUPS_SQL).map((row) => [row.task_id, { title: row.group_title, color: row.group_color }]));
    zcodeState.dbSig = dbSig;
    zcodeState.queriedAt = now();
  }

  const rollout = new Map();
  for (const entry of readdirSafe(PATHS.zcodeRollout)) {
    const matched = entry.isFile() && ZCODE_ROLLOUT_RE.exec(entry.name);
    const st = matched && statSafe(path.join(PATHS.zcodeRollout, entry.name));
    if (st) rollout.set(matched[1], { file: entry.name, st, sizeBytes: st.size, mtimeMs: st.mtimeMs });
  }

  const stamp = now();
  const zcodeRuns = new Map();
  const items = zcodeState.rows.map((row) => {
    const indexStatus = ['running', 'completed', 'error'].includes(row.task_status) ? row.task_status : 'idle';
    const indexUpdatedAt = toMs(row.updated_at, 0);
    let meta = {};
    try { meta = JSON.parse(row.meta_json || '{}'); } catch { meta = {}; }
    const lastError = typeof meta.lastError === 'string' ? meta.lastError : typeof meta.lastError?.message === 'string' ? meta.lastError.message : '';
    const rolloutInfo = rollout.get(row.task_id) ?? null;
    const tracker = rolloutInfo ? trackZcodeRun(row.task_id, rolloutInfo) : null;
    const run = tracker?.current ?? null;
    if (run) zcodeRuns.set(row.task_id, { run, indexRunning: indexStatus === 'running' });

    let status = indexStatus;
    let basis = ZCODE_BASIS[status];
    if (status !== 'running' && run && !run.closed) {
      const pendingCompact = run.lastSource === 'compact';
      // 任务索引帮不上忙（2026-11-29 实测）：一轮进行中 task_status 仍是 completed，updated_at 只在每次模型调用结束
      // 和工具执行期间更新，都说明不了这一轮有没有结束。只看日志：模型还在请求工具调用、且超时之内有过记录，就算运行中。
      // 在工具执行途中点停止不会留下结束记录，这种卡片会显示运行中直到超时
      const limit = pendingCompact ? ZCODE_COMPACT_PENDING_MS : ZCODE_RUN_STALE_MS;
      if (stamp - run.lastAt <= limit) {
        status = 'running';
        basis = pendingCompact ? '上下文刚压缩，等待续跑的模型回复（任务索引未标记运行中）' : '模型持续请求工具调用，轮次进行中（任务索引未标记运行中）';
      }
    }
    // 仅凭任务索引判为运行中（第一次模型调用还没写完）时没有本轮统计
    const live = status === 'running' ? run ?? { sinceMs: 0, partial: false, lastAt: 0, lastSource: '', lastTools: [], lastDurationMs: null } : null;
    const phase = status === 'running' ? zcodePhase(run, indexUpdatedAt, stamp) : null;

    return {
      id: row.task_id,
      // 任务索引里的标题是用户指令的截断前缀，可能留下不成对的反引号，一并去掉
      title: clip(mdToText(row.title).replace(/`/g, ''), 140),
      status,
      basis,
      workspace: row.workspace_path || null,
      model: row.model || row.provider || null,
      mode: row.mode || null,
      thoughtLevel: typeof meta.thoughtLevel === 'string' ? meta.thoughtLevel : null,
      pinned: Boolean(row.pinned),
      group: zcodeState.groups.get(row.task_id)?.title ?? null,
      createdAt: toMs(row.created_at),
      updatedAt: indexUpdatedAt,
      lastActivityMs: Math.max(run?.lastAt ?? 0, rolloutInfo?.mtimeMs ?? 0) || null,
      progress: live
        ? {
            sinceMs: live.sinceMs || indexUpdatedAt || null,
            // 本轮起点早于回看范围：已用时与次数都是下限
            partial: live.partial,
            pending: live.lastSource === 'compact',
            calls: live.calls ?? null,
            toolCalls: live.toolCalls ?? null,
            compactions: live.compactions ?? null,
            outputTokens: live.outputTokens || null,
            contextTokens: live.contextTokens || null,
            lastTools: live.lastTools,
            lastDurationMs: live.lastDurationMs,
            lastAtMs: live.lastAt || null,
          }
        : null,
      summary: status === 'completed' ? lastParagraph(row.tail, 480) : status === 'error' ? clip(collapseWs(mdToText(lastError)), 240) || null : null,
      summaryKind: status === 'completed' ? 'turn' : status === 'error' ? 'error' : null,
      phase,
      rollout: rolloutInfo
        ? { file: rolloutInfo.file, sizeBytes: rolloutInfo.sizeBytes, mtimeMs: rolloutInfo.mtimeMs, growthBytesPerMin: sampleGrowth(zcodeState.growth, row.task_id, rolloutInfo.sizeBytes, rolloutInfo.mtimeMs) }
        : null,
    };
  });

  const indexedIds = new Set(items.map((item) => item.id));
  const cliProcs = inspectCliProcesses();
  // 这个 CLI 派发会话认领过的那个派发进程还在不在。没认领过（或认领的进程早已不在）为 null：
  // 桌面端自己托管的 ZCode CLI 进程也算「本机有 ZCode CLI」，只看本机有没有这类进程判断不了某一个会话，只能靠活跃窗口
  const ownProcessAlive = (taskId) => {
    const own = zcodeState.procOf.get(taskId);
    return own ? cliProcs.dispatched.some((proc) => proc.pid === own.pid) : null;
  };
  // 补录仅通过 zcode.cjs CLI 派发（写入 rollout 但未进桌面端 tasks-index.sqlite）的会话
  for (const [taskId, rolloutInfo] of rollout.entries()) {
    if (indexedIds.has(taskId)) continue;
    const tracker = trackZcodeRun(taskId, rolloutInfo);
    const run = tracker?.current ?? null;
    if (run) zcodeRuns.set(taskId, { run, indexRunning: false });
    const lastAt = Math.max(run?.lastAt ?? 0, rolloutInfo.mtimeMs || 0);
    let active = Boolean(run && !run.closed && stamp - run.lastAt <= ZCODE_RUN_STALE_MS) || (stamp - rolloutInfo.mtimeMs <= ACTIVE_WINDOW_MS);
    let status = active ? 'running' : 'completed';
    let basis = active ? 'CLI 派发会话正在运行（未入桌面索引，依据 rollout 实时记录）' : 'CLI 派发会话已结束（依据 rollout 记录）';
    const ownAlive = ownProcessAlive(taskId);
    if (active && ownAlive === false) {
      // 认领过本会话的那个派发进程已经退出：不用再等活跃窗口（实测此前结束后还要显示 2 分钟「运行中」，
      // 因为桌面端自己托管着 ZCode CLI 进程，「本机还有没有 ZCode CLI 进程」这项检查在这类机器上恒为真）
      active = false;
      status = run && !run.closed ? 'idle' : 'completed';
      basis = run && !run.closed ? '已通过本机进程检查自动纠错：后台 CLI 进程已退出（未写入结束标记）' : 'CLI 派发会话已结束（派发进程已退出）';
    } else if (active && stamp - lastAt > 15_000) {
      if (cliProcs.zcodeAlive === false) {
        active = false;
        status = 'idle';
        basis = '已通过本机进程检查自动纠错：后台 CLI 进程已退出（未写入结束标记）';
      } else if (cliProcs.zcodeAlive === true) {
        basis = 'CLI 派发会话正在运行（已确认本机 ZCode CLI 进程存活）';
      }
    }
    const live = status === 'running' ? run ?? { sinceMs: 0, partial: false, lastAt: 0, lastSource: '', lastTools: [], lastDurationMs: null } : null;
    const phase = status === 'running' ? zcodePhase(run, rolloutInfo.mtimeMs, stamp) : null;
    items.push({
      id: taskId,
      title: zcodeRolloutTitle(taskId, rolloutInfo) || `CLI 派发 · ${taskId.slice(0, 13)}`,
      status,
      basis,
      workspace: null,
      model: run?.model ?? null,
      mode: 'cli',
      thoughtLevel: null,
      pinned: false,
      group: null,
      createdAt: rolloutInfo.st?.birthtimeMs ? Math.trunc(rolloutInfo.st.birthtimeMs) : null,
      updatedAt: rolloutInfo.mtimeMs,
      lastActivityMs: lastAt || null,
      progress: live
        ? {
            sinceMs: live.sinceMs || rolloutInfo.mtimeMs || null,
            partial: live.partial,
            pending: live.lastSource === 'compact',
            calls: live.calls ?? null,
            toolCalls: live.toolCalls ?? null,
            compactions: live.compactions ?? null,
            outputTokens: live.outputTokens || null,
            contextTokens: live.contextTokens || null,
            lastTools: live.lastTools,
            lastDurationMs: live.lastDurationMs,
            lastAtMs: live.lastAt || null,
          }
        : null,
      summary: null,
      summaryKind: null,
      phase,
      rollout: { file: rolloutInfo.file, sizeBytes: rolloutInfo.sizeBytes, mtimeMs: rolloutInfo.mtimeMs, growthBytesPerMin: sampleGrowth(zcodeState.growth, taskId, rolloutInfo.sizeBytes, rolloutInfo.mtimeMs) },
    });
  }

  const liveIds = new Set(items.map((item) => item.id));
  for (const cache of [zcodeState.growth, zcodeState.runs, zcodeState.procOf]) for (const key of cache.keys()) if (!liveIds.has(key)) cache.delete(key);

  items.push(...provisionalZcodeItems(zcodeRuns, stamp, cliProcs));

  return finishAgent('zcode', sortItems(items).slice(0, LIMITS.zcode), { total: items.length });
}

/**
 * 日志里还没有记录的 ZCode CLI 进程，各占一张「刚启动」的卡片（见 processes.mjs 文件头）。
 * 一个进程只对应一个会话：本轮起点不早于进程启动时间的会话认领它，其余进程才需要占位。
 * 认领时把「会话 → 进程」记下来（zcodeState.procOf）：之后按 pid 跟踪这个进程，它一退出就能把会话判成已结束。
 */
function provisionalZcodeItems(zcodeRuns, stamp, cliProcs = inspectCliProcesses()) {
  const procs = cliProcs.dispatched;
  if (!procs.length) return [];
  const takers = [...zcodeRuns]
    .filter(([, { run, indexRunning }]) => !indexRunning && run.sinceMs > 0)
    .map(([taskId, { run }]) => ({ taskId, sinceMs: run.sinceMs }))
    .sort((a, b) => a.sinceMs - b.sinceMs);
  const claimed = new Set();
  const items = [];
  for (const proc of [...procs].sort((a, b) => a.startMs - b.startMs)) {
    const taker = takers.find((taker) => !claimed.has(taker.taskId) && taker.sinceMs >= proc.startMs - 2000);
    if (taker) {
      claimed.add(taker.taskId);
      zcodeState.procOf.set(taker.taskId, { pid: proc.pid, startMs: proc.startMs });
      continue;
    }
    const elapsed = stamp - proc.startMs;
    const pending = elapsed <= ZCODE_CLI_PENDING_MAX_MS;
    items.push({
      id: `zcode-cli-${proc.pid}`,
      title: pending ? 'ZCode CLI 会话 · 刚启动' : 'ZCode CLI 会话 · 没有模型调用记录',
      status: pending ? 'running' : 'idle',
      basis: pending
        ? '本机检测到刚启动的 ZCode CLI 进程，日志里还没有它的模型调用记录（按进程启动时间先计入运行中）'
        : 'ZCode CLI 进程仍在运行，但启动后一直没有模型调用记录（可能停在初始化、权限确认或等待输入）',
      workspace: null,
      model: null,
      mode: 'cli',
      thoughtLevel: null,
      pinned: false,
      group: null,
      createdAt: proc.startMs,
      updatedAt: proc.startMs,
      lastActivityMs: proc.startMs,
      progress: pending ? { sinceMs: proc.startMs, partial: false, pending: false, calls: null, toolCalls: null, compactions: null, outputTokens: null, contextTokens: null, lastTools: [], lastDurationMs: null, lastAtMs: null } : null,
      summary: null,
      summaryKind: null,
      phase: pending
        ? phaseField({
            key: 'thinking', label: PHASE_LABELS.thinking, sinceMs: proc.startMs, inferred: true,
            detail: 'CLI 进程已启动，等待第一条模型调用记录',
            note: 'ZCode CLI 在第一次模型调用结束前不写任何日志：这里按本机进程的启动时间显示，日志里出现它的记录后换成正式卡片',
          }, stamp, proc.startMs)
        : null,
      rollout: null,
      provisional: { pid: proc.pid },
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------
const CODEX_ROLLOUT_RE = /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CODEX_ITEM_LABELS = {
  CommandExecution: '执行命令', FileChange: '修改文件', AgentMessage: '输出回复', UserMessage: '用户消息', Reasoning: '推理',
  McpToolCall: 'MCP 调用', WebSearch: '网页搜索', ImageGeneration: '生成图片', ContextCompaction: '压缩上下文',
};
const CODEX_SOURCE_LABELS = [[/^exec$/i, 'CLI 派发'], [/vscode|editor/i, '编辑器'], [/app|desktop|gui/i, '桌面端']];
const codexState = {
  indexSig: null, threads: new Map(), files: null, filesAt: 0, daySig: null, meta: new Map(), tails: new Map(),
  summariesSig: null, summariesAt: 0, summaries: new Map(), dispatch: new Map(), phases: new Map(),
};

/**
 * Codex 的新会话会把 rollout 直接建在按日期命名的目录里。整棵 sessions 目录每 15 秒才重列一次，
 * 这里每拍只看「今天」这一个目录（本地日期与 UTC 日期各算一次：目录按哪个时区命名并不确定），
 * 它一有变化就立刻触发重列，新会话不必再等下一次兜底刷新。
 */
function codexDaySignature(t) {
  const local = new Date(t);
  const dayDir = (year, month, day) => path.join(PATHS.codexSessions, String(year), String(month).padStart(2, '0'), String(day).padStart(2, '0'));
  const dirs = new Set([
    dayDir(local.getFullYear(), local.getMonth() + 1, local.getDate()),
    dayDir(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate()),
  ]);
  let sig = '';
  for (const dir of dirs) sig += `${dir}:${sigOfStat(statSafe(dir))}|`;
  return sig;
}

function parseCodexIndex(text) {
  const threads = new Map();
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const id = row.id || row.thread_id;
    if (!id) continue;
    const current = threads.get(id);
    if (!current || String(row.updated_at ?? '') >= current.updatedAt) {
      threads.set(id, { name: String(row.thread_name ?? '').trim(), updatedAt: String(row.updated_at ?? '') });
    }
  }
  return threads;
}

function listCodexRollouts(dir, depth, out) {
  if (depth > 6) return out;
  for (const entry of readdirSafe(dir)) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) listCodexRollouts(file, depth + 1, out);
    else if (entry.isFile() && CODEX_ROLLOUT_RE.test(entry.name)) out.push({ id: CODEX_ROLLOUT_RE.exec(entry.name)[2].toLowerCase(), file });
  }
  return out;
}

/** 首行 session_meta：只取 cwd / source / cli_version / 首条用户指令短标题，不保留 base_instructions。 */
function codexHeadMeta(file) {
  const cached = codexState.meta.get(file);
  if (cached) return cached;
  let meta = { cwd: null, source: null, cliVersion: null, startedAt: null, promptTitle: null };
  try {
    for (const bytes of [256 << 10, 4 << 20]) {
      const text = readSlice(file, bytes).buf.toString('utf8');
      const lines = text.split('\n');
      if (lines.length < 2 && text.indexOf('\n') === -1) continue;
      const event = JSON.parse(lines[0]);
      const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
      let promptTitle = null;
      for (const rawLine of lines.slice(1, 25)) {
        if (!rawLine.trim()) continue;
        try {
          const ev = JSON.parse(rawLine);
          if (ev?.type === 'event_msg' && ev?.payload?.type === 'user_message' && typeof ev.payload.message === 'string') {
            const clean = extractPromptTitle(ev.payload.message);
            if (clean) { promptTitle = clean; break; }
          }
        } catch {}
      }
      meta = {
        cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
        source: typeof payload.source === 'string' ? payload.source : null,
        cliVersion: payload.cli_version ?? null,
        startedAt: toMs(payload.timestamp ?? event?.timestamp, null),
        promptTitle,
      };
      codexState.meta.set(file, meta);
      break;
    }
  } catch { /* 文件尚未写完整时下一拍重试 */ }
  return meta;
}

function describeCodexItem(item) {
  const kind = String(item?.type ?? '');
  const described = { kind, label: CODEX_ITEM_LABELS[kind] ?? kind, detail: null, status: typeof item?.status === 'string' ? item.status : null };
  if (kind === 'CommandExecution') {
    const program = Array.isArray(item.command) ? item.command[0] : typeof item.command === 'string' ? item.command.split(/\s+/)[0] : null;
    // 只保留可执行文件名：完整命令行可能带内联凭据
    described.detail = program ? path.basename(program) : null;
  } else if (kind === 'FileChange' && Array.isArray(item.changes)) {
    described.detail = `${item.changes.length} 个文件`;
  }
  return described;
}

/** 只读文件尾部：提取生命周期事件、最近一条助手结论与最近动作。 */
function parseCodexTail(file, st) {
  const sig = sigOfStat(st);
  const cached = codexState.tails.get(file);
  if (cached && cached.sig === sig) return cached.info;

  const info = { lifecycle: null, lastAgentMessage: null, lastItem: null, totalTokens: null };
  for (const bytes of [256 << 10, 2 << 20]) {
    const { buf, partial } = readSlice(file, bytes, true);
    const lines = buf.toString('utf8').split('\n');
    if (partial) lines.shift();
    let parsed = 0;
    for (const line of lines) {
      if (!line || line.length > 256_000) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      parsed++;
      const payload = event?.payload;
      if (!payload || typeof payload !== 'object') continue;
      const type = typeof payload.type === 'string' ? payload.type : '';
      if (/^task_started|^turn_started/.test(type)) info.lifecycle = 'started';
      else if (/^task_complete|^turn_complete/.test(type)) {
        info.lifecycle = 'complete';
        if (typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()) info.lastAgentMessage = payload.last_agent_message;
      } else if (event.type === 'event_msg' && /abort|interrupt|cancel|error|shutdown/.test(type)) info.lifecycle = 'aborted';
      if (event.type === 'event_msg' && payload.item && typeof payload.item === 'object') info.lastItem = describeCodexItem(payload.item);
      if (type === 'token_count' && payload.info?.total_token_usage?.total_tokens != null) info.totalTokens = payload.info.total_token_usage.total_tokens;
    }
    if (parsed > 0 || !partial) break;
  }
  codexState.tails.set(file, { sig, info });
  return info;
}

// ---- 实时阶段：工具调用与工具输出是分开落盘的两条事件，据此精确区分「执行工具」与「等模型」 ----
/** 首次纳入时从尾部回看的范围：要越过最近一条工具输出或轮次边界（最大的 rollout 超过 300MB，不能整读）。 */
const CODEX_PHASE_LOOKBACK = 8 << 20;
/** 工具调用发出后这么久还没有输出：视为日志缺口，不再算作执行中（向用户提问的调用不受限，用户可能很久才作答）。 */
const CODEX_CALL_STALE_MS = 30 * 60_000;
const CODEX_PHASE_NOTE = '依据 rollout 里的工具调用与工具输出事件：调用已发出、输出还没返回的算执行中，一个都没有时算等待模型回复';
/** 有独立输出事件的调用类型。web_search_call 在模型响应内部完成、local_shell_call 把执行结果写在同一条记录里，都没有输出事件。 */
const CODEX_CALL_TYPES = /^(?:function_call|custom_tool_call|mcp_call|computer_call)$/;
const CODEX_OUTPUT_TYPES = /^(?:function_call|custom_tool_call|mcp_call|computer_call)_output$/;
/** 超长行只看行首：行首的键顺序固定（时间、序号、顶层类型，之后才是负载），据此取出时间与类型，不做 JSON 解析。 */
const CODEX_HEAD_RE = /^\{"timestamp":"([^"]+)","ordinal":\d+,"type":"([a-z_]+)","payload":\{"type":"([a-z_]+)"/;
const CODEX_HEAD_BARE = /^\{"timestamp":"([^"]+)","ordinal":\d+,"type":"([a-z_]+)","payload":\{/;
const CODEX_HEAD_CALL_ID = /"call_id":"([^"]+)"/;
const CODEX_HEAD_NAME = /"name":"([^"]+)"/;

/**
 * 把一行 rollout 归纳成阶段事件：call（工具开始）/ output（工具结束）/ mark（此后处于某个阶段）/ pulse（只说明日志还在写）。
 * 只取时间戳、事件类型、call_id 与工具名。soft 的 mark 在工具执行期间也会出现，不构成轮次边界。
 */
function codexPhaseEvent(line, headOnly) {
  let top;
  let payload;
  let stamp;
  if (headOnly) {
    const head = CODEX_HEAD_RE.exec(line) ?? CODEX_HEAD_BARE.exec(line);
    if (!head) return null;
    stamp = head[1];
    top = head[2];
    const type = head[3] ?? '';
    payload = { type };
    if (CODEX_CALL_TYPES.test(type) || CODEX_OUTPUT_TYPES.test(type)) {
      // custom_tool_call 的 call_id、name 都在 input 之前；function_call 的 call_id 排在 arguments 之后，可能已被截掉
      const front = line.slice(0, 64 << 10);
      payload.call_id = CODEX_HEAD_CALL_ID.exec(front)?.[1] ?? null;
      payload.name = CODEX_HEAD_NAME.exec(front)?.[1];
    }
  } else {
    let event;
    try { event = JSON.parse(line); } catch { return null; }
    top = event?.type;
    payload = event?.payload;
    if (!payload || typeof payload !== 'object') return null;
    stamp = event.timestamp;
  }
  const atMs = toMs(stamp, 0);
  if (!atMs) return null;
  const type = typeof payload.type === 'string' ? payload.type : '';
  if (top === 'response_item') {
    if (CODEX_OUTPUT_TYPES.test(type)) return { kind: 'output', callId: payload.call_id ?? null, atMs };
    if (CODEX_CALL_TYPES.test(type)) {
      const action = toolAction(collapseWs(String(payload.name ?? '')));
      return { kind: 'call', callId: payload.call_id ?? null, action, waiting: action === '等待用户输入', atMs };
    }
    if (type === 'message') {
      const final = payload.phase === 'final_answer';
      return { kind: 'mark', state: final ? 'answered' : 'thinking', soft: payload.role === 'assistant' && !final, atMs };
    }
    if (type === 'reasoning') return { kind: 'mark', state: 'thinking', soft: true, atMs };
    return { kind: 'pulse', atMs };
  }
  if (top === 'event_msg') {
    if (/^task_started|^turn_started/.test(type)) return { kind: 'mark', state: 'thinking', soft: false, atMs };
    if (/^task_complete|^turn_complete/.test(type)) return { kind: 'mark', state: 'answered', soft: false, atMs };
    // 批准请求是一条独立事件，工具调用已经发出、还没有输出
    if (/approval/.test(type)) return { kind: 'mark', state: 'waiting', soft: true, label: '等待确认', atMs };
    if (/abort|interrupt|cancel|error|shutdown/.test(type)) return { kind: 'mark', state: 'error', soft: false, atMs };
    if (type === 'item_completed') {
      const item = payload.item;
      if (item?.type === 'UserMessage') return { kind: 'mark', state: 'thinking', soft: false, atMs };
      if (item?.type === 'AgentMessage' && item.phase === 'final_answer') return { kind: 'mark', state: 'answered', soft: false, atMs };
      return { kind: 'mark', state: 'thinking', soft: true, atMs };
    }
  }
  return { kind: 'pulse', atMs };
}

const newCodexPhase = () => ({ pending: new Map(), seq: 0, state: 'thinking', label: PHASE_LABELS.thinking, sinceMs: 0, aliveMs: 0, fallbackMs: 0 });
const pendingCall = (state, ev) => [ev.callId ?? `#${state.seq++}`, { action: ev.action, waiting: ev.waiting, atMs: ev.atMs }];

/** 记下一个阶段标记：reset 为真（轮次边界）总是以它为新的起点，否则只有阶段变了才重新计时。 */
function setCodexMark(state, ev, reset) {
  if (reset || state.state !== ev.state) {
    state.state = ev.state;
    state.sinceMs = ev.atMs;
  }
  state.label = ev.label ?? PHASE_LABELS[ev.state];
}

/** 增量方向：按时间顺序记入事件。 */
function feedCodexPhase(state, ev) {
  state.aliveMs = Math.max(state.aliveMs, ev.atMs);
  if (ev.kind === 'pulse') return;
  if (ev.kind === 'call') {
    const [key, call] = pendingCall(state, ev);
    state.pending.set(key, call);
    return;
  }
  if (ev.kind === 'output') {
    // 输出对应的调用不在表里（在回看范围之前，或来自超长行）：按先后顺序抵掉最早的一个
    if (!(ev.callId && state.pending.delete(ev.callId))) {
      const oldest = state.pending.keys().next();
      if (!oldest.done) state.pending.delete(oldest.value);
    }
    setCodexMark(state, { state: 'thinking', atMs: ev.atMs }, true);
    return;
  }
  if (ev.soft && ev.state === 'thinking') {
    // 推理条目、过程消息、工具条目完成：不是阶段起点，不重置计时；只把「等待确认」带回思考
    if (state.state === 'waiting') setCodexMark(state, ev, true);
    // 回看范围内一直只有这类条目：退而用其中最早一条的时间当起点
    if (!state.sinceMs && !state.fallbackMs) state.fallbackMs = ev.atMs;
    return;
  }
  if (!ev.soft) state.pending.clear();
  setCodexMark(state, ev, !ev.soft);
}

/** 轮次边界（新指令、轮次开始或结束、出错）：此后只可能有它之后的工具调用，之前的状态不必再回看。 */
const isCodexAnchor = (ev) => ev.kind === 'mark' && !ev.soft;

function trackCodexPhase(file, st) {
  const state = trackLogFile(codexState.phases, file, file, st, {
    lookback: CODEX_PHASE_LOOKBACK, piece: CODEX_PHASE_LOOKBACK, init: newCodexPhase, parse: codexPhaseEvent, anchor: isCodexAnchor, feed: feedCodexPhase,
  });
  if (!state.sinceMs && state.fallbackMs) {
    state.state = 'thinking';
    state.label = PHASE_LABELS.thinking;
    state.sinceMs = state.fallbackMs;
  }
  return state;
}

function codexPhaseOf(state, nowMs) {
  const pending = [...state.pending.values()].filter((call) => call.waiting || nowMs - call.atMs <= CODEX_CALL_STALE_MS);
  if (!pending.length) return state.sinceMs ? { key: state.state, label: state.label, sinceMs: state.sinceMs } : null;
  const actions = pending.map((call) => call.action);
  const sinceMs = Math.min(...pending.map((call) => call.atMs));
  if (pending.some((call) => call.waiting)) return { key: 'waiting', label: PHASE_LABELS.waiting, sinceMs };
  if (state.state === 'waiting') return { key: 'waiting', label: '等待确认', sinceMs, detail: `工具调用等待批准：${actionList(actions)}` };
  return { key: 'tool', label: `正在${actionList(actions)}`, sinceMs, detail: pending.length > 1 ? `${pending.length} 个工具并行执行中` : null };
}

function codexStatus(info, mtimeMs, nowMs) {
  const active = nowMs - mtimeMs < ACTIVE_WINDOW_MS;
  if (info.lifecycle === 'complete') return { status: 'completed', basis: '最近一轮已完成' };
  if (info.lifecycle === 'started' || active) return { status: 'running', basis: '轮次进行中，rollout 持续写入' };
  if (info.lifecycle === 'aborted') return { status: 'idle', basis: '上一轮被中断' };
  if (info.lastItem?.kind === 'AgentMessage') return { status: 'completed', basis: '最后一条为助手回复' };
  return { status: 'idle', basis: '无进行中的轮次' };
}

function parseCodexSummaries() {
  const summaries = new Map();
  for (const entry of readdirSafe(PATHS.codexSummaries)) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    let text;
    try { text = readTextSync(path.join(PATHS.codexSummaries, entry.name), 256 << 10); } catch { continue; }
    const front = {}; let body = '';
    let inFront = true;
    for (const line of text.split('\n')) {
      const field = inFront ? /^([A-Za-z_]+):\s*(.*)$/.exec(line) : null;
      if (field) { front[field[1]] = field[2].trim(); continue; }
      inFront = false;
      body += `${line}\n`;
    }
    if (!front.thread_id) continue;
    summaries.set(front.thread_id, { text: clip(mdToText(body.trim().split(/\n\s*\n/)[0]), 420), updatedAt: toMs(front.updated_at, null), cwd: front.cwd || null });
  }
  return summaries;
}

function summarizeDispatch(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const heading = lines.find((line) => /^#\s+/.test(line));
  const first = lines.find((line) => line.trim() && !/^#/.test(line) && !/^---+\s*$/.test(line));
  return {
    heading: heading ? clip(mdToText(heading), 120) : null,
    summary: first ? clip(mdToText(first), 360) : null,
    lines: lines.filter((line) => line.trim()).length,
    files: lines.filter((line) => LIST_MARKER.test(line.trim())).length,
  };
}

function collectDispatches() {
  const dispatches = [];
  for (const entry of readdirSafe(PATHS.codexDispatchDir)) {
    if (!entry.isFile() || !/^codex-[^/]+\.md$/i.test(entry.name)) continue;
    const file = path.join(PATHS.codexDispatchDir, entry.name);
    const st = statSafe(file);
    if (!st) continue;
    const sig = sigOfStat(st);
    let cached = codexState.dispatch.get(file);
    if (!cached || cached.sig !== sig) {
      cached = { sig, data: summarizeDispatch(st.size ? readTextSync(file, 512 << 10) : '') };
      codexState.dispatch.set(file, cached);
    }
    dispatches.push({ id: entry.name, file, mtimeMs: st.mtimeMs, sizeBytes: st.size, ...cached.data });
  }
  return dispatches.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 6);
}

function collectCodex() {
  if (!statSafe(PATHS.codexHome)) throw new Error(`未找到目录 ${PATHS.codexHome}`);
  const t = now();

  const indexStat = statSafe(PATHS.codexSessionIndex);
  const indexSig = sigOfStat(indexStat);
  if (indexSig !== codexState.indexSig) {
    codexState.indexSig = indexSig;
    codexState.threads = indexStat ? parseCodexIndex(readTextSync(PATHS.codexSessionIndex, 16 << 20)) : new Map();
  }
  // 先记签名再重列：重列途中新建的文件下一拍还会再触发一次重列，不会漏掉
  const daySig = codexDaySignature(t);
  if (!codexState.files || daySig !== codexState.daySig || t - codexState.filesAt > 15_000) {
    codexState.daySig = daySig;
    codexState.files = listCodexRollouts(PATHS.codexSessions, 0, []);
    codexState.filesAt = t;
  }
  if (t - codexState.summariesAt > 10_000) {
    const sig = scanDir(PATHS.codexSummaries).sig;
    if (sig !== codexState.summariesSig) {
      codexState.summariesSig = sig;
      codexState.summaries = parseCodexSummaries();
    }
    codexState.summariesAt = t;
  }

  const liveFiles = new Set();
  const items = codexState.files
    .map((entry) => ({ ...entry, st: statSafe(entry.file) }))
    .filter((entry) => entry.st)
    .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
    .slice(0, LIMITS.codex)
    .map((entry) => {
      liveFiles.add(entry.file);
      const meta = codexHeadMeta(entry.file);
      const info = parseCodexTail(entry.file, entry.st);
      const thread = codexState.threads.get(entry.id);
      const { status, basis } = codexStatus(info, entry.st.mtimeMs, t);
      const rolloutSummary = codexState.summaries.get(entry.id) ?? null;
      let phase = null;
      if (status === 'running') {
        const tracked = trackCodexPhase(entry.file, entry.st);
        const current = codexPhaseOf(tracked, t);
        phase = current && phaseField({ ...current, note: CODEX_PHASE_NOTE }, t, Math.max(tracked.aliveMs, entry.st.mtimeMs));
      }
      const summaryText = info.lastAgentMessage ? clip(flattenMarkdown(info.lastAgentMessage), 480) : rolloutSummary?.text ?? null;
      const fallbackTitle = summaryText ? clip(summaryText.split(/[。！？\n]/)[0].trim(), 48) : null;
      return {
        id: entry.id,
        name: thread?.name || null,
        title: thread?.name || rolloutSummary?.title || meta.promptTitle || fallbackTitle || `线程 ${entry.id.slice(0, 8)}`,
        status,
        basis,
        workspace: meta.cwd,
        source: (CODEX_SOURCE_LABELS.find(([re]) => re.test(meta.source ?? '')) ?? [null, meta.source])[1],
        cliVersion: meta.cliVersion,
        startedAt: meta.startedAt,
        updatedAt: entry.st.mtimeMs,
        sizeBytes: entry.st.size,
        summary: summaryText,
        summarySource: info.lastAgentMessage ? 'turn' : rolloutSummary ? 'memory' : null,
        phase,
        lastItem: info.lastItem,
        totalTokens: info.totalTokens ?? null,
        indexUpdatedAt: thread?.updatedAt || null,
      };
    });
  for (const cache of [codexState.tails, codexState.phases]) for (const key of cache.keys()) if (!liveFiles.has(key)) cache.delete(key);

  return finishAgent('codex', sortItems(items), { total: codexState.files.length, dispatches: collectDispatches() });
}

// ---------------------------------------------------------------------------
// Antigravity
// ---------------------------------------------------------------------------
const agState = { messages: new Map(), subagents: new Map(), phases: new Map() };
const SIGNAL_STATUS = [[/COMPLETED|DONE|SUCCEEDED/, 'completed'], [/BLOCKED|WAITING|PAUSED|AUTH/, 'blocked'], [/FAILED|CANCEL|ERROR|TIMEOUT|ABORT/, 'error']];

/** 尽力而为地解码消息里的 protobuf 负载，取出其中的文本字段（用于还原用户指令）。 */
function protobufStrings(buf, depth = 0) {
  const out = [];
  if (depth > 6 || buf.length > (1 << 20)) return out;
  let offset = 0;
  const varint = () => {
    let value = 0;
    let shift = 0;
    let byte;
    do {
      if (offset >= buf.length || shift > 49) throw new Error('bad varint');
      byte = buf[offset++];
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  while (offset < buf.length) {
    const tag = varint();
    const wire = tag & 7;
    if (tag >>> 3 === 0) throw new Error('bad field number');
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > buf.length) throw new Error('bad length');
      const chunk = buf.subarray(offset, offset + length);
      offset += length;
      let nested = null;
      if (chunk.length) {
        try { nested = protobufStrings(chunk, depth + 1); } catch { nested = null; }
      }
      if (nested && nested.length) out.push(...nested);
      else if (isPlainText(chunk)) out.push(chunk.toString('utf8'));
    } else throw new Error('bad wire type');
    if (offset > buf.length) throw new Error('overflow');
  }
  return out;
}

function isPlainText(buf) {
  const text = buf.toString('utf8');
  return text.length > 0 && !text.includes('\uFFFD') && !/[\x00-\x08\x0e-\x1f\x7f]/.test(text) && /[\p{L}\p{N}]/u.test(text);
}

/**
 * 负载里除用户指令外还夹带技能名、附带媒体路径、浏览器标签页上下文等噪声。用户指令总会连续
 * 出现两次，优先取这对重复文本；否则只认第一条带空白或自然语言的文本。
 */
function pickPrompt(strings) {
  const isNoise = (text) => /^(agy-|antigravity_|conversations$|migrate-|automation$|generative_ui|ICC_|user is |https?:\/\/)/i.test(text)
    || /\.(png|jpe?g|gif|webp|svg|ico|pdf|mp4|mov)$/i.test(text)
    || (!/\s/.test(text) && (/^[~./]/.test(text) || /^[a-z0-9._/@:-]+$/i.test(text)))
    || !/[\p{L}\p{N}]/u.test(text);
  const duplicated = strings.findIndex((text, index) => text.length <= 4000 && text === strings[index + 1] && !isNoise(text));
  if (duplicated >= 0) return collapseWs(strings[duplicated]);
  const candidate = strings.find((text) => text.length <= 4000 && !isNoise(text));
  return candidate ? collapseWs(candidate) : null;
}

/** messages/*.json 里只有三类有用信号：用户指令、子 Agent 上报（`CODE / DETAIL …`）、后台任务通知。 */
function parseAntigravityMessages(dir) {
  const users = [];
  const events = [];
  for (const entry of readdirSafe(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'read.json') continue;
    const file = path.join(dir, entry.name);
    let message;
    try { message = JSON.parse(readTextSync(file, 512 << 10)); } catch { continue; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.hideFromUser === true) continue;
    const at = toMs(message.timestamp, statSafe(file)?.mtimeMs ?? 0);
    const sender = String(message.sender ?? '');
    const title = String(message.renderDetails?.messageTitle ?? '').trim();
    const content = typeof message.content === 'string' ? message.content.trim() : '';

    if (sender === 'user') {
      if (typeof message.stepPayload === 'string') {
        try {
          const prompt = pickPrompt(protobufStrings(Buffer.from(message.stepPayload, 'base64')));
          if (prompt) users.push({ at, prompt: clip(prompt, 300) });
        } catch { /* 非 protobuf 负载则忽略 */ }
      }
      continue;
    }
    if (!content || sender === 'system') continue;

    const outcome = /\bwas canceled$/i.test(title) ? 'canceled' : /timeout reached$/i.test(title) ? 'timeout' : /\bfinished$/i.test(title) ? 'finished' : null;
    if (/\/task-\d+$/.test(sender) || (title && !/^Message from\b/i.test(title))) {
      const result = /^Task id "[^"]+" finished with result:\s*([\s\S]*)/.exec(content);
      let resultText = collapseWs(mdToText(result ? result[1] : content));
      let exitCode = null;
      const exit = /^Command exited with code (-?\d+)\.\s*(?:Command output:\s*)?/i.exec(resultText);
      if (exit) { exitCode = Number(exit[1]); resultText = resultText.slice(exit[0].length).trim(); }
      if (/^The tool's output was truncated/i.test(resultText)) resultText = '输出过长已截断，完整内容见步骤日志';
      events.push({
        at, kind: 'notice', from: '后台任务', code: null, detail: null, outcome, exitCode,
        text: clip(mdToText(title.replace(/\s+finished$|\s+was canceled$|:\s*Notification timeout reached$/i, '')) || content, 200),
        result: clip(resultText, 240) || null,
      });
      continue;
    }
    const code = /^([A-Z][A-Z_]+)\s*\/\s*([A-Z][A-Z_]+)\s*/.exec(content);
    events.push({
      at, kind: 'report', from: title.replace(/^Message from\s+/i, '').trim() || 'Agent', code: code ? code[1] : null, detail: code ? code[2] : null, outcome: null,
      text: clip(mdToText(code ? content.slice(code[0].length) : content), 360),
      result: null,
    });
  }
  const byTime = (a, b) => a.at - b.at;
  return { users: users.sort(byTime), events: events.sort(byTime) };
}

function parseAntigravitySubagents(dir) {
  const list = [];
  for (const entry of readdirSafe(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    let descriptor;
    try { descriptor = JSON.parse(readTextSync(path.join(dir, entry.name), 256 << 10)); } catch { continue; }
    let workspace = null;
    try { workspace = descriptor.workspaceUris?.[0] ? fileURLToPath(descriptor.workspaceUris[0]) : null; } catch { workspace = null; }
    list.push({
      id: typeof descriptor.conversationId === 'string' ? descriptor.conversationId : entry.name.replace(/\.json$/, ''),
      role: collapseWs(descriptor.subagentDescriptor?.role) || '子 Agent',
      type: descriptor.subagentDescriptor?.typeName ?? null,
      state: descriptor.state ?? null,
      workspace,
    });
  }
  return list;
}

function findTaskMd(dir) {
  const direct = path.join(dir, 'task.md');
  if (statSafe(direct)) return direct;
  for (const entry of readdirSafe(dir)) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || /browser|sandbox|evidence/.test(entry.name)) continue;
    const candidate = path.join(dir, entry.name, 'task.md');
    if (statSafe(candidate)) return candidate;
  }
  return null;
}

function summarizeTaskMd(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const heading = lines.find((line) => /^#\s+/.test(line)) ?? lines.find((line) => line.trim() && !/^[-*|#>`]/.test(line.trim())) ?? '';
  const boxes = lines.filter((line) => /^\s*[-*]\s+\[[ xX]\]/.test(line));
  return {
    title: clip(mdToText(heading), 140),
    done: boxes.filter((line) => /\[[xX]\]/.test(line)).length,
    total: boxes.length,
    todos: lines.filter((line) => /^\s*[-*]\s+\[ \]/.test(line)).slice(0, 6).map((line) => clip(mdToText(line.replace(/^\s*[-*]\s+\[ \]\s*/, '')), 200)),
    excerpt: clip(collapseWs(mdToText(lines.filter((line) => line.trim() && !/^#/.test(line)).slice(0, 3).join(' '))), 320),
  };
}

function listArtifacts(dir) {
  const artifacts = [];
  for (const entry of readdirSafe(dir)) {
    if (entry.name.startsWith('.') || entry.name === 'task.md' || /\.metadata\.json$/i.test(entry.name)) continue;
    const target = path.join(dir, entry.name);
    const st = statSafe(target);
    if (!st) continue;
    if (entry.isFile()) artifacts.push({ name: entry.name, scope: 'root', mtimeMs: st.mtimeMs, sizeBytes: st.size });
    else if (/^(scratch|artifacts|browser_evidence)$/.test(entry.name)) {
      for (const child of readdirSafe(target)) {
        const childStat = statSafe(path.join(target, child.name));
        if (childStat && !child.name.startsWith('.')) artifacts.push({ name: child.name, scope: entry.name, mtimeMs: childStat.mtimeMs, sizeBytes: childStat.size });
      }
    }
  }
  return artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 8);
}

// ---- 实时阶段：transcript 每完成一步追加一条记录，只取类型、状态、时间与工具名 ----------------
/** 首次纳入时从尾部回看的范围：要越过最近一条规划回复。 */
const AG_PHASE_LOOKBACK = 4 << 20;
const AG_TRANSCRIPTS = ['transcript.jsonl', 'transcript_full.jsonl'];

/**
 * 把一条 transcript 记录归纳成阶段事件：plan（规划了工具）/ step（完成一步）/ mark（此后处于某个阶段）/ pulse。
 * 规划回复带 tool_calls 时，之后每完成一个工具就追加一条 MODEL/GENERIC 记录（实测无一例外），
 * 二者的差就是还没完成的工具数。不带 tool_calls 的规划回复是本轮最终答复。
 * 回复正文、思考过程与工具参数解析后即丢弃。
 */
function antigravityPhaseEvent(line) {
  let record;
  try { record = JSON.parse(line); } catch { return null; }
  const atMs = toMs(record.created_at, 0);
  if (!atMs) return null;
  if (record.source === 'MODEL') {
    if (record.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
      if (!calls.length) return { kind: 'mark', state: 'answered', atMs };
      const actions = [];
      for (const call of calls) {
        const action = toolAction(collapseWs(String(call?.name ?? '')));
        if (!actions.includes(action)) actions.push(action);
      }
      // 规划回复常把「更新任务清单」排在第一个工具：还有别的动作时把它挪到最后，标签先说真正在做的事（sort 是稳定排序）
      actions.sort((a, b) => Number(a === '更新任务清单') - Number(b === '更新任务清单'));
      return { kind: 'plan', total: calls.length, actions, waiting: actions.includes('等待用户输入'), atMs };
    }
    if (record.type === 'GENERIC') return { kind: 'step', atMs };
    return { kind: 'pulse', atMs };
  }
  if (record.source === 'SYSTEM') return record.type === 'ERROR_MESSAGE' ? { kind: 'mark', state: 'error', atMs } : { kind: 'pulse', atMs };
  return { kind: 'mark', state: 'thinking', atMs };
}

const newAntigravityPhase = () => ({ plan: null, state: 'thinking', sinceMs: 0, aliveMs: 0 });

/** 增量方向：按时间顺序记入事件。 */
function feedAntigravityPhase(state, ev) {
  state.aliveMs = Math.max(state.aliveMs, ev.atMs);
  if (ev.kind === 'pulse') return;
  if (ev.kind === 'plan') {
    state.plan = { remaining: ev.total, total: ev.total, actions: ev.actions, waiting: ev.waiting };
    state.state = 'tool';
    state.sinceMs = ev.atMs;
  } else if (ev.kind === 'step') {
    // 计时起点挪到最近一步完成的时刻：此后执行的是下一个工具
    state.sinceMs = ev.atMs;
    if (state.plan && state.plan.remaining > 0) state.plan.remaining -= 1;
    if (!state.plan || state.plan.remaining <= 0) {
      state.plan = null;
      state.state = 'thinking';
    }
  } else {
    state.plan = null;
    state.state = ev.state;
    state.sinceMs = ev.atMs;
  }
}

/** 规划回复与此后的用户输入、系统报错都能单独决定阶段：回看时找到最近一条就从它开始重放。 */
const isAntigravityAnchor = (ev) => ev.kind === 'plan' || ev.kind === 'mark';

function trackAntigravityPhase(name, file, st) {
  return trackLogFile(agState.phases, name, file, st, {
    lookback: AG_PHASE_LOOKBACK, piece: AG_PHASE_LOOKBACK, init: newAntigravityPhase, parse: antigravityPhaseEvent, anchor: isAntigravityAnchor, feed: feedAntigravityPhase,
  });
}

function antigravityPhaseOf(state) {
  if (!state.sinceMs) return null;
  const plan = state.plan;
  if (!plan) return { key: state.state, label: PHASE_LABELS[state.state], sinceMs: state.sinceMs, detail: state.state === 'answered' ? '等待下一条指令' : null };
  const progress = `本步工具 ${plan.total - plan.remaining}/${plan.total}`;
  if (plan.waiting) return { key: 'waiting', label: PHASE_LABELS.waiting, sinceMs: state.sinceMs, detail: progress };
  return { key: 'tool', label: `正在${actionList(plan.actions)}`, sinceMs: state.sinceMs, detail: plan.total > 1 ? progress : null };
}

const AG_PHASE_NOTE = '依据 transcript 的步骤记录：规划回复列出的工具数减去其后已完成的步骤数，就是还没完成的工具数';

function collectAntigravity() {
  if (!statSafe(PATHS.brain)) throw new Error(`未找到目录 ${PATHS.brain}`);
  const t = now();
  const sessions = readdirSafe(PATHS.brain).filter((entry) => entry.isDirectory() && UUID_RE.test(entry.name)).map((entry) => entry.name).sort();

  // 第一遍：子 Agent 注册表 + 各会话消息（子会话排在父会话前面，必须先全部解析完才能关联）
  const registry = new Map();
  const subagentsOf = new Map();
  const parsed = new Map();
  for (const name of sessions) {
    const generated = path.join(PATHS.brain, name, '.system_generated');
    const subDir = path.join(generated, 'subagents');
    const subScan = scanDir(subDir);
    let subCache = agState.subagents.get(name);
    if (!subCache || subCache.sig !== subScan.sig) {
      subCache = { sig: subScan.sig, list: parseAntigravitySubagents(subDir) };
      agState.subagents.set(name, subCache);
    }
    subagentsOf.set(name, subCache.list);
    for (const subagent of subCache.list) registry.set(subagent.id, { parent: name, ...subagent });

    const messageDir = path.join(generated, 'messages');
    const messageScan = scanDir(messageDir);
    let messageCache = agState.messages.get(name);
    if (!messageCache || messageCache.sig !== messageScan.sig) {
      messageCache = { sig: messageScan.sig, data: parseAntigravityMessages(messageDir) };
      agState.messages.set(name, messageCache);
    }
    parsed.set(name, { ...messageCache.data, messageMs: messageScan.latestMs });
  }

  // 第二遍：组装会话卡片
  const items = [];
  const transcriptOf = new Map();
  for (const name of sessions) {
    const dir = path.join(PATHS.brain, name);
    const generated = path.join(dir, '.system_generated');
    const { users, events, messageMs } = parsed.get(name);

    // step 输出属于敏感日志：只 stat 取修改时间，不读内容。transcript 只为展示中的运行会话
    // 增量提取步骤元数据（类型、状态、时间、工具名，用于「实时阶段」），修改时间照常统计。
    let lastActivityMs = messageMs;
    let activitySource = messageMs ? 'messages' : null;
    const steps = readdirSafe(path.join(generated, 'steps')).map((entry) => Number(entry.name)).filter((n) => Number.isInteger(n) && n >= 0);
    const transcripts = [];
    for (const file of AG_TRANSCRIPTS.map((entry) => path.join(generated, 'logs', entry))) {
      const st = statSafe(file);
      if (st) transcripts.push({ file, st });
    }
    transcriptOf.set(name, transcripts[0] ?? null);
    const candidates = transcripts.map((entry) => [entry.file, 'transcript']);
    if (steps.length) candidates.push([path.join(generated, 'steps', String(Math.max(...steps)), 'output.txt'), 'steps']);
    for (const [file, label] of candidates) {
      const st = statSafe(file);
      if (st && st.mtimeMs > lastActivityMs) { lastActivityMs = st.mtimeMs; activitySource = label; }
    }

    const registered = registry.get(name) ?? null;
    const own = subagentsOf.get(name) ?? [];
    // 子 Agent 自己的结论上报写在父会话里（「Message from <角色>」），按角色名回查
    const result = registered
      ? (parsed.get(registered.parent)?.events ?? []).filter((event) => event.kind === 'report' && event.from.includes(registered.role)).at(-1) ?? null
      : null;
    const taskFile = findTaskMd(dir);
    const task = taskFile && statSafe(taskFile) ? summarizeTaskMd(readTextSync(taskFile, 256 << 10)) : null;
    const artifacts = listArtifacts(dir);
    const lastEvent = result ?? events.at(-1) ?? null;
    const firstPrompt = users[0]?.prompt ?? null;
    const latestPrompt = users.at(-1)?.prompt ?? null;

    let status = 'idle';
    const active = Boolean(lastActivityMs) && t - lastActivityMs < ACTIVE_WINDOW_MS;
    if (active) status = 'running';
    else if (lastEvent?.code) status = (SIGNAL_STATUS.find(([re]) => re.test(lastEvent.code)) ?? [null, 'idle'])[1];

    let title; let titleKind;
    if (task?.title) { title = task.title; titleKind = 'task'; }
    else if (firstPrompt) { title = clip(firstPrompt, 120); titleKind = 'prompt'; }
    else if (registered) { title = `子 Agent · ${registered.role}`; titleKind = 'subagent'; }
    else if (events.at(-1)?.kind === 'notice') { title = events.at(-1).text; titleKind = 'notice'; }
    else if (artifacts[0]) { title = artifacts[0].name; titleKind = 'artifact'; }
    else { title = `会话 ${name.slice(0, 8)}`; titleKind = 'fallback'; }

    items.push({
      id: name,
      title,
      titleKind,
      status,
      basis: active ? '日志与消息持续写入' : lastEvent?.code ? `${lastEvent.from} 上报 ${lastEvent.code} / ${lastEvent.detail}` : '近期无写入',
      workspace: registered?.workspace ?? own.find((subagent) => subagent.workspace)?.workspace ?? null,
      latestPrompt: latestPrompt && latestPrompt !== title ? latestPrompt : null,
      summary: lastEvent?.result || lastEvent?.text || latestPrompt || null,
      summaryKind: result ? 'result' : lastEvent?.kind ?? (latestPrompt ? 'prompt' : null),
      signal: lastEvent,
      subagent: registered ? { role: registered.role, type: registered.type, state: registered.state, parent: registered.parent } : null,
      subagents: own.map((subagent) => ({ id: subagent.id, role: subagent.role, type: subagent.type, state: subagent.state })),
      stepCount: steps.length,
      task,
      artifacts,
      createdAt: statSafe(dir)?.birthtimeMs || users[0]?.at || null,
      lastActivityMs: lastActivityMs || null,
      activitySource,
    });
  }
  for (const map of [agState.messages, agState.subagents]) {
    for (const key of map.keys()) if (!sessions.includes(key)) map.delete(key);
  }

  // 只为展示中的运行会话读取 transcript
  const shown = sortItems(items).slice(0, LIMITS.antigravity);
  const shownIds = new Set(shown.map((item) => item.id));
  for (const item of shown) {
    const transcript = transcriptOf.get(item.id);
    if (item.status !== 'running' || !transcript) continue;
    const tracked = trackAntigravityPhase(item.id, transcript.file, transcript.st);
    const phase = antigravityPhaseOf(tracked);
    const hasRunningSubagent = (item.subagents ?? []).some((s) => /running/i.test(String(s.state ?? '')));
    if (phase?.key === 'answered' && !hasRunningSubagent) {
      item.status = 'completed';
      item.basis = '本轮已输出回复，等待下一条指令';
      item.phase = null;
      continue;
    }
    item.phase = phaseField({ ...phase, note: AG_PHASE_NOTE }, t, Math.max(tracked.aliveMs, item.lastActivityMs ?? 0));
  }
  for (const key of agState.phases.keys()) if (!shownIds.has(key)) agState.phases.delete(key);

  return finishAgent('antigravity', sortItems(shown), { total: sessions.length }, items);
}

// ---------------------------------------------------------------------------
// 聚合
// ---------------------------------------------------------------------------
function sortItems(items) {
  // 正在运行的任务置顶，其余所有状态一律按最近活动时间倒序排列（最近的在最前面）
  const timeOf = (item) => item.lastActivityMs ?? item.updatedAt ?? item.createdAt ?? 0;
  return [...items].sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1;
    const br = b.status === 'running' ? 0 : 1;
    return ar - br || timeOf(b) - timeOf(a);
  });
}

function countStatuses(items) {
  const counts = { running: 0, blocked: 0, error: 0, idle: 0, completed: 0 };
  for (const item of items) if (item.status in counts) counts[item.status]++;
  return counts;
}

function finishAgent(key, items, extra, allItems = items) {
  const stamps = allItems.map((item) => item.updatedAt ?? item.lastActivityMs ?? 0);
  return { key, ...AGENT_META[key], items, counts: countStatuses(allItems), updatedMs: stamps.length ? Math.max(...stamps) : 0, ...extra };
}

// 模型用量（速度、今日消耗、上下文余量、限额与重置）：与上面的采集器共用同一套只读入口
const usage = createUsageCollector({ paths: PATHS, readRange, statSafe, readdirSafe });

// 新机器向导（环境扫描 / 主 Agent 推荐 / 模型分工建议）：只用存在性检查、上面的用量登记簿、近 7 天会话日志里的模型名与任务索引里的模型计数
const ZCODE_MODELS_SQL = `
  SELECT model, provider, count(*) AS tasks, max(updated_at) AS lastAt
  FROM tasks WHERE deleted = 0
  GROUP BY model, provider
  ORDER BY tasks DESC
  LIMIT 40`;
const zcodeModelCache = { sig: null, at: 0, rows: [] };
/** 任务索引里按模型分组的历史计数（只读查询，库文件没变时 15 秒内复用上一次的结果）。 */
function zcodeModelUsage() {
  const db = statSafe(PATHS.zcodeDb);
  if (!db) return [];
  const sig = `${sigOfStat(db)}|${sigOfStat(statSafe(`${PATHS.zcodeDb}-wal`))}`;
  if (zcodeModelCache.sig === sig && now() - zcodeModelCache.at < 15_000) return zcodeModelCache.rows;
  try {
    zcodeModelCache.rows = queryZcode(ZCODE_MODELS_SQL);
    zcodeModelCache.sig = sig;
    zcodeModelCache.at = now();
  } catch {
    return [];
  }
  return zcodeModelCache.rows;
}
// 用量采集要分拍读完今天的日志才完整：没读完时登记簿里的今日次数与速度不全，向导据此如实说明
let usageScanning = { antigravity: true, codex: true, zcode: true };
const setupWizard = createSetupWizard({
  home: HOME, paths: PATHS, memoryConfig, usage, zcodeModels: zcodeModelUsage, scanning: () => usageScanning,
  readGuard: assertSafeToRead, dispatchModels: () => memoryConfig.dispatchModels(), dispatchPlan: () => memoryConfig.dispatchPlan(),
});
// 分工路由镜像里带上四步实际分工（含默认推荐），主 Agent 开始任务前据此决定自己做还是派发：启动后等用量登记簿读完再写第一次，
// 之后定时刷新（默认推荐会随日志变化）。写不进去（技能目录含符号链接等）不影响看板。
memoryConfig.setEffectivePlanProvider(() => setupWizard.effectivePlan());
const refreshDispatchPlans = () => {
  try { memoryConfig.writeDispatchPlans(); } catch { /* 镜像失败只是主 Agent 少一份参考，不影响看板 */ }
};
setTimeout(refreshDispatchPlans, 15_000).unref();
setInterval(refreshDispatchPlans, 5 * 60_000).unref();
/** 「记忆配置」弹窗的一次完整检测结果（只读）：记忆配置 + 环境扫描（复用前面查到的技能包状态，不重复扫描）。
 *  环境扫描单独兜底：它出错不影响记忆配置本身，页面上照常给出重试所需的令牌。 */
function memoryConfigPayload(projects) {
  const config = memoryConfig.inspect(projects);
  let wizard = null;
  let wizardError = null;
  try {
    wizard = setupWizard.inspect({ skills: config.skills?.items ?? [] });
  } catch (err) {
    wizardError = redact(err?.message ?? String(err));
  }
  return { ...config, wizard, wizardError };
}

function updateTarget() {
  if (process.platform === 'darwin') {
    const marker = `${path.sep}Contents${path.sep}Resources${path.sep}board`;
    const index = BOARD_DIR.lastIndexOf(marker);
    if (index >= 0) {
      const bundle = BOARD_DIR.slice(0, index);
      if (bundle.endsWith('.app')) return { supported: true, platform: 'darwin', arch: process.arch, target: bundle };
    }
  }
  if (process.platform === 'win32' && fs.existsSync(path.join(BOARD_DIR, 'desktop', 'windows', 'AgentBoard.cmd'))) {
    return { supported: true, platform: 'win32', arch: process.arch, target: BOARD_DIR };
  }
  return { supported: false, platform: process.platform, arch: process.arch, reason: '当前运行的是源码目录，自动替换需要从已安装的 Agent Board 应用启动' };
}

function updateResult(release, target) {
  let asset = null;
  let assetError = null;
  try { asset = selectReleaseAsset(release, target); } catch (err) { assetError = err.message; }
  return { release, currentVersion: VERSION, available: isNewerVersion(VERSION, release), supported: target.supported && !assetError, target: { platform: target.platform, arch: target.arch, reason: target.reason ?? null }, asset, assetError };
}

async function checkForUpdate() {
  // 令牌：环境变量优先，其次「记忆配置 → 检查更新的令牌」里保存在 config.json 的
  const release = await fetchLatestRelease({ token: memoryConfig.githubToken() });
  return updateResult(release, updateTarget());
}

async function spawnUpdateRunner(archive, target) {
  if (!fs.existsSync(UPDATE_RUNNER)) throw new Error('当前安装包没有内置更新程序，请先下载完整安装包');
  // Windows 不能替换被更新器自身或其工作目录占用的安装目录。
  const stagedRunner = `${archive}.mjs`;
  fs.copyFileSync(UPDATE_RUNNER, stagedRunner, fs.constants.COPYFILE_EXCL);
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logFd = fs.openSync(path.join(LOG_DIR, 'updater.log'), 'a');
  try {
    // --node / --port：更新完重启时沿用当前服务的 Node 和端口（否则会听 PATH 上的 node 和默认端口）
    const child = spawn(process.execPath, [stagedRunner, '--archive', archive, '--target', target.target, '--platform', target.platform, '--pid', String(process.pid), '--node', process.execPath, '--port', String(PORT)], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      cwd: path.dirname(archive),
      env: { ...process.env, AGENT_BOARD_UPDATE_PARENT: String(process.pid) },
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
  } catch (error) {
    fs.rmSync(stagedRunner, { force: true });
    throw error;
  } finally {
    fs.closeSync(logFd);
  }
}

async function applyUpdate(res) {
  if (updateInProgress) return sendJson(res, 409, { error: '已有更新正在进行' });
  const target = updateTarget();
  if (!target.supported) return sendJson(res, 409, { error: target.reason, supported: false });
  updateInProgress = true;
  let archive = null;
  try {
    const result = await checkForUpdate();
    if (!result.available) return sendJson(res, 409, { error: `当前已经是最新版本 v${VERSION}`, result });
    if (!result.asset) return sendJson(res, 409, { error: result.assetError ?? '没有适用于当前平台的更新包', result });
    archive = path.join(os.tmpdir(), `agent-board-update-${process.pid}-${Date.now()}.zip`);
    await downloadReleaseAsset(result.asset, archive, { token: memoryConfig.githubToken() });
    await spawnUpdateRunner(archive, target);
    sendJson(res, 202, { accepted: true, result });
    setTimeout(() => shutdown(true), 250).unref();
  } finally {
    updateInProgress = false;
    if (archive && !fs.existsSync(archive)) archive = null;
  }
}

const COLLECTORS = { memory: collectMemory, zcode: collectZCode, codex: collectCodex, antigravity: collectAntigravity };
const lastGood = new Map();
const health = new Map();

function buildSnapshot() {
  for (const key of Object.keys(COLLECTORS)) {
    try {
      lastGood.set(key, COLLECTORS[key]());
      health.set(key, { ok: true, error: null });
    } catch (err) {
      health.set(key, { ok: false, error: clip(redact(err?.message ?? String(err)), 300) });
    }
  }
  const usageNow = usage.collect();
  usageScanning = Object.fromEntries(Object.entries(usageNow.agents).map(([key, value]) => [key, Boolean(value?.scanning)]));
  return sanitize({
    server: { name: 'agent-board', version: VERSION, host: HOST, port: PORT, home: HOME, pid: process.pid, startedAt: STARTED_AT, now: now(), tickMs: TICK_MS, activeWindowMs: ACTIVE_WINDOW_MS, node: process.version, managed: MANAGED ? 'launchd' : 'standalone' },
    agents: Object.fromEntries(AGENT_KEYS.map((key) => [key, lastGood.get(key) ?? finishAgent(key, [], {}, [])])),
    usage: usageNow,
    memory: lastGood.get('memory') ?? { available: false, projects: [], recentHandoffs: [] },
    sources: Object.fromEntries(health),
    // 首页上隐藏的 Agent（「记忆配置 → 5. Agent 接入 → 首页展示」里的设置）：首页与用量看板据此隐藏对应的列
    hiddenAgents: memoryConfig.hiddenAgents(),
    // 首页上隐藏的区块（同一个设置里的「共享记忆」勾选）：首页据此藏起右侧的共享记忆栏与顶部的跳转入口
    hiddenPanels: memoryConfig.hiddenPanels(),
    // 启动后代码是否有改动：服务端改动需重启，页面改动需刷新
    update: codeUpdate(),
  });
}

// ---------------------------------------------------------------------------
// HTTP / SSE
// ---------------------------------------------------------------------------
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, ...(PORT === 80 ? ['127.0.0.1', 'localhost'] : [])]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/config-panel.js', ['config-panel.js', 'text/javascript; charset=utf-8']],
]);

/** DNS 重绑定防护：Host 必须是本机回环地址+端口；带 Origin / cross-site 的浏览器请求一律拒绝。 */
function isTrusted(req) {
  const host = String(req.headers.host ?? '').trim().toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return false;
  const origin = req.headers.origin;
  if (origin != null && !ALLOWED_ORIGINS.has(String(origin).trim())) return false;
  return req.headers['sec-fetch-site'] !== 'cross-site';
}

// ---- 写接口的纵深防御 ---------------------------------------------------------
/** 进程级随机数：页面只能从同源的 GET 里拿到，跨站页面拿不到，也猜不出。 */
const WRITE_NONCE = randomBytes(24).toString('base64url');
const MAX_BODY_BYTES = 64 << 10;

/** 写请求比读请求更严：除 isTrusted() 外，必须带有浏览器给出的同源标识（没有的一律当作跨站）。 */
function rejectWrite(req) {
  if (!isTrusted(req)) return '仅允许通过 127.0.0.1 / localhost 访问本服务';
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  const sameOrigin = (origin != null && ALLOWED_ORIGINS.has(String(origin).trim())) || site === 'same-origin';
  return sameOrigin ? null : '拒绝跨站写请求';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        if (!tooLarge) {
          tooLarge = true;
          reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch {
        reject(Object.assign(new Error('请求体不是合法的 JSON'), { status: 400 }));
      }
    });
    req.on('error', (err) => reject(Object.assign(err, { status: 400 })));
  });
}

async function handleWrite(req, res, run) {
  const denied = rejectWrite(req);
  if (denied) return sendJson(res, 403, { error: denied });
  if (!/^application\/json/i.test(String(req.headers['content-type'] ?? ''))) return sendJson(res, 415, { error: 'Content-Type 必须是 application/json' });
  let body;
  try { body = await readJsonBody(req); } catch (err) {
    if (err.status === 413) res.setHeader('Connection', 'close');
    return sendJson(res, err.status ?? 400, { error: err.message });
  }
  if (body?.nonce !== WRITE_NONCE) return sendJson(res, 403, { error: '写入令牌无效，请刷新页面后重试' });
  try { return await run(body); } catch (err) {
    return sendJson(res, err instanceof UserError ? 400 : 500, failureBody(err));
  }
}

/** 失败响应：GitHub 认证这一类的问题（没给令牌 / 令牌被拒）附带原因码，页面据此给出「去设置令牌」的入口；其它错误不带这个字段。 */
function failureBody(err) {
  const reason = githubTokenReason(err);
  return { error: redact(err?.message ?? String(err)), ...(reason ? { reason } : {}) };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

const sseClients = new Set();
let latestSnapshot = null;
let lastPayload = '';
let lastUsagePayload = '';

function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function handleEvents(req, res) {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  res.write(sseFrame('snapshot', latestSnapshot ?? buildSnapshot()));
  sseClients.add(res);
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
  const cleanup = () => { clearInterval(heartbeat); sseClients.delete(res); };
  // Node 16+ 的 req 'close' 在请求体读完后就会触发，必须以响应对象的 close 为准
  res.on('close', cleanup);
  res.on('error', cleanup);
}

const server = http.createServer((req, res) => {
  req.resume();
  if (!isTrusted(req)) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden: 仅允许通过 127.0.0.1 / localhost 访问本服务');
    return;
  }
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const { pathname } = url;
  const method = req.method;

  if (method === 'GET' && pathname === '/api/events') return handleEvents(req, res);
  if (method === 'GET' && pathname === '/api/state') return sendJson(res, 200, buildSnapshot());
  if (method === 'GET' && pathname === '/api/health') {
    // 首个快照尚未构建时先采集一次，保证健康检查能反映各数据源状态
    if (!health.size) buildSnapshot();
    return sendJson(res, 200, { name: 'agent-board', ok: true, version: VERSION, managed: MANAGED ? 'launchd' : 'standalone', uptimeSec: Math.round((now() - STARTED_AT) / 1000), clients: sseClients.size, sources: Object.fromEntries(health) });
  }
  if (method === 'GET' && pathname === '/api/update/check') {
    return checkForUpdate().then((result) => sendJson(res, 200, result)).catch((err) => sendJson(res, 502, { ...failureBody(err), currentVersion: VERSION }));
  }
  if (method === 'GET' && pathname === '/api/memory-config') {
    // ?project=<绝对路径>：把手动输入的项目一并检测（只读；路径同样走白名单校验）
    try { return sendJson(res, 200, { ...memoryConfigPayload(url.searchParams.getAll('project')), nonce: WRITE_NONCE }); } catch (err) {
      return sendJson(res, 500, { error: redact(err?.message ?? String(err)) });
    }
  }
  if (method === 'POST' && pathname === '/api/memory-config/apply') {
    return handleWrite(req, res, (body) => sendJson(res, 200, { results: memoryConfig.apply(body), config: memoryConfigPayload() }));
  }
  if (method === 'POST' && pathname === '/api/restart') return handleWrite(req, res, () => sendJson(res, 202, restart()));
  if (method === 'POST' && pathname === '/api/update/apply') return handleWrite(req, res, () => applyUpdate(res));
  if (method === 'POST' && pathname === '/api/refresh') {
    // 清空增量缓存，让下一次采集完整重读（文件级只读操作不变）
    for (const cache of [zcodeState.growth, zcodeState.runs, codexState.tails, codexState.phases, codexState.meta, codexState.dispatch, agState.messages, agState.subagents, agState.phases]) cache.clear();
    codexState.files = null;
    zcodeState.queriedAt = 0;
    usage.reset();
    return sendJson(res, 200, buildSnapshot());
  }
  if (method === 'GET' && STATIC_FILES.has(pathname)) {
    const [fileName, contentType] = STATIC_FILES.get(pathname);
    let body;
    try { body = fs.readFileSync(path.join(PUBLIC_DIR, fileName)); } catch { return sendJson(res, 500, { error: `无法读取 ${fileName}` }); }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': contentType, 'Cache-Control': 'no-store', 'Content-Length': body.length });
    return res.end(body);
  }
  return sendJson(res, 404, { error: 'Not Found' });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // 重启接管时前任进程还在让出端口：在窗口期内持续重试，超时才报错
    if (TAKEOVER && now() - STARTED_AT < 10_000) {
      setTimeout(() => server.listen(PORT, HOST), 250).unref();
      return;
    }
    console.error(`端口 ${PORT} 已被占用（可用 AGENT_BOARD_PORT 指定其他端口，或先结束占用进程：lsof -nP -iTCP:${PORT} -sTCP:LISTEN）`);
    process.exit(1);
  }
  throw err;
});

function broadcast() {
  if (!sseClients.size) return;
  try {
    const snapshot = buildSnapshot();
    latestSnapshot = snapshot;
    // hiddenAgents / hiddenPanels 跟着每一拍走：在弹窗里改了首页展示之后，已打开的首页（含其它标签页）跟着变
    const payload = JSON.stringify({ agents: snapshot.agents, memory: snapshot.memory, sources: snapshot.sources, update: snapshot.update, hiddenAgents: snapshot.hiddenAgents, hiddenPanels: snapshot.hiddenPanels });
    // 用量单独成一个事件并按内容去重：没有新记录时不推送，也不牵动上面的 update
    const usagePayload = JSON.stringify(snapshot.usage);
    const tick = sseFrame('tick', { now: snapshot.server.now });
    const update = payload === lastPayload ? '' : sseFrame('update', JSON.parse(payload));
    const usageFrame = usagePayload === lastUsagePayload ? '' : sseFrame('usage', JSON.parse(usagePayload));
    for (const res of sseClients) {
      if (update) res.write(update);
      if (usageFrame) res.write(usageFrame);
      res.write(tick);
    }
    lastPayload = payload;
    lastUsagePayload = usagePayload;
  } catch (err) {
    console.error(`[agent-board] 采集失败：${err?.stack ?? err}`);
  }
}

let stopping = false;

/** 响应已发出后再收尾：先结束所有 SSE 连接（浏览器约 2 秒后自动重连），再让出端口。 */
function shutdown(fast = false) {
  if (stopping) return;
  stopping = true;
  for (const res of sseClients) res.end();
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(0), fast ? 400 : 1500).unref();
}

/**
 * 平滑重启。launchd 托管时直接退出，由 KeepAlive 拉起新进程；独立进程时先拉起后继进程，
 * 确认它已启动才让出端口（后继在窗口期内持续重试监听），拉不起来则本进程继续运行。
 */
function restart() {
  if (MANAGED) setImmediate(() => shutdown(true));
  else spawnSuccessor((ok) => (ok ? shutdown(true) : console.error('[agent-board] 重启失败：后继进程未能启动，本进程继续运行')));
  return { accepted: true, managed: MANAGED ? 'launchd' : 'standalone' };
}

/** 后继进程脱离会话运行（本进程退出不影响它），输出追加到日志文件。 */
function spawnSuccessor(done) {
  let settled = false;
  const settle = (ok, err) => {
    if (settled) return;
    settled = true;
    done(ok, err);
  };
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logFd = fs.openSync(path.join(LOG_DIR, 'server.log'), 'a');
  const child = spawn(process.execPath, [path.join(BOARD_DIR, 'server.mjs')], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    cwd: BOARD_DIR,
    env: { ...process.env, AGENT_BOARD_RESTART_TAKEOVER: '1' },
  });
  fs.closeSync(logFd);
  child.once('spawn', () => {
    child.unref();
    console.log(`[agent-board] 正在重启：后继进程 ${child.pid} 将接管端口 ${PORT}，日志见 ${path.join(LOG_DIR, 'server.log')}`);
    settle(true);
  });
  child.once('error', (err) => settle(false, err));
}

if (process.argv.includes('--dump')) {
  // 输出重定向到管道时写入是异步的：等落盘再退出，否则超过管道缓冲的部分会被截掉
  await new Promise((done) => process.stdout.write(`${JSON.stringify(buildSnapshot(), null, 2)}\n`, done));
  process.exit(0);
}

process.on('uncaughtException', (err) => console.error(`[agent-board] 未捕获异常：${err?.stack ?? err}`));
process.on('unhandledRejection', (err) => console.error(`[agent-board] 未处理的 Promise 拒绝：${err?.stack ?? err}`));
// 信号回调会收到信号名作为参数，必须显式调用无参的 shutdown()，否则会被当成重启
process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());

server.listen(PORT, HOST, () => {
  const mode = MANAGED ? 'launchd 托管' : TAKEOVER ? '重启接管' : '独立进程';
  console.log(`Agent Board v${VERSION} 已启动（${mode}，仅本机可访问，Ctrl+C 停止）`);
  console.log(`  http://127.0.0.1:${PORT}`);
  console.log(`  http://localhost:${PORT}`);
  console.log(`  数据源：${memoryConfig.memoryDir()} · ~/.zcode（只读）· ~/.codex（只读）· ~/.gemini/antigravity/brain（只读）· ~/Library/Logs/Antigravity（只读，仅额度重置事件）`);
});
setInterval(broadcast, TICK_MS);
