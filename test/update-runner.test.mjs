import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function runRunner(platform, t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-updater-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, platform === 'darwin' ? 'Installed.app' : 'Installed');
  const extracted = path.join(dir, 'release', platform === 'darwin' ? 'AgentBoard.app' : 'AgentBoard');
  const relativeBoard = platform === 'darwin' ? 'Contents/Resources/board' : '';
  for (const [folder, version] of [[target, 'old'], [extracted, 'new']]) {
    const board = path.join(folder, relativeBoard);
    await fs.mkdir(board, { recursive: true });
    await fs.writeFile(path.join(board, 'server.mjs'), version);
    const launcher = path.join(folder, platform === 'darwin' ? 'Contents/MacOS/AgentBoard' : 'desktop/windows/AgentBoard.cmd');
    await fs.mkdir(path.dirname(launcher), { recursive: true });
    await fs.writeFile(launcher, 'test launcher');
  }
  const settings = '{"primaryAgent":"codex","hiddenAgents":["zcode"]}\n';
  await fs.writeFile(path.join(target, relativeBoard, 'config.json'), settings);
  const archive = path.join(dir, 'release.zip');
  await fs.writeFile(archive, 'synthetic archive');
  const preload = path.join(dir, 'preload.mjs');
  await fs.writeFile(preload, `
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const fixture = ${JSON.stringify(extracted)};
const originalSync = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (command === '/usr/bin/pgrep') return { status: 1, stdout: '' };
  if (command === '/usr/bin/ditto' || command === 'powershell.exe') {
    const destination = command === '/usr/bin/ditto' ? args.at(-1) : /-DestinationPath '([^']+)'/.exec(args.at(-1))[1];
    fs.cpSync(fixture, path.join(destination, path.basename(fixture)), { recursive: true });
    return { status: 0 };
  }
  return originalSync(command, args, options);
};
cp.spawn = (command, args) => {
  if (!['/usr/bin/open', 'cmd.exe'].includes(command)) throw new Error('Unexpected process');
  fs.writeFileSync(${JSON.stringify(path.join(dir, 'launched'))}, JSON.stringify({ command, args }));
  return { unref() {} };
};
syncBuiltinESMExports();
`);
  // --import 只接受 URL 或包名：Windows 上的绝对路径（C:\…）必须写成 file:// URL，否则加载预加载桩时直接报
  // ERR_UNSUPPORTED_ESM_URL_SCHEME，根本跑不到更新器本身
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(root, 'update-runner.mjs'), '--archive', archive, '--target', target, '--platform', platform, '--pid', '2147483000'], {
    cwd: dir, env: { ...process.env, HOME: dir, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(exit, 0, stderr);
  assert.equal(await fs.readFile(path.join(target, relativeBoard, 'server.mjs'), 'utf8'), 'new');
  assert.equal(await fs.readFile(path.join(target, relativeBoard, 'config.json'), 'utf8'), settings, '更新必须保留原有主 Agent、分工和展示设置');
  assert.ok(await fs.stat(path.join(dir, 'launched')));
}

test('macOS 更新替换内置服务时保留看板设置', (t) => runRunner('darwin', t));
test('Windows 更新替换便携目录时保留看板设置', (t) => runRunner('win32', t));

test('更新启动器从待替换应用之外的临时副本运行', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-update-stage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const board = path.join(dir, 'Installed.app', 'Contents', 'Resources', 'board');
  await fs.mkdir(board, { recursive: true });
  for (const entry of await fs.readdir(root)) {
    if (entry.endsWith('.mjs')) await fs.copyFile(path.join(root, entry), path.join(board, entry));
  }
  const preload = path.join(dir, 'preload.mjs');
  const captured = path.join(dir, 'spawn.json');
  await fs.writeFile(preload, `
import cp from 'node:child_process';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawn;
cp.spawn = (command, args, options) => {
  if (!args.includes('--archive')) return original(command, args, options);
  fs.writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ command, args, cwd: options.cwd }));
  const child = new EventEmitter(); child.unref = () => {}; child.pid = 123;
  queueMicrotask(() => child.emit('spawn'));
  return child;
};
syncBuiltinESMExports();
globalThis.fetch = async (url) => String(url).endsWith('/releases/latest')
  ? new Response(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://github.com/ly9doo/agent-board/releases/tag/v9.9.9', assets: [{ id: 1, name: 'AgentBoard-v9.9.9-macos-${process.arch}.zip', browser_download_url: 'https://github.com/ly9doo/agent-board/releases/download/v9.9.9/AgentBoard-v9.9.9-macos-${process.arch}.zip' }] }), { status: 200 })
  : new Response('synthetic archive', { status: 200 });
`);
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(board, 'server.mjs')], {
    cwd: board, env: { ...process.env, HOME: dir, TMPDIR: dir, AGENT_BOARD_PORT: String(port), AGENT_BOARD_TICK_MS: '60000', AGENT_BOARD_GITHUB_TOKEN: 'isolated-test-placeholder' },
    stdio: 'ignore',
  });
  t.after(() => child.kill('SIGTERM'));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try { ready = (await fetch(`${base}/api/health`)).ok; } catch { /* 等待本地服务监听 */ }
    if (ready) break;
    await delay(50);
  }
  assert.ok(ready, '隔离更新服务应启动');
  const config = await fetch(`${base}/api/memory-config`).then((response) => response.json());
  const response = await fetch(`${base}/api/update/apply`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ nonce: config.nonce }),
  });
  assert.equal(response.status, 202, await response.text());
  const launch = JSON.parse(await fs.readFile(captured, 'utf8'));
  const installed = await fs.realpath(path.join(dir, 'Installed.app'));
  assert.ok(!(await fs.realpath(launch.args[0])).startsWith(installed + path.sep), '运行中的更新器不能位于待替换目录');
  assert.ok(!(await fs.realpath(launch.cwd)).startsWith(installed), '工作目录不能占用待替换应用');
  assert.equal(await fs.readFile(launch.args[0], 'utf8'), await fs.readFile(path.join(root, 'update-runner.mjs'), 'utf8'));
});
