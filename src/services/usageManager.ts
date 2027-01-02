import { PROVIDERS, type Provider, type ProviderState } from '../model';
import type { RefreshOutcome, RefreshTrigger, RunOutcome } from './scheduler';

/*
 * Gathers the states of the providers, and whether each is reading now, for the status bar and the
 * panel. It does not depend on the VS Code API.
 */

export type ProviderSource = {
  readonly currentState: ProviderState;
  onDidChangeState(listener: (state: ProviderState) => void): { dispose(): void };
};

export type UsageView = {
  states: Record<Provider, ProviderState>;
  /** Whether a read of the provider (automatic or manual) is running. */
  refreshing: Record<Provider, boolean>;
  /** Whether the provider is turned on (`aiUsagePanel.<provider>.enabled`): one that is off is not shown. */
  enabled: Record<Provider, boolean>;
  /** Whether the usage is refreshed automatically (`aiUsagePanel.refreshMode`), not only on demand. */
  automatic: boolean;
};

/** Told when a shown run of a provider's scheduler starts and ends, for the output channel. */
export type RunObserver = {
  started(provider: Provider, trigger: RefreshTrigger): void;
  finished(provider: Provider, trigger: RefreshTrigger, outcome: RefreshOutcome | 'error', durationMs: number): void;
};

function forEachProvider<T>(value: (provider: Provider) => T): Record<Provider, T> {
  return Object.fromEntries(PROVIDERS.map((provider) => [provider, value(provider)])) as Record<Provider, T>;
}

export class UsageManager {
  private readonly listeners = new Set<(view: UsageView) => void>();
  private readonly subscriptions: Array<{ dispose(): void }>;
  private readonly running: Record<Provider, number> = forEachProvider(() => 0);
  private readonly enabled: Record<Provider, boolean>;
  private automatic = true;
  private manualRefresh: Promise<void> | null = null;
  private disposed = false;

  /**
   * @param refreshAll Reads every provider on demand (the schedulers' manual refresh). It is called by refreshAll(),
   * after the constructor has returned.
   * @param observer Told when the runs wrapped by track() start and end.
   * @param now The clock for the run durations.
   * @param enabled Which providers are turned on at first (see setEnabled): all but the ones given as false.
   */
  constructor(
    private readonly sources: Record<Provider, ProviderSource>,
    private readonly refreshAllProviders: () => Promise<unknown>,
    private readonly observer?: RunObserver,
    private readonly now: () => number = Date.now,
    enabled: Partial<Record<Provider, boolean>> = {},
  ) {
    this.enabled = forEachProvider((provider) => enabled[provider] ?? true);
    this.subscriptions = PROVIDERS.map((provider) =>
      sources[provider].onDidChangeState(() => this.fire()),
    );
  }

  get view(): UsageView {
    return {
      states: forEachProvider((provider) => this.sources[provider].currentState),
      refreshing: forEachProvider((provider) => this.running[provider] > 0),
      enabled: { ...this.enabled },
      automatic: this.automatic,
    };
  }

  /** Shows or hides a provider in the views. Its scheduler is paused or resumed by the caller. */
  setEnabled(provider: Provider, enabled: boolean): void {
    if (this.enabled[provider] === enabled) return;
    this.enabled[provider] = enabled;
    this.fire();
  }

  /** Tells the views whether the usage is refreshed automatically. The schedulers are changed by the caller. */
  setAutomatic(automatic: boolean): void {
    if (this.automatic === automatic) return;
    this.automatic = automatic;
    this.fire();
  }

  /** Tells the views to draw again, for example after a setting of theirs changed. */
  redraw(): void {
    this.fire();
  }

  /** Whether any provider is reading now. */
  get isRefreshing(): boolean {
    return PROVIDERS.some((provider) => this.running[provider] > 0);
  }

  onDidChange(listener: (view: UsageView) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Wraps the run of a provider's scheduler, so that the views show while it reads.
   *
   * @param showsFromStart Whether a run is shown from its start. A run that may only check whether the automatic
   * refresh can go on (Claude while it is stopped, or Antigravity soon after another window read it) is not, so that the views do not flicker at every interval: it is
   * shown from when it calls `reading` (the check passed, for example after another window resumed the refresh) to its
   * end.
   */
  track(
    provider: Provider,
    run: (trigger: RefreshTrigger, reading: () => void) => Promise<RunOutcome>,
    showsFromStart: (trigger: RefreshTrigger) => boolean = () => true,
  ): (trigger: RefreshTrigger) => Promise<RunOutcome> {
    return async (trigger) => {
      let shown = false;
      let startedAtMs = 0;
      const reading = (): void => {
        if (shown) return;
        shown = true;
        startedAtMs = this.now();
        this.observer?.started(provider, trigger);
        this.running[provider]++;
        this.fire();
      };
      if (showsFromStart(trigger)) reading();
      let outcome: RunOutcome | 'error' = 'error';
      try {
        outcome = await run(trigger, reading);
        return outcome;
      } finally {
        if (shown) {
          this.running[provider]--;
          // A refresh that is skipped never gets to reading(), so it is not told unless it was shown from its start.
          const told = typeof outcome === 'object' ? 'interrupted' : outcome;
          this.observer?.finished(provider, trigger, told, this.now() - startedAtMs);
          this.fire();
        }
      }
    };
  }

  /**
   * Reads every provider now (the refresh button and command). While one such refresh runs, another call joins it
   * instead of starting a second one.
   */
  refreshAll(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.manualRefresh ??= Promise.resolve()
      .then(() => this.refreshAllProviders())
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.manualRefresh = null;
      });
    return this.manualRefresh;
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    this.listeners.clear();
  }

  private fire(): void {
    if (this.disposed) return;
    const view = this.view;
    for (const listener of this.listeners) listener(view);
  }
}
