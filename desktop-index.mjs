/**
 * 目标客户端自己的桌面侧会话索引：client-required 下「会话出现在客户端列表里」的唯一受控证据来源（只读查询）。
 *
 * 两份索引都是各端桌面应用自己维护的 SQLite 库。看板只做一件事：按本次会话 ID 参数化地精确查一行，再按桌面端自己的
 * 列表过滤规则判断它在不在列表里：
 *  - Codex：~/.codex/sqlite/codex.db 的 local_thread_catalog（+ local_thread_catalog_hosts）。桌面端的列表只列本机 host
 *    （host_id = local）、来源为 cli / vscode 的线程，并排除 ephemeral、chatgpt_hidden、被标记为缺失的线程；
 *  - ZCode：~/.zcode/v2/tasks-index.sqlite 的 tasks。桌面端的任务按工作区 + task_id 收录，带归档 / 删除标记。
 *
 * 硬规则：
 *  1. 只用 node:sqlite 以 readOnly: true 打开——WAL 感知，读到的是此刻已提交的内容（不用 immutable 去忽略 WAL 冒充实时）；
 *     每次查询打开、查完即关。不写入、不复制、不建库，绝不往索引里补一行来「制造」可见（只读连接本身也写不进去）。
 *  2. 只读结构列（host、来源、缺失 / 归档 / 删除标记、工作区路径）；标题、搜索正文、meta_json、provider / auth / config
 *     一律不碰。按会话 ID 精确查，不扫描别的行。
 *  3. 库不存在、打不开、结构与核实过的对不上、当前 Node 没有 node:sqlite：一律 unknown（适配器据此在发送前阻断），不猜。
 *  4. SQLite 的报错原文不外传：结果里只有闭集里的 reason 与这里的静态说明。
 *  5. 索引里有一行只说明「桌面端自己的目录收录了它」，不是端到端验收：app-server 新建的会话会不会被收录、多久被收录，
 *     要在真实环境验证（见 docs/superpowers/acceptance/native-client-visibility.md）。
 *
 * 已核实的结构（2026-12-01，只读 PRAGMA table_info 与计数，未读会话内容）：
 *  - Codex local_thread_catalog(host_id, thread_id, …, cwd, source_kind, …, missing_candidate INTEGER NOT NULL, thread_source, …)，
 *    主键 (host_id, thread_id)，没有归档 / 删除列；local_thread_catalog_hosts(host_id, host_kind)，本机为 local / local；
 *  - ZCode tasks(workspace_key, workspace_path, workspace_identity, task_id, …, archived INTEGER NOT NULL, deleted INTEGER NOT NULL,
 *    …, host_id, …, cli_deleted INTEGER, …)，主键 (workspace_key, task_id)；本机 task_id 形如 sess_…、host_id = local。
 * 归档状态对 Codex 查不到（表里没有这一列）：适配器只在刚建好线程、发送前的窗口里查它，这段时间里线程不会被归档。
 * 副作用说明：SQLite 对 WAL 库的只读连接会在库所在目录建立 / 复用 -shm、-wal 共享内存文件（这是 WAL 读取的前提），
 * 库的内容不会被改动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 查询结果的闭集：confirmed（在桌面列表里）/ absent（查得到，但按桌面端自己的规则不在列表里）/ unknown（查不了，不能下结论）。 */
export const LOOKUP_STATES = Object.freeze(['confirmed', 'absent', 'unknown']);
/** reason 的闭集（说明文字见 REASONS）。 */
export const LOOKUP_REASONS = Object.freeze([
  'listed', 'not_indexed', 'not_local_host', 'marked_missing', 'source_not_listed', 'hidden_source', 'workspace_mismatch', 'archived', 'deleted', 'cli_deleted',
  'sqlite_unavailable', 'desktop_index_unavailable', 'schema_unsupported', 'database_unreadable', 'invalid_id', 'cancelled',
]);
const REASONS = Object.freeze({
  listed: '桌面端自己的会话目录收录了这个会话',
  not_indexed: '桌面端的会话目录里没有这个会话的记录（可能还没同步过来，或桌面端没有收录它）',
  not_local_host: '会话目录里这一条不属于本机',
  marked_missing: '会话目录把这一条标记为「可能已缺失」，桌面端列表不显示它',
  source_not_listed: '这一条的来源不在桌面端列表的范围内（桌面端只列 cli / vscode 来源的线程）',
  hidden_source: '这一条被桌面端标为隐藏',
  workspace_mismatch: '会话目录里这一条的工作区与这次派发的工作区不一致',
  archived: '这一条在桌面端已归档',
  deleted: '这一条在桌面端已删除',
  cli_deleted: '这一条关联的命令行会话已被删除',
  sqlite_unavailable: '当前 Node 没有 node:sqlite，看板无法只读核对桌面端的会话目录',
  desktop_index_unavailable: '桌面端的会话目录不存在（桌面端可能从未运行过），看板无法确认会话是否出现在列表里',
  schema_unsupported: '桌面端会话目录的结构与核实过的版本不一致（这一端可能升级了），看板无法确认会话是否出现在列表里',
  database_unreadable: '桌面端的会话目录打不开或读不了，看板无法确认会话是否出现在列表里',
  invalid_id: '会话 ID 的格式不对，看板没法按它精确查询',
  cancelled: '查询在完成之前被调用方中止',
});

/** 与 native-dispatch.mjs 的 DESKTOP_SOURCES 一致：各端受控的桌面侧来源标识。 */
export const CODEX_DESKTOP_SOURCE = 'codex-desktop-catalog';
export const ZCODE_DESKTOP_SOURCE = 'zcode-desktop-index';
/** 桌面端列表默认只列的来源（app-server 的 thread/list 缺省也是这两个；exec / appServer / subAgent 等不在列表里）。 */
const CODEX_LISTED_SOURCE_KINDS = new Set(['cli', 'vscode']);
const CODEX_TABLE = 'local_thread_catalog';
const CODEX_HOSTS_TABLE = 'local_thread_catalog_hosts';
const CODEX_COLUMNS = Object.freeze(['host_id', 'thread_id', 'cwd', 'source_kind', 'missing_candidate', 'thread_source']);
const CODEX_HOST_COLUMNS = Object.freeze(['host_id', 'host_kind']);
const ZCODE_TABLE = 'tasks';
const ZCODE_COLUMNS = Object.freeze(['task_id', 'workspace_path', 'host_id', 'archived', 'deleted', 'cli_deleted']);
const DEFAULT_POLL_ATTEMPTS = 6;
const DEFAULT_POLL_INTERVAL_MS = 500;
/** 能放进参数化查询的会话 ID：单个令牌，没有空白与控制字符。 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
const ABORTED = Symbol('aborted');

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** 等 promise，但 signal 先中止就抛 ABORTED 哨兵（监听器随后摘掉）。 */
async function waitAbortable(promise, signal) {
  if (!signal) return promise;
  let onAbort;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { onAbort = () => reject(ABORTED); signal.addEventListener('abort', onAbort, { once: true }); })]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** 默认的 node:sqlite 加载：动态 import，老版本 Node 没有这个模块时按「查不了」处理。 */
async function loadSqliteModule() {
  const mod = await import('node:sqlite');
  if (typeof mod?.DatabaseSync !== 'function') throw new Error('node:sqlite 没有 DatabaseSync');
  return mod.DatabaseSync;
}

/** 两个路径是不是同一处：先按字面解析比较，再都取真实路径比较（符号链接、大小写不敏感的卷）。 */
export function samePath(a, b) {
  if (typeof a !== 'string' || a === '' || typeof b !== 'string' || b === '') return false;
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (fold(ra) === fold(rb)) return true;
  const fa = real(ra);
  const fb = real(rb);
  return fa !== null && fb !== null && fold(fa) === fold(fb);
}

/** 归档 / 删除 / 缺失这类整数标记：只有明确的 0（或空）算「没标记」，别的一律按「已标记」处理。 */
const flagged = (value) => !(value === null || value === undefined || value === 0 || value === '0' || value === false);

/**
 * 打开只读连接跑一次核对 / 查询：返回 { ok: true, value } 或 { ok: false, reason }。SQLite 的任何报错都只变成 reason，不带原文。
 * @param {Function} DatabaseSync node:sqlite 的构造函数
 * @param {string} file 库文件
 * @param {Map<string, string[]>} schema 要核对的表 → 必须有的列（只读 sqlite_master 的结构）
 * @param {Function} query (db) => rows
 */
function readReadOnly(DatabaseSync, file, schema, query) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); } catch { return { ok: false, reason: 'database_unreadable' }; }
  try {
    for (const [table, columns] of schema) {
      const info = db.prepare(`PRAGMA table_info(${table})`).all();
      const names = new Set(Array.isArray(info) ? info.map((column) => column?.name) : []);
      if (!columns.every((column) => names.has(column))) return { ok: false, reason: 'schema_unsupported' };
    }
    return { ok: true, value: query(db) };
  } catch { return { ok: false, reason: 'database_unreadable' }; } finally { try { db.close(); } catch { /* 已关闭 */ } }
}

/**
 * 桌面索引的通用外壳：定位库文件、能力结论（available）、按 ID 查一次（lookup）、有界轮询到收录为止（confirm）。
 * @param {object} spec
 * @param {string} spec.source 受控来源标识（DESKTOP_SOURCES 里这一端的那一个）
 * @param {string} spec.kind 会话在这一端的叫法（thread / session）
 * @param {string} spec.label 客户端名字（只用在说明文字里）
 * @param {string} spec.display 库文件的可读写法（只用在说明文字里，如 ~/.codex/sqlite/codex.db）
 * @param {Function} spec.locate (home) => 库文件路径
 * @param {Map<string, string[]>} spec.schema 要核对的表 → 必须有的结构列
 * @param {Function} spec.query (db, id) => rows：参数化、按 ID 精确查、只取结构列
 * @param {Function} spec.judge (rows, workspace) => [state, reason]
 * @param {object} options
 * @param {string} [options.home] 用户主目录（测试注入假 HOME）
 * @param {Function} [options.loadSqlite] 异步返回 DatabaseSync 构造函数（测试注入「node:sqlite 不可用」）
 * @param {number} [options.pollAttempts] confirm 最多查几次
 * @param {number} [options.pollIntervalMs] 两次查询之间的等待
 * @param {Function} [options.sleepImpl] 等待方式（测试注入）
 */
function createDesktopIndex({ source, kind, label, display, locate, schema, query, judge }, { home = os.homedir(), loadSqlite = loadSqliteModule, pollAttempts = DEFAULT_POLL_ATTEMPTS, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, sleepImpl = sleep } = {}) {
  const file = locate(home);
  const attempts = Number.isInteger(pollAttempts) && pollAttempts > 0 ? pollAttempts : DEFAULT_POLL_ATTEMPTS;
  const interval = Number.isInteger(pollIntervalMs) && pollIntervalMs >= 0 ? pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
  /** 能力结论里每个 reason 对应的下一步（闭集）。 */
  const nextSteps = {
    sqlite_unavailable: '把 Node 升级到 22.13 以上（自带 node:sqlite）后重试；或明确改用看板可见模式',
    desktop_index_unavailable: `先打开 ${label} 桌面端（让它建立会话目录）后重试；或明确改用看板可见模式`,
    schema_unsupported: '把 Agent Board 升级到支持这一端当前版本的版本后重试；或明确改用看板可见模式',
    database_unreadable: `打开 ${label} 桌面端确认它能正常显示会话列表后重试；或明确改用看板可见模式`,
  };
  const found = (state, reason) => Object.freeze({ state, reason, detail: REASONS[reason] ?? '', source });
  const unavailable = (reason) => Object.freeze({ supported: false, reason, detail: `${label}：${REASONS[reason] ?? ''}`, nextStep: nextSteps[reason] ?? `打开 ${label} 客户端确认会话是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替` });

  async function open() {
    if (typeof loadSqlite !== 'function') return { ok: false, reason: 'sqlite_unavailable' };
    let DatabaseSync;
    try { DatabaseSync = await loadSqlite(); } catch { return { ok: false, reason: 'sqlite_unavailable' }; }
    if (typeof DatabaseSync !== 'function') return { ok: false, reason: 'sqlite_unavailable' };
    if (!fs.existsSync(file)) return { ok: false, reason: 'desktop_index_unavailable' };
    return { ok: true, DatabaseSync, file };
  }

  /** 这份索引能不能用来确认：node:sqlite 在、库在、结构对得上。结果只含 supported / reason / detail / nextStep。 */
  async function available() {
    const opened = await open();
    if (!opened.ok) return unavailable(opened.reason);
    const read = readReadOnly(opened.DatabaseSync, opened.file, schema, () => null);
    return read.ok ? Object.freeze({ supported: true, reason: source }) : unavailable(read.reason);
  }

  /** 按 ID 精确查一次并按桌面端的规则判断（给了 workspace 就同时要求工作区一致）。查不了就是 unknown，不猜。 */
  async function lookup(id, { workspace = null } = {}) {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) return found('unknown', 'invalid_id');
    const opened = await open();
    if (!opened.ok) return found('unknown', opened.reason);
    const read = readReadOnly(opened.DatabaseSync, opened.file, schema, (db) => query(db, id));
    if (!read.ok) return found('unknown', read.reason);
    const [state, reason] = judge(read.value, workspace);
    return found(state, reason);
  }

  /** 有界轮询：absent 可能只是索引还没同步过来，短而有界地再查几次；confirmed / unknown 立刻返回。不写库、不替桌面端补行。 */
  async function confirm(id, { workspace = null, signal = null } = {}) {
    for (let attempt = 1; ; attempt += 1) {
      if (signal?.aborted) return found('unknown', 'cancelled');
      const result = await lookup(id, { workspace });
      if (result.state !== 'absent' || attempt >= attempts) return result;
      try { await waitAbortable(sleepImpl(interval), signal); } catch (err) { if (err === ABORTED) return found('unknown', 'cancelled'); throw err; }
    }
  }

  return Object.freeze({ source, kind, file: display, available, lookup, confirm });
}

/**
 * Codex 桌面端的会话目录（~/.codex/sqlite/codex.db 的 local_thread_catalog）。确认条件（都满足才算 confirmed）：
 * 按 thread_id 精确查到一行、host_id = local 且 host_kind = local、missing_candidate = 0、source_kind ∈ {cli, vscode}、
 * thread_source 不是 chatgpt_hidden、cwd 与工作区一致。查不到 / 任一不满足 = absent；库或结构有问题 = unknown。
 */
export function createCodexDesktopIndex(options = {}) {
  return createDesktopIndex({
    source: CODEX_DESKTOP_SOURCE, kind: 'thread', label: 'Codex', display: '~/.codex/sqlite/codex.db',
    locate: (home) => path.join(home, '.codex', 'sqlite', 'codex.db'),
    schema: new Map([[CODEX_TABLE, CODEX_COLUMNS], [CODEX_HOSTS_TABLE, CODEX_HOST_COLUMNS]]),
    // 只取结构列；参数化、按本次 ID 精确查；不读 display_title 等正文型元数据
    query: (db, id) => db.prepare(`SELECT c.host_id, c.source_kind, c.thread_source, c.missing_candidate, c.cwd, h.host_kind FROM ${CODEX_TABLE} AS c LEFT JOIN ${CODEX_HOSTS_TABLE} AS h ON h.host_id = c.host_id WHERE c.thread_id = ?`).all(id),
    judge: (rows, workspace) => {
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return ['absent', 'not_indexed'];
        if (row.host_id !== 'local' || row.host_kind !== 'local') return ['absent', 'not_local_host'];
        if (flagged(row.missing_candidate)) return ['absent', 'marked_missing'];
        if (typeof row.source_kind !== 'string' || !CODEX_LISTED_SOURCE_KINDS.has(row.source_kind)) return ['absent', 'source_not_listed'];
        if (row.thread_source === 'chatgpt_hidden') return ['absent', 'hidden_source'];
        // 没给工作区（只是查在不在）就跳过这一条
        if (workspace !== null && !samePath(row.cwd, workspace)) return ['absent', 'workspace_mismatch'];
        return ['confirmed', 'listed'];
      },
  }, options);
}

/**
 * ZCode 桌面端的任务索引（~/.zcode/v2/tasks-index.sqlite 的 tasks）。确认条件（都满足才算 confirmed）：按 task_id 精确查到、
 * host_id = local、archived = 0、deleted = 0、cli_deleted 为空或 0、workspace_path 与工作区一致。
 * 查不到 / 任一不满足 = absent；库或结构有问题 = unknown。title / meta_json / searchable_text / cli_title 一律不读。
 */
export function createZcodeDesktopIndex(options = {}) {
  return createDesktopIndex({
    source: ZCODE_DESKTOP_SOURCE, kind: 'session', label: 'ZCode', display: '~/.zcode/v2/tasks-index.sqlite',
    locate: (home) => path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'),
    schema: new Map([[ZCODE_TABLE, ZCODE_COLUMNS]]),
    query: (db, id) => db.prepare(`SELECT task_id, workspace_path, host_id, archived, deleted, cli_deleted FROM ${ZCODE_TABLE} WHERE task_id = ?`).all(id),
    judge: (rows, workspace) => {
        if (!Array.isArray(rows) || rows.length === 0) return ['absent', 'not_indexed'];
        // 同一个 task_id 理论上可能在多个工作区各有一行：有一行满足全部条件就算收录
        const verdicts = rows.map((row) => {
          if (row.host_id !== 'local') return 'not_local_host';
          if (flagged(row.deleted)) return 'deleted';
          if (flagged(row.archived)) return 'archived';
          if (flagged(row.cli_deleted)) return 'cli_deleted';
          if (workspace !== null && !samePath(row.workspace_path, workspace)) return 'workspace_mismatch';
          return 'listed';
        });
        if (verdicts.includes('listed')) return ['confirmed', 'listed'];
        return ['absent', verdicts.find((reason) => reason !== 'workspace_mismatch') ?? 'workspace_mismatch'];
      },
  }, options);
}
