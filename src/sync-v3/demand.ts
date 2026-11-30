import {hex} from '@podjs/framework/crypto';
import {decodeCatalogPage, entriesPerPage, type CatalogEntry} from './catalog';
import type {BlockCache} from './bluetooth';
import type {Context} from './crypto';
import type {SyncV3Http} from './http';
import {chunkRange, chunkSize, openManifest, openRecord, type BlobKind} from './wrc3';

type OpenManifest = Awaited<ReturnType<typeof openManifest>>;
export type BookLocation = {bodyManifestCid: string; catalogCid: string; chapterCount: number};
type Job = {priority: number; run(): Promise<void>; cancel(): void};
const preempted = 'client_preload_cancelled';

export class DemandReader {
  private readonly manifests = new Map<string, Promise<OpenManifest>>();
  private readonly jobs: Job[] = [];
  private active = 0;
  private activePrefetch = 0;
  private generation = 0;
  constructor(private readonly ctx: Context, private readonly http: Pick<SyncV3Http, 'blob'>, private readonly cache: BlockCache) {}

  closeWindow() {
    this.generation++;
    this.manifests.clear();
    this.cancelQueuedPrefetch();
  }
  private cancelQueuedPrefetch() {
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      if (this.jobs[i].priority > 0) this.jobs.splice(i, 1)[0].cancel();
    }
  }
  private schedule<T>(priority: number, work: () => Promise<T>) {
    if (priority === 0) this.cancelQueuedPrefetch();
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
      if (next.priority && this.activePrefetch) break;
      this.jobs.shift();
      this.active++;
      if (next.priority) this.activePrefetch++;
      void next.run().finally(() => {
        this.active--;
        if (next.priority) this.activePrefetch--;
        this.drain();
      });
    }
  }
  private manifest(id: string, kind: BlobKind) {
    const key = kind + ':' + id;
    let promise = this.manifests.get(key);
    if (promise) this.manifests.delete(key);
    else {
      promise = this.http.blob(id).then(wire => openManifest(this.ctx, wire, id, kind));
      const current = promise;
      void promise.catch(() => { if (this.manifests.get(key) === current) this.manifests.delete(key); });
    }
    this.manifests.set(key, promise);
    if (this.manifests.size > 4) this.manifests.delete(this.manifests.keys().next().value!);
    return promise;
  }
  private async block(source: OpenManifest, index: number) {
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
    const cached = await this.cache.get(manifest.blobId, index);
    if (cached) {
      try { return await accept(cached); }
      catch { await this.cache.remove(manifest.blobId, index); }
    }
    const wire = await this.http.blob(segment.cid, {start, end, total: segment.wireBytes});
    const plain = await accept(wire);
    // A cache quota failure does not block the current read.
    await this.cache.put(manifest.blobId, index, wire).catch(() => {});
    return plain;
  }
  private async page(book: BookLocation, page: number) {
    const catalog = await this.manifest(book.catalogCid, 'catalog');
    const last = page === catalog.manifest.chunkCount - 1;
    const entries = decodeCatalogPage(await this.block(catalog, page), page, last);
    if (last && page * entriesPerPage + entries.length !== book.chapterCount) throw Error('invalid_catalog');
    return entries;
  }
  directory(book: BookLocation, page: number) {
    const visible = this.schedule(0, () => this.page(book, page));
    const generation = this.generation;
    void visible.then(() => {
      if (generation !== this.generation) return;
      for (const i of [page - 1, page + 1]) {
        if (i >= 0 && i * entriesPerPage < book.chapterCount)
          void this.schedule(1, () => this.page(book, i)).catch(() => {});
      }
    }, () => {});
    return visible;
  }
  private async chapterBlocks(source: OpenManifest, entry: CatalogEntry, onBlock: (bytes: Uint8Array) => void | Promise<void>) {
    const end = entry.byteOffset + entry.byteLength;
    if (!Number.isSafeInteger(end) || end > source.manifest.plainTotalBytes) throw Error('invalid_catalog');
    const first = Math.floor(entry.byteOffset / chunkSize);
    const last = Math.floor((end - 1) / chunkSize);
    for (let index = first; index <= last; index++) {
      const bytes = await this.block(source, index);
      await onBlock(bytes.subarray(Math.max(0, entry.byteOffset - index * chunkSize), Math.min(bytes.length, end - index * chunkSize)));
    }
  }
  chapter(book: BookLocation, ordinal: number, onBlock: (bytes: Uint8Array) => void | Promise<void>) {
    if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > book.chapterCount) throw Error('invalid_ordinal');
    const page = Math.floor((ordinal - 1) / entriesPerPage);
    const generation = ++this.generation;
    const reading = this.schedule(0, async () => {
      const directory = await this.page(book, page);
      const body = await this.manifest(book.bodyManifestCid, 'book_body');
      const entry = directory[(ordinal - 1) % entriesPerPage];
      if (!entry) throw Error('invalid_catalog');
      await this.chapterBlocks(body, entry, onBlock);
      return {body, directory};
    });
    void reading.then(({body, directory}) => {
      if (generation !== this.generation) return;
      const minPage = Math.floor((Math.max(1, ordinal - 5) - 1) / entriesPerPage);
      const maxPage = Math.floor((Math.min(book.chapterCount, ordinal + 15) - 1) / entriesPerPage);
      for (let i = minPage; i <= maxPage; i++) {
        void this.schedule(1, async () => {
          const entries = i === page ? directory : await this.page(book, i);
          for (const entry of entries) if (generation === this.generation && entry.ordinal > ordinal && entry.ordinal <= ordinal + 2)
            await this.chapterBlocks(body, entry, () => {});
        }).catch(() => {});
      }
    }, () => {});
    return reading.then(() => {});
  }
}
