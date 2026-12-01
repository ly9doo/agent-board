/**
 * 新机器向导（服务端）：这台机器装了哪些 Agent、推荐谁当主 Agent、各端有哪些模型可用、怎么分工。
 *
 * 数据来源全部是只读的元数据：
 *  - 存在性检查：配置目录、桌面应用包、命令行入口（PATH 与应用包内置位置）是否存在。不执行任何命令。
 *  - 会话日志里的模型元数据：看板自己的用量登记簿（usage.mjs：今天的调用与速度），以及近 7 天 Codex / Antigravity
 *    会话日志里的模型名、推理强度、时间戳（只认记录开头的类型与这几个字段，指令正文、对话内容不解析、不保留）。
 *  - ZCode 任务索引里按模型分组的历史计数（只读 sqlite 查询）。
 *  - 各端自带的模型目录（model-catalog.mjs）：Codex 客户端缓存的清单、ZCode 与 Antigravity 应用包内置的清单，只取模型名一类的字段。
 * 不读取任何模型 / 凭据配置。「近期用过的模型」来自日志与任务索引，「目录里有的模型」来自应用自带的清单，两者按 Agent 合并；
 * 目录里有不等于账号一定能用。用户可以按 Agent 勾选模型并保存为「派发偏好」（由 memory-config.mjs 保存）：
 * 这里的分工建议优先按偏好给模型，没有偏好时按固定规则给出启发式建议。每一条都写明依据，由用户最终决定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliLookupHelp, createLocator } from './locate.mjs';
import { createModelCatalog } from './model-catalog.mjs';
import { AGENT_CAPABILITIES, AGENT_KEYS, AGENT_LABELS } from './agent-registry.mjs';

/** Agent 的集合与标签取自注册表（agent-registry.mjs）：Antigravity / Codex / ZCode / Gemini 四端完全同级。 */
const AGENT_LABEL = AGENT_LABELS;
/** 主 Agent 当派发方时的入口叫法：技能包（Antigravity 插件目录 / 用户级技能目录）或本地 MCP 工具（Gemini）。 */
const ENTRY_LABEL = Object.freeze({ plugin: '派发技能包', skills: '派发技能包', mcp: '本地 MCP 工具' });
/** 分工配置在每一端怎么生效（页面上按端如实说明）。 */
const DISPATCH_EFFECT = Object.freeze({
  antigravity: '由主 Agent 亲自执行；模型需在 Antigravity 界面切换，看板无法代切',
  codex: '派发脚本将通过 -m <模型>（选了推理强度则追加 -c model_reasoning_effort=<档位>）执行；未指定则沿用 Codex 默认配置',
  zcode: '派发脚本会按这里的模型与推理强度给被派发的 ZCode 会话指定（走 ZCode 自带的应用协议）；协议不可用或这个模型在 ZCode 里不可选时，沿用 ZCode 自己的默认模型',
  gemini: '派发设计上走 Gemini.app 内置 agy 的 ACP 协议建原生会话（只用假协议验证过，真实环境未验收）；但看板当前没有可信的 Gemini 桌面侧会话列表，client-required 把任务派给 Gemini 会在发送前阻断、任务不发出（把这一步改由主 Agent 自己执行，或切换给 Codex / ZCode）；未指定模型则用 Gemini 的默认模型',
});
/** 「模型与分工」里可调配的三个任务（与 memory-config.mjs 的 DISPATCH_TASK_KEYS 一致）；orchestrate 固定给主 Agent，但模型与推理强度可选。 */
/** 第 1 步（理解需求与统筹）由主 Agent 自己做：各端怎么生效（看板都无法代切模型，这里选的写进分工路由供它参考）。 */
const ORCHESTRATE_EFFECT = Object.freeze({
  antigravity: '由主 Agent 自己做；模型要在 Antigravity 的界面里切换，看板无法代切，这里选的模型与推理强度会写进分工路由供它参考',
  codex: '由主 Agent 自己做；Codex 的模型要在它自己的界面里选（新开会话时按这里的选择来），看板无法代切，这里选的会写进分工路由',
  zcode: '由主 Agent 自己做；ZCode 的模型由它自己的默认设置决定，看板无法代切，这里选的会写进分工路由供它参考',
  gemini: '由主 Agent 自己做；Gemini 的模型要在它自己的界面里选，看板无法代切，这里选的会写进分工路由供它参考',
});
const TASK_KEYS = Object.freeze(['implement', 'debug', 'review']);
/** 分工配置的全部键（与 memory-config.mjs 一致）：TASK_KEYS 是可换执行 Agent 的三个任务，orchestrate 另算。 */
const DISPATCH_PLAN_KEYS = Object.freeze(['orchestrate', ...TASK_KEYS]);
const TASK_LABEL = Object.freeze({ implement: '实现类任务', debug: '查问题解决 bug', review: '评审' });
const TASK_STEP = Object.freeze({
  implement: '实现类任务：写代码、跑测试、批量修改',
  debug: '查问题 · 解决 bug：复现、定位根因、修复、回归验证',
  review: '只读排查 · 代码评审',
});
/**
 * 派发技能包（每个目标一个包）。三端都能当派发方：目标 = 除自己以外命令行可用的端（Antigravity 没有命令行，只能当派发方）。
 * 派发技能各端从自己读取技能的位置装：Antigravity 读插件目录，Codex 与 ZCode 读用户级技能目录（见 skills-installer.mjs）。
 */
const DISPATCH_PACKAGE = Object.freeze({ codex: 'delegate-to-codex', zcode: 'delegate-to-zcode' });
const DISPATCH_HOME_LABEL = Object.freeze({
  antigravity: 'Antigravity 插件目录',
  codex: 'Codex / ZCode 技能目录（~/.agents/skills）',
  zcode: 'Codex / ZCode 技能目录（~/.agents/skills）',
  gemini: 'Gemini 的本地 MCP 注册（未验证：Gemini 桌面端能否注册本地 MCP 没有可靠依据，看板不读也不改它的配置；见「5. Agent 接入」里 Gemini 卡片的说明）',
});
/**
 * Gemini 当主 Agent 时的派发入口：Agent Board 的本地 stdio MCP 服务（agent-board-mcp.mjs）。这里只给出「可审阅的启动方式」，
 * 页面原样展示给用户；看板不替任何客户端写 MCP 配置。
 * 注册状态如实标「未验证」：公开文档里 Gemini 的自定义 MCP 连接目前只在 Web / 手机端添加 URL，没有列 macOS 桌面端本地 stdio 的入口；
 * Gemini.app 内置 agy 的 `agy mcp add` 管理的是 Antigravity CLI 的配置（~/.gemini/antigravity-cli），不能据此宣称已注册到 Gemini 桌面。
 */
const MCP_NAME = 'agent-board';
/** 与 agent-board-mcp.mjs 的 TOOL_NAMES 一致（测试里核对）；不从那个模块导入：它是带启动逻辑的可执行入口。 */
const MCP_TOOLS = Object.freeze(['dispatch_agent', 'get_dispatch_status', 'get_dispatch_result']);
const MCP_FILE = fileURLToPath(new URL('./agent-board-mcp.mjs', import.meta.url));
const MCP_REGISTRATION = Object.freeze({
  geminiDesktop: 'unverified',
  agyMcp: 'antigravity-cli',
  detail: 'Gemini 桌面端（macOS）能否注册本地 stdio MCP 没有可靠依据：公开文档里的自定义 MCP 连接目前只在 Web / 手机端添加 URL；Gemini.app 内置 agy 的 agy mcp add 管理的是 Antigravity CLI 的配置（~/.gemini/antigravity-cli），不能据此宣称已注册到 Gemini 桌面。看板不读、不改 Gemini 的任何配置',
  quota: 'Gemini.app 内置的 agy 跑了任务，不等于任务用的是 Gemini 桌面端的额度：归属未验证',
});
/** 技能包的这两种状态算可用：与模板一致，或用户改过但文件齐全。 */
const PACKAGE_USABLE = new Set(['up-to-date', 'custom']);
const CLI_SOURCE_LABEL = Object.freeze({ env: '环境变量指定的位置', bundle: '应用包内置', path: 'PATH 上的命令', installed: '常见安装位置', home: '用户目录' });
const HIGH_EFFORT = /^(high|xhigh|max|hard|deep)/i;
const LOW_EFFORT = /^(low|minimal|none|fast|instant)/i;
const REASONING_NAME = /reason|think|r1(?![0-9])/i;
/** 速度至少要有这么多次计时样本才拿来比较。 */
const MIN_SPEED_SAMPLES = 3;
/** 模型历史的回看天数：登记簿只统计今天，更早的从近几天的会话日志里补。 */
const HISTORY_DAYS = 7;
/** 历史扫描的上限：文件个数、单个文件读取量（从尾部读）、总读取量。超出的不读，所以次数是下限。 */
const HISTORY_FILE_CAP = 150;
const HISTORY_FILE_BYTES = 8 << 20;
const HISTORY_TOTAL_BYTES = 96 << 20;
const HISTORY_TTL_MS = 30_000;
const CODEX_ROLLOUT_RE = /^rollout-.*\.jsonl$/i;
/** Codex 每轮开始时写一条 turn_context，行首键的顺序固定；模型名、推理强度在其后的负载里（同一行还带着整段指令正文，不解析它）。 */
const CODEX_TURN_HEAD = /^\{"timestamp":"([^"]{1,40})","ordinal":\d+,"type":"turn_context","payload":\{/;
const MODEL_KEY_RE = /"model":"([^"\\]{1,80})"/;
const EFFORT_KEY_RE = /"effort":"([a-z]{1,24})"/;
/** Antigravity 规划回复一行一条，键的顺序是 type、status、created_at、model；对不上就当没有历史，不影响其它部分。 */
const AG_MODEL_RE = /"type":"PLANNER_RESPONSE","status":"[A-Z_]+","created_at":("[^"]{1,40}"|[0-9]{10,13}),"model":"([^"\\]{1,80})"/g;
/** Antigravity 的模型名末尾带档位：gemini-x-high、gemini-x-medium。 */
const AG_EFFORT_RE = /-(xhigh|high|medium|low|minimal|none)$/i;

const pad2 = (value) => String(value).padStart(2, '0');

const isFile = (target) => {
  try { return fs.statSync(target).isFile(); } catch { return false; }
};
const isDir = (target) => {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
};
const hasEntries = (dir) => {
  try { return fs.readdirSync(dir).length > 0; } catch { return false; }
};
/** 目录下（最多三层）是否有会话文件：只看文件名，不读内容。 */
function hasRollout(dir, depth = 0) {
  if (depth > 3 || !isDir(dir)) return false;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries.slice(0, 200)) {
    if (entry.isDirectory() ? hasRollout(path.join(dir, entry.name), depth + 1) : entry.isFile() && /\.jsonl$/i.test(entry.name)) return true;
  }
  return false;
}
const round = (value) => (Number.isFinite(value) ? Math.round(value * 10) / 10 : null);

/** 任务索引里的模型名有三种写法：glm-5.4、「提供方标签/模型」、「模型$界面状态」。统一成模型名 + 提供方标签。 */
function parseIndexModel(row) {
  let raw = String(row.model ?? '').trim();
  const stateAt = raw.indexOf('$');
  if (stateAt > 0) raw = raw.slice(0, stateAt);
  const slash = raw.lastIndexOf('/');
  const id = (slash >= 0 ? raw.slice(slash + 1) : raw).trim().slice(0, 80);
  if (!id) return null;
  const provider = (slash >= 0 ? raw.slice(0, slash).trim() : String(row.provider ?? '').trim()).slice(0, 64);
  return { id, provider: provider || null };
}

/** 「用得多不多」的依据：调用次数（登记簿 / 会话日志）与任务索引的任务数口径不同，取大的。 */
const usedOf = (model) => Math.max(model.calls, model.tasks ?? 0);
const usedText = (model) => (model.calls > 0
  ? (model.days === HISTORY_DAYS ? `近 ${HISTORY_DAYS} 天用过约 ${model.calls} 次` : `今天用过 ${model.calls} 次`)
  : model.tasks != null ? `任务索引里有 ${model.tasks} 个任务用的是它` : '');

/** 模型的「适合复杂任务」程度：日志里的推理强度最可信，模型名只是弱信号，最后看用得多不多。 */
function depthScore(model) {
  let score = 0;
  const reasons = [];
  if (HIGH_EFFORT.test(model.effort ?? '')) {
    score += 4;
    reasons.push(model.effortFrom === 'name' ? `模型名标了 ${model.effort} 档` : `日志里的推理强度是 ${model.effort}`);
  }
  if (LOW_EFFORT.test(model.effort ?? '')) score -= 4;
  if (REASONING_NAME.test(model.id ?? '')) {
    score += 1;
    reasons.push('模型名带 reasoning / thinking / r1 字样');
  }
  if (usedOf(model) >= 20) {
    score += 1;
    reasons.push(usedText(model));
  }
  return { score, reasons };
}

/**
 * 每一端每类任务的推荐模型（只按这一端自己的模型数据，不掺主 Agent 的调配）：
 * implement 取有速度数据里最快的，debug 取推理最强的，review 取用得最多的；都看不出来时按清单顺序取第一个。
 * 供「3. 模型与分工」里切换执行 Agent 时预选模型用。
 */
function taskPickOf(rows, kind) {
  if (!rows.length) return null;
  if (kind === 'implement') {
    const speedy = rows.filter((row) => row.speed).sort((a, b) => b.speed.tokPerSec - a.speed.tokPerSec)[0] ?? null;
    const pick = speedy ?? rows.slice().sort((a, b) => usedOf(b) - usedOf(a) || (b.lastAtMs ?? 0) - (a.lastAtMs ?? 0))[0];
    return {
      model: pick.id,
      effort: pick.effort ?? null,
      why: speedy ? `${pick.id} 是这一端用过的模型里最快的（约 ${speedy.speed.tokPerSec} tokens/秒）`
        : usedOf(pick) > 0 ? `${pick.id} ${usedText(pick)}，是这一端近期用得最多的`
        : `${pick.id} 是清单里的第一个（还没有使用记录）`,
    };
  }
  if (kind === 'debug') {
    const best = rows.map((row) => ({ row, ...depthScore(row) })).sort((a, b) => b.score - a.score)[0];
    return {
      model: best.row.id,
      effort: best.row.effort ?? null,
      why: best.reasons.length ? `${best.row.id} ${best.reasons.join('，')}，最适合排查`
        : usedOf(best.row) > 0 ? `${best.row.id} ${usedText(best.row)}，看不出推理强弱时按用量推荐`
        : `${best.row.id} 是清单里的第一个（还没有使用记录）`,
    };
  }
  const pick = rows.slice().sort((a, b) => usedOf(b) - usedOf(a) || (b.lastAtMs ?? 0) - (a.lastAtMs ?? 0))[0];
  return {
    model: pick.id,
    effort: pick.effort ?? null,
    why: usedOf(pick) > 0 ? `${pick.id} ${usedText(pick)}，评审用它最稳` : `${pick.id} 是清单里的第一个（还没有使用记录）`,
  };
}

/**
 * @param {object} options
 * @param {string} options.home 用户主目录（所有路径都由它拼出）
 * @param {object} options.paths 看板的数据源路径（zcodeDb / zcodeRollout / codexSessions / brain）
 * @param {object} options.memoryConfig 记忆配置中心（读主 Agent 的选择）
 * @param {{ registryView: () => object[] }} options.usage 用量采集器（模型登记簿）
 * @param {() => Array<{ model: string|null, provider: string|null, tasks: number, lastAt: number|string|null }>} [options.zcodeModels] ZCode 任务索引里的模型计数
 * @param {() => object} [options.scanning] 用量采集是否还在读今天的日志（{ antigravity, codex, zcode }），没读完时登记簿不完整
 * @param {() => object} [options.dispatchModels] 用户保存的派发偏好（{ antigravity: [模型…], codex: […], zcode: […] }，每个清单按勾选顺序）
 * @param {() => object} [options.dispatchPlan] 用户保存的分工配置（{ implement: { agent, model, effort }, … }，只含调配过的任务）
 * @param {object} [options.catalog] 各端自带的模型目录（自测时注入）；缺省按本机的应用包与清单文件读取
 * @param {object} [options.env] 环境变量（自测时注入 PATH）
 * @param {ReturnType<import('./locate.mjs').createLocator>} [options.locator] 可执行文件定位（自测时注入，结果不依赖跑测试的机器装了什么）
 * @param {(file: string) => void} [options.readGuard] 读取模型目录前的统一拦截（拒绝疑似凭据文件）
 */
export function createSetupWizard({
  home, paths, memoryConfig, usage, zcodeModels = () => [], scanning = () => ({}), dispatchModels = () => ({}), dispatchPlan = () => ({}), catalog = null,
  env = process.env, locator = createLocator({ home, env }), readGuard = () => {},
}) {
  const modelCatalog = catalog ?? createModelCatalog({ home, locator, readGuard });
  /**
   * 各 Agent 的数据目录：目录存在就算「装过」。Antigravity 认 ~/.gemini/antigravity 而不是 ~/.gemini，
   * 因为后者 Gemini CLI 也会创建，容易误判。
   */
  const configDirOf = {
    antigravity: () => path.join(home, '.gemini', 'antigravity'),
    codex: () => path.join(home, '.codex'),
    zcode: () => path.join(home, '.zcode'),
    // Gemini.app 的数据目录（macOS）：目录存在就算装过；里面的数据库与设置不读
    gemini: () => path.join(home, 'Library', 'Application Support', 'com.google.GeminiMacOS'),
  };
  // Antigravity 没有可被派发的命令行入口；其余各端以命令行为准（Gemini 是应用包内置的 agy，仅 macOS）
  const cliOf = { antigravity: () => null, codex: locator.codexCli, zcode: locator.zcodeCli, gemini: locator.geminiCli };
  const usedBefore = {
    antigravity: () => hasEntries(paths.brain),
    codex: () => hasRollout(paths.codexSessions),
    zcode: () => isFile(paths.zcodeDb) || hasEntries(paths.zcodeRollout),
    // Gemini 用过 = 诊断日志目录里有文件（只看有没有文件，不读内容）；非 macOS 没有这个目录
    gemini: () => Boolean(paths.geminiLogDir) && hasEntries(paths.geminiLogDir),
  };
  let historyCache = null;

  /**
   * 环境扫描。skills 是记忆配置中心已经查到的技能包状态（不重复扫描），用来判断派发技能装没装。
   * 每个 Agent 一行：装没装、装在哪、能不能被派发；能派发的那一端多一个 dispatch（目标是谁、派发技能装没装）。
   */
  function scanAgents({ skills = [] } = {}) {
    /** 某一端读得到的那一份派发技能包（Antigravity 读插件目录，Codex / ZCode 读用户级技能目录）装好没有。 */
    const installedFor = (source, id) => {
      const item = skills.find((entry) => entry.id === id);
      if (!item) return false;
      return PACKAGE_USABLE.has(source === 'antigravity' ? item.status : item.agents?.status);
    };
    const rows = AGENT_KEYS.map((key) => {
      const configDir = configDirOf[key]();
      const cli = cliOf[key]();
      const app = locator.macApp(key === 'codex' ? 'ChatGPT.app' : `${AGENT_LABEL[key]}.app`);
      const cliReady = Boolean(cli?.ready);
      return {
        key,
        label: AGENT_LABEL[key],
        installed: isDir(configDir) || cliReady || app !== null,
        configDir: { path: configDir, exists: isDir(configDir) },
        // 只有 macOS 有应用包；exists 为 null 表示这台机器不检测这一项
        desktopApp: locator.hasDesktopApps ? { path: app, exists: app !== null } : { path: null, exists: null },
        cli: cli ? { path: cli.path, source: cli.source, ready: cliReady } : null,
        usedBefore: usedBefore[key](),
        // 能被派发 = 注册表里有原生会话协议（target）且命令行可用；probe 为真的一端每次派发前还要探测会话是否进了客户端列表
        canReceiveDispatch: cliReady && AGENT_CAPABILITIES[key].target,
        nativeTarget: AGENT_CAPABILITIES[key].target,
        probe: AGENT_CAPABILITIES[key].probe,
        entry: AGENT_CAPABILITIES[key].entry,
      };
    });
    for (const row of rows) {
      // 四端都能当派发方：目标 = 除自己以外能被派发的端。技能包入口（Antigravity 插件目录 / Codex 与 ZCode 的技能目录）只看派给别的端的那些包；
      // Gemini 走本地 MCP 工具，注册状态在 Gemini 自己的配置里，看板不读它：mcpRegistered 为 null = 未知，由用户在「Agent 接入」里确认
      const viaSkills = row.entry === 'plugin' || row.entry === 'skills';
      if (!row.installed) {
        row.dispatch = null;
        continue;
      }
      row.dispatch = { entry: row.entry };
      if (viaSkills) row.dispatch.skillsInstalled = Object.entries(DISPATCH_PACKAGE).some(([target, id]) => target !== row.key && installedFor(row.key, id));
      else row.dispatch.mcpRegistered = null;
      row.dispatch.targets = rows.filter((other) => other.key !== row.key && other.canReceiveDispatch).map((other) => other.key);
    }
    return rows;
  }

  /** 推荐主 Agent：能派发任务的优先，其次可派发的对象多、用过、装了桌面应用。全部候选与得分一起返回，选择权在用户。 */
  function recommendPrimary(agents) {
    const installed = agents.filter((agent) => agent.installed);
    if (!installed.length) return null;
    const targetsOf = (agent) => agent.dispatch?.targets ?? [];
    const score = (agent) => (agent.dispatch ? 4 : 0) + targetsOf(agent).length * 2 + (agent.usedBefore ? 1 : 0) + (agent.desktopApp.exists === true ? 1 : 0);
    const ranked = [...installed].sort((a, b) => score(b) - score(a) || AGENT_KEYS.indexOf(a.key) - AGENT_KEYS.indexOf(b.key));
    const pick = ranked[0];
    const targets = targetsOf(pick);
    const targetLabel = targets.map((key) => AGENT_LABEL[key]).join('、');
    const reasons = [];
    if (installed.length === 1) {
      reasons.push(`本机只检测到 ${pick.label} 这一个 Agent`);
    } else if (targets.length) {
      reasons.push(pick.dispatch.entry === 'mcp'
        ? `${pick.label} 通过本地 MCP 工具派发（注册未验证：Gemini 桌面端能否注册本地 MCP 没有可靠依据，见「5. Agent 接入」里 Gemini 卡片的说明）；注册后可以把任务直接派给 ${targetLabel} 的命令行`
        : pick.dispatch.skillsInstalled
          ? `${pick.label} 装有派发技能，可以把任务直接派给 ${targetLabel} 的命令行`
          : `${pick.label} 支持安装派发技能（现在还没装）；装上后可以把任务直接派给 ${targetLabel} 的命令行`);
    } else {
      reasons.push(`本机其它 Agent 的命令行都不可用，暂时没有可派发的对象，${pick.label} 只能自己执行`);
    }
    if (pick.usedBefore) reasons.push('这台机器上用过（有历史会话）');
    if (pick.desktopApp.exists === true) reasons.push('已安装桌面应用');
    return { key: pick.key, label: pick.label, reasons, candidates: ranked.map((agent) => ({ key: agent.key, label: agent.label, score: score(agent) })) };
  }

  /**
   * 近 7 天的会话日志里各模型用过多少次（模型名、推理强度、时间戳）。登记簿只统计今天，这里补上更早的，
   * 换机后头几天也有依据。只读每个文件的尾部，文件个数与总读取量都有上限，所以次数是下限。结果缓存半分钟。
   */
  function sessionHistory() {
    if (historyCache && Date.now() - historyCache.at < HISTORY_TTL_MS) return historyCache;
    const nowMs = Date.now();
    const sinceMs = nowMs - HISTORY_DAYS * 86_400_000;
    const result = { at: nowMs, days: HISTORY_DAYS, files: 0, capped: false, rows: { antigravity: new Map(), codex: new Map() } };
    let budget = HISTORY_TOTAL_BYTES;
    const note = (agent, id, effort, atMs, effortFrom = 'log') => {
      if (!Number.isFinite(atMs) || atMs < sinceMs) return;
      const row = result.rows[agent].get(id) ?? { calls: 0, effort: null, effortFrom: null, effortAtMs: 0, lastAtMs: null };
      row.calls += 1;
      if (effort && atMs >= row.effortAtMs) {
        row.effort = effort;
        row.effortFrom = effortFrom;
        row.effortAtMs = atMs;
      }
      if (atMs > (row.lastAtMs ?? 0)) row.lastAtMs = atMs;
      result.rows[agent].set(id, row);
    };
    const listFiles = (dir) => {
      try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    };
    const statOf = (file) => {
      try { return fs.statSync(file); } catch { return null; }
    };
    const readTail = (file, st) => {
      const want = Math.min(st.size, HISTORY_FILE_BYTES);
      const size = Math.min(want, budget);
      if (size <= 0) return null;
      if (size < want) result.capped = true;
      budget -= size;
      const buf = Buffer.alloc(size);
      try {
        const fd = fs.openSync(file, 'r');
        const read = fs.readSync(fd, buf, 0, size, st.size - size);
        fs.closeSync(fd);
        // 不是从文件开头读的，第一行多半是残缺的
        return { text: buf.toString('utf8', 0, read), skipFirstLine: st.size > size };
      } catch { return null; }
    };
    const scan = (files, visit) => {
      const picked = files
        .map((file) => ({ file, st: statOf(file) }))
        .filter((item) => item.st?.isFile() && item.st.mtimeMs >= sinceMs)
        .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
      if (picked.length > HISTORY_FILE_CAP) result.capped = true;
      for (const { file, st } of picked.slice(0, HISTORY_FILE_CAP)) {
        const part = readTail(file, st);
        if (!part) continue;
        result.files += 1;
        const start = part.skipFirstLine ? part.text.indexOf('\n') + 1 : 0;
        if (start < part.text.length) visit(part.text.slice(start));
      }
    };

    // Antigravity：brain/<会话>/.system_generated/logs/transcript.jsonl，一行一条记录
    const transcripts = [];
    for (const entry of listFiles(paths.brain)) {
      if (entry.isDirectory()) transcripts.push(path.join(paths.brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl'));
    }
    scan(transcripts, (text) => {
      AG_MODEL_RE.lastIndex = 0;
      for (let match = AG_MODEL_RE.exec(text); match; match = AG_MODEL_RE.exec(text)) {
        const raw = match[1];
        let atMs = raw.startsWith('"') ? Date.parse(raw.slice(1, -1)) : Number(raw);
        if (atMs < 1e11) atMs *= 1000;
        // 这份日志不单独记推理强度；模型名末尾的 -high / -medium 就是档位
        note('antigravity', match[2], AG_EFFORT_RE.exec(match[2])?.[1]?.toLowerCase() ?? null, atMs, 'name');
      }
    });

    // Codex：sessions/<年>/<月>/<日>/rollout-*.jsonl（旧版本直接放在 sessions 下），只看近 7 天的日期目录
    if (paths.codexSessions) {
      const rollouts = [];
      for (let back = 0; back < HISTORY_DAYS; back += 1) {
        const day = new Date(nowMs - back * 86_400_000);
        const dir = path.join(paths.codexSessions, String(day.getFullYear()), pad2(day.getMonth() + 1), pad2(day.getDate()));
        for (const entry of listFiles(dir)) if (entry.isFile() && CODEX_ROLLOUT_RE.test(entry.name)) rollouts.push(path.join(dir, entry.name));
      }
      for (const entry of listFiles(paths.codexSessions)) if (entry.isFile() && CODEX_ROLLOUT_RE.test(entry.name)) rollouts.push(path.join(paths.codexSessions, entry.name));
      scan(rollouts, (text) => {
        for (let from = 0; from < text.length;) {
          const nl = text.indexOf('\n', from);
          const to = nl < 0 ? text.length : nl;
          const head = CODEX_TURN_HEAD.exec(text.slice(from, Math.min(to, from + 160)));
          if (head) {
            const line = text.slice(from, to);
            const model = MODEL_KEY_RE.exec(line)?.[1] ?? null;
            if (model) note('codex', model, EFFORT_KEY_RE.exec(line)?.[1] ?? null, Date.parse(head[1]));
          }
          if (nl < 0) break;
          from = nl + 1;
        }
      });
    }
    historyCache = result;
    return result;
  }

  /**
   * 模型清单 = 登记簿（今天的调用，带速度）+ 近 7 天会话日志里的模型（只有次数）+ ZCode 任务索引（全部历史，只有任务数）。
   * 同一个 Agent 的同一个模型合成一行；days 是调用次数统计到哪一天为止（1 今天 / 7 近一周 / 0 只有任务数）。按最近使用时间排序。
   */
  function collectModels() {
    const merged = new Map();
    const clean = (value) => (Number.isFinite(value) ? value : null);
    // 任务索引的 updated_at 是毫秒时间戳
    const atOf = (value) => (Number.isFinite(Number(value)) && Number(value) > 1e12 ? Number(value) : clean(Date.parse(value ?? '')));
    const later = (a, b) => clean(Math.max(a ?? -Infinity, b ?? -Infinity));
    for (const entry of usage.registryView()) {
      const key = `${entry.agent}\u0000${entry.id}`;
      const avgOutput = entry.calls > 0 ? entry.outputTokens / entry.calls : 0;
      const tokPerSec = entry.avgDurationMs ? avgOutput / (entry.avgDurationMs / 1000) : null;
      merged.set(key, {
        agent: entry.agent, id: entry.id, provider: entry.provider, effort: entry.effort, effortFrom: entry.effort ? 'log' : null,
        calls: entry.calls, tasks: null, lastAtMs: entry.lastAtMs, days: 1, source: 'logs',
        speed: tokPerSec != null && entry.durationSamples >= MIN_SPEED_SAMPLES ? { tokPerSec: round(tokPerSec), samples: entry.durationSamples } : null,
      });
    }
    for (const [agent, list] of Object.entries(sessionHistory().rows)) {
      for (const [id, row] of list) {
        const key = `${agent}\u0000${id}`;
        const existing = merged.get(key);
        if (!existing) {
          merged.set(key, { agent, id, provider: null, effort: row.effort, effortFrom: row.effortFrom, calls: row.calls, tasks: null, lastAtMs: row.lastAtMs, days: HISTORY_DAYS, source: 'history', speed: null });
          continue;
        }
        // 近 7 天的次数包含今天的：窗口取大的；速度仍以登记簿为准
        if (row.calls > existing.calls) {
          existing.calls = row.calls;
          existing.days = HISTORY_DAYS;
        }
        if (!existing.effort && row.effort) {
          existing.effort = row.effort;
          existing.effortFrom = row.effortFrom;
        }
        existing.lastAtMs = later(existing.lastAtMs, row.lastAtMs);
      }
    }
    // 任务索引覆盖桌面端的全部历史：已有的模型补上任务数，没有的补一行。时间列在查询里的别名是 lastAt
    for (const row of zcodeModels()) {
      const parsed = parseIndexModel(row);
      if (!parsed) continue;
      const key = `zcode\u0000${parsed.id}`;
      const count = row.tasks == null ? NaN : Number(row.tasks);
      const lastAtMs = atOf(row.lastAt ?? row.lastAtMs);
      const existing = merged.get(key);
      if (existing) {
        if (Number.isFinite(count)) existing.tasks = (existing.tasks ?? 0) + count;
        existing.provider ??= parsed.provider;
        existing.lastAtMs = later(existing.lastAtMs, lastAtMs);
        continue;
      }
      merged.set(key, { agent: 'zcode', id: parsed.id, provider: parsed.provider, effort: null, effortFrom: null, calls: 0, tasks: Number.isFinite(count) ? count : null, lastAtMs, days: 0, source: 'index', speed: null });
    }
    return [...merged.values()].sort((a, b) => (b.lastAtMs ?? 0) - (a.lastAtMs ?? 0) || usedOf(b) - usedOf(a));
  }

  /**
   * 每个 Agent 可用的模型 = 它自带目录里的模型 ∪ 本机近期用过的模型，同一个模型合成一行（不区分大小写）。
   * 用过的排前面（按最近使用时间），其余按目录里的顺序；在不在目录里、用没用过都如实标注。
   */
  function buildCatalog(history) {
    return AGENT_KEYS.map((key) => {
      // 注入的目录缺某一端（或这一端没有可只读解析的清单）时按空清单处理，不报错
      const entry = typeof modelCatalog[key] === 'function' ? modelCatalog[key]() : { source: null, error: null, models: [] };
      const rows = new Map();
      for (const item of entry.models) {
        rows.set(item.id.toLowerCase(), {
          agent: key, id: item.id, used: false, inCatalog: true,
          name: item.name, effort: item.effort, levels: item.levels, contextWindow: item.contextWindow, origins: item.origins, order: item.order,
          effortFrom: null, provider: null, calls: 0, tasks: null, lastAtMs: null, days: 0, speed: null,
        });
      }
      for (const model of history) {
        if (model.agent !== key) continue;
        const row = rows.get(model.id.toLowerCase());
        if (!row) {
          rows.set(model.id.toLowerCase(), {
            agent: key, id: model.id, used: true, inCatalog: false,
            name: model.id, effort: model.effort, effortFrom: model.effortFrom, levels: [], contextWindow: null, origins: [], order: 0,
            provider: model.provider, calls: model.calls, tasks: model.tasks, lastAtMs: model.lastAtMs, days: model.days, speed: model.speed,
          });
          continue;
        }
        Object.assign(row, { used: true, provider: model.provider, calls: model.calls, tasks: model.tasks, lastAtMs: model.lastAtMs, days: model.days, speed: model.speed });
        // 目录里没标档位的（ZCode 的清单只有模型名），用日志里记录的推理强度
        if (!row.effort && model.effort) {
          row.effort = model.effort;
          row.effortFrom = model.effortFrom;
        }
      }
      const models = [...rows.values()].sort((a, b) => Number(b.used) - Number(a.used) || (b.lastAtMs ?? 0) - (a.lastAtMs ?? 0) || a.order - b.order || a.id.localeCompare(b.id));
      return {
        key, label: AGENT_LABEL[key], source: entry.source, error: entry.error, noCatalog: entry.noCatalog === true, effect: DISPATCH_EFFECT[key],
        total: models.length, usedCount: models.filter((model) => model.used).length, models,
        // 每类任务在这一端的推荐模型（「3. 模型与分工」里切换执行 Agent 时预选用）；没有可用模型时为 null
        recommendedByTask: {
          implement: taskPickOf(models, 'implement'),
          debug: taskPickOf(models, 'debug'),
          review: taskPickOf(models, 'review'),
        },
      };
    });
  }

  /**
   * 分工建议：固定四步——orchestrate（理解 / 拆分 / 验收 / 写回记忆）由主 Agent 锁定，implement / debug / review
   * 三个任务可调配。每步带 recommended（默认推荐：谁执行、用什么模型与推理强度、依据）；已保存的分工配置
   * （savedPlan）里当前主 Agent 下合法可用的条目生效并标记 customized，目标 CLI 不可用或主 Agent 换成不可派发端
   * 时安全回退并在 why 里写明原因。
   */
  function recommend(models, primary, agents, catalog = [], preference = {}, savedPlan = {}) {
    const primaryDef = agents.find((agent) => agent.key === primary) ?? null;
    const primaryLabel = primaryDef?.label ?? '（未选择）';
    const targets = (primaryDef?.dispatch?.targets ?? [])
      .map((key) => agents.find((agent) => agent.key === key))
      .filter((agent) => agent?.canReceiveDispatch);
    const canDispatch = Boolean(primaryDef?.dispatch && targets.length);
    const fastestOf = (agentKey) => models
      .filter((model) => model.agent === agentKey && model.speed)
      .sort((a, b) => b.speed.tokPerSec - a.speed.tokPerSec)[0] ?? null;
    /** 这个 Agent 用得最多的模型：日志里没有速度数据时，按它给出模型建议。 */
    const usedMostOf = (agentKey) => models
      .filter((model) => model.agent === agentKey && usedOf(model) > 0)
      .sort((a, b) => usedOf(b) - usedOf(a) || (b.lastAtMs ?? 0) - (a.lastAtMs ?? 0))[0] ?? null;
    const rowsOf = (agentKey) => catalog.find((group) => group.key === agentKey)?.models ?? [];
    const taskRecOf = (agentKey, task) => catalog.find((group) => group.key === agentKey)?.recommendedByTask?.[task] ?? null;
    /** 用户为这一端保存的偏好清单（按勾选顺序，第一个是默认模型）；已经不在清单里的模型跳过。 */
    const preferredOf = (agentKey) => (preference?.[agentKey] ?? []).map((id) => rowsOf(agentKey).find((row) => row.id === id)).filter(Boolean);
    /** 在偏好清单里按 score 挑最合适的一个；分不出高低时仍是清单里的第一个。 */
    const bestOf = (list, score) => list.reduce((best, row) => (score(row) > score(best) ? row : best), list[0]);
    /** kind：impl 实现（清单里优先快的）、bug 查问题解决 bug（清单里优先推理强的）、review 评审（用默认的）。 */
    const modelPick = (target, kind) => {
      const preferred = preferredOf(target.key);
      if (preferred.length) {
        if (kind === 'bug') {
          const ranked = preferred.map((row) => ({ row, ...depthScore(row) }));
          const best = ranked.reduce((top, item) => (item.score > top.score ? item : top), ranked[0]);
          // 分不出高低时仍是清单里的第一个；默认的那个是 low 档时才换成清单里的其它的
          const why = best.row === preferred[0]
            ? `按你保存的派发偏好，用默认的 ${best.row.id}`
            : best.reasons.length
              ? `按你保存的派发偏好：清单里 ${best.row.id} ${best.reasons.join('，')}，最适合排查`
              : `按你保存的派发偏好：默认的 ${preferred[0].id} 是 low 档，排查改用清单里的 ${best.row.id}`;
          return { model: best.row, why };
        }
        if (kind === 'impl') {
          const speedy = bestOf(preferred.filter((row) => row.speed), (row) => row.speed.tokPerSec);
          return { model: speedy ?? preferred[0], why: speedy && speedy !== preferred[0]
            ? `按你保存的派发偏好：清单里 ${speedy.id} 最快（约 ${speedy.speed.tokPerSec} tokens/秒）`
            : `按你保存的派发偏好，用默认的 ${preferred[0].id}` };
        }
        return { model: preferred[0], why: `按你保存的派发偏好，用默认的 ${preferred[0].id}` };
      }
      const fast = fastestOf(target.key);
      if (fast) return { model: fast, why: `它最快的模型是 ${fast.id}（约 ${fast.speed.tokPerSec} tokens/秒）` };
      const used = usedMostOf(target.key);
      return used ? { model: used, why: `日志里没有速度数据；${used.id} ${usedText(used)}，是${target.label}近期用得最多的` } : { model: null, why: '' };
    };
    const notInstalled = !canDispatch ? ''
      : primaryDef.dispatch.entry === 'mcp'
        ? `（${primaryDef.label} 的本地 MCP 工具在它的客户端里注册与否未验证：见「5. Agent 接入」里 Gemini 卡片的说明，确认后生效）`
        : !primaryDef.dispatch.skillsInstalled ? `（派发技能包还没装进 ${DISPATCH_HOME_LABEL[primary]}：在「6. 安装技能包」里安装后生效）` : '';
    const volumeOf = (key) => models.filter((model) => model.agent === key).reduce((sum, model) => sum + usedOf(model), 0);
    const cliNote = (target) => `命令行可用（${CLI_SOURCE_LABEL[target.cli?.source] ?? '应用包内置'}）`;
    // 主 Agent 自己执行时用哪个模型：有偏好就写上第一个（只能在它自己的界面里切换，看板无法代切）
    const own = preferredOf(primary)[0] ?? null;

    // —— 默认推荐（没保存过调配时的分工） ——
    const defaults = {};
    if (canDispatch) {
      // 有速度数据的排前（最快的去做实现）；都没有速度时，用得多的排前
      const [first, second] = [...targets].sort((a, b) => (fastestOf(b.key)?.speed.tokPerSec ?? 0) - (fastestOf(a.key)?.speed.tokPerSec ?? 0) || volumeOf(b.key) - volumeOf(a.key));
      const other = second ?? first;
      const pick = modelPick(first, 'impl');
      defaults.implement = {
        agentKey: first.key, agent: first.label, model: pick.model?.id ?? null, effort: pick.model?.effort ?? null,
        why: `${cliNote(first)}${pick.why ? `；${pick.why}` : ''}${notInstalled}`,
      };
      // 没有偏好时只在近期用过的模型里挑推理最强的那个；有偏好时按偏好清单挑
      const deepestUsed = models.filter((model) => model.agent === other.key).map((model) => ({ model, ...depthScore(model) })).sort((a, b) => b.score - a.score)[0]?.model ?? null;
      const bugPick = preferredOf(other.key).length ? modelPick(other, 'bug') : null;
      const bugModel = bugPick?.model ?? deepestUsed;
      // 推理强度、模型名都说不上话时，至少写明用过多少次
      const bugBasis = bugPick ? bugPick.why : bugModel ? depthScore(bugModel).reasons.join('，') || usedText(bugModel) : '';
      defaults.debug = {
        agentKey: other.key, agent: other.label, model: bugModel?.id ?? null, effort: bugModel?.effort ?? null,
        why: `${second ? '与实现分开，派给另一个 Agent' : `本机只有 ${first.label} 这一个可派发的对象，查问题也派给它`}：先只读复现并定位根因，再小范围修复并做回归验证${bugBasis ? `；${bugModel.id} ${bugBasis}` : ''}${notInstalled}`,
      };
      const reviewPick = modelPick(other, 'review');
      const deep = reviewPick?.model ?? deepestUsed;
      // 没有偏好时，推理强度、模型名都说不上话，就至少写明用过多少次
      const basis = reviewPick ? reviewPick.why : deep ? depthScore(deep).reasons.join('，') || usedText(deep) : '';
      defaults.review = {
        agentKey: other.key, agent: other.label, model: deep?.id ?? null, effort: deep?.effort ?? null,
        why: second
          ? `与实现分开派给另一个 Agent，避免同一个会话既写代码又评审自己${basis ? `；${deep.id} ${basis}` : ''}${notInstalled}`
          : `本机只有 ${first.label} 这一个可派发的对象，实现与评审都派给它；需要独立评审时由主 Agent 自己评审${notInstalled}`,
      };
    } else {
      // 主 Agent 不能派发（或还没选）：三个任务都由它自己执行，模型只给参考（在它自己的界面里切换）
      const source = agents.find((agent) => agent.dispatch?.targets.length) ?? null;
      let why;
      if (!primaryDef) {
        why = '还没有选主 Agent：在「2. 选择主 Agent」里选一个，这里会按它的能力给出分工';
      } else if (primaryDef.dispatch) {
        why = '本机其它 Agent 未安装或命令行不可用，没有可派发的对象，主 Agent 自己执行';
      } else if (source && source.key !== primaryDef.key) {
        why = `这个 Agent 没有派发技能，任务由它自己执行；把主 Agent 换成 ${source.label} 即可把任务派给${source.dispatch.targets.map((key) => AGENT_LABEL[key]).join('、')}的命令行`;
      } else {
        why = '这个 Agent 没有派发技能，任务由它自己执行；本机暂时没有能派发任务的 Agent';
      }
      for (const task of TASK_KEYS) {
        const rec = own ? { model: own.id, effort: own.effort ?? null } : taskRecOf(primary, task);
        defaults[task] = {
          agentKey: primary ?? null, agent: primaryLabel, model: rec?.model ?? null, effort: rec?.effort ?? null,
          why: primary ? `${why}${rec?.model ? `；模型 ${rec.model} 只是参考（要在 ${primaryLabel} 自己的界面里切换）` : ''}` : why,
        };
      }
    }

    // —— 四步分工：第一步由主 Agent 自己做（不能换执行 Agent，但模型与推理强度可选），其余三步在默认推荐之上套用已保存的调配 ——
    const orchModel = own?.id ?? (primary ? taskRecOf(primary, 'debug')?.model : null) ?? null;
    const orchWhy = `主 Agent 全程负责。每个里程碑结束都把进展写回共享记忆，之后换哪个 Agent 接手都能读到同一份记录${own ? `；按你保存的派发偏好，它自己执行时优先用 ${own.id}（需要在 ${primaryLabel} 的界面里切换）` : orchModel ? `；复杂统筹建议用 ${orchModel}（仅供参考，需在 ${primaryLabel} 的界面里切换）` : ''}`;
    const orchRec = { agentKey: primary ?? null, agent: primaryLabel, model: orchModel, effort: null, why: orchWhy };
    const orchSaved = savedPlan.orchestrate ?? null;
    // 这一项只对保存时的主 Agent 有效：换了主 Agent 就按默认推荐来，并写明原因
    let orchApplied = { model: orchModel, effort: null, customized: false, why: orchWhy };
    if (orchSaved && primary && orchSaved.agent === primary) {
      orchApplied = {
        model: orchSaved.model || null,
        effort: orchSaved.effort || null,
        customized: true,
        why: `已按你保存的分工配置：理解需求与统筹这一步由 ${primaryLabel} 自己做${orchSaved.model ? `、用 ${orchSaved.model}` : '（不指定模型，沿用该端默认）'}${orchSaved.effort ? `，推理强度 ${orchSaved.effort}` : ''}；默认推荐是 ${orchModel ? `${primaryLabel} 用 ${orchModel}` : `沿用 ${primaryLabel} 的默认`}（${orchWhy}）`,
      };
    } else if (orchSaved) {
      orchApplied = { model: orchModel, effort: null, customized: false, why: `已保存的调配（这一步给 ${AGENT_LABEL[orchSaved.agent] ?? orchSaved.agent}）当前不可用：这一步固定由当前主 Agent ${primaryLabel} 自己做，先按默认推荐执行` };
    }
    const dispatch = [{
      id: 'orchestrate',
      step: '理解需求 · 拆分任务 · 验收结果 · 写回共享记忆',
      // 执行 Agent 固定为主 Agent（不能换）；模型与推理强度可以自己选
      editable: true,
      canChangeAgent: false,
      agentKey: primary ?? null,
      agent: primaryLabel,
      ...orchApplied,
      recommended: orchRec,
      effect: primary ? ORCHESTRATE_EFFECT[primary] : null,
    }];
    for (const task of TASK_KEYS) {
      const def = defaults[task];
      const saved = savedPlan[task] ?? null;
      let applied = { ...def, customized: false };
      if (saved) {
        const savedLabel = AGENT_LABEL[saved.agent] ?? saved.agent;
        // 合法可用：保存的目标就是当前主 Agent（自己执行），或主 Agent 能派发且该端命令行可用
        const usable = saved.agent === primary || (canDispatch && targets.some((target) => target.key === saved.agent));
        if (usable) {
          applied = {
            ...def,
            agentKey: saved.agent,
            agent: savedLabel,
            model: saved.model || null,
            effort: saved.effort || null,
            customized: true,
            why: `已按你保存的分工配置执行：这一步${saved.agent === primary ? `由 ${savedLabel} 自己执行` : `派给 ${savedLabel}`}${saved.model ? `、用 ${saved.model}` : '（不指定模型，沿用该端默认）'}${saved.effort ? `，推理强度 ${saved.effort}` : ''}；默认推荐是 ${def.agent}${def.model ? ` 用 ${def.model}` : ''}（${def.why}）`,
          };
        } else {
          // 两种原因分开写：这一端自己没有派发技能，还是支持派发但没有可派发的对象
          const reason = canDispatch ? `${savedLabel} 的命令行现在不可用` : primaryDef.dispatch ? `当前主 Agent ${primaryLabel} 派不出去（没有可派发的对象）` : `当前主 Agent ${primaryLabel} 无派发技能，派不出去`;
          applied = { ...def, customized: false, why: `${def.why}；已保存的调配（这一步给 ${savedLabel}）当前不可用：${reason}，先按默认推荐执行` };
        }
      }
      dispatch.push({
        id: task,
        step: TASK_STEP[task],
        editable: true,
        canChangeAgent: canDispatch,
        ...applied,
        recommended: def,
        effect: DISPATCH_EFFECT[applied.agentKey] ?? null,
      });
    }

    const roles = [];
    const fastest = [...models].filter((model) => model.speed).sort((a, b) => b.speed.tokPerSec - a.speed.tokPerSec)[0] ?? null;
    const deepest = models.map((model) => ({ model, ...depthScore(model) })).filter((item) => item.score > 0).sort((a, b) => b.score - a.score)[0] ?? null;
    const labelOf = (model) => `${model.id}（${AGENT_LABEL[model.agent] ?? model.agent}）`;
    if (fastest && deepest && fastest === deepest.model) {
      roles.push({ role: '主力：日常开发与复杂任务', model: labelOf(fastest), why: `既是最快的（约 ${fastest.speed.tokPerSec} tokens/秒，${fastest.speed.samples} 次计时），也最适合复杂任务：${deepest.reasons.join('，')}` });
    } else {
      if (fastest) roles.push({ role: '轻量任务：小改动、批量机械修改、提交信息', model: labelOf(fastest), why: `用过的模型里最快，约 ${fastest.speed.tokPerSec} tokens/秒（${fastest.speed.samples} 次计时）` });
      if (deepest) roles.push({ role: '复杂任务：架构设计、疑难排查、跨文件重构', model: labelOf(deepest.model), why: deepest.reasons.join('，') });
    }
    const notes = ['清单与建议的依据：各 Agent 自带的模型目录（Codex 客户端缓存的清单、ZCode 与 Antigravity 应用包内置的清单），以及本机日志里出现过的模型（名称、推理强度、次数、速度等元数据）。看板不读取任何模型或凭据配置，所以目录里有不等于账号一定能用；你自己添加的提供方（例如中转）的模型，用过之后才会出现在清单里。每条建议都写明了依据，最终由你决定。'];
    if (!models.length) notes.push('还没有模型使用记录：看板运行一段时间、各 Agent 跑过任务后再打开这里，清单和建议会自动出现。');
    if (models.some((model) => !model.speed)) notes.push('速度只在日志里带耗时的情况下统计；没有计时的模型不参与「最快」的比较。');
    if (models.some((model) => model.days === HISTORY_DAYS || model.tasks != null)) {
      notes.push(`次数的口径不同：「今天」来自用量登记簿，「近 ${HISTORY_DAYS} 天」来自会话日志（Antigravity 按规划回复的条数、Codex 按轮次计，只读每个文件的尾部，是下限），「任务」来自 ZCode 任务索引的全部历史；只用来比较用得多不多。`);
    }
    for (const group of catalog) {
      if (group.source) continue;
      // 没有可只读解析清单的端（Gemini）不是「读失败」：如实写明没有清单、派发时沿用该端默认模型
      if (group.noCatalog) notes.push(`${group.label}：${group.error}`);
      else notes.push(`${group.label}：没有读到它自带的模型目录（${group.error ?? '没有安装，或清单文件还不存在'}），下面只列出近期用过的模型`);
    }
    const saved = AGENT_KEYS.filter((key) => preferredOf(key).length);
    if (saved.length) notes.push(`已经保存过派发偏好（${saved.map((key) => AGENT_LABEL[key]).join('、')}）：默认推荐里的模型按偏好给出（实现用偏好里最快的、查问题用推理最强的、评审与主 Agent 自己执行用默认的）。`);
    const customizedTasks = DISPATCH_PLAN_KEYS.filter((task) => dispatch.some((row) => row.id === task && row.customized));
    if (customizedTasks.length) notes.push(`已经保存了分工配置（${customizedTasks.map((task) => task === 'orchestrate' ? '理解需求与统筹' : TASK_LABEL[task]).join('、')}）：这几个任务按你在「3. 模型与分工」里的调配执行，其余按默认推荐；在面板里点「恢复默认」或「恢复全部默认」并保存可以改回。`);
    return { dispatch, roles, alerts: [], notes };
  }

  const installedKeys = (agents) => new Set(agents.filter((agent) => agent.installed).map((agent) => agent.key));

  /**
   * 弹窗需要的全部结果。skills 传记忆配置中心已经查到的技能包状态，避免重复扫描。
   * planFor：分工建议按哪个 Agent 算的——用户选了就用选的，没选就按推荐的，并提示以用户选择为准。
   */
  function inspect({ skills = [] } = {}) {
    const agents = scanAgents({ skills });
    const models = collectModels();
    const recommended = recommendPrimary(agents);
    const primary = memoryConfig.primaryAgent();
    const planFor = primary ?? recommended?.key ?? null;
    const preference = dispatchModels();
    const savedPlan = dispatchPlan();
    const catalog = buildCatalog(models);
    const plan = recommend(models, planFor, agents, catalog, preference, savedPlan);
    // alerts 是需要立刻看到的提醒（页面上直接显示）；notes 是统计口径一类的依据说明（页面上默认折叠）
    if (!primary && recommended) plan.alerts.unshift(`还没有选主 Agent：本区块的分工按推荐的 ${recommended.label} 给出，在「2. 选择主 Agent」里选定后以你的选择为准`);
    if (primary && !installedKeys(agents).has(primary)) plan.alerts.unshift(`你选的主 Agent ${AGENT_LABEL[primary] ?? primary} 在这台机器上没有检测到安装，分工建议先按它自己执行来算`);
    const history = sessionHistory();
    const flags = scanning();
    // 执行 Agent 的可选项：主 Agent 能派发时，可选项 = 它自己 + 命令行可用的目标；不能派发时全不可选（由它自己执行，只能选模型）
    const planDef = agents.find((agent) => agent.key === planFor) ?? null;
    const planTargets = (planDef?.dispatch?.targets ?? []).map((key) => agents.find((agent) => agent.key === key)).filter((agent) => agent?.canReceiveDispatch);
    const planCanDispatch = Boolean(planDef?.dispatch && planTargets.length);
    // 不能换执行 Agent 的原因，分开说：还没选主 Agent；主 Agent 自己没有派发技能；支持派发但没有可派发的对象
    // （其它端未安装或命令行不可用）；主 Agent 能派发，但某个目标自己不能被派发（没有命令行，或命令行不可用）
    const planBlocked = !planFor ? 'no-primary' : !planDef?.dispatch ? 'no-skill' : planCanDispatch ? null : 'no-targets';
    const platform = locator.platform;
    const agentOptions = agents.map((agent) => {
      const isPrimary = agent.key === planFor;
      const selectable = planCanDispatch && (isPrimary || planTargets.some((target) => target.key === agent.key));
      let disabledReason = null;
      // 找不到命令行时怎么让它能被找到（装在哪、用哪个环境变量指定）：只在这一端的命令行确实是直接原因时给出
      let cliHelp = null;
      if (!selectable) {
        if (!agent.installed) disabledReason = '未安装';
        else if (planBlocked === 'no-primary') disabledReason = '还没选主 Agent';
        else if (planBlocked === 'no-skill') disabledReason = isPrimary ? '这个 Agent 本身没有派发技能，任务由它自己执行' : `当前主 Agent ${planDef.label} 本身没有派发技能，派不出去`;
        else if (planBlocked === 'no-targets') {
          disabledReason = isPrimary ? '没有可派发的对象，主 Agent 自己执行' : '当前主 Agent 派不出去';
          if (!isPrimary && agent.cli !== null) cliHelp = cliLookupHelp(agent.key, platform);
        } else if (agent.cli === null) {
          disabledReason = '没有命令行，不能被派发';
        } else {
          disabledReason = '命令行不可用';
          cliHelp = cliLookupHelp(agent.key, platform);
        }
      }
      return { key: agent.key, label: AGENT_LABEL[agent.key], installed: agent.installed, isPrimary, canReceiveDispatch: agent.canReceiveDispatch, selectable, disabledReason, cliHelp };
    });
    // 下拉下面那行说明：按真实原因写。能派发的那一端不是当前主 Agent 时，顺带告诉用户换过去就能派发
    const dispatchSource = agents.find((agent) => agent.dispatch) ?? null;
    const planLabel = planDef?.label ?? '（未选择）';
    const blockedText = {
      'no-primary': '还没选主 Agent：先到「2. 选择主 Agent」里选好，再回来调配',
      'no-skill': `当前主 Agent ${planLabel} 本身没有派发技能，任务由它自己执行；仍可调配它用的模型${dispatchSource && dispatchSource.key !== planFor ? `；把主 Agent 换成 ${dispatchSource.label} 就能把任务派出去` : '；本机暂时没有能派发任务的 Agent'}`,
      'no-targets': `${planLabel} 支持派发，但本机没有可派发的对象（其它 Agent 未安装或命令行不可用），任务由它自己执行；仍可调配它用的模型；让命令行能被找到的办法见「1. 环境扫描」各端卡片下方的提示`,
    };
    // 装了但找不到命令行的端：怎么让它能被找到
    const cliHints = Object.fromEntries(agents
      .filter((agent) => agent.installed && agent.cli && !agent.cli.ready)
      .map((agent) => [agent.key, cliLookupHelp(agent.key, platform)]));
    const node = locator.node();
    // 本地 MCP 服务的启动方式：只是给用户审阅的一段说明，看板不替任何客户端写配置。主 Agent 身份由入口参数固定，
    // 所以按当前（没选就按推荐的）主 Agent 给出；都还没有时省掉 --primary（入口会按参数错误拒绝）
    const mcpPrimary = primary ?? recommended?.key ?? null;
    return {
      home, node, agents, recommended, primary, planFor, models, plan,
      // 每个 Agent 可用的模型（自带目录 ∪ 近期用过），以及用户保存的派发偏好
      catalog, preference,
      // 已保存的分工配置（覆盖项），各端能否被选作执行 Agent（selectable / disabledReason；cliHelp 是这一端命令行不可用时怎么让它能被找到），
      // 不能调配时的原因（dispatchBlocked，能调配时为 null），以及装了但找不到命令行的端的提示
      dispatchPlan: { ...savedPlan },
      agentOptions,
      dispatchBlocked: planBlocked ? { kind: planBlocked, text: blockedText[planBlocked] } : null,
      cliHints,
      // Gemini 当主 Agent 时的派发入口（agent-board-mcp.mjs）：启动方式可审阅；注册状态如实为「未验证」（见 MCP_REGISTRATION）
      mcp: {
        name: MCP_NAME, file: MCP_FILE, tools: [...MCP_TOOLS],
        command: node.path, args: [MCP_FILE, ...(mcpPrimary ? ['--primary', mcpPrimary] : [])],
        primary: mcpPrimary,
        registration: MCP_REGISTRATION,
      },
      // 读了多少个会话文件；capped 为真表示文件太多没读全
      history: { days: history.days, files: history.files, capped: history.capped },
      // 还在读今天日志的 Agent：它们的今日次数与速度暂时不全
      registryScanning: Object.keys(flags).filter((key) => flags[key]),
    };
  }

  /**
   * 当前主 Agent 下四步的实际分工（与「3. 模型与分工」面板显示的一致，含默认推荐），镜像进分工路由文件的 effective，
   * 主 Agent 开始任务前据此决定自己做还是派发。没选主 Agent 时为 null。只算路由，不带面板上的说明文字。
   */
  function effectivePlan() {
    const primary = memoryConfig.primaryAgent();
    if (!primary) return null;
    const models = collectModels();
    const plan = recommend(models, primary, scanAgents(), buildCatalog(models), dispatchModels(), dispatchPlan());
    return Object.fromEntries(plan.dispatch.map((row) => [row.id, { agent: row.agentKey, model: row.model ?? null, effort: row.effort ?? null, customized: Boolean(row.customized) }]));
  }

  return { inspect, scanAgents, recommendPrimary, collectModels, effectivePlan };
}
