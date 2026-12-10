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
  UserError, START_MARK, END_MARK, parseHandoff,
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

test('托管块里写着「按分工路由派活」——Codex / ZCode / Claude 当主 Agent 时靠这一条常驻指令去读 dispatch-plan.json 的 effective 再决定派不派', () => {
  const block = renderConventionBlock(DIR);
  assert.match(block, /\*\*按分工路由派活\*\*/);
  assert.match(block, /\.agents\/skills\/delegate-to-zcode\/scripts\/dispatch-plan\.json/);
  assert.match(block, /\.agents\/skills\/delegate-to-codex\/scripts\/dispatch-plan\.json/);
  assert.match(block, /插件根目录的 `dispatch-plan\.json`/);
  assert.match(block, /`primaryAgent` 是你、且环境变量里没有 `AGENT_BOARD_DISPATCHED` 时，你就是主 Agent/);
  assert.match(block, /用对应派发技能派出去，只派一层；路由给自己的自己做；用户当面指定了谁来做的听用户的/);
  // 各端写入的是同一段约定：Codex 与 ZCode 拿到的指令一样
  const home = sandbox();
  const { config } = setup(home);
  config.apply({ action: 'write-global', target: 'codex' });
  config.apply({ action: 'write-global', target: 'zcode' });
  const blockOf = (file) => fs.readFileSync(file, 'utf8').split('\n').find((line) => line.includes('**按分工路由派活**'));
  assert.equal(typeof blockOf(path.join(home, '.zcode', 'AGENTS.md')), 'string');
  assert.equal(blockOf(path.join(home, '.zcode', 'AGENTS.md')), blockOf(path.join(home, '.codex', 'AGENTS.md')));
});

test('托管块要求交接条目带日期时间，示例那一行按 HANDOFF_RE 解析得出时间——教各端怎么写与看板怎么解析放在一处', () => {
  const block = renderConventionBlock(DIR);
  assert.match(block, /- 2026-12-09 17:40:05 \[ZCode\]：关键结论…/);
  assert.match(block, /date "\+%Y-%m-%d %H:%M:%S"/);
  const example = parseHandoff('- 2026-12-09 17:40:05 [ZCode]：关键结论…');
  assert.deepEqual([example.date, example.time, example.tool], ['2026-12-09', '17:40:05', 'ZCode']);
  assert.match(renderMemoryIndex(DIR), /`YYYY-MM-DD HH:mm:ss` `\[工具\]`：结论/);
});

test('parseHandoff：只写日期的条日照旧解析、时间为 null；日期后写了时间的给出时分秒', () => {
  const dated = [
    '- `2026-12-09` `[Codex]`：测试共享账号归并',
    '- 2026-12-09 [ZCode]: 半角冒号与无反引号',
    '* 2026-12-08 [Antigravity]：星号列表符',
    '- 2026-12-09 [Codex]：17:40:05 之后的结论',
  ];
  for (const line of dated) assert.equal(parseHandoff(line)?.time, null, line);
  assert.deepEqual(parseHandoff(dated[0]), { date: '2026-12-09', time: null, tool: 'Codex', text: '测试共享账号归并' });
  assert.equal(parseHandoff(dated[3]).text, '17:40:05 之后的结论', '时间不在日期后面就只是正文');

  const timed = [
    '- `2026-12-09 17:40:05` `[ZCode]`：关键结论',
    '- 2026-12-09 17:40:05 [ZCode]：关键结论',
    '- `2026-12-09` `17:40:05` `[ZCode]`：关键结论',
    '- 2026-12-09T17:40:05 [ZCode]：关键结论',
    '- 2026-12-09 17:40 [ZCode]：关键结论',
  ];
  assert.deepEqual(timed.map((line) => parseHandoff(line)?.time), ['17:40:05', '17:40:05', '17:40:05', '17:40:05', '17:40'], '只写到分钟的照原样给分钟');
  for (const line of timed) {
    const parsed = parseHandoff(line);
    assert.deepEqual([parsed.date, parsed.tool, parsed.text], ['2026-12-09', 'ZCode', '关键结论'], line);
  }

  assert.equal(parseHandoff('正文里提到 2026-12-09 [Codex]：不算记录'), null);
  assert.equal(parseHandoff('- 2026-12-09 [Codex]'), null);
  assert.equal(parseHandoff('- 2026-12-09 17:40:05 没有工具标签：结论'), null);
});

test('setEffectivePlanProvider：镜像分工路由时带上四步实际分工（effective）；向导算不出来时沿用上一次的，换主 Agent 后作废', () => {
  const home = sandbox();
  const { config } = setup(home);
  config.apply({ action: 'install-skills', items: ['delegate-to-codex', 'delegate-to-zcode'] });
  let plan = { implement: { agent: 'zcode', model: 'glm-5.3', effort: null, customized: false }, debug: { agent: 'zcode', model: 'glm-5.4', effort: '', customized: true } };
  let broken = false;
  config.setEffectivePlanProvider(() => { if (broken) throw new Error('读日志失败'); return plan; });
  const planFiles = () => [
    path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'dispatch-plan.json'),
    ...['codex', 'zcode'].map((agent) => path.join(home, '.agents', 'skills', `delegate-to-${agent}`, 'scripts', 'dispatch-plan.json')),
  ];
  assert.deepEqual(planFiles().map(exists), [false, false, false], '没选主 Agent 时不凭空建路由文件');
  const results = config.apply({ action: 'set-primary-agent', agent: 'codex' });
  assert.ok(results.some((row) => row.rel === 'dispatch-plan.json' && row.outcome === 'created'));
  const effective = { orchestrate: null, implement: { agent: 'zcode', model: 'glm-5.3', effort: null, customized: false }, debug: { agent: 'zcode', model: 'glm-5.4', effort: null, customized: true }, review: null };
  assert.deepEqual(planFiles().map((file) => JSON.parse(fs.readFileSync(file, 'utf8')).effective), [effective, effective, effective], '三处镜像都带四步实际分工');
  assert.deepEqual(JSON.parse(fs.readFileSync(planFiles()[0], 'utf8')).tasks, { implement: null, debug: null, review: null }, 'tasks 仍只含手动调配过的，派发脚本照旧');
  // 向导这次算不出来：沿用上一次的结果，文件不动
  broken = true;
  assert.deepEqual(config.writeDispatchPlans().map((row) => row.outcome), ['unchanged', 'unchanged', 'unchanged']);
  // 实际分工变了（例如默认推荐随日志变化）：定时刷新时三处一起更新
  broken = false;
  plan = { ...plan, debug: { ...plan.debug, customized: false } };
  assert.deepEqual(config.writeDispatchPlans().map((row) => row.outcome), ['updated', 'updated', 'updated']);
  assert.equal(JSON.parse(fs.readFileSync(planFiles()[1], 'utf8')).effective.debug.customized, false);
  // 换了主 Agent：上一次的实际分工作废，向导又算不出来时先不带 effective
  broken = true;
  config.apply({ action: 'set-primary-agent', agent: 'zcode' });
  assert.equal(JSON.parse(fs.readFileSync(planFiles()[0], 'utf8')).primaryAgent, 'zcode');
  assert.equal('effective' in JSON.parse(fs.readFileSync(planFiles()[0], 'utf8')), false);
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
  // 符号链接指到主目录外。Windows 上建符号链接需要管理员权限或开发者模式，改用不需要权限的目录联接（junction）：lstat 同样把它认成符号链接
  if (process.platform === 'win32') fs.symlinkSync(tempDir('agent-board-outside-'), path.join(home, 'link'), 'junction');
  else fs.symlinkSync('/etc', path.join(home, 'link'));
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
  assert.throws(() => config.apply({ action: 'write-global', target: 'nope' }), UserError);
  assert.throws(() => config.apply({ action: 'format-disk' }), UserError);
});

test('write-global claude：Claude Code 的全局指令文件 ~/.claude/CLAUDE.md，与其它端同一套规则；同目录其它文件不碰，也不检测', () => {
  const home = sandbox();
  const { config } = setup(home);
  assert.deepEqual([config.inspect().targets.claude.state, config.inspect().targets.claude.path], ['absent', path.join(home, '.claude', 'CLAUDE.md')]);
  assert.deepEqual(config.inspect().agents.claude, { channel: 'file', state: 'absent', upToDate: false, action: 'write', note: null, file: { path: path.join(home, '.claude', 'CLAUDE.md'), exists: false, mtimeMs: null } }, '没装过 = 未接入，按钮是「写入约定」');
  assert.deepEqual(Object.keys(config.inspect().agents), ['antigravity', 'codex', 'zcode', 'claude']);
  assert.equal(exists(path.join(home, '.claude')), false);
  // 目录不存在：连同 ~/.claude 一起创建
  const [result] = config.apply({ action: 'write-global', target: 'claude' });
  assert.deepEqual([result.outcome, result.backup, result.file], ['created', null, path.join(home, '.claude', 'CLAUDE.md')]);
  assert.ok(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8').endsWith(`${END_MARK}\n`));
  assert.deepEqual([config.inspect().agents.claude.state, config.inspect().agents.claude.action], ['managed', null]);
  assert.equal(config.apply({ action: 'write-global', target: 'claude' })[0].outcome, 'unchanged');

  // 已有手写规则：原文保留、先备份、只追加托管块；同目录其它文件（含凭据）原样不动，内容也不出现在检测结果里
  const other = sandbox();
  fs.mkdirSync(path.join(other, '.claude', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(other, '.claude', 'CLAUDE.md'), '# 我的规则\n\n回答尽量简短。\n');
  const untouched = JSON.stringify({ token: 'SHOULD-NOT-LEAK' });
  fs.writeFileSync(path.join(other, '.claude', 'credentials.json'), untouched);
  const second = setup(other).config;
  assert.deepEqual([second.inspect().targets.claude.state, second.inspect().targets.claude.action], ['absent', 'write']);
  assert.equal(second.inspect().agents.claude.file.exists, true);
  assert.deepEqual(second.apply({ action: 'write-global', target: 'claude' }).map((item) => [item.outcome, item.backup]), [['updated', path.join(other, '.claude', 'CLAUDE.md.bak')]]);
  const after = fs.readFileSync(path.join(other, '.claude', 'CLAUDE.md'), 'utf8');
  assert.ok(after.startsWith('# 我的规则\n\n回答尽量简短。\n\n'), '原文原样保留');
  assert.ok(after.endsWith(`${END_MARK}\n`));
  assert.equal(fs.readFileSync(path.join(other, '.claude', 'credentials.json'), 'utf8'), untouched);
  assert.equal(JSON.stringify(second.inspect()).includes('SHOULD-NOT-LEAK'), false);
  second.apply({ action: 'write-global', target: 'codex' });
  const blockOf = (file) => { const text = fs.readFileSync(file, 'utf8'); return text.slice(text.indexOf(START_MARK)); };
  assert.equal(blockOf(path.join(other, '.claude', 'CLAUDE.md')), blockOf(path.join(other, '.codex', 'AGENTS.md')), '各端写入的是同一段约定');
});

test('set-hidden-agents：首页展示保存到 config.json、不覆盖其它字段；顺序无关且去重；全部隐藏与非法值拒绝；坏掉的字段不影响启动', () => {
  const home = sandbox();
  const { config, boardDir } = setup(home);
  assert.deepEqual([config.inspect().hiddenAgents, config.hiddenAgents(), config.inspect().hiddenAgentsError], [[], [], null], '没保存过 = 全部展示');
  config.apply({ action: 'set-primary-agent', agent: 'codex' });
  const [result] = config.apply({ action: 'set-hidden-agents', agents: ['codex'] });
  assert.deepEqual([result.outcome, result.file, result.message], ['updated', path.join(boardDir, 'config.json'), '首页已隐藏 1 个 Agent']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), { primaryAgent: 'codex', hiddenAgents: ['codex'] }, '不覆盖主 Agent 等其它字段');
  assert.deepEqual([config.hiddenAgents(), config.inspect().hiddenAgents], [['codex'], ['codex']]);
  assert.equal(config.apply({ action: 'set-hidden-agents', agents: ['codex'] })[0].outcome, 'unchanged');
  assert.deepEqual(config.apply({ action: 'set-hidden-agents', agents: ['zcode', 'codex', 'zcode'] }).map((item) => [item.outcome, item.message]), [['updated', '首页已隐藏 2 个 Agent']]);
  assert.deepEqual(config.hiddenAgents(), ['codex', 'zcode'], '按固定顺序去重');
  const reloaded = setup(home, boardDir).config;
  assert.deepEqual([reloaded.hiddenAgents(), reloaded.inspect().hiddenAgentsError, reloaded.inspect().settingsError], [['codex', 'zcode'], null, null], '重新打开还在');

  // 全部隐藏会让首页一列不剩：拒绝，已保存的不受影响。不是数组、首页没有列的 Agent（claude）同样拒绝
  for (const bad of [['antigravity', 'codex', 'zcode'], 'codex', null, {}, ['claude'], ['nope'], [1], ['codex', '']]) {
    assert.throws(() => config.apply({ action: 'set-hidden-agents', agents: bad }), UserError, JSON.stringify(bad));
  }
  assert.deepEqual(config.hiddenAgents(), ['codex', 'zcode']);
  // 取消全部隐藏（恢复全部展示）：字段留空数组
  assert.deepEqual(config.apply({ action: 'set-hidden-agents', agents: [] }).map((item) => [item.outcome, item.message]), [['updated', '首页已恢复全部展示']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), { primaryAgent: 'codex', hiddenAgents: [] });

  // config.json 里的值坏了：能认的认，认不了的丢掉，不算错误；全部隐藏则回退到全部展示并说明
  const write = (value) => { fs.writeFileSync(path.join(boardDir, 'config.json'), JSON.stringify({ hiddenAgents: value })); return setup(home, boardDir).config.inspect(); };
  const lenient = write(['codex', 'nope', 'claude', 5, 'codex']);
  assert.deepEqual([lenient.hiddenAgents, lenient.hiddenAgentsError, lenient.settingsError], [['codex'], null, null]);
  assert.deepEqual(write('codex').hiddenAgents, []);
  const allHidden = write(['antigravity', 'codex', 'zcode']);
  assert.deepEqual([allHidden.hiddenAgents, allHidden.settingsError], [[], null]);
  assert.match(allHidden.hiddenAgentsError, /已回退到全部展示/);
});

test('set-hidden-panels：首页上隐藏的区块（共享记忆栏）保存到 config.json，与首页展示的 Agent 设置互不覆盖；未知区块拒绝，坏掉的字段不影响启动', () => {
  const home = sandbox();
  const boardDir = tempDir('agent-board-board-');
  const settingsFile = path.join(boardDir, 'config.json');
  const config = setup(home, boardDir).config;
  const stored = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.deepEqual([config.hiddenPanels(), config.inspect().hiddenPanels], [[], []], '没保存过 = 全部显示');
  config.apply({ action: 'set-hidden-agents', agents: ['codex'] });
  const [result] = config.apply({ action: 'set-hidden-panels', panels: ['memory', 'memory'] });
  assert.deepEqual([result.outcome, result.file, result.message], ['updated', settingsFile, '首页已隐藏 共享记忆栏']);
  assert.deepEqual(stored(), { hiddenAgents: ['codex'], hiddenPanels: ['memory'] }, '不覆盖 Agent 的展示设置');
  assert.deepEqual([config.hiddenPanels(), config.inspect().hiddenPanels], [['memory'], ['memory']]);
  assert.equal(config.apply({ action: 'set-hidden-panels', panels: ['memory'] })[0].outcome, 'unchanged');
  config.apply({ action: 'set-hidden-agents', agents: [] });
  assert.deepEqual(stored(), { hiddenAgents: [], hiddenPanels: ['memory'] }, '改 Agent 的展示设置不动区块设置');
  assert.deepEqual(setup(home, boardDir).config.hiddenPanels(), ['memory'], '重新打开还在');
  // 不是数组、首页没有的区块：拒绝，已保存的不受影响
  for (const bad of ['memory', null, {}, ['nope'], ['memory', 5], ['usage']]) {
    assert.throws(() => config.apply({ action: 'set-hidden-panels', panels: bad }), UserError, JSON.stringify(bad));
  }
  assert.deepEqual(config.hiddenPanels(), ['memory']);
  assert.deepEqual(config.apply({ action: 'set-hidden-panels', panels: [] }).map((item) => [item.outcome, item.message]), [['updated', '首页已恢复显示全部区块']]);
  assert.deepEqual(stored(), { hiddenAgents: [], hiddenPanels: [] });
  // config.json 里的值坏了：能认的认，认不了的丢掉，不算错误
  fs.writeFileSync(settingsFile, JSON.stringify({ hiddenPanels: 'memory' }));
  assert.deepEqual(setup(home, boardDir).config.inspect().hiddenPanels, []);
  fs.writeFileSync(settingsFile, JSON.stringify({ hiddenPanels: ['nope', 'memory'] }));
  assert.deepEqual(setup(home, boardDir).config.inspect().hiddenPanels, ['memory']);
});

test('set-github-token：保存到 config.json，接口只回报「有没有、从哪来」而绝不带令牌；环境变量优先；可清除；坏的值拒绝或静默丢弃', () => {
  const home = sandbox();
  const boardDir = tempDir('agent-board-board-');
  const saved = { board: process.env.AGENT_BOARD_GITHUB_TOKEN, gh: process.env.GH_TOKEN };
  delete process.env.AGENT_BOARD_GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  try {
    const config = setup(home, boardDir).config;
    const TOKEN = `ghp_${'a1B2'.repeat(9)}`;
    const settingsFile = path.join(boardDir, 'config.json');
    const stored = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepEqual([config.githubToken(), config.inspect().githubToken], ['', { saved: false, source: null, envName: null }], '没保存过');

    const [result] = config.apply({ action: 'set-github-token', token: `  ${TOKEN}\n` });
    assert.deepEqual([result.outcome, result.file, result.message], ['updated', settingsFile, '已保存 GitHub 令牌']);
    assert.equal(JSON.stringify(result).includes(TOKEN), false, '结果里不回显令牌');
    assert.equal(config.githubToken(), TOKEN, '首尾空白去掉后交给更新器');
    assert.deepEqual(config.inspect().githubToken, { saved: true, source: 'config', envName: null });
    assert.equal(JSON.stringify(config.inspect()).includes(TOKEN), false, '检测结果（就是接口回给页面的内容）里没有令牌');
    assert.equal(stored().githubToken, TOKEN, '令牌确实保存在看板自己的 config.json 里');
    if (process.platform !== 'win32') assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600, '带令牌的 config.json 仅本用户可读写');
    assert.equal(config.apply({ action: 'set-github-token', token: TOKEN })[0].outcome, 'unchanged', '同一个令牌再存一次');

    // 与其它字段互不覆盖
    config.apply({ action: 'set-primary-agent', agent: 'codex' });
    assert.deepEqual(stored(), { githubToken: TOKEN, primaryAgent: 'codex' }, '改主 Agent 不动令牌');
    assert.equal(setup(home, boardDir).config.githubToken(), TOKEN, '重新打开还在');

    // 格式不对（太短、有空白、超长、不是字符串）或者没填：拒绝，已保存的不受影响
    for (const bad of ['', '   ', 'short', 'has space in it and is long enough', `x${'a'.repeat(300)}`, 123456789, null, undefined, [`ghp_${'z'.repeat(36)}`]]) {
      assert.throws(() => config.apply({ action: 'set-github-token', token: bad }), UserError, JSON.stringify(bad) ?? String(bad));
    }
    assert.equal(config.githubToken(), TOKEN);

    // 环境变量里有令牌时优先用它：接口照实说「来自环境变量」
    process.env.GH_TOKEN = `ghp_${'c3D4'.repeat(9)}`;
    assert.deepEqual(config.inspect().githubToken, { saved: true, source: 'env', envName: 'GH_TOKEN' });
    delete process.env.GH_TOKEN;

    const [cleared] = config.apply({ action: 'clear-github-token' });
    assert.deepEqual([cleared.outcome, cleared.message, JSON.stringify(cleared).includes(TOKEN)], ['updated', '已清除保存的 GitHub 令牌', false]);
    assert.deepEqual(stored(), { primaryAgent: 'codex' }, '只删令牌这一个字段');
    assert.deepEqual([config.githubToken(), config.inspect().githubToken], ['', { saved: false, source: null, envName: null }]);
    assert.equal(config.apply({ action: 'clear-github-token' })[0].outcome, 'unchanged', '没保存过就没有可清除的');

    // config.json 里的值坏了：静默丢弃，不算错误
    fs.writeFileSync(settingsFile, JSON.stringify({ githubToken: 'too short', primaryAgent: 'codex' }));
    const lenient = setup(home, boardDir).config;
    assert.deepEqual([lenient.githubToken(), lenient.inspect().githubToken.saved, lenient.inspect().settingsError], ['', false, null]);
  } finally {
    for (const [key, value] of [['AGENT_BOARD_GITHUB_TOKEN', saved.board], ['GH_TOKEN', saved.gh]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('write-global zcode：与 Codex 同一套规则——保留原文、先备份、只动托管块；同目录其它文件不碰', () => {
  const home = sandbox();
  fs.mkdirSync(path.join(home, '.zcode', 'v2'), { recursive: true });
  fs.writeFileSync(path.join(home, '.zcode', 'AGENTS.md'), '# 全局规则\n\n完成后把进展写进交接日志。\n');
  const untouched = JSON.stringify({ apiKey: 'SHOULD-NOT-LEAK' });
  fs.writeFileSync(path.join(home, '.zcode', 'v2', 'other-config.json'), untouched);
  const { config } = setup(home);
  assert.deepEqual([config.inspect().targets.zcode.global.state, config.inspect().agents.zcode.action], ['absent', 'write'], '没提到共享记忆的文件按「写入约定」处理');
  const [result] = config.apply({ action: 'write-global', target: 'zcode' });
  assert.deepEqual([result.outcome, result.backup], ['updated', path.join(home, '.zcode', 'AGENTS.md.bak')]);
  const after = fs.readFileSync(path.join(home, '.zcode', 'AGENTS.md'), 'utf8');
  assert.ok(after.startsWith('# 全局规则\n\n完成后把进展写进交接日志。\n'), '原文原样保留');
  assert.ok(after.includes(`${path.join(home, '.ai-memory')}/MEMORY.md`), '约定里的路径来自真实主目录');
  assert.ok(after.endsWith(`${END_MARK}\n`));
  assert.equal(fs.readFileSync(path.join(home, '.zcode', 'v2', 'other-config.json'), 'utf8'), untouched);
  assert.equal(JSON.stringify(config.inspect()).includes('SHOULD-NOT-LEAK'), false);
  assert.deepEqual([config.inspect().agents.zcode.state, config.inspect().agents.zcode.action, config.inspect().agents.zcode.channel], ['managed', null, 'file']);
  // 各端写入的是同一段约定
  config.apply({ action: 'write-global', target: 'codex' });
  const block = (file) => fs.readFileSync(file, 'utf8').slice(fs.readFileSync(file, 'utf8').indexOf(START_MARK));
  assert.equal(block(path.join(home, '.zcode', 'AGENTS.md')), block(path.join(home, '.codex', 'AGENTS.md')));
});

test('set-primary-agent：保存到 config.json 且不覆盖记忆目录；非法值拒绝；缺省字段不算错误', () => {
  const home = sandbox();
  const { config, boardDir } = setup(home);
  assert.equal(config.inspect().primaryAgent, null);
  const [result] = config.apply({ action: 'set-primary-agent', agent: 'antigravity' });
  assert.deepEqual([result.outcome, config.inspect().primaryAgent], ['updated', 'antigravity']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), { primaryAgent: 'antigravity' });
  const custom = path.join(home, 'mem');
  config.apply({ action: 'set-memory-dir', dir: custom });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), { primaryAgent: 'antigravity', memoryDir: custom });
  config.apply({ action: 'set-primary-agent', agent: 'zcode' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')).memoryDir, custom, '改主 Agent 不覆盖记忆目录');
  assert.equal(config.apply({ action: 'set-primary-agent', agent: 'zcode' })[0].outcome, 'unchanged');
  assert.throws(() => config.apply({ action: 'set-primary-agent', agent: 'claude' }), UserError);
  // 重新加载：两个字段都还在
  const second = setup(home, boardDir);
  assert.deepEqual([second.config.inspect().settingsError, second.config.inspect().primaryAgent, second.config.inspect().memoryDir], [null, 'zcode', custom]);
  // 只写了 primaryAgent 的 config.json（新机器先选主 Agent、还没建记忆目录）：记忆目录回落到默认值，不报错
  const freshBoard = tempDir('agent-board-board-');
  fs.writeFileSync(path.join(freshBoard, 'config.json'), JSON.stringify({ primaryAgent: 'codex' }));
  const third = setup(home, freshBoard).config.inspect();
  assert.deepEqual([third.settingsError, third.primaryAgent, third.memoryDir, third.isDefault], [null, 'codex', path.join(home, '.ai-memory'), true]);
});

test('inspect：各端检测、最近项目，且只输出 setting.json 里的项目路径', () => {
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

test('set-dispatch-models：整份保存到 config.json、不覆盖其它字段；非法值整份拒绝；坏掉的字段不影响启动', () => {
  const home = sandbox();
  const { config, boardDir } = setup(home);
  assert.deepEqual([config.inspect().dispatchModels, config.dispatchModels()], [{}, {}], '没保存过就是空对象');
  config.apply({ action: 'set-primary-agent', agent: 'antigravity' });
  const results = config.apply({ action: 'set-dispatch-models', models: { codex: ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6.1-sol'], antigravity: [], zcode: ['glm-5.4'] } });
  // 派发技能包没装：只有保存到 config.json 这一条
  assert.deepEqual(results.map((item) => [item.outcome, item.file, item.message]), [['updated', path.join(boardDir, 'config.json'), '已保存派发偏好']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), {
    primaryAgent: 'antigravity', dispatchModels: { codex: ['gpt-6.1-sol', 'gpt-5.6-sol'], zcode: ['glm-5.4'] },
  }, '按顺序去重，空清单不写，其它字段保留');
  assert.deepEqual(config.inspect().dispatchModels, { codex: ['gpt-6.1-sol', 'gpt-5.6-sol'], zcode: ['glm-5.4'] });
  assert.equal(config.apply({ action: 'set-dispatch-models', models: { zcode: ['glm-5.4'], codex: ['gpt-6.1-sol', 'gpt-5.6-sol'] } })[0].outcome, 'unchanged', '键的顺序不同也算没变');
  const reloaded = setup(home, boardDir).config;
  assert.deepEqual([reloaded.inspect().settingsError, reloaded.dispatchModels()], [null, { codex: ['gpt-6.1-sol', 'gpt-5.6-sol'], zcode: ['glm-5.4'] }], '重新打开还在');

  // 非法值：整份拒绝（未知端、不是数组、模型名带空白 / 像参数 / 为空 / 不是字符串、超过上限），已保存的不受影响
  for (const bad of [null, [], 'gpt', { claude: ['m'] }, { codex: 'gpt' }, { codex: ['gpt x'] }, { codex: ['-m'] }, { codex: [''] }, { codex: [1] }, { codex: Array.from({ length: 13 }, (_, index) => `m-${index}`) }]) {
    assert.throws(() => config.apply({ action: 'set-dispatch-models', models: bad }), UserError, JSON.stringify(bad));
  }
  assert.deepEqual(config.dispatchModels(), { codex: ['gpt-6.1-sol', 'gpt-5.6-sol'], zcode: ['glm-5.4'] });

  // config.json 里的派发偏好坏了：能认的认，认不了的丢掉，不算错误
  fs.writeFileSync(path.join(boardDir, 'config.json'), JSON.stringify({ primaryAgent: 'codex', dispatchModels: { codex: 'nope', zcode: ['glm-5.4', 5, 'glm-5.4', 'has space'], claude: ['x'] } }));
  const lenient = setup(home, boardDir).config;
  assert.deepEqual([lenient.inspect().settingsError, lenient.dispatchModels()], [null, { zcode: ['glm-5.4'] }]);
});

test('set-dispatch-models：装了派发技能包时，偏好镜像进对应的包里；重新安装后也在', () => {
  const home = sandbox();
  const { config } = setup(home);
  config.apply({ action: 'install-skills', items: ['delegate-to-codex', 'delegate-to-zcode'] });
  const results = config.apply({ action: 'set-dispatch-models', models: { antigravity: ['gemini-4-hydrogen-high'], codex: ['gpt-6.1-sol'], zcode: ['glm-5.4'] } });
  const prefFile = (agent) => path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'skills', `delegate-to-${agent}`, 'scripts', 'dispatch-models.json');
  const agentsPrefFile = (agent) => path.join(home, '.agents', 'skills', `delegate-to-${agent}`, 'scripts', 'dispatch-models.json');
  // 两个安装位置各镜像一份：Antigravity 插件目录（派发脚本在 skills/<包名>/scripts/ 下）与 Codex / ZCode 技能目录（<包名>/scripts/ 下）
  assert.deepEqual(results.map((item) => [item.outcome, item.agent ?? null, item.root ?? null, item.rel ?? null]), [
    ['updated', null, null, null],
    ['created', 'codex', 'plugin', 'skills/delegate-to-codex/scripts/dispatch-models.json'],
    ['created', 'codex', 'agents', 'delegate-to-codex/scripts/dispatch-models.json'],
    ['created', 'zcode', 'plugin', 'skills/delegate-to-zcode/scripts/dispatch-models.json'],
    ['created', 'zcode', 'agents', 'delegate-to-zcode/scripts/dispatch-models.json'],
  ]);
  assert.equal(fs.readFileSync(agentsPrefFile('codex'), 'utf8'), fs.readFileSync(prefFile('codex'), 'utf8'), '两处内容相同');
  assert.deepEqual(JSON.parse(fs.readFileSync(prefFile('codex'), 'utf8')), {
    maintainedBy: 'agent-board', agent: 'codex', models: ['gpt-6.1-sol'], note: '由 Agent Board「记忆配置 → 3. 模型与分工」维护，请不要手工修改；models 里第一个是默认模型，其余是备选',
  }, '每个包里只有自己这一端的模型名');
  assert.deepEqual(JSON.parse(fs.readFileSync(prefFile('zcode'), 'utf8')).models, ['glm-5.4']);
  assert.deepEqual(config.inspect().skills.items.filter((item) => item.preferenceFile).map((item) => [item.id, item.preferenceFile.exists, item.preferenceFile.owned, item.preferenceFile.used]), [
    ['delegate-to-codex', true, true, true],
    ['delegate-to-zcode', true, true, true],
  ]);
  assert.deepEqual(config.apply({ action: 'set-dispatch-models', models: { antigravity: ['gemini-4-hydrogen-high'], codex: ['gpt-6.1-sol'], zcode: ['glm-5.4'] } }).map((item) => item.outcome), ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']);
  // 先装技能包、后保存偏好：装的时候没有偏好不凭空建文件；保存后镜像进去（两处都是）
  const second = sandbox();
  const secondConfig = setup(second).config;
  secondConfig.apply({ action: 'install-skills', items: ['delegate-to-codex'] });
  assert.deepEqual([
    exists(path.join(second, '.gemini', 'config', 'plugins', 'shared-memory', 'skills', 'delegate-to-codex', 'scripts', 'dispatch-models.json')),
    exists(path.join(second, '.agents', 'skills', 'delegate-to-codex', 'scripts', 'dispatch-models.json')),
  ], [false, false]);
  assert.deepEqual(secondConfig.apply({ action: 'set-dispatch-models', models: { codex: ['gpt-5.6-sol'] } }).map((item) => [item.outcome, item.agent ?? null, item.root ?? null]), [['updated', null, null], ['created', 'codex', 'plugin'], ['created', 'codex', 'agents']]);
});

test('set-dispatch-plan：整份保存到 config.json、不覆盖其它字段；非法值整份拒绝；坏掉的字段不影响启动', () => {
  const home = sandbox();
  const { config, boardDir } = setup(home);
  assert.deepEqual([config.inspect().dispatchPlan, config.dispatchPlan()], [{}, {}], '没保存过就是空对象');
  config.apply({ action: 'set-primary-agent', agent: 'antigravity' });
  // 没装技能包：只保存到 config.json（部分覆盖：只写调配过的任务）
  const results = config.apply({ action: 'set-dispatch-plan', plan: {
    implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
    debug: { agent: 'zcode', model: '', effort: '' },
  } });
  assert.deepEqual(results.map((item) => [item.outcome, item.file, item.message]), [['updated', path.join(boardDir, 'config.json'), '已保存分工配置']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), {
    primaryAgent: 'antigravity',
    dispatchPlan: { implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, debug: { agent: 'zcode', model: '', effort: '' } },
  }, '不覆盖主 Agent 等其它字段；model / effort 为空串 = 不指定、沿用该端默认');
  assert.deepEqual(config.inspect().dispatchPlan, { implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, debug: { agent: 'zcode', model: '', effort: '' } });
  assert.equal(config.apply({ action: 'set-dispatch-plan', plan: { debug: { agent: 'zcode', model: '', effort: '' }, implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' } } })[0].outcome, 'unchanged', '键的顺序不同也算没变');
  // 重新打开还在
  assert.deepEqual(setup(home, boardDir).config.dispatchPlan(), { implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, debug: { agent: 'zcode', model: '', effort: '' } });
  // 清空 = 全部恢复默认推荐
  assert.equal(config.apply({ action: 'set-dispatch-plan', plan: {} })[0].outcome, 'updated');
  assert.deepEqual(config.inspect().dispatchPlan, {});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')), { primaryAgent: 'antigravity', dispatchPlan: {} });

  // 非法值：整份拒绝（未知任务、未知端、非法模型名、非法推理强度、格式不对；orchestrate 的端或格式不合法也一样），已保存的不受影响
  config.apply({ action: 'set-dispatch-plan', plan: { review: { agent: 'antigravity', model: 'gemini-4-hydrogen-high', effort: '' } } });
  for (const bad of [null, [], 'gpt', 42, { orchestrate: { agent: 'claude' } }, { orchestrate: 'codex' }, { orchestrate: { agent: 'codex', model: 'has space' } }, { unknown: { agent: 'codex' } }, { implement: { agent: 'claude' } }, { implement: { agent: 'codex', model: 'has space' } }, { implement: { agent: 'codex', model: '-m' } }, { implement: { agent: 'codex', effort: 'HIGH' } }, { implement: { agent: 'codex', effort: 'a'.repeat(25) } }, { implement: 'codex' }, { implement: { agent: 'codex', model: 5 } }]) {
    assert.throws(() => config.apply({ action: 'set-dispatch-plan', plan: bad }), UserError, JSON.stringify(bad));
  }
  assert.deepEqual(config.dispatchPlan(), { review: { agent: 'antigravity', model: 'gemini-4-hydrogen-high', effort: '' } });

  // config.json 里的分工配置坏了：能认的认（含合法的 orchestrate），认不了的（未知任务、非法的端）丢掉，不算错误
  fs.writeFileSync(path.join(boardDir, 'config.json'), JSON.stringify({ primaryAgent: 'codex', dispatchPlan: { orchestrate: { agent: 'codex' }, implement: { agent: 'nope' }, debug: { agent: 'zcode', model: 'glm-5.4', effort: '' }, review: 'x', unknown: { agent: 'codex' } } }));
  const lenient = setup(home, boardDir).config;
  assert.deepEqual([lenient.inspect().settingsError, lenient.dispatchPlan()], [null, { orchestrate: { agent: 'codex', model: '', effort: '' }, debug: { agent: 'zcode', model: 'glm-5.4', effort: '' } }]);
});

test('set-dispatch-plan：装了技能包时镜像到插件根与 Codex / ZCode 技能目录里的 dispatch-plan.json；切换主 Agent 同步更新镜像；非看板文件不覆盖', () => {
  const home = sandbox();
  const { config } = setup(home);
  config.apply({ action: 'install-skills', items: ['shared-memory-rule', 'sync-memory', 'delegate-to-codex', 'delegate-to-zcode'] });
  const planFile = path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'dispatch-plan.json');
  const pkgPlan = (agent) => path.join(home, '.agents', 'skills', `delegate-to-${agent}`, 'scripts', 'dispatch-plan.json');
  assert.deepEqual([exists(planFile), exists(pkgPlan('codex')), exists(pkgPlan('zcode'))], [false, false, false], '装了包但既没选主 Agent 也没调配：不凭空建文件');
  // 保存主 Agent 的同时镜像出路由文件（文件里只有 primaryAgent 与 tasks，绝无凭据）：插件根一份，技能目录里每个派发技能包各一份
  assert.deepEqual(config.apply({ action: 'set-primary-agent', agent: 'antigravity' }).map((item) => [item.outcome, item.root ?? null]), [['updated', null], ['created', 'plugin'], ['created', 'agents'], ['created', 'agents']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')), {
    maintainedBy: 'agent-board',
    primaryAgent: 'antigravity',
    orchestrate: null,
    tasks: { implement: null, debug: null, review: null },
    note: '由 Agent Board「记忆配置 → 3. 模型与分工」维护，请不要手工修改；tasks 只含调配过的任务（null = 按默认推荐），model / effort 为空串表示不指定、沿用该端默认',
  });
  assert.equal(fs.readFileSync(pkgPlan('codex'), 'utf8'), fs.readFileSync(planFile, 'utf8'), '技能目录里的那一份内容相同');
  // 保存调配：三处路由文件跟着更新
  const results = config.apply({ action: 'set-dispatch-plan', plan: { implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' } } });
  assert.deepEqual(results.map((item) => [item.outcome, item.rel ?? null]), [
    ['updated', null],
    ['updated', 'dispatch-plan.json'],
    ['updated', 'delegate-to-codex/scripts/dispatch-plan.json'],
    ['updated', 'delegate-to-zcode/scripts/dispatch-plan.json'],
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')).tasks, { implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, debug: null, review: null });
  assert.deepEqual(config.apply({ action: 'set-dispatch-plan', plan: { implement: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' } } }).map((item) => item.outcome), ['unchanged', 'unchanged', 'unchanged', 'unchanged']);
  // 清空：tasks 全部为 null（文件不删）
  config.apply({ action: 'set-dispatch-plan', plan: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')).tasks, { implement: null, debug: null, review: null });
  // 检测得到全部路由文件的状态：插件根一份 + 技能目录里两个包各一份，都是看板写的、已安装的脚本都会读
  assert.deepEqual(config.inspect().skills.dispatchPlanFiles.map((file) => [file.root, file.item ?? null, file.exists, file.owned, file.used]), [
    ['plugin', null, true, true, true],
    ['agents', 'delegate-to-codex', true, true, true],
    ['agents', 'delegate-to-zcode', true, true, true],
  ]);
  // 非看板维护的同名文件：保存照常落到 config.json，但那一处镜像不覆盖，其它处照常
  fs.writeFileSync(planFile, '{"tasks":{"implement":{"agent":"codex"}}}');
  const skipped = config.apply({ action: 'set-dispatch-plan', plan: { implement: { agent: 'zcode', model: 'glm-5.4', effort: '' } } });
  assert.deepEqual(skipped.map((item) => [item.outcome, item.rel ?? null, item.message]), [
    ['updated', null, '已保存分工配置'],
    ['skipped', 'dispatch-plan.json', '已有同名文件不是看板维护的，未覆盖'],
    ['updated', 'delegate-to-codex/scripts/dispatch-plan.json', '已更新 Codex / ZCode 技能目录里的分工路由文件'],
    ['updated', 'delegate-to-zcode/scripts/dispatch-plan.json', '已更新 Codex / ZCode 技能目录里的分工路由文件'],
  ]);
  assert.equal(fs.readFileSync(planFile, 'utf8'), '{"tasks":{"implement":{"agent":"codex"}}}');
  assert.deepEqual(config.inspect().dispatchPlan, { implement: { agent: 'zcode', model: 'glm-5.4', effort: '' } });
});

test('set-dispatch-plan：第 1 步（理解需求与统筹）可以选模型与推理强度，agent 记保存时的主 Agent', () => {
  const home = sandbox();
  const { config, boardDir } = setup(home);
  config.apply({ action: 'set-primary-agent', agent: 'codex' });
  config.apply({ action: 'set-dispatch-plan', plan: { orchestrate: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } } });
  assert.deepEqual(config.dispatchPlan(), { orchestrate: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } });
  assert.deepEqual([config.inspect().dispatchPlan, JSON.parse(fs.readFileSync(path.join(boardDir, 'config.json'), 'utf8')).dispatchPlan], [config.dispatchPlan(), config.dispatchPlan()]);
  // 不给模型与推理强度也可以（等于沿用该端默认）
  assert.equal(config.apply({ action: 'set-dispatch-plan', plan: { orchestrate: { agent: 'codex' } } })[0].outcome, 'updated');
  assert.deepEqual(config.dispatchPlan(), { orchestrate: { agent: 'codex', model: '', effort: '' } });
});
