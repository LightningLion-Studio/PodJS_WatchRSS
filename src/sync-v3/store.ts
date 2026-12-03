import {SqlProgram, SQL_PROGRAM_SCHEMA} from '@podjs/framework/sql-program';
import {encodeUtf8} from '@podjs/framework/bytes';
import type {SqlDatabase} from '../core/types';
import type {BusinessRevision} from '../sync-v2/business-revision';
import type {LocalCipher} from '../sync-v2/store';
import {canonical, type EntityType} from './crypto';
import type {Intent, Outbox, OutboxQuarantineRecord, Projection, PullQuarantineRecord, SyncStore} from './engine';
import {HlcClock} from './hlc';
import type {Entity, Op} from './http';

type StoredProjection = {envelope: Pick<Projection['envelope'],'entityType'|'entityId'|'revision'|'lastSeq'|'deleted'|'hlc'>;
  payload: Projection['payload']};

type Database = Pick<SqlDatabase, 'query' | 'transaction'>;
type Statement = Parameters<Database['transaction']>[0][number];
const P = 'sync3_watch_';
const T_ADOPTED = P + 'adopted', T_ADOPTION = P + 'adoption', T_RECEIPTS = P + 'receipts',
  T_CAS = P + 'cas', T_CURSOR = P + 'cursor', T_ENTITIES = P + 'entities', T_OUTBOX = P + 'outbox',
  T_QUARANTINE = P + 'quarantine', T_OUTBOX_QUARANTINE = P + 'outbox_quarantine', T_HLC = P + 'hlc';
const REV = 'business_sync_revision', CT = 'CREATE TABLE IF NOT EXISTS ' + P;
const WS = ' WHERE scope=?', WK = WS + ' AND kind=? AND id=?';
const INS = 'INSERT OR REPLACE INTO ', DEL = 'DELETE FROM ', SEL = 'SELECT ';
const NT = ' TEXT NOT NULL', SC = 'scope' + NT;
const schema = [
  CT + 'adopted (scope TEXT PRIMARY KEY)',
  CT + `adoption (scope TEXT PRIMARY KEY,library_id${NT},epoch${NT},revision${NT})`,
  CT + `receipts (${SC},library_id${NT},kind${NT},id${NT},seq${NT},PRIMARY KEY(scope,kind,id))`,
  CT + 'cas (valid INTEGER CHECK(valid=1))',
  CT + `cursor (scope TEXT PRIMARY KEY,library_id${NT},seq${NT})`,
  CT + `entities (${SC},stage INTEGER NOT NULL,kind${NT},id${NT},deleted INTEGER NOT NULL,owner TEXT,value${NT},PRIMARY KEY(scope,stage,kind,id))`,
  CT + `outbox (${SC},kind${NT},id${NT},value${NT},op TEXT,legacy_blocked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,kind,id))`,
  CT + `quarantine (${SC},kind${NT},id${NT},revision${NT},reason${NT},updated_at INTEGER NOT NULL,envelope TEXT,PRIMARY KEY(scope,kind,id))`,
  CT + `outbox_quarantine (${SC},kind${NT},id${NT},value${NT},reason${NT},updated_at INTEGER NOT NULL,PRIMARY KEY(scope,kind,id))`,
  CT + `hlc (scope TEXT PRIMARY KEY,last_hlc${NT},offset_ms INTEGER NOT NULL DEFAULT 0)`,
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
  sql: `${DEL}${T_ENTITIES} AS child WHERE child.scope=? AND child.stage=? AND child.owner IS NOT NULL AND EXISTS (${SEL}1 FROM ${T_ENTITIES} AS parent WHERE parent.scope=child.scope AND parent.stage=child.stage AND parent.id=child.owner AND parent.deleted=1 AND ((parent.kind='book' AND child.kind='book_progress') OR (parent.kind='channel' AND child.kind='channel_cursor')))`,
  params: [scope, stage],
});
const setCursor = (scope: string, libraryId: string, seq: string): Statement => ({
  sql: `${INS}${T_CURSOR} (scope,library_id,seq) VALUES (?,?,?)`, params: [scope, libraryId, seq],
});
const readIntent = (scope: string, cipher: LocalCipher, row: Record<string, unknown>) =>
  cipher.open(aad(scope, 'intent', String(row.kind), String(row.id)), String(row.value)) as Promise<Intent>;
async function exact(db: Database, scope: string, cipher: LocalCipher, intent: Intent) {
  const {entityType: kind, entityId: id} = intent;
  const [row] = await db.query(`${SEL}kind,id,value,op FROM ${T_OUTBOX}${WK}`, [scope, kind, id]);
  return row && canonical(await readIntent(scope, cipher, row)) === canonical(intent) ? row : undefined;
}

export class WatchSyncV3Store implements SyncStore, Outbox {
  private r?: Promise<void>;
  constructor(private readonly d: Database, private readonly s: string, private readonly c: LocalCipher,
    readonly localBlob: Outbox['localBlob']) {}
  initialize() {
    return this.r ??= this.d.transaction(schema.map(sql => ({sql}))).catch(error => {
      this.r = undefined;
      throw error;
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
  async markAdopted(libraryId: string, basis: BusinessRevision) {
    await this.initialize();
    await writeBusiness(this.d, basis, [adoptionStmt(this.s, libraryId),
      {sql: `INSERT OR IGNORE INTO ${T_ADOPTED} VALUES (?)`, params: [this.s]}]);
  }
  async commitBusiness(libraryId: string, basis: BusinessRevision, row: StoredProjection, statements: Statement[], complete: boolean) {
    const {entityType: kind, entityId: id, lastSeq: seq} = row.envelope;
    await writeBusiness(this.d, basis, [...await businessProgram(this.d, this.c, this.s, statements), adoptionStmt(this.s, libraryId),
      ...(complete ? [{sql: `${INS}${T_RECEIPTS} VALUES (?,?,?,?,?)`, params: [this.s, libraryId, kind, id, seq]}] : [])]);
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
    const {entityType: kind, entityId: id, lastSeq: seq} = row.envelope;
    return !!(await this.d.query(`${SEL}1 FROM ${T_RECEIPTS}${WS} AND library_id=? AND kind=? AND id=? AND seq=?`,
      [this.s, libraryId, kind, id, seq])).length;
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
  async stage(_libraryId: string, _snapshotSeq: string, rows: Projection[], first: boolean) {
    await this.initialize();
    const reset = {sql: `${DEL}${T_ENTITIES}${WS} AND stage=1`, params: [this.s]};
    await this.d.transaction([...(first ? [reset] : []), ...await upserts(this.s, this.c, rows, 1)]);
  }
  async replace(libraryId: string, snapshotSeq: string) {
    await this.d.transaction([
      {sql: `${DEL}${T_ENTITIES}${WS} AND stage=0`, params: [this.s]},
      {sql: `UPDATE ${T_ENTITIES} SET stage=0${WS} AND stage=1`, params: [this.s]},
      cascade(this.s, 0), setCursor(this.s, libraryId, snapshotSeq),
    ]);
  }
  async apply(libraryId: string, after: string, rows: Projection[]) {
    await this.initialize();
    await this.d.transaction([...await upserts(this.s, this.c, rows, 0), cascade(this.s, 0), setCursor(this.s, libraryId, after)]);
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
      {sql: `${INS}${T_OUTBOX} (scope,kind,id,value,op) VALUES (?,?,?,?,NULL)`, params: [this.s, kind, id, value]},
      {sql: `${DEL}${T_OUTBOX_QUARANTINE}${WK}`, params: [this.s, kind, id]},
    ];
    if (basis) await writeBusiness(this.d, basis, statements);
    else await this.d.transaction(statements);
  }
  async pending(): Promise<Intent[]> {
    await this.initialize();
    const rows = await this.d.query(`${SEL}pending.kind,pending.id,pending.value FROM ${T_OUTBOX} AS pending WHERE pending.scope=? AND pending.legacy_blocked=0 AND NOT EXISTS (${SEL}1 FROM ${T_ENTITIES} AS parent WHERE parent.scope=pending.scope AND parent.stage=0 AND parent.id=pending.id AND parent.deleted=1 AND ((parent.kind='book' AND pending.kind='book_progress') OR (parent.kind='channel' AND pending.kind='channel_cursor'))) ORDER BY CASE WHEN pending.kind IN ('book','channel','folder') THEN 0 ELSE 1 END, pending.rowid LIMIT 8`, [this.s]);
    return Promise.all(rows.map(row => readIntent(this.s, this.c, row)));
  }
  async prepare(intent: Intent, seal: () => Promise<Op>) {
    const row = await exact(this.d, this.s, this.c, intent);
    if (!row) throw Error('client_intent_superseded');
    if (typeof row.op === 'string') return JSON.parse(row.op) as Op;
    const {entityType: kind, entityId: id} = intent;
    const op = canonical(await seal());
    await this.d.transaction([{sql: `UPDATE ${T_OUTBOX} SET op=?${WK} AND value=? AND op IS NULL`, params: [op, this.s, kind, id, row.value]}]);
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
        await this.d.transaction([{sql: `UPDATE ${T_OUTBOX} SET value=?,op=NULL${clauses}`, params: [value, ...params]}]);
        return !!await exact(this.d, this.s, this.c, retry);
      }
      statements.push({
        sql: `INSERT INTO ${T_OUTBOX} (scope,kind,id,value) ${SEL}?,?,?,? WHERE EXISTS (${SEL}1 FROM ${T_OUTBOX}${clauses})`,
        params: [this.s, kind, id, value, ...params],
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
        if (legacyCarrierIds?.length) {
          const value = await this.c.seal(aad(this.s, 'intent', intent.entityType, intent.entityId), {...next, legacyCarrierIds: []});
          await this.d.transaction([{sql: `UPDATE ${T_OUTBOX} SET value=?,op=NULL,legacy_blocked=1${WS} AND rowid=? AND value=?`,
            params: [value, this.s, row.rowid, row.value]}]);
        }
      }
      after = Number(rows.at(-1)!.rowid);
    }
    await this.d.transaction([T_ENTITIES, T_CURSOR, T_ADOPTION, T_RECEIPTS, T_QUARANTINE].map(t => ({sql: DEL + t + WS, params: [this.s]})));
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
    const rows = await this.d.query(
      `${SEL}kind,id,revision,reason,updated_at,envelope FROM ${T_QUARANTINE}${WS} ORDER BY updated_at ASC, kind ASC, id ASC`,
      [this.s],
    );
    return rows.map(row => ({
      entityType: String(row.kind) as EntityType,
      entityId: String(row.id),
      revision: String(row.revision),
      reason: String(row.reason),
      updatedAt: Number(row.updated_at),
      ...(typeof row.envelope === 'string' ? {envelope: JSON.parse(row.envelope) as Entity} : {}),
    }));
  }
  async clearQuarantine(keys: {entityType: EntityType; entityId: string}[]) {
    if (!keys.length) return;
    await this.initialize();
    await this.d.transaction(keys.map(k => ({
      sql: `${DEL}${T_QUARANTINE}${WK}`,
      params: [this.s, k.entityType, k.entityId],
    })));
  }
  async quarantineIntent(intent: Intent, reason: string, nowMs: number = Date.now()) {
    await this.initialize();
    const row = await exact(this.d, this.s, this.c, intent);
    if (!row) return false;
    const {entityType: kind, entityId: id} = intent;
    await this.d.transaction([
      {
        sql: `${INS}${T_OUTBOX_QUARANTINE} (scope,kind,id,value,reason,updated_at) VALUES (?,?,?,?,?,?)`,
        params: [this.s, kind, id, row.value, reason, nowMs],
      },
      {sql: `${DEL}${T_OUTBOX}${WK} AND value=?`, params: [this.s, kind, id, row.value]},
    ]);
    return true;
  }
  async quarantinedIntents(): Promise<OutboxQuarantineRecord[]> {
    await this.initialize();
    const rows = await this.d.query(
      `${SEL}kind,id,value,reason,updated_at FROM ${T_OUTBOX_QUARANTINE}${WS} ORDER BY updated_at ASC`,
      [this.s],
    );
    return Promise.all(rows.map(async row => ({
      entityType: String(row.kind) as EntityType,
      entityId: String(row.id),
      reason: String(row.reason),
      updatedAt: Number(row.updated_at),
      intent: await readIntent(this.s, this.c, row),
    })));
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
    const state = await this.getHlcState();
    await this.saveHlcState(state?.lastHlc ?? '', offsetMs);
  }
  async observeHlc(remoteHlc: string, nowMs: number = Date.now()) {
    await this.initialize();
    const state = await this.getHlcState();
    const device = state?.lastHlc ? state.lastHlc.slice(19) : 'watch';
    const clock = new HlcClock(device, state, () => nowMs);
    if (!clock.observe(remoteHlc, nowMs)) return false;
    await this.saveHlcState(clock.lastHlc!, clock.serverClockOffsetMs);
    return true;
  }
  async nextHlc(device: string, nowMs: number = Date.now()) {
    await this.initialize();
    const state = await this.getHlcState();
    const clock = new HlcClock(device, state, () => nowMs);
    const next = clock.next(nowMs);
    await this.saveHlcState(next, clock.serverClockOffsetMs);
    return next;
  }
}
