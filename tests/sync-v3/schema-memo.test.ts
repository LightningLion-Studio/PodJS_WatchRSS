import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {cloudRunHost} from '../../src/cloud/execution';
import type {CloudHostRequest} from '../../src/cloud/host-ports';
import {createCloudStateStore} from '../../src/cloud/state-sql';
import {repairEncodedRssBodies} from '../../src/core/encoded-body-repair';
import {initializeSchema} from '../../src/core/schema';
import {initializeMemoSchema} from '../../src/notes/schema';
import {projectionSql} from '../../src/sync-v2/host';
import {WatchBlockCache} from '../../src/sync-v3/block-cache';
import {canonical} from '../../src/sync-v3/crypto';
import {WatchSyncV3Store} from '../../src/sync-v3/store';

const ddlPattern = /\b(CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?(?:TABLE|UNIQUE\s+INDEX|INDEX)|ALTER\s+TABLE)\b/i;

const noopCipher = {
  seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value),
};

const noopFiles = {
  read: async () => undefined,
  writeAtomic: async () => {},
  remove: async () => {},
};

function makeTrackedDb(sql: Database, options?: {failFirstTransaction?: boolean}) {
  const executedSql: string[] = [];
  let remainingFailures = options?.failFirstTransaction ? 1 : 0;
  const db = {
    query: async (statement: string, params: readonly unknown[] = []) =>
      sql.query(statement).all(...(params as any[])) as Record<string, unknown>[],
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      if (remainingFailures > 0) {
        remainingFailures--;
        throw Error('SQLITE_BUSY');
      }
      for (const s of statements) executedSql.push(s.sql);
      sql.transaction(() =>
        statements.forEach(({sql: statement, params}) => sql.query(statement).run(...((params ?? []) as any[]))),
      )();
    },
  };
  return {
    db,
    ddlStatements: () => executedSql.filter(s => ddlPattern.test(s)),
    resetLog: () => { executedSql.length = 0; },
  };
}

function makeTrackedHost(sql: Database) {
  const executedSql: string[] = [];
  const host: CloudHostRequest = async <T>(method: string, args: Record<string, unknown>): Promise<T> => {
    if (method === 'sql.query') {
      return sql.query(String(args.sql)).all(...((args.params as any[]) ?? [])) as T;
    }
    if (method === 'sql.transaction') {
      const statements = args.statements as {sql: string; params?: readonly unknown[]}[];
      for (const s of statements) executedSql.push(s.sql);
      sql.transaction(() =>
        statements.forEach(({sql: statement, params}) => sql.query(statement).run(...((params ?? []) as any[]))),
      )();
      return undefined as T;
    }
    throw Error(`unexpected host method: ${method}`);
  };
  return {
    host,
    ddlStatements: () => executedSql.filter(s => ddlPattern.test(s)),
    resetLog: () => { executedSql.length = 0; },
  };
}

test('WatchBlockCache memoizes DDL per db instance and skips DDL on second instance', async () => {
  const sql = new Database(':memory:');
  try {
    const tracked = makeTrackedDb(sql);
    const cache1 = new WatchBlockCache(tracked.db, noopFiles, 'scope-a');
    expect(await cache1.has('a'.repeat(32), 0)).toBe(false);
    expect(tracked.ddlStatements().length).toBe(2);

    tracked.resetLog();
    const cache2 = new WatchBlockCache(tracked.db, noopFiles, 'scope-a');
    expect(await cache2.has('a'.repeat(32), 0)).toBe(false);
    expect(tracked.ddlStatements()).toEqual([]);

    // Fresh DB wrapper on already-initialized SQLite (cold start) also skips DDL via sqlite_master check.
    const coldStart = makeTrackedDb(sql);
    const cache3 = new WatchBlockCache(coldStart.db, noopFiles, 'scope-a');
    expect(await cache3.has('a'.repeat(32), 0)).toBe(false);
    expect(coldStart.ddlStatements()).toEqual([]);
  } finally {
    sql.close();
  }
});

test('WatchSyncV3Store memoizes DDL per db instance and skips DDL on second instance', async () => {
  const sql = new Database(':memory:');
  try {
    const tracked = makeTrackedDb(sql);
    const store1 = new WatchSyncV3Store(tracked.db, 'scope-a', noopCipher, async () => new Uint8Array());
    expect(await store1.cursor()).toBeUndefined();
    expect(tracked.ddlStatements().length).toBeGreaterThan(0);

    tracked.resetLog();
    const store2 = new WatchSyncV3Store(tracked.db, 'scope-a', noopCipher, async () => new Uint8Array());
    expect(await store2.cursor()).toBeUndefined();
    expect(tracked.ddlStatements()).toEqual([]);

    // Fresh DB wrapper on already-initialized SQLite (cold start) also skips DDL via sqlite_master check.
    const coldStart = makeTrackedDb(sql);
    const store3 = new WatchSyncV3Store(coldStart.db, 'scope-a', noopCipher, async () => new Uint8Array());
    expect(await store3.cursor()).toBeUndefined();
    expect(coldStart.ddlStatements()).toEqual([]);
  } finally {
    sql.close();
  }
});

test('Distinct projectionSql and cloudRunHost wrappers over the same host share DDL memoization', async () => {
  const sql = new Database(':memory:');
  try {
    const tracked = makeTrackedHost(sql);
    const syncHost = cloudRunHost(tracked.host, () => {});
    const readerHost = cloudRunHost(tracked.host, () => {});

    const store1 = new WatchSyncV3Store(projectionSql(syncHost), 'scope-a', noopCipher, async () => new Uint8Array());
    expect(await store1.cursor()).toBeUndefined();
    expect(tracked.ddlStatements().length).toBeGreaterThan(0);

    tracked.resetLog();
    const store2 = new WatchSyncV3Store(projectionSql(readerHost), 'scope-a', noopCipher, async () => new Uint8Array());
    expect(await store2.cursor()).toBeUndefined();
    expect(tracked.ddlStatements()).toEqual([]);

    const cache1 = new WatchBlockCache(projectionSql(syncHost), noopFiles, 'scope-a');
    expect(await cache1.has('b'.repeat(32), 0)).toBe(false);
    expect(tracked.ddlStatements().length).toBe(2);

    tracked.resetLog();
    const cache2 = new WatchBlockCache(projectionSql(readerHost), noopFiles, 'scope-a');
    expect(await cache2.has('b'.repeat(32), 0)).toBe(false);
    expect(tracked.ddlStatements()).toEqual([]);
  } finally {
    sql.close();
  }
});

test('Failed DDL initialization is evicted from WeakMap so subsequent attempts retry cleanly', async () => {
  const sql = new Database(':memory:');
  try {
    const tracked = makeTrackedDb(sql, {failFirstTransaction: true});
    const cache1 = new WatchBlockCache(tracked.db, noopFiles, 'scope-retry');
    await expect(cache1.has('c'.repeat(32), 0)).rejects.toThrow('SQLITE_BUSY');

    const cache2 = new WatchBlockCache(tracked.db, noopFiles, 'scope-retry');
    expect(await cache2.has('c'.repeat(32), 0)).toBe(false);
    expect(tracked.ddlStatements().length).toBe(2);
  } finally {
    sql.close();
  }
});

test('Distinct in-memory databases initialize independently', async () => {
  const sql1 = new Database(':memory:');
  const sql2 = new Database(':memory:');
  try {
    const tracked1 = makeTrackedDb(sql1);
    const tracked2 = makeTrackedDb(sql2);
    const store1 = new WatchSyncV3Store(tracked1.db, 'scope-a', noopCipher, async () => new Uint8Array());
    const store2 = new WatchSyncV3Store(tracked2.db, 'scope-a', noopCipher, async () => new Uint8Array());
    expect(await store1.cursor()).toBeUndefined();
    expect(await store2.cursor()).toBeUndefined();
    expect(tracked1.ddlStatements().length).toBeGreaterThan(0);
    expect(tracked2.ddlStatements().length).toBeGreaterThan(0);
  } finally {
    sql1.close();
    sql2.close();
  }
});

test('initializeMemoSchema memoizes DDL per db instance', async () => {
  const sql = new Database(':memory:');
  try {
    const tracked = makeTrackedDb(sql);
    await initializeMemoSchema(tracked.db);
    expect(tracked.ddlStatements().length).toBeGreaterThan(0);

    tracked.resetLog();
    await initializeMemoSchema(tracked.db);
    expect(tracked.ddlStatements()).toEqual([]);

    const coldStart = makeTrackedDb(sql);
    await initializeMemoSchema(coldStart.db);
    expect(coldStart.ddlStatements()).toEqual([]);
  } finally {
    sql.close();
  }
});

test('repairEncodedRssBodies executes ZERO DDL on repeated chapter/article opens and cold restarts', async () => {
  const sql = new Database(':memory:');
  try {
    const tracked = makeTrackedDb(sql);
    const fullDb = {
      ...tracked.db,
      execute: async (statement: string, params: readonly unknown[] = []) => {
        await tracked.db.transaction([{sql: statement, params}]);
      },
    };
    await initializeSchema(fullDb, {seedBuiltinChannels: false});
    tracked.resetLog();

    expect(await repairEncodedRssBodies(fullDb, {id: 1})).toBe(0);
    expect(tracked.ddlStatements().length).toBe(1);

    tracked.resetLog();
    expect(await repairEncodedRssBodies(fullDb, {id: 1})).toBe(0);
    expect(await repairEncodedRssBodies(fullDb, {id: 2})).toBe(0);
    expect(tracked.ddlStatements()).toEqual([]);

    // Cold restart on an existing DB executes ZERO DDL (table already exists in sqlite_master).
    const coldTracked = makeTrackedDb(sql);
    const coldDb = {
      ...coldTracked.db,
      execute: async (statement: string, params: readonly unknown[] = []) => {
        await coldTracked.db.transaction([{sql: statement, params}]);
      },
    };
    expect(await repairEncodedRssBodies(coldDb, {id: 1})).toBe(0);
    expect(coldTracked.ddlStatements()).toEqual([]);
  } finally {
    sql.close();
  }
});

test('createCloudStateStore memoizes DDL across wrappers and skips DDL when tables already exist', async () => {
  const sql = new Database(':memory:');
  try {
    const ddl: string[] = [];
    const baseHost: CloudHostRequest = async <T>(method: string, args: Record<string, unknown>) => {
      if (method === 'sql.query') {
        return sql.query(String(args.sql)).all(...((args.params as any[]) ?? [])) as T;
      }
      if (method === 'sql.execute') {
        const s = String(args.sql);
        if (ddlPattern.test(s)) ddl.push(s);
        sql.query(s).run(...((args.params as any[]) ?? []));
        return undefined as T;
      }
      if (method === 'sql.transaction') {
        const statements = (args.statements as {sql: string; params?: unknown[]}[]) ?? [];
        for (const item of statements) {
          if (ddlPattern.test(item.sql)) ddl.push(item.sql);
          sql.query(item.sql).run(...((item.params as any[]) ?? []));
        }
        return statements.map(() => 1) as T;
      }
      throw Error(`unexpected host method: ${method}`);
    };
    const noopSecure = {get: async () => undefined, set: async () => {}};
    const store1 = createCloudStateStore(cloudRunHost(baseHost, () => {}), noopSecure);
    expect(await store1.get('watchrss.cloud.state.["u","d"]')).toBeUndefined();
    expect(ddl.length).toBeGreaterThanOrEqual(4);

    ddl.length = 0;
    const store2 = createCloudStateStore(cloudRunHost(baseHost, () => {}), noopSecure);
    expect(await store2.get('watchrss.cloud.state.["u","d"]')).toBeUndefined();
    expect(ddl).toEqual([]);
  } finally {
    sql.close();
  }
});
