import {watchSyncHeaders} from '../sync-v3/capability';
import {cloudFormatFailure,emitCloudFormat,type CloudFormatHttpMetric} from './format-diagnostic';
import {parseContentState,contentGenerationValid,contentWrite} from './content-lifecycle';
import {cloudDisabled,type CloudGuard} from './guard';
import {utf8Encode,utf8Decode,type CloudClientOptions,type CloudBootstrap,type RegisteredCloudDevice,type HttpTransport,type HttpResponse} from './types';

const jsonBytes = (value: unknown) => utf8Encode(JSON.stringify(value));
const text = (body: Uint8Array) => utf8Decode(body);
const parse = (response: HttpResponse): any => { const s = text(response.body); return s.trim() ? JSON.parse(s) : {}; };

export function header(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) if (key.toLowerCase() === wanted) return headers[key];
  return undefined;
}
export class CloudRequestError extends Error {
  constructor(readonly status:number,readonly code:string){super(`Cloud HTTP ${status}${code?' '+code:''}`);}
}
export function requireOk(response: HttpResponse): any {
  if (response.status < 200 || response.status >= 300) {let code='';try{const e=parse(response);const value=typeof e.error==='string'?e.error:typeof e.error?.code==='string'?e.error.code:e.code;if(typeof value==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(value))code=value;}catch{}throw new CloudRequestError(response.status,code.trim());};
  return parse(response);
}
function member(v: any) { return { plan: v.plan || "free", active: !!v.active, writable: !!v.writable, readable: !!v.readable, quotaBytes: Number(v.quotaBytes || 0), usedBytes: Number(v.usedBytes || 0), reservedBytes: Number(v.reservedBytes || 0), retentionDays: v.retentionDays == null ? null : Number(v.retentionDays), readOnlyAt: v.readOnlyAt == null ? null : String(v.readOnlyAt), deleteAfter: v.deleteAfter == null ? null : String(v.deleteAfter) }; }
export class WatchCloudBootstrapClient {
  private epoch?:string;private generation?:string;
  private requiredFormatFeatures:string[]=[];private featureScope?:string;
  get requiredFeatures(){return [...this.requiredFormatFeatures];}
  protected observeRequiredFeatures(raw:any){
    if(raw.requiredFeatures===undefined)return;
    const features=raw.requiredFeatures;if(!Array.isArray(features)||features.length>16||features.some(f=>typeof f!=='string'||!/^[a-z0-9][a-z0-9.-]{0,47}$/.test(f))||new Set(features).size!==features.length)throw new CloudRequestError(426,'cloud_format_upgrade_required');
    const scope=typeof raw.libraryEpoch==='string'&&contentGenerationValid(raw.contentGeneration)?raw.libraryEpoch+':'+raw.contentGeneration.toLowerCase():undefined;
    if(scope&&this.featureScope&&scope!==this.featureScope)this.requiredFormatFeatures=[];
    if(scope)this.featureScope=scope;this.requiredFormatFeatures=[...new Set([...this.requiredFormatFeatures,...features])].sort();
  }
  setContentGeneration(generation:string){if(!contentGenerationValid(generation))throw new CloudRequestError(426,'client_upgrade_required');this.generation=generation.toLowerCase();}
  protected contentResponse(value:unknown){const state=parseContentState(value);if(this.generation&&state.contentGeneration!==this.generation)throw new CloudRequestError(409,'cloud_content_rebuild_required');this.observeRequiredFeatures(value);return state;}
  setEpoch(epoch:string){this.epoch=epoch;}
  constructor(protected readonly http: HttpTransport, protected readonly options: CloudClientOptions, protected readonly guard: CloudGuard = cloudDisabled) {}
  protected async request(method: string, path: string, body?: unknown,raw?:Uint8Array,r48Write=false): Promise<HttpResponse> {
    this.guard.require();
    // This build reads provenance but cannot publish it. Consumption ACKs,
    // GET/bootstrap and cancellation remain available; never invent a header.
    if(this.requiredFormatFeatures.length&&((method==='POST'&&['/functions/v1/cloud/records','/functions/v1/cloud/snapshots/reserve','/functions/v1/cloud/snapshots/complete'].includes(path))||(method==='PUT'&&path.startsWith('/functions/v1/cloud/uploads/'))))throw new CloudRequestError(426,'cloud_format_upgrade_required');
    const token=this.options.refreshToken?await this.options.refreshToken(false):this.options.accessToken;
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${token}`, ...watchSyncHeaders };
    if(method!=='GET'&&path.startsWith('/functions/v1/cloud/')&&!path.endsWith('/bootstrap')){
      const epoch=this.epoch??this.options.libraryEpoch;if(!epoch)throw Error('client_upgrade_required');headers['x-watchrss-library-epoch']=epoch;
    }
    if(contentWrite(method,path)){if(!this.generation)throw new CloudRequestError(426,'client_upgrade_required');headers['x-watchrss-content-generation']=this.generation;}
    if(r48Write)headers['x-watchrss-r48-write-v1']='1';
    if (this.options.apikey) headers.apikey = this.options.apikey;
    if (this.options.deviceAccessToken) headers["x-watchrss-device-authorization"] = `Bearer ${this.options.deviceAccessToken}`;
    if (this.options.appVersion) headers["X-WatchRSS-App-Version"] = this.options.appVersion;
    if(raw)headers["content-type"]="application/octet-stream";
    else if (body !== undefined) headers["content-type"] = "application/json; charset=utf-8";
    const request={ method, url: this.options.baseUrl.replace(/\/$/, "") + path, headers, body: raw??(body === undefined ? undefined : jsonBytes(body)) };
    const operation:CloudFormatHttpMetric['operation']|undefined=path.endsWith('/format-capabilities')?'capabilities':path.endsWith('/snapshots/reserve')?'reserve':path.endsWith('/snapshots/complete')?'complete':method==='PUT'&&path.startsWith('/functions/v1/cloud/uploads/')?'upload':undefined;
    const send=async()=>{
      const started=(this.options.now??Date.now)();
      try{const response=await this.http.request(request);if(operation)emitCloudFormat(this.options.formatDiagnostic,{event:'format-http',operation,status:response.status,success:response.status>=200&&response.status<300,category:response.status>=200&&response.status<300?'none':cloudFormatFailure(undefined,response.status),durationMillis:Math.max(0,(this.options.now??Date.now)()-started),submittedBytes:request.body?.length??0,responseBytes:response.body.length});return response;}
      catch(error){if(operation)emitCloudFormat(this.options.formatDiagnostic,{event:'format-http',operation,status:0,success:false,category:'transport',durationMillis:Math.max(0,(this.options.now??Date.now)()-started),submittedBytes:request.body?.length??0,responseBytes:0});throw error;}
    };
    let response=await send();
    if(response.status===401&&this.options.refreshToken){this.guard.require();headers.authorization=`Bearer ${await this.options.refreshToken(true,headers.authorization.slice(7))}`;response=await send();}
    if(response.status===401)await this.options.onUnauthorized?.();
    if(response.status===409){let error='';try{error=parse(response).error;}catch{}if(error==='library_epoch_mismatch'){this.epoch=undefined;await this.options.onEpochMismatch?.();throw Error('library_epoch_mismatch');}}
    if(response.status===426){let code='client_upgrade_required';try{const error=parse(response).error,value=typeof error==='string'?error:error?.code;if(typeof value==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(value))code=value;}catch{}throw new CloudRequestError(426,code);}
    return response;
  }
  async bootstrap(): Promise<CloudBootstrap> { const j = requireOk(await this.request("POST", "/functions/v1/cloud/bootstrap", {})); this.observeRequiredFeatures(j); return { ...parseContentState(j),...(j.syncV2===undefined?{}:{syncV2:j.syncV2}),libraryEpoch:j.libraryEpoch,keyVersionFloor:j.keyVersionFloor,keyCommitments:j.keyCommitments, member: member(j.member), devices: (j.devices || []).map((v: any): RegisteredCloudDevice => ({ deviceId: String(v.deviceId), platform: String(v.platform), displayName: String(v.displayName || ""), publicKeySpki: String(v.publicKeySpki || ""), keyVersion: Number(v.keyVersion || 1), lastSequence: Number(v.lastSequence || 0), watchSelfRegisteredAt: typeof v.watchSelfRegisteredAt === "string" ? v.watchSelfRegisteredAt : null, attestation:v.attestation,attestationKeyVersion:v.attestationKeyVersion,revokedAt: v.revokedAt == null ? null : String(v.revokedAt) })), keyEnvelopes: (j.keyEnvelopes || []).map((v: any) => ({ id: String(v.id), recipientType: String(v.recipientType), recipientDeviceId: v.recipientDeviceId == null ? null : String(v.recipientDeviceId), envelope: { algorithm: String(v.algorithm), keyVersion: Number(v.keyVersion), wrappedKeyBase64: String(v.wrappedKeyBase64), nonceBase64: String(v.nonceBase64), ephemeralPublicKeySpki: v.ephemeralPublicKeySpki == null ? null : String(v.ephemeralPublicKeySpki) } })) }; }
}
