import {WatchAccountStore} from '../src/account/store';
import {parseAccountSyncRequest} from '../src/sync/account-actions';
import {replacePairingAccount,releaseByPossession} from '../src/account/pairing-release';
import {createHash} from 'node:crypto';

import {test,expect} from 'bun:test';
import {createHmac} from 'node:crypto';
import {WatchSetupHandler,type SetupPorts} from '../src/onboarding/watch-setup';
import setup from './cloud/fixtures/setup-shape.json';
import vectors from './cloud/fixtures/pairing-ux-v1.json';
const deferred=<T>()=>{let resolve!:(value:T)=>void;const result=new Promise<T>(yes=>{resolve=yes;});return{resolve,result};};
function fixture(options:{old?:boolean;budget?:number;replace?:boolean}={}){
 const confirmation=deferred<boolean>(),events:string[]=[],states:any[]=[];let active=true,now=setup.now,account:any=options.old?{userId:'11111111-1111-4111-8111-111111111111'}:null,key=String(setup.exchanges[0]!.response.publicKeySpki);
 const p:SetupPorts={deviceId:setup.deviceId,installId:setup.installId,messageSequenceMax:options.budget??255,ownershipReleaseV1:options.replace??false,confirmationChanged:(s,c)=>states.push({...s,accountConflict:c}),now:()=>now,active:()=>active,pairing:{sessionId:setup.pairing.sessionId,secret:Buffer.from(setup.pairing.secretBase64,'base64')},crypto:{hmac:async(k,b)=>createHmac('sha256',k).update(b).digest('hex')},confirm:async()=>{events.push('sas');return confirmation.result;},readAccount:async()=>account,saveAccount:async a=>{events.push('save');account=a;},checkSession:async()=>{events.push('check');},registerSelf:async()=>{events.push('register');},publicKey:async()=>key,verifiedReady:async()=>false,currentKeyVersion:async()=>0,trust:async()=>setup.trust,acceptDelivery:async()=>{events.push('key');},parseBackend:async()=>({valid:true,scheme:'https',host:'sly-data-plane.watchrss.cn'})};
 if(options.replace)p.replaceAccount=async t=>{t.check();events.push('replace');account=null;return{released:true,cleared:true};};
 const handler=new WatchSetupHandler(p),status=(decision='pending')=>handler.handle({action:'pairingStatus',userId:setup.userId,decision});
 return{handler,p,events,states,status,agree:async()=>{confirmation.resolve(true);await Promise.resolve();await Promise.resolve();},decline:async()=>{confirmation.resolve(false);await Promise.resolve();await Promise.resolve();},cancel:()=>{active=false;},setNow:(n:number)=>now=n,key:(s:string)=>key=s};
}
const configure=setup.exchanges[1]!.request;
test('production handler matches shared UX prepare JSON and sends no credential material',async()=>{const f=fixture();expect(await f.handler.handle(vectors.prepare)).toEqual(vectors.prepareResponse);expect(f.events).toEqual(['sas']);expect(JSON.stringify(vectors.prepareResponse)).not.toMatch(/watchAccessToken|watchRefreshToken|wrappedKeyBase64/);});
for(const watchFirst of [false,true])test(`UX both-confirmed gate: ${watchFirst?'watch':'phone'} first`,async()=>{
 const f=fixture();await f.handler.handle(vectors.prepare);
 if(watchFirst)await f.agree();else expect((await f.status('confirmed')).confirmation).toEqual({phone:'confirmed',watch:'pending'});
 await expect(f.handler.handle(configure)).rejects.toThrow('pairing_confirmation_required');expect(f.events).toEqual(['sas']);
 if(watchFirst)await f.status('confirmed');else await f.agree();
 expect((await f.status()).confirmation).toEqual({phone:'confirmed',watch:'confirmed'});
 const result=await f.handler.handle(configure);expect(result).toEqual(setup.exchanges[1]!.response);expect(f.events).toEqual(['sas','check','save','register']);
});
for(const actor of ['phone','watch'] as const)test(`UX ${actor} mismatch is terminal and writes no account/key`,async()=>{
 const f=fixture();await f.handler.handle(vectors.prepare);if(actor==='watch')await f.decline();const response=await f.status(actor==='phone'?'rejected':'confirmed');expect(response).toMatchObject({success:false,errorCode:'pairing_rejected'});
 await expect(f.handler.handle(configure)).rejects.toThrow('pairing_confirmation_required');await expect(f.handler.handle({action:'key',userId:setup.userId})).rejects.toThrow();expect(f.events).toEqual(['sas']);
});
test('UX no server budget never advertises consent or accepts a configure',async()=>{const f=fixture({budget:15});const response=await f.handler.handle(vectors.prepare);expect(response.capabilities).toEqual({pairingConfirmV1:false,pairingReplaceAccountV1:false});expect(response).not.toHaveProperty('messageSequenceMax');await f.agree();await expect(f.handler.handle(configure)).rejects.toThrow('pairing_upgrade_required');expect(f.events).toEqual(['sas']);});
test('UX deadline and cancellation reject late confirmations without writes',async()=>{for(const reason of ['timeout','cancel']){const f=fixture();await f.handler.handle(vectors.prepare);if(reason==='timeout')f.setNow(setup.now+90000);else f.cancel();await expect(f.status('confirmed')).rejects.toThrow();await f.agree();await expect(f.handler.handle(configure)).rejects.toThrow();expect(f.events).toEqual(['sas']);}});
test('UX old account displays SAS and conflict; no silent account replacement',async()=>{const f=fixture({old:true,replace:true});expect(await f.handler.handle(vectors.prepare)).toMatchObject({success:true,accountConflict:true});await f.agree();await f.status('confirmed');await expect(f.handler.handle(configure)).rejects.toThrow('pairing_replacement_required');await expect(f.handler.handle({action:'replaceAccount',userId:setup.userId,confirmClearLocal:false})).rejects.toThrow('pairing_clear_consent_required');expect(f.events).toEqual(['sas']);});
test('UX replacement is consented, identity-preserving and idempotent in the same session',async()=>{const f=fixture({old:true,replace:true});await f.handler.handle(vectors.prepare);await expect(f.handler.handle({action:'replaceAccount',userId:setup.userId,confirmClearLocal:true})).rejects.toThrow('pairing_confirmation_required');await f.agree();await f.status('confirmed');const request={action:'replaceAccount',userId:setup.userId,confirmClearLocal:true},receipt=await f.handler.handle(request);expect(receipt).toMatchObject({success:true,released:true,cleared:true,userId:setup.userId,deviceId:setup.deviceId,installId:setup.installId,publicKeySpki:vectors.prepareResponse.publicKeySpki});expect(await f.handler.handle(request)).toEqual(receipt);expect(f.events.filter(x=>x==='replace')).toHaveLength(1);await f.handler.handle(configure);expect(f.events.slice(-3)).toEqual(['check','save','register']);});
test('UX replacement capability stays false without the real policy and prevents local wipe',async()=>{const f=fixture({old:true});await f.handler.handle(vectors.prepare);await f.agree();await f.status('confirmed');await expect(f.handler.handle({action:'replaceAccount',userId:setup.userId,confirmClearLocal:true})).rejects.toThrow('pairing_replacement_unavailable');expect(f.events).toEqual(['sas']);});
test('UX changed SPKI cannot continue with the old SAS or accept credentials',async()=>{const f=fixture({replace:true});await f.handler.handle(vectors.prepare);await f.agree();await f.status('confirmed');f.p.replaceAccount=async()=>{f.key('changed');return{released:true,cleared:true};};await expect(f.handler.handle({action:'replaceAccount',userId:setup.userId,confirmClearLocal:true})).rejects.toThrow('pairing_identity_changed');await expect(f.handler.handle(configure)).rejects.toThrow('pairing_identity_changed');expect(f.events).not.toContain('save');});

import wire from './cloud/fixtures/pairing-ux-wire-v1.json';
import {pairingContext} from '../src/ui/mini-program-pairing';
test('phone-owned public vectors match actual watch prepare/status/rejection/replacement and SAS',async()=>{
 const descriptor=JSON.parse(Buffer.from(wire.qr.slice(10),'base64url').toString()),plaintext=(name:string)=>JSON.parse(wire.vectors.find(v=>v.name===name)!.plaintext);
 const make=(replace=false)=>{const f=fixture({replace});f.p.deviceId=descriptor.deviceId;f.p.installId=descriptor.installId;f.p.pairing=pairingContext(wire.qr,descriptor.sessionId,descriptor.deviceId,descriptor.installId);f.p.publicKey=async()=>plaintext('prepare-reply').publicKeySpki;f.p.now=()=>wire.now;let sas='';const original=f.p.confirm;f.p.confirm=(label,code)=>{sas=code;return original(label,code);};return{...f,sas:()=>sas};};
 const f=make();expect(await f.handler.handle(plaintext('prepare'))).toEqual(plaintext('prepare-reply'));expect(f.sas()).toBe(wire.sas);expect(await f.handler.handle(plaintext('phone-confirm'))).toEqual(plaintext('watch-pending'));await f.agree();expect(await f.handler.handle(plaintext('phone-confirm'))).toEqual(plaintext('both-confirmed'));
 const rejected=make();await rejected.handler.handle(plaintext('prepare'));await rejected.decline();expect(await rejected.handler.handle(plaintext('phone-confirm'))).toEqual(plaintext('watch-rejected'));
 const replacement=make(true);await replacement.handler.handle(plaintext('prepare'));await replacement.agree();await replacement.handler.handle(plaintext('phone-confirm'));expect(await replacement.handler.handle(plaintext('replace'))).toEqual(plaintext('replace-receipt'));
});

import {MiniProgramPairing,PAIRING_CONFIRM_MS,type PairingPorts} from '../src/ui/mini-program-pairing';
test('watch-first UX agreement retains peer visibility and still expires if phone never confirms',async()=>{
 const base=fixture(),states:any[]=[],timers:{ms:number;fn:()=>void;live:boolean}[]=[];let receive:((v:any)=>void)|undefined,closed=false;
 const qr='wrss-pair:'+Buffer.from(JSON.stringify({deviceId:setup.deviceId,installId:setup.installId,...setup.pairing,secret:setup.pairing.secretBase64})).toString('base64url');
 const ports:PairingPorts={now:()=>setup.now,available:()=>true,identity:async()=>({deviceId:setup.deviceId,installId:setup.installId}),after:(ms,fn)=>{const t={ms,fn,live:true};timers.push(t);return()=>{t.live=false;};},op:<T>(method:string)=>({result:(method==='provision.start'?Promise.resolve({qr,sessionId:setup.pairing.sessionId,messageSequenceMax:255}):method==='provision.receive'?new Promise(r=>{receive=r;}):Promise.resolve(method==='provision.close'?(closed=true,{}):{})) as Promise<T>,cancel(){}}),handler:async p=>new WatchSetupHandler({...base.p,...p})};
 const pairing=new MiniProgramPairing(ports,s=>states.push(s)),settle=async()=>{for(let i=0;i<80;i++)await Promise.resolve();};pairing.start();await settle();receive!(vectors.prepare);await settle();expect(states.at(-1)).toMatchObject({kind:'confirm',confirmation:{phone:'pending',watch:'pending'}});pairing.confirmSas(true);await settle();expect(states.at(-1)).toMatchObject({kind:'confirm',confirmation:{phone:'pending',watch:'confirmed'}});
 for(const t of timers)if(t.live&&t.ms===PAIRING_CONFIRM_MS){t.live=false;t.fn();}await settle();expect(states.at(-1)).toMatchObject({kind:'failed',title:'等待确认超时'});expect(closed).toBe(true);expect(base.events).not.toContain('save');pairing.dispose();
});

test('phone cancellation while replacement awaits cleanup is monitored and cannot produce a late bound/cleared receipt',async()=>{
 const base=fixture({replace:true}),gate=deferred<void>(),states:any[]=[],responses:any[]=[],timers:{ms:number;fn:()=>void;live:boolean}[]=[];let receive:((v:any)=>void)|undefined,phoneClosed=false;
 const qr='wrss-pair:'+Buffer.from(JSON.stringify({deviceId:setup.deviceId,installId:setup.installId,...setup.pairing,secret:setup.pairing.secretBase64})).toString('base64url');
 const ports:PairingPorts={now:()=>setup.now,available:()=>true,identity:async()=>({deviceId:setup.deviceId,installId:setup.installId}),after:(ms,fn)=>{const t={ms,fn,live:true};timers.push(t);return()=>{t.live=false;};},op:<T>(method:string,args:any)=>({result:(async()=>{if(method==='provision.start')return{qr,sessionId:setup.pairing.sessionId,messageSequenceMax:255,ownershipReleaseV1:true};if(method==='provision.receive')return new Promise(r=>{receive=r;});if(method==='provision.check'&&phoneClosed)throw{code:'provision_closed'};if(method==='provision.respond')responses.push(args.result);return{};})() as Promise<T>,cancel(){}}),handler:async p=>new WatchSetupHandler({...base.p,...p,replaceAccount:async target=>{p.replacementProgress('clearing');await gate.result;target.check();base.events.push('wipe');return{released:true,cleared:true};}})};
 const pairing=new MiniProgramPairing(ports,s=>states.push(s)),settle=async()=>{for(let i=0;i<80;i++)await Promise.resolve();},send=async(value:any)=>{await settle();receive!(value);await settle();};pairing.start();await settle();await send(vectors.prepare);pairing.confirmSas(true);await settle();await send({action:'pairingStatus',userId:setup.userId,decision:'confirmed'});await send({action:'replaceAccount',userId:setup.userId,confirmClearLocal:true});expect(states.at(-1)).toEqual({kind:'working',step:'clearing'});
 phoneClosed=true;for(const t of [...timers])if(t.live&&t.ms===1000){t.live=false;t.fn();}await settle();expect(states.at(-1)).toMatchObject({kind:'failed',title:'连接已断开',replacementMayHaveChanged:true});gate.resolve();await settle();expect(base.events).not.toContain('wipe');expect(responses).toHaveLength(2);pairing.dispose();
});

for(const {policy,late} of [{policy:true,late:true},...[true,false,'true',undefined].map(policy=>({policy,late:false}))]){
 test('mini program relay recovery after token denial, server ownershipReleaseV1='+String(policy)+' ('+typeof policy+', late='+late+')',async()=>{
  const f=fixture(),values=new Map<string,string>(),responses:Record<string,any>[]=[];
  const store=new WatchAccountStore({get:k=>values.get(k)??null,set:(k,v)=>{values.set(k,v);},remove:k=>{values.delete(k);}});
  const target=await parseAccountSyncRequest(configure,f.p.parseBackend);
  await store.save(target);
  await store.clear();
  const wrong={...target,userId:'11111111-1111-4111-8111-111111111111'};
  if(!late){await store.save(wrong);await store.expire(wrong);}
  const content=['target-note'],requests:string[]=[];
  let serverOwner:string|null=wrong.userId,receive:((request:any)=>void)|undefined;
  const qr='wrss-pair:'+Buffer.from(JSON.stringify({...setup.pairing,secret:setup.pairing.secretBase64,
   deviceId:setup.deviceId,installId:setup.installId})).toString('base64url');
  const ports:PairingPorts={
   now:()=>vectors.now,after:()=>()=>{},available:()=>true,identity:async()=>({deviceId:setup.deviceId,installId:setup.installId}),
   op:<T>(method:string,args:Record<string,unknown>)=>({result:(async()=>{
    if(method==='provision.start')return {qr,sessionId:setup.pairing.sessionId,messageSequenceMax:255,ownershipReleaseV1:policy};
    if(method==='provision.receive')return new Promise(r=>{receive=r;});
    if(method==='provision.respond')responses.push(args.result as Record<string,any>);
    return {};
   })() as Promise<T>,cancel(){}}),
   handler:async relay=>new WatchSetupHandler({...f.p,...relay,readAccount:()=>store.read(),
    pendingReleaseOwner:()=>store.pendingReleaseOwner(target.backendBaseUrl),saveAccount:state=>store.save(state),
    replaceAccount:t=>replacePairingAccount(t,{
     read:()=>store.read(),releaseStored:(old,release)=>store.releaseOwnershipForPairing(old,release,target.backendBaseUrl),
     normal:async()=>{throw Error('no live grant');},
     possession:target=>releaseByPossession(target,{
      now:()=>vectors.now,sha256:async bytes=>createHash('sha256').update(bytes).digest('hex'),
      proof:async args=>{expect(args).toEqual(vectors.proofArgs);return {proofBase64:vectors.proofBase64};},
      rpc:async(path,body)=>{
       requests.push(path);
       if(path==='ownership/challenge')return {status:200,body:vectors.challenge};
       expect(body).toEqual({challengeId:vectors.challenge.challengeId,proofBase64:vectors.proofBase64});
       serverOwner=null;
       return {status:200,body:{...target,challengeId:vectors.challenge.challengeId,targetUserId:target.userId,ownershipReleased:true}};
      },
     }),
     clearAndSetOwner:()=>store.resolveLibraryOwner(target,'clear',async()=>{content.length=0;}),
     progress:relay.replacementProgress,
    }),
   }),
  };
  const ui=new MiniProgramPairing(ports,()=>{});
  const send=async(request:Record<string,unknown>)=>{
   await Bun.sleep(0);expect(receive).toBeDefined();
   const next=receive!;receive=undefined;next(request);await Bun.sleep(0);
   return responses.at(-1)!;
  };
  try{
   ui.start();
   const prepared=await send(vectors.prepare);
   expect(prepared.accountConflict).toBe(!late);
   if(late){
    // Another phone binds B after A prepared. B's grant is then denied;
    // the server still owns B and the same relay can recover from its 409.
    await store.save(wrong);await store.expire(wrong);
   }
   expect(prepared.capabilities.pairingReplaceAccountV1).toBe(policy===true);
   ui.confirmSas(true);await send({action:'pairingStatus',userId:target.userId,decision:'confirmed'});
   const receipt=await send({action:'replaceAccount',userId:target.userId,confirmClearLocal:true});
   if(policy===true){
    expect(receipt).toMatchObject({success:true,released:true,cleared:true});
    expect(requests).toEqual(['ownership/challenge','ownership/release']);
    expect(serverOwner).toBeNull();
    expect((await send(configure)).bound).toBe(true);
    expect((await send({action:'finish',cloudReady:false})).success).toBe(true);
    expect((await store.read())?.userId).toBe(target.userId);
   }else{
    expect(receipt).toMatchObject({success:false,errorCode:'pairing_replacement_unavailable'});
    expect(requests).toEqual([]);expect(serverOwner).toBe(wrong.userId);
    expect(await store.read()).toBeNull();
   }
   expect(content).toEqual(['target-note']);
  }finally{ui.dispose();}
 });
}
