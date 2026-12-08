import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {SyncV2Lifetime} from '../../src/sync-v2/lifetime';
import {OfflineQueue} from '../../src/sync-v3/offline-queue';
import {hex} from '@podjs/framework/crypto';
import {__pumpPodEvents} from '@podjs/framework/watch';
import type {HttpResponse, RequestLifetime} from '../../src/cloud/types';
import {WatchV3Books} from '../../src/sync-v3/book-reader';
import {bookIdPrefix} from '../../src/sync-v3/book-id';
import {SyncV3ReaderHttp} from '../../src/sync-v3/reader-http';
import type {WatchV3Runtime} from '../../src/sync-v3/watch-runtime';
import type {WatchCloudCodec} from '../../src/cloud/codec';
import {WatchBlockCache, watchCacheInvalidation} from '../../src/sync-v3/block-cache';
import {encodeCatalogPage} from '../../src/sync-v3/catalog';
import {concat, context, text, utf8} from '../../src/sync-v3/crypto';
import {DemandReader} from '../../src/sync-v3/demand';
import {BookPrefetch, type PrefetchBook} from '../../src/sync-v3/prefetch';
import {blobIdentity, catalogGzip, chunkSize, cid, sealManifest, sealRecord, manifestIndex, type BlobKind} from '../../src/sync-v3/wrc3';
import type {ArticleDownloadProgress} from '../../src/ui/service';
import {crypto} from './crypto-fixture';

const ctx = context(crypto, '66666666-7777-4888-8999-aaaaaaaaaaaa', async () => new Uint8Array(32));

async function fixture(budget?: number, removed?: () => void) {
  const db = new Database();
  const files = new Map<string, Uint8Array>();
  const objects = new Map<string, Uint8Array>();
  const names = new Map<string, string>();
  const calls: string[] = [];
  const cache = new WatchBlockCache({
    query: async (sql, params) => db.query(sql).all(...(params ?? []) as string[]) as Record<string, unknown>[],
    transaction: async statements => {
      db.transaction(() => statements.forEach(({sql, params}) => db.run(sql, (params ?? []) as string[])))();
    },
  }, {read: async path => files.get(path), writeAtomic: async (path, bytes) => { files.set(path, bytes); },
    remove: async path => { files.delete(path); }, size: async path => files.get(path)?.length}, 'test', budget, Date.now, removed);
  async function blob(name: string, kind: BlobKind, pages: Uint8Array[]) {
    const plain = concat(...pages), hash = await crypto.sha256(plain);
    const identity = await blobIdentity(ctx, 1, kind, hash);
    const compressed = kind === 'catalog';
    const segments = [];
    for (const [i, page] of pages.entries()) {
      const record = await sealRecord(ctx, 1, identity, i, plain.length, page, compressed ? catalogGzip(page) : undefined);
      const key = await cid(ctx, record);
      names.set(key, name + i);
      objects.set(key, record);
      segments.push({cid:key, chunkStart:i, chunkCount:1, wireBytes:record.length,
        ...(compressed ? {chunkWireLens:[record.length]} : {})});
    }
    const wire = await sealManifest(ctx, 1, identity, {version:3, blobKind:kind, blobId:hex(identity.id),
      chunkCount:pages.length, chunkPlainSize:chunkSize, chunksPerSegment:1, compressed,
      plainSha256:hex(hash), plainTotalBytes:plain.length, segments});
    const key = await cid(ctx, wire);
    names.set(key, name + 'M');
    objects.set(key, wire);
    return key;
  }
  async function book(name: string, updatedAt?: number): Promise<PrefetchBook> {
    const entries = Array.from({length:101}, (_, i) => ({ordinal:i+1, title:name+i,
      byteOffset:i === 100 ? chunkSize : i, byteLength:i === 100 ? chunkSize * 2 : 1}));
    const catalogCid = await blob(name+'C', 'catalog', [
      encodeCatalogPage(entries.slice(0,100), false), encodeCatalogPage(entries.slice(100), true)]);
    const bodyManifestCid = await blob(name+'B', 'book_body',
      Array.from({length:3}, (_, i) => new Uint8Array(chunkSize).fill(name.charCodeAt(0)+i)));
    return {catalogCid, bodyManifestCid, chapterCount:101, currentOrdinal:updatedAt ? 101 : 0, updatedAt};
  }
  const books = [await book('A'), await book('B', 1), await book('C', 2)];
  const hooks = {fetch: async (_name: string) => {}};
  const reader = new DemandReader(ctx, {blob: async key => {
    const name = names.get(key)!;
    calls.push(name);
    await hooks.fetch(name);
    return objects.get(key)!;
  }}, cache, false);
  const prefetch = new BookPrefetch(reader);
  return {books, blob, hooks, calls, reader, files, cache, names, objects, prefetch, start: () => prefetch.start(async () => books), close: () => db.close()};
}

test('metadata precedes bodies and every book warms one chapter before bulk blocks', async () => {
  const f = await fixture();
  try {
    await f.start();
    expect(f.calls).toEqual(['ACM','ABM','AC0','AC1','BCM','BBM','BC0','BC1','CCM','CBM','CC0','CC1',
      'CB1','CB2','BB1','BB2','AB0','CB0','BB0','AB1','AB2']);
    f.calls.length = 0;
    await f.start();
    expect(f.calls).toEqual([]);
  } finally { f.close(); }
});

function gate() {
  let resolve!: () => void;
  const wait = new Promise<void>(r => { resolve = r; });
  return {wait, resolve};
}

test('foreground reads through a stalled background manifest and reports each body chunk', async () => {
  const f = await fixture(), started = gate(), release = gate();
  try {
    f.hooks.fetch = async () => { f.hooks.fetch = async () => {}; started.resolve(); await release.wait; };
    const background = f.start();
    await started.wait;
    const events: ArticleDownloadProgress[] = [];
    await f.reader.chapter(f.books[0], 101, () => {}, event => events.push(event));
    expect(events.map(e => [e.stage,e.loadedChunks,e.totalChunks,e.percent])).toEqual([
      ['connecting',0,0,0],['catalog',0,0,0],['body',0,2,0],['body',1,2,50],['body',2,2,100],['preparing',2,2,100]]);
    release.resolve();
    await background;
    expect(f.calls).toContain('AB0');
  } finally { release.resolve(); f.close(); }
});

test('cancelling in flight discards the response, and network failure stops the scan', async () => {
  const f = await fixture(), started = gate(), release = gate();
  try {
    f.hooks.fetch = async () => { started.resolve(); await release.wait; };
    const background = f.start();
    await started.wait;
    f.prefetch.cancel();
    release.resolve();
    await background;
    expect(f.files.size).toBe(0);
    expect(f.calls).toEqual(['ACM']);
    f.hooks.fetch = async () => { throw Error('offline'); };
    await f.start();
    expect(f.calls).toEqual(['ACM','ACM']);
  } finally { release.resolve(); f.close(); }
});

test('background stops at the cache limit and preserves the foreground chapter', async () => {
  const f = await fixture(150_000);
  try {
    await f.reader.chapter(f.books[0], 101, () => {});
    const reading = [...f.files.keys()];
    expect(reading.length).toBe(5);
    await f.start();
    expect(f.calls).not.toContain('CB2');
    for (const path of reading) expect(f.files.has(path)).toBe(true);
    expect([...f.files.values()].reduce((n,b) => n+b.length,0)).toBeLessThanOrEqual(150_000);
  } finally { f.close(); }
});

test('a Watch directory read cancels the active prefetch request and resumes when all foreground reads settle', async () => {
  const f = await fixture(), started = gate(), release = gate(), resumed = gate();
  const operations: string[] = [];
  let backgroundCalls = 0;
  const rows = f.books.map((book, index) => ({
    envelope: {entityId: String(index), hlc: '000000000000' + (index + 1) + '-0000-0'},
    payload: {...book, title: 'Book ' + index},
  }));
  const readerApi = (lifetime?: RequestLifetime): Pick<SyncV3ReaderHttp, 'blob' | 'prefetchDownloadUrls' | 'reportCorruptBlob' | 'clearDirectCache'> => ({
    blob: async id => {
      operations.push((lifetime ? 'background:' : 'foreground:') + f.names.get(id));
      if (lifetime && ++backgroundCalls === 1) {
        await new Promise<never>((_resolve, reject) => {
          lifetime.onCancel(() => { operations.push('cancelled'); reject(Error('cancelled')); });
          started.resolve();
        });
      }
      if (lifetime && backgroundCalls === 2) resumed.resolve();
      if (!lifetime && f.names.get(id) === 'BCM') await release.wait;
      return f.objects.get(id)!;
    },
    prefetchDownloadUrls: async () => {}, reportCorruptBlob: async () => null, clearDirectCache: () => {},
  });
  const store = {
    cursor: async () => ({libraryId:'library',after:'1'}),
    books: async (after: string) => after ? [] : rows,
    project: async (kind: string, id: string) => kind === 'book' ? rows[Number(id)] : undefined,
    intent: async () => undefined,
  };
  const books = new WatchV3Books({context:ctx,api:readerApi() as SyncV3ReaderHttp,store:store as unknown as WatchV3Runtime['store']},
    async () => { throw Error('unexpected host call'); }, f.cache, {} as WatchCloudCodec,
    'watch', async () => {}, () => {}, () => true, lifetime => readerApi(lifetime) as SyncV3ReaderHttp);
  const background = books.startPrefetch();
  try {
    await started.wait;
    const directory = books.directory('0', 0, 1);
    const around = books.around('1');
    expect((await directory).map(row => row.title)).toEqual(['A0']);
    expect(operations.slice(0, 2)).toEqual(['background:ACM', 'cancelled']);
    expect(backgroundCalls).toBe(1);
    release.resolve();
    expect((await around).map(row => row.title)).toEqual(['B0','B1','B2']);
    await resumed.wait;
    await books.startPrefetch();
  } finally {
    release.resolve();
    await background;
    await books.startPrefetch();
    f.close();
  }
});

test('a complete offline book requires catalog, manifests, and every body chunk on disk', async () => {
  const f = await fixture();
  try {
    const book = f.books[0];
    expect(await f.reader.bookOffline(book)).toBe(false);
    await f.reader.chapter(book, 101, () => {});
    expect(await f.reader.bookOffline(book, 101)).toBe(true);
    expect(await f.reader.bookOffline(book)).toBe(false);
    const events = [0];
    await f.reader.downloadBook(book, new SyncV2Lifetime(), value => events.push(value));
    expect(events).toEqual([0, 5/7, 6/7, 1]);
    expect(await f.reader.bookOffline(book)).toBe(true);
    const path = [...f.files.keys()].find(path => path.endsWith('-2.bin'))!;
    f.files.delete(path); // The index still contains the row.
    expect(await f.reader.bookOffline(book)).toBe(false);
    expect(await f.reader.bookOffline(book, 101)).toBe(false);
  } finally { f.close(); }
});

test('Watch offline download evicts cached files and retries direct OSS without browser timers', async () => {
  const events: {t: string; id: number; ok: boolean}[] = [];
  const requests: {t: string; id: number; method?: string; args?: unknown}[] = [];
  let invalidations = 0;
  const invalidation = watchCacheInvalidation(() => { invalidations++; });
  const f = await fixture(206_000, invalidation.schedule);
  const book = f.books[0];
  const libraryId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const directOrigin = 'https://blobs.watchrss.cn/';
  const attempts = new Map<string, number>();
  const urlRequests: string[] = [];
  const retryCid = [...f.names].find(([, name]) => name === 'AB0')![0];
  const api = new SyncV3ReaderHttp({request: async (request): Promise<HttpResponse> => {
    if (request.url.endsWith('/blobs/download-urls')) {
      expect(request.method).toBe('POST');
      const {cids} = JSON.parse(text(request.body!)) as {cids: string[]};
      urlRequests.push(...cids);
      const items = cids.map(cid => ({
        cid, mode: 'direct', wireBytes: f.objects.get(cid)!.length,
        url: directOrigin + cid, headers: {}, expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }));
      return {status: 200, headers: {}, body: utf8(JSON.stringify({items, missing: []}))};
    }
    expect(request.url.startsWith(directOrigin)).toBe(true);
    expect(request.method).toBe('GET');
    const cid = request.url.slice(directOrigin.length);
    const attempt = (attempts.get(cid) ?? 0) + 1;
    attempts.set(cid, attempt);
    if (cid === retryCid && attempt <= 2) {
      return {status: attempt === 1 ? 403 : 503, headers: {}, body: new Uint8Array()};
    }
    const body = f.objects.get(cid)!;
    return request.headers.Range
      ? {status: 206, headers: {'content-range': `bytes 0-${body.length - 1}/${body.length}`}, body}
      : {status: 200, headers: {}, body};
  }}, 'https://backend.example', async () => ({token: 'fixture', deviceId: 'watch'}));
  api.setBlobTransport({directDownload: true, directUpload: false, maxIntentBatch: 32, maxDownloadBatch: 64, presignTtlSeconds: 300});
  const row = {envelope: {entityId: 'book', hlc: '0000000000001-0000-0'}, payload: {...book, title: 'Book'}};
  const store = {
    cursor: async () => ({libraryId, after: '1'}),
    project: async () => row,
    intent: async () => undefined,
  } as unknown as WatchV3Runtime['store'];
  const books = new WatchV3Books({context: ctx, api, store},
    async () => { throw Error('unexpected host call'); }, f.cache, {} as WatchCloudCodec,
    'watch', async () => {}, () => {}, () => false);
  const podGlobal = globalThis as {pod?: unknown};
  const previousPod = podGlobal.pod;
  const timeout = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout')!;
  podGlobal.pod = {
    capabilities: () => JSON.stringify(['runtime.timer']),
    takeEvents: () => JSON.stringify(events.splice(0)),
    emit: (line: string) => { requests.push(JSON.parse(line)); },
  };
  Object.defineProperty(globalThis, 'setTimeout', {get() { throw new ReferenceError('setTimeout is not defined'); }});
  try {
    // Make room for the selected book by evicting unrelated cached entries.
    for (const other of f.books.slice(1)) {
      await f.cache.manifests.put(other.bodyManifestCid, new Uint8Array(chunkSize));
    }
    const progress = [0];
    const id = bookIdPrefix + 'book';
    await books.enqueueOffline(lifetime => books.downloadBookOffline(id, ratio => progress.push(ratio), lifetime));
    expect(progress).toEqual([0, 2/7, 3/7, 4/7, 5/7, 6/7, 1]);
    expect(await books.bookOffline(id)).toBe(true);
    for (const other of f.books.slice(1)) expect(await f.cache.manifests.has(other.bodyManifestCid)).toBe(false);
    expect(attempts.size).toBe(7);
    expect(attempts.get(retryCid)).toBe(3);
    expect(urlRequests.filter(cid => cid === retryCid)).toHaveLength(2);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({t: 'service.request', method: 'runtime.delay', args: {milliseconds: 300}});

    events.push({t: 'service.result', id: requests[0].id, ok: true});
    __pumpPodEvents();
    await Promise.resolve();
    expect(invalidations).toBe(1);

    invalidation.schedule();
    invalidation.close();
    expect(requests.at(-1)).toMatchObject({t: 'service.cancel', id: requests[1].id});
    events.push({t: 'service.result', id: requests[1].id, ok: true});
    __pumpPodEvents();
    await Promise.resolve();
    expect(invalidations).toBe(1);
  } finally {
    Object.defineProperty(globalThis, 'setTimeout', timeout);
    invalidation.close();
    if (previousPod === undefined) delete podGlobal.pod;
    else podGlobal.pod = previousPod;
    books.close();
    f.close();
  }
});

test('resuming a cached book decrypts and derives keys only for manifests and missing records', async () => {
  const f = await fixture();
  try {
    const book = f.books[0];
    await f.reader.chapter(book, 101, () => {});
    const decrypted: number[] = [];
    let derivations = 0;
    const observed = context({
      ...crypto,
      hkdf: (...args) => { derivations++; return crypto.hkdf(...args); },
      decrypt: (key, nonce, input, aad) => {
        decrypted.push(new DataView(aad.buffer, aad.byteOffset).getUint32(aad.length - 52));
        return crypto.decrypt(key, nonce, input, aad);
      },
    }, ctx.accountId, ctx.readKey);
    const calls: string[] = [];
    const reader = new DemandReader(observed, {blob: async id => {
      calls.push(f.names.get(id)!);
      return f.objects.get(id)!;
    }}, f.cache);
    const progress: number[] = [];
    await reader.downloadBook(book, new SyncV2Lifetime(), ratio => progress.push(ratio));
    expect(calls).toEqual(['AC0','AB0']);
    expect(decrypted).toEqual([manifestIndex, manifestIndex, 0, 0]);
    expect(derivations).toBe(12);
    expect(progress).toEqual([5/7, 6/7, 1]);
    decrypted.length = 0;
    expect(await reader.bookOffline(book)).toBe(true);
    expect(decrypted).toEqual([]);
    expect(derivations).toBe(12);
  } finally { f.close(); }
});

test('resuming a book replaces a stale cache index without reading the missing file', async () => {
  const f = await fixture();
  try {
    const book = f.books[0];
    await f.reader.downloadBook(book, new SyncV2Lifetime(), () => {});
    const missing = [...f.files.keys()].find(path => path.endsWith('-2.bin'))!;
    f.files.delete(missing);
    const removed = f.cache.get.bind(f.cache);
    f.cache.get = async (blob, index) => {
      if (index === 2) throw Error('must not read a block already known to be absent');
      return removed(blob, index);
    };
    f.calls.length = 0;
    await f.reader.downloadBook(book, new SyncV2Lifetime(), () => {});
    expect(f.calls).toEqual(['AB2']);
    expect(await f.reader.bookOffline(book)).toBe(true);
  } finally { f.close(); }
});

test('routine catalog sync does not cancel an active explicit job', async () => {
  const queue = new OfflineQueue(), started = gate(), release = gate();
  let attempts = 0, cancelled = 0;
  const download = queue.enqueue(async lifetime => {
    attempts++;
    lifetime.onCancel(() => cancelled++);
    started.resolve();
    await release.wait;
  });
  await started.wait;
  queue.setCatalogActive(true);
  queue.setCatalogActive(false);
  release.resolve();
  await download;
  expect(cancelled).toBe(0);
  expect(attempts).toBe(1);
});

test.each(['unchanged', 'deleted', 'new-manifest', 'new-library'] as const)(
  'a catalog sync revalidates the active book without restarting it: %s', async change => {
    const f = await fixture(), started = gate(), release = gate();
    const id = 'book';
    const row = {envelope: {deleted:false}, payload: {...f.books[0], title:'Book'}};
    let libraryId = 'library', attempts = 0, cancellations = 0;
    const readerApi = (lifetime?: RequestLifetime) => ({
      blob: async (cid: string) => {
        const name = f.names.get(cid)!;
        f.calls.push(name);
        if (name === 'AB0') {
          await new Promise<void>((resolve, reject) => {
            const off = lifetime?.onCancel(() => {
              cancellations++;
              reject(Error('cancelled'));
            });
            release.wait.then(() => { off?.(); resolve(); });
            started.resolve();
          });
        }
        return f.objects.get(cid)!;
      },
      prefetchDownloadUrls: async () => {}, reportCorruptBlob: async () => null, clearDirectCache: () => {},
    }) as unknown as SyncV3ReaderHttp;
    const store = {
      cursor: async () => ({libraryId, after:'1'}),
      project: async (kind: string) => kind === 'book' ? row : undefined,
      intent: async () => undefined,
    } as unknown as WatchV3Runtime['store'];
    const books = new WatchV3Books({context:ctx, api:readerApi(), store},
      async () => { throw Error('unexpected host call'); }, f.cache, {} as WatchCloudCodec,
      'watch', async () => {}, () => {}, () => false, readerApi);
    const download = books.enqueueOffline(lifetime => {
      attempts++;
      return books.downloadBookOffline(bookIdPrefix + id, () => {}, lifetime);
    });
    try {
      await started.wait;
      books.setCatalogSyncActive(true);
      if (change === 'deleted') row.envelope.deleted = true;
      if (change === 'new-manifest') row.payload.bodyManifestCid = f.books[1].bodyManifestCid;
      if (change === 'new-library') libraryId = 'different';
      books.setCatalogSyncActive(false);
      if (change === 'unchanged') {
        release.resolve();
        await download;
        expect(cancellations).toBe(0);
        expect(f.calls).toContain('AB2');
      } else {
        await expect(download).rejects.toThrow('book_body_changed');
        expect(cancellations).toBe(1);
        expect(f.calls).not.toContain('AB1');
      }
      expect(attempts).toBe(1);
    } finally {
      release.resolve();
      books.close();
      f.close();
    }
  },
);

test('the default cache retains offline books and RSS after more than 96 MiB of background writes', async () => {
  const f = await fixture();
  try {
    const book = f.books[0];
    const rss = await f.blob('RSS', 'rss_body', [new Uint8Array([66])]);
    await f.reader.downloadBook(book, new SyncV2Lifetime(), () => {});
    await f.reader.downloadArticle(rss, new SyncV2Lifetime(), () => {});

    const chunks = 1_536;
    const page = new Uint8Array(chunkSize);
    const identity = await blobIdentity(ctx, 1, 'book_body', await crypto.sha256(page));
    const check = () => {};
    for (let index = 0; index < chunks; index++) {
      const wire = await sealRecord(ctx, 1, identity, index, chunks * chunkSize, page);
      await f.cache.put(hex(identity.id), index, wire, check);
    }

    const bytes = [...f.files.values()].reduce((total, file) => total + file.length, 0);
    expect(bytes).toBeGreaterThan(96 * 1024 * 1024);
    expect(await f.cache.hasAll(hex(identity.id), [0, chunks - 1])).toBe(true);
    f.hooks.fetch = async () => { throw Error('network down'); };
    expect(await f.reader.bookOffline(book)).toBe(true);
    expect(await f.reader.articleOffline(rss)).toBe(true);
  } finally { f.close(); }
});

test('explicit offline download at cache capacity can reclaim unrelated bulk chunks', async () => {
  const f = await fixture(205_000);
  try {
    await f.start();
    const first = f.books[0];
    expect(await f.reader.bookOffline(first)).toBe(false);
    await f.reader.downloadBook(first, new SyncV2Lifetime(), () => {});
    expect(await f.reader.bookOffline(first)).toBe(true);
    expect(await f.reader.bookOffline(f.books[1])).toBe(false);
  } finally { f.close(); }
});

test('explicit RSS download persists the complete body and can read it with the network down', async () => {
  const f = await fixture();
  try {
    const id = await f.blob('RSS', 'rss_body', [new Uint8Array(chunkSize).fill(65), new Uint8Array([66])]);
    const progress:number[] = [];
    expect(await f.reader.articleOffline(id)).toBe(false);
    await f.reader.downloadArticle(id, new SyncV2Lifetime(), p => progress.push(p));
    expect(progress).toEqual([1/3, 2/3, 1]);
    expect(await f.reader.articleOffline(id)).toBe(true);
    f.hooks.fetch = async () => { throw Error('network down'); };
    expect(concat(...await f.reader.articleBody(id)).at(-1)).toBe(66);
  } finally { f.close(); }
});

test('explicit jobs stop bulk, yield immediately to foreground and wait for catalog sync before resuming', async () => {
  const events: string[] = [];
  const explicitStarted = gate(), foregroundDone = gate();
  let bulkActive = true, attempts = 0;
  const queue = new OfflineQueue(() => {
    if (queue.busy && bulkActive) { events.push('bulk cancelled'); bulkActive = false; }
    if (!queue.busy && !bulkActive) { events.push('bulk resumed'); bulkActive = true; }
  });
  const first = queue.enqueue(async lifetime => {
    events.push('explicit first ' + ++attempts);
    if (attempts !== 1) return;
    explicitStarted.resolve();
    await new Promise<never>((_, reject) => lifetime.onCancel(() => {
      events.push('explicit cancelled');
      reject(Error('cancelled'));
    }));
  });
  const next = queue.enqueue(async () => { events.push('explicit second'); });
  await explicitStarted.wait;
  const foreground = queue.foreground(async () => {
    events.push('foreground');
    await foregroundDone.wait;
  });
  queue.setCatalogActive(true);
  foregroundDone.resolve();
  await foreground;
  expect(events).toEqual(['bulk cancelled','explicit first 1','explicit cancelled','foreground']);
  queue.setCatalogActive(false);
  await Promise.all([first,next]);
  await Promise.resolve();
  expect(events).toEqual(['bulk cancelled','explicit first 1','explicit cancelled','foreground',
    'explicit first 2','explicit second','bulk resumed']);
});
