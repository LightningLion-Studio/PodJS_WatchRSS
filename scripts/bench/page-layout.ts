/** Bundle for the reader-entry example with the gallery main.pak (slots 0,1,2). */
import {atlasLineBreaks,type MeasureAtlasBreaks} from '@podjs/framework/progressive-pages';
import {createBookPaginator,paginateBook} from '../../src/reader/pagination';
import {defaultReaderPreset} from '../../src/reader/preset';
import type {ContentBlock} from '../../src/reader/content';

declare const ui:{measureText(text:string,slot:number):number};
declare function __benchPrint(text:string):void;
declare function __benchNow():number;
const host=atlasLineBreaks();
if(!host||![0,1,2].every(slot=>ui.measureText('中文',slot)>0))throw Error('requires three mapped gallery atlases');
let state=0xcafefe;
const pick=(limit:number)=>{
 state=(Math.imul(1664525,state)+1013904223)>>>0;
 return (state>>>8)%limit;
};
const alphabets=[
 '天地玄黄宇宙洪荒甲乙丙丁中文内容一二三四五六七八九零，。？！：；、（）“”‘’【】《》…—·',
 Array.from({length:95},(_,i)=>String.fromCharCode(i+32)).join(''),
 'a b   bc/ ()[({}} .”’：；？中文？）！%)（》。@/~#.“]', '甲\r\n乙甲乙丙 12345 .,- xyz.....',
 '空行\n\n原文\r\n','中文😀\u200d🎓后续a\u0301', '()/%%?&//_／','()[]{} 123 :==>_ /?abc',
].map(text=>Array.from(text));
const preset=defaultReaderPreset();
const measure=(text:string,slot:number)=>ui.measureText(text,slot%3);
let matched=0,portable=0,pages=0;
const measureBreaks:MeasureAtlasBreaks=(text,slot,scale,tracking,widths,restart)=>{
 const ends=host(text,slot%3,scale,tracking,widths,restart);
 if(ends)matched++;else portable++;
 return ends;
};
// These marks join the preceding grapheme. Counting scalars instead would
// add a second tracking interval and could change a page's stored anchor.
for(let cp=0x302a;cp<=0x302f;cp++){
 const text='甲'+String.fromCharCode(cp)+'乙丙丁戊己庚辛壬癸子丑寅卯辰';
 if(measureBreaks(text,0,1,2,[30],0))throw Error('expected portable tone mark layout: '+cp);
 const blocks:ContentBlock[]=[{type:'text',text:text.repeat(16),style:'body'}];
 const options={width:177,height:181,round:true,fontSize:16,measure,preset:{...preset,body:{...preset.body,letterSpacingEm:.125}}};
 if(JSON.stringify(paginateBook(blocks,options))!==JSON.stringify(paginateBook(blocks,{...options,measureBreaks})))throw Error('tone mark anchor mismatch: '+cp);
}
for(let i=0;i<2000;i++){
 const blocks:ContentBlock[]=[];
 const width=[78,137,191,211,233,256,317][pick(7)]!,height=pick(3)?width:181+pick(96);
 const round=!!pick(2),fontSize=9+pick(14);
 const body={...preset.body,fontSizeSp:fontSize,lineHeightEm:1+pick(120)/100,letterSpacingEm:[0,0,.09,-.12,-.48][pick(5)]!};
 const options={width,height,round,fontSize,measure,preset:{...preset,body}};
 for(let j=0;j<3;j++){
  const alphabet=alphabets[pick(alphabets.length)]!,n=16+pick(187);
  let text='';
  for(let k=0;k<n;k++)text+=alphabet[pick(alphabet.length)];
  blocks.push({type:'text',text,style:'body'});
 }
 const expected=paginateBook(blocks,options);
 const actual=paginateBook(blocks,{...options,measureBreaks});
 if(JSON.stringify(expected)!==JSON.stringify(actual))throw Error(JSON.stringify({i,blocks,options}));
 pages+=expected.length;
}
if(!matched||!portable)throw Error('expected both paths');
__benchPrint(JSON.stringify({matched,portable,pages}));
const article:ContentBlock[]=Array.from({length:8},(_,i)=>({type:'text',style:'body',
 text:Array.from({length:12},(_,j)=>'第'+(i*12+j+1)+'段。早晨沿河散步，站在桥边，看到远处的街灯。WatchRSS 用中文和 English 排版。 书签和朗读 都要保留当前位置。').join('\r\n')}));
let reference='';
for(const batch of [false,true]){
 const times:number[]=[];
 let calls=0;
 for(let i=0;i<11;i++){
  calls=0;
  const book=createBookPaginator((text,slot)=>{calls++;return measure(text,slot);},batch?measureBreaks:undefined);
  const start=__benchNow();
  const result=book(article,{width:233,height:233,round:true,fontSize:14});
  times.push(__benchNow()-start);
  const serialized=JSON.stringify(result);
  if(reference&&reference!==serialized)throw Error('article pagination differs');
  reference=serialized;
 }
 __benchPrint(JSON.stringify({batch,ms:times.sort((a,b)=>a-b)[5],directWidthCalls:calls}));
}
Object.assign(globalThis,{__entryHasBody:true,__benchPump:()=>false,__benchDone:true});
