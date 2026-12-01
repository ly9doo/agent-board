/**
 * 统一 Agent 注册表：Agent Board 认识哪些 Agent、各自的标签、能力与派发入口，以及派发结果里允许出现的阻断原因码。
 *
 * 这里只有静态元数据，不读任何文件、不执行任何命令。某一端此刻能不能派发（命令行在不在、协议通不通、
 * 会话有没有进客户端的列表）由各端的原生会话适配器在运行时探测（见 native-dispatch.mjs 与各 *-protocol-dispatch.mjs）。
 * 首页的 Agent 列、向导的环境扫描、共享记忆配置的校验都从这里取集合：新增一端只改这里。
 *
 * 四端完全同级，都可以被选为主 Agent；差别只在「能不能作为派发目标」和「当主 Agent 时从哪个入口派发」：
 *  - Antigravity：没有可调用的原生建会话协议，只能当主 Agent，不能被虚构成已满足 client-required 的目标端。
 *  - Codex / ZCode：桌面端自带 app-server 协议，能原生建线程 / 会话。
 *  - Gemini：靠内置 agy 的 ACP 建会话，ACP 会话是否进入 Gemini 客户端的会话列表要运行时探测，探测不出结论就阻断。
 */

export const AGENT_KEYS = Object.freeze(['antigravity', 'codex', 'zcode', 'gemini']);
const AGENT_KEY_SET = new Set(AGENT_KEYS);

export const AGENT_LABELS = Object.freeze({ antigravity: 'Antigravity', codex: 'Codex', zcode: 'ZCode', gemini: 'Gemini' });

/** 可换执行 Agent 的三个任务（与 setup-wizard.mjs / memory-config.mjs 的 TASK_KEYS 一致）；「理解需求与统筹」固定由主 Agent 自己做。 */
export const TASK_KEYS = Object.freeze(['implement', 'debug', 'review']);

/** 原生会话的类型：Gemini 客户端叫 conversation，Codex app-server 叫 thread，ZCode app-server 叫 session。 */
export const SESSION_KINDS = Object.freeze(['conversation', 'thread', 'session']);

/** 主 Agent 当派发方时的入口：plugin = Antigravity 插件目录里的派发技能；skills = ~/.agents/skills 下的派发技能；mcp = 本地 MCP 工具（agent-board-mcp.mjs）。 */
export const DISPATCH_ENTRIES = Object.freeze(['plugin', 'skills', 'mcp']);

/**
 * 各端的静态能力。target / protocol / sessionKind 是「设计上有没有原生会话协议」，不是「此刻可用」；
 * probe 为 true 的一端每次派发前都必须探测，探测没有明确结论时按阻断处理。
 */
export const AGENT_CAPABILITIES = Object.freeze({
  antigravity: Object.freeze({
    label: AGENT_LABELS.antigravity, primary: true, target: false, protocol: null, sessionKind: null, entry: 'plugin', probe: false,
    note: 'Antigravity 没有可调用的原生建会话协议：可以当主 Agent，但不能作为 client-required 的派发目标',
  }),
  codex: Object.freeze({
    label: AGENT_LABELS.codex, primary: true, target: true, protocol: 'codex-app-server', sessionKind: 'thread', entry: 'skills', probe: false,
    note: '通过 Codex app-server 协议原生建线程（thread）；thread/list 只证明 app-server 自己的存储，桌面端列表要另有可信依据，否则 client-required 在发送前阻断',
  }),
  zcode: Object.freeze({
    label: AGENT_LABELS.zcode, primary: true, target: true, protocol: 'zcode-app-server', sessionKind: 'session', entry: 'skills', probe: false,
    note: '通过 ZCode app-server --stdio 协议原生建会话（session）；session/list 只证明 app-server 自己的存储，桌面端列表要另有可信依据，否则 client-required 在发送前阻断',
  }),
  gemini: Object.freeze({
    label: AGENT_LABELS.gemini, primary: true, target: true, protocol: 'gemini-acp', sessionKind: 'conversation', entry: 'mcp', probe: true,
    note: '通过 Gemini.app 内置 agy 的 ACP 建会话；agy conversations list 只是 CLI 自己的会话库，不能证明会话进了 Gemini 客户端的列表——没有可信的桌面侧列表时 client-required 一律在发送前阻断，任务不发出',
  }),
});

/**
 * 派发结果里允许出现的阻断 / 失败原因码（封闭集合）与一句中文说明。
 * 适配器与 native-dispatch.mjs 的统一闸门只能用这些码；页面与 MCP 按码给下一步提示，说明文字可以替换但码不变。
 */
export const ERROR_CODES = Object.freeze({
  request_invalid: '派发请求不合法',
  not_primary_agent: '当前调用方不是主 Agent，或已在被派发的会话里，不允许派发',
  adapter_missing: 'Agent Board 没有这一端的原生会话适配器',
  cli_missing: '目标 Agent 的命令行或应用包不存在',
  protocol_unsupported: '目标端的原生会话协议不可用',
  auth_unavailable: '目标端未登录或认证不可用',
  model_unavailable: '指定的模型在目标端不可选',
  conversation_not_persisted: '原生会话没有进入目标客户端的会话列表',
  native_session_missing: '适配器没有返回原生会话 ID',
  client_visibility_unconfirmed: '无法确认原生会话出现在目标客户端的列表里',
  dispatch_failed: '任务发送或执行失败',
  timeout: '等待目标端响应超时',
  cancelled: '这次派发被调用方中止',
  adapter_error: '原生会话适配器内部错误',
});

/**
 * 把外部传入的 Agent 名规范化为注册表里的键：忽略大小写与首尾空白；不认识、空值、非字符串一律返回 null（不抛错，由调用方决定是否报错）。
 */
export function normalizeAgentKey(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return AGENT_KEY_SET.has(key) ? key : null;
}

export function isKnownAgent(value) {
  return normalizeAgentKey(value) !== null;
}
