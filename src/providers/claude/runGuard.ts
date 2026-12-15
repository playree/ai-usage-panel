import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode } from '../../errors';
import { FileLock, type LockWaitOptions } from '../../services/fileLock';

/** Another window held the lock for longer than the wait. */
export class RunGuardBusyError extends Error {}

/** Serializes Claude usage runs on this machine and preserves an unverified run across extension host exits. */
export class ClaudeRunGuard {
  private readonly lock = new FileLock(fs);
  private readonly pendingPath: string;

  constructor(private readonly directory: string) {
    this.pendingPath = join(directory, 'claude-usage.pending');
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
      const code = errorCode(error);
      if (!started && (code === 'EEXIST' || code === 'ENOTEMPTY')) {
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

  /** Called under the lock before spawning /usage. The file contains no CLI output. */
  markPending(): Promise<void> {
    return fs.writeFile(this.pendingPath, '', { flag: 'a', mode: 0o600 });
  }

  /** Called under the same lock once it is safe to allow automatic runs again. */
  clearPending(): Promise<void> {
    return this.lock.withWindowsRetry(() => fs.rm(this.pendingPath, { force: true }));
  }
}
