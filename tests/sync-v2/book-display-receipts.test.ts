import {expect,test} from 'bun:test';
import {bookFixture} from '../books/fixture';
import vectors from '../fixtures/book-fingerprint.json';
import {binding,cipher,idKey,libraryId,scope} from './fixture';
import {WatchAccountBusinessSql} from '../../src/sync-v2/account-business';
import {ProjectionGate} from '../../src/sync-v2/gate';
import {WatchProjectionStore} from '../../src/sync-v2/store';
import type {BookState} from '../../src/books/protocol';

const {bookId,fingerprint}=vectors.cases[0]!;
const source='https://watchrss.local/import-epub/receipt';
const state:BookState={bookId,fingerprint,title:'Original',chapterCount:2,sourceUrl:source,kind:'epub',
 deletedChapters:[],deleted:false,deletionClock:0,deletedAt:0,updatedAt:100,sourceDeviceId:'phone'};

for(const scenario of ['orphaned receipt','Sync v2 book removal','clearLibrary'] as const){
 test('book display receipt can be written again after '+scenario+' with foreign keys off',async()=>{
  const f=await bookFixture();
  try{
   f.sql.exec('PRAGMA foreign_keys=OFF');
   expect(await f.db.query('PRAGMA foreign_keys')).toEqual([{foreign_keys:0}]);
   f.sql.exec('CREATE TEMP TABLE test_book_receipts(updated_at INTEGER PRIMARY KEY)');
   const display=()=>f.db.query('SELECT key,title FROM sync_book_display_titles WHERE book_id=?',[bookId]);
   const attachChapter=()=>f.db.transaction([
    {sql:'INSERT OR IGNORE INTO channels(id,url,title,created_at) VALUES(1,?,?,0)',params:[source,state.title]},
    {sql:'INSERT INTO articles(id,channel_id,title,dedup_key,fetched_at) VALUES(1,1,?,?,0)',params:['Chapter','chapter']},
    {sql:'INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES(?,1,?,1,?,?)',
     params:[bookId,'chapter',source+'/chapter/1',source]},
   ]);
   const receive=(value:BookState)=>f.store.mergeBinaryState(value,{before:[],after:()=>[]},
    {sql:'INSERT INTO test_book_receipts VALUES(?)',params:[value.updatedAt]});

   await attachChapter();
   await receive(state);
   expect(await display()).toEqual([{key:'c:1',title:'Original'}]);

   if(scenario==='orphaned receipt'){
    await f.db.execute('DELETE FROM sync_book_display WHERE book_id=?',[bookId]);
    expect(await display()).toEqual([{key:'c:1',title:'Original'}]);
   }else{
    if(scenario==='Sync v2 book removal'){
     const projection=new WatchProjectionStore(f.db,cipher,new ProjectionGate(true),scope,libraryId,idKey);
     const business=new WatchAccountBusinessSql(f.db,projection,scope,idKey,{recoveryValue:async()=>{throw Error('unused');}},
      async()=>{},async()=>async()=>{});
     await projection.initialize();
     await projection.beginScan(binding);
     await projection.scanPage({page:async()=>({rows:[{kind:'book',logicalId:bookId,value:state}],after:'done',done:true}),changed:async()=>[]});
     await f.db.transaction(await business.prepare([],await projection.readState()));
    }else{
     // The chapter is already gone, but its last display receipt still exists.
     await f.db.execute('DELETE FROM articles');
     await f.repo.clearLibrary();
    }
    expect(await f.db.query('SELECT book_id FROM sync_books')).toEqual([]);
    expect(await display()).toEqual([]);
    await attachChapter();
   }

   await receive({...state,title:'Restored',updatedAt:200});
   expect(await display()).toEqual([{key:'c:1',title:'Restored'}]);
   expect(await f.db.query('SELECT updated_at FROM test_book_receipts ORDER BY updated_at')).toEqual([{updated_at:100},{updated_at:200}]);
  }finally{f.sql.close();}
 });
}
