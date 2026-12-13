import {verifyFrozenSource} from './migration-source-check';
import type {V2MetadataRow} from './business-model';
import type {SyncV3MigrationHttp} from './migration-http';
import {accountKey, canonical, openOp, planes, randomOp, sealOp, type Context, type EntityType} from './crypto';
import {type Intent} from './engine';
import {isDecimal, splitOps, type Entity, type Op, type Status} from './http';
import {cid, maxRecordSize, readHeader} from './wrc3';

type Api = Pick<SyncV3MigrationHttp, 'migrationBegin' | 'migrationAbort' | 'migrationHeartbeat' | 'migrationFence' |
  'migrationImport' | 'migrationActivate' | 'checkBlobs' | 'putBlob' | 'bootstrap' | 'status'> &
  Partial<Pick<SyncV3MigrationHttp, 'uploadBlobs' | 'setBlobTransport'>>;
type Fence = Awaited<ReturnType<Api['migrationFence']>>;
export interface WatchMigrationSource {
  /** Must expose the existing authenticated v2 head and preserve dirty local rows. */
  followHead(fence: Fence): Promise<void>;
  verifyHead?(): Promise<void>;
  frozenRows?(): AsyncIterable<V2MetadataRow>;
  /** Ordered by owner before its state. No book body encoder is passed to the converter. */
  intents(keyVersion: number, boundary?:()=>Promise<void>): AsyncIterable<Intent>;
  /** Supplies control-plane dependencies only: catalogs for legacy books are not generated on watch. */
  metadataBlobs(): AsyncIterable<{cid: string; record: Uint8Array}>;
}

export type WatchMigrationPower = {charging:boolean; batteryPercent:number};
export function canMigrateOnWatch(power: WatchMigrationPower) {
  return power.charging || Number.isFinite(power.batteryPercent) && power.batteryPercent >= 50;
}

export async function migrateWatchMetadata(ctx: Context, api: Api, status: Status, source: WatchMigrationSource,
  eligibility: {enabled: boolean; charging: boolean; batteryPercent: number; v2Busy: boolean},
  now = Date.now) {
  if (status.accountId !== ctx.accountId || (status.migrationState !== 'not_started' && !(status.migrationState === 'migrating' && status.libraryId)) ||
      !eligibility.enabled || eligibility.v2Busy || !canMigrateOnWatch(eligibility)) return 'ineligible';
  // The database owns the lease clock. A watch may be minutes off wall time.
  const skew=Number.isSafeInteger(status.serverTimeMs)?status.serverTimeMs!-now():0;
  const lease = await api.migrationBegin();
  // Only the backend has device presence data for all higher-priority clients.
  if (lease.status !== 'granted' && lease.status !== 'resumed') return lease.status;
  if (!lease.libraryId || (status.migrationState === 'migrating' && status.libraryId !== lease.libraryId))
    throw Error('client_migration_library_missing');
  const {libraryId,attempt}=lease;
  if ((status.migrationIntegrity === 1 || attempt != null) && (!Number.isSafeInteger(attempt) || !attempt || attempt < 1))
    throw Error('client_migration_attempt_missing');
  const binding = {libraryId,attempt};
  let activationStarted = false;
  let deadline = Infinity, nextHeartbeat = now() + 30_000;
  const check = async () => {
    if (now() >= deadline) throw Error('client_migration_deadline');
    if (now() >= nextHeartbeat) {
      if((await api.migrationHeartbeat({},binding)).status!=='ok')throw Error('client_migration_lease_lost');
      if (now() >= deadline) throw Error('client_migration_deadline');
      nextHeartbeat = now() + 30_000;
    }
  };
  try {
    if (lease.state === 'fenced') {
      if (!Number.isSafeInteger(lease.fenceDeadlineMs) || lease.fenceDeadlineMs! - skew - now() < 60_000)
        throw Error('client_migration_deadline');
      deadline=lease.fenceDeadlineMs!-skew;
    }
    if (status.blobTransport) api.setBlobTransport?.(status.blobTransport);
    if (lease.state !== 'fenced') for await (const {cid: id, record} of source.metadataBlobs()) {
      // A watch never re-encodes or rewrites v2 book bodies or catalogs.
      const kind = readHeader(record).kind;
      if (record.length > maxRecordSize || kind === 'book_body' || kind === 'catalog' ||
          await cid(ctx, record) !== id) throw Error('client_watch_repack_forbidden');
      if (api.uploadBlobs) await api.uploadBlobs(libraryId, new Map([[id, record]]));
      else {
        const result = await api.checkBlobs(libraryId, [id]);
        if (result.missing.includes(id)) await api.putBlob(libraryId, id, record);
      }
      await check();
    }
    await check();
    const fence = await api.migrationFence(binding);
    if (fence.libraryId !== libraryId || fence.importMode !== 'head') throw Error('client_migration_fence_invalid');
    if (!isDecimal(fence.serverRevision) || !(fence.commitOid===null || (typeof fence.commitOid==='string'&&fence.commitOid)) ||
        !Number.isSafeInteger(fence.fenceDeadlineMs) || (status.migrationIntegrity === 1 && fence.sourceManifestVersion !== 1) ||
        (fence.sourceManifestVersion != null && fence.sourceManifestVersion !== 1))
      throw Error('client_migration_fence_invalid');
    const requestedAt=now();
    const frozen = await api.status();
    if (frozen.accountId !== ctx.accountId || frozen.libraryId !== libraryId || frozen.migrationState !== 'migrating')
      throw Error('client_migration_fence_invalid');
    const estimate=Number.isSafeInteger(frozen.serverTimeMs)?frozen.serverTimeMs!-requestedAt:skew;
    deadline=Math.min(deadline,requestedAt+300_000,fence.fenceDeadlineMs-estimate);
    await check();
    const keyVersion = frozen.activeKeyVersion;
    await accountKey(ctx, keyVersion);
    await source.followHead(fence);
    await check();
    const entities: Partial<Record<EntityType, number>> = {};
    let refs = 0, legacyRefs = 0, pending: Op[] = [];
    const expected = new Map<string, string>();
    async function send() {
      if (!pending.length) return;
      await check();
      for (const batch of splitOps(pending)) {
        await check();
        const response = await api.migrationImport(batch,binding);
        if (response.results.length !== batch.length) throw Error('client_migration_import_incomplete');
        for (const [i, result] of response.results.entries()) {
          const op = batch[i];
          if (result.opId !== op.opId) throw Error('client_migration_import_incomplete');
          if (result.status === 'applied' || result.status === 'duplicate_applied') continue;
          if (result.status !== 'conflict') throw Error('client_migration_import_incomplete');
          const latest = result.latestEntity;
          if (!latest || latest.entityType !== op.entityType || latest.entityId !== op.entityId ||
              canonical(await openOp(ctx, latest)) !== expected.get(op.entityType + ':' + op.entityId))
            throw Error('client_migration_import_conflict');
        }
      }
      pending = [];
    }
    for await (const intent of source.intents(keyVersion,check)) {
      await check();
      const {entityType, entityId, hlc, payload, legacyCarrierIds, referencedCids} = intent;
      const deleted = payload.deleted === true;
      if (entityType === 'book' && !deleted && (payload.bodyManifestCid || payload.catalogCid || !payload.legacyBody ||
          legacyCarrierIds?.length!==1 || (payload.legacyBody as {carrierId?:string}).carrierId!==legacyCarrierIds[0])) throw Error('client_watch_repack_forbidden');
      const owner = entityType === 'book_progress' ? 'book' : entityType === 'channel_cursor' ? 'channel' : undefined;
      if (owner && !expected.has(owner + ':' + entityId)) throw Error('client_migration_owner_order');
      const key = entityType + ':' + entityId;
      if (expected.has(key)) throw Error('client_migration_duplicate');
      expected.set(key, canonical(payload));
      if (!deleted) {
        entities[entityType] = (entities[entityType] ?? 0) + 1;
        refs += referencedCids?.length ?? 0;
        legacyRefs += legacyCarrierIds?.length ?? 0;
      }
      const route = await randomOp(ctx, {entityType, entityId, hlc, keyVersion});
      pending.push({...await sealOp(ctx, route, payload), expectedVersion: '0', deleted,
        ...(!deleted && legacyCarrierIds?.length ? {legacyCarrierIds} : {}),
        ...(!deleted && referencedCids?.length ? {referencedCids} : {})});
      if (pending.length === 8) await send();
    }
    await send();
    if (fence.sourceManifestVersion===1 && !source.frozenRows) throw Error('client_migration_source_incomplete');
    const manifest=source.frozenRows ? await verifyFrozenSource(ctx,source.frozenRows(),expected,fence,check) : undefined;
    let cursor: string | undefined, snapshotSeq: string | undefined;
    for (;;) {
      await check();
      const page = await api.bootstrap(cursor, snapshotSeq, libraryId);
      if (!isDecimal(page.snapshotSeq) || typeof page.hasMore!=='boolean' || page.libraryId !== libraryId || (snapshotSeq !== undefined && snapshotSeq !== page.snapshotSeq))
        throw Error('client_migration_verify_mismatch');
      snapshotSeq = page.snapshotSeq;
      for (const row of page.entities as Entity[]) {
        if (typeof row.entityType === 'string' && !Object.hasOwn(planes, row.entityType)) continue;
        const key = row.entityType + ':' + row.entityId;
        if (canonical(await openOp(ctx, row)) !== expected.get(key)) throw Error('client_migration_verify_mismatch');
        expected.delete(key);
      }
      if (!page.hasMore) break;
      if (!page.nextCursor || page.nextCursor === cursor) throw Error('client_migration_verify_mismatch');
      cursor = page.nextCursor;
    }
    if (expected.size) throw Error('client_migration_verify_mismatch');
    await check();
    await source.verifyHead?.();
    await check();
    // A lost response is not evidence that activation failed. Only the same library can resolve it.
    activationStarted=true;
    const outcome = await api.migrationActivate({entities, refs, legacyRefs},binding,
      fence.sourceManifestVersion===1 ? manifest : undefined).catch(async error=>{
      const current=await api.status().catch(()=>null);
      if (current?.accountId===ctx.accountId && current.libraryId===libraryId &&
          (current.migrationState==='v3_ready'||current.migrationState==='v2_retired')) return {status:'active',libraryId};
      throw error;
    });
    if (outcome.status !== 'active' || outcome.libraryId !== libraryId) throw Error('client_migration_activation_failed');
    return outcome.status;
  } finally {
    if (!activationStarted) await api.migrationAbort('watch_metadata_incomplete',binding).catch(() => {});
  }
}
