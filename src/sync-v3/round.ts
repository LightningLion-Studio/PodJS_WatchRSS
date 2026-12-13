import {flushOps, selectTrack, SyncV3Pull, type AllowProvision, type ConflictOptions, type Outbox, type SyncStore} from './engine';
import type {Context} from './crypto';
import {SyncV3Error, type Status, type SyncV3Http} from './http';

export type RoundResult<T> = {track: 'v2'; result: T} | {track: 'v3' | 'read_only'} | {track: 'fenced'; retryAfterMillis: number};
export async function routeWatchSync(ctx: Context, api: Pick<SyncV3Http, 'status' | 'provision'>,
  store: Pick<SyncStore, 'cursor'> & {adopted?(): Promise<boolean>}, seenV3 = false,
  allowProvision: AllowProvision = true, accountWritable?: boolean) {
  const adopted = async () => seenV3 || !!await store.cursor() || !!await store.adopted?.();
  let unsupported = false;
  const result = await selectTrack({
    status: async () => {
      try { return await api.status(); }
      catch (error) {
        unsupported = error instanceof SyncV3Error &&
          (error.status === 404 || error.status === 503 && error.details.reason === 'disabled');
        throw error;
      }
    },
    provision: async () => {
      try { return await api.provision(); }
      catch (error) {
        unsupported = error instanceof SyncV3Error && error.status === 503 && error.details.reason === 'disabled';
        throw error;
      }
    },
  }, ctx.accountId, allowProvision, accountWritable).catch(async error => {
    if (!unsupported || await adopted()) throw error;
    return null;
  });
  // Only an authenticated status may send an adopted account back to v2.
  // Its v3 projection and legacy routes must first be retired.
  return result;
}
export class WatchSyncRound<T> {
  private round?: Promise<RoundResult<T>>;
  private next = 0;
  private wait = 0;
  private seenV3 = false;
  constructor(private readonly context: Context, private readonly api: SyncV3Http,
    private readonly store: SyncStore & Outbox, private readonly conflicts: ConflictOptions,
    private readonly v2: () => Promise<T>, private readonly now = Date.now,
    private readonly tryMetadataMigration?: (status: Status) => Promise<unknown>,
    private readonly allowProvision: AllowProvision = true,
    private readonly accountWritable?: boolean) {}

  sync(): Promise<RoundResult<T>> {
    return this.round ??= this.run().finally(() => { this.round = undefined; });
  }
  private backoff(minimum = 0) {
    this.wait = Math.min(this.wait ? this.wait * 2 : 5000, 15 * 60_000);
    const retryAfterMillis = Math.max(this.wait, minimum);
    this.next = this.now() + retryAfterMillis;
    return {track: 'fenced', retryAfterMillis} as const;
  }
  private async run(): Promise<RoundResult<T>> {
    if (this.next > this.now()) return {track: 'fenced', retryAfterMillis: this.next - this.now()};
    try {
      const routing = await routeWatchSync(this.context, this.api, this.store, this.seenV3,
        this.allowProvision, this.accountWritable);
      if (!routing) return {track: 'v2', result: await this.v2()};
      const {track, status} = routing;
      if (track === 'fenced') {
        if (status.libraryId && this.accountWritable !== false) await this.tryMetadataMigration?.(status);
        return this.backoff(status.migration?.retryAfterMillis ?? 0);
      }
      if (track === 'v2') {
        if (this.seenV3 || await this.store.cursor()) await this.store.invalidateLegacy();
        const result = await this.v2();
        if (status.migrationState === 'not_started') await this.tryMetadataMigration?.(status);
        this.wait = 0;
        return {track, result};
      }
      if (track === 'read_only') return {track};
      this.seenV3 = true;
      await this.activeRound(status);
      this.wait = 0;
      return {track};
    } catch (error) {
      if (error instanceof SyncV3Error && error.code === 'library_changed') await this.store.invalidateLegacy();
      if (error instanceof SyncV3Error &&
          (error.code === 'feature_disabled' || error.code === 'disabled' || error.code === 'version_conflict' ||
            ['disabled','migrating'].includes(String(error.details.reason)))) return this.backoff(error.retryAfterMillis ?? 0);
      throw error;
    }
  }
  private async activeRound(status: Status) {
    const pull = new SyncV3Pull(this.context, this.api, this.store);
    await pull.pull(status);
    await flushOps(this.context, this.api, this.store, status, this.conflicts);
  }
}
