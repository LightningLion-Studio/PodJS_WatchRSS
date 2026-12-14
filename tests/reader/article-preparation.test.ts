import {expect,test} from 'bun:test';
import {fixture} from '../sync/ble-v2-fixture';
import {ArticlePreparation} from '../../src/reader/article-preparation';
import {mapArticle,readReaderMetadata} from '../../src/reader/metadata';
import {parseContent,parseContentAsync,type ContentBlock} from '../../src/reader/content';
import {appendArticleMedia} from '../../src/reader/media';
import type {SqlDatabase} from '../../src/core/types';
import escaped from '../fixtures/ifanr-13790-sanitized.json';

const channel={id:'90',url:'https://feed.test/rss',title:'F'};
const item=(id:number)=>({id:String(id),title:'Item',content:'',link:'https://feed.test/'+id,channelId:channel.id});
const body=(id:number)=>'<p>Article '+id+'</p>';
const idle=()=>({result:Promise.resolve(),cancel(){}});
const turn=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
async function feed(){
 const f=await fixture();let queries=0;
 f.sql.run("INSERT INTO channels(id,url,title,created_at) VALUES(90,?,'F',0)",[channel.url]);
 for(let id=1;id<=6;id++){
  f.sql.run("INSERT INTO articles(id,channel_id,title,content,description,link,dedup_key,fetched_at) VALUES(?,90,'Item',?,'preview',?,?,0)",[id,body(id),item(id).link,String(id)]);
 }
 const db:SqlDatabase={...f.db,query:async(...args)=>{queries++;return f.db.query(...args);}};
 return {...f,db,queries:()=>queries};
}

test('only the first two visible RSS bodies prepare, in order, with one read and exact one-shot handoff',async()=>{
 const f=await feed(),parsed:string[]=[];
 try{
  const prep=new ArticlePreparation(f.db,()=>true,idle,async raw=>{parsed.push(raw);return parseContent(raw);});
  const cancel=prep.prepare(channel,[item(3),item(3),item(2),item(1)]);
  await turn();expect(parsed).toEqual([body(3),body(2)]);expect(f.queries()).toBe(1);
  expect(prep.take('91','3',body(3))).toBeUndefined();
  expect(prep.take('90','3','changed')).toBeUndefined();
  expect(prep.take('90','1',body(1))).toBeUndefined();
  const blocks=await prep.take('90','3',body(3));
  expect(blocks).toEqual(parseContent(body(3)));
  expect(appendArticleMedia(blocks!,{videoUrl:'https://media.test/fresh'}).at(-1)).toEqual({type:'video',url:'https://media.test/fresh'});
  expect(prep.take('90','3',body(3))).toBeUndefined();
  cancel();expect(prep.take('90','2',body(2))).toBeUndefined();
 }finally{f.sql.close();}
});
test('discarded, unauthorized, foreign, pending, oversized, file and imported content cannot be published',async()=>{
 const f=await feed();let parsed=0,allowed=false;
 try{
  f.sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('item',1,1,'{}','{}')");
  f.sql.run('UPDATE articles SET content=? WHERE id=2',['中'.repeat(11000)]);
  f.sql.run("UPDATE articles SET content='watchrss-watch-content:chapter.txt' WHERE id=3");
  const prep=new ArticlePreparation(f.db,()=>allowed,idle,async()=>{parsed++;return [];});
  prep.prepare(channel,[item(4)]);await turn();expect(f.queries()).toBe(0);
  allowed=true;
  prep.prepare({...channel,url:'https://watchrss.local/import-epub/book'},[item(4)]);
  prep.prepare(channel,[{...item(3),channelId:'91'},{...item(4),link:'https://watchrss.local/import-content/txt/1'}]);
  const stale=prep.prepare(channel,[item(4)]);stale();await turn();expect(f.queries()).toBe(0);
  prep.prepare(channel,[item(1),item(2)]);await turn();
  prep.prepare(channel,[item(3)]);await turn();
  prep.prepare({...channel,url:'https://other.test'},[item(4)]);await turn();expect(parsed).toBe(0);
  prep.prepare(channel,[item(4)]);stale();await turn();expect(parsed).toBe(1);
  allowed=false;expect(prep.take('90','4',body(4))).toBeUndefined();
 }finally{f.sql.close();}
});
test('promotion joins a running parse, leaves fresh metadata to the reader and survives list disposal',async()=>{
 const f=await feed();let finish!:(blocks:ContentBlock[])=>void,cancels=0;
 try{
  const prep=new ArticlePreparation(f.db,()=>true,idle,async(_raw,signal)=>new Promise(resolve=>{
   finish=resolve;signal?.addEventListener('abort',()=>{cancels++;resolve([]);});
  }));
  const stop=prep.prepare(channel,[item(1),item(2)]);await turn();
  const taken=prep.take('90','1',body(1));expect(taken).toBeDefined();
  stop();finish(parseContent(body(1)));expect(await taken).toEqual(parseContent(body(1)));expect(cancels).toBe(0);
  const stop2=prep.prepare(channel,[item(2)]);await turn();stop2();await turn();expect(cancels).toBe(1);
  expect(prep.take('90','2',body(2))).toBeUndefined();
 }finally{f.sql.close();}
});
test('failed preparation and late SQL after cancellation fall back to the normal open',async()=>{
 const f=await feed();let reply!:(rows:Record<string,unknown>[])=>void,started=0;
 try{
  const prep=new ArticlePreparation({query:async()=>new Promise(resolve=>{reply=resolve;})},()=>true,idle,async()=>{started++;throw Error('busy');});
  const stop=prep.prepare(channel,[item(1)]);await turn();stop();reply([{id:1,content:body(1)}]);await turn();expect(started).toBe(0);
  prep.prepare(channel,[item(1)]);await turn();reply([{id:1,content:body(1)}]);await turn();
  expect(started).toBe(1);expect(prep.take('90','1',body(1))).toBeUndefined();
 }finally{f.sql.close();}
});
test('metadata co-reads preferences, keeps list fallbacks and re-reads previews after direct or chunked repair',async()=>{
 const f=await feed();
 try{
  f.sql.run('INSERT INTO source_preferences(channel_id,use_original_content) VALUES(90,1)');
  const row=await readReaderMetadata(f.db,1);expect(f.queries()).toBe(1);
  expect(row!.use_original_content).toBe(1);
  expect(mapArticle(row!)).toMatchObject({id:'1',content:'preview',excerpt:'Article 1',channelUrl:channel.url});
  expect(mapArticle({...row,preview_content:null,summary:'',description:'<img src="/x.jpg">'})).toMatchObject({excerpt:'',imageUrl:'https://feed.test/x.jpg'});
  expect(mapArticle({...row,preview_image_url:'',summary:'cached'})).toMatchObject({excerpt:'cached',imageUrl:''});
  f.sql.run('UPDATE articles SET content=? WHERE id=1',[escaped.content]);
  f.sql.run('UPDATE articles SET content=NULL WHERE id=2');
  f.sql.run('INSERT INTO article_body_chunks VALUES(2,0,?)',[escaped.content]);
  for(const id of [1,2]){
   const repaired=await readReaderMetadata(f.db,id);
   expect(repaired!.check_envelope).toBe(0);expect(repaired!.summary).toContain('测试设备发布');
  }
  expect(await readReaderMetadata(f.db,88)).toBeUndefined();
 }finally{f.sql.close();}
});

test('single-snapshot open includes only small, published direct bodies with no offline media',async()=>{
 const f=await feed();
 try{
  f.sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('pending',2,1,'{}','{}')");
  f.sql.run('UPDATE articles SET content=? WHERE id=3',['中'.repeat(11000)]);
  f.sql.run("INSERT INTO offline_media(item_id,media_type,origin_url,created_at) VALUES(4,'IMAGE','https://img.test',1)");
  f.sql.run('UPDATE articles SET content=NULL WHERE id=5');
  f.sql.run("INSERT INTO article_body_chunks VALUES(5,0,'chunked')");
  f.sql.run("UPDATE articles SET content='watchrss-watch-content:chapter.txt' WHERE id=6");
  const read=async(id:number,allow=true)=>(await readReaderMetadata(f.db,id,allow))!.local_body;
  expect(await read(1)).toBe(body(1));
  expect(f.queries()).toBe(1);
  expect(await read(1,false)).toBeNull();
  for(const id of [2,3,4,5,6])expect(await read(id)).toBeNull();
  f.sql.run('UPDATE articles SET content=? WHERE id=1',['x'.repeat(32768)]);
  expect(String(await read(1)).length).toBe(32768);
  f.sql.run('UPDATE articles SET content=? WHERE id=1',['x'.repeat(32769)]);
  expect(await read(1)).toBeNull();
  let attempts=0;
  const small:SqlDatabase={...f.db,query:async(...args)=>{
   if(++attempts===1)throw Error('Query result too large');
   return f.db.query(...args);
  }};
  expect((await readReaderMetadata(small,1,true))!.local_body).toBeNull();
  expect(attempts).toBe(2);
 }finally{f.sql.close();}
});
test('only the first visible parse prepares layout, with one handoff or cancellation per session',async()=>{
 const f=await feed(),tasks:boolean[][]=[];
 try{
  const prep=new ArticlePreparation(f.db,()=>true,idle,async raw=>parseContent(raw));
  const layout=(blocks:readonly ContentBlock[])=>{
   expect(blocks).toEqual(parseContent(body(3)));
   const events:boolean[]=[];tasks.push(events);
   return (promote:boolean)=>{events.push(promote);};
  };
  const stop=prep.prepare(channel,[item(3),item(2)],layout);
  await turn();expect(tasks).toEqual([[]]);
  expect(prep.take('90','3','changed')).toBeUndefined();
  expect(await prep.take('90','2',body(2))).toEqual(parseContent(body(2)));
  expect(tasks).toEqual([[]]);stop();stop();expect(tasks).toEqual([[false]]);
  const done=prep.prepare(channel,[item(3),item(2)],layout);
  await turn();expect(await prep.take('90','3',body(3))).toEqual(parseContent(body(3)));
  done();expect(tasks).toEqual([[false],[true]]);
  prep.prepare(channel,[item(3)],()=>{throw new Error('no platform shaping');});
  await turn();expect(await prep.take('90','3',body(3))).toEqual(parseContent(body(3)));
  prep.clear();
 }finally{f.sql.close();}
});
test('reopening prepares the retained article without another parse, and never supplies it as new media',async()=>{
 const f=await feed(),retained=appendArticleMedia(parseContent(body(3)),{videoUrl:'https://feed.test/media'});
 const previous={...item(3),contentBlocks:retained,rawContent:body(3)};
 const finishes:boolean[]=[];let parses=0,shapes=0;
 const layout=(blocks:readonly ContentBlock[])=>{
  expect(blocks).toBe(retained);shapes++;
  return (promote:boolean)=>{finishes.push(promote);};
 };
 try{
  const prep=new ArticlePreparation(f.db,()=>true,idle,async raw=>{parses++;return parseContent(raw);});
  prep.prepare(channel,[item(3)],layout,previous);
  await turn();expect(parses).toBe(0);expect(shapes).toBe(1);
  expect(prep.take('90','3',body(3),retained)).toBeUndefined();
  expect(finishes).toEqual([true]);
  prep.prepare(channel,[item(3)],layout,previous);await turn();
  expect(prep.take('90','3',body(3))).toBeUndefined();
  prep.clear();expect(finishes).toEqual([true,false]);
  f.sql.run('UPDATE articles SET content=? WHERE id=3',[body(30)]);
  prep.prepare(channel,[item(3)],undefined,previous);await turn();expect(parses).toBe(1);
  expect(await prep.take('90','3',body(30))).toEqual(parseContent(body(30)));
  prep.clear();
 }finally{f.sql.close();}
});
test('a saved position can reuse parsed content without warming the top of the document',async()=>{
 const f=await feed();
 try{
  f.sql.run("UPDATE articles SET reading_progress=0.7 WHERE id=1");
  f.sql.run("INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash,state_json) VALUES(2,0.4,0,0,'',NULL)");
  const prep=new ArticlePreparation(f.db,()=>true,idle,async raw=>parseContent(raw));
  let shapes=0;
  for(const id of [1,2]){
   prep.prepare(channel,[item(id)],()=>{shapes++;return undefined;});await turn();
   expect(await prep.take('90',String(id),body(id))).toEqual(parseContent(body(id)));
  }
  expect(shapes).toBe(0);prep.clear();
 }finally{f.sql.close();}
});

test('speculative preparation yields to input and an open article can claim the pending idle turn',async()=>{
 const f=await feed();
 try{
  for(const action of ['take','cancel'] as const){
   let waits=0,cancelled=0,finished=0,useful=0;
   const hold=()=>{
    if(++waits<3)return idle();
    let reject!:(e:Error)=>void;
    return {result:new Promise<void>((_,no)=>{reject=no;}),cancel(){cancelled++;reject(Error('turn cancelled'));}};
   };
   const prep=new ArticlePreparation(f.db,()=>true,hold,async(raw,signal)=>{
    const turn=signal?.yieldTurn?.();
    if(turn){
     signal?.addEventListener('abort',turn.cancel);
     try{await turn.result;}finally{finished++;}
    }
    useful++;
    return parseContent(raw);
   });
   const stop=prep.prepare(channel,[item(1)]);
   await turn();
   expect([waits,finished,useful]).toEqual([3,0,0]);
   const value=action==='take'?prep.take('90','1',body(1)):undefined;
   stop();
   if(value)expect(await value).toEqual(parseContent(body(1)));
   await turn();
   expect([cancelled,finished,useful]).toEqual([1,1,action==='take'?1:0]);
   expect(prep.take('90','1',body(1))).toBeUndefined();
  }
 }finally{f.sql.close();}
});

test('plain text uses idle turns, including cancellation across the async parser import',async()=>{
 for(const cancel of [false,true]){
  let waits=0;
  const signal={aborted:false,addEventListener(){},removeEventListener(){},yieldTurn:()=>{waits++;return idle();}};
  const raw='第一段\n\nSecond line. '.repeat(600);
  const parsed=parseContentAsync(raw,signal);
  if(cancel){
   signal.aborted=true;
   await expect(parsed).rejects.toThrow('cancelled');
   expect(waits).toBe(0);
  }else{
   expect(await parsed).toEqual(await parseContentAsync(raw));
   expect(waits).toBeGreaterThan(0);
  }
 }
});
