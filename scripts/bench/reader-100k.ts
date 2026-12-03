import {createBookPaginator,bookPageForAnchor} from '../../src/reader/pagination'
import {readerFixtures, memoFixture} from './reader-100k-fixture'
import {RawTextHistory} from '../../src/notes/raw-text-history'
import {localPageIndex} from '../../src/reader/book-page-index'
import {ProgressiveBook,type BookPosition} from '../../src/reader/progressive-book'
import {MemoRepository} from '../../src/notes/repository'
import type {ContentBlock} from '../../src/reader/content'
import {Database} from 'bun:sqlite'
import {SqlReadingProgressStore} from '../../src/reader/sql-progress'
import {ReadingProgressStore} from '../../src/reader/progress'
import type {SqlDatabase} from '../../src/core/types'

const p95 = (samples:number[]) => +[...samples].sort((a,b)=>a-b)[Math.ceil(samples.length*.95)-1]!.toFixed(3)
const options = {width:233,height:233,round:true,fontSize:14}
const block = (text:string):ContentBlock => ({type:'text',style:'body',text})
const measure=(text:string)=>Array.from(text).length*10

const variant=process.argv[2]??'after'
if(variant!=='before'&&variant!=='after')throw Error('Use before or after')
const baseline=variant==='before'
const paginationModule=process.env.READER_BENCH_BASELINE_PAGINATION
const sqlStoreModule=process.env.READER_BENCH_BASELINE_SQL
const historyModule=process.env.READER_BENCH_BASELINE_HISTORY
if(baseline&&(!paginationModule||!sqlStoreModule||!historyModule))throw Error('Set the three READER_BENCH_BASELINE_* module paths')
const createPaginator:typeof createBookPaginator=paginationModule?(await import(paginationModule)).createBookPaginator:createBookPaginator
const ProgressStore:typeof SqlReadingProgressStore=sqlStoreModule?(await import(sqlStoreModule)).SqlReadingProgressStore:SqlReadingProgressStore
const History:typeof RawTextHistory=historyModule?(await import(historyModule)).TextHistory:RawTextHistory

for(const [name,chapters] of Object.entries(readerFixtures)){
 const first:number[]=[],turn:number[]=[],cold:number[]=[],jump:number[]=[],max:number[]=[],resume:number[]=[],indexed:number[]=[],reverse:number[]=[]
 let calls=0,batches=0
 for(let i=0;i<21;i++){
  const measured=(text:string)=>{calls++;return measure(text)}
  const paginate=createPaginator(measured)
  const data=new Map<string,unknown>()
  const pageIndex=localPageIndex({get:<T>(key:string)=>data.get(key) as T|undefined,
   set:(key,value)=>{data.set(key,value)},delete:key=>{data.delete(key)}},'fixture','bench-font')
  const sample=async(text:string,fraction:number,direction:1|-1=1,withIndex=false)=>{
   const begin=performance.now()
   const character=Math.round(text.length*fraction)
   if(baseline){
    const pages=paginate([block(text)],options)
    const elapsed=performance.now()-begin
    const index=bookPageForAnchor(pages,{section:'body',blockIndex:0,character,sourceStart:character,sectionOffset:0})
    const started=performance.now()
    if(!pages[index+1])throw Error('Missing next page')
    const turn=performance.now()-started
    return {elapsed,turn,cold:turn,max:elapsed}
   }
   let book:ProgressiveBook|undefined,max=0
   let target:BookPosition={progress:{offset:0,updatedAt:0,progress:fraction,textAnchor:{character,fraction:0}}}
   try{
    return await new Promise<{elapsed:number;turn:number;cold:number;max:number}>((resolve,reject)=>{
     let elapsed=0,coldAt=0
     book=new ProgressiveBook([block(text)],{...options,
      pageIndex:withIndex?pageIndex:undefined,measure:measured,measureBatch:texts=>{batches++;return texts.map(measured)},
      slices:{clock:()=>performance.now(),onSlice:ms=>{max=Math.max(max,ms)}},
     },()=>{
      const view=book!.viewport(target,text.length,false)
      if(view&&!coldAt){
       elapsed=performance.now()-begin
       target=view.pages[view.index]!.anchor
       coldAt=performance.now()
       book!.requestAdjacent(direction)
      }else if(view?.pages[view.index+direction]&&coldAt){
       const cold=performance.now()-coldAt
       const started=performance.now()
       if(!view.pages[view.index+direction])throw Error('Missing cached neighbor')
       const turn=performance.now()-started
       resolve({elapsed,turn,cold,max})
       return
      }
      book!.focus(target,text.length,direction,false)
     },reject)
     book.focus(target,text.length,direction,false)
    })
   }finally{book?.close()}
  }
  const start=await sample(chapters[0]!,0),reopened=await sample(chapters.at(-1)!,.85,1,!baseline)
  if(!baseline){
   if(!pageIndex.read()?.checkpoints.length)throw Error('No persisted checkpoints')
   const cached=await sample(chapters.at(-1)!,.85,-1,true)
   if(i){indexed.push(cached.elapsed);reverse.push(cached.cold);max.push(cached.max)}
  }
  const jumped=chapters.length>1?await sample(chapters.at(-1)!,0):undefined
  if(i){first.push(start.elapsed);turn.push(start.turn);cold.push(start.cold);resume.push(reopened.elapsed);max.push(Math.max(start.max,reopened.max,jumped?.max??0));if(jumped)jump.push(jumped.elapsed)}
 }
 console.log(JSON.stringify({variant,name,first:p95(first),hotTurn:p95(turn),coldTurn:baseline?null:p95(cold),resume:p95(resume),indexedResume:indexed.length?p95(indexed):null,coldReverse:reverse.length?p95(reverse):null,
  jump:jump.length?p95(jump):null,maxSlice:+Math.max(...max).toFixed(3),measurements:calls,batchCalls:batches}))
}
 const sql=new Database(':memory:')
 sql.exec(`CREATE TABLE articles(id INTEGER PRIMARY KEY,content TEXT,reading_progress REAL);
 CREATE TABLE article_sync_content(item_id INTEGER PRIMARY KEY,content_bytes INTEGER,body_hash TEXT);
 CREATE TABLE article_reading_state(article_id INTEGER PRIMARY KEY,progress REAL,changed_at INTEGER,position_bytes INTEGER,position_hash TEXT,state_json TEXT);
 INSERT INTO articles VALUES(1,'',0); INSERT INTO article_sync_content VALUES(1,300000,'body');`)
 const db:SqlDatabase={
  query:async(sqlText,params=[])=>sql.query(sqlText).all(...params as any[]) as Record<string,unknown>[],
  execute:async(sqlText,params=[])=>{sql.query(sqlText).run(...params as any[])},
  transaction:async statements=>{await db.transactionChanges!(statements)},
  transactionChanges:async statements=>sql.transaction(()=>statements.map(({sql:statement,params=[]})=>sql.query(statement).run(...params as any[]).changes))(),
 }
 const progress=new ProgressStore(db,new ReadingProgressStore({get:async()=>null,set:async()=>{}}))
 const loaded=await (baseline?progress.load(1):progress.loadVersioned(1))
 const saves:number[]=[]
 for(let i=0;i<200;i++){
  const begin=performance.now()
  const value={offset:0,progress:i/100000,updatedAt:i+1,textAnchor:{character:i,fraction:0}};
  if(baseline)await progress.saveSnapshot(1,value);
  else await progress.saveVersionedSnapshot(1,{...value,stateVersion:loaded.stateVersion},i?'movement':'anchor');
  saves.push(performance.now()-begin)
 }
 const history=new History(memoFixture,()=>0)
 const edits:number[]=[]
 for(let i=0;i<200;i++){
  const begin=performance.now()
  const offset=(i%2?5000:19000)+(i>>>1)
  const value=history.value
  history.record(value.slice(0,offset)+(i%2?'东':'西')+value.slice(offset+1))
  edits.push(performance.now()-begin)
 }
 const repo=new MemoRepository(db,'bench',()=> 'memo-fixture')
 await repo.initialize()
 const noteSaves:number[]=[]
 for(let i=0;i<21;i++){
  const begin=performance.now()
  await repo.save({noteId:i?'memo-fixture':undefined,markdown:memoFixture+i})
  if(i)noteSaves.push(performance.now()-begin)
 }
 console.log(JSON.stringify({variant,saveProgress:p95(saves),savedCharacter:(await progress.load(1)).textAnchor?.character,
  memoEdit:p95(edits),memoSave:p95(noteSaves),undos:(()=>{let n=0;while(history.canUndo){history.undo();n++}return n})()}))
 sql.close()
