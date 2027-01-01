import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderState, UsageSnapshot } from '../../src/model';
import type { ExecutableResult } from '../../src/providers/executable';
import { ClaudeProvider, USAGE_ARGS, type ClaudeProviderOptions } from '../../src/providers/claude/provider';
import type { CliChild, SpawnCli } from '../../src/providers/process';
import { UsageRunGuard } from '../../src/providers/runGuard';
import { RefreshScheduler } from '../../src/services/scheduler';

const FAKE_CLAUDE = join(import.meta.dirname, 'fake-claude.mjs');
const CLAUDE_PATH = '/opt/claude/bin/claude';
const FOUND: ExecutableResult = { kind: 'found', path: CLAUDE_PATH, source: 'path', ignoredSetting: false };

function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Harness = {
  provider: ClaudeProvider;
  children: CliChild[];
  /** What each child wrote to stdout so far. */
  outputs: string[];
  spawns: Array<{ command: string; args: string[]; cwd: unknown; shell: unknown }>;
  writes: UsageSnapshot[];
  logs: string[];
  states: ProviderState[];
  guard: UsageRunGuard;
  setMode(mode: string): void;
};

let root: string;
const harnesses: Harness[] = [];

beforeEach(() => {
  // .native also expands Windows short names (such as RUNNER~1), as the realpath of fs/promises does.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ai-usage-panel-claude-test-')));
});

afterEach(async () => {
  await Promise.all(harnesses.map(({ provider }) => provider.dispose()));
  for (const { children } of harnesses) {
    for (const child of children) if (isAlive(child.pid)) child.kill('SIGKILL');
  }
  harnesses.length = 0;
  rmSync(root, { recursive: true, force: true });
});

function createHarness(
  options: {
    mode?: string;
    executable?: ExecutableResult;
    findExecutable?: () => Promise<ExecutableResult>;
    isAutomatic?: () => boolean;
    spawn?: SpawnCli;
    cached?: UsageSnapshot;
    overrideGuard?: Partial<ClaudeProviderOptions['runGuard']>;
    globalStorage?: string;
    workspaceFolders?: string[];
    usageTimeoutMs?: number;
    versionTimeoutMs?: number;
    lockWaitMs?: number;
    disposeGraceMs?: number;
  } = {},
): Harness {
  let mode = options.mode ?? 'ok';
  const children: CliChild[] = [];
  const outputs: string[] = [];
  const spawns: Harness['spawns'] = [];
  const writes: UsageSnapshot[] = [];
  const logs: string[] = [];
  const states: ProviderState[] = [];
  const guard = new UsageRunGuard(join(root, 'state'), 'claude');
  const fakeSpawn: SpawnCli = (command, args, spawnOptions) => {
    spawns.push({ command, args, cwd: spawnOptions.cwd, shell: spawnOptions.shell });
    const child = spawn(process.execPath, [FAKE_CLAUDE, ...args], {
      ...spawnOptions,
      env: { ...process.env, FAKE_CLAUDE_MODE: mode },
    }) as CliChild;
    const index = children.push(child) - 1;
    outputs[index] = '';
    child.stdout.on('data', (chunk: Buffer) => (outputs[index] += chunk.toString('utf8')));
    return child;
  };
  const provider = new ClaudeProvider({
    isAutomatic: options.isAutomatic,
    globalStorage: options.globalStorage ?? join(root, 'storage'),
    workspaceFolders: () => options.workspaceFolders ?? [],
    findExecutable: options.findExecutable ?? (async () => options.executable ?? FOUND),
    cache: {
      read: async () => options.cached ?? null,
      write: async (snapshot) => {
        writes.push(snapshot);
        return 'written';
      },
    },
    log: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    runGuard: {
      withLock: guard.withLock.bind(guard),
      isPending: guard.isPending.bind(guard),
      markPending: guard.markPending.bind(guard),
      clearPending: guard.clearPending.bind(guard),
      ...options.overrideGuard,
    },
    spawn: options.spawn ?? fakeSpawn,
    usageTimeoutMs: options.usageTimeoutMs ?? 5000,
    versionTimeoutMs: options.versionTimeoutMs ?? 5000,
    killTimeoutMs: 200,
    maxOutputBytes: 128 * 1024,
    lockWaitMs: options.lockWaitMs,
    disposeGraceMs: options.disposeGraceMs ?? 100,
  });
  provider.onDidChangeState((state) => states.push(state));
  const harness = { provider, children, outputs, spawns, writes, logs, states, guard, setMode: (next: string) => (mode = next) };
  harnesses.push(harness);
  return harness;
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Nothing of the raw output reaches the log, the cache or the state. */
function expectNoSecrets(h: Harness): void {
  const text = JSON.stringify([h.logs, h.writes, h.states]);
  expect(text).not.toMatch(/<session-id>|session_id|\/home\/user|secret-stderr|subscription|Current session|local-command|secret-auth@example\.com/);
  expect(text).not.toContain(root);
}

function mockChild() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: CliChild['stdio'] = [null, stdout, stderr, undefined, undefined];
  return Object.assign(new ChildProcess(), { stdin: null, stdout, stderr, stdio });
}

describe('ClaudeProvider', () => {
  it('logs the CLI version and redacted path once across repeated reads', async () => {
    const executable = { ...FOUND, path: join(root, 'private@example.invalid', 'claude') };
    const h = createHarness({ executable });
    expect((await h.provider.refresh()).status).toBe('ok');
    expect((await h.provider.refresh()).status).toBe('ok');
    const line = 'Claude: Claude Code CLI 2.1.346 at <redacted>/claude (from PATH)';
    expect(h.logs.filter((entry) => entry.includes('Claude Code CLI 2.1'))).toEqual([line]);
    await h.provider.restart();
    await h.provider.refresh();
    expect(h.logs.filter((entry) => entry === line)).toHaveLength(2);
    expect(h.logs.join('\n')).not.toContain('private@example.invalid');
    expectNoSecrets(h);
  });

  it('does not launch /usage when the provider is turned off during the version check', async () => {
    const version = mockChild();
    const start = vi.fn(() => version);
    const h = createHarness({ spawn: start });
    const run = h.provider.refreshOutcome('auto');
    await waitFor(() => start.mock.calls.length === 1);

    h.provider.cancelPendingLaunches();
    version.stdout.write('2.1.346 (Claude Code)\n');
    version.emit('close', 0, null);

    expect(await run).toBe('interrupted');
    expect(start).toHaveBeenCalledTimes(1);
    expect(await h.guard.isPending()).toBe(false);
  });

  it('clears a new pending marker when turned off before /usage can start', async () => {
    let allowLaunch: () => void = () => undefined;
    const beforeLaunch = new Promise<void>((resolve) => { allowLaunch = resolve; });
    const h = createHarness({
      overrideGuard: {
        markPending: async () => {
          await h.guard.markPending();
          await beforeLaunch;
        },
      },
    });
    const run = h.provider.refreshOutcome('auto');
    try {
      await vi.waitFor(async () => expect(await h.guard.isPending()).toBe(true));
      h.provider.cancelPendingLaunches();
    } finally {
      allowLaunch();
    }

    expect(await run).toBe('interrupted');
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
    expect(await h.guard.isPending()).toBe(false);
  });

  it('verifies an active /usage and skips the authentication subprocess when turned off', async () => {
    const version = mockChild();
    const usage = mockChild();
    const start = vi.fn((_command: string, args: string[]) => args[0] === '--version' ? version : usage);
    const h = createHarness({ spawn: start });
    const run = h.provider.refreshOutcome('auto');
    await waitFor(() => start.mock.calls.length === 1);
    version.stdout.write('2.1.346 (Claude Code)\n');
    version.emit('close', 0, null);
    await waitFor(() => start.mock.calls.length === 2);

    h.provider.cancelPendingLaunches();
    usage.stdout.write('{"type":"result","local_command":"usage","num_turns":0,"total_cost_usd":0}\n');
    usage.emit('close', 0, null);

    expect(await run).toBe('interrupted');
    expect(start.mock.calls.map(([, args]) => args)).toEqual([['--version'], [...USAGE_ARGS]]);
    expect(await h.guard.isPending()).toBe(false);
  });

  it('reads the 5-hour and weekly limits with /usage and saves them', async () => {
    const h = createHarness();
    const state = await h.provider.refresh();
    expect(state.status).toBe('ok');
    expect(state.snapshot?.windows.map(({ id, kind, usedPercent, resetsAtMs }) => ({ id, kind, usedPercent, resetsAtMs })))
      .toEqual([
        { id: 'claude:session', kind: 'fiveHour', usedPercent: 4, resetsAtMs: Date.parse('2026-12-14T09:40:00.585Z') },
        { id: 'claude:weekly_all', kind: 'weekly', usedPercent: 47, resetsAtMs: Date.parse('2026-12-15T10:00:00.585Z') },
      ]);
    expect(h.writes).toEqual([state.snapshot]);
    expect(Object.keys(h.writes[0]).sort()).toEqual(['observedAtMs', 'provider', 'schemaVersion', 'sourceUpdatedAtMs', 'windows']);
    // The version first, then /usage: directly (without a shell), outside the workspace, with --safe-mode and
    // --no-session-persistence.
    const cwd = join(root, 'storage');
    expect(h.spawns).toEqual([
      { command: CLAUDE_PATH, args: ['--version'], cwd, shell: false },
      { command: CLAUDE_PATH, args: [...USAGE_ARGS], cwd, shell: false },
    ]);
    expect(USAGE_ARGS).toEqual(['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode']);
    // Each process ends with the refresh.
    await waitFor(() => h.children.every((child) => !isAlive(child.pid)));
    expect(h.logs.some((line) => /1 lines on stderr/.test(line))).toBe(true);
    expectNoSecrets(h);
  });

  it('runs from a temporary directory when global storage is inside the workspace, and removes it', async () => {
    const workspace = join(root, 'workspace');
    const h = createHarness({ globalStorage: join(workspace, 'storage'), workspaceFolders: [workspace] });
    expect((await h.provider.refresh()).status).toBe('ok');
    const cwd = String(h.spawns[1].cwd);
    expect(cwd.startsWith(workspace)).toBe(false);
    expect(cwd).toContain('ai-usage-panel-');
    expect(existsSync(cwd)).toBe(false);
  });

  it.each([
    ['consumed', 'num_turns is not 0'],
    ['costly', 'total_cost_usd is not 0'],
    ['notLocal', 'local_command is not usage'],
    ['noResult', 'no result'],
  ])('stops the automatic refresh when the result is %s, and keeps the last snapshot', async (mode, reason) => {
    const h = createHarness();
    expect(await h.provider.refreshOutcome()).toBe('success');
    const ok = h.provider.currentState;
    h.setMode(mode);
    expect(await h.provider.refreshOutcome()).toBe('halt');
    expect(h.provider.currentState).toMatchObject({
      status: 'error',
      error: expect.stringContaining(reason),
      issue: 'claudeVerification',
      autoRefreshStopped: true,
      snapshot: ok.snapshot,
    });
    expect(await h.guard.isPending()).toBe(true);
    expect(h.logs.some((line) => line.includes('automatic refresh is stopped'))).toBe(true);

    // An automatic refresh does not run /usage again, and is not shown as reading.
    h.setMode('ok');
    const spawned = h.spawns.length;
    const onReading = vi.fn();
    expect(await h.provider.refreshOutcome('auto', onReading)).toBe('halt');
    expect(h.spawns).toHaveLength(spawned);
    expect(onReading).not.toHaveBeenCalled();
    expect(await h.guard.isPending()).toBe(true);

    // The user's refresh resumes it when /usage is handled locally again.
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(await h.guard.isPending()).toBe(false);
    expect(h.provider.currentState.autoRefreshStopped).toBeUndefined();
    expectNoSecrets(h);
  });

  it('tells when an automatic refresh reads after another window resumed the stopped refresh', async () => {
    const h = createHarness();
    h.setMode('consumed');
    expect(await h.provider.refreshOutcome()).toBe('halt');
    expect(h.provider.currentState.autoRefreshStopped).toBe(true);

    // Another window verified /usage and cleared the stop: this window still remembers it as stopped.
    await h.guard.clearPending();
    h.setMode('ok');
    const onReading = vi.fn();
    expect(await h.provider.refreshOutcome('auto', onReading)).toBe('success');
    expect(onReading).toHaveBeenCalledTimes(1);
    expect(h.provider.currentState.autoRefreshStopped).toBeUndefined();
  });

  it('stops the automatic refresh when /usage does not end in time', async () => {
    const h = createHarness({ mode: 'hang', usageTimeoutMs: 300 });
    expect(await h.provider.refreshOutcome()).toBe('halt');
    expect(h.provider.currentState).toMatchObject({ error: expect.stringContaining('no result') });
    expect(h.logs.some((line) => line.includes('timed out'))).toBe(true);
    await waitFor(() => !isAlive(h.children[1].pid));
  });

  it('keeps the automatic refresh stopped when /usage is ended by a signal after its result', async () => {
    const h = createHarness({ mode: 'hangAfterResult', usageTimeoutMs: 60_000 });
    const outcome = h.provider.refreshOutcome('auto');
    await waitFor(() => h.outputs[1]?.includes('"type":"result"') === true);
    await h.provider.dispose();
    expect(await outcome).toBe('halt');
    expect(h.provider.currentState).toMatchObject({ error: expect.stringContaining('the process did not finish') });
    expect(await h.guard.isPending()).toBe(true);
    expect(await createHarness().provider.refreshOutcome('auto')).toBe('halt');
  });

  it('kills a process that ignores SIGTERM after the timeout', async () => {
    const h = createHarness({ mode: 'ignoreSigterm', usageTimeoutMs: 300 });
    expect(await h.provider.refreshOutcome()).toBe('halt');
    await waitFor(() => !isAlive(h.children[1].pid));
  });

  it('stops a process that writes too much', async () => {
    const h = createHarness({ mode: 'flood' });
    expect(await h.provider.refreshOutcome()).toBe('halt');
    expect(h.logs.some((line) => line.includes('too much output'))).toBe(true);
  });

  it.each([
    ['unauthenticated', 'unauthenticated'],
    ['apiKey', 'unsupported'],
    ['bedrock', 'unsupported'],
  ] as const)('reads the %s output as %s', async (mode, status) => {
    const h = createHarness({ mode });
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.provider.currentState).toMatchObject({ status, snapshot: null });
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version'], [...USAGE_ARGS], ['--safe-mode', 'auth', 'status']]);
    expect(h.writes).toEqual([]);
    expectNoSecrets(h);
  });

  it.each([
    ['noInit', 'no usage report'],
    ['missingReport', 'no usage report'],
    ['badAuth', 'no usage report'],
    ['isError', 'reported an error'],
    ['badLimits', 'unreadable usage report'],
  ])('fails with backoff (without stopping) for %s', async (mode, detail) => {
    const h = createHarness({ mode });
    expect(await h.provider.refreshOutcome()).toBe('failure');
    expect(h.provider.currentState).toMatchObject({ status: 'error', error: expect.stringContaining(detail) });
    expect(h.provider.currentState.autoRefreshStopped).toBeUndefined();
    expect(await h.guard.isPending()).toBe(false);
    expect(h.writes).toEqual([]);
  });

  it('reads past lines that are not JSON, and a nonzero exit code', async () => {
    const h = createHarness({ mode: 'garbage' });
    expect((await h.provider.refresh()).status).toBe('ok');
    expect(h.logs.some((line) => line.includes('1 unreadable lines'))).toBe(true);
    h.setMode('exitCode');
    expect((await h.provider.refresh()).status).toBe('ok');
  });

  it('shows no windows as unknown without replacing the saved values', async () => {
    const h = createHarness({ mode: 'empty' });
    expect(await h.provider.refresh()).toMatchObject({ status: 'unknown', snapshot: { windows: [] } });
    expect(h.writes).toEqual([]);
  });

  it('does not run automatically while another window has stopped the automatic refresh', async () => {
    const h = createHarness();
    await h.guard.withLock(() => h.guard.markPending());
    expect(await h.provider.refreshOutcome('auto')).toBe('halt');
    expect(h.provider.currentState.autoRefreshStopped).toBe(true);
    expect(h.spawns).toEqual([]);
    expect(await h.provider.refreshOutcome('manual')).toBe('success');
    expect(await h.guard.isPending()).toBe(false);
  });

  it('waits for another window to finish and observes its stop before launching', async () => {
    const first = createHarness({ mode: 'hang' });
    const second = createHarness();
    const firstOutcome = first.provider.refreshOutcome('auto');
    await waitFor(() => first.children.length === 2);
    expect(await second.guard.isPending()).toBe(true);

    const secondOutcome = second.provider.refreshOutcome('auto');
    await first.provider.dispose();
    expect(await firstOutcome).toBe('halt');
    expect(await secondOutcome).toBe('halt');
    expect(second.spawns).toEqual([]);
  });

  it('resumes the automatic refresh of every window after a manual refresh is verified in one of them', async () => {
    const first = createHarness();
    const second = createHarness();
    await first.guard.withLock(() => first.guard.markPending());
    expect(await first.provider.refreshOutcome('auto')).toBe('halt');
    expect(await second.provider.refreshOutcome('auto')).toBe('halt');
    expect(await first.provider.refreshOutcome('manual')).toBe('success');
    // The next automatic run of the other window reads again.
    expect(await second.provider.refreshOutcome('auto')).toBe('success');
    expect(second.provider.currentState.autoRefreshStopped).toBeUndefined();
    expect(second.spawns.map(({ args }) => args)).toEqual([['--version'], [...USAGE_ARGS]]);
  });

  it('waits for a /usage of another window that takes longer than a cache write may wait', async () => {
    const first = createHarness({ mode: 'slow' });
    const second = createHarness();
    const firstOutcome = first.provider.refreshOutcome('auto');
    await waitFor(() => first.children.length === 2);
    const secondOutcome = second.provider.refreshOutcome('manual');
    expect(await firstOutcome).toBe('success');
    expect(await secondOutcome).toBe('success');
    expect(second.spawns.map(({ args }) => args)).toEqual([['--version'], [...USAGE_ARGS]]);
  }, 15_000);

  it('stops waiting for the lock of another window when it restarts or is disposed', async () => {
    const first = createHarness({ mode: 'hang' });
    const firstOutcome = first.provider.refreshOutcome('auto');
    await waitFor(() => first.children.length === 2);
    const second = createHarness();
    const third = createHarness();
    const restarted = second.provider.refreshOutcome('manual');
    const disposed = third.provider.refreshOutcome('auto');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const start = Date.now();
    await second.provider.restart();
    await third.provider.dispose();
    expect(await restarted).toBe('interrupted');
    expect(await disposed).toBe('interrupted');
    expect(Date.now() - start).toBeLessThan(1000);
    expect([...second.spawns, ...third.spawns]).toEqual([]);
    await first.provider.dispose();
    expect(await firstOutcome).toBe('halt');
  });

  it('fails without waiting forever when another window keeps the lock', async () => {
    const h = createHarness({ lockWaitMs: 300 });
    let release: () => void = () => undefined;
    const held = h.guard.withLock(() => new Promise<void>((resolve) => (release = resolve)));
    await waitFor(() => existsSync(join(root, 'state', 'claude-usage.pending.lock')));
    try {
      expect(await h.provider.refreshOutcome('auto')).toBe('failure');
      expect(h.provider.currentState.error).toBe('another window is still reading the Claude usage');
      expect(h.spawns).toEqual([]);
    } finally {
      release();
      await held;
    }
  });

  it('allows the next window to run after the previous result is verified', async () => {
    const guard = new UsageRunGuard(join(root, 'state'), 'claude');
    let enterClear = (): void => undefined;
    let releaseClear = (): void => undefined;
    const clearing = new Promise<void>((resolve) => (enterClear = resolve));
    const release = new Promise<void>((resolve) => (releaseClear = resolve));
    const first = createHarness({
      overrideGuard: {
        clearPending: async () => {
          enterClear();
          await release;
          await guard.clearPending();
        },
      },
    });
    const firstOutcome = first.provider.refreshOutcome('auto');
    await clearing;
    try {
      expect(await guard.isPending()).toBe(true);
      const second = createHarness();
      const secondOutcome = second.provider.refreshOutcome('auto');
      releaseClear();
      expect(await firstOutcome).toBe('success');
      expect(await secondOutcome).toBe('success');
      expect(second.spawns.map(({ args }) => args)).toEqual([['--version'], [...USAGE_ARGS]]);
      expect(await guard.isPending()).toBe(false);
    } finally {
      releaseClear();
    }
  });

  it('does not start /usage if it cannot record the pending run', async () => {
    const h = createHarness({
      overrideGuard: { markPending: async () => { throw new Error('write failed'); } },
    });
    expect(await h.provider.refreshOutcome('auto')).toBe('failure');
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
  });

  it('does not run /usage with a version older than the verified one', async () => {
    const h = createHarness({ mode: 'oldVersion' });
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.provider.currentState).toMatchObject({ status: 'unsupported', snapshot: null, issue: 'claudeUnsupportedVersion' });
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
    expect(h.logs.some((line) => line.includes('2.1.345 is older than 2.1.346'))).toBe(true);
  });

  it.each(['badVersion', 'nonzeroVersion', 'hangVersion'])('does not run /usage when the version probe fails (%s)', async (mode) => {
    const h = createHarness({ mode, versionTimeoutMs: 300 });
    expect(await h.provider.refreshOutcome()).toBe('failure');
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
  });

  it.each([
    ['nonzeroVersion', 'error', 'claudeVersionRead'],
    ['oldVersion', 'unsupported', 'claudeUnsupportedVersion'],
  ])('keeps a saved stop when a manual refresh fails before /usage (%s)', async (mode, status, issue) => {
    const h = createHarness({ mode });
    await h.guard.withLock(() => h.guard.markPending());
    expect(await h.provider.refreshOutcome('manual')).toBe('halt');
    expect(h.provider.currentState).toMatchObject({ status, issue, autoRefreshStopped: true });
    expect(await h.provider.refreshOutcome('auto')).toBe('halt');
    expect(await h.guard.isPending()).toBe(true);
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
  });

  it.each([
    ['notFound', { kind: 'notFound', source: 'path', ignoredSetting: false }, 'not found on PATH', 'cliNotFound'],
    ['notFound', { kind: 'notFound', source: 'setting', ignoredSetting: false }, 'cannot be run', 'cliSettingNotRunnable'],
    ['unsupportedShim', { kind: 'unsupportedShim', source: 'path', ignoredSetting: false }, 'claude.cmd', 'cliScriptShim'],
  ] as const)('is not configured when the executable is %s, and warns once', async (_name, executable, warning, issue) => {
    const h = createHarness({ executable });
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.provider.currentState).toMatchObject({ status: 'notConfigured', snapshot: null, issue });
    await h.provider.refresh();
    expect(h.spawns).toEqual([]);
    expect(h.logs.filter((line) => line.includes(warning))).toHaveLength(1);
  });

  it('is not configured when the file cannot be started', async () => {
    const h = createHarness({
      spawn: (command, args, options) => spawn(join(root, 'missing-claude'), args, options) as CliChild,
    });
    expect(await h.provider.refresh()).toMatchObject({ status: 'notConfigured', snapshot: null, issue: 'cliStart' });
  });

  it('shows the cached snapshot and observes an unverified run after the host restarts', async () => {
    const cached: UsageSnapshot = { schemaVersion: 1, provider: 'claude', windows: [], observedAtMs: 1, sourceUpdatedAtMs: null };
    const first = createHarness({ mode: 'hang' });
    const outcome = first.provider.refreshOutcome('auto');
    await waitFor(() => first.children.length === 2);
    expect(await first.guard.isPending()).toBe(true);
    await first.provider.dispose();
    expect(await outcome).toBe('halt');

    const second = createHarness({ cached });
    await second.provider.loadCached();
    expect(second.provider.currentState).toMatchObject({ status: 'cached', snapshot: cached });
    expect(second.provider.currentState.autoRefreshStopped).toBeUndefined();
    expect(await second.provider.refreshOutcome('auto')).toBe('halt');
    expect(second.spawns).toEqual([]);
    expect(second.provider.currentState).toMatchObject({ status: 'cached', snapshot: cached, autoRefreshStopped: true });
  });

  it('shares a read that is running', async () => {
    const h = createHarness();
    const [a, b] = await Promise.all([h.provider.refresh(), h.provider.refresh()]);
    expect(a).toBe(b);
    expect(h.spawns).toHaveLength(2);
  });

  it('lets a /usage started before a restart finish and be verified, then reads again', async () => {
    const h = createHarness({ mode: 'slow' });
    const scheduler = new RefreshScheduler((trigger) => h.provider.refreshOutcome(trigger), 300_000);
    try {
      const manual = scheduler.refresh('manual');
      await waitFor(() => h.children.length === 2);
      h.setMode('ok');
      await h.provider.restart();
      expect(isAlive(h.children[1].pid)).toBe(true);
      await scheduler.refreshAgain();
      await manual;
      // The first /usage was verified but its values were dropped; the manual refresh ran again.
      expect(h.spawns.map(({ args }) => args)).toEqual([['--version'], [...USAGE_ARGS], ['--version'], [...USAGE_ARGS]]);
      expect(h.writes).toHaveLength(1);
      expect(await h.guard.isPending()).toBe(false);
      expect(scheduler.isHalted).toBe(false);
      expect(h.states.some((state) => state.autoRefreshStopped === true)).toBe(false);
    } finally {
      scheduler.dispose();
    }
  }, 15_000);

  it('stops after a /usage left running by a restart times out, and does not replay the manual refresh', async () => {
    const h = createHarness({ mode: 'ignoreSigterm', usageTimeoutMs: 300 });
    const scheduler = new RefreshScheduler((trigger) => h.provider.refreshOutcome(trigger), 300_000);
    try {
      const manual = scheduler.refresh('manual');
      await waitFor(() => h.children.length === 2);
      await h.provider.restart();
      await scheduler.refreshAgain();
      await manual;
      expect(isAlive(h.children[1].pid)).toBe(false);
      expect(h.spawns.map(({ args }) => args)).toEqual([['--version'], [...USAGE_ARGS]]);
      expect(await h.guard.isPending()).toBe(true);
      expect(scheduler.isHalted).toBe(true);
    } finally {
      scheduler.dispose();
    }
  });

  it('stops a version check on restart', async () => {
    const h = createHarness({ mode: 'hangVersion', versionTimeoutMs: 60_000 });
    const outcome = h.provider.refreshOutcome('auto');
    await waitFor(() => h.children.length === 1);
    await h.provider.restart();
    expect(isAlive(h.children[0].pid)).toBe(false);
    expect(await outcome).toBe('interrupted');
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
    expect(await h.guard.isPending()).toBe(false);
  });

  it('skips /usage if automatic refresh is turned off after checking the version', async () => {
    let automatic = true;
    const h = createHarness({
      isAutomatic: () => automatic,
      overrideGuard: {
        markPending: async () => {
          await h.guard.markPending();
          automatic = false;
        },
      },
    });
    expect(await h.provider.refreshOutcome('auto')).toBe('interrupted');
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
    expect(await h.guard.isPending()).toBe(false);
    expect(await h.provider.refreshOutcome('manual')).toBe('success');
  });

  it('drops a read overtaken by restart before /usage without stopping the automatic refresh', async () => {
    let release: () => void = () => undefined;
    const executable = new Promise<void>((resolve) => (release = resolve));
    const h = createHarness({ findExecutable: () => executable.then(() => FOUND) });
    const outcome = h.provider.refreshOutcome('auto');
    const restarted = h.provider.restart();
    release();
    await restarted;
    expect(await outcome).toBe('interrupted');
    expect(h.spawns).toEqual([]);
    expect(await h.guard.isPending()).toBe(false);
  });

  it('lets a /usage that ends soon after dispose be verified', async () => {
    const h = createHarness({ mode: 'slow', disposeGraceMs: 10_000 });
    const outcome = h.provider.refreshOutcome('auto');
    await waitFor(() => h.children.length === 2);
    await h.provider.dispose();
    expect(await outcome).toBe('interrupted');
    expect(await h.guard.isPending()).toBe(false);
    expect(h.writes).toEqual([]);
  }, 15_000);

  it('leaves no process after dispose', async () => {
    const h = createHarness({ mode: 'hang', usageTimeoutMs: 60_000 });
    const outcome = h.provider.refreshOutcome();
    await waitFor(() => h.children.length === 2);
    await h.provider.dispose();
    expect(isAlive(h.children[1].pid)).toBe(false);
    expect(await outcome).toBe('halt');
    expect(await h.guard.isPending()).toBe(true);
    expect(await h.provider.refreshOutcome()).toBe('interrupted');
  });
});
