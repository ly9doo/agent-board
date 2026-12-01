/**
 * native-dispatch-cli.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 用假的 ZCode app-server 与假 HOME 里的假桌面索引验证统一 CLI 入口：主 Agent 身份只取自分工路由配置与防循环标记（不自报）、
 * 缺省 client-required 的发送前确认与「不回退」、路由给自己不派发、后台运行与记录（不记任务说明）、退出码。不启动任何真的 Agent。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { BOARD_VISIBLE, CLIENT_REQUIRED } from '../native-dispatch.mjs';
import { EXIT, PREAMBLE, TARGETS, composePrompt, createDispatchEntry, createRecordStore, exitCodeFor, parseArgs, publicResult, readStdin, run } from '../native-dispatch-cli.mjs';
import { CLEAN_ENV, setupHome } from './fixtures/dispatch-entry-fixture.mjs';

const CLI = fileURLToPath(new URL('../native-dispatch-cli.mjs', import.meta.url));
const sqlite = await import('node:sqlite').catch(() => null);
const needSqlite = { skip: sqlite?.DatabaseSync ? false : '需要 node:sqlite 才能验证桌面索引' };
/** 等到记录进入终态（后台派发用）。 */
async function settle(entry, id, { timeoutMs = 15_000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const record = entry.status(id);
    if (record && ['completed', 'blocked', 'failed'].includes(record.status)) return record;
    if (Date.now() > until) throw new Error(`派发 ${id} 没有在 ${timeoutMs}ms 内进入终态（最后一次记录：${JSON.stringify(record)}）`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('native-dispatch-cli: parseArgs 只认白名单参数；任务说明不能出现在命令行参数里', () => {
  const parsed = parseArgs(['dispatch', '--target=zcode', '--task', 'debug', '--workspace', '/tmp/w', '--write', '--json']);
  assert.deepEqual([parsed.subcmd, parsed.target, parsed.task, parsed.workspace, parsed.write, parsed.json, parsed.visibility], ['dispatch', 'zcode', 'debug', '/tmp/w', true, true, null]);
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['dispatch', '--target', 'zcode', '把这段任务做完']), /任务说明不能放在命令行参数里/);
  assert.throws(() => parseArgs(['dispatch', '--prompt', 'x']), /未知参数：--prompt/);
  assert.throws(() => parseArgs(['dispatch', '--target']), /--target 缺少取值/);
  assert.deepEqual([...TARGETS], ['codex', 'zcode', 'gemini']);
});

test('native-dispatch-cli: 前言只加一次；对外结果只带白名单字段（没有任务说明、没有完整正文）；退出码映射', () => {
  assert.equal(composePrompt('只读分析'), `${PREAMBLE}\n\n只读分析`);
  assert.equal(composePrompt(`${PREAMBLE}\n\n只读分析`), `${PREAMBLE}\n\n只读分析`);
  const record = publicResult({ dispatchId: 'd-1', status: 'completed', detail: 'x', prompt: 'SECRET-PROMPT', fullText: 'SECRET-BODY', stack: 'SECRET' });
  assert.deepEqual(Object.keys(record).sort(), ['detail', 'dispatchId', 'status']);
  assert.doesNotMatch(JSON.stringify(record), /SECRET/);
  assert.equal(exitCodeFor({ status: 'completed' }), EXIT.OK);
  assert.equal(exitCodeFor({ status: 'blocked', errorCode: 'conversation_not_persisted', visibility: CLIENT_REQUIRED }), EXIT.BLOCKED);
  assert.equal(exitCodeFor({ status: 'failed', errorCode: 'turn_failed', visibility: CLIENT_REQUIRED }), EXIT.FAILED);
  assert.equal(exitCodeFor({ status: 'failed', errorCode: 'cancelled' }), EXIT.INTERRUPTED);
  assert.equal(exitCodeFor({ reason: 'self-executed' }), EXIT.BLOCKED);
  assert.equal(exitCodeFor({ status: 'blocked', errorCode: 'model_unavailable', visibility: BOARD_VISIBLE }), 3);
  assert.equal(exitCodeFor({ status: 'blocked', errorCode: 'protocol_unsupported', visibility: BOARD_VISIBLE }), 4);
});

test('native-dispatch-cli: 派发记录按 ID 存 JSON，只存白名单字段；ID 不合法（含路径穿越）一律不读写', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-records-'));
  try {
    const store = createRecordStore(dir);
    store.write({ dispatchId: 'd-abc', status: 'completed', detail: 'ok', prompt: 'SECRET-PROMPT' });
    assert.deepEqual(store.get('d-abc'), { dispatchId: 'd-abc', status: 'completed', detail: 'ok' });
    assert.equal(fs.readFileSync(path.join(dir, 'd-abc.json'), 'utf8').includes('SECRET'), false);
    for (const bad of ['../x', 'a/b', '', '.hidden', null]) assert.equal(store.get(bad), null, String(bad));
    store.write({ dispatchId: '../escape', status: 'completed' });
    assert.equal(fs.existsSync(path.join(dir, '..', 'escape.json')), false);
    assert.equal(createRecordStore(null).get('d-abc'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native-dispatch-cli: 标准输入读到 EOF；输入一直不来时最多等 idleMs 就返回（不当成挂死）', async () => {
  const stream = new PassThrough();
  const reading = readStdin(stream);
  stream.write('只读');
  stream.end('分析');
  assert.equal(await reading, '只读分析');
  const idle = new PassThrough();
  const started = Date.now();
  assert.equal(await readStdin(idle, { idleMs: 60 }), '');
  idle.destroy();
  assert.ok(Date.now() - started < 5_000);
});

test('native-dispatch-cli: 入口 dispatch——缺省 client-required，发送前在假索引里确认；主 Agent 取自路由配置，请求里自报的不算；防循环标记与前言到目标进程', needSqlite, async () => {
  const home = setupHome();
  const entry = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir });
  const record = await entry.dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work, primaryAgent: 'gemini' });
  assert.equal(record.status, 'completed', JSON.stringify(record));
  assert.equal(record.primaryAgent, 'codex');
  assert.equal(record.visibility, CLIENT_REQUIRED);
  assert.deepEqual([record.clientVisibility, record.visibilitySource, record.dispatched, record.taskSent], ['confirmed', 'zcode-desktop-index', true, true]);
  assert.match(record.detail, /FAKE-REPLY/);
  assert.equal(record.stage, 'completed');
  assert.ok(record.finishedAt >= record.startedAt);
  // 记录：只记状态与精简摘要，不记任务说明
  const saved = entry.result(record.dispatchId);
  assert.equal(saved.status, 'completed');
  assert.doesNotMatch(fs.readFileSync(path.join(home.recordsDir, `${record.dispatchId}.json`), 'utf8'), /只读分析|被派发的执行任务/);
  // 目标进程：带防循环标记（主 Agent + 深度），任务说明只经协议传入并带执行者前言，命令行参数里没有
  const rows = home.requests();
  const started = rows.find((row) => row.started);
  assert.deepEqual([started.dispatched, started.depth, started.argv], ['codex', '1', ['app-server', '--stdio']]);
  const send = rows.find((row) => row.method === 'session/send');
  assert.equal(send.params.content, `${PREAMBLE}\n\n只读分析`);
  assert.equal(JSON.stringify(started.argv).includes('只读分析'), false);
  assert.equal(entry.runningCount(), 0);
});

test('native-dispatch-cli: 桌面索引里没有这次会话 → 阻断 conversation_not_persisted，任务不发出，不回退到普通命令行', needSqlite, async () => {
  const home = setupHome({ listed: [{ task_id: 'sess_other' }] });
  const entry = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir });
  const record = await entry.dispatch({ targetAgent: 'zcode', taskType: 'implement', prompt: '把测试补上，不要改别的', workspace: home.work });
  assert.equal(record.status, 'blocked');
  assert.equal(record.errorCode, 'conversation_not_persisted');
  assert.equal(record.taskSent, false);
  assert.equal(record.dispatched, false);
  assert.equal(exitCodeFor(record), EXIT.BLOCKED);
  assert.equal(entry.result(record.dispatchId).errorCode, 'conversation_not_persisted');
  const methods = home.requests().map((row) => row.method).filter(Boolean);
  assert.equal(methods.includes('session/send'), false);
  assert.ok(methods.includes('session/create'));
});

test('native-dispatch-cli: 显式 --visibility board-visible 才放宽（没有索引也发）；缺省永远是 client-required', needSqlite, async () => {
  const home = setupHome({ listed: null });
  const entry = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir });
  const visible = await entry.dispatch({ targetAgent: 'zcode', taskType: 'review', prompt: '只读评审', workspace: home.work, visibility: BOARD_VISIBLE });
  assert.deepEqual([visible.status, visible.visibility, visible.clientVisibility], ['completed', 'board-visible', 'unconfirmed']);
  const dflt = await entry.dispatch({ targetAgent: 'zcode', taskType: 'review', prompt: '只读评审', workspace: home.work });
  assert.deepEqual([dflt.status, dflt.visibility, dflt.errorCode, dflt.taskSent], ['blocked', 'client-required', 'client_visibility_unconfirmed', false]);
});

test('native-dispatch-cli: 主 Agent 身份不由请求自报——入口身份与路由不一致、路由缺失、路由读不出来、被派发出来的会话，都在起进程之前阻断', needSqlite, async () => {
  const home = setupHome();
  // 入口固定的身份（--primary）与路由不一致
  const mismatch = createDispatchEntry({ home: home.home, env: home.env, entryAgent: 'zcode', recordsDir: home.recordsDir });
  const a = await mismatch.dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([a.status, a.errorCode, a.dispatched, a.taskSent], ['blocked', 'not_primary_agent', false, false]);
  assert.match(a.errorMessage, /不一致/);
  // 当前进程本身是被派发出来的执行者：不允许再派发
  const dispatched = createDispatchEntry({ home: home.home, env: { ...home.env, AGENT_BOARD_DISPATCHED: 'codex', AGENT_BOARD_DISPATCH_DEPTH: '1' }, recordsDir: home.recordsDir });
  const b = await dispatched.dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([b.status, b.errorCode, b.dispatched], ['blocked', 'not_primary_agent', false]);
  assert.match(b.errorMessage, /被派发来的执行者/);
  // 路由配置里没选主 Agent
  home.setPrimary('');
  const c = await createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir }).dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([c.status, c.errorCode], ['blocked', 'not_primary_agent']);
  // 路由配置不是 JSON
  fs.writeFileSync(home.planFile, '{broken');
  const d = await createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir }).dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([d.status, d.errorCode], ['blocked', 'not_primary_agent']);
  // 以上一次都没有起目标进程
  assert.equal(home.requests().some((row) => row.started), false);
  assert.deepEqual([a.dispatchId, b.dispatchId, c.dispatchId, d.dispatchId].map((id) => createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir }).result(id).status), ['blocked', 'blocked', 'blocked', 'blocked']);
});

test('native-dispatch-cli: 路由给自己的任务不创建派发（没有状态、没有会话、不起进程）', needSqlite, async () => {
  const home = setupHome({ primaryAgent: 'zcode' });
  const entry = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir });
  const record = await entry.dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([record.reason, record.dispatched, record.status, record.nativeSessionId, exitCodeFor(record)], ['self-executed', false, undefined, undefined, EXIT.BLOCKED]);
  assert.match(record.note, /ZCode 亲自执行，不创建派发/);
  assert.equal(home.requests().length, 0);
});

test('native-dispatch-cli: --plan-file 把分工路由指到派发技能包自带的那份镜像（替换标准查找位置、不合并）：主 Agent 只从它读；镜像里没选、镜像坏了 / 不存在都在起进程之前阻断', needSqlite, async () => {
  // 标准位置的路由说主 Agent 是 zcode：按它派给 zcode 会判成「自己做」
  const home = setupHome({ primaryAgent: 'zcode' });
  const standard = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir });
  const own = await standard.dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.equal(own.reason, 'self-executed');
  // 技能包里的镜像说主 Agent 是 codex：入口只认它
  const mirror = path.join(home.home, '.agents', 'skills', 'delegate-to-zcode', 'scripts', 'dispatch-plan.json');
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  fs.writeFileSync(mirror, JSON.stringify({ primaryAgent: 'codex' }));
  const entry = () => createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir, paths: [mirror] });
  const record = await entry().dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([record.status, record.primaryAgent, record.clientVisibility, record.visibilitySource], ['completed', 'codex', 'confirmed', 'zcode-desktop-index']);
  assert.equal(home.requests().find((row) => row.started)?.dispatched, 'codex', '目标进程的防循环标记按镜像里的主 Agent');
  // 镜像里没选主 Agent：阻断，不去标准位置的路由里补
  fs.writeFileSync(mirror, JSON.stringify({ primaryAgent: null }));
  const none = await entry().dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([none.status, none.errorCode, none.dispatched, none.taskSent], ['blocked', 'not_primary_agent', false, false]);
  // 镜像坏了 / 不存在：同样阻断（技能包里的脚本必须带着它自己的路由，不回退到标准位置）
  fs.writeFileSync(mirror, '{broken');
  const broken = await entry().dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([broken.status, broken.errorCode], ['blocked', 'not_primary_agent']);
  fs.rmSync(mirror);
  const missing = await entry().dispatch({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([missing.status, missing.errorCode], ['blocked', 'not_primary_agent']);
  assert.equal(home.requests().filter((row) => row.started).length, 1, '只有第一次起了目标进程');
  // 命令行：dispatch 的 --plan-file 解析成绝对路径
  assert.deepEqual([parseArgs(['dispatch', '--target', 'zcode', '--plan-file', 'x.json']).planFile, parseArgs(['dispatch', '--target', 'zcode', '--plan-file=/tmp/y.json']).planFile], [path.resolve('x.json'), '/tmp/y.json']);
});

test('native-dispatch-cli: Gemini 没有可信的桌面侧列表——client-required 下在探测 / 建会话之前阻断，不起任何进程；显式看板可见才交给适配器', async () => {
  const home = setupHome();
  const probed = [];
  const adapters = {
    gemini: {
      capabilities: async () => { probed.push('probe'); return { available: true, clientRequired: { supported: false, detail: '没有列表', nextStep: '自己做' } }; },
      dispatch: async (request) => { probed.push('dispatch'); return { dispatchId: request.dispatchId, targetAgent: 'gemini', workspace: request.workspace, status: 'completed', detail: 'ok' }; },
    },
  };
  const entry = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir, adapters });
  const record = await entry.dispatch({ targetAgent: 'gemini', taskType: 'implement', prompt: '写一个函数', workspace: home.work });
  assert.deepEqual([record.status, record.errorCode, record.dispatched, record.taskSent], ['blocked', 'client_visibility_unconfirmed', false, false]);
  assert.equal(record.errorStage, '能力探测');
  assert.match(record.errorMessage, /没有看板能只读核对的桌面侧会话列表/);
  assert.match(record.nextStep, /改由主 Agent 自己执行/);
  assert.deepEqual(probed, [], 'client-required 下 Gemini 的阻断不需要探测协议');
  const visible = await entry.dispatch({ targetAgent: 'gemini', taskType: 'implement', prompt: '写一个函数', workspace: home.work, visibility: BOARD_VISIBLE });
  assert.deepEqual([visible.status, probed], ['completed', ['probe', 'dispatch']]);
  // 没有这一端的适配器（注入的适配器表里没有 zcode）：adapter_missing，什么都没有执行
  const missing = await entry.dispatch({ targetAgent: 'zcode', taskType: 'implement', prompt: '写一个函数', workspace: home.work });
  assert.deepEqual([missing.status, missing.errorCode, missing.dispatched], ['blocked', 'adapter_missing', false]);
  assert.deepEqual(probed, ['probe', 'dispatch']);
});

test('native-dispatch-cli: 参数不合法 → 退出码 2 的错误（不派发）；未知字段被忽略而不是进请求', needSqlite, async () => {
  const home = setupHome();
  const entry = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir });
  await assert.rejects(entry.dispatch({ targetAgent: 'zcode', taskType: 'implement', prompt: '   ', workspace: home.work }), (err) => err.exit === EXIT.USAGE && /任务说明不能为空/.test(err.message));
  await assert.rejects(entry.dispatch({ targetAgent: 'zcode', taskType: 'implement', prompt: '只读分析', workspace: 'relative/path' }), (err) => err.exit === EXIT.USAGE && /绝对路径/.test(err.message));
  await assert.rejects(entry.dispatch({ targetAgent: 'nobody', taskType: 'implement', prompt: '只读分析', workspace: home.work }), (err) => err.exit === EXIT.USAGE);
  assert.equal(home.requests().length, 0);
  const record = await entry.dispatch({ targetAgent: 'zcode', taskType: 'implement', prompt: '只读分析', workspace: home.work, clientVisibility: 'confirmed', visibilitySource: 'zcode-desktop-index', taskSent: true, dispatched: true });
  assert.equal(record.status, 'completed');
  assert.equal(home.requests().some((row) => row.method === 'session/create'), true);
});

test('native-dispatch-cli: start() 后台跑——立刻拿到 ID 与 created 记录，进度与终态落进记录；同一 ID 不重跑；并发有上限；close() 有界收尾', needSqlite, async () => {
  const home = setupHome();
  const entry = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir, maxRunning: 2 });
  const seen = [];
  const { dispatchId, record, promise } = await entry.start({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work }, { onProgress: (row) => seen.push(row.status) });
  assert.match(dispatchId, /^d-[0-9a-z]+-[0-9a-z]{4,}$/);
  assert.deepEqual([record.status, record.stage, record.primaryAgent, record.visibility], ['created', 'created', 'codex', CLIENT_REQUIRED]);
  assert.equal(entry.status(dispatchId).status, 'created');
  assert.equal(entry.runningCount(), 1);
  // 同一 ID 再 start：不重跑（发送状态未知不自动重试）
  const again = await entry.start({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work, dispatchId });
  assert.deepEqual([again.busy, again.duplicate, again.dispatchId], [true, true, dispatchId]);
  // 并发上限 2：占位后第三次是 busy
  const second = await entry.start({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.equal(second.busy, undefined);
  const third = await entry.start({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work });
  assert.deepEqual([third.busy, third.maxRunning], [true, 2]);
  const done = await promise;
  assert.equal(done.status, 'completed');
  assert.deepEqual(seen.at(-1), 'completed');
  assert.equal(entry.status(dispatchId).finishedAt !== null, true);
  await second.promise;
  assert.equal(entry.runningCount(), 0);
  assert.equal(await entry.close(), 0);
  assert.equal(entry.cancel(dispatchId), false);
  // 请求不合法：不抛，返回带 request_invalid 的记录
  const bad = await entry.start({ targetAgent: 'zcode', taskType: 'implement', prompt: '', workspace: home.work });
  assert.deepEqual([bad.dispatchId, bad.record.status, bad.record.errorCode, bad.record.errorStage], [null, 'blocked', 'request_invalid', '调用方校验']);
  // 适配器抛错：记成 failed（任务是否发出按「无法确认」处理），不向外抛
  const boom = createDispatchEntry({ home: home.home, env: home.env, recordsDir: home.recordsDir, adapters: { zcode: { capabilities: async () => ({ available: true }), dispatch: async () => { throw new TypeError('SECRET boom'); } } } });
  const failed = await (await boom.start({ targetAgent: 'zcode', taskType: 'debug', prompt: '只读分析', workspace: home.work })).promise;
  assert.deepEqual([failed.status, failed.errorCode, failed.taskSent, failed.dispatched], ['failed', 'adapter_error', true, true]);
  assert.doesNotMatch(JSON.stringify(failed), /SECRET/);
  assert.equal(await boom.close(), 0);
});

test('native-dispatch-cli: run()——参数错误统一退出码 2；成功时 stdout 只有精简摘要，--json 时是白名单 JSON；--primary 与路由不一致即阻断', needSqlite, async () => {
  const home = setupHome();
  const createEntry = (opts) => createDispatchEntry({ ...opts, recordsDir: home.recordsDir });
  const capture = () => { const out = { text: '' }; out.stream = { isTTY: false, write: (chunk) => { out.text += chunk; } }; return out; };
  const ended = () => { const stream = new PassThrough(); stream.end(); return stream; };
  const io_ = { createEntry, env: home.env, stdout: capture().stream, stdin: ended() };
  // 所有调用都显式给假 HOME：不传就会按真实 HOME 读真实路由与真实桌面索引
  const dispatchOptions = (extra) => ({ subcmd: 'dispatch', home: home.home, workspace: home.work, ...extra });
  const usage = async (options, pattern) => {
    const logs = [];
    await assert.rejects(run(dispatchOptions(options), { ...io_, log: (line) => logs.push(line) }), (err) => err.exit === EXIT.USAGE && pattern.test(err.message));
  };
  await usage({ target: 'antigravity', task: 'debug' }, /Antigravity 只能当主 Agent/);
  await usage({ target: 'zcode', task: 'ship' }, /--task 必须是/);
  await usage({ target: 'zcode', task: 'debug', visibility: 'yolo' }, /--visibility/);
  await usage({ target: 'zcode', task: 'debug', primary: 'nobody' }, /--primary/);
  await usage({ target: 'zcode', task: 'debug', workspace: 'relative/dir' }, /绝对路径/);
  await usage({ target: 'zcode', task: 'debug', promptFile: path.join(home.home, 'missing.txt') }, /读不到任务说明文件/);
  await assert.rejects(run({ subcmd: 'status', home: home.home }, io_), /--dispatch-id/);
  await assert.rejects(run({ subcmd: 'status', home: home.home, dispatchId: 'd-nope' }, io_), /找不到派发记录/);
  await assert.rejects(run({ subcmd: 'status', home: home.home, target: 'zcode' }, io_), /只接受/);
  await assert.rejects(run({ subcmd: 'result', home: home.home, dispatchId: 'd-nope', planFile: 'x.json' }, io_), /只接受/);
  await assert.rejects(run({ subcmd: 'bogus', home: home.home }, io_), /未知子命令/);
  await assert.rejects(run(dispatchOptions({ target: 'zcode', task: 'debug' }), { ...io_, stdin: Object.assign(new PassThrough(), { isTTY: true }) }), /缺少任务说明/);
  // 任务说明经标准输入进入，不进 argv；缺省 client-required
  const stdin = new PassThrough();
  const out = capture();
  const logs = [];
  const pending = run(dispatchOptions({ target: 'zcode', task: 'debug' }), { ...io_, stdout: out.stream, stdin, log: (line) => logs.push(line) });
  stdin.end('只读分析');
  assert.equal(await pending, EXIT.OK, logs.join('\n'));
  assert.match(out.text, /这一轮调用了 2 次工具[\s\S]*FAKE-REPLY/);
  assert.match(logs.join('\n'), /会话：sess_fake_1 · 已在目标客户端的列表里确认/);
  // status / result 读回同一条记录（白名单 JSON，没有任务说明）
  const saved = JSON.parse(fs.readdirSync(home.recordsDir).map((file) => fs.readFileSync(path.join(home.recordsDir, file), 'utf8')).find((text) => text.includes('"completed"')));
  const statusOut = capture();
  assert.equal(await run({ subcmd: 'status', home: home.home, dispatchId: saved.dispatchId, json: true }, { ...io_, stdout: statusOut.stream }), EXIT.OK);
  assert.equal(JSON.parse(statusOut.text).status, 'completed');
  assert.equal(await run({ subcmd: 'result', home: home.home, dispatchId: saved.dispatchId }, { ...io_, stdout: capture().stream }), EXIT.OK);
  // 路由换成 Gemini：入口 --primary gemini 与之一致才放行；--json 只有白名单字段
  home.setPrimary('gemini');
  const json = capture();
  const code = await run(dispatchOptions({ target: 'zcode', task: 'debug', promptFile: writePrompt(home, '只读分析'), json: true, primary: 'gemini' }), { ...io_, stdout: json.stream, log: () => {} });
  assert.equal(code, EXIT.OK, json.text);
  assert.doesNotMatch(json.text, /只读分析|被派发的执行任务|"prompt"/);
  assert.equal(JSON.parse(json.text).primaryAgent, 'gemini');
  // 入口 --primary codex 与路由（gemini）不一致：退出 6，stdout 不写，stderr 说明
  const blocked = capture();
  const blockedLogs = [];
  const code2 = await run(dispatchOptions({ target: 'zcode', task: 'debug', promptFile: writePrompt(home, '只读分析'), primary: 'codex' }), { ...io_, stdout: blocked.stream, log: (line) => blockedLogs.push(line) });
  assert.deepEqual([code2, blocked.text, blockedLogs.length], [EXIT.BLOCKED, '', 1]);
  assert.match(blockedLogs[0], /阻断（not_primary_agent）：[\s\S]*不一致/);
  // 自执行：退出码 6，说明自己做
  const selfLogs = [];
  const code3 = await run(dispatchOptions({ target: 'gemini', task: 'debug', promptFile: writePrompt(home, '只读分析') }), { ...io_, log: (line) => selfLogs.push(line) });
  assert.equal(code3, EXIT.BLOCKED);
  assert.match(selfLogs[0], /亲自执行，不创建派发/);
});

function writePrompt(home, text) {
  const file = path.join(home.home, `prompt-${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(file, text);
  return file;
}

test('native-dispatch-cli: 真实子进程——dispatch / status / result；缺省 client-required 阻断退出 6 且不回退；退出码与输出', needSqlite, async () => {
  const home = setupHome();
  const records = path.join(home.home, 'cli-records');
  const cli = (args, { input = '', env = home.env } = {}) => spawnSync(process.execPath, [CLI, ...args, '--home', home.home, '--records-dir', records], { cwd: home.work, encoding: 'utf8', env, input, timeout: 20_000 });
  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', env: home.env, timeout: 20_000 });
  assert.deepEqual([help.status, /缺省 client-required/.test(help.stdout), /退出码：0 成功/.test(help.stdout)], [0, true, true], help.stderr);
  const noArgs = spawnSync(process.execPath, [CLI], { encoding: 'utf8', env: home.env, timeout: 20_000 });
  assert.equal(noArgs.status, EXIT.USAGE);
  // 成功：stdout 精简摘要、stderr 会话与确认来源；--json 只有白名单字段
  const ok = cli(['dispatch', '--target', 'zcode', '--task', 'debug', '--title', '只读检查', '--workspace', home.work], { input: '只读分析' });
  assert.equal(ok.status, EXIT.OK, ok.stderr);
  assert.equal(ok.stdout, '这一轮调用了 2 次工具。最后一条回复（全文）：FAKE-REPLY\n');
  assert.match(ok.stderr, /会话：sess_fake_1 · 已在目标客户端的列表里确认/);
  const asJson = cli(['dispatch', '--target', 'zcode', '--task', 'review', '--json'], { input: '只读评审' });
  const parsed = JSON.parse(asJson.stdout);
  assert.deepEqual([asJson.status, parsed.status, parsed.primaryAgent, parsed.visibility, parsed.clientVisibility, parsed.visibilitySource], [EXIT.OK, 'completed', 'codex', 'client-required', 'confirmed', 'zcode-desktop-index']);
  assert.doesNotMatch(asJson.stdout, /只读评审|被派发的执行任务|"prompt"/);
  // status / result
  const status = cli(['status', '--dispatch-id', parsed.dispatchId, '--json']);
  assert.deepEqual([status.status, JSON.parse(status.stdout).status], [EXIT.OK, 'completed']);
  const result = cli(['result', '--dispatch-id', parsed.dispatchId]);
  assert.deepEqual([result.status, JSON.parse(result.stdout).dispatchId], [EXIT.OK, parsed.dispatchId]);
  const unknown = cli(['result', '--dispatch-id', 'd-unknown']);
  assert.equal(unknown.status, EXIT.USAGE);
  // 记录文件里没有任务说明
  for (const file of fs.readdirSync(records)) assert.doesNotMatch(fs.readFileSync(path.join(records, file), 'utf8'), /只读分析|只读评审|被派发的执行任务/);
  // 索引里没有这次会话：退出 6、stdout 空、不回退（没有 headless 的 argv、没有 session/send）
  const other = setupHome({ listed: [{ task_id: 'sess_other' }] });
  const blocked = spawnSync(process.execPath, [CLI, 'dispatch', '--target', 'zcode', '--task', 'debug', '--workspace', other.work, '--home', other.home, '--records-dir', path.join(other.home, 'r')], { cwd: other.work, encoding: 'utf8', env: other.env, input: '只读分析', timeout: 20_000 });
  assert.deepEqual([blocked.status, blocked.stdout, /阻断（conversation_not_persisted）/.test(blocked.stderr), other.requests().some((row) => row.method === 'session/send')], [EXIT.BLOCKED, '', true, false], blocked.stderr);
  const blockedResult = spawnSync(process.execPath, [CLI, 'result', '--dispatch-id', JSON.parse(spawnSync(process.execPath, [CLI, 'dispatch', '--target', 'zcode', '--task', 'debug', '--workspace', other.work, '--home', other.home, '--records-dir', path.join(other.home, 'r'), '--json'], { cwd: other.work, encoding: 'utf8', env: other.env, input: '只读分析', timeout: 20_000 }).stdout).dispatchId, '--home', other.home, '--records-dir', path.join(other.home, 'r')], { encoding: 'utf8', env: other.env, timeout: 20_000 });
  assert.equal(blockedResult.status, EXIT.BLOCKED);
  // 用法错误：任务说明放在参数里 / 被派发出来的会话 / 路由给自己 / --primary 与路由不一致
  const inArgv = cli(['dispatch', '--target', 'zcode', '--task', 'debug', '把这段任务做完']);
  assert.deepEqual([inArgv.status, /任务说明不能放在命令行参数里/.test(inArgv.stderr)], [EXIT.USAGE, true]);
  const executor = cli(['dispatch', '--target', 'zcode', '--task', 'debug'], { input: '只读分析', env: { ...home.env, AGENT_BOARD_DISPATCHED: 'codex', AGENT_BOARD_DISPATCH_DEPTH: '1' } });
  assert.deepEqual([executor.status, /被派发来的执行者/.test(executor.stderr), home.requests().filter((row) => row.method === 'session/send').length], [EXIT.BLOCKED, true, 2]);
  const selfHome = setupHome({ primaryAgent: 'zcode' });
  const self = spawnSync(process.execPath, [CLI, 'dispatch', '--target', 'zcode', '--task', 'debug', '--home', selfHome.home, '--records-dir', path.join(selfHome.home, 'r')], { cwd: selfHome.work, encoding: 'utf8', env: selfHome.env, input: '只读分析', timeout: 20_000 });
  assert.deepEqual([self.status, self.stdout, /亲自执行，不创建派发/.test(self.stderr), selfHome.requests().length], [EXIT.BLOCKED, '', true, 0], self.stderr);
  const mismatch = cli(['dispatch', '--target', 'zcode', '--task', 'debug', '--primary', 'gemini'], { input: '只读分析' });
  assert.deepEqual([mismatch.status, /not_primary_agent/.test(mismatch.stderr)], [EXIT.BLOCKED, true]);
  // Gemini：client-required 下阻断，不起任何进程
  const gemini = cli(['dispatch', '--target', 'gemini', '--task', 'implement'], { input: '写一个函数' });
  assert.deepEqual([gemini.status, gemini.stdout, /阻断（client_visibility_unconfirmed）/.test(gemini.stderr)], [EXIT.BLOCKED, '', true], gemini.stderr);
  assert.equal(CLEAN_ENV.AGENT_BOARD_DISPATCHED, undefined);
});
