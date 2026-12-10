/*
 * Agent Board 前端逻辑
 * 无框架、无第三方依赖；在严格 CSP（无内联脚本 / 样式）下运行。
 * 动态内容一律通过 textContent 写入、绝不拼接 innerHTML；
 * 更新时按 key 就地复用 DOM 节点，只改发生变化的文字，以保留用户的展开状态。
 */
(() => {
  'use strict';

  const THEME_KEY = 'agent-board-theme';
  const USAGE_OPEN_KEY = 'agent-board-usage-open';
  /** 首页上隐藏了哪些 Agent：上次从服务端拿到的值缓存在这里，只为首屏不闪，真值始终以服务端为准。 */
  const HIDDEN_KEY = 'agent-board-hidden-agents';
  /** 首页上隐藏了哪些区块（Agent 列以外的，目前只有右侧的共享记忆栏）：同上。 */
  const HIDDEN_PANELS_KEY = 'agent-board-hidden-panels';
  const PANELS = ['memory'];
  const AGENTS = ['antigravity', 'codex', 'zcode'];

  // 主题在首屏绘制前确定（本脚本于 <head> 内同步加载），避免深浅色闪变
  (() => {
    let theme = null;
    try { theme = localStorage.getItem(THEME_KEY); } catch { /* 存储不可用时跟随系统 */ }
    if (theme !== 'dark' && theme !== 'light') theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
  })();

  // 首页展示设置同理：正文还没解析时先把上次保存的值写到 <html> 上，由样式表藏起对应的列，避免先画三列再收起
  (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]');
      if (Array.isArray(saved)) {
        const hidden = saved.filter((key) => AGENTS.includes(key));
        if (hidden.length) document.documentElement.dataset.hiddenAgents = hidden.join(' ');
      }
    } catch { /* 缓存不可用：等首份快照 */ }
  })();
  // 首页上隐藏的区块（共享记忆栏）同理
  (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(HIDDEN_PANELS_KEY) ?? '[]');
      if (Array.isArray(saved)) {
        const hidden = saved.filter((key) => PANELS.includes(key));
        if (hidden.length) document.documentElement.dataset.hiddenPanels = hidden.join(' ');
      }
    } catch { /* 缓存不可用：等首份快照 */ }
  })();

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STATUS_ORDER = ['running', 'blocked', 'error', 'idle', 'completed'];
  const STATUS_LABEL = { running: '运行中', blocked: '受阻', error: '出错', idle: '空闲', completed: '完成' };
  const CONN_LABEL = { connecting: '连接中…', live: '在线', reconnecting: '重连中…', stale: '数据延迟' };
  const TITLE_KIND_LABEL = {
    task: '标题来自 task.md',
    prompt: '标题来自首条指令',
    subagent: '子 Agent 会话',
    notice: '标题来自后台任务名',
    artifact: '标题来自产物文件',
    fallback: '无标题会话',
  };
  const ACTIVITY_LABEL = { messages: '消息', transcript: 'transcript 日志', steps: '步骤输出' };
  const OUTCOME_LABEL = { finished: '已完成', canceled: '已取消', timeout: '超时' };
  /** 阶段提醒：0 正常；1 耗时较长；2 疑似卡住（阶段持续很久，且日志也很久没有写入）。 */
  const PHASE_ALERT = { 1: '耗时较长', 2: '疑似卡住' };
  const PHASE_TONE = { waiting: 'blocked', answered: 'completed', error: 'error' };
  /** 思考、执行工具是「正在进行」的阶段，圆点闪烁；等待、已回复、出错是停住的状态。 */
  const PHASE_ACTIVE = new Set(['thinking', 'tool', 'compacting']);
  const ALIVE_TITLE = {
    zcode: 'rollout 最近一次写入的时间：每次模型调用结束才写一条记录，执行工具期间不会有新记录',
    codex: 'rollout 最近一条记录的时间',
    antigravity: 'transcript 最近一条记录（或最新一步的输出）的时间',
  };
  const ALL_TAB = '__all__';
  const AGENT_LABEL = { antigravity: 'Antigravity', codex: 'Codex', zcode: 'ZCode' };

  const state = { snapshot: null, conn: 'connecting', now: Date.now(), lastTickAt: 0, seeded: false, refreshing: false, assetsSig: null, memoryTab: ALL_TAB, memorySig: null, tabsSig: null, dispatchSig: null, usageOpen: false, hidden: [], hiddenSig: null, hiddenPanels: [], hiddenPanelsSig: null, releaseCheck: null };

  const el = (tag, className) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  };

  const icon = (name) => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  };

  /** 仅在文字变化时写 DOM，避免每秒的无谓重绘打断阅读与展开状态。 */
  const setText = (node, value) => {
    const text = value == null ? '' : String(value);
    if (node.textContent !== text) node.textContent = text;
  };

  /** data-* 有值才保留：传 true 写成空值开关，传字符串写成对应取值。 */
  const setData = (node, name, value) => {
    if (value) node.dataset[name] = value === true ? '' : String(value);
    else delete node.dataset[name];
  };

  const pad2 = (value) => String(value).padStart(2, '0');
  const clipText = (text, max) => (text && text.length > max ? `${text.slice(0, max)}…` : text ?? '');

  function stamp(ms) {
    const d = new Date(ms);
    const sameYear = d.getFullYear() === new Date(state.now).getFullYear();
    return `${sameYear ? '' : `${d.getFullYear()}-`}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fullTime(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function relTime(ms) {
    if (!ms) return '—';
    const diff = Math.max(0, state.now - ms);
    if (diff < 15e3) return '刚刚';
    if (diff < 60e3) return `${Math.floor(diff / 1e3)} 秒前`;
    if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
    if (diff < 12 * 3600e3) return `${Math.floor(diff / 3600e3)} 小时前`;
    return stamp(ms);
  }

  /** 时长：不足 1 小时显示 mm:ss，否则 h:mm:ss。 */
  function fmtDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    return `${hours ? `${hours}:${pad2(minutes)}` : pad2(minutes)}:${pad2(total % 60)}`;
  }

  /** 日志最近一次写入距今。与阶段计时并列，用来分辨「一直在干活」和「很久没动静」。 */
  function aliveText(ms) {
    const diff = Math.max(0, state.now - ms);
    if (diff < 10e3) return '日志刚刚有写入';
    if (diff < 60e3) return `日志 ${Math.floor(diff / 1e3)} 秒前有写入`;
    return diff < 12 * 3600e3 ? `日志 ${relTime(ms)}有写入` : `日志最后写入于 ${stamp(ms)}`;
  }

  /** 工具名去重计数：['Bash', 'Bash', 'Read'] → 'Bash ×2、Read'。 */
  function toolSummary(names) {
    const counts = new Map();
    for (const name of names ?? []) counts.set(name, (counts.get(name) ?? 0) + 1);
    return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join('、');
  }

  function shortPath(value) {
    if (!value) return '';
    let text = String(value);
    const home = state.snapshot?.server?.home;
    if (home && (text === home || text.startsWith(`${home}/`))) text = `~${text.slice(home.length)}`;
    if (text.length <= 46) return text;
    const parts = text.split('/');
    return parts.length > 3 ? `${parts[0]}/…/${parts.slice(-2).join('/')}` : text;
  }

  function fmtBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
    return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
  }

  function fmtCount(count) {
    if (!Number.isFinite(count)) return '—';
    if (count >= 1e8) return `${(count / 1e8).toFixed(2)} 亿`;
    if (count >= 1e4) return `${(count / 1e4).toFixed(1)} 万`;
    return count.toLocaleString('zh-CN');
  }

  /** token 数：万以上取整到万、亿保留两位，免得出现「6531.6 万」这种难读的数。 */
  function fmtTokens(count) {
    if (!Number.isFinite(count)) return '—';
    if (count >= 1e8) return `${(count / 1e8).toFixed(2)} 亿`;
    if (count >= 1e6) return `${Math.round(count / 1e4).toLocaleString('zh-CN')} 万`;
    if (count >= 1e4) return `${(count / 1e4).toFixed(1)} 万`;
    return Math.round(count).toLocaleString('zh-CN');
  }

  /** 速率：100 以上取整，以下保留一位小数。 */
  const fmtRate = (value) => (Number.isFinite(value) ? (value >= 100 ? Math.round(value).toLocaleString('zh-CN') : value.toFixed(1)) : '—');
  const clockTime = (ms, seconds = false) => {
    const d = new Date(ms);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}${seconds ? `:${pad2(d.getSeconds())}` : ''}`;
  };
  const svgEl = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  };

  /** data-ts 节点的文字：duration 已进行多久；countdown 距某个时刻还有多久；其余为相对时间。 */
  function tsText(kind, ms) {
    if (kind === 'duration') return fmtDuration(state.now - ms);
    if (kind === 'countdown') return ms > state.now ? `还有 ${fmtDuration(ms - state.now)}` : '时间已到';
    return relTime(ms);
  }

  const shortModel = (model) => (model ? String(model).split('/').pop() : '');

  function thoughtLabel(level) {
    if (level === 'enabled') return '思考已开启';
    if (level === 'disabled') return '思考已关闭';
    return level ? `思考 ${level}` : '';
  }

  // ---- 可折叠文本 ------------------------------------------------------------
  let clampMeasureQueued = false;

  function createClamp(lines) {
    const wrap = el('div', `clamp clamp--${lines}`);
    const text = el('div', 'clamp__text');
    const button = el('button', 'clamp__toggle');
    button.type = 'button';
    button.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    wrap.append(text, button);
    button.addEventListener('click', () => {
      const open = wrap.classList.toggle('clamp--open');
      button.setAttribute('aria-expanded', String(open));
      setText(button, open ? '收起' : '展开');
    });
    return { wrap, text, button };
  }

  function setClampText(clamp, value) {
    const text = value == null ? '' : String(value);
    if (clamp.text.textContent === text && !clamp.wrap.classList.contains('clamp--open')) return;
    clamp.text.textContent = text;
    clamp.wrap.classList.remove('clamp--open');
    clamp.button.setAttribute('aria-expanded', 'false');
    setText(clamp.button, '展开');
    clamp.wrap.dataset.dirty = '';
    // 同一轮更新合并到微任务里测量，不依赖动画帧：页面不在前台时收不到 rAF
    if (!clampMeasureQueued) {
      clampMeasureQueued = true;
      queueMicrotask(() => {
        clampMeasureQueued = false;
        measureClamps(document.querySelectorAll('.clamp[data-dirty]'));
      });
    }
  }

  /** 只有被截断的文本才显示「展开」。先全部读取再统一写入，避免读写交替反复触发布局。 */
  function measureClamps(nodes) {
    const truncated = [...nodes].map((wrap) => {
      const text = wrap.firstElementChild;
      return !wrap.classList.contains('clamp--open') && text.scrollHeight > text.clientHeight + 1;
    });
    nodes.forEach((wrap, index) => {
      wrap.lastElementChild.hidden = !truncated[index];
      delete wrap.dataset.dirty;
    });
  }

  // ---- 卡片内的行：summary（带标签的可展开摘要）/ meta（图标+文字）/ chips / list ----
  function buildRow(spec) {
    if (spec.type === 'summary') {
      const root = el('div', 'row row--summary');
      const label = el('span', 'row__tag');
      const clamp = createClamp(spec.lines ?? 3);
      root.append(label, clamp.wrap);
      return updateRow({ key: spec.key, type: 'summary', root, label, clamp }, spec);
    }
    if (spec.type === 'meta') {
      const root = el('div', 'row row--meta');
      const iconWrap = el('span', 'row__icon');
      const text = el('span', 'row__text');
      root.append(iconWrap, text);
      return updateRow({ key: spec.key, type: 'meta', root, iconWrap, text, iconName: '' }, spec);
    }
    if (spec.type === 'chips') {
      const root = el('div', 'row row--chips');
      return updateRow({ key: spec.key, type: 'chips', root, nodes: [] }, spec);
    }
    if (spec.type === 'phase') {
      const root = el('div', 'row row--phase');
      const main = el('div', 'phase__main');
      const dot = el('span', 'phase__dot');
      dot.setAttribute('aria-hidden', 'true');
      const label = el('span', 'phase__label');
      const time = el('time', 'phase__time');
      time.dataset.tsKind = 'duration';
      time.dataset.tsPrefix = '已 ';
      const alert = el('span', 'phase__alert');
      main.append(dot, label, time, alert);
      const sub = el('div', 'phase__sub');
      const tag = el('span', 'phase__tag');
      tag.textContent = '推断';
      tag.title = '日志里没有这一阶段的直接记录，是按工具类型与耗时推断的';
      const alive = el('span', 'phase__alive');
      alive.dataset.tsKind = 'alive';
      const detail = el('span', 'phase__detail');
      sub.append(tag, alive, detail);
      root.append(main, sub);
      return updateRow({ key: spec.key, type: 'phase', root, label, time, alert, sub, tag, alive, detail }, spec);
    }
    const root = el('ul', 'row__list');
    return updateRow({ key: spec.key, type: 'list', root, nodes: [] }, spec);
  }

  /** data-ts 节点的时间戳变了才重写属性与文字；没变时文字由每秒的 tick 负责。 */
  function setStamp(node, ms, title, text) {
    if (!ms || node.dataset.ts === String(ms)) return;
    node.dataset.ts = String(ms);
    node.dateTime = new Date(ms).toISOString();
    node.title = title;
    setText(node, text);
  }

  function updateRow(row, spec) {
    if (row.type === 'summary') {
      setText(row.label, spec.label);
      setData(row.root, 'tone', spec.tone);
      setClampText(row.clamp, spec.text);
    } else if (row.type === 'meta') {
      if (row.iconName !== (spec.icon ?? '')) {
        row.iconName = spec.icon ?? '';
        row.iconWrap.replaceChildren(icon(row.iconName || 'file'));
      }
      setText(row.text, spec.text);
      row.root.title = spec.title ?? '';
      setData(row.root, 'mono', spec.mono ? true : null);
      setData(row.root, 'alert', spec.alert ? true : null);
      row.root.hidden = !spec.text;
    } else if (row.type === 'chips') {
      reconcile(row.root, row.nodes, spec.chips ?? [], () => el('span', 'chip'), (node, chip) => {
        setText(node, chip.text);
        setData(node, 'tone', chip.tone);
        node.title = chip.title ?? '';
      });
    } else if (row.type === 'phase') {
      const { phase } = spec;
      setData(row.root, 'tone', spec.tone);
      setData(row.root, 'active', spec.active ? true : null);
      row.root.title = phase.note ?? '';
      setText(row.label, phase.label);
      setStamp(row.time, phase.sinceMs, `本阶段开始于 ${fullTime(phase.sinceMs)}`, `已 ${fmtDuration(state.now - phase.sinceMs)}`);
      setStamp(row.alive, phase.aliveMs, spec.aliveTitle, aliveText(phase.aliveMs));
      row.alive.hidden = !phase.aliveMs;
      setText(row.alert, PHASE_ALERT[phase.level] ?? '');
      row.alert.hidden = !phase.level;
      row.tag.hidden = !phase.inferred;
      setText(row.detail, phase.detail ?? '');
      row.detail.hidden = !phase.detail;
      row.sub.hidden = row.tag.hidden && row.alive.hidden && row.detail.hidden;
    } else {
      reconcile(row.root, row.nodes, spec.items ?? [], () => el('li'), (node, item) => setText(node, item));
    }
    return row;
  }

  /** 子节点数量一致时就地更新，否则整体重建（标签组与列表都很短）。 */
  function reconcile(parent, nodes, specs, create, update) {
    if (nodes.length !== specs.length) {
      for (const node of nodes) node.remove();
      nodes.length = 0;
      for (const spec of specs) {
        const node = create();
        nodes.push(node);
        parent.append(node);
      }
    }
    specs.forEach((spec, index) => update(nodes[index], spec));
  }

  function applyRows(container, card, name, specs) {
    const current = card[name];
    const reusable = current.length === specs.length && current.every((row, index) => row.key === specs[index].key && row.type === specs[index].type);
    if (reusable) {
      current.forEach((row, index) => updateRow(row, specs[index]));
      return;
    }
    const rows = specs.map(buildRow);
    container.replaceChildren(...rows.map((row) => row.root));
    card[name] = rows;
  }

  // ---- 各端各自的行模型 --------------------------------------------------------
  /** 运行中的卡片第一行：当前阶段与本阶段已用时（逐秒刷新）。只有运行中的会话带 phase。 */
  function phaseRow(item, agent) {
    let phase = item.status === 'running' ? item.phase : null;
    if (!phase) return null;
    // 占位卡片（按进程启动时间显示）还没有日志，不显示「日志多久前有写入」
    if (item.provisional) phase = { ...phase, aliveMs: null };
    return {
      key: 'phase',
      type: 'phase',
      phase,
      tone: PHASE_TONE[phase.key] ?? (phase.level === 2 ? 'error' : phase.level === 1 ? 'blocked' : 'running'),
      active: PHASE_ACTIVE.has(phase.key),
      aliveTitle: ALIVE_TITLE[agent],
    };
  }

  const ROWS = {
    zcode(item) {
      const phase = phaseRow(item, 'zcode');
      const body = phase ? [phase] : [];
      const meta = [];
      if (item.status === 'error' && item.summaryKind === 'error') {
        body.push({ key: 'summary', type: 'summary', label: '出错原因', text: item.summary, lines: 3, tone: 'error' });
      } else if (item.summary) {
        body.push({ key: 'summary', type: 'summary', label: '最终回复', text: item.summary, lines: 4 });
      }
      const chips = [];
      const progress = item.status === 'running' ? item.progress : null;
      if (progress) {
        // 有了实时阶段就不再用标签重复「轮次进行中」：阶段行本身在逐秒说明它在做什么
        if (!phase) chips.push({ text: progress.pending ? '等待续跑' : '轮次进行中', tone: 'running', title: item.basis });
        // 本轮起点早于日志回看范围时，次数与已用时都只是下限
        const prefix = progress.partial ? '≥' : '';
        if (progress.calls != null) {
          chips.push({ text: `${prefix}${progress.calls} 次模型调用`, title: progress.partial ? '本轮开始于现有日志的起点之前，次数为下限' : '本轮累计的模型调用次数' });
          chips.push({ text: `${prefix}${progress.toolCalls} 次工具调用` });
          if (progress.compactions > 0) chips.push({ text: `上下文压缩 ${progress.compactions} 次` });
        }
        if (progress.lastTools?.length) chips.push({ text: `最近：${toolSummary(progress.lastTools)}`, title: '最近一次模型回复请求执行的工具' });
      }
      if (item.rollout) {
        chips.push({ text: `rollout 记录 ${fmtBytes(item.rollout.sizeBytes)}`, title: '只提取每次模型调用的状态元数据（完成原因、时间、工具名、token 用量），不输出请求头与对话内容' });
        if (item.rollout.growthBytesPerMin != null) {
          const growth = item.rollout.growthBytesPerMin;
          chips.push({ text: `${growth >= 0 ? '+' : '-'}${fmtBytes(Math.abs(growth))}/分钟`, tone: growth > 0 ? 'running' : 'idle' });
        }
      }
      if (item.pinned) chips.push({ text: '置顶' });
      if (item.group) chips.push({ text: `分组：${item.group}` });
      if (chips.length) body.push({ key: 'tags', type: 'chips', chips });
      if (item.workspace) meta.push({ key: 'ws', type: 'meta', icon: 'folder', text: shortPath(item.workspace), title: item.workspace });
      const model = [shortModel(item.model), item.mode ? `${item.mode} 模式` : '', thoughtLabel(item.thoughtLevel)].filter(Boolean).join(' · ');
      if (model) meta.push({ key: 'model', type: 'meta', icon: 'cpu', text: model });
      const tokens = [
        progress?.contextTokens != null ? `上下文 ${fmtCount(progress.contextTokens)} tokens` : '',
        progress?.outputTokens != null ? `本轮输出 ${fmtCount(progress.outputTokens)} tokens${progress.partial ? '（下限）' : ''}` : '',
      ].filter(Boolean);
      if (tokens.length) meta.push({ key: 'tokens', type: 'meta', icon: 'database', text: tokens.join(' · '), title: '上下文 = 最近一次模型调用的输入规模；本轮输出 = 本轮累计生成' });
      meta.push(item.provisional
        ? { key: 'id', type: 'meta', icon: 'bolt', text: `本机进程 ${item.provisional.pid}`, mono: true, title: 'ZCode CLI 进程的 PID；会话 ID 要等第一条模型调用记录写入后才有' }
        : { key: 'id', type: 'meta', icon: 'bolt', text: item.id, mono: true, title: 'ZCode 任务（会话）ID' });
      return { body, meta };
    },

    codex(item) {
      const phase = phaseRow(item, 'codex');
      const body = phase ? [phase] : [];
      const meta = [];
      if (item.summary) {
        const fromMemory = item.summarySource === 'memory';
        body.push({ key: 'summary', type: 'summary', label: fromMemory ? '记忆摘要' : '本轮结论', text: item.summary, lines: 4, tone: fromMemory ? 'muted' : null });
      }
      if (item.status === 'running') {
        const last = item.lastItem ? `最近：${item.lastItem.label}${item.lastItem.detail ? ` · ${clipText(item.lastItem.detail, 60)}` : ''}` : null;
        const chips = phase ? [] : [{ text: item.basis || '轮次进行中', tone: 'running' }];
        if (last) chips.push({ text: last });
        if (chips.length) body.push({ key: 'tags', type: 'chips', chips });
      }
      if (item.workspace) meta.push({ key: 'ws', type: 'meta', icon: 'folder', text: shortPath(item.workspace), title: item.workspace });
      const source = [item.source, item.cliVersion ? `v${String(item.cliVersion).replace(/^v/, '')}` : ''].filter(Boolean).join(' · ');
      if (source) meta.push({ key: 'source', type: 'meta', icon: 'bolt', text: `来源 ${source}` });
      if (item.lastItem) {
        const failed = /fail|error|abort|declin|reject/i.test(`${item.lastItem.status ?? ''} ${item.lastItem.label}`);
        meta.push({ key: 'last', type: 'meta', icon: 'layers', text: `最近 ${item.lastItem.label}${item.lastItem.detail ? `：${clipText(item.lastItem.detail, 80)}` : ''}`, alert: failed });
      }
      meta.push({ key: 'tokens', type: 'meta', icon: 'database', text: `累计 ${fmtCount(item.totalTokens)} tokens · 记录 ${fmtBytes(item.sizeBytes)}` });
      meta.push({ key: 'id', type: 'meta', icon: 'file', text: `线程 ${item.id}`, mono: true });
      return { body, meta };
    },

    antigravity(item) {
      const phase = phaseRow(item, 'antigravity');
      const body = phase ? [phase] : [];
      const meta = [];
      const signal = item.signal ?? null;
      const status = STATUS_LABEL[item.status] ? item.status : 'idle';
      const kindChips = [{ text: TITLE_KIND_LABEL[item.titleKind] ?? '会话', title: 'brain 目录不记录会话标题，标题由以上来源推断' }];
      if (item.status === 'running') kindChips.push({ text: '日志持续写入', tone: 'running', title: `${ACTIVITY_LABEL[item.activitySource] ?? '文件'}最近有更新` });
      if (item.subagent) kindChips.push({ text: `子 Agent · ${item.subagent.type ?? 'generic'}`, title: item.subagent.role });
      if (item.subagents?.length) kindChips.push({ text: `派生 子 Agent × ${item.subagents.length}`, title: item.subagents.map((subagent) => subagent.role).join('、') });
      body.push({ key: 'kinds', type: 'chips', chips: kindChips });

      if (item.summaryKind === 'result') {
        body.push({ key: 'summary', type: 'summary', label: '上报结果', text: item.summary, lines: 4 });
      } else if (signal?.kind === 'report') {
        body.push({
          key: 'signal',
          type: 'chips',
          chips: [{ text: signal.code ?? '上报', tone: status }, ...(signal.detail ? [{ text: signal.detail }] : []), { text: `来自 ${signal.from}` }],
        });
        if (item.summaryKind === 'report') body.push({ key: 'summary', type: 'summary', label: '上报内容', text: item.summary, lines: 4 });
      } else if (signal?.kind === 'notice') {
        const tone = signal.outcome === 'finished' ? (signal.exitCode ? 'error' : 'completed') : signal.outcome === 'timeout' ? 'blocked' : 'idle';
        body.push({
          key: 'signal',
          type: 'chips',
          chips: [{ text: `后台任务${OUTCOME_LABEL[signal.outcome] ?? '已结束'}${signal.exitCode != null ? `（退出码 ${signal.exitCode}）` : ''}`, tone }, { text: signal.text, title: signal.text }],
        });
        if (item.summaryKind === 'notice') body.push({ key: 'summary', type: 'summary', label: '任务输出', text: item.summary, lines: 4, tone: 'muted' });
      }

      const prompt = item.latestPrompt ?? (item.summaryKind === 'prompt' ? item.summary : null);
      if (prompt && prompt !== item.title) body.push({ key: 'prompt', type: 'summary', label: '最新指令', text: prompt, lines: 2, tone: 'muted' });
      if (item.task?.todos?.length) body.push({ key: 'todos', type: 'list', items: item.task.todos.slice(0, 4) });

      meta.push(item.workspace
        ? { key: 'ws', type: 'meta', icon: 'folder', text: shortPath(item.workspace), title: item.workspace }
        : { key: 'ws', type: 'meta', icon: 'folder', text: '工作区未知（brain 目录未记录）' });
      if (item.stepCount) meta.push({ key: 'steps', type: 'meta', icon: 'bolt', text: `已执行 ${item.stepCount} 步 · 最近写入：${ACTIVITY_LABEL[item.activitySource] ?? '文件'}` });
      if (item.subagents?.length) meta.push({ key: 'subagents', type: 'meta', icon: 'users', text: `派生 子 Agent × ${item.subagents.length}：${clipText(item.subagents.map((subagent) => subagent.role).join('、'), 80)}` });
      if (item.task) meta.push({ key: 'task', type: 'meta', icon: 'file', text: `task.md：已完成 ${item.task.done}/${item.task.total}` });
      if (item.artifacts?.length) {
        const latest = item.artifacts[0];
        meta.push({
          key: 'artifact',
          type: 'meta',
          icon: 'layers',
          text: `产物：${latest.scope}/${clipText(latest.name, 28)}${item.artifacts.length > 1 ? ` 等 ${item.artifacts.length} 个` : ''}`,
          title: item.artifacts.map((artifact) => `${artifact.scope}/${artifact.name}`).join('\n'),
        });
      }
      meta.push({ key: 'id', type: 'meta', icon: 'file', text: `会话 ${item.id.slice(0, 8)}${item.subagent?.parent ? ` · 父会话 ${item.subagent.parent.slice(0, 8)}` : ''}`, mono: true });
      return { body, meta };
    },
  };

  // ---- 渲染与数据绑定 ----------------------------------------------------------
  function init() {
    const $ = (id) => document.getElementById(id);
    const refs = {
      conn: $('conn'),
      connText: $('connText'),
      clock: $('clock'),
      themeBtn: $('themeBtn'),
      refreshBtn: $('refreshBtn'),
      usageBtn: $('usageBtn'),
      usagePanel: $('usagePanel'),
      usageBody: $('usageBody'),
      usageSub: $('usageSub'),
      usageClose: $('usageClose'),
      dispatches: $('dispatches'),
      dispatchCount: $('dispatch-count'),
      dispatchList: $('dispatch-list'),
      memMeta: $('memMeta'),
      memLabel: $('memMeta').querySelectorAll(':scope > span')[0],
      memPath: $('memPath'),
      memTime: $('memTime'),
      memTabs: $('memTabs'),
      memPanel: $('memPanel'),
      live: $('live'),
      toast: $('toast'),
      topbar: document.querySelector('.topbar'),
      versionLabel: $('versionLabel'),
      checkUpdateBtn: $('checkUpdateBtn'),
      updateBar: $('updateBar'),
      updateText: $('updateText'),
      restartBtn: $('restartBtn'),
      reloadBtn: $('reloadBtn'),
      releaseBar: $('releaseBar'),
      releaseText: $('releaseText'),
      installUpdateBtn: $('installUpdateBtn'),
      releaseLink: $('releaseLink'),
      releaseTokenBtn: $('releaseTokenBtn'),
      releaseClose: $('releaseClose'),
      jumpLinks: AGENTS.map((key) => document.querySelector(`.jump__link[data-agent="${key}"]`)),
      memoryPanel: $('memory'),
      memoryJump: document.querySelector('.jump__link[href="#memory"]'),
      jumpCounts: AGENTS.map((key) => document.querySelector(`.jump__count[data-count="${key}"]`)),
      cols: Object.fromEntries(AGENTS.map((key) => [key, {
        section: $(`col-${key}`),
        chips: $(`chips-${key}`),
        chipsSig: null,
        source: $(`src-${key}`),
        sourceLabel: $(`src-${key}`).querySelectorAll(':scope > span')[0],
        sourcePath: $(`src-path-${key}`),
        sourceError: $(`src-err-${key}`),
        cards: $(`cards-${key}`),
        empty: $(`empty-${key}`),
        cardsById: new Map(),
      }])),
    };
    const baseTitle = document.title;

    // 运行中卡片的流光描边靠 @property 才能平滑旋转；不支持的浏览器保留静态描边
    if (typeof CSS !== 'undefined' && typeof CSS.registerProperty === 'function') document.documentElement.classList.add('flow');

    /** 顶栏在窄窗口会折行：把实际高度回写给粘性表头的偏移量 */
    function syncTopbar() {
      const height = Math.ceil(refs.topbar.getBoundingClientRect().height);
      if (height) document.documentElement.style.setProperty('--topbar-real', `${height}px`);
    }

    function announce(text) {
      refs.live.textContent = '';
      setTimeout(() => { refs.live.textContent = text; }, 40);
    }

    let toastTimer = 0;
    function showToast(text, tone) {
      setText(refs.toast, text);
      setData(refs.toast, 'tone', tone);
      refs.toast.dataset.show = 'true';
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { refs.toast.dataset.show = 'false'; }, 3200);
    }

    // 供「记忆配置」弹窗（config-panel.js）复用的小工具；checkUpdate：保存 GitHub 令牌后立刻验证一次（config-panel.js 调用）
    window.AgentBoard = {
      ui: { el, icon, setText, setData, shortPath, fullTime, showToast, announce, home: () => state.snapshot?.server?.home ?? '' },
      checkUpdate: () => checkLatestRelease(),
    };

    // ---- 代码更新提示与平滑重启 ----------------------------------------------------
    const restartState = { pending: null, timer: 0 };

    /** 启动后代码有改动：服务端改动需重启，页面改动需刷新。重启过程中保持「正在重启」不被覆盖。 */
    function renderUpdate(update) {
      if (restartState.pending) return;
      const serverChanged = Boolean(update?.serverChanged);
      const assetsChanged = assetsStale(update);
      refs.updateBar.hidden = !serverChanged && !assetsChanged;
      if (refs.updateBar.hidden) return;
      setData(refs.updateBar, 'tone', null);
      refs.restartBtn.hidden = !serverChanged;
      refs.reloadBtn.hidden = !assetsChanged;
      const parts = [];
      if (serverChanged) parts.push('服务端代码已更新，重启服务后生效');
      if (assetsChanged) parts.push('页面文件已更新，刷新后生效');
      setText(refs.updateText, `${parts.join('；')}。`);
    }

    function releaseDate(value) {
      if (!value) return '';
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('zh-CN');
    }

    /** 不需要用户动手的提示（检查失败、已是最新）显示一会儿就收起，不留成一条永远在的红条；「发现新版本」与
     *  「缺 GitHub 令牌 / 令牌不被认」带着按钮，留到用户处理或手动关闭为止。结果本身一直留在内存里，不受提示栏收起的影响。 */
    const RELEASE_NOTICE_MS = 12_000;
    let releaseHideTimer = 0;

    /** 顶栏的版本号。每秒的总渲染只调用它：提示栏（renderReleaseCheck）不归总渲染管，否则它的收起会被下一秒的渲染撤销。 */
    function renderVersion() {
      const current = state.snapshot?.server?.version;
      setText(refs.versionLabel, current ? `v${current}` : 'v—');
    }

    function renderReleaseCheck(result = state.releaseCheck) {
      renderVersion();
      clearTimeout(releaseHideTimer);
      if (!result) {
        refs.releaseBar.hidden = true;
        return;
      }
      refs.releaseBar.hidden = false;
      refs.installUpdateBtn.hidden = true;
      refs.releaseLink.hidden = true;
      refs.releaseTokenBtn.hidden = true;
      setData(refs.releaseBar, 'tone', result.error ? 'error' : null);
      // 「正在检查…」是调用时临时传进来的对象，不是 state.releaseCheck 本身，不会被当成结果自动收起
      const isFinal = result === state.releaseCheck && !result.installing;
      const hideSoon = () => { if (isFinal) releaseHideTimer = setTimeout(() => { refs.releaseBar.hidden = true; }, RELEASE_NOTICE_MS); };
      if (result.error) {
        setText(refs.releaseText, result.error);
        // 没给 GitHub 令牌、或者令牌不被 GitHub 认：给出直达「记忆配置 → 检查更新的令牌」的按钮，等用户处理，不自动收起
        if (result.reason === 'GITHUB_TOKEN_MISSING' || result.reason === 'GITHUB_TOKEN_REJECTED') {
          refs.releaseTokenBtn.hidden = false;
          setText(refs.releaseTokenBtn, result.reason === 'GITHUB_TOKEN_MISSING' ? '设置令牌' : '检查令牌');
        } else hideSoon();
        return;
      }
      const release = result.release;
      if (!release) {
        setText(refs.releaseText, '没有读到 GitHub Release 信息');
        hideSoon();
        return;
      }
      if (!result.available) {
        // 服务端回报的当前版本优先（提示栏不归每秒的总渲染管，不能依赖那一刻的快照）
        const current = result.currentVersion ?? state.snapshot?.server?.version;
        setText(refs.releaseText, `当前已是最新版本 v${current ?? release.version}`);
        hideSoon();
      } else {
        const date = releaseDate(release.publishedAt);
        const summary = String(release.body ?? '').replace(/\s+/g, ' ').trim();
        const suffix = summary ? `：${clipText(summary, 150)}` : '';
        setText(refs.releaseText, `发现新版本 v${release.version}${date ? `（${date}）` : ''}${suffix}`);
        if (release.url) {
          refs.releaseLink.href = release.url;
          refs.releaseLink.hidden = false;
        }
        if (result.supported && result.asset) {
          refs.installUpdateBtn.hidden = false;
          refs.installUpdateBtn.disabled = Boolean(result.installing);
          refs.installUpdateBtn.setAttribute('aria-busy', String(Boolean(result.installing)));
          setText(refs.installUpdateBtn, result.installing ? '正在更新…' : '立即更新');
        } else {
          setText(refs.releaseText, `${refs.releaseText.textContent}。${result.target?.reason ?? result.assetError ?? '当前运行方式不支持自动替换'}`);
        }
      }
    }

    /** 服务端只知道页面文件「相对它启动」有没有变，服务重启后它一律回答「没变」；所以只和本页加载时记下的指纹比：
     *  不同说明本页落后于磁盘上的文件（无论服务重启过没有），相同说明本页已是最新版。 */
    function assetsStale(update = state.snapshot?.update) {
      if (!update?.assetsSig || state.assetsSig == null) return false;
      return update.assetsSig !== state.assetsSig;
    }

    function showRestarting() {
      refs.updateBar.hidden = false;
      setData(refs.updateBar, 'tone', null);
      const byLaunchd = restartState.pending.managed === 'launchd';
      setText(refs.updateText, byLaunchd ? '正在重启服务：已通知 launchd 重新拉起，页面将自动恢复…' : '正在重启服务：新进程接管端口后页面将自动恢复…');
      refs.restartBtn.hidden = true;
      refs.reloadBtn.hidden = true;
    }

    /** 重启后收到的第一份快照：页面文件有改动就整页刷新，否则提示版本并收起提示条。 */
    function onRestarted(snapshot) {
      clearTimeout(restartState.timer);
      const pending = restartState.pending;
      restartState.pending = null;
      refs.restartBtn.removeAttribute('aria-busy');
      if (pending.assetsChanged) { location.reload(); return; }
      refs.updateBar.hidden = true;
      announce('服务已重启');
      showToast(`服务已重启：v${snapshot.server?.version ?? ''}`);
    }

    async function restartServer() {
      if (restartState.pending) return;
      refs.restartBtn.setAttribute('aria-busy', 'true');
      try {
        // 写接口要求携带进程级令牌，与配置中心共用同一套跨站防护
        const config = await fetch('/api/memory-config', { cache: 'no-store' }).then((response) => response.json());
        const response = await fetch('/api/restart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nonce: config.nonce }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
        restartState.pending = { startedAt: state.snapshot?.server?.startedAt ?? null, assetsChanged: assetsStale(), managed: data.managed };
        showRestarting();
        restartState.timer = setTimeout(() => {
          restartState.pending = null;
          refs.restartBtn.removeAttribute('aria-busy');
          refs.updateBar.hidden = false;
          setData(refs.updateBar, 'tone', 'error');
          setText(refs.updateText, '重启超时：服务尚未恢复。launchd 托管时会自动重新拉起；也可稍后点击「刷新页面」，或运行 start.sh --status 查看。');
          refs.restartBtn.hidden = false;
          refs.reloadBtn.hidden = false;
        }, 20000);
      } catch (error) {
        refs.restartBtn.removeAttribute('aria-busy');
        showToast(`重启失败：${error.message}`, 'error');
      }
    }

    refs.restartBtn.addEventListener('click', restartServer);
    refs.reloadBtn.addEventListener('click', () => location.reload());

    let releaseCheckInFlight = null;
    /** 检查一次更新，返回最终结果（{ error, reason } 或 { available, release, … }）。顶栏的「检查更新」与「记忆配置 → 检查更新的令牌」
     *  里保存后的验证共用：同时发起的几次拿到的是同一次检查的结果。 */
    function checkLatestRelease() {
      if (releaseCheckInFlight) return releaseCheckInFlight;
      releaseCheckInFlight = (async () => {
        refs.checkUpdateBtn.setAttribute('aria-busy', 'true');
        refs.checkUpdateBtn.disabled = true;
        renderReleaseCheck({ error: '正在检查 GitHub 最新版本…' });
        try {
          const response = await fetch('/api/update/check', { cache: 'no-store', headers: { Accept: 'application/json' } });
          const result = await response.json().catch(() => ({}));
          // reason：没给令牌（GITHUB_TOKEN_MISSING）/ 令牌被拒（GITHUB_TOKEN_REJECTED），提示条据此给出「设置令牌」按钮
          if (!response.ok) throw Object.assign(new Error(result.error ?? `HTTP ${response.status}`), { reason: result.reason ?? null });
          state.releaseCheck = result;
          renderReleaseCheck();
          showToast(result.available ? `发现新版本 v${result.release.version}` : `当前已是最新版本 v${result.currentVersion}`);
          announce(result.available ? `发现新版本 v${result.release.version}` : '当前已是最新版本');
        } catch (error) {
          state.releaseCheck = { error: `更新检查失败：${error.message}`, reason: error.reason ?? null };
          renderReleaseCheck();
          showToast(state.releaseCheck.error, 'error');
        } finally {
          refs.checkUpdateBtn.disabled = false;
          refs.checkUpdateBtn.removeAttribute('aria-busy');
        }
        return state.releaseCheck;
      })();
      const pending = releaseCheckInFlight;
      const settle = () => { if (releaseCheckInFlight === pending) releaseCheckInFlight = null; };
      pending.then(settle, settle);
      return pending;
    }

    async function installLatestRelease() {
      const result = state.releaseCheck;
      if (!result?.available || !result.supported || !result.asset || result.installing) return;
      state.releaseCheck = { ...result, installing: true };
      renderReleaseCheck();
      refs.checkUpdateBtn.disabled = true;
      try {
        const config = await fetch('/api/memory-config', { cache: 'no-store' }).then((response) => response.json());
        const response = await fetch('/api/update/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nonce: config.nonce, tag: result.release.tag }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw Object.assign(new Error(data.error ?? `HTTP ${response.status}`), { reason: data.reason ?? null });
        state.releaseCheck = { ...result, installing: true, accepted: true };
        renderReleaseCheck();
        setText(refs.releaseText, `正在下载 v${result.release.version}，完成后会自动重启…`);
        announce(`正在更新到 v${result.release.version}`);
      } catch (error) {
        state.releaseCheck = { ...result, installing: false, error: `自动更新失败：${error.message}`, reason: error.reason ?? null };
        renderReleaseCheck();
        showToast(state.releaseCheck.error, 'error');
      } finally {
        refs.checkUpdateBtn.disabled = false;
      }
    }

    refs.checkUpdateBtn.addEventListener('click', checkLatestRelease);
    refs.installUpdateBtn.addEventListener('click', installLatestRelease);
    refs.releaseTokenBtn.addEventListener('click', () => {
      // 收起提示条，直接打开「记忆配置 → 检查更新的令牌」
      clearTimeout(releaseHideTimer);
      refs.releaseBar.hidden = true;
      window.AgentBoard.configPanel?.open('github');
    });
    refs.releaseClose.addEventListener('click', () => {
      // 只收起提示条：结果留在内存里（「立即更新」需要的状态不受影响），再点「检查更新」会重新显示
      clearTimeout(releaseHideTimer);
      refs.releaseBar.hidden = true;
    });

    function setConn(next) {
      if (state.conn === next) return;
      state.conn = next;
      refs.conn.dataset.state = next;
      setText(refs.connText, CONN_LABEL[next]);
      // 状态文字变宽变窄会让窄窗口里的顶栏重新折行
      syncTopbar();
    }

    function createCard() {
      const root = el('li', 'card');
      root.dataset.status = 'idle';
      const head = el('div', 'card__head');
      const badge = el('span', 'badge');
      const dot = el('span', 'badge__dot');
      dot.setAttribute('aria-hidden', 'true');
      const badgeText = el('span', 'badge__text');
      badge.append(dot, badgeText);
      const time = el('time', 'card__time');
      head.append(badge, time);
      const title = el('h3', 'card__title');
      const body = el('div', 'card__body');
      const meta = el('div', 'card__meta');
      const basis = el('p', 'card__basis');
      root.append(head, title, body, meta, basis);
      return { root, badgeText, time, title, body, meta, basis, ts: null, status: null, bodyRows: [], metaRows: [] };
    }

    function updateCard(card, key, item) {
      if (card.status !== item.status) {
        const label = state.snapshot?.agents?.[key]?.label ?? key;
        if (state.seeded && card.status) announce(`${label}：《${clipText(item.title, 28)}》${STATUS_LABEL[card.status]} → ${STATUS_LABEL[item.status] ?? item.status}`);
        card.status = item.status;
        card.root.dataset.status = item.status;
      }
      setText(card.badgeText, STATUS_LABEL[item.status] ?? item.status);
      // 运行中的 ZCode 卡片右上角显示本轮已用时并逐秒跳动，其余卡片显示最近活动是多久前
      const progress = key === 'zcode' && item.status === 'running' ? item.progress : null;
      const since = progress?.sinceMs || null;
      const ts = since || Math.max(item.updatedAt ?? 0, item.lastActivityMs ?? 0, item.rollout?.mtimeMs ?? 0) || null;
      if (card.ts !== ts) {
        card.ts = ts;
        card.time.hidden = !ts;
        if (ts) {
          card.time.dateTime = new Date(ts).toISOString();
          card.time.dataset.ts = String(ts);
          card.time.title = since
            ? `${item.provisional ? 'CLI 进程启动于' : '本轮开始于'} ${fullTime(ts)}`
            : fullTime(ts);
        }
      }
      setData(card.time, 'tsKind', since ? 'duration' : null);
      setData(card.time, 'tsPrefix', since ? `已运行${progress.partial ? ' ≥ ' : ' '}` : null);
      // 疑似卡住时整张卡片的运行中着色转为出错色（见样式）
      setData(card.root, 'phaseLevel', item.phase?.level >= 2 ? 2 : null);
      setText(card.title, item.title || '（无标题）');
      card.title.title = item.title && item.title.length > 60 ? item.title : '';
      const { body, meta } = ROWS[key](item);
      applyRows(card.body, card, 'bodyRows', body);
      applyRows(card.meta, card, 'metaRows', meta);
      setText(card.basis, item.basis ? `依据：${item.basis}` : '');
      card.basis.hidden = !item.basis;
    }

    function renderAgent(key, agent, source) {
      const col = refs.cols[key];
      const items = agent.items ?? [];
      const counts = agent.counts ?? {};
      const chips = STATUS_ORDER.filter((status) => counts[status] > 0).map((status) => ({ text: `${STATUS_LABEL[status]} ${counts[status]}`, tone: status }));
      chips.push({ text: `显示 ${items.length} / 共 ${agent.total ?? items.length}` });
      const chipsSig = chips.map((chip) => chip.text).join('|');
      if (col.chipsSig !== chipsSig) {
        col.chipsSig = chipsSig;
        col.chips.replaceChildren(...chips.map((chip) => {
          const node = el('span', 'chip');
          node.textContent = chip.text;
          setData(node, 'tone', chip.tone);
          return node;
        }));
      }
      const ok = source.ok !== false;
      setData(col.source, 'ok', ok ? 'true' : 'false');
      setText(col.sourceLabel, ok ? '只读' : '读取失败');
      col.source.title = agent.policy ?? '';
      setText(col.sourcePath, shortPath(agent.root));
      col.sourcePath.title = agent.root ?? '';
      setText(col.sourceError, ok ? '' : clipText(source.error, 160));
      col.sourceError.hidden = ok;

      const alive = new Set(items.map((item) => item.id));
      for (const [id, card] of col.cardsById) {
        if (!alive.has(id)) { card.root.remove(); col.cardsById.delete(id); }
      }
      let cursor = col.cards.firstElementChild;
      for (const item of items) {
        let card = col.cardsById.get(item.id);
        if (!card) {
          card = createCard();
          col.cardsById.set(item.id, card);
        }
        updateCard(card, key, item);
        // 服务端按状态与更新时间排序：位置变化时整体移动节点，避免重建卡片
        if (card.root !== cursor) col.cards.insertBefore(card.root, cursor);
        else cursor = cursor.nextElementSibling;
      }
      col.empty.hidden = items.length > 0;
      setText(col.empty, ok ? '暂无记录' : `数据源读取失败：${source.error ?? '未知错误'}`);
    }

    function renderDispatches(list) {
      refs.dispatches.hidden = !list.length;
      if (!list.length) { state.dispatchSig = null; return; }
      setText(refs.dispatchCount, `× ${list.length}`);
      const sig = list.map((entry) => `${entry.id}:${entry.mtimeMs}:${entry.sizeBytes}`).join('|');
      if (sig === state.dispatchSig) return;
      state.dispatchSig = sig;
      refs.dispatchList.replaceChildren(...list.map((entry) => {
        const item = el('div', 'dispatch');
        const meta = el('div', 'dispatch__meta');
        const name = el('span', 'dispatch__name');
        name.textContent = entry.file.split('/').pop();
        name.title = entry.file;
        const time = el('time', 'dispatch__time');
        time.dataset.ts = String(entry.mtimeMs);
        time.dataset.tsSuffix = ` · ${entry.lines} 行`;
        time.dateTime = new Date(entry.mtimeMs).toISOString();
        time.title = fullTime(entry.mtimeMs);
        const text = el('p', 'dispatch__text');
        text.textContent = entry.heading || entry.summary || '（无摘要）';
        meta.append(name, time);
        item.append(meta, text);
        return item;
      }));
    }

    /** 首页上当前展示的 Agent：在「记忆配置 → 5. Agent 接入 → 首页展示」里取消勾选的不占列，也不计入标题上的运行数与用量看板。 */
    const shownAgents = () => AGENTS.filter((key) => !state.hidden.includes(key));

    /** 应用首页展示设置：列与快捷跳转直接藏起来，用量面板里对应的卡片摘掉；重新展示后由随后的一次渲染补回来。 */
    function applyHidden(hidden) {
      const list = AGENTS.filter((key) => Array.isArray(hidden) && hidden.includes(key));
      const sig = list.join('|');
      if (sig === state.hiddenSig) return;
      state.hidden = list;
      state.hiddenSig = sig;
      AGENTS.forEach((key, index) => {
        const hide = list.includes(key);
        refs.cols[key].section.hidden = hide;
        refs.jumpLinks[index].hidden = hide;
      });
      if (list.length) document.documentElement.dataset.hiddenAgents = list.join(' ');
      else delete document.documentElement.dataset.hiddenAgents;
      try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(list)); } catch { /* 存储不可用时仅本次生效 */ }
      for (const key of list) usageDom.agents.get(key)?.root.remove();
      // 列数变了，剩下几列的宽度跟着变：折叠摘要是否被截断要全部重量一次
      for (const key of shownAgents()) for (const wrap of refs.cols[key].cards.querySelectorAll('.clamp')) wrap.dataset.dirty = '';
    }

    /** 首页上隐藏的区块（同一个设置里取消勾选的「共享记忆」）：栏与顶部的跳转入口直接藏起来。只是不显示，记忆目录照常读取。 */
    function applyHiddenPanels(hidden) {
      const list = PANELS.filter((key) => Array.isArray(hidden) && hidden.includes(key));
      const sig = list.join('|');
      if (sig === state.hiddenPanelsSig) return;
      state.hiddenPanels = list;
      state.hiddenPanelsSig = sig;
      const hide = list.includes('memory');
      refs.memoryPanel.hidden = hide;
      refs.memoryJump.hidden = hide;
      if (list.length) document.documentElement.dataset.hiddenPanels = list.join(' ');
      else delete document.documentElement.dataset.hiddenPanels;
      try { localStorage.setItem(HIDDEN_PANELS_KEY, JSON.stringify(list)); } catch { /* 存储不可用时仅本次生效 */ }
    }

    function renderJump(agents) {
      let running = 0;
      for (const key of shownAgents()) {
        const index = AGENTS.indexOf(key);
        const counts = agents[key]?.counts ?? {};
        running += counts.running ?? 0;
        const attention = (counts.blocked ?? 0) + (counts.error ?? 0);
        const alert = !counts.running && attention > 0;
        const count = refs.jumpCounts[index];
        count.hidden = !counts.running && !attention;
        setText(count, String(counts.running || attention));
        refs.jumpLinks[index].title = counts.running ? `${counts.running} 个任务运行中` : attention ? `${attention} 个任务受阻或出错` : '';
        setData(refs.jumpLinks[index], 'alert', alert);
      }
      document.title = running > 0 ? `(${running}) ${baseTitle}` : baseTitle;
    }

    // ---- 共享记忆 --------------------------------------------------------------
    const note = (text) => {
      const paragraph = el('p', 'mcard__note');
      paragraph.textContent = text;
      return paragraph;
    };

    function section(titleText, body, id) {
      const node = el('section', 'mcard');
      node.setAttribute('aria-labelledby', id);
      const heading = el('h3', 'mem-section');
      heading.id = id;
      heading.textContent = titleText;
      node.append(heading, body);
      return node;
    }

    function clampedLine(text, lines) {
      const clamp = createClamp(lines);
      setClampText(clamp, text);
      return clamp.wrap;
    }

    function feedList(entries) {
      const list = el('ol', 'feed');
      for (const entry of entries) {
        const item = el('li', 'feed__item');
        const meta = el('div', 'feed__meta');
        const tag = el('span', 'tag');
        tag.textContent = entry.tool || '未知工具';
        setData(tag, 'tool', String(entry.tool ?? '').toLowerCase());
        const date = el('time', 'feed__date');
        // 条目里写了时分秒的（新约定）连日期一起显示；此前各端只写日期，照旧只显示日期
        const stamp = entry.date ? (entry.time ? `${entry.date} ${entry.time}` : entry.date) : '';
        date.dateTime = entry.time && entry.date ? `${entry.date}T${entry.time}` : stamp;
        date.textContent = stamp;
        meta.append(tag, date);
        if (entry.project) {
          const project = el('span', 'feed__project');
          project.textContent = entry.project;
          meta.append(project);
        }
        item.append(meta, clampedLine(entry.text, 4));
        list.append(item);
      }
      return list;
    }

    function renderTabs(projects, selected) {
      const tabsSig = projects.map((project) => project.id).join('|');
      if (state.tabsSig !== tabsSig) {
        state.tabsSig = tabsSig;
        refs.memTabs.replaceChildren(...[ALL_TAB, ...projects.map((project) => project.id)].map((id) => {
          const tab = el('button', 'tab');
          tab.type = 'button';
          tab.id = `tab-mem-${id}`;
          tab.dataset.tab = id;
          tab.setAttribute('role', 'tab');
          tab.setAttribute('aria-controls', 'memPanel');
          tab.addEventListener('click', () => selectTab(id, false));
          return tab;
        }));
      }
      for (const tab of refs.memTabs.children) {
        const id = tab.dataset.tab;
        const active = id === selected;
        setText(tab, id === ALL_TAB ? '全部' : projects.find((project) => project.id === id)?.name ?? id);
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
      }
      refs.memPanel.setAttribute('aria-labelledby', `tab-mem-${selected}`);
    }

    function renderMemoryPanel(memory, selected) {
      const projects = memory.projects ?? [];
      const fragment = document.createDocumentFragment();
      if (!memory.available) {
        fragment.append(note('未找到共享记忆目录'));
      } else if (selected === ALL_TAB) {
        const list = el('ol', 'plist');
        for (const project of projects) {
          const item = el('li');
          const button = el('button', 'pitem');
          button.type = 'button';
          button.setAttribute('aria-label', `查看 ${project.name} 的共享记忆`);
          button.addEventListener('click', () => selectTab(project.id, true));
          const head = el('span', 'pitem__head');
          const name = el('span');
          name.textContent = project.name;
          const count = el('span', 'pitem__count');
          count.textContent = `待办 ${project.todos.length} · 交接 ${project.handoffs.length}`;
          head.append(name, count);
          const paths = el('span', 'pitem__paths');
          paths.textContent = project.localPaths.map(shortPath).join('、') || (project.indexed ? '' : '未在 MEMORY.md 索引中登记');
          paths.title = project.localPaths.join('\n');
          button.append(head);
          if (paths.textContent) button.append(paths);
          const latest = project.error ? `读取失败：${project.error}` : project.status[0] ?? project.todos[0] ?? null;
          if (latest) {
            const row = el('span', 'pitem__latest');
            row.append(clampedLine(latest, 2));
            button.append(row);
          }
          item.append(button);
          list.append(item);
        }
        fragment.append(section('项目概览', projects.length ? list : note('projects/ 下暂无项目档案'), 'mem-sec-projects'));
        const recent = memory.recentHandoffs ?? [];
        fragment.append(section('最近交接', recent.length ? feedList(recent) : note('暂无交接记录'), 'mem-sec-handoffs'));
      } else {
        const project = projects.find((entry) => entry.id === selected);
        const statusList = el('ul', 'slist');
        for (const line of project.status) {
          const item = el('li');
          item.append(clampedLine(line, 3));
          statusList.append(item);
        }
        fragment.append(section('当前状态', project.status.length ? statusList : note(project.error ? `读取失败：${project.error}` : '暂无状态记录'), 'mem-sec-status'));
        const todoList = el('ol', 'tlist');
        for (const todo of project.todos) {
          const item = el('li');
          item.textContent = todo;
          todoList.append(item);
        }
        fragment.append(section('下一步待办', project.todos.length ? todoList : note('暂无待办'), 'mem-sec-todos'));
        const handoffs = [...project.handoffs].reverse();
        fragment.append(section('最近交接', handoffs.length ? feedList(handoffs) : note('暂无交接记录'), 'mem-sec-handoffs'));
      }
      refs.memPanel.replaceChildren(fragment);
    }

    function renderMemory(memory) {
      const projects = memory.projects ?? [];
      const available = memory.available !== false;
      setData(refs.memMeta, 'ok', available ? 'true' : 'false');
      setText(refs.memLabel, available ? '只读' : '不可用');
      setText(refs.memPath, shortPath(memory.root));
      refs.memPath.title = memory.root ?? '';
      const latestMs = Math.max(memory.indexMtimeMs ?? 0, ...projects.map((project) => project.mtimeMs ?? 0), 0) || null;
      refs.memTime.hidden = !latestMs;
      if (latestMs) {
        refs.memTime.dataset.ts = String(latestMs);
        refs.memTime.dataset.tsPrefix = '更新于 ';
        refs.memTime.title = fullTime(latestMs);
      }
      setText(refs.memTime, latestMs ? `更新于 ${relTime(latestMs)}` : '');
      // 仅在记忆内容真的变化时重建面板，避免打断阅读与展开状态
      const sig = JSON.stringify([available, memory.indexMtimeMs ?? null, memory.recentHandoffs ?? [], projects.map((project) => [project.id, project.name, project.localPaths, project.indexed, project.mtimeMs, project.status, project.todos, project.handoffs, project.error])]);
      if (sig === state.memorySig) return;
      state.memorySig = sig;
      const selected = state.memoryTab !== ALL_TAB && projects.some((project) => project.id === state.memoryTab) ? state.memoryTab : ALL_TAB;
      state.memoryTab = selected;
      renderTabs(projects, selected);
      renderMemoryPanel(memory, selected);
    }

    function selectTab(id, focus) {
      state.memoryTab = id;
      state.memorySig = null;
      if (state.snapshot) renderMemory(state.snapshot.memory);
      if (focus) {
        for (const tab of refs.memTabs.children) if (tab.dataset.tab === id) tab.focus();
      }
    }

    function renderAll() {
      const snapshot = state.snapshot;
      if (!snapshot) return;
      const agents = snapshot.agents ?? {};
      const sources = snapshot.sources ?? {};
      applyHidden(snapshot.hiddenAgents);
      applyHiddenPanels(snapshot.hiddenPanels);
      for (const key of shownAgents()) renderAgent(key, agents[key] ?? {}, sources[key] ?? { ok: false, error: '无数据源状态' });
      renderDispatches(agents.codex?.dispatches ?? []);
      renderJump(agents);
      renderMemory(snapshot.memory ?? { available: false, projects: [], recentHandoffs: [] });
      renderUpdate(snapshot.update);
      renderVersion();
      syncTopbar();
      measureClamps(document.querySelectorAll('.clamp[data-dirty]'));
      renderUsage();
    }

    // ---- 实时通道（SSE）与手动刷新 ------------------------------------------------
    function applySnapshot(snapshot) {
      const previousVersion = state.snapshot?.server?.version;
      // 更新器只重启服务，浏览器继续使用原窗口；版本切换后重新加载整页以获得新版 JS / CSS。
      if (state.releaseCheck?.accepted && snapshot.server?.version === state.releaseCheck.release?.version && previousVersion !== snapshot.server.version) {
        state.releaseCheck = null;
        window.location.reload();
        return;
      }
      state.snapshot = snapshot;
      state.now = snapshot.server?.now || Date.now();
      // 第一份快照：本页加载的就是此刻的页面文件，记下指纹，之后变了才提示刷新
      if (state.assetsSig == null) state.assetsSig = snapshot.update?.assetsSig ?? '';
      if (state.releaseCheck?.installing && previousVersion && snapshot.server?.version !== previousVersion) state.releaseCheck = null;
      renderAll();
      state.seeded = true;
      // 重启后新进程的启动时间不同：SSE 自动重连拿到的第一份快照即视为重启完成
      const startedAt = snapshot.server?.startedAt ?? null;
      if (restartState.pending && startedAt && startedAt !== restartState.pending.startedAt) onRestarted(snapshot);
    }

    function onTick(event) {
      let now = Number(JSON.parse(event.data)?.now);
      if (!(now > 0)) now = Date.now();
      state.now = now;
      state.lastTickAt = Date.now();
      const d = new Date(now);
      setText(refs.clock, `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`);
      for (const node of document.querySelectorAll('[data-ts]')) {
        const stamp = Number(node.dataset.ts);
        const kind = node.dataset.tsKind;
        const text = kind === 'duration' ? fmtDuration(now - stamp) : kind === 'alive' ? aliveText(stamp) : kind === 'countdown' ? tsText(kind, stamp) : relTime(stamp);
        setText(node, `${node.dataset.tsPrefix ?? ''}${text}${node.dataset.tsSuffix ?? ''}`);
      }
      setConn('live');
    }

    function connect() {
      const source = new EventSource('/api/events');
      source.addEventListener('snapshot', (event) => applySnapshot(JSON.parse(event.data)));
      source.addEventListener('update', (event) => {
        const data = JSON.parse(event.data);
        state.snapshot = Object.assign(state.snapshot ?? { server: {} }, data);
        state.now = Date.now();
        renderAll();
      });
      source.addEventListener('tick', onTick);
      // 用量单独成一个事件：没有新记录时不推送，只在内容变化时重画面板
      source.addEventListener('usage', (event) => {
        state.snapshot = Object.assign(state.snapshot ?? { server: {} }, { usage: JSON.parse(event.data) });
        renderUsage();
      });
      source.addEventListener('error', () => setConn('reconnecting'));
    }

    setInterval(() => {
      if (state.lastTickAt && Date.now() - state.lastTickAt > 8000) setConn('stale');
    }, 2000);

    refs.refreshBtn.addEventListener('click', async () => {
      if (state.refreshing) return;
      state.refreshing = true;
      refs.refreshBtn.setAttribute('aria-busy', 'true');
      try {
        const response = await fetch('/api/refresh', { method: 'POST' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const snapshot = await response.json();
        applySnapshot(snapshot);
        const sources = Object.values(snapshot.sources ?? {});
        const ok = sources.filter((source) => source.ok).length;
        showToast(ok === sources.length ? `已刷新：${ok}/${sources.length} 个数据源正常` : `已刷新：${ok}/${sources.length} 个数据源正常，其余读取失败`, ok === sources.length ? null : 'error');
      } catch (error) {
        showToast(`刷新失败：${error.message}`, 'error');
      } finally {
        state.refreshing = false;
        refs.refreshBtn.removeAttribute('aria-busy');
      }
    });

    // ---- 主题 / 键盘 / 布局测量 ----------------------------------------------------
    const syncThemeButton = () => refs.themeBtn.setAttribute('aria-label', document.documentElement.dataset.theme === 'light' ? '切换到深色主题' : '切换到浅色主题');
    refs.themeBtn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem(THEME_KEY, next); } catch { /* 存储不可用时仅本次生效 */ }
      syncThemeButton();
    });
    syncThemeButton();

    const systemTheme = matchMedia('(prefers-color-scheme: light)');
    const onSystemTheme = () => {
      let saved = null;
      try { saved = localStorage.getItem(THEME_KEY); } catch { saved = null; }
      if (saved) return;
      document.documentElement.dataset.theme = systemTheme.matches ? 'light' : 'dark';
      syncThemeButton();
    };
    if (systemTheme.addEventListener) systemTheme.addEventListener('change', onSystemTheme);

    refs.memTabs.addEventListener('keydown', (event) => {
      const tabs = [...refs.memTabs.children];
      const index = tabs.indexOf(event.target.closest('.tab'));
      if (index < 0) return;
      let next = null;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      if (next === null) return;
      event.preventDefault();
      const id = tabs[next].dataset.tab;
      selectTab(id, true);
    });

    // 顶栏在窄窗口会折行：把实际高度回写给粘性表头的偏移量。
    // ResizeObserver 只在页面渲染帧里回调，所以渲染数据后和 resize 时也同步回写一次
    new ResizeObserver(syncTopbar).observe(refs.topbar);
    syncTopbar();

    window.addEventListener('resize', () => {
      syncTopbar();
      measureClamps(document.querySelectorAll('.clamp'));
    });

    // ---- 用量面板：顶栏按钮展开，按模型看速度、今日消耗、上下文余量与限额重置 ----------------
    // 节点按 Agent / 模型缓存并就地更新：数据来了只改变化的文字与 SVG 属性（无内联样式）
    const usageDom = { built: false, grid: el('div', 'uagents'), kpis: null, agents: new Map(), models: new Map() };
    const setChip = (node, text) => {
      node.hidden = !text;
      if (text) setText(node, text);
    };

    /** 把节点交给 tick 驱动：每秒按 data-ts 重算文字；ms 为空时解除并显示 fallback。 */
    function bindTs(node, kind, ms, prefix = '', suffix = '', fallback = '—') {
      if (!ms) {
        for (const name of ['ts', 'tsKind', 'tsPrefix', 'tsSuffix']) delete node.dataset[name];
        setText(node, fallback);
        return;
      }
      node.dataset.ts = String(ms);
      node.dataset.tsKind = kind;
      node.dataset.tsPrefix = prefix;
      node.dataset.tsSuffix = suffix;
      setText(node, `${prefix}${tsText(kind, ms)}${suffix}`);
    }

    /** 统计项：标签 + 数值 + 说明。 */
    function field(labelText, className = 'ufield') {
      const box = el('div', className);
      const label = el('span', 'ufield__label');
      label.textContent = labelText;
      const value = el('strong', 'ufield__value');
      const note = el('span', 'ufield__note');
      box.append(label, value, note);
      return { box, label, value, note };
    }

    /** 横条进度：SVG 矩形，宽度用属性写。 */
    function meter() {
      const node = svgEl('svg', { class: 'umeter', viewBox: '0 0 100 6', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
      const fill = svgEl('rect', { class: 'umeter__fill', height: 6, rx: 3, width: 0 });
      node.append(svgEl('rect', { class: 'umeter__track', height: 6, rx: 3, width: 100 }), fill);
      return { node, fill };
    }
    const toneOf = (percent, high = 85, warn = 70) => (percent == null ? null : percent >= high ? 'error' : percent >= warn ? 'blocked' : 'running');
    function setMeter(bar, percent, tone) {
      bar.fill.setAttribute('width', Math.max(0, Math.min(100, percent ?? 0)).toFixed(1));
      bar.fill.setAttribute('class', tone ? `umeter__fill umeter__fill--${tone}` : 'umeter__fill');
    }

    /** 最近若干次调用的速度折线。 */
    function sparkline() {
      const node = svgEl('svg', { class: 'uspark', viewBox: '0 0 120 32', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
      const area = svgEl('polygon', { class: 'uspark__area' });
      const line = svgEl('polyline', { class: 'uspark__line', 'vector-effect': 'non-scaling-stroke' });
      node.append(area, line);
      return { node, area, line };
    }
    function drawSpark(chart, values) {
      const max = Math.max(1, ...values);
      const step = values.length > 1 ? 120 / (values.length - 1) : 0;
      const points = values.map((value, i) => `${(i * step).toFixed(1)},${(30 - (value / max) * 26).toFixed(1)}`);
      chart.line.setAttribute('points', points.join(' '));
      chart.area.setAttribute('points', points.length ? `${points.join(' ')} 120,32 0,32` : '');
    }

    /** 每分钟产出的柱状图：30 格 = 最近 30 分钟，最右是当前分钟。 */
    function bars() {
      const node = svgEl('svg', { class: 'ubars', viewBox: '0 0 150 28', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
      const rects = [];
      for (let i = 0; i < 30; i++) {
        const rect = svgEl('rect', { class: 'ubars__bar', x: i * 5 + 1, width: 3, y: 26.5, height: 1.5 });
        node.append(rect);
        rects.push(rect);
      }
      return { node, rects };
    }
    function drawBars(chart, values) {
      const max = Math.max(1, ...values);
      chart.rects.forEach((rect, i) => {
        const height = values[i] > 0 ? Math.max(2, (values[i] / max) * 26) : 1.5;
        rect.setAttribute('y', (28 - height).toFixed(2));
        rect.setAttribute('height', height.toFixed(2));
        rect.setAttribute('class', values[i] > 0 ? 'ubars__bar' : 'ubars__bar ubars__bar--empty');
      });
    }

    function kpiStrip() {
      if (usageDom.kpis) return usageDom.kpis;
      const root = el('div', 'ukpis');
      const item = (labelText) => {
        const node = field(labelText, 'ukpi');
        root.append(node.box);
        return node;
      };
      usageDom.kpis = { root, calls: item('今日调用'), output: item('今日输出'), rate: item('近 5 分钟产出'), running: item('进行中') };
      return usageDom.kpis;
    }

    function agentTile(key) {
      const cached = usageDom.agents.get(key);
      if (cached) return cached;
      const root = el('article', 'uagent');
      root.dataset.agent = key;
      const head = el('header', 'uagent__head');
      const title = el('h3', 'uagent__title');
      const mark = el('span', 'agent-mark');
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = AGENT_LABEL[key][0];
      title.append(mark, AGENT_LABEL[key]);
      const chip = el('span', 'chip');
      head.append(title, chip);
      const stats = el('div', 'uagent__stats');
      const fCalls = field('今日调用');
      const fInput = field('今日输入');
      const fOutput = field('今日输出');
      stats.append(fCalls.box, fInput.box, fOutput.box);
      const error = el('p', 'uagent__error');
      const quota = el('p', 'uagent__quota');
      const quotaText = el('span');
      const quotaReset = el('span');
      quota.append(icon('alert'), quotaText, quotaReset);
      const models = el('div', 'uagent__models');
      const empty = el('p', 'uagent__empty');
      empty.textContent = '今天还没有模型调用';
      root.append(head, stats, error, quota, models, empty);
      const tile = { root, chip, fCalls, fInput, fOutput, error, quota, quotaText, quotaReset, models, empty };
      usageDom.agents.set(key, tile);
      return tile;
    }

    function limitRow() {
      const row = el('div', 'ulimit');
      const label = el('span', 'ulimit__label');
      const value = el('strong', 'ulimit__value');
      const bar = meter();
      const reset = el('span', 'ulimit__reset');
      row.append(label, value, bar.node, reset);
      return { row, label, bar, value, reset };
    }

    function modelCard(agent, id) {
      const key = `${agent}\u0000${id}`;
      const cached = usageDom.models.get(key);
      if (cached) return cached;
      const root = el('article', 'umd');
      const head = el('header', 'umd__head');
      const name = el('h3', 'umd__name');
      const tags = el('div', 'umd__tags');
      const tagProvider = el('span', 'chip');
      const tagEffort = el('span', 'chip');
      const tagBasis = el('span', 'chip');
      tags.append(tagProvider, tagEffort, tagBasis);
      const last = el('span', 'umd__last');
      head.append(name, tags, last);

      const hero = el('section', 'umd__hero');
      const speed = el('div', 'umd__speed');
      const heroLabel = el('span', 'umd__label');
      const heroValue = el('strong', 'umd__big');
      const heroUnit = el('span', 'umd__unit');
      const bigLine = el('div', 'umd__bignum');
      bigLine.append(heroValue, heroUnit);
      const heroSub = el('span', 'umd__sub');
      speed.append(heroLabel, bigLine, heroSub);
      const spark = sparkline();
      hero.append(speed, spark.node);

      const rate = el('section', 'umd__rate');
      const rateHead = el('div', 'umd__ratehead');
      const rateLabel = el('span', 'umd__label');
      rateLabel.textContent = '近 30 分钟每分钟产出';
      const rateValue = el('strong', 'umd__ratevalue');
      rateHead.append(rateLabel, rateValue);
      const chart = bars();
      rate.append(rateHead, chart.node);

      const stats = el('div', 'umd__stats');
      const fCalls = field('今日调用');
      const fInput = field('今日输入');
      const fOutput = field('今日输出');
      stats.append(fCalls.box, fInput.box, fOutput.box);

      const turns = el('div', 'umd__turns');
      const fTurn = field('本轮', 'ufield ufield--turn');
      const fPrev = field('上一轮', 'ufield ufield--turn');
      turns.append(fTurn.box, fPrev.box);

      const ctx = el('section', 'umd__ctx');
      const ctxHead = el('div', 'umd__ctxhead');
      const ctxLabel = el('span', 'umd__label');
      ctxLabel.textContent = '上下文';
      const ctxValue = el('strong', 'umd__ctxvalue');
      const ctxPct = el('span', 'chip');
      ctxHead.append(ctxLabel, ctxValue, ctxPct);
      const ctxMeter = meter();
      const ctxNote = el('span', 'umd__sub');
      ctx.append(ctxHead, ctxMeter.node, ctxNote);

      const limit = el('section', 'umd__limit');
      const limitHead = el('div', 'umd__limithead');
      const limitLabel = el('span', 'umd__label');
      limitLabel.textContent = '限额 / 重置';
      const limitPlan = el('span', 'chip');
      limitHead.append(limitLabel, limitPlan);
      const limitRows = el('div', 'umd__limitrows');
      const limitEmpty = field('状态');
      limit.append(limitHead, limitRows, limitEmpty.box);

      root.append(head, hero, rate, stats, turns, ctx, limit);
      const card = { root, hero, name, tagProvider, tagEffort, tagBasis, last, heroLabel, heroValue, heroUnit, heroSub, spark, rateValue, chart, fCalls, fInput, fOutput, fTurn, fPrev, ctxValue, ctxPct, ctxMeter, ctxNote, limitPlan, limitRows, limitRowsByKind: new Map(), limitEmpty };
      usageDom.models.set(key, card);
      return card;
    }

    /** 限额窗口时长：整点的小时数与天数换成大单位，其余保留分钟。 */
    function fmtWindow(minutes) {
      if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
      if (minutes % 60 === 0) return `${minutes / 60} 小时`;
      return minutes >= 90 ? `${(minutes / 60).toFixed(1).replace(/\.0$/, '')} 小时` : `${minutes} 分钟`;
    }

    function renderModel(card, m) {
      setText(card.name, m.id);
      setChip(card.tagProvider, m.provider);
      setChip(card.tagEffort, m.effort ? `强度 ${m.effort}` : null);
      setChip(card.tagBasis, { exact: '速度 · 精确', estimated: '速度 · 估算' }[m.speed?.basis] ?? null);
      bindTs(card.last, 'rel', m.lastAtMs, '最近调用 ', '', '今天没有调用');

      // 速度：ZCode 有每次调用的耗时（精确）；Codex 按请求发出到回复落盘估算；Antigravity 只给每分钟产出
      const speed = m.speed ?? {};
      const rate = m.rate ?? {};
      const samples = speed.samples ?? [];
      let label = '近 5 分钟产出';
      let unit = 'tok/min';
      let big = '—';
      let sub = '今天尚不足一分钟';
      if (speed.basis) {
        label = speed.basis === 'exact' ? '生成速度' : '生成速度 · 估算';
        unit = 'tok/s';
        if (speed.last) {
          big = fmtRate(speed.last.tokPerSec);
          sub = `${speed.avg ? `近期平均 ${fmtRate(speed.avg.tokPerSec)} tok/s（${speed.avg.calls} 次）· ` : ''}${speed.basis === 'exact' ? '输出 tokens ÷ 调用耗时' : '按请求发出到回复落盘估算'}`;
        } else sub = '近 30 分钟没有调用';
      } else if (rate.tokPerMin5m != null) {
        big = fmtRate(rate.tokPerMin5m);
        sub = '日志只有分钟级用量，不算单次速度';
      }
      setText(card.heroLabel, label);
      setText(card.heroValue, big);
      setText(card.heroUnit, unit);
      setText(card.heroSub, sub);
      setData(card.hero, 'nospark', samples.length ? null : true);
      drawSpark(card.spark, samples);
      drawBars(card.chart, (rate.perMin ?? []).map((slot) => slot.output));
      setText(card.rateValue, rate.tokPerMin5m != null ? `近 5 分钟 ${fmtRate(rate.tokPerMin5m)} tok/min` : '刚过零点，暂无速率');

      const today = m.today ?? {};
      setText(card.fCalls.value, `${fmtCount(today.calls ?? 0)} 次`);
      setText(card.fCalls.note, [today.compactions ? `压缩 ${today.compactions}` : '', today.errors ? `出错 ${today.errors}` : ''].filter(Boolean).join(' · '));
      setText(card.fInput.value, fmtTokens(today.input ?? 0));
      const hit = today.input ? Math.round((today.cached / today.input) * 100) : null;
      setText(card.fInput.note, hit == null ? '' : `缓存命中 ${hit}%`);
      setText(card.fOutput.value, fmtTokens(today.output ?? 0));

      // 轮次起点可能没看到（从今天零点或文件尾部开始读）：数字前加 ≥ 表示至少
      const turn = m.turn;
      setData(card.fTurn.box, 'live', turn ? true : null);
      bindTs(card.fTurn.value, 'duration', turn?.sinceMs ?? 0, turn?.partial ? '≥ ' : '', '', '没有进行中的轮次');
      setText(card.fTurn.note, turn ? `${fmtCount(turn.calls)} 次调用 · 输出 ${fmtTokens(turn.output)}${turn.sessions > 1 ? ` · ${turn.sessions} 个会话` : ''}` : '');
      const prev = m.lastTurn;
      if (prev) {
        setText(card.fPrev.value, `${prev.partial ? '≥ ' : ''}${fmtDuration(prev.durationMs)}${prev.ttftMs != null ? ` · 首字 ${(prev.ttftMs / 1000).toFixed(1)} 秒` : ''}`);
        setText(card.fPrev.note, `结束于 ${clockTime(prev.endedAtMs)} · ${fmtCount(prev.calls)} 次调用 · 输出 ${fmtTokens(prev.output)}`);
      } else {
        setText(card.fPrev.value, '—');
        setText(card.fPrev.note, '今天还没有结束的轮次');
      }

      const ctx = m.context;
      const pct = ctx?.window ? Math.round((ctx.tokens / ctx.window) * 100) : null;
      const tone = toneOf(pct);
      setText(card.ctxValue, ctx ? (ctx.window ? `${fmtCount(ctx.tokens)} / ${fmtCount(ctx.window)} tokens` : `约 ${fmtCount(ctx.tokens)} tokens`) : '—');
      setChip(card.ctxPct, pct == null ? '' : `已用 ${pct}%`);
      setData(card.ctxPct, 'tone', tone);
      setMeter(card.ctxMeter, pct, tone);
      setText(card.ctxNote, ctx ? `${ctx.window ? '' : '日志不记窗口大小，占用比例未提供 · '}最近一次请求 ${clockTime(ctx.atMs)}` : '日志里没有上下文信息');

      // 限额：日志里有才展示；没有就写明「未提供」与原因（看板不用密钥查余额）
      const limit = m.limit;
      setChip(card.limitPlan, limit?.planType ?? null);
      card.limitRows.hidden = !limit;
      card.limitEmpty.box.hidden = Boolean(limit);
      if (!limit) {
        setText(card.limitEmpty.value, '未提供');
        setText(card.limitEmpty.note, m.limitNote ?? '日志里没有限额信息');
      }
      const seen = new Set();
      const addRow = (kind, labelText) => {
        let row = card.limitRowsByKind.get(kind);
        if (!row) {
          row = limitRow();
          card.limitRowsByKind.set(kind, row);
          card.limitRows.append(row.row);
        }
        seen.add(kind);
        setText(row.label, labelText);
        return row;
      };
      for (const window of limit?.windows ?? []) {
        const row = addRow(window.kind, window.label);
        const used = window.usedPercent;
        const barTone = used == null ? null : used >= 90 ? 'error' : used >= 75 ? 'blocked' : 'running';
        setMeter(row.bar, used, barTone);
        const parts = [];
        if (used != null) parts.push(`已用 ${used}%`);
        if (window.remaining != null) parts.push(`剩余 ${fmtCount(window.remaining)}${window.limit != null ? ` / ${fmtCount(window.limit)}` : ''}`);
        if (window.windowMinutes != null) parts.push(`窗口 ${fmtWindow(window.windowMinutes)}`);
        setText(row.value, parts.join(' · ') || '—');
        bindTs(row.reset, 'countdown', window.resetsAtMs, '重置：', '', '重置时间未提供');
      }
      if (limit?.credits) {
        const row = addRow('credits', '点数');
        setMeter(row.bar, null, null);
        const credits = limit.credits;
        setText(row.value, credits.unlimited ? '不限' : credits.balance != null ? `余额 ${fmtCount(credits.balance)}` : credits.hasCredits ? '余额未提供' : '未开通点数');
        bindTs(row.reset, 'countdown', null, '', '', credits.hasCredits ? (credits.balance == null ? '日志的限额快照里没有余额数字' : '') : '');
      }
      if (limit?.spendControlReached) {
        const row = addRow('spend', '消费上限');
        setMeter(row.bar, 100, 'error');
        setText(row.value, '已达到消费上限');
        bindTs(row.reset, 'countdown', null, '', '', '');
      }
      for (const [kind, row] of card.limitRowsByKind) {
        if (seen.has(kind)) continue;
        row.row.remove();
        card.limitRowsByKind.delete(kind);
      }
    }

    function renderKpis(agents, models, keys) {
      const k = usageDom.kpis;
      const sum = (pick) => keys.reduce((total, key) => total + pick(agents[key] ?? {}), 0);
      const input = sum((a) => a.today?.input ?? 0);
      const cached = sum((a) => a.today?.cached ?? 0);
      const errors = sum((a) => a.today?.errors ?? 0);
      const running = sum((a) => a.running ?? 0);
      const rates5 = models.map((m) => m.rate?.tokPerMin5m).filter(Number.isFinite);
      const rates30 = models.map((m) => m.rate?.tokPerMin30m).filter(Number.isFinite);
      const sumAll = (values) => values.reduce((acc, value) => acc + value, 0);
      const scanning = keys.some((key) => agents[key]?.scanning);
      const live = models.filter((m) => m.turn).length;
      setText(k.calls.value, `${fmtCount(sum((a) => a.today?.calls ?? 0))} 次`);
      setText(k.calls.note, `${models.length} 个模型${errors ? ` · 出错 ${errors}` : ''}${scanning ? ' · 正在统计今日记录…' : ''}`);
      setText(k.output.value, `${fmtTokens(sum((a) => a.today?.output ?? 0))} tokens`);
      setText(k.output.note, input ? `输入 ${fmtTokens(input)} · 缓存命中 ${Math.round((cached / input) * 100)}%` : '');
      // 一个速率样本都没有（刚过零点、还在统计、日志读不了）时不写「平均 0.0」，直接说明原因
      const noRate = scanning ? '正在统计今日记录…'
        : keys.every((key) => agents[key] && !agents[key].ok) ? '日志读取失败，没有速率数据'
        : models.length ? '刚过零点，暂无速率' : '今天还没有模型调用';
      setText(k.rate.value, rates5.length ? `${fmtRate(sumAll(rates5))} tok/min` : '—');
      setText(k.rate.note, rates5.length ? `近 30 分钟平均 ${fmtRate(sumAll(rates30))} tok/min` : noRate);
      setText(k.running.value, `${fmtCount(running)} 个会话`);
      setText(k.running.note, live ? `${live} 个模型在本轮中` : '当前没有进行中的轮次');
    }

    function renderUsageAgent(key, agent) {
      const tile = agentTile(key);
      usageDom.grid.append(tile.root);
      const list = agent.models ?? [];
      const running = agent.running ?? 0;
      const [chipText, tone] = !agent.ok ? (agent.error ? ['读取失败', 'error'] : ['无数据', 'idle'])
        // 今日记录没读完时 scanning 为真：有会话在跑就以运行状态为主，只在后面注明还在补齐
        : running ? [`运行中 · ${running} 个会话${agent.scanning ? ' · 统计中' : ''}`, 'running']
        : agent.scanning ? ['正在统计今日记录…', 'blocked'] : [list.length ? '今天有调用' : '今天无调用', 'idle'];
      setText(tile.chip, chipText);
      setData(tile.chip, 'tone', tone);
      tile.error.hidden = !agent.error;
      setText(tile.error, agent.error ?? '');
      const today = agent.today ?? {};
      setText(tile.fCalls.value, `${fmtCount(today.calls ?? 0)} 次`);
      setText(tile.fCalls.note, [today.compactions ? `压缩 ${today.compactions}` : '', today.errors ? `出错 ${today.errors}` : ''].filter(Boolean).join(' · '));
      setText(tile.fInput.value, fmtTokens(today.input ?? 0));
      const hit = today.input ? Math.round((today.cached / today.input) * 100) : null;
      setText(tile.fInput.note, hit == null ? '' : `缓存命中 ${hit}%`);
      setText(tile.fOutput.value, fmtTokens(today.output ?? 0));
      // Antigravity：本地只在「额度用尽」时记下预计重置时间
      const quota = key === 'antigravity' ? agent.quota : null;
      tile.quota.hidden = !quota;
      if (quota) {
        setText(tile.quotaText, `${clockTime(quota.atMs, true)} 触发额度上限，预计 ${clockTime(quota.resetsAtMs, true)} 重置，`);
        bindTs(tile.quotaReset, 'countdown', quota.resetsAtMs);
      }
      const keep = new Set();
      for (const model of list) {
        const card = modelCard(key, model.id);
        keep.add(`${key}\u0000${model.id}`);
        tile.models.append(card.root);
        renderModel(card, model);
      }
      for (const [id, card] of usageDom.models) {
        if (!id.startsWith(`${key}\u0000`) || keep.has(id)) continue;
        card.root.remove();
        usageDom.models.delete(id);
      }
      tile.empty.hidden = list.length > 0 || !agent.ok;
      if (!tile.empty.hidden) setText(tile.empty, agent.scanning ? '正在统计今日记录，模型稍后出现' : '今天还没有模型调用');
    }

    function renderUsage() {
      const usage = state.snapshot?.usage;
      const agents = usage?.agents ?? {};
      // 首页上隐藏的 Agent 在这里也不展示：汇总数字只算展示着的几端
      const shown = shownAgents();
      const models = shown.flatMap((key) => agents[key]?.models ?? []);
      // 按钮上的小信号：有模型近 5 分钟内调用过
      setData(refs.usageBtn, 'live', models.some((m) => m.lastAtMs && state.now - m.lastAtMs < 5 * 60e3) ? true : null);
      if (!state.usageOpen) return;
      if (!usage) {
        usageDom.built = false;
        setText(refs.usageBody, '服务端还没有提供用量数据：若刚更新过代码，重启服务后生效');
        return;
      }
      if (!usageDom.built) {
        refs.usageBody.replaceChildren(kpiStrip().root, usageDom.grid);
        usageDom.built = true;
      }
      const day = new Date(usage.dayStartMs || state.now);
      setText(refs.usageSub, `今日 ${pad2(day.getMonth() + 1)}-${pad2(day.getDate())} 00:00 起 · 只读本机日志，日志里没有的项如实标注「未提供」 · Esc 或点击面板外收起`);
      renderKpis(agents, models, shown);
      for (const key of shown) renderUsageAgent(key, agents[key] ?? {});
    }

    function setUsageOpen(open, focus) {
      state.usageOpen = open;
      refs.usagePanel.hidden = !open;
      refs.usageBtn.setAttribute('aria-expanded', String(open));
      try { localStorage.setItem(USAGE_OPEN_KEY, open ? '1' : '0'); } catch { /* 存储不可用时仅本次生效 */ }
      if (open) {
        renderUsage();
        if (focus) refs.usageClose.focus();
      } else if (focus) refs.usageBtn.focus();
    }

    refs.usageBtn.addEventListener('click', () => setUsageOpen(!state.usageOpen, true));
    refs.usageClose.addEventListener('click', () => setUsageOpen(false, true));
    document.addEventListener('keydown', (event) => {
      // 记忆配置弹窗打开时，Esc 归它
      if (event.key !== 'Escape' || !state.usageOpen || document.querySelector('dialog[open]')) return;
      setUsageOpen(false, true);
    });
    document.addEventListener('pointerdown', (event) => {
      // 状态栏上的其它按钮（主题、刷新、记忆配置）照常可用，点了不收起面板
      if (!state.usageOpen || refs.usagePanel.contains(event.target) || refs.usageBtn.parentElement.contains(event.target)) return;
      setUsageOpen(false, false);
    });
    // 上次是展开的就继续展开（不抢焦点）
    try { if (localStorage.getItem(USAGE_OPEN_KEY) === '1') setUsageOpen(true, false); } catch { /* 同上 */ }

    startSplash();
    connect();
  }

  function startSplash() {
    const splash = document.getElementById('splash');
    if (!splash) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
    const force = new URLSearchParams(window.location.search).get('splash') === '1';
    let seen = false;
    try { seen = sessionStorage.getItem('agent-board-splashed') === '1'; } catch {}
    if (!force && seen) return;
    try { sessionStorage.setItem('agent-board-splashed', '1'); } catch {}

    splash.hidden = false;
    let closed = false;
    const dismiss = () => {
      if (closed) return;
      closed = true;
      splash.setAttribute('data-leaving', 'true');
      setTimeout(() => { splash.hidden = true; splash.removeAttribute('data-leaving'); }, 440);
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') dismiss(); };
    splash.addEventListener('click', dismiss, { once: true });
    document.addEventListener('keydown', onKey);
    setTimeout(dismiss, 2100);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
