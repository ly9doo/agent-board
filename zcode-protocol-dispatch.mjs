#!/usr/bin/env node
/**
 * Agent Board 的 ZCode 派发助手：按分工路由给被派发的 ZCode 会话指定模型，零第三方依赖，只用 Node 内置模块。
 *
 * 为什么需要它：ZCode 命令行（zcode.cjs --prompt）没有指定模型的参数，无头模式也不会处理 /model 斜杠命令，
 * 派出去的会话只能用 ZCode 自己的默认模型。ZCode 桌面端驱动会话用的是它自带的 app-server 协议（按行分隔的 JSON，
 * 走标准输入输出），这个协议在建会话（session/create）和切换模型（session/setModel）时都能指定 providerId/modelId。
 * 本模块就是一个最小的协议客户端：建会话 → 按路由切模型 → 发任务 → 等 turn.completed → 把最终回复打印到标准输出。
 *
 * 协议是 ZCode 内部接口，没有公开文档，ZCode 升级后可能变化。所以只有「任务发出之前」的失败才允许退回无头方式
 * （退出码 3 / 4），任务一旦发出就只能成功或失败（退出码 0 / 1），绝不重复执行。
 *
 * 退出码：0 成功；1 任务已发出但失败；2 参数错误；3 路由里的模型在 ZCode 里不可用（未发出，可退回）；
 *         4 协议不可用或会话没建起来（未发出，可退回）；5 没有要指定的模型（未发出，按无头方式走）；130 被中断。
 *
 * 由 zcode-dispatch.sh / zcode-dispatch.ps1 调用，也可以直接运行：
 *   node zcode-dispatch.mjs <exec|resume> --zcode <zcode.cjs> [--cwd DIR] [--mode plan|yolo|…] [--task implement|debug|review]
 *        [--plan-file dispatch-plan.json] [--model 模型名] [--effort 档位] [--session ID] [--prompt-file FILE] [PROMPT|-]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT = Object.freeze({
  OK: 0, FAILED: 1, USAGE: 2, MODEL_UNAVAILABLE: 3, PROTOCOL_UNAVAILABLE: 4, NO_MODEL: 5, INTERRUPTED: 130,
});
const MODES = new Set(['plan', 'build', 'edit', 'yolo', 'guarded']);
export const DISPATCH_TASKS = new Set(['implement', 'debug', 'review']);
/** 建会话、切模型、发任务这几步的等待上限：协议进程起不来或卡住时按时失败，退回无头方式 */
const CALL_TIMEOUT_MS = 120_000;
const CLOSE_TIMEOUT_MS = 5_000;
/** ZCode 在发送前拒绝任务时用的错误码：已有任务在跑、会话需要恢复等——这时什么都没执行 */
const REJECTED_BEFORE_RUN = new Set([-32010, -32031]);

const note = (text) => process.stderr.write(`[zcode-dispatch] ${text}\n`);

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
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]);
}

/** 解析命令行：--key value 与 --key=value 都认；第一个不以 -- 开头的是子命令，第二个是任务说明（- 表示从标准输入读）。 */
export function parseArgs(argv) {
  const out = { subcmd: null, zcode: null, cwd: process.cwd(), mode: 'plan', task: null, planFile: null, model: null, effort: null, session: null, promptFile: null, prompt: null };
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
    if (key === '--zcode') out.zcode = take();
    else if (key === '--cwd') out.cwd = path.resolve(take());
    else if (key === '--mode') out.mode = take();
    else if (key === '--task') out.task = take();
    else if (key === '--plan-file') out.planFile = take();
    else if (key === '--model') out.model = take();
    else if (key === '--effort') out.effort = take();
    else if (key === '--session') out.session = take();
    else if (key === '--prompt-file') out.promptFile = take();
    else if (key === '-h' || key === '--help') out.help = true;
    else if (key.startsWith('--')) throw new Error(`未知参数：${key}`);
    else if (out.subcmd === null) out.subcmd = key;
    else if (out.prompt === null) out.prompt = key;
    else throw new Error(`多余的位置参数：${key}`);
  }
  return out;
}

/**
 * 在 ZCode 报告的可选模型里找出路由要的那个：按 modelId 或 providerId/modelId 精确匹配（先区分大小写）；没有精确匹配时，
 * 只在当前默认模型所在的提供方里做不区分大小写的匹配——不跨提供方猜：同一个名字在另一个提供方下可能是另一套计费。
 * 同一个模型名出现在多个提供方下时，优先当前默认模型的提供方；被禁用的（未登录等）不选。
 * 例外是看板清单里的另一种写法（ZCode 应用包清单把模型记成 GLM-5.4，自己加的提供方里实际是 glm-5.4）：ZCode 报告的全部可选模型里
 * 都没有这个确切写法（连被禁用的也没有），而不区分大小写只对得上一个提供方时，按它算；对不上、或不止一个提供方，仍不猜。
 */
export function pickModel(available, wanted, preferredProviderId = null) {
  const all = Array.isArray(available) ? available.filter((item) => item?.ref?.providerId && item.ref.modelId) : [];
  const list = all.filter((item) => !item.disabledReason);
  const target = String(wanted ?? '').trim();
  if (!target) return null;
  const keyOf = (item) => `${item.ref.providerId}/${item.ref.modelId}`;
  const exactMatch = (item) => item.ref.modelId === target || keyOf(item) === target;
  const sameName = (item) => item.ref.modelId.toLowerCase() === target.toLowerCase();
  const prefer = (rows) => rows.find((item) => item.ref.providerId === preferredProviderId) ?? rows[0] ?? null;
  const exact = list.filter(exactMatch);
  if (exact.length) return prefer(exact);
  const loose = list.filter((item) => item.ref.providerId === preferredProviderId && sameName(item));
  if (loose.length) return prefer(loose);
  if (!all.some(exactMatch)) {
    const across = list.filter(sameName);
    if (new Set(across.map((item) => item.ref.providerId)).size === 1) return across[0];
  }
  return null;
}

/**
 * 路由里的模型名找不到时的办法：有只是大小写不同的可选模型，就提示把分工里的模型名写成它（不止一个提供方时写「提供方/模型名」的全名）。
 * 接在「在 ZCode 里不可用」那句后面，以句号开头；给不出办法时返回空串。
 */
export function modelHint(available, wanted) {
  const target = String(wanted ?? '').trim().toLowerCase();
  if (!target) return '';
  const same = (Array.isArray(available) ? available : [])
    .filter((item) => item?.ref?.providerId && item.ref.modelId && !item.disabledReason && item.ref.modelId.toLowerCase() === target);
  if (!same.length) return '';
  const full = [...new Set(same.map((item) => `${item.ref.providerId}/${item.ref.modelId}`))];
  return `。提示：有只是大小写不同的「${full.join('、')}」，把分工里的模型名写成${full.length > 1 ? '其中之一的全名' : `「${same[0].ref.modelId}」`}即可`;
}

/** 分工路由里这个任务派给 ZCode 时要用的模型与推理强度：先看 effective（四步实际分工），没有再看旧版的 tasks；不是派给 ZCode 的、或没写模型的，返回 null。 */
export function modelFromPlan(plan, task) {
  if (!plan || !DISPATCH_TASKS.has(task)) return null;
  const row = plan.effective?.[task] ?? plan.tasks?.[task] ?? null;
  if (!row || row.agent !== 'zcode' || typeof row.model !== 'string' || !row.model.trim()) return null;
  const effort = typeof row.effort === 'string' && row.effort.trim() ? row.effort.trim() : null;
  return { model: row.model.trim(), effort, customized: Boolean(row.customized) };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/**
 * 最小协议客户端：按行分隔的 JSON，id 对应请求与响应。服务端反过来发来的请求（要桌面端配合的那些：运行偏好、权限确认、
 * 凭据加密等）一律回「不支持」——实测 ZCode 会按默认值继续。进程退出或起不来时，所有等着的请求立即失败。
 */
export function createProtocolClient(child, { onNotification = () => {}, debug = false } = {}) {
  const pending = new Map();
  let nextId = 1;
  let buffer = '';
  const failAll = (err) => {
    for (const [id, settle] of pending) { pending.delete(id); settle({ error: { code: -32000, message: err.message } }); }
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
      try { message = JSON.parse(line); } catch { continue; }
      if (message?.id != null && pending.has(message.id)) {
        const settle = pending.get(message.id);
        pending.delete(message.id);
        settle(message);
      } else if (message?.id != null && typeof message.method === 'string') {
        if (debug) note(`服务端反向请求 ${message.method}（${Object.keys(message.params ?? {}).join('、')}）→ 回「不支持」`);
        child.stdin.write(`${JSON.stringify({ id: message.id, error: { code: -32601, message: 'agent-board dispatch helper: this client request is not supported' } })}\n`);
      } else if (typeof message?.method === 'string') {
        onNotification(message);
      }
      if (debug) note(`收到 ${message?.method ?? '响应'}${message?.params?.type ? ` ${message.params.type}` : ''}${message?.params?.payload?.type ? ` ${message.params.payload.type}` : ''}`);
    }
  });
  child.on('exit', () => failAll(new Error('ZCode 协议进程已退出')));
  child.on('error', (err) => failAll(new Error(`无法启动 ZCode 协议进程：${err.message}`)));
  return {
    call(method, params, timeoutMs = CALL_TIMEOUT_MS) {
      const id = nextId;
      nextId += 1;
      const reply = new Promise((resolve, reject) => {
        pending.set(id, (message) => {
          if (message.error) reject(Object.assign(new Error(message.error.message || `协议错误：${method}`), { code: message.error.code }));
          else resolve(message.result);
        });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (err) => { if (err) reject(new Error(`无法写入 ZCode 协议进程：${err.message}`)); });
      });
      return withTimeout(reply, timeoutMs, `等待 ${method} 的响应超过 ${Math.round(timeoutMs / 1000)} 秒`);
    },
  };
}

const exitedText = (exited) => (exited?.error ? `无法启动：${exited.error.message}` : `退出码 ${exited?.code ?? '-'}${exited?.signal ? `，信号 ${exited.signal}` : ''}`);

/**
 * 派发一次：建会话（或续跑指定会话）→ 切到路由里的模型 → 发任务 → 等这一轮结束 → 打印最终回复。返回退出码。
 */
export async function run(options, { spawnImpl = spawn, log = note, stdout = process.stdout } = {}) {
  if (!options.zcode || !fs.existsSync(options.zcode)) throw Object.assign(new Error(`找不到 ZCode 的命令行入口：${options.zcode ?? '（未指定 --zcode）'}`), { exit: EXIT.USAGE });
  if (!MODES.has(options.mode)) throw Object.assign(new Error(`不支持的 --mode：${options.mode}（可选 ${[...MODES].join(' | ')}）`), { exit: EXIT.USAGE });
  if (options.subcmd !== 'exec' && options.subcmd !== 'resume') throw Object.assign(new Error(`未知子命令：${options.subcmd}`), { exit: EXIT.USAGE });
  if (options.subcmd === 'resume' && !options.session) throw Object.assign(new Error('resume 需要 --session ID'), { exit: EXIT.USAGE });
  if (options.task && !DISPATCH_TASKS.has(options.task)) throw Object.assign(new Error(`未知的任务类型：${options.task}（可选 ${[...DISPATCH_TASKS].join(' | ')}）`), { exit: EXIT.USAGE });
  let prompt = options.prompt ?? null;
  if (options.promptFile) {
    try { prompt = fs.readFileSync(options.promptFile, 'utf8'); } catch (err) { throw Object.assign(new Error(`读不到任务说明文件：${err.message}`), { exit: EXIT.USAGE }); }
  }
  if ((prompt == null || prompt === '-') && !options.promptFile) {
    if (process.stdin.isTTY) throw Object.assign(new Error('缺少任务说明（参数、--prompt-file 或标准输入）'), { exit: EXIT.USAGE });
    prompt = await readStdin();
  }
  if (!String(prompt ?? '').trim()) throw Object.assign(new Error('任务说明为空'), { exit: EXIT.USAGE });

  // 模型来源：命令行 --model > 环境变量 > 分工路由里这个任务的路由。都没有时不算错，退出码 5 让脚本按无头方式走
  let wanted = options.model || process.env.ZCODE_DISPATCH_MODEL || null;
  let effort = options.effort || process.env.ZCODE_DISPATCH_EFFORT || null;
  let source = options.model ? '--model' : process.env.ZCODE_DISPATCH_MODEL ? '环境变量 ZCODE_DISPATCH_MODEL' : null;
  if (!wanted && options.task && options.planFile) {
    const routed = modelFromPlan(readJson(options.planFile), options.task);
    if (routed) {
      wanted = routed.model;
      effort = effort || routed.effort;
      source = `分工路由里的 ${options.task}${routed.customized ? '（已调配）' : '（默认推荐）'}`;
    }
  }
  if (!wanted) { log('没有要指定的模型：按 ZCode 自己的默认模型走无头方式'); return EXIT.NO_MODEL; }

  // 起协议进程。环境变量原样传下去（AGENT_BOARD_DISPATCHED 等防循环标记、Windows 上的内置提供方模板路径都在里面）
  const child = spawnImpl(process.execPath, [options.zcode, 'app-server', '--stdio'], { cwd: options.cwd, env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  let exitInfo = null;
  const exitSeen = new Promise((resolve) => { child.on('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo); }); });
  child.on('error', (err) => { exitInfo = { error: err }; });

  let turn = null;
  let resolveTurn;
  const turnDone = new Promise((resolve) => { resolveTurn = resolve; });
  const client = createProtocolClient(child, {
    // ZCODE_DISPATCH_DEBUG=1：把协议往来打到标准错误（只有方法名与参数键名），排查协议变化时用
    debug: process.env.ZCODE_DISPATCH_DEBUG === '1',
    onNotification: (message) => {
      if (message.method !== 'session/event') return;
      // 事件信封：类型在 params.type（turn.completed / turn.failed / session.closed …），payload 是这一类事件自己的字段
      const type = message.params?.type ?? message.params?.payload?.type;
      if (typeof type !== 'string') return;
      const payload = message.params?.payload ?? {};
      if (type === 'turn.completed' || type === 'turn.failed') { turn = { type, ...payload }; resolveTurn(turn); }
      else if (type === 'session.closed' && turn === null) { turn = { type }; resolveTurn(turn); }
    },
  });

  let sessionId = null;
  // 任务是否已经发给 ZCode：发出之后任何失败都不再退回无头方式
  let sent = false;
  let closing = null;
  /** 关会话并结束协议进程（最多等几秒）；重复调用共用同一次收尾 */
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      if (sessionId && !exitInfo) await client.call('session/close', { sessionId }, CLOSE_TIMEOUT_MS).catch(() => {});
      if (!exitInfo) { try { child.stdin.end(); } catch { /* 已关闭 */ } }
      await within(exitSeen, CLOSE_TIMEOUT_MS);
      if (!exitInfo) child.kill();
    })();
    return closing;
  };
  const interrupt = async () => {
    if (sessionId && !exitInfo) await client.call('session/stop', { sessionId }, CLOSE_TIMEOUT_MS).catch(() => {});
    await close();
    process.exit(EXIT.INTERRUPTED);
  };
  process.once('SIGINT', () => { interrupt().catch(() => process.exit(EXIT.INTERRUPTED)); });
  process.once('SIGTERM', () => { interrupt().catch(() => process.exit(EXIT.INTERRUPTED)); });

  /** 任务还没发出时的失败：关掉进程，按「可退回」的退出码返回 */
  const abortBeforeRun = async (code, text) => {
    if (text) log(text);
    await close();
    return code;
  };

  try {
    const workspace = { workspacePath: options.cwd, workspaceKey: options.cwd };
    // 建会话（不自动生成标题：那会多一次模型调用）；续跑时恢复指定会话
    const created = options.session
      ? await client.call('session/resume', { sessionId: options.session, workspace })
      : await client.call('session/create', { workspace, mode: options.mode, titleGenerationEnabled: false });
    sessionId = created?.session?.sessionId ?? created?.sessionId ?? null;
    if (!sessionId) return abortBeforeRun(EXIT.PROTOCOL_UNAVAILABLE, `ZCode 的应用协议没有返回会话 id（响应的键：${Object.keys(created ?? {}).join('、') || '无'}）`);

    // 在 ZCode 报告的可选模型里找路由要的那个；找不到就不发任务，让脚本退回无头方式
    const settings = created?.settings?.model ?? {};
    const available = Array.isArray(settings.available) ? settings.available : [];
    const chosen = pickModel(available, wanted, settings.current?.providerId ?? null);
    if (!chosen) {
      const names = available.filter((item) => !item.disabledReason).map((item) => `${item.ref.providerId}/${item.ref.modelId}`).join('、');
      return abortBeforeRun(EXIT.MODEL_UNAVAILABLE, `分工路由要用的模型「${wanted}」在 ZCode 里不可用。ZCode 当前可选：${names || '（没有读到）'}${modelHint(available, wanted)}`);
    }
    const levels = Array.isArray(chosen.reasoning?.levels) ? chosen.reasoning.levels.map((item) => String(item?.value ?? item)).filter(Boolean) : [];
    let reasoning = null;
    if (effort) {
      reasoning = levels.find((level) => level.toLowerCase() === String(effort).toLowerCase()) ?? null;
      if (!reasoning && levels.length) log(`路由里的推理强度「${effort}」不在 ${chosen.ref.modelId} 的档位里（${levels.join(' / ')}），用它的默认档位`);
    }
    // ZCode 要求带推理档位的模型必须指定档位（实测不传会报 Reasoning level is required）：路由没写或对不上时用这个模型的默认档位
    if (!reasoning && levels.length) reasoning = levels.includes(chosen.reasoning?.defaultLevel) ? chosen.reasoning.defaultLevel : levels[0];
    // persistAsWorkspaceLastUsed: false —— 只改这一个会话，不动用户在这个工作区里「上次用的模型」
    const model = { providerId: chosen.ref.providerId, modelId: chosen.ref.modelId, ...(reasoning ? { options: { reasoningLevel: reasoning } } : {}) };
    await client.call('session/setModel', { sessionId, model, persistAsWorkspaceLastUsed: false });
    log(`模型：${model.providerId}/${model.modelId}（推理 ${reasoning ?? chosen.reasoning?.defaultLevel ?? '默认'}）· 来源：${source} · 会话：${sessionId}`);

    // deliveryKind 是必填项（实测不传报 Invalid option）：desktop-continuous 是桌面端用的那种——事件边产生边推过来
    await client.call('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' });
    // 从这里开始任务就算发出了：之后的失败只报错，不退回无头方式（避免同一个任务跑两遍）
    sent = true;
    const sendError = await client.call('session/send', { sessionId, content: String(prompt) }).then(() => null, (err) => err);
    if (sendError) {
      if (REJECTED_BEFORE_RUN.has(sendError.code)) return abortBeforeRun(EXIT.PROTOCOL_UNAVAILABLE, `任务被 ZCode 拒绝，没有执行：${sendError.message}`);
      log(`任务发出后出错：${sendError.message}`);
      await close();
      return EXIT.FAILED;
    }
    // session/send 只表示已受理；这一轮的结果从 session/event 通知里等
    const outcome = await Promise.race([turnDone, exitSeen.then(() => ({ type: '__process_exit' }))]);
    if (outcome.type === '__process_exit') {
      log(`ZCode 协议进程在任务完成前退出了（${exitedText(exitInfo)}）`);
      return EXIT.FAILED;
    }
    if (outcome.type === 'turn.failed') {
      log(`这一轮失败：${outcome.error?.message ?? JSON.stringify(outcome.error ?? outcome).slice(0, 300)}`);
      await close();
      return EXIT.FAILED;
    }
    if (outcome.type !== 'turn.completed') {
      log('会话在任务完成前被关闭');
      await close();
      return EXIT.FAILED;
    }
    stdout.write(`${String(outcome.response ?? '').trimEnd()}\n`);
    await close();
    return EXIT.OK;
  } catch (err) {
    if (sent) {
      log(`任务发出后出错：${err.message}`);
      await close();
      return EXIT.FAILED;
    }
    // 任务发出之前（建会话、切模型、订阅）出错：协议不可用，可退回无头方式
    return abortBeforeRun(EXIT.PROTOCOL_UNAVAILABLE, `ZCode 的应用协议不可用，任务没有发出：${err.message}`);
  }
}

const HELP = `Usage:
  node zcode-dispatch.mjs <exec|resume> --zcode <zcode.cjs> [--cwd DIR] [--mode plan|build|edit|yolo|guarded]
        [--task implement|debug|review] [--plan-file dispatch-plan.json] [--model 模型名] [--effort 档位]
        [--session ID] [--prompt-file FILE] [PROMPT|-]

按分工路由给被派发的 ZCode 会话指定模型（走 ZCode 自带的 app-server 协议），把最终回复打印到标准输出。
退出码：0 成功 · 1 任务已发出但失败 · 2 参数错误 · 3 模型不可用（未发出）· 4 协议不可用（未发出）· 5 没有要指定的模型 · 130 被中断`;

async function main(argv) {
  let options;
  try { options = parseArgs(argv); } catch (err) { note(err.message); return EXIT.USAGE; }
  if (options.help) { process.stdout.write(`${HELP}\n`); return EXIT.OK; }
  if (!options.subcmd) { process.stderr.write(`${HELP}\n`); return EXIT.USAGE; }
  try { return await run(options); } catch (err) { note(err.message); return err.exit ?? EXIT.FAILED; }
}

/** 是不是被当作命令行程序直接运行（而不是被别的模块 import）：两边都取真实路径再比——macOS 的 /tmp、/var 本身就是软链接，直接比会不相等，助手就会什么都不做地退出 0。 */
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
