/**
 * native-dispatch.mjs 自测：node --test test/
 * 统一派发模型（DispatchRequest / DispatchResult）、主 Agent 自己执行不派发、client-required 闸门。
 * 适配器全部是假的，不启动任何真实 Agent。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_VISIBLE, CLIENT_REQUIRED, CLIENT_VISIBILITY, DispatchError, RESULT_STATUS, VISIBILITY_MODES,
  applyVisibilityGate, createDispatchRequest, createDispatchResult, dispatchWithAdapter, visibilityGate,
} from '../native-dispatch.mjs';

const base = {
  primaryAgent: 'codex', targetAgent: 'zcode', taskType: 'implement',
  title: '加一个 /api/ping 接口', prompt: '在 server.mjs 里加一个 /api/ping，补测试', workspace: '/tmp/board-ws',
};
const request = (extra = {}) => createDispatchRequest({ ...base, ...extra });

/** 只记录调用次数、按脚本返回的假适配器。 */
function fakeAdapter(overrides = {}) {
  const calls = { capabilities: 0, dispatch: 0, last: null };
  const adapter = {
    capabilities: () => { calls.capabilities += 1; return { available: true, protocol: 'fake', sessionKind: 'session' }; },
    dispatch: async (req) => {
      calls.dispatch += 1; calls.last = req;
      return { dispatchId: req.dispatchId, targetAgent: req.targetAgent, workspace: req.workspace, status: 'created', taskSent: true, nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'confirmed' };
    },
    ...overrides,
  };
  return { adapter, calls };
}
const okResult = (req, extra = {}) => ({ dispatchId: req.dispatchId, targetAgent: req.targetAgent, workspace: req.workspace, nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'confirmed', status: 'created', ...extra });

test('native-dispatch: createDispatchRequest 规范化字段并生成派发 ID；默认 client-required，访问级别按任务类型推断', () => {
  const req = request({ primaryAgent: ' Codex ', taskType: ' Implement ', title: '  加接口  ', dispatchId: undefined });
  assert.match(req.dispatchId, /^d-[0-9a-z]+-[0-9a-z]{4,}$/);
  assert.deepEqual([req.primaryAgent, req.targetAgent, req.taskType, req.title, req.visibility, req.access], ['codex', 'zcode', 'implement', '加接口', 'client-required', 'write']);
  assert.deepEqual([req.model, req.effort], [null, null]);
  assert.ok(Object.isFrozen(req));
  assert.equal(request({ taskType: 'review' }).access, 'read-only', '评审默认只读');
  assert.equal(request({ taskType: 'review', access: 'write' }).access, 'write', '显式指定优先');
  assert.equal(request({ taskType: 'debug' }).access, 'write');
  assert.equal(request({ model: 'gpt-5.1-codex-max', effort: 'high', visibility: 'board-visible', dispatchId: 'd-custom-1' }).dispatchId, 'd-custom-1', '合法的调用方 ID 原样保留');
  assert.deepEqual([...VISIBILITY_MODES], ['client-required', 'board-visible']);
  assert.equal(CLIENT_REQUIRED, 'client-required');
  assert.deepEqual([...RESULT_STATUS], ['created', 'running', 'completed', 'blocked', 'failed']);
  assert.deepEqual([...CLIENT_VISIBILITY], ['created', 'confirmed', 'unconfirmed']);
  // 主 Agent 派给自己在请求层是合法的（由 dispatchWithAdapter 判定自己执行）
  assert.equal(request({ targetAgent: 'codex' }).targetAgent, 'codex');
});

test('native-dispatch: 不认识的 Agent、非法任务类型 / 标题 / 提示词 / 工作区 / 模型 / 推理强度 / 可见性一律拒绝（request_invalid），不抛原生类型错误', () => {
  const rejected = [
    { targetAgent: 'nope' }, { targetAgent: '' }, { targetAgent: null }, { primaryAgent: 'claude' }, { primaryAgent: ['codex'] },
    { taskType: 'orchestrate' }, { taskType: '' }, { taskType: null },
    { title: '' }, { title: '   ' }, { title: null }, { title: 'x'.repeat(201) }, { title: 42 },
    { prompt: '' }, { prompt: '  \n' }, { prompt: null }, { prompt: {} }, { prompt: 'x'.repeat(500_000) },
    { workspace: 'relative/path' }, { workspace: '' }, { workspace: null }, { workspace: '/tmp/a\0b' },
    { model: 'gpt 5' }, { model: 'a;rm -rf' }, { model: '$(x)' }, { model: 5 },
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
  }
  assert.throws(() => createDispatchRequest(null), DispatchError);
  assert.throws(() => createDispatchRequest('codex'), DispatchError);
  assert.throws(() => request({ targetAgent: 'nope' }), /不认识.*nope/, '错误里带上原值方便定位');
  assert.throws(() => request({ targetAgent: 'nope' }), /antigravity、codex、zcode、gemini/, '列出可用值');
});

test('native-dispatch: createDispatchResult 补齐默认值并校验不变量；阻断 / 失败必须带原因码与说明；未知字段（比如提示词、密钥）不会混进结果', () => {
  const minimal = createDispatchResult({ dispatchId: 'd-1', targetAgent: 'codex', workspace: '/x' });
  assert.deepEqual(minimal, {
    dispatchId: 'd-1', targetAgent: 'codex', workspace: '/x', status: 'created',
    nativeSessionId: null, nativeSessionKind: null, clientVisibility: null,
    dispatched: true, taskSent: false, pendingClientConfirmation: false,
  });
  assert.ok(Object.isFrozen(minimal));
  const full = createDispatchResult({ dispatchId: 'd-2', targetAgent: 'gemini', workspace: '/x', status: 'completed', nativeSessionId: 'c-9', nativeSessionKind: 'conversation', clientVisibility: 'confirmed', taskSent: true, model: 'gemini-3-pro', effort: 'high', nativeTurnId: 't-1', protocol: 'gemini-acp', prompt: '不应出现', apiKey: 'sk-should-not-leak', detail: '完成' });
  assert.deepEqual([full.status, full.nativeSessionId, full.nativeSessionKind, full.clientVisibility, full.taskSent, full.model, full.effort, full.nativeTurnId, full.protocol, full.detail], ['completed', 'c-9', 'conversation', 'confirmed', true, 'gemini-3-pro', 'high', 't-1', 'gemini-acp', '完成']);
  assert.equal('prompt' in full, false);
  assert.equal(JSON.stringify(full).includes('should-not-leak'), false);

  const blocked = createDispatchResult({ dispatchId: 'd-3', targetAgent: 'gemini', workspace: '/x', status: 'blocked', errorCode: 'conversation_not_persisted', errorMessage: 'Gemini · 创建原生会话：…', errorStage: '创建原生会话', nextStep: '打开 Gemini 客户端核对' });
  assert.deepEqual([blocked.status, blocked.errorCode, blocked.errorStage, blocked.nextStep, blocked.dispatched], ['blocked', 'conversation_not_persisted', '创建原生会话', '打开 Gemini 客户端核对', false], '阻断 = 没有派发出去');
  assert.equal(createDispatchResult({ dispatchId: 'd-4', targetAgent: 'codex', workspace: '/x', status: 'failed', errorCode: 'dispatch_failed', errorMessage: 'x', taskSent: true }).dispatched, true, '发出去了才失败：算已派发');

  const inconsistent = [
    { dispatchId: 'd-5', targetAgent: 'nope', workspace: '/x' }, { dispatchId: 'd-5', targetAgent: 'codex', workspace: 'relative' },
    { dispatchId: 'bad id', targetAgent: 'codex', workspace: '/x' }, { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', status: 'paused' },
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', nativeSessionKind: 'thread' }, '有类型没 ID',
    { dispatchId: 'd-5', targetAgent: 'codex', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'tab' }, '类型不认识',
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

test('native-dispatch: 路由给主 Agent 自己的任务不创建派发——不调用适配器，返回 dispatched:false 与 self-executed', async () => {
  const { adapter, calls } = fakeAdapter();
  const req = request({ targetAgent: 'codex' });
  const result = await dispatchWithAdapter(req, { codex: adapter, zcode: adapter });
  assert.equal(result.dispatched, false);
  assert.equal(result.reason, 'self-executed');
  assert.equal(result.nativeSessionId, undefined);
  assert.equal('status' in result, false, '自己执行不是一个派发结果');
  assert.deepEqual([result.primaryAgent, result.targetAgent, result.taskType, result.dispatchId], ['codex', 'codex', 'implement', req.dispatchId]);
  assert.match(result.note, /Codex/);
  assert.deepEqual(calls, { capabilities: 0, dispatch: 0, last: null });
  // 四个 Agent 都一样：Gemini 当主 Agent 时派给自己同样不派发
  const gemini = await dispatchWithAdapter(request({ primaryAgent: 'gemini', targetAgent: 'gemini' }), { gemini: adapter });
  assert.deepEqual([gemini.dispatched, gemini.reason, calls.dispatch], [false, 'self-executed', 0]);
});

test('native-dispatch: 没有目标适配器、能力探测不可用、探测抛错——全部阻断且绝不调用 dispatch，错误说明包含目标、阶段与下一步', async () => {
  const req = request({ targetAgent: 'gemini' });
  const none = await dispatchWithAdapter(req, { codex: fakeAdapter().adapter });
  assert.equal(none.status, 'blocked');
  assert.equal(none.errorCode, 'adapter_missing');
  assert.equal(none.dispatched, false);
  assert.equal(none.taskSent, false);
  assert.match(none.errorMessage, /^Gemini · 能力探测：/, '以目标 Agent 与阶段开头');
  assert.match(none.errorMessage, /下一步：/, '写明下一步');
  assert.equal(none.nativeSessionId, null);

  const missing = fakeAdapter({ capabilities: () => ({ available: false, protocol: 'gemini-acp', sessionKind: 'conversation', errorCode: 'cli_missing', errorStage: '能力探测', detail: '找不到 Gemini.app/Contents/Helpers/agy', nextStep: '安装 Gemini 桌面端' }) });
  const r1 = await dispatchWithAdapter(req, { gemini: missing.adapter });
  assert.deepEqual([r1.status, r1.errorCode, r1.dispatched, r1.taskSent, missing.calls.dispatch], ['blocked', 'cli_missing', false, false, 0]);
  assert.match(r1.errorMessage, /agy/, '带上探测到的细节');
  assert.match(r1.errorMessage, /安装 Gemini 桌面端/, '用适配器给的下一步');
  assert.equal(r1.errorStage, '能力探测');

  const throwing = fakeAdapter({ capabilities: () => { throw new Error('spawn agy EACCES'); } });
  const r2 = await dispatchWithAdapter(req, { gemini: throwing.adapter });
  assert.deepEqual([r2.status, r2.errorCode, throwing.calls.dispatch], ['blocked', 'protocol_unsupported', 0]);
  assert.match(r2.errorMessage, /spawn agy EACCES/);

  // 能力探测说可用但没给 errorCode 时按协议不可用处理，不伪造成功
  const vague = fakeAdapter({ capabilities: () => ({ available: false }) });
  assert.equal((await dispatchWithAdapter(req, { gemini: vague.adapter })).errorCode, 'protocol_unsupported');
});

test('native-dispatch: 适配器给出已确认的原生会话时结果原样通过，并带上请求里的派发 ID / 目标 / 工作区', async () => {
  const { adapter, calls } = fakeAdapter();
  const req = request({ model: 'glm-5.4', effort: 'high' });
  const result = await dispatchWithAdapter(req, { zcode: adapter });
  assert.deepEqual([result.dispatchId, result.targetAgent, result.workspace, result.status, result.nativeSessionId, result.nativeSessionKind, result.clientVisibility, result.taskSent], [req.dispatchId, 'zcode', '/tmp/board-ws', 'created', 'fake-1', 'session', 'confirmed', true]);
  assert.equal(result.errorCode, undefined);
  assert.equal(calls.last.dispatchId, req.dispatchId, '适配器收到的是同一个请求');
  assert.deepEqual([calls.last.model, calls.last.effort], ['glm-5.4', 'high']);
  // 跑到一半 / 跑完的终态不受影响
  const running = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { status: 'running' }) }).adapter });
  assert.equal(running.status, 'running');
  const done = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: () => okResult(req, { status: 'completed' }) }).adapter });
  assert.equal(done.status, 'completed', '同步返回的适配器也支持');
});

test('native-dispatch: client-required 闸门——缺原生会话 ID、或会话未在目标客户端列表里确认，一律阻断（不能当成功），保留会话 ID 供人工核对', async () => {
  const req = request();
  // 没有 ID，但任务已发出（适配器违反了发送前闸门）：如实说明任务已发出，状态仍不能算成功
  const noId = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async (r) => ({ ...okResult(r), nativeSessionId: null, nativeSessionKind: null, clientVisibility: null, taskSent: true }) }).adapter });
  assert.deepEqual([noId.status, noId.errorCode, noId.dispatched, noId.taskSent, noId.nativeSessionId], ['blocked', 'native_session_missing', true, true, null]);
  assert.match(noId.errorMessage, /^ZCode · 结果校验：.*下一步：/s);
  assert.match(noId.errorMessage, /已经发出/, '不能把已发出的任务说成没发');

  for (const visibility of ['unconfirmed', 'created']) {
    const unconfirmed = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: visibility, taskSent: false, status: 'created' }) }).adapter });
    assert.deepEqual([unconfirmed.status, unconfirmed.errorCode, unconfirmed.clientVisibility, unconfirmed.pendingClientConfirmation, unconfirmed.nativeSessionId, unconfirmed.taskSent], ['blocked', 'client_visibility_unconfirmed', visibility, true, 'fake-1', false], `${visibility}：未确认 = 待客户端确认，不是成功`);
    assert.match(unconfirmed.errorMessage, /^ZCode · 结果校验：.*下一步：.*ZCode.*客户端/s, '下一步要指向目标客户端');
    assert.equal(unconfirmed.dispatched, true, '会话确实建了，算已派发');
  }
  // 即使适配器声称已完成，没确认可见也不算完成
  const lied = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: 'unconfirmed', status: 'completed', taskSent: true }) }).adapter });
  assert.equal(lied.status, 'blocked', '不能报告为成功');

  // 看板可见模式：不要求原生会话，普通 CLI 的结果照样通过
  const loose = await dispatchWithAdapter(request({ visibility: 'board-visible' }), { zcode: fakeAdapter({ dispatch: async (r) => ({ dispatchId: r.dispatchId, targetAgent: 'zcode', workspace: r.workspace, status: 'completed', taskSent: true }) }).adapter });
  assert.deepEqual([loose.status, loose.errorCode ?? null, loose.nativeSessionId], ['completed', null, null]);
  const looseCreated = await dispatchWithAdapter(request({ visibility: 'board-visible' }), { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: 'created' }) }).adapter });
  assert.equal(looseCreated.status, 'created');
  // 调用方也能按次覆盖：即使请求是 board-visible，调用方要求 client-required 时照样闸
  assert.equal((await dispatchWithAdapter(request({ visibility: 'board-visible' }), { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { clientVisibility: 'created' }) }).adapter }, { visibility: CLIENT_REQUIRED })).status, 'blocked');
});

test('native-dispatch: 适配器抛错或返回畸形结果——变成 failed，不向外抛；带原因码的沿用，其余归为 adapter_error；错误里不泄露调用栈', async () => {
  const req = request();
  const coded = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async () => { throw Object.assign(new Error('未登录'), { code: 'auth_unavailable', stage: '会话创建' }); } }).adapter });
  assert.deepEqual([coded.status, coded.errorCode, coded.errorMessage.includes('未登录'), coded.errorStage], ['failed', 'auth_unavailable', true, '会话创建']);
  assert.match(coded.errorMessage, /^ZCode · 会话创建：.*下一步：/s);
  assert.equal('stack' in coded, false);
  assert.equal(coded.errorMessage.includes('at '), false);

  const plain = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async () => { throw new Error('boom'); } }).adapter });
  assert.equal(plain.errorCode, 'adapter_error');
  assert.equal(plain.status, 'failed');
  assert.match(plain.errorMessage, /boom/);

  const malformed = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async () => ({ status: 'completed', nativeSessionKind: 'thread' }) }).adapter });
  assert.deepEqual([malformed.status, malformed.errorCode, malformed.dispatchId, malformed.targetAgent], ['failed', 'adapter_error', req.dispatchId, 'zcode'], '畸形结果也要带上请求里的身份信息');

  // 阻断 / 失败的适配器结果不会被闸门二次改写
  const preBlocked = await dispatchWithAdapter(req, { zcode: fakeAdapter({ dispatch: async (r) => ({ ...okResult(r), status: 'blocked', errorCode: 'model_unavailable', errorMessage: 'ZCode · 设置模型：指定的模型在目标端不可选。下一步：换一个模型', nativeSessionId: null, nativeSessionKind: null, clientVisibility: null }) }).adapter });
  assert.deepEqual([preBlocked.status, preBlocked.errorCode], ['blocked', 'model_unavailable']);
  assert.match(preBlocked.errorMessage, /设置模型/);
});

test('native-dispatch: visibilityGate / applyVisibilityGate 是给适配器在发送任务前用的同一套规则', () => {
  const noId = visibilityGate({ nativeSessionId: null }, CLIENT_REQUIRED);
  assert.deepEqual([noId.ok, noId.errorCode, noId.errorStage, typeof noId.errorMessage, typeof noId.nextStep], [false, 'native_session_missing', '发送前校验', 'string', 'string']);
  const unconfirmed = visibilityGate({ nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'unconfirmed' }, CLIENT_REQUIRED);
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.errorCode, 'client_visibility_unconfirmed');
  assert.match(unconfirmed.errorMessage, /下一步：/);
  assert.deepEqual(visibilityGate({ nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed' }, CLIENT_REQUIRED).ok, true);
  assert.deepEqual(visibilityGate({ nativeSessionId: null }, BOARD_VISIBLE).ok, true, '看板可见模式不拦');

  const rewritten = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'created', nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'unconfirmed', taskSent: false }, CLIENT_REQUIRED);
  assert.deepEqual([rewritten.status, rewritten.errorCode, rewritten.pendingClientConfirmation, rewritten.nativeSessionId], ['blocked', 'client_visibility_unconfirmed', true, 's1']);
  const untouched = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'running', nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed', taskSent: true }, CLIENT_REQUIRED);
  assert.equal(untouched.status, 'running');
  const alreadyBlocked = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'blocked', errorCode: 'cli_missing', errorMessage: 'x', taskSent: false }, CLIENT_REQUIRED);
  assert.deepEqual([alreadyBlocked.status, alreadyBlocked.errorCode], ['blocked', 'cli_missing'], '已阻断的不改写');
});
