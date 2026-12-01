/**
 * gemini-collector.mjs 自测：node --test test/
 * 全部在临时主目录里用伪造的诊断日志进行，不读真实的 Gemini 缓存目录，更不碰它的数据库。
 * 采集器只统计事件次数与时间，这里反复核对：日志正文绝不会出现在结果里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGeminiCollector } from '../gemini-collector.mjs';
import { createLocator } from '../locate.mjs';
import { DESKTOP_INDEX_STATUS } from '../gemini-protocol-dispatch.mjs';

const created = [];
process.on('exit', () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
};
const logsDir = (home) => path.join(home, 'Library', 'Caches', 'com.google.GeminiMacOS', 'Logs');
const dataDir = (home) => path.join(home, 'Library', 'Application Support', 'com.google.GeminiMacOS');
const line = (ts, thread, file, func, message) => `${ts} [${thread}] [${file}.swift ${func}():12] ${message}\n`;

/** 真实日志的行格式：时间戳(本地时间) [线程] [文件.swift 函数():行] 消息；另有多行消息的续行（不以时间戳开头）。 */
function fakeLog() {
  return [
    line('20261201-100000.001', 'com.apple.main-thread', 'QuotaEnforcementServiceImpl', 'fetchQuotaInfo', 'SECRET-TOKEN-abc'),
    line('20261201-100001.002', 'com.apple.main-thread', 'QuotaEnforcementServiceImpl', 'fetchModeFeatureQuota', 'mode=SECRET-TOKEN-abc'),
    line('20261201-100002.003', 'com.apple.main-thread', 'UsageLimitsServiceImpl', 'performSmartModelSelectionFetch', 'x'),
    line('20261201-100003.004', 'worker #1', 'ConversationUpdateMonitor', 'onChange', 'conversation body SECRET-TOKEN-abc'),
    '    continuation line without timestamp SECRET-TOKEN-abc\n',
    line('20261201-100004.005', 'com.apple.main-thread', 'JanusClientSyncServiceImpl', 'onChange', 'sync'),
    line('20261201-100005.006', 'com.apple.main-thread', 'MemoryPressureMonitor', 'logPressure', 'pressure SECRET-TOKEN-abc'),
  ].join('');
}
const localMs = (text) => {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.(\d{3})$/.exec(text);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])).getTime();
};

const noApps = (home) => createLocator({ home, env: {}, platform: 'darwin', appRoots: [] });

test('gemini-collector: 没有 Gemini 客户端的日志目录时如实返回「没有可解析的会话」：不抛错、items 为空、不伪造会话卡片', () => {
  const home = tempDir('agent-board-gemini-');
  const collector = createGeminiCollector({ home, platform: 'darwin', locator: noApps(home) });
  const result = collector.collect();
  assert.equal(result.key, 'gemini');
  assert.deepEqual([result.items, result.total], [[], 0], 'Gemini 没有可供看板解析的会话文件：绝不伪造卡片');
  assert.equal(result.client.supported, true);
  assert.deepEqual([result.client.logs, result.client.events], [null, null]);
  assert.deepEqual([result.client.dataDir.path, result.client.dataDir.exists], [dataDir(home), false]);
  assert.deepEqual([result.client.cli.ready, result.client.app], [false, { path: null, exists: false }]);
  assert.match(result.note, /会话|卡片/);
  assert.equal(fs.existsSync(dataDir(home)), false, '只做存在性检查，不创建目录');
});

test('gemini-collector: 只统计诊断日志尾部里额度 / 会话相关组件的事件次数与时间——日志正文、消息内容绝不输出', () => {
  const home = tempDir('agent-board-gemini-');
  const file = path.join(logsDir(home), 'diagnostic20261201-092201-D21A.log');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, fakeLog());
  const mtime = localMs('20261201-100005.006') + 60_000;
  fs.utimesSync(file, mtime / 1000, mtime / 1000);
  fs.mkdirSync(dataDir(home), { recursive: true });
  fs.writeFileSync(path.join(dataDir(home), 'accounts.sqlite'), 'SECRET-TOKEN-abc');
  const reads = [];
  const collector = createGeminiCollector({
    home, platform: 'darwin', locator: noApps(home),
    readRange: (target, start, end) => { reads.push(target); return fs.readFileSync(target).subarray(start, end); },
  });
  const result = collector.collect();
  assert.deepEqual(result.client.events, { quotaCheck: 1, modeFeatureQuota: 1, usageLimits: 1, conversationMonitor: 1, clientSync: 1, other: 1 });
  assert.deepEqual([result.client.logs.files, result.client.logs.bytes, result.client.logs.updatedAtMs, result.client.logs.lastEventMs, result.client.logs.partial], [1, Buffer.byteLength(fakeLog()), mtime, localMs('20261201-100005.006'), false]);
  assert.equal(result.updatedMs, localMs('20261201-100005.006'), 'Agent 的更新时间取最近一次事件');
  assert.deepEqual([result.client.dataDir.exists, result.items, result.total], [true, [], 0]);
  const json = JSON.stringify(result);
  assert.equal(json.includes('SECRET-TOKEN-abc'), false, '日志正文与数据库内容都不能出现在结果里');
  for (const leak of ['fetchQuotaInfo', 'performSmartModelSelectionFetch', 'conversation body', 'accounts.sqlite']) assert.equal(json.includes(leak), false, leak);
  assert.deepEqual(reads, [file], '只读日志文件；数据库文件只查存在性，绝不读');
  assert.match(result.note, /不读取.*数据库|不读/);
});

test('gemini-collector: 大文件只读尾部（有字节预算），读不全时标 partial；多个日志按修改时间新→旧排队，数量有上限', () => {
  const home = tempDir('agent-board-gemini-');
  fs.mkdirSync(logsDir(home), { recursive: true });
  const tailLine = line('20261201-120000.000', 't', 'QuotaEnforcementServiceImpl', 'fetchQuotaInfo', 'x');
  const filler = line('20261201-110000.000', 't', 'Nothing', 'nothing', 'y'.repeat(200));
  const big = path.join(logsDir(home), 'diagnosticA.log');
  // 前 2MB 是无关行，最后才是额度事件：只有尾部被读到
  fs.writeFileSync(big, filler.repeat(Math.ceil((2 << 20) / filler.length)) + tailLine);
  fs.utimesSync(big, 2_000_000_000, 2_000_000_000);
  const result = createGeminiCollector({ home, platform: 'darwin', locator: noApps(home) }).collect();
  assert.equal(result.client.logs.partial, true, '没读完整个文件要如实标注');
  assert.equal(result.client.events.quotaCheck, 1, '尾部的事件能数到');
  assert.ok(result.client.logs.scannedBytes < (2 << 20) + 1000, '扫描量受预算限制');
  assert.ok(result.client.logs.bytes > 2 << 20, '文件总大小如实记录');

  // 太多日志文件：只扫最新的几个，其余只计数
  for (let index = 0; index < 12; index += 1) {
    const file = path.join(logsDir(home), `diagnostic202611${String(index + 1).padStart(2, '0')}-000000-000${index}.log`);
    fs.writeFileSync(file, line('20261101-000000.000', 't', 'Nothing', 'nothing', 'z'));
    fs.utimesSync(file, 1_000_000_000 + index, 1_000_000_000 + index);
  }
  const many = createGeminiCollector({ home, platform: 'darwin', locator: noApps(home) }).collect();
  assert.equal(many.client.logs.files, 13);
  assert.equal(many.client.logs.scannedFiles, 8, '一次最多扫 8 个文件');
  assert.equal(many.client.logs.partial, true);
  // 无关文件不进日志目录：只认 diagnostic*.log
  fs.writeFileSync(path.join(logsDir(home), 'other.log'), 'SECRET-TOKEN-abc');
  assert.equal(createGeminiCollector({ home, platform: 'darwin', locator: noApps(home) }).collect().client.logs.files, 13);
});

test('gemini-collector: 读日志前先过统一拦截；被拦截的文件跳过并如实说明原因', () => {
  const home = tempDir('agent-board-gemini-');
  const file = path.join(logsDir(home), 'diagnostic.log');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, fakeLog());
  const guarded = [];
  const result = createGeminiCollector({
    home, platform: 'darwin', locator: noApps(home),
    readGuard: (target) => { guarded.push(target); throw new Error('疑似凭据文件，拒绝读取'); },
  }).collect();
  assert.deepEqual(guarded, [file]);
  assert.equal(result.client.events, null, '被拦截就什么都不统计');
  assert.equal(result.client.logs.error, '疑似凭据文件，拒绝读取');
  assert.equal(JSON.stringify(result).includes('SECRET-TOKEN-abc'), false);
});

test('gemini-collector: 只在 macOS 上有 Gemini 桌面端与诊断日志；其它平台如实返回「不检测」，不做任何猜测', () => {
  const home = tempDir('agent-board-gemini-');
  fs.mkdirSync(logsDir(home), { recursive: true });
  fs.writeFileSync(path.join(logsDir(home), 'diagnostic.log'), fakeLog());
  for (const platform of ['linux', 'win32']) {
    const result = createGeminiCollector({ home, platform, locator: createLocator({ home, env: {}, platform, appRoots: [] }) }).collect();
    assert.equal(result.client.supported, false);
    assert.deepEqual([result.client.logs, result.client.events, result.client.app], [null, null, null]);
    assert.match(result.client.reason, /macOS/);
    assert.equal(result.client.cli.ready, false);
  }
});

test('gemini-collector: 应用包与内置命令行 agy 只记录存在性与路径（来自 locate.mjs），绝不执行', () => {
  const home = tempDir('agent-board-gemini-');
  const app = path.join(home, 'Apps', 'Gemini.app');
  fs.mkdirSync(path.join(app, 'Contents', 'Helpers'), { recursive: true });
  const agy = path.join(app, 'Contents', 'Helpers', 'agy');
  fs.writeFileSync(agy, '#!/bin/sh\n');
  fs.chmodSync(agy, 0o755);
  const locator = createLocator({ home, env: {}, platform: 'darwin', appRoots: [path.join(home, 'Apps')] });
  const result = createGeminiCollector({ home, platform: 'darwin', locator }).collect();
  assert.deepEqual([result.client.app, result.client.cli], [{ path: app, exists: true }, { path: agy, source: 'bundle', ready: true }]);
});

test('gemini-collector: 「作为派发目标」的结论与适配器同一份常量：没有桌面侧会话列表，client-required 在发送前阻断——无论装没装、是不是 macOS 都如实给出', () => {
  const home = tempDir('agent-board-gemini-');
  const expected = {
    protocol: 'gemini-acp', sessionKind: 'conversation',
    clientRequired: { supported: DESKTOP_INDEX_STATUS.supported, reason: DESKTOP_INDEX_STATUS.reason, detail: DESKTOP_INDEX_STATUS.detail, nextStep: DESKTOP_INDEX_STATUS.nextStep },
  };
  assert.equal(DESKTOP_INDEX_STATUS.supported, false, '当前版本没有可只读核对的 Gemini 桌面侧会话列表');
  const darwin = createGeminiCollector({ home, platform: 'darwin', locator: noApps(home) }).collect();
  const other = createGeminiCollector({ home, platform: 'win32', locator: createLocator({ home, env: {}, platform: 'win32', appRoots: [] }) }).collect();
  for (const result of [darwin, other]) {
    assert.deepEqual(result.target, expected);
    assert.equal(Object.isFrozen(result.target), true, '结论是静态常量，页面与适配器不会各说各话');
    assert.match(result.target.clientRequired.reason, /desktop_index_unavailable/);
    assert.match(result.target.clientRequired.detail, /发送前阻断|不向 Gemini 派发/);
    assert.match(result.target.clientRequired.nextStep, /主 Agent 自己执行/);
  }
  assert.equal(darwin.target, other.target, '两端返回同一个冻结对象');
});
