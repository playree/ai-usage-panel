import { spawn as nodeSpawn, type ChildProcessByStdio, type SpawnOptions } from 'node:child_process';
import type { Readable } from 'node:stream';
import { errorCode } from '../errors';
import { isRunning } from './common';

/*
 * Runs a CLI that prints its answer and ends (`claude -p /usage`, `agy usage`), each command in a process of its own:
 * without a shell, with a timeout and a limit of the output. What a command prints is given to the caller only, never
 * logged.
 */

export type CliChild = ChildProcessByStdio<null, Readable, Readable>;
export type SpawnCli = (command: string, args: string[], options: SpawnOptions) => CliChild;

export type RunResult = {
  stdout: string;
  /** The first characters of stderr when asked for (see RunOptions), or else empty. */
  stderr: string;
  stderrLines: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be started. */
  spawnErrorCode: string | null;
  timedOut: boolean;
  overflowed: boolean;
  /** Whether it was told to end while it ran (timeout, too much output, stop()). It may still exit with a code. */
  stopped: boolean;
};

export type RunOptions = {
  /** Whether stop('restart') stops the process (stop('all') always does). True by default. */
  stopOnRestart?: boolean;
  /** Whether to return the start of stderr. By default only its lines are counted: it may hold paths and IDs. */
  keepStderr?: boolean;
};

/**
 * A process that is running: stop() ends it (SIGTERM, then SIGKILL), and done resolves when it has ended. A restart
 * stops only the processes with stopOnRestart: a `/usage` that has started runs to its end, so that it can be verified.
 */
type RunningProcess = { stop: (killTimeoutMs?: number) => void; done: Promise<RunResult>; stopOnRestart: boolean };

export type ProcessRunnerOptions = {
  spawn?: SpawnCli;
  /** How long a stopped process may take to exit after SIGTERM before it is killed. */
  killTimeoutMs: number;
  /** The most stdout that is read; a process that writes more is stopped. */
  maxOutputBytes: number;
  /** The environment of the processes. By default, that of this process. */
  env?: NodeJS.ProcessEnv;
  /**
   * How long to wait, once a process has exited, for its pipes to close. A process it started may hold them open and
   * outlive it. By default, the run ends only when they close (or at its timeout).
   */
  drainTimeoutMs?: number;
};

/**
 * The wait after SIGTERM for a process stopped after its grace by stop('all'): shorter than killTimeoutMs, so that it
 * is killed no later than the other processes, while VS Code still waits for deactivate().
 */
const DISPOSE_KILL_TIMEOUT_MS = 1_000;
const MAX_KEPT_STDERR = 4096;

function spawnCode(error: unknown): string {
  return errorCode(error) ?? 'unknown';
}

export class ProcessRunner {
  private readonly running = new Set<RunningProcess>();
  private readonly spawn: SpawnCli;

  constructor(private readonly options: ProcessRunnerOptions) {
    this.spawn = options.spawn ?? (nodeSpawn as SpawnCli);
  }

  /** Runs the CLI without a shell and collects its stdout (up to the limit) and the number of stderr lines. */
  run(
    command: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    { stopOnRestart = true, keepStderr = false }: RunOptions = {},
  ): Promise<RunResult> {
    const { killTimeoutMs: defaultKillTimeoutMs, maxOutputBytes, env, drainTimeoutMs } = this.options;
    let child: CliChild;
    try {
      child = this.spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(env === undefined ? {} : { env }),
      });
    } catch (error) {
      return Promise.resolve({
        stdout: '',
        stderr: '',
        stderrLines: 0,
        code: null,
        signal: null,
        spawnErrorCode: spawnCode(error),
        timedOut: false,
        overflowed: false,
        stopped: false,
      });
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    let stderrLines = 0;
    let stderrTail = '';
    let timedOut = false;
    let overflowed = false;
    let stopped = false;
    let spawnErrorCode: string | null = null;
    let stop = (_killTimeoutMs: number): void => undefined;

    const done = new Promise<RunResult>((resolve) => {
      let finished = false;
      let killTimer: NodeJS.Timeout | undefined;
      let giveUpTimer: NodeJS.Timeout | undefined;
      let drainTimer: NodeJS.Timeout | undefined;
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        clearTimeout(drainTimer);
        // Let go of the pipes, which a descendant of the CLI may still hold open.
        child.stdout.destroy();
        child.stderr.destroy();
        if (stderrTail.trim() !== '') stderrLines++;
        resolve({
          stdout: Buffer.concat(chunks).toString('utf8'),
          stderr,
          stderrLines,
          code,
          signal,
          spawnErrorCode,
          timedOut,
          overflowed,
          stopped,
        });
      };
      // SIGTERM first, then SIGKILL, and stop waiting even if the pipes stay open.
      stop = (killTimeoutMs: number): void => {
        if (finished || killTimer !== undefined) return;
        if (isRunning(child)) stopped = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (isRunning(child)) child.kill('SIGKILL');
          giveUpTimer = setTimeout(() => finish(child.exitCode, child.signalCode), killTimeoutMs);
        }, killTimeoutMs);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop(defaultKillTimeoutMs);
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        if (overflowed) return;
        bytes += chunk.length;
        if (bytes > maxOutputBytes) {
          overflowed = true;
          chunks.length = 0;
          stop(defaultKillTimeoutMs);
          return;
        }
        chunks.push(chunk);
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (keepStderr) stderr = (stderr + chunk).slice(0, MAX_KEPT_STDERR);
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
      if (drainTimeoutMs !== undefined) {
        child.on('exit', (code, signal) => {
          // It has ended in time: only its output is waited for.
          clearTimeout(timer);
          if (!finished) drainTimer = setTimeout(() => finish(code, signal), drainTimeoutMs);
        });
      }
      child.on('close', (code, signal) => finish(code, signal));
    });
    const running: RunningProcess = {
      stop: (killTimeoutMs = defaultKillTimeoutMs) => stop(killTimeoutMs),
      done,
      stopOnRestart,
    };
    this.running.add(running);
    void done.finally(() => this.running.delete(running));
    return done;
  }

  /**
   * `restart`: stops the processes with stopOnRestart. `all`: stops them too, and the other ones once they have had
   * graceMs to end. Resolves when they have exited (or were killed).
   */
  async stop(scope: 'restart' | 'all', graceMs = 0): Promise<void> {
    const processes = [...this.running];
    const now = processes.filter((process) => process.stopOnRestart);
    for (const process of now) process.stop();
    if (scope === 'restart') {
      await Promise.all(now.map((process) => process.done));
      return;
    }
    const later = processes.filter((process) => !process.stopOnRestart);
    await Promise.all([
      ...now.map((process) => process.done),
      ...later.map(async (process) => {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([process.done, new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
        clearTimeout(timer);
        process.stop(Math.min(this.options.killTimeoutMs, DISPOSE_KILL_TIMEOUT_MS));
        await process.done;
      }),
    ]);
  }
}
