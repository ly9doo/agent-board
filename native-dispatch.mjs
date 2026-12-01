/**
 * 统一派发模型：DispatchRequest / DispatchResult 的构造与校验、可信调用上下文的校验、主 Agent 自己执行的判定、
 * client-required 闸门，以及把任意适配器的输出收敛成统一结果的 dispatchWithAdapter。
 *
 * 这是纯库：不启动进程、不读文件、不写日志（可信上下文由 dispatch-trust.mjs 从分工路由配置与环境变量解析后传进来；
 * 后台运行与派发记录见 native-dispatch-cli.mjs）。它只依赖 agent-registry.mjs；各端的原生会话适配器（codex / zcode / gemini）
 * 反过来依赖它，不会成环。
 *
 * 几条硬规则（各端适配器与 CLI / MCP 入口共用同一套）：
 *  1. 只有当前主 Agent 能派发：调用入口必须传入从分工路由配置（dispatch-plan.json 的 primaryAgent）与环境变量解析出的可信上下文，
 *     请求里自报的 primaryAgent 只拿来比对；已被派发出来的会话（AGENT_BOARD_DISPATCHED）一律拒绝，只派一层。
 *  2. 访问级别缺省只读：只有明确的 access: 'write'（CLI 的 --write）才授权写入。
 *  3. 有效可见性在调用适配器之前就固定为两者中更严的那个：client-required 下适配器必须在发送任务之前执行闸门，不能先发出再改口。
 *  4. client-required：没有原生会话 ID（只有 rollout 文件、临时 Markdown、看板卡片 ID 的「伪会话」）= 阻断；会话已创建但没法在
 *     目标客户端的列表里确认 = 「待客户端确认」（blocked + pendingClientConfirmation）。confirmed 必须写明依据的是哪一个桌面侧
 *     会话列表（visibilitySource）：目标端自己的 CLI / app-server 会话库（agy conversations list、thread/list、session/list）不算证据。
 *     任何一种情况都不得静默改用普通 CLI 回退。
 *  5. 结果绑定原请求：派发 ID / 目标 Agent / 工作区以请求为准，适配器冒认别的派发时结果不采信。
 *  6. 错误说明只用受控的原因码与静态文字：协议 / 进程的原始报错、调用栈、输入的原始字段内容都不进结果；疑似凭据一律隐去。
 * 错误说明统一写成「目标 · 阶段：原因（细节）。下一步：…」。
 */
import path from 'node:path';
import { AGENT_CAPABILITIES, AGENT_LABELS, ERROR_CODES, SESSION_KINDS, TASK_KEYS, normalizeAgentKey } from './agent-registry.mjs';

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
const SAFE_ENV_VALUE = /^[A-Za-z0-9._-]{1,40}$/;
const SAFE_ERROR_NAME = /^[A-Za-z]{1,32}$/;

/**
 * 疑似凭据的形状：结果里的文字字段命中就换成「[已隐去]」——适配器不小心把协议 / 进程输出抄进结果时的最后一道闸。
 * 只认这些明确的形状（密钥前缀、JWT、私钥块、带口令的连接串、key=value），会话 ID、退出码之类不会误伤。
 */
const SECRET_PATTERNS = Object.freeze([
  /sk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(?:api[_-]?key|token|secret|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}/gi,
  /(?<=[a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi,
]);

/** 把文字里疑似凭据的片段换成「[已隐去]」。 */
export function redactSecrets(text) {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[已隐去]');
  return out;
}

/** 每种原因码的默认下一步（适配器没给更具体提示时用）。 */
export const DEFAULT_NEXT_STEPS = Object.freeze({
  request_invalid: '修正派发请求里的字段后重试',
  not_primary_agent: '由看板「记忆配置 → 2. 选择主 Agent」里选定的主 Agent 发起；被派发来的执行者请自己完成任务',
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
  cancelled: '先打开目标客户端核对这一会话有没有留下未完成的改动，再决定要不要重新发起',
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
/**
 * 描述外部传入的值长什么样：只说类型与长度，不回显内容（提示词、密钥、任意文本都可能出现在任何一个字段里）。
 * 数字与布尔值原样写（它们不是秘密，写出来方便定位）。
 */
function describe(value) {
  if (value === null || value === undefined) return '空值';
  if (typeof value === 'string') return value.trim() === '' ? '空字符串' : `字符串（${value.length} 个字符）`;
  if (typeof value === 'number' || typeof value === 'bigint') return `数字（${String(value)}）`;
  if (typeof value === 'boolean') return `布尔值（${String(value)}）`;
  if (Array.isArray(value)) return '数组';
  if (typeof value === 'object') return '对象';
  return typeof value;
}

function requireString(value, field, max) {
  if (typeof value !== 'string') throw invalid(`${field}必须是字符串（收到 ${describe(value)}）`);
  if (value.length > max) throw invalid(`${field}超过 ${max} 个字符`);
  return value;
}

function requireId(value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw invalid(`${field}不合法（收到 ${describe(value)}）`);
  return value;
}

/** 错误对象的类型名（Error / TypeError …），只认字母：报错正文本身不进结果。 */
const errorName = (err) => (typeof err?.name === 'string' && SAFE_ERROR_NAME.test(err.name) ? err.name : 'Error');

function newDispatchId(now, random) {
  return `d-${now.toString(36)}-${Math.floor(random() * 0xfffffff).toString(36).padStart(4, '0')}`;
}

/**
 * 规范化并校验一次派发请求，返回冻结的 DispatchRequest。
 *  - 主 Agent 派给自己是合法请求（由 dispatchWithAdapter 判定为「自己执行、不派发」）；
 *  - access 缺省 read-only：只有明确的 access: 'write' 才授权写入，不按任务类型推断；
 *  - dispatchId 缺省生成（d-<时间 36 进制>-<随机>），调用方给了合法的就沿用（后台运行时用它关联派发记录）。
 */
export function createDispatchRequest(input, { now = Date.now(), random = Math.random } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('派发请求必须是一个对象');
  const known = Object.keys(AGENT_LABELS).join('、');
  const primaryAgent = normalizeAgentKey(input.primaryAgent);
  if (!primaryAgent) throw invalid(`不认识主 Agent（可用：${known}）`);
  const targetAgent = normalizeAgentKey(input.targetAgent);
  if (!targetAgent) throw invalid(`不认识目标 Agent（可用：${known}）`);
  const taskType = typeof input.taskType === 'string' ? input.taskType.trim().toLowerCase() : input.taskType;
  if (!TASK_KEYS.includes(taskType)) throw invalid(`任务类型必须是 implement / debug / review（收到 ${describe(input.taskType)}）`);
  const title = requireString(input.title, '标题', MAX_TITLE).trim();
  if (title === '') throw invalid('标题不能为空');
  const prompt = requireString(input.prompt, '任务说明', MAX_PROMPT_CHARS);
  if (prompt.trim() === '') throw invalid('任务说明不能为空');
  if (typeof input.workspace !== 'string' || !path.isAbsolute(input.workspace) || input.workspace.includes('\0')) {
    throw invalid(`工作区必须是绝对路径（收到 ${describe(input.workspace)}）`);
  }
  if (input.model != null && input.model !== '' && (typeof input.model !== 'string' || !MODEL_ID_RE.test(input.model))) {
    throw invalid(`模型名不合法（收到 ${describe(input.model)}）`);
  }
  if (input.effort != null && input.effort !== '' && (typeof input.effort !== 'string' || !EFFORT_RE.test(input.effort))) {
    throw invalid(`推理强度不合法（收到 ${describe(input.effort)}）`);
  }
  const visibility = input.visibility == null ? CLIENT_REQUIRED : input.visibility;
  if (!VISIBILITY_MODES.includes(visibility)) throw invalid(`可见性模式必须是 client-required / board-visible（收到 ${describe(input.visibility)}）`);
  const access = input.access == null ? 'read-only' : input.access;
  if (!ACCESS_LEVELS.includes(access)) throw invalid(`访问级别必须是 read-only / write（收到 ${describe(input.access)}）`);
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
const OPTIONAL_TEXT = Object.freeze({ model: 80, effort: 24, nativeTurnId: 128, protocol: 40, visibilitySource: 80, detail: 2000, errorStage: 60, nextStep: 400 });

/** 结果里的文字字段：截到上限并隐去疑似凭据。 */
function safeText(value, field, max) {
  return redactSecrets(requireString(value, field, max));
}

/**
 * 规范化并校验一次派发结果，返回冻结的 DispatchResult。不变量：
 *  - 有会话类型必须有会话 ID；有可见性必须有会话 ID；会话类型要和目标端在注册表里的叫法一致；
 *  - blocked / failed 必须带原因码（ERROR_CODES 之一）与说明；其它状态不能带原因码；
 *  - dispatched 缺省：blocked 为 false（没派发出去），其余为 true；taskSent 缺省 false；
 *  - pendingClientConfirmation：client_visibility_unconfirmed 且确实有会话可确认时为 true。
 */
export function createDispatchResult(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('派发结果必须是一个对象');
  const dispatchId = requireId(input.dispatchId, '派发 ID');
  const targetAgent = normalizeAgentKey(input.targetAgent);
  if (!targetAgent) throw invalid(`结果里的目标 Agent 不认识（收到 ${describe(input.targetAgent)}）`);
  if (typeof input.workspace !== 'string' || !path.isAbsolute(input.workspace)) throw invalid(`结果里的工作区必须是绝对路径（收到 ${describe(input.workspace)}）`);
  const status = input.status == null ? 'created' : input.status;
  if (!RESULT_STATUS.includes(status)) throw invalid(`状态不认识（收到 ${describe(input.status)}）`);
  const nativeSessionId = input.nativeSessionId == null ? null : requireString(input.nativeSessionId, '原生会话 ID', 512).trim();
  if (nativeSessionId === '') throw invalid('原生会话 ID 不能为空');
  const nativeSessionKind = input.nativeSessionKind == null ? null : input.nativeSessionKind;
  if (nativeSessionKind !== null && !SESSION_KINDS.includes(nativeSessionKind)) throw invalid(`原生会话类型不认识（收到 ${describe(input.nativeSessionKind)}）`);
  if (nativeSessionId === null && nativeSessionKind !== null) throw invalid('有会话类型却没有会话 ID');
  const expectedKind = AGENT_CAPABILITIES[targetAgent]?.sessionKind ?? null;
  if (nativeSessionKind !== null && expectedKind && nativeSessionKind !== expectedKind) throw invalid(`原生会话类型与目标端不一致（${AGENT_LABELS[targetAgent]} 的会话叫 ${expectedKind}）`);
  const clientVisibility = input.clientVisibility == null ? null : input.clientVisibility;
  if (clientVisibility !== null && !CLIENT_VISIBILITY.includes(clientVisibility)) throw invalid(`客户端可见性不认识（收到 ${describe(input.clientVisibility)}）`);
  if (nativeSessionId === null && clientVisibility !== null) throw invalid('有客户端可见性却没有会话 ID');

  let errorCode = null;
  let errorMessage = null;
  if (FAILED_STATUS.has(status)) {
    errorCode = input.errorCode;
    if (!Object.hasOwn(ERROR_CODES, errorCode)) throw invalid(`${status} 状态必须带原因码（收到 ${describe(input.errorCode)}）`);
    errorMessage = safeText(input.errorMessage, '错误说明', 2000).trim();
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
    pendingClientConfirmation: input.pendingClientConfirmation === true || (errorCode === 'client_visibility_unconfirmed' && nativeSessionId !== null),
  };
  if (errorCode !== null) {
    result.errorCode = errorCode;
    result.errorMessage = errorMessage;
  }
  for (const [field, max] of Object.entries(OPTIONAL_TEXT)) {
    const value = input[field];
    if (value == null || value === '') continue;
    result[field] = safeText(value, field, max);
  }
  for (const field of ['startedAt', 'finishedAt']) {
    if (typeof input[field] === 'number' && Number.isFinite(input[field])) result[field] = input[field];
  }
  return Object.freeze(result);
}

/** 错误说明的统一格式：目标 · 阶段：原因（细节）。下一步：… 细节与下一步都只能是适配器自己组织的文字，且经过脱敏。 */
export function composeError(targetAgent, stage, code, { detail = null, nextStep = null } = {}) {
  const safeCode = Object.hasOwn(ERROR_CODES, code) ? code : 'adapter_error';
  const rawDetail = typeof detail === 'string' ? detail.trim() : '';
  const detail_ = rawDetail ? redactSecrets(rawDetail.slice(0, 1500)) : '';
  const step = typeof nextStep === 'string' && nextStep.trim() !== '' ? redactSecrets(nextStep.trim().slice(0, 400)) : DEFAULT_NEXT_STEPS[safeCode];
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

/** 直接构造一条失败结果（适配器抛错、返回冒认 / 畸形结果时用）：身份信息取自请求，不带原始报错。 */
function failedResult(request, code, { stage = '执行派发', detail = null, nextStep = null, taskSent = false } = {}) {
  const error = composeError(request.targetAgent, stage, code, { detail, nextStep });
  return createDispatchResult({
    dispatchId: request.dispatchId, targetAgent: request.targetAgent, workspace: request.workspace,
    status: 'failed', dispatched: true, taskSent, model: request.model ?? null, ...error,
  });
}

/**
 * 发送任务前的闸门（适配器在拿到原生会话 ID、做完桌面侧列表确认之后、发任务之前调用）：
 * 返回 { ok: true } 或 { ok: false, errorCode, errorStage, errorMessage, nextStep }。看板可见模式一律放行。
 * client-required 下 confirmed 必须带 visibilitySource（依据的是哪一个桌面侧会话列表）；只报一个 confirmed 不算证据。
 */
export function visibilityGate(partial, visibility = CLIENT_REQUIRED) {
  if (!VISIBILITY_MODES.includes(visibility)) throw invalid(`可见性模式必须是 client-required / board-visible（收到 ${describe(visibility)}）`);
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
  if (typeof partial.visibilitySource !== 'string' || partial.visibilitySource.trim() === '') {
    return {
      ok: false, ...composeError(targetAgent, '发送前校验', 'client_visibility_unconfirmed', {
        detail: `会话 ${partial.nativeSessionId}：适配器报了已确认，但没有说明依据的是哪一个桌面侧会话列表，不能当作证据`,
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

/**
 * 校验可信调用上下文（由 dispatch-trust.mjs 从分工路由配置与环境变量解析，不由请求自报）：
 *  - 当前进程本身是被派发出来的会话（dispatchedBy / dispatchDepth > 0）→ 拒绝，只派一层；
 *  - 分工路由配置里必须有当前主 Agent，且与调用入口固定的身份、请求里自报的 primaryAgent 三者一致。
 * 返回 { ok: true } 或 { ok: false, detail }。
 */
export function checkDispatchTrust(request, trust) {
  const fail = (detail) => ({ ok: false, detail });
  if (!trust || typeof trust !== 'object' || Array.isArray(trust)) {
    return fail('没有可信的调用上下文：派发入口必须先从分工路由配置与环境变量解析调用方身份（见 dispatch-trust.mjs），请求里自报的主 Agent 不算数');
  }
  const dispatchedBy = typeof trust.dispatchedBy === 'string' ? trust.dispatchedBy.trim() : '';
  const depth = Number(trust.dispatchDepth);
  if (dispatchedBy || (Number.isFinite(depth) && depth > 0)) {
    const who = SAFE_ENV_VALUE.test(dispatchedBy) ? dispatchedBy : '来源不明';
    return fail(`当前会话本身是被派发来的执行者（AGENT_BOARD_DISPATCHED=${who}），不允许再派发——这是为了防止 Agent 之间循环派发；请自己完成这个任务`);
  }
  const entry = trust.entryAgent == null ? null : normalizeAgentKey(trust.entryAgent);
  if (trust.entryAgent != null && !entry) return fail('调用入口固定的主 Agent 不在注册表里');
  const routing = trust.primaryAgent == null ? null : normalizeAgentKey(trust.primaryAgent);
  if (trust.primaryAgent == null) return fail(typeof trust.problem === 'string' && trust.problem.trim() ? trust.problem.trim() : '分工路由配置里没有当前主 Agent（或读不到配置）');
  if (!routing) return fail('分工路由配置里的主 Agent 不在注册表里');
  if (entry && entry !== routing) return fail(`调用入口固定的主 Agent（${AGENT_LABELS[entry]}）与分工路由配置里的（${AGENT_LABELS[routing]}）不一致`);
  if (request.primaryAgent !== routing) {
    return fail(`请求里自报的主 Agent（${AGENT_LABELS[request.primaryAgent]}）与分工路由配置里的（${AGENT_LABELS[routing]}）不一致：以配置为准，只有当前主 Agent 可以发起派发`);
  }
  return { ok: true };
}

/** 两个可见性取更严的那个：client-required 优先。调用方给的可见性不合法时抛 DispatchError。 */
function effectiveVisibility(requested, override) {
  if (override != null && !VISIBILITY_MODES.includes(override)) throw invalid(`可见性模式必须是 client-required / board-visible（收到 ${describe(override)}）`);
  return override === CLIENT_REQUIRED || requested === CLIENT_REQUIRED ? CLIENT_REQUIRED : BOARD_VISIBLE;
}

/** 适配器抛出的运行期错误 → 原因码（只认集合里的、且不是 request_invalid 的）；其余归 adapter_error。报错正文一律不带。 */
function failedFromError(request, err) {
  const code = err && typeof err.code === 'string' && Object.hasOwn(ERROR_CODES, err.code) && err.code !== 'request_invalid' ? err.code : 'adapter_error';
  const stage = typeof err?.stage === 'string' && err.stage.trim() ? err.stage.trim() : '执行派发';
  return failedResult(request, code, { stage, taskSent: err?.taskSent === true });
}

/**
 * 这次派发能不能原样重发：只有任务确实没有发出（blocked / failed 且 taskSent 不为 true）、也不存在等待客户端确认的会话时才可以。
 * 发出过一次（含发送超时、结果冒认）就不自动重发——同一任务至多执行一次。
 */
export function resendSafe(result) {
  return Boolean(result) && FAILED_STATUS.has(result.status) && result.taskSent !== true && result.pendingClientConfirmation !== true;
}

/**
 * 走统一流程：校验请求 → 固定有效可见性 → 校验可信调用上下文 → 主 Agent 自己执行则不派发 → 能力探测 → 调用目标适配器
 * → 绑定原请求并收敛为统一结果 → 过闸门。
 * adapters：{ [agentKey]: { capabilities?(): { available, errorCode?, errorStage?, detail?, nextStep?, clientRequired?: { supported, reason?, detail?, nextStep? } } | null,
 *                                  dispatch(request, { onProgress, signal }): 结果 } }。
 * options.trust：可信调用上下文（见 dispatch-trust.mjs），缺了就不派发；options.visibility：按次收紧（只能更严，不能放宽）。
 * 永不向外抛适配器的运行期错误（统一变成 failed）；只有请求本身不合法才抛 DispatchError。
 */
export async function dispatchWithAdapter(input, adapters = {}, { visibility = null, trust = null, onProgress = null, signal = null } = {}) {
  const parsed = createDispatchRequest(input);
  const mode = effectiveVisibility(parsed.visibility, visibility);
  // 有效模式在调用适配器之前固定：适配器拿到的请求里就是最终模式，client-required 的发送前闸门由它执行
  const request = mode === parsed.visibility ? parsed : Object.freeze({ ...parsed, visibility: mode });
  const gate = checkDispatchTrust(request, trust);
  if (!gate.ok) return blockedResult(request, 'not_primary_agent', { stage: '调用方校验', detail: gate.detail });

  if (request.targetAgent === request.primaryAgent) return selfExecuted(request);

  const adapter = adapters && typeof adapters === 'object' ? adapters[request.targetAgent] : null;
  if (!adapter || typeof adapter.dispatch !== 'function') {
    return blockedResult(request, 'adapter_missing', { stage: '能力探测', detail: `没有 ${AGENT_LABELS[request.targetAgent]} 的适配器，什么都没有执行` });
  }
  let caps = null;
  try {
    caps = typeof adapter.capabilities === 'function' ? await adapter.capabilities() : null;
  } catch (err) {
    return blockedResult(request, 'protocol_unsupported', { stage: '能力探测', detail: `能力探测时出错（${errorName(err)}）` });
  }
  const known = caps && typeof caps === 'object' && !Array.isArray(caps) ? caps : null;
  if (known && known.available === false) {
    return blockedResult(request, known.errorCode ?? 'protocol_unsupported', { stage: known.errorStage ?? '能力探测', detail: known.detail ?? known.reason ?? known.errorMessage ?? null, nextStep: known.nextStep ?? null });
  }
  // client-required 但目标端没有可信的桌面侧会话列表：建会话之前就阻断，不调用 dispatch
  const desktop = known?.clientRequired;
  if (mode === CLIENT_REQUIRED && desktop && typeof desktop === 'object' && desktop.supported === false) {
    return blockedResult(request, 'client_visibility_unconfirmed', {
      stage: '能力探测',
      detail: desktop.detail ?? desktop.reason ?? '目标端没有可信的桌面侧会话列表，无法在发送前确认会话可见',
      nextStep: desktop.nextStep ?? null,
    });
  }

  let raw;
  try {
    raw = await adapter.dispatch(request, { onProgress, signal });
  } catch (err) {
    return applyVisibilityGate(failedFromError(request, err), mode);
  }
  let result;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.dispatchId !== request.dispatchId || normalizeAgentKey(raw.targetAgent) !== request.targetAgent || raw.workspace !== request.workspace) {
    // 冒认别的派发（或根本不是对象）：不采信它的内容；任务是否已经发出无法确认，按发出过处理，不要直接重发
    result = failedResult(request, 'adapter_error', {
      stage: '结果校验', taskSent: true,
      detail: '适配器返回的结果与这次派发对不上（派发 ID、目标 Agent 或工作区不一致，或不是对象）：不采信它的内容；任务是否已经发出无法确认，不要直接重发',
      nextStep: '打开目标客户端核对有没有多出来的会话，再决定是否重新发起；并把这个错误反馈给 Agent Board 的维护者',
    });
  } else {
    try {
      result = createDispatchResult({ ...raw, dispatchId: request.dispatchId, targetAgent: request.targetAgent, workspace: request.workspace });
    } catch (err) {
      result = failedResult(request, 'adapter_error', { stage: '结果校验', detail: '适配器返回的结果没有通过校验', taskSent: raw.taskSent === true });
    }
  }
  return applyVisibilityGate(result, mode);
}
