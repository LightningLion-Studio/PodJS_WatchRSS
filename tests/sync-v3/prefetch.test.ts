import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {hex} from '@podjs/framework/crypto';
import {WatchBlockCache} from '../../src/sync-v3/block-cache';
import {encodeCatalogPage} from '../../src/sync-v3/catalog';
import {concat, context} from '../../src/sync-v3/crypto';
import {DemandReader} from '../../src/sync-v3/demand';
import {BookPrefetch, type PrefetchBook} from '../../src/sync-v3/prefetch';
import {blobIdentity, catalogGzip, chunkSize, cid, sealManifest, sealRecord, type BlobKind} from '../../src/sync-v3/wrc3';
import type {ArticleDownloadProgress} from '../../src/ui/service';
import {crypto} from './crypto-fixture';

const ctx = context(crypto, '66666666-7777-4888-8999-aaaaaaaaaaaa', async () => new Uint8Array(32));

async function fixture(budget?: number) {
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
    remove: async path => { files.delete(path); }}, 'test', budget);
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
  return {books, hooks, calls, reader, files, cache, prefetch, start: () => prefetch.start(async () => books), close: () => db.close()};
}

test('every manifest and catalog page precedes bodies, ordered by cursor time and chunk position', async () => {
  const f = await fixture();
  try {
    await f.start();
    expect(f.calls).toEqual(['ACM','ABM','AC0','AC1','BCM','BBM','BC0','BC1','CCM','CBM','CC0','CC1',
      'CB1','CB2','CB0','BB1','BB2','BB0','AB0','AB1','AB2']);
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
