/**
 * 模型用量（只读采集）：各 Agent / 模型的生成速度、今日消耗、上下文余量、限额与重置时间。
 *
 * 数据来源与提取范围——解析后只保留时间、token 数、模型名与限额数字，其余内容即弃：
 *  - ZCode rollout（model-io-*.jsonl）：每次模型调用的耗时、token 用量、模型名、完成原因；
 *    响应头只认限额类字段（x-ratelimit-*、anthropic-ratelimit-*、retry-after）的名字与数值。
 *  - Codex rollout：token_usage_record / token_count（用量、上下文窗口、限额快照）、turn_context 与
 *    thread_settings_applied（模型、推理强度、提供方）、task_started / task_complete（轮次、首字延迟）。
 *    单次回复的耗时日志里没有：按「上一条 token_count（请求发出）到最后一个模型产出片段落盘」估算。
 *    超过 64KB 的记录（工具输出、推理正文）只看开头 600 个字符判定类型，不整体解码。
 *  - Antigravity transcript：规划回复的 token 用量与模型名，用户输入标记轮次起点。时间只有秒级且成批写入，
 *    单次耗时不可靠，只统计每分钟产出。
 *  - Antigravity language_server.log：只匹配「额度用尽 … Resets in XmYs」这类错误行里的时间戳与时长。
 * 日志里没有的（中转 / 自定义提供方不返回限额与重置时间、ZCode 日志不记录上下文窗口）如实返回空值，
 * 由页面标注「未提供」；看板不使用任何密钥去查询余额。
 *
 * 今日 = 本地时间 00:00 起，跨天时清空重来。首次纳入文件时分拍读取（每拍有字节与时间预算），读完之前该
 * Agent 的 scanning 为真。所有文件内容都经注入的 readRange（server.mjs 的只读入口）。
 */
import path from 'node:path';
import { AGENT_KEYS } from './agent-registry.mjs';

const AGENTS = AGENT_KEYS;
/** 没有用量采集器的一端：写明为什么没有数值（不伪造 0 用量）。Gemini 的诊断日志只有组件调用记录，没有 token / 额度数值。 */
const UNAVAILABLE_NOTES = Object.freeze({
  gemini: 'Gemini 客户端的诊断日志里没有 token 用量与额度数值，看板也不读取它的本地数据库：用量未提供。Gemini 与 Antigravity 的额度分别统计，不合并',
});
const MINUTE = 60_000;
/** 速度样本与每分钟产出的统计窗口（分钟）。 */
const RATE_WINDOW_MIN = 30;
/** 速度折线保留的调用次数，以及「近期平均」取最近多少次调用。 */
const SPEED_SAMPLES = 24;
const SPEED_AVG_CALLS = 10;
/** 轮次多久没有新记录就不再算进行中。 */
const TURN_STALE_MS = 30 * MINUTE;
/** 单拍的时间预算（毫秒）：超了就留到下一拍，不拖慢看板。 */
const TIME_BUDGET_MS = 40;
const DIR_LIST_INTERVAL_MS = 15_000;

const ZCODE_FILE_RE = /^(?:model-io-)?(sess_[0-9a-zA-Z-]+)\.jsonl$/;
const ZCODE_PIECE = 4 << 20;
const ZCODE_BUDGET = 8 << 20;
/** 首次纳入时先读文件尾部这么多字节：最近的速度与当前轮次立即可用，今日更早的记录随后补齐。 */
const ZCODE_TAIL = 8 << 20;

const CODEX_FILE_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})\.jsonl$/i;
const CODEX_PIECE = 4 << 20;
const CODEX_FEED_BUDGET = 32 << 20;
/** 超过这个长度的记录不整体解码：用量相关的记录都很短，长记录是工具输出、推理正文之类。 */
const CODEX_LINE_LIMIT = 64 << 10;
/** turn_context 带着整段指令正文，比用量记录长一些，仍在这一上限内才解析。 */
const CODEX_SETTINGS_LIMIT = 1024 << 10;
/** 行首的键顺序固定（时间、序号、顶层类型，之后才是负载）：只解码开头即可取出时间与类型。 */
const CODEX_TS_RE = /^\{"timestamp":"([^"]{1,40})"/;
const CODEX_HEAD_RE = /^\{"timestamp":"([^"]+)","ordinal":\d+,"type":"([a-z_]+)","payload":(?:\{"type":"([a-z_]+)")?/;
const CODEX_ITEM_RE = /"item":\{"type":"([A-Za-z]+)"/;
const CODEX_ROLE_RE = /"role":"([a-z]+)"/;
const CODEX_PROVIDER_RE = /"model_provider":"([^"]{1,64})"/;

const AG_SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AG_PIECE = 4 << 20;
const AG_BUDGET = 8 << 20;
const AG_LINE_LIMIT = 512 << 10;

const LS_LOOKBACK = 2 << 20;
const LS_LINE_LIMIT = 16 << 10;
const GLOG_RE = /([EIWF])(\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)?\s+\d+\s+[^\]\s]{1,80}\]/;
const RESET_RE = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/;
const DURATION_RE = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;

/** 超长行只给开头这么多字节（headOnly 为真时）。 */
const LINE_HEAD = 256 << 10;

const LIMIT_HEADER_RE = /^(?:x-|anthropic-)?ratelimit-(?:(limit|remaining|reset)-([a-z-]+)|([a-z-]+)-(limit|remaining|reset))$/;
const LIMIT_KIND_LABEL = { requests: '请求数', tokens: 'tokens', 'input-tokens': '输入 tokens', 'output-tokens': '输出 tokens', retry: '限流等待' };
const LIMIT_NOTES = {
  zcode: '日志里的响应头没有限额与重置字段：提供方（含中转）没有返回，看板也不会用密钥去查询余额',
  codex: 'rollout 里的限额快照（rate_limits）为空：常见于自定义提供方 / 中转，官方订阅登录时才有',
  antigravity: '本地不缓存额度摘要，只在「额度用尽」时记下预计重置时间',
};

const toMs = (value) => (typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN);
const num = (value) => (Number.isFinite(value) ? value : 0);
const numOrNull = (value) => (Number.isFinite(value) ? value : null);
const str = (value, max = 64) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const sigOf = (st) => `${st.size}:${Math.trunc(st.mtimeMs)}`;
const round1 = (value) => Math.round(value * 10) / 10;
const newTotals = () => ({ calls: 0, errors: 0, compactions: 0, input: 0, cached: 0, output: 0, total: 0 });

function addTotals(totals, u, { error = false, compaction = false } = {}) {
  totals.calls += 1;
  if (error) totals.errors += 1;
  if (compaction) totals.compactions += 1;
  if (error) return;
  totals.input += u.input;
  totals.cached += u.cached;
  totals.output += u.output;
  totals.total += u.total;
}

const newTurn = (sinceMs, partial) => ({ id: null, sinceMs, lastAtMs: sinceMs, closed: false, partial, calls: 0, errors: 0, compactions: 0, input: 0, cached: 0, output: 0 });

/** 把一次调用记进轮次；返回这一条是否让轮次结束。 */
function logCall(turn, { source, response, u, error, compaction, atMs }) {
  turn.lastAtMs = atMs;
  if (compaction) turn.compactions += 1;
  else turn.calls += 1;
  if (error) turn.errors += 1;
  else {
    turn.input += u.input;
    turn.cached += u.cached;
    turn.output += u.output;
  }
  // 模型只要还在请求工具，这一轮就没完；其余完成原因都算结束（压缩不改变轮次状态）
  if (source !== 'main_turn') return false;
  turn.closed = str(response.finishReason, 24) !== 'tool-calls';
  return turn.closed;
}

function closeTurn(f, turn, atMs, extra = {}) {
  turn.closed = true;
  turn.lastAtMs = atMs;
  f.lastTurn = { sinceMs: turn.sinceMs, endedAtMs: atMs, durationMs: atMs - turn.sinceMs, calls: turn.calls, input: turn.input, cached: turn.cached, output: turn.output, compactions: turn.compactions, partial: turn.partial, ttftMs: null, ...extra };
  f.exact = true;
}

/** 把补齐读到的一段累计进同一轮（起点取更早的）。 */
function mergeTurn(turn, back) {
  turn.sinceMs = back.sinceMs;
  turn.calls += back.calls;
  turn.errors += back.errors;
  turn.compactions += back.compactions;
  turn.input += back.input;
  turn.cached += back.cached;
  turn.output += back.output;
  return turn;
}

/** 「1h2m3s」「6m」「30s」这类时长换算成秒；不是这种写法返回 null。 */
function durationSeconds(value) {
  const matched = DURATION_RE.exec(value);
  if (!matched || (!matched[1] && !matched[2] && !matched[3])) return null;
  return (Number(matched[1]) || 0) * 3600 + (Number(matched[2]) || 0) * 60 + (Number(matched[3]) || 0);
}

/** 响应头 → 限额窗口：只认数字、时长、HTTP 日期与 ISO 时间，其余取值一律丢弃。 */
function headerLimits(headers, atMs) {
  if (!headers || typeof headers !== 'object') return null;
  const metrics = new Map();
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = String(rawName).toLowerCase();
    let kind;
    let metric;
    if (name === 'retry-after') {
      kind = 'retry';
      metric = 'reset';
    } else {
      const matched = LIMIT_HEADER_RE.exec(name);
      if (!matched) continue;
      metric = matched[1] ?? matched[4];
      kind = (matched[2] ?? matched[3]).toLowerCase();
    }
    const value = typeof rawValue === 'number' ? rawValue : typeof rawValue === 'string' ? rawValue.trim() : null;
    if (value == null || value === '') continue;
    const slot = metrics.get(kind) ?? { kind, limit: null, remaining: null, reset: null };
    if (metric === 'reset') {
      // 秒数（或时长写法）按「多久后重置」理解，过大的数字当作时间戳，再不然得是日期
      const seconds = Number.isFinite(Number(value)) ? Number(value) : durationSeconds(String(value));
      slot.reset = seconds != null && seconds > 0 ? (seconds < 1e7 ? atMs + seconds * 1000 : seconds < 1e12 ? seconds * 1000 : seconds) : numOrNull(toMs(value));
    } else if (Number.isFinite(Number(value))) {
      slot[metric] = Number(value);
    }
    metrics.set(kind, slot);
  }
  const windows = [];
  for (const slot of metrics.values()) {
    const pair = slot.limit != null && slot.remaining != null;
    if (!pair && slot.reset == null) continue;
    windows.push({ kind: slot.kind, label: LIMIT_KIND_LABEL[slot.kind] ?? slot.kind, usedPercent: pair && slot.limit > 0 ? round1((1 - slot.remaining / slot.limit) * 100) : null, limit: slot.limit, remaining: slot.remaining, windowMinutes: null, resetsAtMs: slot.reset });
  }
  return windows.length ? { windows, credits: null, planType: null, spendControlReached: null, atMs } : null;
}

/** Codex 的限额快照：各窗口可能全为空（中转 / 自定义提供方）。 */
function codexLimits(rateLimits, atMs) {
  if (!rateLimits || typeof rateLimits !== 'object') return null;
  const windows = [];
  const push = (value, kind, label) => {
    if (!value || typeof value !== 'object' || !Number.isFinite(value.used_percent)) return;
    windows.push({ kind, label, usedPercent: round1(value.used_percent), limit: null, remaining: null, windowMinutes: numOrNull(value.window_minutes), resetsAtMs: Number.isFinite(value.resets_in_seconds) ? atMs + value.resets_in_seconds * 1000 : null });
  };
  push(rateLimits.primary, 'primary', '主窗口');
  push(rateLimits.secondary, 'secondary', '次窗口');
  if (rateLimits.individual_limit && typeof rateLimits.individual_limit === 'object') {
    push(rateLimits.individual_limit.primary, 'personal-primary', '个人主窗口');
    push(rateLimits.individual_limit.secondary, 'personal-secondary', '个人次窗口');
  }
  const raw = rateLimits.credits;
  const credits = raw && typeof raw === 'object' ? { hasCredits: raw.has_credits === true, unlimited: raw.unlimited === true, balance: numOrNull(raw.balance) } : null;
  if (!windows.length && !credits) return null;
  return { windows, credits, planType: str(rateLimits.plan_type, 32), spendControlReached: rateLimits.spend_control_reached === true ? true : null, atMs };
}

export function createUsageCollector({ paths, readRange, statSafe, readdirSafe, now = () => Date.now() }) {
  function fresh(startedAt) {
    return {
      dayKey: '',
      dayStartMs: 0,
      startedAt,
      files: new Map(),
      models: Object.fromEntries(AGENTS.map((key) => [key, new Map()])),
      quota: null,
      lists: { codex: null, codexAt: 0, antigravity: null, antigravityAt: 0 },
    };
  }
  let state = fresh(0);
  // 用过的模型登记簿：跨天不清空（上面的 state 每天从头统计），供「记忆配置」里的模型分工建议使用
  const registry = new Map();

  function noteRegistry(model, atMs, output, ms) {
    const key = `${model.agent}\u0000${model.id}`;
    let entry = registry.get(key);
    if (!entry) {
      entry = { agent: model.agent, id: model.id, provider: null, effort: null, calls: 0, output: 0, firstAtMs: atMs, lastAtMs: 0, durations: [] };
      registry.set(key, entry);
    }
    entry.provider = model.provider ?? entry.provider;
    entry.effort = model.effort ?? entry.effort;
    entry.calls += 1;
    entry.output += output;
    entry.firstAtMs = Math.min(entry.firstAtMs, atMs);
    entry.lastAtMs = Math.max(entry.lastAtMs, atMs);
    if (ms > 0) {
      entry.durations.push(ms);
      if (entry.durations.length > 200) entry.durations.shift();
    }
  }

  /** 跨天（或首次调用）：今日统计从头再来。 */
  function rollover(t) {
    const day = new Date(t);
    const key = day.toDateString();
    if (key === state.dayKey) return;
    day.setHours(0, 0, 0, 0);
    state = fresh(t);
    state.dayKey = key;
    state.dayStartMs = day.getTime();
  }

  function modelFor(agent, id, extra = {}) {
    const key = id || '未知模型';
    let model = state.models[agent].get(key);
    if (!model) {
      model = { agent, id: key, provider: null, effort: null, effortAtMs: 0, today: newTotals(), calls: [], perMin: new Map(), context: null, limit: null, lastAtMs: 0 };
      state.models[agent].set(key, model);
    }
    model.provider = extra.provider ?? model.provider;
    model.effort = extra.effort ?? model.effort;
    return model;
  }

  /** 记下一次调用：最近半小时内的调用进入速度样本与每分钟产出。 */
  function noteCall(model, { atMs, output, ms }, t) {
    model.lastAtMs = Math.max(model.lastAtMs, atMs);
    noteRegistry(model, atMs, output, num(ms));
    if (t - atMs > RATE_WINDOW_MIN * MINUTE || output <= 0) return;
    const minute = Math.floor(atMs / MINUTE) * MINUTE;
    model.perMin.set(minute, (model.perMin.get(minute) ?? 0) + output);
    if (ms > 0) model.calls.push({ atMs, output, ms });
  }

  function pruneFiles(seen, agent) {
    for (const [file, f] of state.files) if (f.agent === agent && !seen.has(file)) state.files.delete(file);
  }

  /** 末尾这条记录还没写完（最后一个字节不是换行）：读到这里就算读完，等它写完再来。 */
  function tailIncomplete(file, size) {
    const last = size > 0 ? readRange(file, size - 1, size) : null;
    return Boolean(last?.length) && last[0] !== 0x0a;
  }

  // ---- 行扫描（与 server.mjs 的 scanLinesForward 同一套约定，但按字节区间回调，免得整行解码）----
  /** 从 offset 读到 end，按顺序处理以换行结尾的完整行，返回最后一条完整行的结束位置；没写完的尾部留到下次。
   *  一行比分段还长时先留下开头，读到换行确认写完后只处理这个开头（headOnly 为真）。 */
  function feedLines(file, offset, end, visit, piece) {
    let next = offset;
    let lineAt = offset;
    let head = null;
    while (lineAt < end) {
      const buf = readRange(file, lineAt, Math.min(end, lineAt + piece));
      const cut = buf.lastIndexOf(0x0a);
      if (cut < 0) {
        // 读到预算末尾都没有换行：这一行还没写完（或还没读到），下次从行首重读
        if (!buf.length || lineAt + buf.length >= end) break;
        head ??= buf.subarray(0, Math.min(buf.length, LINE_HEAD));
        lineAt += buf.length;
        continue;
      }
      let from = 0;
      if (head != null) {
        visit(head, 0, head.length, true);
        head = null;
        from = buf.indexOf(0x0a) + 1;
      }
      for (let nl = buf.indexOf(0x0a, from); nl >= 0 && nl <= cut; nl = buf.indexOf(0x0a, from)) {
        visit(buf, from, Math.min(nl, from + LINE_HEAD), nl - from > LINE_HEAD);
        from = nl + 1;
      }
      next = lineAt + cut + 1;
      // 分段末尾还有没写完的行：留到下次
      if (next < lineAt + buf.length) break;
      lineAt = next;
    }
    return next;
  }

  /** pos 起第一条完整行的起点（跳过 pos 所在行的残缺开头）；pos 之后没有完整行返回 null。 */
  function lineStartAtOrAfter(file, pos, size) {
    if (pos <= 0) return 0;
    for (let span = 64 << 10; pos < size; span *= 4) {
      const end = Math.min(size, pos + span);
      const nl = readRange(file, pos, end).indexOf(0x0a);
      if (nl >= 0) return pos + nl + 1;
    }
    return null;
  }

  /** pos 之前（不含）最近的换行位置，没有则 -1。 */
  function lastNewlineBefore(file, pos, size) {
    for (let span = 64 << 10; pos > 0; span *= 4) {
      const start = Math.max(0, pos - span);
      const nl = readRange(file, start, pos).lastIndexOf(0x0a);
      if (nl >= 0) return start + nl;
      if (start === 0) break;
    }
    return -1;
  }

  /** 一行开头的时间戳：首键固定是 timestamp，读 200 字节足够；认不出返回 null。 */
  const lineTime = (file, at, size) => toMs(CODEX_TS_RE.exec(readRange(file, at, Math.min(size, at + 200)).toString('utf8'))?.[1]) || null;

  /** at 起第一行认得出时间戳的行（最多往后看几行，跳过超长的单条记录）；都没有返回 null。 */
  function nextTimedLine(file, at, size) {
    for (let guard = 0; at != null && at < size && guard < 64; guard++) {
      const atMs = lineTime(file, at, size);
      if (atMs != null) return { at, atMs };
      at = lineStartAtOrAfter(file, at, size);
    }
    return null;
  }

  /** 今日第一条记录的偏移。rollout 只追加、时间戳单调不减（实测无乱序）：按偏移二分查找「此处第一条记录不早于今天」
   *  的位置，几十次小读取即可，不必把几百 MB 从头读一遍。拿不准时宁可往前多算；今天没有记录（或认不出格式）时返回文件长度。 */
  function seekDayStart(f, size) {
    if (size <= 0) return 0;
    const first = lineTime(f.file, 0, size);
    if (first == null) return size;
    if (first >= state.dayStartMs) return 0;
    let end = size;
    if (readRange(f.file, size - 1, size)[0] !== 0x0a) end = lastNewlineBefore(f.file, size - 1, size) + 1;
    const lastStart = end > 0 ? lastNewlineBefore(f.file, end - 1, size) + 1 : -1;
    const last = lastStart >= 0 ? lineTime(f.file, lastStart, size) : null;
    if (last == null || last < state.dayStartMs) return size;
    let lo = 1;
    let hi = lastStart;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const probe = nextTimedLine(f.file, lineStartAtOrAfter(f.file, mid, size), size);
      // 这一段认不出时间戳：当作「不早于今天」往小处找，免得漏掉今天的记录
      if (probe == null || probe.atMs >= state.dayStartMs) hi = mid;
      else lo = mid + 1;
    }
    let at = lineStartAtOrAfter(f.file, lo, size) ?? size;
    // 时间戳偶有乱序：再往前多看几条，只要不早于今天就一并算进今天
    for (let guard = 0; at > 0 && guard < 64; guard++) {
      const prev = lastNewlineBefore(f.file, at - 1, size) + 1;
      if (prev >= at) break;
      const atMs = lineTime(f.file, prev, size);
      if (atMs == null || atMs < state.dayStartMs) break;
      at = prev;
    }
    return at;
  }

  // ---- ZCode：每次模型调用一条记录，耗时与用量都是精确值 ----------------------------------
  function onZcodeRecord(f, record, t, backfill) {
    if (!record || typeof record !== 'object') return;
    const atMs = toMs(record.completedAt) || toMs(record.startedAt);
    const source = str(record.querySource, 24);
    if (!Number.isFinite(atMs) || (source !== 'main_turn' && source !== 'compact')) return;
    const response = record.response && typeof record.response === 'object' ? record.response : {};
    const usage = response.usage && typeof response.usage === 'object' ? response.usage : {};
    const u = { input: num(usage.inputTokens), cached: num(usage.cacheReadTokens), output: num(usage.outputTokens), total: num(usage.totalTokens) };
    if (!u.total) u.total = u.input + u.output;
    const call = { source, response, u, error: Boolean(record.error) || !(u.input || u.output || u.total), compaction: source === 'compact', atMs };
    const meta = record.model && typeof record.model === 'object' ? record.model : {};
    const model = modelFor('zcode', str(meta.modelId) ?? str(record.model), { provider: str(meta.providerId) });
    if (atMs >= state.dayStartMs) addTotals(model.today, u, call);
    if (!call.error) noteCall(model, { atMs, output: u.output, ms: num(record.durationMs) }, t);
    const sinceMs = toMs(record.startedAt) || atMs;
    if (backfill) {
      // 回头补齐只累计，轮次、上下文与限额以尾部读到的最新记录为准；但要记下补齐部分最后一轮的起点与用量，
      // 它若还没结束，就和尾部读到的进行中轮次是同一轮
      let turn = f.back;
      if (!turn || turn.closed) turn = f.back = newTurn(sinceMs, false);
      logCall(turn, call);
      return;
    }
    f.model = model;
    // 输入 token 有的提供方已含缓存命中，有的分列：取两者较大的那个作为当前上下文规模
    model.context = { tokens: Math.max(u.input, u.cached + num(usage.cacheWriteTokens)), window: null, atMs };
    const limit = headerLimits(response.headers, atMs);
    if (limit) model.limit = limit;

    let turn = f.turn;
    // 上一轮已结束时另起一轮；日志被清空重写后的首条记录带 modelIOReset，这一轮的起点在重写之前
    if (!turn || turn.closed) turn = f.turn = newTurn(sinceMs, !f.exact || record.modelIOReset === true);
    if (logCall(turn, call)) closeTurn(f, turn, atMs);
  }

  /** 从 f.offset 读到 end，逐条解析完整的记录；比分段还长的记录跳过（实测单条不超过几 MB）。 */
  function feedZcode(f, end, t, backfill) {
    let pos = f.offset;
    while (pos < end) {
      const buf = readRange(f.file, pos, Math.min(end, pos + ZCODE_PIECE));
      const cut = buf.lastIndexOf(0x0a);
      if (cut < 0) {
        if (buf.length < ZCODE_PIECE) break;
        pos += buf.length;
        continue;
      }
      for (const line of buf.toString('utf8', 0, cut).split('\n')) {
        if (!line) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        onZcodeRecord(f, record, t, backfill);
      }
      pos += cut + 1;
    }
    return pos;
  }

  /** 返回是否还有今天的文件没读完（含这一拍因预算没轮到的）。 */
  function trackZcode(t, deadline) {
    const seen = new Set();
    const pending = [];
    for (const entry of readdirSafe(paths.zcodeRollout)) {
      const id = entry.isFile() ? ZCODE_FILE_RE.exec(entry.name)?.[1] : null;
      const file = id ? path.join(paths.zcodeRollout, entry.name) : null;
      const st = file ? statSafe(file) : null;
      if (!st) continue;
      // 今天没写过的文件不读
      if (st.mtimeMs < state.dayStartMs) continue;
      seen.add(file);
      const known = state.files.get(file);
      if (known && known.sig === sigOf(st)) continue;
      pending.push({ id, file, st });
    }
    for (const { id, file, st } of pending) {
      let f = state.files.get(file);
      // 首次纳入，或日志超过 64MB 被 ZCode 清空重写：先读尾部，再回头补齐；今日合计照旧累计
      if (!f || st.size < f.tailEnd) {
        const from = Math.max(0, st.size - ZCODE_TAIL);
        f = { agent: 'zcode', id, file, sig: '', phase: from > 0 ? 'tail' : 'live', offset: from, tailFirstEnd: from, tailEnd: st.size, done: false, exact: from === 0, turn: null, back: null, lastTurn: null, model: null };
        state.files.set(file, f);
        if (from > 0) {
          // 尾部第一行从中间起读是残缺的：定位它的行尾，回头补齐时读到那里为止，这一条记录就不漏
          const nl = readRange(file, from, Math.min(st.size, from + ZCODE_PIECE)).indexOf(0x0a);
          if (nl >= 0) f.offset = f.tailFirstEnd = from + nl + 1;
        }
      }
      const backfill = f.phase === 'head';
      const end = backfill ? f.tailFirstEnd : st.size;
      f.offset = feedZcode(f, Math.min(end, f.offset + ZCODE_BUDGET), t, backfill);
      if (f.offset >= end) {
        if (f.phase === 'tail') {
          f.phase = 'head';
          f.offset = 0;
        } else if (backfill) {
          // 补齐完成：接着读尾部读完之后新写入的记录
          f.phase = 'live';
          f.offset = f.tailEnd;
          // 补齐部分最后一轮若还没结束，就和尾部读到的是同一轮：合成完整的一轮（进行中的，或已在尾部结束的）
          const back = f.back;
          const turn = f.turn;
          if (back && !back.closed) {
            if (turn && !turn.closed && turn.partial) {
              mergeTurn(turn, back);
              turn.partial = false;
            } else if (f.lastTurn && f.lastTurn.partial) {
              const merged = mergeTurn({ ...f.lastTurn }, back);
              merged.durationMs = merged.endedAtMs - merged.sinceMs;
              merged.partial = false;
              f.lastTurn = merged;
            }
          }
          f.back = null;
        }
      }
      f.done = f.phase === 'live' && (f.offset >= st.size || tailIncomplete(file, st.size));
      f.sig = f.done ? sigOf(st) : '';
      if (now() > deadline) break;
    }
    pruneFiles(seen, 'zcode');
    return pending.some(({ file, st }) => state.files.get(file)?.sig !== sigOf(st));
  }

  // ---- Codex：按行首取时间与类型，只对用量相关的短记录做 JSON 解析 --------------------------
  /** 记下当时生效的模型、推理强度与提供方；多个会话按目录顺序喂入，以时间最新的一次为准。 */
  function setCodexModel(f, settings, fromSettings, atMs) {
    const pick = fromSettings
      ? { model: settings?.model, effort: settings?.reasoning_effort, provider: settings?.model_provider_id }
      : { model: settings?.model, effort: settings?.effort ?? settings?.collaboration_mode?.settings?.reasoning_effort };
    if (fromSettings && str(pick.provider)) f.provider = str(pick.provider);
    if (!str(pick.model) && !str(pick.effort)) return;
    const model = modelFor('codex', str(pick.model) ?? f.model?.id, { provider: f.provider });
    if (str(pick.effort, 24) && atMs >= (model.effortAtMs ?? 0)) {
      model.effort = str(pick.effort, 24);
      model.effortAtMs = atMs;
    }
    f.model = model;
  }

  /** 今日起点之前最近的一次模型设置：跨天延续的轮次在今天开头没有模型名，往前找 turn_context / thread_settings_applied。
   *  只认行首与这两类短记录，找不到就保持未知。 */
  function seekModelSettings(f, at, size) {
    for (let span = 1 << 20; at > 0 && span <= (64 << 20); span *= 4) {
      const start = Math.max(0, at - span);
      const buf = readRange(f.file, start, at);
      let nl = buf.length - 1;
      while (nl >= 0) {
        const cut = nl >= 1 ? buf.lastIndexOf(0x0a, nl - 1) : -1;
        if (start > 0 && cut < 0) break;
        const from = cut + 1;
        const head = CODEX_HEAD_RE.exec(buf.toString('utf8', from, Math.min(nl, from + 200)));
        if (head && nl - from <= CODEX_SETTINGS_LIMIT) {
          let payload = null;
          try { payload = JSON.parse(buf.toString('utf8', from, nl)).payload; } catch { payload = null; }
          if (head[2] === 'turn_context' && payload) return setCodexModel(f, payload, false, toMs(head[1]) ?? 0);
          if (head[2] === 'event_msg' && head[3] === 'thread_settings_applied' && payload) return setCodexModel(f, payload.thread_settings, true, toMs(head[1]) ?? 0);
        }
        nl = cut;
      }
      if (start === 0) return;
    }
  }

  function codexUsage(usage) {
    const source = usage && typeof usage === 'object' ? usage : {};
    const u = { input: num(source.input_tokens), cached: num(source.cached_input_tokens), output: num(source.output_tokens), total: num(source.total_tokens) };
    if (!u.total) u.total = u.input + u.output;
    return u;
  }

  function onCodexLine(f, buf, from, to, headOnly, t) {
    const head = CODEX_HEAD_RE.exec(buf.toString('utf8', from, Math.min(to, from + 600)));
    if (!head) return;
    const atMs = toMs(head[1]);
    if (!Number.isFinite(atMs)) return;
    const top = head[2];
    const type = head[3] ?? '';
    const whole = !headOnly && to - from <= CODEX_LINE_LIMIT;
    const parse = () => {
      if (!whole) return null;
      try { return JSON.parse(buf.toString('utf8', from, to)); } catch { return null; }
    };
    if (top === 'turn_context') {
      setCodexModel(f, parse()?.payload, false, atMs);
      return;
    }
    const model = f.model ?? modelFor('codex', null, { provider: f.provider });
    if (top === 'token_usage_record') {
      const payload = parse()?.payload;
      const u = codexUsage(payload?.usage);
      const error = !(u.input || u.output || u.total);
      if (atMs >= state.dayStartMs) addTotals(model.today, u, { error });
      // 上一条 token_count（请求发出）到本次回复最后一个片段落盘：据此估算这次回复的生成速度
      if (!error) noteCall(model, { atMs, output: u.output, ms: f.emitAt != null && f.requestAt != null ? f.emitAt - f.requestAt : null }, t);
      let turn = f.turn;
      // 没看到这一轮的开始（或它已结束）：起点与累计都只是下限
      if (!turn || turn.closed || (payload?.turn_id && turn.id && payload.turn_id !== turn.id)) turn = f.turn = newTurn(atMs, true);
      turn.id ??= str(payload?.turn_id, 80);
      if (!logCall(turn, { source: 'response', response: {}, u, error, compaction: false, atMs })) void 0;
      f.requestAt = atMs;
      f.emitAt = null;
      return;
    }
    if (top === 'event_msg') {
      if (type === 'token_count') {
        const payload = parse()?.payload;
        const info = payload?.info && typeof payload.info === 'object' ? payload.info : {};
        const contextTokens = numOrNull(info.last_token_usage?.total_tokens);
        if (contextTokens != null && atMs >= (model.context?.atMs ?? 0)) model.context = { tokens: contextTokens, window: numOrNull(info.model_context_window), atMs };
        const limit = codexLimits(payload?.rate_limits, atMs);
        if (limit && atMs >= (model.limit?.atMs ?? 0)) model.limit = limit;
        // 请求发出（首条，或上一轮工具结果写入之后）
        f.requestAt = atMs;
        f.emitAt = null;
      } else if (type === 'task_started' || type === 'turn_started') {
        f.turn = newTurn(atMs, false);
        f.requestAt = atMs;
        f.emitAt = null;
      } else if (type === 'task_complete' || type === 'turn_complete') {
        const payload = parse()?.payload;
        const sinceMs = toMs(payload?.started_at) || atMs;
        closeTurn(f, f.turn ?? newTurn(sinceMs, true), atMs, { ttftMs: numOrNull(payload?.time_to_first_token_ms), durationMs: numOrNull(payload?.duration_ms) ?? atMs - sinceMs });
      } else if (type === 'thread_settings_applied') {
        setCodexModel(f, parse()?.payload?.thread_settings, true, atMs);
      } else if (type === 'item_completed') {
        const item = CODEX_ITEM_RE.exec(head.input)?.[1];
        // 用户消息落盘时上下文还在写入，请求尚未发出
        if (item === 'UserMessage') f.requestAt = atMs;
        else if (item === 'AgentMessage') f.emitAt = atMs;
      }
      return;
    }
    if (top === 'response_item') {
      // 模型产出：推理条目、各类调用、助手消息
      if (type === 'reasoning' || /_call$/.test(type)) f.emitAt = atMs;
      else if (type === 'message' && CODEX_ROLE_RE.exec(head.input)?.[1] === 'assistant') f.emitAt = atMs;
    }
  }

  function listCodexFiles(dir, depth, out) {
    if (depth > 6) return out;
    for (const entry of readdirSafe(dir)) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) listCodexFiles(file, depth + 1, out);
      else if (entry.isFile() && CODEX_FILE_RE.test(entry.name)) out.push({ id: CODEX_FILE_RE.exec(entry.name)[1].toLowerCase(), file });
    }
    return out;
  }

  function trackCodex(t, deadline) {
    if (!state.lists.codex || t - state.lists.codexAt > DIR_LIST_INTERVAL_MS) {
      state.lists.codex = listCodexFiles(paths.codexSessions, 0, []);
      state.lists.codexAt = t;
    }
    const seen = new Set();
    const pending = [];
    for (const { id, file } of state.lists.codex) {
      const st = statSafe(file);
      if (!st) continue;
      seen.add(file);
      // 今天没写过的文件不读（rollout 可能有几百 MB）
      if (st.mtimeMs < state.dayStartMs) continue;
      const known = state.files.get(file);
      if (known && known.sig === sigOf(st)) continue;
      pending.push({ id, file, st });
    }
    let budget = CODEX_FEED_BUDGET;
    for (const { id, file, st } of pending) {
      let f = state.files.get(file);
      // 首次纳入，或文件被截断重写：先定位今日第一条记录
      if (!f || st.size < f.tailEnd) {
        f = { agent: 'codex', id, file, sig: '', phase: 'seek', offset: 0, tailEnd: st.size, done: false, metaRead: false, provider: null, exact: false, requestAt: null, emitAt: null, turn: null, lastTurn: null, model: null };
        state.files.set(file, f);
      }
      if (!f.metaRead) {
        // 首行 session_meta 里的提供方：只做文本匹配，不解析其中的指令正文
        f.provider = CODEX_PROVIDER_RE.exec(readRange(file, 0, Math.min(st.size, LINE_HEAD)).toString('utf8'))?.[1] ?? null;
        f.metaRead = true;
      }
      if (f.phase === 'seek') {
        f.offset = seekDayStart(f, st.size);
        f.phase = 'feed';
        // 今天开头若是跨天延续的轮次，模型名只在今日起点之前：往前补认一次
        if (f.offset > 0) seekModelSettings(f, f.offset, st.size);
      }
      const before = f.offset;
      f.offset = feedLines(file, before, Math.min(st.size, before + budget), (buf, from, to, headOnly) => onCodexLine(f, buf, from, to, headOnly, t), CODEX_PIECE);
      budget -= f.offset - before;
      f.done = f.offset >= st.size || tailIncomplete(file, st.size);
      f.sig = f.done ? sigOf(st) : '';
      if (budget <= 0 || now() > deadline) break;
    }
    pruneFiles(seen, 'codex');
    return pending.some(({ file, st }) => state.files.get(file)?.sig !== sigOf(st));
  }

  // ---- Antigravity：规划回复带 token 用量，时间只有秒级 --------------------------------------
  function onAgLine(f, line, t) {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (!record || typeof record !== 'object') return;
    const atMs = toMs(record.created_at);
    if (!Number.isFinite(atMs)) return;
    if (record.source === 'USER_EXPLICIT' && record.type === 'USER_INPUT') {
      f.turn = newTurn(atMs, false);
      return;
    }
    if (record.source !== 'MODEL' || record.type !== 'PLANNER_RESPONSE') return;
    const model = modelFor('antigravity', str(record.model));
    f.model = model;
    // input_tokens 是未命中缓存的部分，命中的部分单列
    const u = { input: num(record.input_tokens) + num(record.cache_read_tokens), cached: num(record.cache_read_tokens), output: num(record.output_tokens), total: 0 };
    u.total = u.input + u.output;
    // 不带工具调用的规划回复是本轮的最终答复；出错的回复不算结束（之后通常还会重试）
    const call = { source: 'main_turn', response: { finishReason: Array.isArray(record.tool_calls) && record.tool_calls.length > 0 ? 'tool-calls' : 'stop' }, u, error: record.status === 'ERROR' || !(u.input || u.output), compaction: false, atMs };
    if (atMs >= state.dayStartMs) addTotals(model.today, u, call);
    if (!call.error) noteCall(model, { atMs, output: u.output, ms: null }, t);
    model.context = { tokens: u.input + u.output, window: null, atMs };
    let turn = f.turn;
    if (!turn || turn.closed) turn = f.turn = newTurn(atMs, true);
    if (!call.error && logCall(turn, call)) closeTurn(f, turn, atMs);
    else turn.lastAtMs = atMs;
  }

  function trackAntigravity(t, deadline) {
    if (!state.lists.antigravity || t - state.lists.antigravityAt > DIR_LIST_INTERVAL_MS) {
      state.lists.antigravity = readdirSafe(paths.brain)
        .filter((entry) => entry.isDirectory() && AG_SESSION_RE.test(entry.name))
        .map((entry) => ({ id: entry.name, file: path.join(paths.brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl') }));
      state.lists.antigravityAt = t;
    }
    const seen = new Set();
    const pending = [];
    for (const { id, file } of state.lists.antigravity) {
      const st = statSafe(file);
      if (!st) continue;
      seen.add(file);
      // 今天没写过的文件不读
      if (st.mtimeMs < state.dayStartMs) continue;
      const known = state.files.get(file);
      if (known && known.sig === sigOf(st)) continue;
      pending.push({ id, file, st });
    }
    let budget = AG_BUDGET;
    for (const { id, file, st } of pending) {
      let f = state.files.get(file);
      // transcript 只追加；变小说明被重写，从头重放
      if (!f || st.size < f.tailEnd) {
        f = { agent: 'antigravity', id, file, sig: '', offset: 0, tailEnd: st.size, done: false, exact: true, turn: null, lastTurn: null, model: null };
        state.files.set(file, f);
      }
      const before = f.offset;
      f.offset = feedLines(file, before, Math.min(st.size, before + budget), (buf, from, to, headOnly) => !headOnly && to - from <= AG_LINE_LIMIT && onAgLine(f, buf.toString('utf8', from, to), t), AG_PIECE);
      budget -= f.offset - before;
      f.done = f.offset >= st.size || tailIncomplete(file, st.size);
      f.sig = f.done ? sigOf(st) : '';
      if (budget <= 0 || now() > deadline) break;
    }
    pruneFiles(seen, 'antigravity');
    return pending.some(({ file, st }) => state.files.get(file)?.sig !== sigOf(st));
  }

  // ---- Antigravity 额度事件：只认错误行里的时间戳与「多久后重置」 ----------------------------
  function quotaEvent(line, t) {
    const glog = GLOG_RE.exec(line);
    const reset = RESET_RE.exec(line);
    if (!glog || !reset || !/quota/i.test(line)) return null;
    const parts = [Number(glog[2]) - 1, Number(glog[3]), Number(glog[4]), Number(glog[5]), Number(glog[6])];
    let atMs = new Date(new Date(t).getFullYear(), ...parts).getTime();
    // 日志不带年份：按今年算出来晚于现在，就属于去年
    if (Number.isFinite(atMs) && atMs - t > 24 * MINUTE) atMs = new Date(new Date(t).getFullYear() - 1, ...parts).getTime();
    const seconds = durationSeconds(reset[0].slice('Resets in '.length));
    if (!Number.isFinite(atMs) || !seconds) return null;
    return { atMs, resetsAtMs: atMs + seconds * 1000 };
  }

  function trackLanguageServer(t) {
    const file = paths.antigravityServerLog;
    const st = file ? statSafe(file) : null;
    if (!st) return;
    let f = state.files.get(file);
    if (!f) {
      // 只看文件尾部；从中间起读时第一条是残缺的行，跳过它
      const from = Math.max(0, st.size - LS_LOOKBACK);
      const startsOnBoundary = from < st.size && readRange(file, from, from + 1)[0] === 0x0a;
      f = { agent: 'language-server', file, sig: '', offset: from === 0 || startsOnBoundary ? from + (startsOnBoundary ? 1 : 0) : (lineStartAtOrAfter(file, from, st.size) ?? st.size) };
      state.files.set(file, f);
    } else if (f.sig === sigOf(st)) return;
    if (st.size < f.offset) f.offset = 0;
    f.offset = feedLines(file, f.offset, st.size, (buf, from, to) => {
      if (to - from > LS_LINE_LIMIT) return;
      const event = quotaEvent(buf.toString('utf8', from, to), t);
      if (event && event.atMs >= state.dayStartMs) state.quota = event;
    }, LS_LOOKBACK);
    f.sig = sigOf(st);
  }

  // ---- 汇总 ---------------------------------------------------------------------------------
  function modelView(m, files, isLive, t, nowMin) {
    const since = t - RATE_WINDOW_MIN * MINUTE;
    // 补齐时后到的样本更早：按时间排好再取最近的
    m.calls = m.calls.filter((c) => c.atMs >= since).sort((a, b) => a.atMs - b.atMs).slice(-SPEED_SAMPLES * 4);
    for (const minute of m.perMin.keys()) if (minute < nowMin - (RATE_WINDOW_MIN - 1) * MINUTE) m.perMin.delete(minute);
    const perMin = [];
    let sum5 = 0;
    let sum30 = 0;
    for (let i = RATE_WINDOW_MIN - 1; i >= 0; i--) {
      const startMs = nowMin - i * MINUTE;
      const output = m.perMin.get(startMs) ?? 0;
      perMin.push({ startMs, output });
      sum30 += output;
      if (i < 5) sum5 += output;
    }
    // 刚过零点时窗口还没填满：按已过去的分钟数折算，不足一分钟不折算
    const elapsed = t - state.dayStartMs;
    const covered = Math.max(1, Math.min(RATE_WINDOW_MIN, elapsed / MINUTE));
    const rate = (sum, minutes) => (elapsed < MINUTE ? null : round1(sum / Math.min(minutes, covered)));
    const tokPerSec = (c) => round1((c.output / c.ms) * 1000);
    const samples = m.calls.slice(-SPEED_SAMPLES);
    const recent = m.calls.slice(-SPEED_AVG_CALLS);
    const recentMs = recent.reduce((sum, c) => sum + c.ms, 0);
    const recentOutput = recent.reduce((sum, c) => sum + c.output, 0);
    const last = samples.at(-1) ?? null;

    const turn = { sessions: 0, calls: 0, errors: 0, compactions: 0, input: 0, cached: 0, output: 0, sinceMs: 0, lastAtMs: 0, partial: false };
    let lastTurn = null;
    for (const f of files) {
      if (f.model !== m) continue;
      if (isLive(f)) {
        const live = f.turn;
        turn.sessions += 1;
        turn.calls += live.calls;
        turn.errors += live.errors;
        turn.compactions += live.compactions;
        turn.input += live.input;
        turn.cached += live.cached;
        turn.output += live.output;
        turn.sinceMs = turn.sinceMs ? Math.min(turn.sinceMs, live.sinceMs) : live.sinceMs;
        turn.lastAtMs = Math.max(turn.lastAtMs, live.lastAtMs);
        turn.partial ||= live.partial;
      }
      if (f.lastTurn && f.lastTurn.endedAtMs >= state.dayStartMs && (!lastTurn || f.lastTurn.endedAtMs > lastTurn.endedAtMs)) lastTurn = f.lastTurn;
    }

    return {
      id: m.id,
      provider: m.provider,
      effort: m.effort,
      speed: {
        basis: m.agent === 'zcode' ? 'exact' : m.agent === 'codex' ? 'estimated' : null,
        last: last ? { tokPerSec: tokPerSec(last), output: last.output, ms: last.ms, atMs: last.atMs } : null,
        avg: recentMs > 0 ? { tokPerSec: round1((recentOutput / recentMs) * 1000), calls: recent.length, output: recentOutput, ms: recentMs } : null,
        samples: samples.map(tokPerSec),
      },
      rate: { tokPerMin5m: rate(sum5, 5), tokPerMin30m: rate(sum30, RATE_WINDOW_MIN), perMin },
      today: { ...m.today },
      turn: turn.sessions ? turn : null,
      lastTurn,
      context: m.context,
      limit: m.limit,
      limitNote: m.limit ? null : LIMIT_NOTES[m.agent],
      lastAtMs: m.lastAtMs || null,
    };
  }

  function agentView(agent, scanning, t) {
    const files = [...state.files.values()].filter((f) => f.agent === agent);
    const isLive = (f) => Boolean(f.turn) && !f.turn.closed && t - f.turn.lastAtMs <= TURN_STALE_MS;
    const nowMin = Math.floor(t / MINUTE) * MINUTE;
    const models = [...state.models[agent].values()]
      .map((m) => modelView(m, files, isLive, t, nowMin))
      .filter((m) => m.today.calls > 0 || m.turn)
      .sort((a, b) => (b.lastAtMs ?? 0) - (a.lastAtMs ?? 0));
    const today = newTotals();
    for (const m of models) for (const key of Object.keys(today)) today[key] += m.today[key];
    return { ok: true, error: null, scanning, running: files.filter(isLive).length, today, models };
  }

  // 有会话日志可解析的 Agent；Gemini 没有（见 UNAVAILABLE_NOTES）
  const trackers = { zcode: trackZcode, codex: trackCodex, antigravity: trackAntigravity };

  function collect() {
    const t = now();
    rollover(t);
    const deadline = t + TIME_BUDGET_MS;
    // 不带采集时刻：数据只在有新记录、跨分钟或跨天时变化，SSE 端按内容去重，页面相对时间用 tick 的 now
    const usage = { dayStartMs: state.dayStartMs, agents: {} };
    for (const agent of AGENTS) {
      if (!trackers[agent]) {
        usage.agents[agent] = { ok: false, error: null, unavailable: UNAVAILABLE_NOTES[agent] ?? '这一端没有用量数据源', scanning: false, running: 0, today: newTotals(), models: [], quota: null };
        continue;
      }
      try {
        const scanning = trackers[agent](t, deadline);
        usage.agents[agent] = { ...agentView(agent, scanning, t), quota: null };
      } catch (err) {
        usage.agents[agent] = { ok: false, error: String(err?.message ?? err).slice(0, 200), scanning: false, running: 0, today: newTotals(), models: [], quota: null };
      }
    }
    // 额度事件只是附加信息：读不到不影响其余统计
    try {
      trackLanguageServer(t);
      if (usage.agents.antigravity.ok) usage.agents.antigravity.quota = state.quota;
    } catch { /* 同上 */ }
    return usage;
  }

  function reset() {
    state = fresh(now());
    registry.clear();
  }

  /** 登记簿视图：只含模型名、提供方、推理强度、次数、产出与耗时等元数据，按最近使用排序。 */
  function registryView() {
    return [...registry.values()].map((entry) => {
      const sorted = [...entry.durations].sort((a, b) => a - b);
      const avgMs = sorted.length ? sorted.reduce((sum, ms) => sum + ms, 0) / sorted.length : null;
      return {
        agent: entry.agent, id: entry.id, provider: entry.provider, effort: entry.effort,
        calls: entry.calls, outputTokens: entry.output, firstAtMs: entry.firstAtMs, lastAtMs: entry.lastAtMs,
        durationSamples: sorted.length, p50DurationMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null, avgDurationMs: avgMs,
      };
    }).sort((a, b) => b.lastAtMs - a.lastAtMs);
  }

  return { collect, reset, registryView };
}
