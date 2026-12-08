import type {SqlDatabase} from '../core/types';

export const watchBlockCacheRoot = 'watch-cloud-cache/sync3';
export const watchBlockCachePath = /^watch-cloud-cache\/sync3\/[0-9a-f]{64}\/(?:[0-9a-f]{32}-[0-9]+|manifest-[0-9a-f]{64})\.bin$/;

/** Delete indexed files in bounded batches without listing the account directory. */
export async function clearWatchBlockCache(db: Pick<SqlDatabase, 'query' | 'transaction'>,
  remove: (path: string) => Promise<void>, root?: string, check?: () => void) {
  const [table] = await db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='sync3_watch_chunks'");
  if (!table) return;
  for (;;) {
    check?.();
    const rows = await db.query(
      'SELECT root,path FROM sync3_watch_chunks' + (root === undefined ? '' : ' WHERE root=?') + ' ORDER BY path LIMIT 64',
      root === undefined ? [] : [root],
    );
    if (!rows.length) return;
    const paths = rows.map(row => {
      const path = String(row.path);
      if (!watchBlockCachePath.test(path) || path.slice(0, path.lastIndexOf('/')) !== row.root) {
        throw Error('invalid_cache_index');
      }
      return path;
    });
    for (const path of paths) {
      check?.();
      await remove(path);
    }
    await db.transaction([{
      sql: `DELETE FROM sync3_watch_chunks WHERE path IN (${paths.map(() => '?').join(',')})`,
      params: paths,
    }]);
  }
}
