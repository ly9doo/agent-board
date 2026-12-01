/**
 * 统一派发模型：DispatchRequest / DispatchResult 的构造与校验、主 Agent 自己执行的判定、client-required 闸门，
 * 以及把任意适配器的输出收敛成统一结果的 dispatchWithAdapter。
 *
 * 这是纯库：不启动进程、不读文件、不写日志（后台运行与派发记录见 native-dispatch-cli.mjs）。
 * 它只依赖 agent-registry.mjs；各端的原生会话适配器（codex / zcode / gemini）反过来依赖它，不会成环。
 *
 * 两条硬规则（client-required 模式）：
 *  1. 没有原生会话 ID（只有 rollout 文件、临时 Markdown、看板卡片 ID 的「伪会话」）= 阻断，不能当成功。
 *  2. 会话已创建但没法在目标客户端的列表 / 索引里确认 = 「待客户端确认」（blocked + pendingClientConfirmation），不能当成功。
 * 任何一种情况都不得静默改用普通 CLI 回退；错误说明统一写成「目标 · 阶段：原因（细节）。下一步：…」。
 */
import path from 'node:path';
import { AGENT_LABELS, ERROR_CODES, SESSION_KINDS, TASK_KEYS, normalizeAgentKey } from './agent-registry.mjs';

/** 可见性模式：client-required = 必须在目标客户端里看到原生会话；board-visible = 看板能看到即可（允许普通 CLI 回退）。 */
export const CLIENT_REQUIRED = 'client-required';
export const BOARD_VISIBLE = 'board-visible';
export const VISIBILITY_MODES = Object.freeze([CLIENT_REQUIRED, BOARD_VISIBLE]);

export const RESULT_STATUS = Object.freeze(['created', 'running', 'completed', 'blocked', 'failed']);
const FAILED_STATUS = new Set(['blocked', 'failed']);
export const CLIENT_VISIBILITY = Object.freeze(['created', 'confirmed', 'unconfirmed']);

const ACCESS_LEVELS = Object.freeze(['read-only', 'write']);
const MAX_TITLE = 200;
const MAX_PROMPT_CHARS = 400_000;
/** 与 memory-config.mjs 的 MODEL_ID_RE 一致：模型名会原样写进偏好文件并作为参数传给适配器。 */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,79}$/;
const EFFORT_RE = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 每种原因码的默认下一步（适配器没给更具体提示时用）。 */
export const DEFAULT_NEXT_STEPS = Object.freeze({
  request_invalid: '修正派发请求里的字段后重试',
  adapter_missing: '把 Agent Board 升级到带这一端原生会话适配器的版本，或把这一步改由主 Agent 自己执行',
  cli_missing: '安装或定位这一端的命令行 / 应用包（见看板「记忆配置 → 1. 环境扫描」各端卡片下方的提示）后重试',
  protocol_unsupported: '把这一端升级到最新版本后重试；仍不行就改由主 Agent 自己执行，不要改用普通 CLI 代替',
  auth_unavailable: '在目标客户端里登录后重试',
  model_unavailable: '在看板「记忆配置 → 3. 模型与分工」里换一个该端可用的模型后重试',
  conversation_not_persisted: '当前版本不满足 client-required，任务没有发出；可在目标客户端里手动新建会话，或明确改用看板可见模式',
  native_session_missing: '打开目标客户端核对最新会话；client-required 模式下这不算派发成功',
  client_visibility_unconfirmed: '打开目标客户端确认会话是否在列表里；确认前不报告为成功，也不要改用普通 CLI 代替',
  dispatch_failed: '打开目标客户端查看这一会话的错误后重试',
  timeout: '稍后用 get_dispatch_status 再查一次状态',
  adapter_error: '把这个错误反馈给 Agent Board 的维护者',
});

/** 派发请求或结果不合法（代码问题或调用方传错），code 固定为 request_invalid；适配器抛出的运行期错误沿用同样的形状。 */
export class DispatchError extends Error {
  constructor(code, message, { stage = null, nextStep = null } = {}) {
    super(message);
    this.name = 'DispatchError';
    this.code = Object.hasOwn(ERROR_CODES, code) ? code : 'adapter_error';
    this.stage = stage;
    this.nextStep = nextStep;
  }
}

const invalid = (message) => new DispatchError('request_invalid', message);
/** 错误说明里引用外部传入的值：只取前几十个字符，对象只说类型，不展开（避免把提示词或敏感内容带进说明）。 */
function show(value) {
  if (typeof value === 'string') return JSON.stringify(value.slice(0, 40));
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return '[数组]';
  return `[${typeof value}]`;
}

function requireString(value, field, max) {
  if (typeof value !== 'string') throw invalid(`${field}必须是字符串（收到 ${show(value)}）`);
  if (value.length > max) throw invalid(`${field}超过 ${max} 个字符`);
  return value;
}

function requireId(value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw invalid(`${field}不合法（收到 ${show(value)}）`);
  return value;
}

function newDispatchId(now, random) {
  return `d-${now.toString(36)}-${Math.floor(random() * 0xfffffff).toString(36).padStart(4, '0')}`;
}

/**
 * 规范化并校验一次派发请求，返回冻结的 DispatchRequest。
 *  - 主 Agent 派给自己是合法请求（由 dispatchWithAdapter 判定为「自己执行、不派发」）；
 *  - access 缺省按任务类型推断：评审只读，其余可写；
 *  - dispatchId 缺省生成（d-<时间 36 进制>-<随机>），调用方给了合法的就沿用（后台运行时用它关联派发记录）。
 */
export function createDispatchRequest(input, { now = Date.now(), random = Math.random } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('派发请求必须是一个对象');
  const known = Object.keys(AGENT_LABELS).join('、');
  const primaryAgent = normalizeAgentKey(input.primaryAgent);
  if (!primaryAgent) throw invalid(`不认识的主 Agent：${show(input.primaryAgent)}（可用：${known}）`);
  const targetAgent = normalizeAgentKey(input.targetAgent);
  if (!targetAgent) throw invalid(`不认识的目标 Agent：${show(input.targetAgent)}（可用：${known}）`);
  const taskType = typeof input.taskType === 'string' ? input.taskType.trim().toLowerCase() : input.taskType;
  if (!TASK_KEYS.includes(taskType)) throw invalid(`任务类型必须是 implement / debug / review（收到 ${show(input.taskType)}）`);
  const title = requireString(input.title, '标题', MAX_TITLE).trim();
  if (title === '') throw invalid('标题不能为空');
  const prompt = requireString(input.prompt, '任务说明', MAX_PROMPT_CHARS);
  if (prompt.trim() === '') throw invalid('任务说明不能为空');
  if (typeof input.workspace !== 'string' || !path.isAbsolute(input.workspace) || input.workspace.includes('\0')) {
    throw invalid(`工作区必须是绝对路径（收到 ${show(input.workspace)}）`);
  }
  if (input.model != null && input.model !== '' && (typeof input.model !== 'string' || !MODEL_ID_RE.test(input.model))) {
    throw invalid(`模型名不合法（收到 ${show(input.model)}）`);
  }
  if (input.effort != null && input.effort !== '' && (typeof input.effort !== 'string' || !EFFORT_RE.test(input.effort))) {
    throw invalid(`推理强度不合法（收到 ${show(input.effort)}）`);
  }
  const visibility = input.visibility == null ? CLIENT_REQUIRED : input.visibility;
  if (!VISIBILITY_MODES.includes(visibility)) throw invalid(`可见性模式必须是 client-required / board-visible（收到 ${show(input.visibility)}）`);
  const access = input.access == null ? (taskType === 'review' ? 'read-only' : 'write') : input.access;
  if (!ACCESS_LEVELS.includes(access)) throw invalid(`访问级别必须是 read-only / write（收到 ${show(input.access)}）`);
  return Object.freeze({
    dispatchId: input.dispatchId == null ? newDispatchId(now, random) : requireId(input.dispatchId, '派发 ID'),
    primaryAgent,
    targetAgent,
    taskType,
    title,
    prompt,
    workspace: input.workspace,
    model: input.model || null,
    effort: input.effort || null,
    visibility,
    access,
  });
}

/** 结果里允许出现的可选附加字段：其余一律丢弃（提示词、凭据之类不会顺着适配器的返回值混进结果与派发记录）。 */
const OPTIONAL_TEXT = Object.freeze({ model: 80, effort: 24, nativeTurnId: 128, protocol: 40, detail: 2000, errorStage: 60, nextStep: 400 });
const OPTIONAL_TIME = Object.freeze(['startedAt', 'finishedAt']);

/**
 * 规范化并校验一次派发结果，返回冻结的 DispatchResult。不变量：
 *  - 有会话类型必须有会话 ID；有可见性必须有会话 ID；
 *  - blocked / failed 必须带原因码（ERROR_CODES 之一）与说明；其它状态不能带原因码；
 *  - dispatched 缺省：blocked 为 false（没派发出去），其余为 true；taskSent 缺省 false。
 */
export function createDispatchResult(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('派发结果必须是一个对象');
  const dispatchId = requireId(input.dispatchId, '派发 ID');
  const targetAgent = normalizeAgentKey(input.targetAgent);
  if (!targetAgent) throw invalid(`结果里的目标 Agent 不认识（收到 ${show(input.targetAgent)}）`);
  if (typeof input.workspace !== 'string' || !path.isAbsolute(input.workspace)) throw invalid(`结果里的工作区必须是绝对路径（收到 ${show(input.workspace)}）`);
  const status = input.status == null ? 'created' : input.status;
  if (!RESULT_STATUS.includes(status)) throw invalid(`状态不认识（收到 ${show(input.status)}）`);
  const nativeSessionId = input.nativeSessionId == null ? null : requireString(input.nativeSessionId, '原生会话 ID', 512).trim();
  if (nativeSessionId === '') throw invalid('原生会话 ID 不能为空');
  const nativeSessionKind = input.nativeSessionKind == null ? null : input.nativeSessionKind;
  if (nativeSessionKind !== null && !SESSION_KINDS.includes(nativeSessionKind)) throw invalid(`原生会话类型不认识（收到 ${show(input.nativeSessionKind)}）`);
  if (nativeSessionId === null && nativeSessionKind !== null) throw invalid('有会话类型却没有会话 ID');
  const clientVisibility = input.clientVisibility == null ? null : input.clientVisibility;
  if (clientVisibility !== null && !CLIENT_VISIBILITY.includes(clientVisibility)) throw invalid(`客户端可见性不认识（收到 ${show(input.clientVisibility)}）`);
  if (nativeSessionId === null && clientVisibility !== null) throw invalid('有客户端可见性却没有会话 ID');

  let errorCode = null;
  let errorMessage = null;
  if (FAILED_STATUS.has(status)) {
    errorCode = input.errorCode;
    if (!Object.hasOwn(ERROR_CODES, errorCode)) throw invalid(`${status} 状态必须带原因码（收到 ${show(input.errorCode)}）`);
    errorMessage = requireString(input.errorMessage, '错误说明', 2000).trim();
    if (errorMessage === '') throw invalid('错误说明不能为空');
  } else if (input.errorCode != null) {
    throw invalid(`${status} 状态不能带原因码`);
  }

  const result = {
    dispatchId,
    targetAgent,
    workspace: input.workspace,
    status,
    nativeSessionId,
    nativeSessionKind,
    clientVisibility,
    dispatched: typeof input.dispatched === 'boolean' ? input.dispatched : status !== 'blocked',
    taskSent: input.taskSent === true,
    pendingClientConfirmation: input.pendingClientConfirmation === true || errorCode === 'client_visibility_unconfirmed',
  };
  if (errorCode !== null) {
    result.errorCode = errorCode;
    result.errorMessage = errorMessage;
  }
  for (const [field, max] of Object.entries(OPTIONAL_TEXT)) {
    const value = input[field];
    if (value == null || value === '') continue;
    result[field] = requireString(value, field, max);
  }
  for (const field of OPTIONAL_TIME) {
    if (typeof input[field] === 'number' && Number.isFinite(input[field])) result[field] = input[field];
  }
  return Object.freeze(result);
}

/** 错误说明的统一格式：目标 · 阶段：原因（细节）。下一步：… */
export function composeError(targetAgent, stage, code, { detail = null, nextStep = null } = {}) {
  const safeCode = Object.hasOwn(ERROR_CODES, code) ? code : 'adapter_error';
  const detail_ = typeof detail === 'string' && detail.trim() !== '' ? detail.trim().slice(0, 1500) : '';
  const step = typeof nextStep === 'string' && nextStep.trim() !== '' ? nextStep.trim() : DEFAULT_NEXT_STEPS[safeCode];
  return {
    errorCode: safeCode,
    errorStage: stage,
    errorMessage: `${AGENT_LABELS[targetAgent] ?? '目标 Agent'} · ${stage}：${ERROR_CODES[safeCode]}${detail_ ? `（${detail_}）` : ''}。下一步：${step}`,
    nextStep: step,
  };
}

/** 直接构造一条阻断结果（适配器探测到不可用时用）：任务没有发出、没有原生会话。 */
export function blockedResult(request, code, { stage = '能力探测', detail = null, nextStep = null, dispatched = false, taskSent = false } = {}) {
  const error = composeError(request.targetAgent, stage, code, { detail, nextStep });
  return createDispatchResult({
    dispatchId: request.dispatchId, targetAgent: request.targetAgent, workspace: request.workspace,
    status: 'blocked', dispatched, taskSent, model: request.model ?? null, effort: request.effort ?? null, ...error,
  });
}

/**
 * 发送任务前的闸门（适配器在拿到原生会话 ID、做完列表确认之后、发任务之前调用）：
 * 返回 { ok: true } 或 { ok: false, errorCode, errorStage, errorMessage, nextStep }。看板可见模式一律放行。
 */
export function visibilityGate(partial, visibility = CLIENT_REQUIRED) {
  if (!VISIBILITY_MODES.includes(visibility)) throw invalid(`可见性模式必须是 client-required / board-visible（收到 ${show(visibility)}）`);
  if (visibility !== CLIENT_REQUIRED) return { ok: true };
  const targetAgent = normalizeAgentKey(partial?.targetAgent) ?? 'antigravity';
  const label = AGENT_LABELS[targetAgent];
  const sent = partial?.taskSent === true;
  if (!partial?.nativeSessionId) {
    return {
      ok: false, ...composeError(targetAgent, '发送前校验', 'native_session_missing', {
        detail: sent ? '任务已经发出，但看板拿不到能对应到客户端的会话标识' : '任务没有发出',
        nextStep: sent ? `打开 ${label} 客户端核对最新会话；client-required 模式下这不算派发成功` : `不要改用普通 CLI 代替；排查 ${label} 的原生协议为什么没有返回会话 ID 后重试`,
      }),
    };
  }
  if (partial.clientVisibility !== 'confirmed') {
    return {
      ok: false, ...composeError(targetAgent, '发送前校验', 'client_visibility_unconfirmed', {
        detail: `会话 ${partial.nativeSessionId}，${sent ? '任务已经发出' : '按 client-required 规则任务没有发出'}`,
        nextStep: `打开 ${label} 客户端查看会话 ${partial.nativeSessionId} 是否在列表里；确认前不报告为成功`,
      }),
    };
  }
  return { ok: true };
}

/**
 * 对最终结果再过一遍闸门（安全网：适配器若违反发送前闸门，结果也不能被报告为成功）。
 * 已是 blocked / failed 的结果原样返回；需要改写时保留会话 ID 与可见性，方便人工到客户端核对。
 */
export function applyVisibilityGate(result, visibility = CLIENT_REQUIRED) {
  const gate = visibilityGate(result, visibility);
  if (gate.ok || FAILED_STATUS.has(result.status)) return result;
  const sent = result.taskSent === true;
  return createDispatchResult({
    ...result,
    status: 'blocked',
    errorCode: gate.errorCode,
    errorMessage: gate.errorMessage.replace('发送前校验', '结果校验'),
    errorStage: '结果校验',
    nextStep: gate.nextStep,
    dispatched: gate.errorCode === 'native_session_missing' ? sent : true,
  });
}

/** 路由给主 Agent 自己：不是一次派发，没有状态与原生会话，只有一个说明。 */
export function selfExecuted(request) {
  return Object.freeze({
    dispatched: false,
    reason: 'self-executed',
    dispatchId: request.dispatchId,
    primaryAgent: request.primaryAgent,
    targetAgent: request.targetAgent,
    taskType: request.taskType,
    title: request.title,
    workspace: request.workspace,
    note: `这一步路由给主 Agent 自己：由 ${AGENT_LABELS[request.primaryAgent]} 亲自执行，不创建派发`,
  });
}

function failedFromError(request, err) {
  const code = err && typeof err.code === 'string' && Object.hasOwn(ERROR_CODES, err.code) && err.code !== 'request_invalid' ? err.code : 'adapter_error';
  const detail = err && typeof err.message === 'string' && err.message.trim() !== '' ? err.message.trim() : null;
  const error = composeError(request.targetAgent, err?.stage ?? '执行派发', code, { detail, nextStep: err?.nextStep ?? null });
  return createDispatchResult({
    dispatchId: request.dispatchId, targetAgent: request.targetAgent, workspace: request.workspace,
    status: 'failed', errorCode: error.errorCode, errorMessage: error.errorMessage, errorStage: error.errorStage, nextStep: error.nextStep,
    dispatched: true, taskSent: err?.taskSent === true, model: request.model ?? null,
  });
}

/**
 * 走统一流程：校验请求 → 主 Agent 自己执行则不派发 → 能力探测 → 调用目标适配器 → 收敛为统一结果 → 过闸门。
 * adapters：{ [agentKey]: { capabilities?(): { available, errorCode?, errorStage?, detail?, nextStep? } | null, dispatch(request): 结果 } }。
 * 永不向外抛适配器的运行期错误（统一变成 failed）；只有请求本身不合法才抛 DispatchError。
 */
export async function dispatchWithAdapter(input, adapters = {}, { visibility = null } = {}) {
  const request = createDispatchRequest(input);
  const mode = visibility ?? request.visibility;
  if (!VISIBILITY_MODES.includes(mode)) throw invalid(`可见性模式必须是 client-required / board-visible（收到 ${show(visibility)}）`);
  if (request.targetAgent === request.primaryAgent) return selfExecuted(request);

  const adapter = adapters && typeof adapters === 'object' ? adapters[request.targetAgent] : null;
  if (!adapter || typeof adapter.dispatch !== 'function') {
    return blockedResult(request, 'adapter_missing', { stage: '能力探测', detail: `没有 ${AGENT_LABELS[request.targetAgent]} 的适配器，什么都没有执行` });
  }
  let caps = null;
  try {
    caps = typeof adapter.capabilities === 'function' ? await adapter.capabilities() : null;
  } catch (err) {
    return blockedResult(request, 'protocol_unsupported', { stage: '能力探测', detail: err?.message ?? String(err) });
  }
  if (caps && caps.available === false) {
    return blockedResult(request, caps.errorCode ?? 'protocol_unsupported', { stage: caps.errorStage ?? '能力探测', detail: caps.detail ?? caps.reason ?? caps.errorMessage ?? null, nextStep: caps.nextStep ?? null });
  }

  let raw;
  try {
    raw = await adapter.dispatch(request);
  } catch (err) {
    return applyVisibilityGate(failedFromError(request, err), mode);
  }
  let result;
  try {
    result = createDispatchResult(raw && typeof raw === 'object' ? { ...raw } : raw);
  } catch (err) {
    result = failedFromError(request, Object.assign(new Error(`适配器返回的结果不合法：${err?.message ?? String(err)}`), { code: 'adapter_error', stage: '结果校验' }));
  }
  return applyVisibilityGate(result, mode);
}
