/**
 * native-dispatch.mjs 自测：node --test test/
 * 统一派发模型（DispatchRequest / DispatchResult）、缺省只读、有效可见性、可信调用上下文、主 Agent 自己执行不派发、
 * client-required 闸门、结果绑定原请求、错误原文不外泄。
 * 适配器全部是假的，不启动任何真实 Agent，不读任何真实文件（可信上下文由 dispatch-trust.test.mjs 用假 HOME 另测）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_VISIBLE, CLIENT_REQUIRED, CLIENT_VISIBILITY, DEFAULT_NEXT_STEPS, DESKTOP_SOURCES, DISPATCH_STAGES, DispatchError, RESULT_STATUS, VISIBILITY_MODES,
  applyVisibilityGate, checkDispatchTrust, composeError, createDispatchRequest, createDispatchResult, desktopSourceFor, dispatchWithAdapter, redactSecrets, resendSafe,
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
const trust = (extra = {}) => ({ primaryAgent: 'codex', dispatchedBy: null, dispatchDepth: 0, entryAgent: 'codex', ...extra });
const run = (req, adapters, options = {}) => dispatchWithAdapter(req, adapters, { trust: trust(), ...options });

/** 只记录调用次数、按脚本返回的假适配器。它报的桌面来源用的是 ZCode 受控的那一个（zcode-desktop-index）：这里只测闸门逻辑，不代表真实桌面已收录。 */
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
const okResult = (req, extra = {}) => ({ dispatchId: req.dispatchId, targetAgent: req.targetAgent, workspace: req.workspace, nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', status: 'created', ...extra });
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
  // 请求里不能自带「证据」：客户端可见性、桌面来源、任务是否已发出、状态、原因码……一律按不合法处理（不回显字段名）
  for (const extra of [{ clientVisibility: 'confirmed' }, { visibilitySource: 'zcode-desktop-index' }, { nativeSessionId: 's-1' }, { taskSent: true }, { dispatched: true }, { status: 'completed' }, { errorCode: null }, { [SECRET]: 1 }, { apiKey: 'k' }]) {
    let caught = null;
    try { request(extra); } catch (err) { caught = err; }
    assert.ok(caught instanceof DispatchError, `${JSON.stringify(extra)} 应抛 DispatchError`);
    assert.match(caught.message, /不认识的字段/);
    assert.equal(caught.message.includes('SECRET'), false);
    assert.equal(caught.message.includes('clientVisibility'), false, '不回显字段名');
  }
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
  const full = createDispatchResult({ dispatchId: 'd-2', targetAgent: 'zcode', workspace: '/x', status: 'completed', nativeSessionId: 's-9', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true, model: 'glm-5.4', effort: 'high', nativeTurnId: 't-1', protocol: 'zcode-app-server', prompt: '不应出现', apiKey: 'sk-should-not-leak', detail: '完成' });
  assert.deepEqual([full.status, full.nativeSessionId, full.nativeSessionKind, full.clientVisibility, full.visibilitySource, full.taskSent, full.model, full.effort, full.nativeTurnId, full.protocol, full.detail], ['completed', 's-9', 'session', 'confirmed', 'zcode-desktop-index', true, 'glm-5.4', 'high', 't-1', 'zcode-app-server', '完成']);
  // 桌面来源是受控枚举：每一端只有自己的那一个；Gemini / Antigravity 没有可信的桌面侧来源
  assert.deepEqual({ ...DESKTOP_SOURCES }, { antigravity: null, codex: 'codex-desktop-catalog', zcode: 'zcode-desktop-index', gemini: null });
  assert.deepEqual([desktopSourceFor('codex'), desktopSourceFor('ZCode'), desktopSourceFor('gemini'), desktopSourceFor('nope')], ['codex-desktop-catalog', 'zcode-desktop-index', null, null]);
  assert.equal(createDispatchResult({ dispatchId: 'd-2c', targetAgent: 'zcode', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'session', clientVisibility: 'created', visibilitySource: 'zcode-desktop-index' }).visibilitySource, undefined, '没确认时桌面来源不外带');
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
    { dispatchId: 'd-5', targetAgent: 'zcode', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'session', clientVisibility: 'confirmed' }, '已确认必须说清受控的桌面来源',
    { dispatchId: 'd-5', targetAgent: 'zcode', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'thread/list' }, 'thread/list 不是桌面来源',
    { dispatchId: 'd-5', targetAgent: 'zcode', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'session/list' }, 'session/list 不是桌面来源',
    { dispatchId: 'd-5', targetAgent: 'zcode', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'codex-desktop-catalog' }, '别端的桌面来源也不行',
    { dispatchId: 'd-5', targetAgent: 'gemini', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'conversation', clientVisibility: 'confirmed', visibilitySource: 'agy conversations list' }, 'Gemini 没有可信的桌面侧来源',
    { dispatchId: 'd-5', targetAgent: 'gemini', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'conversation', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index' }, 'Gemini 拿别端的来源也不行',
    { dispatchId: 'd-5', targetAgent: 'antigravity', workspace: '/x', nativeSessionId: 's', nativeSessionKind: 'conversation', clientVisibility: 'confirmed', visibilitySource: 'confirmed' }, '随便一个字符串不算证据',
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
  const gemini = await dispatchWithAdapter(request({ primaryAgent: 'gemini', targetAgent: 'gemini' }), { gemini: adapter }, { trust: trust({ primaryAgent: 'gemini', entryAgent: 'gemini' }) });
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
  // 能力结果里的旁路字段同样不回显：原因码不在闭集、阶段名不在闭集、细节不是字符串 → 都换成受控的值
  const rogueCaps = fakeAdapter({ capabilities: () => ({ available: false, errorCode: `made_up_${SECRET}`, errorStage: `能力探测 ${JWT}`, detail: 42, nextStep: {}, reason: 'whatever' }) });
  const rogue = await run(req, { gemini: rogueCaps.adapter });
  assert.deepEqual([rogue.status, rogue.errorCode, rogue.errorStage, rogue.nextStep], ['blocked', 'protocol_unsupported', '能力探测', '把这一端升级到最新版本后重试；仍不行就改由主 Agent 自己执行，不要改用普通 CLI 代替']);
  assert.equal(JSON.stringify(rogue).includes('SECRET'), false);
  assert.equal(JSON.stringify(rogue).includes('eyJhbGci'), false);
  // available 不是明确的 true / false：按不合法处理，不调用 dispatch
  const weird = fakeAdapter({ capabilities: () => ({ available: 'yes' }) });
  const r4 = await run(req, { gemini: weird.adapter });
  assert.deepEqual([r4.status, r4.errorCode, weird.calls.dispatch], ['blocked', 'protocol_unsupported', 0]);
  assert.match(r4.errorMessage, /能力探测的结果不合法/);
  const arrayCaps = fakeAdapter({ capabilities: () => [true] });
  assert.equal((await run(req, { gemini: arrayCaps.adapter })).status, 'blocked');
  // clientRequired 的细节 / 原因同理
  const rogueDesktop = fakeAdapter({ capabilities: () => ({ available: true, clientRequired: { supported: false, reason: `thread/list ${SECRET}`, detail: 7 } }) });
  const r5 = await run(request({ targetAgent: 'gemini' }), { gemini: rogueDesktop.adapter });
  assert.deepEqual([r5.status, r5.errorCode, r5.errorMessage], ['blocked', 'client_visibility_unconfirmed', 'Gemini · 能力探测：无法确认原生会话出现在目标客户端的列表里（Gemini 没有可信的桌面侧会话列表，无法在发送前确认会话可见）。下一步：打开 Gemini 客户端确认会话是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替']);
});

test('native-dispatch: 适配器给出已确认的原生会话时结果原样通过，并带上请求里的派发 ID / 目标 / 工作区', async () => {
  const { adapter, calls } = fakeAdapter();
  const req = request({ model: 'glm-5.4', effort: 'high' });
  const progress = [];
  const result = await run(req, { zcode: adapter });
  assert.deepEqual([result.dispatchId, result.targetAgent, result.workspace, result.status, result.nativeSessionId, result.nativeSessionKind, result.clientVisibility, result.visibilitySource, result.taskSent], [req.dispatchId, 'zcode', '/tmp/board-ws', 'created', 'fake-1', 'session', 'confirmed', 'zcode-desktop-index', true]);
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

test('native-dispatch: 进度回调是包装过的——每一条都绑定这次请求、只留白名单字段、隐去凭据、换掉夹带的任务说明、过可见性闸门；消费者抛错不影响派发', async () => {
  const req = request();
  const seen = [];
  let throwOnce = true;
  const leaky = fakeAdapter({ dispatch: async (r, options) => {
    // 模拟一个乱来的适配器：进度里塞任务说明、凭据、别的派发的身份、随便的对象
    options.onProgress({ dispatchId: 'd-someone-else', targetAgent: 'gemini', workspace: '/tmp/other', status: 'running', prompt: r.prompt, apiKey: SECRET, nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'created', title: r.title, stack: 'at foo' });
    options.onProgress({ status: 'running', detail: `服务端回：Bearer ${JWT}`, nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'created' });
    options.onProgress({ status: 'completed', detail: `任务说明是：${r.prompt}`, nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true });
    options.onProgress({ status: 'completed', nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'thread/list', taskSent: true });
    options.onProgress({ status: 'completed', nativeSessionId: 'fake-1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true });
    for (const junk of [null, 'completed', [1], { status: 'paused' }, { status: 'blocked' }, 42]) options.onProgress(junk);
    return okResult(r, { status: 'completed' });
  } });
  const result = await run(req, { zcode: leaky.adapter }, { onProgress: (row) => { seen.push(row); if (throwOnce) { throwOnce = false; throw new Error('consumer broke'); } } });
  assert.equal(result.status, 'completed', '消费者抛错不影响派发结果');
  assert.equal(seen.length, 5, '合法的 5 条都到了，不合法的 / 不是对象的都丢掉');
  for (const row of seen) {
    assert.deepEqual([row.dispatchId, row.targetAgent, row.workspace], [req.dispatchId, 'zcode', '/tmp/board-ws'], '身份永远绑定这次请求');
    assert.ok(Object.isFrozen(row));
    for (const field of ['prompt', 'apiKey', 'title', 'stack']) assert.equal(field in row, false, `${field} 不外传`);
  }
  assert.deepEqual([seen[0].status, seen[0].nativeSessionId, seen[0].clientVisibility, seen[0].detail], ['running', 'fake-1', 'created', undefined]);
  assert.match(seen[1].detail, /服务端回：Bearer \[已隐去\]$/, '疑似凭据隐去，其余文字保留');
  assert.equal(seen[1].detail.includes(JWT), false);
  assert.equal(seen[2].detail, undefined, '夹带任务说明的文字整段换掉');
  assert.equal(seen[2].status, 'completed');
  assert.deepEqual([seen[3].status, seen[3].errorCode, seen[3].clientVisibility], ['blocked', 'client_visibility_unconfirmed', 'unconfirmed'], '进度里也不能拿 thread/list 当已确认');
  assert.deepEqual([seen[4].status, seen[4].visibilitySource], ['completed', 'zcode-desktop-index']);
  assert.equal(JSON.stringify(seen).includes('加一个 /api/ping 接口'), false);
  assert.equal(JSON.stringify(seen).includes('在 server.mjs 里加一个 /api/ping'), false);
  assert.equal(JSON.stringify(seen).includes('SECRET'), false);
});

test('native-dispatch: 最终结果 / 进度里的文字夹带任务说明时换成静态文字，状态与是否发出不变', async () => {
  const req = request();
  const echoed = fakeAdapter({ dispatch: async (r) => okResult(r, { status: 'completed', taskSent: true, detail: `ZCode 复述：${r.prompt}` }) });
  const r1 = await run(req, { zcode: echoed.adapter });
  assert.deepEqual([r1.status, r1.taskSent, r1.detail, r1.nativeSessionId], ['completed', true, undefined, 'fake-1']);
  const echoedError = fakeAdapter({ dispatch: async (r) => ({ ...okResult(r), status: 'failed', errorCode: 'dispatch_failed', errorMessage: `ZCode · 等待结果：${r.prompt}`, errorStage: '等待结果', taskSent: true }) });
  const r2 = await run(req, { zcode: echoedError.adapter });
  assert.deepEqual([r2.status, r2.errorCode, r2.errorStage, r2.taskSent], ['failed', 'dispatch_failed', '结果校验', true]);
  assert.match(r2.errorMessage, /^ZCode · 结果校验：.*（适配器返回的说明文字里夹带了任务说明的内容，已换成这句静态说明）。下一步：/);
  assert.equal(r2.errorMessage.includes('/api/ping'), false);
  const echoProgress = [];
  const both = fakeAdapter({ dispatch: async (r, options) => { options.onProgress({ status: 'running', nativeSessionId: r.prompt, nativeSessionKind: 'session', clientVisibility: 'created' }); return okResult(r, { status: 'completed' }); } });
  await run(req, { zcode: both.adapter }, { onProgress: (row) => echoProgress.push(row) });
  assert.equal(echoProgress[0].nativeSessionId, null, '会话 ID 里塞任务说明也不外传');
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
  assert.deepEqual([bare.status, bare.errorCode, bare.taskSent, bare.clientVisibility, bare.visibilitySource], ['blocked', 'client_visibility_unconfirmed', true, 'unconfirmed', undefined]);
  assert.match(bare.errorMessage, /^ZCode · 结果校验：.*依据的不是 ZCode 桌面端自己的会话索引（zcode-desktop-index），不能当作证据）。下一步：/);
  assert.equal(bare.errorMessage.includes('依据的不是'), true);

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
  const looseAdapter = fakeAdapter({ capabilities: gap.adapter.capabilities, dispatch: async (r) => { looseDispatches += 1; return okResult(r, { nativeSessionKind: 'conversation', status: 'completed', clientVisibility: 'unconfirmed', visibilitySource: null }); } });
  const loose = await run(request({ targetAgent: 'gemini', visibility: 'board-visible', access: 'write' }), { gemini: looseAdapter.adapter });
  assert.deepEqual([loose.status, loose.clientVisibility, looseDispatches], ['completed', 'unconfirmed', 1]);
  // 就算是看板可见模式，Gemini 也报不出「已确认」：没有受控的桌面侧来源，硬报也按未确认处理
  const lyingLoose = await run(request({ targetAgent: 'gemini', visibility: 'board-visible', access: 'write' }), { gemini: fakeAdapter({ capabilities: gap.adapter.capabilities, dispatch: async (r) => okResult(r, { nativeSessionKind: 'conversation', status: 'completed', visibilitySource: 'agy conversations list' }) }).adapter });
  assert.deepEqual([lyingLoose.status, lyingLoose.clientVisibility, lyingLoose.visibilitySource], ['completed', 'unconfirmed', undefined]);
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
  // 路由配置本身有问题（读不出来 / 不是 JSON）：即使 primaryAgent 另有来源、和请求对得上，也不放行
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ problem: '分工路由配置读不出来（EACCES）' }) }), /分工路由配置读不出来（EACCES）/);
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ entryAgent: 'codex', problem: ' 分工路由配置不是合法的 JSON ' }) }), /分工路由配置不是合法的 JSON/);
  assert.deepEqual([checkDispatchTrust(req, trust({ problem: 'x' })).ok, checkDispatchTrust(req, trust({ problem: '   ' })).ok], [false, true], '空白 problem 不算问题');
  expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ primaryAgent: 'claude' }) }), /分工路由配置里的主 Agent 不在注册表里/);
  // 请求自报的主 Agent 与配置不一致：以配置为准
  const forged = request({ primaryAgent: 'gemini' });
  expectBlocked(await dispatchWithAdapter(forged, { zcode: adapter }, { trust: trust() }), /请求里自报的主 Agent（Gemini）与分工路由配置里的（Codex）不一致/, forged);
  const forgedSelf = request({ primaryAgent: 'gemini', targetAgent: 'gemini' });
  expectBlocked(await dispatchWithAdapter(forgedSelf, { gemini: adapter }, { trust: trust() }), /请求里自报的主 Agent（Gemini）/, forgedSelf);
  // 调用入口没有固定身份（缺了 / 空串）：阻断，不从路由配置里拿主 Agent 来补，也不去碰适配器
  for (const missing of [null, undefined, '', '   ']) {
    expectBlocked(await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust({ entryAgent: missing }) }), /调用入口没有固定主 Agent 身份/);
  }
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
  // 本模块的 DispatchError：原因码沿用，阶段名在闭集里才采用；没写 taskSent 就按「可能已经发出」处理
  const coded = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw new DispatchError('auth_unavailable', `未登录：Bearer ${JWT}`, { stage: '建立会话' }); } }).adapter });
  assert.deepEqual([coded.status, coded.errorCode, coded.errorStage, coded.dispatchId, coded.targetAgent, coded.workspace], ['failed', 'auth_unavailable', '建立会话', req.dispatchId, 'zcode', '/tmp/board-ws']);
  assert.match(coded.errorMessage, /^ZCode · 建立会话：目标端未登录或认证不可用。下一步：在目标客户端里登录后重试$/);
  assert.equal(coded.errorMessage.includes('Bearer'), false, '原始报错正文不进结果');
  assert.equal(coded.errorMessage.includes('eyJhbGci'), false);
  assert.equal('stack' in coded, false);
  assert.equal(coded.errorMessage.includes('at '), false);
  assert.deepEqual([coded.taskSent, resendSafe(coded)], [true, false], '发送状态未知：按可能已经发出处理，不自动重发');
  const notSent = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw new DispatchError('auth_unavailable', 'x', { stage: '建立会话', taskSent: false }); } }).adapter });
  assert.deepEqual([notSent.taskSent, resendSafe(notSent)], [false, true], '适配器明确说没发过（taskSent: false）才可以重发');
  // 闭集外的阶段名：换成固定的「执行派发」，任意自定义字段不进结果
  const rogueStage = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw Object.assign(new Error('x'), { code: 'auth_unavailable', stage: `会话创建 ${SECRET}`, taskSent: false, detail: JWT }); } }).adapter });
  assert.deepEqual([rogueStage.errorCode, rogueStage.errorStage, rogueStage.detail], ['auth_unavailable', '执行派发', undefined]);
  assert.equal(JSON.stringify(rogueStage).includes('SECRET'), false);
  assert.equal(JSON.stringify(rogueStage).includes('eyJhbGci'), false);
  const rogueOwnStage = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw new DispatchError('timeout', 'x', { stage: `等待结果 ${SECRET}`, taskSent: false }); } }).adapter });
  assert.deepEqual([rogueOwnStage.errorCode, rogueOwnStage.errorStage, rogueOwnStage.taskSent, resendSafe(rogueOwnStage)], ['timeout', '执行派发', true, false], '超时一律按发过算：不算安全重发');
  assert.ok(DISPATCH_STAGES.includes('等待结果'), '闭集里确实有「等待结果」——上面被换掉是因为带了别的内容');

  const plain = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw new Error(`boom ${SECRET}`); } }).adapter });
  assert.equal(plain.errorCode, 'adapter_error');
  assert.equal(plain.status, 'failed');
  assert.match(plain.errorMessage, /^ZCode · 执行派发：原生会话适配器内部错误。下一步：把这个错误反馈给 Agent Board 的维护者$/);
  assert.equal(JSON.stringify(plain).includes('SECRET'), false);
  assert.deepEqual([plain.taskSent, resendSafe(plain)], [true, false], '普通异常：不知道发没发，按可能已经发出处理');
  const sentThenThrew = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw Object.assign(new Error('socket hang up'), { taskSent: true }); } }).adapter });
  assert.deepEqual([sentThenThrew.taskSent, resendSafe(sentThenThrew)], [true, false], '发送超时类：任务可能已经出去了，不自动重发（至多一次）');
  // 适配器做了副作用之后抛普通异常（没有 taskSent）：不能当作未发送
  const sideEffect = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw new TypeError(`fetch failed ${SECRET}`); } }).adapter });
  assert.deepEqual([sideEffect.status, sideEffect.errorCode, sideEffect.taskSent, resendSafe(sideEffect)], ['failed', 'adapter_error', true, false]);
  const timedOut = await run(req, { zcode: fakeAdapter({ dispatch: async () => { throw Object.assign(new Error('timeout'), { code: 'timeout', taskSent: false }); } }).adapter });
  assert.deepEqual([timedOut.errorCode, timedOut.taskSent, resendSafe(timedOut)], ['timeout', true, false], '超时即使适配器说没发过也不算安全重发');

  // 身份对得上、但字段不合法：发送状态没明确说没发就按发过
  const malformedUnsaid = await run(req, { zcode: fakeAdapter({ dispatch: async (r) => okResult(r, { status: 'completed', nativeSessionKind: 'thread' }) }).adapter });
  assert.deepEqual([malformedUnsaid.status, malformedUnsaid.taskSent, resendSafe(malformedUnsaid)], ['failed', true, false]);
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

  // 阻断 / 失败的适配器结果不会被闸门二次改写；明确 taskSent: false 才能重发，没说就按发过
  const preBlocked = (extra) => run(req, { zcode: fakeAdapter({ dispatch: async (r) => ({ ...okResult(r), status: 'blocked', errorCode: 'model_unavailable', errorMessage: 'ZCode · 设置模型：指定的模型在目标端不可选。下一步：换一个模型', nativeSessionId: null, nativeSessionKind: null, clientVisibility: null, visibilitySource: null, ...extra }) }).adapter });
  const said = await preBlocked({ taskSent: false });
  assert.deepEqual([said.status, said.errorCode, said.taskSent, resendSafe(said)], ['blocked', 'model_unavailable', false, true]);
  assert.match(said.errorMessage, /设置模型/);
  const unsaid = await preBlocked({});
  assert.deepEqual([unsaid.status, unsaid.errorCode, unsaid.taskSent, resendSafe(unsaid)], ['blocked', 'model_unavailable', true, false]);
});

test('native-dispatch: resendSafe 只对「任务确实没有发出、也没有等待客户端确认的会话」的阻断 / 失败放行', () => {
  assert.equal(resendSafe({ status: 'blocked', taskSent: false, pendingClientConfirmation: false }), true);
  assert.equal(resendSafe({ status: 'failed', taskSent: false, pendingClientConfirmation: false }), true);
  assert.equal(resendSafe({ status: 'failed', taskSent: false, pendingClientConfirmation: false, errorCode: 'timeout' }), false, '超时不算安全重发');
  assert.equal(resendSafe({ status: 'blocked', pendingClientConfirmation: false }), false, '没明确说没发过（taskSent 缺失）');
  assert.equal(resendSafe({ status: 'blocked', taskSent: 'no', pendingClientConfirmation: false }), false);
  assert.equal(resendSafe({ status: 'blocked', taskSent: true, pendingClientConfirmation: false }), false, '发出过（含发送超时）');
  assert.equal(resendSafe({ status: 'blocked', taskSent: false, pendingClientConfirmation: true }), false, '有会话等人工确认');
  assert.equal(resendSafe({ status: 'completed', taskSent: true, pendingClientConfirmation: false }), false);
  assert.equal(resendSafe({ status: 'created', taskSent: false, pendingClientConfirmation: false }), false);
  assert.equal(resendSafe({ status: 'running' }), false);
  assert.equal(resendSafe(null), false);
});

test('native-dispatch: visibilityGate / applyVisibilityGate 是给适配器在发送任务前用的同一套规则：已确认只能依据目标端受控的桌面来源', () => {
  const zcode = { targetAgent: 'zcode' };
  const noId = visibilityGate({ ...zcode, nativeSessionId: null }, CLIENT_REQUIRED);
  assert.deepEqual([noId.ok, noId.errorCode, noId.errorStage, typeof noId.errorMessage, typeof noId.nextStep], [false, 'native_session_missing', '发送前校验', 'string', 'string']);
  const unconfirmed = visibilityGate({ ...zcode, nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'unconfirmed' }, CLIENT_REQUIRED);
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.errorCode, 'client_visibility_unconfirmed');
  assert.match(unconfirmed.errorMessage, /下一步：/);
  const bare = visibilityGate({ ...zcode, nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed' }, CLIENT_REQUIRED);
  assert.deepEqual([bare.ok, bare.errorCode, bare.errorStage], [false, 'client_visibility_unconfirmed', '发送前校验']);
  assert.match(bare.errorMessage, /依据的不是 ZCode 桌面端自己的会话索引（zcode-desktop-index）/);
  // 各端自己的 CLI / app-server 会话列表、别端的来源、随便一个字符串：都不能让 client-required 通过
  for (const source of ['thread/list', 'session/list', 'agy conversations list', 'codex-desktop-catalog', 'desktop-index:test', 'fake-desktop-index', 'confirmed', ' zcode-desktop-index', 'zcode-desktop-index ']) {
    const gate = visibilityGate({ ...zcode, nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: source }, CLIENT_REQUIRED);
    assert.equal(gate.ok, false, `${source} 不能当桌面证据`);
    assert.equal(gate.errorCode, 'client_visibility_unconfirmed');
    assert.match(gate.errorMessage, /^ZCode · 发送前校验：.*依据的不是 ZCode 桌面端自己的会话索引（zcode-desktop-index），不能当作证据）。下一步：/, '说明里只有受控的那一个来源名');
    if (source.trim() !== 'zcode-desktop-index') assert.equal(gate.errorMessage.includes(source), false, '不回显适配器给的来源字符串');
  }
  assert.deepEqual(visibilityGate({ ...zcode, nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index' }, CLIENT_REQUIRED), { ok: true });
  assert.equal(visibilityGate({ targetAgent: 'codex', nativeSessionId: 't1', nativeSessionKind: 'thread', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index' }, CLIENT_REQUIRED).ok, false, '别端的来源');
  assert.equal(visibilityGate({ targetAgent: 'codex', nativeSessionId: 't1', nativeSessionKind: 'thread', clientVisibility: 'confirmed', visibilitySource: 'codex-desktop-catalog' }, CLIENT_REQUIRED).ok, true);
  // Gemini / Antigravity 没有受控的桌面侧来源：怎么报都确认不了
  for (const source of ['agy conversations list', 'gemini-desktop', undefined]) {
    const gemini = visibilityGate({ targetAgent: 'gemini', nativeSessionId: 'c1', nativeSessionKind: 'conversation', clientVisibility: 'confirmed', visibilitySource: source }, CLIENT_REQUIRED);
    assert.equal(gemini.ok, false);
    assert.match(gemini.errorMessage, /Gemini 没有受控的桌面侧会话来源/);
  }
  assert.deepEqual(visibilityGate({ nativeSessionId: null }, BOARD_VISIBLE), { ok: true }, '看板可见模式不拦');

  const rewritten = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'created', nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'unconfirmed', taskSent: false }, CLIENT_REQUIRED);
  assert.deepEqual([rewritten.status, rewritten.errorCode, rewritten.pendingClientConfirmation, rewritten.nativeSessionId], ['blocked', 'client_visibility_unconfirmed', true, 's1']);
  const untouched = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'running', nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true }, CLIENT_REQUIRED);
  assert.equal(untouched.status, 'running');
  // 硬报「已确认」但依据的是别的列表：改写成 blocked + 待确认，会话 ID 留着供人工核对，「已确认」的说法不保留
  const forged = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'completed', nativeSessionId: 's1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'thread/list', taskSent: true }, CLIENT_REQUIRED);
  assert.deepEqual([forged.status, forged.errorCode, forged.errorStage, forged.clientVisibility, forged.visibilitySource, forged.pendingClientConfirmation, forged.nativeSessionId, forged.taskSent], ['blocked', 'client_visibility_unconfirmed', '结果校验', 'unconfirmed', undefined, true, 's1', true]);
  assert.match(forged.errorMessage, /^ZCode · 结果校验：.*依据的不是 ZCode 桌面端自己的会话索引/);
  const alreadyBlocked = applyVisibilityGate({ dispatchId: 'd-1', targetAgent: 'zcode', workspace: '/x', status: 'blocked', errorCode: 'cli_missing', errorMessage: 'x', taskSent: false }, CLIENT_REQUIRED);
  assert.deepEqual([alreadyBlocked.status, alreadyBlocked.errorCode], ['blocked', 'cli_missing'], '已阻断的不改写');
});

test('native-dispatch: 进度与最终结果里的 model / effort 一律绑定原请求（含空值）；created / running / completed 不带 errorStage / nextStep', async () => {
  const PROMPT = 'FULL_SYNTHETIC_REVIEW_TEXT_abcdefghijklmnop';
  for (const withValues of [true, false]) {
    const req = request({ taskType: 'review', prompt: PROMPT, ...(withValues ? { model: 'requested-model', effort: 'high' } : { model: null, effort: null }) });
    const rows = [];
    const adapter = { capabilities: async () => ({ available: true }), dispatch: async (r, { onProgress }) => { onProgress({ dispatchId: r.dispatchId, targetAgent: r.targetAgent, workspace: r.workspace, status: 'running', nativeSessionId: '11111111-1111-4111-8111-111111111111', nativeSessionKind: 'session', model: 'unrequested-model', effort: 'low', errorStage: 'UNCONTROLLED_STAGE', nextStep: 'UNCONTROLLED_STEP' }); return { dispatchId: r.dispatchId, targetAgent: r.targetAgent, workspace: r.workspace, status: 'completed', nativeSessionId: '11111111-1111-4111-8111-111111111111', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true, model: 'unrequested-model', effort: 'low', errorStage: 'UNCONTROLLED_STAGE', nextStep: 'UNCONTROLLED_STEP' }; } };
    const final = await dispatchWithAdapter(req, { zcode: adapter }, { trust: trust(), onProgress: (row) => rows.push(row) });
    for (const [name, row] of [['进度', rows[0]], ['最终', final]]) {
      assert.deepEqual([(row.model ?? null), (row.effort ?? null)], [req.model, req.effort], `${name}的 model / effort 采用请求值`);
      assert.deepEqual([row.errorStage ?? null, row.nextStep ?? null], [null, null], `${name}不是阻断 / 失败：不带阶段与下一步`);
      assert.equal(row.nativeSessionId, '11111111-1111-4111-8111-111111111111', '合法原生 ID 原样保留');
    }
    assert.equal(rows.length, 1);
  }
});

test('native-dispatch: 阻断 / 失败里阶段名只认闭集、下一步只采信 composeError 组织的文案；不受控的换回原因码对应的默认提示', async () => {
  for (const status of ['blocked', 'failed']) {
    const adapter = { capabilities: async () => ({ available: true }), dispatch: async (r) => ({ dispatchId: r.dispatchId, targetAgent: r.targetAgent, workspace: r.workspace, status, errorCode: 'dispatch_failed', errorMessage: `ZCode · UNCONTROLLED_STAGE：执行失败（Synthetic failure）。下一步：UNCONTROLLED_NEXT_STEP`, errorStage: 'UNCONTROLLED_STAGE', nextStep: 'UNCONTROLLED_NEXT_STEP', taskSent: status === 'failed' }) };
    const row = await run(request(), { zcode: adapter });
    assert.equal(row.status, status);
    assert.ok(DISPATCH_STAGES.includes(row.errorStage), `阶段必须是闭集里的：${row.errorStage}`);
    assert.equal(row.nextStep, DEFAULT_NEXT_STEPS.dispatch_failed, '不受控的下一步换回默认提示');
    assert.equal(row.errorMessage.endsWith(`。下一步：${DEFAULT_NEXT_STEPS.dispatch_failed}`), true, '错误说明里的下一步同步换掉');
    assert.equal([row.errorStage, row.nextStep].some((value) => String(value).includes('UNCONTROLLED')), false, '不受控的阶段 / 下一步不进结果字段');
  }
  // composeError 组织出来的（含带会话 ID 的动态文案）原样保留
  const composed = { ...composeError('zcode', '等待结果', 'dispatch_failed', { nextStep: '打开 ZCode 客户端查看会话 s-1 是否还在跑' }) };
  const kept = await run(request(), { zcode: { capabilities: async () => ({ available: true }), dispatch: async (r) => ({ dispatchId: r.dispatchId, targetAgent: r.targetAgent, workspace: r.workspace, status: 'failed', nativeSessionId: 's-1', nativeSessionKind: 'session', taskSent: true, ...composed }) } });
  assert.deepEqual([kept.errorStage, kept.nextStep], ['等待结果', composed.nextStep]);
  const fallback = await run(request(), { zcode: { capabilities: async () => ({ available: true }), dispatch: async (r) => ({ dispatchId: r.dispatchId, targetAgent: r.targetAgent, workspace: r.workspace, status: 'failed', errorCode: 'dispatch_failed', errorMessage: 'plain description', taskSent: true }) } });
  assert.deepEqual([fallback.errorStage, fallback.nextStep, fallback.errorMessage], ['执行派发', DEFAULT_NEXT_STEPS.dispatch_failed, 'plain description'], '没有阶段 / 下一步时用兜底阶段与默认提示，说明原样');
});

test('native-dispatch: 能力探测的提前返回与适配器返回值走同一套规范化——夹带任务说明的文字换成静态说明，model / effort 绑定请求', async () => {
  const PROMPT = 'FULL_SYNTHETIC_REVIEW_TEXT_abcdefghijklmnop';
  const req = request({ targetAgent: 'gemini', prompt: PROMPT, model: 'requested-model', effort: 'high' });
  const payload = { detail: PROMPT, nextStep: PROMPT, errorStage: 'UNCONTROLLED_STAGE', errorCode: 'protocol_unsupported' };
  for (const caps of [() => ({ available: false, ...payload }), () => ({ available: true, clientRequired: { supported: false, ...payload } })]) {
    let dispatches = 0;
    const row = await run(req, { gemini: { capabilities: async () => caps(), dispatch: async () => { dispatches += 1; return okResult(req); } } });
    assert.deepEqual([row.status, row.taskSent, dispatches, row.errorStage, row.model, row.effort], ['blocked', false, 0, '能力探测', 'requested-model', 'high']);
    assert.equal(JSON.stringify(row).includes(PROMPT), false, '能力探测里的自由文字不全文回显');
    assert.equal(row.nextStep, DEFAULT_NEXT_STEPS[row.errorCode], '下一步换成原因码对应的默认提示');
  }
});
