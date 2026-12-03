import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {MemoRepository} from '../../src/notes/index.ts';
import {createApplicationActionHandler} from '../../src/sync/application-actions.ts';
import {parseSyncedNotes} from '../../src/sync/note-actions.ts';
function fixture(limit=false){const raw=new Database(':memory:');const db={query:async(sql:string,p:readonly unknown[]=[])=>{const rows=raw.query(sql).all(...p as any[]) as Record<string,unknown>[];if(limit&&JSON.stringify(rows).length>512*1024)throw Error("Query result too large; use paging");return rows;},execute:async(sql:string,p:readonly unknown[]=[])=>{raw.query(sql).run(...p as any[]);},transaction:async(s:{sql:string;params?:readonly unknown[]}[])=>{raw.transaction(()=>{for(const x of s)raw.query(x.sql).run(...(x.params??[]) as any[]);})();}};const repo=new MemoRepository(db,'watch');let changed=0;const handle=createApplicationActionHandler({notes:repo,deviceId:async()=>'watch-id',notesChanged:()=>{changed++;}});return {raw,db,repo,handle,changes:()=>changed};}
const remote=(more:Record<string,unknown>={})=>({noteId:'a',markdown:'# phone',contentHash:'same',baseContentHash:'same',updatedAt:100,...more});
test('NA-04 BLE preserves divergent saved bodies and applies newer same-body tombstones',async()=>{
 const f=fixture();try{
  expect(await f.handle({action:'syncNotes',notes:[remote()]})).toMatchObject({success:true,version:1,deviceId:'watch-id',applied:1});
  expect(await f.handle({action:'syncNotes',notes:[remote({updatedAt:1,markdown:'older clean baseline',contentHash:'dirty'})]})).toMatchObject({applied:1});
  expect(await f.handle({action:'syncNotes',notes:[remote({updatedAt:0,markdown:'stale'})]})).toMatchObject({applied:1});
  expect((await f.repo.get('a'))?.markdown).toBe('# phone');
  expect(f.raw.query('SELECT remote_markdown FROM note_merge_conflicts ORDER BY remote_markdown').all()).toEqual([{remote_markdown:'older clean baseline'},{remote_markdown:'stale'}]);
  expect(await f.handle({action:'syncNotes',notes:[remote({updatedAt:101,deleted:true,deletedAt:101})]})).toMatchObject({applied:1});
  // superseded: []; r3 keeps the current note and records the tombstone conflict.
  expect((await f.repo.list()).map(n=>n.markdown)).toEqual(['# phone']);
  expect(f.raw.query('SELECT * FROM note_merge_conflicts').all()).toHaveLength(3);
  const response=await f.handle({action:'syncNotes'});expect(response).toMatchObject({applied:0,notes:[{noteId:'a',deleted:false}]});expect((response.notes as any[])[0]).not.toHaveProperty('plainText');
 }finally{f.raw.close();}
});
test('malformed later entry does not partially apply earlier notes and sends failure',async()=>{const f=fixture();try{await f.repo.initialize();expect(await f.handle({action:'syncNotes',notes:[remote(),null]})).toMatchObject({success:false});expect(await f.repo.allIncludingDeleted()).toEqual([]);expect(f.changes()).toBe(0);}finally{f.raw.close();}});
test('wire defaults preserve markdown and folder null, with incoming booleans and times',()=>{expect(parseSyncedNotes({notes:[{noteId:'a',markdown:'x\r\ny',pinned:'true',updatedAt:'10'}]})).toMatchObject([{folderId:null,markdown:'x\r\ny',pinned:true,updatedAt:10,deleted:false}]);expect(()=>parseSyncedNotes({notes:[{}]})).toThrow('缺少笔记 ID');});
test('NA-04 duplicate incoming IDs preserve each unrelated body',async()=>{const f=fixture();try{expect(await f.handle({action:'syncNotes',notes:[remote(),remote({markdown:'last'})]})).toMatchObject({applied:2});expect((await f.repo.get('a'))?.markdown).toBe('# phone');expect(f.raw.query('SELECT remote_markdown FROM note_merge_conflicts').all()).toEqual([{remote_markdown:'last'}]);expect(f.changes()).toBe(1);expect(await f.handle({action:'unknown'})).toMatchObject({success:false,errorCode:'unsupported_action'});}finally{f.raw.close();}});

test('framed persistent session routes notes and continues after a rejected action',async()=>{
 const {LibrarySyncSession}=await import('../../src/sync/session.ts');const f=fixture();let closed=false;const written:Record<string,unknown>[]=[];
 const input=[{action:'syncNotes',notes:[remote()],requestPersistentSession:true,supportsPersistentSession:true},{action:'ack',success:true,applied:true},{action:'syncNotes',notes:[null]},{action:'ack',success:true,applied:true},{action:'syncSession',phase:'complete'},{action:'ack',success:true,applied:true}];
 try{
  const repository={deviceId:async()=>'watch-id'} as import('../../src/sync/session.ts').LibrarySessionRepository;
  const session=new LibrarySyncSession({readFrame:async()=>{const next=input.shift();if(!next)throw new Error('Unexpected read');return next;},writeFrame:async(frame)=>{written.push(frame);},close:async()=>{closed=true;}},repository,{handleAction:f.handle});
  const result=await session.run();expect(result).toHaveLength(3);expect(result[0].ack?.applied).toBe(true);expect(written[0]).toMatchObject({action:'syncNotes',success:true,applied:1,persistentSessionAccepted:true});expect(written[1]).toMatchObject({success:false});expect(written[2]).toMatchObject({action:'syncSession',success:true});expect(await f.repo.list()).toHaveLength(1);expect(closed).toBe(true);
 }finally{f.raw.close();}
});

test('FIX1 rollback v1 note and tombstone go into the keyed inbox',async()=>{
 const {fixture}=await import('./ble-v2-fixture');
 const {MemoRepository}=await import('../../src/notes/repository');
 const {createApplicationActionHandler}=await import('../../src/sync/application-actions');
 const {localTransferIntakeFixture}=await import('../helpers/local-transfer-intake');
 const f=await fixture();
 try{
  const deviceId='22000000-0000-0000-0000-000000000000';
  const guard=await localTransferIntakeFixture(f.db,{backendBaseUrl:'https://fixture.invalid',userId:'11000000-0000-0000-0000-000000000000'},deviceId);
  const notes=new MemoRepository(f.db,deviceId);
  await guard.rollback();
  let changed=0;
  const handler=createApplicationActionHandler({
   legacyIntake:apply=>guard.intake(guard.account,deviceId,apply),notes,deviceId:async()=>deviceId,notesChanged:()=>{changed++;},
  });
  const live={noteId:'new-note',title:'New',markdown:'본문',updatedAt:100,createdAt:100,modifiedBy:'phone',deleted:false};
  const deleted={...live,noteId:'deleted-note',deleted:true,deletedAt:100};
  const request={action:'syncNotes',version:1,deviceId:'phone',notes:[live,deleted]};
  for(let i=0;i<2;i++)expect(await handler(request)).toMatchObject({success:false,message:'BUSINESS_REJECTED',errorCode:'BUSINESS_REJECTED'});
  expect(changed).toBe(0);expect(await notes.allIncludingDeleted()).toEqual([]);
  const pending=(await guard.store.readState()).pendingChoice;
  expect(pending?.inboxKeys).toHaveLength(1);
  const {entry}=await guard.store.legacyChoiceEntry(pending!.inboxKeys[0]!);
  expect(Object.values(JSON.parse(entry.body))).toEqual(expect.arrayContaining([expect.objectContaining(live),expect.objectContaining(deleted)]));
 }finally{f.sql.close();}
});

test('long Markdown and ancestor resume by encoded bytes and replay a durable object receipt',async()=>{
 const {NoteParts}=await import('../../src/sync/note-parts');
 const {createHash}=await import('node:crypto');
 const f=fixture(true),files=new Map<string,Uint8Array>();
 const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
 const port:import('../../src/sync/reader-resources').ReaderResourceFiles={
  stat:async path=>({file:files.has(path),size:files.get(path)?.length??0}),
  read:async(path,offset,length)=>files.get(path)!.slice(offset,offset+length),
  write:async(path,data)=>{files.set(path,data.slice());},
  append:async(path,data,offset)=>{
   const prior=files.get(path)!;
   expect(offset).toBe(prior.length);
   const bytes=new Uint8Array(offset+data.length);
   bytes.set(prior);bytes.set(data,offset);files.set(path,bytes);
  },
  remove:async path=>{files.delete(path);},
  truncate:async(path,size)=>{files.set(path,files.get(path)!.slice(0,size));},
  hash:async path=>({size:files.get(path)!.length,sha256:sha(files.get(path)!)}),
  digest:async data=>sha(data),
  commit:async()=>{throw Error('unexpected commit');},
 };
 try{
  const payload={...remote(),markdown:'手表🙂\n'.repeat(170000)+'\u0000',baseMarkdown:'原稿🙂\n'.repeat(100000)};
  const bytes=Buffer.from(JSON.stringify(payload)), sha256=sha(bytes),chunkBytes=256*1024;
  expect(bytes.length).toBeGreaterThan(2*1024*1024);
  let transfer=new NoteParts(f.repo,port);
  const base={version:1,action:'syncNotes',deviceId:'phone',supportsNotePartsV1:true};
  const obj={noteId:'a',sha256,totalBytes:bytes.length};
  const call=(phase:string,extra:Record<string,unknown>={})=>transfer.apply({...base,phase,...extra},'account','watch');
  const put=(index:number)=>{
   const part=bytes.subarray(index*chunkBytes,(index+1)*chunkBytes);
   return call('notePut',{...obj,chunkIndex:index,chunkSha256:sha(part),data:part.toString('base64')});
  };
  expect((await call('noteStatus',obj)).nextIndex).toBe(0);
  await put(0);await put(1);
  await expect(call('noteApply',obj)).rejects.toThrow('note_parts_incomplete');
  expect(await f.repo.syncNote('a')).toBeNull();
  transfer=new NoteParts(new MemoRepository(f.db,'watch'),port);
  expect((await call('noteStatus',obj)).nextIndex).toBe(2);
  for(let i=2;i<Math.ceil(bytes.length/chunkBytes);i++)await put(i);
  const receipt=await call('noteApply',obj);
  expect(receipt).toMatchObject({committed:true,applied:1,sha256});
  expect(await call('noteApply',obj)).toEqual(receipt);
  expect(f.raw.query('SELECT count(*) AS n FROM note_transfer_receipts').get()).toEqual({n:1});
  const page=await call('notePage',{after:''}),state=(page.noteManifest as Record<string,unknown>[])[0]!;
  const info=await call('noteInfo',{noteId:'a',stateHash:state.stateHash});
  const object={noteId:'a',sha256:info.sha256,totalBytes:info.totalBytes};
  const parts:Buffer[]=[];
  for(let index=0;index<Math.ceil(Number(info.totalBytes)/chunkBytes);index++){
   const part=await call('notePull',{...object,chunkIndex:index});
   expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(512*1024);
   parts.push(Buffer.from(String(part.data),'base64'));
  }
  const decoded=JSON.parse(Buffer.concat(parts).toString());
  expect(decoded.markdown).toBe(payload.markdown);
  expect(decoded.baseMarkdown).toBe(payload.baseMarkdown);
  expect((await f.repo.get('a'))?.markdown).toBe(payload.markdown);
  expect((await f.repo.list())[0]?.plainText.startsWith('手表🙂')).toBe(true);
  const saved=await f.repo.save({noteId:'a',title:'重新保存',markdown:payload.markdown+'尾'});
  expect(saved.markdown).toBe(payload.markdown+'尾');
  expect(saved.baseMarkdown).toBe(payload.baseMarkdown);
  const folder=await f.repo.createFolder('长备忘录');
  expect((await f.repo.setPinned('a',true)).pinned).toBe(true);
  expect((await f.repo.move('a',folder.folderId)).folderId).toBe(folder.folderId);


  await call('notesComplete'); // Drop staged bytes before the first receipt.
  const received=await call('noteReceived',object);
  expect(received).toMatchObject({committed:true});
  expect(await call('noteReceived',{...object,sha256:'f'.repeat(64)})).toMatchObject({committed:false,offerMissing:true});
  await call('notesComplete');
  transfer=new NoteParts(new MemoRepository(f.db,'watch'),port);
  expect(await call('noteReceived',object)).toEqual(received);
  expect(f.raw.query('SELECT count(*) AS n FROM note_transfer_receipts').get()).toEqual({n:3});
  expect((await f.repo.delete('a')).deleted).toBe(true);
  expect(await f.repo.get('a')).toBeNull();
 }finally{f.raw.close();}
});


test('new note phases require an advertised peer capability and preserve the legacy path',async()=>{
 const {LibrarySyncSession}=await import('../../src/sync/session');
 const f=fixture();
 try{
  const repository={deviceId:async()=>'watch-id'} as import('../../src/sync/session.ts').LibrarySessionRepository;
  for(const supported of [false,true]){
   const notePhase={action:'syncNotes',version:1,phase:'notePage',supportsNotePartsV1:true,after:'',deviceId:'phone'};
   const ack={action:'ack',success:true,applied:true};
   const incoming=[{action:'syncLibrary',version:14,phase:'probe',supportsNotePartsV1:supported,
    supportsPersistentSession:true,requestPersistentSession:true,deviceId:'phone'},ack,notePhase,ack,{action:'syncSession',phase:'complete'},ack];
   const replies:Record<string,unknown>[]=[];
   const handle=Object.assign(async()=>({success:true,action:'syncNotes',phase:'notePage',noteManifest:[]}),{capabilities:{supportsNotePartsV1:true}});
   await new LibrarySyncSession({readFrame:async()=>incoming.shift()!,writeFrame:async r=>{replies.push(r);},close:async()=>{}},
    repository,{handleAction:handle}).run();
   expect(replies[0]?.supportsNotePartsV1).toBe(supported?true:undefined);
   expect(replies[1]?.success).toBe(supported);
  }
 }finally{f.raw.close();}
});

test('segmented notes reject a changed account generation before staging or applying',async()=>{
 const {createApplicationActionHandler}=await import('../../src/sync/application-actions');
 const {WatchAccountStore}=await import('../../src/account/store');
 let userId='original';
 const account=new WatchAccountStore({get:key=>key==='state_json'?JSON.stringify({userId,backendBaseUrl:'https://fixture.invalid',watchDeviceToken:'test'}):null,set:()=>{},remove:()=>{}});
 const f=fixture();
 let calls=0;
 const noteParts={apply:async()=>{calls++;return {success:true};}};
 const handler=createApplicationActionHandler({notes:f.repo,deviceId:async()=>'watch',notesChanged:()=>{},
  noteParts:noteParts as unknown as import('../../src/sync/note-parts').NoteParts,
  accountStore:account,accountBindingHash:()=> 'a'.repeat(64),
  notePartsAccount:{store:account,intake:async(_account,_device,apply)=>apply(async()=>{})}});
 const context={session:{}};
 const request={action:'syncNotes',phase:'noteStatus',supportsNotePartsV1:true};
 try{
  expect(await handler.accountBinding!(context)).toMatchObject({bound:true});
  userId='new-owner';account.invalidate();
  expect(await handler(request,undefined,context)).toMatchObject({success:false,message:'AUTH_REVOKED'});
  expect(calls).toBe(0);

  const fresh={session:{}};
  await handler.accountBinding!(fresh);
  expect(await handler(request,undefined,fresh)).toEqual({success:true});
  account.invalidate();
  expect(await handler({...request,phase:'noteApply'},undefined,fresh)).toMatchObject({success:false,message:'AUTH_REVOKED'});
  expect(calls).toBe(1);
  const withAccount=account.withLibraryAccount.bind(account);
  account.withLibraryAccount=(expected,apply)=>withAccount(expected,async()=>{account.invalidate();return apply();});
  const crossingLock={session:{}};await handler.accountBinding!(crossingLock);
  expect(await handler(request,undefined,crossingLock)).toMatchObject({success:false,message:'AUTH_REVOKED'});
  expect(calls).toBe(1);
 }finally{f.raw.close();}
});
