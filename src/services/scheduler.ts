/*
 * Runs a refresh at start, then at a fixed interval, and on demand. After a failure the next refresh waits longer each
 * time (exponential backoff, up to 30 minutes); a success goes back to the interval. Timers are injected for tests.
 */

const SECOND_MS = 1000;
export const DEFAULT_REFRESH_INTERVAL_SECONDS = 300;
export const MIN_REFRESH_INTERVAL_SECONDS = 60;
export const MAX_REFRESH_INTERVAL_SECONDS = 86_400;
const FIRST_BACKOFF_MS = 60 * SECOND_MS;
export const MAX_BACKOFF_MS = 30 * 60 * SECOND_MS;

/** `aiUsagePanel.refreshIntervalSeconds` in milliseconds: the default when it is not a number, clamped otherwise. */
export function refreshIntervalMs(value: unknown): number {
  const seconds = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_REFRESH_INTERVAL_SECONDS;
  return Math.min(MAX_REFRESH_INTERVAL_SECONDS, Math.max(MIN_REFRESH_INTERVAL_SECONDS, seconds)) * SECOND_MS;
}

/** The wait before the next refresh: the interval, or after n failures in a row 1, 2, 4… minutes up to 30. */
export function nextDelayMs(intervalMs: number, consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return intervalMs;
  return Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** Math.min(consecutiveFailures - 1, 30));
}

/** `interrupted`: the refresh was dropped (for example, a setting changed under it): the failure count stays. */
export type RefreshOutcome = 'success' | 'failure' | 'interrupted';

export type SchedulerTimers = {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const defaultTimers: SchedulerTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class RefreshScheduler {
  private timer: unknown = undefined;
  private running: Promise<void> | null = null;
  private failures = 0;
  private disposed = false;

  constructor(
    private readonly run: () => Promise<RefreshOutcome>,
    private intervalMs: number,
    private readonly timers: SchedulerTimers = defaultTimers,
  ) {}

  get consecutiveFailures(): number {
    return this.failures;
  }

  /**
   * Refreshes now, unless a refresh is already running: then it resolves when that one ends. The next refresh is
   * scheduled from the end of this one.
   */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.running !== null) return this.running;
    this.clearTimer();
    this.running = this.runOnce().finally(() => {
      this.running = null;
      if (!this.disposed) this.schedule(nextDelayMs(this.intervalMs, this.failures));
    });
    return this.running;
  }

  /** Refreshes once the refresh that is running (if any) has ended, for example after a setting changed. */
  async refreshAgain(): Promise<void> {
    await this.running;
    await this.refresh();
  }

  /** Changes the interval. A refresh that is waiting is rescheduled from now, unless it is waiting after a failure. */
  setIntervalMs(intervalMs: number): void {
    this.intervalMs = intervalMs;
    if (!this.disposed && this.running === null && this.failures === 0) this.schedule(intervalMs);
  }

  /** Stops the timer. A refresh that is running ends without scheduling another one. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private async runOnce(): Promise<void> {
    let outcome: RefreshOutcome;
    try {
      outcome = await this.run();
    } catch {
      outcome = 'failure';
    }
    if (outcome === 'success') this.failures = 0;
    else if (outcome === 'failure') this.failures++;
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
