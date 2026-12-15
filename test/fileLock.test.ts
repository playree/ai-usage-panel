import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileLock, LockWaitCancelledError } from '../src/services/fileLock';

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
/** A holder that is alive: this process, which a lock is never taken from. */
const holder = (): string => `${process.pid}-${randomUUID()}`;

/** Holds the lock with a series of holders, each for holdMs, then releases it. */
async function holdInTurn(holders: number, holdMs: number): Promise<void> {
  let current = holder();
  await fs.mkdir(join(lock, current), { recursive: true });
  for (let i = 1; i < holders; i++) {
    await delay(holdMs);
    const next = holder();
    await fs.rename(join(lock, current), join(lock, next));
    current = next;
  }
  await delay(holdMs);
  await fs.rmdir(join(lock, current));
  await fs.rmdir(lock);
}

describe('FileLock', () => {
  it('gives up after maxWaitMs while one holder keeps the lock', async () => {
    const held = holdInTurn(1, 600);
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 200 }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^(ENOTEMPTY|EEXIST)$/) });
    await held;
  });

  it('waits for each holder in turn with waitForEachHolder', async () => {
    const held = holdInTurn(4, 150);
    expect(await new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 300, waitForEachHolder: true })).toBe('ran');
    await held;
  });

  it('does not wait longer than maxWaitMs in all without waitForEachHolder', async () => {
    const held = holdInTurn(4, 150);
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 300 })).rejects.toThrow();
    await held;
  });

  it('gives up after maxWaitMs for one holder with waitForEachHolder', async () => {
    const held = holdInTurn(2, 600);
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 200, waitForEachHolder: true }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^(ENOTEMPTY|EEXIST)$/) });
    await held;
  });

  it('takes a lock whose holder is running but took it more than 10 minutes ago (a reused PID)', async () => {
    const owner = join(lock, holder());
    await fs.mkdir(owner, { recursive: true });
    const old = new Date(Date.now() - 11 * 60 * 1000);
    await fs.utimes(owner, old, old);
    expect(await new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 200 })).toBe('ran');
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('keeps waiting for a lock taken recently by a running holder', async () => {
    await fs.mkdir(join(lock, holder()), { recursive: true });
    await expect(new FileLock(fs).run(target, async () => 'ran', { maxWaitMs: 200 }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^(ENOTEMPTY|EEXIST)$/) });
  });

  it('dates its own lock from when it was taken, not from when the wait began', async () => {
    let mtimeMs = 0;
    const startedAt = Date.now();
    const held = holdInTurn(1, 1500);
    await new FileLock(fs).run(
      target,
      async () => {
        const [owner] = await fs.readdir(lock);
        mtimeMs = (await fs.stat(join(lock, owner))).mtimeMs;
      },
      { maxWaitMs: 5000 },
    );
    await held;
    // At least 1.5 seconds after the wait began, less up to a second of a coarse file system clock.
    expect(mtimeMs).toBeGreaterThanOrEqual(startedAt + 400);
  });

  it('stops waiting when cancelled, without taking the lock', async () => {
    const held = holdInTurn(1, 400);
    let cancelled = false;
    setTimeout(() => (cancelled = true), 100);
    let ran = false;
    await expect(new FileLock(fs).run(target, async () => (ran = true), { maxWaitMs: 10_000, cancelled: () => cancelled }))
      .rejects.toBeInstanceOf(LockWaitCancelledError);
    expect(ran).toBe(false);
    await held;
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
