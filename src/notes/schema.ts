import type {SqlDatabase,SqlParams} from '../core/types';
import {memoizeSchemaInit,missingDdlStatements} from '../core/schema-memo';
import {normalizeStoredNoteConflicts} from './conflict-migration';

const MEMO_SCHEMA: { sql: string; params?: SqlParams }[] = [
  { sql: `CREATE TABLE IF NOT EXISTS memo_notes (note_id TEXT PRIMARY KEY, folder_id TEXT, title TEXT NOT NULL, markdown TEXT NOT NULL, plain_text TEXT NOT NULL, content_hash TEXT NOT NULL, base_content_hash TEXT NOT NULL, base_markdown TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, modified_by TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER NOT NULL DEFAULT 0)` },
  { sql: "CREATE TABLE IF NOT EXISTS note_confirmed_bases(note_id TEXT NOT NULL,hash TEXT NOT NULL,through_ms INTEGER NOT NULL,PRIMARY KEY(note_id,hash))" },
  { sql: "CREATE TABLE IF NOT EXISTS note_transfer_receipts(transfer_key TEXT PRIMARY KEY,applied INTEGER NOT NULL)" },
  { sql: `CREATE INDEX IF NOT EXISTS memo_notes_folder_deleted_pinned_updated ON memo_notes(folder_id,deleted,pinned,updated_at)` },
  { sql: `CREATE INDEX IF NOT EXISTS memo_notes_content_hash ON memo_notes(content_hash)` },
  { sql: `CREATE TABLE IF NOT EXISTS memo_folders (folder_id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL, updated_at INTEGER NOT NULL, modified_by TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER NOT NULL DEFAULT 0)` },
  { sql: `CREATE INDEX IF NOT EXISTS memo_folders_deleted_sort ON memo_folders(deleted,sort_order)` },
];
const memoSchemaReady = new WeakMap<object, Promise<void>>();

export async function initializeMemoSchema(db: Pick<SqlDatabase,'query'|'transaction'>): Promise<void> {
  await memoizeSchemaInit(memoSchemaReady, db, async () => {
    const missing = await missingDdlStatements(db, MEMO_SCHEMA.map(s => s.sql));
    if (missing.length) await db.transaction(missing.map(sql => ({ sql })));
  });
  await normalizeStoredNoteConflicts(db);
}
