import {watchAppVersion} from '../core/app-version';
import {clearWatchBlockCache,watchBlockCacheRoot} from '../sync-v3/cache-cleanup';
import {cloudAccountIdentity} from '../cloud/identity';
import {clearCloudSqlState} from '../cloud/state-sql';
import {refreshWatchAccount} from './token';
import {createCloudTransport} from '../cloud/transport';
import {WatchCloudClient} from '../cloud/client';
import type {HttpTransport} from '../cloud/types';
import {bytesToBase64,base64ToBytes} from '@podjs/framework/bytes';
import {utf8Encode} from '../cloud/types';
import type {CloudHostRequest} from '../cloud/host-ports';
import type {WatchAccountState} from './types';
/** Works during logout in release too; it never enables the cloud runtime. */
export async function clearAccountCloud(host:CloudHostRequest,account:Pick<WatchAccountState,'userId'|'backendBaseUrl'>){
 const base=account.backendBaseUrl.replace(/\/+$/,''),scope=JSON.stringify([base,account.userId]);
 const hash=async(value:string)=>Array.from(base64ToBytes((await host<{digestBase64:string}>('crypto.hash',{dataBase64:bytesToBase64(utf8Encode(value))})).digestBase64),v=>v.toString(16).padStart(2,'0')).join('');
 const scoped=await hash(scope),legacy=await hash(account.userId);
 await clearCloudSqlState(host,[`watchrss.cloud.epoch.${scope}`,`watchrss.cloud.content-generation.${scope}`,`watchrss.cloud.state.${scope.slice(0,-1)},`,`watchrss.cloud.state.${JSON.stringify([account.userId]).slice(0,-1)},`]);
 await host('secure.update',{values:{},removePrefixes:[`watchrss.cloud.epoch.${scope}`,`watchrss.cloud.content-generation.${scope}`,`watchrss.cloud.keys.${scoped}.`,`watchrss.cloud.keys.${legacy}`,`watchrss.cloud.state.${scope.slice(0,-1)},`,`watchrss.cloud.state.${JSON.stringify([account.userId]).slice(0,-1)},`]});
 const clear=async(path:string)=>{const {entries}=await host<{entries:{path:string;directory:boolean}[]}>('file.list',{path});for(const e of entries){if(!e.path.startsWith(path+'/'))throw Error('invalid_cleanup_path');if(e.directory)await clear(e.path);else await host('file.delete',{path:e.path});}};
 await clear(`watch-cloud-cache/${scoped.slice(0,32)}`);await clear(`watch-cloud-cache/${legacy.slice(0,32)}`);
 const sync3Root=`${watchBlockCacheRoot}/${await hash(cloudAccountIdentity(account))}`;
 await clearWatchBlockCache({
  query:(sql,params=[])=>host<Record<string,unknown>[]>('sql.query',{sql,params}),
  transaction:async statements=>{await host('sql.transaction',{statements});},
 },async path=>{
  const result=await host<{deleted:boolean}>('file.delete',{path});
  if(!result.deleted&&(await host<{exists:boolean}>('file.stat',{path})).exists)throw Error('cache_file_remains');
 },sync3Root);
}

/** Publish a rotated grant to the caller’s secure record before requesting
 * revocation. Only a receipt for this device completes its pending release. */
export async function revokeAccountCloud(host:CloudHostRequest,account:WatchAccountState,http?:HttpTransport,onRefreshed?:(account:WatchAccountState)=>Promise<void>){
 const rows=await host<{device_id:string}[]>('sql.query',{sql:'SELECT device_id FROM sync_local_identity WHERE id=1',params:[]});const deviceId=rows[0]?.device_id;if(!deviceId)throw Error('pairing_identity_missing');
 const guard={require(){}},transport=http??createCloudTransport(host,guard,{callTimeoutMs:5000});
 const fresh=account.watchRefreshToken?await refreshWatchAccount(account,{backendBaseUrl:account.backendBaseUrl,transport,appVersion:watchAppVersion}):account;
 if(fresh!==account)await onRefreshed?.(fresh);
 const client=new WatchCloudClient(transport,{baseUrl:account.backendBaseUrl,accessToken:fresh.watchDeviceToken,appVersion:watchAppVersion},{sha256:async()=>{throw Error('unused');}},guard);
 const bootstrap=await client.bootstrap();if(!bootstrap.libraryEpoch)throw Error('client_upgrade_required');client.setEpoch(bootstrap.libraryEpoch);await client.revokeOwnOwnership(deviceId);
}
