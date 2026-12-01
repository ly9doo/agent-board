/**
 * Gemini 客户端的只读采集器：只输出元数据，不输出任何会话内容。
 *
 * Gemini.app（macOS）把会话放在本地数据库里（~/Library/Application Support/com.google.GeminiMacOS，含账号信息），看板不读它；
 * 可读的只有诊断日志 ~/Library/Caches/com.google.GeminiMacOS/Logs/diagnostic*.log。诊断日志里也没有稳定的 token 用量 /
 * 额度数值字段（只有组件调用记录；文件里出现的 gemini/argo 一类字样是代码路径，不是模型名），所以这个采集器：
 *  - 不产生任何会话卡片（items 恒为空）——绝不拿日志事件伪造客户端会话状态；
 *  - 只统计尾部窗口里额度 / 会话相关组件的事件次数，日志文件的个数 / 大小 / 修改时间，以及最近一次事件的时间（日志时间戳是本地时间）；
 *  - 日志正文（消息内容、多行消息的续行）解析后即弃，绝不输出。
 * Gemini 与 Antigravity 即使显示同名模型也各自独立统计：这里是 gemini 这一维，不并入 antigravity。
 * 只在 macOS 上有 Gemini 桌面端与诊断日志；其它平台如实返回「不检测」，不做任何猜测。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DESKTOP_INDEX_STATUS, PROTOCOL } from './gemini-protocol-dispatch.mjs';

/**
 * Gemini 作为派发目标的静态结论（给首页「能力提示」用）：协议上能建原生会话，但 client-required 要的桌面侧会话列表当前没有，
 * 所以在发送前阻断。与适配器用的是同一份常量（DESKTOP_INDEX_STATUS），页面不会说出和适配器不一样的话。
 */
const TARGET = Object.freeze({
  protocol: PROTOCOL,
  sessionKind: 'conversation',
  clientRequired: Object.freeze({
    supported: DESKTOP_INDEX_STATUS.supported,
    reason: DESKTOP_INDEX_STATUS.reason,
    detail: DESKTOP_INDEX_STATUS.detail,
    nextStep: DESKTOP_INDEX_STATUS.nextStep,
  }),
});

/** 一次最多扫几个日志文件、每个文件只读尾部多少字节、总共读多少字节。读不全时如实标注 partial。 */
const MAX_FILES = 8;
const TAIL_BYTES = 256 << 10;
const TOTAL_BYTES = 1 << 20;
const LOG_RE = /^diagnostic.*\.log$/i;
/** 行首结构：时间戳 [线程] [文件.swift 函数():行] 消息。只认这一段，消息内容不进内存里的任何结果。 */
const EVENT_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.(\d{3})\s+\[[^\]]*\]\s+\[([A-Za-z0-9_]+)\.swift\s+([A-Za-z0-9_]+)\(/;
/** 组件归类：按日志里的「文件名.swift 函数名」识别，识别不出的算 other。只输出归类后的计数，不输出名字本身。 */
const COMPONENTS = Object.freeze([
  { file: 'QuotaEnforcementServiceImpl', kind: (func) => (func === 'fetchQuotaInfo' ? 'quotaCheck' : func === 'fetchModeFeatureQuota' ? 'modeFeatureQuota' : 'other') },
  { file: 'UsageLimitsServiceImpl', kind: () => 'usageLimits' },
  { file: 'ConversationUpdateMonitor', kind: () => 'conversationMonitor' },
  { file: 'JanusClientSyncServiceImpl', kind: () => 'clientSync' },
]);
const NOTE = 'Gemini 没有可供看板解析的会话文件（会话在本地数据库里，看板不读取）；这一列只显示客户端活动，不显示会话卡片，也不伪造客户端会话状态';
const UNSUPPORTED = 'Gemini 桌面端与它的诊断日志目前只在 macOS 上检测得到；Windows / Linux 暂不检测，不做猜测';

const emptyEvents = () => ({ quotaCheck: 0, modeFeatureQuota: 0, usageLimits: 0, conversationMonitor: 0, clientSync: 0, other: 0 });

const localMs = (match) => new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7])).getTime();

const kindOf = (file, func) => {
  for (const component of COMPONENTS) {
    if (file.startsWith(component.file)) return component.kind(func);
  }
  return 'other';
};

const isDir = (target) => {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
};
const defaultStat = (target) => {
  try { const st = fs.statSync(target); return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null; } catch { return null; }
};
const defaultReaddir = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => ({ name: entry.name, isFile: () => true, isDirectory: () => false })); } catch { return []; }
};

/**
 * @param {object} options
 * @param {string} options.home 用户主目录
 * @param {string} [options.platform] 操作平台（process.platform），只有 darwin 检测
 * @param {ReturnType<import('./locate.mjs').createLocator>} options.locator 应用包与内置命令行 agy 的定位（只记录存在性与路径，绝不执行）
 * @param {(file: string, start: number, end: number) => Buffer} [options.readRange] 只读入口（server.mjs 注入；缺省直接只读打开）
 * @param {(file: string) => object|null} [options.statSafe]
 * @param {(dir: string) => Array} [options.readdirSafe]
 * @param {(file: string) => void} [options.readGuard] 读取前的统一拦截（拒绝疑似凭据文件）
 */
export function createGeminiCollector({ home, platform = process.platform, locator, readRange, statSafe = defaultStat, readdirSafe = defaultReaddir, readGuard = () => {} } = {}) {
  if (!home) throw new TypeError('Gemini 采集器需要用户主目录（home）');
  if (!locator) throw new TypeError('Gemini 采集器需要应用包定位（locator）');
  const read = readRange ?? ((file, start, end) => {
    readGuard(file);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.max(0, end - start));
      return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start));
    } finally {
      fs.closeSync(fd);
    }
  });
  const paths = Object.freeze({
    logDir: path.join(home, 'Library', 'Caches', 'com.google.GeminiMacOS', 'Logs'),
    // 只查存在性，绝不读：里面是 Gemini 的本地数据库与设置
    dataDir: path.join(home, 'Library', 'Application Support', 'com.google.GeminiMacOS'),
  });
  const supported = platform === 'darwin';

  /** 数一段尾部里完整行的事件；开头可能是被截断的半行、末尾可能是没写完的半行，都跳过。返回 { events, lines, lastMs }。 */
  function countEvents(text, skipFirst) {
    const events = emptyEvents();
    let lines = 0;
    let lastMs = null;
    const segments = text.split('\n');
    if (skipFirst) segments.shift();
    segments.pop(); // 末尾要么是换行后的空串，要么是还没写完的半行，都不算
    for (const segment of segments) {
      const match = EVENT_RE.exec(segment);
      if (!match) continue;
      lines += 1;
      events[kindOf(match[8], match[9])] += 1;
      const ms = localMs(match);
      if (Number.isFinite(ms) && (lastMs === null || ms > lastMs)) lastMs = ms;
    }
    return { events, lines, lastMs };
  }

  function scanLogs() {
    if (!isDir(paths.logDir)) return null;
    const entries = [];
    for (const entry of readdirSafe(paths.logDir)) {
      if (typeof entry.isDirectory === 'function' && entry.isDirectory()) continue;
      if (!LOG_RE.test(entry.name)) continue;
      const file = path.join(paths.logDir, entry.name);
      const st = statSafe(file);
      if (st) entries.push({ file, size: st.size, mtimeMs: st.mtimeMs });
    }
    // 新→旧；同修改时间按名字，顺序稳定
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
    const logs = {
      dir: paths.logDir,
      files: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
      updatedAtMs: entries.length ? Math.max(...entries.map((entry) => entry.mtimeMs)) : null,
      scannedFiles: 0,
      scannedBytes: 0,
      lastEventMs: null,
      partial: false,
      error: null,
    };
    const events = emptyEvents();
    let budget = TOTAL_BYTES;
    let lines = 0;
    try {
      for (const entry of entries.slice(0, MAX_FILES)) {
        const want = Math.min(entry.size, TAIL_BYTES, budget);
        if (want <= 0) break;
        const buf = read(entry.file, entry.size - want, entry.size);
        budget -= buf.length;
        logs.scannedFiles += 1;
        logs.scannedBytes += buf.length;
        if (buf.length < entry.size) logs.partial = true;
        const counted = countEvents(buf.toString('utf8'), entry.size > buf.length);
        lines += counted.lines;
        for (const key of Object.keys(events)) events[key] += counted.events[key];
        if (counted.lastMs !== null && (logs.lastEventMs === null || counted.lastMs > logs.lastEventMs)) logs.lastEventMs = counted.lastMs;
      }
    } catch (err) {
      // 被统一拦截或读不出来：停在这里，已经数到的照常给出，并写明原因
      logs.error = String(err?.message ?? err).slice(0, 200);
    }
    logs.partial = logs.partial || entries.length > logs.scannedFiles;
    return { logs, events: logs.scannedFiles > 0 ? events : null, lines };
  }

  function collect() {
    const cli = locator.geminiCli();
    const app = supported ? locator.macApp('Gemini.app') : null;
    const client = {
      supported,
      reason: supported ? null : UNSUPPORTED,
      app: supported ? { path: app, exists: app !== null } : null,
      cli: { path: cli.path, source: cli.source, ready: cli.ready },
      // 只查存在性（目录存在 = 装过 / 用过）；里面的数据库与设置不读
      dataDir: { path: paths.dataDir, exists: isDir(paths.dataDir) },
      logs: null,
      events: null,
    };
    if (!supported) return { key: 'gemini', items: [], total: 0, updatedMs: 0, client, target: TARGET, note: NOTE };
    const scanned = scanLogs();
    if (scanned) {
      client.logs = scanned.logs;
      client.events = scanned.events;
    }
    return {
      key: 'gemini',
      // 不产生会话卡片：Gemini 的会话在本地数据库里，看板不读，也不拿日志事件冒充
      items: [],
      total: 0,
      updatedMs: scanned?.logs.lastEventMs ?? scanned?.logs.updatedAtMs ?? 0,
      client,
      target: TARGET,
      note: NOTE,
    };
  }

  return { collect, paths };
}
