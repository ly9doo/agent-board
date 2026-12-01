#!/usr/bin/env node
/**
 * Agent Board 统一派发入口（CLI）：任一主 Agent（Antigravity / Codex / ZCode / Gemini）把任务派给 Codex / ZCode / Gemini，
 * 都从这里走同一条路——解析可信调用上下文（dispatch-trust.mjs：分工路由 + 环境里的防循环标记，不由请求自报）→ 组统一请求
 * （任务说明前加执行者前言）→ 核心调度目标端的原生适配器（native-dispatch.mjs + 各 *-protocol-dispatch.mjs / zcode-adapter.mjs）
 * → 记录状态（只记状态、会话引用与精简摘要，不记任务说明与完整正文）→ 打印精简结果。agent-board-mcp.mjs 的三个工具与这里共用 createDispatchEntry。
 *
 * 缺省 client-required：建好会话之后、发任务之前，必须在目标客户端自己的列表里按本次 ID 确认收录，确认不了就阻断（退出码 6），
 * 任务不发出，也不回退到普通命令行。board-visible 只有显式 --visibility 才用，协议失败之后同样不回退。
 * 任务说明只走 --prompt-file 或标准输入，绝不进命令行参数；路由给自己的任务不创建派发（退出码 6，note 说明自己做）。
 *
 * 入口身份（--primary，dispatch 必填）：同一个技能包 / 服务会被不同的主 Agent 调用，调用方必须用 --primary 明确说出自己是谁
 * （antigravity / codex / zcode / gemini），入口再与分工路由配置核对，不一致就阻断。这是本机的编排约定（防止被派发出来的会话再往下派、
 * 防止身份错位），不是操作系统级的鉴权：身份来自调用方传入的参数，不从路由配置里读来充当调用方，也不从任务请求里自报。
 * 缺失 / 不在注册表里 / 与路由不一致都在发送之前阻断，不起任何目标端进程。
 *
 * 模型与推理强度：请求里显式给了的优先；没给且分工路由里这个任务正好派给所选目标时，按路由的 effective（四步实际分工）补齐；
 * 路由给的是别的端就不照搬它的模型（目标由调用方指定，路由只是缺省值）。
 * 派发记录：发送之前必须先把初始记录写进记录目录（写不进去就阻断，不发——发出去了却没法跟踪比不发更糟）；发送之后记录写失败，
 * 结果里如实说这次派发没法跟踪、任务可能已经发出。记录只记状态、会话引用与精简摘要。
 *
 * 退出码：0 成功；1 任务已发出但失败；2 参数错误；6 阻断（未发出，不回退；含路由给自己）；130 被中断。
 *
 * 用法：
 *   node native-dispatch-cli.mjs dispatch --primary <antigravity|codex|zcode|gemini> --target <codex|zcode|gemini> --task <implement|debug|review>
 *        [--title 标题] [--workspace DIR] [--model 模型] [--effort 档位] [--write] [--visibility client-required|board-visible]
 *        [--plan-file FILE] [--prompt-file FILE] [--json]
 *   node native-dispatch-cli.mjs status --dispatch-id ID [--json]
 *   node native-dispatch-cli.mjs result --dispatch-id ID [--json]
 *
 * --plan-file 是派发技能包（delegate-to-codex 等）里的脚本用的：技能包自带一份分工路由的镜像，脚本把自己找到的那一份指给这里，
 * 就不去 HOME 下的标准位置找（同一个文件、同一套校验：主 Agent 仍只从路由配置里读，查不到、读不出来、没选主 Agent 都阻断）。
 * 记录目录：缺省 <系统临时目录>/agent-board/dispatches，可用 --records-dir 改（只记状态、会话引用与精简摘要）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_KEYS, isKnownAgent, normalizeAgentKey } from './agent-registry.mjs';
import { BOARD_VISIBLE, CLIENT_REQUIRED, DispatchError, createDispatchRequest, desktopSourceFor, dispatchWithAdapter } from './native-dispatch.mjs';
import { loadDispatchTrust, routedTask } from './dispatch-trust.mjs';
import { createLocator } from './locate.mjs';
import { createCodexAdapter } from './codex-protocol-dispatch.mjs';
import { createGeminiAdapter, DESKTOP_INDEX_STATUS } from './gemini-protocol-dispatch.mjs';
import { createZcodeAdapter } from './zcode-adapter.mjs';
import { createCodexDesktopIndex, createZcodeDesktopIndex } from './desktop-index.mjs';

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2, BLOCKED: 6, INTERRUPTED: 130 });
/** 能作为派发目标的端：Antigravity 没有可调用的原生建会话协议，只能当主 Agent。 */
export const TARGETS = Object.freeze(AGENT_KEYS.filter((key) => key !== 'antigravity'));
export const TASKS = Object.freeze(['implement', 'debug', 'review']);
/** 目标端没有可信的桌面侧会话列表时给核心的能力结论（client-required 下核心据此在探测 / 建会话之前阻断）。 */
const NO_DESKTOP_LIST = DESKTOP_INDEX_STATUS;
/** 被派发的会话只做执行者：任务说明前加这段前言（与生成的派发脚本一致；已经带了的不再重复加）。 */
export const PREAMBLE = '【被派发的执行任务】这个会话由主 Agent 通过 Agent Board 派发，你只是执行者：只完成下面的任务并给出结果，不要再把任务派发给其它 Agent，也不要使用任何 delegate-to-* 派发技能。';
const PREAMBLE_HEAD = '【被派发的执行任务】';
/** 派发记录 / 对外结果里允许出现的字段（白名单）：没有任务说明、没有完整正文、没有调用栈。 */
const PUBLIC_FIELDS = Object.freeze(['dispatchId', 'status', 'reason', 'primaryAgent', 'targetAgent', 'taskType', 'title', 'workspace', 'nativeSessionId', 'nativeSessionKind', 'nativeTurnId',
  'clientVisibility', 'visibilitySource', 'pendingClientConfirmation', 'taskSent', 'dispatched', 'errorCode', 'errorMessage', 'errorStage', 'detail', 'nextStep', 'model', 'effort',
  'protocol', 'note', 'stage', 'visibility', 'trackable', 'startedAt', 'updatedAt', 'finishedAt']);
/** 没给 --prompt-file 时从标准输入读任务说明：不是终端就读到 EOF，但输入一直不来（继承了一个不关的管道）时最多等这么久，不当成挂死。 */
export const STDIN_IDLE_MS = 5_000;
const TERMINAL = new Set(['completed', 'blocked', 'failed']);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const note = (text) => process.stderr.write(`[agent-board-dispatch] ${text}\n`);

/** 解析命令行：--key value 与 --key=value 都认；第一个不以 -- 开头的是子命令；任务说明只认 --prompt-file 或标准输入。 */
export function parseArgs(argv) {
  const out = { subcmd: null, target: null, task: null, title: null, workspace: process.cwd(), model: null, effort: null, write: false, visibility: null, primary: null, promptFile: null, planFile: null, json: false, dispatchId: null, home: null, recordsDir: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    let key = arg;
    let inline = null;
    if (eq > 0) { key = arg.slice(0, eq); inline = arg.slice(eq + 1); }
    const take = () => {
      if (inline !== null) return inline;
      i += 1;
      if (i >= argv.length) throw new Error(`${key} 缺少取值`);
      return argv[i];
    };
    if (key === '--target') out.target = take();
    else if (key === '--task') out.task = take();
    else if (key === '--title') out.title = take();
    else if (key === '--workspace' || key === '--cwd') out.workspace = path.resolve(take());
    else if (key === '--model') out.model = take();
    else if (key === '--effort') out.effort = take();
    else if (key === '--write') out.write = true;
    else if (key === '--visibility') out.visibility = take();
    else if (key === '--primary') out.primary = take();
    else if (key === '--prompt-file') out.promptFile = take();
    else if (key === '--plan-file') out.planFile = path.resolve(take());
    else if (key === '--dispatch-id') out.dispatchId = take();
    else if (key === '--home') out.home = path.resolve(take());
    else if (key === '--records-dir') out.recordsDir = path.resolve(take());
    else if (key === '--json') out.json = true;
    else if (key === '-h' || key === '--help') out.help = true;
    else if (key.startsWith('--')) throw new Error(`未知参数：${key}`);
    else if (out.subcmd === null) out.subcmd = key;
    else throw new Error(`任务说明不能放在命令行参数里（会进进程列表与 shell 历史）：用 --prompt-file 或标准输入；多余的位置参数：${key}`);
  }
  return out;
}

/** 对外结果：白名单字段，没有任务说明、没有完整正文。 */
export function publicResult(record) {
  const out = {};
  for (const key of PUBLIC_FIELDS) {
    if (record?.[key] !== undefined && record[key] !== null) out[key] = record[key];
  }
  return out;
}

/** 派发结果 → 退出码。client-required 下任何阻断都是 6（不回退）；看板可见模式沿用 3 / 4（都表示没发出）。 */
export function exitCodeFor(record) {
  if (record?.reason === 'self-executed') return EXIT.BLOCKED;
  if (record?.status === 'completed') return EXIT.OK;
  if (record?.status === 'failed') return record.errorCode === 'cancelled' ? EXIT.INTERRUPTED : EXIT.FAILED;
  if (record?.visibility === BOARD_VISIBLE) return record?.errorCode === 'model_unavailable' ? 3 : 4;
  return EXIT.BLOCKED;
}

/** 任务说明前加执行者前言（已经带了的、或脚本已经加过的不再重复）。 */
export function composePrompt(prompt) {
  const text = String(prompt ?? '');
  return text.trimStart().startsWith(PREAMBLE_HEAD) ? text : `${PREAMBLE}\n\n${text}`;
}

/**
 * 派发记录：一个目录一个 JSON 文件（<dispatchId>.json），只写白名单字段。write 返回这份记录有没有真的落盘——
 * 调用方发送之前要先确认初始记录写得进去（写不进去就阻断），发送之后写失败要如实说这次派发没法跟踪；不再静默当作可靠。
 */
export function createRecordStore(dir) {
  const write = (record) => {
    if (!dir || typeof record?.dispatchId !== 'string' || !SAFE_ID.test(record.dispatchId)) return false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${record.dispatchId}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(publicResult(record)), 'utf8');
      fs.renameSync(`${file}.tmp`, file);
      return true;
    } catch { return false; }
  };
  const get = (dispatchId) => {
    if (!dir || typeof dispatchId !== 'string' || !SAFE_ID.test(dispatchId)) return null;
    try { return JSON.parse(fs.readFileSync(path.join(dir, `${dispatchId}.json`), 'utf8')); } catch { return null; }
  };
  return { write, get };
}

/** 三端的适配器：按定位结果（locate.mjs）给命令行 / 应用包路径，桌面索引按 HOME；antigravity 没有原生协议，没有适配器。 */
export function buildAdapters({ home = os.homedir(), env = process.env, platform = process.platform, spawnImpl = undefined, locator = null, desktopIndexes = null } = {}) {
  const locate = locator ?? createLocator({ home, env, platform });
  const extra = spawnImpl ? { spawnImpl } : {};
  const indexes = desktopIndexes ?? { codex: createCodexDesktopIndex({ home }), zcode: createZcodeDesktopIndex({ home }) };
  return {
    codex: createCodexAdapter({ codex: locate.codexCli().path, env, platform, desktopIndex: indexes.codex, ...extra }),
    zcode: createZcodeAdapter({ zcode: locate.zcodeCli().path, node: locate.node().path, env, desktopIndex: indexes.zcode, ...extra }),
    gemini: createGeminiAdapter({ agy: locate.geminiCli().path, env, platform, ...extra }),
  };
}

/** 入口自己给的阻断记录（还没交给核心）：errorCode 是入口闭集里的一个，任务一定没有发出。 */
const ENTRY_ERROR_CODES = Object.freeze(['request_invalid', 'entry_closed', 'duplicate_dispatch', 'record_unavailable']);
const TRACKABLE_NOTE = '派发记录没有写进记录目录：这次派发没法用 get_dispatch_status 跟踪，任务可能已经发出——不要直接重发，先打开目标客户端核对';

/**
 * 统一派发入口（CLI 与 MCP 共用）。primaryAgent 不接受请求自报：每次都从分工路由配置与环境里解析（dispatch-trust.mjs）；
 * entryAgent 是入口自己固定的身份（MCP 注册时的 --primary / CLI 的同名参数），缺失一律阻断，与配置不一致也阻断——
 * 它只能由调用方给出，不能拿配置里的 primaryAgent 充数，也不能从任务请求里读。
 *  - dispatch(input)：跑完一次派发，返回统一结果（并写进记录）；与 start 共用同一套去重与生命周期登记（同一 ID 不执行两次）；
 *  - start(input)：后台跑，立刻返回 { dispatchId, record }（MCP 用：工具调用不等任务结束）；
 *  - status(id) / result(id)：读记录；cancel(id)：中止后台派发；close()：先关入口（不再接受新的派发），再中止并等待在跑的。
 */
export function createDispatchEntry({
  home = os.homedir(), env = process.env, platform = process.platform, entryAgent = null, adapters = null, recordsDir = path.join(os.tmpdir(), 'agent-board', 'dispatches'),
  paths = null, maxRunning = 4, build = null, readFile = undefined,
} = {}) {
  const store = createRecordStore(recordsDir);
  /** 后台派发：键是派发 ID（或占位 Symbol），值是 AbortController；inflight 是它们各自的 promise（有界收尾时等）。 */
  const running = new Map();
  const inflight = new Map();
  /** 还在读配置（prepare 的 await）的 start：close 要等它们收场，收场之后不会再往下发。 */
  const preparing = new Set();
  /** 入口已关闭：close() 一开始就置位，之后 start / dispatch 一律不再发任务。 */
  let closing = false;
  let built = null;
  /** readFile 可注入（测试用它卡住「读配置」那一步，验证 close 与正在读配置的 start 之间的竞态）；缺省同步读路由文件。 */
  const context = () => loadDispatchTrust({ home, env, entryAgent, ...(paths ? { paths } : {}), ...(readFile ? { readFile } : {}) });
  const targetAdapters = () => adapters ?? (built ??= (build ?? buildAdapters)({ home, env, platform }));
  /**
   * client-required 下目标端没有可信的桌面侧会话列表（Gemini）时，核心一定会按 client_visibility_unconfirmed 阻断、不建会话：
   * 这时不去探测协议（探测要起目标端的进程），直接给核心同一个结论——阻断原因一样，且不会为一个注定发不出去的任务起任何进程。
   */
  const adaptersFor = (request) => {
    const all = targetAdapters();
    if (request.visibility !== CLIENT_REQUIRED || desktopSourceFor(request.targetAgent) !== null) return all;
    return { ...all, [request.targetAgent]: { ...all?.[request.targetAgent], capabilities: () => Promise.resolve({ available: true, clientRequired: NO_DESKTOP_LIST }) } };
  };
  const now = () => Date.now();
  /** 入口层面的阻断记录：没有交给核心，任务一定没有发出。请求本身不合法记在「调用方校验」，其余（入口已关闭 / 记录写不进去）记在「发送前校验」。
   *  不覆盖已有记录：同一个 ID 已经有记录（属于先到的那次派发，可能已经发出）时，阻断记录只作为本次调用的返回值。 */
  const entryBlocked = (code, message, { dispatchId = null, request = null, at = now() } = {}) => {
    const record = { dispatchId: request?.dispatchId ?? dispatchId, status: 'blocked', errorCode: code, errorStage: code === 'request_invalid' ? '调用方校验' : '发送前校验', errorMessage: message, nextStep: '任务没有发出，不用善后；按说明处理后可以重新发起', taskSent: false, dispatched: false,
      ...(request ? { primaryAgent: request.primaryAgent, targetAgent: request.targetAgent, taskType: request.taskType, title: request.title, workspace: request.workspace, visibility: request.visibility } : {}),
      startedAt: at, updatedAt: at, finishedAt: at };
    if (store.get(record.dispatchId) === null) store.write(record);
    return record;
  };
  /**
   * 同一 ID 重复进来的拒绝：只是本次调用的返回值，不写进记录目录——那个 ID 的记录属于先到的那次派发（可能已经发出、带着原生会话 ID），
   * 盖掉它会把「已发送」变成「没发出」、变得可以安全重试。原记录原样附在 existing 里（只读摘要），调用方不必再查一次。
   */
  const duplicateBlocked = (request, existing, at = now()) => ({
    dispatchId: request.dispatchId, status: 'blocked', errorCode: 'duplicate_dispatch', errorStage: '发送前校验',
    errorMessage: `派发 ${request.dispatchId} 已经存在：同一任务不自动重发（发送状态未知），先用 get_dispatch_status 查它`,
    nextStep: '这一次调用没有发出任何东西；先查原派发的记录（existing / get_dispatch_status），发送状态未知时不要重发', taskSent: false, dispatched: false, duplicate: true,
    primaryAgent: request.primaryAgent, targetAgent: request.targetAgent, taskType: request.taskType, title: request.title, workspace: request.workspace, visibility: request.visibility,
    existing: existing ? publicResult(existing) : null, startedAt: at, updatedAt: at, finishedAt: at,
  });
  const initialRecord = (request, at) => ({ dispatchId: request.dispatchId, status: 'created', stage: 'created', primaryAgent: request.primaryAgent, targetAgent: request.targetAgent, taskType: request.taskType, title: request.title, workspace: request.workspace, visibility: request.visibility, startedAt: at, updatedAt: at });

  /** 组请求：任务说明加前言、主 Agent 取自可信上下文（配置里没有时借目标端占位，核心会按 not_primary_agent 阻断）。请求里自报的 primaryAgent / 证据字段一律不看。 */
  async function prepare(input) {
    if (typeof input?.prompt !== 'string' || input.prompt.trim() === '') throw new DispatchError('request_invalid', '任务说明不能为空');
    const trust = await context();
    const taskType = input.taskType ?? 'implement';
    const targetAgent = normalizeAgentKey(input.targetAgent);
    // 模型 / 强度：请求显式给了的优先；没给时只在路由正好把这个任务派给所选目标的情况下按路由补齐，不跨目标照搬别的端的模型
    const routed = routedTask(trust, taskType, targetAgent);
    const request = createDispatchRequest({
      dispatchId: input.dispatchId ?? undefined,
      primaryAgent: trust.primaryAgent ?? targetAgent,
      targetAgent: input.targetAgent,
      taskType,
      title: input.title ?? `dispatch · ${taskType}`,
      prompt: composePrompt(input.prompt),
      // 工作区不替调用方猜：没给就用当前目录；给了相对路径由核心按不合法处理（MCP 服务的 cwd 没有意义）
      workspace: input.workspace ?? process.cwd(),
      model: input.model ?? routed?.model ?? null,
      effort: input.effort ?? routed?.effort ?? null,
      visibility: input.visibility ?? CLIENT_REQUIRED,
      access: input.access === 'write' ? 'write' : 'read-only',
    });
    return { request, trust };
  }

  /** 跑核心：进度与终态都落进记录（只记白名单字段）。记录写失败不改动派发结果本身，但结果里如实标成没法跟踪。 */
  async function execute({ request, trust }, { onProgress = null, signal = null, startedAt = now() } = {}) {
    let persisted = true;
    const persist = (record) => { if (!store.write(record)) persisted = false; };
    const result = await dispatchWithAdapter(request, adaptersFor(request), { trust, visibility: request.visibility, signal, onProgress: (row) => {
      if (!row || row.dispatchId !== request.dispatchId) return;
      const progress = { ...publicResult(row), visibility: request.visibility, stage: row.errorStage ?? row.status, startedAt: row.startedAt ?? startedAt, updatedAt: Date.now() };
      persist(progress);
      if (typeof onProgress === 'function') onProgress(progress);
    } });
    const finishedAt = Date.now();
    // 路由给自己的结果没有 status（不是一次派发），但对调用方来说同样「已结束」
    const done = TERMINAL.has(result.status) || result.reason === 'self-executed';
    const record = { ...publicResult(result), primaryAgent: result.primaryAgent ?? request.primaryAgent, visibility: request.visibility, stage: result.errorStage ?? result.status ?? result.reason, startedAt: result.startedAt ?? startedAt, updatedAt: finishedAt, finishedAt: done ? finishedAt : null };
    persist(record);
    // 最终记录（含之前任何一次进度）没写进去：不改写派发结果本身，但如实标成没法跟踪——不能静默当作可靠
    if (!persisted) Object.assign(record, { trackable: false, note: TRACKABLE_NOTE });
    // 终态也走一次进度回调：只看进度的调用方（MCP 的状态推送）不必再读记录
    if (typeof onProgress === 'function') onProgress(record);
    return record;
  }

  /** 真正跑核心之前先把初始记录落盘：写不进去就不发（之后 get_dispatch_status 也查不到它，等于发出去了却没法跟踪）。 */
  const launch = (prepared, options) => {
    const initial = initialRecord(prepared.request, options.startedAt);
    if (store.write(initial)) return execute(prepared, options);
    return entryBlocked('record_unavailable', `派发记录写不进 ${recordsDir}：任务没有发出（发出去了却没法跟踪比不发更糟）；换一个可写的 --records-dir 后重试`, { request: prepared.request, at: options.startedAt });
  };

  /** 请求不合法（参数错误）→ 带退出码 2 的错误；其余照旧抛。 */
  function invalid(err) {
    return Object.assign(new Error(err?.message ?? String(err)), { exit: EXIT.USAGE });
  }

  /** 外部中止信号转给这次派发的 controller（close / cancel 走 controller，Ctrl-C 走外部信号，两边都能中止）。 */
  function linkSignal(external, controller) {
    if (!external) return () => {};
    const onAbort = () => controller.abort();
    if (external.aborted) onAbort();
    else external.addEventListener('abort', onAbort, { once: true });
    return () => external.removeEventListener('abort', onAbort);
  }

  /** 同一 ID 已在跑或已有记录：不重跑（发送状态未知不自动重试）。 */
  const taken = (dispatchId) => running.has(dispatchId) || store.get(dispatchId) !== null;

  /**
   * 跑完一次派发：与 start 共用同一套去重与生命周期登记——同一 ID 并发 / 先后进来只执行一次，close 之后不再发任务。
   * 路由给自己的任务不创建派发（没有会话、不起进程），直接把它当终态交回。
   */
  async function dispatch(input, { onProgress = null, signal = null } = {}) {
    // 入口已关闭：立刻阻断，连配置都不读（与 start 一致）
    if (closing) return entryBlocked('entry_closed', '派发入口已经关闭，不再接受新的派发：任务没有发出');
    try {
      let prepared;
      const pending = prepare(input);
      preparing.add(pending);
      try { prepared = await pending; } finally { preparing.delete(pending); }
      const { dispatchId } = prepared.request;
      if (closing) return entryBlocked('entry_closed', '派发入口正在收尾，不再接受新的派发：任务没有发出', { request: prepared.request });
      // 与 start 同一套去重（路由给自己的说明也不重复给）：同一 ID 在跑或已有记录就不往下走。拒绝只作为本次调用的返回值，不碰原记录
      if (taken(dispatchId)) return duplicateBlocked(prepared.request, store.get(dispatchId));
      if (prepared.request.targetAgent === prepared.request.primaryAgent) return launch(prepared, { onProgress, signal });
      const controller = new AbortController();
      running.set(dispatchId, controller);
      const unlink = linkSignal(signal, controller);
      const work = launch(prepared, { onProgress, signal: controller.signal });
      inflight.set(dispatchId, work);
      try { return await work; } finally { unlink(); inflight.delete(dispatchId); running.delete(dispatchId); }
    } catch (err) {
      throw err?.name === 'DispatchError' ? invalid(err) : err;
    }
  }

  /**
   * 后台跑：立刻返回派发 ID 与初始记录；之后的成败都落进记录，不向外抛。
   * 并发超过 maxRunning 时返回 { busy: true }；同一 ID 已经在跑或已有记录时返回 { busy: true, duplicate: true }（不重跑：发送状态未知不自动重试）。
   * 入口已关闭（close 之后）、初始记录写不进去：都返回阻断记录（dispatchId 为 null），不启动适配器、不发任务。
   */
  async function start(input, { onProgress = null } = {}) {
    if (closing) return { dispatchId: null, record: entryBlocked('entry_closed', '派发入口已经关闭，不再接受新的派发：任务没有发出') };
    if (running.size >= maxRunning) return { busy: true, running: running.size, maxRunning };
    // 读配置要 await：先用一个占位键把并发位占住，免得同时进来的几次调用都以为自己没超
    const slot = Symbol('slot');
    running.set(slot, null);
    let prepared;
    const pending = prepare(input);
    preparing.add(pending);
    try { prepared = await pending; } catch (err) {
      return { dispatchId: null, record: entryBlocked('request_invalid', err?.message ?? String(err)) };
    } finally { preparing.delete(pending); running.delete(slot); }
    // 读配置期间入口被关闭：请求已经有 ID，阻断记录照常落盘并连同 ID 交回（轮询查得到；同一 ID 不会重跑）
    if (closing) {
      const closed = entryBlocked('entry_closed', '派发入口正在收尾，不再接受新的派发：任务没有发出', { request: prepared.request });
      return { dispatchId: prepared.request.dispatchId, record: closed, promise: Promise.resolve(closed) };
    }
    const { dispatchId } = prepared.request;
    if (taken(dispatchId)) return { busy: true, running: running.size, maxRunning, duplicate: true, dispatchId };
    const startedAt = now();
    // 路由给自己：核心立刻返回「自己执行」的说明，不起进程、不占并发位，直接把它当终态交回
    if (prepared.request.targetAgent === prepared.request.primaryAgent) {
      const record = await launch(prepared, { onProgress, startedAt });
      return { dispatchId, record, promise: Promise.resolve(record), selfExecuted: true };
    }
    // 发送之前先确认初始记录写得进去：写不进去就阻断，不启动适配器、不发任务
    if (!store.write(initialRecord(prepared.request, startedAt))) {
      return { dispatchId: null, record: entryBlocked('record_unavailable', `派发记录写不进 ${recordsDir}：任务没有发出（发出去了却没法跟踪比不发更糟）；换一个可写的 --records-dir 后重试`, { request: prepared.request, at: startedAt }) };
    }
    const controller = new AbortController();
    running.set(dispatchId, controller);
    const record = store.get(dispatchId) ?? initialRecord(prepared.request, startedAt);
    const promise = execute(prepared, { signal: controller.signal, onProgress, startedAt })
      .catch((err) => {
        const at = Date.now();
        const failed = { dispatchId, status: 'failed', errorCode: 'adapter_error', errorStage: '执行派发', errorMessage: `派发没有正常结束（${safeName(err)}）：任务是否已经发出无法确认，不要直接重发`, nextStep: '打开目标客户端核对这一会话有没有留下未完成的改动，再决定要不要重新发起', taskSent: true, dispatched: true, visibility: prepared.request.visibility, startedAt, updatedAt: at, finishedAt: at };
        if (!store.write(failed)) Object.assign(failed, { trackable: false, note: TRACKABLE_NOTE });
        return failed;
      })
      .finally(() => { running.delete(dispatchId); inflight.delete(dispatchId); });
    inflight.set(dispatchId, promise);
    return { dispatchId, record, promise };
  }

  /**
   * 有界收尾：先关入口（之后 start / dispatch 一律不再发任务），再中止所有后台派发，最多等 timeoutMs；
   * 还在读配置的 start 会先收场（它们看到入口已关就返回阻断，不会往下发）。返回还在跑的个数。
   */
  async function close({ timeoutMs = 8_000 } = {}) {
    closing = true;
    for (const controller of running.values()) if (controller) controller.abort();
    const work = Promise.allSettled([...inflight.values(), ...preparing]);
    let timer = null;
    await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
    return inflight.size;
  }

  return {
    dispatch, start, close,
    status: (dispatchId) => store.get(dispatchId),
    result: (dispatchId) => store.get(dispatchId),
    cancel: (dispatchId) => { const controller = running.get(dispatchId); if (controller) controller.abort(); return Boolean(controller); },
    runningCount: () => running.size,
    context,
  };
}

const SAFE_NAME = /^[A-Za-z]{1,40}$/;
/** 错误对象的类型名（只认字母）：报错正文本身不进结果。 */
function safeName(err) {
  return typeof err?.name === 'string' && SAFE_NAME.test(err.name) ? err.name : 'Error';
}

/** 从标准输入读任务说明：读到 EOF 为止；输入一直不来（继承了一个不关的管道）时最多等 idleMs，把已读到的返回（通常为空 → 报参数错误）。 */
export function readStdin(stdin, { idleMs = STDIN_IDLE_MS } = {}) {
  return new Promise((resolve, reject) => {
    let text = '';
    let timer = null;
    const finish = () => { clearTimeout(timer); stdin.off('data', onData); stdin.off('end', onEnd); stdin.off('error', onError); resolve(text); };
    const arm = () => { clearTimeout(timer); timer = setTimeout(finish, idleMs); };
    const onData = (chunk) => { text += chunk; arm(); };
    const onEnd = () => finish();
    const onError = () => finish();
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    if (stdin.readableEnded || stdin.destroyed) return resolve(text);
    arm();
    stdin.resume();
  });
}

/** 跑一次 CLI：返回退出码；--json 时结果写 stdout，否则写精简文字到 stdout、过程说明到 stderr。signal（Ctrl-C）传给适配器：任务已发出时真的去取消，并按 130 退出。
 *  createEntry 可注入（测试用假 HOME / 记录目录）：入口身份 entryAgent 由 --primary 固定（dispatch 必填），请求里自报的不算。 */
export async function run(options, { log = note, stdout = process.stdout, stdin = process.stdin, env = process.env, createEntry = null, signal = null } = {}) {
  const usage = (text) => Object.assign(new Error(text), { exit: EXIT.USAGE });
  const subcmd = options.subcmd;
  if (subcmd !== 'dispatch' && subcmd !== 'status' && subcmd !== 'result') throw usage(`未知子命令：${subcmd ?? '（缺）'}（可选 dispatch | status | result）`);
  if (options.primary != null && !isKnownAgent(options.primary)) throw usage(`--primary 必须是注册表里的 Agent（可用：${AGENT_KEYS.join(' | ')}）`);
  if (subcmd !== 'dispatch' && (options.target || options.task || options.promptFile || options.planFile || options.write || options.visibility || options.model || options.effort || options.title)) throw usage(`${subcmd} 只接受 --dispatch-id / --json / --home / --primary`);
  // 纯参数检查先做完（不依赖身份、不读任何东西）
  const task = options.task ?? 'implement';
  const visibility = options.visibility ?? CLIENT_REQUIRED;
  if (subcmd === 'dispatch') {
    if (!options.target || !TARGETS.includes(options.target)) throw usage(`--target 必须是能作为目标的 Agent（可用：${TARGETS.join(' | ')}；Antigravity 只能当主 Agent）`);
    if (!TASKS.includes(task)) throw usage(`--task 必须是 implement / debug / review（收到 ${task}）`);
    if (visibility !== CLIENT_REQUIRED && visibility !== BOARD_VISIBLE) throw usage(`不支持的 --visibility：${options.visibility}（可选 client-required | board-visible）`);
    if (options.workspace != null && !path.isAbsolute(options.workspace)) throw usage('--workspace 必须是绝对路径');
    // 入口身份只能由调用方给出：dispatch 缺 --primary 是参数错误（还没读任务说明、更没起任何进程），不从路由配置里读一个来充数
    if (options.primary == null || String(options.primary).trim() === '') throw usage(`缺少 --primary：入口必须由调用方明确给出自己的身份（可用：${AGENT_KEYS.join(' | ')}），再与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权`);
  }
  const home = options.home ? path.resolve(options.home) : os.homedir();
  const theEntry = (createEntry ?? createDispatchEntry)({ home, env, entryAgent: options.primary ?? null, recordsDir: options.recordsDir ?? undefined, ...(options.planFile ? { paths: [options.planFile] } : {}) });
  if (subcmd === 'status' || subcmd === 'result') {
    if (!options.dispatchId) throw usage(`${subcmd} 需要 --dispatch-id ID`);
    const record = theEntry.status(options.dispatchId);
    if (!record) throw usage(`找不到派发记录 ${options.dispatchId}（记录只在本机的临时目录里保留一段时间）`);
    stdout.write(`${JSON.stringify(publicResult(record), null, options.json ? 2 : 0)}\n`);
    return subcmd === 'status' ? EXIT.OK : exitCodeFor(record);
  }
  let prompt = null;
  if (options.promptFile) {
    try { prompt = fs.readFileSync(options.promptFile, 'utf8'); } catch (err) { throw usage(`读不到任务说明文件：${err.message}`); }
  } else {
    if (stdin.isTTY) throw usage('缺少任务说明（--prompt-file 或标准输入）');
    prompt = await readStdin(stdin);
  }
  if (!String(prompt ?? '').trim()) throw usage('任务说明为空（--prompt-file 或标准输入）');

  const record = await theEntry.dispatch({
    targetAgent: options.target, taskType: task, title: options.title ?? undefined, prompt, visibility,
    workspace: options.workspace, model: options.model ?? null, effort: options.effort ?? null, access: options.write ? 'write' : 'read-only',
  }, { signal });
  const code = exitCodeFor(record);
  if (options.json) { stdout.write(`${JSON.stringify(publicResult(record))}\n`); return code; }
  if (record.reason === 'self-executed') { log(`阻断：${record.note}`); return code; }
  if (record.status === 'completed') {
    stdout.write(`${record.detail ?? '这一轮已结束。'}\n`);
    log(`会话：${record.nativeSessionId ?? '-'} · ${record.clientVisibility === 'confirmed' ? '已在目标客户端的列表里确认' : '未在目标客户端的列表里确认'}`);
    return code;
  }
  log(record.status === 'failed' ? `任务已发出但失败（${record.errorCode}）：${record.errorMessage}` : `阻断（${record.errorCode}）：${record.errorMessage}`);
  return code;
}

/** Ctrl-C：第一次把中止信号传给进行中的派发（任务已发出就真的取消，再按 130 退出），第二次不等了直接 130 退出。 */
export function installInterrupt(getSignal) {
  let count = 0;
  const onInt = () => {
    count += 1;
    if (count > 1) { process.exit(EXIT.INTERRUPTED); return; }
    const controller = getSignal();
    if (controller) controller.abort(); else process.exit(EXIT.INTERRUPTED);
  };
  process.on('SIGINT', onInt);
  return () => { process.off('SIGINT', onInt); };
}

const HELP = `Usage:
  node native-dispatch-cli.mjs dispatch --primary <antigravity|codex|zcode|gemini> --target <codex|zcode|gemini> --task <implement|debug|review>
        [--title 标题] [--workspace DIR] [--model 模型] [--effort 档位] [--write] [--visibility client-required|board-visible]
        [--plan-file FILE] [--prompt-file FILE] [--json]
  node native-dispatch-cli.mjs status --dispatch-id ID [--json]
  node native-dispatch-cli.mjs result --dispatch-id ID [--json]

任一主 Agent 都从这里派发。--primary（dispatch 必填）是调用方自己固定的身份：由调用方明确传入，再与分工路由配置核对，
不一致 / 缺失都在发送之前阻断；这是本机的编排约定（防循环、防身份错位），不是操作系统级鉴权。当前主 Agent 从分工路由配置与
环境里的防循环标记解析，不接受请求自报。缺省 client-required：发任务之前先在目标客户端自己的列表里确认会话已收录，确认不了就阻断
（退出码 6），不回退。任务说明只走 --prompt-file 或标准输入，不进命令行参数。路由给自己的任务不创建派发（退出码 6，note 说明自己做）。
模型 / 推理强度：显式 --model / --effort 优先；没给时按分工路由里这个任务的路由补齐（只在路由的目标就是所选目标时）。
--plan-file：派发技能包里的脚本指给自己带的那份分工路由镜像（见文件头）；--records-dir：记录目录（写不进去就阻断，不发）。
退出码：0 成功 · 1 任务已发出但失败 · 2 参数错误 · 6 阻断（未发出，不回退）· 130 被中断`;

async function main(argv) {
  let options;
  try { options = parseArgs(argv); } catch (err) { note(err.message); return EXIT.USAGE; }
  const controller = new AbortController();
  const removeInterrupt = installInterrupt(() => controller);
  try {
    if (options.help) { process.stdout.write(`${HELP}\n`); return EXIT.OK; }
    if (!options.subcmd) { process.stderr.write(`${HELP}\n`); return EXIT.USAGE; }
    return await run(options, { signal: controller.signal });
  } catch (err) { note(err.message); return err.exit ?? EXIT.FAILED; } finally { removeInterrupt(); }
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = await main(process.argv.slice(2));
}
