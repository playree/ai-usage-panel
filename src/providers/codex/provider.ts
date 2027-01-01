import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { errorCode } from '../../errors';
import type { ProviderIssue, ProviderState } from '../../model';
import type { RefreshOutcome, RefreshTrigger } from '../../services/scheduler';
import {
  cliStartFailure,
  executableProblem,
  executableSource,
  isRunning,
  NOT_RUNNABLE_CODES,
  ProviderBase,
  type FoundExecutable,
  type Logger as BaseLogger,
  type UsageCacheLike,
} from '../common';
import { executablePathForLog, type ExecutableResult } from '../executable';
import { mergeRateLimitsUpdate, parseAccount, parseCodexVersion, parseRateLimits, toSnapshot, type CodexLimits } from './parse';
import { JsonRpcClient, RpcRequestError, type RpcNotification } from './rpc';
import { prepareWorkDirectory, type WorkDirectory } from '../workDirectory';

/*
 * Reads the Codex rate limits from `codex app-server`, the local JSON-RPC server of the Codex CLI, started as a child
 * process with the sign-in the CLI already has. While the usage is refreshed automatically, the process is kept between
 * refreshes (so that it can send `account/rateLimits/updated`); otherwise it is stopped after each read. It is also
 * stopped when it fails, when the sign-in cannot read limits (so that a new sign-in is picked up by the next start) and
 * when the extension stops.
 *
 * Only initialize, initialized, account/read and account/rateLimits/read are sent: no thread or turn is started, so
 * reading the limits does not use them. Responses, notifications and stderr hold account identifiers and paths: they
 * are never logged, only counted or summarized.
 */

export type Logger = BaseLogger & {
  trace(message: string): void;
};

export type SpawnAppServer = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

export type CodexProviderOptions = {
  /** The version of this extension, sent as `clientInfo.version`. */
  clientVersion: string;
  globalStorage: string;
  workspaceFolders: () => readonly string[];
  findExecutable: () => Promise<ExecutableResult>;
  cache: UsageCacheLike;
  log: Logger;
  /** Whether automatic launches are allowed and the process is kept between reads. */
  isAutomatic?: () => boolean;
  spawn?: SpawnAppServer;
  now?: () => number;
  requestTimeoutMs?: number;
  /** How long a stopped process may take to exit after SIGTERM before it is killed. */
  killTimeoutMs?: number;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_KILL_TIMEOUT_MS = 3_000;
const CLEANUP_FAILURE = 'Codex: could not remove the temporary app-server working directory';
/** The JSON-RPC error app-server returns from account/rateLimits/read when the sign-in cannot read limits. */
const AUTHENTICATION_REQUIRED = -32600;

class NotConfiguredError extends Error {
  constructor(
    readonly detail: string,
    readonly issue: ProviderIssue,
  ) {
    super(detail);
  }
}

/** The refresh was overtaken by restart(): its result is dropped. */
class RestartedError extends Error {}

type Session = {
  child: ChildProcessWithoutNullStreams;
  client: JsonRpcClient;
  workDirectory: WorkDirectory;
  limits: CodexLimits | null;
  ready: Promise<void>;
  exited: Promise<void>;
  spawnErrorCode: string | null;
};

export class CodexProvider extends ProviderBase {
  private session: Session | null = null;
  private stopping: Promise<void> | null = null;
  private readonly stderr = { lines: 0, errors: 0, warnings: 0, tail: '' };
  /** Increased by restart(), so that a refresh that started before it does not keep or report the old process. */
  private generation = 0;
  /** The number of reads that are running. */
  private reading = 0;
  private readonly spawn: SpawnAppServer;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly killTimeoutMs: number;

  constructor(private readonly options: CodexProviderOptions) {
    super('codex', options);
    this.spawn = options.spawn ?? nodeSpawn;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
  }

  /** Reads the limits now. Never throws: a failure is the `error` status, which the scheduler backs off from. */
  async refresh(): Promise<ProviderState> {
    return (await this.attempt('manual')) ?? this.currentState;
  }

  /**
   * Reads the limits now, for the scheduler: `interrupted` when restart() or dispose() overtook the read, which is
   * neither a success nor a failure (the state stays as it was, possibly an earlier `error`).
   */
  async refreshOutcome(trigger: RefreshTrigger = 'manual'): Promise<RefreshOutcome> {
    const state = await this.attempt(trigger);
    if (state === null) return 'interrupted';
    return state.status === 'error' ? 'failure' : 'success';
  }

  /** One read. Null when it was overtaken by restart() or dispose(): its result is dropped. */
  private async attempt(trigger: RefreshTrigger): Promise<ProviderState | null> {
    if (this.disposed) return null;
    const attemptAtMs = this.now();
    const generation = this.generation;
    this.reading++;
    try {
      const session = await this.ensureSession(generation, trigger);
      if (generation !== this.generation || this.disposed) throw new RestartedError();
      const account = await session.client.request(
        'account/read',
        {},
        this.requestTimeoutMs,
        (result) => {
          const status = parseAccount(result);
          return status === 'unauthenticated' || status === 'unsupported' ? this.signedOut(status, attemptAtMs) : null;
        },
      );
      if (account !== null) return account;
      return await session.client.request(
        'account/rateLimits/read',
        { excludeResetCreditDetails: true },
        this.requestTimeoutMs,
        (result) => {
          const limits = parseRateLimits(result);
          if (limits === null) throw new RpcRequestError('protocol', 'account/rateLimits/read', null, 'unreadable result');
          session.limits = limits;
          this.loggedWarnings.clear();
          return this.publish(limits, attemptAtMs);
        },
      );
    } catch (error) {
      return this.fail(error, attemptAtMs, generation);
    } finally {
      this.reading--;
      this.logStderr();
      await this.stopUnlessKept();
    }
  }

  /**
   * Stops the process when it is not to be kept and no read is using it: after a read, and when the caller calls it
   * because `isAutomatic` has changed. The next read waits for its end and starts a new one.
   */
  async stopUnlessKept(): Promise<void> {
    if (this.reading > 0 || this.options.isAutomatic?.() !== false) return;
    await this.stopSession();
  }

  /**
   * Stops the process (for example, after the executable setting changed). The next refresh starts a new one. A
   * refresh that is running ends without a result: it is not counted as a failure.
   */
  restart(): Promise<void> {
    this.generation++;
    this.loggedWarnings.clear();
    return this.stopSession();
  }

  /** Stops the process and drops the listeners. Resolves when the process has exited (or was killed). */
  dispose(): Promise<void> {
    this.markDisposed();
    return this.stopSession();
  }

  /**
   * Shows the limits at once and saves them in the background (the cache writes them in call order). Limits without
   * any window are shown as unknown and leave the prior values in the cache.
   */
  private publish(limits: CodexLimits, attemptAtMs: number | null): ProviderState {
    const snapshot = toSnapshot(limits, this.now());
    if (snapshot.windows.length > 0) {
      this.options.cache.write(snapshot).catch((error: unknown) => {
        this.options.log.warn(`Codex: could not save the cache (${errorCode(error) ?? 'unknown error'})`);
      });
    }
    return this.setState({
      status: snapshot.windows.length === 0 ? 'unknown' : 'ok',
      snapshot,
      lastAttemptAtMs: attemptAtMs ?? this.currentState.lastAttemptAtMs,
    });
  }

  private signedOut(status: 'unauthenticated' | 'unsupported', attemptAtMs: number): ProviderState {
    // A new sign-in is read by a new process.
    void this.stopSession();
    return this.setState({ status, snapshot: null, lastAttemptAtMs: attemptAtMs });
  }

  private fail(error: unknown, attemptAtMs: number, generation: number): ProviderState | null {
    // restart() closed the process under this refresh, or the provider stopped: nothing failed.
    if (error instanceof RestartedError || generation !== this.generation || this.disposed) return null;
    const spawnErrorCode = this.session?.spawnErrorCode ?? null;
    void this.stopSession();
    if (error instanceof NotConfiguredError) {
      this.warnOnce(`Codex: ${error.detail}`);
      return this.setState({ status: 'notConfigured', snapshot: null, lastAttemptAtMs: attemptAtMs, issue: error.issue });
    }
    if (spawnErrorCode !== null && NOT_RUNNABLE_CODES.has(spawnErrorCode)) {
      this.warnOnce(`Codex: ${cliStartFailure('codex', spawnErrorCode)}`);
      return this.setState({ status: 'notConfigured', snapshot: null, lastAttemptAtMs: attemptAtMs, issue: 'cliStart' });
    }
    if (
      error instanceof RpcRequestError &&
      error.reason === 'rpcError' &&
      error.method === 'account/rateLimits/read' &&
      error.code === AUTHENTICATION_REQUIRED
    ) {
      // account/read still says ChatGPT, but the sign-in cannot read limits: it has expired.
      return this.signedOut('unauthenticated', attemptAtMs);
    }
    const detail = error instanceof RpcRequestError ? error.message : (errorCode(error) ?? 'unexpected error');
    let issue: ProviderIssue | undefined;
    if (spawnErrorCode !== null) issue = 'cliStart';
    else if (error instanceof RpcRequestError) issue = `codex-${error.reason}`;
    this.options.log.warn(`Codex: refresh failed: ${detail}`);
    return this.setState({
      status: 'error',
      snapshot: this.currentState.snapshot,
      lastAttemptAtMs: attemptAtMs,
      error: detail,
      issue,
    });
  }

  private async ensureSession(generation: number, trigger: RefreshTrigger): Promise<Session> {
    const cannotLaunch = (): boolean =>
      generation !== this.generation || this.disposed || (trigger === 'auto' && this.options.isAutomatic?.() === false);
    const current = this.session;
    if (current !== null && !current.client.closed) {
      await current.ready;
      return current;
    }
    await this.stopSession();

    const executable = await this.options.findExecutable();
    if (cannotLaunch()) throw new RestartedError();
    this.warnIgnoredSetting(executable);
    if (executable.kind !== 'found') {
      const { detail, issue } = executableProblem('codex', executable);
      throw new NotConfiguredError(detail, issue);
    }

    const workDirectory = await prepareWorkDirectory(this.options.globalStorage, this.options.workspaceFolders());
    if (workDirectory === null) {
      throw new NotConfiguredError('no app-server working directory outside the workspace', 'noWorkDirectory');
    }
    let session: Session;
    try {
      if (cannotLaunch()) throw new RestartedError();
      session = this.startSession(executable, workDirectory);
    } catch (error) {
      await this.cleanupWorkDirectory(workDirectory, CLEANUP_FAILURE);
      throw error;
    }
    this.session = session;
    await session.ready;
    return session;
  }

  private startSession(executable: FoundExecutable, workDirectory: WorkDirectory): Session {
    // Logged before the start, so that a start that fails also tells which CLI was tried. The version is logged once
    // app-server has answered initialize.
    this.options.log.info(
      `Codex: starting app-server (${executablePathForLog(executable.path, 'codex')}, ${executableSource('codex', executable)})`,
    );
    const child = this.spawn(executable.path, ['app-server'], {
      cwd: workDirectory.path,
      shell: false,
      windowsHide: true,
    });
    const session: Session = {
      child,
      client: new JsonRpcClient(child.stdout, child.stdin, {
        onNotification: (notification) => this.onNotification(session, notification),
      }),
      workDirectory,
      limits: null,
      ready: Promise.resolve(),
      exited: new Promise((resolve) => {
        child.once('close', () => resolve());
        // A process that could not be started has no 'close' to wait for.
        child.once('error', () => {
          if (child.pid === undefined) resolve();
        });
      }),
      spawnErrorCode: null,
    };
    child.on('error', (error) => {
      // An error after the start (such as a failed kill) is not a spawn failure: the client sees the exit.
      if (child.pid !== undefined) return;
      session.spawnErrorCode ??= errorCode(error) ?? 'unknown';
      session.client.close('closed', `spawn failed (${session.spawnErrorCode})`);
    });
    // Closed on 'close' rather than 'exit', so that a response still in the stdout pipe is read first.
    child.on('close', (code, signal) => {
      session.client.close('closed', `exited (${signal ?? `code ${code}`})`);
      if (this.session === session) this.options.log.info(`Codex: app-server exited (${signal ?? `code ${code}`})`);
    });
    this.stderr.tail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => this.countStderr(chunk));
    // Ignore an error of stdin here: the client sees it and closes.
    child.stdin.on('error', () => undefined);

    session.ready = (async () => {
      const initialized = await session.client.request(
        'initialize',
        {
          clientInfo: { name: 'ai-usage-panel', title: 'AI Usage Panel', version: this.options.clientVersion },
          capabilities: null,
        },
        this.requestTimeoutMs,
      );
      session.client.notify('initialized');
      if (this.session === session) {
        this.options.log.info(`Codex: app-server started (Codex CLI ${parseCodexVersion(initialized) ?? 'version unknown'})`);
      }
    })();
    // The caller awaits ready; this only keeps a failure that nobody awaits from being reported as unhandled.
    session.ready.catch(() => undefined);
    return session;
  }

  private onNotification(session: Session, notification: RpcNotification): void {
    if (session !== this.session || this.disposed || notification.method !== 'account/rateLimits/updated') return;
    const merged = mergeRateLimitsUpdate(session.limits, notification.params);
    if (merged === null || merged === session.limits) return;
    session.limits = merged;
    this.options.log.trace('Codex: rate limits updated by app-server');
    void this.publish(merged, null);
  }

  private countStderr(chunk: string): void {
    const lines = (this.stderr.tail + chunk).split('\n');
    // The last piece is a line that has not ended yet.
    this.stderr.tail = (lines.pop() ?? '').slice(-1024);
    for (const line of lines) {
      if (line.trim() === '') continue;
      this.stderr.lines++;
      if (/\bERROR\b/.test(line)) this.stderr.errors++;
      else if (/\bWARN(ING)?\b/.test(line)) this.stderr.warnings++;
    }
  }

  /** Logs how much app-server wrote to stderr since the last refresh, never what it wrote (it holds paths and IDs). */
  private logStderr(): void {
    const { lines, errors, warnings } = this.stderr;
    if (lines === 0) return;
    this.options.log.info(`Codex: app-server wrote ${lines} lines to stderr (${errors} errors, ${warnings} warnings)`);
    this.stderr.lines = this.stderr.errors = this.stderr.warnings = 0;
  }

  private stopSession(): Promise<void> {
    const session = this.session;
    if (session === null) return this.stopping ?? Promise.resolve();
    this.session = null;
    this.stopping = this.shutdownSession(session).finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private async shutdownSession(session: Session): Promise<void> {
    session.client.close('closed', 'stopped');
    try {
      await this.waitForExit(session);
    } finally {
      await this.cleanupWorkDirectory(session.workDirectory, CLEANUP_FAILURE);
    }
  }

  private async waitForExit(session: Session): Promise<void> {
    const { child } = session;
    child.stdin.end();
    if (!isRunning(child)) return;
    child.kill('SIGTERM');
    let killTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      session.exited,
      new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          if (isRunning(child)) child.kill('SIGKILL');
          giveUpTimer = setTimeout(resolve, this.killTimeoutMs);
        }, this.killTimeoutMs);
      }),
    ]);
    clearTimeout(killTimer);
    clearTimeout(giveUpTimer);
  }
}
