/**
 * desktop/windows/start-windows.ps1 自测（仅 Windows，且装有 Windows PowerShell 时运行；其它情况跳过并写明原因）。
 * 用一个假的 node.cmd 记下自己被谁启动、拿到哪个端口：不启动真的看板，也不打开浏览器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const created = [];
process.on('exit', () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });

/** PowerShell 的完整路径：测试里会把子进程的 PATH 换成只剩系统目录，按名字就启动不了它了。 */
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
  : (process.platform === 'win32' ? '需要 Windows PowerShell（powershell.exe）或 PowerShell 7（pwsh.exe）才能验证启动脚本' : 'Windows 专用：启动脚本只在 Windows 上使用');

test('start-windows.ps1：用 AGENT_BOARD_NODE 指定的 Node 启动，端口默认取 AGENT_BOARD_PORT', { skip: needsPowerShell }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-launcher-'));
  created.push(home);
  const script = path.join(home, 'board', 'desktop', 'windows', 'start-windows.ps1');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(path.join(root, 'desktop', 'windows', 'start-windows.ps1'), script);
  // 假的 node（路径里带空格，顺带验证引号处理）：记下自己的路径和拿到的端口。它不启动服务，所以启动脚本等不到健康检查，以超时退出
  const stub = path.join(home, 'node with spaces', 'node.cmd');
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, '@echo off\r\n>"%STUB_OUT%" echo %~f0^|%AGENT_BOARD_PORT%\r\n');
  const marker = path.join(home, 'called.txt');
  const res = spawnSync(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { cwd: home, encoding: 'utf8', env: { ...process.env, AGENT_BOARD_NODE: stub, AGENT_BOARD_PORT: '18999', STUB_OUT: marker } });
  assert.deepEqual([res.status === 0, fs.readFileSync(marker, 'utf8').trim().split('|')], [false, [stub, '18999']], '用的是指定的 Node、端口是环境变量里的那个；服务没起来，所以启动脚本以超时退出');
});
