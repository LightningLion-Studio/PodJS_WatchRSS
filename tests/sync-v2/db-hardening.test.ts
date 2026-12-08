import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {ProjectionGate} from '../../src/sync-v2/gate';
import {canonical, type Scope} from '../../src/sync-v2/protocol';
import {WatchProjectionStore} from '../../src/sync-v2/store';

const scope: Scope = {
  repoId: '0123456789abcdef0123456789abcdef',
  libraryEpoch: '1',
  contentGeneration: '1',
};
const libraryId = '0123456789abcdef0123456789abcdef';
const key = new Uint8Array(32).fill(7);
const cipher = {
  seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value),
};

function makeProjectionDb(sql: Database) {
  const queries: string[] = [];
  const db = {
    queries,
    query: async (statement: string, params: readonly unknown[] = []) => {
      queries.push(statement);
      const stmt = sql.prepare(statement);
      try {
        return stmt.all(...params as any[]) as Record<string, unknown>[];
      } finally {
        stmt.finalize();
      }
    },
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      sql.transaction(() => {
        for (const {sql: statement, params} of statements) {
          sql.query(statement).run(...(params ?? []) as any[]);
        }
      })();
    },
  };
  return db;
}

test('P2: publicationKeys uses syncv2_changes_by_revision for sparse revision ranges and candidate PK when unbounded', async () => {
  const sql = new Database();
  try {
    const db = makeProjectionDb(sql);
    const gate = new ProjectionGate(true);
    const store = new WatchProjectionStore(db, cipher, gate, scope, libraryId, key);
    await store.initialize();
    const scopeKey = canonical(scope);

    // Seed 200 candidates; only 3 change within revision range (1000, 1005].
    const stmts: {sql: string; params: unknown[]}[] = [];
    for (let i = 0; i < 200; i++) {
      const entityKey = `k${String(i).padStart(4, '0')}`;
      stmts.push({sql: 'INSERT INTO syncv2_candidates VALUES (?,?,?,0,0,0,?)', params: [scopeKey, entityKey, '{}', '1']});
      stmts.push({sql: 'INSERT INTO syncv2_identity_map VALUES (?,?,?,?,?,2)', params: [libraryId, scope.repoId, i % 2 === 0 ? 'note' : 'book', entityKey, entityKey]});
    }
    stmts.push(
      {sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, '1000', 'k0002', '{}']}, // lower bound (excluded)
      {sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, '1001', 'k0010', '{}']},
      {sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, '1002', 'k0010', '{}']}, // duplicate entity_key in range
      {sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, '1003', 'k0051', '{}']}, // wrong kind (book)
      {sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, '1004', 'k0120', '{}']},
      {sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, '1005', 'missing-cand', '{}']}, // not in candidates
      {sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, '1006', 'k0150', '{}']}, // above upper bound
    );
    await db.transaction(stmts);

    // Bounded sparse revision range: paginated, deduplicated, filtered.
    expect(await store.publicationKeys('', 1, ['note'], false, ['1000', '1005'])).toEqual(['k0010']);
    const boundedSql = db.queries.at(-1)!;
    expect(await store.publicationKeys('k0010', 10, ['note'], false, ['1000', '1005'])).toEqual(['k0120']);
    expect(await store.publicationKeys('k0120', 10, ['note'], false, ['1000', '1005'])).toEqual([]);

    const boundedPlan = await db.query('EXPLAIN QUERY PLAN ' + boundedSql, [
      scopeKey, '1000'.padStart(20, '0'), '1005'.padStart(20, '0'), '', libraryId, scope.repoId, 'note', 1,
    ]);
    const boundedDetails = boundedPlan.map(r => String(r.detail));
    expect(boundedDetails.some(d => d.includes('syncv2_changes_by_revision'))).toBe(true);
    expect(boundedDetails.some(d => d.includes('syncv2_identity_by_entity'))).toBe(true);

    // Unbounded revision range: keeps ordered candidate-key pagination with no TEMP B-TREE.
    expect(await store.publicationKeys('', 2, ['note'], false)).toEqual(['k0000', 'k0002']);
    const unboundedSql = db.queries.at(-1)!;
    const unboundedPlan = await db.query('EXPLAIN QUERY PLAN ' + unboundedSql, [
      scopeKey, '', libraryId, scope.repoId, 'note', 2,
    ]);
    const unboundedDetails = unboundedPlan.map(r => String(r.detail));
    expect(unboundedDetails.some(d => d.includes('syncv2_candidates'))).toBe(true);
    expect(unboundedDetails.join('\n')).not.toContain('TEMP B-TREE');
  } finally {
    sql.close();
  }
});

test('publicationKeys switches to candidate PK + syncv2_changes_by_entity with no TEMP B-TREE for dense revision ranges', async () => {
  const sql = new Database();
  try {
    const db = makeProjectionDb(sql);
    const gate = new ProjectionGate(true);
    const store = new WatchProjectionStore(db, cipher, gate, scope, libraryId, key);
    await store.initialize();
    const scopeKey = canonical(scope);

    // Seed 320 candidates all modified in (0, 320] to exceed the sparse threshold (256).
    const stmts: {sql: string; params: unknown[]}[] = [];
    const expectedNotes: string[] = [];
    for (let i = 0; i < 320; i++) {
      const entityKey = `d${String(i).padStart(4, '0')}`;
      const kind = i % 2 === 0 ? 'note' : 'book';
      if (kind === 'note') expectedNotes.push(entityKey);
      stmts.push({sql: 'INSERT INTO syncv2_candidates VALUES (?,?,?,0,0,0,?)', params: [scopeKey, entityKey, '{}', '1']});
      stmts.push({sql: 'INSERT INTO syncv2_identity_map VALUES (?,?,?,?,?,2)', params: [libraryId, scope.repoId, kind, entityKey, entityKey]});
      stmts.push({sql: 'INSERT INTO syncv2_change_log VALUES (?,?,?,?)', params: [scopeKey, String(i + 1), entityKey, '{}']});
    }
    await db.transaction(stmts);

    const collected: string[] = [];
    let after = '';
    let denseSql = '';
    for (;;) {
      const page = await store.publicationKeys(after, 24, ['note'], false, ['0', '320']);
      if (!denseSql) denseSql = db.queries.at(-1)!;
      if (!page.length) break;
      collected.push(...page);
      after = page.at(-1)!;
    }
    expect(collected).toEqual(expectedNotes);

    const plan = await db.query('EXPLAIN QUERY PLAN ' + denseSql, [
      scopeKey, '', '0'.padStart(20, '0'), '320'.padStart(20, '0'), libraryId, scope.repoId, 'note', 24,
    ]);
    const details = plan.map(r => String(r.detail));
    expect(details.some(d => d.includes('syncv2_candidates'))).toBe(true);
    expect(details.some(d => d.includes('syncv2_changes_by_entity'))).toBe(true);
    expect(details.some(d => d.includes('syncv2_identity_by_entity'))).toBe(true);
    expect(details.join('\n')).not.toContain('TEMP B-TREE');
  } finally {
    sql.close();
  }
});

test('P2/P3: WatchProjectionStore.initialize recovers from concurrent duplicate column on syncv2_write_gates', async () => {
  const sql = new Database();
  try {
    sql.exec('CREATE TABLE syncv2_write_gates(scope TEXT PRIMARY KEY, history_restore INTEGER NOT NULL, choice_apply INTEGER NOT NULL)');
    const db = makeProjectionDb(sql);
    const origQuery = db.query.bind(db);
    let raced = false;
    db.query = async (statement: string, params?: readonly unknown[]) => {
      const rows = await origQuery(statement, params);
      if (!raced && statement === 'PRAGMA table_info(syncv2_write_gates)') {
        raced = true;
        sql.exec("ALTER TABLE syncv2_write_gates ADD COLUMN control_revision TEXT NOT NULL DEFAULT '0'");
      }
      return rows;
    };
    const gate = new ProjectionGate(true);
    const store = new WatchProjectionStore(db, cipher, gate, scope, libraryId, key);
    await store.initialize();
    expect(raced).toBe(true);
    const cols = await origQuery('PRAGMA table_info(syncv2_write_gates)');
    expect(cols.some(r => r.name === 'control_revision')).toBe(true);
  } finally {
    sql.close();
  }
});
