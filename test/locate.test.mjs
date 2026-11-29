/**
 * locate.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 全部在临时主目录里进行，并注入 platform / 应用目录 / PATH，不依赖跑测试的这台机器装了什么。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocator, locateNode } from '../locate.mjs';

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
const CODEX_IN_BUNDLE = ['Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'];
const ZCODE_IN_BUNDLE = ['Contents', 'Resources', 'glm', 'zcode.cjs'];

test('locate: 桌面应用包只在 macOS 的应用目录里找；其它平台一律视为没有', () => {
  const home = tempDir('agent-board-locate-');
  const apps = path.join(home, 'Apps');
  fs.mkdirSync(path.join(apps, 'ChatGPT.app'), { recursive: true });
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps] }).macApp('ChatGPT.app'), path.join(apps, 'ChatGPT.app'));
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps] }).macApp('ZCode.app'), null);
  for (const platform of ['linux', 'win32']) {
    assert.equal(createLocator({ home, platform, appRoots: [apps] }).macApp('ChatGPT.app'), null);
    assert.equal(createLocator({ home, platform, appRoots: [apps] }).hasDesktopApps, false);
  }
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps] }).hasDesktopApps, true);
  assert.throws(() => createLocator({ platform: 'linux' }), TypeError, '没有用户主目录就直接报错，而不是落到别的目录');
});

test('locate: Codex 命令行按「环境变量 → 应用包内置 → PATH」的顺序找，都没有时给出明确的未就绪', () => {
  const home = tempDir('agent-board-locate-');
  const apps = path.join(home, 'Apps');
  const binDir = path.join(home, 'bin');
  const onPath = writeExecutable(path.join(binDir, 'codex'));
  const env = { PATH: binDir };
  assert.deepEqual(createLocator({ home, platform: 'linux', appRoots: [apps], env }).codexCli(), { path: onPath, source: 'path', ready: true });
  const bundled = writeExecutable(path.join(apps, 'ChatGPT.app', ...CODEX_IN_BUNDLE));
  assert.deepEqual(createLocator({ home, platform: 'darwin', appRoots: [apps], env }).codexCli(), { path: bundled, source: 'bundle', ready: true });
  const custom = writeExecutable(path.join(home, 'elsewhere', 'my-codex'));
  assert.deepEqual(createLocator({ home, platform: 'darwin', appRoots: [apps], env: { ...env, CODEX_BIN: custom } }).codexCli(), { path: custom, source: 'env', ready: true });
  // 环境变量指向的文件不存在时不能当成可用，继续按顺序找
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps], env: { ...env, CODEX_BIN: path.join(home, 'missing') } }).codexCli().path, bundled);
  assert.deepEqual(createLocator({ home, platform: 'linux', appRoots: [path.join(home, 'none')], env: {} }).codexCli(), { path: null, source: null, ready: false });
});

test('locate: ZCode 命令行入口在应用包里，也可以用环境变量指定应用包的位置；只记录 provider 目录的路径', () => {
  const home = tempDir('agent-board-locate-');
  const apps = path.join(home, 'Apps');
  const app = path.join(apps, 'ZCode.app');
  const entry = writeFile(path.join(app, ...ZCODE_IN_BUNDLE), '// stub\n');
  const expected = { app, path: entry, providerDir: path.join(app, 'Contents', 'Resources', 'config', 'provider'), source: 'bundle', ready: true };
  assert.deepEqual(createLocator({ home, appRoots: [apps], env: {} }).zcodeCli(), expected);
  const customApp = path.join(home, 'Elsewhere', 'ZCode.app');
  const customEntry = writeFile(path.join(customApp, ...ZCODE_IN_BUNDLE), '// stub\n');
  const byEnv = createLocator({ home, appRoots: [apps], env: { AGENT_BOARD_ZCODE_APP: customApp } }).zcodeCli();
  assert.deepEqual([byEnv.path, byEnv.source, byEnv.app], [customEntry, 'env', customApp]);
  // 环境变量指定的位置没有入口文件时回落到应用目录
  assert.equal(createLocator({ home, appRoots: [apps], env: { AGENT_BOARD_ZCODE_APP: path.join(home, 'missing') } }).zcodeCli().path, entry);
  assert.deepEqual(createLocator({ home, appRoots: [path.join(home, 'none')], env: {} }).zcodeCli(), { app: null, path: null, providerDir: null, source: null, ready: false });
});

test('locate: Node 按「环境变量 → 当前用户主目录下的 ~/.local/bin/node → PATH」的顺序找', () => {
  const home = tempDir('agent-board-locate-');
  const binDir = path.join(home, 'bin');
  const onPath = writeExecutable(path.join(binDir, 'node'));
  const env = { PATH: `${path.join(home, 'relative')}${path.delimiter}${binDir}` };
  assert.deepEqual(createLocator({ home, env }).node(), { path: onPath, source: 'path', ready: true }, 'PATH 里的相对路径条目跳过');
  const preferred = writeExecutable(path.join(home, '.local', 'bin', 'node'));
  assert.deepEqual(createLocator({ home, env }).node(), { path: preferred, source: 'home', ready: true });
  const custom = writeExecutable(path.join(home, 'elsewhere', 'node-22'));
  assert.deepEqual(createLocator({ home, env: { ...env, AGENT_BOARD_NODE: custom } }).node(), { path: custom, source: 'env', ready: true });
  // 独立函数与注入版一致：路径都由传入的 home 拼出
  assert.equal(locateNode({ home, env: {} }).path, preferred);
  assert.deepEqual(createLocator({ home: tempDir('agent-board-locate-'), env: { PATH: 'relative-only' } }).node(), { path: null, source: null, ready: false });
});
