import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { after } from '@pocketjs/framework/clock';
import { getOps } from '@pocketjs/framework/host';
import { Text, View } from '@pocketjs/framework/components';
import { marqueeSegments } from './marquee-segments.ts';

const INSET=4,LINE=14,EDGE_PAUSE_S=0.85,STEP_S=0.42;

/** Single-line ticker. It renders only a measured window of the text, so long
 * platform messages remain within their row even if native clipping differs.
 * Text that fits is centred and schedules nothing. */
export function MarqueeText(props:{text:string;width:number;height:number;color:string}) {
  const viewport=()=>Math.max(1,props.width-2*INSET);
  const segments=createMemo(()=>marqueeSegments(props.text,viewport(),value=>getOps().measureText(value,0)));
  const [segment,setSegment]=createSignal(0);
  createEffect(()=>{
    const count=segments().length;setSegment(0);
    if(count<2)return;
    let cancel=()=>{};
    const hold=(index:number)=>{
      const edge=index===0||index===count-1;
      cancel=after(edge?EDGE_PAUSE_S:STEP_S,()=>{const next=index===count-1?0:index+1;setSegment(next);hold(next);});
    };
    hold(0);onCleanup(()=>cancel());
  });
  const top=()=>Math.max(0,(props.height-LINE)/2);
  const current=()=>{const list=segments();return list[Math.min(segment(),list.length-1)];};
  return <View class="absolute left-[0] right-[0] overflow-hidden" style={{height:props.height}}>
    <Text class={current()?"absolute text-xs leading-[14] text-left":"absolute text-xs leading-[14] text-center"} style={{insetL:current()?INSET:0,insetT:top(),width:current()?.width??props.width,height:LINE,textColor:props.color}}>{current()?.text??props.text}</Text>
  </View>;
}
