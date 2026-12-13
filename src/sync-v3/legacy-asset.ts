import {decryptCloudManifest,restoreCloudObjects,type SnapshotCrypto} from '../cloud/codec-core';
import {cloudCompatibility,cloudHasUnknownData} from '../cloud/compatibility';
import {indexWrss,readWrssEntry} from '../cloud/wrss';
import {bodyObjectName,carrierBodyRevision} from '../sync-v2/body-channel-codec';
import {NOTE_IMAGE_LIMIT,NOTE_ARCHIVE_LIMIT} from '../notes/cloud-assets';
import {accountKey,cidPattern,hexId,type Context} from './crypto';
import {openLegacyManifest} from './legacy';
import type {SyncV3ReaderHttp} from './reader-http';
import {cid} from './wrc3';

export async function restoreLegacyAsset(ctx: Context, crypto: SnapshotCrypto,
  http: Pick<SyncV3ReaderHttp,'legacyDescriptor'|'legacyObject'>, library: string,
  carrier: string, id: string, size: number) {
  const corrupt = () => Error('client_chunk_corrupt');
  const path = bodyObjectName('asset',id);
  if (!hexId.test(carrier) || !Number.isSafeInteger(size) || size<0 || size>NOTE_IMAGE_LIMIT) throw corrupt();
  const desc = await http.legacyDescriptor(carrier,library);
  if (desc.carrierId!==carrier || !Array.isArray(desc.chunks) || desc.chunks.length>8192) throw corrupt();
  const key = (await accountKey(ctx,desc.keyVersion)).slice();
  try {
    const fetch = async (digest:string, bytes:number) => {
      if (!cidPattern.test(digest) || !Number.isSafeInteger(bytes) || bytes<16 || bytes>16*1024*1024) throw corrupt();
      const wire = await http.legacyObject(carrier,digest,undefined,library);
      if (wire.length!==bytes || await cid(ctx,wire)!==digest) throw corrupt();
      return wire;
    };
    const {manifest,binding} = await openLegacyManifest(ctx,{
      decryptManifest:(root,snapshot,wire)=>decryptCloudManifest(crypto,root,snapshot,wire),
    },desc,key,await fetch(desc.manifest.sha256,desc.manifest.sizeBytes),'asset');
    if (manifest.keyVersion!==desc.keyVersion || cloudCompatibility(manifest).readOnly || cloudHasUnknownData(manifest) ||
        binding && binding.logicalId!==id) throw corrupt();
    const name = binding ? path : 'notes-assets.zip';
    const selected = manifest.objects.filter(o=>o.name===name);
    const object = selected[0];
    if (selected.length!==1 || !object || object.entryRef || object.originalBytes>(binding?NOTE_IMAGE_LIMIT:NOTE_ARCHIVE_LIMIT) ||
        cloudCompatibility(object).readOnly || cloudHasUnknownData(object)) throw corrupt();
    const sizes = new Map(desc.chunks.map(c=>[c.sha256,c.sizeBytes]));
    for (const chunk of object.chunks) if (sizes.get(chunk.ciphertextSha256)!==chunk.ciphertextBytes) throw corrupt();
    const objects = await restoreCloudObjects(crypto,key,manifest,digest=>fetch(digest,sizes.get(digest)??0),selected);
    const raw = objects.get(name);
    if (!raw) throw corrupt();
    if (binding) {
      const hash = await cid(ctx,raw);
      if (hash!==binding.plaintextSha256 || carrierBodyRevision('asset',binding.entityKey,hash)!==binding.bodyRevision ||
          size && size!==raw.length) throw corrupt();
      return raw;
    }
    const index = indexWrss(raw), entry = index.get(path);
    if (!entry || entry.length>NOTE_IMAGE_LIMIT || size && size!==entry.length) throw corrupt();
    const bytes = await readWrssEntry(raw,path,crypto.gunzip,{},index);
    if (!bytes || bytes.length!==entry.length) throw corrupt();
    return bytes;
  } finally { key.fill(0); }
}
