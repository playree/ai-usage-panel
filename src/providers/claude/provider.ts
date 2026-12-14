import { spawn as nodeSpawn, type ChildProcessByStdio, type SpawnOptions } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { ProviderState, UsageSnapshot } from '../../model';
import type { RefreshOutcome, RefreshTrigger } from '../../services/scheduler';
import type { ExecutableResult } from '../executable';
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
 * directory outside the workspace. Each refresh starts one process and waits for it to end.
 *
 * `/usage` is handled by the CLI itself and sends no prompt. Before it runs, `claude --version` must be a version where
 * this was verified; after it runs, the result must say so (`local_command: "usage"`, `num_turns: 0`,
 * `total_cost_usd: 0`). When it does not, the limits may have been used: the automatic refresh stops (also after the
 * window reloads) until the user refreshes on demand.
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

/** Where the stop of the automatic refresh is kept between windows and reloads (the extension's global state). */
export type HaltStore = {
  get(): boolean;
  set(halted: boolean): PromiseLike<void>;
};

export type ClaudeChild = ChildProcessByStdio<null, Readable, Readable>;
export type SpawnClaude = (command: string, args: string[], options: SpawnOptions) => ClaudeChild;

export type ClaudeProviderOptions = {
  globalStorage: string;
  workspaceFolders: () => readonly string[];
  findExecutable: () => Promise<ExecutableResult>;
  cache: UsageCacheLike;
  log: Logger;
  haltStore: HaltStore;
  spawn?: SpawnClaude;
  now?: () => number;
  /** How long `/usage` may run before it is stopped. */
  usageTimeoutMs?: number;
  /** How long `--version` may run before it is stopped. */
  versionTimeoutMs?: number;
  /** How long a stopped process may take to exit after SIGTERM before it is killed. */
  killTimeoutMs?: number;
  /** The most stdout that is read; a process that writes more is stopped. */
  maxOutputBytes?: number;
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

/** A process that is running: stop() ends it (SIGTERM, then SIGKILL), and done resolves when it has ended. */
type RunningProcess = { stop: () => void; done: Promise<RunResult> };

/** The refresh was overtaken by restart() or dispose(): its result is dropped. */
class InterruptedError extends Error {}

/** The CLI cannot be used; the message is logged once. */
class SetupError extends Error {
  constructor(
    readonly status: 'notConfigured' | 'unsupported',
    readonly detail: string,
  ) {
    super(detail);
  }
}

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;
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
  /** Increased by restart(), so that a refresh that started before it does not report its result. */
  private generation = 0;
  private disposed = false;
  private readonly spawn: SpawnClaude;
  private readonly now: () => number;
  private readonly usageTimeoutMs: number;
  private readonly versionTimeoutMs: number;
  private readonly killTimeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(private readonly options: ClaudeProviderOptions) {
    this.spawn = options.spawn ?? (nodeSpawn as SpawnClaude);
    this.now = options.now ?? Date.now;
    this.usageTimeoutMs = options.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
    this.versionTimeoutMs = options.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  get currentState(): ProviderState {
    return this.state;
  }

  /** Whether the automatic refresh was stopped, in this window or before it reloaded. */
  get autoRefreshStopped(): boolean {
    return this.options.haltStore.get();
  }

  onDidChangeState(listener: (state: ProviderState) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Shows the saved snapshot (as cached) until the first refresh ends, and whether the automatic refresh is stopped. */
  async loadCached(): Promise<void> {
    const snapshot = await this.options.cache.read('claude');
    if (this.disposed || this.state.status !== 'unknown' || this.state.snapshot !== null) return;
    const stopped = this.autoRefreshStopped;
    if (snapshot === null && !stopped) return;
    this.setState({
      status: snapshot === null ? 'unknown' : 'cached',
      snapshot,
      lastAttemptAtMs: null,
      ...(stopped ? { autoRefreshStopped: true } : {}),
    });
  }

  /** Reads the limits now. Never throws. */
  async refresh(trigger: RefreshTrigger = 'manual'): Promise<ProviderState> {
    return (await this.attempt(trigger)) ?? this.state;
  }

  /**
   * Reads the limits now, for the scheduler: `halt` when `/usage` may have used the limits or the automatic refresh is
   * stopped, `interrupted` when restart() or dispose() overtook the read.
   */
  async refreshOutcome(trigger: RefreshTrigger = 'manual'): Promise<RefreshOutcome> {
    const state = await this.attempt(trigger);
    if (state === null) return 'interrupted';
    if (state.autoRefreshStopped === true) return 'halt';
    return state.status === 'error' ? 'failure' : 'success';
  }

  /** Stops a running read (for example, after the executable setting changed). It ends without a result. */
  restart(): Promise<void> {
    this.generation++;
    this.loggedWarnings.clear();
    return this.stopProcesses();
  }

  /** Stops a running read and drops the listeners. Resolves when the processes have exited (or were killed). */
  dispose(): Promise<void> {
    this.disposed = true;
    this.listeners.clear();
    return this.stopProcesses();
  }

  private attempt(trigger: RefreshTrigger): Promise<ProviderState | null> {
    if (this.disposed) return Promise.resolve(null);
    // Two reads never run at once.
    this.inFlight ??= this.read(trigger).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** One read. Null when it was overtaken by restart() or dispose(). */
  private async read(trigger: RefreshTrigger): Promise<ProviderState | null> {
    // Read before each automatic run: another window may have stopped it.
    if (trigger === 'auto' && this.options.haltStore.get()) {
      this.warnOnce('Claude: the automatic refresh is stopped until you refresh manually');
      return this.setState({ ...this.state, autoRefreshStopped: true });
    }
    const attemptAtMs = this.now();
    const generation = this.generation;
    const overtaken = (): boolean => generation !== this.generation || this.disposed;
    const settle = (state: ProviderState): ProviderState => this.settle(state, trigger);
    const failed = (detail: string): ProviderState => this.failed(attemptAtMs, detail, trigger);
    let workDirectory: WorkDirectory | null = null;
    try {
      const executable = await this.findExecutable();
      if (overtaken()) throw new InterruptedError();
      workDirectory = await prepareWorkDirectory(this.options.globalStorage, this.options.workspaceFolders());
      if (workDirectory === null) throw new SetupError('notConfigured', 'no working directory outside the workspace');
      if (overtaken()) throw new InterruptedError();

      const version = await this.run(executable, ['--version'], workDirectory.path, this.versionTimeoutMs);
      if (overtaken()) throw new InterruptedError();
      this.checkSpawned(version);
      const parsed = parseClaudeVersion(version.stdout);
      if (parsed === null) return failed('could not read the version of the Claude Code CLI');
      if (!isVerifiedVersion(parsed)) {
        throw new SetupError(
          'unsupported',
          `Claude Code CLI ${parsed.join('.')} is older than ${VERIFIED_VERSION}, the oldest version known to read the usage without using it`,
        );
      }

      const usage = await this.run(executable, [...USAGE_ARGS], workDirectory.path, this.usageTimeoutMs);
      if (overtaken()) {
        this.checkInterrupted(usage);
        throw new InterruptedError();
      }
      this.checkSpawned(usage);
      return this.evaluate(usage, attemptAtMs, settle, failed);
    } catch (error) {
      if (error instanceof InterruptedError || overtaken()) return null;
      if (error instanceof SetupError) {
        this.warnOnce(`Claude: ${error.detail}`);
        return settle({ status: error.status, snapshot: null, lastAttemptAtMs: attemptAtMs });
      }
      return failed(errorCode(error) ?? 'unexpected error');
    } finally {
      if (workDirectory !== null) await this.cleanupWorkDirectory(workDirectory);
    }
  }

  private async findExecutable(): Promise<string> {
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
      );
    }
    if (executable.kind === 'unsupportedShim') {
      throw new SetupError(
        'notConfigured',
        'only a script shim of the Claude Code CLI (claude.cmd) was found, which is not supported yet; set aiUsagePanel.claude.executablePath to claude.exe',
      );
    }
    return executable.path;
  }

  /** A process that could not be started: the CLI cannot be run, or another error. */
  private checkSpawned(run: RunResult): void {
    if (run.spawnErrorCode === null) return;
    if (NOT_RUNNABLE_CODES.has(run.spawnErrorCode)) {
      throw new SetupError('notConfigured', `the Claude Code CLI could not be started (${run.spawnErrorCode})`);
    }
    throw Object.assign(new Error('spawn failed'), { code: `spawn failed (${run.spawnErrorCode})` });
  }

  /**
   * A /usage run that restart() or dispose() stopped is dropped, but if it was not confirmed to be handled locally, the
   * automatic refresh stops all the same: it may have used the limits.
   */
  private checkInterrupted(run: RunResult): void {
    if (run.spawnErrorCode !== null) return;
    const check = checkLocalCommand(parseUsageStream(run.stdout).result);
    if (check.ok) return;
    this.options.log.warn(
      `Claude: /usage was stopped before it was confirmed to be handled locally (${check.reason}). The automatic refresh is stopped until you refresh manually.`,
    );
    this.saveHalt(true);
  }

  private evaluate(
    run: RunResult,
    attemptAtMs: number,
    settle: (state: ProviderState) => ProviderState,
    failed: (detail: string) => ProviderState,
  ): ProviderState {
    const stream = parseUsageStream(run.stdout);
    const exit = run.timedOut ? 'timed out' : run.overflowed ? 'too much output' : (run.signal ?? `code ${run.code}`);
    if (run.stderrLines > 0 || stream.unreadableLines > 0) {
      this.options.log.info(
        `Claude: /usage exited (${exit}) with ${stream.unreadableLines} unreadable lines and ${run.stderrLines} lines on stderr`,
      );
    }

    const check = checkLocalCommand(stream.result);
    if (!check.ok) {
      this.options.log.warn(
        `Claude: /usage was not confirmed to be handled locally (${check.reason}; exit: ${exit}). It may have used the limits: the automatic refresh is stopped until you refresh manually.`,
      );
      return settle({
        status: 'error',
        snapshot: this.state.snapshot,
        lastAttemptAtMs: attemptAtMs,
        error: `not confirmed to be handled locally (${check.reason})`,
        autoRefreshStopped: true,
      });
    }

    if (stream.result?.is_error === true) return failed(`/usage reported an error (${exit})`);
    if (stream.usageReport === undefined) {
      const reason = classifyMissingReport(stream.init);
      if (reason === 'unknown') return failed('no usage report');
      return settle({ status: reason, snapshot: null, lastAttemptAtMs: attemptAtMs });
    }
    const windows = parseRateLimits(stream.usageReport);
    if (windows === null) return failed('unreadable usage report');

    const snapshot = toSnapshot(windows, this.now());
    // A report without windows is shown as unknown, but does not replace the last values saved.
    if (windows.length > 0) {
      this.options.cache.write(snapshot).catch((error: unknown) => {
        this.options.log.warn(`Claude: could not save the cache (${errorCode(error) ?? 'unknown error'})`);
      });
    }
    this.loggedWarnings.clear();
    return settle({ status: windows.length === 0 ? 'unknown' : 'ok', snapshot, lastAttemptAtMs: attemptAtMs });
  }

  private failed(attemptAtMs: number, detail: string, trigger: RefreshTrigger): ProviderState {
    this.options.log.warn(`Claude: refresh failed: ${detail}`);
    return this.settle(
      { status: 'error', snapshot: this.state.snapshot, lastAttemptAtMs: attemptAtMs, error: detail },
      trigger,
    );
  }

  /**
   * Shows the state and keeps whether the automatic refresh is stopped. Only a manual refresh resumes it: an automatic
   * one in another window that began before the stop must not undo it.
   */
  private settle(state: ProviderState, trigger: RefreshTrigger): ProviderState {
    if (state.autoRefreshStopped === true) this.saveHalt(true);
    else if (trigger === 'manual') this.saveHalt(false);
    return this.setState(state);
  }

  private saveHalt(halted: boolean): void {
    if (this.options.haltStore.get() === halted) return;
    void Promise.resolve(this.options.haltStore.set(halted)).then(undefined, () => {
      this.options.log.warn('Claude: could not save whether the automatic refresh is stopped');
    });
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

  /** Runs the CLI without a shell and collects its stdout (up to the limit) and the number of stderr lines. */
  private run(command: string, args: string[], cwd: string, timeoutMs: number): Promise<RunResult> {
    let child: ClaudeChild;
    try {
      child = this.spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return Promise.resolve({
        stdout: '',
        stderrLines: 0,
        code: null,
        signal: null,
        spawnErrorCode: errorCode(error) ?? 'unknown',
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
        spawnErrorCode = errorCode(error) ?? 'unknown';
        finish(null, null);
      });
      child.on('close', (code, signal) => finish(code, signal));
    });
    const running: RunningProcess = { stop: () => stop(), done };
    this.running.add(running);
    void done.finally(() => this.running.delete(running));
    return done;
  }

  private async stopProcesses(): Promise<void> {
    const processes = [...this.running];
    for (const process of processes) process.stop();
    await Promise.all(processes.map((process) => process.done));
  }
}
