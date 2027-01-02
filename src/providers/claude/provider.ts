import { errorCode } from '../../errors';
import type { ProviderIssue, ProviderState } from '../../model';
import type { RefreshOutcome, RefreshTrigger } from '../../services/scheduler';
import {
  checkSpawned,
  executableSource,
  InterruptedError,
  ProviderBase,
  RefreshError,
  SetupError,
  type FoundExecutable,
  type Logger,
  type UsageCacheLike,
} from '../common';
import { executablePathForLog, type ExecutableResult } from '../executable';
import { ProcessRunner, type SpawnCli } from '../process';
import { RunGuardBusyError, type UsageRunGuard } from '../runGuard';
import { prepareWorkDirectory, type WorkDirectory } from '../workDirectory';
import {
  checkLocalCommand,
  classifyMissingReport,
  isVerifiedVersion,
  MIN_CLAUDE_VERSION,
  parseClaudeVersion,
  parseRateLimits,
  parseUsageStream,
  toSnapshot,
} from './parse';

/*
 * Reads the Claude subscription limits with the local `/usage` command of the Claude Code CLI:
 * `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode`, started without a
 * shell (a shell such as Git Bash could turn `/usage` into a path, which would then be sent as a prompt) from a
 * directory outside the workspace. Each command runs in its own process.
 *
 * `/usage` is handled by the CLI itself and sends no prompt. Before it runs, `claude --version` must be a version where
 * this was verified. Each run is marked pending on disk before it starts and verified from the result
 * (`local_command: "usage"`, `num_turns: 0`, `total_cost_usd: 0`). The pending marker stops automatic refreshes in
 * all windows, including after a reload, until a manual run can be verified.
 *
 * The output holds the session ID, the working directory and paths: it is never saved or logged, only summarized.
 */

export type ClaudeProviderOptions = {
  globalStorage: string;
  workspaceFolders: () => readonly string[];
  findExecutable: () => Promise<ExecutableResult>;
  cache: UsageCacheLike;
  log: Logger;
  runGuard: Pick<UsageRunGuard, 'withLock' | 'isPending' | 'markPending' | 'clearPending'>;
  isAutomatic?: () => boolean;
  spawn?: SpawnCli;
  now?: () => number;
  /** How long `/usage` may run before it is stopped. */
  usageTimeoutMs?: number;
  /** How long a version or authentication check may run before it is stopped. */
  versionTimeoutMs?: number;
  /** How long a stopped process may take to exit after SIGTERM before it is killed. */
  killTimeoutMs?: number;
  /**
   * How long dispose() lets a `/usage` that has started go on before it stops it: a run that ends in this time is
   * verified, so that closing or reloading a window does not stop the automatic refresh.
   */
  disposeGraceMs?: number;
  /** The most stdout that is read; a process that writes more is stopped. */
  maxOutputBytes?: number;
  /**
   * How long a read waits for each other window that has the lock (the wait starts again when the lock passes to
   * another window). By default, as long as a window can hold it.
   */
  lockWaitMs?: number;
};

export const USAGE_ARGS: readonly string[] = [
  '-p',
  '/usage',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--safe-mode',
];
const DEFAULT_USAGE_TIMEOUT_MS = 30_000;
const DEFAULT_VERSION_TIMEOUT_MS = 10_000;
const DEFAULT_KILL_TIMEOUT_MS = 3_000;
const DEFAULT_DISPOSE_GRACE_MS = 1_500;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
/** Time for the work under the lock besides the CLI processes (finding the CLI, the directory and the marker). */
const LOCK_WAIT_MARGIN_MS = 10_000;
const VERIFIED_VERSION = MIN_CLAUDE_VERSION.join('.');

export class ClaudeProvider extends ProviderBase {
  private readonly processes: ProcessRunner;
  private inFlight: Promise<ProviderState | null> | null = null;
  /** The CLI version and path logged last, so that they are logged again only when they change. */
  private loggedCli = '';
  /** Increased by restart(), so that a refresh that started before it does not report its result. */
  private generation = 0;
  /** Increased when the provider is turned off, so that the current refresh cannot start another process. */
  private launchGeneration = 0;
  private readonly now: () => number;
  private readonly usageTimeoutMs: number;
  private readonly versionTimeoutMs: number;
  private readonly disposeGraceMs: number;
  /** How long a read waits for another window: as long as that window can hold the lock. */
  private readonly lockWaitMs: number;

  constructor(private readonly options: ClaudeProviderOptions) {
    super('claude', options);
    this.now = options.now ?? Date.now;
    this.usageTimeoutMs = options.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
    this.versionTimeoutMs = options.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
    const killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    this.disposeGraceMs = options.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS;
    this.processes = new ProcessRunner({
      spawn: options.spawn,
      killTimeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    });
    // Under the lock, `--version` and `/usage` each run until their timeout, then SIGTERM, SIGKILL and giving up.
    this.lockWaitMs = options.lockWaitMs ?? this.versionTimeoutMs + this.usageTimeoutMs + 4 * killTimeoutMs + LOCK_WAIT_MARGIN_MS;
  }

  /**
   * Reads the limits now. Never throws.
   *
   * @param onReading Called when the read goes on past the check of a stopped automatic refresh (it then runs the CLI).
   */
  async refresh(trigger: RefreshTrigger = 'manual', onReading?: () => void): Promise<ProviderState> {
    return (await this.attempt(trigger, onReading)) ?? this.currentState;
  }

  /**
   * Reads the limits now, for the scheduler: `halt` when `/usage` may have used the limits or the automatic refresh is
   * stopped, `interrupted` when restart() or dispose() overtook the read.
   */
  async refreshOutcome(trigger: RefreshTrigger = 'manual', onReading?: () => void): Promise<RefreshOutcome> {
    const state = await this.attempt(trigger, onReading);
    if (state === null) return 'interrupted';
    if (state.autoRefreshStopped === true) return 'halt';
    return state.status === 'error' ? 'failure' : 'success';
  }

  /**
   * Drops a running read after a setting changed. A version or authentication check is stopped; a `/usage` that has
   * started is left to finish, so that it is still verified (its values are dropped). Stopping it would leave it
   * unverified and stop the automatic refresh.
   */
  restart(): Promise<void> {
    this.generation++;
    this.loggedWarnings.clear();
    this.loggedCli = '';
    return this.processes.stop('restart');
  }

  /** Prevents any further spawns by the current refresh. An active /usage can finish and be verified. */
  cancelPendingLaunches(): void {
    this.launchGeneration++;
  }

  /**
   * Stops a running read and drops the listeners. A `/usage` that has started may go on for a short time to be
   * verified. Resolves when the processes have exited (or were killed).
   */
  async dispose(): Promise<void> {
    this.markDisposed();
    await this.processes.stop('all', this.disposeGraceMs);
    await this.inFlight;
  }

  private attempt(trigger: RefreshTrigger, onReading?: () => void): Promise<ProviderState | null> {
    if (this.disposed) return Promise.resolve(null);
    // Two reads never run at once.
    this.inFlight ??= this.read(trigger, onReading).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** One read. Null when interrupted without a safety failure. */
  private async read(trigger: RefreshTrigger, onReading?: () => void): Promise<ProviderState | null> {
    const attemptAtMs = this.now();
    const generation = this.generation;
    const launchGeneration = this.launchGeneration;
    const overtaken = (): boolean => generation !== this.generation || this.disposed;
    const cannotLaunch = (): boolean =>
      overtaken() || launchGeneration !== this.launchGeneration || (trigger === 'auto' && this.options.isAutomatic?.() === false);
    const guard = this.options.runGuard;
    let stopped = this.currentState.autoRefreshStopped === true;
    let usageStarted = false;
    const settle = (state: ProviderState): ProviderState =>
      this.setState(stopped ? { ...state, autoRefreshStopped: true } : state);
    const failed = (detail: string, issue?: ProviderIssue): ProviderState => {
      this.options.log.warn(`Claude: refresh failed: ${detail}`);
      return settle({ status: 'error', snapshot: this.currentState.snapshot, lastAttemptAtMs: attemptAtMs, error: detail, issue });
    };
    let workDirectory: WorkDirectory | undefined;
    try {
      const read = await guard.withLock(async () => {
        const wasStopped = await guard.isPending();
        stopped = wasStopped;
        if (cannotLaunch()) throw new InterruptedError();
        if (trigger === 'auto' && stopped) return null;
        onReading?.();
        const found = this.requireExecutable(await this.options.findExecutable());
        const executable = found.path;
        if (cannotLaunch()) throw new InterruptedError();
        const directory = await prepareWorkDirectory(this.options.globalStorage, this.options.workspaceFolders());
        if (directory === null) {
          throw new SetupError('notConfigured', 'no working directory outside the workspace', 'noWorkDirectory');
        }
        workDirectory = directory;
        if (cannotLaunch()) throw new InterruptedError();
        await this.verifyVersion(found, directory.path);
        if (cannotLaunch()) throw new InterruptedError();

        await guard.markPending();
        stopped = true;
        if (cannotLaunch()) {
          if (!wasStopped) await guard.clearPending();
          stopped = wasStopped;
          throw new InterruptedError();
        }
        usageStarted = true;
        const usage = await this.processes.run(executable, [...USAGE_ARGS], directory.path, this.usageTimeoutMs, { stopOnRestart: false });
        const stream = parseUsageStream(usage.stdout);
        const check = checkLocalCommand(stream.result);
        const exit = usage.timedOut ? 'timed out' : usage.overflowed ? 'too much output' : (usage.signal ?? `code ${usage.code}`);
        // Only an exit with a code is a finished run: a process ended by a signal (for example, stopped by restart()
        // after it wrote the result) may not have finished.
        const didNotFinish = usage.timedOut || usage.overflowed || usage.code === null;
        const unverified = !check.ok ? check.reason : didNotFinish ? 'the process did not finish' : null;
        if (unverified === null || (usage.spawnErrorCode !== null && !wasStopped)) {
          await guard.clearPending();
          stopped = false;
        }
        return { usage, stream, unverified, exit, executable, directory };
      }, { maxWaitMs: this.lockWaitMs, waitForEachHolder: true, cancelled: cannotLaunch });
      if (read === null) {
        this.warnOnce('Claude: the automatic refresh is stopped until you refresh manually');
        return settle(this.currentState);
      }
      const { usage, stream, unverified, exit, executable, directory } = read;
      checkSpawned('claude', usage);
      if (usage.stderrLines > 0 || stream.unreadableLines > 0) {
        this.options.log.info(
          `Claude: /usage exited (${exit}) with ${stream.unreadableLines} unreadable lines and ${usage.stderrLines} lines on stderr`,
        );
      }
      if (unverified !== null) {
        return failed(
          `/usage was not confirmed to be handled locally (${unverified}; exit: ${exit}). `
            + 'The automatic refresh is stopped until you refresh manually',
          'claudeVerification',
        );
      }
      if (overtaken()) return null;
      if (stream.result?.is_error === true) return failed(`/usage reported an error (${exit})`, 'claudeCommandError');
      if (stream.usageReport === undefined) {
        if (cannotLaunch()) return null;
        const auth = await this.processes.run(executable, ['--safe-mode', 'auth', 'status'], directory.path, this.versionTimeoutMs);
        if (overtaken()) return null;
        if (auth.spawnErrorCode !== null || auth.signal !== null || auth.timedOut || auth.overflowed) {
          return failed('could not read the Claude Code authentication status', 'claudeAuthStatus');
        }
        const reason = classifyMissingReport(auth.stdout, auth.code);
        if (reason === 'unknown') return failed('no usage report', 'claudeMissingReport');
        return settle({ status: reason, snapshot: null, lastAttemptAtMs: attemptAtMs });
      }
      const windows = parseRateLimits(stream.usageReport);
      if (windows === null) return failed('unreadable usage report', 'claudeInvalidReport');
      const snapshot = toSnapshot(windows, this.now());
      // An empty report is shown as unknown and leaves the prior values in the cache.
      if (windows.length > 0) {
        this.options.cache.write(snapshot).catch(() => this.options.log.warn('Claude: could not save the cache'));
      }
      this.loggedWarnings.clear();
      return settle({ status: windows.length === 0 ? 'unknown' : 'ok', snapshot, lastAttemptAtMs: attemptAtMs });
    } catch (error) {
      if (error instanceof InterruptedError || cannotLaunch()) {
        if (usageStarted && stopped) {
          return failed('could not verify /usage before the refresh was interrupted', 'claudeVerification');
        }
        return null;
      }
      if (error instanceof RunGuardBusyError) {
        return failed('another window is still reading the Claude usage', 'claudeBusy');
      }
      if (error instanceof SetupError) {
        this.warnOnce(`Claude: ${error.detail}`);
        return settle({ status: error.status, snapshot: null, lastAttemptAtMs: attemptAtMs, issue: error.issue });
      }
      if (error instanceof RefreshError) return failed(error.message, error.issue);
      return failed(errorCode(error) ?? 'unexpected error');
    } finally {
      if (workDirectory !== undefined) {
        await this.cleanupWorkDirectory(workDirectory, 'Claude: could not remove the temporary working directory');
      }
    }
  }

  private async verifyVersion(executable: FoundExecutable, cwd: string): Promise<void> {
    const version = await this.processes.run(executable.path, ['--version'], cwd, this.versionTimeoutMs);
    checkSpawned('claude', version);
    const parsed = version.code === 0 && !version.timedOut && !version.overflowed
      ? parseClaudeVersion(version.stdout)
      : null;
    if (parsed === null) throw new RefreshError('could not read the version of the Claude Code CLI', 'claudeVersionRead');
    const cli = `Claude: Claude Code CLI ${parsed.join('.')} at ${executablePathForLog(executable.path, 'claude')} (${executableSource('claude', executable)})`;
    if (cli !== this.loggedCli) {
      this.loggedCli = cli;
      this.options.log.info(cli);
    }
    if (!isVerifiedVersion(parsed)) {
      throw new SetupError(
        'unsupported',
        `Claude Code CLI ${parsed.join('.')} is older than ${VERIFIED_VERSION}, the oldest version known to read the usage without using it`,
        'claudeUnsupportedVersion',
      );
    }
  }
}
