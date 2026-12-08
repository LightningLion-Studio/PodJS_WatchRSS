import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {initializeSchema, SCHEMA_VERSION} from '../../src/core/schema';

test('initializeSchema recovers from concurrent duplicate column on sync_peer_features', async () => {
  const sql = new Database();
  try {
    const baseDb = {
      query: async (statement: string, params: readonly (string | number | null)[] = []) =>
        sql.query(statement).all(...params) as Record<string, unknown>[],
      transaction: async (statements: {sql: string; params?: readonly (string | number | null)[]}[]) => {
        sql.transaction(() => {
          for (const {sql: statement, params} of statements) {
            sql.query(statement).run(...(params ?? []));
          }
        })();
      },
    };

    // Initialize to current version, then downgrade sync_peer_features + user_version to v4 to simulate an upgrade race.
    await initializeSchema(baseDb);
    sql.exec('DROP TABLE sync_peer_features');
    sql.exec('CREATE TABLE sync_peer_features(peer_device_id TEXT PRIMARY KEY, rss_canonical INTEGER NOT NULL)');
    sql.exec('PRAGMA user_version=4');

    let raced = false;
    const racingDb = {
      query: async (statement: string, params: readonly (string | number | null)[] = []) => {
        const rows = await baseDb.query(statement, params);
        if (!raced && statement === 'PRAGMA table_info(sync_peer_features)') {
          raced = true;
          // Simulate a concurrent opener adding book_sync right after PRAGMA table_info returns.
          sql.exec('ALTER TABLE sync_peer_features ADD COLUMN book_sync INTEGER NOT NULL DEFAULT 0');
        }
        return rows;
      },
      transaction: baseDb.transaction,
    };

    await initializeSchema(racingDb);
    expect(raced).toBe(true);
    expect(await baseDb.query('PRAGMA user_version')).toEqual([{user_version: SCHEMA_VERSION}]);
    const cols = await baseDb.query('PRAGMA table_info(sync_peer_features)');
    expect(cols.some(r => r.name === 'book_sync')).toBe(true);
  } finally {
    sql.close();
  }
});
