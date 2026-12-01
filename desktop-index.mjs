/**
 * 目标客户端自己的桌面侧会话索引：client-required 下「会话出现在客户端列表里」的唯一受控证据来源（只读查询）。
 *
 * 这些索引都是各端桌面应用自己维护的 SQLite 库。看板只做一件事：按本次会话 ID 参数化地精确查行，再按桌面端自己的列表过滤规则
 * 判断它在不在列表里：
 *  - Codex 用桌面端自己的两份库互相补足（目录表没有的列在状态库里，两份都满足才算收录）：
 *      ~/.codex/sqlite/codex.db 的 local_thread_catalog（+ local_thread_catalog_hosts）：桌面列表只列本机 host（host_id = local）、
 *      来源为 cli / vscode、没被标记缺失的线程；thread_source 是 chatgpt_hidden / ambient_suggestions / pull_request_fix_automation
 *      的不进列表（桌面投影 worker 的排除项，闭集）；
 *      ~/.codex/state_5.sqlite 的 threads：桌面 listPage 只要未归档（archived = 0）且没有父线程（attached_thread_parent_id 为空）的线程，
 *      同样排除上面三种来源。临时线程（ephemeral）由适配器在建线程时就拒绝，状态库里没有对应的列；history_mode 只是
 *      legacy / paginated 两种持久化方式，不是临时开关，这里不拿它做判断。
 *  - ZCode：~/.zcode/v2/tasks-index.sqlite 的 tasks。桌面端的任务按工作区 + task_id 收录，带归档 / 删除标记。
 *
 * 硬规则：
 *  1. 只用 node:sqlite 以 readOnly: true 打开——WAL 感知，读到的是此刻已提交的内容（不用 immutable 去忽略 WAL 冒充实时）；
 *     每次查询打开、查完即关。不写入、不复制、不建库，绝不往索引里补一行来「制造」可见（只读连接本身也写不进去）。
 *  2. 只读结构列（host、来源、缺失 / 归档 / 父线程标记、工作区路径）；标题、搜索正文、meta_json、provider / auth / config
 *     一律不碰。SQL 里就按本次 ID、本机 host、字面工作区限制，不取任意一行来下结论；只有字面路径不等（尾斜杠、符号链接、
 *     大小写不敏感的卷）时才放宽到这一条 ID 自己的行，再按真实路径比较——不会读出别的会话。
 *  3. 库不存在、打不开、结构与核实过的对不上、当前 Node 没有 node:sqlite：一律 unknown（适配器据此在发送前阻断），不猜。
 *  4. SQLite 的报错原文不外传：结果里只有闭集里的 reason 与这里的静态说明。
 *  5. 索引里有一行只说明「桌面端自己的目录收录了它」，不是端到端验收：app-server 新建的会话会不会被收录、多久被收录，
 *     要在真实环境验证（见 docs/superpowers/acceptance/native-client-visibility.md）。
 *
 * 已核实的结构（2026-12-01，只读 PRAGMA table_info 与计数，未读会话内容）：
 *  - Codex local_thread_catalog(host_id, thread_id, …, cwd, source_kind, …, missing_candidate INTEGER NOT NULL, thread_source, …)，
 *    主键 (host_id, thread_id)，没有归档 / 删除 / 父线程列；local_thread_catalog_hosts(host_id, host_kind)，本机为 local / local；
 *  - Codex state_5.sqlite 的 threads(id TEXT PRIMARY KEY, cwd TEXT NOT NULL, source TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
 *    thread_source TEXT, history_mode TEXT NOT NULL DEFAULT 'legacy', attached_thread_parent_id TEXT, …)。source 列的取值含义没有核实，
 *    不读不判；来源过滤用的是目录表的 source_kind 与两份库的 thread_source；
 *  - ZCode tasks(workspace_key, workspace_path, workspace_identity, task_id, …, archived INTEGER NOT NULL, deleted INTEGER NOT NULL,
 *    …, host_id, …, cli_deleted INTEGER, …)，主键 (workspace_key, task_id)；本机 task_id 形如 sess_…、host_id = local。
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
  'listed', 'not_indexed', 'not_local_host', 'marked_missing', 'source_not_listed', 'hidden_source', 'workspace_mismatch', 'archived', 'parent_thread', 'deleted', 'cli_deleted',
  'sqlite_unavailable', 'desktop_index_unavailable', 'schema_unsupported', 'database_unreadable', 'state_unavailable', 'state_missing', 'invalid_id', 'cancelled',
]);
const REASONS = Object.freeze({
  listed: '桌面端自己的会话目录收录了这个会话',
  not_indexed: '桌面端的会话目录里没有这个会话的记录（可能还没同步过来，或桌面端没有收录它）',
  not_local_host: '会话目录里这一条不属于本机',
  marked_missing: '会话目录把这一条标记为「可能已缺失」，桌面端列表不显示它',
  source_not_listed: '这一条的来源不在桌面端列表的范围内（桌面端只列 cli / vscode 来源的线程）',
  hidden_source: '这一条的来源不进桌面端列表（隐藏、后台建议、自动修复这类来源桌面端自己就排除了）',
  workspace_mismatch: '会话目录里这一条的工作区与这次派发的工作区不一致',
  archived: '这一条在桌面端已归档',
  parent_thread: '这一条是挂在别的线程下的子线程，桌面端列表不显示它',
  deleted: '这一条在桌面端已删除',
  cli_deleted: '这一条关联的命令行会话已被删除',
  sqlite_unavailable: '当前 Node 没有 node:sqlite，看板无法只读核对桌面端的会话目录',
  desktop_index_unavailable: '桌面端的会话目录不存在（桌面端可能从未运行过），看板无法确认会话是否出现在列表里',
  schema_unsupported: '桌面端会话目录的结构与核实过的版本不一致（这一端可能升级了），看板无法确认会话是否出现在列表里',
  database_unreadable: '桌面端的会话目录打不开或读不了，看板无法确认会话是否出现在列表里',
  state_unavailable: '桌面端的线程状态库不存在，看板无法确认这一条没有归档、不是子线程',
  state_missing: '桌面端的线程状态库里没有这个会话的记录，看板无法确认它没有归档、不是子线程',
  invalid_id: '会话 ID 的格式不对，看板没法按它精确查询',
  cancelled: '查询在完成之前被调用方中止',
});

/** 与 native-dispatch.mjs 的 DESKTOP_SOURCES 一致：各端受控的桌面侧来源标识。 */
export const CODEX_DESKTOP_SOURCE = 'codex-desktop-catalog';
export const ZCODE_DESKTOP_SOURCE = 'zcode-desktop-index';
/** 桌面端列表默认只列的来源（app-server 的 thread/list 缺省也是这两个；exec / appServer / subAgent 等不在列表里）。 */
const CODEX_LISTED_SOURCE_KINDS = new Set(['cli', 'vscode']);
/** 桌面投影 worker 明确排除的 thread_source（闭集）：隐藏、后台建议、自动修复。 */
const CODEX_HIDDEN_THREAD_SOURCES = new Set(['chatgpt_hidden', 'ambient_suggestions', 'pull_request_fix_automation']);
const CODEX_TABLE = 'local_thread_catalog';
const CODEX_HOSTS_TABLE = 'local_thread_catalog_hosts';
const CODEX_COLUMNS = Object.freeze(['host_id', 'thread_id', 'cwd', 'source_kind', 'missing_candidate', 'thread_source']);
const CODEX_HOST_COLUMNS = Object.freeze(['host_id', 'host_kind']);
/** SQL 里就限定本机 host：主键是 (host_id, thread_id)，这样最多只有一行，同 ID 的远端行遮不住本机行。
 *  hosts 表用 LEFT JOIN 取 host_kind：目录行说自己是 local 还不够，hosts 行也得说它是 local 才算本机证据（judge 里核对）。 */
const CODEX_SELECT = `SELECT c.host_id, c.source_kind, c.thread_source, c.missing_candidate, c.cwd, h.host_kind FROM ${CODEX_TABLE} AS c LEFT JOIN ${CODEX_HOSTS_TABLE} AS h ON h.host_id = c.host_id WHERE c.thread_id = ? AND c.host_id = 'local'`;
const CODEX_STATE_TABLE = 'threads';
const CODEX_STATE_COLUMNS = Object.freeze(['id', 'cwd', 'archived', 'thread_source', 'attached_thread_parent_id']);
const CODEX_STATE_SELECT = `SELECT id, cwd, archived, thread_source, attached_thread_parent_id FROM ${CODEX_STATE_TABLE} WHERE id = ?`;
const ZCODE_TABLE = 'tasks';
const ZCODE_COLUMNS = Object.freeze(['task_id', 'workspace_path', 'host_id', 'archived', 'deleted', 'cli_deleted']);
const ZCODE_SELECT = `SELECT task_id, workspace_path, host_id, archived, deleted, cli_deleted FROM ${ZCODE_TABLE} WHERE task_id = ?`;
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
 * 先按字面工作区限定查，查不到再放宽到这一条 ID 自己的全部行：字面路径不等（尾斜杠、符号链接、大小写）时还得拿这一条来按真实路径
 * 比较，同时区分「没收录」与「工作区不一致」。放宽后仍然只有本次 ID 的行，没有别的会话。
 */
function scopedQuery(db, select, scopeColumn, id, workspace) {
  const scoped = workspace === null ? null : db.prepare(`${select} AND ${scopeColumn} = ?`).all(id, workspace);
  return scoped !== null && scoped.length > 0 ? scoped : db.prepare(select).all(id);
}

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
 * @param {string} spec.select 参数化、按 ID 精确查、只取结构列的 SELECT 语句（WHERE 以本次 ID 结尾，工作区限定由外壳追加）
 * @param {string} spec.scopeColumn 这份索引里的工作区列（SQL 里按字面工作区限定用）
 * @param {Function} spec.judge (rows, workspace) => [state, reason]
 * @param {object|null} [spec.state] 第二份库（补足目录表没有的列）：{ locate, schema, select, judge, missing }，
 *   目录表判定为收录之后再查它；它的结论就是最终结论。missing = 这份库不存在时的 reason
 * @param {object} options
 * @param {string} [options.home] 用户主目录（测试注入假 HOME）
 * @param {Function} [options.loadSqlite] 异步返回 DatabaseSync 构造函数（测试注入「node:sqlite 不可用」）
 * @param {number} [options.pollAttempts] confirm 最多查几次
 * @param {number} [options.pollIntervalMs] 两次查询之间的等待
 * @param {Function} [options.sleepImpl] 等待方式（测试注入）
 */
function createDesktopIndex({ source, kind, label, display, locate, schema, select, scopeColumn, judge, state = null }, { home = os.homedir(), loadSqlite = loadSqliteModule, pollAttempts = DEFAULT_POLL_ATTEMPTS, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, sleepImpl = sleep } = {}) {
  const file = locate(home);
  const stateFile = state ? state.locate(home) : null;
  const attempts = Number.isInteger(pollAttempts) && pollAttempts > 0 ? pollAttempts : DEFAULT_POLL_ATTEMPTS;
  const interval = Number.isInteger(pollIntervalMs) && pollIntervalMs >= 0 ? pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
  /** 能力结论里每个 reason 对应的下一步（闭集）。 */
  const nextSteps = {
    sqlite_unavailable: '把 Node 升级到 22.13 以上（自带 node:sqlite）后重试；或明确改用看板可见模式',
    desktop_index_unavailable: `先打开 ${label} 桌面端（让它建立会话目录）后重试；或明确改用看板可见模式`,
    state_unavailable: `先打开 ${label} 桌面端（让它建立线程状态库）后重试；或明确改用看板可见模式`,
    schema_unsupported: '把 Agent Board 升级到支持这一端当前版本的版本后重试；或明确改用看板可见模式',
    database_unreadable: `打开 ${label} 桌面端确认它能正常显示会话列表后重试；或明确改用看板可见模式`,
  };
  const found = (state, reason) => Object.freeze({ state, reason, detail: REASONS[reason] ?? '', source });
  const unavailable = (reason) => Object.freeze({ supported: false, reason, detail: `${label}：${REASONS[reason] ?? ''}`, nextStep: nextSteps[reason] ?? `打开 ${label} 客户端确认会话是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替` });

  /** 定位并准备只读连接（不在这里打开）：node:sqlite 不在、文件不在都按对应 reason 返回。 */
  async function open(target, missing) {
    if (typeof loadSqlite !== 'function') return { ok: false, reason: 'sqlite_unavailable' };
    let DatabaseSync;
    try { DatabaseSync = await loadSqlite(); } catch { return { ok: false, reason: 'sqlite_unavailable' }; }
    if (typeof DatabaseSync !== 'function') return { ok: false, reason: 'sqlite_unavailable' };
    if (!fs.existsSync(target)) return { ok: false, reason: missing };
    return { ok: true, DatabaseSync, file: target };
  }
  const openCatalog = () => open(file, 'desktop_index_unavailable');
  const openState = () => open(stateFile, state.missing);

  /** 这份索引能不能用来确认：node:sqlite 在、库在、结构对得上（有第二份库的也一并核对）。结果只含 supported / reason / detail / nextStep。 */
  async function available() {
    const opened = await openCatalog();
    if (!opened.ok) return unavailable(opened.reason);
    const read = readReadOnly(opened.DatabaseSync, opened.file, schema, () => null);
    if (!read.ok) return unavailable(read.reason);
    if (!state) return Object.freeze({ supported: true, reason: source });
    const openedState = await openState();
    if (!openedState.ok) return unavailable(openedState.reason);
    const readState = readReadOnly(openedState.DatabaseSync, openedState.file, state.schema, () => null);
    return readState.ok ? Object.freeze({ supported: true, reason: source }) : unavailable(readState.reason);
  }

  /** 按 ID 精确查一次并按桌面端的规则判断（给了 workspace 就同时要求工作区一致）。查不了就是 unknown，不猜。 */
  async function lookup(id, { workspace = null } = {}) {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) return found('unknown', 'invalid_id');
    const opened = await openCatalog();
    if (!opened.ok) return found('unknown', opened.reason);
    const read = readReadOnly(opened.DatabaseSync, opened.file, schema, (db) => scopedQuery(db, select, scopeColumn, id, workspace));
    if (!read.ok) return found('unknown', read.reason);
    const [verdict, reason] = judge(read.value, workspace);
    if (verdict !== 'confirmed' || !state) return found(verdict, reason);
    // 目录表说收录了：还要到状态库里核对这一条没有归档、不是子线程、来源同样没被排除——查不了就是 unknown，不拿「刚建的不会被归档」当证据
    const openedState = await openState();
    if (!openedState.ok) return found('unknown', openedState.reason);
    const readState = readReadOnly(openedState.DatabaseSync, openedState.file, state.schema, (db) => db.prepare(state.select).all(id));
    if (!readState.ok) return found('unknown', readState.reason);
    const [finalState, finalReason] = state.judge(readState.value, workspace);
    return found(finalState, finalReason);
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
 * Codex 桌面端的会话目录（~/.codex/sqlite/codex.db 的 local_thread_catalog + ~/.codex/state_5.sqlite 的 threads）。
 * 确认条件（都满足才算 confirmed）：目录表里按 thread_id + 本机 host 精确查到、host_kind = local、missing_candidate = 0、
 * source_kind ∈ {cli, vscode}、thread_source 不在排除集合里、cwd 与工作区一致；状态库里同一 ID 的那一行 archived = 0、
 * attached_thread_parent_id 为空、thread_source 同样不在排除集合里、cwd 与工作区一致。查不到 / 任一不满足 = absent；库或结构有问题 = unknown。
 */
export function createCodexDesktopIndex(options = {}) {
  return createDesktopIndex({
    source: CODEX_DESKTOP_SOURCE, kind: 'thread', label: 'Codex', display: '~/.codex/sqlite/codex.db',
    locate: (home) => path.join(home, '.codex', 'sqlite', 'codex.db'),
    schema: new Map([[CODEX_TABLE, CODEX_COLUMNS], [CODEX_HOSTS_TABLE, CODEX_HOST_COLUMNS]]),
    // 只取结构列；参数化、按本次 ID + 本机 host 精确查；不读 display_title 等正文型元数据
    select: CODEX_SELECT,
    scopeColumn: 'c.cwd',
    judge: (rows, workspace) => {
      // SQL 已限定本机 host，主键 (host_id, thread_id) 决定最多一行——不取任意一行下结论
      const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
      if (!row) return ['absent', 'not_indexed'];
      // 目录行的 host_id 写着 local，还要 hosts 行也认它是 local：没有对应的 hosts 行（LEFT JOIN 得到 null）、remote、
      // 不认识的值都证明不了「这一条属于本机的列表」，不能凭目录行自己的一句话就确认
      if (row.host_kind !== 'local') return ['absent', 'not_local_host'];
      if (flagged(row.missing_candidate)) return ['absent', 'marked_missing'];
      if (typeof row.source_kind !== 'string' || !CODEX_LISTED_SOURCE_KINDS.has(row.source_kind)) return ['absent', 'source_not_listed'];
      if (CODEX_HIDDEN_THREAD_SOURCES.has(row.thread_source)) return ['absent', 'hidden_source'];
      // 没给工作区（只是查在不在）就跳过这一条
      if (workspace !== null && !samePath(row.cwd, workspace)) return ['absent', 'workspace_mismatch'];
      return ['confirmed', 'listed'];
    },
    state: {
      locate: (home) => path.join(home, '.codex', 'state_5.sqlite'),
      missing: 'state_unavailable',
      schema: new Map([[CODEX_STATE_TABLE, CODEX_STATE_COLUMNS]]),
      select: CODEX_STATE_SELECT,
      judge: (rows, workspace) => {
        const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
        if (!row) return ['unknown', 'state_missing'];
        if (flagged(row.archived)) return ['absent', 'archived'];
        // 桌面 listPage 只要 parentThreadId 为 null 的：这一列可空，非空（哪怕是空串）都按有父线程处理
        if (row.attached_thread_parent_id !== null && row.attached_thread_parent_id !== undefined) return ['absent', 'parent_thread'];
        if (CODEX_HIDDEN_THREAD_SOURCES.has(row.thread_source)) return ['absent', 'hidden_source'];
        if (workspace !== null && !samePath(row.cwd, workspace)) return ['absent', 'workspace_mismatch'];
        return ['confirmed', 'listed'];
      },
    },
  }, options);
}

/**
 * ZCode 桌面端的任务索引（~/.zcode/v2/tasks-index.sqlite 的 tasks）。确认条件（都满足才算 confirmed）：按 task_id 精确查到、
 * host_id = local、archived = 0、deleted = 0、cli_deleted 为空或 0、workspace_path 与工作区一致（SQL 先按字面工作区限定）。
 * 查不到 / 任一不满足 = absent；库或结构有问题 = unknown。title / meta_json / searchable_text / cli_title 一律不读。
 */
export function createZcodeDesktopIndex(options = {}) {
  return createDesktopIndex({
    source: ZCODE_DESKTOP_SOURCE, kind: 'session', label: 'ZCode', display: '~/.zcode/v2/tasks-index.sqlite',
    locate: (home) => path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'),
    schema: new Map([[ZCODE_TABLE, ZCODE_COLUMNS]]),
    select: ZCODE_SELECT,
    scopeColumn: 'workspace_path',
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
