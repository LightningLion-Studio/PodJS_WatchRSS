import {test,expect} from 'bun:test';
import {p5Fixture} from './p5-fixture';
import {SqlFixture,vector} from './fixture';
import {initializeSchema} from '../../src/core/schema';
import {BOOK_SCHEMA} from '../../src/books/schema';
import {watchMaterializer} from '../../src/sync-v2/materializer';
import {SqlBusinessSource} from '../../src/sync-v2/source';
import {mergeWireBookReading,fromWire} from '../../src/sync-v2/business';
import {mergeBookReading} from '../../src/books/protocol';
import type {SourceRecord} from '../../src/sync-v2/store';
const reading=(order:number)=>({bookId:'a'.repeat(64),chapterIndex:1,isRead:true,readingProgress:.125,readingPositionBytes:7,readingPositionContentHash:'body',readingPositionChangedAt:2,sourceDeviceId:'watch',favoriteSaved:true,favoriteChangedAt:3,favoriteSortOrder:order});
for(const a of [-Number.MAX_SAFE_INTEGER,-1,0,Number.MAX_SAFE_INTEGER])for(const b of [-Number.MAX_SAFE_INTEGER,-1,0,Number.MAX_SAFE_INTEGER])test('P5 I53 adapter keeps frozen save-register order '+a+'/'+b,()=>{const left=reading(a),right=reading(b),out=mergeWireBookReading(left,right);expect(out.favoriteSortOrder).toBe(Math.max(a,b));expect(mergeWireBookReading(right,left)).toEqual(out);if(a>=0&&b>=0)expect(out).toEqual(mergeBookReading(left,right));else expect(()=>mergeBookReading(left,right)).toThrow('book_sync_invalid');});
test('P5 native article apply keeps logical binding and forces older chosen reading/save values',async()=>{const f=await p5Fixture();try{await initializeSchema(f.db);await f.projection.initialize();
 const article:any={articleId:'stable-article',url:'https://synthetic.invalid/a',title:'chosen',contentHash:'version',updatedAt:1,sourceDeviceId:'watch',isRead:true,readingProgress:.125,readingPositionBytes:7,readingPositionContentHash:'body',readingPositionChangedAt:100,favoriteSaved:true,favoriteChangedAt:100,favoriteSortOrder:-7};
 async function apply(value:any){const before=await f.projection.readState(),records:SourceRecord[]=[{kind:'article',logicalId:value.articleId,value}],sql=await f.native.prepare(records,before),statements=await f.projection.prepareAccountProjection(before,records,sql);await f.projection.controlUpdate(before,{...before,hasUnsentEdits:false},statements);await f.projection.readStableState();}
 await apply(article);const first=(await f.db.query('SELECT item_id FROM article_register_state'))[0]!.item_id;expect((await f.db.query('SELECT progress FROM article_reading_state'))[0]!.progress).toBe(.125);
 await apply({...article,title:'older',readingProgress:.25,readingPositionChangedAt:1,favoriteSaved:false,favoriteChangedAt:1,favoriteSortOrder:-9});expect((await f.db.query('SELECT item_id FROM article_register_state'))[0]!.item_id).toBe(first);expect(await f.db.query('SELECT id FROM articles')).toHaveLength(1);expect((await f.db.query('SELECT changed_at,progress FROM article_reading_state'))[0]).toEqual({changed_at:1,progress:.25});expect((await f.db.query('SELECT saved,changed_at,sort_order FROM sync_saved_states'))[0]).toEqual({saved:0,changed_at:1,sort_order:-9});
 }finally{f.close();}});

test('native account apply preserves public RSS fetch times and repairs zero clocks',async()=>{
 const f=await p5Fixture();
 try{
  await initializeSchema(f.db);await f.projection.initialize();
  const rssSourceUrl='https://synthetic.invalid/feed';
  const value=(articleId:string,updatedAt:number,importedAt=0)=>({
   articleId,url:'https://synthetic.invalid/'+articleId,rssSourceUrl,title:articleId+' '+updatedAt,
   sourceDeviceId:'phone',contentHash:'version',updatedAt,importedAt,
  });
  const apply=async(values:ReturnType<typeof value>[],refresh?:()=>Promise<void>)=>{
   const before=await f.projection.readState();
   const records:SourceRecord[]=values.map(v=>({kind:'article',logicalId:v.articleId,value:v}));
   const native=await f.native.prepare(records,before);
   await refresh?.();
   await f.projection.controlUpdate(before,{...before,hasUnsentEdits:false},await f.projection.prepareAccountProjection(before,records,native));
  };
  const row=async(id:string)=>(await f.db.query(`SELECT a.id,a.fetched_at,r.materialized_json
   FROM articles a JOIN article_register_state r ON r.item_id=a.id WHERE r.article_id=?`,[id]))[0]!;
  await f.db.execute('INSERT INTO channels(id,url,title,created_at) VALUES(1,?,?,1)',[rssSourceUrl,'Feed']);
  await f.db.execute("INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at) VALUES(1,1,'Local','local',500)");
  const imported=value('imported',0,100),withoutTime=value('undated',0);
  await apply([value('local',0,700),imported,withoutTime]);
  expect(await row('local')).toMatchObject({id:1,fetched_at:500});
  expect((await row('imported')).fetched_at).toBe(100);
  const undated=Number((await row('undated')).fetched_at);
  expect(undated).toBeGreaterThan(0);

  const title='Escaped ["], title\n📚';
  await apply([{...value('local',200),title},imported,withoutTime],()=>f.db.execute('UPDATE articles SET fetched_at=550 WHERE id=1'));
  const retained=await row('local');
  expect(retained).toMatchObject({id:1,fetched_at:550});
  const witness=JSON.parse(String(retained.materialized_json));
  expect(witness[1]).toBe(title);
  expect(witness[7]).toBe(550);
  expect((await row('undated')).fetched_at).toBe(undated);
  await apply([value('local',0),imported,withoutTime]);
  expect((await row('local')).fetched_at).toBe(550);
  await apply([value('local',600),imported,withoutTime]);
  expect((await row('local')).fetched_at).toBe(600);
 }finally{f.close();}
});
test('P5 pure book source captures unnormalized deletion and reading edits without business writes',async()=>{const db=new SqlFixture();try{await initializeSchema(db);await db.transaction(BOOK_SCHEMA.map(sql=>({sql})));const book=structuredClone(vector('book-merge').cases[0].expected);book.deleted=false;book.deletedAt=0;book.deletedChapters=[];book.deletionClock=0;await db.execute('INSERT INTO sync_local_identity VALUES(1,?,?)',['watch','watch']);await db.execute('INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,?,?,1)',[book.bookId,book.fingerprint,book.chapterCount,JSON.stringify(book)]);await db.execute('INSERT INTO channels(url,title,created_at,sort_order) VALUES(?,?,1,0)',['https://synthetic.invalid/book','book']);await db.execute("INSERT INTO articles(id,channel_id,title,link,dedup_key,fetched_at,is_read,reading_progress) VALUES(1,1,'chapter','https://synthetic.invalid/chapter','chapter',1,1,.125)");await db.execute('INSERT INTO sync_book_aliases VALUES(?,1,?,1,?,?,1)',[book.bookId,'chapter','https://synthetic.invalid/chapter','https://synthetic.invalid/book']);await db.execute('INSERT INTO article_reading_state VALUES(1,.125,90,7,?,NULL)',['body']);await db.execute('INSERT OR REPLACE INTO sync_book_reading_dirty VALUES(1,1)');await db.execute('INSERT INTO sync_book_events VALUES(?,0,?)',[book.bookId,Math.max(100,book.lifecycle?.startedAt??0)+1]);
 const materialize=watchMaterializer(db,{cloudRestoreMetadata:async()=>{throw Error('body scan forbidden');}} as any),raw=(await db.query('SELECT * FROM sync_books'))[0]!,before=JSON.stringify(await db.query('SELECT * FROM sync_book_events')),captured=await materialize('sync_books',raw);expect(captured[0]!.value.deleted).toBe(true);const records=await materialize('sync_book_reading_dirty',{item_id:1});expect(records[0]!.value.readingProgress).toBe(.125);expect(JSON.stringify(await db.query('SELECT * FROM sync_book_events'))).toBe(before);expect((await db.query('SELECT state_json FROM sync_books'))[0]!.state_json).toBe(raw.state_json);
 }finally{db.close();}});
test('P5 expanded source rows retain a bounded restartable cursor',async()=>{const db=new SqlFixture();try{await db.execute('CREATE TABLE memo_notes(note_id TEXT PRIMARY KEY)');await db.execute("INSERT INTO memo_notes VALUES('n')");const source=await SqlBusinessSource.open(db,async()=>Array.from({length:5},(_,i)=>({kind:'note' as const,logicalId:'n'+i,value:{i}})));let after='',ids:string[]=[];for(let i=0;i<8;i++){const page=await source.page(after,2);expect(page.rows.length).toBeLessThanOrEqual(2);ids.push(...page.rows.map(r=>r.logicalId));after=page.after;if(page.done)break;}expect(ids).toEqual(['n0','n1','n2','n3','n4']);}finally{db.close();}});
test('P5 forced article projection remains clean in the existing register store and accepts authenticated body restoration',async()=>{
 const f=await p5Fixture();try{
  await initializeSchema(f.db);await f.projection.initialize();
  const {default:vectors}=await import('../cloud/fixtures/article-provenance-v1/vectors.json'),{ArticleRegisterStore}=await import('../../src/sync/article-register-store'),{readArticleRegisters}=await import('../../src/cloud/article-register');
  const doc=structuredClone(vectors.mergeCases[0]!.inputs[0]!),before=await f.projection.readState(),records:SourceRecord[]=[{kind:'article',logicalId:doc.value.articleId,value:doc.value}],native=await f.native.prepare(records,before);
  await f.projection.controlUpdate(before,{...before,hasUnsentEdits:false},await f.projection.prepareAccountProjection(before,records,native));
  const legacy=new ArticleRegisterStore(f.db,async b=>(await import('@podjs/framework/crypto')).sha256Hex(b));await legacy.apply(readArticleRegisters(JSON.stringify(doc)));
  expect((await f.db.query('SELECT pending_json FROM article_register_state'))[0]!.pending_json).toBeNull();expect((await legacy.documents())[0]!.pendingEdit).toBe(false);
  const {prepareArticle}=await import('../../src/sync/article-export'),{encodeBodyJson}=await import('../../src/sync/article-body'),{gzipSync,gunzipSync}=await import('node:zlib'),{sha256Hex}=await import('@podjs/framework/crypto');
  const article={...doc.value,contentText:'authenticated body',contentHtml:null} as any,prepared=await prepareArticle(article,{encode:async body=>gzipSync(encodeBodyJson(body)),decode:async b=>gunzipSync(b).toString(),sha256:async b=>sha256Hex(b)});
  expect(await legacy.restoreBody(article,prepared,{storeText:async(_k,s)=>s,hydrate:async s=>s})).toBe(1);
  const s=await f.projection.readState(),same=await f.native.prepare(records,s);await f.projection.controlUpdate(s,same.length?{...s}:s,await f.projection.prepareAccountProjection(s,records,same));
  expect((await f.db.query('SELECT body_pending FROM article_register_state'))[0]!.body_pending).toBe(0);
  await legacy.apply(readArticleRegisters(JSON.stringify(doc)));expect((await f.db.query('SELECT pending_json FROM article_register_state'))[0]!.pending_json).toBeNull();
 }finally{f.close();}
});

test('P5 incomplete article native metadata fails before any business write',async()=>{const f=await p5Fixture();try{await initializeSchema(f.db);const before=await f.db.query('SELECT title FROM memo_notes');await expect(f.native.prepare([{kind:'article',logicalId:'partial',value:{articleId:'partial',url:'https://synthetic.invalid/partial'}}],await f.projection.readState())).rejects.toThrow('closure_incomplete');expect(await f.db.query('SELECT title FROM memo_notes')).toEqual(before);expect(await f.db.query('SELECT * FROM article_register_state')).toHaveLength(0);}finally{f.close();}});

test('P5 native source apply retains the frozen site description fallback and preference fields',async()=>{const f=await p5Fixture();try{await initializeSchema(f.db);await f.projection.initialize();await f.db.execute('INSERT OR REPLACE INTO sync_local_identity VALUES(1,?,?)',['watch','watch']);const value={url:'https://synthetic.invalid/feed',title:'chosen feed',description:'',siteUrl:'https://synthetic.invalid/site',imageUrl:null,createdAt:1,updatedAt:2,sortOrder:7,isPinned:true,deleted:false,deletedAt:0,sourceDeviceId:'original',useOriginalContent:true,continuePlaybackInBackground:false},records:SourceRecord[]=[{kind:'source',logicalId:value.url,value,addedAtMillis:1}],before=await f.projection.readState();await f.projection.controlUpdate(before,{...before},await f.projection.prepareAccountProjection(before,records,await f.native.prepare(records,before)));const channel=(await f.db.query('SELECT * FROM channels WHERE url=?',[value.url]))[0]!;expect(channel.description).toBe(value.siteUrl);const materialize=watchMaterializer(f.db,{cloudRestoreMetadata:async()=>{throw Error('body read forbidden');}} as any);expect((await materialize('channels',channel))[0]!.value).toEqual(value);}finally{f.close();}});

for(const sourceFirst of [true,false])test('P5 selected source tombstone cannot resurrect a subscription through a retained article '+sourceFirst,async()=>{const f=await p5Fixture();try{await initializeSchema(f.db);await f.projection.initialize();const {default:vectors}=await import('../cloud/fixtures/article-provenance-v1/vectors.json'),article:any=structuredClone(vectors.mergeCases[0]!.inputs[0]!.value),url='https://synthetic.invalid/deleted-feed';article.rssSourceUrl=url;const source={url,title:'deleted source',description:'',siteUrl:null,imageUrl:null,createdAt:1,updatedAt:2,sortOrder:0,isPinned:false,deleted:true,deletedAt:2,sourceDeviceId:'watch'},a:SourceRecord={kind:'article',logicalId:article.articleId,value:article},s:SourceRecord={kind:'source',logicalId:url,value:source},records=sourceFirst?[s,a]:[a,s];const initial=[{...s,value:{...source,deleted:false,deletedAt:0}},a],start=await f.projection.readState();await f.projection.controlUpdate(start,{...start},await f.projection.prepareAccountProjection(start,initial,await f.native.prepare(initial,start)));const item=(await f.db.query('SELECT item_id FROM article_register_state'))[0]!.item_id;await f.db.execute("INSERT INTO channels(url,title,created_at,sort_order) VALUES('watchrss://test-retained','sentinel',0,0)");await f.db.execute("INSERT INTO articles(id,channel_id,title,link,dedup_key,fetched_at) SELECT 100000,id,'sentinel','https://synthetic.invalid/sentinel','sentinel',0 FROM channels WHERE url='watchrss://test-retained'");const before=await f.projection.readState();await f.projection.controlUpdate(before,{...before},await f.projection.prepareAccountProjection(before,records,await f.native.prepare(records,before)));expect((await f.db.query('SELECT item_id FROM article_register_state'))[0]!.item_id).toBe(item);expect(await f.db.query('SELECT 1 FROM channels WHERE url=?',[url])).toHaveLength(0);expect((await f.db.query('SELECT c.url FROM articles a JOIN channels c ON c.id=a.channel_id JOIN article_register_state r ON r.item_id=a.id'))[0]!.url).toBe('watchrss://phone-imports');expect((await f.db.query('SELECT deleted FROM sync_source_states WHERE url=?',[url]))[0]!.deleted).toBe(1);}finally{f.close();}});

test('P6 applies a Mini book source with omitted optional native fields', async () => {
  const fixture = await p5Fixture();
  try {
    await initializeSchema(fixture.db);
    await fixture.projection.initialize();
    const url = 'https://watchrss.local/import-txt-novel/mini-open';
    const value = {url, title: 'Joint mini-open', description: '导入书籍', updatedAt: 0, deleted: false, deletedAt: 0};
    const records: SourceRecord[] = [{kind: 'source', logicalId: url, value}];
    const before = await fixture.projection.readState();
    const business = await fixture.native.prepare(records, before);
    const statements = await fixture.projection.prepareAccountProjection(before, records, business);
    await fixture.projection.controlUpdate(before, {...before, hasUnsentEdits: false}, statements);
    expect(await fixture.db.query(
      'SELECT source_device_id, created_at, sort_order, is_pinned FROM sync_source_states WHERE url=?', [url],
    )).toEqual([{source_device_id: '', created_at: 0, sort_order: 0, is_pinned: 0}]);
    expect(await fixture.db.query('SELECT title, description, created_at, sort_order, is_pinned FROM channels WHERE url=?', [url]))
      .toEqual([{title: value.title, description: value.description, created_at: 0, sort_order: 0, is_pinned: 0}]);
    const candidates = await fixture.projection.candidatePage('', 32, 65536);
    const source = candidates.find(row => row.candidate.meta.logicalId === url)!.candidate;
    expect(fromWire('source', source.meta.payload, source.state.payload)).toEqual(value);
    const nativeRow = (await fixture.db.query('SELECT * FROM sync_source_states WHERE url=?', [url]))[0]!;
    const materialize = watchMaterializer(fixture.db, {
      cloudRestoreMetadata: async () => { throw Error('body read forbidden'); },
    }, undefined, async () => source);
    expect((await materialize('sync_source_states', nativeRow))[0]!.value).toEqual(value);
    expect((await materialize('sync_source_states', {...nativeRow, is_pinned: 1, sort_order: 3}))[0]!.value)
      .toEqual({...value, isPinned: true, sortOrder: 3});
  } finally {
    fixture.close();
  }
});
