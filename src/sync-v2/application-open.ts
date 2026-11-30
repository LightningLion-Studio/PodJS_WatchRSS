import {migrateV2Head} from '../sync-v3/v2-migration';
import type {Status} from '../sync-v3/http';
import type {WatchMigrationPower} from '../sync-v3/migration';
import {openApplicationSyncV2Core} from './application-core';
import {WatchSyncV2UiState} from './ui-state';
import {appLogger} from '../logs/app-logger';
export {receiveApplicationIdentity,productError} from './application-core';
export type {ApplicationSyncV2Account} from './application-core';
/** Foreground UI is assembled separately from the headless business runtime. */
export async function openApplicationSyncV2(options:Omit<Parameters<typeof openApplicationSyncV2Core>[0],'createUi'>&{sync3Enabled?:()=>Promise<boolean>}){
 const opened=await openApplicationSyncV2Core({...options,migration:true,createUi:ports=>new WatchSyncV2UiState({...ports,choiceDiagnostic:value=>appLogger.i('CloudChoice',value)})});
 const input=opened?.migrationInput;
 return opened&&{...opened,migrateV3:input?(status:Status,power:WatchMigrationPower)=>migrateV2Head(options,input,status,power):undefined};
}
