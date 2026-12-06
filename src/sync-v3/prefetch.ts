import {decodeCatalogPage, entriesPerPage} from './catalog';
import type {BookLocation, DemandReader} from './demand';
import {chunkSize} from './wrc3';

export interface PrefetchBook extends BookLocation {
  currentOrdinal: number;
  updatedAt?: number;
}

export class BookPrefetch {
  private generation = 0;
  private running?: Promise<void>;
  constructor(private readonly reader: DemandReader) {}

  cancel() {
    this.generation++;
    this.running = undefined;
  }

  start(list: (check: () => void) => Promise<PrefetchBook[]>) {
    if (this.running) return this.running;
    const generation = this.generation;
    const check = () => {
      if (generation !== this.generation) throw Error('client_preload_cancelled');
    };
    this.running = this.download(list, check).catch(() => {
      // A later sync or foreground entry retries from the durable cache.
    }).finally(() => {
      if (generation === this.generation) this.running = undefined;
    });
    return this.running;
  }

  private async download(list: (check: () => void) => Promise<PrefetchBook[]>, check: () => void) {
    const books = await list(check);
    const starts = new Map<PrefetchBook, number>();
    for (const book of books) {
      check();
      const catalog = await this.reader.backgroundManifest(book.catalogCid, 'catalog', check);
      await this.reader.backgroundManifest(book.bodyManifestCid, 'book_body', check);
      const pages = Math.ceil(book.chapterCount / entriesPerPage);
      if (catalog.manifest.chunkCount !== pages) throw Error('invalid_catalog');
      for (let page = 0; page < pages; page++) {
        const bytes = await this.reader.backgroundBlock(catalog, page, check);
        const entries = decodeCatalogPage(bytes, page, page === pages - 1);
        if (page === pages - 1 && page * entriesPerPage + entries.length !== book.chapterCount) throw Error('invalid_catalog');
        const entry = entries[book.currentOrdinal - 1 - page * entriesPerPage];
        if (entry) starts.set(book, Math.floor(entry.byteOffset / chunkSize));
      }
    }
    books.sort((a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1));
    for (const book of books) {
      check();
      const body = await this.reader.backgroundManifest(book.bodyManifestCid, 'book_body', check);
      const count = body.manifest.chunkCount;
      const start = starts.get(book) ?? 0;
      for (let i = 0; i < count; i++) {
        await this.reader.backgroundBlock(body, (start + i) % count, check);
      }
    }
  }
}
