/**
 * desktop-index.mjs 自测：node --test test/
 * 全部用临时目录里的假 HOME 与假 HOME 下用 node:sqlite 建的假索引库（结构与 2026-12-01 只读核实的一致），不碰真实索引。
 * 反复核对：
 *  1. 只读：查询前后库文件的摘要不变、行数不变（看板不往索引里补行来「制造」可见）；
 *  2. 只读结构列：标题 / 正文 / meta_json 里放的标记文字不会出现在任何输出里；
 *  3. 按桌面端自己的过滤规则判断：本机 host（目录行 host_id 与 hosts 行的 host_kind 都是 local，缺 hosts 行也不算）、未标记缺失、来源在列表范围内、不隐藏（chatgpt_hidden / ambient_suggestions /
 *     pull_request_fix_automation 闭集）、工作区一致；Codex 还要到 ~/.codex/state_5.sqlite 的 threads 里核对同一 ID 未归档、不是子线程
 *     （ZCode：未归档 / 未删除）；SQL 在库里就按本次 ID + 本机 host + 字面工作区限定，不取任意一行下结论；
 *  4. 库不存在 / 打不开 / 结构不对 / 没有 node:sqlite / ID 不合法、状态库缺行或结构不支持 → unknown，不猜，SQLite 报错原文不外传；
 *  5. WAL 感知：别的连接写在 WAL 里还没合并进主文件时也读得到（不用 immutable）；confirm 的轮询有界、可被中止。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX_DESKTOP_SOURCE, LOOKUP_REASONS, ZCODE_DESKTOP_SOURCE, createCodexDesktopIndex, createZcodeDesktopIndex, samePath } from '../desktop-index.mjs';
import { desktopSourceFor } from '../native-dispatch.mjs';

const sqlite = await import('node:sqlite').catch(() => null);
const DatabaseSync = sqlite?.DatabaseSync ?? null;
/** 当前 Node 没有 node:sqlite 时跳过需要建库的用例（模块本身按「查不了」处理，这部分逻辑由「没有 node:sqlite」用例覆盖）。 */
const SKIP_DB = !DatabaseSync;

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-desktop-index-'));
const WS = path.join(HOME, 'ws');
fs.mkdirSync(WS, { recursive: true });
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

/** 内容型字段里放的标记：任何查询结果里都不该出现它。 */
const MARKER = 'CONTENT-MARKER-do-not-read-9c1f';
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const noSqlite = async () => { throw new Error('node:sqlite is not available'); };

function codexRow(threadId, overrides = {}) {
  return {
    host_id: 'local', thread_id: threadId, display_title: MARKER, source_created_at: 1, source_updated_at: 1, cwd: WS,
    source_kind: 'vscode', source_detail: null, model_provider: MARKER, git_branch: null, observation_sequence: 1, missing_candidate: 0,
    thread_source: 'user', source_recency_at: 1, pending_observed_title: 0, project_id: null, conversation_origin: null, trial_conversation_type: null, chatgpt_async_status: null,
    ...overrides,
  };
}

/** 按 2026-12-01 只读核实过的结构建一个假的 Codex 会话目录（含正文型字段，用来证明它们不会被读出来）。 */
/** 每次都重建库（连同 WAL / 共享内存文件），用例之间互不影响。 */
function fresh(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
}
function makeCodexDb(file, rows, { withHosts = true, hosts = [['local', 'local'], ['chatgpt:1', 'chatgpt']], dropColumn = null } = {}) {
  fresh(file);
  const db = new DatabaseSync(file);
  const columns = Object.keys(codexRow('x')).filter((name) => name !== dropColumn);
  db.exec(`CREATE TABLE local_thread_catalog (${columns.map((name) => `${name} ${name === 'missing_candidate' ? 'INTEGER NOT NULL' : name === 'observation_sequence' || name === 'pending_observed_title' || name === 'chatgpt_async_status' ? 'INTEGER' : name === 'source_created_at' || name === 'source_updated_at' || name === 'source_recency_at' ? 'REAL NOT NULL' : 'TEXT'}`).join(', ')}, PRIMARY KEY (host_id, thread_id))`);
  if (withHosts) {
    db.exec('CREATE TABLE local_thread_catalog_hosts (host_id TEXT PRIMARY KEY, host_kind TEXT)');
    for (const [hostId, hostKind] of hosts) db.prepare('INSERT INTO local_thread_catalog_hosts VALUES (?, ?)').run(hostId, hostKind);
  }
  const insert = db.prepare(`INSERT INTO local_thread_catalog (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => row[name] ?? null));
  db.close();
  return file;
}

/** Codex 的线程状态库（~/.codex/state_5.sqlite 的 threads，结构按 2026-12-01 只读 PRAGMA 核实的）：只建用到的结构列，标题列放标记证明不会被读。 */
function codexStateRow(threadId, overrides = {}) {
  return { id: threadId, cwd: WS, source: 'vscode', archived: 0, thread_source: 'user', history_mode: 'legacy', attached_thread_parent_id: null, title: MARKER, ...overrides };
}
function makeCodexStateDb(file, rows, { dropColumn = null } = {}) {
  fresh(file);
  const db = new DatabaseSync(file);
  const columns = Object.keys(codexStateRow('x')).filter((name) => name !== dropColumn);
  const types = { id: 'TEXT PRIMARY KEY', cwd: 'TEXT NOT NULL', source: 'TEXT NOT NULL', archived: 'INTEGER NOT NULL DEFAULT 0', thread_source: 'TEXT', history_mode: "TEXT NOT NULL DEFAULT 'legacy'", attached_thread_parent_id: 'TEXT', title: "TEXT NOT NULL DEFAULT ''" };
  db.exec(`CREATE TABLE threads (${columns.map((name) => `${name} ${types[name]}`).join(', ')})`);
  const insert = db.prepare(`INSERT INTO threads (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => row[name] ?? null));
  db.close();
  return file;
}

const CODEX_FILE = path.join(HOME, '.codex', 'sqlite', 'codex.db');
const STATE_FILE = path.join(HOME, '.codex', 'state_5.sqlite');
const GOOD = '11111111-1111-4111-8111-111111111111';
/** [目录表里的行, 期望 state, 期望 reason, 状态库里同一 ID 的行覆盖] */
const VARIANTS = {
  'local / vscode / 未标记缺失 → confirmed': [codexRow(GOOD), 'confirmed', 'listed'],
  '来源是 cli 也算': [codexRow(GOOD, { source_kind: 'cli' }), 'confirmed', 'listed'],
  'thread_source 为空也算': [codexRow(GOOD, { thread_source: null }), 'confirmed', 'listed'],
  '不在本机 host（远程）': [codexRow(GOOD, { host_id: 'ssh:box' }), 'absent', 'not_indexed'],
  'hosts 表里没有这个 host': [codexRow(GOOD, { host_id: 'ghost' }), 'absent', 'not_indexed'],
  '被标记为可能已缺失': [codexRow(GOOD, { missing_candidate: 1 }), 'absent', 'marked_missing'],
  '来源是 exec（桌面端列表不列）': [codexRow(GOOD, { source_kind: 'exec' }), 'absent', 'source_not_listed'],
  '来源是 appServer（桌面端默认列表不列）': [codexRow(GOOD, { source_kind: 'appServer' }), 'absent', 'source_not_listed'],
  '来源是 chatgpt': [codexRow(GOOD, { source_kind: 'chatgpt' }), 'absent', 'source_not_listed'],
  '被标为隐藏': [codexRow(GOOD, { thread_source: 'chatgpt_hidden' }), 'absent', 'hidden_source'],
  '后台建议来源（ambient_suggestions）不进列表': [codexRow(GOOD, { thread_source: 'ambient_suggestions' }), 'absent', 'hidden_source'],
  '自动修复来源（pull_request_fix_automation）不进列表': [codexRow(GOOD, { thread_source: 'pull_request_fix_automation' }), 'absent', 'hidden_source'],
  '工作区不一致': [codexRow(GOOD, { cwd: path.join(HOME, 'other-ws') }), 'absent', 'workspace_mismatch'],
  '工作区字段为空': [codexRow(GOOD, { cwd: null }), 'absent', 'workspace_mismatch'],
  '状态库里已归档': [codexRow(GOOD), 'absent', 'archived', { archived: 1 }],
  '状态库里是子线程（有父线程）': [codexRow(GOOD), 'absent', 'parent_thread', { attached_thread_parent_id: '22222222-2222-4222-8222-222222222222' }],
  '状态库里父线程字段是空串（不当作没有父线程）': [codexRow(GOOD), 'absent', 'parent_thread', { attached_thread_parent_id: '' }],
  '状态库里的来源是后台建议（目录表没标）': [codexRow(GOOD), 'absent', 'hidden_source', { thread_source: 'ambient_suggestions' }],
  '状态库里的工作区不一致': [codexRow(GOOD), 'absent', 'workspace_mismatch', { cwd: path.join(HOME, 'other-ws') }],
};
const removeCodexState = () => { for (const suffix of ['', '-wal', '-shm']) fs.rmSync(STATE_FILE + suffix, { force: true }); };

test('Codex 桌面索引：来源标识与核心的 DESKTOP_SOURCES 一致，reason 都在闭集里', () => {
  const index = createCodexDesktopIndex({ home: HOME });
  assert.equal(index.source, CODEX_DESKTOP_SOURCE);
  assert.equal(desktopSourceFor('codex'), CODEX_DESKTOP_SOURCE);
  assert.equal(createZcodeDesktopIndex({ home: HOME }).source, ZCODE_DESKTOP_SOURCE);
  assert.equal(desktopSourceFor('zcode'), ZCODE_DESKTOP_SOURCE);
  assert.equal(index.kind, 'thread');
  assert.equal(index.file, '~/.codex/sqlite/codex.db');
  for (const reason of ['listed', 'not_indexed', 'not_local_host', 'marked_missing', 'source_not_listed', 'hidden_source', 'workspace_mismatch', 'archived', 'parent_thread', 'deleted', 'cli_deleted', 'sqlite_unavailable', 'desktop_index_unavailable', 'schema_unsupported', 'database_unreadable', 'state_unavailable', 'state_missing', 'invalid_id', 'cancelled']) assert.ok(LOOKUP_REASONS.includes(reason), reason);
  assert.equal(LOOKUP_REASONS.length, new Set(LOOKUP_REASONS).size, 'reason 不重复');
});

test('Codex 桌面索引：按桌面端自己的过滤规则逐条判断（目录表 + 状态库），只读结构列，库文件不变', { skip: SKIP_DB }, async () => {
  const idOf = (i) => `${i}0000000-0000-4000-8000-000000000000`;
  const rows = Object.values(VARIANTS).map(([row], i) => codexRow(idOf(i), { ...row, thread_id: idOf(i) }));
  makeCodexDb(CODEX_FILE, rows);
  makeCodexStateDb(STATE_FILE, Object.values(VARIANTS).map(([, , , stateRow = {}], i) => codexStateRow(idOf(i), stateRow)));
  const before = [sha(CODEX_FILE), sha(STATE_FILE)];
  const index = createCodexDesktopIndex({ home: HOME, pollAttempts: 1 });
  assert.deepEqual(await index.available(), { supported: true, reason: CODEX_DESKTOP_SOURCE });
  const outputs = [];
  for (const [i, [name, [, state, reason]]] of Object.entries(VARIANTS).entries()) {
    const found = await index.lookup(idOf(i), { workspace: WS });
    assert.deepEqual({ state: found.state, reason: found.reason, source: found.source }, { state, reason, source: CODEX_DESKTOP_SOURCE }, name);
    assert.equal(typeof found.detail, 'string');
    outputs.push(JSON.stringify(found));
  }
  const missing = await index.lookup('99999999-9999-4999-8999-999999999999', { workspace: WS });
  assert.deepEqual([missing.state, missing.reason], ['absent', 'not_indexed']);
  assert.deepEqual([sha(CODEX_FILE), sha(STATE_FILE)], before, '查询前后两份库文件的摘要必须一致（只读）');
  assert.ok(!outputs.join('\n').includes(MARKER), '正文型字段的内容不能出现在查询结果里');
  // 不给工作区：只看在不在（工作区不一致的那一条也算收录）
  const anywhere = await index.lookup('10000000-0000-4000-8000-000000000000', {});
  assert.deepEqual([anywhere.state, anywhere.reason], ['confirmed', 'listed']);
});

test('Codex 桌面索引：工作区比较按解析后的路径与真实路径（尾斜杠、符号链接），不是字符串相等', { skip: SKIP_DB }, async () => {
  makeCodexDb(CODEX_FILE, [codexRow(GOOD)]);
  makeCodexStateDb(STATE_FILE, [codexStateRow(GOOD)]);
  const index = createCodexDesktopIndex({ home: HOME, pollAttempts: 1 });
  assert.equal((await index.lookup(GOOD, { workspace: `${WS}/` })).state, 'confirmed');
  assert.equal((await index.lookup(GOOD, { workspace: path.join(HOME, 'ws', '..', 'ws') })).state, 'confirmed');
  const link = path.join(HOME, 'ws-link');
  fs.symlinkSync(WS, link);
  assert.equal((await index.lookup(GOOD, { workspace: link })).state, 'confirmed');
  assert.equal(samePath(link, WS), true);
  assert.equal(samePath(link, path.join(HOME, 'other')), false);
  assert.equal(samePath(null, WS), false);
  assert.equal(samePath('', ''), false);
});

test('Codex 桌面索引：参数化精确查询——像 SQL 的 ID 不会被当成语句，也确认不了别的行', { skip: SKIP_DB }, async () => {
  makeCodexDb(CODEX_FILE, [codexRow(GOOD)]);
  makeCodexStateDb(STATE_FILE, [codexStateRow(GOOD)]);
  const index = createCodexDesktopIndex({ home: HOME, pollAttempts: 1 });
  for (const id of ["x' OR '1'='1", `${GOOD}' --`, 'a b', `${GOOD}\n`, '']) {
    const found = await index.lookup(id, { workspace: WS });
    assert.equal(found.state, 'unknown', JSON.stringify(id));
    assert.equal(found.reason, 'invalid_id');
  }
  assert.equal((await index.lookup(`' OR 1=1 --`)).state, 'unknown');
});

test('Codex 桌面索引：库不存在 / 没有 node:sqlite / 库打不开 / 结构不对 → unknown，不猜，报错原文不外传', { skip: SKIP_DB }, async () => {
  const emptyHome = path.join(HOME, 'empty-home');
  const missing = createCodexDesktopIndex({ home: emptyHome, pollAttempts: 1 });
  const unavailable = await missing.available();
  assert.equal(unavailable.supported, false);
  assert.equal(unavailable.reason, 'desktop_index_unavailable');
  assert.match(unavailable.detail, /Codex/);
  assert.ok(unavailable.nextStep);
  assert.deepEqual([unavailable.detail, unavailable.nextStep].join(' '), unavailable.detail + ' ' + unavailable.nextStep);
  const found = await missing.lookup(GOOD, { workspace: WS });
  assert.deepEqual([found.state, found.reason], ['unknown', 'desktop_index_unavailable']);

  const noModule = createCodexDesktopIndex({ home: HOME, loadSqlite: noSqlite, pollAttempts: 1 });
  assert.equal((await noModule.available()).reason, 'sqlite_unavailable');
  assert.equal((await noModule.lookup(GOOD, { workspace: WS })).reason, 'sqlite_unavailable');

  // 目录表在、状态库不存在：能力结论与查询都是 unknown，不拿「刚建的线程不会被归档」当证据
  const catalogOnlyHome = path.join(HOME, 'catalog-only-home');
  makeCodexDb(path.join(catalogOnlyHome, '.codex', 'sqlite', 'codex.db'), [codexRow(GOOD)]);
  const catalogOnly = createCodexDesktopIndex({ home: catalogOnlyHome, pollAttempts: 1 });
  const catalogOnlyAvailable = await catalogOnly.available();
  assert.deepEqual([catalogOnlyAvailable.supported, catalogOnlyAvailable.reason, catalogOnlyAvailable.nextStep], [false, 'state_unavailable', '先打开 Codex 桌面端（让它建立线程状态库）后重试；或明确改用看板可见模式']);
  assert.match(catalogOnlyAvailable.detail, /Codex：.*线程状态库不存在/);
  assert.deepEqual([catalogOnlyAvailable.detail, catalogOnlyAvailable.nextStep].join(' '), catalogOnlyAvailable.detail + ' ' + catalogOnlyAvailable.nextStep);
  assert.deepEqual([await catalogOnly.lookup(GOOD, { workspace: WS })].map((r) => [r.state, r.reason]), [['unknown', 'state_unavailable']]);
  // 状态库在、结构不支持（缺 attached_thread_parent_id 列）：unknown，不猜
  makeCodexStateDb(path.join(catalogOnlyHome, '.codex', 'state_5.sqlite'), [codexStateRow(GOOD)], { dropColumn: 'attached_thread_parent_id' });
  const oldState = createCodexDesktopIndex({ home: catalogOnlyHome, pollAttempts: 1 });
  assert.deepEqual([(await oldState.available()).reason, (await oldState.lookup(GOOD, { workspace: WS })).reason], ['schema_unsupported', 'schema_unsupported']);
  // 状态库在、结构对、但没有这个 ID 的行：unknown（说不清它有没有归档、是不是子线程）
  makeCodexStateDb(path.join(catalogOnlyHome, '.codex', 'state_5.sqlite'), [codexStateRow('33333333-3333-4333-8333-333333333333')]);
  const stateMissing = createCodexDesktopIndex({ home: catalogOnlyHome, pollAttempts: 1 });
  assert.deepEqual([(await stateMissing.available()).supported, (await stateMissing.lookup(GOOD, { workspace: WS })).reason], [true, 'state_missing']);
  // 状态库坏了：unknown，报错原文不外传
  fs.writeFileSync(path.join(catalogOnlyHome, '.codex', 'state_5.sqlite'), `this is not a database ${MARKER} SQLITE_STATE_SECRET`);
  const corruptState = await createCodexDesktopIndex({ home: catalogOnlyHome, pollAttempts: 1 }).lookup(GOOD, { workspace: WS });
  assert.deepEqual([corruptState.state, corruptState.reason], ['unknown', 'database_unreadable']);
  assert.ok(!JSON.stringify(corruptState).includes('SQLITE_STATE_SECRET'));
  // 目录表里没有这一条：不看状态库也足够下 absent 的结论
  makeCodexStateDb(path.join(catalogOnlyHome, '.codex', 'state_5.sqlite'), []);
  makeCodexDb(path.join(catalogOnlyHome, '.codex', 'sqlite', 'codex.db'), []);
  assert.deepEqual([(await createCodexDesktopIndex({ home: catalogOnlyHome, pollAttempts: 1 }).lookup(GOOD, { workspace: WS })).reason], ['not_indexed']);

  // 库「打不开」：一个不是 SQLite 的文件，里面埋一段像报错的文字
  const corruptHome = path.join(HOME, 'corrupt-home');
  makeCodexDb(path.join(corruptHome, '.codex', 'sqlite', 'codex.db'), [codexRow(GOOD)]);
  makeCodexStateDb(path.join(corruptHome, '.codex', 'state_5.sqlite'), [codexStateRow(GOOD)]);
  fs.writeFileSync(path.join(corruptHome, '.codex', 'sqlite', 'codex.db'), `this is not a database ${MARKER} SQLITE_SECRET_ERROR_TEXT`);
  const corrupt = createCodexDesktopIndex({ home: corruptHome, pollAttempts: 1 });
  const corruptAvailable = await corrupt.available();
  assert.equal(corruptAvailable.supported, false);
  assert.equal(corruptAvailable.reason, 'database_unreadable');
  const corruptFound = await corrupt.lookup(GOOD, { workspace: WS });
  assert.deepEqual([corruptFound.state, corruptFound.reason], ['unknown', 'database_unreadable']);
  const text = JSON.stringify([corruptAvailable, corruptFound]);
  assert.ok(!/not a database|SQLITE_SECRET|MARKER|file is not/.test(text), text);

  // 结构不对：缺了 missing_candidate 列（这一端升级了表）
  const oldHome = path.join(HOME, 'old-home');
  makeCodexDb(path.join(oldHome, '.codex', 'sqlite', 'codex.db'), [codexRow(GOOD)], { dropColumn: 'missing_candidate' });
  makeCodexStateDb(path.join(oldHome, '.codex', 'state_5.sqlite'), [codexStateRow(GOOD)]);
  const old = createCodexDesktopIndex({ home: oldHome, pollAttempts: 1 });
  const oldAvailable = await old.available();
  assert.equal(oldAvailable.supported, false);
  assert.equal(oldAvailable.reason, 'schema_unsupported');
  assert.deepEqual([(await old.lookup(GOOD, { workspace: WS })).reason], ['schema_unsupported']);
  // 缺了 hosts 表：同样按结构不对处理
  const noHostsHome = path.join(HOME, 'no-hosts-home');
  makeCodexDb(path.join(noHostsHome, '.codex', 'sqlite', 'codex.db'), [codexRow(GOOD)], { withHosts: false });
  assert.equal((await createCodexDesktopIndex({ home: noHostsHome, pollAttempts: 1 }).available()).reason, 'schema_unsupported');
});

test('Codex 桌面索引：能力结论里的 detail / nextStep 只是闭集里的静态文字', { skip: SKIP_DB }, async () => {
  const index = createCodexDesktopIndex({ home: path.join(HOME, 'empty-home') });
  const out = await index.available();
  assert.equal(out.supported, false);
  assert.ok(Object.isFrozen(out));
  assert.deepEqual(Object.keys(out).sort(), ['detail', 'nextStep', 'reason', 'supported']);
});

test('Codex 桌面索引：WAL 感知——别的连接写在 WAL 里还没合并进主文件，也读得到（不用 immutable）', { skip: SKIP_DB }, async () => {
  makeCodexDb(CODEX_FILE, []);
  makeCodexStateDb(STATE_FILE, [codexStateRow(GOOD)]);
  const index = createCodexDesktopIndex({ home: HOME, pollAttempts: 1 });
  assert.equal((await index.lookup(GOOD, { workspace: WS })).state, 'absent');
  // 写连接保持打开：新行留在 WAL 里，主文件还没有它
  const writer = new DatabaseSync(CODEX_FILE);
  writer.exec('PRAGMA journal_mode = WAL');
  writer.exec('PRAGMA wal_autocheckpoint = 0');
  const columns = Object.keys(codexRow('x'));
  writer.prepare(`INSERT INTO local_thread_catalog (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((name) => codexRow(GOOD)[name] ?? null));
  try {
    assert.ok(fs.existsSync(`${CODEX_FILE}-wal`), '测试前提：这一行还在 WAL 里');
    const found = await index.lookup(GOOD, { workspace: WS });
    assert.deepEqual([found.state, found.reason], ['confirmed', 'listed']);
  } finally { writer.close(); }
});

test('Codex 桌面索引：confirm 有界轮询——没收录就查到次数用完为止，中途收录立刻返回，被中止如实说', { skip: SKIP_DB }, async () => {
  makeCodexDb(CODEX_FILE, []);
  makeCodexStateDb(STATE_FILE, [codexStateRow(GOOD), codexStateRow('22222222-2222-4222-8222-222222222222')]);
  const index = createCodexDesktopIndex({ home: HOME, pollAttempts: 4, pollIntervalMs: 5 });
  let found = await index.confirm(GOOD, { workspace: WS });
  assert.deepEqual([found.state, found.reason], ['absent', 'not_indexed']);

  // 第二次查询之后索引里出现这一行（模拟桌面端同步）
  let sleeps = 0;
  const syncing = createCodexDesktopIndex({ home: HOME, pollAttempts: 4, sleepImpl: async (ms) => {
    sleeps += 1;
    if (sleeps === 2) {
      const db = new DatabaseSync(CODEX_FILE);
      const columns = Object.keys(codexRow('x'));
      db.prepare(`INSERT INTO local_thread_catalog (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((name) => codexRow(GOOD)[name] ?? null));
      db.close();
    }
  } });
  found = await syncing.confirm(GOOD, { workspace: WS });
  assert.deepEqual([found.state, found.reason], ['confirmed', 'listed']);
  assert.equal(sleeps, 2);

  const controller = new AbortController();
  controller.abort();
  found = await index.confirm('22222222-2222-4222-8222-222222222222', { workspace: WS, signal: controller.signal });
  assert.deepEqual([found.state, found.reason], ['unknown', 'cancelled']);
  // 已收录 / 查不了：只查一次，不轮询
  let lookups = 0;
  const once = createCodexDesktopIndex({ home: HOME, pollAttempts: 5, sleepImpl: async () => { lookups += 1; } });
  await once.confirm(GOOD, { workspace: WS });
  await once.confirm("bad' id", { workspace: WS });
  assert.equal(lookups, 0);
});

/** ZCode 桌面索引：同样的矩阵。 */
function zcodeRow(taskId, overrides = {}) {
  return {
    workspace_key: 'k', workspace_path: WS, workspace_identity: null, task_id: taskId, title: MARKER, task_status: 'completed', provider: MARKER, mode: 'build', model: MARKER,
    migration_source: null, forked_from_task_id: null, created_at: 1, updated_at: 1, unread_at: null, last_unread_at: null, pinned: 0, archived: 0, deleted: 0, title_overridden: 0,
    meta_json: MARKER, searchable_text: MARKER, cron_automation_id: null, off_peak_task_id: null, host_id: 'local', root_path: null, project_id: null, execution_directories: null,
    sort_order: null, cli_title: MARKER, handoff_pending: 0, cli_title_source: null, cli_created_at: null, cli_updated_at: null, cli_last_outcome: null, cli_deleted: null, worktree_root: null,
    ...overrides,
  };
}
function makeZcodeDb(file, rows, { dropColumn = null } = {}) {
  fresh(file);
  const db = new DatabaseSync(file);
  const columns = Object.keys(zcodeRow('x')).filter((name) => name !== dropColumn);
  const integers = new Set(['created_at', 'updated_at', 'unread_at', 'last_unread_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'handoff_pending', 'sort_order', 'cli_created_at', 'cli_updated_at', 'cli_deleted']);
  db.exec(`CREATE TABLE tasks (${columns.map((name) => `${name} ${integers.has(name) ? 'INTEGER' : 'TEXT'}${['workspace_key', 'workspace_path', 'task_id', 'mode', 'created_at', 'updated_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'meta_json', 'searchable_text'].includes(name) ? ' NOT NULL' : ''}`).join(', ')}, PRIMARY KEY (workspace_key, task_id))`);
  const insert = db.prepare(`INSERT INTO tasks (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => row[name] ?? null));
  db.close();
  return file;
}
const ZCODE_FILE = path.join(HOME, '.zcode', 'v2', 'tasks-index.sqlite');
const SESS = 'sess_0123456789abcdef0123456789abcdef';
const Z_VARIANTS = {
  '本机 / 未归档 / 未删除 → confirmed': [zcodeRow(SESS), 'confirmed', 'listed'],
  'cli_deleted 为 0 也算': [zcodeRow(SESS, { cli_deleted: 0 }), 'confirmed', 'listed'],
  '不在本机 host': [zcodeRow(SESS, { host_id: 'remote-1' }), 'absent', 'not_local_host'],
  '已删除': [zcodeRow(SESS, { deleted: 1 }), 'absent', 'deleted'],
  '已归档': [zcodeRow(SESS, { archived: 1 }), 'absent', 'archived'],
  '关联的命令行会话已删除': [zcodeRow(SESS, { cli_deleted: 1 }), 'absent', 'cli_deleted'],
  '工作区不一致': [zcodeRow(SESS, { workspace_path: path.join(HOME, 'elsewhere') }), 'absent', 'workspace_mismatch'],
};

test('ZCode 桌面索引：按归档 / 删除 / 本机 / 工作区判断，只读结构列，库文件不变', { skip: SKIP_DB }, async () => {
  const rows = Object.entries(Z_VARIANTS).map(([name, [row]], i) => zcodeRow(`${SESS.slice(0, -2)}${i.toString().padStart(2, '0')}`, { ...row, task_id: `${SESS.slice(0, -2)}${i.toString().padStart(2, '0')}` }));
  makeZcodeDb(ZCODE_FILE, rows);
  const before = sha(ZCODE_FILE);
  const index = createZcodeDesktopIndex({ home: HOME, pollAttempts: 1 });
  assert.deepEqual(await index.available(), { supported: true, reason: ZCODE_DESKTOP_SOURCE });
  assert.equal(index.kind, 'session');
  const outputs = [];
  for (const [i, [name, [, state, reason]]] of Object.entries(Z_VARIANTS).entries()) {
    const found = await index.lookup(`${SESS.slice(0, -2)}${i.toString().padStart(2, '0')}`, { workspace: WS });
    assert.deepEqual({ state: found.state, reason: found.reason, source: found.source }, { state, reason, source: ZCODE_DESKTOP_SOURCE }, name);
    outputs.push(JSON.stringify(found));
  }
  assert.deepEqual([(await index.lookup('sess_missing', { workspace: WS })).reason], ['not_indexed']);
  assert.equal(sha(ZCODE_FILE), before);
  assert.ok(!outputs.join('\n').includes(MARKER));
  // 不给工作区：已归档的那一条仍然不在列表里
  assert.equal((await index.lookup(`${SESS.slice(0, -2)}04`)).state, 'absent');
});

test('ZCode 桌面索引：同一个 task_id 在多个工作区各有一行时，有一行满足全部条件就算收录', { skip: SKIP_DB }, async () => {
  makeZcodeDb(ZCODE_FILE, [zcodeRow(SESS, { workspace_key: 'a', workspace_path: path.join(HOME, 'elsewhere') }), zcodeRow(SESS, { workspace_key: 'b', workspace_path: WS })]);
  const index = createZcodeDesktopIndex({ home: HOME, pollAttempts: 1 });
  assert.equal((await index.lookup(SESS, { workspace: WS })).state, 'confirmed');
  assert.equal((await index.lookup(SESS, { workspace: path.join(HOME, 'third') })).state, 'absent');
});

test('ZCode 桌面索引：库不存在 / 结构不对 / 没有 node:sqlite → unknown；confirm 有界', { skip: SKIP_DB }, async () => {
  const empty = createZcodeDesktopIndex({ home: path.join(HOME, 'no-zcode'), pollAttempts: 3, sleepImpl: async () => {} });
  assert.equal((await empty.available()).reason, 'desktop_index_unavailable');
  assert.deepEqual([(await empty.confirm(SESS, { workspace: WS })).reason], ['desktop_index_unavailable']);

  makeZcodeDb(ZCODE_FILE, [], { dropColumn: 'cli_deleted' });
  const old = createZcodeDesktopIndex({ home: HOME, pollAttempts: 1 });
  assert.equal((await old.available()).reason, 'schema_unsupported');
  assert.equal((await old.lookup(SESS, { workspace: WS })).reason, 'schema_unsupported');

  makeZcodeDb(ZCODE_FILE, [zcodeRow(SESS)]);
  assert.equal((await createZcodeDesktopIndex({ home: HOME, loadSqlite: noSqlite, pollAttempts: 1 }).lookup(SESS, { workspace: WS })).reason, 'sqlite_unavailable');
  assert.equal((await createZcodeDesktopIndex({ home: HOME, pollAttempts: 1 }).lookup(SESS, { workspace: WS })).state, 'confirmed');
  fs.writeFileSync(ZCODE_FILE, `garbage ${MARKER}`);
  const corrupt = await createZcodeDesktopIndex({ home: HOME, pollAttempts: 1 }).lookup(SESS, { workspace: WS });
  assert.deepEqual([corrupt.state, corrupt.reason], ['unknown', 'database_unreadable']);
  assert.ok(!JSON.stringify(corrupt).includes(MARKER));
});

/** 记录 SQL 与绑定参数的假连接：只验证「查什么」，不碰真实库。PRAGMA 按表名回报核实过的列。 */
function recordingSqlite(rowsByFile) {
  const calls = [];
  class FakeDB {
    constructor(file, opts) { if (opts.readOnly !== true) throw new Error('not read only'); this.file = file; }
    close() {}
    prepare(sql) {
      return { all: (...args) => {
        calls.push({ file: this.file, sql, args });
        if (sql.startsWith('PRAGMA')) {
          const names = sql.includes('catalog_hosts') ? ['host_id', 'host_kind'] : sql.includes('threads') ? ['id', 'cwd', 'archived', 'thread_source', 'attached_thread_parent_id'] : sql.includes('local_thread_catalog') ? ['host_id', 'thread_id', 'cwd', 'source_kind', 'missing_candidate', 'thread_source'] : Object.keys(zcodeRow('x'));
          return names.map((name) => ({ name }));
        }
        return rowsByFile(this.file, sql, args);
      } };
    }
  }
  FakeDB.calls = calls;
  return FakeDB;
}

test('Codex 桌面索引：SQL 里就按本次 ID + 本机 host + 字面工作区限定，同 ID 的远端行遮不住本机行，不取任意一行下结论', { skip: SKIP_DB }, async () => {
  // 远端行先插入：旧的「取 rows[0]」会先拿到它
  makeCodexDb(CODEX_FILE, [codexRow(GOOD, { host_id: 'ssh:box', cwd: path.join(HOME, 'other-ws') }), codexRow(GOOD)]);
  makeCodexStateDb(STATE_FILE, [codexStateRow(GOOD)]);
  const index = createCodexDesktopIndex({ home: HOME, pollAttempts: 1 });
  const found = await index.lookup(GOOD, { workspace: WS });
  assert.deepEqual([found.state, found.reason], ['confirmed', 'listed']);
  // 只有远端行：按没收录处理（本机列表里没有它），不会被远端行确认
  makeCodexDb(CODEX_FILE, [codexRow(GOOD, { host_id: 'ssh:box' })]);
  assert.deepEqual([(await index.lookup(GOOD, { workspace: WS })).reason], ['not_indexed']);

  const FakeDB = recordingSqlite((file, sql) => (sql.includes('local_thread_catalog') ? [{ host_id: 'local', host_kind: 'local', source_kind: 'vscode', thread_source: 'user', missing_candidate: 0, cwd: WS }] : [{ id: GOOD, cwd: WS, archived: 0, thread_source: 'user', attached_thread_parent_id: null }]));
  const scoped = createCodexDesktopIndex({ home: HOME, loadSqlite: async () => FakeDB, pollAttempts: 1 });
  assert.equal((await scoped.lookup(GOOD, { workspace: WS })).state, 'confirmed');
  const catalog = FakeDB.calls.filter((call) => !call.sql.startsWith('PRAGMA') && call.sql.includes('local_thread_catalog'));
  assert.equal(catalog.length, 1, '字面工作区查到了就不再放宽查询');
  assert.match(catalog[0].sql, /WHERE c\.thread_id = \? AND c\.host_id = 'local' AND c\.cwd = \?/);
  assert.deepEqual(catalog[0].args, [GOOD, WS], 'ID 与工作区都是绑定参数，不拼进 SQL');
  assert.ok(!/display_title|title|preview|first_user_message/.test(FakeDB.calls.map((call) => call.sql).join('\n')), '只查结构列');
  const stateCalls = FakeDB.calls.filter((call) => call.file === STATE_FILE && !call.sql.startsWith('PRAGMA'));
  assert.deepEqual(stateCalls.map((call) => [call.sql, call.args]), [['SELECT id, cwd, archived, thread_source, attached_thread_parent_id FROM threads WHERE id = ?', [GOOD]]]);
});

test('Codex 桌面索引：字面工作区查不到时只放宽到这一条 ID 的本机行，按真实路径比较（尾斜杠 / 符号链接），不读别的会话', { skip: SKIP_DB }, async () => {
  const FakeDB = recordingSqlite((file, sql, args) => {
    if (sql.includes('local_thread_catalog')) return args.length === 2 ? [] : [{ host_id: 'local', host_kind: 'local', source_kind: 'vscode', thread_source: 'user', missing_candidate: 0, cwd: WS }];
    return [{ id: GOOD, cwd: WS, archived: 0, thread_source: 'user', attached_thread_parent_id: null }];
  });
  const index = createCodexDesktopIndex({ home: HOME, loadSqlite: async () => FakeDB, pollAttempts: 1 });
  const link = path.join(HOME, 'ws-link-2');
  try { fs.symlinkSync(WS, link); } catch { /* 已存在 */ }
  assert.deepEqual([(await index.lookup(GOOD, { workspace: `${WS}/` })).reason], ['listed']);
  const catalog = FakeDB.calls.filter((call) => !call.sql.startsWith('PRAGMA') && call.sql.includes('local_thread_catalog'));
  assert.equal(catalog.length, 2, '字面不等：先限定查一次，再放宽到这一条 ID 的本机行');
  assert.deepEqual(catalog.map((call) => [call.sql.endsWith('AND c.cwd = ?'), call.args]), [[true, [GOOD, `${WS}/`]], [false, [GOOD]]]);
  assert.ok(catalog.every((call) => call.sql.includes("c.host_id = 'local'")), '放宽后仍限定本机 host');
  assert.deepEqual([(await index.lookup(GOOD, { workspace: WS })).reason], ['listed']);
  // 不给工作区：只按本次 ID + 本机 host 查一次
  FakeDB.calls.length = 0;
  assert.equal((await index.lookup(GOOD)).state, 'confirmed');
  assert.equal(FakeDB.calls.filter((call) => !call.sql.startsWith('PRAGMA') && call.sql.includes('local_thread_catalog')).length, 1);
});

test('Codex 桌面索引：目录行 host_id = local 还不够，hosts 行也得说它是 local——remote / 未知值 / 空 / 没有对应的 hosts 行都不能确认（对照：local / local）', { skip: SKIP_DB }, async () => {
  makeCodexStateDb(STATE_FILE, [codexStateRow(GOOD)]);
  const index = createCodexDesktopIndex({ home: HOME, pollAttempts: 1 });
  const verdict = async (hosts, options = { workspace: WS }) => {
    makeCodexDb(CODEX_FILE, [codexRow(GOOD)], { hosts });
    const found = await index.lookup(GOOD, options);
    return [found.state, found.reason, found.detail];
  };
  // 对照：两处都说本机 → confirmed
  assert.deepEqual(await verdict([['local', 'local'], ['chatgpt:1', 'chatgpt']]), ['confirmed', 'listed', '桌面端自己的会话目录收录了这个会话']);
  const notLocal = [
    ['hosts 行说这一类 host 是远端', [['local', 'remote']]],
    ['hosts 行的值不在核实过的范围里', [['local', 'ssh']]],
    ['hosts 行的 host_kind 是空', [['local', null]]],
    ['没有 local 对应的 hosts 行', [['other', 'local']]],
    ['hosts 表是空的', []],
  ];
  for (const [name, hosts] of notLocal) {
    assert.deepEqual(await verdict(hosts), ['absent', 'not_local_host', '会话目录里这一条不属于本机'], name);
    // 不给工作区（只查在不在）同样不能确认
    assert.equal((await verdict(hosts, {}))[0], 'absent', `${name}：不给工作区也不能确认`);
  }
  // 判断在 judge 里做，不靠 SQL 过滤：查询原样返回一行 host_kind 不是 local 的记录，结论仍是 absent
  const FakeDB = recordingSqlite((file, sql) => (sql.includes('local_thread_catalog') ? [{ host_id: 'local', host_kind: 'remote', source_kind: 'vscode', thread_source: 'user', missing_candidate: 0, cwd: WS }] : []));
  const fake = createCodexDesktopIndex({ home: HOME, loadSqlite: async () => FakeDB, pollAttempts: 1 });
  assert.deepEqual([(await fake.lookup(GOOD, { workspace: WS })).reason, FakeDB.calls.filter((call) => call.file === STATE_FILE).length], ['not_local_host', 0], '不确认就不去查状态库');
});

test('ZCode 桌面索引：SQL 里先按本次 task_id + 字面工作区限定；字面不等才放宽到这一条 task_id 自己的行', { skip: SKIP_DB }, async () => {
  // 字面工作区是 WS 时限定查询就命中；带尾斜杠时限定查询查不到，只有放宽到这一条 task_id 的查询才命中
  const FakeDB = recordingSqlite((file, sql, args) => (args.length === 1 || args[1] === WS ? [{ task_id: SESS, workspace_path: WS, host_id: 'local', archived: 0, deleted: 0, cli_deleted: null }] : []));
  const index = createZcodeDesktopIndex({ home: HOME, loadSqlite: async () => FakeDB, pollAttempts: 1 });
  assert.equal((await index.lookup(SESS, { workspace: `${WS}/` })).state, 'confirmed');
  const queries = FakeDB.calls.filter((call) => !call.sql.startsWith('PRAGMA'));
  assert.deepEqual(queries.map((call) => [call.sql, call.args]), [
    ['SELECT task_id, workspace_path, host_id, archived, deleted, cli_deleted FROM tasks WHERE task_id = ? AND workspace_path = ?', [SESS, `${WS}/`]],
    ['SELECT task_id, workspace_path, host_id, archived, deleted, cli_deleted FROM tasks WHERE task_id = ?', [SESS]],
  ]);
  FakeDB.calls.length = 0;
  assert.equal((await index.lookup(SESS, { workspace: WS })).state, 'confirmed');
  assert.equal(FakeDB.calls.filter((call) => !call.sql.startsWith('PRAGMA')).length, 1, '字面工作区查到了就不再放宽');
  assert.ok(!/title|meta_json|searchable_text|cli_title/.test(queries.map((call) => call.sql).join('\n')), '只查结构列');
});
