import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createUsageCollector } from '../usage.mjs';

/**
 * 用量采集的单元测试：合成日志全部放在内存里的假文件系统，不读真实日志。
 * 除了数值，每个用例还检查两件事：只读配置目录下的路径；输出里不出现日志正文与请求头里的敏感内容。
 */

const ROOT = '/fake-home';
const PATHS = {
  zcodeRollout: `${ROOT}/.zcode/cli/rollout`,
  codexSessions: `${ROOT}/.codex/sessions`,
  brain: `${ROOT}/.gemini/antigravity/brain`,
  antigravityServerLog: `${ROOT}/Library/Logs/Antigravity/language_server.log`,
};
/** 今天 17:30（本地时间）。 */
const T0 = new Date(2026, 10, 28, 17, 30).getTime();
const at = (day, h, m = 0, s = 0, ms = 0) => new Date(2026, 10, day, h, m, s, ms).getTime();
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;

/** 合成日志的路径一律用 / 写；采集器传进来的是本机 path.join 拼出的路径，Windows 上是 \，进假文件系统前先归一化（类 Unix 上等价于不变）。 */
const key = (p) => p.split(path.sep).join('/');
/** 内存文件系统：只实现采集器用到的三个只读入口，并记下读过的路径。 */
function sandbox(paths = PATHS) {
  const nodes = new Map();
  const reads = [];
  const clock = { value: T0, calls: 0, stall: false };
  const addParents = (path) => {
    for (let i = path.lastIndexOf('/'); i > 0; i = path.lastIndexOf('/', i - 1)) nodes.set(path.slice(0, i), { dir: true });
  };
  const api = {
    reads,
    clock,
    failList: null,
    write(path, text, mtimeMs = clock.value) {
      addParents(path);
      nodes.set(path, { content: Buffer.from(text), mtimeMs });
    },
    append(path, text) {
      const node = nodes.get(key(path));
      node.content = Buffer.concat([node.content, Buffer.from(text)]);
      node.mtimeMs = clock.value;
    },
    readRange(path, start, end) {
      const name = key(path);
      reads.push(name);
      const node = nodes.get(name);
      if (!node || node.dir) return Buffer.alloc(0);
      return node.content.subarray(Math.max(0, start), Math.max(0, Math.min(end, node.content.length)));
    },
    statSafe(path) {
      const node = nodes.get(key(path));
      return node && !node.dir ? { size: node.content.length, mtimeMs: node.mtimeMs } : null;
    },
    readdirSafe(path) {
      const name = key(path);
      if (api.failList === name) throw new Error(`EACCES: permission denied, scandir '${name}'`);
      const prefix = `${name}/`;
      return [...nodes]
        .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map(([p, node]) => ({ name: p.slice(prefix.length), isFile: () => !node.dir, isDirectory: () => Boolean(node.dir) }));
    },
  };
  const usage = createUsageCollector({
    paths,
    readRange: api.readRange,
    statSafe: api.statSafe,
    readdirSafe: api.readdirSafe,
    // stall 为真时：一拍之内第二次看表就超过时间预算，用来验证「没读完的留到下一拍」
    now: () => (clock.calls++ === 0 ? clock.value : clock.value + (clock.stall ? 1000 : 0)),
  });
  const collect = () => {
    clock.calls = 0;
    return usage.collect();
  };
  return { api, usage, collect };
}

/** 只读范围与脱敏：读过的路径都在配置的目录里，输出里没有日志正文与请求头。 */
function assertSafe(api, usage) {
  const roots = Object.values(PATHS).filter(Boolean);
  for (const path of api.reads) assert.ok(roots.some((root) => path.startsWith(root)), `读取了配置目录之外的路径：${path}`);
  const text = JSON.stringify(usage);
  assert.ok(!text.includes('SECRET'), '输出里出现了日志正文或请求头');
}

// ---- 合成记录 ----------------------------------------------------------------------------------
function zline({ start, end, source = 'main_turn', input = 0, cached = 0, write = 0, output = 0, total, finish = 'stop', headers, error, model = 'glm-x', provider = 'relay', reset, pad = 0 }) {
  return `${JSON.stringify({
    querySource: source,
    startedAt: iso(start),
    completedAt: iso(end),
    durationMs: end - start,
    model: { modelId: model, providerId: provider },
    request: { system: 'SECRET_PROMPT', headers: { authorization: 'Bearer SECRET_KEY' } },
    ...(error ? { error: { message: 'SECRET_ERROR' } } : {}),
    ...(reset ? { modelIOReset: true } : {}),
    ...(pad ? { pad: 'x'.repeat(pad) } : {}),
    response: {
      finishReason: finish,
      text: 'SECRET_REPLY',
      usage: { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: write, outputTokens: output, ...(total == null ? {} : { totalTokens: total }) },
      ...(headers ? { headers } : {}),
    },
  })}\n`;
}

function cline(ms, ordinal, type, payload, eventType) {
  return `${JSON.stringify({ timestamp: iso(ms), ordinal, type, payload: eventType ? { type: eventType, ...payload } : payload })}\n`;
}
const codexUsage = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output });

function agline(ms, extra = {}) {
  return `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: iso(ms), model: 'gemini-x', status: 'DONE', input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, thinking: 'SECRET_THINKING', content: 'SECRET_CONTENT', tool_calls: [], ...extra })}\n`;
}
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

test('usage / ZCode：精确速度、今日消耗、上下文、限额响应头、轮次与未写完的尾行', () => {
  const { api, collect } = sandbox();
  const file = `${PATHS.zcodeRollout}/model-io-sess_abc-123.jsonl`;
  api.write(`${PATHS.zcodeRollout}/notes.txt`, 'not a log\n');
  const resetHeaders = { 'x-ratelimit-limit-tokens': '10000', 'x-ratelimit-remaining-tokens': '2500', 'x-ratelimit-reset-tokens': '1m30s', 'x-request-id': 'SECRET_ID' };
  api.write(
    file,
    // 昨天的记录不算进今天
    zline({ start: at(27, 23, 59), end: at(27, 23, 59, 1), input: 10, output: 5 }) +
      zline({ start: at(28, 17, 19), end: at(28, 17, 19, 1), error: true }) +
      zline({ start: at(28, 17, 20), end: at(28, 17, 20, 5), input: 1000, cached: 200, output: 500, finish: 'tool-calls', headers: resetHeaders }) +
      zline({ start: at(28, 17, 20, 10), end: at(28, 17, 20, 11), source: 'compact', input: 800, output: 100 }) +
      zline({ start: at(28, 17, 20, 12), end: at(28, 17, 20, 20), input: 1200, cached: 600, write: 100, output: 1200 }) +
      zline({ start: at(28, 17, 29), end: at(28, 17, 29, 3), input: 900, output: 300, finish: 'tool-calls' }) +
      // 最后一行还没写完：读到换行之前不算
      zline({ start: at(28, 17, 29, 30), end: at(28, 17, 29, 31), input: 800, output: 50 }).trimEnd(),
  );

  let usage = collect();
  assert.equal(usage.dayStartMs, at(28, 0));
  const agent = usage.agents.zcode;
  assert.equal(agent.ok, true);
  assert.equal(agent.scanning, false);
  assert.equal(agent.running, 1);
  assert.deepEqual(agent.today, { calls: 5, errors: 1, compactions: 1, input: 3900, cached: 800, output: 2100, total: 6000 });
  assert.equal(agent.models.length, 1);
  const model = agent.models[0];
  assert.equal(model.id, 'glm-x');
  assert.equal(model.provider, 'relay');
  assert.equal(model.speed.basis, 'exact');
  assert.deepEqual(model.speed.samples, [100, 100, 150, 100]);
  assert.deepEqual(model.speed.last, { tokPerSec: 100, output: 300, ms: 3000, atMs: at(28, 17, 29, 3) });
  assert.deepEqual(model.speed.avg, { tokPerSec: 123.5, calls: 4, output: 2100, ms: 17000 });
  assert.equal(model.rate.tokPerMin5m, 60, '近 5 分钟只有 17:29 这一分钟有产出');
  assert.equal(model.rate.tokPerMin30m, 70);
  assert.equal(model.rate.perMin.length, 30);
  assert.deepEqual(model.rate.perMin.at(-1), { startMs: at(28, 17, 30), output: 0 });
  assert.deepEqual(model.rate.perMin.at(-11), { startMs: at(28, 17, 20), output: 1800 });
  // 上下文取最近一次请求的输入规模（不含分列的缓存写入）
  assert.deepEqual(model.context, { tokens: 900, window: null, atMs: at(28, 17, 29, 3) });
  assert.equal(model.limitNote, null);
  assert.deepEqual(model.limit, {
    windows: [{ kind: 'tokens', label: 'tokens', usedPercent: 75, limit: 10000, remaining: 2500, windowMinutes: null, resetsAtMs: at(28, 17, 20, 5) + 90_000 }],
    credits: null,
    planType: null,
    spendControlReached: null,
    atMs: at(28, 17, 20, 5),
  });
  assert.deepEqual(model.turn, { sessions: 1, calls: 1, errors: 0, compactions: 0, input: 900, cached: 0, output: 300, sinceMs: at(28, 17, 29), lastAtMs: at(28, 17, 29, 3), partial: false });
  const { ttftMs, ...lastTurn } = model.lastTurn;
  // 轮次累计含压缩那一次调用
  assert.deepEqual(lastTurn, { sinceMs: at(28, 17, 20), endedAtMs: at(28, 17, 20, 20), durationMs: 20_000, calls: 2, input: 3000, cached: 800, output: 1800, compactions: 1, partial: false });
  assertSafe(api, usage);

  // 尾行写完：这一条进入统计，本轮结束
  api.append(file, '\n');
  usage = collect();
  const done = usage.agents.zcode;
  assert.equal(done.today.calls, 6);
  assert.equal(done.running, 0);
  assert.equal(done.models[0].turn, null);
  assert.equal(done.models[0].lastTurn.endedAtMs, at(28, 17, 29, 31));
  assert.equal(done.models[0].lastTurn.calls, 2);
  assert.equal(done.models[0].lastTurn.output, 350);
  assertSafe(api, usage);
});

test('usage / ZCode：大文件先读尾部再回头补齐，跨界的同一轮合并、今日合计不重不漏', () => {
  const { api, usage, collect } = sandbox();
  api.clock.value = at(28, 17, 40);
  const file = `${PATHS.zcodeRollout}/model-io-sess_big-0001.jsonl`;
  const count = 3000;
  const first = at(28, 16, 40);
  let text = '';
  for (let i = 0; i < count; i += 1) {
    const start = first + i * 1000;
    text += zline({ start, end: start + 500, input: 10, output: 10, finish: 'tool-calls', pad: 3000 });
  }
  api.write(file, text);
  assert.ok(Buffer.byteLength(text) > 9 * 1024 * 1024, '合成文件要超过尾部读取的字节数（8MB）');

  let agent = collect().agents.zcode;
  assert.equal(agent.scanning, true, '尾部读完、开头还没补齐时仍在统计');
  agent = collect().agents.zcode;
  assert.equal(agent.scanning, false);
  assert.equal(agent.running, 1);
  assert.equal(agent.today.calls, count);
  assert.equal(agent.today.output, count * 10);
  const [model] = agent.models;
  assert.equal(model.turn.calls, count);
  assert.equal(model.turn.sinceMs, first);
  assert.equal(model.turn.partial, false, '补齐之后本轮起点是确切的');
  assert.deepEqual(model.speed.samples, new Array(24).fill(20));
  assert.equal(model.lastTurn, null);

  // 之后新写入的记录照常跟进；这一条是最终答复，本轮结束
  api.append(file, zline({ start: at(28, 17, 39), end: at(28, 17, 39, 1), input: 10, output: 30 }));
  agent = collect().agents.zcode;
  assert.equal(agent.today.calls, count + 1);
  assert.equal(agent.running, 0);
  assert.equal(agent.models[0].turn, null);
  assert.equal(agent.models[0].lastTurn.calls, count + 1);
  assert.equal(agent.models[0].lastTurn.durationMs, at(28, 17, 39, 1) - first);
  assert.equal(agent.models[0].lastTurn.partial, false);

  // 手动刷新：先读尾部（这一轮在尾部就已结束），再回头补齐，结果一致
  usage.reset();
  assert.equal(collect().agents.zcode.scanning, true);
  agent = collect().agents.zcode;
  assert.equal(agent.today.calls, count + 1);
  assert.equal(agent.models[0].lastTurn.calls, count + 1);
  assert.equal(agent.models[0].lastTurn.durationMs, at(28, 17, 39, 1) - first);
  assert.equal(agent.models[0].lastTurn.partial, false, '补齐之后上一轮的起点也是确切的');
  assertSafe(api, { agents: { zcode: agent } });
});

test('usage / Codex：估算速度、上下文窗口、限额快照、首字延迟、超长行跳过与跨天的模型名', () => {
  const { api, collect } = sandbox();
  const rateLimits = {
    primary: { used_percent: 42.5, window_minutes: 300, resets_in_seconds: 1234 },
    secondary: null,
    plan_type: 'plus',
    credits: { has_credits: true, unlimited: false, balance: 12 },
    spend_control_reached: false,
  };
  const tokenCount = (ms, ordinal, total, limits) =>
    cline(ms, ordinal, 'event_msg', { info: { last_token_usage: { total_tokens: total }, model_context_window: 200_000 }, rate_limits: limits }, 'token_count');
  const usageRecord = (ms, ordinal, turnId, input, cached, output) => cline(ms, ordinal, 'token_usage_record', { turn_id: turnId, usage: codexUsage(input, cached, output) });

  api.write(
    `${PATHS.codexSessions}/2026/11/28/rollout-2026-11-28T09-00-00-${UUID_A}.jsonl`,
    cline(at(28, 9), 0, 'session_meta', { id: 's-a', model_provider: 'custom', instructions: 'SECRET_INSTRUCTIONS' }) +
      cline(at(28, 9, 0, 1), 1, 'turn_context', { model: 'gpt-new', effort: 'high' }) +
      cline(at(28, 9, 0, 1.5), 2, 'event_msg', { thread_settings: { model: 'gpt-new', reasoning_effort: 'high', model_provider_id: 'custom' } }, 'thread_settings_applied') +
      cline(at(28, 9, 0, 2), 3, 'event_msg', { turn_id: 't1' }, 'task_started') +
      tokenCount(at(28, 9, 0, 3), 4, 1000, rateLimits) +
      cline(at(28, 9, 0, 10), 5, 'response_item', { summary: [{ text: 'SECRET_REASONING' }] }, 'reasoning') +
      usageRecord(at(28, 9, 0, 13), 6, 't1', 1000, 400, 200) +
      cline(at(28, 9, 0, 13.5), 7, 'event_msg', { turn_id: 't1', time_to_first_token_ms: 1200, duration_ms: 11_000, last_agent_message: 'SECRET_REPLY' }, 'task_complete') +
      // 超过 64KB 的记录只看开头判定类型
      cline(at(28, 9, 0, 14), 8, 'response_item', { role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(70_000) }] }, 'message') +
      cline(at(28, 17, 25), 9, 'event_msg', { turn_id: 't2' }, 'task_started') +
      tokenCount(at(28, 17, 25, 1), 10, 2500, null) +
      cline(at(28, 17, 25, 8), 11, 'response_item', { role: 'assistant', content: [{ type: 'output_text', text: 'SECRET_REPLY' }] }, 'message') +
      usageRecord(at(28, 17, 25, 9), 12, 't2', 2500, 1100, 600),
  );

  // 另一个会话：昨天开了头、今天零点后继续，今天开头没有新的模型设置
  let old = cline(at(27, 23, 30), 0, 'session_meta', { id: 's-b', model_provider: 'custom' }) + cline(at(27, 23, 30, 1), 1, 'turn_context', { model: 'gpt-mid', effort: 'medium' });
  for (let i = 0; i < 100; i += 1) {
    const ms = at(27, 23, 31) + i * 2000;
    old += tokenCount(ms, 2 + i * 2, 500, null) + usageRecord(ms + 1000, 3 + i * 2, 'old', 500, 100, 100);
  }
  old += tokenCount(at(28, 0, 1), 202, 900, null) + cline(at(28, 0, 1, 5), 203, 'response_item', { summary: [] }, 'reasoning') + usageRecord(at(28, 0, 1, 6), 204, 'today', 700, 0, 140);
  api.write(`${PATHS.codexSessions}/2026/11/27/rollout-2026-11-27T23-30-00-${UUID_B}.jsonl`, old, T0);

  const usage = collect();
  const agent = usage.agents.codex;
  assert.equal(agent.ok, true);
  assert.equal(agent.scanning, false);
  assert.equal(agent.running, 1);
  assert.deepEqual(agent.today, { calls: 3, errors: 0, compactions: 0, input: 4200, cached: 1500, output: 940, total: 5140 });
  assert.deepEqual(agent.models.map((m) => m.id), ['gpt-new', 'gpt-mid']);

  const [main, mid] = agent.models;
  assert.equal(main.provider, 'custom');
  assert.equal(main.effort, 'high');
  assert.equal(main.speed.basis, 'estimated');
  // 09:00 那一轮在半小时窗口之外：计入今日消耗，不进速度样本
  assert.deepEqual(main.speed.samples, [85.7]);
  assert.deepEqual(main.speed.last, { tokPerSec: 85.7, output: 600, ms: 7000, atMs: at(28, 17, 25, 9) });
  assert.deepEqual(main.speed.avg, { tokPerSec: 85.7, calls: 1, output: 600, ms: 7000 });
  assert.deepEqual(main.context, { tokens: 2500, window: 200_000, atMs: at(28, 17, 25, 1) });
  // 之后的中转快照为空：保留最近一次非空的限额
  assert.deepEqual(main.limit, {
    windows: [{ kind: 'primary', label: '主窗口', usedPercent: 42.5, limit: null, remaining: null, windowMinutes: 300, resetsAtMs: at(28, 9, 0, 3) + 1_234_000 }],
    credits: { hasCredits: true, unlimited: false, balance: 12 },
    planType: 'plus',
    spendControlReached: null,
    atMs: at(28, 9, 0, 3),
  });
  assert.equal(main.limitNote, null);
  assert.deepEqual(main.turn, { sessions: 1, calls: 1, errors: 0, compactions: 0, input: 2500, cached: 1100, output: 600, sinceMs: at(28, 17, 25), lastAtMs: at(28, 17, 25, 9), partial: false });
  assert.deepEqual(main.lastTurn, { sinceMs: at(28, 9, 0, 2), endedAtMs: at(28, 9, 0, 13.5), durationMs: 11_000, calls: 1, input: 1000, cached: 400, output: 200, compactions: 0, partial: false, ttftMs: 1200 });

  // 跨天延续的轮次：模型名来自今天起点之前最近的一次设置；中转不返回限额
  assert.equal(mid.provider, 'custom');
  assert.equal(mid.effort, 'medium');
  assert.equal(mid.today.calls, 1, '只统计今天零点之后的记录');
  assert.equal(mid.today.input, 700);
  assert.equal(mid.speed.last, null, '半小时窗口之外的调用不进速度样本');
  assert.deepEqual(mid.context, { tokens: 900, window: 200_000, atMs: at(28, 0, 1) });
  assert.equal(mid.limit, null);
  assert.match(mid.limitNote, /中转/);
  assertSafe(api, usage);
});

test('usage / Antigravity：分钟级产出、工具调用决定轮次是否结束、额度用尽与预计重置时间', () => {
  const { api, collect } = sandbox();
  const call = [{ name: 'SECRET_TOOL', arguments: '{}' }];
  api.write(
    `${PATHS.brain}/${UUID_A}/.system_generated/logs/transcript.jsonl`,
    `${JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(at(28, 17)), content: 'SECRET_CONTENT' })}\n` +
      agline(at(28, 17, 0, 5), { input_tokens: 1000, cache_read_tokens: 500, output_tokens: 400, tool_calls: call }) +
      agline(at(28, 17, 0, 20), { input_tokens: 1500, cache_read_tokens: 900, output_tokens: 300, tool_calls: call }) +
      agline(at(28, 17, 0, 25), { status: 'ERROR' }) +
      agline(at(28, 17, 0, 40), { input_tokens: 2000, cache_read_tokens: 1000, output_tokens: 800 }) +
      // 第二个会话：规划回复不带 token 用量的其它类型不统计
      `${JSON.stringify({ source: 'MODEL', type: 'GENERIC', created_at: iso(at(28, 17, 1)), content: 'SECRET_CONTENT' })}\n` +
      `${JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: iso(at(28, 17, 20)), content: 'SECRET_CONTENT' })}\n` +
      agline(at(28, 17, 20, 10), { input_tokens: 3000, cache_read_tokens: 2000, output_tokens: 500, tool_calls: call }),
  );
  // 非会话目录（不是 UUID）忽略
  api.write(`${PATHS.brain}/not-a-session/transcript.jsonl`, agline(at(28, 17, 25), { input_tokens: 9999, output_tokens: 9999 }));

  const filler = `I1128 12:00:00.000000 1 filler.cc:1] ${'p'.repeat(80)}\n`;
  api.write(
    PATHS.antigravityServerLog,
    `${filler.repeat(25_000)}` +
      'I1128 13:50:00.000000 1234 server.cc:10] Starting server SECRET_LOG_LINE\n' +
      'E1128 13:51:38.123456 12345 file.cc:123] Individual quota reached. Resets in 10m30s\n' +
      'E1127 13:00:00.000000 1 file.cc:1] Individual quota reached. Resets in 5m\n' +
      'E1128 14:00:00.000000 1 other.cc:1] Some other error. Resets in 1h\n',
  );

  const usage = collect();
  const agent = usage.agents.antigravity;
  assert.equal(agent.ok, true);
  assert.equal(agent.scanning, false);
  assert.equal(agent.running, 1);
  assert.deepEqual(agent.today, { calls: 5, errors: 1, compactions: 0, input: 11_900, cached: 4400, output: 2000, total: 13_900 });
  const [model, ...rest] = agent.models;
  assert.deepEqual(rest, []);
  assert.equal(model.id, 'gemini-x');
  assert.deepEqual(model.speed, { basis: null, last: null, avg: null, samples: [] });
  assert.equal(model.rate.tokPerMin5m, 0, '最后一次产出在 17:20，不在近 5 分钟内');
  // 半小时窗口是 17:01–17:30：17:00 那一分钟的 1500 不在内
  assert.equal(model.rate.tokPerMin30m, 16.7);
  assert.deepEqual(model.context, { tokens: 5500, window: null, atMs: at(28, 17, 20, 10) });
  assert.equal(model.limit, null);
  assert.match(model.limitNote, /额度用尽/);
  assert.deepEqual(model.turn, { sessions: 1, calls: 1, errors: 0, compactions: 0, input: 5000, cached: 2000, output: 500, sinceMs: at(28, 17, 20), lastAtMs: at(28, 17, 20, 10), partial: false });
  // 出错的回复不累计用量
  assert.deepEqual(model.lastTurn, { sinceMs: at(28, 17), endedAtMs: at(28, 17, 0, 40), durationMs: 40_000, calls: 3, input: 6900, cached: 2400, output: 1500, compactions: 0, partial: false, ttftMs: null });
  // 只认今天、且带「quota … Resets in」的错误行；无关错误行与昨天的都不算
  assert.deepEqual(agent.quota, { atMs: at(28, 13, 51, 38), resetsAtMs: at(28, 13, 51, 38) + 630_000 });
  assertSafe(api, usage);
});

test('usage / 节拍与跨天：预算用完留到下一拍、零点清空、刷新从头统计', () => {
  const { api, usage, collect } = sandbox();
  const fileA = `${PATHS.zcodeRollout}/model-io-sess_aaaaaaa-0001.jsonl`;
  const fileB = `${PATHS.zcodeRollout}/model-io-sess_bbbbbbb-0002.jsonl`;
  const calls = (prefixMs, n) => Array.from({ length: n }, (_, i) => zline({ start: prefixMs + i * 10_000, end: prefixMs + i * 10_000 + 1000, input: 100, output: 20 })).join('');
  api.write(fileA, calls(at(28, 17, 0), 2));
  api.write(fileB, calls(at(28, 17, 5), 3));
  api.clock.stall = true;

  let agent = collect().agents.zcode;
  assert.equal(agent.scanning, true, '时间预算用完时如实报告仍在统计');
  assert.equal(agent.today.calls, 2);
  agent = collect().agents.zcode;
  assert.equal(agent.scanning, false);
  assert.equal(agent.today.calls, 5);
  api.clock.stall = false;

  // 过了零点：从头统计；昨天写过的文件不再读
  api.clock.value = at(29, 0, 0, 30);
  let usageOut = collect();
  assert.equal(usageOut.dayStartMs, at(29, 0));
  assert.deepEqual(usageOut.agents.zcode, { ok: true, error: null, scanning: false, running: 0, today: { calls: 0, errors: 0, compactions: 0, input: 0, cached: 0, output: 0, total: 0 }, models: [], quota: null });
  api.append(fileA, zline({ start: at(29, 0, 0, 20), end: at(29, 0, 0, 21), input: 50, output: 10 }));
  agent = collect().agents.zcode;
  assert.equal(agent.today.calls, 1);
  assert.equal(agent.models[0].speed.last.tokPerSec, 10);
  assert.equal(agent.models[0].rate.tokPerMin5m, null, '今天还不满一分钟，不折算速率');

  usage.reset();
  agent = collect().agents.zcode;
  assert.equal(agent.today.calls, 1);
  assertSafe(api, { agents: { zcode: agent } });
});

test('usage / 隔离与缺省：某个目录读不了只影响该 Agent，没有的来源不报错', () => {
  const { api, collect } = sandbox({ ...PATHS, antigravityServerLog: null });
  api.failList = PATHS.codexSessions;
  api.write(`${PATHS.zcodeRollout}/model-io-sess_ccccccc-0003.jsonl`, zline({ start: at(28, 17), end: at(28, 17, 0, 2), input: 10, output: 4 }));

  const usage = collect();
  assert.equal(usage.agents.codex.ok, false);
  assert.match(usage.agents.codex.error, /permission denied/);
  assert.deepEqual(usage.agents.codex.models, []);
  assert.equal(usage.agents.zcode.ok, true);
  assert.equal(usage.agents.zcode.today.calls, 1);
  assert.equal(usage.agents.antigravity.ok, true);
  assert.equal(usage.agents.antigravity.quota, null);
  assert.equal(usage.agents.antigravity.models.length, 0);
  assertSafe(api, usage);
});
