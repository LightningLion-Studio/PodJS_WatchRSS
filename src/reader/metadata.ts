import {repairEncodedRssBodies} from '../core/encoded-body-repair';
import {htmlToText} from '../core/html';
import {articlePreview} from '../core/preview';
import type {SqlDatabase} from '../core/types';
import type {Article} from '../ui/service';

/** Read the same metadata for a cold open and a prepared one. Only an entity
 * prefix or a chunked body can match the legacy envelope repair predicate.
 * Re-read after that path, including when a concurrent refresh wins its CAS. */
export async function readReaderMetadata(db:SqlDatabase,id:number,includeLocalBody=false){
  // In the common case, SQLite can prove body readiness and absence of
  // offline media in the same snapshot. Keep markers and paged bodies on
  // their existing paths, including hosts with small result limits.
  const query=(include:boolean)=>db.query(`SELECT a.id,a.channel_id,a.title,a.pub_date,a.is_read,a.is_saved,a.link,
    a.image_url,a.audio_url,a.video_url,p.summary,p.image_url preview_image_url,
    CASE WHEN p.article_id IS NULL THEN substr(a.content,1,4096) END preview_content,
    EXISTS(SELECT 1 FROM article_saved_states w WHERE w.article_id=a.id AND w.save_type='watchLater' AND w.saved=1) is_watch_later,
    substr(a.description,1,2048) description,c.title channel_title,c.url channel_url,s.use_original_content,
    CASE WHEN ?=1 AND length(CAST(a.content AS BLOB)) BETWEEN 1 AND 32768
      AND a.content NOT LIKE 'watchrss-watch-content:%'
      AND NOT EXISTS(SELECT 1 FROM article_register_state r WHERE r.item_id=a.id AND r.body_pending=1)
      AND NOT EXISTS(SELECT 1 FROM offline_media m WHERE m.item_id=a.id)
      THEN a.content END local_body,
    CASE WHEN a.content IS NULL THEN EXISTS(SELECT 1 FROM article_body_chunks b
      WHERE b.article_id=a.id AND b.chunk_index=0 AND substr(b.body,1,1)='&')
      ELSE substr(a.content,1,1)='&' END check_envelope
    FROM articles a JOIN channels c ON c.id=a.channel_id LEFT JOIN article_previews p ON p.article_id=a.id
    LEFT JOIN source_preferences s ON s.channel_id=a.channel_id WHERE a.id=?`,[include?1:0,id],"reader.metadata");
  const read=async()=>{
    try{return await query(includeLocalBody);}
    catch(error){
      if(!includeLocalBody||!/query result too large/i.test(String(error)))throw error;
      return query(false);
    }
  };
  const row=(await read())[0];
  if(!Number(row?.check_envelope))return row;
  await repairEncodedRssBodies(db,{id});
  return (await read())[0];
}

export function mapArticle(row: Record<string, unknown>): Article {
  const description=String(row.description??""),content=String(row.preview_content??"");
  const image=String(row.image_url??""),link=String(row.link??"");
  // Many feeds already provide both fields. Even a null cached image is
  // definitive when there is no fallback URL or markup to search for one.
  const needsPreview=row.summary==null||(row.preview_image_url==null&&
    (!!image||/[<&]/.test(content)||/[<&]/.test(description)));
  const preview=needsPreview?articlePreview(content,description,image,link):undefined;
  return { offlineCandidate: Number(row.offline_candidate) === 1, id: String(row.id), channelId: String(row.channel_id), channelTitle: String(row.channel_title ?? "RSS"),
    ...(row.channel_url == null ? {} : {channelUrl:String(row.channel_url)}),
    title: String(row.title),enclosureImageUrl:row.image_url?String(row.image_url):undefined,videoUrl:row.video_url?String(row.video_url):undefined,audioUrl:row.audio_url?String(row.audio_url):undefined, content: htmlToText(row.content==null?description:String(row.content)), savedAt:row.saved_at==null?undefined:Number(row.saved_at),saveSortOrder:row.save_sort_order==null?undefined:Number(row.save_sort_order),
    excerpt: String(row.summary ?? preview?.summary ?? ""), link, imageUrl: String(row.preview_image_url ?? preview?.imageUrl ?? ""), watchLater: !!Number(row.is_watch_later),
    publishedAt: String(row.pub_date ?? ""), read: !!row.is_read, saved: !!row.is_saved };
}
