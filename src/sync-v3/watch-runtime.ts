import {SyncV3ReaderHttp} from './reader-http';
import {restoreLegacyAsset} from './legacy-asset';
import type {CloudHostRequest} from '../cloud/host-primitives';
import {createCloudHostPrimitives} from '../cloud/host-primitives';
import {readCloudSecure} from '../cloud/secure-read';
import {cloudAccountIdentity} from '../cloud/identity';
import type {CloudGuard} from '../cloud/guard';
import type {HttpTransport} from '../cloud/types';
import {localProjectionCipher, projectionSql} from '../sync-v2/host';
import {inheritSqlIdentity} from '../core/schema-memo';
import {watchAppVersion} from '../core/app-version';
import {versionCode} from '../../pod.config.json';
import {pendingV2Rows, type V2AdoptionScan} from './v2-pending';
import {WatchV3Business} from './business-sync';
import {bindNaturalIdKey, canonical, context, utf8, watchCrypto, type Context} from './crypto';
import {flushOps, SyncV3Pull, type AllowProvision} from './engine';
import {SyncV3Error, SyncV3Http, type Status} from './http';
import {routeWatchSync} from './round';
import {WatchSyncV3Store} from './store';

type Account = {userId: string; backendBaseUrl: string; watchDeviceToken: string; installId?: string};

export function createWatchSyncV3<Api extends SyncV3Http = SyncV3Http>(options: {
  host: CloudHostRequest; guard: CloudGuard; transport: HttpTransport; account: Account;
  business?: {metadata: ConstructorParameters<typeof WatchV3Business>[4]; initialize: () => Promise<unknown>};
  deviceId: string; session: () => Promise<Account>; key: (version: number) => Promise<Uint8Array | undefined>;
  verifiedFirstVersion?: () => number | undefined;
  accountLease?: boolean; adoptionScan?: V2AdoptionScan;
  sync3Enabled?: () => Promise<boolean>;
}, client?: new (...args: ConstructorParameters<typeof SyncV3Http>)=>Api) {
  const {host, guard, account, deviceId, session, transport} = options;
  const scope = cloudAccountIdentity(account);
  const check = async () => {
    guard.require();
    const current = await session();
    if (cloudAccountIdentity(current) !== scope) throw Error('cloud_account_busy');
    guard.require();
    return current;
  };
  let roundSession: Promise<Account> | undefined;
  const currentHost: CloudHostRequest = inheritSqlIdentity(async <T>(method: string, args: Record<string, unknown>) => {
    // File/crypto bridge calls use the surrounding execution fence. SQL and
    // secure storage also check the account before publishing private state.
    if (method.startsWith('sql.') || method.startsWith('secure.')) {
      guard.require();
      await (roundSession ?? check());
      guard.require();
    }
    if (method === 'secure.get') return await readCloudSecure(host, String(args.key)) as T;
    return host<T>(method, args);
  }, host);
  const ports = createCloudHostPrimitives(host, guard);
  const ctx = context(watchCrypto(host, ports.crypto.sha256), account.userId.toLowerCase(), options.key);
  const auth = async () => ({
    token: (await check()).watchDeviceToken, deviceId, appVersionCode: versionCode, appVersion: watchAppVersion,
  });
  const api = new (client ?? SyncV3Http)(transport,account.backendBaseUrl,auth);
  const reader = new SyncV3ReaderHttp(transport,account.backendBaseUrl,auth);
  const store = new WatchSyncV3Store(projectionSql(currentHost), scope, localProjectionCipher(currentHost, 'v3:' + scope, value => utf8(canonical(value))),
    async () => { throw Error('client_blob_unavailable'); });
  const invalidate = async (error: unknown) => {
    if (error instanceof SyncV3Error && error.code === 'library_changed') await store.invalidateLegacy();
    throw error;
  };
  const sync3Enabled = () => (options.sync3Enabled ? options.sync3Enabled().catch(() => false) : Promise.resolve(false));
  return {
    context: ctx, api:api as Api, store,
    sync3Enabled,
    route: (allowProvision: AllowProvision = true, accountWritable?: boolean) =>
      routeWatchSync(ctx, api, store, false, allowProvision, accountWritable).catch(invalidate),
    async sync(status: Status) {
      // Production callers hold the account lease for the entire sync. Keep
      // checking cancellation at each host call while the lease pins identity.
      const verified = options.accountLease ? check() : undefined;
      roundSession = verified;
      try {
        await verified;
        bindNaturalIdKey(ctx,status,options.verifiedFirstVersion?.());
        if (!await ctx.readKey(status.activeKeyVersion)) throw Error('key_unavailable');
        await syncWatchV3Business(ctx,api,store,status,async()=>{
          if (!options.business) throw Error('client_business_projection_unavailable');
          await options.business.initialize();
          return new WatchV3Business(projectionSql(currentHost),store,ctx,api,options.business.metadata,status,deviceId,
            ()=>pendingV2Rows(currentHost,account.backendBaseUrl,account.userId,deviceId,status.libraryId!,options.adoptionScan),
            (carrier,id,size)=>restoreLegacyAsset(ctx,ports.crypto,reader,status.libraryId!,carrier,id,size));
        },()=>options.adoptionScan?.clear());
      } finally {
        if (roundSession === verified) roundSession = undefined;
      }
    },
  };
}
export type WatchV3Runtime = ReturnType<typeof createWatchSyncV3>;

export async function syncWatchV3Business(ctx: Context, api: SyncV3Http, store: WatchSyncV3Store, status: Status,
  openBusiness: () => Promise<WatchV3Business>, onCaptured?: () => void) {
  if (status.blobTransport) api.setBlobTransport(status.blobTransport);
  const pull = new SyncV3Pull(ctx,api,store);
  await pull.pull(status);
  // Keep the business library intact until write admission allows local
  // edits to be durably transferred to the v3 outbox.
  if (!status.writable) {
    if ((await store.adoption())?.libraryId !== status.libraryId) return;
    const business = await openBusiness();
    const basis = await business.readOnlyBasis();
    if (basis) await business.project(basis);
    return;
  }
  const business = await openBusiness();
  const basis = await business.capture();
  if (onCaptured && !(await store.deferredEntities('capture')).length) onCaptured();
  while ((await store.pending()).length) {
    const wrote = await flushOps(ctx,api,store,status,business.conflicts);
    await pull.pull(status);
    if (!wrote) break;
  }
  await business.project(basis);
}
