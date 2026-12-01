/**
 * 假的 ZCode app-server：按行分隔的 JSON 协议，与 ZCode 真实 app-server 的方法名和应答形状一致（2026-12-01 只读核实）。
 * 记下收到的每个请求与自己进程里的防循环标记；可选模型里有同名不同提供方的、有被禁用的；行为由环境变量控制。
 * 测试把它复制成假的 zcode.cjs：不启动任何真的 Agent。
 */
const fs = require('node:fs');
const log = (obj) => { fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(obj) + '\n'); };
const available = [
  { ref: { providerId: 'new-provider', modelId: 'glm-5.3' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }, { value: 'max' }], defaultLevel: 'max' } },
  { ref: { providerId: 'new-provider', modelId: 'glm-5.4' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }, { value: 'max' }], defaultLevel: 'max' } },
  { ref: { providerId: 'zai-api', modelId: 'GLM-5.4' }, reasoning: { levels: [{ value: 'low' }, { value: 'high' }], defaultLevel: 'high' } },
  { ref: { providerId: 'new-provider', modelId: 'disabled-one' }, disabledReason: '未登录' },
];
let seq = 0;
let model = { providerId: 'new-provider', modelId: 'glm-5.3', options: { reasoningLevel: 'max' } };
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const event = (sessionId, type, payload) => send({ method: 'session/event', params: { sessionId, eventId: 'ev-' + (++seq), seq, timestamp: Date.now(), payload: { type, ...payload } } });
let buf = '';
log({ started: true, dispatched: process.env.AGENT_BOARD_DISPATCHED ?? null, depth: process.env.AGENT_BOARD_DISPATCH_DEPTH ?? null, argv: process.argv.slice(2) });
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) handle(JSON.parse(line)); } });
process.stdin.on('end', () => process.exit(0));
function handle(msg) {
  if (msg.id != null && !msg.method) { log({ got: 'client-response', id: msg.id, error: msg.error ?? null, result: msg.result ?? null }); return; }
  log({ method: msg.method, params: msg.params });
  const reply = (result) => send({ id: msg.id, result });
  const fail = (code, message) => send({ id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'session/create': {
      send({ id: 'srv-req-1', method: 'session/requestRuntimePreferences', params: { sessionId: 'sess_fake_1', scope: 'runtime-materialization' } });
      if (process.env.FAKE_CREATE_ERROR) return fail(-32603, 'boom: provider registry unavailable');
      return reply({ session: { sessionId: process.env.FAKE_SESSION_ID ?? 'sess_fake_1', mode: msg.params.mode }, settings: { model: { available, current: model } } });
    }
    // 续跑的会话自己是什么模式由测试指定（缺省仍是旧的 build）：适配器要求回报的模式与这次任务的访问级别一致
    case 'session/resume': return reply({ session: { sessionId: msg.params.sessionId, mode: process.env.FAKE_RESUME_MODE ?? 'build' }, settings: { model: { available, current: model } } });
    case 'session/setModel': {
      const hit = available.find((a) => !a.disabledReason && a.ref.providerId === msg.params.model.providerId && a.ref.modelId === msg.params.model.modelId);
      if (!hit) return fail(-32602, 'Model is not available: ' + msg.params.model.providerId + '/' + msg.params.model.modelId);
      model = msg.params.model;
      return reply({ ok: true });
    }
    case 'session/subscribe': {
      if (msg.params.deliveryKind !== 'desktop-continuous') return fail(-32602, 'Invalid params — deliveryKind: Invalid option');
      return reply({ sessionId: msg.params.sessionId, eventSeq: 0, events: [] });
    }
    case 'session/send': {
      if (process.env.FAKE_REJECT_SEND) return fail(-32010, 'A prompt is already running for this session');
      event(msg.params.sessionId, 'turn.started', { turnNumber: 1 });
      if (msg.params.content.includes('PLEASE-FAIL')) { event(msg.params.sessionId, 'turn.failed', { error: { message: 'provider exploded' } }); return reply({ accepted: true }); }
      setTimeout(() => event(msg.params.sessionId, 'turn.completed', { response: 'FAKE-REPLY', tokenCount: 1, toolCallCount: 2, duration: 1 }), 20);
      return reply({ accepted: true });
    }
    case 'session/stop': return reply({ stopped: true });
    case 'session/close': return reply({ closed: true });
    default: return fail(-32601, 'Unknown method ' + msg.method);
  }
}
