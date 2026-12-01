import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

export const UPDATE_REPOSITORY = 'ly9doo/agent-board';
export const GITHUB_RELEASES_API = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`;
const GITHUB_RELEASE_HOST = 'github.com';
const MAX_RELEASE_BODY = 12_000;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const execFileAsync = promisify(execFile);

function versionParts(value) {
  const raw = String(value ?? '').trim().replace(/^v/i, '').split(/[+-]/, 1)[0];
  if (!/^\d+(?:\.\d+){0,3}$/.test(raw)) throw new Error(`版本号无效：${String(value ?? '')}`);
  return raw.split('.').map(Number);
}

export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
}

function githubUrl(value, pathPrefix = '') {
  let url;
  try { url = new URL(String(value)); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== GITHUB_RELEASE_HOST || url.username || url.password || url.port) return null;
  if (pathPrefix && !url.pathname.startsWith(pathPrefix)) return null;
  return url.href;
}

export function parseRelease(payload) {
  if (!payload || payload.draft || payload.prerelease) throw new Error('GitHub 最新 Release 不可用');
  const tag = String(payload.tag_name ?? '').trim();
  const version = String(tag).replace(/^v/i, '');
  versionParts(version);
  const url = githubUrl(payload.html_url, '/ly9doo/agent-board/releases/');
  if (!url) throw new Error('GitHub Release 地址无效');
  const assets = Array.isArray(payload.assets) ? payload.assets.flatMap((asset) => {
    const name = String(asset?.name ?? '').trim();
    const assetUrl = githubUrl(asset?.browser_download_url, '/ly9doo/agent-board/releases/download/');
    if (!name || !assetUrl || !/^AgentBoard-v\d+(?:\.\d+){1,3}-(?:macos-[A-Za-z0-9_-]+|windows-portable)\.zip$/.test(name)) return [];
    return [{ id: Number.isInteger(asset.id) ? asset.id : null, name, url: assetUrl, size: Number.isFinite(asset.size) ? asset.size : null, digest: typeof asset.digest === 'string' ? asset.digest.slice(0, 200) : null }];
  }) : [];
  return {
    tag,
    version,
    name: String(payload.name ?? tag).slice(0, 200),
    url,
    publishedAt: payload.published_at ? String(payload.published_at) : null,
    body: String(payload.body ?? '').slice(0, MAX_RELEASE_BODY),
    assets,
  };
}

export function selectReleaseAsset(release, { platform = process.platform, arch = process.arch } = {}) {
  const suffix = platform === 'darwin' ? `macos-${arch}` : platform === 'win32' ? 'windows-portable' : null;
  if (!suffix) throw new Error('没有适用于当前平台的 Agent Board 更新包');
  const asset = (release?.assets ?? []).find((item) => item.name === `AgentBoard-v${release.version}-${suffix}.zip`);
  if (!asset) throw new Error(`没有适用于当前平台的 Agent Board 更新包（${suffix}）`);
  return asset;
}

export function isNewerVersion(currentVersion, release) {
  return Boolean(release) && compareVersions(release.version, currentVersion) > 0;
}

export async function verifyAssetDigest(file, digest) {
  if (!digest) return true;
  const match = /^sha256:([a-f0-9]{64})$/i.exec(String(digest).trim());
  if (!match) throw new Error('更新包校验值格式无效');
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  if (hash.digest('hex').toLowerCase() !== match[1].toLowerCase()) throw new Error('更新包校验失败');
  return true;
}

export async function fetchLatestRelease({ fetchImpl = globalThis.fetch, timeoutMs = 8_000, signal } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 不支持联网检查更新');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetchImpl(GITHUB_RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agent-board-update-checker', ...(process.env.AGENT_BOARD_GITHUB_TOKEN || process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.AGENT_BOARD_GITHUB_TOKEN || process.env.GH_TOKEN}` } : {}) },
      signal: controller.signal,
    });
    if (response.status === 404 && fetchImpl === globalThis.fetch && !process.env.AGENT_BOARD_GITHUB_TOKEN && !process.env.GH_TOKEN) {
      try {
        const { stdout } = await execFileAsync('gh', ['api', `repos/${UPDATE_REPOSITORY}/releases/latest`, '--header', 'Accept: application/vnd.github+json'], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
        return parseRelease(JSON.parse(stdout));
      } catch { /* 没有 gh 登录态时在下面给出带办法的提示 */ }
      // 私有仓库对未登录的请求就返回 404：把原因和办法写进错误里，而不是只报一个状态码
      throw new Error(`HTTP ${response.status}：这个仓库是私有的，匿名访问不到。给看板一个有读取权限的 GitHub 令牌（环境变量 AGENT_BOARD_GITHUB_TOKEN 或 GH_TOKEN），或者安装 gh 并登录`);
    }
    if (!response.ok) throw new Error(`GitHub 返回 HTTP ${response.status}`);
    return parseRelease(await response.json());
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('GitHub 更新检查超时');
    throw new Error(error?.message || 'GitHub 更新检查失败');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function downloadReleaseAsset(asset, destination, { fetchImpl = globalThis.fetch, timeoutMs = 60_000, maxBytes = MAX_DOWNLOAD_BYTES, signal } = {}) {
  const url = githubUrl(asset?.url, '/ly9doo/agent-board/releases/download/');
  if (!url) throw new Error('更新下载地址无效');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  let response;
  try {
    if (!process.env.AGENT_BOARD_GITHUB_TOKEN && !process.env.GH_TOKEN && Number.isInteger(asset?.id)) {
      try {
        await execFileAsync('gh', ['api', `repos/${UPDATE_REPOSITORY}/releases/assets/${asset.id}`, '--header', 'Accept: application/octet-stream', '--output', destination], { timeout: timeoutMs, maxBuffer: 128 * 1024 });
        const stat = await fsp.stat(destination);
        if (stat.size > maxBytes) throw new Error('更新包超过允许大小');
        await verifyAssetDigest(destination, asset.digest);
        return { destination, bytes: stat.size };
      } catch (error) {
        await fsp.rm(destination, { force: true }).catch(() => {});
      }
    }
    response = await fetchImpl(url, { headers: { Accept: 'application/octet-stream', 'User-Agent': 'agent-board-updater', ...(process.env.AGENT_BOARD_GITHUB_TOKEN || process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.AGENT_BOARD_GITHUB_TOKEN || process.env.GH_TOKEN}` } : {}) }, signal: controller.signal, redirect: 'error' });
    if (!response.ok || !response.body) throw new Error(`更新下载失败（HTTP ${response.status}）`);
    const expected = Number(response.headers?.get?.('content-length') ?? asset.size ?? 0);
    if (expected > maxBytes) throw new Error('更新包超过允许大小');
    let received = 0;
    const limited = Readable.from((async function* () {
      for await (const chunk of response.body) {
        received += chunk.length;
        if (received > maxBytes) throw new Error('更新包超过允许大小');
        yield chunk;
      }
    })());
    await pipeline(limited, fs.createWriteStream(destination, { flags: 'wx' }));
    await verifyAssetDigest(destination, asset.digest);
    return { destination, bytes: received };
  } catch (error) {
    await fsp.rm(destination, { force: true }).catch(() => {});
    if (error?.name === 'AbortError') throw new Error('更新下载超时');
    throw new Error(error?.message || '更新下载失败');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
