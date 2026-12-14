import type {DouyinItem,DouyinVideoVariant} from './types.ts';
import {memoryPressureLevel,processMemoryBudgetBytes} from '@podjs/framework/memory';

export const DOUYIN_TARGET_RESOLUTION=480;
export const DOUYIN_MAX_SHORT_EDGE=720;
export const DOUYIN_RESOLUTION_LIMIT='resolution_limit';

export function douyinPlaybackAudio(item:Pick<DouyinItem,'playUrl'|'variants'>,url=item.playUrl):string|undefined {
  const variant=item.variants?.find(v=>v.playUrl===url||v.playUrls?.includes(url));
  return variant?.format==='dash'?variant.audioUrl:undefined;
}
export function labeledResolution(v:DouyinVideoVariant):number|undefined {
  if(v.definition==null&&v.quality==null&&v.gearName==null)return;
  const label=[v.definition,v.quality,v.gearName].filter(x=>x!=null).join(' ').toLowerCase();
  const matches=Array.from(label.matchAll(/(?<![a-z0-9])(\d{3,4})p(?!\d)|(?<!\d)(2160|1440|1080|720|540|480|360|240|144)(?!\d)/g),match=>Number(match[1]??match[2]));
  if(matches.length)return Math.max(...matches);
}

function shortEdge(v:DouyinVideoVariant):number|undefined {
  const width=v.width>0&&Number.isFinite(v.width)?v.width:undefined;
  if(v.height>0&&Number.isFinite(v.height))return width===undefined?v.height:Math.min(width,v.height);
  return width;
}

export function normalizedDouyinResolution(v:DouyinVideoVariant):number|undefined {
  const label=labeledResolution(v);
  if(label!==undefined)return label;
  const short=shortEdge(v);
  if(short===undefined)return;
  for(const base of [360,480,540,720,1080,1440,2160])if(short>=base&&short<=base*16/15)return base;
  return short;
}

function resolutionRank(r:number|undefined):number {
  if(r===undefined)return Infinity;
  if(r===480)return 0;
  if(r===360)return 1;
  if(r===540)return 2;
  if(r===720)return 3;
  if(r<360)return 1000-r;
  // Nonstandard in-cap dimensions follow the named renditions.
  return 4+Math.abs(r-DOUYIN_TARGET_RESOLUTION)/DOUYIN_MAX_SHORT_EDGE;
}

export function prefersLowMemoryDouyinRendition():boolean {
  return processMemoryBudgetBytes()>0&&memoryPressureLevel()>=2;
}

function hasSource(v:DouyinVideoVariant){
  return typeof v?.playUrl==='string'&&!!v.playUrl.trim()&&(v.format!=='dash'||!!v.audioUrl);
}
export function selectPreferredDouyinVariant(variants:readonly DouyinVideoVariant[]):DouyinVideoVariant|undefined {
  // Software HEVC is a fallback only when there is no playable AVC source.
  const avc=variants.some(v=>v?.codec==='h264'&&hasSource(v));
  const low=prefersLowMemoryDouyinRendition();
  let best:DouyinVideoVariant|undefined,bestSmall=false,bestRank=Infinity,bestRate=Infinity;
  for(const v of variants){
    if(!hasSource(v))continue;
    if(v.codec==='h265'&&(!douyinCodecRuntimePolicy.canDecodeHevc(v)||avc&&!douyinCodecRuntimePolicy.hasHardwareHevc(v)))continue;
    const resolution=normalizedDouyinResolution(v);
    const small=low&&resolution!==undefined&&resolution<=360&&(shortEdge(v)??0)<=360;
    if(bestSmall&&!small)continue;
    const rank=resolutionRank(resolution),rate=v.bitrate>0?v.bitrate:Infinity;
    // Preserve stable input order for exact ties and unknown dimensions.
    if(!best||small&&!bestSmall||(rank-bestRank||rate-bestRate||Number(best.codec==='h264')-Number(v.codec==='h264'))<0){
      best=v;bestSmall=small;bestRank=rank;bestRate=rate;
    }
  }
  return best;
}

export function selectPreferredDouyinUrl(variants:readonly DouyinVideoVariant[],fallback?:string|null):string|undefined {
  return selectPreferredDouyinVariant(variants)?.playUrl||(!variants.length?fallback?.trim()||undefined:undefined);
}

/** Also reapplied at persisted/history/saved and queue boundaries: old snapshots used play_addr. */
export function applyPreferredDouyinPlayback<T extends DouyinItem>(item:T):T {
  if(!item||typeof item.playUrl!=='string')return item;
  const variants=Array.isArray(item.variants)?item.variants:[];
  const url=selectPreferredDouyinUrl(variants,item.playUrl)??'';
  return url===item.playUrl?item:{...item,playUrl:url};
}
/** Session-scoped sticky policy. HEVC requires explicit device size confirmation. */
export class DouyinCodecRuntimePolicy {
  private attempts=0;private failures=0;private forced=false;
  private version=0;
  get selectionVersion(){return this.version;}
  private readonly confirmed=new Map<string,boolean>();
  confirmHevcSize(v:Pick<DouyinVideoVariant,'width'|'height'>,supported:boolean,hardwareAccelerated=false){
    const key=`${v.width}x${v.height}`;
    const previous=this.confirmed.get(key);
    if(supported&&v.width>0&&v.height>0)this.confirmed.set(key,hardwareAccelerated);
    else this.confirmed.delete(key);
    if(previous!==this.confirmed.get(key))this.version++;
  }
  hasHardwareHevc(v:Pick<DouyinVideoVariant,'width'|'height'>){return this.confirmed.get(`${v.width}x${v.height}`)===true;}
  canDecodeHevc(v:Pick<DouyinVideoVariant,'width'|'height'>){return !this.forced&&this.confirmed.has(`${v.width}x${v.height}`);}

  shouldPreferH264InAutoMode(){return this.forced;}
  recordAutoHevcAttempt(){this.attempts++;return this.update();}
  recordAutoHevcFailure(){this.failures=Math.min(this.failures+1,Math.max(this.attempts,1));return this.update();}
  snapshot(){return {autoHevcAttempts:this.attempts,autoHevcFailures:this.failures,autoForceH264:this.forced};}
  private update(){const previous=this.forced;this.forced=this.forced||this.attempts>=2&&this.failures*2>this.attempts;if(previous!==this.forced)this.version++;return previous!==this.forced;}
}
export const douyinCodecRuntimePolicy=new DouyinCodecRuntimePolicy();
