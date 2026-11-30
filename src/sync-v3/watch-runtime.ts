import type {CloudHostRequest} from '../cloud/host-ports';
import {createCloudHostPorts} from '../cloud/host-ports';
import {readCloudSecure} from '../cloud/secure-read';
import {cloudAccountIdentity} from '../cloud/identity';
import type {CloudGuard} from '../cloud/guard';
import type {HttpTransport} from '../cloud/types';
import {localProjectionCipher, projectionSql} from '../sync-v2/host';
import config from '../../pod.config.json';
import {context, watchCrypto} from './crypto';
import {flushOps, SyncV3Pull} from './engine';
import {SyncV3Error, SyncV3Http, type Status} from './http';
import {routeWatchSync} from './round';
import {WatchSyncV3Store} from './store';

type Account = {userId: string; backendBaseUrl: string; watchDeviceToken: string};

export function createWatchSyncV3(options: {
  host: CloudHostRequest; guard: CloudGuard; transport: HttpTransport; account: Account;
  deviceId: string; session: () => Promise<Account>; key: (version: number) => Promise<Uint8Array | undefined>;
}) {
  const {host, guard, account, deviceId, session, transport} = options;
  const scope = cloudAccountIdentity(account);
  const check = async () => {
    guard.require();
    const current = await session();
    if (cloudAccountIdentity(current) !== scope) throw Error('cloud_account_busy');
    guard.require();
    return current;
  };
  const currentHost: CloudHostRequest = async <T>(method: string, args: Record<string, unknown>) => {
    // File/crypto bridge calls use the surrounding execution fence. SQL and
    // secure storage also check the account before publishing private state.
    if (method.startsWith('sql.') || method.startsWith('secure.')) await check();
    if (method === 'secure.get') return await readCloudSecure(host, String(args.key)) as T;
    return host<T>(method, args);
  };
  const ports = createCloudHostPorts(host, guard);
  const ctx = context(watchCrypto(host, ports.crypto.sha256), account.userId.toLowerCase(), options.key);
  const api = new SyncV3Http(transport, account.backendBaseUrl, async () => ({
    token: (await check()).watchDeviceToken, deviceId, appVersionCode: config.versionCode,
  }));
  const store = new WatchSyncV3Store(projectionSql(currentHost), scope, localProjectionCipher(currentHost, 'v3:' + scope),
    async () => { throw Error('client_blob_unavailable'); });
  const invalidate = async (error: unknown) => {
    if (error instanceof SyncV3Error && error.code === 'library_changed') await store.invalidateLegacy();
    throw error;
  };
  return {
    context: ctx, api, store,
    route: () => routeWatchSync(ctx, api, store).catch(invalidate),
    async sync(status: Status) {
      if (!await ctx.readKey(status.activeKeyVersion)) throw Error('key_unavailable');
      await store.markAdopted();
      const pull = new SyncV3Pull(ctx, api, store);
      await pull.pull(status);
      // Reader progress operations carry no blob references.
      const wrote = await flushOps(ctx, api, store, status, {
        copyId: async () => { throw Error('client_copy_unavailable'); },
        itemTimes: async () => ({}),
        references: async intent => ({referencedCids: intent.referencedCids, legacyCarrierIds: intent.legacyCarrierIds}),
      });
      if (wrote) await pull.pull(status);
    },
  };
}
export type WatchV3Runtime = ReturnType<typeof createWatchSyncV3>;
