/**
 * 文档一致性（静态检查）：README 与验收文档里关于「四个 Agent 的主 Agent 规则、原生会话可见性、
 * Gemini 与 Antigravity 的独立额度、普通 CLI 不满足强保证」的说法不能丢，也不能退回「三端」的旧措辞；
 * 验收文档必须把真实客户端的一次性验收留给用户、结论栏留空，不含任何凭据或本机真实路径。
 * 这里只检查文字，不替代真实客户端里的验收。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const readme = fs.readFileSync(new URL('README.md', root), 'utf8');
const acceptancePath = 'docs/superpowers/acceptance/native-client-visibility.md';
const acceptance = fs.readFileSync(new URL(acceptancePath, root), 'utf8');

/** 与提交前敏感信息扫描同一组模式（只认完整长度，避免把示例片段当成凭据）。 */
const CREDENTIAL = /sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.|-----BEGIN [A-Z ]*PRIVATE KEY|postgres:\/\/|mysql:\/\/|mongodb(\+srv)?:\/\/|redis:\/\/|xox[baprs]-[0-9A-Za-z-]{10,}/;
/** 文档里的路径只能是通用占位或 /tmp 下的可丢弃文件，不写本机真实 HOME。 */
const LOCAL_PATH = /\/Users\/[^/\s]+|\/var\/folders\/|\/private\/(tmp|var)/;

test('README：四个 Agent 的主 Agent 规则——四端同级、都能当主 Agent，不再停留在「三端」', () => {
  assert.match(readme, /\*\*四个 Agent 的主 Agent 规则\*\*/);
  // 规则表：四端「能当主 Agent」一列都是「是」
  for (const label of ['Antigravity', 'Codex', 'ZCode', 'Gemini']) {
    assert.match(readme, new RegExp(`^\\| ${label} \\| 是 \\|`, 'm'), `规则表缺 ${label} 或它不能当主 Agent`);
  }
  // Antigravity 不能被派发、Gemini 作为目标会在发送前阻断，两条限制都要写在表里
  assert.match(readme, /^\| Antigravity \| 是 \| \*\*否\*\*/m);
  assert.match(readme, /^\| Gemini \| 是 \| [^\n]*派给它的任务会在发送前阻断/m);
  assert.match(readme, /四端都能当主 Agent/);
  assert.equal(readme.includes('三端都能当主 Agent'), false, '措辞不再停留在三端');
  // 首页栏数、「首页展示」复选框、hiddenAgents 的合法值、接入卡片与断点说明都按四端写，不残留旧的三端枚举
  for (const stale of ['**三栏**：Antigravity', '三个带 Agent 标识的复选框', '这三个 Agent 的名字', '四张卡片（Antigravity、Codex、ZCode、Claude Code）', '为三栏 + 底部记忆区']) {
    assert.equal(readme.includes(stale), false, `README 残留旧措辞：${stale}`);
  }
  assert.match(readme, /\*\*四栏\*\*：Antigravity ｜ Codex ｜ ZCode（智谱）｜ Gemini/);
  assert.match(readme, /四个带 Agent 标识的复选框（Antigravity、Codex、ZCode、Gemini）/);
  assert.match(readme, /或不是这四个 Agent 的名字/);
  // 第 5 步的 Gemini 卡片：不涉及文件，状态如实「未验证」
  assert.match(readme, /五张卡片（Antigravity、Codex、ZCode、Gemini、Claude Code）/);
  assert.match(readme, /Gemini 的卡片不涉及文件：标题状态如实写「未验证」/);
});

test('README：原生会话可见性缺省 client-required——两层状态、发送前阻断、普通 CLI 不满足强保证', () => {
  assert.match(readme, /\*\*原生会话可见性（缺省 `client-required`）\*\*/);
  assert.match(readme, /`clientVisibility` 取 `created`/);
  assert.match(readme, /`confirmed`/);
  for (const code of ['native_session_missing', 'protocol_unsupported', 'client_visibility_unconfirmed', 'conversation_not_persisted']) {
    assert.ok(readme.includes(code), `README 应列出原因码 ${code}`);
  }
  assert.match(readme, /\*\*普通 CLI 不满足强保证\*\*/);
  assert.match(readme, /不调用普通 CLI 回退/);
  // Codex 的本机证据要目录行与 hosts 行都说本机；Gemini 不建议用看板可见模式绕过（真实 ACP 未验收）
  assert.match(readme, /`host_kind = local`，缺 hosts 行不算/);
  assert.match(readme, /目录行不属于本机（Codex 的 hosts 行缺失或 `host_kind` 不是 local）/);
  assert.match(readme, /派给 Gemini 不建议用它绕过/);
  assert.doesNotMatch(readme, /会话会在 Gemini 的 ACP 服务里建出来并执行/);
});

test('README：Gemini 与 Antigravity 的独立额度不合并，Gemini 用量如实写未提供', () => {
  assert.match(readme, /\*\*Gemini 与 Antigravity 的独立额度\*\*/);
  assert.match(readme, /各自独立、不合并/);
  assert.match(readme, /用量未提供/);
  // Gemini 桌面端注册本地 MCP 未验证，不能写成「注册后就能派发」
  assert.match(readme, /桌面端能否注册未验证/);
  assert.equal(/注册后(就|即可|便能)(派发|发任务)/.test(readme), false, '不承诺注册后就能派发');
});

test('README：入口身份 --primary 必填、缺失与不一致的退出码、说明是本机编排约定而非 OS 级鉴权', () => {
  assert.match(readme, /\*\*入口身份 `--primary`（必填）\*\*/);
  assert.match(readme, /<codex\|zcode\|gemini\|antigravity>/);
  assert.match(readme, /不是操作系统级鉴权/);
  assert.match(readme, /\*\*入口命令\*\*（都要求 `--primary`，缺失 \/ 不合法 → 退出码 2，什么都不启动）/);
  assert.match(readme, /node agent-board-mcp\.mjs --primary gemini`（stdio MCP；缺 `--primary` 时服务不起）/);
});

test('README 与验收文档：已实现 / 未确认 / 阻断范围分开写，真实客户端的验收留给用户', () => {
  assert.match(readme, /\*\*已实现 \/ 未确认 \/ 阻断范围\*\*/);
  assert.match(readme, /不启动真实 Agent 会话/);
  // 链接文本按仓库习惯用反引号包住路径（[`path`](path)），这里只认链接目标
  assert.ok(readme.includes(`](${acceptancePath})`), 'README 应链接到验收文档');
  assert.ok(fs.existsSync(new URL(acceptancePath, root)), '验收文档应存在');
  assert.match(acceptance, /^## 结论表（由验收人填写）$/m);
  assert.match(acceptance, /\| 结论（已确认 \/ 未确认 \/ 阻断） \|/);
  // 结论表里每一行的结论、日期、版本、备注四栏都还空着：不由自动化测试代填
  const rows = acceptance.split('\n').filter((line) => /^\| [A-F] /.test(line));
  assert.equal(rows.length, 6, '结论表应有 A–F 六行');
  for (const row of rows) assert.match(row, /\|  \|  \| [^|]+ \|  \|$/, `结论栏应留空：${row}`);
});

test('验收文档：四端都有步骤或结论，派发命令都带 --primary（唯一不带的是「缺身份 → 退出码 2」的反例）', () => {
  for (const heading of ['## A. 派给 Codex', '## B. 派给 ZCode', '## C. 派给 Gemini', '## D. Gemini 当主 Agent', '## E. 入口身份与防循环', '## F. Gemini 与 Antigravity 的额度分开统计']) {
    assert.ok(acceptance.includes(heading), `验收文档缺「${heading}」`);
  }
  assert.match(acceptance, /阻断（client_visibility_unconfirmed）：Gemini/);
  assert.match(acceptance, /缺少 --primary/);
  assert.match(acceptance, /不是操作系统级鉴权/);
  // 只看命令本体（到行尾或反引号为止）：命令后面的说明文字里本来就会出现「缺少 --primary」
  const commands = [...acceptance.matchAll(/native-dispatch-cli\.mjs dispatch[^`\n]*/g)].map((match) => match[0]);
  assert.ok(commands.length >= 2, '至少有派给 Codex / ZCode 的命令');
  const withoutPrimary = commands.filter((command) => !/--primary/.test(command));
  assert.equal(withoutPrimary.length, 1, '只有一条派发命令不带 --primary');
  assert.match(withoutPrimary[0], /--target codex --task review/, '不带 --primary 的那条应是「缺身份」反例');
  assert.match(acceptance, /退出码 `2`，标准错误含「缺少 --primary」/);
  assert.match(acceptance, /假的原生协议服务器/);
  assert.match(acceptance, /不要把假协议测试通过当作真实客户端已接通/);
});

test('README 与验收文档：不含凭据模式与本机真实路径', () => {
  for (const [name, text] of [['README.md', readme], [acceptancePath, acceptance]]) {
    const hit = CREDENTIAL.exec(text);
    assert.equal(hit, null, `${name} 命中凭据模式：${hit?.[0]}`);
    const local = LOCAL_PATH.exec(text);
    assert.equal(local, null, `${name} 出现本机真实路径：${local?.[0]}`);
  }
});
