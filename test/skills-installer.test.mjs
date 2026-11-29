import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSkillsInstaller, dispatchPreferenceJson } from '../skills-installer.mjs';
import { createMemoryConfig } from '../memory-config.mjs';

const PREF_REL = Object.freeze({
  codex: 'skills/delegate-to-codex/scripts/dispatch-models.json',
  zcode: 'skills/delegate-to-zcode/scripts/dispatch-models.json',
});
const hasCommand = (name) => spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0;

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-skills-'));
}

test('skills-installer: 沙箱目录下检测、全新安装、幂等跳过与覆盖备份', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home });

    const before = installer.inspect(memoryDir);
    assert.equal(before.manifestStatus, 'missing');
    assert.equal(before.items.length, 4);
    assert.ok(before.items.every((item) => item.status === 'missing'));

    const created = installer.install({
      items: ['shared-memory-rule', 'sync-memory', 'delegate-to-codex', 'delegate-to-zcode'],
      overwrite: false,
      memoryDir,
    });
    assert.ok(created.some((r) => r.outcome === 'created'));

    const after = installer.inspect(memoryDir);
    assert.equal(after.manifestStatus, 'up-to-date');
    assert.ok(after.items.every((item) => item.status === 'up-to-date'));

    const zcodeScript = path.join(installer.pluginDir(), 'skills/delegate-to-zcode/scripts/zcode-dispatch.sh');
    const mode = fs.statSync(zcodeScript).mode & 0o777;
    assert.equal(mode & 0o111, 0o111);

    // 模拟用户自定义修改
    const syncSkill = path.join(installer.pluginDir(), 'skills/sync-memory/SKILL.md');
    fs.writeFileSync(syncSkill, 'custom content\n', 'utf8');
    const customInspect = installer.inspect(memoryDir);
    assert.equal(customInspect.items.find((i) => i.id === 'sync-memory')?.status, 'custom');

    // 不勾选覆盖时应跳过自定义文件
    const skipped = installer.install({ items: ['sync-memory'], overwrite: false, memoryDir });
    assert.equal(skipped.find((r) => r.item === 'sync-memory')?.outcome, 'skipped');
    assert.equal(fs.readFileSync(syncSkill, 'utf8'), 'custom content\n');

    // 勾选覆盖时应生成 .bak 并恢复模板
    const updated = installer.install({ items: ['sync-memory'], overwrite: true, memoryDir });
    assert.equal(updated.find((r) => r.item === 'sync-memory')?.outcome, 'updated');
    assert.equal(fs.readFileSync(`${syncSkill}.bak`, 'utf8'), 'custom content\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('memory-config: 集成 install-skills 与符号链接防御', () => {
  const home = makeTempHome();
  try {
    const boardDir = path.join(home, 'board');
    fs.mkdirSync(boardDir, { recursive: true });
    const cfg = createMemoryConfig({ home, boardDir });
    const info = cfg.inspect();
    assert.ok(info.skills);
    assert.equal(info.skills.items.length, 4);

    assert.throws(() => cfg.apply({ action: 'install-skills', items: ['unknown-skill'] }), /未知的技能包/);

    // 符号链接防御
    const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const outside = path.join(home, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(pluginsDir, 'shared-memory'));
    assert.throws(() => cfg.apply({ action: 'install-skills', items: ['sync-memory'] }), /符号链接/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 派发偏好镜像进对应的派发技能包——文件里只有模型名，不是看板写的同名文件不覆盖', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    let preference = { codex: ['gpt-6.1-sol', 'gpt-5.6-sol'], zcode: ['glm-5.4'] };
    const installer = createSkillsInstaller({ home, dispatchModels: () => preference });
    const prefFile = (agent) => path.join(installer.pluginDir(), PREF_REL[agent]);
    const prefInfo = (who, id) => who.inspect(memoryDir).items.find((item) => item.id === id).preferenceFile;

    // 技能包没装：不写
    assert.deepEqual(installer.inspect(memoryDir).items.map((item) => item.preferenceFile), [
      null, null,
      { agent: 'codex', rel: PREF_REL.codex, path: prefFile('codex'), exists: false, owned: false, used: false },
      { agent: 'zcode', rel: PREF_REL.zcode, path: prefFile('zcode'), exists: false, owned: false, used: false },
    ]);
    assert.equal(installer.writeDispatchPreference('codex', memoryDir), null);
    assert.equal(fs.existsSync(prefFile('codex')), false);

    // 安装时镜像进去
    const results = installer.install({ items: ['delegate-to-codex', 'delegate-to-zcode'], memoryDir });
    assert.deepEqual(results.filter((row) => row.rel).map((row) => [row.item, row.outcome, row.rel]), [
      ['delegate-to-codex', 'created', PREF_REL.codex],
      ['delegate-to-zcode', 'created', PREF_REL.zcode],
    ]);
    assert.equal(fs.readFileSync(prefFile('codex'), 'utf8'), dispatchPreferenceJson('codex', ['gpt-6.1-sol', 'gpt-5.6-sol']));
    assert.equal(fs.statSync(prefFile('codex')).mode & 0o777, 0o644);
    assert.deepEqual([prefInfo(installer, 'delegate-to-codex'), prefInfo(installer, 'delegate-to-zcode')].map((file) => [file.exists, file.owned, file.used]), [[true, true, true], [true, true, true]]);

    // 偏好变了 → 更新；没变 → 不写；清空 → 文件里变成空清单（不删文件）；一直没有偏好也没有文件 → 不凭空建
    preference = { codex: ['gpt-6.1-sol'] };
    assert.deepEqual([installer.writeDispatchPreference('codex', memoryDir).outcome, installer.writeDispatchPreference('codex', memoryDir).outcome], ['updated', 'unchanged']);
    assert.deepEqual(JSON.parse(fs.readFileSync(prefFile('codex'), 'utf8')).models, ['gpt-6.1-sol']);
    assert.equal(installer.writeDispatchPreference('zcode', memoryDir).outcome, 'updated');
    assert.deepEqual(JSON.parse(fs.readFileSync(prefFile('zcode'), 'utf8')).models, []);
    preference = {};
    assert.equal(installer.writeDispatchPreference('zcode', memoryDir).outcome, 'unchanged');
    fs.rmSync(prefFile('zcode'));
    assert.equal(installer.writeDispatchPreference('zcode', memoryDir), null);

    // 不是看板写的同名文件：不覆盖
    fs.writeFileSync(prefFile('codex'), '{"models": ["mine"]}\n');
    assert.deepEqual([prefInfo(installer, 'delegate-to-codex').exists, prefInfo(installer, 'delegate-to-codex').owned], [true, false]);
    preference = { codex: ['gpt-x'] };
    const skipped = installer.writeDispatchPreference('codex', memoryDir);
    assert.deepEqual([skipped.outcome, skipped.message, fs.readFileSync(prefFile('codex'), 'utf8')], ['skipped', '已有同名文件不是看板维护的，未覆盖', '{"models": ["mine"]}\n']);

    // 已安装的是旧版派发脚本（不读偏好文件）：照写，但说明要重装才生效；不勾选覆盖的重装不写，勾选后恢复模板并写
    fs.rmSync(prefFile('codex'));
    const script = path.join(installer.pluginDir(), 'skills/delegate-to-codex/scripts/codex-dispatch.sh');
    fs.writeFileSync(script, '#!/usr/bin/env bash\necho old\n');
    assert.equal(prefInfo(installer, 'delegate-to-codex').used, false);
    const stale = installer.writeDispatchPreference('codex', memoryDir);
    assert.deepEqual([stale.outcome, stale.rel], ['created', PREF_REL.codex]);
    assert.match(stale.message, /已安装的派发技能包是旧版，不会读取它，重新安装（勾选覆盖）后才生效/);
    assert.equal(installer.install({ items: ['delegate-to-codex'], memoryDir }).some((row) => row.rel), false);
    preference = { codex: ['gpt-x', 'gpt-y'] };
    const reinstall = installer.install({ items: ['delegate-to-codex'], overwrite: true, memoryDir });
    assert.deepEqual(reinstall.filter((row) => row.rel).map((row) => [row.outcome, row.message]), [['updated', '已更新派发技能包里的偏好文件']]);
    assert.equal(fs.readFileSync(`${script}.bak`, 'utf8'), '#!/usr/bin/env bash\necho old\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(prefFile('codex'), 'utf8')).models, ['gpt-x', 'gpt-y']);
    assert.equal(prefInfo(installer, 'delegate-to-codex').used, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 生成的派发脚本按偏好文件设默认模型（沙箱里用只回显参数的假 codex 验证，不启动真的 Agent）', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home, dispatchModels: () => ({ codex: ['gpt-6.1-sol', 'gpt-5.6-sol'] }) });
    installer.install({ items: ['delegate-to-codex'], memoryDir });
    const script = path.join(installer.pluginDir(), 'skills/delegate-to-codex/scripts/codex-dispatch.sh');
    const syntax = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
    assert.deepEqual([syntax.status, syntax.stderr], [0, ''], '脚本语法正确');

    const stub = path.join(home, 'fake-codex.sh');
    fs.writeFileSync(stub, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n');
    fs.chmodSync(stub, 0o755);
    const run = (args, extraEnv = {}) => {
      const res = spawnSync('bash', [script, ...args], { cwd: home, encoding: 'utf8', env: { ...process.env, CODEX_BIN: stub, ...extraEnv } });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.split('\n').filter(Boolean);
    };
    const modelOf = (args) => {
      const at = args.indexOf('-m');
      return at < 0 ? null : args[at + 1];
    };

    assert.equal(modelOf(run(['exec', 'hello'])), 'gpt-6.1-sol', '不加 --model：用偏好里的第一个');
    assert.equal(modelOf(run(['exec', '--model', 'gpt-other', 'hello'])), 'gpt-other', '--model 临时换模型');
    assert.equal(modelOf(run(['exec', 'hello'], { CODEX_DISPATCH_MODEL: 'env-model' })), 'env-model', '环境变量也可以临时换');
    assert.equal(modelOf(run(['resume', '--last', 'hello'])), 'gpt-6.1-sol', '续跑旧会话同样生效');

    // 偏好文件坏了、清单为空、文件不存在：都不传 -m，用 Codex 自己的默认模型
    const pref = path.join(installer.pluginDir(), PREF_REL.codex);
    fs.writeFileSync(pref, '{ not json');
    assert.equal(modelOf(run(['exec', 'hello'])), null);
    fs.writeFileSync(pref, dispatchPreferenceJson('codex', []));
    assert.equal(modelOf(run(['exec', 'hello'])), null);
    fs.rmSync(pref);
    assert.equal(modelOf(run(['exec', 'hello'])), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 插件根的 dispatch-plan.json 镜像——装包后写入、属主保护、内容最新不写、安装时同步', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    let primary = null;
    let plan = {};
    const installer = createSkillsInstaller({ home, primaryAgent: () => primary, dispatchPlan: () => plan });
    const planFile = path.join(installer.pluginDir(), 'dispatch-plan.json');
    const note = '由 Agent Board「记忆配置 → 3. 模型与分工」维护，请不要手工修改；tasks 只含调配过的任务（null = 按默认推荐），model / effort 为空串表示不指定、沿用该端默认';

    // 一个包都没装：不写
    assert.equal(installer.writeDispatchPlan(memoryDir), null);
    assert.equal(fs.existsSync(planFile), false);
    // 装了技能包但既没选主 Agent 也没调配：安装时不凭空建
    installer.install({ items: ['shared-memory-rule', 'sync-memory', 'delegate-to-codex', 'delegate-to-zcode'], memoryDir });
    assert.equal(fs.existsSync(planFile), false);
    // 选了主 Agent：写入（只有 primaryAgent 与 tasks 路由元信息，绝无凭据）
    primary = 'antigravity';
    assert.deepEqual(installer.writeDispatchPlan(memoryDir), { file: planFile, rel: 'dispatch-plan.json', outcome: 'created', message: '已把分工路由写进插件目录' });
    assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')), { maintainedBy: 'agent-board', primaryAgent: 'antigravity', tasks: { implement: null, debug: null, review: null }, note });
    // 变了更新、没变不写、清空后 tasks 全为 null（文件不删）
    plan = { implement: { agent: 'codex', model: 'gpt-x', effort: 'high' } };
    assert.equal(installer.writeDispatchPlan(memoryDir).outcome, 'updated');
    assert.equal(installer.writeDispatchPlan(memoryDir).outcome, 'unchanged');
    plan = {};
    installer.writeDispatchPlan(memoryDir);
    assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')).tasks, { implement: null, debug: null, review: null });
    // 检测状态：在、是看板写的、已安装的技能文件会读它
    assert.deepEqual((() => { const f = installer.inspect(memoryDir).dispatchPlanFile; return [f.rel, f.exists, f.owned, f.used]; })(), ['dispatch-plan.json', true, true, true]);
    // 非看板维护的同名文件：不覆盖
    fs.writeFileSync(planFile, '{"tasks":{"implement":{"agent":"codex"}}}');
    const skipped = installer.writeDispatchPlan(memoryDir);
    assert.deepEqual([skipped.outcome, skipped.message], ['skipped', '已有同名文件不是看板维护的，未覆盖']);
    assert.equal(fs.readFileSync(planFile, 'utf8'), '{"tasks":{"implement":{"agent":"codex"}}}');
    // 安装时同步镜像（路由变了也会带上）
    fs.rmSync(planFile);
    primary = 'codex';
    plan = { debug: { agent: 'zcode', model: 'glm-5.4', effort: '' } };
    const results = installer.install({ items: ['delegate-to-zcode'], memoryDir });
    assert.deepEqual(results.filter((row) => row.item === 'dispatch-plan.json').map((row) => row.outcome), ['created']);
    assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')), { maintainedBy: 'agent-board', primaryAgent: 'codex', tasks: { implement: null, debug: { agent: 'zcode', model: 'glm-5.4', effort: '' }, review: null }, note });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 派发脚本按插件根 dispatch-plan.json 的任务路由取模型与推理强度（--task），命令行 / 环境变量优先', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home, dispatchModels: () => ({ codex: ['gpt-6.1-sol', 'gpt-5.6-sol'] }) });
    installer.install({ items: ['delegate-to-codex'], memoryDir });
    const script = path.join(installer.pluginDir(), 'skills/delegate-to-codex/scripts/codex-dispatch.sh');
    const planFile = path.join(installer.pluginDir(), 'dispatch-plan.json');

    const stub = path.join(home, 'fake-codex.sh');
    fs.writeFileSync(stub, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n');
    fs.chmodSync(stub, 0o755);
    const run = (args, extraEnv = {}) => {
      const res = spawnSync('bash', [script, ...args], { cwd: home, encoding: 'utf8', env: { ...process.env, CODEX_BIN: stub, ...extraEnv } });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.split('\n').filter(Boolean);
    };
    const modelOf = (args) => {
      const at = args.indexOf('-m');
      return at < 0 ? null : args[at + 1];
    };
    const effortOf = (args) => {
      const at = args.findIndex((arg) => arg.startsWith('model_reasoning_effort='));
      return at < 0 ? null : args[at].slice('model_reasoning_effort='.length);
    };

    // 路由：implement 派给 codex（带模型与强度）；debug 派给 zcode（不取）；review 派给 codex（只有强度）
    fs.writeFileSync(planFile, JSON.stringify({
      maintainedBy: 'agent-board',
      primaryAgent: 'antigravity',
      tasks: {
        implement: { agent: 'codex', model: 'gpt-plan', effort: 'high' },
        debug: { agent: 'zcode', model: 'glm-x', effort: '' },
        review: { agent: 'codex', model: '', effort: 'xhigh' },
      },
    }, null, 2));

    assert.deepEqual([modelOf(run(['exec', '--task', 'implement', 'hello'])), effortOf(run(['exec', '--task', 'implement', 'hello']))], ['gpt-plan', 'high'], '--task implement 取路由的模型与推理强度');
    assert.deepEqual([modelOf(run(['exec', '--task', 'review', 'hello'])), effortOf(run(['exec', '--task', 'review', 'hello']))], [null, 'xhigh'], '路由里 model 为空串 = 不指定模型，只带强度');
    assert.deepEqual([modelOf(run(['exec', '--task', 'debug', 'hello'])), effortOf(run(['exec', '--task', 'debug', 'hello']))], ['gpt-6.1-sol', null], '任务派给 zcode 时不取它的路由，回落旧版偏好');
    assert.deepEqual([modelOf(run(['exec', 'hello'])), effortOf(run(['exec', 'hello']))], ['gpt-6.1-sol', null], '不带 --task 只用旧版偏好');
    assert.deepEqual([modelOf(run(['exec', '--task', 'implement', '--model', 'gpt-cli', 'hello'])), effortOf(run(['exec', '--task', 'implement', '--model', 'gpt-cli', 'hello']))], ['gpt-cli', 'high'], '--model 优先于路由（强度仍取路由）');
    assert.equal(effortOf(run(['exec', '--task', 'implement', '--effort', 'low', 'hello'])), 'low', '--effort 优先于路由');
    assert.deepEqual([modelOf(run(['exec', '--task', 'implement', 'hello'], { CODEX_DISPATCH_MODEL: 'env-m' })), effortOf(run(['exec', '--task', 'implement', 'hello'], { CODEX_DISPATCH_EFFORT: 'env-e' }))], ['env-m', 'env-e'], '环境变量优先于路由');
    assert.deepEqual([modelOf(run(['resume', '--last', '--task', 'implement', 'hi'])), effortOf(run(['resume', '--last', '--task', 'implement', 'hi']))], ['gpt-plan', 'high'], 'resume 同样生效');

    // 路由文件坏了 / 不存在：回落旧版偏好，不报错
    fs.writeFileSync(planFile, '{ not json');
    assert.equal(modelOf(run(['exec', '--task', 'implement', 'hello'])), 'gpt-6.1-sol');
    fs.rmSync(planFile);
    assert.equal(modelOf(run(['exec', '--task', 'implement', 'hello'])), 'gpt-6.1-sol');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
