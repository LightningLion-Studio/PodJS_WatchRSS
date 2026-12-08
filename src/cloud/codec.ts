import {isBookCompanion} from './book-companion';
import {ChunkLookahead} from './chunk-lookahead';
import type {RestoreCallsite} from './restore-callsite';
import type {SealedGzipStep,SealedPart} from '@podjs/framework/sealed-gzip';
import {cpuWork,cpuJsonStringify} from '@podjs/framework/cpu-work';
import {planPrivateOverlay} from './private-overlay';
import {mergeCloudArchive,retireCloudArchive} from './archive-compat';
import {readWrssEntry} from './wrss';
import {bookFeatures,BOOK_LIFECYCLE_FEATURE,cloudRaw,cloudCompatibility,cloudHasUnknownData,requireCloudWritable,rawJsonProperty,rawJsonText,patchCloudObject,patchRawJsonObject,chunkFields,objectFields,manifestFields,recordFields} from './compatibility';
import {base64ToBytes,bytesToBase64,equalBytesAsync} from '@podjs/framework/bytes';
import {utf8Encode,utf8Decode,type EncryptedCloudSnapshot} from './types';
import {cloudDisabled,type CloudGuard} from './guard';
import {
 PRIVATE_OVERLAY_FEATURE,PRIVATE_OVERLAY_NAME,CLOUD_CHUNK_BYTES,MAX_OBJECT_BYTES,
 contentChunks,joinBytes as join,checkSnapshot as check,validateManifest,parseManifestText,sealCloudBlob,openCloudBlob,decryptCloudManifest,
 type RestoreCodecCheckpoint,type RestoredFile,type SnapshotCrypto,type CloudChunk,type CloudObject,type CloudManifest,type LogicalObject,type SnapshotInput,type CloudCodecWriteGates,
} from './codec-core';
export {CLOUD_CHUNK_BYTES,contentChunks,validateManifest};
export type {RestoreCodecCheckpoint,RestoredFile,SnapshotCrypto,CloudChunk,CloudObject,CloudManifest,LogicalObject,SnapshotInput,CloudCodecWriteGates};
const authenticatedRoots=new WeakMap<CloudManifest,string>();
function serializeDescriptor(o:CloudObject,basis?:CloudObject):string {
 const raw=basis&&cloudRaw(basis);if(o===basis&&raw)return rawJsonText(raw);
 const overrides:Record<string,string|undefined>={};
 if(o.entryRef)overrides.chunks=undefined;else overrides.chunks='['+(o.chunks??[]).map(c=>patchCloudObject(c as unknown as Record<string,any>,chunkFields,basis?.chunks?.find(old=>old.ciphertextSha256===c.ciphertextSha256))).join(',')+']';
 for(const field of ['readerKeyEnvelope','objectKeyEnvelope','entryRef'] as const)if(!o[field])overrides[field]=undefined;
 for(const [field,keys]of [['privateArticle',recordFields.article],['privateBook',[...recordFields.book,'packagePath']]] as const){const child=raw&&rawJsonProperty(raw,field),v=o[field];if(child&&v){const edits=Object.fromEntries(keys.map(k=>[k,Object.prototype.hasOwnProperty.call(v,k)?cpuJsonStringify(v[k]):undefined]));overrides[field]=patchRawJsonObject(child,edits);}else if(!v)overrides[field]=undefined;}
 if(basis?.features&&!o.features)overrides.features=cpuJsonStringify({...basis.features,incompat:basis.features.incompat.filter(x=>x!=='r48.object-key.v1'&&x!=='r48.entry-ref.v1')});
 return patchCloudObject(o as unknown as Record<string,any>,objectFields,basis,overrides);
}
function serializeManifest(m:CloudManifest,basis?:CloudManifest):string {
 const overrides:Record<string,string>={objects:'['+m.objects.map(o=>serializeDescriptor(o,basis?.objects.find(old=>old.name===o.name)??o)).join(',')+']'};
 const settings=basis&&cloudRaw(basis)&&rawJsonProperty(cloudRaw(basis)!,'settings');if(settings)overrides.settings=patchRawJsonObject(settings,Object.fromEntries(Object.entries(m.settings).map(([k,v])=>[k,cpuJsonStringify(v)])));
 return patchCloudObject(m as unknown as Record<string,any>,manifestFields,basis,overrides);
}
/** Writes WRSSCM3, reads WRSSCM2/3; WRSSCC2 format; keys and gzip are supplied by the host. */
export class WatchCloudCodec {
 constructor(private crypto:SnapshotCrypto,private guard:CloudGuard=cloudDisabled,private writeGates?:CloudCodecWriteGates){}
 atCallsite(site:RestoreCallsite){return this.crypto.atCallsite?new WatchCloudCodec(this.crypto.atCallsite(site),this.guard,this.writeGates):this;}
 private requireWriteV1(){this.guard.require();check(this.writeGates?.writeV1()===true,'cloud_format_write_disabled');}
 /** This creates only the wrapping envelope. Output chunks remain encrypted
  * under the per-plan read-only root; ordinary edits always use accountKey. */
 async wrapObjectKey(accountKey:Uint8Array,outputRoot:Uint8Array,planId:string):Promise<NonNullable<CloudObject['objectKeyEnvelope']>>{
  this.requireWriteV1();check(this.writeGates?.migrationV1?.()===true,'cloud_format_migration_disabled');
  check(accountKey.length===32&&outputRoot.length===32&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(planId));
  const scope='migration:'+planId,salt=await this.crypto.random(16);check(salt.length===16);
  const key=await this.crypto.hkdf(accountKey,salt,utf8Encode('watchrss/cloud/object-key/v1'));
  try{const sealed=await this.crypto.encrypt(key,utf8Encode('watchrss-object-key-v1:'+scope),outputRoot);check(sealed.nonce.length===12&&sealed.ciphertext.length===48);this.requireWriteV1();check(this.writeGates?.migrationV1?.()===true,'cloud_format_migration_disabled');return {version:1,scope,saltBase64:bytesToBase64(salt),nonceBase64:bytesToBase64(sealed.nonce),ciphertextBase64:bytesToBase64(sealed.ciphertext)};}
  finally{key.fill(0);}
 }
 private seal(key:Uint8Array,plain:Uint8Array,kind:'chunk'|'manifest',aad:string,snapshotId?:string){return sealCloudBlob(this.crypto,key,plain,kind,aad,snapshotId);}
 private open(key:Uint8Array,blob:Uint8Array,kind:'chunk'|'manifest',aad:string,snapshotId?:string){return openCloudBlob(this.crypto,key,blob,kind,aad,snapshotId);}
 async create(input:SnapshotInput):Promise<EncryptedCloudSnapshot & {manifest:CloudManifest & {allChunks:CloudChunk[]};newChunks:Map<string,Uint8Array>}>{
  this.guard.require();check(input.accountKey.length===32&&input.sequence>0&&input.keyVersion>0);
  if(input.previous)requireCloudWritable(input.previous);
  const restoreCrypto=input.restoreInflate?{...this.crypto,gunzip:input.restoreInflate}:this.crypto;
  const readPrevious=async(o:CloudObject)=>input.readRestoreObject?input.readRestoreObject(input.previous!,o,'previous'):input.readPreviousObject?input.readPreviousObject(o):(await this.restore(input.accountKey,input.previous!,input.readPreviousChunk!,[o])).get(o.name)!;
  const rootIdentity=await this.crypto.sha256(input.accountKey);if(input.previous?.keyVersion===input.keyVersion)check(authenticatedRoots.get(input.previous)===rootIdentity,'cloud_format_reuse_scope');
  if(input.previous?.features?.incompat.includes(PRIVATE_OVERLAY_FEATURE)||input.features?.incompat.includes(PRIVATE_OVERLAY_FEATURE))this.requireWriteV1();
  const overlayWrite=this.writeGates?.writeV1()===true;
  if(overlayWrite&&input.previous?.objects.some(o=>o.name==='private-library.wrss'||o.name===PRIVATE_OVERLAY_NAME)&&(input.objects.some(o=>o.name==='private-library.wrss')||input.removedPrivateArticleIds?.length||input.removedObjectNames?.length))check(input.readPreviousChunk,'cloud_format_previous_missing');
  if(overlayWrite&&input.previous&&input.readPreviousChunk)input=await planPrivateOverlay(input,restoreCrypto,readPrevious);
  if(input.features?.incompat.includes(PRIVATE_OVERLAY_FEATURE))this.requireWriteV1();
  // Notes are rebuilt from the merged local repository. A foreign publication
  // base is never copied, including when the local note domain is deferred.
  const foreignNotes=new Set(input.previous?.sourceDeviceId!==input.sourceDeviceId?input.previous?.objects.filter(o=>(o.name==='notes-state.json'||o.name==='notes-assets.zip')&&!cloudCompatibility(o).readOnly&&!cloudHasUnknownData(o)):[]);
  const carriedNotes=input.previous?.objects.filter(o=>(o.name==='notes-state.json'||o.name==='notes-assets.zip')&&!foreignNotes.has(o))??[];
  for(const o of carriedNotes)if(input.objects.some(v=>v.name===o.name)||input.removedObjectNames?.includes(o.name)){
   requireCloudWritable(o);if(cloudHasUnknownData(o))throw Error('cloud_format_notes_preservation_pending');
  }
  if(carriedNotes.length&&input.previous!.keyVersion!==input.keyVersion&&carriedNotes.some(o=>!input.objects.some(v=>v.name===o.name)&&!input.removedObjectNames?.includes(o.name)))throw Error('cloud_format_notes_preservation_pending');
  const requested=new Set(input.objects.map(o=>o.name)),explicit=input.carried??[];const retained=(input.previous?.keyVersion===input.keyVersion?input.previous.objects:[]).filter(o=>!foreignNotes.has(o)&&!requested.has(o.name)&&!explicit.some(c=>c.name===o.name)&&!['rss-state.json','library-sync.json'].includes(o.name)&&!input.removedObjectNames?.includes(o.name));
  const logicalObjects=[...input.objects];const oldArchive=retained.find(o=>o.name==='private-library.wrss');if(oldArchive&&input.readPreviousChunk&&input.removedPrivateArticleIds?.length){requireCloudWritable(oldArchive);const bytes=await readPrevious(oldArchive);const remaining=await retireCloudArchive(bytes,input.removedPrivateArticleIds,(b,max)=>restoreCrypto.gunzip(b,max));retained.splice(retained.indexOf(oldArchive),1);if(remaining)logicalObjects.push({name:oldArchive.name,bytes:remaining,compress:false});}
  for(const o of explicit)if((o.entryRef||o.objectKeyEnvelope)&&!input.previous?.objects.includes(o)){this.requireWriteV1();if(o.objectKeyEnvelope)check(this.writeGates?.migrationV1?.()===true,'cloud_format_migration_disabled');}
  const carried=[...explicit,...retained];
  for(const o of input.previous?.objects??[])if(cloudCompatibility(o).readOnly&&(requested.has(o.name)||!carried.some(c=>c.name===o.name)))throw Error('cloud_format_read_only');
  check(!carried.length||input.previous?.keyVersion===input.keyVersion,'轮换密钥后不能沿用旧数据块');
  check(new Set([...input.objects,...carried].map(o=>o.name)).size===input.objects.length+carried.length);
  for(const m of input.reuseManifests??[])check(authenticatedRoots.get(m)===rootIdentity&&m.keyVersion===input.keyVersion,'cloud_format_reuse_scope');
  const reusable=new Map(input.previous?.keyVersion===input.keyVersion?input.previous.objects.filter(o=>!o.readerKeyEnvelope&&!o.objectKeyEnvelope&&!o.entryRef&&!cloudCompatibility(o).opaque).flatMap(o=>o.chunks??[]).map(c=>[c.plaintextSha256,c]):[]);
  for(const m of input.reuseManifests??[])if(!cloudCompatibility(m).readOnly)for(const o of m.objects)if(!o.readerKeyEnvelope&&!o.objectKeyEnvelope&&!o.entryRef&&!cloudCompatibility(o).readOnly)for(const c of o.chunks??[])if(!reusable.has(c.plaintextSha256))reusable.set(c.plaintextSha256,c);
  for(const m of input.reuseManifests??[])for(const o of m.objects.filter(isBookCompanion)){requireCloudWritable(o);const old=carried.find(c=>c.name===o.name);if(old){check(serializeDescriptor(old,old)===serializeDescriptor(o,o),'cloud_book_companion_conflict');continue;}check(!requested.has(o.name),'cloud_book_companion_conflict');carried.push(o);}
  const newChunks=new Map<string,Uint8Array>();const canonical=(c:CloudChunk)=>({...c,saltBase64:bytesToBase64(base64ToBytes(c.saltBase64)),nonceBase64:bytesToBase64(base64ToBytes(c.nonceBase64))});const objects:CloudObject[]=[...carried];
  for(const original of logicalObjects){let logical=original;const old=input.previous?.objects.find(o=>o.name===logical.name);if(old&&(old.objectKeyEnvelope||old.readerKeyEnvelope)&&input.previous?.keyVersion===input.keyVersion&&input.readPreviousChunk&&this.writeGates?.writeV1()===true){const bytes=await readPrevious(old);if(bytes.length===logical.bytes.length&&await this.crypto.sha256(bytes)===await this.crypto.sha256(logical.bytes)){objects.push({...old,...(logical.privateBook&&bookFeatures(logical.privateBook)?{features:{incompat:[...new Set([...(old.features?.incompat??[]),BOOK_LIFECYCLE_FEATURE])],roCompat:old.features?.roCompat??[]}}:{}),...(logical.privateArticle?{privateArticle:logical.privateArticle}:{}),...(logical.privateBook?{privateBook:logical.privateBook}:{})});continue;}}if(old&&input.previous?.keyVersion===input.keyVersion&&old.contentSha256&&old.originalBytes===logical.bytes.length&&old.contentSha256===await this.crypto.sha256(logical.bytes)){objects.push({...old,...(logical.privateBook&&bookFeatures(logical.privateBook)?{features:{incompat:[...new Set([...(old.features?.incompat??[]),BOOK_LIFECYCLE_FEATURE])],roCompat:old.features?.roCompat??[]}}:{}),...(logical.privateArticle?{privateArticle:logical.privateArticle}:{}),...(logical.privateBook?{privateBook:logical.privateBook}:{})});continue;}if(input.objects.includes(original)&&old&&input.previous?.keyVersion===input.keyVersion&&logical.name==='private-library.wrss'&&input.readPreviousChunk){const previous=await readPrevious(old);if(await equalBytesAsync(previous,logical.bytes,{yield:this.crypto.yieldTurn})){objects.push(old);continue;}const merged=await mergeCloudArchive(previous,logical.bytes,(b,max)=>restoreCrypto.gunzip(b,max),input.removedPrivateArticleIds);if(merged.unchanged){objects.push(old);continue;}logical={...logical,bytes:merged.bytes};}
   check(logical.bytes.length<=MAX_OBJECT_BYTES);const chunks:CloudChunk[]=[];let encodedBytes=0;
   for(const slice of contentChunks(logical.bytes)){
    const plain=logical.compress===false?slice:await this.crypto.gzip(slice);
    const plaintextSha256=await this.crypto.sha256(plain);encodedBytes+=plain.length;
    let descriptor=reusable.get(plaintextSha256);
    if(!descriptor){const {blob,salt,nonce}=await this.seal(input.accountKey,plain,'chunk',`watchrss-cloud-chunk-v1:${plaintextSha256}`);const ciphertextSha256=await this.crypto.sha256(blob);descriptor={plaintextSha256,ciphertextSha256,plaintextBytes:plain.length,ciphertextBytes:blob.length,saltBase64:bytesToBase64(salt),nonceBase64:bytesToBase64(nonce)};newChunks.set(ciphertextSha256,blob);reusable.set(plaintextSha256,descriptor);}
    chunks.push(canonical(descriptor));
   }
   objects.push({...logical.privateBook&&bookFeatures(logical.privateBook)?{features:bookFeatures(logical.privateBook)}:{},...logical.privateBook?{privateBook:logical.privateBook}:{},...logical.privateArticle?{privateArticle:logical.privateArticle}:{},...logical.contentSha256?{contentSha256:logical.contentSha256}:{},name:logical.name,encoding:logical.compress===false?'identity':'gzip-chunks-v1',originalBytes:logical.bytes.length,encodedBytes,chunks});
  }
  const constructed:CloudManifest={...((input.features??input.previous?.features)?{features:input.features??input.previous?.features}:{}),format:'watchrss-cloud-snapshot',schemaVersion:2,snapshotId:input.snapshotId,sourceDeviceId:input.sourceDeviceId,deviceSequence:input.sequence,keyVersion:input.keyVersion,createdAtMillis:input.createdAtMillis,parentHeads:{...input.parentHeads},observedHeads:{...input.observedHeads},objects,settings:input.settings??{},credentialEnvelopes:{}};
  const text=serializeManifest(constructed,input.previous),manifest=parseManifestText(text);
  // Never publish an unverified archive reference. A name/path assertion alone
  // cannot prove that the immutable target contains the requested bytes.
  for(const o of explicit)if(o.entryRef&&!input.previous?.objects.includes(o)){
   check(input.readPreviousChunk,'cloud_entry_ref_unverified');
   const descriptor=manifest.objects.find(x=>x.name===o.name)!;
   const body=input.readRestoreObject?await input.readRestoreObject(manifest,descriptor,'entry-ref'):(await this.restore(input.accountKey,manifest,input.readPreviousChunk,[descriptor])).get(o.name)!;
   check(body.length===o.originalBytes,'cloud_entry_ref_missing');
   if(o.contentSha256)check(await this.crypto.sha256(body)===o.contentSha256,'cloud_entry_ref_hash');
   this.requireWriteV1();
  }
  const {blob}=await this.seal(input.accountKey,utf8Encode(text),'manifest',`watchrss-cloud-manifest-v2:${manifest.snapshotId}`,manifest.snapshotId);
  if(manifest.features?.incompat.includes(PRIVATE_OVERLAY_FEATURE)||explicit.some(o=>(o.entryRef||o.objectKeyEnvelope)&&!input.previous?.objects.includes(o)))this.requireWriteV1();
  authenticatedRoots.set(manifest,rootIdentity);
  return {manifest:Object.assign(manifest,{allChunks:manifest.objects.flatMap(o=>o.chunks??[])}),encryptedManifest:blob,newChunks};
 }
 async decryptManifest(key:Uint8Array,id:string,encrypted:Uint8Array):Promise<CloudManifest>{
  this.guard.require();const manifest=await decryptCloudManifest(this.crypto,key,id,encrypted);authenticatedRoots.set(manifest,await this.crypto.sha256(key));return manifest;
 }
 async yieldRestoreTurn(){await this.crypto.yieldTurn?.();}
 async inflateRestoreEntry(bytes:Uint8Array,max:number){return this.crypto.gunzip(bytes,max);}
 get streamedRestoreGzip(){return !!this.crypto.gunzipSealedParts;}
 async streamRestoreGzip(key:Uint8Array,parts:SealedPart[],length:number,prefix:string,aadPrefix:string,maximum:number,offset:number,receipt:(step:SealedGzipStep)=>Promise<void>,allowShortOutput=false){if(!this.crypto.gunzipSealedParts)throw Error('cloud_snapshot_unit_capacity');return this.crypto.gunzipSealedParts(await this.projectionKey(key),parts,length,prefix,aadPrefix,maximum,offset,receipt,allowShortOutput);}
 private projectionKeys=new WeakMap<Uint8Array,Uint8Array>();
 private async projectionKey(key:Uint8Array){let derived=this.projectionKeys.get(key);if(!derived){derived=await this.crypto.hkdf(key,utf8Encode('watchrss-local-restore-v1'),utf8Encode('watchrss/cloud/local-restore-projection/v1'));this.projectionKeys.set(key,derived);}return derived;}
 clearRestoreProjectionKey(key:Uint8Array){this.projectionKeys.get(key)?.fill(0);this.projectionKeys.delete(key);}
 /** Production local projections are plaintext with a scope-bound checksum.
  * The legacy AEAD reader preserves old projections during migration. */
 async sealRestoreProjection(key:Uint8Array,scope:string,bytes:Uint8Array){if(this.crypto.localPlaintext){const digest=await this.crypto.sha256(join([utf8Encode(scope),new Uint8Array([0]),bytes]));return join([utf8Encode('PLN4'),new Uint8Array(digest.slice(0,48).match(/../g)!.map(v=>parseInt(v,16))),bytes]);}const sealed=await this.crypto.encrypt(await this.projectionKey(key),utf8Encode(scope),bytes);return join([sealed.nonce,sealed.ciphertext]);}
 async openRestoreProjection(key:Uint8Array,scope:string,bytes:Uint8Array){check(bytes.length>=28);if(this.crypto.localPlaintext&&utf8Decode(bytes.subarray(0,4))==='PLN4'){const value=bytes.subarray(28),expected=await this.sealRestoreProjection(key,scope,value);check(await equalBytesAsync(expected,bytes,{yield:this.crypto.yieldTurn}));return value;}return this.crypto.decrypt(await this.projectionKey(key),utf8Encode(scope),bytes.subarray(0,12),bytes.subarray(12));}
 get plaintextRestore(){return this.crypto.localPlaintext===true;}
 get batchedRestoreParts(){return !!this.crypto.openSealedParts;}
 get batchedRestoreFiles(){return !!this.crypto.openSealedPartsFile;}
 async openRestoreFile(key:Uint8Array,parts:{path:string;scope:string;bytes:number}[],length:number){
  if(!this.crypto.openSealedPartsFile)throw Error('cloud_snapshot_projection_missing');
  return this.crypto.openSealedPartsFile(await this.projectionKey(key),parts.map(p=>({path:p.path,aadBase64:bytesToBase64(utf8Encode(p.scope)),bytes:p.bytes})),length);
 }

 async openRestoreParts(key:Uint8Array,parts:{path:string;scope:string;bytes:number}[],length:number){if(!this.crypto.openSealedParts)throw Error('cloud_snapshot_projection_missing');return this.crypto.openSealedParts(await this.projectionKey(key),parts.map(p=>({path:p.path,aadBase64:bytesToBase64(utf8Encode(p.scope)),bytes:p.bytes})),length);}
 async restore(key:Uint8Array,manifest:CloudManifest,read:(hash:string)=>Promise<Uint8Array>,selected:readonly CloudObject[]=manifest.objects,checkpoint?:RestoreCodecCheckpoint):Promise<Map<string,Uint8Array>>{
  this.guard.require();if(!checkpoint?.manifestValidated)validateManifest(manifest);if(cloudCompatibility(manifest).opaque)throw Error('cloud_format_opaque');const result=new Map<string,Uint8Array>();
  for(const o of selected){await checkpoint?.check();if(checkpoint&&!checkpoint.inflate&&o.encoding==='gzip'&&o.originalBytes>(this.crypto.contiguousOutputLimit??MAX_OBJECT_BYTES))throw Object.assign(Error('cloud_snapshot_unit_capacity'),{code:'cloud_snapshot_unit_capacity'});const started=checkpoint?.now?.()??Date.now();if(cloudCompatibility(o).opaque)throw Error('cloud_format_opaque');
   const saved=await checkpoint?.read(o,'object');if(saved){check(saved.length===o.originalBytes);result.set(o.name,saved);checkpoint?.metric?.('object',saved.length,started,true);continue;}
   if(o.entryRef){const target=manifest.objects.find(x=>x.name===o.entryRef!.object);check(target&&!target.entryRef);let body:Uint8Array|undefined;if(checkpoint?.entry)body=await checkpoint.entry(target,o.entryRef.entryPath);else{const bytes=checkpoint?.resolve?await checkpoint.resolve(target):(await this.restore(key,manifest,read,[target],checkpoint)).get(target.name);check(bytes);body=await readWrssEntry(bytes,o.entryRef.entryPath,(b,max)=>this.crypto.gunzip(b,max),{yield:this.crypto.yieldTurn});}check(body&&body.length===o.originalBytes,'cloud_entry_ref_missing');if(o.contentSha256)check(await this.crypto.sha256(body)===o.contentSha256,'cloud_entry_ref_hash');await checkpoint?.write(o,'object',body);result.set(o.name,body);checkpoint?.metric?.('object',body.length,started,false);continue;}
   const parts:Uint8Array[]=[];let total=0;let root=key;let unwrapped=false;
   const lookahead=checkpoint?.prefetch?new ChunkLookahead(checkpoint.prefetch,checkpoint.check):undefined;
   try{
    for(let index=0;index<o.chunks.length;index++){await checkpoint?.check();const c=o.chunks[index],began=checkpoint?.now?.()??Date.now();
     if((checkpoint?.assemble&&o.encoding!=='gzip')||(checkpoint?.materializeOnly&&o.encoding!=='gzip'&&!o.contentSha256)||o.encoding==='gzip'&&checkpoint?.inflate){const length=await checkpoint.length?.(o,'chunk:'+index);if(length!==undefined){total+=length;check(total<=(o.encoding==='gzip'?o.encodedBytes:o.originalBytes));checkpoint.metric?.('chunk',length,began,true,index);continue;}}
     const saved=await checkpoint?.read(o,'chunk:'+index);let part=saved;
     if(!part){let plain=o.encoding==='gzip-chunks-v1'&&checkpoint?.inflateChunk?await checkpoint.read(o,'chunk:'+index+'-input'):undefined;
      if(!plain){if(!unwrapped){const envelope=o.objectKeyEnvelope??o.readerKeyEnvelope;if(envelope){check(envelope.version===1);const derived=await this.crypto.hkdf(key,base64ToBytes(envelope.saltBase64),utf8Encode(o.objectKeyEnvelope?'watchrss/cloud/object-key/v1':'watchrss/cloud/reader-key/v1'));try{root=await this.crypto.decrypt(derived,utf8Encode(`${o.objectKeyEnvelope?'watchrss-object-key-v1':'watchrss-reader-key-v1'}:${envelope.scope||o.name}`),base64ToBytes(envelope.nonceBase64),base64ToBytes(envelope.ciphertextBase64));check(root.length===32);}finally{derived.fill(0);}}unwrapped=true;}
      let blob=lookahead?await lookahead.take(c):await read(c.ciphertextSha256);await checkpoint?.check();
      const next=o.chunks[index+1];if(next&&lookahead&&await checkpoint?.length?.(o,'chunk:'+(index+1))===undefined)lookahead.start(next);
      const hashAt=checkpoint?.now?.()??Date.now();if(!(blob.length===c.ciphertextBytes&&await this.crypto.sha256(blob)===c.ciphertextSha256)){check(checkpoint?.reload);blob=await checkpoint.reload(c);check(blob.length===c.ciphertextBytes&&await this.crypto.sha256(blob)===c.ciphertextSha256);}check(bytesToBase64(blob.subarray(7,23)).replace(/=+$/,'')===c.saltBase64.replace(/=+$/,'')&&bytesToBase64(blob.subarray(23,35)).replace(/=+$/,'')===c.nonceBase64.replace(/=+$/,''));checkpoint?.metric?.('source-hash',blob.length,hashAt,false,index);const decryptAt=checkpoint?.now?.()??Date.now();plain=await this.open(root,blob,'chunk',`watchrss-cloud-chunk-v1:${c.plaintextSha256}`);check(plain.length===c.plaintextBytes&&await this.crypto.sha256(plain)===c.plaintextSha256);checkpoint?.metric?.('decrypt',plain.length,decryptAt,false,index);await checkpoint?.check();await checkpoint?.verified?.(c,blob);}
      const inflateAt=checkpoint?.now?.()??Date.now();
     if(o.encoding==='gzip-chunks-v1'){
      const maximum=Math.min(CLOUD_CHUNK_BYTES,o.originalBytes-total);
      const output=await (checkpoint?.inflateChunk?checkpoint.inflateChunk(o,index,plain,maximum):this.crypto.gunzip(plain,maximum));
      if(typeof output==='number'){
       check(checkpoint?.deferAssembledFile&&checkpoint.assemble&&Number.isSafeInteger(output)&&output>=0&&output<=maximum);
       total+=output;
       checkpoint.metric?.('inflate',output,inflateAt,false,index);
       checkpoint.metric?.('chunk',output,began,false,index);
       continue;
      }
      part=output;
      checkpoint?.metric?.('inflate',part.length,inflateAt,false,index);
     }else part=plain;
     if(!(o.encoding==='gzip-chunks-v1'&&checkpoint?.inflateChunk))await checkpoint?.write(o,'chunk:'+index,part);
     }
     total+=part.length;check(total<=(o.encoding==='gzip'?o.encodedBytes:o.originalBytes));if(!(o.encoding!=='gzip'&&checkpoint?.assemble)&&!(o.encoding==='gzip'&&checkpoint?.inflate)&&(!checkpoint?.materializeOnly||o.encoding==='gzip'||!!o.contentSha256))parts.push(part);checkpoint?.metric?.('chunk',part.length,began,!!saved,index);
    }
    await checkpoint?.check();if(o.encoding!=='gzip'&&checkpoint?.assemble){check(total===o.originalBytes);const bytes=await checkpoint.assemble(o,o.chunks.map((_,i)=>'chunk:'+i),total);if(!checkpoint.deferAssembledFile&&(!checkpoint.materializeOnly||o.contentSha256))check(bytes.length===total);result.set(o.name,bytes);checkpoint.metric?.('object',total,started,false);continue;}if(o.encoding==='gzip'&&checkpoint?.inflate){check(total===o.encodedBytes);const bytes=await checkpoint.inflate(o,o.chunks.map((_,i)=>'chunk:'+i));result.set(o.name,bytes);checkpoint.metric?.('object',o.originalBytes,started,false);continue;}if(checkpoint?.materializeOnly&&o.encoding!=='gzip'&&!o.contentSha256){check(total===o.originalBytes);await checkpoint.link?.(o,o.chunks.map((_,i)=>'chunk:'+i),o.originalBytes);result.set(o.name,new Uint8Array());continue;}const bytes=o.encoding==='gzip'?await this.crypto.gunzip(join(parts),o.originalBytes):join(parts);check(bytes.length===o.originalBytes);if(o.contentSha256)check(await this.crypto.sha256(bytes)===o.contentSha256);if(o.encoding==='gzip')await checkpoint?.write(o,'object',bytes);else await checkpoint?.link?.(o,o.chunks.map((_,i)=>'chunk:'+i),bytes.length);result.set(o.name,bytes);checkpoint?.metric?.('object',bytes.length,started,false);
   }finally{await lookahead?.close();if(root!==key)root.fill(0);}
  }return result;
 }
}
