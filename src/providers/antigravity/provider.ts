import { errorCode } from '../../errors';
import type { ProviderIssue, ProviderState, UsageSnapshot } from '../../model';
import type { RefreshTrigger, RunOutcome, SkippedRefresh } from '../../services/scheduler';
import {
  checkSpawned,
  executableSource,
  InterruptedError,
  isVersionAtLeast,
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
import { isNotSignedIn, MIN_AGY_VERSION, parseAgyVersion, parseUsageData, parseUsageOutput, toSnapshot } from './parse';

/*
 * Reads the Antigravity limits with the official CLI: `agy usage --json`, started without a shell from a directory
 * outside the workspace. The command takes no prompt. Before it runs, `agy --version` must be a version where it was
 * verified to use none of the limits, and its answer must say so (`command.name: "usage"`, `num_turns: 0`,
 * `usage.total_tokens: 0`). If it does not, a mark on disk stops the automatic refresh of every window until a manual
 * run is verified.
 *
 * An automatic refresh runs at most once in MIN_AUTO_INTERVAL_MS on the whole machine, counting the runs that failed
 * and those of the other windows: the time of the last run is kept on disk and checked under the lock.
 *
 * The CLI uses its own sign-in, and is never asked to sign in. Its output is never saved or logged, only summarized
 * (`agy login --status` prints the e-mail address).
 */

/** The shortest time between the last run and an automatic one. */
export const MIN_AUTO_INTERVAL_MS = 5 * 60_000;

export type AntigravityProviderOptions = {
  globalStorage: string;
  workspaceFolders: () => readonly string[];
  findExecutable: () => Promise<ExecutableResult>;
  cache: UsageCacheLike;
  log: Logger;
  runGuard: Pick<UsageRunGuard, 'withLock' | 'isPending' | 'markPending' | 'clearPending' | 'lastRunAtMs' | 'recordRun'>;
  isAutomatic?: () => boolean;
  spawn?: SpawnCli;
  now?: () => number;
  /** How long `agy usage` may run before it is stopped. */
  usageTimeoutMs?: number;
  /** How long a version or sign-in check may run before it is stopped. */
  checkTimeoutMs?: number;
  /** How long a stopped process may take to exit after SIGTERM before it is killed. */
  killTimeoutMs?: number;
  /** How long the pipes of a process that has exited may stay open: an MCP server it started may hold them. */
  drainTimeoutMs?: number;
  /** How long dispose() lets an `agy usage` that has started go on, so that the next window finds its values. */
  disposeGraceMs?: number;
  /** The most stdout that is read; a process that writes more is stopped. */
  maxOutputBytes?: number;
  /** How long a read waits for each other window that has the lock. By default, as long as a window can hold it. */
  lockWaitMs?: number;
};

export const USAGE_ARGS: readonly string[] = ['usage', '--json'];
const DEFAULT_USAGE_TIMEOUT_MS = 30_000;
const DEFAULT_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_KILL_TIMEOUT_MS = 3_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 1_000;
const DEFAULT_DISPOSE_GRACE_MS = 1_500;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
/** Time for the work under the lock besides the CLI processes (finding the CLI, the directory and the files). */
const LOCK_WAIT_MARGIN_MS = 10_000;

export class AntigravityProvider extends ProviderBase {
  private readonly processes: ProcessRunner;
  private inFlight: Promise<ProviderState | SkippedRefresh | null> | null = null;
  /** The CLI version and path logged last, so that they are logged again only when they change. */
  private loggedCli = '';
  /** Increased by restart(), so that a refresh that has not asked for the usage yet starts again. */
  private generation = 0;
  /** Increased when the provider is turned off, so that the current refresh cannot start another process. */
  private launchGeneration = 0;
  private readonly now: () => number;
  private readonly usageTimeoutMs: number;
  private readonly checkTimeoutMs: number;
  private readonly disposeGraceMs: number;
  private readonly lockWaitMs: number;

  constructor(private readonly options: AntigravityProviderOptions) {
    super('antigravity', options);
    this.now = options.now ?? Date.now;
    this.usageTimeoutMs = options.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
    this.checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    this.disposeGraceMs = options.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS;
    const killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    this.processes = new ProcessRunner({
      spawn: options.spawn,
      killTimeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      drainTimeoutMs: options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS,
      // Reading the usage in the background must not update the CLI.
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    // Under the lock, `--version`, `usage` and the optional login check each run until their timeout, then SIGTERM, SIGKILL and giving up.
    this.lockWaitMs = options.lockWaitMs ?? 2 * this.checkTimeoutMs + this.usageTimeoutMs + 6 * killTimeoutMs + LOCK_WAIT_MARGIN_MS;
  }

  /** Reads the limits now. Never throws. */
  async refresh(trigger: RefreshTrigger = 'manual', onReading?: () => void): Promise<ProviderState> {
    const result = await this.attempt(trigger, onReading);
    return result === null || 'ageMs' in result ? this.currentState : result;
  }

  /**
   * Reads the limits now, for the scheduler: `halt` when the run may have used the limits or the automatic refresh is
   * stopped, `interrupted` when restart() or dispose() overtook the read, and a SkippedRefresh when an automatic read
   * came too soon after the last one.
   *
   * @param onReading Called when the read goes on past the checks of an automatic refresh (it then runs the CLI).
   */
  async refreshOutcome(trigger: RefreshTrigger = 'manual', onReading?: () => void): Promise<RunOutcome> {
    const state = await this.attempt(trigger, onReading);
    if (state === null) return 'interrupted';
    if ('ageMs' in state) return state;
    if (state.autoRefreshStopped === true) return 'halt';
    return state.status === 'error' ? 'failure' : 'success';
  }

  /**
   * Starts a running read again after a setting changed, unless it has already asked for the usage: then it goes on and
   * its values are shown, as another automatic run would come too soon.
   */
  restart(): Promise<void> {
    this.generation++;
    this.loggedWarnings.clear();
    this.loggedCli = '';
    return this.processes.stop('restart');
  }

  /** Prevents any further spawns by the current refresh. An `agy usage` that is running can finish. */
  cancelPendingLaunches(): void {
    this.launchGeneration++;
  }

  /**
   * Stops a running read and drops the listeners. An `agy usage` that has started may go on for a short time, and what
   * it reads is saved. Resolves when the processes have exited (or were killed).
   */
  async dispose(): Promise<void> {
    this.markDisposed();
    await this.processes.stop('all', this.disposeGraceMs);
    await this.inFlight;
  }

  private attempt(trigger: RefreshTrigger, onReading?: () => void): Promise<ProviderState | SkippedRefresh | null> {
    if (this.disposed) return Promise.resolve(null);
    // Two reads never run at once.
    this.inFlight ??= this.read(trigger, onReading).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** One read. Null when it was interrupted. */
  private async read(trigger: RefreshTrigger, onReading?: () => void): Promise<ProviderState | SkippedRefresh | null> {
    const attemptAtMs = this.now();
    const generation = this.generation;
    const launchGeneration = this.launchGeneration;
    const guard = this.options.runGuard;
    let usageStarted = false;
    const cannotLaunch = (): boolean =>
      this.disposed
      || (generation !== this.generation && !usageStarted)
      || launchGeneration !== this.launchGeneration
      || (trigger === 'auto' && this.options.isAutomatic?.() === false);
    let stopped = this.currentState.autoRefreshStopped === true;
    const settle = ({ autoRefreshStopped: _, ...state }: ProviderState): ProviderState =>
      this.setState(stopped ? { ...state, autoRefreshStopped: true } : state);
    const failed = (detail: string, issue?: ProviderIssue): ProviderState => {
      this.options.log.warn(`Antigravity: refresh failed: ${detail}`);
      return settle({ status: 'error', snapshot: this.currentState.snapshot, lastAttemptAtMs: attemptAtMs, error: detail, issue });
    };
    let workDirectory: WorkDirectory | undefined;
    try {
      const read = await guard.withLock(async () => {
        stopped = await guard.isPending();
        if (cannotLaunch()) throw new InterruptedError();
        if (trigger === 'auto') {
          if (stopped) return 'stopped';
          const lastRunAtMs = await guard.lastRunAtMs();
          if (lastRunAtMs !== null && Math.abs(this.now() - lastRunAtMs) < MIN_AUTO_INTERVAL_MS) return { lastRunAtMs };
        }
        // A failed read keeps what is shown, and the older cache is ignored from then on. First apply what other windows
        // have read since: newer limits or a sign-out.
        await this.loadCached();
        if (cannotLaunch()) throw new InterruptedError();
        onReading?.();
        const executable = this.requireExecutable(await this.options.findExecutable());
        if (cannotLaunch()) throw new InterruptedError();
        const directory = await prepareWorkDirectory(this.options.globalStorage, this.options.workspaceFolders());
        if (directory === null) {
          throw new SetupError('notConfigured', 'no working directory outside the workspace', 'noWorkDirectory');
        }
        workDirectory = directory;
        if (cannotLaunch()) throw new InterruptedError();
        await this.verifyVersion(executable, directory.path);
        if (cannotLaunch()) throw new InterruptedError();
        // From here on, a restart lets the run go on: a run that has been recorded keeps the next automatic one waiting.
        usageStarted = true;
        // Fail closed across windows even if the host exits or storage fails after the CLI starts.
        const wasStopped = stopped;
        if (!wasStopped) await guard.markPending();
        stopped = true;
        try {
          if (cannotLaunch()) throw new InterruptedError();
          await guard.recordRun(this.now());
          if (cannotLaunch()) throw new InterruptedError();
        } catch (error) {
          if (!wasStopped) {
            await guard.clearPending();
            stopped = false;
          }
          throw error;
        }
        const usage = await this.processes.run(executable.path, [...USAGE_ARGS], directory.path, this.usageTimeoutMs, {
          stopOnRestart: false,
        });
        // A run that was stopped may have gone on to use the limits, even if it then exits with a code.
        const finished = usage.code !== null && !usage.stopped;
        const output = parseUsageOutput(usage.stdout);
        const unverified =
          output.kind === 'unverified'
            ? output.reason
            : usage.overflowed
              ? 'too much output'
              : !finished && usage.spawnErrorCode === null
                ? 'the process did not finish'
                : output.kind === 'none' && usage.code === 0
                  ? 'no output'
                  : null;
        // A run that ends by itself with an error and no output is normal offline. It cannot lift an earlier stop, and
        // neither can a CLI that did not start.
        if (unverified === null && (!wasStopped || output.kind === 'verified')) {
          await guard.clearPending();
          stopped = false;
        }
        // Finish the sign-in check under the same lock so a later successful read cannot be overwritten.
        let signedOut = false;
        if (output.kind === 'none' && finished && usage.code !== 0 && !cannotLaunch()) {
          const login = await this.processes.run(executable.path, ['login', '--status'], directory.path, this.checkTimeoutMs, {
            stopOnRestart: false,
            keepStderr: true,
          });
          signedOut = isNotSignedIn(login.stderr, login.code);
        }
        // A valid empty report preserves old limits but supersedes a sign-out.
        const readable = output.kind === 'verified' && output.succeeded && finished && usage.code === 0;
        const windows = readable ? parseUsageData(output.data) : null;
        const snapshot = windows === null ? null : toSnapshot(windows, this.now());
        const cached: UsageSnapshot | null = signedOut ? { ...toSnapshot([], this.now()), signedOut: true } : snapshot;
        if (cached !== null) {
          try {
            if (signedOut || cached.windows.length > 0 || (await this.options.cache.read('antigravity'))?.signedOut) {
              await this.options.cache.write(cached);
            }
          } catch {
            this.options.log.warn('Antigravity: could not save the cache');
          }
        }
        return { usage, output, readable, snapshot, finished, unverified, signedOutAtMs: cached?.signedOut ? cached.observedAtMs : null };
      }, { maxWaitMs: this.lockWaitMs, waitForEachHolder: true, cancelled: cannotLaunch });
      if (this.disposed) return null;
      if (read === 'stopped') {
        await this.loadCached();
        this.warnOnce('Antigravity: the automatic refresh is stopped until you refresh manually');
        return settle(this.currentState);
      }
      if (read.lastRunAtMs !== undefined) {
        // The last run may be one of another window: show what it read.
        if (this.currentState.autoRefreshStopped === true) settle(this.currentState);
        await this.loadCached();
        const { status, lastAttemptAtMs, snapshot } = this.currentState;
        const observedAtMs = (status === 'unauthenticated' ? lastAttemptAtMs : snapshot?.observedAtMs) ?? 0;
        return { ageMs: this.now() - read.lastRunAtMs, succeeded: observedAtMs >= read.lastRunAtMs };
      }
      const { usage, output, readable, snapshot, finished, unverified, signedOutAtMs } = read;
      checkSpawned('antigravity', usage);
      const exit = usage.timedOut ? 'timed out' : usage.overflowed ? 'too much output' : (usage.signal ?? `code ${usage.code}`);
      if (usage.stderrLines > 0) {
        this.options.log.info(`Antigravity: agy usage exited (${exit}) with ${usage.stderrLines} lines on stderr`);
      }
      if (unverified !== null) {
        return failed(
          `agy usage was not confirmed to have used none of the limits (${unverified}; exit: ${exit}). `
            + 'The automatic refresh is stopped until you refresh manually',
          usage.timedOut && output.kind !== 'unverified' ? 'antigravityTimeout' : 'antigravityVerification',
        );
      }
      if (output.kind !== 'verified') {
        if (signedOutAtMs !== null) return settle({ status: 'unauthenticated', snapshot: null, lastAttemptAtMs: signedOutAtMs });
        if (finished && cannotLaunch()) return null;
        return failed(`agy usage printed no usage (${exit})`, 'antigravityReadFailed');
      }
      if (!readable) return failed(`agy usage reported an error (${exit})`, 'antigravityReadFailed');
      if (snapshot === null) return failed('unreadable usage report', 'antigravityInvalidReport');
      this.loggedWarnings.clear();
      return settle({ status: snapshot.windows.length === 0 ? 'unknown' : 'ok', snapshot, lastAttemptAtMs: attemptAtMs });
    } catch (error) {
      if (error instanceof InterruptedError || (!usageStarted && cannotLaunch()) || this.disposed) return null;
      if (error instanceof RunGuardBusyError) {
        return failed('another window is still reading the Antigravity usage', 'antigravityBusy');
      }
      if (error instanceof SetupError) {
        this.warnOnce(`Antigravity: ${error.detail}`);
        return settle({ status: error.status, snapshot: null, lastAttemptAtMs: attemptAtMs, issue: error.issue });
      }
      if (error instanceof RefreshError) return failed(error.message, error.issue);
      return failed(errorCode(error) ?? 'unexpected error');
    } finally {
      if (workDirectory !== undefined) {
        await this.cleanupWorkDirectory(workDirectory, 'Antigravity: could not remove the temporary working directory');
      }
    }
  }

  private async verifyVersion(executable: FoundExecutable, cwd: string): Promise<void> {
    const version = await this.processes.run(executable.path, ['--version'], cwd, this.checkTimeoutMs);
    checkSpawned('antigravity', version);
    const parsed = version.code === 0 && !version.timedOut && !version.overflowed ? parseAgyVersion(version.stdout) : null;
    if (parsed === null) throw new RefreshError('could not read the version of the Antigravity CLI', 'antigravityVersionRead');
    const cli = `Antigravity: Antigravity CLI ${parsed.join('.')} at ${executablePathForLog(executable.path, 'agy')} (${executableSource('antigravity', executable)})`;
    if (cli !== this.loggedCli) {
      this.loggedCli = cli;
      this.options.log.info(cli);
    }
    if (!isVersionAtLeast(parsed, MIN_AGY_VERSION)) {
      throw new SetupError(
        'unsupported',
        `Antigravity CLI ${parsed.join('.')} is older than ${MIN_AGY_VERSION.join('.')}, the oldest version known to read the usage without using it`,
        'antigravityUnsupportedVersion',
      );
    }
  }
}
