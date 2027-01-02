import type { ChildProcess } from 'node:child_process';
import { PROVIDER_TITLES, type Provider, type ProviderIssue, type ProviderState, type UsageSnapshot } from '../model';
import type { ExecutableResult } from './executable';
import type { WorkDirectory } from './workDirectory';

/*
 * What the providers share: the state they show and its listeners, the cached snapshot, the warnings logged once, and
 * the wording of a CLI that cannot be used. How each one runs its CLI stays in its own class.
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

const CLI_NAMES: Readonly<Record<Provider, string>> = {
  claude: 'Claude Code CLI',
  codex: 'Codex CLI',
  antigravity: 'Antigravity CLI',
};

/** The command of each CLI, without an extension. */
export const CLI_COMMANDS: Readonly<Record<Provider, string>> = { claude: 'claude', codex: 'codex', antigravity: 'agy' };

/** The refresh was overtaken by restart() or dispose(): its result is dropped. */
export class InterruptedError extends Error {}

/** A refresh failure with a message safe to log. */
export class RefreshError extends Error {
  constructor(message: string, readonly issue: ProviderIssue) {
    super(message);
  }
}

/** The CLI cannot be used; the message is logged once. */
export class SetupError extends Error {
  constructor(readonly status: 'notConfigured' | 'unsupported', readonly detail: string, readonly issue?: ProviderIssue) {
    super(detail);
  }
}

export type CliVersion = readonly [number, number, number];

export function isVersionAtLeast(version: CliVersion, minimum: CliVersion): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== minimum[i]) return version[i] > minimum[i];
  }
  return true;
}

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
  const command = CLI_COMMANDS[provider];
  if (executable.kind === 'unsupportedShim') {
    return {
      detail: `only a script shim of the ${CLI_NAMES[provider]} (${command}.cmd) was found, which is not supported yet; set ${setting} to ${command}.exe`,
      issue: 'cliScriptShim',
    };
  }
  return executable.source === 'setting'
    ? { detail: `the file of ${setting} cannot be run`, issue: 'cliSettingNotRunnable' }
    : { detail: `the ${CLI_NAMES[provider]} (${command}) was not found on PATH`, issue: 'cliNotFound' };
}

/** The detail of a CLI that could not be started because of the spawn error code. */
export function cliStartFailure(provider: Provider, code: string): string {
  return `the ${CLI_NAMES[provider]} could not be started (${code})`;
}

/** Throws when a process could not be started: the CLI cannot be run, or another error. */
export function checkSpawned(provider: Provider, { spawnErrorCode }: { spawnErrorCode: string | null }): void {
  if (spawnErrorCode === null) return;
  if (NOT_RUNNABLE_CODES.has(spawnErrorCode)) {
    throw new SetupError('notConfigured', cliStartFailure(provider, spawnErrorCode), 'cliStart');
  }
  throw new RefreshError(`spawn failed (${spawnErrorCode})`, 'cliStart');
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
    if (snapshot.observedAtMs <= (shown?.observedAtMs ?? 0)) return;
    if (snapshot.observedAtMs <= (lastAttemptAtMs ?? 0)) {
      // Keep the newer failure, but it cannot validate limits from before a confirmed sign-out.
      if (snapshot.signedOut && shown !== null) this.setState({ ...this.state, snapshot: null });
      return;
    }
    const stop = autoRefreshStopped === true ? { autoRefreshStopped } : {};
    if (snapshot.signedOut) {
      this.setState({ status: 'unauthenticated', snapshot: null, lastAttemptAtMs: snapshot.observedAtMs, ...stop });
    } else {
      this.setState({ status: 'cached', snapshot, lastAttemptAtMs, ...stop });
    }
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

  /** The CLI that was found, or a SetupError that says why it cannot be used. */
  protected requireExecutable(executable: ExecutableResult): FoundExecutable {
    this.warnIgnoredSetting(executable);
    if (executable.kind === 'found') return executable;
    const { detail, issue } = executableProblem(this.provider, executable);
    throw new SetupError('notConfigured', detail, issue);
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
