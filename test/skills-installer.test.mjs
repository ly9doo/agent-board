import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createSkillsInstaller, dispatchPreferenceJson, dispatchPlanJson } from '../skills-installer.mjs';
import { createMemoryConfig } from '../memory-config.mjs';
import { FAKE_ZCODE_SERVER, makeZcodeIndex } from './fixtures/zcode-desktop-index.mjs';
import { FAKE_CODEX_SERVER, makeCodexIndex } from './fixtures/codex-desktop-index.mjs';

const hasSqlite = Boolean((await import('node:sqlite').catch(() => null))?.DatabaseSync);
/** 跑真实派发助手的用例按环境里的防循环标记判断调用方：测试进程自己可能是被派发出来的，这里一律去掉。 */
const CLEAN_ENV = { ...process.env };
delete CLEAN_ENV.AGENT_BOARD_DISPATCHED;
delete CLEAN_ENV.AGENT_BOARD_DISPATCH_DEPTH;

const PREF_REL = Object.freeze({
  codex: 'skills/delegate-to-codex/scripts/dispatch-models.json',
  zcode: 'skills/delegate-to-zcode/scripts/dispatch-models.json',
});
/** Codex / ZCode 技能目录（~/.agents/skills）里，包直接在 <包名>/ 下。 */
const AGENTS_PREF_REL = Object.freeze({
  codex: 'delegate-to-codex/scripts/dispatch-models.json',
  zcode: 'delegate-to-zcode/scripts/dispatch-models.json',
});
const PLAN_NOTE = '由 Agent Board「记忆配置 → 3. 模型与分工」维护，请不要手工修改；tasks 只含调配过的任务（null = 按默认推荐），model / effort 为空串表示不指定、沿用该端默认';
const hasCommand = (name) => spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0;

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-skills-'));
}
/** 统一派发入口（native-dispatch-cli.mjs）在仓库里的传递闭包（含它自己）：从相对导入一路追到底，名字升序。 */
function cliClosure() {
  const seen = new Set(['native-dispatch-cli.mjs']);
  const queue = ['native-dispatch-cli.mjs'];
  while (queue.length) {
    const text = fs.readFileSync(new URL(`../${queue.pop()}`, import.meta.url), 'utf8');
    for (const [, name] of text.matchAll(/(?:from\s*|import\s*\(\s*)['"]\.\/([^'"]+)['"]/g)) {
      if (seen.has(name)) continue;
      seen.add(name);
      queue.push(name);
    }
  }
  return [...seen].sort();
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
    assert.ok(fs.existsSync(zcodeScript), 'bash 版脚本在各个平台上都装（Windows 上留给 Git Bash）');
    // Windows 没有可执行位（chmod 不生效）：可执行权限只在类 Unix 上断言
    if (process.platform !== 'win32') {
      const mode = fs.statSync(zcodeScript).mode & 0o777;
      assert.equal(mode & 0o111, 0o111);
    }
    // Windows 专用的 .ps1 派发脚本：只在 Windows 上安装
    assert.equal(fs.existsSync(path.join(installer.pluginDir(), 'skills/delegate-to-codex/scripts/codex-dispatch.ps1')), process.platform === 'win32');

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

test('memory-config: 集成 install-skills 与符号链接防御', (t) => {
  const home = makeTempHome();
  try {
    const boardDir = path.join(home, 'board');
    fs.mkdirSync(boardDir, { recursive: true });
    const cfg = createMemoryConfig({ home, boardDir });
    const info = cfg.inspect();
    assert.ok(info.skills);
    assert.equal(info.skills.items.length, 4);

    assert.throws(() => cfg.apply({ action: 'install-skills', items: ['unknown-skill'] }), /未知的技能包/);

    // 符号链接防御。Windows 上建符号链接需要管理员权限或开发者模式，改用不需要权限的目录联接（junction）：lstat 同样把它认成符号链接
    const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const outside = path.join(home, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    try {
      if (process.platform === 'win32') fs.symlinkSync(outside, path.join(pluginsDir, 'shared-memory'), 'junction');
      else fs.symlinkSync(outside, path.join(pluginsDir, 'shared-memory'));
    } catch (err) {
      // 连目录联接都建不出来（极少见）：构造不出这个场景，跳过并写明原因（上面的断言已经执行过）
      if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip(`Windows 上创建符号链接 / 目录联接失败（${err.code}），本机无法验证符号链接防御`);
        return;
      }
      throw err;
    }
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

    // 技能包没装：不写（两个安装位置都不写）
    assert.deepEqual(installer.inspect(memoryDir).items.map((item) => item.preferenceFile), [
      null, null,
      { agent: 'codex', root: 'plugin', rel: PREF_REL.codex, path: prefFile('codex'), exists: false, owned: false, used: false },
      { agent: 'zcode', root: 'plugin', rel: PREF_REL.zcode, path: prefFile('zcode'), exists: false, owned: false, used: false },
    ]);
    const agentsPrefFile = (agent) => path.join(installer.agentsDir(), AGENTS_PREF_REL[agent]);
    assert.deepEqual(installer.inspect(memoryDir).items.map((item) => item.agentsPreferenceFile), [
      null, null,
      { agent: 'codex', root: 'agents', rel: AGENTS_PREF_REL.codex, path: agentsPrefFile('codex'), exists: false, owned: false, used: false },
      { agent: 'zcode', root: 'agents', rel: AGENTS_PREF_REL.zcode, path: agentsPrefFile('zcode'), exists: false, owned: false, used: false },
    ]);
    assert.equal(installer.writeDispatchPreference('codex', memoryDir), null);
    assert.equal(fs.existsSync(prefFile('codex')), false);

    // 安装时两个安装位置各镜像一份：插件目录里的在 skills/<包名>/scripts/ 下，Codex / ZCode 技能目录里的在 <包名>/scripts/ 下
    const results = installer.install({ items: ['delegate-to-codex', 'delegate-to-zcode'], memoryDir });
    assert.deepEqual(results.filter((row) => row.rel).map((row) => [row.item, row.root, row.outcome, row.rel]), [
      ['delegate-to-codex', 'plugin', 'created', PREF_REL.codex],
      ['delegate-to-codex', 'agents', 'created', AGENTS_PREF_REL.codex],
      ['delegate-to-zcode', 'plugin', 'created', PREF_REL.zcode],
      ['delegate-to-zcode', 'agents', 'created', AGENTS_PREF_REL.zcode],
    ]);
    assert.equal(fs.readFileSync(path.join(installer.agentsDir(), AGENTS_PREF_REL.codex), 'utf8'), dispatchPreferenceJson('codex', ['gpt-6.1-sol', 'gpt-5.6-sol']), '技能目录里的那份偏好文件内容相同');
    assert.equal(fs.readFileSync(prefFile('codex'), 'utf8'), dispatchPreferenceJson('codex', ['gpt-6.1-sol', 'gpt-5.6-sol']));
    // Windows 没有权限位：0o644 只在类 Unix 上断言
    if (process.platform !== 'win32') assert.equal(fs.statSync(prefFile('codex')).mode & 0o777, 0o644);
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
    // 不勾选覆盖的重装：插件目录里是旧脚本，不写偏好；Codex / ZCode 技能目录里是新装的，照常写
    const reinstallNoOverwrite = installer.install({ items: ['delegate-to-codex'], memoryDir });
    assert.equal(reinstallNoOverwrite.some((row) => row.root === 'plugin' && row.rel), false);
    assert.deepEqual(reinstallNoOverwrite.filter((row) => row.rel).map((row) => [row.root, row.outcome]), [['agents', 'updated']]);
    preference = { codex: ['gpt-x', 'gpt-y'] };
    const reinstall = installer.install({ items: ['delegate-to-codex'], overwrite: true, memoryDir });
    assert.deepEqual(reinstall.filter((row) => row.rel).map((row) => [row.root, row.outcome, row.message]), [
      ['plugin', 'updated', '已更新派发技能包里的偏好文件'],
      ['agents', 'updated', '已更新派发技能包里的偏好文件'],
    ]);
    assert.equal(fs.readFileSync(`${script}.bak`, 'utf8'), '#!/usr/bin/env bash\necho old\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(prefFile('codex'), 'utf8')).models, ['gpt-x', 'gpt-y']);
    assert.equal(prefInfo(installer, 'delegate-to-codex').used, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 生成的派发脚本按偏好文件设默认模型（显式 --board-visible 的旧方式；沙箱里用只回显参数的假 codex 验证，不启动真的 Agent）', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'antigravity', dispatchModels: () => ({ codex: ['gpt-6.1-sol', 'gpt-5.6-sol'] }) });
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

    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', 'hello'])), 'gpt-6.1-sol', '不加 --model：用偏好里的第一个');
    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--model', 'gpt-other', 'hello'])), 'gpt-other', '--model 临时换模型');
    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', 'hello'], { CODEX_DISPATCH_MODEL: 'env-model' })), 'env-model', '环境变量也可以临时换');
    assert.equal(modelOf(run(['resume', '--primary', 'antigravity', '--board-visible', '--last', 'hello'])), 'gpt-6.1-sol', '续跑旧会话同样生效');

    // 偏好文件坏了、清单为空、文件不存在：都不传 -m，用 Codex 自己的默认模型
    const pref = path.join(installer.pluginDir(), PREF_REL.codex);
    fs.writeFileSync(pref, '{ not json');
    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', 'hello'])), null);
    fs.writeFileSync(pref, dispatchPreferenceJson('codex', []));
    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', 'hello'])), null);
    fs.rmSync(pref);
    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', 'hello'])), null);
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
    assert.deepEqual(installer.writeDispatchPlan(memoryDir), { root: 'plugin', file: planFile, rel: 'dispatch-plan.json', outcome: 'created', message: '已把分工路由写进插件目录' });
    assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')), { maintainedBy: 'agent-board', primaryAgent: 'antigravity', orchestrate: null, tasks: { implement: null, debug: null, review: null }, note });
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
    assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')), { maintainedBy: 'agent-board', primaryAgent: 'codex', orchestrate: null, tasks: { implement: null, debug: { agent: 'zcode', model: 'glm-5.4', effort: '' }, review: null }, note });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 派发脚本按插件根 dispatch-plan.json 的任务路由取模型与推理强度（--task；显式 --board-visible 的旧方式），命令行 / 环境变量优先', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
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

    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello']))], ['gpt-plan', 'high'], '--task implement 取路由的模型与推理强度');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'review', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'review', 'hello']))], [null, 'xhigh'], '路由里 model 为空串 = 不指定模型，只带强度');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'debug', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'debug', 'hello']))], ['gpt-6.1-sol', null], '任务派给 zcode 时不取它的路由，回落旧版偏好');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', 'hello']))], ['gpt-6.1-sol', null], '不带 --task 只用旧版偏好');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', '--model', 'gpt-cli', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', '--model', 'gpt-cli', 'hello']))], ['gpt-cli', 'high'], '--model 优先于路由（强度仍取路由）');
    assert.equal(effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', '--effort', 'low', 'hello'])), 'low', '--effort 优先于路由');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello'], { CODEX_DISPATCH_MODEL: 'env-m' })), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello'], { CODEX_DISPATCH_EFFORT: 'env-e' }))], ['env-m', 'env-e'], '环境变量优先于路由');
    assert.deepEqual([modelOf(run(['resume', '--primary', 'antigravity', '--board-visible', '--last', '--task', 'implement', 'hi'])), effortOf(run(['resume', '--primary', 'antigravity', '--board-visible', '--last', '--task', 'implement', 'hi']))], ['gpt-plan', 'high'], 'resume 同样生效');

    // 路由文件坏了 / 不存在：显式 --board-visible 的旧方式核对不了入口身份与路由 → 阻断（退出码 6），不启动 codex，也不再回落旧版偏好
    const raw = (args) => spawnSync('bash', [script, ...args], { cwd: home, encoding: 'utf8', env: { ...process.env, CODEX_BIN: stub } });
    fs.writeFileSync(planFile, '{ not json');
    const brokenRoute = raw(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello']);
    assert.deepEqual([brokenRoute.status, brokenRoute.stdout, /入口身份 --primary antigravity 与分工路由里的主 Agent（unknown）不一致/.test(brokenRoute.stderr), /不是操作系统级鉴权/.test(brokenRoute.stderr)], [6, '', true, true], brokenRoute.stderr);
    fs.rmSync(planFile);
    const noRoute = raw(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello']);
    assert.deepEqual([noRoute.status, noRoute.stdout], [6, ''], noRoute.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 生成的 bash 派发脚本里，变量后面紧跟多字节字符时一律带花括号（macOS 自带的 bash 3.2 在 UTF-8 locale 下会把紧跟 $VAR 的多字节字符的第一个字节并进变量名，报 unbound variable）；显式 --board-visible 与路由里的主 Agent 不一致时在 UTF-8 locale 下也是阻断并说明原因', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'antigravity' });
    installer.install({ items: ['delegate-to-codex', 'delegate-to-zcode'], memoryDir });
    const scripts = ['delegate-to-codex/scripts/codex-dispatch.sh', 'delegate-to-zcode/scripts/zcode-dispatch.sh'].map((rel) => path.join(installer.pluginDir(), 'skills', rel));
    // 静态检查：非注释行里没有 $VAR 直接挨着非 ASCII 字符的写法（注释与单引号 heredoc 里的内容 bash 不展开，不算）
    for (const script of scripts) {
      const offenders = fs.readFileSync(script, 'utf8').split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .filter((line) => /\$[A-Za-z_][A-Za-z0-9_]*[^\u0000-\u007f]/.test(line));
      assert.deepEqual(offenders, [], path.basename(script));
    }
    // 实跑：显式 --board-visible 且与路由里的主 Agent 不一致 → 退出码 6 并说明原因（不是 unbound variable 的退出码 1）；什么都不启动。
    // 假的 codex 必须存在且可执行——脚本找不到它会回落到真实的 Codex
    const stub = path.join(home, 'fake-codex.sh');
    fs.writeFileSync(stub, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n');
    fs.chmodSync(stub, 0o755);
    assert.equal((fs.statSync(stub).mode & 0o111) !== 0, true, '假的 codex 可执行');
    for (const locale of ['C.UTF-8', 'en_US.UTF-8']) {
      for (const script of scripts) {
        const res = spawnSync('bash', [script, 'exec', '--primary', 'zcode', '--board-visible', 'hello'], { cwd: home, encoding: 'utf8', env: { ...CLEAN_ENV, HOME: home, CODEX_BIN: stub, AGENT_BOARD_NODE: process.execPath, LANG: locale, LC_ALL: locale } });
        assert.deepEqual([res.status, res.stdout, /unbound variable/.test(res.stderr), /入口身份 --primary zcode 与分工路由里的主 Agent（antigravity）不一致/.test(res.stderr), /不是操作系统级鉴权/.test(res.stderr)], [6, '', false, true, true], `${path.basename(script)} @ ${locale}: ${res.stderr}`);
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- Windows 的 PowerShell 派发脚本 --------------------------------------------------------------------
// 只在 Windows 上、且装有 Windows PowerShell 5.1 或 PowerShell 7 时运行；其它情况跳过并写明原因。
// 假的 codex / node 都是「.cmd 包装 + 一段 Node 脚本」：把实际收到的参数、标准输入与关心的环境变量写进 JSON 文件，
// 断言直接读文件，不受控制台编码影响；全程不启动真的 Agent。场景与上面 bash 版的用例一一对应。

/** PowerShell 的完整路径：下面有的用例会把子进程的 PATH 换成只剩系统目录，按名字就启动不了它了。 */
const findPowerShell = () => {
  for (const name of ['powershell.exe', 'pwsh.exe']) {
    for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
      if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
    }
  }
  const fallback = process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fallback && fs.existsSync(fallback) ? fallback : null;
};
const POWERSHELL = process.platform === 'win32'
  ? [findPowerShell()].find((exe) => exe && spawnSync(exe, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0) ?? null
  : null;
const needsPowerShell = POWERSHELL
  ? false
  : (process.platform === 'win32' ? '需要 Windows PowerShell（powershell.exe）或 PowerShell 7（pwsh.exe）才能验证 .ps1 派发脚本' : 'Windows 专用：.ps1 派发脚本只在 Windows 上安装');
/** 经 powershell -File 运行脚本——技能说明里给 Antigravity 的调用方式。 */
const runPowerShell = (script, args, { cwd, env, input } = {}) =>
  spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], { cwd, encoding: 'utf8', env, input });
/** 只保留系统目录的 PATH：确定性地「找不到」codex / node / git。 */
const SYSTEM_PATH = [process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].filter(Boolean).join(path.delimiter);
/** 脚本在注释之外没有用到 python（Windows 版不依赖 python3）。 */
const usesPython = (text) => text.split('\n').some((line) => /python3/.test(line) && !/^\s*#/.test(line));
/** 一段假的 Agent 脚本：把 argv、标准输入与 envNames 里几个环境变量的值写进 STUB_OUT 指定的 JSON 文件，打印两行输出（含中文），再以 exitCode 退出。 */
function stubScript(envNames, exitCode) {
  return [
    "const fs = require('node:fs');",
    "let stdin = '';",
    "try { stdin = fs.readFileSync(0, 'utf8'); } catch {}",
    `const keys = ${JSON.stringify(envNames)};`,
    "fs.writeFileSync(process.env.STUB_OUT, JSON.stringify({ script: __filename, argv: process.argv.slice(2), stdin, env: Object.fromEntries(keys.map((key) => [key, process.env[key] || null])) }));",
    "console.log('stub output line');",
    "console.log('中文输出：来自假 Agent');",
    `process.exitCode = ${exitCode};`,
  ].join('\n') + '\n';
}
/** 一个假的命令行程序：<name>.cmd 把参数原样转给 <name>.cjs（npm 装出来的 codex 就是这样的 .cmd 包装），返回 .cmd 的路径。 */
function writeStub(home, name, envNames, exitCode) {
  fs.writeFileSync(path.join(home, `${name}.cjs`), stubScript(envNames, exitCode));
  const wrapper = path.join(home, `${name}.cmd`);
  fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
  return wrapper;
}
/** .ps1 派发脚本加在任务说明前的前言：单行的任务说明用空格接上，多行的空一行（经 npm 装出来的 .cmd 包装会让多行参数被截断）。 */
const PS_PREAMBLE = '【被派发的执行任务】这个会话由主 Agent 通过 Agent Board 派发，你只是执行者：只完成下面的任务并给出结果，不要再把任务派发给其它 Agent，也不要使用任何 delegate-to-* 派发技能。';
const psWithPreamble = (text) => (text.includes('\n') ? `${PS_PREAMBLE}\n\n${text}` : `${PS_PREAMBLE} ${text}`);

test('skills-installer: codex-dispatch.ps1 按插件根 dispatch-plan.json 的任务路由取模型与推理强度（--task；显式 --board-visible 的旧方式），命令行 / 环境变量 / 旧版偏好依次优先；沙箱里用假的 codex 验证，不启动真的 Agent', { skip: needsPowerShell }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    fs.mkdirSync(memoryDir, { recursive: true });
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'antigravity', dispatchModels: () => ({ codex: ['gpt-6.1-sol', 'gpt-5.6-sol'] }) });
    installer.install({ items: ['delegate-to-codex'], memoryDir });
    const scripts = path.join(installer.pluginDir(), 'skills/delegate-to-codex/scripts');
    const script = path.join(scripts, 'codex-dispatch.ps1');
    const planFile = path.join(installer.pluginDir(), 'dispatch-plan.json');
    const prefFile = path.join(scripts, 'dispatch-models.json');
    const text = fs.readFileSync(script, 'utf8');
    assert.deepEqual([text.charCodeAt(0), text.includes('\r'), usesPython(text), fs.existsSync(path.join(scripts, 'codex-dispatch.sh'))], [0xFEFF, false, false, true], '以 UTF-8 BOM 开头、LF 换行、不依赖 python3；bash 版也一起装');
    assert.match(fs.readFileSync(path.join(installer.pluginDir(), 'skills/delegate-to-codex/SKILL.md'), 'utf8'), /codex-dispatch\.ps1/, '技能说明里给出 Windows 的调用方式');

    const stub = writeStub(home, 'fake-codex', ['CODEX_DISPATCH_MODEL', 'AGENT_BOARD_DISPATCHED'], 7);
    const outFile = path.join(home, 'stub-out.json');
    const baseEnv = { ...process.env, CODEX_BIN: stub, CODEX_DISPATCH_MODEL: '', CODEX_DISPATCH_EFFORT: '', STUB_OUT: outFile };
    /** 运行一次：退出码必须是桩的 7（验证透传），返回桩实际收到的参数与标准输入。 */
    const run = (args, extraEnv = {}, input) => {
      fs.rmSync(outFile, { force: true });
      const res = runPowerShell(script, args, { cwd: home, env: { ...baseEnv, ...extraEnv }, input });
      assert.equal(res.status, 7, res.stderr || res.stdout);
      return JSON.parse(fs.readFileSync(outFile, 'utf8'));
    };
    const modelOf = ({ argv }) => {
      const at = argv.indexOf('-m');
      return at < 0 ? null : argv[at + 1];
    };
    const effortOf = ({ argv }) => {
      const at = argv.findIndex((arg) => arg.startsWith('model_reasoning_effort='));
      return at < 0 ? null : argv[at].slice('model_reasoning_effort='.length);
    };
    // exec 的固定前缀：临时目录不是 git 仓库，所以总是带 --skip-git-repo-check
    const head = ['exec', '-C', home, '-s', 'read-only'];
    const tail = ['--skip-git-repo-check'];
    /** 任务说明经标准输入传给 codex：参数以 - 结尾，说明在标准输入里（PowerShell 往管道写字符串时会在末尾追加一个换行）。 */
    const promptOf = ({ argv, stdin }) => {
      assert.equal(argv.at(-1), '-', '提示词经标准输入传入，参数位置是 -');
      return stdin.trimEnd();
    };

    fs.writeFileSync(planFile, JSON.stringify({
      maintainedBy: 'agent-board',
      primaryAgent: 'antigravity',
      tasks: {
        implement: { agent: 'codex', model: 'gpt-plan', effort: 'high' },
        debug: { agent: 'zcode', model: 'glm-x', effort: '' },
        review: { agent: 'codex', model: '', effort: 'xhigh' },
      },
    }, null, 2));

    // 路由：implement 派给 codex（带模型与强度）；debug 派给 zcode（不取）；review 派给 codex（只有强度）
    const routed = run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', 'hello']);
    assert.deepEqual([modelOf(routed), effortOf(routed)], ['gpt-plan', 'high'], '--task implement 取路由的模型与推理强度');
    assert.deepEqual(routed.argv, [...head, '-m', 'gpt-plan', '-c', 'model_reasoning_effort=high', ...tail, '-'], '参数与 bash 版一致，-m 与 -c model_reasoning_effort=… 按路由传');
    assert.equal(promptOf(routed), psWithPreamble('hello'), '任务说明经标准输入传入，前带前言');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'review', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'review', 'hello']))], [null, 'xhigh'], '路由里 model 为空串 = 不指定模型，只带强度');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'debug', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'debug', 'hello']))], ['gpt-6.1-sol', null], '任务派给 zcode 时不取它的路由，回落旧版偏好');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'hello']))], ['gpt-6.1-sol', null], '不带 --task 只用旧版偏好');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', '--model', 'gpt-cli', 'hello'])), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', '--model', 'gpt-cli', 'hello']))], ['gpt-cli', 'high'], '--model 优先于路由（强度仍取路由）');
    assert.equal(effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', '--effort', 'low', 'hello'])), 'low', '--effort 优先于路由');
    assert.deepEqual([modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', 'hello'], { CODEX_DISPATCH_MODEL: 'env-m' })), effortOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', 'hello'], { CODEX_DISPATCH_EFFORT: 'env-e' }))], ['env-m', 'env-e'], '环境变量优先于路由');
    const resumed = run(['resume', '--primary', 'antigravity', '--board-visible', '--last', '--task', 'implement', 'hi']);
    assert.deepEqual([modelOf(resumed), effortOf(resumed)], ['gpt-plan', 'high'], 'resume 同样生效');
    assert.deepEqual(resumed.argv, ['exec', 'resume', '--all', '-m', 'gpt-plan', '-c', 'model_reasoning_effort=high', '--last', '-'], 'resume 的参数顺序与 bash 版一致');
    assert.equal(promptOf(resumed), psWithPreamble('hi'), 'resume 同样带前言');

    // 没有任务路由也没有旧版偏好：不带 -m（路由文件里只留主 Agent——显式 --board-visible 的旧方式要靠它核对入口身份；删掉偏好文件）
    fs.writeFileSync(planFile, JSON.stringify({ maintainedBy: 'agent-board', primaryAgent: 'antigravity' }));
    fs.rmSync(prefFile);
    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', 'hello'])), null, '没有任务路由、没有偏好文件时不带 -m');
    // 偏好文件坏了：不报错，也不带 -m
    fs.writeFileSync(prefFile, '{ not json');
    assert.equal(modelOf(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'hello'])), null);
    // 路由文件坏了 / 没了：核对不了入口身份 → 阻断（退出码 6），不启动 codex，也不再回落旧版偏好
    fs.writeFileSync(prefFile, dispatchPreferenceJson('codex', ['gpt-6.1-sol', 'gpt-5.6-sol']));
    for (const [label, plan] of [['坏了', '{ not json'], ['不存在', null]]) {
      if (plan) fs.writeFileSync(planFile, plan); else fs.rmSync(planFile);
      fs.rmSync(outFile, { force: true });
      const blocked = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', 'hello'], { cwd: home, env: baseEnv });
      assert.deepEqual([blocked.status, fs.existsSync(outFile), /入口身份 --primary antigravity 与分工路由里的主 Agent（unknown）不一致/.test(blocked.stderr), /不是操作系统级鉴权/.test(blocked.stderr)], [6, false, true, true], `路由文件${label}`);
    }
    // 只留主 Agent 的路由：后面不带 --task 的用例回落到上面恢复的旧版偏好
    fs.writeFileSync(planFile, JSON.stringify({ maintainedBy: 'agent-board', primaryAgent: 'antigravity' }));

    // 提示词省略：脚本按 UTF-8 读进标准输入，加上前言后经标准输入传给 codex（含中文与换行）。
    // 假的 codex 是 .cmd 包装（npm 全局安装的 codex.cmd 就是）：说明要是走参数，cmd.exe 会在第一个换行处把它截断，任务就丢了
    const piped = run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home], {}, '第一行\nsecond line\n');
    assert.deepEqual([piped.argv.at(-1), promptOf(piped)], ['-', psWithPreamble('第一行\nsecond line\n').trimEnd()], '多行的任务说明完整到达');
    // 可选项：--write 切到 workspace-write 并挂载共享记忆目录；--worktree / --ephemeral / --out 原样传递。
    // 此时路由里没有任务路由，所以模型回落到上面恢复的旧版偏好
    const written = run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--write', '--worktree', '--ephemeral', '--out', path.join(home, 'last-message.md')]);
    assert.deepEqual(written.argv, ['exec', '-C', home, '-s', 'workspace-write', '--add-dir', memoryDir, '--worktree', '--ephemeral', '-m', 'gpt-6.1-sol', '-o', path.join(home, 'last-message.md'), ...tail, '-']);
    // review 子命令：切到 --cwd 再调用 codex review；带提示词时同样经标准输入传入（不加前言）
    assert.deepEqual(run(['review', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--uncommitted']).argv, ['review', '--uncommitted', '-']);
    const reviewed = run(['review', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'check this']);
    assert.deepEqual([reviewed.argv, promptOf(reviewed)], [['review', '-'], 'check this']);

    // 找不到 codex：显式 --board-visible 的旧方式明确报错并以 1 退出（PATH 只留系统目录，常见安装位置也指到不存在的目录）
    const missing = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible'], { cwd: home, env: { ...baseEnv, CODEX_BIN: path.join(home, 'nope', 'codex.exe'), PATH: SYSTEM_PATH, APPDATA: path.join(home, 'no-roaming'), LOCALAPPDATA: path.join(home, 'no-local') } });
    assert.deepEqual([missing.status, /Codex CLI not found/.test(missing.stderr)], [1, true]);
    // 用法与未知子命令
    const usage = runPowerShell(script, ['bogus'], { cwd: home, env: baseEnv });
    assert.deepEqual([usage.status, /unknown subcommand/.test(usage.stderr), /codex-dispatch\.ps1 exec/.test(usage.stdout)], [1, true, true]);
    // 入口身份：缺失 / 不合法 → 参数错误（退出码 2），不启动 codex（桩没有写出结果文件）；与路由里的主 Agent 不一致 → 阻断（退出码 6）
    for (const args of [['exec', 'hello'], ['exec', '--primary', 'claude', 'hello'], ['resume', '--last', 'hi'], ['review', '--uncommitted']]) {
      fs.rmSync(outFile, { force: true });
      const refused = runPowerShell(script, args, { cwd: home, env: baseEnv });
      assert.deepEqual([refused.status, fs.existsSync(outFile), /缺少 --primary/.test(refused.stderr), /不是操作系统级鉴权/.test(refused.stderr)], [2, false, true, true], args.join(' '));
    }
    fs.rmSync(outFile, { force: true });
    const mismatch = runPowerShell(script, ['exec', '--primary', 'zcode', '--board-visible', 'hello'], { cwd: home, env: baseEnv });
    assert.deepEqual([mismatch.status, fs.existsSync(outFile), /与分工路由里的主 Agent（antigravity）不一致/.test(mismatch.stderr)], [6, false, true], mismatch.stderr);
    // 大小写与首尾空白：规范化后与路由一致，子进程拿到的标记是规范化后的身份
    assert.equal(run(['exec', '--primary', ' Antigravity ', '--board-visible', '--cwd', home, 'hello']).env.AGENT_BOARD_DISPATCHED, 'antigravity');

    // list-threads：读 ~/.codex/session_index.jsonl，每个线程取最新的一行，坏行跳过，可按关键字过滤
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'session_index.jsonl'), [
      JSON.stringify({ id: 't1', thread_name: 'Fix login', updated_at: '2026-11-29T10:00:00Z' }),
      'not json',
      JSON.stringify({ id: 't1', thread_name: 'Fix login (newer)', updated_at: '2026-11-29T11:00:00Z' }),
      JSON.stringify({ id: 't2', thread_name: 'Weather', updated_at: '2026-11-29T12:00:00Z' }),
    ].join('\n') + '\n');
    const listed = runPowerShell(script, ['list-threads'], { cwd: home, env: { ...baseEnv, USERPROFILE: home } });
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(listed.stdout.trim().split(/\r?\n/), ['2026-11-29T12:00 | t2 | Weather', '2026-11-29T11:00 | t1 | Fix login (newer)']);
    const filtered = runPowerShell(script, ['list-threads', 'weather'], { cwd: home, env: { ...baseEnv, USERPROFILE: home } });
    assert.deepEqual(filtered.stdout.trim().split(/\r?\n/), ['2026-11-29T12:00 | t2 | Weather']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: zcode-dispatch.ps1 用 Node 运行安装目录里的 zcode.cjs，并把 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 指向内置提供方模板（显式 --board-visible 的无头方式；缺省的协议路径与 bash 版走同一个派发助手，见 bash 版用例）；沙箱里用假的 node 验证', { skip: needsPowerShell }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'antigravity' });
    installer.install({ items: ['delegate-to-zcode'], memoryDir });
    const script = path.join(installer.pluginDir(), 'skills/delegate-to-zcode/scripts/zcode-dispatch.ps1');
    const text = fs.readFileSync(script, 'utf8');
    assert.deepEqual([text.charCodeAt(0), text.includes('\r'), usesPython(text)], [0xFEFF, false, false], '以 UTF-8 BOM 开头、LF 换行、不依赖 python3');

    // 假的 ZCode 安装目录：入口 zcode.cjs 本身就是一段桩脚本，由真实的 node.exe 运行（与派发时的调用链一致，
    // 不经过 .cmd 包装——那种包装会让 cmd.exe 重新解析命令行，多行参数在那里会被截断）；内置提供方模板只是个占位文件
    const app = path.join(home, 'Apps', 'ZCode');
    const entry = path.join(app, 'resources', 'glm', 'zcode.cjs');
    const providerFile = path.join(app, 'resources', 'config', 'provider', 'zcode-builtin.json');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, stubScript(['ZCODE_BUILTIN_PROVIDER_CONFIG_FILE'], 5));
    fs.mkdirSync(path.dirname(providerFile), { recursive: true });
    fs.writeFileSync(providerFile, '{}\n');
    const outFile = path.join(home, 'stub-out.json');
    // 本机的环境里可能已经带着 ZCODE_* 变量：一律清掉，验证的是脚本自己设置的值
    const baseEnv = { ...process.env, AGENT_BOARD_NODE: process.execPath, AGENT_BOARD_ZCODE_APP: app, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '', STUB_OUT: outFile };
    const run = (args, extraEnv = {}, input) => {
      fs.rmSync(outFile, { force: true });
      const res = runPowerShell(script, args, { cwd: home, env: { ...baseEnv, ...extraEnv }, input });
      assert.equal(res.status, 5, res.stderr || res.stdout);
      return JSON.parse(fs.readFileSync(outFile, 'utf8'));
    };
    const common = ['--cwd', home, '--mode', 'plan', '--locale', 'zh-CN', '--no-color'];

    // 入口身份：缺失 / 不合法 → 参数错误（退出码 2），什么都不启动（桩没有写出结果文件）；与路由里的主 Agent 不一致 → 阻断（退出码 6）
    for (const args of [['exec', 'hi'], ['exec', '--primary', 'claude', 'hi'], ['resume', '--last', 'hi']]) {
      fs.rmSync(outFile, { force: true });
      const refused = runPowerShell(script, args, { cwd: home, env: baseEnv });
      assert.deepEqual([refused.status, fs.existsSync(outFile), /缺少 --primary/.test(refused.stderr), /不是操作系统级鉴权/.test(refused.stderr)], [2, false, true, true], args.join(' '));
    }
    fs.rmSync(outFile, { force: true });
    const mismatch = runPowerShell(script, ['exec', '--primary', 'zcode', '--board-visible', 'hi'], { cwd: home, env: baseEnv });
    assert.deepEqual([mismatch.status, fs.existsSync(outFile), /与分工路由里的主 Agent（antigravity）不一致/.test(mismatch.stderr)], [6, false, true], mismatch.stderr);

    // 无头方式（显式 --board-visible）默认只读（--mode plan）；提示词作为参数传给 zcode.cjs（--cwd 显式传入：PowerShell 会把临时目录的 8.3 短路径名还原成长名）。
    // 入口脚本就是被 node 运行的那一个：桩用 __filename 报告
    const plain = run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'hello world']);
    assert.deepEqual([plain.script, plain.argv], [entry, [...common, '--prompt', psWithPreamble('hello world')]]);
    assert.equal(plain.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, providerFile, '不建软链接：用环境变量把应用包内置模板的位置告诉 zcode.cjs');
    // --write 切到 --mode yolo；--max-turns 原样传递
    assert.deepEqual(run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--write', '--max-turns', '3', 'do it']).argv, ['--cwd', home, '--mode', 'yolo', '--locale', 'zh-CN', '--no-color', '--max-turns', '3', '--prompt', psWithPreamble('do it')]);
    // 续跑：--last → --continue；--session → --resume（都排在 --prompt 前面）
    assert.deepEqual(run(['resume', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--last', 'continue']).argv, [...common, '--continue', '--prompt', psWithPreamble('continue')]);
    assert.deepEqual(run(['resume', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--session', 'sess_abc', 'continue']).argv, [...common, '--resume', 'sess_abc', '--prompt', psWithPreamble('continue')]);
    // 提示词省略：从标准输入读全部内容，按 UTF-8 解码后作为 --prompt 传入（含中文与换行）
    const piped = run(['exec', '--primary', 'antigravity', '--board-visible'], {}, '请先阅读 MEMORY.md\n第二行\n');
    assert.deepEqual(piped.argv.slice(-2), ['--prompt', psWithPreamble('请先阅读 MEMORY.md\n第二行\n')]);
    // --out：标准输出既打印又写进文件（UTF-8，无 BOM），退出码仍是假 node 的
    const savedFile = path.join(home, 'out', 'last-message.md');
    const saved = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible', '--out', savedFile, 'hi'], { cwd: home, env: baseEnv });
    assert.equal(saved.status, 5, saved.stderr);
    assert.deepEqual([fs.readFileSync(savedFile, 'utf8'), fs.readFileSync(savedFile).subarray(0, 3).toString('hex')], ['stub output line\n中文输出：来自假 Agent\n', '737475'], '文件内容是假 node 的标准输出，没有 BOM');
    assert.match(saved.stdout, /stub output line/, '同时照常打印到标准输出');
    // 已经设置过 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 时不覆盖
    assert.equal(run(['exec', '--primary', 'antigravity', '--board-visible', 'hi'], { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(home, 'custom', 'builtin.json') }).env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, path.join(home, 'custom', 'builtin.json'));
    // 没给 AGENT_BOARD_ZCODE_APP：在 %LOCALAPPDATA%\Programs\ZCode 下找安装目录
    const localApp = path.join(home, 'Local', 'Programs', 'ZCode');
    fs.cpSync(app, localApp, { recursive: true });
    const found = run(['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'hi'], { AGENT_BOARD_ZCODE_APP: '', LOCALAPPDATA: path.join(home, 'Local') });
    assert.deepEqual([found.script, found.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE], [path.join(localApp, 'resources', 'glm', 'zcode.cjs'), path.join(localApp, 'resources', 'config', 'provider', 'zcode-builtin.json')]);
    // 找不到 ZCode：明确报错并以 1 退出
    const noApp = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible', 'hi'], { cwd: home, env: { ...baseEnv, AGENT_BOARD_ZCODE_APP: path.join(home, 'nope'), LOCALAPPDATA: path.join(home, 'no-local'), ProgramFiles: path.join(home, 'no-pf') } });
    assert.deepEqual([noApp.status, /ZCode desktop app not found/.test(noApp.stderr)], [1, true]);
    // 找不到 Node：明确报错并以 1 退出
    const noNode = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible', 'hi'], { cwd: home, env: { ...baseEnv, AGENT_BOARD_NODE: path.join(home, 'nope', 'node.exe'), PATH: SYSTEM_PATH } });
    assert.deepEqual([noNode.status, /Node binary not found/.test(noNode.stderr)], [1, true]);
    // resume 必须带 --session 或 --last；过长的提示词在 Windows 上放不进命令行
    assert.deepEqual([runPowerShell(script, ['resume', '--primary', 'antigravity', '--board-visible', 'hi'], { cwd: home, env: baseEnv }).status, /resume requires/.test(runPowerShell(script, ['resume', '--primary', 'antigravity', '--board-visible', 'hi'], { cwd: home, env: baseEnv }).stderr)], [1, true]);
    const tooLong = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible', 'a'.repeat(31000)], { cwd: home, env: baseEnv });
    assert.deepEqual([tooLong.status, /too long/.test(tooLong.stderr)], [1, true]);
    // Node 是 .cmd 包装（比如 ZCode 自己的 node-fallback）时：多行的任务说明会被 cmd.exe 在换行处截断，脚本直接报错；单行的照常可用
    const nodeShim = path.join(home, 'node-shim.cmd');
    fs.writeFileSync(nodeShim, `@echo off\r\n"${process.execPath}" %*\r\n`);
    const multiLine = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'line one\nline two'], { cwd: home, env: { ...baseEnv, AGENT_BOARD_NODE: nodeShim } });
    assert.deepEqual([multiLine.status, /multi-line prompt cannot be passed/.test(multiLine.stderr)], [1, true]);
    const singleLine = runPowerShell(script, ['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'one line'], { cwd: home, env: { ...baseEnv, AGENT_BOARD_NODE: nodeShim } });
    assert.equal(singleLine.status, 5, singleLine.stderr || singleLine.stdout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: zcode-dispatch.ps1 的 list-sessions 用 Node 只读查询 ~/.zcode/v2/tasks-index.sqlite，不在旁边生成任何文件', { skip: needsPowerShell }, () => {
  const home = makeTempHome();
  try {
    const installer = createSkillsInstaller({ home });
    installer.install({ items: ['delegate-to-zcode'], memoryDir: path.join(home, '.ai-memory') });
    const script = path.join(installer.pluginDir(), 'skills/delegate-to-zcode/scripts/zcode-dispatch.ps1');
    // 假的 ZCode 安装目录（入口不会被运行）与一份真的 tasks-index.sqlite
    const app = path.join(home, 'Apps', 'ZCode');
    fs.mkdirSync(path.join(app, 'resources', 'glm'), { recursive: true });
    fs.writeFileSync(path.join(app, 'resources', 'glm', 'zcode.cjs'), '// stub\n');
    const v2 = path.join(home, '.zcode', 'v2');
    fs.mkdirSync(v2, { recursive: true });
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(path.join(v2, 'tasks-index.sqlite'));
    db.exec('CREATE TABLE tasks (task_id TEXT, task_status TEXT, title TEXT, workspace_path TEXT, updated_at TEXT)');
    const insert = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)');
    insert.run('sess_b', 'completed', 'Fix login', 'C:\\work\\b', '2026-11-29 10:00:00');
    insert.run('sess_a', 'running', '天气', 'C:\\work\\a', '2026-11-29 12:00:00');
    db.close();
    const env = { ...process.env, AGENT_BOARD_NODE: process.execPath, AGENT_BOARD_ZCODE_APP: app, USERPROFILE: home };
    const listed = runPowerShell(script, ['list-sessions'], { cwd: home, env });
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(listed.stdout.trim().split(/\r?\n/), ['2026-11-29 12:00:00 | running | sess_a | 天气 | C:\\work\\a', '2026-11-29 10:00:00 | completed | sess_b | Fix login | C:\\work\\b']);
    assert.deepEqual(runPowerShell(script, ['list-sessions', 'fix', '5'], { cwd: home, env }).stdout.trim().split(/\r?\n/), ['2026-11-29 10:00:00 | completed | sess_b | Fix login | C:\\work\\b'], '按关键字过滤');
    assert.deepEqual(fs.readdirSync(v2), ['tasks-index.sqlite'], '只读查询：没有生成 -wal / -shm 等旁路文件');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});


test('skills-installer: 派发技能包同时装进 Codex / ZCode 技能目录（~/.agents/skills）；那里只允许写两个派发技能包，含符号链接时拒绝', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home });
    const agentsDir = installer.agentsDir();
    assert.equal(agentsDir, path.join(home, '.agents', 'skills'));

    const before = installer.inspect(memoryDir);
    const codexBefore = before.items.find((item) => item.id === 'delegate-to-codex');
    assert.deepEqual([before.agentsDir, codexBefore.status, codexBefore.agents.status, codexBefore.agents.dir, codexBefore.upToDate], [agentsDir, 'missing', 'missing', agentsDir, false]);
    assert.deepEqual([before.items.find((item) => item.id === 'sync-memory').agents, before.items.find((item) => item.id === 'shared-memory-rule').agents], [null, null], '共享记忆规则与同步技能只装 Antigravity 插件目录');

    installer.install({ items: ['shared-memory-rule', 'delegate-to-codex'], memoryDir });
    const skill = path.join(agentsDir, 'delegate-to-codex', 'SKILL.md');
    const script = path.join(agentsDir, 'delegate-to-codex', 'scripts', 'codex-dispatch.sh');
    // Windows 没有可执行位（chmod 不生效）：可执行权限只在类 Unix 上断言
    if (process.platform !== 'win32') assert.equal(fs.statSync(script).mode & 0o111, 0o111, '脚本带可执行位');
    const skillText = fs.readFileSync(skill, 'utf8');
    assert.match(skillText, /~\/\.agents\/skills\/delegate-to-codex\/scripts\/codex-dispatch\.sh/, '说明里的脚本路径指向技能目录里的那一份');
    assert.match(skillText, /只有主 Agent 发起派发，且只派一层/);
    assert.match(skillText, /主 Agent 是 Codex 时不要用本技能/);
    assert.equal(fs.existsSync(path.join(agentsDir, 'sync-memory')), false);
    assert.equal(fs.existsSync(path.join(agentsDir, 'rules')), false);
    const after = installer.inspect(memoryDir).items.find((item) => item.id === 'delegate-to-codex');
    // Windows 上技能目录里同时装 PowerShell 版派发脚本（.ps1 只在 Windows 上安装、也只计入 Windows 上的状态）
    const winScript = path.join(agentsDir, 'delegate-to-codex', 'scripts', 'codex-dispatch.ps1');
    // 技能目录里还带着统一派发入口与它的全部传递依赖（脚本的缺省方式靠它）
    const entryFiles = cliClosure().map((name) => path.join(agentsDir, 'delegate-to-codex', 'scripts', name));
    const expectedFiles = [...(process.platform === 'win32' ? [skill, script, winScript] : [skill, script]), ...entryFiles];
    assert.deepEqual([after.status, after.agents.status, after.upToDate], ['up-to-date', 'up-to-date', true]);
    assert.deepEqual([...after.agents.files.map((file) => file.path)].sort(), [...expectedFiles].sort());

    // 只有技能目录里那份说明被改掉：那一处显示「已有自定义」，整包不再算最新；不勾选覆盖不动它，勾选后备份并恢复模板
    fs.writeFileSync(skill, 'mine\n');
    const custom = installer.inspect(memoryDir).items.find((item) => item.id === 'delegate-to-codex');
    assert.deepEqual([custom.status, custom.agents.status, custom.upToDate], ['up-to-date', 'custom', false]);
    assert.equal(installer.install({ items: ['delegate-to-codex'], memoryDir }).find((row) => row.file === skill).outcome, 'skipped');
    assert.equal(fs.readFileSync(skill, 'utf8'), 'mine\n');
    assert.equal(installer.install({ items: ['delegate-to-codex'], overwrite: true, memoryDir }).find((row) => row.file === skill).outcome, 'updated');
    assert.equal(fs.readFileSync(`${skill}.bak`, 'utf8'), 'mine\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  // 技能目录本身是符号链接：拒绝写入
  const linked = makeTempHome();
  try {
    fs.mkdirSync(path.join(linked, '.agents'), { recursive: true });
    const outside = path.join(linked, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    // Windows 上建符号链接需要管理员权限或开发者模式，改用不需要权限的目录联接（junction）：lstat 同样把它认成符号链接
    if (process.platform === 'win32') fs.symlinkSync(outside, path.join(linked, '.agents', 'skills'), 'junction');
    else fs.symlinkSync(outside, path.join(linked, '.agents', 'skills'));
    assert.throws(() => createSkillsInstaller({ home: linked }).install({ items: ['delegate-to-codex'], memoryDir: path.join(linked, '.ai-memory') }), /Codex \/ ZCode 技能目录含符号链接/);
    assert.deepEqual(fs.readdirSync(outside), [], '没有写进符号链接指向的目录');
  } finally {
    fs.rmSync(linked, { recursive: true, force: true });
  }
});

test('skills-installer: 分工路由在 Codex / ZCode 技能目录里跟着每个派发脚本走（脚本同目录）；两处一起更新，非看板文件不覆盖', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    let primary = 'codex';
    let plan = { implement: { agent: 'zcode', model: 'glm-5.4', effort: '' } };
    const installer = createSkillsInstaller({ home, primaryAgent: () => primary, dispatchPlan: () => plan });
    const pluginPlan = path.join(installer.pluginDir(), 'dispatch-plan.json');
    const pkgPlan = (agent) => path.join(installer.agentsDir(), `delegate-to-${agent}`, 'scripts', 'dispatch-plan.json');
    // 一个包都没装：两处都不写；检测只列插件根那一份
    assert.deepEqual(installer.writeDispatchPlans(memoryDir), []);
    assert.deepEqual(installer.inspect(memoryDir).dispatchPlanFiles.map((file) => [file.root, file.rel, file.exists]), [['plugin', 'dispatch-plan.json', false]]);
    // 只装一个派发技能包：插件根一份 + 这一个包在 Codex / ZCode 技能目录里的一份；没装的包不写
    installer.install({ items: ['delegate-to-zcode'], memoryDir });
    assert.deepEqual([fs.existsSync(pluginPlan), fs.existsSync(pkgPlan('zcode')), fs.existsSync(pkgPlan('codex'))], [true, true, false]);
    assert.equal(JSON.parse(fs.readFileSync(pkgPlan('zcode'), 'utf8')).primaryAgent, 'codex');
    assert.deepEqual(installer.inspect(memoryDir).dispatchPlanFiles.map((file) => [file.root, file.item ?? null, file.exists, file.owned, file.used]), [
      ['plugin', null, true, true, true],
      ['agents', 'delegate-to-zcode', true, true, true],
    ]);
    // 主 Agent 或分工变了：两处一起更新；没变不写
    plan = { implement: { agent: 'zcode', model: 'glm-5.4', effort: 'high' } };
    assert.deepEqual(installer.writeDispatchPlans(memoryDir).map((res) => [res.root, res.item ?? null, res.outcome]), [['plugin', null, 'updated'], ['agents', 'delegate-to-zcode', 'updated']]);
    assert.deepEqual(installer.writeDispatchPlans(memoryDir).map((res) => [res.root, res.outcome]), [['plugin', 'unchanged'], ['agents', 'unchanged']]);
    // 技能目录里那一份不是看板写的：不覆盖，另一处照常
    fs.writeFileSync(pkgPlan('zcode'), '{"tasks":{}}');
    plan = {};
    assert.deepEqual(installer.writeDispatchPlans(memoryDir).map((res) => [res.root, res.outcome]), [['plugin', 'updated'], ['agents', 'skipped']]);
    assert.equal(fs.readFileSync(pkgPlan('zcode'), 'utf8'), '{"tasks":{}}');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 假 codex / 假 node：回显收到的参数与环境标记，再回显标准输入；不启动任何真的 Agent
const echoStub = '#!/bin/sh\nprintf \'ARG<<%s>>\\n\' "$@"\nprintf \'ENV:%s:%s\\n\' "${AGENT_BOARD_DISPATCHED:-}" "${AGENT_BOARD_DISPATCH_DEPTH:-}"\nprintf \'STDIN<<\'; cat; printf \'>>\\n\'\n';
const PREAMBLE_HEAD = '【被派发的执行任务】这个会话由主 Agent 通过 Agent Board 派发，你只是执行者';

test('skills-installer: dispatchPlanJson 不传 effective 时与旧版一致；传了才多出 effective（四步实际分工）与 effectiveNote', () => {
  const legacy = JSON.parse(dispatchPlanJson('codex', {}));
  assert.deepEqual(Object.keys(legacy), ['maintainedBy', 'primaryAgent', 'orchestrate', 'tasks', 'note']);
  const withPlan = JSON.parse(dispatchPlanJson('codex', {}, { implement: { agent: 'zcode', model: 'glm-5.4', effort: '', customized: false } }));
  assert.deepEqual(Object.keys(withPlan), ['maintainedBy', 'primaryAgent', 'orchestrate', 'tasks', 'effective', 'effectiveNote', 'note']);
  assert.deepEqual(withPlan.effective, { orchestrate: null, implement: { agent: 'zcode', model: 'glm-5.4', effort: '', customized: false }, debug: null, review: null });
  assert.match(withPlan.effectiveNote, /primaryAgent 是你、且环境里没有 AGENT_BOARD_DISPATCHED 时，你就是主 Agent/);
});

test('skills-installer: 分工路由文件带上四步实际分工（effective，含默认推荐）——三处镜像一致、变了才更新；来源算不出来时照写、只是不带 effective', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    let effective = {
      orchestrate: { agent: 'codex', model: 'gpt-6.2-sol', effort: null, customized: false },
      implement: { agent: 'zcode', model: 'glm-5.3', effort: null, customized: false },
      debug: { agent: 'zcode', model: 'glm-5.4', effort: null, customized: false },
      review: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high', customized: true },
    };
    const saved = { review: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' } };
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'codex', dispatchPlan: () => saved, effectivePlan: () => effective });
    installer.install({ items: ['delegate-to-codex', 'delegate-to-zcode'], memoryDir });
    const planFiles = () => [
      path.join(installer.pluginDir(), 'dispatch-plan.json'),
      ...['codex', 'zcode'].map((agent) => path.join(installer.agentsDir(), `delegate-to-${agent}`, 'scripts', 'dispatch-plan.json')),
    ];
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(planFiles().map((file) => read(file).effective), [effective, effective, effective], '插件根与两个技能包里各一份，内容一致');
    // tasks 仍是只含手动调配过的条目：派发脚本照旧按它取模型与推理强度，默认推荐不强行传给命令行
    assert.deepEqual(read(planFiles()[0]).tasks, { implement: null, debug: null, review: saved.review });
    // 实际分工变了（默认推荐随日志变化等）：三处一起更新；没变不写
    effective = { ...effective, debug: { ...effective.debug, model: 'glm-5.3' } };
    assert.deepEqual(installer.writeDispatchPlans(memoryDir).map((res) => res.outcome), ['updated', 'updated', 'updated']);
    assert.deepEqual(installer.writeDispatchPlans(memoryDir).map((res) => res.outcome), ['unchanged', 'unchanged', 'unchanged']);
    assert.equal(read(planFiles()[2]).effective.debug.model, 'glm-5.3');
    // 向导抛错：路由文件照写（主 Agent 与手动调配仍在），只是不带 effective
    const noPlan = createSkillsInstaller({ home, primaryAgent: () => 'codex', dispatchPlan: () => saved, effectivePlan: () => { throw new Error('读日志失败'); } });
    assert.deepEqual(noPlan.writeDispatchPlans(memoryDir).map((res) => res.outcome), ['updated', 'updated', 'updated']);
    assert.deepEqual(planFiles().map((file) => 'effective' in read(file)), [false, false, false]);
    assert.equal(read(planFiles()[0]).primaryAgent, 'codex');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 两个派发技能的说明都写着「什么时候该用本技能」（按 effective 主动派，不用用户开口），description 也写明触发条件；Antigravity 的共享记忆规则同样指向 effective', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    createSkillsInstaller({ home }).install({ items: ['shared-memory-rule', 'delegate-to-codex', 'delegate-to-zcode'], memoryDir });
    for (const base of [path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'skills'), path.join(home, '.agents', 'skills')]) {
      for (const [agent, label] of [['codex', 'Codex'], ['zcode', 'ZCode']]) {
        const md = fs.readFileSync(path.join(base, `delegate-to-${agent}`, 'SKILL.md'), 'utf8');
        const description = md.split('\n')[2];
        assert.match(description, new RegExp(`dispatch-plan\\.json 的 effective）把.*任务派给 ${label}、而你是主 Agent 时也使用`), `${base} delegate-to-${agent} 的 description`);
        assert.match(md, /## 什么时候该用本技能（不用用户开口）/);
        assert.match(md, new RegExp('`effective` 里路由给 ' + label + ' 的任务类型（`implement` 开发实现、`debug` 排查问题与解 bug、`review` 代码评审），用户没有另说时直接用本技能派给 ' + label));
        assert.match(md, /用户当面指定了谁来做的（“你自己做”“让 .* 干”），听用户的/);
        assert.match(md, /主 Agent 是 Agent Board「记忆配置 → 2\. 选择主 Agent」里选定的那一端（分工路由 `dispatch-plan\.json` 的 `primaryAgent`）/);
        // 入口身份：调用方按当前客户端固定填写 --primary，缺失 / 不合法阻断，与路由核对；说明里写明这是本机的编排约定、不是操作系统级鉴权
        assert.match(md, /\*\*调用派发脚本必须带 `--primary <你的身份>`\*\*（bash 与 PowerShell 脚本一样，两个派发技能一样）/);
        assert.match(md, /从 Codex 里调用填 `codex`，从 ZCode 里填 `zcode`，从 Gemini 里填 `gemini`，从 Antigravity 里填 `antigravity`/);
        assert.match(md, /缺失或不合法 → 参数错误（退出码 2），什么都不启动；与路由里的主 Agent 不一致 → 阻断（退出码 6），任务不发出/);
        assert.match(md, /身份不从路由文件里读、不由任务说明自报——同一个技能包可以由不同的主 Agent 读取.*这是本机的编排约定，不是操作系统级鉴权/);
        // 调用示例：派给 Codex 的技能从 ZCode 里调用、派给 ZCode 的技能从 Codex 里调用（主 Agent 不会派给自己），bash 与 PowerShell 两个示例都带 --primary
        const caller = agent === 'codex' ? 'zcode' : 'codex';
        assert.match(md, new RegExp(`从 ${agent === 'codex' ? 'ZCode' : 'Codex'} 里调用」写成（\`--primary ${caller}\`）`));
        assert.ok(md.includes(`exec \\\n  --primary ${caller} \\\n  --task `), `${base} delegate-to-${agent} 的 bash 示例`);
        assert.ok(md.includes(`exec \`\n  --primary ${caller} \`\n  --task `), `${base} delegate-to-${agent} 的 PowerShell 示例`);
      }
    }
    const rule = fs.readFileSync(path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'rules', 'shared-memory.md'), 'utf8');
    assert.match(rule, /`effective` 是四步的实际执行者（含默认推荐），路由给其它 Agent 的任务用派发技能派出去，路由给自己的自己做，用户当面指定了谁来做的听用户的/);
    assert.equal(rule.includes('没写的任务按主 Agent 当场的判断'), false, '不再把没调配的任务一律留给主 Agent 当场判断');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: 防循环派发——被派发出来的会话里再调用 Codex 派发脚本会被拒绝（缺省方式与显式 --board-visible 一样）；--board-visible 的正常派发带上环境标记与任务前言，脚本同目录的分工路由生效', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({
      home, primaryAgent: () => 'antigravity',
      dispatchPlan: () => ({ implement: { agent: 'codex', model: 'gpt-plan', effort: '' } }),
    });
    installer.install({ items: ['delegate-to-codex'], memoryDir });
    const script = path.join(installer.agentsDir(), 'delegate-to-codex', 'scripts', 'codex-dispatch.sh');
    assert.deepEqual([spawnSync('bash', ['-n', script], { encoding: 'utf8' }).status], [0], '脚本语法正确');
    const stub = path.join(home, 'fake-codex.sh');
    fs.writeFileSync(stub, echoStub);
    fs.chmodSync(stub, 0o755);
    const run = (args, extraEnv = {}, input) => spawnSync('bash', [script, ...args], { cwd: home, encoding: 'utf8', env: { ...process.env, CODEX_BIN: stub, ...extraEnv }, input });

    // 被派发出来的会话（环境里有 AGENT_BOARD_DISPATCHED）：exec / resume / review 一律拒绝，不会启动任何进程
    for (const args of [['exec', 'hello'], ['exec', '--board-visible', 'hello'], ['resume', '--last', '--board-visible', 'hi'], ['review', '--uncommitted', '--board-visible']]) {
      const refused = run(args, { AGENT_BOARD_DISPATCHED: 'antigravity' });
      assert.deepEqual([refused.status, refused.stdout], [1, ''], `${args[0]} 被拒绝`);
      assert.match(refused.stderr, /本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=antigravity）.*循环派发/);
    }

    // 正常派发（显式 --board-visible 的旧方式）：子进程拿到 AGENT_BOARD_DISPATCHED = 调用方经 --primary 声明、并已与路由核对过的入口身份，层数 +1；
    // 任务说明前带前言；模型取自技能目录里脚本同目录的分工路由
    const ok = run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello'], { AGENT_BOARD_DISPATCH_DEPTH: '0' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /\nENV:antigravity:1\n/, ok.stdout);
    assert.match(ok.stdout, new RegExp(`ARG<<${PREAMBLE_HEAD}[^\\n]*\\n\\nhello>>\\n`), '参数传入的任务说明前加了前言');
    assert.match(ok.stdout, /ARG<<-m>>\nARG<<gpt-plan>>\n/, '脚本同目录的 dispatch-plan.json 生效');

    // 标准输入传入任务说明：同样加前言
    // 不带任务说明参数、从标准输入传入（技能说明里的用法）：同样加前言
    const viaStdin = run(['exec', '--primary', 'antigravity', '--board-visible'], {}, 'read-only task');
    assert.equal(viaStdin.status, 0, viaStdin.stderr);
    assert.match(viaStdin.stdout, new RegExp(`STDIN<<${PREAMBLE_HEAD}[^\\n]*\\n\\nread-only task>>\\n`));
    assert.match(viaStdin.stdout, /\nENV:antigravity:1\n/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: ZCode 派发脚本同样拒绝从被派发的会话里再派发；缺省方式整条路走派发助手（任务说明经文件、助手的环境里没有防循环标记），显式 --board-visible 才走无头方式并带环境标记与任务前言（假 node 只回显参数，HOME 指向沙箱）', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'codex' });
    installer.install({ items: ['delegate-to-zcode'], memoryDir });
    const script = path.join(installer.agentsDir(), 'delegate-to-zcode', 'scripts', 'zcode-dispatch.sh');
    assert.deepEqual([spawnSync('bash', ['-n', script], { encoding: 'utf8' }).status], [0], '脚本语法正确');
    // 假的 ZCode 应用包与假 node：脚本只要求入口文件存在
    const app = path.join(home, 'FakeZCode.app');
    const entry = path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// fake\n');
    fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'config', 'provider'), { recursive: true });
    const stub = path.join(home, 'fake-node.sh');
    fs.writeFileSync(stub, echoStub);
    fs.chmodSync(stub, 0o755);
    const env = { ...process.env, HOME: home, AGENT_BOARD_ZCODE_APP: app, AGENT_BOARD_NODE: stub, AGENT_BOARD_DISPATCHED: '', AGENT_BOARD_DISPATCH_DEPTH: '', ZCODE_DISPATCH_MODEL: '' };
    const run = (args, extraEnv = {}) => spawnSync('bash', [script, ...args], { cwd: home, encoding: 'utf8', env: { ...env, ...extraEnv } });
    /** 假 node 把每次调用的参数打印成一行 ARG<<…>>，拼回去看 */
    const argvOf = (result) => result.stdout.split('\n').filter((line) => line.startsWith('ARG<<')).map((line) => line.slice('ARG<<'.length, -2)).join(' ');

    const refused = run(['exec', 'hello'], { AGENT_BOARD_DISPATCHED: 'codex' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=codex）.*循环派发/);

    // 入口身份缺失 / 不合法：参数错误（退出码 2），不调助手、不起无头入口，也不往 ~/.zcode 写任何东西（入口软链接在身份校验之后才建）
    for (const args of [['exec', 'hello'], ['exec', '--primary', 'claude', 'hello'], ['exec', '--primary', '', 'hello'], ['resume', '--last', 'hello'], ['exec', '--board-visible', 'hello']]) {
      const noIdentity = run(args);
      assert.deepEqual([noIdentity.status, noIdentity.stdout.includes('ARG<<'), /缺少 --primary/.test(noIdentity.stderr), /不是操作系统级鉴权/.test(noIdentity.stderr), fs.existsSync(path.join(home, '.zcode'))], [2, false, true, true, false], args.join(' '));
    }
    // 与路由里的主 Agent 不一致：显式 --board-visible 的无头路径在脚本里核对 → 阻断（退出码 6），什么都不起；缺省方式则透传给助手，由助手核对
    const mismatch = run(['exec', '--primary', 'zcode', '--board-visible', 'hello']);
    assert.deepEqual([mismatch.status, mismatch.stdout.includes('ARG<<'), /与分工路由里的主 Agent（codex）不一致/.test(mismatch.stderr)], [6, false, true], mismatch.stderr);
    const helperMismatch = run(['exec', '--primary', 'zcode', '--cwd', home, 'hello']);
    assert.match(argvOf(helperMismatch), /zcode-dispatch\.mjs exec --primary zcode --zcode /, '缺省方式把身份原样透传给助手');

    // 缺省：不指定模型也整条路走派发助手（client-required）；任务说明只经临时文件；助手的环境里没有防循环标记（它要据此核对调用方是主 Agent）
    const viaHelper = run(['exec', '--primary', 'codex', '--cwd', home, 'hello']);
    assert.equal(viaHelper.status, 0, viaHelper.stderr);
    const helperArgv = argvOf(viaHelper);
    assert.match(helperArgv, /\/delegate-to-zcode\/scripts\/zcode-dispatch\.mjs exec --primary codex --zcode \S+ --cwd \S+ --mode plan --plan-file \S+ --prompt-file \S+ --visibility client-required$/);
    assert.deepEqual([/--prompt( |$)/.test(helperArgv), helperArgv.includes(PREAMBLE_HEAD), helperArgv.includes('hello'), viaHelper.stdout.includes('\nENV::\n')], [false, false, false, true], helperArgv);
    // 大小写与首尾空白：规范化后透传
    assert.match(argvOf(run(['exec', '--primary', ' Codex ', '--cwd', home, 'hello'])), /zcode-dispatch\.mjs exec --primary codex --zcode /);
    // --write / --task / --model / --effort 原样转给助手
    const withModel = run(['exec', '--primary', 'codex', '--write', '--task', 'debug', '--model', 'glm-5.4', '--effort', 'high', 'hello']);
    assert.equal(withModel.status, 0, withModel.stderr);
    assert.match(argvOf(withModel), /--mode yolo --plan-file \S+ --prompt-file \S+ --visibility client-required --task debug --model glm-5\.4 --effort high$/);
    // 续跑与 --max-turns 只在显式 --board-visible 下支持：说明原因、不起任何进程
    const resume = run(['resume', '--primary', 'codex', '--session', 'sess_1', 'hello']);
    assert.deepEqual([resume.status, /续跑旧会话（resume）只在显式 --board-visible/.test(resume.stderr), resume.stdout.includes('ARG<<')], [1, true, false], resume.stderr);
    const turns = run(['exec', '--primary', 'codex', '--max-turns', '3', 'hello']);
    assert.deepEqual([turns.status, /--max-turns 只在显式 --board-visible/.test(turns.stderr), turns.stdout.includes('ARG<<')], [1, true, false], turns.stderr);
    // --help 说明缺省方式与退出码
    const help = run(['--help']);
    assert.deepEqual([help.status, /缺省（client-required）/.test(help.stdout), /退出码：0 成功 · 1 .*· 6 阻断/.test(help.stdout)], [0, true, true], help.stdout);

    // 显式 --board-visible：旧的无头方式，子进程拿到环境标记（层数 +1）与任务前言
    const legacy = run(['exec', '--primary', 'codex', '--board-visible', 'hello']);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.match(legacy.stdout, new RegExp(`ARG<<${PREAMBLE_HEAD}[^\\n]*\\n\\nhello>>\\n`));
    assert.match(legacy.stdout, /\nENV:codex:1\n/);
    const deeper = run(['exec', '--primary', 'codex', '--board-visible', 'hello'], { AGENT_BOARD_DISPATCH_DEPTH: '0' });
    assert.match(deeper.stdout, /\nENV:codex:1\n/);
    const last = run(['resume', '--primary', 'codex', '--last', '--board-visible', 'hi']);
    assert.deepEqual([last.status, last.stdout.includes('--continue')], [0, true], last.stderr);
    // 脚本在 $HOME/.zcode/cli 下建的入口软链接落在沙箱里，不碰真实主目录
    assert.equal(fs.lstatSync(path.join(home, '.zcode', 'cli', 'zcode-entry.cjs')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
test('skills-installer: 两个 .ps1 派发脚本同样拒绝从被派发的会话里再派发，并带上环境标记与任务前言（Windows 专用；假的 codex / node，不启动真的 Agent）', { skip: needsPowerShell }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    fs.mkdirSync(memoryDir, { recursive: true });
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'antigravity' });
    installer.install({ items: ['delegate-to-codex', 'delegate-to-zcode'], memoryDir });
    const envNames = ['AGENT_BOARD_DISPATCHED', 'AGENT_BOARD_DISPATCH_DEPTH'];

    // Codex：被派发出来的会话里 exec / resume / review 一律拒绝，不会启动任何进程（桩没有写出结果文件）
    const outCodex = path.join(home, 'stub-codex.json');
    const stubCodex = writeStub(home, 'fake-codex', envNames, 7);
    const codexScript = path.join(installer.pluginDir(), 'skills/delegate-to-codex/scripts/codex-dispatch.ps1');
    const envCodex = { ...process.env, CODEX_BIN: stubCodex, AGENT_BOARD_DISPATCHED: '', AGENT_BOARD_DISPATCH_DEPTH: '', STUB_OUT: outCodex };
    for (const args of [['exec', 'hello'], ['resume', '--last', 'hi'], ['review', '--uncommitted']]) {
      fs.rmSync(outCodex, { force: true });
      const refused = runPowerShell(codexScript, args, { cwd: home, env: { ...envCodex, AGENT_BOARD_DISPATCHED: 'antigravity' } });
      assert.deepEqual([refused.status, fs.existsSync(outCodex), /本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=antigravity）.*循环派发/.test(refused.stderr)], [1, false, true], `${args[0]} 被拒绝`);
    }
    // 入口身份缺失：参数错误（退出码 2），两个脚本都不启动任何进程（桩没有写出结果文件）
    for (const [ps, outFile, env] of [[codexScript, outCodex, envCodex], [zcodeScript, outZcode, envZcode]]) {
      fs.rmSync(outFile, { force: true });
      const noIdentity = runPowerShell(ps, ['exec', 'hello'], { cwd: home, env });
      assert.deepEqual([noIdentity.status, fs.existsSync(outFile), /缺少 --primary/.test(noIdentity.stderr), /不是操作系统级鉴权/.test(noIdentity.stderr)], [2, false, true, true], path.basename(ps));
    }
    // 正常派发（显式 --board-visible 的旧方式）：子进程拿到 AGENT_BOARD_DISPATCHED = 调用方经 --primary 声明、并已与路由核对过的入口身份，层数 +1；任务说明前带前言
    fs.rmSync(outCodex, { force: true });
    const normal = runPowerShell(codexScript, ['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, '--task', 'implement', 'hello'], { cwd: home, env: { ...envCodex, AGENT_BOARD_DISPATCH_DEPTH: '0' } });
    assert.equal(normal.status, 7, normal.stderr || normal.stdout);
    const seen = JSON.parse(fs.readFileSync(outCodex, 'utf8'));
    assert.deepEqual([seen.env.AGENT_BOARD_DISPATCHED, seen.env.AGENT_BOARD_DISPATCH_DEPTH, seen.argv.at(-1), seen.stdin.trimEnd()], ['antigravity', '1', '-', psWithPreamble('hello')], '子进程拿到环境标记，任务说明经标准输入传入且带前言');
    // 只读的 list-threads 不受限制
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'session_index.jsonl'), `${JSON.stringify({ id: 't1', thread_name: 'Fix login', updated_at: '2026-11-29T10:00:00Z' })}\n`);
    const listed = runPowerShell(codexScript, ['list-threads'], { cwd: home, env: { ...envCodex, AGENT_BOARD_DISPATCHED: 'antigravity', USERPROFILE: home } });
    assert.deepEqual([listed.status, listed.stdout.trim()], [0, '2026-11-29T10:00 | t1 | Fix login']);

    // ZCode：同理（入口 zcode.cjs 就是桩脚本，由真实的 node.exe 运行）
    const app = path.join(home, 'Apps', 'ZCode');
    const entry = path.join(app, 'resources', 'glm', 'zcode.cjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, stubScript(envNames, 5));
    const outZcode = path.join(home, 'stub-zcode.json');
    const zcodeScript = path.join(installer.pluginDir(), 'skills/delegate-to-zcode/scripts/zcode-dispatch.ps1');
    const envZcode = { ...process.env, AGENT_BOARD_NODE: process.execPath, AGENT_BOARD_ZCODE_APP: app, AGENT_BOARD_DISPATCHED: '', AGENT_BOARD_DISPATCH_DEPTH: '', STUB_OUT: outZcode };
    const refusedZ = runPowerShell(zcodeScript, ['exec', 'hello'], { cwd: home, env: { ...envZcode, AGENT_BOARD_DISPATCHED: 'codex' } });
    assert.deepEqual([refusedZ.status, fs.existsSync(outZcode), /本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=codex）/.test(refusedZ.stderr)], [1, false, true]);
    // 缺省方式要查 ZCode 桌面索引（真实 HOME），这里验证的是显式 --board-visible 的无头方式
    const okZ = runPowerShell(zcodeScript, ['exec', '--primary', 'antigravity', '--board-visible', '--cwd', home, 'hello'], { cwd: home, env: envZcode });
    assert.equal(okZ.status, 5, okZ.stderr || okZ.stdout);
    const seenZ = JSON.parse(fs.readFileSync(outZcode, 'utf8'));
    assert.deepEqual([seenZ.env.AGENT_BOARD_DISPATCHED, seenZ.env.AGENT_BOARD_DISPATCH_DEPTH, seenZ.argv.slice(-2)], ['antigravity', '1', ['--prompt', psWithPreamble('hello')]]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: ZCode 派发脚本不重建已经正确的入口软链接；在只读环境里建不了时给出明确提示（假 node 只回显参数）', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const makeApp = (home) => {
    const app = path.join(home, 'FakeZCode.app');
    const entry = path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, '// fake\n');
    return app;
  };
  const stubFor = (home) => {
    const stub = path.join(home, 'fake-node.sh');
    fs.writeFileSync(stub, '#!/bin/sh\nprintf \'ARG<<%s>>\\n\' "$@"\n');
    fs.chmodSync(stub, 0o755);
    return stub;
  };
  const run = (script, home, app) => spawnSync('bash', [script, 'exec', '--primary', 'antigravity', 'hello'], { cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home, AGENT_BOARD_ZCODE_APP: app, AGENT_BOARD_NODE: stubFor(home) } });

  // 已经指向应用包里的 zcode.cjs：原样不动（inode 不变）
  const linked = makeTempHome();
  try {
    const app = makeApp(linked);
    const installer = createSkillsInstaller({ home: linked });
    installer.install({ items: ['delegate-to-zcode'], memoryDir: path.join(linked, '.ai-memory') });
    const script = path.join(installer.agentsDir(), 'delegate-to-zcode', 'scripts', 'zcode-dispatch.sh');
    const entry = path.join(linked, '.zcode', 'cli', 'zcode-entry.cjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.symlinkSync(path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs'), entry);
    const before = fs.lstatSync(entry);
    const res = run(script, linked, app);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.lstatSync(entry).ino, before.ino, '已经正确的软链接没有被重建');
    assert.equal(fs.readlinkSync(entry), path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs'));

    // 指向别处：重建为应用包里的入口
    fs.rmSync(entry);
    fs.symlinkSync('/nonexistent/zcode.cjs', entry);
    const fixed = run(script, linked, app);
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.equal(fs.readlinkSync(entry), path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs'), '指向错误时重建');

    // 建不了（目录只读）：明确报错并以 1 退出，不会带着错误的入口继续跑
    fs.rmSync(entry);
    fs.chmodSync(path.join(linked, '.zcode', 'cli'), 0o555);
    try {
      const blocked = run(script, linked, app);
      assert.deepEqual([blocked.status, /无法创建入口软链接/.test(blocked.stderr), /在沙箱外运行/.test(blocked.stderr)], [1, true, true]);
    } finally {
      fs.chmodSync(path.join(linked, '.zcode', 'cli'), 0o755);
    }
  } finally {
    fs.rmSync(linked, { recursive: true, force: true });
  }
});

test('skills-installer: ZCode 派发技能包带上派发助手 zcode-dispatch.mjs 与它的全部传递依赖（两个安装位置各一份，与看板里的源码一致）', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    createSkillsInstaller({ home }).install({ items: ['delegate-to-zcode'], memoryDir });
    const source = fs.readFileSync(new URL('../zcode-protocol-dispatch.mjs', import.meta.url), 'utf8');
    for (const base of [path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'skills'), path.join(home, '.agents', 'skills')]) {
      const scripts = path.join(base, 'delegate-to-zcode', 'scripts');
      const helper = path.join(scripts, 'zcode-dispatch.mjs');
      assert.equal(fs.readFileSync(helper, 'utf8'), source, base);
      // 助手静态 import / 动态 import('./x.mjs') 到的每个仓库模块都在包里，内容与仓库一致（整包安装，缺一个就跑不起来）
      const deps = new Set();
      for (const [, name] of source.matchAll(/(?:from\s*|import\s*\(\s*)['"]\.\/([^'"]+)['"]/g)) deps.add(name);
      assert.deepEqual([...deps].sort(), ['agent-registry.mjs', 'desktop-index.mjs', 'dispatch-trust.mjs', 'native-dispatch.mjs', 'protocol-client.mjs', 'zcode-adapter.mjs']);
      for (const name of deps) {
        assert.equal(fs.readFileSync(path.join(scripts, name), 'utf8'), fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'), `${base} ${name}`);
      }
      const md = fs.readFileSync(path.join(base, 'delegate-to-zcode', 'SKILL.md'), 'utf8');
      assert.match(md, /按 `--task` 走分工路由/);
      assert.match(md, /派发助手 `zcode-dispatch\.mjs`/);
      assert.match(md, /缺省方式：原生会话 \+ 发送前确认（client-required）/);
      assert.match(md, /确认不了就阻断\*\*（退出码 6）/);
      assert.match(md, /显式兼容模式 `--board-visible`/);
      assert.doesNotMatch(md, /改用 ZCode 自己的默认模型照常派发/);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
// 假 node：被调用去运行派发助手时按 FAKE_HELPER_CODE 退出并回显参数；其它调用（无头 --prompt）照旧回显
const helperAwareStub = '#!/bin/sh\ncase "$1" in *zcode-dispatch.mjs) printf \'HELPER<<%s>>\\n\' "$@"; echo "helper-stderr-line" >&2; exit "${FAKE_HELPER_CODE:-0}";; esac\n' + echoStub;

test('skills-installer: macOS 派发向协议助手和无头入口传入内置模板路径并保留显式配置', { skip: !hasCommand('bash') }, () => {
  const home = makeTempHome();
  try {
    const installer = createSkillsInstaller({ home, primaryAgent: () => 'codex' });
    installer.install({ items: ['delegate-to-zcode'], memoryDir: path.join(home, '.ai-memory') });
    const app = path.join(home, 'Fake ZCode.app');
    const entry = path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs');
    const provider = path.join(app, 'Contents', 'Resources', 'config', 'provider', 'zcode-builtin.json');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.mkdirSync(path.dirname(provider), { recursive: true });
    fs.writeFileSync(entry, '// fixture');
    fs.writeFileSync(provider, '{}');
    const stub = path.join(home, 'fake-node.sh');
    fs.writeFileSync(stub, '#!/bin/sh\nprintf \'CONFIG<<%s>>\\n\' "${ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:-}"\n' + helperAwareStub, { mode: 0o755 });
    for (const base of [path.join(installer.pluginDir(), 'skills'), installer.agentsDir()]) {
      const script = path.join(base, 'delegate-to-zcode', 'scripts', 'zcode-dispatch.sh');
      const run = (args, extra = {}) => spawnSync('bash', [script, ...args], {
        cwd: home, encoding: 'utf8', timeout: 20_000,
        env: { ...process.env, HOME: home, AGENT_BOARD_ZCODE_APP: app, AGENT_BOARD_NODE: stub, AGENT_BOARD_DISPATCHED: '', ZCODE_DISPATCH_MODEL: '', ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '', ...extra },
      });
      for (const args of [['exec', '--primary', 'codex', 'hello'], ['exec', '--primary', 'codex', '--model', 'glm-5.4', 'hello']]) {
        const result = run(args);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(`CONFIG<<${provider}>>`), result.stdout);
      }
      const fallback = run(['exec', '--primary', 'codex', '--board-visible', '--model', 'glm-5.4', 'hello'], { FAKE_HELPER_CODE: '4' });
      assert.equal(fallback.status, 0, fallback.stderr);
      assert.equal(fallback.stdout.split(`CONFIG<<${provider}>>`).length - 1, 2, '看板可见模式下助手失败回退时两个入口都继承配置');
      const noFallback = run(['exec', '--primary', 'codex', '--model', 'glm-5.4', 'hello'], { FAKE_HELPER_CODE: '4' });
      assert.deepEqual([noFallback.status, noFallback.stdout.split(`CONFIG<<${provider}>>`).length - 1], [4, 1], '缺省方式下助手失败不回退：只有助手这一个入口');
      const custom = path.join(home, 'explicit builtin.json');
      const overridden = run(['exec', '--primary', 'codex', 'hello'], { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: custom });
      assert.equal(overridden.status, 0, overridden.stderr);
      assert.ok(overridden.stdout.includes(`CONFIG<<${custom}>>`));
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('skills-installer: ZCode 派发脚本缺省（client-required）整条路走派发助手、任何退出码都不回退；显式 --board-visible 才是旧流程：指定模型时先走助手，助手说模型或协议不可用（退出码 3 / 4 / 5）时才退回无头方式', { skip: !hasCommand('bash') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    createSkillsInstaller({ home, primaryAgent: () => 'codex', dispatchPlan: () => ({}), effectivePlan: () => ({ debug: { agent: 'zcode', model: 'glm-5.4', effort: null, customized: false } }) })
      .install({ items: ['delegate-to-zcode'], memoryDir });
    const script = path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'skills', 'delegate-to-zcode', 'scripts', 'zcode-dispatch.sh');
    // 应用包与入口软链接：假的 ZCode.app 和假的入口文件（脚本只检查存在性）
    const apps = path.join(home, 'Applications');
    fs.mkdirSync(path.join(apps, 'ZCode.app', 'Contents', 'Resources', 'glm'), { recursive: true });
    fs.writeFileSync(path.join(apps, 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs'), '// stub\n');
    const run = (args, env = {}) => spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, AGENT_BOARD_ZCODE_APP: path.join(apps, 'ZCode.app'), AGENT_BOARD_NODE: path.join(home, 'bin', 'node'), AGENT_BOARD_DISPATCHED: '', AGENT_BOARD_DISPATCH_DEPTH: '', ZCODE_DISPATCH_MODEL: '', ...env }, timeout: 20_000 });
    fs.mkdirSync(path.join(home, 'bin'));
    fs.writeFileSync(path.join(home, 'bin', 'node'), helperAwareStub, { mode: 0o755 });
    fs.mkdirSync(path.join(home, '.zcode', 'cli'), { recursive: true });
    // 假 node 把助手的每个参数打印成一行 HELPER<<…>>，拼回去检查
    const helperArgs = (result) => result.stdout.split('\n').filter((line) => line.startsWith('HELPER<<')).map((line) => line.slice('HELPER<<'.length, -2)).join(' ');

    // 1) 缺省：带 --task debug 时调用助手（client-required），助手成功 → 直接结束，不再走无头方式
    const ok = run(['exec', '--primary', 'codex', '--task', 'debug', '--cwd', home, '只读分析']);
    assert.equal(ok.status, 0, ok.stderr);
    const args1 = helperArgs(ok);
    assert.ok(args1.includes('/delegate-to-zcode/scripts/zcode-dispatch.mjs exec --primary codex --zcode '), args1);
    for (const part of ['--mode plan', '--task debug', `--cwd ${home}`, '--plan-file ', '--prompt-file ', '--visibility client-required']) assert.ok(args1.includes(part), `${part} 缺失：${args1}`);
    assert.equal(ok.stdout.includes('ARG<<'), false, '助手成功后没有再走无头方式');
    assert.equal(fs.readdirSync(path.join(home, '.zcode', 'cli')).some((name) => name === 'zcode-entry.cjs'), true, '入口软链接照建');
    const promptFile = /--prompt-file (\S+)/.exec(args1)?.[1];
    assert.deepEqual([Boolean(promptFile), promptFile ? fs.existsSync(promptFile) : null], [true, false], '临时任务说明文件已清理');
    // 2) 缺省：不带 --task、没有 --model、没有环境变量也走助手（模型由助手自己解析，都没有就用 ZCode 默认模型）
    const plain = run(['exec', '--primary', 'codex', '--cwd', home, '只读分析']);
    assert.deepEqual([plain.status, plain.stdout.includes('ARG<<'), /--visibility client-required/.test(helperArgs(plain))], [0, false, true], plain.stderr);
    // 3) 缺省：助手的退出码原样往外传——阻断 6 / 参数错误 2 / 发出后失败 1 / 被中断 130，都不回退到无头方式
    for (const code of ['6', '2', '1', '130']) {
      const res = run(['exec', '--primary', 'codex', '--task', 'debug', '--cwd', home, '只读分析'], { FAKE_HELPER_CODE: code });
      assert.deepEqual([res.status, res.stdout.includes('ARG<<'), res.stdout.includes('HELPER<<')], [Number(code), false, true], `退出码 ${code}`);
    }
    // 4) 显式 --board-visible：助手说模型不可用（3）/ 协议不可用（4）/ 没有要指定的模型（5）→ 说明原因后退回无头方式（ZCode 默认模型）
    for (const code of ['3', '4', '5']) {
      const res = run(['exec', '--primary', 'codex', '--board-visible', '--task', 'debug', '--cwd', home, '只读分析'], { FAKE_HELPER_CODE: code });
      assert.equal(res.status, 0, res.stderr);
      assert.ok(/--visibility board-visible/.test(helperArgs(res)), '助手按看板可见模式调用');
      assert.ok(res.stdout.includes('HELPER<<'), '先调了助手');
      assert.ok(res.stdout.includes('ARG<<'), '再走无头方式');
      assert.ok(res.stdout.includes('--prompt'), '无头方式带 --prompt');
      assert.match(res.stderr, /没能按分工路由指定模型/);
    }
    // 5) 任务发出后失败（退出码 1）：两种模式都如实失败，不退回（避免同一个任务跑两遍）
    for (const args of [['exec', '--primary', 'codex', '--task', 'debug', '--cwd', home, '只读分析'], ['exec', '--primary', 'codex', '--board-visible', '--task', 'debug', '--cwd', home, '只读分析']]) {
      const failed = run(args, { FAKE_HELPER_CODE: '1' });
      assert.deepEqual([failed.status, failed.stdout.includes('ARG<<')], [1, false]);
    }
    // 6) --board-visible 不带 --task、没有 --model、没有环境变量：不调助手，照旧无头；--model 在两种模式下都会调助手
    const legacy = run(['exec', '--primary', 'codex', '--board-visible', '--cwd', home, '只读分析']);
    assert.deepEqual([legacy.status, legacy.stdout.includes('HELPER<<'), legacy.stdout.includes('ARG<<')], [0, false, true], legacy.stderr);
    for (const args of [['exec', '--primary', 'codex', '--board-visible', '--model', 'glm-5.3', '--cwd', home, '只读分析'], ['exec', '--primary', 'codex', '--model', 'glm-5.3', '--cwd', home, '只读分析']]) {
      const override = run(args);
      assert.ok(override.stdout.includes('HELPER<<--model>>') && override.stdout.includes('HELPER<<glm-5.3>>'), override.stdout);
    }
    // 7) 技能包里没有助手（旧版）：缺省方式阻断（退出码 6，不回退）；--board-visible 提示后照旧无头
    fs.rmSync(path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'skills', 'delegate-to-zcode', 'scripts', 'zcode-dispatch.mjs'));
    const blocked = run(['exec', '--primary', 'codex', '--task', 'debug', '--cwd', home, '只读分析']);
    assert.deepEqual([blocked.status, blocked.stdout.includes('ARG<<'), /没找到派发助手/.test(blocked.stderr), /阻断，不回退/.test(blocked.stderr)], [6, false, true, true], blocked.stderr);
    const legacyNoHelper = run(['exec', '--primary', 'codex', '--board-visible', '--task', 'debug', '--cwd', home, '只读分析']);
    assert.equal(legacyNoHelper.status, 0, legacyNoHelper.stderr);
    assert.match(legacyNoHelper.stderr, /没找到派发助手/);
    assert.ok(legacyNoHelper.stdout.includes('ARG<<'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: ZCode 技能包整包安装后，在独立的安装目录里只靠包内文件就能跑通缺省的 client-required 派发（真实 node + 假 app-server + 假 HOME 桌面索引；不读仓库源码、不启动真的 Agent）', { skip: !hasCommand('bash') || !hasSqlite }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    createSkillsInstaller({ home, primaryAgent: () => 'codex', dispatchPlan: () => ({}), effectivePlan: () => ({ debug: { agent: 'zcode', model: 'new-provider/glm-5.4', effort: 'high', customized: false } }) })
      .install({ items: ['delegate-to-zcode'], memoryDir });
    const scripts = path.join(home, '.agents', 'skills', 'delegate-to-zcode', 'scripts');
    for (const [installed, source] of [['zcode-dispatch.mjs', 'zcode-protocol-dispatch.mjs'], ['native-dispatch.mjs', 'native-dispatch.mjs'], ['zcode-adapter.mjs', 'zcode-adapter.mjs'], ['protocol-client.mjs', 'protocol-client.mjs'], ['desktop-index.mjs', 'desktop-index.mjs'], ['dispatch-trust.mjs', 'dispatch-trust.mjs'], ['agent-registry.mjs', 'agent-registry.mjs']]) {
      assert.equal(fs.readFileSync(path.join(scripts, installed), 'utf8'), fs.readFileSync(new URL(`../${source}`, import.meta.url), 'utf8'), installed);
    }
    // 假的 ZCode 应用包（入口是假 app-server）与假 HOME 的桌面索引：收录假服务端将要报的会话 ID
    const work = path.join(home, 'work');
    const app = path.join(home, 'Fake ZCode.app');
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'glm'), { recursive: true });
    fs.copyFileSync(FAKE_ZCODE_SERVER, path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs'));
    makeZcodeIndex(home, work, [{}]);
    const logFile = path.join(home, 'fake.log');
    const env = { ...CLEAN_ENV, HOME: home, AGENT_BOARD_ZCODE_APP: app, AGENT_BOARD_NODE: process.execPath, FAKE_LOG: logFile, ZCODE_DISPATCH_MODEL: '', ZCODE_DISPATCH_EFFORT: '' };
    const run = (args) => spawnSync('bash', [path.join(scripts, 'zcode-dispatch.sh'), ...args], { cwd: work, encoding: 'utf8', env, timeout: 20_000 });
    const requests = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

    // 助手单独运行：--help 能用
    const help = spawnSync(process.execPath, [path.join(scripts, 'zcode-dispatch.mjs'), '--help'], { encoding: 'utf8', env, timeout: 20_000 });
    assert.deepEqual([help.status, /缺省 client-required/.test(help.stdout)], [0, true], help.stderr);

    // 缺省方式：脚本 → 包内助手 → 假 app-server；按路由选模型，发送前在假索引里确认，返回精简摘要
    const res = run(['exec', '--primary', 'codex', '--task', 'debug', '只读分析']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '这一轮调用了 2 次工具。最后一条回复（全文）：FAKE-REPLY\n');
    assert.match(res.stderr, /模型：new-provider\/glm-5\.4（推理 high）· 来源：分工路由里的 debug/);
    assert.match(res.stderr, /会话：sess_fake_1 · 已在 ZCode 客户端的任务列表里确认/);
    const rows = requests();
    const started = rows.find((row) => row.started);
    assert.deepEqual([started.dispatched, started.depth, started.argv], ['codex', '1', ['app-server', '--stdio']], '防循环标记只传给目标进程');
    const send = rows.find((row) => row.method === 'session/send');
    assert.match(send?.params.content, /^【被派发的执行任务】[\s\S]*\n\n只读分析$/, '任务说明经协议传入，带执行者前言');
    // 假索引里没有这个会话 → 退出码 6 阻断，session/send 一次都不发
    makeZcodeIndex(home, work, [{ task_id: 'sess_other' }]);
    fs.rmSync(logFile, { force: true });
    const blocked = run(['exec', '--primary', 'codex', '--task', 'debug', '只读分析']);
    assert.deepEqual([blocked.status, blocked.stdout.trim(), /阻断（conversation_not_persisted）/.test(blocked.stderr), requests().some((row) => row.method === 'session/send')], [6, '', true, false], blocked.stderr);
    // 入口身份：缺失 / 不合法 → 脚本就拦下（退出码 2），助手与 app-server 一次都不启动；与路由里的主 Agent 不一致 → 助手阻断（退出码 6），任务不发出
    makeZcodeIndex(home, work, [{}]);
    fs.rmSync(logFile, { force: true });
    for (const args of [['exec', '--task', 'debug', '只读分析'], ['exec', '--primary', 'claude', '--task', 'debug', '只读分析']]) {
      const noIdentity = run(args);
      assert.deepEqual([noIdentity.status, noIdentity.stdout, /缺少 --primary/.test(noIdentity.stderr), requests().length], [2, '', true, 0], args.join(' '));
    }
    const mismatch = run(['exec', '--primary', 'zcode', '--task', 'debug', '只读分析']);
    assert.deepEqual([mismatch.status, mismatch.stdout.trim(), /not_primary_agent|调用方校验/.test(mismatch.stderr), requests().some((row) => row.method === 'session/send')], [6, '', true, false], mismatch.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 假 node：被调用去运行统一派发入口（native-dispatch-cli.mjs）时按 FAKE_ENTRY_CODE 退出，回显每个参数、把 --prompt-file 指向的文件内容也打出来；
// 其它调用照旧回显参数与环境标记
const entryAwareStub = '#!/bin/sh\ncase "$1" in *native-dispatch-cli.mjs)\n  printf \'ENTRY<<%s>>\\n\' "$@"\n  while [ $# -gt 0 ]; do if [ "$1" = "--prompt-file" ]; then printf \'PROMPT<<%s>>\\n\' "$(cat "$2")"; fi; shift; done\n  echo "entry-stderr-line" >&2\n  exit "${FAKE_ENTRY_CODE:-0}";; esac\n' + echoStub;

test('skills-installer: Codex 派发脚本缺省（client-required）整条路走同目录的统一派发入口（任务说明经临时文件、主 Agent 由入口从同一个路由文件读、不回退）；入口身份 --primary 由调用方给出并透传（缺失 / 不合法 → 参数错误，什么都不启动）；显式 --board-visible 才是旧的 codex exec 并带环境标记与任务前言（假 node / 假 codex 只回显参数，HOME 指向沙箱）', { skip: !hasCommand('bash') || !hasCommand('python3') }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    createSkillsInstaller({ home, primaryAgent: () => 'antigravity', dispatchPlan: () => ({ implement: { agent: 'codex', model: 'gpt-plan', effort: 'high' } }) })
      .install({ items: ['delegate-to-codex'], memoryDir });
    const scripts = path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'skills', 'delegate-to-codex', 'scripts');
    const script = path.join(scripts, 'codex-dispatch.sh');
    assert.deepEqual([spawnSync('bash', ['-n', script], { encoding: 'utf8' }).status], [0], '脚本语法正确');
    const node = path.join(home, 'bin', 'node');
    fs.mkdirSync(path.dirname(node));
    fs.writeFileSync(node, entryAwareStub, { mode: 0o755 });
    const codex = path.join(home, 'fake-codex.sh');
    fs.writeFileSync(codex, echoStub, { mode: 0o755 });
    const run = (args, env = {}, input) => spawnSync('bash', [script, ...args], { cwd: home, encoding: 'utf8', input, timeout: 20_000, env: { ...CLEAN_ENV, HOME: home, AGENT_BOARD_NODE: node, CODEX_BIN: codex, AGENT_BOARD_DISPATCH_DEPTH: '', CODEX_DISPATCH_MODEL: '', CODEX_DISPATCH_EFFORT: '', ...env } });
    const entryArgs = (result) => result.stdout.split('\n').filter((line) => line.startsWith('ENTRY<<')).map((line) => line.slice('ENTRY<<'.length, -2)).join(' ');
    const promptOf = (result) => /PROMPT<<([\s\S]*)>>\n/.exec(result.stdout)?.[1] ?? null;

    // 1) 缺省：入口收到 dispatch --target codex --task … --workspace … --plan-file <同目录路由> --prompt-file <临时文件> --visibility client-required，模型与强度按路由解析后交给入口；
    //    任务说明（带前言）只在临时文件里、用完即删；不起 codex exec；脚本自己不往入口的环境里塞防循环标记。
    //    入口身份不是脚本从路由里读出来自报的，而是调用方经 --primary 给出的固定身份：脚本原样透传（--primary antigravity），入口再与路由核对
    const ok = run(['exec', '--primary', 'antigravity', '--task', 'implement', '只读分析']);
    assert.equal(ok.status, 0, ok.stderr);
    const args = entryArgs(ok);
    assert.ok(args.startsWith(`${scripts}/native-dispatch-cli.mjs dispatch --target codex --primary antigravity --task implement `), args);
    // 插件目录里的那一份：路由在插件根（scripts → delegate-to-codex → skills 再上一级），不在脚本同目录
    for (const part of [`--workspace ${fs.realpathSync.native(home)}`, `--plan-file ${path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'dispatch-plan.json')}`, '--prompt-file ', '--visibility client-required', '--model gpt-plan', '--effort high']) assert.ok(args.includes(part), `${part} 缺失：${args}`);
    assert.equal(args.includes('--write'), false);
    assert.equal(args.includes('--primary antigravity'), true, '入口身份经 --primary 透传给入口（不从路由里读、不由任务说明自报）');
    assert.equal(promptOf(ok), `${PS_PREAMBLE}\n\n只读分析`, '任务说明（带执行者前言）经临时文件传给入口');
    assert.equal(ok.stdout.includes('ARG<<'), false, '缺省方式不起 codex exec');
    assert.equal(ok.stdout.includes('ENV:'), false);
    const promptFile = /--prompt-file (\S+)/.exec(args)?.[1];
    assert.deepEqual([Boolean(promptFile), promptFile ? fs.existsSync(promptFile) : null], [true, false], '临时任务说明文件已清理');
    assert.equal(ok.stdout.includes('entry-stderr-line'), false, '入口的标准错误不进标准输出');
    // 2) 不带 --task、没有模型：同样走入口（缺省 implement，不指定模型）；从标准输入传入任务说明也经临时文件
    const plain = run(['exec', '--primary', 'antigravity'], {}, 'read-only task');
    assert.deepEqual([plain.status, /--task implement /.test(entryArgs(plain)), entryArgs(plain).includes('--model'), plain.stdout.includes('ARG<<'), promptOf(plain)], [0, true, false, false, `${PS_PREAMBLE}\n\nread-only task`], plain.stderr);
    // 3) --write：入口带 --write，标准输入提示只开放工作区
    const written = run(['exec', '--primary', 'antigravity', '--write', '--cwd', home, '可写任务']);
    assert.deepEqual([written.status, entryArgs(written).includes('--write'), /Notice: 缺省方式的可写线程只开放工作区这一个目录/.test(written.stderr)], [0, true, true], written.stderr);
    // 4) 入口的退出码原样往外传：阻断 6 / 参数错误 2 / 发出后失败 1 / 被中断 130，都不回退到 codex exec
    for (const code of ['6', '2', '1', '130']) {
      const res = run(['exec', '--primary', 'antigravity', '只读分析'], { FAKE_ENTRY_CODE: code });
      assert.deepEqual([res.status, res.stdout.includes('ARG<<'), res.stdout.includes('ENTRY<<')], [Number(code), false, true], `退出码 ${code}`);
    }
    // 5) --out：入口的标准输出既打印又写进文件，退出码取入口的
    const outFile = path.join(home, 'nested', 'last-message.md');
    const teed = run(['exec', '--primary', 'antigravity', '--out', outFile, '只读分析'], { FAKE_ENTRY_CODE: '6' });
    assert.deepEqual([teed.status, fs.existsSync(outFile), fs.readFileSync(outFile, 'utf8').includes('ENTRY<<'), fs.readFileSync(outFile, 'utf8').includes('entry-stderr-line')], [6, true, true, false]);
    // 6) 找不到 Node：缺省方式阻断（6，不回退）
    const noNode = run(['exec', '--primary', 'antigravity', '只读分析'], { AGENT_BOARD_NODE: path.join(home, 'nope', 'node'), PATH: '/usr/bin:/bin' });
    assert.deepEqual([noNode.status, noNode.stdout, /Node binary not found/.test(noNode.stderr), /阻断，不回退/.test(noNode.stderr)], [6, '', true, true], noNode.stderr);
    // 7) 只在 --board-visible 下支持的：resume / review / --worktree / --ephemeral / 自定义 --sandbox → 说明原因并以 1 退出，什么都不起
    for (const [argv, why] of [
      [['resume', '--primary', 'antigravity', '--last', 'hi'], /续跑旧会话（resume） 只在显式 --board-visible/],
      [['review', '--primary', 'antigravity', '--uncommitted'], /codex review 只在显式 --board-visible/],
      [['exec', '--primary', 'antigravity', '--worktree', 'hi'], /--worktree 只在显式 --board-visible/],
      [['exec', '--primary', 'antigravity', '--ephemeral', 'hi'], /--ephemeral 只在显式 --board-visible/],
      [['exec', '--primary', 'antigravity', '--sandbox', 'danger-full-access', 'hi'], /自定义 --sandbox 只在显式 --board-visible/],
    ]) {
      const res = run(argv);
      assert.deepEqual([res.status, res.stdout, why.test(res.stderr)], [1, '', true], argv.join(' '));
    }
    // 8) 显式 --board-visible：旧的 codex exec——子进程拿到 AGENT_BOARD_DISPATCHED = 调用方经 --primary 声明并与路由核对过的入口身份、层数 +1；任务说明带前言；不调入口
    const legacy = run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello'], { AGENT_BOARD_DISPATCH_DEPTH: '0' });
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.match(legacy.stdout, /ARG<<exec>>\n/);
    assert.match(legacy.stdout, /ARG<<-m>>\nARG<<gpt-plan>>\n/, '模型仍按路由解析');
    assert.match(legacy.stdout, /\nENV:antigravity:1\n/, '环境标记 = 调用方声明并与路由核对过的入口身份');
    assert.match(legacy.stdout, new RegExp(`ARG<<${PREAMBLE_HEAD}[^\\n]*\\n\\nhello>>\\n`), '任务说明前加了前言');
    assert.equal(legacy.stdout.includes('ENTRY<<'), false);
    // review 不带模式参数：macOS 自带的 bash 3.2 在 set -u 下把空数组当未定义变量，展开要写成 ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} 才不会在这里报错
    const reviewed = run(['review', '--primary', 'antigravity', '--board-visible', '--cwd', home], {}, 'check this');
    assert.deepEqual([reviewed.status, reviewed.stdout.includes('ARG<<review>>'), reviewed.stdout.includes('ARG<<->>')], [0, true, true], reviewed.stderr);
    // 8b) 入口身份：缺失 / 不合法 / 没有值 → 参数错误（退出码 2），不进入口、不起 codex exec（exec / resume / review 一样）；
    //     大小写与首尾空白规范化后透传；路由读不到时缺省方式照旧交给入口判断（脚本不抢着拦），旧方式则在脚本里核对并阻断
    for (const argv of [['exec', 'hi'], ['exec', '--primary', 'claude', 'hi'], ['exec', '--primary', '', 'hi'], ['exec', '--primary', '   ', 'hi'], ['exec', '--primary'], ['resume', '--last', '--board-visible', 'hi'], ['review', '--board-visible', '--cwd', home], ['exec', '--board-visible', 'hi']]) {
      const res = run(argv);
      assert.deepEqual([res.status, res.stdout, /缺少 --primary/.test(res.stderr), /不是操作系统级鉴权/.test(res.stderr)], [2, '', true, true], argv.join(' '));
    }
    assert.equal(entryArgs(run(['exec', '--primary', ' Antigravity ', '--task', 'implement', 'hi'])).includes('--primary antigravity'), true, '规范化后透传');
    const mismatch = run(['exec', '--primary', 'zcode', '--board-visible', 'hi']);
    assert.deepEqual([mismatch.status, mismatch.stdout, /与分工路由里的主 Agent（antigravity）不一致/.test(mismatch.stderr)], [6, '', true], mismatch.stderr);
    const planFile = path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'dispatch-plan.json');
    const planText = fs.readFileSync(planFile, 'utf8');
    fs.rmSync(planFile);
    assert.deepEqual([run(['exec', '--primary', 'antigravity', 'hi']).status, entryArgs(run(['exec', '--primary', 'antigravity', 'hi'])).includes('dispatch --target codex --primary antigravity ')], [0, true], '路由读不到：缺省方式照旧透传给入口');
    const noRoute = run(['exec', '--primary', 'antigravity', '--board-visible', 'hi']);
    assert.deepEqual([noRoute.status, noRoute.stdout, /主 Agent（unknown）不一致/.test(noRoute.stderr)], [6, '', true], noRoute.stderr);
    fs.writeFileSync(planFile, planText);
    // 9) 技能包里没有入口（旧版装出来的）：缺省方式阻断（退出码 6，不回退）；--board-visible 照旧 codex exec
    fs.rmSync(path.join(scripts, 'native-dispatch-cli.mjs'));
    const blocked = run(['exec', '--primary', 'antigravity', '--task', 'implement', '只读分析']);
    assert.deepEqual([blocked.status, blocked.stdout, /没找到统一派发入口/.test(blocked.stderr), /阻断，不回退/.test(blocked.stderr)], [6, '', true, true], blocked.stderr);
    const legacyNoEntry = run(['exec', '--primary', 'antigravity', '--board-visible', '--task', 'implement', 'hello']);
    assert.deepEqual([legacyNoEntry.status, legacyNoEntry.stdout.includes('ARG<<exec>>')], [0, true], legacyNoEntry.stderr);
    // 10) 被派发出来的会话里：缺省方式同样被拒绝（不进入口）
    const refused = run(['exec', '--primary', 'antigravity', '只读分析'], { AGENT_BOARD_DISPATCHED: 'antigravity' });
    assert.deepEqual([refused.status, refused.stdout, /本身就是被派发来的执行者（AGENT_BOARD_DISPATCHED=antigravity）/.test(refused.stderr)], [1, '', true]);
    // 11) 用法与未知子命令
    assert.deepEqual([run(['--help']).status, run(['bogus']).status, /codex-dispatch\.sh exec --primary <codex\|zcode\|gemini\|antigravity> --board-visible/.test(run(['--help']).stdout)], [0, 1, true]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: Codex 派发技能包带上统一派发入口 native-dispatch-cli.mjs 与它的全部传递依赖（两个安装位置各一份，与看板里的源码一致，不多不少）', () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    createSkillsInstaller({ home }).install({ items: ['delegate-to-codex'], memoryDir });
    const source = fs.readFileSync(new URL('../native-dispatch-cli.mjs', import.meta.url), 'utf8');
    // 入口直接 import 到的仓库模块
    const direct = new Set();
    for (const [, name] of source.matchAll(/(?:from\s*|import\s*\(\s*)['"]\.\/([^'"]+)['"]/g)) direct.add(name);
    assert.deepEqual([...direct].sort(), ['agent-registry.mjs', 'codex-protocol-dispatch.mjs', 'desktop-index.mjs', 'dispatch-trust.mjs', 'gemini-protocol-dispatch.mjs', 'locate.mjs', 'native-dispatch.mjs', 'zcode-adapter.mjs']);
    for (const base of [path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'skills'), path.join(home, '.agents', 'skills')]) {
      const scripts = path.join(base, 'delegate-to-codex', 'scripts');
      assert.equal(fs.readFileSync(path.join(scripts, 'native-dispatch-cli.mjs'), 'utf8'), source, base);
      // 传递闭包：入口 → 它 import 到的模块 → 这些模块 import 到的模块…每个都在包里，内容与仓库一致（整包安装，缺一个就跑不起来）
      const closure = cliClosure();
      assert.ok(closure.includes('protocol-client.mjs'), '闭包追到了入口没有直接 import 的模块');
      for (const name of closure) {
        assert.equal(fs.readFileSync(path.join(scripts, name), 'utf8'), fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'), `${base} ${name}`);
      }
      assert.deepEqual(fs.readdirSync(scripts).filter((name) => name.endsWith('.mjs')).sort(), closure, `${base}：包里的模块文件与传递闭包一致`);
      const md = fs.readFileSync(path.join(base, 'delegate-to-codex', 'SKILL.md'), 'utf8');
      assert.match(md, /缺省方式：原生会话 \+ 发送前确认（client-required）/);
      assert.match(md, /确认不了就阻断\*\*（退出码 6）/);
      assert.match(md, /显式兼容模式 `--board-visible`/);
      assert.match(md, /native-dispatch-cli\.mjs/);
      assert.match(md, /调用派发脚本必须带 `--primary <你的身份>`/, '技能说明写明入口身份');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('skills-installer: Codex 技能包整包安装后，在独立的安装目录里只靠包内文件就能跑通缺省的 client-required 派发（真实 node + 假 codex app-server + 假 HOME 桌面目录；不读仓库源码、不启动真的 Agent）', { skip: !hasCommand('bash') || !hasCommand('python3') || !hasSqlite }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    createSkillsInstaller({ home, primaryAgent: () => 'antigravity', dispatchPlan: () => ({ implement: { agent: 'codex', model: 'gpt-plan', effort: 'high' } }) })
      .install({ items: ['delegate-to-codex'], memoryDir });
    const scripts = path.join(home, '.agents', 'skills', 'delegate-to-codex', 'scripts');
    // 假的 codex 命令行：壳脚本把 app-server 转给假服务端；假 HOME 的桌面目录预先收录假服务端将要报的线程 ID
    const work = path.join(home, 'work');
    fs.mkdirSync(work, { recursive: true });
    const fakeCodex = path.join(home, 'fake-codex.sh');
    fs.writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(FAKE_CODEX_SERVER)}" "$@"\n`, { mode: 0o755 });
    makeCodexIndex(home, work, [{}]);
    const logFile = path.join(home, 'fake.log');
    // 记录目录与任务说明的临时文件都落在沙箱里（TMPDIR）
    const env = { ...CLEAN_ENV, HOME: home, TMPDIR: home, AGENT_BOARD_NODE: process.execPath, CODEX_BIN: fakeCodex, FAKE_LOG: logFile, CODEX_DISPATCH_MODEL: '', CODEX_DISPATCH_EFFORT: '' };
    const run = (args) => spawnSync('bash', [path.join(scripts, 'codex-dispatch.sh'), ...args], { cwd: work, encoding: 'utf8', env, timeout: 20_000 });
    const requests = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

    // 入口单独运行：--help 能用（只靠包内文件）
    const help = spawnSync(process.execPath, [path.join(scripts, 'native-dispatch-cli.mjs'), '--help'], { encoding: 'utf8', env, timeout: 20_000 });
    assert.deepEqual([help.status, /client-required/.test(help.stdout)], [0, true], help.stderr);

    // 缺省方式：脚本 → 包内入口 → 假 codex app-server；按路由选模型与强度，发送前在假目录里确认，返回精简摘要
    const res = run(['exec', '--primary', 'antigravity', '--task', 'implement', '只读分析']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '这一轮：1 条回复、1 次命令执行。最后一条回复（全文）：FAKE-REPLY\n');
    assert.match(res.stderr, /会话：11111111-1111-4111-8111-111111111111 · 已在目标客户端的列表里确认/);
    const rows = requests();
    const started = rows.find((row) => row.started);
    assert.deepEqual([started.dispatched, started.depth, started.argv], ['antigravity', '1', ['app-server']], '防循环标记只传给目标进程');
    const thread = rows.find((row) => row.method === 'thread/start');
    assert.deepEqual([fs.realpathSync.native(thread.params.cwd) === fs.realpathSync.native(work), thread.params.model, thread.params.sandbox, thread.params.approvalPolicy, thread.params.ephemeral], [true, 'gpt-plan', 'read-only', 'never', false]);
    const send = rows.find((row) => row.method === 'turn/start');
    assert.deepEqual([send.params.input, send.params.sandboxPolicy, send.params.approvalPolicy, send.params.effort, send.params.model], [[{ type: 'text', text: `${PS_PREAMBLE}\n\n只读分析` }], { type: 'readOnly', networkAccess: false }, 'never', 'high', 'gpt-plan'], '任务说明经协议传入，带执行者前言；只读沙箱');
    assert.equal(rows.some((row) => row.method === 'turn/interrupt'), false);
    assert.equal(fs.readdirSync(home).some((name) => /^codex-dispatch\./.test(name)), false, '任务说明的临时文件已清理');
    // 假目录里没有这个线程 → 退出码 6 阻断，turn/start 一次都不发
    makeCodexIndex(home, work, [{ thread_id: '22222222-2222-4222-8222-222222222222' }]);
    fs.rmSync(logFile, { force: true });
    const blocked = run(['exec', '--primary', 'antigravity', '--task', 'implement', '只读分析']);
    assert.deepEqual([blocked.status, blocked.stdout.trim(), /阻断（conversation_not_persisted）/.test(blocked.stderr), requests().some((row) => row.method === 'turn/start')], [6, '', true, false], blocked.stderr);
    // 入口身份：缺失 → 脚本就拦下（退出码 2），入口与 app-server 一次都不启动；与路由里的主 Agent 不一致 → 入口阻断（退出码 6），不起 app-server、不发 turn/start
    makeCodexIndex(home, work, [{}]);
    fs.rmSync(logFile, { force: true });
    const noIdentity = run(['exec', '--task', 'implement', '只读分析']);
    assert.deepEqual([noIdentity.status, noIdentity.stdout, /缺少 --primary/.test(noIdentity.stderr), fs.existsSync(logFile)], [2, '', true, false], noIdentity.stderr);
    const mismatch = run(['exec', '--primary', 'zcode', '--task', 'implement', '只读分析']);
    assert.deepEqual([mismatch.status, mismatch.stdout.trim(), /not_primary_agent|调用方校验/.test(mismatch.stderr), fs.existsSync(logFile)], [6, '', true, false], mismatch.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
