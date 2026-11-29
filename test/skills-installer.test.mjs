import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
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

test('skills-installer: codex-dispatch.ps1 按插件根 dispatch-plan.json 的任务路由取模型与推理强度（--task），命令行 / 环境变量 / 旧版偏好依次优先；沙箱里用假的 codex 验证，不启动真的 Agent', { skip: needsPowerShell }, () => {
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

    const stub = writeStub(home, 'fake-codex', ['CODEX_DISPATCH_MODEL'], 7);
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
    const routed = run(['exec', '--cwd', home, '--task', 'implement', 'hello']);
    assert.deepEqual([modelOf(routed), effortOf(routed)], ['gpt-plan', 'high'], '--task implement 取路由的模型与推理强度');
    assert.deepEqual(routed.argv, [...head, '-m', 'gpt-plan', '-c', 'model_reasoning_effort=high', ...tail, 'hello'], '参数与 bash 版一致，-m 与 -c model_reasoning_effort=… 按路由传');
    assert.deepEqual(routed.stdin, '', '提示词作为参数传入时不读标准输入');
    assert.deepEqual([modelOf(run(['exec', '--cwd', home, '--task', 'review', 'hello'])), effortOf(run(['exec', '--cwd', home, '--task', 'review', 'hello']))], [null, 'xhigh'], '路由里 model 为空串 = 不指定模型，只带强度');
    assert.deepEqual([modelOf(run(['exec', '--cwd', home, '--task', 'debug', 'hello'])), effortOf(run(['exec', '--cwd', home, '--task', 'debug', 'hello']))], ['gpt-6.1-sol', null], '任务派给 zcode 时不取它的路由，回落旧版偏好');
    assert.deepEqual([modelOf(run(['exec', '--cwd', home, 'hello'])), effortOf(run(['exec', '--cwd', home, 'hello']))], ['gpt-6.1-sol', null], '不带 --task 只用旧版偏好');
    assert.deepEqual([modelOf(run(['exec', '--cwd', home, '--task', 'implement', '--model', 'gpt-cli', 'hello'])), effortOf(run(['exec', '--cwd', home, '--task', 'implement', '--model', 'gpt-cli', 'hello']))], ['gpt-cli', 'high'], '--model 优先于路由（强度仍取路由）');
    assert.equal(effortOf(run(['exec', '--cwd', home, '--task', 'implement', '--effort', 'low', 'hello'])), 'low', '--effort 优先于路由');
    assert.deepEqual([modelOf(run(['exec', '--cwd', home, '--task', 'implement', 'hello'], { CODEX_DISPATCH_MODEL: 'env-m' })), effortOf(run(['exec', '--cwd', home, '--task', 'implement', 'hello'], { CODEX_DISPATCH_EFFORT: 'env-e' }))], ['env-m', 'env-e'], '环境变量优先于路由');
    const resumed = run(['resume', '--last', '--task', 'implement', 'hi']);
    assert.deepEqual([modelOf(resumed), effortOf(resumed)], ['gpt-plan', 'high'], 'resume 同样生效');
    assert.deepEqual(resumed.argv, ['exec', 'resume', '--all', '-m', 'gpt-plan', '-c', 'model_reasoning_effort=high', '--last', 'hi'], 'resume 的参数顺序与 bash 版一致');

    // 没有路由也没有旧版偏好：不带 -m（删掉两个文件）
    fs.rmSync(planFile);
    fs.rmSync(prefFile);
    assert.equal(modelOf(run(['exec', '--cwd', home, '--task', 'implement', 'hello'])), null, '没有路由、没有偏好文件时不带 -m');
    // 偏好文件坏了：不报错，也不带 -m
    fs.writeFileSync(prefFile, '{ not json');
    assert.equal(modelOf(run(['exec', '--cwd', home, 'hello'])), null);
    // 路由文件坏了：回落旧版偏好，不报错
    fs.writeFileSync(prefFile, dispatchPreferenceJson('codex', ['gpt-6.1-sol', 'gpt-5.6-sol']));
    fs.writeFileSync(planFile, '{ not json');
    assert.equal(modelOf(run(['exec', '--cwd', home, '--task', 'implement', 'hello'])), 'gpt-6.1-sol');

    // 提示词省略：由 codex 自己读标准输入，内容原样透传（含中文与换行）
    const piped = run(['exec', '--cwd', home], {}, '第一行\nsecond line\n');
    assert.deepEqual([piped.argv.at(-1), piped.stdin], ['-', '第一行\nsecond line\n']);
    // 可选项：--write 切到 workspace-write 并挂载共享记忆目录；--worktree / --ephemeral / --out 原样传递。
    // 此时路由文件是坏的，所以模型回落到上面恢复的旧版偏好
    const written = run(['exec', '--cwd', home, '--write', '--worktree', '--ephemeral', '--out', path.join(home, 'last-message.md')]);
    assert.deepEqual(written.argv, ['exec', '-C', home, '-s', 'workspace-write', '--add-dir', memoryDir, '--worktree', '--ephemeral', '-m', 'gpt-6.1-sol', '-o', path.join(home, 'last-message.md'), ...tail, '-']);
    // review 子命令：切到 --cwd 再调用 codex review
    assert.deepEqual(run(['review', '--cwd', home, '--uncommitted']).argv, ['review', '--uncommitted', '-']);

    // 找不到 codex：明确报错并以 1 退出（PATH 只留系统目录，常见安装位置也指到不存在的目录）
    const missing = runPowerShell(script, ['exec'], { cwd: home, env: { ...baseEnv, CODEX_BIN: path.join(home, 'nope', 'codex.exe'), PATH: SYSTEM_PATH, APPDATA: path.join(home, 'no-roaming'), LOCALAPPDATA: path.join(home, 'no-local') } });
    assert.deepEqual([missing.status, /Codex CLI not found/.test(missing.stderr)], [1, true]);
    // 用法与未知子命令
    const usage = runPowerShell(script, ['bogus'], { cwd: home, env: baseEnv });
    assert.deepEqual([usage.status, /unknown subcommand/.test(usage.stderr), /codex-dispatch\.ps1 exec/.test(usage.stdout)], [1, true, true]);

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

test('skills-installer: zcode-dispatch.ps1 用 Node 运行安装目录里的 zcode.cjs，并把 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 指向内置提供方模板；沙箱里用假的 node 验证', { skip: needsPowerShell }, () => {
  const home = makeTempHome();
  try {
    const memoryDir = path.join(home, '.ai-memory');
    const installer = createSkillsInstaller({ home });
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

    // 默认只读（--mode plan）；提示词作为参数传给 zcode.cjs（--cwd 显式传入：PowerShell 会把临时目录的 8.3 短路径名还原成长名）。
    // 入口脚本就是被 node 运行的那一个：桩用 __filename 报告
    const plain = run(['exec', '--cwd', home, 'hello world']);
    assert.deepEqual([plain.script, plain.argv], [entry, [...common, '--prompt', 'hello world']]);
    assert.equal(plain.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, providerFile, '不建软链接：用环境变量把应用包内置模板的位置告诉 zcode.cjs');
    // --write 切到 --mode yolo；--max-turns 原样传递
    assert.deepEqual(run(['exec', '--cwd', home, '--write', '--max-turns', '3', 'do it']).argv, ['--cwd', home, '--mode', 'yolo', '--locale', 'zh-CN', '--no-color', '--max-turns', '3', '--prompt', 'do it']);
    // 续跑：--last → --continue；--session → --resume（都排在 --prompt 前面）
    assert.deepEqual(run(['resume', '--cwd', home, '--last', 'continue']).argv, [...common, '--continue', '--prompt', 'continue']);
    assert.deepEqual(run(['resume', '--cwd', home, '--session', 'sess_abc', 'continue']).argv, [...common, '--resume', 'sess_abc', '--prompt', 'continue']);
    // 提示词省略：从标准输入读全部内容，按 UTF-8 解码后作为 --prompt 传入（含中文与换行）
    const piped = run(['exec'], {}, '请先阅读 MEMORY.md\n第二行\n');
    assert.deepEqual(piped.argv.slice(-2), ['--prompt', '请先阅读 MEMORY.md\n第二行\n']);
    // --out：标准输出既打印又写进文件（UTF-8，无 BOM），退出码仍是假 node 的
    const savedFile = path.join(home, 'out', 'last-message.md');
    const saved = runPowerShell(script, ['exec', '--out', savedFile, 'hi'], { cwd: home, env: baseEnv });
    assert.equal(saved.status, 5, saved.stderr);
    assert.deepEqual([fs.readFileSync(savedFile, 'utf8'), fs.readFileSync(savedFile).subarray(0, 3).toString('hex')], ['stub output line\n中文输出：来自假 Agent\n', '737475'], '文件内容是假 node 的标准输出，没有 BOM');
    assert.match(saved.stdout, /stub output line/, '同时照常打印到标准输出');
    // 已经设置过 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 时不覆盖
    assert.equal(run(['exec', 'hi'], { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(home, 'custom', 'builtin.json') }).env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, path.join(home, 'custom', 'builtin.json'));
    // 没给 AGENT_BOARD_ZCODE_APP：在 %LOCALAPPDATA%\Programs\ZCode 下找安装目录
    const localApp = path.join(home, 'Local', 'Programs', 'ZCode');
    fs.cpSync(app, localApp, { recursive: true });
    const found = run(['exec', '--cwd', home, 'hi'], { AGENT_BOARD_ZCODE_APP: '', LOCALAPPDATA: path.join(home, 'Local') });
    assert.deepEqual([found.script, found.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE], [path.join(localApp, 'resources', 'glm', 'zcode.cjs'), path.join(localApp, 'resources', 'config', 'provider', 'zcode-builtin.json')]);
    // 找不到 ZCode：明确报错并以 1 退出
    const noApp = runPowerShell(script, ['exec', 'hi'], { cwd: home, env: { ...baseEnv, AGENT_BOARD_ZCODE_APP: path.join(home, 'nope'), LOCALAPPDATA: path.join(home, 'no-local'), ProgramFiles: path.join(home, 'no-pf') } });
    assert.deepEqual([noApp.status, /ZCode desktop app not found/.test(noApp.stderr)], [1, true]);
    // 找不到 Node：明确报错并以 1 退出
    const noNode = runPowerShell(script, ['exec', 'hi'], { cwd: home, env: { ...baseEnv, AGENT_BOARD_NODE: path.join(home, 'nope', 'node.exe'), PATH: SYSTEM_PATH } });
    assert.deepEqual([noNode.status, /Node binary not found/.test(noNode.stderr)], [1, true]);
    // resume 必须带 --session 或 --last；过长的提示词在 Windows 上放不进命令行
    assert.deepEqual([runPowerShell(script, ['resume', 'hi'], { cwd: home, env: baseEnv }).status, /resume requires/.test(runPowerShell(script, ['resume', 'hi'], { cwd: home, env: baseEnv }).stderr)], [1, true]);
    const tooLong = runPowerShell(script, ['exec', 'a'.repeat(31000)], { cwd: home, env: baseEnv });
    assert.deepEqual([tooLong.status, /too long/.test(tooLong.stderr)], [1, true]);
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
