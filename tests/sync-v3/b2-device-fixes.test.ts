import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {decodeBase64, encodeBase64} from '@podjs/framework/bytes';
import {hex, unhex} from '@podjs/framework/crypto';
import {BookSyncActions} from '../../src/books/actions';
import {bookFingerprint, bookId as makeBookId, chapterHash, mergeBookReading, type BookReading, type BookState} from '../../src/books/protocol';
import {BookReadingDelta} from '../../src/books/reading-delta';
import {readingLeafHash} from '../../src/books/reading-hash';
import {SqlBookStore} from '../../src/books/store';
import {WatchCloudCodec} from '../../src/cloud/codec';
import {canonical as canonicalRecord} from '../../src/cloud/records';
import {watchAppVersion} from '../../src/core/app-version';
import {initializeSchema} from '../../src/core/schema';
import {initializeMemoSchema} from '../../src/notes/schema';
import {readReaderBody} from '../../src/reader/body-state';
import {ImportedTextStore} from '../../src/reader/imported-text';
import {deviceOrder} from '../../src/sync/saved-state';
import {stableArticleId} from '../../src/sync/local-manifest';
import {businessRevision, installBusinessRevision} from '../../src/sync-v2/business-revision';
import {WatchBlockCache} from '../../src/sync-v3/block-cache';
import {businessIntents, watchHlc} from '../../src/sync-v3/business-model';
import {WatchV3Business} from '../../src/sync-v3/business-sync';
import {createSyncV3ReaderKeyResolver, readSyncV3PendingBookChapter, WatchV3Books} from '../../src/sync-v3/book-reader';
import {mergeBookShelf} from '../../src/sync-v3/book-shelf';
import {encodeCatalogPage} from '../../src/sync-v3/catalog';
import {canonical, concat, context, naturalId, randomOp, sealOp, utf8} from '../../src/sync-v3/crypto';
import {SyncV3Http, type Entity, type Status} from '../../src/sync-v3/http';
import type {BookProgress} from '../../src/sync-v3/merge';
import {SyncV3ReaderHttp} from '../../src/sync-v3/reader-http';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {createWatchSyncV3, syncWatchV3Business} from '../../src/sync-v3/watch-runtime';
import {blobIdentity, catalogGzip, cid, sealManifest, sealRecord, type BlobKind} from '../../src/sync-v3/wrc3';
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
    await syncWatchV3Business(ctx, api, store, status, async () => new WatchV3Business(db, store, ctx, api, metadata, status, watchDev));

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

test('P0-shelf: mergeBookShelf works without SQLite JSON1 extension (no json_extract)', async () => {
  const f = await bleFixture();
  try {
    const idRegistered = '1'.repeat(64);
    const idDeleted = '2'.repeat(64);
    const idIncomplete = '3'.repeat(64);
    const idCloudOnly = '4'.repeat(64);
    const idMalformed = '5'.repeat(64);

    f.sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,1,?,1)',
      [idRegistered, 'a'.repeat(64), JSON.stringify({sourceUrl: 'https://watchrss.local/import-txt-novel/reg', deleted: false})]);
    f.sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,1,?,1)',
      [idDeleted, 'b'.repeat(64), JSON.stringify({sourceUrl: 'https://watchrss.local/import-txt-novel/del', deleted: true})]);
    f.sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,1,?,0)',
      [idIncomplete, 'c'.repeat(64), JSON.stringify({sourceUrl: 'https://watchrss.local/import-txt-novel/inc', deleted: false})]);
    f.sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,1,?,0)',
      [idMalformed, 'd'.repeat(64), '{not-valid-json']);

    for(let index=6;index<=68;index++){
      const id=index.toString(16).padStart(64,'f');
      f.sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,1,?,1)',
        [id,id,'{}']);
    }
    f.sql.run("INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,url,channel_url) VALUES(?,1,'alias','https://example.com/chapter',?)",[idRegistered,'https://example.com/native-route']);
    const batches:number[]=[];
    const noJson1Db = {
      query: async (statement: string, params: readonly unknown[] = []) => {
        if (/\bjson_(?:extract|valid|type|object|array|each|tree|set|insert|replace|remove|patch|quote|group_array|group_object)\b/i.test(statement)) {
          throw Error(`no such function: json_extract (code 1 SQLITE_ERROR) in "${statement}"`);
        }
        if(statement.includes("SELECT DISTINCT book_id,channel_url"))batches.push(params.length);
        return f.db.query(statement, params);
      },
    };

    const local = [
      {id: '10', title: 'Local Registered', url: 'https://example.com/native-route'},
      {id: '11', title: 'Local Deleted', url: 'https://watchrss.local/import-txt-novel/del'},
      {id: '12', title: 'Local Incomplete', url: 'https://watchrss.local/import-txt-novel/inc'},
      {id: '13', title: 'Regular RSS', url: 'https://example.com/feed.xml'},
    ];
    const cloud = [
      {id: `sync3:${idRegistered}`, title: 'Cloud Registered', url: `https://watchrss.local/import-txt-novel/sync3-${idRegistered}`},
      {id: `sync3:${idIncomplete}`, title: 'Cloud Incomplete', url: `https://watchrss.local/import-txt-novel/sync3-${idIncomplete}`},
      {id: `sync3:${idCloudOnly}`, title: 'Cloud Only', url: `https://watchrss.local/import-txt-novel/sync3-${idCloudOnly}`},
    ];

    const merged = await mergeBookShelf(noJson1Db, local, cloud);
    expect(batches).toEqual([64,3]);
    expect(merged.map(c => c.id)).toEqual([
      '10',
      '13',
      `sync3:${idIncomplete}`,
      `sync3:${idCloudOnly}`,
    ]);
  } finally { f.sql.close(); }
});

test('P2-B-e2e: legacy body_pending=1 book chapter reads end-to-end via Sync v3 WatchV3Books + createSyncV3ReaderKeyResolver', async () => {
  const f = await bleFixture();
  const textStore = new ImportedTextStore({stat: async () => ({file: false, size: 0}), read: async () => new Uint8Array()});
  const bookId = 'f'.repeat(64);
  const libId = '22222222-2222-4222-8222-222222222222';
  const bookUrl = 'https://watchrss.local/import-txt-novel/t-real-bt-sync-r2-03';
  const ch1Url = `${bookUrl}/chapter/1`;
  try {
    const headerLine = utf8(canonical({
      format: 'watchrss-book', version: 1, title: 'T-REAL-BT-SYNC-R2-03',
      chapterCount: 1, sourceUrl: bookUrl, kind: 'txt',
    }) + '\n');
    const ch1Line = utf8(canonical({
      chapterIndex: 1, title: '第1章 测试章', contentText: '第1章真实正文内容', contentHtml: null, url: ch1Url,
    }) + '\n');
    const bodyPlain = concat(headerLine, ch1Line);
    const catalogPlain = encodeCatalogPage([{
      ordinal: 1, title: '第1章 测试章', byteOffset: headerLine.length, byteLength: ch1Line.length,
    }], true);

    async function packBlob(kind: BlobKind, plain: Uint8Array) {
      const hash = await crypto.sha256(plain);
      const identity = await blobIdentity(ctx, 1, kind, hash);
      const compressed = kind === 'catalog';
      const record = await sealRecord(ctx, 1, identity, 0, plain.length, plain, compressed ? catalogGzip(plain) : undefined);
      const segmentCid = await cid(ctx, record);
      const manifest = await sealManifest(ctx, 1, identity, {
        version: 3, blobKind: kind, blobId: hex(identity.id), chunkCount: 1, chunkPlainSize: 65536,
        chunksPerSegment: 8, compressed, plainSha256: hex(hash), plainTotalBytes: plain.length,
        segments: [{cid: segmentCid, chunkStart: 0, chunkCount: 1, wireBytes: record.length,
          ...(compressed ? {chunkWireLens: [record.length]} : {})}],
      });
      return {manifest, manifestCid: await cid(ctx, manifest), segment: record, segmentCid};
    }

    const bodyBlob = await packBlob('book_body', bodyPlain);
    const catalogBlob = await packBlob('catalog', catalogPlain);
    const blobs = new Map<string, Uint8Array>([
      [bodyBlob.manifestCid, bodyBlob.manifest],
      [bodyBlob.segmentCid, bodyBlob.segment],
      [catalogBlob.manifestCid, catalogBlob.manifest],
      [catalogBlob.segmentCid, catalogBlob.segment],
    ]);

    f.sql.run('INSERT INTO channels(id,url,title,created_at) VALUES(92,?,?,0)', [bookUrl, 'T-REAL-BT-SYNC-R2-03']);
    f.sql.run('INSERT INTO articles(id,channel_id,title,content,description,link,dedup_key,fetched_at) VALUES(1902,92,?,?,?,?,?,0)',
      ['第1章 测试章', null, 'preview', ch1Url, 'r2-03-ch-1']);
    f.sql.run('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,1,?,1)',
      [bookId, 'e'.repeat(64), JSON.stringify({sourceUrl: bookUrl, deleted: false})]);
    f.sql.run('INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES(?,1,?,1902,?,?)',
      [bookId, 'r2-03-ch-1', ch1Url, bookUrl]);
    f.sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('r2-03-ch-1',1902,1,'{}','{}')");

    const v3Store = new WatchSyncV3Store(f.db, 'p2b-e2e', cipher, async () => { throw Error('unused'); });
    const bookEnvelope = await sealOp(ctx, await randomOp(ctx, {
      entityType: 'book', entityId: bookId, hlc: watchHlc(1000, auth.phoneDeviceId), keyVersion: 1,
    }), {
      bookId, title: 'T-REAL-BT-SYNC-R2-03', chapterCount: 1,
      bodyManifestCid: bodyBlob.manifestCid, catalogCid: catalogBlob.manifestCid,
      bodyFormat: 'watchrss-book-jsonl.v1', legacyBody: null,
    });
    await v3Store.stage(libId, '1', [{
      envelope: {...bookEnvelope, revision: '1', lastSeq: '1', deleted: false},
      payload: {
        bookId, title: 'T-REAL-BT-SYNC-R2-03', chapterCount: 1,
        bodyManifestCid: bodyBlob.manifestCid, catalogCid: catalogBlob.manifestCid,
        bodyFormat: 'watchrss-book-jsonl.v1', legacyBody: null,
      },
    }], true);
    await v3Store.replace(libId, '1');

    const blobRequests: {cid: string; range?: string}[] = [];
    const makeApi = () => new SyncV3ReaderHttp({
      request: async req => {
        const requestedCid = req.url.split('/blobs/')[1]!;
        const rangeHeader = req.headers.Range;
        blobRequests.push({cid: requestedCid, range: rangeHeader});
        const wire = blobs.get(requestedCid);
        if (!wire) return {status: 404, headers: {} as Record<string, string>, body: new Uint8Array()};
        if (rangeHeader) {
          const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
          const start = Number(match[1]), end = Number(match[2]);
          return {
            status: 206,
            headers: {'content-range': `bytes ${start}-${end}/${wire.length}`} as Record<string, string>,
            body: wire.subarray(start, end + 1),
          };
        }
        return {status: 200, headers: {} as Record<string, string>, body: wire};
      },
    }, 'https://sync.example', async () => ({token: 'tok', deviceId: auth.watchDeviceId}));

    const cacheFiles = new Map<string, Uint8Array>();
    const makeBooks = (readKey: (version: number) => Promise<Uint8Array | undefined>) => new WatchV3Books(
      {context: context(crypto, seed.accountId, readKey), api: makeApi(), store: v3Store},
      async () => { throw Error('unexpected file host call'); },
      new WatchBlockCache(f.db, {
        read: async p => cacheFiles.get(p),
        writeAtomic: async (p, b) => { cacheFiles.set(p, b.slice()); },
        remove: async p => { cacheFiles.delete(p); },
        size: async p => cacheFiles.get(p)?.length,
      }, 'p2b-e2e'),
      new WatchCloudCodec({} as never, {require() {}}),
      auth.watchDeviceId,
      async () => {},
      () => {},
    );

    // 1) Regression check: un-bootstrapped key resolver (old bug) stops after 1st GET /blobs/{catalogCid} (200) -> failed
    const brokenBooks = makeBooks(async () => undefined);
    const broken = await readReaderBody(f.db, textStore, '1902', ch1Url, async () => null, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => brokenBooks));
    expect(broken).toEqual({rawContent: '', readerBodyState: 'failed'});
    expect(blobRequests).toEqual([{cid: catalogBlob.manifestCid, range: undefined}]);

    // 2) Fixed path (warm heldKeys): returns defensive copy with 0 bootstrap calls and reads chapter end-to-end
    blobRequests.length = 0;
    const held = new Map<number, Uint8Array>([[1, new Uint8Array(accountKey)]]);
    let bootstrapCount = 0;
    const warmKey = createSyncV3ReaderKeyResolver({
      userId: seed.accountId,
      check: async () => {},
      heldKey: v => held.get(v),
      readVerifiedKey: async () => undefined,
      bootstrapKeys: async () => { bootstrapCount++; },
    });
    const warmBooks = makeBooks(warmKey);
    const restoredWarm = await readReaderBody(f.db, textStore, '1902', ch1Url, async () => null, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => warmBooks));
    expect(bootstrapCount).toBe(0);
    expect(restoredWarm.readerBodyState).toBeUndefined();
    expect(restoredWarm.content).toBe('第1章真实正文内容');
    expect(restoredWarm.contentBlocks).toEqual([{type: 'text', text: '第1章真实正文内容', style: 'body'}]);
    expect(blobRequests.length).toBe(4);

    // Recreate both the reader and the cache object, with all cloud blobs unavailable.
    blobRequests.length = 0;
    const savedBlobs = new Map(blobs);
    blobs.clear();
    const reopened = makeBooks(warmKey);
    const local = await readReaderBody(f.db, textStore, '1902', ch1Url, async () => null, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => reopened));
    expect(local.content).toBe(restoredWarm.content);
    expect(blobRequests).toEqual([]);
    for (const [cid, bytes] of savedBlobs) blobs.set(cid, bytes);

    // 3) Fixed path (cold start without heldKeys): bootstraps verified keys once and completes chapter read
    cacheFiles.clear();
    blobRequests.length = 0;
    let verifiedKey: Uint8Array | undefined;
    const coldKey = createSyncV3ReaderKeyResolver({
      userId: seed.accountId,
      check: async () => {},
      heldKey: () => undefined,
      readVerifiedKey: async (_u, v) => v === 1 ? verifiedKey : undefined,
      bootstrapKeys: async () => {
        bootstrapCount++;
        verifiedKey = new Uint8Array(accountKey);
      },
    });
    const coldBooks = makeBooks(coldKey);
    const restoredCold = await readReaderBody(f.db, textStore, '1902', ch1Url, async () => null, 'preview',
      itemId => readSyncV3PendingBookChapter(f.db, itemId, async () => coldBooks));
    expect(bootstrapCount).toBe(1);
    expect(restoredCold.readerBodyState).toBeUndefined();
    expect(restoredCold.content).toBe('第1章真实正文内容');
  } finally { f.sql.close(); }
});


test('an RSS refresh does not capture projected phone bookmarks as new watch saves', async () => {
  const f = await bleFixture();
  try {
    await initializeMemoSchema(f.db);
    const libraryId = '11111111-1111-4111-8111-111111111111';
    const deviceId = 'watch';
    const status: Status = {protocolVersion:3, accountId:ctx.accountId, libraryId, headSeq:'1',
      retentionFloor:'0', activeKeyVersion:1, writable:true, migrationState:'v3_ready'};
    const api = new SyncV3Http({request: async () => {throw Error('unexpected network request');}},
      'https://sync.example', async () => ({token:'test',deviceId}));
    const store = new WatchSyncV3Store(f.db,'capture',cipher,async()=>{throw Error('unexpected local blob');});
    const hlc = watchHlc(200, 'phone');
    const business = new WatchV3Business(f.db,store,ctx,api,f.repo,status,deviceId);
    const basis = await business.capture();
    const bookmarks = await Promise.all([false,true].map(async sameId=>{
      const url = 'https://example.com/phone-bookmark/'+sameId;
      const nativeId = await stableArticleId(url,f.ports.text.parseUri,f.codec);
      const itemId = sameId ? nativeId : 'f'.repeat(64);
      const bookmarkId = await naturalId(ctx,'bookmark','\n'+itemId);
      const routing = await randomOp(ctx,{entityType:'bookmark',entityId:bookmarkId,keyVersion:1,hlc});
      return {envelope:{...routing,revision:'1',lastSeq:'1',deleted:false,ciphertext:''},
        payload:{bookmarkId,channelId:null,itemId,articleId:itemId,url,title:'Phone bookmark',publishedAtMs:100,
          starred:true,readLater:false,independent:false,updatedHlc:hlc,savedAtMs:200}};
    }));
    await store.apply(libraryId,'1',bookmarks);
    await business.project(basis);
    const locals = await f.db.query('SELECT id,is_saved FROM articles ORDER BY link');
    expect(locals.map(row=>row.is_saved)).toEqual([1,1]);
    // The previous build queued both same-ID edits and new duplicates.
    for (const [index,local] of locals.entries()) {
      const {articles:[article]} = await f.repo.cloudRestoreMetadata({itemIds:[Number(local.id)]},undefined,true);
      async function* nativeArticle() {
        yield {kind:'article' as const,id:article.articleId,value:{...article,importedAt:0},deleted:false};
      }
      for await (const echo of businessIntents(ctx,deviceId,nativeArticle(),false)) {
        const sameId = echo.entityId === bookmarks[index].envelope.entityId;
        expect(sameId).toBe(index===1);
        const queuedHlc = watchHlc(300,deviceId);
        await store.queue({...echo,expectedVersion:sameId?'1':'0',hlc:queuedHlc,payload:{...echo.payload,updatedHlc:queuedHlc}});
      }
    }
    await f.db.execute("INSERT INTO channels(id,url,title,created_at) VALUES(50,'https://example.org/feed','RSS',1)");
    await f.db.transaction(Array.from({length:128},(_,index)=>({
      sql:'INSERT INTO articles(channel_id,title,link,dedup_key,fetched_at) VALUES(50,?,?,?,1)',
      params:['RSS item','https://example.org/item/'+index,'item-'+index],
    })));
    await business.capture();
    expect((await store.pending()).filter(intent=>intent.entityType==='bookmark')).toEqual([]);

    await f.db.execute("INSERT INTO article_saved_states VALUES(?,'watchLater',1,400,-400)",[locals[0].id]);
    await business.capture();
    expect((await store.pending()).filter(intent=>intent.entityType==='bookmark')).toMatchObject([
      {payload:{readLater:true}},
    ]);
  } finally { f.sql.close(); }
});

test('RSS read cursor capture seals a null-prototype map in the production outbox', async () => {
  const f = await bleFixture();
  try {
    await initializeMemoSchema(f.db);
    const deviceId = 'watch', libraryId = '11111111-1111-4111-8111-111111111111';
    const account = {userId:ctx.accountId,backendBaseUrl:'https://sync.example',watchDeviceToken:'fixture'};
    const localKey = encodeBase64(accountKey);
    const host = (async (method,args) => {
      if (method === 'sql.query') return f.db.query(args.sql as string,args.params as unknown[]);
      if (method === 'sql.transaction') return f.db.transaction(args.statements as Parameters<typeof f.db.transaction>[0]);
      if (method === 'secure.get') return {exists:true,value:localKey};
      if (method === 'crypto.aesGcmEncrypt') {
        const nonce = await crypto.random(12);
        const bytes = await crypto.encrypt(accountKey,nonce,decodeBase64(String(args.dataBase64)),decodeBase64(String(args.aadBase64)));
        return {nonceBase64:encodeBase64(nonce),ciphertextBase64:encodeBase64(bytes)};
      }
      if (method === 'crypto.aesGcmDecrypt') {
        const bytes = await crypto.decrypt(accountKey,decodeBase64(String(args.nonceBase64)),decodeBase64(String(args.ciphertextBase64)),decodeBase64(String(args.aadBase64)));
        return {dataBase64:encodeBase64(bytes)};
      }
      throw Error(method);
    }) as import('../../src/cloud/host-primitives').CloudHostRequest;
    const runtime = createWatchSyncV3({host,guard:{require(){}},account,deviceId,
      session:async()=>account,key:async()=>accountKey,transport:{request:async()=>{throw Error('unexpected network request');}}});
    const status: Status = {protocolVersion:3,accountId:ctx.accountId,libraryId,headSeq:'0',
      retentionFloor:'0',activeKeyVersion:1,writable:true,migrationState:'v3_ready'};
    const business = new WatchV3Business(f.db,runtime.store,ctx,runtime.api,f.repo,status,deviceId);
    await business.capture();
    await f.db.execute("INSERT INTO channels(id,url,title,created_at) VALUES(50,'https://example.org/feed','RSS',1)");
    await f.db.execute("INSERT INTO articles(id,channel_id,title,link,dedup_key,fetched_at,is_read) VALUES(50,50,'read','https://example.org/item','read',1,1)");
    await f.db.execute("INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash) VALUES(50,1,100,0,'')");
    const basis = await business.capture();
    expect(await runtime.store.adoption()).toMatchObject(basis);
    const cursor = (await runtime.store.pending()).find(intent=>intent.entityType==='channel_cursor');
    expect(cursor?.payload.extraReadItemIds).toHaveLength(1);
    expect(Object.values(cursor!.payload.itemStamps as Record<string,unknown>)).toEqual([
      {read:{hlc:watchHlc(100,deviceId),v:1}},
    ]);
  } finally { f.sql.close(); }
});

test('standalone bookmark cold restore and read-only edits retain the cloud identity and newer local state',async()=>{
  const f = await bleFixture();
  try {
    await initializeMemoSchema(f.db);
    const libraryId='11111111-1111-4111-8111-111111111111',deviceId='watch';
    const status:Status={protocolVersion:3,accountId:ctx.accountId,libraryId,headSeq:'1',
      retentionFloor:'0',activeKeyVersion:1,writable:true,migrationState:'v3_ready'};
    const api = new SyncV3Http({request:async()=>{throw Error('unexpected network');}},
      'https://sync.example',async()=>({token:'test',deviceId}));
    const open=()=>new WatchSyncV3Store(f.db,'independent',cipher,async()=>{throw Error('unexpected local blob');});
    const business=()=>new WatchV3Business(f.db,open(),ctx,api,f.repo,status,deviceId);
    const url='https://example.com/standalone',itemId='e'.repeat(64);
    const bookmarkId=await naturalId(ctx,'bookmark','\n'+itemId);
    const hlc=watchHlc(200,'phone');
    const routing=await randomOp(ctx,{entityType:'bookmark',entityId:bookmarkId,keyVersion:1,hlc});
    const remote={envelope:{...routing,revision:'1',lastSeq:'1',deleted:false,ciphertext:''},
      payload:{bookmarkId,channelId:null,itemId,articleId:itemId,url,title:'Standalone',publishedAtMs:100,
        starred:true,readLater:false,independent:false,read:true,updatedHlc:hlc,savedAtMs:150}};
    const basis=await business().capture();
    await open().apply(libraryId,'1',[remote]);
    await business().project(basis);
    const read=async()=>f.db.query('SELECT a.is_read,r.changed_at,r.position_bytes FROM articles a LEFT JOIN article_reading_state r ON r.article_id=a.id');
    expect(await read()).toEqual([{is_read:1,changed_at:200,position_bytes:0}]);
    const cold=await business().capture();
    expect(await open().pending()).toEqual([]);
    await business().project(cold);
    const edit=async(value:number,clock:number)=>{
      await f.db.execute('UPDATE articles SET is_read=?',[value]);
      await f.db.execute('UPDATE article_reading_state SET changed_at=?,position_bytes=27',[clock]);
    };
    await edit(0,299);
    await business().project(await businessRevision(f.db));
    expect(await read()).toEqual([{is_read:0,changed_at:299,position_bytes:27}]);
    await edit(0,300);
    await business().capture();
    expect(await open().pending()).toMatchObject([{entityId:bookmarkId,payload:{read:false,independent:false,starred:true,itemId}}]);
    await edit(1,400);
    await business().capture();
    expect(await open().pending()).toMatchObject([{entityId:bookmarkId,payload:{read:true,independent:false,starred:true,itemId}}]);
  } finally { f.sql.close(); }
});
