import type {IndexObjectCache} from './index-object-cache';
import {canonical,digest,jsonBytes,parseCanonicalJson,bytes,hexId,oid,exact,checkD64,compareD64,nextD64,uint,entityKey,validateScope,type Scope} from './protocol';
import {sameScope,features,b64,unb64,indexRow} from './wire';
import {authenticatePath,type ApprovedKey,type Pins} from './head-pins';
import {openV2,objectOid,type EnvelopeCrypto,sealV2} from './sealed';
import {signCommit,signControl,verifyCommit,verifySigned,type SigningPort} from './signing';
import {readTree,buildTree} from './merkle';
import {readConflicts,conflictNeutral,noteEditDigest} from './notes-conflict';
import {businessAuditBinding,fromWire} from './business';
import {observeAccount,queuedReadOnly,type SyncState} from './state';
import {PAGE_BYTES,ObservationReadOnly,type WatchProjectionStore} from './store';
import {SyncV2Http,SyncV2Error} from './http';
import {NOTE_SEGMENTS_FEATURE,NOTE_TEXT_BUDGET,measureNote,readSegmentedNote,splitOrdinary,type ClosurePorts} from './note-segments';
import {storedSegments} from './publisher';
import type {Statement} from '@podjs/framework/sql-projection';
import {hex,sha256Hex} from '@podjs/framework/crypto';
import {noteUpsert} from './note-rows';
const missing=(error:unknown)=>error instanceof SyncV2Error&&error.code==='object_missing';
/** 25.5 closure ports over the authenticated window. Missing objects/tables are
 * null (closure_incomplete is decided by the caller's order). Malformed
 * mappings and tables are invalid_schema, never a host TypeError. */
export function noteClosurePorts(http:Pick<SyncV2Http,'scope'|'stateRefs'>,read:(id:string)=>Promise<Uint8Array>,crypto:EnvelopeCrypto&SigningPort,keys:import('./sealed').ObjectKeys,approved:(deviceId:string)=>Promise<ApprovedKey>,windowId:string):ClosurePorts{
 const scope=http.scope;
 return {
  async object(id){try{return await read(id);}catch(error){if(missing(error))return null;throw error;}},
  async refs(stateOid){let mapping:any;try{mapping=await http.stateRefs(windowId,stateOid);}catch(error){if(missing(error))return null;throw error;}
   const id=mapping?.refsOid;if(typeof id!=='string'||!/^state-refs:sha256:[a-f0-9]{64}$/.test(id))return {mapping,raw:new Uint8Array(0)};
   try{return {mapping,raw:await read(id)};}catch(error){if(missing(error))return {mapping,raw:null};throw error;}},
  async open(id,raw){const opened=await openV2(crypto,keys.id,keys.readContentKey??keys.content,scope,id,raw);if(opened.header.type!=='state')throw Error('invalid_schema');if(!keys.readContentKey&&opened.header.keyVersion!==keys.version)throw Error('unsupported_feature');return opened.value;},
  async verifyRefs(stateOid,read){
   const m=read.mapping;try{exact(m,['version','scope','parentOid','refsOid','authorDeviceId','keyId','totalBytes']);validateScope(m.scope);}catch{throw Error('invalid_schema');}sameScope(m.scope,scope);
   try{if(m.version!==2||m.parentOid!==stateOid)throw Error();oid(m.refsOid,'state-refs');hexId(m.authorDeviceId,32);hexId(m.keyId,32);if(uint(m.totalBytes,262144)===0)throw Error();}catch{throw Error('invalid_schema');}
   const refs=parseCanonicalJson(read.raw!);try{exact(refs,['body','signature']);exact(refs.body,['scope','stateOid','segmentOids']);validateScope(refs.body.scope);}catch{throw Error('invalid_schema');}sameScope(refs.body.scope,scope);
   const b=refs.body;try{if(b.stateOid!==stateOid||!Array.isArray(b.segmentOids)||b.segmentOids.length>2048)throw Error();for(const id of b.segmentOids)oid(id,'state');}catch{throw Error('invalid_schema');}
   const signer=await approved(m.authorDeviceId);if(signer.keyId!==m.keyId)throw Error('signature_invalid');await verifySigned(crypto,signer.publicKey,'wrss.sync.v2/state-refs-sign',b,refs.signature);return b.segmentOids;
  },
 };
}
/** Per-row metadata kept across a streamed pull; never text or ciphertext. */
interface ObservedRow {entityKey:string;note:boolean;noteId:string;deleted:boolean;noteRevision:string|null;unopenable:string|null}
/** F1 local status: notes this device cannot open (keyed by noteId). The row is
 * retained and republished unchanged; the local note keeps its prior version. */
export type UnopenableNotes=Record<string,{entityKey:string;code:string;deleted:boolean}>;
const unopenableNotes=(seen:readonly ObservedRow[]):UnopenableNotes=>Object.fromEntries(seen.filter(r=>r.unopenable).map(r=>[r.noteId,{entityKey:r.entityKey,code:r.unopenable!,deleted:r.deleted}]));
export interface CloudIndexOptions {progress?:()=>import('../cloud/sync-progress').SyncProgress|undefined;noteSegments?:boolean;noteTextBudget?:number;indexObjects?:IndexObjectCache;readConcurrency?:number;shouldPauseDownload?:()=>boolean}
export class CloudIndexDownloadPaused extends Error {
 constructor(){super('cloud_v2_pending');}
}
export type CloudPullResult={empty:boolean;readOnly?:boolean;rows?:number;awaitingUser?:boolean;bodyReads?:number;checkpointHit?:boolean;rebuildRequired?:boolean;rebuilt?:boolean};
export const placeholder=(row:any)=>row.bodyRevision===null?'no-body':row.recipeOid===null?'source-pending':'body-not-downloaded';
export const placeholderText=(row:any)=>row.bodyRevision===null?null:row.recipeOid===null?'正文尚未就绪':'正文尚未下载';
const copy=<T>(v:T):T=>JSON.parse(canonical(v));
const uuid=(b:Uint8Array)=>{const h=hex(Uint8Array.from(b,(v,i)=>i===6?(v&0x0f)|0x40:i===8?(v&0x3f)|0x80:v));return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;};
/** N1: noteId of a keep-both copy, derived from device key, scope, entity and
 * quarantine baseline digest. A crash re-run recreates the same one note. */
const copyNoteId=(scope:Scope,key:Uint8Array,entity:string,baseline:string)=>uuid(Uint8Array.from(sha256Hex(bytes(canonical({domain:'wrss.sync.v2/quarantine-copy',scope,key:hex(key),entityKey:entity,baseline}))).match(/../g)!.slice(0,16).map(x=>parseInt(x,16))));
/** P2 index coordinator. No body export, worker, history restore or local framing. */
export class WatchCloudIndex {
 constructor(private readonly store:WatchProjectionStore,private readonly http:SyncV2Http,private readonly crypto:EnvelopeCrypto&SigningPort,private readonly keys:import('./sealed').ObjectKeys,private readonly approved:(deviceId:string)=>Promise<ApprovedKey>,private readonly bootstrap:(window:any)=>Promise<void>,private readonly now:()=>number=Date.now,private readonly rebuild?:()=>Promise<void>,private readonly options:CloudIndexOptions={}){}
 private get supported(){return this.options.noteSegments===true?['note-conflicts.v1',NOTE_SEGMENTS_FEATURE]:['note-conflicts.v1'];}
 private get scope(){return this.http.scope;}
 private current(state:SyncState){return {pins:{accountOid:null,authors:{},seenOids:[]},headers:{},cursor:'0',current:null,deviceSequence:'0',pendingPublish:null,...state.cloud};}
 async pull(window:any,readOnly=false,signingFingerprint?:string):Promise<CloudPullResult>{
  try{return await this.pullOnce(window,readOnly,signingFingerprint);}catch(error){if(error instanceof ObservationReadOnly)return this.pullOnce(window,true,signingFingerprint);throw error;}
 }
 private async pullOnce(window:any,readOnly:boolean,signingFingerprint?:string):Promise<CloudPullResult>{
  if((await this.store.readStableState()).cloud?.witnessConflict)throw Error('ref_continuity_unavailable');
  const capabilities=await this.http.capabilities();sameScope(window.scope,this.scope);if(window.version!==2)throw Error('upgrade_required');exact(window.account,['commitOid','revision','rollbackGeneration']);const a=window.account;checkD64(a.revision);checkD64(a.rollbackGeneration);checkD64(window.serverRevision);checkD64(window.historyFloorRevision);hexId(window.windowId,32);uint(window.expiresAtMillis);if(this.now()>window.expiresAtMillis)throw Error('window_expired');if(compareD64(window.historyFloorRevision,window.serverRevision)>0)throw Error('invalid_schema');
  const before=await this.store.readState();readOnly ||= queuedReadOnly(before)||!!before.cloud?.pendingPublish?.explicit&&before.cloud.pendingPublish.kind==='rollback'&&!this.http.historyRestoreOpen();const saved=this.current(before),auditBinding=businessAuditBinding(this.scope,this.keys.version,capabilities.features);if(compareD64(window.serverRevision,saved.cursor)<0)throw Error('replay_detected');if(compareD64(a.rollbackGeneration,before.rollbackGeneration)<0||compareD64(a.revision,before.lastSeenAccountRevision)<0)throw Error('replay_detected');
  const historyGap=compareD64(saved.cursor,window.historyFloorRevision)<0;
  if(a.commitOid===null){if(a.revision!=='0'||a.rollbackGeneration!=='0'||saved.pins.accountOid!==null)throw Error('replay_detected');return {empty:true};}
  oid(a.commitOid,'commit');if(a.revision==='0')throw Error('invalid_schema');if(saved.pins.accountOid===null)await this.bootstrap(window);
  const headerCache=new Map<string,any>();
  const readHeader=async(id:string)=>{
   const retained=await this.store.readHeader(id);if(retained)return retained;if(headerCache.has(id))return headerCache.get(id);if(saved.headers?.[id])return saved.headers[id];
   const stop=saved.pins.accountOid;
   if(id===stop)return parseCanonicalJson(await this.http.object(id,undefined,window.windowId));
   const page=await this.http.json('GET','/account/ancestry?head='+encodeURIComponent(id)+'&stop='+encodeURIComponent(stop??'null')+'&limit=64');
   exact(page,['version','scope','head','stop','headers','nextOid','complete']);sameScope(page.scope,this.scope);
   if(page.head!==id||page.stop!==stop||!Array.isArray(page.headers)||page.headers.length<1||page.headers.length>64||jsonBytes(page).length>262144)throw Error('ref_continuity_unavailable');let cursor:string|null=id;
   for(const entry of page.headers){exact(entry,['commitOid','headerOid','body','signature']);if(entry.commitOid!==cursor)throw Error('ref_continuity_unavailable');oid(entry.commitOid,'commit');oid(entry.headerOid,'commit-header');if(objectOid('commit-header',jsonBytes({body:entry.body,signature:entry.signature}))!==entry.headerOid)throw Error('hash_mismatch');headerCache.set(entry.commitOid,entry);cursor=entry.body.accountParent;}
   if(page.nextOid!==cursor||page.complete!==(cursor===stop))throw Error('ref_continuity_unavailable');return headerCache.get(id);
  };
  const priorFingerprint=saved.current?.signingFingerprint;
  const signingChanged=signingFingerprint!==undefined&&priorFingerprint!==signingFingerprint;
  const migrating=signingChanged&&priorFingerprint===undefined&&saved.current?.commitOid===saved.pins.accountOid&&saved.current?.commitOid===before.account?.oid;
  const reverifyHead=async(commitOid:string,generation:string)=>{
   const envelope=await readHeader(commitOid),author=await this.approved(envelope?.body?.authorDeviceId),prior=saved.pins.authors[author.deviceId];
   if(!prior||author.deviceId!==envelope.body.authorDeviceId||prior.keyId!==author.keyId||prior.publicKey!==author.publicKey)throw Error('signature_invalid');
   const head=await verifyCommit(this.crypto,author.publicKey,{body:envelope.body,signature:envelope.signature},commitOid,this.scope);
   if(head.treeRoot!==saved.current?.treeRoot||head.rollbackGeneration!==generation)throw Error('replay_detected');
   if(head.requiredFeatures.some((f:string)=>!this.supported.includes(f)))throw Error('unsupported_feature');
   return head;
  };
  const publication=saved.lastPublication;
  const uploadId=!readOnly&&!before.cloud?.pendingPublish?.explicit&&!before.cloud?.pendingCloudChoice&&
   a.commitOid===publication?.commitOid?publication.uploadId:undefined;
  if(uploadId){
   if(canonical(a)!==canonical(publication.result.account)||
      compareD64(window.serverRevision,publication.result.serverRevision)<0)throw Error('replay_detected');
  }
  if(saved.current?.commitOid===a.commitOid){
   if(a.revision!==before.account?.revision||a.rollbackGeneration!==before.account?.generation)throw Error('replay_detected');
   if((!signingChanged||migrating)&&saved.auditBinding===auditBinding&&await this.store.cloudRowCount(saved.current.treeRoot)===saved.current.rowCount){
    if(migrating)await reverifyHead(a.commitOid,a.rollbackGeneration);
    if(!readOnly){
     // A local edit to a quarantined note must be kept even when the cloud
     // head stays the same. The authenticated cached rows are sufficient.
     const entities=before.hasUnsentEdits?Object.values<UnopenableNotes[string]>(saved.unopenableNotes??{}).map(note=>note.entityKey):[];
     const kept=entities.length?await this.keepQuarantinedEdits(entities,before,saved):null;
     if(uploadId||migrating||window.serverRevision!==saved.cursor||kept&&canonical(kept.baselines)!==canonical(saved.unopenableBaselines??{})){
      const next=copy(before);
      next.cloud={...saved,cursor:window.serverRevision,...(migrating?{current:{...saved.current,signingFingerprint}}:{}),...(kept?{unopenableBaselines:kept.baselines}:{})};
      if(this.now()>window.expiresAtMillis)throw Error('window_expired');
      const statements=kept?.statements??[];
      if(uploadId){
       next.cloud.lastPublication={...publication};
       delete next.cloud.lastPublication.uploadId;
       statements.push(this.store.uploadCleanup(uploadId));
      }
      await this.store.observationUpdate(before,next,statements);
     }
    }
    if(historyGap&&!readOnly)await this.rebuild?.();return {empty:false,rows:saved.current.rowCount,awaitingUser:!!before.pendingChoice,bodyReads:0,checkpointHit:true,...(readOnly?{readOnly:true}:{}),...(historyGap&&!readOnly?{rebuildRequired:!this.rebuild,rebuilt:!!this.rebuild}:{})};
   }
  }
  if(!uploadId)this.options.progress?.()?.stage('download');
  // A roster change invalidates decoded rows. Content-addressed bytes can
  // still be used when the row and its current state-reference signer are verified.
  const cache=readOnly||before.cloud?.pendingPublish?.explicit||before.cloud?.pendingCloudChoice?undefined:this.options.indexObjects;
  const objects=new Map<string,Uint8Array>(),fetch=(id:string)=>this.http.object(id,undefined,window.windowId);
  const fetchBatch=(ids:string[],save?:(values:Map<string,Uint8Array>)=>Promise<void>)=>this.http.objects(window.windowId,ids,save,this.options.readConcurrency);
  let priorTree:Promise<Map<string,Uint8Array>|undefined>|undefined;
  const rebuildPriorTree=async()=>{
   const prior=saved.current;
   if(!prior||await this.store.cloudRowCount(prior.treeRoot)!==prior.rowCount)return;
   const rows=[];
   let after='';
   for(;;){
    const page=await this.store.cloudRows(prior.treeRoot,after,32,PAGE_BYTES);
    if(!page.length)break;
    rows.push(...page.map(entry=>entry.row));
    after=page.at(-1)!.row.entityKey;
   }
   const tree=buildTree(this.scope,rows);
   if(tree.oid!==prior.treeRoot)throw Error('hash_mismatch');
   return tree.nodes;
  };
  const stagedObject=async(id:string)=>{
   if(!uploadId)return;
   const raw=await this.store.uploadObject(uploadId,id);
   if(raw||!id.startsWith('tree:'))return raw;
   // A cold object cache can reconstruct unchanged nodes from the already
   // authenticated prior rows. Verify the reconstructed root before reuse.
   return (await (priorTree??=rebuildPriorTree()))?.get(id);
  };
  const load=async(ids:string[],save:(entries:Map<string,Uint8Array>)=>Promise<void>)=>{
   const local=new Map<string,Uint8Array>(),remote:string[]=[];
   for(const id of ids){
    const raw=await stagedObject(id);
    if(raw)local.set(id,raw);
    else remote.push(id);
   }
   if(local.size)await save(local);
   if(remote.length)await fetchBatch(remote,save);
  };
  const readObject=(id:string)=>cache?.read(id,async key=>await stagedObject(key)??fetch(key))??fetch(id);
  const get=async(id:string)=>{
   const existing=objects.get(id);if(existing)return existing;
   const raw=await readObject(id);objects.set(id,raw);return raw;
  };
  const batch=async(ids:string[])=>{
   const values=await (cache?.batch(ids,uploadId?load:fetchBatch)??fetchBatch(ids));
   for(const [id,raw]of values)objects.set(id,raw);
   return values;
  };
  const path=await authenticatePath(this.crypto,this.scope,a.commitOid,saved.pins,readHeader,this.approved);
  let head=path.head;
  if(!head){
   if(!signingChanged)head=(await this.store.readHeader(a.commitOid))?.body??saved.headers?.[a.commitOid]?.body;
   head??=await reverifyHead(a.commitOid,a.rollbackGeneration);
  }
  else if(migrating)await reverifyHead(saved.current.commitOid,before.account!.generation);
  for(const entry of path.path)objects.set(entry.oid,jsonBytes({body:entry.body,signature:entry.signature}));
  if(!head||head.rollbackGeneration!==a.rollbackGeneration)throw Error('replay_detected');if(head.requiredFeatures.some((f:string)=>!this.supported.includes(f)))throw Error('unsupported_feature');
  // An accepted local publication supplies the immutable mapping inputs.
  // Snapshot still authenticates the table bytes against the current signer.
  const ownRefs=new Map<string,any>();
  if(uploadId){
   const author=await this.approved(head.authorDeviceId);
   let after='';
   for(;;){
    const page=await this.store.uploadStateRefsPage(uploadId,after);
    if(!page.length)break;
    for(const {oid:refsOid,bytes:raw} of page){
     if(objectOid('state-refs',raw)!==refsOid)throw Error('hash_mismatch');
     const parentOid=oid(parseCanonicalJson(raw)?.body?.stateOid,'state');
     if(ownRefs.has(parentOid))throw Error('closure_incomplete');
     ownRefs.set(parentOid,{version:2,scope:this.scope,parentOid,refsOid,authorDeviceId:author.deviceId,keyId:author.keyId,totalBytes:raw.length});
    }
    after=page.at(-1)!.oid;
   }
  }
  // A closed explicit-action gate permits authentication and decoding only.
  // Keep the original persistent version, pins and choice fence untouched.
  if(readOnly){let count=0;await this.snapshot(head.treeRoot,window.windowId,get,batch,undefined,async()=>{count++;});if(this.now()>window.expiresAtMillis)throw Error('window_expired');return {empty:false,readOnly:true,rows:count,awaitingUser:!!before.pendingChoice,bodyReads:0};}
  // F2: rows stream into encrypted staging under the new root; only per-row OID,
  // binding and visibility metadata stay in memory. The active tree switches
  // only at the final CAS below.
  // Nothing is written before the first decoded batch, so an early failure
  // leaves the local state byte-identical.
  let staged:SyncState|null=null,count=0,previousMatches=0;
  const pending:any[]=[],seen:ObservedRow[]=[],refs:{key:string;id:string}[]=[],changed:string[]=[];
  const oldRoot=saved.current?.treeRoot;
  const reuse=!!oldRoot&&(!signingChanged||migrating)&&saved.auditBinding===auditBinding;
  const downloadBinding=digest(['watch-index-download-v1',a,head.treeRoot,signingFingerprint??null,auditBinding,
   this.supported,this.options.noteTextBudget??NOTE_TEXT_BUDGET]);
  const resumeThrough=saved.incomingIndex?.binding===downloadBinding?hexId(saved.incomingIndex.through,64):'';
  let lastVerified=resumeThrough;
  const flush=async()=>{
   staged??=await this.store.stageHeaders(path.path,before,true);
   if(pending.length||refs.length)staged=await this.store.stageCloudRows(head.treeRoot,pending.splice(0),staged,true,refs.splice(0),true,
    {binding:downloadBinding,through:lastVerified});
   return staged;
  };
  const sink=async(r:any)=>{
   count++;if(r.prior)previousMatches++;
   if(r.row.entityKey>lastVerified)lastVerified=r.row.entityKey;
   if(r.staged)return;
   if(r.reusedId){
    if(head.treeRoot!==oldRoot)refs.push({key:r.row.entityKey,id:r.reusedId});
   }else{
    if(!r.priorSame)changed.push(r.row.entityKey);
    const {prior,priorSame,...decoded}=r;
    seen.push({entityKey:r.row.entityKey,note:r.meta.kind==='note',noteId:r.meta.logicalId,deleted:r.row.deleted,noteRevision:r.segments?.noteRevision??null,unopenable:r.unopenable?.code??null});
    pending.push(decoded);
   }
   if(pending.length+refs.length>=32||r.segments||r.unopenable)await flush();
  };
  try{
   await this.snapshot(head.treeRoot,window.windowId,get,batch,(!signingChanged||migrating)&&oldRoot?id=>this.store.cloudRow(oldRoot,id):undefined,sink,reuse,
    reuse?keys=>this.store.cloudWitnesses(oldRoot,keys):undefined,cache?readObject:undefined,
    uploadId?(id=>ownRefs.get(id)):undefined,{
     through:resumeThrough,
     witnesses:resumeThrough?keys=>this.store.cloudWitnesses(head.treeRoot,keys.filter(key=>key<=resumeThrough)):undefined,
     afterBatch:async()=>{
      if(lastVerified===resumeThrough||this.now()+30_000<window.expiresAtMillis&&!this.options.shouldPauseDownload?.())return;
      await flush();
      throw new CloudIndexDownloadPaused();
     },
    });
   staged=await flush();
  }catch(error){if((error as Error).message==='unsupported_feature')await this.store.quarantineIncoming(staged??before,a.commitOid,objects,'unsupported_feature',true);throw error;}
  this.options.progress?.()?.stage('write');
  const editBases=copy(saved.editBases??{});let editCreates:string[]=[...saved.editCreates??[]];const baseWrites:Statement[]=[];
  if(before.hasUnsentEdits&&saved.current?.commitOid===before.editBase.accountOid&&saved.current.commitOid!==a.commitOid){
   let after='';const creates=new Set(editCreates);
   for(;;){
    const keys=await this.store.editCandidateKeys(saved.current.treeRoot,after);
    if(!keys.length)break;
    for(const key of keys)if(!Number(key.in_cloud))creates.add(String(key.entity_key));
    const overlap=keys.filter(key=>Number(key.in_cloud)).map(key=>String(key.entity_key));
    for(let at=0;at<overlap.length;at+=32)for(const entry of await this.store.candidateBatch(overlap.slice(at,at+32))){
     const old=await this.store.cloudRow(saved.current.treeRoot,entry.entityKey);
     if(!old)throw Error('closure_incomplete');
     if(old.unopenable)continue;
     const model=(r:{meta:any;state:any})=>({identity:r.meta.logicalId,...r.meta.payload,...conflictNeutral(r.state).payload});
     if(canonical(model(entry.candidate))===canonical(model(old)))continue;
     const base={identity:old.meta.logicalId,...old.meta.payload,...old.state.payload};
     const kept=await this.store.editBaseEntry(entry.entityKey,base);editBases[entry.entityKey]=kept.value;baseWrites.push(...kept.statements);
    }
    after=String(keys.at(-1)!.entity_key);
   }
   editCreates=[...creates];
  }
  const next=observeAccount(staged,{oid:a.commitOid,revision:a.revision,generation:a.rollbackGeneration});path.pins.seenOids=[];
  // The only content snapshot retained is the current authenticated index.
  next.cloud={...saved,editBases,editCreates,pins:path.pins,headers:{},cursor:window.serverRevision,current:{commitOid:a.commitOid,treeRoot:head.treeRoot,rowCount:count,...(signingFingerprint?{signingFingerprint}:{})},windowId:window.windowId,auditBinding,blockedCommitOid:null,blockedCode:null};
  delete next.cloud.incomingIndex;
  // This delta applies only to the complete native snapshot of the old head.
  // Obsolete/removed rows and cross-entity operations use full reconciliation.
  const delta=reuse&&!resumeThrough&&a.commitOid!==saved.current.commitOid&&!historyGap&&before.activeGeneration===saved.current.commitOid&&before.editBase.accountOid===before.activeGeneration&&
   !before.hasUnsentEdits&&!before.pendingChoice&&head.rollbackGeneration===before.rollbackGeneration&&
   previousMatches===saved.current.rowCount&&changed.length<=32&&
   seen.every(row=>!row.unopenable)&&!Object.keys(saved.unopenableNotes??{}).length;
  next.cloud.followDelta=delta?{from:before.activeGeneration,to:a.commitOid,keys:changed,businessRevision:before.businessRevision}:null;
  if(saved.lastPublication?.commitOid===a.commitOid&&saved.lastPublication.localRevision===staged.localChangeRevision&&saved.lastPublication.heldEdits!==true){next.hasUnsentEdits=false;next.editBase={accountOid:a.commitOid,generation:a.rollbackGeneration};}
  next.knownAuthors=path.pins.authors;next.knownAccountParents={[a.commitOid]:head.accountParent};
  next.cloud.unopenableNotes=unopenableNotes(seen);const bindings=await this.observeBindings(seen,saved.current?.treeRoot??null),kept=await this.keepQuarantinedEdits(seen.filter(r=>r.note&&r.unopenable).map(r=>r.entityKey),staged,saved);next.cloud.unopenableBaselines=kept.baselines;
  const uploadCleanup:Statement[]=[];
  if(publication?.uploadId){
   next.cloud.lastPublication={...publication};
   delete next.cloud.lastPublication.uploadId;
   uploadCleanup.push(this.store.uploadCleanup(publication.uploadId));
  }
  if(this.now()>window.expiresAtMillis)throw Error('window_expired');await this.store.observationUpdate(staged,next,[...baseWrites,...bindings,...kept.statements,...this.store.unopenableNotesStatements(Object.keys(next.cloud.unopenableNotes)),...uploadCleanup]);this.options.progress?.()?.advance(count);await this.store.sweepEditBases(next);if(!delta)await this.store.dropInactiveCloudRows(head.treeRoot);if(historyGap)await this.rebuild?.();return {empty:false,rows:count,awaitingUser:!!next.pendingChoice,bodyReads:0,...(historyGap?{rebuildRequired:!this.rebuild,rebuilt:!!this.rebuild}:{})};
 }
 /** R2: a local note edit never stays only on a note this device cannot open.
  * An unsent edit when the note enters quarantine, or any later local change of
  * a quarantined note (against its recorded baseline), is kept as a new local
  * note ("keep both") that publishes normally. The original stays quarantined
  * and its remote row travels back unchanged. Baselines are digests, never text.
  * N1: the copies never enter the state CAS as note statements. Each kept edit
  * gets a noteId derived from (device key, scope, entity, baseline digest), so
  * a crash re-run recreates the same single note; WatchProjectionStore
  * .prepareQuarantineCopies moves every statement through bounded encrypted
  * pages and the CAS carries only the small program marker. */
 private async keepQuarantinedEdits(entities:readonly string[],before:SyncState,saved:any){
  const baselines:Record<string,string|null>={},prior:Record<string,string|null>=saved.unopenableBaselines??{},root=saved.current?.treeRoot??null,sameBase=saved.current?.commitOid===before.editBase.accountOid;
  const copies:{entityKey:string;digest:string;noteId:string}[]=[];
  for(const entityKey of entities){
   const candidate=await this.store.readCandidate(entityKey),local=candidate?noteEditDigest(candidate):null;baselines[entityKey]=local;if(!candidate)continue;
   const old=root?await this.store.cloudRow(root,entityKey):null;
   const edited=old?.unopenable?Object.hasOwn(prior,entityKey)&&prior[entityKey]!==local:before.hasUnsentEdits&&(sameBase?!old||noteEditDigest(old)!==local:Object.hasOwn(saved.editBases??{},entityKey)||(saved.editCreates??[]).includes(entityKey));
   const value=edited?fromWire('note',candidate.meta.payload,candidate.state.payload):null;if(!value||value.deleted)continue;
   copies.push({entityKey,digest:local!,noteId:copyNoteId(this.scope,this.keys.id,entityKey,local!)});
  }
  if(!copies.length)return {baselines,statements:[] as Statement[]};
  const store=this.store;
  const statements=await store.prepareQuarantineCopies(before,sha256Hex(bytes(canonical(copies))),this.now(),async function*(now){
   for(const c of copies){
    const candidate=await store.readCandidate(c.entityKey);
    if(!candidate||noteEditDigest(candidate)!==c.digest)throw Error('sql_program_incomplete');
    const value=fromWire('note',candidate.meta.payload,candidate.state.payload);if(value.deleted)throw Error('sql_program_incomplete');
    const {noteConflicts:_,...rest}=value,hash=sha256Hex(bytes(value.markdown));
    // The kept note is fresh but published: normally its base is its own text.
    // Repeating a long text twice would push the copy over the note budget, so
    // an over-budget copy keeps the edit's own (bounded) base pair instead.
    // M1: the criterion charges exactly what scan and publish charge (business
    // .candidates -> encodeNote -> measureNote: the JSON-escaped bytes of the
    // three text fields against NOTE_TEXT_BUDGET), never a UTF-8 approximation.
    // Escape-heavy bodies cost more escaped than in UTF-8; admitting base=own
    // text by a UTF-8 size would fail the copy's next scan with storage_pressure
    // forever. base=own baseMarkdown is the very field set the scan already
    // admitted, so it fits by contract; anything else fails closed.
    const charged=(baseMarkdown:string)=>measureNote(splitOrdinary({version:2,entityKey:c.entityKey,requiredFeatures:[],payload:{markdown:value.markdown,plainText:value.plainText,baseMarkdown},noteSegments:[]})).textBytes;
    const fitsBase=charged(value.markdown)<=NOTE_TEXT_BUDGET;
    if(!fitsBase&&charged(value.baseMarkdown)>NOTE_TEXT_BUDGET)throw Error('sql_program_incomplete');
    let batch:Statement[]=[],size=0;
    for(const s of noteUpsert({...rest,noteId:c.noteId,baseMarkdown:fitsBase?value.markdown:value.baseMarkdown,contentHash:hash,baseContentHash:fitsBase?hash:value.baseContentHash,createdAt:now,updatedAt:now,deleted:false,deletedAt:0})){
     const n=JSON.stringify(s).length;if(batch.length&&(batch.length>=64||size+n>512*1024)){yield batch;batch=[];size=0;}
     batch.push(s);size+=n;}
    if(batch.length)yield batch;
   }
  });
  return {baselines,statements};
 }
 /** 25.3 observation. A remote tombstone ends the local note life. A remote
  * segmented row with another binding replaces the local binding only when this
  * device has no unpublished edit of that note; otherwise the local binding stays. */
 private async observeBindings(seen:readonly ObservedRow[],oldRoot:string|null){
  const out:Statement[]=[];
  for(const r of seen){if(!r.note)continue;const saved=await this.store.noteBinding(r.entityKey);if(!saved)continue;
   if(r.deleted){if(saved.life!=='deleted'||saved.revision!==null)out.push(await this.store.noteBindingStatement(r.entityKey,{revision:null,life:'deleted'}));continue;}
   if(!r.noteRevision||r.noteRevision===saved.revision)continue;
   const candidate=await this.store.readCandidate(r.entityKey),old=oldRoot?await this.store.cloudRow(oldRoot,r.entityKey):null;
   // F6: an empty conflict container is not an edit (either side may omit it).
   const edited=!!candidate&&(!old||!!old.unopenable||canonical({meta:candidate.meta.payload,state:conflictNeutral(candidate.state)})!==canonical({meta:old.meta.payload,state:conflictNeutral(old.state)}));
   if(!edited)out.push(await this.store.noteBindingStatement(r.entityKey,null));
  }
  return out;
 }
 /** Authenticated decoded rows. With `sink`, each row is handed over as soon as
  * it is decoded and nothing is accumulated (F2); otherwise rows are returned. */
  async snapshot(treeRoot:string,windowId:string,get?:(id:string)=>Promise<Uint8Array>,batch?:(ids:string[])=>Promise<Map<string,Uint8Array>>,previous?:(entityKey:string)=>Promise<any>,sink?:(row:any)=>Promise<void>,reuseVerifiedRows=false,witnesses?:(keys:string[])=>Promise<Map<string,{id:string;wire:string|null}>>,closureGet?:(id:string)=>Promise<Uint8Array>,localRefs?:(id:string)=>any,
   resume?:{through:string;witnesses?:(keys:string[])=>Promise<Map<string,{id:string;wire:string|null}>>;afterBatch:()=>Promise<void>}){
   const read=get??(id=>this.http.object(id,undefined,windowId)),direct=closureGet??((id:string)=>this.http.object(id,undefined,windowId)),rows=await readTree(this.scope,treeRoot,read,(this.options.readConcurrency??1)>1?batch:undefined),decoded:any[]=[],progress=this.options.progress?.();
   const through=resume?.through??'',firstUnverified=through?rows.findIndex(row=>row.entityKey>through):0;
   const emit=async(r:any)=>{
    if(sink)await sink(r);
    else decoded.push(r);
    if(r.row.entityKey>through)progress?.advance(1);
   };
   const concurrency=Math.min(6,Math.max(1,Math.floor(this.options.readConcurrency??1)));
   progress?.plan('items',rows.length,firstUnverified<0?rows.length:firstUnverified);
   const fetchRefs=(window:string,id:string)=>Promise.resolve(localRefs?.(id)??this.http.stateRefs(window,id));
   const witnessPageSize=128;
   let staged:Map<string,{id:string;wire:string|null}>|undefined;
   for(let at=0;at<rows.length;){
    if(resume?.witnesses&&at%witnessPageSize===0&&rows[at]!.entityKey<=through){
     staged=await resume.witnesses(rows.slice(at,at+witnessPageSize).map(row=>row.entityKey));
    }
    const chunk=concurrency>1?rows.slice(at,at+16):rows.slice(at,at+1);
    at+=chunk.length;
    const reused=new Map<number,any>(),pending:any[]=[],priorKeys=new Set<string>();
    const uncheckedKeys:string[]=[];
    for(let i=0;i<chunk.length;i++){
     const row=chunk[i]!,wire=staged?.get(row.entityKey)?.wire;
     if(wire&&wire===digest(row))reused.set(i,{row,staged:true});
     else uncheckedKeys.push(row.entityKey);
    }
    const known=uncheckedKeys.length?await witnesses?.(uncheckedKeys):undefined;
    if(reused.size||reuseVerifiedRows&&previous){
     for(let i=0;i<chunk.length;i++){
      if(reused.has(i))continue;
      const row=chunk[i]!,witness=known?.get(row.entityKey);
      if(witness?.wire){
       if(witness.wire===digest(row))reused.set(i,{row,reusedId:witness.id,prior:true});
       else pending.push(row);
       continue;
      }
      const prev=reuseVerifiedRows?await previous?.(row.entityKey):undefined;
      if(prev)priorKeys.add(row.entityKey);
      if(prev&&!prev.unopenable&&!prev.segments&&canonical(prev.row)===canonical(row))reused.set(i,sink?{...prev,prior:true,priorSame:true}:prev);
      else pending.push(row);
     }
    }else pending.push(...chunk);
    const prefetchedObjects=new Map<string,Uint8Array>();
    const prefetchedRefs=new Map<string,{value?:any;error?:unknown}>();
    if(concurrency>1&&pending.length>1){
     const oids=[...new Set(pending.flatMap(r=>[r.metaOid,r.stateOid]))];
     const loaded=batch?await batch(oids):!get?await this.http.objects(windowId,oids):undefined;
     if(loaded)for(const [id,raw]of loaded)prefetchedObjects.set(id,raw);
     const stateOids=[...new Set(pending.map(r=>r.stateOid))];
     let next=0;
     const worker=async()=>{while(true){const idx=next++;if(idx>=stateOids.length)return;const sid=stateOids[idx]!;try{prefetchedRefs.set(sid,{value:await fetchRefs(windowId,sid)});}catch(error){prefetchedRefs.set(sid,{error});}}};
     await Promise.all(Array.from({length:Math.min(concurrency,stateOids.length)},worker));
     const refOids=[...new Set([...prefetchedRefs.values()].map(r=>r.value?.refsOid).filter((id):id is string=>typeof id==='string'&&/^state-refs:sha256:[a-f0-9]{64}$/.test(id)))];
     if(refOids.length){
      const loadedRefs=batch?await batch(refOids):!get?await this.http.objects(windowId,refOids):undefined;
      if(loadedRefs)for(const [id,raw]of loadedRefs)prefetchedObjects.set(id,raw);
     }
    }
    const readPrefetched=async(id:string)=>prefetchedObjects.get(id)??read(id);
    const stateRefs=async(window:string,id:string)=>{
     const prefetched=prefetchedRefs.get(id);
     if(prefetched?.error)throw prefetched.error;
     return prefetched?prefetched.value:fetchRefs(window,id);
    };
    for(let i=0;i<chunk.length;i++){
     const cached=reused.get(i);if(cached){await emit(cached);continue;}
     const row=chunk[i]!;
     const output=(decoded:any)=>emit(sink&&reuseVerifiedRows?{...decoded,prior:!!(known?.has(row.entityKey)||priorKeys.has(row.entityKey))}:decoded);
     const pair=prefetchedObjects.has(row.metaOid)&&prefetchedObjects.has(row.stateOid)?new Map([[row.metaOid,prefetchedObjects.get(row.metaOid)!],[row.stateOid,prefetchedObjects.get(row.stateOid)!]]):batch?await batch([row.metaOid,row.stateOid]):!get?await this.http.objects(windowId,[row.metaOid,row.stateOid]):new Map([[row.metaOid,await read(row.metaOid)],[row.stateOid,await read(row.stateOid)]]);
     const meta=await openV2(this.crypto,this.keys.id,this.keys.readContentKey??this.keys.content,this.scope,row.metaOid,pair.get(row.metaOid)!),state=await openV2(this.crypto,this.keys.id,this.keys.readContentKey??this.keys.content,this.scope,row.stateOid,pair.get(row.stateOid)!);
     if(!this.keys.readContentKey&&(meta.header.keyVersion!==this.keys.version||state.header.keyVersion!==this.keys.version))throw Error('unsupported_feature');
     const m=meta.value,s=state.value;exact(m,['version','entityKey','kind','logicalId','addedAtSource','requiredFeatures','payload']);exact(s,['version','entityKey','requiredFeatures','payload','noteSegments']);
     if(m.version!==2||s.version!==2||m.entityKey!==row.entityKey||s.entityKey!==row.entityKey||entityKey(this.keys.id,this.scope.repoId,m.kind,m.logicalId)!==row.entityKey||!['original','unknown'].includes(m.addedAtSource))throw Error('invalid_schema');features(m.requiredFeatures);features(s.requiredFeatures);features(row.requiredFeatures);if(m.requiredFeatures.length||row.requiredFeatures.some((f:string)=>f!==NOTE_SEGMENTS_FEATURE||!this.supported.includes(f)))throw Error('unsupported_feature');if(!Array.isArray(s.noteSegments))throw Error('invalid_schema');
     const segmented=s.noteSegments.length>0||s.requiredFeatures.includes(NOTE_SEGMENTS_FEATURE)||s.payload?.segmentedNote!==undefined;let segments:any=null,s0=s;
     if(segmented){if(m.kind!=='note')throw Error('invalid_schema');const old=await previous?.(row.entityKey);
      const quarantined=()=>{if(!!s.payload?.metadata?.deleted!==row.deleted)throw Error('invalid_schema');return output({row,meta:m,state:s,unopenable:{code:'storage_pressure'},placeholder:placeholder(row),placeholderText:placeholderText(row)});};
      if(old?.row.stateOid===row.stateOid&&old.unopenable){await quarantined();continue;}
      if(old?.row.stateOid===row.stateOid&&old.segments){s0=old.state;segments=old.segments;}
      else{let out;try{out=await readSegmentedNote(row.stateOid,s,noteClosurePorts({scope:this.scope,stateRefs},id=>Promise.resolve(prefetchedObjects.get(id)??direct(id)),this.crypto,this.keys,this.approved,windowId),{entityKey:row.entityKey,supported:this.supported,budget:this.options.noteTextBudget??NOTE_TEXT_BUDGET});}
       catch(error){if((error as Error).message!=='storage_pressure')throw error;
        // F1/W3: this entity is quarantined like an unsupported row: not reassembled,
        // not applied; the authenticated row and parent travel back unchanged.
        await quarantined();continue;}
       s0=out.state;segments=storedSegments(out.segments);}}
     const conflicts=m.kind==='note'?readConflicts(s0,{entityKey:row.entityKey,noteId:m.logicalId},['note-conflicts.v1']):null;if(m.kind!=='note'&&s0.requiredFeatures.length)throw Error('unsupported_feature');
     const payload={...s0.payload};if(conflicts)delete payload.noteConflicts;const value=fromWire(m.kind,m.payload,payload),logicalId=m.kind==='article'?value.articleId:m.kind==='book'?value.bookId:m.kind==='book-reading'?value.bookId+':'+value.chapterIndex:m.kind==='rss-state'?value.sourceId+':'+value.articleIdHash:m.kind==='source'?value.url:m.kind==='note'?value.noteId:m.kind==='folder'?value.folderId:value.assetId;if(logicalId!==m.logicalId)throw Error('invalid_schema');if(!!value.deleted!==row.deleted)throw Error('invalid_schema');
     if(segmented){await output({row,meta:m,state:s0,segments,placeholder:placeholder(row),placeholderText:placeholderText(row)});continue;}
     const mapping=await stateRefs(windowId,row.stateOid);exact(mapping,['version','scope','parentOid','refsOid','authorDeviceId','keyId','totalBytes']);sameScope(mapping.scope,this.scope);if(mapping.parentOid!==row.stateOid)throw Error('invalid_schema');oid(mapping.refsOid,'state-refs');const raw=await readPrefetched(mapping.refsOid);if(raw.length!==mapping.totalBytes||objectOid('state-refs',raw)!==mapping.refsOid)throw Error('hash_mismatch');const refs=parseCanonicalJson(raw);exact(refs,['body','signature']);exact(refs.body,['scope','stateOid','segmentOids']);sameScope(refs.body.scope,this.scope);if(refs.body.stateOid!==row.stateOid||canonical(refs.body.segmentOids)!==canonical(s.noteSegments))throw Error('closure_incomplete');const signer=await this.approved(mapping.authorDeviceId);if(signer.keyId!==mapping.keyId)throw Error('signature_invalid');await verifySigned(this.crypto,signer.publicKey,'wrss.sync.v2/state-refs-sign',refs.body,refs.signature);
     await output({row,meta:m,state:s,placeholder:placeholder(row),placeholderText:placeholderText(row)});
    }
    if(at<rows.length)await resume?.afterBatch();
   }
   return decoded;
  }
 async poll(){const state=await this.store.readState(),saved=this.current(state);try{const window=await this.http.events(saved.cursor);return await this.pull(window);}catch(error){if(error instanceof SyncV2Error&&error.code==='history_expired'){const checkpoint:any=error.details.checkpoint;if(!checkpoint)throw Error('ref_continuity_unavailable');await this.bootstrap({checkpoint,account:checkpoint.body?.account,serverRevision:checkpoint.body?.serverRevision});const window=await this.http.json('GET','/account');const result=await this.pull(window);if(result.readOnly)return {...result,rebuildRequired:true,rebuilt:false};if(!('rebuilt' in result&&result.rebuilt))await this.rebuild?.();return {...result,rebuildRequired:!this.rebuild,rebuilt:!!this.rebuild};}throw error;}}
 /** History is an OID-only directory; selecting/fetching/restoring is P5. */
 async history(pageToken:string|null=null){const v=await this.http.json('GET','/history'+(pageToken===null?'':'?pageToken='+encodeURIComponent(pageToken)));if(!Array.isArray(v.items)||v.items.length>100)throw Error('invalid_schema');for(const x of v.items){exact(x,['commitOid','retiredAtMillis','expiresAtMillis','authorDeviceId']);oid(x.commitOid,'commit');uint(x.retiredAtMillis);uint(x.expiresAtMillis);hexId(x.authorDeviceId,32);}return {items:v.items,pageToken:v.pageToken};}
}
