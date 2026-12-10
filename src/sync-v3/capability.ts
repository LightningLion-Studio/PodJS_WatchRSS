import {watchAppVersion} from '../core/app-version';

export const capabilityHeader = 'X-WatchRSS-Sync-Capability';
export const capability = '3';
export const revisionHeader = 'X-WatchRSS-Sync-Revision';
export const revision = '1';

export const watchSyncHeaders = {
  [capabilityHeader]: capability,
  'X-WatchRSS-App-Version': watchAppVersion,
  'x-watchrss-cloud-reset-version': '1',
} as const;
