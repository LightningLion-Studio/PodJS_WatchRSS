import {validatedDouyinPlaybackItem} from './playback-source.ts';
import type {HttpResponse} from '../cloud/types.ts';
import {isTransportFailure} from '../network/recovery.ts';
import {PlaybackCache,playbackPayloadBytes} from './cache-budget.ts';
import {decodeDiagnostic,douyinRequestDiagnostic,douyinRetryAfter} from './request-diagnostics.ts';
import {douyinBench} from './bench.ts';
import {douyinMediaExpiry} from './media-expiry.ts';
import {updateRecommendationSet} from '../media/recommendation-history.ts';
import {douyinRequestProfile,resolveDouyinRequestConfig,DOUYIN_USER_AGENT,DOUYIN_REFERER,type DouyinRequestConfig} from './request-config.ts';
import {douyinFeedSeenKey,readDouyinSeenIds,readDouyinSeenRecord,selectUnseenDouyinPage} from './recommendations.ts';
import {Douyin403Policy,verifyDouyinLoginCookie,DOUYIN_AUTH403_COOLDOWN_KEY,type DouyinApiCategory,type Douyin403Decision,type Douyin403Metric} from './auth403.ts';
import {boundedVideoPageSize} from '../media/traffic-policy.ts';
import {decodableDouyinItem,videoOptEnabled,VideoPlaybackTrace,registerVideoResolution} from '../media/video-opt.ts';
import {DouyinHistoryStore} from './history-store.ts';
import {applyPreferredDouyinPlayback,normalizedDouyinResolution} from './playback-selector.ts';
import {traceServiceWork} from "@podjs/framework/service-trace";
import {benchmark,type FeedStage} from '@podjs/framework/benchmark';
import {processMemoryBudgetBytes} from '@podjs/framework/memory';
import {logPlatformId} from '../logs/fields.ts';
import {appLogger} from '../logs/app-logger.ts';
import {formatDouyinError,mediaRequestFailure,isDouyinTemporaryFailure} from './errors.ts';
import { DouyinFeedStore, emptyRecentFeed, FEED_KEY, RECENT_KEY, QUEUE_KEY, normalizeItemsInTurns, type RecentFeed } from "./feed-store.ts";
import {decodeMediaText,type MediaDecodeProgress} from '../media/text.ts';
import {withoutDouyinSource} from "./playback-ingress.ts";
import { douyinFeedSelection, douyinDetailSelection, mapDouyinDetail, mapProjectedDouyinFeed, parseDouyinDetail, parseDouyinFeedAsync, parseDouyinItem, readDouyinStatusCode, isDouyinHtmlChallenge } from "./parser.ts";
import { ABogusSigner } from "./signing.ts";
import { DouyinSavedStore } from "./saved.ts";
import type { DouyinClientOptions, DouyinErrorCode, DouyinContent, DouyinFeedPage, DouyinHistoryEntry, DouyinInteraction, DouyinItem, DouyinResult, DouyinSavedKind, DouyinSigner } from "./types.ts";

export {DOUYIN_USER_AGENT,DOUYIN_REFERER};
export const DOUYIN_PUBLIC_MEDIA_HEADERS:Readonly<Record<string,string>>=Object.freeze({"User-Agent":DOUYIN_USER_AGENT,Referer:DOUYIN_REFERER});
const COOKIE_KEY="douyin.cookie";
const STOCK_AUTHORIZATION_KEY="douyin.stock.authorization.v1";
export const DOUYIN_DETAIL_WINDOW_MS=10_000;
export const DOUYIN_DETAIL_MAX_REQUESTS=4;
const FEED_CACHE_LIMIT=60;
const BUDGETED_REFILL_ITEMS=5;
// DouyinWebCrawler uses OkHttp defaults: 10s connect/read/write, no call timeout.
export const DOUYIN_NETWORK_TIMEOUT_MS=10_000;
const query=(p:Record<string,string>)=>Object.keys(p).map(k=>`${encodeURIComponent(k)}=${encodeURIComponent(p[k])}`).join("&");
const fail=<T>(code:DouyinErrorCode,message:string):Extract<DouyinResult<T>,{ok:false}>=>({ok:false,code,message});
type DouyinWireBody=string|{fields:Record<string,unknown>;items?:readonly DouyinItem[]};
export type DouyinAuthState='unknown'|'logged-in'|'logged-out';
interface FeedRequestOptions {
  cursor?:string|null;
  count?:number;
  /** Memory-budgeted continuation requests may also use a smaller page. */
  deferPersistence?:boolean;
  /** First screens can publish a full page while its ordered snapshot is written. */
  publishBeforeSave?:boolean;
  background?:import('../cloud/types.ts').RequestLifetime;
}
export interface DouyinPlaybackOptions {/** A reload owns a new request even if an abandoned resolution is still pending. */freshRequest?:boolean;forceRefresh?:boolean;prefetch?:boolean;feedItem?:DouyinItem;allowDetail?:boolean}
// A bounded, unique pager cannot lose a later row to a duplicate before
// the anchor. Imported or edited lists still deduplicate from the start.
function recentStart(items:DouyinItem[],anchor:string){
  if(items.length>200)return -1;
  const seen=new Set<string>();
  let start=-1;
  for(let i=0;i<items.length;i++){
    const id=items[i]?.awemeId;
    if(typeof id!=='string'||!id||id.trim()!==id||seen.has(id))return -1;
    seen.add(id);
    if(id===anchor)start=i;
  }
  return start;
}
export class DouyinClient {
  private reloadSequence=0;
  private detailCacheTokens=new Map<string,object>();
  private authentication:DouyinAuthState='unknown';
  private readonly authListeners=new Set<(state:DouyinAuthState)=>void>();
  authState():DouyinAuthState{return this.authentication;}
  /** Process-local invalidation for native media capabilities; contains no credential. */
  playbackAuthorizationVersion():number{return this.authGeneration;}
  subscribeAuth(listener:(state:DouyinAuthState)=>void){this.authListeners.add(listener);return ()=>{this.authListeners.delete(listener);};}
  private setAuth(state:DouyinAuthState){this.authentication=state;for(const listener of this.authListeners)listener(state);}
  private activeCookie:string|null=null;
  private cookieRead?:{generation:number;result:Promise<string|null>};
  private readonly authExpiredListeners=new Set<()=>void>();
  onAuthExpired(listener:()=>void){this.authExpiredListeners.add(listener);return ()=>{this.authExpiredListeners.delete(listener);};}
  private authGeneration=0;
  private cookieApplication?:{generation:number;result:Promise<DouyinResult<void>>};
  private cookieWrites:Promise<unknown>=Promise.resolve();
  private policy?:{generation:number;cookie:string;value:Douyin403Policy};
  private readonly forbiddenRequests=new Map<string,Promise<DouyinResult<DouyinWireBody>>>();
  private expiry?:{generation:number;result:Promise<DouyinResult<never>>};
  private enqueueCookie<T>(work:()=>Promise<T>):Promise<T>{const next=this.cookieWrites.catch(()=>{}).then(work);this.cookieWrites=next;return next;}
  private currentAuth(generation:number){return generation===this.authGeneration;}
  private metric(value:Douyin403Metric){appLogger.i('Douyin403',JSON.stringify(value));}
  private recoveryEnabled(){try{const enabled=this.options.auth403?.enabled;return (typeof enabled==='function'?enabled():enabled)!==false;}catch{return true;}}
  private recoveryPolicy(cookie:string,generation:number){
    if(this.policy?.generation===generation&&this.policy.cookie===cookie)return this.policy.value;
    const current=async()=>this.currentAuth(generation),storage=this.options.secureStorage;
    const value=new Douyin403Policy({now:this.now,options:this.options.auth403??{},current,metric:event=>this.metric(event),storage:{
      get:key=>storage.get(key),
      set:(key,value)=>this.enqueueCookie(async()=>{if(await current())await storage.set(key,value);}),
      remove:key=>this.enqueueCookie(async()=>{if(await current())await storage.remove(key);}),
    }});
    this.policy={generation,cookie,value};return value;
  }
  private async expireAuthentication(generation:number):Promise<DouyinResult<never>>{
    if(this.expiry?.generation===generation)return this.expiry.result;
    const result=(async()=>{
      if(!this.currentAuth(generation))return fail<never>('CANCELLED',formatDouyinError('CANCELLED'));
      await this.clearCookie();
      if(this.authGeneration!==generation+1)return fail<never>('CANCELLED',formatDouyinError('CANCELLED'));
      for(const listener of this.authExpiredListeners)listener();
      return fail<never>('NOT_LOGGED_IN','登录已失效，请重新登录');
    })().catch(()=>{this.metric({stage:'storage',api:'other',count:1,result:'failed'});return fail<never>('REQUEST_FAILED',formatDouyinError('REQUEST_FAILED'));});
    this.expiry={generation,result};
    try{return await result;}finally{if(this.expiry?.result===result)this.expiry=undefined;}
  }
  private async authDecision(policy:Douyin403Policy,cookie:string,generation:number,api:DouyinApiCategory):Promise<DouyinResult<never>>{
    const decision=await policy.resolve(cookie,api);
    if(!this.currentAuth(generation)||decision.kind==='cancelled')return fail('CANCELLED',formatDouyinError('CANCELLED'));
    if(decision.kind==='unauthenticated')return this.expireAuthentication(generation);
    return this.limited(decision);
  }
  private limited(decision:Extract<Douyin403Decision,{kind:'limited'}>):DouyinResult<never>{
    const code=decision.authenticated?'RATE_LIMITED':'TEMPORARILY_UNAVAILABLE';
    return {...fail<never>(code,formatDouyinError(code)),retryAfterMs:decision.retryAfterMs};
  }
  private readonly now:()=>number;
  private readonly signer:DouyinSigner;
  private readonly saved:NonNullable<DouyinClientOptions["savedStore"]>;
  private readonly detailRequests=new Map<string,Promise<DouyinResult<DouyinContent>>>();
  private readonly feedRequests=new Map<string,Promise<DouyinResult<DouyinFeedPage>>>();
  private detailTimes:number[]=[];
  private mediaTrafficStopped=false;private strictMediaTraffic=false;
  /** Background policy only; foreground operations retain their own API policy. */
  usePrestoreTrafficPolicy(){this.strictMediaTraffic=true;}
  stopMediaTraffic(){this.mediaTrafficStopped=true;}
  private readonly prefetchFailures=new Map<string,{result:Extract<DouyinResult<DouyinItem>,{ok:false}>;until:number}>();
  private readonly playbackResolutions=new Map<string,Promise<DouyinResult<DouyinItem>>>();
  private readonly feedCache=new PlaybackCache<string,{item:DouyinItem;resolvedAtMillis:number}>(4*1024*1024,FEED_CACHE_LIMIT,value=>playbackPayloadBytes(value.item));
  private readonly feedStore:DouyinFeedStore;
  private feedCursor:string|null=null;
  private feedHasMore=false;
  private readonly history:DouyinHistoryStore;

  constructor(private readonly options:DouyinClientOptions){this.feedStore=new DouyinFeedStore(options.historyStorage??options.secureStorage);this.history=new DouyinHistoryStore(options.historyStorage??options.secureStorage);this.now=options.now??Date.now;this.signer=options.signer??new ABogusSigner();this.saved=options.savedStore??new DouyinSavedStore(options.savedStorage??options.historyStorage??options.secureStorage,this.now);}
  async readCookie():Promise<string|null>{
    // A deliberate logout is authoritative in this guest, including failed cleanup.
    if(this.authentication==='logged-out')return null;
    const generation=this.authGeneration;
    if(this.cookieApplication?.generation===generation){await this.cookieApplication.result;return this.readCookie();}
    if(this.activeCookie!==null)return this.activeCookie;
    if(this.cookieRead?.generation===generation)return this.cookieRead.result;
    const result=(async()=>{
      const raw=await traceServiceWork("douyin.cookie.request",()=>this.options.secureStorage.get(COOKIE_KEY));
      if(generation!==this.authGeneration)return null;
      const value=traceServiceWork("douyin.cookie.result",()=>raw?.trim()||null,raw?.length??0);
      this.activeCookie=value;this.setAuth(value?'logged-in':'logged-out');return value;
    })();
    this.cookieRead={generation,result};
    try{return await result;}finally{if(this.cookieRead?.result===result)this.cookieRead=undefined;}
  }
  async verifyLoginCookie(raw:string){
    const cookie=raw.trim();
    if(!cookie)return 'unauthenticated' as const;
    const {result}=await verifyDouyinLoginCookie(cookie,this.options.auth403??{});
    return result;
  }
  async isLoggedIn(){return this.authentication==='unknown'?(await this.readCookie())!==null:this.authentication==='logged-in';}
  private clearFeedCache(){this.detailCacheTokens.clear();this.detailRequests.clear();this.feedRequests.clear();this.prefetchFailures.clear();this.detailTimes=[];this.playbackResolutions.clear();this.feedCache.clear();this.feedCursor=null;this.feedHasMore=false;}
  async applyCookie(raw:string,commitCookie:(value:string)=>Promise<void>=value=>this.options.secureStorage.set(COOKIE_KEY,value)){
    const value=raw.trim();if(!value)return fail<void>('NOT_LOGGED_IN','缺少有效 Cookie');
    const benchAttempt=douyinBench.attempt(this);
    const generation=++this.authGeneration;this.activeCookie=null;this.policy=undefined;this.forbiddenRequests.clear();this.clearFeedCache();this.mediaTrafficStopped=false;
    const result=this.enqueueCookie(async()=>{await this.rotateStockAuthorization();await commitCookie(value);await this.options.secureStorage.remove(DOUYIN_AUTH403_COOLDOWN_KEY);await this.feedStore.clear();if(generation===this.authGeneration){this.cookieApplication=undefined;this.activeCookie=value;this.setAuth('logged-in');if(benchAttempt)douyinBench.persisted(this,benchAttempt);}return {ok:true,data:undefined} as DouyinResult<void>;});
    this.cookieApplication={generation,result};this.setAuth('unknown');
    try{return await result;}finally{if(this.cookieApplication?.result===result)this.cookieApplication=undefined;}
  }
  async clearCookie(commitCookie?:()=>Promise<void>,cleanup?:()=>Promise<void>){
    const observation=douyinBench.authClear(this);
    const commit=commitCookie??(()=>this.options.secureStorage.remove(COOKIE_KEY,observation));
    this.authGeneration++;this.activeCookie=null;this.mediaTrafficStopped=false;this.setAuth('logged-out');this.policy=undefined;this.forbiddenRequests.clear();this.clearFeedCache();
    // Submit browser cleanup now, before a new login can submit browser authorization.
    // Keep its completion in the write chain so it cannot erase a newly applied Cookie.
    const extra=Promise.resolve().then(()=>cleanup?.()).then(()=>({status:'fulfilled',value:undefined} as const),reason=>({status:'rejected',reason} as const));
    await this.enqueueCookie(async()=>{
      const results=await Promise.allSettled([(async()=>{await this.rotateStockAuthorization();await commit();await this.options.secureStorage.remove(DOUYIN_AUTH403_COOLDOWN_KEY);await this.feedStore.clear();})()]);
      results.push(await extra);
      const failure=results.find(r=>r.status==='rejected');if(failure?.status==='rejected')throw failure.reason;
    });
  }
  logout(){return this.clearCookie(undefined,this.options.onLogout);}
  private async rotateStockAuthorization(){
    const previous=Number(await this.options.secureStorage.get(STOCK_AUTHORIZATION_KEY));
    await this.options.secureStorage.set(STOCK_AUTHORIZATION_KEY,String(Number.isSafeInteger(previous)&&previous>=0?previous+1:1));
  }
  /** Durable local generation; legacy inventory without this binding is invisible. */
  async stockAuthorizationScope():Promise<string|undefined>{
    await this.cookieWrites.catch(()=>{});const generation=this.authGeneration;
    if(!await this.isLoggedIn())return undefined;
    return this.enqueueCookie(async()=>{
      if(generation!==this.authGeneration)return undefined;
      let scope=await this.options.secureStorage.get(STOCK_AUTHORIZATION_KEY);
      if(!scope){scope='1';await this.options.secureStorage.set(STOCK_AUTHORIZATION_KEY,scope);}
      return generation===this.authGeneration?scope:undefined;
    });
  }
  async buildPlaybackHeaders():Promise<Record<string,string>>{return {...DOUYIN_PUBLIC_MEDIA_HEADERS};}
  private async get(path:string,params:Record<string,string>,method:'GET'|'POST',config?:DouyinRequestConfig,background?:import('../cloud/types.ts').RequestLifetime,stage?:(value:FeedStage)=>void):Promise<DouyinResult<DouyinWireBody>> {
    const requestStarted=Date.now(),elapsed=(start:number)=>Math.min(600000,Math.max(0,Date.now()-start));
    stage?.('auth_queue');
    await this.cookieWrites.catch(()=>{});
    stage?.('request_auth');
    const generation=this.authGeneration,cookie=await this.readCookie();
    if(generation!==this.authGeneration)return fail('CANCELLED',formatDouyinError('CANCELLED'));
    if(!cookie)return fail('NOT_LOGGED_IN','未登录');
    const profile=douyinRequestProfile(config??await resolveDouyinRequestConfig(this.options.requestConfig,cookie));params={...profile.params,...params};
    const api:DouyinApiCategory=path==='/aweme/v2/web/module/feed/'?'feed':path==='/aweme/v1/web/aweme/detail/'?'detail':'other';
    if(background&&(this.mediaTrafficStopped||this.strictMediaTraffic&&api==='detail'))return fail('TEMPORARILY_UNAVAILABLE','后台媒体请求已停止');
    const policy=this.recoveryPolicy(cookie,generation);
    if(policy){const limited=await policy.cooldown(api);if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));if(limited?.kind==='limited'){douyinRequestDiagnostic({category:api==='detail'?'detail':'feed',http_status:0,douyin_status_code:-1,challenge:false,signing_ok:false,cookie_present:!!cookie,retry_after_ms:limited.retryAfterMs,error_code:'cooldown'});return this.limited(limited);}}
    const policyVersion=policy.snapshotVersion(api);
    const rateLimited=async(retryAfterMs=0):Promise<DouyinResult<never>>=>{
      if(api==='detail'){
        const decision=await policy.coolEndpoint(api,retryAfterMs);
        if(decision.kind!=='limited'||!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        retryAfterMs=decision.retryAfterMs;
      }
      return {...fail('RATE_LIMITED',formatDouyinError('RATE_LIMITED')),httpStatus:429,...(retryAfterMs?{retryAfterMs}:{})};
    };
    const attempt=async():Promise<DouyinResult<DouyinWireBody>|{forbidden:true}>=>{
      if(background&&!background.isCurrent())return fail('CANCELLED',formatDouyinError('CANCELLED'));
      const observed:Parameters<typeof douyinRequestDiagnostic>[0]={request_queue_ms:elapsed(requestStarted),request_sign_ms:0,request_transport_ms:0,request_text_ms:0,request_status_ms:0,response_bytes:0,category:api==='detail'?'detail':'feed',http_status:0,douyin_status_code:-1,challenge:false,signing_ok:false,cookie_present:!!cookie,retry_after_ms:0,error_code:'cancelled'};
      let decode:ReturnType<typeof decodeDiagnostic>|undefined;
      try {
      if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
      let signed:string;const signStarted=Date.now();
      try{signed=await this.signer.sign({...params});observed.signing_ok=true;observed.request_sign_ms=elapsed(signStarted);}
      catch{observed.error_code='signing';appLogger.e('DouyinClient',`request failed path=${path} category=signing`);return fail('REQUEST_FAILED',formatDouyinError('REQUEST_FAILED'));}
      if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
      const active=policy?.activeCooldown(api);if(active){observed.error_code='cooldown';observed.retry_after_ms=active.retryAfterMs;return this.limited(active);}
      if(api==='detail'){
        this.detailTimes=this.detailTimes.filter(time=>time>this.now()-DOUYIN_DETAIL_WINDOW_MS);
        if(this.detailTimes.length>=DOUYIN_DETAIL_MAX_REQUESTS){observed.error_code='client_limit';observed.retry_after_ms=Math.max(1,this.detailTimes[0]+DOUYIN_DETAIL_WINDOW_MS-this.now());return {...fail<string>('TEMPORARILY_UNAVAILABLE',formatDouyinError('TEMPORARILY_UNAVAILABLE')),retryAfterMs:observed.retry_after_ms};}
        this.detailTimes.push(this.now());
      }
      const url=`https://www.douyin.com${path}?${query({...params,a_bogus:signed})}`;
      let decodingResponse=false;
      let decodeBytes:Uint8Array|undefined;
      const progress:MediaDecodeProgress={step:'piece',offset:0,portable:false};
      try{
        if(api==='detail')appLogger.i('DouyinDetail',JSON.stringify({event:'request',api:'detail',count:1,mode:'abogus_only'}));
        const transportStarted=Date.now();
        stage?.('request_io');
        let status:number,headers:Record<string,string>,fileProjection:HttpResponse['fileProjection'];
        ({status,headers,body:decodeBytes,fileProjection}=await this.options.transport.request({method,url,headers:{...profile.headers,Cookie:cookie,Accept:'application/json',...(method==='POST'?{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8'}:{})},
          background,timeoutMs:DOUYIN_NETWORK_TIMEOUT_MS,readTimeoutMs:DOUYIN_NETWORK_TIMEOUT_MS,acceptHttpErrors:true,...(method==='POST'?{body:new Uint8Array(0)}:{}),
          ...(api==='feed'?{fileProjection:{selection:douyinFeedSelection,tokens:['blocked'],rows:{field:'aweme_list',map:(row:unknown)=>parseDouyinItem(row,'feed')}}}:api==='detail'?{fileProjection:{selection:douyinDetailSelection,tokens:['blocked']}}:{})}));
        observed.request_transport_ms=elapsed(transportStarted);observed.response_bytes=Math.min(67108864,fileProjection?.size??decodeBytes.length);
        observed.http_status=status;observed.retry_after_ms=douyinRetryAfter(headers);
        if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        if(status===429){
          observed.error_code='http';
          return rateLimited(observed.retry_after_ms);
        }
        appLogger.d('DouyinClient',`response path=${path} status=${status}`);
        decodingResponse=true;
        let body:DouyinWireBody;
        const projection=fileProjection?.value;
        const textStarted=Date.now();
        if(projection){
          decodeBytes=undefined;
          stage?.('request_file_projection');
          switch(projection.kind){
            case 'object': body={fields:JSON.parse(projection.json),items:projection.mappedRows as readonly DouyinItem[]|undefined};break;
            case 'html': body='<html>';break;
            case 'empty': body='';break;
            case 'token': body=projection.index===0?'blocked':'';break;
            default:
              if(status===200){observed.error_code='decode';return fail('PARSE_FAILED',formatDouyinError('PARSE_FAILED'));}
              body='';
          }
        }else{
          stage?.('request_decode');
          body=await decodeMediaText(decodeBytes,'douyin',undefined,progress);
          if(progress.recovered)decode=decodeDiagnostic(decodeBytes,progress,'join',undefined);
          // Release the downloaded buffer before staging the decoded text for JSON projection.
          decodeBytes=undefined;
          if(api==='detail'&&status===200&&body.trim()&&body!=='blocked'&&!isDouyinHtmlChallenge(body)){
            try{
              const {projectJsonAsync}=await import('@podjs/framework/json');
              const fields=await projectJsonAsync(body,douyinDetailSelection);
              if(!fields||typeof fields!=='object'||Array.isArray(fields)){
                observed.error_code='decode';return fail('PARSE_FAILED',formatDouyinError('PARSE_FAILED'));
              }
              body={fields:fields as Record<string,unknown>};
            }catch{observed.error_code='decode';return fail('PARSE_FAILED',formatDouyinError('PARSE_FAILED'));}
          }
        }
        observed.request_text_ms=elapsed(textStarted);
        stage?.('request_status');
        const statusStarted=Date.now();
        const detailStatusCode=typeof body==='string'?(projection?undefined:await readDouyinStatusCode(body)):typeof body.fields.status_code==='number'?body.fields.status_code:undefined;
        observed.request_status_ms=elapsed(statusStarted);observed.douyin_status_code=Number.isInteger(detailStatusCode)&&detailStatusCode!>=-1&&detailStatusCode!<=2147483647?detailStatusCode!:-1;
        decodingResponse=false;
        if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        if(typeof body==='string'&&isDouyinHtmlChallenge(body)){observed.challenge=true;observed.error_code='challenge';
          appLogger.w('DouyinDetail',JSON.stringify({event:'challenge',api:'detail',count:1,mode:'abogus_only'}));
          const decision=await policy.coolEndpoint(api);
          if(!this.currentAuth(generation)||decision?.kind==='cancelled')return fail('CANCELLED',formatDouyinError('CANCELLED'));
          observed.retry_after_ms=decision?.kind==='limited'?decision.retryAfterMs:30000;return {...fail('TEMPORARILY_UNAVAILABLE',formatDouyinError('TEMPORARILY_UNAVAILABLE')),retryAfterMs:observed.retry_after_ms};
        }
        if(status===403){observed.error_code='forbidden';appLogger.e('DouyinClient',`request failed path=${path} category=http status=403`);this.metric({stage:'forbidden',api,count:1});return {forbidden:true};}
        if(status!==200){observed.error_code='http';appLogger.e('DouyinClient',`request failed path=${path} category=http status=${status}`);return fail('REQUEST_FAILED',`请求失败，状态码：${status}（仅支持200）`);}
        if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        if(typeof body==='string'&&(!body.trim()||body==='blocked')){observed.error_code=body==='blocked'?'blocked':'empty';
          appLogger.w('DouyinClient',`request failed path=${path} category=authentication reason=${body==='blocked'?'blocked':'empty'}`);
          return this.authDecision(policy,cookie,generation,api);
        }
        const statusCode=detailStatusCode;
        if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        if(statusCode===8){observed.error_code='api_status';appLogger.w('DouyinClient',`request failed path=${path} category=authentication reason=status8`);return this.expireAuthentication(generation);}
        if(statusCode!==undefined&&statusCode!==0){observed.error_code='api_status';return fail('REQUEST_FAILED',formatDouyinError('REQUEST_FAILED'));}
        observed.error_code='success';await policy.successful(policyVersion,api);
        return this.currentAuth(generation)?{ok:true,data:body}:fail('CANCELLED',formatDouyinError('CANCELLED'));
      }catch(error){
        if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        if(decodingResponse&&decodeBytes)decode=decodeDiagnostic(decodeBytes,progress,progress.step,error);
        const failure=mediaRequestFailure(error);observed.error_code=decodingResponse?'decode':failure.category==='http'&&failure.status===403?'forbidden':failure.category;observed.http_status=failure.status??observed.http_status;
        if(failure.response){observed.http_status=failure.response.httpStatus;observed.response_bytes=failure.response.responseBytes;}
        if(failure.status===429)return rateLimited();
        if(failure.status===403){appLogger.e('DouyinClient',`request failed path=${path} category=${failure.category} status=403`);this.metric({stage:'forbidden',api,count:1});return {forbidden:true};}
        appLogger.e('DouyinClient',`request failed path=${path} category=${failure.category}${failure.status===undefined?'':` status=${failure.status}`}`);
        return {...fail(failure.category==='cancelled'?'CANCELLED':'REQUEST_FAILED',failure.status===undefined?formatDouyinError('REQUEST_FAILED'):`请求失败，状态码：${failure.status}（仅支持200）`),...(failure.category!=='decode'&&isTransportFailure(error)?{networkFailure:true}:{})};
      }
      } finally {douyinRequestDiagnostic(observed,decode);}
    };
    const first=await attempt();if(!('forbidden' in first))return first;
    if(background&&this.strictMediaTraffic){this.stopMediaTraffic();return fail('TEMPORARILY_UNAVAILABLE','媒体请求已停止');}
    if(background)return fail('REQUEST_FAILED',formatDouyinError('REQUEST_FAILED'));
    if(!this.recoveryEnabled())return this.authDecision(policy,cookie,generation,api);
    const key=JSON.stringify([generation,method,path,params]),existing=this.forbiddenRequests.get(key);if(existing)return existing;
    if(this.forbiddenRequests.size>=4)return {...fail<string>('TEMPORARILY_UNAVAILABLE',formatDouyinError('TEMPORARILY_UNAVAILABLE')),retryAfterMs:1500};
    const pending=(async():Promise<DouyinResult<DouyinWireBody>>=>{
      try{await policy.backoff(api);}catch{return fail('CANCELLED',formatDouyinError('CANCELLED'));}
      if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
      const limited=await policy.cooldown(api);if(limited?.kind==='limited'){douyinRequestDiagnostic({category:api==='detail'?'detail':'feed',http_status:0,douyin_status_code:-1,challenge:false,signing_ok:false,cookie_present:!!cookie,retry_after_ms:limited.retryAfterMs,error_code:'cooldown'});return this.limited(limited);}
      const retried=await attempt();
      if('forbidden' in retried)return this.authDecision(policy,cookie,generation,api);
      if(!retried.ok&&retried.code==='NOT_LOGGED_IN')return this.expireAuthentication(generation);
      return retried;
    })();
    this.forbiddenRequests.set(key,pending);
    try{return await pending;}finally{if(this.forbiddenRequests.get(key)===pending)this.forbiddenRequests.delete(key);}
  }
  private cachePrefetchFailure(id:string,result:Extract<DouyinResult<DouyinItem>,{ok:false}>){
    if(result.code==='CANCELLED')return;
    this.prefetchFailures.delete(id);this.prefetchFailures.set(id,{result,until:isDouyinTemporaryFailure(result.code)?this.now()+(result.retryAfterMs??30000):Infinity});
    while(this.prefetchFailures.size>60)this.prefetchFailures.delete(this.prefetchFailures.keys().next().value!);
  }
  playbackMemoryStats(){return {feedEntries:this.feedCache.size,feedBytes:this.feedCache.bytes,...this.feedStore.memoryStats()};}
  async removePlaybackSource(id:string,url:string,priorWrites?:Promise<unknown>):Promise<void>{
    const cached=this.feedCache.get(id);
    if(cached){
      const item=withoutDouyinSource(cached.item,url);
      if(item?.playUrl)this.cacheItem(item,cached.resolvedAtMillis);
      else this.feedCache.delete(id);
    }
    if(priorWrites)await priorWrites;
    await this.feedStore.removeSource(id,url);
  }
  private cacheItem(item:DouyinItem,resolvedAtMillis:number){
    this.feedCache.delete(item.awemeId);this.feedCache.set(item.awemeId,{item,resolvedAtMillis});
    while(this.feedCache.size>FEED_CACHE_LIMIT)this.feedCache.delete(this.feedCache.keys().next().value!);
  }
  private freshFeedItem(awemeId:string):DouyinItem|null{
    const cached=this.feedCache.get(awemeId);if(!cached)return null;
    if(!cached.item.playUrl.trim()||this.now()>=douyinMediaExpiry(cached.item.playUrl,cached.resolvedAtMillis)){this.feedCache.delete(awemeId);return null;}
    return cached.item;
  }
  async fetchFeedPage(input:FeedRequestOptions={}):Promise<DouyinResult<DouyinFeedPage>>{
    if(input.background&&this.mediaTrafficStopped)return fail('TEMPORARILY_UNAVAILABLE','后台媒体请求已停止');
    if(input.background)return this.fetchFeedPageInner(input);
    const key=JSON.stringify([this.authGeneration,input.cursor?.trim()||null,input.count??10,input.deferPersistence===true,input.publishBeforeSave===true]);
    let pending=this.feedRequests.get(key);if(!pending){pending=this.fetchFeedPageInner(input);this.feedRequests.set(key,pending);}
    try{return await pending;}finally{if(this.feedRequests.get(key)===pending)this.feedRequests.delete(key);}
  }
  private async fetchFeedPageInner(input:FeedRequestOptions={},refreshId?:string):Promise<DouyinResult<DouyinFeedPage>> {
    const seq=benchmark.begin('feed_stage',{feed_stage:'credentials'});
    const stage=(feed_stage:FeedStage)=>benchmark.mark('feed_stage',seq,{feed_stage});
    const generation=this.authGeneration;
    const cookie=await this.readCookie();
    stage('request_config');
    const config=await resolveDouyinRequestConfig(this.options.requestConfig,cookie);
    if(generation!==this.authGeneration)return fail('CANCELLED',formatDouyinError('CANCELLED'));
    // Continuation overlaps playback. Bound the bytes that coexist in the
    // response buffer, decoded text and projection for a budgeted process.
    const limit=input.deferPersistence&&processMemoryBudgetBytes()>0?BUDGETED_REFILL_ITEMS:20;
    const count=Math.max(1,Math.min(limit,boundedVideoPageSize(input.count,videoOptEnabled('traffic'),10))),cursor=input.cursor?.trim()||null;
    const storage=this.options.historyStorage??this.options.secureStorage,key=cookie?douyinFeedSeenKey(cookie):'';
    let params:Record<string,string>={count:String(count)},web:ReturnType<NonNullable<DouyinClientOptions['webFeedPagination']>>|undefined;
    if(config.webPagination&&this.options.webFeedPagination){
      web=this.options.webFeedPagination({cursor,count,presentedIds:await readDouyinSeenIds(storage,key)});params={...web.params,count:String(count)};
    }else{
      if(config.webPagination)appLogger.w('DouyinFeed','pagination contract=unconfigured mode=legacy');
      if(cursor){params.cursor=cursor;params.max_cursor=cursor;}
    }
    if(generation!==this.authGeneration)return fail('CANCELLED',formatDouyinError('CANCELLED'));
    stage('transport');
    const r=await this.get('/aweme/v2/web/module/feed/',params,'POST',config,input.background,stage);
    stage('transport_done');
    if(input.background&&!input.background.isCurrent())return fail('CANCELLED',formatDouyinError('CANCELLED'));if(!r.ok)return r;
    try{
      stage('projecting');
      const parsed=await (typeof r.data==='string'?parseDouyinFeedAsync(r.data,stage):mapProjectedDouyinFeed(r.data.fields,stage,r.data.items)),resolvedAtMillis=this.now();
      stage('mapping_done');
      if(web)parsed.nextCursor=web.nextCursor(parsed);
      stage('storage_wait');
      return await this.enqueueCookie(async():Promise<DouyinResult<DouyinFeedPage>>=>{
        stage('storage_enter');
        if(input.background&&!input.background.isCurrent()||!cookie||!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        const {ids}=await readDouyinSeenRecord(storage,key);
        stage('seen_read');
        if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        const filtered=selectUnseenDouyinPage(parsed.items,ids);
        // Empty/duplicate pages keep the server continuation; the queue bounds refill work.
        const data={...parsed,items:filtered.items};
        // Queue the durable write before returning; logout/account replacement
        // still queues clear() after it. Pager metadata need not await every item
        // write while the foreground is consuming the last cached neighbours.
        const saved=this.feedStore.save(FEED_KEY,{items:data.items.slice(0,20),cursor:data.nextCursor,hasMore:data.hasMore,anchorAwemeId:null,savedAtMillis:resolvedAtMillis,resolved:Object.fromEntries(data.items.map(item=>[item.awemeId,resolvedAtMillis]))});
        if(input.deferPersistence||input.publishBeforeSave)void saved.catch(()=>appLogger.w('DouyinFeed','prefetch snapshot write failed'));
        else {stage('persist_wait');await saved;}
        if(!this.currentAuth(generation))return fail('CANCELLED',formatDouyinError('CANCELLED'));
        for(const item of data.items)this.cacheItem(item,resolvedAtMillis);
        // A current clip is already marked presented. Match its new URL before
        // recommendation suppression without reintroducing it in visible feeds.
        const refreshed=refreshId?parsed.items.find(item=>item.awemeId===refreshId):undefined;
        if(refreshed&&!data.items.includes(refreshed))this.cacheItem(refreshed,resolvedAtMillis);
        this.feedCursor=data.nextCursor;this.feedHasMore=data.hasMore;
        appLogger.i('DouyinFeed',JSON.stringify({filteredCount:filtered.filteredCount}));
        stage('ready');
        return {ok:true,data:refreshId?{...data,items:refreshed?[refreshed]:[]}:data,source:'network'};
      });
    }catch{stage('failed');appLogger.e('DouyinClient','feed failed category=parse_or_cache');return fail('PARSE_FAILED',formatDouyinError('PARSE_FAILED'));}
  }
  feedSnapshot(){const items:DouyinItem[]=[];for(const id of [...this.feedCache.keys()]){const item=this.freshFeedItem(id);if(item)items.push(item);}return {items:items.slice(-40),cursor:this.feedCursor,hasMore:this.feedHasMore};}
  async fetchDetail(awemeId:string,options:{forceRefresh?:boolean;freshRequest?:boolean}={}):Promise<DouyinResult<DouyinContent>>{
    const id=awemeId.trim();if(!id)return fail('PARSE_FAILED','缺少 awemeId');
    const cached=this.freshFeedItem(id);if(cached&&!options.forceRefresh&&!options.freshRequest)return {ok:true,data:{kind:'video',item:cached},source:'feed-cache'};
    const key=options.freshRequest?JSON.stringify([id,++this.reloadSequence]):id;
    const pending=this.detailRequests.get(key);if(pending)return pending;
    const cacheToken={};this.detailCacheTokens.set(id,cacheToken);
    const generation=this.authGeneration;
    const work=(async():Promise<DouyinResult<DouyinContent>>=>{
      const r=await this.get('/aweme/v1/web/aweme/detail/',{aweme_id:id},'GET');
      if(!r.ok&&r.code==='NOT_LOGGED_IN')return r;
      if(generation!==this.authGeneration)return fail('CANCELLED',formatDouyinError('CANCELLED'));
      if(!r.ok)return r;
      try{const raw=r.data;const data=traceServiceWork('douyin.detail.parse',()=>typeof raw==='string'?parseDouyinDetail(raw):mapDouyinDetail(raw.fields));if(!data)return fail('resolution_limit',formatDouyinError('resolution_limit'));if(data.kind==='video'&&this.detailCacheTokens.get(id)===cacheToken)this.cacheItem(data.item,this.now());return {ok:true,data,source:'network'};}
      catch{return fail('PARSE_FAILED',formatDouyinError('PARSE_FAILED'));}
    })();this.detailRequests.set(key,work);
    try{return await work;}finally{if(this.detailRequests.get(key)===work)this.detailRequests.delete(key);if(this.detailCacheTokens.get(id)===cacheToken)this.detailCacheTokens.delete(id);}
  }
  private async resolvePlaybackInner(awemeId:string,options:DouyinPlaybackOptions={}):Promise<DouyinResult<DouyinItem>>{
    if(options.prefetch&&this.mediaTrafficStopped)return fail('TEMPORARILY_UNAVAILABLE','后台媒体请求已停止');
    if(options.prefetch&&this.strictMediaTraffic&&options.allowDetail!==false)return fail('TEMPORARILY_UNAVAILABLE','后台不得补取详情');
    const id=awemeId.trim();
    const cached=this.freshFeedItem(id);if(cached&&!options.forceRefresh&&!options.freshRequest)return {ok:true,data:cached,source:'feed-cache'};
    if(options.allowDetail===false){
      // The live queue owns its feed metadata independently of the process LRU
      // and its soft five-minute TTL. Neither can turn a swipe into a detail API.
      const item=options.feedItem?applyPreferredDouyinPlayback(options.feedItem):undefined;
      if(!options.forceRefresh&&item?.awemeId===id&&item.playUrl.trim()&&this.now()<douyinMediaExpiry(item.playUrl,this.now()))return {ok:true,data:item,source:'feed-cache'};
      if(!item?.playUrl.trim())return fail('UNSUPPORTED','推荐内容缺少视频播放地址');
      // A known expired/rejected CDN URL is refreshed only through feed. Detail
      // remains an explicit caller choice with its own endpoint cooldown.
      if(options.prefetch)return fail('TEMPORARILY_UNAVAILABLE','后台播放地址已过期');
      // Use the same bounded response and deferred snapshot as a live refill.
      // A cold playback target should not hold the authorization lane during disk writes.
      const page=await this.fetchFeedPageInner({count:12,deferPersistence:processMemoryBudgetBytes()>0,publishBeforeSave:true},id);if(!page.ok)return page;
      const refreshed=page.data.items.find(value=>value.awemeId===id&&value.playUrl.trim());
      return refreshed?{ok:true,data:refreshed,source:'feed-cache'}:{...fail<DouyinItem>('TEMPORARILY_UNAVAILABLE','推荐播放地址暂不可用'),retryAfterMs:1500};
    }
    const failure=this.prefetchFailures.get(id);if(options.prefetch&&failure&&failure.until>this.now())return failure.result;
    const r=await this.fetchDetail(id,options);
    return !r.ok?r:r.data.kind==='video'?{ok:true,data:r.data.item,source:r.source}:fail('UNSUPPORTED','此内容没有视频播放流');
  }
  async resolvePlayback(awemeId:string,options:DouyinPlaybackOptions={}):Promise<DouyinResult<DouyinItem>>{
    const start=Date.now(),id=awemeId.trim(),key=JSON.stringify([id,options.prefetch===true,options.forceRefresh===true,options.allowDetail!==false,options.feedItem?.playUrl,...(options.freshRequest?[++this.reloadSequence]:[])]);const cached=!options.forceRefresh&&!options.freshRequest?this.freshFeedItem(id):null;let pending=cached?Promise.resolve<DouyinResult<DouyinItem>>({ok:true,data:cached,source:'feed-cache'}):this.playbackResolutions.get(key);if(!pending){pending=this.resolvePlaybackInner(id,options);this.playbackResolutions.set(key,pending);}let result:DouyinResult<DouyinItem>;try{result=await pending;}finally{if(this.playbackResolutions.get(key)===pending)this.playbackResolutions.delete(key);}
    if(result.ok){const item=await decodableDouyinItem(applyPreferredDouyinPlayback(validatedDouyinPlaybackItem(result.data)));if(!item.playUrl.trim()){const unavailable=fail<DouyinItem>('UNSUPPORTED','没有可用的视频播放流');if(options.prefetch)this.cachePrefetchFailure(id,unavailable);return unavailable;}const v=item.variants?.find(v=>v.playUrl===item.playUrl);const trace=new VideoPlaybackTrace('douyin',start);trace.event('api',{apiMs:Date.now()-start,cacheHit:result.source==='feed-cache'?1:0});trace.event('candidate',{width:v?.width,height:v?.height,bitrate:v?.bitrate});for(const url of [item.playUrl,...(item.variants?.find(v=>v.playUrl===item.playUrl)?.playUrls??[]).slice(0,8)])registerVideoResolution(url,trace);appLogger.i('DouyinTiming',`resolve ms=${Date.now()-start} outcome=ok source=${result.source??'network'} codec=${v?.codec??'unknown'} resolution=${v?normalizedDouyinResolution(v)??0:0} bitrate=${v?.bitrate??0}`);return {...result,data:item};}
    if(options.prefetch)this.cachePrefetchFailure(id,result);
    appLogger.i('DouyinTiming',`resolve ms=${Date.now()-start} outcome=${result.code}`);return result;
  }
  resetPrefetchFailures(){this.prefetchFailures.clear();}
  async clearPlaybackWindow(){this.clearFeedCache();await this.feedStore.clear();}
  private async restoreSnapshot(kind:'feed'|'queue'):Promise<RecentFeed>{
    const generation=this.authGeneration;
    const current=()=>generation===this.authGeneration&&(generation===0||this.authentication!=='logged-out');
    if(this.cookieApplication)await this.cookieApplication.result;
    if(!current())return emptyRecentFeed();
    const snapshot=kind==='feed'?await this.feedStore.bootstrap():await this.feedStore.read(QUEUE_KEY);
    if(!current())return emptyRecentFeed();
    traceServiceWork('douyin.restore.result',()=>{
      this.freshPlaybackSnapshot(snapshot);
      if(kind==='feed'){this.feedCursor=snapshot.cursor;this.feedHasMore=snapshot.hasMore;}
    });
    return snapshot;
  }
  restoreFeed(){return this.restoreSnapshot('feed');}
  async saveRecentWindow(items:DouyinItem[],anchorAwemeId:string,cursor:string|null,hasMore:boolean){
    const generation=this.authGeneration;
    const start=recentStart(items,anchorAwemeId);
    const normalized=start<0?await normalizeItemsInTurns(items):await normalizeItemsInTurns(items.slice(start),40);
    const index=normalized.findIndex(item=>item.awemeId===anchorAwemeId);
    if(index<0||generation!==this.authGeneration)return;
    const bootstrap=normalized.slice(index,index+40),window=bootstrap.slice(0,4);
    const snapshot={anchorAwemeId,cursor,hasMore,savedAtMillis:this.now(),resolved:Object.fromEntries(bootstrap.map(item=>[item.awemeId,this.feedCache.get(item.awemeId)?.resolvedAtMillis??0]))};
    await this.feedStore.save(RECENT_KEY,{...snapshot,items:window});
    appLogger.d("DouyinFeedVM",`persist recent window reason=playback anchor=${logPlatformId(anchorAwemeId)} items=${window.length}`);
    if(generation===this.authGeneration)await this.feedStore.save(FEED_KEY,{...snapshot,items:bootstrap});
  }

  async savePlaybackQueue(items:DouyinItem[],anchorAwemeId:string,cursor:string|null,hasMore:boolean){
    await this.feedStore.save(QUEUE_KEY,{items:items.slice(0,200),anchorAwemeId,cursor,hasMore,savedAtMillis:this.now(),resolved:Object.fromEntries(items.map(item=>[item.awemeId,this.feedCache.get(item.awemeId)?.resolvedAtMillis??0]))});
  }
  /** Expired persisted items remain durable, but never enter the playable UI or prewarm window.
   * Feed and queue snapshots use the original resolution time, never the restore time. */
  freshPlaybackSnapshot(snapshot:RecentFeed):RecentFeed{
    const items=snapshot.items.filter(item=>{const at=Number(snapshot.resolved[item.awemeId]);return Number.isFinite(at)&&!!item.playUrl.trim()&&this.now()<douyinMediaExpiry(item.playUrl,at);});
    for(const item of items){const at=Number(snapshot.resolved[item.awemeId]),prior=this.feedCache.get(item.awemeId);if(!prior||at>prior.resolvedAtMillis)this.cacheItem(item,at);}
    return {...snapshot,items,anchorAwemeId:items.some(item=>item.awemeId===snapshot.anchorAwemeId)?snapshot.anchorAwemeId:null};
  }
  restorePlaybackQueue(){return this.restoreSnapshot('queue');}

  prepareHistory(){return this.history.initialize();}
  recordHistory(item:DouyinItem){return this.history.record(item,this.now());}
  recordPresented(item:DouyinItem):Promise<void>{
    const generation=this.authGeneration;
    const remember=(async()=>{
      if(!item.awemeId.trim()||!item.playUrl.trim())return;
      const cookie=await this.readCookie();
      if(cookie)await this.enqueueCookie(async()=>{
        if(!this.currentAuth(generation))return;
        const store=this.options.historyStorage??this.options.secureStorage,key=douyinFeedSeenKey(cookie);
        const {raw,ids}=await readDouyinSeenRecord(store,key);
        if(!this.currentAuth(generation))return;
        const next=JSON.stringify(updateRecommendationSet(ids,[item.awemeId]));
        if(next!==raw)await store.set(key,next);
      });
    })();return remember;
  }
  async findLocalItem(id:string):Promise<DouyinItem|undefined>{
    const history=await this.history.find(id).catch(()=>undefined);
    if(history)return history.item;
    if(this.saved.find)return this.saved.find(id).catch(()=>undefined);
    return (await this.saved.list().catch(()=>[])).find(entry=>entry.item.awemeId===id)?.item;
  }
  listHistory():Promise<DouyinHistoryEntry[]>{return this.history.list();}
  clearHistory(){return this.history.clear();}
  markWatchedId(awemeId:string){return this.history.mark(awemeId);}
  listWatchedIds():Promise<string[]>{return this.history.watched();}
  async clearWatchActivity(){await this.clearHistory();}
  async getSavedState(awemeId:string){return this.saved.state(awemeId);}
  async listSaved(kind?:DouyinSavedKind){return (await this.saved.list(kind)).map(entry=>({...entry,item:applyPreferredDouyinPlayback(entry.item)}));}
  async setSaved(item:DouyinItem,kind:DouyinSavedKind,saved:boolean){return this.saved.set(applyPreferredDouyinPlayback(item),kind,saved);}
  async toggleSaved(item:DouyinItem,kind:DouyinSavedKind){return this.saved.toggle(applyPreferredDouyinPlayback(item),kind);}
  async search(_query:string):Promise<DouyinResult<never>>{return fail("UNSUPPORTED","原 Android 抖音仓库没有搜索契约，未发送网络请求");}
  async interact(_awemeId:string,_action:DouyinInteraction):Promise<DouyinResult<never>>{return fail("UNSUPPORTED","原 Android 抖音仓库没有互动写入契约，未发送网络请求");}
}
