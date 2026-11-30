import {watchContentV2} from './content-runtime';
import {watchSyncV2Core} from './runtime-core';

export {watchIndexAuthentication} from './runtime-core';
export function watchSyncV2(options:Parameters<typeof watchSyncV2Core>[0]){
 return watchSyncV2Core(options,watchContentV2);
}
