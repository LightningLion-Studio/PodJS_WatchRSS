import {migrationConflictId} from './note-conflict-id';
import {phoneNotePlainText} from '../notes/phone-text';
import type {ConflictSet} from '../sync-v2/note-conflict-set';
import {hex} from '@podjs/framework/crypto';
import type {Kind} from '../sync-v2/protocol';
import {isImportedContentUrl} from '../core/imported-content';
import {canonicalRssUrl} from '../cloud/rss-identity';
import {canonical, cidPattern, idPattern, naturalId, type Context, type EntityType, utf8, uuidAccount} from './crypto';
import type {Intent, Payload} from './engine';
import {formatHlc, HlcClock, maxHlc, parseHlc, parseHlcMs} from './hlc';
import {compressReadState, type BookProgress, type ChannelCursor} from './merge';

export {formatHlc, HlcClock, maxHlc, parseHlc, parseHlcMs};

export type V2MetadataRow = {kind: Kind; id: string; value: Payload; deleted: boolean;
  legacy?: {carrierId: string; sourceHash: string; packageBytes: number}};
type Reading = {chapterIndex: number; isRead: boolean; readingProgressMicros: number;
  readingPositionBytes: number; readingPositionChangedAt: number; favoriteSaved?: boolean; favoriteChangedAt?: number};

export function watchHlc(at: number, device: string, counter = 0) {
  return formatHlc(at, counter, device);
}

export function bookProgress(bookId: string, chapterCount: number, deletions: number[], deletedAt: number,
  rows: Reading[], hlc: (at: number) => string): BookProgress {
  const sparse = compressReadState(chapterCount, rows.filter(row => row.isRead).map(row => row.chapterIndex),
    rows.filter(row => row.favoriteSaved).map(row => row.chapterIndex));
  if (sparse.starredOrdinals.length > 2048 || deletions.length > 2048) throw Error('client_progress_exception_limit');
  const byIndex = new Map(rows.map(row => [row.chapterIndex, row]));
  const ordinalStamps: BookProgress['ordinalStamps'] = {};
  const stamp = (id: number, field: 'read'|'starred'|'deleted', at: number, v: 0|1) =>
    (ordinalStamps[id] ??= {})[field] = {hlc: hlc(at), v};
  let cursor: Reading | undefined, floorTime = 0;
  for (const row of byIndex.values()) {
    if (row.readingPositionChangedAt > 0 && (!cursor || row.readingPositionChangedAt > cursor.readingPositionChangedAt ||
        row.readingPositionChangedAt === cursor.readingPositionChangedAt && row.chapterIndex > cursor.chapterIndex)) cursor = row;
    if (row.isRead && (sparse.readRanges !== undefined || row.chapterIndex <= sparse.readMaxOrdinal)) {
      floorTime = Math.max(floorTime, row.readingPositionChangedAt);
    }
  }
  for (const id of sparse.extraRead) stamp(id, 'read', byIndex.get(id)?.readingPositionChangedAt ?? 0, 1);
  for (const id of sparse.unreadExceptions) stamp(id, 'read', byIndex.get(id)?.readingPositionChangedAt ?? 0, 0);
  for (const row of byIndex.values()) if (!row.isRead && row.readingPositionChangedAt > 0)
    stamp(row.chapterIndex,'read',row.readingPositionChangedAt,0);
  for (const id of sparse.starredOrdinals) stamp(id, 'starred', byIndex.get(id)?.favoriteChangedAt ?? 0, 1);
  for (const id of deletions) stamp(id, 'deleted', deletedAt, 1);
  for (const row of rows.filter(row => row.favoriteSaved === false && row.favoriteChangedAt)
    .sort((a,b) => b.favoriteChangedAt! - a.favoriteChangedAt! || b.chapterIndex - a.chapterIndex).slice(0, 256)) {
    stamp(row.chapterIndex, 'starred', row.favoriteChangedAt!, 0);
  }
  return {bookId, ...sparse, cursorHlc: hlc(cursor?.readingPositionChangedAt ?? 0),
    currentOrdinal: cursor?.chapterIndex ?? 0, currentOffsetBytes: cursor?.readingPositionBytes ?? 0,
    currentProgressMicros: cursor?.readingProgressMicros ?? 0, readMaxHlc: hlc(floorTime),
    deletedOrdinals: deletions, ordinalStamps};
}

export type DeferredCaptureRecord = {entityType: EntityType; entityId: string; versionKey: string; reason: string};

// Reuse the server identity, including legacy saves whose itemId is the
// SHA-256 of a now-cached article. Never resolve an alias across channels.
export class ExistingNaturalIds {
  readonly channels = new Map<string,string>();
  readonly bookmarks = new Map<string,{id:string;itemId:string;articleId:string}>();
  channel(id:string,p:Payload) {
    for (const raw of [p.canonicalUrl,p.url]) {
      if (typeof raw !== 'string' || !raw) continue;
      try { this.channels.set(canonicalRssUrl(raw,false),id); } catch { /* malformed legacy URL */ }
    }
  }
  bookmark(id:string,p:Payload) {
    const channel = typeof p.channelId === 'string' ? p.channelId : '';
    const itemId = String(p.itemId || p.articleId || '');
    if (!itemId) return;
    for (const alias of [itemId,p.articleId]) if (typeof alias === 'string' && alias)
      this.bookmarks.set(channel+'\n'+alias,{id,itemId,articleId:String(p.articleId || itemId)});
  }
}
export const missingNaturalId = 'missing-natural-id';

export async function* businessIntents(ctx: Context, device: string,
  rows: AsyncIterable<V2MetadataRow>, migration: boolean, hlcFor?: (at: number) => string,
  onDeferred?: (record: DeferredCaptureRecord) => void | Promise<void>,
  known?: ExistingNaturalIds, remoteChapters?: (bookId:string)=>Promise<number | undefined>): AsyncGenerator<Intent> {
  const missing = new Set<EntityType>();
  const derive = async (kind:'channel'|'bookmark', key:string) => {
    if (kind === 'channel' && known?.channels.has(key)) return known.channels.get(key);
    if (missing.has(kind)) return;
    try { return await naturalId(ctx,kind,key); }
    catch (error) {
      if (migration || !onDeferred || !(error instanceof Error) || error.message !== 'natural_id_unavailable') throw error;
      missing.add(kind);
      await onDeferred({entityType:kind,entityId:missingNaturalId,versionKey:'pending',reason:error.message});
      return;
    }
  };
  const books = new Map<string, {count: number; deleted: number[]; deletionClock: number}>();
  const sourceIds = new Map<string, string>();
  const channels = new Map<string, Intent>();
  const articles = new Map<string, V2MetadataRow>();
  const rss: V2MetadataRow[] = [];
  const reading = new Map<string, Reading[]>();
  const hlc = hlcFor ?? ((at: number) => watchHlc(at, device));
  const hash = async (s: string) => hex(await ctx.crypto.sha256(utf8(s)));
  const make = (entityType: EntityType, entityId: string, payload: Payload, at: number): Intent => {
    if (!idPattern.test(entityId)) throw Error('client_migration_entity_id');
    return {entityType, entityId, payload, expectedVersion: '0', hlc: hlc(at)};
  };
  for await (const row of rows) {
    const {id, kind, value, deleted} = row;
    const at = Math.max(...['updatedAt','deletedAt','deletionClock','readingPositionChangedAt','favoriteChangedAt','watchLaterChangedAt']
      .map(clock => Number(value[clock]) || 0));
    const metadata = {...value, deleted};
    switch (kind) {
      case 'book': {
        const {deletedChapters, ...fields} = metadata as Payload;
        if (deleted) {
          yield make('book', id, {bookId:id, deleted:true}, at);
          break;
        }
        const legacy = row.legacy;
        if (migration && (!legacy || !cidPattern.test(legacy.sourceHash))) throw Error('client_migration_carrier_missing');
        books.set(id, {count: Number(value.chapterCount), deleted: (deletedChapters ?? []) as number[],
          deletionClock: Number(value.deletionClock) || 0});
        const book = {...fields,bookId:id,author:'',sourceUrl:value.sourceUrl ?? 'watchrss://book/'+id,
          addedAtMs:Number(value.createdAt ?? value.updatedAt) || 0,updatedAtMs:at,
          catalogPageSize:100,coverCid:null,bodyFormat:'watchrss-book-jsonl.v1',deletedAtMs:0};
        if (legacy) {
          const {sourceHash, ...legacyBody} = legacy;
          yield {...make('book', id, {...book, sourceHash, legacyBody, plainTotalBytes:legacy.packageBytes,
            bodyManifestCid: null, catalogCid: null}, at), legacyCarrierIds: [legacy.carrierId]};
        } else yield make('book', id, book, at);
        break;
      }
      case 'book-reading': {
        if (!deleted) {
          const bookId = String(value.bookId), entries = reading.get(bookId) ?? [];
          entries.push({...value, readingProgressMicros: value.readingProgressMicros ?? Math.round(Number(value.readingProgress || 0) * 1e6)} as unknown as Reading);
          reading.set(bookId, entries);
        }
        break;
      }
      case 'source': {
        let canonicalUrl: string;
        try { canonicalUrl = canonicalRssUrl(String(value.url), false); } catch { break; }
        if (isImportedContentUrl(canonicalUrl)) break;
        const channelId = await derive('channel',canonicalUrl);
        if (!channelId) break;
        sourceIds.set(await hash(canonicalUrl), String(value.url));
        if (value.sourceId) sourceIds.set(String(value.sourceId), String(value.url));
        const channel = make('channel', channelId, {...metadata, channelId, canonicalUrl,
          publicSourceId: typeof value.sourceId === 'string' && uuidAccount.test(value.sourceId) ? value.sourceId : null,
          kind: typeof value.sourceId === 'string' && uuidAccount.test(value.sourceId) ? 'public_rss' : 'encrypted_private',
          pinned: !!value.isPinned, addedAtMs: Number(value.createdAt) || 0, updatedAtMs: at,
          deletedAtMs: Number(value.deletedAt) || 0}, at);
        const previous = channels.get(channelId);
        if (!previous || previous.hlc < channel.hlc) channels.set(channelId,channel);
        break;
      }
      case 'article':
        if (value.bookIndexRetired !== true && value.rssIndexRetired !== true) {
          articles.set(String(value.rssSourceUrl ?? '')+'\n'+id, row);
        }
        break;
      case 'rss-state':
        rss.push(row);
        break;
      case 'note': {
        const {noteConflicts,...fields} = metadata as Payload;
        yield make('note', id, {...fields, noteId:id, contentSha256:await hash(String(value.markdown ?? ''))}, at);
        const seen = new Set<string>(deleted ? [] : [String(value.markdown ?? '')]);
        for (const conflict of (noteConflicts as ConflictSet | undefined)?.records ?? []) {
          if (conflict.resolvedAt !== 0) continue;
          for (const markdown of [conflict.localMarkdown,conflict.remoteMarkdown]) {
            if (seen.has(markdown)) continue;
            seen.add(markdown);
            const copy = migrationConflictId(id,markdown), contentHash = await hash(markdown);
            yield make('note',copy,{...fields,noteId:copy,conflictOfNoteId:id,deleted:false,deletedAt:0,
              markdown,plainText:phoneNotePlainText(markdown),contentHash,contentSha256:contentHash,
              baseContentHash:'',baseMarkdown:''},at);
          }
        }
        break;
      }
      case 'folder':
        yield make('folder', id, {...metadata, folderId:id}, at);
        break;
      case 'asset':
        if (migration && !deleted) throw Error('client_migration_attachment_unsupported');
        break;
    }
  }
  yield* channels.values();
  const aliases = new Map<string, string>();
  for (const [key,item] of articles) {
    for (const alias of [await hash(item.id),item.id]) {
      aliases.set(String(item.value.rssSourceUrl ?? '')+'\n'+alias,key);
    }
  }
  const detached = new Set<string>();
  for (const row of rss) {
    const itemId = String(row.value.articleIdHash);
    if (row.deleted) continue;
    const url = sourceIds.get(String(row.value.sourceId));
    if (!url) {
      if (missing.has('channel') || !(row.value.isRead || row.value.readingPositionChangedAt ||
          row.value.favoriteSaved || row.value.watchLaterSaved || row.value.favoriteChangedAt || row.value.watchLaterChangedAt)) continue;
      if (migration || !onDeferred) throw Error('rss_source_missing');
      await onDeferred({entityType:'channel',entityId:missingNaturalId,versionKey:'pending',reason:'rss_source_missing'});
      continue;
    }
    const key = aliases.get(url+'\n'+itemId);
    const article = key ? articles.get(key) : undefined;
    const value: Payload = {...article?.value, rssSourceUrl: url};
    for (const [clock, fields] of [
      ['readingPositionChangedAt', ['isRead', 'readingPositionChangedAt']],
      ['favoriteChangedAt', ['favoriteSaved', 'favoriteChangedAt']],
      ['watchLaterChangedAt', ['watchLaterSaved', 'watchLaterChangedAt']],
    ] as const) {
      if ((Number(row.value[clock]) || 0) >= (Number(value[clock]) || 0))
        for (const field of fields) if (Object.hasOwn(row.value, field)) value[field] = row.value[field];
    }
    const id = article?.id ?? itemId;
    if (!article) detached.add(url+'\n'+id);
    const merged = {kind: 'article' as const, id, deleted: article?.deleted ?? false, value};
    articles.set(url+'\n'+id, merged);
  }
  const byHash = new Map<string,{id:string;itemId:string;articleId:string}>();
  if (detached.size && known) for (const [key,entry] of known.bookmarks) {
    const sep = key.indexOf('\n') + 1;
    byHash.set(key.slice(0,sep)+await hash(key.slice(sep)),entry);
  }
  const cursors = new Map<string, {cursor: ChannelCursor; times: Record<string, number>; at: number}>();
  for (const {id, value, deleted} of articles.values()) {
    let channelId = '';
    if (typeof value.rssSourceUrl === 'string' && value.rssSourceUrl && !isImportedContentUrl(value.rssSourceUrl)) {
      let canonicalUrl: string | undefined;
      try { canonicalUrl = canonicalRssUrl(value.rssSourceUrl, false); }
      catch { /* Private standalone item has no channel. */ }
      if (canonicalUrl) {
        const resolved = await derive('channel',canonicalUrl);
        if (!resolved) continue;
        channelId = resolved;
      }
    }
    const itemId = String(value.v3ItemId ?? value.articleId ?? id);
    const publishedAtMs = Number(value.importedAt || value.updatedAt) || 0;
    const readAt = Number(value.readingPositionChangedAt) || (value.isRead ? publishedAtMs : 0);
    if (channelId && channels.get(channelId)?.payload.deleted !== true && !deleted && (value.isRead || readAt)) {
      const row = cursors.get(channelId) ?? {cursor: {channelId, readCursorHlc: hlc(0), readCursorTimeMs: 0,
        unreadExceptionItemIds: [], extraReadItemIds: [], itemStamps: Object.create(null)}, times: Object.create(null), at: 0};
      row.cursor.itemStamps[itemId] = {read: {hlc: hlc(readAt), v: value.isRead ? 1 : 0}};
      row.times[itemId] = publishedAtMs;
      row.at = Math.max(row.at, readAt);
      cursors.set(channelId, row);
    }
    const saved = !!(value.favoriteSaved || value.watchLaterSaved || value.independentSaved);
    if (!saved && (migration || !(value.favoriteChangedAt || value.watchLaterChangedAt || value.independentChangedAt))) continue;
    // Cursors use the public item ID. Saves share the V2 article ID with
    // clients that never receive a public item ID.
    const articleId = String(value.articleId || id);
    const natural = channelId + '\n' + articleId;
    const hashOnly = detached.has(String(value.rssSourceUrl)+'\n'+id);
    const prior = known?.bookmarks.get(natural) ?? known?.bookmarks.get(channelId+'\n'+itemId) ??
      (hashOnly ? byHash.get(natural) : undefined) ??
      (known?.bookmarks.size ? known.bookmarks.get(channelId+'\n'+await hash(articleId)) : undefined);
    const bookmarkId = prior?.id ?? await derive('bookmark',natural);
    if (!bookmarkId) continue;
    const at = Math.max(Number(value.favoriteChangedAt) || 0, Number(value.watchLaterChangedAt) || 0,
      Number(value.independentChangedAt) || 0, Number(value.deletedAt) || 0);
    const updated = channelId || !saved || deleted ? at : Math.max(at,readAt);
    const intent = make('bookmark', bookmarkId, {bookmarkId, channelId: channelId || null, itemId:prior?.itemId ?? articleId,
      articleId:hashOnly && prior ? prior.articleId : articleId,
      url: value.url ?? '', title: value.title ?? '', publishedAtMs, savedAtMs: at, updatedHlc: hlc(updated),
      starred: !!value.favoriteSaved, readLater: !!value.watchLaterSaved, independent: !!value.independentSaved, read: !!value.isRead,
      deleted: !saved || deleted, deletedAtMs: !saved || deleted ? at : 0, bodyManifestCid: null, highlights: [], deletedHighlightIds: []}, updated);
    if (!migration && !channelId && readAt) intent.localReadAt = readAt;
    yield intent;
  }
  for (const [channelId, {cursor, times, at}] of cursors) {
    const read = Object.keys(cursor.itemStamps).filter(id => cursor.itemStamps[id].read.v === 1);
    const known = read.filter(id => times[id] > 0).sort((a,b) => times[a] - times[b]);
    if (read.length > 256 && known.length >= read.length - 256) {
      cursor.readCursorTimeMs = times[known[read.length - 257]];
      cursor.readCursorHlc = hlc(at);
    }
    for (const [id, {read}] of Object.entries(cursor.itemStamps)) {
      if (read.v && (times[id] === 0 || times[id] > cursor.readCursorTimeMs)) cursor.extraReadItemIds.push(id);
      if (!read.v && times[id] > 0 && times[id] <= cursor.readCursorTimeMs) cursor.unreadExceptionItemIds.push(id);
      if (migration && !cursor.extraReadItemIds.includes(id) && !cursor.unreadExceptionItemIds.includes(id)) delete cursor.itemStamps[id];
    }
    if (cursor.extraReadItemIds.length > 256 || cursor.unreadExceptionItemIds.length > 256) {
      if (migration && !onDeferred) throw Error('client_cursor_exception_limit');
      await onDeferred?.({entityType: 'channel_cursor', entityId: channelId, versionKey: hlc(at), reason: 'client_cursor_exception_limit'});
      continue;
    }
    cursor.extraReadItemIds.sort();
    cursor.unreadExceptionItemIds.sort();
    yield make('channel_cursor', channelId, {...cursor, privateHistoryHeadCid:null}, at);
  }
  // A journal can contain a chapter edit without a local book package.
  // Never guess the chapter count from the highest locally read ordinal.
  for (const [id,entries] of reading) if (!books.has(id)) {
    const count=await remoteChapters?.(id);
    if (count && Number.isSafeInteger(count) && count>0) books.set(id,{count,deleted:[],deletionClock:0});
    else if (migration) throw Error('book_progress_missing');
    else await onDeferred?.({entityType:'book_progress',entityId:id,
      versionKey:hlc(entries.reduce((max,r)=>Math.max(max,r.readingPositionChangedAt || 0,r.favoriteChangedAt || 0),0)),
      reason:'book_progress_missing'});
  }
  for (const [id, book] of books) {
    const rows = reading.get(id) ?? [];
    const at = rows.reduce((clock, row) => Math.max(clock, row.readingPositionChangedAt, row.favoriteChangedAt ?? 0), book.deletionClock);
    let progress: BookProgress;
    try {
      progress = bookProgress(id, book.count, book.deleted, book.deletionClock, rows, hlc);
    } catch (error) {
      if (migration && !onDeferred) throw error;
      await onDeferred?.({entityType: 'book_progress', entityId: id, versionKey: hlc(at), reason: error instanceof Error ? error.message : String(error)});
      continue;
    }
    yield make('book_progress', id, {...progress}, at);
  }
}

// Fields interpreted or emitted by this watch, including its legacy inline projections.
const knownKeys: Record<EntityType, Set<string>> = {
  book: keys(
    'bookId title author chapterCount sourceHash sourceUrl catalogPageSize coverCid bodyFormat',
    'legacyBody plainTotalBytes bodyManifestCid catalogCid fingerprint deletionClock kind',
    'instanceId lifecycle sourceDeviceId addedAtMs updatedAtMs createdAt updatedAt deletedAt',
  ),
  folder: keys(
    'folderId name sortOrder updatedAtMs updatedAt deletedAt modifiedBy',
  ),
  note: keys(
    'noteId folderId title linkedBookId linkedBookmarkId linkedChapterOrdinal bodyManifestCid',
    'markdown plainText baseMarkdown baseContentHash contentHash contentSha256 contentBytes',
    'contentCid excerpt attachments tags pinned conflictOfNoteId createdAtMs updatedAtMs',
    'createdAt updatedAt deletedAt modifiedBy',
  ),
  channel: keys(
    'channelId canonicalUrl publicSourceId kind title description siteUrl imageUrl iconUrl url',
    'sourceId sourceDeviceId folder pinned isPinned sortOrder useOriginalContent',
    'continuePlaybackInBackground addedAtMs updatedAtMs createdAt updatedAt deletedAt',
  ),
  bookmark: keys(
    'bookmarkId channelId itemId articleId updatedHlc url title publishedAtMs savedAtMs starred',
    'readLater independent read bodyManifestCid highlights deletedHighlightIds',
  ),
  channel_cursor: keys(
    'channelId readCursorHlc readCursorTimeMs unreadExceptionItemIds extraReadItemIds',
    'itemStamps recentItems privateHistoryHeadCid',
  ),
  book_progress: keys(
    'bookId currentOrdinal currentOffsetBytes currentProgressMicros cursorHlc readMaxOrdinal',
    'readMaxHlc extraRead unreadExceptions readRanges starredOrdinals deletedOrdinals',
    'ordinalStamps',
  ),
};
function keys(...groups: string[]) {
  return new Set(['deleted', 'deletedAtMs', ...groups.flatMap(group => group.split(' '))]);
}

export function overlayUnknown(next: Intent, remote?: Payload, base?: Payload): Intent {
  if (next.payload.deleted === true) return compactTombstone(next);
  const known = knownKeys[next.entityType];
  const extensions = {
    ...(base?.deleted ? {} : base ?? next.payload),
    ...(remote?.deleted ? {} : remote),
  };
  const payload = Object.fromEntries([
    ...Object.entries(next.payload).filter(([key]) => known.has(key)),
    ...Object.entries(extensions).filter(([key]) => !known.has(key))
      .map(([key,value]) => [key, JSON.parse(canonical(value))]),
  ]);
  return {...next, payload};
}

// Tombstones have a smaller wire limit and carry only stable routing fields.
export function compactTombstone(intent: Intent): Intent {
  if (!intent.payload.deleted) return intent;
  const keep: Partial<Record<EntityType,string[]>> = {
    note:['noteId','folderId'],folder:['folderId'],channel:['channelId'],book:['bookId'],
    bookmark:['bookmarkId','channelId','itemId','articleId','updatedHlc'],
  };
  const payload: Payload = {deleted:true,deletedAtMs:parseHlcMs(intent.hlc)};
  for (const key of keep[intent.entityType] ?? []) if (Object.hasOwn(intent.payload,key)) payload[key] = intent.payload[key];
  // Existing bookmark merge reads these registers even for a tombstone.
  if (intent.entityType === 'bookmark') {
    Object.assign(payload,{highlights:[],deletedHighlightIds:[]});
    for (const droppable of ['channelId','itemId','articleId'] as const) {
      if (utf8(canonical(payload)).length <= 496) break;
      delete payload[droppable];
    }
  }
  return {...intent,payload};
}
