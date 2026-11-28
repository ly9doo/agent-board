/**
 * memory-config.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 全部在临时主目录里进行，不触碰真实的 ~/.codex、~/.gemini、~/.ai-memory。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UserError, START_MARK, END_MARK,
  renderConventionBlock, renderMemoryIndex, locateBlocks, inspectInstruction, applyBlock, commitInstruction, createMemoryConfig,
} from '../memory-config.mjs';

const DIR = '/tmp/sandbox/ai-memory';
const exists = (target) => fs.existsSync(target);
const created = [];
process.on('exit', () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
};

function sandbox() {
  const home = tempDir('agent-board-test-');
  fs.mkdirSync(path.join(home, 'proj', '.git'), { recursive: true });
  fs.mkdirSync(path.join(home, 'workspace', 'app'), { recursive: true });
  fs.writeFileSync(path.join(home, 'workspace', 'app', 'package.json'), '{}');
  fs.mkdirSync(path.join(home, 'plain'));
  fs.mkdirSync(path.join(home, '.zcode', 'v2'), { recursive: true });
  fs.writeFileSync(path.join(home, '.zcode', 'v2', 'setting.json'), JSON.stringify({
    recentProjects: [path.join(home, 'proj')],
    lastWorkspaceSession: [{ kind: 'folder', workspacePath: path.join(home, 'workspace'), workspacePurpose: 'test' }],
    unrelatedSecretLike: 'SHOULD-NOT-LEAK',
  }));
  return home;
}

function setup(home, boardDir = tempDir('agent-board-board-')) {
  let changed = 0;
  const config = createMemoryConfig({ home, boardDir, taskWorkspaces: () => [], onMemoryDirChanged: () => { changed += 1; } });
  return { config, boardDir, changes: () => changed };
}

test('renderConventionBlock 以标记包裹，并引用记忆目录', () => {
  const block = renderConventionBlock(DIR);
  assert.ok(block.startsWith(START_MARK));
  assert.ok(block.endsWith(END_MARK));
  assert.ok(block.includes(DIR));
  assert.match(renderMemoryIndex(DIR, ['portal']), /\[projects\/portal\.md\]\(projects\/portal\.md\)/);
});

test('inspectInstruction：缺失 / 手工 / 托管且最新 / 托管但过期 / 损坏', () => {
  assert.equal(inspectInstruction('', DIR).state, 'absent');
  assert.equal(inspectInstruction('# 规则\n', DIR).state, 'absent');
  assert.equal(inspectInstruction('# 规则\n读取 /Users/x/.ai-memory/MEMORY.md\n', DIR).state, 'manual');
  const fresh = applyBlock('# 规则\n', renderConventionBlock(DIR));
  assert.deepEqual(inspectInstruction(fresh, DIR), { state: 'managed', upToDate: true });
  assert.deepEqual(inspectInstruction(fresh, '/tmp/sandbox/other'), { state: 'managed', upToDate: false });
  for (const text of [`${START_MARK}\n只剩开始标记\n`, `${END_MARK}\n只有结束标记\n`, `a${START_MARK}\nb${START_MARK}\nc${END_MARK}\n`]) {
    assert.equal(inspectInstruction(text, DIR).state, 'broken');
  }
});

test('applyBlock：追加到末尾、幂等、跟随原文件的换行符', () => {
  const block = renderConventionBlock(DIR);
  const first = applyBlock('# 我的全局规则\n\n- 保持简洁\n', block);
  assert.ok(first.startsWith('# 我的全局规则\n\n- 保持简洁\n\n'));
  assert.ok(first.endsWith(`${END_MARK}\n`));
  assert.equal(applyBlock(first, block), first, '第二次写入结果不变');
  assert.equal(applyBlock('', block), `${block}\n`);
  const crlf = applyBlock('# 规则\r\n- 条目\r\n', block);
  assert.equal(crlf.replace(/\r\n/g, '').includes('\n'), false, 'CRLF 文件不应混入裸 LF');
  assert.equal(inspectInstruction(crlf, DIR).upToDate, true);
});

test('applyBlock：原位替换并去掉重复块，前后内容原样保留；标记块不成对时拒绝', () => {
  const block = renderConventionBlock(DIR);
  const out = applyBlock(`# 标题\n\n${START_MARK}\n旧内容\n${END_MARK}\n\n- 其他规则\n`, block);
  assert.ok(out.startsWith('# 标题\n\n'));
  assert.ok(out.endsWith('\n\n- 其他规则\n'));
  assert.equal(out.includes('旧内容'), false);
  assert.equal(locateBlocks(out).blocks.length, 1);
  const dedup = applyBlock(`${START_MARK}\n旧一\n${END_MARK}\n中间\n${START_MARK}\n旧二\n${END_MARK}\n`, block);
  assert.equal(locateBlocks(dedup).blocks.length, 1);
  assert.ok(dedup.includes('\n中间\n'));
  assert.throws(() => applyBlock(`${START_MARK}\n孤立开始\n`, block), UserError);
  assert.throws(() => applyBlock(`${END_MARK}\n孤立结束\n`, block), UserError);
});

test('commitInstruction：首次修改留 .bak 且不再覆盖；内容相同不写；新建文件不备份', () => {
  const dir = tempDir('agent-board-commit-');
  const file = path.join(dir, 'AGENTS.md');
  fs.writeFileSync(file, '# 原文\n');
  assert.equal(commitInstruction(file, applyBlock('# 原文\n', renderConventionBlock(DIR))).outcome, 'updated');
  assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), '# 原文\n', '.bak 是工具介入前的原文');
  const changed = applyBlock(fs.readFileSync(file, 'utf8'), renderConventionBlock('/tmp/sandbox/changed'));
  assert.equal(commitInstruction(file, changed).outcome, 'updated');
  assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), '# 原文\n', '.bak 不被第二次修改覆盖');
  assert.equal(commitInstruction(file, changed).outcome, 'unchanged');
  const created = commitInstruction(path.join(dir, 'CLAUDE.md'), applyBlock('', renderConventionBlock(DIR)));
  assert.deepEqual([created.outcome, created.backup], ['created', null]);
  assert.equal(exists(path.join(dir, 'CLAUDE.md.bak')), false);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp-')), [], '不残留临时文件');
});

test('路径白名单：拒绝相对路径、..、主目录外、敏感目录', () => {
  const home = sandbox();
  const { config } = setup(home);
  const policy = config.policy;
  for (const bad of ['proj', '', '   ', '~/../etc', '/etc', '/', '~/.ssh/keys', '~/.codex/x', '/Users/nope/../../etc', '~/.ai-memory/../../etc']) {
    assert.equal(policy.resolveMemoryDir(bad).ok, false, `记忆目录应拒绝：${JSON.stringify(bad)}`);
    assert.equal(policy.resolveProjectDir(bad).ok, false, `项目目录应拒绝：${JSON.stringify(bad)}`);
  }
  assert.equal(policy.resolveMemoryDir('~/.ai-memory').ok, true);
  assert.equal(policy.resolveMemoryDir(path.join(home, 'new-dir')).ok, true, '允许新建最后一级目录');
  assert.equal(policy.resolveMemoryDir(path.join(home, 'a', 'b', 'c')).ok, false, '不一次创建多级');
  assert.equal(policy.resolveProjectDir(path.join(home, 'proj')).ok, true);
  assert.equal(policy.resolveProjectDir(path.join(home, 'workspace')).ok, true, '一级子目录带项目标志也算项目目录');
  assert.equal(policy.resolveProjectDir(path.join(home, 'plain')).ok, false, '没有项目标志的目录必须来自可信列表');
  assert.equal(policy.resolveProjectDir(path.join(home, 'plain'), true).ok, true);
  assert.equal(policy.resolveProjectDir(path.join(home, 'proj', '.git')).ok, false);
  fs.symlinkSync('/etc', path.join(home, 'link'));
  assert.equal(policy.resolveProjectDir(path.join(home, 'link', 'private')).ok, false, '符号链接指到主目录外');
  assert.equal(policy.resolveMemoryDir(path.join(home, 'link', 'newdir')).ok, false);
});

test('init-memory：只补缺失部分，重复执行不改动已有文件', () => {
  const home = sandbox();
  const { config, changes } = setup(home);
  assert.deepEqual(config.apply({ action: 'init-memory' }).map((item) => item.outcome), ['created', 'created', 'created']);
  const memoryMd = path.join(home, '.ai-memory', 'MEMORY.md');
  const text = fs.readFileSync(memoryMd, 'utf8');
  assert.match(text, /AI Shared Memory/);
  assert.equal(exists(path.join(home, '.ai-memory', 'projects')), true);
  assert.deepEqual(config.apply({ action: 'init-memory' }).map((item) => item.outcome), ['unchanged']);
  assert.equal(fs.readFileSync(memoryMd, 'utf8'), text, '已存在的 MEMORY.md 不被覆盖');
  assert.equal(changes(), 2);
});

test('write-global：保留原文并备份；标记块损坏时拒绝', () => {
  const home = sandbox();
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '# Global Instructions\n\n手工写的规则 /Users/x/.ai-memory/\n');
  const { config } = setup(home);
  assert.equal(config.inspect().targets.codex.state, 'manual');
  assert.equal(config.inspect().targets.codex.action, 'adopt', '手工写过的约定可追加托管块');
  const [result] = config.apply({ action: 'write-global', target: 'codex' });
  assert.deepEqual([result.outcome, result.backup], ['updated', path.join(home, '.codex', 'AGENTS.md.bak')]);
  const after = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.ok(after.startsWith('# Global Instructions\n\n手工写的规则 /Users/x/.ai-memory/\n'));
  assert.ok(after.endsWith(`${END_MARK}\n`));
  assert.deepEqual([config.inspect().targets.codex.state, config.inspect().targets.codex.action], ['managed', null]);
  assert.equal(config.apply({ action: 'write-global', target: 'codex' })[0].outcome, 'unchanged');
  assert.equal(config.apply({ action: 'write-global', target: 'antigravity' })[0].outcome, 'created');  assert.equal(exists(path.join(home, '.gemini', 'GEMINI.md')), true);
  fs.writeFileSync(path.join(home, '.gemini', 'GEMINI.md'), `${START_MARK}\n损坏\n`);
  const broken = config.apply({ action: 'write-global', target: 'antigravity' })[0];
  assert.equal(broken.outcome, 'failed');
  assert.equal(fs.readFileSync(path.join(home, '.gemini', 'GEMINI.md'), 'utf8'), `${START_MARK}\n损坏\n`);
});

test('write-projects：按项目 × 文件逐项反馈，不可写的目标跳过', () => {
  const home = sandbox();
  const { config } = setup(home);
  const proj = path.join(home, 'proj');
  const results = config.apply({ action: 'write-projects', projects: [proj], files: ['agents', 'claude'] });
  assert.deepEqual(results.map((item) => [item.file, item.outcome]), [
    [path.join(proj, 'AGENTS.md'), 'created'],
    [path.join(proj, 'CLAUDE.md'), 'created'],
  ]);
  const mixed = config.apply({ action: 'write-projects', projects: [path.join(home, 'plain'), '/etc', 'proj/../plain'], files: ['agents'] });
  assert.deepEqual(mixed.map((item) => item.outcome), ['skipped', 'skipped', 'skipped']);
  assert.throws(() => config.apply({ action: 'write-projects', projects: [proj], files: ['config.toml'] }), UserError);
  assert.throws(() => config.apply({ action: 'write-global', target: 'zcode' }), UserError);
  assert.throws(() => config.apply({ action: 'format-disk' }), UserError);
});

test('inspect：三端检测、最近项目，且只输出 setting.json 里的项目路径', () => {
  const home = sandbox();
  fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'rules', 'shared-memory.md'), '读取 /Users/x/.ai-memory/MEMORY.md');
  const { config } = setup(home);
  const info = config.inspect();
  assert.equal(JSON.stringify(info).includes('SHOULD-NOT-LEAK'), false, 'setting.json 的其他字段不得输出');
  assert.deepEqual([info.targets.antigravity.plugin.hasConvention, info.targets.antigravity.plugin.enabled, info.targets.antigravity.gemini.needed], [true, true, false]);
  assert.deepEqual([info.targets.antigravity.gemini.state, info.targets.antigravity.gemini.action], ['absent', null]);
  assert.deepEqual([info.targets.codex.state, info.targets.zcode.global.exists], ['absent', false]);
  assert.deepEqual([info.memory.exists, info.memory.missing], [false, ['dir', 'memoryMd', 'projects']]);
  assert.deepEqual(info.projects.items.map((item) => [item.path, item.source, item.valid, item.marker]), [
    [path.join(home, 'proj'), 'recentProjects', true, '.git'],
    [path.join(home, 'workspace'), 'session', true, 'app/package.json'],
  ]);
  assert.equal(info.projects.setting.path, path.join(home, '.zcode', 'v2', 'setting.json'));
  // 页面手动输入的项目：带标志才算项目目录，与候选项目重复的不重复列出，相对路径直接忽略
  fs.mkdirSync(path.join(home, 'manual'), { recursive: true });
  fs.writeFileSync(path.join(home, 'manual', 'package.json'), '{}');
  fs.mkdirSync(path.join(home, 'plain'), { recursive: true });
  const withManual = config.inspect([path.join(home, 'manual'), path.join(home, 'plain'), path.join(home, 'proj'), 'relative/x']);
  assert.deepEqual(withManual.projects.items.map((item) => [path.basename(item.path), item.source, item.valid]), [
    ['proj', 'recentProjects', true],
    ['workspace', 'session', true],
    ['manual', 'manual', true],
    ['plain', 'manual', false],
  ]);
});

test('set-memory-dir：保存到 config.json、通知缓存失效；越界路径报错且不落盘', () => {
  const home = sandbox();
  fs.mkdirSync(path.join(home, 'Documents'), { recursive: true });
  const custom = path.join(home, 'Documents', 'ai-memory');
  const { config, boardDir, changes } = setup(home);
  assert.equal(config.apply({ action: 'set-memory-dir', dir: '~/Documents/ai-memory' })[0].outcome, 'updated');
  assert.deepEqual([config.memoryDir(), config.memoryIndexPath(), changes()], [custom, path.join(custom, 'MEMORY.md'), 1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), { memoryDir: custom });
  assert.throws(() => config.apply({ action: 'set-memory-dir', dir: '/etc' }), UserError);
  assert.equal(config.memoryDir(), custom);
  const reloaded = setup(home, boardDir).config;
  assert.deepEqual([reloaded.memoryDir(), reloaded.inspect().settingsError], [custom, null]);
  fs.writeFileSync(path.join(boardDir, 'config.json'), JSON.stringify({ memoryDir: '/etc' }));
  const fallback = setup(home, boardDir).config;
  assert.deepEqual([fallback.memoryDir(), fallback.inspect().isDefault], [path.join(home, '.ai-memory'), true]);
  assert.match(fallback.inspect().settingsError, /无效/);
});
