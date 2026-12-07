export type OfflineTarget = {kind: 'book' | 'article'; id: string};
export type OfflineStatus = 'offline' | 'cloud' | 'unavailable';
export type OfflineBadgeState = {kind: 'cloud'} | {kind: 'downloading'; progress: number};

export function offlineBadgeState(status: OfflineStatus, progress?: number): OfflineBadgeState | undefined {
  if (progress !== undefined) return {kind: 'downloading', progress};
  if (status === 'cloud') return {kind: 'cloud'};
}

const keyOf = ({kind, id}: OfflineTarget) => kind + ':' + id;
const jobs = new Map<string, number>();
const listeners = new Set<(key?: string, update?: 'verify' | 'offline') => void>();
let adapter: {
  status(target: OfflineTarget): Promise<OfflineStatus>;
  download(target: OfflineTarget, progress: (ratio: number) => void): Promise<void>;
} | undefined;

export function bindOfflineDownloads(next: typeof adapter) { adapter = next; }
export function subscribeOfflineDownloads(listener: (key?: string, update?: 'verify' | 'offline') => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function invalidateOfflineStatus(target?: OfflineTarget) {
  for (const listener of listeners) listener(target && keyOf(target), 'verify');
}

export function observeOfflineTarget(target: OfflineTarget, receive: (state?: OfflineBadgeState) => void) {
  const key = keyOf(target);
  let status: OfflineStatus = 'unavailable';
  let revision = 0;
  const render = () => receive(offlineBadgeState(status, jobs.get(key)));
  const refresh = () => {
    const current = ++revision;
    void adapter?.status(target).then(value => {
      if (revision !== current) return;
      status = value;
      render();
    }).catch(() => {
      if (revision !== current) return;
      status = 'unavailable';
      render();
    });
  };
  render();
  refresh();
  const off = subscribeOfflineDownloads((changed, update) => {
    if (changed !== undefined && changed !== key) return;
    if (update === 'verify') refresh();
    else {
      if (update === 'offline') { revision++; status = 'offline'; }
      render();
    }
  });
  return () => { revision++; off(); };
}

export function requestOfflineDownload(target: OfflineTarget) {
  const key = keyOf(target);
  if (!adapter || jobs.has(key)) return;
  const notify = () => { for (const listener of listeners) listener(key); };
  jobs.set(key, 0);
  notify();
  void adapter.download(target, ratio => {
    const previous = jobs.get(key);
    if (previous === undefined || previous >= ratio) return;
    jobs.set(key, Math.min(1, ratio));
    notify();
  }).then(() => {
    jobs.delete(key);
    for (const listener of listeners) listener(key, 'offline');
  }, () => {
    jobs.delete(key);
    notify();
    invalidateOfflineStatus(target);
  });
}
