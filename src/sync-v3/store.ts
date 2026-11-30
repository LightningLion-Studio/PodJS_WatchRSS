import {SqlProgram, SQL_PROGRAM_SCHEMA} from '@podjs/framework/sql-program';
import {encodeUtf8} from '@podjs/framework/bytes';
import type {SqlDatabase} from '../core/types';
import type {BusinessRevision} from '../sync-v2/business-revision';
import type {LocalCipher} from '../sync-v2/store';
import {canonical, type EntityType} from './crypto';
import type {Intent, Outbox, Projection, SyncStore} from './engine';
import type {Op} from './http';

type StoredProjection = {envelope: Pick<Projection['envelope'],'entityType'|'entityId'|'revision'|'lastSeq'|'deleted'|'hlc'>;
  payload: Projection['payload']};

type Database = Pick<SqlDatabase, 'query' | 'transaction'>;
type Statement = Parameters<Database['transaction']>[0][number];
const schema = [
  'CREATE TABLE IF NOT EXISTS sync3_watch_adopted (scope TEXT PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS sync3_watch_adoption (scope TEXT PRIMARY KEY, library_id TEXT NOT NULL, epoch TEXT NOT NULL, revision TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sync3_watch_receipts (scope TEXT NOT NULL, library_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, seq TEXT NOT NULL, PRIMARY KEY(scope,kind,id))',
  'CREATE TABLE IF NOT EXISTS sync3_watch_cas (valid INTEGER CHECK(valid=1))',
  'CREATE TABLE IF NOT EXISTS sync3_watch_cursor (scope TEXT PRIMARY KEY, library_id TEXT NOT NULL, seq TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS sync3_watch_entities (
    scope TEXT NOT NULL, stage INTEGER NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
    deleted INTEGER NOT NULL, owner TEXT, value TEXT NOT NULL, PRIMARY KEY(scope,stage,kind,id))`,
  `CREATE TABLE IF NOT EXISTS sync3_watch_outbox (
    scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, op TEXT, legacy_blocked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(scope,kind,id))`,
];
export class WatchSyncV3Store implements SyncStore, Outbox {
  private ready?: Promise<void>;
  constructor(private readonly db: Database, private readonly scope: string, private readonly cipher: LocalCipher,
    readonly localBlob: Outbox['localBlob']) {}
  initialize() {
    return this.ready ??= this.db.transaction(schema.map(sql => ({sql}))).catch(error => {
      this.ready = undefined;
      throw error;
    });
  }
  private aad(area: string, kind: string, id: string) {
    return canonical(['sync3-watch', this.scope, area, kind, id]);
  }
  async cursor() {
    await this.initialize();
    const [row] = await this.db.query('SELECT library_id,seq FROM sync3_watch_cursor WHERE scope=?', [this.scope]);
    return row ? {libraryId: String(row.library_id), after: String(row.seq)} : undefined;
  }
  async adopted() {
    await this.initialize();
    return !!(await this.db.query('SELECT 1 FROM sync3_watch_adopted WHERE scope=?', [this.scope])).length;
  }
  async adoption() {
    await this.initialize();
    const [row] = await this.db.query('SELECT library_id,epoch,revision FROM sync3_watch_adoption WHERE scope=?', [this.scope]);
    return row ? {libraryId:String(row.library_id), epoch:String(row.epoch), revision:String(row.revision)} : undefined;
  }
  private guard(basis: BusinessRevision): Statement[] {
    return [
      {sql:'INSERT INTO sync3_watch_cas SELECT CASE WHEN EXISTS (SELECT 1 FROM business_sync_revision WHERE epoch=? AND revision=CAST(? AS INTEGER)) THEN 1 ELSE 0 END',
        params:[basis.epoch,basis.revision]},
      {sql:'DELETE FROM sync3_watch_cas'},
    ];
  }
  private async writeBusiness(basis: BusinessRevision, statements: Statement[]) {
    try { await this.db.transaction([...this.guard(basis),...statements]); }
    catch (error) {
      if (!(await this.db.query('SELECT 1 FROM business_sync_revision WHERE epoch=? AND revision=CAST(? AS INTEGER)',
        [basis.epoch,basis.revision])).length) throw Error('choice_stale');
      throw error;
    }
  }
  private adoptionStatement(libraryId: string): Statement {
    return {sql:'INSERT OR REPLACE INTO sync3_watch_adoption SELECT ?,?,epoch,CAST(revision AS TEXT) FROM business_sync_revision WHERE id=1',
      params:[this.scope,libraryId]};
  }
  async markAdopted(libraryId: string, basis: BusinessRevision) {
    await this.initialize();
    await this.writeBusiness(basis,[this.adoptionStatement(libraryId),
      {sql:'INSERT OR IGNORE INTO sync3_watch_adopted VALUES (?)',params:[this.scope]}]);
  }
  private async businessProgram(statements: Statement[]) {
    if (encodeUtf8(JSON.stringify(statements),'strict').length <= 512*1024) return statements;
    const binding = 'sync3-watch-business:' + this.scope, id = 'pending-projection';
    const cleanup = ['podjs_sql_programs','podjs_sql_program_pages'].map(table=>({
      sql:'DELETE FROM '+table+' WHERE binding=? AND id=?',params:[binding,id],
    }));
    await this.db.transaction([...SQL_PROGRAM_SCHEMA.map(sql=>({sql})),...cleanup]);
    const program = new SqlProgram(this.db,this.cipher,binding,id,canonical([binding,id]));
    await program.append(statements);
    return [await program.statement(await program.finish()),...cleanup];
  }
  async commitBusiness(libraryId: string, basis: BusinessRevision, row: StoredProjection, statements: Statement[], complete: boolean) {
    const {entityType:kind, entityId:id, lastSeq:seq} = row.envelope;
    await this.writeBusiness(basis,[...await this.businessProgram(statements), this.adoptionStatement(libraryId), ...(complete ? [{
      sql:'INSERT OR REPLACE INTO sync3_watch_receipts VALUES (?,?,?,?,?)',params:[this.scope,libraryId,kind,id,seq],
    }] : [])]);
  }
  async *businessRows(kind: EntityType) {
    await this.initialize();
    let after = '';
    for (;;) {
      const rows = await this.db.query('SELECT id,value FROM sync3_watch_entities WHERE scope=? AND stage=0 AND kind=? AND id>? ORDER BY id LIMIT 4',
        [this.scope,kind,after]);
      if (!rows.length) return;
      for (const row of rows) {
        after = String(row.id);
        yield await this.cipher.open(this.aad('entity',kind,after),String(row.value)) as StoredProjection;
      }
    }
  }
  async businessApplied(libraryId: string, row: StoredProjection) {
    const {entityType:kind, entityId:id, lastSeq:seq} = row.envelope;
    return !!(await this.db.query('SELECT 1 FROM sync3_watch_receipts WHERE scope=? AND library_id=? AND kind=? AND id=? AND seq=?',
      [this.scope,libraryId,kind,id,seq])).length;
  }
  async resumeV2() {
    if (await this.cursor()) await this.invalidateLegacy();
  }
  async books(after = ''): Promise<StoredProjection[]> {
    await this.initialize();
    const rows = await this.db.query("SELECT id,value FROM sync3_watch_entities WHERE scope=? AND stage=0 AND kind='book' AND deleted=0 AND id>? ORDER BY id LIMIT 24",
      [this.scope, after]);
    return Promise.all(rows.map(async row => await this.cipher.open(this.aad('entity', 'book', String(row.id)), String(row.value)) as StoredProjection));
  }
  private async upserts(rows: Projection[], stage: 0 | 1): Promise<Statement[]> {
    const result: Statement[] = [];
    for (const row of rows) {
      const {entityType: kind, entityId: id, deleted} = row.envelope;
      const owner = kind === 'book_progress' || kind === 'channel_cursor' ? id : null;
      const {revision,lastSeq,hlc} = row.envelope;
      const value = await this.cipher.seal(this.aad('entity', kind, id), {
        envelope:{entityType:kind,entityId:id,revision,lastSeq,hlc,deleted},payload:row.payload,
      });
      result.push({
        sql: 'INSERT OR REPLACE INTO sync3_watch_entities (scope,stage,kind,id,deleted,owner,value) VALUES (?,?,?,?,?,?,?)',
        params: [this.scope, stage, kind, id, Number(deleted), owner, value],
      });
    }
    return result;
  }
  private cascade(stage: 0 | 1): Statement {
    return {
      sql: `DELETE FROM sync3_watch_entities AS child WHERE child.scope=? AND child.stage=? AND child.owner IS NOT NULL
        AND EXISTS (SELECT 1 FROM sync3_watch_entities AS parent WHERE parent.scope=child.scope AND parent.stage=child.stage
          AND parent.id=child.owner AND parent.deleted=1 AND
          ((parent.kind='book' AND child.kind='book_progress') OR (parent.kind='channel' AND child.kind='channel_cursor')))`,
      params: [this.scope, stage],
    };
  }
  private setCursor(libraryId: string, seq: string): Statement {
    return {sql: 'INSERT OR REPLACE INTO sync3_watch_cursor (scope,library_id,seq) VALUES (?,?,?)',
      params: [this.scope, libraryId, seq]};
  }
  async stage(_libraryId: string, _snapshotSeq: string, rows: Projection[], first: boolean) {
    await this.initialize();
    const reset = {sql: 'DELETE FROM sync3_watch_entities WHERE scope=? AND stage=1', params: [this.scope]};
    await this.db.transaction([...(first ? [reset] : []), ...await this.upserts(rows, 1)]);
  }
  async replace(libraryId: string, snapshotSeq: string) {
    await this.db.transaction([
      {sql: 'DELETE FROM sync3_watch_entities WHERE scope=? AND stage=0', params: [this.scope]},
      {sql: 'UPDATE sync3_watch_entities SET stage=0 WHERE scope=? AND stage=1', params: [this.scope]},
      this.cascade(0), this.setCursor(libraryId, snapshotSeq),
    ]);
  }
  async apply(libraryId: string, after: string, rows: Projection[]) {
    await this.initialize();
    await this.db.transaction([...await this.upserts(rows, 0), this.cascade(0), this.setCursor(libraryId, after)]);
  }
  async project(kind: EntityType, id: string): Promise<StoredProjection | undefined> {
    await this.initialize();
    const [row] = await this.db.query('SELECT value FROM sync3_watch_entities WHERE scope=? AND stage=0 AND kind=? AND id=?',
      [this.scope, kind, id]);
    return row ? await this.cipher.open(this.aad('entity', kind, id), String(row.value)) as StoredProjection : undefined;
  }
  async hasIntent(kind: EntityType, id: string) {
    await this.initialize();
    return !!(await this.db.query('SELECT 1 FROM sync3_watch_outbox WHERE scope=? AND kind=? AND id=?',[this.scope,kind,id])).length;
  }
  async intent(kind: EntityType, id: string) {
    await this.initialize();
    const [row] = await this.db.query('SELECT kind,id,value FROM sync3_watch_outbox WHERE scope=? AND kind=? AND id=? AND legacy_blocked=0',
      [this.scope, kind, id]);
    return row ? this.readIntent(row) : undefined;
  }
  async queue(intent: Intent, basis?: BusinessRevision) {
    await this.initialize();
    const {entityType: kind, entityId: id} = intent;
    const value = await this.cipher.seal(this.aad('intent', kind, id), intent);
    const statements = [{sql:'INSERT OR REPLACE INTO sync3_watch_outbox (scope,kind,id,value,op) VALUES (?,?,?,?,NULL)',
      params:[this.scope,kind,id,value]}];
    if (basis) await this.writeBusiness(basis,statements);
    else await this.db.transaction(statements);
  }
  async pending(): Promise<Intent[]> {
    await this.initialize();
    const rows = await this.db.query(`SELECT pending.kind,pending.id,pending.value FROM sync3_watch_outbox AS pending
      WHERE pending.scope=? AND pending.legacy_blocked=0 AND NOT EXISTS (
        SELECT 1 FROM sync3_watch_entities AS parent WHERE parent.scope=pending.scope AND parent.stage=0
          AND parent.id=pending.id AND parent.deleted=1 AND
          ((parent.kind='book' AND pending.kind='book_progress') OR (parent.kind='channel' AND pending.kind='channel_cursor'))
      ) ORDER BY CASE WHEN pending.kind IN ('book','channel','folder') THEN 0 ELSE 1 END, pending.rowid LIMIT 8`, [this.scope]);
    return Promise.all(rows.map(row => this.readIntent(row)));
  }
  private async readIntent(row: Record<string, unknown>) {
    return await this.cipher.open(this.aad('intent', String(row.kind), String(row.id)), String(row.value)) as Intent;
  }
  private async exact(intent: Intent) {
    const {entityType: kind, entityId: id} = intent;
    const [row] = await this.db.query('SELECT kind,id,value,op FROM sync3_watch_outbox WHERE scope=? AND kind=? AND id=?',
      [this.scope, kind, id]);
    return row && canonical(await this.readIntent(row)) === canonical(intent) ? row : undefined;
  }
  async prepare(intent: Intent, seal: () => Promise<Op>) {
    const row = await this.exact(intent);
    if (!row) throw Error('client_intent_superseded');
    if (typeof row.op === 'string') return JSON.parse(row.op) as Op;
    const {entityType: kind, entityId: id} = intent;
    const op = canonical(await seal());
    await this.db.transaction([{sql: 'UPDATE sync3_watch_outbox SET op=? WHERE scope=? AND kind=? AND id=? AND value=? AND op IS NULL',
      params: [op, this.scope, kind, id, row.value]}]);
    const next = await this.exact(intent);
    if (typeof next?.op !== 'string') throw Error('client_intent_superseded');
    return JSON.parse(next.op) as Op;
  }
  async settled(intent: Intent, retry: Intent | null) {
    const row = await this.exact(intent);
    if (!row) return false;
    const params = [this.scope, intent.entityType, intent.entityId, row.value];
    const clauses = 'scope=? AND kind=? AND id=? AND value=?';
    const statements: Statement[] = [];
    if (retry) {
      const {entityType: kind, entityId: id} = retry;
      const value = await this.cipher.seal(this.aad('intent', kind, id), retry);
      if (id === intent.entityId) {
        await this.db.transaction([{sql: 'UPDATE sync3_watch_outbox SET value=?,op=NULL WHERE ' + clauses, params: [value, ...params]}]);
        return !!await this.exact(retry);
      }
      statements.push({
        sql: 'INSERT INTO sync3_watch_outbox (scope,kind,id,value) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM sync3_watch_outbox WHERE ' + clauses + ')',
        params: [this.scope, kind, id, value, ...params],
      });
    }
    statements.push({sql: 'DELETE FROM sync3_watch_outbox WHERE ' + clauses, params});
    await this.db.transaction(statements);
    return retry ? !!await this.exact(retry) : true;
  }
  async invalidateLegacy() {
    await this.initialize();
    // Epoch changes invalidate all sealed Ops. Strip legacy routes from queued
    // intents in pages without retiring source data or accepting the new epoch.
    await this.db.transaction([{sql: 'UPDATE sync3_watch_outbox SET op=NULL WHERE scope=?', params: [this.scope]}]);
    let after = 0;
    for (;;) {
      const rows = await this.db.query('SELECT rowid,kind,id,value FROM sync3_watch_outbox WHERE scope=? AND rowid>? ORDER BY rowid LIMIT 8',
        [this.scope, after]);
      if (!rows.length) break;
      for (const row of rows) {
        const intent = await this.readIntent(row);
        const {legacyCarrierIds, ...next} = intent;
        if (legacyCarrierIds?.length) {
          // Keep the entire unsynced local payload but prevent reuse of stale
          // routes carried in its body, attachment or legacy references.
          const value = await this.cipher.seal(this.aad('intent', intent.entityType, intent.entityId),
            {...next, legacyCarrierIds: []});
          await this.db.transaction([{sql: 'UPDATE sync3_watch_outbox SET value=?,op=NULL,legacy_blocked=1 WHERE scope=? AND rowid=? AND value=?',
            params: [value, this.scope, row.rowid, row.value]}]);
        }
      }
      after = Number(rows.at(-1)!.rowid);
    }
    // Rebootstrap authenticated entities from the new library. Local business rows and
    // unsynced intents remain outside this server projection.
    await this.db.transaction([
      {sql: 'DELETE FROM sync3_watch_entities WHERE scope=?', params: [this.scope]},
      {sql: 'DELETE FROM sync3_watch_cursor WHERE scope=?', params: [this.scope]},
      {sql: 'DELETE FROM sync3_watch_adoption WHERE scope=?', params: [this.scope]},
      {sql: 'DELETE FROM sync3_watch_receipts WHERE scope=?', params: [this.scope]},
    ]);
  }
}
