/**
 * setup-wizard.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 全部在临时主目录里进行，并注入 platform / 应用目录 / PATH，不依赖跑测试的这台机器装了什么，
 * 也不触碰真实的 ~/.codex、~/.gemini、~/.zcode、~/.ai-memory。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocator } from '../locate.mjs';
import { createMemoryConfig } from '../memory-config.mjs';
import { createSetupWizard } from '../setup-wizard.mjs';
import { TOOL_NAMES } from '../agent-board-mcp.mjs';

const created = [];
process.on('exit', () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
};
const writeFile = (file, content = '') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};
const writeExecutable = (file) => {
  writeFile(file, '#!/bin/sh\n');
  fs.chmodSync(file, 0o755);
  return file;
};
const skillsReady = [{ id: 'delegate-to-codex', status: 'up-to-date' }, { id: 'delegate-to-zcode', status: 'custom' }, { id: 'sync-memory', status: 'missing' }];
const skillsMissing = [{ id: 'delegate-to-codex', status: 'missing' }, { id: 'delegate-to-zcode', status: 'missing' }];
const DAY = 1_766_966_400_000; // 2025-12-29，随便取一个固定时间，避免断言随「今天」变化

/** 注入的「各端自带的模型目录」：不依赖跑测试的这台机器装了什么（真实的读取在 model-catalog.test.mjs 里测）。 */
const fakeCatalog = {
  antigravity: () => ({
    source: { path: '/fake/Antigravity.app/Contents/Resources/bin/language_server', label: 'Antigravity 应用包内置的模型清单', at: null },
    error: null,
    models: [
      { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', effort: 'high', levels: ['high'], contextWindow: null, order: 1, origins: [] },
      { id: 'claude-opus-5-5-max', name: 'Claude Opus 5.5 (Max)', effort: 'max', levels: ['max'], contextWindow: null, order: 2, origins: [] },
    ],
  }),
  codex: () => ({
    source: { path: '/fake/.codex/models_cache.json', label: 'Codex 客户端缓存的模型清单', at: DAY },
    error: null,
    models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', effort: 'low', levels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 500_000, order: 1, origins: [] }],
  }),
  zcode: () => ({
    source: { path: '/fake/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json', label: 'ZCode 应用包内置的模型清单', at: null, revision: 28 },
    error: null,
    models: [
      { id: 'glm-x-think', name: 'glm-x-think', effort: null, levels: [], contextWindow: null, order: 1, origins: ['Z.ai Coding Plan', 'BigModel Coding Plan'] },
      { id: 'kimi-k2', name: 'kimi-k2', effort: null, levels: [], contextWindow: null, order: 2, origins: ['Kimi'] },
    ],
  }),
  // Gemini 本来就没有可只读解析的清单：如实返回空与原因（不是读取失败）
  gemini: () => ({ source: null, error: 'Gemini 没有可只读解析的模型清单（看板不执行 agy models 去取）；模型名留空即用 Gemini 的默认模型', noCatalog: true, models: [] }),
};

function build({ home, env = {}, platform = 'darwin', primaryAgent = null, registry = [], index = [], scanning = () => ({}), memoryConfig, catalog = null, dispatchModels, dispatchPlan } = {}) {
  const apps = path.join(home, 'Applications');
  const paths = {
    zcodeDb: path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'),
    zcodeRollout: path.join(home, '.zcode', 'cli', 'rollout'),
    codexSessions: path.join(home, '.codex', 'sessions'),
    brain: path.join(home, '.gemini', 'antigravity', 'brain'),
    geminiLogDir: path.join(home, 'Library', 'Caches', 'com.google.GeminiMacOS', 'Logs'),
  };
  const wizard = createSetupWizard({
    home,
    paths,
    memoryConfig: memoryConfig ?? { primaryAgent: () => primaryAgent },
    usage: { registryView: () => registry },
    zcodeModels: () => index,
    scanning,
    dispatchModels,
    dispatchPlan,
    catalog,
    locator: createLocator({ home, env, platform, appRoots: [apps] }),
  });
  return { wizard, paths, apps };
}
const installAntigravity = (paths, sessionName = 'task-abc') => writeFile(path.join(paths.brain, sessionName, 'task.md'), 'x');
const installCodexBundle = (apps) => writeExecutable(path.join(apps, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'));
const installCodexHistory = (paths) => writeFile(path.join(paths.codexSessions, '2026', '11', '28', 'rollout-2026-11-28T17-30-01-abc.jsonl'), '{}\n');
const installZcodeBundle = (apps) => writeFile(path.join(apps, 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs'), '// stub\n');
const installZcodeHistory = (paths) => writeFile(paths.zcodeDb, 'not a real database; only existence matters');
const installGeminiBundle = (apps) => writeExecutable(path.join(apps, 'Gemini.app', 'Contents', 'Helpers', 'agy'));

test('向导：全新机器上各端都未安装——不给推荐、没有模型，分工落到「未选择」，不报错', () => {
  const home = tempDir('agent-board-wizard-');
  const { wizard } = build({ home, platform: 'linux' });
  const info = wizard.inspect();
  assert.deepEqual(info.agents.map((agent) => [agent.key, agent.installed, agent.usedBefore, agent.canReceiveDispatch, agent.dispatch]), [
    ['antigravity', false, false, false, null],
    ['codex', false, false, false, null],
    ['zcode', false, false, false, null],
    ['gemini', false, false, false, null],
  ]);
  assert.deepEqual(info.agents.map((agent) => agent.cli), [null, { path: null, source: null, ready: false }, { path: null, source: null, ready: false }, { path: null, source: null, ready: false }]);
  assert.deepEqual([info.recommended, info.primary, info.planFor, info.models, info.node.ready], [null, null, null, [], false]);
  assert.deepEqual(info.plan.dispatch.map((row) => [row.id, row.step, row.agent, row.model, row.editable, row.canChangeAgent]), [
    ['orchestrate', '理解需求 · 拆分任务 · 验收结果 · 写回共享记忆', '（未选择）', null, true, false],
    ['implement', '实现类任务：写代码、跑测试、批量修改', '（未选择）', null, true, false],
    ['debug', '查问题 · 解决 bug：复现、定位根因、修复、回归验证', '（未选择）', null, true, false],
    ['review', '只读排查 · 代码评审', '（未选择）', null, true, false],
  ]);
  assert.match(info.plan.dispatch[1].why, /还没有选主 Agent/);
  assert.deepEqual(info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason]), [
    ['antigravity', false, '未安装'],
    ['codex', false, '未安装'],
    ['zcode', false, '未安装'],
    ['gemini', false, '未安装'],
  ]);
  assert.deepEqual(info.dispatchPlan, {});
  assert.ok(info.plan.notes.some((note) => /还没有模型使用记录/.test(note)));
  assert.equal(info.home, home);
  // 本地 MCP 入口：还没选主 Agent、也没有推荐时，启动参数里不带 --primary（面板会提示先选主 Agent）；注册状态的结论照常给出
  assert.deepEqual([info.mcp.primary, info.mcp.args, info.mcp.command], [null, [info.mcp.file], info.node.path]);
  assert.equal(info.mcp.registration.geminiDesktop, 'unverified');
});

test('向导：装了三个 Agent 且派发技能齐全——推荐 Antigravity 当主 Agent，分工把实现和评审分给两个命令行', () => {
  const home = tempDir('agent-board-wizard-');
  const { wizard, paths, apps } = build({ home });
  installAntigravity(paths);
  installCodexBundle(apps);
  installCodexHistory(paths);
  installZcodeBundle(apps);
  installZcodeHistory(paths);
  const agents = wizard.scanAgents({ skills: skillsReady });
  const byKey = Object.fromEntries(agents.map((agent) => [agent.key, agent]));
  assert.deepEqual(agents.map((agent) => [agent.installed, agent.usedBefore, agent.desktopApp.exists]), [[true, true, false], [true, true, true], [true, true, true], [false, false, false]], 'Gemini 没装：第四行如实是未安装');
  assert.deepEqual([byKey.codex.cli.source, byKey.zcode.cli.source, byKey.antigravity.cli], ['bundle', 'bundle', null]);
  assert.deepEqual(byKey.antigravity.dispatch, { entry: 'plugin', skillsInstalled: true, targets: ['codex', 'zcode'] });
  // 三端都能当派发方：可派发的对象不含自己；skillsReady 只装了 Antigravity 插件目录那一份，Codex / ZCode 读取技能的目录里还没装
  assert.deepEqual([byKey.codex.dispatch, byKey.zcode.dispatch], [
    { entry: 'skills', skillsInstalled: false, targets: ['zcode'] },
    { entry: 'skills', skillsInstalled: false, targets: ['codex'] },
  ]);
  assert.equal(byKey.gemini.dispatch, null, '没装的端没有派发信息');
  const recommended = wizard.recommendPrimary(agents);
  assert.equal(recommended.key, 'antigravity');
  assert.ok(recommended.reasons.some((reason) => /可以把任务直接派给 Codex、ZCode 的命令行/.test(reason)), recommended.reasons.join('|'));
  assert.deepEqual(recommended.candidates.map((candidate) => candidate.key), ['antigravity', 'codex', 'zcode'], '候选只列装了的端');
  assert.ok(recommended.candidates[0].score > recommended.candidates[1].score);

  const info = wizard.inspect({ skills: skillsReady });
  assert.equal(info.planFor, 'antigravity', '没选主 Agent 时按推荐的算');
  // 实现、查问题解决 bug、评审三步分给两个命令行：实现给一个，查问题与评审给另一个
  assert.deepEqual(info.plan.dispatch.map((row) => [row.step, row.agent]), [
    ['理解需求 · 拆分任务 · 验收结果 · 写回共享记忆', 'Antigravity'],
    ['实现类任务：写代码、跑测试、批量修改', 'Codex'],
    ['查问题 · 解决 bug：复现、定位根因、修复、回归验证', 'ZCode'],
    ['只读排查 · 代码评审', 'ZCode'],
  ]);
  assert.match(info.plan.dispatch[1].why, /应用包内置/);
  assert.deepEqual(info.plan.alerts, ['还没有选主 Agent：本区块的分工按推荐的 Antigravity 给出，在「2. 选择主 Agent」里选定后以你的选择为准'], '需要立刻看到的提醒单独给出（页面上直接显示），不和统计口径的说明混在一起');
  assert.equal(info.plan.notes.some((line) => line.startsWith('还没有选主 Agent')), false);
});

test('向导：派发技能还没装时照常推荐，但明确写出「装了才生效」；只有 PATH 上的命令也算可派发', () => {
  const home = tempDir('agent-board-wizard-');
  const binDir = path.join(home, 'bin');
  const onPath = writeExecutable(path.join(binDir, 'codex'));
  const { wizard, paths, apps } = build({ home, env: { PATH: binDir } });
  installAntigravity(paths);
  installZcodeBundle(apps);
  const agents = wizard.scanAgents({ skills: skillsMissing });
  const byKey = Object.fromEntries(agents.map((agent) => [agent.key, agent]));
  assert.deepEqual([byKey.codex.cli, byKey.codex.desktopApp], [{ path: onPath, source: 'path', ready: true }, { path: null, exists: false }]);
  assert.deepEqual(byKey.antigravity.dispatch, { entry: 'plugin', skillsInstalled: false, targets: ['codex', 'zcode'] });
  const recommended = wizard.recommendPrimary(agents);
  assert.ok(recommended.reasons.some((reason) => /支持安装派发技能（现在还没装）/.test(reason)));
  const { plan } = wizard.inspect({ skills: skillsMissing });
  assert.ok(plan.dispatch.slice(1).every((row) => /派发技能包还没装/.test(row.why)), JSON.stringify(plan.dispatch));
  assert.match(plan.dispatch[1].why, /PATH 上的命令/);
});

test('向导：只有 ZCode 时推荐它并说明原因；用户选的主 Agent 优先于推荐，分工按用户的选择算', () => {
  const home = tempDir('agent-board-wizard-');
  const { wizard, paths, apps } = build({ home, primaryAgent: 'zcode' });
  installZcodeBundle(apps);
  const agents = wizard.scanAgents({ skills: skillsReady });
  assert.deepEqual(agents.filter((agent) => agent.installed).map((agent) => agent.key), ['zcode']);
  assert.deepEqual([wizard.recommendPrimary(agents).key, wizard.recommendPrimary(agents).reasons], ['zcode', ['本机只检测到 ZCode 这一个 Agent', '已安装桌面应用']]);
  const info = wizard.inspect({ skills: skillsReady });
  assert.deepEqual([info.recommended.key, info.primary, info.planFor], ['zcode', 'zcode', 'zcode']);
  assert.equal(info.plan.dispatch.length, 4, '没有可派发的对象：第一步锁定，其余三步都由它自己执行');
  assert.ok(info.plan.dispatch.slice(1).every((row) => row.agentKey === 'zcode' && row.canChangeAgent === false));
  assert.match(info.plan.dispatch[1].why, /没有可派发的对象，主 Agent 自己执行/);
  assert.equal(info.plan.alerts.length, 0);
  // 选了但没装：给出提醒
  const gone = build({ home: tempDir('agent-board-wizard-'), primaryAgent: 'codex' }).wizard.inspect().plan.alerts;
  assert.deepEqual(gone, ['你选的主 Agent Codex 在这台机器上没有检测到安装，分工建议先按它自己执行来算']);
});

test('向导：模型清单合并日志登记簿与任务索引；分工建议每一步都带依据', () => {
  const home = tempDir('agent-board-wizard-');
  const registry = [
    { agent: 'zcode', id: 'glm-x-fast', provider: 'zhipu', effort: 'low', calls: 30, outputTokens: 60_000, durationSamples: 10, avgDurationMs: 10_000, lastAtMs: DAY + 5_000 },
    { agent: 'zcode', id: 'glm-x-think', provider: 'zhipu', effort: 'high', calls: 25, outputTokens: 20_000, durationSamples: 1, avgDurationMs: 40_000, lastAtMs: DAY + 4_000 },
    { agent: 'codex', id: 'gpt-x', provider: 'openai', effort: null, calls: 2, outputTokens: 900, durationSamples: 2, avgDurationMs: 3_000, lastAtMs: DAY + 6_000 },
  ];
  const index = [
    { model: 'glm-x-think', provider: 'zhipu', tasks: 9, lastAt: DAY - 86_400_000 },
    { model: 'provider-a/glm-history-only', provider: 'zhipu', tasks: 3, lastAt: DAY - 10 * 86_400_000 },
    { model: null, provider: null, tasks: 1, lastAt: null },
    { model: 'glm-no-count', provider: 'zhipu', tasks: 'many', lastAt: null },
    // 任务索引里的另一种写法：带界面状态后缀，是同一个模型
    { model: 'glm-x-fast$enabled', provider: 'zhipu', tasks: 2, lastAt: DAY - 1000 },
  ];
  const { wizard, paths, apps } = build({ home, registry, index, primaryAgent: 'antigravity' });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  const models = wizard.collectModels();
  assert.deepEqual(models.map((model) => [model.agent, model.id, model.source, model.speed?.tokPerSec ?? null]), [
    ['codex', 'gpt-x', 'logs', null],
    ['zcode', 'glm-x-fast', 'logs', 200],
    ['zcode', 'glm-x-think', 'logs', null],
    ['zcode', 'glm-history-only', 'index', null],
    ['zcode', 'glm-no-count', 'index', null],
  ], '按最近使用时间倒序；速度至少 3 次计时才给；没有模型名的行丢弃');
  assert.deepEqual(models.map((model) => [model.tasks, model.provider, model.days]), [
    [null, 'openai', 1],
    [2, 'zhipu', 1],
    [9, 'zhipu', 1],
    [3, 'provider-a', 0],
    [null, 'zhipu', 0],
  ], '同一个模型合成一行：任务数补到登记簿的行上（「$界面状态」后缀去掉），「提供方标签/模型」的前缀当提供方；不是数字的任务数留空');
  assert.deepEqual(models.map((model) => model.lastAtMs), [DAY + 6000, DAY + 5000, DAY + 4000, DAY - 10 * 86_400_000, null], '最近使用时间取各来源里最晚的；任务索引给的是毫秒时间戳，要认得出来');
  const { plan } = wizard.inspect({ skills: skillsReady });
  assert.deepEqual(plan.dispatch.map((row) => [row.step, row.agent, row.model]), [
    ['理解需求 · 拆分任务 · 验收结果 · 写回共享记忆', 'Antigravity', null],
    ['实现类任务：写代码、跑测试、批量修改', 'ZCode', 'glm-x-fast'],
    ['查问题 · 解决 bug：复现、定位根因、修复、回归验证', 'Codex', 'gpt-x'],
    ['只读排查 · 代码评审', 'Codex', 'gpt-x'],
  ]);
  assert.match(plan.dispatch[1].why, /glm-x-fast（约 200 tokens\/秒）/);
  // 没有偏好时，查问题用这一端近期用过里推理最强的；说不上强弱时至少写明用过多少次
  assert.match(plan.dispatch[2].why, /与实现分开，派给另一个 Agent.*gpt-x 今天用过 2 次/);
  assert.deepEqual(plan.roles.map((role) => role.model), ['glm-x-fast（ZCode）', 'glm-x-think（ZCode）']);
  assert.match(plan.roles[1].why, /推理强度是 high/);
  assert.ok(plan.dispatch.every((row) => row.why.length > 10) && plan.roles.every((role) => role.why.length > 10));
  assert.match(plan.notes[0], /不读取任何模型或凭据配置/);
});

test('向导：模型清单只用元数据——同一个模型既最快又适合复杂任务时合并成「主力」', () => {
  const registry = [
    { agent: 'codex', id: 'gpt-reasoner', provider: 'openai', effort: 'high', calls: 40, outputTokens: 40_000, durationSamples: 8, avgDurationMs: 10_000, lastAtMs: DAY },
    { agent: 'codex', id: 'gpt-mini', provider: 'openai', effort: 'none', calls: 3, outputTokens: 1_000, durationSamples: 1, avgDurationMs: 2_000, lastAtMs: DAY - 1000 },
  ];
  const { wizard } = build({ home: tempDir('agent-board-wizard-'), registry, primaryAgent: 'codex' });
  const { plan } = wizard.inspect();
  assert.deepEqual(plan.roles.map((role) => role.role), ['主力：日常开发与复杂任务']);
  assert.match(plan.roles[0].why, /推理强度是 high.*今天用过 40 次/);
  assert.ok(plan.notes.some((note) => /没有计时的模型不参与/.test(note)));
});

test('向导：近 7 天的会话日志里补出模型名与推理强度；只保留这几个字段，7 天以前的记录不算', () => {
  const home = tempDir('agent-board-wizard-');
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const pad2 = (value) => String(value).padStart(2, '0');
  const dayDir = (at) => {
    const day = new Date(at);
    return path.join(home, '.codex', 'sessions', String(day.getFullYear()), pad2(day.getMonth() + 1), pad2(day.getDate()));
  };
  const secret = 'SHOULD-NOT-LEAK-INSTRUCTIONS';
  // turn_context 这一行带着整段指令正文；只取 model / effort
  const turn = (at, model, effort) => `${JSON.stringify({ timestamp: iso(at), ordinal: 5, type: 'turn_context', payload: { cwd: '/tmp', model, effort, user_instructions: secret } })}\n`;
  writeFile(path.join(dayDir(now), 'rollout-x.jsonl'), `${JSON.stringify({ timestamp: iso(now - 1000), ordinal: 0, type: 'session_meta', payload: { instructions: secret } })}\n${turn(now - 5000, 'gpt-h', 'high')}${turn(now - 4000, 'gpt-h', 'high')}${turn(now - 3000, 'gpt-mini', 'low')}`);
  writeFile(path.join(dayDir(now - 20 * 86_400_000), 'rollout-old.jsonl'), turn(now - 20 * 86_400_000, 'gpt-ancient', 'low'));
  const line = (at, model) => `${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'OK', created_at: iso(at), model, text: secret })}\n`;
  const transcript = path.join(home, '.gemini', 'antigravity', 'brain', '11111111-1111-4111-8111-111111111111', '.system_generated', 'logs', 'transcript.jsonl');
  writeFile(transcript, `${line(now - 600_000, 'gemini-h-high')}${line(now - 700_000, 'gemini-h-high')}${line(now - 8 * 86_400_000, 'gemini-ancient')}${JSON.stringify({ source: 'USER_INPUT', type: 'USER_INPUT', text: '"model":"not-a-model"' })}\n`);

  const { wizard } = build({ home, registry: [], index: [] });
  const info = wizard.inspect();
  const byKey = Object.fromEntries(info.models.map((model) => [`${model.agent}/${model.id}`, model]));
  assert.deepEqual([byKey['codex/gpt-h'].calls, byKey['codex/gpt-h'].effort, byKey['codex/gpt-h'].effortFrom, byKey['codex/gpt-h'].days, byKey['codex/gpt-h'].source, byKey['codex/gpt-h'].provider, byKey['codex/gpt-h'].speed], [2, 'high', 'log', 7, 'history', null, null]);
  assert.deepEqual([byKey['codex/gpt-mini'].calls, byKey['codex/gpt-mini'].effort], [1, 'low']);
  assert.deepEqual([byKey['antigravity/gemini-h-high'].calls, byKey['antigravity/gemini-h-high'].effort, byKey['antigravity/gemini-h-high'].effortFrom, byKey['antigravity/gemini-h-high'].lastAtMs], [2, 'high', 'name', now - 600_000], 'Antigravity 的档位取自模型名后缀');
  assert.deepEqual([byKey['codex/gpt-ancient'], byKey['antigravity/gemini-ancient'], byKey['antigravity/not-a-model']], [undefined, undefined, undefined], '7 天以前的记录、用户输入里的同名文字都不算');
  assert.deepEqual([info.history.files, info.history.capped, info.registryScanning], [2, false, []]);
  // 用量采集还没读完今天日志的 Agent 要报出来：它们的今日次数与速度暂时不全
  assert.deepEqual(build({ home, scanning: () => ({ zcode: true, codex: false, antigravity: true }) }).wizard.inspect().registryScanning, ['zcode', 'antigravity']);
  const text = JSON.stringify(info);
  assert.equal(text.includes(secret), false, '指令正文、对话内容不输出');
  assert.equal(text.includes('11111111-1111'), false, '会话目录名不输出');

  // 登记簿里今天用过的同一个模型：合成一行，次数取近 7 天的，速度与提供方仍以登记簿为准
  const registry = [{ agent: 'codex', id: 'gpt-h', provider: 'openai', effort: null, calls: 1, outputTokens: 2_000, durationSamples: 5, avgDurationMs: 10_000, lastAtMs: now }];
  const row = build({ home, registry, index: [] }).wizard.collectModels().find((model) => model.id === 'gpt-h');
  assert.deepEqual([row.calls, row.days, row.speed?.tokPerSec, row.provider], [2, 7, 200, 'openai']);

  // 两个可派发的对象都没有速度数据时，用得多的去做实现；有了速度数据以速度为准
  const index = [{ model: 'glm-z', provider: 'p', tasks: 30, lastAt: now }];
  const tied = build({ home, index, primaryAgent: 'antigravity' });
  installCodexBundle(tied.apps);
  installZcodeBundle(tied.apps);
  assert.deepEqual(tied.wizard.inspect({ skills: skillsReady }).plan.dispatch.map((entry) => [entry.agent, entry.model]), [['Antigravity', 'gemini-h-high'], ['ZCode', 'glm-z'], ['Codex', 'gpt-h'], ['Codex', 'gpt-h']], '统筹一步给出主 Agent 复杂任务推荐模型（仅供参考）');
  const speedy = build({ home, registry, index, primaryAgent: 'antigravity' });
  installCodexBundle(speedy.apps);
  installZcodeBundle(speedy.apps);
  assert.deepEqual(speedy.wizard.inspect({ skills: skillsReady }).plan.dispatch.map((entry) => entry.agent), ['Antigravity', 'Codex', 'ZCode', 'ZCode']);
});

test('向导：只有一个可派发的对象时，查问题解决 bug 也派给它，并写明原因', () => {
  const home = tempDir('agent-board-wizard-');
  const { wizard, paths, apps } = build({ home, primaryAgent: 'antigravity' });
  installAntigravity(paths);
  installCodexBundle(apps);
  const { plan } = wizard.inspect({ skills: skillsReady });
  assert.deepEqual(plan.dispatch.map((row) => row.agent), ['Antigravity', 'Codex', 'Codex', 'Codex']);
  assert.match(plan.dispatch[2].why, /本机只有 Codex 这一个可派发的对象，查问题也派给它/);
  assert.match(plan.dispatch[3].why, /实现与评审都派给它/);
});

test('向导：每个 Agent 可用的模型 = 自带目录里的 ∪ 近期用过的；没读到目录时如实说明', () => {
  const home = tempDir('agent-board-wizard-');
  const registry = [
    // 日志里的模型名大小写与目录不同：是同一个模型，合成一行
    { agent: 'antigravity', id: 'Gemini-4-Hydrogen-High', provider: null, effort: 'high', calls: 459, outputTokens: 0, durationSamples: 0, avgDurationMs: 0, lastAtMs: DAY + 9_000 },
    { agent: 'zcode', id: 'glm-x-fast', provider: 'zhipu', effort: 'low', calls: 30, outputTokens: 60_000, durationSamples: 10, avgDurationMs: 10_000, lastAtMs: DAY + 5_000 },
    { agent: 'zcode', id: 'glm-x-think', provider: 'zhipu', effort: 'high', calls: 25, outputTokens: 20_000, durationSamples: 1, avgDurationMs: 40_000, lastAtMs: DAY + 4_000 },
    { agent: 'codex', id: 'gpt-x', provider: 'openai', effort: null, calls: 2, outputTokens: 900, durationSamples: 2, avgDurationMs: 3_000, lastAtMs: DAY + 6_000 },
  ];
  const { wizard } = build({ home, registry, catalog: fakeCatalog });
  const info = wizard.inspect();
  assert.deepEqual(info.catalog.map((group) => [group.key, group.label, group.total, group.usedCount, group.error]), [
    ['antigravity', 'Antigravity', 2, 1, null],
    ['codex', 'Codex', 2, 1, null],
    ['zcode', 'ZCode', 3, 2, null],
    ['gemini', 'Gemini', 0, 0, fakeCatalog.gemini().error],
  ]);
  assert.deepEqual(info.catalog[0].source, fakeCatalog.antigravity().source, '清单的来源（文件路径、说明）原样给出');
  // Gemini 本来就没有可只读解析的清单：说明里写的是「没有清单、留空用默认模型」，不是「读取失败」
  assert.deepEqual([info.catalog[3].noCatalog, info.catalog[3].recommendedByTask.implement], [true, null], '没有可用模型时每类任务的推荐为 null');
  assert.ok(info.plan.notes.includes(`Gemini：${fakeCatalog.gemini().error}`), info.plan.notes.join('|'));
  assert.match(info.catalog[0].effect, /Antigravity 界面切换/);
  // 每端每类任务的推荐模型（切换执行 Agent 时预选用）：ZCode 实现给最快的、查问题给推理最强的、评审给用得最多的
  const byTask = info.catalog[2].recommendedByTask;
  assert.deepEqual([byTask.implement.model, byTask.debug.model, byTask.review.model], ['glm-x-fast', 'glm-x-think', 'glm-x-fast']);
  assert.match(byTask.implement.why, /最快的（约 200 tokens\/秒）/);
  assert.match(byTask.debug.why, /推理强度是 high/);
  // Codex 只有 gpt-x 用过（2 次、没有速度）：三类任务都推它
  const codexByTask = info.catalog[1].recommendedByTask;
  assert.deepEqual([codexByTask.implement.model, codexByTask.debug.model, codexByTask.review.model], ['gpt-x', 'gpt-x', 'gpt-x']);
  const [hydrogen, claude] = info.catalog[0].models;
  assert.deepEqual([hydrogen.id, hydrogen.used, hydrogen.inCatalog, hydrogen.calls, hydrogen.days, hydrogen.name, hydrogen.effort, hydrogen.levels], ['gemini-4-hydrogen-high', true, true, 459, 1, 'Gemini 4 Hydrogen (High)', 'high', ['high']], '用过的排在前面，保留目录里的写法并带上日志里的次数');
  assert.deepEqual([claude.id, claude.used, claude.inCatalog, claude.calls, claude.effort], ['claude-opus-5-5-max', false, true, 0, 'max'], '目录里有、没用过的也列出，标明没用过');
  assert.deepEqual(info.catalog[1].models.map((row) => [row.id, row.used, row.inCatalog]), [['gpt-x', true, false], ['gpt-6.1-sol', false, true]]);
  assert.deepEqual([info.catalog[1].models[1].contextWindow, info.catalog[1].models[1].levels], [500_000, ['low', 'medium', 'high', 'xhigh', 'max']]);
  const zcode = info.catalog[2].models;
  assert.deepEqual(zcode.map((row) => [row.id, row.used, row.inCatalog]), [['glm-x-fast', true, false], ['glm-x-think', true, true], ['kimi-k2', false, true]], '用过的按最近使用时间排，其余按目录里的顺序');
  assert.deepEqual([zcode[1].origins, zcode[1].effort, zcode[0].speed?.tokPerSec], [['Z.ai Coding Plan', 'BigModel Coding Plan'], 'high', 200], '目录里没标档位的用日志里的；速度仍来自登记簿');
  assert.equal(info.catalog.some((group) => /没有读到/.test(JSON.stringify(group))), false);
  assert.equal(info.plan.notes.some((note) => /没有读到它自带的模型目录/.test(note)), false);
  assert.deepEqual(info.preference, {});

  // 读不到目录：说明原因，这一端只剩近期用过的
  const blind = { ...fakeCatalog, zcode: () => ({ source: null, error: '清单文件读取失败', models: [] }), codex: () => ({ source: null, error: null, models: [] }) };
  const blindInfo = build({ home, registry, catalog: blind }).wizard.inspect();
  assert.deepEqual(blindInfo.catalog.map((group) => [group.total, group.usedCount, group.source]), [[2, 1, fakeCatalog.antigravity().source], [1, 1, null], [2, 2, null], [0, 0, null]]);
  assert.ok(blindInfo.plan.notes.includes('Codex：没有读到它自带的模型目录（没有安装，或清单文件还不存在），下面只列出近期用过的模型'), blindInfo.plan.notes.join('|'));
  assert.ok(blindInfo.plan.notes.includes('ZCode：没有读到它自带的模型目录（清单文件读取失败），下面只列出近期用过的模型'), blindInfo.plan.notes.join('|'));
});

test('向导：保存了派发偏好后，分工建议按偏好给模型；清单里已经没有的模型跳过', () => {
  const home = tempDir('agent-board-wizard-');
  const registry = [
    { agent: 'zcode', id: 'glm-x-fast', provider: 'zhipu', effort: 'low', calls: 30, outputTokens: 60_000, durationSamples: 10, avgDurationMs: 10_000, lastAtMs: DAY + 5_000 },
    { agent: 'zcode', id: 'glm-x-think', provider: 'zhipu', effort: 'high', calls: 25, outputTokens: 20_000, durationSamples: 1, avgDurationMs: 40_000, lastAtMs: DAY + 4_000 },
    { agent: 'codex', id: 'gpt-x', provider: 'openai', effort: null, calls: 2, outputTokens: 900, durationSamples: 2, avgDurationMs: 3_000, lastAtMs: DAY + 6_000 },
    { agent: 'codex', id: 'gpt-deep', provider: 'openai', effort: 'high', calls: 40, outputTokens: 4_000, durationSamples: 0, avgDurationMs: 0, lastAtMs: DAY + 3_000 },
  ];
  const saved = { antigravity: ['gemini-4-hydrogen-high'], codex: ['gpt-gone', 'gpt-6.1-sol'], zcode: ['glm-x-think', 'glm-x-fast'] };
  const { wizard, paths, apps } = build({ home, registry, catalog: fakeCatalog, dispatchModels: () => saved, primaryAgent: 'antigravity' });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  const { plan, preference } = wizard.inspect({ skills: skillsReady });
  assert.equal(preference, saved);
  assert.deepEqual(plan.dispatch.map((row) => [row.step, row.agent, row.model]), [
    ['理解需求 · 拆分任务 · 验收结果 · 写回共享记忆', 'Antigravity', 'gemini-4-hydrogen-high'],
    ['实现类任务：写代码、跑测试、批量修改', 'ZCode', 'glm-x-fast'],
    ['查问题 · 解决 bug：复现、定位根因、修复、回归验证', 'Codex', 'gpt-6.1-sol'],
    ['只读排查 · 代码评审', 'Codex', 'gpt-6.1-sol'],
  ], '实现用偏好清单里最快的；查问题与评审用默认的（清单里第一个还存在的）；主 Agent 自己执行的那一步写上它偏好的第一个');
  assert.match(plan.dispatch[0].why, /按你保存的派发偏好，它自己执行时优先用 gemini-4-hydrogen-high（需要在 Antigravity 的界面里切换）/);
  assert.match(plan.dispatch[1].why, /按你保存的派发偏好：清单里 glm-x-fast 最快（约 200 tokens\/秒）/);
  assert.match(plan.dispatch[2].why, /按你保存的派发偏好，用默认的 gpt-6.1-sol/);
  assert.ok(plan.notes.includes('已经保存过派发偏好（Antigravity、Codex、ZCode）：默认推荐里的模型按偏好给出（实现用偏好里最快的、查问题用推理最强的、评审与主 Agent 自己执行用默认的）。'), plan.notes.join('|'));

  // 默认的是 low 档、清单里另一个看不出强弱：查问题改用另一个，并写明原因；实现仍用最快的
  const lowDefault = { codex: ['gpt-6.1-sol', 'gpt-x'], zcode: ['glm-x-think'] };
  const other = build({ home, registry, catalog: fakeCatalog, dispatchModels: () => lowDefault, primaryAgent: 'antigravity' });
  installAntigravity(other.paths);
  installCodexBundle(other.apps);
  installZcodeBundle(other.apps);
  const plan2 = other.wizard.inspect({ skills: skillsReady }).plan;
  assert.deepEqual(plan2.dispatch.slice(1).map((row) => [row.agent, row.model]), [['ZCode', 'glm-x-think'], ['Codex', 'gpt-x'], ['Codex', 'gpt-6.1-sol']]);
  assert.match(plan2.dispatch[1].why, /按你保存的派发偏好，用默认的 glm-x-think/);
  assert.match(plan2.dispatch[2].why, /按你保存的派发偏好：默认的 gpt-6.1-sol 是 low 档，排查改用清单里的 gpt-x/);
  assert.match(plan2.dispatch[3].why, /按你保存的派发偏好，用默认的 gpt-6.1-sol/);
  // 清单里推理更强的那个用来查问题，并写明它的依据
  const strong = { codex: ['gpt-6.1-sol', 'gpt-deep'] };
  const plan3 = build({ home, registry, catalog: fakeCatalog, dispatchModels: () => strong, primaryAgent: 'antigravity' }).wizard.inspect({ skills: skillsReady }).plan;
  assert.deepEqual(plan3.dispatch.slice(1).map((row) => [row.agent, row.model]), [['ZCode', 'glm-x-fast'], ['Codex', 'gpt-deep'], ['Codex', 'gpt-6.1-sol']], '评审仍用默认的');
  assert.match(plan3.dispatch[2].why, /按你保存的派发偏好：清单里 gpt-deep 日志里的推理强度是 high，今天用过 40 次，最适合排查/);
  assert.match(plan3.dispatch[3].why, /按你保存的派发偏好，用默认的 gpt-6.1-sol/);
});

test('向导：输出里只有元数据——不带数据目录里的文件名，也不带任何配置文件的内容', () => {
  const home = tempDir('agent-board-wizard-');
  const { wizard, paths, apps } = build({ home });
  installAntigravity(paths, 'SECRET-SESSION-NAME-7f3a');
  installCodexBundle(apps);
  installZcodeBundle(apps);
  writeFile(path.join(home, '.zcode', 'v2', 'other-config.json'), '{"apiKey":"SHOULD-NOT-LEAK-9c1d"}');
  writeFile(path.join(home, '.codex', 'other-config.toml'), 'token = "SHOULD-NOT-LEAK-9c1d"');
  // Gemini 的诊断日志正文：向导只看目录里有没有文件，不读内容
  writeFile(path.join(paths.geminiLogDir, 'diagnostic.log'), 'SHOULD-NOT-LEAK-9c1d');
  const text = JSON.stringify(wizard.inspect({ skills: skillsReady }));
  assert.equal(/SHOULD-NOT-LEAK|SECRET-SESSION-NAME/.test(text), false);
  assert.deepEqual(wizard.inspect({ skills: skillsReady }).agents.find((agent) => agent.key === 'gemini').usedBefore, true, '日志目录里有文件就算用过');
  // 输出是 JSON：路径里的反斜杠在 Windows 上会被转义，按 JSON 里的写法比对
  const jsonText = (value) => JSON.stringify(value).slice(1, -1);
  assert.equal(text.includes(jsonText(path.join(home, '.zcode', 'v2', 'other-config.json'))), false);
  assert.ok(text.includes(jsonText(path.join(home, '.zcode'))), '数据目录的路径要给出来');
});

test('向导 + 记忆配置中心：选过的主 Agent 重新打开还在，向导按它算分工', () => {
  const home = tempDir('agent-board-wizard-');
  const boardDir = tempDir('agent-board-board-');
  const memoryConfig = createMemoryConfig({ home, boardDir, taskWorkspaces: () => [] });
  const { wizard, paths, apps } = build({ home, memoryConfig, primaryAgent: 'ignored' });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  assert.equal(wizard.inspect().primary, null);
  memoryConfig.apply({ action: 'set-primary-agent', agent: 'codex' });
  const info = wizard.inspect();
  // 主 Agent 是 Codex：可以把任务派给 ZCode（Antigravity 没有命令行，不能被派发）；派发技能还没装进 Codex / ZCode 技能目录，写明「装了才生效」
  assert.deepEqual([info.primary, info.planFor, info.recommended.key, info.plan.dispatch[1].agent], ['codex', 'codex', 'antigravity', 'ZCode']);
  assert.match(info.plan.dispatch[1].why, /派发技能包还没装进 Codex \/ ZCode 技能目录/);
  assert.deepEqual(info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason]), [
    ['antigravity', false, '没有命令行，不能被派发'],
    ['codex', true, null],
    ['zcode', true, null],
    ['gemini', false, '未安装'],
  ]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')).primaryAgent, 'codex');
});

test('向导：Codex / ZCode 也能当派发方——派发技能装在 Codex / ZCode 技能目录里才算装好；可派发的对象不含自己，也不含没有命令行的 Antigravity', () => {
  const home = tempDir('agent-board-wizard-');
  const skillsBoth = [
    { id: 'delegate-to-codex', status: 'up-to-date', agents: { status: 'up-to-date' } },
    { id: 'delegate-to-zcode', status: 'up-to-date', agents: { status: 'up-to-date' } },
  ];
  const { wizard, paths, apps } = build({ home, primaryAgent: 'zcode' });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  const byKey = Object.fromEntries(wizard.scanAgents({ skills: skillsBoth }).map((agent) => [agent.key, agent]));
  assert.deepEqual(byKey.antigravity.dispatch, { entry: 'plugin', skillsInstalled: true, targets: ['codex', 'zcode'] }, 'Antigravity 只认插件目录里那一份');
  assert.deepEqual(byKey.codex.dispatch, { entry: 'skills', skillsInstalled: true, targets: ['zcode'] });
  assert.deepEqual(byKey.zcode.dispatch, { entry: 'skills', skillsInstalled: true, targets: ['codex'] }, '派给自己的那个包不算');
  const info = wizard.inspect({ skills: skillsBoth });
  assert.deepEqual([info.planFor, info.dispatchBlocked], ['zcode', null]);
  assert.deepEqual(info.plan.dispatch.map((row) => [row.agentKey, row.canChangeAgent]), [['zcode', false], ['codex', true], ['codex', true], ['codex', true]]);
  assert.ok(info.plan.dispatch.slice(1).every((row) => !/派发技能包还没装/.test(row.why)), '技能装好了就不再提示「装了才生效」');
  assert.deepEqual(info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason]), [
    ['antigravity', false, '没有命令行，不能被派发'],
    ['codex', true, null],
    ['zcode', true, null],
    ['gemini', false, '未安装'],
  ]);
  // 推荐：三端都能派发，Antigravity 可派发的对象最多
  assert.equal(info.recommended.key, 'antigravity');
  assert.ok(info.recommended.reasons.some((reason) => reason.startsWith('Antigravity 装有派发技能')), info.recommended.reasons.join('|'));
});

test('向导：Gemini 装了（应用包内置 agy）就能被派发，可被派发的对象里有它；它当派发方走本地 MCP 工具——桌面端能否注册没有可靠依据，如实标为「未验证」并给可审阅的启动方式', () => {
  const home = tempDir('agent-board-wizard-');
  const { wizard, paths, apps } = build({ home, primaryAgent: 'antigravity' });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  installGeminiBundle(apps);
  const agents = wizard.scanAgents({ skills: skillsReady });
  const byKey = Object.fromEntries(agents.map((agent) => [agent.key, agent]));
  const agy = path.join(apps, 'Gemini.app', 'Contents', 'Helpers', 'agy');
  assert.deepEqual([byKey.gemini.installed, byKey.gemini.usedBefore, byKey.gemini.desktopApp, byKey.gemini.canReceiveDispatch, byKey.gemini.entry, byKey.gemini.probe], [true, false, { path: path.join(apps, 'Gemini.app'), exists: true }, true, 'mcp', true]);
  assert.deepEqual(byKey.gemini.cli, { path: agy, source: 'bundle', ready: true });
  assert.deepEqual(byKey.gemini.dispatch, { entry: 'mcp', mcpRegistered: null, targets: ['codex', 'zcode'] }, '走 MCP 的端没有 skillsInstalled 一项；mcpRegistered 为 null = 看板不知道');
  assert.deepEqual(byKey.antigravity.dispatch, { entry: 'plugin', skillsInstalled: true, targets: ['codex', 'zcode', 'gemini'] }, 'Antigravity 派给 Gemini 不需要技能包');
  assert.deepEqual(byKey.codex.dispatch, { entry: 'skills', skillsInstalled: false, targets: ['zcode', 'gemini'] });
  const info = wizard.inspect({ skills: skillsReady });
  // Gemini 没有任何模型记录：不会被选作默认推荐，但可以被手动选为执行 Agent
  assert.deepEqual(info.agentOptions.find((option) => option.key === 'gemini'), { key: 'gemini', label: 'Gemini', installed: true, isPrimary: false, canReceiveDispatch: true, selectable: true, disabledReason: null, cliHelp: null });
  assert.ok(info.plan.dispatch.slice(1).every((row) => !/MCP/.test(row.why)), '主 Agent 是 Antigravity 时，提醒的是它自己的派发技能，与 Gemini 的 MCP 无关');

  // 主 Agent 是 Gemini：能派给 Codex 与 ZCode，但 MCP 工具注册没确认——每一步都写明「确认后生效」
  const asPrimary = build({ home, primaryAgent: 'gemini' }).wizard.inspect({ skills: skillsReady });
  assert.deepEqual([asPrimary.planFor, asPrimary.dispatchBlocked], ['gemini', null]);
  // 两个目标都没有模型记录：实现给排在前面的 Codex，查问题与评审给 ZCode
  assert.deepEqual(asPrimary.plan.dispatch.map((row) => [row.agentKey, row.canChangeAgent]), [['gemini', false], ['codex', true], ['zcode', true], ['zcode', true]]);
  assert.ok(asPrimary.plan.dispatch.slice(1).every((row) => /Gemini 的本地 MCP 工具在它的客户端里注册与否未验证：见「5\. Agent 接入」里 Gemini 卡片的说明，确认后生效/.test(row.why)), JSON.stringify(asPrimary.plan.dispatch));
  assert.ok(!asPrimary.plan.dispatch.slice(1).some((row) => /派发技能包还没装/.test(row.why)), 'Gemini 不装技能包');
  // 本地 MCP 入口：只给用户审阅的启动方式（主 Agent 身份固定在 --primary），注册状态如实为「未验证」，看板不读也不改 Gemini 的配置
  const mcp = asPrimary.mcp;
  assert.equal(mcp.name, 'agent-board');
  assert.deepEqual(mcp.tools, [...TOOL_NAMES], '与 agent-board-mcp.mjs 实际暴露的工具一致');
  assert.deepEqual(mcp.command, asPrimary.node.path);
  assert.deepEqual(mcp.args, [mcp.file, '--primary', 'gemini']);
  assert.equal(mcp.primary, 'gemini');
  assert.ok(fs.existsSync(mcp.file) && mcp.file.endsWith('agent-board-mcp.mjs'), '启动参数指向仓库里真实存在的入口文件');
  assert.deepEqual([mcp.registration.geminiDesktop, mcp.registration.agyMcp], ['unverified', 'antigravity-cli']);
  assert.match(mcp.registration.detail, /agy mcp add.*Antigravity CLI.*不能据此宣称已注册到 Gemini 桌面/s);
  assert.match(mcp.registration.quota, /不等于任务用的是 Gemini 桌面端的额度.*未验证/);
  // 主 Agent 是别的端时：--primary 跟着当前主 Agent（或推荐）走；还没选主 Agent 也没有推荐时不带 --primary
  assert.deepEqual(info.mcp.args, [info.mcp.file, '--primary', 'antigravity']);
  assert.equal(info.mcp.primary, 'antigravity');

  // 推荐：Gemini 与 Codex 都装了——Gemini 能派给 Codex，原因里写明走 MCP、注册状态需确认
  const duoHome = tempDir('agent-board-wizard-');
  const duo = build({ home: duoHome });
  installGeminiBundle(duo.apps);
  installCodexBundle(duo.apps);
  // 两端得分相同（都能派、各有一个对象、都有桌面应用）：Codex 排在前面。Gemini 用过（日志目录里有文件）才排在它前面
  assert.equal(duo.wizard.recommendPrimary(duo.wizard.scanAgents({ skills: skillsMissing })).key, 'codex');
  writeFile(path.join(duo.paths.geminiLogDir, 'diagnostic.log'), 'x');
  const recommended = duo.wizard.recommendPrimary(duo.wizard.scanAgents({ skills: skillsMissing }));
  assert.equal(recommended.key, 'gemini');
  assert.deepEqual(recommended.reasons, ['Gemini 通过本地 MCP 工具派发（注册未验证：Gemini 桌面端能否注册本地 MCP 没有可靠依据，见「5. Agent 接入」里 Gemini 卡片的说明）；注册后可以把任务直接派给 Codex 的命令行', '这台机器上用过（有历史会话）', '已安装桌面应用']);

  // 用过 Gemini（数据目录在）但找不到 Gemini.app 里的 agy：不能被派发，提示里写明入口与指定的环境变量
  const missingHome = tempDir('agent-board-wizard-');
  const missing = build({ home: missingHome, primaryAgent: 'antigravity' });
  installAntigravity(missing.paths);
  installCodexHistory(missing.paths);
  installZcodeHistory(missing.paths);
  const geminiRow = missing.wizard.scanAgents({ skills: skillsReady }).find((agent) => agent.key === 'gemini');
  assert.deepEqual([geminiRow.installed, geminiRow.usedBefore, geminiRow.canReceiveDispatch], [false, false, false], '什么都没留下：算没装');
  fs.mkdirSync(path.join(missingHome, 'Library', 'Application Support', 'com.google.GeminiMacOS'), { recursive: true });
  const missingInfo = missing.wizard.inspect({ skills: skillsReady });
  const missingRow = missingInfo.agents.find((agent) => agent.key === 'gemini');
  assert.deepEqual([missingRow.installed, missingRow.canReceiveDispatch], [true, false], '数据目录在就算装过');
  assert.deepEqual(missingRow.cli, { path: null, source: null, ready: false });
  assert.deepEqual(missingInfo.cliHints.gemini, missingInfo.agentOptions.find((option) => option.key === 'gemini').cliHelp);
  assert.match(missingInfo.cliHints.gemini, /Contents\/Helpers\/agy/);
  assert.match(missingInfo.cliHints.gemini, /AGENT_BOARD_GEMINI_APP/);
  assert.equal(missingInfo.agentOptions.find((option) => option.key === 'gemini').disabledReason, '当前主 Agent 派不出去');
});

test('向导：没有可派发的对象时，下拉锁定的原因写的是「没有可派发的对象」，不再一律写成「主 Agent 无派发技能」', () => {
  const home = tempDir('agent-board-wizard-');
  const { wizard, paths } = build({ home, primaryAgent: 'antigravity' });
  installAntigravity(paths);
  const info = wizard.inspect({ skills: skillsReady });
  assert.deepEqual([info.dispatchBlocked?.kind, /没有可派发的对象/.test(info.dispatchBlocked?.text ?? ''), /「1\. 环境扫描」/.test(info.dispatchBlocked?.text ?? '')], ['no-targets', true, true], '原因写的是「没有可派发的对象」，并指向环境扫描里的办法');
  assert.deepEqual(info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason]), [
    ['antigravity', false, '没有可派发的对象，主 Agent 自己执行'],
    ['codex', false, '未安装'],
    ['zcode', false, '未安装'],
    ['gemini', false, '未安装'],
  ]);
  assert.match(info.plan.dispatch[1].why, /没有可派发的对象，主 Agent 自己执行/);
});

test('向导：四步结构——orchestrate 不能换执行 Agent 但可选模型，其余三步可调配；agentOptions 标出可选项与效果说明', () => {
  const home = tempDir('agent-board-wizard-');
  const registry = [
    { agent: 'zcode', id: 'glm-x-fast', provider: 'zhipu', effort: 'low', calls: 30, outputTokens: 60_000, durationSamples: 10, avgDurationMs: 10_000, lastAtMs: DAY + 5_000 },
    { agent: 'zcode', id: 'glm-x-think', provider: 'zhipu', effort: 'high', calls: 25, outputTokens: 20_000, durationSamples: 1, avgDurationMs: 40_000, lastAtMs: DAY + 4_000 },
    { agent: 'codex', id: 'gpt-x', provider: 'openai', effort: null, calls: 2, outputTokens: 900, durationSamples: 2, avgDurationMs: 3_000, lastAtMs: DAY + 6_000 },
  ];
  const { wizard, paths, apps } = build({ home, registry, catalog: fakeCatalog, primaryAgent: 'antigravity' });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  const info = wizard.inspect({ skills: skillsReady });
  assert.deepEqual(info.plan.dispatch.map((row) => [row.id, row.editable, row.canChangeAgent, row.customized]), [
    ['orchestrate', true, false, false],
    ['implement', true, true, false],
    ['debug', true, true, false],
    ['review', true, true, false],
  ]);
  const rows = Object.fromEntries(info.plan.dispatch.map((row) => [row.id, row]));
  // 默认推荐给recommended（谁执行、用什么模型、依据）；效果说明按端如实写
  assert.deepEqual([rows.implement.recommended.agentKey, rows.implement.recommended.model, rows.implement.agentKey, rows.implement.model], ['zcode', 'glm-x-fast', 'zcode', 'glm-x-fast']);
  assert.deepEqual(Object.keys(rows.implement.recommended), ['agentKey', 'agent', 'model', 'effort', 'why']);
  // ZCode 作为执行端时脚本会按路由给会话指定模型（走 ZCode 自带的应用协议），不再是只能参考
  assert.match(rows.implement.effect, /按这里的模型与推理强度给被派发的 ZCode 会话指定/);
  assert.match(rows.review.effect, /-m <模型>/);
  assert.match(rows.implement.recommended.why, /命令行可用/);
  // 各端都可被选作执行 Agent（主 Agent 自己 + 两个命令行目标）
  assert.deepEqual(info.agentOptions.map((option) => [option.key, option.isPrimary, option.selectable, option.disabledReason]), [
    ['antigravity', true, true, null],
    ['codex', false, true, null],
    ['zcode', false, true, null],
    ['gemini', false, false, '未安装'],
  ]);
});

test('向导：保存了 dispatchPlan 时按任务套用并标记 customized；目标在当前主 Agent 下不可用时安全回退', () => {
  const home = tempDir('agent-board-wizard-');
  const registry = [
    { agent: 'zcode', id: 'glm-x-fast', provider: 'zhipu', effort: 'low', calls: 30, outputTokens: 60_000, durationSamples: 10, avgDurationMs: 10_000, lastAtMs: DAY + 5_000 },
    { agent: 'codex', id: 'gpt-x', provider: 'openai', effort: null, calls: 2, outputTokens: 900, durationSamples: 2, avgDurationMs: 3_000, lastAtMs: DAY + 6_000 },
  ];
  const saved = {
    implement: { agent: 'zcode', model: 'glm-x-think', effort: '' },
    debug: { agent: 'antigravity', model: 'gemini-4-hydrogen-high', effort: '' },
    review: { agent: 'codex', model: 'gpt-x', effort: 'high' },
  };
  const { wizard, paths, apps } = build({ home, registry, catalog: fakeCatalog, primaryAgent: 'antigravity', dispatchPlan: () => saved });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  const { plan, dispatchPlan } = wizard.inspect({ skills: skillsReady });
  assert.deepEqual(dispatchPlan, saved);
  const rows = Object.fromEntries(plan.dispatch.map((row) => [row.id, row]));
  // implement 调配给 ZCode 并换模型；debug 调配给主 Agent 自己执行（合法）；review 调配给 Codex 且带推理强度
  assert.deepEqual([rows.implement.agentKey, rows.implement.model, rows.implement.effort, rows.implement.customized], ['zcode', 'glm-x-think', null, true]);
  assert.deepEqual([rows.debug.agentKey, rows.debug.model, rows.debug.effort, rows.debug.customized], ['antigravity', 'gemini-4-hydrogen-high', null, true]);
  assert.deepEqual([rows.review.agentKey, rows.review.model, rows.review.effort, rows.review.customized], ['codex', 'gpt-x', 'high', true]);
  assert.match(rows.implement.why, /已按你保存的分工配置执行：这一步派给 ZCode、用 glm-x-think/);
  assert.match(rows.review.why, /推理强度 high/);
  // recommended 不受调配影响：仍是默认推荐
  assert.deepEqual([rows.implement.recommended.agentKey, rows.implement.recommended.model], ['zcode', 'glm-x-fast']);
  assert.ok(plan.notes.some((line) => /已经保存了分工配置/.test(line)));

  // 主 Agent 切成 Codex：它只能派给 ZCode（Antigravity 没有命令行，不能被派发）。派给 ZCode 的调配照常生效，
  // 派给主 Agent 自己的调配在新主 Agent 下仍合法，派给 Antigravity 的（现在既不是主 Agent 也不是可派发的对象）安全回退
  const switched = build({ home, registry, catalog: fakeCatalog, primaryAgent: 'codex', dispatchPlan: () => saved }).wizard.inspect({ skills: skillsReady });
  const swRows = Object.fromEntries(switched.plan.dispatch.map((row) => [row.id, row]));
  assert.deepEqual([swRows.implement.agentKey, swRows.implement.model, swRows.implement.customized], ['zcode', 'glm-x-think', true]);
  assert.deepEqual([swRows.review.agentKey, swRows.review.customized], ['codex', true]);
  assert.deepEqual([swRows.debug.agentKey, swRows.debug.customized], ['zcode', false]);
  assert.match(swRows.debug.why, /已保存的调配（这一步给 Antigravity）当前不可用：Antigravity 的命令行现在不可用，先按默认推荐执行/);
  assert.deepEqual(switched.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason]), [
    ['antigravity', false, '没有命令行，不能被派发'],
    ['codex', true, null],
    ['zcode', true, null],
    ['gemini', false, '未安装'],
  ]);
  assert.equal(switched.dispatchBlocked, null);

  // 主 Agent 是 Antigravity 但 ZCode 没装（命令行不可用）：回退并写明该端命令行不可用（换个干净 home，避免上面装过的 ZCode 还在）
  const goneHome = tempDir('agent-board-wizard-');
  const gone = build({ home: goneHome, registry, catalog: fakeCatalog, primaryAgent: 'antigravity', dispatchPlan: () => saved });
  installAntigravity(gone.paths);
  installCodexBundle(gone.apps);
  const goneRows = Object.fromEntries(gone.wizard.inspect({ skills: skillsReady }).plan.dispatch.map((row) => [row.id, row]));
  assert.deepEqual([goneRows.implement.agentKey, goneRows.implement.customized], ['codex', false]);
  assert.match(goneRows.implement.why, /已保存的调配（这一步给 ZCode）当前不可用：ZCode 的命令行现在不可用，先按默认推荐执行/);
});

test('向导：不能换执行 Agent 的原因分开写——主 Agent 本身没有派发技能 / 没有可派发的对象 / 某个目标命令行不可用；找不到命令行时给出办法', () => {
  const optionsOf = (info) => info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason, option.cliHelp]);
  const optionsBrief = (info) => info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason, Boolean(option.cliHelp)]);

  // ① 主 Agent 是 ZCode：三端都能当派发方，它可以把任务派给 Codex；Antigravity 没有命令行，不能被派发
  const skilled = build({ home: tempDir('agent-board-wizard-'), primaryAgent: 'zcode' });
  installAntigravity(skilled.paths);
  installCodexBundle(skilled.apps);
  installZcodeBundle(skilled.apps);
  let info = skilled.wizard.inspect({ skills: skillsReady });
  assert.deepEqual(optionsOf(info), [
    ['antigravity', false, '没有命令行，不能被派发', null],
    ['codex', true, null, null],
    ['zcode', true, null, null],
    ['gemini', false, '未安装', null],
  ]);
  assert.equal(info.dispatchBlocked, null, '能派发时没有整段的说明');
  assert.deepEqual(info.cliHints, {}, '命令行都找得到时不给提示');

  // ①b 主 Agent 自己没有派发能力（这一端没有安装）：原因写明，并提示换成能派发的那一端
  const gone = build({ home: tempDir('agent-board-wizard-'), primaryAgent: 'codex' });
  installAntigravity(gone.paths);
  installZcodeBundle(gone.apps);
  info = gone.wizard.inspect({ skills: skillsReady });
  assert.deepEqual([info.dispatchBlocked.kind, info.dispatchBlocked.text], ['no-skill', '当前主 Agent Codex 本身没有派发技能，任务由它自己执行；仍可调配它用的模型；把主 Agent 换成 Antigravity 就能把任务派出去']);
  assert.deepEqual(optionsBrief(info), [
    ['antigravity', false, '当前主 Agent Codex 本身没有派发技能，派不出去', false],
    ['codex', false, '未安装', false],
    ['zcode', false, '当前主 Agent Codex 本身没有派发技能，派不出去', false],
    ['gemini', false, '未安装', false],
  ]);

  // ② 主 Agent 是 Antigravity（支持派发），但其它端装过却找不到命令行：没有可派发的对象，并写明怎么让命令行能被找到
  const bare = build({ home: tempDir('agent-board-wizard-'), primaryAgent: 'antigravity' });
  installAntigravity(bare.paths);
  installCodexHistory(bare.paths);
  installZcodeHistory(bare.paths);
  info = bare.wizard.inspect({ skills: skillsReady });
  assert.deepEqual(optionsBrief(info), [
    ['antigravity', false, '没有可派发的对象，主 Agent 自己执行', false],
    ['codex', false, '当前主 Agent 派不出去', true],
    ['zcode', false, '当前主 Agent 派不出去', true],
    ['gemini', false, '未安装', false],
  ]);
  assert.deepEqual([info.dispatchBlocked.kind, info.dispatchBlocked.text], ['no-targets', 'Antigravity 支持派发，但本机没有可派发的对象（其它 Agent 未安装或命令行不可用），任务由它自己执行；仍可调配它用的模型；让命令行能被找到的办法见「1. 环境扫描」各端卡片下方的提示']);
  assert.deepEqual(Object.keys(info.cliHints), ['codex', 'zcode'], '没装的端不给「找不到命令行」的提示');
  assert.match(info.cliHints.codex, /CODEX_BIN/);
  assert.match(info.cliHints.zcode, /AGENT_BOARD_ZCODE_APP/);
  assert.match(info.plan.dispatch[1].why, /没有可派发的对象，主 Agent 自己执行/);

  // ③ 主 Agent 能派发，Codex 的命令行可用、ZCode 的不可用：只有 ZCode 不可选，原因是它自己的命令行
  const partial = build({ home: tempDir('agent-board-wizard-'), primaryAgent: 'antigravity' });
  installAntigravity(partial.paths);
  installCodexBundle(partial.apps);
  installZcodeHistory(partial.paths);
  info = partial.wizard.inspect({ skills: skillsReady });
  assert.deepEqual(optionsOf(info), [
    ['antigravity', true, null, null],
    ['codex', true, null, null],
    ['zcode', false, '命令行不可用', '让看板找到 ZCode 命令行：安装 ZCode 桌面版（/Applications 或 ~/Applications 下的 ZCode.app），或把环境变量 AGENT_BOARD_ZCODE_APP 设成 ZCode.app 的路径；设置后重启看板'],
    ['gemini', false, '未安装', null],
  ]);
  assert.equal(info.dispatchBlocked, null, '能派发时没有整段的说明');
  assert.deepEqual(info.cliHints, { zcode: info.agentOptions[2].cliHelp });
});

test('向导（Windows）：ZCode 的入口在安装根目录下、Codex 认 PATH 上的 .cmd；找不到时按 Windows 的查找规则提示', () => {
  const local = path.join(tempDir('agent-board-wizard-'), 'Local');
  // PATH 上的 codex.cmd 与 %LOCALAPPDATA%\Programs\ZCode 下的入口：两端都可被派发
  const win = build({ home: tempDir('agent-board-wizard-'), platform: 'win32', primaryAgent: 'antigravity', env: { PATH: path.join(local, 'bin'), LOCALAPPDATA: local } });
  installAntigravity(win.paths);
  writeFile(path.join(local, 'bin', 'codex.cmd'), '@echo off\n');
  writeFile(path.join(local, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'), '// stub\n');
  let info = win.wizard.inspect({ skills: skillsReady });
  assert.deepEqual(info.agents.filter((agent) => agent.cli?.ready).map((agent) => [agent.key, agent.canReceiveDispatch, agent.cli.source]), [['codex', true, 'path'], ['zcode', true, 'bundle']]);
  assert.deepEqual(info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason]), [['antigravity', true, null], ['codex', true, null], ['zcode', true, null], ['gemini', false, '未安装']]);
  assert.equal(info.dispatchBlocked, null);

  // 都找不到（换一个空的 LOCALAPPDATA，上面装的 ZCode 不在里面）：原因是「没有可派发的对象」
  const emptyLocal = path.join(tempDir('agent-board-wizard-'), 'Local');
  const empty = build({ home: tempDir('agent-board-wizard-'), platform: 'win32', primaryAgent: 'antigravity', env: { PATH: path.join(emptyLocal, 'no-bin'), LOCALAPPDATA: emptyLocal } });
  installAntigravity(empty.paths);
  installCodexHistory(empty.paths);
  installZcodeHistory(empty.paths);
  info = empty.wizard.inspect({ skills: skillsReady });
  assert.deepEqual(info.agentOptions.map((option) => [option.key, option.selectable, option.disabledReason, Boolean(option.cliHelp)]), [
    ['antigravity', false, '没有可派发的对象，主 Agent 自己执行', false],
    ['codex', false, '当前主 Agent 派不出去', true],
    ['zcode', false, '当前主 Agent 派不出去', true],
    ['gemini', false, '未安装', false],
  ]);
  assert.equal(info.dispatchBlocked.kind, 'no-targets');
  assert.match(info.cliHints.codex, /%APPDATA%\\npm/);
  assert.match(info.cliHints.codex, /%LOCALAPPDATA%\\Microsoft\\WinGet\\Links/);
  assert.match(info.cliHints.zcode, /%LOCALAPPDATA%\\Programs\\ZCode/);
});

test('向导：第 1 步（理解需求与统筹）不能换执行 Agent，但已保存的模型与推理强度生效；换了主 Agent 后那一项不再适用', () => {
  const registry = [
    { agent: 'zcode', id: 'glm-x-fast', provider: 'zhipu', effort: 'low', calls: 30, outputTokens: 60_000, durationSamples: 10, avgDurationMs: 10_000, lastAtMs: DAY + 5_000 },
    { agent: 'codex', id: 'gpt-x', provider: 'openai', effort: null, calls: 2, outputTokens: 900, durationSamples: 2, avgDurationMs: 3_000, lastAtMs: DAY + 6_000 },
  ];
  const saved = { orchestrate: { agent: 'antigravity', model: 'claude-opus-5-5-max', effort: '' } };
  const home = tempDir('agent-board-wizard-');
  const { wizard, paths, apps } = build({ home, registry, catalog: fakeCatalog, primaryAgent: 'antigravity', dispatchPlan: () => saved });
  installAntigravity(paths);
  installCodexBundle(apps);
  installZcodeBundle(apps);
  const info = wizard.inspect({ skills: skillsReady });
  const row = info.plan.dispatch[0];
  assert.deepEqual([row.id, row.agentKey, row.model, row.effort, row.customized, row.editable, row.canChangeAgent], ['orchestrate', 'antigravity', 'claude-opus-5-5-max', null, true, true, false]);
  assert.match(row.why, /已按你保存的分工配置：理解需求与统筹这一步由 Antigravity 自己做、用 claude-opus-5-5-max/);
  // 默认推荐与生效说明：这一步不派发，是主 Agent 自己做，模型只能在它自己的界面里切换
  assert.deepEqual([row.recommended.model, row.recommended.agentKey, /Antigravity 的界面里切换/.test(row.effect), /派发脚本/.test(row.effect)], ['gemini-4-hydrogen-high', 'antigravity', true, false]);
  assert.ok(info.plan.notes.some((line) => /已经保存了分工配置（理解需求与统筹）/.test(line)), JSON.stringify(info.plan.notes));
  // 换了主 Agent：这一项不再适用，按默认推荐显示并写明原因
  const switched = build({ home, registry, catalog: fakeCatalog, primaryAgent: 'codex', dispatchPlan: () => saved }).wizard.inspect({ skills: skillsReady }).plan.dispatch[0];
  // 默认推荐按 Codex 近期用得最多的模型给（登记簿里的 gpt-x）
  assert.deepEqual([switched.agentKey, switched.model, switched.effort, switched.customized], ['codex', 'gpt-x', null, false]);
  assert.match(switched.why, /已保存的调配（这一步给 Antigravity）当前不可用：这一步固定由当前主 Agent Codex 自己做，先按默认推荐执行/);
  assert.match(switched.effect, /Codex 的模型要在它自己的界面里选/);
});

test('向导：effectivePlan 给出当前主 Agent 下四步的实际分工（与面板一致、含默认推荐、不含说明文字与路径），没选主 Agent 时为 null', () => {
  const home = tempDir('agent-board-wizard-');
  const saved = { review: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' } };
  const { wizard, paths, apps } = build({ home, primaryAgent: 'codex', dispatchPlan: () => saved });
  installCodexBundle(apps);
  installCodexHistory(paths);
  installZcodeBundle(apps);
  installZcodeHistory(paths);
  const plan = wizard.effectivePlan();
  assert.deepEqual(Object.keys(plan), ['orchestrate', 'implement', 'debug', 'review']);
  // 与「3. 模型与分工」面板上的每一行一致：谁执行、模型、推理强度、是不是手动调配的
  const rows = Object.fromEntries(wizard.inspect({ skills: skillsReady }).plan.dispatch.map((row) => [row.id, row]));
  for (const [id, row] of Object.entries(plan)) {
    assert.deepEqual([row.agent, row.model, row.effort, row.customized], [rows[id].agentKey, rows[id].model ?? null, rows[id].effort ?? null, Boolean(rows[id].customized)], id);
  }
  // 主 Agent 是 Codex：排查与实现派给 ZCode（默认推荐），评审按保存的配置留给 Codex 自己
  assert.deepEqual([plan.orchestrate.agent, plan.implement.agent, plan.debug.agent, plan.review.agent], ['codex', 'zcode', 'zcode', 'codex']);
  assert.deepEqual([plan.implement.customized, plan.debug.customized, plan.review.customized], [false, false, true]);
  for (const row of Object.values(plan)) assert.deepEqual(Object.keys(row), ['agent', 'model', 'effort', 'customized']);
  assert.equal(JSON.stringify(plan).includes(home), false, '只含路由，不含任何路径');
  // 没选主 Agent：没有「实际分工」可言
  assert.equal(build({ home, paths, apps }).wizard.effectivePlan(), null);
});
