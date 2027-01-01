import type { ChildProcess } from 'node:child_process';
import { PROVIDER_TITLES, type Provider, type ProviderIssue, type ProviderState, type UsageSnapshot } from '../model';
import type { ExecutableResult } from './executable';
import type { WorkDirectory } from './workDirectory';

/*
 * What the Claude and Codex providers share: the state they show and its listeners, the cached snapshot, the warnings
 * logged once, and the wording of a CLI that cannot be used. How each one runs its CLI stays in its own class.
 */

export type Logger = {
  info(message: string): void;
  warn(message: string): void;
};

export type UsageCacheLike = {
  read(provider: Provider): Promise<UsageSnapshot | null>;
  write(snapshot: UsageSnapshot): Promise<unknown>;
};

export type FoundExecutable = Extract<ExecutableResult, { kind: 'found' }>;

/** Spawn errors that mean the file cannot be run as the CLI. */
export const NOT_RUNNABLE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ENOEXEC']);

const CLI_NAMES: Readonly<Record<Provider, string>> = { claude: 'Claude Code CLI', codex: 'Codex CLI' };

export function isRunning(child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

/** Where the CLI was found, for the log, such as `from PATH`. */
export function executableSource(provider: Provider, executable: FoundExecutable): string {
  return executable.source === 'setting' ? `from aiUsagePanel.${provider}.executablePath` : 'from PATH';
}

/** Why the CLI cannot be used, for the log (detail) and the views (issue). */
export function executableProblem(
  provider: Provider,
  executable: Exclude<ExecutableResult, { kind: 'found' }>,
): { detail: string; issue: ProviderIssue } {
  const setting = `aiUsagePanel.${provider}.executablePath`;
  if (executable.kind === 'unsupportedShim') {
    return {
      detail: `only a script shim of the ${CLI_NAMES[provider]} (${provider}.cmd) was found, which is not supported yet; set ${setting} to ${provider}.exe`,
      issue: 'cliScriptShim',
    };
  }
  return executable.source === 'setting'
    ? { detail: `the file of ${setting} cannot be run`, issue: 'cliSettingNotRunnable' }
    : { detail: `the ${CLI_NAMES[provider]} (${provider}) was not found on PATH`, issue: 'cliNotFound' };
}

/** The detail of a CLI that could not be started because of the spawn error code. */
export function cliStartFailure(provider: Provider, code: string): string {
  return `the ${CLI_NAMES[provider]} could not be started (${code})`;
}

export abstract class ProviderBase {
  private state: ProviderState = { status: 'unknown', snapshot: null, lastAttemptAtMs: null };
  private readonly listeners = new Set<(state: ProviderState) => void>();
  /** Warnings about the setup, logged once until a read succeeds or the provider restarts. */
  protected readonly loggedWarnings = new Set<string>();
  protected disposed = false;

  constructor(
    protected readonly provider: Provider,
    private readonly shared: { cache: UsageCacheLike; log: Logger },
  ) {}

  get currentState(): ProviderState {
    return this.state;
  }

  onDidChangeState(listener: (state: ProviderState) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Shows the saved snapshot (as cached) when it is newer than what is shown and than the last attempt to read: at
   * startup, and when another window has read the values since. It starts no CLI.
   */
  async loadCached(): Promise<void> {
    const snapshot = await this.shared.cache.read(this.provider);
    if (snapshot === null || this.disposed) return;
    const { snapshot: shown, lastAttemptAtMs, autoRefreshStopped } = this.state;
    if (snapshot.observedAtMs <= Math.max(shown?.observedAtMs ?? 0, lastAttemptAtMs ?? 0)) return;
    this.setState({ status: 'cached', snapshot, lastAttemptAtMs, ...(autoRefreshStopped === true ? { autoRefreshStopped } : {}) });
  }

  /** Marks the provider as stopped and drops the listeners. */
  protected markDisposed(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  protected setState(state: ProviderState): ProviderState {
    this.state = state;
    for (const listener of this.listeners) listener(state);
    return state;
  }

  protected warnOnce(message: string): void {
    if (this.loggedWarnings.has(message)) return;
    this.loggedWarnings.add(message);
    this.shared.log.warn(message);
  }

  /** Logs once that the executable setting was ignored. */
  protected warnIgnoredSetting(executable: ExecutableResult): void {
    if (executable.ignoredSetting) {
      this.warnOnce(`${PROVIDER_TITLES[this.provider]}: aiUsagePanel.${this.provider}.executablePath is not an absolute path and is ignored`);
    }
  }

  /** Removes a temporary working directory, logging the failure with the given message. */
  protected async cleanupWorkDirectory(workDirectory: WorkDirectory, failureMessage: string): Promise<void> {
    try {
      await workDirectory.cleanup?.();
    } catch {
      this.shared.log.warn(failureMessage);
    }
  }
}
