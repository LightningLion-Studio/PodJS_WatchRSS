import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {canonical, type EntityType} from '../../src/sync-v3/crypto';
import type {Intent, Projection, PullQuarantineRecord} from '../../src/sync-v3/engine';
import {watchHlc} from '../../src/sync-v3/business-model';
import {WatchSyncV3Store} from '../../src/sync-v3/store';

function makeProjection(
  entityType: EntityType,
  entityId: string,
  opts: {revision: string; lastSeq: string; hlc: string; deleted: boolean},
  payload: Record<string, unknown>,
): Projection {
  return {
    envelope: {
      opId: `op-${entityType}-${entityId}-${opts.lastSeq}`,
      entityType,
      entityId,
      keyVersion: 1,
      salt: 'salt',
      nonce: 'nonce',
      ciphertext: 'ct',
      ...opts,
    },
    payload,
  };
}

const cipher = {
  seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value),
};

function makeDb(sql: Database, hooks?: {
  onQuery?: (statement: string, rows: Record<string, unknown>[]) => Promise<void> | void;
  onTransaction?: (statements: {sql: string; params?: readonly unknown[]}[]) => Promise<void> | void;
}) {
  return {
    query: async (statement: string, params: readonly unknown[] = []) => {
      const rows = sql.query(statement).all(...params as any[]) as Record<string, unknown>[];
      await hooks?.onQuery?.(statement, rows);
      return rows;
    },
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      await hooks?.onTransaction?.(statements);
      sql.transaction(() => statements.forEach(({sql: statement, params}) => sql.query(statement).run(...(params ?? []) as any[])))();
    },
  };
}

test('P1: setServerClockOffsetMs preserves last_hlc and observeHlc never regresses or clobbers offset_ms', async () => {
  const sql = new Database();
  try {
    const baseDb = makeDb(sql);
    const store = new WatchSyncV3Store(baseDb, 'hlc-atomic', cipher, async () => new Uint8Array());
    const now = 1_735_689_600_000;

    // Seed an HLC first, then update clock offset: last_hlc must remain intact.
    const first = await store.nextHlc('watch01', now);
    await store.setServerClockOffsetMs(3500);
    expect(await store.getHlcState()).toEqual({lastHlc: first, serverClockOffsetMs: 3500});

    // Simulate a race where observeHlc reads a stale HLC, another writer advances
    // last_hlc + offset_ms, and then observeHlc commits its older remote HLC.
    let raced = false;
    const racingDb = makeDb(sql, {
      onQuery: async (statement) => {
        if (!raced && statement.includes('FROM sync3_watch_hlc')) {
          raced = true;
          // Advance last_hlc further ahead and change offset_ms concurrently.
          await store.observeHlc(watchHlc(now + 20_000, 'phone02', 9), now);
          await store.setServerClockOffsetMs(7000);
        }
      },
    });
    const racingStore = new WatchSyncV3Store(racingDb, 'hlc-atomic', cipher, async () => new Uint8Array());
    const observed = await racingStore.observeHlc(watchHlc(now + 10_000, 'phone01', 1), now);
    expect(observed).toBe(true);
    expect(raced).toBe(true);

    const state = await store.getHlcState();
    expect(state?.lastHlc).toBe(watchHlc(now + 20_000, 'watch01', 9));
    expect(state?.serverClockOffsetMs).toBe(7000);
  } finally {
    sql.close();
  }
});

test('P1: concurrent nextHlc calls in the same millisecond produce unique strictly increasing HLCs without regression', async () => {
  const sql = new Database();
  try {
    const db = makeDb(sql);
    const storeA = new WatchSyncV3Store(db, 'hlc-race', cipher, async () => new Uint8Array());
    const storeB = new WatchSyncV3Store(db, 'hlc-race', cipher, async () => new Uint8Array());
    await storeA.initialize();
    await storeB.initialize();
    const now = 1_735_689_600_000;

    // Fire 24 concurrent nextHlc calls across two store instances at the exact same timestamp,
    // plus a concurrent setServerClockOffsetMs.
    const results = await Promise.all([
      ...Array.from({length: 12}, () => storeA.nextHlc('watch01', now)),
      ...Array.from({length: 12}, () => storeB.nextHlc('watch01', now)),
    ]);

    expect(new Set(results).size).toBe(24);
    const sorted = [...results].sort();
    expect(sorted[0]).toBe(watchHlc(now, 'watch01', 0));
    expect(sorted[23]).toBe(watchHlc(now, 'watch01', 23));

    const finalState = await storeA.getHlcState();
    expect(finalState?.lastHlc).toBe(sorted[23]);

    // Explicitly interleave a concurrent observeHlc between nextHlc's read and write:
    // nextHlc must retry via CAS and advance past the observed HLC.
    let injected = false;
    const interleaveDb = makeDb(sql, {
      onQuery: async (statement) => {
        if (!injected && statement.includes('FROM sync3_watch_hlc')) {
          injected = true;
          await storeA.observeHlc(watchHlc(now + 5000, 'phone01', 4), now);
        }
      },
    });
    const interleaveStore = new WatchSyncV3Store(interleaveDb, 'hlc-race', cipher, async () => new Uint8Array());
    const afterRace = await interleaveStore.nextHlc('watch01', now);
    expect(injected).toBe(true);
    expect(afterRace).toBe(watchHlc(now + 5000, 'watch01', 5));
    expect((await storeA.getHlcState())?.lastHlc).toBe(afterRace);
  } finally {
    sql.close();
  }
});

test('P2-1 & P2-2: quarantined(), quarantinedIntents(), and replace(preserveLocal) paginate reads and batch writes', async () => {
  const sql = new Database();
  try {
    let maxRowsPerQuery = 0;
    let maxPreserveInsertsPerTx = 0;
    const db = makeDb(sql, {
      onQuery: (statement, rows) => {
        if (statement.includes('FROM sync3_watch_quarantine')
          || statement.includes('FROM sync3_watch_outbox_quarantine')
          || statement.includes('FROM sync3_watch_entities e0')) {
          maxRowsPerQuery = Math.max(maxRowsPerQuery, rows.length);
          expect(rows.length).toBeLessThanOrEqual(8);
        }
      },
      onTransaction: (statements) => {
        const outboxInserts = statements.filter(s => s.sql.includes('INSERT OR IGNORE INTO sync3_watch_outbox')).length;
        maxPreserveInsertsPerTx = Math.max(maxPreserveInsertsPerTx, outboxInserts);
        expect(outboxInserts).toBeLessThanOrEqual(4);
      },
    });
    const store = new WatchSyncV3Store(db, 'paginate', cipher, async () => new Uint8Array());
    await store.initialize();

    // 1. Seed 15 pull quarantine records with tied updatedAt values to verify (updated_at, kind, id) pagination.
    const pullRecords: PullQuarantineRecord[] = Array.from({length: 15}, (_, i) => ({
      entityType: i % 2 === 0 ? 'note' : 'book',
      entityId: `q-${String(i).padStart(2, '0')}`,
      revision: String(i + 1),
      reason: 'decrypt_failed',
      updatedAt: 1000 + Math.floor(i / 5),
    }));
    await store.quarantine(pullRecords);
    const readBackPull = await store.quarantined();
    expect(readBackPull.length).toBe(15);
    const expectedOrder = [...pullRecords].sort((a, b) =>
      a.updatedAt - b.updatedAt || a.entityType.localeCompare(b.entityType) || a.entityId.localeCompare(b.entityId));
    expect(readBackPull.map(r => `${r.updatedAt}:${r.entityType}:${r.entityId}`))
      .toEqual(expectedOrder.map(r => `${r.updatedAt}:${r.entityType}:${r.entityId}`));

    // 2. Seed 12 quarantined outbox intents and verify paginated readback.
    for (let i = 0; i < 12; i++) {
      const intent: Intent = {
        entityType: i % 2 === 0 ? 'note' : 'bookmark',
        entityId: `oi-${String(i).padStart(2, '0')}`,
        expectedVersion: '0',
        hlc: watchHlc(2000 + i, 'watch01'),
        payload: {title: `item-${i}`, deleted: false},
      };
      await store.queue(intent);
      expect(await store.quarantineIntent(intent, 'payload_too_large', 3000 + Math.floor(i / 4), '1.0.0')).toBe(true);
    }
    const readBackIntents = await store.quarantinedIntents();
    expect(readBackIntents.length).toBe(12);
    for (let i = 1; i < readBackIntents.length; i++) {
      const prev = readBackIntents[i - 1]!;
      const cur = readBackIntents[i]!;
      const cmp = prev.updatedAt - cur.updatedAt || prev.entityType.localeCompare(cur.entityType) || prev.entityId.localeCompare(cur.entityId);
      expect(cmp).toBeLessThan(0);
    }

    // 3. Seed 14 local-only entities in stage=0, stage 2 remote entities in stage=1, and run replace(preserveLocal: true).
    const localRows: Projection[] = Array.from({length: 14}, (_, i) => makeProjection(
      i % 2 === 0 ? 'note' : 'folder',
      `local-${String(i).padStart(2, '0')}`,
      {revision: '1', lastSeq: String(i + 1), hlc: watchHlc(4000 + i, 'watch01'), deleted: false},
      {id: `local-${i}`, body: 'x'.repeat(256), deleted: false},
    ));
    await store.apply('lib-1', '14', localRows);

    const stagedRows: Projection[] = [makeProjection(
      'note',
      'remote-01',
      {revision: '1', lastSeq: '1', hlc: watchHlc(5000, 'phone01'), deleted: false},
      {id: 'remote-01', body: 'from-server', deleted: false},
    )];
    await store.stage('lib-1', '1', stagedRows, true);
    await store.replace('lib-1', '1', {preserveLocal: true});

    expect(maxRowsPerQuery).toBe(4);
    expect(maxPreserveInsertsPerTx).toBe(4);
    // All 14 local-only entities must now be preserved as intents in outbox and retained in stage=0.
    for (const row of localRows) {
      expect(await store.hasIntent(row.envelope.entityType, row.envelope.entityId)).toBe(true);
      expect(await store.project(row.envelope.entityType, row.envelope.entityId)).toBeDefined();
    }
    expect(await store.project('note', 'remote-01')).toBeDefined();
    expect(await store.cursor()).toEqual({libraryId: 'lib-1', after: '1'});
  } finally {
    sql.close();
  }
});

test('P2-5: cascade delete uses partial owner index and PK lookups and removes orphaned children', async () => {
  const sql = new Database();
  try {
    const db = makeDb(sql);
    const store = new WatchSyncV3Store(db, 'cascade-idx', cipher, async () => new Uint8Array());
    await store.initialize();

    const explainStmt = sql.prepare(
      `EXPLAIN QUERY PLAN DELETE FROM sync3_watch_entities AS child WHERE child.scope=? AND child.stage=? AND child.owner IS NOT NULL AND (` +
      `(child.kind='book_progress' AND EXISTS (SELECT 1 FROM sync3_watch_entities AS parent WHERE parent.scope=child.scope AND parent.stage=child.stage AND parent.kind='book' AND parent.id=child.owner AND parent.deleted=1))` +
      ` OR ` +
      `(child.kind='channel_cursor' AND EXISTS (SELECT 1 FROM sync3_watch_entities AS parent WHERE parent.scope=child.scope AND parent.stage=child.stage AND parent.kind='channel' AND parent.id=child.owner AND parent.deleted=1)))`,
    );
    const plan = explainStmt.all('cascade-idx', 0) as {detail: string}[];
    explainStmt.finalize();
    const details = plan.map(r => r.detail);
    expect(details.some(d => d.includes('sync3_watch_entities_owner'))).toBe(true);
    expect(details.filter(d => d.includes('scope=? AND stage=? AND kind=? AND id=?')).length).toBe(2);

    // Seed two books + progress and two channels + cursors, then delete one of each.
    await store.apply('lib-1', '4', [
      makeProjection('book', 'b1', {revision: '1', lastSeq: '1', hlc: watchHlc(1000, 'p'), deleted: false}, {deleted: false}),
      makeProjection('book_progress', 'b1', {revision: '1', lastSeq: '2', hlc: watchHlc(1001, 'p'), deleted: false}, {deleted: false}),
      makeProjection('book', 'b2', {revision: '1', lastSeq: '3', hlc: watchHlc(1002, 'p'), deleted: false}, {deleted: false}),
      makeProjection('book_progress', 'b2', {revision: '1', lastSeq: '4', hlc: watchHlc(1003, 'p'), deleted: false}, {deleted: false}),
      makeProjection('channel', 'c1', {revision: '1', lastSeq: '5', hlc: watchHlc(1004, 'p'), deleted: false}, {deleted: false}),
      makeProjection('channel_cursor', 'c1', {revision: '1', lastSeq: '6', hlc: watchHlc(1005, 'p'), deleted: false}, {deleted: false}),
    ]);
    await store.apply('lib-1', '6', [
      makeProjection('book', 'b1', {revision: '2', lastSeq: '7', hlc: watchHlc(2000, 'p'), deleted: true}, {deleted: true}),
      makeProjection('channel', 'c1', {revision: '2', lastSeq: '8', hlc: watchHlc(2001, 'p'), deleted: true}, {deleted: true}),
    ]);

    expect(await store.project('book_progress', 'b1')).toBeUndefined();
    expect(await store.project('channel_cursor', 'c1')).toBeUndefined();
    expect(await store.project('book_progress', 'b2')).toBeDefined();
  } finally {
    sql.close();
  }
});

test('P2/P3: WatchSyncV3Store.initialize recovers from concurrent duplicate column ALTER TABLE', async () => {
  const sql = new Database();
  try {
    // Pre-create legacy sync3_watch_outbox and sync3_watch_outbox_quarantine without newer columns.
    sql.exec(`
      CREATE TABLE sync3_watch_outbox (scope TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,op TEXT,legacy_blocked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,kind,id));
      CREATE TABLE sync3_watch_outbox_quarantine (scope TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,reason TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(scope,kind,id));
    `);

    let racedOutbox = false;
    let racedQuarantine = false;
    const db = makeDb(sql, {
      onQuery: (statement) => {
        if (!racedOutbox && statement === 'PRAGMA table_info(sync3_watch_outbox)') {
          racedOutbox = true;
          sql.exec('ALTER TABLE sync3_watch_outbox ADD COLUMN shelve_attempts INTEGER NOT NULL DEFAULT 0');
        }
        if (!racedQuarantine && statement === 'PRAGMA table_info(sync3_watch_outbox_quarantine)') {
          racedQuarantine = true;
          sql.exec('ALTER TABLE sync3_watch_outbox_quarantine ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1');
        }
      },
    });
    const store = new WatchSyncV3Store(db, 'dup-col', cipher, async () => new Uint8Array());
    await store.initialize();

    expect(racedOutbox).toBe(true);
    expect(racedQuarantine).toBe(true);
    const qCols = new Set((sql.query('PRAGMA table_info(sync3_watch_outbox_quarantine)').all() as {name: string}[]).map(r => r.name));
    expect(qCols.has('attempts')).toBe(true);
    expect(qCols.has('next_retry_at')).toBe(true);
    expect(qCols.has('app_version')).toBe(true);
  } finally {
    sql.close();
  }
});
