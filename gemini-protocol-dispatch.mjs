/**
 * Gemini 原生会话适配器：走 Gemini.app 内置命令行 agy 的 ACP（Agent Client Protocol）stdio 服务建会话、发任务。
 *
 * 为什么只走 ACP：`agy --print` 的无头方式要把任务说明放在命令行参数里（会留在进程列表、shell 历史里）；它的
 * `--input-format stream-json` 能不能从标准输入读任务、消息格式是什么，没有验证过（验证就必须建一个真实会话）——所以不实现
 * --print 退路。ACP 是走标准输入输出的 JSON-RPC，任务说明只经协议传递。
 *
 * 可见性（client-required 的强保证：会话必须出现在 Gemini 客户端的列表里）：
 *  - `agy conversations list` 是 CLI 自己的会话库（~/.gemini/antigravity-cli），与 Gemini.app 的数据不是同一处，
 *    列表里有它也不能证明 Gemini 客户端里看得见——所以这里不拿它当证据，也不去跑它；
 *  - Gemini 当前版本没有看板能只读核对的桌面侧会话列表（看板不读 Gemini.app 的数据目录）。真实默认路径下 client-required
 *    一律在发送前阻断、连会话都不建，能力结果里 clientRequired.supported=false 写明原因（见 DESKTOP_INDEX_STATUS）；
 *  - 以后接上了可信的桌面侧索引（createGeminiAdapter 的 desktopIndex 选项，扩展点，目前没有实现）才可能 confirmed：
 *    索引确认了才发任务；说不在 → conversation_not_persisted；说不准或自己出错 → client_visibility_unconfirmed；都不发任务；
 *  - board-visible：不等确认，建会话、发任务，如实报告 unconfirmed。
 *
 * 只读任务（access 不是 write）：服务端报出 plan / 只读模式并确认切换生效之后才发任务；报不出模式、没有只读选项、
 * 切换被拒、切换后没确认，一律阻断。改动类工具的权限请求一律拒绝（双保险）。
 *
 * 取消与收尾：发送之前每次异步等待之后都响应调用方的取消；任务发出后取消 / 超时先发 session/cancel，再等 Gemini 确认这一轮
 * 已停止——确认了才说「已停止」，没确认就如实说「可能还在跑」。进程收尾有界：关 stdin → SIGTERM → SIGKILL，仍不退就在结果里说明。
 * 被派发的会话的环境里带上 AGENT_BOARD_DISPATCHED / AGENT_BOARD_DISPATCH_DEPTH（深度 +1），统一核心据此拒绝再派发。
 *
 * 已核实的边界（2026-12-01，只读查看 agy --help / acp --help / conversations list --help）：`agy acp --stdio` 是默认传输；
 * `--app-data-dir` 默认 antigravity-cli；ACP 没有公开文档，升级后可能变化，所有协议层失败都收敛成明确的原因码。
 * 未验证（需要人工在真实 Gemini 上验收）：ACP 建的会话是否进 Gemini 客户端的列表；ACP 服务是否报出 plan 模式；
 * ACP 跑的任务用的是哪一份登录与额度。
 * 不读取、不输出任何会话正文：session/update 里的消息内容、服务端标准错误、协议报错原文收到即弃，结果里只有受控的原因码与静态文字。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { BOARD_VISIBLE, CLIENT_REQUIRED, composeError, createDispatchResult } from './native-dispatch.mjs';
import { DEPTH_ENV, DISPATCHED_ENV } from './dispatch-trust.mjs';

export const PROTOCOL = 'gemini-acp';
/** ACP 的协议版本：初始化时客户端报自己支持的版本，服务端回它支持的版本。 */
export const ACP_PROTOCOL_VERSION = 1;
/**
 * Gemini 当前没有可信的桌面侧会话列表：client-required 的能力结果就如实写「不支持」与原因。
 * 核心拿到 clientRequired.supported=false 时在调用适配器之前就阻断（不建会话）；适配器直接被调用时也在发送前阻断。
 */
export const DESKTOP_INDEX_STATUS = Object.freeze({
  supported: false,
  reason: 'desktop_index_unavailable',
  detail: 'Gemini 当前版本没有看板能只读核对的桌面侧会话列表：agy conversations list 只是 CLI 自己的会话库，不能证明会话出现在 Gemini 客户端的列表里；client-required 模式下不向 Gemini 派发',
  nextStep: '把这一步改由主 Agent 自己执行；或明确改用看板可见模式（会话会在 Gemini 的 ACP 服务里建出来并执行，但不保证进 Gemini 客户端的列表）',
});
const ACP_ARGS = Object.freeze(['acp', '--stdio']);
const PROBE_ARGS = Object.freeze(['acp', '--help']);
const PROBE_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 120_000;
/** 等这一轮跑完的上限：到了就发 session/cancel，按超时失败（不留一个没人看管的后台会话）。 */
const TURN_TIMEOUT_MS = 30 * 60_000;
/** 等 session/set_mode 的响应：Gemini 确认后才开始跑，不用等太久。 */
const MODE_WAIT_MS = 750;
const MODE_CONFIRM_MS = 2_000;
/** 发出 session/cancel 之后，等 Gemini 确认这一轮停下的上限。 */
const CANCEL_CONFIRM_MS = 5_000;
const CLOSE_TIMEOUT_MS = 5_000;
const TERM_TIMEOUT_MS = 3_000;
const KILL_TIMEOUT_MS = 3_000;
const JSON_RPC_VERSION = '2.0';
const METHOD_NOT_FOUND = -32601;
const PROBE_MAX_BYTES = 1 << 20;
/** 服务端报的鉴权类错误：只用来归类，原文不进结果。 */
const AUTH_RE = /auth|log ?in|unauthenticated|unauthorized|credential|sign ?in/i;
/** 超时错误（本模块 withTimeout 的文字，以及 agy 可能给的英文）。 */
const TIMEOUT_RE = /超过 \d+|timed? ?out|timeout/i;
const SAFE_ERRNO = /^[A-Z_]{2,24}$/;
const SAFE_ERROR_NAME = /^[A-Za-z]{1,40}$/;
/** 能放进说明文字里的会话 ID：单个令牌，没有空白与控制字符。 */
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
const SAFE_SOURCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/;
const SAFE_STOP_REASON = /^[a-z_]{1,40}$/;
const READ_ONLY_DETAIL = '只读任务要求把会话切到只读（plan）模式';
const READ_ONLY_NEXT = '把任务明确标成 access: write（授权写入）后重试，或改由主 Agent 自己以只读方式完成';
/** 调用方在发送之前中止：内部哨兵，不会出现在任何结果里。 */
const ABORTED = Symbol('aborted');

const note = (text) => process.stderr.write(`[gemini-dispatch] ${text}\n`);
const errno = (err) => (SAFE_ERRNO.test(err?.code ?? '') ? err.code : '未知错误');
const errorName = (err) => (SAFE_ERROR_NAME.test(err?.name ?? '') ? err.name : 'Error');
const rpcCode = (err) => (Number.isInteger(err?.code) ? String(err.code) : '未知');
const humanMs = (ms) => {
  if (ms >= 60_000) return `${ms % 60_000 === 0 ? ms / 60_000 : (ms / 60_000).toFixed(1)} 分钟`;
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
};

/** 给 Promise 加超时：到点拒绝；Promise 先结束时把定时器清掉，免得拖住进程退出。 */
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message ?? `超过 ${Math.round(ms / 1000)} 秒没有结果`)), ms); }),
  ]);
}

/** 等一个 Promise 最多 ms 毫秒：到点返回 null（定时器同样随 Promise 结束清掉）。 */
function within(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]);
}

/**
 * 服务端反过来问「这个工具能不能跑」时怎么答（session/request_permission）：按访问级别选一个选项，不弹给任何人。
 * 只读任务：读 / 搜索类工具放行，其余拒绝；可写任务：放行一次。没有合适选项就取消这一次调用。
 */
export function choosePermissionOption(params, access) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const kindOf = (option) => (typeof option?.kind === 'string' ? option.kind.toLowerCase() : '');
  const toolKind = typeof params?.toolCall?.kind === 'string' ? params.toolCall.kind.toLowerCase() : '';
  const allow = options.filter((option) => kindOf(option).startsWith('allow'));
  const reject = options.filter((option) => kindOf(option).startsWith('reject'));
  const readOnlyTool = toolKind === 'read' || toolKind === 'search';
  const writable = access === 'write' || readOnlyTool;
  const pool = writable ? allow : reject;
  const prefer = writable ? 'allow_once' : 'reject_once';
  const pick = pool.find((option) => kindOf(option) === prefer) ?? pool[0] ?? null;
  return pick?.optionId != null ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
}

/** 按访问级别挑执行模式（服务端通过 current_mode_update 报出可选项时才用得上）：只读 → plan，可写 → auto。 */
export function chooseMode(availableModes, access) {
  const ids = (Array.isArray(availableModes) ? availableModes : []).map((mode) => (typeof mode?.id === 'string' ? mode.id.toLowerCase() : '')).filter(Boolean);
  const order = access === 'write' ? [/^auto$/, /accept[-_ ]?edits/, /yolo|code|agent/] : [/^plan(ning)?($|[-_ ])/, /read[-_ ]?only/];
  for (const pattern of order) {
    const found = ids.find((id) => pattern.test(id));
    if (found) return found;
  }
  return null;
}

/** 把协议层的错误归到原因码：超时 / 方法不存在（协议变了）/ 鉴权 / 其它协议问题。只看类别，原文不外传。 */
export function classifyError(err) {
  const message = typeof err?.message === 'string' ? err.message : '';
  if (TIMEOUT_RE.test(message)) return 'timeout';
  if (err?.code === METHOD_NOT_FOUND) return 'protocol_unsupported';
  if (AUTH_RE.test(message)) return 'auth_unavailable';
  return 'protocol_unsupported';
}

/** 协议错误的说法：只有我们自己的方法名、错误码与归类结论，不带服务端的报错原文。noun 是「这一步」/「这一轮」。 */
function protocolDetail(err, noun = '这一步') {
  const code = rpcCode(err);
  const category = classifyError(err);
  if (category === 'timeout') return `等待 ${err?.method ?? 'Gemini'} 的响应超过了上限`;
  if (err?.code === METHOD_NOT_FOUND) return `Gemini 的 ACP 服务不支持 ${err?.method ?? '这个方法'}（错误码 ${code}）`;
  if (category === 'auth_unavailable') return `Gemini 要求先登录：ACP 返回错误码 ${code}`;
  return `Gemini 没有完成${noun}：ACP 返回了错误，错误码 ${code}`;
}

/**
 * 最小 ACP 客户端：按行分隔的 JSON-RPC，id 对应请求与响应。服务端反过来发的请求交给 onRequest（返回 { result } / { error } / null，
 * null = 回「不支持」）；通知交给 onNotification。进程退出或起不来时，所有等着的请求立即失败。
 */
export function createAcpClient(child, { onNotification = () => {}, onRequest = null, debug = false, log = note } = {}) {
  const pending = new Map();
  let nextId = 1;
  let buffer = '';
  let closed = false;
  const failAll = (message) => {
    for (const [id, settle] of pending) { pending.delete(id); settle({ error: { code: -32000, message } }); }
  };
  const write = (message) => {
    if (closed) return;
    try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { closed = true; }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { if (debug) log('收到一行不是 JSON 的输出（忽略）'); continue; }
      if (message?.id != null && pending.has(message.id)) {
        const settle = pending.get(message.id);
        pending.delete(message.id);
        settle(message);
      } else if (message?.id != null && typeof message.method === 'string') {
        if (debug) log(`服务端反向请求 ${message.method}`);
        let answer = null;
        try { answer = onRequest ? onRequest(message) : null; } catch { answer = { error: { code: -32000, message: 'agent-board gemini adapter: request handler failed' } }; }
        if (answer?.error) write({ jsonrpc: JSON_RPC_VERSION, id: message.id, error: answer.error });
        else if (answer) write({ jsonrpc: JSON_RPC_VERSION, id: message.id, result: answer.result ?? answer });
        else write({ jsonrpc: JSON_RPC_VERSION, id: message.id, error: { code: METHOD_NOT_FOUND, message: 'agent-board gemini adapter: this client request is not supported' } });
      } else if (typeof message?.method === 'string') {
        onNotification(message);
      }
      if (debug) log(`收到 ${message?.method ?? '响应'}`);
    }
  });
  child.on('exit', () => { closed = true; failAll('Gemini 的 ACP 进程已退出'); });
  child.on('error', (err) => { closed = true; failAll(`无法启动 Gemini 的 ACP 进程：${errno(err)}`); });
  return {
    call(method, params, timeoutMs = CALL_TIMEOUT_MS) {
      const id = nextId;
      nextId += 1;
      const reply = new Promise((resolve, reject) => {
        pending.set(id, (message) => {
          if (message.error) reject(Object.assign(new Error(typeof message.error.message === 'string' ? message.error.message : `协议错误：${method}`), { code: message.error.code, method }));
          else resolve(message.result);
        });
        write({ jsonrpc: JSON_RPC_VERSION, id, method, params });
        if (closed) { pending.delete(id); reject(Object.assign(new Error('Gemini 的 ACP 进程已经退出'), { code: -32000, method })); }
      });
      return withTimeout(reply, timeoutMs, `等待 ${method} 的响应超过 ${Math.round(timeoutMs / 1000)} 秒`);
    },
    notify(method, params) {
      write({ jsonrpc: JSON_RPC_VERSION, method, params });
    },
    get closed() { return closed; },
  };
}

/**
 * Gemini 适配器。
 * @param {object} options
 * @param {string|null} [options.agy] Gemini.app 内置命令行的路径（由 locate.mjs 的 geminiCli 给出）；找不到时传 null
 * @param {Function} [options.spawnImpl] 起进程的方式（测试注入）
 * @param {object} [options.env] 传给子进程的环境变量（默认 process.env）；GEMINI_DISPATCH_DEBUG=1 时打印协议层调试信息
 * @param {string} [options.platform] 平台（测试注入）
 * @param {Function} [options.probeProtocol] 协议探测（测试注入）：返回 true（ACP 在）或 { ok: false, detail }
 * @param {Function|null} [options.desktopIndex] 可信的桌面侧会话索引（扩展点，目前没有实现）：
 *   async ({ nativeSessionId, workspace }) => { state: 'confirmed' | 'absent' | 'unknown', source: string }
 *   只有 state=confirmed 才让 client-required 的任务发出去；null = 没有可信来源，client-required 在发送前阻断
 * @param {Function} [options.log] 日志输出（默认写到标准错误）
 * 其余选项是各处等待的上限（毫秒），测试里压短。
 */
export function createGeminiAdapter({
  agy = null, spawnImpl = spawn, env = process.env, platform = process.platform, probeProtocol = null, desktopIndex = null, log = note,
  turnTimeoutMs = TURN_TIMEOUT_MS, modeWaitMs = MODE_WAIT_MS, modeConfirmMs = MODE_CONFIRM_MS, cancelConfirmMs = CANCEL_CONFIRM_MS,
  closeTimeoutMs = CLOSE_TIMEOUT_MS, termTimeoutMs = TERM_TIMEOUT_MS, killTimeoutMs = KILL_TIMEOUT_MS,
} = {}) {
  const agyPath = typeof agy === 'string' && agy.trim() !== '' ? agy.trim() : null;
  const debug = env?.GEMINI_DISPATCH_DEBUG === '1';
  const index = typeof desktopIndex === 'function' ? desktopIndex : null;
  const indexStatus = () => (index ? { supported: true, reason: 'desktop_index', detail: null, nextStep: null } : DESKTOP_INDEX_STATUS);
  const debugLog = (text) => { if (debug) log(text); };

  /** 跑一次 `agy acp --help`：输出里提到 ACP 且退出码为 0 才算这一版带 ACP 服务；输出只用来匹配，不外传。 */
  function runCollect(args, timeoutMs) {
    return new Promise((resolve) => {
      let child;
      try { child = spawnImpl(agyPath, args, { stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch (err) { resolve({ ok: false, detail: `agy acp --help 起不来（${errno(err)}）` }); return; }
      let out = '';
      let settled = false;
      let timer;
      const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } finish({ ok: false, detail: `agy acp --help 超过 ${Math.round(timeoutMs / 1000)} 秒没有结束` }); }, timeoutMs);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { if (out.length < PROBE_MAX_BYTES) out += chunk; });
      child.on('error', (err) => finish({ ok: false, detail: `agy acp --help 起不来（${errno(err)}）` }));
      child.on('exit', (code) => {
        if (code === 0 && /agent client protocol|\bacp\b/i.test(out)) { finish(true); return; }
        finish({ ok: false, detail: `agy acp --help 的退出码是 ${Number.isInteger(code) ? code : '未知'}，输出里没有看到 ACP 的说明（这一版可能不带 ACP 服务）` });
      });
    });
  }
  const defaultProbe = () => runCollect(PROBE_ARGS, PROBE_TIMEOUT_MS);

  /** 不起进程的静态检查：平台、命令行在不在、能不能执行。 */
  function staticCheck() {
    if (platform !== 'darwin') return { ok: false, detail: 'Gemini 桌面端与它内置的命令行 agy 目前只在 macOS 上检测得到' };
    if (!agyPath) return { ok: false, detail: '没有定位到 Gemini.app 内置的命令行 agy' };
    let stat;
    try { stat = fs.statSync(agyPath); } catch { return { ok: false, detail: `找不到 Gemini 的命令行入口：${agyPath}` }; }
    if (!stat.isFile()) return { ok: false, detail: `Gemini 的命令行入口不是可执行文件：${agyPath}` };
    try { fs.accessSync(agyPath, fs.constants.X_OK); } catch { return { ok: false, detail: `Gemini 的命令行入口没有执行权限：${agyPath}` }; }
    return { ok: true };
  }

  async function capabilities() {
    const check = staticCheck();
    if (!check.ok) return { available: false, errorCode: 'cli_missing', errorStage: '能力探测', detail: check.detail, nextStep: null };
    let probe;
    try { probe = await (probeProtocol ?? defaultProbe)(); }
    catch (err) { probe = { ok: false, detail: `agy acp --help 没有跑完（${errorName(err)}）` }; }
    if (probe !== true) {
      return { available: false, errorCode: 'protocol_unsupported', errorStage: '能力探测', detail: typeof probe?.detail === 'string' ? probe.detail : 'agy 没有 acp 子命令（这一版不带 ACP 服务）', nextStep: null };
    }
    return { available: true, protocol: PROTOCOL, sessionKind: 'conversation', probe: true, clientRequired: indexStatus() };
  }

  async function dispatch(request, { onProgress = null, signal = null } = {}) {
    const startedAt = Date.now();
    const target = request.targetAgent;
    const readOnly = request.access !== 'write';
    // 失败即安全：只有明确写了 board-visible 才不等桌面侧确认；缺省或其它值都按 client-required 对待
    const needDesktopList = request.visibility !== BOARD_VISIBLE;
    /** 会话相关的状态：会话 ID 一旦拿到就留在每一条结果里，方便人工到客户端核对。 */
    const state = { sessionId: null, clientVisibility: null, visibilitySource: null, sent: false, stage: '能力探测', cleanup: null };
    const base = { dispatchId: request.dispatchId, targetAgent: target, workspace: request.workspace, protocol: PROTOCOL, model: request.model ?? null, effort: request.effort ?? null };
    /** 结果永远绑定这一次派发：身份信息取自请求，收尾说明拼在细节后面。 */
    const build = (status, { code = null, detail = null, nextStep = null, dispatched, taskSent, final = true } = {}) => {
      const notes = detail && state.cleanup ? `${detail}（另外：${state.cleanup}）` : detail ?? state.cleanup ?? null;
      return createDispatchResult({
        ...base, status, dispatched, taskSent,
        nativeSessionId: state.sessionId, nativeSessionKind: state.sessionId ? 'conversation' : null,
        clientVisibility: state.clientVisibility, visibilitySource: state.visibilitySource,
        ...(final ? { finishedAt: Date.now() } : {}),
        ...(code ? composeError(target, state.stage, code, { detail: notes, nextStep }) : notes ? { detail: notes } : {}),
      });
    };
    const progress = (status) => { if (onProgress) { try { onProgress(build(status, { dispatched: true, taskSent: state.sent, final: false })); } catch { /* 进度回调出错不影响派发 */ } } };
    const stop = (status, code, { detail = null, nextStep = null } = {}) => ({ status, code, detail, nextStep });

    const check = staticCheck();
    if (!check.ok) return build('blocked', { code: 'cli_missing', detail: check.detail, dispatched: false, taskSent: false });
    // client-required 而没有可信的桌面侧会话列表：不建会话、不起进程，发送前就阻断（不拿 CLI 会话列表冒充证据）
    if (needDesktopList && !index) {
      state.stage = '发送前校验';
      return build('blocked', { code: 'client_visibility_unconfirmed', detail: DESKTOP_INDEX_STATUS.detail, nextStep: DESKTOP_INDEX_STATUS.nextStep, dispatched: false, taskSent: false });
    }
    if (signal?.aborted) {
      state.stage = '发送前校验';
      return build('blocked', { code: 'cancelled', detail: '这次派发在任务发出之前被调用方中止，没有向 Gemini 发任何任务', nextStep: '任务没有发出，不用善后；需要的话重新发起', dispatched: false, taskSent: false });
    }

    // 调用方的取消：发送之前的每次等待都能被它打断（wait 抛出 ABORTED 哨兵）；发送之后变成一个结果（outcome.type === 'abort'）
    let onAbort = null;
    let abortPromise = null;
    if (signal) {
      abortPromise = new Promise((_, reject) => { onAbort = () => reject(ABORTED); signal.addEventListener('abort', onAbort, { once: true }); });
      abortPromise.catch(() => {});
    }
    const detach = () => { if (signal && onAbort) signal.removeEventListener('abort', onAbort); };
    const wait = (promise) => (abortPromise ? Promise.race([promise, abortPromise]) : promise);

    // 被派发的会话带上「已被派发」标记（深度 +1）：统一核心据此拒绝它再往下派发
    const inheritedDepth = Number.parseInt(env?.[DEPTH_ENV] ?? '', 10);
    const childEnv = { ...env, [DISPATCHED_ENV]: request.primaryAgent, [DEPTH_ENV]: String(Number.isInteger(inheritedDepth) && inheritedDepth > 0 ? inheritedDepth + 1 : 1) };
    let child;
    try { child = spawnImpl(agyPath, ACP_ARGS, { cwd: request.workspace, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch (err) {
      detach();
      state.stage = '启动协议进程';
      return build('blocked', { code: 'cli_missing', detail: `无法启动 Gemini 的 ACP 进程：${errno(err)}`, dispatched: false, taskSent: false });
    }
    const exit = { info: null };
    const exitSeen = new Promise((resolve) => {
      child.once('exit', (code, sig) => { exit.info = { code, signal: sig }; resolve(); });
      child.once('error', (err) => { exit.info = { error: errno(err) }; resolve(); });
    });
    const exitText = () => (exit.info?.error ? `无法启动：${exit.info.error}` : `退出码 ${Number.isInteger(exit.info?.code) ? exit.info.code : '未知'}${typeof exit.info?.signal === 'string' ? `，信号 ${exit.info.signal}` : ''}`);

    // 执行模式：服务端通过 session/update 的 current_mode_update 报出当前模式与可选项
    let modes = null;
    const modeWaiters = new Set();
    // 先看当前状态再登记等待：确认通知可能早于上一步响应的 continuation 到达，晚登记就永远等不到它
    const waitForModes = (predicate, ms) => (modes && predicate(modes) ? Promise.resolve(true) : within(new Promise((resolve) => { modeWaiters.add(() => resolve(Boolean(modes && predicate(modes)))); }), ms));
    const client = createAcpClient(child, {
      log, debug,
      onNotification: (message) => {
        const update = message.method === 'session/update' ? message.params?.update : null;
        if (update?.sessionUpdate !== 'current_mode_update') return;
        modes = { currentModeId: typeof update.currentModeId === 'string' ? update.currentModeId : null, availableModes: Array.isArray(update.availableModes) ? update.availableModes : [] };
        for (const resolve of modeWaiters) resolve(true);
        modeWaiters.clear();
      },
      onRequest: (message) => (message.method === 'session/request_permission' ? choosePermissionOption(message.params, request.access) : null),
    });

    // 进程收尾有界：关 stdin → SIGTERM → SIGKILL；仍不退就如实说，不无限等
    let closing = null;
    const close = () => {
      if (!closing) {
        closing = (async () => {
          if (!exit.info) { try { child.stdin.end(); } catch { /* 已断开 */ } }
          if (!(await within(exitSeen, closeTimeoutMs)) && !exit.info) { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
          if (!(await within(exitSeen, termTimeoutMs)) && !exit.info) { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
          return (await within(exitSeen, killTimeoutMs)) !== null || exit.info ? 'closed' : 'stuck';
        })();
      }
      return closing;
    };

    async function run() {
      state.stage = '能力探测';
      const init = await wait(client.call('initialize', { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} }));
      if (!init || typeof init !== 'object' || typeof init.protocolVersion !== 'number') {
        return stop('blocked', 'protocol_unsupported', { detail: 'initialize 的响应里没有协议版本：这不是 ACP 服务' });
      }
      state.stage = '建立会话';
      const created = await wait(client.call('session/new', { cwd: request.workspace, mcpServers: [] }));
      const sessionId = typeof created?.sessionId === 'string' ? created.sessionId.trim() : '';
      if (!SAFE_SESSION.test(sessionId)) return stop('blocked', 'protocol_unsupported', { detail: 'session/new 没有返回会话 ID' });
      state.sessionId = sessionId;
      state.clientVisibility = 'unconfirmed';

      state.stage = '设置执行模式';
      await wait(waitForModes(() => true, modeWaitMs));
      const modeId = chooseMode(modes?.availableModes, request.access);
      const current = typeof modes?.currentModeId === 'string' ? modes.currentModeId.toLowerCase() : null;
      if (readOnly) {
        // 只读任务：切不到只读模式就不发任务——不退而求其次地在默认模式下跑
        if (!modes) return stop('blocked', 'protocol_unsupported', { detail: `${READ_ONLY_DETAIL}，但 Gemini 的 ACP 服务没有报出可用的执行模式`, nextStep: READ_ONLY_NEXT });
        if (!modeId) return stop('blocked', 'protocol_unsupported', { detail: `${READ_ONLY_DETAIL}，但它报出的可选项里没有 plan / 只读模式`, nextStep: READ_ONLY_NEXT });
        if (modeId !== current) {
          const refused = await wait(client.call('session/set_mode', { sessionId, modeId }).then(() => null, (err) => err));
          if (refused) return stop('blocked', 'protocol_unsupported', { detail: `${READ_ONLY_DETAIL}，但切换到只读模式被拒绝（错误码 ${rpcCode(refused)}）`, nextStep: READ_ONLY_NEXT });
          const applied = await wait(waitForModes((m) => String(m.currentModeId).toLowerCase() === modeId, modeConfirmMs));
          if (applied !== true) return stop('blocked', 'protocol_unsupported', { detail: `${READ_ONLY_DETAIL}，但切换后没有收到只读模式已生效的确认`, nextStep: READ_ONLY_NEXT });
        }
      } else if (modeId && modeId !== current) {
        // 可写任务：尽力切到 auto；切不了就按默认模式执行（改动类工具仍由权限应答放行）
        await wait(client.call('session/set_mode', { sessionId, modeId }).catch((err) => debugLog(`session/set_mode 没成功：错误码 ${rpcCode(err)}`)));
      }

      state.stage = '设置模型';
      if (request.model) {
        const refused = await wait(client.call('session/set_model', { sessionId, modelId: request.model }).then(() => null, (err) => err));
        if (refused) {
          return stop('blocked', 'model_unavailable', {
            detail: refused.code === METHOD_NOT_FOUND
              ? `Gemini 的 ACP 服务不支持 session/set_model（错误码 ${METHOD_NOT_FOUND}），不能给这个会话指定模型；把模型留空即用 Gemini 的默认模型`
              : `Gemini 没有接受模型 ${request.model}（ACP 返回错误码 ${rpcCode(refused)}）`,
            nextStep: refused.code === METHOD_NOT_FOUND ? '把模型留空（用 Gemini 的默认模型）后重试，或改由主 Agent 自己执行' : null,
          });
        }
      }

      state.stage = '发送前校验';
      if (needDesktopList) {
        // 只问可信的桌面侧索引；它只拿到会话 ID 与工作区。确认了才发；说不在 / 说不准 / 自己出错都不发
        let evidence = null;
        try { evidence = await wait(Promise.resolve(index({ nativeSessionId: sessionId, workspace: request.workspace }))); }
        catch (err) { if (err === ABORTED) throw err; evidence = null; }
        const source = typeof evidence?.source === 'string' && SAFE_SOURCE.test(evidence.source) ? evidence.source : '未命名';
        if (evidence?.state === 'confirmed') {
          state.clientVisibility = 'confirmed';
          state.visibilitySource = `desktop-index:${source}`;
        } else if (evidence?.state === 'absent') {
          return stop('blocked', 'conversation_not_persisted', { detail: `会话 ${sessionId} 已创建，但桌面侧会话列表（${source}）里没有它` });
        } else {
          return stop('blocked', 'client_visibility_unconfirmed', { detail: `会话 ${sessionId} 已创建，但桌面侧会话列表（${source}）给不出结论`, nextStep: `打开 Gemini 客户端查看会话 ${sessionId} 是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替` });
        }
      } else {
        state.clientVisibility = 'unconfirmed';
      }
      progress('created');
      // 最后一次取消检查：这之后任务就算发出去了（at-most-once：取消要么在发送前拦下，要么发送后发 session/cancel）
      if (signal?.aborted) throw ABORTED;
      state.sent = true;
      state.stage = '等待结果';

      // 任务说明只走协议（stdin）。这一轮的硬上限比软超时 + 取消确认窗口长，保证「超时后等 Gemini 确认」等的是真实的回应
      const promptReply = client.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: request.prompt }] }, turnTimeoutMs + cancelConfirmMs + 5_000)
        .then((result) => ({ type: 'result', result }), (error) => ({ type: 'error', error }));
      progress('running');
      let turnTimer;
      const turnTimeout = new Promise((resolve) => { turnTimer = setTimeout(() => resolve({ type: 'timeout' }), turnTimeoutMs); });
      let outcome;
      try {
        outcome = await Promise.race([promptReply, turnTimeout, exitSeen.then(() => ({ type: 'exit' })), ...(abortPromise ? [abortPromise.catch(() => ({ type: 'abort' }))] : [])]);
      } finally {
        clearTimeout(turnTimer);
      }
      if (outcome.type === 'timeout' || outcome.type === 'abort') {
        // 先发 session/cancel，再等 Gemini 回应这一轮（或进程退出）——确认了才说「已停止」，没确认就如实说「可能还在跑」
        client.notify('session/cancel', { sessionId });
        const settled = await within(Promise.race([promptReply, exitSeen.then(() => ({ type: 'exit' }))]), cancelConfirmMs);
        const what = settled !== null ? '已发出取消请求，并确认这一轮已停止' : `已发出取消请求，但 Gemini 在 ${humanMs(cancelConfirmMs)}内没有确认这一轮停下，它可能还在跑`;
        return stop('failed', outcome.type === 'timeout' ? 'timeout' : 'cancelled', {
          detail: outcome.type === 'timeout' ? `等待这一轮结束超过了 ${humanMs(turnTimeoutMs)}：${what}` : what,
          nextStep: `打开 Gemini 客户端查看会话 ${sessionId} 是否还在跑，需要的话在里面续跑或手动停止`,
        });
      }
      if (outcome.type === 'exit') return stop('failed', 'dispatch_failed', { detail: `Gemini 的 ACP 进程在任务完成前退出了（${exitText()}）` });
      if (outcome.type === 'error') {
        const category = classifyError(outcome.error);
        return stop('failed', category === 'auth_unavailable' || category === 'timeout' ? category : 'dispatch_failed', { detail: protocolDetail(outcome.error, '这一轮') });
      }
      const stopReason = typeof outcome.result?.stopReason === 'string' && SAFE_STOP_REASON.test(outcome.result.stopReason) ? outcome.result.stopReason : null;
      if (stopReason === 'cancelled') return stop('failed', 'dispatch_failed', { detail: '这一轮在 Gemini 里被取消，任务没有跑完' });
      const notes = [];
      if (request.effort) notes.push(`ACP 没有指定推理强度的方法，${request.effort} 没有生效`);
      if (stopReason && stopReason !== 'end_turn') notes.push(`这一轮的结束原因：${stopReason}`);
      return { status: 'completed', detail: notes.join('；') || null };
    }

    let spec;
    try {
      spec = await run();
    } catch (err) {
      if (err === ABORTED) {
        state.stage = '发送前校验';
        spec = { status: 'blocked', code: 'cancelled', detail: '这次派发在任务发出之前被调用方中止，没有向 Gemini 发任何任务', nextStep: '任务没有发出，不用善后；需要的话重新发起' };
      } else {
        spec = { status: state.sent ? 'failed' : 'blocked', code: state.sent ? (classifyError(err) === 'timeout' ? 'timeout' : 'dispatch_failed') : classifyError(err), detail: protocolDetail(err) };
      }
    } finally {
      detach();
      if ((await close()) === 'stuck') state.cleanup = 'Gemini 的 ACP 进程在强制结束后仍没有退出，请在活动监视器里核对 agy 进程';
    }
    return build(spec.status, { code: spec.code, detail: spec.detail, nextStep: spec.nextStep, dispatched: spec.status !== 'blocked', taskSent: state.sent });
  }

  /** 只读核对某个会话在不在桌面侧列表里；没有桌面侧索引时 inDesktopList 为 null，并在 desktopIndex 里写明原因。 */
  async function status({ nativeSessionId = null } = {}) {
    const checkedAt = Date.now();
    if (typeof nativeSessionId !== 'string' || nativeSessionId === '') return { nativeSessionId: null, inDesktopList: null, desktopIndex: DESKTOP_INDEX_STATUS, checkedAt };
    if (!index) return { nativeSessionId, inDesktopList: null, desktopIndex: DESKTOP_INDEX_STATUS, checkedAt };
    let evidence = null;
    try { evidence = await index({ nativeSessionId, workspace: null }); } catch { evidence = null; }
    return { nativeSessionId, inDesktopList: evidence?.state === 'confirmed' ? true : evidence?.state === 'absent' ? false : null, desktopIndex: indexStatus(), checkedAt };
  }

  return { protocol: PROTOCOL, capabilities, dispatch, status };
}
