import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions,
  fetchLatestRelease,
  parseRelease,
  selectReleaseAsset,
  verifyAssetDigest,
} from '../update-manager.mjs';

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
