import { delay, type HostOperation } from "@podjs/framework/services";

export const ERROR_BANNER_DISMISS_MS = 5000;

export type ErrorBannerTimer = (milliseconds: number) => HostOperation<void>;

export interface ErrorBannerController {
  set(message: string): void;
  clear(): void;
  dispose(): void;
}

export function createErrorBannerController(
  write: (message: string) => void,
  options: {
    dismissMs?: number;
    timer?: ErrorBannerTimer;
  } = {},
): ErrorBannerController {
  const dismissMs = options.dismissMs ?? ERROR_BANNER_DISMISS_MS;
  const schedule = options.timer ?? delay;
  let token = 0;
  let pendingTimer: HostOperation<void> | undefined;
  let disposed = false;

  const cancelPending = () => {
    const current = pendingTimer;
    pendingTimer = undefined;
    current?.cancel();
  };

  const set = (message: string) => {
    if (disposed) return;
    const currentToken = ++token;
    cancelPending();
    write(message);
    if (!message) return;
    const op = schedule(dismissMs);
    pendingTimer = op;
    void op.result.then(
      () => {
        if (disposed || token !== currentToken) return;
        if (pendingTimer === op) pendingTimer = undefined;
        write("");
      },
      () => {
        if (pendingTimer === op) pendingTimer = undefined;
      },
    );
  };

  const clear = () => {
    set("");
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    token++;
    cancelPending();
  };

  return { set, clear, dispose };
}
