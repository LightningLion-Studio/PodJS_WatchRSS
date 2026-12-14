import {RECENT_RECOMMENDATION_LIMIT,recentRecommendationSet} from '../media/recommendation-history.ts';
import {sm3} from './signing.ts';
import type {DouyinItem,DouyinSecureStorage} from './types.ts';

export const douyinFeedSeenKey=(cookie:string)=>{
  const uid=cookie.split(';').map(s=>s.trim()).find(s=>s.startsWith('uid_tt='))?.slice(7);
  const identity=uid&&/^\d+$/.test(uid)?`uid:${uid}`:`session:${cookie}`;
  return `douyin.feed-seen.v1.${sm3(identity).map(v=>v.toString(16).padStart(2,'0')).join('')}`;
};
const validId=(id:string)=>!!id.trim()&&!/\s/.test(id);
export async function readDouyinSeenRecord(store:DouyinSecureStorage,key:string){
  try{
    const raw=await store.get(key);
    if(raw&&raw.length<=140_000)return {raw,ids:recentRecommendationSet(JSON.parse(raw),validId)};
  }catch{/* Treat unreadable local history as empty. */}
  return {raw:null,ids:new Set<string>()};
}
export async function readDouyinSeenIds(store:DouyinSecureStorage,key:string):Promise<string[]>{
  return [...(await readDouyinSeenRecord(store,key)).ids];
}
/** Consume a page-local set. Fetching recommendations never writes these IDs. */
export function selectUnseenDouyinPage(items:readonly DouyinItem[],seen:Set<string>) {
  const fresh:DouyinItem[]=[];let filteredCount=0;
  for(const item of items){if(seen.has(item.awemeId)){filteredCount++;continue;}seen.add(item.awemeId);fresh.push(item);}
  return {items:fresh,filteredCount};
}
export function filterDouyinRecommendations(items:readonly DouyinItem[],previous:readonly string[]) {
  const seen=new Set(previous),page=selectUnseenDouyinPage(items,seen);
  return {items:page.items,ids:[...seen].slice(-RECENT_RECOMMENDATION_LIMIT),filteredCount:page.filteredCount};
}
