/**
 * dispatch-trust.mjs 自测：node --test test/
 * 用假的 HOME（临时目录）放几份 dispatch-plan.json，核对可信调用上下文怎么从分工路由配置与环境变量解析，
 * 以及统一核心拿到这份上下文后拦不拦。不读真实的 ~/.gemini 或 ~/.agents，不执行任何命令。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEPTH_ENV, DISPATCHED_ENV, loadDispatchTrust, routedTask, routingPlanPaths } from '../dispatch-trust.mjs';
import { dispatchWithAdapter } from '../native-dispatch.mjs';

/** 假 HOME：三处安装位置都建好目录，按需写 dispatch-plan.json（只有路由元信息，没有凭据）。 */
function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-trust-'));
  const dirs = { plugin: path.join(home, '.gemini', 'config', 'plugins', 'shared-memory'), codex: path.join(home, '.agents', 'skills', 'delegate-to-codex', 'scripts'), zcode: path.join(home, '.agents', 'skills', 'delegate-to-zcode', 'scripts') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const write = (where, body) => fs.writeFileSync(path.join(dirs[where], 'dispatch-plan.json'), typeof body === 'string' ? body : JSON.stringify(body));
  return { home, dirs, write, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const plan = (primaryAgent, extra = {}) => ({ primaryAgent, tasks: {}, effective: { implement: { agent: 'codex', model: null, effort: null, customized: false } }, ...extra });
const fields = (trust) => ({ ...trust });

test('dispatch-trust: 分工路由文件按固定顺序找——插件根（看板先写这里）→ Codex / ZCode 技能包里的镜像；都在 HOME 之下', () => {
  const paths = routingPlanPaths('/fake/home');
  assert.deepEqual(paths.map((file) => path.relative('/fake/home', file)), [
    path.join('.gemini', 'config', 'plugins', 'shared-memory', 'dispatch-plan.json'),
    path.join('.agents', 'skills', 'delegate-to-codex', 'scripts', 'dispatch-plan.json'),
    path.join('.agents', 'skills', 'delegate-to-zcode', 'scripts', 'dispatch-plan.json'),
  ]);
  assert.equal(DEPTH_ENV, 'AGENT_BOARD_DISPATCH_DEPTH');
  assert.equal(DISPATCHED_ENV, 'AGENT_BOARD_DISPATCHED');
});

test('dispatch-trust: 以第一份存在的路由文件为准；环境里的派发标记与深度如实带出；入口身份规范化', async () => {
  const h = fakeHome();
  try {
    h.write('plugin', plan('codex'));
    h.write('codex', plan('zcode', { staleMirror: true }));
    h.write('zcode', plan('zcode'));
    const main = fields(await loadDispatchTrust({ home: h.home, env: {} }));
    assert.deepEqual(main, { primaryAgent: 'codex', dispatchedBy: null, dispatchDepth: 0, dispatched: false, entryAgent: null, planPath: path.join(h.dirs.plugin, 'dispatch-plan.json'), problem: null,
      tasks: {}, effective: { implement: { agent: 'codex', model: null, effort: null, customized: false } } });
    assert.ok(Object.isFrozen(await loadDispatchTrust({ home: h.home, env: {} })));
    assert.deepEqual([main.primaryAgent], ['codex'], '镜像过期不改写插件根里的当前主 Agent');

    const marked = await loadDispatchTrust({ home: h.home, env: { AGENT_BOARD_DISPATCHED: 'codex', AGENT_BOARD_DISPATCH_DEPTH: '1' }, entryAgent: ' Codex ' });
    assert.deepEqual([marked.dispatchedBy, marked.dispatchDepth, marked.dispatched, marked.entryAgent], ['codex', 1, true, 'codex']);
    const depthOnly = await loadDispatchTrust({ home: h.home, env: { AGENT_BOARD_DISPATCH_DEPTH: '2' } });
    assert.deepEqual([depthOnly.dispatchedBy, depthOnly.dispatchDepth, depthOnly.dispatched], [null, 2, true], '只有深度标记也算被派发');
    const blank = await loadDispatchTrust({ home: h.home, env: { AGENT_BOARD_DISPATCHED: '   ', AGENT_BOARD_DISPATCH_DEPTH: 'abc' }, entryAgent: 'claude' });
    assert.deepEqual([blank.dispatchedBy, blank.dispatchDepth, blank.dispatched, blank.entryAgent], [null, 0, false, null], '空白标记与非法深度不算；不认识的入口身份归为空');
  } finally {
    h.cleanup();
  }
});

test('dispatch-trust: 没有插件根时用技能包里的镜像；一份都没有、文件损坏、没选主 Agent、主 Agent不认识、读不出来——都给出明确的问题而不是猜一个', async () => {
  const h = fakeHome();
  try {
    h.write('zcode', plan('zcode'));
    const mirror = await loadDispatchTrust({ home: h.home, env: {} });
    assert.deepEqual([mirror.primaryAgent, mirror.planPath, mirror.problem], ['zcode', path.join(h.dirs.zcode, 'dispatch-plan.json'), null]);

    fs.rmSync(path.join(h.dirs.zcode, 'dispatch-plan.json'));
    const none = await loadDispatchTrust({ home: h.home, env: {} });
    assert.deepEqual([none.primaryAgent, none.planPath, none.problem], [null, null, '没有找到分工路由配置（dispatch-plan.json）：无法确认调用方是不是主 Agent']);
    assert.deepEqual([none.effective, none.tasks], [null, null], '路由不可信时分工也不带出：入口不会从中补模型');
    assert.deepEqual(fields(await loadDispatchTrust({ home: h.home, env: {}, paths: [] })), { ...none }, '查找路径可以注入');

    h.write('plugin', '{ not json');
    assert.match((await loadDispatchTrust({ home: h.home, env: {} })).problem, /不是合法的 JSON/);
    h.write('plugin', plan(null));
    assert.match((await loadDispatchTrust({ home: h.home, env: {} })).problem, /没有选定主 Agent/);
    h.write('plugin', plan('claude'));
    assert.match((await loadDispatchTrust({ home: h.home, env: {} })).problem, /不在注册表里/);

    const denied = await loadDispatchTrust({ home: h.home, env: {}, readFile: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } });
    assert.deepEqual([denied.primaryAgent, denied.planPath, denied.problem], [null, path.join(h.dirs.plugin, 'dispatch-plan.json'), '分工路由配置读不出来（EACCES）：停在查找顺序里第一份存在的文件，不去读后面的镜像']);
    assert.equal(String(denied.problem).includes('EACCES: permission denied'), false, '只有错误码，没有原始报错正文');
    const unnamed = await loadDispatchTrust({ home: h.home, env: {}, readFile: async () => { throw new Error('boom'); } });
    assert.match(unnamed.problem, /读不出来（未知错误）/, '没有错误码的异常也算读不出来');
    assert.equal(unnamed.problem.includes('boom'), false);
    const injected = await loadDispatchTrust({ home: h.home, env: {}, paths: ['/fake/plan.json'], readFile: async (file) => (file === '/fake/plan.json' ? JSON.stringify(plan('gemini')) : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))) });
    assert.deepEqual([injected.primaryAgent, injected.planPath, injected.problem], ['gemini', '/fake/plan.json', null]);
  } finally {
    h.cleanup();
  }
});

test('dispatch-trust: routedTask——只在路由把这个任务派给所选目标时才给模型 / 推理强度；effective 优先于旧版 tasks；不跨目标照搬', async () => {
  const h = fakeHome();
  try {
    const rows = {
      effective: {
        orchestrate: { agent: 'codex', model: 'gpt-orch', effort: 'low', customized: false },
        implement: { agent: 'zcode', model: 'glm-impl', effort: null, customized: true },
        debug: { agent: 'gemini', model: 'gem-debug', effort: 'high', customized: false },
        review: { agent: 'codex', model: null, effort: null, customized: false },
      },
      tasks: { implement: { agent: 'codex', model: 'gpt-old', effort: 'x' }, review: { agent: 'zcode', model: 'glm-review-old', effort: null } },
    };
    h.write('plugin', plan('antigravity', rows));
    const trust = await loadDispatchTrust({ home: h.home, env: {}, entryAgent: 'antigravity' });
    assert.deepEqual(routedTask(trust, 'implement', 'zcode'), { model: 'glm-impl', effort: null, customized: true }, '按 effective 给');
    assert.deepEqual(routedTask(trust, 'implement', 'codex'), null, 'effective 把 implement 派给 ZCode：目标选 Codex 时不照搬旧版 tasks 里的 gpt-old');
    assert.deepEqual(routedTask(trust, 'debug', 'GEMINI'), { model: 'gem-debug', effort: 'high', customized: false }, '目标名规范化后比对');
    assert.equal(routedTask(trust, 'debug', 'zcode'), null, '派给 Gemini 的模型不拿给 ZCode 用');
    assert.equal(routedTask(trust, 'review', 'codex'), null, '路由里没写模型也没写强度 = 没有可补的');
    assert.equal(routedTask(trust, 'review', 'zcode'), null, 'effective 里 review 派给 Codex：目标选 ZCode 时不回退去抄旧版 tasks 的模型');
    assert.deepEqual(routedTask({ effective: { implement: { agent: 'zcode', model: 'glm-impl' } }, tasks: rows.tasks }, 'review', 'zcode'), { model: 'glm-review-old', effort: null, customized: false }, 'effective 里没有这一项才看旧版 tasks');
    assert.deepEqual(routedTask({ tasks: rows.tasks }, 'implement', 'codex'), { model: 'gpt-old', effort: 'x', customized: false }, '只有旧版 tasks 的路由文件');
    assert.equal(routedTask(trust, 'orchestrate', 'codex'), null, '不是可派发的任务类型');
    assert.equal(routedTask(trust, 'implement', null), null);
    assert.equal(routedTask(null, 'debug', 'gemini'), null);
    assert.equal(routedTask({ effective: { debug: 'gemini' } }, 'debug', 'gemini'), null, '不是对象的路由项');
    assert.equal(routedTask({ effective: { debug: ['gemini'] } }, 'debug', 'gemini'), null, '数组也不算');
    assert.equal(routedTask({ effective: { debug: { agent: 'gemini', model: '  ', effort: '' } } }, 'debug', 'gemini'), null, '空白字符串当作没写');
    assert.deepEqual(routedTask({ effective: { debug: { agent: 'gemini', model: ' gpt-x ', effort: 3 } } }, 'debug', 'gemini'), { model: 'gpt-x', effort: null, customized: false }, '强度不是字符串就当没写');
    assert.ok(Object.isFrozen(routedTask(trust, 'debug', 'gemini')));
    // 配置本身有问题（没选主 Agent / 不是 JSON）时 effective / tasks 一律是 null：没有可信的分工可补
    h.write('plugin', plan(null, rows));
    assert.deepEqual([routedTask(await loadDispatchTrust({ home: h.home, env: {} }), 'implement', 'zcode'), (await loadDispatchTrust({ home: h.home, env: {} })).effective], [null, null]);
    h.write('plugin', '{ not json');
    assert.equal((await loadDispatchTrust({ home: h.home, env: {} })).tasks, null);
    // 非对象的 effective / tasks 字段不带出
    h.write('plugin', plan('codex', { effective: 'nope', tasks: [1] }));
    const odd = await loadDispatchTrust({ home: h.home, env: {} });
    assert.deepEqual([odd.effective, odd.tasks, odd.problem], [null, null, null]);
  } finally {
    h.cleanup();
  }
});

test('dispatch-trust: 接上统一核心——被派发出来的会话、入口身份或请求自报与路由配置不一致，都在调用适配器之前拦下', async () => {
  const h = fakeHome();
  try {
    h.write('plugin', plan('codex'));
    const calls = { dispatch: 0, capabilities: 0 };
    const adapter = {
      capabilities: () => { calls.capabilities += 1; return { available: true }; },
      dispatch: async (req) => { calls.dispatch += 1; return { dispatchId: req.dispatchId, targetAgent: req.targetAgent, workspace: req.workspace, status: 'completed', nativeSessionId: 's-1', nativeSessionKind: 'session', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true }; },
    };
    const input = { primaryAgent: 'codex', targetAgent: 'zcode', taskType: 'implement', title: '加接口', prompt: '在 server.mjs 里加一个 /api/ping', workspace: '/tmp/board-ws' };
    const dispatched = await dispatchWithAdapter(input, { zcode: adapter }, { trust: await loadDispatchTrust({ home: h.home, env: { AGENT_BOARD_DISPATCHED: 'codex' } }) });
    assert.deepEqual([dispatched.status, dispatched.errorCode, dispatched.errorMessage], ['blocked', 'not_primary_agent', 'ZCode · 调用方校验：当前调用方不是主 Agent，或已在被派发的会话里，不允许派发（当前会话本身是被派发来的执行者（AGENT_BOARD_DISPATCHED=codex），不允许再派发——这是为了防止 Agent 之间循环派发；请自己完成这个任务）。下一步：由看板「记忆配置 → 2. 选择主 Agent」里选定的主 Agent 发起；被派发来的执行者请自己完成任务']);
    const wrongEntry = await dispatchWithAdapter(input, { zcode: adapter }, { trust: await loadDispatchTrust({ home: h.home, env: {}, entryAgent: 'gemini' }) });
    assert.match(wrongEntry.errorMessage, /调用入口固定的主 Agent（Gemini）与分工路由配置里的（Codex）不一致/);
    const selfReported = await dispatchWithAdapter({ ...input, primaryAgent: 'gemini' }, { zcode: adapter }, { trust: await loadDispatchTrust({ home: h.home, env: {}, entryAgent: 'codex' }) });
    assert.match(selfReported.errorMessage, /请求里自报的主 Agent（Gemini）与分工路由配置里的（Codex）不一致/);
    // 调用入口没有固定身份：即使路由配置里有主 Agent、请求也自报一致，也不拿配置里的主 Agent 来补，照样阻断
    const noEntry = await loadDispatchTrust({ home: h.home, env: {} });
    assert.equal(noEntry.entryAgent, null, '没有入口身份就是 null：不从路由配置里推断');
    const missingEntry = await dispatchWithAdapter(input, { zcode: adapter }, { trust: noEntry });
    assert.deepEqual([missingEntry.status, missingEntry.errorCode, missingEntry.dispatched, missingEntry.taskSent], ['blocked', 'not_primary_agent', false, false]);
    assert.match(missingEntry.errorMessage, /调用入口没有固定主 Agent 身份/);
    assert.deepEqual(calls, { dispatch: 0, capabilities: 0 }, '不可信的调用连能力探测都不做');

    const ok = await dispatchWithAdapter(input, { zcode: adapter }, { trust: await loadDispatchTrust({ home: h.home, env: {}, entryAgent: 'codex' }) });
    assert.deepEqual([ok.status, ok.nativeSessionId, calls], ['completed', 's-1', { dispatch: 1, capabilities: 1 }]);
  } finally {
    h.cleanup();
  }
});

test('dispatch-trust: 第一份存在的路由文件读不出来（权限、是目录、I/O 错误）就立即停下——不回退去读后面可能过期的镜像；核心拒绝 problem 非空的上下文', async () => {
  const h = fakeHome();
  try {
    h.write('plugin', plan('codex'));
    h.write('codex', plan('zcode', { staleMirror: true }));
    h.write('zcode', plan('zcode'));
    // 只让插件根那一份读不出来：后面的镜像明明可读，也不能拿它当依据
    const realRead = (file) => fs.readFileSync(file, 'utf8');
    for (const code of ['EACCES', 'EISDIR', 'EIO']) {
      const trust = await loadDispatchTrust({ home: h.home, env: {}, readFile: async (file) => { if (file === path.join(h.dirs.plugin, 'dispatch-plan.json')) throw Object.assign(new Error(`secret ${code}`), { code }); return realRead(file); } });
      assert.deepEqual([trust.primaryAgent, trust.planPath, trust.problem], [null, path.join(h.dirs.plugin, 'dispatch-plan.json'), `分工路由配置读不出来（${code}）：停在查找顺序里第一份存在的文件，不去读后面的镜像`], code);
      assert.equal(trust.problem.includes('secret'), false);
      // 接上核心：即使请求自报的主 Agent 与后一份镜像里的相同，也阻断
      const calls = { dispatch: 0 };
      const adapter = { dispatch: async () => { calls.dispatch += 1; return null; } };
      const result = await dispatchWithAdapter({ primaryAgent: 'zcode', targetAgent: 'codex', taskType: 'implement', title: '加接口', prompt: '在 server.mjs 里加一个 /api/ping', workspace: '/tmp/board-ws' }, { codex: adapter }, { trust: { ...trust, entryAgent: 'zcode' } });
      assert.deepEqual([result.status, result.errorCode, result.errorStage, calls.dispatch], ['blocked', 'not_primary_agent', '调用方校验', 0], code);
      assert.match(result.errorMessage, new RegExp(`分工路由配置读不出来（${code}）`));
    }
    // 路由文件所在的位置是一个目录：真实文件系统读目录报 EISDIR，同样停下
    fs.rmSync(path.join(h.dirs.plugin, 'dispatch-plan.json'));
    fs.mkdirSync(path.join(h.dirs.plugin, 'dispatch-plan.json'));
    const isDir = await loadDispatchTrust({ home: h.home, env: {} });
    assert.deepEqual([isDir.primaryAgent, isDir.problem], [null, '分工路由配置读不出来（EISDIR）：停在查找顺序里第一份存在的文件，不去读后面的镜像']);
    // 确实不存在（ENOENT）才看下一份
    fs.rmdirSync(path.join(h.dirs.plugin, 'dispatch-plan.json'));
    const mirror = await loadDispatchTrust({ home: h.home, env: {} });
    assert.deepEqual([mirror.primaryAgent, mirror.planPath, mirror.problem], ['zcode', path.join(h.dirs.codex, 'dispatch-plan.json'), null]);
  } finally {
    h.cleanup();
  }
});
