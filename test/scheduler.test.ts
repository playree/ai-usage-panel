import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BACKOFF_MS,
  nextDelayMs,
  RefreshScheduler,
  refreshIntervalMs,
  type RefreshOutcome,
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
});
