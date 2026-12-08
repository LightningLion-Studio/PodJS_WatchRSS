import {equalAuthenticationTag, hex} from '@podjs/framework/crypto';
import {b64url, canonical, concat, domainKey, hexId, lp, prefix, text, u32, unb64url, utf8, view, type Context} from './crypto';
import {cid, crc32, manifestIndex, maxRecordSize, openRecord, readHeader} from './wrc3';

export const bluetoothCapability = {version: 3, framing: 'WRB3', maxChunkWireBytes: maxRecordSize} as const;
export const enum FrameType { Control = 1, Chunk = 2, Ack = 3 }
const frameHeader = 16;
const maxControlBytes = 4096;
type Auth = {keyVersion: number; sessionId: string; selfDeviceId: string; peerDeviceId: string; selfNonce: string; peerNonce: string};
export async function btProof(ctx: Context, auth: Auth) {
  if (![auth.sessionId, auth.selfNonce, auth.peerNonce].every(id => hexId.test(id)) ||
      ![auth.selfDeviceId, auth.peerDeviceId].every(id => /^[!-~]{1,128}$/.test(id)) ||
      auth.selfDeviceId === auth.peerDeviceId) throw Error('client_bt_auth_failed');
  return ctx.crypto.hmac(await domainKey(ctx, auth.keyVersion, 'bluetooth'), lp(prefix + 'bt-auth',
    ctx.accountId, u32(auth.keyVersion), auth.sessionId, auth.selfDeviceId, auth.peerDeviceId, auth.selfNonce, auth.peerNonce));
}
export type Frame = {type: FrameType; flags: number; streamId: number; payload: Uint8Array};
export function encodeFrame(frame: Frame) {
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 65535) throw Error('invalid_wrb3');
  const header = new Uint8Array(frameHeader);
  const data = view(header);
  data.setUint32(0, 0x57524233);
  header[4] = frame.type;
  header[5] = frame.flags;
  data.setUint16(6, frame.streamId);
  data.setUint32(8, frame.payload.length);
  data.setUint32(12, crc32(frame.payload));
  decodeHeader(header);
  return concat(header, frame.payload);
}
export function decodeHeader(header: Uint8Array, strictControl = false) {
  if (header.length !== frameHeader || view(header).getUint32(0) !== 0x57524233 || header[5] > 1) throw Error('invalid_wrb3');
  const type = header[4], data = view(header), size = data.getUint32(8);
  if (!(type === FrameType.Control && size <= (strictControl ? maxControlBytes : 262144) || type === FrameType.Chunk && size >= 116 &&
      size <= 36 + maxRecordSize || type === FrameType.Ack && size === 16)) throw Error('invalid_wrb3');
  return {type, flags: header[5], streamId: data.getUint16(6), size, crc: data.getUint32(12)};
}
export type CacheWriteGuard = (() => void) & {canEvict?: (path: string) => boolean};

export interface BlockCache {
  manifests?: {
    has(cid: string): Promise<boolean>;
    get(cid: string): Promise<Uint8Array | undefined>;
    put(cid: string, wire: Uint8Array, background?: CacheWriteGuard): Promise<void>;
  };
  has(blobId: string, index: number): Promise<boolean>;
  hasAll?(blobId: string, range: [number, number], reuseVerification?: boolean): Promise<boolean>;
  hasMany?(blobId: string, range: [number, number]): Promise<Set<number>>;
  get(blobId: string, index: number): Promise<Uint8Array | undefined>;
  put(blobId: string, index: number, wire: Uint8Array, background?: CacheWriteGuard): Promise<void>;
  remove(blobId: string, index: number): Promise<void>;
}
type FrameIO = {read(maxBytes: number, timeoutMs: number): Promise<Uint8Array | null>;
  write(bytes: Uint8Array, timeoutMs?: number): Promise<void>; close(): Promise<void>};
async function readExact(io: FrameIO, size: number, deadline: number, eofAllowed = false) {
  const data = new Uint8Array(size);
  for (let offset = 0; offset < size;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('wrb3_timeout');
    const part = await io.read(Math.min(size - offset, 32768), remaining);
    if (!part && !offset && eofAllowed) return null;
    if (!part?.length || part.length > size - offset) throw Error('incomplete_wrb3');
    data.set(part, offset);
    offset += part.length;
  }
  return data;
}
async function receive(io: FrameIO, eofAllowed = false, strictControl = false) {
  const deadline = Date.now() + 120_000;
  const bytes = await readExact(io, frameHeader, deadline, eofAllowed);
  if (!bytes) return null;
  const header = decodeHeader(bytes, strictControl);
  const payload = (await readExact(io, header.size, deadline))!;
  return {...header, payload, crcValid: crc32(payload) === header.crc};
}
async function send(io: FrameIO, frame: Frame) {
  const bytes = encodeFrame(frame);
  for (let offset = 0; offset < bytes.length; offset += 32768) await io.write(bytes.subarray(offset, offset + 32768));
}
async function control(io: FrameIO, streamId: number, value: object) {
  await send(io, {type: FrameType.Control, flags: 0, streamId, payload: utf8(canonical(value))});
}
export async function haveChunks(cache: BlockCache, blobId: string, count: number, range: [number, number]) {
  if (!hexId.test(blobId) || !Number.isInteger(count) || count < 1 || count > 4096 || !Array.isArray(range) ||
      range.length !== 2 || !range.every(Number.isInteger) || range[0] < 0 || range[1] < range[0] || range[1] >= count) {
    throw Error('invalid_wrb3');
  }
  const bitmap = new Uint8Array(Math.ceil(count / 8));
  if (cache.hasMany) {
    for (const i of await cache.hasMany(blobId, range)) {
      if (i >= range[0] && i <= range[1]) bitmap[i >>> 3] |= 1 << (i & 7);
    }
  } else {
    for (let i = range[0]; i <= range[1]; i++) if (await cache.has(blobId, i)) bitmap[i >>> 3] |= 1 << (i & 7);
  }
  return b64url(bitmap);
}
function controlPayload(frame: Awaited<ReturnType<typeof receive>>) {
  if (!frame?.crcValid || frame.type !== FrameType.Control || frame.payload.length > maxControlBytes) throw Error('invalid_wrb3');
  return JSON.parse(text(frame.payload));
}

export async function receiveWrb3(io: FrameIO, ctx: Context, watchDeviceId: string, cache: BlockCache, progress?: (bytes:number,items:number)=>void, strictControl = false) {
  try {
    const first = await receive(io, false, strictControl);
    const hello = controlPayload(first);
    if (hello.action !== 'AUTH_HELLO' || hello.accountId !== ctx.accountId ||
        !Number.isInteger(hello.keyVersion) || !hexId.test(hello.sessionId) || !hexId.test(hello.nonce)) {
      throw Error('client_bt_auth_failed');
    }
    const watchNonce = hex(await ctx.crypto.random(16));
    const auth = {keyVersion: hello.keyVersion as number, sessionId: hello.sessionId as string,
      selfDeviceId: watchDeviceId, peerDeviceId: hello.deviceId as string, selfNonce: watchNonce, peerNonce: hello.nonce as string};
    const watchProof = await btProof(ctx, auth);
    await control(io, first!.streamId, {action: 'AUTH_HELLO', accountId: ctx.accountId, deviceId: watchDeviceId,
      keyVersion: auth.keyVersion, sessionId: auth.sessionId, nonce: watchNonce});
    const phone = controlPayload(await receive(io, false, strictControl));
    const expected = await btProof(ctx, {...auth, selfDeviceId: auth.peerDeviceId, peerDeviceId: auth.selfDeviceId,
      selfNonce: auth.peerNonce, peerNonce: auth.selfNonce});
    if (phone.action !== 'AUTH_PROOF' || typeof phone.proof !== 'string' ||
        !equalAuthenticationTag(unb64url(phone.proof), expected)) throw Error('client_bt_auth_failed');
    await control(io, first!.streamId, {action: 'AUTH_PROOF', proof: b64url(watchProof)});
    const transfers = new Map<number, {blobId: string; count: number; range: [number, number]; transferId?: number; acked: Set<number>}>();
    for (;;) {
      const frame = await receive(io, true, strictControl);
      if (!frame) {
        if (strictControl && transfers.size) throw Error('incomplete_wrb3');
        return;
      }
      if (frame.type === FrameType.Control) {
        const request = controlPayload(frame);
        if (request.action !== 'v3.haveChunks' || (!transfers.has(frame.streamId) && transfers.size >= 4)) throw Error('invalid_wrb3');
        const {blobId, chunkCount, wantRange} = request;
        const presentBitmap = await haveChunks(cache, blobId, chunkCount, wantRange);
        if(strictControl){
          const bitmap=unb64url(presentBitmap);
          let missing=false;
          for(let index=wantRange[0];index<=wantRange[1];index++)if(!(bitmap[index>>>3]! & (1<<(index&7)))){missing=true;break;}
          if(!missing)transfers.delete(frame.streamId);
          else transfers.set(frame.streamId, {blobId, count: chunkCount, range: wantRange, acked: new Set()});
        }else transfers.set(frame.streamId, {blobId, count: chunkCount, range: wantRange, acked: new Set()});
        await control(io, frame.streamId, {action: 'v3.haveChunksAck', presentBitmap});
        continue;
      }
      if (frame.type !== FrameType.Chunk) throw Error('invalid_wrb3');
      const transfer = transfers.get(frame.streamId);
      const transferId = view(frame.payload).getUint32(0);
      const wire = frame.payload.subarray(36);
      const ack = new Uint8Array(16), ackView = view(ack);
      ackView.setUint32(0, transferId);
      const index = view(wire).getUint32(12);
      ackView.setUint32(4, index);
      if (!frame.crcValid) ack[8] = 1;
      else if (await cid(ctx, wire) !== hex(frame.payload.subarray(4, 36))) ack[8] = 2;
      else if (transfer) {
        try {
          const header = readHeader(wire);
          if ((transfer.transferId !== undefined && transferId !== transfer.transferId) ||
              header.index === manifestIndex || hex(header.id) !== transfer.blobId ||
              header.index < transfer.range[0] || header.index > transfer.range[1] ||
              Math.max(1, Math.ceil(header.total / 65536)) !== transfer.count) throw Error('invalid_wrb3');
          transfer.transferId = transferId;
        } catch { ack[8] = 4; }
        if (!ack[8]) {
          try { await openRecord(ctx, wire); } catch { ack[8] = 2; }
        }
        if (!ack[8]) {
          try { await cache.put(transfer.blobId, index, wire); transfer.acked.add(index); } catch { ack[8] = 3; }
        }
      } else ack[8] = 4;
      ackView.setUint32(12, transfer?.acked.size ?? 0);
      await send(io, {type: FrameType.Ack, flags: frame.flags, streamId: frame.streamId, payload: ack});
      if (!ack[8]) progress?.(wire.length, 1);
      if (frame.flags & 1 && !ack[8]) transfers.delete(frame.streamId);
    }
  } finally { await io.close(); }
}
