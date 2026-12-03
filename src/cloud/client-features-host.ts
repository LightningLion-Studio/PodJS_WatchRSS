import {versionCode} from '../../pod.config.json';
import {installationId, telemetryTransport} from '../telemetry/host';
import type {WatchBleFeatures} from '../sync/session';
import {evaluateWatchFeature,requestWatchClientConfig} from './head-poll';

const origin='https://sly-data-plane.watchrss.cn';
const keys={
 noteParts:'ble_note_parts_v1',
 chunkResume:'ble_legacy_chunk_resume_v1',
 syncOperation:'ble_sync_operation_v1',
 progressiveReader:'reader_progressive_pagination_v1',
} as const;

type FeatureName=keyof typeof keys;
export function createWatchFeatureCache<K>(now:()=>number,fetch:()=>Promise<{ttlMs:number;enabled:ReadonlySet<K>}>){
 let cached:{expiresAt:number;enabled:ReadonlySet<K>}|undefined;
 let pending:Promise<void>|undefined;
 let retryAt=0;
 return {
  enabled(feature:K){return cached?.enabled.has(feature)===true;},
  refresh():Promise<void>{
   const at=now();
   if(at<retryAt||cached&&at<cached.expiresAt)return Promise.resolve();
   return pending??=fetch().then(({ttlMs,enabled})=>{
    cached={expiresAt:now()+ttlMs,enabled};
   }).catch(()=>{retryAt=now()+30_000;}).finally(()=>{pending=undefined;});
  },
 };
}
const {enabled,refresh:refreshWatchClientFeatures}=createWatchFeatureCache<FeatureName>(()=>Date.now(),async()=>{
 const id=await installationId();
 const config=await requestWatchClientConfig({
  request:request=>telemetryTransport.request({...request,callTimeoutMs:1500}),
 },origin,versionCode,id);
 if(!config)throw Error('client_config_unavailable');
 const names=Object.keys(keys) as FeatureName[];
 return {ttlMs:config.ttlMs,enabled:new Set(names.filter(name=>
  evaluateWatchFeature(config.features[keys[name]],versionCode,id)===true))};
});

export {refreshWatchClientFeatures};

export function readWatchBleFeatures():WatchBleFeatures{
 const snapshot={noteParts:enabled('noteParts'),chunkResume:enabled('chunkResume'),syncOperation:enabled('syncOperation')};
 void refreshWatchClientFeatures();
 return snapshot;
}

export function progressiveReaderAllowed(){return enabled('progressiveReader');}
