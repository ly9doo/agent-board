import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 19000 + Math.floor(Math.random() * 500);
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: root,
  env: { ...process.env, AGENT_BOARD_PORT: String(port), AGENT_BOARD_TICK_MS: '60000' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
after(() => child.kill('SIGTERM'));

async function get(pathname) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
      return response;
    } catch {
      await delay(50);
    }
  }
  throw new Error('测试服务启动超时');
}

test('健康检查暴露当前版本，更新写接口拒绝缺少进程令牌的请求', async () => {
  const health = await get('/api/health');
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.match(healthJson.version, /^\d+\.\d+\.\d+$/);

  const response = await fetch(`http://127.0.0.1:${port}/api/update/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 403);
});
