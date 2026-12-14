import type {SqlDatabase} from './types';

/** Page in key order. Original HTML ends at the first gap. RSS imports can
 * have sparse indices and must concatenate every stored row in order. */
export async function readBodyChunks(
 db:Pick<SqlDatabase,'query'>,id:number,kind:'rss'|'original',check?:()=>void,
):Promise<string|null>{
 const original=kind==='original';
 const table=original?'article_original_chunks':'article_body_chunks';
 const parts:string[]=[];
 // Four normal 64 KiB chunks fit the bridge. Grow for fragmented imports.
 // Escaping, legacy chunk sizes and host byte limits vary across platforms.
 let limit=4,ceiling=64,first=original?0:undefined;
 for(;;){
  check?.();
  let rows:Record<string,unknown>[];
  try{
   rows=await db.query(`SELECT chunk_index,body FROM ${table} WHERE article_id=?${first===undefined?'':' AND chunk_index>=?'} ORDER BY chunk_index LIMIT ?`,
    first===undefined?[id,limit]:[id,first,limit]);
  }catch(error){
   if(limit<=1||!/query result too large/i.test(String(error)))throw error;
   ceiling=limit=Math.floor(limit/2);
   continue;
  }
  check?.();
  let max=0;
  for(const row of rows){
   const index=Number(row.chunk_index);
   if(original&&index!==parts.length)return parts.length?parts.join(''):null;
   if(!Number.isSafeInteger(index)||first!==undefined&&index<first)throw Error('Invalid article chunk index');
   first=index+1;
   const body=String(row.body);
   parts.push(body);
   max=Math.max(max,body.length);
  }
  if(rows.length<limit)break;
  limit=Math.max(1,Math.min(ceiling,Math.floor(262144/(max+64))));
 }
 return parts.length?parts.join(''):null;
}
