import {watchMaterializer} from '../../src/sync-v2/materializer';
import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {unhex} from '@podjs/framework/crypto';
import {BOOK_SCHEMA} from '../../src/books/schema';
import {initializeSchema} from '../../src/core/schema';
import {AppLogger, installAppLogger} from '../../src/logs/app-logger';
import {memoPlainText, memoTitle, notePreviewPlainText, stripMarkdownLinks} from '../../src/notes/text';
import {phoneNotePlainText} from '../../src/notes/phone-text';
import {initializeMemoSchema} from '../../src/notes/schema';
import {readReaderBody} from '../../src/reader/body-state';
import {ImportedTextStore} from '../../src/reader/imported-text';
import {watchTitleLines} from '../../src/reader/measured-text';
import {businessRevision, installBusinessRevision} from '../../src/sync-v2/business-revision';
import {businessIntents, watchHlc, type V2MetadataRow} from '../../src/sync-v3/business-model';
import {WatchV3Business} from '../../src/sync-v3/business-sync';
import {readSyncV3PendingBookChapter} from '../../src/sync-v3/book-reader';
import {canonical, context, utf8} from '../../src/sync-v3/crypto';
import {flushOps, type Intent, type Projection} from '../../src/sync-v3/engine';
import {SyncV3Error, type Status, type SyncV3Http} from '../../src/sync-v3/http';
import {stageNoteBody} from '../../src/sync-v3/note-body';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {clampReaderTitle, MAX_READER_TITLE_CHARS} from '../../src/ui/reader-title';
import {crypto} from './crypto-fixture';
import fixture from './golden-vectors-v3.json';

const vectors = Object.fromEntries(fixture.vectors.map(v => [v.id, v])) as Record<string, {input: any; expected: any}>;
const seed = vectors['TV-01'].input;
const accountKeyV1 = unhex(seed.accountKeyHex);
const ctx = context(crypto, seed.accountId, async v => v === 1 ? accountKeyV1 : undefined);
const libId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const baseStatus: Status = {
  protocolVersion: 3, accountId: ctx.accountId, libraryId: libId, headSeq: '10',
  retentionFloor: '1', activeKeyVersion: 1, writable: true, migrationState: 'v3_ready',
};
const cipher = {
  seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value),
};
const defaultConflictOptions = () => ({
  copyId: async () => 'note-copy-1',
  itemTimes: async () => ({}),
  references: async () => ({}),
});

function createDb() {
  const sql = new Database();
  const db = {
    query: async (statement: string, params: readonly unknown[] = []) =>
      sql.query(statement).all(...params as any[]) as Record<string, unknown>[],
    execute: async (statement: string, params: readonly unknown[] = []) => {
      sql.query(statement).run(...params as any[]);
    },
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      sql.transaction(() => statements.forEach(({sql: statement, params}) => sql.query(statement).run(...(params ?? []) as any[])))();
    },
  };
  return {sql, db};
}

async function initBusinessDb() {
  const {sql, db} = createDb();
  await initializeSchema(db as any);
  await initializeMemoSchema(db as any);
  await db.transaction(BOOK_SCHEMA.map(statement => ({sql: statement})));
  await db.execute(
    'CREATE TABLE IF NOT EXISTS article_register_state(article_id TEXT PRIMARY KEY,item_id INTEGER,body_pending INTEGER NOT NULL DEFAULT 0,state_json TEXT NOT NULL,raw_json TEXT NOT NULL)',
  );
  await db.execute('CREATE TABLE IF NOT EXISTS sync_local_identity(id INTEGER PRIMARY KEY,device_id TEXT NOT NULL,source_device_id TEXT NOT NULL)');
  await db.execute("INSERT OR IGNORE INTO sync_local_identity VALUES(1,'watch','watch')");
  await installBusinessRevision(db as any);
  return {sql, db};
}

test('Issue 1: readSyncV3PendingBookChapter resolves missing item_id alias via url/watchrss URL/normalized shelf title and logs diagnostics', async () => {
  const {sql, db} = await initBusinessDb();
  const store = new ImportedTextStore({stat: async () => ({file: false, size: 0}), read: async () => new Uint8Array()});
  const bookIdByUrl = 'a'.repeat(64);
  const bookIdByTitle = 'b'.repeat(64);
  const bookIdByAliasUrl = 'c'.repeat(64);
  const warnings: string[] = [];
  const logger = new AppLogger(
    {read: async () => '', write: async () => {}, append: async () => {}, delete: async () => {}} as any,
    () => new Date(1_735_689_600_000),
    (level, line) => { if (level === 'W') warnings.push(line); },
  );
  installAppLogger(logger);

  try {
    // Case A: sync_book_aliases has item_id=NULL, resolved via url/dedup_key
    const linkA = 'https://watchrss.local/import-txt-novel/book-a/chapter/12';
    sql.run("INSERT INTO channels(id,url,title,created_at) VALUES(101,'https://watchrss.local/import-txt-novel/book-a','Book A',0)");
    sql.run('INSERT INTO articles(id,channel_id,title,content,description,link,dedup_key,fetched_at) VALUES(2001,101,?,?,?,?,?,0)',
      ['第12章', null, 'excerpt', linkA, 'alias-a-12']);
    sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,50,?,1)',
      [bookIdByAliasUrl, '1'.repeat(64), '{}']);
    sql.run('INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES(?,12,?,NULL,?,?)',
      [bookIdByAliasUrl, 'alias-a-12', linkA, 'https://watchrss.local/import-txt-novel/book-a']);
    sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('alias-a-12',2001,1,'{}','{}')");

    let requestedA = '';
    const resA = await readReaderBody(db as any, store, '2001', linkA, async () => null, 'excerpt',
      itemId => readSyncV3PendingBookChapter(db, itemId, async () => ({
        chapter: async id => {
          requestedA = id;
          return {id, title: '第12章', content: '正文A', rawContent: '', contentBlocks: [{type: 'text', text: '正文A', style: 'body'}]};
        },
      })));
    expect(requestedA).toBe(`sync3:${bookIdByAliasUrl}:12`);
    expect(resA.content).toBe('正文A');

    // Case B: no sync_book_aliases row at all, resolved via watchrss://book/<id> channel URL + /chapter/2299
    const linkB = `watchrss://book/${bookIdByUrl}/chapter/2299`;
    sql.run(`INSERT INTO channels(id,url,title,created_at) VALUES(102,'watchrss://book/${bookIdByUrl}','测试小说B',0)`);
    sql.run('INSERT INTO articles(id,channel_id,title,content,description,link,dedup_key,fetched_at) VALUES(2002,102,?,?,?,?,?,0)',
      ['第2299章', null, 'excerpt', linkB, 'ch-2299']);
    sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('ch-2299',2002,1,'{}','{}')");

    let requestedB = '';
    const resB = await readSyncV3PendingBookChapter(db, 2002, async () => ({
      chapter: async id => {
        requestedB = id;
        return {id, title: '第2299章', content: '正文B', rawContent: '', contentBlocks: [{type: 'text', text: '正文B', style: 'body'}]};
      },
    }));
    expect(requestedB).toBe(`sync3:${bookIdByUrl}:2299`);
    expect(resB?.content).toBe('正文B');

    // Case C: legacy alias missing (or points to un-synced book), resolved via Sync v3 shelf normalized title (《开局地摊卖大力》)
    const linkC = 'https://watchrss.local/import-txt-novel/legacy-dali/chapter/2776';
    sql.run("INSERT INTO channels(id,url,title,created_at) VALUES(103,'https://watchrss.local/import-txt-novel/legacy-dali','《开局地摊卖大力》.txt',0)");
    sql.run('INSERT INTO articles(id,channel_id,title,content,description,link,dedup_key,fetched_at) VALUES(2003,103,?,?,?,?,?,0)',
      ['第2776章', null, 'excerpt', linkC, 'dali-2776']);
    sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('dali-2776',2003,1,'{}','{}')");

    let requestedC = '';
    const resC = await readSyncV3PendingBookChapter(db, 2003, async () => ({
      shelf: async () => [{id: `sync3:${bookIdByTitle}`, title: '开局地摊卖大力', url: `https://watchrss.local/import-txt-novel/sync3-${bookIdByTitle}`}],
      chapter: async id => {
        requestedC = id;
        return {id, title: '第2776章', content: '地摊卖大力正文', rawContent: '', contentBlocks: [{type: 'text', text: '地摊卖大力正文', style: 'body'}]};
      },
    }));
    expect(requestedC).toBe(`sync3:${bookIdByTitle}:2776`);
    expect(resC?.content).toBe('地摊卖大力正文');

    // Case D: cloud book genuinely lacks blobs -> returns null and logs diagnostic warning
    warnings.length = 0;
    const resD = await readSyncV3PendingBookChapter(db, 2003, async () => ({
      shelf: async () => [{id: `sync3:${bookIdByTitle}`, title: '开局地摊卖大力', url: `https://watchrss.local/import-txt-novel/sync3-${bookIdByTitle}`}],
      chapter: async () => { throw Error('book_body_unavailable'); },
    }));
    expect(resD).toBeNull();
    expect(warnings.some(line => line.includes('book_body_unavailable') && line.includes('item=2003'))).toBe(true);
  } finally {
    installAppLogger(undefined);
    sql.close();
  }
});

test('Fable P1-24: capture defers bad note (missing attachment) and oversized channel_cursor (>256 exceptions) without blocking sibling entities or checkpoint', async () => {
  // Part 1: channel_cursor > 256 exceptions deferred while healthy sibling cursor still yields
  const rows: V2MetadataRow[] = [
    {kind: 'source', id: 'src-bad', deleted: false, value: {url: 'https://example.com/bad.xml', title: 'Bad Feed', createdAt: 1000, updatedAt: 1000}},
    {kind: 'source', id: 'src-ok', deleted: false, value: {url: 'https://example.com/ok.xml', title: 'OK Feed', createdAt: 1000, updatedAt: 1000}},
    {kind: 'article', id: 'ok-art-1', deleted: false, value: {rssSourceUrl: 'https://example.com/ok.xml', isRead: true, readingPositionChangedAt: 2000, importedAt: 1500}},
  ];
  // 260 read items with timestamp 0 -> all 260 become extraReadItemIds (> 256 limit)
  for (let i = 0; i < 260; i++) {
    rows.push({
      kind: 'article', id: `bad-art-${i}`, deleted: false,
      value: {rssSourceUrl: 'https://example.com/bad.xml', isRead: true, readingPositionChangedAt: 2000 + i, importedAt: 0},
    });
  }
  const deferredCursors: {entityType: string; entityId: string; reason: string}[] = [];
  const emitted: Intent[] = [];
  for await (const intent of businessIntents(ctx, 'watch', (async function* () { yield* rows; })(), false, undefined, rec => {
    deferredCursors.push(rec);
  })) {
    emitted.push(intent);
  }
  expect(deferredCursors.length).toBe(1);
  expect(deferredCursors[0].entityType).toBe('channel_cursor');
  expect(deferredCursors[0].reason).toBe('client_cursor_exception_limit');
  expect(emitted.filter(i => i.entityType === 'channel_cursor').length).toBe(1);

  // Part 2: WatchV3Business.capture() defers note with missing attachment, captures healthy sibling note, and advances adoption checkpoint
  const {sql, db} = await initBusinessDb();
  try {
    const store = new WatchSyncV3Store(db, 'p1-24-capture', cipher, async () => new Uint8Array());
    const blobs = new Map<string, Uint8Array>();
    const api = {
      setBlobTransport() {},
      async checkBlobs(_lib: string, cids: string[]) { return {present: [], missing: cids.filter(c => !blobs.has(c))}; },
      async putBlob(_lib: string, id: string, bytes: Uint8Array) { blobs.set(id, bytes); return {status: 200, headers: {}, body: new Uint8Array()}; },
      async blob(id: string) {
        const wire = blobs.get(id);
        if (!wire) throw new SyncV3Error(404, 'blob_missing');
        return wire;
      },
    } as unknown as SyncV3Http;

    sql.run(
      "INSERT INTO memo_notes(note_id,folder_id,title,markdown,plain_text,content_hash,base_content_hash,base_markdown,pinned,created_at,updated_at,modified_by,deleted,deleted_at) VALUES(?,NULL,?,?,?,?,?,?,0,1000,2000,'watch',0,0)",
      ['note-bad', 'Bad Note', '![missing](assets/asset-missing-1.png)', 'Bad Note', 'h-bad', 'h-bad', ''],
    );
    sql.run(
      "INSERT INTO memo_notes(note_id,folder_id,title,markdown,plain_text,content_hash,base_content_hash,base_markdown,pinned,created_at,updated_at,modified_by,deleted,deleted_at) VALUES(?,NULL,?,?,?,?,?,?,0,1000,2001,'watch',0,0)",
      ['note-good', 'Good Note', 'Hello healthy note', 'Hello healthy note', 'h-good', 'h-good', ''],
    );

    const business = new WatchV3Business(db as any, store, ctx, api, {
      cloudRestoreMetadata: async () => ({articles: [], next: undefined}),
      cloudNoteAsset: async key => { throw Error(`ENOENT: ${key}`); },
    }, baseStatus, 'watch');

    const basis = await business.capture();
    expect(await store.adoption()).toEqual({libraryId: libId, epoch: basis.epoch, revision: basis.revision});
    const pending = await store.pending();
    expect(pending.map(i => i.entityId)).toEqual(['note-good']);
    const deferred = await store.deferredEntities('capture');
    expect(deferred.length).toBe(1);
    expect(deferred[0].entityType).toBe('note');
    expect(deferred[0].entityId).toBe('note-bad');
    expect(deferred[0].reason).toBe('cloud_note_asset_missing');
  } finally { sql.close(); }
});

test('Fable P1-25: project defers single unreadable note (contentBytes mismatch) instead of blocking subsequent notes and feeds', async () => {
  const {sql, db} = await initBusinessDb();
  try {
    const store = new WatchSyncV3Store(db, 'p1-25-project', cipher, async () => new Uint8Array());
    const blobs = new Map<string, Uint8Array>();
    let badBlobFetches = 0;
    const api = {
      setBlobTransport() {},
      async checkBlobs(_lib: string, cids: string[]) { return {present: [], missing: cids.filter(c => !blobs.has(c))}; },
      async putBlob(_lib: string, id: string, bytes: Uint8Array) { blobs.set(id, bytes); return {status: 200, headers: {}, body: new Uint8Array()}; },
      async blob(id: string) {
        if (id === badNoteStaged.payload.contentCid) badBlobFetches++;
        const wire = blobs.get(id);
        if (!wire) throw new SyncV3Error(404, 'blob_missing');
        return wire;
      },
    } as unknown as SyncV3Http;

    const badNoteStaged = await stageNoteBody(ctx, api, libId, 1, {
      entityType: 'note', entityId: 'note-a-bad', expectedVersion: '0', hlc: watchHlc(1000, 'phone'),
      payload: {noteId: 'note-a-bad', title: 'Corrupt Note', markdown: 'Actual 12 bytes', plainText: 'Actual 12 bytes'},
    });
    const goodNoteStaged = await stageNoteBody(ctx, api, libId, 1, {
      entityType: 'note', entityId: 'note-b-good', expectedVersion: '0', hlc: watchHlc(1001, 'phone'),
      payload: {noteId: 'note-b-good', title: 'Healthy Note', markdown: 'Healthy body', plainText: 'Healthy body'},
    });

    // Corrupt contentBytes on note-a-bad so readNoteBlob throws client_note_body_unavailable
    const rows: Projection[] = [
      {
        envelope: {entityType: 'note', entityId: 'note-a-bad', revision: '1', lastSeq: '1', hlc: watchHlc(1000, 'phone'), deleted: false, opId: 'op1', keyVersion: 1, salt: '', ciphertext: '', nonce: ''},
        payload: {...badNoteStaged.payload, contentBytes: 99999},
      },
      {
        envelope: {entityType: 'note', entityId: 'note-b-good', revision: '1', lastSeq: '2', hlc: watchHlc(1001, 'phone'), deleted: false, opId: 'op2', keyVersion: 1, salt: '', ciphertext: '', nonce: ''},
        payload: goodNoteStaged.payload,
      },
      {
        envelope: {entityType: 'channel', entityId: 'chan-1', revision: '1', lastSeq: '3', hlc: watchHlc(1002, 'phone'), deleted: false, opId: 'op3', keyVersion: 1, salt: '', ciphertext: '', nonce: ''},
        payload: {channelId: 'chan-1', url: 'https://example.com/feed.xml', canonicalUrl: 'https://example.com/feed.xml', title: 'Healthy Feed', addedAtMs: 1000},
      },
    ];
    await store.apply(libId, '3', rows);
    const basis = await businessRevision(db as any);
    await store.markAdopted(libId, basis);

    const business = new WatchV3Business(db as any, store, ctx, api, {cloudRestoreMetadata: async () => ({articles: [], next: undefined})}, baseStatus, 'watch');
    await business.project(basis);

    // Healthy note and channel were projected despite note-a-bad failing!
    const projectedNotes = sql.query('SELECT note_id, title, markdown FROM memo_notes ORDER BY note_id').all() as any[];
    expect(projectedNotes).toEqual([{note_id: 'note-b-good', title: 'Healthy Note', markdown: 'Healthy body'}]);
    const projectedChannels = sql.query('SELECT url, title FROM channels').all() as any[];
    expect(projectedChannels).toEqual([{url: 'https://example.com/feed.xml', title: 'Healthy Feed'}]);

    const deferred = await store.deferredEntities('project');
    expect(deferred.length).toBe(1);
    expect(deferred[0].entityType).toBe('note');
    expect(deferred[0].entityId).toBe('note-a-bad');
    expect(deferred[0].versionKey).toBe('1');
    expect(deferred[0].reason).toBe('client_note_body_unavailable');

    // Second project() skips the already-deferred revision without re-fetching its blob
    const fetchesBefore = badBlobFetches;
    await business.project((await store.adoption())!);
    expect(badBlobFetches).toBe(fetchesBefore);
  } finally { sql.close(); }
});

test('Fable P1-26: 8 quota-rejected edits cannot starve a 9th quota-exempt delete tombstone', async () => {
  const {sql, db} = createDb();
  try {
    const store = new WatchSyncV3Store(db, 'p1-26-quota', cipher, async () => new Uint8Array());
    for (let i = 1; i <= 8; i++) {
      await store.queue({
        entityType: 'note', entityId: `note-edit-${i}`, expectedVersion: '0',
        hlc: watchHlc(1000 + i, 'watch'), payload: {noteId: `note-edit-${i}`, title: `Edit ${i}`},
      });
    }
    // 9th intent is a quota-exempt delete tombstone that would previously be starved behind LIMIT 8!
    await store.queue({
      entityType: 'note', entityId: 'note-delete-9', expectedVersion: '1',
      hlc: watchHlc(1099, 'watch'), payload: {noteId: 'note-delete-9', deleted: true},
    });

    const appliedIds: string[] = [];
    const wrote = await flushOps(ctx, {
      async checkBlobs() { return {present: [], missing: []}; },
      async putBlob() { return {status: 200, headers: {}, body: new Uint8Array()}; },
      async ops(_lib, ops) {
        if (ops.some(o => !o.deleted)) throw new SyncV3Error(507, 'quota_exceeded');
        appliedIds.push(...ops.map(o => o.entityId));
        return {headSeq: '20', results: ops.map(o => ({opId: o.opId, status: 'applied' as const, seq: '20', newVersion: '2'}))};
      },
    }, store, baseStatus, defaultConflictOptions(), () => 5000);

    expect(wrote).toBe(true);
    expect(appliedIds).toEqual(['note-delete-9']);

    // A newly queued 10th delete is prioritized ahead of the 8 deferred quota-rejected edits
    await store.queue({
      entityType: 'note', entityId: 'note-delete-10', expectedVersion: '1',
      hlc: watchHlc(1100, 'watch'), payload: {noteId: 'note-delete-10', deleted: true},
    });
    const nextPending = await store.pending();
    expect(nextPending[0].entityId).toBe('note-delete-10');
  } finally { sql.close(); }
});

test('Fable P1-29: clampReaderTitle bounds abnormally long RSS titles safely and prevents quadratic layout freeze', () => {
  expect(clampReaderTitle('普通文章标题')).toBe('普通文章标题');
  const huge = '超长异常标题'.repeat(2000);
  const clamped = clampReaderTitle(huge);
  expect(clamped.length).toBeLessThanOrEqual(MAX_READER_TITLE_CHARS);
  expect(clamped.endsWith('…')).toBe(true);

  // Surrogate pair safety at truncation boundary
  const withEmoji = 'a'.repeat(MAX_READER_TITLE_CHARS - 2) + '🚀' + 'tail';
  const clampedEmoji = clampReaderTitle(withEmoji);
  expect(clampedEmoji.endsWith('…')).toBe(true);
  const lastBeforeEllipsis = clampedEmoji.charCodeAt(clampedEmoji.length - 2);
  expect(lastBeforeEllipsis >= 0xd800 && lastBeforeEllipsis <= 0xdbff).toBe(false);

  const started = performance.now();
  const lines = watchTitleLines(clamped, 380, text => text.length * 14);
  const elapsedMs = performance.now() - started;
  expect(lines.length).toBeGreaterThan(0);
  expect(elapsedMs).toBeLessThan(100);
});

test('Fable P1-32: Markdown link stripping is linear O(N) on thousands of [ characters and preserves semantics', () => {
  expect(stripMarkdownLinks('看 [文档](https://example.com) 和 ![图](img.png) 与 ![](empty.png)')).toBe('看 文档 和 [图片：图] 与 [图片：]');
  expect(stripMarkdownLinks('[](https://empty) [[nested]](url) ![a ![b](u)')).toBe('[](https://empty) [[nested]](url) [图片：a ![b]');
  expect(memoPlainText('# 标题\n看 [链接](https://a.test) 和 ![配图](a.png)')).toBe('标题\n看 链接 和 [图片：配图]');
  expect(phoneNotePlainText('看 [链接](https://a.test) 和 ![配图](a.png)')).toBe('看 链接 和 [图片：配图]');

  const manyOpenBrackets = '['.repeat(10_000);
  const manyBangBrackets = '!['.repeat(10_000);
  const manyUnclosedLinks = '[a]('.repeat(5_000);

  const t0 = performance.now();
  expect(memoPlainText(manyOpenBrackets)).toBe(manyOpenBrackets);
  expect(memoPlainText(manyBangBrackets)).toBe(manyBangBrackets);
  expect(memoPlainText(manyUnclosedLinks)).toBe(manyUnclosedLinks);
  expect(phoneNotePlainText(manyOpenBrackets)).toBe(manyOpenBrackets);
  expect(notePreviewPlainText(manyOpenBrackets)).toBe(manyOpenBrackets);
  expect(memoTitle(manyOpenBrackets).length).toBeGreaterThan(0);
  const elapsedMs = performance.now() - t0;
  expect(elapsedMs).toBeLessThan(50);
});

test('capture reads native register interactions once per page and preserves their owners', async () => {
  const {db, sql} = createDb();
  let calls = 0;
  const query = db.query;
  db.query = (...args) => { calls++; return query(...args); };
  try {
    await initializeSchema(db as any);
    sql.exec(`INSERT INTO sync_local_identity VALUES(1,'watch','watch-order');
      INSERT INTO channels(id,url,title,created_at) VALUES(1,'watchrss://phone-imports','Imports',10);
      WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<16)
      INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at) SELECT i,1,'Article','key-'||i,10 FROM seq;
      INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash) VALUES(1,.5,12,8,'body');
      INSERT INTO native_reading_sources VALUES(1,'phone',12);
      INSERT INTO article_saved_states VALUES(1,'favorite',1,21,-11),(2,'watchLater',1,22,-12);
      INSERT INTO sync_saved_states VALUES('remote','favorite',1,'url',0,21,15,'phone','phone-order');`);
    const rows = Array.from({length: 19}, (_, i) => ({
      item_id: i === 18 ? null : i+1,
      state_json: JSON.stringify({kind:'article', value:{articleId:'id-'+i, title:'protected',
        deleted:i === 15, registerSources:{}}}),
    }));
    const materialize = watchMaterializer(db, {cloudRestoreMetadata: async () => { throw Error('unexpected'); }});
    const singles = [];
    for (const row of rows) singles.push(await materialize('article_register_state', row));
    const before = calls;
    const page = await materialize.batch!('article_register_state', [...rows, {__removed:true}]);
    expect(page).toEqual([...singles, []]);
    expect(page[0]![0]!.value).toMatchObject({title:'protected', readingProgress:.5, favoriteSaved:false,
      favoriteSortOrder:15, registerSources:{reading:'phone', favorite:'phone'}});
    expect(page[1]![0]!.value).toMatchObject({watchLaterSaved:true, watchLaterSortOrder:12, registerSources:{watchLater:'watch'}});
    expect(calls - before).toBeLessThanOrEqual(3);
  } finally { sql.close(); }
});

test('one dirty chapter does not trigger native lookups for every clean chapter in a page', async () => {
  const {db, sql} = await initBusinessDb();
  const bookId = "b".repeat(64);
  try {
    sql.exec(`INSERT INTO channels(id,url,title,created_at) VALUES(1,'watchrss://phone-imports','Imports',10);
      INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at,is_read) VALUES(10,1,'Chapter','chapter',1,1);
      INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES('${bookId}','fp',32,'{}',1);
      INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES('${bookId}',5,'article',10,'url','channel');
      INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash) VALUES(10,.5,30,15,'hash');
      INSERT OR IGNORE INTO sync_book_reading_dirty(item_id) VALUES(10);`);
    const rows = Array.from({length:16}, (_, i) => ({
      book_id:bookId, chapter_index:i+1,
      state_json:JSON.stringify({bookId,chapterIndex:i+1,isRead:false,readingProgress:0,
        readingPositionBytes:0,readingPositionChangedAt:0,readingPositionContentHash:'',sourceDeviceId:'watch'}),
    }));
    const materialize = watchMaterializer(db, {cloudRestoreMetadata:async () => { throw Error('unexpected'); }});
    const singles = [];
    for (const row of rows) singles.push(await materialize('sync_book_reading',row));
    let lookups = 0;
    const query = db.query;
    db.query = (sql, params) => {
      if (sql.includes('sync_book_reading_dirty')) lookups++;
      return query(sql, params);
    };
    const page = await materialize.batch!('sync_book_reading',rows);
    expect(page).toEqual(singles);
    expect(page[4]![0]!.value.isRead).toBe(true);
    expect(lookups).toBeLessThanOrEqual(5);
  } finally { sql.close(); }
});

test('a note open shares the authenticated projection download, rejects stale results and retries offline reads',async()=>{
  const {sql,db}=await initBusinessDb();
  const {MemoRepository}=await import('../../src/notes/repository');
  const {lookupNoteBody}=await import('../../src/sync-v3/note-reader');
  const {readNoteBody}=await import('../../src/sync-v3/note-body');
  try {
    const store=new WatchSyncV3Store(db,'memo-demand',cipher,async()=>new Uint8Array());
    const blobs=new Map<string,Uint8Array>();
    let offline=false,requests=0;
    const api={
      async checkBlobs(_:string,ids:string[]){return {missing:ids};},
      async putBlob(_:string,id:string,bytes:Uint8Array){blobs.set(id,bytes);},
      async blob(id:string){requests++;if(offline)throw Error('offline');return blobs.get(id)!;},
    } as unknown as SyncV3Http;
    const runtime={context:ctx,api,store};
    let active=true;
    const open=async()=>active?runtime:undefined;
    const repo=new MemoRepository(db as any,'phone',()=> 'note-1',()=>1000);
    const empty=await repo.save({title:'Title',markdown:''});
    const stage=await stageNoteBody(ctx,api,libId,1,{entityType:'note',entityId:empty.noteId,expectedVersion:'0',
      hlc:watchHlc(2000,'phone'),payload:{noteId:empty.noteId,title:empty.title,markdown:'云端正文'}});
    const remote:Projection={envelope:{entityType:'note',entityId:empty.noteId,revision:'2',lastSeq:'2',hlc:stage.hlc,
      deleted:false,opId:'op',keyVersion:1,salt:'',ciphertext:'',nonce:''},payload:{...stage.payload,markdown:''}};
    await store.apply(libId,'2',[remote]);
    const basis=await businessRevision(db as any);
    await store.markAdopted(libId,basis);
    expect(await lookupNoteBody({...empty,modifiedBy:'podjs-watch'},open)).toBeUndefined();
    expect(await lookupNoteBody({...empty,updatedAt:3000},open)).toBeUndefined();
    expect(requests).toBe(0);
    const load=await lookupNoteBody(empty,open);
    expect(load).toBeDefined();
    offline=true;
    await expect(load!()).rejects.toThrow('offline');
    offline=false;requests=0;
    expect(await Promise.all([load!(),readNoteBody(ctx,api,libId,remote.payload)])).toEqual(['云端正文','云端正文']);
    expect(requests).toBe(2); // one manifest, one segment
    expect((await repo.get(empty.noteId))!.markdown).toBe('');
    const placeholder={...empty,contentHash:String(stage.payload.contentSha256)};
    const demand=await lookupNoteBody(placeholder,open);
    expect(demand).toBeDefined();
    active=false;
    await expect(demand!()).rejects.toThrow('cloud_account_busy');
    active=true;
    await store.apply(libId,'3',[{...remote,envelope:{...remote.envelope,lastSeq:'3',revision:'3'}}]);
    await expect(demand!()).rejects.toThrow('client_note_body_unavailable');
    const business=new WatchV3Business(db as any,store,ctx,api,{cloudRestoreMetadata:async()=>({articles:[],next:undefined})},baseStatus,'watch');
    await business.project(basis);
    expect((await repo.get(empty.noteId))!.markdown).toBe('云端正文');
    expect(await lookupNoteBody(await repo.get(empty.noteId) as typeof empty,open)).toBeUndefined();
    expect(await readNoteBody(ctx,api,libId,{markdown:'inline'})).toBe('inline');
    expect(await readNoteBody(ctx,api,libId,{contentCid:null,contentBytes:0})).toBe('');
  } finally { sql.close(); }
});

test.each(['body','attachment','timeout','pin while offline'] as const)('memo remains visible and retryable after %s',async failure=>{
  const {sql,db}=await initBusinessDb();
  const {MemoRepository}=await import('../../src/notes/repository');
  const {lookupNoteBody}=await import('../../src/sync-v3/note-reader');
  const {stageNoteBlob}=await import('../../src/sync-v3/note-body');
  try {
    const store=new WatchSyncV3Store(db,'memo-live',cipher,async()=>new Uint8Array());
    const blobs=new Map<string,Uint8Array>(),installed:string[]=[];
    let failedCid:string|undefined;
    const api={
      async checkBlobs(_:string,ids:string[]){return {missing:ids};},
      async putBlob(_:string,id:string,bytes:Uint8Array){blobs.set(id,bytes);},
      async blob(id:string){
        if(id===failedCid)throw failure==='timeout'?new SyncV3Error(503,'transport_error'):new SyncV3Error(404,'blob_missing');
        return blobs.get(id)!;
      },
    } as unknown as SyncV3Http;
    const repo=new MemoRepository(db as any,'watch');
    const {manifestCid}=await stageNoteBlob(ctx,api,libId,1,'attachment',utf8('img'));
    const markdown='正文 ![图](assets/photo.jpg)';
    const stage=await stageNoteBody(ctx,api,libId,1,{entityType:'note',entityId:'live',expectedVersion:'0',
      hlc:watchHlc(2000,'phone'),payload:{noteId:'live',title:'新笔记',markdown,plainText:'正文',pinned:true,
        folderId:'folder',createdAtMs:1000,modifiedBy:'phone',attachments:[{assetId:'photo.jpg',manifestCid,bytes:3}]}});
    const remote:Projection={envelope:{entityType:'note',entityId:'live',revision:'1',lastSeq:'1',hlc:stage.hlc,
      deleted:false,opId:'op',keyVersion:1,salt:'',ciphertext:'',nonce:''},payload:stage.payload};
    await store.apply(libId,'1',[remote]);
    const basis=await businessRevision(db as any);
    await store.markAdopted(libId,basis);
    const business=new WatchV3Business(db as any,store,ctx,api,{cloudRestoreMetadata:async()=>({articles:[],next:undefined}),
      mergeCloudNoteAsset:async key=>{installed.push(key);return 1;}},baseStatus,'watch');
    failedCid=String(failure==='attachment'?manifestCid:remote.payload.contentCid);
    if(failure==='body')await store.deferEntity('project',libId,'note','live','1','blob_missing');
    if(failure==='timeout')await expect(business.project(basis)).rejects.toThrow('transport_error');
    else await business.project(basis);
    expect(await repo.listSummaries()).toMatchObject([{title:'新笔记',pinned:true,updatedAt:2000}]);
    const note=(await repo.get('live'))!;
    expect(note).toMatchObject({folderId:'folder',createdAt:1000,contentHash:stage.payload.contentSha256});
    expect(await store.businessApplied(libId,remote)).toBe(false);
    failedCid=undefined;
    if(failure!=='attachment'){
      expect(note).toMatchObject({markdown:'',plainText:'正文'});
      const runtime={context:ctx,api,store};
      const load=await lookupNoteBody(note,async()=>runtime);
      expect(await load!()).toBe(markdown);
    }else expect(note.markdown).toBe(markdown);
    if(failure==='pin while offline'){
      await repo.setPinned('live',false);
      await business.capture();
      const pending=await store.intent('note','live');
      expect(pending?.payload).toMatchObject({pinned:false,contentCid:stage.payload.contentCid,
        contentSha256:stage.payload.contentSha256,attachments:stage.payload.attachments});
      expect(pending?.referencedCids).toContain(manifestCid!);
      return;
    }
    await repo.save({title:'unrelated',markdown:'another edit'});
    await business.capture();
    expect(await store.hasIntent('note','live')).toBe(false);
    await business.project((await store.adoption())!);
    expect((await repo.get('live'))!.markdown).toBe(markdown);
    expect(installed).toEqual(['photo.jpg']);
    expect(await store.businessApplied(libId,remote)).toBe(true);
  } finally { sql.close(); }
});

test('foreground v3 notifies once for committed memos when a later record aborts',async()=>{
  const {fixture}=await import('../cloud/service-fixture');
  const {crypto:cloudCrypto,enabled}=await import('../cloud/k2-crypto');
  const {WatchCloudSyncService}=await import('../../src/cloud/service');
  const {sql,db}=await initBusinessDb();
  try {
    const store=new WatchSyncV3Store(db,'partial',cipher,async()=>new Uint8Array());
    const rows:Projection[]=['a','b','c'].map((id,i)=>({envelope:{entityType:'note',entityId:id,revision:'1',
      lastSeq:String(i+1),hlc:watchHlc(1000+i,'phone'),deleted:false,opId:id,keyVersion:1,salt:'',ciphertext:'',nonce:''},
      payload:{noteId:id,title:id,markdown:id}}));
    await store.apply(libId,'3',rows);
    await store.markAdopted(libId,await businessRevision(db as any));
    sql.run("CREATE TRIGGER abort_last BEFORE INSERT ON memo_notes WHEN NEW.note_id='c' BEGIN SELECT RAISE(ABORT,'late failure'); END");
    const business=new WatchV3Business(db as any,store,ctx,{} as SyncV3Http,
      {cloudRestoreMetadata:async()=>({articles:[],next:undefined})},baseStatus,'watch');
    const f=await fixture(),seen:number[]=[];
    f.session.syncV3={route:async()=>({track:'v3',status:baseStatus}),store,
      sync:async()=>business.project((await store.adoption())!)};
    const service=new WatchCloudSyncService({primaryV2:true,open:async()=>f.session,network:async()=>f.network,
      hash:cloudCrypto.sha256,uuid:async()=>'unused',exclusive:async fn=>fn(),
      onChanged:async()=>{seen.push((await db.query('SELECT note_id FROM memo_notes')).length);}},enabled);
    expect(await service.syncNow()).toBe(false);
    expect(await db.query('SELECT note_id FROM memo_notes')).toHaveLength(2);
    expect(seen).toEqual([2]);
    expect(await service.syncNow()).toBe(false);
    expect(seen).toEqual([2]);
    sql.run('DROP TRIGGER abort_last');
    expect(await service.syncNow()).toBe(true);
    expect(seen).toEqual([2,3]);
  } finally { sql.close(); }
});

test('v3 adoption keeps missing-asset edits over a remote projection and retries when only the file returns', async () => {
  const {sql, db} = await initBusinessDb();
  try {
    const store = new WatchSyncV3Store(db, 'asset-retry', cipher, async () => new Uint8Array());
    const id = 'offline-note', markdown = '![img](assets/offline.png)';
    sql.run("INSERT INTO memo_notes(note_id,folder_id,title,markdown,plain_text,content_hash,base_content_hash,base_markdown,pinned,created_at,updated_at,modified_by,deleted,deleted_at) VALUES(?,NULL,?,?,?,?,?,?,1,1000,2000,'watch',0,0)",
      [id,'offline',markdown,'','local','remote','old']);
    const remote: Projection = {
      envelope: {entityType:'note',entityId:id,revision:'1',lastSeq:'1',hlc:watchHlc(1000,'phone'),deleted:false,opId:'remote',keyVersion:1,salt:'',ciphertext:'',nonce:''},
      payload: {noteId:id,title:'old',markdown:'old',contentSha256:'remote',attachments:[]},
    };
    await store.apply(libId,'1',[remote]);
    let missing = true;
    const api = {
      async checkBlobs(_library:string, ids:string[]) {return {present:ids,missing:[]};},
    } as unknown as SyncV3Http;
    const business = new WatchV3Business(db,store,ctx,api,{
      cloudRestoreMetadata: async () => ({articles:[],next:undefined}),
      async cloudNoteAsset() { if (missing) throw Error('missing'); return utf8('image'); },
    },baseStatus,'watch');
    const basis = await business.capture();
    await business.project(basis);
    expect(sql.query('SELECT markdown,pinned FROM memo_notes').get()).toEqual({markdown,pinned:1});
    expect(await store.businessApplied(libId,remote)).toBe(false);
    expect(await store.incompleteWork(libId)).toMatchObject({deferred:1});
    missing = false;
    await business.capture();
    const intents = await store.pending();
    expect(intents.map(row=>row.entityId)).toEqual([id]);
    expect(intents[0]!.payload.attachments).toHaveLength(1);
    expect(await store.incompleteWork(libId)).toMatchObject({pending:1,deferred:0});
    await business.capture();
    expect(await store.pending()).toEqual(intents);
  } finally { sql.close(); }
});

test('K7 SQLite: recover a journal-only RSS save after legacy adoption, missing root and cold retry', async () => {
  const {bindNaturalIdKey} = await import('../../src/sync-v3/crypto');
  const {sql, db} = await initBusinessDb();
  try {
    const accountId = '11111111-2222-4333-8444-555555555555';
    const status = {...baseStatus,accountId,activeKeyVersion:4,naturalIdKeyVersion:3};
    const url = 'https://example.org/feed';
    const open = () => new WatchSyncV3Store(db,'k7',cipher,async()=>new Uint8Array());
    const first = open();
    await first.apply(libId,'1',[]);
    await first.markAdopted(libId,await businessRevision(db as any));
    let scans = 0;
    const journal = async function* (): AsyncGenerator<V2MetadataRow> {
      scans++;
      yield {kind:'source',id:url,value:{url},deleted:false};
      yield {kind:'article',id:'cached',value:{rssSourceUrl:url,favoriteSaved:true,favoriteChangedAt:10},deleted:false};
    };
    async function capture(verified?:number) {
      const ctx = context(crypto,accountId,async v=>v>=3?new Uint8Array(32).fill(v):undefined);
      bindNaturalIdKey(ctx,status,verified);
      const store = open();
      const business = new WatchV3Business(db,store,ctx,{} as SyncV3Http,
        {cloudRestoreMetadata:async()=>({articles:[],next:undefined})},status,'watch',journal);
      await business.capture();
      return store;
    }
    const blocked = await capture();
    expect(await blocked.incompleteWork(libId)).toMatchObject({pending:0,deferred:1});
    const restored = await capture(3);
    expect(await restored.incompleteWork(libId)).toMatchObject({pending:2,deferred:0});
    const pending = await restored.pending();
    expect(pending.map(i=>i.entityId).sort()).toEqual(['4498dd6394d01bc88eb86d7f19e4bd48','bb2ff1b1866477ba8188ff79c5e4f938']);
    expect(await (await capture(3)).pending()).toEqual(pending);
    expect(scans).toBe(2);
  } finally { sql.close(); }
});

test('adoption keeps journal branches with equal or newer timestamps, summaries and deletes', async () => {
  const {migrationConflictId} = await import('../../src/sync-v3/note-conflict-id');
  const {adoptionNote} = await import('../../src/sync-v3/adoption-note');
  const branch = '第一行\n第二行🌿', id='n-1';
  const copyId='619e12b440f0d0523a0e95812420cd942eadb8754443547ac26f58bb8c670aec';
  expect(migrationConflictId(id,branch)).toBe(copyId);
  const note = (markdown:string,updatedAt:number,deleted=false):V2MetadataRow =>
    ({kind:'note',id,value:{noteId:id,markdown,baseContentHash:'base',updatedAt,deleted},deleted});
  async function collect(row:V2MetadataRow) {
    const results = [];
    for await (const intent of businessIntents(ctx,'watch',(async function*(){yield row;})(),false)) results.push(intent);
    return results;
  }
  for (const ts of [100,101]) {
    const saved=note(branch,ts), local=note('local',100);
    const main=adoptionNote(local,saved);
    const rows=await collect(main);
    expect(rows.map(r=>r.entityId)).toEqual([id,copyId]);
    expect(rows[1]!.payload).toMatchObject({conflictOfNoteId:id,markdown:branch,deleted:false});
    expect((await collect(adoptionNote(note('',100,true),saved))).map(r=>r.entityId)).toEqual([id,copyId]);
    const summary=note('',200);
    summary.value.contentHash='2'.repeat(64);
    expect(adoptionNote(summary,saved).value.markdown).toBe(branch);
    expect(await collect(adoptionNote(main,saved))).toEqual(rows);
  }
});

test('unchanged migrated note repairs absent attachment after file-only recovery and accounts for quota', async () => {
  const {sha256Hex} = await import('@podjs/framework/crypto');
  const {sql,db} = await initBusinessDb();
  try {
    const store = new WatchSyncV3Store(db,'repair',cipher,async()=>new Uint8Array());
    const id='same', markdown='![image](assets/key.png)', hash=sha256Hex(utf8(markdown));
    sql.run("INSERT INTO memo_notes(note_id,folder_id,title,markdown,plain_text,content_hash,base_content_hash,base_markdown,pinned,created_at,updated_at,modified_by,deleted,deleted_at) VALUES(?,NULL,?,?,?,?,?,?,0,1000,2000,'watch',0,0)",[id,'same',markdown,'',hash,hash,markdown]);
    const remote:Projection = {
      envelope:{entityType:'note',entityId:id,revision:'5',lastSeq:'5',hlc:watchHlc(2000,'phone'),deleted:false,opId:'remote',keyVersion:1,salt:'',ciphertext:'',nonce:''},
      payload:{noteId:id,title:'same',folderId:null,pinned:false,deleted:false,markdown,contentSha256:hash,attachments:[]},
    };
    await store.apply(libId,'5',[remote]);
    await installBusinessRevision(db as any);
    await store.markAdopted(libId,await businessRevision(db as any));
    const api = {async checkBlobs(){return {missing:[]};}} as unknown as SyncV3Http;
    let available = false;
    const business = new WatchV3Business(db,store,ctx,api,{
      async cloudRestoreMetadata(){return {articles:[],next:undefined};},
      async cloudNoteAsset(){if(!available)throw Error('missing');return utf8('raw');},
    },baseStatus,'watch');
    await business.capture();
    expect(await store.incompleteWork(libId)).toMatchObject({deferred:1});
    available=true;
    await business.capture();
    const pending=await store.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.payload.attachments).toHaveLength(1);
    expect(pending[0]!.expectedVersion).toBe('5');
    await store.deferQuotaRejected(pending);
    expect(await store.incompleteWork(libId)).toMatchObject({quota:1,pending:1,deferred:0});
  } finally {sql.close();}
});

test('K7 SQLite: an old queued hash-only save keeps its ID as article metadata and a newer edit arrive',async()=>{
  const {sql,db}=await initBusinessDb();
  try {
    const store=new WatchSyncV3Store(db,'k7pending',cipher,async()=>new Uint8Array());
    await store.apply(libId,'1',[]);
    const url='https://example.org/feed', channelId='legacy-channel';
    const itemId=Buffer.from(await crypto.sha256(utf8('cached'))).toString('hex');
    const hlc=watchHlc(9999,'watch');
    await store.queue({entityType:'channel',entityId:channelId,expectedVersion:'0',hlc,payload:{canonicalUrl:url,channelId}});
    await store.queue({entityType:'bookmark',entityId:'legacy-save',expectedVersion:'0',hlc,payload:{
      channelId,bookmarkId:'legacy-save',itemId,articleId:itemId,updatedHlc:hlc,savedAtMs:10,starred:true}});
    const journal=async function*():AsyncGenerator<V2MetadataRow>{
      yield {kind:'source',id:url,value:{url},deleted:false};
      yield {kind:'article',id:'cached',value:{rssSourceUrl:url,url:'https://example.org/article',
        favoriteSaved:true,favoriteChangedAt:10,watchLaterSaved:true,watchLaterChangedAt:20},deleted:false};
    };
    const business=new WatchV3Business(db,store,ctx,{} as SyncV3Http,
      {cloudRestoreMetadata:async()=>({articles:[],next:undefined})},baseStatus,'watch',journal);
    await business.capture();
    expect((await store.pending()).map(i=>i.entityId).sort()).toEqual([channelId,'legacy-save']);
    expect((await store.intent('bookmark','legacy-save'))?.payload).toMatchObject({
      articleId:'cached',itemId,readLater:true,starred:true,url:'https://example.org/article'});
  }finally{sql.close();}
});

test('legacy image: verify encrypted carrier, retry missing writer and repair old receipt exactly once', async () => {
  const {restoreLegacyAsset}=await import('../../src/sync-v3/legacy-asset');
  const {prepareCarrier,bodyObjectName,carrierBodyRevision}=await import('../../src/sync-v2/body-channel-codec');
  const {sha256Hex}=await import('@podjs/framework/crypto');
  const scope={repoId:'0'.repeat(32),libraryEpoch:'1',contentGeneration:'1'};
  const signer={async sign(){return new Uint8Array(64).fill(1);},async verify(){return false;},async signingKey(){return new Uint8Array();}};
  const {crypto:snapshotCrypto}=await import('../cloud/k2-crypto');
  const logicalId='demo.png', raw=utf8('image payload'), entityKey='c'.repeat(64);
  const binding={kind:'asset' as const,logicalId,entityKey,bodyRevision:carrierBodyRevision('asset',entityKey,sha256Hex(raw))};
  const {descriptor,objects}=await prepareCarrier({crypto:snapshotCrypto,signer,alias:'key',authorDeviceId:'a'.repeat(32),scope,
    anchor:{commitOid:'commit:sha256:'+'a'.repeat(64),revision:'1',rollbackGeneration:'0'},
    binding,key:accountKeyV1.slice(),keyVersion:1,objects:[{name:bodyObjectName('asset',logicalId),bytes:raw,compress:false}]});
  const http={
    async legacyDescriptor(){return descriptor.body;},
    async legacyObject(_carrier:string,digest:string){return objects.get(digest)!;},
  };
  const reader=(carrier:string,id:string,bytes:number)=>restoreLegacyAsset(ctx,snapshotCrypto,http,libId,carrier,id,bytes);
  const carrier=descriptor.body.carrierId;
  expect(await reader(carrier,logicalId,raw.length)).toEqual(raw);
  await expect(reader(carrier,'wrong.png',raw.length)).rejects.toThrow('client_chunk_corrupt');
  const {sql,db}=await initBusinessDb();
  try {
    const store=new WatchSyncV3Store(db,'seen',cipher,async()=>new Uint8Array());
    const id='legacy', markdown='![image](assets/demo.png)';
    const remote:Projection={
      envelope:{entityType:'note',entityId:id,revision:'5',lastSeq:'5',hlc:watchHlc(2000,'phone'),deleted:false,opId:'remote',keyVersion:1,salt:'',ciphertext:'',nonce:''},
      payload:{noteId:id,title:'legacy',markdown,contentSha256:sha256Hex(utf8(markdown)),
        attachments:[{assetId:logicalId,legacyCarrierId:carrier,manifestCid:null,bytes:raw.length}]},
    };
    await store.apply(libId,'5',[remote]);
    sql.run("INSERT INTO sync3_watch_receipts VALUES(?,?,'note',?,'5')",['seen',libId,id]);
    expect(await store.businessApplied(libId,remote)).toBe(false);
    const writes:Uint8Array[]=[];
    const open=(writer:boolean)=>new WatchV3Business(db,store,ctx,{} as SyncV3Http,{
      async cloudRestoreMetadata(){return {articles:[],next:undefined};},
      ...(writer ? {async mergeCloudNoteAsset(_key:string,bytes:Uint8Array){writes.push(bytes);return 1;}}:{}),
    },baseStatus,'watch',undefined,reader);
    const missing=open(false);
    await missing.project(await missing.capture());
    expect(await store.incompleteWork(libId)).toMatchObject({deferred:1});
    expect(await store.businessApplied(libId,remote)).toBe(false);
    for(const business of [open(true),open(true)])await business.project(await business.capture());
    expect(writes).toEqual([raw]);
    expect(await store.businessApplied(libId,remote)).toBe(true);
    expect(await store.incompleteWork(libId)).toMatchObject({deferred:0});
  } finally {sql.close();}
});

test('journal save, local unsave and chapter position advance independently',async()=>{
  const {adoptionReading}=await import('../../src/sync-v3/adoption-note');
  for(const kind of ['article','rss-state','book-reading'] as const){
    const local={id:'entry',kind,deleted:false,value:{isRead:true,readingPositionChangedAt:200,readingProgress:.8,
      favoriteSaved:false,favoriteChangedAt:1,watchLaterSaved:false,watchLaterChangedAt:50}};
    const saved={...local,value:{readingPositionChangedAt:50,readingProgressMicros:200000,
      favoriteSaved:true,favoriteChangedAt:100,watchLaterSaved:true,watchLaterChangedAt:30}};
    const result=adoptionReading(local,saved);
    expect(result.value).toMatchObject({favoriteSaved:true,isRead:true,readingProgress:.8,watchLaterSaved:false});
    expect(result.value.readingProgressMicros).toBeUndefined();
  }
});

test('chapter-only journal waits for authoritative book then publishes its position once',async()=>{
  const {sql,db}=await initBusinessDb();
  try {
    const store=new WatchSyncV3Store(db,'chapter-only',cipher,async()=>new Uint8Array());
    await store.apply(libId,'1',[]);
    const id='9'.repeat(64);
    const journal=async function*():AsyncGenerator<V2MetadataRow>{
      yield {kind:'book-reading',id:id+'-2',deleted:false,value:{bookId:id,chapterIndex:2,
        readingPositionChangedAt:100,readingProgress:.75,readingPositionBytes:345,isRead:false}};
    };
    const open=()=>new WatchV3Business(db,store,ctx,{} as SyncV3Http,
      {cloudRestoreMetadata:async()=>({articles:[],next:undefined})},baseStatus,'watch',journal);
    await open().capture();
    expect(await store.incompleteWork(libId)).toMatchObject({pending:0,deferred:1});
    await store.apply(libId,'2',[{
      envelope:{entityType:'book',entityId:id,revision:'1',lastSeq:'2',hlc:watchHlc(1,'phone'),deleted:false,opId:'book',keyVersion:1,salt:'',ciphertext:'',nonce:''},
      payload:{bookId:id,chapterCount:6},
    }]);
    await open().capture();
    expect(await store.incompleteWork(libId)).toMatchObject({pending:1,deferred:0});
    const pending=await store.pending();
    expect(pending[0]!.payload).toMatchObject({currentOrdinal:2,currentOffsetBytes:345,currentProgressMicros:750000});
    await open().capture();
    expect(await store.pending()).toEqual(pending);
  }finally{sql.close();}
});

test('offline delete is fenced against a different remote edit',async()=>{
  const {sql,db}=await initBusinessDb();
  try {
    const store=new WatchSyncV3Store(db,'delete-edit',cipher,async()=>new Uint8Array());
    const id='remote-edit';
    const journal=async function*():AsyncGenerator<V2MetadataRow>{
      yield {kind:'note',id,deleted:true,value:{noteId:id,deleted:true,deletedAt:500,baseContentHash:'base'}};
    };
    await store.apply(libId,'3',[{
      envelope:{entityType:'note',entityId:id,revision:'3',lastSeq:'3',hlc:watchHlc(200,'phone'),deleted:false,opId:'note',keyVersion:1,salt:'',ciphertext:'',nonce:''},
      payload:{noteId:id,contentSha256:'edited',markdown:'edited'},
    }]);
    const business=new WatchV3Business(db,store,ctx,{} as SyncV3Http,
      {cloudRestoreMetadata:async()=>({articles:[],next:undefined})},baseStatus,'watch',journal);
    await business.capture();
    expect(await store.intent('note',id)).toMatchObject({expectedVersion:'0',payload:{deleted:true}});
  }finally{sql.close();}
});

test('library replacement repacks a blocked note from matching local bytes without the previous carrier',async()=>{
  const {sha256Hex}=await import('@podjs/framework/crypto');
  const {sql,db}=await initBusinessDb();
  try {
    const store=new WatchSyncV3Store(db,'replacement',cipher,async()=>new Uint8Array());
    const id='memo',markdown='![image](assets/returned.png)',hash=sha256Hex(utf8(markdown)),carrier='c'.repeat(32);
    await store.queue({entityType:'note',entityId:id,hlc:watchHlc(100,'watch'),expectedVersion:'2',
      legacyCarrierIds:[carrier],payload:{noteId:id,contentSha256:hash,attachments:[{assetId:'returned.png',legacyCarrierId:carrier}]}});
    await store.invalidateLegacy();
    await store.apply(libId,'1',[]);
    expect(await store.pending()).toEqual([]);
    expect(await store.incompleteWork(libId)).toMatchObject({pending:1});
    const journal=async function*():AsyncGenerator<V2MetadataRow>{
      yield {kind:'note',id,deleted:false,value:{noteId:id,markdown,contentHash:hash,updatedAt:100}};
    };
    const business=new WatchV3Business(db,store,ctx,{async checkBlobs(){return {missing:[]};}} as unknown as SyncV3Http,
      {cloudRestoreMetadata:async()=>({articles:[],next:undefined}),cloudNoteAsset:async()=>utf8('restored')},baseStatus,'watch',journal);
    await business.capture();
    const pending=await store.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.expectedVersion).toBe('0');
    expect(JSON.stringify(pending)).not.toContain(carrier);
    expect(pending[0]!.payload.attachments).toMatchObject([{legacyCarrierId:null,assetId:'returned.png'}]);
  }finally{sql.close();}
});

test('clean note omitted by a replacement snapshot is not reposted by an unrelated folder edit',async()=>{
  const {sql,db}=await initBusinessDb();
  try {
    const store=new WatchSyncV3Store(db,'pruned',cipher,async()=>new Uint8Array());
    const id='pruned-note';
    const remote:Projection={
      envelope:{entityType:'note',entityId:id,revision:'1',lastSeq:'1',hlc:watchHlc(1000,'phone'),deleted:false,opId:'note',keyVersion:1,salt:'',ciphertext:'',nonce:''},
      payload:{noteId:id,markdown:'body',title:'title'},
    };
    await store.apply(libId,'1',[remote]);
    const business=new WatchV3Business(db,store,ctx,{async checkBlobs(){return {missing:[]};}} as unknown as SyncV3Http,
      {cloudRestoreMetadata:async()=>({articles:[],next:undefined})},baseStatus,'watch');
    await business.project(await business.capture());
    expect(await store.businessApplied(libId,remote)).toBe(true);
    await store.stage(libId,'2',[],true);
    await store.replace(libId,'2');
    sql.run("INSERT INTO memo_folders(folder_id,name,sort_order,updated_at,modified_by,deleted,deleted_at) VALUES('f','new',0,100,'watch',0,0)");
    await business.capture();
    expect((await store.pending()).map(row=>row.entityId)).toEqual(['f']);
  }finally{sql.close();}
});

test('old changes without a verified identity cannot be signed off as an empty journal',async()=>{
  const {pendingV2Rows}=await import('../../src/sync-v3/v2-pending');
  const scope=canonical({repoId:'0'.repeat(32),libraryEpoch:'1',contentGeneration:'1'});
  const host=async<T>(method:string,args:Record<string,unknown>):Promise<T>=>{
    if(method==='secure.get')return null as T;
    if(method!=='sql.query')throw Error('unexpected write');
    const sql=String(args.sql);
    if(sql.includes('sqlite_master'))return [{name:'syncv2_control'},{name:'syncv2_change_log'}] as T;
    if(sql.includes('FROM syncv2_control'))return [{scope}] as T;
    if(sql.includes('SELECT 1 FROM syncv2_change_log'))return [{}] as T;
    throw Error('unauthorized read');
  };
  await expect(pendingV2Rows(host,'https://test.invalid',libId,libId).next()).rejects.toThrow('identity_conflict');
});
