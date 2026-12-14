export const RECENT_RECOMMENDATION_LIMIT=512;

/** Validate and deduplicate in insertion order before applying the cap. A
 * filtered hit never updates recency, even for an oversized legacy record. */
export function recentRecommendationSet(value:unknown,valid:(id:string)=>boolean):Set<string> {
  const ids=new Set<string>();
  if(Array.isArray(value))for(const id of value){
    if(typeof id==='string'&&id.length<=256&&valid(id))ids.add(id);
  }
  if(ids.size>RECENT_RECOMMENDATION_LIMIT){
    for(const id of ids){ids.delete(id);if(ids.size===RECENT_RECOMMENDATION_LIMIT)break;}
  }
  return ids;
}
export function recentRecommendationIds(value:unknown,valid:(id:string)=>boolean):string[] {
  return [...recentRecommendationSet(value,valid)];
}
/** The caller owns this freshly read set. Only displayed items advance recency. */
export function updateRecommendationSet(ids:Set<string>,displayed:readonly string[]):string[] {
  for(const id of displayed){ids.delete(id);ids.add(id);}
  const ordered=[...ids];
  return ordered.length>RECENT_RECOMMENDATION_LIMIT?ordered.slice(-RECENT_RECOMMENDATION_LIMIT):ordered;
}
export function rememberRecommendationIds(previous:readonly string[],displayed:readonly string[]):string[] {
  return updateRecommendationSet(new Set(previous),displayed);
}
