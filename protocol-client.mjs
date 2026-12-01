/**
 * 各端原生协议适配器共用的底座：按行分隔的 JSON-RPC（走标准输入输出）最小客户端，以及起进程、有界收尾、
 * 防循环环境标记这些与具体协议无关的工具。Gemini（ACP）、Codex（app-server）、ZCode（app-server）三个适配器都用它，
 * 不各写一份——协议边界上的几条规则只在这里实现一次：
 *
 *  1. 双向 JSON-RPC 的两个 id 域是独立的：服务端反过来发的请求（带 method 又带 id）先按 method 认出来交给 onRequest，
 *     只有「没有 method、带 id」的才是响应，才去对应等着的请求。否则服务端请求的 id 碰巧等于某个待定请求的 id 时，
 *     这条请求会被当成响应吞掉。
 *  2. 标准输入写不进去（EPIPE 等）必须收敛：所有等着的请求有界失败，进程不能因为没人监听 stdin 的 error 事件而崩溃。
 *  3. 进程退出、起不来：所有等着的请求立即失败；每次调用都有自己的等待上限。
 *  4. 请求先登记再写、响应 id 严格按类型与值匹配：对端在 write 返回前就同步回包、或同步写失败（回调 / error 事件 / 抛错），
 *     都当场结算并保留 transport 标记；字符串 "1" 不结算数字 1 的请求。
 *  5. 服务端发来的东西一律不外传：诊断回调只给预定义的类别（请求 / 通知 / 响应 / 不是 JSON …）与方法标签，方法名只有在
 *     调用方声明的已知方法列表里才原样给出，否则只说「未知请求 / 未知通知」。报错正文、参数、会话内容都不进日志与结果。
 *
 * 这是纯底座：不知道任何一端的方法名与结果形状，那些在各端适配器里。
 */
import { DEPTH_ENV, DISPATCHED_ENV } from './dispatch-trust.mjs';

export const JSON_RPC_VERSION = '2.0';
/** JSON-RPC 规定的「方法不存在」。 */
export const METHOD_NOT_FOUND = -32601;
/** 本地产生的传输层错误码（不是服务端给的）：进程退出 / 起不来 / 写不进去 / 等待超时。 */
export const TRANSPORT_ERROR = -32000;
/** 诊断类别（闭集）：日志里只会出现这些词。 */
export const DIAGNOSTICS = Object.freeze(['request', 'notification', 'response', 'bad_json', 'unmatched_response', 'ignored', 'stdin_error', 'exit', 'spawn_error']);

const SAFE_ERRNO = /^[A-Z_]{2,24}$/;
const SAFE_ERROR_NAME = /^[A-Za-z]{1,40}$/;
const SAFE_METHOD = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;

export const errno = (err) => (SAFE_ERRNO.test(err?.code ?? '') ? err.code : '未知错误');
export const errorName = (err) => (SAFE_ERROR_NAME.test(err?.name ?? '') ? err.name : 'Error');

/** 给 Promise 加超时：到点拒绝；Promise 先结束时把定时器清掉，免得拖住进程退出。 */
export function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(message instanceof Error ? message : new Error(message ?? `超过 ${Math.round(ms / 1000)} 秒没有结果`)), ms); }),
  ]);
}

/** 等一个 Promise 最多 ms 毫秒：到点返回 null（定时器同样随 Promise 结束清掉）。 */
export function within(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]);
}

/**
 * 协议层 / 传输层的错误对象。code 是 JSON-RPC 错误码或 TRANSPORT_ERROR；message 只给我们自己的代码区分情况用，
 * 适配器不得把它抄进结果。timedOut = 我们这边等超时了；transport = 传输断了（stdin 写不进去 / 进程退出 / 起不来）。
 */
export function protocolError(code, message, { method = null, timedOut = false, transport = null } = {}) {
  return Object.assign(new Error(message), { code: Number.isInteger(code) ? code : TRANSPORT_ERROR, method, timedOut, transport });
}

/**
 * 最小 JSON-RPC 客户端。
 * @param {ChildProcess} child 已经起好的进程（stdin / stdout 必须是管道；标准错误由调用方决定，适配器一律 ignore）
 * @param {object} options
 * @param {Function} [options.onNotification] 收到通知（没有 id）时调用：(message) => void；自己抛错只记一条诊断，不影响别的消息
 * @param {Function|null} [options.onRequest] 服务端反过来发请求（带 method 又带 id）时调用：(message) => { result } | { error } | null；
 *   null = 回「不支持」（METHOD_NOT_FOUND）；自己抛错 = 回 TRANSPORT_ERROR。不传一律回「不支持」
 * @param {Function|null} [options.onDiagnostic] 诊断回调：(category, label) => void；category 只会是 DIAGNOSTICS 里的值
 * @param {string[]} [options.knownMethods] 允许原样写进诊断标签的方法名；别的方法只记「未知请求 / 未知通知」
 * @param {string} [options.peerName] 对端的名字（只用在本地产生的错误文字里，如「Gemini 的 ACP 服务」）
 * @param {number} [options.defaultTimeoutMs] call() 不给超时时的等待上限
 */
export function createJsonRpcClient(child, {
  onNotification = () => {}, onRequest = null, onDiagnostic = null, knownMethods = [], peerName = '协议服务', defaultTimeoutMs = 120_000,
} = {}) {
  const pending = new Map();
  const methods = new Set(Array.isArray(knownMethods) ? knownMethods.filter((m) => typeof m === 'string') : []);
  let nextId = 1;
  let buffer = '';
  let closed = false;
  const diagnostic = (category, label) => { if (onDiagnostic) { try { onDiagnostic(category, label); } catch { /* 诊断回调出错不影响协议 */ } } };
  const methodLabel = (method) => (SAFE_METHOD.test(method) && methods.has(method) ? method : '未知');
  const failAll = (err) => {
    for (const [id, settle] of pending) { pending.delete(id); settle({ error: err }); }
  };
  const stdinFailed = (err) => {
    if (closed) return;
    closed = true;
    diagnostic('stdin_error', errno(err));
    failAll(protocolError(TRANSPORT_ERROR, `${peerName}的标准输入写不进去（${errno(err)}）`, { transport: 'stdin' }));
  };
  const write = (message) => {
    if (closed) return false;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`, (err) => { if (err) stdinFailed(err); });
      return true;
    } catch (err) {
      stdinFailed(err);
      return false;
    }
  };
  child.stdin?.on?.('error', stdinFailed);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    buffer = buffer.slice(-1 << 20);
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { diagnostic('bad_json'); continue; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) { diagnostic('ignored'); continue; }
      const hasMethod = typeof message.method === 'string';
      const hasId = message.id !== undefined && message.id !== null;
      if (hasMethod && hasId) {
        // 服务端请求：先按 method 认，再谈 id——它的 id 与我们发出去的请求 id 是两个独立的域
        diagnostic('request', methodLabel(message.method));
        let answer = null;
        try { answer = onRequest ? onRequest(message) : null; } catch { answer = { error: { code: TRANSPORT_ERROR, message: 'agent-board: request handler failed' } }; }
        if (answer && typeof answer === 'object' && answer.error) write({ jsonrpc: JSON_RPC_VERSION, id: message.id, error: answer.error });
        else if (answer && typeof answer === 'object') write({ jsonrpc: JSON_RPC_VERSION, id: message.id, result: answer.result ?? answer });
        else write({ jsonrpc: JSON_RPC_VERSION, id: message.id, error: { code: METHOD_NOT_FOUND, message: 'agent-board: this client request is not supported' } });
      } else if (hasMethod) {
        diagnostic('notification', methodLabel(message.method));
        try { onNotification(message); } catch { diagnostic('ignored', 'handler'); }
      } else if (hasId) {
        // 响应 id 与我们发出去的 id 按类型与值严格相等才算同一条请求：不做 Number()/String() 转换，字符串 "1" 不结算数字 1
        const settle = pending.get(message.id);
        if (settle) { pending.delete(message.id); diagnostic('response'); settle(message); }
        else diagnostic('unmatched_response');
      } else {
        diagnostic('ignored');
      }
    }
  });
  child.once('exit', (code, signal) => {
    if (closed) return;
    closed = true;
    diagnostic('exit', Number.isInteger(code) ? String(code) : signal ?? '未知');
    failAll(protocolError(TRANSPORT_ERROR, `${peerName}的进程已退出`, { transport: 'exit' }));
  });
  child.once('error', (err) => {
    if (closed) return;
    closed = true;
    diagnostic('spawn_error', errno(err));
    failAll(protocolError(TRANSPORT_ERROR, `无法启动${peerName}的进程（${errno(err)}）`, { transport: 'spawn' }));
  });
  return {
    /** 发一个请求，等响应（result）或抛错（Error 带 code / method / timedOut / transport）。 */
    call(method, params, timeoutMs = defaultTimeoutMs) {
      const id = nextId;
      nextId += 1;
      let settled = false;
      const reply = new Promise((resolve, reject) => {
        const settle = (message) => {
          if (settled) return;
          settled = true;
          // 本地产生的传输层错误原样抛出（保留 timedOut / transport 标记）；服务端的错误只取码与我们自己的方法名
          if (message.error instanceof Error) { reject(message.error); return; }
          if (message.error) {
            const detail = message.error && typeof message.error === 'object' ? message.error : {};
            reject(protocolError(detail.code, typeof detail.message === 'string' ? detail.message : `协议错误：${method}`, { method }));
          } else resolve(message.result);
        };
        const closedError = () => protocolError(TRANSPORT_ERROR, `${peerName}的进程已经关闭`, { method, transport: 'closed' });
        if (closed) { settle({ error: closedError() }); return; }
        // 先登记再写：对端可能在 write 返回之前就同步回包（内存管道），写不进去的同步结算（回调 / error 事件 / 抛错）也要立刻找得到这条请求
        pending.set(id, settle);
        if (!write({ jsonrpc: JSON_RPC_VERSION, id, method, params })) {
          pending.delete(id);
          settle({ error: closedError() });
        }
      });
      const timeoutError = () => protocolError(TRANSPORT_ERROR, `等待 ${method} 的响应超过 ${Math.round(timeoutMs / 1000)} 秒`, { method, timedOut: true });
      let timer;
      return Promise.race([
        reply.finally(() => clearTimeout(timer)),
        new Promise((_, reject) => { timer = setTimeout(() => {
          pending.delete(id);
          reject(timeoutError());
        }, timeoutMs); }),
      ]);
    },
    /** 发一个通知，不等回应。 */
    notify(method, params) { return write({ jsonrpc: JSON_RPC_VERSION, method, params }); },
    get closed() { return closed; },
  };
}

/**
 * 起协议进程：任务说明不进命令行（只走标准输入 / 协议），标准错误一律 ignore（服务端写到标准错误的内容不转发、不记录）。
 * 被派发的会话环境里带上 AGENT_BOARD_DISPATCHED（= 发起派发的主 Agent）与 AGENT_BOARD_DISPATCH_DEPTH（+1），统一核心据此拒绝它再往下派发。
 */
export function markedEnv(env, primaryAgent) {
  const inherited = Number.parseInt(typeof env?.[DEPTH_ENV] === 'string' ? env[DEPTH_ENV].trim() : '', 10);
  return { ...env, [DISPATCHED_ENV]: primaryAgent, [DEPTH_ENV]: String(Number.isInteger(inherited) && inherited > 0 ? inherited + 1 : 1) };
}

/** 记录进程的退出 / 起不来：exitSeen 在两者任一发生时结束；exitInfo 随后可读（{ code, signal } / { error }）。 */
export function watchExit(child) {
  const state = { info: null };
  const seen = new Promise((resolve) => {
    child.once('exit', (code, signal) => { state.info = { code, signal }; resolve(state.info); });
    child.once('error', (err) => { if (!state.info) { state.info = { error: errno(err) }; resolve(state.info); } });
  });
  return { exit: state, exitSeen: seen, exitText: () => (state.info?.error ? `无法启动：${state.info.error}` : `退出码 ${Number.isInteger(state.info?.code) ? state.info.code : '未知'}${typeof state.info?.signal === 'string' ? `，信号 ${state.info.signal}` : ''}`) };
}

/**
 * 有界收尾：关 stdin → 等退出 → SIGTERM → 等退出 → SIGKILL → 等退出。返回 'closed'（确实退了）或 'stuck'（强制结束仍没退，如实说）。
 * beforeClose（可选）在关 stdin 之前执行，用来给对端发一个善后请求（如 session/close）。
 */
export async function closeBounded(child, watched, { closeTimeoutMs = 5_000, termTimeoutMs = 3_000, killTimeoutMs = 3_000, beforeClose = null } = {}) {
  const alive = () => !watched.exit.info;
  if (beforeClose) await beforeClose();
  if (alive()) { try { child.stdin.end(); } catch { /* 已断开 */ } }
  if (!(await within(watched.exitSeen, closeTimeoutMs)) && alive()) { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
  if (!(await within(watched.exitSeen, termTimeoutMs)) && alive()) { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
  return (await within(watched.exitSeen, killTimeoutMs)) !== null || !alive() ? 'closed' : 'stuck';
}
