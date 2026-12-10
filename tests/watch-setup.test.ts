import {WatchAccountStore} from '../src/account/store';
import {accountStatusSnapshot} from '../src/account/status';
import {parseAccountSyncRequest} from '../src/sync/account-actions';
import {CloudRequestError} from '../src/cloud/bootstrap-client';
import {test,expect} from 'bun:test';
import {createHmac} from 'node:crypto';
import {WatchSetupHandler,type SetupPorts} from '../src/onboarding/watch-setup';
import fixtureData from './cloud/fixtures/setup-shape.json';
const {userId,deviceId,installId}=fixtureData;
const prepare=fixtureData.exchanges[0].request,configure=fixtureData.exchanges[1].request,key=fixtureData.exchanges[2].request;
function fixture(){let saved:any=null,active=true,failSave=false,approved=true,ready=false,keys=0;const calls:string[]=[];const p:SetupPorts={checkSession:async()=>{},deviceId,installId,now:()=>fixtureData.now,active:()=>active,pairing:{sessionId:fixtureData.pairing.sessionId,secret:new Uint8Array(Buffer.from(fixtureData.pairing.secretBase64,'base64'))},crypto:{hmac:async(k,b)=>createHmac('sha256',k).update(b).digest('hex')},confirm:async()=>approved,readAccount:async()=>saved,saveAccount:async state=>{if(failSave)throw Error('quota');saved=state;calls.push('save');},registerSelf:async()=>{calls.push('register');},publicKey:async()=>fixtureData.exchanges[0].response.publicKeySpki!,verifiedReady:async()=>ready,currentKeyVersion:async()=>ready?3:0,trust:async()=>fixtureData.trust,acceptDelivery:async()=>{keys++;ready=true;},parseBackend:async()=>({valid:true,scheme:'https',host:'sly-data-plane.watchrss.cn'})};return{ports:p,handler:new WatchSetupHandler(p),calls,setAccount:(state:any)=>{saved=state;},setReady:(r:boolean)=>{ready=r;},deny:()=>{approved=false;},deactivate:()=>{active=false;},failSave:()=>{failSave=true;},saved:()=>saved,keys:()=>keys};}
test('v2 confirmation, save and self-registration precede a free-account bound receipt',async()=>{const f=fixture();await expect(f.handler.handle(configure)).rejects.toThrow();await f.handler.handle(prepare);await expect(f.handler.handle(configure)).resolves.toMatchObject({bound:true,userId});expect(f.calls).toEqual(['save','register']);await expect(f.handler.handle({action:'finish',cloudReady:false})).resolves.toMatchObject({cloudReady:false});await expect(f.handler.handle({action:'finish',cloudReady:true})).rejects.toThrow();});
test('cross-account binding, denial, save failure and cancelled lifecycle never acknowledge success',async()=>{const other=fixture();other.setAccount({userId:'different'});await expect(other.handler.handle(prepare)).rejects.toThrow();const denied=fixture();denied.deny();await denied.handler.handle(prepare);await expect(denied.handler.handle(configure)).rejects.toThrow();const quota=fixture();await quota.handler.handle(prepare);quota.failSave();await expect(quota.handler.handle(configure)).rejects.toThrow();expect(quota.calls).toEqual([]);const closed=fixture();closed.deactivate();await expect(closed.handler.handle(prepare)).rejects.toThrow();});
test('authenticated batch is bound to the account; a legacy single envelope cannot authorize cloud',async()=>{const f=fixture();await f.handler.handle(prepare);await f.handler.handle(configure);await expect(f.handler.handle({...key,userId:'other'})).rejects.toThrow();await expect(f.handler.handle({action:'key',userId,envelope:{keyVersion:1}})).rejects.toThrow('client_upgrade_required');expect(f.keys()).toBe(0);await expect(f.handler.handle(key)).resolves.toMatchObject({cloudReady:true,keyVersion:3});await expect(f.handler.handle({action:'finish',cloudReady:true})).resolves.toMatchObject({cloudReady:true});});
test('leaving during local SAS confirmation cannot advance binding',async()=>{const f=fixture();let accept!:(v:boolean)=>void;f.ports.confirm=()=>new Promise(r=>{accept=r;});await f.handler.handle(prepare);const result=f.handler.handle(configure);for(let i=0;i<20&&!accept;i++)await Promise.resolve();f.deactivate();accept(true);await expect(result).rejects.toThrow();expect(f.saved()).toBeNull();});
test('re-pairing uses verified trust readiness and never a version hint',async()=>{const f=fixture();f.setReady(true);await f.handler.handle(prepare);await expect(f.handler.handle(configure)).resolves.toMatchObject({bound:true,cloudReady:true});expect(f.keys()).toBe(0);});
test('unverified persisted material cannot fabricate readiness on finish',async()=>{const f=fixture();f.ports.currentKeyVersion=async()=>99;await f.handler.handle(prepare);await f.handler.handle(configure);await expect(f.handler.handle({action:'finish',cloudReady:true})).rejects.toThrow('waiting_approval');});
test('leaving during verified authorization lookup suppresses receipt',async()=>{const f=fixture();let complete!:(v:boolean)=>void;f.ports.verifiedReady=()=>new Promise(r=>{complete=r;});await f.handler.handle(prepare);const result=f.handler.handle(configure);for(let i=0;i<30&&!complete;i++)await Promise.resolve();f.deactivate();complete(true);await expect(result).rejects.toThrow();});

test('a free account can configure and finish when cloud bootstrap denies access',async()=>{
 const f=fixture();
 const denied=async()=>{throw new CloudRequestError(403,'cloud_not_readable');};
 f.ports.registerSelf=denied;
 f.ports.verifiedReady=denied;
 await f.handler.handle(prepare);
 const receipt=await f.handler.handle(configure);
 expect(f.saved()?.userId).toBe(userId);
 expect(receipt).toMatchObject({success:true,bound:true,cloudReady:false,cloudErrorCode:'cloud_not_readable'});
 await expect(f.handler.handle({action:'finish',cloudReady:false})).resolves.toMatchObject({success:true,cloudReady:false});
 await expect(f.handler.handle({action:'finish',cloudReady:true})).rejects.toThrow();
});

test('readiness failure after self-registration preserves only the current binding',async()=>{
 const f=fixture();
 f.ports.verifiedReady=async()=>{throw new CloudRequestError(403,'cloud_not_readable');};
 await f.handler.handle(prepare);
 await expect(f.handler.handle(configure)).resolves.toMatchObject({bound:true,cloudReady:false,cloudErrorCode:'cloud_not_readable'});
 f.setAccount(null);
 await expect(f.handler.handle({action:'finish',cloudReady:false})).rejects.toThrow('account_changed');
 const changed=fixture();
 changed.ports.registerSelf=async()=>{changed.setAccount(null);throw Error('account_changed');};
 await changed.handler.handle(prepare);
 await expect(changed.handler.handle(configure)).rejects.toThrow('account_changed');
});

for(const client of ['mini-program','phone'] as const){
 test(client+' can pair after logout without taking ownership of the previous local library',async()=>{
  const {ports}=fixture();
  const values=new Map<string,string>();
  const store=new WatchAccountStore({
   get:key=>values.get(key)??null,
   set:(key,value)=>{values.set(key,value);},
   remove:key=>{values.delete(key);},
  });
  const target=await parseAccountSyncRequest(configure,ports.parseBackend);
  const previous={...target,userId:'11111111-1111-4111-8111-111111111111'};
  await store.save(previous);
  await store.clear();
  expect(accountStatusSnapshot(await store.read())).toBeNull();
  const oldOwner=JSON.stringify([previous.backendBaseUrl,previous.userId]);
  expect(values.get('watchrss.library.owner')).toBe(oldOwner);

  const pairingPorts={
   ...ports,messageSequenceMax:255,
   readAccount:()=>store.read(),saveAccount:(state:typeof target)=>store.save(state),
   // Reproduce the owner lookup supplied by the affected pairing host.
   libraryOwnerConflict:async(id:string)=>values.get('watchrss.library.owner')!==JSON.stringify([target.backendBaseUrl,id]),
  };
  const handler=new WatchSetupHandler(pairingPorts);
  if(client==='phone'){
   expect(await handler.handle({...prepare,pairingUxVersion:1})).toMatchObject({success:true,accountConflict:false});
   await handler.handle({action:'pairingStatus',userId,decision:'confirmed'});
  }else{
   expect(await handler.handle(prepare)).toMatchObject({success:true});
  }
  expect(await handler.handle(configure)).toMatchObject({success:true,bound:true,userId});
  expect((await store.read())?.userId).toBe(userId);
  await expect(store.ensureLibraryOwner(target,async()=>true)).rejects.toThrow('library_owner_mismatch');
  expect(values.get('watchrss.library.owner')).toBe(oldOwner);
 });
}
