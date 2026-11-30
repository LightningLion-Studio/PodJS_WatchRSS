import {createCloudHostPrimitives,type CloudHostRequest} from './host-primitives';
import type {CloudGuard} from './guard';
import type {RestoreCallsite} from './restore-callsite';
import {WatchCloudCodec} from './codec';
import {WatchCloudCache} from './cache';
import {WatchCloudStateStore} from './state';
import {WatchCloudClient} from './client';
import type {CloudClientOptions,HttpTransport,CloudUploadObject} from './types';
export type {CloudHostRequest} from './host-primitives';

export function createCloudHostPorts(rawRequest:CloudHostRequest,guard:CloudGuard,site:RestoreCallsite='runtime'){
 const ports=createCloudHostPrimitives(rawRequest,guard,site);
 const {crypto,v2Crypto,files,store}=ports;
 function foundation(userId:string,deviceId:string,http:HttpTransport,options:CloudClientOptions){
 guard.require();if(!userId||!deviceId)throw Error('云同步缺少账号或设备身份');
 const {keys,scopedStore}=ports.keyring(options.baseUrl,options.assertCurrent);
 const cache=new WatchCloudCache(files,crypto.sha256,guard,options.baseUrl),state=new WatchCloudStateStore(scopedStore,userId,deviceId,guard,options.baseUrl);
 const invalidate=async()=>{await keys.clear(userId);await state.clear();await cache.clear(userId);};
 const client=new WatchCloudClient(http,{...options,onEpochMismatch:invalidate},crypto,guard);
 return {
  crypto,v2Crypto,files,store,invalidate,codec:new WatchCloudCodec(crypto,guard,{writeV1:()=>client.r48WriteEnabled}),
  keys,cache,state,
  client,
  uploader:{upload:(target:CloudUploadObject,bytes:Uint8Array)=>client.uploadObject(target,bytes)},
 };
}

 return {...ports,foundation};
}
