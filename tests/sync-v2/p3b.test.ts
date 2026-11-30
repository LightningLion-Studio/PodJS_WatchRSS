import {test,expect} from 'bun:test';
import {readFileSync,writeFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {planEviction,SEVEN_DAYS} from '../../src/sync-v2/eviction';
import {WatchSpaceStore} from '../../src/sync-v2/space-store';
import {recoveryDelta} from '../../src/sync-v2/recovery';
import {nativeArticleSource,readNativeArticle} from '../../src/sync-v2/native-article-archive';
import {watchSpaceV2} from '../../src/sync-v2/space-runtime';
import {LEGACY_BODY_SCHEMA,WatchLegacyBody} from '../../src/sync-v2/legacy-body';
import {canonical,digest} from '../../src/sync-v2/protocol';
import {vector,cipher,PRODUCT_LIMITS} from './fixture';
import {fixture,body,item,id,now,binding,note,sha} from './p3b-fixture';

test('N07 a replaced native article remains recoverable without a transport recipe',async()=>{
 const f=await fixture();
 try{
  const original={contentHtml:'<main>'+('original local 正文\n').repeat(6000)+'</main>',contentText:'Original article'};
  const source=nativeArticleSource(original,async()=>original);
  const local={kind:'article' as const,value:{articleId:'rss',url:'https://synthetic.invalid/rss',title:'Local'},bodyRefs:[]};
  f.recovery.ports.source=async(refs,changes,archived)=>{
   expect(refs).toEqual([]);expect(changes.map(change=>change.id)).toEqual([id]);expect(archived).toEqual(new Set([id]));return [];
  };
  const copy=(await f.choice({[id]:local},{[id]:{...local,value:{...local.value,title:'Cloud'}}},{nativeBodies:new Map([[id,source]])}))!;
  expect((await f.projection.readState()).activeGeneration).toBe('cloud');
  const blocks=await f.db.query("SELECT body,live FROM syncv2_legacy_body WHERE scope=?",[binding+'#native-recovery']);
  expect(blocks.length).toBeGreaterThan(1);
  expect(blocks.every(block=>block.live===1&&!String(block.body).includes('original local'))).toBe(true);
  await f.recovery.restoreAsEdits(copy.copyId,async(delta,archive,articles)=>{
   expect(archive).toBeUndefined();expect(delta.changes).toHaveLength(1);
   expect(await readNativeArticle(articles!.get(id)!)).toEqual(original);
   return [];
  });
  expect((await f.recovery.purgeRecovery(now+SEVEN_DAYS)).purged).toBe(1);
  expect(await f.db.query('SELECT owner FROM syncv2_legacy_body WHERE scope=?',[binding+'#native-recovery'])).toEqual([]);
 }finally{f.close();}
});

test('N07 preserves and restores native book bytes with the discarded book state',async()=>{
 const f=await fixture();
 try{
  const value=vector('book-merge').cases[0].expected;
  const local={kind:'book' as const,value,bodyRefs:[]};
  const data=new Uint8Array(70002).fill(87),sha256=sha(data);
  const source={size:data.length,sha256,open:async()=>({size:data.length,sha256,read:async(at:number,length:number)=>data.slice(at,at+length)})};
  f.recovery.ports.source=async(refs,changes,archived)=>{
   expect(refs).toEqual([]);expect(changes.map(change=>change.id)).toEqual([id]);expect(archived).toEqual(new Set([id]));return [];
  };
  const copy=(await f.choice({[id]:local},{},{nativeBodies:new Map([[id,source]])}))!;
  expect((await f.recovery.read(copy)).bookBodies?.[id]).toMatchObject({size:data.length,sha256});
  await f.recovery.restoreAsEdits(copy.copyId,async(delta,archive,books)=>{
   expect(archive).toBeUndefined();
   const restored=new Uint8Array(data.length);
   await books!.get(id)!.read(async(part,at)=>{restored.set(part,at);});
   expect(restored).toEqual(data);
   return [];
  });
  expect((await f.recovery.purgeRecovery(now+SEVEN_DAYS)).purged).toBe(1);
  expect(await f.db.query('SELECT owner FROM syncv2_legacy_body WHERE scope=?',[binding+'#native-recovery'])).toEqual([]);
 }finally{f.close();}
});

test('N07 activates 1691 native originals inside the Android transaction bounds',async()=>{
 const f=await fixture();
 try{
  const original={contentHtml:null,contentText:'synthetic original'};
  const source=nativeArticleSource(original,async()=>original);
  const keys=Array.from({length:1691},(_,i)=>i.toString(16).padStart(64,'0'));
  const local=Object.fromEntries(keys.map((key,i)=>[key,{kind:'article',value:{articleId:'rss-'+i,url:'https://synthetic.invalid/'+i,title:'Local'},bodyRefs:[]}]));
  const transaction=f.db.transaction.bind(f.db);
  f.db.limits=PRODUCT_LIMITS;
  f.recovery.ports.cipher={...f.recovery.ports.cipher,blocks:cipher.blocks};
  f.db.transaction=async statements=>{
   if(statements.length>2048)throw Error('Transaction too large');
   return transaction(statements);
  };
  const copy=await f.choice(local,{},{nativeBodies:new Map(keys.map(key=>[key,source]))});
  expect(await f.db.query('SELECT COUNT(DISTINCT owner) AS n FROM syncv2_legacy_body WHERE scope=? AND live=1',[binding+'#native-recovery']))
   .toEqual([{n:keys.length}]);
  expect(Object.keys((await f.recovery.read(copy!)).articleBodies??{})).toHaveLength(keys.length);
  expect((await f.projection.readStableState()).pendingChoice).toBeNull();
 }finally{f.close();}
},180_000);

test('N07 cannot substitute another owner or an extra block during activation',async()=>{
 const f=await fixture();
 try{
  const scope=binding+'#native-recovery',owner='1'.repeat(64),missing='2'.repeat(64),bytes=new Uint8Array();
  const archive=new WatchLegacyBody(f.db,cipher,scope);
  const ref={owner,size:bytes.length,sha256:sha(bytes)};
  await f.db.transaction([{sql:LEGACY_BODY_SCHEMA}]);
  await archive.stage(ref,{...ref,read:async()=>bytes},()=>{});
  await f.db.execute('INSERT INTO syncv2_legacy_body SELECT scope,owner,1,body,live FROM syncv2_legacy_body WHERE scope=?',[scope]);

  await expect(f.db.transaction(archive.activation([ref,{...ref,owner:missing}]))).rejects.toThrow('CHECK constraint failed');
  expect(await f.db.query('SELECT COUNT(*) AS n FROM syncv2_legacy_body WHERE scope=? AND live=1',[scope])).toEqual([{n:0}]);
 }finally{f.close();}
});

test('N07 a native article change before archive staging leaves the cloud choice pending',async()=>{
 const f=await fixture();
 try{
  const source=nativeArticleSource({contentHtml:null,contentText:'old'},async()=>({contentHtml:null,contentText:'new'}));
  const local={kind:'article',value:{articleId:'rss',url:'https://synthetic.invalid/rss',title:'Local'},bodyRefs:[]};
  await expect(f.choice({[id]:local},{},{nativeBodies:new Map([[id,source]])})).rejects.toThrow('body_revision_changed');
  const state=await f.projection.readState();
  expect(state.hasUnsentEdits).toBe(true);expect(state.pendingChoice).not.toBeNull();expect(state.recoveryCopies??[]).toEqual([]);
  expect(await f.db.query('SELECT owner FROM syncv2_legacy_body WHERE scope=?',[binding+'#native-recovery'])).toEqual([]);
 }finally{f.close();}
});

test('N07 yields during a large recovery diff before committing business changes',async()=>{
 const f=await fixture();
 try{
  const local=Object.fromEntries(Array.from({length:65},(_,n)=>[n.toString(16).padStart(64,'0'),note()]));
  let turns=0;
  f.recovery.ports.yieldControl=async()=>{
   const s=await f.projection.readStableState();
   expect(s.pendingChoice).not.toBeNull();expect(s.recoveryCopies??[]).toEqual([]);
   if(++turns===2)throw Error('cloud_sync_suspended');
  };
  await expect(f.choice(local,{})).rejects.toThrow('cloud_sync_suspended');
  expect(turns).toBe(2);
  expect((await f.projection.readStableState()).hasUnsentEdits).toBe(true);
  delete f.recovery.ports.yieldControl;
  const copy=(await f.choice(local,{}))!;
  expect((await f.recovery.read(copy)).changes).toHaveLength(65);
 }finally{f.close();}
});
for(const [i,v] of vector('eviction').cases.entries())test('P3B fixed eviction vector '+i,()=>{const evicted=planEviction(v.items,v.now,v.needed),freedBytes=v.items.filter((i:any)=>evicted.includes(i.entityKey)).reduce((n:number,i:any)=>n+i.localBytes,0);expect({evicted,freedBytes,placeholderKeys:evicted,promptUser:freedBytes<v.needed}).toEqual(v.expected);});
test('P3B factory is inert by default',async()=>expect(await watchSpaceV2({host:async()=>{throw Error('unexpected');}} as any)).toBeNull());
test('P3B auto_evict defaults off and survives reopen',async()=>{const f=await fixture();try{await f.add();expect(await f.space.runWindow(1)).toEqual({status:'disabled',freed:0,scanned:0});expect(f.requests).toBe(0);expect(await new WatchSpaceStore(f.db,cipher,f.cache.files,binding).enabled()).toBe(false);}finally{f.close();}});
for(const [name,patch] of Object.entries({memo:{kind:'memo'},'memo-image':{kind:'import',parentKind:'memo'},'note-image':{kind:'import',parentKind:'note'},'unknown-rss':{addedAtSource:'unknown'},'recent-rss':{addedAtMillis:now-SEVEN_DAYS},'opened-boundary':{lastOpenedAtMillis:now-SEVEN_DAYS},'opened-now':{openedNow:true},dirty:{dirty:true}}))test('P3B protects '+name,async()=>{const f=await fixture();try{await f.add({...body(),item:{...item(),...patch} as any});await f.cache.setAutoEvict(true);expect((await f.space.runWindow(1)).freed).toBe(0);expect((await f.cache.open((await f.cache.journal.row(id))!)).status).toBe('ready');expect(f.requests).toBe(0);}finally{f.close();}});
for(const [name,mutation] of Object.entries({
 'old-version':(v:any)=>v.bodyRevision='a'.repeat(32),
 'old-recipe':(v:any)=>v.recipeOid='recipe:sha256:'+'a'.repeat(64),
 'expired-receipt':(v:any)=>{v.createdAtMillis=now-100;v.expiresAtMillis=now;},
 'partial-upload':(v:any)=>{v.status='source-pending';v.blobOidsHash=null;},
 'missing-blob':(v:any)=>v.blobOidsHash='0'.repeat(64),
 'wrong-scope':(v:any)=>v.scope={...v.scope,contentGeneration:'9'},
 'invalid-lifetime':(v:any)=>{v.createdAtMillis=now+100;v.expiresAtMillis=now+100;},
}))test('P3B rejects '+name+' independently',async()=>{const f=await fixture();try{await f.add();await f.cache.setAutoEvict(true);f.mutation=mutation;expect((await f.space.runWindow(1)).freed).toBe(0);expect((await f.cache.open((await f.cache.journal.row(id))!)).status).toBe('ready');}finally{f.close();}});
for(const name of ['offline-copy','peer-only','ten-minute-lease','historical-copy','staged-copy'])test('P3B '+name+' cannot authorize deletion',async()=>{const f=await fixture();try{await f.add({...body(),item:{...item(),remoteCopy:{kind:name,verified:true,complete:true}}});await f.cache.setAutoEvict(true);f.beforeProof=async()=>{throw Error(name);};expect((await f.space.runWindow(1)).freed).toBe(0);expect((await f.cache.open((await f.cache.journal.row(id))!)).status).toBe('ready');}finally{f.close();}});
for(const name of ['open','edit','account-change','disable'])test('P3B concurrent '+name+' invalidates eviction',async()=>{const f=await fixture();try{const r=await f.add();await f.cache.setAutoEvict(true);f.beforeProof=async()=>{if(name==='open')await f.cache.touch(id,{openedNow:true});if(name==='edit')await f.cache.touch(id,{dirty:true,bodyRevision:'a'.repeat(32)});if(name==='disable')await f.cache.setAutoEvict(false);if(name==='account-change'){const state=await f.projection.readState();await f.projection.controlUpdate(state,{...state,account:{...state.account!,oid:'commit:sha256:'+'9'.repeat(64)}});}};expect((await f.space.runWindow(1)).freed).toBe(0);expect(statSync(f.host.path(r.path)).size).toBe(128);}finally{f.close();}});
test('P3B old local account proof cannot authorize current cleanup',async()=>{const f=await fixture();try{await f.add();await f.cache.setAutoEvict(true);f.proof.accountOid='commit:sha256:'+'0'.repeat(64);expect((await f.space.runWindow(1)).freed).toBe(0);expect(f.requests).toBe(0);}finally{f.close();}});
test('P3B fixed ordering is old RSS then unopened import then least recently opened import',async()=>{const f=await fixture();try{const order:string[]=[];for(const [index,kind,opened,added] of [[1,'import',null,2],[2,'import',0,1],[3,'rss',null,3],[4,'rss',null,1]] as const){const key=String(index).repeat(64);await f.add({...body(key),item:{...item(key),kind,lastOpenedAtMillis:opened,addedAtMillis:added}});}await f.cache.setAutoEvict(true);const seal=f.cache.seal.bind(f.cache);f.cache.seal=async(key,value)=>{if(value.status==='placeholder')order.push(key);return seal(key,value);};expect((await f.space.runWindow(512)).status).toBe('sufficient');expect(order).toEqual(['4','3','1','2'].map(v=>v.repeat(64)));}finally{f.close();}});
test('P3B shared resources are retained until their last owner detaches',async()=>{const f=await fixture();try{const r=await f.add();const second='d'.repeat(64);await f.cache.add({...body(second),item:{...item(second),kind:'memo'}},[r.resourceId]);await f.cache.setAutoEvict(true);const result=await f.space.runWindow(1);expect(result.status).toBe('insufficient');expect(result.freed).toBe(0);expect(statSync(f.host.path(r.path)).size).toBe(128);expect(f.events).toEqual([{type:'space-insufficient',needed:1,freed:0}]);}finally{f.close();}});
test('P3B placeholder re-download retains metadata and rejects bad plaintext hash',async()=>{const f=await fixture();try{await f.add();await f.cache.setAutoEvict(true);await f.space.runWindow(1);const placeholder=await f.cache.open((await f.cache.journal.row(id))!);expect(placeholder.status).toBe('placeholder');const fresh={id:'a'.repeat(64),path:binding+'/'+'a'.repeat(64)+'.data',bytes:128};await f.cache.files.publish(fresh.path,new Uint8Array(128).fill(33));await expect(f.space.restore(id,async()=>({resources:[fresh],size:128,read:async()=>new Uint8Array(128)}))).rejects.toThrow('hash_mismatch');expect((await f.cache.open((await f.cache.journal.row(id))!)).status).toBe('placeholder');await f.space.restore(id,async()=>({resources:[fresh],size:128,read:async()=>new Uint8Array(128).fill(33)}));const restored=await f.cache.open((await f.cache.journal.row(id))!);expect(restored.metadata).toEqual(placeholder.metadata);expect(restored.item).toEqual(placeholder.item);expect(restored.status).toBe('ready');}finally{f.close();}});
for(const clock of [null,now-1])test('P3B clock '+clock+' pauses eviction',async()=>{const f=await fixture();try{await f.add();await f.cache.setAutoEvict(true);await f.cache.trustedTime(now);f.clock=clock;expect((await f.space.runWindow(1)).status).toBe('clock-unknown');expect(f.requests).toBe(0);}finally{f.close();}});
test('P3B unknown free space pauses eviction',async()=>{const f=await fixture();try{await f.cache.setAutoEvict(true);f.capacity=null;expect((await f.space.runWindow(1)).status).toBe('space-unknown');}finally{f.close();}});
for(const failure of ['before-placeholder','during-placeholder','after-body-delete'])test('P3B crash '+failure+' reopens consistently',async()=>{const f=await fixture();try{const r=await f.add();await f.cache.setAutoEvict(true);if(failure==='before-placeholder')f.cache.seal=async()=>{throw Error('crash');};if(failure==='during-placeholder'){const transaction=f.db.transaction.bind(f.db);f.db.transaction=async statements=>{if(!statements.some(s=>s.sql.startsWith('UPDATE podjs_resource_rows')))return transaction(statements);f.db.crashAt=7;try{return await transaction(statements);}finally{f.db.crashAt=null;}};}if(failure==='after-body-delete')f.host.discardHook=()=>{throw Error('crash');};await expect(f.space.runWindow(1)).rejects.toThrow();f.host.discardHook=undefined;const reopened=new WatchSpaceStore(f.db,cipher,f.cache.files,binding),saved=await reopened.open((await reopened.journal.row(id))!);if(saved.status==='ready')expect(statSync(f.host.path(r.path)).size).toBe(128);else {expect(saved.proof).toBeDefined();await reopened.collect();expect(statSync(f.host.path(r.path)).size).toBe(0);}}finally{f.close();}});
test('P3B scan uses bounded metadata pages and zero body bytes',async()=>{const f=await fixture();try{for(let n=0;n<96;n++){const key=n.toString(16).padStart(64,'0');await f.cache.add({...body(key),item:{...item(key),dirty:true}},[]);}await f.cache.setAutoEvict(true);const before=f.host.readBytes,calls=f.db.calls;expect((await f.space.runWindow(1,10000)).scanned).toBe(96);expect(f.host.readBytes-before).toBe(0);expect(f.db.maxRows).toBeLessThanOrEqual(32);expect(f.db.calls-calls).toBeLessThan(20);}finally{f.close();}});
test('N07 minimal differences exclude unchanged entities and unrelated captured rows',()=>{const local={[id]:note('same'),['a'.repeat(64)]:note('lost')},cloud={[id]:note('same'),['b'.repeat(64)]:note('cloud')};expect(recoveryDelta(local,cloud,{accountOid:null,generation:'0'},[id,'a'.repeat(64)]).changes).toEqual([{id:'a'.repeat(64),kind:'set',value:note('lost').value}]);expect(recoveryDelta({},cloud,{accountOid:null,generation:'0'},['b'.repeat(64)]).changes).toEqual([{id:'b'.repeat(64),kind:'remove'}]);});
test('N07 business schema rejects credentials in recovery values',()=>expect(()=>recoveryDelta({[id]:{...note(),value:{...note().value,accessToken:'forbidden'}}},{},{accountOid:null,generation:'0'})).toThrow());
test('N07 encrypted recovery and pin commit with active/edit acknowledgement',async()=>{const f=await fixture();try{const copy=await f.choice({[id]:note()},{});expect(copy).not.toBeNull();expect(canonical(copy)).not.toContain('markdown');const state=await f.projection.readState();expect(state.pendingChoice).toBeNull();expect(state.hasUnsentEdits).toBe(false);expect(state.activeGeneration).toBe('cloud');expect(state.recoveryPins).toEqual([{copyId:copy!.copyId,bodyRefs:[],expiresAtMillis:now+SEVEN_DAYS}]);expect((await f.recovery.read(copy!)).changes).toEqual([{id,kind:'set',value:note().value}]);expect(state.keepDiscardedLocalChanges7Days).toBe(true);}finally{f.close();}});
test('N07 stable copy IDs survive first expiry, append, restart and later expiry',async()=>{const f=await fixture();try{const a=await f.choice({[id]:note('a')},{});f.clock=now+100;const b=await f.choice({[id]:note('b')},{});f.clock=now+SEVEN_DAYS;expect((await f.recovery.purgeRecovery(now+SEVEN_DAYS)).purged).toBe(1);const c=await f.choice({[id]:note('c')},{});expect(new Set([a!.copyId,b!.copyId,c!.copyId]).size).toBe(3);const state=JSON.parse(canonical(await f.projection.readState()));expect(state.recoveryCopies.map((r:any)=>r.copyId)).toEqual([b!.copyId,c!.copyId]);expect((await f.recovery.read(c!)).changes[0].kind).toBe('set');expect((await f.recovery.purgeRecovery(now+SEVEN_DAYS+100)).purged).toBe(1);expect((await f.projection.readState()).recoveryPins!.map(p=>p.copyId)).toEqual([c!.copyId]);expect((await f.recovery.purgeRecovery(now+SEVEN_DAYS*2)).purged).toBe(1);expect((await f.projection.readState()).recoveryPins).toEqual([]);}finally{f.close();}});
for(const name of ['quota','encryption','closure','io','cas'])test('N07 '+name+' failure preserves edits and pendingChoice',async()=>{const f=await fixture();try{const before=await f.pending();if(name==='quota')f.recovery.ports.reserve=async()=>{throw Error('storage_pressure');};if(name==='encryption')f.recovery.ports.cipher={...f.recovery.ports.cipher,seal:async()=>{throw Error('encrypt_failed');}};if(name==='closure')f.recovery.ports.source=async()=>[{oid:'blob:sha256:'+'a'.repeat(64),size:1,read:async()=>new Uint8Array(1)}];if(name==='io')f.projection.controlUpdate=async()=>{throw Error('disk_full');};if(name==='cas'){const seal=f.recovery.ports.cipher.seal;f.recovery.ports.cipher={...f.recovery.ports.cipher,seal:async(...a)=>{const result=await seal(...a);await f.cache.touch(id,{dirty:true}).catch(async()=>{const s=await f.projection.readState();await f.projection.controlUpdate(s,{...s,localChangeRevision:'9'});});return result;}};}const capture=(await import('../../src/sync-v2/state')).captureChoice(before,before.account!);await expect(f.recovery.applyCloud({capture,local:{[id]:note()},cloud:{},explicitCloudChoice:true,next:{...before,pendingChoice:null,hasUnsentEdits:false,activeGeneration:'cloud'},statements:[]})).rejects.toThrow();const after=await f.projection.readState();expect(after.pendingChoice).toEqual(before.pendingChoice);expect(after.hasUnsentEdits).toBe(true);expect(after.activeGeneration).toBe(before.activeGeneration);expect(after.recoveryCopies??[]).toEqual([]);}finally{f.close();}});
test('N07 disabling affects future choices and retains prior promises',async()=>{const f=await fixture();try{const copy=await f.choice({[id]:note()},{});await f.recovery.setKeep(false);expect(await f.choice({[id]:note('new')},{})).toBeNull();expect((await f.projection.readState()).recoveryCopies!.map(c=>c.copyId)).toEqual([copy!.copyId]);}finally{f.close();}});
test('N07 tampered copyId cannot decrypt another copy',async()=>{const f=await fixture();try{const copy=(await f.choice({[id]:note()},{}))!;await expect(f.recovery.read({...copy,copyId:'a'.repeat(32)})).rejects.toThrow();await expect(f.recovery.read({...copy,copyId:'a'.repeat(32),header:{...copy.header,copyId:'a'.repeat(32)}})).rejects.toThrow();}finally{f.close();}});
test('N07 clock rollback and unknown time retain ciphertext and pins',async()=>{const f=await fixture();try{await f.choice({[id]:note()},{});await f.recovery.purgeRecovery(now+1);for(const time of [null,now]){expect((await f.recovery.purgeRecovery(time)).purged).toBe(0);expect((await f.projection.readState()).recoveryCopies!.length).toBe(1);}}finally{f.close();}});
test('N07 expiry CAS failure keeps ciphertext and pins together',async()=>{const f=await fixture();try{await f.choice({[id]:note()},{});const transaction=f.db.transaction.bind(f.db);f.db.transaction=async statements=>{if(!statements.some(s=>s.sql.startsWith('DELETE FROM podjs_resource_rows')))return transaction(statements);f.db.crashAt=7;try{return await transaction(statements);}finally{f.db.crashAt=null;}};await expect(f.recovery.purgeRecovery(now+SEVEN_DAYS)).rejects.toThrow();const state=await f.projection.readState();expect(state.recoveryCopies!.length).toBe(1);expect(state.recoveryPins!.length).toBe(1);}finally{f.close();}});

for(const mode of ['before-placeholder','during-placeholder','after-body-delete'])test('P3B real SIGKILL '+mode+' opens a complete SQLite state',async()=>{
 const f=await fixture();let reopened:any;try{const r=await f.add();await f.cache.setAutoEvict(true);f.db.close();const result=Bun.spawnSync([process.execPath,'run',join(import.meta.dir,'p3b-crash-child.ts'),f.root,mode],{stdout:'pipe',stderr:'pipe'});expect(result.signalCode).toBe('SIGKILL');const {SqlFixture}=await import('./fixture');reopened=new SqlFixture(join(f.root,'state.sqlite'));const cache=new WatchSpaceStore(reopened,cipher,f.cache.files,binding),saved=await cache.open((await cache.journal.row(id))!);if(mode==='after-body-delete'){expect(saved.status).toBe('placeholder');expect(saved.proof).toBeDefined();expect((await cache.collect()).freed).toBe(0);}else {expect(saved.status).toBe('ready');expect(statSync(f.host.path(r.path)).size).toBe(128);}}finally{reopened?.close();f.close();}
});
test('N07 necessary body closure is encrypted, pinned, readable and released at expiry',async()=>{
 const f=await fixture();try{const plain=new Uint8Array(131075).fill(71),ref='blob:sha256:'+sha(plain);f.recovery.ports.source=async refs=>refs.map(oid=>({oid,size:plain.length,read:async(offset,length)=>plain.subarray(offset,offset+length)}));const copy=(await f.choice({[id]:{...note(),bodyRefs:[ref]}},{}))!,state=await f.projection.readState();expect(state.recoveryPins![0].bodyRefs).toEqual([ref]);const files=await f.cache.journal.resourcePage('recovery:'+copy.copyId);expect(files.length).toBe(3);for(const file of files)expect(readFileSync(f.host.path(file.path)).includes(Buffer.alloc(100,71))).toBe(false);expect(Buffer.concat(await f.recovery.readBody(copy,ref) as any)).toEqual(Buffer.from(plain));expect((await f.cache.collect()).files).toBe(0);expect((await f.recovery.purgeRecovery(now+SEVEN_DAYS)).purged).toBe(1);for(const file of files)expect(statSync(f.host.path(file.path)).size).toBe(0);}finally{f.close();}
});
test('N07 body hash failure cannot acknowledge local edits',async()=>{const f=await fixture();try{const ref='blob:sha256:'+'0'.repeat(64);f.recovery.ports.source=async()=>[{oid:ref,size:1,read:async()=>new Uint8Array([1])}];await expect(f.choice({[id]:{...note(),bodyRefs:[ref]}},{})).rejects.toThrow('hash_mismatch');const state=await f.projection.readState();expect(state.pendingChoice).not.toBeNull();expect(state.hasUnsentEdits).toBe(true);expect(state.recoveryCopies??[]).toEqual([]);}finally{f.close();}});
test('P3B real content receiver detaches atomically and re-downloads into a fresh cache generation',async()=>{
 const {ContentBackend,engine}=await import('./p3-fixture'),{mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),root=mkdtempSync(join(tmpdir(),'wrss-p3b-content-')),backend=new ContentBackend(),plain=new Uint8Array(262147).fill(31),_dirs=['send','recv'].map(dir=>require('node:fs').mkdirSync(join(root,dir))),send=engine(join(root,'send'),backend,plain),recv=engine(join(root,'recv'),backend,new Uint8Array()),key={entityKey:id,bodyRevision:'f'.repeat(32),kind:'file' as const,importedFile:true,addedAtMillis:1,sourceBinding:'immutable'};
 try{await send.store.init();await send.e.enqueue(key,'upload');await send.e.runWindow();const manifest=(await send.e.manifest(id,key.bodyRevision))!;await recv.store.init();const {sourceBinding,...input}=key;await recv.e.enqueue({...input,...manifest},'download');await recv.e.runWindow();const descriptor=await recv.e.derivedBody(id,key.bodyRevision),cache=new WatchSpaceStore(recv.db,cipher,recv.store.files,recv.store.prefix);await cache.init();const value={...body(),item:{...item(),kind:'import',localBytes:plain.length,recipeOid:manifest.recipeOid},plaintextSha256:sha(plain)};for(let at=0;at<descriptor.resources.length;at+=32)await cache.register(descriptor.resources.slice(at,at+32));await cache.add(value,descriptor.resources.map(r=>r.id));const row=(await cache.journal.row(id))!;await recv.db.transaction([...cache.journal.replace(row,await cache.seal(id,{...value,status:'placeholder'})),cache.journal.detach('body:'+id),...await recv.e.prepareEviction(id,key.bodyRevision)]);expect((await cache.collect()).freed).toBe(plain.length);await expect(recv.e.readRange(id,key.bodyRevision,0,1)).rejects.toThrow('content_not_ready');await expect(recv.e.enqueue({...input,...manifest,recipeOid:'recipe:sha256:'+'0'.repeat(64)},'download')).rejects.toThrow('body_revision_changed');await recv.e.enqueue({...input,...manifest},'download');await recv.e.runWindow();const restored=await recv.e.derivedBody(id,key.bodyRevision);expect(restored.resources.map(r=>r.path)).not.toEqual(descriptor.resources.map(r=>r.path));const space=new (await import('../../src/sync-v2/space')).WatchSpaceV2(cache,{} as any);await space.restore(id,async()=>({resources:restored.resources,size:plain.length,read:(at,length)=>recv.e.readRange(id,key.bodyRevision,at,length)}));expect((await cache.open((await cache.journal.row(id))!)).metadata).toEqual(value.metadata);expect(await recv.e.readRange(id,key.bodyRevision,262140,7)).toEqual(plain.subarray(262140));}finally{send.db.close();recv.db.close();rmSync(root,{recursive:true,force:true});}
});
test('N07 explicit restore creates pending edits without changing cloud or active state',async()=>{const f=await fixture();try{const copy=(await f.choice({[id]:note()},{}))!,before=await f.projection.readState();let changes:any;expect(await f.recovery.restoreAsEdits(copy.copyId,async delta=>{changes=delta.changes;return [{sql:'CREATE TABLE restored_test(id TEXT PRIMARY KEY,value TEXT)'},{sql:'INSERT INTO restored_test VALUES(?,?)',params:[id,canonical(delta.changes)]}];})).toBe(1);const after=await f.projection.readState();expect(after.account).toEqual(before.account);expect(after.activeGeneration).toBe(before.activeGeneration);expect(after.hasUnsentEdits).toBe(true);expect(after.localChangeRevision).not.toBe(before.localChangeRevision);expect(changes[0].value).toEqual(note().value);}finally{f.close();}});
test('P3B resumed deletion requires fresh current availability after placeholder commit',async()=>{const f=await fixture();try{const r=await f.add();await f.cache.setAutoEvict(true);let checks=0;f.beforeProof=async()=>{if(++checks>=2)throw Error('offline_after_commit');};expect((await f.space.runWindow(1)).freed).toBe(0);expect((await f.cache.open((await f.cache.journal.row(id))!)).status).toBe('placeholder');expect(statSync(f.host.path(r.path)).size).toBe(128);f.mutation=v=>{v.createdAtMillis=now-10;v.expiresAtMillis=now;};f.beforeProof=undefined;expect((await f.space.collect()).freed).toBe(0);expect(statSync(f.host.path(r.path)).size).toBe(128);f.mutation=undefined;expect((await f.space.collect()).freed).toBe(128);}finally{f.close();}});
for(const name of ['lease','custody'])test('P4 '+name+' endpoint requires its explicit write gate before HTTP',async()=>{const {SyncV2Http}=await import('../../src/sync-v2/http'),{scope}=await import('./fixture');let calls=0;const http=new SyncV2Http({request:async()=>{calls++;throw Error('unexpected');}},'http://127.0.0.1:18999',scope,async()=>{throw Error('unexpected');},false,undefined,name==='lease');await expect(http.json('POST','/availability/'+name,{})).rejects.toThrow('feature_disabled');expect(calls).toBe(0);});

test('P3B validates signed server expiry without assuming identical client/server millisecond clocks',async()=>{const f=await fixture();try{await f.add();await f.cache.setAutoEvict(true);f.mutation=v=>{v.createdAtMillis=now+300;v.expiresAtMillis=now+1000;};expect((await f.space.runWindow(1)).freed).toBe(128);}finally{f.close();}});
