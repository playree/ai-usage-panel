import type { Provider, ProviderState } from '../model';
import type { RefreshOutcome, RefreshTrigger } from './scheduler';

/*
 * Gathers the states of the Claude and Codex providers, and whether each is reading now, for the status bar and the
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
};

export class UsageManager {
  private readonly listeners = new Set<(view: UsageView) => void>();
  private readonly subscriptions: Array<{ dispose(): void }>;
  private readonly running: Record<Provider, number> = { claude: 0, codex: 0 };
  private manualRefresh: Promise<void> | null = null;
  private disposed = false;

  /**
   * @param refreshAll Reads every provider on demand (the schedulers' manual refresh). It is called by refreshAll(),
   * after the constructor has returned.
   */
  constructor(
    private readonly sources: Record<Provider, ProviderSource>,
    private readonly refreshAllProviders: () => Promise<unknown>,
  ) {
    this.subscriptions = (Object.keys(sources) as Provider[]).map((provider) =>
      sources[provider].onDidChangeState(() => this.fire()),
    );
  }

  get view(): UsageView {
    return {
      states: { claude: this.sources.claude.currentState, codex: this.sources.codex.currentState },
      refreshing: { claude: this.running.claude > 0, codex: this.running.codex > 0 },
    };
  }

  /** Whether any provider is reading now. */
  get isRefreshing(): boolean {
    return this.running.claude > 0 || this.running.codex > 0;
  }

  onDidChange(listener: (view: UsageView) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Wraps the run of a provider's scheduler, so that the views show while it reads.
   *
   * @param showsFromStart Whether a run is shown from its start. A run that may only check whether the automatic
   * refresh can go on (Claude while it is stopped) is not, so that the views do not flicker at every interval: it is
   * shown from when it calls `reading` (the check passed, for example after another window resumed the refresh) to its
   * end.
   */
  track(
    provider: Provider,
    run: (trigger: RefreshTrigger, reading: () => void) => Promise<RefreshOutcome>,
    showsFromStart: (trigger: RefreshTrigger) => boolean = () => true,
  ): (trigger: RefreshTrigger) => Promise<RefreshOutcome> {
    return async (trigger) => {
      let shown = false;
      const reading = (): void => {
        if (shown) return;
        shown = true;
        this.running[provider]++;
        this.fire();
      };
      if (showsFromStart(trigger)) reading();
      try {
        return await run(trigger, reading);
      } finally {
        if (shown) {
          this.running[provider]--;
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
