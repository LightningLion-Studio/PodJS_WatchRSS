import {openWatchRecovery,type WatchRecoveryOptions} from './space-recovery';
import type {WatchContentEngine} from './content-engine';
import type {CachedBody} from './space-store';
import {WatchSpaceV2} from './space';
import type {PeerCustodyStore} from './peer-custody';
/** Caller-owned isolated entry. No account write, timer, original-body delete,
 * lease/custody action or UI string. Reuse the authenticated P3 receive cache. */
export async function watchSpaceV2(options:Omit<WatchRecoveryOptions,'content'>&{enabled?:boolean;content:WatchContentEngine;peerCustody?:PeerCustodyStore;event?:ConstructorParameters<typeof WatchSpaceV2>[1]['event']}){
 if(options.enabled!==true)return null;
 const {content,host,projection}=options,binding=content.store.prefix;
 const {store,recovery,closures}=await openWatchRecovery(options);
 const space=new WatchSpaceV2(store,{projection,remote:content.remote,peerCustody:options.peerCustody,trustedNow:options.trustedNow,event:options.event,
  capacity:async()=>{const stat=await host<{usableBytes?:number}>('file.stat',{path:binding});return Number.isSafeInteger(stat.usableBytes)?stat.usableBytes!:null;},
  detach:body=>content.prepareEviction(body.item.entityKey,body.item.bodyRevision),
  localProof:(body,check)=>closures.cloudProof(body,check),
 });
 const adopt=async(body:CachedBody)=>{if(body.status!=='ready')throw Error('content_not_ready');const descriptor=await content.derivedBody(body.item.entityKey,body.item.bodyRevision);if(body.plaintextSha256!==descriptor.recipe.plaintextSha256||body.item.recipeOid!==descriptor.recipeOid||body.item.localBytes!==descriptor.recipe.totalPlainBytes)throw Error('hash_mismatch');for(let at=0;at<descriptor.resources.length;at+=32)await store.register(descriptor.resources.slice(at,at+32));await store.add(body,descriptor.resources.map(r=>r.id));};
 return {store,space,recovery,closures,adopt,
  async adoptEntity(id:string,access:Parameters<typeof closures.cachedBody>[1]){const body=await closures.cachedBody(id,access);if(body)await adopt(body);return body;},

  async readRange(id:string,offset:number,length:number){const row=await store.journal.row(id);if(!row)throw Error('object_missing');const body=await store.open(row);if(body.status!=='ready')throw Error('content_not_ready');return content.readRange(id,body.item.bodyRevision,offset,length);},
 };
}
