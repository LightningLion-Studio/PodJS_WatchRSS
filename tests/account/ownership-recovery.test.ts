import {expect,test} from 'bun:test';
import {WatchAccountStore} from '../../src/account/store';
import type {SecureStorage,WatchAccountState} from '../../src/account/types';
import {watchBookSyncAction,watchLegacyTransferIntake} from '../../src/sync-v2/local-transfer-intake';

const backend='https://fixture.invalid';
function account(userId:string):WatchAccountState {
 return {userId,backendBaseUrl:backend,phoneMasked:'',installId:'watch',watchDeviceToken:'access-'+userId,
  watchRefreshToken:'refresh-'+userId,tokenExpiresAtMillis:10,refreshTokenExpiresAtMillis:100,
  entitlement:{plan:'free',active:true,features:[],expiresAtMillis:0},
  telemetryConfig:{anonymousEnabled:false,diagnosticsEnabled:false,sampleRate:0},
  posthogHost:'',posthogProjectApiKey:'',updatedAtMillis:1};
}
function fixture(){
 const values=new Map<string,string>(), attempts:string[]=[],library:string[]=[];
 let online=false;
 const storage:SecureStorage={
  get:key=>values.get(key)??null,
  set:(key,value)=>{values.set(key,value);},remove:key=>{values.delete(key);},
  revokeCloudScope:async state=>{attempts.push(state.userId);if(!online)throw Error('offline');},
 };
 return {values,attempts,library,storage,boot:()=>new WatchAccountStore(storage),connect:()=>{online=true;}};
}
test('W1 offline exit retries the original grant after a cold start',async()=>{
 const f=fixture(),a=account('A'),store=f.boot();
 await store.save(a);
 await store.clear();
 expect(await f.boot().read()).toBeNull();
 f.connect();
 await f.boot().retryPendingLogout();
 expect(f.attempts).toEqual(['A','A']);
 await f.boot().retryPendingLogout();
 expect(f.attempts).toHaveLength(2);
});
test('W3 target A keeps its library after interleaved B binding and strict release',async()=>{
 const f=fixture(),store=f.boot(),a=account('A'),b=account('B');
 await store.save(a);f.library.push('A-note');await store.clear();await store.save(b);
 await store.releaseOwnershipForPairing(b,async()=>{});
 await store.resolveLibraryOwner(a,'clear',async()=>{f.library.length=0;});
 await store.save(a);
 expect(f.library).toEqual(['A-note']);
});
test('W4 unbound legacy transfer cannot read or write a retained owner library',async()=>{
 const f=fixture(),store=f.boot();await store.save(account('A'));await store.clear();
 let called=false;
 const intake=watchLegacyTransferIntake(store,async()=>'watch',async()=>{throw Error('unexpected');});
 await expect(intake(async()=>{called=true;})).rejects.toThrow('library_owner_mismatch');
 expect(called).toBe(false);
});
for(const phase of ['pull','manifest','body','readingCommit'])test('W4 protects the book '+phase+' entry before repository access',async()=>{
 const f=fixture(),store=f.boot();await store.save(account('A'));await store.expire(account('A'));
 let calls=0;
 const book=watchBookSyncAction(async()=>({deviceId:async()=>'watch',syncBooks:async()=>{calls++;return {success:true};}}),store,async()=>{throw Error('unexpected');});
 await expect(book({phase})).rejects.toThrow('library_owner_mismatch');
 expect(calls).toBe(0);
});

// Recreate the store at each boundary. Only the secure map and library survive.
for(const owner of ['A','B','C']){
 for(const target of ['A','B','C']){
  for(const exit of ['online','offline','denied'] as const){
   test(`I2/I4/I8/I9/I12 bind ${owner}, ${exit} exit, cold pair ${target}`,async()=>{
    const f=fixture(),from=account(owner),to=account(target);
    let serverOwner:string|null=owner,online=exit==='online',releases=0;
    f.storage.revokeCloudScope=async state=>{
     if(!online)throw Error('offline');
     expect<string|null>(state.userId).toBe(serverOwner);
     serverOwner=null;releases++;
    };
    await f.boot().save(from);
    f.library.push(owner+'-note');
    if(exit==='denied')await f.boot().expire(from);
    else await f.boot().clear();
    expect(await f.boot().read()).toBeNull();
    expect(f.values.get('watchrss.library.owner')).toBe(JSON.stringify([backend,owner]));
    expect<string|null>(serverOwner).toBe(exit==='online'?null:owner);
    online=true;
    await f.boot().retryPendingLogout();
    expect<string|null>(serverOwner).toBe(exit==='denied'?owner:null);
    if(serverOwner&&serverOwner!==target){
     expect(await f.boot().pendingReleaseOwner(backend)).toEqual({backendBaseUrl:backend,userId:owner});
     await f.boot().releaseOwnershipForPairing(null,async current=>{
      expect(current).toBeNull();
      serverOwner=null;releases++;
     },backend);
     await f.boot().resolveLibraryOwner(to,'clear',async()=>{f.library.length=0;});
    }
    expect(serverOwner===null||serverOwner===target).toBe(true);
    serverOwner=target;
    await f.boot().save(to);
    expect(await f.boot().pendingReleaseOwner(backend)).toBeNull();
    expect((await f.boot().read())?.userId).toBe(target);
    expect(releases).toBe(exit==='denied'&&owner===target?0:1);
    if(owner===target)expect(f.library).toEqual([owner+'-note']);
    if(owner!==target&&exit==='denied')expect(f.library).toEqual([]);
   });
  }
 }
}

for(const choice of ['clear','merge','logout'] as const){
 test('I1/I3/I5/I6/I7/I11 conflict recovery through '+choice,async()=>{
  const f=fixture(),a=account('A'),b=account('B');
  f.connect();await f.boot().save(a);f.library.push('A-note');
  await f.boot().clear();await f.boot().save(b);
  await expect(f.boot().ensureLibraryOwner(b,async()=>!!f.library.length)).rejects.toThrow('library_owner_mismatch');
  await expect(f.boot().withLibraryAccount(b,async()=>{f.library.push('leak');})).rejects.toThrow('library_owner_mismatch');
  if(choice==='logout'){
   await f.boot().clear();
   expect(await f.boot().read()).toBeNull();
   await expect(f.boot().ensureLibraryOwner(b,async()=>false)).rejects.toThrow('account_switch_rejected');
   await f.boot().save(a);await f.boot().checkTransferOwner();
   expect(f.library).toEqual(['A-note']);
  }else{
   await f.boot().resolveLibraryOwner(b,choice,async()=>{f.library.length=0;});
   expect(f.library).toEqual(choice==='merge'?['A-note']:[]);
   await f.boot().withLibraryAccount(b,async()=>{f.library.push('B-note');});
   expect(f.values.get('watchrss.library.owner')).toBe(JSON.stringify([backend,'B']));
  }
 });
}

test('I10 a failed atomic logout leaves the active grant, owner and remote state untouched',async()=>{
 const f=fixture();await f.boot().save(account('A'));
 const before=[...f.values];
 f.storage.update=async()=>{throw Error('secure_quota');};
 await expect(f.boot().clear()).rejects.toThrow('secure_quota');
 expect([...f.values]).toEqual(before);expect(f.attempts).toEqual([]);
});

test('local cleanup interrupted after the remote receipt resumes without repeating release',async()=>{
 const f=fixture();let calls=0;
 f.connect();f.storage.clearCloudScope=async()=>{if(++calls===1)throw Error('files busy');};
 await f.boot().save(account('A'));await expect(f.boot().clear()).rejects.toThrow('files busy');
 expect(await f.boot().read()).toBeNull();
 await f.boot().retryPendingLogout();
 expect(calls).toBe(2);expect(f.attempts).toEqual(['A']);
 expect([...f.values.keys()]).toEqual(['watchrss.library.owner']);
});

test('retry uses the rotated grant across reboot, and concurrent wakes release once',async()=>{
 const f=fixture(),tokens:string[]=[];
 f.storage.revokeCloudScope=async(state,saveFresh)=>{
  tokens.push(state.watchRefreshToken);
  if(tokens.length===1){
   await saveFresh({...state,watchRefreshToken:'rotated'});
   throw Error('lost network');
  }
 };
 await f.boot().save(account('A'));await f.boot().clear();
 const boot=f.boot();
 await Promise.all([boot.retryPendingLogout(),boot.retryPendingLogout(),boot.retryPendingLogout()]);
 expect(tokens).toEqual(['refresh-A','rotated']);
 expect([...f.values.keys()]).toEqual(['watchrss.library.owner']);
});

for(const target of ['A','B'])test('new '+target+' grant supersedes an older queued logout',async()=>{
 const f=fixture();await f.boot().save(account('A'));await f.boot().clear();
 await f.boot().save({...account(target),watchRefreshToken:'new-grant'});
 f.connect();await f.boot().retryPendingLogout();
 expect(f.attempts).toEqual(['A']);
 expect((await f.boot().read())?.watchRefreshToken).toBe('new-grant');
});

test('rejected logout token keeps the possession route without retaining dead credentials',async()=>{
 const f=fixture();
 f.storage.revokeCloudScope=async()=>{f.attempts.push('denied');throw Object.assign(Error('denied'),{status:401});};
 await f.boot().save(account('A'));await f.boot().clear();
 expect(await f.boot().pendingReleaseOwner(backend)).toEqual({userId:'A',backendBaseUrl:backend});
 expect(JSON.stringify([...f.values])).not.toContain('refresh-A');
 await f.boot().retryPendingLogout();expect(f.attempts).toEqual(['denied']);
});

test('I10/I11 failed clear preserves ownership until retry, empty adoption requires an empty library',async()=>{
 const f=fixture(),a=account('A'),b=account('B');
 await f.boot().save(a);await f.boot().clear();await f.boot().save(b);
 await expect(f.boot().resolveLibraryOwner(b,'clear',async()=>{throw Error('interrupted');})).rejects.toThrow('interrupted');
 await expect(f.boot().ensureLibraryOwner(b,async()=>true)).rejects.toThrow('library_owner_mismatch');
 expect(f.values.get('watchrss.library.owner')).toBe(JSON.stringify([backend,'A']));
 await f.boot().ensureLibraryOwner(b,async()=>false);
 expect(f.values.get('watchrss.library.owner')).toBe(JSON.stringify([backend,'B']));
});

test('I6/I8/I9 every reachable cold-start state has a path back to each owner with release support',async()=>{
 // The server model enforces the issuance conflict from the report. Every
 // local transition runs WatchAccountStore against a fresh copy of durable data.
 type State={secure:[string,string][];server:string|null;content:boolean;releasedTo:string|null};
 const users=['A','B','C'],start:State={secure:[],server:null,content:false,releasedTo:null};
 const states=[start],key=(s:State)=>JSON.stringify(s),index=new Map([[key(start),0]]);
 const predecessors:number[][]=[[]],goals=new Map(users.map(u=>[u,new Set<number>()]));
 for(let i=0;i<states.length;i++){
  const before=states[i]!;
  const edge=async(action:(store:WatchAccountStore,next:State)=>Promise<void>,online=true)=>{
   const values=new Map(before.secure),next={...before};
   const store=new WatchAccountStore({get:k=>values.get(k)??null,
    set:(k,v)=>{values.set(k,v);},remove:k=>{values.delete(k);},
    revokeCloudScope:async a=>{
     if(!online)throw Error('offline');
     expect(next.server).toBe(a.userId);next.server=null;
    },
   });
   await action(store,next);
   next.secure=[...values].sort(([a],[b])=>a.localeCompare(b));
   const name=key(next);
   let j=index.get(name);
   if(j===undefined){j=states.length;states.push(next);index.set(name,j);predecessors.push([]);}
   predecessors[j]!.push(i);
  };
  const secure=new Map(before.secure);
  const active=JSON.parse(secure.get('state_json')??'null')?.userId as string|undefined;
  const owner=JSON.parse(secure.get('watchrss.library.owner')??'null')?.[1];
  if(before.releasedTo){
   const target=before.releasedTo;
   // Process loss discards the relay. The released server ownership and
   // previous library marker survive. A new grant still faces the owner gate.
   await edge(async(_store,next)=>{next.releasedTo=null;});
   await edge(async(store,next)=>{
    await store.resolveLibraryOwner(account(target),'clear',async()=>{next.content=false;});
    if(owner===target)expect(next.content).toBe(before.content);
    next.server=target;next.releasedTo=null;await store.save(account(target));
   });
  }else if(active){
   expect(owner).toBeDefined();expect(before.server).toBe(active);
   await edge(store=>store.clear());
   await edge(store=>store.clear(),false);
   await edge(store=>store.expire(account(active)));
   for(const user of users)if(user!==active)await edge(async(store,next)=>{
    await store.releaseOwnershipForPairing(account(active),async()=>{next.server=null;});
    next.releasedTo=user;
   });
   if(owner===active){
    goals.get(active)!.add(i);
    await edge((store,next)=>store.withLibraryAccount(account(active),async()=>{next.content=true;}));
   }else{
    if(!before.content)await edge(store=>store.ensureLibraryOwner(account(active),async()=>false));
    await edge(store=>store.resolveLibraryOwner(account(active),'merge'));
    await edge((store,next)=>store.resolveLibraryOwner(account(active),'clear',async()=>{next.content=false;}));
   }
  }else{
   await edge(store=>store.retryPendingLogout());
   for(const user of users){
    if(!before.server||before.server===user){
     await edge(async(store,next)=>{next.server=user;await store.save(account(user));});
    }else{
     // A denied/offline grant can leave the watch unbound with a server owner.
     // A consented release can be interrupted before local clear or configure.
     await edge(async(store,next)=>{
      await store.releaseOwnershipForPairing(null,async()=>{next.server=null;},backend);next.releasedTo=user;
     });
    }
   }
  }
 }
 expect(states.filter(s=>s.releasedTo).length).toBeGreaterThan(0);
 for(const user of users){
  const seen=goals.get(user)!,reachable=[...seen];
  for(let i=0;i<reachable.length;i++)for(const prior of predecessors[reachable[i]!]!){
   if(!seen.has(prior)){seen.add(prior);reachable.push(prior);}
  }
  expect(seen.size,'unreachable owner '+user).toBe(states.length);
 }
});

test('offline releases remain independent across backend changes and cold starts',async()=>{
 const f=fixture(),first=account('A'),second={...account('A'),backendBaseUrl:'https://new.invalid'};
 const receipts:string[]=[];
 await f.boot().save(first);await f.boot().clear();
 await f.boot().save(second);await f.boot().clear();
 expect(await f.boot().pendingReleaseOwner(first.backendBaseUrl)).toMatchObject({userId:'A'});
 expect(await f.boot().pendingReleaseOwner(second.backendBaseUrl)).toMatchObject({userId:'A'});
 f.storage.revokeCloudScope=async state=>{receipts.push(state.backendBaseUrl);};
 await f.boot().retryPendingLogout();
 expect(receipts.sort()).toEqual([first.backendBaseUrl,second.backendBaseUrl].sort());
 expect([...f.values.keys()]).toEqual(['watchrss.library.owner']);
});

for(const choice of ['clear','merge'] as const)test('a queued '+choice+' choice expires when logout wins the lease',async()=>{
 const f=fixture(),store=f.boot(),a=account('A'),b=account('B');
 await store.save(a);f.library.push('A-note');await store.clear();await store.save(b);
 const logout=store.clear();
 const staleChoice=store.resolveLibraryOwner(b,choice,async()=>{f.library.length=0;},true);
 await logout;await expect(staleChoice).rejects.toThrow('account_switch_rejected');
 expect(await store.read()).toBeNull();expect(f.library).toEqual(['A-note']);
 expect(f.values.get('watchrss.library.owner')).toEqual(JSON.stringify([backend,'A']));
});
