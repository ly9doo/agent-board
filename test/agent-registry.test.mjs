/**
 * agent-registry.mjs 自测：node --test test/
 * 注册表是纯数据，不读任何文件；这里只核对形状与规范化规则。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_CAPABILITIES, AGENT_KEYS, AGENT_LABELS, ERROR_CODES, SESSION_KINDS, TASK_KEYS,
  isKnownAgent, normalizeAgentKey,
} from '../agent-registry.mjs';

test('agent-registry: 四个已知 Agent（Antigravity / Codex / ZCode / Gemini），顺序固定，每一项标签与能力齐全且冻结', () => {
  assert.deepEqual([...AGENT_KEYS], ['antigravity', 'codex', 'zcode', 'gemini']);
  assert.deepEqual(Object.keys(AGENT_LABELS), [...AGENT_KEYS]);
  assert.deepEqual(Object.keys(AGENT_CAPABILITIES), [...AGENT_KEYS], '能力表与注册表一一对应，不多不少');
  assert.deepEqual([...TASK_KEYS], ['implement', 'debug', 'review']);
  assert.deepEqual([...SESSION_KINDS], ['conversation', 'thread', 'session']);
  assert.ok(Object.isFrozen(AGENT_KEYS) && Object.isFrozen(AGENT_LABELS) && Object.isFrozen(AGENT_CAPABILITIES));
  for (const key of AGENT_KEYS) {
    const cap = AGENT_CAPABILITIES[key];
    assert.equal(cap.label, AGENT_LABELS[key], `${key}：能力表里的标签与标签表一致`);
    assert.equal(cap.primary, true, `${key}：四端都能当主 Agent，Gemini 不设特殊规则`);
    assert.equal(typeof cap.target, 'boolean', `${key}：要写明能不能作为派发目标`);
    assert.ok(['plugin', 'skills', 'mcp'].includes(cap.entry), `${key}：当主 Agent 时的派发入口只有这三种`);
    assert.equal(typeof cap.probe, 'boolean');
    assert.ok(Object.isFrozen(cap));
    if (cap.target) {
      assert.ok(cap.protocol && SESSION_KINDS.includes(cap.sessionKind), `${key}：可派发就要写明原生协议与会话类型`);
    } else {
      assert.equal(cap.protocol, null, `${key}：不可派发就没有原生协议`);
      assert.equal(cap.sessionKind, null);
      assert.match(cap.note, /主 Agent/, `${key}：不可派发要说明仍可当主 Agent`);
    }
  }
});

test('agent-registry: Antigravity 没有原生建会话协议（只能当主 Agent）；Codex / ZCode 协议确定；Gemini 的目标能力要靠运行时探测', () => {
  assert.equal(AGENT_CAPABILITIES.antigravity.target, false);
  assert.equal(AGENT_CAPABILITIES.antigravity.probe, false);
  assert.equal(AGENT_CAPABILITIES.antigravity.entry, 'plugin', 'Antigravity 从插件目录读派发技能');
  assert.deepEqual([AGENT_CAPABILITIES.codex.protocol, AGENT_CAPABILITIES.codex.sessionKind, AGENT_CAPABILITIES.codex.entry], ['codex-app-server', 'thread', 'skills']);
  assert.deepEqual([AGENT_CAPABILITIES.zcode.protocol, AGENT_CAPABILITIES.zcode.sessionKind, AGENT_CAPABILITIES.zcode.entry], ['zcode-app-server', 'session', 'skills']);
  assert.deepEqual([AGENT_CAPABILITIES.gemini.protocol, AGENT_CAPABILITIES.gemini.sessionKind, AGENT_CAPABILITIES.gemini.entry, AGENT_CAPABILITIES.gemini.probe], ['gemini-acp', 'conversation', 'mcp', true]);
});

test('agent-registry: normalizeAgentKey 忽略大小写与首尾空白；不认识、空值、非字符串一律返回 null，不抛错也不改写', () => {
  assert.equal(normalizeAgentKey('Codex'), 'codex');
  assert.equal(normalizeAgentKey('  Gemini\n'), 'gemini');
  assert.equal(normalizeAgentKey('ZCODE'), 'zcode');
  for (const bad of ['nope', '', '   ', null, undefined, 0, {}, ['codex'], 'cod ex', '__proto__', 'constructor', 'tostring', 'hasownproperty']) {
    assert.equal(normalizeAgentKey(bad), null, JSON.stringify(bad) ?? String(bad));
  }
  assert.equal(normalizeAgentKey('codex'), 'codex');
  assert.equal(isKnownAgent('codex'), true);
  assert.equal(isKnownAgent('Gemini'), true);
  assert.equal(isKnownAgent('claude'), false, 'Claude Code 只接入约定，不是注册表里的 Agent');
  assert.equal(isKnownAgent(undefined), false);
});

test('agent-registry: 阻断原因码是封闭集合（适配器与统一闸门只能用这些），每个都有一句中文说明', () => {
  for (const required of ['cli_missing', 'protocol_unsupported', 'conversation_not_persisted', 'auth_unavailable', 'model_unavailable', 'native_session_missing', 'client_visibility_unconfirmed', 'adapter_missing', 'request_invalid', 'dispatch_failed', 'adapter_error']) {
    assert.match(ERROR_CODES[required] ?? '', /[\u4e00-\u9fa5]{4,}/, `${required} 要有中文说明`);
  }
  assert.ok(Object.isFrozen(ERROR_CODES));
  assert.equal(Object.keys(ERROR_CODES).length, new Set(Object.keys(ERROR_CODES)).size);
});
