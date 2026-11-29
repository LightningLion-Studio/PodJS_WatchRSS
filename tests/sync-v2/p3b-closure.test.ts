import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {engine,ContentBackend,keys} from './p3-fixture';
import {cipher,scope,binding,noteValue,vector} from './fixture';
import {entityKey,canonical,digest} from '../../src/sync-v2/protocol';
import {WatchBusinessClosure} from '../../src/sync-v2/business-closure';
import {contentBodyResolver} from '../../src/sync-v2/content-business';
import {candidates} from '../../src/sync-v2/business';
async function setup(mutate?:(records:any[])=>void,prepare=true){const root=mkdtempSync(join(tmpdir(),'p3b-closure-')),backend=new ContentBackend(),f=engine(root,backend,new Uint8Array(262147).fill(21)),projection=f.db.store();await f.store.init();await projection.initialize();const book=structuredClone(vector('book-merge').cases[0].expected),records:any[]=[{kind:'article',logicalId:'rss',value:{articleId:'rss',url:'https://synthetic.invalid/rss',title:'rss'}},{kind:'article',logicalId:'import',value:{articleId:'import',url:'https://synthetic.invalid/import',title:'import'}},{kind:'book',logicalId:book.bookId,value:book},...['current.png','base.png','conflict.png'].map(assetId=>({kind:'asset',logicalId:assetId,value:{assetId,mime:'image/png',originalFilename:assetId,updatedAt:1,sourceDeviceId:'watch',deleted:false,deletedAt:0}})),{kind:'note',logicalId:'note',value:{...noteValue('note'),markdown:'![a](assets/current.png)',baseMarkdown:'<img src="assets/base.png">',noteConflicts:{version:1,records:[{conflictId:'c',noteId:'note',baseMarkdown:'![c](assets/conflict.png)',localMarkdown:'',remoteMarkdown:'',remoteDeviceId:'watch',createdAt:1,resolvedAt:2}]}}}].map(r=>({...r,addedAtMillis:1,id:entityKey(keys.id,scope.repoId,r.kind,r.logicalId)}));mutate?.(records);await projection.beginScan(binding);await projection.scanPage({page:async()=>({rows:records,after:'done',done:true}),changed:async()=>[]});
 const resolver=contentBodyResolver(f.e,async entry=>({bodyRevision:digest(entry.entityKey).slice(0,32),sourceBinding:'source-'+entry.entityKey,importedFile:entry.candidate.meta.logicalId==='import'||entry.candidate.meta.kind==='book'}));
 if(prepare){
  for(const r of records)if(r.kind!=='note')await resolver({entityKey:r.id,candidate:candidates(r.kind,r.logicalId,r.id,r.value,1)},null);
  await f.e.runWindow();
 }
 const closures=new WatchBusinessClosure(projection,f.e);
 return {root,f,backend,projection,records,closures,close(){f.db.close();rmSync(root,{recursive:true,force:true});}};
}
for(const name of ['rss','import','book'])test('P3B product closure maps '+name+' through persisted P3A source binding',async()=>{const s=await setup();try{const r=s.records.find(r=>name==='book'?r.kind==='book':r.logicalId===name),value=await s.closures.recoveryValue(r.id),sources=await s.closures.source(value.bodyRefs,[{id:r.id,kind:'set',value:r.value}]);expect(sources.length).toBe(3);expect(sources.map(o=>o.oid)).toEqual(value.bodyRefs);for(const source of sources)expect((await source.read(0,Math.min(65536,source.size))).length).toBeGreaterThan(0);}finally{s.close();}});
test('P3B standalone deleted assets recover their deletion without requiring bytes',async()=>{
 const s=await setup(records=>{
  const asset=records.find(r=>r.logicalId==='current.png');
  asset.value={...asset.value,deleted:true,deletedAt:2,updatedAt:2};
  records.splice(0,records.length,asset);
 },false);
 try{
  const [asset]=s.records;
  expect(await s.f.e.businessBinding(asset.id)).toBeNull();
  const value=await s.closures.recoveryValue(asset.id);
  expect(value.value.deleted).toBe(true);
  expect(value.bodyRefs).toEqual([]);
  expect(await s.closures.source([],[{id:asset.id,kind:'set',value:value.value}])).toEqual([]);
 }finally{s.close();}
});
test('P3B native metadata-only articles recover without substituting a different original',async()=>{
 const s=await setup(records=>records.splice(1),false);
 try{
  const [article]=s.records;
  await expect(s.closures.recoveryValue(article.id)).rejects.toThrow('closure_incomplete');
  const calls:(string|null)[]=[];
  let originalRetainedOrAbsent=false;
  const native=new WatchBusinessClosure(s.projection,s.f.e,async(id,entity,selected)=>{
   expect(id).toBe(article.logicalId);
   expect(entity).toBe(article.id);
   calls.push(selected);
   return originalRetainedOrAbsent;
  });
  await expect(native.recoveryValue(article.id)).rejects.toThrow('closure_incomplete');
  originalRetainedOrAbsent=true;
  const value=await native.recoveryValue(article.id);
  expect(value.bodyRefs).toEqual([]);
  expect(await native.source([],[{id:article.id,kind:'set',value:value.value}])).toEqual([]);
  expect(calls).toEqual([null,null,null]);
 }finally{s.close();}
});
test('N07 verifies a choice recovery source without reopening the captured candidate',async()=>{
 const s=await setup(records=>records.splice(1),false);
 try{
  const [article]=s.records;
  const basis=await s.projection.readState(),candidate=await s.projection.readCandidate(article.id);
  const witness={basis,local:new Map([[article.id,{entityKey:article.id,candidate}]]),cloud:new Map()};
  const closures=new WatchBusinessClosure(s.projection,s.f.e,async()=>true);
  let reads=0;
  const readCandidate=s.projection.readCandidate.bind(s.projection);
  s.projection.readCandidate=async id=>{reads++;return readCandidate(id);};
  const change={id:article.id,kind:'set' as const,value:article.value};
  expect(await closures.source([],[change],undefined,witness)).toEqual([]);
  expect(reads).toBe(0);
  await s.projection.controlUpdate(basis,{...basis});
  await expect(closures.source([],[change],undefined,witness)).rejects.toThrow('choice_stale');
 }finally{s.close();}
});
test('N07 a native book without a transport binding supplies an exact byte source',async()=>{
 const s=await setup(records=>{
  const book=records.find(r=>r.kind==='book');
  records.splice(0,records.length,book);
 },false);
 try{
  const [book]=s.records,bytes=new Uint8Array([1,2,3]);
  const source={size:bytes.length,sha256:digest('native book'),open:async()=>({size:bytes.length,sha256:digest('native book'),read:async(at:number,length:number)=>bytes.slice(at,at+length)})};
  const closures=new WatchBusinessClosure(s.projection,s.f.e,undefined,async(value,entity,selected)=>{
   expect(value.bookId).toBe(book.logicalId);expect(entity).toBe(book.id);expect(selected).toBeNull();
   return source;
  });
  const value=await closures.recoveryValue(book.id),changes=[{id:book.id,kind:'set' as const,value:value.value}];
  expect(value.nativeBody).toBe(source);
  expect(value.bodyRefs).toEqual([]);
  await expect(closures.source([],changes)).rejects.toThrow('closure_incomplete');
  expect(await closures.source([],changes,new Set([book.id]))).toEqual([]);
 }finally{s.close();}
});
test('P3B product note closure preserves current/base/resolved-conflict image mappings',async()=>{const s=await setup();try{const r=s.records.find(r=>r.kind==='note'),v=await s.closures.recoveryValue(r.id),sources=await s.closures.source(v.bodyRefs,[{id:r.id,kind:'set',value:r.value}]);expect(sources.length).toBe(9);expect(v.bodyRefs.filter(r=>r.startsWith('recipe:')).length).toBe(3);await expect(s.closures.source(v.bodyRefs.slice(1),[{id:r.id,kind:'set',value:r.value}])).rejects.toThrow('closure_incomplete');}finally{s.close();}});
for(const name of ['missing-blob','corrupt-blob','missing-recipe','partial-blob','wrong-body-version','wrong-business-value','missing-image','missing-image-binding'])test('P3B product source rejects '+name,async()=>{const s=await setup();try{const record=s.records.find(r=>name.startsWith('missing-image')?r.kind==='note':r.logicalId==='rss'),v=await s.closures.recoveryValue(record.id),selected=name.startsWith('missing-image')?s.records.find(r=>r.logicalId==='base.png'):record,b=await s.f.e.businessBinding(selected.id),plan=(await s.f.store.get('body:'+digest([selected.id,b.bodyRevision])))!.value,path=s.f.store.path(name==='missing-recipe'?plan.recipeObject.cache:'prepared:'+digest([selected.id,b.bodyRevision])+':0');
 if(name==='missing-blob'||name==='missing-recipe'||name==='partial-blob')writeFileSync(s.f.host.path(path),new Uint8Array(name==='partial-blob'?8:0));if(name==='corrupt-blob'){const data=readFileSync(s.f.host.path(path));data[data.length-1]^=1;writeFileSync(s.f.host.path(path),data);}if(name==='wrong-body-version')await s.f.e.bindBusiness(selected.id,selected.kind,selected.logicalId,'0'.repeat(32),b.sourceBinding,b.bodyWitness);if(name==='missing-image')await s.f.db.execute('DELETE FROM syncv2_candidates WHERE entity_key=?',[selected.id]);if(name==='missing-image-binding')await s.f.db.execute('DELETE FROM sync2_content_projection WHERE id=?',['business:'+selected.id]);const value=name==='wrong-business-value'?{...record.value,title:'unrelated'}:record.value;
 await expect(s.closures.source(v.bodyRefs,[{id:record.id,kind:'set',value}])).rejects.toThrow();}finally{s.close();}});
test('P3B product source rejects extra unrelated object references',async()=>{const s=await setup();try{const r=s.records.find(r=>r.logicalId==='rss'),v=await s.closures.recoveryValue(r.id);await expect(s.closures.source([...v.bodyRefs,'blob:sha256:'+'0'.repeat(64)].sort(),[{id:r.id,kind:'set',value:r.value}])).rejects.toThrow('closure_incomplete');}finally{s.close();}});
test('N07 canonical recovery stores fractional reading progress as authenticated micros',async()=>{const {recoveryDelta}=await import('../../src/sync-v2/recovery'),id='e'.repeat(64),value={articleId:'rss',url:'https://synthetic.invalid/rss',title:'RSS',readingProgress:.375};const delta=recoveryDelta({[id]:{kind:'article',value,bodyRefs:[]}},{},{accountOid:null,generation:'0'});expect((delta.changes[0] as any).value.readingProgressMicros).toBe(375000);expect(canonical(delta)).not.toContain('0.375');});
test('N07 formal P3A closure supplies independently encrypted recovery files and stable pins',async()=>{const s=await setup();try{const {WatchSpaceStore}=await import('../../src/sync-v2/space-store'),{WatchRecovery}=await import('../../src/sync-v2/recovery'),{captureChoice}=await import('../../src/sync-v2/state'),{recoveryCipher}=await import('./p3b-fixture');const cache=new WatchSpaceStore(s.f.db,cipher,s.f.store.files,s.f.store.prefix);await cache.init();const state=await s.projection.readState();await s.projection.controlUpdate(state,{...state,account:{oid:'commit:sha256:'+'7'.repeat(64),revision:'1',generation:'0'},lastSeenAccountOid:'commit:sha256:'+'7'.repeat(64),lastSeenAccountRevision:'1',hasUnsentEdits:true,pendingChoice:{generation:'0',inboxKeys:[]}});const r=s.records.find(r=>r.kind==='note'),value=await s.closures.recoveryValue(r.id),pending=await s.projection.readState(),recovery=new WatchRecovery(s.projection,cache,{cipher:recoveryCipher,randomId:async()=> 'a'.repeat(32),trustedNow:()=>1000000000,source:(refs,changes)=>s.closures.source(refs,changes),reserve:async()=>async()=>{}});const copy=await recovery.applyCloud({capture:captureChoice(pending,pending.account!),local:{[r.id]:value},cloud:{},explicitCloudChoice:true,next:{...pending,pendingChoice:null,hasUnsentEdits:false,activeGeneration:'cloud'},statements:[]});expect(copy).not.toBeNull();expect((await s.projection.readState()).recoveryPins![0].bodyRefs).toEqual(value.bodyRefs);for(const ref of value.bodyRefs)expect((await recovery.readBody(copy!,ref)).reduce((n,p)=>n+p.length,0)).toBeGreaterThan(0);}finally{s.close();}});
test('P3B downloaded product closure checks durable frame totalBytes and reads no blob body during cleanup',async()=>{const s=await setup();let recv:any;try{mkdirSync(join(s.root,'receiver'));recv=engine(join(s.root,'receiver'),s.backend,new Uint8Array());
 // Use the same actual object transport and approved signing keys as the sender.
 await recv.store.init();const r=s.records.find(r=>r.logicalId==='rss'),b=await s.f.e.businessBinding(r.id),manifest=await s.f.e.manifest(r.id,b.bodyRevision);await recv.e.enqueue({entityKey:r.id,bodyRevision:b.bodyRevision,...manifest,kind:'rss',addedAtMillis:1},'download');expect((await recv.e.runWindow()).status).toBe('complete');const before=recv.host.readBytes,closure=await recv.e.authenticatedClosure(r.id,b.bodyRevision,manifest!.recipeOid,false),plan=(await recv.store.get('body:'+digest([r.id,b.bodyRevision])))!.value;expect(recv.host.readBytes-before).toBe(plan.recipeObject.total);expect(closure.objects.length).toBe(3);const key='download:'+closure.recipe.blocks[0].oid,path=recv.host.path(recv.store.path(key)),cp=JSON.parse(readFileSync(path+'.checkpoint','utf8')),inner=JSON.parse(cp.checkpoint);inner.totalBytes++;cp.checkpoint=canonical(inner);writeFileSync(path+'.checkpoint',JSON.stringify(cp));await expect(recv.e.authenticatedClosure(r.id,b.bodyRevision,manifest!.recipeOid,false)).rejects.toThrow('closure_incomplete');}finally{recv?.db.close();s.close();}});

test('P3B formal mapping rejects mismatched original business ID and entity identity',async()=>{const s=await setup(records=>{records.find(r=>r.logicalId==='rss').value.articleId='different-business-id';});try{const r=s.records.find(r=>r.logicalId==='rss');await expect(s.closures.recoveryValue(r.id)).rejects.toThrow('source_identity_missing');}finally{s.close();}});

for(const change of ['body-fingerprint','reading-state'])test('P3B persisted body binding fences '+change+' without losing edits',async()=>{const s=await setup(records=>{records.find(r=>r.logicalId==='rss').value.contentHash='a'.repeat(64);});try{const r=s.records.find(r=>r.logicalId==='rss');if(change==='body-fingerprint')r.value.contentHash='b'.repeat(64);else r.value.readingProgress=.5;await s.projection.beginScan({...binding,schema:'binding-change-'+change});await s.projection.scanPage({page:async()=>({rows:s.records,after:'done',done:true}),changed:async()=>[]});if(change==='body-fingerprint')await expect(s.closures.recoveryValue(r.id)).rejects.toThrow();else expect((await s.closures.recoveryValue(r.id)).bodyRefs.length).toBe(3);}finally{s.close();}});

for(const takeover of ['before-negotiate','after-negotiate'])test('REVIEW5 cleanup recipe-ref fallback checks ownership '+takeover,async()=>{
 const s=await setup();try{
  const r=s.records.find(r=>r.logicalId==='rss'),binding=await s.f.e.businessBinding(r.id),manifest=await s.f.e.manifest(r.id,binding.bodyRevision),key='body:'+digest([r.id,binding.bodyRevision]),saved=(await s.f.store.get(key))!;
  delete saved.value.refs;await s.f.store.put(key,saved.value,saved.revision);const before={...s.backend.calls};let active=takeover!=='before-negotiate',checks=0;const request=s.backend.request.bind(s.backend);
  s.backend.request=async input=>{const response=await request(input);if(input.url.includes('/negotiate'))active=false;return response;};
  await expect(s.f.e.authenticatedClosure(r.id,binding.bodyRevision,manifest!.recipeOid,false,true,async()=>{checks++;if(!active)throw Error('round_stale');})).rejects.toThrow('round_stale');
  expect(checks).toBeGreaterThan(0);expect(Object.values(s.backend.calls).reduce((a,b)=>a+b,0)-Object.values(before).reduce((a,b)=>a+b,0)).toBe(takeover==='before-negotiate'?0:1);
 }finally{s.close();}
});
