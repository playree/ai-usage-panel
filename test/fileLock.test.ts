import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorCode } from '../src/errors';
import { FileLock, LockBusyError, LockWaitCancelledError, type LockFs } from '../src/services/fileLock';

let dir: string;
let target: string;
let lock: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ai-usage-panel-lock-test-')));
  target = join(dir, 'state');
  lock = `${target}.lock`;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** A fresh legacy lock with this process's PID. */
const holder = (): string => `${process.pid}-${randomUUID()}`;

/** The real file system, with the error that the platform gives when a rename finds a lock in use. */
function fsOf(platform: 'linux' | 'win32'): LockFs {
  return {
    ...fs,
    rename: async (from, to) => {
      try {
        await fs.rename(from, to);
      } catch (error) {
        if (to !== lock || !['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(errorCode(error) ?? '')) throw error;
        throw Object.assign(new Error('Lock in use'), { code: platform === 'win32' ? 'EPERM' : 'ENOTEMPTY' });
      }
    },
  };
}

/**
 * Takes the lock, then holds it with a series of holders, each for holdMs, and releases it. Resolves once the lock is
 * taken, so that a waiter started afterwards finds it held; `released` resolves when it is released.
 */
async function holdInTurn(holders: number, holdMs: number): Promise<{ released: Promise<void> }> {
  let current = holder();
  await fs.mkdir(join(lock, current), { recursive: true });
  const release = async (): Promise<void> => {
    for (let i = 1; i < holders; i++) {
      await delay(holdMs);
      const next = holder();
      await fs.rename(join(lock, current), join(lock, next));
      current = next;
    }
    await delay(holdMs);
    await fs.rmdir(join(lock, current));
    try {
      await fs.rmdir(lock);
    } catch (error) {
      // The waiter can remove or replace the empty lock as soon as the owner directory is gone.
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    }
  };
  return { released: release() };
}

describe('FileLock', () => {
  it('gives up after maxWaitMs while one holder keeps the lock', async () => {
    const { released } = await holdInTurn(1, 600);
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 200 }))
      .rejects.toBeInstanceOf(LockBusyError);
    await released;
  });

  it('waits for each holder in turn with waitForEachHolder', async () => {
    const { released } = await holdInTurn(4, 150);
    expect(await new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 300, waitForEachHolder: true })).toBe('ran');
    await released;
  });

  it('does not wait longer than maxWaitMs in all without waitForEachHolder', async () => {
    const { released } = await holdInTurn(4, 150);
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 300 }))
      .rejects.toBeInstanceOf(LockBusyError);
    await released;
  });

  it('gives up after maxWaitMs for one holder with waitForEachHolder', async () => {
    const { released } = await holdInTurn(2, 600);
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 200, waitForEachHolder: true }))
      .rejects.toBeInstanceOf(LockBusyError);
    await released;
  });

  describe('a lock not updated for more than 10 minutes', () => {
    /** A holder in another process that is running (the parent of this test process), as after its PID was reused. */
    const otherHolder = (): string => `${process.ppid}-${randomUUID()}`;
    const elevenMinutesAgo = (): number => Date.now() - 11 * 60_000;

    /** A lock whose sleep moves a fake monotonic clock on by a minute, and runs onSleep. */
    function lockWithClock(
      onSleep: () => Promise<void> = async () => undefined,
      lockFs: LockFs = fs,
      platform = process.platform,
    ): FileLock {
      let clock = 0;
      const sleep = async (): Promise<void> => {
        clock += 60_000;
        await onSleep();
      };
      return new FileLock(lockFs, platform, sleep, () => clock);
    }

    it.each([['another process', otherHolder], ['this process', holder]])(
      'is taken over after 3 minutes when its PID has been reused by %s', async (_process, makeHolder) => {
        const owner = join(lock, `${makeHolder()}-${elevenMinutesAgo()}-0`);
        await fs.mkdir(owner, { recursive: true });
        expect(await lockWithClock().run(target, async () => 'ran', { maxWaitMs: 500 })).toBe('ran');
        expect(await fs.readdir(dir)).toEqual([]);
      },
    );

    it('takes over a legacy lock with this process’s reused PID', async () => {
      const owner = join(lock, holder());
      await fs.mkdir(owner, { recursive: true });
      await fs.utimes(owner, new Date(elevenMinutesAgo()), new Date(elevenMinutesAgo()));
      expect(await lockWithClock().run(target, async () => 'ran', { maxWaitMs: 500 })).toBe('ran');
      expect(await fs.readdir(dir)).toEqual([]);
    });

    it('leaves a legacy lock whose PID is still live in another process', async () => {
      const owner = join(lock, otherHolder());
      await fs.mkdir(owner, { recursive: true });
      await fs.utimes(owner, new Date(elevenMinutesAgo()), new Date(elevenMinutesAgo()));
      await expect(lockWithClock().run(target, async () => 'ran', { maxWaitMs: 500 }))
        .rejects.toBeInstanceOf(LockBusyError);
    });

    it('is not taken over before 3 minutes', async () => {
      const owner = join(lock, `${otherHolder()}-${elevenMinutesAgo()}-0`);
      await fs.mkdir(owner, { recursive: true });
      await expect(lockWithClock().run(target, async () => 'ran', { maxWaitMs: 100 }))
        .rejects.toBeInstanceOf(LockBusyError);
    });

    it('does not reset the wait budget when the same holder renews', async () => {
      const id = otherHolder();
      let owner = join(lock, `${id}-${elevenMinutesAgo()}-0`);
      await fs.mkdir(owner, { recursive: true });
      let renewals = 0;
      const heartbeat = async (): Promise<void> => {
        const next = join(lock, `${id}-${Date.now()}-${++renewals}`);
        await fs.rename(owner, next);
        owner = next;
      };
      await expect(lockWithClock(heartbeat).run(target, async () => 'ran', {
        maxWaitMs: 150, waitForEachHolder: true, cancelled: () => renewals > 3,
      }))
        .rejects.toBeInstanceOf(LockBusyError);
      expect(renewals).toBe(3);
    });

    it.each(['linux', 'win32'] as const)('keeps a heartbeat renewed during stale removal (%s)', async (platform) => {
      const id = otherHolder();
      const owner = join(lock, `${id}-${elevenMinutesAgo()}-0`);
      const renewed = `${id}-${Date.now()}-1`;
      await fs.mkdir(owner, { recursive: true });
      let renewedDuringRemoval = false;
      const lockFs = {
        ...fsOf(platform),
        rmdir: async (directory: string) => {
          if (directory === owner && !renewedDuringRemoval) {
            await fs.rename(owner, join(lock, renewed));
            renewedDuringRemoval = true;
            if (platform === 'win32') throw Object.assign(new Error('Directory busy'), { code: 'EPERM' });
          }
          await fs.rmdir(directory);
        },
      };
      const contender = lockWithClock(async () => undefined, lockFs, platform);
      await expect(contender.run(target, async () => 'ran', { maxWaitMs: 500 }))
        .rejects.toBeInstanceOf(LockBusyError);
      expect(renewedDuringRemoval).toBe(true);
      expect(await fs.readdir(lock)).toEqual([renewed]);
    });

    it('does not take over a lock that this process is still holding', async () => {
      await new FileLock(fs).run(target, async () => {
        const wallClock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
        try {
          await expect(lockWithClock().run(target, async () => 'ran', { maxWaitMs: 500 }))
            .rejects.toBeInstanceOf(LockBusyError);
        } finally {
          wallClock.mockRestore();
        }
      });
      expect(await fs.readdir(dir)).toEqual([]);
    });
  });

  it('keeps waiting for a lock updated recently by a running holder', async () => {
    await fs.mkdir(join(lock, `${process.ppid}-${randomUUID()}`), { recursive: true });
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 200 }))
      .rejects.toBeInstanceOf(LockBusyError);
  });

  it.each([
    ['linux', 'ENOTEMPTY', false], ['linux', 'ENOTEMPTY', true], ['win32', 'EPERM', false], ['win32', 'EPERM', true],
  ] as const)('reports a lock in use on %s (%s, waitForEachHolder: %s)', async (platform, code, waitForEachHolder) => {
    await fs.mkdir(join(lock, `${process.ppid}-${randomUUID()}`), { recursive: true });
    const contender = new FileLock(fsOf(platform), platform, async () => undefined);
    await expect(contender.run(target, async () => 'ran', { maxWaitMs: 200, waitForEachHolder }))
      .rejects.toMatchObject({ constructor: LockBusyError, code: 'LOCKED', cause: { code } });
  });

  it.each([false, true])(
    'keeps the error of a rename that fails on Windows without a holder (waitForEachHolder: %s)',
    async (waitForEachHolder) => {
      const denied = Object.assign(new Error('Permission denied'), { code: 'EPERM' });
      const lockFs: LockFs = { ...fs, rename: async () => Promise.reject(denied) };
      const contender = new FileLock(lockFs, 'win32', async () => undefined);
      await expect(contender.run(target, async () => 'ran', { maxWaitMs: 200, waitForEachHolder })).rejects.toBe(denied);
    },
  );

  it('keeps waiting on Windows when the lock cannot be read while its holder removes it', async () => {
    const owner = join(lock, `${process.ppid}-${randomUUID()}`);
    await fs.mkdir(owner, { recursive: true });
    let failedReads = 0;
    const lockFs: LockFs = {
      ...fsOf('win32'),
      readdir: async () => {
        failedReads++;
        throw Object.assign(new Error('Delete pending'), { code: 'EPERM' });
      },
    };
    const release = async (): Promise<void> => {
      await fs.rmdir(owner);
      await fs.rmdir(lock);
    };
    expect(await new FileLock(lockFs, 'win32', release).run(target, async () => 'ran', { maxWaitMs: 200 })).toBe('ran');
    expect(failedReads).toBe(1);
  });

  it('dates its own lock from when it was taken, not from when the wait began', async () => {
    let heartbeatAtMs = 0;
    const startedAt = Date.now();
    const { released } = await holdInTurn(1, 1500);
    await new FileLock(fs).run(
      target,
      async () => {
        const [owner] = await fs.readdir(lock);
        heartbeatAtMs = Number(owner.split('-').at(-2));
      },
      { maxWaitMs: 5000 },
    );
    await released;
    expect(heartbeatAtMs).toBeGreaterThanOrEqual(startedAt + 1400);
  });

  it('waits for a heartbeat in flight before releasing its renewed directory', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let startRenewal!: () => void;
    const renewalStarted = new Promise<void>((resolve) => {
      startRenewal = resolve;
    });
    let allowRenewal!: () => void;
    const renewalAllowed = new Promise<void>((resolve) => {
      allowRenewal = resolve;
    });
    let ownerRenames = 0;
    let renewedDirectory = '';
    const rmdir = vi.fn(fs.rmdir);
    const fileLock = new FileLock({
      ...fs,
      rename: async (from, to) => {
        if (dirname(from) === lock && ++ownerRenames === 2) {
          renewedDirectory = to;
          startRenewal();
          await renewalAllowed;
        }
        await fs.rename(from, to);
      },
      rmdir,
    });
    const running = fileLock.run(target, async () => {
      vi.advanceTimersByTime(30_000);
    });
    try {
      await Promise.race([renewalStarted, running]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(rmdir).not.toHaveBeenCalled();
    } finally {
      allowRenewal();
      try {
        await running;
      } finally {
        vi.useRealTimers();
      }
    }
    expect(rmdir).toHaveBeenCalledWith(renewedDirectory);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('stops waiting when cancelled, without taking the lock', async () => {
    const { released } = await holdInTurn(1, 400);
    let cancelled = false;
    setTimeout(() => (cancelled = true), 100);
    let ran = false;
    await expect(new FileLock(fs).run(target, async () => (ran = true), { maxWaitMs: 10_000, cancelled: () => cancelled }))
      .rejects.toBeInstanceOf(LockWaitCancelledError);
    expect(ran).toBe(false);
    await released;
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
