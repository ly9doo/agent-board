/**
 * ZCode 原生会话适配器：走 ZCode 桌面端自带的 app-server 协议（`node zcode.cjs app-server --stdio`，按行分隔的 JSON），
 * 把一次统一派发请求变成 ZCode 的原生会话（session），并返回统一的派发结果（native-dispatch.mjs 的结果契约）。
 *
 * 流程与硬规则（与 Codex 适配器同构，见 codex-protocol-dispatch.mjs）：
 *  1. 缺省 client-required：建好会话之后、发任务之前，必须在 ZCode 桌面端自己的任务索引（~/.zcode/v2/tasks-index.sqlite 的 tasks，
 *     由 desktop-index.mjs 只读查询）里按会话 ID 确认收录。查不到 = 没进列表，查不了 = 不能下结论，两种情况都在发送前阻断，
 *     session/send 一次都不发；只有明确收录了才发，且结果带受控的 visibilitySource（zcode-desktop-index）。
 *     注意：外部独立起的 app-server 与桌面端不是同一个进程。只读核查里，由它建出来的会话在桌面索引里计数为 0——
 *     这条路径在真机上能不能确认收录尚未验证；确认不了就是阻断（安全结果），不是成功，也不改走普通命令行。
 *  2. 只读任务（缺省）用 plan 模式；只有请求明确 access: 'write' 才用 yolo 模式（协议派发里没有交互式权限客户端，
 *     build 档会被写确认拦住）。新建与续跑的会话都必须明确回报恰好是这个模式：缺模式、或续跑的会话自己是别的模式，都不发任务。
 *  3. 模型只认请求里给的（由入口按分工路由解析，这里不读用户的 provider 配置）：在 ZCode 报告的可选模型里精确匹配，
 *     不跨提供方猜；找不到就在建会话之后、发送之前阻断。推理强度对不上档位时用这个模型的默认档位（ZCode 要求必须带档位）。
 *  4. 任务说明只走协议（stdin），绝不进命令行；服务端反过来发的请求（运行偏好、权限确认、凭据加密）一律回「不支持」；
 *     标准错误 ignore；协议报错原文、事件里的别的内容都不进结果，只留状态、会话 ID 与最后一条回复的开头。
 *  5. 只认本次会话、且在 session/send 发出之后到达的事件（sessionId 精确相等；subscribe 回放的旧终态、别的会话的事件、
 *     缺 ID 的事件都不算这一轮的）。发送之前每次等待后都能被中止；发送之后取消 / 超时 / 发送结果不明都先真实发 session/stop，
 *     再只认明确的终态——确认了才说停了；协议子进程退出不证明后端任务停止了，没确认如实说可能还在跑。未知发送状态不自动重试：
 *     同一任务至多执行一次。
 *  6. 进程收尾有界：session/close → 关 stdin → SIGTERM → SIGKILL；仍不退就在结果里如实说。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { BOARD_VISIBLE, composeError, createDispatchResult, desktopSourceFor } from './native-dispatch.mjs';
import { closeBounded, createJsonRpcClient, errno, markedEnv, watchExit, within } from './protocol-client.mjs';
import { ZCODE_DESKTOP_SOURCE, createZcodeDesktopIndex } from './desktop-index.mjs';

export const PROTOCOL = 'zcode-app-server';
/** app-server 的方法名闭集：只用于诊断日志里原样写出方法名，别的一律记「未知」。 */
export const ZCODE_METHODS = Object.freeze([
  'session/create', 'session/resume', 'session/setModel', 'session/subscribe', 'session/send', 'session/stop', 'session/close', 'session/event',
]);
/** 统一派发用得到的会话模式：plan = 只读；yolo = 可写（无确认）。 */
export const MODES = Object.freeze(['plan', 'yolo']);
/** 说明里允许原样写出的模式名：MODES 加上协议里另一个已知档位 build（带写确认，协议派发用不了，但续跑的会话可能是它）。 */
const MODE_NAMES = Object.freeze([...MODES, 'build']);
/** ZCode 在发送前拒绝任务时用的错误码（已有任务在跑、会话需要恢复等）：这时什么都没执行。 */
export const REJECTED_BEFORE_RUN = Object.freeze([-32010, -32031]);
/** 结果里最后一条回复最多带多少字。 */
export const SUMMARY_CHARS = 400;
/** 这一轮的三类终态（session/event 通知里 payload.type）。 */
export const TURN_OUTCOMES = Object.freeze(['turn.completed', 'turn.failed', 'session.closed']);

const APP_SERVER_ARGS = Object.freeze(['app-server', '--stdio']);
const CALL_TIMEOUT_MS = 120_000;
const TURN_TIMEOUT_MS = 30 * 60_000;
const INTERRUPT_CONFIRM_MS = 5_000;
const CLOSE_TIMEOUT_MS = 5_000;
const TERM_TIMEOUT_MS = 3_000;
const KILL_TIMEOUT_MS = 3_000;
const PEER = 'ZCode 的 app-server';
const AUTH_RE = /auth|log ?in|unauthenticated|unauthorized|credential|sign ?in/i;
const TIMEOUT_RE = /超过 \d+|timed? ?out|timeout/i;
/** 额度 / 限流：原因码闭集里没有单独的码，只在说明里点出来。 */
const QUOTA_RE = /quota|usage limit|rate.?limit|额度|用量/i;
/** 能放进说明文字里的 ID：单个令牌，没有空白与控制字符。 */
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
/** 调用方在发送之前中止：内部哨兵，不会出现在任何结果里。 */
const ABORTED = Symbol('aborted');
/** 进程退出这一个「终态」。 */
const EXITED = Object.freeze({ type: '__exit' });

const note = (text) => process.stderr.write(`[zcode-dispatch] ${text}\n`);
const rpcCode = (err) => (Number.isInteger(err?.code) ? String(err.code) : '未知');
const humanMs = (ms) => {
  if (ms >= 60_000) return `${ms % 60_000 === 0 ? ms / 60_000 : (ms / 60_000).toFixed(1)} 分钟`;
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
};
/** 一个到点变成 { type: 'timeout' } 的软超时：别的结果先到就 cancel() 掉，不留定时器拖住进程。 */
const timerOf = (ms) => {
  let timer;
  const promise = new Promise((resolve) => { timer = setTimeout(() => resolve({ type: 'timeout' }), Math.max(0, ms)); });
  return { promise, cancel: () => clearTimeout(timer) };
};

/**
 * 在 ZCode 报告的可选模型里找出要的那个：按 modelId 或 providerId/modelId 精确匹配（先区分大小写）；没有精确匹配时，
 * 只在当前默认模型所在的提供方里做不区分大小写的匹配——不跨提供方猜：同一个名字在另一个提供方下可能是另一套计费。
 * 同一个模型名出现在多个提供方下时，优先当前默认模型的提供方；被禁用的（未登录等）不选。
 */
export function pickModel(available, wanted, preferredProviderId = null) {
  const list = Array.isArray(available) ? available.filter((item) => item?.ref?.providerId && item.ref.modelId && !item.disabledReason) : [];
  const target = String(wanted ?? '').trim();
  if (!target) return null;
  const keyOf = (item) => `${item.ref.providerId}/${item.ref.modelId}`;
  const exact = list.filter((item) => item.ref.modelId === target || keyOf(item) === target);
  const loose = exact.length ? exact : list.filter((item) => item.ref.providerId === preferredProviderId && item.ref.modelId.toLowerCase() === target.toLowerCase());
  return loose.find((item) => item.ref.providerId === preferredProviderId) ?? loose[0] ?? null;
}

/**
 * 模型 + 推理强度 → 发给 session/setModel 的 model 对象。推理强度按档位值不区分大小写匹配；对不上（或没给）时用这个模型的
 * 默认档位——ZCode 要求带推理档位的模型必须指定档位。返回 { model, reasoning, effortApplied }。
 */
export function resolveModel(chosen, effort = null) {
  const levels = Array.isArray(chosen.reasoning?.levels) ? chosen.reasoning.levels.map((item) => String(item?.value ?? item ?? '')).filter(Boolean) : [];
  const wanted = typeof effort === 'string' ? effort.trim() : '';
  let reasoning = wanted ? levels.find((level) => level.toLowerCase() === wanted.toLowerCase()) ?? null : null;
  if (!reasoning && levels.length) reasoning = levels.includes(chosen.reasoning?.defaultLevel) ? chosen.reasoning.defaultLevel : levels[0];
  return {
    // persistAsWorkspaceLastUsed: false —— 只改这一个会话，不动用户在这个工作区里「上次用的模型」
    model: { providerId: chosen.ref.providerId, modelId: chosen.ref.modelId, ...(reasoning ? { options: { reasoningLevel: reasoning } } : {}) },
    reasoning,
    effortApplied: Boolean(wanted && reasoning && reasoning.toLowerCase() === wanted.toLowerCase()),
  };
}

/** 把一轮的最终回复压成给用户看的精简摘要：工具调用次数（有才说）+ 最后一条回复的开头（空白折叠、截断）。不输出别的事件内容。 */
export function summarizeResponse(response, payload = null) {
  const flat = String(response ?? '').replace(/\s+/g, ' ').trim();
  const parts = [];
  const tools = Number(payload?.toolCallCount);
  if (Number.isFinite(tools) && tools > 0) parts.push(`这一轮调用了 ${Math.trunc(tools)} 次工具。`);
  parts.push(flat === ''
    ? '这一轮结束了，但没有给出文字回复。'
    : `最后一条回复（${flat.length > SUMMARY_CHARS ? `截断至 ${SUMMARY_CHARS} 字` : '全文'}）：${flat.slice(0, SUMMARY_CHARS)}${flat.length > SUMMARY_CHARS ? '…' : ''}`);
  return parts.join('');
}

/** 把协议层 / 这一轮的错误归到原因码：超时 / 方法不存在（协议变了）/ 鉴权 / 其它。只看类别，原文不外传。 */
export function classifyError(err) {
  const message = typeof err?.message === 'string' ? err.message : '';
  if (err?.timedOut === true || TIMEOUT_RE.test(message)) return 'timeout';
  if (err?.code === -32601) return 'protocol_unsupported';
  if (AUTH_RE.test(message)) return 'auth_unavailable';
  return 'dispatch_failed';
}

/** 协议错误的说法：只有我们自己的方法名、错误码与归类结论，不带服务端的报错原文。noun 是「这一步」/「这一轮」。 */
function protocolDetail(err, noun = '这一步') {
  const code = rpcCode(err);
  const category = classifyError(err);
  if (err?.transport === 'exit') return `${PEER} 的进程在完成${noun}之前退出了`;
  if (err?.transport) return `与${PEER} 的连接断了（${err.transport === 'stdin' ? '标准输入写不进去' : err.transport === 'spawn' ? '进程起不来' : '进程已关闭'}）`;
  if (category === 'timeout') return `等待 ${err?.method ?? 'ZCode'} 的响应超过了上限`;
  if (err?.code === -32601) return `${PEER} 不支持 ${err?.method ?? '这个方法'}（错误码 ${code}）：这一版 zcode.cjs 可能不带 app-server`;
  if (category === 'auth_unavailable') return `ZCode 要求先登录：app-server 返回错误码 ${code}`;
  return `ZCode 没有完成${noun}：app-server 返回了错误，错误码 ${code}`;
}
/** 切换模型失败的归类：传输断了按派发失败，鉴权 / 超时各归各的，其余（模型被拒等）都算模型不可用。 */
function setModelCode(err) {
  const category = classifyError(err);
  return err?.transport || category === 'dispatch_failed' ? (err?.transport ? 'dispatch_failed' : 'model_unavailable') : category;
}

/**
 * 最小 app-server 客户端：protocol-client.mjs 的 JSON-RPC 客户端配上 app-server 的方法名。服务端反过来发的请求交给 onRequest
 * （适配器一律回「不支持」）；通知交给 onNotification；onDiagnostic 只收预定义的类别与已知方法名。
 */
export function createZcodeClient(child, { onNotification = () => {}, onRequest = null, onDiagnostic = null, defaultTimeoutMs = CALL_TIMEOUT_MS } = {}) {
  return createJsonRpcClient(child, { onNotification, onRequest, onDiagnostic, knownMethods: ZCODE_METHODS, peerName: PEER, defaultTimeoutMs });
}

/**
 * ZCode 适配器。
 * @param {object} options
 * @param {string|null} [options.zcode] ZCode 桌面端自带的 zcode.cjs 路径（由 locate.mjs 的 zcodeCli 给出）；找不到时传 null
 * @param {string} [options.node] 运行 zcode.cjs 的 Node（缺省当前进程的 Node；入口可用 locate.mjs 的 node 指定）
 * @param {Function} [options.spawnImpl] 起进程的方式（测试注入）
 * @param {object} [options.env] 传给子进程的环境变量（默认 process.env）；ZCODE_DISPATCH_DEBUG=1 时把协议层诊断（只有预定义类别与已知方法名）写到 log
 * @param {Function} [options.log] 日志输出（默认写到标准错误）
 * @param {Function} [options.onNote] 给人看的进度说明（选中的模型与推理档位等，只有受控文字）：(text) => void
 * @param {object} [options.desktopIndex] ZCode 桌面端任务索引的只读查询（createZcodeDesktopIndex 的返回值；缺省按真实 HOME 建一个）。
 *   只能是 desktop-index.mjs 的受控类型：这里核对它的 source，不是就报错——没有任何「注入一个假确认」的旁路
 * @param {object} [options.indexOptions] 传给 createZcodeDesktopIndex 的选项（home / loadSqlite / 轮询次数与间隔，测试注入假 HOME 用）
 * @param {string|null} [options.resumeSessionId] 续跑这个已有会话（session/resume）而不是新建：只在看板可见模式下生效——client-required 的确认对象是
 *   本次新建的会话，从外部续跑桌面端的会话没有验证过，一律拒绝
 * 其余选项是各处等待的上限（毫秒），测试里压短。
 */
export function createZcodeAdapter({
  zcode = null, node = process.execPath, spawnImpl = spawn, env = process.env, log = note, onNote = null,
  desktopIndex = null, indexOptions = null, resumeSessionId = null,
  callTimeoutMs = CALL_TIMEOUT_MS, turnTimeoutMs = TURN_TIMEOUT_MS, interruptConfirmMs = INTERRUPT_CONFIRM_MS,
  closeTimeoutMs = CLOSE_TIMEOUT_MS, termTimeoutMs = TERM_TIMEOUT_MS, killTimeoutMs = KILL_TIMEOUT_MS,
} = {}) {
  const zcodePath = typeof zcode === 'string' && zcode.trim() !== '' ? zcode.trim() : null;
  const nodePath = typeof node === 'string' && node.trim() !== '' ? node.trim() : null;
  const debug = env?.ZCODE_DISPATCH_DEBUG === '1';
  const onDiagnostic = debug ? (category, label) => { try { log(`${category}${label ? ` ${label}` : ''}`); } catch { /* 日志出错不影响协议 */ } } : null;
  const index = desktopIndex ?? createZcodeDesktopIndex({ ...(indexOptions ?? {}) });
  const noteText = (text) => { if (onNote) { try { onNote(text); } catch { /* 说明回调出错不影响派发 */ } } };
  // 说明里只放长得像模型 ID / 档位的令牌，别的一律不写
  const token = (value) => (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,79}$/.test(value) ? value : '?');
  if (!index || typeof index !== 'object' || index.source !== ZCODE_DESKTOP_SOURCE || desktopSourceFor('zcode') !== index.source || typeof index.confirm !== 'function' || typeof index.available !== 'function') {
    throw new TypeError('ZCode 适配器需要 desktop-index.mjs 的 ZCode 桌面端任务索引（createZcodeDesktopIndex）');
  }

  /** 不起进程的静态检查：zcode.cjs 与 Node 在不在。 */
  function staticCheck() {
    if (!zcodePath) return { ok: false, detail: '没有定位到 ZCode 的命令行入口（zcode.cjs）' };
    let stat;
    try { stat = fs.statSync(zcodePath); } catch { return { ok: false, detail: `找不到 ZCode 的命令行入口：${zcodePath}` }; }
    if (!stat.isFile()) return { ok: false, detail: `ZCode 的命令行入口不是文件：${zcodePath}` };
    if (!nodePath) return { ok: false, detail: '没有定位到运行 zcode.cjs 的 Node' };
    try { fs.accessSync(nodePath, fs.constants.X_OK); } catch { return { ok: false, detail: `运行 zcode.cjs 的 Node 不能执行：${nodePath}` }; }
    return { ok: true };
  }

  /**
   * 能力探测：只做静态检查，不起 app-server——zcode.cjs 没有已知的不建会话的探测参数，协议通不通由派发时的第一个请求
   * （session/create，在任何任务发出之前）判定。client-required 的依据是桌面端任务索引能不能读。
   */
  async function capabilities() {
    const check = staticCheck();
    if (!check.ok) return { available: false, errorCode: 'cli_missing', errorStage: '能力探测', detail: check.detail, nextStep: null };
    let clientRequired;
    try { clientRequired = await index.available(); } catch { clientRequired = { supported: false, reason: 'database_unreadable', detail: 'ZCode：读不了桌面端的任务索引', nextStep: null }; }
    return { available: true, protocol: PROTOCOL, sessionKind: 'session', probe: false, clientRequired };
  }

  async function dispatch(request, { onProgress = null, signal = null } = {}) {
    const target = request.targetAgent;
    // 只读任务（缺省）用 plan；只有请求明确授权写入才用 yolo：协议派发里没有交互式权限客户端，build 档会被写确认拦住
    const readOnly = request.access !== 'write';
    const mode = readOnly ? 'plan' : 'yolo';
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
        nativeSessionId: state.sessionId, nativeSessionKind: state.sessionId ? 'session' : null, nativeTurnId: null,
        clientVisibility: state.clientVisibility, visibilitySource: state.visibilitySource,
        ...(final ? { finishedAt: Date.now() } : {}),
        ...(code ? composeError(target, state.stage, code, { detail: notes, nextStep }) : notes ? { detail: notes } : {}),
      });
    };
    const progress = (status) => { if (onProgress) { try { onProgress(build(status, { dispatched: true, taskSent: state.sent, final: false })); } catch { /* 进度回调出错不影响派发 */ } } };
    /** after: 'stop' 表示这条结果之前要先真实发 session/stop 并等终态确认（发送之后的超时 / 未知错误都走它） */
    const stop = (status, code, { detail = null, nextStep = null, after = null } = {}) => ({ status, code, detail, nextStep, after });
    const checkStep = () => `打开 ZCode 客户端查看会话 ${state.sessionId ?? '（没有拿到 ID）'} 是否还在跑，需要的话在里面续跑或手动停止`;
    const ABSENT_NEXT = '外部 app-server 建的会话可能不进 ZCode 客户端的任务列表：可在 ZCode 客户端里手动新建任务后重试；或明确改用看板可见模式（任务会发出，但会话不保证出现在客户端列表里）';
    const UNCONFIRMED_NEXT = '打开 ZCode 客户端确认会话是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替';
    const ABORT_BEFORE = '任务没有发出，不用善后；需要的话重新发起';

    const check = staticCheck();
    if (!check.ok) return build('blocked', { code: 'cli_missing', detail: check.detail, dispatched: false, taskSent: false });
    const resume = typeof resumeSessionId === 'string' && resumeSessionId.trim() !== '' ? resumeSessionId.trim() : null;
    if (resume && needDesktopList) {
      // 续跑只走显式看板可见模式：缺省模式下确认的对象必须是本次新建的会话
      if (SAFE_SESSION.test(resume)) { state.sessionId = resume; state.clientVisibility = 'unconfirmed'; }
      return build('blocked', { code: 'request_invalid', detail: '续跑已有会话只在显式看板可见模式下支持：client-required 只对本次新建的会话做发送前确认', dispatched: false, taskSent: false });
    }
    let desktopAvailable = null;
    if (needDesktopList) {
      // client-required：桌面端的任务索引不可用（库不在 / 结构不对 / 读不了）就阻断——不建会话、不起进程
      try { desktopAvailable = await index.available(); } catch { desktopAvailable = { supported: false, detail: 'ZCode：读不了桌面端的任务索引', nextStep: null }; }
      if (desktopAvailable?.supported !== true) {
        state.stage = '发送前校验';
        return build('blocked', { code: 'client_visibility_unconfirmed', detail: desktopAvailable?.detail ?? 'ZCode：无法确认桌面端的任务索引', nextStep: desktopAvailable?.nextStep ?? null, dispatched: false, taskSent: false });
      }
    }
    if (signal?.aborted) {
      state.stage = '发送前校验';
      return build('blocked', { code: 'cancelled', detail: '这次派发在任务发出之前被调用方中止，没有向 ZCode 发任何任务', nextStep: ABORT_BEFORE, dispatched: false, taskSent: false });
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
    try { child = spawnImpl(nodePath, [zcodePath, ...APP_SERVER_ARGS], { cwd: request.workspace, env: markedEnv(env, request.primaryAgent), stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch (err) {
      detach();
      state.stage = '启动协议进程';
      return build('blocked', { code: 'cli_missing', detail: `无法启动 ${PEER} 进程：${errno(err)}`, dispatched: false, taskSent: false });
    }
    const watched = watchExit(child);
    const exitText = watched.exitText;

    // 这一轮的终态：session/event 通知里 payload.type 为 turn.completed / turn.failed，或会话被关闭。登记在发送之前：
    // 通知可能早于 session/send 的应答到达，晚登记就永远等不到它
    let turn = null;
    let settleTurn = null;
    const turnDone = new Promise((resolve) => { settleTurn = resolve; });
    const finish = (value) => { if (!turn) { turn = value; settleTurn(turn); } };
    /** 终态或进程退出，二者先到先得；进程退出也把它结束掉，等它的定时器才会随之清掉（不留定时器拖住进程）。 */
    const turnOrExit = Promise.race([turnDone, watched.exitSeen.then(() => EXITED)]);
    /** 等这一轮的终态，最多 ms 毫秒；到点返回 null。 */
    const waitTurn = (ms) => within(turnOrExit, ms);
    const client = createZcodeClient(child, {
      onDiagnostic,
      // 服务端反过来发的请求（运行偏好、权限确认、凭据加密）一律不接：回「不支持」
      onRequest: () => null,
      onNotification: (message) => {
        if (message.method !== 'session/event') return;
        const params = message.params;
        // 只认本次会话、且在 session/send 发出之后到达的事件：sessionId 必须精确等于本次会话（缺 ID / 别的会话都不算），
        // 发送之前的终态（subscribe 回放的旧终态、建会话之前别的会话的事件）一律不是这一轮的。发送之前收到的只记一笔诊断
        if (typeof params?.sessionId !== 'string' || params.sessionId !== state.sessionId) { onDiagnostic?.('ignored', 'foreign_event'); return; }
        if (!state.sent) { onDiagnostic?.('ignored', 'before_send'); return; }
        // 事件信封：类型在 params.payload.type（旧写法在 params.type），payload 是这一类事件自己的字段
        const type = params?.payload?.type ?? params?.type;
        if (typeof type !== 'string' || !TURN_OUTCOMES.includes(type)) return;
        const payload = params?.payload ?? {};
        if (type === 'turn.completed') finish({ type, response: payload.response, toolCallCount: payload.toolCallCount });
        else if (type === 'turn.failed') finish({ type, error: payload.error });
        else finish({ type });
      },
    });

    // 进程收尾有界：session/close → 关 stdin → SIGTERM → SIGKILL；仍不退就如实说，不无限等
    let closing = null;
    const close = () => {
      if (!closing) {
        closing = closeBounded(child, watched, {
          closeTimeoutMs, termTimeoutMs, killTimeoutMs,
          // 善后：关掉协议进程这一侧的会话句柄（不删任务）
          beforeClose: async () => { if (state.sessionId && !watched.exit.info) await client.call('session/close', { sessionId: state.sessionId }, closeTimeoutMs).catch(() => {}); },
        });
      }
      return closing;
    };

    /** 一轮的终态 → 结果说明。只认 turn.completed；别的都不算完成。 */
    const finishTurn = (outcome) => {
      if (outcome.type === 'turn.completed') return { status: 'completed', detail: summarizeResponse(outcome.response, outcome) };
      if (outcome.type === 'turn.failed') {
        const message = typeof outcome.error?.message === 'string' ? outcome.error.message : '';
        const category = classifyError(outcome.error);
        return stop('failed', category === 'timeout' ? 'timeout' : 'dispatch_failed', {
          detail: `ZCode 报告这一轮失败（${category === 'auth_unavailable' ? '登录或认证问题' : category === 'timeout' ? '目标端超时' : QUOTA_RE.test(message) ? '额度或限流' : '原因类别：其它'}），任务没有跑完`, nextStep: checkStep(),
        });
      }
      return stop('failed', 'dispatch_failed', { detail: '会话在任务完成前被关闭，任务没有跑完', nextStep: checkStep() });
    };

    /**
     * 超时 / 取消 / 发送结果不明之后：先真实发 session/stop，再有界等 ZCode 明确给这一轮的终态——只有明确的终态才算「已停止 / 已结束」；
     * 协议子进程退出不证明后端任务停止了，与「没等到终态」一样如实说「可能还在跑」。返回给用户看的说明（不含服务端原文）。
     */
    async function interruptAndConfirm() {
      if (!state.sessionId) return '拿不到会话 ID，无法发停止请求：这一轮可能还在跑';
      let stopError = null;
      await client.call('session/stop', { sessionId: state.sessionId }, interruptConfirmMs).catch((err) => { stopError = err; });
      const settled = await waitTurn(interruptConfirmMs);
      const stopped = settled && settled.type !== '__exit' ? `ZCode 给出了这一轮的终态（${settled.type}）` : null;
      if (stopped) return `已发出停止请求，${stopped}`;
      if (settled === EXITED) return `已发出停止请求，但 app-server 进程随即退出了（${exitText()}）：进程退出不证明这一轮已经停止，它可能还在跑，请到 ZCode 客户端核对`;
      return stopError && stopError.transport == null
        ? `停止请求被拒绝或没有应答（${rpcCode(stopError)}），ZCode 没有给出这一轮的终态，它可能还在跑`
        : `已发出停止请求，但 ZCode 在 ${humanMs(interruptConfirmMs)}内没有给出这一轮的终态，它可能还在跑`;
    }
    const exitDetail = () => `${PEER} 进程在任务完成前退出了（${exitText()}）：进程退出不证明这一轮已经停止，任务可能还在跑，请到 ZCode 客户端核对`;

    /** 任务发出之前的各步 + 发送；返回 null 表示已受理、进入等待，否则是最终结果的说明。 */
    async function run() {
      state.stage = '建立会话';
      let created;
      try {
        // 续跑（仅看板可见）：恢复指定会话，模式沿用会话自己的；否则新建，模式按访问级别
        created = resume
          ? await wait(client.call('session/resume', { sessionId: resume, workspace: { workspacePath: request.workspace, workspaceKey: request.workspace } }, callTimeoutMs))
          : await wait(client.call('session/create', { workspace: { workspacePath: request.workspace, workspaceKey: request.workspace }, mode, titleGenerationEnabled: false }, callTimeoutMs));
      } catch (err) {
        if (err === ABORTED) throw err;
        return stop('blocked', classifyError(err), { detail: protocolDetail(err, resume ? '恢复会话' : '建立会话') });
      }
      const sessionId = typeof created?.session?.sessionId === 'string' ? created.session.sessionId.trim() : typeof created?.sessionId === 'string' ? created.sessionId.trim() : '';
      if (!SAFE_SESSION.test(sessionId)) return stop('blocked', 'protocol_unsupported', { detail: 'ZCode 的应用协议没有返回会话 ID，不往下发任务' });
      // 续跑时回来的必须是那个会话本身
      if (resume && sessionId !== resume) return stop('blocked', 'protocol_unsupported', { detail: 'ZCode 恢复出来的会话 ID 与要求的不一致，不发任务' });
      // 执行模式必须明确：新建与续跑一样，会话回报的模式要恰好是这次要求的那个（只读任务 = plan，可写任务 = yolo）。
      // 只读路径尤其不能含糊——回报缺模式、或续跑的会话自己是别的模式，都不发任务；说明里只放闭集里的模式名
      const reportedMode = created.session.mode;
      if (reportedMode !== mode) {
        const knownMode = MODE_NAMES.includes(reportedMode);
        const shown = knownMode ? reportedMode : reportedMode == null ? '（没有回报）' : '不认识的';
        return stop('blocked', 'protocol_unsupported', {
          detail: `${readOnly ? '只读任务' : '可写任务'}要求会话明确是 ${mode} 模式，但${resume ? '续跑的会话' : 'ZCode 建的会话'}的模式是${knownMode ? ' ' : ''}${shown}${readOnly && knownMode ? `：只读任务不能在 ${reportedMode} 模式下发出` : ''}，不发任务`,
          nextStep: readOnly && resume ? '换一个明确是 plan 模式的会话续跑，或不带续跑 ID 新建会话后重试' : null,
        });
      }
      state.sessionId = sessionId;
      state.clientVisibility = 'unconfirmed';

      if (request.model) {
        state.stage = '设置模型';
        const settings = created?.settings?.model ?? {};
        const available = Array.isArray(settings.available) ? settings.available : [];
        const chosen = pickModel(available, request.model, settings.current?.providerId ?? null);
        if (!chosen) {
          return stop('blocked', 'model_unavailable', { detail: `ZCode 当前可选的模型里没有 ${request.model}（按模型名精确匹配，不跨提供方猜），任务没有发出`, nextStep: '在看板「记忆配置 → 3. 模型与分工」里换一个 ZCode 可用的模型，或把模型留空用 ZCode 的默认模型' });
        }
        const resolved = resolveModel(chosen, request.effort);
        const levels = Array.isArray(chosen.reasoning?.levels) ? chosen.reasoning.levels.map((item) => String(item?.value ?? item ?? '')).filter(Boolean) : [];
        if (request.effort && !resolved.effortApplied && levels.length) noteText(`推理强度「${token(request.effort)}」不在 ${token(chosen.ref.modelId)} 的档位里（${levels.map(token).join(' / ')}），用它的默认档位`);
        noteText(`模型：${token(chosen.ref.providerId)}/${token(chosen.ref.modelId)}（推理 ${token(resolved.reasoning ?? '默认')}）`);
        try { await wait(client.call('session/setModel', { sessionId, model: resolved.model, persistAsWorkspaceLastUsed: false }, callTimeoutMs)); }
        catch (err) {
          if (err === ABORTED) throw err;
          return stop('blocked', setModelCode(err), { detail: protocolDetail(err, '切换模型') });
        }
      }

      state.stage = '发送前校验';
      if (needDesktopList) {
        // 唯一的证据：ZCode 桌面端自己的任务索引。查不到 = 没进列表，发送前阻断；查不了 = 不能下结论，同样阻断
        const found = await wait(index.confirm(sessionId, { workspace: request.workspace, signal }));
        if (found?.state === 'confirmed') {
          state.clientVisibility = 'confirmed';
          state.visibilitySource = ZCODE_DESKTOP_SOURCE;
        } else if (found?.state === 'absent') {
          return stop('blocked', 'conversation_not_persisted', { detail: `会话 ${sessionId} 没有进入 ZCode 客户端的任务列表（${found.detail}），按 client-required 规则任务没有发出`, nextStep: ABSENT_NEXT });
        } else {
          return stop('blocked', 'client_visibility_unconfirmed', { detail: `会话 ${sessionId}：${found?.detail ?? '无法确认它是否出现在 ZCode 客户端的列表里'}，按 client-required 规则任务没有发出`, nextStep: UNCONFIRMED_NEXT });
        }
      }
      // deliveryKind 是必填项（实测不传报 Invalid option）：desktop-continuous 是桌面端用的那种——事件边产生边推过来
      try { await wait(client.call('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' }, callTimeoutMs)); }
      catch (err) {
        if (err === ABORTED) throw err;
        return stop('blocked', classifyError(err), { detail: protocolDetail(err, '订阅会话事件') });
      }
      progress('created');
      // 最后一次取消检查：这之后任务就算发出去了（at-most-once：取消要么在发送前拦下，发送后发 session/stop）
      if (signal?.aborted) throw ABORTED;
      state.sent = true;
      state.stage = '等待结果';

      // 任务说明只走协议（stdin）。session/send 只表示已受理；这一轮的结果从 session/event 通知里等。
      // 应答包一层，永远不会以拒绝结束：被中止抢先之后它晚到的结果不会变成没人处理的 rejection
      const reply = client.call('session/send', { sessionId, content: request.prompt }, callTimeoutMs).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
      const sent = await wait(reply);
      if (!sent.ok) {
        const err = sent.error;
        if (err?.transport === 'exit') return stop('failed', 'dispatch_failed', { detail: exitDetail(), nextStep: checkStep() });
        // ZCode 用固定的错误码在发送前拒绝（已有任务在跑、会话需要恢复等）：什么都没执行，可以重发
        if (err?.transport == null && err?.timedOut !== true && REJECTED_BEFORE_RUN.includes(err?.code)) {
          state.sent = false;
          return stop('blocked', 'dispatch_failed', { detail: `ZCode 在发送前拒绝了任务（session/send 返回错误 ${rpcCode(err)}），任务没有执行`, nextStep: '这一轮没有执行：等这个会话里正在跑的任务结束后重试' });
        }
        // 别的错误（内部错误、未知错误码）与应答超时说不清有没有发出：按可能已经发出处理（不自动重发），先真实发 session/stop 再等终态确认
        return stop('failed', err?.timedOut === true ? 'timeout' : 'dispatch_failed', { detail: `${protocolDetail(err, '发送任务')}；说不清任务有没有发出`, nextStep: checkStep(), after: 'stop' });
      }
      progress('running');
      return null;
    }

    let spec;
    try {
      spec = await run();
      if (spec?.after === 'stop') { spec.after = null; spec.detail = `${spec.detail}：${await interruptAndConfirm()}`; }
      if (spec === null) {
        // 已受理：等终态，同时盯着软超时与调用方的取消
        const softTimeout = timerOf(turnTimeoutMs);
        const abortOutcome = abortPromise ? abortPromise.catch(() => ({ type: 'abort' })) : null;
        const outcome = await Promise.race([turnOrExit, softTimeout.promise, ...(abortOutcome ? [abortOutcome] : [])]);
        softTimeout.cancel();
        if (outcome?.type === 'timeout' || outcome?.type === 'abort') {
          spec = stop('failed', outcome.type === 'timeout' ? 'timeout' : 'cancelled', {
            detail: outcome.type === 'timeout' ? `等待这一轮结束超过了 ${humanMs(turnTimeoutMs)}：${await interruptAndConfirm()}` : await interruptAndConfirm(), nextStep: checkStep(),
          });
        } else if (outcome === EXITED) spec = stop('failed', 'dispatch_failed', { detail: exitDetail(), nextStep: checkStep() });
        else spec = finishTurn(outcome);
      }
    } catch (err) {
      if (err === ABORTED) {
        if (state.sent) {
          // 发送之后被中止：发送的应答还没回来，说不清有没有发出——先停止再确认
          state.stage = '等待结果';
          spec = stop('failed', 'cancelled', { detail: await interruptAndConfirm(), nextStep: checkStep() });
        } else {
          state.stage = '发送前校验';
          spec = { status: 'blocked', code: 'cancelled', detail: '这次派发在任务发出之前被调用方中止，没有向 ZCode 发任何任务', nextStep: ABORT_BEFORE };
        }
      } else {
        const category = classifyError(err);
        spec = { status: state.sent ? 'failed' : 'blocked', code: category, detail: protocolDetail(err, state.sent ? '这一轮' : undefined) };
      }
    } finally {
      detach();
      if ((await close()) === 'stuck') state.cleanup = `${PEER} 进程在强制结束后仍没有退出，请在活动监视器里核对 node 进程`;
    }
    return build(spec.status, { code: spec.code, detail: spec.detail, nextStep: spec.nextStep, dispatched: spec.status !== 'blocked', taskSent: state.sent });
  }

  /** 只读核对某个会话在不在 ZCode 客户端的任务列表里（可选同时要求工作区一致）。 */
  async function status({ nativeSessionId = null, workspace = null } = {}) {
    const checkedAt = Date.now();
    const id = typeof nativeSessionId === 'string' && nativeSessionId.trim() !== '' ? nativeSessionId.trim() : null;
    let available;
    try { available = await index.available(); } catch { available = { supported: false, reason: 'database_unreadable', detail: 'ZCode：读不了桌面端的任务索引' }; }
    if (!id || available.supported !== true) return { nativeSessionId: id, inDesktopList: null, desktopIndex: available, checkedAt };
    const found = await index.lookup(id, { workspace });
    return { nativeSessionId: id, inDesktopList: found.state === 'confirmed' ? true : found.state === 'absent' ? false : null, desktopIndex: { ...available, ...found }, checkedAt };
  }

  return { protocol: PROTOCOL, capabilities, dispatch, status };
}
