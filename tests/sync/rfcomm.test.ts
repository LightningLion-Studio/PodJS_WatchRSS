import {test,expect} from 'bun:test';
import {RfcommLibraryListener,HostSyncByteStream,WATCH_RSS_RFCOMM_UUID,WATCH_RSS_RFCOMM_NAME,type RfcommPorts} from '../../src/sync/rfcomm.ts';
import {encodeFrame,FrameDecoder,type JsonObject} from '../../src/sync/protocol.ts';
import type {LibrarySessionRepository} from '../../src/sync/session.ts';
const operation=<T>(value:T)=>({result:Promise.resolve(value),cancel(){}});
function setup(request:JsonObject={action:'syncLibrary',phase:'probe',version:14},followup?:JsonObject|JsonObject[]){
 const ack={action:'ack',success:true,phase:'applied',applied:true};
 const actions=followup?(Array.isArray(followup)?followup:[followup]):[];
 const chunks=[request,ack,...actions.flatMap(action=>[action,ack])].map(frame=>encodeFrame(frame));let offset=0;const closed=new Set<string>(),listenCalls:unknown[]=[],sent:JsonObject[]=[],decoder=new FrameDecoder();
 const ports:RfcommPorts={radio:{requestPermission:()=>operation("granted" as const),status:async()=>({available:true,permission:'granted',enabled:true}),listen:(name,uuid)=>{listenCalls.push([name,uuid]);return operation({id:'listener-1'});},accept:()=>operation({id:'stream-1',remoteName:'Phone',remoteAddress:'fixture'}),close:async id=>{closed.add(id);return {closed:true};}},streams:{read:(_id,max)=>{const head=chunks[0];if(!head)return operation({eof:true,dataBase64:''});const bytes=head.slice(offset,offset+Math.min(max,7));offset+=bytes.length;if(offset===head.length){chunks.shift();offset=0;}return operation({eof:false,dataBase64:Buffer.from(bytes).toString('base64')});},write:(_id,bytes)=>{sent.push(...decoder.push(bytes));return operation({written:bytes.length});},close:async id=>{closed.add(id);return {closed:true};}}};
 const repository={deviceId:async()=>'watch'} as LibrarySessionRepository;return {ports,closed,listenCalls,sent,listener:new RfcommLibraryListener(repository,ports)};
}
test('RFCOMM native identity carries a full probe session over fragmented byte reads',async()=>{const f=setup();const results=await f.listener.start();expect(f.listenCalls).toEqual([[WATCH_RSS_RFCOMM_NAME,WATCH_RSS_RFCOMM_UUID]]);expect(results).toHaveLength(1);expect(f.sent[0]).toMatchObject({success:true,action:'syncLibrary',phase:'probe',deviceId:'watch'});expect(f.closed).toEqual(new Set(['listener-1','stream-1']));});
test('stop while accepting cancels the host request and closes the listener',async()=>{const f=setup();let cancelled=false;let pendingReject:(error:Error)=>void=()=>{};let accepting!:()=>void;const ready=new Promise<void>(r=>accepting=r);f.ports.radio.accept=()=>{accepting();return {result:new Promise((_r,reject)=>pendingReject=reject),cancel(){cancelled=true;pendingReject(new Error('cancelled'));}};};const running=f.listener.start();await ready;f.listener.stop();await expect(running).rejects.toThrow('cancelled');expect(cancelled).toBe(true);expect(f.closed.has('listener-1')).toBe(true);});
test('stop during peer notification closes the accepted stream before running protocol work',async()=>{const f=setup();await expect(f.listener.start({onPeer:()=>f.listener.stop()})).rejects.toThrow('cancelled');expect(f.sent).toEqual([]);expect(f.closed).toEqual(new Set(['listener-1','stream-1']));});
test('permission failure opens no listener and simultaneous start is rejected',async()=>{const f=setup();f.ports.radio.status=async()=>({available:true,permission:'required',enabled:false});const first=f.listener.start();await expect(f.listener.start()).rejects.toThrow('already active');await expect(first).rejects.toThrow('权限');expect(f.listenCalls).toEqual([]);});
test('host stream checks complete write counts and makes close idempotent',async()=>{let closed=0;const f=setup();f.ports.streams.write=()=>operation({written:1});f.ports.streams.close=async()=>{closed++;return {closed:true};};const stream=new HostSyncByteStream('s',f.ports.streams);await expect(stream.write(new Uint8Array([1,2]))).rejects.toThrow('Incomplete');await stream.close();await stream.close();expect(closed).toBe(1);await expect(stream.read(1,10)).rejects.toThrow('closed');});
test('debug timeout overrides the default accept deadline',async()=>{const f=setup();const accept=f.ports.radio.accept;let timeout=0;f.ports.radio.accept=(id,ms)=>{timeout=ms??0;return accept(id,ms);};await f.listener.start({acceptTimeoutMs:4321});expect(timeout).toBe(4321);});

import {foregroundRequestFilter} from '../../src/sync/action-policy.ts';
test('RFCOMM automatic denies extra actions while active listener default allows them',async()=>{
 for(const filterRequest of [foregroundRequestFilter,undefined]){
  const f=setup({action:'pullDebugLog'});let handled=0;
  await f.listener.start({filterRequest,handleAction:async()=>{handled++;return {success:true,action:'pullDebugLog'};}});
  expect(f.sent[0]?.success).toBe(!filterRequest);expect(handled).toBe(filterRequest?0:1);
 }
});

import {LocalTransferActivity} from '../../src/sync/local-transfer';
import {CloudForegroundExecution} from '../../src/cloud/execution';
import {WatchCloudScheduler} from '../../src/cloud/scheduler';
const settle=async()=>{for(let i=0;i<40;i++)await Promise.resolve();};
test('passive RFCOMM listen/120s accept timeout never holds the cloud pause; only a decoded request fences it',async()=>{
 const activity=new LocalTransferActivity(),execution=new CloudForegroundExecution(true),events:boolean[]=[];
 activity.subscribe(active=>{events.push(active);execution.foreground(!active);});
 // Three consecutive automatic accepts time out, while the same cloud run is valid.
 const check=execution.begin();
 for(let i=0;i<3;i++){const f=setup();let reject!:(e:Error)=>void,accepting!:()=>void;const ready=new Promise<void>(resolve=>accepting=resolve);
  f.ports.radio.accept=()=>{accepting();return {result:new Promise((_r,r)=>reject=r),cancel(){reject(Error('cancelled'));}};};
  const run=f.listener.start({acquireSession:()=>activity.acquire()});await ready;check();expect(activity.active).toBe(false);reject(Error('accept timeout 120000'));await expect(run).rejects.toThrow('timeout');check();
 }
 expect(events).toEqual([]);
 const f=setup(),write=f.ports.streams.write;let finish!:()=>void,writing!:()=>void;const ready=new Promise<void>(r=>writing=r),wait=new Promise<void>(r=>finish=r);
 f.ports.streams.write=(...args)=>{const result=write(...args);writing();return {result:wait.then(()=>result.result),cancel(){finish();}};};
 const run=f.listener.start({acquireSession:()=>activity.acquire()});await ready;
 expect(activity.active).toBe(true);expect(check).toThrow('cloud_sync_suspended');finish();await run;expect(activity.active).toBe(false);expect(events).toEqual([true,false]);execution.begin()();expect(check).toThrow('cloud_sync_suspended');
});
test('a real decoded local session resumes the interrupted manual cloud run on close, also on protocol failure',async()=>{
 for(const failed of [false,true]){const activity=new LocalTransferActivity(),execution=new CloudForegroundExecution(true),f=setup(),write=f.ports.streams.write;
  let finishCloud!:(success:boolean)=>void,finishLocal!:()=>void,writing!:()=>void,calls=0;const ready=new Promise<void>(r=>writing=r),localWait=new Promise<void>(r=>finishLocal=r);
  const scheduler=new WatchCloudScheduler({sync:async()=>{calls++;return calls===1?new Promise<boolean>(r=>finishCloud=r):true;},now:()=>0,delay:()=>()=>{},scheduleWorker:async()=>{},cancelWorker:async()=>{}},{require(){}});
  activity.subscribe(active=>{execution.foreground(!active);scheduler.hold(active);});
  const cloud=scheduler.manual('all');await settle();const check=execution.begin();
  f.ports.streams.write=(...args)=>{const result=write(...args);writing();return {result:localWait.then(()=>{if(failed)throw Error('peer disconnected');return result.result;}),cancel(){finishLocal();}};};
  const local=f.listener.start({acquireSession:()=>activity.acquire()});const outcome=local.catch(e=>e);await ready;expect(check).toThrow('cloud_sync_suspended');finishCloud(false);await cloud;await settle();expect(calls).toBe(1);scheduler.foreground(true);expect(calls).toBe(1);finishLocal();const result=await outcome;if(failed)expect(String(result)).toContain('peer disconnected');await settle();expect(activity.active).toBe(false);expect(calls).toBe(2);scheduler.dispose();
 }
});

test('B2 handoff uses the returned host handle and honors a racing close',async()=>{
 const f=setup(),handles:string[]=[];
 f.ports.streams.claim=id=>{handles.push(id);return operation({id:'new-owner'});};
 f.ports.streams.read=id=>{handles.push(id);return operation({eof:true,dataBase64:''});};
 const spools:unknown[][]=[];
 f.ports.streams.spool=(id,size,timeout,idle)=>{
  spools.push([id,size,timeout,idle]);
  return operation({path:'fixture',size});
 };
 const stream=new HostSyncByteStream('original',f.ports.streams);
 expect(await stream.spool!(64,30.5,20)).toEqual({path:'fixture',size:64});
 await stream.claimBinary();
 expect(await stream.spool!(32,10,5)).toEqual({path:'fixture',size:32});
 expect(await stream.read(1,10)).toBeNull();
 await stream.close();
 expect(spools).toEqual([['original',64,30,20],['new-owner',32,10,5]]);
 expect(handles).toEqual(['original','new-owner']);
 expect(f.closed.has('new-owner')).toBe(true);
 let finish!:(v:{id:string})=>void;
 f.ports.streams.claim=()=>({result:new Promise(resolve=>{finish=resolve;}),cancel(){}});
 const late=new HostSyncByteStream('closing',f.ports.streams);
 const claim=late.claimBinary();
 await late.close();
 finish({id:'late-owner'});
 await expect(claim).rejects.toThrow('AUTH_REVOKED');
 expect(f.closed.has('closing')).toBe(true);
});

test('RFCOMM selects WRB3 only for a mutually supported probe and detaches after the applied ACK', async () => {
 const cap = {version:3,framing:'WRB3',maxChunkWireBytes:65616};
 for (const offered of [undefined, cap]) {
  const f = setup({action:'syncLibrary',phase:'probe',version:14,...(offered?{syncV3:offered}:{})});
  let handedOff = false;
  const result = await f.listener.start({wrb3:async()=>async stream=>{
   expect(f.sent[0].syncV3).toEqual(cap);
   expect(await stream.read(1,100)).toBeNull();
   handedOff = true;
  }});
  expect(handedOff).toBe(!!offered);
  expect(result[0].ack?.applied).toBe(true);
  expect(f.sent[0].syncV3).toEqual(offered);
  expect(f.closed).toEqual(new Set(['listener-1','stream-1']));
 }
});

test('cache-only WRB3 offer leaves book sync on the legacy connection',async()=>{
 const f=setup({
  action:'syncLibrary',phase:'probe',version:14,deviceId:'old-phone',
  supportsBookSyncV1:true,supportsPersistentSession:true,requestPersistentSession:true,
  syncV3:{version:3,framing:'WRB3',maxChunkWireBytes:65616},
 },{action:'syncSession',phase:'complete',version:14});
 await f.listener.start({capabilities:{supportsBookSyncV1:true}});
 expect(f.sent[0]).toMatchObject({success:true,supportsBookSyncV1:true,persistentSessionAccepted:true});
 expect(f.sent[0]).not.toHaveProperty('syncV3');
 expect(f.sent[1]).toMatchObject({success:true,action:'syncSession',phase:'complete'});
});

test('optional BLE cloud decisions intersect the peer probe capabilities',async()=>{
 for(const [local,remote] of [[false,true],[true,false],[true,true]] as const){
  const f=setup({
   action:'syncLibrary',phase:'probe',version:14,deviceId:'phone',
   ...(remote?{
    supportsNotePartsV1:true,supportsLegacyChunkResumeV1:true,
    syncOperationId:'ed744ffe-d8f3-4ab8-932b-ad53fbf9acba',
   }:{}),
  });
  let reads=0;
  await f.listener.start({
   capabilities:{supportsNotePartsV1:true,supportsLegacyChunkResumeV1:true},
   readBleFeatures:()=>{reads++;return {noteParts:local,chunkResume:local,syncOperation:local};},
  });
  expect(reads).toBe(remote?1:0);
  for(const capability of ['supportsNotePartsV1','supportsLegacyChunkResumeV1','supportsSyncOperationV1']){
   expect(f.sent[0]?.[capability]===true).toBe(local&&remote);
  }
 }
});

test('plain RFCOMM session summaries discard book bodies in both directions',async()=>{
 const base={action:'syncBooks',deviceId:'phone',version:1,bookId:'a'.repeat(64)};
 const secret='Qk9EWQ==';
 const f=setup({
  action:'syncLibrary',phase:'probe',version:14,deviceId:'phone',
  supportsPersistentSession:true,requestPersistentSession:true,supportsBookSyncV1:true,
 },[{...base,phase:'body',dataBase64:secret,chunkIndex:0},
  {...base,phase:'body',dataBase64:secret,chunkIndex:1},
  {...base,phase:'pull',chunkIndex:0},
  {action:'syncSession',phase:'complete',version:14}]);
 const summaries:unknown[]=[];
 const result=await f.listener.start({
  capabilities:{supportsBookSyncV1:true},
  readBleFeatures:()=>({noteParts:false,chunkResume:false,syncOperation:false}),
  handleAction:async request=>request.phase==='pull'?{...base,phase:'body',success:true,dataBase64:secret}:
   {...base,phase:'body',success:true,complete:request.chunkIndex===1},
  onActionCompleted:value=>summaries.push(value),
 });
 expect(f.sent.some(reply=>reply.dataBase64===secret)).toBe(true);
 expect(result.filter(entry=>entry.request.action==='syncBooks')).toHaveLength(1);
 expect(JSON.stringify(result)).not.toContain(secret);
 expect(JSON.stringify(summaries)).not.toContain(secret);
});

test('reader resume flags cannot bypass the connection probe',async()=>{
 const base={action:'syncReader',version:1,deviceId:'phone'};
 const f=setup({
  action:'syncLibrary',phase:'probe',version:14,deviceId:'phone',
  supportsPersistentSession:true,requestPersistentSession:true,
 },[{...base,phase:'pushResource',supportsLegacyChunkResumeV1:true},
  {...base,phase:'missingResourceChunks'},
  {action:'syncSession',phase:'complete',version:14}]);
 let handled=0;
 await f.listener.start({
  capabilities:{supportsLegacyChunkResumeV1:true},
  readBleFeatures:()=>({noteParts:false,chunkResume:true,syncOperation:false}),
  handleAction:async()=>{handled++;return {success:true};},
 });
 expect(handled).toBe(0);
 expect(f.sent.slice(1,3).map(frame=>frame.errorCode)).toEqual([
  'legacy_chunk_resume_not_negotiated','legacy_chunk_resume_not_negotiated',
 ]);
});

test('a background configuration change takes effect on the next connection',async()=>{
 const request={action:'syncLibrary',phase:'probe',version:14,deviceId:'phone',
  supportsPersistentSession:true,requestPersistentSession:true,supportsNotePartsV1:true};
 const complete={action:'syncSession',phase:'complete',version:14};
 let cached=false,reads=0;
 const options={
  capabilities:{supportsNotePartsV1:true},
  readBleFeatures:()=>{reads++;return {noteParts:cached,chunkResume:false,syncOperation:false};},
 };
 const first=setup(request,[request,complete]);
 const write=first.ports.streams.write;
 first.ports.streams.write=(id,bytes)=>{
  const result=write(id,bytes);
  if(first.sent.length===1)cached=true;
  return result;
 };
 await first.listener.start(options);
 expect(first.sent.slice(0,2).map(reply=>reply.supportsNotePartsV1===true)).toEqual([false,false]);
 expect(reads).toBe(2);
 const next=setup(request,complete);
 await next.listener.start(options);
 expect(next.sent[0]?.supportsNotePartsV1).toBe(true);
 expect(reads).toBe(3);
});

test('the ordinary book action receives the streaming gate only after mutual chunk-resume negotiation',async()=>{
 for(const [local,remote] of [[false,true],[true,false],[true,true]] as const){
  const f=setup({
   action:'syncLibrary',phase:'probe',version:14,deviceId:'phone',
   supportsBookSyncV1:true,...(remote?{supportsLegacyChunkResumeV1:true}:{}),
   supportsPersistentSession:true,requestPersistentSession:true,
  },[{action:'syncBooks',phase:'body',version:1,deviceId:'phone'},
   {action:'syncSession',phase:'complete',version:14}]);
  let enabled:boolean|undefined;
  await f.listener.start({
   capabilities:{supportsBookSyncV1:true,supportsLegacyChunkResumeV1:true},
   readBleFeatures:()=>({noteParts:false,chunkResume:local,syncOperation:false}),
   handleAction:async(_request,_diag,context)=>{
    enabled=context?.legacyChunkResume?.();
    return {success:true,complete:true};
   },
  });
  expect(enabled).toBe(local&&remote);
 }
});
