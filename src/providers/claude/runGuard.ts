import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode, FileLock } from '../../services/fileLock';

/** Serializes Claude usage runs on this machine and preserves an unverified run across extension host exits. */
export class ClaudeRunGuard {
  private readonly lock = new FileLock(fs);
  private readonly pendingPath: string;

  constructor(private readonly directory: string) {
    this.pendingPath = join(directory, 'claude-usage.pending');
  }

  async withLock<T>(operation: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    return this.lock.run(this.pendingPath, operation);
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
