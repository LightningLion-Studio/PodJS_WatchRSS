import {hex} from '@podjs/framework/crypto';
import {concat, text, utf8, type Context} from './crypto';
import type {Intent} from './engine';
import {SyncV3Error, type SyncV3Http} from './http';
import {blobIdentity, chunkRange, chunkSize, cid, openManifest, openRecord, sealManifest, sealRecord, type Segment} from './wrc3';

type StageApi = Pick<SyncV3Http,'checkBlobs'|'putBlob'> & Partial<Pick<SyncV3Http,'uploadBlobs'>>;
type ReadApi = Pick<SyncV3Http,'blob'> & Partial<Pick<SyncV3Http,'prefetchDownloadUrls'|'reportCorruptBlob'>>;

export async function stageNoteBlob(ctx: Context, api: StageApi,
  libraryId: string, version: number, kind: 'note_body'|'attachment', bytes: Uint8Array) {
  if (bytes.length > 5*1024*1024) throw Error('client_note_body_too_large');
  const contentHashBytes = await ctx.crypto.sha256(bytes);
  const sha256 = hex(contentHashBytes);
  const records = new Map<string, Uint8Array>();
  const segments: Segment[] = [];
  let manifestCid: string | null = null;
  if (bytes.length) {
    const identity = await blobIdentity(ctx, version, kind, contentHashBytes);
    const chunkCount = Math.ceil(bytes.length / chunkSize);
    const chunksPerSegment = 8;
    for (let first = 0; first < chunkCount; first += chunksPerSegment) {
      const chunks = [];
      for (let i = first; i < Math.min(chunkCount, first + chunksPerSegment); i++)
        chunks.push(await sealRecord(ctx, version, identity, i, bytes.length, bytes.subarray(i * chunkSize, (i + 1) * chunkSize)));
      const wire = concat(...chunks), id = await cid(ctx, wire);
      records.set(id, wire);
      segments.push({cid:id, chunkStart:first, chunkCount:chunks.length, wireBytes:wire.length});
    }
    const manifest = await sealManifest(ctx, version, identity, {version:3, blobKind:kind, blobId:hex(identity.id),
      chunkCount, chunkPlainSize:chunkSize, chunksPerSegment, compressed:false, plainSha256:sha256,
      plainTotalBytes:bytes.length, segments});
    manifestCid = await cid(ctx, manifest);
    records.set(manifestCid, manifest);
  }
  const cids = [...records.keys()];
  if (api.uploadBlobs) {
    await api.uploadBlobs(libraryId, records);
  } else {
    for (let i = 0; i < cids.length; i += 64) {
      const batch = cids.slice(i, i+64);
      const {missing} = await api.checkBlobs(libraryId, batch);
      for (const id of missing) {
        if (!batch.includes(id)) throw Error('invalid_blob_reference');
        await api.putBlob(libraryId, id, records.get(id)!);
      }
    }
  }
  return {manifestCid,cids,sha256};
}

export async function stageNoteBody(ctx: Context, api: StageApi,
  libraryId: string, version: number, intent: Intent) {
  const {markdown, plainText, baseMarkdown, baseContentHash, contentHash, ...payload} = intent.payload;
  const bytes = utf8(String(markdown ?? ''));
  const {manifestCid:contentCid,cids,sha256:contentSha256} = await stageNoteBlob(ctx,api,libraryId,version,'note_body',bytes);
  return {...intent, payload:{attachments:[],tags:[],...payload,contentSha256,contentCid,contentBytes:bytes.length,
    excerpt:String(plainText ?? '').slice(0,120)}, referencedCids:cids};
}

export async function readNoteBlob(ctx: Context, api: ReadApi, libraryId: string,
  id: string, kind: 'note_body'|'attachment', size: unknown, sha256?: unknown) {
  const fetchFull = async (blobCid: string) => {
    try { return await api.blob(blobCid, undefined, libraryId); }
    catch (error) {
      if (error instanceof SyncV3Error && error.status === 422 && error.code === 'integrity_mismatch') {
        await api.reportCorruptBlob?.(blobCid, libraryId).catch(() => null);
      }
      throw error;
    }
  };
  let manifestWire = await fetchFull(id);
  if (await cid(ctx, manifestWire) !== id) {
    manifestWire = await fetchFull(id);
    if (await cid(ctx, manifestWire) !== id) {
      await api.reportCorruptBlob?.(id, libraryId).catch(() => null);
      throw Error('client_chunk_corrupt');
    }
  }
  const {manifest, keyVersion} = await openManifest(ctx, manifestWire, id, kind);
  if (manifest.plainTotalBytes > 5 * 1024 * 1024 || manifest.plainTotalBytes !== size ||
      (sha256 !== undefined && manifest.plainSha256 !== sha256)) throw Error('client_note_body_unavailable');
  if (api.prefetchDownloadUrls && manifest.segments.length) {
    await api.prefetchDownloadUrls(manifest.segments.map(segment => segment.cid), libraryId);
  }
  const chunks = [];
  for (let index = 0; index < manifest.chunkCount; index++) {
    const {segment, start, end} = chunkRange(manifest, index);
    let wire: Uint8Array;
    try {
      wire = await api.blob(segment.cid, {start,end,total:segment.wireBytes}, libraryId);
    } catch (error) {
      if (error instanceof SyncV3Error && error.status === 422 && error.code === 'integrity_mismatch') {
        await api.reportCorruptBlob?.(segment.cid, libraryId).catch(() => null);
      }
      throw error;
    }
    let opened: Awaited<ReturnType<typeof openRecord>>;
    try {
      opened = await openRecord(ctx, wire);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'client_key_unavailable') && api.reportCorruptBlob) {
        try {
          const full = await fetchFull(segment.cid);
          if (full.length !== segment.wireBytes || await cid(ctx, full) !== segment.cid) {
            await api.reportCorruptBlob(segment.cid, libraryId).catch(() => null);
          }
        } catch {}
      }
      throw error;
    }
    const {header, plain} = opened;
    if (header.kind !== kind || header.index !== index || hex(header.id) !== manifest.blobId ||
        header.keyVersion !== keyVersion || header.total !== manifest.plainTotalBytes) throw Error('client_chunk_corrupt');
    chunks.push(plain);
  }
  const bytes = concat(...chunks);
  if (hex(await ctx.crypto.sha256(bytes)) !== manifest.plainSha256) throw Error('client_chunk_corrupt');
  return bytes;
}

// Foreground projection and a detail open can ask for the same authenticated
// body concurrently. Never retain plaintext or failures after the read settles.
const reading = new Map<string, Promise<string>>();
export async function readNoteBody(ctx: Context, api: ReadApi, libraryId: string, payload: Intent['payload']) {
  if (payload.deleted) return '';
  // Previously migrated watch notes may carry authenticated inline markdown.
  if (typeof payload.markdown === 'string' && (payload.markdown || !payload.contentBytes)) return payload.markdown;
  if (typeof payload.contentCid !== 'string') {
    if (!payload.contentBytes) return '';
    throw Error('client_note_body_unavailable');
  }
  const key = JSON.stringify([ctx.accountId,libraryId,payload.contentCid,payload.contentBytes,payload.contentSha256]);
  const existing = reading.get(key);
  if (existing) return existing;
  const task = readNoteBlob(ctx,api,libraryId,payload.contentCid,'note_body',payload.contentBytes,payload.contentSha256)
    .then(text).finally(() => reading.delete(key));
  reading.set(key,task);
  return task;
}
