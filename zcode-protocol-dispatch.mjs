#!/usr/bin/env node
/**
 * Agent Board 的 ZCode 派发助手（技能脚本 zcode-dispatch.sh / zcode-dispatch.ps1 调用的那个）：
 * 统一核心（native-dispatch.mjs）+ ZCode 原生适配器（zcode-adapter.mjs）的薄封装，自己不做协议。
 *
 * 缺省 client-required：建好会话之后、发任务之前，必须在 ZCode 桌面端自己的任务索引里确认收录（desktop-index.mjs 只读查询）；
 * 确认不了就阻断（退出码 6），任务不发出，也不回退到普通命令行。只有显式 --visibility board-visible 才不查索引
 * （旧的兼容路径），且协议失败之后同样不回退：退出码 3 / 4 只表示「没发出」，要不要换方式由调用方决定。
 *
 * 任务说明只走 --prompt-file 或标准输入，绝不进命令行参数；缺省模式下位置参数直接拒绝。
 * 协议是 ZCode 内部接口，没有公开文档，ZCode 升级后可能变化：任务一旦发出就只能成功或失败（退出码 0 / 1），绝不重复执行。
 *
 * 入口身份（--primary，必填）：同一个技能包会被不同的主 Agent 调用，调用方必须用 --primary 明确说出自己是谁（codex / zcode / gemini / antigravity），
 * 助手再与分工路由配置核对，不一致就阻断（退出码 6）；缺失 / 不在注册表里是参数错误（退出码 2）。这是本机的编排约定（防循环、防身份错位），
 * 不是操作系统级鉴权：身份只来自调用方传入的参数，不从路由配置里读来充当调用方，也不从任务说明里来。统一入口 native-dispatch-cli.mjs 同此规则。
 *
 * 退出码：0 成功；1 任务已发出但失败；2 参数错误；3 模型不可用（未发出）；4 协议不可用或会话没建起来（未发出）；
 *         5 没有要指定的模型（未发出，仅看板可见模式：脚本按无头方式走）；6 阻断——client-required 下确认不了、或调用方不是主 Agent（未发出，不回退）；
 *         130 被中断。
 *
 * 由 zcode-dispatch.sh / zcode-dispatch.ps1 调用，也可以直接运行：
 *   node zcode-dispatch.mjs exec --primary <codex|zcode|gemini|antigravity> --zcode <zcode.cjs> [--cwd DIR] [--mode plan|yolo] [--task implement|debug|review]
 *        [--plan-file dispatch-plan.json] [--model 模型名] [--effort 档位] [--prompt-file FILE] [--visibility client-required|board-visible] [--json] [--title 标题]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT = Object.freeze({
  OK: 0, FAILED: 1, USAGE: 2, MODEL_UNAVAILABLE: 3, PROTOCOL_UNAVAILABLE: 4, NO_MODEL: 5, BLOCKED: 6, INTERRUPTED: 130,
});
/** 缺省 client-required；board-visible 是显式才用的兼容路径。 */
export const CLIENT_REQUIRED = 'client-required';
export const BOARD_VISIBLE = 'board-visible';
/** 看板可见模式下的旧模式集合（无头方式认识的那几个）；缺省模式只认 plan（只读）/ yolo（可写）。 */
const LEGACY_MODES = new Set(['plan', 'build', 'edit', 'yolo', 'guarded']);
const NATIVE_MODES = new Set(['plan', 'yolo']);
export const DISPATCH_TASKS = new Set(['implement', 'debug', 'review']);

const note = (text) => process.stderr.write(`[zcode-dispatch] ${text}\n`);
/** 单独拷走的副本缺统一核心模块时的提示：--help 能用，真正派发必须整包安装。 */
const MISSING_MODULES = '缺少统一核心模块（dispatch-trust.mjs、native-dispatch.mjs、zcode-adapter.mjs、desktop-index.mjs 等）：技能包必须整包安装，不能只拷这一个文件';

/** 解析命令行：--key value 与 --key=value 都认；第一个不以 -- 开头的是子命令，第二个是任务说明（- 表示从标准输入读；缺省模式下拒绝）。 */
export function parseArgs(argv) {
  const out = { subcmd: null, primary: null, zcode: null, cwd: process.cwd(), mode: 'plan', task: null, planFile: null, model: null, effort: null, session: null, promptFile: null, prompt: null, visibility: null, json: false, title: null, home: null };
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
    else if (key === '--visibility') out.visibility = take();
    else if (key === '--title') out.title = take();
    else if (key === '--home') out.home = path.resolve(take());
    else if (key === '--primary') out.primary = take();
    else if (key === '--json') out.json = true;
    else if (key === '-h' || key === '--help') out.help = true;
    else if (key.startsWith('--')) throw new Error(`未知参数：${key}`);
    else if (out.subcmd === null) out.subcmd = key;
    else if (out.prompt === null) out.prompt = key;
    else throw new Error(`多余的位置参数：${key}`);
  }
  return out;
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

/** 给调用方的结果（--json）：只带状态、会话引用与精简摘要，白名单字段，没有任务说明、没有完整正文。 */
export function publicResult(result) {
  const out = {};
  for (const key of ['dispatchId', 'status', 'reason', 'targetAgent', 'taskType', 'title', 'nativeSessionId', 'nativeSessionKind', 'clientVisibility', 'visibilitySource', 'pendingClientConfirmation', 'taskSent', 'dispatched', 'errorCode', 'errorMessage', 'errorStage', 'detail', 'nextStep', 'model', 'effort', 'protocol', 'note']) {
    if (result?.[key] !== undefined && result[key] !== null) out[key] = result[key];
  }
  return out;
}

/** 派发结果 → 退出码。client-required 下任何阻断都是 6（不回退）；看板可见模式沿用 3 / 4（都表示没发出）。 */
export function exitCodeFor(result, visibility = CLIENT_REQUIRED) {
  if (result?.reason === 'self-executed') return EXIT.BLOCKED;
  if (result?.status === 'completed') return EXIT.OK;
  if (result?.status === 'failed') return result.errorCode === 'cancelled' ? EXIT.INTERRUPTED : EXIT.FAILED;
  if (visibility === BOARD_VISIBLE) return result?.errorCode === 'model_unavailable' ? EXIT.MODEL_UNAVAILABLE : EXIT.PROTOCOL_UNAVAILABLE;
  return EXIT.BLOCKED;
}

/**
 * 派发一次：解析调用方身份（dispatch-trust.mjs：路由配置 + 环境里的防循环标记 + 入口 --primary）→ 组统一派发请求 → 核心调度 ZCode 原生适配器
 * → 打印精简结果。返回退出码。核心模块按需动态 import：单独拷走这个文件时 --help 仍能用，真正派发时才要求同目录里有那几个模块。
 * 入口身份 --primary 必填：缺失在读任务说明（可能等标准输入）之前就按参数错误退出，不从路由配置里读一个来充数。
 */
export async function run(options, { spawnImpl = null, log = note, stdout = process.stdout, env = process.env } = {}) {
  const usage = (text) => Object.assign(new Error(text), { exit: EXIT.USAGE });
  const visibility = options.visibility ?? CLIENT_REQUIRED;
  if (visibility !== CLIENT_REQUIRED && visibility !== BOARD_VISIBLE) throw usage(`不支持的 --visibility：${options.visibility}（可选 client-required | board-visible）`);
  if (!options.zcode || !fs.existsSync(options.zcode)) throw usage(`找不到 ZCode 的命令行入口：${options.zcode ?? '（未指定 --zcode）'}`);
  if (options.subcmd !== 'exec' && options.subcmd !== 'resume') throw usage(`未知子命令：${options.subcmd}`);
  if (options.task && !DISPATCH_TASKS.has(options.task)) throw usage(`未知的任务类型：${options.task}（可选 ${[...DISPATCH_TASKS].join(' | ')}）`);
  if (visibility === CLIENT_REQUIRED) {
    // 缺省路径的硬规则：只读 plan（缺省）/ 可写 yolo；不续跑旧会话；任务说明不进命令行
    if (!NATIVE_MODES.has(options.mode)) throw usage(`client-required 下只支持 --mode plan（只读，缺省）或 yolo（--write）：收到 ${options.mode}；其它模式请显式 --visibility board-visible`);
    if (options.subcmd === 'resume' || options.session) throw usage('续跑已有会话只在显式 --visibility board-visible 下支持');
    if (options.prompt != null) throw usage('任务说明不能放在命令行参数里（会进进程列表与 shell 历史）：用 --prompt-file 或标准输入');
  } else {
    if (!LEGACY_MODES.has(options.mode)) throw usage(`不支持的 --mode：${options.mode}（可选 ${[...LEGACY_MODES].join(' | ')}）`);
    if (options.subcmd === 'resume' && !options.session) throw usage('resume 需要 --session ID');
  }
  // 入口身份只能由调用方给出：缺 --primary / 不在注册表里都是参数错误（还没读任务说明、更没起任何进程），不拿路由配置里的主 Agent 来充当调用方。
  // 注册表是纯静态元数据，先单独加载它（单独拷走的副本到这里就会提示必须整包安装）
  let registry;
  try { registry = await import('./agent-registry.mjs'); } catch { throw usage(MISSING_MODULES); }
  if (options.primary == null || String(options.primary).trim() === '') throw usage(`缺少 --primary：入口必须由调用方明确给出自己的身份（可用：${registry.AGENT_KEYS.join(' | ')}），再与分工路由配置核对；这是本机的编排约定，不是操作系统级鉴权`);
  if (!registry.isKnownAgent(options.primary)) throw usage(`--primary 必须是注册表里的 Agent（可用：${registry.AGENT_KEYS.join(' | ')}）`);
  let prompt = options.prompt ?? null;
  if (options.promptFile) {
    try { prompt = fs.readFileSync(options.promptFile, 'utf8'); } catch (err) { throw usage(`读不到任务说明文件：${err.message}`); }
  }
  if ((prompt == null || prompt === '-') && !options.promptFile) {
    if (process.stdin.isTTY) throw usage('缺少任务说明（--prompt-file 或标准输入）');
    prompt = await readStdin();
  }
  if (!String(prompt ?? '').trim()) throw usage('任务说明为空');

  // 模型来源：命令行 --model > 环境变量 > 分工路由里这个任务的路由。缺省模式下都没有就用 ZCode 自己的默认模型；看板可见模式按旧约定退出 5
  let wanted = options.model || env.ZCODE_DISPATCH_MODEL || null;
  let effort = options.effort || env.ZCODE_DISPATCH_EFFORT || null;
  let source = options.model ? '--model' : env.ZCODE_DISPATCH_MODEL ? '环境变量 ZCODE_DISPATCH_MODEL' : null;
  if (!wanted && options.task && options.planFile) {
    const routed = modelFromPlan(readJson(options.planFile), options.task);
    if (routed) {
      wanted = routed.model;
      effort = effort || routed.effort;
      source = `分工路由里的 ${options.task}${routed.customized ? '（已调配）' : '（默认推荐）'}`;
    }
  }
  if (!wanted && visibility === BOARD_VISIBLE) { log('没有要指定的模型：按 ZCode 自己的默认模型走无头方式'); return EXIT.NO_MODEL; }

  let modules;
  try {
    modules = await Promise.all([import('./dispatch-trust.mjs'), import('./native-dispatch.mjs'), import('./zcode-adapter.mjs'), import('./desktop-index.mjs'), import('./protocol-client.mjs')]);
  } catch {
    // 单独拷走的副本：--help 能用，真正派发必须整包安装（统一核心、适配器、桌面索引、协议客户端都在同目录）
    throw usage(MISSING_MODULES);
  }
  const [trust, core, adapterModule, indexModule] = modules;
  const home = options.home ? path.resolve(options.home) : null;
  // 当前主 Agent 从分工路由配置（脚本给的 --plan-file）与环境里的防循环标记解析，不由请求自报；入口身份 --primary 由核心与配置比对，被派发出来的会话一律拒绝再派发
  const context = await trust.loadDispatchTrust({ env, ...(home ? { home } : {}), paths: options.planFile ? [options.planFile] : null, entryAgent: options.primary });
  if (!context.primaryAgent) {
    log(`阻断：${context.problem ?? '分工路由配置里没有当前主 Agent'}；任务没有发出`);
    return EXIT.BLOCKED;
  }
  const taskType = options.task ?? 'implement';
  let request;
  try {
    request = core.createDispatchRequest({
      primaryAgent: context.primaryAgent, targetAgent: 'zcode', taskType,
      title: options.title ?? `delegate-to-zcode · ${taskType}`,
      prompt: String(prompt), workspace: options.cwd,
      model: wanted, effort,
      visibility, access: options.mode === 'yolo' ? 'write' : 'read-only',
    });
  } catch (err) { throw usage(err.message); }
  const adapter = adapterModule.createZcodeAdapter({
    zcode: options.zcode, env, spawnImpl: spawnImpl ?? undefined,
    desktopIndex: indexModule.createZcodeDesktopIndex(home ? { home } : {}),
    resumeSessionId: options.session ?? null,
    // 模型这一行顺带写明来源（--model / 环境变量 / 分工路由）
    onNote: (text) => log(text.startsWith('模型：') && source ? `${text}· 来源：${source}` : text),
  });
  const result = await core.dispatchWithAdapter(request, { zcode: adapter }, { trust: context, visibility });

  if (result.reason === 'self-executed') {
    log('阻断：分工路由里当前主 Agent 就是 ZCode，这一步不创建派发；请自己完成这个任务');
    return EXIT.BLOCKED;
  }
  if (result.status === 'completed') {
    if (options.json) stdout.write(`${JSON.stringify(publicResult(result))}\n`);
    else {
      stdout.write(`${result.detail ?? '这一轮已结束。'}\n`);
      log(`会话：${result.nativeSessionId} · ${result.clientVisibility === 'confirmed' ? '已在 ZCode 客户端的任务列表里确认' : '未在 ZCode 客户端的任务列表里确认'}`);
    }
    return EXIT.OK;
  }
  if (result.status === 'failed') {
    log(`任务已发出但失败（${result.errorCode}）：${result.errorMessage}${result.nativeSessionId ? ` · 会话：${result.nativeSessionId}` : ''}`);
    if (options.json) stdout.write(`${JSON.stringify(publicResult(result))}\n`);
    return exitCodeFor(result, visibility);
  }
  log(`阻断（${result.errorCode}）：${result.errorMessage}`);
  if (options.json) stdout.write(`${JSON.stringify(publicResult(result))}\n`);
  return exitCodeFor(result, visibility);
}

const HELP = `Usage:
  node zcode-dispatch.mjs <exec|resume> --primary <codex|zcode|gemini|antigravity> --zcode <zcode.cjs> [--cwd DIR] [--mode plan|yolo]
        [--task implement|debug|review] [--plan-file dispatch-plan.json] [--model 模型名] [--effort 档位] [--prompt-file FILE]
        [--visibility client-required|board-visible] [--json] [--title 标题] [PROMPT|-]

走 ZCode 自带的 app-server 协议建原生会话，按分工路由指定模型，把任务发过去，等这一轮结束，打印精简结果（任务说明只走 --prompt-file 或标准输入）。
--primary（必填）是调用方自己固定的身份：由调用方明确传入，再与分工路由配置核对，不一致 / 缺失都在发送之前阻断；这是本机的编排约定（防循环、
防身份错位），不是操作系统级鉴权。当前主 Agent 从分工路由配置与环境里的防循环标记解析，不接受请求自报。
缺省 client-required：发任务之前先在 ZCode 桌面端自己的任务索引里确认会话已收录，确认不了就阻断（退出码 6），不回退。
退出码：0 成功 · 1 任务已发出但失败 · 2 参数错误 · 3 模型不可用（未发出）· 4 协议不可用（未发出）· 5 没有要指定的模型（仅看板可见模式）· 6 阻断（未发出，不回退）· 130 被中断`;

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
