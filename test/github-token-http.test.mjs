/**
 * 「检查更新的令牌」的接口级自测：起一个隔离的看板服务（临时主目录 + 临时安装目录），把它自己的 fetch 换成桩，
 * 验证没令牌 / 在记忆配置里保存了令牌 / 清除之后「检查更新」的表现，以及接口回给页面的内容里从不出现令牌。
 * 全程不连 GitHub，不碰真实的 config.json。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = `ghp_${'z9Y8'.repeat(9)}`;

test('检查更新的令牌：没令牌时接口回报「缺令牌」；在记忆配置里保存后检查更新带上它；回给页面的内容里从不出现令牌', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-token-http-'));
  let child = null;
  // Windows 上进程的工作目录会被锁住：先结束测试里的服务，再删临时目录
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  // 已安装的看板：把 .mjs 复制到临时目录（config.json 就写在那里，不碰仓库目录）
  const board = path.join(dir, 'board');
  await fs.mkdir(board);
  for (const entry of await fs.readdir(root)) {
    if (entry.endsWith('.mjs')) await fs.copyFile(path.join(root, entry), path.join(board, entry));
  }
  const settingsFile = path.join(board, 'config.json');
  // 桩：记下每次请求带的 Authorization；带对了令牌才回 Release，否则回私有仓库的 404。gh 当作没装（不借本机登录态）
  const seen = path.join(dir, 'seen.json');
  const preload = path.join(dir, 'preload.mjs');
  await fs.writeFile(preload, `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const seen = ${JSON.stringify(seen)};
const token = ${JSON.stringify(TOKEN)};
const realExecFile = cp.execFile;
cp.execFile = (command, ...rest) => {
  if (command !== 'gh') return realExecFile(command, ...rest);
  const callback = rest[rest.length - 1];
  queueMicrotask(() => callback(Object.assign(new Error('gh not found'), { code: 'ENOENT' })));
  return { kill() {} };
};
syncBuiltinESMExports();
globalThis.fetch = async (url, init) => {
  const auth = init?.headers?.Authorization ?? null;
  fs.appendFileSync(seen, JSON.stringify({ url: String(url), auth }) + '\\n');
  if (auth === 'Bearer ' + token) return new Response(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://github.com/ly9doo/agent-board/releases/tag/v9.9.9', assets: [] }), { status: 200 });
  return new Response('{"message":"Not Found"}', { status: 404 });
};
`);
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, AGENT_BOARD_PORT: String(port), AGENT_BOARD_TICK_MS: '60000' };
  delete env.AGENT_BOARD_GITHUB_TOKEN;
  delete env.GH_TOKEN;
  child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(board, 'server.mjs')], { cwd: board, env, stdio: 'ignore' });

  const base = `http://127.0.0.1:${port}`;
  const call = async (pathname, init) => {
    const response = await fetch(`${base}${pathname}`, init);
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  const write = (body) => call('/api/memory-config/apply', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify(body),
  });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i += 1) {
    try { ready = (await fetch(`${base}/api/health`)).ok; } catch { /* 等本地服务监听 */ }
    if (!ready) await delay(50);
  }
  assert.ok(ready, '隔离的看板服务应启动');

  // 1. 没有令牌：私有仓库回 404，接口带上原因码，页面据此给出「设置令牌」
  const missing = await call('/api/update/check');
  assert.deepEqual([missing.status, missing.body.reason], [502, 'GITHUB_TOKEN_MISSING']);
  assert.match(missing.body.error, /私有/);
  let config = (await call('/api/memory-config')).body;
  assert.deepEqual(config.githubToken, { saved: false, source: null, envName: null });

  // 2. 在记忆配置里保存：写进这台机器看板目录的 config.json，接口的返回里没有令牌
  const saved = await write({ nonce: config.nonce, action: 'set-github-token', token: TOKEN });
  assert.deepEqual([saved.status, saved.body.results[0].outcome], [200, 'updated']);
  assert.equal(JSON.stringify(saved.body).includes(TOKEN), false, '保存接口的返回里没有令牌');
  assert.equal(JSON.parse(await fs.readFile(settingsFile, 'utf8')).githubToken, TOKEN);

  // 3. 再检查更新：请求头带上它，桩放行
  const ok = await call('/api/update/check');
  assert.deepEqual([ok.status, ok.body.release.version], [200, '9.9.9']);
  config = (await call('/api/memory-config')).body;
  assert.deepEqual(config.githubToken, { saved: true, source: 'config', envName: null }, '页面只知道「已保存」，拿不到令牌');
  assert.equal(JSON.stringify(config).includes(TOKEN), false, '回给页面的记忆配置里没有令牌');

  // 4. 格式不对：400，已保存的不变，错误信息里也不带令牌
  const bad = await write({ nonce: config.nonce, action: 'set-github-token', token: 'short' });
  assert.deepEqual([bad.status, JSON.parse(await fs.readFile(settingsFile, 'utf8')).githubToken], [400, TOKEN]);
  assert.equal(JSON.stringify(bad.body).includes(TOKEN), false);

  // 5. 清除之后又是「缺令牌」
  const cleared = await write({ nonce: config.nonce, action: 'clear-github-token' });
  assert.equal(cleared.body.results[0].outcome, 'updated');
  assert.equal((await call('/api/update/check')).body.reason, 'GITHUB_TOKEN_MISSING');

  // 桩看到的请求头：没带 → 带 → 没带
  const seenLines = (await fs.readFile(seen, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(seenLines.map((item) => item.auth), [null, `Bearer ${TOKEN}`, null]);
});
