import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { errorCode } from '../errors';

export interface LockFs {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  readdir(path: string): Promise<string[]>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  stat(path: string): Promise<{ mtimeMs: number }>;
}

/**
 * On Windows, renaming or removing a path can fail while another process has it open.
 */
const WINDOWS_RETRY_DELAYS_MS = [50, 100, 200, 400];
const RETRYABLE_WINDOWS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const LOCK_RETRY_DELAY_MS = 50;
/** The default wait for another holder: about 3 seconds, enough for a cache write. */
const LOCK_MAX_RETRIES = 60;
/** How often a holder publishes a new name for its owner directory. */
const HEARTBEAT_MS = 30_000;
/**
 * A lock whose heartbeat was not updated for this long may have been left by a holder that ended without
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
  /** How long to wait for another holder before failing with LockBusyError. */
  maxWaitMs?: number;
  /**
   * Whether maxWaitMs applies to each holder: the wait starts again when the lock passes to another holder, so that
   * only one holder that keeps it too long ends the wait, not several holders in turn.
   */
  waitForEachHolder?: boolean;
  /** Checked between attempts: when it returns true, the wait ends with LockWaitCancelledError. */
  cancelled?: () => boolean;
};

/**
 * Another holder kept the lock for the whole wait. The error of the last attempt is the cause: its code depends on the
 * platform (EEXIST or ENOTEMPTY, but EPERM on Windows).
 */
export class LockBusyError extends Error {
  readonly code = 'LOCKED';
}

/** The wait for the lock was cancelled before the lock was taken. */
export class LockWaitCancelledError extends Error {}

/**
 * Track the locks this process is actually holding across FileLock instances. Its PID may also be on a lock left
 * by a previous process.
 */
const activeHolders = new Set<string>();
/** Owner directories this process finished with but could not remove. The next acquisition can remove them. */
const unreleasedOwners = new Set<string>();

type LockOwner = { holder: string; pid: number; updatedAtMs: number | null };

/** The stable `<pid>-<uuid>` and optional `-<updatedAtMs>-<sequence>` from the owner directory name. */
function parseOwner(owner: string): LockOwner | null {
  const match = /^((\d+)-[\da-f-]{36})(?:-(\d+)-\d+)?$/.exec(owner);
  if (match === null) return null;
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  return { holder: match[1], pid, updatedAtMs: match[3] === undefined ? null : Number(match[3]) };
}

function lockOwnerExited(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

export class FileLock {
  /**
   * For each lock, the name that looks stale, its time, and when this process first saw it so (monotonic).
   */
  private readonly suspects = new Map<string, { ownerDirectory: string; updatedAtMs: number; sinceMs: number }>();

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
    const holder = `${process.pid}-${id}`;
    let sequence = 0;
    const nextOwner = (): string => `${holder}-${Date.now()}-${sequence++}`;
    let owner = nextOwner();
    let ownedDirectory = candidate;
    let heartbeat: NodeJS.Timeout | undefined;
    let renewal: Promise<void> | undefined;
    activeHolders.add(holder);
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
          if (options.waitForEachHolder !== true && waits >= maxRetries) throw await this.waitError(lock, error);
          const currentHolder = await this.clearAbandonedLock(lock);
          if (options.waitForEachHolder === true && currentHolder !== null && currentHolder !== lastHolder) {
            lastHolder = currentHolder;
            waits = 0;
          }
          if (waits >= maxRetries) throw await this.waitError(lock, error);
          waits++;
          await this.sleep(LOCK_RETRY_DELAY_MS);
        }
      }
      // Refresh the time from before the wait. Each renewal renames the exact directory that a contender would
      // remove. If renewal wins, the contender's old name is gone; if removal wins, the owner cannot renew it.
      const renew = async (): Promise<void> => {
        const next = nextOwner();
        await this.withWindowsRetry(() => this.fs.rename(path.join(lock, owner), path.join(lock, next)));
        owner = next;
      };
      await renew();
      heartbeat = setInterval(() => {
        renewal ??= renew().catch(() => undefined).finally(() => {
          renewal = undefined;
        });
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      return await operation();
    } finally {
      clearInterval(heartbeat);
      await renewal;
      await this.releaseLock(ownedDirectory, owner, ownedDirectory === lock);
      activeHolders.delete(holder);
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

  /**
   * The error for a wait that ran out. On Windows, the code of a failed rename does not tell a lock in use from a
   * directory that cannot be renamed (such as missing permissions), so look for the holder.
   */
  private async waitError(lock: string, error: unknown): Promise<unknown> {
    if (this.isRetryableWindowsError(errorCode(error))) {
      const owners = await this.fs.readdir(lock).catch(() => []);
      if (owners.length === 0) return error;
    }
    return new LockBusyError('another holder kept the lock for the whole wait', { cause: error });
  }

  /** Removes the lock if its holder is gone. Returns the holder that still has it, if there is one. */
  private async clearAbandonedLock(lock: string): Promise<string | null> {
    let owners: string[];
    try {
      owners = await this.fs.readdir(lock);
    } catch (error) {
      // On Windows, a lock that its holder is just removing cannot be read for a moment: keep waiting.
      const code = errorCode(error);
      if (code !== 'ENOENT' && !this.isRetryableWindowsError(code)) throw error;
      return null;
    }
    if (owners.length === 1) {
      const name = owners[0];
      const ownerDirectory = path.join(lock, name);
      const owner = parseOwner(name);
      if (!unreleasedOwners.has(ownerDirectory)) {
        if (owner === null || activeHolders.has(owner.holder)) return owner?.holder ?? name;
        if (!lockOwnerExited(owner.pid) && !(await this.isStale(lock, ownerDirectory, owner))) return owner.holder;
      }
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
   * An old heartbeat must stay unchanged for STALE_CONFIRM_MS. Legacy locks could renew in place, so age alone
   * cannot show that one with a live PID in another process is safe to take over. For our own PID, the caller has
   * already checked that this process is not holding it.
   */
  private async isStale(lock: string, ownerDirectory: string, owner: LockOwner): Promise<boolean> {
    let updatedAtMs = owner.updatedAtMs;
    if (updatedAtMs === null) {
      if (owner.pid !== process.pid) return false;
      try {
        updatedAtMs = (await this.fs.stat(ownerDirectory)).mtimeMs;
      } catch (error) {
        return errorCode(error) === 'ENOENT';
      }
    }
    if (Date.now() - updatedAtMs <= STALE_LOCK_MS) {
      this.suspects.delete(lock);
      return false;
    }
    const suspect = this.suspects.get(lock);
    if (suspect === undefined || suspect.ownerDirectory !== ownerDirectory || suspect.updatedAtMs !== updatedAtMs) {
      this.suspects.set(lock, { ownerDirectory, updatedAtMs, sinceMs: this.monotonicNow() });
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
