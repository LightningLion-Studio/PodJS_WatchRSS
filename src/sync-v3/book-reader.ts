import {hex} from '@podjs/framework/crypto';
import {invalidateOfflineStatus} from '../reader/offline-download';
import {OfflineQueue} from './offline-queue';
import {decodeBase64, encodeBase64} from '@podjs/framework/bytes';
import type {RequestLifetime} from '../cloud/types';
import {SyncV2Lifetime} from '../sync-v2/lifetime';
import {canonicalRssUrl} from '../cloud/rss-identity';
import type {WatchCloudCodec} from '../cloud/codec';
import type {BlockCache} from './bluetooth';
import type {CloudHostRequest} from '../cloud/host-ports';
import {createBookFiles} from '../books/files-port';
import {parseBookChapter, parseBookHeader} from '../books/package';
import type {NovelChapter} from '../reader/novel';
import {normalizeReadingProgress} from '../reader/progress';
import type {ReadingProgress} from '../reader/types';
import type {Article, ArticleDownloadProgress, Channel} from '../ui/service';
import {entriesPerPage, type CatalogEntry} from './catalog';
import {cidPattern, concat, idPattern, naturalId, text, utf8} from './crypto';
import {appLogger} from '../logs/logger-facade';
import {BookPrefetch, type PrefetchBook} from './prefetch';
import {DemandReader, type BookLocation} from './demand';
import {SyncV3Error} from './http';
import {restoreLegacy} from './legacy';
import {isOrdinalRead, normalizeReadRanges, stateToReadRanges, subtractOrdinalsFromRanges, type BookProgress} from './merge';
import {overlayUnknown, watchHlc} from './business-model';
import type {SyncV3ReaderHttp} from './reader-http';
import type {WatchV3Runtime} from './watch-runtime';

import {bookIdPrefix as idPrefix, bookUrlPrefix as urlPrefix, syncV3BookSource, syncV3ChapterId as chapterId} from './book-id';

type Book = {id: string; title: string; chapterCount: number; sourceHash?: string; body?: BookLocation;
  legacy?: {carrierId: string; packageBytes: number}; progress?: BookProgress; progressRevision: string};
type LegacyIndex = {path: string; entries: CatalogEntry[]};
const zeroHlc = '0000000000000-0000-0';

export class WatchV3Books {
  private readonly prefetch: BookPrefetch;
  private readonly demand: DemandReader;
  private readonly files: ReturnType<typeof createBookFiles>;
  private legacy?: {library: string; carrier: string; hash: string; index: LegacyIndex};
  private legacyTail: Promise<unknown> = Promise.resolve();
  private library?: string;
  private shelfIndex?: {key: string; entries: Promise<Channel[]>};
  private rssIndex?: {key: string; entries: ReturnType<WatchV3Books['indexRssBodies']>};
  private edits: Promise<unknown> = Promise.resolve();
  private readonly offlineQueue = new OfflineQueue(() => this.pauseOrResumePrefetch());
  private resumePrefetch = false;
  private catalogSyncActive = false;
  private revalidateOfflineBook?: () => Promise<void>;
  private loaded?: {id:string;bytes:number};

  constructor(private readonly runtime: Pick<WatchV3Runtime,'context'|'store'> & {api:SyncV3ReaderHttp}, private readonly host: CloudHostRequest,
    cache:BlockCache, private readonly codec:WatchCloudCodec, private readonly deviceId: string, private readonly check: () => Promise<unknown>, private readonly changed: () => void,
    private readonly prefetchEligible: () => boolean = () => true,
    private readonly backgroundApi?: (lifetime: RequestLifetime) => SyncV3ReaderHttp) {
    const api = (lifetime?: RequestLifetime) => lifetime && backgroundApi ? backgroundApi(lifetime) : runtime.api;
    this.demand = new DemandReader(runtime.context, {
      blob: (id,range,_library,lifetime) => this.read(() => api(lifetime).blob(id,range,this.library)),
      prefetchDownloadUrls: cids => this.read(() => runtime.api.prefetchDownloadUrls(cids,this.library)),
      reportCorruptBlob: (id,_library,lifetime) => this.read(() => api(lifetime).reportCorruptBlob(id,this.library)),
    }, cache, false);
    this.prefetch = new BookPrefetch(this.demand, id => {
      if (id) invalidateOfflineStatus({kind: 'book', id: idPrefix + id});
    });
    this.files = createBookFiles(host);
  }

  private async read<T>(work: () => Promise<T>) {
    const library=this.library;
    try {
      const value = await work();
      await this.check();
      return value;
    } catch (error) {
      if (error instanceof SyncV3Error && error.code === 'library_changed') {
        const lease=await this.host<{acquired:boolean}>('cloud.acquire',{});
        if(lease.acquired)try{
          if((await this.runtime.store.cursor())?.libraryId===library)await this.runtime.store.invalidateLegacy();
        }finally{await this.host('cloud.release',{});}
        this.changed();
      }
      throw error;
    }
  }

  cancelPrefetch() {
    this.resumePrefetch = false;
    this.prefetch.cancel();
  }

  private pauseOrResumePrefetch() {
    if (this.offlineQueue.busy) {
      if (this.prefetch.active) {
        this.resumePrefetch = true;
        this.prefetch.cancel();
      }
    } else if (this.resumePrefetch) {
      this.resumePrefetch = false;
      void this.startPrefetch();
    }
  }

  setCatalogSyncActive(active: boolean) {
    if (active === this.catalogSyncActive) return;
    this.catalogSyncActive = active;
    if (!active) void this.revalidateOfflineBook?.().catch(() => {});
    this.offlineQueue.setCatalogActive(active);
  }
  revalidateOfflineDownload() {
    void this.revalidateOfflineBook?.().catch(() => {});
  }
  enqueueOffline(work: (lifetime: RequestLifetime) => Promise<void>) { return this.offlineQueue.enqueue(work); }

  foreground<T>(work: () => Promise<T>) { return this.offlineQueue.foreground(work); }

  startPrefetch() {
    if (!this.prefetchEligible()) return;
    if (this.offlineQueue.busy) {
      this.resumePrefetch = true;
      return;
    }
    return this.prefetch.start(async check => {
      const cursor = await this.runtime.store.cursor();
      check();
      if (!cursor) return [];
      if (this.library !== cursor.libraryId) {
        this.resetWindow();
        this.library = cursor.libraryId;
      }
      const result: PrefetchBook[] = [];
      let after = '';
      for (;;) {
        check();
        const rows = await this.runtime.store.books(after);
        if (!rows.length) break;
        for (const {envelope} of rows) {
          check();
          const book = await this.book(envelope.entityId);
          if (book?.body) result.push({...book.body, id: envelope.entityId, currentOrdinal: book.progress?.currentOrdinal ?? 0,
            updatedAt: Math.max(Number(envelope.hlc.slice(0, 13)), Number(book.progress?.cursorHlc.slice(0, 13) ?? 0))});
        }
        after = rows.at(-1)!.envelope.entityId;
      }
      await this.check();
      return result;
    });
  }

  close() {
    this.offlineQueue.close();
    this.cancelPrefetch();
    this.resetWindow();
  }

  private resetWindow() {
    this.shelfIndex = undefined;
    this.rssIndex = undefined;
    this.demand.closeWindow();
    this.runtime.api.clearDirectCache();
    this.loaded=undefined;
    void this.legacyWork(async () => {
      const saved = this.legacy;
      this.legacy = undefined;
      if (saved?.index.path.includes('/.pod-write-')) await this.files.remove(saved.index.path);
    }).catch(() => {});
  }

  private async book(id: string): Promise<Book | undefined> {
    const current = await this.runtime.store.cursor();
    if (current?.libraryId !== this.library) {
      this.library = current?.libraryId;
      this.prefetch.cancel();
      this.resetWindow();
    }
    if (!current) return;
    const row = await this.runtime.store.project('book', id);
    if (!row || row.envelope.deleted) return;
    const {title, chapterCount, sourceHash, bodyManifestCid, catalogCid, legacyBody} = row.payload;
    if (typeof title !== 'string' || typeof chapterCount !== 'number' || !Number.isInteger(chapterCount) ||
      chapterCount < 1 || chapterCount > 100000) throw Error('invalid_book_metadata');
    const pending = await this.runtime.store.intent('book_progress', id);
    const saved = await this.runtime.store.project('book_progress', id);
    const progressIntent = pending && overlayUnknown(pending,saved?.payload,pending.payload);
    const progress = (progressIntent?.payload ?? saved?.payload) as BookProgress | undefined;
    const body = typeof bodyManifestCid === 'string' && typeof catalogCid === 'string' &&
      cidPattern.test(bodyManifestCid) && cidPattern.test(catalogCid) ? {bodyManifestCid,catalogCid,chapterCount} : undefined;
    return {id,title,chapterCount,body,sourceHash:typeof sourceHash === 'string' ? sourceHash : undefined,
      progressRevision: pending?.expectedVersion ?? saved?.envelope.revision ?? '0',
      legacy:legacyBody as Book['legacy'],progress: progress?.bookId === id && !saved?.envelope.deleted ? progress : undefined};
  }

  private async loadShelf(): Promise<Channel[]> {
    const result: Channel[] = [];
    let after = '';
    for (;;) {
      const rows = await this.runtime.store.books(after);
      if (!rows.length) break;
      for (const {envelope,payload} of rows) {
        if (typeof payload.title === 'string' && (payload.bodyManifestCid && payload.catalogCid || payload.legacyBody)) {
          result.push({id:idPrefix+envelope.entityId,title:payload.title,url:urlPrefix+envelope.entityId});
        }
      }
      after = rows.at(-1)!.envelope.entityId;
    }
    await this.check();
    return result;
  }

  async shelf(): Promise<Channel[]> {
    const cursor = await this.runtime.store.cursor();
    if (!cursor) return [];
    const key = cursor.libraryId + ':' + cursor.after;
    if (this.shelfIndex?.key !== key) {
      const entries = this.loadShelf();
      this.shelfIndex = {key, entries};
      void entries.catch(() => { if (this.shelfIndex?.entries === entries) this.shelfIndex = undefined; });
    }
    return [...await this.shelfIndex.entries];
  }

  private async offlineBook(id: string) {
    const chapter = chapterId(id);
    const book = await this.book(chapter?.book ?? id.slice(idPrefix.length));
    return {book, ordinal: chapter?.ordinal};
  }

  async bookOffline(id: string) {
    const {book, ordinal} = await this.offlineBook(id);
    if (!book || ordinal !== undefined && ordinal > book.chapterCount) return undefined;
    if (book.body) return this.demand.bookOffline(book.body, ordinal, true).catch(() => false);
    if (!book.legacy || !book.sourceHash) return undefined;
    return !!await this.localLegacyPath(book);
  }

  async downloadBookOffline(id: string, progress: (ratio: number) => void, lifetime: RequestLifetime) {
    const {book, ordinal} = await this.offlineBook(id);
    if (!book || ordinal !== undefined && ordinal > book.chapterCount) throw Error('book_body_unavailable');
    const library = this.library;
    const transfer = new SyncV2Lifetime();
    const off = lifetime.onCancel(() => transfer.cancel());
    const stillCurrent = async () => {
      const cursor = await this.runtime.store.cursor();
      if (cursor?.libraryId !== library) return false;
      const latest = await this.runtime.store.project('book', book.id);
      return !!latest && !latest.envelope.deleted && latest.payload.chapterCount === book.chapterCount &&
        (book.body ? latest.payload.bodyManifestCid === book.body.bodyManifestCid &&
          latest.payload.catalogCid === book.body.catalogCid :
          latest.payload.sourceHash === book.sourceHash &&
          (latest.payload.legacyBody as Book['legacy'])?.carrierId === book.legacy?.carrierId &&
          !(typeof latest.payload.bodyManifestCid === 'string' && cidPattern.test(latest.payload.bodyManifestCid) &&
            typeof latest.payload.catalogCid === 'string' && cidPattern.test(latest.payload.catalogCid)));
    };
    const revalidate = async () => {
      if (!await stillCurrent()) transfer.cancel();
    };
    this.revalidateOfflineBook = revalidate;
    try {
      if (!transfer.isCurrent()) throw Error('client_preload_cancelled');
      if (book.body) await this.demand.downloadBook(book.body, transfer, progress, ordinal);
      else await this.legacyWork(() => this.legacyIndex(book, transfer, progress));
      await revalidate();
      if (lifetime.isCurrent() && !transfer.isCurrent()) throw Error('book_body_changed');
      if (ordinal !== undefined) invalidateOfflineStatus({kind:'book', id:idPrefix + book.id});
    } catch (error) {
      if (lifetime.isCurrent() && !transfer.isCurrent()) throw Error('book_body_changed');
      throw error;
    } finally {
      off();
      if (this.revalidateOfflineBook === revalidate) this.revalidateOfflineBook = undefined;
    }
  }

  private async indexRssBodies() {
    const result = new Map<string, Map<string, string | null>>();
    for await (const {envelope,payload} of this.runtime.store.businessRows('bookmark')) {
      const {url,channelId,bodyManifestCid:id} = payload;
      if (envelope.deleted || typeof url !== 'string' || typeof id !== 'string' || !cidPattern.test(id)) continue;
      const channel = typeof channelId === 'string' ? channelId : '';
      const entries = result.get(url) ?? new Map<string,string | null>();
      entries.set(channel, !entries.has(channel) || entries.get(channel) === id ? id : null);
      result.set(url,entries);
    }
    const channels = new Map<string,string>();
    if (result.size) for await (const {envelope,payload} of this.runtime.store.businessRows('channel')) {
      for (const raw of [payload.canonicalUrl,payload.url]) if (typeof raw === 'string' && raw) {
        try { channels.set(canonicalRssUrl(raw,false),envelope.entityId); } catch { /* invalid legacy URL */ }
      }
    }
    return {result,channels};
  }

  async rssManifest(link: string, source: string) {
    const cursor = await this.runtime.store.cursor();
    if (!cursor) return;
    const key = cursor.libraryId + ':' + cursor.after;
    if (this.rssIndex?.key !== key) {
      const entries = this.indexRssBodies();
      this.rssIndex = {key,entries};
      void entries.catch(() => { if (this.rssIndex?.entries === entries) this.rssIndex = undefined; });
    }
    const {result,channels} = await this.rssIndex.entries;
    const matches = result.get(link);
    if (!matches) return;
    await this.check();
    let channel = '';
    try {
      const url = canonicalRssUrl(source,false);
      channel = channels.get(url) ?? await naturalId(this.runtime.context,'channel',url);
    }
    catch { /* Standalone articles use a null channel in Sync v3. */ }
    return (matches.has(channel) ? matches.get(channel) : matches.get('')) ?? undefined;
  }

  async rssOffline(manifest: string) { return this.demand.articleOffline(manifest, true).catch(() => false); }

  private async prepareRss() {
    const current = await this.runtime.store.cursor();
    if (!current) throw Error('cloud_account_busy');
    if (current.libraryId !== this.library) {
      this.resetWindow();
      this.library = current.libraryId;
    }
  }

  async downloadArticleOffline(manifest: string, progress: (ratio: number) => void, lifetime: RequestLifetime) {
    await this.prepareRss();
    await this.demand.downloadArticle(manifest, lifetime, progress);
    await this.check();
  }

  readRssArticle(manifest: string) {
    return this.foreground(async () => {
      await this.prepareRss();
      return text(concat(...await this.demand.articleBody(manifest)));
    });
  }

  private async legacyStorageId(book: Book) {
    if (!this.library || !book.sourceHash || !cidPattern.test(book.sourceHash)) throw Error('invalid_legacy_book');
    return hex(await this.runtime.context.crypto.sha256(utf8(this.runtime.context.accountId + ':' + this.library + ':' + book.id)));
  }

  private async localLegacyPath(book: Book) {
    const target = 'books/' + await this.legacyStorageId(book) + '-' + book.sourceHash + '.jsonl';
    const stat = await this.files.stat(target).catch(() => undefined);
    return stat?.exists && stat.size === book.legacy?.packageBytes ? target : undefined;
  }

  private legacyWork<T>(work: () => Promise<T>) {
    const task = this.legacyTail.catch(() => {}).then(work);
    this.legacyTail = task;
    return task;
  }

  private async legacyIndex(book: Book, lifetime?: RequestLifetime, progress?: (ratio: number) => void) {
    if (!book.legacy || !book.sourceHash || !this.library) throw Error('book_body_unavailable');
    const {carrierId, packageBytes} = book.legacy, library = this.library, sourceHash = book.sourceHash;
    const check = async () => {
      if (lifetime && !lifetime.isCurrent() || library !== this.library) throw Error('client_preload_cancelled');
      await this.check();
    };
    const local = await this.localLegacyPath(book);
    if ((!lifetime || local) && this.legacy?.carrier === carrierId && this.legacy.hash === sourceHash && this.legacy.library === library)
      return this.legacy.index;
    if (this.legacy) {
      if (this.legacy.index.path.includes('/.pod-write-')) await this.files.remove(this.legacy.index.path);
      this.legacy = undefined;
    }
    let path = local ?? (await this.host<{path: string}>('file.createTemp', {directory:'books'})).path;
    const api = lifetime && this.backgroundApi ? this.backgroundApi(lifetime) : this.runtime.api;
    try {
      if (!local) await this.read(() => restoreLegacy(this.runtime.context, this.codec, {
        legacyDescriptor:async id=>{await check();return api.legacyDescriptor(id,library);},
        legacyObject:async (id,digest,range)=>{await check();return api.legacyObject(id,digest,range,library);},
      }, {
        legacyBody:{carrierId,packageBytes},sourceHash,bookId:book.id,
      }, {
        append: async (offset, bytes) => {
          for (let at = 0; at < bytes.length; at += 32768) {
            await check();
            const part = bytes.subarray(at, at+32768);
            const result = await this.host<{size:number}>('file.write', {path,append:true,expectedOffset:offset+at,dataBase64:encodeBase64(part)});
            if (result.size !== offset+at+part.length) throw Error('client_chunk_corrupt');
            progress?.(Math.min(.99, result.size / packageBytes));
          }
        },
        commit: check,
        discard: async () => {}, // The enclosing catch owns the scratch file.
      }));
      const entries: CatalogEntry[] = [];
      let byteOffset = 0, header = false;
      for await (const line of this.files.lines(path)) {
        await check();
        const byteLength = utf8(line).length + 1;
        if (!header) {
          header = true;
          if (parseBookHeader(line,true).chapterCount !== book.chapterCount) throw Error('invalid_legacy_book');
        } else {
          const ordinal = entries.length+1;
          const chapter = parseBookChapter(line, ordinal, true);
          entries.push({ordinal,title:chapter.title,byteOffset,byteLength});
        }
        byteOffset += byteLength;
      }
      if (byteOffset !== packageBytes || entries.length !== book.chapterCount) throw Error('invalid_legacy_book');
      if (!local) {
        const storageId=await this.legacyStorageId(book);
        await check();
        try {
          const info = await this.files.publish({path, sha256:sourceHash, size:packageBytes}, storageId);
          await this.files.remove(path).catch(() => {});
          path = info.path;
          progress?.(1);
        } catch (error) {
          if (lifetime) throw error;
        }
      }
      const index = {entries,path};
      this.legacy = {index, library, carrier:carrierId,hash:sourceHash};
      return index;
    } catch (error) {
      if (path.includes('/.pod-write-')) await this.files.remove(path).catch(() => {});
      throw error;
    }
  }

  private page(book: Book, page: number): Promise<CatalogEntry[]> {
    return book.body ? this.demand.directory(book.body,page) : this.legacyWork(async () =>
      (await this.legacyIndex(book)).entries.slice(page*entriesPerPage,(page+1)*entriesPerPage));
  }

  private article(book: Book, entry: CatalogEntry): NovelChapter {
    const {ordinal,title} = entry, progress = book.progress;
    return {id:idPrefix+book.id+':'+ordinal,channelId:idPrefix+book.id,channelTitle:book.title,title,
      link:urlPrefix+book.id+'/chapter/'+ordinal,offlineCandidate:true,content:'',
      read: !!progress && isOrdinalRead(progress, ordinal),
      saved:progress?.starredOrdinals.includes(ordinal),
      readingPositionChangedAt: progress?.currentOrdinal===ordinal ? Number(progress.cursorHlc.slice(0,13)) : 0};
  }

  private async entries(book: Book, first: number, count: number) {
    const result: NovelChapter[] = [];
    const library=this.library;
    const deleted = new Set(book.progress?.deletedOrdinals);
    for (let page = Math.floor((first-1)/entriesPerPage); page*entriesPerPage < book.chapterCount && result.length < count; page++) {
      for (const entry of await this.page(book,page)) {
        if (entry.ordinal >= first && !deleted.has(entry.ordinal)) result.push(this.article(book,entry));
        if (result.length === count) break;
      }
    }
    await this.check();
    if ((await this.runtime.store.cursor())?.libraryId !== library) throw new SyncV3Error(409,'library_changed');
    return result;
  }

  directory(id: string, offset: number, limit: number) {
    return this.foreground(() => this.readDirectory(id, offset, limit));
  }

  private async readDirectory(id: string, offset: number, limit: number) {
    const book = await this.book(id);
    if (!book) return [];
    let first = offset+1;
    for (const ordinal of book.progress?.deletedOrdinals ?? []) {
      if (ordinal > first) break;
      first++;
    }
    return this.entries(book,first,limit);
  }

  around(id: string, chapter?: string) {
    return this.foreground(() => this.readAround(id, chapter));
  }

  private async readAround(id: string, chapter?: string) {
    const book = await this.book(id);
    if (!book) return [];
    const deleted = new Set(book.progress?.deletedOrdinals);
    const requested = chapter ? chapterId(chapter)?.ordinal : book.progress?.currentOrdinal;
    let first = Math.max(1,(requested || 1)-1);
    while (first > 1 && deleted.has(first)) first--;
    return this.entries(book,first,3);
  }

  chapter(id: string, progress?: (event: ArticleDownloadProgress) => void): Promise<Article | null> {
    return this.foreground(() => this.readChapter(id, progress)).finally(() => {
      invalidateOfflineStatus({kind: 'article', id});
      const route = chapterId(id);
      if (route) invalidateOfflineStatus({kind: 'book', id: idPrefix + route.book});
    });
  }

  private async readChapter(id: string, progress?: (event: ArticleDownloadProgress) => void): Promise<Article | null> {
    const route = chapterId(id);
    if (!route) return null;
    const book = await this.book(route.book), ordinal = route.ordinal;
    if (!book || ordinal > book.chapterCount || book.progress?.deletedOrdinals.includes(ordinal)) return null;
    let entry: NovelChapter;
    const library=this.library;
    let raw: string;
    if (book.body) {
      const parts: Uint8Array[] = [];
      const row = await this.demand.chapter(book.body,ordinal,bytes => { parts.push(bytes); }, progress);
      entry = this.article(book, row);
      raw = text(concat(...parts));
    } else {
      const [chapter] = await this.entries(book,ordinal,1);
      if (!chapter) return null;
      entry = chapter;
      raw = await this.legacyWork(async () => {
        const {path,entries} = await this.legacyIndex(book), {byteOffset,byteLength} = entries[ordinal-1];
        const bytes = new Uint8Array(byteLength);
        for (let at=0;at<byteLength;at+=32768) {
          await this.check();
          const part = await this.host<{dataBase64:string}>('file.read',{path,offset:byteOffset+at,maxBytes:Math.min(byteLength-at,32768)});
          const decoded=decodeBase64(part.dataBase64);
          if(decoded.length!==Math.min(byteLength-at,32768))throw Error('client_chunk_corrupt');
          bytes.set(decoded,at);
        }
        return text(bytes);
      });
    }
    await this.check();
    const latest=await this.book(book.id);
    if (!latest || this.library!==library || latest.body?.bodyManifestCid!==book.body?.bodyManifestCid ||
        latest.legacy?.carrierId!==book.legacy?.carrierId || latest.progress?.deletedOrdinals.includes(ordinal)) return null;
    const parsed = parseBookChapter(raw.trimEnd(),ordinal,true);
    this.loaded={id,bytes:utf8(parsed.contentText).length};
    return {...entry,content:parsed.contentText,rawContent:parsed.contentHtml??'',contentBlocks:[{type:'text',text:parsed.contentText,style:'body'}]};
  }

  async progress(id: string) {
    const route = chapterId(id);
    const progress = route && (await this.book(route.book))?.progress;
    return normalizeReadingProgress(progress && progress.currentOrdinal === route.ordinal ? {
      progress:progress.currentProgressMicros/1_000_000,updatedAt:Number(progress.cursorHlc.slice(0,13)),
    } : {});
  }

  edit(id: string, change: {read: boolean} | {progress: ReadingProgress}) {
    const task = this.edits.catch(() => {}).then(async () => {
      const route = chapterId(id);
      if (!route) return;
      const {book:bookId,ordinal} = route;
      const book = await this.book(bookId);
      if (!book || ordinal > book.chapterCount || book.progress?.deletedOrdinals.includes(ordinal)) return;
      const old = book.progress;
      if ('read' in change && Boolean(old && isOrdinalRead(old, ordinal)) === change.read) return;
      const at = 'progress' in change ? change.progress.updatedAt : Date.now();
      const hlc = typeof this.runtime.store.nextHlc === 'function'
        ? await this.runtime.store.nextHlc(this.deviceId, at)
        : watchHlc(at, this.deviceId);
      const progress: BookProgress = old ? JSON.parse(JSON.stringify(old)) : {
        bookId,cursorHlc:zeroHlc,currentOrdinal:0,currentOffsetBytes:0,currentProgressMicros:0,
        readMaxOrdinal:0,readMaxHlc:zeroHlc,unreadExceptions:[],extraRead:[],starredOrdinals:[],deletedOrdinals:[],ordinalStamps:{},
      };
      if ('read' in change) {
        const applyAsRanges = () => {
          const base = stateToReadRanges(progress);
          const nextRanges = change.read
            ? normalizeReadRanges([...base, [ordinal, ordinal]])
            : subtractOrdinalsFromRanges(base, [ordinal]);
          if (nextRanges.length > 2048) throw Error('client_state_limit');
          progress.readRanges = nextRanges;
          progress.readMaxOrdinal = nextRanges[0]?.[0] === 1 ? nextRanges[0][1] : 0;
          progress.unreadExceptions = [];
          progress.extraRead = [];
          (progress.ordinalStamps[ordinal] ??= {}).read = {hlc, v: change.read ? 1 : 0};
        };
        if (Array.isArray(progress.readRanges)) {
          applyAsRanges();
        } else {
          const key = ordinal<=progress.readMaxOrdinal ? 'unreadExceptions' : 'extraRead';
          const include = key==='extraRead' ? change.read : !change.read;
          const ordinals = progress[key].filter(n=>n!==ordinal);
          if (include) ordinals.push(ordinal);
          if (ordinals.length>2048) {
            applyAsRanges();
          } else {
            progress[key]=ordinals.sort((a,b)=>a-b);
            (progress.ordinalStamps[ordinal]??={}).read={hlc,v:change.read?1:0};
            while(progress.extraRead[0]===progress.readMaxOrdinal+1){
              const next=progress.extraRead.shift()!;
              progress.readMaxOrdinal=next;
              const stamps=progress.ordinalStamps[next];
              if(stamps?.read){
                if(stamps.read.hlc>progress.readMaxHlc)progress.readMaxHlc=stamps.read.hlc;
                delete stamps.read;
                if(!Object.keys(stamps).length)delete progress.ordinalStamps[next];
              }
            }
          }
        }
      } else {
        progress.cursorHlc=hlc;
        progress.currentOrdinal=ordinal;
        progress.currentProgressMicros=Math.round(change.progress.progress*1_000_000);
        progress.currentOffsetBytes=Math.round(change.progress.progress*(this.loaded?.id===id?this.loaded.bytes:0));
      }
      await this.runtime.store.queue({entityType:'book_progress',entityId:bookId,
        expectedVersion:book.progressRevision,hlc,payload:{...progress}});
      this.changed();
      return true;
    });
    this.edits=task;
    return task;
  }
}

let opener: (() => Promise<WatchV3Books | undefined>) | undefined;
export function bindWatchV3Books(open: typeof opener) {
  opener=open;
  return () => { if (opener===open) opener=undefined; };
}
export const openWatchV3Books = async () => opener?.();

export function createSyncV3ReaderKeyResolver(options: {
  userId: string;
  check: () => Promise<unknown>;
  heldKey: (version: number) => Uint8Array | undefined;
  readVerifiedKey: (userId: string, version: number) => Promise<Uint8Array | undefined>;
  bootstrapKeys: () => Promise<void>;
}) {
  let pendingBootstrap: Promise<void> | undefined;
  return async (version: number): Promise<Uint8Array | undefined> => {
    await options.check();
    const held = options.heldKey(version);
    if (held) return new Uint8Array(held);
    const verified = await options.readVerifiedKey(options.userId, version);
    if (verified) return verified;
    await (pendingBootstrap ??= options.bootstrapKeys().finally(() => { pendingBootstrap = undefined; }));
    await options.check();
    return options.readVerifiedKey(options.userId, version);
  };
}

const watchrssBookUrlPattern = /^watchrss:\/\/book\/([^/?#]+)/i;
const chapterOrdinalUrlPattern = /\/chapter\/(\d+)(?:[/?#]|$)/i;

function normalizePendingBookTitle(value: string): string {
  return value
    .trim()
    .replace(/\.(?:txt|epub)$/i, '')
    .replace(/^[《〈「『【\[(\s]+|[》〉」』】\])\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function extractBookIdFromUrl(url: string): string | undefined {
  const sync3 = syncV3BookSource(url);
  if (sync3) {
    const candidate = sync3.split('/')[0] ?? '';
    if (idPattern.test(candidate)) return candidate;
  }
  const match = watchrssBookUrlPattern.exec(url.trim());
  if (match && idPattern.test(match[1])) return match[1];
  return undefined;
}

function extractChapterOrdinalFromUrl(url: string): number | undefined {
  const match = chapterOrdinalUrlPattern.exec(url);
  if (!match) return undefined;
  const ordinal = Number(match[1]);
  return Number.isSafeInteger(ordinal) && ordinal >= 1 ? ordinal : undefined;
}

/** Resolve a local article item_id to its Sync v3 `sync3:<bookId>:<ordinal>` target. */
export async function resolveSyncV3BookChapterId(
  db: {query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>},
  itemId: number,
  openBooks: () => Promise<Partial<Pick<WatchV3Books, 'shelf' | 'bookOffline'>> | undefined> = openWatchV3Books,
): Promise<string | undefined> {
  let cachedBooks: Partial<Pick<WatchV3Books, 'shelf' | 'bookOffline'>> | undefined;
  let loadedBooks = false;
  const getBooks = async () => {
    if (!loadedBooks) {
      loadedBooks = true;
      cachedBooks = await openBooks().catch(() => undefined);
    }
    return cachedBooks;
  };
  const tried = new Set<string>();
  const accept = async (bookId: string, ordinal: number) => {
    if (!idPattern.test(bookId) || !Number.isSafeInteger(ordinal) || ordinal < 1) return undefined;
    const candidate = `${idPrefix}${bookId}:${ordinal}`;
    if (tried.has(candidate)) return undefined;
    tried.add(candidate);
    const books = await getBooks();
    if (typeof books?.bookOffline === 'function') {
      const status = await books.bookOffline(candidate).catch(() => undefined);
      if (status === undefined) return undefined;
    }
    return candidate;
  };

  const directRows = await db.query(
    'SELECT book_id, chapter_index FROM sync_book_aliases WHERE item_id=? ORDER BY book_id, chapter_index',
    [itemId],
  ).catch(() => [] as Record<string, unknown>[]);
  for (const row of directRows) {
    const direct = await accept(String(row.book_id ?? ''), Number(row.chapter_index));
    if (direct) return direct;
  }

  const metaRows = await db.query(
    `SELECT a.channel_id, a.link, a.dedup_key, c.url AS channel_url, c.title AS channel_title,
            (SELECT r.article_id FROM article_register_state r WHERE r.item_id=a.id LIMIT 1) AS register_article_id
     FROM articles a
     JOIN channels c ON c.id=a.channel_id
     WHERE a.id=?
     LIMIT 1`,
    [itemId],
  ).catch(() => [] as Record<string, unknown>[]);
  const meta = metaRows[0];
  if (!meta) return undefined;

  const link = String(meta.link ?? '');
  const dedupKey = String(meta.dedup_key ?? '');
  const registerArticleId = String(meta.register_article_id ?? '');
  const channelUrl = String(meta.channel_url ?? '');
  const channelTitle = String(meta.channel_title ?? '');

  if (link || dedupKey || registerArticleId) {
    const aliasRows = await db.query(
      `SELECT book_id, chapter_index FROM sync_book_aliases
       WHERE (? != '' AND url=?) OR (? != '' AND article_id=?) OR (? != '' AND article_id=?)
       ORDER BY book_id, chapter_index`,
      [link, link, dedupKey, dedupKey, registerArticleId, registerArticleId],
    ).catch(() => [] as Record<string, unknown>[]);
    for (const row of aliasRows) {
      const matched = await accept(String(row.book_id ?? ''), Number(row.chapter_index));
      if (matched) return matched;
    }
  }

  let ordinal = directRows.length && Number.isSafeInteger(Number(directRows[0]?.chapter_index)) && Number(directRows[0]?.chapter_index) >= 1
    ? Number(directRows[0]!.chapter_index)
    : extractChapterOrdinalFromUrl(link);
  if (ordinal === undefined && meta.channel_id != null) {
    const posRows = await db.query(
      'SELECT COUNT(*) AS ordinal FROM articles WHERE channel_id=? AND id<=?',
      [meta.channel_id, itemId],
    ).catch(() => [] as Record<string, unknown>[]);
    const pos = Number(posRows[0]?.ordinal);
    if (Number.isSafeInteger(pos) && pos >= 1) ordinal = pos;
  }
  if (ordinal === undefined) return undefined;

  for (const url of [channelUrl, link]) {
    const urlBookId = extractBookIdFromUrl(url);
    if (urlBookId) {
      const matched = await accept(urlBookId, ordinal);
      if (matched) return matched;
    }
  }

  if (channelUrl && channelUrl !== 'https://watchrss.local/import-content') {
    const siblingRows = await db.query(
      'SELECT DISTINCT book_id FROM sync_book_aliases WHERE channel_url=? ORDER BY book_id',
      [channelUrl],
    ).catch(() => [] as Record<string, unknown>[]);
    for (const row of siblingRows) {
      const matched = await accept(String(row.book_id ?? ''), ordinal);
      if (matched) return matched;
    }
  }

  if (channelTitle.trim()) {
    const books = await getBooks();
    if (typeof books?.shelf === 'function') {
      const shelf = await books.shelf().catch(() => [] as Channel[]);
      const trimmedTitle = channelTitle.trim();
      const normalizedTitle = normalizePendingBookTitle(channelTitle);
      const exactMatches = shelf.filter(entry => entry.title.trim() === trimmedTitle);
      const normalizedMatches = normalizedTitle
        ? shelf.filter(entry => !exactMatches.includes(entry) && normalizePendingBookTitle(entry.title) === normalizedTitle)
        : [];
      for (const entry of [...exactMatches, ...normalizedMatches]) {
        if (!entry.id.startsWith(idPrefix)) continue;
        const matched = await accept(entry.id.slice(idPrefix.length), ordinal);
        if (matched) return matched;
      }
    }
  }
  return undefined;
}

/** Allow legacy v2 body_pending chapters to fall back to Sync v3 on-demand reads when v3 is active. */
export async function readSyncV3PendingBookChapter(
  db: {query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>},
  itemId: number,
  openBooks: () => Promise<(Pick<WatchV3Books, 'chapter'> & Partial<Pick<WatchV3Books, 'shelf'>>) | undefined> = openWatchV3Books,
  progress?: (event: ArticleDownloadProgress) => void,
): Promise<{rawContent: string; content?: string; contentBlocks?: Article['contentBlocks']} | null> {
  const books = await openBooks();
  if (!books) {
    appLogger.w('sync-v3-book-reader', `readSyncV3PendingBookChapter item=${itemId} reason=sync3_books_inactive`);
    return null;
  }
  const tried = new Set<string>();
  let lastReason = 'alias_missing';
  const tryCandidate = async (bookId: string, ordinal: number) => {
    if (!idPattern.test(bookId) || !Number.isSafeInteger(ordinal) || ordinal < 1) return null;
    const key = `${bookId}:${ordinal}`;
    if (tried.has(key)) return null;
    tried.add(key);
    try {
      const chapter = await books.chapter(idPrefix + key, progress);
      if (chapter) {
        return {rawContent: chapter.rawContent ?? '', content: chapter.content, contentBlocks: chapter.contentBlocks};
      }
      if (lastReason === 'alias_missing') lastReason = 'chapter_not_in_sync3';
      return null;
    } catch (error) {
      if (error instanceof Error && error.message === 'book_body_unavailable') {
        lastReason = 'book_body_unavailable';
        return null;
      }
      appLogger.w('sync-v3-book-reader', `readSyncV3PendingBookChapter item=${itemId} candidate=${key} error=${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  };

  // 1. Direct alias lookup by numeric item_id
  const directRows = await db.query(
    'SELECT book_id, chapter_index FROM sync_book_aliases WHERE item_id=? ORDER BY book_id, chapter_index',
    [itemId],
  );
  for (const alias of directRows) {
    const restored = await tryCandidate(String(alias.book_id ?? ''), Number(alias.chapter_index));
    if (restored) return restored;
  }

  // 2. Fallback via article + channel metadata (handles missing/stale item_id in sync_book_aliases or re-imported books)
  const metaRows = await db.query(
    `SELECT a.channel_id, a.link, a.dedup_key, c.url AS channel_url, c.title AS channel_title,
            (SELECT r.article_id FROM article_register_state r WHERE r.item_id=a.id LIMIT 1) AS register_article_id
     FROM articles a
     JOIN channels c ON c.id=a.channel_id
     WHERE a.id=?
     LIMIT 1`,
    [itemId],
  ).catch(() => [] as Record<string, unknown>[]);
  const meta = metaRows[0];
  if (!meta) {
    appLogger.w('sync-v3-book-reader', `readSyncV3PendingBookChapter item=${itemId} reason=${lastReason} tried=${tried.size}`);
    return null;
  }

  const link = String(meta.link ?? '');
  const dedupKey = String(meta.dedup_key ?? '');
  const registerArticleId = String(meta.register_article_id ?? '');
  const channelUrl = String(meta.channel_url ?? '');
  const channelTitle = String(meta.channel_title ?? '');

  // 2a. Alias lookup by article url / article_id (dedup_key or register_article_id)
  if (link || dedupKey || registerArticleId) {
    const aliasRows = await db.query(
      `SELECT book_id, chapter_index FROM sync_book_aliases
       WHERE (? != '' AND url=?) OR (? != '' AND article_id=?) OR (? != '' AND article_id=?)
       ORDER BY book_id, chapter_index`,
      [link, link, dedupKey, dedupKey, registerArticleId, registerArticleId],
    ).catch(() => [] as Record<string, unknown>[]);
    for (const alias of aliasRows) {
      const restored = await tryCandidate(String(alias.book_id ?? ''), Number(alias.chapter_index));
      if (restored) return restored;
    }
  }

  // Determine chapter ordinal from direct alias, link URL, or channel article position
  let ordinal = directRows.length && Number.isSafeInteger(Number(directRows[0]?.chapter_index)) && Number(directRows[0]?.chapter_index) >= 1
    ? Number(directRows[0]!.chapter_index)
    : extractChapterOrdinalFromUrl(link);
  if (ordinal === undefined && meta.channel_id != null) {
    const posRows = await db.query(
      'SELECT COUNT(*) AS ordinal FROM articles WHERE channel_id=? AND id<=?',
      [meta.channel_id, itemId],
    ).catch(() => [] as Record<string, unknown>[]);
    const pos = Number(posRows[0]?.ordinal);
    if (Number.isSafeInteger(pos) && pos >= 1) ordinal = pos;
  }

  if (ordinal !== undefined) {
    // 2b. Book ID embedded in channel_url or link (watchrss://book/<id> or sync3-<id>)
    for (const url of [channelUrl, link]) {
      const urlBookId = extractBookIdFromUrl(url);
      if (urlBookId) {
        const restored = await tryCandidate(urlBookId, ordinal);
        if (restored) return restored;
      }
    }

    // 2c. Sibling chapter alias sharing the same channel_url
    if (channelUrl && channelUrl !== 'https://watchrss.local/import-content') {
      const siblingRows = await db.query(
        'SELECT DISTINCT book_id FROM sync_book_aliases WHERE channel_url=? ORDER BY book_id',
        [channelUrl],
      ).catch(() => [] as Record<string, unknown>[]);
      for (const sibling of siblingRows) {
        const restored = await tryCandidate(String(sibling.book_id ?? ''), ordinal);
        if (restored) return restored;
      }
    }

    // 2d. Sync v3 shelf fallback by exact or normalized book title
    if (typeof books.shelf === 'function' && channelTitle.trim()) {
      const shelf = await books.shelf().catch(() => [] as Channel[]);
      const trimmedTitle = channelTitle.trim();
      const normalizedTitle = normalizePendingBookTitle(channelTitle);
      const exactMatches = shelf.filter(entry => entry.title.trim() === trimmedTitle);
      const normalizedMatches = normalizedTitle
        ? shelf.filter(entry => !exactMatches.includes(entry) && normalizePendingBookTitle(entry.title) === normalizedTitle)
        : [];
      for (const entry of [...exactMatches, ...normalizedMatches]) {
        if (!entry.id.startsWith(idPrefix)) continue;
        const restored = await tryCandidate(entry.id.slice(idPrefix.length), ordinal);
        if (restored) return restored;
      }
    }
  }

  appLogger.w(
    'sync-v3-book-reader',
    `readSyncV3PendingBookChapter item=${itemId} reason=${lastReason} ordinal=${ordinal ?? 'unknown'} tried=${[...tried].join(',') || 'none'} channelUrl=${channelUrl}`,
  );
  return null;
}
