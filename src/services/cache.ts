import { randomUUID } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { Provider, UsageSnapshot } from '../model';
import { errorCode } from '../errors';
import { parseJson, parseUsageSnapshot } from '../validation';
import { FileLock, type LockFs } from './fileLock';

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
export interface CacheFs extends LockFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode: number; flag: 'wx' }): Promise<void>;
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
 * A saved snapshot observed further than this in the future was written while the clock was ahead. It is overwritten,
 * or it would keep every later observation out until the clock caught up with it.
 */
const FUTURE_TOLERANCE_MS = 60_000;

export class UsageCache {
  private readonly lock: FileLock;
  private readonly fs: CacheFs;
  private readonly now: () => number;
  /** Queue writes to the same provider from this instance in call order. */
  private readonly pending = new Map<Provider, Promise<unknown>>();

  constructor(
    readonly directory: string,
    options: UsageCacheOptions = {},
  ) {
    this.fs = options.fs ?? fsPromises;
    this.lock = new FileLock(this.fs, options.platform, options.sleep);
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
    return this.lock.run(target, () => this.replaceSnapshot(target, clean));
  }

  private async replaceSnapshot(target: string, clean: UsageSnapshot): Promise<WriteResult> {
    const saved = await this.readSnapshot(clean.provider);
    const savedIsNewer = saved !== null && saved.observedAtMs > clean.observedAtMs;
    if (savedIsNewer && saved.observedAtMs <= this.now() + FUTURE_TOLERANCE_MS) return 'skipped';

    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await this.fs.writeFile(temporary, `${JSON.stringify(clean)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await this.lock.withWindowsRetry(() => this.fs.rename(temporary, target));
    } catch (error) {
      await this.fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return 'written';
  }
}
