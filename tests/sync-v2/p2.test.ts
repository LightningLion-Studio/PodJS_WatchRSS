import {test,expect,spyOn} from 'bun:test';
import {createCipheriv,createDecipheriv,createPublicKey,createPrivateKey,generateKeyPairSync,hkdfSync,randomBytes,sign,verify} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {hex,unhex,lengthPrefixFields} from '@podjs/framework/crypto';
import {createSyncV2Crypto} from '@podjs/framework/crypto';
import {vector,scope,idKey,SqlFixture,binding,noteValue,cipher,libraryId} from './fixture';
import {canonical,jsonBytes,bytes,parseCanonicalJson,nextD64,entityKey,digest} from '../../src/sync-v2/protocol';
import {b64,unb64,indexRow,commitBody} from '../../src/sync-v2/wire';
import {sealV2,openV2,objectOid,type EnvelopeCrypto} from '../../src/sync-v2/sealed';
import {verifyCommit,lowSignature,accountIdFromUserId,signingAlias,signedMessage,type SigningPort} from '../../src/sync-v2/signing';
import {authenticatePath} from '../../src/sync-v2/head-pins';
import {buildTree,readTree} from '../../src/sync-v2/merkle';
import * as notes from '../../src/sync-v2/notes-conflict';
import {WatchServiceKeyPin,SERVICE_KEY_CHANGED} from '../../src/sync-v2/service-key';
import {SyncV2Http,parseNetwork,P2_CLOSED_GATES} from '../../src/sync-v2/http';
import {watchMaterializer} from '../../src/sync-v2/materializer';
import {initializeMemoSchema} from '../../src/notes/repository';
import {SqlBusinessSource} from '../../src/sync-v2/source';
import {CloudIndexDownloadPaused,WatchCloudIndex} from '../../src/sync-v2/cloud-index';
import {WatchIndexPublisher} from '../../src/sync-v2/publisher';
import {SyncProgress} from '../../src/cloud/sync-progress';
import {observeAccount} from '../../src/sync-v2/state';
import {candidates,fromWire} from '../../src/sync-v2/business';
import {crypto,publicBytes,serviceInfo,serverPin,SyntheticIndexBackend,publishingFixture} from './p2-fixture';
for(const c of vector('envelope').cases)test('P2 fixed envelope '+c.name,async()=>{const i=c.input,e=c.expected;const opened=await openV2(crypto,unhex(i.idKeyHex),unhex(i.contentKeyHex),i.scope,e.oid,unhex(e.sealedHex));expect(hex(opened.plain)).toBe(i.plainHex);if(i.encoding==='identity'){let at=0;const sealed=await sealV2({...crypto,random:async n=>unhex(at++===0?i.saltHex:i.nonceHex)},unhex(i.idKeyHex),unhex(i.contentKeyHex),i.scope,i.type,i.keyVersion,unhex(i.plainHex));expect(hex(sealed.bytes)).toBe(e.sealedHex);expect(sealed.oid).toBe(e.oid);}});
test('P2 seal final random nonce belongs to final AAD and new salt changes OID',async()=>{const c=vector('envelope').cases[0],i=c.input;const a=await sealV2(crypto,unhex(i.idKeyHex),unhex(i.contentKeyHex),scope,i.type,1,unhex(i.plainHex)),b=await sealV2(crypto,unhex(i.idKeyHex),unhex(i.contentKeyHex),scope,i.type,1,unhex(i.plainHex));expect(a.oid).not.toBe(b.oid);expect(a.header.nonce).not.toBe(b.header.nonce);const tamper=new Uint8Array(a.bytes);tamper[tamper.length-1]^=1;await expect(openV2(crypto,idKey,unhex(i.contentKeyHex),scope,a.oid,tamper)).rejects.toThrow('hash_mismatch');});
for(const c of vector('commit').cases)test('P2 fixed signed commit '+c.name,async()=>{commitBody(c.body);expect(await verifyCommit(crypto,b64(unhex(vector('commit').publicKeyHex)),{body:c.body,signature:c.expected.signature},c.expected.oid,scope)).toEqual(c.body);expect(canonical(c.body)).toBe(c.expected.canonicalBody);expect(nextD64(c.body.deviceSequence)).toBe('9007199254740994');});
for(const kind of ['resolve-local','resolve-merge'])test('P2 authenticates a phone '+kind+' at rollback generation zero',async()=>{
 const authorDeviceId='a'.repeat(32);
 const normal={version:2,scope,authorDeviceId,deviceSequence:'1',previousOwnCommit:null,mergedParents:[],
  treeRoot:'tree:sha256:'+'1'.repeat(64),requiredFeatures:[],createdAtMillis:1,observedRefs:[],indexComplete:true,
  accountParent:null,rollbackGeneration:'0',operation:{kind:'normal',rollbackTarget:null,resolvesGeneration:null}};
 // Sign as an independent writer to exercise the reader's wire grammar.
 const signBody=async(body:object)=>{
  const oid=objectOid('commit',jsonBytes(body));
  return {oid,body,signature:b64(await crypto.sign('',lengthPrefixFields([bytes('wrss.sync.v2/commit-sign'),bytes(oid)])))};
 };
 const parent=await signBody(normal);
 const body={...normal,deviceSequence:'2',previousOwnCommit:parent.oid,accountParent:parent.oid,
  operation:{kind,rollbackTarget:null,resolvesGeneration:'0'}};
 const child=await signBody(body);
 const key={deviceId:authorDeviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)};
 const read=async(id:string)=>id===child.oid?child:parent;
 const pins={accountOid:parent.oid,authors:{[authorDeviceId]:{...key,oid:parent.oid,sequence:'1'}},seenOids:[]};
 expect((await authenticatePath(crypto,scope,child.oid,pins,read,async()=>key)).head).toEqual(body);
 expect(()=>commitBody({...body,operation:{...body.operation,resolvesGeneration:'1'}})).toThrow('invalid_schema');
 expect(()=>commitBody({...body,operation:{...body.operation,resolvesGeneration:'00'}})).toThrow();
});
test('P2 fixed index-row signature and privacy schema',async()=>{const v=vector('index-signature');indexRow(v.row);expect(await crypto.verify(unhex(v.publicKeyHex),lengthPrefixFields([bytes('wrss.sync.v2/index-row-sign'),jsonBytes(v.scope),jsonBytes(v.row)]),unb64(v.expected.signature))).toBe(true);for(const field of ['title','url','kind'])expect(()=>indexRow({...v.row,[field]:'private'})).toThrow('invalid_schema');expect(()=>lowSignature(b64(new Uint8Array(64)))).toThrow('signature_invalid');expect(()=>indexRow({...v.row,promiseId:null,recipeOid:'recipe:sha256:'+'a'.repeat(64),opaqueContentId:null,contentBytes:null})).toThrow('invalid_schema');});
test('P2 C1 UUID binding leaves the old approved device header unchanged',async()=>{expect(accountIdFromUserId('AA000000-0000-0000-0000-000000000001')).toBe('aa000000000000000000000000000001');expect(signingAlias('a'.repeat(32),scope,'b'.repeat(32),'c'.repeat(32))).not.toBe(signingAlias('d'.repeat(32),scope,'b'.repeat(32),'c'.repeat(32)));});
test('P2 C2 exact raw PUT headers and isolated write gates',async()=>{const seen:any[]=[];const transport={request:async(r:any)=>{if(r.url.endsWith('/capabilities?repoId='+scope.repoId+'&libraryEpoch=1&contentGeneration=2'))return {status:200,headers:{},body:jsonBytes({version:2,scope,minVersion:2,maxVersion:2,features:[],maxPartBytes:65536,historyDays:7,receiptKeyId:serviceInfo.receiptKeyId,receiptSigningPublicKey:serviceInfo.receiptSigningPublicKey,flags:{read:true,indexWrite:true,contentWrite:false,relay:false,gc:false,historyRestore:false}})};seen.push(r);return {status:200,headers:{},body:jsonBytes({version:2,scope,durableOffset:3})};}},session=async()=>({accessToken:'synthetic',legacyDeviceId:'legacy-approved-device',userId:'00000000-0000-0000-0000-000000000001',scope});const http=new SyncV2Http(transport,'http://127.0.0.1:3000',scope,session,true,serverPin());await http.putPart('meta:sha256:'+'a'.repeat(64),0,'b'.repeat(32),'c'.repeat(32),bytes('abc'));expect(Object.keys(seen[0].headers).filter(x=>x.startsWith('x-watchrss-sync-')).sort()).toEqual(['x-watchrss-sync-content-generation','x-watchrss-sync-library-epoch','x-watchrss-sync-part-sha256','x-watchrss-sync-repo-id','x-watchrss-sync-request-id','x-watchrss-sync-reservation-id']);expect(seen[0].headers['x-watchrss-cloud-device-id']).toBe('legacy-approved-device');const off=new SyncV2Http(transport,'http://localhost:3000',scope,session,false,serverPin());await expect(off.putPart('meta:sha256:'+'a'.repeat(64),0,'b'.repeat(32),'c'.repeat(32),bytes('abc'))).rejects.toThrow('feature_disabled');await expect(http.json('POST','/history/prepare',{})).rejects.toThrow('feature_disabled');expect(seen.length).toBe(1);expect(()=>new SyncV2Http(transport,'https://production.example',scope,session,true,serverPin())).toThrow('isolated_backend_required');expect(Object.values(P2_CLOSED_GATES).every(x=>x===false)).toBe(true);});
test('P2 network duplicate keys, wrong generation and old cloud are not empty libraries',async()=>{expect(()=>parseNetwork(bytes('{"x":1,"x":2}'))).toThrow('invalid_encoding');const t={request:async()=>({status:200,headers:{},body:jsonBytes({version:1,scope,items:[]})})};const http=new SyncV2Http(t,'http://localhost:3000',scope,async()=>({accessToken:'synthetic',legacyDeviceId:'old',userId:'00000000-0000-0000-0000-000000000001',scope}),false,serverPin());await expect(http.capabilities()).rejects.toThrow('upgrade_required');const oldBootstrap=new WatchServiceKeyPin({get:async()=>null,compareAndSet:async()=>{throw Error('must not pin missing key');}},'0'.repeat(31)+'1',async()=>({accountId:'0'.repeat(31)+'1',syncV2:undefined}));await expect(oldBootstrap.assertBootstrap()).rejects.toThrow('upgrade_required');});
test('P2 canonical Merkle tree authenticates all rows and rejects arbitrary split',async()=>{const v=vector('index-signature'),rows=Array.from({length:300},(_,i)=>({...v.row,entityKey:i.toString(16).padStart(4,'0')+'0'.repeat(60)})),a=buildTree(scope,rows),b=buildTree(scope,[...rows].reverse());expect(a.oid).toBe(b.oid);expect(await readTree(scope,a.oid,async id=>a.nodes.get(id)!)).toEqual(rows);const root=parseCanonicalJson(a.bytes);root.children[0].count++;const raw=jsonBytes(root);await expect(readTree(scope,objectOid('tree',raw),async id=>id===objectOid('tree',raw)?raw:a.nodes.get(id)!)).rejects.toThrow('invalid_schema');});
const nv=vector('notes-conflict'),change=(o:any,path:any[],v:any,remove=false)=>{let at=o;for(const key of path.slice(0,-1))at=at[key];if(remove)delete at[path.at(-1)];else at[path.at(-1)]=structuredClone(v);};
for(const x of nv.invalid)test('P2 fixed note conflict invalid '+x.id,()=>{const v=structuredClone(nv.sets.one);change(v,x.path,x.value,x.remove);expect(()=>notes.validateSet(nv.context.noteId,v)).toThrow(x.expected.error);});
for(const x of nv.legacy)test('P2 fixed note conflict legacy '+x.id,()=>expect(notes.importLegacy(x.client,nv.context.noteId,x.rows)).toEqual(x.expected));
for(const x of nv.merges)test('P2 fixed note conflict merge '+x.id,()=>{expect(notes.mergeConflicts(nv.context.noteId,nv.sets[x.left],nv.sets[x.right])).toEqual(x.expected);expect(notes.mergeConflicts(nv.context.noteId,nv.sets[x.right],nv.sets[x.left])).toEqual(x.expected);});
for(const x of nv.resolutions)test('P2 fixed note candidate resolution '+x.id,()=>{const journal=new notes.NoteConflictPlan(nv.initial),capture=journal.capture();expect(journal.resolve(capture,x.choice,x.manual,x.now,x.device)).toEqual(x.expected);expect(journal.state.note.contentHash).toBe(x.expectedHashes.contentHash);expect(journal.state.conflicts.records.map((r:any)=>r.resolvedAt)).toEqual(x.expectedResolvedAt);expect(journal.state.stateVersion).toBe(x.expectedCounters.stateVersion);expect(journal.state.localChangeRevision).toBe(x.expectedCounters.localChangeRevision);});
test('P2 note wire preserves exact conflict channel and rejects final state overflow',()=>{expect(notes.attachConflicts(nv.baseState,nv.context,nv.sets.all)).toEqual(nv.wire.expected);expect(notes.readConflicts(nv.wire.expected,nv.context)).toEqual(nv.sets.all);const state=structuredClone(nv.baseState);state.payload.markdown='x'.repeat(262144);expect(()=>notes.attachConflicts(state,nv.context,nv.sets.empty)).toThrow('object_too_large');const v=candidates('note','n','a'.repeat(64),{...noteValue(),noteConflicts:{version:1,records:[]}});expect(v.state.requiredFeatures).toEqual(['note-conflicts.v1']);expect(v.meta.payload).not.toHaveProperty('noteConflicts');});
test('P2 note source includes every legacy row and retained resolution marker',async()=>{const db=new SqlFixture();try{db.raw.exec('CREATE TABLE memo_notes(note_id TEXT,folder_id TEXT,title TEXT,markdown TEXT,plain_text TEXT,content_hash TEXT,base_content_hash TEXT,base_markdown TEXT,pinned INTEGER,created_at INTEGER,updated_at INTEGER,modified_by TEXT,deleted INTEGER,deleted_at INTEGER); CREATE TABLE note_merge_conflicts(conflict_id TEXT,note_id TEXT,base_markdown TEXT,local_markdown TEXT,remote_markdown TEXT,remote_device_id TEXT,created_at INTEGER); CREATE TABLE syncv2_note_resolutions(note_id TEXT,conflict_id TEXT,resolved_at INTEGER)');db.raw.query('INSERT INTO memo_notes VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('n',null,'t','body','body','h','b','base',0,1,2,'watch',0,0);db.raw.query('INSERT INTO note_merge_conflicts VALUES(?,?,?,?,?,?,?)').run('old-opaque','n','base\r\n','local','remote','source',10);db.raw.query('INSERT INTO syncv2_note_resolutions VALUES(?,?,?)').run('n','old-opaque',5);const materialize=watchMaterializer(db,{cloudRestoreMetadata:async()=>{throw Error('body export forbidden');}} as any);const rows=await materialize('memo_notes',(await db.query('SELECT * FROM memo_notes'))[0]!);expect(rows[0]!.value.noteConflicts.records[0].resolvedAt).toBe(5);expect(rows[0]!.value.noteConflicts.records[0].baseMarkdown).toBe('base\r\n');expect(db.raw.query('SELECT COUNT(*) n FROM note_merge_conflicts').get()).toEqual({n:1});}finally{db.close();}});

test('P2 C3 bootstrap pins survive restart and changed keys stop reads before HTTP',async()=>{
 const values=new Map<string,string>(),secure={get:async(k:string)=>values.get(k),compareAndSet:async(k:string,old:string|null,value:string)=>{if((values.get(k)??null)!==old)return false;values.set(k,value);return true;}};let current:any=serviceInfo;
 const boot=async()=>({accountId:'a'.repeat(32),syncV2:current}),pin=new WatchServiceKeyPin(secure,'a'.repeat(32),boot);expect(await pin.assertBootstrap()).toEqual(serviceInfo);const reopened=new WatchServiceKeyPin(secure,'a'.repeat(32),boot);await reopened.capabilities({...serviceInfo});const before=[...values.entries()];current={...serviceInfo,receiptKeyId:'d'.repeat(32)};let calls=0;const http=new SyncV2Http({request:async()=>{calls++;throw Error('must not send');}},'http://localhost:3000',scope,async()=>({accessToken:'synthetic',legacyDeviceId:'old',userId:'00000000-0000-0000-0000-000000000001',scope}),true,reopened);await expect(http.capabilities()).rejects.toThrow(SERVICE_KEY_CHANGED);expect(calls).toBe(0);expect([...values.entries()]).toEqual(before);current=serviceInfo;await expect(reopened.assertBootstrap()).rejects.toThrow(SERVICE_KEY_CHANGED);
});

test('P2 C4 original registration and separately signed legacy mapping both authenticate',async()=>{
 const {verifyDeviceBinding}=await import('../../src/sync-v2/signing-keys');const v=vector('control-signatures'),body=v.binding.body;
 const mapping={scope,deviceId:body.deviceId,keyId:body.keyId,legacyDeviceId:'approved-old',approvalRevision:'9007199254740993'},signature=b64(await crypto.sign('',signedMessage('wrss.sync.v2/device-mapping',mapping))),entry={body,bindingProof:v.binding.expected.bindingProof,possessionSignature:v.binding.expected.possessionSignature,deviceMapping:{body:mapping,signature}};
 const accepted=await verifyDeviceBinding(crypto,serverPin(),idKey,scope,entry,[{deviceId:'approved-old',revokedAt:null}]);expect(accepted.deviceId).toBe(body.deviceId);expect(accepted.approvalRevision).toBe(mapping.approvalRevision);
 await expect(verifyDeviceBinding(crypto,serverPin(),idKey,scope,entry,[])).rejects.toThrow('authentication_required');
 const tamper=structuredClone(entry);tamper.deviceMapping.body.approvalRevision='9007199254740994';await expect(verifyDeviceBinding(crypto,serverPin(),idKey,scope,tamper,[{deviceId:'approved-old',revokedAt:null}])).rejects.toThrow('signature_invalid');
 const bad=structuredClone(entry);bad.possessionSignature=b64(new Uint8Array(64));await expect(verifyDeviceBinding(crypto,serverPin(),idKey,scope,bad,[{deviceId:'approved-old',revokedAt:null}])).rejects.toThrow('signature_invalid');
});

test('P2 C4 a revoked historical entry cannot block refresh or authorize an author',async()=>{
 const {WatchSigningKeys}=await import('../../src/sync-v2/signing-keys');
 const {signingRegistration,signControl}=await import('../../src/sync-v2/signing');
 const active='a'.repeat(32),retired='b'.repeat(32),account='0'.repeat(31)+'1';
 const make=async(deviceId:string,legacyDeviceId:string)=>{
  const keyId='c'.repeat(32),registered=await signingRegistration(crypto,idKey,account,scope,deviceId,keyId,1,'1');
  const deviceMapping=await signControl(crypto,'','wrss.sync.v2/device-mapping',{scope,deviceId,keyId,legacyDeviceId,approvalRevision:'1'});
  return {...registered,deviceMapping};
 };
 const old=await make(retired,'retired'),current=await make(active,'current');
 let bindings=[current,old],revision='1',revokedAt:string|null=null;
 const keys=new WatchSigningKeys({scope,servicePin:serverPin(),json:async()=>({version:2,scope,bindings,revocationRevision:revision})} as unknown as SyncV2Http,crypto,idKey,async()=>[{deviceId:'current',revokedAt:null},{deviceId:'retired',revokedAt}]);
 await keys.refresh('1'.repeat(32),true);
 expect(keys.get(retired).deviceId).toBe(retired);
 revokedAt='2026-11-29T00:00:00Z';revision='2';
 await expect(keys.refresh('2'.repeat(32),true)).resolves.toBe('2');
 expect(keys.get(active).deviceId).toBe(active);
 expect(()=>keys.get(retired)).toThrow('authentication_required');
 const tampered=structuredClone(old);
 tampered.deviceMapping.body.approvalRevision='2';bindings=[current,tampered];revision='3';
 await expect(keys.refresh('3'.repeat(32),true)).rejects.toThrow('signature_invalid');
 bindings=[current,old,old];
 await expect(keys.refresh('3'.repeat(32),true)).rejects.toThrow('invalid_schema');
 expect(keys.get(active).deviceId).toBe(active);
 expect(()=>keys.get(retired)).toThrow('authentication_required');
});

test('P2 fixed rc6c private proof hashes, candidate and replay',async()=>{
 const {LegacyEquivalentPlanner}=await import('../../src/sync-v2/legacy-equivalent'),v=vector('rc6c-contracts'),p=new LegacyEquivalentPlanner(v.saved);p.receiveLegacy(v.message,null);expect(p.state).toEqual(v.afterReceive);const proof=p.planLegacyMerge(v.key);expect(proof).toEqual(v.proofExpected);expect(p.resolveLegacyMerge(v.key,proof)).toEqual(v.resultExpected);expect(p.state.rows).toEqual(v.rowsExpected);expect(()=>p.resolveLegacyMerge(v.key,proof)).toThrow(v.replayExpected);
});

test('P2 fixed rc6c stale planner inputs retain complete current state',async()=>{
 const {LegacyEquivalentPlanner}=await import('../../src/sync-v2/legacy-equivalent'),v=vector('rc6c-contracts');for(const x of v.stale){const p=new LegacyEquivalentPlanner(v.saved);p.receiveLegacy(v.message,null);const proof=p.planLegacyMerge(v.key);if(x.bump)p.txn((next:any)=>{change(next,x.path,x.value);if(x.path[0]==='rows')next.localChangeRevision=String(BigInt(next.localChangeRevision)+1n);});else change(p.state,x.path,x.value);const before=canonical(p.state);if(['shared-version','cursor'].includes(x.id)){expect(p.resolveLegacyMerge(v.key,proof)).toEqual(v.resultExpected);}else{expect(()=>p.resolveLegacyMerge(v.key,proof)).toThrow('choice_stale');expect(canonical(p.state)).toBe(before);}}
});

test('P2 fixed rollback detection retains pending choices after event expiry',async()=>{
 const {detectRollback,canMerge}=await import('../../src/sync-v2/merge-planner'),v=vector('rollback');for(const c of v.detection)expect(detectRollback(c.seen,c.current,c.dirty,c.persisted)).toEqual(c.expected);for(const c of v.mergeCases)expect(canMerge(c.input)).toEqual(c.expected);
});

test('P2 backend fixed device-mapping bytes and all rejection samples',async()=>{
 const v=vector('device-mapping'),values=new Map<string,string>(),pin=new WatchServiceKeyPin({get:async k=>values.get(k),compareAndSet:async(k,old,value)=>{if((values.get(k)??null)!==old)return false;values.set(k,value);return true;}},'a'.repeat(32),async()=>({accountId:'a'.repeat(32),syncV2:v.service}));
 expect(canonical(v.mapping.body)).toBe(v.expected.canonicalBody);expect(hex(jsonBytes(v.mapping.body))).toBe(v.expected.canonicalBodyHex);expect(hex(signedMessage('wrss.sync.v2/device-mapping',v.mapping.body))).toBe(v.expected.lpHex);await pin.signature(crypto,'wrss.sync.v2/device-mapping',v.mapping,scope);
 for(const c of v.rejectCases)await expect(pin.signature(crypto,c.domain,c.mapping,c.expectedScope)).rejects.toThrow(c.expected.code);
});


for(const remoteOffset of [65536,131072,0])test('P2 C11 '+(remoteOffset===65536?'repairs one confirmed frame':remoteOffset?'ignores stale reserve offset':'rejects rollback beyond64KiB'),async()=>{
 const server=new SyntheticIndexBackend(),db=new SqlFixture(),store=db.store(),responses=new Map<string,{request:string;response:any}>(),send=server.request.bind(server);let replays=0,pause=true;
 await store.initialize();await store.beginScan(binding);await store.scanPage({page:async()=>({rows:[{kind:'note',logicalId:'large',value:{...noteValue('large'),markdown:'x'.repeat(180000)},addedAtMillis:50}],after:'done',done:true}),changed:async()=>[]});
 server.request=async r=>{const path=decodeURIComponent(new URL(r.url).pathname),body=r.headers['Content-Type']==='application/octet-stream'?null:r.body?parseNetwork(r.body):null;
  if(path.endsWith('/objects/reserve')){const saved=responses.get(body.requestId);if(saved){expect(canonical(body)).toBe(saved.request);replays++;return saved.response;}const response=await send(r);responses.set(body.requestId,{request:canonical(body),response});return response;}
  const response=await send(r);if(pause&&path.includes('/objects/state:')&&path.endsWith('/parts/65536')){pause=false;db.afterCommit=true;}return response;
 };
 const http=new SyncV2Http(server,'http://localhost:3000',scope,async()=>({accessToken:'synthetic',legacyDeviceId:'approved-old',userId:'00000000-0000-0000-0000-000000000001',scope}),true,serverPin()),make=()=>new WatchIndexPublisher(store,http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>100);
 try{await make().prepare('a'.repeat(32),'synthetic-key',{commitOid:null,revision:'0'},'c'.repeat(32));await expect(make().flush()).rejects.toThrow('injected_after_commit');db.afterCommit=false;const id=[...server.partials.keys()].find(id=>id.startsWith('state:'))!;expect((await store.uploadReceipt('c'.repeat(32),id)).durableOffset).toBe(131072);const candidatesBefore=await store.candidatePage(),callsBefore={...server.calls};server.partials.set(id,server.partials.get(id)!.slice(0,remoteOffset));
  if(remoteOffset){await make().flush();expect(replays).toBeGreaterThan(0);expect(server.calls['/objects/'+id+'/parts/0']).toBe(1);expect(server.calls['/objects/'+id+'/parts/65536']).toBe(remoteOffset===65536?2:1);expect(server.events).toBe(1);expect(await store.uploadReceipt('c'.repeat(32),id)).toBeNull();}
  else{await expect(make().flush()).rejects.toThrow('offset_conflict');expect(server.calls['/objects/'+id+'/parts/0']).toBe(callsBefore['/objects/'+id+'/parts/0']);expect((await store.uploadReceipt('c'.repeat(32),id)).durableOffset).toBe(131072);expect(server.events).toBe(0);}
  expect(await store.candidatePage()).toEqual(candidatesBefore);
 }finally{db.close();}
});

test('P2 encrypted index publishes once after response loss, then authenticates into another SQLite store without body',async()=>{
 const server=new SyntheticIndexBackend(),first=await publishingFixture(server),db2=new SqlFixture();try{
  const plan=await first.publisher.prepare('a'.repeat(32),'synthetic-key',{commitOid:null,revision:'0'},'c'.repeat(32));server.losePublish=true;await expect(first.publisher.flush()).rejects.toThrow('synthetic_response_lost');expect(server.events).toBe(1);const result=await first.publisher.flush();expect(result.serverRevision).toBe('9007199254740993');expect(server.events).toBe(1);expect(server.calls['/account/publish']).toBe(1);expect((await first.store.readState()).cloud.pendingPublish).toBe(null);
  const store2=db2.store();await store2.initialize();const reader=new WatchCloudIndex(store2,first.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);expect(await reader.pull(server.window())).toEqual({empty:false,rows:1,awaitingUser:false,bodyReads:0});const current=(await store2.readState()).cloud.current,rows=await store2.cloudRows(current.treeRoot);expect(rows[0].meta.payload.title).toBe('private title');expect(rows[0].placeholder).toBe('source-pending');expect(db2.raw.query('SELECT body FROM syncv2_cloud_rows').all().every((r:any)=>!r.body.includes('private title'))).toBe(true);expect([...server.objects.values()].filter(raw=>raw[0]===123).every(raw=>!new TextDecoder().decode(raw).includes('private title'))).toBe(true);
 }finally{first.db.close();db2.close();}
});

for(const mode of ['deadline','budget','window','changed-roster'])test('P2 interrupted account download reopens with '+mode,async()=>{
 const server=new SyntheticIndexBackend(),publisherDb=new SqlFixture(),readerDb=new SqlFixture();
 try{
  const store=publisherDb.store(),readerStore=readerDb.store();
  await store.initialize();await readerStore.initialize();await store.beginScan(binding);
  const notes=Array.from({length:48},(_,i)=>({kind:'note' as const,logicalId:'resume-'+i,value:noteValue('resume-'+i)}));
  const source={page:async(after:string,limit:number)=>{
   const start=Number(after),end=Math.min(start+limit,notes.length);
   return {rows:notes.slice(start,end),after:String(end),done:end===notes.length};
  },changed:async()=>[]};
  while((await store.scanPage(source)).phase==='scan'){}
  const keys={id:idKey,content:Buffer.alloc(32,0x22),version:1};
  const http=new SyncV2Http(server,'http://localhost:3000',scope,async()=>({accessToken:'synthetic',legacyDeviceId:'approved-old',userId:'00000000-0000-0000-0000-000000000001',scope}),true,serverPin());
  const author='a'.repeat(32),publisher=new WatchIndexPublisher(store,http,crypto,keys,()=>100);
  const plan=await publisher.prepare(author,'fixture',{commitOid:null,revision:'0'},'c'.repeat(32));
  const treeRoot=(await store.readState()).cloud.pendingPublish.treeRoot;
  await publisher.flush();
  const tree=await readTree(scope,treeRoot,async id=>server.objects.get(id)!);
  expect(tree).toHaveLength(48);
  const stateRef=(i:number)=>'/state-refs/'+tree[i]!.stateOid;
  const send=server.request.bind(server);
  let interrupted=false,watchNow=100;
  server.request=async request=>{
   const path=decodeURIComponent(new URL(request.url).pathname);
   if(mode==='window'&&path.endsWith(stateRef(31)))watchNow=75_000;
   if((mode==='deadline'||mode==='changed-roster')&&!interrupted&&path.endsWith(stateRef(32))){
    interrupted=true;
    throw Error('cloud_sync_deadline_exceeded');
   }
   return send(request);
  };
  const starts:number[]=[];
  const progress=new class extends SyncProgress {
   override plan(...args:Parameters<SyncProgress['plan']>){
    super.plan(...args);
    const count=this.snapshot?.count;
    if(count)starts.push(count.done);
   }
  }(()=>100,()=>()=>{},()=>{});
  const reopen=(shouldPauseDownload?:()=>boolean)=>new WatchCloudIndex(readerStore,http,crypto,keys,async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>watchNow,undefined,{readConcurrency:6,shouldPauseDownload,progress:()=>progress});
  const attempt=reopen(mode==='budget'?()=>server.calls[stateRef(31)]===1:undefined).pull({...server.window(),...(mode==='window'?{expiresAtMillis:100_000}:{})},false,'same-roster');
  await expect(attempt).rejects.toThrow(mode==='budget'||mode==='window'?CloudIndexDownloadPaused:'cloud_sync_deadline_exceeded');
  expect((await readerStore.readState()).account).toBeNull();
  expect(await readerStore.cloudRowCount(treeRoot)).toBe(32);
  const witnessReads=spyOn(readerStore,'cloudWitnesses');
  watchNow=100;
  progress.start();
  expect((await reopen().pull(server.window(),false,mode==='changed-roster'?'new-roster':'same-roster')).rows).toBe(48);
  expect((await readerStore.readState()).account?.oid).toBe(plan.commitOid);
  expect(await readerStore.cloudRowCount(treeRoot)).toBe(48);
  expect(tree.slice(0,32).map((_,i)=>server.calls[stateRef(i)])).toEqual(Array(32).fill(mode==='changed-roster'?2:1));
  expect(starts).toEqual([mode==='changed-roster'?0:32]);
  expect(witnessReads.mock.calls.filter(([,ids])=>ids.length).map(([,ids])=>ids.length))
   .toEqual(mode==='changed-roster'?[]:[32]);
 }finally{publisherDb.close();readerDb.close();}
});

test('P2 CAS race preserves the losing pending journal and never rewrites expected refs',async()=>{
 const server=new SyntheticIndexBackend(),one=await publishingFixture(server),two=await publishingFixture(server);try{await one.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await two.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'d'.repeat(32));await one.publisher.flush();await expect(two.publisher.flush()).rejects.toThrow('ref_conflict');expect(server.events).toBe(1);const pending=(await two.store.readState()).cloud.pendingPublish;expect(pending.request.account.body.expectedOid).toBe(null);expect(pending.request.account.body.expectedRevision).toBe('0');expect(pending.requestId).toBe('d'.repeat(32));}finally{one.db.close();two.db.close();}
});

test('P2 rc6c real SQLite equivalent branch preserves markers, consumes once and rejects stale state',async()=>{
 const db=new SqlFixture();try{
  const store=db.store();await store.initialize();await store.beginScan(binding);const note={...noteValue(),noteConflicts:notes.conflictSet('n',[{...nv.sets.one.records[0],noteId:'n',resolvedAt:7}])};await store.scanPage({page:async()=>({rows:[{kind:'note',logicalId:'n',value:note},{kind:'rss-state',logicalId:'s:'+ 'b'.repeat(64),value:{sourceId:'s',articleIdHash:'b'.repeat(64),readingProgress:0.123456}}],after:'end',done:true}),changed:async()=>[]});await store.observe({oid:'commit:sha256:'+'a'.repeat(64),revision:'7',generation:'2'},async()=>({authors:{},parents:{}}));const before=await store.readState();await store.controlUpdate(before,{...before,editBase:{accountOid:'commit:sha256:'+'b'.repeat(64),generation:'2'}});
  const rows=await store.candidatePage(),entity=rows.find(r=>r.candidate.meta.kind==='note')!.entityKey,legacyBody={[entity]:{identity:'n',...noteValue()}};await store.receiveLegacy({peer:'legacy',version:14,cursor:'1',entityKeys:[entity],body:legacyBody},null);const key=canonical(['legacy',14,'1']),adapter=store.equivalentLegacy(),proof=await adapter.planLegacyMerge(key),state=await store.readState(),localRevision=state.localChangeRevision;
  await expect(adapter.resolveLegacyMerge(key,Object.freeze({...proof}))).rejects.toThrow('choice_stale');expect(await adapter.resolveLegacyMerge(key,proof)).toEqual({operation:'resolve-merge',applied:true});expect((await store.readState()).localChangeRevision).toBe(localRevision);expect((await store.readState()).applied.legacy).toBe('1');expect((await store.readCandidate(entity)).state.payload.noteConflicts.records[0].resolvedAt).toBe(7);await expect(adapter.resolveLegacyMerge(key,proof)).rejects.toThrow('choice_stale');
 }finally{db.close();}
});

test('P2 strict network rejects floating integer syntax, exponent and invalid UTF8',()=>{for(const raw of ['{"n":1.0}','{"n":1e0}','{"n":-0}'])expect(()=>parseNetwork(bytes(raw))).toThrow('invalid_encoding');expect(()=>parseNetwork(new Uint8Array([123,34,120,34,58,34,255,34,125]))).toThrow('invalid_encoding');expect(parseNetwork(bytes(' { "n": 1 } '))).toEqual({n:1});});

test('P2 default runtime factory performs no SQL, native or account operation',async()=>{const {watchSyncV2}=await import('../../src/sync-v2/runtime');let calls=0;const forbidden=async()=>{calls++;throw Error('must not run');};const runtime=watchSyncV2({origin:'http://localhost:3000',local:{open:forbidden} as any,host:forbidden,transport:{request:forbidden},session:forbidden,bootstrap:forbidden,identity:forbidden,contentKey:forbidden});expect(await runtime.open()).toBe(null);expect(calls).toBe(0);});

test('P2 delta wire Merkle update matches fixed canonical build and reads only affected paths',async()=>{const {updateTree}=await import('../../src/sync-v2/merkle'),v=vector('index-signature'),rows=Array.from({length:1024},(_,i)=>({...v.row,entityKey:i.toString(16).padStart(4,'0')+'0'.repeat(60)})),base=buildTree(scope,rows),updated={...rows[500],addedAtMillis:101};let reads=0;const next=await updateTree(scope,base.oid,async id=>{reads++;return base.nodes.get(id)!;},[updated]);const expected=buildTree(scope,rows.map((r,i)=>i===500?updated:r));expect(next.oid).toBe(expected.oid);expect(reads).toBeLessThan(base.nodes.size);expect(next.nodes.size).toBeLessThan(base.nodes.size);});

test('P2 complete authenticated index checkpoint skips the next full closure audit',async()=>{
 const server=new SyntheticIndexBackend(),first=await publishingFixture(server),db=new SqlFixture();try{await first.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await first.publisher.flush();const store=db.store();await store.initialize();const reader=new WatchCloudIndex(store,first.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);await reader.pull(server.window());const calls={...server.calls},before=await store.readState();expect((await reader.pull(server.window())).checkpointHit).toBe(true);expect((await store.readState()).stateVersion).toBe(before.stateVersion);expect(Object.entries(server.calls).filter(([path])=>path.startsWith('/objects/')||path.startsWith('/state-refs/')||path==='/account/ancestry')).toEqual(Object.entries(calls).filter(([path])=>path.startsWith('/objects/')||path.startsWith('/state-refs/')||path==='/account/ancestry'));}finally{first.db.close();db.close();}
});

test('P2 busy stops its round before reserve, upload, state-refs or ref CAS and preserves its durable plan',async()=>{
 for(const [route,code]of [['/negotiate','cloud_account_busy'],['/objects/have-want','library_busy']]){
  const backend=new SyntheticIndexBackend(),base=backend.request.bind(backend);let failing=false;backend.request=async r=>failing&&new URL(r.url).pathname.endsWith(route!)?{status:409,headers:{},body:jsonBytes({error:{code,retryable:true,retryAfterMillis:10,details:{}}})}:base(r);
  const fixture=await publishingFixture(backend);try{await fixture.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));failing=true;await expect(fixture.publisher.flush()).rejects.toThrow(code);for(const path of ['/objects/reserve','/state-refs','/account/publish'])expect(backend.calls[path]??0).toBe(0);expect((await fixture.store.readState()).cloud.pendingPublish.requestId).toBe('c'.repeat(32));failing=false;await fixture.publisher.flush();expect(backend.events).toBe(1);}finally{fixture.db.close();}
 }
});

test('P2 native adapter binds the same nonce to one final-AAD encryption',async()=>{
 let encryptions=0;const port=createSyncV2Crypto(async<T>(method:string,args:any):Promise<T>=>{
  const raw=(name:string)=>Buffer.from(args[name],'base64');
  if(method==='crypto.random')return {bytesBase64:randomBytes(args.bytes).toString('base64')} as T;
  if(method==='crypto.hkdfSha256')return {keyBase64:Buffer.from(await crypto.hkdf(raw('inputBase64'),raw('saltBase64'),raw('infoBase64'))).toString('base64')} as T;
  if(method==='crypto.v2.encrypt'){encryptions++;const header=parseCanonicalJson(raw('aadBase64'));expect(unb64(header.nonce)).toEqual(new Uint8Array(raw('nonceBase64')));return {ciphertextBase64:Buffer.from(await crypto.encrypt(raw('keyBase64'),raw('nonceBase64'),raw('dataBase64'),raw('aadBase64'))).toString('base64')} as T;}
  if(method==='crypto.aesGcmDecrypt')return {dataBase64:Buffer.from(await crypto.decrypt(raw('keyBase64'),raw('nonceBase64'),raw('ciphertextBase64'),raw('aadBase64'))).toString('base64')} as T;
  throw Error('unexpected native method');
 });const c=vector('envelope').cases[0],i=c.input,result=await sealV2(port,unhex(i.idKeyHex),unhex(i.contentKeyHex),scope,'meta',1,unhex(i.plainHex));expect(encryptions).toBe(1);expect(hex((await openV2(port,unhex(i.idKeyHex),unhex(i.contentKeyHex),scope,result.oid,result.bytes)).plain)).toBe(i.plainHex);
});

test('P2 authenticated unknown feature is encrypted in quarantine and blocks publication without advancing accepted account',async()=>{
 const server=new SyntheticIndexBackend(),first=await publishingFixture(server),db=new SqlFixture();try{
  await first.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await first.publisher.flush();const envelope=parseCanonicalJson(server.objects.get(server.account.commitOid)!),rows=await readTree(scope,envelope.body.treeRoot,async id=>server.objects.get(id)!),oldState=await openV2(crypto,idKey,Buffer.alloc(32,0x22),scope,rows[0].stateOid,server.objects.get(rows[0].stateOid)!);oldState.value.requiredFeatures=['future-state.v1'];const sealed=await sealV2(crypto,idKey,Buffer.alloc(32,0x22),scope,'state',1,jsonBytes(oldState.value));server.objects.set(sealed.oid,sealed.bytes);rows[0].stateOid=sealed.oid;const tree=buildTree(scope,rows);for(const [id,raw]of tree.nodes)server.objects.set(id,raw);envelope.body.treeRoot=tree.oid;const id=objectOid('commit',jsonBytes(envelope.body));envelope.signature=b64(await crypto.sign('',lengthPrefixFields([bytes('wrss.sync.v2/commit-sign'),bytes(id)])));server.objects.set(id,jsonBytes(envelope));server.account={...server.account,commitOid:id};
  const store=db.store();await store.initialize();const reader=new WatchCloudIndex(store,first.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);await expect(reader.pull(server.window())).rejects.toThrow('unsupported_feature');const state=await store.readState();expect(state.account).toBe(null);expect(state.cloud.blockedCommitOid).toBe(id);expect(db.raw.query('SELECT COUNT(*) n FROM syncv2_quarantine').get()).toEqual({n:4});expect(db.raw.query('SELECT body FROM syncv2_quarantine').all().every((r:any)=>!r.body.includes('private title'))).toBe(true);
 }finally{first.db.close();db.close();}
});

test('P2 published local watermarks distinguish a clean rollback from new offline edits at D64 precision',async()=>{
 const {initialState,observeAccount}=await import('../../src/sync-v2/state'),state=initialState();state.localChangeRevision='9007199254740993';state.acknowledgedLocalChangeRevision='9007199254740993';state.editBase={accountOid:'commit:sha256:'+'a'.repeat(64),generation:'0'};
 const account={oid:'commit:sha256:'+'b'.repeat(64),revision:'2',generation:'1'};expect(observeAccount(state,account).pendingChoice).toBe(null);state.localChangeRevision='9007199254740994';expect(observeAccount(state,account).pendingChoice?.generation).toBe('1');
});

test('P2 raw single-range validates byte coordinates and reference table parent order including repeats',async()=>{
 const {readControlRefs}=await import('../../src/sync-v2/control-refs'),parent='recipe:sha256:'+'a'.repeat(64),blobs=['blob:sha256:'+'b'.repeat(64),'blob:sha256:'+'b'.repeat(64),'blob:sha256:'+'c'.repeat(64)],body={scope,recipeOid:parent,blobOids:blobs},refs={body,signature:b64(await crypto.sign('',signedMessage('wrss.sync.v2/recipe-refs-sign',body)))},raw=jsonBytes(refs),id=objectOid('recipe-refs',raw),base=new SyntheticIndexBackend(),transport={request:async(r:any)=>{
  const url=new URL(r.url);if(url.pathname.endsWith('/recipe-refs/'+encodeURIComponent(parent)))return {status:200,headers:{},body:jsonBytes({version:2,scope,parentOid:parent,refsOid:id,authorDeviceId:'a'.repeat(32),keyId:'b'.repeat(32),totalBytes:raw.length})};
  if(decodeURIComponent(url.pathname).endsWith('/objects/'+id)){const range=r.headers.Range?.match(/^bytes=(\d+)-(\d+)$/);if(range){const start=Number(range[1]),end=Number(range[2]);return {status:206,headers:{ETag:id,'Content-Length':String(end-start+1),'Content-Range':'bytes '+start+'-'+end+'/'+raw.length},body:raw.subarray(start,end+1)};}return {status:200,headers:{ETag:id,'Content-Length':String(raw.length)},body:raw};}return base.request(r);
 }};
 const http=new SyncV2Http(transport,'http://localhost:3000',scope,async()=>({accessToken:'synthetic',legacyDeviceId:'approved-old',userId:'00000000-0000-0000-0000-000000000001',scope}),false,serverPin()),approved=async(deviceId:string)=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)});
 expect(await http.object(id,{start:1,end:10,totalBytes:raw.length})).toEqual(raw.subarray(1,11));await expect(http.object(id,{start:10,end:raw.length,totalBytes:raw.length})).rejects.toThrow('invalid_range');expect((await readControlRefs(http,crypto,approved,'1'.repeat(32),{type:'recipe',oid:parent,value:{blocks:blobs.map(oid=>({oid}))}})).refs.body.blobOids).toEqual(blobs);await expect(readControlRefs(http,crypto,approved,'1'.repeat(32),{type:'recipe',oid:parent,value:{blocks:[...blobs].reverse().map(oid=>({oid}))}})).rejects.toThrow('closure_incomplete');
});

test('P2 signed metadata cannot substitute a different business ID beneath the same entity key',async()=>{
 const server=new SyntheticIndexBackend(),first=await publishingFixture(server),db=new SqlFixture();try{
  await first.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await first.publisher.flush();const envelope=parseCanonicalJson(server.objects.get(server.account.commitOid)!),rows=await readTree(scope,envelope.body.treeRoot,async id=>server.objects.get(id)!),old=await openV2(crypto,idKey,Buffer.alloc(32,0x22),scope,rows[0].metaOid,server.objects.get(rows[0].metaOid)!);old.value.payload.articleId='substituted-id';const sealed=await sealV2(crypto,idKey,Buffer.alloc(32,0x22),scope,'meta',1,jsonBytes(old.value));server.objects.set(sealed.oid,sealed.bytes);rows[0].metaOid=sealed.oid;const tree=buildTree(scope,rows);for(const [id,raw]of tree.nodes)server.objects.set(id,raw);envelope.body.treeRoot=tree.oid;const id=objectOid('commit',jsonBytes(envelope.body));envelope.signature=b64(await crypto.sign('',lengthPrefixFields([bytes('wrss.sync.v2/commit-sign'),bytes(id)])));server.objects.set(id,jsonBytes(envelope));server.account={...server.account,commitOid:id};
  const store=db.store();await store.initialize();const reader=new WatchCloudIndex(store,first.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);await expect(reader.pull(server.window())).rejects.toThrow('invalid_schema');expect((await store.readState()).account).toBe(null);
 }finally{first.db.close();db.close();}
});

test('P2 concurrent flush callers share one response-lost publication journal',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server);try{
  await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));server.losePublish=true;
  const one=f.publisher.flush(),two=f.publisher.flush();expect(one).toBe(two);await expect(one).rejects.toThrow('synthetic_response_lost');await expect(two).rejects.toThrow('synthetic_response_lost');
  expect(server.events).toBe(1);await f.publisher.flush();expect(server.events).toBe(1);expect(server.calls['/account/publish']).toBe(1);expect((await f.store.readState()).cloud.pendingPublish).toBe(null);
 }finally{f.db.close();}
});

test('P2 confirmed CAS conflict can retire only after authenticated reread and preserve candidates',async()=>{
 const server=new SyntheticIndexBackend(),one=await publishingFixture(server),two=await publishingFixture(server);try{
  await one.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await two.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'d'.repeat(32));
  await expect(two.publisher.retryAfterConflict(async()=>{})).rejects.toThrow('publication_pending');await one.publisher.flush();await expect(two.publisher.flush()).rejects.toThrow('ref_conflict');
  expect((await two.store.readState()).cloud.pendingPublish.phase).toBe('conflicted');await expect(two.publisher.retryAfterConflict(async()=>{})).rejects.toThrow('rollback_conflict');
  const candidates=await two.store.candidatePage(),reader=new WatchCloudIndex(two.store,two.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);
  await two.publisher.retryAfterConflict(async()=>{await reader.pull(server.window());});const state=await two.store.readState();expect(state.cloud.pendingPublish).toBe(null);expect(state.cloud.deviceSequence).toBe('1');expect(await two.store.candidatePage()).toEqual(candidates);expect(state.editBase.accountOid).toBe(null);
  const plan=await two.publisher.prepare('a'.repeat(32),'key',{commitOid:server.account.commitOid,revision:'1'},'e'.repeat(32));expect(plan.deviceSequence).toBe('2');await two.publisher.flush();expect(server.events).toBe(2);
 }finally{one.db.close();two.db.close();}
});

test('P2 lease replay renews an expired reservation without changing logical publication',async()=>{
 const server=new SyntheticIndexBackend(),send=server.request.bind(server),ids:string[]=[];let expired=false;
 server.request=async r=>{const response=await send(r);if(new URL(r.url).pathname.endsWith('/objects/reserve')){ids.push(parseNetwork(r.body).requestId);if(!expired){expired=true;const value=parseNetwork(response.body);value.expiresAtMillis=99;return {...response,body:jsonBytes(value)};}}return response;};
 const f=await publishingFixture(server);try{const plan=await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));const result=await f.publisher.flush();expect(ids.length).toBeGreaterThan(1);expect(ids[0]).not.toBe(ids[1]);expect(result.account.commitOid).toBe(plan.commitOid);expect(server.events).toBe(1);expect(server.calls['/account/publish']).toBe(1);}finally{f.db.close();}
});

test('P2 expired unknown publication retires only its journal and preserves candidate edits',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server);try{
  await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));const candidates=await f.store.candidatePage(),state=await f.store.readState();await expect(f.publisher.retryExpired(async()=>{})).rejects.toThrow('publication_pending');
  const resumed=new WatchIndexPublisher(f.store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>400101);await expect(resumed.flush()).rejects.toThrow('publication_expired');expect(server.calls['/objects/have-want']??0).toBe(0);let reads=0;await resumed.retryExpired(async()=>{reads++;});expect(reads).toBe(1);const next=await f.store.readState();expect(next.cloud.pendingPublish).toBe(null);expect(next.cloud.deviceSequence).toBe('1');expect(next.localChangeRevision).toBe(state.localChangeRevision);expect(next.editBase).toEqual(state.editBase);expect(await f.store.candidatePage()).toEqual(candidates);const plan=await resumed.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'d'.repeat(32));expect(plan.deviceSequence).toBe('2');await resumed.flush();expect(server.events).toBe(1);
 }finally{f.db.close();}
});

for(const winnerPublished of [true,false])test('P2 expired publication asks for a choice only if its account advanced ('+winnerPublished+')',async()=>{
 const server=new SyntheticIndexBackend(),watch=await publishingFixture(server),winner=await publishingFixture(server);
 try{
  const author='a'.repeat(32),keys={id:idKey,content:Buffer.alloc(32,0x22),version:1};
  const dirty=await watch.store.readState();
  await watch.store.controlUpdate(dirty,{...dirty,hasUnsentEdits:true});
  await watch.publisher.prepare(author,'fixture',{commitOid:null,revision:'0'},'c'.repeat(32));
  if(winnerPublished){
   await winner.publisher.prepare(author,'fixture',{commitOid:null,revision:'0'},'d'.repeat(32));
   await winner.publisher.flush();
  }
  const reader=new WatchCloudIndex(watch.store,watch.http,crypto,keys,async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);
  const resumed=new WatchIndexPublisher(watch.store,watch.http,crypto,keys,()=>400101);
  const saved=await watch.store.candidatePage();
  await resumed.retryExpired(async()=>{await reader.pull(server.window());},true);
  const after=await watch.store.readState();
  expect(after.cloud.pendingPublish).toBeNull();
  expect(after.pendingChoice).toEqual(winnerPublished?{
   generation:'0',inboxKeys:[],accountOid:server.account.commitOid,accountRevision:'1',selectedLocalChangeRevision:after.localChangeRevision,
  }:null);
  expect(await watch.store.candidatePage()).toEqual(saved);
  expect(server.events).toBe(Number(winnerPublished));
 }finally{watch.db.close();winner.db.close();}
});

for(const timing of ['during-upload','during-submit'] as const)test('P2 publication expiry '+timing+' retires safely after its result lookup',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server);
 const send=server.request.bind(server);
 let now=100,submits=0,expire=true;
 const publisher=new WatchIndexPublisher(f.store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>now);
 server.request=async request=>{
  const path=new URL(request.url).pathname;
  if(path.endsWith('/account/publish')){
   submits++;
   if(expire&&timing==='during-submit'){
    now=330101;
    return {status:400,headers:{},body:jsonBytes({error:{code:'invalid_schema',retryable:false,retryAfterMillis:null,details:{}}})};
   }
  }
  const response=await send(request);
  if(expire&&timing==='during-upload'&&path.endsWith('/state-refs'))now=330101;
  return response;
 };
 try{
  await publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));
  const edits=await f.store.candidatePage();
  await expect(publisher.flush()).rejects.toThrow('publication_expired');
  expect(submits).toBe(timing==='during-submit'?1:0);
  expect(server.events).toBe(0);
  await publisher.retryExpired(async()=>{});
  expect(await f.store.candidatePage()).toEqual(edits);
  expire=false;
  await publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'d'.repeat(32));
  await publisher.flush();
  expect(server.events).toBe(1);
 }finally{f.db.close();}
});

test('P2 response-loss result wins over the expired publication deadline',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server);try{await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));server.losePublish=true;await expect(f.publisher.flush()).rejects.toThrow('synthetic_response_lost');const resumed=new WatchIndexPublisher(f.store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>400101);await resumed.flush();expect(server.events).toBe(1);expect(server.calls['/account/publish']).toBe(1);expect((await f.store.readState()).cloud.pendingPublish).toBe(null);}finally{f.db.close();}
});

test('P2 authenticated index raw reference-table reads retain their fixed window',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server),db=new SqlFixture();try{await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await f.publisher.flush();const send=server.request.bind(server);let tables=0;server.request=async r=>{const u=new URL(r.url);if(r.method==='GET'&&decodeURIComponent(u.pathname).includes('/objects/state-refs:')){tables++;expect(u.searchParams.get('windowId')).toBe('1'.repeat(32));}return send(r);};const store=db.store();await store.initialize();const reader=new WatchCloudIndex(store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);await reader.pull(server.window());expect(tables).toBe(1);expect((await store.readState()).cloud.current.rowCount).toBe(1);}finally{f.db.close();db.close();}
});

async function signedBookFixture(mutate:(candidate:any)=>void){
 const server=new SyntheticIndexBackend(),first=await publishingFixture(server);await first.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await first.publisher.flush();
 const book=structuredClone(vector('book-merge').cases[0].expected),entity=entityKey(idKey,scope.repoId,'book',book.bookId),candidate=candidates('book',book.bookId,entity,book,50);mutate(candidate);
 const meta=await sealV2(crypto,idKey,Buffer.alloc(32,0x22),scope,'meta',1,jsonBytes(candidate.meta)),state=await sealV2(crypto,idKey,Buffer.alloc(32,0x22),scope,'state',1,jsonBytes(candidate.state));server.objects.set(meta.oid,meta.bytes);server.objects.set(state.oid,state.bytes);
 const refs={body:{scope,stateOid:state.oid,segmentOids:[]},signature:''};refs.signature=b64(await crypto.sign('',signedMessage('wrss.sync.v2/state-refs-sign',refs.body)));const raw=jsonBytes(refs),refsOid=objectOid('state-refs',raw);server.objects.set(refsOid,raw);server.tables.set(state.oid,{parentOid:state.oid,refsOid,authorDeviceId:'a'.repeat(32),keyId:'b'.repeat(32),totalBytes:raw.length});
 const original=parseCanonicalJson(server.objects.get(server.account.commitOid)!),oldRows=await readTree(scope,original.body.treeRoot,async id=>server.objects.get(id)!),row={...oldRows[0],entityKey:entity,metaOid:meta.oid,stateOid:state.oid,deleted:book.deleted},tree=buildTree(scope,[row]);for(const [id,raw]of tree.nodes)server.objects.set(id,raw);original.body.treeRoot=tree.oid;const id=objectOid('commit',jsonBytes(original.body));original.signature=b64(await crypto.sign('',lengthPrefixFields([bytes('wrss.sync.v2/commit-sign'),bytes(id)])));server.objects.set(id,jsonBytes(original));server.account={...server.account,commitOid:id};
 return {server,first,book,candidate,row,tree,envelope:original,id,approved:async(deviceId:string)=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)})};
}
for(const [name,change]of [['fingerprint',(c:any)=>{c.meta.payload.fingerprint='not-h64';}],['derived-id',(c:any)=>{c.meta.payload.fingerprint='f'.repeat(64);}]] as const)test('P2 authenticated invalid book '+name+' cannot advance a fresh index',async()=>{
 const f=await signedBookFixture(change),db=new SqlFixture();try{const store=db.store();await store.initialize();const before=await store.readState();expect(await verifyCommit(crypto,b64(publicBytes),f.envelope,f.id,scope)).toEqual(f.envelope.body);const reader=new WatchCloudIndex(store,f.first.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},f.approved,async()=>{},()=>100);await expect(reader.pull(f.server.window())).rejects.toThrow('book_sync_invalid');expect(await store.readState()).toEqual(before);expect(db.raw.query('SELECT 1 FROM syncv2_cloud_rows').all()).toHaveLength(0);expect(await store.cloudRowCount(f.tree.oid)).toBe(0);}finally{f.first.db.close();db.close();}
});

test('P2 stronger business audit invalidates old checkpoint and does not publish invalid cached rows',async()=>{
 const f=await signedBookFixture(c=>{c.meta.payload.fingerprint='f'.repeat(64);}),db=new SqlFixture();try{
  const store=db.store();await store.initialize();let state=await store.stageHeaders([{oid:f.id,...f.envelope}],await store.readState());state=await store.stageCloudRows(f.tree.oid,[{row:f.row,meta:f.candidate.meta,state:f.candidate.state,placeholder:'source-pending',placeholderText:'正文尚未就绪'}],state);
  const next=observeAccount(state,{oid:f.id,revision:'1',generation:'0'});next.cloud={pins:{accountOid:f.id,authors:{['a'.repeat(32)]:{sequence:'1',oid:f.id,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}},seenOids:[]},current:{commitOid:f.id,treeRoot:f.tree.oid,rowCount:1},cursor:f.server.serverRevision,deviceSequence:'1',pendingPublish:null,auditBinding:digest({scope,keyVersion:1,features:[],schema:'v2-rc6c'})};await store.controlUpdate(state,next);
  const baseline=await store.readState(),calls=f.server.calls['/objects/batch-get']??0,reader=new WatchCloudIndex(store,f.first.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},f.approved,async()=>{},()=>100);await expect(reader.pull(f.server.window())).rejects.toThrow('book_sync_invalid');expect(f.server.calls['/objects/batch-get']).toBeGreaterThan(calls);expect(await store.readState()).toEqual(baseline);
  await store.beginScan(binding);await store.scanPage({page:async()=>({rows:[],after:'done',done:true}),changed:async()=>[]});const publisher=new WatchIndexPublisher(store,f.first.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>100);await expect(publisher.prepare('a'.repeat(32),'key',{commitOid:f.id,revision:'1'},'d'.repeat(32))).rejects.toThrow('book_sync_invalid');expect((await store.readState()).cloud.pendingPublish).toBe(null);expect(f.server.calls['/account/publish']).toBe(1);
 }finally{f.first.db.close();db.close();}
});

test('P2 pre-upgrade encrypted candidates cannot bypass book identity validation at publication',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server);try{const old=await f.store.candidatePage(),candidate=structuredClone(old[0].candidate),book=structuredClone(vector('book-merge').cases[0].expected),entity=entityKey(idKey,scope.repoId,'book',book.bookId),invalid=candidates('book',book.bookId,entity,book,50);invalid.meta.payload.fingerprint='f'.repeat(64);
  const aad=canonical({domain:'wrss.sync.v2/local-projection',version:2,scope,libraryId,purpose:'candidate',id:entity});await f.db.execute('DELETE FROM syncv2_candidates');await f.db.execute('INSERT INTO syncv2_candidates VALUES(?,?,?,?,?,?,?)',[canonical(scope),entity,await cipher.seal(aad,invalid),invalid.metaBytes,invalid.stateBytes,50,'1']);
  const before=await f.store.candidatePage(),state=await f.store.readState();await expect(f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'e'.repeat(32))).rejects.toThrow('book_sync_invalid');expect(await f.store.candidatePage()).toEqual(before);expect(await f.store.readState()).toEqual(state);expect(server.calls['/account/publish']??0).toBe(0);
 }finally{f.db.close();}
});

test('P2 R05 negative sort survives projection sealed publication authenticated read and cached republish',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server),db=new SqlFixture();try{
  const value={bookId:'a'.repeat(64),chapterIndex:1,isRead:false,readingProgress:.125,readingPositionBytes:0,readingPositionContentHash:'',readingPositionChangedAt:0,sourceDeviceId:'',favoriteSaved:true,favoriteChangedAt:1,favoriteSortOrder:-1,watchLaterSaved:false,watchLaterChangedAt:2,watchLaterSortOrder:-Number.MAX_SAFE_INTEGER},original=structuredClone(value);
  await f.store.beginScan({...binding,schema:'r05-i53'});await f.store.scanPage({page:async()=>({rows:[{kind:'book-reading',logicalId:value.bookId+':1',value}],after:'done',done:true}),changed:async()=>[]});await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await f.publisher.flush();
  const store=db.store();await store.initialize();const reader=new WatchCloudIndex(store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);expect((await reader.pull(server.window())).bodyReads).toBe(0);const current=await store.readState(),rows=await store.cloudRows(current.cloud.current.treeRoot),reading=rows.find(r=>r.meta.kind==='book-reading');expect(reading.state.payload.favoriteSortOrder).toBe(-1);expect(reading.state.payload.watchLaterSortOrder).toBe(-Number.MAX_SAFE_INTEGER);expect(fromWire('book-reading',reading.meta.payload,reading.state.payload)).toEqual(original);
  await store.beginScan(binding);await store.scanPage({page:async()=>({rows:[],after:'done',done:true}),changed:async()=>[]});const cached=new WatchIndexPublisher(store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>100);await cached.prepare('a'.repeat(32),'key',{commitOid:server.account.commitOid,revision:'1'},'d'.repeat(32));await cached.flush();expect(server.events).toBe(2);const latest=parseCanonicalJson(server.objects.get(server.account.commitOid)!),latestRows=await readTree(scope,latest.body.treeRoot,async id=>server.objects.get(id)!);expect(latestRows.find(r=>r.entityKey===reading.row.entityKey).stateOid).toBe(reading.row.stateOid);expect(value).toEqual(original);
 }finally{f.db.close();db.close();}
});

test('P3 C10 P2 double CAS publishes recipe IndexRow without availability',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server),receiverDb=new SqlFixture();
 try{
  const manifest={bodyRevision:'f'.repeat(32),promiseId:null,recipeOid:'recipe:sha256:'+'e'.repeat(64),opaqueContentId:'d'.repeat(64),contentBytes:100000};
  const publisher=new WatchIndexPublisher(f.store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>100,async()=>manifest);
  await publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));await publisher.flush();
  const store=receiverDb.store();await store.initialize();const reader=new WatchCloudIndex(store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},async deviceId=>({deviceId,keyId:'b'.repeat(32),publicKey:b64(publicBytes)}),async()=>{},()=>100);
  await reader.pull(server.window());const row=(await store.cloudRows((await store.readState()).cloud.current.treeRoot))[0].row;
  for(const key of ['bodyRevision','promiseId','recipeOid','opaqueContentId','contentBytes'] as const)expect(row[key]).toBe(manifest[key]);
  expect(server.events).toBe(1);expect(server.calls['/account/publish']).toBe(1);expect(server.calls['/availability/check']??0).toBe(0);
 }finally{f.db.close();receiverDb.close();}
});

for(const checkpointLoss of [false,true])test('P3AR R04 P2 control helper consumes replay budget before PUT '+(checkpointLoss?'with lost checkpoint reply':'with lost ACK'),async()=>{
 const server=new SyntheticIndexBackend(),db=new SqlFixture(),store=db.store(),send=server.request.bind(server);let pause=true,repair=false;
 await store.initialize();await store.beginScan(binding);await store.scanPage({page:async()=>({rows:[{kind:'note',logicalId:'repair-note',value:{...noteValue('repair-note'),markdown:'x'.repeat(180000)},addedAtMillis:50}],after:'done',done:true}),changed:async()=>[]});
 server.request=async r=>{const path=decodeURIComponent(new URL(r.url).pathname);const out=await send(r);if(pause&&path.includes('/objects/state:')&&path.endsWith('/parts/65536')){pause=false;db.afterCommit=true;}if(repair&&path.includes('/objects/state:')&&path.endsWith('/parts/65536'))throw Error('lost_control_repair_ack');return out;};
 const http=new SyncV2Http(server,'http://localhost:3000',scope,async()=>({accessToken:'synthetic',legacyDeviceId:'approved-old',userId:'00000000-0000-0000-0000-000000000001',scope}),true,serverPin()),make=()=>new WatchIndexPublisher(store,http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>100);
 try{await make().prepare('a'.repeat(32),'synthetic-key',{commitOid:null,revision:'0'},'d'.repeat(32));await expect(make().flush()).rejects.toThrow('injected_after_commit');db.afterCommit=false;const id=[...server.partials.keys()].find(id=>id.startsWith('state:'))!,original=server.partials.get(id)!.slice(),before=server.calls['/objects/'+id+'/parts/65536']!;repair=true;
  server.partials.set(id,original.slice(0,65536));db.afterCommit=checkpointLoss;await expect(make().flush()).rejects.toThrow(checkpointLoss?'injected_after_commit':'lost_control_repair_ack');db.afterCommit=false;server.partials.set(id,original.slice(0,65536));await expect(make().flush()).rejects.toThrow('offset_conflict');expect(server.calls['/objects/'+id+'/parts/65536']!-before).toBe(checkpointLoss?0:1);expect((await store.uploadReceipt('d'.repeat(32),id)).durableOffset).toBe(131072);expect(server.events).toBe(0);
 }finally{db.close();}
});
test('C29 relay result poll leaves unknown journals intact and accepts cloud success without new writes',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server);
 try{await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},'c'.repeat(32));const before=canonical(await f.store.readState());
  expect(await f.publisher.reconcileRelayResult()).toBeNull();expect(canonical(await f.store.readState())).toBe(before);expect(server.calls['/objects/reserve']??0).toBe(0);expect(server.calls['/account/publish']??0).toBe(0);
  server.losePublish=true;await expect(f.publisher.flush()).rejects.toThrow('synthetic_response_lost');const calls={...server.calls},result=await f.publisher.reconcileRelayResult();expect(result.account.commitOid).toBe(server.account.commitOid);expect(server.calls['/account/publish']).toBe(calls['/account/publish']);expect(server.calls['/objects/reserve']).toBe(calls['/objects/reserve']);expect((await f.store.readState()).cloud.pendingPublish).toBeNull();
 }finally{f.db.close();}
});

test('P2 expired unknown publication can retire after a local save during refresh',async()=>{
 const server=new SyntheticIndexBackend(),f=await publishingFixture(server);
 try{
  await initializeMemoSchema(f.db);
  await f.store.initialize();
  await f.store.beginScan({...binding,schema:binding.schema+'-memo'});
  await f.store.scanPage({page:async()=>({rows:[],after:'done',done:true}),changed:async()=>[]});
  const requestId='c'.repeat(32);
  await f.publisher.prepare('a'.repeat(32),'key',{commitOid:null,revision:'0'},requestId);
  const before=await f.store.readState(),candidates=await f.store.candidatePage();
  const resumed=new WatchIndexPublisher(f.store,f.http,crypto,{id:idKey,content:Buffer.alloc(32,0x22),version:1},()=>400101);
  await expect(resumed.flush()).rejects.toThrow('publication_expired');
  await resumed.retryExpired(async()=>{
   await f.db.execute("INSERT INTO memo_notes VALUES('new-note',NULL,'saved','text','text','hash','hash','',0,1,2,'watch',0,0)");
  });
  const after=await f.store.readState();
  expect(after.localChangeRevision).toBe(nextD64(before.localChangeRevision));
  expect(after.hasUnsentEdits).toBe(true);
  expect(after.cloud.pendingPublish).toBe(null);
  expect(after.cloud.deviceSequence).toBe(before.cloud.deviceSequence);
  expect(after.editBase).toEqual(before.editBase);
  expect(await f.store.candidatePage()).toEqual(candidates);
  expect(await f.db.query("SELECT title FROM memo_notes WHERE note_id='new-note'")).toEqual([{title:'saved'}]);
 }finally{f.db.close();}
});
