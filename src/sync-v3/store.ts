import {SqlProgram, SQL_PROGRAM_SCHEMA} from '@podjs/framework/sql-program';
import {encodeUtf8} from '@podjs/framework/bytes';
import {watchAppVersion} from '../core/app-version';
import {memoizeSchemaInit, missingDdlStatements} from '../core/schema-memo';
import type {SqlDatabase} from '../core/types';
import type {BusinessRevision} from '../sync-v2/business-revision';
import type {LocalCipher} from '../sync-v2/store';
import {canonical, planes, type EntityType} from './crypto';
import type {Intent, Outbox, OutboxQuarantineRecord, Projection, PullPageMeta, PullQuarantineRecord, SyncStore} from './engine';
import {HlcClock} from './hlc';
import type {Entity, Op} from './http';

type StoredProjection = {envelope: Pick<Projection['envelope'],'entityType'|'entityId'|'revision'|'lastSeq'|'deleted'|'hlc'>;
  payload: Projection['payload']};

type Database = Pick<SqlDatabase, 'query' | 'transaction'>;
type Statement = Parameters<Database['transaction']>[0][number];
const P = 'sync3_watch_';
// Earlier versions signed receipts before restoring legacy attachments.
const receiptSeq = (row: StoredProjection) => row.envelope.entityType==='note' &&
  Array.isArray(row.payload.attachments) && row.payload.attachments.length
    ? 'assets-v1:'+row.envelope.lastSeq : row.envelope.lastSeq;

const T_ADOPTED = P + 'adopted', T_ADOPTION = P + 'adoption', T_RECEIPTS = P + 'receipts',
  T_CAS = P + 'cas', T_CURSOR = P + 'cursor', T_ENTITIES = P + 'entities', T_OUTBOX = P + 'outbox',
  T_QUARANTINE = P + 'quarantine', T_OUTBOX_QUARANTINE = P + 'outbox_quarantine', T_HLC = P + 'hlc',
  T_META = P + 'meta', T_DEFERRED = P + 'deferred', T_NOTE_OPS = P + 'note_ops';
const isQuotaExemptIntent = (intent: Intent) => planes[intent.entityType] === 'state' || intent.payload.deleted === true;
const REV = 'business_sync_revision', CT = 'CREATE TABLE IF NOT EXISTS ' + P;
const WS = ' WHERE scope=?', WK = WS + ' AND kind=? AND id=?';
const INS = 'INSERT OR REPLACE INTO ', DEL = 'DELETE FROM ', SEL = 'SELECT ';
const NT = ' TEXT NOT NULL', SC = 'scope' + NT;
const baseShelveBackoffMs = 60_000;
const maxShelveBackoffMs = 24 * 60 * 60 * 1000;
const schema = [
  CT + `note_ops (${SC},id${NT},op_id${NT},value${NT},PRIMARY KEY(scope,id,op_id))`,
  CT + 'adopted (scope TEXT PRIMARY KEY)',
  CT + `adoption (scope TEXT PRIMARY KEY,library_id${NT},epoch${NT},revision${NT})`,
  CT + `receipts (${SC},library_id${NT},kind${NT},id${NT},seq${NT},PRIMARY KEY(scope,kind,id))`,
  CT + 'cas (valid INTEGER CHECK(valid=1))',
  CT + `cursor (scope TEXT PRIMARY KEY,library_id${NT},seq${NT})`,
  CT + `entities (${SC},stage INTEGER NOT NULL,kind${NT},id${NT},deleted INTEGER NOT NULL,owner TEXT,value${NT},PRIMARY KEY(scope,stage,kind,id))`,
  `CREATE INDEX IF NOT EXISTS ${T_ENTITIES}_owner ON ${T_ENTITIES}(scope,stage,owner) WHERE owner IS NOT NULL`,
  CT + `outbox (${SC},kind${NT},id${NT},value${NT},op TEXT,legacy_blocked INTEGER NOT NULL DEFAULT 0,shelve_attempts INTEGER NOT NULL DEFAULT 0,quota_exempt INTEGER NOT NULL DEFAULT 0,quota_deferred_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,kind,id))`,
  CT + `quarantine (${SC},kind${NT},id${NT},revision${NT},reason${NT},updated_at INTEGER NOT NULL,envelope TEXT,PRIMARY KEY(scope,kind,id))`,
  CT + `outbox_quarantine (${SC},kind${NT},id${NT},value${NT},reason${NT},updated_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 1,next_retry_at INTEGER NOT NULL DEFAULT 0,app_version${NT} DEFAULT '',PRIMARY KEY(scope,kind,id))`,
  CT + `hlc (scope TEXT PRIMARY KEY,last_hlc${NT},offset_ms INTEGER NOT NULL DEFAULT 0)`,
  CT + `meta (scope TEXT PRIMARY KEY,key_ring_version INTEGER NOT NULL)`,
  CT + `deferred (${SC},phase${NT},library_id${NT},kind${NT},id${NT},version_key${NT},reason${NT},updated_at INTEGER NOT NULL,PRIMARY KEY(scope,phase,kind,id))`,
];
const aad = (scope: string, area: string, kind: string, id: string) => canonical(['sync3-watch', scope, area, kind, id]);
const revWhere = REV + ' WHERE epoch=? AND revision=CAST(? AS INTEGER)';
const guard = (basis: BusinessRevision): Statement[] => [
  {sql: `INSERT INTO ${T_CAS} ${SEL}CASE WHEN EXISTS (${SEL}1 FROM ${revWhere}) THEN 1 ELSE 0 END`, params: [basis.epoch, basis.revision]},
  {sql: DEL + T_CAS},
];
async function writeBusiness(db: Database, basis: BusinessRevision, statements: Statement[]) {
  try { await db.transaction([...guard(basis), ...statements]); }
  catch (error) {
    if (!(await db.query(`${SEL}1 FROM ${revWhere}`, [basis.epoch, basis.revision])).length) throw Error('choice_stale');
    throw error;
  }
}
const adoptionStmt = (scope: string, libraryId: string): Statement => ({
  sql: `${INS}${T_ADOPTION} ${SEL}?,?,epoch,CAST(revision AS TEXT) FROM ${REV} WHERE id=1`,
  params: [scope, libraryId],
});
async function businessProgram(db: Database, cipher: LocalCipher, scope: string, statements: Statement[]) {
  if (encodeUtf8(JSON.stringify(statements), 'strict').length <= 512 * 1024) return statements;
  const binding = 'sync3-watch-business:' + scope, id = 'pending-projection';
  const cleanup = ['podjs_sql_programs', 'podjs_sql_program_pages'].map(table => ({
    sql: `${DEL}${table} WHERE binding=? AND id=?`, params: [binding, id],
  }));
  await db.transaction([...SQL_PROGRAM_SCHEMA.map(sql => ({sql})), ...cleanup]);
  const program = new SqlProgram(db, cipher, binding, id, canonical([binding, id]));
  await program.append(statements);
  return [await program.statement(await program.finish()), ...cleanup];
}
async function upserts(scope: string, cipher: LocalCipher, rows: Projection[], stage: 0 | 1): Promise<Statement[]> {
  const result: Statement[] = [];
  for (const row of rows) {
    const {entityType: kind, entityId: id, deleted, revision, lastSeq, hlc} = row.envelope;
    const owner = kind === 'book_progress' || kind === 'channel_cursor' ? id : null;
    const value = await cipher.seal(aad(scope, 'entity', kind, id), {
      envelope: {entityType: kind, entityId: id, revision, lastSeq, hlc, deleted}, payload: row.payload,
    });
    result.push({
      sql: `${INS}${T_ENTITIES} (scope,stage,kind,id,deleted,owner,value) VALUES (?,?,?,?,?,?,?)`,
      params: [scope, stage, kind, id, Number(deleted), owner, value],
    });
  }
  return result;
}
const cascade = (scope: string, stage: 0 | 1): Statement => ({
  sql: `${DEL}${T_ENTITIES} AS child WHERE child.scope=? AND child.stage=? AND child.owner IS NOT NULL AND (` +
    `(child.kind='book_progress' AND EXISTS (${SEL}1 FROM ${T_ENTITIES} AS parent WHERE parent.scope=child.scope AND parent.stage=child.stage AND parent.kind='book' AND parent.id=child.owner AND parent.deleted=1))` +
    ` OR ` +
    `(child.kind='channel_cursor' AND EXISTS (${SEL}1 FROM ${T_ENTITIES} AS parent WHERE parent.scope=child.scope AND parent.stage=child.stage AND parent.kind='channel' AND parent.id=child.owner AND parent.deleted=1)))`,
  params: [scope, stage],
});
const setCursor = (scope: string, libraryId: string, seq: string): Statement => ({
  sql: `${INS}${T_CURSOR} (scope,library_id,seq) VALUES (?,?,?)`, params: [scope, libraryId, seq],
});
const setKeyRingStmt = (scope: string, version: number): Statement => ({
  sql: `${INS}${T_META} (scope,key_ring_version) VALUES (?,?)`, params: [scope, version],
});
const quarantineStmts = (scope: string, records?: readonly PullQuarantineRecord[]): Statement[] =>
  (records ?? []).map(r => ({
    sql: `${INS}${T_QUARANTINE} (scope,kind,id,revision,reason,updated_at,envelope) VALUES (?,?,?,?,?,?,?)`,
    params: [scope, r.entityType, r.entityId, r.revision, r.reason, r.updatedAt, r.envelope ? JSON.stringify(r.envelope) : null],
  }));
const clearQuarantineStmts = (scope: string, keys?: readonly {entityType: EntityType; entityId: string}[]): Statement[] =>
  (keys ?? []).map(k => ({
    sql: `${DEL}${T_QUARANTINE}${WK}`,
    params: [scope, k.entityType, k.entityId],
  }));
const readIntent = (scope: string, cipher: LocalCipher, row: Record<string, unknown>) =>
  cipher.open(aad(scope, 'intent', String(row.kind), String(row.id)), String(row.value)) as Promise<Intent>;
async function exact(db: Database, scope: string, cipher: LocalCipher, intent: Intent) {
  const {entityType: kind, entityId: id} = intent;
  const [row] = await db.query(`${SEL}kind,id,value,op,shelve_attempts FROM ${T_OUTBOX}${WK}`, [scope, kind, id]);
  return row && canonical(await readIntent(scope, cipher, row)) === canonical(intent) ? row : undefined;
}
const isDuplicateColumnError = (error: unknown) => /duplicate column/i.test(String(error));
async function ensureColumns(db: Database) {
  const migrate = async (table: string, additions: readonly [string, string][]) => {
    let existing = new Set((await db.query(`PRAGMA table_info(${table})`)).map(row => String(row.name)));
    for (const [col, def] of additions) {
      if (existing.has(col)) continue;
      try {
        await db.transaction([{sql: `ALTER TABLE ${table} ADD COLUMN ${col} ${def}`}]);
        existing.add(col);
      } catch (error) {
        if (!isDuplicateColumnError(error)) throw error;
        existing = new Set((await db.query(`PRAGMA table_info(${table})`)).map(row => String(row.name)));
        if (!existing.has(col)) throw error;
      }
    }
  };
  await migrate(T_OUTBOX, [
    ['shelve_attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['quota_exempt', 'INTEGER NOT NULL DEFAULT 0'],
    ['quota_deferred_at', 'INTEGER NOT NULL DEFAULT 0'],
  ]);
  await migrate(T_OUTBOX_QUARANTINE, [
    ['attempts', 'INTEGER NOT NULL DEFAULT 1'],
    ['next_retry_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['app_version', "TEXT NOT NULL DEFAULT ''"],
  ]);
}

const syncV3StoreSchemaReady = new WeakMap<object, Promise<void>>();

export class WatchSyncV3Store implements SyncStore, Outbox {
  constructor(private readonly d: Database, private readonly s: string, private readonly c: LocalCipher,
    readonly localBlob: Outbox['localBlob'], private readonly appVersion: string = watchAppVersion) {}
  initialize() {
    return memoizeSchemaInit(syncV3StoreSchemaReady, this.d, async () => {
      const missing = await missingDdlStatements(this.d, schema);
      if (missing.length) await this.d.transaction(missing.map(sql => ({sql})));
      await ensureColumns(this.d);
    });
  }
  async cursor() {
    await this.initialize();
    const [row] = await this.d.query(`${SEL}library_id,seq FROM ${T_CURSOR}${WS}`, [this.s]);
    return row ? {libraryId: String(row.library_id), after: String(row.seq)} : undefined;
  }
  async adopted() {
    await this.initialize();
    return !!(await this.d.query(`${SEL}1 FROM ${T_ADOPTED}${WS}`, [this.s])).length;
  }
  async adoption() {
    await this.initialize();
    const [row] = await this.d.query(`${SEL}library_id,epoch,revision FROM ${T_ADOPTION}${WS}`, [this.s]);
    return row ? {libraryId: String(row.library_id), epoch: String(row.epoch), revision: String(row.revision)} : undefined;
  }
  async integrityScanned(libraryId: string) {
    await this.initialize();
    return !!(await this.d.query("SELECT 1 FROM "+T_RECEIPTS+WS+" AND library_id=? AND kind='integrity' AND id='assets-v1'",[this.s,libraryId])).length;
  }
  async markAdopted(libraryId: string, basis: BusinessRevision, scanned=false) {
    await this.initialize();
    await writeBusiness(this.d, basis, [adoptionStmt(this.s, libraryId),
      ...(scanned ? [{sql: INS+T_RECEIPTS+" VALUES (?,?,'integrity','assets-v1','1')",params:[this.s,libraryId]}] : []),
      {sql: `INSERT OR IGNORE INTO ${T_ADOPTED} VALUES (?)`, params: [this.s]}]);
  }
  businessCommits = 0;
  async commitBusiness(libraryId: string, basis: BusinessRevision, row: StoredProjection, statements: Statement[], complete: boolean) {
    const {entityType: kind, entityId: id} = row.envelope;
    await writeBusiness(this.d, basis, [...await businessProgram(this.d, this.c, this.s, statements), adoptionStmt(this.s, libraryId),
      ...(kind === 'note' && complete ? [{sql: DEL + T_NOTE_OPS + WS + ' AND id=?', params:[this.s,id]}] : []),
      ...(complete ? [{sql: `${INS}${T_RECEIPTS} VALUES (?,?,?,?,?)`, params: [this.s, libraryId, kind, id, receiptSeq(row)]}] : [])]);
    if (statements.length) this.businessCommits++;
  }
  // Include outstanding saves outside the publishable page (quota, retry).
  async *rssIntents() {
    await this.initialize();
    for (const table of [T_OUTBOX_QUARANTINE,T_OUTBOX]) for (const kind of ['channel','bookmark']) {
      let after = '';
      for (;;) {
        const rows = await this.d.query(SEL+'kind,id,value FROM '+table+WS+
          ' AND kind=? AND id>?'+(table === T_OUTBOX ? ' AND legacy_blocked=0' : '')+' ORDER BY id LIMIT 8',[this.s,kind,after]);
        if (!rows.length) break;
        for (const row of rows) {
          after = String(row.id);
          yield await readIntent(this.s,this.c,row);
        }
      }
    }
  }
  async *businessRows(kind: EntityType) {
    await this.initialize();
    let after = '';
    for (;;) {
      const rows = await this.d.query(`${SEL}id,value FROM ${T_ENTITIES}${WS} AND stage=0 AND kind=? AND id>? ORDER BY id LIMIT 4`,
        [this.s, kind, after]);
      if (!rows.length) return;
      for (const row of rows) {
        after = String(row.id);
        yield await this.c.open(aad(this.s, 'entity', kind, after), String(row.value)) as StoredProjection;
      }
    }
  }
  async businessApplied(libraryId: string, row: StoredProjection) {
    const {entityType: kind, entityId: id} = row.envelope;
    return !!(await this.d.query(`${SEL}1 FROM ${T_RECEIPTS}${WS} AND library_id=? AND kind=? AND id=? AND seq=?`,
      [this.s, libraryId, kind, id, receiptSeq(row)])).length;
  }
  async resumeV2() {
    if (await this.cursor()) await this.invalidateLegacy();
  }
  async books(after = ''): Promise<StoredProjection[]> {
    await this.initialize();
    const rows = await this.d.query(`${SEL}id,value FROM ${T_ENTITIES}${WS} AND stage=0 AND kind='book' AND deleted=0 AND id>? ORDER BY id LIMIT 24`,
      [this.s, after]);
    return Promise.all(rows.map(async row => await this.c.open(aad(this.s, 'entity', 'book', String(row.id)), String(row.value)) as StoredProjection));
  }
  private async prepareHlcStmts(remoteHlcs?: readonly string[], nowMs: number = Date.now()): Promise<Statement[]> {
    if (!remoteHlcs?.length) return [];
    const state = await this.getHlcState();
    const device = state?.lastHlc ? state.lastHlc.slice(19) : 'watch';
    const clock = new HlcClock(device, state, () => nowMs);
    let changed = false;
    for (const remoteHlc of remoteHlcs) {
      if (clock.observe(remoteHlc, nowMs)) changed = true;
    }
    if (!changed || !clock.lastHlc) return [];
    return [{
      sql: `INSERT INTO ${T_HLC} (scope,last_hlc,offset_ms) VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET last_hlc=CASE WHEN excluded.last_hlc>${T_HLC}.last_hlc THEN excluded.last_hlc ELSE ${T_HLC}.last_hlc END`,
      params: [this.s, clock.lastHlc, Math.trunc(clock.serverClockOffsetMs)],
    }];
  }
  async stage(_libraryId: string, _snapshotSeq: string, rows: Projection[], first: boolean, meta?: PullPageMeta) {
    await this.initialize();
    const reset = {sql: `${DEL}${T_ENTITIES}${WS} AND stage=1`, params: [this.s]};
    const hlcStmts = await this.prepareHlcStmts(meta?.remoteHlcs, meta?.nowMs);
    await this.d.transaction([
      ...(first ? [reset] : []),
      ...await upserts(this.s, this.c, rows, 1),
      ...quarantineStmts(this.s, meta?.quarantined),
      ...clearQuarantineStmts(this.s, meta?.resolved),
      ...hlcStmts,
    ]);
  }
  async replace(libraryId: string, snapshotSeq: string, options?: {preserveLocal?: boolean}) {
    await this.initialize();
    const preserveLocal = options?.preserveLocal === true;
    if (preserveLocal) {
      let cursor: [string, string] | undefined;
      let batch: Statement[] = [];
      let batchBytes = 0;
      const flushBatch = async () => {
        if (!batch.length) return;
        await this.d.transaction(batch);
        batch = [];
        batchBytes = 0;
      };
      for (;;) {
        const localOnly = cursor
          ? await this.d.query(
              `${SEL}e0.kind,e0.id,e0.value FROM ${T_ENTITIES} e0 WHERE e0.scope=? AND e0.stage=0 AND e0.deleted=0 AND (e0.kind>? OR (e0.kind=? AND e0.id>?)) AND NOT EXISTS (${SEL}1 FROM ${T_ENTITIES} e1 WHERE e1.scope=e0.scope AND e1.stage=1 AND e1.kind=e0.kind AND e1.id=e0.id) AND NOT EXISTS (${SEL}1 FROM ${T_QUARANTINE} q WHERE q.scope=e0.scope AND q.kind=e0.kind AND q.id=e0.id) AND NOT EXISTS (${SEL}1 FROM ${T_OUTBOX} o WHERE o.scope=e0.scope AND o.kind=e0.kind AND o.id=e0.id) ORDER BY e0.kind ASC, e0.id ASC LIMIT 4`,
              [this.s, cursor[0], cursor[0], cursor[1]],
            )
          : await this.d.query(
              `${SEL}e0.kind,e0.id,e0.value FROM ${T_ENTITIES} e0 WHERE e0.scope=? AND e0.stage=0 AND e0.deleted=0 AND NOT EXISTS (${SEL}1 FROM ${T_ENTITIES} e1 WHERE e1.scope=e0.scope AND e1.stage=1 AND e1.kind=e0.kind AND e1.id=e0.id) AND NOT EXISTS (${SEL}1 FROM ${T_QUARANTINE} q WHERE q.scope=e0.scope AND q.kind=e0.kind AND q.id=e0.id) AND NOT EXISTS (${SEL}1 FROM ${T_OUTBOX} o WHERE o.scope=e0.scope AND o.kind=e0.kind AND o.id=e0.id) ORDER BY e0.kind ASC, e0.id ASC LIMIT 4`,
              [this.s],
            );
        if (!localOnly.length) break;
        for (const row of localOnly) {
          const kind = String(row.kind) as EntityType;
          const id = String(row.id);
          const stored = await this.c.open(aad(this.s, 'entity', kind, id), String(row.value)) as StoredProjection;
          const intent: Intent = {
            entityType: kind, entityId: id, expectedVersion: '0',
            hlc: stored.envelope.hlc, payload: stored.payload,
          };
          const sealed = await this.c.seal(aad(this.s, 'intent', kind, id), intent);
          const stmt: Statement = {
            sql: `INSERT OR IGNORE INTO ${T_OUTBOX} (scope,kind,id,value,op,legacy_blocked,shelve_attempts,quota_exempt,quota_deferred_at) VALUES (?,?,?,?,NULL,0,0,?,0)`,
            params: [this.s, kind, id, sealed, isQuotaExemptIntent(intent) ? 1 : 0],
          };
          const stmtBytes = encodeUtf8(JSON.stringify(stmt), 'strict').length;
          if (batch.length && (batch.length >= 4 || batchBytes + stmtBytes > 256 * 1024)) {
            await flushBatch();
          }
          batch.push(stmt);
          batchBytes += stmtBytes;
        }
        await flushBatch();
        if (localOnly.length < 4) break;
        const last = localOnly[localOnly.length - 1]!;
        cursor = [String(last.kind), String(last.id)];
      }
    }
    const deleteStage0: Statement = preserveLocal
      ? {
          sql: `${DEL}${T_ENTITIES} WHERE scope=? AND stage=0 AND (EXISTS (${SEL}1 FROM ${T_ENTITIES} s1 WHERE s1.scope=${T_ENTITIES}.scope AND s1.stage=1 AND s1.kind=${T_ENTITIES}.kind AND s1.id=${T_ENTITIES}.id) OR (deleted=1 AND NOT EXISTS (${SEL}1 FROM ${T_QUARANTINE} q WHERE q.scope=${T_ENTITIES}.scope AND q.kind=${T_ENTITIES}.kind AND q.id=${T_ENTITIES}.id)))`,
          params: [this.s],
        }
      : {
          sql: `${DEL}${T_ENTITIES} WHERE scope=? AND stage=0 AND (EXISTS (${SEL}1 FROM ${T_ENTITIES} s1 WHERE s1.scope=${T_ENTITIES}.scope AND s1.stage=1 AND s1.kind=${T_ENTITIES}.kind AND s1.id=${T_ENTITIES}.id) OR NOT EXISTS (${SEL}1 FROM ${T_QUARANTINE} q WHERE q.scope=${T_ENTITIES}.scope AND q.kind=${T_ENTITIES}.kind AND q.id=${T_ENTITIES}.id))`,
          params: [this.s],
        };
    await this.d.transaction([
      deleteStage0,
      {sql: `UPDATE ${T_ENTITIES} SET stage=0${WS} AND stage=1`, params: [this.s]},
      cascade(this.s, 0),
      setCursor(this.s, libraryId, snapshotSeq),
      ...(preserveLocal ? [
        {sql: `UPDATE ${T_OUTBOX} SET op=NULL${WS}`, params: [this.s]},
        {sql: `${DEL}${T_RECEIPTS}${WS}`, params: [this.s]},
      ] : []),
    ]);
  }
  async apply(libraryId: string, after: string, rows: Projection[], meta?: PullPageMeta) {
    await this.initialize();
    const hlcStmts = await this.prepareHlcStmts(meta?.remoteHlcs, meta?.nowMs);
    await this.d.transaction([
      ...await upserts(this.s, this.c, rows, 0),
      cascade(this.s, 0),
      setCursor(this.s, libraryId, after),
      ...quarantineStmts(this.s, meta?.quarantined),
      ...clearQuarantineStmts(this.s, meta?.resolved),
      ...hlcStmts,
      ...(meta?.keyRingVersion !== undefined ? [setKeyRingStmt(this.s, meta.keyRingVersion)] : []),
    ]);
  }
  async getKeyRingVersion(): Promise<number | undefined> {
    await this.initialize();
    const [row] = await this.d.query(`${SEL}key_ring_version FROM ${T_META}${WS}`, [this.s]);
    return row ? Number(row.key_ring_version) : undefined;
  }
  async setKeyRingVersion(version: number) {
    await this.initialize();
    await this.d.transaction([setKeyRingStmt(this.s, version)]);
  }
  async project(kind: EntityType, id: string): Promise<StoredProjection | undefined> {
    await this.initialize();
    const [row] = await this.d.query(`${SEL}value FROM ${T_ENTITIES}${WS} AND stage=0 AND kind=? AND id=?`, [this.s, kind, id]);
    return row ? await this.c.open(aad(this.s, 'entity', kind, id), String(row.value)) as StoredProjection : undefined;
  }
  async hasIntent(kind: EntityType, id: string) {
    await this.initialize();
    return !!(await this.d.query(`${SEL}1 FROM ${T_OUTBOX}${WK}`, [this.s, kind, id])).length;
  }
  async blockedIntent(kind: EntityType, id: string) {
    await this.initialize();
    const [row] = await this.d.query(SEL+'kind,id,value FROM '+T_OUTBOX+WK+' AND legacy_blocked=1',[this.s,kind,id]);
    return row ? readIntent(this.s,this.c,row) : undefined;
  }
  async previouslyApplied(library: string, kind: EntityType, id: string) {
    return !!(await this.d.query(SEL+'1 FROM '+T_RECEIPTS+WS+' AND library_id=? AND kind=? AND id=?',
      [this.s,library,kind,id])).length;
  }
  async intent(kind: EntityType, id: string) {
    await this.initialize();
    const [row] = await this.d.query(`${SEL}kind,id,value FROM ${T_OUTBOX}${WK} AND legacy_blocked=0`, [this.s, kind, id]);
    return row ? readIntent(this.s, this.c, row) : undefined;
  }
  async queue(intent: Intent, basis?: BusinessRevision) {
    await this.initialize();
    const {entityType: kind, entityId: id} = intent;
    const value = await this.c.seal(aad(this.s, 'intent', kind, id), intent);
    const statements: Statement[] = [
      {sql: `${INS}${T_OUTBOX} (scope,kind,id,value,op,legacy_blocked,shelve_attempts,quota_exempt,quota_deferred_at) VALUES (?,?,?,?,NULL,0,0,?,0)`, params: [this.s, kind, id, value, isQuotaExemptIntent(intent) ? 1 : 0]},
      {sql: `${DEL}${T_OUTBOX_QUARANTINE}${WK}`, params: [this.s, kind, id]},
    ];
    if (basis) await writeBusiness(this.d, basis, statements);
    else await this.d.transaction(statements);
  }
  async discardUnpreparedIntent(intent: Intent, basis: BusinessRevision) {
    const row = await exact(this.d,this.s,this.c,intent);
    if (!row || row.op !== null || Number(row.shelve_attempts) !== 0) return;
    await writeBusiness(this.d,basis,[{
      sql: `${DEL}${T_OUTBOX}${WK} AND value=? AND op IS NULL AND shelve_attempts=0 AND legacy_blocked=0`,
      params: [this.s,intent.entityType,intent.entityId,row.value],
    }]);
  }
  async pending(nowMs: number = Date.now(), appVersion: string = this.appVersion): Promise<Intent[]> {
    await this.initialize();
    const due = await this.d.query(
      `${SEL}1 FROM ${T_OUTBOX_QUARANTINE}${WS} AND (next_retry_at<=? OR app_version!=?) LIMIT 1`,
      [this.s, nowMs, appVersion],
    );
    if (due.length) {
      await this.d.transaction([
        {
          sql: `INSERT OR IGNORE INTO ${T_OUTBOX} (scope,kind,id,value,op,legacy_blocked,shelve_attempts) ${SEL}scope,kind,id,value,NULL,0,0 FROM ${T_OUTBOX_QUARANTINE}${WS} AND app_version!=?`,
          params: [this.s, appVersion],
        },
        {
          sql: `${DEL}${T_OUTBOX_QUARANTINE}${WS} AND app_version!=?`,
          params: [this.s, appVersion],
        },
        {
          sql: `INSERT OR IGNORE INTO ${T_OUTBOX} (scope,kind,id,value,op,legacy_blocked,shelve_attempts) ${SEL}scope,kind,id,value,NULL,0,attempts FROM ${T_OUTBOX_QUARANTINE}${WS} AND next_retry_at<=?`,
          params: [this.s, nowMs],
        },
        {
          sql: `${DEL}${T_OUTBOX_QUARANTINE}${WS} AND next_retry_at<=?`,
          params: [this.s, nowMs],
        },
      ]);
    }
    const rows = await this.d.query(`${SEL}pending.kind,pending.id,pending.value FROM ${T_OUTBOX} AS pending WHERE pending.scope=? AND pending.legacy_blocked=0 AND NOT EXISTS (${SEL}1 FROM ${T_ENTITIES} AS parent WHERE parent.scope=pending.scope AND parent.stage=0 AND parent.id=pending.id AND parent.deleted=1 AND ((parent.kind='book' AND pending.kind='book_progress') OR (parent.kind='channel' AND pending.kind='channel_cursor'))) ORDER BY pending.quota_deferred_at ASC, CASE WHEN pending.kind IN ('book','channel','folder') THEN 0 ELSE 1 END, pending.rowid LIMIT 8`, [this.s]);
    return Promise.all(rows.map(row => readIntent(this.s, this.c, row)));
  }
  async pendingQuotaExempt(): Promise<Intent[]> {
    await this.initialize();
    const rows = await this.d.query(`${SEL}pending.kind,pending.id,pending.value FROM ${T_OUTBOX} AS pending WHERE pending.scope=? AND pending.legacy_blocked=0 AND (pending.quota_exempt=1 OR pending.kind IN ('book_progress','channel_cursor')) AND NOT EXISTS (${SEL}1 FROM ${T_ENTITIES} AS parent WHERE parent.scope=pending.scope AND parent.stage=0 AND parent.id=pending.id AND parent.deleted=1 AND ((parent.kind='book' AND pending.kind='book_progress') OR (parent.kind='channel' AND pending.kind='channel_cursor'))) ORDER BY CASE WHEN pending.kind IN ('book','channel','folder') THEN 0 ELSE 1 END, pending.rowid LIMIT 8`, [this.s]);
    return Promise.all(rows.map(row => readIntent(this.s, this.c, row)));
  }
  async deferQuotaRejected(intents: readonly Intent[], nowMs: number = Date.now()) {
    const targets = intents.filter(intent => !isQuotaExemptIntent(intent));
    if (!targets.length) return;
    await this.initialize();
    const stamp = Math.max(1, Math.trunc(nowMs));
    await this.d.transaction(targets.map(intent => ({
      sql: `UPDATE ${T_OUTBOX} SET quota_deferred_at=?${WK} AND quota_exempt=0`,
      params: [stamp, this.s, intent.entityType, intent.entityId],
    })));
  }
  async isOwnNoteCommit(intent: Intent, latest: Entity, hash: string) {
    const {entityId:id,opId} = latest;
    const [row] = await this.d.query(SEL + 'value FROM ' + T_NOTE_OPS + WS + ' AND id=? AND op_id=?',[this.s,id,opId]);
    if (!row) return false;
    const proof = await this.c.open(aad(this.s,'note-op',id,opId),String(row.value)) as
      {contentHash:string; baseVersion:string; ancestor:string};
    return proof.contentHash === hash && String(BigInt(proof.baseVersion)+1n) === latest.revision &&
      proof.ancestor === (intent.baseContentHash ?? '') &&
      (proof.baseVersion === intent.expectedVersion || intent.expectedVersion === '0');
  }
  async prepare(intent: Intent, seal: () => Promise<Op>) {
    const row = await exact(this.d, this.s, this.c, intent);
    if (!row) throw Error('client_intent_superseded');
    if (typeof row.op === 'string') return JSON.parse(row.op) as Op;
    const {entityType: kind, entityId: id} = intent;
    const sealed = await seal(), op = canonical(sealed);
    const statements: Statement[] = [{sql: `UPDATE ${T_OUTBOX} SET op=?${WK} AND value=? AND op IS NULL`, params: [op, this.s, kind, id, row.value]}];
    // Retain proof across outbox replacement and lost responses until projection.
    if (kind === 'note' && !sealed.deleted && intent.payload.contentSha256) {
      const proof = await this.c.seal(aad(this.s,'note-op',id,sealed.opId),{
        contentHash:intent.payload.contentSha256,baseVersion:sealed.expectedVersion,ancestor:intent.baseContentHash ?? '',
      });
      statements.push({sql:`${INS}${T_NOTE_OPS} ${SEL}?,?,?,? WHERE changes()=1`,params:[this.s,id,sealed.opId,proof]},
        {sql:`${DEL}${T_NOTE_OPS} WHERE rowid IN (${SEL}rowid FROM ${T_NOTE_OPS}${WS} AND id=? ORDER BY rowid DESC LIMIT -1 OFFSET 4)`,
          params:[this.s,id]});
    }
    await this.d.transaction(statements);
    const next = await exact(this.d, this.s, this.c, intent);
    if (typeof next?.op !== 'string') throw Error('client_intent_superseded');
    return JSON.parse(next.op) as Op;
  }
  async settled(intent: Intent, retry: Intent | null) {
    const row = await exact(this.d, this.s, this.c, intent);
    if (!row) return false;
    const params = [this.s, intent.entityType, intent.entityId, row.value];
    const clauses = WK + ' AND value=?';
    const statements: Statement[] = [];
    if (retry) {
      const {entityType: kind, entityId: id} = retry;
      const value = await this.c.seal(aad(this.s, 'intent', kind, id), retry);
      if (id === intent.entityId) {
        await this.d.transaction([{sql: `UPDATE ${T_OUTBOX} SET value=?,op=NULL,quota_exempt=?,quota_deferred_at=0${clauses}`, params: [value, isQuotaExemptIntent(retry) ? 1 : 0, ...params]}]);
        return !!await exact(this.d, this.s, this.c, retry);
      }
      statements.push({
        sql: `INSERT INTO ${T_OUTBOX} (scope,kind,id,value,quota_exempt,quota_deferred_at) ${SEL}?,?,?,?,?,0 WHERE EXISTS (${SEL}1 FROM ${T_OUTBOX}${clauses})`,
        params: [this.s, kind, id, value, isQuotaExemptIntent(retry) ? 1 : 0, ...params],
      });
    }
    statements.push({sql: `${DEL}${T_OUTBOX}${clauses}`, params});
    await this.d.transaction(statements);
    return retry ? !!await exact(this.d, this.s, this.c, retry) : true;
  }
  async invalidateLegacy() {
    await this.initialize();
    await this.d.transaction([{sql: `UPDATE ${T_OUTBOX} SET op=NULL${WS}`, params: [this.s]}]);
    let after = 0;
    for (;;) {
      const rows = await this.d.query(`${SEL}rowid,kind,id,value FROM ${T_OUTBOX}${WS} AND rowid>? ORDER BY rowid LIMIT 8`, [this.s, after]);
      if (!rows.length) break;
      for (const row of rows) {
        const intent = await readIntent(this.s, this.c, row);
        const {legacyCarrierIds, ...next} = intent;
        // A replacement library can reuse a revision for a different note body.
        const resetNote = intent.entityType === 'note' && intent.expectedVersion !== '0';
        if (legacyCarrierIds?.length || resetNote) {
          if (resetNote) next.expectedVersion = '0';
          const value = await this.c.seal(aad(this.s, 'intent', intent.entityType, intent.entityId), {...next, legacyCarrierIds: []});
          const block = legacyCarrierIds?.length ? ',legacy_blocked=1' : '';
          await this.d.transaction([{sql: `UPDATE ${T_OUTBOX} SET value=?,op=NULL${block}${WS} AND rowid=? AND value=?`,
            params: [value, this.s, row.rowid, row.value]}]);
        }
      }
      after = Number(rows.at(-1)!.rowid);
    }
    await this.d.transaction([T_ENTITIES, T_CURSOR, T_ADOPTION, T_RECEIPTS, T_QUARANTINE, T_DEFERRED, T_NOTE_OPS].map(t => ({sql: DEL + t + WS, params: [this.s]})));
  }
  async deferEntity(phase: 'capture' | 'project', libraryId: string, kind: EntityType, id: string, versionKey: string, reason: string, nowMs: number = Date.now()) {
    await this.initialize();
    await this.d.transaction([{
      sql: `${INS}${T_DEFERRED} (scope,phase,library_id,kind,id,version_key,reason,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
      params: [this.s, phase, libraryId, kind, id, versionKey, reason, Math.trunc(nowMs)],
    }]);
  }
  async isEntityDeferred(phase: 'capture' | 'project', libraryId: string, kind: EntityType, id: string, versionKey: string) {
    await this.initialize();
    return !!(await this.d.query(
      `${SEL}1 FROM ${T_DEFERRED}${WS} AND phase=? AND library_id=? AND kind=? AND id=? AND version_key=?
       AND NOT (phase='project' AND kind='note' AND reason IN ('blob_missing','not_found','transport_error','legacy_asset_unavailable'))
       AND NOT (phase='project' AND reason='natural_id_unavailable')
       AND NOT (phase='capture' AND reason IN ('cloud_note_asset_missing','cloud_note_assets_unavailable','book_body_missing','book_progress_missing','quota_exceeded')) LIMIT 1`,
      [this.s, phase, libraryId, kind, id, versionKey],
    )).length;
  }
  async clearDeferredEntity(phase: 'capture' | 'project', kind: EntityType, id: string) {
    await this.initialize();
    await this.d.transaction([{
      sql: `${DEL}${T_DEFERRED}${WS} AND phase=? AND kind=? AND id=?`,
      params: [this.s, phase, kind, id],
    }]);
  }
  // pending() returns a publishable page, not a completion proof.
  async incompleteWork(libraryId: string) {
    await this.initialize();
    const [counts] = await this.d.query(`SELECT
      (SELECT COUNT(*) FROM ${T_OUTBOX}${WS}) AS pending,
      (SELECT COUNT(*) FROM ${T_OUTBOX}${WS} AND quota_deferred_at>0) AS quota,
      (SELECT COUNT(*) FROM ${T_DEFERRED}${WS} AND library_id=?) AS deferred,
      (SELECT COUNT(*) FROM ${T_QUARANTINE}${WS}) +
      (SELECT COUNT(*) FROM ${T_OUTBOX_QUARANTINE}${WS}) AS quarantined`,
      [this.s, this.s, this.s, libraryId, this.s, this.s]);
    return {pending:Number(counts!.pending), quota:Number(counts!.quota),
      deferred:Number(counts!.deferred), quarantined:Number(counts!.quarantined)};
  }
  async protectsLocal(libraryId: string, kind: EntityType, id: string) {
    await this.initialize();
    return !!(await this.d.query(`SELECT 1 FROM ${T_DEFERRED}${WK} AND phase='capture' AND library_id=?
      UNION ALL SELECT 1 FROM ${T_OUTBOX_QUARANTINE}${WK} LIMIT 1`,
      [this.s,kind,id,libraryId,this.s,kind,id])).length;
  }
  async deferredEntities(phase?: 'capture' | 'project') {
    await this.initialize();
    const rows = phase
      ? await this.d.query(`${SEL}phase,library_id,kind,id,version_key,reason,updated_at FROM ${T_DEFERRED}${WS} AND phase=? ORDER BY updated_at ASC, kind ASC, id ASC`, [this.s, phase])
      : await this.d.query(`${SEL}phase,library_id,kind,id,version_key,reason,updated_at FROM ${T_DEFERRED}${WS} ORDER BY updated_at ASC, kind ASC, id ASC`, [this.s]);
    return rows.map(row => ({
      phase: String(row.phase) as 'capture' | 'project',
      libraryId: String(row.library_id),
      entityType: String(row.kind) as EntityType,
      entityId: String(row.id),
      versionKey: String(row.version_key),
      reason: String(row.reason),
      updatedAt: Number(row.updated_at),
    }));
  }
  async quarantine(records: PullQuarantineRecord[]) {
    if (!records.length) return;
    await this.initialize();
    const statements: Statement[] = records.map(r => ({
      sql: `${INS}${T_QUARANTINE} (scope,kind,id,revision,reason,updated_at,envelope) VALUES (?,?,?,?,?,?,?)`,
      params: [this.s, r.entityType, r.entityId, r.revision, r.reason, r.updatedAt, r.envelope ? JSON.stringify(r.envelope) : null],
    }));
    await this.d.transaction(statements);
  }
  async quarantined(): Promise<PullQuarantineRecord[]> {
    await this.initialize();
    const out: PullQuarantineRecord[] = [];
    let cursor: [number, string, string] | undefined;
    for (;;) {
      const rows = cursor
        ? await this.d.query(
            `${SEL}kind,id,revision,reason,updated_at,envelope FROM ${T_QUARANTINE}${WS} AND (updated_at>? OR (updated_at=? AND (kind>? OR (kind=? AND id>?)))) ORDER BY updated_at ASC, kind ASC, id ASC LIMIT 4`,
            [this.s, cursor[0], cursor[0], cursor[1], cursor[1], cursor[2]],
          )
        : await this.d.query(
            `${SEL}kind,id,revision,reason,updated_at,envelope FROM ${T_QUARANTINE}${WS} ORDER BY updated_at ASC, kind ASC, id ASC LIMIT 4`,
            [this.s],
          );
      if (!rows.length) return out;
      for (const row of rows) {
        out.push({
          entityType: String(row.kind) as EntityType,
          entityId: String(row.id),
          revision: String(row.revision),
          reason: String(row.reason),
          updatedAt: Number(row.updated_at),
          ...(typeof row.envelope === 'string' ? {envelope: JSON.parse(row.envelope) as Entity} : {}),
        });
      }
      if (rows.length < 4) return out;
      const last = rows[rows.length - 1]!;
      cursor = [Number(last.updated_at), String(last.kind), String(last.id)];
    }
  }
  async clearQuarantine(keys: {entityType: EntityType; entityId: string}[]) {
    if (!keys.length) return;
    await this.initialize();
    await this.d.transaction(keys.map(k => ({
      sql: `${DEL}${T_QUARANTINE}${WK}`,
      params: [this.s, k.entityType, k.entityId],
    })));
  }
  async quarantineIntent(intent: Intent, reason: string, nowMs: number = Date.now(), appVersion: string = this.appVersion) {
    await this.initialize();
    const row = await exact(this.d, this.s, this.c, intent);
    if (!row) return false;
    const {entityType: kind, entityId: id} = intent;
    const attempts = (Number(row.shelve_attempts) || 0) + 1;
    const delay = Math.min(baseShelveBackoffMs * Math.pow(2, attempts - 1), maxShelveBackoffMs);
    const nextRetryAt = nowMs + delay;
    await this.d.transaction([
      {
        sql: `${INS}${T_OUTBOX_QUARANTINE} (scope,kind,id,value,reason,updated_at,attempts,next_retry_at,app_version) VALUES (?,?,?,?,?,?,?,?,?)`,
        params: [this.s, kind, id, row.value, reason, nowMs, attempts, nextRetryAt, appVersion],
      },
      {sql: `${DEL}${T_OUTBOX}${WK} AND value=?`, params: [this.s, kind, id, row.value]},
    ]);
    return true;
  }
  async quarantinedIntents(): Promise<OutboxQuarantineRecord[]> {
    await this.initialize();
    const out: OutboxQuarantineRecord[] = [];
    let cursor: [number, string, string] | undefined;
    for (;;) {
      const rows = cursor
        ? await this.d.query(
            `${SEL}kind,id,value,reason,updated_at,attempts,next_retry_at,app_version FROM ${T_OUTBOX_QUARANTINE}${WS} AND (updated_at>? OR (updated_at=? AND (kind>? OR (kind=? AND id>?)))) ORDER BY updated_at ASC, kind ASC, id ASC LIMIT 4`,
            [this.s, cursor[0], cursor[0], cursor[1], cursor[1], cursor[2]],
          )
        : await this.d.query(
            `${SEL}kind,id,value,reason,updated_at,attempts,next_retry_at,app_version FROM ${T_OUTBOX_QUARANTINE}${WS} ORDER BY updated_at ASC, kind ASC, id ASC LIMIT 4`,
            [this.s],
          );
      if (!rows.length) return out;
      for (const row of rows) {
        out.push({
          entityType: String(row.kind) as EntityType,
          entityId: String(row.id),
          reason: String(row.reason),
          updatedAt: Number(row.updated_at),
          attempts: Number(row.attempts) || 1,
          nextRetryAt: Number(row.next_retry_at) || 0,
          appVersion: String(row.app_version ?? ''),
          intent: await readIntent(this.s, this.c, row),
        });
      }
      if (rows.length < 4) return out;
      const last = rows[rows.length - 1]!;
      cursor = [Number(last.updated_at), String(last.kind), String(last.id)];
    }
  }
  async getHlcState(): Promise<{lastHlc: string; serverClockOffsetMs: number} | undefined> {
    await this.initialize();
    const [row] = await this.d.query(`${SEL}last_hlc,offset_ms FROM ${T_HLC}${WS}`, [this.s]);
    return row ? {lastHlc: String(row.last_hlc), serverClockOffsetMs: Number(row.offset_ms) || 0} : undefined;
  }
  async saveHlcState(lastHlc: string, serverClockOffsetMs = 0) {
    await this.initialize();
    await this.d.transaction([{
      sql: `${INS}${T_HLC} (scope,last_hlc,offset_ms) VALUES (?,?,?)`,
      params: [this.s, lastHlc, Math.trunc(serverClockOffsetMs)],
    }]);
  }
  async setServerClockOffsetMs(offsetMs: number) {
    await this.initialize();
    const offset = Number.isFinite(offsetMs) ? Math.trunc(offsetMs) : 0;
    await this.d.transaction([{
      sql: `INSERT INTO ${T_HLC} (scope,last_hlc,offset_ms) VALUES (?,'',?) ON CONFLICT(scope) DO UPDATE SET offset_ms=excluded.offset_ms`,
      params: [this.s, offset],
    }]);
  }
  async observeHlc(remoteHlc: string, nowMs: number = Date.now()) {
    await this.initialize();
    const state = await this.getHlcState();
    const device = state?.lastHlc ? state.lastHlc.slice(19) : 'watch';
    const clock = new HlcClock(device, state, () => nowMs);
    if (!clock.observe(remoteHlc, nowMs)) return false;
    await this.d.transaction([{
      sql: `INSERT INTO ${T_HLC} (scope,last_hlc,offset_ms) VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET last_hlc=CASE WHEN excluded.last_hlc>${T_HLC}.last_hlc THEN excluded.last_hlc ELSE ${T_HLC}.last_hlc END`,
      params: [this.s, clock.lastHlc!, Math.trunc(clock.serverClockOffsetMs)],
    }]);
    return true;
  }
  async nextHlc(device: string, nowMs: number = Date.now()) {
    await this.initialize();
    for (let attempt = 0; attempt < 256; attempt++) {
      const state = await this.getHlcState();
      const clock = new HlcClock(device, state, () => nowMs);
      const next = clock.next(nowMs);
      const casGuard: Statement = state === undefined
        ? {
            sql: `INSERT INTO ${T_CAS} ${SEL}CASE WHEN NOT EXISTS (${SEL}1 FROM ${T_HLC}${WS}) THEN 1 ELSE 0 END`,
            params: [this.s],
          }
        : {
            sql: `INSERT INTO ${T_CAS} ${SEL}CASE WHEN EXISTS (${SEL}1 FROM ${T_HLC}${WS} AND last_hlc=?) THEN 1 ELSE 0 END`,
            params: [this.s, state.lastHlc],
          };
      const write: Statement = state === undefined
        ? {
            sql: `INSERT INTO ${T_HLC} (scope,last_hlc,offset_ms) VALUES (?,?,?)`,
            params: [this.s, next, Math.trunc(clock.serverClockOffsetMs)],
          }
        : {
            sql: `UPDATE ${T_HLC} SET last_hlc=?${WS} AND last_hlc=?`,
            params: [next, this.s, state.lastHlc],
          };
      try {
        await this.d.transaction([casGuard, {sql: DEL + T_CAS}, write]);
        return next;
      } catch (error) {
        if (/CHECK constraint failed|UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(String(error))) continue;
        throw error;
      }
    }
    throw Error('hlc_cas_exhausted');
  }
}
