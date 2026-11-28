/*
 * 「记忆配置」弹窗：检测三端是否接入共享记忆，并在白名单路径内一键写入约定。
 * - 写入前在弹窗内二次确认（不使用原生 confirm），结果在弹窗内即时反馈；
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
    write: { label: '写入约定', hint: '文件不存在：将新建文件并写入共享记忆约定。' },
    adopt: { label: '追加托管块', hint: '文件里已有手工写的约定：原文全部保留，只在末尾追加托管块。' },
    update: { label: '更新托管块', hint: '记忆目录有变化：只替换托管块内的内容，其余保留。' },
  };
  const OUTCOME = { created: '已新建', updated: '已更新', unchanged: '无需改动', skipped: '已跳过', failed: '未写入' };
  const OUTCOME_TONE = { created: 'ok', updated: 'ok', unchanged: '', skipped: 'warn', failed: 'error' };
  const SOURCE = { recentProjects: '最近项目', session: '最近会话', tasks: '任务索引', manual: '手动添加' };
  const FILE_NAMES = { agents: 'AGENTS.md', claude: 'CLAUDE.md' };
  const AGENT_META = {
    antigravity: { mark: 'A', name: 'Antigravity' },
    codex: { mark: 'C', name: 'Codex' },
    zcode: { mark: 'Z', name: 'ZCode（智谱）' },
  };
  const MAX_PROJECTS = 20;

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
    queueMicrotask(() => ok.focus());
    return box;
  }

  const focusAction = (act) => refs.body.querySelector(`[data-act="${act}"]`);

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

  function sectionMemory() {
    const config = state.config;
    const memory = config.memory;
    const section = el('section', 'cfg__sec');
    section.setAttribute('aria-labelledby', 'cfg-h-memory');
    const title = titled('h3', 'cfg__title', 'book', '共享记忆目录');
    title.id = 'cfg-h-memory';
    const current = el('div', 'cfg__current');
    const dir = text('code', '', config.memoryDir);
    dir.title = config.memoryDir;
    const status = memoryStatus(memory);
    current.append(text('span', 'cfg__caption', '当前目录'), dir, chip(config.isDefault ? '默认目录' : '自定义目录', config.isDefault ? 'idle' : 'completed'), chip(status.label, status.tone, status.title));
    section.append(title, current);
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
    dirField.input.addEventListener('input', () => { state.dirDraft = dirField.input.value; });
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
      section.append(confirmBlock(`将把共享记忆目录切换为 ${shortPath(expandHome(next))}。切换后三端已写入的托管块会显示「需更新」，可逐个更新以指向新目录；新旧目录里的文件都不会被改动。`, [expandHome(next)], () => send({ action: 'set-memory-dir', dir: next }), 'set-dir'));
    }
    return section;
  }

  function sectionAgents() {
    const section = el('section', 'cfg__sec');
    section.setAttribute('aria-labelledby', 'cfg-h-agents');
    const title = titled('h3', 'cfg__title', 'shield', '三端接入状态');
    title.id = 'cfg-h-agents';
    const grid = el('div', 'cfg__agents');
    for (const kind of Object.keys(AGENT_META)) grid.append(agentCard(kind));
    section.append(title, grid);
    return section;
  }

  function agentCard(kind) {
    const targets = state.config.targets;
    const meta = AGENT_META[kind];
    const card = el('article', 'cfg__card');
    card.dataset.agent = kind;
    const head = el('div', 'cfg__card-head');
    const mark = text('span', 'agent-mark', meta.mark);
    mark.dataset.agent = kind;
    mark.setAttribute('aria-hidden', 'true');
    head.append(mark, text('h4', '', meta.name));

    /** 全局指令文件的检测行与操作按钮（Antigravity 的 GEMINI.md、Codex 的 AGENTS.md）。 */
    const showTarget = (info, target, act) => {
      // 记忆目录切换后托管块会过期：与项目列表的文件标签保持一致，显示「需更新」
      const stale = info.state === 'managed' && info.action === 'update';
      head.append(chip(stale ? '需更新' : FILE_STATE[info.state].label, stale ? 'blocked' : FILE_STATE[info.state].tone));
      card.append(fileLine('file', info.path, '指令文件'));
      if (info.state === 'managed' && info.upToDate) card.append(note(`托管块与当前模板一致${info.mtimeMs ? `，最近修改 ${fullTimeOf(info.mtimeMs)}` : ''}。`, 'ok'));
      else if (info.note) card.append(note(info.note, 'error'));
      else if (ACTION[info.action]) card.append(note(hintFor(info)));
      if (info.action) {
        const actions = el('div', 'cfg__actions');
        const write = button(ACTION[info.action].label, '', 'pen', act);
        write.addEventListener('click', () => {
          state.pending = { kind: 'global', target, file: info.path, action: info.action, exists: info.exists };
          render();
        });
        actions.append(write);
        card.append(actions);
      }
    };

    if (kind === 'zcode') {
      const global = targets.zcode.global;
      head.append(chip(global.hasConvention ? '全局约定已包含' : global.exists ? '全局约定未包含' : '无全局约定', global.hasConvention ? 'completed' : 'idle', 'ZCode 的全局指令文件只做检测，不改动'));
      card.append(head, fileLine('file', global.path, '全局指令（只读检测）'));
      card.append(note('ZCode 按项目接入：在下方勾选项目，写入其根目录的 AGENTS.md（可选 CLAUDE.md）。'));
      return card;
    }

    card.append(head);
    if (kind === 'antigravity') {
      const { plugin, gemini } = targets.antigravity;
      if (plugin.enabled) {
        head.append(chip('已通过插件启用', 'running', '插件规则已包含共享记忆约定，无需重复写入'));
        card.append(fileLine('layers', plugin.path, '插件规则'));
        if (gemini.exists || gemini.action) showTarget(gemini, 'antigravity', 'write-antigravity');
        else card.append(note('GEMINI.md 不存在；插件已生效，无需重复写入。', 'ok'));
      } else {
        head.append(chip(plugin.exists ? '插件规则未包含约定' : '未安装插件', 'idle'));
        showTarget(gemini, 'antigravity', 'write-antigravity');
      }
    } else {
      showTarget(targets.codex, 'codex', 'write-codex');
    }

    const pending = state.pending;
    if (pending?.kind === 'global' && pending.target === kind) {
      const hint = hintFor(pending);
        card.append(confirmBlock(`将写入 ${shortPath(pending.file)}。${hint}只改动 <!-- ai-memory:start --> 与 <!-- ai-memory:end --> 之间的内容，首次修改前备份为 .bak。`, [pending.file], () => send({ action: 'write-global', target: pending.target }), `write-${kind}`));
    }
    return card;
  }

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
    const title = titled('h3', 'cfg__title', 'layers', 'ZCode 项目接入');
    title.id = 'cfg-h-projects';
    const lead = projects.setting.exists
      ? `最近项目来自 ${shortPath(projects.setting.path)} 与任务索引；勾选后写入约定，也可在下方手动添加。`
      : '未找到 ZCode 的设置文件，可在下方手动添加项目路径。';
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
    claude.addEventListener('change', () => { state.withClaude = claude.checked; });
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
    head.append(titled('h3', 'cfg__title', 'folder', '4. 自动安装跨工具技能包'));
    if (skills) {
      const deps = skills.dependencies ?? {};
      const readyCount = [deps.codexCli?.ready, deps.zcodeCli?.ready, deps.nodeBin?.ready].filter(Boolean).length;
      head.append(chip(`CLI 依赖 ${readyCount}/3 就绪`, readyCount === 3 ? 'running' : 'completed'));
    }
    section.append(head);
    if (!skills) {
      section.append(note('未检测到技能安装模块状态。', 'idle'));
      return section;
    }

    section.append(
      text('p', 'cfg__desc', '一键将共享记忆规则、同步技能与 Codex / ZCode 直派技能安装到 Antigravity 插件目录，换机或重装时无需手动配置。'),
      fileLine('folder', skills.pluginDir, '插件目录：'),
    );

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
        if (refs.skillBtn) refs.skillBtn.disabled = state.busy || !state.skillSelected.size;
      });
      const st = SKILL_STATUS[item.status] ?? { label: item.status, tone: 'idle' };
      const body = el('div', 'cfg__project-body');
      const titleRow = el('div', 'cfg__project-top');
      titleRow.append(text('span', 'cfg__project-name', item.name), chip(st.label, st.tone));
      body.append(titleRow, text('p', 'cfg__file', item.summary));
      label.append(box, body);
      row.append(label);
      list.append(row);
    }
    section.append(list);

    const overwriteLabel = el('label', 'check cfg__opt');
    const overwriteBox = el('input');
    overwriteBox.type = 'checkbox';
    overwriteBox.checked = state.skillOverwrite;
    overwriteBox.disabled = state.busy;
    overwriteBox.addEventListener('change', () => { state.skillOverwrite = overwriteBox.checked; });
    overwriteLabel.append(overwriteBox, text('span', '', '覆盖已有自定义文件（覆盖前自动备份为 .bak）'));

    const actions = el('div', 'cfg__actions');
    const installBtn = button('安装 / 更新所选技能包', 'btn--primary', 'check', 'install-skills');
    installBtn.disabled = state.busy || !state.skillSelected.size;
    refs.skillBtn = installBtn;
    installBtn.addEventListener('click', () => {
      state.pending = { action: 'install-skills', items: [...state.skillSelected], overwrite: state.skillOverwrite };
      render();
    });
    const selectMissingBtn = button('全选未安装 / 缺失项', 'btn--ghost', null);
    selectMissingBtn.addEventListener('click', () => {
      for (const item of skills.items ?? []) {
        if (item.status !== 'up-to-date') state.skillSelected.add(item.id);
      }
      render();
    });
    actions.append(installBtn, selectMissingBtn);
    section.append(overwriteLabel, actions);

    if (state.pending?.action === 'install-skills') {
      const pending = state.pending;
      const targetFiles = (skills.items ?? [])
        .filter((item) => pending.items.includes(item.id))
        .flatMap((item) => item.files.map((f) => `${skills.pluginDir}/${f.rel}`));
      const modeText = pending.overwrite ? '（覆盖模式：更新前自动留 .bak 备份）' : '（安全模式：仅写入缺失文件，跳过已有自定义文件）';
      section.append(confirmBlock(`将安装 ${pending.items.length} 个技能/规则包到 Antigravity 插件目录${modeText}：`, targetFiles, () => send({ action: 'install-skills', items: pending.items, overwrite: pending.overwrite }), 'install-skills'));
    }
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
    const tone = outcomes.includes('failed') ? 'error' : outcomes.includes('skipped') ? 'warn' : 'ok';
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
    for (const outcome of ['created', 'updated', 'unchanged', 'skipped', 'failed']) if (count(outcome)) parts.push(`${OUTCOME[outcome]} ${count(outcome)} 项`);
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
  }

  // ---- 渲染与数据 ------------------------------------------------------------
  function render() {
    const top = refs.body.scrollTop;
    refs.projWrite = null;
    refs.projCount = null;
    refs.skillBtn = null;
    const fragment = document.createDocumentFragment();
    if (state.loadError) {
      fragment.append(note(state.loadError, 'error'));
    } else if (!state.config) {
      fragment.append(text('p', 'cfg__status', '正在检测…'));
    } else {
      fragment.append(sectionMemory(), sectionAgents(), sectionProjects(), sectionSkills(), sectionPreview());
    }
    if (state.results) fragment.append(sectionResults());
    refs.body.replaceChildren(fragment);
    refs.body.setAttribute('aria-busy', state.busy ? 'true' : 'false');
    refs.body.scrollTop = top;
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
    render();
  }

  async function send(payload) {
    state.busy = true;
    state.pending = null;
    state.results = null;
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
      state.results = data.results ?? [];
      try {
        await load();
      } catch (error) {
        state.loadError = `重新检测失败：${error.message}`;
      }
      pruneSelection();
    } catch (error) {
      state.results = [{ outcome: 'failed', message: error.message }];
    } finally {
      state.busy = false;
      render();
      refs.body.querySelector('.cfg__results')?.focus();
      announce(`操作结果：${summaryOf(state.results)}`);
    }
  }

  // ---- 弹窗开关 --------------------------------------------------------------
  function open() {
    if (!refs.dialog || refs.dialog.open) return;
    refs.dialog.showModal();
    document.documentElement.classList.add('modal-open');
    refs.title.focus();
    refresh();
  }

  function init() {
    const tools = window.AgentBoard?.ui;
    if (!tools) return;
    ({ el, icon, setText, setData, shortPath, announce, home } = tools);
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
    // Esc 触发 close 事件；写入进行中也不打断请求，结果保留到下次打开
    refs.dialog.addEventListener('close', () => {
      document.documentElement.classList.remove('modal-open');
      state.pending = null;
      refs.trigger.focus();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
