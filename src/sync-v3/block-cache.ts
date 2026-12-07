import {createCloudHostPorts, type CloudHostRequest} from '../cloud/host-ports';
import type {CloudGuard} from '../cloud/guard';
import {projectionSql} from '../sync-v2/host';
import {hex, sha256Hex} from '@podjs/framework/crypto';
import {delay} from '@podjs/framework/services';
import type {CloudBlobStore} from '../cloud/cache';
import type {SqlDatabase} from '../core/types';
import type {BlockCache, CacheWriteGuard} from './bluetooth';
import {cidPattern, hexId, utf8} from './crypto';
import {manifestIndex, readHeader} from './wrc3';

type Files = Pick<CloudBlobStore, 'read' | 'writeAtomic'> & {
  remove(path: string): Promise<void>; size?(path: string): Promise<number | undefined>;
  sizes?(directory: string): Promise<ReadonlyMap<string, number>>;
};
const maxCacheBytes = 96 * 1024 * 1024;
const cacheRoot = 'watch-cloud-cache/sync3';
const touchFlushBatchSize = 16;
const touchFlushIntervalMs = 30_000;
let serialized: Promise<unknown> | undefined;
export class WatchBlockCache implements BlockCache {
  private ready?: Promise<void>;
  private readonly root: string;
  private readonly pendingUsed = new Map<string, number>();
  private lastFlushAt = 0;
  constructor(private readonly db: Pick<SqlDatabase, 'query' | 'transaction'>, private readonly files: Files,
    accountScope: string, private readonly budget = maxCacheBytes, private readonly now = Date.now, private readonly removed?: () => void) {
    if (!Number.isSafeInteger(budget) || budget < 0 || budget > maxCacheBytes) throw Error('invalid_cache_budget');
    this.root = cacheRoot + '/' + sha256Hex(utf8(accountScope));
  }
  private initialize() {
    return this.ready ??= this.db.transaction([{sql: `CREATE TABLE IF NOT EXISTS sync3_watch_chunks (
      path TEXT PRIMARY KEY, root TEXT NOT NULL, bytes INTEGER NOT NULL, used INTEGER NOT NULL)`},
    {sql: 'CREATE INDEX IF NOT EXISTS sync3_watch_chunks_lru ON sync3_watch_chunks(root,used)'}]).catch(error => {
      this.ready = undefined;
      throw error;
    });
  }
  private path(blob: string, index: number) {
    if (!hexId.test(blob) || !Number.isInteger(index) || index < 0 || index >= 4096) throw Error('invalid_block_key');
    return this.root + '/' + blob + '-' + index + '.bin';
  }
  private async lock<T>(work: () => Promise<T>) {
    const task = (serialized?.catch(() => {}) ?? Promise.resolve()).then(work);
    serialized = task;
    try { return await task; } finally { if (serialized === task) serialized = undefined; }
  }
  private async flushUsedLocked(now: number) {
    if (!this.pendingUsed.size) return;
    const entries = [...this.pendingUsed.entries()];
    this.pendingUsed.clear();
    this.lastFlushAt = now;
    await this.db.transaction(entries.map(([path, used]) => ({
      sql: 'UPDATE sync3_watch_chunks SET used=? WHERE path=?',
      params: [used, path],
    })));
  }
  async flushUsed() {
    return this.lock(async () => {
      await this.initialize();
      await this.flushUsedLocked(this.now());
    });
  }
  private manifestPath(cid: string) {
    if (!cidPattern.test(cid)) throw Error('invalid_block_key');
    return this.root + '/manifest-' + cid + '.bin';
  }
  readonly manifests = {
    has: (cid: string) => this.hasPath(this.manifestPath(cid)),
    get: (cid: string) => this.getPath(this.manifestPath(cid)),
    put: (cid: string, wire: Uint8Array, background?: CacheWriteGuard) => this.putPath(this.manifestPath(cid), wire, background),
  };
  async has(blob: string, index: number) {
    return this.hasPath(this.path(blob, index));
  }
  private async hasPath(path: string) {
    await this.initialize();
    const [row] = await this.db.query('SELECT bytes FROM sync3_watch_chunks WHERE path=?', [path]);
    return !!row && (!this.files.size || await this.files.size(path) === row.bytes);
  }
  async hasAll(blob: string, range: [number, number]) {
    return (await this.presentIndices(blob, range, true)).size === range[1] - range[0] + 1;
  }
  async hasMany(blob: string, range: [number, number]) {
    return this.presentIndices(blob, range, false);
  }
  private async presentIndices(blob: string, range: [number, number], requireAll: boolean): Promise<Set<number>> {
    if (!hexId.test(blob) || !Array.isArray(range) || range.length !== 2 ||
        !range.every(Number.isInteger) || range[0] < 0 || range[1] < range[0] || range[1] >= 4096) {
      throw Error('invalid_block_key');
    }
    await this.initialize();
    const prefix = this.root + '/' + blob + '-';
    const rows = [];
    let after = prefix;
    for (;;) {
      const page = await this.db.query(
        'SELECT path,bytes FROM sync3_watch_chunks WHERE root=? AND path LIKE ? AND path>? ORDER BY path LIMIT 512',
        [this.root, prefix + '%', after],
      );
      rows.push(...page);
      if (page.length < 512) break;
      after = String(page[page.length - 1].path);
    }
    const present = new Set<number>();
    if (requireAll && rows.length < range[1] - range[0] + 1) return present;
    const sizes = rows.length >= 16 ? await this.files.sizes?.(this.root).catch(() => undefined) : undefined;
    for (const row of rows) {
      const path = String(row.path);
      if (!path.startsWith(prefix) || !path.endsWith('.bin')) continue;
      const rawIndex = path.slice(prefix.length, -4);
      if (!/^(0|[1-9][0-9]*)$/.test(rawIndex)) continue;
      const index = Number(rawIndex);
      if (index < range[0] || index > range[1]) continue;
      const size = sizes ? sizes.get(path) : this.files.size ? await this.files.size(path) : row.bytes;
      if (size === row.bytes) present.add(index);
    }
    return present;
  }
  async get(blob: string, index: number) {
    return this.getPath(this.path(blob, index));
  }
  private async getPath(path: string) {
    return this.lock(async () => {
      await this.initialize();
      const [row] = await this.db.query('SELECT bytes FROM sync3_watch_chunks WHERE path=?', [path]);
      if (!row) return undefined;
      const bytes = await this.files.read(path);
      if (bytes?.length !== row.bytes) {
        await this.removePath(path);
        return undefined;
      }
      const now = this.now();
      if (!this.lastFlushAt) this.lastFlushAt = now;
      this.pendingUsed.set(path, now);
      if (this.pendingUsed.size >= touchFlushBatchSize || now - this.lastFlushAt >= touchFlushIntervalMs) {
        await this.flushUsedLocked(now);
      }
      return bytes;
    });
  }
  async put(blob: string, index: number, wire: Uint8Array, background?: CacheWriteGuard) {
    const header = readHeader(wire);
    if (header.index !== index || header.index === manifestIndex || hex(header.id) !== blob) throw Error('invalid_block_key');
    return this.putPath(this.path(blob, index), wire, background);
  }
  private async putPath(path: string, wire: Uint8Array, background?: CacheWriteGuard) {
    if (wire.length > this.budget) throw Error('cache_storage_full');
    await this.lock(async () => {
      await this.initialize();
      const [total] = await this.db.query('SELECT COALESCE(SUM(bytes),0) AS bytes FROM sync3_watch_chunks WHERE path<>?',
        [path]);
      background?.();
      let used = Number(total.bytes);
      if (background && !background.canEvict && used + wire.length > this.budget) throw Error('cache_storage_full');
      if (used + wire.length > this.budget) {
        await this.flushUsedLocked(this.now());
      }
      while (used + wire.length > this.budget) {
        let oldest: Record<string, unknown> | undefined;
        for (let offset = 0; !oldest; offset += 32) {
          const rows = await this.db.query('SELECT path,bytes FROM sync3_watch_chunks WHERE path<>? ORDER BY used,path LIMIT 32 OFFSET ?',
            [path, offset]);
          oldest = rows.find(row => !background?.canEvict || background.canEvict(String(row.path)));
          if (rows.length < 32) break;
        }
        background?.();
        if (!oldest) throw Error('cache_storage_full');
        if (!/^watch-cloud-cache\/sync3\/[0-9a-f]{64}\/(?:[0-9a-f]{32}-[0-9]+|manifest-[0-9a-f]{64})\.bin$/.test(String(oldest.path))) throw Error('invalid_cache_index');
        await this.removePath(String(oldest.path));
        used -= Number(oldest.bytes);
      }
      this.pendingUsed.delete(path);
      // Persist the index before publication. A power cut can leave a missing
      // file, which get() removes. It cannot leave an untracked large file.
      await this.db.transaction([{sql: 'INSERT OR REPLACE INTO sync3_watch_chunks(path,root,bytes,used) VALUES (?,?,?,?)',
        params: [path, this.root, wire.length, this.now()]}]);
      try { await this.files.writeAtomic(path, wire); }
      catch (error) { await this.removePath(path); throw error; }
    });
  }
  private async removePath(path: string) {
    this.pendingUsed.delete(path);
    await this.files.remove(path);
    await this.db.transaction([{sql: 'DELETE FROM sync3_watch_chunks WHERE path=?', params: [path]}]);
    this.removed?.();
  }
  async remove(blob: string, index: number) {
    await this.initialize();
    return this.lock(() => this.removePath(this.path(blob, index)));
  }
}

export function createWatchBlockCache(host: CloudHostRequest, guard: CloudGuard, scope: string,
  check: () => Promise<unknown>, removed?: () => void) {
  const {files} = createCloudHostPorts(host, guard);
  return new WatchBlockCache(projectionSql(host), {
    read: async path => { await check(); return files.read(path); },
    writeAtomic: async (path, bytes) => { await check(); await files.writeAtomic(path, bytes); },
    remove: async path => { await host('file.delete', {path}); },
    sizes: async path => {
      await check();
      const {entries} = await host<{entries: {path: string; file: boolean; size: number}[]}>('file.list', {path});
      return new Map(entries.filter(entry => entry.file).map(entry => [entry.path, entry.size]));
    },
    size: async path => {
      await check();
      const stat = await host<{exists: boolean; file: boolean; size: number}>('file.stat', {path});
      return stat.exists && stat.file ? stat.size : undefined;
    },
  }, scope, undefined, undefined, removed);
}

export function watchCacheInvalidation(invalidate: () => void) {
  let pending: ReturnType<typeof delay> | undefined;
  let closed = false;
  return {
    schedule() {
      if (closed || pending) return;
      const timer = pending = delay(300);
      void timer.result.then(() => {
        if (pending !== timer) return;
        pending = undefined;
        invalidate();
      }, () => {
        if (pending === timer) pending = undefined;
      }).catch(() => {});
    },
    close() {
      closed = true;
      const timer = pending;
      pending = undefined;
      timer?.cancel();
    },
  };
}
