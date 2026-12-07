import {SyncV2Lifetime} from '../sync-v2/lifetime';

type Job = {
  work(lifetime: SyncV2Lifetime): Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
};

/** Foreground work may overlap. Explicit jobs run one at a time and retry
 * after preemption, reusing anything already committed to disk. */
export class OfflineQueue {
  private readonly jobs: Job[] = [];
  private active?: SyncV2Lifetime;
  private foregroundCount = 0;
  private catalogActive = false;
  private closed = false;
  constructor(private readonly activity: () => void = () => {}) {}

  get busy() { return this.catalogActive || this.foregroundCount > 0 || this.jobs.length > 0 || !!this.active; }

  setCatalogActive(active: boolean) {
    if (this.catalogActive === active) return;
    this.catalogActive = active;
    this.update();
  }

  async foreground<T>(work: () => Promise<T>) {
    this.foregroundCount++;
    this.update();
    try { return await work(); }
    finally {
      this.foregroundCount--;
      this.update();
    }
  }

  enqueue(work: Job['work']) {
    if (this.closed) return Promise.reject(Error('client_preload_cancelled'));
    return new Promise<void>((resolve, reject) => {
      this.jobs.push({work, resolve, reject});
      this.update();
    });
  }

  close() {
    this.closed = true;
    for (const job of this.jobs.splice(0)) job.reject(Error('client_preload_cancelled'));
    this.active?.cancel();
  }

  private update() {
    if (this.closed) return;
    // Metadata sync defers new jobs, while foreground reads can preempt an active one.
    if (this.foregroundCount) this.active?.cancel();
    this.activity();
    if (this.active || this.foregroundCount || this.catalogActive || !this.jobs.length) return;
    const job = this.jobs[0];
    const lifetime = this.active = new SyncV2Lifetime();
    void Promise.resolve().then(() => {
      lifetime.require();
      return job.work(lifetime);
    }).then(
      () => { if (lifetime.isCurrent()) { this.jobs.shift(); job.resolve(); } },
      error => { if (lifetime.isCurrent()) { this.jobs.shift(); job.reject(error); } },
    ).finally(() => {
      this.active = undefined;
      this.update();
    });
  }
}
