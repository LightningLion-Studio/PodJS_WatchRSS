import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {hex, unhex} from '@podjs/framework/crypto';
import {BookSyncActions} from '../../src/books/actions';
import {bookFingerprint, bookId as makeBookId, chapterHash, mergeBookReading, type BookReading, type BookState} from '../../src/books/protocol';
import {BookReadingDelta} from '../../src/books/reading-delta';
import {readingLeafHash} from '../../src/books/reading-hash';
import {SqlBookStore} from '../../src/books/store';
import {canonical as canonicalRecord} from '../../src/cloud/records';
import {watchAppVersion} from '../../src/core/app-version';
import {initializeSchema} from '../../src/core/schema';
import {initializeMemoSchema} from '../../src/notes/schema';
import {readReaderBody} from '../../src/reader/body-state';
import {ImportedTextStore} from '../../src/reader/imported-text';
import {deviceOrder} from '../../src/sync/saved-state';
import {installBusinessRevision} from '../../src/sync-v2/business-revision';
import {watchHlc} from '../../src/sync-v3/business-model';
import {WatchV3Business} from '../../src/sync-v3/business-sync';
import {readSyncV3PendingBookChapter} from '../../src/sync-v3/book-reader';
import {canonical, context, randomOp, sealOp, utf8} from '../../src/sync-v3/crypto';
import {SyncV3Http, type Entity, type Status} from '../../src/sync-v3/http';
import type {BookProgress} from '../../src/sync-v3/merge';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {syncWatchV3Business} from '../../src/sync-v3/watch-runtime';
import {fixture as bleFixture} from '../sync/ble-v2-fixture';
import {crypto} from './crypto-fixture';
import goldenFixture from './golden-vectors-v3.json';

const vectors = Object.fromEntries(goldenFixture.vectors.map(v => [v.id, v])) as Record<string, {input: any; expected: any}>;
const auth = vectors['TV-08'].input, seed = vectors['TV-01'].input;
const accountKey = unhex(seed.accountKeyHex);
const ctx = context(crypto, seed.accountId, async version => version === 1 ? accountKey : undefined);
function database(sql: Database) {
  return {
    query: async (statement: string, params: readonly unknown[] = []) => sql.query(statement).all(...params as any[]) as Record<string, unknown>[],
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      sql.transaction(() => statements.forEach(({sql: statement, params}) => sql.query(statement).run(...(params ?? []) as any[])))();
    },
  };
}
const cipher = {
  seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value),
};
const sha = async (bytes: Uint8Array) => hex(await crypto.sha256(bytes));

test('P0: Sync v3 book_progress aligns sync_book_reading fields with B2 readingLeafHash and LWW without favorite pollution', async () => {
  const sql = new Database();
  try {
    const baseDb = database(sql);
    const db = {...baseDb, execute: async (s: string, p?: readonly unknown[]) => baseDb.transaction([{sql: s, params: p}])};
    await initializeSchema(db, {seedBuiltinChannels: false});
    await initializeMemoSchema(db);
    const watchDev = auth.watchDeviceId;
    const phoneDev = auth.phoneDeviceId;
    const bookId = 'a'.repeat(64);
    const bookUrl = 'https://watchrss.local/import-txt-novel/p0-book';
    const bookPayload: BookState = {
      bookId, fingerprint: 'b'.repeat(64), title: 'P0 Book', chapterCount: 4,
      deletedChapters: [], deletionClock: 0, deleted: false, deletedAt: 0, updatedAt: 100,
      sourceDeviceId: phoneDev, sourceUrl: bookUrl,
    };
    const existingCh4: BookReading = {
      bookId, chapterIndex: 4, isRead: true, readingProgress: 0.85,
      readingPositionBytes: 2048, readingPositionContentHash: 'h4',
      readingPositionChangedAt: 900, sourceDeviceId: watchDev,
      watchLaterSaved: true, watchLaterChangedAt: 910, watchLaterSortOrder: 910, watchLaterSourceDeviceId: watchDev,
    };
    await db.transaction([
      {sql: 'INSERT INTO sync_local_identity VALUES(1,?,?)', params: [watchDev, watchDev]},
      {sql: 'INSERT INTO channels(id,url,title,created_at) VALUES(1,?,?,1)', params: [bookUrl, 'P0 Book']},
      ...[1, 2, 3, 4].map(n => ({
        sql: 'INSERT INTO articles(id,channel_id,title,link,dedup_key,fetched_at) VALUES(?,1,?,?,?,1)',
        params: [n, `Chapter ${n}`, `${bookUrl}/chapter/${n}`, `${n}`.repeat(64)],
      })),
      {sql: 'INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,4,?,1)',
        params: [bookId, bookPayload.fingerprint, canonicalRecord(bookPayload)]},
      ...[1, 2, 3, 4].map(n => ({
        sql: 'INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES(?,?,?,?,?,?)',
        params: [bookId, n, `ch-${n}`, n, `${bookUrl}/chapter/${n}`, bookUrl],
      })),
      {sql: `INSERT INTO sync_book_reading(book_id,chapter_index,state_json,is_read,progress,clock,position,hash,source,watchLater_saved,watchLater_clock,watchLater_order,watchLater_source,watchLater_source_order)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [bookId, 4, canonicalRecord(existingCh4), 1, 0.85, 900, 2048, 'h4', watchDev, 1, 910, 910, watchDev, deviceOrder(watchDev)]},
    ]);
    await installBusinessRevision(db);

    const libId = '11111111-1111-4111-8111-111111111111';
    const progress: BookProgress = {
      bookId,
      readMaxOrdinal: 2,
      readMaxHlc: watchHlc(400, phoneDev),
      extraRead: [4],
      unreadExceptions: [],
      starredOrdinals: [3],
      deletedOrdinals: [],
      ordinalStamps: {
        3: {starred: {hlc: watchHlc(500, phoneDev), v: 1}},
        4: {read: {hlc: watchHlc(400, phoneDev), v: 1}},
      },
      cursorHlc: watchHlc(450, phoneDev),
      currentOrdinal: 2,
      currentOffsetBytes: 1234,
      currentProgressMicros: 420000,
    };
    const bookOp = await sealOp(ctx, await randomOp(ctx, {entityType: 'book', entityId: bookId, hlc: watchHlc(400, phoneDev), keyVersion: 1}), {bookId, title: 'P0 Book', chapterCount: 4});
    const progOp = await sealOp(ctx, await randomOp(ctx, {entityType: 'book_progress', entityId: bookId, hlc: watchHlc(500, phoneDev), keyVersion: 1}), {...progress});
    const entities: Entity[] = [
      {...bookOp, revision: '1', lastSeq: '1', deleted: false},
      {...progOp, revision: '1', lastSeq: '2', deleted: false},
    ];
    const status: Status = {
      protocolVersion: 3, accountId: ctx.accountId, libraryId: libId, headSeq: '2',
      retentionFloor: '0', activeKeyVersion: 1, writable: true, migrationState: 'v3_ready',
    };
    const api = new SyncV3Http({request: async req => {
      const route = req.url.split('/v3')[1].split('?')[0];
      const json = (v: unknown) => ({status: 200, headers: {}, body: utf8(canonical(v))});
      if (route === '/bootstrap') return json({libraryId: libId, snapshotSeq: '2', hasMore: false, nextCursor: null, entities});
      if (route === '/updates') return json({libraryId: libId, headSeq: '2', hasMore: false, nextAfter: '2', ops: []});
      if (route === '/ops') {
        const ops = JSON.parse(new TextDecoder().decode(req.body!)).ops as {opId: string}[];
        return json({headSeq: '2', results: ops.map(o => ({opId: o.opId, status: 'applied', seq: '2', newVersion: '2'}))});
      }
      throw Error(route);
    }}, 'https://sync.example', async () => ({token: 't', deviceId: watchDev}));

    const store = new WatchSyncV3Store(db, 'p0', cipher, async () => { throw Error('unused'); });
    const metadata = {cloudRestoreMetadata: async () => ({articles: [], next: undefined})} as ConstructorParameters<typeof WatchV3Business>[4];
    await syncWatchV3Business(ctx, api, store, status, async () => new WatchV3Business(db, store, ctx, api, metadata, status, watchDev, 1));

    const rows = await db.query('SELECT * FROM sync_book_reading WHERE book_id=? ORDER BY chapter_index', [bookId]);
    expect(rows).toHaveLength(4);
    const byChapter = new Map(rows.map(r => [Number(r.chapter_index), r]));

    // Chapter 1: read via readMaxOrdinal, no star pollution, phone sourceDeviceId
    const ch1 = JSON.parse(String(byChapter.get(1)!.state_json)) as BookReading;
    expect(ch1).toEqual({
      bookId, chapterIndex: 1, isRead: true, readingProgress: 1,
      readingPositionBytes: 0, readingPositionContentHash: '', readingPositionChangedAt: 400,
      sourceDeviceId: phoneDev,
    });
    expect(byChapter.get(1)!.source).toBe(phoneDev);
    expect(byChapter.get(1)!.favorite_saved).toBeNull();

    // Chapter 2: active cursor, no star pollution, phone sourceDeviceId
    const ch2 = JSON.parse(String(byChapter.get(2)!.state_json)) as BookReading;
    expect(ch2).toEqual({
      bookId, chapterIndex: 2, isRead: true, readingProgress: 0.42,
      readingPositionBytes: 1234, readingPositionContentHash: '', readingPositionChangedAt: 450,
      sourceDeviceId: phoneDev,
    });
    expect(byChapter.get(2)!.favorite_saved).toBeNull();

    // Chapter 3: starred only, clock=0 (not readMaxHlc), favoriteSourceDeviceId=phoneDev, deviceOrder stored
    const ch3 = JSON.parse(String(byChapter.get(3)!.state_json)) as BookReading;
    expect(ch3).toEqual({
      bookId, chapterIndex: 3, isRead: false, readingProgress: 0,
      readingPositionBytes: 0, readingPositionContentHash: '', readingPositionChangedAt: 0,
      sourceDeviceId: phoneDev,
      favoriteSaved: true, favoriteChangedAt: 500, favoriteSortOrder: 500, favoriteSourceDeviceId: phoneDev,
    });
    expect(byChapter.get(3)!.favorite_source).toBe(phoneDev);
    expect(byChapter.get(3)!.favorite_source_order).toBe(deviceOrder(phoneDev));

    // Chapter 4: older v3 stamp (400) must not regress newer local state (900) or wipe watchLater
    const ch4 = JSON.parse(String(byChapter.get(4)!.state_json)) as BookReading;
    expect(ch4).toEqual(mergeBookReading(undefined, existingCh4));

    // Verify B2 readingLeafHash and BookReadingDelta.summary() work cleanly without throwing or mutating sourceDeviceId
    const bookStore = new SqlBookStore(db, {
      sha256: sha,
      files: {stat: async () => ({exists: false, size: 0}), hash: async () => { throw Error('unused'); }, read: async () => { throw Error('unused'); }, write: async () => { throw Error('unused'); }, writeBytes: async () => { throw Error('unused'); }, combine: async () => { throw Error('unused'); }, publish: async () => { throw Error('unused'); }, remove: async () => {}, lines: async function*() {}},
      text: {hydrate: async s => s, storeText: async (_k, s) => s},
      stableId: async u => sha(utf8(u)),
      deviceId: async () => watchDev,
    });
    const delta = new BookReadingDelta(db, bookStore);
    const summary = await delta.summary();
    expect(summary.count).toBe(4);
    for (const ch of [ch1, ch2, ch3, ch4]) {
      expect(await readingLeafHash(ch, sha)).toMatch(/^[a-f0-9]{64}$/);
    }
    // Re-checking summary after captureReading keeps exact same sourceDeviceId and root
    const summary2 = await delta.summary();
    expect(summary2.root).toBe(summary.root);
    const afterRows = await db.query('SELECT source FROM sync_book_reading WHERE book_id=? AND chapter_index IN (1,2,3) ORDER BY chapter_index', [bookId]);
    expect(afterRows.map(r => r.source)).toEqual([phoneDev, phoneDev, phoneDev]);
  } finally { sql.close(); }
});

test('P1: syncBooks manifest batches 40-book merge and avoids redundant sha256, SQL queries, and file stat calls', async () => {
  const f = await bleFixture();
  try {
    let txCount = 0, statCount = 0, shaCount = 0;
    const countedDb = {
      ...f.db,
      transaction: async (...args: Parameters<typeof f.db.transaction>) => { txCount++; return f.db.transaction(...args); },
      transactionChanges: f.db.transactionChanges
        ? async (...args: Parameters<NonNullable<typeof f.db.transactionChanges>>) => { txCount++; return f.db.transactionChanges!(...args); }
        : undefined,
    };
    const existingFiles = new Set<string>();
    const store = new SqlBookStore(countedDb, {
      sha256: async bytes => { shaCount++; return sha(bytes); },
      files: {
        stat: async path => { statCount++; return {exists: existingFiles.has(path), size: 128}; },
        hash: async () => { throw Error('unused'); },
        read: async () => { throw Error('unused'); },
        write: async () => { throw Error('unused'); },
        writeBytes: async () => { throw Error('unused'); },
        combine: async () => { throw Error('unused'); },
        publish: async () => { throw Error('unused'); },
        remove: async () => {},
        lines: async function*() {},
      },
      text: {hydrate: async s => s, storeText: async (_k, s) => s},
      stableId: async u => sha(utf8(u)),
      deviceId: async () => 'watch-p1',
    });
    const actions = new BookSyncActions(countedDb, store);

    const incoming: (BookState & {contentAvailable: boolean})[] = [];
    for (let i = 1; i <= 40; i++) {
      const chHash = await chapterHash(1, `Book ${i}`, `Body ${i}`, sha);
      const fp = await bookFingerprint([chHash], sha);
      const id = await makeBookId(fp, sha);
      incoming.push({
        bookId: id, fingerprint: fp, title: `Book ${i}`, chapterCount: 1,
        deletedChapters: i <= 5 ? [1] : [], deletionClock: i <= 5 ? 1000 : 0,
        deleted: i <= 2, deletedAt: i <= 2 ? 1000 : 0, updatedAt: 1000 + i,
        sourceDeviceId: 'phone-p1', contentAvailable: i > 2,
      });
    }

    // Round 1: 40 new books -> batched merge (not 80+ transactions) and single sha256 validation per book
    txCount = 0; statCount = 0; shaCount = 0;
    const res1 = await actions.apply({action: 'syncBooks', version: 1, phase: 'manifest', deviceId: 'phone-p1', books: incoming});
    expect(res1.applied).toBe(40);
    expect((res1.books as unknown[]).length).toBe(40);
    expect((res1.missingBookIds as string[]).length).toBe(38);
    expect(shaCount).toBe(40);
    expect(txCount).toBeLessThanOrEqual(15);

    // Mark 20 books as having installed packages on disk
    for (let i = 10; i < 30; i++) {
      const path = `/books/${incoming[i]!.bookId}.jsonl`;
      existingFiles.add(path);
      f.sql.run('UPDATE sync_books SET package_path=?,package_sha256=?,package_bytes=128,registration_complete=1 WHERE book_id=?',
        [path, 'c'.repeat(64), incoming[i]!.bookId]);
    }

    // Round 2: steady state (applied=0), including 5 already-deleted books -> no duplicate stat or deletion transactions
    txCount = 0; statCount = 0; shaCount = 0;
    const res2 = await actions.apply({action: 'syncBooks', version: 1, phase: 'manifest', deviceId: 'phone-p1', books: incoming});
    expect(res2.applied).toBe(0);
    expect((res2.missingBookIds as string[]).length).toBe(18);
    expect(shaCount).toBe(40);
    expect(statCount).toBe(20);
    expect(txCount).toBeLessThanOrEqual(2);
  } finally { f.sql.close(); }
});

test('P2-A: legacy v2 body_pending=1 chapter falls back to Sync v3 on-demand read when active', async () => {
  const f = await bleFixture();
  const store = new ImportedTextStore({stat: async () => ({file: false, size: 0}), read: async () => new Uint8Array()});
  const link = 'https://watchrss.local/import-txt-novel/legacy-v2/chapter/1';
  const bookId = 'd'.repeat(64);
  try {
    f.sql.run("INSERT INTO channels(id,url,title,created_at) VALUES(91,'https://watchrss.local/import-txt-novel/legacy-v2','Legacy Book',0)");
    f.sql.run('INSERT INTO articles(id,channel_id,title,content,description,link,dedup_key,fetched_at) VALUES(1901,91,?,?,?,?,?,0)',
      ['第一章', null, 'preview excerpt', link, 'legacy-ch-1']);
    f.sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,1,?,1)',
      [bookId, 'e'.repeat(64), '{}']);
    f.sql.run('INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES(?,1,?,1901,?,?)',
      [bookId, 'legacy-ch-1', link, 'https://watchrss.local/import-txt-novel/legacy-v2']);
    f.sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('legacy-ch-1',1901,1,'{}','{}')");

    // Sync v3 inactive -> stays restoring
    const inactive = await readReaderBody(f.db, store, '1901', link, async () => { throw Error('no local hydrate'); }, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => undefined));
    expect(inactive).toEqual({rawContent: '', readerBodyState: 'restoring'});

    // Sync v3 active with matching book/blob -> smooth on-demand fallback
    let requestedId = '';
    const active = await readReaderBody(f.db, store, '1901', link, async () => { throw Error('no local hydrate'); }, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => ({
        chapter: async id => {
          requestedId = id;
          return {
            id, title: '第一章', content: '云端按需拉取的正文', rawContent: '',
            contentBlocks: [{type: 'text', text: '云端按需拉取的正文', style: 'body'}],
          };
        },
      })));
    expect(requestedId).toBe(`sync3:${bookId}:1`);
    expect(active.readerBodyState).toBeUndefined();
    expect(active.content).toBe('云端按需拉取的正文');
    expect(active.contentBlocks).toEqual([{type: 'text', text: '云端按需拉取的正文', style: 'body'}]);

    // Sync v3 active but book has no v3 body -> stays restoring
    const unavailable = await readReaderBody(f.db, store, '1901', link, async () => null, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => ({
        chapter: async () => { throw Error('book_body_unavailable'); },
      })));
    expect(unavailable).toEqual({rawContent: '', readerBodyState: 'restoring'});

    // Sync v3 active but network failed -> returns failed (retryable)
    const networkErr = await readReaderBody(f.db, store, '1901', link, async () => null, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => ({
        chapter: async () => { throw Error('network_timeout'); },
      })));
    expect(networkErr).toEqual({rawContent: '', readerBodyState: 'failed'});
  } finally { f.sql.close(); }
});

test('P2-B: SyncV3Http attaches X-WatchRSS-App-Version header on /sync/v3/* requests and strips it on directSend', async () => {
  const seenHeaders: Record<string, string>[] = [];
  const statusBody = utf8(canonical({
    protocolVersion: 3, accountId: ctx.accountId, libraryId: null, headSeq: '0',
    retentionFloor: '0', activeKeyVersion: 1, writable: true, migrationState: 'no_library',
  }));
  const transport = {
    request: async (req: {headers: Record<string, string>}) => {
      seenHeaders.push({...req.headers});
      return {status: 200, headers: {}, body: statusBody};
    },
  };

  const defaultApi = new SyncV3Http(transport, 'https://sync.example', async () => ({token: 'tok', deviceId: 'dev-1', appVersionCode: 1340}));
  await defaultApi.status();
  expect(seenHeaders[0]!['X-WatchRSS-App-Version']).toBe(watchAppVersion);
  expect(seenHeaders[0]!['X-WatchRSS-App-Version-Code']).toBe('1340');

  const customApi = new SyncV3Http(transport, 'https://sync.example', async () => ({
    token: 'tok', deviceId: 'dev-1', appVersionCode: 1341, appVersion: 'watch-2.0.6-5+1341',
  }));
  await customApi.status();
  expect(seenHeaders[1]!['X-WatchRSS-App-Version']).toBe('watch-2.0.6-5+1341');

  await defaultApi.directSend('GET', 'https://oss.example/blob', {'X-WatchRSS-App-Version': watchAppVersion, 'x-oss-meta': 'ok'});
  expect(seenHeaders[2]!['X-WatchRSS-App-Version']).toBeUndefined();
  expect(seenHeaders[2]!['x-oss-meta']).toBe('ok');
});
