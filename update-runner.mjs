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
if (!archive || !target || !['darwin', 'win32'].includes(platform) || !Number.isInteger(parentPid)) process.exit(2);

function log(message) { process.stderr.write(`[agent-board-updater] ${message}\n`); }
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
  const backup = `${target}.old-${Date.now()}`;
  await fsp.rename(target, backup);
  try {
    await fsp.rename(extracted, target);
  } catch (error) {
    await fsp.rename(backup, target).catch(() => {});
    throw error;
  }
  if (platform === 'darwin') {
    spawn('/usr/bin/open', [target], { detached: true, stdio: 'ignore' }).unref();
  } else {
    const launcher = path.join(target, 'desktop', 'windows', 'AgentBoard.cmd');
    spawn('cmd.exe', ['/d', '/c', 'start', '', launcher], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
  await fsp.rm(backup, { recursive: true, force: true }).catch(() => {});
}

const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-board-update-'));
try {
  if (!fs.existsSync(archive)) throw new Error('更新包不存在');
  if (!(await waitForExit(parentPid))) throw new Error('旧服务未能退出');
  if (platform === 'darwin') {
    const appPid = spawnSync('/usr/bin/pgrep', ['-f', `${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/Contents/MacOS/AgentBoard`], { encoding: 'utf8' }).stdout.trim().split(/\s+/).filter(Boolean);
    for (const pid of appPid) if (Number(pid) !== process.pid) process.kill(Number(pid), 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  const extracted = await extract(tempDir);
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
