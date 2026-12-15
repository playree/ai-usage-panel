import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { errorCode } from '../errors';

export interface LockFs {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  readdir(path: string): Promise<string[]>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  stat(path: string): Promise<{ mtimeMs: number }>;
  utimes(path: string, atime: Date, mtime: Date): Promise<void>;
}

/**
 * On Windows, renaming or removing a path can fail while another process has it open.
 */
const WINDOWS_RETRY_DELAYS_MS = [50, 100, 200, 400];
const RETRYABLE_WINDOWS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const LOCK_RETRY_DELAY_MS = 50;
/** The default wait for another holder: about 3 seconds, enough for a cache write. */
const LOCK_MAX_RETRIES = 60;
/** How often a holder updates the time of its owner directory, to show that it still holds the lock. */
const HEARTBEAT_MS = 30_000;
/**
 * A lock whose owner directory was not updated for this long may have been left by a holder that ended without
 * releasing it, while another process got its PID. No holder keeps a lock this long anyway: a Claude usage run keeps
 * it about a minute at most, a cache write a few milliseconds.
 */
const STALE_LOCK_MS = 10 * 60 * 1000;
/**
 * How long such a lock must stay unchanged, measured by the monotonic clock of this process, before it is taken over.
 * After the machine sleeps, every lock looks old until its holder wakes up and updates it: this leaves the holder the
 * time to do so. A holder that cannot update it, or whose process stays paused longer (for example in a debugger), can
 * lose the lock while it still runs.
 */
const STALE_CONFIRM_MS = 3 * 60 * 1000;

export type LockWaitOptions = {
  /** How long to wait for another holder before failing with its error (EEXIST or ENOTEMPTY). */
  maxWaitMs?: number;
  /**
   * Whether maxWaitMs applies to each holder: the wait starts again when the lock passes to another holder, so that
   * only one holder that keeps it too long ends the wait, not several holders in turn.
   */
  waitForEachHolder?: boolean;
  /** Checked between attempts: when it returns true, the wait ends with LockWaitCancelledError. */
  cancelled?: () => boolean;
};

/** The wait for the lock was cancelled before the lock was taken. */
export class LockWaitCancelledError extends Error {}

/**
 * Owner directories of locks that this process finished with but could not remove (for example, a permission error).
 * They are removed before the next lock is taken. A lock of this process that is still in use is not in this set, so
 * it is never removed by mistake: neither its PID nor its age makes it abandoned.
 */
const unreleasedOwners = new Set<string>();

/** The PID in the name of an owner directory (`<pid>-<uuid>`), or null. */
function ownerPid(owner: string): number | null {
  const match = /^(\d+)-[\da-f-]{36}$/.exec(owner);
  if (match === null) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : null;
}

function lockOwnerExited(owner: string): boolean {
  const pid = ownerPid(owner);
  if (pid === null || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

export class FileLock {
  /**
   * For each lock, the owner that looks stale: its time and when this process first saw it so (monotonic). One entry
   * per lock path, replaced when the owner or its time changes.
   */
  private readonly suspects = new Map<string, { ownerDirectory: string; mtimeMs: number; sinceMs: number }>();

  constructor(
    private readonly fs: LockFs,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    /** A clock that does not jump with the system time (performance.now()). */
    private readonly monotonicNow: () => number = () => performance.now(),
  ) {}

  async run<T>(target: string, operation: () => Promise<T>, options: LockWaitOptions = {}): Promise<T> {
    const maxRetries = options.maxWaitMs === undefined
      ? LOCK_MAX_RETRIES
      : Math.max(0, Math.ceil(options.maxWaitMs / LOCK_RETRY_DELAY_MS));
    const lock = `${target}.lock`;
    const id = randomUUID();
    const candidate = `${lock}-${id}`;
    const owner = `${process.pid}-${id}`;
    let ownedDirectory = candidate;
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      // Publish a nonempty directory atomically. Renaming cannot replace another writer's nonempty lock.
      await this.fs.mkdir(path.join(candidate, owner), { recursive: true, mode: 0o700 });
      let waits = 0;
      let lastHolder: string | null = null;
      for (;;) {
        try {
          await this.fs.rename(candidate, lock);
          ownedDirectory = lock;
          break;
        } catch (error) {
          const code = errorCode(error);
          const busy = code === 'EEXIST' || code === 'ENOTEMPTY' || this.isRetryableWindowsError(code);
          if (!busy) throw error;
          if (options.cancelled?.() === true) throw new LockWaitCancelledError('the wait for the lock was cancelled');
          if (options.waitForEachHolder !== true && waits >= maxRetries) throw error;
          const holder = await this.clearAbandonedLock(lock);
          if (options.waitForEachHolder === true && holder !== null && holder !== lastHolder) {
            lastHolder = holder;
            waits = 0;
          }
          if (waits >= maxRetries) throw error;
          waits++;
          await this.sleep(LOCK_RETRY_DELAY_MS);
        }
      }
      // The owner directory was made before the wait. Its time tells the others that the lock is held: it is updated
      // now and while the operation runs. A failure is left to show later as a stale lock.
      const touch = (): Promise<void> => {
        const now = new Date();
        return this.fs.utimes(path.join(lock, owner), now, now).catch(() => undefined);
      };
      await touch();
      heartbeat = setInterval(() => void touch(), HEARTBEAT_MS);
      heartbeat.unref?.();
      return await operation();
    } finally {
      clearInterval(heartbeat);
      await this.releaseLock(ownedDirectory, owner, ownedDirectory === lock);
    }
  }

  /**
   * Removes the owner directory and then the lock directory. If deleting a published owner fails, the next
   * acquisition can remove it without failing the completed operation.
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

  /** Removes the lock if its holder is gone. Returns the holder that still has it, if there is one. */
  private async clearAbandonedLock(lock: string): Promise<string | null> {
    let owners: string[];
    try {
      owners = await this.fs.readdir(lock);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      return null;
    }
    if (owners.length === 1) {
      const ownerDirectory = path.join(lock, owners[0]);
      const abandoned =
        unreleasedOwners.has(ownerDirectory) || lockOwnerExited(owners[0]) || (await this.isStale(lock, owners[0]));
      if (!abandoned) return owners[0];
      this.suspects.delete(lock);
      await this.removeEmptyDirectory(ownerDirectory);
      unreleasedOwners.delete(ownerDirectory);
    } else if (owners.length !== 0) {
      return null;
    } else {
      this.suspects.delete(lock);
    }
    // Another writer can take the lock between these operations. rmdir only removes an empty directory.
    await this.removeEmptyDirectory(lock);
    return null;
  }

  /**
   * Whether a lock of another process was not updated for STALE_LOCK_MS, and has stayed so for STALE_CONFIRM_MS since
   * this process first saw it. An owner directory that is gone was just released; one that cannot be read otherwise
   * (on Windows, while it is being removed) is waited for.
   */
  private async isStale(lock: string, owner: string): Promise<boolean> {
    if (ownerPid(owner) === process.pid) return false;
    const ownerDirectory = path.join(lock, owner);
    let mtimeMs: number;
    try {
      mtimeMs = (await this.fs.stat(ownerDirectory)).mtimeMs;
    } catch (error) {
      return errorCode(error) === 'ENOENT';
    }
    if (Date.now() - mtimeMs <= STALE_LOCK_MS) {
      this.suspects.delete(lock);
      return false;
    }
    const suspect = this.suspects.get(lock);
    if (suspect === undefined || suspect.ownerDirectory !== ownerDirectory || suspect.mtimeMs !== mtimeMs) {
      this.suspects.set(lock, { ownerDirectory, mtimeMs, sinceMs: this.monotonicNow() });
      return false;
    }
    return this.monotonicNow() - suspect.sinceMs >= STALE_CONFIRM_MS;
  }

  private async removeEmptyDirectory(directory: string): Promise<void> {
    try {
      await this.withWindowsRetry(() => this.fs.rmdir(directory));
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    }
  }

  async withWindowsRetry(operation: () => Promise<void>): Promise<void> {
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

  private isRetryableWindowsError(code: string | null): boolean {
    return this.platform === 'win32' && code !== null && RETRYABLE_WINDOWS_CODES.has(code);
  }
}
