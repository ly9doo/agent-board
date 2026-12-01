/**
 * 测试夹具：假 HOME 里的 Codex 桌面索引库（结构与只读核实的一致）与假 app-server 的位置。
 * 只在测试的假 HOME 下建库，不碰真实 ~/.codex。
 */
import fs from 'node:fs';
import path from 'node:path';

const sqlite = await import('node:sqlite').catch(() => null);
const DatabaseSync = sqlite?.DatabaseSync ?? null;

/** 假的 Codex app-server（test/fixtures/fake-codex-app-server.cjs）：经一个壳脚本当作假的 codex 命令行用。 */
export const FAKE_CODEX_SERVER = new URL('./fake-codex-app-server.cjs', import.meta.url);

/** 假 HOME 里的 Codex 桌面索引：rows 给什么就收录什么（缺省收录假服务端将要报的线程 ID）。
 *  同时建线程状态库（~/.codex/state_5.sqlite 的 threads：同一批线程 ID，未归档、没有父线程、工作区一致）——桌面列表的核实要两处都查到。没有 node:sqlite 时返回 null。 */
export function makeCodexIndex(home, workspaceDir, rows = [{}]) {
  if (!DatabaseSync) return null;
  const file = path.join(home, '.codex', 'sqlite', 'codex.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  const base = { host_id: 'local', thread_id: '11111111-1111-4111-8111-111111111111', display_title: 'TITLE-SECRET', source_created_at: 1, source_updated_at: 1, cwd: workspaceDir,
    source_kind: 'cli', source_detail: null, model_provider: null, git_branch: null, observation_sequence: 1, missing_candidate: 0, thread_source: 'user', source_recency_at: 1,
    pending_observed_title: 0, project_id: null, conversation_origin: null, trial_conversation_type: null, chatgpt_async_status: null };
  const columns = Object.keys(base);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE local_thread_catalog (${columns.map((name) => (name === 'missing_candidate' ? `${name} INTEGER NOT NULL` : `${name} TEXT`)).join(', ')}, PRIMARY KEY (host_id, thread_id))`);
  db.exec('CREATE TABLE local_thread_catalog_hosts (host_id TEXT, host_kind TEXT)');
  db.prepare('INSERT INTO local_thread_catalog_hosts VALUES (?, ?)').run('local', 'local');
  const insert = db.prepare(`INSERT INTO local_thread_catalog (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => ({ ...base, ...row })[name] ?? null));
  db.close();
  // 线程状态库：只建核实用到的结构列（与 desktop-index.mjs 的 CODEX_STATE_COLUMNS 一致），标题列放标记证明不会被读
  const stateFile = path.join(home, '.codex', 'state_5.sqlite');
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(stateFile + suffix, { force: true });
  const stateColumns = ['id', 'cwd', 'source', 'archived', 'thread_source', 'history_mode', 'attached_thread_parent_id', 'title'];
  const stateTypes = { id: 'TEXT PRIMARY KEY', cwd: 'TEXT NOT NULL', source: 'TEXT NOT NULL', archived: 'INTEGER NOT NULL DEFAULT 0', thread_source: 'TEXT', history_mode: "TEXT NOT NULL DEFAULT 'legacy'", attached_thread_parent_id: 'TEXT', title: "TEXT NOT NULL DEFAULT ''" };
  const state = new DatabaseSync(stateFile);
  state.exec(`CREATE TABLE threads (${stateColumns.map((name) => `${name} ${stateTypes[name]}`).join(', ')})`);
  const insertState = state.prepare(`INSERT INTO threads (${stateColumns.join(', ')}) VALUES (${stateColumns.map(() => '?').join(', ')})`);
  for (const row of rows) {
    insertState.run(row.thread_id ?? base.thread_id, workspaceDir, 'cli', 0, 'user', 'legacy', null, 'TITLE-SECRET');
  }
  state.close();
  return file;
}
