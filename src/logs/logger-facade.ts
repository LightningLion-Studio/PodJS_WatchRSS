export interface AppLoggerSink {
  v(tag: string, message: string): void;
  d(tag: string, message: string): void;
  i(tag: string, message: string): void;
  w(tag: string, message: string, error?: unknown): void;
  e(tag: string, message: string, error?: unknown): void;
}

// Host-free facade lets domain and background modules log without importing platform services.
let active: AppLoggerSink | undefined;
export function installAppLogger(logger: AppLoggerSink | undefined) {
  active = logger;
}
export const appLogger = {
  v: (tag: string, message: string) => active?.v(tag, message),
  d: (tag: string, message: string) => active?.d(tag, message),
  i: (tag: string, message: string) => active?.i(tag, message),
  w: (tag: string, message: string, error?: unknown) => active?.w(tag, message, error),
  e: (tag: string, message: string, error?: unknown) => active?.e(tag, message, error),
};
