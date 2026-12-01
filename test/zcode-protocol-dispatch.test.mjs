/**
 * zcode-protocol-dispatch.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 用一个假的 ZCode app-server（同样按行分隔的 JSON 协议）与假 HOME 里的假桌面索引库验证派发助手：按路由选模型、推理强度、退出码、
 * 对服务端反向请求的应答，以及缺省 client-required 的发送前确认与「不回退」边界。不启动任何真的 Agent，不读真实索引。
 * 入口身份 --primary 必填（调用方自己说出是谁，再与路由核对）：缺失 / 非法 / 与路由不一致都在起协议进程之前退出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_KEYS, isKnownAgent } from '../agent-registry.mjs';
import { CLIENT_REQUIRED, EXIT, BOARD_VISIBLE, exitCodeFor, modelFromPlan, parseArgs, publicResult } from '../zcode-protocol-dispatch.mjs';
import { pickModel } from '../zcode-adapter.mjs';
import { DEPTH_ENV, DISPATCHED_ENV } from '../dispatch-trust.mjs';
import { FAKE_ZCODE_SERVER, makeZcodeIndex } from './fixtures/zcode-desktop-index.mjs';

const sqlite = await import('node:sqlite').catch(() => null);
const DatabaseSync = sqlite?.DatabaseSync ?? null;

const HELPER = fileURLToPath(new URL('../zcode-protocol-dispatch.mjs', import.meta.url));
const created = [];
process.on('exit', () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); created.push(dir); return dir; };
/** 助手按环境里的防循环标记判断调用方：测试进程自己可能是被派发出来的，这里一律去掉。 */
const CLEAN_ENV = { ...process.env };
delete CLEAN_ENV[DISPATCHED_ENV];
delete CLEAN_ENV[DEPTH_ENV];

function setup({ env = {}, plan = null, listed = [{}] } = {}) {
  const dir = tempDir('agent-board-zpd-');
  fs.mkdirSync(path.join(dir, 'fake'));
  const zcode = path.join(dir, 'fake', 'zcode.cjs');
  fs.copyFileSync(FAKE_ZCODE_SERVER, zcode);
  const home = path.join(dir, 'home');
  const indexFile = makeZcodeIndex(home, dir, listed);
  const planFile = path.join(dir, 'dispatch-plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan ?? {
    primaryAgent: 'codex',
    tasks: { implement: null, debug: null, review: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' } },
    effective: {
      orchestrate: { agent: 'codex', model: 'gpt-6.2-sol', effort: null, customized: false },
      implement: { agent: 'zcode', model: 'glm-5.3', effort: null, customized: false },
      debug: { agent: 'zcode', model: 'glm-5.4', effort: 'high', customized: false },
      review: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high', customized: true },
    },
  }));
  const promptFile = path.join(dir, 'prompt.txt');
  fs.writeFileSync(promptFile, '请只读分析这个发布日志');
  const logFile = path.join(dir, 'fake.log');
  const baseEnv = { ...CLEAN_ENV, FAKE_LOG: logFile, ZCODE_DISPATCH_MODEL: '', ZCODE_DISPATCH_EFFORT: '', HOME: home, ...env };
  // 缺省带 --primary codex（与假路由一致）；要验证入口身份的用例自己覆盖它
  const run = (args, extraEnv = {}, override = []) => spawnSync(process.execPath, [HELPER, 'exec', '--primary', 'codex', '--zcode', zcode, '--cwd', dir, '--home', home, '--plan-file', planFile, '--prompt-file', promptFile, ...args, ...override], { encoding: 'utf8', env: { ...baseEnv, ...extraEnv }, timeout: 20_000 });
  const requests = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { dir, home, zcode, planFile, promptFile, logFile, indexFile, run, requests, baseEnv };
}
const methods = (t) => t.requests().filter((row) => row.method).map((row) => row.method);

test('parseArgs：--key value 与 --key=value 都认，子命令与任务说明是位置参数；新增 --visibility / --json / --title / --home；多余或缺值的参数报错', () => {
  const parsed = parseArgs(['exec', '--primary', 'gemini', '--zcode=/a/zcode.cjs', '--cwd', '/tmp', '--mode', 'yolo', '--task', 'debug', '--plan-file', '/p.json', '--model', 'glm-5.4', '--session', 'sess_1', '--visibility=board-visible', '--json', '--title', '修复登录', '--home', '/h', '任务说明']);
  assert.deepEqual([parsed.subcmd, parsed.primary, parsed.zcode, parsed.cwd, parsed.mode, parsed.task, parsed.planFile, parsed.model, parsed.session, parsed.visibility, parsed.json, parsed.title, parsed.home, parsed.prompt], ['exec', 'gemini', '/a/zcode.cjs', '/tmp', 'yolo', 'debug', '/p.json', 'glm-5.4', 'sess_1', 'board-visible', true, '修复登录', path.resolve('/h'), '任务说明']);
  const plain = parseArgs(['exec', '--zcode', 'x']);
  assert.deepEqual([plain.mode, plain.primary], ['plan', null], '默认只读；入口身份没有缺省值');
  assert.equal(plain.visibility, null, '可见性缺省由 run 定为 client-required');
  assert.throws(() => parseArgs(['exec', '--zcode']), /缺少取值/);
  assert.throws(() => parseArgs(['exec', '--nope', 'x']), /未知参数/);
  assert.throws(() => parseArgs(['exec', 'a', 'b', '--zcode', 'x']), /多余的位置参数/);
});

test('exitCodeFor / publicResult：client-required 下任何阻断都是 6；看板可见沿用 3 / 4；结果只带白名单字段', () => {
  assert.equal(exitCodeFor({ status: 'completed' }), EXIT.OK);
  assert.equal(exitCodeFor({ status: 'failed', errorCode: 'timeout' }), EXIT.FAILED);
  assert.equal(exitCodeFor({ status: 'failed', errorCode: 'cancelled' }), EXIT.INTERRUPTED);
  assert.equal(exitCodeFor({ status: 'blocked', errorCode: 'model_unavailable' }), EXIT.BLOCKED);
  assert.equal(exitCodeFor({ status: 'blocked', errorCode: 'conversation_not_persisted' }), EXIT.BLOCKED);
  assert.equal(exitCodeFor({ reason: 'self-executed' }), EXIT.BLOCKED);
  assert.equal(exitCodeFor({ status: 'blocked', errorCode: 'model_unavailable' }, BOARD_VISIBLE), EXIT.MODEL_UNAVAILABLE);
  assert.equal(exitCodeFor({ status: 'blocked', errorCode: 'protocol_unsupported' }, BOARD_VISIBLE), EXIT.PROTOCOL_UNAVAILABLE);
  const pub = publicResult({ status: 'completed', dispatchId: 'd1', nativeSessionId: 'sess_1', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true, detail: '摘要', prompt: 'PROMPT-SECRET', errorStage: null, primaryAgent: 'codex' });
  assert.deepEqual(pub, { dispatchId: 'd1', status: 'completed', nativeSessionId: 'sess_1', clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true, detail: '摘要' });
  assert.ok(!JSON.stringify(pub).includes('PROMPT-SECRET'));
});

test('pickModel 经适配器导出：按 modelId 或 providerId/modelId 精确匹配；同名多个提供方时优先默认模型的提供方；不跨提供方猜；被禁用的不选', () => {
  const available = [
    { ref: { providerId: 'new-provider', modelId: 'glm-5.4' } },
    { ref: { providerId: 'zai-api', modelId: 'glm-5.4' } },
    { ref: { providerId: 'zai-api', modelId: 'GLM-5.3' } },
    { ref: { providerId: 'new-provider', modelId: 'glm-5.3' }, disabledReason: '未登录' },
  ];
  assert.equal(pickModel(available, 'glm-5.4', 'zai-api').ref.providerId, 'zai-api', '同一个模型名有两个提供方：取默认模型所在的提供方');
  assert.equal(pickModel(available, 'glm-5.4').ref.providerId, 'new-provider', '没有偏好时取先出现的');
  assert.equal(pickModel(available, 'zai-api/glm-5.4').ref.providerId, 'zai-api', '带提供方的全名');
  assert.equal(pickModel(available, 'glm-5.3'), null, '被禁用的不算可选，也不拿别的提供方下大小写不同的 GLM-5.3 顶替');
  assert.equal(pickModel(available, 'glm-5.3', 'zai-api').ref.modelId, 'GLM-5.3', '只在默认模型所在的提供方里放宽大小写');
  assert.equal(pickModel(available, 'Glm-5.3', 'new-provider'), null, '默认提供方里被禁用的也不选');
  assert.equal(pickModel(available, 'glm_5.3'), null, '找不到就是 null');
  assert.equal(pickModel(null, 'x'), null);
});

test('modelFromPlan：先看 effective 再看旧版 tasks；不是派给 ZCode 的、没写模型的、未知任务都返回 null', () => {
  const plan = { tasks: { implement: { agent: 'zcode', model: 'glm-5.3', effort: '' } }, effective: { implement: { agent: 'zcode', model: 'glm-5.4', effort: 'high', customized: false }, review: { agent: 'codex', model: 'gpt-x', effort: 'high' } } };
  assert.deepEqual(modelFromPlan(plan, 'implement'), { model: 'glm-5.4', effort: 'high', customized: false }, 'effective 优先');
  assert.deepEqual(modelFromPlan(plan, 'review'), null, '派给 Codex 的任务不是 ZCode 要用的模型');
  assert.deepEqual(modelFromPlan({ tasks: plan.tasks }, 'implement'), { model: 'glm-5.3', effort: null, customized: false }, '旧版路由文件只有 tasks');
  assert.deepEqual(modelFromPlan(plan, 'orchestrate'), null, '不是可派发的任务类型');
  assert.deepEqual(modelFromPlan({ effective: { debug: { agent: 'zcode', model: null } } }, 'debug'), null, '没写模型');
  assert.deepEqual(modelFromPlan(null, 'debug'), null);
});

test('缺省 client-required：桌面索引收录了会话 → 确认后才发任务；按路由选模型与推理强度；任务说明经文件传入；退出码 0', { skip: !DatabaseSync }, () => {
  const t = setup();
  const res = t.run(['--task', 'debug', '--mode', 'plan']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  assert.equal(res.stdout, '这一轮调用了 2 次工具。最后一条回复（全文）：FAKE-REPLY\n');
  const calls = t.requests();
  const setModel = calls.find((row) => row.method === 'session/setModel');
  assert.deepEqual([setModel.params.model.providerId, setModel.params.model.modelId, setModel.params.model.options.reasoningLevel, setModel.params.persistAsWorkspaceLastUsed], ['new-provider', 'glm-5.4', 'high', false], '不动用户在工作区里上次用的模型');
  assert.match(res.stderr, /模型：new-provider\/glm-5\.4（推理 high）· 来源：分工路由里的 debug（默认推荐）/);
  assert.match(res.stderr, /会话：sess_fake_1 · 已在 ZCode 客户端的任务列表里确认/);
  const create = calls.find((row) => row.method === 'session/create');
  assert.deepEqual([create.params.mode, create.params.titleGenerationEnabled], ['plan', false], '不自动生成标题（省一次模型调用）');
  assert.deepEqual(methods(t), ['session/create', 'session/setModel', 'session/subscribe', 'session/send', 'session/close']);
  assert.match(calls.find((row) => row.method === 'session/send').params.content, /请只读分析这个发布日志/);
  // 被派发的会话进程：环境里带防循环标记，命令行里没有任务说明（只有 app-server --stdio）
  const started = calls.find((row) => row.started);
  assert.equal(started.dispatched, 'codex');
  assert.equal(started.depth, '1');
  assert.deepEqual(started.argv, ['app-server', '--stdio']);
  assert.ok(!res.stderr.includes('TITLE-SECRET'));
});

test('派发助手：服务端反过来发的请求（运行偏好等）一律回「不支持」，ZCode 照常建会话', { skip: !DatabaseSync }, () => {
  const t = setup();
  const res = t.run(['--task', 'implement']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  const answered = t.requests().find((row) => row.got === 'client-response');
  assert.deepEqual([answered.id, answered.error.code], ['srv-req-1', -32601]);
});

test('派发助手：--model 与环境变量优先于路由；路由里的推理强度不在档位里时用这个模型的默认档位并说明；--json 只输出白名单字段', { skip: !DatabaseSync }, () => {
  const t = setup();
  const res = t.run(['--task', 'implement', '--model', 'zai-api/GLM-5.4', '--effort', 'max', '--json']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  const model = t.requests().find((row) => row.method === 'session/setModel').params.model;
  assert.deepEqual([model.providerId, model.modelId, model.options.reasoningLevel], ['zai-api', 'GLM-5.4', 'high'], 'max 不在 zai-api 的档位里：用 GLM-5.4 的默认档位 high（ZCode 要求必须带档位）');
  assert.match(res.stderr, /推理强度「max」不在 GLM-5.4 的档位里（low \/ high），用它的默认档位/);
  assert.match(res.stderr, /来源：--model/);
  const out = JSON.parse(res.stdout);
  assert.deepEqual([out.status, out.nativeSessionId, out.clientVisibility, out.visibilitySource, out.model, out.effort, out.taskSent, out.dispatched], ['completed', 'sess_fake_1', 'confirmed', 'zcode-desktop-index', 'zai-api/GLM-5.4', 'max', true, true]);
  assert.ok(!res.stdout.includes('请只读分析'));
  const env = setup({ env: { ZCODE_DISPATCH_MODEL: 'glm-5.3', ZCODE_DISPATCH_EFFORT: 'low' } });
  const viaEnv = env.run(['--task', 'debug']);
  assert.equal(viaEnv.status, EXIT.OK, viaEnv.stderr);
  assert.match(viaEnv.stderr, /模型：new-provider\/glm-5\.3（推理 low）· 来源：环境变量 ZCODE_DISPATCH_MODEL/);
});

test('缺省 client-required：桌面索引里没有这个会话 → 退出码 6 阻断，session/send 一次都不发，不回退（不是 3 / 4 / 5）', { skip: !DatabaseSync }, () => {
  for (const rows of [[], [{ task_id: 'sess_other' }], [{ archived: 1 }], [{ workspace_path: '/elsewhere' }]]) {
    const t = setup({ listed: rows });
    const res = t.run(['--task', 'debug']);
    assert.equal(res.status, EXIT.BLOCKED, res.stderr);
    assert.match(res.stderr, /阻断（conversation_not_persisted）：ZCode · 发送前校验：.*没有进入 ZCode 客户端的任务列表/);
    assert.equal(methods(t).includes('session/send'), false, '没有发任务');
    assert.equal(res.stdout, '');
  }
});

test('缺省 client-required：桌面索引不可用（没有库 / 结构不对 / node:sqlite 不可用）→ 起进程之前就阻断，退出码 6', { skip: !DatabaseSync }, () => {
  const missing = setup({ listed: [{}] });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(missing.indexFile + suffix, { force: true });
  let res = missing.run(['--task', 'debug']);
  assert.equal(res.status, EXIT.BLOCKED, res.stderr);
  assert.match(res.stderr, /阻断（client_visibility_unconfirmed）：.*桌面端的会话目录不存在/);
  assert.equal(fs.existsSync(missing.logFile), false, '没有启动协议进程');
  // 结构不对（这一端升级了）：同样不猜、不发
  const stale = setup({ listed: [{}] });
  const db = new DatabaseSync(stale.indexFile);
  db.exec('ALTER TABLE tasks DROP COLUMN cli_deleted');
  db.close();
  res = stale.run(['--task', 'debug']);
  assert.equal(res.status, EXIT.BLOCKED, res.stderr);
  assert.match(res.stderr, /结构与核实过的版本不一致/);
  assert.equal(fs.existsSync(stale.logFile), false);
});

test('缺省 client-required：路由里的模型在 ZCode 里不可用 → 退出码 6（不再是 3），任务不发出，会话关掉', { skip: !DatabaseSync }, () => {
  const t = setup();
  const res = t.run(['--task', 'debug', '--model', 'glm-9.9']);
  assert.equal(res.status, EXIT.BLOCKED, res.stderr);
  assert.match(res.stderr, /阻断（model_unavailable）：ZCode · 设置模型：.*没有 glm-9\.9/);
  assert.equal(methods(t).includes('session/send'), false, '没有发任务');
  assert.ok(methods(t).includes('session/close'), '会话关掉');
  assert.equal(res.stdout, '');
});

test('缺省 client-required：协议建会话报错 / ZCode 发送前拒绝 → 都是退出码 6 阻断；看板可见模式下同一情况是 4（都表示没发出，但缺省路径不回退）', { skip: !DatabaseSync }, () => {
  const error = setup({ env: { FAKE_CREATE_ERROR: '1' } });
  let res = error.run(['--task', 'debug']);
  assert.equal(res.status, EXIT.BLOCKED);
  assert.match(res.stderr, /阻断（dispatch_failed）：ZCode · 建立会话：.*app-server 返回了错误/);
  assert.ok(!res.stderr.includes('boom'), '服务端报错原文不外传');
  assert.equal(methods(error).includes('session/send'), false);
  const rejected = setup({ env: { FAKE_REJECT_SEND: '1' } });
  res = rejected.run(['--task', 'debug']);
  assert.equal(res.status, EXIT.BLOCKED);
  assert.match(res.stderr, /阻断（dispatch_failed）：.*session\/send 返回错误 -32010/);
  // 同一情况在显式看板可见模式下：沿用旧的退出码 4
  const legacyError = setup({ env: { FAKE_CREATE_ERROR: '1' } });
  res = legacyError.run(['--task', 'debug', '--visibility', 'board-visible']);
  assert.equal(res.status, EXIT.PROTOCOL_UNAVAILABLE, res.stderr);
  const legacyRejected = setup({ env: { FAKE_REJECT_SEND: '1' } });
  res = legacyRejected.run(['--task', 'debug', '--visibility', 'board-visible']);
  assert.equal(res.status, EXIT.PROTOCOL_UNAVAILABLE);
  const legacyModel = setup();
  res = legacyModel.run(['--task', 'debug', '--model', 'glm-9.9', '--visibility', 'board-visible']);
  assert.equal(res.status, EXIT.MODEL_UNAVAILABLE);
});

test('任务发出后失败 → 退出码 1（两种模式都一样），不退回、不重发；报错原文不外传', { skip: !DatabaseSync }, () => {
  for (const extra of [[], ['--visibility', 'board-visible']]) {
    const t = setup();
    fs.writeFileSync(t.promptFile, 'PLEASE-FAIL 这次一定失败');
    const res = t.run(['--task', 'debug', ...extra]);
    assert.equal(res.status, EXIT.FAILED, res.stderr);
    assert.match(res.stderr, /任务已发出但失败（dispatch_failed）：ZCode · 等待结果：.*ZCode 报告这一轮失败（原因类别：其它）.*会话：sess_fake_1/);
    assert.ok(!res.stderr.includes('provider exploded'));
    assert.equal(methods(t).filter((m) => m === 'session/send').length, 1, '只发一次');
  }
});

test('调用方不是主 Agent：被派发出来的会话（环境里有防循环标记）/ 路由配置缺失 / 主 Agent 就是 ZCode → 退出码 6，什么都没执行', { skip: !DatabaseSync }, () => {
  const dispatched = setup();
  let res = dispatched.run(['--task', 'debug'], { [DISPATCHED_ENV]: 'codex', [DEPTH_ENV]: '1' });
  assert.equal(res.status, EXIT.BLOCKED, res.stderr);
  assert.match(res.stderr, /阻断（not_primary_agent）：.*当前会话本身是被派发来的执行者/);
  assert.equal(fs.existsSync(dispatched.logFile), false, '没有启动协议进程');
  res = dispatched.run(['--task', 'debug'], { [DEPTH_ENV]: '2' });
  assert.equal(res.status, EXIT.BLOCKED, '只有深度标记也算被派发');
  const noPlan = setup({ plan: { primaryAgent: 'codex' } });
  fs.rmSync(noPlan.planFile);
  res = noPlan.run(['--task', 'debug', '--model', 'glm-5.4']);
  assert.equal(res.status, EXIT.BLOCKED, res.stderr);
  assert.match(res.stderr, /阻断：没有找到分工路由配置/);
  assert.equal(fs.existsSync(noPlan.logFile), false);
  const broken = setup();
  fs.writeFileSync(broken.planFile, '{ not json');
  res = broken.run(['--task', 'debug', '--model', 'glm-5.4']);
  assert.equal(res.status, EXIT.BLOCKED);
  assert.match(res.stderr, /阻断：分工路由配置不是合法的 JSON/);
  const self = setup({ plan: { primaryAgent: 'zcode' } });
  // 调用方如实报 zcode（与路由一致）：路由给自己，不创建派发
  res = self.run(['--task', 'debug', '--model', 'glm-5.4'], {}, ['--primary', 'zcode']);
  assert.equal(res.status, EXIT.BLOCKED, res.stderr);
  assert.match(res.stderr, /阻断：分工路由里当前主 Agent 就是 ZCode，这一步不创建派发/);
  assert.equal(fs.existsSync(self.logFile), false, '自执行路由不创建派发');
});

test('入口身份 --primary 必填：缺失 / 空白 / 不在注册表里 → 参数错误（退出码 2），不读标准输入、不起协议进程；与路由不一致 → 阻断（退出码 6）；四端主 Agent 各自带自己的身份才放行', { skip: !DatabaseSync }, () => {
  const t = setup();
  const base = ['--zcode', t.zcode, '--cwd', t.dir, '--home', t.home, '--plan-file', t.planFile];
  // 缺 --primary：不给任务说明（标准输入是空的、也不该去等它）就应当立刻以参数错误退出
  const missing = spawnSync(process.execPath, [HELPER, 'exec', ...base], { encoding: 'utf8', env: { ...t.baseEnv, ZCODE_DISPATCH_MODEL: 'glm-5.4' }, input: '只读分析', timeout: 20_000 });
  assert.deepEqual([missing.status, missing.stdout, /缺少 --primary/.test(missing.stderr), /本机的编排约定，不是操作系统级鉴权/.test(missing.stderr)], [EXIT.USAGE, '', true, true], missing.stderr);
  assert.ok(missing.stderr.includes(AGENT_KEYS.join(' | ')), '提示里列出可用的身份');
  for (const bad of ['   ', 'claude']) {
    const res = spawnSync(process.execPath, [HELPER, 'exec', '--primary', bad, ...base, '--prompt-file', t.promptFile], { encoding: 'utf8', env: t.baseEnv, timeout: 20_000 });
    assert.equal(res.status, EXIT.USAGE, `${JSON.stringify(bad)} → ${res.stderr}`);
    assert.match(res.stderr, bad.trim() === '' ? /缺少 --primary/ : /--primary 必须是注册表里的 Agent/);
  }
  assert.equal(fs.existsSync(t.logFile), false, '以上一次都没有起协议进程');
  assert.deepEqual(AGENT_KEYS, ['antigravity', 'codex', 'zcode', 'gemini']);
  assert.equal(isKnownAgent('Codex '), true, '注册表自己会规范化：大小写与首尾空白不算非法身份，由核心规范化后与路由比对');
  // 身份与路由不一致：阻断（退出码 6），什么都没执行
  const mismatch = t.run(['--task', 'debug'], {}, ['--primary', 'gemini']);
  assert.deepEqual([mismatch.status, /阻断（not_primary_agent）：.*调用入口固定的主 Agent（Gemini）与分工路由配置里的（Codex）不一致/.test(mismatch.stderr), fs.existsSync(t.logFile)], [EXIT.BLOCKED, true, false], mismatch.stderr);
  // 四端主 Agent：路由分别选谁，调用方就得带谁的身份（目标都是 ZCode；ZCode 当主 Agent 时是「自己做」）
  for (const [primary, expectOk] of [['antigravity', true], ['codex', true], ['gemini', true], ['zcode', false]]) {
    const f = setup({ plan: { primaryAgent: primary, effective: { debug: { agent: 'zcode', model: 'glm-5.4', effort: 'high', customized: false } } } });
    const res = f.run(['--task', 'debug'], {}, ['--primary', primary]);
    assert.equal(res.status, expectOk ? EXIT.OK : EXIT.BLOCKED, `${primary} → ${res.stderr}`);
    const sent = methods(f).includes('session/send');
    assert.equal(sent, expectOk, primary === 'zcode' ? '主 Agent 就是 ZCode：不创建派发' : `${primary} 作为主 Agent 派给 ZCode`);
    if (expectOk) assert.equal(f.requests().find((row) => row.started).dispatched, primary, '防循环标记按路由里的主 Agent');
    else assert.match(res.stderr, /分工路由里当前主 Agent 就是 ZCode/);
  }
});

test('缺省模式的硬规则：build / edit / guarded 模式、续跑、任务说明放命令行、未知可见性 → 都是参数错误（退出码 2），不起进程', { skip: !DatabaseSync }, () => {
  const t = setup();
  const cases = [
    [['--mode', 'build'], /client-required 下只支持 --mode plan（只读，缺省）或 yolo/],
    [['--mode', 'guarded'], /client-required 下只支持/],
    [['--visibility', 'bogus'], /不支持的 --visibility：bogus/],
    [['--session', 'sess_old'], /续跑已有会话只在显式 --visibility board-visible 下支持/],
    [['--task', 'nope'], /未知的任务类型/],
    [['--model', 'bad model!'], /模型名不合法/],
  ];
  for (const [args, pattern] of cases) {
    const res = t.run(args);
    assert.equal(res.status, EXIT.USAGE, `${args.join(' ')} → ${res.stderr}`);
    assert.match(res.stderr, pattern);
  }
  const positional = spawnSync(process.execPath, [HELPER, 'exec', '--primary', 'codex', '--zcode', t.zcode, '--cwd', t.dir, '--home', t.home, '--plan-file', t.planFile, '任务说明放在参数里'], { encoding: 'utf8', env: t.baseEnv, timeout: 20_000 });
  assert.equal(positional.status, EXIT.USAGE);
  assert.match(positional.stderr, /任务说明不能放在命令行参数里/);
  const resume = spawnSync(process.execPath, [HELPER, 'resume', '--primary', 'codex', '--zcode', t.zcode, '--cwd', t.dir, '--home', t.home, '--plan-file', t.planFile, '--prompt-file', t.promptFile, '--session', 'sess_old_1'], { encoding: 'utf8', env: t.baseEnv, timeout: 20_000 });
  assert.equal(resume.status, EXIT.USAGE);
  assert.match(resume.stderr, /续跑已有会话只在显式/);
  const empty = setup();
  fs.writeFileSync(empty.promptFile, '   ');
  assert.equal(empty.run(['--task', 'debug']).status, EXIT.USAGE, '任务说明为空');
  assert.equal(methods(t).length, 0, '这些都不起协议进程');
});

test('缺省模式：--mode yolo（可写）按 access: write 建会话；没有要指定的模型时用 ZCode 默认模型、不退出 5；--title 进请求', { skip: !DatabaseSync }, () => {
  const t = setup();
  const res = t.run(['--mode', 'yolo', '--title', '修复登录', '--json']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  const calls = t.requests();
  assert.equal(calls.find((row) => row.method === 'session/create').params.mode, 'yolo');
  assert.deepEqual(methods(t), ['session/create', 'session/subscribe', 'session/send', 'session/close'], '没给模型就不设');
  assert.equal(JSON.parse(res.stdout).status, 'completed');
});

test('看板可见模式（显式）：没有要指定的模型（任务不是派给 ZCode 的）→ 退出码 5，不起协议进程', { skip: !DatabaseSync }, () => {
  const t = setup();
  const res = t.run(['--task', 'review', '--visibility', 'board-visible']);
  assert.equal(res.status, EXIT.NO_MODEL);
  assert.match(res.stderr, /没有要指定的模型/);
  assert.equal(fs.existsSync(t.logFile), false, '没有启动协议进程');
});

test('看板可见模式（显式）：不查桌面索引也能发；resume --session 走 session/resume，缺 --session 是参数错误；位置参数的任务说明只在这里允许', { skip: !DatabaseSync }, () => {
  const t = setup({ listed: [] });
  // 续跑的会话回报 plan：只读任务可以发；回报 build（或别的模式）时只读任务不发（退出码 4，看板可见模式下沿用「没发出」的旧码）
  const ok = spawnSync(process.execPath, [HELPER, 'resume', '--primary', 'codex', '--zcode', t.zcode, '--cwd', t.dir, '--home', t.home, '--plan-file', t.planFile, '--prompt-file', t.promptFile, '--session', 'sess_old_1', '--visibility', 'board-visible', '--task', 'debug'], { encoding: 'utf8', env: { ...t.baseEnv, FAKE_RESUME_MODE: 'plan' }, timeout: 20_000 });
  assert.equal(ok.status, EXIT.OK, ok.stderr);
  assert.equal(t.requests().find((row) => row.method === 'session/resume').params.sessionId, 'sess_old_1');
  assert.match(ok.stderr, /未在 ZCode 客户端的任务列表里确认/);
  const stale = setup({ listed: [] });
  const notPlan = spawnSync(process.execPath, [HELPER, 'resume', '--primary', 'codex', '--zcode', stale.zcode, '--cwd', stale.dir, '--home', stale.home, '--plan-file', stale.planFile, '--prompt-file', stale.promptFile, '--session', 'sess_old_1', '--visibility', 'board-visible', '--task', 'debug'], { encoding: 'utf8', env: stale.baseEnv, timeout: 20_000 });
  assert.deepEqual([notPlan.status, /只读任务要求会话明确是 plan 模式，但续跑的会话的模式是 build：只读任务不能在 build 模式下发出/.test(notPlan.stderr), methods(stale).includes('session/send')], [EXIT.PROTOCOL_UNAVAILABLE, true, false], notPlan.stderr);
  const writable = setup({ listed: [] });
  const yolo = spawnSync(process.execPath, [HELPER, 'resume', '--primary', 'codex', '--zcode', writable.zcode, '--cwd', writable.dir, '--home', writable.home, '--plan-file', writable.planFile, '--prompt-file', writable.promptFile, '--session', 'sess_old_1', '--visibility', 'board-visible', '--task', 'debug', '--mode', 'yolo'], { encoding: 'utf8', env: { ...writable.baseEnv, FAKE_RESUME_MODE: 'yolo' }, timeout: 20_000 });
  assert.equal(yolo.status, EXIT.OK, yolo.stderr);
  const bad = spawnSync(process.execPath, [HELPER, 'resume', '--primary', 'codex', '--zcode', t.zcode, '--model', 'glm-5.4', '--visibility', 'board-visible', '任务'], { encoding: 'utf8', env: { ...CLEAN_ENV, ZCODE_DISPATCH_MODEL: '' }, timeout: 20_000 });
  assert.equal(bad.status, EXIT.USAGE);
  assert.match(bad.stderr, /resume 需要 --session ID/);
  const positional = spawnSync(process.execPath, [HELPER, 'exec', '--primary', 'codex', '--zcode', t.zcode, '--cwd', t.dir, '--home', t.home, '--plan-file', t.planFile, '--visibility', 'board-visible', '--model', 'glm-5.4', '位置参数的任务说明'], { encoding: 'utf8', env: t.baseEnv, timeout: 20_000 });
  assert.equal(positional.status, EXIT.OK, positional.stderr);
  assert.equal(t.requests().filter((row) => row.method === 'session/send').at(-1).params.content, '位置参数的任务说明');
  const explicit = setup({ listed: [{}] });
  const viaFlag = explicit.run(['--task', 'debug', '--visibility=client-required']);
  assert.equal(viaFlag.status, EXIT.OK, viaFlag.stderr);
});

test('入口文件不存在是参数错误；单独拷走的副本 --help 能用，真正派发时提示必须整包安装', { skip: !DatabaseSync }, () => {
  const missing = setup();
  const gone = spawnSync(process.execPath, [HELPER, 'exec', '--zcode', path.join(missing.dir, 'nope.cjs'), '--task', 'debug', '--plan-file', missing.planFile, '--prompt-file', missing.promptFile], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(gone.status, EXIT.USAGE, '入口文件不存在是参数错误');
  const dir = tempDir('agent-board-zpd-lone-');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(HELPER, path.join(dir, 'scripts', 'zcode-dispatch.mjs'));
  const lone = spawnSync(process.execPath, [path.join(dir, 'scripts', 'zcode-dispatch.mjs'), 'exec', '--primary', 'codex', '--zcode', missing.zcode, '--cwd', dir, '--prompt-file', missing.promptFile, '--visibility', 'board-visible', '--model', 'glm-5.4'], { encoding: 'utf8', env: { ...CLEAN_ENV, ZCODE_DISPATCH_MODEL: '' }, timeout: 20_000 });
  assert.equal(lone.status, EXIT.USAGE, lone.stderr);
  assert.match(lone.stderr, /技能包必须整包安装/);
});

test('派发助手经软链接路径运行时也要真正执行（macOS 的 /tmp、/var 本身就是软链接，之前会静默退出 0）', () => {
  const dir = tempDir('agent-board-zpd-link-');
  fs.mkdirSync(path.join(dir, 'real', 'scripts'), { recursive: true });
  fs.copyFileSync(HELPER, path.join(dir, 'real', 'scripts', 'zcode-dispatch.mjs'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  const viaLink = spawnSync(process.execPath, [path.join(dir, 'link', 'scripts', 'zcode-dispatch.mjs'), '--help'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(viaLink.status, EXIT.OK, viaLink.stderr);
  assert.match(viaLink.stdout, /缺省 client-required：发任务之前先在 ZCode 桌面端自己的任务索引里确认会话已收录/);
  assert.match(viaLink.stdout, /--primary <codex\|zcode\|gemini\|antigravity>/, '用法里写明 --primary 必填');
  const viaReal = spawnSync(process.execPath, [path.join(dir, 'real', 'scripts', 'zcode-dispatch.mjs'), '--help'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(viaReal.status, EXIT.OK, viaReal.stderr);
});
