import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const unix = process.platform !== 'win32';
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-bootstrap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, 'board', 'runtime');
  await fs.mkdir(runtime, { recursive: true });
  await fs.cp(path.join(root, 'runtime'), runtime, { recursive: true }).catch(() => {});
  const bin = path.join(dir, 'tools');
  await fs.mkdir(bin);
  // 仅保留系统工具，确保测试机器上安装的 Node / Python 不参与探测。
  for (const name of ['uname', 'dirname', 'basename', 'mkdir', 'mktemp', 'rm', 'mv', 'cp', 'cat', 'awk', 'tar', 'shasum', 'sha256sum', 'sleep', 'chmod', 'date', 'lockf', 'flock']) {
    const actual = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' }).stdout.trim();
    if (actual) await fs.symlink(actual, path.join(bin, name));
  }
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux';
  const release = `node-v24.23.0-${platform}-${process.arch}`;
  const archive = path.join(dir, `${release}.tar.gz`);
  const unpacked = path.join(dir, 'fixture', release, 'bin');
  await fs.mkdir(unpacked, { recursive: true });
  const node = '#!/bin/sh\nif [ "$1" = --version ]; then echo v24.23.0; else exit 0; fi\n';
  await fs.writeFile(path.join(unpacked, 'node'), node, { mode: 0o755 });
  assert.equal(spawnSync('tar', ['-czf', archive, '-C', path.join(dir, 'fixture'), release]).status, 0);
  const checksum = createHash('sha256').update(await fs.readFile(archive)).digest('hex');
  await fs.writeFile(path.join(runtime, 'SHASUMS256.txt'), `${checksum}  ${release}.tar.gz\n`);
  await fs.writeFile(path.join(bin, 'curl'), '#!/bin/sh\nfor arg do\n if [ "$previous" = --output ]; then output="$arg"; fi\n previous="$arg"\ndone\nprintf "%s\\n" "$*" >> "$DOWNLOAD_LOG"\nif [ "$BREAK_DOWNLOAD" = 1 ]; then exit 22; fi\ncp "$FIXTURE_ARCHIVE" "$output"\n', { mode: 0o755 });
  const env = { ...process.env, HOME: path.join(dir, 'home'), PATH: bin, AGENT_BOARD_NODE: '', FIXTURE_ARCHIVE: archive, DOWNLOAD_LOG: path.join(dir, 'downloads'), BREAK_DOWNLOAD: '' };
  const managed = path.join(env.HOME, '.local', 'share', 'agent-board', release, 'bin', 'node');
  function run(extra = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn('/bin/bash', [path.join(runtime, 'ensure-node.sh')], { env: { ...env, ...extra } });
      let stdout = '', stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.once('error', reject);
      child.once('close', (status) => resolve({ status, stdout, stderr }));
    });
  }
  return { dir, bin, runtime, env, managed, node, run };
}

test('首次启动缺少 Node：从国内镜像下载、校验、安装；再次启动离线复用', { skip: !unix }, async (t) => {
  const f = await fixture(t);
  const first = await f.run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), f.managed);
  assert.equal(await fs.readFile(f.managed, 'utf8'), f.node);
  assert.match(await fs.readFile(f.env.DOWNLOAD_LOG, 'utf8'), /https:\/\/npmmirror.com\/mirrors\/node\/v24.23.0\//);
  assert.match(first.stderr, /下载/);
  assert.match(first.stderr, /校验/);
  assert.equal((await f.run({ BREAK_DOWNLOAD: '1' })).status, 0, '已有可用运行时不再联网');
  assert.equal((await fs.readFile(f.env.DOWNLOAD_LOG, 'utf8')).trim().split('\n').length, 1);
});

test('已有可用 Node 时优先复用，不下载也不修改原安装', { skip: !unix }, async (t) => {
  const f = await fixture(t);
  const custom = path.join(f.dir, 'custom node');
  await fs.writeFile(custom, f.node, { mode: 0o755 });
  const result = await f.run({ AGENT_BOARD_NODE: custom, BREAK_DOWNLOAD: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), custom);
  await assert.rejects(fs.stat(f.env.DOWNLOAD_LOG));
});

test('旧 Node 不可用时自动准备新运行时，保留旧 Node', { skip: !unix }, async (t) => {
  const f = await fixture(t);
  const old = path.join(f.bin, 'node');
  await fs.writeFile(old, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = await f.run({ AGENT_BOARD_NODE: old });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), f.managed);
  assert.equal(await fs.readFile(old, 'utf8'), '#!/bin/sh\nexit 1\n');
});

test('下载失败或校验不符时不运行安装包、不留下半成品，重试可恢复', { skip: !unix }, async (t) => {
  const f = await fixture(t);
  assert.notEqual((await f.run({ BREAK_DOWNLOAD: '1' })).status, 0);
  await assert.rejects(fs.stat(f.managed));
  const original = await fs.readFile(path.join(f.runtime, 'SHASUMS256.txt'), 'utf8');
  await fs.writeFile(path.join(f.runtime, 'SHASUMS256.txt'), original.replace(/^[a-f0-9]+/, '0'.repeat(64)));
  const corrupt = await f.run();
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /校验/);
  await assert.rejects(fs.stat(f.managed));
  await fs.writeFile(path.join(f.runtime, 'SHASUMS256.txt'), original);
  assert.equal((await f.run()).status, 0);
});

test('同时启动两次时只安装一份运行时，两次均可启动', { skip: !unix }, async (t) => {
  const f = await fixture(t);
  const results = await Promise.all([f.run(), f.run()]);
  for (const result of results) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), f.managed);
  }
  assert.equal((await fs.readFile(f.env.DOWNLOAD_LOG, 'utf8')).trim().split('\n').length, 1);
});


test('异常退出留下的锁文件不会阻塞恢复，并发重启仍只安装一次', { skip: !unix }, async (t) => {
  const f = await fixture(t);
  const lock = path.join(f.env.HOME, '.local/share/agent-board/install.lock');
  await fs.mkdir(path.dirname(lock), { recursive: true });
  await fs.writeFile(lock, '99999999\n');
  const results = await Promise.all(Array.from({ length: 6 }, () => f.run()));
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.equal((await fs.readFile(f.env.DOWNLOAD_LOG, 'utf8')).trim().split('\n').length, 1);
});
