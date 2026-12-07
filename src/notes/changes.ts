const listeners = new Set<() => void>();

export function subscribeNotesChanged(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyNotesChanged() {
  for (const listener of listeners) {
    try { listener(); } catch {}
  }
}
