import type {HttpTransport} from '../cloud/types';
import {canonical, cidPattern, hexId, text, utf8, type Envelope} from './crypto';

import {capability, capabilityHeader} from './capability';
export type MigrationState = 'no_library' | 'not_started' | 'migrating' | 'v3_ready' | 'v2_retired';
export type Status = {protocolVersion: 3; accountId: string; libraryId: string | null; headSeq: string;
  retentionFloor: string; activeKeyVersion: number; writable: boolean; migrationState: MigrationState;
  migration?: {retryAfterMillis?: number | null; adoptMode?: 'prune' | 'union'}};
export type Entity = Envelope & {revision: string; lastSeq: string; deleted: boolean};
export type Op = Envelope & {expectedVersion: string; deleted: boolean; referencedCids?: string[]; legacyCarrierIds?: string[]};
export type Applied = {opId: string; status: 'applied' | 'duplicate_applied'; seq: string; newVersion: string};
export type Conflict = {opId: string; status: 'conflict'; currentVersion: string; currentSeq: string; latestEntity: Entity | null};
// The server accepts at most 512 KiB. Leave room for JSON framing.
const maxOpBatchBytes = 480 * 1024;
export function splitOps(ops: Op[]) {
  const batches: Op[][] = [];
  let batch: Op[] = [], size = 10;
  for (const op of ops) {
    const bytes = utf8(canonical(op)).length + 1;
    if (bytes + 10 > maxOpBatchBytes) throw Error('entity_too_large');
    if (size + bytes > maxOpBatchBytes || batch.length >= 64) {
      batches.push(batch);
      batch = [];
      size = 10;
    }
    batch.push(op);
    size += bytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}
export type Provision = {status: 'active' | 'has_v2' | 'has_v1'; libraryId: string | null};
type Credential = {token: string; deviceId: string; appVersionCode?: number};
export type Range = {start: number; end: number; total: number};
export class SyncV3Error extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfterMillis: number | null = null, readonly details: Record<string, unknown> = {}) { super(code); }
}
export const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const pathCid = (value: string) => {
  if (!cidPattern.test(value)) throw Error('invalid_request');
  return value;
};
const legacyPath = (value: string) => {
  if (!hexId.test(value)) throw Error('invalid_request');
  return '/legacy/carriers/' + value;
};
export interface LegacyDescriptor {
  carrierId: string; keyVersion: number; sourceSnapshotId: string | null;
  manifest: {sha256: string; sizeBytes: number}; chunks: {sha256: string; sizeBytes: number}[];
}

export class SyncV3Http {
  private readonly base: string;
  constructor(private readonly transport: HttpTransport, baseUrl: string, private readonly credentials: () => Promise<Credential>) {
    const origin = baseUrl.replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(origin)) throw Error('invalid_sync_origin');
    this.base = origin + '/functions/v1/sync/v3';
  }
  private async send(method: string, path: string, body?: unknown, libraryId?: string, range?: Range) {
    const auth = await this.credentials();
    if (!auth.token || !auth.deviceId) throw Error('auth_required');
    const headers: Record<string, string> = {Authorization: 'Bearer ' + auth.token,
      'X-WatchRSS-Device-Id': auth.deviceId, 'X-WatchRSS-Cloud-Device-Id': auth.deviceId,
      'X-WatchRSS-Platform': 'watch', [capabilityHeader]: capability};
    if (auth.appVersionCode !== undefined) headers['X-WatchRSS-App-Version-Code'] = String(auth.appVersionCode);
    if (libraryId !== undefined) {
      if (!uuid.test(libraryId)) throw Error('invalid_request');
      headers['X-WatchRSS-Library-Id'] = libraryId;
    }
    if (range) {
      if (![range.start, range.end, range.total].every(Number.isSafeInteger) ||
          range.start < 0 || range.end < range.start || range.end >= range.total) throw Error('invalid_range');
      headers.Range = 'bytes=' + range.start + '-' + range.end;
    }
    const encoded = body instanceof Uint8Array ? body : body === undefined ? undefined : utf8(canonical(body));
    if (encoded) headers['Content-Type'] = body instanceof Uint8Array ? 'application/octet-stream' : 'application/json';
    const reply = await this.transport.request({method, url: this.base + path, headers, body: encoded, acceptHttpErrors: true});
    if (reply.status === 426) throw new SyncV3Error(426, 'upgrade_required');
    if (reply.status < 200 || reply.status >= 300) {
      let value;
      try { value = JSON.parse(text(reply.body)).error; } catch {}
      throw new SyncV3Error(reply.status, value?.code ?? 'transport_error', value?.retryAfterMillis ?? null, value?.details ?? {});
    }
    if (range) {
      const contentRange = Object.entries(reply.headers).find(([key]) => key.toLowerCase() === 'content-range')?.[1];
      if (reply.status !== 206 || contentRange !== 'bytes ' + range.start + '-' + range.end + '/' + range.total ||
          reply.body.length !== range.end - range.start + 1) throw Error('invalid_range');
    } else if (reply.status === 206) throw Error('invalid_range');
    return reply;
  }
  private async json<T>(method: string, path: string, body?: unknown, libraryId?: string): Promise<T> {
    return JSON.parse(text((await this.send(method, path, body, libraryId)).body)) as T;
  }
  async status() {
    const reply = await this.json<Status>('GET', '/status');
    if (reply.protocolVersion !== 3 || !uuid.test(reply.accountId) ||
        (reply.libraryId !== null && !uuid.test(reply.libraryId)) ||
        !['no_library','not_started','migrating','v3_ready','v2_retired'].includes(reply.migrationState) ||
        typeof reply.writable !== 'boolean' || !isDecimal(reply.headSeq) || !isDecimal(reply.retentionFloor) ||
        !Number.isInteger(reply.activeKeyVersion) || reply.activeKeyVersion < 1) throw Error('invalid_sync_status');
    return reply;
  }
  provision() { return this.json<Provision>('POST', '/provision', {}); }
  bootstrap(cursor?: string, snapshotSeq?: string, libraryId?: string) {
    if ((cursor !== undefined) !== (snapshotSeq !== undefined) ||
        (snapshotSeq !== undefined && !isDecimal(snapshotSeq))) throw Error('invalid_request');
    return this.json<{libraryId: string; snapshotSeq: string; hasMore: boolean; nextCursor: string | null; entities: Entity[]}>(
      'GET', '/bootstrap?limit=20' + (cursor ? '&cursor=' + encodeURIComponent(cursor) + '&snapshotSeq=' + snapshotSeq : ''), undefined, libraryId);
  }
  updates(after: string, libraryId?: string) {
    if (!isDecimal(after)) throw Error('invalid_request');
    return this.json<{libraryId: string; headSeq: string; hasMore: boolean; nextAfter: string; ops: (Entity & {seq: string})[]}>(
      'GET', '/updates?limit=6&after=' + after, undefined, libraryId);
  }
  private postOps(path: '/ops' | '/migration/import', ops: Op[], libraryId?: string) {
    if (splitOps(ops).length !== 1) throw Error('invalid_op_batch');
    return this.json<{headSeq: string; results: (Applied | Conflict)[]}>('POST', path, {ops}, libraryId);
  }
  ops(libraryId: string, ops: Op[]) { return this.postOps('/ops', ops, libraryId); }
  publicRecent(sourceIds: string[]) {
    if (sourceIds.length > 64) throw Error('invalid_request');
    return this.json<unknown>('POST', '/public/recent', {sourceIds});
  }
  publicItems(sourceId: string, before?: string) {
    return this.json<unknown>('GET', '/public/sources/' + encodeURIComponent(sourceId) + '/items?limit=20' +
      (before ? '&before=' + encodeURIComponent(before) : ''));
  }
  async blob(id: string, range?: Range, libraryId?: string) {
    return (await this.send('GET', '/blobs/' + pathCid(id), undefined, libraryId, range)).body;
  }
  checkBlobs(libraryId: string, cids: string[]) {
    return this.json<{present: {cid: string; wireBytes: number}[]; missing: string[]}>('POST', '/blobs/check', {cids: cids.map(pathCid)}, libraryId);
  }
  putBlob(libraryId: string, id: string, wire: Uint8Array) {
    return this.send('PUT', '/blobs/' + pathCid(id), wire, libraryId);
  }
  legacyDescriptor(id: string, libraryId?: string) { return this.json<LegacyDescriptor>('GET', legacyPath(id), undefined, libraryId); }
  async legacyObject(id: string, digest: string, range?: Range, libraryId?: string) {
    return (await this.send('GET', legacyPath(id) + '/objects/' + pathCid(digest), undefined, libraryId, range)).body;
  }
  migrationHeartbeat(progress: Record<string, number>) {
    return this.json<{status: string}>('POST', '/migration/heartbeat', {progress});
  }
  migrationFence() {
    return this.json<{commitOid: string | null; serverRevision: string; importMode: 'head'; fenceDeadlineMs: number; libraryId: string}>(
      'POST', '/migration/fence', {mode: 'head'});
  }
  migrationImport(ops: Op[]) {
    return this.postOps('/migration/import', ops);
  }
  migrationActivate(expected: {entities: Partial<Record<Op['entityType'], number>>; refs: number; legacyRefs: number}) {
    return this.json<{status: string; libraryId: string}>('POST', '/migration/activate', {expected});
  }
  migrationAbort(reason: string) {
    return this.json<{status: string}>('POST', '/migration/abort', {reason});
  }
  migrationBegin() {
    return this.json<{status: string; driverPlatform?: string; libraryId?: string}>('POST', '/migration/begin', {});
  }
}
