#!/usr/bin/env node
/**
 * Agent Board 的 stdio MCP 服务：三个工具 dispatch_agent / get_dispatch_status / get_dispatch_result，走与命令行入口同一个统一派发入口
 * （native-dispatch-cli.mjs 的 createDispatchEntry → native-dispatch.mjs 核心与各端原生适配器）。
 *
 *  - 主 Agent 身份固定在入口上下文：注册这个服务时用 --primary 指定（必填，缺了服务不起），再与分工路由配置（dispatch-plan.json）核对；
 *    工具参数里自报的主 Agent 一律不接受（带了就按参数错误拒绝）。身份只来自注册参数：不从路由配置里读一个来充当调用方，也不从
 *    任务参数里收——这是本机的编排约定（防循环、防身份错位），不是操作系统级鉴权。当前进程若是被派发出来的会话（环境里的防循环标记）也不能再派发。
 *  - 模型 / 推理强度：工具参数里显式给了的优先；没给时按分工路由里这个任务的路由补齐（只在路由的目标就是所选目标时，不跨目标照搬）。
 *  - dispatch_agent 立刻返回派发 ID，任务在后台跑（不等它结束）；短暂等一小会儿是为了把「发送前就被阻断」的结果直接带回给调用方。
 *    之后用 get_dispatch_status / get_dispatch_result 轮询。长任务不会卡住这个服务：每个调用都有时间上限，派发之间互不阻塞。
 *  - 缺省 client-required：建好会话之后、发任务之前，必须在目标客户端自己的列表里确认收录；确认不了就阻断（任务不发出，不回退）。
 *    可见性由入口固定，工具参数不能改。
 *  - 结果记录只记状态、会话引用与精简摘要，不记任务说明与完整正文；协议异常不透出；路由给自己的任务不创建派发。
 *    发送之前必须先把初始记录写进记录目录（写不进去就阻断，不启动适配器）；发送之后记录写失败，结果里如实说没法跟踪、任务可能已发出。
 *  - stdout 只写 JSON-RPC，说明写 stderr。标准输入关闭时有界收尾（中止还在跑的后台派发，最多等几秒）。
 *
 * 用法：node agent-board-mcp.mjs --primary <antigravity|codex|zcode|gemini> [--home DIR] [--records-dir DIR]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { AGENT_KEYS, isKnownAgent } from './agent-registry.mjs';
import { CLIENT_REQUIRED } from './native-dispatch.mjs';
import { EXIT, TASKS, TARGETS, createDispatchEntry, publicResult } from './native-dispatch-cli.mjs';

export const MCP_NAME = 'agent-board';
export const MCP_VERSION = '1.0.0';
/** 支持的 MCP 协议版本（新的在前）：initialize 时客户端要的是其中之一就原样回，否则回最新的。 */
export const PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
export const TOOL_NAMES = Object.freeze(['dispatch_agent', 'get_dispatch_status', 'get_dispatch_result']);
/** 工具参数里不允许出现的字段：主 Agent 身份与可见性由入口固定；客户端可见性、是否已发出这类证据只能由适配器在结果里给。 */
/** 任何工具的参数里都不允许出现的字段：主 Agent 身份与可见性由入口固定；客户端可见性、是否已发出这类证据只能由适配器在结果里给。 */
export const FORBIDDEN_INPUT = Object.freeze(['primary_agent', 'primaryAgent', 'visibility', 'visibilitySource', 'clientVisibility', 'dispatched', 'taskSent', 'pendingClientConfirmation']);
/** dispatch_agent 另外不能带的：派发 ID 由入口生成（调用方指定 ID 会与进行中的派发撞车）。 */
export const FORBIDDEN_DISPATCH_INPUT = Object.freeze(['dispatch_id', 'dispatchId']);
/** dispatch_agent 返回之前最多等这么久：发送前就被阻断（身份不符、没有适配器、桌面列表确认不了）通常在这之内就有结论；再长的就交给轮询。 */
export const SETTLE_MS = 3_000;
/** 任何一次工具调用的处理上限：到了就按超时答错，不让一个调用挂住整个服务。 */
export const CALL_TIMEOUT_MS = 15_000;
const TERMINAL = new Set(['completed', 'blocked', 'failed']);
const MAX_ID = 128;

const note = (text) => process.stderr.write(`[agent-board-mcp] ${text}\n`);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 记录是否已结束（completed / blocked / failed，或路由给自己的说明）。 */
export function isDone(record) {
  return Boolean(record) && (TERMINAL.has(record.status) || record.reason === 'self-executed');
}

/** 记录 → 线上形状（snake_case）：只带白名单字段（publicResult 已经过滤），不转换值。 */
export function toWire(record) {
  const out = {};
  for (const [key, value] of Object.entries(publicResult(record))) out[key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`)] = value;
  return out;
}

/** 给调用方的一段精简说明：成功给摘要，阻断 / 失败给原因与下一步，自执行给说明。 */
export function summarize(record) {
  if (!record) return '没有这条派发记录';
  if (record.reason === 'self-executed') return record.note ?? '这一步路由给主 Agent 自己，不创建派发';
  if (record.status === 'completed') return `已完成（会话 ${record.nativeSessionId ?? '-'}${record.clientVisibility === 'confirmed' ? '，已在目标客户端的列表里确认' : ''}）：${record.detail ?? ''}`;
  if (record.status === 'failed') return `任务已发出但失败（${record.errorCode}）：${record.errorMessage}`;
  if (record.status === 'blocked') return `阻断，任务没有发出（${record.errorCode}）：${record.errorMessage}`;
  return `进行中（${record.stage ?? record.status}）`;
}

const AGENT_ENUM = Object.freeze([...AGENT_KEYS]);
const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'dispatch_agent',
    description: [
      '把一项任务派给另一端的原生客户端会话执行（Codex / ZCode / Gemini；Antigravity 只能当主 Agent，不能作为目标）。',
      '只有当前主 Agent 可以调用：身份由本服务的注册参数（--primary）与分工路由配置核对，不接受参数里自报的主 Agent。',
      '缺省 client-required——建好会话之后、发任务之前，先在目标客户端自己的列表里确认会话已收录；确认不了就阻断（任务不发出，也不回退到普通命令行）。',
      '立刻返回派发 ID，任务在后台跑；发送前就被阻断时直接带回阻断原因。之后用 get_dispatch_status / get_dispatch_result 轮询。',
      '被派发的会话只是执行者（不再向外派发）；参数里不要放主 Agent 身份或可见性，带了会按参数错误拒绝。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        target_agent: { type: 'string', enum: [...TARGETS], description: '目标端' },
        task: { type: 'string', enum: [...TASKS], description: '任务类型：implement 开发实现 / debug 排查问题 / review 代码评审' },
        prompt: { type: 'string', description: '任务说明（完整写清楚：目标、范围、约束、要交付的结果）。只经协议传给目标会话，不进命令行参数，也不进派发记录' },
        title: { type: 'string', description: '一句话标题（看板与记录里显示）' },
        workspace: { type: 'string', description: '工作区的绝对路径' },
        model: { type: 'string', description: '可选，目标端的模型名；不给时按分工路由里这个任务的路由补齐（只在路由的目标就是所选目标时）' },
        effort: { type: 'string', description: '可选，推理强度；不给时按分工路由补齐（同上）' },
        access: { type: 'string', enum: ['read-only', 'write'], description: '缺省 read-only；只有明确 write 才授权目标会话写入' },
      },
      required: ['target_agent', 'task', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_dispatch_status',
    description: '查一次派发的状态（不等待）：进行中 / 已完成 / 已阻断 / 已失败，任务是否已经发出，原生会话 ID。',
    inputSchema: { type: 'object', properties: { dispatch_id: { type: 'string', description: 'dispatch_agent 返回的派发 ID' } }, required: ['dispatch_id'], additionalProperties: false },
  },
  {
    name: 'get_dispatch_result',
    description: '取一次派发的最终结果：只有状态、会话引用与精简摘要（没有完整会话正文）；还在进行中时 done=false，稍后再查。',
    inputSchema: { type: 'object', properties: { dispatch_id: { type: 'string', description: 'dispatch_agent 返回的派发 ID' } }, required: ['dispatch_id'], additionalProperties: false },
  },
]);

/** 参数里带了不允许的字段 → 说明文字；没有就返回 null。extra 是这个工具额外禁止的字段（如 dispatch_agent 的派发 ID）。 */
export function forbiddenFields(args, extra = []) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const hits = Object.keys(args).filter((key) => FORBIDDEN_INPUT.includes(key) || extra.includes(key));
  if (!hits.length) return null;
  const own = hits.filter((key) => extra.includes(key));
  return `工具参数里不能带 ${hits.join('、')}：主 Agent 身份与可见性由本服务的入口固定，客户端可见性只能由适配器在结果里给出${own.length ? `；${own.join('、')} 由入口生成` : ''}`;
}

function textOf(value, field, { max = 400, required = true } = {}) {
  if (value == null || value === '') {
    if (required) throw Object.assign(new Error(`${field} 不能为空`), { code: 'invalid_params' });
    return null;
  }
  if (typeof value !== 'string') throw Object.assign(new Error(`${field} 必须是字符串`), { code: 'invalid_params' });
  if (value.length > max) throw Object.assign(new Error(`${field} 超过 ${max} 个字符`), { code: 'invalid_params' });
  return value;
}

/** 等记录进入终态，最多 settleMs；到了终态返回记录，否则返回最后一次读到的记录。 */
export async function settle(entry, dispatchId, settleMs) {
  const until = Date.now() + settleMs;
  for (;;) {
    const record = entry.status(dispatchId);
    if (isDone(record) || Date.now() >= until) return record;
    await sleep(Math.min(50, Math.max(0, until - Date.now())));
  }
}

/** 调用一个工具：返回 { isError, content, structured }。参数错误与阻断都是 isError 的工具结果（不是 JSON-RPC 错误）。 */
export async function callTool(entry, name, args, { settleMs = SETTLE_MS } = {}) {
  const ok = (structured) => ({ isError: false, structured, content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }] });
  const fail = (message, structured = {}) => ({ isError: true, structured: { ok: false, error: message, ...structured }, content: [{ type: 'text', text: message }] });
  try {
    if (!TOOL_NAMES.includes(name)) return fail(`未知工具：${String(name)}（可用：${TOOL_NAMES.join(' | ')}）`);
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const forbidden = forbiddenFields(input, name === 'dispatch_agent' ? FORBIDDEN_DISPATCH_INPUT : []);
    if (forbidden) return fail(forbidden);
    if (name === 'dispatch_agent') {
      const target = textOf(input.target_agent, 'target_agent', { max: 40 }).toLowerCase();
      if (!TARGETS.includes(target)) return fail(`target_agent 必须是 ${TARGETS.join(' | ')}（Antigravity 只能当主 Agent，不能作为目标）`, { target_agent: target });
      const task = (textOf(input.task, 'task', { max: 40 }) ?? '').toLowerCase();
      if (!TASKS.includes(task)) return fail(`task 必须是 ${TASKS.join(' | ')}`);
      const prompt = textOf(input.prompt, 'prompt', { max: 200_000 });
      if (prompt.trim() === '') return fail('prompt 不能为空');
      const workspace = textOf(input.workspace, 'workspace', { max: 4_096 });
      if (workspace !== null && !path.isAbsolute(workspace)) return fail('workspace 必须是绝对路径');
      const access = input.access ?? 'read-only';
      if (!['read-only', 'write'].includes(access)) return fail('access 只能是 read-only 或 write');
      const started = await entry.start({
        targetAgent: target, taskType: task, prompt, workspace: workspace ?? undefined,
        title: textOf(input.title, 'title', { max: 200, required: false }) ?? undefined,
        model: textOf(input.model, 'model', { max: 80, required: false }), effort: textOf(input.effort, 'effort', { max: 24, required: false }),
        access: access === 'write' ? 'write' : 'read-only',
      });
      if (started.busy) return fail(started.duplicate ? `派发 ${started.dispatchId ?? ''} 已经存在：同一任务不自动重发（发送状态未知），先用 get_dispatch_status 查它` : `后台派发已满（最多 ${started.maxRunning} 个同时进行），等其中某个结束后再试`, { busy: true, running: started.running ?? null });
      // 入口层面的阻断（请求不合法 / 入口已关闭 / 初始记录写不进去）：任务没有发出，明确带回 done + blocked，不说成 created
      if (!started.dispatchId) return ok({ ok: false, dispatched: false, task_sent: false, done: true, status: 'blocked', error_code: started.record?.errorCode ?? null, error: started.record?.errorMessage ?? '请求不合法', summary: `阻断，任务没有发出（${started.record?.errorCode ?? 'request_invalid'}）：${started.record?.errorMessage ?? '请求不合法'}`, next: started.record?.nextStep ?? '按说明处理后可以重新发起；不要原样重发', record: toWire(started.record) });
      // 短暂等一下：发送前就被阻断的直接带回结论；更长的交给轮询
      const record = started.selfExecuted ? started.record : await settle(entry, started.dispatchId, settleMs);
      const done = isDone(record);
      return ok({
        ok: done ? record.status === 'completed' || record.reason === 'self-executed' : null,
        dispatch_id: started.dispatchId, done, status: record?.reason === 'self-executed' ? 'self-executed' : record?.status ?? 'created',
        target_agent: target, primary_agent: record?.primaryAgent ?? null, visibility: CLIENT_REQUIRED, task_sent: record?.taskSent === true,
        summary: done ? summarize(record) : '任务已提交，正在后台执行；用 get_dispatch_status 轮询，结束后用 get_dispatch_result 取结果',
        next: done ? '用 get_dispatch_result 取最终结果' : '稍后调用 get_dispatch_status；不要重复提交同一个任务',
        record: toWire(record),
      });
    }
    const id = textOf(input.dispatch_id, 'dispatch_id', { max: MAX_ID });
    const record = entry.status(id);
    if (!record) return fail(`找不到派发记录 ${id}（记录只在本机临时目录里保留一段时间；ID 以 dispatch_agent 返回的为准）`, { dispatch_id: id });
    const done = isDone(record);
    const wire = toWire(record);
    if (name === 'get_dispatch_status') return ok({ ok: true, dispatch_id: id, done, status: record.reason === 'self-executed' ? 'self-executed' : record.status, stage: record.stage ?? null, task_sent: record.taskSent === true, native_session_id: record.nativeSessionId ?? null, error_code: record.errorCode ?? null, updated_at: record.updatedAt ?? null, next: done ? '用 get_dispatch_result 取最终结果' : '稍后再查；不要重复提交同一个任务' });
    return ok(done
      ? { ok: true, done: true, ...wire, summary: summarize(record), note: '这里只有状态、会话引用与精简摘要；完整过程在目标客户端的会话里看' }
      : { ok: true, done: false, dispatch_id: id, status: record.status, stage: record.stage ?? null, native_session_id: record.nativeSessionId ?? null, summary: '还在进行中，稍后再查', next: '稍后调用 get_dispatch_status；不要重复提交同一个任务' });
  } catch (err) {
    return fail(err?.code === 'invalid_params' ? err.message : '工具调用没有正常结束：稍后用 get_dispatch_status 核对这次派发的状态，不要直接重发');
  }
}

/** JSON-RPC 应答 / 错误。id 为 null 的错误是「无法确定请求 id」时用的。 */
export function respond(id, result) {
  return { jsonrpc: '2.0', id, result };
}
export function errorResponse(id, code, message, data = undefined) {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

/**
 * MCP 服务本体（与 stdio 无关，便于测试）：handle(message) 返回应答对象、应答数组或不返回任何内容的 null（通知）。
 * 每个请求独立处理：一个 tools/call 在等结果时不会挡住别的请求。
 */
export function createMcpServer({ entry, version = MCP_VERSION, settleMs = SETTLE_MS, callTimeoutMs = CALL_TIMEOUT_MS, log = note, instructions = null } = {}) {
  let initialized = false;
  let protocolVersion = PROTOCOL_VERSIONS[0];
  const text = instructions ?? [
    'Agent Board 派发服务：只有当前主 Agent 可以派发；被派发的会话只是执行者，不要再向外派发。',
    '缺省 client-required：发送前必须在目标客户端自己的列表里确认会话已收录，确认不了就阻断（任务不发出，不回退）。',
    'dispatch_agent 立刻返回派发 ID；用 get_dispatch_status 轮询、get_dispatch_result 取结果。阻断或失败时不要原样重发：先打开目标客户端核对。',
  ].join('\n');

  async function handleOne(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return errorResponse(null, -32600, 'Invalid Request');
    const { id, method, params } = message;
    const notification = id === undefined;
    if (typeof method !== 'string') return notification ? null : errorResponse(id ?? null, -32600, 'Invalid Request: missing method');
    if (method === 'initialize') {
      if (initialized) return notification ? null : errorResponse(id, -32602, 'Invalid Request: already initialized');
      const requested = params?.protocolVersion;
      protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : protocolVersion;
      initialized = true;
      if (notification) return null;
      return respond(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: MCP_NAME, version }, instructions: text });
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method.startsWith('notifications/')) return null;
    if (method === 'ping') return notification ? null : respond(id, {});
    if (!initialized) return notification ? null : errorResponse(id, -32002, 'Server not initialized: send initialize first');
    if (method === 'tools/list') return notification ? null : respond(id, { tools: TOOL_DEFINITIONS });
    if (method === 'tools/call') {
      if (notification) return null;
      const name = params?.name;
      if (typeof name !== 'string' || !TOOL_NAMES.includes(name)) {
        return errorResponse(id, -32602, `Unknown tool: ${String(name)}（可用：${TOOL_NAMES.join(' | ')}）`);
      }
      let timer = null;
      try {
        const outcome = await Promise.race([
          callTool(entry, name, params.arguments ?? {}, { settleMs }),
          new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), callTimeoutMs); }),
        ]);
        if (outcome?.timedOut) {
          return respond(id, { isError: true, content: [{ type: 'text', text: `工具 ${name} 超过 ${Math.round(callTimeoutMs / 1000)} 秒没有返回：后台任务不受影响，稍后用 get_dispatch_status 核对，不要直接重发` }], structuredContent: { ok: false, error: 'timeout' } });
        }
        return respond(id, { content: outcome.content, structuredContent: outcome.structured, isError: outcome.isError ? true : undefined });
      } catch (err) {
        log(`tools/call ${name} 出错（${typeof err?.name === 'string' && /^[A-Za-z]+$/.test(err.name) ? err.name : 'Error'}）`);
        return errorResponse(id, -32603, 'Internal error');
      } finally { clearTimeout(timer); }
    }
    return notification ? null : errorResponse(id, -32601, `Method not found: ${method}`);
  }

  async function handle(message) {
    if (Array.isArray(message)) {
      const responses = (await Promise.all(message.map(handleOne))).filter(Boolean);
      return responses.length ? responses : null;
    }
    return handleOne(message);
  }

  return { handle, context: () => entry.context(), close: (options) => entry.close(options), runningCount: () => entry.runningCount() };
}

/** stdio 循环：按行读 JSON-RPC，每个请求独立处理，应答写 output；输入结束 → 等未完成的调用（有界）→ 有界收尾后台派发。 */
export async function serve({ input = process.stdin, output = process.stdout, server, log = note, shutdownMs = CALL_TIMEOUT_MS }) {
  const pending = new Set();
  let parseErrors = 0;
  const write = (response) => { output.write(`${JSON.stringify(response)}\n`); };
  const lines = createInterface({ input, crlfDelay: Infinity });
  const track = (task) => { pending.add(task); task.finally(() => pending.delete(task)); return task; };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    for await (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      let message = null;
      try { message = JSON.parse(text); } catch { parseErrors += 1; write(errorResponse(null, -32700, 'Parse error')); continue; }
      track(server.handle(message).then((response) => { if (response) write(response); }).catch(() => { write(errorResponse(message && !Array.isArray(message) ? message.id ?? null : null, -32603, 'Internal error')); }));
      // 让处理流程先跑起来（应答按到达顺序写出）
      await tick();
    }
  } catch (err) {
    log(`标准输入读取结束（${typeof err?.name === 'string' && /^[A-Za-z]+$/.test(err.name) ? err.name : 'Error'}）`);
  }
  let timer = null;
  await Promise.race([Promise.allSettled([...pending]), new Promise((resolve) => { timer = setTimeout(resolve, shutdownMs); })]);
  clearTimeout(timer);
  const left = await server.close();
  return { parseErrors, pending: pending.size, left };
}

const HELP = `Usage: node agent-board-mcp.mjs --primary <antigravity|codex|zcode|gemini> [--home DIR] [--records-dir DIR] [--max-running N]

Agent Board 的 stdio MCP 服务（dispatch_agent / get_dispatch_status / get_dispatch_result）。
主 Agent 身份由 --primary 固定在入口（必填：由调用方明确传入，不从路由配置或工具参数里来），并与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权。
缺省 client-required：发送前在目标客户端自己的列表里确认会话已收录，确认不了就阻断，不回退。
退出码：0 正常结束 · 2 参数错误 · 130 被中断`;

export function parseArgs(argv) {
  const out = { primary: null, home: null, recordsDir: null, maxRunning: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const take = () => { if (eq > 0) return arg.slice(eq + 1); i += 1; if (i >= argv.length) throw new Error(`${key} 缺少取值`); return argv[i]; };
    if (key === '--primary') out.primary = take();
    else if (key === '--home') out.home = path.resolve(take());
    else if (key === '--records-dir') out.recordsDir = path.resolve(take());
    else if (key === '--max-running') out.maxRunning = Number.parseInt(take(), 10);
    else if (key === '-h' || key === '--help') out.help = true;
    else throw new Error(`未知参数：${key}`);
  }
  return out;
}

/** 按命令行建入口：--primary 必填且必须是注册表里的 Agent（缺失 / 非法都不建入口、不起服务）；--max-running 1–16。返回 { entry, primary } 或抛带 exit 的错误。 */
export function createServerEntry(options, { env = process.env } = {}) {
  const usage = (message) => Object.assign(new Error(message), { exit: EXIT.USAGE });
  if (options.primary == null || (typeof options.primary === 'string' && options.primary.trim() === '')) throw usage(`缺少 --primary：注册这个服务时必须由调用方固定自己的身份（可用：${AGENT_KEYS.join(' | ')}），服务再与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权`);
  if (!isKnownAgent(options.primary)) throw usage(`--primary 必须是注册表里的 Agent（可用：${AGENT_KEYS.join(' | ')}）`);
  if (options.maxRunning != null && !(Number.isInteger(options.maxRunning) && options.maxRunning >= 1 && options.maxRunning <= 16)) throw usage('--max-running 必须是 1 到 16 的整数');
  const home = options.home ?? os.homedir();
  return {
    primary: options.primary ?? null,
    entry: createDispatchEntry({ home, env, entryAgent: options.primary ?? null, recordsDir: options.recordsDir ?? undefined, maxRunning: options.maxRunning ?? 4 }),
  };
}

/** 真正跑起来：返回退出码。输入结束或收到 SIGTERM / SIGINT 时有界收尾。 */
export async function main(argv, { input = process.stdin, output = process.stdout, env = process.env, log = note } = {}) {
  let options;
  try { options = parseArgs(argv); } catch (err) { log(err.message); return EXIT.USAGE; }
  if (options.help) { output.write(`${HELP}\n`); return EXIT.OK; }
  let built;
  try { built = createServerEntry(options, { env }); } catch (err) { log(err.message); return err.exit ?? EXIT.FAILED; }
  const server = createMcpServer({ entry: built.entry, log });
  let stopping = null;
  const stop = (signal) => {
    if (stopping) return stopping;
    stopping = (async () => { log(`收到 ${signal}，收尾中`); const left = await server.close(); log(`已中止后台派发，还在跑：${left}`); process.exit(left > 0 ? EXIT.FAILED : EXIT.OK); })();
    return stopping;
  };
  process.once('SIGTERM', () => { stop('SIGTERM'); });
  process.once('SIGINT', () => { stop('SIGINT'); });
  try {
    await serve({ input, output, server, log });
  } catch (err) {
    log(`服务异常退出（${typeof err?.name === 'string' && /^[A-Za-z]+$/.test(err.name) ? err.name : 'Error'}）`);
    await server.close();
    return EXIT.FAILED;
  }
  return EXIT.OK;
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
