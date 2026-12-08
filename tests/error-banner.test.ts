import { expect, test } from "bun:test";
import type { HostOperation } from "@podjs/framework/services";
import {
  createErrorBannerController,
  ERROR_BANNER_DISMISS_MS,
} from "../src/ui/error-banner.ts";

interface FakeTimerEntry {
  milliseconds: number;
  cancelled: boolean;
  resolve(): void;
  reject(error?: unknown): void;
  operation: HostOperation<void>;
}

function createFakeTimerHarness() {
  const scheduled: FakeTimerEntry[] = [];
  const timer = (milliseconds: number): HostOperation<void> => {
    let resolve!: () => void;
    let reject!: (error?: unknown) => void;
    const result = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const entry: FakeTimerEntry = {
      milliseconds,
      cancelled: false,
      resolve,
      reject,
      operation: {
        result,
        cancel() {
          entry.cancelled = true;
        },
      },
    };
    scheduled.push(entry);
    return entry.operation;
  };
  return { scheduled, timer };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test("error banner displays immediately when set and clears automatically after 5000 ms", async () => {
  const { scheduled, timer } = createFakeTimerHarness();
  let current = "";
  const writes: string[] = [];
  const controller = createErrorBannerController(
    (message) => {
      current = message;
      writes.push(message);
    },
    { timer },
  );

  controller.set("HostServiceError: database is locked (code 5 SQLITE_BUSY)");
  expect(current).toBe("HostServiceError: database is locked (code 5 SQLITE_BUSY)");
  expect(scheduled).toHaveLength(1);
  expect(scheduled[0]!.milliseconds).toBe(ERROR_BANNER_DISMISS_MS);
  expect(ERROR_BANNER_DISMISS_MS).toBe(5000);

  scheduled[0]!.resolve();
  await flushMicrotasks();

  expect(current).toBe("");
  expect(writes).toEqual([
    "HostServiceError: database is locked (code 5 SQLITE_BUSY)",
    "",
  ]);
});

test("newer error arriving before 5000 ms resets the 5s window and is not cleared by the earlier timer", async () => {
  const { scheduled, timer } = createFakeTimerHarness();
  let current = "";
  const controller = createErrorBannerController(
    (message) => {
      current = message;
    },
    { timer },
  );

  controller.set("First error");
  expect(current).toBe("First error");
  expect(scheduled).toHaveLength(1);

  controller.set("Second error");
  expect(current).toBe("Second error");
  expect(scheduled).toHaveLength(2);
  expect(scheduled[0]!.cancelled).toBe(true);
  expect(scheduled[1]!.milliseconds).toBe(5000);

  // Even if the earlier timer resolves despite cancellation (race condition),
  // the monotonic token prevents it from clearing the newer error.
  scheduled[0]!.resolve();
  await flushMicrotasks();
  expect(current).toBe("Second error");

  // Only when the newer 5s timer fires does the banner clear.
  scheduled[1]!.resolve();
  await flushMicrotasks();
  expect(current).toBe("");
});

test("re-setting the same error message resets the 5s dismiss window", async () => {
  const { scheduled, timer } = createFakeTimerHarness();
  let current = "";
  const controller = createErrorBannerController(
    (message) => {
      current = message;
    },
    { timer },
  );

  controller.set("HostServiceError: database is locked (code 5 SQLITE_BUSY)");
  controller.set("HostServiceError: database is locked (code 5 SQLITE_BUSY)");
  expect(scheduled).toHaveLength(2);
  expect(scheduled[0]!.cancelled).toBe(true);

  scheduled[0]!.resolve();
  await flushMicrotasks();
  expect(current).toBe("HostServiceError: database is locked (code 5 SQLITE_BUSY)");

  scheduled[1]!.resolve();
  await flushMicrotasks();
  expect(current).toBe("");
});

test("clearing early cancels the active timer and does not schedule a new one", async () => {
  const { scheduled, timer } = createFakeTimerHarness();
  let current = "";
  const writes: string[] = [];
  const controller = createErrorBannerController(
    (message) => {
      current = message;
      writes.push(message);
    },
    { timer },
  );

  controller.set("Transient error");
  expect(scheduled).toHaveLength(1);

  controller.set("");
  expect(current).toBe("");
  expect(scheduled[0]!.cancelled).toBe(true);
  expect(scheduled).toHaveLength(1);

  scheduled[0]!.resolve();
  await flushMicrotasks();
  expect(writes).toEqual(["Transient error", ""]);
});

test("disposing cancels pending timer and ignores late resolutions or writes", async () => {
  const { scheduled, timer } = createFakeTimerHarness();
  const writes: string[] = [];
  const controller = createErrorBannerController(
    (message) => {
      writes.push(message);
    },
    { timer },
  );

  controller.set("Unmount error");
  expect(scheduled).toHaveLength(1);

  controller.dispose();
  expect(scheduled[0]!.cancelled).toBe(true);

  scheduled[0]!.resolve();
  await flushMicrotasks();

  controller.set("After unmount");
  expect(scheduled).toHaveLength(1);
  expect(writes).toEqual(["Unmount error"]);
});
