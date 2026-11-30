import {flushOps, selectTrack, SyncV3Pull, type ConflictOptions, type Outbox, type SyncStore} from './engine';
import type {Context} from './crypto';
import {SyncV3Error, type Status, type SyncV3Http} from './http';

export type RoundResult<T> = {track: 'v2'; result: T} | {track: 'v3'} | {track: 'fenced'; retryAfterMillis: number};
export class WatchSyncRound<T> {
  private round?: Promise<RoundResult<T>>;
  private next = 0;
  private wait = 0;
  private seenV3 = false;
  constructor(private readonly context: Context, private readonly api: SyncV3Http,
    private readonly store: SyncStore & Outbox, private readonly conflicts: ConflictOptions,
    private readonly v2: () => Promise<T>, private readonly now = Date.now,
    private readonly tryMetadataMigration?: (status: Status) => Promise<unknown>) {}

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
      let unavailable = false;
      const routing = await selectTrack({
        status: async () => {
          try { return await this.api.status(); }
          catch (error) {
            unavailable = error instanceof SyncV3Error && error.status === 404;
            throw error;
          }
        },
        provision: () => this.api.provision(),
      }, this.context.accountId).catch(async error => {
        // The old server does not mount /v3/status. After adopting a v3
        // library, an unavailable status can never authorize v2 traffic.
        if (!unavailable || this.seenV3 || await this.store.cursor()) throw error;
        return null;
      });
      if (!routing) return {track: 'v2', result: await this.v2()};
      const {track, status} = routing;
      if (track === 'fenced') return this.backoff(status.migration?.retryAfterMillis ?? 0);
      if (track === 'v2') {
        if (this.seenV3 || await this.store.cursor()) throw new SyncV3Error(409, 'library_changed');
        const result = await this.v2();
        if (status.migrationState === 'not_started') await this.tryMetadataMigration?.(status);
        this.wait = 0;
        return {track, result};
      }
      this.seenV3 = true;
      await this.activeRound(status);
      this.wait = 0;
      return {track};
    } catch (error) {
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
