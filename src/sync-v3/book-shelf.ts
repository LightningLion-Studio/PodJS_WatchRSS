import type {SqlDatabase} from '../core/types';
import type {Channel} from '../ui/service';
import {bookIdPrefix} from './book-id';

/** Keep the native route for a registered copy so it remains readable offline. */
export async function mergeBookShelf(db: Pick<SqlDatabase,'query'>, local: Channel[], cloud: Channel[]) {
  const covered = new Set<string>();
  const hidden = new Set<string>();
  const cloudIds = new Set(cloud.map(channel=>channel.id.slice(bookIdPrefix.length)));
  let after = '';
  for (;;) {
    const rows = await db.query(`SELECT book_id,registration_complete,
      COALESCE(json_extract(state_json,'$.sourceUrl'),'') AS source,
      COALESCE(json_extract(state_json,'$.deleted'),0) AS deleted,
      EXISTS(SELECT 1 FROM sync_book_aliases a WHERE a.book_id=sync_books.book_id AND a.item_id IS NOT NULL) AS native
      FROM sync_books WHERE book_id>? ORDER BY book_id LIMIT 64`,[after]);
    if (!rows.length) break;
    for (const row of rows) {
      const id = String(row.book_id);
      const aliases = new Set([String(row.source),...(await db.query(`SELECT DISTINCT channel_url FROM sync_book_aliases
        WHERE book_id=? AND channel_url!='https://watchrss.local/import-content'`,[id])).map(r=>String(r.channel_url))]);
      const hasLocalRoute = !!row.native || local.some(channel=>aliases.has(channel.url));
      if (row.deleted || cloudIds.has(id) && !row.registration_complete) {
        for (const url of aliases) if (url !== 'https://watchrss.local/import-content') hidden.add(url);
      } else if (row.registration_complete && hasLocalRoute) covered.add(id);
    }
    after = String(rows.at(-1)!.book_id);
  }
  return [...local.filter(channel=>!hidden.has(channel.url)), ...cloud.filter(channel=>!covered.has(channel.id.slice(bookIdPrefix.length)))];
}
