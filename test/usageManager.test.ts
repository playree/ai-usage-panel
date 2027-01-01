import { describe, expect, it, vi } from 'vitest';
import type { Provider, ProviderState } from '../src/model';
import { RefreshScheduler, type RefreshOutcome } from '../src/services/scheduler';
import { UsageManager, type ProviderSource } from '../src/services/usageManager';
import { EMPTY } from './helpers/views';

class FakeSource implements ProviderSource {
  currentState: ProviderState = { status: 'unknown', snapshot: null, lastAttemptAtMs: null };
  private readonly listeners = new Set<(state: ProviderState) => void>();

  onDidChangeState(listener: (state: ProviderState) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  set(state: ProviderState): void {
    this.currentState = state;
    for (const listener of this.listeners) listener(state);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

function sources(given: Partial<Record<Provider, FakeSource>> = {}): Record<Provider, FakeSource> {
  return { claude: new FakeSource(), codex: new FakeSource(), antigravity: new FakeSource(), ...given };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Timers that never fire, so that only the calls of a test run. */
const idleTimers = { setTimeout: () => 0, clearTimeout: () => undefined };

describe('UsageManager', () => {
  it('passes on the state changes of the providers', () => {
    const claude = new FakeSource();
    const codex = new FakeSource();
    const manager = new UsageManager(sources({ claude, codex }), async () => undefined);
    const listener = vi.fn();
    manager.onDidChange(listener);

    const ok: ProviderState = { status: 'unauthenticated', snapshot: null, lastAttemptAtMs: 1 };
    codex.set(ok);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].states).toEqual({ claude: claude.currentState, codex: ok, antigravity: EMPTY });
    expect(manager.view.states.codex).toBe(ok);
  });

  it('tells the views when the refresh mode changes', () => {
    const manager = new UsageManager(sources(), async () => undefined);
    const listener = vi.fn();
    manager.onDidChange(listener);
    expect(manager.view.automatic).toBe(true);
    manager.setAutomatic(false);
    manager.setAutomatic(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].automatic).toBe(false);
  });

  it('shows a provider as refreshing while its run is going on', async () => {
    const manager = new UsageManager(sources(), async () => undefined);
    const seen: boolean[] = [];
    manager.onDidChange((view) => seen.push(view.refreshing.claude));
    const run = deferred<RefreshOutcome>();
    const tracked = manager.track('claude', () => run.promise);

    const outcome = tracked('auto');
    expect(manager.view.refreshing).toEqual({ claude: true, codex: false, antigravity: false });
    expect(manager.isRefreshing).toBe(true);
    run.resolve('halt');
    await expect(outcome).resolves.toBe('halt');
    expect(manager.view.refreshing.claude).toBe(false);
    expect(manager.isRefreshing).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  it('does not show a run that is not to be shown', async () => {
    const manager = new UsageManager(sources(), async () => undefined);
    const listener = vi.fn();
    manager.onDidChange(listener);
    const run = vi.fn(async (): Promise<RefreshOutcome> => 'halt');
    const tracked = manager.track('claude', run, (trigger) => trigger === 'manual');

    await expect(tracked('auto')).resolves.toBe('halt');
    expect(run).toHaveBeenCalledWith('auto', expect.any(Function));
    expect(listener).not.toHaveBeenCalled();
    await tracked('manual');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('shows a run that was not shown from its start once it starts reading, until it ends', async () => {
    const manager = new UsageManager(sources(), async () => undefined);
    const seen: boolean[] = [];
    manager.onDidChange((view) => seen.push(view.refreshing.claude));
    const read = deferred<RefreshOutcome>();
    const checked = deferred<void>();
    const tracked = manager.track(
      'claude',
      async (_trigger, reading) => {
        await checked.promise;
        reading();
        reading();
        return read.promise;
      },
      () => false,
    );

    const outcome = tracked('auto');
    expect(manager.view.refreshing.claude).toBe(false);
    checked.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manager.view.refreshing.claude).toBe(true);
    read.resolve('success');
    await outcome;
    expect(manager.view.refreshing.claude).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  it('tells the observer when a shown run starts and ends, with its outcome and duration', async () => {
    const events: unknown[][] = [];
    let now = 1_000;
    const manager = new UsageManager(
      sources(),
      async () => undefined,
      {
        started: (...args) => events.push(['started', ...args]),
        finished: (...args) => events.push(['finished', ...args]),
      },
      () => now,
    );
    const read = deferred<RefreshOutcome>();
    const tracked = manager.track('codex', () => read.promise);
    const outcome = tracked('manual');
    now = 3_500;
    read.resolve('success');
    await outcome;
    expect(events).toEqual([
      ['started', 'codex', 'manual'],
      ['finished', 'codex', 'manual', 'success', 2_500],
    ]);
  });

  it('does not tell the observer about a run that is not shown, and tells "error" for a run that throws', async () => {
    const events: unknown[][] = [];
    const manager = new UsageManager(sources(), async () => undefined, {
      started: (...args) => events.push(['started', ...args]),
      finished: (provider, trigger, outcome) => events.push(['finished', provider, trigger, outcome]),
    });
    await manager.track('claude', async (): Promise<RefreshOutcome> => 'halt', () => false)('auto');
    expect(events).toEqual([]);
    await expect(manager.track('codex', () => Promise.reject(new Error('failed')))('auto')).rejects.toThrow('failed');
    expect(events).toEqual([
      ['started', 'codex', 'auto'],
      ['finished', 'codex', 'auto', 'error'],
    ]);
  });

  it('shows whether each provider is turned on, and tells the views when it changes', () => {
    const manager = new UsageManager(sources(), async () => undefined);
    const listener = vi.fn();
    manager.onDidChange(listener);
    expect(manager.view.enabled).toEqual({ claude: true, codex: true, antigravity: true });
    manager.setEnabled('codex', false);
    manager.setEnabled('codex', false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].enabled).toEqual({ claude: true, codex: false, antigravity: true });
    manager.redraw();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('starts with a provider turned off when told so', () => {
    const manager = new UsageManager(sources(), async () => undefined, undefined, undefined, { antigravity: false });
    expect(manager.view.enabled).toEqual({ claude: true, codex: true, antigravity: false });
  });

  it('ends the refreshing state when the run throws', async () => {
    const manager = new UsageManager(sources(), async () => undefined);
    const tracked = manager.track('codex', () => Promise.reject(new Error('failed')));
    await expect(tracked('manual')).rejects.toThrow('failed');
    expect(manager.view.refreshing.codex).toBe(false);
  });

  it('joins a refresh on demand that is already running instead of starting another', async () => {
    const run = deferred<void>();
    const refreshAll = vi.fn(() => run.promise);
    const manager = new UsageManager(sources(), refreshAll);

    const first = manager.refreshAll();
    const second = manager.refreshAll();
    expect(second).toBe(first);
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(1);
    run.resolve();
    await first;

    await manager.refreshAll();
    expect(refreshAll).toHaveBeenCalledTimes(2);
  });

  it('does not reject when the refresh fails', async () => {
    const manager = new UsageManager(sources(), () =>
      Promise.reject(new Error('failed')),
    );
    await expect(manager.refreshAll()).resolves.toBeUndefined();
  });

  it('reads each provider once when refreshed repeatedly through the schedulers', async () => {
    const claudeRun = deferred<RefreshOutcome>();
    const codexRun = deferred<RefreshOutcome>();
    const claudeRead = vi.fn(() => claudeRun.promise);
    const codexRead = vi.fn(() => codexRun.promise);
    const manager: UsageManager = new UsageManager(sources(), () =>
      Promise.all([claudeScheduler.refresh('manual'), codexScheduler.refresh('manual')]),
    );
    const claudeScheduler = new RefreshScheduler(manager.track('claude', claudeRead), 300_000, idleTimers);
    const codexScheduler = new RefreshScheduler(manager.track('codex', codexRead), 300_000, idleTimers);

    const refreshes = [manager.refreshAll(), manager.refreshAll(), manager.refreshAll()];
    await Promise.resolve();
    expect(manager.view.refreshing).toEqual({ claude: true, codex: true, antigravity: false });
    claudeRun.resolve('success');
    codexRun.resolve('success');
    await Promise.all(refreshes);
    expect(claudeRead).toHaveBeenCalledTimes(1);
    expect(codexRead).toHaveBeenCalledTimes(1);
    expect(manager.isRefreshing).toBe(false);
  });

  it('stops passing on changes when disposed', () => {
    const claude = new FakeSource();
    const manager = new UsageManager(sources({ claude }), async () => undefined);
    const listener = vi.fn();
    manager.onDidChange(listener);
    manager.dispose();
    expect(claude.listenerCount).toBe(0);
    claude.set({ status: 'ok', snapshot: null, lastAttemptAtMs: 1 });
    expect(listener).not.toHaveBeenCalled();
  });
});
