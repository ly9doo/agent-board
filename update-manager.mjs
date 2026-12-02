import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { GITHUB_TOKEN_ENV_VARS } from './memory-config.mjs';

export const UPDATE_REPOSITORY = 'ly9doo/agent-board';
export const GITHUB_RELEASES_API = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`;
const GITHUB_API_HOST = 'api.github.com';
const GITHUB_RELEASE_HOST = 'github.com';
const MAX_RELEASE_BODY = 12_000;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const execFileAsync = promisify(execFile);

/** GitHub 不认请求的原因（接口原样回报，页面据此给出「去设置 / 检查令牌」的入口）：没给令牌，或者给了但 GitHub 不认。 */
export const TOKEN_MISSING = 'GITHUB_TOKEN_MISSING';
export const TOKEN_REJECTED = 'GITHUB_TOKEN_REJECTED';
class GithubError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GithubError';
    this.code = code;
  }
}

/** 请求 GitHub 时带的令牌：环境变量（AGENT_BOARD_GITHUB_TOKEN → GH_TOKEN）优先，其次才是看板 config.json 里保存的；都没有返回 null。 */
export function resolveGithubToken(configured) {
  const env = GITHUB_TOKEN_ENV_VARS.map((name) => process.env[name]).find((value) => value && value.trim());
  const value = String(env || configured || '').trim();
  return value || null;
}
const authorization = (token) => (token ? { Authorization: `Bearer ${token}` } : {});
/** 接口回报失败原因时用：是 GitHub 认证这一类的问题就给出原因码，否则 null。 */
export const githubTokenReason = (error) => (error instanceof GithubError ? error.code : null);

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

export async function fetchLatestRelease({ fetchImpl = globalThis.fetch, timeoutMs = 8_000, signal, token = null } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 不支持联网检查更新');
  const bearer = resolveGithubToken(token);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetchImpl(GITHUB_RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agent-board-update-checker', ...authorization(bearer) },
      signal: controller.signal,
    });
    if (response.status === 404 && !bearer) {
      // 没带令牌：私有仓库对匿名请求就回 404。本机登录过 gh 时借它的登录态再试一次
      if (fetchImpl === globalThis.fetch) {
        try {
          const { stdout } = await execFileAsync('gh', ['api', `repos/${UPDATE_REPOSITORY}/releases/latest`, '--header', 'Accept: application/vnd.github+json'], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
          return parseRelease(JSON.parse(stdout));
        } catch { /* 没有 gh 登录态：在下面给出带办法的提示 */ }
      }
      throw new GithubError(TOKEN_MISSING, 'HTTP 404：这个仓库是私有的，匿名访问不到。在看板的「记忆配置 → 检查更新的令牌」里保存一个有读取权限的 GitHub 令牌即可（也可以改用环境变量 AGENT_BOARD_GITHUB_TOKEN / GH_TOKEN，或者安装 gh 并登录）');
    }
    // 带了令牌还被拒：把原因和办法写进错误里，而不是只报一个状态码
    if (response.status === 401) throw new GithubError(TOKEN_REJECTED, 'GitHub 返回 HTTP 401：令牌无效或已过期。请换一个新的（令牌来自环境变量 AGENT_BOARD_GITHUB_TOKEN / GH_TOKEN 时改环境变量，否则在「记忆配置 → 检查更新的令牌」里重新保存）');
    if (response.status === 403) throw new GithubError(TOKEN_REJECTED, 'GitHub 返回 HTTP 403：令牌没有权限，或者匿名请求的次数超限（每小时 60 次）。给看板一个有读取权限的 GitHub 令牌可以解决');
    if (response.status === 404) throw new GithubError(TOKEN_REJECTED, `GitHub 返回 HTTP 404：这个令牌读不到 ${UPDATE_REPOSITORY}（建令牌时没有选上这个仓库，或者仓库还没有发布过 Release）。权限至少要有 Contents 的读取`);
    if (!response.ok) throw new Error(`GitHub 返回 HTTP ${response.status}`);
    return parseRelease(await response.json());
  } catch (error) {
    if (error instanceof GithubError) throw error;
    if (error?.name === 'AbortError') throw new Error('GitHub 更新检查超时');
    // fetch 连不上时抛的是一句「fetch failed」，具体原因在 cause 里
    if (error instanceof TypeError) throw new Error(`连不上 GitHub（${error.cause?.code ?? error.message}），请检查网络`);
    throw new Error(error?.message || 'GitHub 更新检查失败');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const DOWNLOAD_HOSTS = new Set([GITHUB_RELEASE_HOST, GITHUB_API_HOST, 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_HEADERS = { Accept: 'application/octet-stream', 'User-Agent': 'agent-board-updater' };

/** GitHub 的资产下载一定会 302 到一个带签名的地址：既不能让 fetch「遇到重定向就报错」，也不能无脑跟随。
 *  手动一跳一跳地跟，每一跳都必须还是 https、还在 GitHub 自己的域名下；跳转之后的请求不带令牌（签名地址自带授权）。 */
async function openDownload(fetchImpl, startUrl, headers, signal) {
  let url = startUrl;
  let withAuth = true;
  for (let hop = 0; ; hop += 1) {
    const response = await fetchImpl(url, { headers: withAuth ? headers : DOWNLOAD_HEADERS, signal, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    // 302 的响应体不用读：放掉连接（没有响应体时什么都不做）
    await response.body?.cancel()?.catch(() => {});
    const location = response.headers.get('location');
    let next = null;
    try { next = new URL(location, url); } catch { /* 没给地址或地址无效：下面报错 */ }
    if (!next || next.protocol !== 'https:' || !DOWNLOAD_HOSTS.has(next.hostname)) throw new Error(`更新下载被重定向到了非 https 或 GitHub 以外的地址，已中止（${next?.hostname ?? '地址无效'}）`);
    if (hop >= MAX_DOWNLOAD_REDIRECTS) throw new Error('更新下载的重定向次数过多');
    url = next.href;
    withAuth = false;
  }
}

/** 资产接口对有问题的令牌回 401 / 403 / 404：原因写进错误并标成「令牌被拒」，页面好给出入口。 */
function downloadFailure(status) {
  const hint = status === 401 ? '：令牌无效或已过期，请换一个新的'
    : status === 403 || status === 404 ? '：令牌读不到这个更新包（没有这个仓库的权限，或者令牌已失效）'
      : '';
  return hint ? new GithubError(TOKEN_REJECTED, `更新下载失败（HTTP ${status}）${hint}`) : new Error(`更新下载失败（HTTP ${status}）`);
}

export async function downloadReleaseAsset(asset, destination, { fetchImpl = globalThis.fetch, timeoutMs = 60_000, maxBytes = MAX_DOWNLOAD_BYTES, signal, token = null } = {}) {
  const url = githubUrl(asset?.url, '/ly9doo/agent-board/releases/download/');
  if (!url) throw new Error('更新下载地址无效');
  const bearer = resolveGithubToken(token);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  let response;
  try {
    if (!bearer && Number.isInteger(asset?.id)) {
      try {
        await execFileAsync('gh', ['api', `repos/${UPDATE_REPOSITORY}/releases/assets/${asset.id}`, '--header', 'Accept: application/octet-stream', '--output', destination], { timeout: timeoutMs, maxBuffer: 128 * 1024 });
        const stat = await fsp.stat(destination);
        if (stat.size > maxBytes) throw new Error('更新包超过允许大小');
        await verifyAssetDigest(destination, asset.digest);
        return { destination, bytes: stat.size };
      } catch {
        await fsp.rm(destination, { force: true }).catch(() => {});
      }
    }
    // 带令牌时走 GitHub 文档里的资产接口（私有仓库靠它鉴权）；不带令牌（公开仓库）走 Release 页面上的下载地址
    const start = bearer && Number.isInteger(asset?.id) ? `https://${GITHUB_API_HOST}/repos/${UPDATE_REPOSITORY}/releases/assets/${asset.id}` : url;
    response = await openDownload(fetchImpl, start, { ...DOWNLOAD_HEADERS, ...authorization(bearer) }, controller.signal);
    if (!response.ok || !response.body) throw downloadFailure(response.status);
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
    if (error instanceof GithubError) throw error;
    if (error?.name === 'AbortError') throw new Error('更新下载超时');
    if (error instanceof TypeError) throw new Error(`更新下载中断（${error.cause?.code ?? error.message}），请检查网络后重试`);
    throw new Error(error?.message || '更新下载失败');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
