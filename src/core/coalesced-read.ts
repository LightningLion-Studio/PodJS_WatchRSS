/** Share one read across callers and repeat it if a change arrives mid-read. */
export function coalescedRead<T>(read: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  let dirty = false;
  return (changed = false): Promise<T> => {
    dirty ||= changed;
    return pending ??= Promise.resolve().then(async () => {
      try {
        for (;;) {
          dirty = false;
          try {
            const value = await read();
            if (!dirty) return value;
          } catch (error) {
            if (!dirty) throw error;
          }
        }
      } finally {
        pending = undefined;
      }
    });
  };
}
