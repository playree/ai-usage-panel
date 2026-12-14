import { randomUUID } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { Provider, UsageSnapshot } from '../model';
import { parseJson, parseUsageSnapshot } from '../validation';

/*
 * The last snapshot of each provider, kept on disk so that it can be shown (as cached) at startup and shared by the
 * VS Code windows. The files hold only the fields of UsageSnapshot.
 */

export type CacheLocationInput = {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  homedir: string;
};

/**
 * - Windows: `%LOCALAPPDATA%\AIUsagePanel\v1`
 * - macOS: `~/Library/Caches/AIUsagePanel/v1`
 * - Linux and others: `${XDG_STATE_HOME:-~/.local/state}/ai-usage-panel/v1` (a relative XDG_STATE_HOME is ignored, as
 *   the XDG Base Directory Specification says)
 */
export function cacheDirectory({ platform, env, homedir: home }: CacheLocationInput): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    const base =
      localAppData && path.win32.isAbsolute(localAppData) ? localAppData : path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(base, 'AIUsagePanel', 'v1');
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Caches', 'AIUsagePanel', 'v1');
  const stateHome = env.XDG_STATE_HOME;
  const base = stateHome && path.posix.isAbsolute(stateHome) ? stateHome : path.posix.join(home, '.local', 'state');
  return path.posix.join(base, 'ai-usage-panel', 'v1');
}

/** The cache directory of this machine. */
export function defaultCacheDirectory(): string {
  return cacheDirectory({ platform: process.platform, env: process.env, homedir: homedir() });
}

/** The file operations the cache uses; tests replace them to record the calls or to make them fail. */
export interface CacheFs {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  readdir(path: string): Promise<string[]>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode: number; flag: 'wx' }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  rm(path: string, options: { force: true }): Promise<void>;
}

export type UsageCacheOptions = {
  platform?: NodeJS.Platform;
  fs?: CacheFs;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type WriteResult = 'written' | 'skipped';

/**
 * On Windows, renaming or removing a path can fail while another process has it open.
 */
const WINDOWS_RETRY_DELAYS_MS = [50, 100, 200, 400];
const RETRYABLE_WINDOWS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const LOCK_RETRY_DELAY_MS = 50;
const LOCK_MAX_RETRIES = 60;

/**
 * A saved snapshot observed further than this in the future was written while the clock was ahead. It is overwritten,
 * or it would keep every later observation out until the clock caught up with it.
 */
const FUTURE_TOLERANCE_MS = 60_000;

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

/**
 * Owner directories of locks that this process finished with but could not remove (for example, a permission error).
 * They are removed before the next lock is taken. A lock of this process that is still in use is not in this set, so
 * it is never removed by mistake even though its PID is alive.
 */
const unreleasedOwners = new Set<string>();

function lockOwnerExited(owner: string): boolean {
  const match = /^(\d+)-[\da-f-]{36}$/.exec(owner);
  if (match === null) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

export class UsageCache {
  private readonly platform: NodeJS.Platform;
  private readonly fs: CacheFs;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  /** Queue writes to the same provider from this instance in call order. */
  private readonly pending = new Map<Provider, Promise<unknown>>();

  constructor(
    readonly directory: string,
    options: UsageCacheOptions = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.fs = options.fs ?? fsPromises;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  filePath(provider: Provider): string {
    return path.join(this.directory, `${provider}.json`);
  }

  /** The saved snapshot of the provider, or null when there is none or it cannot be read. */
  read(provider: Provider): Promise<UsageSnapshot | null> {
    return this.readSnapshot(provider).catch(() => null);
  }

  private async readSnapshot(provider: Provider): Promise<UsageSnapshot | null> {
    let text: string;
    try {
      text = await this.fs.readFile(this.filePath(provider), 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      return null;
    }
    const snapshot = parseUsageSnapshot(parseJson(text));
    return snapshot?.provider === provider ? snapshot : null;
  }

  /**
   * Saves the snapshot unless the saved one was observed later (but not in the future). A per-file lock covers the
   * timestamp check and the atomic replacement, including when multiple VS Code windows share the cache.
   */
  write(snapshot: UsageSnapshot): Promise<WriteResult> {
    const previous = this.pending.get(snapshot.provider) ?? Promise.resolve();
    const result = previous.then(
      () => this.writeNow(snapshot),
      () => this.writeNow(snapshot),
    );
    this.pending.set(snapshot.provider, result);
    return result;
  }

  private async writeNow(snapshot: UsageSnapshot): Promise<WriteResult> {
    const clean = parseUsageSnapshot(snapshot);
    if (clean === null) throw new TypeError('The usage snapshot is not valid');
    await this.fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = this.filePath(clean.provider);
    return this.withWriteLock(target, () => this.replaceSnapshot(target, clean));
  }

  private async withWriteLock(target: string, write: () => Promise<WriteResult>): Promise<WriteResult> {
    const lock = `${target}.lock`;
    const id = randomUUID();
    const candidate = `${lock}-${id}`;
    const owner = `${process.pid}-${id}`;
    let ownedDirectory = candidate;
    try {
      // Publish a nonempty directory atomically. Renaming cannot replace another writer's nonempty lock.
      await this.fs.mkdir(path.join(candidate, owner), { recursive: true, mode: 0o700 });
      for (let attempt = 0; ; attempt++) {
        try {
          await this.fs.rename(candidate, lock);
          ownedDirectory = lock;
          break;
        } catch (error) {
          const code = errorCode(error);
          const busy = code === 'EEXIST' || code === 'ENOTEMPTY' || this.isRetryableWindowsError(code);
          if (!busy || attempt === LOCK_MAX_RETRIES) throw error;
          await this.clearAbandonedLock(lock);
          await this.sleep(LOCK_RETRY_DELAY_MS);
        }
      }
      return await write();
    } finally {
      await this.releaseLock(ownedDirectory, owner, ownedDirectory === lock);
    }
  }

  /**
   * Removes the owner directory and then the lock directory. A failure does not fail the write, whose snapshot is
   * already saved: a published lock whose owner directory is left is recorded and removed before the next lock.
   */
  private async releaseLock(directory: string, owner: string, published: boolean): Promise<void> {
    const ownerDirectory = path.join(directory, owner);
    try {
      await this.removeEmptyDirectory(ownerDirectory);
    } catch {
      if (published) unreleasedOwners.add(ownerDirectory);
      return;
    }
    // An empty lock left here does not block the next writer: clearAbandonedLock removes it.
    await this.removeEmptyDirectory(directory).catch(() => undefined);
  }

  private async clearAbandonedLock(lock: string): Promise<void> {
    let owners: string[];
    try {
      owners = await this.fs.readdir(lock);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      return;
    }
    if (owners.length === 1) {
      const ownerDirectory = path.join(lock, owners[0]);
      if (!unreleasedOwners.has(ownerDirectory) && !lockOwnerExited(owners[0])) return;
      await this.removeEmptyDirectory(ownerDirectory);
      unreleasedOwners.delete(ownerDirectory);
    } else if (owners.length !== 0) {
      return;
    }
    // Another writer can take the lock between these operations. rmdir only removes an empty directory.
    await this.removeEmptyDirectory(lock);
  }

  private async removeEmptyDirectory(directory: string): Promise<void> {
    try {
      await this.withWindowsRetry(() => this.fs.rmdir(directory));
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    }
  }

  private async replaceSnapshot(target: string, clean: UsageSnapshot): Promise<WriteResult> {
    const saved = await this.readSnapshot(clean.provider);
    const savedIsNewer = saved !== null && saved.observedAtMs > clean.observedAtMs;
    if (savedIsNewer && saved.observedAtMs <= this.now() + FUTURE_TOLERANCE_MS) return 'skipped';

    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await this.fs.writeFile(temporary, `${JSON.stringify(clean)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await this.withWindowsRetry(() => this.fs.rename(temporary, target));
    } catch (error) {
      await this.fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return 'written';
  }

  private async withWindowsRetry(operation: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await operation();
        return;
      } catch (error) {
        const delay = WINDOWS_RETRY_DELAYS_MS[attempt];
        if (!this.isRetryableWindowsError(errorCode(error)) || delay === undefined) throw error;
        await this.sleep(delay);
      }
    }
  }

  private isRetryableWindowsError(code: unknown): boolean {
    return this.platform === 'win32' && typeof code === 'string' && RETRYABLE_WINDOWS_CODES.has(code);
  }
}
