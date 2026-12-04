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
  if (platform === 'win32') {
    // 用户自己放在便携目录里的文件（例如指定 Node 的启动器）：更新后要还在；目录不带过去
    await fs.writeFile(path.join(target, 'launch.ps1'), 'my launcher');
    await fs.mkdir(path.join(target, 'logs'));
  }
  const archive = path.join(dir, 'release.zip');
  await fs.writeFile(archive, 'synthetic archive');
  const preload = path.join(dir, 'preload.mjs');
  let oldApp = null;
  if (platform === 'darwin') {
    oldApp = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>setTimeout(()=>process.exit(0),1200));setInterval(()=>{},1000);console.log("ready")'], { stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => { if (oldApp.exitCode === null) oldApp.kill('SIGKILL'); });
    await new Promise((resolve) => oldApp.stdout.once('data', resolve));
  }
  await fs.writeFile(preload, `
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
const fixture = ${JSON.stringify(extracted)};
const originalSync = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (command === '/usr/bin/pgrep') return { status: ${oldApp ? 0 : 1}, stdout: '${oldApp?.pid ?? ''}' };
  if (command === '/usr/bin/ditto' || command === 'powershell.exe') {
    const destination = command === '/usr/bin/ditto' ? args.at(-1) : /-DestinationPath '([^']+)'/.exec(args.at(-1))[1];
    fs.cpSync(fixture, path.join(destination, path.basename(fixture)), { recursive: true });
    return { status: 0 };
  }
  return originalSync(command, args, options);
};
cp.spawn = (command, args, options) => {
  if (!['/usr/bin/open', 'C:/custom/node.exe'].includes(command)) throw new Error('Unexpected process: ' + command);
  if (${oldApp?.pid ?? 0}) {
    try { process.kill(${oldApp?.pid ?? 0}, 0); throw new Error('新版打开时旧窗口还没退出'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  fs.writeFileSync(${JSON.stringify(path.join(dir, 'launched'))}, JSON.stringify({ command, args, env: options?.env ?? null }));
  const child = new EventEmitter(); child.unref = () => {};
  queueMicrotask(() => child.emit('spawn'));
  return child;
};
syncBuiltinESMExports();
`);
  // --import 只接受 URL 或包名：Windows 上的绝对路径（C:\…）必须写成 file:// URL，否则加载预加载桩时直接报
  // ERR_UNSUPPORTED_ESM_URL_SCHEME，根本跑不到更新器本身
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(root, 'update-runner.mjs'), '--archive', archive, '--target', target, '--platform', platform, '--pid', '2147483000', '--node', 'C:/custom/node.exe', '--port', '18999'], {
    cwd: dir, env: { ...process.env, HOME: dir, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(exit, 0, stderr);
  assert.equal(await fs.readFile(path.join(target, relativeBoard, 'server.mjs'), 'utf8'), 'new');
  assert.equal(await fs.readFile(path.join(target, relativeBoard, 'config.json'), 'utf8'), settings, '更新必须保留原有主 Agent、分工和展示设置');
  assert.ok(await fs.stat(path.join(dir, 'launched')));
  const launch = JSON.parse(await fs.readFile(path.join(dir, 'launched'), 'utf8'));
  if (platform === 'win32') {
    assert.equal(launch.command, 'C:/custom/node.exe', '更新只启动服务，原浏览器窗口继续使用');
    assert.deepEqual(launch.args, [path.join(target, 'server.mjs')], '不再调用会打开新窗口的桌面启动器');
    // 重启沿用上一版服务的 Node 和端口：交给启动脚本的环境变量，与 start.sh 同一约定
    assert.deepEqual([launch.env.AGENT_BOARD_NODE, launch.env.AGENT_BOARD_PORT], ['C:/custom/node.exe', '18999'], '重启沿用上一版服务的 Node 和端口');
    assert.equal(await fs.readFile(path.join(target, 'launch.ps1'), 'utf8'), 'my launcher', '安装目录里用户新包没有的文件原样保留');
    await assert.rejects(fs.stat(path.join(target, 'logs')), '目录不带过去');
  } else {
    assert.ok(launch.args.includes('AGENT_BOARD_PORT=18999'));
    assert.ok(launch.args.includes('AGENT_BOARD_NODE=C:/custom/node.exe'));
  }
}

test('macOS 更新替换内置服务时保留看板设置', (t) => runRunner('darwin', t));
test('Windows 更新替换便携目录时保留看板设置与用户自己的文件，并沿用原来的 Node 和端口重启', (t) => runRunner('win32', t));

test('应用更新时启动器从待替换目录之外的副本运行，并把当前服务的 Node 和端口交给它', async (t) => {
  const win32 = process.platform === 'win32';
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-update-stage-'));
  let child = null;
  const leftovers = [];
  // Windows 上进程的工作目录会被锁住：先结束测试里的服务，再删临时目录。下载的更新包和更新器的暂存副本
  // 平时由更新器自己清理，测试里更新器是桩，留给这里的收尾
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    for (const file of leftovers) await fs.rm(file, { force: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });
  // 已安装的看板：macOS 是应用包里的 board 目录，Windows 是带 desktop\windows\AgentBoard.cmd 的便携目录
  const installed = path.join(dir, win32 ? 'Installed' : 'Installed.app');
  const board = win32 ? installed : path.join(installed, 'Contents', 'Resources', 'board');
  await fs.mkdir(board, { recursive: true });
  for (const entry of await fs.readdir(root)) {
    if (entry.endsWith('.mjs')) await fs.copyFile(path.join(root, entry), path.join(board, entry));
  }
  if (win32) {
    await fs.mkdir(path.join(installed, 'desktop', 'windows'), { recursive: true });
    await fs.writeFile(path.join(installed, 'desktop', 'windows', 'AgentBoard.cmd'), 'test launcher');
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
  ? new Response(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://github.com/ly9doo/agent-board/releases/tag/v9.9.9', assets: [{ id: 1, name: 'AgentBoard-v9.9.9-${win32 ? 'windows-portable' : `macos-${process.arch}`}.zip', browser_download_url: 'https://github.com/ly9doo/agent-board/releases/download/v9.9.9/AgentBoard-v9.9.9-${win32 ? 'windows-portable' : `macos-${process.arch}`}.zip' }] }), { status: 200 })
  : new Response('synthetic archive', { status: 200 });
`);
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(board, 'server.mjs')], {
    // USERPROFILE：Windows 上 os.homedir() 看的是它，指到临时目录，不读真实的主目录
    cwd: board, env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, AGENT_BOARD_PORT: String(port), AGENT_BOARD_TICK_MS: '60000', AGENT_BOARD_GITHUB_TOKEN: 'isolated-test-placeholder' },
    stdio: 'ignore',
  });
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
  const at = (flag) => launch.args[launch.args.indexOf(flag) + 1];
  assert.deepEqual([at('--node'), at('--port'), at('--platform')], [process.execPath, String(port), process.platform], '重启沿用当前服务的 Node 和端口');
  const realInstalled = await fs.realpath(installed);
  assert.ok(!(await fs.realpath(launch.args[0])).startsWith(realInstalled + path.sep), '运行中的更新器不能位于待替换目录');
  assert.ok(!(await fs.realpath(launch.cwd)).startsWith(realInstalled), '工作目录不能占用待替换应用');
  assert.equal(await fs.readFile(launch.args[0], 'utf8'), await fs.readFile(path.join(root, 'update-runner.mjs'), 'utf8'));
  leftovers.push(launch.args[0], at('--archive'));
});
