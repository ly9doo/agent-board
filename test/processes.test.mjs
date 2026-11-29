import test from 'node:test';
import assert from 'node:assert/strict';
import { createProcessInspector, isManagedZcode, parseEtime, parseProcessTable, summarizeZcode } from '../processes.mjs';

// 合成的 ps 输出：只借用真实输出的列格式，进程名与参数都是编造的
const PS_HEADER = '  PID  PPID    ELAPSED COMMAND\n';
const line = (pid, ppid, etime, command) => ` ${pid} ${ppid} ${etime} ${command}`;

function desktopTable() {
  return [
    line(1, 0, '10:00:00', '/sbin/launchd'),
    line(68436, 1, '01-15:18:11', 'ZCode'),
    line(68448, 68436, '01-15:18:11', '/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode --type=utility'),
    line(68455, 68448, '01-15:18:11', 'zcode-cli'),
    line(42559, 68455, '13:52:21', 'zcode-cli'),
  ].join('\n');
}

test('processes: etime 三种写法都换算成毫秒，解析不了返回 null', () => {
  assert.equal(parseEtime('00:00:05'), 5000);
  assert.equal(parseEtime('05:22'), 322000);
  assert.equal(parseEtime('13:52:21'), ((13 * 60 + 52) * 60 + 21) * 1000);
  assert.equal(parseEtime('01-15:18:11'), ((39 * 60 + 18) * 60 + 11) * 1000);
  assert.equal(parseEtime(''), null);
  assert.equal(parseEtime('abc'), null);
});

test('processes: 进程表只留 pid / 父进程 / 启动时间 / 进程名，命令行参数不进结果', () => {
  const secretPrompt = 'PROMPT-DO-NOT-LEAK-7f3a';
  const stdout = [
    line(501, 400, '00:01:40', `/Users/someone/.local/bin/node /Applications/ZCode.app/Contents/Resources/glm/zcode.cjs --prompt ${secretPrompt}`),
    line(502, 400, '00:00:30', `zcode-cli`),
    line(503, 400, '00:00:01', `/bin/zsh -c echo ${secretPrompt}`),
    'garbage line without columns',
  ].join('\n');
  const table = parseProcessTable(stdout, 1_000_000);
  assert.deepEqual([...table.keys()], [501, 502, 503]);
  assert.equal(table.get(501).name, 'node');
  assert.equal(table.get(501).legacyZcode, true);
  assert.equal(table.get(501).codexExec, false);
  assert.equal(table.get(501).startMs, 1_000_000 - 100_000);
  assert.equal(table.get(502).name, 'zcode-cli');
  assert.equal(table.get(503).name, 'zsh');
  const serialized = JSON.stringify([...table.values()]);
  assert.ok(!serialized.includes(secretPrompt), '参数值不得出现在解析结果里');
  assert.ok(!serialized.includes('--prompt'), '参数名也不得出现在解析结果里');
});

test('processes: 桌面端托管的 ZCode CLI 只计入存活，桌面端之外启动的才算派发进程', () => {
  const managed = parseProcessTable(desktopTable(), 10_000_000_000);
  let summary = summarizeZcode(managed);
  assert.equal(summary.zcodeAlive, true);
  assert.equal(summary.codexAlive, false);
  assert.deepEqual(summary.dispatched, [], 'zcode-host-local-1 / ZCode 之下的进程由任务索引跟踪');
  assert.equal(isManagedZcode(managed, managed.get(68455)), true);
  assert.equal(isManagedZcode(managed, managed.get(42559)), true, '嵌在另一个 CLI 进程下面的子进程同样算托管的');

  const stdout = `${desktopTable()}\n${[
    line(400, 1, '05:00:00', '/bin/zsh -il'),
    line(900, 400, '00:00:12', 'zcode-cli'),
    line(901, 400, '00:02:00', '/usr/local/bin/codex exec --json PROMPT-X'),
    line(902, 400, '00:00:01', 'grep zcode.cjs'),
    line(903, 902, '00:00:01', 'zcode-cli'),
    // 桌面端会话的工具终端里启动的 CLI：祖上有 ZCode，但中间隔着 shell
    line(910, 68455, '00:00:30', '/bin/zsh -c zcode --prompt PROMPT-Y'),
    line(911, 910, '00:00:25', 'zcode-cli'),
  ].join('\n')}`;
  const table = parseProcessTable(stdout, 500_000);
  summary = summarizeZcode(table);
  assert.equal(summary.zcodeAlive, true);
  assert.equal(summary.codexAlive, true);
  assert.deepEqual(summary.dispatched, [
    { pid: 900, startMs: 500_000 - 12_000 },
    { pid: 903, startMs: 500_000 - 1000 },
    { pid: 911, startMs: 500_000 - 25_000 },
  ], '按 pid 升序；旧版入口脚本名的匹配只计入存活，不占卡片');
  assert.equal(isManagedZcode(table, table.get(911)), false);
});

test('processes: 一个 ZCode CLI 进程都没有时才报 false，供「进程已退出」纠错使用', () => {
  const table = parseProcessTable(`${line(1, 0, '10:00:00', '/sbin/launchd')}\n${line(400, 1, '05:00:00', '/bin/zsh -il')}`, 0);
  assert.deepEqual(summarizeZcode(table), { zcodeAlive: false, codexAlive: false, dispatched: [] });
});

test('processes: 检查结果按间隔缓存，启动时间只算一次，取不到进程表时如实返回 null 并重试', async () => {
  let calls = 0;
  let stdout = `${line(1, 0, '10:00:00', '/sbin/launchd')}\n${line(900, 1, '00:00:12', 'zcode-cli')}`;
  let status = 0;
  const inspect = createProcessInspector({
    runPs: () => { calls += 1; return { status, stdout }; },
    platform: 'darwin',
    cacheMs: 60,
  });
  const first = inspect();
  assert.equal(first.checked, true);
  assert.equal(first.zcodeAlive, true);
  assert.equal(first.dispatched.length, 1);
  assert.equal(inspect(), first, '间隔内的再次调用复用缓存');
  assert.equal(calls, 1);

  // etime 每秒走一格：逐拍重算的启动时间会在两格之间抖动，这里应保持首次出现时算出的值
  await new Promise((resolve) => setTimeout(resolve, 90));
  stdout = `${line(1, 0, '10:00:00', '/sbin/launchd')}\n${line(900, 1, '00:00:13', 'zcode-cli')}`;
  const second = inspect();
  assert.equal(calls, 2);
  assert.equal(second.dispatched[0].pid, 900);
  assert.ok(Math.abs(second.dispatched[0].startMs - first.dispatched[0].startMs) < 1000);
  assert.ok(Date.now() - second.dispatched[0].startMs >= 11_000);

  status = 1;
  await new Promise((resolve) => setTimeout(resolve, 90));
  const failed = inspect();
  assert.equal(failed.checked, false);
  assert.equal(failed.zcodeAlive, null);
  assert.equal(failed.codexAlive, null);
  assert.deepEqual(failed.dispatched, []);
  assert.equal(calls, 3);

  // Windows 没有 ps：不执行任何命令
  let winCalls = 0;
  const onWindows = createProcessInspector({ runPs: () => { winCalls += 1; return { status: 0, stdout: '' }; }, platform: 'win32' });
  assert.equal(onWindows().checked, false);
  assert.equal(winCalls, 0);
});
