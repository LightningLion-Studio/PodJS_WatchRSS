import { expect, test } from 'bun:test';
import { allowsRssFetch, allowsRssSource, isRestrictedMediaUrl, SETTINGS_KEY, teenModeBlocksRoute } from '../src/settings/teen-mode-policy.ts';
import { recommendationGroups, visibleRecommendationGroups } from '../src/rss/recommendations.ts';
import { backgroundCloudRequest, cloudModeLifecycle } from '../src/cloud/teen-mode.ts';
import { runSyncV2Background } from '../src/cloud/background-v2.ts';
import type { BackgroundContext } from '@podjs/framework/background-handler';

test('the official catalog is the exact RSS allowlist and does not drop official groups',()=>{
 expect(visibleRecommendationGroups(false)).toBe(recommendationGroups);
 const official=visibleRecommendationGroups(true);
 expect(official.map(group=>group.id)).toEqual(['sspai','36kr','huxiu','chinanews']);
 for(const {channels} of official)for(const {url} of channels)expect(allowsRssFetch(true,url)).toBe(true);
 for(const url of ['https://sspai.com/other','https://36kr.com/feed?custom','https://www.douyin.com','https://www.bilibili.com','https://sspai.com.invalid/feed']){
  expect(allowsRssFetch(true,url)).toBe(false);
  expect(allowsRssFetch(false,url)).toBe(true);
 }
 expect(allowsRssFetch(true,'HTTPS://RSS.HUXIU.COM')).toBe(true);
 expect(allowsRssSource(true,'https://watchrss.local/import-epub')).toBe(true);
 expect(allowsRssSource(true,'watchrss://phone-imports')).toBe(true);
 expect(allowsRssFetch(true,'watchrss://phone-imports')).toBe(false);
});

test('video and short links cannot enter via an RSS playback route',()=>{
 for(const url of ['https://www.bilibili.com/video/BVabc','https://b23.tv/a','//v.douyin.com/a','https://v1-dy-test.zjcdn.com/play']){
  expect(isRestrictedMediaUrl(url)).toBe(true);
  expect(teenModeBlocksRoute({page:'video',playback:{platform:'rss',url}})).toBe(true);
 }
 expect(teenModeBlocksRoute({page:'video',playback:{platform:'rss',url:'https://media.invalid/video.mp4'}})).toBe(false);
});

test.each([null,{manual:true,token:'fixture'}])('v2 worker does not open a host or account in teen mode (%j)',async payload=>{
 const calls:string[]=[];
 const context:BackgroundContext={appId:'fixture',taskId:'cloud',deadlineMs:Date.now()+300000,payload,isCancelled:()=>false,request:async(method,args)=>{
  calls.push(method);
  expect(args).toEqual({key:SETTINGS_KEY});
  return {exists:true,value:{teenMode:true}};
 }};
 expect(await runSyncV2Background(context)).toBe('success');
 expect(calls).toEqual(['kv.get']);
});

test('a worker that is already running fences its next HTTP but can release resources',async()=>{
 let teenMode=false;
 const calls:string[]=[];
 const context:BackgroundContext={appId:'fixture',taskId:'cloud',deadlineMs:Date.now()+300000,payload:null,isCancelled:()=>false,request:async()=>({exists:true,value:{teenMode}})};
 const host=backgroundCloudRequest(context,async method=>{calls.push(method);return undefined as never;});
 await host('http.download',{});
 teenMode=true;
 await expect(host('http.download',{})).rejects.toThrow('cloud_teen_mode_disabled');
 await host('cloud.release',{});
 expect(calls).toEqual(['http.download','cloud.release']);
});

test('ordinary worker cancellation fences HTTP with the suspension error',async()=>{
 const context:BackgroundContext={appId:'fixture',taskId:'cloud',deadlineMs:Date.now()+300000,payload:null,isCancelled:()=>true,request:async()=>({exists:true,value:{teenMode:false}})};
 const calls:string[]=[];
 const host=backgroundCloudRequest(context,async method=>{calls.push(method);return undefined as never;});
 await expect(host('http.download',{})).rejects.toThrow('cloud_sync_suspended');
 await host('cloud.release',{});
 expect(calls).toEqual(['cloud.release']);
});

test('a rapid toggle stops the old owner and waits for worker cancellation before restarting',async()=>{
 const calls:string[]=[];
 let enabled=false;
 let settleSchedule!:()=>void, settleCancel!:()=>void;
 const pending=new Promise<void>(resolve=>{settleSchedule=resolve;});
 const canceled=new Promise<void>(resolve=>{settleCancel=resolve;});
 const lifecycle=cloudModeLifecycle({teenMode:()=>enabled,start:()=>{calls.push('start');},stop:()=>{calls.push('stop');return {scheduling:pending,drained:Promise.resolve()};},cancelWorker:()=>{calls.push('cancel');return canceled;}});
 lifecycle.start();
 enabled=true;
 lifecycle.refresh();
 enabled=false;
 lifecycle.refresh();
 expect(calls).toEqual(['start','stop']);
 settleSchedule();
 for(let i=0;i<5;i++)await Promise.resolve();
 expect(calls).toEqual(['start','stop','cancel']);
 settleCancel();
 for(let i=0;i<5;i++)await Promise.resolve();
 expect(calls).toEqual(['start','stop','cancel','start']);
});

test('switching modes lets a dispatched account rotation read its receipt and fences a new request',async()=>{
 const {createCloudAccountTransport}=await import('../src/cloud/transport.ts');
 const calls:string[]=[];
 let teenMode=false,serial=0;
 const host:import('../src/cloud/host-ports').CloudHostRequest=async<T>(method:string,args:Record<string,unknown>)=>{
  calls.push(method);
  if(method==='file.createTemp')return {path:'temp-'+ ++serial} as T;
  if(method==='http.download'){
   teenMode=true;
   return {path:args.path,status:200,headers:{},size:2} as T;
  }
  if(method==='file.read')return {size:2,offset:0,dataBase64:'e30='} as T;
  return undefined as T;
 };
 const transport=createCloudAccountTransport(host,()=>{if(teenMode)throw Error('paused');});
 const request={method:'POST' as const,url:'https://example.invalid/watch-token/refresh',headers:{}};
 expect((await transport.request(request)).status).toBe(200);
 expect(calls).toContain('file.read');
 await expect(transport.request(request)).rejects.toThrow('paused');
 expect(calls.filter(method=>method==='http.download')).toHaveLength(1);
});
