/** Bundle for podjs-runtime's reader-entry example with WatchRSS main.pak. */
import {commentRuns,layoutCommentRuns,type CommentRun} from '../../src/ui/bili/comment-layout';
declare const ui:{measureText(text:string,slot:number):number};
declare function __benchPrint(text:string):void;
declare function __benchNow():number;
let seed=0x6e9f03;
function pick(limit:number){seed=(Math.imul(1664525,seed)+1013904223)>>>0;return (seed>>>7)%limit;}
const alphabets=[
 '哔哩哔哩中文排版，。()abc0123AV ffi🙂 é 路线🧑‍🚀',
 '한글日本語のテスト 🙂‍↔️ [笑]@小鱼:👇 ',
 'abc\r\n👋🏽AVa    🐱!?…', '123  ¡‼  A.;#甲乙丙丁　',
].map(s=>Array.from(s));
function generate(i:number){
 const alphabet=alphabets[i%alphabets.length]!,n=1+pick(112);
 let message='';
 for(let j=0;j<n;j++)message+=alphabet[pick(alphabet.length)];
 if(i%5===0)message='@听众[笑]'+message+'[笑]回复';
 const runs:CommentRun[]=commentRuns({message,emote:{'[笑]':{text:'笑'}}});
 if(i%3===0)runs.unshift({text:'前缀',color:'#ff6026'});
 if(i%7===0)runs.push({text:'接续形状 AV'});
 return {runs,width:1+pick(240)+pick(16)/16};
}
type Run=(text:string,slot:number,width:number,left:number)=>unknown;
const host=(globalThis as typeof globalThis&{pod:{measureAtlasRun:Run}}).pod;
const original=host.measureAtlasRun;
if(typeof original!=='function')throw Error('missing inline provider');
let calls=0,accepted=0;
host.measureAtlasRun=(...args:Parameters<Run>)=>{calls++;const result=original(...args);if(result)accepted++;return result;};
let direct=0;
const measure=(text:string)=>{direct++;return ui.measureText(text,22);};
const sample=Array.from({length:20},(_,i)=>generate(i*4));
for(let i=0;i<12000;i++){
 const {runs,width}=generate(i);
 const reference=layoutCommentRuns(runs,width,measure);
 const actual=layoutCommentRuns(runs,width,measure,21,20,22);
 if(JSON.stringify(actual)!==JSON.stringify(reference))throw Error('comment difference '+JSON.stringify({i,width,runs,reference,actual}));
}
if(accepted<5000)throw Error('insufficient native coverage '+accepted);
__benchPrint(JSON.stringify({matched:12000,calls,accepted}));
host.measureAtlasRun=original;
for(const native of [false,true]){
 const elapsed:number[]=[];
 for(let i=0;i<7;i++){
  direct=0;
  const start=__benchNow();
  for(const {runs,width} of sample)layoutCommentRuns(runs,width,measure,21,20,native?22:undefined);
  elapsed.push(__benchNow()-start);
 }
 __benchPrint(JSON.stringify({native,ms:elapsed.sort((a,b)=>a-b)[3],direct}));
}
Object.assign(globalThis,{__entryHasBody:true,__benchPump:()=>false,__benchDone:true});
