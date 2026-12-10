import type {SyncV3MigrationHttp} from './migration-http';
import {accountKey, canonical, openOp, planes, randomOp, sealOp, type Context, type EntityType} from './crypto';
import {type Intent} from './engine';
import {splitOps, type Entity, type Op, type Status} from './http';
import {cid, maxRecordSize, readHeader} from './wrc3';

type Api = Pick<SyncV3MigrationHttp, 'migrationBegin' | 'migrationAbort' | 'migrationHeartbeat' | 'migrationFence' |
  'migrationImport' | 'migrationActivate' | 'checkBlobs' | 'putBlob' | 'bootstrap' | 'status'> &
  Partial<Pick<SyncV3MigrationHttp, 'uploadBlobs' | 'setBlobTransport'>>;
type Fence = Awaited<ReturnType<Api['migrationFence']>>;
export interface WatchMigrationSource {
  /** Must expose the existing authenticated v2 head and preserve dirty local rows. */
  followHead(fence: Fence): Promise<void>;
  verifyHead?(): Promise<void>;
  /** Ordered by owner before its state. No book body encoder is passed to the converter. */
  intents(keyVersion: number): AsyncIterable<Intent>;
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
  if (status.accountId !== ctx.accountId || status.migrationState !== 'not_started' ||
      !eligibility.enabled || eligibility.v2Busy || !canMigrateOnWatch(eligibility)) return 'ineligible';
  const lease = await api.migrationBegin();
  // Only the backend has device presence data for all higher-priority clients.
  if (lease.status !== 'granted' && lease.status !== 'resumed') return lease.status;
  let activated = false;
  try {
    if (!lease.libraryId) throw Error('client_migration_library_missing');
    const libraryId = lease.libraryId;
    if (status.blobTransport) api.setBlobTransport?.(status.blobTransport);
    for await (const {cid: id, record} of source.metadataBlobs()) {
      // A watch never re-encodes or rewrites v2 book bodies or catalogs.
      const kind = readHeader(record).kind;
      if (record.length > maxRecordSize || kind === 'book_body' || kind === 'catalog' ||
          await cid(ctx, record) !== id) throw Error('client_watch_repack_forbidden');
      if (api.uploadBlobs) await api.uploadBlobs(libraryId, new Map([[id, record]]));
      else {
        const result = await api.checkBlobs(libraryId, [id]);
        if (result.missing.includes(id)) await api.putBlob(libraryId, id, record);
      }
      await api.migrationHeartbeat({});
    }
    const fence = await api.migrationFence();
    if (fence.libraryId !== libraryId || fence.importMode !== 'head') throw Error('client_migration_fence_invalid');
    const deadline = Math.min(now() + 300_000, fence.fenceDeadlineMs);
    const check = () => { if (now() >= deadline) throw Error('client_migration_deadline'); };
    const frozen = await api.status();
    if (frozen.accountId !== ctx.accountId || frozen.libraryId !== libraryId || frozen.migrationState !== 'migrating')
      throw Error('client_migration_fence_invalid');
    const keyVersion = frozen.activeKeyVersion;
    await accountKey(ctx, keyVersion);
    await source.followHead(fence);
    check();
    const entities: Partial<Record<EntityType, number>> = {};
    let refs = 0, legacyRefs = 0, pending: Op[] = [];
    const expected = new Map<string, string>();
    async function send() {
      if (!pending.length) return;
      check();
      for (const batch of splitOps(pending)) {
        check();
        const response = await api.migrationImport(batch);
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
    for await (const intent of source.intents(keyVersion)) {
      check();
      const {entityType, entityId, hlc, payload, legacyCarrierIds, referencedCids} = intent;
      const deleted = payload.deleted === true;
      if (entityType === 'book' && !deleted && (payload.bodyManifestCid || payload.catalogCid || !payload.legacyBody ||
          !legacyCarrierIds?.length)) throw Error('client_watch_repack_forbidden');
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
    let cursor: string | undefined, snapshotSeq: string | undefined;
    for (;;) {
      check();
      const page = await api.bootstrap(cursor, snapshotSeq, libraryId);
      if (page.libraryId !== libraryId || (snapshotSeq !== undefined && snapshotSeq !== page.snapshotSeq))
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
    check();
    await source.verifyHead?.();
    check();
    const outcome = await api.migrationActivate({entities, refs, legacyRefs});
    if (outcome.status !== 'active' || outcome.libraryId !== libraryId) throw Error('client_migration_activation_failed');
    activated = true;
    return outcome.status;
  } finally {
    if (!activated) await api.migrationAbort('watch_metadata_incomplete').catch(() => {});
  }
}
