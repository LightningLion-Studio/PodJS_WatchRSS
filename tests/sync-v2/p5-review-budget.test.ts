import {populatedNoteFixture} from './p5-seed';
import {immutableText,fixtureInputs} from '../helpers/immutable-cache';
import {test,expect} from 'bun:test';
import {randomBytes} from 'node:crypto';
import {p5Fixture,dirtyRollback} from './p5-fixture';
import {noteValue,cipher as cipherForFollow,scope as followScope} from './fixture';
const id=()=>randomBytes(16).toString('hex');
const populated=populatedNoteFixture;
for(const mode of ['cloud','merge'] as const)test('P5R 256 short notes preflight and atomic '+mode+' apply',async()=>{const f=await populated(256);try{await dirtyRollback(f,mode==='merge'?async()=>{await f.db.execute("UPDATE memo_notes SET markdown='safely merged text',plain_text='safely merged text',updated_at=updated_at+1 WHERE note_id='n'");await f.scan();}:undefined);const p=await f.control.pendingChoice();if(mode==='merge'){expect(p?.canMerge).toBe(true);await f.control.chooseMerge(p!.proof,id());}else await f.control.chooseCloud(p!.proof,id());expect((await f.db.query('SELECT COUNT(*) AS n FROM memo_notes'))[0]!.n).toBe(mode==='cloud'?257:256);expect((await f.projection.readStableState()).pendingChoice).toBeNull();expect((await f.projection.readState()).hasUnsentEdits).toBe(mode==='cloud');if(mode==='merge')expect((await f.db.query("SELECT markdown FROM memo_notes WHERE note_id='n'"))[0]!.markdown).toBe('safely merged text');}finally{f.close();}},180000);
test('P5R 12000 target rows resume bounded preparation after reopen and activate in one CAS',async()=>{const f=await p5Fixture();try{await f.scan();const before=await f.projection.readStableState(),records=JSON.parse(immutableText({kind:'p5-target-rows-v1',count:12000,inputs:fixtureInputs()},()=>JSON.stringify(Array.from({length:12000},(_,i)=>({kind:'note' as const,logicalId:'large-'+i,value:noteValue('large-'+i)}))))) as {kind:'note';logicalId:string;value:ReturnType<typeof noteValue>}[],business=await f.native.prepare(records,before);let prepared:any,windows=0;for(;;){const reopened=f.db.store();try{prepared=await reopened.prepareAccountProjection(before,records,business,{maxSteps:windows===0?2:128});break;}catch(e){if((e as Error).message!=='projection_preparing')throw e;windows++;expect(windows).toBeLessThan(20);expect((await f.db.query('SELECT COUNT(*) AS n FROM memo_notes'))[0]!.n).toBe(1);expect(await reopened.readStableState()).toEqual(before);}}expect(windows).toBeGreaterThan(1);const store=f.db.store();await store.validateAccountProjection(before,prepared);expect((await f.db.query('SELECT COUNT(*) AS n FROM memo_notes'))[0]!.n).toBe(1);const next=JSON.parse(JSON.stringify(before));await store.controlUpdate(before,next,prepared);expect((await f.db.query('SELECT COUNT(*) AS n FROM memo_notes'))[0]!.n).toBe(12000);expect(f.db.maxTxBytes).toBeLessThan(384*1024);let count=0,after='';for(;;){const page=await store.candidatePage(after);if(!page.length)break;count+=page.length;after=page.at(-1)!.entityKey;}expect(count).toBe(12000);}finally{f.close();}},600000);
test('P5R final merged wire overflow refuses preview before author reservation or cloud publication',async()=>{const f=await p5Fixture();try{await dirtyRollback(f,async()=>{await f.db.execute('UPDATE memo_notes SET markdown=?,updated_at=updated_at+1 WHERE note_id=?',['x'.repeat(200000),'n']);await f.scan();});const before=await f.projection.readStableState(),account={...f.server.account},p=await f.control.pendingChoice();expect(p?.canMerge).toBe(false);expect(p?.reason).toBe('unsupported_feature');await expect(f.control.chooseMerge(p!.proof,id())).rejects.toThrow('merge_unavailable');expect(await f.projection.readStableState()).toEqual(before);expect(f.server.account).toEqual(account);expect((await f.db.query('SELECT markdown FROM memo_notes'))[0]!.markdown).toHaveLength(200000);}finally{f.close();}},180000);
test('P5R closure and quota failures never produce a positive preview or publish',async()=>{for(const failure of ['closure_incomplete','quota_exceeded']){const f=await p5Fixture();try{await dirtyRollback(f,async()=>{await f.db.execute("UPDATE memo_notes SET markdown='safe merge',updated_at=updated_at+1 WHERE note_id='n'");await f.scan();});if(failure==='quota_exceeded')f.reserveFails=true;else (f.native as any).verifyBody=async()=>{throw Error(failure);};const control=failure==='quota_exceeded'?f.control:new (await import('../../src/sync-v2/account-control')).WatchAccountControl({...((f.control as any).o),business:{...((f.control as any).o).business,verifyBody:async()=>{throw Error(failure);}}});const before=await f.projection.readStableState(),account={...f.server.account},p=await control.pendingChoice();expect(p?.canMerge).toBe(false);expect(p?.reason).toBe(failure==='quota_exceeded'?'storage_pressure':'missing_content');expect(await f.projection.readStableState()).toEqual(before);expect(f.server.account).toEqual(account);}finally{f.close();}}},180000);
test('P5R first-page append before checkpoint crash never duplicates native SQL on resume',async()=>{const f=await p5Fixture();try{await f.scan();await f.db.transaction([{sql:'CREATE TABLE preparation_counter(n INTEGER)'},{sql:'INSERT INTO preparation_counter VALUES(0)'}]);const before=await f.projection.readStableState(),transaction=f.db.transaction.bind(f.db);let fail=true;f.db.transaction=async statements=>{if(fail&&statements.some(s=>s.sql.startsWith('INSERT INTO syncv2_apply_work'))){fail=false;throw Error('exit_before_checkpoint');}return transaction(statements);};const ops=[{sql:'UPDATE preparation_counter SET n=n+1'}];await expect(f.projection.prepareAccountProjection(before,[],ops)).rejects.toThrow('exit_before_checkpoint');const reopened=f.db.store(),prepared=await reopened.prepareAccountProjection(before,[],ops);await reopened.validateAccountProjection(before,prepared);expect((await f.db.query('SELECT n FROM preparation_counter'))[0]!.n).toBe(0);await reopened.controlUpdate(before,JSON.parse(JSON.stringify(before)),prepared);expect((await f.db.query('SELECT n FROM preparation_counter'))[0]!.n).toBe(1);}finally{f.close();}},180000);
// rc7 25.2 keeps MemoNote contentHash in state (M), so a body-only merge changes
// only the state root; the local choice still changes both roots.
for(const mode of ['local','merge'] as const)test('P5R explicit '+mode+' encrypts only changed roots and reuses unchanged wire OIDs',async()=>{const f=await populated(64);try{await dirtyRollback(f,mode==='merge'?async()=>{await f.db.execute("UPDATE memo_notes SET markdown='safe merged edit',updated_at=updated_at+1 WHERE note_id='n'");await f.scan();}:undefined);const before=await f.projection.readStableState(),oldRows:any[]=[];let after='';for(;;){const page=await f.projection.cloudRows(before.cloud.current.treeRoot,after);if(!page.length)break;oldRows.push(...page);after=page.at(-1)!.row.entityKey;}const original=(f.publisher as any).crypto;let encrypted=0;(f.publisher as any).crypto={...original,encrypt:async(...args:any[])=>{encrypted++;return original.encrypt(...args);}};f.publisher.flush=async()=>{throw Error('inspect_queue');};const proof=(await f.control.pendingChoice())!.proof;await expect(mode==='local'?f.control.chooseLocal(proof,id()):f.control.chooseMerge(proof,id())).rejects.toThrow('inspect_queue');expect(encrypted).toBe(mode==='merge'?1:2);const queued=(await f.projection.readState()).cloud.pendingPublish;let reused=0;for(const old of oldRows){const current=await f.projection.cloudRow(queued.treeRoot,old.row.entityKey);if(current.row.metaOid===old.row.metaOid&&current.row.stateOid===old.row.stateOid)reused++;}expect(reused).toBe(63);}finally{f.close();}},180000);
test('P5R note attachments cannot pass preview without an authenticated selected asset closure',async()=>{const f=await p5Fixture();try{await dirtyRollback(f,async()=>{await f.db.execute('UPDATE memo_notes SET markdown=?,updated_at=updated_at+1 WHERE note_id=?',['![image](assets/missing.png)','n']);await f.scan();});const before=await f.projection.readStableState(),p=await f.control.pendingChoice();expect(p?.canMerge).toBe(false);expect(p?.reason).toBe('missing_content');await expect(f.control.chooseLocal(p!.proof,id())).rejects.toThrow('closure_incomplete');expect(await f.projection.readStableState()).toEqual(before);}finally{f.close();}},180000);
test('P5R preview budget pause resumes the same capture without inventing a merge reason',async()=>{const f=await p5Fixture();try{await dirtyRollback(f,async()=>{await f.db.execute("UPDATE memo_notes SET markdown='safe merged text',updated_at=updated_at+1 WHERE note_id='n'");await f.scan();});const prepare=f.projection.prepareAccountProjection.bind(f.projection);f.projection.prepareAccountProjection=(before,records,business)=>prepare(before,records,business,{maxSteps:1});const before=await f.projection.readStableState();let pauses=0,p:any;for(;;){try{p=await f.make().pendingChoice();break;}catch(e){expect((e as Error).message).toBe('projection_preparing');expect((e as any).preparation.id).toMatch(/^[a-f0-9]{64}$/);expect(await f.projection.readStableState()).toEqual(before);expect(++pauses).toBeLessThan(20);}}expect(pauses).toBeGreaterThan(1);expect(p.canMerge).toBe(true);expect(p.reason).toBeNull();expect(await f.projection.readStableState()).toEqual(before);}finally{f.close();}},180000);
test('P5R rollback reserves and validates native apply before publishing the new account generation',async()=>{const f=await p5Fixture();try{const first=await f.publish();await f.edit('current native note');await f.publish();const before=await f.projection.readStableState(),account={...f.server.account},capture=await f.control.captureAccount();f.reserveFails=true;await expect(f.control.rollback(first.account.commitOid,capture,id())).rejects.toThrow('storage_pressure');expect(await f.projection.readStableState()).toEqual(before);expect(f.server.account).toEqual(account);expect((await f.db.query("SELECT title FROM memo_notes WHERE note_id='n'"))[0]!.title).toBe('current native note');}finally{f.close();}},180000);

test('reopened follow plan reads indexed pages without regenerating its business feed',async()=>{
 const f=await p5Fixture();try{
  await f.scan();const before=await f.projection.readStableState();let runs=0;
  const business={async *run(){runs++;for(let i=0;i<1200;i++)yield [{sql:'SELECT '+i}];}};
  const records=Array.from({length:35},(_,i)=>({kind:'note' as const,logicalId:'page-'+i,value:noteValue('page-'+i)}));
  const byKey=new Map(records.map(r=>[f.projection.entityKeyFor(r.kind,r.logicalId),r]));
  const hash=f.projection.inputHasher();for(const r of records)hash.add(r);
  const build=async()=>({records:{keys:[...byKey.keys()],facts:[],inputHash:hash.finish(),read:async()=>records},business});
  for(let window=0;window<32;window++){
   const reopened=f.db.store();
   try{
    const prepared=await reopened.preparePagedProjection(before,build,async keys=>keys.map(key=>byKey.get(key)!),{maxSteps:1});
    expect(window).toBeGreaterThan(10);expect(runs).toBe(1);
    await reopened.validateAccountProjection(before,prepared);
    await reopened.controlUpdate(before,JSON.parse(JSON.stringify(before)),prepared);
    expect(await f.db.query('SELECT 1 FROM syncv2_follow_pages LIMIT 1')).toHaveLength(0);return;
   }catch(error){if((error as Error).message!=='projection_preparing')throw error;}
  }
  throw Error('preparation did not finish');
 }finally{f.close();}
},30000);

test('Keep Cloud yields between projection pages and resumes the same plan',async()=>{
 const f=await p5Fixture();
 try{
  await f.scan();
  await f.db.transaction([{sql:'CREATE TABLE deadline_counter(n INTEGER)'},{sql:'INSERT INTO deadline_counter VALUES(0)'}]);
  const before=await f.projection.readStableState();
  const records={keys:[],facts:[],inputHash:f.projection.inputHasher().finish(),read:async()=>[]};
  const operations=Array.from({length:129},()=>({sql:'UPDATE deadline_counter SET n=n+1'}));
  const build=async()=>({records,business:{async *run(){yield operations;}}});
  const transaction=f.db.transaction.bind(f.db);
  let shouldYield=false;
  f.db.transaction=async statements=>{
   await transaction(statements);
   if(statements.some(op=>op.sql.startsWith('INSERT INTO syncv2_apply_work')))shouldYield=true;
  };
  await expect(f.projection.preparePagedProjection(before,build,async()=>[],{shouldYield:()=>shouldYield}))
   .rejects.toMatchObject({message:'projection_preparing',preparation:{phase:'business',offset:0}});
  expect(await f.db.query('SELECT n FROM deadline_counter')).toEqual([{n:0}]);

  const reopened=f.db.store();
  const prepared=await reopened.preparePagedProjection(before,build,async()=>[]);
  await reopened.controlUpdate(before,JSON.parse(JSON.stringify(before)),prepared);
  expect(await f.db.query('SELECT n FROM deadline_counter')).toEqual([{n:operations.length}]);
 }finally{f.close();}
});

test('interrupted native write spool keeps authenticated pages when reopened',async()=>{
 const f=await p5Fixture();
 try{
  const {followPages}=await import('../../src/sync-v2/follow-pages');
  const {digest,canonical}=await import('../../src/sync-v2/protocol');
  const ops=Array.from({length:65},(_,i)=>({sql:'SELECT ?',params:[String(i)+':'+('正文'.repeat(i===0?17000:100))]}));
  const records={keys:[],facts:[],inputHash:digest('verified records'),read:async()=>[]};
  const build=async()=>({records,business:{async *run(){yield ops;}}});
  const resume=()=>followPages(f.db,cipherForFollow,canonical(followScope),'write-fixture',digest('stable state'),build);
  const transaction=f.db.transaction.bind(f.db);
  let interrupted=false;
  f.db.transaction=async statements=>{
   if(!interrupted&&statements.some(s=>s.sql.startsWith('INSERT INTO syncv2_follow_pages')&&s.params?.[2]==='ops'&&s.params[3]===0&&Number(s.params[4])>=4)){
    interrupted=true;
    throw Error('interrupted_write_spool');
   }
   return transaction(statements);
  };
  await expect(resume()).rejects.toThrow('interrupted_write_spool');
  const saved=await f.db.query('SELECT token,start,part,body FROM syncv2_follow_pages ORDER BY start,part');
  expect(saved).toHaveLength(4);
  const page=await resume();
  const persisted=await f.db.query("SELECT token,start,part,body FROM syncv2_follow_pages WHERE kind='ops' ORDER BY start,part");
  expect(persisted.slice(0,4)).toEqual(saved);
  const read=[];
  for(let at=0;at<page.operations;){
   const group=await page.statements(at);
   read.push(...group);
   at+=group.length;
  }
  expect(read).toEqual(ops);
 }finally{f.close();}
});

test('a warm cloud write window resumes its native statement producer at the saved position',async()=>{
 const f=await p5Fixture();
 try{
  const {followPages}=await import('../../src/sync-v2/follow-pages');
  const {canonical,digest}=await import('../../src/sync-v2/protocol');
  const operations=Array.from({length:180},(_,i)=>({sql:'SELECT ?',params:[i]}));
  const records={keys:[],facts:[],inputHash:digest('warm records'),read:async()=>[]};
  let starts=0,visited=0,pausing=true,saved=false;
  const build=async()=>{
   starts++;
   return {records,business:{async *run(){for(const op of operations){visited++;yield [op];}}}};
  };
  const transaction=f.db.transaction.bind(f.db);
  f.db.transaction=async statements=>{
   await transaction(statements);
   if(pausing&&statements.some(s=>s.sql.startsWith('INSERT INTO syncv2_follow_pages')&&s.params?.[2]==='ops'))saved=true;
  };
  const continuation={};
  const run=()=>followPages(f.db,cipherForFollow,canonical(followScope),'warm-write',digest('stable state'),build,()=>pausing&&saved,continuation);
  await expect(run()).rejects.toThrow('projection_preparing');
  expect(starts).toBe(1);
  const firstVisited=visited;
  expect(firstVisited).toBeGreaterThan(0);
  expect(firstVisited).toBeLessThan(operations.length);
  pausing=false;
  const spool=await run();
  expect(starts).toBe(1);
  expect(visited).toBe(operations.length);
  const actual=[];
  for(let offset=0;offset<spool.operations;){
   const page=await spool.statements(offset);actual.push(...page);offset+=page.length;
  }
  expect(actual).toEqual(operations);
 }finally{f.close();}
});
