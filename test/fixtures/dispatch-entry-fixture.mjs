/**
 * 测试夹具：统一派发入口（native-dispatch-cli.mjs / agent-board-mcp.mjs）用的假 HOME——假的 ZCode 应用包（入口是假 app-server）、
 * 假 HOME 里的桌面索引、只有主 Agent 一项的分工路由配置。不碰真实 ~/.zcode，不启动任何真的 Agent。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FAKE_ZCODE_SERVER, makeZcodeIndex } from './zcode-desktop-index.mjs';
import { DEPTH_ENV, DISPATCHED_ENV } from '../../dispatch-trust.mjs';

const created = [];
process.on('exit', () => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });

/** 测试进程自己可能是被派发出来的（环境里带防循环标记）：子进程一律去掉，由各测试按需再加回来。 */
export const CLEAN_ENV = (() => { const env = { ...process.env }; delete env[DISPATCHED_ENV]; delete env[DEPTH_ENV]; return env; })();

/**
 * 假 HOME：primaryAgent 是分工路由里选定的主 Agent；listed 是假桌面索引收录的行（null = 不建索引）；env 覆盖子进程环境。
 * 没传 makeIndex 时收录假服务端将要报的会话 ID（sess_fake_1）。
 */
export function setupHome({ primaryAgent = 'codex', listed = [{}], env = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-entry-'));
  created.push(home);
  const work = path.join(home, 'work');
  fs.mkdirSync(work, { recursive: true });
  const app = path.join(home, 'Fake ZCode.app');
  fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'glm'), { recursive: true });
  fs.copyFileSync(FAKE_ZCODE_SERVER, path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs'));
  const planFile = path.join(home, '.gemini', 'config', 'plugins', 'shared-memory', 'dispatch-plan.json');
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, JSON.stringify({ primaryAgent }));
  if (listed) makeZcodeIndex(home, work, listed);
  const logFile = path.join(home, 'fake.log');
  const recordsDir = path.join(home, 'records');
  return {
    home, work, app, planFile, logFile, recordsDir,
    env: { ...CLEAN_ENV, HOME: home, AGENT_BOARD_ZCODE_APP: app, AGENT_BOARD_NODE: process.execPath, FAKE_LOG: logFile, ...env },
    setPrimary: (agent) => fs.writeFileSync(planFile, JSON.stringify({ primaryAgent: agent })),
    /** 假 app-server 记下的每一行（启动行 + 每个请求）。 */
    requests: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []),
    resetLog: () => fs.rmSync(logFile, { force: true }),
  };
}
