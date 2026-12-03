import {test,expect} from 'bun:test';
import {ResumeApplicationService} from '../../src/sync/library-resume/host';
import {WatchAccountStore} from '../../src/account/store';
import {fixture,frames,vectors,nonce} from '../helpers/library-resume-fixture';
import {VerifiedChunkStore} from '@podjs/framework/verified-chunk-store';
import type {Row} from '../../src/sync/library-resume/wire';
function service(f:Awaited<ReturnType<typeof fixture>>,options:{permission?:boolean;old?:boolean}={}){const values=new Map<string,string>(),account=new WatchAccountStore({get:k=>values.get(k)??null,set:(k,v)=>{values.set(k,v);},remove:k=>{values.delete(k);}}),p={store:f.store,chunks:options.old?new VerifiedChunkStore(async()=>{throw Error('unsupported');}):f.chunks,account,repository:async()=>f.repository,randomId:async()=>nonce(),localPermission:()=>options.permission!==false,readFile:async()=>new Uint8Array()};return new ResumeApplicationService(p);}
test('C readiness omits capability for old runtime, revoked local permission and old phone',async()=>{const f=await fixture();try{const context={session:{}};for(const options of [{old:true},{permission:false}])expect(await service(f,options).probe({supportedLibraryResumeVersions:[1],deviceId:vectors.phoneDeviceId},context)).toEqual({});expect(await service(f).probe({deviceId:vectors.phoneDeviceId},context)).toEqual({});const ready=await service(f).probe({supportedLibraryResumeVersions:[1],deviceId:vectors.phoneDeviceId},context);const kinds=(ready.libraryResume as {kinds:{kind:string}[]}).kinds.map(k=>k.kind);expect(kinds).toEqual(['articleBody','articleMetadata','rssSource']);expect(kinds).not.toContain('readerMetadata');}finally{f.sql.close();}});
test('C without the account ACK returns an ACCOUNT stop error instead of transport EOF',async()=>{const f=await fixture();try{const svc=service(f),context={session:{}};await svc.probe({supportedLibraryResumeVersions:[1],deviceId:vectors.phoneDeviceId},context);const pair=frames(),request=vectors.requests[0]!.frame as unknown as Row;await expect(svc.run(request,pair.watch,context)).rejects.toThrow('ACCOUNT_REQUIRED');const answer=await pair.phone.readFrame(100);expect(answer.error).toMatchObject({code:'ACCOUNT_REQUIRED',class:'ACCOUNT',retryable:false,recovery:'STOP'});await pair.close();}finally{f.sql.close();}});

test('a negotiated resume expires while waiting for the account lease before collection',async()=>{
 const f=await fixture();
 const user='resume-owner';
 const account=new WatchAccountStore({get:()=>JSON.stringify({userId:user,backendBaseUrl:'https://fixture.invalid',watchDeviceToken:'fixture'}),set:()=>{},remove:()=>{}});
 let release!:()=>void,entered!:()=>void,expire!:()=>void;
 const holding=new Promise<void>(resolve=>{release=resolve;});
 const collecting=new Promise<void>(resolve=>{entered=resolve;});
 const original=account.withLibraryAccount.bind(account);
 account.withLibraryAccount=(expected,run)=>{entered();return holding.then(()=>original(expected,run));};
 const svc=new ResumeApplicationService({store:f.store,chunks:f.chunks,account,repository:async()=>f.repository,randomId:async()=>nonce(),
  localPermission:()=>true,readFile:async()=>new Uint8Array(),
  sleep:()=>({result:new Promise<void>(resolve=>{expire=resolve;}),cancel:()=>{}})});
 const context={session:{},operationId:()=> 'op'};
 const pair=frames();
 try{
  await svc.probe({supportedLibraryResumeVersions:[1],deviceId:vectors.phoneDeviceId},context);
  await svc.accountConfirmed({account:{userId:user}},context);
  const running=svc.run(vectors.requests[0]!.frame as unknown as Row,pair.watch,context).then(()=>null,error=>error);
  await collecting;
  expire();
  expect(String(await running)).toContain('library_resume_inbound_request_timeout');
  await expect(pair.phone.readFrame(20)).rejects.toThrow();
 }finally{release();await pair.close();f.sql.close();}
});
