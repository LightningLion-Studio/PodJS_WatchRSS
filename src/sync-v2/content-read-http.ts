import type {SyncV2Http} from './http';
import {exact,canonical} from './protocol';
import type {SigningPort} from './signing';
import {signedAvailability} from './service-key';

export class WatchContentReadHttp {
 constructor(readonly http:SyncV2Http,readonly crypto:SigningPort,readonly now:()=>number){}
 async availability(expected:{entityKey:string;bodyRevision:string;recipeOid:string;blobOids:string[]},readOnly=false,check?:()=>Promise<void>){
  const http=readOnly?this.http.readOnly(check):this.http,v=await http.json('POST','/availability/check',{scope:http.scope,entityKey:expected.entityKey,bodyRevision:expected.bodyRevision,recipeOid:expected.recipeOid});exact(v,['version','scope','availability','leaseId','expiresAtMillis']);
  const a=v.availability;exact(a,['scope','entityKey','bodyRevision','recipeOid','status','receipt']);
  if(canonical(a.scope)!==canonical(this.http.scope)||a.entityKey!==expected.entityKey||a.bodyRevision!==expected.bodyRevision||a.recipeOid!==expected.recipeOid)throw Error('invalid_schema');
  await check?.();const receipt=await signedAvailability(http.servicePin!,this.crypto,a.receipt,http.scope,expected,this.now(),readOnly);if(receipt.status!==a.status)throw Error('invalid_schema');return a;
 }
}
