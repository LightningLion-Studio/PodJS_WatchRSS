import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {WatchAccountStore} from '../../src/account/store.ts';
import type {WatchAccountState} from '../../src/account/types.ts';
import {watchAccountBinding} from '../../src/sync/account-binding.ts';
import {createApplicationActionHandler} from '../../src/sync/application-actions.ts';
import {LibrarySyncSession,type LibrarySessionRepository} from '../../src/sync/session.ts';
import type {JsonObject} from '../../src/sync/protocol.ts';

const sha256=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const account:WatchAccountState={userId:'user-1',phoneMasked:'138****1234',installId:'private-install',
 watchDeviceToken:'private-access-token',watchRefreshToken:'private-refresh-token',tokenExpiresAtMillis:1,
 refreshTokenExpiresAtMillis:2,backendBaseUrl:'https://private.invalid',posthogHost:'',posthogProjectApiKey:'private-project',
 entitlement:{plan:'free',active:true,expiresAtMillis:0,features:[]},telemetryConfig:{anonymousEnabled:false,diagnosticsEnabled:false,sampleRate:1},updatedAtMillis:1};
const unexpected=async():Promise<never>=>{throw Error('probe must not touch library data');};
const repository:LibrarySessionRepository={deviceId:async()=>'watch',cursor:unexpected,mergeSources:unexpected,
 prepareWindow:unexpected,exportSources:unexpected,receiveArticle:unexpected,exportRequested:unexpected,
 finalizeSnapshot:unexpected,resetPeerState:unexpected,markSuccess:unexpected};

async function fixture(){
 const values=new Map<string,string>();let writes=0;
 const store=new WatchAccountStore({get:key=>values.get(key)??null,set:(key,value)=>{writes++;values.set(key,value);},remove:key=>{writes++;values.delete(key);}});
 const handler=createApplicationActionHandler({notes:{} as never,deviceId:async()=>'watch',notesChanged:()=>{},accountStore:store,accountBindingHash:sha256});
 const probe=async()=>{
  const incoming:JsonObject[]=[{version:14,action:'syncLibrary',phase:'probe'}, {action:'ack',success:true,applied:true}];
  const outgoing:JsonObject[]=[];let closed=false;
  await new LibrarySyncSession({readFrame:async()=>incoming.shift()!,writeFrame:async frame=>{outgoing.push(frame);},close:async()=>{closed=true;}},repository,{handleAction:handler}).run();
  expect(closed).toBe(true);expect(outgoing).toHaveLength(1);return outgoing[0]!;
 };
 return {store,probe,get writes(){return writes;}};
}

test('sync probe reports explicitly unbound without creating an account or touching library data',async()=>{
 const f=await fixture();expect((await f.probe()).account).toEqual({bound:false});expect(f.writes).toBe(0);
});
test('bound probe returns only SHA-256 UTF-8 identity and no tokens, phone, install or backend',async()=>{
 const f=await fixture();await f.store.save(account);const writes=f.writes;
 const reply=await f.probe();expect(reply.account).toEqual({bound:true,userIdHash:'c6c289e49e9c05b2145860387b73bcb18df43fb09a1e4a4a9713c76c88bb541b'});
 expect(JSON.stringify(reply)).not.toMatch(/user-1|private-|138\*|watchDeviceToken|watchRefreshToken|backendBaseUrl/);
 expect(f.writes).toBe(writes); // Expired access/refresh tokens still represent a bound account.
});
test('each probe rereads secure binding after logout and never caches the previous identity',async()=>{
 const f=await fixture();await f.store.save(account);const first=await f.probe();await f.store.clear();
 expect((await f.probe()).account).toEqual({bound:false});await f.store.save({...account,userId:'other'});
 expect((await f.probe()).account).not.toEqual(first.account);
});
test('no readable account port keeps legacy probe and ping shape, invalid digest never returns account data',async()=>{
 const handler=createApplicationActionHandler({notes:{} as never,deviceId:async()=>'watch',notesChanged:()=>{}});
 expect(handler.accountBinding).toBeUndefined();expect(await handler({action:'ping',nonce:'n'})).toEqual({success:true,action:'pong',nonce:'n'});
 await expect(watchAccountBinding({read:async()=>account},()=>account.watchDeviceToken)).rejects.toThrow('账号摘要校验失败');
});

for(const action of ['syncLibrary','syncBooks','syncNotes','syncNoteAsset','pullSavedItems','clearLibrary','syncDomains','syncLibraryBinary','syncLibraryResume','syncObjectsV2.open']){
 test('W4 returns a wire rejection before opening '+action+' with a retained owner',async()=>{
  const {store}=await fixture();await store.save(account);await store.clear();
  const handler=createApplicationActionHandler({accountStore:store,notes:{} as never,
   deviceId:async()=>'watch',notesChanged(){},clearLibrary:unexpected,readSavedLinks:unexpected});
  const frames:JsonObject[]=[{action,phase:'manifest',version:14}],sent:JsonObject[]=[];
  await new LibrarySyncSession({readFrame:async()=>frames.shift()!,writeFrame:async f=>{sent.push(f);},close:async()=>{}},
   repository,{handleAction:handler}).run();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({success:false,action,errorCode:'library_owner_mismatch'});
  expect(JSON.stringify(sent)).not.toMatch(/user-1|private-/);
 });
}

for(const userId of [account.userId,'other-user']){
 test('W4 retained library opens only after matching syncAccount grant: '+userId,async()=>{
  const {store}=await fixture();await store.save(account);await store.expire(account);
  const reads:string[]=[];
  const handler=createApplicationActionHandler({accountStore:store,accountBindingHash:sha256,notes:{} as never,
   deviceId:async()=>'watch',notesChanged(){},readSavedLinks:async type=>{reads.push(type);return ['item'];},
   accountUriParse:async()=>({valid:true,scheme:'https',host:'private.invalid'})});
  const ack={action:'ack',success:true,applied:true};
  const frames:JsonObject[]=[{action:'syncLibrary',phase:'probe',version:14,supportsPersistentSession:true,
   requestPersistentSession:true,supportsDomainFastPathV2:true,deviceId:'peer'},ack,
   {action:'syncAccount',account:{...account,userId}},ack,{action:'pullSavedItems',type:'favorite'},ack,
   {action:'syncSession',phase:'complete'},ack];
  const sent:JsonObject[]=[];
  await new LibrarySyncSession({readFrame:async()=>frames.shift()!,writeFrame:async f=>{sent.push(f);},close:async()=>{}},
   repository,{handleAction:handler}).run();
  expect(sent[0]).toMatchObject({account:{bound:false},supportsDomainFastPathV2:false});
  expect(sent[1]).toMatchObject({success:true,boundUserId:userId});
  if(userId===account.userId){expect(sent[2]?.success).toBe(true);expect(reads.length).toBeGreaterThan(0);}
  else {expect(sent[2]?.errorCode).toBe('library_owner_mismatch');expect(reads).toEqual([]);}
 });
}

test('W4 an unbound connection cannot inherit another connection’s rebind after probe',async()=>{
 const {store}=await fixture();await store.save(account);await store.clear();
 const handler=createApplicationActionHandler({accountStore:store,accountBindingHash:sha256,notes:{} as never,
  deviceId:async()=>'watch',notesChanged(){},readSavedLinks:unexpected});
 const frames:JsonObject[]=[{action:'syncLibrary',phase:'probe',version:14,supportsPersistentSession:true,requestPersistentSession:true},
  {action:'ack',success:true,applied:true},{action:'pullSavedItems',type:'favorite'}];
 const sent:JsonObject[]=[];
 await new LibrarySyncSession({readFrame:async()=>frames.shift()!,writeFrame:async f=>{
  sent.push(f);if(f.phase==='probe')await store.save(account);
 },close:async()=>{}},repository,{handleAction:handler}).run();
 expect(sent[0]?.account).toEqual({bound:false});
 expect(sent[1]?.errorCode).toBe('library_owner_mismatch');
});

for(const when of ['after probe','during export'])test('W4 rechecks the connection owner '+when,async()=>{
 const {store}=await fixture();await store.save(account);
 const replace=async()=>{
  await store.clear();
  const other={...account,userId:'other-user'};
  await store.save(other);
  await store.resolveLibraryOwner(other,'merge');
 };
 const handler=createApplicationActionHandler({accountStore:store,accountBindingHash:sha256,notes:{} as never,
  deviceId:async()=>'watch',notesChanged(){},readSavedLinks:async()=>{if(when==='during export')await replace();return ['private-result'];}});
 const ack={action:'ack',success:true,applied:true};
 const frames:JsonObject[]=[{action:'syncLibrary',phase:'probe',version:14,supportsPersistentSession:true,requestPersistentSession:true},
  ack,{action:'pullSavedItems',type:'favorite'},ack,{action:'syncSession',phase:'complete'},ack];
 const sent:JsonObject[]=[];
 await new LibrarySyncSession({readFrame:async()=>frames.shift()!,writeFrame:async frame=>{
  sent.push(frame);if(when==='after probe'&&frame.phase==='probe')await replace();
 },close:async()=>{}},repository,{handleAction:handler}).run();
 expect(sent[1]?.errorCode).toBe('library_owner_mismatch');
 expect(JSON.stringify(sent)).not.toContain('private-result');
});
