import type { BiliClient } from './client.ts';
import type { BiliFavoriteFolder, BiliSession } from './types.ts';

/** Last favorite folder opened on the watch, scoped to the account that chose it. */
export const FAVORITE_FOLDER_KEY = 'watchrss.bili.favorite-folder.v1';

export interface FavoriteFolderStore { get<T>(key: string): T | undefined | null; set<T>(key: string, value: T): unknown; delete?(key: string): unknown }

/** `/x/v3/fav/resource/list` takes the folder's full `id` as media_id; `fid` is only a legacy fallback. */
export function favoriteFolderId(folder: BiliFavoriteFolder | undefined): number | undefined {
  const id = folder?.id ?? folder?.fid;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** Folders that can be opened, in server order, without duplicate media ids. */
export function usableFavoriteFolders(folders: readonly BiliFavoriteFolder[] | null | undefined): BiliFavoriteFolder[] {
  const seen = new Set<number>();
  return (folders ?? []).filter(folder => { const id = favoriteFolderId(folder); if (id === undefined || seen.has(id)) return false; seen.add(id); return true; });
}

export const favoriteFolderTitle = (folder: BiliFavoriteFolder | undefined) => folder?.title?.trim() || '未命名收藏夹';
export const favoriteFolderCount = (folder: BiliFavoriteFolder | undefined) => { const count = folder?.mediaCount; return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? Math.floor(count) : undefined; };

export function favoriteAccount(session: BiliSession | null | undefined): string {
  const id = session?.cookies?.DedeUserID?.trim();
  return id ? `mid:${id}` : 'anonymous';
}

interface RememberedFolder { account: string; mediaId: number }
export class BiliFavoriteFolderMemory {
  constructor(private store: FavoriteFolderStore) {}
  read(account: string): number | undefined {
    const value = this.store.get<Partial<RememberedFolder>>(FAVORITE_FOLDER_KEY);
    return value && typeof value === 'object' && value.account === account && typeof value.mediaId === 'number' && Number.isSafeInteger(value.mediaId) && value.mediaId > 0 ? value.mediaId : undefined;
  }
  remember(account: string, mediaId: number) { this.store.set<RememberedFolder>(FAVORITE_FOLDER_KEY, { account, mediaId }); }
  forget() { if (this.store.delete) this.store.delete(FAVORITE_FOLDER_KEY); else this.store.set(FAVORITE_FOLDER_KEY, null); }
}

/** Keep `preferred` while it still exists, otherwise fall back to the first usable folder. */
export function chooseFavoriteFolder(folders: readonly BiliFavoriteFolder[], ...preferred: (number | undefined)[]): number | undefined {
  const ids = new Set(folders.map(favoriteFolderId));
  return preferred.find(id => id !== undefined && ids.has(id)) ?? favoriteFolderId(folders[0]);
}

export interface FavoriteFoldersState { folders: BiliFavoriteFolder[]; selected?: number; loading: boolean; loaded: boolean; error?: unknown }

/**
 * Favorite folder list and current selection. The current selection survives a refresh
 * while the folder still exists; first load prefers the folder remembered for this account.
 * A remembered folder that disappeared, or one chosen by another account, falls back to the
 * first folder. Refresh and dispose invalidate in-flight responses.
 */
export class BiliFavoriteFolders {
  state: FavoriteFoldersState = { folders: [], loading: false, loaded: false };
  private generation = 0;
  private disposed = false;
  private account?: string;
  private memory: BiliFavoriteFolderMemory;
  constructor(private client: Pick<BiliClient, 'favoriteFolders' | 'getSession'>, store: FavoriteFolderStore, private changed: (state: FavoriteFoldersState) => void = () => {}) { this.memory = new BiliFavoriteFolderMemory(store); }
  private publish(update: Partial<FavoriteFoldersState>) { this.state = { ...this.state, ...update }; this.changed(this.state); }
  get selectedFolder(): BiliFavoriteFolder | undefined { return this.state.folders.find(folder => favoriteFolderId(folder) === this.state.selected); }
  dispose() { this.disposed = true; this.generation++; }
  load = async () => {
    if (this.disposed) return;
    const generation = ++this.generation;
    this.publish({ loading: true, error: undefined });
    try {
      const account = favoriteAccount(await this.client.getSession());
      const folders = usableFavoriteFolders(await this.client.favoriteFolders());
      if (this.disposed || generation !== this.generation) return;
      const sameAccount = account === this.account;
      if (!sameAccount) this.publish({ folders: [], selected: undefined });
      this.account = account;
      const remembered = this.memory.read(account);
      if (remembered !== undefined && !folders.some(folder => favoriteFolderId(folder) === remembered)) this.memory.forget();
      const selected = chooseFavoriteFolder(folders, sameAccount ? this.state.selected : undefined, remembered);
      this.publish({ folders, selected, loading: false, loaded: true });
    } catch (error) { if (!this.disposed && generation === this.generation) this.publish({ loading: false, error }); }
  };
  /** Returns whether `mediaId` is now selected. Unknown ids are ignored. */
  select(mediaId: number): boolean {
    if (this.disposed || this.account === undefined || !this.state.folders.some(folder => favoriteFolderId(folder) === mediaId)) return false;
    this.memory.remember(this.account, mediaId);
    if (mediaId !== this.state.selected) this.publish({ selected: mediaId });
    return true;
  }
}
