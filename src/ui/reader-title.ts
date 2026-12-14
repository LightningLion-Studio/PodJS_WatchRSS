import {createLogConsole} from '../logs/app-logger.ts';
const logConsole=createLogConsole('reader-title');
import {readerFontPixels} from "../reader/font-assets.ts";
import {createEffect,createSignal,onCleanup,untrack,type Accessor} from 'solid-js';
import {getOps} from '@pocketjs/framework/host';
import {getDisplayMetrics,hasCapability} from '@podjs/framework/watch';
import {textLayout} from '@podjs/framework/services';
import {watchTitleLines} from '../reader/measured-text.ts';
import {requestWatchTitleLines} from '../reader/platform-title.ts';
import {presetContentFont} from '../reader/content-layout.ts';
import {resolvedReaderStyle,type ReaderPreset} from '../reader/preset.ts';
import type {ReaderFontResolver} from '../reader/font-assets.ts';
export const MAX_READER_TITLE_CHARS=240;
export function clampReaderTitle(title:string,maxChars=MAX_READER_TITLE_CHARS):string{
 if(title.length<=maxChars)return title;
 let end=Math.max(1,maxChars-1);
 const code=title.charCodeAt(end-1);
 if(code>=0xd800&&code<=0xdbff&&end>1)end--;
 return title.slice(0,end).trimEnd()+'…';
}
export type ReaderTitleLayoutState = {settled:boolean;native:boolean};
export function useReaderTitle(title:Accessor<string>,width:Accessor<number>,preset:Accessor<ReaderPreset>,fonts:Accessor<ReaderFontResolver>,profile:"compose"|"preview"="compose",onLayoutState?:(state:ReaderTitleLayoutState)=>void){
 // Keep an in-flight paragraph when native widths confirm the exact same
 // breaks. Readiness is reported independently, even for an unchanged title.
 const [lines,setLines]=createSignal<string[]>([],{
  equals:(a,b)=>a.length===b.length&&a.every((line,i)=>line===b[i]),
 });
 createEffect(()=>{
  const text=clampReaderTitle(title()),w=width(),p=preset(),resolve=fonts(),font=presetContentFont(p,'title'),spec=resolvedReaderStyle(p,'title');
  let current=true,native=false;
  const notify=(state:ReaderTitleLayoutState)=>{if(current)untrack(()=>onLayoutState?.(state));};
  onCleanup(()=>{current=false;});
  notify({settled:false,native:false});
  const supported=hasCapability('text.layout');
  const candidates=supported?new Set<string>():undefined;
  setLines(watchTitleLines(text,w,t=>{
   if(candidates&&candidates.size<33)candidates.add(t);
   return getOps().measureText(t,font.fontSlot)*font.scale;
  }));
  if(!supported){notify({settled:true,native:false});return;}
  const metrics=getDisplayMetrics(),pixelScale=metrics.physicalWidth/metrics.logicalWidth;
  const task=requestWatchTitleLines(text,w,pixelScale,(t,samples)=>textLayout.measure({...resolve(spec),text:t,...(samples?{samples}:{}),fontSizePx:readerFontPixels(spec,pixelScale),fontWeight:spec.fontWeight,italic:spec.italic,letterSpacingEm:spec.letterSpacingEm,textMotion:profile==="preview"?"subpixel":spec.renderMode==="LINEAR_SMOOTH"?"animated":"static"}),value=>{
   if(!current)return;
   native=true;setLines(value);
  },error=>{if(current)logConsole.warn('Reader title font',String(error));},candidates);
  void task.done.then(()=>notify({settled:true,native}),error=>{
   if(!current)return;
   logConsole.warn('Reader title font',String(error));notify({settled:true,native:false});
  });
  onCleanup(()=>{current=false;task.cancel();});
 });
 return lines;
}
