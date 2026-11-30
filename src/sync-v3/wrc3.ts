import {hex} from '@podjs/framework/crypto';
import {canonical, cidPattern, concat, decryptAuthenticated, derive, domainKey, hexId, lp, parseCanonical,
  prefix, u32, utf8, view, type Context} from './crypto';

export const chunkSize = 65536;
export const maxRecordSize = chunkSize + 80;
export const maxBlobSize = 256 * 1024 * 1024;
export const manifestIndex = 0xffffffff;
const kinds = ['book_body', 'catalog', 'note_body', 'attachment', 'rss_body'] as const;
export type BlobKind = typeof kinds[number];
export type BlobIdentity = {kind: BlobKind; id: Uint8Array; salt: Uint8Array};
export type Segment = {cid: string; chunkStart: number; chunkCount: number; wireBytes: number; chunkWireLens?: number[]};
export type Manifest = {
  version: 3; blobKind: BlobKind; blobId: string; chunkCount: number; chunkPlainSize: number;
  chunksPerSegment: number; compressed: boolean; plainSha256: string; plainTotalBytes: number; segments: Segment[];
};
const corrupt = () => Error('client_chunk_corrupt');
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const lengthBases = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const lengthBits = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
export function catalogGzip(plain: Uint8Array): Uint8Array {
  if (plain.length > chunkSize) throw corrupt();
  const output = new Uint8Array(18 + Math.ceil((plain.length * 9 + 10) / 8));
  output.set([31,139,8,0,0,0,0,0,0,255]);
  let cursor = 80;
  function bits(value: number, count: number) {
    for (let bit = 0; bit < count; bit++, cursor++) output[cursor >>> 3] |= ((value >>> bit) & 1) << (cursor & 7);
  }
  function symbol(value: number) {
    const [code, width] = value < 144 ? [48 + value, 8] : value < 256 ? [256 + value, 9]
      : value < 280 ? [value - 256, 7] : [192 + value - 280, 8];
    for (let bit = width - 1; bit >= 0; bit--) bits(code >>> bit, 1);
  }
  bits(3, 3);
  for (let start = 0; start < plain.length;) {
    const value = plain[start++];
    symbol(value);
    let end = start;
    while (end < plain.length && plain[end] === value) end++;
    while (end - start >= 3) {
      const length = Math.min(258, end - start);
      let code = lengthBases.length - 1;
      while (lengthBases[code] > length) code--;
      symbol(257 + code);
      bits(length - lengthBases[code], lengthBits[code]);
      bits(0, 5);
      start += length;
    }
    while (start < end) {
      symbol(value);
      start++;
    }
  }
  symbol(256);
  const trailer = Math.ceil(cursor / 8);
  view(output).setUint32(trailer, crc32(plain), true);
  view(output).setUint32(trailer + 4, plain.length, true);
  return output.subarray(0, trailer + 8);
}

export function readHeader(record: Uint8Array, checkLayout = true) {
  if (record.length < 80 || record.length > maxRecordSize || view(record).getUint32(0) !== 0x57524333 ||
      record[4] !== 3 || !kinds[record[5] - 1] || record[6] > 3 || record[7] !== 0) throw corrupt();
  const fields = view(record);
  const header = record.subarray(0, 64);
  const result = {
    header, kind: kinds[record[5] - 1],
    last: !!(header[6] & 1), gzip: !!(header[6] & 2),
    keyVersion: fields.getUint32(8), index: fields.getUint32(12),
    plainLen: fields.getUint32(16), encodedLen: fields.getUint32(20),
    id: header.subarray(24, 40), salt: header.subarray(40, 56),
    total: fields.getUint32(56) * 0x100000000 + fields.getUint32(60),
  };
  if (!result.keyVersion || result.encodedLen + 80 !== record.length) throw corrupt();
  if (checkLayout) validateLayout(result);
  return result;
}

type Header = ReturnType<typeof readHeader>;
function validateLayout({index, total, plainLen, encodedLen, last, gzip, kind}: Header) {
  if (plainLen > chunkSize || total > maxBlobSize || (!gzip && plainLen !== encodedLen)) throw corrupt();
  if (index === manifestIndex) {
    if (!last || gzip || !plainLen || plainLen !== total) throw corrupt();
    return;
  }
  const lastIndex = Math.max(0, Math.ceil(total / chunkSize) - 1);
  if (index > lastIndex || last !== (index === lastIndex) ||
      plainLen !== Math.min(chunkSize, total - index * chunkSize) ||
      (total === 0 && gzip) || (kind === 'catalog' && !gzip)) throw corrupt();
}
async function keyed(ctx: Context, version: number, label: string, ...parts: (string | Uint8Array)[]) {
  return (await ctx.crypto.hmac(await domainKey(ctx, version, 'dedup'), lp(prefix + label, ...parts))).subarray(0, 16);
}
export async function blobIdentity(ctx: Context, version: number, kind: BlobKind, plainHash: Uint8Array): Promise<BlobIdentity> {
  return {kind, id: await keyed(ctx, version, 'blob-id', kind, plainHash),
    salt: await keyed(ctx, version, 'blob-salt', kind, plainHash)};
}
function purpose(index: number, gzip: boolean) {
  return index === manifestIndex ? 'manifest' : gzip ? 'encoded-chunk' : 'blob';
}
export async function recordSecrets(ctx: Context, data: Header) {
  const {keyVersion, kind, id, index, gzip, salt} = data;
  const plane = await domainKey(ctx, keyVersion, kind === 'catalog' ? 'catalog' : 'chunk');
  const derivePart = (label: string) => derive(ctx.crypto, plane, salt,
    lp(prefix + purpose(index, gzip) + '-' + label, ctx.accountId, u32(keyVersion), kind, hex(id)));
  const [key, nonceSeed] = await Promise.all([derivePart('key'), derivePart('nonce')]);
  return {key, nonce: concat(nonceSeed.subarray(0, 8), u32(index)), aad: concat(utf8(ctx.accountId), data.header)};
}

export async function sealRecord(ctx: Context, version: number, identity: BlobIdentity,
  index: number, total: number, plain: Uint8Array, encoded?: Uint8Array) {
  if (!Number.isInteger(total) || total < 0 || total > maxBlobSize || !Number.isInteger(index) ||
      index < 0 || index > manifestIndex || identity.id.length !== 16 || identity.salt.length !== 16 ||
      plain.length > chunkSize || (encoded && encoded.length > chunkSize)) throw corrupt();
  const record = new Uint8Array(80 + (encoded ?? plain).length);
  const header = record.subarray(0, 64);
  const fields = view(header);
  const last = index === manifestIndex || index === Math.max(0, Math.ceil(total / chunkSize) - 1);
  const label = purpose(index, !!encoded);
  header.set([87,82,67,51,3,kinds.indexOf(identity.kind) + 1, Number(last) | (encoded ? 2 : 0),0]);
  header.set(u32(version), 8);
  fields.setUint32(12, index);
  fields.setUint32(16, plain.length);
  fields.setUint32(20, (encoded ?? plain).length);
  fields.setUint32(60, total);
  header.set(identity.id, 24);
  const salt = label === 'blob' ? identity.salt : await keyed(ctx, version, label + '-salt',
    identity.kind, identity.id, header.subarray(6, 24), header.subarray(56), await ctx.crypto.sha256(encoded ?? plain));
  header.set(salt, 40);
  const {key, nonce, aad} = await recordSecrets(ctx, readHeader(record));
  record.set(await ctx.crypto.encrypt(key, nonce, encoded ?? plain, aad), 64);
  return record;
}

export async function openRecord(ctx: Context, record: Uint8Array) {
  const header = readHeader(record, false);
  const {key, nonce, aad} = await recordSecrets(ctx, header);
  const encoded = await decryptAuthenticated(ctx.crypto, key, nonce, record.subarray(64), aad);
  validateLayout(header);
  if (encoded.length !== header.encodedLen) throw corrupt();
  let plain = encoded;
  if (header.gzip) {
    try { plain = await ctx.crypto.gunzip(encoded, header.plainLen); } catch { throw corrupt(); }
  }
  if (plain.length !== header.plainLen) throw corrupt();
  return {header, plain};
}

export async function cid(ctx: Context, wire: Uint8Array) {
  return hex(await ctx.crypto.sha256(wire));
}
export async function sealManifest(ctx: Context, version: number, identity: BlobIdentity, manifest: Manifest) {
  validateManifest(manifest);
  if (manifest.blobId !== hex(identity.id) || manifest.blobKind !== identity.kind) throw corrupt();
  const plain = utf8(canonical(manifest));
  return sealRecord(ctx, version, identity, manifestIndex, plain.length, plain);
}
export async function openManifest(ctx: Context, wire: Uint8Array, expectedCid: string, kind: BlobKind) {
  if (await cid(ctx, wire) !== expectedCid) throw corrupt();
  const {plain, header} = await openRecord(ctx, wire);
  const manifest = parseCanonical<Manifest>(plain);
  validateManifest(manifest);
  if (header.index !== manifestIndex || hex(header.id) !== manifest.blobId || header.kind !== kind ||
      manifest.blobKind !== kind) throw corrupt();
  return {manifest, keyVersion: header.keyVersion};
}

export function validateManifest(m: Manifest) {
  const validTotal = Number.isInteger(m?.plainTotalBytes) && m.plainTotalBytes >= 0 && m.plainTotalBytes <= maxBlobSize;
  if (!validTotal || m.version !== 3 || !kinds.includes(m.blobKind) || !hexId.test(m.blobId) ||
      !cidPattern.test(m.plainSha256) || m.chunkPlainSize !== chunkSize || ![1,2,4,8].includes(m.chunksPerSegment) ||
      typeof m.compressed !== 'boolean' || (m.blobKind === 'catalog' && !m.compressed) ||
      m.chunkCount !== Math.max(1, Math.ceil(m.plainTotalBytes / chunkSize)) ||
      !Array.isArray(m.segments) || m.segments.length !== Math.ceil(m.chunkCount / m.chunksPerSegment)) throw corrupt();
  for (const [i, s] of m.segments.entries()) {
    const start = i * m.chunksPerSegment;
    const count = Math.min(m.chunkCount - start, m.chunksPerSegment);
    const plain = Math.min(count * chunkSize, m.plainTotalBytes - start * chunkSize);
    if (!s || s.chunkStart !== start || s.chunkCount !== count || !cidPattern.test(s.cid)) throw corrupt();
    if (m.compressed) {
      const lengths = s.chunkWireLens;
      if (!Array.isArray(lengths) || lengths.length !== count ||
          lengths.some(n => !Number.isInteger(n) || n < 80 || n > maxRecordSize) ||
          lengths.reduce((sum, n) => sum + n, 0) !== s.wireBytes) throw corrupt();
    } else if (s.wireBytes !== plain + count * 80 || s.chunkWireLens !== undefined) throw corrupt();
  }
}

export function chunkRange(m: Manifest, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= m.chunkCount) throw corrupt();
  const segment = m.segments[Math.floor(index / m.chunksPerSegment)];
  const local = index - segment.chunkStart;
  const start = segment.chunkWireLens?.slice(0, local).reduce((sum, n) => sum + n, 0) ?? local * maxRecordSize;
  const size = segment.chunkWireLens?.[local] ?? Math.min(maxRecordSize, segment.wireBytes - start);
  return {segment, start, end: start + size - 1};
}
export function bookReferences(body: Manifest | null, bodyCid: string | null,
  catalog: Manifest | null, catalogCid: string | null, coverCid: string | null) {
  return [...new Set([bodyCid, catalogCid, coverCid, ...(body?.segments.map(s => s.cid) ?? []),
    ...(catalog?.segments.map(s => s.cid) ?? [])].filter((value): value is string => value !== null))].sort();
}
