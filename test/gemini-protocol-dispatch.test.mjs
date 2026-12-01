/**
 * gemini-protocol-dispatch.mjs 自测：node --test test/
 * 全部用伪造的 agy 进程（假的 ACP 服务），不启动真实的 Gemini 会话，不读任何真实文件。
 * 反复核对五件事：
 *  1. client-required 的真实默认路径（Gemini 没有可信的桌面侧会话列表）必须在发送前阻断、连进程都不起，
 *     适配器没有任何「注入桌面索引」的旁路——协议流程只在显式 board-visible 下走到；
 *  2. 只读任务切不到只读（plan）模式就不发任务；
 *  3. 任务发出之前，每次异步等待之后被中止都能停下；发出之后取消 / 超时先发 session/cancel，再只认明确的终止确认；
 *  4. 任务说明只走协议（stdin），绝不进命令行参数；会话正文、服务端 stderr、协议报错原文绝不进结果与日志；
 *  5. 共用的 JSON-RPC 底座：服务端反向请求与我们的请求 id 是两个域、stdin 写不进去有界失败、诊断只记预定义类别。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  ACP_METHODS, ACP_PROTOCOL_VERSION, DESKTOP_INDEX_STATUS, PROTOCOL, TERMINAL_STOP_REASONS, chooseMode, choosePermissionOption, classifyError,
  createAcpClient, createGeminiAdapter,
} from '../gemini-protocol-dispatch.mjs';
import { DIAGNOSTICS, METHOD_NOT_FOUND, TRANSPORT_ERROR, createJsonRpcClient, protocolError } from '../protocol-client.mjs';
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
const TRUST = { primaryAgent: 'antigravity', dispatchedBy: null, dispatchDepth: 0, dispatched: false, entryAgent: 'antigravity', planPath: null, problem: null };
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
  updates = [], permission = null, promptError = null, promptResult = null, stopReason = 'end_turn',
  exitOnPrompt = false, hangOnPrompt = false, confirmCancel = true, cancelStopReason = 'cancelled', cancelError = null, cancelResult = null,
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
      const reply = () => { if (promptError) send({ jsonrpc: '2.0', id: msg.id, error: promptError }); else send({ jsonrpc: '2.0', id: msg.id, result: promptResult ?? { stopReason } }); };
      if (permission) { server.pendingReply = reply; send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: permission }); }
      else queueMicrotask(reply);
    } else if (msg.method === 'session/cancel') {
      server.cancels += 1;
      if (confirmCancel && server.pendingPrompt && !server.promptAnswered) {
        server.promptAnswered = true;
        if (cancelError) send({ jsonrpc: '2.0', id: server.pendingPrompt.id, error: cancelError });
        else send({ jsonrpc: '2.0', id: server.pendingPrompt.id, result: cancelResult ?? { stopReason: cancelStopReason } });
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
/** 协议流程只在显式看板可见模式下走得到：Gemini 没有可信的桌面侧会话列表，client-required 一律阻断。 */
const visible = (extra = {}) => request({ visibility: BOARD_VISIBLE, ...extra });
const kills = (server) => server.child.killSignals;
const NO_TERMINAL = /任务已发出，但 Gemini 的应答里没有 ACP 规定的终止原因（stopReason），拿不到明确的终止结果/;

test('choosePermissionOption / chooseMode / classifyError：按访问级别答权限、挑执行模式；协议错误归到原因码', () => {
  assert.deepEqual(choosePermissionOption(PERMISSION, 'read-only'), { outcome: { outcome: 'selected', optionId: 'r' } }, '只读任务拒绝改动');
  assert.deepEqual(choosePermissionOption({ ...PERMISSION, toolCall: { kind: 'read' } }, 'read-only'), { outcome: { outcome: 'selected', optionId: 'a' } }, '只读任务放行读类工具');
  assert.deepEqual(choosePermissionOption(PERMISSION, 'write'), { outcome: { outcome: 'selected', optionId: 'a' } });
  assert.deepEqual(choosePermissionOption({ options: [] }, 'write'), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(choosePermissionOption({ options: [{ optionId: 'al', kind: 'allow_always' }] }, 'write'), { outcome: { outcome: 'selected', optionId: 'al' } }, '没有 allow_once 时用另一个允许项');
  assert.deepEqual([chooseMode([{ id: 'plan' }, { id: 'auto' }], 'read-only'), chooseMode([{ id: 'Plan Mode' }], 'read-only'), chooseMode([{ id: 'plan' }, { id: 'auto' }], 'write'), chooseMode([{ id: 'accept-edits' }], 'write'), chooseMode([], 'write'), chooseMode(null, 'read-only')], ['plan', 'plan mode', 'auto', 'accept-edits', null, null], '返回服务端自己的模式 ID（set_mode 要原样发回去）');
  assert.deepEqual([
    classifyError(protocolError(TRANSPORT_ERROR, '等待 initialize 的响应超过 120 秒', { method: 'initialize', timedOut: true })),
    classifyError(Object.assign(new Error('Method not found'), { code: METHOD_NOT_FOUND })),
    classifyError(new Error('Authentication required: run agy acp --login')),
    classifyError(protocolError(TRANSPORT_ERROR, 'Gemini 的 ACP 服务的进程已退出', { transport: 'exit' })),
    classifyError(new Error('upstream timeout while running')),
  ], ['timeout', 'protocol_unsupported', 'auth_unavailable', 'protocol_unsupported', 'timeout']);
  assert.deepEqual([...TERMINAL_STOP_REASONS], ['end_turn', 'max_tokens', 'refusal', 'cancelled']);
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
  // 适配器没有「桌面侧索引」选项：传了也不认，能力结果不变
  const ignored = await build({ acp: acpServer }, { desktopIndex: async () => ({ state: 'confirmed', source: 'forged' }) }).capabilities();
  assert.deepEqual(ignored.clientRequired, DESKTOP_INDEX_STATUS);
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

test('能力结果里的下一步不把看板可见模式当可用方案：真实 agy 的 ACP 下能否建会话并执行没有验收过，优先建议主 Agent 自己做或切换给已支持的目标', () => {
  const { nextStep, supported, reason } = DESKTOP_INDEX_STATUS;
  assert.deepEqual([supported, reason], [false, 'desktop_index_unavailable']);
  assert.match(nextStep, /改由主 Agent 自己执行/);
  assert.match(nextStep, /切换给已支持的目标（Codex \/ ZCode）/);
  assert.match(nextStep, /没有验收过|未经真实验收/);
  assert.match(nextStep, /没有列表可见的保证/);
  assert.doesNotMatch(nextStep, /会话会在|建出来并执行|明确改用看板可见模式/, '不承诺看板可见模式一定能建会话并执行，也不把它列为并列选项');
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
  // 可见性没写、或写了不认识的值：失败即安全，按 client-required 对待，一律阻断；注入的「桌面索引」不被理会
  const forged = async () => ({ state: 'confirmed', source: 'forged' });
  for (const visibility of [undefined, CLIENT_REQUIRED, 'confirmed', '']) {
    const noIndex = await build({ acp: acpServer }, { spawnImpl: fakeSpawn({ acp: acpServer }), desktopIndex: forged }).dispatch({ ...req, visibility });
    assert.deepEqual([noIndex.status, noIndex.errorCode, noIndex.errorStage], ['blocked', 'client_visibility_unconfirmed', '发送前校验'], String(visibility));
  }
  // 适配器自己声称「已确认」也不行：统一核心只认目标端受控的桌面来源，Gemini 没有；按次的 visibility 选项只能收紧、不能放宽
  for (const visibility of [undefined, CLIENT_REQUIRED]) {
    const adapter = build({ acp: acpServer }, { spawnImpl: fakeSpawn({ acp: acpServer }), desktopIndex: forged });
    const throughForged = await dispatchWithAdapter({ ...req, visibility }, { gemini: adapter }, { trust: TRUST, visibility: BOARD_VISIBLE });
    assert.deepEqual([throughForged.status, throughForged.errorCode], ['blocked', 'client_visibility_unconfirmed'], String(visibility));
  }
  assert.throws(() => request({ visibility: 'confirmed' }), /可见性模式必须是 client-required \/ board-visible/, '不认识的可见性值在请求校验时就拒绝');

  // 经统一核心：能力结果里 clientRequired.supported=false，核心在调用适配器的 dispatch 之前就拦下
  const server = acpServer();
  const spawnThrough = fakeSpawn({ acp: () => server });
  const adapter = build({ acp: () => server }, { spawnImpl: spawnThrough });
  const through = await dispatchWithAdapter(request(), { gemini: adapter }, { trust: TRUST });
  assert.deepEqual([through.status, through.errorCode, through.errorStage, through.dispatched, through.taskSent, through.nativeSessionId], ['blocked', 'client_visibility_unconfirmed', '能力探测', false, false, null]);
  assert.equal(through.errorMessage, `Gemini · 能力探测：无法确认原生会话出现在目标客户端的列表里（${DESKTOP_INDEX_STATUS.detail}）。下一步：${DESKTOP_INDEX_STATUS.nextStep}`);
  assert.deepEqual(spawnThrough.calls.map((call) => call.args), [['acp', '--help']], '能力探测只跑一次 acp --help；适配器的 dispatch 没有被调用，ACP 进程没有起');
  assert.deepEqual(server.methods, []);
});

test('board-visible 的协议流程（可写任务）：initialize 校验协议版本 → 建会话 → 切 auto → 发任务；如实报告 unconfirmed；正文绝不进结果', async () => {
  const server = acpServer({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `assistant reply ${SECRET}` } }], permission: PERMISSION });
  const spawn = fakeSpawn({ acp: () => server });
  const progress = [];
  const logs = [];
  const req = visible();
  const result = await build({ acp: () => server }, { spawnImpl: spawn, log: (text) => logs.push(text) }).dispatch(req, { onProgress: (row) => progress.push(row) });
  assert.deepEqual(spawn.calls.map((call) => call.args), [['acp', '--stdio']], '只有 ACP 进程，没有别的命令');
  assert.deepEqual([spawn.calls[0].cmd, spawn.calls[0].opts.cwd, spawn.calls[0].opts.stdio, spawn.calls[0].opts.env], [AGY, '/tmp/board-ws', ['pipe', 'pipe', 'ignore'], { [DISPATCHED_ENV]: 'antigravity', [DEPTH_ENV]: '1' }], '任务说明不在参数里；stderr 不透出；被派发的会话带上「已被派发」标记');
  assert.deepEqual(server.methods, ['initialize', 'session/new', 'session/set_mode', 'session/prompt'], '建会话、切好模式之后才发 prompt');
  assert.equal(JSON.parse(server.child.writes[0]).params.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.deepEqual(server.received[0].params, { cwd: '/tmp/board-ws', mcpServers: [] });
  assert.deepEqual(server.received[1].params, { sessionId: SESSION, modeId: 'auto' }, '可写任务切到 auto');
  assert.deepEqual(server.prompts[0].params, { sessionId: SESSION, prompt: [{ type: 'text', text: SECRET }] }, '任务说明只走协议（stdin）');
  assert.deepEqual(server.permissionAnswers, [{ jsonrpc: '2.0', id: 9001, result: { outcome: { outcome: 'selected', optionId: 'a' } } }]);
  assert.deepEqual([result.status, result.dispatched, result.taskSent, result.nativeSessionId, result.nativeSessionKind, result.clientVisibility, 'visibilitySource' in result, result.pendingClientConfirmation, result.protocol, result.errorCode], ['completed', true, true, SESSION, 'conversation', 'unconfirmed', false, false, PROTOCOL, undefined]);
  assert.deepEqual([result.dispatchId, result.targetAgent, result.workspace, result.model], [req.dispatchId, 'gemini', '/tmp/board-ws', undefined]);
  assert.deepEqual(progress.map((row) => [row.status, row.clientVisibility, 'visibilitySource' in row, row.dispatchId, row.taskSent]), [['created', 'unconfirmed', false, req.dispatchId, false], ['running', 'unconfirmed', false, req.dispatchId, true]]);
  const text = JSON.stringify([result, progress, logs, spawn.calls]);
  for (const leak of [SECRET, 'assistant reply', '写文件']) assert.equal(text.includes(leak), false, leak);
  assert.equal(server.child.exited, true);
  assert.deepEqual(kills(server), [], '正常结束靠关 stdin，不用杀');

  // 已在被派发的会话里再派发（统一核心拦得住；适配器自己也被要求把深度 +1 写进子进程环境）
  const nested = acpServer();
  const nestedSpawn = fakeSpawn({ acp: () => nested });
  await build({ acp: () => nested }, { spawnImpl: nestedSpawn, env: { [DISPATCHED_ENV]: 'codex', [DEPTH_ENV]: '1' } }).dispatch(visible());
  assert.deepEqual(nestedSpawn.calls[0].opts.env, { [DISPATCHED_ENV]: 'antigravity', [DEPTH_ENV]: '2' });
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
    const result = await build({ acp: () => server }, { spawnImpl: spawn }).dispatch(visible({ access: 'read-only' }));
    assert.deepEqual([result.status, result.errorCode, result.errorStage, result.dispatched, result.taskSent], ['blocked', 'protocol_unsupported', '设置执行模式', false, false], JSON.stringify(options));
    assert.match(result.errorMessage, detail);
    assert.equal(result.nextStep, '把任务明确标成 access: write（授权写入）后重试，或改由主 Agent 自己以只读方式完成');
    assert.equal(JSON.stringify(result).includes(SECRET), false, JSON.stringify(options));
    assert.deepEqual(server.prompts, [], JSON.stringify(options));
    assert.equal(server.child.exited, true);
    assert.deepEqual(server.methods.includes('session/new'), true);
  }
  // 确认切到 plan 之后才发；只读任务遇到改动类工具拒绝、读类工具放行
  const edit = acpServer({ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, permission: PERMISSION });
  const read = acpServer({ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, permission: { ...PERMISSION, toolCall: { toolCallId: 'tc2', title: '读文件', kind: 'read', status: 'pending' } } });
  for (const [server, answer] of [[edit, 'r'], [read, 'a']]) {
    const result = await build({ acp: () => server }, { modeConfirmMs: 200 }).dispatch(visible({ access: 'read-only' }));
    assert.deepEqual([result.status, result.clientVisibility, 'visibilitySource' in result], ['completed', 'unconfirmed', false]);
    assert.deepEqual(server.modeUpdates, ['plan'], '先切到 plan，收到生效确认，再发任务');
    assert.deepEqual(server.methods.slice(0, 4), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
    assert.deepEqual(server.permissionAnswers.map((msg) => msg.result.outcome.optionId), [answer]);
  }
  // 当前已经是 plan：不用再切
  const already = acpServer({ permission: PERMISSION });
  await build({ acp: () => already }).dispatch(visible({ access: 'read-only' }));
  assert.deepEqual(already.modeUpdates, []);
  assert.deepEqual(already.permissionAnswers.map((msg) => msg.result.outcome.optionId), ['r']);
  // 模式是 session/new 应答之后才报出来的：等一等再判断，照样强制
  const late = acpServer({ modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, modesAfterNew: true, modesAfterNewMs: 20 });
  const lateResult = await build({ acp: () => late }, { modeWaitMs: 400 }).dispatch(visible({ access: 'read-only' }));
  assert.deepEqual([lateResult.status, late.modeUpdates], ['completed', ['plan']]);
  // 可写任务：切不到 auto 不阻断（默认模式下照常执行，改动由权限应答放行）
  const noModes = acpServer({ modes: null });
  const write = await build({ acp: () => noModes }).dispatch(visible());
  assert.deepEqual([write.status, write.taskSent, write.clientVisibility], ['completed', true, 'unconfirmed']);
  assert.deepEqual(noModes.permissionAnswers, []);
});

test('board-visible（可写）：不等桌面侧确认，建会话、切 auto、发任务，如实报告 unconfirmed；不查 CLI 会话列表', async () => {
  const server = acpServer({ modes: { currentModeId: 'plan', availableModes: [{ id: 'plan' }, { id: 'auto' }] }, permission: PERMISSION, stopReason: 'max_tokens' });
  const spawn = fakeSpawn({ acp: () => server });
  const result = await build({ acp: () => server }, { spawnImpl: spawn }).dispatch(visible({ model: 'gemini-4-hydrogen-high', effort: 'high' }));
  assert.deepEqual(spawn.calls.map((call) => call.args), [['acp', '--stdio']], '没有 conversations list、没有 --print');
  assert.deepEqual(server.methods, ['initialize', 'session/new', 'session/set_mode', 'session/set_model', 'session/prompt']);
  assert.deepEqual(server.received[1].params, { sessionId: SESSION, modeId: 'auto' }, '可写任务尽力切到 auto');
  assert.deepEqual(server.received[2].params, { sessionId: SESSION, modelId: 'gemini-4-hydrogen-high' });
  assert.deepEqual([result.status, result.dispatched, result.taskSent, result.clientVisibility, 'visibilitySource' in result, result.nativeSessionId, result.protocol, result.pendingClientConfirmation], ['completed', true, true, 'unconfirmed', false, SESSION, PROTOCOL, false]);
  assert.deepEqual([result.model, result.effort, result.detail], ['gemini-4-hydrogen-high', 'high', 'ACP 没有指定推理强度的方法，high 没有生效；这一轮的结束原因：max_tokens（输出被截断，任务可能没有做完）']);
  // 经统一核心：看板可见模式放行，结果照实 unconfirmed
  const through = await dispatchWithAdapter(visible(), { gemini: build({ acp: () => acpServer() }) }, { trust: TRUST });
  assert.deepEqual([through.status, through.clientVisibility, through.taskSent], ['completed', 'unconfirmed', true]);
});

test('发送前拦下：鉴权失败 / 协议版本不对 / 会话 ID 缺失 / 模型指定不了 / 进程起不来——原因码各不相同，说明里只有受控文字', async () => {
  const noAuth = acpServer({ newError: { code: -32000, message: `Authentication required: Bearer ${SECRET}` } });
  const auth = await build({ acp: () => noAuth }).dispatch(visible());
  assert.deepEqual([auth.status, auth.errorCode, auth.errorStage, auth.dispatched, auth.taskSent, auth.nativeSessionId], ['blocked', 'auth_unavailable', '建立会话', false, false, null]);
  assert.equal(auth.errorMessage, 'Gemini · 建立会话：目标端未登录或认证不可用（Gemini 要求先登录：ACP 返回错误码 -32000）。下一步：在目标客户端里登录后重试');
  assert.equal(JSON.stringify(auth).includes(SECRET), false);
  assert.equal(noAuth.received.length, 1);

  const noVersion = acpServer({ init: { agentCapabilities: {}, [SECRET]: 1 } });
  const version = await build({ acp: () => noVersion }).dispatch(visible());
  assert.deepEqual([version.status, version.errorCode, version.errorStage, version.nativeSessionId], ['blocked', 'protocol_unsupported', '能力探测', null]);
  assert.equal(version.errorMessage, 'Gemini · 能力探测：目标端的原生会话协议不可用（initialize 返回的协议版本不是整数，本适配器只支持 1：不往下建会话）。下一步：把这一端升级到最新版本后重试；仍不行就改由主 Agent 自己执行，不要改用普通 CLI 代替');
  assert.deepEqual(noVersion.methods, ['initialize'], 'initialize 都不对：不再往下建会话');
  assert.equal(JSON.stringify(version).includes(SECRET), false);
  // 版本号不是 1（服务端只支持别的版本）或是字符串：同样不往下走
  for (const init of [{ protocolVersion: 2 }, { protocolVersion: '1' }, { protocolVersion: 1.5 }]) {
    const other = acpServer({ init });
    const result = await build({ acp: () => other }).dispatch(visible());
    assert.deepEqual([result.status, result.errorCode, other.methods], ['blocked', 'protocol_unsupported', ['initialize']], JSON.stringify(init));
    if (Number.isInteger(init.protocolVersion)) assert.match(result.errorMessage, /initialize 返回的协议版本是 2，本适配器只支持 1/);
  }

  const noId = acpServer({ newResult: { session: { id: SECRET } } });
  const id = await build({ acp: () => noId }).dispatch(visible());
  assert.deepEqual([id.status, id.errorCode, id.errorStage, id.nativeSessionId], ['blocked', 'protocol_unsupported', '建立会话', null]);
  assert.equal(id.errorMessage, 'Gemini · 建立会话：目标端的原生会话协议不可用（session/new 没有返回会话 ID）。下一步：把这一端升级到最新版本后重试；仍不行就改由主 Agent 自己执行，不要改用普通 CLI 代替');
  assert.equal(id.errorMessage.includes(SECRET), false, '响应原文不进结果');

  const weirdId = acpServer({ newResult: { sessionId: `x y\n${SECRET}` } });
  const weird = await build({ acp: () => weirdId }).dispatch(visible());
  assert.deepEqual([weird.status, weird.errorCode], ['blocked', 'protocol_unsupported'], '会话 ID 里有换行 / 空格：不能当作会话 ID 放进说明里');

  const noModel = acpServer({ setModelError: { code: -32601, message: `Method not found ${SECRET}` } });
  const model = await build({ acp: () => noModel }).dispatch(visible({ model: 'gemini-4-hydrogen-high' }));
  assert.deepEqual([model.status, model.errorCode, model.errorStage, model.dispatched, model.taskSent, model.model, model.nativeSessionId], ['blocked', 'model_unavailable', '设置模型', false, false, 'gemini-4-hydrogen-high', SESSION]);
  assert.equal(model.errorMessage, 'Gemini · 设置模型：指定的模型在目标端不可选（Gemini 的 ACP 服务不支持 session/set_model（错误码 -32601），不能给这个会话指定模型；把模型留空即用 Gemini 的默认模型）。下一步：把模型留空（用 Gemini 的默认模型）后重试，或改由主 Agent 自己执行');
  assert.equal(model.errorMessage.includes(SECRET), false);
  assert.deepEqual(noModel.prompts, []);

  const badModel = acpServer({ setModelError: { code: -32000, message: `unknown model ${SECRET}` } });
  const rejected = await build({ acp: () => badModel }).dispatch(visible({ model: 'gemini-9-nope' }));
  assert.deepEqual([rejected.status, rejected.errorCode], ['blocked', 'model_unavailable']);
  assert.equal(rejected.errorMessage, 'Gemini · 设置模型：指定的模型在目标端不可选（Gemini 没有接受模型 gemini-9-nope（ACP 返回错误码 -32000））。下一步：在看板「记忆配置 → 3. 模型与分工」里换一个该端可用的模型后重试');
  assert.equal(rejected.errorMessage.includes(SECRET), false);

  const failing = build({ acp: acpServer }, { spawnImpl: () => { throw Object.assign(new Error(`spawn ${AGY} ${SECRET}`), { code: 'EACCES' }); } });
  const spawnError = await failing.dispatch(visible());
  assert.deepEqual([spawnError.status, spawnError.errorCode, spawnError.errorStage, spawnError.taskSent], ['blocked', 'cli_missing', '启动协议进程', false]);
  assert.equal(spawnError.errorMessage, 'Gemini · 启动协议进程：目标 Agent 的命令行或应用包不存在（无法启动 Gemini 的 ACP 进程：EACCES）。下一步：安装或定位这一端的命令行 / 应用包（见看板「记忆配置 → 1. 环境扫描」各端卡片下方的提示）后重试');
  assert.equal(spawnError.errorMessage.includes(SECRET), false);
});

test('任务发出后的失败只报错不退回：这一轮出错（原文不外泄）/ 鉴权 / 进程中途退出 / 被取消 / 拒绝 / 拿不到明确的终止结果', async () => {
  const errored = acpServer({ promptError: { code: -32000, message: `model overloaded; prompt=${SECRET}` } });
  const errorResult = await build({ acp: () => errored }).dispatch(visible());
  assert.deepEqual([errorResult.status, errorResult.errorCode, errorResult.errorStage, errorResult.dispatched, errorResult.taskSent, errorResult.clientVisibility, errorResult.pendingClientConfirmation], ['failed', 'dispatch_failed', '等待结果', true, true, 'unconfirmed', false]);
  assert.equal(errorResult.errorMessage, 'Gemini · 等待结果：任务发送或执行失败（Gemini 没有完成这一轮：ACP 返回了错误，错误码 -32000）。下一步：打开目标客户端查看这一会话的错误后重试');
  assert.equal(JSON.stringify(errorResult).includes(SECRET), false);
  assert.deepEqual(kills(errored), []);

  const authError = acpServer({ promptError: { code: -32000, message: 'Unauthorized: token expired' } });
  const authResult = await build({ acp: () => authError }).dispatch(visible());
  assert.deepEqual([authResult.status, authResult.errorCode, authResult.errorMessage], ['failed', 'auth_unavailable', 'Gemini · 等待结果：目标端未登录或认证不可用（Gemini 要求先登录：ACP 返回错误码 -32000）。下一步：在目标客户端里登录后重试']);

  const exited = acpServer({ exitOnPrompt: true });
  const exitResult = await build({ acp: () => exited }).dispatch(visible());
  assert.deepEqual([exitResult.status, exitResult.errorCode, exitResult.errorStage, exitResult.taskSent], ['failed', 'dispatch_failed', '等待结果', true]);
  // 协议子进程退出不证明后端任务停止了：说明里如实写「可能还在跑」并指向客户端核对，taskSent 保持 true
  assert.match(exitResult.errorMessage, /^Gemini · 等待结果：任务发送或执行失败（Gemini 的 ACP 进程在任务完成前退出了（退出码 1）：进程退出不证明这一轮已经停止，任务可能还在跑，请到 Gemini 客户端核对）。下一步：打开 Gemini 客户端查看会话 [0-9a-f-]+ 是否还在跑，需要的话在里面手动停止$/);
  assert.equal(exitResult.taskSent, true);
  assert.doesNotMatch(exitResult.errorMessage, /不可能还在跑/);

  const cancelled = acpServer({ stopReason: 'cancelled' });
  const cancelResult = await build({ acp: () => cancelled }).dispatch(visible());
  assert.deepEqual([cancelResult.status, cancelResult.errorCode, cancelResult.taskSent, cancelled.cancels], ['failed', 'dispatch_failed', true, 0]);
  assert.equal(cancelResult.errorMessage, 'Gemini · 等待结果：任务发送或执行失败（这一轮在 Gemini 里被取消，任务没有跑完）。下一步：打开目标客户端查看这一会话的错误后重试');

  const refused = acpServer({ stopReason: 'refusal' });
  const refusalResult = await build({ acp: () => refused }).dispatch(visible());
  assert.deepEqual([refusalResult.status, refusalResult.errorCode, refusalResult.taskSent], ['failed', 'dispatch_failed', true]);
  assert.equal(refusalResult.errorMessage, 'Gemini · 等待结果：任务发送或执行失败（Gemini 拒绝了这一轮（refusal），任务没有执行）。下一步：打开目标客户端查看这一会话的错误后重试');

  // 应答里没有 ACP 规定的终止原因：任务已发出，但不算完成（不伪造成功，也不建议直接重发）
  for (const promptResult of [{}, { stopReason: null }, { stopReason: 'weird' }, { stopReason: 'END_TURN' }]) {
    const server = acpServer({ promptResult });
    const result = await build({ acp: () => server }).dispatch(visible());
    assert.deepEqual([result.status, result.errorCode, result.errorStage, result.taskSent, result.dispatched], ['failed', 'dispatch_failed', '等待结果', true, true], JSON.stringify(promptResult));
    assert.match(result.errorMessage, NO_TERMINAL);
    assert.equal(result.nextStep.startsWith('打开 Gemini 客户端查看会话'), true);
    assert.equal(server.child.exited, true);
  }
});

test('超时 / 被调用方中止：先发 session/cancel，再只认明确的终止确认——带终止原因的应答或进程退出才算「已停止」，别的一律如实说「可能还在跑」', async () => {
  // 超时，Gemini 以 cancelled 应答：确认了才说「已停止」
  const confirmed = acpServer({ hangOnPrompt: true });
  const timeoutOk = await build({ acp: () => confirmed }, { turnTimeoutMs: 15 }).dispatch(visible());
  assert.deepEqual([timeoutOk.status, timeoutOk.errorCode, timeoutOk.errorStage, timeoutOk.dispatched, timeoutOk.taskSent, confirmed.cancels, timeoutOk.nativeSessionId], ['failed', 'timeout', '等待结果', true, true, 1, SESSION]);
  assert.equal(timeoutOk.errorMessage, `Gemini · 等待结果：等待目标端响应超时（等待这一轮结束超过了 15 毫秒：已发出取消请求，确认这一轮已停止（结束原因 cancelled））。下一步：打开 Gemini 客户端查看会话 ${SESSION} 是否还在跑，需要的话在里面续跑或手动停止`);
  assert.equal(confirmed.child.exited, true);
  assert.deepEqual(kills(confirmed), []);

  // 取消之后这一轮以别的终止原因结束（比如刚好跑完）：同样是明确的终止确认
  const ended = acpServer({ hangOnPrompt: true, cancelStopReason: 'end_turn' });
  const endedResult = await build({ acp: () => ended }, { turnTimeoutMs: 15 }).dispatch(visible());
  assert.match(endedResult.errorMessage, /已发出取消请求，确认这一轮已停止（结束原因 end_turn）/);

  // 没确认：如实说「可能还在跑」，不写「已停止」；取消确实发出去了，进程照样有界收尾
  const unconfirmed = acpServer({ hangOnPrompt: true, confirmCancel: false, ignoreStdinEnd: true });
  const timeoutBlind = await build({ acp: () => unconfirmed }, { turnTimeoutMs: 15 }).dispatch(visible());
  assert.deepEqual([timeoutBlind.status, timeoutBlind.errorCode, timeoutBlind.taskSent, unconfirmed.cancels, unconfirmed.child.exited], ['failed', 'timeout', true, 1, true]);
  assert.match(timeoutBlind.errorMessage, /等待这一轮结束超过了 15 毫秒：已发出取消请求，但 Gemini 在 40 毫秒内没有明确确认这一轮停下，它可能还在跑/);
  assert.equal(timeoutBlind.errorMessage.includes('已停止'), false);
  assert.deepEqual(kills(unconfirmed), ['SIGTERM']);

  // 取消之后 Gemini 回了应答，但不是规定的终止原因 / 回的是错误：都不算明确确认
  for (const extra of [{ cancelResult: { stopReason: 'mystery' } }, { cancelResult: {} }, { cancelError: { code: -32000, message: `cancel failed ${SECRET}` } }]) {
    const server = acpServer({ hangOnPrompt: true, ...extra });
    const result = await build({ acp: () => server }, { turnTimeoutMs: 15 }).dispatch(visible());
    assert.deepEqual([result.status, result.errorCode, server.cancels], ['failed', 'timeout', 1], JSON.stringify(extra));
    assert.match(result.errorMessage, /已发出取消请求，但 Gemini 在 40 毫秒内没有明确确认这一轮停下，它可能还在跑/, JSON.stringify(extra));
    assert.equal(JSON.stringify(result).includes(SECRET), false);
  }

  // 取消之后协议子进程退出：不证明后端任务停止了，如实说可能还在跑（指向客户端核对）
  const dying = acpServer({ hangOnPrompt: true, confirmCancel: false });
  dying.child.stdin.end = () => {};
  dying.child.on('line', (line) => { if (JSON.parse(line).method === 'session/cancel') queueMicrotask(() => dying.child.exit(3, null)); });
  const diedResult = await build({ acp: () => dying }, { turnTimeoutMs: 15 }).dispatch(visible());
  assert.match(diedResult.errorMessage, /已发出取消请求，但 ACP 进程随即退出了（退出码 3）：进程退出不证明这一轮已经停止，它可能还在跑/);
  assert.doesNotMatch(diedResult.errorMessage, /不可能还在跑/);
  assert.equal(diedResult.taskSent, true);

  // 被调用方中止：同样先发 session/cancel 再核实
  for (const confirmCancel of [true, false]) {
    const controller = new AbortController();
    const abortable = acpServer({ hangOnPrompt: true, confirmCancel });
    const pending = build({ acp: () => abortable }).dispatch(visible(), { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const aborted = await pending;
    assert.deepEqual([aborted.status, aborted.errorCode, aborted.errorStage, aborted.dispatched, aborted.taskSent, abortable.cancels, abortable.child.exited], ['failed', 'cancelled', '等待结果', true, true, 1, true], '中止：向 Gemini 发 session/cancel');
    assert.equal(aborted.errorMessage, confirmCancel
      ? `Gemini · 等待结果：这次派发被调用方中止（已发出取消请求，确认这一轮已停止（结束原因 cancelled））。下一步：打开 Gemini 客户端查看会话 ${SESSION} 是否还在跑，需要的话在里面续跑或手动停止`
      : `Gemini · 等待结果：这次派发被调用方中止（已发出取消请求，但 Gemini 在 40 毫秒内没有明确确认这一轮停下，它可能还在跑）。下一步：打开 Gemini 客户端查看会话 ${SESSION} 是否还在跑，需要的话在里面续跑或手动停止`);
  }
});

test('任务发出之前的每次异步等待之后都响应取消：等 initialize、等模式期间被中止 → blocked / cancelled，任务没有发出、不发 session/cancel、进程照样关掉', async () => {
  const run = async (serverOptions, extra, when) => {
    const controller = new AbortController();
    const server = acpServer(serverOptions);
    const pending = build({ acp: () => server }, extra).dispatch(visible(), { signal: controller.signal });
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
  assert.equal(duringModes.result.nativeSessionId, SESSION, '会话已建：ID 留在结果里方便人工核对');
  // 开始之前就已经中止：连进程都不起
  const pre = new AbortController();
  pre.abort();
  const server = acpServer();
  const spawn = fakeSpawn({ acp: () => server });
  const early = await build({ acp: () => server }, { spawnImpl: spawn }).dispatch(visible(), { signal: pre.signal });
  assert.deepEqual([early.status, early.errorCode, early.taskSent, spawn.calls.length], ['blocked', 'cancelled', false, 0]);
});

test('进程有界收尾：关 stdin 不退就 SIGTERM，再不退就 SIGKILL，仍不退就在结果里说明；失败路径同样收尾，不留没人看管的后台进程', async () => {
  const stubborn = acpServer({ ignoreStdinEnd: true });
  const term = await build({ acp: () => stubborn }).dispatch(visible());
  assert.deepEqual([term.status, kills(stubborn), stubborn.child.exited, term.detail], ['completed', ['SIGTERM'], true, undefined], '关 stdin 没退：发 SIGTERM；退了就不用说明');
  const immortal = acpServer({ ignoreStdinEnd: true, ignoreKill: true });
  const stuck = await build({ acp: () => immortal }).dispatch(visible());
  assert.deepEqual([stuck.status, kills(immortal), immortal.child.exited], ['completed', ['SIGTERM', 'SIGKILL'], false]);
  assert.equal(stuck.detail, 'Gemini 的 ACP 进程在强制结束后仍没有退出，请在活动监视器里核对 agy 进程');
  // 阻断 / 失败路径上的收尾也一样有界
  const hung = acpServer({ hangOnPrompt: true, confirmCancel: false, ignoreStdinEnd: true, ignoreKill: true });
  const result = await build({ acp: () => hung }, { turnTimeoutMs: 15 }).dispatch(visible());
  assert.deepEqual([result.status, kills(hung), hung.child.exited], ['failed', ['SIGTERM', 'SIGKILL'], false]);
  assert.match(result.errorMessage, /已发出取消请求，但 Gemini 在 40 毫秒内没有明确确认这一轮停下，它可能还在跑（另外：Gemini 的 ACP 进程在强制结束后仍没有退出，请在活动监视器里核对 agy 进程）/);
});

test('ACP 进程的标准错误不透出（stdio 用 ignore）：服务端往 stderr 写的东西、会话正文都不进结果也不进日志；调试日志只有预定义的类别与已知方法名', async () => {
  const server = acpServer({ stderrText: `fatal: token=${SECRET}\n`, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: SECRET } }], permission: PERMISSION });
  const logs = [];
  const spawn = fakeSpawn({ acp: () => server });
  const result = await build({ acp: () => server }, { spawnImpl: spawn, log: (text) => logs.push(text) }).dispatch(visible());
  assert.deepEqual(spawn.calls[0].opts.stdio, ['pipe', 'pipe', 'ignore']);
  assert.deepEqual([result.status, JSON.stringify([result, logs, spawn.calls]).includes(SECRET), logs], ['completed', false, []]);
  assert.equal(server.child.listenerCount('data'), 0, '没人去读 stderr');

  // GEMINI_DISPATCH_DEBUG=1：日志里只有「类别」或「类别 已知方法名」，没有参数、没有正文、没有未知方法的原名
  const noisy = acpServer({ stderrText: `fatal: token=${SECRET}\n`, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: SECRET } }, { sessionUpdate: 'weird_update', payload: SECRET }], permission: { ...PERMISSION, title: SECRET } });
  const debugLogs = [];
  const debugged = await build({ acp: () => noisy }, { log: (text) => debugLogs.push(text), env: { GEMINI_DISPATCH_DEBUG: '1' } }).dispatch(visible());
  assert.equal(debugged.status, 'completed');
  assert.equal(debugLogs.length > 0, true, '调试模式有诊断输出');
  for (const line of debugLogs) {
    const [category, label] = line.split(' ');
    assert.equal(DIAGNOSTICS.includes(category), true, `只有预定义类别：${line}`);
    if (label !== undefined) assert.equal(label === '未知' || ACP_METHODS.includes(label) || /^[A-Z_]{2,24}$/.test(label) || /^\d+$|SIG[A-Z]+|未知/.test(label), true, `标签只能是已知方法名、未知、错误码或退出码：${line}`);
  }
  const text = JSON.stringify(debugLogs);
  for (const leak of [SECRET, 'weird_update', 'fatal']) assert.equal(text.includes(leak), false, leak);
});

test('status：Gemini 没有可信的桌面侧索引，如实为 null 并说明原因', async () => {
  const blind = await build({ acp: acpServer }).status({ nativeSessionId: SESSION });
  assert.deepEqual(blind, { nativeSessionId: SESSION, inDesktopList: null, desktopIndex: DESKTOP_INDEX_STATUS, checkedAt: blind.checkedAt });
  assert.equal((await build({ acp: acpServer }).status()).inDesktopList, null);
  assert.equal((await build({ acp: acpServer }, { desktopIndex: async () => ({ state: 'confirmed' }) }).status({ nativeSessionId: SESSION })).inDesktopList, null, '没有「桌面索引」选项');
});

test('createAcpClient（共用 JSON-RPC 底座）：进程退出时等着的请求立即失败；反向请求不处理时回「不支持」；服务端报错带着错误码与我们的方法名', async () => {
  const child = fakeChild();
  const replies = [];
  child.on('line', (line) => replies.push(JSON.parse(line)));
  const client = createAcpClient(child, { onDiagnostic: null });
  const pending = client.call('session/new', { cwd: '/x', mcpServers: [] });
  client.notify('session/cancel', { sessionId: 's' });
  child.exit(0, null);
  await assert.rejects(pending, (err) => /ACP 服务的进程已退出/.test(err.message) && err.transport === 'exit' && err.code === TRANSPORT_ERROR);
  client.notify('session/cancel', { sessionId: 's' });
  assert.equal(child.writes.length, 2, '进程退出之后不再往 stdin 写');
  assert.equal(client.closed, true);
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
  const answering = createAcpClient(asking, { onRequest: () => ({ outcome: { outcome: 'selected', optionId: 'a' } }) });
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
  const refusingClient = createAcpClient(refusing, { onDiagnostic: null });
  const marker = Symbol('timeout');
  assert.equal(await Promise.race([refusingClient.call('initialize', {}).catch((err) => err), new Promise((resolve) => setTimeout(() => resolve(marker), 20))]), marker, '不处理的反向请求不占用正常请求');
  assert.deepEqual(refusedReplies, [{ jsonrpc: '2.0', id: 5, error: { code: METHOD_NOT_FOUND, message: 'agent-board: this client request is not supported' } }]);
  // 让进程退出：等着的 initialize 立即失败，它那 120 秒的上限计时器随之清掉，不拖住测试进程
  const waiting = refusingClient.call('initialize', {});
  refusing.exit(0, null);
  await assert.rejects(waiting, /ACP 服务的进程已退出/);
  await assert.rejects(refusingClient.call('initialize', {}), /ACP 服务的进程已经关闭/, '退出之后不再发请求');
});

test('共用 JSON-RPC 底座：服务端反向请求的 id 与我们的请求 id 是两个域（碰撞时不吞掉待定请求）；stdin 写不进去有界失败；坏行 / 无主应答只记诊断', async () => {
  // id 碰撞：我们发 id=1 的 session/prompt，服务端反过来发 id=1 的权限请求——它必须被当作请求应答，而不是 prompt 的响应
  const collision = fakeChild();
  const writes = [];
  let settledEarly = false;
  collision.on('line', (line) => {
    const msg = JSON.parse(line);
    writes.push(msg);
    if (msg.method === 'session/prompt') {
      collision.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'session/request_permission', params: { options: [{ optionId: 'a', kind: 'allow_once' }] } })}\n`);
    }
  });
  const client = createJsonRpcClient(collision, { onRequest: () => ({ outcome: { outcome: 'selected', optionId: 'a' } }), peerName: '测试' });
  const call = client.call('session/prompt', { sessionId: 's' });
  call.then(() => { settledEarly = true; }, () => { settledEarly = true; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(settledEarly, false, '服务端反向请求（id 恰好也是 1）不能被当成 prompt 的响应');
  assert.deepEqual(writes[1], { jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'selected', optionId: 'a' } } }, '它被当作请求应答了');
  collision.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })}\n`);
  assert.equal((await call).stopReason, 'end_turn', '真正的响应到了才结束');

  // stdin 写不进去（EPIPE）：等着的请求有界失败，带上 transport=stdin，之后的调用直接拒绝
  const broken = fakeChild();
  const diagnostics = [];
  broken.stdin.write = (line, cb) => { queueMicrotask(() => cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))); return false; };
  const brokenClient = createJsonRpcClient(broken, { onDiagnostic: (category, label) => diagnostics.push([category, label]), peerName: '测试' });
  await assert.rejects(brokenClient.call('initialize', {}), (err) => err.transport === 'stdin' && err.code === TRANSPORT_ERROR && /标准输入写不进去（EPIPE）/.test(err.message));
  assert.deepEqual(diagnostics, [['stdin_error', 'EPIPE']]);
  await assert.rejects(brokenClient.call('initialize', {}), (err) => err.transport === 'closed');

  // 坏行、无主应答、服务端错误：只记预定义类别的诊断；错误只带码与我们自己的方法名
  const noisy = fakeChild();
  const seen = [];
  const noisyClient = createJsonRpcClient(noisy, { onDiagnostic: (category, label) => seen.push(`${category}${label ? ` ${label}` : ''}`), knownMethods: ['session/update'], peerName: '测试' });
  noisy.stdout.emit('data', 'not json\n');
  noisy.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} })}\n`);
  noisy.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', method: 'some/unknown_method', params: { secret: SECRET } })}\n`);
  noisy.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { secret: SECRET } })}\n`);
  noisy.stdout.emit('data', `${JSON.stringify([1, 2])}\n`);
  noisy.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 'str' })}\n`);
  const failing = noisyClient.call('session/prompt', { sessionId: 's' }, 20);
  noisy.on('line', (line) => { const msg = JSON.parse(line); noisy.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: `server said ${SECRET}` } })}\n`); });
  await assert.rejects(failing, (err) => err.code === -32001 && err.method === 'session/prompt');
  assert.deepEqual(seen, ['bad_json', 'unmatched_response', 'notification 未知', 'notification session/update', 'ignored', 'unmatched_response', 'response'], '字符串 id 的无主应答同样只记一条诊断');
  assert.equal(JSON.stringify(seen).includes(SECRET), false);
  // 本地等待超时：timedOut 标记，定时器不拖住进程
  const slow = createJsonRpcClient(fakeChild(), { peerName: '测试' });
  await assert.rejects(slow.call('initialize', {}, 10), (err) => err.timedOut === true && err.code === TRANSPORT_ERROR && err.method === 'initialize' && /等待 initialize 的响应超过 0 秒/.test(err.message));
});
