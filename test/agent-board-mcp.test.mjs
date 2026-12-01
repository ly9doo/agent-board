/**
 * agent-board-mcp.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 用假的 ZCode app-server、假 HOME 与注入的适配器验证 stdio MCP 服务：协议握手与工具列表、dispatch_agent 立刻返回且后台跑、
 * 身份由入口固定（注册时的 --primary 必填：缺失服务不起；参数里自报的被拒）、缺省 client-required 的阻断、记录里没有任务说明、
 * 模型 / 推理强度按同目标的路由补齐、记录写不进去就不发、单个调用不会挂住服务、有界收尾。不启动任何真的 Agent。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { CLIENT_REQUIRED } from '../native-dispatch.mjs';
import { PREAMBLE, createDispatchEntry } from '../native-dispatch-cli.mjs';
import { CALL_TIMEOUT_MS, FORBIDDEN_INPUT, PROTOCOL_VERSIONS, TOOL_NAMES, callTool, createMcpServer, createServerEntry, isDone, parseArgs, serve, toWire } from '../agent-board-mcp.mjs';
import { CLEAN_ENV, setupHome } from './fixtures/dispatch-entry-fixture.mjs';

const MCP = fileURLToPath(new URL('../agent-board-mcp.mjs', import.meta.url));
const sqlite = await import('node:sqlite').catch(() => null);
const needSqlite = { skip: sqlite?.DatabaseSync ? false : '需要 node:sqlite 才能验证桌面索引' };
const tick = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });
const noLog = () => {};

/** 等到派发记录进入终态（后台跑完）。 */
async function settled(entry, id, { timeoutMs = 15_000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const record = entry.status(id);
    if (isDone(record)) return record;
    if (Date.now() > until) throw new Error(`派发 ${id} 没有在 ${timeoutMs}ms 内结束`);
    await tick(20);
  }
}

test('agent-board-mcp: 协议——initialize / 通知 / ping / tools/list / 未知方法 / 未初始化 / 批量 / 非法消息', async () => {
  const entry = createDispatchEntry({ home: '/nonexistent-home', env: CLEAN_ENV, recordsDir: null, adapters: {}, entryAgent: 'codex' });
  const server = createMcpServer({ entry, log: noLog });
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 0, method: 'tools/list' })).error.code, -32002);
  const init = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
  assert.deepEqual([init.jsonrpc, init.id, init.result.protocolVersion, init.result.serverInfo.name, init.result.capabilities.tools.listChanged, /client-required/.test(init.result.instructions)], ['2.0', 1, '2025-03-26', 'agent-board', false, true]);
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })).error.code, -32602, '重复 initialize');
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'ping' }), null, 'ping 通知不应答');
  assert.deepEqual(await server.handle({ jsonrpc: '2.0', id: 3, method: 'ping' }), { jsonrpc: '2.0', id: 3, result: {} });
  const list = await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((tool) => tool.name), [...TOOL_NAMES]);
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.description, 'string');
    for (const key of FORBIDDEN_INPUT) assert.equal(key in tool.inputSchema.properties, false, `${tool.name} 不暴露 ${key}`);
  }
  assert.deepEqual(list.result.tools[0].inputSchema.properties.target_agent.enum, ['codex', 'zcode', 'gemini']);
  const unknown = await server.handle({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
  assert.deepEqual([unknown.error.code, /Method not found/.test(unknown.error.message)], [-32601, true]);
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/whatever' }), null);
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.equal((await server.handle('junk')).error.code, -32600);
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 7 })).error.code, -32600);
  const batch = await server.handle([{ jsonrpc: '2.0', id: 8, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 8, result: {} }]);
  assert.equal(await server.handle([{ jsonrpc: '2.0', method: 'notifications/initialized' }]), null);
  // 新服务：客户端要的协议版本不认识 → 回最新的
  const fresh = createMcpServer({ entry, log: noLog });
  assert.equal((await fresh.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).result.protocolVersion, PROTOCOL_VERSIONS[0]);
});

test('agent-board-mcp: dispatch_agent——缺省 client-required，发送前在假索引里确认；立刻返回且已带上结论；记录与结果里没有任务说明', needSqlite, async () => {
  const home = setupHome();
  const entry = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir });
  const out = await callTool(entry, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', prompt: '只读分析', title: '检查', workspace: home.work });
  assert.equal(out.isError, false, out.content[0].text);
  const { structured } = out;
  assert.match(structured.dispatch_id, /^d-/);
  assert.deepEqual([structured.ok, structured.done, structured.status, structured.target_agent, structured.primary_agent, structured.visibility, structured.task_sent], [true, true, 'completed', 'zcode', 'codex', CLIENT_REQUIRED, true]);
  assert.deepEqual([structured.record.status, structured.record.native_session_id, structured.record.client_visibility, structured.record.visibility_source], ['completed', 'sess_fake_1', 'confirmed', 'zcode-desktop-index']);
  assert.match(structured.summary, /已完成（会话 sess_fake_1，已在目标客户端的列表里确认）：[\s\S]*FAKE-REPLY/);
  assert.doesNotMatch(JSON.stringify(out), /只读分析|被派发的执行任务|"prompt"/);
  const rows = home.requests();
  const started = rows.find((row) => row.started);
  assert.deepEqual([started.dispatched, started.depth], ['codex', '1']);
  assert.equal(rows.find((row) => row.method === 'session/send').params.content, `${PREAMBLE}\n\n只读分析`);
  for (const file of fs.readdirSync(home.recordsDir)) assert.doesNotMatch(fs.readFileSync(path.join(home.recordsDir, file), 'utf8'), /只读分析|被派发的执行任务/);
  // status / result 读回同一条
  const status = (await callTool(entry, 'get_dispatch_status', { dispatch_id: structured.dispatch_id })).structured;
  assert.deepEqual([status.ok, status.done, status.status, status.task_sent, status.native_session_id], [true, true, 'completed', true, 'sess_fake_1']);
  const result = (await callTool(entry, 'get_dispatch_result', { dispatch_id: structured.dispatch_id })).structured;
  assert.deepEqual([result.done, result.status, result.dispatch_id, result.native_session_id, typeof result.summary], [true, 'completed', structured.dispatch_id, 'sess_fake_1', 'string']);
  assert.doesNotMatch(JSON.stringify(result), /只读分析|被派发的执行任务/);
  assert.equal(await entry.close(), 0);
});

test('agent-board-mcp: 参数里自报主 Agent / 可见性 / 证据 → 拒绝；参数错误 → isError；找不到的记录 → isError', needSqlite, async () => {
  const home = setupHome();
  const entry = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir });
  for (const extra of [{ primary_agent: 'codex' }, { primaryAgent: 'codex' }, { visibility: 'board-visible' }, { clientVisibility: 'confirmed' }, { visibilitySource: 'zcode-desktop-index' }, { taskSent: true }, { dispatch_id: 'd-forged' }]) {
    const out = await callTool(entry, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work, ...extra });
    assert.deepEqual([out.isError, /不能带/.test(out.structured.error)], [true, true], JSON.stringify(extra));
  }
  const bad = async (args, pattern) => {
    const out = await callTool(entry, 'dispatch_agent', { prompt: '只读分析', workspace: home.work, ...args });
    assert.deepEqual([out.isError, pattern.test(out.structured.error)], [true, true], JSON.stringify(args));
  };
  await bad({ target_agent: 'antigravity', task: 'debug' }, /Antigravity 只能当主 Agent/);
  await bad({ target_agent: 'nobody', task: 'debug' }, /target_agent 必须是/);
  await bad({ target_agent: 'zcode', task: 'ship' }, /task 必须是/);
  await bad({ target_agent: 'zcode', task: 'debug', prompt: '   ' }, /prompt 不能为空/);
  await bad({ target_agent: 'zcode', task: 'debug', workspace: 'relative' }, /绝对路径/);
  await bad({ target_agent: 'zcode', task: 'debug', access: 'root' }, /access/);
  assert.equal(home.requests().length, 0, '参数错误一次都没有起进程');
  const missing = await callTool(entry, 'get_dispatch_result', { dispatch_id: 'd-nothing' });
  assert.deepEqual([missing.isError, /找不到派发记录/.test(missing.structured.error)], [true, true]);
  const unknown = await callTool(entry, 'cancel_dispatch', {});
  assert.equal(unknown.isError, true);
  assert.equal((await callTool(entry, 'get_dispatch_status', 'not-an-object')).isError, true);
});

test('agent-board-mcp: 阻断——身份不符 / 被派发出来的会话 / Gemini 没有可信桌面列表 / 索引里没有会话 / 路由给自己，都如实带回且不发出任务', needSqlite, async () => {
  const home = setupHome();
  // 入口固定的身份（--primary gemini）与路由（codex）不一致
  const { entry: mismatch } = createServerEntry({ primary: 'gemini', home: home.home, recordsDir: home.recordsDir }, { env: home.env });
  const a = (await callTool(mismatch, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work })).structured;
  assert.deepEqual([a.done, a.status, a.task_sent, a.record.error_code, /不一致/.test(a.summary)], [true, 'blocked', false, 'not_primary_agent', true]);
  // 当前进程本身是被派发出来的执行者
  const dispatched = createDispatchEntry({ home: home.home, env: { ...home.env, AGENT_BOARD_DISPATCHED: 'codex', AGENT_BOARD_DISPATCH_DEPTH: '1' }, entryAgent: 'codex', recordsDir: home.recordsDir });
  const b = (await callTool(dispatched, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work })).structured;
  assert.deepEqual([b.status, b.record.error_code, b.task_sent], ['blocked', 'not_primary_agent', false]);
  // Gemini：client-required 下没有可信的桌面侧列表 → 阻断，不起任何进程
  const entry = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir });
  const g = (await callTool(entry, 'dispatch_agent', { target_agent: 'gemini', task: 'implement', prompt: '写一个函数', workspace: home.work })).structured;
  assert.deepEqual([g.done, g.status, g.task_sent, g.record.error_code, g.record.error_stage], [true, 'blocked', false, 'client_visibility_unconfirmed', '能力探测']);
  assert.match(g.summary, /阻断，任务没有发出（client_visibility_unconfirmed）/);
  // 索引里没有这次会话 → conversation_not_persisted，session/send 一次都不发
  const other = setupHome({ listed: [{ task_id: 'sess_other' }] });
  const absent = createDispatchEntry({ home: other.home, env: other.env, entryAgent: 'codex', recordsDir: other.recordsDir });
  const z = (await callTool(absent, 'dispatch_agent', { target_agent: 'zcode', task: 'implement', prompt: '把测试补上', workspace: other.work })).structured;
  assert.deepEqual([z.done, z.status, z.task_sent, z.record.error_code], [true, 'blocked', false, 'conversation_not_persisted']);
  assert.equal(other.requests().some((row) => row.method === 'session/send'), false);
  const zr = (await callTool(absent, 'get_dispatch_result', { dispatch_id: z.dispatch_id })).structured;
  assert.match(zr.summary, /阻断，任务没有发出（conversation_not_persisted）/);
  assert.equal(typeof zr.next_step, 'string');
  // 路由给自己：不创建派发
  const selfHome = setupHome({ primaryAgent: 'zcode' });
  const self = (await callTool(createDispatchEntry({ home: selfHome.home, env: selfHome.env, entryAgent: 'zcode', recordsDir: selfHome.recordsDir }), 'dispatch_agent', { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: selfHome.work })).structured;
  assert.deepEqual([self.done, self.status, self.record.dispatched, 'native_session_id' in self.record, 'status' in self.record, /不创建派发/.test(self.summary)], [true, 'self-executed', false, false, false, true]);
  assert.equal(selfHome.requests().length, 0);
  assert.equal(home.requests().length, 0, '以上阻断一次都没有起进程');
});

/** 可以手动放行的假适配器：dispatch 一直等，直到按次序放行（release(i)）或被中止（按 cancelled 失败）。 */
function manualAdapter(probe) {
  const waiting = [];
  return {
    async capabilities() { probe.push('probe'); return { available: true }; },
    dispatch(request, { signal }) {
      probe.push('dispatch');
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { code: 'cancelled', taskSent: true }));
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        waiting.push(() => { signal.removeEventListener('abort', onAbort); resolve({ dispatchId: request.dispatchId, targetAgent: request.targetAgent, workspace: request.workspace, status: 'completed', detail: 'done', taskSent: true, nativeSessionId: 'sess_fake_1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index' }); });
      });
    },
    release: (index) => { const release = waiting[index]; assert.ok(release, `第 ${index} 个假派发不存在`); release(); },
    waitingCount: () => waiting.length,
  };
}

test('agent-board-mcp: 长任务不挂服务——dispatch_agent 立刻返回 done=false；期间别的调用照常应答；放行后 result 取到；并发上限；有界收尾', async () => {
  const home = setupHome({ primaryAgent: 'codex' });
  const probe = [];
  const manual = manualAdapter(probe);
  const entry = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir, adapters: { zcode: manual }, maxRunning: 2 });
  const server = createMcpServer({ entry, settleMs: 40, callTimeoutMs: 2_000, log: noLog });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const started = Date.now();
  const first = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'implement', prompt: '写一个函数', workspace: home.work } } });
  const elapsed = Date.now() - started;
  const s = first.result.structuredContent;
  assert.deepEqual([first.result.isError, s.done, s.status, s.task_sent, typeof s.dispatch_id, s.ok], [undefined, false, 'created', false, 'string', null]);
  assert.match(s.next, /不要重复提交/);
  assert.ok(elapsed < 1_500, `dispatch_agent 不应等任务结束（用了 ${elapsed}ms）`);
  assert.equal(entry.runningCount(), 1);
  // 期间 ping / tools/list / 另一次派发都立刻应答
  assert.deepEqual((await server.handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' })).result.tools.length, 3);
  const second = (await server.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'review', prompt: '只读评审', workspace: home.work } } })).result.structuredContent;
  assert.deepEqual([second.done, entry.runningCount()], [false, 2]);
  // 并发上限 2：第三次 busy（isError），不排队
  const third = await server.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'review', prompt: '只读评审', workspace: home.work } } });
  assert.deepEqual([third.result.isError, /后台派发已满/.test(third.result.structuredContent.error)], [true, true]);
  const dup = await server.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'review', prompt: '只读评审', workspace: home.work, dispatch_id: s.dispatch_id } } });
  assert.equal(/不能带 dispatch_id/.test(dup.result.structuredContent.error), true, '派发 ID 也不能自报');
  // 进行中：status done=false；result done=false
  const mid = (await server.handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'get_dispatch_status', arguments: { dispatch_id: s.dispatch_id } } })).result.structuredContent;
  assert.deepEqual([mid.done, mid.status, mid.task_sent], [false, 'created', false]);
  const midResult = (await server.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_dispatch_result', arguments: { dispatch_id: s.dispatch_id } } })).result.structuredContent;
  assert.deepEqual([midResult.done, /还在进行中/.test(midResult.summary)], [false, true]);
  // 放行第一个：result 取到最终结果；只有状态与摘要
  manual.release(0);
  const done = await settled(entry, s.dispatch_id);
  assert.equal(done.status, 'completed');
  const final = (await server.handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_dispatch_result', arguments: { dispatch_id: s.dispatch_id } } })).result.structuredContent;
  assert.deepEqual([final.done, final.status, final.detail, final.summary], [true, 'completed', 'done', '已完成（会话 sess_fake_1，已在目标客户端的列表里确认）：done']);
  assert.doesNotMatch(JSON.stringify(final), /写一个函数|被派发的执行任务/);
  assert.deepEqual(probe, ['probe', 'dispatch', 'probe', 'dispatch']);
  // 有界收尾：中止还在跑的第二个（按 cancelled 失败记，任务按已发出处理，不虚报）
  const left = await server.close({ timeoutMs: 2_000 });
  assert.equal(left, 0);
  const secondRecord = entry.result(second.dispatch_id);
  assert.deepEqual([secondRecord.status, secondRecord.errorCode, secondRecord.taskSent], ['failed', 'cancelled', true]);
  assert.equal(entry.runningCount(), 0);
});

test('agent-board-mcp: 工具处理超过上限 → 按超时应答，服务继续可用；适配器抛错不透出原文；收尾不等不理会中止的适配器', async () => {
  const home = setupHome();
  const stuck = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir, adapters: { zcode: { capabilities: () => new Promise(() => {}), dispatch: async () => { throw new TypeError('SECRET boom'); } } } });
  // 等结论的时间比调用上限长：按超时应答，后台任务不受影响
  const server = createMcpServer({ entry: stuck, settleMs: 5_000, callTimeoutMs: 80, log: noLog });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const started = Date.now();
  const slow = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'implement', prompt: '写一个函数', workspace: home.work } } });
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual([slow.result.isError, slow.result.structuredContent.error, /不要直接重发/.test(slow.result.content[0].text)], [true, 'timeout', true]);
  assert.deepEqual((await server.handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {}, '超时之后服务仍然应答');
  // 适配器不理会中止：收尾最多等 timeoutMs，如实返回还在跑的个数
  const left = await server.close({ timeoutMs: 50 });
  assert.equal(left, 1);
  assert.equal(stuck.runningCount(), 1);
  // 立刻应答的适配器抛错：核心记成 failed（adapter_error），原文不透出
  const boom = createMcpServer({ entry: createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir, adapters: { zcode: { capabilities: async () => ({ available: true }), dispatch: async () => { throw new TypeError('SECRET boom'); } } } }), settleMs: 20, log: noLog });
  await boom.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const failed = await boom.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'implement', prompt: '写一个函数', workspace: home.work } } });
  const f = failed.result.structuredContent;
  assert.deepEqual([f.done, f.status, f.record.error_code, f.task_sent], [true, 'failed', 'adapter_error', true]);
  assert.doesNotMatch(JSON.stringify(failed), /SECRET/);
  assert.equal(CALL_TIMEOUT_MS, 15_000);
});

test('agent-board-mcp: 模型 / 推理强度——请求没给时按同目标的路由补齐（经真实适配器发到假 app-server）；显式给的优先；不跨目标照搬', needSqlite, async () => {
  const home = setupHome();
  // 路由：排查派给 ZCode（glm-5.4 / low），评审派给 Codex（gpt-x / high）；实现没有改模型
  fs.writeFileSync(home.planFile, JSON.stringify({ primaryAgent: 'codex', effective: {
    debug: { agent: 'zcode', model: 'glm-5.4', effort: 'low' },
    review: { agent: 'codex', model: 'gpt-x', effort: 'high' },
    implement: { agent: 'zcode', model: null, effort: null },
  } }));
  const entry = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir });
  const setModels = () => home.requests().filter((row) => row.method === 'session/setModel').map((row) => row.params.model);
  // 没给 model / effort：按路由补 glm-5.4 / low，真的发到 session/setModel
  const routed = (await callTool(entry, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work })).structured;
  assert.deepEqual([routed.status, routed.task_sent, routed.record.model, routed.record.effort], ['completed', true, 'glm-5.4', 'low']);
  assert.deepEqual(setModels(), [{ providerId: 'new-provider', modelId: 'glm-5.4', options: { reasoningLevel: 'low' } }]);
  // 显式给的优先：模型和强度各自独立
  home.resetLog();
  const explicit = (await callTool(entry, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', model: 'glm-5.3', effort: 'high', prompt: '只读分析', workspace: home.work })).structured;
  assert.deepEqual([explicit.status, explicit.record.model, explicit.record.effort, setModels()], ['completed', 'glm-5.3', 'high', [{ providerId: 'new-provider', modelId: 'glm-5.3', options: { reasoningLevel: 'high' } }]]);
  home.resetLog();
  const modelOnly = (await callTool(entry, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', model: 'glm-5.3', prompt: '只读分析', workspace: home.work })).structured;
  assert.deepEqual([modelOnly.status, modelOnly.record.effort, setModels()], ['completed', 'low', [{ providerId: 'new-provider', modelId: 'glm-5.3', options: { reasoningLevel: 'low' } }]], '只给了模型：强度仍按同目标的路由补');
  // 目标 ZCode 但路由把评审派给 Codex：不把 Codex 的模型照搬过来，也不 setModel
  home.resetLog();
  const cross = (await callTool(entry, 'dispatch_agent', { target_agent: 'zcode', task: 'review', prompt: '只读评审', workspace: home.work })).structured;
  assert.deepEqual([cross.status, cross.record.model, cross.record.effort, setModels()], ['completed', undefined, undefined, []]);
  // 路由里这个任务没改模型（空串 / null）：不补
  home.resetLog();
  const plain = (await callTool(entry, 'dispatch_agent', { target_agent: 'zcode', task: 'implement', access: 'write', prompt: '写一个函数', workspace: home.work })).structured;
  assert.deepEqual([plain.status, plain.record.model, plain.record.effort, setModels()], ['completed', undefined, undefined, []]);
  assert.equal(await entry.close(), 0);
});

test('agent-board-mcp: 派发记录一开始就写不进去 → 不建任务、不起进程，如实回 record_unavailable；入口没带身份（绕过 createServerEntry 直接建）→ 发送前阻断', needSqlite, async () => {
  const home = setupHome();
  // 记录目录的父路径是个普通文件：初始记录落不了盘
  const blocker = path.join(home.home, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const { entry: noRecords } = createServerEntry({ primary: 'codex', home: home.home, recordsDir: path.join(blocker, 'records') }, { env: home.env });
  const server = createMcpServer({ entry: noRecords, settleMs: 40, log: noLog });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const out = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work } } });
  const s = out.result.structuredContent;
  assert.deepEqual([out.result.isError, s.ok, s.done, s.status, s.dispatch_id ?? null, s.task_sent], [undefined, false, true, 'blocked', null, false], out.result.content[0].text);
  assert.deepEqual([s.error_code, s.record.error_code, s.record.error_stage, s.record.task_sent], ['record_unavailable', 'record_unavailable', '发送前校验', false]);
  assert.match(s.summary, /阻断，任务没有发出（record_unavailable）/);
  assert.match(out.result.content[0].text, /不要直接重发|不要原样重发|记录/);
  assert.equal(home.requests().length, 0, '记录写不进去：一次进程都没起');
  assert.equal(noRecords.runningCount(), 0);
  assert.equal(fs.existsSync(path.join(blocker, 'records')), false);
  assert.equal(await server.close({ timeoutMs: 1_000 }), 0);
  // 旧宿主绕过 createServerEntry、直接建没带身份的入口：核心在发送前按 not_primary_agent 阻断，任务没有发出
  const bare = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir });
  const noIdentity = createMcpServer({ entry: bare, settleMs: 40, log: noLog });
  const started = (await callTool(bare, 'dispatch_agent', { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work })).structured;
  const record = await settled(bare, started.dispatch_id);
  assert.deepEqual([record.status, record.errorCode, record.errorStage, record.taskSent, 'nativeSessionId' in record], ['blocked', 'not_primary_agent', '调用方校验', false, false]);
  assert.equal(home.requests().length, 0);
  assert.equal(await noIdentity.close({ timeoutMs: 1_000 }), 0);
});

test('agent-board-mcp: toWire / isDone / parseArgs / createServerEntry 的边界（注册必须带 --primary）', async () => {
  assert.deepEqual(toWire({ dispatchId: 'd-1', nativeSessionId: 's', clientVisibility: 'confirmed', prompt: 'SECRET', status: 'completed' }), { dispatch_id: 'd-1', native_session_id: 's', client_visibility: 'confirmed', status: 'completed' });
  assert.deepEqual([isDone(null), isDone({ status: 'running' }), isDone({ status: 'blocked' }), isDone({ reason: 'self-executed' })], [false, false, true, true]);
  assert.deepEqual(parseArgs(['--primary', 'codex', '--max-running=2']), { primary: 'codex', home: null, recordsDir: null, maxRunning: 2, help: false });
  assert.throws(() => parseArgs(['--primary']), /缺少取值/);
  assert.throws(() => parseArgs(['--bogus']), /未知参数/);
  assert.throws(() => createServerEntry({ primary: 'nobody' }, { env: CLEAN_ENV }), (err) => err.exit === 2 && /--primary 必须是注册表里的 Agent/.test(err.message));
  // 注册时缺 --primary（没给 / 空白）：不建入口、不起服务；提示写明这是本机编排约定、不是操作系统级鉴权
  for (const options of [{}, { primary: '' }, { primary: '   ' }, { maxRunning: 2 }, { home: '/nonexistent-home' }]) {
    assert.throws(() => createServerEntry(options, { env: CLEAN_ENV }), (err) => err.exit === 2 && /缺少 --primary/.test(err.message) && /本机的编排约定，不是操作系统级鉴权/.test(err.message), JSON.stringify(options));
  }
  assert.throws(() => createServerEntry({ primary: 'codex', maxRunning: 0 }, { env: CLEAN_ENV }), (err) => err.exit === 2 && /--max-running/.test(err.message));
  const { primary, entry } = createServerEntry({ primary: 'zcode', home: '/nonexistent-home', recordsDir: null }, { env: CLEAN_ENV });
  assert.deepEqual([primary, entry.runningCount()], ['zcode', 0]);
  // 注册的身份原样固定进入口上下文（规范化后由核心与路由比对）；不从路由里读
  assert.deepEqual([(await entry.context()).entryAgent, (await entry.context()).primaryAgent], ['zcode', null]);
  const { entry: spaced } = createServerEntry({ primary: ' Codex ', home: '/nonexistent-home', recordsDir: null }, { env: CLEAN_ENV });
  assert.equal((await spaced.context()).entryAgent, 'codex');
});

test('agent-board-mcp: serve()——按行应答、解析错误 -32700、输入结束有界退出；stdout 只有 JSON-RPC', async () => {
  const home = setupHome();
  const entry = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'codex', recordsDir: home.recordsDir, adapters: {} });
  const server = createMcpServer({ entry, log: noLog });
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', (chunk) => { text += chunk; });
  const serving = serve({ input, output, server, log: noLog });
  input.write('not json\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_dispatch_status', arguments: { dispatch_id: 'd-x' } } })}\n`);
  input.write('\n');
  input.end();
  const summary = await serving;
  assert.deepEqual([summary.parseErrors, summary.pending, summary.left], [1, 0, 0]);
  const lines = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.error?.code ?? line.id), [-32700, 1, 2]);
  assert.equal(lines[1].result.protocolVersion, '2025-06-18');
  assert.equal(lines[2].result.isError, true);
  assert.equal(text.startsWith('{"jsonrpc"'), true);
});

test('agent-board-mcp: 真实子进程（stdio）——initialize → tools/list → dispatch_agent → 轮询 → 关闭 stdin 正常退出；--primary 与路由不一致即阻断', needSqlite, async () => {
  const home = setupHome();
  const help = spawn(process.execPath, [MCP, '--help'], { env: home.env });
  let helpText = '';
  help.stdout.on('data', (chunk) => { helpText += chunk; });
  await new Promise((resolve) => { help.on('exit', resolve); });
  assert.deepEqual([help.exitCode, /dispatch_agent \/ get_dispatch_status \/ get_dispatch_result/.test(helpText)], [0, true]);
  const bad = spawn(process.execPath, [MCP, '--primary', 'nobody'], { env: home.env });
  await new Promise((resolve) => { bad.on('exit', resolve); });
  assert.equal(bad.exitCode, 2);
  // 注册时不带 --primary：退出码 2，不进入服务（不回 initialize）
  for (const args of [[], ['--home', home.home], ['--primary', '', '--home', home.home]]) {
    const noPrimary = spawn(process.execPath, [MCP, ...args], { env: home.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let errText = '';
    let outText = '';
    noPrimary.stderr.on('data', (chunk) => { errText += chunk; });
    noPrimary.stdout.on('data', (chunk) => { outText += chunk; });
    noPrimary.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const code = await new Promise((resolve) => { noPrimary.on('exit', resolve); });
    assert.deepEqual([code, outText, /缺少 --primary/.test(errText)], [2, '', true], errText);
  }
  const run = (args, primaryEnv = home.env) => {
    const child = spawn(process.execPath, [MCP, ...args, '--home', home.home, '--records-dir', path.join(home.home, 'mcp-records')], { env: primaryEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const queue = [];
    const waiters = [];
    let buffer = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(message); else queue.push(message);
      }
    });
    const exited = new Promise((resolve) => { child.on('exit', (code) => resolve(code)); });
    const next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => { waiters.push({ resolve, reject }); }));
    const send = (message) => { child.stdin.write(`${JSON.stringify(message)}\n`); };
    return { child, send, next, exited, stderr: () => stderr };
  };
  const mcp = run(['--primary', 'codex']);
  mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  const init = await mcp.next();
  assert.deepEqual([init.id, init.result.protocolVersion, init.result.serverInfo.name], [1, '2025-06-18', 'agent-board']);
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual((await mcp.next()).result.tools.map((tool) => tool.name), [...TOOL_NAMES]);
  mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work, primary_agent: 'codex' } } });
  const refused = await mcp.next();
  assert.deepEqual([refused.id, refused.result.isError, /不能带 primary_agent/.test(refused.result.content[0].text)], [3, true, true]);
  mcp.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: home.work } } });
  const dispatched = (await mcp.next()).result.structuredContent;
  assert.deepEqual([dispatched.done, dispatched.status, dispatched.primary_agent, dispatched.task_sent], [true, 'completed', 'codex', true]);
  mcp.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_dispatch_result', arguments: { dispatch_id: dispatched.dispatch_id } } });
  const result = (await mcp.next()).result.structuredContent;
  assert.deepEqual([result.done, result.status, result.native_session_id], [true, 'completed', 'sess_fake_1']);
  mcp.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_dispatch_status', arguments: { dispatch_id: 'd-missing' } } });
  assert.equal((await mcp.next()).result.isError, true);
  mcp.child.stdin.end();
  assert.equal(await mcp.exited, 0, mcp.stderr());
  assert.equal(home.requests().find((row) => row.started).dispatched, 'codex');
  for (const file of fs.readdirSync(path.join(home.home, 'mcp-records'))) assert.doesNotMatch(fs.readFileSync(path.join(home.home, 'mcp-records', file), 'utf8'), /只读分析|被派发的执行任务/);
  // --primary 与路由不一致：每次派发都阻断，任务不发出
  const other = setupHome();
  const mismatch = run(['--primary', 'gemini'], other.env);
  mismatch.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await mismatch.next();
  mismatch.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dispatch_agent', arguments: { target_agent: 'zcode', task: 'debug', prompt: '只读分析', workspace: other.work } } });
  const blocked = (await mismatch.next()).result.structuredContent;
  assert.deepEqual([blocked.status, blocked.record.error_code, blocked.task_sent], ['blocked', 'not_primary_agent', false]);
  mismatch.child.stdin.end();
  assert.equal(await mismatch.exited, 0);
  assert.equal(other.requests().length, 0);
  assert.equal(CLEAN_ENV.AGENT_BOARD_DISPATCHED, undefined);
});
