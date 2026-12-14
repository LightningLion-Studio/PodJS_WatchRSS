import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {initializeSchema} from '../../src/core/schema.ts';
import {ReadingProgressStore} from '../../src/reader/progress.ts';
import {SqlReadingProgressStore} from '../../src/reader/sql-progress.ts';
import {legacyProgressWithPreciseRecovery,PreciseLifecycleReadingProgressStore} from '../../src/reader/precise-lifecycle-progress.ts';
import type {SqlDatabase} from '../../src/core/types.ts';

test('bulk migration preserves legacy anchors, existing SQL clocks and default progress in one transaction',async()=>{
 const sql=new Database(':memory:');sql.exec('PRAGMA foreign_keys=ON');let transactions=0;
 const db:SqlDatabase={query:async(q,p=[])=>sql.query(q).all(...p as any[]) as any,execute:async(q,p=[])=>{sql.query(q).run(...p as any[]);},transaction:async statements=>{transactions++;sql.transaction(()=>{for(const s of statements)sql.query(s.sql).run(...(s.params??[]) as any[])})();}};
 try{
  await initializeSchema(db);await db.execute("INSERT INTO channels(id,url,title,created_at) VALUES(1,'https://example.test','Feed',1)");
  for(let id=1;id<=3;id++)await db.execute('INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at,reading_progress) VALUES(?,?,?,?,?,?)',[id,1,`Article ${id}`,`key-${id}`,id,id===3?.2:0]);
  await db.execute("INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash) VALUES(2,.7,200,4,'remote')");
  const legacy=new Map<string,string>([['watchrss.reader.progress.1',JSON.stringify({offset:42,progress:.4,updatedAt:100,textAnchor:{character:5,fraction:.3}})]]);
  const progress=new SqlReadingProgressStore(db,new ReadingProgressStore({get:async key=>legacy.get(key)??null,set:async(key,value)=>{legacy.set(key,value);}}));
  transactions=0;
  await progress.migrateMany([1,2,3,3]);
  expect(transactions).toBe(1);
  expect(await progress.load(1)).toMatchObject({offset:42,progress:Math.fround(.4),updatedAt:100,textAnchor:{character:5,fraction:.3}});
  expect(await progress.load(2)).toMatchObject({progress:.7,updatedAt:200});
  expect(await progress.load(3)).toMatchObject({progress:.2,updatedAt:0});
  expect((await db.query('SELECT id,reading_progress FROM articles ORDER BY id')).map(r=>Number(r.reading_progress))).toEqual([Math.fround(.4),0,.2]);
  await progress.migrateMany([1,2,3]);expect(transactions).toBe(1);
 }finally{sql.close();}
});

test('cold recovery retains the lifecycle snapshot while a pre-background SQL sample completes later',async()=>{
 const {LifecycleReadingProgressStore}=await import('../../src/reader/lifecycle-progress.ts');
 const {ReadingProgressWriteQueue}=await import('../../src/reader/progress-write-queue.ts');
 const sql=new Database(':memory:');
 const db:SqlDatabase={query:async(q,p=[])=>sql.query(q).all(...p as any[]) as any,execute:async(q,p=[])=>{sql.query(q).run(...p as any[]);},transaction:async statements=>sql.transaction(()=>{for(const s of statements)sql.query(s.sql).run(...(s.params??[]) as any[])})()};
 const values=new Map<string,any>(),storage={get:<T>(key:string)=>values.get(key) as T|undefined,set:(key:string,v:unknown)=>{values.set(key,structuredClone(v));},delete:(key:string)=>values.delete(key)};
 try {
  await initializeSchema(db);await db.execute("INSERT INTO channels(id,url,title,created_at) VALUES(1,'https://example.test','Feed',1)");
  await db.execute("INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at) VALUES(7,1,'Article','k',1)");
  const sqlStore=new SqlReadingProgressStore(db,new ReadingProgressStore({get:async()=>null,set:async()=>{}}));
  await sqlStore.load(7);
  const store=new LifecycleReadingProgressStore(sqlStore,storage),queue=new ReadingProgressWriteQueue();
  const sample={offset:40,progress:.04,updatedAt:100,textAnchor:{character:40,fraction:.1}};
  const old=queue.enqueue(store.prepareSave(7,sample));
  const latest={offset:419,progress:.419,updatedAt:101,textAnchor:{character:419,fraction:.25}};
  store.checkpoint(7,latest);await old;
  expect((await sqlStore.load(7)).updatedAt).toBe(100);
  const cold=new LifecycleReadingProgressStore(new SqlReadingProgressStore(db,new ReadingProgressStore({get:async()=>null,set:async()=>{}})),storage);
  expect(await cold.load(7)).toEqual(latest);
  expect(await sqlStore.load(7)).toMatchObject({offset:419,progress:Math.fround(.419),updatedAt:101,textAnchor:latest.textAnchor});
  expect(values.size).toBe(0);
 }finally {sql.close();}
});

test('precise source anchors persist with an unchanged offset and delta below the SQL threshold',async()=>{
 const sql=new Database(':memory:');
 const db:SqlDatabase={query:async(q,p=[])=>sql.query(q).all(...p as any[]) as any,execute:async(q,p=[])=>{sql.query(q).run(...p as any[]);},transaction:async statements=>sql.transaction(()=>{for(const s of statements)sql.query(s.sql).run(...(s.params??[]) as any[])})()};
 try{
  await initializeSchema(db);
  await db.execute("INSERT INTO channels(id,url,title,created_at) VALUES(1,'https://example.test','Feed',1)");
  await db.execute("INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at) VALUES(1,1,'Article','key',1)");
  const store=new SqlReadingProgressStore(db,new ReadingProgressStore({get:async()=>null,set:async()=>{}}));
  await store.load(1);
  await store.saveSnapshot(1,{offset:0,progress:0,updatedAt:99,textAnchor:{character:0,fraction:0}});
  expect(await store.load(1)).toEqual({offset:0,progress:0,updatedAt:0});
  const loaded=await store.loadVersioned(1);
  await store.saveVersionedSnapshot(1,{...loaded,updatedAt:100,textAnchor:{character:0,fraction:0}},'anchor');
  expect(await store.load(1)).toMatchObject({offset:0,progress:0,updatedAt:0,textAnchor:{character:0,fraction:0}});
  await store.saveVersionedSnapshot(1,{offset:0,progress:.4,updatedAt:100,textAnchor:{character:40000,fraction:0}},'movement');
  const next={offset:0,progress:.40004,updatedAt:101,textAnchor:{character:40004,fraction:0}};
  await store.saveVersionedSnapshot(1,next,'movement');
  expect(await store.load(1)).toEqual({...next,progress:Math.fround(next.progress)});
  const imported={marker:'sample',chunkIndex:2,charOffset:5,fraction:0};
  await store.saveVersionedSnapshot(1,{...next,updatedAt:102,textAnchor:undefined,importedAnchor:imported},'movement');
  await store.saveVersionedSnapshot(1,{...next,updatedAt:103,textAnchor:undefined,importedAnchor:{...imported,charOffset:6}},'movement');
  expect(await store.load(1)).toMatchObject({updatedAt:103,importedAnchor:{...imported,charOffset:6}});
  await store.saveVersionedSnapshot(1,{...next,updatedAt:104,textAnchor:undefined,importedAnchor:{...imported,charOffset:6}},'movement');
  expect((await store.load(1)).updatedAt).toBe(103);
  const concurrent=new SqlReadingProgressStore({...db,transaction:async statements=>{
   await db.execute('UPDATE article_reading_state SET progress=.9,changed_at=200,state_json=NULL WHERE article_id=1');
   await db.transaction(statements);
  }},new ReadingProgressStore({get:async()=>null,set:async()=>{}}));
  expect(await concurrent.saveVersionedSnapshot(1,{...next,updatedAt:105},'movement')).toBe(false);
  expect(await concurrent.load(1)).toEqual({offset:0,progress:.9,updatedAt:200});
  await db.execute("UPDATE article_reading_state SET progress=.2,changed_at=300,position_bytes=20,position_hash='seed',state_json=NULL WHERE article_id=1");
  const beforeSync=await store.loadVersioned(1);
  await store.saveVersionedSnapshot(1,{...beforeSync,updatedAt:350,textAnchor:{character:200,fraction:0}},'anchor');
  await db.execute("UPDATE article_reading_state SET progress=.8,changed_at=400,position_bytes=80,position_hash='remote' WHERE article_id=1");
  await store.saveVersionedSnapshot(1,{...beforeSync,updatedAt:500,textAnchor:{character:200,fraction:0}},'anchor');
  expect(await store.loadVersioned(1)).toEqual({offset:0,progress:.8,updatedAt:400,stateVersion:'[0.8,400,80,"remote"]'});
 }finally{sql.close();}
});

test('a pending anchor checkpoint checks the SQL version even after disabling pagination',async()=>{
 const sql=new Database(':memory:');
 try{
  sql.exec(`CREATE TABLE articles(id INTEGER PRIMARY KEY,content TEXT,reading_progress REAL);
    CREATE TABLE article_sync_content(item_id INTEGER,content_bytes INTEGER,body_hash TEXT);
    CREATE TABLE article_reading_state(article_id INTEGER PRIMARY KEY,progress REAL,changed_at INTEGER,position_bytes INTEGER,position_hash TEXT,state_json TEXT);
    INSERT INTO articles VALUES (1,'abc',.8);
    INSERT INTO article_reading_state VALUES (1,.8,200,80,'remote',NULL);`);
  const db:SqlDatabase={query:async(q,p=[])=>sql.query(q).all(...p as any[]) as any,execute:async(q,p=[])=>{sql.query(q).run(...p as any[]);},
   transaction:async statements=>sql.transaction(()=>{for(const s of statements)sql.query(s.sql).run(...(s.params??[]) as any[])})()};
  const store=new SqlReadingProgressStore(db,new ReadingProgressStore({get:async()=>null,set:async()=>{}}));
  const memory=new Map<string,unknown>(),key='watchrss.reader.checkpoint.1';
  const kv={get:<T>(k:string)=>memory.get(k) as T|undefined,set:(k:string,v:unknown)=>{memory.set(k,v);},delete:(k:string)=>memory.delete(k)};
  const precise=new PreciseLifecycleReadingProgressStore({
   load:(id:number)=>store.loadVersioned(id),
   saveSnapshot:async(id,value,mode)=>{
    if(mode)return store.saveVersionedSnapshot(id,value,mode);
    await store.saveSnapshot(id,value);return true;
   },
  },kv);
  const legacy=()=>legacyProgressWithPreciseRecovery(store,kv,1,()=>precise.load(1,true));
  const original=await store.loadVersioned(1);
  const checkpoint={...original,updatedAt:250,textAnchor:{character:800,fraction:0}};
  precise.checkpoint(1,checkpoint,'anchor');
  expect(await legacy().load()).toMatchObject({progress:.8,updatedAt:200,textAnchor:checkpoint.textAnchor});
  expect(memory.has(key)).toBe(false);
  precise.checkpoint(1,checkpoint,'anchor');
  await db.execute("UPDATE article_reading_state SET progress=.9,changed_at=215,position_bytes=90,position_hash='new',state_json=NULL WHERE article_id=1");
  const latest=await legacy().load();
  expect(latest).toMatchObject({progress:.9,updatedAt:215});
  expect(latest.textAnchor).toBeUndefined();
  expect(memory.has(key)).toBe(false);
 }finally{sql.close();}
});

for(const remoteTime of [200,400])test(`zero-row guarded save keeps a movement despite a sync clock of ${remoteTime}`,async()=>{
 const sql=new Database(':memory:');
 try{
  sql.exec(`CREATE TABLE articles(id INTEGER PRIMARY KEY,content TEXT,reading_progress REAL);
    CREATE TABLE article_sync_content(item_id INTEGER,content_bytes INTEGER,body_hash TEXT);
    CREATE TABLE article_reading_state(article_id INTEGER PRIMARY KEY,progress REAL,changed_at INTEGER,position_bytes INTEGER,position_hash TEXT,state_json TEXT);
    INSERT INTO articles VALUES (1,'abc',.2);
    INSERT INTO article_reading_state VALUES (1,.2,100,20,'seed',NULL);`);
  let beforeCommit:(()=>void)|undefined;
  const db:SqlDatabase={
   query:async(q,p=[])=>sql.query(q).all(...p as any[]) as Record<string,unknown>[],
   execute:async(q,p=[])=>{sql.query(q).run(...p as any[]);},
   transaction:async statements=>{await db.transactionChanges!(statements);},
   transactionChanges:async statements=>{
    const hook=beforeCommit;beforeCommit=undefined;hook?.();
    return sql.transaction(()=>statements.map(s=>sql.query(s.sql).run(...(s.params??[]) as any[]).changes))();
   },
  };
  const store=new SqlReadingProgressStore(db,new ReadingProgressStore({get:async()=>null,set:async()=>{}}));
  const memory=new Map<string,unknown>(),key='watchrss.reader.checkpoint.1';
  const disk={get:<T>(k:string)=>memory.get(k) as T|undefined,set:(k:string,v:unknown)=>{memory.set(k,v);},delete:(k:string)=>memory.delete(k)};
  const create=()=>new PreciseLifecycleReadingProgressStore({
   load:(id:number)=>store.loadVersioned(id),
   saveSnapshot:(id,value,mode)=>store.saveVersionedSnapshot(id,value,mode!),
  },disk);
  const precise=create();
  const target={offset:0,progress:304/1024,updatedAt:300,textAnchor:{character:304,fraction:0}};
  precise.checkpoint(1,target,'movement');
  beforeCommit=()=>sql.query("UPDATE article_reading_state SET changed_at=?,position_bytes=21,position_hash='remote' WHERE article_id=1").run(remoteTime);
  expect(await precise.prepareSave(1,target,'movement')()).toBe(false);
  expect(memory.get(key)).toEqual({version:1,value:target,mode:'movement'});
  expect((await store.load(1)).textAnchor).toBeUndefined();

  const cold=create();
  const legacy=legacyProgressWithPreciseRecovery(store,disk,1,()=>cold.load(1,true));
  const recovered={textAnchor:target.textAnchor,updatedAt:Math.max(target.updatedAt,remoteTime+1)};
  expect(await legacy.load()).toMatchObject(recovered);
  expect(await store.loadVersioned(1)).toMatchObject(recovered);
  expect(memory.has(key)).toBe(false);
  // A newer durable local movement has the same clock basis as the old
  // sample and supersedes it, even if the SQL register clock is ahead.
  const newer={...target,updatedAt:350,progress:0.5,textAnchor:{character:512,fraction:0}};
  expect(await store.saveVersionedSnapshot(1,newer,'movement')).toBe(true);
  precise.checkpoint(1,target,'movement');
  expect(await legacy.load()).toMatchObject({textAnchor:newer.textAnchor});
  expect(memory.has(key)).toBe(false);
 }finally{sql.close();}
});

test('both reader modes restore a migrated SQL row in one call and re-read a concurrent migration winner',async()=>{
 const {fixture}=await import('../sync/ble-v2-fixture');
 const f=await fixture();let queries=0,legacyReads=0;
 try{
  f.sql.run("INSERT INTO channels(id,url,title,created_at) VALUES(90,'https://feed.test','Test',1)");
  f.sql.run("INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at) VALUES(1,90,'Post','item',0)");
  const db:SqlDatabase={...f.db,query:async(...args)=>{queries++;return f.db.query(...args);}};
  const store=new SqlReadingProgressStore(db,new ReadingProgressStore({
   get:async()=>{
    legacyReads++;
    // The phone wins while the old KV value is being fetched.
    f.sql.run("INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash) VALUES(1,.75,91,120,'new')");
    return JSON.stringify({offset:42,progress:.2,updatedAt:200});
   },set:async()=>{},
  }));
  expect(await store.loadVersioned(1)).toMatchObject({progress:.75,updatedAt:91,offset:0});
  expect(queries).toBe(2);expect(legacyReads).toBe(1);
  expect(await store.load(1)).toMatchObject({progress:.75,updatedAt:91});expect(queries).toBe(3);
  f.sql.run("UPDATE article_reading_state SET progress=.875,changed_at=102 WHERE article_id=1");
  expect(await store.loadVersioned(1)).toMatchObject({progress:.875,updatedAt:102});expect(queries).toBe(4);
  expect(legacyReads).toBe(1);
 }finally{f.sql.close();}
});
