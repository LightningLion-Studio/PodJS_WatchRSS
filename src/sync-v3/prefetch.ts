import {decodeCatalogPage, entriesPerPage} from './catalog';
import type {BookLocation, DemandReader} from './demand';
import {SyncV2Lifetime} from '../sync-v2/lifetime';
import {chunkSize} from './wrc3';

const WARM_CHAPTER_BLOCKS=4;

export interface PrefetchBook extends BookLocation {
  id?: string;
  currentOrdinal: number;
  updatedAt?: number;
}

export class BookPrefetch {
  private run?: {lifetime: SyncV2Lifetime; task: Promise<void>};
  constructor(private readonly reader: DemandReader, private readonly completed?: (id?: string) => void) {}

  get active() { return !!this.run; }

  cancel() {
    this.run?.lifetime.cancel();
    this.run = undefined;
  }

  start(list: (check: () => void) => Promise<PrefetchBook[]>) {
    if (this.run) return this.run.task;
    const lifetime = new SyncV2Lifetime();
    const task = this.download(list, lifetime).catch(() => {
      // A later sync or foreground entry retries from the durable cache.
    }).finally(() => {
      if (this.run?.lifetime === lifetime) this.run = undefined;
    });
    this.run = {lifetime, task};
    return task;
  }

  private async download(list: (check: () => void) => Promise<PrefetchBook[]>, lifetime: SyncV2Lifetime) {
    const check = () => lifetime.require();
    const books = await list(check);
    const bodies = [];
    for (const book of books) {
      check();
      const catalog = await this.reader.backgroundManifest(book.catalogCid, 'catalog', check, lifetime);
      const body = await this.reader.backgroundManifest(book.bodyManifestCid, 'book_body', check, lifetime);
      const pages = Math.ceil(book.chapterCount / entriesPerPage);
      if (catalog.manifest.chunkCount !== pages) throw Error('invalid_catalog');
      let first = 0, last = 0;
      const currentPage = Math.floor((Math.max(1, book.currentOrdinal) - 1) / entriesPerPage);
      const cached = await this.reader.cachedBlocks(catalog, 0, pages - 1);
      for (let page = 0; page < pages; page++) {
        check();
        if (cached.has(page) && page !== currentPage && page !== pages - 1) continue;
        const bytes = await this.reader.backgroundBlock(catalog, page, check, lifetime, cached.has(page));
        const entries = decodeCatalogPage(bytes, page, page === pages - 1);
        if (page === pages - 1 && page * entriesPerPage + entries.length !== book.chapterCount) throw Error('invalid_catalog');
        const entry = entries[Math.max(1, book.currentOrdinal) - 1 - page * entriesPerPage];
        if (entry) {
          first = Math.floor(entry.byteOffset / chunkSize);
          last = Math.floor((entry.byteOffset + entry.byteLength - 1) / chunkSize);
          if (last >= body.manifest.chunkCount) throw Error('invalid_catalog');
        }
      }
      const cachedBody = await this.reader.cachedBlocks(body, 0, body.manifest.chunkCount - 1);
      bodies.push({book, body, cached: cachedBody, first, last: Math.min(last, first + WARM_CHAPTER_BLOCKS - 1)});
    }
    bodies.sort((a, b) => (b.book.updatedAt ?? -1) - (a.book.updatedAt ?? -1));
    // Give each book a bounded head start before any bulk body download.
    for (const {body, cached, first, last} of bodies) {
      for (let index = first; index <= last; index++) {
        check();
        if (!cached.has(index)) await this.reader.backgroundBlock(body, index, check, lifetime, false);
      }
    }
    for (const {book, body, cached, first, last} of bodies) {
      const count = body.manifest.chunkCount;
      for (let i = last - first + 1; i < count; i++) {
        check();
        const index = (first + i) % count;
        if (!cached.has(index)) await this.reader.backgroundBlock(body, index, check, lifetime, false);
      }
      check();
      this.completed?.(book.id);
    }
  }
}
