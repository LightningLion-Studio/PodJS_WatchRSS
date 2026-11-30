/** N07 local-only recovery. Recovery ciphertext never leaves the local store. */
import {ContentSha256} from '@podjs/framework/content-sha256';
import {encodeBase64,decodeBase64} from '@podjs/framework/bytes';
import type {Statement} from '@podjs/framework/sql-projection';
import type {Resource} from '@podjs/framework/resource-journal';
import {canonical,digest,jsonBytes,parseCanonicalJson,bytes,hexId,oid,exact,uint,nextD64,compareD64,type Kind} from './protocol';
import {toWire} from './business';
import type {ChoiceWriteWitness} from './account-control';
import {checkCapture,type Capture,type SyncState} from './state';
import {chunkedValues,INLINE_VALUE_BYTES,type WatchProjectionStore,type LocalCipher} from './store';
import {CHUNKED_REF_KEY,chunkedRef} from '@podjs/framework/chunked-aead';
import type {WatchSpaceStore} from './space-store';
import {SEVEN_DAYS} from './eviction';
import {LEGACY_BODY_SCHEMA,WatchLegacyBody,type LegacyBodyArchive,type LegacyBodyRef,type LegacyBodySource} from './legacy-body';
export type RecoveryValue={kind:Kind;value:Record<string,any>;bodyRefs:string[]};
export type NativeBodySource=Pick<LegacyBodySource,'size'|'sha256'>&{open:()=>Promise<LegacyBodySource>};
export type ChoiceRecoveryValue=RecoveryValue&{nativeBody?:NativeBodySource};
export type RecoveryDelta={version:2;changes:({id:string;kind:'set';value:Record<string,any>}|{id:string;kind:'remove'})[];editBase:SyncState['editBase'];bodyRefs:string[];articleBodies?:Record<string,LegacyBodyRef>;bookBodies?:Record<string,LegacyBodyRef>};
export type RecoveryCopy={copyId:string;header:any;nonce:string;ciphertext:string};
export type RecoveryPin={copyId:string;bodyRefs:string[];expiresAtMillis:number};
export type RecoveryEditPin={editId:string;localChangeRevision:string;copy:RecoveryCopy};
export type RecoveryFile={oid:string;path:string;offset:number;length:number;storedBytes:number};
export interface RecoveryPort {
 /** Independent per-account/repo local key. Never the cloud content key. */
 cipher:LocalCipher;randomId:()=>Promise<string>;trustedNow:()=>number|null;
 yieldControl?:()=>Promise<void>;
 /** Must authenticate recipe edges/AEAD and return the exact necessary closure.
  * Raw bytes are hashed again below, before a recovery copy can be committed. */
 source:(refs:string[],changes:RecoveryDelta['changes'],archivedBodies?:ReadonlySet<string>,witness?:ChoiceWriteWitness)=>Promise<{oid:string;size:number;read:(offset:number,length:number)=>Promise<Uint8Array>}[]>;
 /** Reserves worst-case persistent quota, released after commit or failure. */
 reserve:(bytes:number)=>Promise<()=>Promise<void>>;
 /** Both phases of a journaled cloud choice use the same quota owner. */
 choiceQuota?:{
  reserve:(bytes:number,requestId:string)=>Promise<()=>Promise<void>>;
  clear:(requestId:string)=>Statement;
 };
 /** Authenticated CURRENT business rows + fresh SignedAvailability for every
  * necessary recipe/blob closure. No upload/lease/custody receipt can substitute. */
 acknowledge?:(delta:RecoveryDelta,read:(ref:string)=>Promise<Uint8Array[]>,check?:()=>Promise<void>)=>Promise<{expiresAtMillis:number}>;
}
/** Recovery uses the authenticated v2 business representation: fractional
 * runtime reading progress is stored as exact integer micros, per section 14. */
export function recoveryBusiness(kind:Kind,value:Record<string,any>){
 let input=value;if(Object.hasOwn(value,'readingProgressMicros')){if(Object.hasOwn(value,'readingProgress'))throw Error('invalid_schema');uint(value.readingProgressMicros,1000000);input={...value,readingProgress:value.readingProgressMicros/1000000};delete input.readingProgressMicros;}
 const wire=toWire(kind,input);return {...wire.meta,...wire.state};
}
function normalizeRecoveryRecord(entry:RecoveryValue|undefined){
 if(!entry)return null;
 exact(entry,['kind','value','bodyRefs']);if(!Array.isArray(entry.bodyRefs))throw Error('invalid_schema');
 return {kind:entry.kind,value:recoveryBusiness(entry.kind,entry.value)};
}
function* recoveryChanges(local:Record<string,RecoveryValue>,cloud:Record<string,RecoveryValue>,editBase:SyncState['editBase'],capturedKeys?:string[]):Generator<void,RecoveryDelta>{
 const keys=capturedKeys??[...new Set([...Object.keys(local),...Object.keys(cloud)])],changes:RecoveryDelta['changes']=[],refs=new Set<string>();
 if(new Set(keys).size!==keys.length)throw Error('invalid_schema');
 for(const id of [...keys].sort()){
  hexId(id,64);const l=local[id],before=normalizeRecoveryRecord(l),after=normalizeRecoveryRecord(cloud[id]);
  if(canonical(before)!==canonical(after)){
   if(l&&before){changes.push({id,kind:'set',value:before.value});for(const ref of l.bodyRefs){oid(ref,ref.split(':')[0]);if(!/^(recipe|blob):/.test(ref))throw Error('invalid_oid');refs.add(ref);}}
   else if(after)changes.push({id,kind:'remove'});
  }
  yield;
 }
 return {version:2,changes,editBase:{...editBase},bodyRefs:[...refs].sort()};
}
export function recoveryDelta(local:Record<string,RecoveryValue>,cloud:Record<string,RecoveryValue>,editBase:SyncState['editBase'],capturedKeys?:string[]):RecoveryDelta {
 const work=recoveryChanges(local,cloud,editBase,capturedKeys);let step=work.next();
 while(!step.done)step=work.next();
 return step.value;
}
export class WatchRecovery {
 constructor(readonly projection:WatchProjectionStore,readonly cache:WatchSpaceStore,readonly ports:RecoveryPort){}
 private nativeBodies(){return new WatchLegacyBody(this.cache.journal.db,this.ports.cipher,this.cache.binding+'#native-recovery');}
 async reclaimChoiceQuota(requestId:string){
  const quota=this.ports.choiceQuota;
  if(quota)await this.cache.journal.db.transaction([quota.clear(requestId)]);
 }
 async setKeep(enabled:boolean){const state=await this.projection.readState();await this.projection.controlUpdate(state,{...state,keepDiscardedLocalChanges7Days:enabled});}
 /** N1: a delta above one AEAD block (a long note) is stored as chunk rows
  * owned by its copyId; the copy in state keeps only a sealed small ref. */
 private chunks(){return chunkedValues(this.cache.journal.db,this.ports.cipher,this.cache.binding+'#recovery');}
 private async seal(header:any,value:any,statements:Statement[]=[]):Promise<RecoveryCopy>{const raw=jsonBytes(value);let sealedValue=value;
  if(raw.length>INLINE_VALUE_BYTES){
   const store=this.chunks();
   // A retry may have a different trusted clock or optional recovery setting.
   // Do not reuse chunks sealed for the previous header or delta.
   const version=header.retainedUnsentNotes?digest([header,value]):'';
   const ref=await store.write(header.copyId,version,canonical(header),raw);
   statements.push(...store.guard(ref));
   if(version)statements.push(store.keepOnly(header.copyId,version));
   sealedValue={[CHUNKED_REF_KEY]:ref};
  }
  const sealed=JSON.parse(await this.ports.cipher.seal(canonical(header),sealedValue));if(typeof sealed.nonceBase64!=='string'||typeof sealed.ciphertextBase64!=='string')throw Error('invalid_local_cipher');return {copyId:header.copyId,header,nonce:sealed.nonceBase64,ciphertext:sealed.ciphertextBase64};}
 async read(copy:RecoveryCopy):Promise<RecoveryDelta>{hexId(copy.copyId,32);if(copy.header.copyId!==copy.copyId||copy.header.domain!=='wrss.sync.v2/local-recovery'||copy.header.binding!==this.cache.binding)throw Error('authentication_required');const value=await this.ports.cipher.open(canonical(copy.header),canonical({nonceBase64:copy.nonce,ciphertextBase64:copy.ciphertext})),ref=chunkedRef(value);
  if(!ref)return value;
  if(ref.owner!==copy.copyId||(copy.header.retainedUnsentNotes?!/^[0-9a-f]{64}$/.test(ref.version):ref.version!==''))throw Error('authentication_required');
  return parseCanonicalJson(await this.chunks().read(ref,canonical(copy.header)));}
 /** Chunk rows of copies no longer named by a copy or an edit pin of `state`. */
 private sweep(state:SyncState):Statement{const keep=[...new Set([...(state.recoveryCopies??[]).map(c=>c.copyId),...(state.recoveryEditPins??[]).map(p=>p.copy.copyId)])];
  return {sql:'DELETE FROM podjs_sql_value_chunks WHERE binding=?'+(keep.length?' AND owner NOT IN ('+keep.map(()=>'?').join(',')+')':''),params:[this.cache.binding+'#recovery',...keep]};}
 private async checkRecords(state:SyncState){
  const copies=state.recoveryCopies??[],pins=state.recoveryPins??[],ids=new Set<string>();if(copies.length!==pins.length)throw Error('recovery_inconsistent');
  const nativeRefs=new Map<string,LegacyBodyRef[]>();
  for(const c of copies){hexId(c.copyId,32);if(ids.has(c.copyId)||c.copyId!==c.header.copyId)throw Error('recovery_inconsistent');ids.add(c.copyId);const pin=pins.filter(p=>p.copyId===c.copyId);if(pin.length!==1||pin[0].expiresAtMillis!==c.header.expiresAtMillis||c.header.expiresAtMillis!==c.header.createdAtMillis+SEVEN_DAYS)throw Error('recovery_inconsistent');const delta=await this.read(c);if(canonical(delta.bodyRefs)!==canonical(pin[0].bodyRefs))throw Error('recovery_inconsistent');nativeRefs.set(c.copyId,[...Object.values(delta.articleBodies??{}),...Object.values(delta.bookBodies??{})]);}
  const edits=new Set<string>();for(const p of state.recoveryEditPins??[]){if(edits.has(p.editId)||p.editId!==digest({copyId:p.copy.copyId,revision:p.localChangeRevision})||compareD64(p.localChangeRevision,state.localChangeRevision)>0)throw Error('recovery_inconsistent');edits.add(p.editId);await this.read(p.copy);if(!await this.cache.journal.row('edit-recovery:'+p.editId))throw Error('recovery_inconsistent');}
  return nativeRefs;
 }
 /** The caller supplies already prepared business apply/ACK statements. All
  * changes, recovery reference and pins commit at the prepared SQL snapshot.
  * Journal validity uses only the authenticated head and local business edits.
  * This entry must be invoked only after explicit choices/cloud confirmation. */
 async applyCloud(input:{capture:Capture;local:Record<string,RecoveryValue>;cloud:Record<string,RecoveryValue>;capturedKeys?:string[];requiredRecovery?:{keys:string[];copyId:string};explicitCloudChoice:true;next:SyncState;statements:Statement[];incomingBody?:LegacyBodyRef;incomingMetadata?:true;nativeBodies?:ReadonlyMap<string,NativeBodySource>;witness?:ChoiceWriteWitness;releaseProjection?:()=>Promise<void>}){
  if(input.explicitCloudChoice!==true)throw Error('choice_pending');const before=await this.projection.readState();checkCapture(before,input.capture);await this.checkRecords(before);
  const next={...input.next,recoveryCopies:[...before.recoveryCopies??[]],recoveryPins:[...before.recoveryPins??[]],recoveryClock:before.recoveryClock??0,recoveryEditPins:[...before.recoveryEditPins??[]]};
  // The caller cannot alter recovery references through next state.
  // Unencodable retained notes are pending in local recovery even when the
  // user has disabled the optional archive of discarded changes.
  const required=input.requiredRecovery;
  const requestId=before.cloud?.pendingCloudChoice?.requestId;
  const quota=this.ports.choiceQuota;
  const quotaCleanup=quota&&requestId?[quota.clear(requestId)]:[];
  const keep=before.keepDiscardedLocalChanges7Days;
  const work=recoveryChanges(input.local,input.cloud,before.editBase,keep?input.capturedKeys:required?.keys??input.capturedKeys);
  let deltaStep=work.next(),processed=0;
  while(!deltaStep.done){if(++processed%32===0)await this.ports.yieldControl?.();deltaStep=work.next();}
  const delta=deltaStep.value;
  const incomingBody=input.incomingBody;
  if(incomingBody){
   const id=input.capturedKeys?.[0],record=id?input.local[id]:undefined;
   if(input.capturedKeys?.length!==1||!id||!record||!['book','article','asset'].includes(record.kind)||delta.bodyRefs.length)throw Error('closure_incomplete');
   if(!delta.changes.length)delta.changes.push({id,kind:'set',value:recoveryBusiness(record.kind,record.value)});
  }
  if((!keep&&!required)||(!delta.changes.length&&!incomingBody)){
   const statements=incomingBody?[...input.statements,this.projection.legacyBodies.drop(incomingBody)]:input.statements;
   await this.projection.choiceUpdate(before,next,[...statements,...quotaCleanup],'choice_apply',input.next.stateVersion);return null;
  }
  const now=this.ports.trustedNow();if(now===null||!Number.isSafeInteger(now)||now<(before.recoveryClock??0)||now>Number.MAX_SAFE_INTEGER-SEVEN_DAYS)throw Error('clock_unknown');
  const copyId=required?.copyId??await this.ports.randomId();hexId(copyId,32);if(next.recoveryCopies.some(c=>c.copyId===copyId)||next.recoveryPins.some(p=>p.copyId===copyId))throw Error('idempotency_conflict');
  if(incomingBody)await this.projection.legacyBodies.verify(incomingBody);
  const native=delta.changes.flatMap(change=>{
   const kind=input.local[change.id]?.kind;
   const source=change.kind==='set'&&(kind==='article'||kind==='book')?input.nativeBodies?.get(change.id):undefined;
   return source?[{id:change.id,kind,source,ref:{owner:digest([copyId,change.id,source.sha256]),size:source.size,sha256:source.sha256}}]:[];
  });
  for(const [kind,field] of [['article','articleBodies'],['book','bookBodies']] as const){
   const bodies=native.filter(body=>body.kind===kind);
   if(bodies.length)delta[field]=Object.fromEntries(bodies.map(body=>[body.id,body.ref]));
  }
  // The separately authenticated transport bytes have no cloud recipe. Every
  // ordinary recipe named by the recovery delta still requires its closure.
  const sources=(incomingBody||input.incomingMetadata)&&!delta.bodyRefs.length?[]:await this.ports.source(delta.bodyRefs,delta.changes,new Set(native.map(body=>body.id)),input.witness);if(canonical(sources.map(s=>s.oid).sort())!==canonical(delta.bodyRefs))throw Error('closure_incomplete');
  let worst=jsonBytes(delta).length*3+16384;for(const source of sources){uint(source.size);if(source.size>266264)throw Error('object_too_large');worst+=source.size*3+16384;}
  for(const body of native){uint(body.ref.size);hexId(body.ref.sha256,64);worst+=body.ref.size*3+16384;}
  uint(worst);
  // The projection was prepared and budgeted before recovery. Release its
  // reservation before staging recovery, while keeping their final CAS atomic.
  await input.releaseProjection?.();
  let release:Awaited<ReturnType<RecoveryPort['reserve']>>;
  try{release=await (quota&&requestId?quota.reserve(worst,requestId):this.ports.reserve(worst));}catch(error){
   if(!input.releaseProjection)throw error;
   throw Object.assign(Error('storage_pressure'),{cause:error});
  }
  const resources:Resource[]=[],files:RecoveryFile[]=[],nativeStore=this.nativeBodies();let committed=false;
  try{
   if(native.length){
    await this.cache.journal.db.transaction([{sql:LEGACY_BODY_SCHEMA},nativeStore.discardIncomplete()]);
    for(const {source,ref} of native){await nativeStore.stage(ref,await source.open(),()=>{});await nativeStore.verify(ref);}
   }
   for(const source of sources){const hash=new ContentSha256();for(let at=0;at<source.size;at+=65536){const length=Math.min(65536,source.size-at),part=await source.read(at,length);if(part.length!==length)throw Error('closure_incomplete');hash.update(part);
     const id=digest({copyId,oid:source.oid,offset:at}),path=this.cache.binding+'/'+id+'.recovery',aad=canonical({domain:'wrss.sync.v2/local-recovery-body',binding:this.cache.binding,copyId,oid:source.oid,offset:at,length}),sealed=await this.ports.cipher.seal(aad,{dataBase64:encodeBase64(part)}),data=bytes(sealed);
     const resource={id,path,bytes:data.length};await this.cache.register([resource]);resources.push(resource);
     await this.cache.files.publish(path,data);const [roundtrip]=await this.cache.files.read([{path,offset:0,length:data.length}]);if(canonical(parseCanonicalJson(roundtrip))!==sealed)throw Error('storage_error');await this.ports.cipher.open(aad,sealed);
     files.push({oid:source.oid,path,offset:at,length,storedBytes:data.length});
    }if(source.oid.split(':sha256:')[1]!==hash.finish())throw Error('hash_mismatch');
   }
   const header={domain:'wrss.sync.v2/local-recovery',version:2,binding:this.cache.binding,copyId,createdAtMillis:now,expiresAtMillis:now+SEVEN_DAYS,localChangeRevision:before.localChangeRevision,accountOid:input.capture.accountOid,...(required?{retainedUnsentNotes:true}:{}),...(incomingBody?{incomingBody}:{})},chunkGuards:Statement[]=[],copy=await this.seal(header,delta,chunkGuards);
   if(canonical(await this.read(copy))!==canonical(delta))throw Error('storage_error');
   // Body files are durable before state CAS. Uncommitted files carry no pin.
   next.recoveryCopies.push(copy);next.recoveryPins.push({copyId,bodyRefs:delta.bodyRefs,expiresAtMillis:header.expiresAtMillis});next.recoveryClock=now;
   const bodyRecord=await this.cache.cipher.seal(this.cache.aad('recovery-files:'+copyId),files),statements=[...chunkGuards,...(incomingBody?this.projection.legacyBodies.activation([incomingBody]):[]),...nativeStore.activation(native.map(body=>body.ref)),this.cache.journal.insert('recovery:'+copyId,'z:'+copyId,bodyRecord),...this.cache.journal.attach('recovery:'+copyId,resources.map(r=>r.id)),...input.statements];
   await this.projection.choiceUpdate(before,next,[...statements,...quotaCleanup],'choice_apply',input.next.stateVersion);committed=true;return copy;
  }finally{
   if(native.length&&!committed)try{await this.cache.journal.db.transaction([nativeStore.discardIncomplete()]);}catch{}
   try{await this.cache.unstage(resources);}finally{await release();}
   if(!committed)try{await this.cache.collect();}catch{}
  }
 }
 /** Trusted time watermark is durable. Expiry removes ciphertext references and
  * pins at one CAS. Physical release follows the committed reference deletion. */
 async purgeRecovery(trustedNow:number|null){
  const before=await this.projection.readStableState(),nativeRefs=await this.checkRecords(before);if(trustedNow===null||!Number.isSafeInteger(trustedNow)||trustedNow<(before.recoveryClock??0))return {purged:0};
  const expired=(before.recoveryCopies??[]).filter(c=>c.header.expiresAtMillis<=trustedNow),ids=new Set(expired.map(c=>c.copyId));
  const next={...before,recoveryClock:trustedNow,recoveryCopies:(before.recoveryCopies??[]).filter(c=>!ids.has(c.copyId)),recoveryPins:(before.recoveryPins??[]).filter(p=>!ids.has(p.copyId))};
  const statements:Statement[]=[];for(const id of ids){statements.push(this.cache.journal.detach('recovery:'+id),{sql:'DELETE FROM podjs_resource_rows WHERE binding=? AND id=?',params:[this.cache.binding,'recovery:'+id]});}
  for(const copy of expired)if(copy.header.incomingBody)statements.push(this.projection.legacyBodies.drop(copy.header.incomingBody));
  const nativeStore=this.nativeBodies();
  for(const id of ids)for(const ref of nativeRefs.get(id)??[])statements.push(nativeStore.drop(ref));
  statements.push(this.sweep(next));await this.projection.controlUpdateStable(before,next,statements);await this.releaseAcknowledgedEdits();const freed=await this.cache.collect();return {purged:expired.length,...freed};
 }
 /** Explicit user restore creates new pending edits under the current account.
  * The prepare callback returns SQL only; it must not mutate before the CAS. */
 async restoreAsEdits(copyId:string,prepare:(delta:RecoveryDelta,archive?:LegacyBodyArchive,native?:ReadonlyMap<string,LegacyBodyArchive>)=>Promise<Statement[]>){
  const before=await this.projection.readState();await this.checkRecords(before);const copy=before.recoveryCopies?.find(c=>c.copyId===copyId);if(!copy||!before.account)throw Error('object_missing');const delta=await this.read(copy);
  for(const ref of delta.bodyRefs)await this.readBody(copy,ref);
  const ref=copy.header.incomingBody as LegacyBodyRef|undefined;
  const archive:LegacyBodyArchive|undefined=ref?{ref,read:visit=>this.projection.legacyBodies.verify(ref,visit)}:undefined;
  const nativeStore=this.nativeBodies(),native=new Map<string,LegacyBodyArchive>(),restoredIds=new Set(delta.changes.filter(change=>change.kind==='set').map(change=>change.id));
  for(const [id,ref] of [...Object.entries(delta.articleBodies??{}),...Object.entries(delta.bookBodies??{})]){
   hexId(id,64);
   if(!restoredIds.has(id)||native.has(id))throw Error('recovery_inconsistent');
   native.set(id,{ref,read:visit=>nativeStore.verify(ref,visit)});
  }
  const statements=await prepare(delta,archive,native),revision=nextD64(before.localChangeRevision),next={...before,localChangeRevision:revision,hasUnsentEdits:true,recoveryEditPins:[...before.recoveryEditPins??[]],editBase:before.hasUnsentEdits||before.pendingChoice?before.editBase:{accountOid:before.account.oid,generation:before.account.generation}};
  if(delta.bodyRefs.length){
   const row=await this.cache.journal.row('recovery:'+copyId);if(!row)throw Error('object_missing');
   const files:RecoveryFile[]=await this.cache.cipher.open(this.cache.aad('recovery-files:'+copyId),row.value),editId=digest({copyId,revision});
   // The descriptor retains the original copyId/AAD. It survives expiry of the
   // seven-day copy, independently of any other restore of that same copy.
   next.recoveryEditPins.push({editId,localChangeRevision:revision,copy});
   statements.push(...this.cache.journal.replace(row,row.value),this.cache.journal.insert('edit-recovery:'+editId,'z:edit:'+editId,row.value));
   for(let at=0;at<files.length;at+=32)statements.push(...this.cache.journal.attach('edit-recovery:'+editId,files.slice(at,at+32).map(f=>digest({copyId,oid:f.oid,offset:f.offset}))));
  }
  await this.projection.choiceUpdate(before,next,statements);return delta.changes.length;
 }
 /** Explicit durable source for the restored edit, including after N07 expiry. */
 async readEditBody(editId:string,ref:string){const pin=(await this.projection.readStableState()).recoveryEditPins?.find(p=>p.editId===editId);if(!pin)throw Error('object_missing');return this.readPinnedBody(pin.copy,ref,'edit-recovery:'+editId);}
 async readBody(copy:RecoveryCopy,ref:string){
  if(await this.cache.journal.row('recovery:'+copy.copyId))return this.readPinnedBody(copy,ref,'recovery:'+copy.copyId);
  const pin=(await this.projection.readStableState()).recoveryEditPins?.find(p=>canonical(p.copy)===canonical(copy));if(!pin)throw Error('object_missing');return this.readEditBody(pin.editId,ref);
 }
 /** Only an uploaded revision AND current cloud closure acknowledgement can
  * retire an edit owner. Expiry and clearing hasUnsentEdits alone cannot. */
 async releaseAcknowledgedEdits(){
  if(!this.ports.acknowledge)return {released:0};let released=0;const initial=await this.projection.readStableState();await this.checkRecords(initial);
  for(const pin of initial.recoveryEditPins??[]){
   const before=await this.projection.readStableState();if(before.pendingChoice||before.hasUnsentEdits||!before.account||compareD64(before.acknowledgedLocalChangeRevision??'0',pin.localChangeRevision)<0)continue;
   if(!before.recoveryEditPins?.some(p=>canonical(p)===canonical(pin)))continue;
   const now=this.ports.trustedNow();if(now===null||!Number.isSafeInteger(now)||now<(before.recoveryClock??0))continue;
   const check=async()=>{if(canonical(before)!==canonical(await this.projection.readStableState()))throw Error('choice_stale');};
   let proof:{expiresAtMillis:number};try{proof=await this.ports.acknowledge(await this.read(pin.copy),ref=>this.readEditBody(pin.editId,ref),check);}catch{continue;}
   const current=this.ports.trustedNow();if(current===null||!Number.isSafeInteger(current)||current<now||!Number.isSafeInteger(proof.expiresAtMillis)||current>=proof.expiresAtMillis)continue;
   const unpinned={...before,recoveryEditPins:before.recoveryEditPins.filter(p=>p.editId!==pin.editId)};
   await this.projection.controlUpdateStable(before,unpinned,[this.sweep(unpinned),
    this.cache.journal.detach('edit-recovery:'+pin.editId),{sql:'DELETE FROM podjs_resource_rows WHERE binding=? AND id=?',params:[this.cache.binding,'edit-recovery:'+pin.editId]},
   ]);released++;
  }return {released};
 }
 private async readPinnedBody(copy:RecoveryCopy,ref:string,owner:string){
  const delta=await this.read(copy);if(!delta.bodyRefs.includes(ref))throw Error('object_missing');const row=await this.cache.journal.row(owner);if(!row)throw Error('object_missing');const files:RecoveryFile[]=await this.cache.cipher.open(this.cache.aad('recovery-files:'+copy.copyId),row.value),hash=new ContentSha256(),parts:Uint8Array[]=[];
  for(const f of files.filter(f=>f.oid===ref).sort((a,b)=>a.offset-b.offset)){const [data]=await this.cache.files.read([{path:f.path,offset:0,length:f.storedBytes}]),aad=canonical({domain:'wrss.sync.v2/local-recovery-body',binding:this.cache.binding,copyId:copy.copyId,oid:ref,offset:f.offset,length:f.length}),opened=await this.ports.cipher.open(aad,canonical(parseCanonicalJson(data))),part=decodeBase64(opened.dataBase64);if(part.length!==f.length||f.offset!==parts.reduce((n,p)=>n+p.length,0))throw Error('hash_mismatch');parts.push(part);hash.update(part);}
  if(ref.split(':sha256:')[1]!==hash.finish())throw Error('hash_mismatch');return parts;
 }
}
