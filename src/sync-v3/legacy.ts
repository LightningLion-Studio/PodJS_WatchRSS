import {ContentSha256} from '@podjs/framework/content-sha256';
import {validateManifest, type CloudManifest, type WatchCloudCodec} from '../cloud/codec';
import {BODY_PURPOSE, carrierUuid} from '../sync-v2/body-channel-codec';
import {cloudCompatibility, cloudHasUnknownData} from '../cloud/compatibility';
import {accountKey, cidPattern, hexId, parseCanonical, text, utf8, type Context} from './crypto';
import type {LegacyDescriptor} from './http';
import type {SyncV3ReaderHttp} from './reader-http';
import {cid, maxBlobSize} from './wrc3';

export interface LegacyTarget {
  // Scratch bytes are invisible to the reader until the package digest matches.
  append(offset: number, bytes: Uint8Array): Promise<void>;
  commit(): Promise<void>;
  discard(): Promise<void>;
}
export async function openLegacyManifest(ctx: Context, codec: Pick<WatchCloudCodec, 'decryptManifest'>,
  desc: LegacyDescriptor, root: Uint8Array, wire: Uint8Array, kind: 'book'|'asset'='book') {
  if (wire.length !== desc.manifest.sizeBytes || await cid(ctx, wire) !== desc.manifest.sha256) throw Error('client_chunk_corrupt');
  if (desc.sourceSnapshotId) return {manifest: await codec.decryptManifest(root, desc.sourceSnapshotId, wire)};
  if (text(wire.subarray(0, 7)) !== 'WRSSCM3' || wire.length < 51) throw Error('client_chunk_corrupt');
  const id = carrierUuid(desc.carrierId);
  const key = await ctx.crypto.hkdf(root, wire.subarray(7, 23), utf8('watchrss/cloud/manifest/v2/' + id));
  let plain: Uint8Array;
  try {
    plain = await ctx.crypto.decrypt(key, wire.subarray(23, 35), wire.subarray(35), utf8('watchrss-cloud-manifest-v2:' + id));
  } catch {
    // Some early carriers use the undashed ID as the legacy snapshot ID.
    return {manifest: await codec.decryptManifest(root, desc.carrierId, wire)};
  } finally { key.fill(0); }
  try {
    const value = parseCanonical<{version: number; purpose: string; kind: string; logicalId: string;
      entityKey: string; bodyRevision: string; plaintextSha256: string; objects: CloudManifest['objects']}>(plain);
    if (value.version !== 1 || value.purpose !== BODY_PURPOSE || value.kind !== kind ||
        !cidPattern.test(value.plaintextSha256) || value.objects.length !== 1) throw Error('invalid_legacy_book');
    const manifest: CloudManifest = {format: 'watchrss-cloud-snapshot', schemaVersion: 2, snapshotId: id,
      keyVersion: desc.keyVersion, sourceDeviceId: 'legacy-carrier', deviceSequence: 1, createdAtMillis: 0,
      parentHeads: {}, observedHeads: {}, credentialEnvelopes: {}, settings: {}, objects: value.objects};
    validateManifest(manifest);
    return {manifest, binding: value};
  } finally { plain.fill(0); }
}

export async function restoreLegacy(ctx: Context, codec: Pick<WatchCloudCodec, 'decryptManifest' | 'restore'>,
  http: Pick<SyncV3ReaderHttp, 'legacyDescriptor' | 'legacyObject'>, book: {
    legacyBody: {carrierId: string; packageBytes: number}; sourceHash: string; bookId?: string;
  }, target: LegacyTarget) {
  const {carrierId, packageBytes} = book.legacyBody;
  if (!hexId.test(carrierId) || !cidPattern.test(book.sourceHash) ||
      !Number.isInteger(packageBytes) || packageBytes < 0 || packageBytes > maxBlobSize) throw Error('invalid_legacy_book');
  const corrupt = () => Error('client_chunk_corrupt');
  let root: Uint8Array | undefined;
  try {
    const desc = await http.legacyDescriptor(carrierId);
    if (desc.carrierId !== carrierId || !Array.isArray(desc.chunks) || desc.chunks.length > 8192) throw corrupt();
    root = (await accountKey(ctx, desc.keyVersion)).slice();
    const fetch = async (digest: string, size: number) => {
      if (!cidPattern.test(digest) || !Number.isInteger(size) || size < 51 || size > 16 * 1024 * 1024) throw corrupt();
      const wire = await http.legacyObject(carrierId, digest);
      if (wire.length !== size || await cid(ctx, wire) !== digest) throw corrupt();
      return wire;
    };
    const {manifest, binding} = await openLegacyManifest(ctx, codec, desc, root, await fetch(desc.manifest.sha256, desc.manifest.sizeBytes));
    if (manifest.keyVersion !== desc.keyVersion || cloudCompatibility(manifest).readOnly || cloudHasUnknownData(manifest) ||
        binding && (binding.plaintextSha256 !== book.sourceHash || book.bookId && binding.logicalId !== book.bookId)) throw corrupt();
    const candidates = manifest.objects.filter(object => object.originalBytes === packageBytes &&
      (object.contentSha256 === book.sourceHash || object.name === 'private/book.jsonl' || object.name === 'books/' + book.bookId + '.jsonl'));
    if (candidates.length !== 1 || candidates[0].entryRef || cloudCompatibility(candidates[0]).readOnly ||
        cloudHasUnknownData(candidates[0])) throw corrupt();
    const sizes = new Map(desc.chunks.map(item => [item.sha256, item.sizeBytes]));
    const hash = new ContentSha256();
    let offset = 0;
    await codec.restore(root, manifest, digest => fetch(digest, sizes.get(digest) ?? 0), candidates, {
      check: async () => {},
      read: async () => undefined,
      write: async (object, part, bytes) => {
        if (object.encoding === 'gzip' && part !== 'object') return;
        for (let i = 0; i < bytes.length; i += 65536) hash.update(bytes.subarray(i, i + 65536));
        await target.append(offset, bytes);
        offset += bytes.length;
      },
      assemble: async () => new Uint8Array(),
      deferAssembledFile: true,
    });
    if (offset !== packageBytes || hash.finish() !== book.sourceHash) throw corrupt();
    await target.commit();
  } catch (error) {
    await target.discard();
    throw error;
  } finally { root?.fill(0); }
}
