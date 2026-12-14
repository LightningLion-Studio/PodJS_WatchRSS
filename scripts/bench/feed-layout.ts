/** Bundle for podjs-runtime's reader-entry example. Pass the built app's main.pak. */
import {measuredLines, tryAtlasLines} from '@podjs/framework/text-lines';
import {createFeedCardLayouts} from '../../src/ui/feed-card-layout';

declare const ui:{measureText(text:string,slot:number):number};
declare function __benchPrint(text:string):void;
declare function __benchNow():number;

let state=0x1134dcb;
const pick=(limit:number)=>{
  state=(Math.imul(1664525,state)+1013904223)>>>0;
  return (state>>>8)%limit;
};
const alphabets=[
  '天地玄黄宇宙洪荒甲乙丙丁中文内容一二三四五六七八九零，。？！：；、（）“”‘’【】《》…—·',
  Array.from({length:95},(_,i)=>String.fromCharCode(i+32)).join(''),
  'a b   bc/ ()[({}} .”’：；？中文？）！%)（》。@/~#.“]','ABC/X. 「」',
  '日「カタカナ」ゎヲひらがなっ・ー々〻中日本語かなカタカナ 한국어 東京 㐀䶿',
  '＃ＡＢ１２。＂＄％（１）〔〕ＴＯＰａｂｃ･￥￠｟｠ー」「『』《》,漢字ＡBＣＤ',
  'あぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ ＃ 々［甲］「乙」〘丙〙«A»…',
  '夜空１９＃ＣＪＫ가나다힣 한글ABC/12가｝，。…‥ぁ【.】ｚ',
  '   甲乙丙丁abcdefg 甲乙丙 12345 .,- xyz.....','()/%%?&//_／','()[]{} 123 :==>_ /?abc',
];
const widths=[1,5,6,12,13.4,30,35.2,57,90.7,107,123,153,190,201.7,256,355,512,630];
const slots=[0,1,19,22,23];
let matched=0,portable=0;
for(let i=0;i<48000;i++){
  const n=pick(112),alphabet=alphabets[pick(alphabets.length)]!;
  let text='';
  for(let j=0;j<n;j++)text+=alphabet[pick(alphabet.length)];
  const width=widths[pick(widths.length)]!,indent=[0,0,0,0,0,1,7.5,13,45][pick(9)]!;
  const maxLines=1+pick(4),slot=slots[pick(slots.length)]!;
  const result=tryAtlasLines(text,width,slot,maxLines,indent);
  if(!result){portable++;continue;}
  const expected=measuredLines(text,width,s=>ui.measureText(s,slot),maxLines,indent);
  if(JSON.stringify(result)!==JSON.stringify(expected)){
    throw Error(JSON.stringify({text,width,slot,maxLines,indent,result,expected}));
  }
  matched++;
}
if(matched<32000)throw Error('missing atlas support or insufficient differential coverage');
__benchPrint(JSON.stringify({matched,portable}));

const articles=Array.from({length:24},(_,i)=>({
  id:String(i),title:'阅读笔记 '+i+' · 阅读内容，日常出行记录。 '+(i*11112),
  excerpt:'第'+i+'项。早晨沿河散步，站在桥边，可以看到远处的街灯。WatchRSS 用中文和 English 排版，今天是第 12 天。',
  read:!!(i%2),content:'',
}));
const slotFor=(size:number)=>size===14?1:19;
const median=(times:number[])=>times.sort((a,b)=>a-b)[Math.floor(times.length/2)];
let reference='';
for(const native of [false,true]){
  const elapsed:number[]=[],widthCalls:number[]=[];
  for(let round=0;round<15;round++){
    let probes=0;
    const measure=(size:number)=>(s:string)=>{probes++;return ui.measureText(s,slotFor(size));};
    const list=createFeedCardLayouts(measure,native?slotFor:undefined);
    const start=__benchNow(),indent=list.unreadIndent();
    const result=articles.map(article=>list.get(article,197,1,indent));
    elapsed.push(__benchNow()-start);
    widthCalls.push(probes);
    const serialized=JSON.stringify(result);
    if(reference && reference!==serialized)throw Error('card geometry mismatch');
    reference=serialized;
  }
  __benchPrint(JSON.stringify({native,ms:median(elapsed),directWidthCalls:median(widthCalls)}));
}
Object.assign(globalThis,{__entryHasBody:true,__benchPump:()=>false,__benchDone:true});
