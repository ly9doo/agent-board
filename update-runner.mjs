#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : '';
}

const archive = path.resolve(arg('--archive'));
const target = path.resolve(arg('--target'));
const platform = arg('--platform');
const parentPid = Number(arg('--pid'));
// 运行中的服务所用的 Node 与监听的端口（都可省略）：重启时沿用它，而不是听 PATH 上的 node 和默认端口
const nodeBinary = arg('--node');
const listenPort = arg('--port');
if (!archive || !target || !['darwin', 'win32'].includes(platform) || !Number.isInteger(parentPid)) process.exit(2);
if (listenPort && !/^\d{1,5}$/.test(listenPort)) process.exit(2);

function log(message) { process.stderr.write(`[agent-board-updater] ${message}\n`); }
async function launch(command, args, options) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', ...options });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function waitForExit(pid, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  return !alive(pid);
}
function ensureTarget() {
  if (platform === 'darwin') {
    if (!target.endsWith('.app') || !fs.existsSync(path.join(target, 'Contents', 'MacOS', 'AgentBoard'))) throw new Error('macOS 目标应用无效');
  } else if (!fs.existsSync(path.join(target, 'server.mjs')) || !fs.existsSync(path.join(target, 'desktop', 'windows', 'AgentBoard.cmd'))) {
    throw new Error('Windows 目标目录无效');
  }
}
function findBundle(root) {
  const direct = path.join(root, fs.readdirSync(root, { withFileTypes: true }).find((entry) => entry.isDirectory() && entry.name.endsWith('.app'))?.name ?? '');
  if (direct.endsWith('.app') && fs.existsSync(path.join(direct, 'Contents', 'Resources', 'board', 'server.mjs'))) return direct;
  throw new Error('更新包中没有找到 AgentBoard.app');
}
function findBoardRoot(root) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const candidate = entry.isDirectory() ? path.join(root, entry.name) : root;
    if (fs.existsSync(path.join(candidate, 'server.mjs')) && fs.existsSync(path.join(candidate, 'desktop', 'windows', 'AgentBoard.cmd'))) return candidate;
  }
  throw new Error('更新包中没有找到 AgentBoard Windows 目录');
}
async function extract(tempDir) {
  await fsp.mkdir(tempDir, { recursive: true });
  if (platform === 'darwin') {
    const result = spawnSync('/usr/bin/ditto', ['-x', '-k', archive, tempDir], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error('macOS 更新包解压失败');
    return findBundle(tempDir);
  }
  const command = `Expand-Archive -LiteralPath '${archive.replaceAll("'", "''")}' -DestinationPath '${tempDir.replaceAll("'", "''")}' -Force`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error('Windows 更新包解压失败');
  return findBoardRoot(tempDir);
}
async function replaceAndLaunch(extracted) {
  ensureTarget();
  const boardPath = platform === 'darwin' ? path.join('Contents', 'Resources', 'board') : '';
  try {
    await fsp.copyFile(path.join(target, boardPath, 'config.json'), path.join(extracted, boardPath, 'config.json'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (platform === 'win32') {
    // 便携目录就是用户的安装目录，里面可能有用户自己放的文件（例如指定 Node 的启动器）：新包里没有的同名文件原样带过去，目录不带
    const kept = (await fsp.readdir(target, { withFileTypes: true })).filter((entry) => entry.isFile() && !fs.existsSync(path.join(extracted, entry.name)));
    for (const entry of kept) await fsp.copyFile(path.join(target, entry.name), path.join(extracted, entry.name));
  }
  const backup = `${target}.old-${Date.now()}`;
  await fsp.rename(target, backup);
  try {
    await fsp.rename(extracted, target);
  } catch (error) {
    await fsp.rename(backup, target).catch(() => {});
    throw error;
  }
  const env = { ...process.env };
  if (nodeBinary) env.AGENT_BOARD_NODE = nodeBinary;
  if (listenPort) env.AGENT_BOARD_PORT = listenPort;
  try {
    if (platform === 'darwin') {
      const args = [target];
      if (nodeBinary) args.push('--env', `AGENT_BOARD_NODE=${nodeBinary}`);
      if (listenPort) args.push('--env', `AGENT_BOARD_PORT=${listenPort}`);
      await launch('/usr/bin/open', args, { env });
    } else {
      // 浏览器窗口不退出；SSE 在同一端口重新连接后刷新原窗口，不再次运行桌面启动器。
      await launch(nodeBinary || process.execPath, [path.join(target, 'server.mjs')], { cwd: target, windowsHide: true, env });
    }
  } catch (error) {
    await fsp.rm(target, { recursive: true, force: true });
    await fsp.rename(backup, target);
    throw error;
  }
  await fsp.rm(backup, { recursive: true, force: true }).catch(() => {});
}

const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-board-update-'));
try {
  if (!fs.existsSync(archive)) throw new Error('更新包不存在');
  if (!(await waitForExit(parentPid))) throw new Error('旧服务未能退出');
  const extracted = await extract(tempDir);
  ensureTarget();
  if (platform === 'darwin') {
    const result = spawnSync('/usr/bin/pgrep', ['-f', `^${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/Contents/MacOS/AgentBoard($| )`], { encoding: 'utf8' });
    if (result.error || ![0, 1].includes(result.status)) throw new Error('无法检查旧版桌面进程，已取消更新');
    const appPids = result.stdout.trim().split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid);
    for (const pid of appPids) {
      try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    for (const pid of appPids) if (!(await waitForExit(pid))) throw new Error('旧窗口未能退出，已取消更新，请关闭旧应用后重试');
  }
  await replaceAndLaunch(extracted);
  log('更新完成');
} catch (error) {
  log(error?.message || '更新失败');
  process.exitCode = 1;
} finally {
  await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(archive, { force: true }).catch(() => {});
  const self = fileURLToPath(import.meta.url);
  if (/^agent-board-update-\d+-\d+\.zip\.mjs$/.test(path.basename(self))) {
    try {
      if (await fsp.realpath(self) === await fsp.realpath(`${archive}.mjs`)) await fsp.rm(self, { force: true });
    } catch { /* 只清理本次下载旁的启动器副本 */ }
  }
}
