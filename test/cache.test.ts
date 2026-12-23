import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { UsageSnapshot } from '../src/model';
import { cacheDirectory, UsageCache, type CacheFs } from '../src/services/cache';
import { LockBusyError } from '../src/services/fileLock';

describe('cacheDirectory', () => {
  it('is under LOCALAPPDATA on Windows', () => {
    expect(
      cacheDirectory({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local' },
        homedir: 'C:\\Users\\user',
      }),
    ).toBe('C:\\Users\\user\\AppData\\Local\\AIUsagePanel\\v1');
  });

  it('falls back to AppData\\Local of the home directory on Windows', () => {
    for (const LOCALAPPDATA of [undefined, '', 'relative\\path']) {
      expect(cacheDirectory({ platform: 'win32', env: { LOCALAPPDATA }, homedir: 'C:\\Users\\user' })).toBe(
        'C:\\Users\\user\\AppData\\Local\\AIUsagePanel\\v1',
      );
    }
  });

  it('is under Library/Caches on macOS', () => {
    expect(cacheDirectory({ platform: 'darwin', env: { XDG_STATE_HOME: '/state' }, homedir: '/Users/user' })).toBe(
      '/Users/user/Library/Caches/AIUsagePanel/v1',
    );
  });

  it('is under XDG_STATE_HOME on Linux', () => {
    expect(cacheDirectory({ platform: 'linux', env: { XDG_STATE_HOME: '/state' }, homedir: '/home/user' })).toBe(
      '/state/ai-usage-panel/v1',
    );
  });

  it('falls back to ~/.local/state on Linux when XDG_STATE_HOME is unset, empty or relative', () => {
    for (const XDG_STATE_HOME of [undefined, '', 'state']) {
      expect(cacheDirectory({ platform: 'linux', env: { XDG_STATE_HOME }, homedir: '/home/user' })).toBe(
        '/home/user/.local/state/ai-usage-panel/v1',
      );
    }
  });
});

function snapshot(observedAtMs: number, usedPercent: number | null = 20): UsageSnapshot {
  return {
    schemaVersion: 1,
    provider: 'claude',
    windows: [{ id: 'session', kind: 'fiveHour', bucket: null, durationMinutes: 300, usedPercent, resetsAtMs: 1797230155000 }],
    observedAtMs,
    sourceUpdatedAtMs: null,
  };
}

type Call = { op: keyof CacheFs; args: unknown[] };

/** Records file operations and injects errors into the cache file replacement. */
function recordingFs(renameErrors: Array<string | undefined> = []): { fs: CacheFs; calls: Call[] } {
  const calls: Call[] = [];
  const fs: CacheFs = {
    ...fsPromises,
    mkdir: (path, options) => (calls.push({ op: 'mkdir', args: [path, options] }), fsPromises.mkdir(path, options)),
    readFile: (path, encoding) => (calls.push({ op: 'readFile', args: [path] }), fsPromises.readFile(path, encoding)),
    writeFile: (path, data, options) => (
      calls.push({ op: 'writeFile', args: [path, data, options] }), fsPromises.writeFile(path, data, options)
    ),
    rename: async (from, to) => {
      if (!to.endsWith('.json')) return fsPromises.rename(from, to);
      calls.push({ op: 'rename', args: [from, to] });
      const code = renameErrors.shift();
      if (code !== undefined) throw Object.assign(new Error(code), { code });
      await fsPromises.rename(from, to);
    },
    rm: (path, options) => (calls.push({ op: 'rm', args: [path] }), fsPromises.rm(path, options)),
  };
  return { fs, calls };
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe('UsageCache', () => {
  let dir: string;
  let root: string;

  beforeEach(async () => {
    root = await fsPromises.mkdtemp(join(tmpdir(), 'ai-usage-panel-test-'));
    dir = join(root, 'ai-usage-panel', 'v1');
  });

  afterEach(async () => {
    await fsPromises.rm(root, { recursive: true, force: true });
  });

  it('reads nothing before anything is written', async () => {
    expect(await new UsageCache(dir).read('claude')).toBeNull();
  });

  it('writes a snapshot and reads it back', async () => {
    const cache = new UsageCache(dir);
    expect(await cache.write(snapshot(1000))).toBe('written');
    expect(await cache.read('claude')).toEqual(snapshot(1000));
    expect(await cache.read('codex')).toBeNull();
    expect(await fsPromises.readdir(dir)).toEqual(['claude.json']);
  });

  it('writes to a temporary file in the same directory and renames it', async () => {
    const { fs, calls } = recordingFs();
    await new UsageCache(dir, { fs }).write(snapshot(1000));

    const writes = calls.filter((call) => call.op === 'writeFile' || call.op === 'rename');
    expect(writes.map((call) => call.op)).toEqual(['writeFile', 'rename']);
    const [temporary] = writes[0].args as [string];
    const [from, to] = writes[1].args as [string, string];
    expect(to).toBe(join(dir, 'claude.json'));
    expect(from).toBe(temporary);
    expect(temporary).not.toBe(to);
    expect(dirname(temporary)).toBe(dir);
    expect(writes[0].args[2]).toMatchObject({ flag: 'wx', mode: 0o600 });
  });

  it('does not overwrite a newer observation with an older one', async () => {
    const cache = new UsageCache(dir);
    await cache.write(snapshot(2000, 30));
    expect(await cache.write(snapshot(1000, 10))).toBe('skipped');
    expect(await cache.read('claude')).toEqual(snapshot(2000, 30));
  });

  it('overwrites a saved observation from the future (a clock that was ahead)', async () => {
    let now = 10_000_000;
    const cache = new UsageCache(dir, { now: () => now });
    await cache.write(snapshot(now + 60_000, 30));
    expect(await cache.write(snapshot(now, 10))).toBe('skipped');
    await cache.write(snapshot(now + 24 * 3_600_000, 30));
    now += 5 * 60_000;
    expect(await cache.write(snapshot(now, 10))).toBe('written');
    expect(await cache.read('claude')).toEqual(snapshot(now, 10));
  });

  it('overwrites an older observation with a newer one', async () => {
    const cache = new UsageCache(dir);
    await cache.write(snapshot(1000, 10));
    expect(await cache.write(snapshot(2000, 30))).toBe('written');
    expect(await cache.read('claude')).toEqual(snapshot(2000, 30));
  });

  it('does not let an older observation win when writes overlap', async () => {
    const cache = new UsageCache(dir);
    const results = await Promise.all([cache.write(snapshot(2000, 30)), cache.write(snapshot(1000, 10))]);
    expect(results).toEqual(['written', 'skipped']);
    expect(await cache.read('claude')).toEqual(snapshot(2000, 30));
  });

  it('compares observation times under a lock shared by separate cache instances', async () => {
    const target = join(dir, 'claude.json');
    const beforeReplace = gate();
    const allowReplace = gate();
    const waitingForLock = gate();
    const recentCache = new UsageCache(dir, {
      fs: {
        ...fsPromises,
        rename: async (from, to) => {
          if (to === target) {
            beforeReplace.open();
            await allowReplace.wait;
          }
          await fsPromises.rename(from, to);
        },
      },
    });
    const recentWrite = recentCache.write(snapshot(2000, 30));
    try {
      await Promise.race([beforeReplace.wait, recentWrite]);
      const olderCache = new UsageCache(dir, {
        sleep: async () => {
          waitingForLock.open();
          await recentWrite;
        },
      });
      const olderWrite = olderCache.write(snapshot(1000, 10));
      await Promise.race([waitingForLock.wait, olderWrite]);
      allowReplace.open();

      await expect(Promise.all([recentWrite, olderWrite])).resolves.toEqual(['written', 'skipped']);
      expect(await olderCache.read('claude')).toEqual(snapshot(2000, 30));
      expect(await fsPromises.readdir(dir)).toEqual(['claude.json']);
    } finally {
      allowReplace.open();
      await recentWrite.catch(() => undefined);
    }
  });

  it('recovers a cache lock left by a process that exited', async () => {
    const child = spawn(process.execPath, ['-e', '']);
    expect(await once(child, 'exit')).toEqual([0, null]);
    const lock = join(dir, 'claude.json.lock', `${child.pid}-${randomUUID()}`);
    await fsPromises.mkdir(lock, { recursive: true });

    const cache = new UsageCache(dir);
    expect(await cache.write(snapshot(1000))).toBe('written');
    expect(await cache.read('claude')).toEqual(snapshot(1000));
    expect(await fsPromises.readdir(dir)).toEqual(['claude.json']);
  });

  it('resumes writing after the owner of its own finished lock could not be removed', async () => {
    let failRemoval = true;
    const fs: CacheFs = {
      ...fsPromises,
      rmdir: async (path) => {
        if (failRemoval && dirname(path) === join(dir, 'claude.json.lock')) {
          throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        }
        await fsPromises.rmdir(path);
      },
    };
    const cache = new UsageCache(dir, { fs, sleep: async () => undefined });
    expect(await cache.write(snapshot(1000, 10))).toBe('written');
    expect((await fsPromises.readdir(dir)).sort()).toEqual(['claude.json', 'claude.json.lock']);

    failRemoval = false;
    expect(await cache.write(snapshot(2000, 30))).toBe('written');
    expect(await cache.read('claude')).toEqual(snapshot(2000, 30));
    expect(await fsPromises.readdir(dir)).toEqual(['claude.json']);
  });

  it('does not remove a lock of this process that is still in use', async () => {
    const lock = join(dir, 'claude.json.lock', `${process.pid}-${randomUUID()}`);
    await fsPromises.mkdir(lock, { recursive: true });
    let waits = 0;
    const cache = new UsageCache(dir, { sleep: async () => void waits++ });
    await expect(cache.write(snapshot(1000))).rejects.toBeInstanceOf(LockBusyError);
    expect(waits).toBeGreaterThan(0);
    expect(await fsPromises.readdir(join(dir, 'claude.json.lock'))).toHaveLength(1);
  });

  it('preserves an existing observation when reading it for a write fails', async () => {
    const cache = new UsageCache(dir);
    await cache.write(snapshot(2000, 30));
    const unreadable = new UsageCache(dir, {
      fs: {
        ...fsPromises,
        readFile: async () => {
          throw Object.assign(new Error('Cache is busy'), { code: 'EBUSY' });
        },
      },
    });

    expect(await unreadable.read('claude')).toBeNull();
    await expect(unreadable.write(snapshot(1000, 10))).rejects.toMatchObject({ code: 'EBUSY' });
    expect(await cache.read('claude')).toEqual(snapshot(2000, 30));
    expect(await fsPromises.readdir(dir)).toEqual(['claude.json']);
    expect(await cache.write(snapshot(3000, 40))).toBe('written');
  });

  it('keeps only the fields of the snapshot', async () => {
    const cache = new UsageCache(dir);
    await cache.write({ ...snapshot(1000), email: 'someone', cwd: '/home/user/project' } as UsageSnapshot);
    const text = await fsPromises.readFile(join(dir, 'claude.json'), 'utf8');
    expect(JSON.parse(text)).toEqual(snapshot(1000));
  });

  it('rejects an invalid snapshot', async () => {
    await expect(new UsageCache(dir).write({ ...snapshot(Number.NaN) })).rejects.toThrow(TypeError);
  });

  it.each([
    ['invalid JSON', '{"schemaVersion":1,'],
    ['an empty file', ''],
    ['another schema version', JSON.stringify({ ...snapshot(1000), schemaVersion: 2 })],
    ['the snapshot of another provider', JSON.stringify({ ...snapshot(1000), provider: 'codex' })],
  ])('reads null from %s and can overwrite it', async (_name, text) => {
    await fsPromises.mkdir(dir, { recursive: true });
    await fsPromises.writeFile(join(dir, 'claude.json'), text);
    const cache = new UsageCache(dir);
    expect(await cache.read('claude')).toBeNull();
    expect(await cache.write(snapshot(1))).toBe('written');
    expect(await cache.read('claude')).toEqual(snapshot(1));
  });

  it('retries a failed rename on Windows', async () => {
    const { fs, calls } = recordingFs(['EPERM', 'EBUSY', 'EACCES']);
    const delays: number[] = [];
    const cache = new UsageCache(dir, { platform: 'win32', fs, sleep: async (ms) => void delays.push(ms) });
    expect(await cache.write(snapshot(1000))).toBe('written');
    expect(calls.filter((call) => call.op === 'rename')).toHaveLength(4);
    expect(delays).toEqual([50, 100, 200]);
    expect(await cache.read('claude')).toEqual(snapshot(1000));
  });

  it('gives up on Windows after a few retries and removes the temporary file', async () => {
    const { fs, calls } = recordingFs(Array(10).fill('EPERM'));
    const cache = new UsageCache(dir, { platform: 'win32', fs, sleep: async () => undefined });
    await expect(cache.write(snapshot(1000))).rejects.toMatchObject({ code: 'EPERM' });
    expect(calls.filter((call) => call.op === 'rename')).toHaveLength(5);
    expect(await fsPromises.readdir(dir)).toEqual([]);
  });

  it('does not retry on other platforms or for other errors', async () => {
    for (const [platform, code] of [
      ['linux', 'EPERM'],
      ['win32', 'ENOSPC'],
    ] as const) {
      const { fs, calls } = recordingFs([code]);
      const cache = new UsageCache(dir, { platform, fs, sleep: async () => undefined });
      await expect(cache.write(snapshot(1000))).rejects.toMatchObject({ code });
      expect(calls.filter((call) => call.op === 'rename')).toHaveLength(1);
      expect(await fsPromises.readdir(dir)).toEqual([]);
    }
  });
});
