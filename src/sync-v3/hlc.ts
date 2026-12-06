const hlcPattern = /^([0-9]{13})-([0-9a-f]{4})-([!-~]{1,128})$/;
const maxMillis = 9_999_999_999_999;
const maxCounter = 0xffff;
export const maxRemoteHlcDriftMs = 24 * 60 * 60 * 1000;

export type ParsedHlc = {ms: number; counter: number; device: string};

export function parseHlc(hlc: string): ParsedHlc | null {
  if (typeof hlc !== 'string') return null;
  const match = hlcPattern.exec(hlc);
  if (!match) return null;
  const ms = Number(match[1]);
  const counter = parseInt(match[2], 16);
  if (!Number.isSafeInteger(ms) || !Number.isInteger(counter) || counter < 0 || counter > maxCounter) return null;
  return {ms, counter, device: match[3]};
}

export function parseHlcMs(hlc: string): number {
  const parsed = parseHlc(hlc);
  if (parsed) return parsed.ms;
  if (typeof hlc === 'string' && hlc.length >= 13) {
    const ms = Number(hlc.slice(0, 13));
    if (Number.isSafeInteger(ms) && ms >= 0) return ms;
  }
  return 0;
}

export function formatHlc(ms: number, counter: number, device: string): string {
  const clampedMs = Math.max(0, Math.min(maxMillis, Math.trunc(ms)));
  const clampedCounter = Math.max(0, Math.min(maxCounter, Math.trunc(counter)));
  return String(clampedMs).padStart(13, '0') + '-' + clampedCounter.toString(16).padStart(4, '0') + '-' + device;
}

export function maxHlc(a: string, b: string): string {
  return a >= b ? a : b;
}

export class HlcClock {
  private lastMs = 0;
  private lastCounter = 0;
  private hasLast = false;
  private offsetMs = 0;

  constructor(
    private readonly device: string,
    initial?: {lastHlc?: string; serverClockOffsetMs?: number},
    private readonly now: () => number = Date.now,
  ) {
    if (initial?.serverClockOffsetMs !== undefined && Number.isFinite(initial.serverClockOffsetMs)) {
      this.offsetMs = Math.trunc(initial.serverClockOffsetMs);
    }
    if (initial?.lastHlc) {
      const parsed = parseHlc(initial.lastHlc);
      if (parsed) {
        this.lastMs = parsed.ms;
        this.lastCounter = parsed.counter;
        this.hasLast = true;
      }
    }
  }

  get serverClockOffsetMs(): number {
    return this.offsetMs;
  }

  setServerClockOffsetMs(offsetMs: number) {
    if (Number.isFinite(offsetMs)) this.offsetMs = Math.trunc(offsetMs);
  }

  get lastHlc(): string | undefined {
    return this.hasLast ? formatHlc(this.lastMs, this.lastCounter, this.device) : undefined;
  }

  next(physicalMs: number = this.now()): string {
    const adjusted = Math.max(0, Math.min(maxMillis, Math.trunc(physicalMs + this.offsetMs)));
    if (!this.hasLast || adjusted > this.lastMs || this.lastMs > adjusted + maxRemoteHlcDriftMs) {
      this.lastMs = adjusted;
      this.lastCounter = 0;
      this.hasLast = true;
    } else if (this.lastCounter < maxCounter) {
      this.lastCounter += 1;
    } else {
      this.lastMs = Math.min(maxMillis, this.lastMs + 1);
      this.lastCounter = 0;
    }
    return formatHlc(this.lastMs, this.lastCounter, this.device);
  }

  observe(remoteHlc: string, physicalMs: number = this.now()): boolean {
    const parsed = parseHlc(remoteHlc);
    if (!parsed) return false;
    const adjustedNow = Math.max(0, Math.trunc(physicalMs + this.offsetMs));
    if (parsed.ms > adjustedNow + maxRemoteHlcDriftMs) return false;
    if (!this.hasLast || parsed.ms > this.lastMs || (parsed.ms === this.lastMs && parsed.counter > this.lastCounter)) {
      this.lastMs = parsed.ms;
      this.lastCounter = parsed.counter;
      this.hasLast = true;
      return true;
    }
    return false;
  }
}
