import {expect, test} from 'bun:test';
import {base64ToBytes, bytesToBase64} from '@podjs/framework/bytes';
import {hex, unhex} from '@podjs/framework/crypto';
import {WatchCloudCodec} from '../../src/cloud/codec';
import {btProof, decodeHeader, encodeFrame, FrameType} from '../../src/sync-v3/bluetooth';
import {decodeCatalogPage, encodeCatalogPage, truncateTitle} from '../../src/sync-v3/catalog';
import {b64url, canonical, concat, context, domainKey, domainSalt, naturalId, openOp, opSecrets,
  sealOp, text, u32, unb64url, utf8, type Domain} from '../../src/sync-v3/crypto';
import {resolveConflict} from '../../src/sync-v3/engine';
import {restoreLegacy} from '../../src/sync-v3/legacy';
import {compressReadState, mergeBook, mergeBookProgress, mergeChannelCursor, mergeNote, type ChannelCursor} from '../../src/sync-v3/merge';
import {decodeRecovery, encodeRecovery, recoverAccountKey, recoveryEnvelope} from '../../src/sync-v3/recovery';
import {blobIdentity, bookReferences, catalogGzip, chunkRange, chunkSize, cid, openManifest, openRecord,
  readHeader, recordSecrets, sealManifest, sealRecord, type BlobKind, type Manifest} from '../../src/sync-v3/wrc3';
import {crypto, snapshotCrypto} from './crypto-fixture';
import fixture from './golden-vectors-v3.json';

function vector(n: number): {input: any; expected: any} {
  const id = 'TV-' + String(n).padStart(2, '0');
  const entry = fixture.vectors.find(vector => vector.id === id);
  if (!entry) throw Error('Missing ' + id);
  return entry;
}
const seed = vector(1).input;
const root = unhex(seed.accountKeyHex);
const ctx = context(crypto, seed.accountId, async v => v === seed.keyVersion ? root : undefined);
const version = seed.keyVersion as number;
const bookParts = [new Uint8Array(chunkSize).fill(0x41), utf8('hello')];

async function describe(wire: Uint8Array, expected: any) {
  const header = readHeader(wire);
  const {key, nonce} = await recordSecrets(ctx, header);
  expect(wire.length).toBe(expected.recordLen);
  expect(hex(header.header)).toBe(expected.headerHex);
  expect(hex(nonce)).toBe(expected.nonceHex);
  expect(await cid(ctx, wire)).toBe(expected.cid);
  if (expected.keyHex) expect(hex(key)).toBe(expected.keyHex);
  if (expected.recordHex) expect(hex(wire)).toBe(expected.recordHex);
  if (expected.recordB64u) expect(b64url(wire)).toBe(expected.recordB64u);
  if (expected.gcmTagHex) expect(hex(wire.subarray(-16))).toBe(expected.gcmTagHex);
}

// Test-only packer. The watch has no production entry point that repacks legacy books.
async function pack(kind: BlobKind, parts: Uint8Array[], group = 8, compressed = false) {
  const plain = concat(...parts);
  const digest = await crypto.sha256(plain);
  const identity = await blobIdentity(ctx, version, kind, digest);
  const encoded = parts.map(bytes => compressed ? catalogGzip(bytes) : undefined);
  const records = await Promise.all(parts.map((bytes, i) => sealRecord(ctx, version, identity, i, plain.length, bytes, encoded[i])));
  const segments: Manifest['segments'] = [];
  for (let i = 0; i < records.length; i += group) {
    const selected = records.slice(i, i + group);
    const segment = concat(...selected);
    segments.push({chunkStart: i, chunkCount: selected.length, wireBytes: segment.length, cid: await cid(ctx, segment),
      ...(compressed ? {chunkWireLens: selected.map(w => w.length)} : {})});
  }
  const manifest: Manifest = {version: 3, blobKind: kind, blobId: hex(identity.id), chunkCount: parts.length,
    chunkPlainSize: chunkSize, chunksPerSegment: group, compressed, plainSha256: hex(digest), plainTotalBytes: plain.length, segments};
  const encrypted = await sealManifest(ctx, version, identity, manifest);
  return {identity, records, encoded, manifest, encrypted};
}
const conflictOptions = (copyId = 'copy') => ({
  copyId: async () => copyId, itemTimes: async () => ({}), references: async () => ({}),
});
const range = ({first, last, step}: {first: number; last: number; step: number}) =>
  Array.from({length: Math.floor((last - first) / step) + 1}, (_, i) => first + step * i);

test('TV-01 recovery words, wrapped key and six domain keys', async () => {
  const {input, expected} = vector(1);
  const entropy = unhex(input.recoveryEntropyHex), nonce = unhex(input.recoveryWrapNonceHex);
  expect(await encodeRecovery(crypto, entropy)).toBe(expected.mnemonic24);
  expect(hex(await decodeRecovery(crypto, expected.mnemonic24))).toBe(input.recoveryEntropyHex);
  const {key, aad} = await recoveryEnvelope(ctx, version, entropy);
  expect(hex(key)).toBe(expected.recoveryWrapKeyHex);
  expect(bytesToBase64(await crypto.encrypt(key, nonce, root, aad))).toBe(expected.wrappedAccountKeyBase64);
  expect(hex(await recoverAccountKey(ctx, version, expected.mnemonic24, nonce, base64ToBytes(expected.wrappedAccountKeyBase64)))).toBe(input.accountKeyHex);
  expect(hex(await domainSalt(ctx, version))).toBe(expected.domainSaltHex);
  for (const [domain, expectedKey] of Object.entries(expected.domainKeysHex)) {
    expect(hex(await domainKey(ctx, version, domain as Domain))).toBe(String(expectedKey));
  }
});
for (const id of [2, 9]) test('TV-0' + id + ' Op AEAD', async () => {
  const {input, expected} = vector(id);
  const {entityId, entityType, keyVersion, opId, hlc, saltB64u, nonceB64u, payload} = input;
  const route = {entityId, entityType, keyVersion, opId, hlc, salt: saltB64u, nonce: nonceB64u};
  const {key, aad} = await opSecrets(ctx, route);
  expect(hex(key)).toBe(expected.opKeyHex);
  expect(await cid(ctx, aad)).toBe(expected.aadSha256Hex);
  expect(canonical(payload)).toBe(expected.canonicalPlainUtf8);
  const op = await sealOp(ctx, route, payload);
  expect(op.ciphertext).toBe(expected.ciphertextB64u);
  expect(canonical(await openOp(ctx, op))).toBe(expected.canonicalPlainUtf8);
});
test('TV-03 empty WRC3 boundary', async () => {
  const {input, expected} = vector(3);
  const bytes = unhex(input.plainHex);
  const {identity, records: [wire]} = await pack(input.blobKind, [bytes]);
  const {key, nonce} = await recordSecrets(ctx, readHeader(wire));
  expect(hex(identity.id)).toBe(expected.blobIdHex);
  expect(hex(identity.salt)).toBe(expected.blobSaltHex);
  expect(hex(key)).toBe(expected.kBlobHex);
  expect(hex(nonce)).toBe(expected.nonceHex);
  expect(wire.length).toBe(expected.recordLen);
  expect(hex(wire)).toBe(expected.recordHex);
  expect(await cid(ctx, wire)).toBe(expected.cid);
  expect((await openRecord(ctx, wire)).plain.length).toBe(0);
});
test('TV-04 full chunk, unaligned tail, Segment and Manifest', async () => {
  const {expected} = vector(4);
  const {identity, records, manifest, encrypted} = await pack('book_body', bookParts);
  expect(manifest.plainTotalBytes).toBe(expected.plainTotalBytes);
  expect(manifest.plainSha256).toBe(expected.plainSha256);
  expect(hex(identity.id)).toBe(expected.blobIdHex);
  expect(hex(identity.salt)).toBe(expected.blobSaltHex);
  const {key, nonce} = await recordSecrets(ctx, readHeader(records[0]));
  expect(hex(key)).toBe(expected.kBlobHex);
  expect(hex(nonce.subarray(0, 8))).toBe(expected.noncePrefixHex);
  await describe(records[0], expected.chunk0);
  await describe(records[1], expected.chunk1);
  expect(await cid(ctx, concat(...records))).toBe(expected.segment0.cid);
  expect(concat(...records).length).toBe(expected.segment0.wireBytes);
  await describe(encrypted, expected.manifest);
  const opened = await openManifest(ctx, encrypted, expected.manifest.cid, 'book_body');
  expect(canonical(opened.manifest)).toBe(expected.manifest.canonicalPlainUtf8);
  expect(chunkRange(manifest, 1)).toMatchObject({start: records[0].length, end: expected.segment0.wireBytes - 1});
});
test('TV-05 all five authentication failures', async () => {
  const {input, expected} = vector(5);
  for (const [i, testCase] of input.cases.entries()) {
    const wire = unhex(vector(4).expected.chunk1.recordHex);
    if (testCase.offset !== undefined) wire[testCase.offset] ^= testCase.xor;
    await expect(openRecord(context(crypto, testCase.accountId ?? ctx.accountId, ctx.readKey), wire))
      .rejects.toThrow(expected.codes[i]);
  }
});
test('TV-06 sparse book progress merge', () => {
  const {input, expected} = vector(6);
  expect(canonical(mergeBookProgress(input.local, input.remote))).toBe(canonical(expected.merged));
  expect(canonical(mergeBookProgress(input.remote, input.local))).toBe(canonical(expected.merged));
});
test('TV-07 preserve note conflict copy', async () => {
  const {input, expected} = vector(7);
  expect(canonical(await openOp(ctx, input.latestEntity))).toBe(canonical(expected.original));
  const retry = await resolveConflict(ctx, {entityType: 'note', entityId: input.local.noteId, hlc: input.latestEntity.hlc,
    expectedVersion: input.localExpectedVersion, payload: input.local}, {opId: '', status: 'conflict',
    currentVersion: input.latestEntity.revision, currentSeq: input.latestEntity.lastSeq,
    latestEntity: input.latestEntity}, conflictOptions(input.copyId));
  expect(canonical(retry?.payload)).toBe(canonical(expected.copy));
  expect(retry?.expectedVersion).toBe(expected.copyExpectedVersion);
});
test('TV-08 WRB3 frame and directional proofs', async () => {
  const {input, expected} = vector(8);
  const common = {keyVersion: version, sessionId: input.sessionId};
  expect(b64url(await btProof(ctx, {...common, selfDeviceId: input.phoneDeviceId, peerDeviceId: input.watchDeviceId,
    selfNonce: input.phoneNonce, peerNonce: input.watchNonce}))).toBe(expected.phoneProofB64u);
  expect(b64url(await btProof(ctx, {...common, selfDeviceId: input.watchDeviceId, peerDeviceId: input.phoneDeviceId,
    selfNonce: input.watchNonce, peerNonce: input.phoneNonce}))).toBe(expected.watchProofB64u);
  const wire = unhex(vector(4).expected.chunk1.recordHex);
  const hash = await cid(ctx, wire);
  expect(hash).toBe(expected.wrb3ChunkCid);
  const payload = concat(u32(input.transferId), unhex(hash), wire);
  const frame = encodeFrame({streamId: input.streamId, flags: input.flags, type: FrameType.Chunk, payload});
  const header = decodeHeader(frame.subarray(0, 16));
  expect(hex(frame.subarray(0, 16))).toBe(expected.wrb3HeaderHex);
  expect(header.size).toBe(expected.wrb3PayloadLen);
  expect(hex(u32(header.crc))).toBe(expected.wrb3PayloadCrc32Hex);
  expect(text((await openRecord(ctx, wire)).plain)).toBe(expected.decryptedPlainUtf8);
});
test('TV-10 directory pages, deterministic gzip and Range', async () => {
  const {input, expected} = vector(10);
  const pages = [encodeCatalogPage(input.entries.slice(0, 100), false), encodeCatalogPage(input.entries.slice(100), true)];
  expect(pages.map(p => p.length)).toEqual(expected.plainPageBytes);
  const decoded = decodeCatalogPage(pages[0], 0, false);
  expect(decoded[0].title).toBe(expected.truncatedTitle);
  expect(chunkSize - utf8(canonical(decoded)).length).toBe(expected.spaces);
  const {records, encoded, encrypted, manifest} = await pack('catalog', pages, 8, true);
  expect(encoded.map(bytes => hex(bytes!))).toEqual(expected.gzipHex);
  expect(manifest.segments).toEqual(expected.segments);
  for (const [i, wire] of records.entries()) {
    await describe(wire, expected.records[i]);
    const {start, end} = chunkRange(manifest, i);
    expect('bytes=' + start + '-' + end).toBe(expected.ranges[i]);
    expect(hex((await openRecord(ctx, wire)).plain)).toBe(hex(pages[i]));
  }
  await describe(encrypted, expected.manifest);
});
test('TV-11 channel cursor algebra and overflow', () => {
  const {input, expected} = vector(11);
  const {local, remote, third, items, overflow} = input;
  const merge = (a: ChannelCursor, b: ChannelCursor) => mergeChannelCursor(a, b, items);
  expect(canonical(merge(merge(local, remote), third))).toBe(canonical(expected.merged));
  expect(canonical(merge(local, merge(remote, third)))).toBe(canonical(expected.merged));
  expect(canonical(merge(third, remote))).toBe(canonical(merge(remote, third)));
  expect(canonical(merge(third, third))).toBe(canonical(third));
  const rows: Record<string, number> = {}, itemStamps: ChannelCursor['itemStamps'] = {};
  for (let i = 1; i <= overflow.numberedBefore + overflow.numberedAfter; i++) {
    const id = 'item-' + String(i).padStart(4, '0');
    rows[id] = i * overflow.stepMillis;
    if (i > overflow.numberedBefore) itemStamps[id] = {read: {hlc: '1735689603000-0000-phone', v: 1}};
  }
  const many = {...remote, readCursorTimeMs: overflow.numberedBefore * overflow.stepMillis,
    extraReadItemIds: Object.keys(itemStamps), itemStamps};
  const result = mergeChannelCursor(many, many, rows);
  expect(result.readCursorTimeMs).toBe(expected.overflowReadCursorTimeMs);
  expect(result.extraReadItemIds.length).toBe(expected.overflowExtraCount);
});
test('TV-12 stable natural-key IDs', async () => {
  const {input, expected} = vector(12);
  expect(await Promise.all(input.entities.map(({entityType, key}: any) => naturalId(ctx, 1, entityType, key)))).toEqual(expected.entityIds);
});
test('TV-13 sorted reference closure', () => {
  const {input, expected} = vector(13);
  expect(bookReferences(input.body, input.bodyManifestCid, input.catalog, input.catalogManifestCid, input.coverCid)).toEqual(expected.referencedCids);
});
test('TV-14 stale progress retries with server version', async () => {
  const {input, expected} = vector(14);
  const retry = await resolveConflict(ctx, {entityType: 'book_progress', entityId: input.local.bookId, hlc: input.local.cursorHlc,
    expectedVersion: input.expectedVersion, payload: input.local}, input.conflict, conflictOptions());
  expect(retry?.expectedVersion).toBe(expected.expectedVersion);
  expect(canonical(retry?.payload)).toBe(canonical(expected.payload));
});
test('TV-15 decrypt legacy book and verify offline repack bytes', async () => {
  const {input, expected} = vector(15);
  const oldManifest = unb64url(input.manifestB64u);
  const chunks: Uint8Array[] = input.chunksB64u.map(unb64url);
  const chunkEntries = await Promise.all(chunks.map(async bytes => [await cid(ctx, bytes), bytes] as const));
  const objects = new Map([[input.manifestSha256, oldManifest], ...chunkEntries]);
  const parts: Uint8Array[] = [];
  let committed = false;
  const codec = new WatchCloudCodec(snapshotCrypto, {require() {}});
  await restoreLegacy(ctx, codec, {
    legacyDescriptor: async () => ({carrierId: input.carrierId, sourceSnapshotId: null, keyVersion: version,
      manifest: {sha256: input.manifestSha256, sizeBytes: oldManifest.length},
      chunks: chunkEntries.map(([sha256, bytes]) => ({sha256, sizeBytes: bytes.length}))}),
    legacyObject: async (_id, hash) => objects.get(hash)!,
  }, {sourceHash: expected.sourceHash, legacyBody: {carrierId: input.carrierId, packageBytes: chunks.reduce((n, b) => n + b.length - 51, 0)}},
  {append: async (_offset, bytes) => { parts.push(bytes); }, commit: async () => { committed = true; },
    discard: async () => { parts.length = 0; }});
  expect(committed).toBe(true);
  const raw = concat(...parts);
  expect(await cid(ctx, raw)).toBe(expected.sourceHash);
  const body = await pack('book_body', [raw.subarray(0, chunkSize), raw.subarray(chunkSize)]);
  expect(body.manifest.blobId).toBe(expected.blobId);
  expect(body.manifest.segments.map(s => s.cid)).toEqual(expected.segmentCids);
  expect(await cid(ctx, body.encrypted)).toBe(expected.bodyManifestCid);
  const [header, ...rows] = text(raw).trimEnd().split('\n');
  let byteOffset = utf8(header).length + 1;
  const entries = rows.map(row => {
    const chapter = JSON.parse(row);
    const byteLength = utf8(row).length + 1;
    const entry = {ordinal: chapter.chapterIndex, title: truncateTitle(chapter.title), byteOffset, byteLength};
    byteOffset += byteLength;
    return entry;
  });
  expect(entries).toEqual(expected.catalogEntries);
  const catalog = await pack('catalog', [encodeCatalogPage(entries, true)], 8, true);
  expect(await cid(ctx, catalog.encrypted)).toBe(expected.catalogCid);
  expect(catalog.manifest.segments.map(s => s.cid)).toEqual(expected.catalogSegmentCids);
});
test('TV-16 v2 sparse reading migration preserves all flags', () => {
  const {input, expected} = vector(16);
  const read = range(input.read);
  const actual = compressReadState(input.chapterCount, read, input.starredOrdinals);
  expect(actual).toEqual({...expected, extraRead: range(expected.extraRead)});
  const flags = new Set(read), exceptions = new Set(actual.unreadExceptions), extra = new Set(actual.extraRead);
  for (let i = 1; i <= input.chapterCount; i++)
    expect(i <= actual.readMaxOrdinal ? !exceptions.has(i) : extra.has(i)).toBe(flags.has(i));
});
test('TV-17 same note body merges metadata only', () => {
  const {input, expected} = vector(17);
  expect(canonical(mergeNote(input.local, input.remote, input.localHlc, input.remoteHlc, 'unused')))
    .toBe(canonical(expected));
});
test('TV-18 book merges title and repacked body fields', () => {
  const {input, expected} = vector(18);
  expect(canonical(mergeBook(input.local, input.remote, input.localHlc, input.remoteHlc))).toBe(canonical(expected.merged));
});
test('TV-19 manifest grouping isolates key and nonce', async () => {
  const {input, expected} = vector(19);
  for (const [i, group] of input.segmentSizes.entries()) {
    const {records, encrypted} = await pack('book_body', bookParts, group);
    expect(await Promise.all(records.map(wire => cid(ctx, wire)))).toEqual(expected.chunkCids);
    await describe(encrypted, expected.manifests[i]);
  }
});
test('TV-20 compressed bytes isolate key and nonce', async () => {
  const {input, expected} = vector(20);
  const plain = utf8(input.plainUtf8);
  const {identity, records, encoded} = await pack('catalog', [plain], 8, true);
  const alternate = await sealRecord(ctx, version, identity, 0, plain.length, plain, unhex(input.nonCanonicalGzipHex));
  expect(hex(encoded[0]!)).toBe(expected.canonicalGzipHex);
  await describe(records[0], expected.canonical);
  await describe(alternate, expected.alternate);
  expect(text((await openRecord(ctx, alternate)).plain)).toBe(input.plainUtf8);
});

test('WRB3 rejects a control payload of 4097 bytes from its header alone', () => {
  const valid = encodeFrame({type: FrameType.Control, flags: 0, streamId: 0, payload: new Uint8Array(4096)});
  expect(decodeHeader(valid.subarray(0, 16)).size).toBe(4096);
  const header = valid.slice(0, 16);
  new DataView(header.buffer).setUint32(8, 4097);
  expect(decodeHeader(header).size).toBe(4097);
  expect(() => decodeHeader(header, true)).toThrow('invalid_wrb3');
});
