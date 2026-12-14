export type BiliPlaybackCheckpoint = "ready" | "tick" | "pause_or_exit" | "error" | "ended";
export interface BiliPlaybackProgress { aid?: number; bvid?: string; cid: number; positionMs: number; durationMs: number; updatedAt: number }
export interface BiliPlaybackKv { get(key:string):Promise<string|null|undefined>; set(key:string,value:string):Promise<void>; delete(key:string):Promise<void> }
export interface BiliHistoryReporter { reportHistory(input:{aid:number;cid:number;bvid?:string;progressSeconds?:number;platform?:string}):Promise<unknown> }
export interface BiliPlaybackTarget { aid?:number; bvid?:string; cid:number }
export interface BiliPlaybackCheckpointOptions { storage:BiliPlaybackKv; reporter:BiliHistoryReporter; target:BiliPlaybackTarget; storageKey?:string; now?:()=>number; progressSaveStepMs?:number; remoteReportIntervalMs?:number; limit?:number }

const normalizeBvid=(value?:string)=>value?.trim()||undefined;
const same=(record:BiliPlaybackProgress,target:BiliPlaybackTarget)=>record.cid===target.cid&&((target.aid!==undefined&&record.aid===target.aid)||!!(normalizeBvid(target.bvid)&&record.bvid?.toLowerCase()===normalizeBvid(target.bvid)?.toLowerCase())||(target.aid===undefined&&!normalizeBvid(target.bvid)&&record.aid===undefined&&!record.bvid));
function parse(raw:string|null|undefined):BiliPlaybackProgress[]{
 if(!raw)return [];
 try{
  const value=JSON.parse(raw);
  if(!Array.isArray(value))return [];
  const rows:BiliPlaybackProgress[]=[];
  let ordered=true,previous=Infinity;
  for(let i=0;i<value.length;i++){
   const v=value[i];
   if(!v)continue;
   const cid=Number(v.cid);
   if(!(cid>0))continue;
   const aid=Number(v.aid),updatedAt=Math.max(0,Number(v.updatedAt)||0);
   if(updatedAt>previous)ordered=false;
   previous=updatedAt;
   rows.push({aid:aid>0?aid:undefined,bvid:normalizeBvid(v.bvid),cid,
    positionMs:Math.max(0,Number(v.positionMs)||0),durationMs:Math.max(0,Number(v.durationMs)||0),updatedAt});
  }
  // Current writers keep newest-first order. Older imports may need a stable sort.
  return ordered?rows:rows.sort((a,b)=>b.updatedAt-a.updatedAt);
 }catch{return [];}
}

export class BiliPlaybackCheckpointController {
 private key:string;private now:()=>number;private saveStep:number;private reportStep:number;private limit:number;private lastPersisted?:number;private lastReported?:number;private lastTrigger?:BiliPlaybackCheckpoint;private readyReported=false;private completed=false;private chain:Promise<void>=Promise.resolve();
 constructor(private options:BiliPlaybackCheckpointOptions){if(options.target.cid<=0)throw new Error("missing_cid");this.key=options.storageKey??"watchrss.bili.playback-progress.v1";this.now=options.now??Date.now;this.saveStep=options.progressSaveStepMs??5000;this.reportStep=options.remoteReportIntervalMs??120000;this.limit=options.limit??100}
 async restore():Promise<BiliPlaybackProgress|undefined>{const records=parse(await this.options.storage.get(this.key));const found=records.find(r=>same(r,this.options.target));this.lastPersisted=found?.positionMs;return found}
 onProgress(positionMs:number,durationMs:number):Promise<void>{return this.onCheckpoint("tick",positionMs,durationMs)}
 onCheckpoint(trigger:BiliPlaybackCheckpoint,positionMs:number,durationMs:number):Promise<void>{this.chain=this.chain.then(()=>this.process(trigger,positionMs,durationMs));return this.chain}
 private async process(trigger:BiliPlaybackCheckpoint,position:number,duration:number){if(this.completed&&trigger!=="ended")return;const durationMs=Math.max(0,Math.floor(duration)||0),rawPosition=Math.max(0,Math.floor(position)||0),positionMs=durationMs>0?Math.min(rawPosition,durationMs):rawPosition;if(trigger==="tick")await this.persist(positionMs,durationMs,false);else if(trigger==="pause_or_exit"||trigger==="error")await this.persist(positionMs,durationMs,true);else if(trigger==="ended"){this.completed=true;await this.clear()}await this.report(trigger,trigger==="ended"&&durationMs>0?durationMs:positionMs,durationMs)}
 private async persist(positionMs:number,durationMs:number,force:boolean){
  if(positionMs<=0&&durationMs<=0)return;
  if(!force&&this.lastPersisted!==undefined&&Math.abs(positionMs-this.lastPersisted)<this.saveStep)return;
  this.lastPersisted=positionMs;
  const records=parse(await this.options.storage.get(this.key)).filter(r=>!same(r,this.options.target));
  const next={aid:this.options.target.aid,bvid:normalizeBvid(this.options.target.bvid),cid:this.options.target.cid,
   positionMs,durationMs,updatedAt:Math.max(0,this.now())};
  // Usually insert at the front. A clock rollback can leave later entries
  // ahead of this one. The newly saved row wins ties, before applying the cap.
  let at=0;
  while(at<records.length&&records[at]!.updatedAt>next.updatedAt)at++;
  records.splice(at,0,next);
  await this.options.storage.set(this.key,JSON.stringify(records.slice(0,this.limit)));
 }
 private async clear(){this.lastPersisted=0;const records=parse(await this.options.storage.get(this.key)).filter(r=>!same(r,this.options.target)).slice(0,this.limit);if(records.length)await this.options.storage.set(this.key,JSON.stringify(records));else await this.options.storage.delete(this.key)}
 private shouldReport(trigger:BiliPlaybackCheckpoint,positionMs:number){if(this.options.target.aid===undefined)return false;if(trigger==="ready")return !this.readyReported;if(trigger==="tick")return this.lastReported===undefined||positionMs-this.lastReported>=this.reportStep;if(trigger==="ended")return this.lastReported===undefined||positionMs!==this.lastReported||this.lastTrigger!=="ended";return this.lastReported===undefined||positionMs!==this.lastReported}
 private async report(trigger:BiliPlaybackCheckpoint,positionMs:number,durationMs:number){if(!this.shouldReport(trigger,positionMs))return;const aid=this.options.target.aid!;const seconds=trigger==="ended"?(positionMs<=0?0:Math.ceil(positionMs/1000)):Math.floor(positionMs/1000);try{await this.options.reporter.reportHistory({aid,cid:this.options.target.cid,bvid:normalizeBvid(this.options.target.bvid),progressSeconds:seconds});this.lastReported=positionMs;this.lastTrigger=trigger;if(trigger==="ready")this.readyReported=true}catch{/* A remote checkpoint must not discard local resume progress. */}}
}

export function createBiliPlaybackCheckpoint(options:BiliPlaybackCheckpointOptions){return new BiliPlaybackCheckpointController(options)}

/** Read the same normalized, newest-first records used for local resume. */
export async function readBiliPlaybackProgress(storage:Pick<BiliPlaybackKv,"get">):Promise<BiliPlaybackProgress[]>{return parse(await storage.get("watchrss.bili.playback-progress.v1"));}
