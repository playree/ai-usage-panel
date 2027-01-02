import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode } from '../errors';
import type { Provider } from '../model';
import { FileLock, LockBusyError, type LockWaitOptions } from '../services/fileLock';
import { toEpochMs } from '../validation';

/** Another window held the lock for longer than the wait. */
export class RunGuardBusyError extends Error {}

/**
 * Serializes the usage runs of a provider on this machine and keeps, across windows and extension host exits, the mark
 * of a run that was not verified and when the usage was last asked for.
 */
export class UsageRunGuard {
  private readonly lock = new FileLock(fs);
  private readonly pendingPath: string;
  private readonly lastRunPath: string;

  constructor(
    private readonly directory: string,
    provider: Provider,
  ) {
    this.pendingPath = join(directory, `${provider}-usage.pending`);
    this.lastRunPath = join(directory, `${provider}-usage.last-run`);
  }

  /** Runs the operation under the lock. Fails with RunGuardBusyError when the lock stays taken for the whole wait. */
  async withLock<T>(operation: () => Promise<T>, options: LockWaitOptions = {}): Promise<T> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    let started = false;
    try {
      return await this.lock.run(this.pendingPath, () => {
        started = true;
        return operation();
      }, options);
    } catch (error) {
      if (!started && error instanceof LockBusyError) {
        throw new RunGuardBusyError('another window held the lock for longer than the wait');
      }
      throw error;
    }
  }

  async isPending(): Promise<boolean> {
    try {
      await fs.access(this.pendingPath);
      return true;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      return false;
    }
  }

  /** Called under the lock. Stops the automatic runs of every window. The file contains no CLI output. */
  markPending(): Promise<void> {
    return fs.writeFile(this.pendingPath, '', { flag: 'a', mode: 0o600 });
  }

  /** Called under the same lock once it is safe to allow automatic runs again. */
  clearPending(): Promise<void> {
    return this.lock.withWindowsRetry(() => fs.rm(this.pendingPath, { force: true }));
  }

  /** When recordRun() was last called by any window, or null when it was not or the time cannot be read. */
  async lastRunAtMs(): Promise<number | null> {
    try {
      return toEpochMs(Number(await fs.readFile(this.lastRunPath, 'utf8')));
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      return null;
    }
  }

  /** Called under the lock before asking for the usage. The file holds only the time. */
  async recordRun(atMs: number): Promise<void> {
    // A failed manual refresh must not truncate the time that still blocks automatic runs.
    const temporary = `${this.lastRunPath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, String(atMs), { flag: 'wx', mode: 0o600 });
      await this.lock.withWindowsRetry(() => fs.rename(temporary, this.lastRunPath));
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
