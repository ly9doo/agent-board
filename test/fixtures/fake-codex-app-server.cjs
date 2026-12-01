/**
 * 假的 Codex app-server：按行分隔的 JSON-RPC 2.0，方法名与应答形状与 test/codex-protocol-dispatch.test.mjs 里按真实协议核对的脚本一致
 * （initialize / initialized / model/list / thread/start / turn/start / turn/interrupt）。记下收到的每个请求与自己进程里的防循环标记；
 * 行为由环境变量控制。测试用一个壳脚本把它当作假的 codex 命令行（codex app-server）：不启动任何真的 Agent、不读真实的 ~/.codex。
 *   codex app-server --help   协议探测：打印一段含 app-server 的用法，退出码 0
 *   codex app-server          协议服务
 */
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'app-server' && args[1] === '--help') {
  process.stdout.write('Usage: codex app-server [OPTIONS] [COMMAND]\n\nRun the app server over stdio (JSON-RPC)\n');
  process.exit(0);
}
if (args.length !== 1 || args[0] !== 'app-server') {
  process.stderr.write('fake codex: only "app-server" is supported\n');
  process.exit(64);
}
const log = (obj) => { fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(obj) + '\n'); };
const THREAD = process.env.FAKE_THREAD_ID ?? '11111111-1111-4111-8111-111111111111';
const TURN = 'turn-0001';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
let buf = '';
log({ started: true, dispatched: process.env.AGENT_BOARD_DISPATCHED ?? null, depth: process.env.AGENT_BOARD_DISPATCH_DEPTH ?? null, argv: args });
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) handle(JSON.parse(line)); } });
process.stdin.on('end', () => process.exit(0));
function handle(msg) {
  if (msg.id != null && !msg.method) { log({ got: 'client-response', id: msg.id }); return; }
  log({ method: msg.method, params: msg.params });
  const reply = (result) => send({ id: msg.id, result });
  const fail = (code, message) => send({ id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      // 只带适配器要核对的那一项（codexHome）；真实应答里的其它内容与测试无关
      return reply({ codexHome: process.env.FAKE_CODEX_HOME ?? '/fake/codex', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake' });
    case 'model/list':
      if (process.env.FAKE_NO_MODEL_LIST) return fail(-32601, 'Unknown method: model/list');
      return reply({ data: [{ id: 'gpt-x', displayName: 'GPT X' }, { id: 'gpt-plan', displayName: 'GPT Plan' }], nextCursor: null });
    case 'thread/start': {
      const params = msg.params;
      const readOnly = params.sandbox === 'read-only';
      return reply({
        thread: { id: THREAD, sessionId: THREAD, ephemeral: false, preview: 'PREVIEW-SECRET', cwd: params.cwd, source: 'appServer', status: { type: 'idle' }, turns: [] },
        model: params.model ?? 'gpt-default', modelProvider: 'openai', approvalPolicy: 'never', reasoningEffort: null,
        sandbox: { type: readOnly ? 'readOnly' : 'workspaceWrite', writableRoots: readOnly ? [] : [params.cwd] },
        cwd: params.cwd,
      });
    }
    case 'turn/start':
      if (process.env.FAKE_REJECT_TURN) return fail(-32000, 'turn rejected by fake server');
      return reply({ turn: { id: TURN, status: 'completed', items: [{ id: 'i1', type: 'agentMessage', text: 'FAKE-REPLY' }, { id: 'i2', type: 'commandExecution', command: 'TOOL-SECRET', aggregatedOutput: 'TOOL-OUTPUT-SECRET', status: 'completed' }], error: null } });
    case 'turn/interrupt':
      return reply({});
    default:
      return fail(-32601, 'Unknown method ' + msg.method);
  }
}
