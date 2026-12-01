/**
 * gemini-protocol-dispatch.mjs 自测：node --test test/
 * 全部用伪造的 agy 进程（假的 ACP 服务）与测试专用的假「桌面侧会话索引」，不启动真实的 Gemini 会话，不读任何真实文件。
 * 反复核对四件事：
 *  1. client-required 的真实默认路径（没有可信的桌面侧会话列表）必须在发送前阻断、连进程都不起——
 *     假索引只用来验证闸门逻辑（确认了才发），不代表本机 Gemini 已接通；
 *  2. 只读任务切不到只读（plan）模式就不发任务；
 *  3. 任务发出之前，每次异步等待之后被中止都能停下；发出之后取消 / 超时先发 session/cancel，再如实报告有没有确认；
 *  4. 任务说明只走协议（stdin），绝不进命令行参数；会话正文、服务端 stderr、协议报错原文绝不进结果与日志。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  ACP_PROTOCOL_VERSION, DESKTOP_INDEX_STATUS, PROTOCOL, chooseMode, choosePermissionOption, classifyError,
  createAcpClient, createGeminiAdapter,
} from '../gemini-protocol-dispatch.mjs';
import { DEPTH_ENV, DISPATCHED_ENV } from '../dispatch-trust.mjs';
import { BOARD_VISIBLE, CLIENT_REQUIRED, createDispatchRequest, dispatchWithAdapter } from '../native-dispatch.mjs';

/** 假的 agy：临时目录里一个可执行文件——静态检查只看它在不在、能不能执行，不会真的运行（进程一律由 fakeSpawn 伪造）。 */
const AGY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-gemini-agy-'));
const AGY = path.join(AGY_HOME, 'Contents', 'Helpers', 'agy');
fs.mkdirSync(path.dirname(AGY), { recursive: true });
fs.writeFileSync(AGY, '#!/bin/sh\nexit 0\n');
fs.chmodSync(AGY, 0o755);
after(() => fs.rmSync(AGY_HOME, { recursive: true, force: true }));
const SESSION = '3f2a9c1e-7b4d-4c8e-9a10-5d6e7f8a9b0c';
const SECRET = 'PROMPT-SECRET-BODY-7f3a';
const ACP_HELP = 'Usage: agy acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server\n  --stdio  Use stdio JSON-RPC transport';
const PLAN_AUTO = Object.freeze({ currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'auto', name: 'Auto' }] });
const PERMISSION = Object.freeze({ sessionId: SESSION, toolCall: { toolCallId: 'tc1', title: '写文件', kind: 'edit', status: 'pending' }, options: [{ optionId: 'a', name: '允许', kind: 'allow_once' }, { optionId: 'r', name: '拒绝', kind: 'reject_once' }] });
const TRUST = { primaryAgent: 'antigravity', dispatchedBy: null, dispatchDepth: 0, dispatched: false, entryAgent: null, planPath: null, problem: null };
/** 测试里把所有等待都压短：收尾 / 强杀 / 等模式 / 等取消确认都是几十毫秒。 */
const FAST = { closeTimeoutMs: 20, termTimeoutMs: 20, killTimeoutMs: 20, modeWaitMs: 60, modeConfirmMs: 40, cancelConfirmMs: 40 };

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
 * 假的 ACP 服务：initialize / session/new / set_model / set_mode / prompt / cancel 按脚本回应，并把收到的请求记下来。
 * initGate 是一个 Promise：它结束之前不回应 initialize（用来测「等 initialize 期间被中止」）。
 */
function acpServer({
  sessionId = SESSION, init = { protocolVersion: 1, agentCapabilities: { loadSession: true } }, initGate = null,
  newError = null, newResult = null,
  modes = PLAN_AUTO, modesAfterNew = false, modesAfterNewMs = 0,
  setModelError = null, setModeError = null, noModeUpdateOnSet = false,
  updates = [], permission = null, promptError = null, stopReason = 'end_turn',
  exitOnPrompt = false, hangOnPrompt = false, confirmCancel = true, cancelStopReason = 'cancelled',
  stderrText = null, ignoreStdinEnd = false, ignoreKill = false,
} = {}) {
  const child = fakeChild({ ignoreStdinEnd, ignoreKill });
  const server = { child, methods: [], received: [], prompts: [], permissionAnswers: [], modeUpdates: [], cancels: 0, currentModes: modes ? { ...modes } : null };
  const send = (obj) => { if (!child.exited) child.stdout.emit('data', `${JSON.stringify(obj)}\n`); };
  const modeUpdate = () => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: modes.currentModeId, availableModes: modes.availableModes } } });
  child.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method) server.methods.push(msg.method);
    if (msg.method === 'initialize') {
      const reply = () => send({ jsonrpc: '2.0', id: msg.id, result: init });
      if (initGate) initGate.then(reply, reply); else queueMicrotask(reply);
    } else if (msg.method === 'session/new') {
      server.received.push(msg);
      if (modes && !modesAfterNew) modeUpdate();
      if (modes && modesAfterNew) setTimeout(modeUpdate, modesAfterNewMs);
      queueMicrotask(() => {
        if (newError) send({ jsonrpc: '2.0', id: msg.id, error: newError });
        else send({ jsonrpc: '2.0', id: msg.id, result: newResult ?? { sessionId } });
      });
    } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
      server.received.push(msg);
      const error = msg.method === 'session/set_model' ? setModelError : setModeError;
      if (error) { send({ jsonrpc: '2.0', id: msg.id, error }); return; }
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (msg.method === 'session/set_mode' && !noModeUpdateOnSet) {
        server.modeUpdates.push(msg.params.modeId);
        server.currentModes = { ...server.currentModes, currentModeId: msg.params.modeId };
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: msg.params.modeId, availableModes: server.currentModes.availableModes } } });
      }
    } else if (msg.method === 'session/prompt') {
      server.prompts.push(msg);
      for (const update of updates) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update } });
      if (hangOnPrompt) { server.pendingPrompt = msg; return; }
      if (exitOnPrompt) { queueMicrotask(() => child.exit(1, null)); return; }
      const reply = () => { if (promptError) send({ jsonrpc: '2.0', id: msg.id, error: promptError }); else send({ jsonrpc: '2.0', id: msg.id, result: { stopReason } }); };
      if (permission) { server.pendingReply = reply; send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: permission }); }
      else queueMicrotask(reply);
    } else if (msg.method === 'session/cancel') {
      server.cancels += 1;
      if (confirmCancel && server.pendingPrompt && !server.promptAnswered) {
        server.promptAnswered = true;
        send({ jsonrpc: '2.0', id: server.pendingPrompt.id, result: { stopReason: cancelStopReason } });
      }
    } else if (msg.id === 9001) {
      // 这是客户端对我们权限请求的回答：记下来，然后这一轮才结束
      server.permissionAnswers.push(msg);
      queueMicrotask(() => server.pendingReply?.());
    }
  });
  if (stderrText) queueMicrotask(() => child.stderr.emit('data', stderrText));
  return server;
}

/**
 * 只允许两种命令：协议探测（acp --help）与 ACP 进程（acp --stdio）。
 * 适配器若起别的命令（会话列表、--print）直接抛错，让测试失败。
 */
function fakeSpawn(routes) {
  const calls = [];
  const impl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[0] === 'acp' && args[1] === '--help') return (routes.probe ?? (() => oneShot(ACP_HELP)))();
    if (args[0] === 'acp' && args[1] === '--stdio') return routes.acp().child;
    throw new Error(`适配器起了一个不该起的命令：${args.join(' ')}（任务说明不能进命令行参数；CLI 会话列表不能当桌面侧证据；没有 --print 退路）`);
  };
  impl.calls = calls;
  return impl;
}

const build = (routes, extra = {}) => createGeminiAdapter({ agy: AGY, spawnImpl: fakeSpawn(routes), env: {}, platform: 'darwin', log: () => {}, ...FAST, ...extra });
const request = (extra = {}) => createDispatchRequest({ primaryAgent: 'antigravity', targetAgent: 'gemini', taskType: 'implement', access: 'write', title: '修复登录', prompt: SECRET, workspace: '/tmp/board-ws', ...extra });
/** 测试专用的假「桌面侧会话索引」：真实接入不存在；这里只验证「它说确认了才发、说不在 / 说不准就不发」。 */
const fakeIndex = (state, source = 'fake-desktop-index') => {
  const calls = [];
  const index = async (arg) => { calls.push(arg); return { state, source }; };
  index.calls = calls;
  return index;
};
const kills = (server) => server.child.killSignals;

test('choosePermissionOption / chooseMode / classifyError：按访问级别答权限、挑执行模式；协议错误归到原因码', () => {
  assert.deepEqual(choosePermissionOption(PERMISSION, 'read-only'), { outcome: { outcome: 'selected', optionId: 'r' } }, '只读任务拒绝改动');
  assert.deepEqual(choosePermissionOption({ ...PERMISSION, toolCall: { kind: 'read' } }, 'read-only'), { outcome: { outcome: 'selected', optionId: 'a' } }, '只读任务放行读类工具');
  assert.deepEqual(choosePermissionOption(PERMISSION, 'write'), { outcome: { outcome: 'selected', optionId: 'a' } });
  assert.deepEqual(choosePermissionOption({ options: [] }, 'write'), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(choosePermissionOption({ options: [{ optionId: 'al', kind: 'allow_always' }] }, 'write'), { outcome: { outcome: 'selected', optionId: 'al' } }, '没有 allow_once 时用另一个允许项');
  assert.deepEqual([chooseMode([{ id: 'plan' }, { id: 'auto' }], 'read-only'), chooseMode([{ id: 'Plan Mode' }], 'read-only'), chooseMode([{ id: 'plan' }, { id: 'auto' }], 'write'), chooseMode([{ id: 'accept-edits' }], 'write'), chooseMode([], 'write'), chooseMode(null, 'read-only')], ['plan', 'plan mode', 'auto', 'accept-edits', null, null], '返回服务端自己的模式 ID（set_mode 要原样发回去）');
  assert.deepEqual([
    classifyError(new Error('等待 initialize 的响应超过 120 秒')),
    classifyError(Object.assign(new Error('Method not found'), { code: -32601 })),
    classifyError(new Error('Authentication required: run agy acp --login')),
    classifyError(new Error('Gemini 的 ACP 进程已退出')),
  ], ['timeout', 'protocol_unsupported', 'auth_unavailable', 'protocol_unsupported']);
});

test('capabilities：没有 Gemini.app / 不是 macOS / 没有执行权限 → cli_missing；acp 子命令不在 → protocol_unsupported；可用时如实写出「没有可信的桌面侧列表」', async () => {
  const probeCalls = [];
  const probeOk = () => { probeCalls.push(1); return oneShot(ACP_HELP, 0); };
  const ok = await build({ acp: acpServer, probe: probeOk }).capabilities();
  assert.deepEqual(ok, { available: true, protocol: PROTOCOL, sessionKind: 'conversation', probe: true, clientRequired: DESKTOP_INDEX_STATUS });
  assert.deepEqual([DESKTOP_INDEX_STATUS.supported, DESKTOP_INDEX_STATUS.reason], [false, 'desktop_index_unavailable']);
  assert.match(DESKTOP_INDEX_STATUS.detail, /agy conversations list 只是 CLI 自己的会话库，不能证明会话出现在 Gemini 客户端的列表里/);
  assert.match(DESKTOP_INDEX_STATUS.nextStep, /改由主 Agent 自己执行/);
  assert.equal(probeCalls.length, 1, '探测一次 acp --help');
  // 只有注入了桌面侧索引（测试 / 以后的接入）才说 client-required 支持
  const withIndex = await build({ acp: acpServer }, { desktopIndex: fakeIndex('unknown') }).capabilities();
  assert.deepEqual(withIndex.clientRequired, { supported: true, reason: 'desktop_index', detail: null, nextStep: null });
  const broken = await build({ acp: acpServer, probe: () => { throw Object.assign(new Error(`probe ${SECRET}`), { code: 'EACCES' }); } }).capabilities();
  assert.deepEqual([broken.available, broken.errorCode, broken.errorStage, broken.detail, broken.clientRequired], [false, 'protocol_unsupported', '能力探测', 'agy acp --help 起不来（EACCES）', undefined], '探测起不来：只报错误码，不带异常正文');

  const linux = await build({ acp: acpServer, probe: probeOk }, { platform: 'linux' }).capabilities();
  assert.deepEqual([linux.available, linux.errorCode, linux.errorStage, linux.clientRequired], [false, 'cli_missing', '能力探测', undefined]);
  assert.match(linux.detail, /macOS/);
  const none = await build({ acp: acpServer }, { agy: null }).capabilities();
  assert.deepEqual([none.available, none.errorCode], [false, 'cli_missing']);
  const missing = await build({ acp: acpServer }, { agy: '/fake/nowhere/agy' }).capabilities();
  assert.deepEqual([missing.available, missing.errorCode], [false, 'cli_missing']);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-gemini-acp-'));
  try {
    const agy = path.join(home, 'agy');
    fs.writeFileSync(agy, '#!/bin/sh\n');
    fs.chmodSync(agy, 0o644);
    const noExec = await build({ acp: acpServer, probe: probeOk }, { agy }).capabilities();
    assert.deepEqual([noExec.available, noExec.errorCode], [false, 'cli_missing'], '没有执行权限不算可用，也不去探测协议');
    assert.equal(probeCalls.length, 1);
    fs.chmodSync(agy, 0o755);
    const old = await build({ acp: acpServer, probe: () => oneShot('Usage of agy:\n', 0) }, { agy }).capabilities();
    assert.deepEqual([old.available, old.errorCode, old.errorStage], [false, 'protocol_unsupported', '能力探测']);
    assert.match(old.detail, /没有看到 ACP 的说明/);
    const crashed = await build({ acp: acpServer, probe: () => oneShot('boom', 7) }, { agy }).capabilities();
    assert.deepEqual([crashed.available, crashed.errorCode, crashed.detail], [false, 'protocol_unsupported', 'agy acp --help 的退出码是 7，输出里没有看到 ACP 的说明（这一版可能不带 ACP 服务）']);
    const ready = await build({ acp: acpServer, probe: probeOk }, { agy }).capabilities();
    assert.equal(ready.available, true);
    const dir = await build({ acp: acpServer, probe: probeOk }, { agy: home }).capabilities();
    assert.deepEqual([dir.available, dir.errorCode], [false, 'cli_missing'], '应用包 / 目录不算可执行的命令行入口');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('client-required 的真实默认路径：没有可信的桌面侧会话列表 → 发送前阻断，连 ACP 进程都不起；能力结果里写明原因，统一核心也在建会话前拦下', async () => {
  const spawn = fakeSpawn({ acp: acpServer });
  const logs = [];
  const req = request();
  const result = await build({ acp: acpServer }, { spawnImpl: spawn, log: (text) => logs.push(text) }).dispatch(req);
  assert.deepEqual(spawn.calls, [], '不起 ACP 进程、不跑任何命令（不查 CLI 会话列表来冒充证据）');
  assert.deepEqual(logs, []);
  assert.deepEqual([result.status, result.errorCode, result.errorStage, result.dispatched, result.taskSent, result.nativeSessionId, result.clientVisibility, result.pendingClientConfirmation, 'visibilitySource' in result], ['blocked', 'client_visibility_unconfirmed', '发送前校验', false, false, null, null, false, false]);
  assert.equal(result.errorMessage, `Gemini · 发送前校验：无法确认原生会话出现在目标客户端的列表里（${DESKTOP_INDEX_STATUS.detail}）。下一步：${DESKTOP_INDEX_STATUS.nextStep}`);
  assert.equal(result.nextStep, DESKTOP_INDEX_STATUS.nextStep);
  assert.deepEqual([result.dispatchId, result.targetAgent, result.workspace], [req.dispatchId, 'gemini', '/tmp/board-ws'], '结果绑定这一次派发');
  // 可见性没写、或写了不认识的值：失败即安全，按 client-required 对待——没有索引就阻断；有索引也必须先问它（不会当成看板可见直接发）
  for (const visibility of [undefined, 'confirmed', '']) {
    const noIndex = await build({ acp: acpServer }, { spawnImpl: fakeSpawn({ acp: acpServer }) }).dispatch({ ...req, visibility });
    assert.deepEqual([noIndex.status, noIndex.errorCode, noIndex.errorStage], ['blocked', 'client_visibility_unconfirmed', '发送前校验'], String(visibility));
    const unsure = acpServer();
    const index = fakeIndex('unknown');
    const asked = await build({ acp: () => unsure }, { spawnImpl: fakeSpawn({ acp: () => unsure }), desktopIndex: index }).dispatch({ ...req, visibility });
    assert.deepEqual([asked.status, asked.errorCode, index.calls.length, unsure.prompts.length], ['blocked', 'client_visibility_unconfirmed', 1, 0], String(visibility));
  }

  // 经统一核心：能力结果里 clientRequired.supported=false，核心在调用适配器的 dispatch 之前就拦下
  const server = acpServer();
  const adapter = build({ acp: () => server });
  const through = await dispatchWithAdapter(request(), { gemini: adapter }, { trust: TRUST });
  assert.deepEqual([through.status, through.errorCode, through.errorStage, through.dispatched, through.taskSent, through.nativeSessionId], ['blocked', 'client_visibility_unconfirmed', '能力探测', false, false, null]);
  assert.equal(through.errorMessage, `Gemini · 能力探测：无法确认原生会话出现在目标客户端的列表里（${DESKTOP_INDEX_STATUS.detail}）。下一步：${DESKTOP_INDEX_STATUS.nextStep}`);
  assert.deepEqual(server.methods, [], '适配器的 dispatch 没有被调用，ACP 进程没有起');
});

test('client-required 的闸门逻辑（测试专用的假桌面侧索引，不代表本机已接通）：索引确认了才发任务，结果 completed / confirmed 并写明依据；正文绝不进结果', async () => {
  const server = acpServer({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `assistant reply ${SECRET}` } }], permission: PERMISSION });
  const index = fakeIndex('confirmed');
  const spawn = fakeSpawn({ acp: () => server });
  const progress = [];
  const logs = [];
  const req = request();
  const result = await build({ acp: () => server }, { spawnImpl: spawn, desktopIndex: index, log: (text) => logs.push(text) }).dispatch(req, { onProgress: (row) => progress.push(row) });
  assert.deepEqual(spawn.calls.map((call) => call.args), [['acp', '--stdio']], '只有 ACP 进程，没有别的命令');
  assert.deepEqual([spawn.calls[0].cmd, spawn.calls[0].opts.cwd, spawn.calls[0].opts.stdio, spawn.calls[0].opts.env], [AGY, '/tmp/board-ws', ['pipe', 'pipe', 'ignore'], { [DISPATCHED_ENV]: 'antigravity', [DEPTH_ENV]: '1' }], '任务说明不在参数里；stderr 不透出；被派发的会话带上「已被派发」标记');
  assert.deepEqual(server.methods, ['initialize', 'session/new', 'session/set_mode', 'session/prompt'], '确认可见、切好模式之后才发 prompt');
  assert.equal(JSON.parse(server.child.writes[0]).params.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.deepEqual(server.received[0].params, { cwd: '/tmp/board-ws', mcpServers: [] });
  assert.deepEqual(server.received[1].params, { sessionId: SESSION, modeId: 'auto' }, '可写任务切到 auto');
  assert.deepEqual(server.prompts[0].params, { sessionId: SESSION, prompt: [{ type: 'text', text: SECRET }] }, '任务说明只走协议（stdin）');
  assert.deepEqual(server.permissionAnswers, [{ jsonrpc: '2.0', id: 9001, result: { outcome: { outcome: 'selected', optionId: 'a' } } }]);
  assert.deepEqual(index.calls, [{ nativeSessionId: SESSION, workspace: '/tmp/board-ws' }], '索引只拿到会话 ID 与工作区，拿不到任务说明');
  assert.deepEqual([result.status, result.dispatched, result.taskSent, result.nativeSessionId, result.nativeSessionKind, result.clientVisibility, result.visibilitySource, result.pendingClientConfirmation, result.protocol, result.errorCode], ['completed', true, true, SESSION, 'conversation', 'confirmed', 'desktop-index:fake-desktop-index', false, PROTOCOL, undefined]);
  assert.deepEqual([result.dispatchId, result.targetAgent, result.workspace, result.model], [req.dispatchId, 'gemini', '/tmp/board-ws', undefined]);
  assert.deepEqual(progress.map((row) => [row.status, row.clientVisibility, row.visibilitySource, row.dispatchId, row.taskSent]), [['created', 'confirmed', 'desktop-index:fake-desktop-index', req.dispatchId, false], ['running', 'confirmed', 'desktop-index:fake-desktop-index', req.dispatchId, true]]);
  const text = JSON.stringify([result, progress, logs, spawn.calls]);
  for (const leak of [SECRET, 'assistant reply', '写文件']) assert.equal(text.includes(leak), false, leak);
  assert.equal(server.child.exited, true);
  assert.deepEqual(kills(server), [], '正常结束靠关 stdin，不用杀');

  // 已在被派发的会话里再派发（统一核心拦得住；适配器自己也被要求把深度 +1 写进子进程环境）
  const nested = acpServer();
  const nestedSpawn = fakeSpawn({ acp: () => nested });
  await build({ acp: () => nested }, { spawnImpl: nestedSpawn, desktopIndex: fakeIndex('confirmed'), env: { [DISPATCHED_ENV]: 'codex', [DEPTH_ENV]: '1' } }).dispatch(request());
  assert.deepEqual(nestedSpawn.calls[0].opts.env, { [DISPATCHED_ENV]: 'antigravity', [DEPTH_ENV]: '2' });
});

test('client-required：索引说会话不在桌面列表里 → blocked / conversation_not_persisted；说不准或自己出错 → blocked / client_visibility_unconfirmed（待人工确认）；都不发任务', async () => {
  for (const [state, code, pending, hint] of [['absent', 'conversation_not_persisted', false, /里没有它/], ['unknown', 'client_visibility_unconfirmed', true, /给不出结论/]]) {
    const server = acpServer();
    const spawn = fakeSpawn({ acp: () => server });
    const result = await build({ acp: () => server }, { spawnImpl: spawn, desktopIndex: fakeIndex(state) }).dispatch(request());
    assert.deepEqual([result.status, result.errorCode, result.errorStage, result.dispatched, result.taskSent, result.pendingClientConfirmation, result.nativeSessionId, result.nativeSessionKind, result.clientVisibility, 'visibilitySource' in result], ['blocked', code, '发送前校验', false, false, pending, SESSION, 'conversation', 'unconfirmed', false], state);
    assert.match(result.errorMessage, new RegExp(`会话 ${SESSION} 已创建，但桌面侧会话列表（fake-desktop-index）`));
    assert.match(result.errorMessage, hint);
    assert.match(result.nextStep, /打开 Gemini 客户端查看会话|当前版本不满足 client-required，任务没有发出/);
    assert.deepEqual(server.prompts, [], state);
    assert.equal(server.child.exited, true, `${state}：阻断之后进程照样关掉`);
    assert.deepEqual(kills(server), []);
  }
  // 索引自己出错：说不准；异常正文不进结果
  const broken = acpServer();
  const spawn = fakeSpawn({ acp: () => broken });
  const result = await build({ acp: () => broken }, { spawnImpl: spawn, desktopIndex: async () => { throw new Error(`index crashed ${SECRET}`); } }).dispatch(request());
  assert.deepEqual([result.status, result.errorCode, result.pendingClientConfirmation, result.nativeSessionId], ['blocked', 'client_visibility_unconfirmed', true, SESSION]);
  assert.equal(result.errorMessage, `Gemini · 发送前校验：无法确认原生会话出现在目标客户端的列表里（会话 ${SESSION} 已创建，但桌面侧会话列表（未命名）给不出结论）。下一步：打开 Gemini 客户端查看会话 ${SESSION} 是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替`);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.deepEqual(broken.prompts, []);
});

test('只读任务：切不到只读（plan）模式就不发任务——没有模式、没有 plan 选项、切换被拒、切换后没确认，都 blocked；确认切到了才发，且改动类工具一律拒绝', async () => {
  const cases = [
    [{ modes: null }, /没有报出可用的执行模式/],
    [{ modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }] } }, /没有 plan \/ 只读模式/],
    [{ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }] }, setModeError: { code: -32000, message: `nope ${SECRET}` } }, /切换到只读模式被拒绝（错误码 -32000）/],
    [{ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }] }, noModeUpdateOnSet: true }, /没有收到只读模式已生效的确认/],
  ];
  for (const [options, detail] of cases) {
    const server = acpServer(options);
    const spawn = fakeSpawn({ acp: () => server });
    const result = await build({ acp: () => server }, { spawnImpl: spawn, desktopIndex: fakeIndex('confirmed') }).dispatch(request({ access: 'read-only' }));
    assert.deepEqual([result.status, result.errorCode, result.errorStage, result.dispatched, result.taskSent], ['blocked', 'protocol_unsupported', '设置执行模式', false, false], JSON.stringify(options));
    assert.match(result.errorMessage, detail);
    assert.equal(result.nextStep, '把任务明确标成 access: write（授权写入）后重试，或改由主 Agent 自己以只读方式完成');
    assert.equal(JSON.stringify(result).includes(SECRET), false, JSON.stringify(options));
    assert.deepEqual(server.prompts, [], JSON.stringify(options));
    assert.equal(server.child.exited, true);
    // 没切到只读模式：不去问桌面侧索引（反正也不会发）
    assert.deepEqual(server.methods.includes('session/new'), true);
  }
  // 确认切到 plan 之后才发；只读任务遇到改动类工具拒绝、读类工具放行；看板可见模式不需要索引，但只读照样强制
  const edit = acpServer({ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, permission: PERMISSION });
  const read = acpServer({ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, permission: { ...PERMISSION, toolCall: { toolCallId: 'tc2', title: '读文件', kind: 'read', status: 'pending' } } });
  for (const [server, answer] of [[edit, 'r'], [read, 'a']]) {
    const index = fakeIndex('absent');
    const result = await build({ acp: () => server }, { desktopIndex: index, modeConfirmMs: 200 }).dispatch(request({ access: 'read-only', visibility: BOARD_VISIBLE }));
    assert.deepEqual([result.status, result.clientVisibility, 'visibilitySource' in result], ['completed', 'unconfirmed', false]);
    assert.deepEqual(server.modeUpdates, ['plan'], '先切到 plan，收到生效确认，再发任务');
    assert.deepEqual(server.methods.slice(0, 4), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
    assert.deepEqual(server.permissionAnswers.map((msg) => msg.result.outcome.optionId), [answer]);
    assert.deepEqual(index.calls, [], '看板可见模式不查桌面侧索引');
  }
  // 当前已经是 plan：不用再切
  const already = acpServer({ permission: PERMISSION });
  await build({ acp: () => already }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request({ access: 'read-only' }));
  assert.deepEqual(already.modeUpdates, []);
  assert.deepEqual(already.permissionAnswers.map((msg) => msg.result.outcome.optionId), ['r']);
  // 模式是 session/new 应答之后才报出来的：等一等再判断，照样强制
  const late = acpServer({ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, modesAfterNew: true, modesAfterNewMs: 20 });
  const lateResult = await build({ acp: () => late }, { modeWaitMs: 400 }).dispatch(request({ access: 'read-only', visibility: BOARD_VISIBLE }));
  assert.deepEqual([lateResult.status, late.modeUpdates], ['completed', ['plan']]);
  // 可写任务：切不到 auto 不阻断（默认模式下照常执行，改动由权限应答放行）
  const noModes = acpServer({ modes: null });
  const write = await build({ acp: () => noModes }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.deepEqual([write.status, write.taskSent, write.clientVisibility], ['completed', true, 'unconfirmed']);
  assert.deepEqual(noModes.permissionAnswers, []);
});

test('board-visible（可写）：不等桌面侧确认，建会话、切 auto、发任务，如实报告 unconfirmed；不查 CLI 会话列表', async () => {
  const server = acpServer({ modes: { currentModeId: 'plan', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, permission: PERMISSION, stopReason: 'max_tokens' });
  const spawn = fakeSpawn({ acp: () => server });
  const result = await build({ acp: () => server }, { spawnImpl: spawn }).dispatch(request({ visibility: BOARD_VISIBLE, model: 'gemini-4-hydrogen-high', effort: 'high' }));
  assert.deepEqual(spawn.calls.map((call) => call.args), [['acp', '--stdio']], '没有 conversations list、没有 --print');
  assert.deepEqual(server.methods, ['initialize', 'session/new', 'session/set_mode', 'session/set_model', 'session/prompt']);
  assert.deepEqual(server.received[1].params, { sessionId: SESSION, modeId: 'auto' }, '可写任务尽力切到 auto');
  assert.deepEqual(server.received[2].params, { sessionId: SESSION, modelId: 'gemini-4-hydrogen-high' });
  assert.deepEqual([result.status, result.dispatched, result.taskSent, result.clientVisibility, 'visibilitySource' in result, result.nativeSessionId, result.protocol, result.pendingClientConfirmation], ['completed', true, true, 'unconfirmed', false, SESSION, PROTOCOL, false]);
  assert.deepEqual([result.model, result.effort, result.detail], ['gemini-4-hydrogen-high', 'high', 'ACP 没有指定推理强度的方法，high 没有生效；这一轮的结束原因：max_tokens']);
  // 经统一核心：看板可见模式放行，结果照实 unconfirmed
  const through = await dispatchWithAdapter(request({ visibility: BOARD_VISIBLE }), { gemini: build({ acp: () => acpServer() }) }, { trust: TRUST });
  assert.deepEqual([through.status, through.clientVisibility, through.taskSent], ['completed', 'unconfirmed', true]);
});

test('鉴权失败 / 协议版本缺失 / 会话 ID 缺失 / 模型指定不了 / 进程起不来：都在发送前拦下，原因码各不相同，说明里只有受控文字', async () => {
  const noAuth = acpServer({ newError: { code: -32000, message: `Authentication required: Bearer ${SECRET}` } });
  const auth = await build({ acp: () => noAuth }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([auth.status, auth.errorCode, auth.errorStage, auth.dispatched, auth.taskSent, auth.nativeSessionId], ['blocked', 'auth_unavailable', '建立会话', false, false, null]);
  assert.equal(auth.errorMessage, 'Gemini · 建立会话：目标端未登录或认证不可用（Gemini 要求先登录：ACP 返回错误码 -32000）。下一步：在目标客户端里登录后重试');
  assert.equal(noAuth.received.length, 1);

  const noVersion = acpServer({ init: { agentCapabilities: {}, [SECRET]: 1 } });
  const version = await build({ acp: () => noVersion }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([version.status, version.errorCode, version.errorStage, version.nativeSessionId], ['blocked', 'protocol_unsupported', '能力探测', null]);
  assert.equal(version.errorMessage, 'Gemini · 能力探测：目标端的原生会话协议不可用（initialize 的响应里没有协议版本：这不是 ACP 服务）。下一步：把这一端升级到最新版本后重试；仍不行就改由主 Agent 自己执行，不要改用普通 CLI 代替');
  assert.deepEqual(noVersion.methods, ['initialize'], 'initialize 都不对：不再往下建会话');

  const noId = acpServer({ newResult: { session: { id: SECRET } } });
  const id = await build({ acp: () => noId }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([id.status, id.errorCode, id.errorStage, id.nativeSessionId], ['blocked', 'protocol_unsupported', '建立会话', null]);
  assert.equal(id.errorMessage, 'Gemini · 建立会话：目标端的原生会话协议不可用（session/new 没有返回会话 ID）。下一步：把这一端升级到最新版本后重试；仍不行就改由主 Agent 自己执行，不要改用普通 CLI 代替');
  assert.equal(id.errorMessage.includes(SECRET), false, '响应原文不进结果');

  const weirdId = acpServer({ newResult: { sessionId: `x y\n${SECRET}` } });
  const weird = await build({ acp: () => weirdId }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([weird.status, weird.errorCode], ['blocked', 'protocol_unsupported'], '会话 ID 里有换行 / 空格：不能当作会话 ID 放进说明里');

  const noModel = acpServer({ setModelError: { code: -32601, message: `Method not found ${SECRET}` } });
  const model = await build({ acp: () => noModel }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request({ model: 'gemini-4-hydrogen-high' }));
  assert.deepEqual([model.status, model.errorCode, model.errorStage, model.dispatched, model.taskSent, model.model, model.nativeSessionId], ['blocked', 'model_unavailable', '设置模型', false, false, 'gemini-4-hydrogen-high', SESSION]);
  assert.equal(model.errorMessage, 'Gemini · 设置模型：指定的模型在目标端不可选（Gemini 的 ACP 服务不支持 session/set_model（错误码 -32601），不能给这个会话指定模型；把模型留空即用 Gemini 的默认模型）。下一步：把模型留空（用 Gemini 的默认模型）后重试，或改由主 Agent 自己执行');
  assert.equal(model.errorMessage.includes(SECRET), false);
  assert.deepEqual(noModel.prompts, []);

  const badModel = acpServer({ setModelError: { code: -32000, message: `unknown model ${SECRET}` } });
  const rejected = await build({ acp: () => badModel }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request({ model: 'gemini-9-nope' }));
  assert.deepEqual([rejected.status, rejected.errorCode], ['blocked', 'model_unavailable']);
  assert.equal(rejected.errorMessage, 'Gemini · 设置模型：指定的模型在目标端不可选（Gemini 没有接受模型 gemini-9-nope（ACP 返回错误码 -32000））。下一步：在看板「记忆配置 → 3. 模型与分工」里换一个该端可用的模型后重试');
  assert.equal(rejected.errorMessage.includes(SECRET), false);

  const failing = build({ acp: acpServer }, { spawnImpl: () => { throw Object.assign(new Error(`spawn ${AGY} ${SECRET}`), { code: 'EACCES' }); }, desktopIndex: fakeIndex('confirmed') });
  const spawnError = await failing.dispatch(request({ visibility: BOARD_VISIBLE }));
  assert.deepEqual([spawnError.status, spawnError.errorCode, spawnError.errorStage, spawnError.taskSent], ['blocked', 'cli_missing', '启动协议进程', false]);
  assert.equal(spawnError.errorMessage, 'Gemini · 启动协议进程：目标 Agent 的命令行或应用包不存在（无法启动 Gemini 的 ACP 进程：EACCES）。下一步：安装或定位这一端的命令行 / 应用包（见看板「记忆配置 → 1. 环境扫描」各端卡片下方的提示）后重试');
});

test('任务发出后的失败只报错不退回：这一轮出错（原文不外泄）/ 鉴权 / 进程中途退出 / 超时（有确认与没确认）/ 被调用方中止（同上）/ 这一轮被取消', async () => {
  const errored = acpServer({ promptError: { code: -32000, message: `model overloaded; prompt=${SECRET}` } });
  const errorResult = await build({ acp: () => errored }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([errorResult.status, errorResult.errorCode, errorResult.errorStage, errorResult.dispatched, errorResult.taskSent, errorResult.clientVisibility, errorResult.pendingClientConfirmation], ['failed', 'dispatch_failed', '等待结果', true, true, 'confirmed', false]);
  assert.equal(errorResult.errorMessage, 'Gemini · 等待结果：任务发送或执行失败（Gemini 没有完成这一轮：ACP 返回了错误，错误码 -32000）。下一步：打开目标客户端查看这一会话的错误后重试');
  assert.equal(JSON.stringify(errorResult).includes(SECRET), false);
  assert.deepEqual(kills(errored), []);

  const authError = acpServer({ promptError: { code: -32000, message: 'Unauthorized: token expired' } });
  const authResult = await build({ acp: () => authError }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([authResult.status, authResult.errorCode, authResult.errorMessage], ['failed', 'auth_unavailable', 'Gemini · 等待结果：目标端未登录或认证不可用（Gemini 要求先登录：ACP 返回错误码 -32000）。下一步：在目标客户端里登录后重试']);

  const exited = acpServer({ exitOnPrompt: true });
  const exitResult = await build({ acp: () => exited }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([exitResult.status, exitResult.errorCode, exitResult.errorStage, exitResult.taskSent], ['failed', 'dispatch_failed', '等待结果', true]);
  assert.equal(exitResult.errorMessage, 'Gemini · 等待结果：任务发送或执行失败（Gemini 的 ACP 进程在任务完成前退出了（退出码 1））。下一步：打开目标客户端查看这一会话的错误后重试');

  const cancelled = acpServer({ stopReason: 'cancelled' });
  const cancelResult = await build({ acp: () => cancelled }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([cancelResult.status, cancelResult.errorCode, cancelResult.taskSent, cancelled.cancels], ['failed', 'dispatch_failed', true, 0]);
  assert.equal(cancelResult.errorMessage, 'Gemini · 等待结果：任务发送或执行失败（这一轮在 Gemini 里被取消，任务没有跑完）。下一步：打开目标客户端查看这一会话的错误后重试');

  // 超时：先发 session/cancel，再等确认——确认了才说「已停止」
  const confirmed = acpServer({ hangOnPrompt: true });
  const timeoutOk = await build({ acp: () => confirmed }, { desktopIndex: fakeIndex('confirmed'), turnTimeoutMs: 15 }).dispatch(request());
  assert.deepEqual([timeoutOk.status, timeoutOk.errorCode, timeoutOk.errorStage, timeoutOk.dispatched, timeoutOk.taskSent, confirmed.cancels, timeoutOk.nativeSessionId], ['failed', 'timeout', '等待结果', true, true, 1, SESSION]);
  assert.equal(timeoutOk.errorMessage, `Gemini · 等待结果：等待目标端响应超时（等待这一轮结束超过了 15 毫秒：已发出取消请求，并确认这一轮已停止）。下一步：打开 Gemini 客户端查看会话 ${SESSION} 是否还在跑，需要的话在里面续跑或手动停止`);
  assert.equal(confirmed.child.exited, true);
  assert.deepEqual(kills(confirmed), []);

  // 没确认：如实说「可能还在跑」，不写「已取消」；取消确实发出去了，进程照样有界收尾
  const unconfirmed = acpServer({ hangOnPrompt: true, confirmCancel: false, ignoreStdinEnd: true });
  const timeoutBlind = await build({ acp: () => unconfirmed }, { desktopIndex: fakeIndex('confirmed'), turnTimeoutMs: 15 }).dispatch(request());
  assert.deepEqual([timeoutBlind.status, timeoutBlind.errorCode, timeoutBlind.taskSent, unconfirmed.cancels, unconfirmed.child.exited], ['failed', 'timeout', true, 1, true]);
  assert.match(timeoutBlind.errorMessage, /等待这一轮结束超过了 15 毫秒：已发出取消请求，但 Gemini 在 40 毫秒内没有确认这一轮停下，它可能还在跑/);
  assert.equal(timeoutBlind.errorMessage.includes('已停止'), false);
  assert.deepEqual(kills(unconfirmed), ['SIGTERM']);

  // 被调用方中止：同样先发 session/cancel 再核实
  for (const confirmCancel of [true, false]) {
    const controller = new AbortController();
    const abortable = acpServer({ hangOnPrompt: true, confirmCancel });
    const pending = build({ acp: () => abortable }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request(), { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const aborted = await pending;
    assert.deepEqual([aborted.status, aborted.errorCode, aborted.errorStage, aborted.dispatched, aborted.taskSent, abortable.cancels, abortable.child.exited], ['failed', 'cancelled', '等待结果', true, true, 1, true], '中止：向 Gemini 发 session/cancel');
    assert.equal(aborted.errorMessage, confirmCancel
      ? `Gemini · 等待结果：这次派发被调用方中止（已发出取消请求，并确认这一轮已停止）。下一步：打开 Gemini 客户端查看会话 ${SESSION} 是否还在跑，需要的话在里面续跑或手动停止`
      : `Gemini · 等待结果：这次派发被调用方中止（已发出取消请求，但 Gemini 在 40 毫秒内没有确认这一轮停下，它可能还在跑）。下一步：打开 Gemini 客户端查看会话 ${SESSION} 是否还在跑，需要的话在里面续跑或手动停止`);
  }
});

test('任务发出之前的每次异步等待之后都响应取消：等 initialize、等模式、等桌面侧索引期间被中止 → blocked / cancelled，任务没有发出、不发 session/cancel、进程照样关掉', async () => {
  const run = async (serverOptions, extra, when) => {
    const controller = new AbortController();
    const server = acpServer(serverOptions);
    const pending = build({ acp: () => server }, { desktopIndex: fakeIndex('confirmed'), ...extra }).dispatch(request(), { signal: controller.signal });
    await when(controller);
    const result = await pending;
    assert.deepEqual([result.status, result.errorCode, result.errorStage, result.dispatched, result.taskSent, server.cancels], ['blocked', 'cancelled', '发送前校验', false, false, 0]);
    assert.equal(result.errorMessage, 'Gemini · 发送前校验：这次派发被调用方中止（这次派发在任务发出之前被调用方中止，没有向 Gemini 发任何任务）。下一步：任务没有发出，不用善后；需要的话重新发起');
    assert.deepEqual(server.prompts, []);
    assert.equal(server.child.exited, true, '中止后进程照样关掉');
    assert.deepEqual(kills(server), []);
    return { server, result };
  };
  // 等 initialize 期间：initialize 还没回来就中止，不再往下建会话
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const duringInit = await run({ initGate: gate }, {}, async (controller) => { await new Promise((resolve) => setTimeout(resolve, 10)); controller.abort(); });
  assert.deepEqual(duringInit.server.methods, ['initialize']);
  assert.equal(duringInit.result.nativeSessionId, null);
  release();
  // 等执行模式期间
  const duringModes = await run({ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }] }, modesAfterNew: true, modesAfterNewMs: 100 }, { modeWaitMs: 500 }, async (controller) => { await new Promise((resolve) => setTimeout(resolve, 10)); controller.abort(); });
  assert.deepEqual(duringModes.server.methods, ['initialize', 'session/new']);
  // 等桌面侧索引期间：会话已建，ID 留在结果里方便人工核对
  release = null;
  const indexGate = new Promise((resolve) => { release = resolve; });
  const duringIndex = await run({}, { desktopIndex: async () => { await indexGate; return { state: 'confirmed', source: 'slow-index' }; } }, async (controller) => { await new Promise((resolve) => setTimeout(resolve, 10)); controller.abort(); });
  assert.deepEqual([duringIndex.server.methods, duringIndex.result.nativeSessionId, duringIndex.result.nativeSessionKind, duringIndex.result.pendingClientConfirmation], [['initialize', 'session/new', 'session/set_mode'], SESSION, 'conversation', false]);
  release();
  // 开始之前就已经中止：连进程都不起
  const pre = new AbortController();
  pre.abort();
  const server = acpServer();
  const spawn = fakeSpawn({ acp: () => server });
  const early = await build({ acp: () => server }, { spawnImpl: spawn, desktopIndex: fakeIndex('confirmed') }).dispatch(request(), { signal: pre.signal });
  assert.deepEqual([early.status, early.errorCode, early.taskSent, spawn.calls.length], ['blocked', 'cancelled', false, 0]);
});

test('进程有界收尾：关 stdin 不退就 SIGTERM，再不退就 SIGKILL，仍不退就在结果里说明；失败路径同样收尾，不留没人看管的后台进程', async () => {
  const stubborn = acpServer({ ignoreStdinEnd: true });
  const term = await build({ acp: () => stubborn }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([term.status, kills(stubborn), stubborn.child.exited, term.detail], ['completed', ['SIGTERM'], true, undefined], '关 stdin 没退：发 SIGTERM；退了就不用说明');
  const immortal = acpServer({ ignoreStdinEnd: true, ignoreKill: true });
  const stuck = await build({ acp: () => immortal }, { desktopIndex: fakeIndex('confirmed') }).dispatch(request());
  assert.deepEqual([stuck.status, kills(immortal), immortal.child.exited], ['completed', ['SIGTERM', 'SIGKILL'], false]);
  assert.equal(stuck.detail, 'Gemini 的 ACP 进程在强制结束后仍没有退出，请在活动监视器里核对 agy 进程');
  // 阻断 / 失败路径上的收尾也一样有界
  const hung = acpServer({ hangOnPrompt: true, confirmCancel: false, ignoreStdinEnd: true, ignoreKill: true });
  const result = await build({ acp: () => hung }, { desktopIndex: fakeIndex('confirmed'), turnTimeoutMs: 15 }).dispatch(request());
  assert.deepEqual([result.status, kills(hung), hung.child.exited], ['failed', ['SIGTERM', 'SIGKILL'], false]);
  assert.match(result.errorMessage, /已发出取消请求，但 Gemini 在 40 毫秒内没有确认这一轮停下，它可能还在跑（另外：Gemini 的 ACP 进程在强制结束后仍没有退出，请在活动监视器里核对 agy 进程）/);
});

test('ACP 进程的标准错误不透出（stdio 用 ignore）：服务端往 stderr 写的东西、会话正文都不进结果也不进日志', async () => {
  const server = acpServer({ stderrText: `fatal: token=${SECRET}\n`, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: SECRET } }] });
  const logs = [];
  const spawn = fakeSpawn({ acp: () => server });
  const result = await build({ acp: () => server }, { spawnImpl: spawn, desktopIndex: fakeIndex('confirmed'), log: (text) => logs.push(text) }).dispatch(request());
  assert.deepEqual(spawn.calls[0].opts.stdio, ['pipe', 'pipe', 'ignore']);
  assert.deepEqual([result.status, JSON.stringify([result, logs, spawn.calls]).includes(SECRET), logs], ['completed', false, []]);
  assert.equal(server.child.listenerCount('data'), 0, '没人去读 stderr');
});

test('status：只读核对某个会话在不在桌面侧列表里；没有桌面侧索引时如实为 null 并说明原因', async () => {
  const blind = await build({ acp: acpServer }).status({ nativeSessionId: SESSION });
  assert.deepEqual(blind, { nativeSessionId: SESSION, inDesktopList: null, desktopIndex: DESKTOP_INDEX_STATUS, checkedAt: blind.checkedAt });
  assert.equal((await build({ acp: acpServer }).status()).inDesktopList, null);
  const index = fakeIndex('confirmed');
  const seen = await build({ acp: acpServer }, { desktopIndex: index }).status({ nativeSessionId: SESSION });
  assert.deepEqual([seen.inDesktopList, seen.desktopIndex, index.calls], [true, { supported: true, reason: 'desktop_index', detail: null, nextStep: null }, [{ nativeSessionId: SESSION, workspace: null }]]);
  assert.equal((await build({ acp: acpServer }, { desktopIndex: fakeIndex('absent') }).status({ nativeSessionId: SESSION })).inDesktopList, false);
  assert.equal((await build({ acp: acpServer }, { desktopIndex: async () => { throw new Error('boom'); } }).status({ nativeSessionId: SESSION })).inDesktopList, null);
});

test('createAcpClient：进程退出时等着的请求立即失败；服务端反向请求不处理时回「不支持」；服务端报错带着错误码', async () => {
  const child = fakeChild();
  const replies = [];
  child.on('line', (line) => replies.push(JSON.parse(line)));
  const client = createAcpClient(child, { log: () => {} });
  const pending = client.call('session/new', { cwd: '/x', mcpServers: [] });
  client.notify('session/cancel', { sessionId: 's' });
  child.exit(0, null);
  await assert.rejects(pending, /ACP 进程已退出/);
  client.notify('session/cancel', { sessionId: 's' });
  assert.equal(child.writes.length, 2, '进程退出之后不再往 stdin 写');
  assert.deepEqual(replies.map((msg) => [msg.jsonrpc, msg.method]), [['2.0', 'session/new'], ['2.0', 'session/cancel']]);

  const asking = fakeChild();
  const answers = [];
  let promptId = null;
  asking.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'session/prompt') {
      promptId = msg.id;
      asking.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { options: [{ optionId: 'a', kind: 'allow_once' }] } })}\n`);
    } else if (msg.id === 77) {
      // 收到客户端对权限请求的回答之后，这一轮才以错误结束
      answers.push(msg);
      asking.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: promptId, error: { code: -32000, message: 'boom' } })}\n`);
    }
  });
  const answering = createAcpClient(asking, { log: () => {}, onRequest: () => ({ outcome: { outcome: 'selected', optionId: 'a' } }) });
  await assert.rejects(answering.call('session/prompt', { sessionId: 's', prompt: [] }), (err) => err.code === -32000 && err.method === 'session/prompt' && err.message === 'boom');
  assert.deepEqual(answers, [{ jsonrpc: '2.0', id: 77, result: { outcome: { outcome: 'selected', optionId: 'a' } } }]);

  // 没给 onRequest：反向请求回 -32601，也不占用正常请求
  const refusing = fakeChild();
  const refusedReplies = [];
  refusing.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') refusing.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'fs/read_text_file', params: {} })}\n`);
    else refusedReplies.push(msg);
  });
  const refusingClient = createAcpClient(refusing, { log: () => {} });
  const marker = Symbol('timeout');
  assert.equal(await Promise.race([refusingClient.call('initialize', {}).catch((err) => err), new Promise((resolve) => setTimeout(() => resolve(marker), 20))]), marker, '不处理的反向请求不占用正常请求');
  assert.deepEqual(refusedReplies, [{ jsonrpc: '2.0', id: 5, error: { code: -32601, message: 'agent-board gemini adapter: this client request is not supported' } }]);
  // 让进程退出：等着的 initialize 立即失败，它那 120 秒的上限计时器随之清掉，不拖住测试进程
  const waiting = refusingClient.call('initialize', {});
  refusing.exit(0, null);
  await assert.rejects(waiting, /ACP 进程已退出/);
  await assert.rejects(refusingClient.call('initialize', {}), /ACP 进程已经退出/, '退出之后不再发请求');
});
