import {WatchBusinessClosure,type NativeArticleRecoveryProof,type NativeBookRecoveryProof} from './business-closure';
import {ResourceQuota} from '@podjs/framework/resource-journal';
import type {WatchContentCache} from './content-cache';
import type {WatchProjectionStore} from './store';
import type {CloudHostRequest} from '../cloud/host-ports';
import {localProjectionCipher,projectionSql} from './host';
import {WatchSpaceStore} from './space-store';
import {WatchRecovery,type RecoveryPort} from './recovery';

export interface WatchRecoveryOptions {
 host:CloudHostRequest;
 projection:WatchProjectionStore;
 content:WatchContentCache;
 accountScope:string;
 trustedNow:()=>number|null;
 recovery?:Partial<Pick<RecoveryPort,'reserve'>>;
 nativeArticleRecovery?:NativeArticleRecoveryProof;
 nativeBookRecovery?:NativeBookRecoveryProof;
}

export async function openWatchRecovery(options:WatchRecoveryOptions){
 const {content,host,projection}=options,binding=content.store.prefix;
 const store=new WatchSpaceStore(projectionSql(host),localProjectionCipher(host,'space:'+options.accountScope+':'+binding),content.store.files,binding);
 await store.init();
 const closures=new WatchBusinessClosure(projection,content,options.nativeArticleRecovery,options.nativeBookRecovery);
 const quota=new ResourceQuota(store.journal.db,binding);
 const randomId=async()=>Array.from(await content.crypto.random(16),b=>b.toString(16).padStart(2,'0')).join('');
 const reserve=async(bytes:number,id?:string)=>{
  const stat=await host<{usableBytes?:number}>('file.stat',{path:binding});
  if(!Number.isSafeInteger(stat.usableBytes))throw Error('storage_pressure');
  return quota.reserve(id??await randomId(),bytes,Math.max(0,stat.usableBytes!-1048576));
 };
 const choiceQuotaId=(requestId:string)=>'cloud-choice:'+requestId;
 const choiceQuota:RecoveryPort['choiceQuota']=options.recovery?.reserve?undefined:{
  reserve:(bytes,requestId)=>reserve(bytes,choiceQuotaId(requestId)),
  clear:requestId=>({sql:'DELETE FROM podjs_resource_quota WHERE binding=? AND id=?',params:[binding,choiceQuotaId(requestId)]}),
 };
 const recovery=new WatchRecovery(projection,store,{
  source:(refs,changes,native,witness)=>closures.source(refs,changes,native,witness),
  acknowledge:(delta,read,check)=>closures.acknowledgeRecovery(delta,read,options.trustedNow,check),
  reserve:options.recovery?.reserve??reserve,
  yieldControl:async()=>{await host('runtime.delay',{milliseconds:1});},
  choiceQuota,cipher:localProjectionCipher(host,'recovery:'+options.accountScope+':'+binding),trustedNow:options.trustedNow,randomId,
 });
 return {store,recovery,closures};
}
