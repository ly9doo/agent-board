import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSkillsInstaller } from '../skills-installer.mjs';
import { createMemoryConfig } from '../memory-config.mjs';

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
