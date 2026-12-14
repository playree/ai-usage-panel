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
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode: number; flag: 'wx' }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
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
 * On Windows, rename fails while another process (another VS Code window, an antivirus scanner) has the target open.
 * Such failures are retried after these delays.
 */
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400];
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * A saved snapshot observed further than this in the future was written while the clock was ahead. It is overwritten,
 * or it would keep every later observation out until the clock caught up with it.
 */
const FUTURE_TOLERANCE_MS = 60_000;

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

export class UsageCache {
  private readonly platform: NodeJS.Platform;
  private readonly fs: CacheFs;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  /** Writes of the same provider in this process run one at a time. */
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
  async read(provider: Provider): Promise<UsageSnapshot | null> {
    let text: string;
    try {
      text = await this.fs.readFile(this.filePath(provider), 'utf8');
    } catch {
      return null;
    }
    const snapshot = parseUsageSnapshot(parseJson(text));
    return snapshot?.provider === provider ? snapshot : null;
  }

  /**
   * Saves the snapshot unless the saved one was observed later (but not in the future). The file is written to a temporary file in the same
   * directory and renamed over the old one, so a reader never sees half a file. Between windows the check and the
   * rename are not atomic: two windows writing at the same moment may keep either one, which are both recent.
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
    const saved = await this.read(clean.provider);
    const savedIsNewer = saved !== null && saved.observedAtMs > clean.observedAtMs;
    if (savedIsNewer && saved.observedAtMs <= this.now() + FUTURE_TOLERANCE_MS) return 'skipped';

    await this.fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = this.filePath(clean.provider);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await this.fs.writeFile(temporary, `${JSON.stringify(clean)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await this.renameWithRetry(temporary, target);
    } catch (error) {
      await this.fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return 'written';
  }

  private async renameWithRetry(from: string, to: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.fs.rename(from, to);
        return;
      } catch (error) {
        const delay = RENAME_RETRY_DELAYS_MS[attempt];
        const retryable = this.platform === 'win32' && RETRYABLE_RENAME_CODES.has(String(errorCode(error)));
        if (!retryable || delay === undefined) throw error;
        await this.sleep(delay);
      }
    }
  }
}
