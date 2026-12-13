import {bytesToBase64} from '@podjs/framework/bytes';
import type {HttpTransport} from '../cloud/types';
import {watchAppVersion} from '../core/app-version';
import {canonical, cidPattern, text, utf8, view, type Envelope} from './crypto';

import {watchSyncHeaders, revision, revisionHeader} from './capability';
export type MigrationState = 'no_library' | 'not_started' | 'migrating' | 'v3_ready' | 'v2_retired';
export type BlobTransport = {
  directUpload: boolean; directDownload: boolean;
  maxIntentBatch: number; maxDownloadBatch: number; presignTtlSeconds: number;
};
export type Status = {protocolVersion: 3; accountId: string; libraryId: string | null; headSeq: string;
  retentionFloor: string; activeKeyVersion: number; naturalIdKeyVersion?: number; writable: boolean; migrationState: MigrationState;
  serverTimeMs?: number; migrationIntegrity?: number;
  migration?: {retryAfterMillis?: number | null; adoptMode?: 'prune' | 'union'}; blobTransport?: BlobTransport};
export type ReportCorruptResult = {
  cid: string;
  status: 'verified' | 'reverted' | 'stale' | 'uploading' | 'not_found';
  wireBytes: number;
};
export type DirectUploadTarget = {method: string; url: string; headers: Record<string, string>};
export type UploadIntentBlob = {cid: string; blobKind: number; wireBytes: number; contentMd5: string};
export type UploadIntentItem =
  | {cid: string; status: 'stored'; wireBytes: number}
  | {cid: string; status: 'upload'; wireBytes: number; uploadToken: string; expiresAt: string; upload: DirectUploadTarget};
export type CommitBlob = {cid: string; uploadToken: string};
export type CommitResult = {cid: string; status: 'stored'; wireBytes: number} | {cid: string; status: 'missing'};
export type DownloadUrlItem =
  | {cid: string; wireBytes: number; mode: 'direct'; expiresAt: string; url: string; headers?: Record<string, string>}
  | {cid: string; wireBytes: number; mode: 'proxy'};
export type Entity = Envelope & {revision: string; lastSeq: string; deleted: boolean};
export type Op = Envelope & {expectedVersion: string; deleted: boolean; referencedCids?: string[]; legacyCarrierIds?: string[]};
export type Applied = {opId: string; status: 'applied' | 'duplicate_applied'; seq: string; newVersion: string};
export type Conflict = {opId: string; status: 'conflict'; currentVersion: string; currentSeq: string; latestEntity: Entity | null};
// The server accepts at most 512 KiB. Leave room for JSON framing.
const maxOpBatchBytes = 480 * 1024;
export const defaultBootstrapLimit = 200;
export const defaultBootstrapMaxBytes = 262_144;
export const defaultUpdatesLimit = 100;
export const defaultUpdatesMaxBytes = 262_144;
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
type Credential = {token: string; deviceId: string; appVersionCode?: number; appVersion?: string};
export type Range = {start: number; end: number; total: number};
export class SyncV3Error extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfterMillis: number | null = null, readonly details: Record<string, unknown> = {}) { super(code); }
}
export const isDecimal = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const badReq = () => Error('invalid_request');
const badRange = () => Error('invalid_range');
const badStatus = () => Error('invalid_sync_status');
export const pathCid = (value: string) => {
  if (!cidPattern.test(value)) throw badReq();
  return value;
};
export interface LegacyDescriptor {
  carrierId: string; keyVersion: number; sourceSnapshotId: string | null;
  manifest: {sha256: string; sizeBytes: number}; chunks: {sha256: string; sizeBytes: number}[];
}

const md5S = [7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21];
let md5K: Int32Array | undefined;
export function md5Base64(data: Uint8Array): string {
  if (!md5K) {
    md5K = new Int32Array(64);
    for (let i = 0; i < 64; i++) md5K[i] = (Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;
  }
  const len = data.length, rem = len & 63, pad = rem < 56 ? 64 : 128;
  const tail = new Uint8Array(pad);
  tail.set(data.subarray(len - rem));
  tail[rem] = 0x80;
  const tv = view(tail);
  tv.setUint32(pad - 8, (len << 3) >>> 0, true);
  tv.setUint32(pad - 4, (len >>> 29) >>> 0, true);
  let a = 0x67452301, b = -0x10325477, c = -0x67452302, d = 0x10325476;
  const x = new Int32Array(16);
  const block = (src: Uint8Array, off: number) => {
    for (let i = 0; i < 16; i++) {
      const j = off + (i << 2);
      x[i] = src[j] | (src[j + 1] << 8) | (src[j + 2] << 16) | (src[j + 3] << 24);
    }
    let aa = a, bb = b, cc = c, dd = d;
    for (let i = 0; i < 64; i++) {
      const q = i >> 4;
      const f = q < 1 ? (bb & cc) | (~bb & dd) : q < 2 ? (dd & bb) | (~dd & cc) : q < 3 ? bb ^ cc ^ dd : cc ^ (bb | ~dd);
      const g = q < 1 ? i : q < 2 ? (5 * i + 1) & 15 : q < 3 ? (3 * i + 5) & 15 : (7 * i) & 15;
      const s = md5S[(q << 2) | (i & 3)];
      const t = (aa + f + md5K![i] + x[g]) | 0;
      aa = dd; dd = cc; cc = bb;
      bb = (bb + ((t << s) | (t >>> (32 - s)))) | 0;
    }
    a = (a + aa) | 0; b = (b + bb) | 0; c = (c + cc) | 0; d = (d + dd) | 0;
  };
  for (let off = 0; off < len - rem; off += 64) block(data, off);
  for (let off = 0; off < pad; off += 64) block(tail, off);
  const out = new Uint8Array(16), ov = view(out);
  ov.setInt32(0, a, true); ov.setInt32(4, b, true); ov.setInt32(8, c, true); ov.setInt32(12, d, true);
  return bytesToBase64(out);
}

const directUrlPattern = /^https:\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?(?:\/[^\s#\\]*)?$/i;
const privateHost = /^(?:localhost$|.*\.localhost$|127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const blockedDirectHeader = /^(?:authorization|apikey|cookie|host|content-length|x-watchrss-.*)$/i;
const defaultCaps = (): BlobTransport => ({
  directUpload: false, directDownload: false, maxIntentBatch: 32, maxDownloadBatch: 64, presignTtlSeconds: 300,
});
type CachedUrl = {m: 0 | 1; u?: string; h?: Record<string, string>; e: number};

function assertDirectUrl(url: string) {
  const m = directUrlPattern.exec(url), host = m?.[1].toLowerCase(), port = m?.[2] ? +m[2] : 0;
  if (!host || host[0] === '.' || host.endsWith('.') || host.includes('..') ||
      privateHost.test(host) || (m?.[2] && (port < 1 || port > 65535))) throw Error('invalid_direct_url');
}
function formatRange(r: Range) {
  if (![r.start, r.end, r.total].every(Number.isSafeInteger) || r.start < 0 || r.end < r.start || r.end >= r.total) throw badRange();
  return 'bytes=' + r.start + '-' + r.end;
}
function checkRangeReply(reply: {status: number; headers: Record<string, string>; body: Uint8Array}, r?: Range) {
  if (r) {
    const cr = Object.entries(reply.headers).find(([k]) => k.toLowerCase() === 'content-range')?.[1];
    if (reply.status !== 206 || cr !== 'bytes ' + r.start + '-' + r.end + '/' + r.total || reply.body.length !== r.end - r.start + 1)
      throw badRange();
  } else if (reply.status === 206) throw badRange();
}
const posInt = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1;
function parseCaps(raw: unknown): BlobTransport {
  if (raw === undefined) return defaultCaps();
  const b = raw as Partial<BlobTransport> | null;
  if (!b || typeof b !== 'object' || typeof b.directUpload !== 'boolean' || typeof b.directDownload !== 'boolean' ||
      !posInt(b.maxIntentBatch) || !posInt(b.maxDownloadBatch) || !posInt(b.presignTtlSeconds)) throw badStatus();
  return {
    directUpload: b.directUpload, directDownload: b.directDownload,
    maxIntentBatch: Math.min(32, b.maxIntentBatch), maxDownloadBatch: Math.min(64, b.maxDownloadBatch),
    presignTtlSeconds: b.presignTtlSeconds,
  };
}
const isDirectDisabled = (e: unknown) => e instanceof SyncV3Error && e.status === 503 && e.details.reason === 'disabled';
const isDirectUrlError = (e: unknown) => e instanceof Error && e.message === 'invalid_direct_url';
const BLOBS = '/blobs/';
function getCached(cache: Map<string, CachedUrl>, id: string, now: number) {
  const entry = cache.get(id);
  if (!entry) return;
  if (entry.e - 60_000 <= now) { cache.delete(id); return; }
  return entry;
}
function putCached(cache: Map<string, CachedUrl>, id: string, entry: CachedUrl) {
  cache.delete(id);
  cache.set(id, entry);
  if (cache.size > 128) cache.delete(cache.keys().next().value!);
}

const reportCorruptCooldownMs = 60_000;

export class SyncV3Http {
  private readonly b: string;
  private c: BlobTransport = defaultCaps();
  private readonly u = new Map<string, CachedUrl>();
  private readonly reportedCorrupt = new Map<string, number>();
  private a?: string;
  private l?: string | null;
  private maxBytesSupported = true;
  constructor(private readonly t: HttpTransport, baseUrl: string,
    private readonly cr: () => Promise<Credential>, private readonly n: () => number = Date.now) {
    const origin = baseUrl.replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(origin)) throw Error('invalid_sync_origin');
    this.b = origin + '/functions/v1/sync/v3';
  }
  get blobTransport(): BlobTransport { return {...this.c}; }
  setBlobTransport(caps?: BlobTransport) { this.c = parseCaps(caps); }
  clearDirectCache() { this.u.clear(); }
  private sc(libraryId?: string) {
    if (libraryId !== undefined) {
      if (this.l !== undefined && this.l !== libraryId) this.u.clear();
      this.l = libraryId;
    }
  }
  async directSend(method: string, url: string, extra?: Record<string, string>, body?: Uint8Array, range?: Range) {
    assertDirectUrl(url);
    const headers: Record<string, string> = {};
    if (extra) for (const [k, v] of Object.entries(extra)) if (!blockedDirectHeader.test(k)) headers[k] = v;
    if (range) headers.Range = formatRange(range);
    const reply = await this.t.request({method, url, headers, body, acceptHttpErrors: true});
    if (reply.status >= 300 && reply.status < 400) throw new SyncV3Error(reply.status, 'direct_redirect_rejected');
    return reply;
  }
  protected async send(method: string, path: string, body?: unknown, libraryId?: string, range?: Range, attempt?: number) {
    const auth = await this.cr();
    if (!auth.token || !auth.deviceId) throw Error('auth_required');
    const headers: Record<string, string> = {Authorization: 'Bearer ' + auth.token,
      'X-WatchRSS-Device-Id': auth.deviceId, 'X-WatchRSS-Cloud-Device-Id': auth.deviceId,
      'X-WatchRSS-Platform': 'watch', ...watchSyncHeaders, [revisionHeader]: revision,
      'X-WatchRSS-App-Version': auth.appVersion || watchAppVersion};
    if (path === '/status' || path === '/migration/begin' || path === '/public/recent' ||
        path.startsWith('/public/sources/') && path.includes('/items?')) headers['X-WatchRSS-Migration-Integrity'] = '1';
    if (attempt !== undefined) {
      if (!libraryId || !path.startsWith('/migration/') || !Number.isSafeInteger(attempt) || attempt < 1) throw badReq();
      headers['X-WatchRSS-Migration-Attempt'] = String(attempt);
    }
    if (auth.appVersionCode !== undefined) headers['X-WatchRSS-App-Version-Code'] = String(auth.appVersionCode);
    if (libraryId !== undefined) {
      if (!uuid.test(libraryId)) throw badReq();
      headers['X-WatchRSS-Library-Id'] = libraryId;
    }
    if (range) headers.Range = formatRange(range);
    const encoded = body instanceof Uint8Array ? body : body === undefined ? undefined : utf8(canonical(body));
    if (encoded) headers['Content-Type'] = body instanceof Uint8Array ? 'application/octet-stream' : 'application/json';
    const reply = await this.t.request({method, url: this.b + path, headers, body: encoded, acceptHttpErrors: true});
    if (reply.status === 426) throw new SyncV3Error(426, 'upgrade_required');
    if (reply.status < 200 || reply.status >= 300) {
      let value;
      try { value = JSON.parse(text(reply.body)).error; } catch {}
      const code = value?.code ?? 'transport_error';
      if (code === 'library_changed') this.u.clear();
      throw new SyncV3Error(reply.status, code, value?.retryAfterMillis ?? null, value?.details ?? {});
    }
    checkRangeReply(reply, range);
    return reply;
  }
  protected async json<T>(method: string, path: string, body?: unknown, libraryId?: string, attempt?: number): Promise<T> {
    return JSON.parse(text((await this.send(method, path, body, libraryId, undefined, attempt)).body)) as T;
  }
  async status() {
    const reply = await this.json<Status>('GET', '/status');
    if (reply.protocolVersion !== 3 || !uuid.test(reply.accountId) ||
        (reply.libraryId !== null && !uuid.test(reply.libraryId)) ||
        !['no_library','not_started','migrating','v3_ready','v2_retired'].includes(reply.migrationState) ||
        typeof reply.writable !== 'boolean' || !isDecimal(reply.headSeq) || !isDecimal(reply.retentionFloor) ||
        !posInt(reply.activeKeyVersion) ||
        (reply.migrationIntegrity!==undefined&&reply.migrationIntegrity!==1) ||
        (reply.naturalIdKeyVersion !== undefined && (!posInt(reply.naturalIdKeyVersion) ||
          reply.naturalIdKeyVersion > reply.activeKeyVersion))) throw badStatus();
    const caps = parseCaps(reply.blobTransport);
    if (this.a !== reply.accountId || this.l !== reply.libraryId) {
      this.u.clear();
      this.a = reply.accountId;
      this.l = reply.libraryId;
    }
    this.c = caps;
    return reply;
  }
  provision() { return this.json<Provision>('POST', '/provision', {}); }
  async bootstrap(cursor?: string, snapshotSeq?: string, libraryId?: string, maxBytes = defaultBootstrapMaxBytes) {
    if ((cursor !== undefined) !== (snapshotSeq !== undefined) ||
        (snapshotSeq !== undefined && !isDecimal(snapshotSeq)) || !posInt(maxBytes)) throw badReq();
    const suffix = cursor ? '&cursor=' + encodeURIComponent(cursor) + '&snapshotSeq=' + snapshotSeq : '';
    const send = (withMaxBytes: boolean) =>
      this.json<{libraryId: string; snapshotSeq: string; hasMore: boolean; nextCursor: string | null; entities: Entity[]}>(
        'GET', `/bootstrap?limit=${defaultBootstrapLimit}${withMaxBytes ? `&maxBytes=${maxBytes}` : ''}${suffix}`, undefined, libraryId);
    if (!this.maxBytesSupported) return send(false);
    try { return await send(true); } catch (error) {
      if (error instanceof SyncV3Error && error.status === 400 && error.code === 'invalid_request') {
        this.maxBytesSupported = false;
        return send(false);
      }
      throw error;
    }
  }
  async updates(after: string, libraryId?: string, maxBytes = defaultUpdatesMaxBytes) {
    if (!isDecimal(after) || !posInt(maxBytes)) throw badReq();
    const send = (withMaxBytes: boolean) =>
      this.json<{libraryId: string; headSeq: string; hasMore: boolean; nextAfter: string; ops: (Entity & {seq: string})[]}>(
        'GET', `/updates?limit=${defaultUpdatesLimit}${withMaxBytes ? `&maxBytes=${maxBytes}` : ''}&after=${after}`, undefined, libraryId);
    if (!this.maxBytesSupported) return send(false);
    try { return await send(true); } catch (error) {
      if (error instanceof SyncV3Error && error.status === 400 && error.code === 'invalid_request') {
        this.maxBytesSupported = false;
        return send(false);
      }
      throw error;
    }
  }
  protected postOps(path: '/ops' | '/migration/import', ops: Op[], libraryId?: string, attempt?: number) {
    if (splitOps(ops).length !== 1) throw Error('invalid_op_batch');
    return this.json<{headSeq: string; results: (Applied | Conflict)[]}>('POST', path, {ops}, libraryId, attempt);
  }
  ops(libraryId: string, ops: Op[]) { return this.postOps('/ops', ops, libraryId); }
  uploadIntent(libraryId: string, blobs: UploadIntentBlob[]) {
    if (!blobs.length || blobs.length > 32) throw badReq();
    return this.json<{items: UploadIntentItem[]}>('POST', BLOBS + 'upload-intent', {
      blobs: blobs.map(b => {
        if (!posInt(b.blobKind) || b.blobKind > 5 || !Number.isInteger(b.wireBytes) ||
            b.wireBytes < 80 || b.wireBytes > 524928 || b.contentMd5.length !== 24) throw badReq();
        return {cid: pathCid(b.cid), blobKind: b.blobKind, wireBytes: b.wireBytes, contentMd5: b.contentMd5};
      }),
    }, libraryId);
  }
  async directPut(upload: DirectUploadTarget, wire: Uint8Array) {
    if (upload.method !== 'PUT') throw Error('invalid_direct_upload');
    const reply = await this.directSend('PUT', upload.url, upload.headers, wire);
    if (reply.status === 200 || reply.status === 201 || reply.status === 204 || reply.status === 409) return reply;
    throw new SyncV3Error(reply.status, 'direct_put_failed');
  }
  commitBlobs(libraryId: string, blobs: CommitBlob[]) {
    if (!blobs.length || blobs.length > 32) throw badReq();
    return this.json<{results: CommitResult[]}>('POST', BLOBS + 'commit', {
      blobs: blobs.map(b => {
        if (!/^[0-9a-f]{16}$/.test(b.uploadToken)) throw badReq();
        return {cid: pathCid(b.cid), uploadToken: b.uploadToken};
      }),
    }, libraryId);
  }
  async downloadUrls(cids: string[], libraryId?: string) {
    if (!cids.length || cids.length > 64) throw badReq();
    this.sc(libraryId);
    const reply = await this.json<{items: DownloadUrlItem[]; missing: string[]}>(
      'POST', BLOBS + 'download-urls', {cids: [...new Set(cids.map(pathCid))]}, libraryId);
    const now = this.n();
    for (const item of reply.items ?? []) {
      if (!cidPattern.test(item.cid)) continue;
      if (item.mode === 'direct' && typeof item.url === 'string') {
        assertDirectUrl(item.url);
        const e = Date.parse(item.expiresAt);
        if (Number.isFinite(e)) putCached(this.u, item.cid, {m: 1, u: item.url, h: item.headers, e});
      } else if (item.mode === 'proxy') {
        putCached(this.u, item.cid, {m: 0, e: now + this.c.presignTtlSeconds * 1000});
      }
    }
    return reply;
  }
  async prefetchDownloadUrls(cids: string[], libraryId?: string) {
    if (!this.c.directDownload || !cids.length) return;
    this.sc(libraryId);
    const now = this.n(), missing = [...new Set(cids.map(pathCid))].filter(id => !getCached(this.u, id, now));
    for (let i = 0; i < missing.length; i += this.c.maxDownloadBatch) {
      try { await this.downloadUrls(missing.slice(i, i + this.c.maxDownloadBatch), libraryId); }
      catch (e) { if (isDirectDisabled(e)) return; throw e; }
    }
  }
  async blob(id: string, range?: Range, libraryId?: string) {
    const cid = pathCid(id);
    if (range) formatRange(range);
    const proxy = async () => {
      try {
        return (await this.send('GET', BLOBS + cid, undefined, libraryId, range)).body;
      } catch (e) {
        if (e instanceof SyncV3Error && e.status === 422 && e.code === 'integrity_mismatch') {
          await this.reportCorruptBlob(cid, libraryId).catch(() => null);
        }
        throw e;
      }
    };
    if (!this.c.directDownload) return proxy();
    this.sc(libraryId);
    const resolve = async (fresh: boolean): Promise<CachedUrl | undefined> => {
      if (!fresh) { const hit = getCached(this.u, cid, this.n()); if (hit) return hit; }
      else this.u.delete(cid);
      let reply;
      try { reply = await this.downloadUrls([cid], libraryId); }
      catch (e) { if (isDirectDisabled(e)) return {m: 0, e: 0}; throw e; }
      const item = reply.items?.find(x => x.cid === cid);
      if (!item) { if (reply.missing?.includes(cid)) throw new SyncV3Error(404, 'not_found'); return; }
      return item.mode === 'direct' ? {m: 1, u: item.url, h: item.headers, e: Date.parse(item.expiresAt)} : {m: 0, e: 0};
    };
    let entry = await resolve(false), ref = false, ret = false;
    for (;;) {
      if (!entry?.m || !entry.u) return proxy();
      try {
        const reply = await this.directSend('GET', entry.u, entry.h, undefined, range);
        if (reply.status === 403 && !ref) { ref = true; entry = await resolve(true); continue; }
        if (reply.status >= 200 && reply.status < 300) { checkRangeReply(reply, range); return reply.body; }
        if (reply.status >= 500 && !ret) { ret = true; continue; }
        return proxy();
      } catch (e) {
        if (isDirectUrlError(e)) throw e;
        if (!ret && !(e instanceof SyncV3Error && e.status >= 300 && e.status < 500)) { ret = true; continue; }
        return proxy();
      }
    }
  }
  checkBlobs(libraryId: string, cids: string[]) {
    return this.json<{present: {cid: string; wireBytes: number}[]; missing: string[]}>('POST', BLOBS + 'check', {cids: cids.map(pathCid)}, libraryId);
  }
  putBlob(libraryId: string, id: string, wire: Uint8Array) {
    return this.send('PUT', BLOBS + pathCid(id), wire, libraryId);
  }
  async reportCorruptBlob(id: string, libraryId?: string): Promise<ReportCorruptResult | null> {
    const cid = pathCid(id);
    const now = this.n();
    const last = this.reportedCorrupt.get(cid);
    if (last !== undefined && now - last < reportCorruptCooldownMs) return null;
    this.reportedCorrupt.delete(cid);
    this.reportedCorrupt.set(cid, now);
    if (this.reportedCorrupt.size > 128) this.reportedCorrupt.delete(this.reportedCorrupt.keys().next().value!);
    this.u.delete(cid);
    return this.json<ReportCorruptResult>('POST', BLOBS + cid + '/report-corrupt', {}, libraryId);
  }
  async uploadBlobs(libraryId: string, blobs: ReadonlyMap<string, Uint8Array>, skipCheck = false) {
    if (!blobs.size) return;
    const list = [...blobs.entries()].map(([id, wire]) => [pathCid(id), wire] as const);
    const badRef = () => Error('invalid_blob_reference');
    const proxy = async (slice: readonly (readonly [string, Uint8Array])[]) => {
      if (skipCheck) { for (const [id, wire] of slice) await this.putBlob(libraryId, id, wire); return; }
      for (let i = 0; i < slice.length; i += 64) {
        const ids = slice.slice(i, i + 64).map(([id]) => id);
        for (const id of (await this.checkBlobs(libraryId, ids)).missing) {
          if (!ids.includes(id)) throw badRef();
          await this.putBlob(libraryId, id, blobs.get(id)!);
        }
      }
    };
    if (!this.c.directUpload) return proxy(list);
    for (let i = 0; i < list.length; i += this.c.maxIntentBatch) {
      const slice = list.slice(i, i + this.c.maxIntentBatch);
      let intent;
      try {
        intent = await this.uploadIntent(libraryId, slice.map(([cid, w]) => {
          if (w.length < 80 || w.length > 524928 || w[5] < 1 || w[5] > 5) throw Error('client_chunk_corrupt');
          return {cid, blobKind: w[5], wireBytes: w.length, contentMd5: md5Base64(w)};
        }));
      } catch (e) { if (isDirectDisabled(e)) return proxy(list.slice(i)); throw e; }
      const toCommit: CommitBlob[] = [], fb = new Set(slice.map(([id]) => id));
      for (const item of intent.items ?? []) {
        if (!blobs.has(item.cid)) throw badRef();
        if (item.status === 'stored') { fb.delete(item.cid); continue; }
        if (item.status !== 'upload' || !item.upload || !item.uploadToken) continue;
        const w = blobs.get(item.cid)!;
        for (let k = 0; k < 2; k++) {
          try { await this.directPut(item.upload, w); toCommit.push({cid: item.cid, uploadToken: item.uploadToken}); break; }
          catch (e) {
            if (isDirectUrlError(e)) throw e;
            if (e instanceof SyncV3Error && e.status >= 300 && e.status < 500) break;
          }
        }
      }
      if (toCommit.length) {
        try {
          for (const r of (await this.commitBlobs(libraryId, toCommit)).results ?? []) if (r.status === 'stored') fb.delete(r.cid);
        } catch (e) { if (!isDirectDisabled(e)) throw e; }
      }
      for (const id of fb) await this.putBlob(libraryId, id, blobs.get(id)!);
    }
  }
}
