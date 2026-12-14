import {expect,test} from 'bun:test';
import {prepareReaderFirstBatch,requestReaderLayoutBatched,type ParagraphRequest,type ParagraphBatchOperation} from '../../src/reader/platform-layout';
import {defaultReaderPreset} from '../../src/reader/preset';
import {readerFontResolver} from '../../src/reader/font-assets';
import type {ContentBlock} from '../../src/reader/content';

const preset=defaultReaderPreset(),resolve=readerFontResolver({});
const article=():ContentBlock[]=>Array.from({length:7},(_,i)=>({type:'text',style:'body',text:'正文 '+i+' 🕒'}));
const response=(args:readonly ParagraphRequest[])=>({results:args.map(({text})=>({
 lines:[{start:0,end:text.length,visibleEnd:text.length,topPx:1,bottomPx:38,baselinePx:26}]
}))});
const batch=(args:readonly ParagraphRequest[]):ParagraphBatchOperation=>({result:Promise.resolve(response(args)),cancel(){}});
async function open(blocks:ContentBlock[],width=195,font=resolve,scale=2){
 const reads:number[]=[],published:number[]=[],snapshots:string[]=[];
 const task=requestReaderLayoutBatched(blocks,width,preset.body.fontSizeSp,scale,preset,args=>{reads.push(args.length);return batch(args);},
  rows=>{published.push(rows.size);snapshots.push(JSON.stringify([...rows]));},error=>{throw error;},font);
 await task.done;return {reads,published,snapshots};
}
test('warm first batch publishes the same paragraphs once, then continues with fresh batches',async()=>{
 const input=article(),base=await open(input);
 let calls=0;
 const done=prepareReaderFirstBatch(input,195,2,preset,args=>{calls++;expect(args.length).toBe(4);return batch(args);});
 await Promise.resolve();done?.(true);
 const warm=await open(input);
 expect(calls).toBe(1);expect(base.reads).toEqual([4,3]);expect(warm).toEqual({...base,reads:[3]});
 expect(await open(input)).toEqual(base);
});
test('late, cancelled, failed or changed paragraph requests never replace live shaping',async()=>{
 for(const mode of ['cancel','late','failure','invalid','text','font','scale','width','identity']){
  const input=article();let cancelled=0;
  const done=prepareReaderFirstBatch(input,195,2,preset,args=>({
   result:mode==='failure'?Promise.reject(Error('busy')):Promise.resolve(mode==='invalid'?{results:[]}:response(args)),
   cancel(){cancelled++;}
  }));
  if(mode!=='late')await Promise.resolve();
  done?.(mode!=='cancel');await Promise.resolve();
  if(mode==='late')expect(cancelled).toBe(1);
  if(mode==='text')input[0]={type:'text',style:'body',text:'changed'};
  if(mode==='identity')input[2]={...input[2]!};
  const result=await open(input,mode==='width'?192:195,mode==='font'?()=>({fontRevision:'changed'}):resolve,mode==='scale'?1:2);
  expect(result.reads).toEqual([4,3]);
 }
});
test('preparing a paragraph never shapes an oversized or windowed article',()=>{
 let calls=0;
 const request=(args:readonly ParagraphRequest[])=>{calls++;return batch(args);};
 for(const input of [[],[{type:'text',style:'body',text:'a'.repeat(5000)}],Array.from({length:260},()=>article()[0]!)] as ContentBlock[][]){
  expect(prepareReaderFirstBatch(input,195,2,preset,request)).toBeUndefined();
 }
 expect(calls).toBe(0);
});
test('invalid lines, font files, host refusal and a cancelled publication fall back safely',async()=>{
 const input=article(),configured=defaultReaderPreset();
 configured.body.fontAssetId='custom';
 expect(prepareReaderFirstBatch(input,195,2,configured,()=>{throw Error('unexpected request');})).toBeUndefined();
 expect(prepareReaderFirstBatch(input,195,2,preset,()=>{throw Error('refused');})).toBeUndefined();
 const invalid=prepareReaderFirstBatch(input,195,2,preset,args=>{
  const result=response(args);result.results[0]!.lines[0]!.end=0;
  return {result:Promise.resolve(result),cancel(){}};
 });
 await Promise.resolve();invalid?.(true);
 expect((await open(input)).reads).toEqual([4,3]);
 const ready=prepareReaderFirstBatch(input,195,2,preset,batch);
 await Promise.resolve();ready?.(true);
 let calls=0;
 const op=requestReaderLayoutBatched(input,195,preset.body.fontSizeSp,2,preset,args=>{calls++;return batch(args);},
  ()=>{calls++;},()=>{calls++;},resolve);
 op.cancel();await op.done;
 expect(calls).toBe(0);
 expect((await open(input)).reads).toEqual([4,3]);
});
