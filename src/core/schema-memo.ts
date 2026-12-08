import type {SqlDatabase} from './types';

const sqlIdentityMap = new WeakMap<object, object>();

export function inheritSqlIdentity<T extends object>(wrapper: T, source: object): T {
  sqlIdentityMap.set(wrapper, sqlIdentity(source));
  return wrapper;
}

export function sqlIdentity(target: object): object {
  return sqlIdentityMap.get(target) ?? target;
}

export function memoizeSchemaInit(
  cache: WeakMap<object, Promise<void>>,
  db: object,
  init: () => Promise<void>,
): Promise<void> {
  const key = sqlIdentity(db);
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = init().catch(error => {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

export function clearSchemaInit(cache: WeakMap<object, Promise<void>>, db: object): void {
  cache.delete(sqlIdentity(db));
}

const createObjectPattern = /^\s*CREATE\s+(?:(?:TEMP|TEMPORARY)\s+TABLE|TABLE|UNIQUE\s+INDEX|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([a-zA-Z_][a-zA-Z0-9_]*))/i;

export function schemaObjectName(sql: string): string | undefined {
  const match = createObjectPattern.exec(sql);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4];
}

export async function missingSchemaObjects(
  db: Pick<SqlDatabase, 'query'>,
  names: readonly string[],
): Promise<Set<string>> {
  const missing = new Set(names);
  if (!missing.size) return missing;
  const list = [...missing];
  const placeholders = list.map(() => '?').join(',');
  const rows = await db.query(
    `SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name IN (${placeholders})`,
    list,
  );
  for (const row of rows) {
    if (typeof row.name === 'string') missing.delete(row.name);
  }
  return missing;
}

export async function missingDdlStatements(
  db: Pick<SqlDatabase, 'query'>,
  statements: readonly string[],
): Promise<string[]> {
  const named = statements.map(sql => ({sql, name: schemaObjectName(sql)}));
  const names = named.flatMap(entry => (entry.name ? [entry.name] : []));
  const missing = await missingSchemaObjects(db, names);
  return named.filter(entry => !entry.name || missing.has(entry.name)).map(entry => entry.sql);
}
