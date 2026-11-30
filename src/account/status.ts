import type {WatchAccountIdentity} from './store';
import type {SnapshotDeferralCode} from '../cloud/snapshot-deferral';
import type {WatchAccountState} from './types.ts';
import type {WatchCloudPhase, WatchV2Attention} from '../cloud/service.ts';

export interface AccountCloudStatus {
  v2Failure?:true;
  v2Attention?:WatchV2Attention;
  resultSequence?:number;
  accountRevision?:number;
  ownerChoiceRequired?:boolean;
  errorCode?:SnapshotDeferralCode|'cloud_host_capability_unavailable'|'cloud_format_upgrade_required'|'sync_upgrade_required'|'library_owner_mismatch'|'cloud_snapshot_progress_stalled'|'cloud_snapshot_unit_capacity';
  formatCompatibility?:import('../cloud/compatibility').CloudCompatibilityStatus;
  restoreProgress?:import('../cloud/restore-progress').RestoreProgress;
  message: string;
  usedBytes: number;
  reservedBytes?: number;
  quotaBytes: number;
  /** Optional so older providers stay valid; the cloud page reads them when present. */
  phase?: WatchCloudPhase;
  lastCompletedAt?: number;
  /** Account the status was produced for. Used for filtering only, never displayed. */
  accountId?: string;
  accountScope?: string;
}

const NEUTRAL_CLOUD: AccountCloudStatus = {message: '尚未同步', usedBytes: 0, quotaBytes: 0, phase: 'idle'};

/** Display fields only; a status from another account is replaced by the neutral one. */
function ownCloudStatus(userId: string, cloud: AccountCloudStatus,backendBaseUrl:string): AccountCloudStatus {
  const own = (cloud.accountId === undefined || cloud.accountId === userId)&&(!cloud.accountScope||cloud.accountScope===JSON.stringify([backendBaseUrl.replace(/\/+$/,''),userId])) ? cloud : NEUTRAL_CLOUD;
  return {
    ...(own.formatCompatibility?{formatCompatibility:{...own.formatCompatibility}}:{}),
    ...(own.v2Failure?{v2Failure:true}:{}),
    ...(own.v2Attention?{v2Attention:own.v2Attention}:{}),
    ...(own.ownerChoiceRequired?{ownerChoiceRequired:true}:{}),
    ...(own.restoreProgress?{restoreProgress:own.restoreProgress}:{}),
    ...(own.errorCode?{errorCode:own.errorCode}:{}),
    message: own.message, usedBytes: own.usedBytes, quotaBytes: own.quotaBytes,
    ...(own.reservedBytes!==undefined?{reservedBytes:own.reservedBytes}:{}),
    ...(own.phase ? {phase: own.phase} : {}),
    ...(own.accountRevision!==undefined?{accountRevision:own.accountRevision}:{}),
    ...(own.resultSequence!==undefined?{resultSequence:own.resultSequence}:{}),
    ...(own.lastCompletedAt ? {lastCompletedAt: own.lastCompletedAt} : {}),
  };
}

/** The account page receives display data only; credentials stay in secure storage. */
export interface AccountStatusSnapshot {
  phoneLabel: string;
  plan: string;
  active: boolean;
  diagnosticsEnabled: boolean;
  accessTokenExpired: boolean;
  refreshTokenStatus: 'legacy' | 'expired' | 'valid' | 'needs-relogin';
  /** Absent when no real watch cloud-sync service is connected. */
  cloud?: AccountCloudStatus;
}

// The cloud page can bind a gesture to the loaded account without putting
// identity in the display snapshot or in its serialized form.
const cloudAccounts=new WeakMap<AccountStatusSnapshot,WatchAccountIdentity>();
export function accountStatusIdentity(status:AccountStatusSnapshot|null|undefined){
  return status?cloudAccounts.get(status):undefined;
}

export function accountStatusSnapshot(state: WatchAccountState | null, now = Date.now(), cloud?: AccountCloudStatus): AccountStatusSnapshot | null {
  if (!state) return null;
  const snapshot:AccountStatusSnapshot={
    phoneLabel: state.phoneMasked || '已绑定账号',
    plan: state.entitlement.plan,
    active: state.entitlement.active,
    diagnosticsEnabled: state.telemetryConfig.diagnosticsEnabled,
    accessTokenExpired: state.tokenExpiresAtMillis > 0 && state.tokenExpiresAtMillis <= now,
    refreshTokenStatus: state.needsRelogin ? 'needs-relogin' : !state.watchRefreshToken ? 'legacy'
      : state.refreshTokenExpiresAtMillis > 0 && state.refreshTokenExpiresAtMillis <= now ? 'expired' : 'valid',
    ...(cloud ? {cloud: ownCloudStatus(state.userId, cloud,state.backendBaseUrl)} : {}),
  };
  cloudAccounts.set(snapshot,{userId:state.userId,backendBaseUrl:state.backendBaseUrl});
  return snapshot;
}

export type AccountStatusChange={kind:'account';account?:WatchAccountIdentity|null}|{kind:'cloud'};

/** A cloud notification can refresh a loaded account without rereading secure storage. */
export function refreshAccountCloudStatus(status:AccountStatusSnapshot,cloud:AccountCloudStatus|undefined):AccountStatusSnapshot{
  const account=accountStatusIdentity(status);
  if(!account)return status;
  const snapshot={...status,cloud:cloud&&ownCloudStatus(account.userId,cloud,account.backendBaseUrl)};
  cloudAccounts.set(snapshot,account);
  return snapshot;
}

/** Native hides the whole cloud section when the service is unavailable. */
export function accountCloudLines(status: AccountStatusSnapshot): string[] {
  if (!status.cloud) return [];
  const lines = [`云中继：${status.cloud.message}`];
  if (status.cloud.quotaBytes > 0) lines.push(`空间：${Math.floor(status.cloud.usedBytes / 1048576)} / ${Math.floor(status.cloud.quotaBytes / 1048576)} MiB`);
  lines.push('首次使用需在已登录的手机 App 或微信小程序上批准这块手表。');
  return lines;
}
