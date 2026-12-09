export type OfflineTarget = {kind: 'book' | 'article'; id: string};
export type OfflineStatus = 'offline' | 'cloud' | 'unavailable';
export type OfflineBadgeState = {kind: 'cloud'} | {kind: 'downloading'; percent: number};

export function offlineBadgeState(status: OfflineStatus, percent?: number): OfflineBadgeState | undefined {
  if (percent !== undefined) return {kind: 'downloading', percent};
  if (status === 'cloud') return {kind: 'cloud'};
}

const keyOf = ({kind, id}: OfflineTarget) => kind + ':' + id;
const jobs = new Map<string, number>();
const statuses = new Map<string, {value?: OfflineStatus; task: Promise<OfflineStatus>}>();
const listeners = new Set<(key?: string, update?: 'verify' | 'offline') => void>();
let adapter: {
  status(target: OfflineTarget): Promise<OfflineStatus>;
  download(target: OfflineTarget, progress: (ratio: number) => void): Promise<void>;
} | undefined;

export function bindOfflineDownloads(next: typeof adapter) {
  adapter = next;
  invalidateOfflineStatus();
}

export function subscribeOfflineDownloads(listener: (key?: string, update?: 'verify' | 'offline') => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function cachedOfflineStatus(target: OfflineTarget): OfflineStatus | undefined {
  return statuses.get(keyOf(target))?.value;
}

export function invalidateOfflineStatus(target?: OfflineTarget) {
  const key = target && keyOf(target);
  if (key === undefined) statuses.clear();
  else statuses.delete(key);
  for (const listener of listeners) listener(key, 'verify');
}

function queryStatus(key: string, target: OfflineTarget) {
  const cached = statuses.get(key);
  if (cached || !adapter) return cached;
  const entry: {value?: OfflineStatus; task: Promise<OfflineStatus>} = {task: adapter.status(target)};
  statuses.set(key, entry);
  void entry.task.then(value => {
    if (statuses.get(key) === entry) entry.value = value;
  }, () => {
    if (statuses.get(key) === entry) statuses.delete(key);
  });
  return entry;
}

export function observeOfflineTarget(
  target: OfflineTarget,
  receive: (state?: OfflineBadgeState) => void,
  options?: {deferQuery?: boolean},
) {
  const key = keyOf(target);
  let status: OfflineStatus = 'unavailable';
  let revision = 0;
  let lastState: OfflineBadgeState | undefined;
  let rendered = false;
  const render = () => {
    const state = offlineBadgeState(status, jobs.get(key));
    if (rendered && state?.kind === lastState?.kind &&
        (state?.kind !== 'downloading' || lastState?.kind === 'downloading' && state.percent === lastState.percent)) return;
    rendered = true;
    lastState = state;
    receive(state);
  };
  const refresh = () => {
    const current = ++revision;
    const existing = statuses.get(key);
    if (existing?.value !== undefined) {
      status = existing.value;
      render();
      return;
    }
    if (!existing && options?.deferQuery) {
      status = 'unavailable';
      render();
      return;
    }
    const cached = existing ?? queryStatus(key, target);
    if (cached?.value !== undefined || !cached) {
      status = cached?.value ?? 'unavailable';
      render();
      return;
    }
    void cached.task.then(value => {
      if (revision !== current) return;
      status = value;
      render();
    }, () => {
      if (revision !== current) return;
      status = 'unavailable';
      render();
    });
  };
  refresh();
  render();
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
    if (previous === undefined || !Number.isFinite(ratio)) return;
    const percent = Math.min(100, Math.floor(ratio * 100));
    if (percent <= previous) return;
    jobs.set(key, percent);
    notify();
  }).then(() => {
    jobs.delete(key);
    statuses.delete(key);
    if (target.kind === 'book') {
      const clearedArticles: string[] = [];
      for (const cachedKey of [...statuses.keys()]) {
        if (cachedKey.startsWith('article:')) {
          statuses.delete(cachedKey);
          clearedArticles.push(cachedKey);
        }
      }
      for (const listener of listeners) listener(key, 'offline');
      for (const articleKey of clearedArticles) {
        for (const listener of listeners) listener(articleKey, 'verify');
      }
    } else {
      for (const listener of listeners) listener(key, 'offline');
    }
  }, () => {
    jobs.delete(key);
    notify();
    invalidateOfflineStatus(target);
  });
}
