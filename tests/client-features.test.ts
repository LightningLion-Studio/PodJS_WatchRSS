import {createWatchFeatureCache} from '../src/cloud/client-features-host';
import {expect,test} from 'bun:test';
import {requestWatchFeature} from '../src/cloud/head-poll';
import {utf8Encode,type HttpTransport} from '../src/cloud/types';

test('reader pagination uses the watch install cohort and defaults off',async()=>{
 const key='reader_progressive_pagination_v1';
 const rule={percent:25,salt:'reader',minAppVersionCode:10,maxAppVersionCode:null,forced:null};
 const transport=(features:object,status=200):HttpTransport=>({async request({url}){
  expect(url).toContain('/functions/v1/client-config?platform=watch&appVersionCode=10&installId=');
  return {status,headers:{},body:utf8Encode(JSON.stringify({features,ttlSeconds:600}))};
 }});
 const get=(id:string,features:object,status=200)=>requestWatchFeature(transport(features,status),'https://example.test',10,id,key);
 expect((await get('watch-a',{}))?.enabled).toBe(false);
 expect(await get('watch-a',{},503)).toBeUndefined();
 expect((await get('watch-a',{[key]:{...rule,percent:100}}))?.enabled).toBe(true);
 expect((await get('watch-a',{[key]:{...rule,percent:100,forced:'off'}}))?.enabled).toBe(false);
 expect((await get('watch-a',{[key]:{...rule,minAppVersionCode:11}}))?.enabled).toBe(false);
 const cohort=await Promise.all(Array.from({length:100},(_,i)=>get('watch-'+i,{[key]:rule})));
 expect(cohort.some(value=>value?.enabled===true)).toBe(true);
 expect(cohort.some(value=>value?.enabled===false)).toBe(true);
});

test('the last successful cloud decision survives expiry and failed refreshes',async()=>{
 let now=0,reads=0,fail=true,enabled=true;
 const cache=createWatchFeatureCache(()=>now,async()=>{
  reads++;
  if(fail)throw Error('offline');
  return {ttlMs:100,enabled:new Set(enabled?['chunkResume']:[])};
 });
 await cache.refresh();
 expect(cache.enabled('chunkResume')).toBe(false);
 now=29_999;
 await cache.refresh();
 expect(reads).toBe(1);
 now=30_000;
 fail=false;
 const first=cache.refresh();
 expect(cache.refresh()).toBe(first);
 await first;
 expect(cache.enabled('chunkResume')).toBe(true);
 now+=100;
 fail=true;
 const stale=cache.refresh();
 expect(cache.enabled('chunkResume')).toBe(true);
 await stale;
 expect(cache.enabled('chunkResume')).toBe(true);
 now+=30_000;
 fail=false;enabled=false;
 const changed=cache.refresh();
 expect(cache.enabled('chunkResume')).toBe(true);
 await changed;
 expect(cache.enabled('chunkResume')).toBe(false);
 expect(reads).toBe(4);
});
