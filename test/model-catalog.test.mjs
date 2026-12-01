/**
 * model-catalog.mjs 自测：node --test test/
 * 全部在临时主目录里用伪造的清单文件与应用包进行，不读真实的 ~/.codex 与应用包。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelCatalog } from '../model-catalog.mjs';
import { createLocator } from '../locate.mjs';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** 与 model-catalog.mjs 里程序文件分段读取的段长一致。 */
const SCAN_CHUNK = 4 << 20;

test('model-catalog: Codex 客户端缓存的清单——只取模型元数据，隐藏的不列，账号标识不输出', () => {
  const home = tempDir('agent-board-catalog-');
  try {
    const locator = createLocator({ home, env: {}, platform: 'linux', appRoots: [] });
    assert.deepEqual(createModelCatalog({ home, locator }).codex(), { source: null, error: null, models: [] }, '没有清单文件时为空，不报错');

    const file = path.join(home, '.codex', 'models_cache.json');
    writeFile(file, JSON.stringify({
      fetched_at: '2026-11-20T00:00:00Z', etag: 'W/"abc"', client_version: '0.1.2', identity: 'ACCOUNT-IDENTITY-MUST-NOT-LEAK',
      models: [
        { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'list', default_reasoning_level: null, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], context_window: 272000, priority: 2 },
        { slug: 'gpt-6.1-sol', display_name: '', visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }], context_window: 500000, priority: 1, extra: 'WHATEVER-MUST-NOT-LEAK' },
        { slug: 'codex-auto-review', display_name: 'auto review MUST-NOT-LEAK', visibility: 'hide', priority: 0 },
        { slug: '', display_name: 'no slug' },
      ],
    }));
    const seen = [];
    const catalog = createModelCatalog({ home, locator, readGuard: (target) => seen.push(target) });
    const result = catalog.codex();
    assert.deepEqual(result.models, [
      { id: 'gpt-6.1-sol', name: 'gpt-6.1-sol', effort: 'low', levels: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 500000, order: 1, origins: [] },
      { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', effort: null, levels: ['low', 'high'], contextWindow: 272000, order: 2, origins: [] },
    ]);
    assert.deepEqual([result.error, result.source.label, result.source.at], [null, 'Codex 客户端缓存的模型清单', Date.parse('2026-11-20T00:00:00Z')]);
    assert.equal(result.source.path, file);
    assert.equal(/MUST-NOT-LEAK/.test(JSON.stringify(result)), false);

    // 文件没变时复用结果（不再读）；变了才重读；读不出来、过大时如实说明原因
    assert.equal(catalog.codex(), result);
    assert.deepEqual(seen, [file]);
    writeFile(file, JSON.stringify({ models: [{ slug: 'gpt-new' }] }));
    assert.deepEqual(catalog.codex().models.map((model) => model.id), ['gpt-new']);
    assert.equal(seen.length, 2);
    writeFile(file, '{ broken');
    assert.deepEqual([catalog.codex().error, catalog.codex().models], ['清单文件无法解析', []]);
    writeFile(file, ' '.repeat((8 << 20) + 1));
    assert.deepEqual([catalog.codex().error, catalog.codex().source.label], ['清单文件过大，未读取', 'Codex 客户端缓存的模型清单']);
    writeFile(file, JSON.stringify({ models: [{ slug: 'gpt-new' }] }));
    const guarded = createModelCatalog({ home, locator, readGuard: () => { throw new Error('拒绝'); } });
    assert.equal(guarded.codex().error, '清单文件读取失败', '统一拦截拒绝时按读取失败处理');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('model-catalog: ZCode 应用包内置的清单——只列启用的模型，提供它的模板名合并去重', () => {
  const home = tempDir('agent-board-catalog-');
  try {
    const apps = path.join(home, 'Applications');
    const app = path.join(apps, 'ZCode.app');
    writeFile(path.join(app, 'Contents', 'Resources', 'glm', 'zcode.cjs'), '// stub\n');
    const provider = path.join(app, 'Contents', 'Resources', 'config', 'provider');
    const file = path.join(provider, 'zcode-builtin.json');
    writeFile(file, JSON.stringify({
      revision: 28,
      secret: 'MUST-NOT-LEAK',
      config: {
        modelConfigRules: {
          templateModelRules: [
            { modelId: 'glm-5.4', templateId: 't-zai', config: { enabled: true } },
            { modelId: 'glm-5.4', templateId: 't-bigmodel', config: {} },
            { modelId: 'kimi-k2', templateId: 't-kimi', config: { enabled: false } },
            { modelId: 'glm-no-config', templateId: 't-kimi' },
            { modelId: '', templateId: 't-zai' },
          ],
          builtinProviderModelRules: [{ modelId: 'glm-5.4', providerId: 'p-start' }],
        },
        providerConfigRules: {
          templateRules: [
            { templateId: 't-zai', templateNameMap: { 'zh-CN': 'Z.ai Coding Plan', 'en-US': 'Z.ai Coding Plan EN' } },
            { templateId: 't-bigmodel', templateNameMap: { 'en-US': 'BigModel Coding Plan' } },
            { templateId: 't-kimi', templateNameMap: { 'zh-CN': 'Kimi' } },
          ],
          providerRules: [{ providerId: 'p-start', providerName: 'Z.AI Start Plan' }],
        },
      },
    }));
    const locator = createLocator({ home, env: {}, platform: 'darwin', appRoots: [apps] });
    const catalog = createModelCatalog({ home, locator });
    const result = catalog.zcode();
    assert.deepEqual(result.models, [
      { id: 'glm-5.4', name: 'glm-5.4', effort: null, levels: [], contextWindow: null, order: 1, origins: ['Z.ai Coding Plan', 'BigModel Coding Plan', 'Z.AI Start Plan'] },
      { id: 'glm-no-config', name: 'glm-no-config', effort: null, levels: [], contextWindow: null, order: 2, origins: ['Kimi'] },
    ], '停用的不列，enabled 缺省视为启用，提供它的模板越多越靠前');
    assert.deepEqual(result.source, { path: file, label: 'ZCode 应用包内置的模型清单', at: null, revision: 28 });
    assert.equal(result.error, null);
    assert.equal(/MUST-NOT-LEAK/.test(JSON.stringify(result)), false);

    writeFile(file, '{ broken');
    assert.deepEqual([catalog.zcode().error, catalog.zcode().models], ['清单文件无法解析', []]);
    assert.deepEqual(createModelCatalog({ home, locator: createLocator({ home, env: {}, platform: 'darwin', appRoots: [] }) }).zcode(), { source: null, error: null, models: [] }, '没有应用包时为空');
    assert.deepEqual(createModelCatalog({ home, locator: createLocator({ home, env: {}, platform: 'linux', appRoots: [] }) }).zcode(), { source: null, error: null, models: [] }, '其它系统上找不到应用包也一样');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('model-catalog: Antigravity 的模型从应用包的程序文件里取，id 必须真实存在；跨段边界的名字也认得出', () => {
  const home = tempDir('agent-board-catalog-');
  try {
    const apps = path.join(home, 'Applications');
    const bin = path.join(apps, 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server');
    const filler = 'x'.repeat(SCAN_CHUNK - 12);
    writeFile(bin, [
      'xx Gemini 4 Hydrogen (High) yy',
      'zz Gemini 4 Hydrogen (Low) yy',
      'Claude Opus 5.5 (Max)',
      'Claude Sonnet 5 (Low)',
      'Gemini 4 Orchestrator (Orchestrator)',
      'Gemini 4 Hydrogen (High)',
      // 这个显示名正好跨过段的边界（前 12 个字符在上一段）
      `${filler}Claude Sonnet 9 (Low)`,
      '\0gemini-4-hydrogen-high\0gemini-4-hydrogen-low\0claude-opus-5-5-max\0claude-sonnet-9-low\0',
    ].join('\0'));
    const locator = createLocator({ home, env: {}, platform: 'darwin', appRoots: [apps] });
    const seen = [];
    const catalog = createModelCatalog({ home, locator, readGuard: (target) => seen.push(target) });
    const result = catalog.antigravity();
    assert.deepEqual(result.models, [
      { id: 'claude-sonnet-9-low', name: 'Claude Sonnet 9', effort: 'low', levels: ['low'], contextWindow: null, order: 1, origins: [] },
      { id: 'claude-opus-5-5-max', name: 'Claude Opus 5.5', effort: 'max', levels: ['max'], contextWindow: null, order: 2, origins: [] },
      { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen', effort: 'high', levels: ['high'], contextWindow: null, order: 3, origins: [] },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen', effort: 'low', levels: ['low'], contextWindow: null, order: 4, origins: [] },
    ], '推得出但程序文件里不存在的 id 不列，不是可选档位的名字不列，重复的名字只算一次；版本新的在前');
    assert.deepEqual([result.error, result.source.label, result.source.path], [null, 'Antigravity 应用包内置的模型清单', bin]);
    assert.deepEqual(seen, [bin], '读之前经过统一拦截');
    assert.equal(catalog.antigravity(), result, '文件没变时复用结果');

    assert.deepEqual(createModelCatalog({ home, locator: createLocator({ home, env: {}, platform: 'linux', appRoots: [apps] }) }).antigravity(), { source: null, error: '此系统不检测', models: [] });
    assert.deepEqual(createModelCatalog({ home, locator: createLocator({ home, env: {}, platform: 'darwin', appRoots: [] }) }).antigravity(), { source: null, error: null, models: [] }, '没有应用包时为空');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('model-catalog（Windows）：ZCode 与 Antigravity 的内置清单都在安装目录下读，路径由 locate.mjs 给出', () => {
  const home = tempDir('agent-board-catalog-');
  try {
    const local = path.join(home, 'Local');
    const programs = path.join(local, 'Programs');
    const zcodeBuiltin = path.join(programs, 'ZCode', 'resources', 'config', 'provider', 'zcode-builtin.json');
    writeFile(path.join(programs, 'ZCode', 'resources', 'glm', 'zcode.cjs'), '// stub\n');
    writeFile(zcodeBuiltin, JSON.stringify({
      revision: 3,
      config: {
        modelConfigRules: { templateModelRules: [{ modelId: 'glm-5.4', templateId: 't-plan' }] },
        providerConfigRules: { templateRules: [{ templateId: 't-plan', templateNameMap: { 'zh-CN': '智谱 Coding Plan' } }] },
      },
    }));
    const bin = path.join(programs, 'Antigravity', 'resources', 'bin', 'language_server.exe');
    writeFile(bin, ['xx Gemini 4 Hydrogen (High) yy', 'Claude Opus 5.5 (Max)', '\0gemini-4-hydrogen-high\0'].join('\0'));
    const catalog = createModelCatalog({ home, locator: createLocator({ home, platform: 'win32', env: { LOCALAPPDATA: local } }) });
    assert.deepEqual([catalog.zcode().models.map((model) => [model.id, model.origins]), catalog.zcode().source.path, catalog.zcode().error], [[['glm-5.4', ['智谱 Coding Plan']]], zcodeBuiltin, null]);
    assert.deepEqual([catalog.antigravity().models.map((model) => model.id), catalog.antigravity().source.path, catalog.antigravity().error], [['gemini-4-hydrogen-high'], bin, null], '程序文件里不存在的 id（claude-opus-5-5-max）不列');
    // 安装目录不存在时如实为空，不报错
    const empty = createModelCatalog({ home, locator: createLocator({ home, platform: 'win32', env: {} }) });
    assert.deepEqual([empty.zcode(), empty.antigravity()], [{ source: null, error: null, models: [] }, { source: null, error: null, models: [] }]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('model-catalog: Gemini 没有可只读解析的模型清单——如实返回空与原因，不执行 agy models，也不把日志里的代码路径当成模型名', () => {
  const home = tempDir('agent-board-catalog-');
  try {
    const reads = [];
    const locator = createLocator({ home, env: {}, platform: 'darwin', appRoots: [] });
    const gemini = createModelCatalog({ home, locator, readGuard: (file) => reads.push(file) }).gemini();
    assert.deepEqual([gemini.source, gemini.models], [null, []]);
    assert.match(gemini.error, /只读/, '空清单要说明原因：看板不执行命令去拉清单');
    assert.equal(gemini.noCatalog, true, '标明这一端本来就没有清单（不是读取失败）');
    assert.deepEqual(reads, [], '不读任何文件');
    // 与 Antigravity 互不影响：Gemini 这一维为空不改变 Antigravity 的清单
    const catalog = createModelCatalog({ home, locator });
    assert.deepEqual(catalog.antigravity(), { source: null, error: null, models: [] });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
