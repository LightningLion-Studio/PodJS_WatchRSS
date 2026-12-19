export interface PanelRect {x:number;y:number;width:number;height:number}
export interface FailureActions {retry:PanelRect;scan?:PanelRect;refresh?:PanelRect;height:number}

const BUTTON=32,GAP=8,INSET=8;

/** Buttons of the playback failure panel, in panel coordinates below the message.
 * The first row is split evenly so it never exceeds the panel's inner width. */
export function failureActions(panelWidth:number,textHeight:number,options:{scan:boolean;refresh:boolean}):FailureActions{
  const top=textHeight+14,inner=panelWidth-2*INSET;
  const width=options.scan?Math.min(86,(inner-GAP)/2):72;
  const x=(panelWidth-(options.scan?width*2+GAP:width))/2;
  const retry={x,y:top,width,height:BUTTON};
  const scan=options.scan?{x:x+width+GAP,y:top,width,height:BUTTON}:undefined;
  if(!options.refresh)return {retry,scan,height:top+BUTTON};
  const refreshWidth=Math.min(130,inner);
  const refresh={x:(panelWidth-refreshWidth)/2,y:top+BUTTON+GAP,width:refreshWidth,height:BUTTON};
  return {retry,scan,refresh,height:refresh.y+BUTTON};
}
