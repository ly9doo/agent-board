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
 * 退出码：0 成功；1 任务已发出但失败；2 参数错误；6 阻断（未发出，不回退；含路由给自己）；130 被中断。
 *
 * 用法：
 *   node native-dispatch-cli.mjs dispatch --target <codex|zcode|gemini> --task <implement|debug|review> [--title 标题] [--workspace DIR]
 *        [--model 模型] [--effort 档位] [--write] [--visibility client-required|board-visible] [--primary <agent>] [--plan-file FILE] [--prompt-file FILE] [--json]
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
import { AGENT_KEYS, isKnownAgent } from './agent-registry.mjs';
import { BOARD_VISIBLE, CLIENT_REQUIRED, DispatchError, createDispatchRequest, desktopSourceFor, dispatchWithAdapter } from './native-dispatch.mjs';
import { loadDispatchTrust } from './dispatch-trust.mjs';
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
  'protocol', 'note', 'stage', 'visibility', 'startedAt', 'updatedAt', 'finishedAt']);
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

/** 派发记录：一个目录一个 JSON 文件（<dispatchId>.json），只写白名单字段；写不进去也不影响派发本身。 */
export function createRecordStore(dir) {
  const write = (record) => {
    if (!dir || typeof record?.dispatchId !== 'string' || !SAFE_ID.test(record.dispatchId)) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${record.dispatchId}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(publicResult(record)), 'utf8');
      fs.renameSync(`${file}.tmp`, file);
    } catch { /* 记录写不进去不影响派发 */ }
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

/**
 * 统一派发入口（CLI 与 MCP 共用）。primaryAgent 不接受请求自报：每次都从分工路由配置与环境里解析（dispatch-trust.mjs）；
 * entryAgent 是入口自己固定的身份（MCP 注册时的 --primary / CLI 的 --primary），与配置不一致就阻断。
 *  - dispatch(input)：跑完一次派发，返回统一结果（并写进记录）；
 *  - start(input)：后台跑，立刻返回 { dispatchId, record }（MCP 用：工具调用不等任务结束）；
 *  - status(id) / result(id)：读记录；cancel(id)：中止后台派发。
 */
export function createDispatchEntry({
  home = os.homedir(), env = process.env, platform = process.platform, entryAgent = null, adapters = null, recordsDir = path.join(os.tmpdir(), 'agent-board', 'dispatches'),
  paths = null, maxRunning = 4, build = null,
} = {}) {
  const store = createRecordStore(recordsDir);
  /** 后台派发：键是派发 ID（或占位 Symbol），值是 AbortController；inflight 是它们各自的 promise（有界收尾时等）。 */
  const running = new Map();
  const inflight = new Map();
  let built = null;
  const context = () => loadDispatchTrust({ home, env, entryAgent, ...(paths ? { paths } : {}) });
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

  /** 组请求：任务说明加前言、主 Agent 取自可信上下文（配置里没有时借目标端占位，核心会按 not_primary_agent 阻断）。请求里自报的 primaryAgent / 证据字段一律不看。 */
  async function prepare(input) {
    if (typeof input?.prompt !== 'string' || input.prompt.trim() === '') throw new DispatchError('request_invalid', '任务说明不能为空');
    const trust = await context();
    const request = createDispatchRequest({
      dispatchId: input.dispatchId ?? undefined,
      primaryAgent: trust.primaryAgent ?? input.targetAgent,
      targetAgent: input.targetAgent,
      taskType: input.taskType ?? 'implement',
      title: input.title ?? `dispatch · ${input.taskType ?? 'implement'}`,
      prompt: composePrompt(input.prompt),
      // 工作区不替调用方猜：没给就用当前目录；给了相对路径由核心按不合法处理（MCP 服务的 cwd 没有意义）
      workspace: input.workspace ?? process.cwd(),
      model: input.model ?? null,
      effort: input.effort ?? null,
      visibility: input.visibility ?? CLIENT_REQUIRED,
      access: input.access === 'write' ? 'write' : 'read-only',
    });
    return { request, trust };
  }

  /** 跑核心：进度与终态都落进记录（只记白名单字段）。 */
  async function execute({ request, trust }, { onProgress = null, signal = null } = {}) {
    const startedAt = Date.now();
    const result = await dispatchWithAdapter(request, adaptersFor(request), { trust, visibility: request.visibility, signal, onProgress: (row) => {
      if (!row || row.dispatchId !== request.dispatchId) return;
      const progress = { ...publicResult(row), visibility: request.visibility, stage: row.errorStage ?? row.status, startedAt: row.startedAt ?? startedAt, updatedAt: Date.now() };
      store.write(progress);
      if (typeof onProgress === 'function') onProgress(progress);
    } });
    const finishedAt = Date.now();
    // 路由给自己的结果没有 status（不是一次派发），但对调用方来说同样「已结束」
    const done = TERMINAL.has(result.status) || result.reason === 'self-executed';
    const record = { ...publicResult(result), primaryAgent: result.primaryAgent ?? request.primaryAgent, visibility: request.visibility, stage: result.errorStage ?? result.status ?? result.reason, startedAt: result.startedAt ?? startedAt, updatedAt: finishedAt, finishedAt: done ? finishedAt : null };
    store.write(record);
    // 终态也走一次进度回调：只看进度的调用方（MCP 的状态推送）不必再读记录
    if (typeof onProgress === 'function') onProgress(record);
    return record;
  }

  /** 请求不合法（参数错误）→ 带退出码 2 的错误；其余照旧抛。 */
  function invalid(err) {
    return Object.assign(new Error(err?.message ?? String(err)), { exit: EXIT.USAGE });
  }

  async function dispatch(input, { onProgress = null, signal = null } = {}) {
    try {
      return await execute(await prepare(input), { onProgress, signal });
    } catch (err) {
      throw err?.name === 'DispatchError' ? invalid(err) : err;
    }
  }

  /**
   * 后台跑：立刻返回派发 ID 与初始记录；之后的成败都落进记录，不向外抛。
   * 并发超过 maxRunning 时返回 { busy: true }；同一 ID 已经在跑或已有记录时返回 { busy: true, duplicate: true }（不重跑：发送状态未知不自动重试）。
   */
  async function start(input, { onProgress = null } = {}) {
    if (running.size >= maxRunning) return { busy: true, running: running.size, maxRunning };
    // 读配置要 await：先用一个占位键把并发位占住，免得同时进来的几次调用都以为自己没超
    const slot = Symbol('slot');
    running.set(slot, null);
    let prepared;
    try { prepared = await prepare(input); } catch (err) {
      running.delete(slot);
      return { dispatchId: null, record: { status: 'blocked', errorCode: 'request_invalid', errorStage: '调用方校验', errorMessage: err?.message ?? String(err), taskSent: false, dispatched: false, startedAt: Date.now(), updatedAt: Date.now(), finishedAt: Date.now() } };
    }
    const { dispatchId } = prepared.request;
    const duplicate = running.has(dispatchId) || store.get(dispatchId) !== null;
    running.delete(slot);
    if (duplicate) return { busy: true, running: running.size, maxRunning, duplicate: true, dispatchId };
    const now = Date.now();
    // 路由给自己：核心立刻返回「自己执行」的说明，不起进程、不占并发位，直接把它当终态交回
    if (prepared.request.targetAgent === prepared.request.primaryAgent) {
      const record = await execute(prepared, { onProgress });
      return { dispatchId, record, promise: Promise.resolve(record), selfExecuted: true };
    }
    const record = { dispatchId, status: 'created', stage: 'created', primaryAgent: prepared.request.primaryAgent, targetAgent: prepared.request.targetAgent, taskType: prepared.request.taskType, title: prepared.request.title, workspace: prepared.request.workspace, visibility: prepared.request.visibility, startedAt: now, updatedAt: now };
    store.write(record);
    const controller = new AbortController();
    running.set(dispatchId, controller);
    const promise = execute(prepared, { signal: controller.signal, onProgress })
      .catch((err) => {
        const at = Date.now();
        const failed = { dispatchId, status: 'failed', errorCode: 'adapter_error', errorStage: '执行派发', errorMessage: `派发没有正常结束（${safeName(err)}）：任务是否已经发出无法确认，不要直接重发`, nextStep: '打开目标客户端核对这一会话有没有留下未完成的改动，再决定要不要重新发起', taskSent: true, dispatched: true, visibility: prepared.request.visibility, startedAt: now, updatedAt: at, finishedAt: at };
        store.write(failed);
        return failed;
      })
      .finally(() => { running.delete(dispatchId); inflight.delete(dispatchId); });
    inflight.set(dispatchId, promise);
    return { dispatchId, record, promise };
  }

  /** 有界收尾：中止所有后台派发，最多等 timeoutMs；返回还在跑的个数（适配器自己有有界的进程收尾，这里只是不无限等）。 */
  async function close({ timeoutMs = 8_000 } = {}) {
    for (const controller of running.values()) if (controller) controller.abort();
    const work = Promise.allSettled([...inflight.values()]);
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
 *  createEntry 可注入（测试用假 HOME / 记录目录）：入口身份 entryAgent 由 --primary 固定，请求里自报的不算。 */
export async function run(options, { log = note, stdout = process.stdout, stdin = process.stdin, env = process.env, createEntry = null, signal = null } = {}) {
  const usage = (text) => Object.assign(new Error(text), { exit: EXIT.USAGE });
  const subcmd = options.subcmd;
  if (subcmd !== 'dispatch' && subcmd !== 'status' && subcmd !== 'result') throw usage(`未知子命令：${subcmd ?? '（缺）'}（可选 dispatch | status | result）`);
  if (options.primary != null && !isKnownAgent(options.primary)) throw usage(`--primary 必须是注册表里的 Agent（可用：${AGENT_KEYS.join(' | ')}）`);
  if (subcmd !== 'dispatch' && (options.target || options.task || options.promptFile || options.planFile || options.write || options.visibility || options.model || options.effort || options.title)) throw usage(`${subcmd} 只接受 --dispatch-id / --json / --home / --primary`);
  const home = options.home ? path.resolve(options.home) : os.homedir();
  const theEntry = (createEntry ?? createDispatchEntry)({ home, env, entryAgent: options.primary ?? null, recordsDir: options.recordsDir ?? undefined, ...(options.planFile ? { paths: [options.planFile] } : {}) });
  if (subcmd === 'status' || subcmd === 'result') {
    if (!options.dispatchId) throw usage(`${subcmd} 需要 --dispatch-id ID`);
    const record = theEntry.status(options.dispatchId);
    if (!record) throw usage(`找不到派发记录 ${options.dispatchId}（记录只在本机的临时目录里保留一段时间）`);
    stdout.write(`${JSON.stringify(publicResult(record), null, options.json ? 2 : 0)}\n`);
    return subcmd === 'status' ? EXIT.OK : exitCodeFor(record);
  }
  if (!options.target || !TARGETS.includes(options.target)) throw usage(`--target 必须是能作为目标的 Agent（可用：${TARGETS.join(' | ')}；Antigravity 只能当主 Agent）`);
  const task = options.task ?? 'implement';
  if (!TASKS.includes(task)) throw usage(`--task 必须是 implement / debug / review（收到 ${task}）`);
  const visibility = options.visibility ?? CLIENT_REQUIRED;
  if (visibility !== CLIENT_REQUIRED && visibility !== BOARD_VISIBLE) throw usage(`不支持的 --visibility：${options.visibility}（可选 client-required | board-visible）`);
  if (options.workspace != null && !path.isAbsolute(options.workspace)) throw usage('--workspace 必须是绝对路径');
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
  node native-dispatch-cli.mjs dispatch --target <codex|zcode|gemini> --task <implement|debug|review> [--title 标题] [--workspace DIR]
        [--model 模型] [--effort 档位] [--write] [--visibility client-required|board-visible] [--primary <agent>] [--plan-file FILE] [--prompt-file FILE] [--json]
  node native-dispatch-cli.mjs status --dispatch-id ID [--json]
  node native-dispatch-cli.mjs result --dispatch-id ID [--json]

任一主 Agent 都从这里派发：主 Agent 身份从分工路由配置与环境里的防循环标记解析，不接受请求自报（--primary 只是入口固定的身份，
要与配置一致）。缺省 client-required：发任务之前先在目标客户端自己的列表里确认会话已收录，确认不了就阻断（退出码 6），不回退。
任务说明只走 --prompt-file 或标准输入，不进命令行参数。路由给自己的任务不创建派发（退出码 6，note 说明自己做）。
--plan-file：派发技能包里的脚本指给自己带的那份分工路由镜像（见文件头）；--records-dir：记录目录。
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
