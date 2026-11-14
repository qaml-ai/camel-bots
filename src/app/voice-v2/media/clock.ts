import { setTimeout as sleep } from "node:timers/promises";

type Timer = ReturnType<typeof setTimeout>;
export type Clock = {
  /** Milliseconds since the epoch, as Date.now. */
  now(): number;
  /** Monotonic milliseconds, as performance.now. */
  monotonic(): number;
  setTimeout(callback: () => void, ms: number): Timer;
  clearTimeout(timer: Timer | undefined): void;
  setInterval(callback: () => void, ms: number): Timer;
  clearInterval(timer: Timer | undefined): void;
  /** Resolves after `ms`, or rejects with an AbortError when `signal` aborts first, as timers/promises' setTimeout. */
  sleep(ms: number, options?: { signal?: AbortSignal }): Promise<void>;
};

export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: timer => clearTimeout(timer),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: timer => clearInterval(timer),
  sleep: (ms, options) => sleep(ms, undefined, options),
};

export const clock = () => REAL_CLOCK;
