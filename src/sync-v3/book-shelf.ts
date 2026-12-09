import type {SqlDatabase} from '../core/types';
import type {Channel} from '../ui/service';
import {bookIdPrefix, syncV3BookSource} from './book-id';
import {idPattern} from './crypto';

const watchrssBookUrlPattern = /^watchrss:\/\/book\/([^/?#]+)/i;
const importedBookChannelPattern = /^https:\/\/watchrss\.local\/import-(?:epub|txt-novel)\//i;

function normalizeBookTitle(value: string): string {
  return value
    .trim()
    .replace(/\.(?:txt|epub)$/i, '')
    .replace(/^[《〈「『【\[(\s]+|[》〉」』】\])\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function extractBookIdFromChannelUrl(url: string): string | undefined {
  const sync3 = syncV3BookSource(url);
  if (sync3) {
    const candidate = sync3.split('/')[0] ?? '';
    if (idPattern.test(candidate)) return candidate;
  }
  const match = watchrssBookUrlPattern.exec(url.trim());
  if (match && idPattern.test(match[1])) return match[1];
  return undefined;
}

function parseBookShelfState(raw: unknown): {source: string; deleted: boolean} {
  if (typeof raw !== 'string' || !raw) return {source: '', deleted: false};
  try {
    const parsed = JSON.parse(raw) as {sourceUrl?: unknown; deleted?: unknown} | null;
    if (!parsed || typeof parsed !== 'object') return {source: '', deleted: false};
    return {
      source: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : '',
      deleted: Boolean(parsed.deleted),
    };
  } catch {
    return {source: '', deleted: false};
  }
}

/** Keep the native route for a registered copy so it remains readable offline,
 * while carrying the Sync v3 book target so Home badges reflect offline state. */
export async function mergeBookShelf(db: Pick<SqlDatabase,'query'>, local: Channel[], cloud: Channel[]) {
  const covered = new Set<string>();
  const hidden = new Set<string>();
  const localUrlToBook = new Map<string, string>();
  const localChannelIdToBook = new Map<string, string>();
  const localUrls = new Set(local.map(channel=>channel.url));
  const cloudIds = new Set(cloud.map(channel=>channel.id.slice(bookIdPrefix.length)));
  let after = '';
  for (;;) {
    const rows = await db.query(`SELECT book_id,registration_complete,state_json,
      EXISTS(SELECT 1 FROM sync_book_aliases a WHERE a.book_id=sync_books.book_id AND a.item_id IS NOT NULL) AS native
      FROM sync_books WHERE book_id>? ORDER BY book_id LIMIT 64`,[after]);
    if (!rows.length) break;
    const ids = rows.map(row=>String(row.book_id));
    const aliasRows = await db.query(`SELECT DISTINCT book_id,channel_url FROM sync_book_aliases
      WHERE book_id IN (${ids.map(()=>'?').join(',')}) AND channel_url!='https://watchrss.local/import-content'`,ids);
    const aliasesByBook = new Map<string, Set<string>>();
    for (const row of aliasRows) {
      const id = String(row.book_id);
      let urls = aliasesByBook.get(id);
      if (!urls) aliasesByBook.set(id, urls = new Set());
      urls.add(String(row.channel_url));
    }
    const nativeCloudBookIds: string[] = [];
    for (const row of rows) {
      const id = String(row.book_id);
      const {source, deleted} = parseBookShelfState(row.state_json);
      const aliases = aliasesByBook.get(id) ?? new Set<string>();
      if (source) aliases.add(source);
      const hasLocalRoute = !!row.native || Array.from(aliases).some(url=>localUrls.has(url));
      if (deleted || cloudIds.has(id) && !row.registration_complete) {
        for (const url of aliases) if (url !== 'https://watchrss.local/import-content') hidden.add(url);
      } else if (row.registration_complete && hasLocalRoute) {
        covered.add(id);
        if (cloudIds.has(id)) {
          let mappedUrl = false;
          for (const url of aliases) {
            if (url !== 'https://watchrss.local/import-content' && localUrls.has(url)) {
              if (!localUrlToBook.has(url)) localUrlToBook.set(url, id);
              mappedUrl = true;
            }
          }
          if (!mappedUrl && row.native) nativeCloudBookIds.push(id);
        }
      }
    }
    if (nativeCloudBookIds.length) {
      const channelRows = await db.query(
        `SELECT DISTINCT ba.book_id, a.channel_id FROM sync_book_aliases ba
         JOIN articles a ON a.id=ba.item_id
         WHERE ba.book_id IN (${nativeCloudBookIds.map(()=>'?').join(',')})`,
        nativeCloudBookIds,
      ).catch(() => [] as Record<string, unknown>[]);
      for (const row of channelRows) {
        const channelId = String(row.channel_id ?? '');
        const bookId = String(row.book_id ?? '');
        if (channelId && bookId && !localChannelIdToBook.has(channelId)) localChannelIdToBook.set(channelId, bookId);
      }
    }
    after = String(rows.at(-1)!.book_id);
  }

  const cloudByExactTitle = new Map<string, string[]>();
  const cloudByNormalizedTitle = new Map<string, string[]>();
  for (const entry of cloud) {
    const id = entry.id.slice(bookIdPrefix.length);
    const exact = entry.title.trim();
    if (exact) {
      const list = cloudByExactTitle.get(exact) ?? [];
      list.push(id);
      cloudByExactTitle.set(exact, list);
    }
    const normalized = normalizeBookTitle(entry.title);
    if (normalized) {
      const list = cloudByNormalizedTitle.get(normalized) ?? [];
      list.push(id);
      cloudByNormalizedTitle.set(normalized, list);
    }
  }

  const keptLocal = local.filter(channel=>!hidden.has(channel.url)).map(channel => {
    if (channel.url === 'https://watchrss.local/import-content') return channel;
    let bookId = localUrlToBook.get(channel.url) ?? localChannelIdToBook.get(channel.id);
    if (!bookId) {
      const urlBookId = extractBookIdFromChannelUrl(channel.url);
      if (urlBookId && cloudIds.has(urlBookId)) bookId = urlBookId;
    }
    if (!bookId && importedBookChannelPattern.test(channel.url)) {
      const exact = cloudByExactTitle.get(channel.title.trim());
      if (exact?.length === 1) bookId = exact[0];
      else {
        const normalized = cloudByNormalizedTitle.get(normalizeBookTitle(channel.title));
        if (normalized?.length === 1) bookId = normalized[0];
      }
    }
    if (bookId && cloudIds.has(bookId)) {
      covered.add(bookId);
      return {...channel, offlineBook: bookIdPrefix + bookId};
    }
    return channel;
  });

  return [...keptLocal, ...cloud.filter(channel=>!covered.has(channel.id.slice(bookIdPrefix.length)))];
}
