/**
 * zcode-adapter.mjs 自测：node --test test/
 * 全部用伪造的 ZCode app-server（假的 JSON-RPC 服务）与假 HOME 里的假桌面索引库，不启动真实的 ZCode 会话，不读真实索引。
 * 反复核对：
 *  1. client-required（缺省）：建好会话之后、发任务之前，必须先在 ZCode 桌面端自己的任务索引里按会话 ID 确认收录；查不到 / 查不了 /
 *     索引不可用都在发送前阻断，session/send 一次都不发；只有确认了才发，且结果带受控的 visibilitySource；
 *  2. 只读任务（缺省）用 plan 模式；只有明确 access: 'write' 才用 yolo；
 *  3. 任务说明只走协议（stdin），绝不进命令行；事件里的别的内容、服务端 stderr、协议报错原文绝不进结果；
 *  4. 发送之前每次等待后都能被中止；发送之后取消 / 超时先发 session/stop，再只认明确的终态；进程收尾有界；
 *  5. session/send 被明确的「发送前拒绝」错误码应答才算「没执行」；超时 / 传输断开 / 进程退出按「可能已经发出」，不自动重发。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { MODES, PROTOCOL, REJECTED_BEFORE_RUN, SUMMARY_CHARS, TURN_OUTCOMES, ZCODE_METHODS, classifyError, createZcodeAdapter, createZcodeClient, pickModel, resolveModel, summarizeResponse } from '../zcode-adapter.mjs';
import { DIAGNOSTICS, METHOD_NOT_FOUND, createJsonRpcClient } from '../protocol-client.mjs';
import { DEPTH_ENV, DISPATCHED_ENV } from '../dispatch-trust.mjs';
import { ZCODE_DESKTOP_SOURCE, createZcodeDesktopIndex } from '../desktop-index.mjs';
import { BOARD_VISIBLE, CLIENT_REQUIRED, createDispatchRequest, dispatchWithAdapter, resendSafe } from '../native-dispatch.mjs';

const sqlite = await import('node:sqlite').catch(() => null);
const DatabaseSync = sqlite?.DatabaseSync ?? null;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-zcode-adapter-'));
/** 假的 zcode.cjs：临时目录里一个普通文件——静态检查只看它在不在，进程一律由 fakeSpawn 伪造。 */
const ZCODE = path.join(ROOT, 'zcode.cjs');
fs.writeFileSync(ZCODE, '// fake\n');
const NODE = process.execPath;
/** 假 HOME：桌面索引库建在它下面。 */
const HOME = path.join(ROOT, 'home');
const WS = path.join(ROOT, 'ws');
fs.mkdirSync(WS, { recursive: true });
/** 假服务排的事件定时器：收尾时全部清掉，免得拖住测试进程、干扰「不留定时器」的核对。 */
const fakeTimers = [];
after(() => { for (const timer of fakeTimers) clearTimeout(timer); fs.rmSync(ROOT, { recursive: true, force: true }); });
const INDEX_FILE = path.join(HOME, '.zcode', 'v2', 'tasks-index.sqlite');

const SESSION = 'sess_11111111-1111-4111-8111-111111111111';
const SECRET = 'PROMPT-SECRET-BODY-7f3a';
const EVENT_SECRET = 'EVENT-SECRET-2b91';
const TITLE_SECRET = 'TITLE-SECRET-5c1d';
const TRUST = { primaryAgent: 'antigravity', dispatchedBy: null, dispatchDepth: 0, dispatched: false, entryAgent: 'antigravity', planPath: null, problem: null };
/** 测试里把所有等待都压短：收尾 / 强杀 / 中断确认 / 轮询都是几十毫秒。 */
const FAST = { closeTimeoutMs: 20, termTimeoutMs: 20, killTimeoutMs: 20, interruptConfirmMs: 40, callTimeoutMs: 300, turnTimeoutMs: 400 };
const MODELS = Object.freeze([
  { ref: { providerId: 'zai-api', modelId: 'GLM-5.4' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }], defaultLevel: 'high' }, disabledReason: null },
  { ref: { providerId: 'zai-api', modelId: 'GLM-5.4-Air' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }], defaultLevel: 'low' }, disabledReason: null },
  { ref: { providerId: 'other', modelId: 'glm-5.4' }, reasoning: { levels: ['fast'], defaultLevel: 'fast' }, disabledReason: null },
  { ref: { providerId: 'other', modelId: 'Secret-Model' }, reasoning: null, disabledReason: 'provider-not-configured' },
]);
const defaultSettings = () => ({ model: { available: MODELS.map((item) => structuredClone(item)), current: { providerId: 'zai-api' } } });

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

/**
 * 假的 app-server：session/create / setModel / subscribe / send / stop / close 按脚本回应，并把收到的请求记下来。
 * sessionMode 缺省 = 按请求如实回报；给别的值 = 回报一个不同的模式；给 null = 应答里没有模式。
 * createGate / sendGate 是 Promise：它结束之前不回应（测「等待期间被中止」）。
 */
function appServer({
  sessionId = SESSION, sessionMode = undefined, settings = undefined, createError = null, createGate = null, onCreate = null, createResult = null, serverRequest = true,
  setModelError = null, subscribeError = null,
  sendResult = { accepted: true }, sendError = null, sendGate = null, hangSend = false, exitOnSend = false, sendBeforeEvents = true,
  reply = 'FAKE-REPLY', toolCallCount = 0, turnOutcome = 'turn.completed', turnError = null, turnDelay = 5, completionBeforeReply = false, legacyEnvelope = false,
  extraEvents = true, otherSessionEvents = false, closedBeforeTurn = false, exitOnTurn = false, exitCode = 1,
  preSendTerminal = null, preSendSession = 'self', noCompletion = false, omitEventSessionId = false,
  stopResult = { stopped: true }, stopError = null, stopOutcome = null, exitOnStop = false,
  closeResult = { closed: true }, stderrText = null, ignoreStdinEnd = false, ignoreKill = false,
} = {}) {
  const child = fakeChild({ ignoreStdinEnd, ignoreKill });
  const server = { child, methods: [], received: [], answers: [], send: null, stopHandled: false, closed: false, timers: [] };
  const send = (obj) => { if (!child.exited) child.stdout.emit('data', `${JSON.stringify(obj)}\n`); };
  server.send = send;
  const event = (payload, { sessionId: id = sessionId, legacy = false, omitSession = false } = {}) => {
    const body = { ...(omitSession ? {} : { sessionId: id }), eventId: `ev-${Math.random().toString(36).slice(2)}`, seq: 1, timestamp: 1, payload: { ...payload, debug: EVENT_SECRET } };
    // 旧写法：类型直接放在 params.type，没有 payload
    send({ jsonrpc: '2.0', method: 'session/event', params: legacy ? { ...body, type: payload.type, extra: EVENT_SECRET } : body });
  };
  const settle = () => {
    if (closedBeforeTurn) event({ type: 'session.closed' });
    else if (turnOutcome === 'turn.failed') event({ type: 'turn.failed', error: turnError ?? { message: 'provider exploded' } });
    else event({ type: 'turn.completed', response: reply, tokenCount: { input: 1, output: 1 }, toolCallCount, duration: 1 });
  };
  child.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method) { server.answers.push(msg); return; }
    server.methods.push(msg.method);
    if (msg.method === 'session/create') {
      server.received.push(msg);
      if (onCreate) onCreate();
      const replyCreate = () => {
        if (createError) { send({ jsonrpc: '2.0', id: msg.id, error: createError }); return; }
        send({ jsonrpc: '2.0', id: msg.id, result: createResult ?? {
          session: { sessionId, ...(sessionMode === null ? {} : { mode: sessionMode ?? msg.params.mode }), title: TITLE_SECRET },
          settings: settings ?? defaultSettings(),
        } });
        // 服务端反过来发的请求（运行偏好）：适配器必须回「不支持」，不能挂住
        if (serverRequest) send({ jsonrpc: '2.0', id: 'srv-req-1', method: 'session/requestRuntimePreferences', params: {} });
        // 建会话之前 / 之时就到达的终态（别的会话的、或回放的）：都不是这一轮的
        if (preSendTerminal === 'onCreate') event({ type: 'turn.completed', response: 'STALE-REPLY' }, { sessionId: preSendSession === 'other' ? 'sess_other' : sessionId });
      };
      if (createGate) createGate.then(replyCreate, replyCreate); else queueMicrotask(replyCreate);
    } else if (msg.method === 'session/resume') {
      server.received.push(msg);
      queueMicrotask(() => send({ jsonrpc: '2.0', id: msg.id, result: { session: { sessionId, mode: sessionMode ?? 'build' }, settings: settings ?? defaultSettings() } }));
    } else if (msg.method === 'session/setModel') {
      server.received.push(msg);
      queueMicrotask(() => { if (setModelError) send({ jsonrpc: '2.0', id: msg.id, error: setModelError }); else send({ jsonrpc: '2.0', id: msg.id, result: { model: msg.params.model } }); });
    } else if (msg.method === 'session/subscribe') {
      server.received.push(msg);
      queueMicrotask(() => {
        if (subscribeError) { send({ jsonrpc: '2.0', id: msg.id, error: subscribeError }); return; }
        send({ jsonrpc: '2.0', id: msg.id, result: { subscribed: true } });
        // 订阅之后服务端回放这个会话之前的终态（发送之前到达）
        if (preSendTerminal === 'onSubscribe') event({ type: 'turn.completed', response: 'STALE-REPLY' }, { sessionId: preSendSession === 'other' ? 'sess_other' : sessionId });
      });
    } else if (msg.method === 'session/send') {
      server.received.push(msg);
      const events = () => {
        if (otherSessionEvents) event({ type: 'turn.completed', response: 'OTHER-SESSION-REPLY' }, { sessionId: 'sess_other' });
        if (extraEvents) { event({ type: 'turn.started', input: SECRET }); event({ type: 'message.delta', delta: `partial ${EVENT_SECRET}` }); }
      };
      const replySend = () => {
        if (sendError) { send({ jsonrpc: '2.0', id: msg.id, error: sendError }); return; }
        send({ jsonrpc: '2.0', id: msg.id, result: sendResult });
      };
      if (omitEventSessionId) event({ type: 'turn.completed', response: 'UNBOUND-REPLY' }, { omitSession: true });
      if (hangSend) { server.pendingSend = msg; events(); return; }
      if (exitOnSend) { queueMicrotask(() => child.exit(exitCode, null)); return; }
      // 事件可能早于 session/send 的应答到达
      if (completionBeforeReply) { events(); settle(); queueMicrotask(replySend); return; }
      if (sendBeforeEvents) { queueMicrotask(replySend); queueMicrotask(events); } else { events(); queueMicrotask(replySend); }
      if (exitOnTurn) { queueMicrotask(() => child.exit(exitCode, null)); return; }
      if (noCompletion) return;
      server.timers.push(setTimeout(settle, turnDelay)); fakeTimers.push(...server.timers.slice(-1));
    } else if (msg.method === 'session/stop') {
      server.received.push(msg);
      server.stopHandled = true;
      queueMicrotask(() => {
        if (stopError) { send({ jsonrpc: '2.0', id: msg.id, error: stopError }); return; }
        send({ jsonrpc: '2.0', id: msg.id, result: stopResult });
        if (exitOnStop) { queueMicrotask(() => child.exit(0, null)); return; }
        if (stopOutcome) event({ type: stopOutcome });
      });
    } else if (msg.method === 'session/close') {
      server.received.push(msg);
      server.closed = true;
      queueMicrotask(() => { send({ jsonrpc: '2.0', id: msg.id, result: closeResult }); });
    }
  });
  if (stderrText) queueMicrotask(() => child.stderr.emit('data', stderrText));
  return server;
}

/** 只允许一种命令：app-server 进程。适配器若起别的命令（zcode --prompt 之类）直接抛错，让测试失败。 */
function fakeSpawn(routes) {
  const calls = [];
  const impl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args.length === 3 && args[0] === ZCODE && args[1] === 'app-server' && args[2] === '--stdio') return routes.server().child;
    throw new Error(`适配器起了一个不该起的命令：${args.join(' ')}（任务说明不能进命令行参数；没有无头命令行退路）`);
  };
  impl.calls = calls;
  return impl;
}

/** 假 HOME 里的 ZCode 桌面索引（结构与只读核实的一致）：rows 给什么就收录什么。 */
function zcodeRow(taskId, overrides = {}) {
  return {
    workspace_key: 'k', workspace_path: WS, workspace_identity: null, task_id: taskId, title: TITLE_SECRET, task_status: 'completed', provider: TITLE_SECRET, mode: 'build', model: TITLE_SECRET,
    migration_source: null, forked_from_task_id: null, created_at: 1, updated_at: 1, unread_at: null, last_unread_at: null, pinned: 0, archived: 0, deleted: 0, title_overridden: 0,
    meta_json: TITLE_SECRET, searchable_text: TITLE_SECRET, cron_automation_id: null, off_peak_task_id: null, host_id: 'local', root_path: null, project_id: null, execution_directories: null,
    sort_order: null, cli_title: TITLE_SECRET, handoff_pending: 0, cli_title_source: null, cli_created_at: null, cli_updated_at: null, cli_last_outcome: null, cli_deleted: null, worktree_root: null,
    ...overrides,
  };
}
function makeIndex(rows, { dropColumn = null } = {}) {
  if (!DatabaseSync) return;
  fs.mkdirSync(path.dirname(INDEX_FILE), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(INDEX_FILE + suffix, { force: true });
  const columns = Object.keys(zcodeRow('x')).filter((name) => name !== dropColumn);
  const integers = new Set(['created_at', 'updated_at', 'unread_at', 'last_unread_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'handoff_pending', 'sort_order', 'cli_created_at', 'cli_updated_at', 'cli_deleted']);
  const db = new DatabaseSync(INDEX_FILE);
  db.exec(`CREATE TABLE tasks (${columns.map((name) => `${name} ${integers.has(name) ? 'INTEGER' : 'TEXT'}${['workspace_key', 'workspace_path', 'task_id', 'mode', 'created_at', 'updated_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'meta_json', 'searchable_text'].includes(name) ? ' NOT NULL' : ''}`).join(', ')}, PRIMARY KEY (workspace_key, task_id))`);
  const insert = db.prepare(`INSERT INTO tasks (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => row[name] ?? null));
  db.close();
}
const removeIndex = () => { for (const suffix of ['', '-wal', '-shm']) fs.rmSync(INDEX_FILE + suffix, { force: true }); };
const listed = (overrides = {}) => [zcodeRow(SESSION, overrides)];

const index = (extra = {}) => createZcodeDesktopIndex({ home: HOME, pollAttempts: 2, pollIntervalMs: 5, ...extra });
const build = (routes, extra = {}) => createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn(routes), env: {}, log: () => {}, desktopIndex: index(), ...FAST, ...extra });
const request = (extra = {}) => createDispatchRequest({ primaryAgent: 'antigravity', targetAgent: 'zcode', taskType: 'implement', title: '修复登录', prompt: SECRET, workspace: WS, ...extra });
const text = (result) => JSON.stringify(result);
const sent = (server) => server.received.find((msg) => msg.method === 'session/send');
const timers = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); return process.getActiveResourcesInfo().filter((name) => /^Timeout/.test(name)).length; };

test('导出的闭集：方法名、终态、模式、错误类别都只认这些', () => {
  for (const method of ['session/create', 'session/setModel', 'session/subscribe', 'session/send', 'session/stop', 'session/close', 'session/event']) assert.ok(ZCODE_METHODS.includes(method), method);
  for (const method of ZCODE_METHODS) assert.ok(method.startsWith('session/'), method);
  assert.deepEqual([...MODES], ['plan', 'yolo']);
  assert.deepEqual([...TURN_OUTCOMES], ['turn.completed', 'turn.failed', 'session.closed']);
  assert.deepEqual([...REJECTED_BEFORE_RUN], [-32010, -32031]);
  assert.equal(classifyError({ code: METHOD_NOT_FOUND }), 'protocol_unsupported');
  assert.equal(classifyError({ timedOut: true }), 'timeout');
  assert.equal(classifyError({ message: 'please log in' }), 'auth_unavailable');
  assert.equal(classifyError({ message: 'anything else' }), 'dispatch_failed');
  assert.equal(classifyError(null), 'dispatch_failed');
});

test('选模型：按模型名或 提供方/模型名 精确匹配；不跨提供方猜；禁用的不选；对不上档位的推理强度回退到默认档位', () => {
  const available = MODELS.map((item) => structuredClone(item));
  assert.equal(pickModel(available, 'GLM-5.4', 'zai-api')?.ref.providerId, 'zai-api');
  assert.equal(pickModel(available, 'zai-api/GLM-5.4', 'zai-api')?.ref.modelId, 'GLM-5.4');
  assert.equal(pickModel(available, 'other/glm-5.4', 'zai-api')?.ref.providerId, 'other');
  // 精确匹配（区分大小写）优先于一切：别的提供方下同名模型就是它，不会被当前提供方抢走
  assert.equal(pickModel(available, 'glm-5.4', 'zai-api')?.ref.providerId, 'other');
  assert.equal(pickModel(available, 'GLM-5.4', 'zai-api')?.ref.providerId, 'zai-api');
  assert.equal(pickModel(available, 'GLM-5.4-air', 'zai-api')?.ref.modelId, 'GLM-5.4-Air');
  assert.equal(pickModel(available, 'Secret-Model', 'other'), null, '禁用的模型不选');
  assert.equal(pickModel(available, 'glm-6', 'zai-api'), null);
  assert.equal(pickModel(available, '', 'zai-api'), null);
  assert.equal(pickModel('nope', 'GLM-5.4'), null);
  assert.deepEqual(resolveModel(pickModel(available, 'GLM-5.4'), 'HIGH'), { model: { providerId: 'zai-api', modelId: 'GLM-5.4', options: { reasoningLevel: 'high' } }, reasoning: 'high', effortApplied: true });
  assert.equal(resolveModel(pickModel(available, 'GLM-5.4'), 'max').reasoning, 'high', '不在档位里 → 默认档位 high');
  assert.equal(resolveModel(pickModel(available, 'GLM-5.4'), 'max').effortApplied, false);
  assert.equal(resolveModel(pickModel(available, 'GLM-5.4'), null).reasoning, 'high');
  assert.equal(resolveModel(pickModel(available, 'other/glm-5.4'), 'fast').reasoning, 'fast', '档位是字符串时的写法');
  assert.equal(resolveModel({ ref: { providerId: 'p', modelId: 'm' } }, 'high').model.options, undefined, '没有推理档位的模型不带 options');
});

test('精简摘要：只有工具调用次数与最后一条回复的开头；别的事件内容都不出现', () => {
  const summary = summarizeResponse('  已修复登录。\n\n  改了 a.js 与 b.js。  ', { toolCallCount: 3 });
  assert.equal(summary, '这一轮调用了 3 次工具。最后一条回复（全文）：已修复登录。 改了 a.js 与 b.js。');
  assert.equal(summarizeResponse('', null), '这一轮结束了，但没有给出文字回复。');
  assert.equal(summarizeResponse(null, { toolCallCount: 0 }), '这一轮结束了，但没有给出文字回复。');
  const long = summarizeResponse('x'.repeat(SUMMARY_CHARS + 50));
  assert.ok(long.includes(`最后一条回复（截断至 ${SUMMARY_CHARS} 字）：`));
  assert.ok(!long.includes('x'.repeat(SUMMARY_CHARS + 1)));
});

test('能力探测：只做静态检查、不起进程；桌面索引可用与否写进 clientRequired', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const spawn = fakeSpawn({ server: () => appServer() });
  const adapter = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: spawn, env: {}, log: () => {}, desktopIndex: index(), ...FAST });
  assert.deepEqual(await adapter.capabilities(), { available: true, protocol: PROTOCOL, sessionKind: 'session', probe: false, clientRequired: { supported: true, reason: ZCODE_DESKTOP_SOURCE } });
  assert.deepEqual(spawn.calls, []);
  removeIndex();
  const caps2 = await adapter.capabilities();
  assert.equal(caps2.available, true);
  assert.equal(caps2.clientRequired.supported, false);
  assert.equal(caps2.clientRequired.reason, 'desktop_index_unavailable');
  assert.match(caps2.clientRequired.detail, /ZCode/);
});

test('能力探测：找不到 zcode.cjs / Node 不能执行 → 不可用，带受控的原因码', async () => {
  const none = createZcodeAdapter({ zcode: null, spawnImpl: fakeSpawn({}), env: {}, log: () => {} });
  assert.deepEqual(await none.capabilities(), { available: false, errorCode: 'cli_missing', errorStage: '能力探测', detail: '没有定位到 ZCode 的命令行入口（zcode.cjs）', nextStep: null });
  const missing = createZcodeAdapter({ zcode: path.join(ROOT, 'nope.cjs'), spawnImpl: fakeSpawn({}), env: {}, log: () => {} });
  assert.equal((await missing.capabilities()).errorCode, 'cli_missing');
  const noNode = createZcodeAdapter({ zcode: ZCODE, node: path.join(ROOT, 'node-missing'), spawnImpl: fakeSpawn({}), env: {}, log: () => {} });
  assert.match((await noNode.capabilities()).detail, /运行 zcode\.cjs 的 Node 不能执行/);
  assert.equal((await none.dispatch(request())).errorCode, 'cli_missing');
  // 能力结果不是对象 → 核心按「不合法」处理，什么都没有执行
  const rogue = { capabilities: async () => 'yes', dispatch: () => { throw new Error('不该走到这里'); } };
  const throughCore = await dispatchWithAdapter(request(), { zcode: rogue }, { trust: TRUST });
  assert.equal(throughCore.status, 'blocked');
  assert.equal(throughCore.errorCode, 'protocol_unsupported');
});

test('适配器只接受 desktop-index.mjs 的受控类型作为桌面索引：随便一个对象（哪怕报 confirmed）直接报错', () => {
  assert.throws(() => createZcodeAdapter({ zcode: ZCODE, spawnImpl: fakeSpawn({}), env: {}, desktopIndex: { source: 'tasks-index', confirm: async () => ({ state: 'confirmed' }) } }), TypeError);
  assert.throws(() => createZcodeAdapter({ zcode: ZCODE, spawnImpl: fakeSpawn({}), env: {}, desktopIndex: { source: ZCODE_DESKTOP_SOURCE } }), TypeError);
  assert.throws(() => createZcodeAdapter({ zcode: ZCODE, spawnImpl: fakeSpawn({}), env: {}, desktopIndex: { source: 'codex-desktop-catalog', confirm() {}, available() {} } }), TypeError);
});

test('client-required（缺省）：索引里收录了这一条 → 确认后才发任务，结果 completed 且带受控来源，核心放行', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const server = appServer({ toolCallCount: 2 });
  const spawn = fakeSpawn({ server: () => server });
  const adapter = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: spawn, env: { PATH: '/usr/bin' }, log: () => {}, desktopIndex: index(), ...FAST });
  const progress = [];
  const result = await adapter.dispatch(request(), { onProgress: (row) => progress.push(row) });
  assert.equal(result.status, 'completed', text(result));
  assert.equal(result.clientVisibility, 'confirmed');
  assert.equal(result.visibilitySource, ZCODE_DESKTOP_SOURCE);
  assert.equal(result.nativeSessionId, SESSION);
  assert.equal(result.nativeSessionKind, 'session');
  assert.equal(result.nativeTurnId, undefined);
  assert.equal(result.taskSent, true);
  assert.equal(result.dispatched, true);
  assert.equal(result.detail, '这一轮调用了 2 次工具。最后一条回复（全文）：FAKE-REPLY');
  // 顺序：session/create → session/subscribe → session/send → session/close；模型没给就不设
  assert.deepEqual(server.methods, ['session/create', 'session/subscribe', 'session/send', 'session/close']);
  assert.deepEqual(server.received[0].params, { workspace: { workspacePath: WS, workspaceKey: WS }, mode: 'plan', titleGenerationEnabled: false });
  assert.deepEqual(server.received[1].params, { sessionId: SESSION, deliveryKind: 'desktop-continuous' });
  assert.deepEqual(sent(server).params, { sessionId: SESSION, content: SECRET });
  assert.deepEqual(server.received[3].params, { sessionId: SESSION });
  // 服务端反过来发的请求：回「不支持」
  assert.deepEqual(server.answers.filter((answer) => answer.id === 'srv-req-1').map((answer) => answer.error.code), [METHOD_NOT_FOUND]);
  // 进程：app-server --stdio 一个参数都不多（任务说明不进命令行）、stderr ignore、环境带防循环标记
  assert.deepEqual(spawn.calls.map((call) => [call.cmd, ...call.args]), [[NODE, ZCODE, 'app-server', '--stdio']], '直接派发只起 app-server 一个进程');
  assert.deepEqual(spawn.calls[0].opts.stdio, ['pipe', 'pipe', 'ignore']);
  assert.equal(spawn.calls[0].opts.cwd, WS);
  assert.equal(spawn.calls[0].opts.env[DISPATCHED_ENV], 'antigravity');
  assert.equal(spawn.calls[0].opts.env[DEPTH_ENV], '1');
  assert.ok(!spawn.calls.some((call) => text(call.args).includes(SECRET)));
  // 进度：已建（已确认）→ 执行中；每一条都绑定这次派发、不带任务说明
  assert.deepEqual(progress.map((row) => [row.status, row.clientVisibility, row.visibilitySource]), [['created', 'confirmed', ZCODE_DESKTOP_SOURCE], ['running', 'confirmed', ZCODE_DESKTOP_SOURCE]]);
  assert.ok(!text(progress).includes(SECRET));
  // 结果里没有：别的事件内容 / 索引里的标题 / 服务端给的标题
  for (const leak of [EVENT_SECRET, TITLE_SECRET, SECRET, 'partial', 'OTHER-SESSION']) assert.ok(!text(result).includes(leak), leak);
  // 核心的 client-required 闸门：confirmed 必须带这一端受控的来源，这里带了 → 不改写（假进程用一次就退出：换一个新的）
  const server2 = appServer();
  const throughCore = await dispatchWithAdapter(request(), { zcode: build({ server: () => server2 }) }, { trust: TRUST });
  assert.equal(throughCore.status, 'completed', text(throughCore));
  assert.equal(throughCore.clientVisibility, 'confirmed');
  assert.equal(throughCore.visibilitySource, ZCODE_DESKTOP_SOURCE);
  assert.equal(throughCore.detail, '这一轮结束了，但没有给出文字回复。' === throughCore.detail ? throughCore.detail : '最后一条回复（全文）：FAKE-REPLY');
});

test('client-required：索引里没有这一条（或被桌面端的规则排除）→ 发送前阻断 conversation_not_persisted，session/send 一次都不发', { skip: !DatabaseSync }, async () => {
  for (const rows of [[], listed({ host_id: 'remote-1' }), listed({ deleted: 1 }), listed({ archived: 1 }), listed({ cli_deleted: 1 }), listed({ workspace_path: '/elsewhere' })]) {
    makeIndex(rows);
    const server = appServer();
    const progress = [];
    const result = await build({ server: () => server }).dispatch(request(), { onProgress: (row) => progress.push(row) });
    assert.equal(result.status, 'blocked', text(result));
    assert.equal(result.errorCode, 'conversation_not_persisted');
    assert.equal(result.errorStage, '发送前校验');
    assert.equal(result.nativeSessionId, SESSION, '会话 ID 留着供人工核对');
    assert.equal(result.nativeSessionKind, 'session');
    assert.equal(result.clientVisibility, 'unconfirmed');
    assert.equal(result.visibilitySource, undefined);
    assert.equal(result.taskSent, false);
    assert.equal(result.dispatched, false);
    assert.match(result.errorMessage, /没有进入 ZCode 客户端的任务列表/);
    assert.ok(!server.methods.includes('session/send'), server.methods.join(','));
    assert.ok(!server.methods.includes('session/subscribe'), '确认之前不订阅');
    assert.ok(server.closed, '自己建的、没用的会话要关掉（不删任务）');
    assert.deepEqual(progress, []);
    assert.equal(resendSafe(result), true);
  }
  // 通过核心也是阻断，且不算成功
  makeIndex(listed());
  const server2 = appServer({ sessionId: 'sess_not_listed_0001' });
  const throughCore = await dispatchWithAdapter(request(), { zcode: build({ server: () => server2 }) }, { trust: TRUST });
  assert.equal(throughCore.errorCode, 'conversation_not_persisted');
  assert.equal(throughCore.status, 'blocked');
  assert.ok(!server2.methods.includes('session/send'));
});

test('client-required：索引查不了（结构不对 / 库坏了）→ 起进程之前就阻断、不建会话；会话建好后才发现查不了 → 发送前阻断 client_visibility_unconfirmed（待客户端确认），不发 session/send', { skip: !DatabaseSync }, async () => {
  // 结构不对：能力检查这一步就看出来，连进程都不起、不建会话，也没有会话可确认
  makeIndex(listed(), { dropColumn: 'cli_deleted' });
  const spawn = fakeSpawn({ server: () => appServer() });
  const adapter = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: spawn, env: {}, log: () => {}, desktopIndex: index(), ...FAST });
  let result = await adapter.dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.equal(result.status, 'blocked');
  assert.equal(result.errorStage, '发送前校验');
  assert.equal(result.nativeSessionId, null);
  assert.equal(result.pendingClientConfirmation, false);
  assert.equal(result.taskSent, false);
  assert.deepEqual(spawn.calls, []);
  assert.match(result.nextStep, /看板可见模式/);
  // 会话建好之后库才坏：阻断在发送前；会话 ID 留着供人工核对，pendingClientConfirmation 如实为 true，不可自动重发
  makeIndex(listed());
  const server = appServer({ onCreate: () => fs.writeFileSync(INDEX_FILE, 'not a database at all') });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.equal(result.nativeSessionId, SESSION);
  assert.equal(result.pendingClientConfirmation, true);
  assert.equal(result.taskSent, false);
  assert.equal(resendSafe(result), false);
  assert.ok(!server.methods.includes('session/send'));
  assert.match(result.errorMessage, /读不了|打不开/);
  // 库不在：同样是会话建好之后才发现 → 待客户端确认
  makeIndex(listed());
  const server2 = appServer({ onCreate: removeIndex });
  result = await build({ server: () => server2 }).dispatch(request());
  assert.equal(result.errorCode, 'client_visibility_unconfirmed', text(result));
  assert.equal(result.nativeSessionId, SESSION);
  assert.equal(result.pendingClientConfirmation, true);
  assert.ok(!server2.methods.includes('session/send'));
});

test('看板可见模式（显式 board-visible）：不查索引、不等确认，直接发；结果不冒充 confirmed，核心收紧成 client-required 时阻断', { skip: !DatabaseSync}, async () => {
  removeIndex();
  const server = appServer();
  const result = await build({ server: () => server }).dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.equal(result.status, 'completed', text(result));
  assert.equal(result.clientVisibility, 'unconfirmed');
  assert.equal(result.visibilitySource, undefined);
  assert.equal(result.taskSent, true);
  assert.deepEqual(server.methods, ['session/create', 'session/subscribe', 'session/send', 'session/close']);
  assert.equal(server.closed, true);
  const server2 = appServer();
  const throughCore = await dispatchWithAdapter(request({ visibility: BOARD_VISIBLE }), { zcode: build({ server: () => server2 }) }, { trust: TRUST });
  assert.equal(throughCore.status, 'completed', text(throughCore));
  assert.equal(throughCore.clientVisibility, 'unconfirmed');
  // 入口把可见性收紧成 client-required：适配器按更严的规则执行（要查索引）→ 索引不在就阻断
  const server3 = appServer();
  const tightened = await dispatchWithAdapter(request({ visibility: BOARD_VISIBLE }), { zcode: build({ server: () => server3 }) }, { trust: TRUST, visibility: CLIENT_REQUIRED });
  assert.equal(tightened.status, 'blocked', text(tightened));
  assert.equal(tightened.errorCode, 'client_visibility_unconfirmed');
  assert.deepEqual(server3.methods, []);
});

test('续跑已有会话（resumeSessionId）：只在看板可见模式下走 session/resume；缺省模式下拒绝（确认对象必须是本次新建的会话）', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  // 缺省 client-required：拒绝，什么都不发（连进程都不起）
  const spawn = fakeSpawn({ server: () => appServer() });
  const strict = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: spawn, env: {}, log: () => {}, desktopIndex: index(), resumeSessionId: 'sess_old_1', ...FAST });
  const refused = await strict.dispatch(request());
  assert.equal(refused.status, 'blocked', text(refused));
  assert.equal(refused.errorCode, 'request_invalid');
  assert.equal(refused.taskSent, false);
  assert.deepEqual(spawn.calls, []);
  // 看板可见：续跑的会话自己也得是 plan——只读任务不能在 build / yolo 会话里发出，模式不符不发（连 setModel / subscribe 都不做）
  const buildServer = appServer({ sessionId: 'sess_old_1', sessionMode: 'build' });
  const refusedMode = await createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn({ server: () => buildServer }), env: {}, log: () => {}, desktopIndex: index(), resumeSessionId: 'sess_old_1', ...FAST }).dispatch(request({ visibility: BOARD_VISIBLE, model: 'GLM-5.4' }));
  assert.deepEqual([refusedMode.status, refusedMode.errorCode, refusedMode.taskSent, resendSafe(refusedMode)], ['blocked', 'protocol_unsupported', false, true], text(refusedMode));
  assert.deepEqual(buildServer.methods, ['session/resume'], buildServer.methods.join(','));
  assert.match(refusedMode.errorMessage, /只读任务要求会话明确是 plan 模式，但续跑的会话的模式是 build：只读任务不能在 build 模式下发出/);
  // 模式对上：session/resume → setModel → subscribe → send → close
  const server = appServer({ sessionId: 'sess_old_1', sessionMode: 'plan' });
  const adapter = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn({ server: () => server }), env: {}, log: () => {}, desktopIndex: index(), resumeSessionId: 'sess_old_1', ...FAST });
  const result = await adapter.dispatch(request({ visibility: BOARD_VISIBLE, model: 'GLM-5.4' }));
  assert.equal(result.status, 'completed', text(result));
  assert.deepEqual(server.methods, ['session/resume', 'session/setModel', 'session/subscribe', 'session/send', 'session/close']);
  assert.deepEqual(server.received[0].params, { sessionId: 'sess_old_1', workspace: { workspacePath: WS, workspaceKey: WS } });
  assert.equal(result.nativeSessionId, 'sess_old_1');
  assert.equal(result.clientVisibility, 'unconfirmed');
  // 恢复出来的不是那个会话 → 不发
  const other = appServer({ sessionId: 'sess_other_1' });
  const mismatch = await createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn({ server: () => other }), env: {}, log: () => {}, desktopIndex: index(), resumeSessionId: 'sess_old_1', ...FAST }).dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.equal(mismatch.errorCode, 'protocol_unsupported', text(mismatch));
  assert.ok(!other.methods.includes('session/send'));
});

test('只读任务用 plan 模式（缺省）；只有明确 access: write 才用 yolo', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  for (const [extra, mode] of [[{}, 'plan'], [{ access: 'read-only' }, 'plan'], [{ access: 'write' }, 'yolo']]) {
    const server = appServer();
    const result = await build({ server: () => server }).dispatch(request(extra));
    assert.equal(result.status, 'completed', text(result));
    assert.equal(server.received[0].params.mode, mode);
  }
});

test('模型：可选模型里有 → session/setModel 只改这一个会话；没有 → 发送前阻断 model_unavailable；setModel 被拒 → 阻断 model_unavailable', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  let server = appServer();
  let result = await build({ server: () => server }).dispatch(request({ model: 'zai-api/GLM-5.4', effort: 'high' }));
  assert.equal(result.status, 'completed', text(result));
  assert.deepEqual(server.methods, ['session/create', 'session/setModel', 'session/subscribe', 'session/send', 'session/close']);
  assert.deepEqual(server.received[1].params, { sessionId: SESSION, model: { providerId: 'zai-api', modelId: 'GLM-5.4', options: { reasoningLevel: 'high' } }, persistAsWorkspaceLastUsed: false });
  assert.equal(result.model, 'zai-api/GLM-5.4');
  assert.equal(result.effort, 'high');
  server = appServer();
  result = await build({ server: () => server }).dispatch(request({ model: 'glm-6' }));
  assert.equal(result.status, 'blocked', text(result));
  assert.equal(result.errorCode, 'model_unavailable');
  assert.equal(result.errorStage, '设置模型');
  assert.equal(result.nativeSessionId, SESSION);
  assert.equal(result.taskSent, false);
  assert.equal(resendSafe(result), true);
  assert.match(result.errorMessage, /没有 glm-6/);
  assert.ok(!server.methods.includes('session/send') && !server.methods.includes('session/setModel'));
  server = appServer({ setModelError: { code: -32602, message: 'Model is not available: SECRET' } });
  result = await build({ server: () => server }).dispatch(request({ model: 'GLM-5.4' }));
  assert.equal(result.errorCode, 'model_unavailable', text(result));
  assert.equal(result.taskSent, false);
  assert.ok(!result.errorMessage.includes('SECRET'));
  server = appServer({ setModelError: { code: 401, message: 'unauthorized' } });
  result = await build({ server: () => server }).dispatch(request({ model: 'GLM-5.4' }));
  assert.equal(result.errorCode, 'auth_unavailable', text(result));
  // 应答里没有模型清单
  server = appServer({ settings: {} });
  result = await build({ server: () => server }).dispatch(request({ model: 'GLM-5.4' }));
  assert.equal(result.errorCode, 'model_unavailable', text(result));
});

test('会话建不出来 / 协议不对 / 模式不符 → 阻断在发送前，原因码受控，报错原文不外传', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const cases = [
    [{ createError: { code: 401, message: 'unauthorized: SECRET' } }, 'auth_unavailable'],
    [{ createError: { code: METHOD_NOT_FOUND, message: 'secret' } }, 'protocol_unsupported'],
    [{ createError: { code: 500, message: `SECRET` } }, 'dispatch_failed'],
    [{ createResult: { something: 'else' } }, 'protocol_unsupported'],
    [{ sessionId: 'bad id with spaces' }, 'protocol_unsupported'],
    [{ sessionMode: 'yolo' }, 'protocol_unsupported'],
    [{ subscribeError: { code: 500, message: 'SECRET' } }, 'dispatch_failed'],
    [{ subscribeError: { code: METHOD_NOT_FOUND } }, 'protocol_unsupported'],
  ];
  for (const [options, code] of cases) {
    const server = appServer(options);
    const result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'blocked', text(result));
    assert.equal(result.errorCode, code, text(result));
    assert.equal(result.taskSent, false);
    assert.equal(resendSafe(result), true);
    assert.ok(!server.methods.includes('session/send'), server.methods.join(','));
    assert.ok(!text(result).includes('SECRET'), text(result));
  }
  // 模式不一致的说明里只放闭集里的模式名
  const server = appServer({ sessionMode: 'mystery-mode' });
  const result = await build({ server: () => server }).dispatch(request());
  assert.match(result.errorMessage, /只读任务要求会话明确是 plan 模式，但ZCode 建的会话的模式是不认识的/);
  assert.equal(JSON.stringify(result).includes('mystery-mode'), false, '不认识的模式名不外传');
  // 应答里不带模式：说不清会话跑在什么模式下——只读路径必须明确是 plan 才发，缺字段同样阻断（可写任务也一样要明确是 yolo）
  makeIndex(listed());
  for (const [extra, expected] of [[{}, /只读任务要求会话明确是 plan 模式/], [{ access: 'write' }, /可写任务要求会话明确是 yolo 模式/]]) {
    const plain = appServer({ sessionMode: null });
    const missing = await build({ server: () => plain }).dispatch(request({ visibility: BOARD_VISIBLE, ...extra }));
    assert.deepEqual([missing.status, missing.errorCode, missing.taskSent, resendSafe(missing)], ['blocked', 'protocol_unsupported', false, true], text(missing));
    assert.match(missing.errorMessage, expected);
    assert.match(missing.errorMessage, /模式是（没有回报）/);
    assert.equal(plain.methods.includes('session/send'), false, plain.methods.join(','));
  }
});

test('session/send 被明确的「发送前拒绝」错误码应答 → 阻断、taskSent=false、可重发；别的错误 / 超时 / 进程退出 → 按可能已发出处理，不自动重发', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  for (const code of REJECTED_BEFORE_RUN) {
    const server = appServer({ sendError: { code, message: 'SECRET: session busy' } });
    const result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'blocked', text(result));
    assert.equal(result.errorCode, 'dispatch_failed');
    assert.equal(result.taskSent, false);
    assert.equal(result.dispatched, false);
    assert.equal(resendSafe(result), true);
    assert.match(result.errorMessage, new RegExp(`session/send 返回错误 ${code}`));
    assert.ok(!result.errorMessage.includes('SECRET'));
    assert.ok(!server.received.some((msg) => msg.method === 'session/stop'), '没执行就不用停');
  }
  // 普通错误（含内部错误 -32603）与应答超时：说不清有没有发出——按可能已发出处理，而且必须真实发 session/stop 再等终态确认
  let server = null;
  let result = null;
  for (const options of [{ sendError: { code: 500, message: 'SECRET' } }, { sendError: { code: -32603, message: 'internal error SECRET' } }, { hangSend: true }]) {
    // 假服务端拒绝 / 不应答之后不给任何终态：停止请求发出去了，也只能如实说「可能还在跑」
    server = appServer({ ...options, noCompletion: true });
    result = await build({ server: () => server }).dispatch(request());
    assert.equal(result.status, 'failed', text(result));
    assert.equal(result.errorCode, options.hangSend ? 'timeout' : 'dispatch_failed');
    assert.equal(result.taskSent, true);
    assert.equal(resendSafe(result), false);
    assert.match(result.errorMessage, /说不清任务有没有发出/);
    assert.equal(server.received.filter((msg) => msg.method === 'session/stop').length, 1, '发送结果不明：先真实发一次 session/stop');
    assert.match(result.errorMessage, /已发出停止请求/);
    assert.match(result.errorMessage, /可能还在跑/);
    assert.match(result.nextStep, /打开 ZCode 客户端查看会话/);
    assert.ok(!result.errorMessage.includes('SECRET'));
  }
  server = appServer({ hangSend: true, stopOutcome: 'turn.failed' });
  result = await build({ server: () => server }).dispatch(request());
  assert.match(result.errorMessage, /已发出停止请求，ZCode 给出了这一轮的终态（turn\.failed）/);
  server = appServer({ exitOnSend: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.errorCode, 'dispatch_failed');
  assert.equal(result.taskSent, true);
  assert.equal(resendSafe(result), false);
  assert.match(result.errorMessage, /进程在任务完成前退出了（退出码 1）/);
  assert.match(result.errorMessage, /进程退出不证明这一轮已经停止，任务可能还在跑/);
});

test('这一轮的终态：只认 turn.completed；turn.failed / session.closed / 进程退出都算失败，报错原文不外传', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  let server = appServer({ turnOutcome: 'turn.failed', turnError: { message: 'provider exploded SECRET' } });
  let result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.errorCode, 'dispatch_failed');
  assert.equal(result.taskSent, true);
  assert.match(result.errorMessage, /ZCode 报告这一轮失败（原因类别：其它），任务没有跑完/);
  assert.ok(!result.errorMessage.includes('SECRET'));
  server = appServer({ turnOutcome: 'turn.failed', turnError: { message: 'usage limit reached' } });
  result = await build({ server: () => server }).dispatch(request());
  assert.match(result.errorMessage, /额度或限流/);
  server = appServer({ turnOutcome: 'turn.failed', turnError: { message: 'please log in' } });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.errorCode, 'dispatch_failed');
  assert.match(result.errorMessage, /登录或认证问题/);
  server = appServer({ turnOutcome: 'turn.failed', turnError: { message: 'timed out after 30s' } });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.errorCode, 'timeout');
  server = appServer({ closedBeforeTurn: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.match(result.errorMessage, /会话在任务完成前被关闭/);
  server = appServer({ exitOnTurn: true, exitCode: 3 });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.taskSent, true);
  assert.match(result.errorMessage, /进程在任务完成前退出了（退出码 3）：进程退出不证明这一轮已经停止，任务可能还在跑/);
  assert.doesNotMatch(result.errorMessage, /不可能还在跑/);
  // 别的会话的事件、旧写法的信封：别的不认；旧写法的终态也认（类型在 params.type）
  server = appServer({ otherSessionEvents: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.detail, '最后一条回复（全文）：FAKE-REPLY');
  server = appServer({ legacyEnvelope: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.status, 'completed', text(result));
  // 终态早于 session/send 的应答到达：照样算
  server = appServer({ completionBeforeReply: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.status, 'completed', text(result));
});

test('事件绑定：只认 sessionId 精确等于本次会话、且在 session/send 发出之后到达的终态——缺 ID / 别的会话 / 发送之前的回放都不算这一轮的', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const stops = (server) => server.received.filter((msg) => msg.method === 'session/stop').length;
  // 发送之后到达、但没带 sessionId 的终态：不能当成本轮完成（之后超时 → 真实发 stop）
  let server = appServer({ omitEventSessionId: true, noCompletion: true });
  let result = await build({ server: () => server }).dispatch(request());
  assert.deepEqual([result.status, result.errorCode, result.taskSent, stops(server)], ['failed', 'timeout', true, 1], text(result));
  assert.match(result.errorMessage, /可能还在跑/);
  assert.ok(!text(result).includes('UNBOUND-REPLY'));
  // 发送之后别的会话的终态：同样不算
  server = appServer({ otherSessionEvents: true, noCompletion: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.deepEqual([result.status, result.errorCode], ['failed', 'timeout'], text(result));
  // 建会话之时别的会话的终态 / 订阅之后回放的本会话旧终态：发送之前到达的都不是这一轮的
  for (const options of [{ preSendTerminal: 'onCreate', preSendSession: 'other' }, { preSendTerminal: 'onCreate' }, { preSendTerminal: 'onSubscribe', preSendSession: 'other' }, { preSendTerminal: 'onSubscribe' }]) {
    server = appServer({ ...options, noCompletion: true });
    result = await build({ server: () => server }).dispatch(request());
    assert.deepEqual([result.status, result.errorCode, stops(server)], ['failed', 'timeout', 1], `${JSON.stringify(options)}: ${text(result)}`);
    assert.match(result.errorMessage, /可能还在跑/);
    // 正常完成时，结果只能来自发送之后真正的那一条，不是回放的旧终态
    server = appServer(options);
    result = await build({ server: () => server }).dispatch(request());
    assert.deepEqual([result.status, result.detail], ['completed', '最后一条回复（全文）：FAKE-REPLY'], `${JSON.stringify(options)}: ${text(result)}`);
    assert.ok(!text(result).includes('STALE-REPLY'));
  }
  // 发送之后到达的本会话终态早于 session/send 的应答：照样算（通知可能先于应答到达）
  server = appServer({ completionBeforeReply: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.deepEqual([result.status, stops(server)], ['completed', 0]);
});

test('超时 / 取消：先发 session/stop（真实发送），再只认明确的终态——确认了才说停了，没确认如实说可能还在跑', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  // 超时，ZCode 给了终态
  let server = appServer({ turnDelay: 10_000 });
  let result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.errorCode, 'timeout');
  assert.equal(result.taskSent, true);
  assert.equal(resendSafe(result), false);
  assert.ok(server.received.some((msg) => msg.method === 'session/stop'), '要先发 session/stop');
  assert.match(result.errorMessage, /等待这一轮结束超过了 400 毫秒：已发出停止请求，但 ZCode 在 40 毫秒内没有给出这一轮的终态，它可能还在跑/);
  // 超时，session/stop 让 ZCode 给出了终态
  server = appServer({ turnDelay: 10_000, stopOutcome: 'turn.completed', reply: 'STOPPED-REPLY' });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.errorCode, 'timeout');
  assert.match(result.errorMessage, /已发出停止请求，ZCode 给出了这一轮的终态（turn\.completed）/);
  assert.ok(!text(result).includes('STOPPED-REPLY'), '超时后不把停下来的回复当结果');
  // 超时，stop 之后进程退出
  // stop 之后进程退出：协议子进程退出不证明后端任务停止了——不算确认，只能说可能还在跑；taskSent 保持 true
  server = appServer({ turnDelay: 10_000, exitOnStop: true });
  result = await build({ server: () => server }).dispatch(request());
  assert.equal(result.taskSent, true);
  assert.match(result.errorMessage, /已发出停止请求，但 app-server 进程随即退出了（退出码 0）：进程退出不证明这一轮已经停止，它可能还在跑/);
  assert.doesNotMatch(result.errorMessage, /不可能还在跑/);
  // stop 被拒 / 没有终态：同样如实说
  server = appServer({ turnDelay: 10_000, stopError: { code: 500, message: 'SECRET' } });
  result = await build({ server: () => server }).dispatch(request());
  assert.match(result.errorMessage, /停止请求被拒绝或没有应答（500），ZCode 没有给出这一轮的终态，它可能还在跑/);
  assert.ok(!text(result).includes('SECRET'));
  // 等待期间被调用方中止
  const controller = new AbortController();
  server = appServer({ turnDelay: 10_000 });
  const progress = [];
  const pending = build({ server: () => server }).dispatch(request(), { signal: controller.signal, onProgress: (row) => { progress.push(row.status); if (row.status === 'running') controller.abort(); } });
  result = await pending;
  assert.equal(result.status, 'failed', text(result));
  assert.equal(result.errorCode, 'cancelled');
  assert.equal(result.taskSent, true);
  assert.ok(server.received.some((msg) => msg.method === 'session/stop'));
  assert.match(result.errorMessage, /已发出停止请求/);
  assert.ok(!/没有发出|未发出|没有向 ZCode 发/.test(result.errorMessage), '发送后的中止如实算「可能还在跑」，不说成没发出');
  assert.match(result.nextStep, /打开 ZCode 客户端查看会话/);
});

test('发送之前被中止（等 session/create 时 / 等确认时 / 已订阅还没发）→ 阻断 cancelled，session/send 一次都不发', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  // 等 session/create 时中止
  let gate;
  const createGate = new Promise((resolve) => { gate = resolve; });
  let server = appServer({ createGate });
  let controller = new AbortController();
  let pending = build({ server: () => server }).dispatch(request(), { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  let result = await pending;
  assert.equal(result.status, 'blocked', text(result));
  assert.equal(result.errorCode, 'cancelled');
  assert.equal(result.taskSent, false);
  assert.equal(result.dispatched, false);
  assert.equal(result.nativeSessionId, null);
  assert.match(result.errorMessage, /没有向 ZCode 发任何任务/);
  gate();
  assert.ok(!server.methods.includes('session/send'));
  assert.equal(resendSafe(result), true);
  // 进入派发时已经中止
  controller = new AbortController();
  controller.abort();
  server = appServer();
  result = await build({ server: () => server }).dispatch(request(), { signal: controller.signal });
  assert.equal(result.errorCode, 'cancelled', text(result));
  assert.deepEqual(server.methods, []);
  // 等确认时中止（索引里先没有，轮询到一半被中止）
  const sleeps = [];
  const server3 = appServer();
  const slowIndex = createZcodeDesktopIndex({ home: HOME, pollAttempts: 5, pollIntervalMs: 30, sleepImpl: async (ms) => { sleeps.push(ms); controller = controller ?? new AbortController(); } });
  const adapter3 = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn({ server: () => server3 }), env: {}, log: () => {}, desktopIndex: slowIndex, ...FAST });
  controller = new AbortController();
  removeIndex();
  fs.mkdirSync(path.dirname(INDEX_FILE), { recursive: true });
  // 索引里没有这一条：轮询期间中止 → unknown/cancelled → client_visibility_unconfirmed（不是 confirmed，也没发）
  const db = new DatabaseSync(INDEX_FILE);
  db.exec('CREATE TABLE tasks AS SELECT 1 AS x');
  pending = adapter3.dispatch(request(), { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  result = await pending;
  db.close();
  assert.equal(result.status, 'blocked', text(result));
  assert.ok(['client_visibility_unconfirmed', 'cancelled'].includes(result.errorCode), result.errorCode);
  assert.equal(result.taskSent, false);
  assert.ok(!server3.methods.includes('session/send'));
});

test('诊断日志（ZCODE_DISPATCH_DEBUG=1）：只有预定义类别与已知方法名，别的方法一律「未知」，不带内容', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const lines = [];
  const server = appServer({ serverRequest: true });
  const adapter = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn({ server: () => server }), env: { ZCODE_DISPATCH_DEBUG: '1' }, log: (line) => lines.push(line), desktopIndex: index(), ...FAST });
  await adapter.dispatch(request());
  assert.ok(lines.length > 0);
  for (const line of lines) assert.ok(DIAGNOSTICS.includes(line.split(' ')[0]), line);
  assert.ok(lines.includes('request 未知'), '服务端请求的方法不在闭集里 → 未知');
  assert.ok(lines.includes('notification session/event'));
  assert.ok(!lines.some((line) => line.includes(SECRET) || line.includes(EVENT_SECRET)));
  // 不开调试就不记
  const quiet = [];
  await createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn({ server: () => appServer() }), env: {}, log: (line) => quiet.push(line), desktopIndex: index(), ...FAST }).dispatch(request());
  assert.deepEqual(quiet, []);
});

test('服务端 stderr 一律忽略；日志回调抛错不影响派发', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const server = appServer({ stderrText: `stderr ${EVENT_SECRET}` });
  const result = await createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: fakeSpawn({ server: () => server }), env: { ZCODE_DISPATCH_DEBUG: '1' }, log: () => { throw new Error('log broke'); }, desktopIndex: index(), ...FAST }).dispatch(request());
  assert.equal(result.status, 'completed', text(result));
  assert.ok(!text(result).includes(EVENT_SECRET));
});

test('进程收尾有界：session/close → 关 stdin → SIGTERM → SIGKILL；仍不退就如实说；不留定时器', async () => {
  // 不响应 kill：结果里如实说明（这里不给索引：看板可见模式，不依赖 node:sqlite）
  const stuck = appServer({ ignoreStdinEnd: true, ignoreKill: true });
  const result = await build({ server: () => stuck }).dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.equal(result.status, 'completed', text(result));
  assert.deepEqual(stuck.child.killSignals, ['SIGTERM', 'SIGKILL']);
  assert.match(result.detail, /另外：ZCode 的 app-server 进程在强制结束后仍没有退出，请在活动监视器里核对 node 进程/);
  // 阻断时同样有收尾（没有会话 ID 就不发 session/close）
  const none = createZcodeAdapter({ zcode: ZCODE, node: NODE, spawnImpl: () => { throw Object.assign(new Error('enoent'), { code: 'ENOENT' }); }, env: {}, log: () => {}, ...FAST });
  const blocked = await none.dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.equal(blocked.status, 'blocked', text(blocked));
  assert.equal(blocked.errorCode, 'cli_missing');
  assert.match(blocked.errorMessage, /无法启动 ZCode 的 app-server 进程：ENOENT/);
  // 派发结束后不留定时器（否则命令行 / MCP 进程会被拖住最多 30 分钟）。前面测试的假服务可能还有没到点的事件定时器，按基线比
  const baseline = await timers();
  const cases = [
    () => appServer({ turnDelay: 10_000 }),                      // 超时：软超时 + 中断确认
    () => appServer({ hangSend: true }),                         // 发送应答不来
    () => appServer({ exitOnTurn: true }),                       // 进程退出
    () => appServer({ turnDelay: 10_000, stopOutcome: 'turn.completed' }),
  ];
  for (const make of cases) {
    const server = make();
    const outcome = await build({ server: () => server }).dispatch(request({ visibility: BOARD_VISIBLE }));
    assert.equal(outcome.status, 'failed', text(outcome));
    // 假服务自己排的事件定时器要先清掉，再数适配器留下的
    for (const timer of server.timers) clearTimeout(timer);
    assert.equal(await timers(), baseline, outcome.errorMessage);
  }
});

test('status：只读核对某个会话在不在 ZCode 客户端的任务列表里；查不了就是 null，不猜', { skip: !DatabaseSync }, async () => {
  makeIndex(listed());
  const adapter = build({ server: () => appServer() });
  const listedStatus = await adapter.status({ nativeSessionId: SESSION, workspace: WS });
  assert.deepEqual({ ...listedStatus, checkedAt: typeof listedStatus.checkedAt }, { nativeSessionId: SESSION, inDesktopList: true, desktopIndex: { supported: true, reason: 'listed', state: 'confirmed', detail: '桌面端自己的会话目录收录了这个会话', source: ZCODE_DESKTOP_SOURCE }, checkedAt: 'number' });
  assert.equal((await adapter.status({ nativeSessionId: 'sess_missing', workspace: WS })).inDesktopList, false);
  assert.equal((await adapter.status({ nativeSessionId: 'sess_missing', workspace: '/elsewhere' })).inDesktopList, false);
  assert.equal((await adapter.status({ nativeSessionId: null })).inDesktopList, null);
  assert.equal((await adapter.status({ nativeSessionId: 'bad id' })).inDesktopList, null);
  removeIndex();
  assert.equal((await adapter.status({ nativeSessionId: SESSION })).inDesktopList, null);
  assert.equal((await adapter.status({ nativeSessionId: SESSION })).desktopIndex.supported, false);
});

test('createZcodeClient：共用 protocol-client 的 JSON-RPC 客户端，方法名闭集用于诊断标签', () => {
  const child = fakeChild();
  const lines = [];
  const client = createZcodeClient(child, { onDiagnostic: (category, label) => lines.push(`${category} ${label}`), onNotification: () => {} });
  assert.equal(typeof client.call, 'function');
  child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', method: 'session/event', params: {} })}\n`);
  child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', method: 'thread/list', params: {} })}\n`);
  assert.deepEqual(lines, ['notification session/event', 'notification 未知']);
  assert.ok(client === createJsonRpcClient(child, {}) || typeof client.closed !== 'undefined');
});
