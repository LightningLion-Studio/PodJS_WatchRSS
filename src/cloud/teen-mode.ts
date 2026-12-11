import type { BackgroundContext } from '@podjs/framework/background-handler';
import { readTeenMode, SETTINGS_KEY } from '../settings/teen-mode-policy.ts';
import { CLOUD_SYNC_SUSPENDED } from './execution';
import type { CloudHostRequest } from './host-ports';

const SUSPENDED = 'cloud_teen_mode_disabled';

export async function backgroundTeenMode(context: BackgroundContext): Promise<boolean> {
 const settings = await context.request!('kv.get', {key: SETTINGS_KEY}) as {exists: boolean; value?: unknown};
 return settings.exists && readTeenMode(settings.value);
}

/** Workers may already be running when the foreground saves the switch.
 * Fence subsequent HTTP calls before native WorkManager cancellation arrives. */
export function backgroundCloudRequest(context: BackgroundContext, host: CloudHostRequest): CloudHostRequest {
 return async (method, args) => {
  if (method === 'http.download') {
   if (await backgroundTeenMode(context)) throw Error(SUSPENDED);
   if (context.isCancelled()) throw Error(CLOUD_SYNC_SUSPENDED);
  }
  return host(method, args);
 };
}

export function isCloudTeenModeError(error: unknown): boolean {
 return error instanceof Error && error.message === SUSPENDED;
}

/** A rapid off/on transition must wait for native cancellation before rearming. */
export function cloudModeLifecycle(ports: {
 teenMode: () => boolean;
 start: () => void;
 stop: () => {scheduling:Promise<unknown>;drained:Promise<unknown>};
 cancelWorker: () => Promise<void>;
}) {
 let active = false;
 let cancellation: Promise<void> | undefined;
 let suspended = false;

 const refresh = () => {
  if (!active) return;
  if (ports.teenMode()) {
   if (suspended) return;
   suspended = true;
   const stopped = ports.stop();
   const canceled = stopped.scheduling.then(() => ports.cancelWorker());
   const pending = cancellation = Promise.allSettled([cancellation, canceled, stopped.drained]).then(()=>{});
   void pending.finally(() => {
    if (cancellation !== pending) return;
    cancellation = undefined;
    if (active && !ports.teenMode()) ports.start();
   }).catch(() => {});
  } else {
   suspended = false;
   if (!cancellation) ports.start();
  }
 };

 return {
  start() { active = true; refresh(); },
  refresh,
  stop() { active = false; suspended = false; ports.stop(); },
 };
}
