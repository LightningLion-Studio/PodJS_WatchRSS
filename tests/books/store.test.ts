import {test,expect} from 'bun:test';
import vectors from '../fixtures/book-fingerprint.json';
import cliSingle from '../fixtures/cli-single-txt-book.json';
import {bookFixture,seedChapters} from './fixture';
import {bookPackageLines} from '../../src/books/package';
import {SqlBookStore} from '../../src/books/store';
import type {BookState,BookReading} from '../../src/books/protocol';
const vector=vectors.cases[0]!,source='https://watchrss.local/import-epub/test';
async function packageFor(f:Awaited<ReturnType<typeof bookFixture>>){return f.files.write(bookPackageLines({format:'watchrss-book',version:1,title:'Book',chapterCount:2,sourceUrl:source,kind:'epub'},vector.chapters.map((c,i)=>({...c,chapterIndex:i+1,url:source+'/chapter/'+(i+1)}))),512*1024*1024);}
const state:BookState={bookId:vector.bookId,fingerprint:vector.fingerprint,title:'Book',chapterCount:2,deletedChapters:[],deleted:false,deletionClock:0,deletedAt:0,updatedAt:100,sourceDeviceId:'phone',sourceUrl:source,kind:'epub'};
test('CLI single TXT metadata completes from the authenticated original package and repeated cloud replay writes nothing',async()=>{
 const f=await bookFixture();try{
  const peer:BookState={...state,bookId:cliSingle.bookId,fingerprint:cliSingle.fingerprint,chapterCount:1,sourceUrl:cliSingle.sourceUrl,kind:'txt'};
  await f.store.merge(peer);
  await f.store.mergeReading({bookId:peer.bookId,chapterIndex:1,isRead:false,readingProgress:.25,readingPositionBytes:12,readingPositionContentHash:'position',readingPositionChangedAt:200,sourceDeviceId:'cli',favoriteSaved:true,favoriteChangedAt:300,favoriteSortOrder:1});
  const original=()=>f.files.writeBytes(new TextEncoder().encode(cliSingle.packageUtf8));
  expect(await f.store.installPackage(await original(),peer.bookId)).toBeGreaterThan(0);
  expect(await f.db.query('SELECT content,is_saved,is_read FROM articles')).toEqual([{content:cliSingle.chapter.contentText,is_saved:1,is_read:0}]);
  expect((await f.store.manifests())[0]?.contentAvailable).toBe(true);
  const before=f.changes();expect(await f.store.installPackage(await original(),peer.bookId)).toBe(0);expect(f.changes()).toBe(before);
  await f.store.merge({...peer,deletedChapters:[1],deletionClock:400});
  await f.store.installPackage(await original(),peer.bookId);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:0}]);
 }finally{f.sql.close();}
});
test('legacy registration freezes original fingerprint once; chapter/whole deletions survive restart and old body replay',async()=>{const f=await bookFixture();try{await seedChapters(f,source,vector.chapters);await f.store.registerLocal([state]);const manifests=await f.store.manifests();expect(manifests).toHaveLength(1);expect(manifests[0]?.bookId).toBe(vector.bookId);expect(manifests[0]?.contentAvailable).toBe(true);const bytes=f.writes();await f.db.execute('DELETE FROM articles WHERE link=?',[source+'/chapter/1']);const cold=new SqlBookStore(f.db,f.bookPorts);expect((await cold.manifests())[0]?.deletedChapters).toEqual([1]);expect(f.writes()).toBe(bytes);await cold.merge(state);await cold.installPackage(await packageFor(f),state.bookId);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:1}]);await f.db.execute('DELETE FROM channels WHERE url=?',[source]);expect((await cold.manifests())[0]?.deleted).toBe(true);await cold.installPackage(await packageFor(f),state.bookId);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:0}]);}finally{f.sql.close();}});
test('incomplete legacy directory keeps its chapter records and never publishes a partial book',async()=>{const f=await bookFixture();try{await seedChapters(f,source,vector.chapters);await f.db.execute('UPDATE articles SET link=? WHERE link=?',[source+'/chapter/3',source+'/chapter/2']);await f.store.registerLocal([state]);expect(await f.store.manifests()).toEqual([]);expect(await f.store.chapterIds()).toEqual(new Set());expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:2}]);}finally{f.sql.close();}});
test('deletion and independent reading/save clocks may arrive before the original book; repeated body is zero-write',async()=>{const f=await bookFixture();try{await f.store.merge({...state,deletedChapters:[2],deletionClock:150});const r:BookReading={bookId:state.bookId,chapterIndex:1,isRead:false,readingProgress:.25,readingPositionChangedAt:200,readingPositionBytes:42,readingPositionContentHash:'position',sourceDeviceId:'phone',favoriteSaved:true,favoriteChangedAt:300,favoriteSortOrder:7};await f.store.mergeReading(r);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:0}]);expect(await f.store.installPackage(await packageFor(f),state.bookId)).toBeGreaterThan(0);expect(await f.db.query('SELECT title,is_read,is_saved FROM articles')).toEqual([{title:vector.chapters[0]!.title,is_read:0,is_saved:1}]);expect(await f.db.query('SELECT progress,changed_at,position_bytes FROM article_reading_state')).toEqual([{progress:.25,changed_at:200,position_bytes:42}]);const before=f.changes();expect(await f.store.installPackage(await packageFor(f),state.bookId)).toBe(0);expect(f.changes()).toBe(before);expect(await f.store.mergeReading({...r,isRead:true,readingPositionChangedAt:100,favoriteSaved:false,favoriteChangedAt:250})).toBe(0);expect((await f.store.readingStates())[0]?.favoriteSaved).toBe(true);}finally{f.sql.close();}});
test('failed final publication leaves all chapters invisible and unavailable, retry atomically publishes the complete original',async()=>{const f=await bookFixture();try{await f.store.merge(state);const tx=f.db.transactionChanges!;f.db.transactionChanges=async ss=>{if(ss.some(s=>s.sql.startsWith('INSERT OR IGNORE INTO articles')))throw Error('injected commit failure');return tx(ss);};await expect(f.store.installPackage(await packageFor(f),state.bookId)).rejects.toThrow('injected');expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:0}]);expect((await f.store.manifests())[0]?.contentAvailable).toBe(false);f.db.transactionChanges=tx;await f.store.installPackage(await packageFor(f),state.bookId);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:2}]);expect((await f.store.manifests())[0]?.contentAvailable).toBe(true);}finally{f.sql.close();}});
test('local display rename advances only display clock; same original under another source reuses book and distinct body at same URLs never overwrites',async()=>{const f=await bookFixture();try{await seedChapters(f,source,vector.chapters);await f.store.registerLocal();await f.db.execute('UPDATE channels SET title=? WHERE url=?',['Renamed',source]);const changed=(await f.store.manifests())[0]!;expect(changed.title).toBe('Renamed');expect(changed.fingerprint).toBe(vector.fingerprint);expect(changed.updatedAt).toBe(1000);const changes=f.changes();await f.store.manifests();expect(f.changes()).toBe(changes);await seedChapters(f,source+'-copy',vector.chapters);await f.store.registerLocal();expect(await f.store.manifests()).toHaveLength(1);expect(await f.db.query('SELECT COUNT(*) AS n FROM sync_book_chapters')).toEqual([{n:2}]);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:4}]);}finally{f.sql.close();}});
test('duplicate display URLs cannot collapse distinct chapter identities into one physical row',async()=>{const f=await bookFixture();try{await f.store.merge(state);const info=await f.files.write(bookPackageLines({format:'watchrss-book',version:1,title:'Book',chapterCount:2,sourceUrl:source,kind:'epub'},vector.chapters.map((c,i)=>({...c,chapterIndex:i+1,url:source+'/chapter/same'}))),512*1024*1024);await f.store.installPackage(info,state.bookId);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles')).toEqual([{n:2}]);expect(await f.db.query('SELECT COUNT(DISTINCT item_id) AS n FROM sync_book_chapters')).toEqual([{n:2}]);expect((await f.store.manifests())[0]?.fingerprint).toBe(vector.fingerprint);}finally{f.sql.close();}});
test('uninteracted chapter tuples do not create thousands of cloud reading records',async()=>{const f=await bookFixture();try{expect(await f.store.mergeReading({bookId:state.bookId,chapterIndex:1,isRead:false,readingProgress:0,readingPositionBytes:0,readingPositionContentHash:'',readingPositionChangedAt:0,sourceDeviceId:'phone',favoriteSaved:false,favoriteChangedAt:0,favoriteSortOrder:0})).toBe(0);expect(await f.store.readingStates()).toEqual([]);}finally{f.sql.close();}});
test('one 100-state reading page commits once, projects the book once and replays without writes',async()=>{const f=await bookFixture();try{
 const chapters=Array.from({length:100},(_,i)=>({title:'Chapter '+i,contentText:'text '+i,contentHtml:null}));await seedChapters(f,source,chapters);await f.store.registerLocal();const book=(await f.store.manifests())[0]!;
 const states:BookReading[]=chapters.map((_,i)=>({bookId:book.bookId,chapterIndex:i+1,isRead:true,readingProgress:.25,readingPositionBytes:i,readingPositionContentHash:'position',readingPositionChangedAt:1000,sourceDeviceId:'phone',favoriteSaved:i%2===0,favoriteChangedAt:1000,favoriteSortOrder:i}));
 const original=f.db.transactionChanges!;let commits=0,projections=0;f.db.transactionChanges=async ss=>{commits++;projections+=ss.filter(s=>s.sql.startsWith('UPDATE articles SET is_read=')).length;return original(ss);};
 expect(await f.store.mergeReadingBatch(states)).toBe(100);expect(commits).toBe(1);expect(projections).toBe(1);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles WHERE is_read=1')).toEqual([{n:100}]);expect(await f.db.query('SELECT COUNT(*) AS n FROM articles WHERE is_saved=1')).toEqual([{n:50}]);const before=f.changes();expect(await f.store.mergeReadingBatch(states)).toBe(0);expect(f.changes()).toBe(before);
 const count=(await f.store.readingStates()).length;expect(count).toBe(100);const invalid=states.map(s=>({...s,readingPositionChangedAt:2000}));invalid[99]!.chapterIndex=101;const at=f.changes();await expect(f.store.mergeReadingBatch(invalid)).rejects.toThrow('book_chapter_out_of_range');expect(f.changes()).toBe(at);expect((await f.store.readingStates()).every(s=>s.readingPositionChangedAt===1000)).toBe(true);
 }finally{f.sql.close();}},30000);
test('suspending a legacy directory slice closes registration without caching a partial directory; resume remains valid',async()=>{
 const f=await bookFixture();try{
  await seedChapters(f,source,vector.chapters);const query=f.db.query.bind(f.db);let paused=false,yields=0;
  f.db.query=async(q,p)=>{const rows=await query(q,p);if(q==='SELECT 1'){yields++;paused=true;}return rows;};
  await expect(f.store.registerLocal([],()=>{if(paused)throw Error('cloud_sync_suspended');})).rejects.toThrow('cloud_sync_suspended');expect(yields).toBe(1);expect(await f.db.query('SELECT * FROM sync_book_registration_cache')).toEqual([]);expect(await f.store.manifests()).toEqual([]);
  f.db.query=query;await f.store.registerLocal();expect((await f.store.manifests())[0]?.bookId).toBe(vector.bookId);
 }finally{f.sql.close();}
});

test('reading merge keeps legacy chapter tombstones distinct from lifecycle books',async()=>{
 const f=await bookFixture();
 try{
  const cases:[string,boolean,boolean][]=[
   ['{broken',true,true],
   ['null',true,true],
   ['{"deleted":false,"deletedChapters":[1,"2",null]}',false,true],
   ['{"deleted":0,"deletedChapters":[2]}',true,false],
   ['{"deleted":true}',false,false],
   ['{"deleted":1,"lifecycle":[]}',false,false],
   ['{"deleted":true,"lifecycle":"old"}',false,false],
   ['{"deleted":true,"lifecycle":{}}',true,true],
  ];
  const input:BookReading[]=[];
  for(const [i,[raw]] of cases.entries()){
   const id=(i+1).toString(16).repeat(64);
   await f.db.execute('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json) VALUES(?,?,?,?)',[id,state.fingerprint,2,raw]);
   for(const chapterIndex of [1,2])input.push({bookId:id,chapterIndex,isRead:false,readingProgress:0,readingPositionBytes:0,
    readingPositionContentHash:'',readingPositionChangedAt:0,sourceDeviceId:'phone',favoriteSaved:true,favoriteChangedAt:200,favoriteSortOrder:1,
    watchLaterSaved:true,watchLaterChangedAt:200,watchLaterSortOrder:1});
  }
  await f.store.mergeReadingBatch(input,{capture:false});
  expect((await f.store.readingStates(false)).map(r=>[r.favoriteSaved,r.watchLaterSaved])).toEqual(
   cases.flatMap(([,one,two])=>[[one,one],[two,two]]));
 }finally{f.sql.close();}
});

test('snapshot titles survived in legacy JSON and still detect local renames',async()=>{
 const f=await bookFixture();
 try{
  await seedChapters(f,source,vector.chapters);
  await f.store.registerLocal([state]);
  const [{id}]=await f.db.query('SELECT id FROM channels WHERE url=?',[source]);
  await f.db.execute('UPDATE sync_book_display SET projection=? WHERE book_id=?',[JSON.stringify([{key:'c:'+id,title:'Book'}]),state.bookId]);
  expect(await f.db.query('SELECT * FROM sync_book_display_titles')).toEqual([]);
  await f.db.execute('UPDATE channels SET title=? WHERE id=?',['本地“标题”',id]);
  expect((await f.store.manifests())[0]?.title).toBe('本地“标题”');
  expect(await f.db.query('SELECT title FROM sync_book_display_titles WHERE book_id=?',[state.bookId])).toEqual([{title:'本地“标题”'}]);
 }finally{f.sql.close();}
});
