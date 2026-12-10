/*
 * 「记忆配置」弹窗：在一台新机器上按 1 → 7 把多 Agent 协作配起来。
 *  1 环境扫描 → 2 选择主 Agent → 3 模型与分工建议 → 4 建立共享记忆 → 5 Agent 接入 → 6 安装技能包（可选）→ 7 按项目接入（可选）
 *  → 8 检查更新的令牌（可选：仓库是私有时才需要）
 * - 八个功能区块各是一个 tab（见 TABS）：宽屏 tab 竖排在左、内容在右，窄屏 tab 排在上方；一次只渲染当前 tab 的区块；
 * - 写入前在弹窗内二次确认（不使用原生 confirm；确认块出现后又改了它依赖的选项即作废），结果留在发起操作的那个 tab 里即时反馈；
 * - 「5. Agent 接入 → 首页展示」只改看板自己的 config.json（不碰任何 Agent 的文件）：勾选后点保存即可，不需要确认块；
 * - 「8. 检查更新的令牌」同样只改 config.json：令牌只进不出，保存后立刻用它检查一次更新并就地显示结果；
 * - 动态内容一律通过 textContent 写入、不拼接 innerHTML（严格 CSP）；
 * - 布局小工具由 app.js 暴露的 window.AgentBoard.ui 提供。
 */
(() => {
  'use strict';

  const FILE_STATE = {
    absent: { label: '未写入', tone: 'idle' },
    manual: { label: '已有手工约定', tone: 'completed' },
    managed: { label: '已接入', tone: 'running' },
    broken: { label: '标记块损坏', tone: 'error' },
    symlink: { label: '符号链接，不改动', tone: 'idle' },
    notfile: { label: '非普通文件，不改动', tone: 'idle' },
    toolarge: { label: '文件过大，不改动', tone: 'idle' },
    unreadable: { label: '无法读取', tone: 'error' },
    refused: { label: '不改动', tone: 'idle' },
  };
  const ACTION = {
    write: { label: '写入约定', hint: '文件还不存在：新建文件并写入托管块。' },
    adopt: { label: '追加托管块', hint: '文件里已经有你手写的记忆约定：原文一字不改，只在末尾追加托管块，之后由看板统一维护。' },
    update: { label: '更新托管块', hint: '托管块还在，但内容与当前模板不一致（通常是切换了记忆目录或看板升级了模板）：只替换两个标记之间的内容。' },
  };
  /** Antigravity 经技能包接入时没有托管块：规则是技能包里的一整个文件，更新 = 用当前模板覆盖它。 */
  const PLUGIN_UPDATE = { label: '更新规则文件', hint: '技能包里的规则与当前模板不一致（改过，或装的是旧版）。更新只覆盖技能包里的这一个文件，更新前留 .bak 备份。' };
  /** 「Agent 接入」的统一状态：同一份文字、同一种颜色，不再按端区分。琥珀色 = 还差一步，灰色 = 还没有，绿色 = 已完成。 */
  const CONNECTED = {
    absent: { label: '未接入', tone: 'idle' },
    manual: { label: '已有手写约定', tone: 'blocked' },
    managed: { label: '已接入', tone: 'running' },
    broken: { label: '标记块损坏', tone: 'error' },
    symlink: { label: '符号链接，不改动', tone: 'idle' },
    notfile: { label: '非普通文件，不改动', tone: 'idle' },
    toolarge: { label: '文件过大，不改动', tone: 'idle' },
    unreadable: { label: '无法读取', tone: 'error' },
    refused: { label: '不改动', tone: 'idle' },
  };
  const CLI_SOURCE = { env: '环境变量指定的位置', bundle: '应用包内置', path: 'PATH 上的命令', installed: '常见安装位置', home: '用户目录' };
  const OUTCOME = { created: '已新建', updated: '已更新', unchanged: '无需改动', skipped: '已跳过', failed: '未写入', unverified: '已保存，但 GitHub 不认' };
  const OUTCOME_TONE = { created: 'ok', updated: 'ok', unchanged: '', skipped: 'warn', failed: 'error', unverified: 'warn' };
  const SOURCE = { recentProjects: '最近项目', session: '最近会话', tasks: '任务索引', manual: '手动添加' };
  const FILE_NAMES = { agents: 'AGENTS.md', claude: 'CLAUDE.md' };
  const AGENT_META = {
    antigravity: { mark: 'A', name: 'Antigravity' },
    codex: { mark: 'C', name: 'Codex' },
    zcode: { mark: 'Z', name: 'ZCode', sub: '智谱' },
    claude: { mark: 'Cl', name: 'Claude Code' },
  };
  /** 首页上各有一列的 Agent（与服务端一致）。Claude Code 只接入约定：看板不监控它的会话，首页没有它的列。 */
  const HOME_AGENTS = ['antigravity', 'codex', 'zcode'];
  const MAX_PROJECTS = 20;
  /** 与服务端一致（服务端仍是最终判定）：可按任务调配的三个任务；不带某一步提交 = 该步恢复默认推荐。 */
  const DISPATCH_TASKS = ['implement', 'debug', 'review'];
  const TASK_NAME = { orchestrate: '理解需求与统筹', implement: '实现', debug: '查问题', review: '评审' };
  /** 所选 Agent 在这一步怎么生效（与服务端 DISPATCH_EFFECT 同义，按当前草稿实时展示）。 */
  const AGENT_EFFECT = {
    antigravity: '由主 Agent 亲自执行；模型需在 Antigravity 界面切换，看板无法代切。',
    codex: '派发脚本将通过 -m <模型>（选了推理强度则追加 -c model_reasoning_effort=<档位>）执行；未指定则沿用 Codex 默认配置。',
    zcode: '派发脚本会按这里的模型与推理强度给被派发的 ZCode 会话指定（走 ZCode 自带的应用协议）；协议不可用或这个模型在 ZCode 里不可选时，沿用 ZCode 自己的默认模型。',
  };
  const AGENT_KEYS = Object.keys(AGENT_META);

  let el;
  let icon;
  let setText;
  let setData;
  let shortPath;
  let announce;
  let home;
  const refs = {};
  const state = {
    config: null, nonce: '', manual: [], selected: new Set(), withClaude: false,
    skillSelected: new Set(), skillOverwrite: false,
    pending: null, busy: false, results: null, loadError: null, addError: null, dirDraft: '', projectDraft: '', previewOpen: false,
    explainOpen: false, primaryDraft: null,
    /** 「首页展示」的勾选草稿（展示着的 Agent，按固定顺序）；null = 还没改过，与已保存的一致。 */
    shownDraft: null,
    /** 「共享记忆」勾选框的草稿（true / false）；null = 还没改过，与已保存的一致。 */
    memoryShownDraft: null,
    /** 「3. 模型与分工」的草稿：{ implement: { agent, model, effort }, … }；null = 尚未初始化（对齐服务端的生效分工）。 */
    planDraft: null, planNotesOpen: false,
    /** 当前显示的功能区块（TABS 里的 id）；结果块跟着发起操作的那个区块走。 */
    tab: 'scan', resultsTab: null,
    /** 「检查更新的令牌」输入框里的草稿（切走再切回来还在）；保存成功后清空，令牌不再留在页面里。 */
    tokenDraft: '',
    /** 打开弹窗后要把焦点放到的区块内元素（选择器），例如从顶栏提示条过来时直接落在令牌输入框上；渲染到它为止。 */
    focusTarget: null,
    /** 各区块自己的滚动位置：切回来还在上次看到的地方。 */
    tabScroll: {},
    /** 为 true 时渲染后把焦点放回当前 tab（点选或方向键切换之后）。 */
    focusTab: false,
  };

  // ---- 小构件 ----------------------------------------------------------------
  const text = (tag, className, value) => {
    const node = el(tag, className);
    setText(node, value);
    return node;
  };
  const titled = (tag, className, iconName, value) => {
    const node = el(tag, className);
    node.append(icon(iconName), text('span', '', value));
    return node;
  };
  const chip = (value, tone, title) => {
    const node = text('span', 'chip', value);
    setData(node, 'tone', tone);
    if (title) node.title = title;
    return node;
  };
  const note = (value, tone) => {
    const node = text('p', 'cfg__note', value);
    setData(node, 'tone', tone);
    return node;
  };
  const button = (label, className, iconName, act) => {
    const node = el('button', `btn${className ? ` ${className}` : ''}`);
    node.type = 'button';
    if (iconName) node.append(icon(iconName));
    node.append(text('span', '', label));
    if (act) node.dataset.act = act;
    node.disabled = state.busy;
    return node;
  };
  const fileLine = (iconName, filePath, caption) => {
    const node = el('p', 'cfg__file');
    node.append(icon(iconName), text('span', '', `${caption} `), text('code', '', shortPath(filePath)));
    node.title = filePath;
    return node;
  };
  const baseName = (filePath) => filePath.replace(/\/+$/, '').split('/').pop() || filePath;

  const expandHome = (raw) => {
    const value = raw.trim();
    if (value === '~') return home();
    if (value.startsWith('~/')) return `${home()}/${value.slice(2)}`;
    return value;
  };
  /** 与服务端白名单保持一致（服务端仍是最终判定）：这些路径段不允许作为记忆目录或项目目录。 */
  const SENSITIVE_PARTS = new Set([
    '.ssh', '.aws', '.gnupg', '.gpg', '.netrc', '.zcode', '.codex', '.gemini', '.config', '.kube', '.docker', '.npm',
    'Library', '.Trash', 'node_modules', '.passwordstore', '.vault', '.pgp', '.pki', '.acme.sh', '.azure', 'secrets', 'credentials',
  ]);
  /** 页面先做一遍基础校验，给出即时反馈；真正的白名单判定仍在服务端。 */
  const checkPath = (raw) => {
    const value = raw.trim();
    if (!value) return '请填写目录路径';
    if (value.length > 1024) return '路径过长';
    if (!(value.startsWith('/') || value === '~' || value.startsWith('~/'))) return '必须是以 / 或 ~ 开头的绝对路径';
    if (value.split('/').some((part) => part === '..')) return '路径不能包含「..」';
    const base = home().replace(/\/+$/, '');
    // macOS 默认文件系统不区分大小写，主目录前缀按不区分大小写比较
    if (base && !expandHome(value).toLowerCase().startsWith(`${base.toLowerCase()}/`)) return '路径必须位于当前用户主目录内';
    const hit = expandHome(value).split('/').find((part) => SENSITIVE_PARTS.has(part));
    if (hit) return `不能指向敏感目录：${hit}`;
    return '';
  };

  /** 与服务端一致（服务端仍是最终判定）：GitHub 令牌只含字母、数字和下划线，20–255 位。 */
  const checkGithubToken = (value) => {
    const token = value.trim();
    if (!token) return '请粘贴 GitHub 令牌';
    return /^[A-Za-z0-9_]{20,255}$/.test(token) ? '' : '令牌格式不对：只含字母、数字和下划线（例如 ghp_… 或 github_pat_…），请检查是否复制完整';
  };

  /** 标签 + 输入框 + 说明 + 行内错误（失焦时校验，错误紧挨输入框）。 */
  function field({ id, label, value, placeholder, help, validate }) {
    const wrap = el('div', 'field');
    const labelNode = text('label', 'field__label', label);
    labelNode.htmlFor = id;
    const input = el('input', 'input');
    input.id = id;
    input.type = 'text';
    input.placeholder = placeholder ?? '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (value) input.value = value;
    const helpNode = text('p', 'field__help', help);
    helpNode.id = `${id}-help`;
    const errorNode = text('p', 'field__error', '');
    errorNode.id = `${id}-error`;
    errorNode.hidden = true;
    input.setAttribute('aria-describedby', `${id}-help`);
    wrap.append(labelNode, input, helpNode, errorNode);
    const showError = (message) => {
      setText(errorNode, message);
      errorNode.hidden = !message;
      if (message) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
      if (message) input.setAttribute('aria-describedby', `${id}-help ${id}-error`);
      else input.setAttribute('aria-describedby', `${id}-help`);
    };
    const run = () => {
      const message = validate(input.value);
      showError(message);
      return !message;
    };
    input.addEventListener('blur', () => { if (input.value.trim()) run(); });
    input.addEventListener('input', () => { if (!errorNode.hidden) showError(''); });
    return { wrap, input, showError, validate: run };
  }

  /** 写入前的二次确认：说明将改动的文件与备份方式，焦点落在「确认写入」上。 */
  function confirmBlock(message, files, onConfirm, backTo) {
    const box = el('div', 'confirm');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', '写入前确认');
    box.append(text('p', 'confirm__text', message));
    const list = el('ul', 'confirm__files');
    for (const file of files) {
      const item = el('li');
      const code = text('code', '', shortPath(file));
      code.title = file;
      item.append(code);
      list.append(item);
    }
    const actions = el('div', 'confirm__actions');
    const ok = button('确认写入', 'btn--primary');
    const cancel = button('取消');
    ok.addEventListener('click', onConfirm);
    cancel.addEventListener('click', () => {
      state.pending = null;
      render();
      refs.body.querySelector(`[data-act="${backTo}"]`)?.focus();
    });
    actions.append(ok, cancel);
    box.append(list, actions);
    // 焦点落到「确认写入」上，但只在确认块刚出现时落一次：同一区块里改选项、或从别的 tab 切回来时不再抢焦点
    if (!state.pending?.focused) {
      if (state.pending) state.pending.focused = true;
      queueMicrotask(() => ok.focus());
    }
    return box;
  }

  const focusAction = (act) => refs.body.querySelector(`[data-act="${act}"]`);

  /** 撤销确认块时播报的原因：说清楚改了什么、要写入得重新点哪颗按钮。 */
  const RECONFIRM = {
    plan: '确认块已撤销，要保存请重新点「保存分工配置」',
    dir: '目录改了，确认块已撤销：要切换请重新点「保存目录」',
    projects: '所选项目改了，确认块已撤销：要写入请重新点「写入所选项目」',
    claude: '写入的文件改了，确认块已撤销：要写入请重新点「写入所选项目」',
    skills: '所选技能包改了，确认块已撤销：要安装请重新点「安装 / 更新所选技能包」',
    overwrite: '覆盖选项改了，确认块已撤销：要安装请重新点「安装 / 更新所选技能包」',
  };
  /** 依赖当前选项或检测结果的确认块：选项一改、或重新检测之后就作废；初始化记忆、写入约定、更新规则文件这类内容固定的不受影响。 */
  const EDITABLE_CONFIRM = new Set(['plan', 'dir', 'projects', 'install-skills']);

  /**
   * 确认块只对它出现时的选项负责：之后又改了它依赖的选项，就把确认块摘掉，要写入得重新点一次。
   * 只摘确认块、不重新渲染，焦点留在刚改的控件上；随后自己会渲染的调用方不传 message，由它合并进自己的播报里。
   */
  function dropConfirm(kind, message) {
    const pending = state.pending;
    if (!pending || (pending.kind !== kind && pending.action !== kind)) return false;
    state.pending = null;
    refs.panel?.querySelectorAll('.confirm').forEach((node) => node.remove());
    if (message) announce(message);
    return true;
  }

  // ---- 各区块 ----------------------------------------------------------------
  function memoryStatus(memory) {
    if (!memory.exists) return { label: '目录不存在', tone: 'blocked', title: '可点击「初始化标准模板」创建目录、MEMORY.md 与 projects/' };
    if (memory.missing.length) {
      const names = memory.missing.map((item) => (item === 'memoryMd' ? 'MEMORY.md' : 'projects/')).join('、');
      return { label: `缺少 ${names}`, tone: 'blocked', title: '可点击「初始化标准模板」补齐缺失的部分，已有文件不会被覆盖' };
    }
    if (!memory.writable) return { label: '目录不可写', tone: 'error', title: '当前用户对该目录没有写权限' };
    return { label: '已就绪', tone: 'running' };
  }

  // ---- 新机器向导：环境扫描 → 主 Agent → 模型与分工 --------------------------------
  const wizardOf = () => state.config.wizard;

  /** 环境扫描没出来时的说明：新服务端还没重启，或者扫描本身出错（记忆配置的其它部分照常可用）。 */
  const wizardFallback = () => (state.config.wizardError
    ? `环境扫描没有完成：${state.config.wizardError}。点「重新检测」再试一次；记忆配置的其它部分不受影响。`
    : '当前运行的服务端还没有环境扫描：点页面顶部提示条里的「重启服务」，或运行 ./start.sh --restart 后再打开这个弹窗。');

  const wizardNote = (section) => section.append(note(wizardFallback(), state.config.wizardError ? 'error' : undefined));

  /** 区块标题（带序号），右侧可放一枚徽章。 */
  function sectionHead(section, iconName, id, title, badge) {
    const head = el('div', 'cfg__head');
    const heading = titled('h3', 'cfg__title', iconName, title);
    heading.id = id;
    section.setAttribute('aria-labelledby', id);
    head.append(heading);
    if (badge) head.append(badge);
    section.append(head);
  }

  /** 卡片标题行：标识 + 名称（+ 备注）+ 状态徽章。 */
  function cardHead(kind, label, tone, title) {
    const meta = AGENT_META[kind];
    const head = el('div', 'cfg__card-head');
    const mark = text('span', 'agent-mark', meta.mark);
    mark.dataset.agent = kind;
    mark.setAttribute('aria-hidden', 'true');
    const heading = el('h4');
    heading.append(text('span', '', meta.name));
    if (meta.sub) heading.append(text('span', 'cfg__caption', meta.sub));
    head.append(mark, heading, chip(label, tone, title));
    return head;
  }

  /** 检测行列表：名称在左、结果在右；结果太长时整行换行，不挤坏名称。ok = 找到了，off = 没有或不适用。 */
  function factList(rows) {
    const list = el('dl', 'cfg__facts');
    for (const [label, value, tone] of rows) {
      const row = el('div', 'cfg__fact');
      const data = text('dd', '', value);
      setData(data, 'tone', tone);
      row.append(text('dt', '', label), data);
      list.append(row);
    }
    return list;
  }

  /** 这一端在协作里能扮演的角色。三端都能当派发方；Antigravity 没有命令行，只能当派发方、不能被派发。 */
  function scanRole(agent) {
    const parts = [];
    if (agent.dispatch) {
      const targets = agent.dispatch.targets.map((key) => AGENT_META[key].name).join('、');
      if (!targets) parts.push('其它 Agent 的命令行都不可用，暂时没有可派发的对象');
      else if (agent.dispatch.skillsInstalled) parts.push(`装有派发技能：可以把任务派给 ${targets} 的命令行`);
      else parts.push(`支持安装派发技能：装上后可以把任务派给 ${targets} 的命令行`);
    }
    if (agent.canReceiveDispatch) parts.push('命令行可被派发任务');
    else if (agent.installed && agent.cli === null) parts.push('没有命令行，不能被派发（只能当派发方，或手动打开使用）');
    return parts.length ? `${parts.join('；')}。` : '只能手动打开使用：不能派发任务，也不能被派发。';
  }

  function scanCard(agent) {
    const card = el('article', 'cfg__card');
    card.dataset.agent = agent.key;
    card.append(cardHead(agent.key, agent.installed ? '已安装' : '未检测到', agent.installed ? 'completed' : 'idle'));
    const rows = [['数据目录', agent.configDir.exists ? shortPath(agent.configDir.path) : '不存在', agent.configDir.exists ? 'ok' : 'off']];
    if (agent.desktopApp.exists === null) rows.push(['桌面应用', '此系统不检测', 'off']);
    else rows.push(['桌面应用', agent.desktopApp.exists ? baseName(agent.desktopApp.path) : '未发现', agent.desktopApp.exists ? 'ok' : 'off']);
    if (agent.cli) rows.push(['命令行', agent.cli.ready ? (CLI_SOURCE[agent.cli.source] ?? '已找到') : '未找到', agent.cli.ready ? 'ok' : 'off']);
    else rows.push(['命令行', '不提供', 'off']);
    rows.push(['历史记录', agent.usedBefore ? '有会话记录' : '没有', agent.usedBefore ? 'ok' : 'off']);
    card.append(factList(rows), note(scanRole(agent)));
    // 装了但找不到命令行：怎么让它能被找到（按这台机器的平台，写明装在哪、用哪个环境变量指定）
    const cliHint = wizardOf()?.cliHints?.[agent.key];
    if (cliHint) card.append(note(cliHint, 'idle'));
    return card;
  }

  function sectionScan() {
    const section = el('section', 'cfg__sec');
    const wizard = wizardOf();
    if (!wizard) {
      sectionHead(section, 'users', 'cfg-h-scan', '1. 环境扫描');
      wizardNote(section);
      return section;
    }
    const badge = scanStatus();
    sectionHead(section, 'users', 'cfg-h-scan', '1. 环境扫描', chip(badge.label, badge.tone));
    section.append(note(`按当前用户的主目录 ${shortPath(wizard.home)} 检测各端的安装位置：数据目录、桌面应用、命令行入口都是这台机器上的实际路径，没有写死的路径。装好或卸载某个 Agent 后点「重新检测」。`));
    const grid = el('div', 'cfg__agents');
    for (const agent of wizard.agents) grid.append(scanCard(agent));
    section.append(grid);
    section.append(note(wizard.node.ready
      ? `运行看板用的 Node：${shortPath(wizard.node.path)}（${CLI_SOURCE[wizard.node.source] ?? ''}）`
      : '没有找到 Node（需要 v22.13 及以上）：把 node 装到 ~/.local/bin/node 或 PATH 上的目录，或用 AGENT_BOARD_NODE 指定。'));
    return section;
  }

  const primaryTraits = (agent) => [
    agent.usedBefore ? '有历史会话' : '还没有使用记录',
    agent.desktopApp.exists === true ? '已装桌面应用' : null,
    agent.canReceiveDispatch ? '命令行可被派发' : null,
  ].filter(Boolean).join(' · ');

  function primaryOption(agent, wizard) {
    const meta = AGENT_META[agent.key];
    const recommended = wizard.recommended?.key === agent.key;
    const label = el('label', 'cfg__choice');
    const input = el('input');
    input.type = 'radio';
    input.name = 'cfgPrimary';
    input.value = agent.key;
    input.checked = (state.primaryDraft ?? wizard.primary) === agent.key;
    input.disabled = state.busy;
    input.setAttribute('aria-label', `主 Agent 选 ${meta.name}`);
    const main = el('span', 'cfg__choice-main');
    const top = el('span', 'cfg__choice-top');
    const mark = text('span', 'agent-mark', meta.mark);
    mark.dataset.agent = agent.key;
    mark.setAttribute('aria-hidden', 'true');
    top.append(mark, text('span', 'cfg__choice-name', meta.name));
    if (recommended) top.append(chip('推荐', 'completed'));
    if (wizard.primary === agent.key) top.append(chip('当前', 'running'));
    main.append(top, text('span', 'cfg__meta', primaryTraits(agent)));
    if (recommended && wizard.recommended.reasons.length) {
      const list = el('ul', 'cfg__reasons');
      for (const reason of wizard.recommended.reasons) list.append(text('li', '', reason));
      main.append(list);
    }
    input.addEventListener('change', () => {
      if (!input.checked) return;
      state.primaryDraft = agent.key;
      syncPrimary();
    });
    label.append(input, main);
    return label;
  }

  function sectionPrimary() {
    const section = el('section', 'cfg__sec');
    const wizard = wizardOf();
    if (!wizard) {
      sectionHead(section, 'cpu', 'cfg-h-primary', '2. 选择主 Agent');
      wizardNote(section);
      return section;
    }
    const badge = primaryStatus();
    sectionHead(section, 'cpu', 'cfg-h-primary', '2. 选择主 Agent', chip(badge.label, badge.tone));
    section.append(note('主 Agent 负责理解需求、拆分任务、验收结果，并把进展写回共享记忆；它可以把任务直接派给其它 Agent 的命令行。三端都能当主 Agent，装好派发技能后即可派发（Antigravity 没有命令行，只能当派发方、不能被派发）；派发只允许一层，被派发出去的会话是执行者，不能再派发。推荐只是按本机情况给出的建议，由你决定，随时可以改。'));
    const installed = wizard.agents.filter((agent) => agent.installed);
    if (!installed.length) {
      section.append(note('没有检测到任何 Agent。装好任意一端后点「重新检测」。', 'error'));
      return section;
    }
    const group = el('div', 'cfg__choices');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', '主 Agent');
    for (const agent of installed) group.append(primaryOption(agent, wizard));
    section.append(group);
    const actions = el('div', 'cfg__actions');
    const save = button('保存为主 Agent', 'btn--primary', 'check', 'save-primary');
    save.addEventListener('click', () => {
      const agent = state.primaryDraft ?? wizard.primary;
      if (agent) send({ action: 'set-primary-agent', agent });
    });
    const status = text('span', 'cfg__count', '');
    actions.append(save, status);
    section.append(actions);
    refs.primarySave = save;
    refs.primaryStatus = status;
    syncPrimary();
    return section;
  }

  /** 单选变化时只切换选中样式与按钮状态，不重建列表（保留焦点）。 */
  function syncPrimary() {
    if (!refs.primarySave) return;
    const wizard = wizardOf();
    const chosen = state.primaryDraft ?? wizard?.primary ?? null;
    for (const input of refs.body.querySelectorAll('input[name="cfgPrimary"]')) setData(input.closest('.cfg__choice'), 'selected', input.checked);
    refs.primarySave.disabled = state.busy || !chosen || chosen === wizard?.primary;
    const saved = wizard?.primary ? AGENT_META[wizard.primary]?.name ?? wizard.primary : '';
    const pick = chosen ? AGENT_META[chosen]?.name ?? chosen : '';
    setText(refs.primaryStatus, !chosen ? '先选一个 Agent' : chosen === wizard?.primary
      ? `已保存：主 Agent 是 ${saved}`
      : `保存后主 Agent 变为 ${pick}${saved ? `（现在是 ${saved}）` : ''}`);
  }

  function modelRow(model) {
    const item = el('li', 'cfg__model');
    const top = el('span', 'cfg__model-top');
    top.append(text('span', 'cfg__model-name', model.id), chip(AGENT_META[model.agent]?.name ?? model.agent, 'idle'));
    if (model.calls > 0) top.append(chip(model.days === 7 ? `近 ${model.days} 天约 ${model.calls} 次` : `今日 ${model.calls} 次`, 'completed'));
    if (model.tasks != null) top.append(chip(`历史 ${model.tasks} 个任务`, 'completed'));
    if (model.speed) top.append(chip(`约 ${model.speed.tokPerSec} tokens/秒`, 'running', `按 ${model.speed.samples} 次带耗时的调用估算`));
    item.append(top);
    item.append(text('span', 'cfg__meta', [
      model.provider || '提供方未记录',
      model.effort ? `推理强度 ${model.effort}${model.effortFrom === 'name' ? '（取自模型名）' : ''}` : '推理强度未记录',
      model.lastAtMs ? `最近使用 ${fullTimeOf(model.lastAtMs)}` : '使用时间未记录',
    ].join(' · ')));
    return item;
  }

  // ---- 3. 模型与分工：四步分工卡片，按任务调配执行 Agent / 模型 / 推理强度 ------------------------
  /** 旧版按 Agent 勾选的派发偏好（装技能包时会镜像进各派发技能包的 scripts/ 下）。 */
  const savedModels = () => state.config?.wizard?.preference ?? state.config?.dispatchModels ?? {};
  const savedPlan = () => state.config?.wizard?.dispatchPlan ?? state.config?.dispatchPlan ?? {};
  const planRows = () => wizardOf()?.plan?.dispatch ?? [];
  const rowOf = (id) => planRows().find((row) => row.id === id) ?? null;
  /** 可调配的步骤：第 1 步（只能选模型与推理强度）与后三步。 */
  const editableRows = () => ['orchestrate', ...DISPATCH_TASKS].map(rowOf).filter(Boolean);
  const catalogGroupOf = (agentKey) => (wizardOf()?.catalog ?? []).find((group) => group.key === agentKey) ?? null;
  const catalogModelOf = (agentKey, modelId) => (catalogGroupOf(agentKey)?.models ?? []).find((model) => model.id === modelId) ?? null;
  const stepSelect = (task, field) => refs.body.querySelector(`.cfg__step[data-step="${task}"] .cfg__select[data-field="${field}"]`);

  const sameChoice = (a, b) => (a?.agent ?? '') === (b?.agent ?? '') && (a?.model ?? '') === (b?.model ?? '') && (a?.effort ?? '') === (b?.effort ?? '');
  /** 分工配置里保存的模型名与生效值只是大小写不同时（保存时写的是看板清单里的写法 GLM-5.4，这一端实际调用的是 glm-5.4），返回保存时的写法；其余情况为空串。 */
  const savedSpellingOf = (row) => {
    if (!row.customized) return '';
    const saved = savedPlan()[row.id]?.model ?? '';
    const live = String(row.model ?? '');
    return saved && live && saved !== live && saved.toLowerCase() === live.toLowerCase() ? saved : '';
  };
  /** 基准 = 服务端算好的生效分工（默认推荐 + 已保存且当前主 Agent 下合法的调配）；生效值与保存的写法只差大小写的那几行，基准用保存时的写法。 */
  const planBaseline = () => Object.fromEntries(editableRows().map((row) => [row.id, { agent: row.agentKey ?? '', model: (savedSpellingOf(row) || row.model) ?? '', effort: row.effort ?? '' }]));
  const rowDirty = (row) => Boolean(state.planDraft) && !sameChoice(state.planDraft[row.id], planBaseline()[row.id]);
  const planDirty = () => editableRows().some(rowDirty);
  /** 保存时只提交与默认推荐不同的任务：与推荐一致的步骤不写入（等于该步恢复默认推荐）。 */
  function planPayload() {
    const out = {};
    for (const row of editableRows()) {
      const draft = state.planDraft?.[row.id];
      const rec = row.recommended ?? {};
      if (!draft?.agent) continue;
      if (!sameChoice(draft, { agent: rec.agentKey ?? '', model: rec.model ?? '', effort: rec.effort ?? '' })) {
        out[row.id] = { agent: draft.agent, model: draft.model || '', effort: draft.effort || '' };
      }
    }
    return out;
  }
  const planRecText = (row) => {
    const rec = row.recommended ?? {};
    const who = rec.agent ?? '（未选择）';
    const model = rec.model ? ` 用 ${rec.model}` : '';
    const effort = rec.effort ? `（强度 ${rec.effort}）` : '';
    return `默认推荐：${who}${model}${effort}${rec.why ? `——${rec.why}` : ''}`;
  };

  /** 重新检测后同步草稿：没改过就对齐生效分工；改过的保留选择（下拉如实展示，含已不在目录的模型）。
   *  生效值与保存的写法只差大小写的那几行，草稿先用生效值（这一端实际调通的写法），于是显示为「未保存修改」：重新保存一次，分工配置里的旧写法才会被改掉。 */
  function syncPlanDraft() {
    const base = planBaseline();
    const fresh = Object.fromEntries(editableRows().map((row) => [row.id, savedSpellingOf(row) ? { ...base[row.id], model: row.model ?? '' } : base[row.id]]));
    state.planDraft = state.planDraft ? { ...fresh, ...state.planDraft } : fresh;
  }

  const setPlanDraft = (task, choice, message) => {
    const dropped = dropConfirm('plan');
    state.planDraft = { ...planBaseline(), ...state.planDraft, [task]: choice };
    render();
    announce(dropped ? `${message}；${RECONFIRM.plan}` : message);
  };

  /** 改动后把焦点还给该步骤的下拉：指定的那个被禁用时（如执行 Agent 不可调配）顺延到该步骤第一个可用的下拉。 */
  const focusStepSelect = (task, field) => {
    const nodes = [stepSelect(task, field), ...refs.body.querySelectorAll(`.cfg__step[data-step="${task}"] .cfg__select`)];
    nodes.find((node) => node && !node.disabled)?.focus();
  };

  /** 模型选项的精炼元数据：速度、调用次数 / 任务数、推理强度。 */
  const modelOptionMeta = (model) => {
    const parts = [];
    if (model.speed) parts.push(`约 ${model.speed.tokPerSec} tokens/秒`);
    if (model.calls > 0) parts.push(model.days === 7 ? `近 7 天约 ${model.calls} 次` : `今日 ${model.calls} 次`);
    else if (model.tasks != null) parts.push(`历史 ${model.tasks} 个任务`);
    if (model.effort) parts.push(`强度 ${model.effort}`);
    return parts.join(' · ');
  };

  const modelOptionNode = (model) => {
    const node = el('option');
    node.value = model.id;
    const meta = modelOptionMeta(model);
    setText(node, meta ? `${model.id}（${meta}）` : model.id);
    node.title = [model.name && model.name !== model.id ? model.name : '', model.levels?.length > 1 ? `可选强度 ${model.levels.join(' / ')}` : '', model.origins?.length ? model.origins.join('、') : ''].filter(Boolean).join(' · ') || model.id;
    return node;
  };

  /** 执行 Agent 下拉：主 Agent 能派发时可选「它自己 + 命令行可用的目标」，否则禁用并说明由它自己执行。 */
  function agentField(row, draft) {
    const wrap = el('div', 'cfg__select-field');
    const selectId = `cfg-plan-${row.id}-agent`;
    const label = text('label', 'cfg__select-label', '执行 Agent');
    label.htmlFor = selectId;
    const select = el('select', 'cfg__select');
    select.id = selectId;
    select.dataset.field = 'agent';
    select.disabled = state.busy || !row.canChangeAgent;
    select.setAttribute('aria-label', `${TASK_NAME[row.id]}任务的执行 Agent`);
    if (!draft.agent) {
      const node = el('option');
      node.value = '';
      setText(node, '（未选择）');
      node.disabled = true;
      select.append(node);
    }
    for (const option of wizardOf()?.agentOptions ?? []) {
      const node = el('option');
      node.value = option.key;
      const meta = AGENT_META[option.key];
      let name = meta ? `${meta.name}${meta.sub ? `（${meta.sub}）` : ''}` : option.label;
      if (option.isPrimary) name = `${meta?.name ?? option.label}（主 Agent 亲自执行）`;
      if (option.key === row.recommended?.agentKey) name += '（推荐）';
      if (!option.selectable) {
        node.disabled = true;
        if (option.disabledReason) name += `（${option.disabledReason}）`;
      }
      setText(node, name);
      select.append(node);
    }
    select.value = draft.agent || '';
    select.addEventListener('change', () => {
      const agent = select.value;
      if (!agent) return;
      // 智能联动：切换执行 Agent 后，模型自动预选该端在这一任务下的推荐模型（可继续改选）
      const rec = catalogGroupOf(agent)?.recommendedByTask?.[row.id] ?? null;
      setPlanDraft(row.id, { agent, model: rec?.model ?? '', effort: rec?.effort ?? '' }, `${TASK_NAME[row.id]}：执行 Agent 改为 ${AGENT_META[agent]?.name ?? agent}`);
      stepSelect(row.id, 'agent')?.focus();
    });
    wrap.append(label, select);
    if (!row.canChangeAgent) {
      // 说明按真实原因写：主 Agent 本身没有派发技能、没有可派发的对象，还是还没选主 Agent
      const wizard = wizardOf();
      wrap.append(text('p', 'cfg__select-help', wizard?.dispatchBlocked?.text ?? (wizard?.planFor ? '当前主 Agent 不能派发任务，由它自己执行；仍可调配它用的模型' : '还没选主 Agent：先到「2. 选择主 Agent」里选好，再回来调配')));
    }
    return wrap;
  }

  /** 使用模型下拉：跟随该端默认（不指定）+ 近期用过 + 自带目录其他模型；已选但不在目录的单独一组，防止静默丢失。 */
  function modelField(row, draft) {
    const wrap = el('div', 'cfg__select-field');
    const selectId = `cfg-plan-${row.id}-model`;
    const label = text('label', 'cfg__select-label', '使用模型');
    label.htmlFor = selectId;
    const select = el('select', 'cfg__select');
    select.id = selectId;
    select.dataset.field = 'model';
    select.disabled = state.busy || !draft.agent;
    select.setAttribute('aria-label', `${TASK_NAME[row.id]}任务使用的模型`);
    const none = el('option');
    none.value = '';
    setText(none, '跟随该端默认设置（不指定模型）');
    select.append(none);
    const group = catalogGroupOf(draft.agent);
    const known = new Set((group?.models ?? []).map((model) => model.id));
    const usedModels = (group?.models ?? []).filter((model) => model.used);
    if (usedModels.length) {
      const optgroup = el('optgroup');
      optgroup.label = '近期用过';
      for (const model of usedModels) optgroup.append(modelOptionNode(model));
      select.append(optgroup);
    }
    const catalogModels = (group?.models ?? []).filter((model) => !model.used && model.inCatalog);
    if (catalogModels.length) {
      const optgroup = el('optgroup');
      optgroup.label = '自带目录其他模型';
      for (const model of catalogModels) optgroup.append(modelOptionNode(model));
      select.append(optgroup);
    }
    if (draft.model && !known.has(draft.model)) {
      const optgroup = el('optgroup');
      optgroup.label = '当前已选（不在目录）';
      const node = el('option');
      node.value = draft.model;
      setText(node, draft.model);
      optgroup.append(node);
      select.append(optgroup);
    }
    select.value = draft.model || '';
    if (draft.model) {
      const current = catalogModelOf(draft.agent, draft.model);
      select.title = current
        ? [current.name ?? current.id, current.levels?.length > 1 ? `可选强度 ${current.levels.join(' / ')}` : ''].filter(Boolean).join(' · ')
        : '不在这一端自带的模型清单里：可能已下线，或来自另一份配置';
    } else select.removeAttribute('title');
    select.addEventListener('change', () => {
      const model = select.value;
      // 换模型后推理强度要看新模型的档位：档位里没有当前强度就回到「沿用默认」
      const levels = catalogModelOf(draft.agent, model)?.levels ?? [];
      const effort = model && draft.effort && levels.includes(draft.effort) ? draft.effort : '';
      setPlanDraft(row.id, { agent: draft.agent, model, effort }, `${TASK_NAME[row.id]}：模型改为 ${model || '跟随该端默认'}`);
      stepSelect(row.id, 'model')?.focus();
    });
    wrap.append(label, select);
    if (draft.agent && !group) wrap.append(text('p', 'cfg__select-help', '没有读到这一端的模型清单：只能跟随该端默认，稍后点「重新检测」。'));
    return wrap;
  }

  /** 推理强度下拉：仅当所选 Agent + 模型在目录里有多个档位（levels.length > 1）时展示，其余情况隐藏。 */
  function effortField(row, draft) {
    const model = draft.model ? catalogModelOf(draft.agent, draft.model) : null;
    const levels = model?.levels ?? [];
    if (!(levels.length > 1)) return null;
    const wrap = el('div', 'cfg__select-field');
    const selectId = `cfg-plan-${row.id}-effort`;
    const label = text('label', 'cfg__select-label', '推理强度');
    label.htmlFor = selectId;
    const select = el('select', 'cfg__select');
    select.id = selectId;
    select.dataset.field = 'effort';
    select.disabled = state.busy;
    select.setAttribute('aria-label', `${TASK_NAME[row.id]}任务的推理强度`);
    const none = el('option');
    none.value = '';
    setText(none, `沿用默认（${model.effort || '配置默认'}）`);
    select.append(none);
    for (const level of levels) {
      const node = el('option');
      node.value = level;
      setText(node, level);
      select.append(node);
    }
    if (draft.effort && !levels.includes(draft.effort)) {
      const node = el('option');
      node.value = draft.effort;
      setText(node, `${draft.effort}（当前已选）`);
      select.append(node);
    }
    select.value = draft.effort || '';
    select.addEventListener('change', () => {
      setPlanDraft(row.id, { agent: draft.agent, model: draft.model, effort: select.value }, `${TASK_NAME[row.id]}：推理强度改为 ${select.value || '沿用默认'}`);
      stepSelect(row.id, 'effort')?.focus();
    });
    wrap.append(label, select);
    return wrap;
  }

  /** 一张步骤卡：orchestrate（理解需求与统筹）固定由主 Agent 执行——没有执行 Agent 的下拉，但模型与推理强度可选；其余三步带三个下拉与生效说明。 */
  function stepCard(row) {
    const item = el('li', 'cfg__step');
    item.dataset.step = row.id;
    const head = el('div', 'cfg__step-head');
    head.append(text('span', 'cfg__step-title', row.step));
    const body = el('div', 'cfg__step-body');
    body.append(head);

    const agentLocked = row.id === 'orchestrate';
    const draft = state.planDraft?.[row.id] ?? { agent: '', model: '', effort: '' };
    const rec = row.recommended ?? {};
    const matchesRec = sameChoice(draft, { agent: rec.agentKey ?? '', model: rec.model ?? '', effort: rec.effort ?? '' });
    if (rowDirty(row)) item.dataset.dirty = '';
    if (agentLocked) {
      item.dataset.locked = '';
      head.append(chip('主 Agent 固定', 'idle', '理解需求与统筹固定由主 Agent 执行，不能换执行 Agent；用的模型与推理强度可以自己选'));
      head.append(chip(row.agent, row.agentKey ? 'completed' : 'blocked'));
      if (!matchesRec) head.append(chip('已调配', 'completed'));
    } else {
      head.append(chip(matchesRec ? '默认推荐' : '已调配', matchesRec ? 'idle' : 'completed'));
    }
    if (!matchesRec) {
      const reset = button('恢复默认', 'btn--ghost cfg__step-reset', 'refresh', `reset-${row.id}`);
      reset.addEventListener('click', () => {
        setPlanDraft(row.id, { agent: rec.agentKey ?? '', model: rec.model ?? '', effort: rec.effort ?? '' }, `${TASK_NAME[row.id]}：已恢复默认推荐`);
        focusStepSelect(row.id, agentLocked ? 'model' : 'agent');
      });
      head.append(reset);
    }

    const controls = el('div', 'cfg__step-controls');
    if (agentLocked) controls.classList.add('cfg__step-controls--locked');
    else controls.append(agentField(row, draft));
    controls.append(modelField(row, draft));
    const effort = effortField(row, draft);
    if (effort) controls.append(effort);
    body.append(controls);
    if (agentLocked && !draft.agent) {
      body.append(text('p', 'cfg__select-help', '还没选主 Agent：先到「2. 选择主 Agent」里选好，再回来选模型'));
    }
    if (!agentLocked && draft.agent && AGENT_EFFECT[draft.agent]) body.append(note(AGENT_EFFECT[draft.agent]));
    if (agentLocked && row.effect) body.append(note(row.effect));
    body.append(note(matchesRec ? row.why : planRecText(row)));
    // 与默认推荐不一致时上面显示的是默认推荐的依据，这里补一句写法更正的说明（与推荐一致时 row.why 里已经写了）
    if (!matchesRec && savedSpellingOf(row) && draft.model === row.model) body.append(note(`分工配置里保存的模型名是 ${savedSpellingOf(row)}，这一端实际调用的是 ${row.model}：保存后按新写法写回`));
    item.append(body);
    return item;
  }

  /** 底部操作栏：保存 / 恢复全部默认 / 撤销未保存修改 + 计数。 */
  function planActions() {
    const actions = el('div', 'cfg__actions');
    const dirty = planDirty();
    const hasCustom = editableRows().some((row) => row.customized) || Object.keys(planPayload()).length > 0;

    const save = button('保存分工配置', 'btn--primary', 'check', 'save-plan');
    save.addEventListener('click', () => {
      state.pending = { kind: 'plan', plan: planPayload() };
      render();
    });
    save.disabled = state.busy || !dirty;

    const restore = button('恢复全部默认', 'btn--ghost', 'refresh', 'reset-plan-all');
    restore.addEventListener('click', () => {
      const next = {};
      for (const row of editableRows()) next[row.id] = { agent: row.recommended?.agentKey ?? '', model: row.recommended?.model ?? '', effort: row.recommended?.effort ?? '' };
      const dropped = dropConfirm('plan');
      state.planDraft = next;
      render();
      focusStepSelect('implement', 'agent');
      announce(dropped ? `已全部恢复为默认推荐（还没保存）；${RECONFIRM.plan}` : '已全部恢复为默认推荐（还没保存）');
    });
    restore.disabled = state.busy || !(dirty || hasCustom);

    const undo = button('撤销未保存修改', 'btn--ghost', 'refresh', 'undo-plan');
    undo.hidden = !dirty;
    undo.addEventListener('click', () => {
      const dropped = dropConfirm('plan');
      state.planDraft = planBaseline();
      render();
      focusStepSelect('implement', 'agent');
      announce(dropped ? `已撤销未保存的修改；${RECONFIRM.plan}` : '已撤销未保存的修改');
    });

    const dirtyTasks = editableRows().filter(rowDirty).map((row) => TASK_NAME[row.id]);
    const savedCount = editableRows().filter((row) => row.customized).length;
    actions.append(save, restore, undo, text('span', 'cfg__count', dirtyTasks.length
      ? `未保存修改：${dirtyTasks.join('、')}`
      : savedCount ? `已自定义分工（${savedCount} 项）` : '当前与默认推荐一致'));
    return actions;
  }

  /** 保存分工配置会动到的文件：看板设置文件 + 各安装位置的 dispatch-plan.json 镜像（装了技能包且有事可写时）。 */
  function planWriteTargets(plan) {
    const skills = state.config?.skills;
    const installed = (skills?.items ?? []).some((item) => item.status !== 'missing');
    const hasContent = Boolean(wizardOf()?.primary) || Object.keys(plan).length > 0;
    const mirrors = skills?.dispatchPlanFiles?.map((file) => file.path) ?? (skills?.dispatchPlanFile ? [skills.dispatchPlanFile.path] : []);
    return [state.config.settingsFile, ...(installed && hasContent ? mirrors : [])];
  }

  function planConfirm() {
    const { plan } = state.pending;
    const planFiles = state.config?.skills?.dispatchPlanFiles ?? (state.config?.skills?.dispatchPlanFile ? [state.config.skills.dispatchPlanFile] : []);
    const stale = planFiles.some((file) => file.exists && !file.used);
    const entries = Object.keys(plan);
    const removed = Object.keys(savedPlan()).filter((task) => !plan[task]);
    const mirror = planWriteTargets(plan).length > 1;
    return confirmBlock(
      `将保存分工配置${entries.length ? `：${entries.map((task) => TASK_NAME[task] ?? task).join('、')}按你的调配执行` : '（全部恢复为默认推荐）'}。看板记在自己的设置文件里${mirror ? '；已安装派发技能包时在各安装位置镜像一份 dispatch-plan.json（只有各任务派给哪端、用什么模型的路由信息，绝无凭据）' : '（派发技能包还没装：安装后保存时会自动镜像到技能包里）'}。${removed.length ? `原先保存的${removed.map((task) => TASK_NAME[task] ?? task).join('、')}的调配将恢复默认推荐。` : ''}${stale ? '已安装的技能文件是旧版，不会读取 dispatch-plan.json：在「6. 安装技能包」勾选「覆盖已有自定义文件」重新安装后才生效。' : ''}`,
      planWriteTargets(plan),
      () => send({ action: 'set-dispatch-plan', plan }),
      'save-plan',
    );
  }

  /** 折叠参考区（默认收起）：速度/推理参考、各 Agent 可用模型只读概览、近期用过的模型与统计口径。 */
  function planReference(plan, models) {
    const details = el('details', 'cfg__preview');
    if (state.planNotesOpen) details.open = true;
    details.addEventListener('toggle', () => { state.planNotesOpen = details.open; });
    const catalog = wizardOf()?.catalog ?? [];
    const total = catalog.reduce((sum, group) => sum + group.total, 0);
    const summary = el('summary');
    summary.append(icon('chev'), text('span', '', total ? `查看各 Agent 可用模型清单（共 ${total} 个）与本机统计口径` : '统计口径说明'));
    const body = el('div', 'cfg__explain-body');
    if (plan.roles.length) {
      body.append(text('p', '', '哪些模型适合做什么（按本机日志的速度与推理强度）：'));
      const roles = el('ul', 'cfg__roles');
      for (const role of plan.roles) {
        const item = el('li', 'cfg__role');
        item.append(text('strong', '', role.role), text('span', 'cfg__meta', `${role.model}：${role.why}`));
        roles.append(item);
      }
      body.append(roles);
    }
    for (const group of catalog) {
      const line = text('p', '', group.source
        ? `${group.label}：自带清单${group.source.revision != null ? `（版本 ${group.source.revision}）` : ''}加上近期用过的共 ${group.total} 个（用过 ${group.usedCount} 个）；${group.effect}`
        : `${group.label}：没读到自带的模型清单，只列出近期用过的 ${group.total} 个；${group.effect}`);
      if (group.source?.path) line.title = group.source.path;
      body.append(line);
      if (group.models.length) {
        const chipsRow = el('span', 'chips');
        for (const model of group.models) chipsRow.append(chip(model.id, model.used ? 'running' : 'idle', modelOptionMeta(model) || model.name || model.id));
        body.append(chipsRow);
      }
      if (group.error) body.append(text('p', '', `${group.label}：自带清单读取失败（${group.error}）`));
    }
    if (models.length) {
      body.append(text('p', '', '本机近期用过的模型与统计：'));
      const list = el('ul', 'cfg__models');
      for (const model of models) list.append(modelRow(model));
      body.append(list);
    }
    const history = wizardOf()?.history;
    if (history?.files) body.append(text('p', '', `近 ${history.days} 天里读了 ${history.files} 个会话文件${history.capped ? '（文件较多，只读了最近的一部分）' : ''}。`));
    for (const line of plan.notes) body.append(text('p', '', line));
    details.append(summary, body);
    return details;
  }

  function sectionPlan() {
    const section = el('section', 'cfg__sec');
    const wizard = wizardOf();
    if (!wizard) {
      sectionHead(section, 'gauge', 'cfg-h-plan', '3. 模型与分工');
      wizardNote(section);
      return section;
    }
    const { plan, models } = wizard;
    const badge = planStatus();
    sectionHead(section, 'gauge', 'cfg-h-plan', '3. 模型与分工', chip(badge.label, badge.tone, badge.tone === 'completed' ? '在步骤卡片里点「恢复默认」或下方「恢复全部默认」可改回' : undefined));
    const alerts = plan.alerts ?? [];
    section.append(note(`按${wizard.primary ? '你选的' : '推荐的'}主 Agent ${plan.dispatch[0]?.agent ?? '（未选择）'}给出默认推荐，每一步都写明依据。第一步（理解与统筹）固定由主 Agent 执行，不能换执行 Agent，但用的模型与推理强度可以自己选；实现、查问题、评审三类任务可以按需调配执行 Agent 与模型，改完点「保存分工配置」。`));
    for (const line of alerts) section.append(note(line, 'blocked'));

    const steps = el('ol', 'cfg__steps');
    for (const row of plan.dispatch) steps.append(stepCard(row));
    section.append(steps, planActions());
    if (state.pending?.kind === 'plan') section.append(planConfirm());
    if (wizard.registryScanning?.length) {
      section.append(note(`用量登记还在读取今天的日志（刚启动或重启后需要一会儿）：${wizard.registryScanning.map((key) => AGENT_META[key]?.name ?? key).join('、')}的今日次数与速度稍后补全，稍后点「重新检测」。`));
    }
    section.append(planReference(plan, models));
    return section;
  }

  function sectionMemory() {
    const config = state.config;
    const memory = config.memory;
    const section = el('section', 'cfg__sec');
    section.setAttribute('aria-labelledby', 'cfg-h-memory');
    const title = titled('h3', 'cfg__title', 'book', '4. 建立共享记忆');
    title.id = 'cfg-h-memory';
    const current = el('div', 'cfg__current');
    const dir = text('code', '', config.memoryDir);
    dir.title = config.memoryDir;
    const status = memoryStatus(memory);
    current.append(text('span', 'cfg__caption', '当前目录'), dir, chip(config.isDefault ? '默认目录' : '自定义目录', config.isDefault ? 'idle' : 'completed'), chip(status.label, status.tone, status.title));
    section.append(title, text('p', 'cfg__desc', '共享记忆是一个目录：MEMORY.md 是总索引，projects/ 下每个项目一份档案。各端遵循同一段约定——开始任务前先读它，完成里程碑后把进展写回对应档案——所以无论在哪个 Agent 里做了任务，记录都落在同一个地方。目录不存在时点「初始化标准模板」创建。'), current);
    if (memory.invalidReason) section.append(note(memory.invalidReason, 'error'));
    else if (config.settingsError) section.append(note(config.settingsError, 'error'));
    else section.append(note('看板的「共享记忆」栏从此目录读取 MEMORY.md 与 projects/；改为其他目录后立即生效，原目录的文件不会被改动。'));

    if (memory.missing.length && !memory.invalidReason) {
      const actions = el('div', 'cfg__actions');
      const init = button('初始化标准模板', '', 'plus', 'init');
      init.addEventListener('click', () => {
        state.pending = { kind: 'init' };
        render();
      });
      actions.append(init);
      section.append(actions);
      if (state.pending?.kind === 'init') {
        section.append(confirmBlock(`将在 ${shortPath(memory.dir)} 创建缺失的部分：目录、MEMORY.md（标准模板）与 projects/；已有文件不会被覆盖。`, [memory.dir], () => send({ action: 'init-memory' }), 'init'));
      }
    }

    const form = el('form', 'cfg__form');
    form.noValidate = true;
    const dirField = field({ id: 'cfgDir', label: '自定义目录', value: state.dirDraft, placeholder: config.defaultMemoryDir, help: '以 ~ 或 / 开头的绝对路径；须位于主目录内，不能指向 .ssh、.zcode 等敏感目录。', validate: checkPath });
    dirField.input.addEventListener('input', () => {
      state.dirDraft = dirField.input.value;
      dropConfirm('dir', RECONFIRM.dir);
    });
    const save = button('保存目录', '', null, 'set-dir');
    // button() 统一生成 type="button"，需显式触发 submit 才能走同一条校验路径
    save.addEventListener('click', () => form.requestSubmit());
    const row = el('div', 'cfg__row');
    row.append(dirField.wrap, save);
    form.append(row);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      state.dirDraft = dirField.input.value;
      if (!dirField.validate()) { dirField.input.focus(); return; }
      const dir = state.dirDraft.trim();
      state.pending = { kind: 'dir', dir };
      render();
    });
    section.append(form);
    if (state.pending?.kind === 'dir') {
      const { dir: next } = state.pending;
      section.append(confirmBlock(`将把共享记忆目录切换为 ${shortPath(expandHome(next))}。切换后各端已写入的托管块会显示「需更新」，可逐个更新以指向新目录；新旧目录里的文件都不会被改动。`, [expandHome(next)], () => send({ action: 'set-memory-dir', dir: next }), 'set-dir'));
    }
    return section;
  }

  function sectionAgents() {
    const section = el('section', 'cfg__sec');
    const badge = agentsStatus();
    sectionHead(section, 'shield', 'cfg-h-agents', '5. Agent 接入', chip(badge.label, badge.tone));
    section.append(note('各端用同一种卡片：上面是状态，中间是生效的文件，下面是需要你做的事。同一种状态在各端的含义和颜色都一样。'));
    const grid = el('div', 'cfg__agents cfg__agents--pair');
    for (const kind of Object.keys(AGENT_META)) grid.append(agentCard(kind));
    section.append(grid, visibilityBlock(), explainBlock(), sectionPreview());
    return section;
  }

  const hiddenSaved = () => state.config?.hiddenAgents ?? [];
  const savedShown = () => HOME_AGENTS.filter((key) => !hiddenSaved().includes(key));
  const shownDraft = () => state.shownDraft ?? savedShown();
  const namesOf = (keys) => keys.map((key) => AGENT_META[key].name).join('、');
  /** 「共享记忆」勾选框：保存的是「被隐藏的区块」，目前只有 'memory'（首页右侧的共享记忆栏）。 */
  const panelsHiddenSaved = () => state.config?.hiddenPanels ?? [];
  const memoryShownSaved = () => !panelsHiddenSaved().includes('memory');
  const memoryShownDraft = () => state.memoryShownDraft ?? memoryShownSaved();
  const agentsLabel = (keys) => (keys.length === HOME_AGENTS.length ? '全部 Agent 展示' : `首页展示 ${namesOf(keys)}`);

  /** 「首页展示」：勾选的 Agent 在首页各占一列，「共享记忆」是右侧那一栏。只写看板自己的 config.json，不走确认块；保存后已打开的首页（含其它标签页）跟着变。 */
  function visibilityBlock() {
    const block = el('div', 'cfg__visibility');
    block.append(titled('h4', 'cfg__title', 'board', '首页展示'));
    block.append(note('勾选的 Agent 在首页各占一列；取消勾选的，任务看板、快捷跳转与用量看板里都不再显示。「共享记忆」是首页右侧那一栏：取消勾选后这一栏和顶部的跳转入口都不显示，记忆目录本身不受影响，各端照常读写。只是不显示：采集照常进行，也不改任何 Agent 的文件。Agent 至少保留一个。Claude Code 只接入约定，首页没有它的列。'));
    if (state.config.hiddenAgentsError) block.append(note(state.config.hiddenAgentsError, 'blocked'));
    const shown = shownDraft();
    const group = el('div', 'cfg__checks');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', '在首页展示的栏');
    for (const key of HOME_AGENTS) {
      const label = el('label', 'cfg__check');
      const input = el('input');
      input.type = 'checkbox';
      input.checked = shown.includes(key);
      input.disabled = state.busy;
      input.setAttribute('aria-label', `${AGENT_META[key].name}在首页展示`);
      input.addEventListener('change', () => {
        // 草稿始终是一份按固定顺序排列的完整清单；其余几项取当前草稿（连续改两个复选框之间不会重新渲染）
        const current = shownDraft();
        state.shownDraft = HOME_AGENTS.filter((k) => (k === key ? input.checked : current.includes(k)));
        syncVisibility();
      });
      const mark = text('span', 'agent-mark', AGENT_META[key].mark);
      mark.dataset.agent = key;
      mark.setAttribute('aria-hidden', 'true');
      label.append(input, mark, text('span', '', AGENT_META[key].name));
      group.append(label);
    }
    const memoryLabel = el('label', 'cfg__check');
    const memoryInput = el('input');
    memoryInput.type = 'checkbox';
    memoryInput.checked = memoryShownDraft();
    memoryInput.disabled = state.busy;
    memoryInput.setAttribute('aria-label', '共享记忆栏在首页展示');
    memoryInput.addEventListener('change', () => {
      state.memoryShownDraft = memoryInput.checked;
      syncVisibility();
    });
    const bookIcon = icon('book');
    bookIcon.setAttribute('aria-hidden', 'true');
    memoryLabel.append(memoryInput, bookIcon, text('span', '', '共享记忆'));
    group.append(memoryLabel);
    block.append(group);
    const actions = el('div', 'cfg__actions');
    const save = button('保存首页展示', 'btn--primary', 'check', 'save-visibility');
    save.addEventListener('click', async () => {
      const current = shownDraft();
      if (!current.length) return;
      const saved = savedShown();
      // Agent 的勾选与「共享记忆」的勾选各是一次保存：改了哪个存哪个（都改了就先后各存一次，结果块显示后一次的）
      if (current.length !== saved.length || !saved.every((key) => current.includes(key))) {
        await send({ action: 'set-hidden-agents', agents: HOME_AGENTS.filter((key) => !current.includes(key)) });
      }
      if (memoryShownDraft() !== memoryShownSaved()) await send({ action: 'set-hidden-panels', panels: memoryShownDraft() ? [] : ['memory'] });
    });
    const status = text('span', 'cfg__count', '');
    actions.append(save, status);
    block.append(actions);
    refs.visibilitySave = save;
    refs.visibilityStatus = status;
    syncVisibility();
    return block;
  }

  /** 勾选变化时只更新按钮与状态行，不重建区块（保留焦点）。 */
  function syncVisibility() {
    if (!refs.visibilitySave) return;
    const shown = shownDraft();
    const saved = savedShown();
    const memoryShown = memoryShownDraft();
    const memorySaved = memoryShownSaved();
    const agentsChanged = shown.length !== saved.length || !saved.every((key) => shown.includes(key));
    const memoryChanged = memoryShown !== memorySaved;
    refs.visibilitySave.disabled = state.busy || (!agentsChanged && !memoryChanged) || !shown.length;
    const savedText = `${agentsLabel(saved)}${memorySaved ? '' : '，共享记忆栏已隐藏'}`;
    let status;
    if (!shown.length) status = '至少保留一个 Agent 在首页展示';
    else if (!agentsChanged && !memoryChanged) status = `已保存：${savedText}`;
    else {
      const after = [agentsChanged ? agentsLabel(shown) : '', memoryChanged ? `共享记忆栏${memoryShown ? '显示' : '隐藏'}` : ''].filter(Boolean).join('，');
      status = `保存后${after}（现在是${savedText}）`;
    }
    setText(refs.visibilityStatus, status);
    setData(refs.visibilityStatus, 'tone', !shown.length ? 'error' : undefined);
  }

  /** 「托管块」说明：默认收起；展开状态记在 state 里，重新渲染后不丢。 */
  function explainBlock() {
    const details = el('details', 'cfg__preview');
    if (state.explainOpen) details.open = true;
    details.addEventListener('toggle', () => { state.explainOpen = details.open; });
    const summary = el('summary');
    summary.append(icon('chev'), text('span', '', '什么是托管块？「写入约定 / 追加托管块 / 更新托管块 / 更新规则文件」分别是什么意思？'));
    const body = el('div', 'cfg__explain-body');
    body.append(text('p', '', '托管块是全局指令文件里由看板维护的一小段文字，用 <!-- ai-memory:start --> 和 <!-- ai-memory:end --> 两行标记包住。各端的托管块内容完全一样：开始任务前先读共享记忆目录里的 MEMORY.md，按「项目记忆索引」找到当前项目的档案并读取；完成里程碑或结束任务时，把带日期时间的进展写回对应档案的「交接日志」。这样无论在哪个 Agent 里做了任务，都按同一套规则读写同一个记忆目录。'));
    const terms = el('dl', 'cfg__terms');
    for (const [term, description] of [
      ['写入约定', '文件还不存在：新建文件并写入托管块。'],
      ['追加托管块', '文件里已经有你手写的记忆约定（提到了 MEMORY.md 或 ai-memory），但还没有托管块：原文一字不改，只在末尾追加托管块，之后由看板统一维护。'],
      ['更新托管块', '托管块还在，但内容与当前模板不一致（切换了记忆目录，或看板升级了模板）：只替换两个标记之间的内容。'],
      ['更新规则文件', '只出现在 Antigravity 通过技能包接入时：规则是技能包里一整个文件 rules/shared-memory.md，没有两个标记。点它就用当前模板覆盖这一个文件，覆盖前留 .bak 备份。'],
      ['已接入 / 需更新', '绿色「已接入」= 托管块（或技能包里的规则）与当前模板一致，不需要操作；琥珀色「需更新」= 内容过期，点卡片上的按钮即可。'],
    ]) {
      terms.append(text('dt', '', term), text('dd', '', description));
    }
    body.append(terms);
    body.append(text('p', '', 'Antigravity 有两种生效方式：技能包（随「6. 安装技能包」一起装，推荐）或它自己的全局指令文件 GEMINI.md。两者内容相同，卡片显示的是当前生效的那一种。每次改动前都会在同一目录留一份 .bak 备份；托管块两个标记以外的内容永远不会被改写。'));
    details.append(summary, body);
    return details;
  }

  const addAction = (card, label, act, onClick) => {
    const actions = el('div', 'cfg__actions');
    const write = button(label, '', 'pen', act);
    write.addEventListener('click', onClick);
    actions.append(write);
    card.append(actions);
  };

  /** 一端的接入卡片：状态 → 生效的文件 → 说明 → 需要时一颗按钮。各端走同一套状态与按钮。 */
  function agentCard(kind) {
    const card = el('article', 'cfg__card');
    card.dataset.agent = kind;
    const agent = state.config.agents?.[kind];
    if (!agent) {
      card.append(cardHead(kind, '状态未知', 'error'), note('这一端的接入状态没有检测出来，请点「重新检测」。', 'error'));
      return card;
    }
    const stale = agent.state === 'managed' && !agent.upToDate;
    const entry = stale ? { label: '需更新', tone: 'blocked' } : CONNECTED[agent.state] ?? { label: '状态未知', tone: 'error' };
    card.append(cardHead(kind, entry.label, entry.tone));
    const pending = state.pending;

    if (agent.channel === 'plugin') {
      card.append(fileLine('layers', agent.file.path, '生效的规则'));
      if (!stale) {
        card.append(note('通过 Antigravity 的共享记忆技能包接入：规则文件随技能包安装，读写的仍是同一个共享记忆目录。', 'ok'));
      } else {
        card.append(note(PLUGIN_UPDATE.hint));
        addAction(card, PLUGIN_UPDATE.label, `update-${kind}`, () => {
          state.pending = { kind: 'plugin-rule' };
          render();
        });
        if (pending?.kind === 'plugin-rule') {
          const skills = state.config.skills;
          const rule = (skills?.items ?? []).find((item) => item.id === 'shared-memory-rule');
          const files = (rule?.files ?? []).map((file) => `${skills.pluginDir}/${file.rel}`);
          card.append(confirmBlock('将更新 Antigravity 技能包里的共享记忆规则（覆盖模式，更新前自动留 .bak 备份）：', files, () => send({ action: 'install-skills', items: ['shared-memory-rule'], overwrite: true }), `update-${kind}`));
        }
      }
      // 技能包生效时，GEMINI.md 里过期的托管块会指向旧的记忆目录，需要一并更新；手写的约定与技能包规则重复，保留即可
      const gemini = state.config.targets.antigravity.gemini;
      const geminiStale = gemini.state === 'managed' && !gemini.upToDate;
      if (gemini.exists) {
        card.append(fileLine('file', gemini.path, '另有全局指令文件'));
        if (geminiStale) {
          card.append(note('这里的托管块指向旧的记忆目录，建议一并更新；只替换两个标记之间的内容。'));
          addAction(card, ACTION.update.label, 'update-antigravity-gemini', () => {
            state.pending = { kind: 'global', target: kind, file: gemini.path, action: 'update', exists: true };
            render();
          });
        } else if (gemini.state === 'manual') card.append(note('里面有手写的记忆约定：与技能包规则重复，保留即可。'));
        else if (gemini.state === 'managed') card.append(note('里面也有一份与模板一致的托管块。'));
        else if (gemini.note) card.append(note(gemini.note, 'error'));
      }
      if (pending?.kind === 'global' && pending.target === kind) card.append(globalConfirm(pending, kind, geminiStale ? 'update-antigravity-gemini' : undefined));
      return card;
    }

    card.append(fileLine('file', agent.file.path, '全局指令文件'));
    if (agent.state === 'managed') {
      card.append(note(stale ? ACTION.update.hint : `托管块与当前模板一致${agent.file.mtimeMs ? `，最近修改 ${fullTimeOf(agent.file.mtimeMs)}` : ''}，不需要操作。`, stale ? undefined : 'ok'));
    } else if (agent.note) card.append(note(agent.note, 'error'));
    else if (ACTION[agent.action]) card.append(note(hintFor(agent)));
    if (ACTION[agent.action]) {
      addAction(card, ACTION[agent.action].label, `${agent.action}-${kind}`, () => {
        state.pending = { kind: 'global', target: kind, file: agent.file.path, action: agent.action, exists: agent.file.exists };
        render();
      });
    }
    if (kind === 'zcode') card.append(note('全局文件对 ZCode 的所有项目生效，通常用这一个就够了；需要按项目写入时见「7. 按项目接入」。'));
    if (kind === 'claude') card.append(note('Claude Code 把这个文件当作全局指令，对所有项目生效。它只在这里接入约定：不能选作主 Agent，也不参与分工与派发；看板不监控它的会话，首页没有它的列。'));
    if (pending?.kind === 'global' && pending.target === kind) card.append(globalConfirm(pending, kind));
    return card;
  }

  /** 写入全局指令文件前的确认：说明只动标记之间的内容、先备份。backTo 是取消后焦点回到的那颗按钮。 */
  const globalConfirm = (pending, kind, backTo) => confirmBlock(`将写入 ${shortPath(pending.file)}。${hintFor(pending)}只改动 <!-- ai-memory:start --> 与 <!-- ai-memory:end --> 之间的内容，首次修改前备份为 .bak。`, [pending.file], () => send({ action: 'write-global', target: pending.target }), backTo ?? `${pending.action}-${kind}`);

  const fullTimeOf = (ms) => {
    const d = new Date(ms);
    const pad = (value) => String(value).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  /** 文件已存在却还没有约定时，写入同样是「保留原文、末尾追加」，提示里要说清楚。 */
  const hintFor = (info) => (info.action === 'write' && info.exists ? '文件里还没有共享记忆约定：原文全部保留，只在末尾追加托管块。' : ACTION[info.action].hint);

  function projectItem(item) {
    const entry = el('li');
    const label = el('label', 'cfg__pitem');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = state.selected.has(item.path);
    box.setAttribute('aria-label', `选择项目 ${baseName(item.path)}`);
    if (box.checked) label.dataset.selected = '';
    if (!item.valid) {
      box.disabled = true;
      label.dataset.invalid = '';
    }
    box.addEventListener('change', () => {
      if (box.checked) state.selected.add(item.path);
      else state.selected.delete(item.path);
      if (box.checked) label.dataset.selected = '';
      else delete label.dataset.selected;
      dropConfirm('projects', RECONFIRM.projects);
      syncProjects();
    });
    const main = el('span', 'cfg__pmain');
    const name = el('span', 'cfg__pname');
    const title = text('span', '', baseName(item.path));
    title.title = item.path;
    const tag = text('span', 'tag', SOURCE[item.source] ?? item.source);
    name.append(title, tag);
    const pathNode = text('span', 'cfg__ppath', shortPath(item.path));
    pathNode.title = item.path;
    main.append(name, pathNode);
    if (!item.valid) {
      const reason = text('span', 'cfg__note', item.reason ?? '不可用');
      reason.dataset.tone = 'error';
      main.append(reason);
    } else {
      const files = el('span', 'cfg__pfiles');
      for (const [fileKind, info] of Object.entries(item.files)) {
        const current = info.state === 'managed' && info.upToDate;
        const tone = current ? 'running' : info.action === 'update' ? 'blocked' : FILE_STATE[info.state].tone;
        files.append(chip(`${FILE_NAMES[fileKind]} ${current ? '已接入' : info.action === 'update' ? '需更新' : FILE_STATE[info.state].label}`, tone));
      }
      main.append(files);
    }
    label.append(box, main);
    entry.append(label);
    return entry;
  }

  function sectionProjects() {
    const projects = state.config.projects;
    const section = el('section', 'cfg__sec');
    section.setAttribute('aria-labelledby', 'cfg-h-projects');
    const title = titled('h3', 'cfg__title', 'layers', '7. 按项目接入（可选）');
    title.id = 'cfg-h-projects';
    const lead = projects.setting.exists
      ? `各 Agent 的全局指令文件（见「Agent 接入」）对所有项目生效，通常不必再按项目写入。只有当你不想改全局文件，或者想让某个项目里的 Claude Code 也遵循同一套约定时，才在这里勾选项目：约定会写进项目根目录的 AGENTS.md（可选 CLAUDE.md）。候选项目取自 ${shortPath(projects.setting.path)} 与任务索引（只取路径），也可在下方手动添加。`
      : '各 Agent 的全局指令文件（见「Agent 接入」）对所有项目生效，通常不必再按项目写入。需要按项目写入时，在下方手动添加项目路径（未找到 ZCode 的设置文件）。';
    section.append(title, note(lead));
    if (projects.setting.error) section.append(note(projects.setting.error, 'error'));

    const list = el('ul', 'cfg__plist');
    if (!projects.items.length) section.append(note('暂无可选项目。'));
    for (const item of projects.items) list.append(projectItem(item));
    if (projects.items.length) section.append(list);

    const form = el('form', 'cfg__form');
    form.noValidate = true;
    const addField = field({ id: 'cfgProject', label: '手动添加项目', value: state.projectDraft, placeholder: '~/workspace/my-project', help: '项目根目录的绝对路径；根目录或一级子目录需包含 .git、package.json、AGENTS.md 等标志。仅保留在当前页面，刷新后清空。', validate: checkPath });
    if (state.addError) addField.showError(state.addError);
    addField.input.addEventListener('input', () => {
      state.projectDraft = addField.input.value;
      if (state.addError) { state.addError = null; addField.showError(''); }
    });
    const focusInput = () => refs.body.querySelector('#cfgProject')?.focus();
    const add = button('添加', '', 'plus', 'add-project');
    add.addEventListener('click', () => form.requestSubmit());
    const row = el('div', 'cfg__row');
    row.append(addField.wrap, add);
    form.append(row);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const value = addField.input.value.trim();
      const fail = (message) => { state.addError = message; render(); focusInput(); };
      if (!value) { addField.input.focus(); return; }
      if (!addField.validate()) { addField.input.focus(); return; }
      const absolute = expandHome(value);
      if (projects.items.some((item) => item.path === absolute)) return fail('该项目已在列表中');
      if (state.manual.length >= MAX_PROJECTS) return fail(`最多手动添加 ${MAX_PROJECTS} 个项目`);
      state.manual = [...state.manual, absolute];
      state.addError = null;
      state.busy = true;
      render();
      let problem = null;
      let loadFailed = null;
      try {
        await load();
        const added = state.config.projects.items.find((item) => item.path === absolute && item.source === 'manual');
        if (!added) problem = '该项目未能加入检测列表，请检查路径';
        else if (!added.valid) problem = added.reason ?? '未识别为项目目录';
        else {
          state.projectDraft = '';
          state.selected = new Set([...state.selected, absolute]);
          dropConfirm('projects', RECONFIRM.projects);
        }
      } catch (error) {
        loadFailed = error.message;
      }
      state.busy = false;
      state.addError = problem;
      if (loadFailed) state.loadError = `检测失败：${loadFailed}`;
      render();
      if (state.addError) focusInput();
      else focusAction('write-projects')?.focus();
    });
    section.append(form);

    const options = el('div', 'cfg__row');
    const check = el('label', 'cfg__check');
    const claude = el('input');
    claude.type = 'checkbox';
    claude.checked = state.withClaude;
    claude.addEventListener('change', () => {
      state.withClaude = claude.checked;
      dropConfirm('projects', RECONFIRM.claude);
    });
    check.append(claude, text('span', '', '同时写入 CLAUDE.md'));
    const count = text('span', 'cfg__count', '');
    options.append(check, count);
    section.append(options);

    const actions = el('div', 'cfg__actions');
    const write = button('写入所选项目', 'btn--primary', 'pen', 'write-projects');
    write.addEventListener('click', () => {
      if (!state.selected.size) return;
      const files = ['agents', ...(state.withClaude ? ['claude'] : [])];
      state.pending = { kind: 'projects', projects: [...state.selected], files };
      render();
    });
    actions.append(write);
    section.append(actions);
    refs.projWrite = write;
    refs.projCount = count;
    syncProjects();

    const pending = state.pending;
    if (pending?.kind === 'projects') {
      const files = pending.projects.flatMap((project) => pending.files.map((fileKind) => `${project}/${FILE_NAMES[fileKind]}`));
      const names = pending.files.map((fileKind) => FILE_NAMES[fileKind]).join(' 与 ');
      section.append(confirmBlock(`将向 ${pending.projects.length} 个项目写入共享记忆约定（${names}）：只改动标记块之间的内容，首次修改前备份为 .bak。`, files, () => send({ action: 'write-projects', projects: pending.projects, files: pending.files }), 'write-projects'));
    }
    return section;
  }

  /** 勾选变化时只更新计数与按钮状态，不重建列表（保留焦点）。 */
  function syncProjects() {
    if (!refs.projWrite) return;
    refs.projWrite.disabled = state.busy || !state.selected.size;
    setText(refs.projCount, state.selected.size ? `已选 ${state.selected.size} 个项目` : '尚未勾选项目');
  }

  const SKILL_STATUS = {
    missing: { label: '未安装', tone: 'idle' },
    'up-to-date': { label: '已安装最新', tone: 'running' },
    custom: { label: '已有自定义', tone: 'completed' },
    partial: { label: '部分缺失', tone: 'error' },
    broken: { label: '状态异常', tone: 'error' },
  };

  function sectionSkills() {
    const skills = state.config.skills;
    const section = el('section', 'cfg__section');
    const head = el('div', 'cfg__head');
    head.append(titled('h3', 'cfg__title', 'layers', '6. 安装技能包（可选）'));
    if (skills) {
      const badge = skillsStatus();
      head.append(chip(badge.label, badge.tone));
    }
    section.append(head);
    if (!skills) {
      section.append(note('未检测到技能安装模块状态。', 'idle'));
      return section;
    }

    section.append(
      text('p', 'cfg__desc', '把共享记忆规则、同步技能和 Codex / ZCode 派发技能装进 Antigravity 的插件目录；两个派发技能同时装进 Codex 与 ZCode 读取技能的用户级技能目录，这样无论主 Agent 选哪一端，都能把任务直接派给其它 Agent 的命令行。派发只允许一层：被派发出去的会话是执行者，不能再派发（派发脚本会拒绝）。换机或重装时不用手动配置。Codex 与 ZCode 不装共享记忆规则和同步技能：它们靠各自的全局指令文件遵循共享记忆（见「Agent 接入」）。'),
      fileLine('folder', skills.pluginDir, 'Antigravity 插件目录：'),
    );
    if (skills.agentsDir) section.append(fileLine('folder', skills.agentsDir, 'Codex / ZCode 技能目录：'));

    // 派发脚本运行时要找的三个可执行文件：都按当前用户的主目录与应用包位置查找，找不到时对应技能运行会报错
    const deps = skills.dependencies ?? {};
    const depRow = (label, dep) => [label, dep?.ready ? (CLI_SOURCE[dep.source] ?? '已找到') : '未找到', dep?.ready ? 'ok' : 'off'];
    section.append(factList([depRow('Codex 命令行', deps.codexCli), depRow('ZCode 命令行', deps.zcodeCli), depRow('Node', deps.nodeBin)]));
    if (![deps.codexCli?.ready, deps.zcodeCli?.ready, deps.nodeBin?.ready].every(Boolean)) {
      // 每一项没找到的依赖都写明怎么让它能被找到：Codex / ZCode 用向导按平台给出的提示，Node 用固定的说明
      const hints = wizardOf()?.cliHints ?? {};
      const missing = [];
      if (!deps.codexCli?.ready) missing.push(hints.codex ?? 'Codex 命令行：安装 Codex CLI，或用环境变量 CODEX_BIN 指定位置');
      if (!deps.zcodeCli?.ready) missing.push(hints.zcode ?? 'ZCode 命令行：安装 ZCode 桌面版，或用环境变量 AGENT_BOARD_ZCODE_APP 指定位置');
      if (!deps.nodeBin?.ready) missing.push('Node：把 node（v22.13 及以上）装到 PATH 上的目录，或用环境变量 AGENT_BOARD_NODE 指定；设置后重启看板');
      section.append(note(`没找到的依赖不影响安装，但用到它的派发技能运行时会报「找不到」。${missing.join('；')}。都改好后点「重新检测」。`));
    }

    const list = el('div', 'cfg__projects');
    for (const item of skills.items ?? []) {
      const row = el('div', 'cfg__project');
      const label = el('label', 'check');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = state.skillSelected.has(item.id);
      box.disabled = state.busy;
      box.addEventListener('change', () => {
        if (box.checked) state.skillSelected.add(item.id);
        else state.skillSelected.delete(item.id);
        dropConfirm('install-skills', RECONFIRM.skills);
        if (refs.skillBtn) refs.skillBtn.disabled = state.busy || !state.skillSelected.size;
      });
      const st = SKILL_STATUS[item.status] ?? { label: item.status, tone: 'idle' };
      const body = el('div', 'cfg__project-body');
      const titleRow = el('div', 'cfg__project-top');
      // 派发技能包有两个安装位置，各自的状态分别显示
      titleRow.append(text('span', 'cfg__project-name', item.name), chip(st.label, st.tone, item.agents ? 'Antigravity 插件目录里的那一份' : ''));
      if (item.agents) {
        const agentSt = SKILL_STATUS[item.agents.status] ?? { label: item.agents.status, tone: 'idle' };
        titleRow.append(chip(`Codex / ZCode 技能目录：${agentSt.label}`, agentSt.tone, 'Codex 与 ZCode 读取技能的位置里的那一份'));
      }
      body.append(titleRow, text('p', 'cfg__file', item.summary));
      // 派发技能包：偏好文件有没有人读、是不是看板维护的，直接写在包的下面（两个安装位置各查一遍）
      const warn = (message) => {
        const line = text('span', 'cfg__note', message);
        line.dataset.tone = 'blocked';
        body.append(line);
      };
      for (const [pref, status, where] of [
        [item.preferenceFile, item.status, 'Antigravity 插件目录'],
        [item.agentsPreferenceFile, item.agents?.status, 'Codex / ZCode 技能目录'],
      ]) {
        if (!pref) continue;
        if (status !== 'missing' && !pref.used) warn(`${where}里的派发脚本与当前模板不一致（旧版或缺文件），不会读取派发偏好文件和分工路由：勾选下方「覆盖已有自定义文件」重新安装后才生效。`);
        if (pref.exists && !pref.owned) warn(`已有同名文件 ${pref.rel} 不是看板维护的，看板不会覆盖它；派发偏好只保存在看板的设置里。`);
      }
      label.append(box, body);
      row.append(label);
      list.append(row);
    }
    section.append(list);
    // 旧版技能文件不读分工路由：提示重装后才生效
    const planFiles = skills.dispatchPlanFiles ?? (skills.dispatchPlanFile ? [skills.dispatchPlanFile] : []);
    const staleRoots = planFiles.filter((file) => file.exists && !file.used).map((file) => (file.root === 'agents' ? 'Codex / ZCode 技能目录' : 'Antigravity 插件目录')).filter((value, index, all) => all.indexOf(value) === index);
    if (staleRoots.length) {
      section.append(note(`已安装的技能文件是旧版，不会读取分工路由 dispatch-plan.json（${staleRoots.join('、')}）：勾选下方「覆盖已有自定义文件」重新安装后才生效。`, 'blocked'));
    }

    const overwriteLabel = el('label', 'cfg__check cfg__opt');
    const overwriteBox = el('input');
    overwriteBox.type = 'checkbox';
    overwriteBox.checked = state.skillOverwrite;
    overwriteBox.disabled = state.busy;
    overwriteBox.addEventListener('change', () => {
      state.skillOverwrite = overwriteBox.checked;
      dropConfirm('install-skills', RECONFIRM.overwrite);
    });
    overwriteLabel.append(overwriteBox, text('span', '', '覆盖已有自定义文件（覆盖前自动备份为 .bak）'));

    const actions = el('div', 'cfg__actions');
    const installBtn = button('安装 / 更新所选技能包', 'btn--primary', 'check', 'install-skills');
    installBtn.disabled = state.busy || !state.skillSelected.size;
    refs.skillBtn = installBtn;
    installBtn.addEventListener('click', () => {
      state.pending = { action: 'install-skills', items: [...state.skillSelected], overwrite: state.skillOverwrite };
      render();
    });
    const selectMissingBtn = button('全选未安装 / 缺失项', 'btn--ghost', null, 'select-missing-skills');
    selectMissingBtn.addEventListener('click', () => {
      let added = 0;
      for (const item of skills.items ?? []) {
        if (!item.upToDate && !state.skillSelected.has(item.id)) {
          state.skillSelected.add(item.id);
          added += 1;
        }
      }
      const dropped = dropConfirm('install-skills');
      render();
      // 重新渲染后按钮是新的节点：把焦点还回去，键盘操作时位置不丢
      focusAction('select-missing-skills')?.focus({ preventScroll: true });
      announce([added ? `已勾选 ${added} 个未安装 / 缺失项的技能包` : '未安装 / 缺失项的技能包都已勾选', dropped ? RECONFIRM.skills : ''].filter(Boolean).join('；'));
    });
    actions.append(installBtn, selectMissingBtn);
    section.append(overwriteLabel, actions);

    if (state.pending?.action === 'install-skills') {
      const pending = state.pending;
      const selected = (skills.items ?? []).filter((item) => pending.items.includes(item.id));
      const targetFiles = selected.flatMap((item) => [
        ...item.files.map((f) => `${skills.pluginDir}/${f.rel}`),
        // 派发技能包在 Codex / ZCode 技能目录里还有一份
        ...(item.agents?.files ?? []).map((f) => f.path),
        // 派发技能包装到与模板一致时会一并写入派发偏好文件（里面只有模型名）
        ...[item.preferenceFile, item.agentsPreferenceFile].filter((pref) => pref && savedModels()[pref.agent]?.length).map((pref) => pref.path),
      ]);
      // 装技能包时还会把「3. 模型与分工」的分工路由镜像到各安装位置（选过主 Agent 或调配过才会写）
      if (wizardOf()?.primary || Object.keys(savedPlan()).length) {
        for (const file of planFiles) targetFiles.push(file.path);
        // 这次装到 Codex / ZCode 技能目录的派发技能包，装好后也会各带一份
        for (const item of selected) {
          if (item.agents) targetFiles.push(`${item.agents.dir}/${item.id}/scripts/dispatch-plan.json`);
        }
      }
      const modeText = pending.overwrite ? '（覆盖模式：更新前自动留 .bak 备份）' : '（安全模式：仅写入缺失文件，跳过已有自定义文件）';
      const toAgents = selected.some((item) => item.agents);
      section.append(confirmBlock(`将安装 ${pending.items.length} 个技能/规则包${toAgents ? '（Antigravity 插件目录与 Codex / ZCode 技能目录）' : '到 Antigravity 插件目录'}${modeText}：`, targetFiles, () => send({ action: 'install-skills', items: pending.items, overwrite: pending.overwrite }), 'install-skills'));
    }
    return section;
  }

  const githubTokenInfo = () => state.config?.githubToken ?? { saved: false, source: null, envName: null };

  function githubStatus() {
    const info = githubTokenInfo();
    if (info.source === 'env') return { label: '已由环境变量提供', tone: 'running' };
    return info.source === 'config' ? { label: '已设置', tone: 'running' } : { label: '未设置', tone: 'idle' };
  }

  /** 「检查更新的令牌」：仓库是私有时，看板检查 / 下载更新都要带一个有读取权限的 GitHub 令牌。只写看板自己的 config.json，不走确认块；
   *  令牌只进不出（接口只回报有没有、从哪来），保存后立刻用它检查一次更新，结果就显示在这里。 */
  function sectionGithub() {
    const info = githubTokenInfo();
    const section = el('section', 'cfg__sec');
    const badge = githubStatus();
    sectionHead(section, 'download', 'cfg-h-github', '8. 检查更新的令牌', chip(badge.label, badge.tone));
    section.append(text('p', 'cfg__desc', '仓库是私有时，看板的「检查更新」「立即更新」都要带一个有读取权限的 GitHub 令牌。在 GitHub 的 Settings → Developer settings → Personal access tokens 里建一个 Fine-grained token：Repository access 只选 ly9doo/agent-board，Permissions 只给 Contents（Read-only）。'));
    if (info.source === 'env') {
      section.append(note(`当前由环境变量 ${info.envName} 提供令牌，它优先于这里保存的。${info.saved ? '下面保存的令牌现在不生效，可以清除。' : '不需要在这里再填。'}`, 'idle'));
    } else if (info.source === 'config') {
      section.append(note(`已保存一个令牌：只在这台机器的 ${shortPath(state.config.settingsFile)} 里，保存后不再显示。`, 'ok'));
    } else {
      section.append(note('还没有设置：公开仓库不需要；私有仓库不设置的话，检查更新会返回 HTTP 404。', 'idle'));
    }

    const form = el('form', 'cfg__form');
    form.noValidate = true;
    const tokenField = field({ id: 'cfgGithubToken', label: 'GitHub 令牌', value: state.tokenDraft, placeholder: 'github_pat_… 或 ghp_…', help: '粘贴进来即可，首尾的空格会去掉。保存后输入框清空，令牌不会再显示；想换一个就重新粘贴保存。', validate: checkGithubToken });
    tokenField.input.type = 'password';
    // 别让浏览器的自动填充往里塞已保存的网站密码
    tokenField.input.autocomplete = 'new-password';
    tokenField.input.addEventListener('input', () => { state.tokenDraft = tokenField.input.value; });
    const reveal = button('显示', null, null, null);
    reveal.setAttribute('aria-pressed', 'false');
    reveal.addEventListener('click', () => {
      const show = tokenField.input.type === 'password';
      tokenField.input.type = show ? 'text' : 'password';
      setText(reveal, show ? '隐藏' : '显示');
      reveal.setAttribute('aria-pressed', String(show));
    });
    // button() 统一生成 type="button"，需显式触发 submit 才能走同一条校验路径
    const save = button('保存并检查更新', 'btn--primary', 'check', 'set-github-token');
    save.addEventListener('click', () => form.requestSubmit());
    const row = el('div', 'cfg__row');
    row.append(tokenField.wrap, reveal);
    const clear = button('清除已保存的令牌', null, null, 'clear-github-token');
    clear.disabled = state.busy || !info.saved;
    clear.addEventListener('click', () => send({ action: 'clear-github-token' }));
    const actions = el('div', 'cfg__actions');
    actions.append(save, clear);
    form.append(row, actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      state.tokenDraft = tokenField.input.value;
      if (!tokenField.validate()) { tokenField.input.focus(); return; }
      const token = state.tokenDraft.trim();
      state.tokenDraft = '';
      send({ action: 'set-github-token', token }, async (results) => {
        // 保存成功后立刻用新令牌检查一次更新：GitHub 认不认，当场就知道（环境变量里有令牌时它优先，验证的是那一个）
        if (results.some((result) => result.outcome === 'failed')) return;
        const check = await window.AgentBoard.checkUpdate?.();
        if (!check) return;
        if (check.error) results.push({ outcome: 'unverified', message: check.error.replace(/^更新检查失败：/, '') });
        else results.push({ outcome: 'updated', message: check.available ? `令牌可用：发现新版本 v${check.release.version}，可在顶栏点「立即更新」` : `令牌可用：当前已是最新版本 v${check.currentVersion}` });
      });
    });
    section.append(form);
    return section;
  }

  function sectionPreview() {
    const details = el('details', 'cfg__preview');
    if (state.previewOpen) details.open = true;
    details.addEventListener('toggle', () => { state.previewOpen = details.open; });
    const summary = el('summary');
    summary.append(icon('chev'), text('span', '', '预览将写入的约定（标记块内容）'));
    details.append(summary, text('pre', 'cfg__pre', state.config.blockPreview));
    return details;
  }

  function sectionResults() {
    const box = el('section', 'cfg__results');
    box.tabIndex = -1;
    box.setAttribute('aria-label', '操作结果');
    const outcomes = state.results.map((result) => result.outcome);
    const tone = outcomes.includes('failed') ? 'error' : outcomes.some((outcome) => outcome === 'skipped' || outcome === 'unverified') ? 'warn' : 'ok';
    setData(box, 'tone', tone);
    const headline = tone === 'error' ? '未完成' : tone === 'warn' ? '部分完成' : '已完成';
    box.append(text('h3', 'cfg__title', `操作结果 · ${headline}`));
    const list = el('ul');
    for (const result of state.results) {
      const item = el('li');
      setData(item, 'tone', OUTCOME_TONE[result.outcome] ?? '');
      if (result.file) {
        const code = text('code', '', shortPath(result.file));
        code.title = result.file;
        item.append(code, text('span', '', '：'));
      }
      item.append(text('strong', '', OUTCOME[result.outcome] ?? result.outcome));
      if (result.backup) item.append(text('span', '', `（原文件已备份为 ${shortPath(result.backup)}）`));
      if (result.message) item.append(text('span', '', ` · ${result.message}`));
      list.append(item);
    }
    box.append(list);
    return box;
  }

  const summaryOf = (results) => {
    const count = (outcome) => results.filter((result) => result.outcome === outcome).length;
    const parts = [];
    for (const outcome of ['created', 'updated', 'unchanged', 'skipped', 'unverified', 'failed']) if (count(outcome)) parts.push(`${OUTCOME[outcome]} ${count(outcome)} 项`);
    return parts.join('，');
  };

  function pruneSelection() {
    const valid = new Set((state.config?.projects.items ?? []).filter((item) => item.valid).map((item) => item.path));
    state.selected = new Set([...state.selected].filter((item) => valid.has(item)));
    const skillIds = new Set((state.config?.skills?.items ?? []).map((item) => item.id));
    if (!state.skillSelected.size && skillIds.size) {
      for (const item of state.config.skills.items) {
        if (item.status !== 'up-to-date') state.skillSelected.add(item.id);
      }
    } else {
      state.skillSelected = new Set([...state.skillSelected].filter((id) => skillIds.has(id)));
    }
    syncPlanDraft();
  }

  // ---- 功能区块 tab ------------------------------------------------------------
  /** tab 下的状态行：与各区块标题上的徽章是同一份文字和颜色，不点进去也能看到哪一步还差什么。 */
  function scanStatus() {
    const wizard = wizardOf();
    const installed = wizard.agents.filter((agent) => agent.installed).length;
    return { label: `已安装 ${installed}/${wizard.agents.length}`, tone: installed ? 'completed' : 'idle' };
  }

  function primaryStatus() {
    const primary = wizardOf().primary;
    const saved = primary ? AGENT_META[primary]?.name ?? primary : '';
    return saved ? { label: `当前：${saved}`, tone: 'running' } : { label: '尚未选择', tone: 'blocked' };
  }

  function planStatus() {
    const customized = wizardOf().plan.dispatch.filter((row) => row.customized).length;
    return customized
      ? { label: `已自定义分工（${customized} 项）`, tone: 'completed' }
      : { label: '使用默认推荐', tone: 'idle' };
  }

  function agentsStatus() {
    const agents = Object.values(state.config.agents ?? {});
    const done = agents.filter((agent) => agent?.state === 'managed' && agent.upToDate).length;
    return { label: `已接入 ${done}/${agents.length}`, tone: done === agents.length ? 'running' : done ? 'completed' : 'idle' };
  }

  function skillsStatus() {
    const deps = state.config.skills?.dependencies ?? {};
    const ready = [deps.codexCli?.ready, deps.zcodeCli?.ready, deps.nodeBin?.ready].filter(Boolean).length;
    return { label: `命令行依赖 ${ready}/3 就绪`, tone: ready === 3 ? 'running' : 'completed' };
  }

  function projectsStatus() {
    const projects = state.config.projects;
    if (projects.setting.error) return { label: '读不到 ZCode 设置', tone: 'blocked' };
    const count = projects.items.filter((item) => item.valid).length;
    return { label: count ? `可选项目 ${count} 个` : '暂无可选项目', tone: 'idle' };
  }

  /** 一个功能区块一个 tab，顺序仍是 1 → 7（第 8 个与接入流程无关，是看板自己检查更新用的）；status 对应区块标题上的徽章；
   *  focus：从别处直接打开到这个区块时，焦点落在哪个元素上。 */
  const TABS = [
    { id: 'scan', icon: 'users', label: '1. 环境扫描', render: sectionScan, status: scanStatus },
    { id: 'primary', icon: 'cpu', label: '2. 选择主 Agent', render: sectionPrimary, status: primaryStatus },
    { id: 'plan', icon: 'gauge', label: '3. 模型与分工', render: sectionPlan, status: planStatus },
    { id: 'memory', icon: 'book', label: '4. 建立共享记忆', render: sectionMemory, status: () => memoryStatus(state.config.memory) },
    { id: 'agents', icon: 'shield', label: '5. Agent 接入', render: sectionAgents, status: agentsStatus },
    { id: 'skills', icon: 'layers', label: '6. 安装技能包', optional: true, render: sectionSkills, status: skillsStatus },
    { id: 'projects', icon: 'folder', label: '7. 按项目接入', optional: true, render: sectionProjects, status: projectsStatus },
    { id: 'github', icon: 'download', label: '8. 检查更新的令牌', optional: true, render: sectionGithub, status: githubStatus, focus: '#cfgGithubToken' },
  ];

  /** 宽屏 tab 竖排在左，窄屏排在上方：与样式表里的断点一致。 */
  const wideTabs = () => window.matchMedia('(min-width: 760px)').matches;

  function tabNode(tab) {
    const node = el('button', 'cfg__tab');
    node.type = 'button';
    node.id = `cfg-tab-${tab.id}`;
    node.setAttribute('role', 'tab');
    node.setAttribute('aria-controls', `cfg-panel-${tab.id}`);
    node.setAttribute('aria-selected', String(tab.id === state.tab));
    // 只有一处落点：Tab 键进 tab 列表后直接进当前区块，方向键在区块间移动
    node.tabIndex = tab.id === state.tab ? 0 : -1;
    node.disabled = state.busy;
    node.addEventListener('click', () => selectTab(tab.id));
    const label = text('span', 'cfg__tab-label', tab.label);
    if (tab.optional) label.append(text('span', 'cfg__tab-opt', '（可选）'));
    node.append(icon(tab.icon), label);
    const status = state.config ? tab.status?.() : null;
    if (status) {
      const line = text('span', 'cfg__tab-status', status.label);
      setData(line, 'tone', status.tone);
      node.append(line);
    }
    return node;
  }

  /** 切换区块：只换右侧内容，草稿都在 state 里不受影响；焦点跟到新选中的 tab 上。 */
  function selectTab(id) {
    if (state.busy || id === state.tab || !TABS.some((tab) => tab.id === id)) return;
    state.tab = id;
    state.focusTab = true;
    render();
  }

  /** 方向键 / Home / End 在 tab 之间移动并直接选中（焦点跟过去）：上下、左右都响应，竖排横排都适用。 */
  function onTabKey(event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = TABS.findIndex((tab) => tab.id === state.tab);
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : step ? (index + step + TABS.length) % TABS.length : -1;
    if (target < 0) return;
    event.preventDefault();
    selectTab(TABS[target].id);
  }

  // ---- 渲染与数据 ------------------------------------------------------------
  function render() {
    // 滚动位置按区块各记各的：切回来还在上次看到的地方，同一区块内重新渲染不跳动
    if (refs.panel) state.tabScroll[refs.panel.dataset.tab] = refs.panel.scrollTop;
    // tab 上原本有焦点时（键盘切换等），重新渲染后焦点还落在当前 tab 上
    const focusTab = state.focusTab || Boolean(refs.tabs?.contains(document.activeElement));
    state.focusTab = false;
    refs.projWrite = null;
    refs.projCount = null;
    refs.skillBtn = null;
    refs.primarySave = null;
    refs.primaryStatus = null;
    refs.visibilitySave = null;
    refs.visibilityStatus = null;
    const current = TABS.find((tab) => tab.id === state.tab) ?? TABS[0];
    state.tab = current.id;

    const list = el('div', 'cfg__tabs');
    list.id = 'cfgTabs';
    list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', '记忆配置的功能区块');
    list.setAttribute('aria-orientation', wideTabs() ? 'vertical' : 'horizontal');
    list.addEventListener('keydown', onTabKey);
    for (const tab of TABS) list.append(tabNode(tab));

    const panel = el('div', 'cfg__panel');
    panel.id = `cfg-panel-${current.id}`;
    panel.dataset.tab = current.id;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `cfg-tab-${current.id}`);
    panel.tabIndex = 0;
    if (state.loadError) panel.append(note(state.loadError, 'error'));
    else if (!state.config) panel.append(text('p', 'cfg__status', '正在检测…'));
    else panel.append(current.render());
    // 结果留在发起操作的区块里（send() 渲染前会切回那个 tab）
    if (state.results && state.resultsTab === current.id) panel.append(sectionResults());

    refs.body.replaceChildren(list, panel);
    refs.tabs = list;
    refs.panel = panel;
    refs.body.setAttribute('aria-busy', state.busy ? 'true' : 'false');
    panel.scrollTop = state.tabScroll[current.id] ?? 0;
    if (focusTab) list.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true });
    // 从别处（顶栏提示条的「设置令牌」）过来时直接落到目标元素上；它还没渲染出来就留着，下一次渲染再落
    if (state.focusTarget) {
      const target = panel.querySelector(state.focusTarget);
      if (target) { state.focusTarget = null; target.focus(); }
    }
    refs.reload.disabled = state.busy;
  }

  async function load() {
    const params = new URLSearchParams();
    for (const item of state.manual) params.append('project', item);
    const response = await fetch(`/api/memory-config${state.manual.length ? `?${params}` : ''}`, { cache: 'no-store', headers: { Accept: 'application/json' } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
    state.config = data;
    state.nonce = data.nonce;
    const manualItems = new Set((data.projects?.items ?? []).filter((item) => item.source === 'manual').map((item) => item.path));
    state.manual = state.manual.filter((item) => manualItems.has(item));
  }

  async function refresh() {
    state.loadError = null;
    if (!state.config) render();
    try {
      await load();
    } catch (error) {
      state.loadError = `检测失败：${error.message}`;
    }
    pruneSelection();
    // 检测结果可能变了：依赖选项的确认块一并作废，要写入重新点一次
    const dropped = Boolean(state.pending && EDITABLE_CONFIRM.has(state.pending.kind ?? state.pending.action));
    if (dropped) state.pending = null;
    render();
    if (dropped) announce('重新检测完成；选项可能有变，确认块已撤销，请重新点一次要做的操作');
  }

  /** 发起一次写入。after：请求成功、重新检测之后接着做的事（保存 GitHub 令牌后立刻验证一次），可以直接往 results 里追加结果。 */
  async function send(payload, after) {
    state.busy = true;
    state.pending = null;
    state.results = null;
    state.resultsTab = state.tab;
    render();
    try {
      const response = await fetch('/api/memory-config/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ nonce: state.nonce, ...payload }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      // 失败时保留草稿，方便修改后重试
      if (payload.action === 'set-memory-dir') state.dirDraft = '';
      if (payload.action === 'set-primary-agent') state.primaryDraft = null;
      if (payload.action === 'set-hidden-agents') state.shownDraft = null;
      if (payload.action === 'set-hidden-panels') state.memoryShownDraft = null;
      if (payload.action === 'set-dispatch-plan') state.planDraft = null;
      state.results = data.results ?? [];
      try {
        await load();
      } catch (error) {
        state.loadError = `重新检测失败：${error.message}`;
      }
      pruneSelection();
      if (after) await after(state.results);
    } catch (error) {
      state.results = [{ outcome: 'failed', message: error.message }];
    } finally {
      state.busy = false;
      // 结果块跟着发起操作的区块走：请求期间关掉过弹窗、或停在别的区块时，这里切回去再渲染
      state.tab = state.resultsTab;
      render();
      refs.body.querySelector('.cfg__results')?.focus();
      announce(`操作结果：${summaryOf(state.results)}`);
    }
  }

  // ---- 弹窗开关 --------------------------------------------------------------
  /** 打开弹窗；tab 给了合法的区块 id 时直接落到那个区块（例如检查更新缺令牌 → 「检查更新的令牌」），焦点跟着落到它的输入框上。 */
  function open(tab) {
    if (!refs.dialog) return;
    // 顶栏按钮直接把它当 click 监听器用，传进来的是事件对象：不是区块 id 就按原样打开
    const target = TABS.find((item) => item.id === tab) ?? null;
    if (target) {
      state.tab = target.id;
      state.resultsTab = target.id;
      state.focusTarget = target.focus ?? null;
    }
    if (refs.dialog.open) {
      if (target && !state.busy) render();
    } else {
      refs.dialog.showModal();
      document.documentElement.classList.add('modal-open');
      refs.title.focus();
      refresh();
    }
  }

  function init() {
    const tools = window.AgentBoard?.ui;
    if (!tools) return;
    ({ el, icon, setText, setData, shortPath, announce, home } = tools);
    // 给 app.js 用：顶栏提示条上的「设置令牌」直接打开到「检查更新的令牌」
    if (window.AgentBoard) window.AgentBoard.configPanel = { open };
    refs.dialog = document.getElementById('configModal');
    refs.body = document.getElementById('configBody');
    refs.title = document.getElementById('configTitle');
    refs.reload = document.getElementById('configReload');
    refs.trigger = document.getElementById('configBtn');
    if (!refs.dialog || !refs.body) return;

    refs.trigger.addEventListener('click', open);
    document.getElementById('configClose').addEventListener('click', () => refs.dialog.close());
    document.getElementById('configDone').addEventListener('click', () => refs.dialog.close());
    refs.reload.addEventListener('click', () => { if (!state.busy) refresh(); });
    // 窗口跨过断点时 tab 从竖排变横排（或反过来）：只同步方向语义，布局交给样式表
    window.addEventListener('resize', () => {
      if (refs.tabs) refs.tabs.setAttribute('aria-orientation', wideTabs() ? 'vertical' : 'horizontal');
    });
    // Esc 触发 close 事件；写入进行中也不打断请求，结果保留到下次打开
    refs.dialog.addEventListener('close', () => {
      document.documentElement.classList.remove('modal-open');
      state.pending = null;
      state.focusTarget = null;
      refs.trigger.focus();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
