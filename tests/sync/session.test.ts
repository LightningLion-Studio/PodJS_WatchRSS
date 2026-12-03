import {test,expect} from 'bun:test';
import {fixture,replaySessionFixture,normalizeSessionResponse,sessionFixtureParts} from '../helpers/library-session-fixture.ts';
import {LibrarySyncSession,type LibrarySessionRepository} from '../../src/sync/session.ts';
import {StreamFrameConnection} from '../../src/sync/stream.ts';
import {encodeFrame,decodeFrame,type JsonObject} from '../../src/sync/protocol.ts';
import {buildManifestFrames,combineManifestFrames,buildChunkedResponseFrames} from '../../src/sync/library-wire.ts';
import {LibrarySnapshotBusyError} from '../../src/sync/manifest-contention';
for(const row of fixture.cases)test('native watch session: '+row.input.name,async()=>{
 const actual=await replaySessionFixture(row);expect(normalizeSessionResponse(actual.outbound)).toEqual(normalizeSessionResponse(row.outbound));expect(actual.peer).toEqual(row.peer);expect(actual.closed).toBe(true);expect(actual.actions.length).toBe(row.completedActions);
 if(row.input.name==='watch-source-nonempty-phone-article'){expect(row.returned).toBe(true);expect(row.itemCount).toBe(0);expect((row.inbound[1] as JsonObject).articles).toHaveLength(1);}
 if(row.unreadInputBytes>0)expect(actual.unread).toBeGreaterThan(0);
 if(row.peer){expect(actual.events.lastIndexOf('mark')).toBeGreaterThan(actual.events.lastIndexOf('write:manifest'));expect(actual.events.lastIndexOf('mark')).toBeGreaterThan(actual.events.indexOf('read:ack:applied'));}
});
test('no peer update when final write or peer persistence fails',async()=>{
 const row=fixture.cases[0]!;await expect(replaySessionFixture(row,repo=>{repo.markSuccess=async()=>{throw new Error('disk full');};})).rejects.toThrow('disk full');
 const {window}=sessionFixtureParts(row);let marked=false,closed=false;
 const repo:LibrarySessionRepository={deviceId:async()=>row.deviceId,cursor:async()=>row.beforeCursor,mergeSources:async()=>0,prepareWindow:async()=>window,exportSources:async()=>[],receiveArticle:async()=>0,exportRequested:async()=>[],finalizeSnapshot:async()=>{},resetPeerState:async()=>{},markSuccess:async()=>{marked=true;}};
 let index=0;const s=new LibrarySyncSession({readFrame:async()=>row.inbound[index++]! as JsonObject,writeFrame:async frame=>{if(frame.phase==='complete')throw new Error('socket write failed');},close:async()=>{closed=true;}},repo);
 const result=await s.run();expect(result[0]!.response.fatalSession).toBe(true);expect(marked).toBe(false);expect(closed).toBe(true);
});
test('watch-to-phone replacement ignores incoming articles while completing the native batch exchange',async()=>{
 const row=fixture.cases[0]!,{window}=sessionFixtureParts(row);
 const manifest={...(row.inbound[0] as JsonObject),libraryMode:'watchToPhoneReplace'};
 const articles={...(row.inbound[1] as JsonObject),articles:[{articleId:'remote-only',url:'https://phone.example/post',title:'Phone article',body:{bodyHash:'hash',bodyByteCount:1,chunkSize:1,chunkHashes:['chunk'],chunks:[{index:0,hash:'chunk',data:'AA=='}]}}]};
 const incoming=[manifest,articles,row.inbound[2] as JsonObject],outgoing:JsonObject[]=[];let index=0,received=0,reset=0,marked=0;
 const repo:LibrarySessionRepository={deviceId:async()=>row.deviceId,cursor:async()=>row.beforeCursor,mergeSources:async()=>0,prepareWindow:async()=>window,exportSources:async()=>window.rssSources,receiveArticle:async()=>{received++;return 1;},exportRequested:async()=>[],finalizeSnapshot:async()=>{},resetPeerState:async()=>{reset++;},markSuccess:async()=>{marked++;}};
 const session=new LibrarySyncSession({readFrame:async()=>incoming[index++]!,writeFrame:async frame=>{outgoing.push(frame);},close:async()=>{}},repo,{now:()=>1789340000000});
 const result=await session.run();
 expect(result[0]?.response.success).toBe(true);
 expect((outgoing.find(frame=>frame.phase==='complete')?.stats as JsonObject)?.applied).toBe(0);
 expect(received).toBe(0);expect(reset).toBe(1);expect(marked).toBe(1);
});
test('cancel while repository prepare is pending prevents manifest and ACK progress',async()=>{
 const row=fixture.cases[0]!,{window}=sessionFixtureParts(row);let release!:(value:typeof window)=>void;const pending=new Promise<typeof window>(r=>release=r);let prepared!:(v?:unknown)=>void;const started=new Promise(r=>prepared=r),written=0;let writes=written,marks=0,closed=0;
 const repo:LibrarySessionRepository={deviceId:async()=>row.deviceId,cursor:async()=>row.beforeCursor,mergeSources:async()=>0,prepareWindow:async()=>{prepared();return pending;},exportSources:async()=>[],receiveArticle:async()=>0,exportRequested:async()=>[],finalizeSnapshot:async()=>{},resetPeerState:async()=>{},markSuccess:async()=>{marks++;}};
 const s=new LibrarySyncSession({readFrame:async()=>row.inbound[0]! as JsonObject,writeFrame:async()=>{writes++;},close:async()=>{closed++;}},repo);
 const result=s.run();await started;s.cancel();release(window);await expect(result).rejects.toThrow('cancelled');expect(writes).toBe(0);expect(marks).toBe(0);expect(closed).toBe(1);
});
test('manifest contention is retryable, closes the exchange and never consumes an ACK or completes another domain',async()=>{
 const row=fixture.cases[0]!;let reads=0,closed=0,marked=0;const outgoing:JsonObject[]=[];
 const repo={deviceId:async()=>row.deviceId,mergeSources:async()=>0,prepareWindow:async()=>{throw new LibrarySnapshotBusyError();},markSuccess:async()=>{marked++;}} as unknown as LibrarySessionRepository;
 const session=new LibrarySyncSession({readFrame:async()=>{reads++;return {...row.inbound[0] as JsonObject,requestPersistentSession:true,supportsPersistentSession:true};},writeFrame:async f=>{outgoing.push(f);},close:async()=>{closed++;}},repo);
 const results=await session.run();expect(reads).toBe(1);expect(closed).toBe(1);expect(marked).toBe(0);
 expect(outgoing).toHaveLength(1);expect(outgoing[0]).toMatchObject({success:false,errorCode:'library_busy',retryable:true,retryAfterMillis:500,fatalSession:false});
 expect(results).toHaveLength(1);expect(results[0]).toMatchObject({ack:null,libraryApplied:false});
});
test('stream connection respects fragmented reads and frame-wide deadline',async()=>{
 const raw=encodeFrame({version:14,action:'syncLibrary',phase:'probe',unicode:'正文 😀'}),writes:Uint8Array[]=[];let offset=0,clock=0,closes=0;
 const stream={read:async(max:number)=>{clock++;const n=Math.min(max,3,raw.length-offset);if(!n)return null;const b=raw.slice(offset,offset+n);offset+=n;return b;},write:async(b:Uint8Array)=>{writes.push(b.slice());},close:async()=>{closes++;}};
 const connection=new StreamFrameConnection(stream,()=>clock);expect(await connection.readFrame(1000)).toEqual(decodeFrame(raw));await connection.writeFrame({action:'ack',success:true});expect(decodeFrame(Uint8Array.from(writes.flatMap(b=>[...b])))).toEqual({action:'ack',success:true});await connection.close();await connection.close();expect(closes).toBe(1);
 offset=0;clock=0;await expect(new StreamFrameConnection(stream,()=>clock).readFrame(4)).rejects.toThrow('timed out');
});
test('manifest batches preserve arrays and reject changed peer identity',()=>{
 const payload:JsonObject={version:14,action:'syncLibrary',phase:'manifest',deviceId:'p',sentAt:1789340000000,articleManifest:Array.from({length:12000},(_,i)=>({articleId:String(i),metadataHash:'x'.repeat(200)})),rssSources:[{url:'https://feed.example'}],bodyRequests:[{articleId:'1',bodyHash:'h',chunkIndexes:[]}]};
 const frames=buildManifestFrames(payload);expect(frames.length).toBeGreaterThan(2);const combined=combineManifestFrames(frames);expect(combined.articleManifest).toEqual(payload.articleManifest);expect(combined.rssSources).toEqual(payload.rssSources);expect(combined.bodyRequests).toEqual(payload.bodyRequests);
 frames[1]={...frames[1],deviceId:'changed'};expect(()=>combineManifestFrames(frames)).toThrow('identity/order');
});

test('R47 local transfer owns cloud priority only after first request and releases after close notification',async()=>{
 for(const fail of [false,true]){let acquired=0,released=0,closed=false,notified=false,index=0;const frames=[{action:'unknown'}, {action:'ack',success:true,applied:true}];const session=new LibrarySyncSession({readFrame:async()=>{expect(acquired).toBe(index?1:0);if(fail)throw Error('socket closed');return frames[index++]!;},writeFrame:async()=>{},close:async()=>{closed=true;}},{deviceId:async()=>'watch'} as LibrarySessionRepository,{acquireSession:()=>{acquired++;return()=>{expect(closed).toBe(true);expect(notified).toBe(true);released++;};},onSessionClosed:()=>{notified=true;}});if(fail)await expect(session.run()).rejects.toThrow('socket closed');else await session.run();expect(acquired).toBe(fail?0:1);expect(released).toBe(acquired);}
});

for(const fast of [false,true])test('persistent cursor defers projection only for both explicit R47.1 peers: '+fast,async()=>{
 const row=fixture.cases[0]!,parts=sessionFixtureParts(row),first=row.inbound[0] as JsonObject;let old=0,cheap=0,prepared=0,merged=false,index=0,marked=0;
 const incoming:JsonObject[]=[{version:14,action:'syncLibrary',phase:'cursor',deviceId:first.deviceId,supportsDomainFastPathV2:fast,requestPersistentSession:true,supportsPersistentSession:true},...row.inbound as JsonObject[],{version:14,action:'syncSession',phase:'complete'},{action:'ack',phase:'applied',success:true,applied:true}];
 const repo:LibrarySessionRepository={deviceId:async()=>row.deviceId,cursor:async()=>{old++;return row.beforeCursor;},exchangeCursor:async()=>{cheap++;return row.beforeCursor;},mergeSources:async()=>{merged=true;return 0;},prepareWindow:async()=>{expect(merged).toBe(true);prepared++;return parts.window;},exportSources:async()=>parts.window.rssSources,receiveArticle:async()=>0,exportRequested:async r=>parts.articles.filter(a=>r.some(q=>q.articleId===a.article.articleId)),finalizeSnapshot:async()=>{},resetPeerState:async()=>{},markSuccess:async()=>{marked++;}};
 const sent:JsonObject[]=[];await new LibrarySyncSession({readFrame:async()=>{const frame=incoming[index++];if(!frame)throw Error('EOF');return frame;},writeFrame:async f=>{sent.push(f);},close:async()=>{}},repo,{capabilities:{supportsDomainFastPathV2:true}}).run();
 expect(old).toBe(fast?0:1);expect(cheap).toBe(fast?1:0);expect(prepared).toBe(1);expect(marked).toBe(1);expect(sent.some(f=>f.phase==='cursor')).toBe(true);
});

test('session cancellation reaches an in-progress destructive action and cannot acknowledge a late clear',async()=>{
 const {LibraryClearOperation}=await import('../../src/core/library-clear');
 const {createApplicationActionHandler}=await import('../../src/sync/application-actions');
 const operation=new LibraryClearOperation(()=>({result:new Promise(()=>{}),cancel(){}}));
 let started!:()=>void,finish!:()=>void,destructive=0,writes=0;
 const waiting=new Promise<void>(resolve=>{started=resolve;}),stalled=new Promise<void>(resolve=>{finish=resolve;});
 const handler=createApplicationActionHandler({notes:{} as never,deviceId:async()=>'watch',notesChanged:()=>{},clearLibrary:context=>operation.run(false,{check:context?.checkCancelled,onCancel:context?.onCancel},async control=>{started();await stalled;control.check();destructive++;})});
 const session=new LibrarySyncSession({readFrame:async()=>({version:14,action:'clearLibrary'}),writeFrame:async()=>{writes++;},close:async()=>{}},{deviceId:async()=>'watch'} as LibrarySessionRepository,{handleAction:handler});
 const result=session.run();await waiting;session.cancel();
 await expect(result).rejects.toThrow('cancelled');expect(writes).toBe(0);
 finish();for(let n=0;n<10;n++)await Promise.resolve();expect(destructive).toBe(0);
});

test('an authenticated split v14 exchange confirms only its own work and leaves the full cursor unpublished',async()=>{
 const row=fixture.cases[0]!,{window,articles}=sessionFixtureParts(row),writes:JsonObject[]=[],phases:string[]=[];
 const manifest={...(row.inbound[0] as JsonObject),fallbackReason:'binarySubset',forceFull:true,fullSnapshot:false,
  changeSeqRange:{fromExclusive:0,toInclusive:0},syncCursor:{lastRemoteSeqApplied:0,lastLocalSeqAckedByPeer:0}};
 const frames=[manifest,...row.inbound.slice(1) as JsonObject[]];let i=0,marks=0;
 const repo:LibrarySessionRepository={deviceId:async()=>row.deviceId,cursor:async()=>row.beforeCursor,mergeSources:async()=>0,
  prepareWindow:async()=>window,exportSources:async()=>window.rssSources,receiveArticle:async()=>1,
  exportRequested:async requests=>articles.filter(a=>requests.some(r=>r.articleId===a.article.articleId)),
  finalizeSnapshot:async()=>{},resetPeerState:async()=>{},markSuccess:async()=>{marks++;}};
 const session=new LibrarySyncSession({readFrame:async()=>frames[i++]!,writeFrame:async frame=>{writes.push(frame);},close:async()=>{}},
  repo,{onStatus:s=>phases.push(s.phase),binary:{probe:async()=>({}),accountConfirmed:async()=>{},run:async()=>{},
   acceptsLegacySubset:()=>true}});
 const [result]=await session.run();
 expect(result?.libraryApplied).toBe(true);
 expect(writes[0]).toMatchObject({fallbackReason:'binarySubset',changeSeqRange:{fromExclusive:0,toInclusive:0},fullSnapshot:false});
 expect(marks).toBe(0);
 expect(phases.at(-1)).toBe('handoff');
});

for(const kind of ['source','article','alias','book chapter','replacement'] as const)test('FIX1 rollback protects v1 '+kind+' before the repository write',async()=>{
 const {bookFixture,seedChapters}=await import('../books/fixture');
 const {localTransferIntakeFixture}=await import('../helpers/local-transfer-intake');
 const {createApplicationActionHandler}=await import('../../src/sync/application-actions');
 const {SqlLibrarySessionRepository}=await import('../../src/sync/library-repository');
 const {prepareArticle}=await import('../../src/sync/article-export');
 const {article,sha}=await import('./ble-v2-fixture');
 const f=await bookFixture();
 try{
  const peer='phone',deviceId='22000000-0000-0000-0000-000000000000';
  await f.db.execute('UPDATE sync_local_identity SET device_id=? WHERE id=1',[deviceId]);
  const guard=await localTransferIntakeFixture(f.db,{userId:'11000000-0000-0000-0000-000000000000',backendBaseUrl:'https://fixture.invalid'},deviceId);
  const repo=new SqlLibrarySessionRepository(f.db,{...f.ports,bookFiles:f.files});
  const feed='https://example.com/rss',url='https://example.com/article',alias=sha('phone-alias');
  let payload=article({rssSourceUrl:feed,rssSourceTitle:'Feed',url,articleId:sha(url)});
  if(kind==='alias'){
   const initial=await f.packet(article({url,rssSourceUrl:feed,rssSourceTitle:'Feed',articleId:alias}));
   await repo.receiveArticle(initial,peer,false);
   payload={...payload,legacyArticleIds:[alias]};
  }
  if(kind==='replacement'||kind==='book chapter'){
   const source='https://watchrss.local/import-txt-novel/fix1-guard';
   await seedChapters(f,source,[{title:'Retained',contentText:'Existing chapter',contentHtml:null}]);
   const {mappings}=await repo.cloudBooks();
   if(kind==='book chapter'){
    expect(mappings).toHaveLength(1);
    payload=article({url:mappings[0]!.url,articleId:mappings[0]!.articleId,title:'Remote chapter'});
   }
  }
  await repo.prepareWindow(peer,0);
  await guard.rollback();
  const readBusiness=async()=>Promise.all(['articles','channels','sync_article_ids','sync_article_aliases','sync_book_aliases','sync_source_states','sync_peer_state'].map(table=>f.db.query('SELECT * FROM '+table)));
  const before=await readBusiness();
  const articleFrame=kind!=='source'&&kind!=='replacement';
  const prepared=articleFrame?await prepareArticle(payload,f.codec):null;
  const frames:JsonObject[]=[
   {action:'syncLibrary',phase:'manifest',version:14,deviceId:peer,supportsChunkedBodies:true,supportsRssCanonicalIds:kind==='alias',supportsBookSyncV1:kind==='book chapter',libraryMode:kind==='replacement'?'phoneToWatchReplace':'merge',
    rssSources:kind==='source'?[{url:feed,title:'Remote RSS',updatedAt:10,sourceDeviceId:peer}]:[],
    articleManifest:prepared?[prepared.manifest]:[]},
   {action:'syncLibrary',phase:'articles',version:14,batchIndex:0,batchCount:1,articles:prepared?[{
    ...prepared.article,body:{bodyHash:prepared.manifest.bodyHash,bodyByteCount:prepared.manifest.bodyByteCount,chunkSize:prepared.manifest.chunkSize,chunkHashes:prepared.manifest.chunkHashes,
     chunks:[{index:0,hash:prepared.manifest.chunkHashes[0],data:Buffer.from(prepared.encodedBody!).toString('base64')}]},
   }]:[],bodyRequests:[]},
   {action:'ack',phase:'applied',success:true,applied:true},
  ];
  const handleAction=createApplicationActionHandler({
   legacyIntake:apply=>guard.intake(guard.account,deviceId,apply),deviceId:async()=>deviceId,
   notes:{initialize:async()=>{},allIncludingDeleted:async()=>[],merge:async()=>0},notesChanged:()=>{},
  });
  const sent:JsonObject[]=[];
  const result=await new LibrarySyncSession({readFrame:async()=>frames.shift()!,writeFrame:async frame=>{sent.push(frame);},close:async()=>{}},repo,{handleAction}).run();
  expect(result[0]).toMatchObject({response:{success:false,message:'BUSINESS_REJECTED',errorCode:'BUSINESS_REJECTED'},libraryApplied:false,ack:null});
  expect(await readBusiness()).toEqual(before);
  const pending=(await guard.store.readState()).pendingChoice;
  expect(pending?.inboxKeys).toHaveLength(1);
  const {entry}=await guard.store.legacyChoiceEntry(pending!.inboxKeys[0]!);
  expect(entry.entityKeys).toHaveLength(kind==='replacement'?0:1);
  if(kind==='replacement')expect(JSON.parse(entry.wire)).toEqual({operation:'replaceSnapshot',manifest:[]});
  if(prepared){
   expect(JSON.parse(entry.wire).body.chunks[0].bytes).toBe(Buffer.from(prepared.encodedBody!).toString('base64'));
   if(kind==='alias')expect(JSON.parse(entry.wire).article.legacyArticleIds).toEqual([alias]);
  }
 }finally{f.sql.close();}
});


for(const rollback of [false,true])test('FIX2 v1 applied ACK is fenced by rollback generation '+rollback,async()=>{
 const {bookFixture}=await import('../books/fixture');
 const {localTransferIntakeFixture}=await import('../helpers/local-transfer-intake');
 const {watchLegacyTransferIntake}=await import('../../src/sync-v2/local-transfer-intake');
 const {createApplicationActionHandler}=await import('../../src/sync/application-actions');
 const {SqlLibrarySessionRepository}=await import('../../src/sync/library-repository');
 const f=await bookFixture();
 try{
  await f.db.execute('UPDATE sync_local_identity SET device_id=? WHERE id=1',['22000000-0000-0000-0000-000000000000']);
  const guard=await localTransferIntakeFixture(f.db,{backendBaseUrl:'https://fixture.invalid',userId:'11000000-0000-0000-0000-000000000000'},'22000000-0000-0000-0000-000000000000');
  const repo=new SqlLibrarySessionRepository(f.db,{...f.ports,bookFiles:f.files});
  const peer='fixture-phone';
  await repo.prepareWindow(peer,0);
  const handleAction=createApplicationActionHandler({
   legacyIntake:watchLegacyTransferIntake({read:async()=>guard.account,withLibraryAccount:async(_account,run)=>run()},()=>repo.deviceId(),guard.intake),
   deviceId:()=>repo.deviceId(),notes:{initialize:async()=>{},allIncludingDeleted:async()=>[],merge:async()=>0},notesChanged:()=>{},
  });
  const request:JsonObject={action:'syncLibrary',phase:'manifest',version:14,deviceId:peer,supportsChunkedBodies:true,supportsChangeSequences:true,changeSeqRange:{fromExclusive:0,toInclusive:3},fullSnapshot:false,rssSources:[{url:'https://example.com/rss',title:'Fixture RSS',updatedAt:10,sourceDeviceId:peer}],articleManifest:[]};
  const ack={action:'ack',phase:'applied',success:true,applied:true};
  const frames:JsonObject[]=[request,{action:'syncLibrary',phase:'articles',version:14,batchIndex:0,batchCount:1,articles:[],bodyRequests:[]},ack];
  const read=async()=>{const frame=frames.shift()!;if(frame===ack&&rollback)await guard.rollback();return frame;};
  const result=await new LibrarySyncSession({readFrame:read,writeFrame:async()=>{},close:async()=>{}},repo,{handleAction}).run();
  const rows=await f.db.query('SELECT * FROM sync_peer_state');
  const generation=(await guard.store.readState()).account?.generation;
  expect(generation??'0').toBe(rollback?'1':'0');expect(result[0]?.ack?.applied).toBe(true);
  expect(result[0]?.libraryApplied).toBe(!rollback);expect(rows).toMatchObject(rollback?[]:[{last_remote_seq_applied:3}]);
 }finally{f.sql.close();}
});

test('negotiated probe release does not complete an operation, while abort publishes a terminal event', async()=>{
 const ack={action:'ack',success:true,applied:true};
 const id='00000000-0000-0000-0000-000000000001';
 for(const phase of ['complete','abort']){
  const events:import('../../src/sync/session').SessionTransferEvent[]=[];
  const frames=[{action:'syncLibrary',phase:'probe',version:14,deviceId:'phone',syncOperationId:id,
    requestPersistentSession:true,supportsPersistentSession:true},ack,{action:'syncSession',phase},...(phase==='complete'?[ack]:[])];
  const repository={deviceId:async()=>'watch'} as LibrarySessionRepository;
  await new LibrarySyncSession({readFrame:async()=>{const frame=frames.shift();if(!frame)throw Error('EOF');return frame;},writeFrame:async()=>{},close:async()=>{}},
   repository,{onTransferEvent:event=>events.push(event)}).run();
  expect(events[0]).toMatchObject({operationId:id,phase:'probe',terminal:false});
  expect(events.filter(event=>event.terminal).map(event=>event.phase)).toEqual(phase==='abort'?['cancelled']:[]);
 }
});

test('a negotiated B2 pause ends the operation with cancellation',async()=>{
 const operationId='00000000-0000-0000-0000-000000000001';
 const events:import('../../src/sync/session').SessionTransferEvent[]=[];
 const repository={deviceId:async()=>'watch'} as LibrarySessionRepository;
 await new LibrarySyncSession({
  readFrame:async()=>({action:'syncLibraryBinary',phase:'switch'}),writeFrame:async()=>{},close:async()=>{},
 },repository,{
  initialOperationId:operationId,onTransferEvent:event=>events.push(event),
  binary:{probe:async()=>({}),accountConfirmed:async()=>{},run:async()=>{
   throw Object.assign(new Error('USER_CANCELLED'),{code:'USER_CANCELLED'});
  }},
 }).run();
 expect(events.at(-1)).toMatchObject({operationId,action:'syncLibraryBinary',phase:'cancelled',terminal:true});
});

test('the legacy resume close gives IP ownership back without closing its transport',async()=>{
 const repository={deviceId:async()=>'watch'} as LibrarySessionRepository;
 for(const negotiated of [false,true]){
  const closes:(string|undefined)[]=[];
  await new LibrarySyncSession({
   readFrame:async()=>({action:'syncLibraryResume',version:1}),writeFrame:async()=>{},
   close:async reason=>{closes.push(reason);},
  },repository,{
   initialOperationId:negotiated?'00000000-0000-0000-0000-000000000002':undefined,
   resume:{probe:async()=>({}),accountConfirmed:async()=>{},run:async(_,connection)=>connection.close()},
  }).run();
  expect(closes).toEqual([negotiated?'transfer':undefined]);
 }
});

test('the B2 handoff retains its route count when the session-control ACK is lost',async()=>{
 const op='00000000-0000-0000-0000-000000000003';
 const events:import('../../src/sync/session').SessionTransferEvent[]=[];
 const frames=[
  {action:'syncLibrary',phase:'probe',version:14,deviceId:'phone',syncOperationId:op,supportsPersistentSession:true,requestPersistentSession:true},
  {action:'ack',success:true,applied:true},
  {action:'syncSession',phase:'complete',operationResult:'applied',pendingBinaryRoutes:2},
 ];
 await new LibrarySyncSession({
  readFrame:async()=>{const frame=frames.shift();if(!frame)throw Error('EOF');return frame;},
  writeFrame:async()=>{},close:async()=>{},
 },{deviceId:async()=>'watch'} as LibrarySessionRepository,{onTransferEvent:event=>events.push(event)}).run();
 expect(events.at(-1)).toMatchObject({operationId:op,phase:'handoff:2',terminal:false});
});

test('an oversized manifest ends the identified operation and releases its probe watchdog',async()=>{
 const {libraryProgressSnapshot,updateTransferProgress,watchOperationWait,updateLibraryProgress}=await import('../../src/sync/progress');
 updateLibraryProgress({phase:'cursor'});updateLibraryProgress({phase:'complete'});
 const operationId='11111111-1111-1111-1111-111111111111';
 const frames=[
  {version:14,action:'syncLibrary',phase:'probe',deviceId:'phone',syncOperationId:operationId,requestPersistentSession:true,supportsPersistentSession:true},
  {version:14,action:'ack',success:true,applied:true},
  {version:14,action:'syncLibrary',phase:'manifest',deviceId:'phone',manifestBatchCount:513},
 ];
 let activeTimers=0,phaseAtResponse:string|undefined;
 const stop=watchOperationWait(()=>{activeTimers++;return {result:new Promise<void>(()=>{}),cancel:()=>{activeTimers--;}};});
 try{
  const results=await new LibrarySyncSession({
   readFrame:async()=>{const frame=frames.shift();if(!frame)throw Error('EOF');return frame;},
   writeFrame:async frame=>{if(frame.fatalSession)phaseAtResponse=libraryProgressSnapshot().phase;},close:async()=>{},
  },{deviceId:async()=>'watch'} as LibrarySessionRepository,{onTransferEvent:updateTransferProgress}).run();
  expect(results.at(-1)?.response.fatalSession).toBe(true);
  expect(phaseAtResponse).toBe('error');
  expect(results.at(-1)?.sessionId).toBeNumber();
  expect(libraryProgressSnapshot()).toMatchObject({operationId,stage:'failed',phase:'error'});
  expect(activeTimers).toBe(0);
 }finally{stop();}
});
