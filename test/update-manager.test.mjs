import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions,
  downloadReleaseAsset,
  fetchLatestRelease,
  parseRelease,
  selectReleaseAsset,
  verifyAssetDigest,
} from '../update-manager.mjs';

const TOKEN_ENV = ['AGENT_BOARD_GITHUB_TOKEN', 'GH_TOKEN'];
function withoutTokenEnv() {
  const saved = Object.fromEntries(TOKEN_ENV.map((key) => [key, process.env[key]]));
  for (const key of TOKEN_ENV) delete process.env[key];
  return () => {
    for (const key of TOKEN_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}
const releaseResponse = () => new Response(JSON.stringify({ tag_name: 'v1.6.5', html_url: 'https://github.com/ly9doo/agent-board/releases/tag/v1.6.5', assets: [] }), { status: 200 });

test('版本比较按 semver 数字段工作并忽略 v 前缀', () => {
  assert.equal(compareVersions('v1.6.4', '1.6.4'), 0);
  assert.equal(compareVersions('1.6.10', '1.6.9'), 1);
  assert.equal(compareVersions('1.5.9', '1.6.0'), -1);
});

test('解析 GitHub release 时只保留可展示的最小字段', () => {
  const release = parseRelease({
    tag_name: 'v1.7.0',
    name: 'Agent Board v1.7.0',
    html_url: 'https://github.com/ly9doo/agent-board/releases/tag/v1.7.0',
    published_at: '2026-12-01T02:00:00Z',
    body: '修复\n\n- 新增更新器',
    draft: false,
    prerelease: false,
    assets: [
      { id: 123, name: 'AgentBoard-v1.7.0-macos-arm64.zip', browser_download_url: 'https://github.com/ly9doo/agent-board/releases/download/v1.7.0/AgentBoard-v1.7.0-macos-arm64.zip', size: 10, digest: 'sha256:abc' },
    ],
  });
  assert.deepEqual(release, {
    tag: 'v1.7.0',
    version: '1.7.0',
    name: 'Agent Board v1.7.0',
    url: 'https://github.com/ly9doo/agent-board/releases/tag/v1.7.0',
    publishedAt: '2026-12-01T02:00:00Z',
    body: '修复\n\n- 新增更新器',
    assets: [{
      id: 123,
      name: 'AgentBoard-v1.7.0-macos-arm64.zip',
      url: 'https://github.com/ly9doo/agent-board/releases/download/v1.7.0/AgentBoard-v1.7.0-macos-arm64.zip',
      size: 10,
      digest: 'sha256:abc',
    }],
  });
});

test('只选择允许 GitHub Release 域名上的当前平台资产', () => {
  const release = {
    version: '1.7.0',
    assets: [
      { id: 1, name: 'AgentBoard-v1.7.0-macos-arm64.zip', url: 'https://github.com/ly9doo/agent-board/releases/download/v1.7.0/AgentBoard-v1.7.0-macos-arm64.zip' },
      { id: 2, name: 'AgentBoard-v1.7.0-windows-portable.zip', url: 'https://github.com/ly9doo/agent-board/releases/download/v1.7.0/AgentBoard-v1.7.0-windows-portable.zip' },
      { id: 3, name: 'evil.zip', url: 'https://example.com/evil.zip' },
    ],
  };
  assert.equal(selectReleaseAsset(release, { platform: 'darwin', arch: 'arm64' }).name, 'AgentBoard-v1.7.0-macos-arm64.zip');
  assert.equal(selectReleaseAsset(release, { platform: 'win32', arch: 'x64' }).name, 'AgentBoard-v1.7.0-windows-portable.zip');
  assert.throws(() => selectReleaseAsset(release, { platform: 'linux', arch: 'x64' }), /没有适用于当前平台/);
});

test('更新包有 sha256 摘要时必须校验文件内容', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-update-test-'));
  const file = path.join(dir, 'update.zip');
  await fs.writeFile(file, 'agent-board');
  await assert.doesNotReject(() => verifyAssetDigest(file, 'sha256:21d39a9b1d5f5a523550260a6182fe66c6f74fd261cc00ccd7f04c22de600364'));
  await assert.rejects(() => verifyAssetDigest(file, 'sha256:0000000000000000000000000000000000000000000000000000000000000000'), /校验失败/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('匿名访问私有仓库得到 404、本机也没有可用的 gh 登录态：错误里写明原因和办法，而不是只报一个状态码', async () => {
  // PATH 指到一个不存在的目录，让 gh 找不到（装了 gh 并登录的机器上这一步会直接成功），并清掉可能存在的令牌
  const saved = { path: process.env.PATH, board: process.env.AGENT_BOARD_GITHUB_TOKEN, gh: process.env.GH_TOKEN, fetch: globalThis.fetch };
  process.env.PATH = path.join(os.tmpdir(), 'agent-board-no-such-dir');
  delete process.env.AGENT_BOARD_GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  globalThis.fetch = async () => new Response('{"message":"Not Found"}', { status: 404 });
  try {
    await assert.rejects(() => fetchLatestRelease(), (error) => /HTTP 404/.test(error.message) && /私有/.test(error.message) && /AGENT_BOARD_GITHUB_TOKEN/.test(error.message));
  } finally {
    process.env.PATH = saved.path;
    globalThis.fetch = saved.fetch;
    for (const [key, value] of [['AGENT_BOARD_GITHUB_TOKEN', saved.board], ['GH_TOKEN', saved.gh]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('检查更新带的令牌：环境变量（AGENT_BOARD_GITHUB_TOKEN 优先于 GH_TOKEN）在前，其次才是看板 config.json 里保存的；都放进 Authorization 请求头', async () => {
  const restore = withoutTokenEnv();
  try {
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push(init.headers.Authorization ?? null); return releaseResponse(); };
    await fetchLatestRelease({ fetchImpl, token: `ghp_${'a'.repeat(36)}` });
    await fetchLatestRelease({ fetchImpl, token: null });
    await fetchLatestRelease({ fetchImpl });
    process.env.GH_TOKEN = `ghp_${'b'.repeat(36)}`;
    await fetchLatestRelease({ fetchImpl, token: `ghp_${'a'.repeat(36)}` });
    process.env.AGENT_BOARD_GITHUB_TOKEN = `ghp_${'c'.repeat(36)}`;
    await fetchLatestRelease({ fetchImpl, token: `ghp_${'a'.repeat(36)}` });
    assert.deepEqual(seen, [
      `Bearer ghp_${'a'.repeat(36)}`, null, null,
      `Bearer ghp_${'b'.repeat(36)}`, `Bearer ghp_${'c'.repeat(36)}`,
    ]);
  } finally {
    restore();
  }
});

test('GitHub 不认时给出原因码：没带令牌的 404 是「缺令牌」，带了令牌的 401 / 403 / 404 是「令牌被拒」；其它状态码、连不上都不带原因', async () => {
  const restore = withoutTokenEnv();
  try {
    const respond = (status) => async () => new Response('{"message":"x"}', { status });
    const token = `ghp_${'a'.repeat(36)}`;
    await assert.rejects(() => fetchLatestRelease({ fetchImpl: respond(404) }), (error) => error.code === 'GITHUB_TOKEN_MISSING' && /私有/.test(error.message));
    for (const status of [401, 403, 404]) {
      await assert.rejects(() => fetchLatestRelease({ fetchImpl: respond(status), token }), (error) => error.code === 'GITHUB_TOKEN_REJECTED' && /令牌/.test(error.message), String(status));
    }
    await assert.rejects(() => fetchLatestRelease({ fetchImpl: respond(500), token }), (error) => error.code === undefined && /HTTP 500/.test(error.message));
    await assert.rejects(() => fetchLatestRelease({ fetchImpl: async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); } }), (error) => error.code === undefined && /连不上 GitHub（ENOTFOUND）/.test(error.message));
  } finally {
    restore();
  }
});

test('下载更新包：GitHub 的下载地址一定会 302 到带签名的地址——手动跟着跳，只认 GitHub 自己的域名，跳转后不带令牌；有令牌走资产接口，没有走 Release 页面的地址', async (t) => {
  const restore = withoutTokenEnv();
  // 不带令牌时会先借本机 gh 的登录态：PATH 指到不存在的目录，保证测到的是 fetch 这条路
  const savedPath = process.env.PATH;
  process.env.PATH = path.join(os.tmpdir(), 'agent-board-no-such-dir');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-download-test-'));
  t.after(async () => {
    process.env.PATH = savedPath;
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const asset = { id: 7, name: 'AgentBoard-v1.7.0-windows-portable.zip', url: 'https://github.com/ly9doo/agent-board/releases/download/v1.7.0/AgentBoard-v1.7.0-windows-portable.zip', size: null, digest: null };
  const token = `ghp_${'a'.repeat(36)}`;
  const file = path.join(dir, 'private.zip');
  const calls = [];
  const privateFetch = async (url, init) => {
    calls.push([new URL(String(url)).hostname, new URL(String(url)).pathname, init.headers.Authorization ?? null, init.redirect]);
    if (String(url) === 'https://api.github.com/repos/ly9doo/agent-board/releases/assets/7') return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/github-production-release-asset/signed?sig=abc' } });
    if (new URL(String(url)).hostname === 'release-assets.githubusercontent.com') return new Response('zip-bytes', { status: 200 });
    throw new Error(`unexpected request: ${url}`);
  };
  const result = await downloadReleaseAsset(asset, file, { fetchImpl: privateFetch, token });
  assert.deepEqual([result.bytes, await fs.readFile(file, 'utf8')], [9, 'zip-bytes']);
  assert.deepEqual(calls, [
    ['api.github.com', '/repos/ly9doo/agent-board/releases/assets/7', `Bearer ${token}`, 'manual'],
    ['release-assets.githubusercontent.com', '/github-production-release-asset/signed', null, 'manual'],
  ], '第一跳带令牌走资产接口，第二跳跟着签名地址走且不带令牌');

  // 跳到 GitHub 以外的地址：中止，不留下载了一半的文件
  const evil = async (url) => (new URL(String(url)).hostname === 'github.com'
    ? new Response(null, { status: 302, headers: { location: 'https://evil.example.com/payload.zip' } })
    : new Response('evil', { status: 200 }));
  const evilFile = path.join(dir, 'evil.zip');
  await assert.rejects(() => downloadReleaseAsset(asset, evilFile, { fetchImpl: evil }), /GitHub 以外/);
  await assert.rejects(fs.stat(evilFile), '中止后不留半个文件');
  // 跳回 http：同样中止
  const insecure = async () => new Response(null, { status: 302, headers: { location: 'http://github.com/whatever' } });
  await assert.rejects(() => downloadReleaseAsset(asset, path.join(dir, 'http.zip'), { fetchImpl: insecure }), /GitHub 以外/);

  // 不带令牌（公开仓库）：从 Release 页面上的地址开始，跟着跳到 objects.githubusercontent.com
  const publicCalls = [];
  const publicFetch = async (url) => {
    const host = new URL(String(url)).hostname;
    publicCalls.push(host);
    return host === 'github.com' ? new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/blob?sig=x' } }) : new Response('public-zip', { status: 200 });
  };
  const publicFile = path.join(dir, 'public.zip');
  assert.equal((await downloadReleaseAsset(asset, publicFile, { fetchImpl: publicFetch })).bytes, 10);
  assert.deepEqual(publicCalls, ['github.com', 'objects.githubusercontent.com']);

  // 资产接口回 401 / 404：令牌有问题，标成「令牌被拒」，原因写进错误
  for (const status of [401, 404]) {
    const rejectedFile = path.join(dir, `rejected-${status}.zip`);
    await assert.rejects(
      () => downloadReleaseAsset(asset, rejectedFile, { fetchImpl: async () => new Response('{"message":"Not Found"}', { status }), token }),
      (error) => error.code === 'GITHUB_TOKEN_REJECTED' && /令牌/.test(error.message) && /HTTP (401|404)/.test(error.message),
      String(status),
    );
    await assert.rejects(fs.stat(rejectedFile));
  }
});
