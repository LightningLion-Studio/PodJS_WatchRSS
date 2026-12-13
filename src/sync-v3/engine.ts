import {canonical, hexId, openOp, planes, randomOp, sealOp, utf8, type Context, type EntityType} from './crypto';
import {isDecimal, splitOps, SyncV3Error, type Applied, type Conflict, type Entity, type Op, type Status, type SyncV3Http} from './http';
import {compactTombstone, overlayUnknown} from './business-model';
import {maxHlc, maxRemoteHlcDriftMs, parseHlc, parseHlcMs} from './hlc';
import {cid} from './wrc3';
import {mergeBook, mergeBookmark, mergeBookProgress, mergeChannelCursor, mergeMetadata, mergeNote} from './merge';

export type Payload = Record<string, unknown>;
export type Intent = {
  entityType: EntityType; entityId: string; hlc: string; payload: Payload; expectedVersion: string;
  referencedCids?: string[]; legacyCarrierIds?: string[];
  /** Local-only ancestor. Never include it in the encrypted wire payload. */
  baseContentHash?: string;
  localProgress?: {payload: Payload; hlc: string};
  /** Device time before outbox HLC calibration. Never part of the wire payload. */
  localReadAt?: number;
};
export type Projection = {envelope: Entity; payload: Payload};
export type PullQuarantineRecord = {
  entityType: EntityType; entityId: string; revision: string; reason: string; updatedAt: number;
  envelope?: Entity;
};
export type PullPageMeta = {
  quarantined?: PullQuarantineRecord[];
  resolved?: {entityType: EntityType; entityId: string}[];
  remoteHlcs?: string[];
  nowMs?: number;
  keyRingVersion?: number;
};
export type OutboxQuarantineRecord = {
  entityType: EntityType; entityId: string; reason: string; updatedAt: number; intent: Intent;
  attempts?: number; nextRetryAt?: number; appVersion?: string;
};
export type PublishErrorKind = 'batch_retryable' | 'quota_exceeded' | 'poison';
const compareSeq = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
const maxTombstonePlainBytes = 496;
const poisonErrorMessages = new Set([
  'entity_too_large', 'invalid_request', 'invalid_legacy_reference', 'invalid_conflict',
  'invalid_blob_reference', 'client_non_canonical', 'client_chunk_corrupt',
  'client_key_unavailable', 'client_aead_invalid', 'client_progress_exception_limit',
  'client_cursor_exception_limit', 'client_state_limit', 'client_blob_unavailable',
  'invalid_chapter_count', 'payload_too_large',
]);
export function classifyPublishError(error: unknown): PublishErrorKind {
  if (error instanceof SyncV3Error) {
    if (error.status === 507 || error.code === 'quota_exceeded') return 'quota_exceeded';
    if (error.status === 413 || error.code === 'payload_too_large' || error.code === 'entity_too_large') return 'poison';
    if (error.status === 402 || error.status === 403 || error.status === 404 ||
        error.code === 'clock_skew_exceeded' || error.code === 'library_changed' ||
        error.code === 'version_conflict' || error.code === 'feature_disabled' ||
        error.code === 'disabled' || error.code === 'transport_error' ||
        error.code === 'blob_missing' || error.code === 'upgrade_required' ||
        error.code === 'membership_required' || error.code === 'rate_limited') return 'batch_retryable';
    if (error.status === 400 || error.status === 422) return 'poison';
    return 'batch_retryable';
  }
  if (error instanceof TypeError) return 'poison';
  if (error instanceof Error && poisonErrorMessages.has(error.message)) return 'poison';
  return 'batch_retryable';
}
const errorReason = (error: unknown) => error instanceof Error ? error.message : String(error);
const isQuotaExempt = (intent: Intent) => planes[intent.entityType] === 'state' || intent.payload.deleted === true;
async function calibrateClockOffset(
  target: {setServerClockOffsetMs?(offsetMs: number): Promise<void>},
  serverTimeMs: unknown,
  nowMs: number,
) {
  if (typeof serverTimeMs === 'number' && Number.isFinite(serverTimeMs) && serverTimeMs > 0) {
    await target.setServerClockOffsetMs?.(Math.trunc(serverTimeMs - nowMs));
  }
}

export interface SyncStore {
  cursor(): Promise<{libraryId: string; after: string} | undefined>;
  /** Pages are staged. replace atomically publishes the snapshot, prunes clean extras and preserves intents. */
  stage(libraryId: string, snapshotSeq: string, rows: Projection[], first: boolean, meta?: PullPageMeta): Promise<void>;
  replace(libraryId: string, snapshotSeq: string, options?: {preserveLocal?: boolean}): Promise<void>;
  /** Upsert the rows, quarantine updates, HLC and cursor in one transaction. Cascade book/channel tombstones to their state rows. */
  apply(libraryId: string, after: string, rows: Projection[], meta?: PullPageMeta): Promise<void>;
  /** Clear legacy references from stored rows and queued intents without deleting unsynced local content. */
  invalidateLegacy(): Promise<void>;
  quarantine?(records: PullQuarantineRecord[]): Promise<void>;
  quarantined?(): Promise<PullQuarantineRecord[]>;
  clearQuarantine?(keys: {entityType: EntityType; entityId: string}[]): Promise<void>;
  observeHlc?(remoteHlc: string): Promise<boolean>;
  getKeyRingVersion?(): Promise<number | undefined>;
  setKeyRingVersion?(version: number): Promise<void>;
  setServerClockOffsetMs?(offsetMs: number): Promise<void>;
}
type PullApi = Pick<SyncV3Http, 'bootstrap' | 'updates'>;
export class SyncV3Pull {
  private lastKeyVersion?: number;
  readonly skippedTypes = new Map<string, number>();
  constructor(private readonly ctx: Context, private readonly http: PullApi, private readonly store: SyncStore,
    private readonly now: () => number = Date.now) {}
  private async openEntity(envelope: Entity): Promise<Projection> {
    if (!envelope || !isDecimal(envelope.lastSeq) || !isDecimal(envelope.revision) ||
        typeof envelope.deleted !== 'boolean') throw Error('invalid_sync_entity');
    const payload = await openOp<Payload>(this.ctx, envelope);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        (payload.deleted !== undefined && typeof payload.deleted !== 'boolean') || !!payload.deleted !== envelope.deleted)
      throw Error('invalid_sync_entity');
    return {envelope, payload};
  }
  private async rows(entities: Entity[], seqBounds?: {after: string; nextAfter: string}) {
    if (!Array.isArray(entities) || entities.length > 500) throw Error('invalid_sync_page');
    const rows: Projection[] = [];
    const quarantined: PullQuarantineRecord[] = [];
    const resolved: {entityType: EntityType; entityId: string}[] = [];
    for (const envelope of entities) {
      if (!envelope || typeof envelope !== 'object' || typeof envelope.entityType !== 'string' ||
          typeof envelope.entityId !== 'string') throw Error('invalid_sync_page');
      if (seqBounds && isDecimal(envelope.lastSeq) &&
          (compareSeq(envelope.lastSeq, seqBounds.after) <= 0 || compareSeq(envelope.lastSeq, seqBounds.nextAfter) > 0)) {
        throw Error('invalid_sync_page');
      }
      if (!Object.hasOwn(planes, envelope.entityType)) {
        const count = this.skippedTypes.get(envelope.entityType);
        if (count !== undefined || this.skippedTypes.size < 16)
          this.skippedTypes.set(envelope.entityType, Math.min(65535, (count ?? 0) + 1));
        continue;
      }
      try {
        const projection = await this.openEntity(envelope);
        rows.push(projection);
        resolved.push({entityType: envelope.entityType, entityId: envelope.entityId});
      } catch (error) {
        quarantined.push({
          entityType: envelope.entityType,
          entityId: envelope.entityId,
          revision: isDecimal(envelope.revision) ? envelope.revision : '0',
          reason: errorReason(error),
          updatedAt: this.now(),
          envelope,
        });
      }
    }
    return {rows, quarantined, resolved};
  }
  private async retryQuarantined(libraryId: string, after: string, activeKeyVersion: number) {
    const persistedVersion = this.store.getKeyRingVersion ? await this.store.getKeyRingVersion() : this.lastKeyVersion;
    const keyRingChanged = persistedVersion !== undefined && persistedVersion !== activeKeyVersion;
    const items = this.store.quarantined ? await this.store.quarantined() : [];
    const recovered: Projection[] = [];
    const cleared: {entityType: EntityType; entityId: string}[] = [];
    for (const item of items) {
      const env = item.envelope;
      if (!Object.hasOwn(planes, item.entityType)) {
        cleared.push({entityType:item.entityType, entityId:item.entityId});
        continue;
      }
      if (!env) continue;
      const keyAvailable = item.reason === 'client_key_unavailable' && !!await this.ctx.readKey(env.keyVersion);
      if (!keyRingChanged && !keyAvailable) continue;
      try {
        recovered.push(await this.openEntity(env));
        cleared.push({entityType: item.entityType, entityId: item.entityId});
      } catch {
        // Still quarantined until a newer revision or valid key arrives.
      }
    }
    if (cleared.length) {
      await this.store.apply(libraryId, after, recovered, {
        resolved: cleared,
        remoteHlcs: recovered.map(r => r.envelope.hlc),
        nowMs: this.now(),
        keyRingVersion: activeKeyVersion,
      });
    } else if (persistedVersion !== activeKeyVersion) {
      await this.store.setKeyRingVersion?.(activeKeyVersion);
    }
    this.lastKeyVersion = activeKeyVersion;
  }
  private async bootstrap(libraryId: string, preserveLocal = false) {
    let cursor: string | undefined, snapshot: string | undefined;
    for (;;) {
      const page = await this.http.bootstrap(cursor, snapshot, libraryId);
      if (page.libraryId !== libraryId) throw new SyncV3Error(409, 'library_changed');
      if (!isDecimal(page.snapshotSeq) || (snapshot !== undefined && snapshot !== page.snapshotSeq))
        throw Error('invalid_sync_page');
      snapshot = page.snapshotSeq;
      const {rows, quarantined, resolved} = await this.rows(page.entities);
      await this.store.stage(libraryId, snapshot, rows, cursor === undefined, {
        quarantined,
        resolved,
        remoteHlcs: rows.map(r => r.envelope.hlc),
        nowMs: this.now(),
      });
      if (!page.hasMore) {
        await this.store.replace(libraryId, snapshot, {preserveLocal});
        return snapshot;
      }
      if (!page.nextCursor || page.nextCursor === cursor) throw Error('invalid_sync_page');
      cursor = page.nextCursor;
    }
  }
  async pull(status: Status) {
    const libraryId = status.libraryId;
    if (!libraryId || status.accountId !== this.ctx.accountId) throw Error('invalid_sync_status');
    await calibrateClockOffset(this.store, status.serverTimeMs, this.now());
    try {
      const existing = await this.store.cursor();
      if (existing && existing.libraryId !== libraryId) await this.store.invalidateLegacy();
      let after = existing?.libraryId === libraryId
        ? existing.after
        : await this.bootstrap(libraryId, false);
      let reset = false;
      for (;;) {
        let page;
        try { page = await this.http.updates(after, libraryId); }
        catch (error) {
          if (!(error instanceof SyncV3Error) || error.status !== 410 || reset) throw error;
          after = await this.bootstrap(libraryId, false);
          reset = true;
          continue;
        }
        if (page.libraryId !== libraryId) throw new SyncV3Error(409, 'library_changed');
        if (!isDecimal(page.nextAfter)) throw Error('invalid_sync_page');
        const seqRolledBack =
          (isDecimal(page.headSeq) && compareSeq(page.headSeq, after) < 0) ||
          compareSeq(page.nextAfter, after) < 0;
        if (seqRolledBack) {
          if (reset) throw Error('invalid_sync_page');
          after = await this.bootstrap(libraryId, true);
          reset = true;
          continue;
        }
        if (page.hasMore && page.nextAfter === after) throw Error('invalid_sync_page');
        const {rows, quarantined, resolved} = await this.rows(page.ops, {after, nextAfter: page.nextAfter});
        await this.store.apply(libraryId, page.nextAfter, rows, {
          quarantined,
          resolved,
          remoteHlcs: rows.map(r => r.envelope.hlc),
          nowMs: this.now(),
        });
        after = page.nextAfter;
        if (!page.hasMore) {
          await this.retryQuarantined(libraryId, after, status.activeKeyVersion);
          return;
        }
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
export async function resolveConflictIntents(ctx: Context, local: Intent, remote: Conflict, options: ConflictOptions, outbox?: Pick<Outbox, 'isOwnNoteCommit'>): Promise<Intent[]> {
  const latest = remote.latestEntity;
  if (!latest) {
    if (remote.currentVersion !== '0') throw Error('invalid_conflict');
    return [compactTombstone({...local, expectedVersion: '0'})];
  }
  if (latest.entityId !== local.entityId || latest.entityType !== local.entityType || latest.revision !== remote.currentVersion ||
      typeof latest.deleted !== 'boolean')
    throw Error('invalid_conflict');
  const current = await openOp<Payload>(ctx, latest);
  if (!current || typeof current !== 'object' || Array.isArray(current) ||
      (current.deleted !== undefined && typeof current.deleted !== 'boolean') || !!current.deleted !== latest.deleted)
    throw Error('invalid_conflict');
  const localHlc = local.localProgress?.hlc ?? local.hlc;
  const mergedHlc = maxHlc(localHlc, latest.hlc);
  const finalize = async (candidate: Intent): Promise<Intent> => {
    const compacted = compactTombstone(candidate);
    const {referencedCids: _refs, legacyCarrierIds: _legacy, ...withoutOldReferences} = compacted;
    if (compacted.payload.deleted === true) return withoutOldReferences;
    return {...withoutOldReferences, ...await options.references(compacted)};
  };
  let payload: Payload;
  switch (local.entityType) {
    case 'book_progress':
    case 'channel_cursor':
      if (local.payload.deleted || current.deleted) {
        payload = mergeMetadata(local.payload, current, local.hlc, latest.hlc);
        break;
      }
      if (local.entityType === 'channel_cursor') {
        payload = mergeChannelCursor(local.payload as unknown as Parameters<typeof mergeChannelCursor>[0],
          current as unknown as Parameters<typeof mergeChannelCursor>[0],
          await options.itemTimes(local.entityId), options.preserveDetachedCursorItems ?? true) as unknown as Payload;
        break;
      }
      payload = mergeBookProgress((local.localProgress?.payload ?? local.payload) as unknown as Parameters<typeof mergeBookProgress>[0],
        current as unknown as Parameters<typeof mergeBookProgress>[0]) as unknown as Payload;
      break;
    case 'note': {
      const {baseContentHash, ...intent} = local;
      // The previous write may have succeeded just before transport failure
      // or a concurrent edit. Only the authenticated original op proves this.
      const hash = current.contentSha256;
      if (!latest.deleted && !local.payload.deleted && typeof hash === 'string' &&
          await outbox?.isOwnNoteCommit?.(local,latest,hash)) {
        return [await finalize(overlayUnknown({...local,expectedVersion:latest.revision,
          baseContentHash:hash,hlc:mergedHlc},current))];
      }
      const {original, copy} = mergeNote(
        local.payload as typeof current & Parameters<typeof mergeNote>[0],
        current as typeof current & Parameters<typeof mergeNote>[0],
        local.hlc, latest.hlc, local.entityId, baseContentHash,
      );
      const out: Intent[] = [];
      if (copy) {
        const noteId = await options.copyId();
        out.push(await finalize(overlayUnknown({
          ...intent, entityId: noteId, payload: {...copy,noteId}, expectedVersion: '0', hlc: mergedHlc,
        }, current, local.payload)));
      }
      const origIntent = overlayUnknown({
        ...local, payload: original, expectedVersion: latest.revision, hlc: mergedHlc,
      }, current, local.payload);
      if (canonical(origIntent.payload) !== canonical(current)) {
        out.push(await finalize(origIntent));
      }
      return out;
    }
    case 'book': {
      type Book = Payload & Parameters<typeof mergeBook>[0];
      payload = mergeBook(local.payload as Book, current as Book, local.hlc, latest.hlc);
      break;
    }
    case 'bookmark': {
      type Bookmark = Payload & Parameters<typeof mergeBookmark>[0];
      payload = mergeBookmark(local.payload as Bookmark, current as Bookmark, local.hlc, latest.hlc);
      break;
    }
    default:
      payload = mergeMetadata(local.payload, current, local.hlc, latest.hlc);
  }
  const merged = overlayUnknown({
    ...local, payload, expectedVersion: latest.revision, hlc: mergedHlc,
    ...(local.entityType === 'book_progress' ? {localProgress: local.localProgress ?? {payload: local.payload, hlc: local.hlc}} : {}),
  }, current, local.payload);
  if (canonical(merged.payload) === canonical(current)) return [];
  return [await finalize(merged)];
}
export async function resolveConflict(ctx: Context, local: Intent, remote: Conflict, options: ConflictOptions): Promise<Intent | null> {
  const intents = await resolveConflictIntents(ctx, local, remote, options);
  return intents[0] ?? null;
}

type WriteApi = Pick<SyncV3Http, 'ops' | 'checkBlobs' | 'putBlob'> & Partial<Pick<SyncV3Http, 'uploadBlobs' | 'setBlobTransport'>>;
export interface Outbox {
  isOwnNoteCommit?(intent: Intent, latest: Entity, hash: string): Promise<boolean>;
  pending(nowMs?: number): Promise<Intent[]>;
  pendingQuotaExempt?(nowMs?: number): Promise<Intent[]>;
  deferQuotaRejected?(intents: readonly Intent[], nowMs?: number): Promise<void>;
  /** Build and atomically persist an immutable Op for the intent, for idempotent network retries. */
  prepare(intent: Intent, seal: () => Promise<Op>): Promise<Op>;
  /** Replace the same intent version only. A concurrent edit must stay queued. */
  settled(intent: Intent, retry: Intent | null): Promise<boolean>;
  queue?(intent: Intent): Promise<void>;
  quarantineIntent?(intent: Intent, reason: string, nowMs?: number): Promise<boolean>;
  observeHlc?(remoteHlc: string): Promise<boolean>;
  setServerClockOffsetMs?(offsetMs: number): Promise<void>;
  nextHlc?(device: string, nowMs?: number): Promise<string>;
  localBlob(cid: string): Promise<Uint8Array>;
  invalidateLegacy(): Promise<void>;
}
const owners = new Set<EntityType>(['book', 'channel', 'folder']);
export async function flushOps(ctx: Context, http: WriteApi, outbox: Outbox, status: Status, options: ConflictOptions,
  now: () => number = Date.now) {
  const libraryId = status.libraryId;
  if (!libraryId || status.accountId !== ctx.accountId) throw Error('invalid_sync_status');
  await calibrateClockOffset(outbox, status.serverTimeMs, now());
  if (!status.writable) return false;
  if (status.blobTransport) http.setBlobTransport?.(status.blobTransport);
  let wrote = false;
  let quotaExceeded = false;
  const sortOwners = (list: Intent[]) => [...list].sort((a, b) => Number(owners.has(b.entityType)) - Number(owners.has(a.entityType)));
  const intentKey = (intent: Intent) => `${intent.entityType}:${intent.entityId}`;
  const allPending = sortOwners(await outbox.pending(now()));
  let pending = allPending.slice(0, 8);
  const attemptedExempt = new Set<string>();
  let extraExemptChecked = false;
  const deferQuota = async (intents: readonly Intent[]) => {
    const nonExempt = intents.filter(intent => !isQuotaExempt(intent));
    if (nonExempt.length) await outbox.deferQuotaRejected?.(nonExempt, now());
  };
  const quarantine = async (intent: Intent, error: unknown) => {
    await outbox.quarantineIntent?.(intent, errorReason(error), now());
  };
  try {
    for (let attempt = 0; pending.length && attempt <= 4; attempt++) {
      const candidates = quotaExceeded ? pending.filter(isQuotaExempt) : pending;
      if (!candidates.length) {
        if (quotaExceeded && !extraExemptChecked) {
          extraExemptChecked = true;
          const extraSource = outbox.pendingQuotaExempt
            ? await outbox.pendingQuotaExempt(now())
            : allPending.slice(8).filter(isQuotaExempt);
          const extra = sortOwners(extraSource.filter(intent => isQuotaExempt(intent) && !attemptedExempt.has(intentKey(intent)))).slice(0, 8);
          if (extra.length) { pending = extra; continue; }
        }
        return wrote;
      }
      const prepared: {intent: Intent; op: Op}[] = [];
      for (const intent of candidates) {
        if (isQuotaExempt(intent)) attemptedExempt.add(intentKey(intent));
        try {
          const op = await outbox.prepare(intent, async () => {
            if (!isDecimal(intent.expectedVersion)) throw Error('invalid_request');
            if (intent.payload.deleted !== undefined && typeof intent.payload.deleted !== 'boolean') throw Error('invalid_request');
            const effective = compactTombstone(intent);
            const {entityType, entityId, hlc, payload, expectedVersion} = effective;
            const deleted = payload.deleted === true;
            if (deleted && utf8(canonical(payload)).length > maxTombstonePlainBytes) throw Error('entity_too_large');
            if (effective.legacyCarrierIds?.some(id => !hexId.test(id))) throw Error('invalid_legacy_reference');
            const route = await randomOp(ctx, {entityType, entityId, hlc, keyVersion: status.activeKeyVersion});
            return {...await sealOp(ctx, route, payload), expectedVersion, deleted,
              ...(!deleted && effective.referencedCids?.length ? {referencedCids: effective.referencedCids} : {}),
              ...(!deleted && effective.legacyCarrierIds?.length ? {legacyCarrierIds: effective.legacyCarrierIds} : {})};
          });
          prepared.push({intent, op});
        } catch (error) {
          const kind = classifyPublishError(error);
          if (kind === 'poison') {
            await quarantine(intent, error);
            continue;
          }
          if (kind === 'quota_exceeded') {
            quotaExceeded = true;
            await deferQuota([intent]);
            if (!isQuotaExempt(intent)) continue;
          }
          throw error;
        }
      }
      if (!prepared.length) {
        if (quotaExceeded && !extraExemptChecked) {
          extraExemptChecked = true;
          const extraSource = outbox.pendingQuotaExempt
            ? await outbox.pendingQuotaExempt(now())
            : allPending.slice(8).filter(isQuotaExempt);
          const extra = sortOwners(extraSource.filter(intent => isQuotaExempt(intent) && !attemptedExempt.has(intentKey(intent)))).slice(0, 8);
          if (extra.length) { pending = extra; continue; }
        }
        return wrote;
      }
      const pairs: {intent: Intent; result: Applied | Conflict}[] = [];
      const submitItems = async (items: {intent: Intent; op: Op}[]) => {
        if (!items.length) return;
        const active = [...items];
        const uploadAll = async (missing: Iterable<string>, current: {intent: Intent; op: Op}[]) => {
          const allowedRefs = new Set(current.flatMap(entry => entry.op.referencedCids ?? []));
          const blobs = new Map<string, Uint8Array>();
          const poisoned = new Set<{intent: Intent; op: Op}>();
          for (const id of missing) {
            if (!allowedRefs.has(id)) throw Error('invalid_blob_reference');
            if (blobs.has(id)) continue;
            try {
              const wire = await outbox.localBlob(id);
              if (await cid(ctx, wire) !== id) throw Error('client_chunk_corrupt');
              blobs.set(id, wire);
            } catch (error) {
              if (classifyPublishError(error) !== 'poison') throw error;
              for (const entry of current) {
                if (entry.op.referencedCids?.includes(id) && !poisoned.has(entry)) {
                  poisoned.add(entry);
                  await quarantine(entry.intent, error);
                }
              }
            }
          }
          if (poisoned.size) {
            for (const entry of poisoned) {
              const idx = active.indexOf(entry);
              if (idx >= 0) active.splice(idx, 1);
            }
            const remainingRefs = new Set(active.flatMap(entry => entry.op.referencedCids ?? []));
            for (const id of [...blobs.keys()]) if (!remainingRefs.has(id)) blobs.delete(id);
          }
          if (!blobs.size) return;
          if (http.uploadBlobs) await http.uploadBlobs(libraryId, blobs, true);
          else for (const [id, wire] of blobs) await http.putBlob(libraryId, id, wire);
        };
        const refs = [...new Set(active.flatMap(entry => entry.op.referencedCids ?? []))].sort();
        for (let i = 0; i < refs.length; i += 64) {
          const slice = refs.slice(i, i + 64);
          try {
            const checked = await http.checkBlobs(libraryId, slice);
            if (!Array.isArray(checked.missing) || checked.missing.some(id => !slice.includes(id))) throw Error('invalid_blob_reference');
            await uploadAll(checked.missing, active);
          } catch (error) {
            const kind = classifyPublishError(error);
            if (kind === 'quota_exceeded') {
              quotaExceeded = true;
              await deferQuota(active.map(entry => entry.intent));
              const exemptOnly = active.filter(entry => isQuotaExempt(entry.intent));
              if (exemptOnly.length && exemptOnly.length < active.length) {
                await submitItems(exemptOnly);
              }
              return;
            }
            throw error;
          }
        }
        if (!active.length) return;
        const batchOps = active.map(entry => entry.op);
        try {
          const reply = await http.ops(libraryId, batchOps).catch(async error => {
            if (!(error instanceof SyncV3Error) || error.code !== 'blob_missing' || !Array.isArray(error.details.missingCids) ||
                !error.details.missingCids.length) throw error;
            await uploadAll(error.details.missingCids as string[], active);
            if (!active.length) return {headSeq: '0', results: [] as (Applied | Conflict)[]};
            return http.ops(libraryId, active.map(entry => entry.op));
          });
          if (!active.length) return;
          if (!Array.isArray(reply.results) || reply.results.length !== active.length ||
              reply.results.some((result, i) => result.opId !== active[i].op.opId)) throw Error('invalid_sync_results');
          for (let i = 0; i < active.length; i++) pairs.push({intent: active[i].intent, result: reply.results[i]});
        } catch (error) {
          if (error instanceof SyncV3Error && error.code === 'clock_skew_exceeded') {
            const serverTimeMs = error.details.serverTimeMs;
            const nowMs = now();
            await calibrateClockOffset(outbox, serverTimeMs, nowMs);
            if (typeof serverTimeMs === 'number' && Number.isFinite(serverTimeMs) && outbox.nextHlc) {
              for (const entry of active) {
                if (parseHlcMs(entry.intent.hlc) > serverTimeMs + maxRemoteHlcDriftMs) {
                  const device = parseHlc(entry.intent.hlc)?.device ?? 'watch';
                  const freshHlc = await outbox.nextHlc(device, nowMs);
                  const updatedPayload = entry.intent.entityType === 'bookmark'
                    ? {...entry.intent.payload, updatedHlc: freshHlc}
                    : entry.intent.payload;
                  await outbox.settled(entry.intent, {...entry.intent, hlc: freshHlc, payload: updatedPayload});
                }
              }
            }
            throw error;
          }
          const kind = classifyPublishError(error);
          if (kind === 'quota_exceeded') {
            quotaExceeded = true;
            await deferQuota(active.map(entry => entry.intent));
            const exemptOnly = active.filter(entry => isQuotaExempt(entry.intent));
            if (exemptOnly.length && exemptOnly.length < active.length) {
              await submitItems(exemptOnly);
            }
            return;
          }
          if (kind === 'poison') {
            if (active.length === 1) {
              await quarantine(active[0].intent, error);
              return;
            }
            for (const single of active) await submitItems([single]);
            return;
          }
          throw error;
        }
      };
      const opBatches = splitOps(prepared.map(entry => entry.op));
      let offset = 0;
      for (const batch of opBatches) {
        const chunk = prepared.slice(offset, offset + batch.length);
        offset += batch.length;
        await submitItems(chunk);
      }
      const retry: Intent[] = [];
      for (const {intent, result} of pairs) {
        if (result.status === 'conflict') {
          if (result.latestEntity) await outbox.observeHlc?.(result.latestEntity.hlc);
          let resolved: Intent[];
          try {
            resolved = await resolveConflictIntents(ctx, intent, result, options, outbox);
          } catch (error) {
            if (classifyPublishError(error) === 'poison') {
              await quarantine(intent, error);
              continue;
            }
            throw error;
          }
          if (!resolved.length) {
            await outbox.settled(intent, null);
          } else if (resolved.length === 1) {
            const stored = await outbox.settled(intent, resolved[0]);
            if (stored) retry.push(resolved[0]);
          } else {
            const primaryIdx = resolved.findIndex(r => r.entityId === intent.entityId);
            const primary = primaryIdx >= 0 ? resolved[primaryIdx] : resolved[resolved.length - 1];
            const extras = resolved.filter(r => r !== primary);
            for (const extra of extras) {
              await outbox.queue?.(extra);
              retry.push(extra);
            }
            const stored = await outbox.settled(intent, primary);
            if (stored) retry.push(primary);
          }
        } else if (result.status === 'applied' || result.status === 'duplicate_applied') {
          wrote = true;
          await outbox.settled(intent, null);
        }
        else throw Error('invalid_sync_results');
      }
      pending = retry;
      if (!pending.length && quotaExceeded && !extraExemptChecked) {
        extraExemptChecked = true;
        const extraSource = outbox.pendingQuotaExempt
          ? await outbox.pendingQuotaExempt(now())
          : allPending.slice(8).filter(isQuotaExempt);
        pending = sortOwners(extraSource.filter(intent => isQuotaExempt(intent) && !attemptedExempt.has(intentKey(intent)))).slice(0, 8);
      }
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
