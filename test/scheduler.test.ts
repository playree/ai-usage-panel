import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BACKOFF_MS,
  nextDelayMs,
  RefreshScheduler,
  refreshIntervalMs,
  refreshMode,
  type RefreshOutcome,
  type RefreshTrigger,
  type RunOutcome,
} from '../src/services/scheduler';

const MINUTE = 60_000;

describe('refreshIntervalMs', () => {
  it.each([
    [300, 300_000],
    [60, 60_000],
    [59, 60_000],
    [0, 60_000],
    [-5, 60_000],
    [90.5, 90_500],
    [1e9, 86_400_000],
    [undefined, 300_000],
    ['120', 300_000],
    [Number.NaN, 300_000],
  ])('is %s seconds → %s ms', (value, expected) => {
    expect(refreshIntervalMs(value)).toBe(expected);
  });
});

describe('refreshMode', () => {
  it.each([['auto', 'auto'], ['manual', 'manual'], [undefined, 'manual'], ['AUTO', 'manual'], [true, 'manual']])('is %s → %s', (value, expected) => {
    expect(refreshMode(value)).toBe(expected);
  });
});

describe('nextDelayMs', () => {
  it('is the interval without failures', () => {
    expect(nextDelayMs(5 * MINUTE, 0)).toBe(5 * MINUTE);
  });

  it('doubles from 1 minute after each failure, up to 30 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 100].map((failures) => nextDelayMs(5 * MINUTE, failures) / MINUTE)).toEqual([
      1, 2, 4, 8, 16, 30, 30, 30,
    ]);
    expect(nextDelayMs(5 * MINUTE, 1_000_000)).toBe(MAX_BACKOFF_MS);
  });
});

describe('RefreshScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function scheduler(outcomes: RefreshOutcome[], intervalMs = 5 * MINUTE) {
    const run = vi.fn(async () => outcomes.shift() ?? 'success');
    return { run, scheduler: new RefreshScheduler(run, intervalMs) };
  }

  it('refreshes at the interval after a success', async () => {
    const { run, scheduler: s } = scheduler([]);
    await s.refresh();
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    s.dispose();
  });

  it('never waits less than the shortest delay, after a success or a failure', async () => {
    const outcomes: RefreshOutcome[] = ['success', 'failure', 'success'];
    const run = vi.fn(async () => outcomes.shift() ?? 'success');
    const s = new RefreshScheduler(run, 1 * MINUTE, undefined, true, 5 * MINUTE);
    await s.refresh();
    for (const calls of [2, 3]) {
      await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
      expect(run).toHaveBeenCalledTimes(calls - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(calls);
    }
    s.setIntervalMs(2 * MINUTE);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(3);
    s.dispose();
  });

  it.each([
    ['the interval from a read that succeeded', true, 60, 58],
    ['the shortest delay from a read that failed', false, 60, 3],
    ['the shortest delay from a read that succeeded, over a shorter interval', true, 1, 3],
  ])('counts a skipped refresh from the last read: %s', async (_name, succeeded, intervalMinutes, expectedMinutes) => {
    const outcomes: RunOutcome[] = [{ ageMs: 2 * MINUTE, succeeded }];
    const run = vi.fn(async () => outcomes.shift() ?? 'success');
    const s = new RefreshScheduler(run, intervalMinutes * MINUTE, undefined, true, 5 * MINUTE);
    await s.refresh();
    await vi.advanceTimersByTimeAsync(expectedMinutes * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(Math.max(intervalMinutes, 5) * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(2);
    s.dispose();
  });

  it('keeps the backoff of earlier failures when a refresh is skipped after a read that failed', async () => {
    const outcomes: RunOutcome[] = ['failure', 'failure', 'failure', 'failure', { ageMs: 2 * MINUTE, succeeded: false }];
    const run = vi.fn(async () => outcomes.shift() ?? 'success');
    const s = new RefreshScheduler(run, 5 * MINUTE, undefined, true, 5 * MINUTE);
    for (let i = 0; i < 5; i++) await s.refresh();
    await vi.advanceTimersByTimeAsync(6 * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(6);
    s.dispose();
  });

  it('runs a manual refresh that joined a skipped automatic one', async () => {
    const triggers: RefreshTrigger[] = [];
    const s = new RefreshScheduler(async (trigger) => {
      triggers.push(trigger);
      return trigger === 'auto' ? { ageMs: 0, succeeded: true } : 'success';
    }, 5 * MINUTE);
    void s.refresh('auto');
    await s.refresh('manual');
    expect(triggers).toEqual(['auto', 'manual']);
    s.dispose();
  });

  it('backs off after failures and goes back to the interval after a success', async () => {
    const { run, scheduler: s } = scheduler(['failure', 'failure', 'failure', 'success']);
    await s.refresh();
    expect(s.consecutiveFailures).toBe(1);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(run).toHaveBeenCalledTimes(4);
    expect(s.consecutiveFailures).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run).toHaveBeenCalledTimes(5);
    s.dispose();
  });

  it('waits at most 30 minutes between retries', async () => {
    const { run, scheduler: s } = scheduler(Array<RefreshOutcome>(20).fill('failure'));
    await s.refresh();
    await vi.advanceTimersByTimeAsync((1 + 2 + 4 + 8 + 16) * MINUTE);
    expect(run).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(30 * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(7);
    s.dispose();
  });

  it('keeps the failure count after an interrupted refresh', async () => {
    const { run, scheduler: s } = scheduler(['failure', 'interrupted', 'failure', 'success']);
    await s.refresh();
    expect(s.consecutiveFailures).toBe(1);
    await s.refresh();
    expect(s.consecutiveFailures).toBe(1);
    await s.refresh();
    expect(s.consecutiveFailures).toBe(2);
    // The next retry waits 2 minutes, not 4.
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(run).toHaveBeenCalledTimes(4);
    expect(s.consecutiveFailures).toBe(0);
    s.dispose();
  });

  it('counts a refresh that throws as a failure', async () => {
    const s = new RefreshScheduler(() => Promise.reject(new Error('boom')), 5 * MINUTE);
    await s.refresh();
    expect(s.consecutiveFailures).toBe(1);
    s.dispose();
  });

  it('shares a refresh that is running instead of starting another', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const run = vi.fn(() => new Promise<RefreshOutcome>((resolve) => (finish = resolve)));
    const s = new RefreshScheduler(run, 5 * MINUTE);
    const first = s.refresh();
    const second = s.refresh();
    expect(second).toBe(first);
    finish('success');
    await first;
    expect(run).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it('reschedules a manual refresh from its end', async () => {
    const { run, scheduler: s } = scheduler([]);
    await s.refresh();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    await s.refresh();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(run).toHaveBeenCalledTimes(3);
    s.dispose();
  });

  it('refreshes again after the refresh that is running', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const run = vi.fn(() => new Promise<RefreshOutcome>((resolve) => (finish = resolve)));
    const s = new RefreshScheduler(run, 5 * MINUTE);
    void s.refresh();
    const again = s.refreshAgain();
    expect(run).toHaveBeenCalledTimes(1);
    finish('success');
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    finish('success');
    await again;
    s.dispose();
  });

  it('applies a new interval from now', async () => {
    const { run, scheduler: s } = scheduler([]);
    await s.refresh();
    s.setIntervalMs(1 * MINUTE);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    s.dispose();
  });

  function triggered(outcomes: RefreshOutcome[], intervalMs = 5 * MINUTE) {
    const triggers: RefreshTrigger[] = [];
    const run = vi.fn(async (trigger: RefreshTrigger) => {
      triggers.push(trigger);
      return outcomes.shift() ?? 'success';
    });
    return { run, triggers, scheduler: new RefreshScheduler(run, intervalMs) };
  }

  it('tells the run whether the user asked for it', async () => {
    const { triggers, scheduler: s } = triggered([]);
    await s.refresh();
    await s.refresh('manual');
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(triggers).toEqual(['auto', 'manual', 'auto']);
    s.dispose();
  });

  it('keeps asking at the interval without backoff while halted, and only as automatic runs', async () => {
    const { run, triggers, scheduler: s } = triggered(['halt', 'halt', 'halt', 'halt', 'success']);
    await s.refresh();
    expect(s.isHalted).toBe(true);
    expect(s.consecutiveFailures).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    // A new interval applies from now while halted.
    s.setIntervalMs(1 * MINUTE);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(run).toHaveBeenCalledTimes(3);
    // An automatic refresh (such as after a setting changed) stays halted.
    await s.refreshAgain();
    expect(s.isHalted).toBe(true);
    expect(triggers).toEqual(['auto', 'auto', 'auto', 'auto']);
    // The stop ended (for example, by a manual refresh in another window): the next automatic run reads.
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(s.isHalted).toBe(false);
    expect(s.consecutiveFailures).toBe(0);
    expect(triggers).toEqual(['auto', 'auto', 'auto', 'auto', 'auto']);
    s.dispose();
  });

  it('resumes after a manual refresh while halted', async () => {
    const { triggers, scheduler: s } = triggered(['halt', 'success']);
    await s.refresh();
    await s.refresh('manual');
    expect(s.isHalted).toBe(false);
    expect(s.consecutiveFailures).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(triggers).toEqual(['auto', 'manual', 'auto']);
    s.dispose();
  });

  it('runs a manual refresh again after it was interrupted', async () => {
    const { triggers, scheduler: s } = triggered(['halt', 'interrupted', 'success']);
    await s.refresh();
    await s.refresh('manual');
    expect(s.isHalted).toBe(true);
    // For example after a setting changed under it.
    await s.refreshAgain();
    expect(triggers).toEqual(['auto', 'manual', 'manual']);
    expect(s.isHalted).toBe(false);
    s.dispose();
  });

  it('runs a manual refresh asked for during a halted automatic one after it', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const triggers: RefreshTrigger[] = [];
    const run = vi.fn((trigger: RefreshTrigger) => {
      triggers.push(trigger);
      return new Promise<RefreshOutcome>((resolve) => (finish = resolve));
    });
    const s = new RefreshScheduler(run, 5 * MINUTE);
    void s.refresh();
    const manual = s.refresh('manual');
    finish('halt');
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    finish('success');
    await manual;
    expect(triggers).toEqual(['auto', 'manual']);
    s.dispose();
  });

  it('does not run a manual refresh again when the automatic one it shared read the values', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const run = vi.fn(() => new Promise<RefreshOutcome>((resolve) => (finish = resolve)));
    const s = new RefreshScheduler(run, 5 * MINUTE);
    void s.refresh();
    const manual = s.refresh('manual');
    finish('failure');
    await manual;
    expect(run).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it('leaves no timer after dispose, even when a refresh was running', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const run = vi.fn(() => new Promise<RefreshOutcome>((resolve) => (finish = resolve)));
    const s = new RefreshScheduler(run, 5 * MINUTE);
    const running = s.refresh();
    s.dispose();
    finish('failure');
    await running;
    expect(vi.getTimerCount()).toBe(0);
    await s.refresh();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not refresh or keep a timer while paused, and refreshes at once when resumed', async () => {
    const { run, scheduler: s } = scheduler([]);
    await s.refresh();
    expect(vi.getTimerCount()).toBe(1);
    s.pause();
    expect(s.isPaused).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await s.refresh('manual');
    await s.refreshAgain();
    s.setIntervalMs(MINUTE);
    expect(vi.getTimerCount()).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);

    await s.resume();
    expect(s.isPaused).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(run).toHaveBeenCalledTimes(3);
    s.dispose();
  });

  it('schedules nothing after a refresh that was running when paused', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const run = vi.fn(() => new Promise<RefreshOutcome>((resolve) => (finish = resolve)));
    const s = new RefreshScheduler(run, 5 * MINUTE);
    const running = s.refresh();
    s.pause();
    finish('success');
    await running;
    expect(vi.getTimerCount()).toBe(0);
    s.dispose();
  });

  it('forgets the backoff when resumed, after the refresh that was running has ended', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const run = vi.fn(() => new Promise<RefreshOutcome>((resolve) => (finish = resolve)));
    const s = new RefreshScheduler(run, 5 * MINUTE);
    void s.refresh();
    finish('failure');
    await vi.waitFor(() => expect(s.consecutiveFailures).toBe(1));
    const running = s.refresh('manual');
    s.pause();
    const resumed = s.resume();
    finish('interrupted');
    await running;
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    finish('success');
    await resumed;
    expect(s.consecutiveFailures).toBe(0);
    s.dispose();
  });

  it('does nothing when resumed without being paused', async () => {
    const { run, scheduler: s } = scheduler([]);
    await s.resume();
    expect(run).not.toHaveBeenCalled();
    s.dispose();
  });

  it('does not run an interrupted manual refresh as manual after a pause and resume', async () => {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const triggers: RefreshTrigger[] = [];
    const run = vi.fn((trigger: RefreshTrigger) => {
      triggers.push(trigger);
      return new Promise<RefreshOutcome>((resolve) => (finish = resolve));
    });
    const s = new RefreshScheduler(run, 5 * MINUTE);
    const running = s.refresh('manual');
    s.pause();
    const resumed = s.resume();
    finish('interrupted');
    await running;
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    finish('halt');
    await resumed;
    expect(triggers).toEqual(['manual', 'auto']);
    s.dispose();
  });

  describe('with the automatic refresh off', () => {
    /** A scheduler whose runs end when the test says so. */
    function controlled(automatic: boolean) {
      let finish: (outcome: RefreshOutcome) => void = () => undefined;
      const triggers: RefreshTrigger[] = [];
      const run = (trigger: RefreshTrigger): Promise<RefreshOutcome> => {
        triggers.push(trigger);
        return new Promise((resolve) => (finish = resolve));
      };
      const s = new RefreshScheduler(run, 5 * MINUTE, undefined, automatic);
      return { triggers, scheduler: s, finish: (outcome: RefreshOutcome) => finish(outcome) };
    }

    it('runs only manual refreshes and keeps no timer, even after a failure', async () => {
      const triggers: RefreshTrigger[] = [];
      const outcomes: RefreshOutcome[] = ['success', 'failure', 'halt'];
      const s = new RefreshScheduler(async (trigger) => {
        triggers.push(trigger);
        return outcomes.shift() ?? 'success';
      }, 5 * MINUTE, undefined, false);
      await s.refresh();
      await s.refreshAgain();
      s.setIntervalMs(MINUTE);
      expect(triggers).toEqual([]);
      for (let i = 0; i < 3; i++) {
        await s.refresh('manual');
        expect(vi.getTimerCount()).toBe(0);
      }
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(triggers).toEqual(['manual', 'manual', 'manual']);
      s.dispose();
    });

    it('does not read when it is resumed', async () => {
      const { triggers, scheduler: s } = controlled(false);
      s.pause();
      await s.resume();
      expect(triggers).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      s.dispose();
    });

    it('runs an interrupted manual refresh again', async () => {
      const { triggers, scheduler: s, finish } = controlled(false);
      const running = s.refresh('manual');
      const again = s.refreshAgain();
      finish('interrupted');
      await running;
      await vi.waitFor(() => expect(triggers).toEqual(['manual', 'manual']));
      finish('success');
      await again;
      await s.refreshAgain();
      expect(triggers).toHaveLength(2);
      s.dispose();
    });

    it('refreshes at once and at the interval when turned on, without the earlier backoff', async () => {
      const { triggers, scheduler: s, finish } = controlled(false);
      const failing = s.refresh('manual');
      finish('failure');
      await failing;
      const turnedOn = s.setAutomatic(true);
      expect(s.consecutiveFailures).toBe(0);
      finish('success');
      await turnedOn;
      await s.setAutomatic(true);
      expect(triggers).toEqual(['manual', 'auto']);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(triggers).toEqual(['manual', 'auto', 'auto']);
      s.dispose();
    });

    it('joins the manual refresh that is running when turned on', async () => {
      const { triggers, scheduler: s, finish } = controlled(false);
      void s.refresh('manual');
      const turnedOn = s.setAutomatic(true);
      finish('success');
      await turnedOn;
      expect(triggers).toEqual(['manual']);
      expect(vi.getTimerCount()).toBe(1);
      s.dispose();
    });

    it('drops the timer when turned off, also after the refresh that is running', async () => {
      const { triggers, scheduler: s, finish } = controlled(true);
      const first = s.refresh();
      finish('success');
      await first;
      expect(vi.getTimerCount()).toBe(1);
      await s.setAutomatic(false);
      expect(vi.getTimerCount()).toBe(0);

      void s.setAutomatic(true);
      await s.setAutomatic(false);
      finish('failure');
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(triggers).toEqual(['auto', 'auto']);
      s.dispose();
    });

    it('stays paused when turned on, and reads when resumed', async () => {
      const { triggers, scheduler: s, finish } = controlled(false);
      s.pause();
      await s.setAutomatic(true);
      expect(triggers).toEqual([]);
      const resumed = s.resume();
      await vi.waitFor(() => expect(triggers).toEqual(['auto']));
      finish('success');
      await resumed;
      s.dispose();
    });
  });
});
