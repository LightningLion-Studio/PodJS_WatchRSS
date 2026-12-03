import type {SyncSessionStatus,TransferByteProgress,SessionTransferEvent} from './session.ts';
export interface LibraryProgress {phase:SyncSessionStatus['phase'];message:string;bytes:number;receivedArticles:number;sentArticles:number;totalArticles:number;elapsedMs:number;action?:string;stage?:string;items?:number;sessionId?:number;operationId?:string}
const observers=new Set<(value:Readonly<LibraryProgress>)=>void>();
let active=false,started=0,current:LibraryProgress={phase:'request',message:'等待手机同步',bytes:0,receivedArticles:0,sentArticles:0,totalArticles:0,elapsedMs:0};
export function syncFailureReason(error:unknown):string {
 const message=error instanceof Error?error.message:String(error);
 if(/permission|权限/i.test(message))return '缺少连接权限，请允许后重试';
 if(/hash|checksum|正文|chunk|分块|manifest|checkpoint|acknowledgement/i.test(message))return '同步数据校验失败，请重试';
 if(/timed out|timeout|超时/i.test(message))return '连接超时，已确认的文章会保留';
 if(/cancel/i.test(message))return '同步已取消，已确认的文章会保留';
 return '连接中断，已确认的文章会保留；请在手机重试';
}
export function libraryProgressSnapshot(){return Object.freeze({...current});}
export function subscribeLibraryProgress(observer:(value:Readonly<LibraryProgress>)=>void){observers.add(observer);observer(libraryProgressSnapshot());return ()=>{observers.delete(observer);};}
function publish(){current.elapsedMs=Math.max(0,Date.now()-started);const snapshot=libraryProgressSnapshot();for(const observer of observers)try{observer(snapshot);}catch{}}
export function updateLibraryProgress(status:SyncSessionStatus){
 if(status.phase==='request')return;
 if(current.sessionId!==undefined){active=false;current={phase:'request',message:'',bytes:0,receivedArticles:0,sentArticles:0,totalArticles:0,elapsedMs:0};}
 if(status.phase==='cursor'||status.phase==='manifest')active=true;
 if(!active)return;
 if(status.phase==='complete'&&status.applied===false){current={...current,phase:'error',message:'手机未确认应用结果，已接收文章保留；请重新同步'};active=false;publish();return;}
 if(status.phase==='cursor'||status.phase==='manifest'&&(current.phase==='complete'||current.phase==='handoff'||current.phase==='error'||current.phase==='request')){started=Date.now();current={phase:status.phase,message:'',bytes:0,receivedArticles:0,sentArticles:0,totalArticles:0,elapsedMs:0};}
 current={...current,...status,message:status.phase==='error'?syncFailureReason(status.message):status.message??''};if(status.phase==='complete'||status.phase==='handoff'||status.phase==='error')active=false;publish();
}
export function updateLibraryBytes(progress:TransferByteProgress){if(!active||current.sessionId!==undefined)return;current.bytes+=progress.bytes;publish();}
let pendingBinaryRoutes=0;
const receivedBinaryRoutes=new Set<string>();
export function watchOperationWait(sleep:(ms:number)=>{result:Promise<void>;cancel():void},timeoutMs=120000){
 let timer:ReturnType<typeof sleep>|undefined,waitingFor:string|undefined,preparing=false;
 const unsubscribe=subscribeLibraryProgress(progress=>{
  const preparingB2=progress.action==='syncLibraryBinary'&&progress.stage==='switch';
  const probeAck=progress.phase==='ack'&&progress.operationId===waitingFor&&!preparing;
  const waiting=progress.operationId&&(preparingB2||progress.stage==='probe'||progress.phase==='handoff'||probeAck)?progress.operationId:undefined;
  if(waiting===waitingFor&&preparing===preparingB2)return;
  waitingFor=waiting;preparing=preparingB2;timer?.cancel();timer=undefined;
  if(!waiting)return;
  const deadline=sleep(preparing?Math.max(timeoutMs,180000):timeoutMs);timer=deadline;
  void deadline.result.then(()=>{
   if(timer===deadline&&current.operationId===waiting)transferReconnecting('手机已断开，已确认进度保留',false);
  },()=>{});
 });
 return ()=>{unsubscribe();timer?.cancel();};
}
let disconnects:number[]=[];
const endedOperations=new Set<string>();
function rememberEnded(id:string){
 endedOperations.add(id);
 if(endedOperations.size>128)endedOperations.delete(endedOperations.values().next().value!);
}
let previousBytes=0,previousItems=0;
export function updateTransferProgress(event:SessionTransferEvent){
 if(!event.operationId||endedOperations.has(event.operationId))return;
 if(current.sessionId!==undefined&&event.sessionId<current.sessionId)return;
 if(event.operationId!==current.operationId){active=false;pendingBinaryRoutes=0;disconnects=[];receivedBinaryRoutes.clear();}
 else if(!active)return;
 const completedBinaryRoute=event.action==='syncLibraryBinary'&&event.phase==='routeReceived'&&!!event.receiptId;
 if(completedBinaryRoute){
  if(receivedBinaryRoutes.has(event.receiptId!))return;
  receivedBinaryRoutes.add(event.receiptId!);
 }
 if(current.sessionId!==event.sessionId){
  if(!active){started=Date.now();previousBytes=0;previousItems=0;}
  else{previousBytes=current.bytes;previousItems=current.items??0;}
 }
 if(event.phase.startsWith('handoff:'))pendingBinaryRoutes=Math.max(0,Number(event.phase.slice(8))-receivedBinaryRoutes.size);
 if(completedBinaryRoute)pendingBinaryRoutes=Math.max(0,pendingBinaryRoutes-1);
 const terminal=!!event.terminal&&(!completedBinaryRoute||pendingBinaryRoutes===0);
 active=!terminal;
 if(terminal)rememberEnded(event.operationId);
 current={...current,operationId:event.operationId,sessionId:event.sessionId,action:event.action,stage:event.phase,
  phase:terminal?(['cancelled','failed'].includes(event.phase)?'error':'complete'):(event.phase.startsWith('handoff')||completedBinaryRoute||event.phase==='durableComplete')?'handoff':event.phase==='ack'?'ack':event.phase==='sending'?'sending':'receiving',
  message:event.phase==='probe'?'等待手机开始同步':event.phase==='cancelled'?'同步已取消':event.phase==='failed'?'手机端同步失败':'',items:previousItems+event.items,bytes:previousBytes+event.bytes};
 publish();
}
export function operationDisconnectLimit(operationId?:string){return !!operationId&&current.operationId===operationId&&disconnects.length>=3;}
export function isPhysicalTransferInterruption(error:unknown){
 return /EOF|Truncated sync stream|socket closed|Connection reset|incomplete_wrb3|^closed$|^reset$/i.test(error instanceof Error?error.message:String(error));
}
export function transferInterrupted(error:unknown,operationId?:string):boolean{
 if(!operationId||current.operationId!==operationId||!active)return false;
 const message=error instanceof Error?error.message:String(error);
 const physical=isPhysicalTransferInterruption(error);
 if(physical){
  const now=globalThis.performance?.now?.()??Date.now();
  disconnects=disconnects.filter(at=>now-at<=10000);disconnects.push(now);
 }
 const retrying=physical&&disconnects.length<3;
 transferReconnecting(physical&&!retrying?'10 秒内同步连接断开 3 次':message,retrying);
 return retrying;
}
export function transferReconnecting(message:string, retrying:boolean){
 if(!active||!current.operationId)return;
 current={...current,phase:retrying?'handoff':'error',stage:retrying?'reconnecting':'failed',message:retrying?'正在重连，已确认进度保留':message};
 if(!retrying){active=false;rememberEnded(current.operationId!);}
 publish();
}
export function libraryProgressText(p:Readonly<LibraryProgress>):string {
 const labels={request:'等待手机同步',cursor:'正在协商同步游标',manifest:'正在比较资料库',receiving:'正在接收并应用文章',sending:'正在发送文章',ack:'正在等待手机确认',handoff:'资料库分段同步',complete:'资料库同步完成',error:'资料库同步失败'};
 if(p.stage==='probe')return '蓝牙已连接';
 if(p.stage==='cancelled')return '同步已取消';
 if(p.stage==='reconnecting')return '正在重连';
 if(p.stage==='failed')return '蓝牙同步失败';
 if(p.action&&p.phase!=='complete'&&p.phase!=='error'&&p.phase!=='handoff'){
  const names:Record<string,string>={syncLibrary:'资料库',syncLibraryBinary:'B2',syncLibraryResume:'资料库续传',syncBooks:'书籍',syncNotes:'备忘录',syncNoteAsset:'备忘录图片',syncReader:'阅读器资源',WRB3:'WRB3'};
  const phases:Record<string,string>={manifest:'比较清单',notePage:'比较清单',packageInfo:'校验版本',missingChunks:'查询缺片',noteStatus:'查询缺片',noteInfo:'准备正文',notePull:'接收正文',notePut:'发送正文',noteApply:'确认备忘录',notesComplete:'确认备忘录',applied:'确认写入',durableComplete:'确认回执',reading:'同步阅读进度',receiving:'传输分片',sending:'发送分片',ack:'等待手机回执'};
  return `${names[p.action]??'蓝牙同步'} · ${phases[p.stage??'']??'同步中'}`;
 }
 return p.action&&p.phase==='complete'?'蓝牙同步完成':labels[p.phase];
}
export function libraryProgressDetail(p:Readonly<LibraryProgress>):string {
 if(p.message)return p.message;
 if(p.action)return `已确认 ${p.items??0} 项 · ${(p.bytes/1024).toFixed(0)} KiB · ${(p.elapsedMs/1000).toFixed(0)} 秒`;
 const count=p.phase==='sending'?`已发送 ${p.sentArticles}/${p.totalArticles} 篇`:`已接收 ${p.receivedArticles} 篇`;
 return `${count} · ${(p.bytes/1024).toFixed(0)} KiB · ${(p.elapsedMs/1000).toFixed(0)} 秒`;
}
