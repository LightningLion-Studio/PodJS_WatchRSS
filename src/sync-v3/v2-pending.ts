import {unhex} from '@podjs/framework/crypto';
import type {CloudHostRequest} from '../cloud/host-primitives';
import {ProjectionGate} from '../sync-v2/gate';
import {localProjectionCipher, projectionSql} from '../sync-v2/host';
import {idCommitment} from '../sync-v2/identity';
import {accountKeyPrefix} from '../sync-v2/product';
import {canonical, digest, validateScope} from '../sync-v2/protocol';
import {accountIdFromUserId} from '../sync-v2/signing';
import {PUBLICATION_ENTITY_INDEX, WatchProjectionStore} from '../sync-v2/store';
import type {V2MetadataRow} from './business-model';

// The foreground runtime keeps completed pages across polls. The target
// library and authenticated v2 journal version fence reuse of decoded rows.
export class V2AdoptionScan {
  private progress?: {binding: string; after: string; done: boolean; rows: V2MetadataRow[]};

  checkpoint() {
    const p = this.progress;
    return p?.after ? {binding:p.binding, after:p.after} : undefined;
  }

  clear() { this.progress = undefined; }

  async *read(binding: string, next: (after: string) => Promise<{after: string; rows: V2MetadataRow[]} | undefined>) {
    if (this.progress?.binding !== binding)
      this.progress = {binding, after:'', done:false, rows:[]};
    const progress = this.progress;
    let emitted = 0;
    for (;;) {
      if (this.progress !== progress) throw Error('cloud_operation_superseded');
      if (emitted < progress.rows.length) {
        yield progress.rows[emitted++]!;
        continue;
      }
      if (progress.done) return;
      const page = await next(progress.after);
      if (this.progress !== progress) throw Error('cloud_operation_superseded');
      if (!page) {
        progress.done = true;
        return;
      }
      if (page.after <= progress.after) throw Error('invalid_checkpoint');
      progress.rows.push(...page.rows);
      progress.after = page.after;
    }
  }
}

// The v2 route may already be closed on the server. Read only the local
// authenticated journal for the account and leave those rows intact on retry.
export async function* pendingV2Rows(host: CloudHostRequest, origin: string, userId: string, deviceId: string, libraryId = '', scan = new V2AdoptionScan()): AsyncGenerator<V2MetadataRow> {
  const db = projectionSql(host);
  const tables = await db.query("SELECT name FROM sqlite_master WHERE name IN ('syncv2_control','syncv2_changes_by_entity','syncv2_change_log')");
  if (!tables.some(row => row.name === 'syncv2_control')) { scan.clear(); return; }
  const [row] = await db.query('SELECT scope FROM syncv2_control WHERE id=1');
  if (!row) { scan.clear(); return; }
  const scope = JSON.parse(String(row.scope));
  validateScope(scope);
  const accountId = accountIdFromUserId(userId);
  const slot = accountKeyPrefix(origin,userId)+'syncv2.watchrss.syncv2.identity.'+digest({accountId,scope});
  const record = await host<string|null>('secure.get',{key:slot});
  const installed = record ? JSON.parse(record) : undefined;
  if (installed?.status !== 'installed') {
    scan.clear();
    // Never read another account's journal. Its mere presence means that
    // adoption cannot prove the local queue empty without the bound identity.
    if (tables.some(row=>row.name==='syncv2_change_log') &&
        (await db.query('SELECT 1 FROM syncv2_change_log WHERE scope=? LIMIT 1',[canonical(scope)])).length)
      throw Error('identity_conflict');
    return;
  }
  const key = unhex(installed.idKeyHex);
  const gate = new ProjectionGate(true);
  try {
    if (canonical(installed.scope) !== canonical(scope) || idCommitment(key) !== installed.idKeyCommitment)
      throw Error('identity_conflict');
    const store = new WatchProjectionStore(db,localProjectionCipher(host,canonical([origin.replace(/\/+$/,''),userId])),
      gate,scope,accountIdFromUserId(deviceId),key,undefined,{localIntake:true});
    const state = await store.adoptionState();
    if (!state.hasUnsentEdits && !state.cloud?.pendingPublish) { scan.clear(); return; }
    // v3 can adopt an installation that never reopened v2 after this upgrade.
    if (!tables.some(row => row.name === 'syncv2_changes_by_entity'))
      await db.transaction([{sql:PUBLICATION_ENTITY_INDEX}]);
    const binding = canonical([origin,userId,deviceId,libraryId,scope,installed.idKeyCommitment,
      state.stateVersion,state.localChangeRevision,state.acknowledgedLocalChangeRevision ?? '0']);
    yield* scan.read(binding,async after => {
      const keys = await store.publicationKeys(after,24,['note','folder','source','rss-state','article','book','book-reading'],true,
        [state.acknowledgedLocalChangeRevision ?? '0',state.localChangeRevision]);
      if (!keys.length) return;
      const rows = (await store.candidateBatch(keys,{remember:false,replyBytes:768*1024})).map(({candidate}) => {
        const {kind,logicalId:id} = candidate.meta;
        const value = {...candidate.meta.payload,...candidate.state.payload};
        return {kind,id,value,deleted:value.deleted === true};
      });
      return {after:keys.at(-1)!,rows};
    });
  } finally {
    key.fill(0);
    await gate.close();
  }
}
