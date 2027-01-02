/*
 * Runs a refresh at start, then at a fixed interval, and on demand. After a failure the next refresh waits longer each
 * time (exponential backoff, up to 30 minutes); a success goes back to the interval. A refresh that must not be repeated
 * on its own halts the scheduler: the timer then keeps asking at the interval, and the run must not read while its stop
 * stays (it can end elsewhere, for example by a manual refresh in another window). Timers are injected for tests.
 *
 * With the automatic refresh off (`aiUsagePanel.refreshMode` is `manual`), only a manual refresh runs: nothing runs at
 * start, after a setting changed or after a failure, and no timer is kept.
 */

/** `aiUsagePanel.refreshMode`: whether the usage is read at start and at the interval, or only on demand. */
export type RefreshMode = 'manual' | 'auto';
export const DEFAULT_REFRESH_MODE: RefreshMode = 'manual';

/** `aiUsagePanel.refreshMode`: `auto` only when set so, so that a wrong value never starts a CLI by itself. */
export function refreshMode(value: unknown): RefreshMode {
  return value === 'auto' ? 'auto' : DEFAULT_REFRESH_MODE;
}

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

/**
 * - `interrupted`: the refresh was dropped (for example, a setting changed under it): the failure count stays.
 * - `halt`: a failure after which nothing is read until a manual refresh (for example, when reading the limits may have
 *   used them). Automatic runs still come at the interval, to see whether the stop has ended.
 */
export type RefreshOutcome = 'success' | 'failure' | 'interrupted' | 'halt';

/**
 * An automatic refresh that did not read, because the usage was last asked for too recently, maybe by another window:
 * `ageMs` ago, and whether that read succeeded. The next one counts from then. A manual refresh that is waiting still
 * runs.
 */
export type SkippedRefresh = { ageMs: number; succeeded: boolean };
export type RunOutcome = RefreshOutcome | SkippedRefresh;

/** `manual`: the user asked for the refresh. `auto`: at start, by the timer, or after a setting changed. */
export type RefreshTrigger = 'auto' | 'manual';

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
  private halted = false;
  /** A manual refresh that has not run yet: it shared an automatic one that did not read, or it was interrupted. */
  private manualPending = false;
  /** Set by pause() (the provider is turned off): nothing runs and nothing is scheduled until resume(). */
  private paused = false;
  /** Keeps an interrupted manual refresh from being replayed even if resume() comes before it finishes. */
  private pausedDuringRun = false;
  /** The wait after a refresh that was skipped, in place of the usual one. */
  private skippedDelayMs: number | null = null;
  private disposed = false;

  constructor(
    private readonly run: (trigger: RefreshTrigger) => Promise<RunOutcome>,
    private intervalMs: number,
    private readonly timers: SchedulerTimers = defaultTimers,
    /** Whether automatic refreshes run (see setAutomatic). */
    private automatic = true,
    /** The shortest wait between two refreshes, over the interval and the backoff (for Antigravity). */
    private readonly minDelayMs = 0,
  ) {}

  get consecutiveFailures(): number {
    return this.failures;
  }

  /** Whether the last run was halted: automatic runs then come at the interval, without backoff. */
  get isHalted(): boolean {
    return this.halted;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /**
   * Refreshes now, unless a refresh is already running: then it resolves when that one ends (a manual refresh runs
   * after it if that one was halted or interrupted). The next refresh is scheduled from the end of this one. With the
   * automatic refresh off, an automatic refresh does nothing unless a manual one is still pending.
   */
  refresh(trigger: RefreshTrigger = 'auto'): Promise<void> {
    if (this.disposed || this.paused) return Promise.resolve();
    if (trigger === 'manual') this.manualPending = true;
    if (this.running !== null) {
      return trigger === 'auto' ? this.running : this.running.then(() => this.refreshIfManualPending());
    }
    if (!this.automatic && !this.manualPending) return Promise.resolve();
    this.clearTimer();
    const runTrigger: RefreshTrigger = this.manualPending ? 'manual' : 'auto';
    this.manualPending = false;
    this.pausedDuringRun = false;
    this.running = this.runOnce(runTrigger).finally(() => {
      this.running = null;
      if (this.disposed || this.paused) return;
      if (this.skippedDelayMs !== null) this.startTimer(this.skippedDelayMs);
      else this.schedule(this.halted ? this.intervalMs : nextDelayMs(this.intervalMs, this.failures));
    });
    return this.running;
  }

  /**
   * Refreshes once the refresh that is running (if any) has ended, for example after a setting changed. It is manual if
   * a manual refresh is still pending.
   */
  async refreshAgain(): Promise<void> {
    await this.running;
    await this.refresh();
  }

  /**
   * Changes the interval. A refresh that is waiting is rescheduled from now, unless it is waiting after a failure that
   * did not halt.
   */
  setIntervalMs(intervalMs: number): void {
    this.intervalMs = intervalMs;
    if (!this.disposed && !this.paused && this.running === null && (this.halted || this.failures === 0)) this.schedule(intervalMs);
  }

  /**
   * Turns the automatic refresh on or off. Turned on, it refreshes at once (or joins the refresh that is running) and
   * goes on at the interval, without the backoff of earlier failures. Turned off, a refresh that is running ends
   * without scheduling another one.
   */
  setAutomatic(automatic: boolean): Promise<void> {
    if (this.disposed || automatic === this.automatic) return Promise.resolve();
    this.automatic = automatic;
    if (!automatic) {
      this.clearTimer();
      return Promise.resolve();
    }
    this.failures = 0;
    return this.refresh();
  }

  /**
   * Stops refreshing until resume() (the provider was turned off). A refresh that is running ends without scheduling
   * another one; a manual refresh that was waiting, or that is running and gets interrupted, is dropped: resume()
   * refreshes as an automatic refresh.
   */
  pause(): void {
    if (this.disposed) return;
    this.paused = true;
    this.pausedDuringRun = true;
    this.manualPending = false;
    this.clearTimer();
  }

  /**
   * Starts refreshing again after pause(): once the refresh that is running (if any) has ended, it refreshes at once
   * and goes on at the interval (with the automatic refresh off, it waits for a manual refresh instead). The backoff of
   * earlier failures is forgotten.
   */
  resume(): Promise<void> {
    if (this.disposed || !this.paused) return Promise.resolve();
    this.paused = false;
    this.failures = 0;
    this.manualPending = false;
    return this.refreshAgain();
  }

  /** Stops the timer. A refresh that is running ends without scheduling another one. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private refreshIfManualPending(): Promise<void> | undefined {
    return this.manualPending ? this.refresh('manual') : undefined;
  }

  private async runOnce(trigger: RefreshTrigger): Promise<void> {
    let outcome: RunOutcome;
    this.skippedDelayMs = null;
    try {
      outcome = await this.run(trigger);
    } catch {
      outcome = 'failure';
    }
    if (typeof outcome === 'object') {
      // The stop, if there was one, has ended: the run went past its check.
      this.halted = false;
      if (outcome.succeeded) this.failures = 0;
      const waitMs = outcome.succeeded ? this.intervalMs : this.failures > 0 ? nextDelayMs(this.intervalMs, this.failures) : 0;
      this.skippedDelayMs = Math.max(0, Math.max(waitMs, this.minDelayMs) - outcome.ageMs);
      return;
    }
    if (outcome === 'success') this.failures = 0;
    else if (outcome === 'failure' || outcome === 'halt') this.failures++;
    if (outcome === 'halt') this.halted = true;
    else if (outcome !== 'interrupted') this.halted = false;
    // A read (even an automatic one) answers a manual refresh asked for while it ran; an interrupted manual one runs again.
    if (outcome === 'success' || outcome === 'failure') this.manualPending = false;
    else if (outcome === 'interrupted' && trigger === 'manual' && !this.pausedDuringRun) this.manualPending = true;
  }

  private schedule(delayMs: number): void {
    this.startTimer(Math.max(delayMs, this.minDelayMs));
  }

  private startTimer(delayMs: number): void {
    this.clearTimer();
    if (!this.automatic) return;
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
