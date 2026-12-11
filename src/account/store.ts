import {coalescedRead} from '../core/coalesced-read';
import {sha256Hex} from '@podjs/framework/crypto';
import {utf8Encode} from '../cloud/types';
import { WatchLoginExpiredError, type SecureStorage, type WatchAccountState, type WatchEntitlementSnapshot, type WatchTelemetryConfig } from "./types";

export const LIBRARY_OWNER_MISMATCH='library_owner_mismatch';
export class LibraryOwnerMismatchError extends Error {readonly code=LIBRARY_OWNER_MISMATCH;constructor(){super(LIBRARY_OWNER_MISMATCH);}}
export const isLibraryOwnerMismatch=(error:unknown)=>!!error&&typeof error==='object'&&((error as {code?:unknown}).code===LIBRARY_OWNER_MISMATCH||/^library_owner_mismatch(?::|$)/.test(String((error as {message?:unknown}).message??'')));
const ownerScope=(state:Pick<WatchAccountState,'userId'|'backendBaseUrl'>)=>JSON.stringify([state.backendBaseUrl.replace(/\/+$/,''),state.userId]);
const backendKey=(url:string)=>url.replace(/\/+$/,'');
const OWNER = "watchrss.library.owner";
const KEY = "state_json";
const entitlement = (v: any): WatchEntitlementSnapshot => ({ plan: typeof v?.plan === "string" && v.plan ? v.plan : "free", active: v?.active !== false, expiresAtMillis: Number(v?.expiresAtMillis || 0), features: Array.isArray(v?.features) ? v.features.map(String).map((x: string) => x.trim()).filter(Boolean) : [] });
const telemetry = (v: any): WatchTelemetryConfig => ({ anonymousEnabled: v?.anonymousEnabled !== false, diagnosticsEnabled: v?.diagnosticsEnabled === true, sampleRate: typeof v?.sampleRate === "number" ? v.sampleRate : 1 });

export type WatchAccountIdentity = Pick<WatchAccountState,'userId'|'backendBaseUrl'>;
interface PendingLogout extends WatchAccountIdentity {
  credentials?:WatchAccountState;
  cleanup:boolean;
  released?:true;
}
interface WatchRefreshAttempt {
  startedAt: number|undefined;
  record(startedAt:number):Promise<void>;
  clear():Promise<void>;
  requireRelogin():Promise<void>;
}

export class WatchAccountStore {
  private tail:Promise<unknown>=Promise.resolve();
  private change<T>(action:()=>Promise<T>):Promise<T>{const result=this.tail.then(()=>this.storage.exclusive?this.storage.exclusive(action):action());this.tail=result.catch(()=>{});return result;}
  private librarySessionEpoch=0;
  librarySessionGeneration():number{return this.librarySessionEpoch;}
  private readonly listeners = new Set<(state?:WatchAccountIdentity|null) => void>();
  constructor(private readonly storage: SecureStorage, private readonly key = KEY) {}
  subscribe(listener: (state?:WatchAccountIdentity|null) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private changed(state?:WatchAccountIdentity|null): void { for (const listener of [...this.listeners]) { try { listener(state); } catch { /* observers cannot invalidate a committed account write */ } } }
  /** The secure store changed outside save/clear; readers are uncached, observers must refresh. */
  invalidate():void { this.librarySessionEpoch++;this.changed(); }
  /** Resume-library commits share the existing cross-guest account mutation
   * lease. Logout/replacement cannot cross the final SQL commit boundary. */
  withLibraryAccount<T>(expected:WatchAccountIdentity|null,run:()=>Promise<T>):Promise<T>{return this.change(async()=>{
    const current=await this.read();
    if(expected===null){
      if(current)throw Error('AUTH_REVOKED');
      if(await this.storage.get(OWNER))throw new LibraryOwnerMismatchError();
    }
    else {
      if(!current||current.userId!==expected.userId||current.backendBaseUrl!==expected.backendBaseUrl)throw Error('AUTH_REVOKED');
      await this.assertLibraryOwner(current);
    }
    return run();
  });}
  /** Legacy data frames have no authenticated phone identity. A peer with
   * retained data must complete syncAccount before it can exchange records. */
  async checkTransferOwner(expectedUserId?:string):Promise<string>{
    const account=await this.read();
    const owner=await this.storage.get(OWNER);
    if((expectedUserId!==undefined&&account?.userId!==expectedUserId)||(owner&&(!account||owner!==ownerScope(account))))throw new LibraryOwnerMismatchError();
    return JSON.stringify([account?ownerScope(account):null,this.librarySessionEpoch]);
  }
  async read(): Promise<WatchAccountState | null> { const raw = await this.storage.get(this.key); if (!raw) return null; try { const j = JSON.parse(raw); const state: WatchAccountState = { userId: String(j.userId || "").trim(), phoneMasked: String(j.phoneMasked || "").trim(), installId: String(j.installId || "").trim(), watchDeviceToken: String(j.watchAccessToken || j.watchDeviceToken || "").trim(), tokenExpiresAtMillis: Number(j.accessTokenExpiresAtMillis || j.tokenExpiresAtMillis || 0), watchRefreshToken: String(j.watchRefreshToken || "").trim(), refreshTokenExpiresAtMillis: Number(j.refreshTokenExpiresAtMillis || 0), backendBaseUrl: String(j.backendBaseUrl || "").trim(), posthogHost: String(j.posthogHost || "").trim(), posthogProjectApiKey: String(j.posthogProjectApiKey || "").trim(), entitlement: entitlement(j.entitlement), telemetryConfig: telemetry(j.telemetryConfig), updatedAtMillis: Number(j.updatedAtMillis || 0), ...(j.needsRelogin===true?{needsRelogin:true as const}:{}) }; return state.userId && state.watchDeviceToken ? state : null; } catch (_) { return null; } }
  async assertLibraryOwner(state:Pick<WatchAccountState,'userId'|'backendBaseUrl'>):Promise<void>{const key=OWNER,owner=await this.storage.get(key),scope=ownerScope(state);if(owner&&owner!==scope)throw new LibraryOwnerMismatchError();if(!owner)await this.storage.set(key,scope);}
  /** Empty-library adoption is the only automatic ownership transfer. Probe
   * under the account mutation lease and recheck the account after async SQL. */
  ensureLibraryOwner(state:Pick<WatchAccountState,'userId'|'backendBaseUrl'>,hasLocalContent:()=>Promise<boolean>){return this.change(async()=>{
    const current=await this.read();if(!current||ownerScope(current)!==ownerScope(state))throw Error('account_switch_rejected');
    const scope=ownerScope(state),owner=await this.storage.get(OWNER);if(owner===scope)return;
    if(owner&&await hasLocalContent())throw new LibraryOwnerMismatchError();
    const latest=await this.read();if(!latest||ownerScope(latest)!==scope)throw Error('account_switch_rejected');
    if(await this.storage.get(OWNER)!==owner)throw new LibraryOwnerMismatchError();
    await this.storage.set(OWNER,scope);
  });}
  /** Call only from an explicit local user action; clearing must finish before ownership changes. */
  resolveLibraryOwner(state:WatchAccountIdentity,choice:'clear'|'merge',clearLocal?:()=>Promise<void>,requireBound=false){
    return this.change(async()=>{
      const current=await this.read(),scope=ownerScope(state);
      if((!current&&requireBound)||(current&&ownerScope(current)!==scope))throw Error('account_switch_rejected');
      if(choice!=='clear'&&choice!=='merge')throw Error('explicit_owner_choice_required');
      // The original owner can return between prepare and replace, or after a crash.
      if(await this.storage.get(OWNER)===scope)return;
      if(choice==='clear'){
        if(!clearLocal)throw Error('local_clear_required');
        await clearLocal();
      }
      await this.storage.set(OWNER,scope);
    });
  }
  private get pendingKey(){return this.key+'.pending-logout';}
  // One outstanding release per backend for this watch. A grant from a
  // different server says nothing about the original server's ownership.
  private async pending():Promise<Record<string,PendingLogout>>{
    const raw=await this.storage.get(this.pendingKey);
    return raw?JSON.parse(raw):{};
  }
  private pendingValue(records:Record<string,PendingLogout>){
    return Object.keys(records).length?JSON.stringify(records):null;
  }
  async pendingReleaseOwner(baseUrl:string):Promise<WatchAccountIdentity|null>{
    const record=(await this.pending())[backendKey(baseUrl)];
    return record&&!record.released?{userId:record.userId,backendBaseUrl:record.backendBaseUrl}:null;
  }
  private async publish(values:Record<string,string|null>){
    // The encrypted host store publishes all keys in one transaction.
    if(this.storage.update)return this.storage.update(values);
    for(const [key,value] of Object.entries(values)){
      if(value===null)await this.storage.remove(key);
      else await this.storage.set(key,value);
    }
  }
  save(state:WatchAccountState,expected?:WatchAccountState,check?:()=>void):Promise<void>{
    return this.change(async()=>{
      check?.();
      const previous=await this.read();
      if(expected&&(!previous||ownerScope(previous)!==ownerScope(expected)||previous.watchRefreshToken!==expected.watchRefreshToken))throw Error('账号已变更，请重试');
      if(previous&&ownerScope(previous)!==ownerScope(state))throw Error('account_switch_rejected: 请先退出原账号');
      const updates:Record<string,string|null>={};
      if(!previous){
        const records=await this.pending(),key=backendKey(state.backendBaseUrl),pending=records[key];
        if(pending){
          if(pending.cleanup)await this.storage.clearCloudScope?.(pending);
          // A newly issued grant supersedes the old logout for this installation.
          delete records[key];
          updates[this.pendingKey]=this.pendingValue(records);
        }
      }
      if(!await this.storage.get(OWNER))updates[OWNER]=ownerScope(state);
      check?.();
      await this.write(expected&&previous?.needsRelogin?{...state,needsRelogin:true}:state,updates);
    });
  }
  /** Rotation is serialized with every account mutation, including other host guests.
   * Reread after acquiring the lease: queued consumers reuse the committed pair. */
  refresh(expected:WatchAccountState,rotate:(state:WatchAccountState,attempt:WatchRefreshAttempt)=>Promise<WatchAccountState>,denied:(error:unknown)=>boolean=()=>false):Promise<WatchAccountState>{return this.change(async()=>{
    const current=await this.read();
    if(!current||current.userId!==expected.userId||current.backendBaseUrl!==expected.backendBaseUrl||current.installId!==expected.installId)throw Error('账号已变更，请重试');
    if(current.watchRefreshToken!==expected.watchRefreshToken)return current;
    // Keep one durable recovery marker under the same lease as the token pair.
    // A fingerprint binds it to the parent generation without storing the token twice.
    const key=this.key+'.refresh-attempt';
    const fingerprint=()=>sha256Hex(utf8Encode(JSON.stringify([current.userId,current.backendBaseUrl,current.installId,current.watchRefreshToken])));
    const raw=await this.storage.get(key);
    const [generation,timestamp]=raw?.split(':')??[];
    const startedAt=raw&&generation===fingerprint()?Number(timestamp):undefined;
    const attempt:WatchRefreshAttempt={
      startedAt,
      record:async time=>{await this.storage.set(key,fingerprint()+':'+time);},
      clear:async()=>{await this.storage.remove(key);},
      requireRelogin:async()=>{if(!current.needsRelogin)await this.write({...current,needsRelogin:true});},
    };
    let updated:WatchAccountState;
    try{updated=await rotate(current,attempt);}catch(error){if(denied(error))await this.clearStored(current,'expired');throw error;}
    const latest=await this.read();
    if(!latest||latest.userId!==current.userId||latest.backendBaseUrl!==current.backendBaseUrl||latest.watchRefreshToken!==current.watchRefreshToken)throw Error('账号已变更，请重试');
    await this.write(updated);return updated;
  });}
  /** A confirmed refresh denial is not an explicit R10 logout. Never refresh/revoke again. */
  expire(expected:WatchAccountState):Promise<void>{return this.change(()=>this.clearStored(expected,'expired'));}
  private async write(state:WatchAccountState,updates:Record<string,string|null>={}):Promise<void>{const value=JSON.stringify({ userId: state.userId, phoneMasked: state.phoneMasked, installId: state.installId, watchDeviceToken: state.watchDeviceToken, tokenExpiresAtMillis: state.tokenExpiresAtMillis, watchAccessToken: state.watchDeviceToken, accessTokenExpiresAtMillis: state.tokenExpiresAtMillis, watchRefreshToken: state.watchRefreshToken, refreshTokenExpiresAtMillis: state.refreshTokenExpiresAtMillis, backendBaseUrl: state.backendBaseUrl, posthogHost: state.posthogHost, posthogProjectApiKey: state.posthogProjectApiKey, updatedAtMillis: state.updatedAtMillis, needsRelogin: state.needsRelogin, entitlement: { plan: state.entitlement.plan, active: state.entitlement.active, expiresAtMillis: state.entitlement.expiresAtMillis, features: state.entitlement.features }, telemetryConfig: state.telemetryConfig });
    if(Object.keys(updates).length)await this.publish({...updates,[this.key]:value});
    else await this.storage.set(this.key,value);
    this.changed();
  }
  /** Pairing replacement: strict remote receipt under the same mutation lease.
   * Unlike ordinary offline logout, failure must retain local credentials. */
  releaseOwnershipForPairing(expected:WatchAccountState|null,release:(state:WatchAccountState|null,saveFresh:(state:WatchAccountState)=>Promise<void>)=>Promise<void>,baseUrl?:string):Promise<void>{return this.change(async()=>{
    let current=await this.read();
    if(!!current!==!!expected||current&&expected&&(current.userId!==expected.userId||current.installId!==expected.installId||current.backendBaseUrl!==expected.backendBaseUrl||current.watchRefreshToken!==expected.watchRefreshToken))throw Error('pairing_account_changed');
    await release(current,async fresh=>{if(!current||fresh.userId!==current.userId||fresh.installId!==current.installId||fresh.backendBaseUrl!==current.backendBaseUrl)throw Error('pairing_account_changed');await this.write(fresh);current=fresh;});
    await this.clearStored(current??undefined,'released',baseUrl);
  });}
  clear(expected?:WatchAccountState):Promise<void>{return this.change(()=>this.clearStored(expected,'logout'));}
  private async clearStored(expected:WatchAccountState|undefined,reason:'logout'|'expired'|'released',baseUrl?:string){
    const account=await this.read();
    if(expected&&(!account||ownerScope(account)!==ownerScope(expected)||account.installId!==expected.installId||account.watchRefreshToken!==expected.watchRefreshToken))return;
    const records=await this.pending();
    if(!account){
      const old=baseUrl?records[backendKey(baseUrl)]:undefined;
      if(reason==='released'&&old)await this.finishLogout(records,old,true);
      return;
    }
    const pending:PendingLogout={userId:account.userId,backendBaseUrl:account.backendBaseUrl,
      cleanup:true,...(reason==='logout'?{credentials:account}:{}),...(reason==='released'?{released:true as const}:{})};
    records[backendKey(account.backendBaseUrl)]=pending;
    const updates:Record<string,string|null>={[this.pendingKey]:JSON.stringify(records),[this.key]:null};
    if(!await this.storage.get(OWNER))updates[OWNER]=ownerScope(account);
    await this.publish(updates);
    this.librarySessionEpoch++;
    this.changed(null);
    await this.finishLogout(records,pending,reason==='released');
  }
  private async finishLogout(records:Record<string,PendingLogout>,pending:PendingLogout,released=false){
    const save=()=>this.storage.set(this.pendingKey,JSON.stringify(records));
    if(!released&&pending.credentials&&this.storage.revokeCloudScope){
      try{
        await this.storage.revokeCloudScope(pending.credentials,async fresh=>{
          pending.credentials=fresh;
          await save();
        });
        released=true;
      }catch(error){
        // Confirmed denial requires possession proof; transport errors can retry.
        if((error as {status?:number})?.status===401||error instanceof WatchLoginExpiredError){
          delete pending.credentials;
          await save();
        }
      }
    }
    if(released){
      pending.released=true;
      delete pending.credentials;
      await save();
    }
    if(pending.cleanup&&this.storage.clearCloudScope){
      await this.storage.clearCloudScope(pending);
      pending.cleanup=false;
      await save();
    }
    if(pending.released&&(!pending.cleanup||!this.storage.clearCloudScope)){
      delete records[backendKey(pending.backendBaseUrl)];
      await this.publish({[this.pendingKey]:this.pendingValue(records)});
    }
  }
  readonly retryPendingLogout=coalescedRead(async()=>{
    // Most network/lifecycle events arrive with no logout pending. Do not
    // take the cross-process account lease in that case.
    if(!await this.storage.get(this.pendingKey))return;
    await this.change(async()=>{
      const records=await this.pending(),active=await this.read();
      for(const pending of Object.values(records)){
        if(active&&backendKey(active.backendBaseUrl)===backendKey(pending.backendBaseUrl))continue;
        await this.finishLogout(records,pending);
      }
    });
  });
}
