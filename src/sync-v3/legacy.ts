import {ContentSha256} from '@podjs/framework/content-sha256';
import type {WatchCloudCodec} from '../cloud/codec';
import {accountKey, cidPattern, hexId, type Context} from './crypto';
import type {SyncV3Http} from './http';
import {cid, maxBlobSize} from './wrc3';

export interface LegacyTarget {
  // Scratch bytes are invisible to the reader until the package digest matches.
  append(offset: number, bytes: Uint8Array): Promise<void>;
  commit(): Promise<void>;
  discard(): Promise<void>;
}
export async function restoreLegacy(ctx: Context, codec: Pick<WatchCloudCodec, 'decryptManifest' | 'restore'>,
  http: Pick<SyncV3Http, 'legacyDescriptor' | 'legacyObject'>, book: {
    legacyBody: {carrierId: string; packageBytes: number}; sourceHash: string;
  }, target: LegacyTarget) {
  const {carrierId, packageBytes} = book.legacyBody;
  if (!hexId.test(carrierId) || !cidPattern.test(book.sourceHash) ||
      !Number.isInteger(packageBytes) || packageBytes < 0 || packageBytes > maxBlobSize) throw Error('invalid_legacy_book');
  const corrupt = () => Error('client_chunk_corrupt');
  try {
    const desc = await http.legacyDescriptor(carrierId);
    if (desc.carrierId !== carrierId || !Array.isArray(desc.chunks) || desc.chunks.length > 8192) throw corrupt();
    const root = await accountKey(ctx, desc.keyVersion);
    const fetch = async (digest: string, size: number) => {
      if (!cidPattern.test(digest) || !Number.isInteger(size) || size < 51 || size > 8 * 1024 * 1024) throw corrupt();
      const wire = await http.legacyObject(carrierId, digest);
      if (wire.length !== size || await cid(ctx, wire) !== digest) throw corrupt();
      return wire;
    };
    const manifest = await codec.decryptManifest(root, desc.sourceSnapshotId ?? carrierId, await fetch(desc.manifest.sha256, desc.manifest.sizeBytes));
    if (manifest.keyVersion !== desc.keyVersion) throw corrupt();
    const candidates = manifest.objects.filter(object => object.originalBytes === packageBytes &&
      (object.contentSha256 === book.sourceHash || object.name === 'private/book.jsonl'));
    if (candidates.length !== 1 || candidates[0].entryRef || candidates[0].encoding === 'gzip') throw corrupt();
    const sizes = new Map(desc.chunks.map(item => [item.sha256, item.sizeBytes]));
    const hash = new ContentSha256();
    let offset = 0;
    await codec.restore(root, manifest, digest => fetch(digest, sizes.get(digest) ?? 0), candidates, {
      check: async () => {},
      read: async () => undefined,
      write: async (_object, _part, bytes) => {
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
  }
}
