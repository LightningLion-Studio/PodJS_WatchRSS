import {expect,test} from 'bun:test';
import {fixture} from '../sync/ble-v2-fixture';
import {WatchRssRepository} from '../../src/core/repository';
import type {SqlDatabase} from '../../src/core/types';

test('direct and pending RSS bodies need one read and a pending marker hides direct and chunked data',async()=>{
 const f=await fixture();let queries=0,hydrations=0;
 try{
  f.sql.run("INSERT INTO channels(id,url,title,created_at) VALUES(90,'rss','Test',0)");
  f.sql.run("INSERT INTO articles(id,channel_id,title,content,dedup_key,fetched_at) VALUES(1,90,'Test','full','item',0)");
  f.sql.run("INSERT INTO article_body_chunks VALUES(1,0,'chunk')");
  const db:SqlDatabase={...f.db,query:async(...args)=>{queries++;return f.db.query(...args);}};
  const repo=new WatchRssRepository(db,async()=>'',async text=>{hydrations++;return text;});
  expect(await repo.getArticleBody(1)).toBe('full');expect(queries).toBe(1);
  f.sql.run("INSERT INTO article_register_state(article_id,item_id,body_pending,state_json,raw_json) VALUES('item',1,1,'{}','{}')");
  expect(await repo.getArticleBody(1)).toBeNull();expect(queries).toBe(2);
  f.sql.run("UPDATE articles SET content=NULL");
  expect(await repo.getArticleBody(1)).toBeNull();expect(queries).toBe(3);expect(hydrations).toBe(1);
 }finally{f.sql.close();}
});
test('chunked RSS keeps sparse row order, backs off on host size errors and never retries an unrelated SQL error',async()=>{
 const f=await fixture();let queries=0,rejected=0;
 try{
  f.sql.run("INSERT INTO channels(id,url,title,created_at) VALUES(90,'rss','Test',0)");
  f.sql.run("INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at) VALUES(1,90,'Test','item',0)");
  const parts=Array.from({length:125},(_,i)=>'中😀'+i+'\n');
  const insert=f.sql.prepare("INSERT INTO article_body_chunks VALUES(1,?,?)");
  parts.forEach((body,i)=>insert.run(i*3,body));
  const db:SqlDatabase={...f.db,query:async(...args)=>{
   queries++;const rows=await f.db.query(...args);
   if(rows.length>8){rejected++;throw Error('Query result too large; use paging');}
   return rows;
  }};
  const repo=new WatchRssRepository(db,async()=>'');
  expect(await repo.getArticleBody(1)).toBe(parts.join(''));
  expect(queries).toBeLessThan(30);expect(rejected).toBeGreaterThan(0);
  queries=0;
  db.query=async()=>{queries++;throw Error('database closed');};
  await expect(repo.getArticleBody(1)).rejects.toThrow('database closed');expect(queries).toBe(1);
 }finally{f.sql.close();}
});
