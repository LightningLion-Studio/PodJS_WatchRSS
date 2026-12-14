import {RECENT_RECOMMENDATION_LIMIT,recentRecommendationSet,updateRecommendationSet} from '../media/recommendation-history.ts';
import {md5} from './portable.ts';
import type {BiliItem,BiliSession} from './types.ts';
import type {BrowseStore} from './browse.ts';

export const RECOMMENDATION_LIMIT=RECENT_RECOMMENDATION_LIMIT;
export const recommendationId=(item:Pick<BiliItem,'aid'|'bvid'>):string|undefined =>
 Number.isSafeInteger(item.aid)&&item.aid!>0?`aid:${item.aid}`:item.bvid?.trim()?`bvid:${item.bvid.trim()}`:undefined;
/** Account IDs survive Cookie rotation. An incomplete session never shares anonymous history. */
export function biliFeedScope(session:BiliSession|null|undefined):string {
 if(!session?.cookies.SESSDATA)return 'anonymous';
 const uid=session.cookies.DedeUserID?.trim();
 return uid&&/^\d+$/.test(uid)&&!/^0+$/.test(uid)?`account:${uid.replace(/^0+/,'')}`:`session:${md5(session.cookies.SESSDATA)}`;
}
export const feedCacheKey=(scope='anonymous')=>`watchrss.bili.feed-cache.v2:${encodeURIComponent(scope)}`;
export const feedSeenKey=(scope='anonymous')=>`watchrss.bili.feed-seen.v1:${encodeURIComponent(scope)}`;
const validId=(id:string)=>/^(aid:[1-9]\d*|bvid:\S+)$/.test(id);
/** Oldest to newest insertion order; only displayed items advance recency. */
export class BiliRecommendationHistory {
 constructor(private store:BrowseStore,private scope:string){}
 readSet():Set<string> {
  return recentRecommendationSet(this.store.get<unknown>(feedSeenKey(this.scope)),validId);
 }
 read():string[] {return [...this.readSet()];}
 remember(items:readonly BiliItem[]) {
  const key=feedSeenKey(this.scope),raw=this.store.get<unknown>(key);
  const next=updateRecommendationSet(recentRecommendationSet(raw,validId),items.map(recommendationId).filter((id):id is string=>!!id));
  if(Array.isArray(raw)&&raw.length===next.length&&next.every((id,i)=>id===raw[i]))return;
  this.store.set(key,next);
 }
}
