import {expect,test} from 'bun:test';
import {SourcePageBook} from '../../src/reader/source-page-book';
import type {BookPosition} from '../../src/reader/progressive-book';
import {readerFixtures} from '../../scripts/bench/reader-100k-fixture';

test('an unindexed deep reopen measures local text, preserves the page anchor and turns across source windows',async()=>{
 const text=readerFixtures.unbroken[0]!;
 const start={progress:{progress:.85,updatedAt:0,offset:0}};
 const expectedCharacter=85000;
 let calls=0,changed:()=>void=()=>{};
 const book=new SourcePageBook({type:'text',style:'body',text},{
  width:233,height:233,round:true,fontSize:14,header:[80],footer:[40],
  measure:value=>{calls++;return value.length*14;},
 },()=>changed(),error=>{throw error;});
 const position=(at:BookPosition,direction:1|-1=1)=>book.focus(at,text.length,direction,true);
 const wait=(at:BookPosition,ready:(value:NonNullable<ReturnType<typeof book.viewport>>)=>boolean)=>
  new Promise<NonNullable<ReturnType<typeof book.viewport>>>((resolve,reject)=>{
   const timeout=setTimeout(()=>reject(Error('Source page was not published')),2000);
   const check=()=>{
    const value=book.viewport(at,text.length);
    if(value&&ready(value)){clearTimeout(timeout);changed=()=>{};resolve(value);}
   };
   changed=check;check();
  });
 try{
  position(start);
  const opened=await wait(start,()=>true);
  const page=opened.pages[opened.index]!;
  expect(page.lines.length).toBeGreaterThan(1);
  expect(page.anchor.character).toBeLessThanOrEqual(expectedCharacter);
  const last=page.lines.at(-1)!.row;
  expect(last.character+(last.kind==='text'?last.text.length:0)).toBeGreaterThan(expectedCharacter);
  expect(calls).toBeLessThan(600);
  let anchor=page.anchor;
  for(let i=0;i<30;i++){
   const view=await wait(anchor,v=>!!v.pages[v.index+1]);
   const next=view.pages[view.index+1]!.anchor;
   const prior=view.pages[view.index]!.lines.at(-1)!.row;
   expect(prior.kind).toBe('text');
   if(prior.kind==='text')expect(next.sourceStart).toEqual(prior.sourceStart!+prior.text.length);
   const before=calls;
   position(next);
   expect(book.viewport(next,text.length)?.pages[book.viewport(next,text.length)!.index]?.anchor).toBe(next);
   expect(calls).toBe(before);
   anchor=next;
  }
  const saved={progress:{progress:anchor.character/text.length,textAnchor:{character:anchor.character,fraction:0},updatedAt:0,offset:0}};
  position(saved,-1);
  expect((await wait(saved,value=>value.index>0)).pages.find(value=>value.anchor===anchor)).toBeDefined();
 }finally{book.close();}
});

test('source windows preserve CRLF and graphemes at boundaries',async()=>{
 const {textSourceWindows}=await import('@podjs/framework/text-lines');
 const text='甲'.repeat(511)+'\r\n'+'甲'.repeat(511)+'👩‍👩‍👧‍👧'+'甲'.repeat(511)+'x\u0300'+'甲'.repeat(503);
 const spans=[...textSourceWindows(text,512)].filter(value=>value!==undefined);
 expect(spans.map(span=>text.slice(span.start,span.end)).join('')).toEqual(text);
 for(const span of spans){
  expect(span.characterEnd).toBe(text.slice(0,span.end).replace(/\r\n?/g,'\n').length);
  expect(text.slice(span.start,span.end)).not.toMatch(/^(?:[\udc00-\udfff\u0300\u200d])|[\ud800-\udbff\u200d]$/);
 }
});

test('imported deep reopen reads its saved chunk and turns through both neighboring chunks',async()=>{
 const {ImportedPageBook}=await import('../../src/reader/imported-page-book');
 const {ImportedReaderDocument}=await import('../../src/reader/imported-document');
 const marker='watchrss-watch-content:fixture.txt';
 const text='海边山路。'.repeat(240);
 const handle={marker,byteLength:text.length*3*15,chunkBytes:text.length*3,chunkCount:15};
 const reads:number[]=[];
 const doc=new ImportedReaderDocument(handle,async index=>{reads.push(index);return text;},
  async()=>({rows:[],height:0,textLength:0}),()=>{});
 let notify=()=>{};
 const book=new ImportedPageBook(doc,{width:233,height:233,round:true,fontSize:14,
  header:[80],footer:[40],unloaded:index=>doc.text(index)===undefined,measure:value=>value.length*14},()=>notify(),error=>{throw error;});
 const saved={progress:{progress:.85,offset:0,updatedAt:0,importedAnchor:{marker,chunkIndex:12,charOffset:text.length-5,fraction:0}}};
 const wait=(at:BookPosition,adjacent?:1|-1)=>new Promise<NonNullable<ReturnType<typeof book.viewport>>>((resolve,reject)=>{
  const timeout=setTimeout(()=>reject(Error('Missing imported page')),2000);
  const check=()=>{
   const view=book.viewport(at,0);
   if(view&&(!adjacent||view.pages[view.index+adjacent])){clearTimeout(timeout);notify=()=>{};resolve(view);}
  };
  notify=check;check();
 });
 try{
  book.focus(saved,0,1,true);
  const ready=await wait(saved,1),opened=ready.pages[ready.index]!;
  expect(reads[0]).toBe(12);
  expect(opened.anchor.blockIndex).toBe(12);
  expect(opened.sourceByteStart).toBe(opened.anchor.sourceStart*3);
  expect(opened.lines.at(-1)!.row.sourceStart).toBeGreaterThan(text.length-100);
  const next=ready.pages[ready.index+1]!.anchor;
  expect(next.blockIndex).toBe(13);
  book.focus(next,0,-1,true);
  const back=await wait(next,-1);
  expect(back.pages[back.index-1]?.anchor).toEqual(opened.anchor);
  expect(reads.every(index=>index>=11&&index<=14)).toBe(true);
 }finally{book.close();doc.close();}
});
