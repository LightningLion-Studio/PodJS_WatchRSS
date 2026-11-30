import {unhex} from '@podjs/framework/crypto';
import type {CloudHostRequest} from '../cloud/host-primitives';
import {ProjectionGate} from '../sync-v2/gate';
import {localProjectionCipher, projectionSql} from '../sync-v2/host';
import {idCommitment} from '../sync-v2/identity';
import {accountKeyPrefix} from '../sync-v2/product';
import {canonical, digest, validateScope} from '../sync-v2/protocol';
import {accountIdFromUserId} from '../sync-v2/signing';
import {WatchProjectionStore} from '../sync-v2/store';
import type {V2MetadataRow} from './business-model';

// The v2 route may already be closed on the server. Read only the local
// authenticated journal for the account and leave those rows intact on retry.
export async function* pendingV2Rows(host: CloudHostRequest, origin: string, userId: string, deviceId: string): AsyncGenerator<V2MetadataRow> {
  const db = projectionSql(host);
  if (!(await db.query("SELECT 1 FROM sqlite_master WHERE name='syncv2_control'")).length) return;
  const [row] = await db.query('SELECT scope FROM syncv2_control WHERE id=1');
  if (!row) return;
  const scope = JSON.parse(String(row.scope));
  validateScope(scope);
  const accountId = accountIdFromUserId(userId);
  const slot = accountKeyPrefix(origin,userId)+'syncv2.watchrss.syncv2.identity.'+digest({accountId,scope});
  const record = await host<string|null>('secure.get',{key:slot});
  if (!record) return;
  const installed = JSON.parse(record);
  if (installed.status !== 'installed') return;
  const key = unhex(installed.idKeyHex);
  const gate = new ProjectionGate(true);
  try {
    if (canonical(installed.scope) !== canonical(scope) || idCommitment(key) !== installed.idKeyCommitment)
      throw Error('identity_conflict');
    const store = new WatchProjectionStore(db,localProjectionCipher(host,canonical([origin.replace(/\/+$/,''),userId])),
      gate,scope,accountIdFromUserId(deviceId),key,undefined,{localIntake:true});
    const state = await store.adoptionState();
    if (!state.hasUnsentEdits && !state.cloud?.pendingPublish) return;
    let after = '';
    for (;;) {
      const keys = await store.publicationKeys(after,24,['note','folder','source','rss-state','article','book','book-reading'],true,
        [state.acknowledgedLocalChangeRevision ?? '0',state.localChangeRevision]);
      if (!keys.length) return;
      for (const entity of keys) {
        const candidate = await store.readCandidate(entity);
        if (!candidate) continue;
        const {kind,logicalId:id} = candidate.meta;
        const value = {...candidate.meta.payload,...candidate.state.payload};
        yield {kind,id,value,deleted:value.deleted === true};
      }
      after = keys.at(-1)!;
    }
  } finally {
    key.fill(0);
    await gate.close();
  }
}
