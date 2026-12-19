import { createSignal } from 'solid-js';
import { onFrame } from '@pocketjs/framework/lifecycle';
import { getOps } from '@pocketjs/framework/host';
import { Text, View } from '@pocketjs/framework/components';

/** Single-line ticker. It renders only a measured window of the text, so long
 * platform messages remain within their row even if native clipping differs. */
export function MarqueeText(props:{text:string;width:number;height:number;color:string}) {
  const measure=(value:string)=>getOps().measureText(value,0);
  const viewport=Math.max(1,props.width-8);
  const characters=Array.from(props.text);
  const segments:{text:string;width:number}[]=[];
  if(measure(props.text)>viewport){
    for(let start=0;start<characters.length;start++){
      let end=start+1;
      while(end<=characters.length&&measure(characters.slice(start,end).join(''))<=viewport)end++;
      const text=characters.slice(start,end-1).join('');
      if(text)segments.push({text,width:measure(text)});
    }
  }
  const [segment,setSegment]=createSignal(0);
  const started=Date.now();let previous=-1;
  onFrame(()=>{
    if(!segments.length)return;
    const elapsed=Date.now()-started,pause=850,stepMs=420,cycle=pause*2+segments.length*stepMs;
    const phase=elapsed%cycle;
    const next=phase<pause?0:phase<pause+segments.length*stepMs?Math.floor((phase-pause)/stepMs):segments.length-1;
    if(next!==previous){previous=next;setSegment(next);}
  });
  const visible=()=>segments.length?segments[segment()]!.text:props.text;
  const visibleWidth=()=>segments.length?segments[segment()]!.width:viewport;
  return <View class="absolute left-[0] right-[0] overflow-hidden" style={{height:props.height}}>
    <Text class={segments.length?"absolute left-[0] top-[0] text-xs leading-[14] text-left":"absolute left-[0] top-[0] text-xs leading-[14] text-center"} style={{width:visibleWidth(),height:props.height,textColor:props.color}}>{visible()}</Text>
  </View>;
}
