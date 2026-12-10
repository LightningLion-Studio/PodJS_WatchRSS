import { HttpTransport } from "../cloud/types";

export class WatchLoginExpiredError extends Error { constructor(message='登录已过期，请用手机重新同步账号'){super(message);} }

export interface SecureStorage {
  exclusive?<T>(action:()=>Promise<T>):Promise<T>;
  update?(values:Record<string,string|null>):Promise<void>;
  revokeCloudScope?(state:WatchAccountState,saveFresh:(state:WatchAccountState)=>Promise<void>):Promise<void>;
  clearCloudScope?(state:Pick<WatchAccountState,'userId'|'backendBaseUrl'>):Promise<void>;
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<void> | void;
  remove(key: string): Promise<void> | void;
}
export interface WatchEntitlementSnapshot { plan: string; active: boolean; expiresAtMillis: number; features: string[]; }
export interface WatchTelemetryConfig { anonymousEnabled: boolean; diagnosticsEnabled: boolean; sampleRate: number; }
export interface WatchAccountState { userId: string; phoneMasked: string; installId: string; watchDeviceToken: string; tokenExpiresAtMillis: number; watchRefreshToken: string; refreshTokenExpiresAtMillis: number; backendBaseUrl: string; posthogHost: string; posthogProjectApiKey: string; entitlement: WatchEntitlementSnapshot; telemetryConfig: WatchTelemetryConfig; updatedAtMillis: number; needsRelogin?: true; }
export interface AccountClientOptions { backendBaseUrl: string; transport: HttpTransport; appVersion?: string; }
export type { HttpTransport };
