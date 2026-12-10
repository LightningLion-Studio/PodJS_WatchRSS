import {test,expect,spyOn} from 'bun:test';
import {initializeSchema} from '../../src/core/schema';
import {initializeMemoSchema} from '../../src/notes/repository';
import {SqlBusinessSource} from '../../src/sync-v2/source';
import {watchLocalProjection} from '../../src/sync-v2';
import {checkCapture,initialState} from '../../src/sync-v2/state';
import {canonical,entityKey} from '../../src/sync-v2/protocol';
import {addRevision,revisionDelta} from '../../src/sync-v2/business-revision';
import {SqlFixture,binding,idKey,scope,libraryId,account} from './fixture';
async function seed(){const db=new SqlFixture();await initializeSchema(db);await initializeMemoSchema(db);await db.execute("INSERT INTO memo_notes VALUES('n',NULL,'original','m','p','h','b','ancestor',0,1,2,'watch',0,0)");const store=db.store();await store.initialize();return {db,store};}
async function finish(db:SqlFixture,store=db.store()){const source=await SqlBusinessSource.open(db);while((await store.checkpoint())!.phase==='scan')await store.scanPage(source,2);while((await store.checkpoint())!.phase==='tail')await store.catchUpPage(source,2);}
const candidate=async(db:SqlFixture,store=db.store())=>(await store.readCandidate(entityKey(idKey,scope.repoId,'note','n'))).meta.payload.title;
for(const method of ['public-close','disabled-initialize','default-off-factory'])test('SyncV2 R01 durable stop via '+method,async()=>{const {db,store}=await seed();try{
 if(method==='public-close')await store.gate.close();
 if(method==='disabled-initialize')await db.store(false).initialize();
 if(method==='default-off-factory'){
  const host=async(method:string,args:any)=>{if(method==='sql.query')return db.query(args.sql,args.params);if(method==='sql.transaction')return db.transaction(args.statements);throw Error('unexpected identity or crypto call');};
  const factory=watchLocalProjection({host:host as any,identity:{installed:async()=>{throw Error('identity must remain untouched');}},descriptor:null,scope,libraryId,accountScope:'test',metadata:{} as any});
  expect(await factory.open()).toBeNull();await factory.gate.close();
 }
 expect(db.raw.query('SELECT enabled FROM syncv2_control').get()).toEqual({enabled:0});
 const before=db.raw.query('SELECT * FROM syncv2_state').all();await db.execute("UPDATE memo_notes SET title='after close'");expect(db.raw.query('SELECT * FROM syncv2_state').all()).toEqual(before);expect(db.raw.query('SELECT count(*) n FROM syncv2_outbox').get()).toEqual({n:0});expect(db.raw.query('SELECT revision FROM business_sync_revision').get()).toEqual({revision:1});
}finally{db.close();}});
for(const table of ['syncv2_outbox','syncv2_candidates','syncv2_change_log','syncv2_identity_map'])test('SyncV2 R02 failure in '+table+' never rolls back business; retry recovers',async()=>{const {db,store}=await seed();try{
 db.raw.exec(`CREATE TRIGGER fail_projection BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'projection_disk_failure');END`);
 await db.execute("UPDATE memo_notes SET title='must save'");expect(db.raw.query('SELECT title FROM memo_notes').get()).toEqual({title:'must save'});
 await store.beginScan(binding);
 if(table!=='syncv2_outbox')await expect(finish(db,store)).rejects.toThrow('projection_disk_failure');else await finish(db,store);
 expect(db.raw.query('SELECT title FROM memo_notes').get()).toEqual({title:'must save'});db.raw.exec('DROP TRIGGER fail_projection');await finish(db,store);expect(await candidate(db,store)).toBe('must save');
 // Real business errors retain their original rollback semantics.
 db.raw.exec("CREATE TRIGGER fail_business BEFORE UPDATE ON memo_notes BEGIN SELECT RAISE(ABORT,'business_constraint');END");await expect(db.execute("UPDATE memo_notes SET title='invalid'")).rejects.toThrow('business_constraint');expect(await candidate(db,store)).toBe('must save');
}finally{db.close();}});
for(const gap of ['off','missing-row','missing-row-no-edit','rollover'])test('SyncV2 R03 completed checkpoint invalidation '+gap,async()=>{const {db,store}=await seed();try{
 await store.beginScan(binding);await finish(db,store);const before=await store.checkpoint();await store.disable();
 if(gap.startsWith('missing-row'))db.raw.exec('DELETE FROM business_sync_revision');if(gap==='rollover')db.raw.exec('UPDATE business_sync_revision SET revision=9223372036854775807');
 if(gap!=='missing-row-no-edit')await db.execute("UPDATE memo_notes SET title='written while off'");
 const reopened=db.store();await reopened.initialize();expect((await reopened.beginScan(binding)).hit).toBe(false);await finish(db,reopened);expect(await candidate(db,reopened)).toBe(gap==='missing-row-no-edit'?'original':'written while off');expect((await reopened.checkpoint())!.businessRevision).not.toEqual(before!.businessRevision);expect((await reopened.beginScan(binding)).hit).toBe(true);expect(db.raw.query('SELECT count(*) n FROM syncv2_identity_map').get()).toEqual({n:1});
}finally{db.close();}});
test('SyncV2 R03 ongoing prefix survives reopen after edits; bounded catch-up converges',async()=>{const {db,store}=await seed();try{await store.beginScan(binding);await store.scanPage(await SqlBusinessSource.open(db),1);const before=await store.checkpoint();await db.execute("UPDATE memo_notes SET title='during scan'");const reopened=db.store();expect((await reopened.beginScan(binding)).hit).toBe(true);expect((await reopened.checkpoint())!.after).toBe(before!.after);await finish(db,reopened);expect(await candidate(db,reopened)).toBe('during scan');}finally{db.close();}});
test('SyncV2 R02 old coupled triggers migrate before default-off business writes',async()=>{const {db,store}=await seed();try{db.raw.exec("DROP TRIGGER syncv2_memo_notes_update; CREATE TRIGGER syncv2_memo_notes_update AFTER UPDATE ON memo_notes WHEN EXISTS(SELECT 1 FROM syncv2_control WHERE enabled=1) BEGIN INSERT INTO syncv2_outbox(scope,source_table,locator) VALUES('scope','memo_notes','n'); END; CREATE TRIGGER fail_shadow BEFORE INSERT ON syncv2_outbox BEGIN SELECT RAISE(ABORT,'projection_disk_failure');END");await db.store(false).initialize();await db.execute("UPDATE memo_notes SET title='migration saves'");expect(db.raw.query('SELECT title FROM memo_notes').get()).toEqual({title:'migration saves'});const triggers=db.raw.query("SELECT sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'syncv2_%' AND name!='syncv2_identity_immutable'").all() as {sql:string}[];for(const {sql} of triggers){expect(sql).toContain('business_sync_revision');expect(sql).not.toMatch(/syncv2_(?:state|outbox|candidates|change_log|control)/);}}finally{db.close();}});
test('SyncV2 R02 decimal revision arithmetic is exact beyond safe integers',()=>{expect(revisionDelta({epoch:'e',revision:'9007199254740991'},{epoch:'e',revision:'9223372036854775807'})).toBe('9214364837600034816');expect(addRevision('9007199254740993','9214364837600034816')).toBe('9223372036854775809');});
for(const field of ['stateVersion','accountOid','accountRevision','generation','localChangeRevision'])test('SyncV2 R08 non-enumerable required Capture field '+field+' fails before preparation',()=>{const state={...initialState(),stateVersion:'7',localChangeRevision:'2',rollbackGeneration:account.generation,account,lastSeenAccountOid:account.oid,lastSeenAccountRevision:account.revision,lastSeen:account.generation,pendingChoice:{generation:account.generation,inboxKeys:['entry']}},capture={stateVersion:'7',accountOid:account.oid,accountRevision:account.revision,generation:account.generation,localChangeRevision:'2'};Object.defineProperty(capture,field,{enumerable:false});Object.freeze(capture);let prepared=false;expect(()=>{checkCapture(state,capture,'entry');prepared=true;}).toThrow('choice_stale');expect(prepared).toBe(false);});
test('SyncV2 R02 state write failure leaves a durable business witness for retry',async()=>{const {db,store}=await seed();try{await store.beginScan(binding);await finish(db,store);const before=await store.checkpoint();db.raw.exec("CREATE TRIGGER fail_projection BEFORE UPDATE ON syncv2_state BEGIN SELECT RAISE(ABORT,'state_disk_failure');END");await db.execute("UPDATE memo_notes SET title='saved despite projection state failure'");await expect(store.beginTailWindow()).rejects.toThrow('state_disk_failure');expect(await store.checkpoint()).toEqual(before);expect(db.raw.query('SELECT title FROM memo_notes').get()).toEqual({title:'saved despite projection state failure'});db.raw.exec('DROP TRIGGER fail_projection');expect((await store.beginScan(binding)).hit).toBe(false);await finish(db,store);expect(await candidate(db,store)).toBe('saved despite projection state failure');}finally{db.close();}});
test('SyncV2 R01 closing during initialization leaves persistent control disabled',async()=>{const {db,store}=await seed();try{const transaction=db.transaction.bind(db);let release!:()=>void,entered!:()=>void;const wait=new Promise<void>(r=>{release=r;}),ready=new Promise<void>(r=>{entered=r;});db.transaction=async statements=>{if(statements.some(s=>s.sql.startsWith('INSERT INTO syncv2_control'))){entered();await wait;}await transaction(statements);};const init=store.initialize();await ready;await store.gate.close();release();await expect(init).rejects.toThrow('feature_disabled');expect(db.raw.query('SELECT enabled FROM syncv2_control').get()).toEqual({enabled:0});}finally{db.close();}});
for(const repair of ['missing-update','changed-update','missing-insert','missing-delete'])test('SyncV2 R09 coverage repair rotates epoch and invalidates completion: '+repair,async()=>{const {db,store}=await seed();try{
 await store.beginScan(binding);await finish(db,store);await db.execute("INSERT INTO sync_peer_state(peer_device_id,last_local_seq_acked,last_remote_seq_applied,last_protocol_version) VALUES('old-peer',17,23,14)");await store.disable();
 const marker=db.raw.query('SELECT * FROM business_sync_revision').get() as any,maps=db.raw.query('SELECT * FROM syncv2_identity_map').all(),peer=db.raw.query('SELECT * FROM sync_peer_state').all(),op=repair.split('-')[1]!,name='syncv2_memo_notes_'+op,original=(db.raw.query('SELECT sql FROM sqlite_master WHERE name=?').get(name) as any).sql;
 db.raw.exec('DROP TRIGGER '+name);if(repair==='changed-update')db.raw.exec('CREATE TRIGGER '+name+' AFTER UPDATE ON memo_notes BEGIN SELECT 1;END');
 if(op==='update')await db.execute("UPDATE memo_notes SET title='written-in-coverage-gap' WHERE note_id='n'");
 expect(db.raw.query('SELECT * FROM business_sync_revision').get()).toEqual(marker);
 const next=db.store();await next.initialize();const restored=db.raw.query('SELECT sql FROM sqlite_master WHERE name=?').get(name) as any;expect(restored.sql).toBe(original);const current=db.raw.query('SELECT * FROM business_sync_revision').get() as any;expect(current.epoch).not.toBe(marker.epoch);expect(current.revision).toBe(marker.revision);expect((await next.beginScan(binding)).hit).toBe(false);await finish(db,next);expect(await candidate(db,next)).toBe(op==='update'?'written-in-coverage-gap':'original');expect(db.raw.query('SELECT * FROM syncv2_identity_map').all()).toEqual(maps);expect(db.raw.query('SELECT * FROM sync_peer_state').all()).toEqual(peer);expect((await next.beginScan(binding)).hit).toBe(true);
}finally{db.close();}});
test('SyncV2 R09 repair and epoch rotation roll back together at every SQL boundary',async()=>{const {installBusinessRevision}=await import('../../src/sync-v2/business-revision');const {db}=await seed();try{
 db.raw.exec('DROP TRIGGER syncv2_memo_notes_update');const marker=db.raw.query('SELECT * FROM business_sync_revision').get();
 // Two schema/marker prefix statements, one trigger CREATE, one epoch UPDATE,
 // then the before-COMMIT edge. Every failed transaction must leave the gap.
 for(let at=0;at<=4;at++){db.crashAt=at;await expect(installBusinessRevision(db)).rejects.toThrow('injected_crash');db.crashAt=null;expect(db.raw.query('SELECT * FROM business_sync_revision').get()).toEqual(marker);expect(db.raw.query("SELECT sql FROM sqlite_master WHERE name='syncv2_memo_notes_update'").get()).toBeNull();}
 await installBusinessRevision(db);expect((db.raw.query('SELECT epoch FROM business_sync_revision').get() as any).epoch).not.toBe((marker as any).epoch);expect(db.raw.query("SELECT sql FROM sqlite_master WHERE name='syncv2_memo_notes_update'").get()).not.toBeNull();
}finally{db.close();}});
test('SyncV2 R09 repair response loss persists epoch once; unchanged retry preserves completion',async()=>{const {installBusinessRevision}=await import('../../src/sync-v2/business-revision');const {db,store}=await seed();try{await store.beginScan(binding);await finish(db,store);const old=db.raw.query('SELECT * FROM business_sync_revision').get();db.raw.exec('DROP TRIGGER syncv2_memo_notes_update');db.afterCommit=true;await expect(installBusinessRevision(db)).rejects.toThrow('injected_after_commit');db.afterCommit=false;const repaired=db.raw.query('SELECT * FROM business_sync_revision').get();expect(repaired).not.toEqual(old);expect((await installBusinessRevision(db)).ddl).toBe(0);expect(db.raw.query('SELECT * FROM business_sync_revision').get()).toEqual(repaired);expect((await store.beginScan(binding)).hit).toBe(false);await finish(db,store);const cp=await store.checkpoint();for(let i=0;i<3;i++){db.sql=[];const next=db.store();expect((await next.initialize()).ddl).toBe(0);expect(db.sql.filter(s=>/^(?:DROP|CREATE) TRIGGER|^UPDATE business_sync_revision SET epoch/.test(s))).toEqual([]);expect(db.raw.query('SELECT * FROM business_sync_revision').get()).toEqual(repaired);expect(await next.checkpoint()).toEqual(cp);expect((await next.beginScan(binding)).hit).toBe(true);}}finally{db.close();}});

test('cloud cache prune indexes reverse references when reopening an existing store',async()=>{
 const {db,store}=await seed();
 try{
  const scopeKey=canonical(scope);
  await db.execute('DROP INDEX IF EXISTS cache_ref');
  await db.transaction([
   {sql:'INSERT INTO podjs_sql_cache_values VALUES(?,?,?)',params:[scopeKey,'active','encrypted']},
   {sql:'INSERT INTO podjs_sql_cache_values VALUES(?,?,?)',params:[scopeKey,'stale','encrypted']},
   {sql:'INSERT INTO podjs_sql_cache_values VALUES(?,?,?)',params:['other','stale','encrypted']},
   {sql:'INSERT INTO podjs_sql_cache_refs VALUES(?,?,?,?,?)',params:[scopeKey,'current','row','active','tag']},
   {sql:'INSERT INTO podjs_sql_cache_refs VALUES(?,?,?,?,?)',params:[scopeKey,'previous','row','stale','tag']},
  ]);
  await db.store().initialize();
  await store.dropInactiveCloudRows('current');
  expect(await db.query('SELECT binding,id FROM podjs_sql_cache_values ORDER BY binding,id')).toEqual([
   {binding:'other',id:'stale'},
   {binding:scopeKey,id:'active'},
  ]);
  const prune=db.sql.find(sql=>sql.startsWith('DELETE FROM podjs_sql_cache_values WHERE'))!;
  const plan=await db.query('EXPLAIN QUERY PLAN '+prune,[scopeKey]);
  expect(plan.some(row=>String(row.detail).includes('cache_ref (id=?)'))).toBe(true);
 }finally{db.close();}
});

test('v3 adoption batches the installed v2 dirty journal and resumes after a failed page',async()=>{
 const {pendingV2Rows,V2AdoptionScan}=await import('../../src/sync-v3/v2-pending');
 const {localProjectionCipher}=await import('../../src/sync-v2/host');
 const {accountKeyPrefix}=await import('../../src/sync-v2/product');
 const {idCommitment}=await import('../../src/sync-v2/identity');
 const {accountIdFromUserId}=await import('../../src/sync-v2/signing');
 const {digest}=await import('../../src/sync-v2/protocol');
 const {ProjectionGate}=await import('../../src/sync-v2/gate');
 const {WatchProjectionStore}=await import('../../src/sync-v2/store');
 const {productCipherHost}=await import('./fixture');
 const db=new SqlFixture();
 try{
  await initializeSchema(db);
  await initializeMemoSchema(db);
  await db.execute("INSERT INTO memo_notes VALUES('n',NULL,'original','m','p','h','b','ancestor',0,1,2,'watch',0,0)");
  for (let i=1;i<=24;i++)
   await db.execute("INSERT INTO memo_notes SELECT ?,folder_id,title,markdown,plain_text,content_hash,base_content_hash,base_markdown,pinned,created_at,updated_at,modified_by,deleted,deleted_at FROM memo_notes WHERE note_id='n'",['n'+i]);
  const origin='https://sync.example',userId='aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa',device='bbbbbbb2-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const crypto=productCipherHost();
  let failSecondPage=false, decrypting=0, peakDecrypting=0;
  const batchSizes:number[]=[];
  const host=async<T>(method:string,args:Record<string,unknown>):Promise<T>=>{
   if(method==='sql.query'){
    const sql=String(args.sql),params=args.params as unknown[];
    if(sql.includes('syncv2_candidates WHERE scope=? AND entity_key IN')){
     batchSizes.push(params.length-3);
     if(failSecondPage && batchSizes.length===2)throw Error('choice_stale');
    }
    return await db.query(sql,params) as T;
   }
   if(method==='sql.transaction')return await db.transaction(args.statements as Parameters<typeof db.transaction>[0]) as T;
   if(method==='crypto.aesGcmDecrypt'){
    peakDecrypting=Math.max(peakDecrypting,++decrypting);
    try{return await crypto.host(method,args) as T;}finally{decrypting--;}
   }
   return crypto.host(method,args);
  };
  const slot=accountKeyPrefix(origin,userId)+'syncv2.watchrss.syncv2.identity.'+digest({accountId:accountIdFromUserId(userId),scope});
  await crypto.host('secure.compareAndSet',{key:slot,expected:null,value:canonical({
   status:'installed',scope,idKeyHex:'11'.repeat(32),idKeyCommitment:idCommitment(idKey),
  })});
  const store=new WatchProjectionStore(db,localProjectionCipher(host,canonical([origin,userId])),new ProjectionGate(true),
   scope,accountIdFromUserId(device),idKey);
  await store.initialize();
  await db.execute("UPDATE memo_notes SET title='durable v2 edit',updated_at=3");
  await store.beginScan(binding);
  await finish(db,store);
  await store.gate.close();
  const before=await db.query('SELECT * FROM syncv2_state');
  await db.execute("UPDATE memo_notes SET title='newer native edit',updated_at=4 WHERE note_id='n'");
  await db.execute('DROP INDEX syncv2_changes_by_entity');
  db.limits={requestBytes:1024*1024,replyBytes:1024*1024};
  const scan=new V2AdoptionScan(), load=async()=>{
   const rows=[];
   for await(const row of pendingV2Rows(host,origin,userId,device,'v3-library',scan))rows.push(row);
   return rows;
  };
  // A cached read invokes this method only after computing the ciphertext digest.
  const remember=spyOn(WatchProjectionStore.prototype as unknown as {rememberCandidate:()=>void},'rememberCandidate');
  try{
   failSecondPage=true;
   await expect(load()).rejects.toThrow('choice_stale');
   failSecondPage=false;
   const rows=await load();
   expect(rows).toHaveLength(25);
   expect(batchSizes).toEqual([24,1,1]);
   expect(peakDecrypting).toBeGreaterThan(1);
   expect(peakDecrypting).toBeLessThanOrEqual(4);
   expect(decrypting).toBe(0);
   expect(await load()).toEqual(rows);
   expect(batchSizes).toEqual([24,1,1]);
   expect(remember).not.toHaveBeenCalled();
   scan.clear();
   expect(await load()).toEqual(rows);
   expect(batchSizes).toEqual([24,1,1,24,1]);
   expect(rows).toContainEqual(expect.objectContaining({kind:'note',id:'n',value:expect.objectContaining({title:'durable v2 edit'})}));
   expect(await db.query('SELECT * FROM syncv2_state')).toEqual(before);
   expect(await db.query('SELECT enabled FROM syncv2_control')).toEqual([{enabled:0}]);
  }finally{remember.mockRestore();}
 }finally{db.close();}
});

test('v3 projects a long note atomically within the native SQL bridge limits',async()=>{
 const {WatchSyncV3Store}=await import('../../src/sync-v3/store');
 const {businessRevision}=await import('../../src/sync-v2/business-revision');
 const {noteUpsert}=await import('../../src/sync-v2/note-rows');
 const {cipher,PRODUCT_LIMITS,noteValue}=await import('./fixture');
 const {db}=await seed();
 try{
  db.limits=PRODUCT_LIMITS;
  const basis=await businessRevision(db);
  const store=new WatchSyncV3Store(db,'test',cipher,async()=>{throw Error('unexpected Blob');});
  const value='正文'.repeat(110000);
  const library='ccccccc3-cccc-4ccc-8ccc-cccccccccccc';
  await store.markAdopted(library,basis);
  await store.commitBusiness(library,basis,{envelope:{entityType:'note',entityId:'n',revision:'2',lastSeq:'9',hlc:'0000000000003-0000-watch',deleted:false},
   payload:{}},noteUpsert({...noteValue(),markdown:value,baseMarkdown:value}),true);
  expect(await db.query('SELECT length(CAST(markdown AS BLOB)) AS bytes FROM memo_notes')).toEqual([{bytes:660000}]);
  expect(await db.query('SELECT length(CAST(base_markdown AS BLOB)) AS bytes FROM memo_notes')).toEqual([{bytes:660000}]);
  expect(db.maxTxBytes).toBeLessThan(PRODUCT_LIMITS.requestBytes);
  expect(await db.query('SELECT id FROM podjs_sql_programs WHERE binding=?',['sync3-watch-business:test'])).toEqual([]);
 }finally{db.close();}
});
