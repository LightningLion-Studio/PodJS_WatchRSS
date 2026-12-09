import type {RequestLifetime} from '../cloud/types';
import type {ArticleDownloadProgress} from '../ui/service';
import {hex} from '@podjs/framework/crypto';
import {decodeCatalogPage, entriesPerPage, type CatalogEntry} from './catalog';
import type {BlockCache, CacheWriteGuard} from './bluetooth';
import type {Context} from './crypto';
import {SyncV3Error, type SyncV3Http} from './http';
import {chunkRange, chunkSize, cid, openManifest, openRecord, type BlobKind} from './wrc3';

type OpenManifest = Awaited<ReturnType<typeof openManifest>>;
export type BookLocation = {bodyManifestCid: string; catalogCid: string; chapterCount: number};
type Job = {priority: number; run(): Promise<void>; cancel(): void};
const preempted = 'client_preload_cancelled';

type DemandRequest = Partial<Pick<SyncV3Http, 'prefetchDownloadUrls'>> & {
  blob(...args: [...Parameters<SyncV3Http['blob']>, lifetime?: RequestLifetime]): Promise<Uint8Array>;
  reportCorruptBlob?(...args: [...Parameters<SyncV3Http['reportCorruptBlob']>, lifetime?: RequestLifetime]): ReturnType<SyncV3Http['reportCorruptBlob']>;
};

export class DemandReader {
  private readonly manifests = new Map<string, Promise<OpenManifest>>();
  private readonly jobs: Job[] = [];
  private active = 0;
  private generation = 0;
  constructor(private readonly ctx: Context, private readonly http: DemandRequest, private readonly cache: BlockCache, private readonly neighbors = true) {}

  closeWindow() {
    this.generation++;
    this.manifests.clear();
    this.cancelQueuedPrefetch();
  }
  private cancelQueuedPrefetch(minimumPriority = 1) {
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      if (this.jobs[i].priority >= minimumPriority) this.jobs.splice(i, 1)[0].cancel();
    }
  }
  private schedule<T>(priority: number, work: () => Promise<T>) {
    if (priority === 0) this.cancelQueuedPrefetch(2);
    return new Promise<T>((resolve, reject) => {
      this.jobs.push({priority, cancel: () => reject(Error(preempted)), run: async () => {
        try { resolve(await work()); } catch (error) { reject(error); }
      }});
      this.jobs.sort((a, b) => a.priority - b.priority);
      this.drain();
    });
  }
  private drain() {
    while (this.active < 2 && this.jobs.length) {
      const next = this.jobs[0];
      if (next.priority && this.active) break;
      this.jobs.shift();
      this.active++;
      void next.run().finally(() => {
        this.active--;
        this.drain();
      });
    }
  }
  private manifest(id: string, kind: BlobKind) {
    const key = kind + ':' + id;
    let promise = this.manifests.get(key);
    if (promise) this.manifests.delete(key);
    else {
      promise = this.loadManifest(id, kind);
      const current = promise;
      void promise.catch(() => { if (this.manifests.get(key) === current) this.manifests.delete(key); });
    }
    this.rememberManifest(key, promise);
    return promise;
  }
  private rememberManifest(key: string, promise: Promise<OpenManifest>) {
    this.manifests.delete(key);
    this.manifests.set(key, promise);
    if (this.manifests.size > 4) this.manifests.delete(this.manifests.keys().next().value!);
  }
  private async parsedOnDisk(id: string, kind: BlobKind) {
    const key = kind + ':' + id;
    const cached = this.manifests.get(key);
    if (cached && await this.cache.manifests?.has(id)) {
      this.rememberManifest(key, cached);
      return cached;
    }
  }
  private async loadManifest(id: string, kind: BlobKind, background?: CacheWriteGuard, lifetime?: RequestLifetime) {
    const load = async () => {
      background?.();
      try { return await this.http.blob(id, undefined, undefined, lifetime); }
      catch (error) {
        if (error instanceof SyncV3Error && error.status === 422 && error.code === 'integrity_mismatch') {
          await this.http.reportCorruptBlob?.(id, undefined, lifetime).catch(() => null);
        }
        throw error;
      }
    };
    const stored = await this.cache.manifests?.get(id).catch(() => undefined);
    if (stored && await cid(this.ctx, stored) === id) return openManifest(this.ctx, stored, id, kind);
    let wire = await load();
    if (await cid(this.ctx, wire) !== id) {
      wire = await load();
      if (await cid(this.ctx, wire) !== id) {
        await this.http.reportCorruptBlob?.(id, undefined, lifetime).catch(() => null);
        throw Error('client_chunk_corrupt');
      }
    }
    const parsed = await openManifest(this.ctx, wire, id, kind);
    background?.();
    const write = this.cache.manifests?.put(id, wire, background);
    if (background) await write;
    else await write?.catch(() => {});
    return parsed;
  }
  private async block(source: OpenManifest, index: number, background?: CacheWriteGuard, lifetime?: RequestLifetime, readCached = true) {
    const {manifest, keyVersion} = source;
    const {segment, start, end} = chunkRange(manifest, index);
    const accept = async (wire: Uint8Array) => {
      if (wire.length !== end - start + 1) throw Error('client_chunk_corrupt');
      const {header, plain} = await openRecord(this.ctx, wire);
      if (header.kind !== manifest.blobKind || hex(header.id) !== manifest.blobId ||
          header.index !== index || header.total !== manifest.plainTotalBytes || header.keyVersion !== keyVersion ||
          header.gzip !== manifest.compressed) throw Error('client_chunk_corrupt');
      return plain;
    };
    const cached = readCached ? await this.cache.get(manifest.blobId, index) : undefined;
    if (cached) {
      try { return await accept(cached); }
      catch { background?.(); await this.cache.remove(manifest.blobId, index); }
    }
    background?.();
    let wire: Uint8Array;
    try {
      wire = await this.http.blob(segment.cid, {start, end, total: segment.wireBytes}, undefined, lifetime);
    } catch (error) {
      if (error instanceof SyncV3Error && error.status === 422 && error.code === 'integrity_mismatch') {
        await this.http.reportCorruptBlob?.(segment.cid, undefined, lifetime).catch(() => null);
      }
      throw error;
    }
    background?.();
    let plain: Uint8Array;
    try {
      plain = await accept(wire);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'client_key_unavailable') && this.http.reportCorruptBlob) {
        try {
          const full = await this.http.blob(segment.cid, undefined, undefined, lifetime);
          if (full.length !== segment.wireBytes || await cid(this.ctx, full) !== segment.cid) {
            await this.http.reportCorruptBlob(segment.cid, undefined, lifetime).catch(() => null);
          }
        } catch (verifyErr) {
          if (verifyErr instanceof SyncV3Error && verifyErr.status === 422 && verifyErr.code === 'integrity_mismatch') {
            await this.http.reportCorruptBlob(segment.cid, undefined, lifetime).catch(() => null);
          }
        }
      }
      throw error;
    }
    // A cache quota failure does not block the current read.
    background?.();
    const write = this.cache.put(manifest.blobId, index, wire, background);
    if (background) await write;
    else await write.catch(() => {});
    return plain;
  }
  private async localManifest(id: string, kind: BlobKind) {
    const parsed = await this.parsedOnDisk(id, kind);
    if (parsed) return parsed;
    const stored = await this.cache.manifests?.get(id);
    if (!stored || await cid(this.ctx, stored) !== id) return;
    const manifest = await openManifest(this.ctx, stored, id, kind);
    this.rememberManifest(kind + ':' + id, Promise.resolve(manifest));
    return manifest;
  }

  async cachedBlocks(source: OpenManifest, first: number, last: number) {
    const blob = source.manifest.blobId;
    if (last >= first && this.cache.hasMany) return this.cache.hasMany(blob, [first, last]);
    const present = new Set<number>();
    for (let index = first; index <= last; index++) {
      if (await this.cache.has(blob, index)) present.add(index);
    }
    return present;
  }

  private async hasRange(source: OpenManifest, first: number, last: number, reuseVerification = false) {
    if (last < first) return true;
    if (this.cache.hasAll) return this.cache.hasAll(source.manifest.blobId, [first, last], reuseVerification);
    return (await this.cachedBlocks(source, first, last)).size === last - first + 1;
  }

  async bookOffline(book: BookLocation, ordinal?: number, reuseVerification = false) {
    const catalog = await this.localManifest(book.catalogCid, 'catalog');
    if (!catalog || catalog.manifest.chunkCount !== Math.ceil(book.chapterCount / entriesPerPage)) return false;
    const body = await this.localManifest(book.bodyManifestCid, 'book_body');
    if (!body) return false;
    if (ordinal === undefined) {
      const catalogPresent = await this.hasRange(catalog, 0, catalog.manifest.chunkCount - 1, reuseVerification);
      const bodyPresent = await this.hasRange(body, 0, body.manifest.chunkCount - 1, reuseVerification);
      return catalogPresent && bodyPresent;
    }
    const page = Math.floor((ordinal - 1) / entriesPerPage);
    if (!await this.hasRange(catalog, page, page, reuseVerification)) return false;
    const entry = this.catalogEntry(await this.block(catalog, page, () => { throw Error('offline_cache_missing'); }),
      catalog, book, page, ordinal);
    const {first, last} = this.entryRange(body, entry);
    return this.hasRange(body, first, last, reuseVerification);
  }

  private catalogEntry(bytes: Uint8Array, catalog: OpenManifest, book: BookLocation, page: number, ordinal: number) {
    const last = page === catalog.manifest.chunkCount - 1;
    const entries = decodeCatalogPage(bytes, page, last);
    if (last && page * entriesPerPage + entries.length !== book.chapterCount) throw Error('invalid_catalog');
    const entry = entries[(ordinal - 1) % entriesPerPage];
    if (!entry) throw Error('invalid_catalog');
    return entry;
  }

  async downloadBook(book: BookLocation, lifetime: RequestLifetime, progress: (ratio: number) => void, ordinal?: number) {
    const protectedPaths = new Set(['manifest-' + book.catalogCid + '.bin', 'manifest-' + book.bodyManifestCid + '.bin']);
    const protectedBlobs = new Set<string>();
    const check = this.offlineWriteGuard(lifetime, protectedPaths, protectedBlobs);
    const catalog = await this.backgroundManifest(book.catalogCid, 'catalog', check, lifetime);
    protectedBlobs.add(catalog.manifest.blobId);
    const body = await this.backgroundManifest(book.bodyManifestCid, 'book_body', check, lifetime);
    protectedBlobs.add(body.manifest.blobId);
    if (catalog.manifest.chunkCount !== Math.ceil(book.chapterCount / entriesPerPage)) throw Error('invalid_catalog');
    const ranges = [{source: catalog, first: 0, last: catalog.manifest.chunkCount - 1},
      {source: body, first: 0, last: body.manifest.chunkCount - 1}];
    let done = 2; // Manifests are durable before backgroundManifest resolves.
    const page = ordinal === undefined ? undefined : Math.floor((ordinal - 1) / entriesPerPage);
    if (ordinal !== undefined && page !== undefined) {
      const bytes = await this.backgroundBlock(catalog, page, check, lifetime);
      const entry = this.catalogEntry(bytes, catalog, book, page, ordinal);
      ranges.shift();
      Object.assign(ranges[0], this.entryRange(body, entry));
      done++;
    }
    await this.downloadRanges(ranges, done, check, lifetime, progress);
    if (!await this.cache.manifests?.has(book.catalogCid) || !await this.cache.manifests?.has(book.bodyManifestCid) ||
        page !== undefined && !await this.hasRange(catalog, page, page)) {
      throw Error('offline_cache_missing');
    }
    check();
    progress(1);
  }

  private async downloadRanges(ranges: {source: OpenManifest; first: number; last: number}[], done: number,
    check: CacheWriteGuard, lifetime: RequestLifetime, progress: (ratio: number) => void) {
    const total = done + ranges.reduce((sum, {first, last}) => sum + last - first + 1, 0);
    const missing: {source: OpenManifest; index: number}[] = [];
    for (const {source, first, last} of ranges) {
      const present = await this.cachedBlocks(source, first, last);
      check();
      done += present.size;
      for (let index = first; index <= last; index++) {
        if (!present.has(index)) missing.push({source, index});
      }
    }
    // 100% means the entire selection has been checked on disk.
    if (done < total) progress(done / total);
    for (const {source, index} of missing) {
      await this.backgroundBlock(source, index, check, lifetime, false);
      check();
      if (++done < total) progress(done / total);
    }
    for (const {source, first, last} of ranges) {
      if (!await this.hasRange(source, first, last)) throw Error('offline_cache_missing');
      check();
    }
  }

  async articleOffline(id: string, reuseVerification = false) {
    const source = await this.localManifest(id, 'rss_body');
    return !!source && await this.hasRange(source, 0, source.manifest.chunkCount - 1, reuseVerification);
  }

  private offlineWriteGuard(lifetime: RequestLifetime, paths: Set<string>, blobs: Set<string>): CacheWriteGuard {
    const check: CacheWriteGuard = () => { if (!lifetime.isCurrent()) throw Error(preempted); };
    check.canEvict = path => {
      const name = path.slice(path.lastIndexOf('/') + 1);
      return !paths.has(name) && !blobs.has(name.slice(0, 32));
    };
    return check;
  }

  downloadArticle(id: string, lifetime: RequestLifetime, progress: (ratio: number) => void) {
    const blobs = new Set<string>();
    const check = this.offlineWriteGuard(lifetime, new Set(['manifest-' + id + '.bin']), blobs);
    return this.backgroundManifest(id, 'rss_body', check, lifetime).then(async source => {
      blobs.add(source.manifest.blobId);
      const count = source.manifest.chunkCount;
      await this.downloadRanges([{source, first: 0, last: count - 1}], 1, check, lifetime, progress);
      if (!await this.cache.manifests?.has(id)) throw Error('offline_cache_missing');
      check();
      progress(1);
    });
  }

  articleBody(id: string) {
    return this.schedule(0, async () => {
      const source = await this.manifest(id, 'rss_body');
      const parts: Uint8Array[] = [];
      for (let index = 0; index < source.manifest.chunkCount; index++) parts.push(await this.block(source, index));
      return parts;
    });
  }

  backgroundManifest(id: string, kind: BlobKind, check: CacheWriteGuard, lifetime: RequestLifetime) {
    return this.schedule(1, async () => {
      check();
      const source = await this.parsedOnDisk(id, kind) ?? await this.loadManifest(id, kind, check, lifetime);
      check();
      this.rememberManifest(kind + ':' + id, Promise.resolve(source));
      return source;
    });
  }
  backgroundBlock(source: OpenManifest, index: number, check: CacheWriteGuard, lifetime: RequestLifetime, readCached = true) {
    return this.schedule(1, () => { check(); return this.block(source, index, check, lifetime, readCached); });
  }
  private async prefetchUrls(cids: Iterable<string>) {
    if (!this.http.prefetchDownloadUrls) return;
    const list = [...new Set(cids)];
    if (list.length) await this.http.prefetchDownloadUrls(list);
  }
  private async uncachedSegments(source: OpenManifest, indices: Iterable<number>) {
    const cids = new Set<string>();
    for (const index of indices) {
      if (index < 0 || index >= source.manifest.chunkCount) continue;
      if (!(await this.cache.has(source.manifest.blobId, index))) cids.add(chunkRange(source.manifest, index).segment.cid);
    }
    return cids;
  }
  private async page(book: BookLocation, page: number, extraPages: number[] = []) {
    const catalog = await this.manifest(book.catalogCid, 'catalog');
    if (this.http.prefetchDownloadUrls) {
      await this.prefetchUrls(await this.uncachedSegments(catalog, [page, ...extraPages]));
    }
    const last = page === catalog.manifest.chunkCount - 1;
    const entries = decodeCatalogPage(await this.block(catalog, page), page, last);
    if (last && page * entriesPerPage + entries.length !== book.chapterCount) throw Error('invalid_catalog');
    return entries;
  }
  directory(book: BookLocation, page: number) {
    const neighbors = [page - 1, page + 1].filter(i => i >= 0 && i * entriesPerPage < book.chapterCount);
    const visible = this.schedule(0, () => this.page(book, page, neighbors));
    const generation = this.generation;
    void visible.then(() => {
      if (!this.neighbors || generation !== this.generation) return;
      for (const i of neighbors) void this.schedule(2, () => this.page(book, i)).catch(() => {});
    }, () => {});
    return visible;
  }
  private entryRange(source: OpenManifest, entry: CatalogEntry) {
    const end = entry.byteOffset + entry.byteLength;
    if (!Number.isSafeInteger(end) || end > source.manifest.plainTotalBytes) throw Error('invalid_catalog');
    return {end, first: Math.floor(entry.byteOffset / chunkSize), last: Math.floor((end - 1) / chunkSize)};
  }
  private async chapterBlocks(source: OpenManifest, entry: CatalogEntry, onBlock: (bytes: Uint8Array) => void | Promise<void>) {
    const {end, first, last} = this.entryRange(source, entry);
    if (this.http.prefetchDownloadUrls) {
      const indices: number[] = [];
      for (let i = first; i <= last; i++) indices.push(i);
      await this.prefetchUrls(await this.uncachedSegments(source, indices));
    }
    for (let index = first; index <= last; index++) {
      const bytes = await this.block(source, index);
      await onBlock(bytes.subarray(Math.max(0, entry.byteOffset - index * chunkSize), Math.min(bytes.length, end - index * chunkSize)));
    }
  }
  chapter(book: BookLocation, ordinal: number, onBlock: (bytes: Uint8Array) => void | Promise<void>,
    progress?: (event: ArticleDownloadProgress) => void) {
    if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > book.chapterCount) throw Error('invalid_ordinal');
    const page = Math.floor((ordinal - 1) / entriesPerPage);
    const generation = ++this.generation;
    const reading = this.schedule(0, async () => {
      const needManifests: string[] = [];
      if (!this.manifests.has('catalog:' + book.catalogCid)) needManifests.push(book.catalogCid);
      if (!this.manifests.has('book_body:' + book.bodyManifestCid)) needManifests.push(book.bodyManifestCid);
      const missing = [];
      for (const id of needManifests) {
        if (!await this.cache.manifests?.has(id).catch(() => false)) missing.push(id);
      }
      if (missing.length) {
        progress?.({stage: 'connecting', loadedChunks: 0, totalChunks: 0, percent: 0});
        progress?.({stage: 'catalog', loadedChunks: 0, totalChunks: 0, percent: 0});
      }
      await this.prefetchUrls(missing);
      const catalog = await this.manifest(book.catalogCid, 'catalog');
      const body = await this.manifest(book.bodyManifestCid, 'book_body');
      const uncachedCatalog = await this.uncachedSegments(catalog, [page]);
      if (uncachedCatalog.size && !missing.length) {
        progress?.({stage: 'catalog', loadedChunks: 0, totalChunks: 0, percent: 0});
      }
      if (this.http.prefetchDownloadUrls) {
        const segs = new Set(uncachedCatalog);
        if (body.manifest.segments.length === 1) {
          for (const cid of await this.uncachedSegments(body, [0])) segs.add(cid);
        }
        await this.prefetchUrls(segs);
      }
      const directory = await this.page(book, page);
      const entry = directory[(ordinal - 1) % entriesPerPage];
      if (!entry) throw Error('invalid_catalog');
      const {first, last} = this.entryRange(body, entry);
      const totalChunks = last - first + 1;
      const bodyIndices: number[] = [];
      for (let i = first; i <= last; i++) bodyIndices.push(i);
      const needsBodyDownload = (await this.uncachedSegments(body, bodyIndices)).size > 0;
      let loadedChunks = 0;
      const report = (stage: ArticleDownloadProgress['stage']) =>
        progress?.({stage, loadedChunks, totalChunks, percent: Math.floor(100 * loadedChunks / totalChunks)});
      if (needsBodyDownload) report('body');
      await this.chapterBlocks(body, entry, async bytes => {
        await onBlock(bytes);
        loadedChunks++;
        if (needsBodyDownload) report('body');
      });
      if (missing.length || uncachedCatalog.size || needsBodyDownload) report('preparing');
      return {body, directory};
    });
    void reading.then(({body, directory}) => {
      if (!this.neighbors || generation !== this.generation) return;
      const minPage = Math.floor((Math.max(1, ordinal - 5) - 1) / entriesPerPage);
      const maxPage = Math.floor((Math.min(book.chapterCount, ordinal + 15) - 1) / entriesPerPage);
      for (let i = minPage; i <= maxPage; i++) {
        void this.schedule(2, async () => {
          const entries = i === page ? directory : await this.page(book, i);
          const next = entries.filter(entry => entry.ordinal > ordinal && entry.ordinal <= ordinal + 2);
          if (next.length && this.http.prefetchDownloadUrls) {
            const indices: number[] = [];
            for (const entry of next) {
              const {first, last} = this.entryRange(body, entry);
              for (let k = first; k <= last; k++) indices.push(k);
            }
            await this.prefetchUrls(await this.uncachedSegments(body, indices));
          }
          for (const entry of next) if (generation === this.generation)
            await this.chapterBlocks(body, entry, () => {});
        }).catch(() => {});
      }
    }, () => {});
    return reading.then(({directory}) => directory[(ordinal - 1) % entriesPerPage]);
  }
}
