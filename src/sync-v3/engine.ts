import {canonical, hexId, openOp, randomOp, sealOp, type Context, type EntityType} from './crypto';
import {isDecimal, splitOps, SyncV3Error, type Applied, type Conflict, type Entity, type Op, type Status, type SyncV3Http} from './http';
import {cid} from './wrc3';
import {mergeBook, mergeBookmark, mergeBookProgress, mergeChannelCursor, mergeMetadata, mergeNote} from './merge';

export type Payload = Record<string, unknown>;
export type Intent = {
  entityType: EntityType; entityId: string; hlc: string; payload: Payload; expectedVersion: string;
  referencedCids?: string[]; legacyCarrierIds?: string[];
  localProgress?: {payload: Payload; hlc: string};
};
export type Projection = {envelope: Entity; payload: Payload};
const compareSeq = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
export interface SyncStore {
  cursor(): Promise<{libraryId: string; after: string} | undefined>;
  /** Pages are staged. replace atomically publishes the snapshot, prunes clean extras and preserves intents. */
  stage(libraryId: string, snapshotSeq: string, rows: Projection[], first: boolean): Promise<void>;
  replace(libraryId: string, snapshotSeq: string): Promise<void>;
  /** Upsert the rows and cursor in one transaction. Cascade book/channel tombstones to their state rows. */
  apply(libraryId: string, after: string, rows: Projection[]): Promise<void>;
  /** Clear legacy references from stored rows and queued intents without deleting unsynced local content. */
  invalidateLegacy(): Promise<void>;
}
type PullApi = Pick<SyncV3Http, 'bootstrap' | 'updates'>;
export class SyncV3Pull {
  constructor(private readonly ctx: Context, private readonly http: PullApi, private readonly store: SyncStore) {}
  private async rows(entities: Entity[]) {
    if (!Array.isArray(entities) || entities.length > 500) throw Error('invalid_sync_page');
    const rows: Projection[] = [];
    for (const envelope of entities) {
      if (!envelope || !isDecimal(envelope.lastSeq) || !isDecimal(envelope.revision) ||
          typeof envelope.deleted !== 'boolean') throw Error('invalid_sync_entity');
      const payload = await openOp<Payload>(this.ctx, envelope);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          (payload.deleted !== undefined && typeof payload.deleted !== 'boolean') || !!payload.deleted !== envelope.deleted)
        throw Error('invalid_sync_entity');
      rows.push({envelope, payload});
    }
    return rows;
  }
  private async bootstrap(libraryId: string) {
    let cursor: string | undefined, snapshot: string | undefined;
    for (;;) {
      const page = await this.http.bootstrap(cursor, snapshot, libraryId);
      if (page.libraryId !== libraryId) throw new SyncV3Error(409, 'library_changed');
      if (!isDecimal(page.snapshotSeq) || (snapshot !== undefined && snapshot !== page.snapshotSeq))
        throw Error('invalid_sync_page');
      snapshot = page.snapshotSeq;
      await this.store.stage(libraryId, snapshot, await this.rows(page.entities), cursor === undefined);
      if (!page.hasMore) {
        await this.store.replace(libraryId, snapshot);
        return snapshot;
      }
      if (!page.nextCursor || page.nextCursor === cursor) throw Error('invalid_sync_page');
      cursor = page.nextCursor;
    }
  }
  async pull(status: Status) {
    const libraryId = status.libraryId;
    if (!libraryId || status.accountId !== this.ctx.accountId) throw Error('invalid_sync_status');
    try {
      const existing = await this.store.cursor();
      if (existing && existing.libraryId !== libraryId) await this.store.invalidateLegacy();
      let after = existing?.libraryId === libraryId ? existing.after : await this.bootstrap(libraryId);
      let reset = false;
      for (;;) {
        let page;
        try { page = await this.http.updates(after, libraryId); }
        catch (error) {
          if (!(error instanceof SyncV3Error) || error.status !== 410 || reset) throw error;
          after = await this.bootstrap(libraryId);
          reset = true;
          continue;
        }
        if (page.libraryId !== libraryId) throw new SyncV3Error(409, 'library_changed');
        if (!isDecimal(page.nextAfter) || compareSeq(page.nextAfter, after) < 0 ||
            (page.hasMore && page.nextAfter === after)) throw Error('invalid_sync_page');
        const rows = await this.rows(page.ops);
        if (rows.some(({envelope}) => compareSeq(envelope.lastSeq, after) <= 0 ||
            compareSeq(envelope.lastSeq, page.nextAfter) > 0)) throw Error('invalid_sync_page');
        await this.store.apply(libraryId, page.nextAfter, rows);
        after = page.nextAfter;
        if (!page.hasMore) return;
      }
    } catch (error) {
      if (error instanceof SyncV3Error && error.code === 'library_changed') await this.store.invalidateLegacy();
      throw error;
    }
  }
}

export interface ConflictOptions {
  copyId(): Promise<string>;
  preserveDetachedCursorItems?: boolean;
  itemTimes(channelId: string): Promise<Readonly<Record<string, number>>>;
  /** Rebuild the complete reference list from the merged payload, including manifests and segments. */
  references(intent: Intent): Promise<Pick<Intent, 'referencedCids' | 'legacyCarrierIds'>>;
}
export async function resolveConflict(ctx: Context, local: Intent, remote: Conflict, options: ConflictOptions): Promise<Intent | null> {
  const latest = remote.latestEntity;
  if (!latest) {
    if (remote.currentVersion !== '0') throw Error('invalid_conflict');
    return {...local, expectedVersion: '0'};
  }
  if (latest.entityId !== local.entityId || latest.entityType !== local.entityType || latest.revision !== remote.currentVersion)
    throw Error('invalid_conflict');
  const current = await openOp<Payload>(ctx, latest);
  if (!!current.deleted !== latest.deleted) throw Error('invalid_conflict');
  let payload: Payload;
  switch (local.entityType) {
    case 'book_progress':
      payload = mergeBookProgress((local.localProgress?.payload ?? local.payload) as unknown as Parameters<typeof mergeBookProgress>[0],
        current as unknown as Parameters<typeof mergeBookProgress>[0]) as unknown as Payload;
      break;
    case 'channel_cursor':
      payload = mergeChannelCursor(local.payload as unknown as Parameters<typeof mergeChannelCursor>[0],
        current as unknown as Parameters<typeof mergeChannelCursor>[0], await options.itemTimes(local.entityId),options.preserveDetachedCursorItems) as unknown as Payload;
      break;
    case 'note': {
      if (local.payload.deleted || current.deleted) {
        payload = mergeMetadata(local.payload,current,local.hlc,latest.hlc);
        break;
      }
      const {original, copy} = mergeNote(local.payload as typeof current & Parameters<typeof mergeNote>[0],
        current as typeof current & Parameters<typeof mergeNote>[0], local.hlc, latest.hlc,
        local.payload.contentSha256 === current.contentSha256 ? local.entityId : await options.copyId());
      if (copy) return {...local, entityId: copy.noteId, payload: copy, expectedVersion: '0'};
      payload = original;
      break;
    }
    case 'book': {
      type Book = Payload & Parameters<typeof mergeBook>[0];
      payload = mergeBook(local.payload as Book, current as Book, local.hlc, latest.hlc);
      break;
    }
    case 'bookmark': {
      type Bookmark = Payload & Parameters<typeof mergeBookmark>[0];
      payload = mergeBookmark(local.payload as Bookmark, current as Bookmark);
      break;
    }
    default:
      payload = mergeMetadata(local.payload, current, local.hlc, latest.hlc);
  }
  if (canonical(payload) === canonical(current)) return null;
  const localHlc = local.localProgress?.hlc ?? local.hlc;
  const merged = {...local, payload, expectedVersion: latest.revision, hlc: localHlc >= latest.hlc ? localHlc : latest.hlc,
    ...(local.entityType === 'book_progress' ? {localProgress: local.localProgress ?? {payload: local.payload, hlc: local.hlc}} : {})};
  const {referencedCids: _refs, legacyCarrierIds: _legacy, ...withoutOldReferences} = merged;
  return {...withoutOldReferences, ...await options.references(merged)};
}

type WriteApi = Pick<SyncV3Http, 'ops' | 'checkBlobs' | 'putBlob'> & Partial<Pick<SyncV3Http, 'uploadBlobs' | 'setBlobTransport'>>;
export interface Outbox {
  pending(): Promise<Intent[]>;
  /** Build and atomically persist an immutable Op for the intent, for idempotent network retries. */
  prepare(intent: Intent, seal: () => Promise<Op>): Promise<Op>;
  /** Replace the same intent version only. A concurrent edit must stay queued. */
  settled(intent: Intent, retry: Intent | null): Promise<boolean>;
  localBlob(cid: string): Promise<Uint8Array>;
  invalidateLegacy(): Promise<void>;
}
const owners = new Set<EntityType>(['book', 'channel', 'folder']);
export async function flushOps(ctx: Context, http: WriteApi, outbox: Outbox, status: Status, options: ConflictOptions) {
  const libraryId = status.libraryId;
  if (!libraryId || status.accountId !== ctx.accountId) throw Error('invalid_sync_status');
  if (!status.writable) return false;
  if (status.blobTransport) http.setBlobTransport?.(status.blobTransport);
  let wrote = false;
  let pending = (await outbox.pending()).sort((a, b) => Number(owners.has(b.entityType)) - Number(owners.has(a.entityType))).slice(0, 8);
  try {
    for (let attempt = 0; pending.length && attempt <= 3; attempt++) {
      const ops = await Promise.all(pending.map(intent => outbox.prepare(intent, async () => {
        if (!isDecimal(intent.expectedVersion)) throw Error('invalid_request');
        const {entityType, entityId, hlc, payload, expectedVersion} = intent;
        const deleted = payload.deleted === true;
        if (intent.legacyCarrierIds?.some(id => !hexId.test(id))) throw Error('invalid_legacy_reference');
        const route = await randomOp(ctx, {entityType, entityId, hlc, keyVersion: status.activeKeyVersion});
        return {...await sealOp(ctx, route, payload), expectedVersion, deleted,
          ...(!deleted && intent.referencedCids?.length ? {referencedCids: intent.referencedCids} : {}),
          ...(!deleted && intent.legacyCarrierIds?.length ? {legacyCarrierIds: intent.legacyCarrierIds} : {})};
      })));
      const results: (Applied | Conflict)[] = [];
      for (const batch of splitOps(ops)) {
        const refs = [...new Set(batch.flatMap(op => op.referencedCids ?? []))].sort();
        const uploadAll = async (missing: Iterable<string>) => {
          const blobs = new Map<string, Uint8Array>();
          for (const id of missing) {
            if (!refs.includes(id)) throw Error('invalid_blob_reference');
            if (blobs.has(id)) continue;
            const wire = await outbox.localBlob(id);
            if (await cid(ctx, wire) !== id) throw Error('client_chunk_corrupt');
            blobs.set(id, wire);
          }
          if (!blobs.size) return;
          if (http.uploadBlobs) await http.uploadBlobs(libraryId, blobs, true);
          else for (const [id, wire] of blobs) await http.putBlob(libraryId, id, wire);
        };
        for (let i = 0; i < refs.length; i += 64) {
          const slice = refs.slice(i, i + 64);
          const checked = await http.checkBlobs(libraryId, slice);
          if (!Array.isArray(checked.missing) || checked.missing.some(id => !slice.includes(id))) throw Error('invalid_blob_reference');
          await uploadAll(checked.missing);
        }
        const reply = await http.ops(libraryId, batch).catch(async error => {
          if (!(error instanceof SyncV3Error) || error.code !== 'blob_missing' || !Array.isArray(error.details.missingCids) ||
              !error.details.missingCids.length) throw error;
          await uploadAll(error.details.missingCids as string[]);
          return http.ops(libraryId, batch);
        });
        if (!Array.isArray(reply.results) || reply.results.length !== batch.length ||
            reply.results.some((result, i) => result.opId !== batch[i].opId)) throw Error('invalid_sync_results');
        results.push(...reply.results);
      }
      const retry: Intent[] = [];
      for (const [i, result] of results.entries()) {
        const intent = pending[i];
        if (result.status === 'conflict') {
          const merged = await resolveConflict(ctx, intent, result, options);
          const stored = await outbox.settled(intent, merged);
          if (merged && stored) retry.push(merged);
        } else if (result.status === 'applied' || result.status === 'duplicate_applied') {
          wrote = true;
          await outbox.settled(intent, null);
        }
        else throw Error('invalid_sync_results');
      }
      pending = retry;
    }
    if (pending.length) throw new SyncV3Error(409, 'version_conflict');
    return wrote;
  } catch (error) {
    if (error instanceof SyncV3Error && error.code === 'library_changed') await outbox.invalidateLegacy();
    throw error;
  }
}

export type Track = 'v2' | 'v3' | 'fenced';
export type AllowProvision = boolean | (() => Promise<boolean> | boolean);
export async function selectTrack(api: Pick<SyncV3Http, 'status' | 'provision'>, expectedAccount: string,
  allowProvision: AllowProvision = true, accountWritable?: boolean) {
  let status = await api.status();
  if (status.accountId !== expectedAccount) throw Error('cloud_account_busy');
  if (status.migrationState === 'no_library') {
    if (accountWritable === false) return {track: 'read_only', status} as const;
    const allowed = typeof allowProvision === 'function' ? await allowProvision() : allowProvision;
    if (!allowed) return {track: accountWritable ? 'v2' : 'read_only', status} as const;
    const provision = await api.provision();
    if (provision.status === 'has_v1' || provision.status === 'has_v2') return {track: 'v2', status} as const;
    if (provision.status !== 'active') throw Error('invalid_sync_provision');
    status = await api.status();
    if (status.accountId !== expectedAccount || !status.libraryId || status.libraryId !== provision.libraryId)
      throw Error('invalid_sync_provision');
  }
  switch (status.migrationState) {
    case 'v3_ready': case 'v2_retired': return {track: 'v3', status} as const;
    case 'migrating': return {track: 'fenced', status} as const;
    case 'not_started': return {track: 'v2', status} as const;
    case 'no_library': throw Error('invalid_sync_provision');
  }
}
