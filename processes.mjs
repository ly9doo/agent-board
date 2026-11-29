/**
 * 本机 Agent CLI 进程识别：只读 `ps` 的输出，用来补上日志覆盖不到的两段时间。
 *
 *  1. 纠错：ZCode CLI 被派发后如果异常退出，rollout 里不会留下结束标记；进程不在了就不能再算「运行中」。
 *  2. 占位：无头的 ZCode CLI 在第一次模型调用结束前不写任何日志，而首次调用常常要跑一两分钟。
 *     这段时间只能凭「本机有一个 ZCode CLI 进程刚启动」先显示成运行中，等日志里出现它的记录再换成正式卡片。
 *
 * ZCode CLI 一启动就把进程名改成 zcode-cli，命令行参数随之不可见；其余进程的命令行里可能带着提示词等参数。
 * 所以解析结果只保留 pid、父进程、启动时间与进程名（命令行首段的文件名），命令行其余内容解析完即丢弃，不输出。
 */
import { spawnSync } from 'node:child_process';

const PS_ARGS = ['-axo', 'pid=,ppid=,etime=,command='];
/** 旧版 CLI 不改进程名，只能按入口脚本名识别。 */
const LEGACY_ZCODE_RE = /zcode-entry\.cjs|zcode\.cjs/;
const CODEX_EXEC_RE = /\bcodex\b.*\bexec\b/;
/** ZCode 桌面端自己的进程：它托管的 CLI 会话由任务索引跟踪，不当作派发会话。 */
const MANAGED_ZCODE_RE = /^zcode-host-local|^zcode$/i;
const ZCODE_CLI_TITLE = 'zcode-cli';

/** ps 的 etime（[[dd-]hh:]mm:ss）换算成毫秒；解析不了返回 null。 */
export function parseEtime(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(text ?? '').trim());
  if (!m) return null;
  return ((Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 60 + Number(m[3])) * 60_000 + Number(m[4]) * 1000;
}

/**
 * `ps -axo pid=,ppid=,etime=,command=` 的输出 → Map<pid, { pid, ppid, startMs, name, legacyZcode, codexExec }>。
 * nowMs 是这次 ps 的取样时刻，用它减去已运行时长得到启动时间。
 */
export function parseProcessTable(stdout, nowMs = Date.now()) {
  const table = new Map();
  for (const line of String(stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const command = m[4];
    const elapsedMs = parseEtime(m[3]);
    table.set(Number(m[1]), {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      startMs: elapsedMs == null ? null : nowMs - elapsedMs,
      name: command.split(/\s+/)[0].split('/').pop(),
      legacyZcode: LEGACY_ZCODE_RE.test(command),
      codexExec: CODEX_EXEC_RE.test(command),
    });
  }
  return table;
}

/**
 * 桌面端自己托管的 CLI 会话：挂在 zcode-host-local-*（或主进程 ZCode）下面，子 Agent 的进程中间再隔一层 CLI。
 * 只认「第一个不是 CLI 的祖先」——在桌面端的工具终端里手动启动的 CLI 虽然祖上也有 ZCode，但中间隔着 shell，
 * 它同样只写 rollout、不进任务索引，所以按派发会话处理。
 */
export function isManagedZcode(table, row) {
  const seen = new Set([row.pid]);
  for (let cur = table.get(row.ppid); cur && !seen.has(cur.pid); cur = table.get(cur.ppid)) {
    seen.add(cur.pid);
    if (cur.name !== ZCODE_CLI_TITLE) return MANAGED_ZCODE_RE.test(cur.name);
  }
  return false;
}

/**
 * zcodeAlive：本机是否还有 ZCode CLI 进程（含桌面端托管的），只在确实一个都没有时才允许把会话判成已退出。
 * dispatched：桌面端之外启动的 ZCode CLI 进程，即别的 Agent 派发出来或在终端里手动启动的。
 */
export function summarizeZcode(table) {
  const dispatched = [];
  let zcodeAlive = false;
  let codexAlive = false;
  for (const row of table.values()) {
    if (row.codexExec) codexAlive = true;
    if (row.name !== ZCODE_CLI_TITLE && !row.legacyZcode) continue;
    zcodeAlive = true;
    if (row.name === ZCODE_CLI_TITLE && !isManagedZcode(table, row)) dispatched.push({ pid: row.pid, startMs: row.startMs });
  }
  return { zcodeAlive, codexAlive, dispatched };
}

function defaultRunPs() {
  return spawnSync('ps', PS_ARGS, { encoding: 'utf8', timeout: 1000, maxBuffer: 32 << 20 });
}

/**
 * 带缓存的进程检查，结果形如 { at, checked, zcodeAlive, codexAlive, dispatched }。
 * checked 为 false 表示这一轮没能取到进程表（Windows 没有 ps，或 ps 超时），此时两个存活标志都是 null。
 * runPs 与 platform 可注入，供自测使用。
 */
export function createProcessInspector({ runPs = defaultRunPs, platform = process.platform, cacheMs = 2000 } = {}) {
  let cache = { at: 0, checked: false, zcodeAlive: null, codexAlive: null, dispatched: [] };
  // 启动时间只在进程首次出现时算一次：etime 只有秒级精度，逐拍重算会抖动
  const startByPid = new Map();

  return function inspectCliProcesses() {
    const t = Date.now();
    // 取到过进程表就按 cacheMs 复用；没取到（两个存活标志为 null）也最多每秒重试一次
    if (t - cache.at < (cache.checked ? cacheMs : Math.min(1000, cacheMs))) return cache;
    let next = { at: t, checked: false, zcodeAlive: null, codexAlive: null, dispatched: [] };
    if (platform !== 'win32') {
      try {
        const res = runPs();
        if (res?.status === 0 && typeof res.stdout === 'string') {
          next = { at: t, checked: true, ...summarizeZcode(parseProcessTable(res.stdout, t)) };
        }
      } catch {}
    }
    const seen = new Set();
    next.dispatched = next.dispatched.map((proc) => {
      seen.add(proc.pid);
      const startMs = startByPid.get(proc.pid) ?? proc.startMs ?? t;
      startByPid.set(proc.pid, startMs);
      return { pid: proc.pid, startMs };
    });
    for (const pid of startByPid.keys()) if (!seen.has(pid)) startByPid.delete(pid);
    cache = next;
    return cache;
  };
}
