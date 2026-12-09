import {describe, expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {encodeBase64, decodeBase64} from '@podjs/framework/bytes';
import {hex, sha256Hex} from '@podjs/framework/crypto';
import type {HttpResponse} from '../../src/cloud/types';
import {WatchCloudCodec} from '../../src/cloud/codec';
import {prepareCarrier, bodyObjectName, carrierBodyRevision} from '../../src/sync-v2/body-channel-codec';
import type {SigningPort} from '../../src/sync-v2/signing';
import {WatchBlockCache} from '../../src/sync-v3/block-cache';
import {WatchV3Books, resolveSyncV3BookChapterId} from '../../src/sync-v3/book-reader';
import {mergeBookShelf} from '../../src/sync-v3/book-shelf';
import {encodeCatalogPage} from '../../src/sync-v3/catalog';
import {canonical, concat, context, sealOp, text, utf8} from '../../src/sync-v3/crypto';
import {SyncV3ReaderHttp} from '../../src/sync-v3/reader-http';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {blobIdentity, catalogGzip, cid, sealManifest, sealRecord, type BlobKind} from '../../src/sync-v3/wrc3';
import {
  bindOfflineDownloads,
  cachedOfflineStatus,
  observeOfflineTarget,
  requestOfflineDownload,
  type OfflineBadgeState,
} from '../../src/reader/offline-download';
import {crypto, snapshotCrypto} from './crypto-fixture';

const accountId = '11111111-1111-4111-8111-111111111111';
const libraryId = '22222222-2222-4222-8222-222222222222';
const accountKey = new Uint8Array(32).fill(7);
const ctx = context(crypto, accountId, async v => (v === 1 ? accountKey : undefined));
const hlc = '1700000000000-0001-device01';

const b64url = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function sqlDb(sql: Database) {
  return {
    async query(query: string, params: readonly unknown[] = []) {
      return sql.query(query).all(...(params as never[])) as Record<string, unknown>[];
    },
    async execute(query: string, params: readonly unknown[] = []) {
      sql.query(query).run(...(params as never[]));
    },
    async transaction(statements: {sql: string; params?: readonly unknown[]}[]) {
      sql.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) sql.query(s.sql).run(...((s.params ?? []) as never[]));
        sql.exec('COMMIT');
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

const passthroughCipher = {
  seal: async (_aad: string, value: unknown) => JSON.stringify(value),
  open: async (_aad: string, raw: string) => JSON.parse(raw),
};

async function packBlob(kind: BlobKind, pages: Uint8Array[]) {
  const plain = concat(...pages), hash = await crypto.sha256(plain);
  const identity = await blobIdentity(ctx, 1, kind, hash), compressed = kind === 'catalog';
  const records = await Promise.all(pages.map((page, i) => sealRecord(ctx, 1, identity, i, plain.length, page, compressed ? catalogGzip(page) : undefined)));
  const wire = concat(...records), segmentCid = await cid(ctx, wire);
  const manifest = await sealManifest(ctx, 1, identity, {
    version: 3, blobKind: kind, blobId: hex(identity.id),
    chunkCount: pages.length, chunkPlainSize: 65536, chunksPerSegment: 2, compressed,
    plainSha256: hex(hash), plainTotalBytes: plain.length,
    segments: [{cid: segmentCid, chunkStart: 0, chunkCount: pages.length, wireBytes: wire.length, ...(compressed ? {chunkWireLens: records.map(r => r.length)} : {})}],
  });
  return {records, wire, segmentCid, manifest, manifestCid: await cid(ctx, manifest), identity};
}

describe('Watch offline book cache & Home/TOC cloud icons', () => {
  test('Bug #1 (WRC3 body): single-chapter ~2000-char TXT stays cached after reading to bottom, exiting, and cold offline reopen', async () => {
    const sql = new Database();
    try {
      const db = sqlDb(sql);
      const bookId = 'a'.repeat(64);
      const longBody = '这是一段用于测试单章两千字缓存持久化的中文正文内容。'.repeat(85);
      expect(longBody.length).toBeGreaterThan(2000);

      const chapterLine = utf8(JSON.stringify({chapterIndex: 1, title: '单章测试', contentText: longBody, contentHtml: null, url: 'https://watchrss.local/import-txt-novel/single/chapter/1'}) + '\n');
      const body = await packBlob('book_body', [chapterLine]);
      const catalogPage = encodeCatalogPage([{ordinal: 1, title: '单章测试', byteOffset: 0, byteLength: chapterLine.length}], true);
      const catalog = await packBlob('catalog', [catalogPage]);

      const files = new Map<string, Uint8Array>();
      const makeCache = () =>
        new WatchBlockCache(db, {
          read: async path => files.get(path),
          writeAtomic: async (path, bytes) => { files.set(path, new Uint8Array(bytes)); },
          remove: async path => { files.delete(path); },
          size: async path => files.get(path)?.length,
        }, 'test-scope');

      let networkCalls = 0;
      let offline = false;
      const api = new SyncV3ReaderHttp({
        request: async (req): Promise<HttpResponse> => {
          networkCalls++;
          if (offline) throw Error('network_offline');
          const digest = req.url.split('/').at(-1)!;
          if (digest === catalog.manifestCid) return {status: 200, headers: {}, body: catalog.manifest};
          if (digest === body.manifestCid) return {status: 200, headers: {}, body: body.manifest};
          const wire = digest === body.segmentCid ? body.wire : catalog.wire;
          const range = req.headers.Range;
          if (!range) return {status: 200, headers: {}, body: wire};
          const [first, last] = range.slice(6).split('-').map(Number);
          return {status: 206, headers: {'content-range': `bytes ${first}-${last}/${wire.length}`}, body: wire.subarray(first, last + 1)};
        },
      }, 'https://sync.example', async () => ({token: 'test', deviceId: 'watch'}));

      const store = new WatchSyncV3Store(db, 'test-scope', passthroughCipher, async () => { throw Error('unexpected upload'); });
      const payload = {title: '两千字单章TXT', chapterCount: 1, bodyManifestCid: body.manifestCid, catalogCid: catalog.manifestCid};
      const envelope = await sealOp(ctx, {
        entityId: bookId, entityType: 'book', hlc, opId: 'f1234567-0000-4000-8000-123456789001',
        keyVersion: 1, salt: b64url(await crypto.random(16)), nonce: b64url(await crypto.random(12)),
      }, payload);
      await store.apply(libraryId, '1', [{envelope: {...envelope, revision: '1', lastSeq: '1', deleted: false}, payload}]);

      const codec = new WatchCloudCodec(snapshotCrypto, {require() {}});
      const chapterId = `sync3:${bookId}:1`;

      // 1. First open online: downloads into WatchBlockCache
      const books = new WatchV3Books({context: ctx, api, store}, async () => { throw Error('unexpected file'); }, makeCache(), codec, 'watch-1', async () => {}, () => {});
      const firstRead = await books.chapter(chapterId);
      expect(firstRead?.content).toBe(longBody);
      expect(networkCalls).toBeGreaterThan(0);

      // 2. Scroll to bottom (progress = 1.0) + mark read, then exit (close)
      expect(await books.edit(chapterId, {progress: {offset: longBody.length, progress: 1, updatedAt: 1700000200000}})).toBe(true);
      expect(await books.edit(chapterId, {read: true})).toBe(true);
      expect(await books.bookOffline(`sync3:${bookId}`)).toBe(true);
      expect(await books.bookOffline(chapterId)).toBe(true);
      books.close();

      // 3. Go completely offline + cold-reopen WatchV3Books
      offline = true;
      const callsBeforeReopen = networkCalls;
      const progressEvents: string[] = [];
      const coldBooks = new WatchV3Books({context: ctx, api, store}, async () => { throw Error('unexpected file'); }, makeCache(), codec, 'watch-1', async () => {}, () => {});
      expect(await coldBooks.bookOffline(`sync3:${bookId}`)).toBe(true);
      const secondRead = await coldBooks.chapter(chapterId, ev => progressEvents.push(ev.stage));
      expect(secondRead?.content).toBe(longBody);
      expect(networkCalls).toBe(callsBeforeReopen);
      expect(progressEvents).toEqual([]);
      coldBooks.close();
    } finally {
      sql.close();
    }
  });

  test('Bug #1 (legacy carrier): foreground read publishes archive durably so exit + cold offline reopen requires zero re-download', async () => {
    const sql = new Database();
    try {
      const db = sqlDb(sql);
      const bookId = 'b'.repeat(64);
      const entityKey = 'c'.repeat(64);
      const scope = {repoId: '0'.repeat(32), libraryEpoch: '1', contentGeneration: '2'};
      const url = 'https://watchrss.local/import-txt-novel/single-legacy';
      const longBody = '旧载体单章两千字测试文本内容，读到底退出后再进不能重新下载。'.repeat(75);
      const raw = utf8(
        canonical({format: 'watchrss-book', version: 1, title: '旧载体单章', chapterCount: 1, kind: 'txt', sourceUrl: url}) + '\n' +
        canonical({chapterIndex: 1, title: '第一章', contentText: longBody, contentHtml: null, url: `${url}/chapter/1`}) + '\n',
      );
      const sourceHash = await cid(ctx, raw);
      const ready = await prepareCarrier({
        crypto: snapshotCrypto,
        signer: {sign: async () => new Uint8Array(64).fill(1)} as unknown as SigningPort,
        alias: 'test', authorDeviceId: '3'.repeat(32), scope,
        anchor: {commitOid: 'commit:sha256:' + '4'.repeat(64), revision: '1', rollbackGeneration: '0'},
        binding: {entityKey, bodyRevision: carrierBodyRevision('book', entityKey, sourceHash), kind: 'book', logicalId: bookId},
        key: accountKey, keyVersion: 1,
        objects: [{name: bodyObjectName('book', bookId), bytes: raw}],
      });
      const {carrierId} = ready.descriptor.body;

      let offline = false;
      let requests = 0;
      const api = new SyncV3ReaderHttp({
        request: async (req): Promise<HttpResponse> => {
          requests++;
          if (offline) throw Error('network_offline');
          const path = req.url.split('/v3')[1];
          if (path === '/legacy/carriers/' + carrierId) return {status: 200, headers: {}, body: utf8(canonical(ready.descriptor.body))};
          const body = ready.objects.get(path.split('/').at(-1)!);
          if (!body) throw Error('unexpected carrier request');
          return {status: 200, headers: {}, body};
        },
      }, 'https://sync.example', async () => ({token: 'test', deviceId: 'watch'}));

      const store = new WatchSyncV3Store(db, 'legacy-scope', passthroughCipher, async () => { throw Error('unexpected upload'); });
      const payload = {title: '旧载体单章', chapterCount: 1, legacyBody: {carrierId, packageBytes: raw.length}, sourceHash};
      const envelope = await sealOp(ctx, {
        entityId: bookId, entityType: 'book', hlc, opId: 'f1234567-0000-4000-8000-123456789002',
        keyVersion: 1, salt: b64url(await crypto.random(16)), nonce: b64url(await crypto.random(12)),
      }, payload);
      await store.apply(libraryId, '1', [{envelope: {...envelope, revision: '1', lastSeq: '1', deleted: false}, payload}]);

      const disk = new Map<string, Uint8Array>();
      const openReaders = new Map<string, {path: string; done: boolean}>();
      let tempSeq = 0;
      const host = async <T>(method: string, args: Record<string, unknown>): Promise<T> => {
        switch (method) {
          case 'file.createTemp': {
            const p = `books/.pod-write-tmp${++tempSeq}.part`;
            disk.set(p, new Uint8Array());
            return {path: p} as T;
          }
          case 'file.write': {
            const p = String(args.path);
            const cur = disk.get(p) ?? new Uint8Array();
            const next = concat(cur, decodeBase64(String(args.dataBase64)));
            disk.set(p, next);
            return {size: next.length} as T;
          }
          case 'file.stat': {
            const p = String(args.path);
            const data = disk.get(p);
            return {exists: !!data, file: !!data, size: data?.length ?? 0} as T;
          }
          case 'file.commit': {
            const src = String(args.path);
            const target = String(args.target);
            const data = disk.get(src)!;
            disk.set(target, new Uint8Array(data));
            return {path: target, size: data.length, sha256: sha256Hex(data)} as T;
          }
          case 'file.delete':
            disk.delete(String(args.path));
            return undefined as T;
          case 'file.openText': {
            const id = `r-${++tempSeq}`;
            openReaders.set(id, {path: String(args.path), done: false});
            return {id} as T;
          }
          case 'file.readTextChunk': {
            const state = openReaders.get(String(args.id))!;
            if (state.done) return {text: '', eof: true} as T;
            state.done = true;
            return {text: text(disk.get(state.path)!), eof: true} as T;
          }
          case 'file.closeText':
            openReaders.delete(String(args.id));
            return undefined as T;
          case 'file.read': {
            const data = disk.get(String(args.path))!;
            const offset = Number(args.offset);
            const maxBytes = Number(args.maxBytes);
            return {dataBase64: encodeBase64(data.subarray(offset, offset + maxBytes)), size: data.length} as T;
          }
          default:
            throw Error(`unexpected host method: ${method}`);
        }
      };

      const codec = new WatchCloudCodec(snapshotCrypto, {require() {}});
      const cache = new WatchBlockCache(db, {
        read: async () => undefined, writeAtomic: async () => {}, remove: async () => {},
      }, 'legacy-scope');
      const chapterId = `sync3:${bookId}:1`;

      // Foreground read -> should durably publish books/<storageId>-<sourceHash>.jsonl
      const books = new WatchV3Books({context: ctx, api, store}, host, cache, codec, 'watch-1', async () => {}, () => {});
      const first = await books.chapter(chapterId);
      expect(first?.content).toBe(longBody);
      expect(await books.bookOffline(`sync3:${bookId}`)).toBe(true);
      expect([...disk.keys()].some(p => p.endsWith(`-${sourceHash}.jsonl`))).toBe(true);
      expect([...disk.keys()].some(p => p.includes('/.pod-write-'))).toBe(false);
      await books.edit(chapterId, {progress: {offset: longBody.length, progress: 1, updatedAt: 1700000300000}});
      books.close();

      // Offline cold reopen -> must hit published .jsonl file with 0 network requests
      offline = true;
      const callsBefore = requests;
      const coldBooks = new WatchV3Books({context: ctx, api, store}, host, cache, codec, 'watch-1', async () => {}, () => {});
      expect(await coldBooks.bookOffline(`sync3:${bookId}`)).toBe(true);
      const second = await coldBooks.chapter(chapterId);
      expect(second?.content).toBe(longBody);
      expect(requests).toBe(callsBefore);
      coldBooks.close();
    } finally {
      sql.close();
    }
  });

  test('Bug #2: mergeBookShelf exposes offlineBook on local-channel-mapped Sync v3 books and resolves stale-alias chapters', async () => {
    const sql = new Database();
    try {
      const db = sqlDb(sql);
      sql.exec(`
        CREATE TABLE channels(id INTEGER PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL);
        CREATE TABLE articles(id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL, title TEXT NOT NULL, link TEXT, dedup_key TEXT);
        CREATE TABLE article_register_state(article_id TEXT PRIMARY KEY, item_id INTEGER, body_pending INTEGER DEFAULT 0);
        CREATE TABLE sync_books(book_id TEXT PRIMARY KEY, fingerprint TEXT, chapter_count INTEGER, state_json TEXT, registration_complete INTEGER DEFAULT 0);
        CREATE TABLE sync_book_aliases(book_id TEXT NOT NULL, chapter_index INTEGER NOT NULL, item_id INTEGER, article_id TEXT, url TEXT, channel_url TEXT);
      `);
      const idByAlias = '1'.repeat(64);
      const idByTitle = '2'.repeat(64);

      sql.run('INSERT INTO channels VALUES(10, ?, ?)', ['https://watchrss.local/import-txt-novel/book1', '土星之环']);
      sql.run('INSERT INTO channels VALUES(11, ?, ?)', ['https://watchrss.local/import-txt-novel/book2', '8223']);
      sql.run('INSERT INTO channels VALUES(12, ?, ?)', ['https://example.com/rss.xml', '普通RSS']);
      sql.run('INSERT INTO articles VALUES(100, 10, ?, ?, ?)', ['第1章', 'https://watchrss.local/import-txt-novel/book1/chapter/1', 'd1']);
      sql.run('INSERT INTO articles VALUES(101, 11, ?, ?, ?)', ['第1章', 'https://watchrss.local/import-txt-novel/book2/chapter/1', 'd2']);
      sql.run('INSERT INTO sync_books VALUES(?, ?, 10, ?, 1)', [idByAlias, 'f'.repeat(64), JSON.stringify({sourceUrl: 'https://watchrss.local/import-txt-novel/book1'})]);
      sql.run('INSERT INTO sync_book_aliases VALUES(?, 1, NULL, ?, ?, ?)', [idByAlias, 'a1', 'https://watchrss.local/import-txt-novel/book1/chapter/1', 'https://watchrss.local/import-txt-novel/book1']);

      const local = [
        {id: '10', title: '土星之环', url: 'https://watchrss.local/import-txt-novel/book1'},
        {id: '11', title: '8223', url: 'https://watchrss.local/import-txt-novel/book2'},
        {id: '12', title: '普通RSS', url: 'https://example.com/rss.xml'},
      ];
      const cloud = [
        {id: `sync3:${idByAlias}`, title: '土星之环', url: `https://watchrss.local/import-txt-novel/sync3-${idByAlias}`},
        {id: `sync3:${idByTitle}`, title: '8223.txt', url: `https://watchrss.local/import-txt-novel/sync3-${idByTitle}`},
      ];

      const merged = await mergeBookShelf(db, local, cloud);
      expect(merged.map(c => ({id: c.id, offlineBook: c.offlineBook}))).toEqual([
        {id: '10', offlineBook: `sync3:${idByAlias}`},
        {id: '11', offlineBook: `sync3:${idByTitle}`},
        {id: '12', offlineBook: undefined},
      ]);

      // resolveSyncV3BookChapterId resolves even when sync_book_aliases.item_id is NULL or alias row is missing
      expect(await resolveSyncV3BookChapterId(db, 100, async () => ({shelf: async () => cloud}))).toBe(`sync3:${idByAlias}:1`);
      expect(await resolveSyncV3BookChapterId(db, 101, async () => ({shelf: async () => cloud}))).toBe(`sync3:${idByTitle}:1`);
    } finally {
      sql.close();
    }
  });

  test('Bug #2: completing a full-book offline download clears both Home book badge and TOC article badges', async () => {
    let bookDownloaded = false;
    bindOfflineDownloads({
      async status({kind}) {
        if (kind === 'book') return bookDownloaded ? 'offline' : 'cloud';
        return bookDownloaded ? 'offline' : 'cloud';
      },
      async download(_target, report) {
        report(0.5);
        bookDownloaded = true;
        report(1);
      },
    });

    const bookStates: Array<OfflineBadgeState | undefined> = [];
    const articleStates: Array<OfflineBadgeState | undefined> = [];
    const offBook = observeOfflineTarget({kind: 'book', id: 'sync3:testbook'}, s => bookStates.push(s));
    const offArticle = observeOfflineTarget({kind: 'article', id: '101'}, s => articleStates.push(s));
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(bookStates.at(-1)).toEqual({kind: 'cloud'});
      expect(articleStates.at(-1)).toEqual({kind: 'cloud'});
      expect(cachedOfflineStatus({kind: 'article', id: '101'})).toBe('cloud');

      requestOfflineDownload({kind: 'book', id: 'sync3:testbook'});
      await new Promise(r => setTimeout(r, 10));

      expect(bookStates.at(-1)).toBeUndefined();
      expect(articleStates.at(-1)).toBeUndefined();
      expect(cachedOfflineStatus({kind: 'article', id: '101'})).toBe('offline');
    } finally {
      offBook();
      offArticle();
    }
  });
});
