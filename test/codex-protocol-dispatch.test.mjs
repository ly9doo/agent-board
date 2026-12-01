/**
 * codex-protocol-dispatch.mjs 自测：node --test test/
 * 全部用伪造的 Codex app-server（假的 JSON-RPC 服务）与假 HOME 里的假桌面索引库，不启动真实的 Codex 会话，不读真实索引。
 * 反复核对：
 *  1. client-required：建好线程之后、发任务之前，必须先在 Codex 桌面端自己的会话目录里按线程 ID 确认收录；查不到 / 查不了 / 目录不可用
 *     都在发送前阻断，turn/start 一次都不发；只有确认了才发，且结果带受控的 visibilitySource；
 *  2. 只读任务：线程与这一轮都必须是只读沙箱、审批 never；可写任务只开放工作区；
 *  3. 任务说明只走协议（stdin），绝不进命令行；item 通知里的工具参数 / 命令输出、服务端 stderr、协议报错原文绝不进结果；
 *  4. 发送之前每次等待后都能被中止；发送之后取消 / 超时先发 turn/interrupt，再只认明确的终态；进程收尾有界；
 *  5. turn/start 被明确的错误应答拒绝才算「没执行」；超时 / 传输断开 / 进程退出按「可能已经发出」，不自动重发。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { CODEX_METHODS, ERROR_INFO, PROTOCOL, SANDBOX_TYPES, SUMMARY_CHARS, TERMINAL_TURN_STATUS, classifyError, createCodexAdapter, createCodexClient, summarizeTurn } from '../codex-protocol-dispatch.mjs';
import { DIAGNOSTICS, METHOD_NOT_FOUND, TRANSPORT_ERROR, createJsonRpcClient } from '../protocol-client.mjs';
import { DEPTH_ENV, DISPATCHED_ENV } from '../dispatch-trust.mjs';
import { CODEX_DESKTOP_SOURCE, createCodexDesktopIndex } from '../desktop-index.mjs';
import { BOARD_VISIBLE, CLIENT_REQUIRED, createDispatchRequest, dispatchWithAdapter, resendSafe } from '../native-dispatch.mjs';

const sqlite = await import('node:sqlite').catch(() => null);
const DatabaseSync = sqlite?.DatabaseSync ?? null;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-codex-'));
/** 假的 codex：临时目录里一个可执行文件——静态检查只看它在不在、能不能执行，进程一律由 fakeSpawn 伪造。 */
const CODEX = path.join(ROOT, 'codex');
fs.writeFileSync(CODEX, '#!/bin/sh\nexit 0\n');
fs.chmodSync(CODEX, 0o755);
/** 假 HOME：桌面索引库建在它下面。 */
const HOME = path.join(ROOT, 'home');
const WS = path.join(ROOT, 'ws');
fs.mkdirSync(WS, { recursive: true });
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const INDEX_FILE = path.join(HOME, '.codex', 'sqlite', 'codex.db');

const THREAD = '11111111-1111-4111-8111-111111111111';
const TURN = 'turn-0001';
const SECRET = 'PROMPT-SECRET-BODY-7f3a';
const TOOL_SECRET = 'TOOL-OUTPUT-SECRET-2b91';
const HELP = 'Usage: codex app-server [OPTIONS] [COMMAND]\n\nRun the app server over stdio (JSON-RPC)';
const TRUST = { primaryAgent: 'antigravity', dispatchedBy: null, dispatchDepth: 0, dispatched: false, entryAgent: 'antigravity', planPath: null, problem: null };
/** 测试里把所有等待都压短：收尾 / 强杀 / 中断确认 / 轮询都是几十毫秒。 */
const FAST = { closeTimeoutMs: 20, termTimeoutMs: 20, killTimeoutMs: 20, interruptConfirmMs: 40, callTimeoutMs: 2_000, turnTimeoutMs: 400 };
const ITEMS = Object.freeze([
  { id: 'i1', type: 'userMessage', content: [{ type: 'text', text: SECRET }] },
  { id: 'i2', type: 'reasoning', summary: [{ type: 'summary_text', text: 'THINKING-SECRET' }] },
  { id: 'i3', type: 'commandExecution', command: `curl -H "Authorization: Bearer ${TOOL_SECRET}"`, aggregatedOutput: TOOL_SECRET, status: 'completed' },
  { id: 'i4', type: 'agentMessage', text: '先看一下登录逻辑。' },
  { id: 'i5', type: 'agentMessage', text: '  已修复登录。\n\n  改了 a.js 与 b.js。  ' },
  { id: 'i6', type: 'mysteryItem', payload: TOOL_SECRET },
]);
const completedTurn = (overrides = {}) => ({ id: TURN, status: 'completed', items: ITEMS, error: null, ...overrides });

/** 像真实子进程：标准输入写一行就转给假的协议服务；stdout / stderr 是可以 emit('data') 的事件源。 */
function fakeChild({ ignoreStdinEnd = false, ignoreKill = false } = {}) {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.writes = [];
  child.killSignals = [];
  child.exited = false;
  child.exit = (code, signal) => { if (child.exited) return; child.exited = true; child.emit('exit', code, signal); };
  child.stdin = {
    write(line, cb) { child.writes.push(line); queueMicrotask(() => child.emit('line', line)); if (cb) cb(); return true; },
    end() { if (!ignoreStdinEnd) queueMicrotask(() => child.exit(0, null)); },
  };
  child.kill = (sig = 'SIGTERM') => { child.killSignals.push(sig); if (!ignoreKill) queueMicrotask(() => child.exit(null, sig)); return true; };
  return child;
}

/** 一次性命令（协议探测）：输出一段文字后以给定退出码结束。 */
function oneShot(text, code = 0) {
  const child = fakeChild();
  queueMicrotask(() => { if (text != null) child.stdout.emit('data', text); });
  queueMicrotask(() => child.exit(code, null));
  return child;
}

/**
 * 假的 app-server：initialize / model/list / thread/start / turn/start / turn/interrupt 按脚本回应，并把收到的请求记下来。
 * threadSandbox 缺省 = 按请求里的沙箱如实回报；给 null = 响应里没有沙箱。turnId 给 null = 应答里的 turn 没有 ID。
 * initGate 是一个 Promise：它结束之前不回应 initialize（测「等 initialize 期间被中止」）。
 */
function appServer({
  init = { codexHome: '/fake/codex', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake' }, initGate = null, initError = null,
  models = [{ id: 'gpt-x', displayName: 'GPT X' }], modelListError = null,
  threadId = THREAD, ephemeral = false, threadSandbox = undefined, threadModel = undefined, threadError = null, threadGate = null, onThreadStart = null,
  turnId = TURN, turnStatus = 'completed', turnItems = ITEMS, turnError = null, turnGate = null, hangTurn = false, exitOnTurn = false,
  completionTurn = null, completionDelay = 5, completionError = null, completionBeforeReply = false,
  interruptResult = {}, interruptError = null, interruptCompletion = 'interrupted', exitOnInterrupt = false, startNotification = true,
  approval = null, itemNotifications = true, stderrText = null, ignoreStdinEnd = false, ignoreKill = false,
} = {}) {
  const child = fakeChild({ ignoreStdinEnd, ignoreKill });
  const server = { child, methods: [], received: [], answers: [], pendingTurn: null, interruptHandled: false };
  const send = (obj) => { if (!child.exited) child.stdout.emit('data', `${JSON.stringify(obj)}\n`); };
  const threadStartResult = (params) => ({
    thread: { id: threadId, sessionId: threadId, ephemeral, preview: SECRET, cwd: params.cwd, source: 'appServer', status: { type: 'idle' }, turns: [] },
    model: threadModel ?? params.model ?? 'gpt-default', modelProvider: 'openai', approvalPolicy: 'never', reasoningEffort: null,
    sandbox: threadSandbox === undefined ? { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', writableRoots: params.sandbox === 'read-only' ? [] : [params.cwd] } : threadSandbox,
    cwd: params.cwd,
  });
  const completed = () => {
    if (completionError) send({ jsonrpc: '2.0', method: 'error', params: { error: completionError, threadId, turnId: turnId ?? TURN, willRetry: false } });
    else send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: completionTurn ?? completedTurn({ id: turnId }) } });
  };
  child.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method) { server.answers.push(msg); return; }
    server.methods.push(msg.method);
    if (msg.method === 'initialize') {
      const reply = () => { if (initError) send({ jsonrpc: '2.0', id: msg.id, error: initError }); else send({ jsonrpc: '2.0', id: msg.id, result: init }); };
      if (initGate) initGate.then(reply, reply); else queueMicrotask(reply);
    } else if (msg.method === 'model/list') {
      queueMicrotask(() => { if (modelListError) send({ jsonrpc: '2.0', id: msg.id, error: modelListError }); else send({ jsonrpc: '2.0', id: msg.id, result: { data: models, nextCursor: null } }); });
    } else if (msg.method === 'thread/start') {
      server.received.push(msg);
      if (onThreadStart) onThreadStart();
      const reply = () => { if (threadError) send({ jsonrpc: '2.0', id: msg.id, error: threadError }); else send({ jsonrpc: '2.0', id: msg.id, result: threadStartResult(msg.params) }); };
      if (threadGate) threadGate.then(reply, reply); else queueMicrotask(reply);
    } else if (msg.method === 'turn/start') {
      server.received.push(msg);
      if (itemNotifications) send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId: turnId ?? TURN, itemId: 'x', delta: `partial ${SECRET}` } });
      if (startNotification) send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });
      if (approval) send({ jsonrpc: '2.0', id: 9001, method: 'item/commandExecution/requestApproval', params: approval });
      if (hangTurn) { server.pendingTurn = msg; return; }
      if (exitOnTurn) { queueMicrotask(() => child.exit(1, null)); return; }
      const reply = () => {
        if (turnError) { send({ jsonrpc: '2.0', id: msg.id, error: turnError }); return; }
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: turnStatus, items: turnItems, error: null } } });
        if (turnStatus === 'inProgress') setTimeout(completed, completionDelay);
      };
      if (turnGate) { turnGate.then(() => { if (turnStatus === 'inProgress' && completionBeforeReply) completed(); reply(); }); }
      else if (turnStatus === 'inProgress' && completionBeforeReply) { completed(); queueMicrotask(reply); }
      else queueMicrotask(reply);
    } else if (msg.method === 'turn/interrupt') {
      server.received.push(msg);
      server.interruptHandled = true;
      queueMicrotask(() => {
        if (interruptError) { send({ jsonrpc: '2.0', id: msg.id, error: interruptError }); return; }
        send({ jsonrpc: '2.0', id: msg.id, result: interruptResult });
        if (exitOnInterrupt) { queueMicrotask(() => child.exit(0, null)); return; }
        if (interruptCompletion) send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: TURN, status: interruptCompletion, items: [], error: null } } });
      });
    }
  });
  if (stderrText) queueMicrotask(() => child.stderr.emit('data', stderrText));
  return server;
}

/**
 * 只允许两种命令：协议探测（app-server --help）与 app-server 进程。
 * 适配器若起别的命令（codex exec、thread/list 之类）直接抛错，让测试失败。
 */
function fakeSpawn(routes) {
  const calls = [];
  const impl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args.length === 2 && args[0] === 'app-server' && args[1] === '--help') return (routes.probe ?? (() => oneShot(HELP)))();
    if (args.length === 1 && args[0] === 'app-server') return routes.server().child;
    throw new Error(`适配器起了一个不该起的命令：${args.join(' ')}（任务说明不能进命令行参数；没有 codex exec 退路；thread/list 不能当桌面侧证据）`);
  };
  impl.calls = calls;
  return impl;
}

/** 假 HOME 里的 Codex 桌面索引（结构与只读核实的一致）：rows 给什么就收录什么；state 给状态库里同一 ID 的行（默认未归档、无父线程）；
 *  hosts 给 hosts 表的行（默认 local / local；目录行写 host_id = local 时，hosts 行说什么决定它算不算本机证据）。 */
function makeIndex(rows, { dropColumn = null, state = [{}], dropStateColumn = null, hosts = [['local', 'local']] } = {}) {
  if (!DatabaseSync) return;
  makeState(state, { dropColumn: dropStateColumn });
  fs.mkdirSync(path.dirname(INDEX_FILE), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(INDEX_FILE + suffix, { force: true });
  const base = { host_id: 'local', thread_id: THREAD, display_title: 'TITLE-SECRET', source_created_at: 1, source_updated_at: 1, cwd: WS, source_kind: 'vscode', source_detail: null, model_provider: null, git_branch: null, observation_sequence: 1, missing_candidate: 0, thread_source: 'user', source_recency_at: 1, pending_observed_title: 0, project_id: null, conversation_origin: null, trial_conversation_type: null, chatgpt_async_status: null };
  const columns = Object.keys(base).filter((name) => name !== dropColumn);
  const db = new DatabaseSync(INDEX_FILE);
  db.exec(`CREATE TABLE local_thread_catalog (${columns.map((name) => (name === 'missing_candidate' ? `${name} INTEGER NOT NULL` : `${name} TEXT`)).join(', ')}, PRIMARY KEY (host_id, thread_id))`);
  db.exec('CREATE TABLE local_thread_catalog_hosts (host_id TEXT, host_kind TEXT)');
  for (const [hostId, hostKind] of hosts) db.prepare('INSERT INTO local_thread_catalog_hosts VALUES (?, ?)').run(hostId, hostKind);
  const insert = db.prepare(`INSERT INTO local_thread_catalog (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => ({ ...base, ...row })[name] ?? null));
  db.close();
}
/** 假 HOME 里的 Codex 线程状态库（~/.codex/state_5.sqlite 的 threads，结构按只读 PRAGMA 核实的）：默认给 THREAD 一行未归档、无父线程的记录。 */
const STATE_FILE = path.join(HOME, '.codex', 'state_5.sqlite');
function makeState(rows, { dropColumn = null } = {}) {
  if (!DatabaseSync) return;
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(STATE_FILE + suffix, { force: true });
  const base = { id: THREAD, cwd: WS, source: 'vscode', archived: 0, thread_source: 'user', history_mode: 'legacy', attached_thread_parent_id: null, title: 'TITLE-SECRET' };
  const columns = Object.keys(base).filter((name) => name !== dropColumn);
  const types = { id: 'TEXT PRIMARY KEY', cwd: 'TEXT NOT NULL', source: 'TEXT NOT NULL', archived: 'INTEGER NOT NULL DEFAULT 0', thread_source: 'TEXT', history_mode: "TEXT NOT NULL DEFAULT 'legacy'", attached_thread_parent_id: 'TEXT', title: "TEXT NOT NULL DEFAULT ''" };
  const db = new DatabaseSync(STATE_FILE);
  db.exec(`CREATE TABLE threads (${columns.map((name) => `${name} ${types[name]}`).join(', ')})`);
  const insert = db.prepare(`INSERT INTO threads (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => ({ ...base, ...row })[name] ?? null));
  db.close();
}
const removeIndex = () => {
  for (const file of [INDEX_FILE, STATE_FILE]) for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
};
const listed = (overrides) => [{ ...overrides }];

const build = (routes, extra = {}) => createCodexAdapter({
  codex: CODEX, spawnImpl: fakeSpawn(routes), env: {}, platform: 'darwin', log: () => {},
  desktopIndex: createCodexDesktopIndex({ home: HOME, pollAttempts: 2, pollIntervalMs: 5 }),
  ...FAST, ...extra,
});
const request = (extra = {}) => createDispatchRequest({ primaryAgent: 'antigravity', targetAgent: 'codex', taskType: 'implement', title: '修复登录', prompt: SECRET, workspace: WS, ...extra });
const READ_ONLY = Object.freeze({ sandbox: 'read-only', approvalPolicy: 'never', ephemeral: false });
const text = (result) => JSON.stringify(result);

test('导出的闭集：方法名、终态、沙箱类型、错误类别都只认这些', () => {
  for (const method of ['initialize', 'thread/start', 'turn/start', 'turn/interrupt', 'turn/completed', 'error']) assert.ok(CODEX_METHODS.includes(method), method);
  assert.ok(!CODEX_METHODS.includes('thread/list'));
  assert.deepEqual(TERMINAL_TURN_STATUS, ['completed', 'interrupted', 'failed']);
  assert.deepEqual(SANDBOX_TYPES, ['readOnly', 'workspaceWrite', 'externalSandbox', 'dangerFullAccess']);
  assert.ok(ERROR_INFO.includes('unauthorized') && ERROR_INFO.includes('other'));
  assert.equal(classifyError({ code: METHOD_NOT_FOUND }), 'protocol_unsupported');
  assert.equal(classifyError({ timedOut: true }), 'timeout');
  assert.equal(classifyError({ message: 'please log in' }), 'auth_unavailable');
  assert.equal(classifyError({ message: 'anything else' }), 'dispatch_failed');
});

test('精简摘要：只有条目计数与最后一条回复的开头；工具参数、命令输出、推理、未知条目的正文都不出现', () => {
  const summary = summarizeTurn(completedTurn());
  assert.match(summary, /^这一轮：2 条回复、1 次命令执行、3 个其它条目/);
  assert.ok(summary.includes('最后一条回复（全文）：已修复登录。 改了 a.js 与 b.js。'), summary);
  assert.ok(!summary.includes(TOOL_SECRET) && !summary.includes('THINKING-SECRET') && !summary.includes(SECRET), summary);
  const long = summarizeTurn(completedTurn({ items: [{ type: 'agentMessage', text: 'x'.repeat(SUMMARY_CHARS + 50) }] }));
  assert.ok(long.includes(`最后一条回复（截断至 ${SUMMARY_CHARS} 字）：`));
  assert.ok(!long.includes('x'.repeat(SUMMARY_CHARS + 1)));
  assert.equal(summarizeTurn({ items: 'nope' }), '这一轮没有产生任何条目');
  assert.equal(summarizeTurn(null), '这一轮没有产生任何条目');
});

test('能力探测：命令行在、app-server 在、桌面索引可用 → available，并写明 client-required 的依据', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const spawn = fakeSpawn({ server: () => appServer() });
  const adapter = createCodexAdapter({ codex: CODEX, spawnImpl: spawn, env: {}, platform: 'darwin', log: () => {}, desktopIndex: createCodexDesktopIndex({ home: HOME, pollAttempts: 2, pollIntervalMs: 5 }), ...FAST });
  const caps = await adapter.capabilities();
  assert.deepEqual(caps, { available: true, protocol: PROTOCOL, sessionKind: 'thread', probe: true, clientRequired: { supported: true, reason: CODEX_DESKTOP_SOURCE } });
  // 能力探测只跑一次 `codex app-server --help`（探测命令不带任务说明、不读它的标准错误），不起 app-server、不建线程
  assert.deepEqual(spawn.calls.map((call) => call.args), [['app-server', '--help']]);
  assert.deepEqual(spawn.calls[0].opts.stdio, ['ignore', 'pipe', 'ignore']);
  assert.ok(!('env' in spawn.calls[0].opts) || spawn.calls[0].opts.env[DEPTH_ENV] === undefined);
  // 桌面索引不可用：clientRequired.supported=false 并说明原因（核心据此在建会话之前阻断）
  removeIndex();
  const caps2 = await adapter.capabilities();
  assert.equal(caps2.available, true);
  assert.equal(caps2.clientRequired.supported, false);
  assert.equal(caps2.clientRequired.reason, 'desktop_index_unavailable');
  assert.match(caps2.clientRequired.detail, /Codex/);
});

test('能力探测：找不到命令行 / 探测失败 → 不可用，带受控的原因码', async () => {
  const none = createCodexAdapter({ codex: null, spawnImpl: fakeSpawn({}), env: {}, log: () => {} });
  assert.deepEqual(await none.capabilities(), { available: false, errorCode: 'cli_missing', errorStage: '能力探测', detail: '没有定位到 Codex 的命令行（codex）', nextStep: null });
  makeIndex(listed());
  const badProbe = build({ server: () => appServer(), probe: () => oneShot('Usage: codex [COMMAND]', 0) });
  const caps = await badProbe.capabilities();
  assert.equal(caps.available, false);
  assert.equal(caps.errorCode, 'protocol_unsupported');
  assert.match(caps.detail, /没有看到 app-server 的说明/);
  const failedProbe = build({ server: () => appServer(), probe: () => oneShot(HELP, 1) });
  assert.equal((await failedProbe.capabilities()).available, false);
  const thrown = build({ server: () => appServer(), probe: () => { throw new TypeError('boom'); } });
  assert.equal((await thrown.capabilities()).available, false);
  // 能力结果不是对象 → 核心按「不合法」处理，什么都没有执行
  const rogue = { capabilities: async () => 'yes', dispatch: () => { throw new Error('不该走到这里'); } };
  const throughCore = await dispatchWithAdapter(request(), { codex: rogue }, { trust: TRUST });
  assert.equal(throughCore.status, 'blocked');
  assert.equal(throughCore.errorCode, 'protocol_unsupported');
});

test('适配器只接受 desktop-index.mjs 的受控类型作为桌面索引：随便一个对象（哪怕报 confirmed）直接报错', () => {
  assert.throws(() => createCodexAdapter({ codex: CODEX, spawnImpl: fakeSpawn({}), env: {}, desktopIndex: { source: 'thread/list', confirm: async () => ({ state: 'confirmed' }) } }), TypeError);
  assert.throws(() => createCodexAdapter({ codex: CODEX, spawnImpl: fakeSpawn({}), env: {}, desktopIndex: { source: CODEX_DESKTOP_SOURCE } }), TypeError);
  assert.throws(() => createCodexAdapter({ codex: CODEX, spawnImpl: fakeSpawn({}), env: {}, desktopIndex: { source: 'zcode-desktop-index', confirm() {}, available() {} } }), TypeError);
});

test('client-required（缺省）：桌面索引里有这一条 → 确认后才发任务，结果 confirmed 且带受控来源，核心放行', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const server = appServer();
  const spawn = fakeSpawn({ server: () => server });
  const adapter = createCodexAdapter({ codex: CODEX, spawnImpl: spawn, env: { PATH: '/usr/bin' }, platform: 'darwin', log: () => {}, desktopIndex: createCodexDesktopIndex({ home: HOME, pollAttempts: 2, pollIntervalMs: 5 }), ...FAST });
  const progress = [];
  const result = await adapter.dispatch(request(), { onProgress: (row) => progress.push(row) });
  assert.equal(result.status, 'completed', text(result));
  assert.equal(result.clientVisibility, 'confirmed');
  assert.equal(result.visibilitySource, CODEX_DESKTOP_SOURCE);
  assert.equal(result.nativeSessionId, THREAD);
  assert.equal(result.nativeSessionKind, 'thread');
  assert.equal(result.nativeTurnId, TURN);
  assert.equal(result.taskSent, true);
  assert.equal(result.dispatched, true);
  assert.match(result.detail, /2 条回复、1 次命令执行/);
  // 顺序：initialize → initialized → thread/start → （确认）→ turn/start
  assert.deepEqual(server.methods, ['initialize', 'initialized', 'thread/start', 'turn/start']);
  assert.deepEqual(server.received[0].params, { cwd: WS, ...READ_ONLY });
  assert.deepEqual(server.received[1].params, {
    threadId: THREAD, input: [{ type: 'text', text: SECRET }], sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never',
  });
  // 进程：app-server 一个参数都不多（任务说明不进命令行）、stderr ignore、环境带防循环标记
  assert.deepEqual(spawn.calls.map((call) => call.args), [['app-server']], '直接派发只起 app-server 一个进程');
  assert.deepEqual(spawn.calls[0].opts.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(spawn.calls[0].opts.cwd, WS);
  assert.equal(spawn.calls[0].opts.env[DISPATCHED_ENV], 'antigravity');
  assert.equal(spawn.calls[0].opts.env[DEPTH_ENV], '1');
  assert.ok(!spawn.calls.some((call) => text(call.args).includes(SECRET)));
  // 进度：已建（已确认）→ 执行中；每一条都绑定这次派发、不带任务说明
  assert.deepEqual(progress.map((row) => [row.status, row.clientVisibility, row.visibilitySource]), [['created', 'confirmed', CODEX_DESKTOP_SOURCE], ['running', 'confirmed', CODEX_DESKTOP_SOURCE]]);
  assert.ok(!text(progress).includes(SECRET));
  // 结果里没有：工具参数 / 命令输出 / 推理 / 服务端给的 preview
  for (const leak of [TOOL_SECRET, 'THINKING-SECRET', 'TITLE-SECRET', SECRET, 'partial']) assert.ok(!text(result).includes(leak), leak);
  // 核心的 client-required 闸门：confirmed 必须带这一端受控的来源，这里带了 → 不改写（假进程用一次就退出：换一个新的）
  const server2 = appServer();
  const throughCore = await dispatchWithAdapter(request(), { codex: build({ server: () => server2 }) }, { trust: TRUST });
  assert.equal(throughCore.status, 'completed', text(throughCore));
  assert.equal(throughCore.clientVisibility, 'confirmed');
  assert.equal(throughCore.visibilitySource, CODEX_DESKTOP_SOURCE);
  assert.deepEqual(server2.methods, ['initialize', 'initialized', 'thread/start', 'turn/start']);
});

test('client-required：索引里没有这一条（或被桌面端的规则排除）→ 发送前阻断 conversation_not_persisted，turn/start 一次都不发', { skip: !DatabaseSync }, async () => {
  for (const rows of [[], listed({ source_kind: 'exec' }), listed({ missing_candidate: 1 }), listed({ cwd: '/elsewhere' })]) {
    makeIndex(rows);
    const server = appServer();
    const adapter = build({ server: () => server });
    const progress = [];
    const result = await adapter.dispatch(request(), { onProgress: (row) => progress.push(row) });
    assert.equal(result.status, 'blocked', text(result));
    assert.equal(result.errorCode, 'conversation_not_persisted');
    assert.equal(result.errorStage, '发送前校验');
    assert.equal(result.nativeSessionId, THREAD, '线程 ID 留着供人工核对');
    assert.equal(result.clientVisibility, 'unconfirmed');
    assert.equal(result.visibilitySource, undefined);
    assert.equal(result.taskSent, false);
    assert.equal(result.dispatched, false);
    assert.equal(result.nativeTurnId, undefined);
    assert.match(result.errorMessage, /没有进入 Codex 桌面端的会话列表/);
    assert.ok(!server.methods.includes('turn/start'), server.methods.join(','));
    assert.deepEqual(progress, []);
    assert.equal(resendSafe(result), true);
    // 通过核心也是阻断，且不算成功（假进程用一次就退出了：再起一个新的）
    const server2 = appServer();
    const throughCore = await dispatchWithAdapter(request(), { codex: build({ server: () => server2 }) }, { trust: TRUST });
    assert.equal(throughCore.errorCode, 'conversation_not_persisted');
    assert.equal(throughCore.status, 'blocked');
    assert.ok(!server2.methods.includes('turn/start'));
  }
});

test('client-required：目录表收录了但按桌面端规则不进列表（后台建议 / 自动修复来源、状态库里已归档或是子线程）→ 发送前阻断，turn/start 一次都不发', { skip: !DatabaseSync }, async () => {
  const cases = [
    ['目录表 thread_source 是 ambient_suggestions', listed({ thread_source: 'ambient_suggestions' }), [{}], /后台建议|来源/],
    ['目录表 thread_source 是 pull_request_fix_automation', listed({ thread_source: 'pull_request_fix_automation' }), [{}], /后台建议|来源/],
    ['状态库里已归档', listed(), [{ archived: 1 }], /已归档/],
    ['状态库里是子线程', listed(), [{ attached_thread_parent_id: '22222222-2222-4222-8222-222222222222' }], /子线程/],
    ['状态库里来源是后台建议', listed(), [{ thread_source: 'ambient_suggestions' }], /后台建议|来源/],
  ];
  for (const [name, rows, state, detail] of cases) {
    makeIndex(rows, { state });
    const server = appServer();
    const result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'blocked', `${name}：${text(result)}`);
    assert.equal(result.errorCode, 'conversation_not_persisted', name);
    assert.equal(result.nativeSessionId, THREAD, name);
    assert.equal(result.taskSent, false, name);
    assert.match(result.errorMessage, detail, name);
    assert.ok(!server.methods.includes('turn/start'), `${name}：${server.methods.join(',')}`);
    assert.ok(!text(result).includes('TITLE-SECRET'), name);
  }
});

test('client-required：目录行 host_id = local 但 hosts 行不说它是本机（remote / 未知值 / 没有对应的行）→ 不算本机列表证据，发送前阻断，turn/start 一次都不发（对照：local / local 确认后才发）', { skip: !DatabaseSync }, async () => {
  const cases = [
    ['hosts 行说是远端', [['local', 'remote']]],
    ['hosts 行的值不认识', [['local', 'ssh']]],
    ['没有 local 对应的 hosts 行', [['other', 'local']]],
  ];
  for (const [name, hosts] of cases) {
    makeIndex(listed(), { hosts });
    const server = appServer();
    const result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'blocked', `${name}：${text(result)}`);
    assert.equal(result.errorCode, 'conversation_not_persisted', name);
    assert.equal(result.nativeSessionId, THREAD, name);
    assert.equal(result.taskSent, false, name);
    assert.match(result.errorMessage, /不属于本机/, name);
    assert.ok(!server.methods.includes('turn/start'), `${name}：${server.methods.join(',')}`);
    assert.equal(resendSafe(result), true, name);
    // 通过核心同样阻断
    const server2 = appServer();
    const throughCore = await dispatchWithAdapter(request(), { codex: build({ server: () => server2 }) }, { trust: TRUST });
    assert.deepEqual([throughCore.status, throughCore.errorCode, throughCore.taskSent], ['blocked', 'conversation_not_persisted', false], `${name}（核心）`);
    assert.ok(!server2.methods.includes('turn/start'), `${name}（核心）：${server2.methods.join(',')}`);
  }
  // 对照：hosts 行也说本机 → 确认后才发
  makeIndex(listed(), { hosts: [['local', 'local']] });
  const server = appServer();
  const result = await build({ server: () => server }).dispatch(request());
  assert.deepEqual([result.status, result.clientVisibility, result.taskSent], ['completed', 'confirmed', true], text(result));
  assert.ok(server.methods.includes('turn/start'));
});

test('client-required：目录表收录了但状态库查不了（库不存在 / 没有这一行 / 结构不支持）→ 不能下结论：发送前阻断 client_visibility_unconfirmed，不发 turn/start', { skip: !DatabaseSync }, async () => {
  // 状态库文件不存在：能力探测就看出来，连进程都不起
  makeIndex(listed());
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(STATE_FILE + suffix, { force: true });
  let server = appServer();
  let spawn = fakeSpawn({ server: () => server });
  let adapter = createCodexAdapter({ codex: CODEX, spawnImpl: spawn, env: {}, platform: 'darwin', log: () => {}, desktopIndex: createCodexDesktopIndex({ home: HOME }), ...FAST });
  let result = await adapter.dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.equal(result.status, 'blocked');
  assert.equal(result.taskSent, false);
  assert.match(result.errorMessage, /线程状态库不存在/);
  assert.deepEqual(spawn.calls, [], '状态库不在就不起任何进程');
  const throughCore = await dispatchWithAdapter(request(), { codex: adapter }, { trust: TRUST });
  assert.equal(throughCore.errorCode, 'client_visibility_unconfirmed');
  assert.equal(throughCore.errorStage, '能力探测');
  // 状态库结构不支持（缺父线程列）：同样在能力探测就看出来，连进程都不起
  makeIndex(listed(), { dropStateColumn: 'attached_thread_parent_id' });
  spawn = fakeSpawn({ server: () => appServer() });
  result = await createCodexAdapter({ codex: CODEX, spawnImpl: spawn, env: {}, platform: 'darwin', log: () => {}, desktopIndex: createCodexDesktopIndex({ home: HOME }), ...FAST }).dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.match(result.errorMessage, /结构与核实过的版本不一致/);
  assert.deepEqual(spawn.calls, []);
  // 状态库里没有这一行：线程建好了、目录表也收录了，仍不能下结论 → 发送前阻断（待客户端确认），不自动重发
  makeIndex(listed(), { state: [] });
  server = appServer();
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.equal(result.nativeSessionId, THREAD);
  assert.equal(result.pendingClientConfirmation, true);
  assert.equal(result.taskSent, false);
  assert.match(result.errorMessage, /没有这个会话的记录/);
  assert.ok(!server.methods.includes('turn/start'));
  assert.equal(resendSafe(result), false);
});

test('client-required：索引查不了（结构不对 / 库坏了）→ 起进程之前就阻断、不建线程；线程建好后才发现查不了 → 发送前阻断 client_visibility_unconfirmed（待客户端确认），不发 turn/start', { skip: !DatabaseSync }, async () => {
  // 结构不对：能力检查这一步就看出来，连进程都不起、不建线程，也没有会话可确认
  makeIndex(listed(), { dropColumn: 'missing_candidate' });
  let server = appServer();
  let spawn = fakeSpawn({ server: () => server });
  let adapter = createCodexAdapter({ codex: CODEX, spawnImpl: spawn, env: {}, platform: 'darwin', log: () => {}, desktopIndex: createCodexDesktopIndex({ home: HOME, pollAttempts: 2, pollIntervalMs: 5 }), ...FAST });
  let result = await adapter.dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorStage, '发送前校验');
  assert.equal(result.nativeSessionId, null);
  assert.equal(result.pendingClientConfirmation, false);
  assert.equal(result.taskSent, false);
  assert.deepEqual(spawn.calls, []);
  // 线程建好之后库才坏：阻断在发送前；线程 ID 留着供人工核对，pendingClientConfirmation 如实为 true
  makeIndex(listed());
  server = appServer({ onThreadStart: () => fs.writeFileSync(INDEX_FILE, 'not a database at all') });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.equal(result.nativeSessionId, THREAD);
  assert.equal(result.pendingClientConfirmation, true);
  assert.equal(result.taskSent, false);
  assert.ok(!server.methods.includes('turn/start'));
  assert.ok(!text(result).includes('not a database'));
  assert.equal(resendSafe(result), false, '说不清有没有发出、且有会话待确认：不自动重发');
});

test('client-required：桌面索引不可用（库不存在）→ 连进程都不起、不建线程；核心在能力探测阶段就阻断', { skip: !DatabaseSync }, async () => {
  removeIndex();
  const server = appServer();
  const spawn = fakeSpawn({ server: () => server });
  const adapter = createCodexAdapter({ codex: CODEX, spawnImpl: spawn, env: {}, platform: 'darwin', log: () => {}, desktopIndex: createCodexDesktopIndex({ home: HOME }), ...FAST });
  const result = await adapter.dispatch(request());
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'client_visibility_unconfirmed');
  assert.equal(result.nativeSessionId, null);
  assert.equal(result.taskSent, false);
  assert.match(result.errorMessage, /Codex：/);
  assert.deepEqual(spawn.calls, [], '直接调 dispatch 也不该起任何进程');
  const throughCore = await dispatchWithAdapter(request(), { codex: adapter }, { trust: TRUST });
  assert.equal(throughCore.status, 'blocked');
  assert.equal(throughCore.errorCode, 'client_visibility_unconfirmed');
  assert.equal(throughCore.errorStage, '能力探测');
  assert.match(throughCore.errorMessage, /会话目录不存在/);
  // 核心只跑了能力探测（app-server --help），没有起 app-server
  assert.deepEqual(spawn.calls.map((call) => call.args), [['app-server', '--help']]);
});

test('board-visible：不等桌面索引（库不存在也行），建线程、发任务，如实报 unconfirmed', { skip: !DatabaseSync }, async () => {
  removeIndex();
  const server = appServer();
  const spawn = fakeSpawn({ server: () => server });
  const adapter = createCodexAdapter({ codex: CODEX, spawnImpl: spawn, env: {}, platform: 'darwin', log: () => {}, desktopIndex: createCodexDesktopIndex({ home: HOME }), ...FAST });
  const result = await adapter.dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.equal(result.status, 'completed', text(result));
  assert.equal(result.clientVisibility, 'unconfirmed');
  assert.ok(!('visibilitySource' in result));
  assert.ok(server.methods.includes('turn/start'));
  // 核心不替请求放宽也不收紧：请求明确写了 board-visible 就按 board-visible 走（假进程用一次就退出，换一个新的）
  const server2 = appServer();
  const throughCore = await dispatchWithAdapter(request({ visibility: BOARD_VISIBLE }), { codex: build({ server: () => server2 }) }, { trust: TRUST });
  assert.equal(throughCore.status, 'completed', text(throughCore));
  assert.equal(throughCore.clientVisibility, 'unconfirmed');
  assert.ok(server2.methods.includes('turn/start'));
  // 核心按次收紧到 client-required：适配器拿到的就是 client-required，没有索引就阻断
  const before = spawn.calls.length;
  const tightened = await dispatchWithAdapter(request({ visibility: BOARD_VISIBLE }), { codex: adapter }, { trust: TRUST, visibility: CLIENT_REQUIRED });
  assert.equal(tightened.errorCode, 'client_visibility_unconfirmed');
  assert.equal(tightened.errorStage, '能力探测');
  assert.deepEqual(spawn.calls.slice(before).map((call) => call.args), [['app-server', '--help']], '收紧后只做能力探测，不起 app-server');
});

test('可写任务：线程 workspace-write 沙箱，这一轮只开放工作区、不开放网络；只读任务拿不到写权限', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const server = appServer();
  const result = await build({ server: () => server }).dispatch(request({ access: 'write' }));
  assert.equal(result.status, 'completed', text(result));
  assert.deepEqual(server.received[0].params, { cwd: WS, sandbox: 'workspace-write', approvalPolicy: 'never', ephemeral: false });
  assert.deepEqual(server.received[1].params.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [WS], networkAccess: false });
  assert.equal(server.received[1].params.approvalPolicy, 'never');
  // 只读任务（缺省）：线程与这一轮都是只读，没有 writableRoots
  const ro = appServer();
  await build({ server: () => ro }).dispatch(request());
  assert.equal(ro.received[1].params.sandboxPolicy.type, 'readOnly');
  assert.equal(ro.received[1].params.sandboxPolicy.writableRoots, undefined);
});

test('只读任务：线程不是跑在只读沙箱里就不发任务；可写任务拿不到 workspace-write 也阻断', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  for (const sandbox of [{ type: 'dangerFullAccess' }, { type: 'workspaceWrite', writableRoots: [WS] }, { type: 'externalSandbox' }, null, { type: 'madeUpSandbox' }]) {
    const server = appServer({ threadSandbox: sandbox });
    const result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'blocked', text(result));
    assert.equal(result.errorCode, 'protocol_unsupported');
    assert.equal(result.errorStage, '设置执行模式');
    assert.equal(result.nativeSessionId, THREAD);
    assert.equal(result.taskSent, false);
    assert.match(result.errorMessage, /只读任务要求线程跑在只读沙箱里/);
    assert.ok(!server.methods.includes('turn/start'));
    // 说明里只出现闭集里的沙箱名（或「未知」），不回显服务端给的别的字段
    assert.ok(!text(result).includes('writableRoots'));
  }
  const write = appServer({ threadSandbox: null });
  const refused = await build({ server: () => write }).dispatch(request({ access: 'write' }));
  assert.equal(refused.errorCode, 'protocol_unsupported');
  assert.ok(!write.methods.includes('turn/start'));
});

test('临时线程（ephemeral）不会进桌面端列表：不往下发', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const server = appServer({ ephemeral: true });
  const result = await build({ server: () => server }).dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorCode, 'protocol_unsupported');
  assert.match(result.errorMessage, /临时线程/);
  assert.ok(!server.methods.includes('turn/start'));
});

test('模型：model/list 里没有 → 建线程之前就阻断；线程实际的模型与指定不一致也阻断；没有 model/list 时靠后者核对', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const missing = appServer({ models: [{ id: 'gpt-y' }] });
  let result = await build({ server: () => missing }).dispatch(request({ model: 'gpt-x' }));
  assert.equal(result.errorCode, 'model_unavailable', text(result));
  assert.equal(result.errorStage, '设置模型');
  assert.equal(result.nativeSessionId, null);
  assert.ok(!missing.methods.includes('thread/start'));
  const echoed = appServer({ threadModel: 'gpt-other' });
  result = await build({ server: () => echoed }).dispatch(request({ model: 'gpt-x' }));
  assert.equal(result.errorCode, 'model_unavailable');
  assert.ok(!echoed.methods.includes('turn/start'));
  assert.ok(!text(result).includes('gpt-other'), '不回显服务端给的模型名');
  // 这一版没有 model/list：跳过预检，线程按指定模型建的才往下走
  const legacy = appServer({ modelListError: { code: METHOD_NOT_FOUND } });
  result = await build({ server: () => legacy }).dispatch(request({ model: 'gpt-x' }));
  assert.equal(result.status, 'completed', text(result));
  assert.equal(legacy.received[0].params.model, 'gpt-x');
  assert.equal(legacy.received[1].params.model, 'gpt-x');
  // model/list 翻页有界：一直给 cursor 也不会无限查
  let cursorCalls = 0;
  const paging = appServer();
  const original = paging.child.listeners('line')[0];
  paging.child.removeAllListeners('line');
  paging.child.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'model/list') { cursorCalls += 1; if (cursorCalls < 50) { paging.child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'loop' }], nextCursor: `c${cursorCalls}` } })}\n`); return; } }
    original(line);
  });
  result = await build({ server: () => paging }).dispatch(request({ model: 'gpt-x' }));
  assert.equal(result.errorCode, 'model_unavailable');
  assert.ok(cursorCalls <= 11, String(cursorCalls));
});

test('协议层的 pre-send 失败：initialize / thread/start 报错、拿不到线程 ID、进程退不出 → 全部阻断、任务不发、不带报错原文', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const cases = [
    [{ initError: { code: 401, message: 'unauthorized: please re-login TOKEN-RAW' } }, 'auth_unavailable', null],
    [{ initError: { code: -32601, message: 'unknown method RAW-ERR' } }, 'protocol_unsupported', null],
    [{ initError: { code: 500, message: 'internal RAW-ERR' } }, 'dispatch_failed', null],
    [{ init: { something: 'else' } }, 'protocol_unsupported', null],
    [{ threadError: { code: -32001, message: 'auth required RAW-ERR' } }, 'auth_unavailable', null],
    [{ threadError: { code: -32601, message: 'nope' } }, 'protocol_unsupported', null],
    [{ threadError: { code: 500, message: 'internal RAW-ERR' } }, 'dispatch_failed', null],
    [{ threadId: 'has space in it' }, 'protocol_unsupported', null],
    // 对照：ID 形状正常（不在闭集里的字符也不行，但连字符可以）→ 看板可见模式下走完
    [{ threadId: 'ok-id', threadModel: 'gpt-default' }, 'completed', 'ok-id', { visibility: BOARD_VISIBLE }],
  ];
  for (const [opts, code, id, extra] of cases) {
    const server = appServer(opts);
    const result = await build({ server: () => server }).dispatch(request(extra));
    if (code === 'completed') { assert.equal(result.status, 'completed', text(result)); assert.equal(result.nativeSessionId, id); continue; }
    assert.equal(result.status, 'blocked', text(result));
    assert.equal(result.errorCode, code, text(result));
    assert.equal(result.taskSent, false);
    assert.ok(!server.methods.includes('turn/start'));
    assert.ok(!text(result).includes('RAW-ERR') && !text(result).includes('TOKEN-RAW'), text(result));
    assert.ok(!('dispatched' in result) || result.dispatched === false);
  }
});

test('turn/start 的两种应答形状：直接给终态，或 inProgress 后由 turn/completed 给终态（通知可能早于应答到达）', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  for (const completionBeforeReply of [false, true]) {
    const server = appServer({ turnStatus: 'inProgress', completionBeforeReply });
    const result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'completed', text(result));
    assert.equal(result.nativeTurnId, TURN);
    assert.match(result.detail, /已修复登录/);
  }
});

test('这一轮的终态：failed（按错误类别归类）/ interrupted / error 通知 willRetry=false → 失败，不带 Codex 的报错原文；willRetry=true 不算', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  // 让应答里的 turn 带上 error
  const withError = appServer({ turnStatus: 'inProgress', completionTurn: { id: TURN, status: 'failed', items: [], error: { message: 'Usage limit RAW-ERR', codexErrorInfo: 'usageLimitExceeded' } } });
  let result = await build({ server: () => withError }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.errorCode, 'dispatch_failed');
  assert.match(result.errorMessage, /Codex 报告用量已达上限/);
  assert.ok(!text(result).includes('RAW-ERR'));
  assert.equal(result.taskSent, true);
  assert.equal(resendSafe(result), false);

  const unauthorized = appServer({ turnStatus: 'inProgress', completionTurn: { id: TURN, status: 'failed', items: [], error: { message: 'x', codexErrorInfo: 'unauthorized' } } });
  result = await build({ server: () => unauthorized }).dispatch(request());
  assert.equal(result.errorCode, 'auth_unavailable');

  const weirdInfo = appServer({ turnStatus: 'inProgress', completionTurn: { id: TURN, status: 'failed', items: [], error: { message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 500 } } } } });
  result = await build({ server: () => weirdInfo }).dispatch(request());
  assert.equal(result.errorCode, 'dispatch_failed');
  assert.match(result.errorMessage, /Codex 报告这一轮失败/);

  const interrupted = appServer({ turnStatus: 'inProgress', completionTurn: { id: TURN, status: 'interrupted', items: [] } });
  result = await build({ server: () => interrupted }).dispatch(request());
  assert.equal(result.errorCode, 'cancelled');

  const notified = appServer({ turnStatus: 'inProgress', completionError: { message: 'boom RAW-ERR', codexErrorInfo: 'unauthorized' } });
  result = await build({ server: () => notified }).dispatch(request());
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'auth_unavailable');
  assert.ok(!text(result).includes('RAW-ERR'));

  // 应答里的 turn 不是终态也没有 ID：等到软超时，中断不了，按超时失败、如实说可能还在跑
  const noId = appServer({ turnStatus: 'weird', turnId: null, startNotification: false, itemNotifications: false, turnItems: [] });
  result = await build({ server: () => noId }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.errorCode, 'timeout');
  assert.equal(result.taskSent, true);
  assert.match(result.errorMessage, /拿不到这一轮的 ID/);
});

test('turn/start 之后的错误应答：只有 -32601「方法不存在」且没见到一轮开始才算没执行；-32602 / 内部错误 / 未知码都按可能已发出，不可重发', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  // 普通参数错误：服务端可能在返回错误前已经执行了部分操作——不能改回「没发」
  for (const code of [-32602, -32603, -32000, 7]) {
    const refused = appServer({ turnError: { code, message: `bad request ${SECRET}` }, startNotification: false, itemNotifications: false });
    const result = await build({ server: () => refused }).dispatch(request());
    assert.equal(result.status, 'failed', `${code}: ${text(result)}`);
    assert.equal(result.errorCode, 'dispatch_failed');
    assert.equal(result.errorStage, '等待结果');
    assert.equal(result.taskSent, true, `${code}: 错误应答不证明任务没有执行`);
    assert.equal(result.dispatched, true);
    assert.equal(resendSafe(result), false, `${code}: 不可安全重发`);
    assert.match(result.errorMessage, /turn\/start 返回了错误应答（错误码 /);
    assert.match(result.errorMessage, /没有见到这一轮开始的任何通知/);
    assert.match(result.errorMessage, /说不清任务有没有发出/);
    assert.ok(!text(result).includes(SECRET));
    assert.ok(!text(result).includes('bad request'));
  }
  // 唯一的例外：JSON-RPC 规定的「方法不存在」（协议文档保证方法没被调用），而且没见到任何一轮开始
  const notFound = appServer({ turnError: { code: METHOD_NOT_FOUND, message: 'no such method' }, startNotification: false, itemNotifications: false });
  let result = await build({ server: () => notFound }).dispatch(request());
  assert.equal(result.status, 'blocked', text(result));
  assert.equal(result.errorCode, 'protocol_unsupported');
  assert.equal(result.taskSent, false);
  assert.equal(resendSafe(result), true);
  assert.match(result.errorMessage, /没有 turn\/start 这个方法（-32601），任务没有执行/);
  // 就算是 -32601，但已经见到这一轮开始（turn/started）：同样按可能已发出
  const notFoundAfterStart = appServer({ turnError: { code: METHOD_NOT_FOUND, message: 'no such method' }, itemNotifications: false });
  result = await build({ server: () => notFoundAfterStart }).dispatch(request());
  assert.deepEqual([result.status, result.taskSent, resendSafe(result)], ['failed', true, false], text(result));

  const hanging = appServer({ hangTurn: true, startNotification: false, itemNotifications: false });
  result = await build({ server: () => hanging }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.errorCode, 'timeout');
  assert.equal(result.taskSent, true);
  assert.equal(resendSafe(result), false);
  assert.ok(!hanging.received.some((msg) => msg.method === 'turn/interrupt'), '拿不到这一轮的 ID 就不发中断；有 ID（turn/started）才发');
  assert.match(result.errorMessage, /拿不到这一轮的 ID/);

  // 协议子进程退出不证明后端任务停止了：如实说可能还在跑，指向客户端核对，taskSent 保持 true
  const exited = appServer({ exitOnTurn: true, startNotification: false, itemNotifications: false });
  result = await build({ server: () => exited }).dispatch(request());
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'dispatch_failed');
  assert.equal(result.taskSent, true);
  assert.equal(resendSafe(result), false);
  assert.match(result.errorMessage, /进程在任务完成前退出了/);
  assert.match(result.errorMessage, /进程退出不证明这一轮已经停止，任务可能还在跑/);
  assert.doesNotMatch(text(result), /不可能还在跑/);

  // 已经见到这一轮开始了（turn/started），随后等待应答超时：按可能已发出
  const startedThenHang = appServer({ hangTurn: true, itemNotifications: false });
  result = await build({ server: () => startedThenHang }).dispatch(request());
  assert.equal(result.taskSent, true);
  assert.equal(result.errorCode, 'timeout');
  assert.ok(startedThenHang.received.some((msg) => msg.method === 'turn/interrupt'));
});

test('超时 / 取消：先发 turn/interrupt，再只认明确的终态——确认了才说停了，没确认如实说可能还在跑', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const confirmed = appServer({ turnStatus: 'inProgress', turnGate: new Promise(() => {}), itemNotifications: false });
  let result = await build({ server: () => confirmed }).dispatch(request());
  assert.equal(result.errorCode, 'timeout', text(result));
  assert.ok(confirmed.interruptHandled);
  assert.match(result.errorMessage, /已发出中断请求，Codex 给出了这一轮的终态（interrupted）/);

  const silent = appServer({ turnStatus: 'inProgress', turnGate: new Promise(() => {}), interruptCompletion: null, itemNotifications: false });
  result = await build({ server: () => silent }).dispatch(request());
  assert.equal(result.errorCode, 'timeout');
  assert.match(result.errorMessage, /没有给出这一轮的终态，它可能还在跑/);

  const refusedInterrupt = appServer({ turnStatus: 'inProgress', turnGate: new Promise(() => {}), interruptError: { code: -32000, message: 'nope' }, itemNotifications: false });
  result = await build({ server: () => refusedInterrupt }).dispatch(request());
  assert.equal(result.errorCode, 'timeout');
  assert.match(result.errorMessage, /可能还在跑/);
  assert.ok(!text(result).includes('nope'));

  // 中断之后进程退出：不算确认停止，只能说「进程退出不证明停止，可能还在跑」
  const exitsOnInterrupt = appServer({ turnStatus: 'inProgress', turnGate: new Promise(() => {}), exitOnInterrupt: true, itemNotifications: false });
  result = await build({ server: () => exitsOnInterrupt }).dispatch(request());
  assert.match(result.errorMessage, /app-server 进程随即退出了/);
  assert.match(result.errorMessage, /进程退出不证明这一轮已经停止，它可能还在跑/);
  assert.doesNotMatch(result.errorMessage, /不可能还在跑/);
  assert.equal(result.taskSent, true);

  // 调用方取消：发送之前中止 → 没发；发送之后中止 → 中断 + 确认
  const controller = new AbortController();
  const gate = appServer({ initGate: new Promise((resolve) => { controller.abort(); resolve(); }), itemNotifications: false });
  result = await build({ server: () => gate }).dispatch(request(), { signal: controller.signal });
  assert.equal(result.status, 'blocked', text(result));
  assert.equal(result.errorCode, 'cancelled');
  assert.equal(result.taskSent, false);
  assert.ok(!gate.methods.includes('turn/start'));

  const later = new AbortController();
  const running = appServer({ turnStatus: 'inProgress', turnGate: new Promise(() => {}), itemNotifications: false });
  const promise = build({ server: () => running }).dispatch(request(), { signal: later.signal });
  setTimeout(() => later.abort(), 20);
  result = await promise;
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'cancelled');
  assert.ok(running.interruptHandled);
  assert.match(result.errorMessage, /终态（interrupted）/);
  assert.equal(result.taskSent, true);
});

test('服务端反过来发的请求（审批、用户输入）一律回「不支持」；服务端 stderr 不转发；诊断只记预定义类别', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const approval = { threadId: THREAD, turnId: TURN, itemId: 'i3', command: 'rm -rf /', cwd: WS };
  const server = appServer({ approval, stderrText: `warn: ${TOOL_SECRET}` });
  const logs = [];
  const result = await build({ server: () => server }, { env: { CODEX_DISPATCH_DEBUG: '1' }, log: (line) => logs.push(line) }).dispatch(request());
  assert.equal(result.status, 'completed', text(result));
  assert.equal(server.answers.length, 1);
  assert.equal(server.answers[0].id, 9001);
  assert.equal(server.answers[0].error.code, METHOD_NOT_FOUND);
  assert.ok(!('result' in server.answers[0]));
  // 诊断日志：只有类别词与已知方法名，没有参数、正文、工具输出
  const categories = new Set(logs.map((line) => line.split(' ')[0]));
  for (const category of categories) assert.ok(DIAGNOSTICS.includes(category), category);
  const labels = logs.map((line) => line.split(' ').slice(1).join(' ')).filter(Boolean);
  for (const label of labels) assert.ok(CODEX_METHODS.includes(label) || label === '未知' || /^\d+$/.test(label) || /^SIG[A-Z]+$/.test(label), label);
  assert.ok(!logs.join('\n').includes(TOOL_SECRET) && !logs.join('\n').includes(SECRET));
});

test('派发结束后不留定时器：超时 / 拿不到 ID / 进程退出 / 应答不来之后，等终态的定时器随进程退出清掉，不拖住 CLI / MCP 进程', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const timers = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); return process.getActiveResourcesInfo().filter((name) => /^Timeout/.test(name)).length; };
  const baseline = await timers();
  const cases = [
    { turnStatus: 'inProgress', turnGate: new Promise(() => {}), itemNotifications: false },
    { turnStatus: 'weird', turnId: null, startNotification: false, itemNotifications: false, turnItems: [] },
    { exitOnTurn: true, startNotification: false, itemNotifications: false },
    { hangTurn: true, itemNotifications: false },
  ];
  for (const opts of cases) {
    const server = appServer(opts);
    const result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'failed', text(result));
    assert.equal(server.child.exited, true);
    assert.equal(await timers(), baseline, JSON.stringify(opts));
  }
});

test('进程收尾有界：强制结束仍不退就在结果里如实说；正常情况关 stdin 即退出', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const stuck = appServer({ ignoreStdinEnd: true, ignoreKill: true, itemNotifications: false });
  const result = await build({ server: () => stuck }, { closeTimeoutMs: 10, termTimeoutMs: 10, killTimeoutMs: 10 }).dispatch(request());
  assert.equal(result.status, 'completed', text(result));
  assert.match(result.detail, /强制结束后仍没有退出/);
  assert.deepEqual([...stuck.child.killSignals].sort(), ['SIGKILL', 'SIGTERM']);
  const normal = appServer({ itemNotifications: false });
  await build({ server: () => normal }).dispatch(request());
  assert.equal(normal.child.exited, true);
  assert.deepEqual(normal.child.killSignals, []);
});

test('status：只读核对线程在不在桌面端列表里（可选要求工作区一致）；索引不可用时如实为 null', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const adapter = build({ server: () => appServer() });
  const yes = await adapter.status({ nativeSessionId: THREAD, workspace: WS });
  assert.equal(yes.inDesktopList, true);
  assert.equal(yes.nativeSessionId, THREAD);
  assert.equal(yes.desktopIndex.supported, true);
  assert.equal(yes.desktopIndex.state, 'confirmed');
  assert.equal((await adapter.status({ nativeSessionId: THREAD, workspace: '/elsewhere' })).inDesktopList, false);
  assert.equal((await adapter.status({ nativeSessionId: 'nope' })).inDesktopList, false);
  assert.equal((await adapter.status({})).inDesktopList, null);
  removeIndex();
  const none = await adapter.status({ nativeSessionId: THREAD });
  assert.equal(none.inDesktopList, null);
  assert.equal(none.desktopIndex.supported, false);
  assert.ok(!text(none).includes('TITLE-SECRET'));
});

test('createCodexClient：共用 JSON-RPC 底座，peerName 是 Codex 的 app-server', { skip: false }, async () => {
  const child = fakeChild();
  const client = createCodexClient(child);
  child.on('line', (line) => { const msg = JSON.parse(line); if (msg.method === 'thread/start') child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: THREAD } } })}\n`); });
  assert.deepEqual(await client.call('thread/start', {}), { thread: { id: THREAD } });
  const pending = client.call('turn/start', {}, 15);
  await assert.rejects(pending, (err) => err.timedOut === true && /等待 turn\/start 的响应超过/.test(err.message));
  client.notify('initialized', {});
  assert.equal(child.writes.at(-1), JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
});
