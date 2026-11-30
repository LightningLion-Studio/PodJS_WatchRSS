import type {Kind} from '../sync-v2/protocol';
import {cidPattern, idPattern, naturalId, type Context, type EntityType} from './crypto';
import type {Intent, Payload} from './engine';
import {compressReadState, type BookProgress} from './merge';

export type V2MetadataRow = {kind: Kind; id: string; value: Payload; deleted: boolean;
  legacy?: {carrierId: string; sourceHash: string; packageBytes: number}};
type Reading = {chapterIndex: number; isRead: boolean; readingProgressMicros: number;
  readingPositionBytes: number; readingPositionChangedAt: number; favoriteSaved?: boolean; favoriteChangedAt?: number};

export function watchHlc(at: number, device: string) {
  return String(Math.max(0, Math.min(9_999_999_999_999, Math.trunc(at)))).padStart(13, '0') + '-0000-' + device;
}

function bookProgress(bookId: string, chapterCount: number, deletions: number[], deletedAt: number,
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
    if (row.isRead && row.chapterIndex <= sparse.readMaxOrdinal) floorTime = Math.max(floorTime, row.readingPositionChangedAt);
  }
  for (const id of sparse.extraRead) stamp(id, 'read', byIndex.get(id)?.readingPositionChangedAt ?? 0, 1);
  for (const id of sparse.unreadExceptions) stamp(id, 'read', byIndex.get(id)?.readingPositionChangedAt ?? 0, 0);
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

export async function* v2MetadataIntents(ctx: Context, firstKeyVersion: number, device: string,
  rows: AsyncIterable<V2MetadataRow>): AsyncGenerator<Intent> {
  const books = new Map<string, {count: number; deleted: number[]; deletionClock: number}>();
  const reading = new Map<string, Reading[]>();
  const hlc = (at: number) => watchHlc(at, device);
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
        if (!legacy || !cidPattern.test(legacy.sourceHash)) throw Error('client_migration_carrier_missing');
        const {sourceHash, ...legacyBody} = legacy;
        books.set(id, {count: Number(value.chapterCount), deleted: deletedChapters as number[],
          deletionClock: Number(value.deletionClock)});
        yield {...make('book', id, {...fields, sourceHash, legacyBody, bodyFormat: 'watchrss-book-jsonl.v1',
          bodyManifestCid: null, catalogCid: null}, at), legacyCarrierIds: [legacy.carrierId]};
        break;
      }
      case 'book-reading': {
        if (!deleted) {
          const bookId = String(value.bookId), entries = reading.get(bookId) ?? [];
          entries.push(value as unknown as Reading);
          reading.set(bookId, entries);
        }
        break;
      }
      case 'source': {
        const channelId = await naturalId(ctx, firstKeyVersion, 'channel', String(value.url));
        yield make('channel', channelId, {...metadata, channelId}, at);
        break;
      }
      case 'article':
      case 'rss-state': {
        // Keep interaction registers even when a public item is not cached
        // locally. The v2 row contains its stable URL or source/item hashes.
        if (value.bookIndexRetired === true || value.rssIndexRetired === true) break;
        const key = kind === 'rss-state' ? String(value.sourceId) + '\n' + String(value.articleIdHash) : String(value.url || id);
        const bookmarkId = await naturalId(ctx, firstKeyVersion, 'bookmark', key);
        yield make('bookmark', bookmarkId, {...metadata, bookmarkId, updatedHlc: hlc(at), highlights: [], deletedHighlightIds: []}, at);
        break;
      }
      case 'note':
        yield make('note', id, {...metadata, noteId:id, contentSha256:value.contentHash ?? ''}, at);
        break;
      case 'folder':
        yield make('folder', id, {...metadata, folderId:id}, at);
        break;
      case 'asset':
        if (!deleted) throw Error('client_migration_attachment_unsupported');
        break;
    }
  }
  for (const [id, book] of books) {
    const rows = reading.get(id) ?? [];
    const progress = bookProgress(id, book.count, book.deleted, book.deletionClock, rows, hlc);
    const at = rows.reduce((clock, row) => Math.max(clock, row.readingPositionChangedAt, row.favoriteChangedAt ?? 0), book.deletionClock);
    yield make('book_progress', id, {...progress}, at);
  }
}
