import type {RestoreCallsite} from './restore-callsite';
import type {SealedGzipStep,SealedPart} from '@podjs/framework/sealed-gzip';
import {cpuWork} from '@podjs/framework/cpu-work';
import {rawJsonUnknownBytes,parseRawJsonAsync,type RawJsonNode} from '@podjs/framework/json-raw';
import {readWrssEntry} from './wrss';
import {bookFeatures,BOOK_LIFECYCLE_FEATURE,bindCloudRaw,cloudCompatibility,parseRawJson,rawJsonValue,rawJsonProperty,schemaFields,chunkFields,objectFields,manifestFields,settingFields,recordFields,type CloudFeatures} from './compatibility';
import {base64ToBytes,bytesToBase64,equalBytesAsync} from '@podjs/framework/bytes';
import {utf8Encode,utf8Decode} from './types';

export const PRIVATE_OVERLAY_FEATURE='r48.private-overlay.v1';
export const PRIVATE_OVERLAY_NAME='private/overlay-v1.json';

export interface RestoreCodecCheckpoint {
 /** Only for the coordinator's already authenticated, immutable read plan. */
 manifestValidated?:boolean;
 /** Ciphertext-only fetch; cache publication requires size/hash verification.
  * No projection/application receipts may be published by this callback. */
 prefetch?(chunk:CloudChunk):Promise<Uint8Array>;
 verified?(chunk:CloudChunk,bytes:Uint8Array):Promise<void>;
 check():Promise<void>;
 read(object:CloudObject,part:string):Promise<Uint8Array|undefined>;
 write(object:CloudObject,part:string,bytes:Uint8Array):Promise<void>;
 resolve?(object:CloudObject):Promise<Uint8Array>;
 entry?(object:CloudObject,path:string):Promise<Uint8Array|undefined>;
 materializeOnly?:boolean;
 /** The caller will verify the assembled native file before consuming it. */
 deferAssembledFile?:boolean;
 /** Assemble receipted chunks without rereading their plaintext prefix.
  * Verify object.contentSha256 before publishing an object receipt. */
 assemble?(object:CloudObject,parts:string[],length:number):Promise<Uint8Array>;
 inflate?(object:CloudObject,parts:string[]):Promise<Uint8Array>;
 /** A deferred file assembler can accept a verified length instead of guest bytes. */
 inflateChunk?(object:CloudObject,index:number,plain:Uint8Array,maximum:number):Promise<Uint8Array|number>;
 /** Secure receipt for a complete, authenticated local chunk. No plaintext IO. */
 length?(object:CloudObject,part:string):Promise<number|undefined>;
 link?(object:CloudObject,parts:string[],length:number):Promise<void>;
 reload?(chunk:CloudChunk):Promise<Uint8Array>;
 metric?(stage:'chunk'|'object'|'source-hash'|'decrypt'|'inflate',bytes:number,started:number,cached:boolean,chunkIndex?:number):void;
 now?():number;
}
export interface RestoredFile {
 readonly path:string;
 readonly size:number;
 readonly sha256:string;
 read(offset:number,maxBytes:number):Promise<Uint8Array>;
 close():Promise<void>;
}
export interface SnapshotCrypto {
 localPlaintext?:boolean;
 /** Host limit for operations that must return one contiguous decoded buffer. */
 contiguousOutputLimit?:number;
 atCallsite?(site:RestoreCallsite):SnapshotCrypto;
 yieldTurn?():Promise<void>;
 random(size:number):Promise<Uint8Array>;
 sha256(bytes:Uint8Array):Promise<string>;
 hkdf(key:Uint8Array,salt:Uint8Array,info:Uint8Array):Promise<Uint8Array>;
 encrypt(key:Uint8Array,aad:Uint8Array,input:Uint8Array):Promise<{nonce:Uint8Array;ciphertext:Uint8Array}>;
 decrypt(key:Uint8Array,aad:Uint8Array,nonce:Uint8Array,ciphertext:Uint8Array):Promise<Uint8Array>;
 gzip(bytes:Uint8Array):Promise<Uint8Array>;
 gunzip(bytes:Uint8Array,maxBytes:number):Promise<Uint8Array>;
 gunzipSealedParts?(key:Uint8Array,parts:SealedPart[],length:number,outputPrefix:string,aadPrefix:string,maxOutputBytes:number,offset:number,receipt:(step:SealedGzipStep)=>Promise<void>,allowShortOutput?:boolean):Promise<string>;
 openSealedParts?(key:Uint8Array,parts:{path:string;aadBase64:string;bytes:number}[],length:number):Promise<Uint8Array>;
 openSealedPartsFile?(key:Uint8Array,parts:{path:string;aadBase64:string;bytes:number}[],length:number):Promise<RestoredFile>;
}
export interface CloudChunk {plaintextSha256:string;ciphertextSha256:string;plaintextBytes:number;ciphertextBytes:number;saltBase64:string;nonceBase64:string;}
export interface CloudObject {features?:CloudFeatures;entryRef?:{object:string;entryPath:string;encoding:'identity'};objectKeyEnvelope?:{version:1;scope:string;saltBase64:string;nonceBase64:string;ciphertextBase64:string};privateBook?:Record<string,unknown>;privateArticle?:Record<string,unknown>;contentSha256?:string;name:string;encoding:'gzip-chunks-v1'|'gzip'|'identity';originalBytes:number;encodedBytes:number;chunks:CloudChunk[];readerKeyEnvelope?:{version:number;saltBase64:string;nonceBase64:string;ciphertextBase64:string;scope?:string};}
export interface CloudManifest {features?:CloudFeatures;format:'watchrss-cloud-snapshot';schemaVersion:2;snapshotId:string;sourceDeviceId:string;deviceSequence:number;keyVersion:number;createdAtMillis:number;parentHeads:Record<string,string>;observedHeads:Record<string,number>;objects:CloudObject[];settings:Record<string,unknown>;credentialEnvelopes:Record<string,never>;}
export interface LogicalObject {privateBook?:Record<string,unknown>;privateArticle?:Record<string,unknown>;contentSha256?:string;name:string;bytes:Uint8Array;compress?:boolean;}
export interface SnapshotInput {restoreInflate?:(bytes:Uint8Array,maximum:number)=>Promise<Uint8Array>;readRestoreObject?:(manifest:CloudManifest,object:CloudObject,site:RestoreCallsite)=>Promise<Uint8Array>;reuseManifests?:readonly CloudManifest[];removedPrivateArticleUrls?:readonly string[];features?:CloudFeatures;removedObjectNames?:readonly string[];readPreviousChunk?:(hash:string)=>Promise<Uint8Array>;readPreviousObject?:(object:CloudObject)=>Promise<Uint8Array>;removedPrivateArticleIds?:readonly string[];accountKey:Uint8Array;keyVersion:number;sourceDeviceId:string;sequence:number;objects:LogicalObject[];parentHeads:Record<string,string>;observedHeads:Record<string,number>;snapshotId:string;createdAtMillis:number;previous?:CloudManifest;carried?:CloudObject[];settings?:Record<string,unknown>;}
export interface CloudCodecWriteGates {writeV1():boolean;migrationV1?():boolean}

export const CLOUD_CHUNK_BYTES=4*1024*1024;
export const MAX_OBJECT_BYTES=256*1024*1024;
const hashPattern=/^[0-9a-f]{64}$/;

/** Raw content boundaries precede compression; additions do not shift all later bodies. */
export function contentChunks(bytes:Uint8Array):Uint8Array[]{
 const out:Uint8Array[]=[];let start=0,rolling=0;
 for(let i=0;i<bytes.length;i++){rolling=((rolling<<1)+Math.imul(bytes[i]+1,0x9e3779b1))>>>0;const n=i-start+1;if(n>=65536&&((rolling&262143)===0||n>=1048576)){out.push(bytes.subarray(start,i+1));start=i+1;rolling=0;}}
 if(start<bytes.length||!out.length)out.push(bytes.subarray(start));return out;
}

export const joinBytes=(parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((n,b)=>n+b.length,0));let at=0;for(const b of parts){out.set(b,at);at+=b.length;}return out;};
export function checkSnapshot(ok:unknown,message='云快照校验失败'):asserts ok {if(!ok)throw Error(message);}
const size=(v:unknown,max=MAX_OBJECT_BYTES):v is number=>Number.isSafeInteger(v)&&Number(v)>=0&&Number(v)<=max;

export function validateManifest(m:CloudManifest):void {return cpuWork('manifest-validate','items',m.objects?.length??0,()=>{
 checkSnapshot(m&&m.format==='watchrss-cloud-snapshot'&&m.schemaVersion===2,'不支持的云快照格式');
 checkSnapshot(typeof m.snapshotId==='string'&&/^[a-zA-Z0-9-]{1,128}$/.test(m.snapshotId)&&typeof m.sourceDeviceId==='string'&&m.sourceDeviceId.length>0);
 checkSnapshot(size(m.deviceSequence,Number.MAX_SAFE_INTEGER)&&m.deviceSequence>0&&size(m.keyVersion,Number.MAX_SAFE_INTEGER)&&m.keyVersion>0&&size(m.createdAtMillis,Number.MAX_SAFE_INTEGER));
 checkSnapshot(m.parentHeads&&typeof m.parentHeads==='object'&&!Array.isArray(m.parentHeads)&&Object.values(m.parentHeads).every(v=>typeof v==='string'));
 checkSnapshot(m.observedHeads&&typeof m.observedHeads==='object'&&!Array.isArray(m.observedHeads)&&Object.values(m.observedHeads).every(v=>size(v,Number.MAX_SAFE_INTEGER)));
 if(cloudCompatibility(m).opaque)return;
 checkSnapshot(Array.isArray(m.objects)&&m.objects.length<=1024&&new Set(m.objects.map(o=>o.name)).size===m.objects.length);
 checkSnapshot(m.features?.incompat.includes(PRIVATE_OVERLAY_FEATURE)===true?m.objects.some(o=>o.name===PRIVATE_OVERLAY_NAME&&!o.entryRef):!m.objects.some(o=>o.name===PRIVATE_OVERLAY_NAME||o.name.startsWith('private/articles/')),'cloud_format_overlay_invalid');
 for(const o of m.objects){
  checkSnapshot(o&&typeof o.name==='string'&&o.name.length>0);if(cloudCompatibility(o).opaque)continue;
  checkSnapshot(!(o.readerKeyEnvelope&&o.objectKeyEnvelope));
  if(o.objectKeyEnvelope){const e=o.objectKeyEnvelope;checkSnapshot(o.features?.incompat?.includes('r48.object-key.v1')&&e.version===1&&/^migration:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(e.scope));for(const [v,n]of [[e.saltBase64,16],[e.nonceBase64,12],[e.ciphertextBase64,48]] as const){const b=base64ToBytes(v);checkSnapshot(b.length===n&&bytesToBase64(b)===v);}}
  if(o.entryRef){const r=o.entryRef;checkSnapshot(o.features?.incompat?.includes('r48.entry-ref.v1')&&!o.chunks&&!o.readerKeyEnvelope&&!o.objectKeyEnvelope&&r.encoding==='identity'&&typeof r.object==='string'&&typeof r.entryPath==='string'&&!!r.entryPath&&!r.entryPath.startsWith('/')&&!r.entryPath.includes('\\')&&!r.entryPath.includes('\0')&&r.entryPath.split('/').every(p=>p&&p!=='.'&&p!=='..'));const target=m.objects.find(x=>x.name===r.object);checkSnapshot(target&&target!==o&&!target.entryRef&&Array.isArray(target.chunks)&&target.chunks.length>0&&size(o.originalBytes));continue;}
  checkSnapshot(typeof o.name==='string'&&o.name.length>0&&['gzip-chunks-v1','gzip','identity'].includes(o.encoding)&&size(o.originalBytes)&&size(o.encodedBytes)&&Array.isArray(o.chunks)&&o.chunks.length>0&&o.chunks.length<=1024);
  for(const c of o.chunks){checkSnapshot(hashPattern.test(c.plaintextSha256)&&hashPattern.test(c.ciphertextSha256)&&size(c.plaintextBytes,8*1024*1024)&&size(c.ciphertextBytes,8*1024*1024)&&c.ciphertextBytes===c.plaintextBytes+51&&typeof c.saltBase64==='string'&&typeof c.nonceBase64==='string');checkSnapshot(base64ToBytes(c.saltBase64).length===16&&base64ToBytes(c.nonceBase64).length===12);}
  checkSnapshot(o.chunks.reduce((n,c)=>n+c.plaintextBytes,0)===o.encodedBytes);
 }
});}

export function parseManifestText(text:string,node:RawJsonNode=parseRawJson(text,{maxBytes:8*1024*1024})):CloudManifest {
 const manifest=rawJsonValue<CloudManifest>(node);
 bindCloudRaw(manifest,node,{...schemaFields(manifestFields),settings:schemaFields(settingFields)},1048576,[PRIVATE_OVERLAY_FEATURE]);
 if(cloudCompatibility(manifest).opaque){validateManifest(manifest);return manifest;}
 checkSnapshot(Array.isArray(manifest.objects)&&manifest.objects.length<=1024);
 let unknown=0;
 const objectNodes=rawJsonProperty(node,'objects')?.items??[];
 for(let i=0;i<(manifest.objects??[]).length;i++){
  const o=manifest.objects[i],n=objectNodes[i];checkSnapshot(o&&n);
  const chunkNodes=rawJsonProperty(n,'chunks')?.items??[];let nested=0;
  for(let j=0;j<(o.chunks??[]).length;j++){const c=o.chunks[j],cn=chunkNodes[j];checkSnapshot(c&&cn);bindCloudRaw(c,cn,schemaFields(chunkFields),4096);nested+=rawJsonUnknownBytes(cn,schemaFields(chunkFields));}
  for(const [field,keys]of [['privateArticle',recordFields.article],['privateBook',[...recordFields.book,'packagePath']],['readerKeyEnvelope',['version','scope','saltBase64','nonceBase64','ciphertextBase64']],['objectKeyEnvelope',['version','scope','saltBase64','nonceBase64','ciphertextBase64']],['entryRef',['object','entryPath','encoding']]] as [string,readonly string[]][]){const child=rawJsonProperty(n,field);if(child)nested+=rawJsonUnknownBytes(child,schemaFields(keys));}
  bindCloudRaw(o,n,schemaFields(objectFields),4096,['r48.entry-ref.v1','r48.object-key.v1',...(o.privateBook?[BOOK_LIFECYCLE_FEATURE]:[])],nested);
  if(!cloudCompatibility(o).opaque&&o.privateBook&&bookFeatures(o.privateBook))checkSnapshot(o.features?.incompat.includes(BOOK_LIFECYCLE_FEATURE));
  unknown+=rawJsonUnknownBytes(n,schemaFields(objectFields))+nested;
 }
 bindCloudRaw(manifest,node,{...schemaFields(manifestFields),settings:schemaFields(settingFields)},1048576,[PRIVATE_OVERLAY_FEATURE],unknown);
 validateManifest(manifest);
 return manifest;
}

export async function sealCloudBlob(crypto:SnapshotCrypto,key:Uint8Array,plain:Uint8Array,kind:'chunk'|'manifest',aad:string,snapshotId?:string){
 const salt=await crypto.random(16);checkSnapshot(salt.length===16);
 const derived=await crypto.hkdf(key,salt,utf8Encode(kind==='manifest'?`watchrss/cloud/manifest/v2/${snapshotId}`:'watchrss/cloud/chunk/v1'));
 try{const sealed=await crypto.encrypt(derived,utf8Encode(aad),plain);checkSnapshot(sealed.nonce.length===12);return {salt,nonce:sealed.nonce,blob:joinBytes([utf8Encode(kind==='chunk'?'WRSSCC2':'WRSSCM3'),salt,sealed.nonce,sealed.ciphertext])};}
 finally{derived.fill(0);}
}

export async function openCloudBlob(crypto:SnapshotCrypto,key:Uint8Array,blob:Uint8Array,kind:'chunk'|'manifest',aad:string,snapshotId?:string){
 const magic=utf8Decode(blob.subarray(0,7));checkSnapshot(key.length===32&&blob.length>=51&&(kind==='chunk'?magic==='WRSSCC2':magic==='WRSSCM2'||magic==='WRSSCM3'));
 const info=kind==='manifest'&&magic==='WRSSCM3'?`watchrss/cloud/manifest/v2/${snapshotId}`:`watchrss/cloud/${kind}/v1`;
 const derived=await crypto.hkdf(key,blob.slice(7,23),utf8Encode(info));
 try{return await crypto.decrypt(derived,utf8Encode(aad),blob.slice(23,35),blob.slice(35));}finally{derived.fill(0);}
}

export async function decryptCloudManifest(crypto:SnapshotCrypto,key:Uint8Array,id:string,encrypted:Uint8Array):Promise<CloudManifest>{
 const plain=await openCloudBlob(crypto,key,encrypted,'manifest',`watchrss-cloud-manifest-v2:${id}`,id);
 try{
  const text=utf8Decode(plain),round=utf8Encode(text);
  checkSnapshot(await equalBytesAsync(round,plain,{yield:crypto.yieldTurn}));
  const manifest=parseManifestText(text,await parseRawJsonAsync(text,{owner:"cloud-manifest",maxBytes:8*1024*1024,yield:crypto.yieldTurn}));
  checkSnapshot(manifest.snapshotId===id);
  return manifest;
 }catch(error){
  if(error instanceof Error&&error.message==='raw_json_depth')throw Error('cloud_format_depth');
  throw error;
 }finally{plain.fill(0);}
}

export async function sealBodyObjects(crypto:SnapshotCrypto,accountKey:Uint8Array,logicalObjects:readonly LogicalObject[]):Promise<{objects:CloudObject[];newChunks:Map<string,Uint8Array>}>{
 checkSnapshot(accountKey.length===32);
 const reusable=new Map<string,CloudChunk>(),newChunks=new Map<string,Uint8Array>(),objects:CloudObject[]=[];
 const canonical=(c:CloudChunk)=>({...c,saltBase64:bytesToBase64(base64ToBytes(c.saltBase64)),nonceBase64:bytesToBase64(base64ToBytes(c.nonceBase64))});
 for(const logical of logicalObjects){
  checkSnapshot(logical.bytes.length<=MAX_OBJECT_BYTES);
  const chunks:CloudChunk[]=[];let encodedBytes=0;
  for(const slice of contentChunks(logical.bytes)){
   const plain=logical.compress===false?slice:await crypto.gzip(slice);
   const plaintextSha256=await crypto.sha256(plain);encodedBytes+=plain.length;
   let descriptor=reusable.get(plaintextSha256);
   if(!descriptor){
    const {blob,salt,nonce}=await sealCloudBlob(crypto,accountKey,plain,'chunk',`watchrss-cloud-chunk-v1:${plaintextSha256}`);
    const ciphertextSha256=await crypto.sha256(blob);
    descriptor={plaintextSha256,ciphertextSha256,plaintextBytes:plain.length,ciphertextBytes:blob.length,saltBase64:bytesToBase64(salt),nonceBase64:bytesToBase64(nonce)};
    newChunks.set(ciphertextSha256,blob);reusable.set(plaintextSha256,descriptor);
   }
   chunks.push(canonical(descriptor));
  }
  objects.push({...logical.contentSha256?{contentSha256:logical.contentSha256}:{},name:logical.name,encoding:logical.compress===false?'identity':'gzip-chunks-v1',originalBytes:logical.bytes.length,encodedBytes,chunks});
 }
 return {objects,newChunks};
}

export async function restoreCloudObjects(crypto:SnapshotCrypto,key:Uint8Array,manifest:CloudManifest,read:(hash:string)=>Promise<Uint8Array>,selected:readonly CloudObject[]=manifest.objects):Promise<Map<string,Uint8Array>>{
 validateManifest(manifest);if(cloudCompatibility(manifest).opaque)throw Error('cloud_format_opaque');
 const result=new Map<string,Uint8Array>();
 for(const o of selected){
  if(cloudCompatibility(o).opaque)throw Error('cloud_format_opaque');
  if(o.entryRef){
   const target=manifest.objects.find(x=>x.name===o.entryRef!.object);checkSnapshot(target&&!target.entryRef);
   const bytes=(await restoreCloudObjects(crypto,key,manifest,read,[target])).get(target.name);checkSnapshot(bytes);
   const body=await readWrssEntry(bytes,o.entryRef.entryPath,(b,max)=>crypto.gunzip(b,max),{yield:crypto.yieldTurn});
   checkSnapshot(body&&body.length===o.originalBytes,'cloud_entry_ref_missing');
   if(o.contentSha256)checkSnapshot(await crypto.sha256(body)===o.contentSha256,'cloud_entry_ref_hash');
   result.set(o.name,body);continue;
  }
  const parts:Uint8Array[]=[];let total=0,root=key,unwrapped=false;
  try{
   for(let index=0;index<o.chunks.length;index++){
    const c=o.chunks[index];
    if(!unwrapped){
     const envelope=o.objectKeyEnvelope??o.readerKeyEnvelope;
     if(envelope){
      checkSnapshot(envelope.version===1);
      const derived=await crypto.hkdf(key,base64ToBytes(envelope.saltBase64),utf8Encode(o.objectKeyEnvelope?'watchrss/cloud/object-key/v1':'watchrss/cloud/reader-key/v1'));
      try{root=await crypto.decrypt(derived,utf8Encode(`${o.objectKeyEnvelope?'watchrss-object-key-v1':'watchrss-reader-key-v1'}:${envelope.scope||o.name}`),base64ToBytes(envelope.nonceBase64),base64ToBytes(envelope.ciphertextBase64));checkSnapshot(root.length===32);}
      finally{derived.fill(0);}
     }
     unwrapped=true;
    }
    const blob=await read(c.ciphertextSha256);
    checkSnapshot(blob.length===c.ciphertextBytes&&await crypto.sha256(blob)===c.ciphertextSha256);
    checkSnapshot(bytesToBase64(blob.subarray(7,23)).replace(/=+$/,'')===c.saltBase64.replace(/=+$/,'')&&bytesToBase64(blob.subarray(23,35)).replace(/=+$/,'')===c.nonceBase64.replace(/=+$/,''));
    const plain=await openCloudBlob(crypto,root,blob,'chunk',`watchrss-cloud-chunk-v1:${c.plaintextSha256}`);
    checkSnapshot(plain.length===c.plaintextBytes&&await crypto.sha256(plain)===c.plaintextSha256);
    const part=o.encoding==='gzip-chunks-v1'?await crypto.gunzip(plain,Math.min(CLOUD_CHUNK_BYTES,o.originalBytes-total)):plain;
    total+=part.length;checkSnapshot(total<=(o.encoding==='gzip'?o.encodedBytes:o.originalBytes));
    parts.push(part);
   }
   const bytes=o.encoding==='gzip'?await crypto.gunzip(joinBytes(parts),o.originalBytes):joinBytes(parts);
   checkSnapshot(bytes.length===o.originalBytes);
   if(o.contentSha256)checkSnapshot(await crypto.sha256(bytes)===o.contentSha256);
   result.set(o.name,bytes);
  }finally{if(root!==key)root.fill(0);}
 }
 return result;
}
