/**
 * 派发的可信调用上下文：从分工路由配置（dispatch-plan.json，只有路由元信息、没有凭据）与环境变量解析
 * 「当前主 Agent 是谁」「当前进程是不是被派发出来的会话」，交给 native-dispatch.mjs 的 checkDispatchTrust / dispatchWithAdapter 校验。
 *
 * 调用入口（CLI / MCP）每次派发前都要调用它，把结果原样作为 options.trust 传给 dispatchWithAdapter：
 * 请求里自报的 primaryAgent 不参与判断，只有这里从磁盘和环境里读到的才算数。
 *
 * 查找顺序与派发脚本一致：Antigravity 插件根（看板先写这里）→ Codex / ZCode 技能包里的镜像（内容相同）。
 * 第一份存在的文件说了算：只有「不存在」（ENOENT）才去看下一份；第一份存在却读不出来、不是 JSON、没选主 Agent、主 Agent 不认识，
 * 都立即停下并如实报成 problem（primaryAgent 一律置空），由核心阻断——绝不回退去读后一份可能过期的镜像，也不猜。
 * 这个文件只读这几处路由文件，不读任何凭据，不执行命令；home / env / readFile / paths 都可以注入（测试用假 HOME）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeAgentKey } from './agent-registry.mjs';

/** 读文件失败时的错误码（只认大写字母与下划线，如 EACCES / EISDIR），只用来区分「不存在」和「读不出来」；原文不进结果。 */
const errno = (err) => (typeof err?.code === 'string' && /^[A-Z_]{2,24}$/.test(err.code) ? err.code : '未知错误');

/** 被派发出来的会话带的环境标记（由 skills-installer 生成的派发脚本写入）：非空 = 当前进程是执行者，不得再派发。 */
export const DISPATCHED_ENV = 'AGENT_BOARD_DISPATCHED';
export const DEPTH_ENV = 'AGENT_BOARD_DISPATCH_DEPTH';

/** 分工路由文件的查找顺序（都在 HOME 之下）。 */
export function routingPlanPaths(home) {
  return [
    path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'dispatch-plan.json'),
    path.join(home, '.agents', 'skills', 'delegate-to-codex', 'scripts', 'dispatch-plan.json'),
    path.join(home, '.agents', 'skills', 'delegate-to-zcode', 'scripts', 'dispatch-plan.json'),
  ];
}

/**
 * 解析可信调用上下文，返回冻结的 { primaryAgent, dispatchedBy, dispatchDepth, dispatched, entryAgent, planPath, problem }。
 *  - primaryAgent：分工路由配置里的当前主 Agent（规范化后的键）；读不到 / 没选 / 不认识时为 null，原因写在 problem；
 *  - dispatchedBy / dispatchDepth：环境里的派发标记；dispatched 为 true 表示当前进程本身是被派发出来的会话（任一标记非空即算）；
 *  - entryAgent：调用入口自己固定的身份（MCP 注册时的 --primary、CLI 的同名参数），规范化后原样带回，由核心与配置比对；
 *  - planPath：实际采用的那一份路由文件。
 */
export async function loadDispatchTrust({
  home = os.homedir(), env = process.env, entryAgent = null, readFile = (file) => fs.readFileSync(file, 'utf8'), paths = null,
} = {}) {
  const candidates = Array.isArray(paths) ? paths : routingPlanPaths(home);
  let primaryAgent = null;
  let planPath = null;
  let problem = null;
  for (const file of candidates) {
    let text;
    try {
      text = await readFile(file);
    } catch (err) {
      // 只有确实不存在才看下一份；存在却读不出来（权限、是目录、I/O 错误…）就停在这一份，不回退到后面的旧镜像
      if (err?.code === 'ENOENT') continue;
      planPath = file;
      problem = `分工路由配置读不出来（${errno(err)}）：停在查找顺序里第一份存在的文件，不去读后面的镜像`;
      return finish(planPath, null, problem, env, entryAgent);
    }
    planPath = file;
    let plan = null;
    try { plan = JSON.parse(text); } catch { problem = '分工路由配置不是合法的 JSON'; break; }
    const raw = plan?.primaryAgent;
    if (raw == null || (typeof raw === 'string' && raw.trim() === '')) { problem = '分工路由配置里没有选定主 Agent'; break; }
    primaryAgent = normalizeAgentKey(raw);
    if (!primaryAgent) problem = '分工路由配置里的主 Agent 不在注册表里';
    break;
  }
  if (!planPath && !problem) problem = '没有找到分工路由配置（dispatch-plan.json）：无法确认调用方是不是主 Agent';
  return finish(planPath, primaryAgent, problem, env, entryAgent);
}

/** 环境里的派发标记 + 路由结论 → 冻结的可信上下文。 */
function finish(planPath, primaryAgent, problem, env, entryAgent) {
  const rawBy = typeof env?.[DISPATCHED_ENV] === 'string' ? env[DISPATCHED_ENV].trim() : '';
  const dispatchedBy = rawBy || null;
  const depth = Number.parseInt(typeof env?.[DEPTH_ENV] === 'string' ? env[DEPTH_ENV].trim() : '', 10);
  const dispatchDepth = Number.isFinite(depth) && depth > 0 ? depth : 0;
  return Object.freeze({
    primaryAgent,
    dispatchedBy,
    dispatchDepth,
    dispatched: Boolean(dispatchedBy) || dispatchDepth > 0,
    entryAgent: entryAgent == null ? null : normalizeAgentKey(entryAgent),
    planPath,
    problem,
  });
}
