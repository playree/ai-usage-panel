import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderState, UsageSnapshot } from '../../src/model';
import {
  AntigravityProvider,
  MIN_AUTO_INTERVAL_MS,
  USAGE_ARGS,
  type AntigravityProviderOptions,
} from '../../src/providers/antigravity/provider';
import type { ExecutableResult } from '../../src/providers/executable';
import type { CliChild, SpawnCli } from '../../src/providers/process';
import { UsageRunGuard } from '../../src/providers/runGuard';
import { UsageCache } from '../../src/services/cache';
import { RefreshScheduler } from '../../src/services/scheduler';

vi.mock(import('node:fs/promises'), async (original) => {
  const fs = await original();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

const FAKE_AGY = join(import.meta.dirname, 'fake-agy.mjs');
const FOUND: ExecutableResult = { kind: 'found', path: '/opt/agy/bin/agy', source: 'path', ignoredSetting: false };
const VERSION = ['--version'];
const USAGE = [...USAGE_ARGS];
const LOGIN = ['login', '--status'];
const START = Date.UTC(2027, 0, 1, 12, 0);

type Harness = {
  provider: AntigravityProvider;
  children: CliChild[];
  /** The arguments of the processes started. */
  runs: string[][];
  spawns: Array<{ cwd: unknown; shell: unknown }>;
  logs: string[];
  states: ProviderState[];
  guard: UsageRunGuard;
  set(mode: string): void;
};

let root: string;
/** The clock and the cache, shared by the harnesses of a test as by the windows of a machine. */
let now: number;
let cached: UsageSnapshot | null;
const harnesses: Harness[] = [];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ai-usage-panel-agy-test-')));
  now = START;
  cached = null;
});

afterEach(async () => {
  await Promise.all(harnesses.map(({ provider }) => provider.dispose()));
  harnesses.length = 0;
  rmSync(root, { recursive: true, force: true });
});

function createHarness(
  options: { mode?: string; guard?: Partial<AntigravityProviderOptions['runGuard']> } & Partial<AntigravityProviderOptions> = {},
): Harness {
  const { mode: firstMode = 'ok', guard: overrideGuard, ...overrides } = options;
  let mode = firstMode;
  const children: CliChild[] = [];
  const runs: string[][] = [];
  const spawns: Harness['spawns'] = [];
  const logs: string[] = [];
  const states: ProviderState[] = [];
  const guard = new UsageRunGuard(join(root, 'state'), 'antigravity');
  const fakeSpawn: SpawnCli = (_command, args, spawnOptions) => {
    runs.push(args);
    spawns.push({ cwd: spawnOptions.cwd, shell: spawnOptions.shell });
    const child = spawn(process.execPath, [FAKE_AGY, ...args], {
      ...spawnOptions,
      env: { ...spawnOptions.env, FAKE_AGY_MODE: mode },
    }) as CliChild;
    children.push(child);
    return child;
  };
  const provider = new AntigravityProvider({
    globalStorage: join(root, 'storage'),
    workspaceFolders: () => [],
    findExecutable: async () => FOUND,
    cache: {
      read: async () => cached,
      write: async (snapshot) => {
        cached = snapshot;
      },
    },
    log: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    runGuard: {
      withLock: guard.withLock.bind(guard),
      isPending: guard.isPending.bind(guard),
      markPending: guard.markPending.bind(guard),
      clearPending: guard.clearPending.bind(guard),
      lastRunAtMs: guard.lastRunAtMs.bind(guard),
      recordRun: guard.recordRun.bind(guard),
      ...overrideGuard,
    },
    spawn: fakeSpawn,
    now: () => now,
    killTimeoutMs: 200,
    disposeGraceMs: 100,
    maxOutputBytes: 128 * 1024,
    ...overrides,
  });
  provider.onDidChangeState((state) => states.push(state));
  const harness = { provider, children, runs, spawns, logs, states, guard, set: (next: string) => (mode = next) };
  harnesses.push(harness);
  return harness;
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Nothing of the raw output reaches the log, the cache or the state. */
function expectNoSecrets(h: Harness): void {
  const text = JSON.stringify([h.logs, h.states, cached]);
  expect(text).not.toMatch(/secret|example\.com|\/home\/user|\/opt\/agy|conversation|Models within|connection refused/);
  expect(text).not.toContain(root);
}

describe('AntigravityProvider', () => {
  it('reads the limits without a shell, from a directory outside the workspace, and saves them', async () => {
    const h = createHarness();
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.runs).toEqual([VERSION, USAGE]);
    expect(h.spawns).toEqual(h.runs.map(() => ({ cwd: join(root, 'storage'), shell: false })));
    const { status, snapshot } = h.provider.currentState;
    expect(status).toBe('ok');
    expect(snapshot?.windows.map(({ id }) => id)).toEqual([
      'antigravity:gemini-5h',
      'antigravity:gemini-weekly',
      'antigravity:3p-5h',
      'antigravity:3p-weekly',
    ]);
    expect(cached).toEqual(snapshot);
    expect(h.logs).toContain('Antigravity: Antigravity CLI 1.6.7 at <redacted>/agy (from PATH)');
    expect(await h.guard.isPending()).toBe(false);
    expect(readFileSync(join(root, 'state', 'antigravity-usage.last-run'), 'utf8')).toBe(String(START));
    expectNoSecrets(h);
  });

  it('tells a sign-out from a failure to read', async () => {
    const h = createHarness({ mode: 'signedOut' });
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.runs).toEqual([VERSION, USAGE, LOGIN]);
    expect(h.provider.currentState).toMatchObject({ status: 'unauthenticated', snapshot: null });
    for (const mode of ['offline', 'noUsage']) {
      h.set(mode);
      expect(await h.provider.refreshOutcome()).toBe('failure');
      expect(h.provider.currentState).toMatchObject({ status: 'error', issue: 'antigravityReadFailed' });
      expect(h.provider.currentState.autoRefreshStopped).toBeUndefined();
    }
    expect(await h.guard.isPending()).toBe(false);
    expectNoSecrets(h);
  });

  it('replaces cached limits with a confirmed sign-out across windows until the next successful read', async () => {
    const cache = new UsageCache(join(root, 'state'), { now: () => now });
    const first = createHarness({ cache });
    const other = createHarness({ cache });
    await first.provider.refresh();
    await other.provider.loadCached();
    expect(other.provider.currentState.snapshot?.windows).toHaveLength(4);

    now += 1000;
    first.set('signedOut');
    await first.provider.refresh();
    expect(await cache.read('antigravity')).toMatchObject({ signedOut: true, windows: [] });
    expect(await other.provider.refreshOutcome('auto')).toEqual({ ageMs: 0, succeeded: true });
    expect(other.runs).toEqual([]);
    expect(other.provider.currentState).toMatchObject({ status: 'unauthenticated', snapshot: null });
    const fresh = createHarness({ cache });
    await fresh.provider.loadCached();
    expect(fresh.provider.currentState).toMatchObject({ status: 'unauthenticated', snapshot: null });

    now += 1000;
    await other.provider.refresh('manual');
    await fresh.provider.loadCached();
    expect(fresh.provider.currentState.status).toBe('cached');
    expect(fresh.provider.currentState.snapshot?.windows).toHaveLength(4);
  });

  it('does not retain limits from before a sign-out when a later refresh fails', async () => {
    const first = createHarness();
    const other = createHarness({ mode: 'offline' });
    await first.provider.refresh();
    await other.provider.loadCached();
    now += 1000;
    first.set('signedOut');
    await first.provider.refresh();
    now += 1000;
    await other.provider.refresh();
    expect(other.provider.currentState).toMatchObject({ status: 'error', snapshot: null });
  });

  it('keeps the limits another window has read since a sign-out when a later refresh fails', async () => {
    const h = createHarness({ mode: 'signedOut' });
    await h.provider.refresh();
    now += 1000;
    await createHarness().provider.refresh();
    now += 1000;
    h.set('offline');
    await h.provider.refresh();
    expect(h.provider.currentState).toMatchObject({ status: 'error', issue: 'antigravityReadFailed', snapshot: cached });
    expect(h.provider.currentState.snapshot?.windows).toHaveLength(4);
  });

  it('drops invalidated limits even if the sign-out is loaded after a more recent error', async () => {
    const first = createHarness();
    let readable = true;
    const other = createHarness({ mode: 'offline', cache: {
      read: async () => readable ? cached : null,
      write: async () => undefined,
    } });
    await first.provider.refresh();
    await other.provider.loadCached();
    now += 1000;
    first.set('signedOut');
    await first.provider.refresh();
    now += 1000;
    readable = false;
    await other.provider.refresh();
    expect(other.provider.currentState.snapshot?.windows).toHaveLength(4);
    readable = true;
    await other.provider.loadCached();
    expect(other.provider.currentState).toMatchObject({ status: 'error', snapshot: null });
  });

  it('clears a cached sign-out even when the next verified report has no limits', async () => {
    const h = createHarness({ mode: 'signedOut' });
    await h.provider.refresh();
    now += 1000;
    h.set('empty');
    await h.provider.refresh();
    const other = createHarness();
    await other.provider.loadCached();
    expect(other.provider.currentState).toMatchObject({ status: 'cached', snapshot: { windows: [] } });
  });

  it.each([
    ['failedStatus', 'antigravityReadFailed'],
    ['exitCode', 'antigravityReadFailed'],
    ['badGroups', 'antigravityInvalidReport'],
  ])('keeps the last values after a failure (%s)', async (mode, issue) => {
    const h = createHarness();
    await h.provider.refresh();
    const { snapshot } = h.provider.currentState;
    h.set(mode);
    expect(await h.provider.refreshOutcome()).toBe('failure');
    expect(h.provider.currentState).toMatchObject({ status: 'error', issue, snapshot });
    expect(await h.guard.isPending()).toBe(false);
  });

  it('replaces previous limits across windows after a verified empty report', async () => {
    const cache = new UsageCache(join(root, 'state'), { now: () => now });
    const first = createHarness({ cache });
    const other = createHarness({ cache });
    await first.provider.refresh();
    await other.provider.loadCached();
    expect(other.provider.currentState.snapshot?.windows).toHaveLength(4);

    now += 1000;
    first.set('empty');
    expect((await first.provider.refresh()).status).toBe('unknown');
    expect(await other.provider.refreshOutcome('auto')).toEqual({ ageMs: 0, succeeded: true });
    expect(other.provider.currentState.snapshot?.windows).toEqual([]);
    expect(other.runs).toEqual([]);
  });

  it('stops a run that does not end', async () => {
    const h = createHarness({ mode: 'hang', usageTimeoutMs: 500 });
    expect(await h.provider.refreshOutcome()).toBe('halt');
    expect(h.provider.currentState).toMatchObject({ issue: 'antigravityTimeout', autoRefreshStopped: true });
    expect(h.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true);
  });

  it('reads the answer of a CLI that has ended although its pipes stay open', async () => {
    const h = createHarness({ mode: 'heldPipes', drainTimeoutMs: 300 });
    const startedAt = Date.now();
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(Date.now() - startedAt).toBeLessThan(3500);
  });

  describe('the CLI', () => {
    it('does not read with an old version', async () => {
      const h = createHarness({ mode: 'oldVersion' });
      await h.provider.refresh();
      expect(h.runs).toEqual([VERSION]);
      expect(h.provider.currentState).toMatchObject({ status: 'unsupported', issue: 'antigravityUnsupportedVersion' });
    });

    it.each(['badVersion', 'hangVersion'])('does not read when the version cannot be read (%s)', async (mode) => {
      const h = createHarness({ mode, checkTimeoutMs: 500 });
      expect(await h.provider.refreshOutcome()).toBe('failure');
      expect(h.runs).toEqual([VERSION]);
      expect(h.provider.currentState.issue).toBe('antigravityVersionRead');
      expect(await h.guard.lastRunAtMs()).toBeNull();
    });

    it('tells that the CLI was not found or cannot be started', async () => {
      const missing = createHarness({ findExecutable: async () => ({ kind: 'notFound', source: 'path', ignoredSetting: false }) });
      await missing.provider.refresh();
      expect(missing.provider.currentState).toMatchObject({ status: 'notConfigured', issue: 'cliNotFound' });
      expect(missing.runs).toEqual([]);
      expect(missing.logs).toContain('Antigravity: the Antigravity CLI (agy) was not found on PATH');

      const broken = createHarness({
        spawn: () => {
          throw Object.assign(new Error('no'), { code: 'EACCES' });
        },
      });
      await broken.provider.refresh();
      expect(broken.provider.currentState).toMatchObject({ status: 'notConfigured', issue: 'cliStart' });
    });
  });

  describe('a run that may have used the limits', () => {
    it.each(['consumed', 'tokens', 'otherCommand', 'garbage', 'noOutput', 'flood'])(
      'stops the automatic refresh of every window until a manual one is verified (%s)',
      async (mode) => {
        const h = createHarness({ mode });
        expect(await h.provider.refreshOutcome('auto')).toBe('halt');
        expect(h.provider.currentState).toMatchObject({ status: 'error', issue: 'antigravityVerification', autoRefreshStopped: true });

        now += 2 * MIN_AUTO_INTERVAL_MS;
        const other = createHarness();
        expect(await other.provider.refreshOutcome('auto')).toBe('halt');
        expect(other.runs).toEqual([]);

        expect(await other.provider.refreshOutcome('manual')).toBe('success');
        expect(other.provider.currentState.autoRefreshStopped).toBeUndefined();
        now += MIN_AUTO_INTERVAL_MS;
        h.set('ok');
        expect(await h.provider.refreshOutcome('auto')).toBe('success');
        expect(h.provider.currentState.autoRefreshStopped).toBeUndefined();
        expectNoSecrets(h);
      },
    );

    it.each(['hang', 'hangUntilTerm', 'hangAfterOutput'])(
      'stops the automatic refresh of every window after a run that did not finish (%s)',
      async (mode) => {
        const h = createHarness({ mode, usageTimeoutMs: 1500 });
        expect(await h.provider.refreshOutcome('auto')).toBe('halt');
        expect(h.provider.currentState).toMatchObject({ issue: 'antigravityTimeout', autoRefreshStopped: true });
        now += MIN_AUTO_INTERVAL_MS;
        const other = createHarness();
        expect(await other.provider.refreshOutcome('auto')).toBe('halt');
        expect(other.runs).toEqual([]);
        expect(await other.provider.refreshOutcome('manual')).toBe('success');
        expect(await h.guard.isPending()).toBe(false);
      },
    );

    it('does not stop the automatic refresh when the CLI ends with an error and no output, or does not start', async () => {
      const offline = createHarness({ mode: 'offline' });
      expect(await offline.provider.refreshOutcome('auto')).toBe('failure');
      expect(await offline.guard.isPending()).toBe(false);

      const broken = createHarness({
        spawn: (_command, args, options) =>
          args[0] === 'usage'
            ? (spawn(join(root, 'missing'), args, options) as CliChild)
            : (spawn(process.execPath, [FAKE_AGY, ...args], options) as CliChild),
      });
      await broken.provider.refresh();
      expect(broken.provider.currentState).toMatchObject({ status: 'notConfigured', issue: 'cliStart' });
      expect(await broken.guard.isPending()).toBe(false);
    });

    it.each(['offline', 'hangAfterOutput'])('stays stopped when the manual refresh cannot be verified either (%s)', async (mode) => {
      const h = createHarness({ mode: 'consumed', usageTimeoutMs: 1500 });
      await h.provider.refresh();
      h.set(mode);
      expect(await h.provider.refreshOutcome('manual')).toBe('halt');
      expect(await h.guard.isPending()).toBe(true);
    });

    it('does not start usage if the shared stop cannot be saved', async () => {
      const h = createHarness({ guard: { markPending: async () => { throw new Error('write failed'); } } });
      expect(await h.provider.refreshOutcome('auto')).toBe('failure');
      expect(h.runs).toEqual([VERSION]);
      expect(await h.guard.lastRunAtMs()).toBeNull();
    });

    it('keeps the pre-existing mark across windows without a second write after consumption', async () => {
      let writes = 0;
      const guard = new UsageRunGuard(join(root, 'state'), 'antigravity');
      const h = createHarness({ mode: 'consumed', guard: { markPending: async () => {
        if (++writes > 1) throw new Error('write failed');
        await guard.markPending();
      } } });
      expect(await h.provider.refreshOutcome('auto')).toBe('halt');
      expect(writes).toBe(1);
      now += MIN_AUTO_INTERVAL_MS;
      const other = createHarness();
      expect(await other.provider.refreshOutcome('auto')).toBe('halt');
      expect(other.runs).toEqual([]);
      expect(await other.provider.refreshOutcome('manual')).toBe('success');
      expect(await guard.isPending()).toBe(false);
    });

    it('shows the values of another window once that window has resumed the refresh', async () => {
      const h = createHarness({ mode: 'consumed' });
      await h.provider.refreshOutcome('auto');
      now += 1000;
      const other = createHarness();
      await other.provider.refresh('manual');
      expect(await h.provider.refreshOutcome('auto')).toEqual({ ageMs: 0, succeeded: true });
      expect(h.provider.currentState).toEqual({ status: 'cached', snapshot: cached, lastAttemptAtMs: START });
    });
  });

  describe('the shortest interval of the automatic refresh', () => {
    it('counts the runs of every window, and shows what they read', async () => {
      const first = createHarness();
      const second = createHarness();
      expect(await first.provider.refreshOutcome('auto')).toBe('success');
      let reading = 0;
      now += MIN_AUTO_INTERVAL_MS - 1;
      expect(await second.provider.refreshOutcome('auto', () => reading++)).toEqual({ ageMs: MIN_AUTO_INTERVAL_MS - 1, succeeded: true });
      expect(second.runs).toEqual([]);
      expect(reading).toBe(0);
      expect(second.provider.currentState).toMatchObject({ status: 'cached', snapshot: cached });

      now += 1;
      expect(await second.provider.refreshOutcome('auto', () => reading++)).toBe('success');
      expect(reading).toBe(1);
      expect(await first.provider.refreshOutcome('auto')).toEqual({ ageMs: 0, succeeded: true });
      expect(first.provider.currentState.snapshot).toEqual(second.provider.currentState.snapshot);
    });

    it('runs once when two windows start at the same time', async () => {
      const windows = [createHarness(), createHarness()];
      const outcomes = await Promise.all(windows.map(({ provider }) => provider.refreshOutcome('auto')));
      expect(outcomes).toContain('success');
      expect(outcomes).toContainEqual({ ageMs: 0, succeeded: true });
      // The one that waited for the lock finds the values at once.
      for (const { provider } of windows) expect(provider.currentState.snapshot).toEqual(cached);
      expect(windows.flatMap(({ runs }) => runs)).toEqual([VERSION, USAGE]);
    });

    it('counts a run that failed', async () => {
      const h = createHarness({ mode: 'offline' });
      expect(await h.provider.refreshOutcome('auto')).toBe('failure');
      now += MIN_AUTO_INTERVAL_MS - 1;
      expect(await h.provider.refreshOutcome('auto')).toEqual({ ageMs: MIN_AUTO_INTERVAL_MS - 1, succeeded: false });
      expect(h.provider.currentState.status).toBe('error');
      expect(h.runs).toEqual([VERSION, USAGE, LOGIN]);
    });

    it('does not hold back a manual refresh, also one that joins an automatic one that came too soon', async () => {
      const h = createHarness();
      await h.provider.refresh('manual');
      await h.provider.refresh('manual');
      expect(h.runs.filter((args) => args[0] === 'usage')).toHaveLength(2);

      const scheduler = new RefreshScheduler((trigger) => h.provider.refreshOutcome(trigger), MIN_AUTO_INTERVAL_MS);
      const auto = scheduler.refresh('auto');
      await scheduler.refresh('manual');
      await auto;
      scheduler.dispose();
      expect(h.runs.filter((args) => args[0] === 'usage')).toHaveLength(3);
    });

    it('is not blocked for long by a time recorded while the clock was ahead', async () => {
      const h = createHarness();
      await h.provider.refresh('manual');
      now -= 2 * MIN_AUTO_INTERVAL_MS;
      expect(await h.provider.refreshOutcome('auto')).toBe('success');
    });

    it('keeps the previous run time when a manual refresh fails partway through writing it', async () => {
      const first = createHarness();
      await first.provider.refresh();
      now += 1000;
      const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      // The pending marker succeeds, then the timestamp write runs out of space.
      vi.mocked(writeFile).mockImplementationOnce(fs.writeFile).mockImplementationOnce(async (path, _, options) => {
        await fs.writeFile(path, '', options);
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      });
      expect(await first.provider.refreshOutcome('manual')).toBe('failure');
      expect(await first.guard.isPending()).toBe(false);
      const other = createHarness();
      expect(await other.provider.refreshOutcome('auto')).toEqual({ ageMs: 1000, succeeded: true });
      expect(other.runs).toEqual([]);
    });

    it('does not read when the time of the run cannot be saved', async () => {
      const h = createHarness({ guard: { recordRun: async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } } });
      expect(await h.provider.refreshOutcome('auto')).toBe('failure');
      expect(h.runs).toEqual([VERSION]);
      expect(await h.guard.isPending()).toBe(false);
    });
  });

  describe('while it runs', () => {
    it('goes on and shows its values when a setting changes', async () => {
      const h = createHarness({ mode: 'slow' });
      const outcome = h.provider.refreshOutcome('auto');
      await waitFor(() => h.runs.length === 2);
      expect(await h.guard.isPending()).toBe(true);
      await h.provider.restart();
      expect(await outcome).toBe('success');
      expect(h.provider.currentState.status).toBe('ok');
    });

    it('starts again when a setting changes before it asks for the usage', async () => {
      const h = createHarness({ mode: 'hangVersion' });
      const outcome = h.provider.refreshOutcome('auto');
      await waitFor(() => h.runs.length === 1);
      await h.provider.restart();
      expect(await outcome).toBe('interrupted');
      h.set('ok');
      expect(await h.provider.refreshOutcome('auto')).toBe('success');
    });

    it('starts no other process once turned off or changed to manual', async () => {
      let automatic = true;
      const h = createHarness({ isAutomatic: () => automatic });
      const off = h.provider.refreshOutcome('manual');
      await waitFor(() => h.runs.length === 1);
      h.provider.cancelPendingLaunches();
      expect(await off).toBe('interrupted');
      const manual = h.provider.refreshOutcome('auto');
      await waitFor(() => h.runs.length === 2);
      automatic = false;
      expect(await manual).toBe('interrupted');
      expect(h.runs).toEqual([VERSION, VERSION]);
    });

    it('saves what it reads in the grace of dispose, for the next window', async () => {
      const h = createHarness({ mode: 'slow', disposeGraceMs: 5000 });
      const outcome = h.provider.refreshOutcome('auto');
      await waitFor(() => h.runs.length === 2);
      await h.provider.dispose();
      expect(await outcome).toBe('interrupted');
      const next = createHarness();
      expect(await next.provider.refreshOutcome('auto')).toEqual({ ageMs: 0, succeeded: true });
      expect(next.provider.currentState.snapshot?.windows).toHaveLength(4);
    });

    it.each(['hang', 'hangUntilTerm'])('is ended by dispose, and is then not read automatically (%s)', async (mode) => {
      const h = createHarness({ mode, disposeGraceMs: 1000, killTimeoutMs: 1000 });
      const outcome = h.provider.refreshOutcome('auto');
      await waitFor(() => h.runs.length === 2);
      await h.provider.dispose();
      expect(await outcome).toBe('interrupted');
      const child = h.children[1];
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(existsSync(join(root, 'state', 'antigravity-usage.pending'))).toBe(true);
      now += MIN_AUTO_INTERVAL_MS;
      const next = createHarness();
      expect(await next.provider.refreshOutcome('auto')).toBe('halt');
      expect(next.runs).toEqual([]);
      expect(await next.provider.refreshOutcome('manual')).toBe('success');
      expect(await next.guard.isPending()).toBe(false);
    });
  });
});
