/**
 * 首页四端一致性（静态检查，不需要浏览器）：服务端注册表里每一个 Agent 在 public/ 的四个文件里都要有自己的位置。
 *  - index.html：列、标题、标签组、数据源行、卡片列表、空状态、快捷跳转，id 一律按 key 命名；
 *  - app.js：AGENTS / AGENT_LABEL 覆盖全部 key；没有会话来源的一端走 client（活动元数据），用量如实写「未提供」；
 *  - config-panel.js：HOME_AGENTS / AGENT_META / AGENT_EFFECT 覆盖全部 key；Gemini 的 MCP 入口只给可审阅文本、如实标「未验证」；
 *  - style.css：每一端都有标识色（深浅两套）、data-agent 规则与「首页展示」的隐藏规则；新用到的类都有样式。
 * 另外守住严格 CSP：页面没有内联脚本 / 样式 / 事件属性，两个脚本不碰 innerHTML 一类的 HTML 注入接口。
 * 真实浏览器里的对比度、键盘与 390px 无溢出由验收方在浏览器里核对，这里不冒充。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AGENT_KEYS } from '../agent-registry.mjs';

const read = (file) => fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
const html = read('index.html');
const app = read('app.js');
const panel = read('config-panel.js');
const css = read('style.css');
const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');

const quoted = (text) => [...text.matchAll(/'([^']+)'/g)].map((match) => match[1]);
/** 去掉块注释后再找 HTML 注入接口：文件头部的说明里会提到 innerHTML 这个词。 */
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const HOME_ONLY = AGENT_KEYS; // 首页有列的 Agent：与服务端 BOARD_AGENTS 一致
const CSS_KEYS = [...AGENT_KEYS, 'claude'];

test('首页 index.html：注册表里每一端都有自己的列（标题 / 标签 / 数据源行 / 卡片 / 空状态）与快捷跳转，id 按 key 命名', () => {
  for (const key of HOME_ONLY) {
    for (const id of [`col-${key}`, `h-${key}`, `chips-${key}`, `src-${key}`, `src-path-${key}`, `src-err-${key}`, `cards-${key}`, `empty-${key}`]) {
      assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length, 1, `index.html 里应当恰好有一个 id="${id}"`);
    }
    assert.match(html, new RegExp(`<section class="col" id="col-${key}" aria-labelledby="h-${key}">`), `${key} 的列用 aria-labelledby 指向自己的标题`);
    assert.match(html, new RegExp(`class="jump__link" href="#col-${key}" data-agent="${key}"`), `${key} 的快捷跳转`);
    assert.match(html, new RegExp(`class="jump__count" data-count="${key}" hidden`), `${key} 的跳转计数`);
    assert.match(html, new RegExp(`<span class="agent-mark" data-agent="${key}" aria-hidden="true">`), `${key} 的标识`);
  }
  // 品牌副标题与页面描述数的是全部几端，不漏掉新加的一端
  for (const name of ['Antigravity', 'Codex', 'ZCode', 'Gemini']) {
    assert.ok(html.includes(name), `index.html 应提到 ${name}`);
  }
  assert.match(html, /<p class="brand__sub">[^]*Gemini/);
  assert.match(html, /<meta name="description" content="[^]*Gemini/);
  // 启动屏的圆点与各端一一对应
  for (const key of ['ag', 'codex', 'zcode', 'gemini']) assert.match(html, new RegExp(`class="splash__dot splash__dot--${key}"`));
});

test('首页 index.html：严格 CSP——没有内联脚本、内联样式或事件属性，脚本都从 /self 加载', () => {
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[^<]*\S/.test(html), false, '不允许有内联脚本正文');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, '不允许内联事件属性（onclick= …）');
  assert.equal(/\sstyle\s*=/i.test(html), false, '不允许内联 style 属性');
  for (const [, src] of html.matchAll(/<script src="([^"]+)"/g)) assert.match(src, /^\/[\w.-]+\.js$/, `脚本只能从本站加载：${src}`);
  assert.match(html, /<link rel="stylesheet" href="\/style\.css">/);
});

test('app.js：AGENTS 与服务端注册表一致、每一端都有标签；不碰 innerHTML 一类的 HTML 注入接口', () => {
  const agents = quoted(/const AGENTS = \[([^\]]*)\]/.exec(app)?.[1] ?? '');
  assert.deepEqual(agents, [...AGENT_KEYS]);
  const labels = [...(/[^\n]*const AGENT_LABEL = \{([^}]*)\}/.exec(app)?.[1] ?? '').matchAll(/(\w+): '/g)].map((match) => match[1]);
  assert.deepEqual(labels, [...AGENT_KEYS]);
  // 首屏缓存 hiddenAgents 时按 AGENTS 过滤：缓存里塞别的 key 不会写进 <html>
  assert.match(app, /saved\.filter\(\(key\) => AGENTS\.includes\(key\)\)/);
  for (const source of [app, panel]) {
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(stripComments(source)), false, '不拼接 HTML：动态内容一律 textContent');
  }
});

test('app.js：没有会话来源的一端（带 client）不显示「显示 0 / 共 0」、不显示「暂无记录」，改为活动说明块；派发结论取自服务端的 target', () => {
  assert.match(app, /const clientCol = Boolean\(agent\.client\)/);
  assert.match(app, /const chips = clientCol \? clientChips\(agent\)/);
  assert.match(app, /无会话来源 · 仅活动元数据/);
  assert.match(app, /col\.empty\.hidden = items\.length > 0 \|\| Boolean\(activity\)/);
  assert.match(app, /agent\.target\?\.clientRequired \?\? null/);
  assert.match(app, /'发送前阻断'/);
  assert.match(app, /'用量 · 额度', '未提供'/, '额度没有数据源：如实写未提供，不伪造数字');
  assert.match(app, /const activity = clientCol && ok && col\.activity/, '数据源读取失败时照常显示读取失败，不拿活动块盖住错误');
  // 活动块里出现的类名都在样式表里
  for (const name of ['activity', 'activity__note', 'activity__facts', 'activity__row', 'activity__detail', 'activity__detail--error']) {
    assert.match(css, new RegExp(`\\.${name}[\\s{.,:]`), `style.css 应有 .${name}`);
  }
});

test('app.js：用量面板对「没有用量数据源」的一端如实写「未提供」，不计入速率样本，也不写「读取失败」', () => {
  assert.match(app, /const unavailable = !agent\.ok && !agent\.error && Boolean\(agent\.unavailable\)/);
  assert.match(app, /unavailable \? \['用量未提供', 'idle'\]/);
  assert.match(app, /setText\(tile\.fCalls\.value, unavailable \? '未提供'/);
  assert.match(app, /noSource \? '展示着的这几端没有可统计的用量数据源' : '日志读取失败，没有速率数据'/);
  assert.match(css, /\.uagent__note\s*\{/);
});

test('config-panel.js：首页展示 / 标识 / 生效说明覆盖全部 Agent；Gemini 的 MCP 入口只给可审阅文本并如实标「未验证」', () => {
  assert.deepEqual(quoted(/const HOME_AGENTS = \[([^\]]*)\]/.exec(panel)?.[1] ?? ''), [...AGENT_KEYS]);
  const block = (name) => new RegExp(`const ${name} = \\{([\\s\\S]*?)\\n  \\};`).exec(panel)?.[1] ?? '';
  const keysOf = (body) => [...body.matchAll(/^\s{4}(\w+): ['{]/gm)].map((match) => match[1]);
  assert.deepEqual(keysOf(block('AGENT_META')), [...AGENT_KEYS, 'claude']);
  assert.deepEqual(keysOf(block('AGENT_EFFECT')), [...AGENT_KEYS]);
  // MCP 说明块：只给文本（JSON 经 textContent 写进 <pre>），不替任何客户端写配置；注册与额度归属都如实为未验证
  // Gemini 卡片走独立分支，而且排在「状态未知」的通用判断之前：服务端的 agents 里没有 gemini，按通用路径会一直显示「请重新检测」，MCP 说明永远到不了
  const card = panel.slice(panel.indexOf('function agentCard(kind)'), panel.indexOf('function mcpBlock()'));
  assert.ok(card.indexOf("if (kind === 'gemini') {") < card.indexOf('const agent = state.config.agents?.[kind];'), 'Gemini 分支要在通用判断之前');
  assert.match(card, /if \(kind === 'gemini'\) \{\s*card\.append\(cardHead\(kind, '未验证', 'blocked'\)\);\s*card\.append\(note\('看板不为 Gemini 写任何配置/);
  assert.match(card, /card\.append\(mcpBlock\(\)\);\s*return card;/);
  assert.equal((card.match(/mcpBlock\(\)/g) ?? []).length, 1, 'MCP 说明只在 Gemini 分支里出现一次');
  const mcp = panel.slice(panel.indexOf('function mcpBlock()'));
  assert.match(mcp, /'Gemini 桌面端注册', '未验证', 'blocked'/);
  assert.match(mcp, /'额度归属', '未验证', 'blocked'/);
  assert.match(mcp, /text\('pre', 'cfg__pre', JSON\.stringify\(config, null, 2\)\)/);
  assert.match(mcp, /看板不会自动写入任何客户端/);
  assert.match(mcp, /mcp\.registration\.detail/, '未验证的结论取自服务端，不在页面里自己推断');
  assert.match(stripComments(panel), /四端都能当主 Agent/);
  assert.doesNotMatch(stripComments(panel), /三端都能当主 Agent/, '措辞不再停留在三端');
  // Gemini 的说明不承诺「看板可见模式一定能建会话并执行」：真实 ACP 只用假协议验证过
  assert.doesNotMatch(stripComments(panel), /会话会在 Gemini 的 ACP 服务里建出来并执行/);
  assert.match(panel, /gemini: '派发设计上走 Gemini\.app 内置 agy 的 ACP 协议建原生会话（只用假协议验证过，真实环境未验收）/);
  assert.match(stripComments(panel), /agent\.dispatch\.entry === 'mcp'\) parts\.push\(`通过本地 MCP 工具派发（注册未验证/);
  assert.match(css, /\.cfg__mcp\s*\{/);
  assert.match(css, /\.cfg__fact dd\[data-tone="blocked"\]/);
});

test('config-panel.js：真的跑一遍 agentCard("gemini")——走独立分支，渲染「未验证」标题与 MCP 说明块，不再落到「状态未知，请重新检测」', () => {
  // 不起浏览器：把 agentCard 的源码取出来，配上极简的节点与依赖桩（Gemini 分支只用到 el / cardHead / note / mcpBlock）
  const start = panel.indexOf('  function agentCard(kind) {');
  assert.ok(start >= 0);
  const source = panel.slice(start, panel.indexOf('\n  }\n', start) + 4);
  const calls = [];
  const node = (tag, cls) => ({ tag, cls, children: [], dataset: {}, append(...kids) { this.children.push(...kids); } });
  const stub = (name) => (...args) => { calls.push([name, ...args]); return node('stub', name); };
  const agentCard = new Function('el', 'cardHead', 'note', 'mcpBlock', 'state', 'CONNECTED', 'fileLine', 'PLUGIN_UPDATE', 'addAction', 'confirmBlock', 'send', 'render', 'ACTION', 'hintFor', 'globalConfirm', `${source}\nreturn agentCard;`)(
    (tag, cls) => node(tag, cls), stub('cardHead'), stub('note'), stub('mcpBlock'),
    { config: { agents: { antigravity: {}, codex: {}, zcode: {}, claude: {} } } }, {}, () => {}, {}, () => {}, () => {}, () => {}, () => {}, () => {}, {}, () => {}, () => {});
  const card = agentCard('gemini');
  assert.equal(card.dataset.agent, 'gemini');
  assert.deepEqual(calls.map(([name]) => name), ['cardHead', 'note', 'mcpBlock']);
  assert.deepEqual(calls[0].slice(1), ['gemini', '未验证', 'blocked']);
  assert.match(calls[1][1], /看板不为 Gemini 写任何配置/);
  assert.equal(calls.some(([, text]) => /状态未知|重新检测/.test(String(text ?? ''))), false, 'Gemini 卡片不再显示「状态未知，请重新检测」');
  // 对照：不在服务端 agents 里的端照旧走通用路径（状态未知 → 请重新检测），Gemini 是唯一走独立分支的
  calls.length = 0;
  agentCard('nope');
  assert.deepEqual(calls.map(([name]) => name), ['cardHead', 'note'], '通用路径：标题之后只有一条「请重新检测」提示');
  assert.deepEqual(calls[0].slice(1), ['nope', '状态未知', 'error']);
  assert.deepEqual(calls[1].slice(1, 2), ['这一端的接入状态没有检测出来，请点「重新检测」。']);
  assert.equal(calls[1][2], 'error');
});

test('style.css：每一端都有标识色（深浅两套）、data-agent 规则与首页展示的隐藏规则', () => {
  const dark = /:root \{([^}]*)\}/.exec(css)?.[1] ?? '';
  const light = /\[data-theme="light"\] \{([^}]*)\}/.exec(css)?.[1] ?? '';
  for (const key of CSS_KEYS) {
    for (const [name, block] of [['深色', dark], ['浅色', light]]) {
      assert.match(block, new RegExp(`--hue-${key}: #[0-9A-Fa-f]{6};`), `${name}主题缺 --hue-${key}`);
      assert.match(block, new RegExp(`--hue-${key}-soft: rgba\\(`), `${name}主题缺 --hue-${key}-soft`);
    }
    assert.match(css, new RegExp(`\\[data-agent="${key}"\\] \\{ --hue: var\\(--hue-${key}\\); --hue-soft: var\\(--hue-${key}-soft\\); \\}`), `缺 [data-agent="${key}"] 规则`);
  }
  for (const key of HOME_ONLY) {
    assert.match(css, new RegExp(`html\\[data-hidden-agents~="${key}"\\] #col-${key}\\b`), `缺 ${key} 的首页展示隐藏规则`);
  }
  // 新加的 Gemini 标识色与另外三端在深浅两套里都不是同一个值（一眼能分开）
  const hues = (block) => CSS_KEYS.map((key) => new RegExp(`--hue-${key}: (#[0-9A-Fa-f]{6});`).exec(block)?.[1]).filter(Boolean);
  for (const block of [dark, light]) assert.equal(new Set(hues(block)).size, hues(block).length, '各端标识色不重复');
  assert.match(css, /\.splash__dot--gemini \{ background: #f9a8d4;/);
});

test('style.css：数据源行的「只读 / 读取失败」标签与用量面板的状态胶囊不被 flex 收缩成逐字竖排', () => {
  // 中文可以在任意两个字之间换行：没有 nowrap 的 flex 子项被旁边的路径 / 错误文案挤窄时，会在字中间折行、竖成一列
  assert.match(css, /\.col__source > span:not\(\.col__error\) \{ flex: none; white-space: nowrap; \}/);
  assert.match(css, /\.col__source \.icon \{ flex: none; width: 14px; height: 14px; \}/);
  assert.match(css, /\.col__error \{ min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/, '错误文案自己省略，不挤标签');
  // 用量面板的状态胶囊放不下时整颗换行（容器允许换行）
  assert.match(css, /\.uagent__head \{ display: flex; flex-wrap: wrap;/);
  assert.match(css, /\.uagent__head > \.chip \{ flex: none; white-space: nowrap; \}/);
});

test('服务端 server.mjs：首页每一列的数据根目录与采集器都覆盖注册表里的全部 Agent（与前端 AGENTS 对齐）', () => {
  const meta = /const AGENT_META = \{([\s\S]*?)\n\};/.exec(server)?.[1] ?? '';
  for (const key of AGENT_KEYS) assert.match(meta, new RegExp(`^  ${key}: \\{`, 'm'), `AGENT_META 缺 ${key}`);
  const collectors = /const COLLECTORS = \{([^}]*)\}/.exec(server)?.[1] ?? '';
  for (const key of AGENT_KEYS) assert.match(collectors, new RegExp(`\\b${key}: collect\\w+`), `COLLECTORS 缺 ${key}`);
  // Gemini 的「作为派发目标」结论随快照下发，首页不说和适配器不一样的话
  assert.match(server, /finishAgent\('gemini', result\.items, \{[^}]*target: result\.target/);
});
