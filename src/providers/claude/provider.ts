import { spawn as nodeSpawn, type ChildProcessByStdio, type SpawnOptions } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { ProviderIssue, ProviderState, UsageSnapshot } from '../../model';
import { errorCode } from '../../services/fileLock';
import type { RefreshOutcome, RefreshTrigger } from '../../services/scheduler';
import { executablePathForLog, type ExecutableResult } from '../executable';
import { prepareWorkDirectory, type WorkDirectory } from '../workDirectory';
import { RunGuardBusyError, type ClaudeRunGuard } from './runGuard';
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

export type Logger = {
  info(message: string): void;
  warn(message: string): void;
};

export type UsageCacheLike = {
  read(provider: 'claude'): Promise<UsageSnapshot | null>;
  write(snapshot: UsageSnapshot): Promise<unknown>;
};

export type ClaudeChild = ChildProcessByStdio<null, Readable, Readable>;
export type SpawnClaude = (command: string, args: string[], options: SpawnOptions) => ClaudeChild;

export type ClaudeProviderOptions = {
  globalStorage: string;
  workspaceFolders: () => readonly string[];
  findExecutable: () => Promise<ExecutableResult>;
  cache: UsageCacheLike;
  log: Logger;
  runGuard: Pick<ClaudeRunGuard, 'withLock' | 'isPending' | 'markPending' | 'clearPending'>;
  spawn?: SpawnClaude;
  now?: () => number;
  /** How long `/usage` may run before it is stopped. */
  usageTimeoutMs?: number;
  /** How long a version or authentication check may run before it is stopped. */
  versionTimeoutMs?: number;
  /** How long a stopped process may take to exit after SIGTERM before it is killed. */
  killTimeoutMs?: number;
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
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
/** Time for the work under the lock besides the CLI processes (finding the CLI, the directory and the marker). */
const LOCK_WAIT_MARGIN_MS = 10_000;
/** Spawn errors that mean the file cannot be run as the Claude Code CLI. */
const NOT_RUNNABLE_CODES = new Set(['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ENOEXEC']);
const VERIFIED_VERSION = MIN_CLAUDE_VERSION.join('.');

type RunResult = {
  stdout: string;
  stderrLines: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be started. */
  spawnErrorCode: string | null;
  timedOut: boolean;
  overflowed: boolean;
};

/**
 * A process that is running: stop() ends it (SIGTERM, then SIGKILL), and done resolves when it has ended. restart()
 * stops only the processes with stopOnRestart: a `/usage` that has started runs to its end, so that it can be verified.
 */
type RunningProcess = { stop: () => void; done: Promise<RunResult>; stopOnRestart: boolean };

/** The refresh was overtaken by restart() or dispose(): its result is dropped. */
class InterruptedError extends Error {}

/** A refresh failure with a message safe to log. */
class RefreshError extends Error {
  constructor(message: string, readonly issue: ProviderIssue) {
    super(message);
  }
}

/** The CLI cannot be used; the message is logged once. */
class SetupError extends Error {
  constructor(readonly status: 'notConfigured' | 'unsupported', readonly detail: string, readonly issue?: ProviderIssue) {
    super(detail);
  }
}

type FoundExecutable = Extract<ExecutableResult, { kind: 'found' }>;

function spawnCode(error: unknown): string {
  const code = errorCode(error);
  return typeof code === 'string' ? code : 'unknown';
}

function isRunning(child: ClaudeChild): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

export class ClaudeProvider {
  private state: ProviderState = { status: 'unknown', snapshot: null, lastAttemptAtMs: null };
  private readonly listeners = new Set<(state: ProviderState) => void>();
  private readonly running = new Set<RunningProcess>();
  private inFlight: Promise<ProviderState | null> | null = null;
  /** Warnings about the setup, logged once until a read succeeds or the provider restarts. */
  private readonly loggedWarnings = new Set<string>();
  /** The CLI version and path logged last, so that they are logged again only when they change. */
  private loggedCli = '';
  /** Increased by restart(), so that a refresh that started before it does not report its result. */
  private generation = 0;
  /** Increased when the provider is turned off, so that the current refresh cannot start another process. */
  private launchGeneration = 0;
  private disposed = false;
  private readonly spawn: SpawnClaude;
  private readonly now: () => number;
  private readonly usageTimeoutMs: number;
  private readonly versionTimeoutMs: number;
  private readonly killTimeoutMs: number;
  private readonly maxOutputBytes: number;
  /** How long a read waits for another window: as long as that window can hold the lock. */
  private readonly lockWaitMs: number;

  constructor(private readonly options: ClaudeProviderOptions) {
    this.spawn = options.spawn ?? (nodeSpawn as SpawnClaude);
    this.now = options.now ?? Date.now;
    this.usageTimeoutMs = options.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
    this.versionTimeoutMs = options.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    // Under the lock, `--version` and `/usage` each run until their timeout, then SIGTERM, SIGKILL and giving up.
    this.lockWaitMs = options.lockWaitMs ?? this.versionTimeoutMs + this.usageTimeoutMs + 4 * this.killTimeoutMs + LOCK_WAIT_MARGIN_MS;
  }

  get currentState(): ProviderState {
    return this.state;
  }

  onDidChangeState(listener: (state: ProviderState) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Shows the saved snapshot (as cached) until the first refresh ends. */
  async loadCached(): Promise<void> {
    const snapshot = await this.options.cache.read('claude');
    if (this.disposed || this.state.status !== 'unknown' || this.state.snapshot !== null) return;
    if (snapshot !== null) this.setState({ status: 'cached', snapshot, lastAttemptAtMs: null });
  }

  /**
   * Reads the limits now. Never throws.
   *
   * @param onReading Called when the read goes on past the check of a stopped automatic refresh (it then runs the CLI).
   */
  async refresh(trigger: RefreshTrigger = 'manual', onReading?: () => void): Promise<ProviderState> {
    return (await this.attempt(trigger, onReading)) ?? this.state;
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
    return this.stopProcesses('restart');
  }

  /** Prevents any further spawns by the current refresh. An active /usage can finish and be verified. */
  cancelPendingLaunches(): void {
    this.launchGeneration++;
  }

  /** Stops a running read and drops the listeners. Resolves when the processes have exited (or were killed). */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.listeners.clear();
    await this.stopProcesses('all');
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
    const cannotLaunch = (): boolean => overtaken() || launchGeneration !== this.launchGeneration;
    const guard = this.options.runGuard;
    let stopped = this.state.autoRefreshStopped === true;
    let usageStarted = false;
    const settle = (state: ProviderState): ProviderState =>
      this.setState(stopped ? { ...state, autoRefreshStopped: true } : state);
    const failed = (detail: string, issue?: ProviderIssue): ProviderState => {
      this.options.log.warn(`Claude: refresh failed: ${detail}`);
      return settle({ status: 'error', snapshot: this.state.snapshot, lastAttemptAtMs: attemptAtMs, error: detail, issue });
    };
    let workDirectory: WorkDirectory | undefined;
    try {
      const read = await guard.withLock(async () => {
        const wasStopped = await guard.isPending();
        stopped = wasStopped;
        if (cannotLaunch()) throw new InterruptedError();
        if (trigger === 'auto' && stopped) return null;
        onReading?.();
        const found = await this.findExecutable();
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
        const usage = await this.run(executable, [...USAGE_ARGS], directory.path, this.usageTimeoutMs, false);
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
        return settle(this.state);
      }
      const { usage, stream, unverified, exit, executable, directory } = read;
      this.checkSpawned(usage);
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
        const auth = await this.run(executable, ['--safe-mode', 'auth', 'status'], directory.path, this.versionTimeoutMs);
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
      const code = errorCode(error);
      return failed(typeof code === 'string' ? code : 'unexpected error');
    } finally {
      if (workDirectory !== undefined) await this.cleanupWorkDirectory(workDirectory);
    }
  }

  private async verifyVersion(executable: FoundExecutable, cwd: string): Promise<void> {
    const version = await this.run(executable.path, ['--version'], cwd, this.versionTimeoutMs);
    this.checkSpawned(version);
    const parsed = version.code === 0 && !version.timedOut && !version.overflowed
      ? parseClaudeVersion(version.stdout)
      : null;
    if (parsed === null) throw new RefreshError('could not read the version of the Claude Code CLI', 'claudeVersionRead');
    const source = executable.source === 'setting' ? 'from aiUsagePanel.claude.executablePath' : 'from PATH';
    const cli = `Claude: Claude Code CLI ${parsed.join('.')} at ${executablePathForLog(executable.path, 'claude')} (${source})`;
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

  private async findExecutable(): Promise<FoundExecutable> {
    const executable = await this.options.findExecutable();
    if (executable.ignoredSetting) {
      this.warnOnce('Claude: aiUsagePanel.claude.executablePath is not an absolute path and is ignored');
    }
    if (executable.kind === 'notFound') {
      throw new SetupError(
        'notConfigured',
        executable.source === 'setting'
          ? 'the file of aiUsagePanel.claude.executablePath cannot be run'
          : 'the Claude Code CLI (claude) was not found on PATH',
        executable.source === 'setting' ? 'cliSettingNotRunnable' : 'cliNotFound',
      );
    }
    if (executable.kind === 'unsupportedShim') {
      throw new SetupError(
        'notConfigured',
        'only a script shim of the Claude Code CLI (claude.cmd) was found, which is not supported yet; set aiUsagePanel.claude.executablePath to claude.exe',
        'cliScriptShim',
      );
    }
    return executable;
  }

  /** A process that could not be started: the CLI cannot be run, or another error. */
  private checkSpawned(run: RunResult): void {
    if (run.spawnErrorCode === null) return;
    if (NOT_RUNNABLE_CODES.has(run.spawnErrorCode)) {
      throw new SetupError('notConfigured', `the Claude Code CLI could not be started (${run.spawnErrorCode})`, 'cliStart');
    }
    throw new RefreshError(`spawn failed (${run.spawnErrorCode})`, 'cliStart');
  }

  private setState(state: ProviderState): ProviderState {
    this.state = state;
    for (const listener of this.listeners) listener(state);
    return state;
  }

  private warnOnce(message: string): void {
    if (this.loggedWarnings.has(message)) return;
    this.loggedWarnings.add(message);
    this.options.log.warn(message);
  }

  private async cleanupWorkDirectory(workDirectory: WorkDirectory): Promise<void> {
    try {
      await workDirectory.cleanup?.();
    } catch {
      this.options.log.warn('Claude: could not remove the temporary working directory');
    }
  }

  /**
   * Runs the CLI without a shell and collects its stdout (up to the limit) and the number of stderr lines.
   *
   * @param stopOnRestart Whether restart() stops the process (dispose() always does).
   */
  private run(command: string, args: string[], cwd: string, timeoutMs: number, stopOnRestart = true): Promise<RunResult> {
    let child: ClaudeChild;
    try {
      child = this.spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return Promise.resolve({
        stdout: '',
        stderrLines: 0,
        code: null,
        signal: null,
        spawnErrorCode: spawnCode(error),
        timedOut: false,
        overflowed: false,
      });
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderrLines = 0;
    let stderrTail = '';
    let timedOut = false;
    let overflowed = false;
    let spawnErrorCode: string | null = null;
    let stop = (): void => undefined;

    const done = new Promise<RunResult>((resolve) => {
      let finished = false;
      let killTimer: NodeJS.Timeout | undefined;
      let giveUpTimer: NodeJS.Timeout | undefined;
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        // Let go of the pipes, which a descendant of the CLI may still hold open.
        child.stdout.destroy();
        child.stderr.destroy();
        if (stderrTail.trim() !== '') stderrLines++;
        resolve({
          stdout: Buffer.concat(chunks).toString('utf8'),
          stderrLines,
          code,
          signal,
          spawnErrorCode,
          timedOut,
          overflowed,
        });
      };
      // SIGTERM first, then SIGKILL, and stop waiting even if the pipes stay open.
      stop = (): void => {
        if (finished || killTimer !== undefined) return;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (isRunning(child)) child.kill('SIGKILL');
          giveUpTimer = setTimeout(() => finish(child.exitCode, child.signalCode), this.killTimeoutMs);
        }, this.killTimeoutMs);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        if (overflowed) return;
        bytes += chunk.length;
        if (bytes > this.maxOutputBytes) {
          overflowed = true;
          chunks.length = 0;
          stop();
          return;
        }
        chunks.push(chunk);
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        // Counted, never kept: it may hold paths and IDs.
        const lines = (stderrTail + chunk).split('\n');
        stderrTail = (lines.pop() ?? '').slice(-1024);
        stderrLines += lines.filter((line) => line.trim() !== '').length;
      });
      child.on('error', (error) => {
        // An error after the start (such as a failed kill) is not a spawn failure.
        if (child.pid !== undefined) return;
        spawnErrorCode = spawnCode(error);
        finish(null, null);
      });
      child.on('close', (code, signal) => finish(code, signal));
    });
    const running: RunningProcess = { stop: () => stop(), done, stopOnRestart };
    this.running.add(running);
    void done.finally(() => this.running.delete(running));
    return done;
  }

  private async stopProcesses(scope: 'restart' | 'all'): Promise<void> {
    const processes = [...this.running].filter((process) => scope === 'all' || process.stopOnRestart);
    for (const process of processes) process.stop();
    await Promise.all(processes.map((process) => process.done));
  }
}
