import type {SqlDatabase} from '../core/types';
import type {Channel} from '../ui/service';
import {bookIdPrefix} from './book-id';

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

/** Keep the native route for a registered copy so it remains readable offline. */
export async function mergeBookShelf(db: Pick<SqlDatabase,'query'>, local: Channel[], cloud: Channel[]) {
  const covered = new Set<string>();
  const hidden = new Set<string>();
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
    for (const row of rows) {
      const id = String(row.book_id);
      const {source, deleted} = parseBookShelfState(row.state_json);
      const aliases = aliasesByBook.get(id) ?? new Set<string>();
      if (source) aliases.add(source);
      const hasLocalRoute = !!row.native || Array.from(aliases).some(url=>localUrls.has(url));
      if (deleted || cloudIds.has(id) && !row.registration_complete) {
        for (const url of aliases) if (url !== 'https://watchrss.local/import-content') hidden.add(url);
      } else if (row.registration_complete && hasLocalRoute) covered.add(id);
    }
    after = String(rows.at(-1)!.book_id);
  }
  return [...local.filter(channel=>!hidden.has(channel.url)), ...cloud.filter(channel=>!covered.has(channel.id.slice(bookIdPrefix.length)))];
}
