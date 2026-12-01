/**
 * 每个 Agent「可用的模型」目录（服务端，只读）：三个来源都只有模型名一类的元数据，不读任何凭据或账号配置。
 *  - Codex：客户端从服务端拉取后缓存的模型清单 ~/.codex/models_cache.json。只取 slug、显示名、推理档位、上下文长度与优先级，
 *    其余字段（含账号标识）解析后即丢弃、不输出；标记为 hide 的不列出。
 *  - ZCode：应用包内置的提供方模板清单里处于启用状态的模型。macOS 在 ZCode.app/Contents/Resources/config/provider/zcode-builtin.json，
 *    Windows 在安装目录的 resources\config\provider\zcode-builtin.json（路径由 locate.mjs 的 providerDir 给出）。
 *    这是安装包自带的全量清单，不是你在 ZCode 里实际配置的提供方（那份配置含凭据，看板不读）。
 *  - Antigravity：没有清单文件。从应用包的程序文件里取「模型显示名（档位）」，按命名规则推出模型 id，
 *    程序文件里确实存在这个 id 才列出。程序文件 macOS 在应用包里，Windows 在安装目录的 resources\bin 下（路径由 locate.mjs 给出）。
 *  - Gemini：没有可只读解析的清单文件（模型列表要执行 agy models 才能拿到，看板不执行命令去取）。如实返回空清单与原因；
 *    派发时模型名留空 = 用 Gemini 自己的默认模型。Gemini 与 Antigravity 即使有同名模型也各算各的，不借用 Antigravity 的清单。
 * 三个来源都按「文件大小 + 修改时间」缓存；文件过大、读不出来或不适用时返回空清单并说明原因。
 * 目录里有某个模型，不等于当前账号一定能用：以各 Agent 自己的界面为准。
 */
import fs from 'node:fs';
import path from 'node:path';

const JSON_MAX_BYTES = 8 << 20;
const BINARY_MAX_BYTES = 512 << 20;
/** 程序文件分段读取：每段的大小与相邻两段的重叠（显示名不会跨过重叠区）。 */
const SCAN_CHUNK = 4 << 20;
const SCAN_OVERLAP = 128;
const MAX_MODELS = 400;
const MAX_ORIGINS = 12;
/** Antigravity 模型名末尾的档位；不在其中的（例如编排用的内部名字）不是可选模型。 */
const AG_TIERS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const AG_TIER_RANK = { max: 5, xhigh: 4, high: 3, medium: 2, low: 1 };
/** 「模型显示名（档位）」：Gemini 4 Hydrogen (High)、Claude Opus 5.5 (Low)。 */
const AG_NAME_RE = /(Gemini [0-9][0-9.]* [A-Z][A-Za-z]*(?: [A-Za-z]+){0,2}|Claude (?:Opus|Sonnet|Haiku|Fable) [0-9][0-9.]*) \(([A-Za-z]+)\)/g;

const clean = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 读取并在文件没变时复用上一次的结果。loader 拿到文件内容，返回 { models, at }；返回值里不保留文件内容。 */
function createSource(read) {
  let cache = null;
  return (file) => {
    let st;
    try { st = fs.statSync(file); } catch { st = null; }
    if (!st?.isFile()) return { source: null, error: null, models: [] };
    if (cache && cache.file === file && cache.sig === `${st.size}:${st.mtimeMs}`) return cache.result;
    let result;
    try {
      result = read(file, st);
    } catch {
      result = { source: { path: file, label: null, at: null }, error: '清单文件读取失败', models: [] };
    }
    cache = { file, sig: `${st.size}:${st.mtimeMs}`, result };
    return result;
  };
}

/**
 * @param {object} options
 * @param {string} options.home 用户主目录
 * @param {ReturnType<import('./locate.mjs').createLocator>} [options.locator] 应用包定位（自测时注入）
 * @param {(file: string) => void} [options.readGuard] 读取前的统一拦截（拒绝疑似凭据文件）
 */
export function createModelCatalog({ home, locator, readGuard = () => {} }) {
  if (!home) throw new TypeError('模型目录需要用户主目录（home）');
  if (!locator) throw new TypeError('模型目录需要应用包定位（locator）');
  const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

  const readCodex = createSource((file, st) => {
    const label = 'Codex 客户端缓存的模型清单';
    if (st.size > JSON_MAX_BYTES) return { source: { path: file, label, at: null }, error: '清单文件过大，未读取', models: [] };
    readGuard(file);
    let data;
    try { data = readJson(file); } catch { return { source: { path: file, label, at: null }, error: '清单文件无法解析', models: [] }; }
    const models = [];
    for (const row of Array.isArray(data?.models) ? data.models.slice(0, MAX_MODELS) : []) {
      const id = clean(row?.slug, 80);
      if (!id || row.visibility === 'hide') continue;
      const levels = (Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels : [])
        .map((item) => clean(item?.effort, 24)).filter(Boolean).slice(0, 12);
      models.push({
        id,
        name: clean(row.display_name, 80) || id,
        effort: clean(row.default_reasoning_level, 24) || null,
        levels,
        contextWindow: positive(row.context_window),
        order: positive(row.priority) ?? models.length + 1,
        origins: [],
      });
    }
    models.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    return { source: { path: file, label, at: Date.parse(data?.fetched_at ?? '') || null }, error: null, models };
  });

  const readZcode = createSource((file, st) => {
    const label = 'ZCode 应用包内置的模型清单';
    if (st.size > JSON_MAX_BYTES) return { source: { path: file, label, at: null }, error: '清单文件过大，未读取', models: [] };
    readGuard(file);
    let data;
    try { data = readJson(file); } catch { return { source: { path: file, label, at: null }, error: '清单文件无法解析', models: [] }; }
    const rules = data?.config?.modelConfigRules ?? {};
    const providers = data?.config?.providerConfigRules ?? {};
    const nameOf = new Map();
    for (const row of Array.isArray(providers.templateRules) ? providers.templateRules : []) {
      const name = clean(row?.templateNameMap?.['zh-CN'], 60) || clean(row?.templateNameMap?.['en-US'], 60);
      if (row?.templateId && name) nameOf.set(row.templateId, name);
    }
    for (const row of Array.isArray(providers.providerRules) ? providers.providerRules : []) {
      if (row?.providerId && clean(row.providerName, 60)) nameOf.set(row.providerId, clean(row.providerName, 60));
    }
    const merged = new Map();
    const rows = [...(Array.isArray(rules.templateModelRules) ? rules.templateModelRules : []), ...(Array.isArray(rules.builtinProviderModelRules) ? rules.builtinProviderModelRules : [])];
    for (const rule of rows.slice(0, MAX_MODELS * 4)) {
      const id = clean(rule?.modelId, 80);
      // 清单里停用的模型不列出（enabled 缺省视为启用）
      if (!id || rule?.config?.enabled === false) continue;
      const entry = merged.get(id) ?? { id, name: id, effort: null, levels: [], contextWindow: null, order: merged.size + 1, origins: [] };
      const origin = nameOf.get(rule.templateId) ?? nameOf.get(rule.providerId) ?? null;
      if (origin && !entry.origins.includes(origin) && entry.origins.length < MAX_ORIGINS) entry.origins.push(origin);
      merged.set(id, entry);
    }
    // 提供它的模板越多越靠前（主流模型在前），其余按清单里的顺序
    const models = [...merged.values()]
      .sort((a, b) => b.origins.length - a.origins.length || a.order - b.order)
      .slice(0, MAX_MODELS);
    const revision = Number.isFinite(Number(data?.revision)) ? Number(data.revision) : null;
    return { source: { path: file, label, at: null, revision }, error: null, models };
  });

  const readAntigravity = createSource((file, st) => {
    const label = 'Antigravity 应用包内置的模型清单';
    if (st.size > BINARY_MAX_BYTES) return { source: { path: file, label, at: null }, error: '程序文件过大，未读取', models: [] };
    readGuard(file);
    // 分两遍读：第一遍收集显示名，第二遍确认推出的模型 id 确实存在。每次只在内存里放一小段。
    const names = new Set();
    const scan = (visit) => {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(SCAN_CHUNK + SCAN_OVERLAP);
        for (let offset = 0; offset < st.size; offset += SCAN_CHUNK) {
          const want = Math.min(buf.length, st.size - offset);
          const read = fs.readSync(fd, buf, 0, want, offset);
          if (read <= 0) break;
          visit(buf.toString('latin1', 0, read));
        }
      } finally {
        fs.closeSync(fd);
      }
    };
    scan((chunk) => {
      for (const match of chunk.matchAll(AG_NAME_RE)) names.add(`${match[1]}|${match[2]}`);
    });
    const candidates = [];
    for (const entry of names) {
      const cut = entry.lastIndexOf('|');
      const name = entry.slice(0, cut);
      const tier = entry.slice(cut + 1).toLowerCase();
      if (!AG_TIERS.has(tier)) continue;
      // Gemini 的版本号保留小数点（gemini-3.8-flash-high），Claude 的版本号写成连字符（claude-opus-5-5-high）
      const base = name.toLowerCase().replace(/ /g, '-').replace(/\./g, (dot) => (name.startsWith('Claude') ? '-' : dot));
      candidates.push({ name, tier, id: `${base}-${tier}` });
    }
    const found = new Set();
    if (candidates.length) {
      const idRe = new RegExp(candidates.map((item) => escapeRe(item.id)).join('|'), 'g');
      scan((chunk) => {
        for (const match of chunk.matchAll(idRe)) found.add(match[0]);
      });
    }
    const versionOf = (name) => Number(/ ([0-9]+(?:\.[0-9]+)?)/.exec(name)?.[1] ?? 0);
    const models = candidates
      .filter((item) => found.has(item.id))
      .sort((a, b) => versionOf(b.name) - versionOf(a.name) || a.name.localeCompare(b.name) || (AG_TIER_RANK[b.tier] ?? 0) - (AG_TIER_RANK[a.tier] ?? 0))
      .slice(0, MAX_MODELS)
      .map((item, index) => ({ id: item.id, name: item.name, effort: item.tier, levels: [item.tier], contextWindow: null, order: index + 1, origins: [] }));
    return { source: { path: file, label, at: null }, error: null, models };
  });

  return {
    codex: () => readCodex(path.join(home, '.codex', 'models_cache.json')),
    zcode: () => {
      const dir = locator.zcodeCli().providerDir;
      return dir ? readZcode(path.join(dir, 'zcode-builtin.json')) : { source: null, error: null, models: [] };
    },
    antigravity: () => {
      if (!locator.hasBundledServer) return { source: null, error: '此系统不检测', models: [] };
      const server = locator.antigravityServer();
      return server ? readAntigravity(server) : { source: null, error: null, models: [] };
    },
    // noCatalog：这一端本来就没有可只读解析的清单（不是读取失败），向导据此写说明
    gemini: () => ({ source: null, error: 'Gemini 没有可只读解析的模型清单（看板不执行 agy models 去取）；模型名留空即用 Gemini 的默认模型', noCatalog: true, models: [] }),
  };
}
