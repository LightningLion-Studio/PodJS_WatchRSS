import type {ProjectionSql,Statement} from '@podjs/framework/sql-projection';
import {ContentSha256} from '@podjs/framework/content-sha256';
import {updateSha256Parts} from '@podjs/framework/json-text-segments';
import {sqlExactSetGuards} from '@podjs/framework/sql-program';
import {digest,jsonBytes} from './protocol';
import type {LocalCipher} from './store';
import type {RecordFeed,StatementFeed} from './record-feed';

export const FOLLOW_PAGES_SCHEMA=[
 'CREATE TABLE IF NOT EXISTS syncv2_follow_pages(scope TEXT NOT NULL,token TEXT NOT NULL,kind TEXT NOT NULL,start INTEGER NOT NULL,part INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(scope,token,kind,start,part))',
 'CREATE TABLE IF NOT EXISTS syncv2_follow_slot(scope TEXT PRIMARY KEY,token TEXT NOT NULL,binding TEXT NOT NULL,summary TEXT)',
 'CREATE TRIGGER IF NOT EXISTS wrss_follow_cleanup AFTER UPDATE OF state_version ON syncv2_state WHEN OLD.state_version!=NEW.state_version BEGIN DELETE FROM syncv2_follow_pages WHERE scope=OLD.scope; DELETE FROM syncv2_follow_slot WHERE scope=OLD.scope; END',
];
type Summary={records:number;operations:number;guards:number;inputHash:string;businessHash:string};
type SpoolBuild={
 token:string;binding:string;records:RecordFeed;iterator:AsyncIterator<Statement[]>;
 hash:ContentSha256;group:Statement[];at:number;done:boolean;
 page:Statement[];size:number;operations:number;businessHash?:string;
};
export type FollowSpool={build?:SpoolBuild};
// One encrypted spool per scope and plan binding. Each saved fragment can
// survive a restart. The state CAS retires the spool with the finished plan.
export async function followPages(db:ProjectionSql,cipher:LocalCipher,scope:string,aad:string,stateHash:string,
 build:()=>Promise<{records:RecordFeed;business:StatementFeed}>,shouldYield?:()=>boolean,continuation?:FollowSpool){
 const binding=digest(aad);
 const slot=(await db.query('SELECT token,summary FROM syncv2_follow_slot WHERE scope=? AND binding=?',[scope,binding]))[0];
 let token=String(slot?.token??''),summary:Summary;
 const address=(kind:string,start:number,part:number)=>JSON.stringify([aad,token,kind,start,part]);
 const readPage=async(kind:string,start:number)=>{
  const chunks:string[]=[];let part=0;
  for(;;){
   const rows=await db.query('SELECT part,body FROM syncv2_follow_pages WHERE scope=? AND token=? AND kind=? AND start=? AND part>=? ORDER BY part LIMIT 4',[scope,token,kind,start,part]);
   if(!rows.length)return {text:chunks.join(''),part,complete:false};
   for(const [index,row] of rows.entries()){
    if(Number(row.part)!==part)throw Error('sql_program_incomplete');
    const v=await cipher.open(address(kind,start,part++),String(row.body));
    if(typeof v?.text!=='string'||!v.text.length||typeof v.last!=='boolean')throw Error('sql_program_incomplete');
    chunks.push(v.text);
    if(v.last){
     if(index!==rows.length-1)throw Error('sql_program_incomplete');
     return {text:chunks.join(''),part,complete:true};
    }
   }
  }
 };
 if(slot?.summary){
  if(continuation)continuation.build=undefined;
  summary=await cipher.open(address('summary',0,0),String(slot.summary));
 }
 else{
  if(!slot){
   token=String((await db.query('SELECT hex(randomblob(16)) AS token'))[0]!.token);
   await db.transaction([{sql:'DELETE FROM syncv2_follow_pages WHERE scope=?',params:[scope]},
    {sql:'INSERT OR REPLACE INTO syncv2_follow_slot VALUES(?,?,?,NULL)',params:[scope,token,binding]}]);
  }
  const guard={sql:'INSERT INTO podjs_sql_cas_guard SELECT CASE WHEN EXISTS(SELECT 1 FROM syncv2_follow_slot WHERE scope=? AND token=?) THEN 1 ELSE 0 END',params:[scope,token]};
  const clear={sql:'DELETE FROM podjs_sql_cas_guard'};
  const saved=slot?await db.query('SELECT kind,MAX(start) AS start FROM syncv2_follow_pages WHERE scope=? AND token=? GROUP BY kind',[scope,token]):[];
  const savedThrough=new Map(saved.map(row=>[String(row.kind),Number(row.start)]));
  let pause:Error|undefined;
  const check=(kind:string,offset:number)=>{
   if(shouldYield?.()){
    pause=Object.assign(Error('projection_preparing'),{preparation:{phase:'spool-'+kind,offset}});
    throw pause;
   }
  };
  const write=async(kind:string,start:number,rows:readonly unknown[])=>{
   check(kind,start);
   const raw=JSON.stringify(rows);
   let part=0,at=0;
   if(start<=(savedThrough.get(kind)??-1)){
    const page=await readPage(kind,start);
    if(!raw.startsWith(page.text)||(page.complete?raw.length!==page.text.length:raw.length===page.text.length))throw Error('sql_program_incomplete');
    if(page.complete)return;
    part=page.part;at=page.text.length;
   }
   const statements:Statement[]=[];
   while(at<raw.length){
    check(kind,start);
    let end=Math.min(at+8192,raw.length);
    if(end<raw.length&&raw.charCodeAt(end-1)>=0xd800&&raw.charCodeAt(end-1)<=0xdbff)end--;
    const body=await cipher.seal(address(kind,start,part),{last:end===raw.length,text:raw.slice(at,end)});
    statements.push({sql:'INSERT INTO syncv2_follow_pages VALUES(?,?,?,?,?,?)',params:[scope,token,kind,start,part++,body]});
    at=end;
    if(statements.length===4||at===raw.length)await db.transaction([guard,clear,...statements.splice(0)]);
   }
  };
  let work=continuation?.build;
  if(work?.token!==token||work.binding!==binding){
   if(continuation)continuation.build=undefined;
   const {records,business}=await build();
   work={token,binding,records,iterator:business.run()[Symbol.asyncIterator](),hash:new ContentSha256(),group:[],at:0,done:false,page:[],size:0,operations:0};
   if(continuation)continuation.build=work;
  }
  const active=work;
  const flush=async()=>{
   if(!active.page.length)return;
   await write('ops',active.operations,active.page);
   active.operations+=active.page.length;active.page=[];active.size=0;
  };
  try{
   while(!active.done){
    if(active.at===active.group.length){
     check('ops',active.operations);
     const step=await active.iterator.next();
     if(step.done){active.done=true;break;}
     active.group=step.value;active.at=0;
     continue;
    }
    const op=active.group[active.at]!,serialized=JSON.stringify(op);
    if(active.page.length>=64||active.size+serialized.length>16384)await flush();
    updateSha256Parts(active.hash,[jsonBytes(serialized)]);
    active.size+=serialized.length;active.page.push(op);active.at++;
   }
   await flush();
   const {records,operations}=active,inputHash=records.inputHash,businessHash=active.businessHash??=active.hash.finish();
   if(!inputHash)throw Error('sql_program_incomplete');
   const id=digest(['account-apply-v4',stateHash,inputHash,businessHash]);
   const guards=sqlExactSetGuards('syncv2_apply_keys',{scope,plan_id:id},'entity_key',records.keys);
   for(let i=0;i<guards.length;i+=64)await write('guards',i,guards.slice(i,i+64));
   for(let i=0;i<records.keys.length;i+=32)await write('keys',i,records.keys.slice(i,i+32));
   summary={records:records.keys.length,operations,guards:guards.length,inputHash,businessHash};
   await db.transaction([guard,clear,{sql:'UPDATE syncv2_follow_slot SET summary=? WHERE scope=? AND token=?',params:[await cipher.seal(address('summary',0,0),summary),scope,token]}]);
   if(continuation)continuation.build=undefined;
  }catch(error){
   if(continuation&&error!==pause)continuation.build=undefined;
   throw error;
  }
 }
 const read=async<T>(kind:string,offset:number,limit:number,total:number):Promise<T[]>=>{
  if(offset===total)return [];
  const first=(await db.query('SELECT start FROM syncv2_follow_pages WHERE scope=? AND token=? AND kind=? AND start<=? ORDER BY start DESC LIMIT 1',[scope,token,kind,offset]))[0];
  if(!first)throw Error('sql_program_incomplete');
  const start=Number(first.start),page=await readPage(kind,start);
  if(!page.complete)throw Error('sql_program_incomplete');
  const rows=JSON.parse(page.text).slice(offset-start,offset-start+limit);
  if(!rows.length)throw Error('sql_program_incomplete');
  return rows;
 };
 return {...summary,keys:(at:number,n:number)=>read<string>('keys',at,n,summary.records),
  statements:(at:number)=>read<Statement>('ops',at,64,summary.operations),
  membership:(at:number)=>read<Statement>('guards',at,64,summary.guards)};
}
export type FollowPages=Awaited<ReturnType<typeof followPages>>;
