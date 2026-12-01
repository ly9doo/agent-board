/**
 * locate.mjs 自测：node --test test/ （Node 内置测试器，零依赖）
 * 全部在临时主目录里进行，并注入 platform / 应用目录 / PATH，不依赖跑测试的这台机器装了什么。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliLookupHelp, createLocator, locateNode } from '../locate.mjs';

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
  // macOS 的应用包结构：注入 platform，结果不依赖跑测试的那台机器（Windows 上是另一种目录结构，见下面的用例）
  assert.deepEqual(createLocator({ home, platform: 'darwin', appRoots: [apps], env: {} }).zcodeCli(), expected);
  const customApp = path.join(home, 'Elsewhere', 'ZCode.app');
  const customEntry = writeFile(path.join(customApp, ...ZCODE_IN_BUNDLE), '// stub\n');
  const byEnv = createLocator({ home, platform: 'darwin', appRoots: [apps], env: { AGENT_BOARD_ZCODE_APP: customApp } }).zcodeCli();
  assert.deepEqual([byEnv.path, byEnv.source, byEnv.app], [customEntry, 'env', customApp]);
  // 环境变量指定的位置没有入口文件时回落到应用目录
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps], env: { AGENT_BOARD_ZCODE_APP: path.join(home, 'missing') } }).zcodeCli().path, entry);
  assert.deepEqual(createLocator({ home, platform: 'darwin', appRoots: [path.join(home, 'none')], env: {} }).zcodeCli(), { app: null, path: null, providerDir: null, source: null, ready: false });
});

test('locate: Node 按「环境变量 → 当前用户主目录下的 ~/.local/bin/node → PATH」的顺序找', () => {
  const home = tempDir('agent-board-locate-');
  const binDir = path.join(home, 'bin');
  const onPath = writeExecutable(path.join(binDir, 'node'));
  const env = { PATH: `${path.join(home, 'relative')}${path.delimiter}${binDir}` };
  const mac = { home, platform: 'linux' };
  assert.deepEqual(createLocator({ ...mac, env }).node(), { path: onPath, source: 'path', ready: true }, 'PATH 里的相对路径条目跳过');
  const preferred = writeExecutable(path.join(home, '.local', 'bin', 'node'));
  assert.deepEqual(createLocator({ ...mac, env }).node(), { path: preferred, source: 'home', ready: true });
  const custom = writeExecutable(path.join(home, 'elsewhere', 'node-22'));
  assert.deepEqual(createLocator({ ...mac, env: { ...env, AGENT_BOARD_NODE: custom } }).node(), { path: custom, source: 'env', ready: true });
  // 独立函数与注入版一致：路径都由传入的 home 拼出
  assert.equal(locateNode({ home, env: {}, platform: 'linux' }).path, preferred);
  assert.deepEqual(createLocator({ home: tempDir('agent-board-locate-'), platform: 'linux', env: { PATH: 'relative-only' } }).node(), { path: null, source: null, ready: false });
});

// ---- Windows --------------------------------------------------------------------------------------
// Windows 没有 X_OK 与可执行位：注入 platform: 'win32' 只看「文件存在 + 可执行扩展名」，所以在哪台机器上跑结果都一样。

test('locate（Windows）：没有可执行位，按「文件存在 + .exe / .cmd / .bat」判断，环境变量与 PATH 都按这个规则', () => {
  const home = tempDir('agent-board-locate-');
  const binDir = path.join(home, 'bin');
  const env = { PATH: binDir };
  // 没有扩展名的文件在 Windows 上执行不了，不算找到
  writeFile(path.join(binDir, 'codex'), '@echo off\n');
  assert.deepEqual(createLocator({ home, platform: 'win32', env }).codexCli(), { path: null, source: null, ready: false });
  const cmd = writeFile(path.join(binDir, 'codex.cmd'), '@echo off\n');
  assert.deepEqual(createLocator({ home, platform: 'win32', env }).codexCli(), { path: cmd, source: 'path', ready: true });
  // 同一个目录里 .exe 排在 .cmd、.bat 前面
  const exe = writeFile(path.join(binDir, 'codex.exe'), '');
  assert.equal(createLocator({ home, platform: 'win32', env }).codexCli().path, exe);
  // 环境变量指向的文件存在但没有可执行扩展名：不当成可用，继续按顺序找
  assert.equal(createLocator({ home, platform: 'win32', env: { ...env, CODEX_BIN: path.join(binDir, 'codex') } }).codexCli().path, exe);
  const custom = writeFile(path.join(home, 'elsewhere', 'my-codex.bat'), '');
  assert.deepEqual(createLocator({ home, platform: 'win32', env: { ...env, CODEX_BIN: custom } }).codexCli(), { path: custom, source: 'env', ready: true });
  // Node 同理：~/.local/bin 下没有扩展名的 node 不算，PATH 上的 node.exe 才算
  writeFile(path.join(home, '.local', 'bin', 'node'), '');
  assert.equal(createLocator({ home, platform: 'win32', env: { PATH: binDir } }).node().ready, false);
  const nodeExe = writeFile(path.join(binDir, 'node.exe'), '');
  assert.deepEqual(createLocator({ home, platform: 'win32', env: { PATH: binDir } }).node(), { path: nodeExe, source: 'path', ready: true });
});

test('locate（Windows）：PATH 上没有 codex 时补查 npm 全局目录与 WinGet 的 Links 目录；都没有时如实返回未就绪', () => {
  const home = tempDir('agent-board-locate-');
  const roaming = path.join(home, 'Roaming');
  const local = path.join(home, 'Local');
  const env = { PATH: '', APPDATA: roaming, LOCALAPPDATA: local };
  assert.deepEqual(createLocator({ home, platform: 'win32', env }).codexCli(), { path: null, source: null, ready: false });
  const viaWinget = writeFile(path.join(local, 'Microsoft', 'WinGet', 'Links', 'codex.exe'), '');
  assert.deepEqual(createLocator({ home, platform: 'win32', env }).codexCli(), { path: viaWinget, source: 'installed', ready: true });
  // npm 全局目录排在 WinGet 的 Links 目录前面
  const viaNpm = writeFile(path.join(roaming, 'npm', 'codex.cmd'), '');
  assert.deepEqual(createLocator({ home, platform: 'win32', env }).codexCli(), { path: viaNpm, source: 'installed', ready: true });
  // PATH 上的优先于这两个目录
  const onPath = writeFile(path.join(home, 'bin', 'codex.exe'), '');
  assert.equal(createLocator({ home, platform: 'win32', env: { ...env, PATH: path.join(home, 'bin') } }).codexCli().path, onPath);
  // 只在 Windows 上补查：同样的环境变量在其它平台上不参与查找
  assert.equal(createLocator({ home, platform: 'linux', env, appRoots: [path.join(home, 'none')] }).codexCli().ready, false);
});

test('locate（Windows）：ZCode 的入口在安装根目录的 resources/glm 下，providerDir 跟着走；AGENT_BOARD_ZCODE_APP 指安装根目录', () => {
  const home = tempDir('agent-board-locate-');
  const local = path.join(home, 'Local');
  const env = { LOCALAPPDATA: local, ProgramFiles: path.join(home, 'PF') };
  assert.deepEqual(createLocator({ home, platform: 'win32', env }).zcodeCli(), { app: null, path: null, providerDir: null, source: null, ready: false });
  const app = path.join(local, 'Programs', 'ZCode');
  const entry = writeFile(path.join(app, 'resources', 'glm', 'zcode.cjs'), '// stub\n');
  assert.deepEqual(createLocator({ home, platform: 'win32', env }).zcodeCli(), { app, path: entry, providerDir: path.join(app, 'resources', 'config', 'provider'), source: 'bundle', ready: true });
  // 当前用户级的位置下没有时，才轮到系统级（ProgramFiles）
  const pfApp = path.join(env.ProgramFiles, 'ZCode');
  const pfEntry = writeFile(path.join(pfApp, 'resources', 'glm', 'zcode.cjs'), '// stub\n');
  assert.equal(createLocator({ home, platform: 'win32', env: { ProgramFiles: env.ProgramFiles } }).zcodeCli().path, pfEntry);
  // 环境变量指定的位置优先；那里没有入口文件时回落到默认位置
  const customApp = path.join(home, 'Elsewhere', 'ZCode');
  const customEntry = writeFile(path.join(customApp, 'resources', 'glm', 'zcode.cjs'), '// stub\n');
  const byEnv = createLocator({ home, platform: 'win32', env: { ...env, AGENT_BOARD_ZCODE_APP: customApp } }).zcodeCli();
  assert.deepEqual([byEnv.path, byEnv.source, byEnv.app, byEnv.providerDir], [customEntry, 'env', customApp, path.join(customApp, 'resources', 'config', 'provider')]);
  assert.equal(createLocator({ home, platform: 'win32', env: { ...env, AGENT_BOARD_ZCODE_APP: path.join(home, 'missing') } }).zcodeCli().path, entry);
  // 只认 Windows 的目录结构：macOS 应用包的路径（Contents/Resources/glm/zcode.cjs）在 Windows 上不算，反过来也一样
  const macStyle = path.join(home, 'MacStyle', 'ZCode.app');
  writeFile(path.join(macStyle, 'Contents', 'Resources', 'glm', 'zcode.cjs'), '// stub\n');
  assert.equal(createLocator({ home, platform: 'win32', env: { ...env, AGENT_BOARD_ZCODE_APP: macStyle } }).zcodeCli().path, entry);
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [path.join(home, 'none')], env }).zcodeCli().ready, false, 'Windows 的目录结构在 macOS 上不认');
  assert.equal(createLocator({ home, platform: 'linux', appRoots: [path.join(home, 'none')], env }).zcodeCli().ready, false);
});

test('locate：找不到命令行时的提示按平台写明安装位置与环境变量', () => {
  assert.match(cliLookupHelp('codex', 'win32'), /%APPDATA%\\npm/);
  assert.match(cliLookupHelp('codex', 'win32'), /%LOCALAPPDATA%\\Microsoft\\WinGet\\Links/);
  assert.match(cliLookupHelp('codex', 'win32'), /CODEX_BIN/);
  assert.match(cliLookupHelp('codex', 'darwin'), /CODEX_BIN/);
  assert.doesNotMatch(cliLookupHelp('codex', 'darwin'), /%APPDATA%/);
  assert.match(cliLookupHelp('zcode', 'win32'), /AGENT_BOARD_ZCODE_APP/);
  assert.match(cliLookupHelp('zcode', 'win32'), /%LOCALAPPDATA%\\Programs\\ZCode/);
  assert.match(cliLookupHelp('zcode', 'darwin'), /ZCode\.app/);
  // Antigravity 没有可被派发的命令行，不需要提示
  assert.equal(cliLookupHelp('antigravity', 'win32'), null);
  assert.match(cliLookupHelp('gemini', 'darwin'), /AGENT_BOARD_GEMINI_APP/);
  assert.match(cliLookupHelp('gemini', 'darwin'), /Gemini\.app/);
  assert.match(cliLookupHelp('gemini', 'win32'), /macOS/, '其它平台如实说明只在 macOS 上检测');
  assert.doesNotMatch(cliLookupHelp('gemini', 'linux'), /AGENT_BOARD_GEMINI_APP/, '其它平台不引导去设一个用不上的环境变量');
});

test('locate: Gemini 命令行是 Gemini.app 内置的 agy——AGENT_BOARD_GEMINI_APP 指向应用包 → 应用目录里的 Gemini.app；只在 macOS 上找，不去 PATH 上找', () => {
  const home = tempDir('agent-board-locate-');
  const apps = path.join(home, 'Apps');
  const notReady = { app: null, path: null, source: null, ready: false };
  assert.deepEqual(createLocator({ home, platform: 'darwin', appRoots: [apps], env: {} }).geminiCli(), notReady);
  const agy = writeExecutable(path.join(apps, 'Gemini.app', 'Contents', 'Helpers', 'agy'));
  assert.deepEqual(createLocator({ home, platform: 'darwin', appRoots: [apps], env: {} }).geminiCli(), { app: path.join(apps, 'Gemini.app'), path: agy, source: 'bundle', ready: true });
  const customApp = path.join(home, 'elsewhere', 'Gemini.app');
  const customAgy = writeExecutable(path.join(customApp, 'Contents', 'Helpers', 'agy'));
  assert.deepEqual(createLocator({ home, platform: 'darwin', appRoots: [apps], env: { AGENT_BOARD_GEMINI_APP: customApp } }).geminiCli(), { app: customApp, path: customAgy, source: 'env', ready: true });
  // 环境变量指向的应用包里没有 agy：不能当成可用，继续在应用目录里找
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps], env: { AGENT_BOARD_GEMINI_APP: path.join(home, 'missing') } }).geminiCli().path, agy);
  // 不去 PATH 上找 agy：PATH 上的同名命令可能是不带桌面端会话的其它版本，不作为 Gemini 桌面端的入口
  const binDir = path.join(home, 'bin');
  writeExecutable(path.join(binDir, 'agy'));
  assert.deepEqual(createLocator({ home, platform: 'linux', appRoots: [], env: { PATH: binDir } }).geminiCli(), notReady);
  // 没有可执行位不算可用
  fs.chmodSync(agy, 0o644);
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps], env: {} }).geminiCli().ready, false);
  for (const platform of ['linux', 'win32']) {
    assert.deepEqual(createLocator({ home, platform, appRoots: [apps], env: { AGENT_BOARD_GEMINI_APP: customApp } }).geminiCli(), notReady, platform);
  }
});

test('locate：Antigravity 的程序文件只记录路径——macOS 在应用包里，Windows 在安装目录的 resources/bin 下，其它系统不检测', () => {
  const home = tempDir('agent-board-locate-');
  const apps = path.join(home, 'Apps');
  const local = path.join(home, 'Local');
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps] }).antigravityServer(), null);
  const macServer = writeFile(path.join(apps, 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server'), '');
  assert.equal(createLocator({ home, platform: 'darwin', appRoots: [apps] }).antigravityServer(), macServer);
  const env = { LOCALAPPDATA: local };
  assert.equal(createLocator({ home, platform: 'win32', env }).antigravityServer(), null);
  const winServer = writeFile(path.join(local, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe'), '');
  assert.equal(createLocator({ home, platform: 'win32', env }).antigravityServer(), winServer);
  assert.deepEqual([
    createLocator({ home, platform: 'win32', env }).hasBundledServer,
    createLocator({ home, platform: 'darwin', appRoots: [apps] }).hasBundledServer,
    createLocator({ home, platform: 'linux', appRoots: [apps] }).hasBundledServer,
    createLocator({ home, platform: 'linux', appRoots: [apps] }).antigravityServer(),
  ], [true, true, false, null]);
  // 两种目录结构互不通用：Windows 不认应用包里的路径
  assert.equal(createLocator({ home, platform: 'win32', env: {}, windowsAntigravityDirs: [apps] }).antigravityServer(), null);
});
