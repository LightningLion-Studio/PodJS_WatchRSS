import {createEffect,createSignal,createMemo,onCleanup,For,Show} from "solid-js";
import {Text,View,Image} from "@pocketjs/framework/components";
import {getOps} from "@pocketjs/framework/host";
import {watchUiLines} from "./text-layout.ts";
import type {UsageSnapshot} from "../llm/usage.ts";
import {ScrollEntries,type ScrollEntry} from "./ScrollEntries.tsx";
import type {Scroller} from "@pocketjs/framework/kinetics";
import {UsageTrend,UsageBars,UsageDonut,USAGE_COLORS} from "./UsageCharts.tsx";
import {cardSlices} from "./round-rows.tsx";
import {headerAlignment} from "./responsive-layout.ts";
interface Props {width:number;height:number;active:()=>boolean;load:()=>Promise<UsageSnapshot>;clear:()=>Promise<void>;subscribe?:(listener:()=>void)=>()=>void;onBack:()=>void;onError:(message:string)=>void;ref?:(value:{scroller:Scroller;onRootBack:()=>boolean})=>void}
const providerLabel = (provider: string) => provider === "WatchRSS" ? "腕上RSS" : provider;
export function LlmUsageScreen(props:Props){
 const [data,setData]=createSignal<UsageSnapshot>(),[confirm,setConfirm]=createSignal(false),[busy,setBusy]=createSignal(false),[revision,setRevision]=createSignal(0);let alive=true,sequence=0;
 if(props.subscribe)onCleanup(props.subscribe(()=>setRevision(value=>value+1)));
 onCleanup(()=>{alive=false;sequence++;});const reload=async()=>{const request=++sequence;try{const value=await props.load();if(alive&&request===sequence)setData(value);}catch(e){if(alive&&request===sequence)props.onError(String(e));}};
 createEffect(()=>{revision();if(props.active())void reload();});
 const width=props.width-36,wrap=(s:string,font=0)=>watchUiLines(s,{width:width-24,measure:t=>getOps().measureText(t,font)}).join("\n");
 const chip=(title:string,detail:string,provider=false):ScrollEntry=>{const t=wrap(title,provider?1:0),d=wrap(detail);return {height:16+t.split("\n").length*(provider?17:14)+d.split("\n").length*14,render:()=> <View class="absolute inset-0 rounded-[12]" style={{bgColor:provider?"#191b1d":"#121415"}}><Text class={provider?"absolute left-[12] right-[12] top-[8] text-sm leading-[17] text-[#f5f5f5]":"absolute left-[12] right-[12] top-[8] text-xs leading-[14] text-[#f5f5f5]"}>{t}</Text><Text class="absolute left-[12] right-[12] text-xs leading-[14] text-[#b6b6b6]" style={{insetT:8+t.split("\n").length*(provider?17:14),opacity:provider?1:.8}}>{d}</Text></View>};};
 const action=(label:string,icon:string,press:()=>void):ScrollEntry=>({height:48,render:()=> <View onPress={press} focusable class="absolute left-[0] right-[0] top-[5.5] h-[37] rounded-[12] bg-[#4f378b]"><Image src={icon} class="absolute left-[12] top-[10] w-[16] h-[16]"/><Text class="absolute left-[34] top-[10] text-sm leading-[17] text-[#eaddff]">{label}</Text></View>});
 const date=(time:number)=>{const d=new Date(time);return `${String(d.getMonth()+1).padStart(2,"0")}/${String(d.getDate()).padStart(2,"0")}`;};
 const align=headerAlignment();
 const entries=createMemo<ScrollEntry[]>(()=>{const d=data(),s=d?.statistics??{calls:0,prompt:0,completion:0,total:0};return [
 {height:24.5,render:()=> <Text class={align.round ? "absolute left-[0] right-[0] top-[0] text-[21px] leading-[26] text-center text-[#f5f5f5]" : "absolute left-[0] right-[0] top-[0] text-[21px] leading-[26] text-left text-[#f5f5f5]"}>Token 消耗</Text>},
 {height:81.5,render:()=> <View class="absolute inset-0 rounded-[12] bg-[#23272a]"><Text class="absolute left-[12] right-[12] top-[8] text-sm leading-[17] text-center text-[#f5f5f5]">{`累计调用 ${s.calls} 次`}</Text><Text class="absolute left-[12] right-[12] top-[28.5] text-[23px] leading-[28] text-center text-[#ff6026]">{`${s.total} tokens`}</Text><Text class="absolute left-[12] right-[12] top-[59.5] text-xs leading-[14] text-center text-[#b6b6b6]">{`输入 ${s.prompt} · 输出 ${s.completion}`}</Text></View>},
 ...(d&&d.daily.length>1?[
 {height:102.5,render:()=> <View class="absolute inset-0 rounded-[12] bg-[#23272a]"><Text class="absolute left-[12] top-[8] text-sm leading-[17] text-[#f5f5f5]">近7天趋势</Text><View class="absolute left-[12] top-[30.5]"><UsageTrend daily={d.daily} width={width-24}/><Text class="absolute left-[8] top-[52] text-[8px] leading-[10] text-[#b6b6b6]">{date(d.daily[0].dayTimestamp)}</Text><Text class="absolute right-[8] top-[52] text-[8px] leading-[10] text-[#b6b6b6]">{date(d.daily.at(-1)!.dayTimestamp)}</Text></View></View>},
 {height:116.5,bounds:{x:12,y:8,width:width-24,height:100.5},render:()=> <View class="absolute inset-0 rounded-[12] bg-[#23272a]"><Text class="absolute left-[12] top-[8] text-sm leading-[17] text-[#f5f5f5]">输入 vs 输出</Text><View class="absolute left-[12] top-[30.5]"><UsageBars daily={d.daily} width={width-24}/></View><View class="absolute left-[12] top-[98.5] w-[6] h-[6] rounded-full bg-[#ff6026]"/><Text class="absolute left-[20] top-[94.5] text-xs leading-[14] text-[#b6b6b6]">输入</Text><View class="absolute left-[52] top-[98.5] w-[6] h-[6] rounded-full bg-[#333333]"/><Text class="absolute left-[60] top-[94.5] text-xs leading-[14] text-[#b6b6b6]">输出</Text></View>}
 ]:[]),
 // Title + donut and the legend are two slices of one card so each fits the round screen.
 ...(d?.providers.length?cardSlices([
  {height:104.5,bounds:{x:12,y:8,width:width-24,height:90.5},render:()=> <><Text class="absolute left-[12] top-[8] text-sm leading-[17] text-[#f5f5f5]">供应商分布</Text><View class="absolute top-[34.5]" style={{insetL:(width-64)/2}}><UsageDonut providers={d.providers}/></View></>},
  {height:8+Math.min(5,d.providers.length)*16,bounds:{x:12,y:2,width:width-24,height:Math.min(5,d.providers.length)*16-2},render:()=> <For each={d.providers.slice(0,5)}>{(p,i)=><View class="absolute left-[12] right-[12] h-[14]" style={{insetT:2+i()*16}}><View class="absolute left-[0] top-[4] w-[6] h-[6] rounded-full" style={{bgColor:USAGE_COLORS[i()%6]}}/><Text class="absolute left-[10] top-[0] text-xs leading-[14] text-[#b6b6b6]">{`${providerLabel(p.provider)} · ${p.total}`}</Text></View>}</For>},
 ],8,"#23272a"):[]),
 {height:4,render:()=> <View/>},action("清空记录","../assets/icons/usage-delete.svg",()=>setConfirm(true)),action("返回","../assets/icons/refresh.svg",props.onBack),{height:4,render:()=> <View/>},
 ...(d?.recent.length?d.recent.map(r=>chip(`${providerLabel(r.provider)} · ${r.model}`,`${r.prompt} / ${r.completion}${r.reasoning===undefined?"":` · 思考 ${r.reasoning}`} = ${r.total}`)):[{height:14,render:()=> <Text class="text-xs leading-[14] text-center text-[#b6b6b6]">{data()?"暂无记录":"加载中"}</Text>}])
 ];});
 const clear=async()=>{if(busy())return;setBusy(true);try{await props.clear();if(alive){setConfirm(false);await reload();}}catch(e){if(alive)props.onError(String(e));}finally{if(alive)setBusy(false);}};
 const dialogWidth = () => align.round ? props.width : Math.min(props.width - 24, 300);
 return <><ScrollEntries height={props.height} entries={entries()} gap={8} inputActive={()=>!confirm()} ref={v=>props.ref?.({...v,onRootBack:()=>{if(!confirm())return false;if(!busy())setConfirm(false);return true;}})}/><Show when={confirm()}><View class="absolute inset-0 bg-[#000000] items-center justify-center"><View class="absolute inset-0" focusable accessibilityRole="button" accessibilityLabel="取消" onPress={()=>{if(!busy())setConfirm(false);}}/><View class="relative rounded-[28] bg-[#2b2930]" style={{width:dialogWidth(),height:182}}><Text class="absolute left-[24] right-[24] top-[24] text-2xl leading-[29] text-[#f5f5f5]">清空所有记录？</Text><Text class="absolute left-[24] right-[24] top-[68] text-sm leading-[17] text-[#b6b6b6]">此操作不可恢复。</Text><View onPress={()=>{if(!busy())setConfirm(false);}} focusable class="absolute right-[88] bottom-[24] w-[64] h-[48] items-center justify-center active:scale-96"><Text class="text-sm text-[#ff6026]">取消</Text></View><View onPress={()=>void clear()} focusable class="absolute right-[22] bottom-[24] w-[64] h-[48] items-center justify-center active:scale-96"><Text class="text-sm text-[#ff6026]">{busy()?"清理中":"清空"}</Text></View></View></View></Show></>;
}
