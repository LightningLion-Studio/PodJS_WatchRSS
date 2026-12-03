import {readFileSync} from 'node:fs'
import {readerFixtures} from './reader-100k-fixture'
import {ProgressiveBook,type BookPosition,type PageWorkPhase,type PageWorkProfiler} from '../../src/reader/progressive-book'
import {localPageIndex} from '../../src/reader/book-page-index'
import type {ContentBlock} from '../../src/reader/content'

const mode=process.env.READER_GC??'normal'
const runs=Number(process.env.READER_RUNS??20)
const selected=process.env.READER_SAMPLE
const scheduler=process.env.READER_SCHED==='1'
const queue=()=>Number(readFileSync('/proc/thread-self/schedstat','utf8').split(' ')[1])/1e6
const options={width:233,height:233,round:true,fontSize:14,measure:(s:string)=>Array.from(s).length*10}
const fixtures=selected==='combining'?{combining:[('乙甲'+'\u0301'.repeat(600)+'丙\n').repeat(166)]}:readerFixtures
type Sample={wall:number;cpu:number;queue:number;layout:number;hash:number;measure:number;publish:number;step:number}
const phases=['index-read','index-install','index-write'] as const
const cpu=()=>{const t=process.threadCpuUsage();return (t.user+t.system)/1000}
const round=(value:number)=>+value.toFixed(4)
function distribution(data:number[]){
 data.sort((a,b)=>a-b)
 return Object.fromEntries([.5,.95,.99,1].map(p=>[p===1?'max':'p'+p*100,round(data[Math.ceil(p*data.length)-1]??0)]))
}
for(const [name,chapters] of Object.entries(fixtures)){
 if(selected&&selected!==name)continue
 const samples:Sample[]=[],atomic:number[]=[],forced:number[]=[]
 const outside=Object.fromEntries(phases.map(phase=>[phase,[] as number[]])) as Record<typeof phases[number],number[]>
 for(let i=-1;i<runs;i++){
  const data=new Map<string,unknown>()
  const index=localPageIndex({get:<T>(key:string)=>data.get(key) as T|undefined,set:(key,value)=>{data.set(key,value)},delete:key=>{data.delete(key)}},'fixture','bench-font')
  if(mode==='between'){const start=performance.now();Bun.gc(true);if(i>=0)forced.push(performance.now()-start)}
  const read=async(text:string,fraction:number,withIndex:boolean)=>{
   const blocks:ContentBlock[]=[{type:'text',style:'body',text}]
   const target:BookPosition={progress:{offset:0,updatedAt:0,progress:fraction,textAnchor:{character:Math.round(text.length*fraction),fraction:0}}}
   let book:ProgressiveBook|undefined,wall=0,thread=0,queued=0
   let sample:Sample|undefined
   const profile:PageWorkProfiler=<T>(phase:PageWorkPhase,work:()=>T):T=>{
    const start=performance.now()
    try{return work()}finally{
     const ms=performance.now()-start
     if(phase==='layout'||phase==='hash'||phase==='measure'||phase==='publish'){
      if(sample){
       sample[phase]+=ms
       if(phase==='layout'||phase==='hash')sample.step=Math.max(sample.step,ms)
      }
     }else if(i>=0)outside[phase].push(ms)
    }
   }
   try{await new Promise<void>((resolve,reject)=>{
    let position=target,turned=false
    book=new ProgressiveBook(blocks,{...options,...(name==='combining'?{measure:(s:string)=>s.replace(/\p{M}/gu,'').length*10}:{}),pageIndex:withIndex?index:undefined,profile,slices:{
     beforeSlice(){
      if(mode==='turn'){const start=performance.now();Bun.gc(true);if(i>=0)forced.push(performance.now()-start)}
      queued=scheduler?queue():0
      wall=performance.now();thread=cpu()
      sample={wall:0,cpu:0,queue:0,layout:0,hash:0,measure:0,publish:0,step:0}
     },
     afterSlice(){
      if(!sample)return
      sample.wall=performance.now()-wall;sample.cpu=cpu()-thread
      sample.queue=scheduler?queue()-queued:0
      if(scheduler&&sample.wall>2)console.error('slow-turn '+JSON.stringify(sample))
      if(i>=0){samples.push(sample);atomic.push(sample.step)}
      sample=undefined
     },
    }},()=>{
     const view=book!.viewport(position,text.length,false)
     if(!view)return
     if(turned&&view.pages[view.index-1])resolve()
     else if(!turned){
      position=view.pages[view.index]!.anchor
      book!.focus(position,text.length,-1,false)
      if(fraction){turned=true;book!.requestAdjacent(-1)}else resolve()
     }
    },reject)
    book.focus(position,text.length,-1,false)
   })}finally{book?.close()}
  }
  for(const chapter of chapters)await read(chapter,0,false)
  await read(chapters.at(-1)!,.85,true)
  await read(chapters.at(-1)!,.85,true)
 }
 const tail=[...samples].sort((a,b)=>b.wall-a.wall).slice(0,3)
 console.log(JSON.stringify({name,mode,runs,slices:samples.length,wall:distribution(samples.map(x=>x.wall)),cpu:distribution(samples.map(x=>x.cpu)),
  atomic:distribution(atomic),outside:Object.fromEntries(phases.map(x=>[x,distribution(outside[x])])),
  forcedGc:distribution(forced),tail}))
}
