/**
 * zcode-protocol-dispatch.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 用一个假的 ZCode app-server（同样按行分隔的 JSON 协议）验证派发助手：按路由选模型、推理强度、退出码、
 * 对服务端反向请求的应答，以及「任务发出之前才允许退回」的边界。不启动任何真的 Agent。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, pickModel, modelHint, modelFromPlan, EXIT } from '../zcode-protocol-dispatch.mjs';

const HELPER = fileURLToPath(new URL('../zcode-protocol-dispatch.mjs', import.meta.url));
const created = [];
process.on('exit', () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); created.push(dir); return dir; };

// 假的 ZCode app-server：记下收到的每个请求；可选模型里有同名不同提供方的、有被禁用的；行为由环境变量控制
const FAKE_SERVER = `
const fs = require('node:fs');
const log = (obj) => { fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(obj) + '\\n'); };
const available = [
  { ref: { providerId: 'new-provider', modelId: 'glm-5.3' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }, { value: 'max' }], defaultLevel: 'max' } },
  { ref: { providerId: 'new-provider', modelId: 'glm-5.4' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }, { value: 'max' }], defaultLevel: 'max' } },
  { ref: { providerId: 'zai-api', modelId: 'GLM-5.4' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }], defaultLevel: 'high' } },
  { ref: { providerId: 'new-provider', modelId: 'disabled-one' }, disabledReason: '未登录' },
];
let seq = 0;
let model = { providerId: 'new-provider', modelId: 'glm-5.3', options: { reasoningLevel: 'max' } };
// 测试用环境变量控制假服务端的可选模型：换默认模型所在的提供方、让某个模型彻底不出现、让某个模型被禁用
if (process.env.FAKE_CURRENT_PROVIDER) model.providerId = process.env.FAKE_CURRENT_PROVIDER;
const keyOfModel = (a) => a.ref.providerId + '/' + a.ref.modelId;
for (const key of (process.env.FAKE_HIDE || '').split(',').filter(Boolean)) { const i = available.findIndex((a) => keyOfModel(a) === key); if (i >= 0) available.splice(i, 1); }
for (const key of (process.env.FAKE_DISABLE || '').split(',').filter(Boolean)) { const hit = available.find((a) => keyOfModel(a) === key); if (hit) hit.disabledReason = '未登录'; }
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const event = (sessionId, type, payload) => send({ method: 'session/event', params: { sessionId, eventId: 'ev-' + (++seq), seq, timestamp: Date.now(), payload: { type, ...payload } } });
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { buf += chunk; let i; while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) handle(JSON.parse(line)); } });
process.stdin.on('end', () => process.exit(0));
function handle(msg) {
  if (msg.id != null && !msg.method) { log({ got: 'client-response', id: msg.id, error: msg.error ?? null, result: msg.result ?? null }); return; }
  log({ method: msg.method, params: msg.params });
  const reply = (result) => send({ id: msg.id, result });
  const fail = (code, message) => send({ id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'session/create': {
      send({ id: 'srv-req-1', method: 'session/requestRuntimePreferences', params: { sessionId: 'sess_fake_1', scope: 'runtime-materialization' } });
      if (process.env.FAKE_CREATE_ERROR) return fail(-32603, 'boom: provider registry unavailable');
      return reply({ session: { sessionId: 'sess_fake_1', mode: msg.params.mode }, settings: { model: { available, current: model } } });
    }
    case 'session/resume': return reply({ session: { sessionId: msg.params.sessionId, mode: 'build' }, settings: { model: { available, current: model } } });
    case 'session/setModel': {
      const hit = available.find((a) => !a.disabledReason && a.ref.providerId === msg.params.model.providerId && a.ref.modelId === msg.params.model.modelId);
      if (!hit) return fail(-32602, 'Model is not available: ' + msg.params.model.providerId + '/' + msg.params.model.modelId);
      model = msg.params.model;
      return reply({ ok: true });
    }
    case 'session/subscribe': {
      if (msg.params.deliveryKind !== 'desktop-continuous') return fail(-32602, 'Invalid params — deliveryKind: Invalid option');
      return reply({ sessionId: msg.params.sessionId, eventSeq: 0, events: [] });
    }
    case 'session/send': {
      if (process.env.FAKE_REJECT_SEND) return fail(-32010, 'A prompt is already running for this session');
      event(msg.params.sessionId, 'turn.started', { turnNumber: 1 });
      if (msg.params.content.includes('PLEASE-FAIL')) { event(msg.params.sessionId, 'turn.failed', { error: { message: 'provider exploded' } }); return reply({ accepted: true }); }
      setTimeout(() => event(msg.params.sessionId, 'turn.completed', { response: 'FAKE-REPLY', tokenCount: 1, toolCallCount: 0, duration: 1 }), 20);
      return reply({ accepted: true });
    }
    case 'session/close': return reply({ closed: true });
    default: return fail(-32601, 'Unknown method ' + msg.method);
  }
}
`;

function setup(env = {}) {
  const dir = tempDir('agent-board-zpd-');
  fs.mkdirSync(path.join(dir, 'fake'));
  const zcode = path.join(dir, 'fake', 'zcode.cjs');
  fs.writeFileSync(zcode, FAKE_SERVER);
  const planFile = path.join(dir, 'dispatch-plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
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
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, [HELPER, 'exec', '--zcode', zcode, '--cwd', dir, '--plan-file', planFile, '--prompt-file', promptFile, ...args], { encoding: 'utf8', env: { ...process.env, FAKE_LOG: logFile, ZCODE_DISPATCH_MODEL: '', ZCODE_DISPATCH_EFFORT: '', ...env, ...extraEnv }, timeout: 20_000 });
  const requests = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { dir, zcode, planFile, promptFile, logFile, run, requests };
}

test('parseArgs：--key value 与 --key=value 都认，子命令与任务说明是位置参数，多余或缺值的参数报错', () => {
  const parsed = parseArgs(['exec', '--zcode=/a/zcode.cjs', '--cwd', '/tmp', '--mode', 'yolo', '--task', 'debug', '--plan-file', '/p.json', '--model', 'glm-5.4', '--session', 'sess_1', '任务说明']);
  // --cwd 会解析成绝对路径：/tmp 在 Windows 上是当前盘符根下的 tmp（C:\tmp），所以按 path.resolve 的结果比对
  assert.deepEqual([parsed.subcmd, parsed.zcode, parsed.cwd, parsed.mode, parsed.task, parsed.planFile, parsed.model, parsed.session, parsed.prompt], ['exec', '/a/zcode.cjs', path.resolve('/tmp'), 'yolo', 'debug', '/p.json', 'glm-5.4', 'sess_1', '任务说明']);
  assert.equal(parseArgs(['exec', '--zcode', 'x']).mode, 'plan', '默认只读');
  assert.throws(() => parseArgs(['exec', '--zcode']), /缺少取值/);
  assert.throws(() => parseArgs(['exec', '--nope', 'x']), /未知参数/);
  assert.throws(() => parseArgs(['exec', 'a', 'b', '--zcode', 'x']), /多余的位置参数/);
});

test('pickModel：按 modelId 或 providerId/modelId 精确匹配；同名多个提供方时优先默认模型的提供方；不跨提供方猜；大小写先只在默认提供方内放宽；被禁用的不选', () => {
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
  assert.equal(pickModel(available, 'Glm-5.4', 'new-provider').ref.modelId, 'glm-5.4');
  assert.equal(pickModel(available, 'GLM-5.4'), null, '不区分大小写同名的有两个提供方：不猜');
  assert.equal(pickModel(available, 'glm_5.3'), null, '找不到就是 null');
  assert.equal(pickModel(available, 'GLM-5.3').ref.modelId, 'GLM-5.3', '精确匹配不分提供方');
  assert.equal(pickModel(null, 'x'), null);
});

test('pickModel：看板清单里的写法（GLM-5.4）在 ZCode 里一个提供方都没有确切同名时，不区分大小写只对得上一个提供方就按它算；确切写法在别的提供方下但被禁用时不顶替', () => {
  // 实际情形：应用包清单把官方提供方下的模型记成 GLM-5.4，用户自己加的提供方里是 glm-5.4，默认模型也不在这个提供方
  const own = [{ ref: { providerId: 'new-provider', modelId: 'glm-5.4' } }, { ref: { providerId: 'new-provider', modelId: 'glm-5.3' } }, { ref: { providerId: 'other', modelId: 'some-model' } }];
  assert.deepEqual(pickModel(own, 'GLM-5.4', 'other').ref, { providerId: 'new-provider', modelId: 'glm-5.4' }, '默认提供方里没有：跨提供方按唯一的那个大小写不同的名字算');
  assert.deepEqual(pickModel(own, 'GLM-5.4').ref, { providerId: 'new-provider', modelId: 'glm-5.4' });
  assert.equal(pickModel([...own, { ref: { providerId: 'zai-api', modelId: 'glm-5.4' } }], 'GLM-5.4', 'other'), null, '两个提供方下都有大小写不同的同名模型：不猜');
  assert.deepEqual(pickModel([{ ref: { providerId: 'a', modelId: 'glm-5.4' }, disabledReason: '未登录' }, ...own], 'GLM-5.4').ref, { providerId: 'new-provider', modelId: 'glm-5.4' }, '被禁用的不算候选：可选的只有一个提供方就算它');
  const disabledExact = [{ ref: { providerId: 'zai-api', modelId: 'GLM-5.4' }, disabledReason: '未登录' }, ...own];
  assert.equal(pickModel(disabledExact, 'GLM-5.4'), null, '确切写法是有的（只是被禁用）：不拿别的提供方顶替，照常报不可用');
  assert.equal(pickModel(disabledExact, 'GLM-5.4', 'new-provider').ref.modelId, 'glm-5.4', '默认提供方里能放宽大小写时照旧');
});

test('modelHint：找不到的模型名只是大小写不同时，提示写成 ZCode 里实际的写法；给不出办法时为空', () => {
  const available = [{ ref: { providerId: 'zai-api', modelId: 'GLM-5.4' }, disabledReason: '未登录' }, { ref: { providerId: 'new-provider', modelId: 'glm-5.4' } }];
  assert.equal(modelHint(available, 'GLM-5.4'), '。提示：有只是大小写不同的「new-provider/glm-5.4」，把分工里的模型名写成「glm-5.4」即可');
  assert.equal(modelHint([{ ref: { providerId: 'a', modelId: 'glm-5.4' } }, { ref: { providerId: 'b', modelId: 'Glm-5.4' } }], 'GLM-5.4'), '。提示：有只是大小写不同的「a/glm-5.4、b/Glm-5.4」，把分工里的模型名写成其中之一的全名即可');
  assert.equal(modelHint(available, 'glm-9.9'), '');
  assert.equal(modelHint(null, 'x'), '');
  assert.equal(modelHint(available, ''), '');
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

test('派发助手：按路由（effective）选模型与推理强度，任务说明经文件传入，最终回复打印到标准输出，退出码 0', () => {
  const t = setup();
  const res = t.run(['--task', 'debug', '--mode', 'plan']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  assert.equal(res.stdout, 'FAKE-REPLY\n');
  const calls = t.requests();
  const setModel = calls.find((row) => row.method === 'session/setModel');
  assert.deepEqual([setModel.params.model.providerId, setModel.params.model.modelId, setModel.params.model.options.reasoningLevel, setModel.params.persistAsWorkspaceLastUsed], ['new-provider', 'glm-5.4', 'high', false], '不动用户在工作区里上次用的模型');
  assert.match(res.stderr, /模型：new-provider\/glm-5\.4（推理 high）· 来源：分工路由里的 debug（默认推荐）/);
  const create = calls.find((row) => row.method === 'session/create');
  assert.deepEqual([create.params.mode, create.params.titleGenerationEnabled], ['plan', false], '不自动生成标题（省一次模型调用）');
  const order = calls.filter((row) => row.method).map((row) => row.method);
  assert.deepEqual(order, ['session/create', 'session/setModel', 'session/subscribe', 'session/send', 'session/close']);
  assert.match(calls.find((row) => row.method === 'session/send').params.content, /请只读分析这个发布日志/);
});

test('派发助手：服务端反过来发的请求（运行偏好等）一律回「不支持」，ZCode 照常建会话', () => {
  const t = setup();
  const res = t.run(['--task', 'implement']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  const answered = t.requests().find((row) => row.got === 'client-response');
  assert.deepEqual([answered.id, answered.error.code], ['srv-req-1', -32601]);
});

test('派发助手：--model 与环境变量优先于路由；路由里的推理强度不在档位里时用这个模型的默认档位并说明', () => {
  const t = setup();
  const res = t.run(['--task', 'implement', '--model', 'zai-api/GLM-5.4', '--effort', 'max']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  const model = t.requests().find((row) => row.method === 'session/setModel').params.model;
  assert.deepEqual([model.providerId, model.modelId, model.options.reasoningLevel], ['zai-api', 'GLM-5.4', 'high'], 'max 不在 zai-api 的档位里：用 GLM-5.4 的默认档位 high（ZCode 要求必须带档位）');
  assert.match(res.stderr, /推理强度「max」不在 GLM-5.4 的档位里（low \/ high）/);
  assert.match(res.stderr, /来源：--model/);
  const env = setup({ ZCODE_DISPATCH_MODEL: 'glm-5.3', ZCODE_DISPATCH_EFFORT: 'low' }).run(['--task', 'debug']);
  assert.equal(env.status, EXIT.OK, env.stderr);
  assert.match(env.stderr, /模型：new-provider\/glm-5\.3（推理 low）· 来源：环境变量 ZCODE_DISPATCH_MODEL/);
});

test('派发助手：路由里的模型在 ZCode 里不可用 → 退出码 3，任务不发出（可退回无头方式）', () => {
  const t = setup();
  const res = t.run(['--task', 'debug', '--model', 'glm-9.9']);
  assert.equal(res.status, EXIT.MODEL_UNAVAILABLE);
  assert.match(res.stderr, /「glm-9\.9」在 ZCode 里不可用。ZCode 当前可选：new-provider\/glm-5\.3、new-provider\/glm-5\.4、zai-api\/GLM-5\.4/);
  assert.equal(t.requests().some((row) => row.method === 'session/send'), false, '没有发任务');
  assert.ok(t.requests().some((row) => row.method === 'session/close'), '会话关掉');
});

test('派发助手：路由里存的是看板清单里的写法 GLM-5.4 —— ZCode 里只有自己加的提供方下有 glm-5.4 时用它；确切写法在别的提供方下但被禁用时不顶替，并提示该写的名字', () => {
  // 默认模型不在 new-provider 下（否则「默认提供方内放宽大小写」那一条本来就能匹配上），zai-api 下的 GLM-5.4 没有出现
  const own = setup({ FAKE_CURRENT_PROVIDER: 'zai-api', FAKE_HIDE: 'zai-api/GLM-5.4' });
  const res = own.run(['--task', 'debug', '--model', 'GLM-5.4']);
  assert.equal(res.status, EXIT.OK, res.stderr);
  const model = own.requests().find((row) => row.method === 'session/setModel').params.model;
  assert.deepEqual([model.providerId, model.modelId], ['new-provider', 'glm-5.4'], '按实际调通的写法切到自己加的提供方下的模型');
  assert.match(res.stderr, /模型：new-provider\/glm-5\.4/);

  const disabled = setup({ FAKE_CURRENT_PROVIDER: 'zai-api', FAKE_DISABLE: 'zai-api/GLM-5.4' });
  const failed = disabled.run(['--task', 'debug', '--model', 'GLM-5.4']);
  assert.equal(failed.status, EXIT.MODEL_UNAVAILABLE);
  assert.match(failed.stderr, /「GLM-5\.4」在 ZCode 里不可用。ZCode 当前可选：.*。提示：有只是大小写不同的「new-provider\/glm-5\.4」，把分工里的模型名写成「glm-5\.4」即可/);
  assert.equal(disabled.requests().some((row) => row.method === 'session/send'), false, '没有发任务');
});

test('派发助手：协议不可用（建会话报错、进程起不来、被拒绝）→ 退出码 4；任务发出后失败 → 退出码 1', () => {
  const error = setup({ FAKE_CREATE_ERROR: '1' });
  const res = error.run(['--task', 'debug']);
  assert.equal(res.status, EXIT.PROTOCOL_UNAVAILABLE);
  assert.match(res.stderr, /协议不可用，任务没有发出：boom/);
  assert.equal(error.requests().some((row) => row.method === 'session/send'), false);

  const missing = setup();
  const gone = spawnSync(process.execPath, [HELPER, 'exec', '--zcode', path.join(missing.dir, 'nope.cjs'), '--task', 'debug', '--plan-file', missing.planFile, '--prompt-file', missing.promptFile], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(gone.status, EXIT.USAGE, '入口文件不存在是参数错误');

  const rejected = setup({ FAKE_REJECT_SEND: '1' });
  const rej = rejected.run(['--task', 'debug']);
  assert.equal(rej.status, EXIT.PROTOCOL_UNAVAILABLE, 'ZCode 在发送前拒绝（-32010）：什么都没执行，可退回');
  assert.match(rej.stderr, /任务被 ZCode 拒绝，没有执行/);

  const failed = setup();
  fs.writeFileSync(failed.promptFile, 'PLEASE-FAIL 这次一定失败');
  const bad = failed.run(['--task', 'debug']);
  assert.equal(bad.status, EXIT.FAILED, '任务发出后失败：不退回');
  assert.match(bad.stderr, /这一轮失败：provider exploded/);
});

test('派发助手：没有要指定的模型（任务不是派给 ZCode 的）→ 退出码 5，不起协议进程', () => {
  const t = setup();
  const res = t.run(['--task', 'review']);
  assert.equal(res.status, EXIT.NO_MODEL);
  assert.match(res.stderr, /没有要指定的模型/);
  assert.equal(fs.existsSync(t.logFile), false, '没有启动协议进程');
});

test('派发助手：resume --session 走 session/resume，缺 --session 是参数错误', () => {
  const t = setup();
  const ok = spawnSync(process.execPath, [HELPER, 'resume', '--zcode', t.zcode, '--cwd', t.dir, '--task', 'debug', '--plan-file', t.planFile, '--prompt-file', t.promptFile, '--session', 'sess_old_1'], { encoding: 'utf8', env: { ...process.env, FAKE_LOG: t.logFile, ZCODE_DISPATCH_MODEL: '' }, timeout: 20_000 });
  assert.equal(ok.status, EXIT.OK, ok.stderr);
  assert.equal(t.requests().find((row) => row.method === 'session/resume').params.sessionId, 'sess_old_1');
  const bad = spawnSync(process.execPath, [HELPER, 'resume', '--zcode', t.zcode, '--model', 'glm-5.4', '任务'], { encoding: 'utf8', env: { ...process.env, ZCODE_DISPATCH_MODEL: '' }, timeout: 20_000 });
  assert.equal(bad.status, EXIT.USAGE);
  assert.match(bad.stderr, /resume 需要 --session ID/);
});

test('派发助手经软链接路径运行时也要真正执行（macOS 的 /tmp、/var 本身就是软链接，之前会静默退出 0）', () => {
  const dir = tempDir('agent-board-zpd-link-');
  fs.mkdirSync(path.join(dir, 'real', 'scripts'), { recursive: true });
  fs.copyFileSync(HELPER, path.join(dir, 'real', 'scripts', 'zcode-dispatch.mjs'));
  // Windows 上建符号链接需要管理员权限或开发者模式，改用不需要权限的目录联接（junction）：realpath 同样会把它解析成真实路径
  if (process.platform === 'win32') fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'), 'junction');
  else fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  const viaLink = spawnSync(process.execPath, [path.join(dir, 'link', 'scripts', 'zcode-dispatch.mjs'), '--help'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(viaLink.status, EXIT.OK, viaLink.stderr);
  assert.match(viaLink.stdout, /按分工路由给被派发的 ZCode 会话指定模型/);
  const viaReal = spawnSync(process.execPath, [path.join(dir, 'real', 'scripts', 'zcode-dispatch.mjs'), '--help'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(viaReal.status, EXIT.OK, viaReal.stderr);
});
