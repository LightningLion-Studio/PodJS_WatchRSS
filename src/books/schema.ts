import {BOOK_READING_SCHEMA} from './reading-schema';
export const BOOK_INSTALL_SCHEMA=[
 // Disposable install receipts never replace a live package or reading state.
 `CREATE TABLE IF NOT EXISTS sync_book_install(binding TEXT PRIMARY KEY,header TEXT NOT NULL,header_offset INTEGER NOT NULL,validated_index INTEGER NOT NULL,validated_offset INTEGER NOT NULL,complete INTEGER NOT NULL DEFAULT 0,fingerprint TEXT,stage_index INTEGER NOT NULL DEFAULT 0,stage_offset INTEGER NOT NULL DEFAULT 0,stage_revision INTEGER NOT NULL DEFAULT -1)`,
 `CREATE TABLE IF NOT EXISTS sync_book_validation(binding TEXT NOT NULL,chapter_index INTEGER NOT NULL,chapter_hash TEXT NOT NULL,source_url TEXT NOT NULL,line_end INTEGER NOT NULL,PRIMARY KEY(binding,chapter_index))`,
];
/** Reinstall lifecycle-aware triggers before any startup data migration. */
export const BOOK_LIFECYCLE_SCHEMA=[
 `CREATE TABLE IF NOT EXISTS sync_book_display_titles(book_id TEXT NOT NULL REFERENCES sync_book_display(book_id) ON DELETE CASCADE,key TEXT NOT NULL,title TEXT NOT NULL,PRIMARY KEY(book_id,key))`,
 `CREATE TRIGGER IF NOT EXISTS sync_book_display_titles_reset AFTER UPDATE OF projection ON sync_book_display BEGIN
  DELETE FROM sync_book_display_titles WHERE book_id=NEW.book_id;END`,
 `CREATE TABLE IF NOT EXISTS sync_book_lifecycle_clock(book_id TEXT PRIMARY KEY REFERENCES sync_books(book_id) ON DELETE CASCADE,started_at INTEGER NOT NULL)`,
 `DROP TRIGGER IF EXISTS sync_book_local_chapter_delete`,
 `CREATE TRIGGER IF NOT EXISTS sync_book_local_chapter_delete BEFORE DELETE ON articles WHEN (SELECT remote FROM sync_book_context WHERE id=1)=0 BEGIN
 INSERT INTO sync_book_events(book_id,chapter_index,changed_at) SELECT book_id,chapter_index,max(CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),COALESCE((SELECT started_at+1 FROM sync_book_lifecycle_clock b WHERE b.book_id=sync_book_aliases.book_id),0)) FROM sync_book_aliases WHERE item_id=OLD.id
 ON CONFLICT(book_id,chapter_index) DO UPDATE SET changed_at=max(changed_at,excluded.changed_at);END`,
 `DROP TRIGGER IF EXISTS sync_book_local_whole_delete`,
 `CREATE TRIGGER IF NOT EXISTS sync_book_local_whole_delete BEFORE DELETE ON channels WHEN (SELECT remote FROM sync_book_context WHERE id=1)=0 BEGIN
 INSERT INTO sync_book_events(book_id,chapter_index,changed_at) SELECT DISTINCT m.book_id,0,max(CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),COALESCE((SELECT started_at+1 FROM sync_book_lifecycle_clock b WHERE b.book_id=m.book_id),0)) FROM sync_book_aliases m JOIN articles a ON a.id=m.item_id WHERE a.channel_id=OLD.id
 ON CONFLICT(book_id,chapter_index) DO UPDATE SET changed_at=max(changed_at,excluded.changed_at);END`,
 `CREATE TABLE IF NOT EXISTS sync_book_stage(book_id TEXT NOT NULL,package_sha256 TEXT NOT NULL,chapter_index INTEGER NOT NULL,book_article_id TEXT NOT NULL,wire_id TEXT NOT NULL,url TEXT NOT NULL,channel_url TEXT NOT NULL,channel_title TEXT NOT NULL,title TEXT NOT NULL,content TEXT,html TEXT,text TEXT NOT NULL,deleted INTEGER NOT NULL,existing_item INTEGER,chapter_hash TEXT NOT NULL,PRIMARY KEY(book_id,package_sha256,chapter_index))`,
];
/** R44 identity and original packages outlive physical chapter rows. */
export const BOOK_SCHEMA=[
 `CREATE TABLE IF NOT EXISTS sync_book_display(book_id TEXT PRIMARY KEY,projection TEXT NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS sync_books(book_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,chapter_count INTEGER NOT NULL,state_json TEXT NOT NULL,package_path TEXT,package_sha256 TEXT,package_bytes INTEGER,registration_complete INTEGER NOT NULL DEFAULT 0)`,
 `CREATE TRIGGER IF NOT EXISTS sync_book_identity_immutable BEFORE UPDATE OF fingerprint,chapter_count ON sync_books WHEN OLD.fingerprint!=NEW.fingerprint OR OLD.chapter_count!=NEW.chapter_count BEGIN SELECT RAISE(ABORT,'Book identity is immutable');END`,
 `CREATE TABLE IF NOT EXISTS sync_book_chapters(book_id TEXT NOT NULL REFERENCES sync_books(book_id),chapter_index INTEGER NOT NULL,article_id TEXT NOT NULL,item_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,url TEXT NOT NULL,chapter_hash TEXT NOT NULL,PRIMARY KEY(book_id,chapter_index))`,
 `CREATE TABLE IF NOT EXISTS sync_book_aliases(book_id TEXT NOT NULL REFERENCES sync_books(book_id),chapter_index INTEGER NOT NULL,article_id TEXT NOT NULL,item_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,url TEXT NOT NULL,channel_url TEXT NOT NULL,wire_identity INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(book_id,chapter_index,article_id))`,
 `CREATE INDEX IF NOT EXISTS sync_book_alias_item ON sync_book_aliases(item_id)`,
 `CREATE INDEX IF NOT EXISTS sync_book_alias_article ON sync_book_aliases(article_id)`,
 `CREATE INDEX IF NOT EXISTS sync_book_alias_url ON sync_book_aliases(url)`,
 `CREATE TABLE IF NOT EXISTS sync_book_reading(book_id TEXT NOT NULL,chapter_index INTEGER NOT NULL,state_json TEXT NOT NULL,is_read INTEGER NOT NULL,progress REAL NOT NULL,clock INTEGER NOT NULL,position INTEGER NOT NULL,hash TEXT NOT NULL,source TEXT NOT NULL,favorite_saved INTEGER,favorite_clock INTEGER,favorite_order INTEGER,favorite_source TEXT,favorite_source_order TEXT,watchLater_saved INTEGER,watchLater_clock INTEGER,watchLater_order INTEGER,watchLater_source TEXT,watchLater_source_order TEXT,PRIMARY KEY(book_id,chapter_index))`,
 `CREATE TABLE IF NOT EXISTS sync_book_events(book_id TEXT NOT NULL,chapter_index INTEGER NOT NULL,changed_at INTEGER NOT NULL,PRIMARY KEY(book_id,chapter_index))`,
 `CREATE TABLE IF NOT EXISTS sync_book_delete_members(book_id TEXT NOT NULL,chapter_index INTEGER NOT NULL,PRIMARY KEY(book_id,chapter_index))`,
 `CREATE TABLE IF NOT EXISTS sync_book_context(id INTEGER PRIMARY KEY CHECK(id=1),remote INTEGER NOT NULL)`,
 `INSERT OR IGNORE INTO sync_book_context VALUES(1,0)`,
 ...BOOK_LIFECYCLE_SCHEMA,
 ...['sync_books','sync_book_reading','sync_book_events'].flatMap(table=>['INSERT','UPDATE','DELETE'].map(operation=>`CREATE TRIGGER IF NOT EXISTS sync_book_revision_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table} ${operation==='UPDATE'&&table!=='sync_book_events'?'WHEN OLD.state_json IS NOT NEW.state_json':''} BEGIN UPDATE sync_library_revision SET revision=revision+1 WHERE id=1;END`)),
 `CREATE TABLE IF NOT EXISTS sync_book_parts(book_id TEXT NOT NULL,package_sha256 TEXT NOT NULL,fingerprint TEXT NOT NULL,byte_count INTEGER NOT NULL,chunk_count INTEGER NOT NULL,chunk_index INTEGER NOT NULL,path TEXT NOT NULL,PRIMARY KEY(book_id,package_sha256,chunk_index))`,
 `CREATE INDEX IF NOT EXISTS sync_saved_states_item ON sync_saved_states(item_id)`,
 `CREATE INDEX IF NOT EXISTS articles_sync_order ON articles(fetched_at DESC,id DESC)`,
 ...BOOK_INSTALL_SCHEMA,
 ...BOOK_READING_SCHEMA,
];


// Installed lazily with a one-time backfill of unfinished v1 packages.
export const BOOK_PART_RECEIPT_SCHEMA=[
 `CREATE TABLE IF NOT EXISTS sync_book_part_receipts(
  book_id TEXT NOT NULL,package_sha256 TEXT NOT NULL,fingerprint TEXT NOT NULL,
  byte_count INTEGER NOT NULL,chunk_count INTEGER NOT NULL,received INTEGER NOT NULL CHECK(received>=0),
  PRIMARY KEY(book_id,package_sha256))`,
 `INSERT OR IGNORE INTO sync_book_part_receipts
  SELECT book_id,package_sha256,CASE WHEN min(fingerprint)=max(fingerprint) AND min(byte_count)=max(byte_count)
   AND min(chunk_count)=max(chunk_count) THEN min(fingerprint) ELSE '' END,min(byte_count),min(chunk_count),count(*)
  FROM sync_book_parts GROUP BY book_id,package_sha256`,
 `CREATE TRIGGER IF NOT EXISTS sync_book_part_receipt_insert AFTER INSERT ON sync_book_parts BEGIN
  INSERT INTO sync_book_part_receipts VALUES(NEW.book_id,NEW.package_sha256,NEW.fingerprint,NEW.byte_count,NEW.chunk_count,1)
  ON CONFLICT(book_id,package_sha256) DO UPDATE SET received=CASE
   WHEN fingerprint=NEW.fingerprint AND byte_count=NEW.byte_count AND chunk_count=NEW.chunk_count THEN received+1
   ELSE NULL END;
 END`,
 `CREATE TRIGGER IF NOT EXISTS sync_book_part_receipt_delete AFTER DELETE ON sync_book_parts BEGIN
  UPDATE sync_book_part_receipts SET received=received-1 WHERE book_id=OLD.book_id AND package_sha256=OLD.package_sha256;
  DELETE FROM sync_book_part_receipts WHERE book_id=OLD.book_id AND package_sha256=OLD.package_sha256 AND received=0;
 END`,
 `CREATE TRIGGER IF NOT EXISTS sync_book_part_receipt_immutable BEFORE UPDATE ON sync_book_parts BEGIN
  SELECT RAISE(ABORT,'book_request_invalid');
 END`,
];
