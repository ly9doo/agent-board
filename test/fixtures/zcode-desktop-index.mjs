/**
 * 测试夹具：假 HOME 里的 ZCode 桌面索引库（结构与只读核实的一致）与假 app-server 的位置。
 * 只在测试的假 HOME 下建库，不碰真实 ~/.zcode。
 */
import fs from 'node:fs';
import path from 'node:path';

const sqlite = await import('node:sqlite').catch(() => null);
const DatabaseSync = sqlite?.DatabaseSync ?? null;

/** 假的 ZCode app-server（test/fixtures/fake-zcode-app-server.cjs）：复制成假的 zcode.cjs 用。 */
export const FAKE_ZCODE_SERVER = new URL('./fake-zcode-app-server.cjs', import.meta.url);

/** 假 HOME 里的 ZCode 桌面索引：rows 给什么就收录什么（缺省收录假服务端报的 sess_fake_1）。没有 node:sqlite 时返回 null。 */
export function makeZcodeIndex(home, workspaceDir, rows = [{}]) {
  if (!DatabaseSync) return null;
  const file = path.join(home, '.zcode', 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  const base = { workspace_key: 'k', workspace_path: workspaceDir, workspace_identity: null, task_id: 'sess_fake_1', title: 'TITLE-SECRET', task_status: 'completed', provider: 'TITLE-SECRET', mode: 'build', model: 'TITLE-SECRET',
    migration_source: null, forked_from_task_id: null, created_at: 1, updated_at: 1, unread_at: null, last_unread_at: null, pinned: 0, archived: 0, deleted: 0, title_overridden: 0,
    meta_json: '{}', searchable_text: '', cron_automation_id: null, off_peak_task_id: null, host_id: 'local', root_path: null, project_id: null, execution_directories: null,
    sort_order: null, cli_title: null, handoff_pending: 0, cli_title_source: null, cli_created_at: null, cli_updated_at: null, cli_last_outcome: null, cli_deleted: null, worktree_root: null };
  const columns = Object.keys(base);
  const integers = new Set(['created_at', 'updated_at', 'unread_at', 'last_unread_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'handoff_pending', 'sort_order', 'cli_created_at', 'cli_updated_at', 'cli_deleted']);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE tasks (${columns.map((name) => `${name} ${integers.has(name) ? 'INTEGER' : 'TEXT'}${['workspace_key', 'workspace_path', 'task_id', 'mode', 'created_at', 'updated_at', 'pinned', 'archived', 'deleted', 'title_overridden', 'meta_json', 'searchable_text'].includes(name) ? ' NOT NULL' : ''}`).join(', ')}, PRIMARY KEY (workspace_key, task_id))`);
  const insert = db.prepare(`INSERT INTO tasks (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of rows) insert.run(...columns.map((name) => ({ ...base, ...row })[name] ?? null));
  db.close();
  return file;
}
