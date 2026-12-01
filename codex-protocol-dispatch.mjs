/**
 * Codex 原生线程适配器：走 Codex 命令行的 app-server（按行分隔的 JSON-RPC，标准输入输出）建线程、发任务。
 * 协议底座与 Gemini / ZCode 适配器共用 protocol-client.mjs；桌面侧列表确认走 desktop-index.mjs（只读 Codex 桌面端自己的会话目录）。
 *
 * 流程：initialize → initialized → （指定了模型就先按 model/list 核对）→ thread/start（非临时线程；只读任务 read-only 沙箱，
 * 可写任务 workspace-write 沙箱且只开放工作区；审批一律 never）→ client-required 下先在 Codex 桌面端的会话目录里按线程 ID 精确
 * 确认收录，确认了才发 turn/start → 等 turn/start 的应答（可能直接是终态，也可能 inProgress 之后由 turn/completed 通知给终态）
 * → 只返回状态、条目计数与最后一条回复的精简摘要。
 *
 * 可见性（client-required 的强保证：线程必须出现在 Codex 客户端的列表里）：
 *  - 唯一的证据是 Codex 桌面端自己的会话目录（~/.codex/sqlite/codex.db 的 local_thread_catalog，只读、按本次 ID 精确查、按桌面端
 *    自己的过滤规则判断）；app-server 的 thread/list 只证明 app-server 自己的存储，不当证据、也不去调它；
 *  - 目录里查不到这一条：conversation_not_persisted，发送前阻断（先短而有界地等索引同步）；目录不存在 / 结构不对 / 读不了：
 *    client_visibility_unconfirmed，连进程都不起；临时线程（ephemeral）不会进列表，不往下发；
 *  - board-visible：不等确认，如实报 unconfirmed。
 *
 * 任务说明只经协议（turn/start 的参数走标准输入），不进命令行；服务端标准错误 ignore；服务端反过来发的请求（审批、用户输入、
 * 动态工具）一律回「不支持」；item/* 通知里的消息正文、工具参数、命令输出收到即弃，结果里只有状态、计数与最后一条回复的
 * 精简摘要（截断，再经核心脱敏与任务说明核对）。
 *
 * 终止结果只认 TurnStatus 里的终态（completed / interrupted / failed）：拿不到终态按失败处理，不算完成，也不自动重发。
 * 超时 / 取消先发 turn/interrupt，再等 Codex 明确给这一轮的终态（turn/completed）——确认了才说「已停止」；协议子进程退出不证明
 * 后端任务停止了，没拿到终态（含进程退出）就如实说「可能还在跑」。turn/start 发出之后，只有 JSON-RPC 规定的「方法不存在」
 * （-32601）且没见到任何一轮开始才算没有执行（taskSent=false）；其它错误应答、等待超时、传输断开、进程退出这类说不清的情况
 * 一律按「可能已经发出」处理。进程收尾有界：关 stdin → SIGTERM → SIGKILL。
 * 被派发的会话的环境里带上 AGENT_BOARD_DISPATCHED / AGENT_BOARD_DISPATCH_DEPTH（深度 +1），统一核心据此拒绝再派发。
 *
 * 已核实的边界（2026-12-01，只读生成的 schema 与 README，codex-cli 0.171）：方法名、参数与应答形状以 schema 为准；turn/start 是
 * 立即返回 inProgress 还是等一轮跑完才应答，README 没写明，两种都处理。
 * 未验证（需要人工在真实 Codex 上验收）：app-server 建出来的线程会不会被桌面端收录进 local_thread_catalog（桌面端默认只列
 * cli / vscode 来源）——收录不了就一直是发送前阻断，这是安全的结果，不是成功。归档 / 父线程在 ~/.codex/state_5.sqlite 的 threads
 * 里按同一 ID 只读核对（desktop-index.mjs），查不了就阻断，不拿「刚建的线程不会被归档」当证据。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { BOARD_VISIBLE, composeError, createDispatchResult, desktopSourceFor } from './native-dispatch.mjs';
import { METHOD_NOT_FOUND, closeBounded, createJsonRpcClient, errno, errorName, markedEnv, watchExit, within } from './protocol-client.mjs';
import { CODEX_DESKTOP_SOURCE, createCodexDesktopIndex } from './desktop-index.mjs';

export const PROTOCOL = 'codex-app-server';
/** 适配器会用到 / 收到的 app-server 方法：诊断日志里只会出现这些名字，别的一律记「未知」。 */
export const CODEX_METHODS = Object.freeze([
  'initialize', 'initialized', 'model/list', 'thread/start', 'turn/start', 'turn/interrupt', 'turn/started', 'turn/completed', 'error',
  'thread/started', 'thread/status/changed', 'thread/closed', 'thread/archived', 'item/started', 'item/completed', 'item/agentMessage/delta',
]);
/** TurnStatus 里的终态；inProgress 不算。 */
export const TERMINAL_TURN_STATUS = Object.freeze(['completed', 'interrupted', 'failed']);
/** SandboxPolicy 的 type 闭集（只用来核对话线程用的沙箱对不对，不原样输出别的值）。 */
export const SANDBOX_TYPES = Object.freeze(['readOnly', 'workspaceWrite', 'externalSandbox', 'dangerFullAccess']);
/** CodexErrorInfo 的字符串枚举（闭集）：只认这些，别的（含对象形式）一律记「其它」。 */
export const ERROR_INFO = Object.freeze([
  'contextWindowExceeded', 'sessionBudgetExceeded', 'usageLimitExceeded', 'rateLimitExceeded', 'flexUnavailable', 'serverOverloaded', 'modelNotFound',
  'policyCapacityUnavailable', 'cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation', 'tooManyDenials', 'internalServerError', 'unauthorized',
  'badRequest', 'threadRollbackFailed', 'sandboxError', 'other', 'inferenceHookDenied',
]);
/** 这些 Codex 错误类别对应到看板的原因码（闭集映射）；其余一律 dispatch_failed。 */
const INFO_CODES = Object.freeze({ unauthorized: 'auth_unavailable', modelNotFound: 'model_unavailable' });
const INFO_DETAILS = Object.freeze({
  unauthorized: 'Codex 报告未登录或登录已失效',
  usageLimitExceeded: 'Codex 报告用量已达上限',
  rateLimitExceeded: 'Codex 报告被限流',
  modelNotFound: 'Codex 报告找不到指定的模型',
  contextWindowExceeded: 'Codex 报告上下文窗口已满',
  sessionBudgetExceeded: 'Codex 报告这一会话的预算已用完',
  sandboxError: 'Codex 报告沙箱出错',
  serverOverloaded: 'Codex 报告服务端过载',
  internalServerError: 'Codex 报告服务端内部错误',
  tooManyDenials: 'Codex 报告命令被拒绝的次数过多',
});
const APP_SERVER_ARGS = Object.freeze(['app-server']);
const PROBE_ARGS = Object.freeze(['app-server', '--help']);
const CLIENT_INFO = Object.freeze({ name: 'agent-board', version: '1' });
const PEER = 'Codex 的 app-server';
const PROBE_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 120_000;
/** 等这一轮跑完的上限：到了就发 turn/interrupt，按超时失败（不留一个没人看管的后台线程）。 */
const TURN_TIMEOUT_MS = 30 * 60_000;
/** 发出 turn/interrupt 之后，等 Codex 给这一轮终态的上限。 */
const INTERRUPT_CONFIRM_MS = 5_000;
const CLOSE_TIMEOUT_MS = 5_000;
const TERM_TIMEOUT_MS = 3_000;
const KILL_TIMEOUT_MS = 3_000;
const PROBE_MAX_BYTES = 1 << 20;
/** model/list 翻页上限（防止服务端一直给 cursor）。 */
const MODEL_PAGES = 10;
/** 精简摘要里最后一条回复的截断长度。 */
export const SUMMARY_CHARS = 400;
/** 服务端报的鉴权类错误：只用来归类，原文不进结果。 */
const AUTH_RE = /auth|log ?in|unauthenticated|unauthorized|credential|sign ?in/i;
const TIMEOUT_RE = /超过 \d+|timed? ?out|timeout/i;
/** 能放进说明文字里的 ID：单个令牌，没有空白与控制字符。 */
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
/** 一个到点变成 { type: 'timeout' } 的软超时：别的结果先到就 cancel() 掉，不留定时器拖住进程。 */
const timerOf = (ms) => {
  let timer;
  const promise = new Promise((resolve) => { timer = setTimeout(() => resolve({ type: 'timeout' }), Math.max(0, ms)); });
  return { promise, cancel: () => clearTimeout(timer) };
};
const READ_ONLY_DETAIL = '只读任务要求线程跑在只读沙箱里';
const READ_ONLY_NEXT = '把任务明确标成 access: write（授权写入）后重试，或改由主 Agent 自己以只读方式完成';
/** ThreadItem.type → 计数的说法；别的一律记「其它条目」。 */
const ITEM_LABELS = Object.freeze({
  agentMessage: '条回复', commandExecution: '次命令执行', fileChange: '次文件改动', mcpToolCall: '次 MCP 工具调用', dynamicToolCall: '次工具调用',
  webSearch: '次网络搜索', imageView: '次图片查看', imageGeneration: '次图片生成', contextCompaction: '次上下文压缩',
});
/** 调用方在发送之前中止：内部哨兵，不会出现在任何结果里。 */
const ABORTED = Symbol('aborted');

const note = (text) => process.stderr.write(`[codex-dispatch] ${text}\n`);
const rpcCode = (err) => (Number.isInteger(err?.code) ? String(err.code) : '未知');
const humanMs = (ms) => {
  if (ms >= 60_000) return `${ms % 60_000 === 0 ? ms / 60_000 : (ms / 60_000).toFixed(1)} 分钟`;
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
};
/** turn 的状态是不是终态：是就原样给出，否则 null。 */
const terminalStatus = (turn) => (TERMINAL_TURN_STATUS.includes(turn?.status) ? turn.status : null);
/** 沙箱类型的闭集说法。 */
const sandboxLabel = (policy) => (SANDBOX_TYPES.includes(policy?.type) ? policy.type : '未知');
/** CodexErrorInfo：字符串且在闭集里才采用，否则 'other'。 */
const errorInfo = (error) => (typeof error?.codexErrorInfo === 'string' && ERROR_INFO.includes(error.codexErrorInfo) ? error.codexErrorInfo : 'other');

/** 把一轮的结果压成给用户看的精简摘要：各类条目的计数 + 最后一条回复的开头（空白折叠、截断）。不输出工具参数、命令输出、推理。 */
export function summarizeTurn(turn) {
  const items = Array.isArray(turn?.items) ? turn.items.filter((item) => item && typeof item === 'object') : [];
  const counts = new Map();
  let lastMessage = null;
  for (const item of items) {
    const type = typeof item.type === 'string' && Object.hasOwn(ITEM_LABELS, item.type) ? item.type : 'other';
    counts.set(type, (counts.get(type) ?? 0) + 1);
    if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim() !== '') lastMessage = item.text;
  }
  // 顺序固定按 ITEM_LABELS（回复在最前），不随条目到达顺序变
  const parts = Object.keys(ITEM_LABELS).filter((type) => counts.has(type)).map((type) => `${counts.get(type)} ${ITEM_LABELS[type]}`);
  if (counts.has('other')) parts.push(`${counts.get('other')} 个其它条目`);
  let summary = parts.length ? `这一轮：${parts.join('、')}` : '这一轮没有产生任何条目';
  if (lastMessage) {
    const flat = lastMessage.replace(/\s+/g, ' ').trim();
    summary += `。最后一条回复（${flat.length > SUMMARY_CHARS ? `截断至 ${SUMMARY_CHARS} 字` : '全文'}）：${flat.slice(0, SUMMARY_CHARS)}${flat.length > SUMMARY_CHARS ? '…' : ''}`;
  }
  return summary;
}

/** 把协议层的错误归到原因码：超时 / 方法不存在（协议变了）/ 鉴权 / 其它。只看类别，原文不外传。 */
export function classifyError(err) {
  const message = typeof err?.message === 'string' ? err.message : '';
  if (err?.timedOut === true || TIMEOUT_RE.test(message)) return 'timeout';
  if (err?.code === METHOD_NOT_FOUND) return 'protocol_unsupported';
  if (AUTH_RE.test(message)) return 'auth_unavailable';
  return 'dispatch_failed';
}

/** 协议错误的说法：只有我们自己的方法名、错误码与归类结论，不带服务端的报错原文。noun 是「这一步」/「这一轮」。 */
function protocolDetail(err, noun = '这一步') {
  const code = rpcCode(err);
  const category = classifyError(err);
  if (err?.transport === 'exit') return `${PEER}的进程在完成${noun}之前退出了`;
  if (err?.transport) return `与${PEER}的连接断了（${err.transport === 'stdin' ? '标准输入写不进去' : err.transport === 'spawn' ? '进程起不来' : '进程已关闭'}）`;
  if (category === 'timeout') return `等待 ${err?.method ?? 'Codex'} 的响应超过了上限`;
  if (err?.code === METHOD_NOT_FOUND) return `${PEER}不支持 ${err?.method ?? '这个方法'}（错误码 ${code}）`;
  if (category === 'auth_unavailable') return `Codex 要求先登录：app-server 返回错误码 ${code}`;
  return `Codex 没有完成${noun}：app-server 返回了错误，错误码 ${code}`;
}

/**
 * 最小 app-server 客户端：protocol-client.mjs 的 JSON-RPC 客户端配上 app-server 的方法名。服务端反过来发的请求交给 onRequest
 * （适配器一律回「不支持」）；通知交给 onNotification；onDiagnostic 只收预定义的类别与已知方法名。
 */
export function createCodexClient(child, { onNotification = () => {}, onRequest = null, onDiagnostic = null, defaultTimeoutMs = CALL_TIMEOUT_MS } = {}) {
  return createJsonRpcClient(child, { onNotification, onRequest, onDiagnostic, knownMethods: CODEX_METHODS, peerName: PEER, defaultTimeoutMs });
}

/**
 * Codex 适配器。
 * @param {object} options
 * @param {string|null} [options.codex] Codex 命令行的路径（由 locate.mjs 的 codexCli 给出）；找不到时传 null
 * @param {Function} [options.spawnImpl] 起进程的方式（测试注入）
 * @param {object} [options.env] 传给子进程的环境变量（默认 process.env）；CODEX_DISPATCH_DEBUG=1 时把协议层诊断（只有预定义类别与已知方法名）写到 log
 * @param {string} [options.platform] 平台（测试注入）
 * @param {Function} [options.probeProtocol] 协议探测（测试注入）：返回 true（app-server 在）或 { ok: false, detail }
 * @param {Function} [options.log] 日志输出（默认写到标准错误）
 * @param {object} [options.desktopIndex] Codex 桌面端会话目录的只读查询（createCodexDesktopIndex 的返回值；缺省按真实 HOME 建一个）。
 *   只能是 desktop-index.mjs 的受控类型：这里核对它的 source，不是就报错——没有任何「注入一个假确认」的旁路
 * @param {object} [options.indexOptions] 传给 createCodexDesktopIndex 的选项（home / loadSqlite / 轮询次数与间隔，测试注入假 HOME 用）
 * 其余选项是各处等待的上限（毫秒），测试里压短。
 */
export function createCodexAdapter({
  codex = null, spawnImpl = spawn, env = process.env, platform = process.platform, probeProtocol = null, log = note,
  desktopIndex = null, indexOptions = null,
  callTimeoutMs = CALL_TIMEOUT_MS, turnTimeoutMs = TURN_TIMEOUT_MS, interruptConfirmMs = INTERRUPT_CONFIRM_MS,
  closeTimeoutMs = CLOSE_TIMEOUT_MS, termTimeoutMs = TERM_TIMEOUT_MS, killTimeoutMs = KILL_TIMEOUT_MS,
} = {}) {
  const codexPath = typeof codex === 'string' && codex.trim() !== '' ? codex.trim() : null;
  const debug = env?.CODEX_DISPATCH_DEBUG === '1';
  const onDiagnostic = debug ? (category, label) => { try { log(`${category}${label ? ` ${label}` : ''}`); } catch { /* 日志出错不影响协议 */ } } : null;
  const index = desktopIndex ?? createCodexDesktopIndex({ ...(indexOptions ?? {}) });
  if (!index || typeof index !== 'object' || index.source !== CODEX_DESKTOP_SOURCE || desktopSourceFor('codex') !== index.source || typeof index.confirm !== 'function' || typeof index.available !== 'function') {
    throw new TypeError('Codex 适配器需要 desktop-index.mjs 的 Codex 桌面端会话目录（createCodexDesktopIndex）');
  }

  /** 跑一次 `codex app-server --help`：输出里提到 app server 且退出码为 0 才算这一版带 app-server；输出只用来匹配，不外传。 */
  function runCollect(args, timeoutMs) {
    return new Promise((resolve) => {
      let child;
      try { child = spawnImpl(codexPath, args, { stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch (err) { resolve({ ok: false, detail: `codex app-server --help 起不来（${errno(err)}）` }); return; }
      let out = '';
      let settled = false;
      let timer;
      const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } finish({ ok: false, detail: `codex app-server --help 超过 ${Math.round(timeoutMs / 1000)} 秒没有结束` }); }, timeoutMs);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { if (out.length < PROBE_MAX_BYTES) out += chunk; });
      child.on('error', (err) => finish({ ok: false, detail: `codex app-server --help 起不来（${errno(err)}）` }));
      child.on('exit', (code) => {
        if (code === 0 && /app[- ]server/i.test(out)) { finish(true); return; }
        finish({ ok: false, detail: `codex app-server --help 的退出码是 ${Number.isInteger(code) ? code : '未知'}，输出里没有看到 app-server 的说明（这一版可能不带 app-server）` });
      });
    });
  }
  const defaultProbe = () => runCollect(PROBE_ARGS, PROBE_TIMEOUT_MS);

  /** 不起进程的静态检查：命令行在不在、能不能执行。 */
  function staticCheck() {
    if (!codexPath) return { ok: false, detail: '没有定位到 Codex 的命令行（codex）' };
    let stat;
    try { stat = fs.statSync(codexPath); } catch { return { ok: false, detail: `找不到 Codex 的命令行：${codexPath}` }; }
    if (!stat.isFile()) return { ok: false, detail: `Codex 的命令行不是可执行文件：${codexPath}` };
    try { fs.accessSync(codexPath, fs.constants.X_OK); } catch { return { ok: false, detail: `Codex 的命令行没有执行权限：${codexPath}` }; }
    return { ok: true };
  }

  async function capabilities() {
    const check = staticCheck();
    if (!check.ok) return { available: false, errorCode: 'cli_missing', errorStage: '能力探测', detail: check.detail, nextStep: null };
    let probe;
    try { probe = await (probeProtocol ?? defaultProbe)(); }
    catch (err) { probe = { ok: false, detail: `codex app-server --help 没有跑完（${errorName(err)}）` }; }
    if (probe !== true) {
      return { available: false, errorCode: 'protocol_unsupported', errorStage: '能力探测', detail: typeof probe?.detail === 'string' ? probe.detail : 'codex 没有 app-server 子命令（这一版不带 app-server）', nextStep: null };
    }
    let clientRequired;
    try { clientRequired = await index.available(); } catch { clientRequired = { supported: false, reason: 'database_unreadable', detail: 'Codex：读不了桌面端的会话目录', nextStep: null }; }
    return { available: true, protocol: PROTOCOL, sessionKind: 'thread', probe: true, clientRequired };
  }

  async function dispatch(request, { onProgress = null, signal = null } = {}) {
    const target = request.targetAgent;
    const readOnly = request.access !== 'write';
    // 失败即安全：只有明确写了 board-visible 才不等桌面侧确认；缺省或其它值都按 client-required 对待
    const needDesktopList = request.visibility !== BOARD_VISIBLE;
    /** 线程相关的状态：线程 ID 一旦拿到就留在每一条结果里，方便人工到客户端核对。 */
    const state = { sessionId: null, turnId: null, clientVisibility: null, visibilitySource: null, sent: false, stage: '能力探测', cleanup: null };
    const base = { dispatchId: request.dispatchId, targetAgent: target, workspace: request.workspace, protocol: PROTOCOL, model: request.model ?? null, effort: request.effort ?? null };
    /** 结果永远绑定这一次派发：身份信息取自请求，收尾说明拼在细节后面。 */
    const build = (status, { code = null, detail = null, nextStep = null, dispatched, taskSent, final = true } = {}) => {
      const notes = detail && state.cleanup ? `${detail}（另外：${state.cleanup}）` : detail ?? state.cleanup ?? null;
      return createDispatchResult({
        ...base, status, dispatched, taskSent,
        nativeSessionId: state.sessionId, nativeSessionKind: state.sessionId ? 'thread' : null, nativeTurnId: state.turnId,
        clientVisibility: state.clientVisibility, visibilitySource: state.visibilitySource,
        ...(final ? { finishedAt: Date.now() } : {}),
        ...(code ? composeError(target, state.stage, code, { detail: notes, nextStep }) : notes ? { detail: notes } : {}),
      });
    };
    const progress = (status) => { if (onProgress) { try { onProgress(build(status, { dispatched: true, taskSent: state.sent, final: false })); } catch { /* 进度回调出错不影响派发 */ } } };
    const stop = (status, code, { detail = null, nextStep = null } = {}) => ({ status, code, detail, nextStep });
    const checkStep = () => `打开 Codex 客户端查看线程 ${state.sessionId ?? '（没有拿到 ID）'} 是否还在跑，需要的话在里面续跑或手动停止`;
    const ABSENT_NEXT = '可在 Codex 客户端里手动新建线程后重试；或明确改用看板可见模式（任务会发出，但不保证线程进客户端列表）';
    const UNCONFIRMED_NEXT = '打开 Codex 客户端确认线程是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替';

    const check = staticCheck();
    if (!check.ok) return build('blocked', { code: 'cli_missing', detail: check.detail, dispatched: false, taskSent: false });
    let desktopAvailable = null;
    if (needDesktopList) {
      // client-required：桌面端的会话目录不可用（库不在 / 结构不对 / 读不了）就阻断——不建线程、不起进程
      try { desktopAvailable = await index.available(); } catch { desktopAvailable = { supported: false, detail: 'Codex：读不了桌面端的会话目录', nextStep: null }; }
      if (desktopAvailable?.supported !== true) {
        state.stage = '发送前校验';
        return build('blocked', { code: 'client_visibility_unconfirmed', detail: desktopAvailable?.detail ?? 'Codex：无法确认桌面端的会话目录', nextStep: desktopAvailable?.nextStep ?? null, dispatched: false, taskSent: false });
      }
    }
    if (signal?.aborted) {
      state.stage = '发送前校验';
      return build('blocked', { code: 'cancelled', detail: '这次派发在任务发出之前被调用方中止，没有向 Codex 发任何任务', nextStep: '任务没有发出，不用善后；需要的话重新发起', dispatched: false, taskSent: false });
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

    let child;
    try { child = spawnImpl(codexPath, APP_SERVER_ARGS, { cwd: request.workspace, env: markedEnv(env, request.primaryAgent), stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch (err) {
      detach();
      state.stage = '启动协议进程';
      return build('blocked', { code: 'cli_missing', detail: `无法启动 ${PEER} 进程：${errno(err)}`, dispatched: false, taskSent: false });
    }
    const watched = watchExit(child);
    const exitText = watched.exitText;

    // 终态：turn/completed 通知按线程缓存最新的一轮；error 通知（willRetry=false）记为这一轮的失败。登记等待之前先看当前状态：
    // 通知可能早于上一步请求的应答到达，晚登记就永远等不到它
    const terminal = new Map();
    const failures = new Map();
    const running = new Map();
    const waiters = new Set();
    const wake = () => { for (const resolve of [...waiters]) resolve(); };
    const client = createCodexClient(child, {
      onDiagnostic,
      // 服务端反过来发的请求（审批、用户输入、动态工具、刷新令牌）一律不接：回「不支持」
      onRequest: () => null,
      onNotification: (message) => {
        const params = message.params;
        const threadId = typeof params?.threadId === 'string' ? params.threadId : null;
        if (!threadId) return;
        if (message.method === 'turn/completed') {
          const turn = params.turn;
          if (turn && typeof turn === 'object' && typeof turn.id === 'string') { terminal.set(threadId, turn); running.set(threadId, turn.id); wake(); }
        } else if (message.method === 'turn/started') {
          if (params.turn && typeof params.turn.id === 'string') running.set(threadId, params.turn.id);
        } else if (message.method === 'error' && params.willRetry === false) {
          failures.set(threadId, { turnId: typeof params.turnId === 'string' ? params.turnId : null, info: errorInfo(params.error) }); wake();
        }
      },
    });
    const pick = (threadId, turnId) => {
      const failure = failures.get(threadId);
      if (failure && (!turnId || !failure.turnId || failure.turnId === turnId)) return { type: 'error', info: failure.info };
      const done = terminal.get(threadId);
      if (terminalStatus(done) && (!turnId || done.id === turnId)) return { type: 'turn', turn: done };
      return null;
    };
    /**
     * 等这一轮的终态（turn/completed、error 通知或进程退出），最多 ms 毫秒；到点返回 null。
     * 进程退出时把等终态的 Promise 也结束掉：否则 within 的定时器会一直挂着（最长一轮的超时），拖住进程不退出。
     */
    const waitTerminal = (threadId, turnId, ms) => {
      const hit = pick(threadId, turnId);
      if (hit) return Promise.resolve(hit);
      let waiter;
      let settle;
      const exit = { type: 'exit' };
      const reply = new Promise((resolve) => {
        settle = resolve;
        waiter = () => { const found = pick(threadId, turnId); if (found) { waiters.delete(waiter); settle(found); } };
        waiters.add(waiter);
      });
      const exited = watched.exitSeen.then(() => { waiters.delete(waiter); settle(exit); return exit; });
      return Promise.race([within(reply, ms).finally(() => waiters.delete(waiter)), exited]);
    };

    // 进程收尾有界：关 stdin → SIGTERM → SIGKILL；仍不退就如实说，不无限等
    let closing = null;
    const close = () => {
      if (!closing) closing = closeBounded(child, watched, { closeTimeoutMs, termTimeoutMs, killTimeoutMs });
      return closing;
    };

    /** 指定模型在不在 model/list 里（翻页有界）。返回 true / false / null（这一版没有 model/list，交给后面核对线程实际的模型）。 */
    async function modelListed(model) {
      const ids = new Set();
      const visited = new Set();
      let cursor = null;
      for (let page = 0; page < MODEL_PAGES; page += 1) {
        let listed;
        try { listed = await client.call('model/list', cursor ? { cursor } : {}, callTimeoutMs); }
        catch (err) { if (err?.code === METHOD_NOT_FOUND) return null; throw err; }
        for (const item of Array.isArray(listed?.data) ? listed.data : []) if (typeof item?.id === 'string') ids.add(item.id);
        cursor = typeof listed?.nextCursor === 'string' && listed.nextCursor !== '' ? listed.nextCursor : null;
        if (!cursor || visited.has(cursor)) break;
        visited.add(cursor);
      }
      return ids.has(model);
    }

    /** 一轮的终态 → 结果说明。只认 completed / interrupted / failed；拿不到终态按失败处理，不算完成。 */
    const finishTurn = (turn) => {
      const status = terminalStatus(turn);
      const info = errorInfo(turn?.error);
      if (status === 'completed') return { status: 'completed', detail: summarizeTurn(turn) };
      if (status === 'interrupted') return stop('failed', 'cancelled', { detail: '这一轮在 Codex 里被中断，任务没有跑完', nextStep: checkStep() });
      if (status === 'failed') return stop('failed', INFO_CODES[info] ?? 'dispatch_failed', { detail: `${INFO_DETAILS[info] ?? 'Codex 报告这一轮失败'}，任务没有跑完`, nextStep: checkStep() });
      return stop('failed', 'dispatch_failed', { detail: '任务已发出，但 Codex 没有给出这一轮的终态（completed / interrupted / failed），拿不到明确的终止结果', nextStep: checkStep() });
    };

    /**
     * 超时 / 取消之后：先发 turn/interrupt，再有界等 Codex 明确给这一轮的终态——只有明确的终态才算「已停止 / 已结束」；
     * 协议子进程退出不证明后端任务（以及它已经触发的工具调用）停止了，一律如实说「可能还在跑」。返回给用户看的说明（不含服务端原文）。
     */
    async function interruptAndConfirm(threadId) {
      if (!state.turnId) return '拿不到这一轮的 ID，无法发中断：这一轮可能还在跑';
      client.call('turn/interrupt', { threadId, turnId: state.turnId }, interruptConfirmMs).catch(() => {});
      const settled = await waitTerminal(threadId, state.turnId, interruptConfirmMs);
      const stopped = settled?.type === 'turn' ? `Codex 给出了这一轮的终态（${terminalStatus(settled.turn) ?? '未知状态'}）` : null;
      return stopped ? `已发出中断请求，${stopped}`
        : settled?.type === 'exit'
          ? `已发出中断请求，但 app-server 进程随即退出了（${exitText()}）：进程退出不证明这一轮已经停止，它可能还在跑，请到 Codex 客户端核对`
          : `已发出中断请求，但 Codex 在 ${humanMs(interruptConfirmMs)}内没有给出这一轮的终态，它可能还在跑`;
    }
    const exitDetail = () => `${PEER}进程在任务完成前退出了（${exitText()}）：进程退出不证明这一轮已经停止，任务可能还在跑，请到 Codex 客户端核对`;

    async function run() {
      state.stage = '能力探测';
      const init = await wait(client.call('initialize', { clientInfo: CLIENT_INFO, capabilities: {} }, callTimeoutMs));
      if (!init || typeof init !== 'object' || typeof init.codexHome !== 'string') {
        // 只说缺了什么：响应里的别的内容不进说明
        return stop('blocked', 'protocol_unsupported', { detail: 'initialize 没有返回 app-server 的基本信息（codexHome），不往下建线程' });
      }
      client.notify('initialized', {});

      if (request.model) {
        state.stage = '设置模型';
        let listed;
        try { listed = await wait(modelListed(request.model)); }
        catch (err) {
          return stop('blocked', classifyError(err) === 'auth_unavailable' ? 'auth_unavailable' : 'protocol_unsupported', { detail: protocolDetail(err, '模型核对') });
        }
        if (listed === false) {
          return stop('blocked', 'model_unavailable', { detail: `Codex 的可用模型列表（model/list）里没有 ${request.model}`, nextStep: '在看板「记忆配置 → 3. 模型与分工」里换一个 Codex 可用的模型，或把模型留空用 Codex 的默认模型' });
        }
      }

      state.stage = '建立会话';
      let started;
      try {
        started = await wait(client.call('thread/start', {
          cwd: request.workspace, ...(request.model ? { model: request.model } : {}),
          sandbox: readOnly ? 'read-only' : 'workspace-write', approvalPolicy: 'never', ephemeral: false,
        }, callTimeoutMs));
      } catch (err) {
        return stop('blocked', classifyError(err), { detail: protocolDetail(err, '建立线程') });
      }
      const thread = started?.thread;
      const threadId = typeof thread?.id === 'string' ? thread.id.trim() : '';
      if (!SAFE_SESSION.test(threadId)) return stop('blocked', 'protocol_unsupported', { detail: 'thread/start 没有返回线程 ID' });
      if (thread.ephemeral === true) return stop('blocked', 'protocol_unsupported', { detail: 'thread/start 返回的是临时线程（ephemeral），临时线程不会进 Codex 桌面端的列表：不发任务' });
      if (request.model && typeof started.model === 'string' && started.model !== request.model) {
        return stop('blocked', 'model_unavailable', { detail: 'Codex 没有按指定的模型建线程（实际模型与指定的不一致），任务没有发出', nextStep: '换一个 Codex 可用的模型后重试，或把模型留空用 Codex 的默认模型' });
      }
      state.sessionId = threadId;
      state.clientVisibility = 'unconfirmed';

      state.stage = '设置执行模式';
      const expected = readOnly ? 'readOnly' : 'workspaceWrite';
      if (sandboxLabel(started.sandbox) !== expected) {
        // 只读任务：线程不是跑在只读沙箱里就不发任务——不退而求其次
        return stop('blocked', 'protocol_unsupported', {
          detail: readOnly ? `${READ_ONLY_DETAIL}，但 Codex 建的线程用的是「${sandboxLabel(started.sandbox)}」沙箱` : `可写任务要求线程跑在 workspace-write 沙箱里，但 Codex 建的线程用的是「${sandboxLabel(started.sandbox)}」沙箱`,
          nextStep: readOnly ? READ_ONLY_NEXT : null,
        });
      }

      state.stage = '发送前校验';
      if (needDesktopList) {
        // 唯一的证据：Codex 桌面端自己的会话目录。查不到 = 没进列表，发送前阻断；查不了 = 不能下结论，同样阻断
        const found = await wait(index.confirm(threadId, { workspace: request.workspace, signal }));
        if (found?.state === 'confirmed') {
          state.clientVisibility = 'confirmed';
          state.visibilitySource = CODEX_DESKTOP_SOURCE;
        } else if (found?.state === 'absent') {
          return stop('blocked', 'conversation_not_persisted', { detail: `线程 ${threadId} 没有进入 Codex 桌面端的会话列表（${found.detail}），按 client-required 规则任务没有发出`, nextStep: ABSENT_NEXT });
        } else {
          return stop('blocked', 'client_visibility_unconfirmed', { detail: `线程 ${threadId}：${found?.detail ?? '无法确认它是否出现在 Codex 客户端的列表里'}，按 client-required 规则任务没有发出`, nextStep: UNCONFIRMED_NEXT });
        }
      }
      progress('created');
      // 最后一次取消检查：这之后任务就算发出去了（at-most-once：取消要么在发送前拦下，要么发送后发 turn/interrupt）
      if (signal?.aborted) throw ABORTED;
      state.sent = true;
      state.stage = '等待结果';
      const deadline = Date.now() + turnTimeoutMs;

      // 任务说明只走协议（stdin）。硬上限比软超时 + 中断确认窗口长，保证「超时后等终态」等的是真实的回应
      const turnReply = client.call('turn/start', {
        threadId, input: [{ type: 'text', text: request.prompt }],
        sandboxPolicy: readOnly ? { type: 'readOnly', networkAccess: false } : { type: 'workspaceWrite', writableRoots: [request.workspace], networkAccess: false },
        approvalPolicy: 'never', ...(request.effort ? { effort: request.effort } : {}), ...(request.model ? { model: request.model } : {}),
      }, turnTimeoutMs + interruptConfirmMs + 5_000).then((result) => ({ type: 'result', result }), (error) => ({ type: 'error', error }));
      progress('running');
      const abortOutcome = abortPromise ? abortPromise.catch(() => ({ type: 'abort' })) : null;
      const exitOutcome = watched.exitSeen.then(() => ({ type: 'exit' }));
      // 超时 / 取消：先发 turn/interrupt，再等 Codex 明确给这一轮的终态
      const interrupted = async (kind) => {
        state.turnId ||= running.get(threadId) ?? null;
        const note = await interruptAndConfirm(threadId);
        return stop('failed', kind === 'timeout' ? 'timeout' : 'cancelled', {
          detail: kind === 'timeout' ? `等待这一轮结束超过了 ${humanMs(turnTimeoutMs)}：${note}` : note, nextStep: checkStep(),
        });
      };
      const softTimeout = timerOf(turnTimeoutMs);
      const outcome = await Promise.race([turnReply, softTimeout.promise, exitOutcome, ...(abortOutcome ? [abortOutcome] : [])]);
      softTimeout.cancel();

      if (outcome.type === 'timeout' || outcome.type === 'abort') return await interrupted(outcome.type);
      if (outcome.type === 'exit') return stop('failed', 'dispatch_failed', { detail: exitDetail(), nextStep: checkStep() });
      if (outcome.type === 'error') {
        const err = outcome.error;
        if (err?.transport === 'exit') return stop('failed', 'dispatch_failed', { detail: exitDetail(), nextStep: checkStep() });
        // turn/start 已经发出去了。错误应答不证明任务没有执行：服务端可能已经执行了部分操作（甚至开始跑）才返回内部错误，
        // 所以除了有文档保证「方法没被调用」的拒绝码之外，一律按「可能已经发出」处理，不建议直接重发。
        // 唯一的例外：JSON-RPC 2.0 规定的 -32601「Method not found」——协议文档明确这一方法不存在 / 不可用，再加上没见到任何一轮开始的通知。
        const notStarted = !running.has(threadId) && !terminal.has(threadId);
        if (err?.transport == null && err?.timedOut !== true && err?.code === METHOD_NOT_FOUND && notStarted) {
          state.sent = false;
          return stop('blocked', 'protocol_unsupported', { detail: `Codex 的 app-server 没有 turn/start 这个方法（-32601），任务没有执行` });
        }
        if (err?.transport == null && err?.timedOut !== true) {
          return stop('failed', 'dispatch_failed', {
            detail: `turn/start 返回了错误应答（错误码 ${rpcCode(err)}）${notStarted ? '，而且没有见到这一轮开始的任何通知' : ''}：服务端可能在返回错误前已经执行了部分操作，说不清任务有没有发出`,
            nextStep: checkStep(),
          });
        }
        return stop('failed', classifyError(err) === 'timeout' ? 'timeout' : 'dispatch_failed', { detail: protocolDetail(err, '这一轮'), nextStep: checkStep() });
      }
      const turn = outcome.result?.turn;
      state.turnId = typeof turn?.id === 'string' ? turn.id : running.get(threadId) ?? null;
      // turn/start 的应答可能已经是终态，也可能 inProgress（终态由 turn/completed 通知给）；没有 ID 也等到软超时为止
      if (!terminalStatus(turn) || !state.turnId) {
        const remaining = Math.max(0, deadline - Date.now());
        const softTimeout2 = timerOf(remaining);
        const done = await Promise.race([waitTerminal(threadId, state.turnId, remaining + interruptConfirmMs + 5_000), softTimeout2.promise, ...(abortOutcome ? [abortOutcome] : [])]);
        softTimeout2.cancel();
        if (!done || done.type === 'timeout' || done.type === 'abort') return await interrupted(done?.type ?? 'timeout');
        if (done?.type === 'exit') return stop('failed', 'dispatch_failed', { detail: exitDetail(), nextStep: checkStep() });
        if (done?.type === 'error') return stop('failed', INFO_CODES[done.info] ?? 'dispatch_failed', { detail: `${INFO_DETAILS[done.info] ?? 'Codex 报告这一轮失败'}，任务没有跑完`, nextStep: checkStep() });
        if (done?.type !== 'turn') return stop('failed', 'dispatch_failed', { detail: '任务已发出，但 Codex 没有给出这一轮的终态（completed / interrupted / failed），拿不到明确的终止结果', nextStep: checkStep() });
        return finishTurn(done.turn);
      }
      return finishTurn(turn);
    }

    let spec;
    try {
      spec = await run();
    } catch (err) {
      if (err === ABORTED) {
        state.stage = '发送前校验';
        spec = { status: 'blocked', code: 'cancelled', detail: '这次派发在任务发出之前被调用方中止，没有向 Codex 发任何任务', nextStep: '任务没有发出，不用善后；需要的话重新发起' };
      } else {
        const category = classifyError(err);
        spec = { status: state.sent ? 'failed' : 'blocked', code: category, detail: protocolDetail(err, state.sent ? '这一轮' : undefined) };
      }
    } finally {
      detach();
      if ((await close()) === 'stuck') state.cleanup = 'Codex 的 app-server 进程在强制结束后仍没有退出，请在活动监视器里核对 codex 进程';
    }
    return build(spec.status, { code: spec.code, detail: spec.detail, nextStep: spec.nextStep, dispatched: spec.status !== 'blocked', taskSent: state.sent });
  }

  /** 只读核对某个线程在不在 Codex 桌面端的列表里（可选同时要求工作区一致）。 */
  async function status({ nativeSessionId = null, workspace = null } = {}) {
    const checkedAt = Date.now();
    const id = typeof nativeSessionId === 'string' && nativeSessionId.trim() !== '' ? nativeSessionId.trim() : null;
    let available;
    try { available = await index.available(); } catch { available = { supported: false, reason: 'database_unreadable', detail: 'Codex：读不了桌面端的会话目录' }; }
    if (!id || available.supported !== true) return { nativeSessionId: id, inDesktopList: null, desktopIndex: available, checkedAt };
    const found = await index.lookup(id, { workspace });
    return { nativeSessionId: id, inDesktopList: found.state === 'confirmed' ? true : found.state === 'absent' ? false : null, desktopIndex: { ...available, ...found }, checkedAt };
  }

  return { protocol: PROTOCOL, capabilities, dispatch, status };
}
