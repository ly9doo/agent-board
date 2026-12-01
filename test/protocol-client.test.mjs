/**
 * protocol-client.mjs 自测：node --test test/
 * 用 EventEmitter 假进程（没有真实子进程、没有真实协议）核对底座在协议边界上的几条规则：
 *  - 响应 id 与请求 id 按类型与值严格匹配（字符串 "1" 不结算数字 1），结算一次之后同 id 的重复响应不再匹配；
 *  - 请求先登记再写：对端在 write 返回之前同步回包能结算；写不进去（回调 / error 事件 / 抛错三种形式）当场失败，
 *    保留 transport:'stdin'，不退化成等待超时；异步 stdin 失败让所有等着的请求一起失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TRANSPORT_ERROR, createJsonRpcClient } from '../protocol-client.mjs';

const TIMEOUT = 200;
const settle = (promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));

/** 假进程：stdin.write(line, cb) 交给 write(line, cb, child)；stdout 是个能 emit('data') 的 EventEmitter。 */
function fakeChild(write) {
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  child.stdin = Object.assign(new EventEmitter(), { write(line, cb) { return write(JSON.parse(line), cb, child); } });
  return child;
}
const emit = (child, message) => child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const epipe = () => Object.assign(new Error('synthetic pipe failure'), { code: 'EPIPE' });

test('protocol-client: 响应 id 严格匹配——字符串 "1" 不结算数字 1 的请求；结算后同 id 的重复响应不再匹配', async () => {
  let sent;
  const diagnostics = [];
  const child = fakeChild((message, cb) => { sent = message; cb?.(); return true; });
  const client = createJsonRpcClient(child, { defaultTimeoutMs: TIMEOUT, onDiagnostic: (category) => diagnostics.push(category) });
  const pending = settle(client.call('fixture/read', {}));
  emit(child, { id: String(sent.id), result: 'WRONG_STRING_ID' });
  emit(child, { id: String(sent.id), result: 'WRONG_STRING_ID_DUPLICATE' });
  emit(child, { id: sent.id, result: 'RIGHT_NUMBER_ID' });
  const result = await pending;
  emit(child, { id: sent.id, result: 'DUPLICATE_NUMBER_ID' });
  assert.deepEqual([result.ok, result.value], [true, 'RIGHT_NUMBER_ID']);
  assert.equal(diagnostics.filter((x) => x === 'response').length, 1, '只有精确匹配的响应算一次 response');
  assert.equal(diagnostics.filter((x) => x === 'unmatched_response').length, 3, '类型不对的与已结算的重复响应都记为 unmatched_response');
});

test('protocol-client: 请求先登记再写——对端在 write 返回之前同步回包，也能结算本次请求', async () => {
  const child = fakeChild((message, cb, self) => { emit(self, { id: message.id, result: 'SYNC_REPLY' }); cb?.(); return true; });
  const result = await settle(createJsonRpcClient(child, { defaultTimeoutMs: TIMEOUT }).call('fixture/read', {}));
  assert.deepEqual([result.ok, result.value], [true, 'SYNC_REPLY'], '同步回包不能退化成超时或 unmatched');
});

for (const [kind, fail] of [
  ['回调', (child, cb) => cb?.(epipe())],
  ['error 事件', (child) => child.stdin.emit('error', epipe())],
  ['抛错', () => { throw epipe(); }],
]) {
  test(`protocol-client: write 内同步 EPIPE（${kind}）——当场失败并保留 transport:'stdin'，不等超时`, async () => {
    const child = fakeChild((message, cb, self) => { fail(self, cb); return true; });
    const client = createJsonRpcClient(child, { defaultTimeoutMs: TIMEOUT });
    const started = Date.now();
    const result = await settle(client.call('fixture/read', {}));
    assert.equal(result.ok, false, '写失败必须拒绝请求');
    // 标准输入失败是整条通道的错误（所有等着的请求共用一个错误对象），所以不带 method；只核对码与两个标记
    assert.deepEqual([result.error.code, result.error.transport, result.error.timedOut], [TRANSPORT_ERROR, 'stdin', false]);
    assert.ok(Date.now() - started < TIMEOUT, '同步写失败不等超时');
    assert.equal(client.closed, true, '标准输入断了之后客户端关闭，不再往下写');
  });
}

test('protocol-client: 异步 stdin 失败让所有等着的请求立即失败，保留 transport 标志', async () => {
  const child = fakeChild((message, cb) => { cb?.(); return true; });
  const client = createJsonRpcClient(child, { defaultTimeoutMs: TIMEOUT });
  const pending = [settle(client.call('fixture/a', {})), settle(client.call('fixture/b', {}))];
  queueMicrotask(() => child.stdin.emit('error', epipe()));
  for (const result of await Promise.all(pending)) {
    assert.deepEqual([result.ok, result.error.code, result.error.transport, result.error.timedOut], [false, TRANSPORT_ERROR, 'stdin', false]);
  }
  assert.equal(client.closed, true);
});

test('protocol-client: 服务端反过来发的请求（带 method 又带 id）不会被当成响应吞掉，哪怕 id 撞上', async () => {
  const answers = [];
  const child = fakeChild((message, cb) => { answers.push(message); cb?.(); return true; });
  const client = createJsonRpcClient(child, { defaultTimeoutMs: TIMEOUT, onRequest: () => ({ result: 'pong' }), knownMethods: ['fixture/ping'] });
  const pending = settle(client.call('fixture/read', {}));
  // 服务端请求的 id 恰好等于我们待定请求的 id（1）：按 method 认，不当作响应
  emit(child, { id: 1, method: 'fixture/ping', params: {} });
  emit(child, { id: '1', method: 'fixture/ping' });
  emit(child, { id: 1, result: 'REAL_REPLY' });
  const result = await pending;
  assert.deepEqual([result.ok, result.value], [true, 'REAL_REPLY']);
  assert.deepEqual(answers.filter((m) => m.result === 'pong').map((m) => m.id), [1, '1'], '两条服务端请求都按 method 回了 pong，id 类型原样带回');
});
