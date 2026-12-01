/**
 * native-dispatch.mjs 自测：node --test test/
 * 统一派发模型（DispatchRequest / DispatchResult）、缺省只读、有效可见性、可信调用上下文、主 Agent 自己执行不派发、
 * client-required 闸门、结果绑定原请求、错误原文不外泄。
 * 适配器全部是假的，不启动任何真实 Agent，不读任何真实文件（可信上下文由 dispatch-trust.test.mjs 用假 HOME 另测）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_VISIBLE, CLIENT_REQUIRED, CLIENT_VISIBILITY, DispatchError, RESULT_STATUS, VISIBILITY_MODES,
  applyVisibilityGate, checkDispatchTrust, createDispatchRequest, createDispatchResult, dispatchWithAdapter, redactSecrets, resendSafe,
  visibilityGate,
} from '../native-dispatch.mjs';

const SECRET = 'sk-live-SECRET0123456789abcdef';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.eyJzaWduIjoiYWJjZGVmZ2hpamtsbW5vcCJ9';
const base = {
  primaryAgent: 'codex', targetAgent: 'zcode', taskType: 'implement',
  title: '加一个 /api/ping 接口', prompt: '在 server.mjs 里加一个 /api/ping，补测试', workspace: '/tmp/board-ws',
};
const request = (extra = {}) => createDispatchRequest({ ...base, ...extra });
/** 可信调用上下文：真实入口由 dispatch-trust.mjs 从分工路由配置与环境变量解析；测试直接给一份「Codex 是当前主 Agent」的。 */
const trust = (extra = {}) => ({ primaryAgent: 'codex', dispatchedBy: null, dispatchDepth: 0, entryAgent: null, ...extra });
const run = (req, adapters, options = {}) => dispatchWithAdapter(req, adapters, { trust: trust(), ...options });

/** 只记录调用次数、按脚本返回的假适配器。它的「桌面侧会话列表」也是假的（fake-desktop-index），只用来测闸门逻辑。 */
function fakeAdapter(overrides = {}) {
  const calls = { capabilities: 0, dispatch: 0, last: null, options: null };
  const adapter = {
    capabilities: () => { calls.capabilities += 1; return { available: true, protocol: 'fake', sessionKind: 'session' }; },
    dispatch: async (req, options) => {
      calls.dispatch += 1; calls.last = req; calls.options = options;
      return { ...okResult(req), status: 'created', taskSent: true };
    },
    ...overrides,
  };
  return { adapter, calls };
}
const okResult = (req, extra = {}) => ({ dispatchId: req.dispatchId, targetAgent: req.targetAgent, workspace: req.workspace, nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'fake-desktop-index', status: 'created', ...extra });
const noEcho = (err, extra) => Object.entries(extra).filter(([, value]) => typeof value === 'string' && value.trim() !== '' && err.message.includes(value.trim())).map(([field]) => `${field} 的原值不该出现在错误里：${err.message}`);

test('native-dispatch: createDispatchRequest 规范化字段并生成派发 ID；默认 client-required；访问级别缺省只读，只有明确的 access:write 才授权写入', () => {
  const req = request({ primaryAgent: ' Codex ', taskType: ' Implement ', title: '  加接口  ', dispatchId: undefined });
  assert.match(req.dispatchId, /^d-[0-9a-z]+-[0-9a-z]{4,}$/);
  assert.deepEqual([req.primaryAgent, req.targetAgent, req.taskType, req.title, req.visibility, req.access], ['codex', 'zcode', 'implement', '加接口', 'client-required', 'read-only']);
  assert.deepEqual([req.model, req.effort], [null, null]);
  assert.ok(Object.isFrozen(req));
  assert.equal(request({ taskType: 'review' }).access, 'read-only', '评审默认只读');
  assert.equal(request({ taskType: 'debug' }).access, 'read-only', '排查默认只读：不因为任务类型悄悄放开写入');
  assert.equal(request({ access: 'write' }).access, 'write', '只有明确写 access:write 才授权写入');
  assert.equal(request({ taskType: 'review', access: 'write' }).access, 'write', '显式指定优先');
  assert.equal(request({ model: 'gpt-5.1-codex-max', effort: 'high', visibility: 'board-visible', dispatchId: 'd-custom-1' }).dispatchId, 'd-custom-1', '合法的调用方 ID 原样保留');
  assert.deepEqual([...VISIBILITY_MODES], ['client-required', 'board-visible']);
  assert.equal(CLIENT_REQUIRED, 'client-required');
  assert.deepEqual([...RESULT_STATUS], ['created', 'running', 'completed', 'blocked', 'failed']);
  assert.deepEqual([...CLIENT_VISIBILITY], ['created', 'confirmed', 'unconfirmed']);
  // 主 Agent 派给自己在请求层是合法的（由 dispatchWithAdapter 判定自己执行）
  assert.equal(request({ targetAgent: 'codex' }).targetAgent, 'codex');
});

test('native-dispatch: 不认识的 Agent、非法任务类型 / 标题 / 提示词 / 工作区 / 模型 / 推理强度 / 可见性一律拒绝（request_invalid），不抛原生类型错误，也不回显原始字段内容', () => {
  const rejected = [
    { targetAgent: 'nope' }, { targetAgent: '' }, { targetAgent: null }, { targetAgent: SECRET }, { primaryAgent: 'claude' }, { primaryAgent: ['codex'] }, { primaryAgent: JWT },
    { taskType: 'orchestrate' }, { taskType: '' }, { taskType: null },
    { title: '' }, { title: '   ' }, { title: null }, { title: 'x'.repeat(201) }, { title: 42 },
    { prompt: '' }, { prompt: '  \n' }, { prompt: null }, { prompt: {} }, { prompt: 'x'.repeat(500_000) },
    { workspace: 'relative/path' }, { workspace: '' }, { workspace: null }, { workspace: '/tmp/a\0b' },
    { model: 'gpt 5' }, { model: 'a;rm -rf' }, { model: '$(x)' }, { model: 5 }, { model: JWT },
    { effort: 'very high' }, { effort: 'x'.repeat(30) }, { effort: 3 },
    { visibility: 'any' }, { visibility: '' }, { access: 'root' },
    { dispatchId: 'bad id' }, { dispatchId: '../x' }, { dispatchId: 42 },
  ];
  for (const extra of rejected) {
    let caught = null;
    try { request(extra); } catch (err) { caught = err; }
    assert.ok(caught instanceof DispatchError, `${JSON.stringify(extra)} 应抛 DispatchError，实际 ${caught}`);
    assert.equal(caught.code, 'request_invalid');
    assert.match(caught.message, /[\u4e00-\u9fa5]/, '错误说明是中文');
    assert.deepEqual(noEcho(caught, extra), [], '输入校验错误不回显任意原始字段内容');
    assert.equal(caught.message.includes('SECRET'), false);
    assert.equal(caught.message.includes('eyJhbGci'), false);
  }
  assert.throws(() => createDispatchRequest(null), DispatchError);
  assert.throws(() => createDispatchRequest('codex'), DispatchError);
  assert.throws(() => request({ targetAgent: 'nope' }), /不认识目标 Agent/, '写明是哪个字段不合法');
  assert.throws(() => request({ targetAgent: 'nope' }), /antigravity、codex、zcode、gemini/, '列出可用值');
  assert.throws(() => request({ primaryAgent: 'nope' }), /不认识主 Agent/);
  assert.throws(() => request({ title: 'x'.repeat(201) }), /标题超过 200 个字符/);
  assert.throws(() => request({ title: 42 }), /标题必须是字符串（收到 数字（42））/);
});

test('native-dispatch: createDispatchResult 补齐默认值并校验不变量；阻断 / 失败必须带原因码与说明；未知字段与疑似凭据不会混进结果', () => {
  const minimal = createDispatchResult({ dispatchId: 'd-1', targetAgent: 'codex', workspace: '/x' });
  assert.deepEqual(minimal, {
    dispatchId: 'd-1', targetAgent: 'codex', workspace: '/x', status: 'created',
    nativeSessionId: null, nativeSessionKind: null, clientVisibility: null,
    dispatched: true, taskSent: false, pendingClientConfirmation: false,
  });
  assert.ok(Object.isFrozen(minimal));
  const full = createDispatchResult({ dispatchId: 'd-2', targetAgent: 'gemini', workspace: '/x', status: 'completed', nativeSessionId: 'c-9', nativeSessionKind: 'conversation', clientVisibility: 'confirmed', visibilitySource: 'desktop-index:test', taskSent: true, model: 'gemini-3-pro', effort: 'high', nativeTurnId: 't-1', protocol: 'gemini-acp', prompt: '不应出现', apiKey: 'sk-should-not-leak', detail: '完成' });
  assert.deepEqual([full.status, full.nativeSessionId, full.nativeSessionKind, full.clientVisibility, full.visibilitySource, full.taskSent, full.model, full.effort, full.nativeTurnId, full.protocol, full.detail], ['completed', 'c-9', 'conversation', 'confirmed', 'desktop-index:test', true, 'gemini-3-pro', 'high', 't-1', 'gemini-acp', '完成']);
  assert.equal('prompt' in full, false);
  assert.equal(JSON.stringify(full).includes('should-not-leak'), false);

  // 文字字段里夹带疑似凭据（适配器把协议 / 进程输出抄进来了）：只换成「已隐去」，其余文字保留
  const scrubbed = createDispatchResult({ dispatchId: 'd-2b', targetAgent: 'gemini', workspace: '/x', detail: `服务端说 ${SECRET} 不能用`, nextStep: `带上 Authorization: Bearer ${JWT} 再试`, protocol: 'gemini-acp', model: 'gemini-3-pro' });
  assert.deepEqual([scrubbed.detail, scrubbed.nextStep], ['服务端说 [已隐去] 不能用', '带上 Authorization: Bearer [已隐去] 再试']);
  assert.equal(redactSecrets('postgres://user:SECRET-PASS-1234@example.com/db'), 'postgres://[已隐去]example.com/db', '连接串里的口令');
  assert.equal(redactSecrets('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'), '[已隐去]');
  assert.equal(redactSecrets('会话 3f2a9c1e-7b4d-4c8e-9a10-5d6e7f8a9b0c · 退出码 1'), '会话 3f2a9c1e-7b4d-4c8e-9a10-5d6e7f8a9b0c · 退出码 1', '会话 ID 与退出码不是凭据');

  const blocked = createDispatchResult({ dispatchId: 'd-3', targetAgent: 'gemini', workspace: '/x', status: 'blocked', errorCode: 'conversation_not_persisted', errorMessage: 'Gemini · 创建原生会话：…', errorStage: '创建原生会话', nextStep: '打开 Gemini 客户端核对' });
  assert.deepEqual([blocked.status, blocked.errorCode, blocked.errorStage, blocked.nextStep, blocked.dispatched], ['blocked', 'conversation_not_persisted', '创建原生会话', '打开 Gemini 客户端核对', false], '阻断 = 没有派发出去');
  assert.equal(createDispatchResult({ dispatchId: 'd-4', targetAgent: 'codex', workspace: '/x', status: 'failed', errorCode: 'dispatch_failed', errorMessage: 'x', taskSent: true }).dispatched, true, '发出去了才失败：算已派发');
  // 「待客户端确认」只在确实有一个会话可确认时才成立：连会话都没建就谈不上待确认
  assert.equal(createDispatchResult({ dispatchId: 'd-4b', targetAgent: 'gemini', workspace: '/x', status: 'blocked', errorCode: 'client_visibility_unconfirmed', errorMessage: 'x' }).pendingClientConfirmation, false, '没有会话 ID');
  assert.equal(createDispatchResult({ dispatchId: 'd-4c', targetAgent: 'gemini', workspace: '/x', status: 'blocked', errorCode: 'client_visibility_unconfirmed', errorMessage: 'x', nativeSessionId: 'c-1', nativeSessionKind: 'conversation' }).pendingClientConfirmation, true, '有会话 ID');

  const inconsistent = [
    { dispatchId: 'd-5', targetAgent: 'nope', workspace: '/x' }, { dispatchId: 'd-5', targetAgent: 'codex', workspace: 'relative' },
    { dispatchId: 'bad id', targetAgent: 'codex', workspace: '/x' }, { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', status: 'paused' },
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', nativeSessionKind: 'thread' }, '有类型没 ID',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'tab' }, '类型不认识',
    { dispatchId: 'd-5', targetAgent: 'gemini', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'thread' }, '会话类型要和目标端对得上（Gemini 是 conversation）',
    { dispatchId: 'd-5', targetAgent: 'zcode', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'conversation' }, 'ZCode 是 session',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', clientVisibility: 'confirmed' }, '可见性没有会话 ID',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'thread', clientVisibility: 'visible' }, '可见性取值不认识',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', status: 'blocked' }, '阻断没原因码',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', status: 'blocked', errorCode: 'made_up_code', errorMessage: 'x' }, '原因码不在集合里',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', status: 'blocked', errorCode: 'cli_missing' }, '阻断没说明',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', status: 'failed', errorCode: 'dispatch_failed', errorMessage: '' }, '说明为空',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', status: 'completed', errorCode: 'cli_missing', errorMessage: 'x' }, '成功状态不能带原因码',
  ];
  inconsistent.forEach((input, index) => {
    if (typeof input === 'string') return; // 每条非法输入后面跟一行说明
    const note = inconsistent[index + 1];
    assert.throws(() => createDispatchResult(input), DispatchError, typeof note === 'string' ? note : JSON.stringify(input));
  });
});

test('native-dispatch: 路由给主 Agent 自己的任务不创建派发——不调用适配器，返回 dispatched:false 与 self-executed（可信上下文过了才谈得上自己执行）', async () => {
  const { adapter, calls } = fakeAdapter();
  const req = request({ targetAgent: 'codex' });
  const result = await run(req, { codex: adapter, zcode: adapter });
  assert.equal(result.dispatched, false);
  assert.equal(result.reason, 'self-executed');
  assert.equal(result.nativeSessionId, undefined);
  assert.equal('status' in result, false, '自己执行不是一个派发结果');
  assert.deepEqual([result.primaryAgent, result.targetAgent, result.taskType, result.dispatchId], ['codex', 'codex', 'implement', req.dispatchId]);
  assert.match(result.note, /Codex/);
  assert.deepEqual(calls, { capabilities: 0, dispatch: 0, last: null, options: null });
  // 四个 Agent 都一样：Gemini 当主 Agent 时派给自己同样不派发
  const gemini = await dispatchWithAdapter(request({ primaryAgent: 'gemini', targetAgent: 'gemini' }), { gemini: adapter }, { trust: trust({ primaryAgent: 'gemini' }) });
  assert.deepEqual([gemini.dispatched, gemini.reason, calls.dispatch], [false, 'self-executed', 0]);
  // 没有可信上下文：连「自己执行」的结论也不给
  const noTrust = await dispatchWithAdapter(req, { codex: adapter });
  assert.deepEqual([noTrust.status, noTrust.errorCode, noTrust.dispatched, noTrust.reason], ['blocked', 'not_primary_agent', false, undefined]);
});

test('native-dispatch: 没有目标适配器、能力探测不可用、探测抛错——全部阻断且绝不调用 dispatch，错误说明包含目标、阶段与下一步，不带原始报错正文', async () => {
  const req = request({ targetAgent: 'gemini' });
  const none = await run(req, { codex: fakeAdapter().adapter });
  assert.equal(none.status, 'blocked');
  assert.equal(none.errorCode, 'adapter_missing');
  assert.equal(none.dispatched, false);
  assert.equal(none.taskSent, false);
  assert.match(none.errorMessage, /^Gemini · 能力探测：/, '以目标 Agent 与阶段开头');
  assert.match(none.errorMessage, /下一步：/, '写明下一步');
  assert.equal(none.nativeSessionId, null);

  const missing = fakeAdapter({ capabilities: () => ({ available: false, protocol: 'gemini-acp', sessionKind: 'conversation', errorCode: 'cli_missing', errorStage: '能力探测', detail: '找不到 Gemini.app/Contents/Helpers/agy', nextStep: '安装 Gemini 桌面端' }) });
  const r1 = await run(req, { gemini: missing.adapter });
  assert.deepEqual([r1.status, r1.errorCode, r1.dispatched, r1.taskSent, missing.calls.dispatch], ['blocked', 'cli_missing', false, false, 0]);
  assert.match(r1.errorMessage, /agy/, '带上适配器自己组织的细节');
  assert.match(r1.errorMessage, /安装 Gemini 桌面端/, '用适配器给的下一步');
  assert.equal(r1.errorStage, '能力探测');

  const throwing = fakeAdapter({ capabilities: () => { throw new Error(`spawn agy EACCES token=${SECRET}`); } });
  const r2 = await run(req, { gemini: throwing.adapter });
  assert.deepEqual([r2.status, r2.errorCode, throwing.calls.dispatch], ['blocked', 'protocol_unsupported', 0]);
  assert.match(r2.errorMessage, /能力探测时出错（Error）/, '只说错误的类型');
  assert.equal(r2.errorMessage.includes('EACCES'), false, '原始报错正文不进结果');

  // 适配器给的细节里夹了疑似凭据：换成「已隐去」
  const leaky = fakeAdapter({ capabilities: () => ({ available: false, errorCode: 'auth_unavailable', detail: `服务端回：${SECRET}`, nextStep: '重新登录' }) });
  const r3 = await run(req, { gemini: leaky.adapter });
  assert.match(r3.errorMessage, /目标端未登录或认证不可用（服务端回：\[已隐去\]）。下一步：重新登录/);
  assert.equal(JSON.stringify(r3).includes('SECRET'), false);

  // 能力探测说可用但没给 errorCode 时按协议不可用处理，不伪造成功
  const vague = fakeAdapter({ capabilities: () => ({ available: false }) });
  assert.equal((await run(req, { gemini: vague.adapter })).errorCode, 'protocol_unsupported');
});

test('native-dispatch: 适配器给出已确认的原生会话时结果原样通过，并带上请求里的派发 ID / 目标 / 工作区', async () => {
  const { adapter, calls } = fakeAdapter();
  const req = request({ model: 'glm-5.4', effort: 'high' });
  const progress = [];
  const result = await run(req, { zcode: adapter });
  assert.deepEqual([result.dispatchId, result.targetAgent, result.workspace, result.status, result.nativeSessionId, result.nativeSessionKind, result.clientVisibility, result.visibilitySource, result.taskSent], [req.dispatchId, 'zcode', '/tmp/board-ws', 'created', 'fake-1', 'session', 'confirmed', 'fake-desktop-index', true]);
  assert.equal(result.errorCode, undefined);
  assert.equal(calls.last.dispatchId, req.dispatchId, '适配器收到的是同一个请求');
  assert.deepEqual([calls.last.model, calls.last.effort], ['glm-5.4', 'high']);
  assert.deepEqual([calls.options.onProgress, calls.options.signal], [null, null], '不传进度回调 / 取消信号时适配器收到空');
  // 进度回调与取消信号原样交给适配器（后台运行靠它们记派发记录、停止派发）
  const controller = new AbortController();
  await run(req, { zcode: adapter }, { onProgress: (row) => progress.push(row), signal: controller.signal });
  assert.deepEqual([typeof calls.options.onProgress, calls.options.signal], ['function', controller.signal]);
  assert.deepEqual(progress, [], '适配器自己决定要不要回调进度');
  // 跑到一半 / 跑完的终态不受影响
  const running = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { status: 'running' }) }).adapter });
  assert.equal(running.status, 'running');
  const done = await run(req, { zcode: fakeAdapter({ dispatch: () => okResult(req, { status: 'completed' }) }).adapter });
  assert.equal(done.status, 'completed', '同步返回的适配器也支持');
});

test('native-dispatch: client-required 闸门——缺原生会话 ID、会话未在目标客户端列表里确认、或「已确认」说不清依据，一律阻断，保留会话 ID 供人工核对', async () => {
  const req = request();
  // 没有 ID，但任务已发出（适配器违反了发送前闸门）：如实说明任务已发出，状态仍不能算成功
  const noId = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => ({ ...okResult(r), nativeSessionId: null, nativeSessionKind: null, clientVisibility: null, visibilitySource: null, taskSent: true }) }).adapter });
  assert.deepEqual([noId.status, noId.errorCode, noId.dispatched, noId.taskSent, noId.nativeSessionId], ['blocked', 'native_session_missing', true, true, null]);
  assert.match(noId.errorMessage, /^ZCode · 结果校验：.*下一步：/s);
  assert.match(noId.errorMessage, /已经发出/, '不能把已发出的任务说成没发');

  for (const visibility of ['unconfirmed', 'created']) {
    const unconfirmed = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: visibility, taskSent: false, status: 'created' }) }).adapter });
    assert.deepEqual([unconfirmed.status, unconfirmed.errorCode, unconfirmed.clientVisibility, unconfirmed.pendingClientConfirmation, unconfirmed.nativeSessionId, unconfirmed.taskSent], ['blocked', 'client_visibility_unconfirmed', visibility, true, 'fake-1', false], `${visibility}：未确认 = 待客户端确认，不是成功`);
    assert.match(unconfirmed.errorMessage, /^ZCode · 结果校验：.*下一步：.*ZCode.*客户端/s, '下一步要指向目标客户端');
    assert.equal(unconfirmed.dispatched, true, '会话确实建了，算已派发');
  }
  // 即使适配器声称已完成，没确认可见也不算成功
  const lied = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: 'unconfirmed', status: 'completed', taskSent: true }) }).adapter });
  assert.equal(lied.status, 'blocked', '不能报告为成功');
  // 只丢一个 confirmed 字符串、不说依据的是哪个桌面侧列表：同样不算证据
  const bare = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { visibilitySource: null, taskSent: true, status: 'completed' }) }).adapter });
  assert.deepEqual([bare.status, bare.errorCode, bare.taskSent], ['blocked', 'client_visibility_unconfirmed', true]);
  assert.match(bare.errorMessage, /没有说明依据/);

  // 看板可见模式：不要求原生会话，普通 CLI 的结果照样通过
  const loose = await run(request({ visibility: 'board-visible' }), { zcode: fakeAdapter({ dispatch: async (r) => ({ dispatchId: r.dispatchId, targetAgent: r.targetAgent, workspace: r.workspace, status: 'completed', taskSent: true }) }).adapter });
  assert.deepEqual([loose.status, loose.errorCode ?? null, loose.nativeSessionId], ['completed', null, null]);
  const looseCreated = await run(request({ visibility: 'board-visible' }), { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: 'created' }) }).adapter });
  assert.equal(looseCreated.status, 'created');
  // 调用方也能按次收紧：即使请求是 board-visible，调用方要求 client-required 时照样闸
  assert.equal((await run(request({ visibility: 'board-visible' }), { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: 'created' }) }).adapter }, { visibility: CLIENT_REQUIRED })).status, 'blocked');
});

test('native-dispatch: 有效可见性在调用适配器之前就合并固定——两边取更严的那个，适配器拿到的请求里就是最终模式', async () => {
  const seen = [];
  const recording = (visibilitySeen) => ({ zcode: fakeAdapter({ dispatch: async (r) => { seen.push(r.visibility); return okResult(r, { clientVisibility: visibilitySeen, status: 'completed', taskSent: true }); } }).adapter });
  // 请求说看板可见，调用方要求 client-required：适配器收到 client-required，它的「未确认」结果被闸成 blocked，而不是先发出去再改口
  const strict = await dispatchWithAdapter(request({ visibility: 'board-visible', access: 'write' }), recording('unconfirmed'), { trust: trust(), visibility: CLIENT_REQUIRED });
  assert.deepEqual([seen, strict.status, strict.errorCode, strict.taskSent], [['client-required'], 'blocked', 'client_visibility_unconfirmed', true]);
  // 请求是 client-required，调用方想放宽成看板可见：不放宽
  const kept = await dispatchWithAdapter(request(), recording('unconfirmed'), { trust: trust(), visibility: BOARD_VISIBLE });
  assert.deepEqual([seen.at(-1), kept.status, kept.clientVisibility], ['client-required', 'blocked', 'unconfirmed']);
  // 两边都是看板可见：才是看板可见
  const loose = await dispatchWithAdapter(request({ visibility: 'board-visible', access: 'write' }), recording('unconfirmed'), { trust: trust(), visibility: BOARD_VISIBLE });
  assert.deepEqual([seen.at(-1), loose.status, loose.clientVisibility], ['board-visible', 'completed', 'unconfirmed']);
  // 调用方没说：沿用请求里的
  await run(request(), recording('confirmed'));
  assert.equal(seen.at(-1), 'client-required');
  await assert.rejects(dispatchWithAdapter(request(), recording('confirmed'), { trust: trust(), visibility: 'whatever' }), DispatchError);
  assert.deepEqual(seen, ['client-required', 'client-required', 'board-visible', 'client-required'], '可见性不合法时根本不调用适配器');
});

test('native-dispatch: client-required 下目标端没有可信的桌面侧会话列表（能力结果 clientRequired.supported=false）——建会话之前就阻断，不调用 dispatch', async () => {
  const gap = fakeAdapter({ capabilities: () => ({ available: true, protocol: 'gemini-acp', sessionKind: 'conversation', clientRequired: { supported: false, reason: 'desktop_index_unavailable', detail: 'agy conversations list 是 CLI 的会话库，不是 Gemini 客户端的列表', nextStep: '改由主 Agent 自己执行' } }) });
  const result = await run(request({ targetAgent: 'gemini' }), { gemini: gap.adapter });
  assert.deepEqual([result.status, result.errorCode, result.errorStage, result.dispatched, result.taskSent, result.nativeSessionId, result.pendingClientConfirmation, gap.calls.dispatch], ['blocked', 'client_visibility_unconfirmed', '能力探测', false, false, null, false, 0]);
  assert.match(result.errorMessage, /^Gemini · 能力探测：无法确认原生会话出现在目标客户端的列表里（agy conversations list 是 CLI 的会话库，不是 Gemini 客户端的列表）。下一步：改由主 Agent 自己执行$/);
  // 看板可见模式不受这条影响
  let looseDispatches = 0;
  const looseAdapter = fakeAdapter({ capabilities: gap.adapter.capabilities, dispatch: async (r) => { looseDispatches += 1; return okResult(r, { nativeSessionKind: 'conversation', status: 'completed' }); } });
  const loose = await run(request({ targetAgent: 'gemini', visibility: 'board-visible', access: 'write' }), { gemini: looseAdapter.adapter });
  assert.deepEqual([loose.status, loose.clientVisibility, looseDispatches], ['completed', 'confirmed', 1]);
  // 没声明 clientRequired 的适配器（Codex / ZCode 以后各自声明）不在这里提前拦，由它们自己的发送前闸门负责
  const silent = fakeAdapter();
  assert.equal((await run(request(), { zcode: silent.adapter })).status, 'created');
});

test('native-dispatch: 可信调用上下文——没有上下文、已被派发的会话、不是当前主 Agent，一律阻断且绝不调用适配器；请求里自报的 primaryAgent 不能替代路由配置', async () => {
  const { adapter, calls } = fakeAdapter();
  const req = request();
  const expectBlocked = (result, detail, input = req) => {
    assert.deepEqual([result.status, result.errorCode, result.errorStage, result.dispatched, result.taskSent, result.dispatchId, result.targetAgent, result.workspace], ['blocked', 'not_primary_agent', '调用方校验', false, false, input.dispatchId, input.targetAgent, '/tmp/board-ws']);
    assert.match(result.errorMessage, /^(ZCode|Gemini) · 调用方校验：当前调用方不是主 Agent，或已在被派发的会话里，不允许派发（/);
    assert.match(result.errorMessage, detail);
    assert.match(result.nextStep, /主 Agent/);
  };
  // 没有可信上下文
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }), /没有可信的调用上下文/);
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: 'codex' }), /没有可信的调用上下文/);
  // 当前进程本身是被派发来的执行者（AGENT_BOARD_DISPATCHED / 深度 > 0）
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ dispatchedBy: 'codex' }) }), /当前会话本身是被派发来的执行者（AGENT_BOARD_DISPATCHED=codex）/);
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ dispatchDepth: 1 }) }), /AGENT_BOARD_DISPATCHED=来源不明/);
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ dispatchedBy: 'x; rm -rf /' }) }), /AGENT_BOARD_DISPATCHED=来源不明/);
  // 分工路由配置里没有（或读不到）主 Agent
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ primaryAgent: null }) }), /分工路由配置里没有当前主 Agent/);
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ primaryAgent: null, problem: '分工路由配置不是合法的 JSON' }) }), /分工路由配置不是合法的 JSON/);
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ primaryAgent: 'claude' }) }), /分工路由配置里的主 Agent 不在注册表里/);
  // 请求自报的主 Agent 与配置不一致：以配置为准
  const forged = request({ primaryAgent: 'gemini' });
  expectBlocked(await dispatchWithAdapter(forged, { zcode: adapter }, { trust: trust() }), /请求里自报的主 Agent（Gemini）与分工路由配置里的（Codex）不一致/, forged);
  const forgedSelf = request({ primaryAgent: 'gemini', targetAgent: 'gemini' });
  expectBlocked(await dispatchWithAdapter(forgedSelf, { gemini: adapter }, { trust: trust() }), /请求里自报的主 Agent（Gemini）/, forgedSelf);
  // 调用入口固定的身份与配置不一致
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ entryAgent: 'zcode' }) }), /调用入口固定的主 Agent（ZCode）与分工路由配置里的（Codex）不一致/);
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ entryAgent: 'claude' }) }), /调用入口固定的主 Agent 不在注册表里/);
  assert.deepEqual(calls, { capabilities: 0, dispatch: 0, last: null, options: null }, '任何一种不可信都不去碰适配器');

  // 对上了才放行；checkDispatchTrust 单独可用
  assert.equal((await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ entryAgent: 'Codex ' }) })).status, 'created', '入口身份经规范化后与配置一致');
  assert.deepEqual(checkDispatchTrust(request({ primaryAgent: 'gemini' }), trust({ primaryAgent: 'gemini', entryAgent: 'gemini' })), { ok: true });
  assert.equal(checkDispatchTrust(req, null).ok, false);
  assert.equal(checkDispatchTrust(req, trust()).ok, true);
});

test('native-dispatch: 适配器抛错或返回畸形 / 冒认的结果——变成绑定原请求的 failed，不向外抛；原因码沿用；错误里不泄露原始报错、调用栈；发出过就不建议重发', async () => {
  const req = request();
  const coded = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw Object.assign(new Error(`未登录：Bearer ${JWT}`), { code: 'auth_unavailable', stage: '会话创建' }); } }).adapter });
  assert.deepEqual([coded.status, coded.errorCode, coded.errorStage, coded.dispatchId, coded.targetAgent, coded.workspace], ['failed', 'auth_unavailable', '会话创建', req.dispatchId, 'zcode', '/tmp/board-ws']);
  assert.match(coded.errorMessage, /^ZCode · 会话创建：目标端未登录或认证不可用。下一步：在目标客户端里登录后重试$/);
  assert.equal(coded.errorMessage.includes('Bearer'), false, '原始报错正文不进结果');
  assert.equal(coded.errorMessage.includes('eyJhbGci'), false);
  assert.equal('stack' in coded, false);
  assert.equal(coded.errorMessage.includes('at '), false);
  assert.deepEqual([resendSafe(coded), coded.taskSent], [true, false], '适配器没说发出过：抛错发生在发送之前，可以重发');

  const plain = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw new Error(`boom ${SECRET}`); } }).adapter });
  assert.equal(plain.errorCode, 'adapter_error');
  assert.equal(plain.status, 'failed');
  assert.match(plain.errorMessage, /^ZCode · 执行派发：原生会话适配器内部错误。下一步：把这个错误反馈给 Agent Board 的维护者$/);
  assert.equal(JSON.stringify(plain).includes('SECRET'), false);
  const sentThenThrew = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw Object.assign(new Error('socket hang up'), { taskSent: true }); } }).adapter });
  assert.deepEqual([sentThenThrew.taskSent, resendSafe(sentThenThrew)], [true, false], '发送超时类：任务可能已经出去了，不自动重发（至多一次）');

  // 身份对得上、但字段不合法：按「发出过它说的那样」保守处理
  const malformed = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { status: 'completed', taskSent: true, nativeSessionKind: 'thread' }) }).adapter });
  assert.deepEqual([malformed.status, malformed.errorCode, malformed.dispatchId, malformed.targetAgent, malformed.taskSent, malformed.errorMessage], ['failed', 'adapter_error', req.dispatchId, 'zcode', true, 'ZCode · 结果校验：原生会话适配器内部错误（适配器返回的结果没有通过校验）。下一步：把这个错误反馈给 Agent Board 的维护者'], '畸形结果也要带上请求里的身份信息');
  assert.equal(resendSafe(malformed), false);

  // 冒认别的派发：派发 ID / 目标 / 工作区任何一个对不上（或根本不是对象），都不采信它的内容（连 taskSent 也不信），结果仍然绑定原请求
  for (const extra of [{ dispatchId: 'd-someone-else' }, { targetAgent: 'gemini' }, { workspace: '/tmp/other-ws' }, { dispatchId: undefined }, [1, 2, 3], null, 'completed']) {
    const hijack = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => (extra && typeof extra === 'object' && !Array.isArray(extra) ? { ...okResult(r), status: 'completed', taskSent: false, nativeSessionId: 'someone-elses-session', ...extra } : extra) }).adapter });
    assert.deepEqual([hijack.status, hijack.errorCode, hijack.errorStage, hijack.dispatchId, hijack.targetAgent, hijack.workspace, hijack.nativeSessionId ?? null, hijack.taskSent, resendSafe(hijack)], ['failed', 'adapter_error', '结果校验', req.dispatchId, 'zcode', '/tmp/board-ws', null, true, false], JSON.stringify(extra) ?? String(extra));
    assert.match(hijack.errorMessage, /与这次派发对不上/);
    assert.match(hijack.errorMessage, /是否已经发出无法确认，不要直接重发/);
    assert.match(hijack.nextStep, /打开目标客户端核对/);
  }
  // 目标 Agent 只是大小写 / 空白不同：规范化后一致，照样接受并绑定
  const normalized = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { targetAgent: ' ZCODE ', status: 'completed' }) }).adapter });
  assert.deepEqual([normalized.status, normalized.targetAgent], ['completed', 'zcode']);

  // 阻断 / 失败的适配器结果不会被闸门二次改写
  const preBlocked = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => ({ ...okResult(r), status: 'blocked', errorCode: 'model_unavailable', errorMessage: 'ZCode · 设置模型：指定的模型在目标端不可选。下一步：换一个模型', nativeSessionId: null, nativeSessionKind: null, clientVisibility: null, visibilitySource: null }) }).adapter });
  assert.deepEqual([preBlocked.status, preBlocked.errorCode], ['blocked', 'model_unavailable']);
  assert.match(preBlocked.errorMessage, /设置模型/);
  assert.equal(resendSafe(preBlocked), true);
});

test('native-dispatch: resendSafe 只对「任务确实没有发出、也没有等待客户端确认的会话」的阻断 / 失败放行', () => {
  assert.equal(resendSafe({ status: 'blocked', taskSent: false, pendingClientConfirmation: false }), true);
  assert.equal(resendSafe({ status: 'failed', taskSent: false, pendingClientConfirmation: false }), true);
  assert.equal(resendSafe({ status: 'blocked', taskSent: true, pendingClientConfirmation: false }), false, '发出过（含发送超时）');
  assert.equal(resendSafe({ status: 'blocked', taskSent: false, pendingClientConfirmation: true }), false, '有会话等人工确认');
  assert.equal(resendSafe({ status: 'completed', taskSent: true, pendingClientConfirmation: false }), false);
  assert.equal(resendSafe({ status: 'created', taskSent: false, pendingClientConfirmation: false }), false);
  assert.equal(resendSafe({ status: 'running' }), false);
  assert.equal(resendSafe(null), false);
});

test('native-dispatch: visibilityGate / applyVisibilityGate 是给适配器在发送任务前用的同一套规则：已确认必须说清依据的桌面侧列表', () => {
  const noId = visibilityGate({ nativeSessionId: null }, CLIENT_REQUIRED);
  assert.deepEqual([noId.ok, noId.errorCode, noId.errorStage, typeof noId.errorMessage, typeof noId.nextStep], [false, 'native_session_missing', '发送前校验', 'string', 'string']);
  const unconfirmed = visibilityGate({ nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'unconfirmed' }, CLIENT_REQUIRED);
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.errorCode, 'client_visibility_unconfirmed');
  assert.match(unconfirmed.errorMessage, /下一步：/);
  const bare = visibilityGate({ nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed' }, CLIENT_REQUIRED);
  assert.deepEqual([bare.ok, bare.errorCode, bare.errorStage], [false, 'client_visibility_unconfirmed', '发送前校验']);
  assert.match(bare.errorMessage, /适配器报了已确认，但没有说明依据的是哪一个桌面侧会话列表/);
  assert.deepEqual(visibilityGate({ nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'desktop-index:test' }, CLIENT_REQUIRED), { ok: true });
  assert.deepEqual(visibilityGate({ nativeSessionId: null }, BOARD_VISIBLE), { ok: true }, '看板可见模式不拦');

  const rewritten = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'created', nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'unconfirmed', taskSent: false }, CLIENT_REQUIRED);
  assert.deepEqual([rewritten.status, rewritten.errorCode, rewritten.pendingClientConfirmation, rewritten.nativeSessionId], ['blocked', 'client_visibility_unconfirmed', true, 's1']);
  const untouched = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'running', nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'desktop-index:test', taskSent: true }, CLIENT_REQUIRED);
  assert.equal(untouched.status, 'running');
  const alreadyBlocked = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'blocked', errorCode: 'cli_missing', errorMessage: 'x', taskSent: false }, CLIENT_REQUIRED);
  assert.deepEqual([alreadyBlocked.status, alreadyBlocked.errorCode], ['blocked', 'cli_missing'], '已阻断的不改写');
});
