import {watchTitleMeasurements} from './measured-text.ts';
export interface TitleMeasureOperation {result:Promise<{widthPx:number;sampleWidthsPx?:readonly number[]}>;cancel():void}

function samplesForFirstProbe(candidates:ReadonlySet<string>,text:string):string[]|undefined{
 const samples:string[]=[];
 let units=0;
 for(const sample of candidates){
  if(sample===text)continue;
  if(samples.length===32||units+sample.length>4096)break;
  units+=sample.length;samples.push(sample);
 }
 return samples.length?samples:undefined;
}
function validWidth(width:number){return Number.isFinite(width)&&width>=0;}
function validSamples(widths:readonly number[]|undefined,count:number):widths is readonly number[]{
 if(!Array.isArray(widths)||widths.length!==count)return false;
 for(const width of widths)if(!validWidth(width))return false;
 return true;
}

/** Fallback probes predict useful strings only. The native planner always
 * consumes exact, independently shaped widths, including on a prediction miss. */
export function requestWatchTitleLines(title:string,width:number,pixelScale:number,measure:(text:string,samples?:readonly string[])=>TitleMeasureOperation,update:(lines:string[])=>void,onError:(error:unknown)=>void,candidates?:ReadonlySet<string>){
 let cancelled=false,current:TitleMeasureOperation|undefined;
 const done=(async()=>{
  try{
   const plan=watchTitleMeasurements(title,width),cache=new Map<string,number>();let step=plan.next();
   while(!step.done){
    if(cancelled)return;
    const text=step.value;
    let value=cache.get(text);
    if(value===undefined){
     let samples=candidates&&!cache.size?samplesForFirstProbe(candidates,text):undefined;
     let result:Awaited<TitleMeasureOperation['result']>;
     try{
      current=measure(text,samples);
      result=await current.result;
     }catch(error){
      if(cancelled)return;
      // Retry only a schema or capability rejection from an older host.
      // A real measurement failure must still reach the title fallback.
      const code=(error as {code?:unknown}|null)?.code;
      if(!samples||(code!=='invalid_argument'&&code!=='unsupported'))throw error;
      samples=undefined;
      current=measure(text);
      result=await current.result;
     }
     if(cancelled)return;
     current=undefined;
     if(!validWidth(result.widthPx))throw Error('Invalid font measurement');
     value=result.widthPx/pixelScale;cache.set(text,value);
     const widths=result.sampleWidthsPx;
     if(samples&&validSamples(widths,samples.length)){
      for(let i=0;i<samples.length;i++)cache.set(samples[i]!,widths[i]!/pixelScale);
     }
    }
    step=plan.next(value);
   }
   if(!cancelled)update(step.value);
  }catch(error){if(!cancelled)onError(error);}
 })();
 return {done,cancel(){cancelled=true;current?.cancel();}};
}
