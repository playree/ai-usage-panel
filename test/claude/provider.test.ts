import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderState, UsageSnapshot } from '../../src/model';
import type { ExecutableResult } from '../../src/providers/executable';
import { ClaudeProvider, USAGE_ARGS, type ClaudeChild, type SpawnClaude } from '../../src/providers/claude/provider';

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
  children: ClaudeChild[];
  spawns: Array<{ command: string; args: string[]; cwd: unknown; shell: unknown }>;
  writes: UsageSnapshot[];
  logs: string[];
  states: ProviderState[];
  halted: { value: boolean };
  setMode(mode: string): void;
};

let root: string;
let harness: Harness | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ai-usage-panel-claude-test-')));
});

afterEach(async () => {
  await harness?.provider.dispose();
  for (const child of harness?.children ?? []) if (isAlive(child.pid)) child.kill('SIGKILL');
  harness = undefined;
  rmSync(root, { recursive: true, force: true });
});

function createHarness(
  options: {
    mode?: string;
    executable?: ExecutableResult;
    findExecutable?: () => Promise<ExecutableResult>;
    spawn?: SpawnClaude;
    cached?: UsageSnapshot;
    halted?: boolean;
    globalStorage?: string;
    workspaceFolders?: string[];
    usageTimeoutMs?: number;
  } = {},
): Harness {
  let mode = options.mode ?? 'ok';
  const children: ClaudeChild[] = [];
  const spawns: Harness['spawns'] = [];
  const writes: UsageSnapshot[] = [];
  const logs: string[] = [];
  const states: ProviderState[] = [];
  const halted = { value: options.halted ?? false };
  const fakeSpawn: SpawnClaude = (command, args, spawnOptions) => {
    spawns.push({ command, args, cwd: spawnOptions.cwd, shell: spawnOptions.shell });
    const child = spawn(process.execPath, [FAKE_CLAUDE, ...args], {
      ...spawnOptions,
      env: { ...process.env, FAKE_CLAUDE_MODE: mode },
    }) as ClaudeChild;
    children.push(child);
    return child;
  };
  const provider = new ClaudeProvider({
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
    haltStore: {
      get: () => halted.value,
      set: async (value) => {
        halted.value = value;
      },
    },
    spawn: options.spawn ?? fakeSpawn,
    usageTimeoutMs: options.usageTimeoutMs ?? 5000,
    versionTimeoutMs: 5000,
    killTimeoutMs: 200,
    maxOutputBytes: 128 * 1024,
  });
  provider.onDidChangeState((state) => states.push(state));
  harness = { provider, children, spawns, writes, logs, states, halted, setMode: (next) => (mode = next) };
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
  expect(text).not.toMatch(/<session-id>|session_id|\/home\/user|secret-stderr|subscription|Current session|local-command/);
  expect(text).not.toContain(root);
}

describe('ClaudeProvider', () => {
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
    expect(readdirSync(tmpdir()).some((name) => join(tmpdir(), name) === cwd)).toBe(false);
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
      autoRefreshStopped: true,
      snapshot: ok.snapshot,
    });
    expect(h.halted.value).toBe(true);
    expect(h.provider.autoRefreshStopped).toBe(true);
    expect(h.logs.some((line) => line.includes('automatic refresh is stopped'))).toBe(true);

    // An automatic refresh does not run /usage again.
    h.setMode('ok');
    const spawned = h.spawns.length;
    expect(await h.provider.refreshOutcome('auto')).toBe('halt');
    expect(h.spawns).toHaveLength(spawned);
    expect(h.halted.value).toBe(true);

    // The user's refresh resumes it when /usage is handled locally again.
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.halted.value).toBe(false);
    expect(h.provider.currentState.autoRefreshStopped).toBeUndefined();
    expectNoSecrets(h);
  });

  it('stops the automatic refresh when /usage does not end in time', async () => {
    const h = createHarness({ mode: 'hang', usageTimeoutMs: 300 });
    expect(await h.provider.refreshOutcome()).toBe('halt');
    expect(h.provider.currentState).toMatchObject({ error: expect.stringContaining('no result') });
    expect(h.logs.some((line) => line.includes('timed out'))).toBe(true);
    await waitFor(() => !isAlive(h.children[1].pid));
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
    expect(h.writes).toEqual([]);
    expectNoSecrets(h);
  });

  it.each([
    ['noInit', 'no usage report'],
    ['isError', 'reported an error'],
    ['badLimits', 'unreadable usage report'],
  ])('fails with backoff (without stopping) for %s', async (mode, detail) => {
    const h = createHarness({ mode });
    expect(await h.provider.refreshOutcome()).toBe('failure');
    expect(h.provider.currentState).toMatchObject({ status: 'error', error: expect.stringContaining(detail) });
    expect(h.provider.currentState.autoRefreshStopped).toBeUndefined();
    expect(h.halted.value).toBe(false);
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
    const h = createHarness({ halted: true });
    expect(await h.provider.refreshOutcome('auto')).toBe('halt');
    expect(h.provider.currentState.autoRefreshStopped).toBe(true);
    expect(h.spawns).toEqual([]);
    expect(await h.provider.refreshOutcome('manual')).toBe('success');
    expect(h.halted.value).toBe(false);
  });

  it('does not undo a stop saved by another window during an automatic read', async () => {
    const h = createHarness();
    const outcome = h.provider.refreshOutcome('auto');
    h.halted.value = true;
    expect(await outcome).toBe('success');
    expect(h.halted.value).toBe(true);
  });

  it('does not run /usage with a version older than the verified one', async () => {
    const h = createHarness({ mode: 'oldVersion' });
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.provider.currentState).toMatchObject({ status: 'unsupported', snapshot: null });
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
    expect(h.logs.some((line) => line.includes('2.1.345 is older than 2.1.346'))).toBe(true);
  });

  it('does not run /usage when the version cannot be read', async () => {
    const h = createHarness({ mode: 'badVersion' });
    expect(await h.provider.refreshOutcome()).toBe('failure');
    expect(h.spawns.map(({ args }) => args)).toEqual([['--version']]);
  });

  it.each([
    ['notFound', { kind: 'notFound', source: 'path', ignoredSetting: false }, 'not found on PATH'],
    ['unsupportedShim', { kind: 'unsupportedShim', source: 'path', ignoredSetting: false }, 'claude.cmd'],
  ] as const)('is not configured when the executable is %s, and warns once', async (_name, executable, warning) => {
    const h = createHarness({ executable });
    expect(await h.provider.refreshOutcome()).toBe('success');
    expect(h.provider.currentState).toMatchObject({ status: 'notConfigured', snapshot: null });
    await h.provider.refresh();
    expect(h.spawns).toEqual([]);
    expect(h.logs.filter((line) => line.includes(warning))).toHaveLength(1);
  });

  it('is not configured when the file cannot be started', async () => {
    const h = createHarness({
      spawn: (command, args, options) => spawn(join(root, 'missing-claude'), args, options) as ClaudeChild,
    });
    expect(await h.provider.refresh()).toMatchObject({ status: 'notConfigured', snapshot: null });
  });

  it('shows the cached snapshot and a stop saved before the window reloaded', async () => {
    const cached: UsageSnapshot = { schemaVersion: 1, provider: 'claude', windows: [], observedAtMs: 1, sourceUpdatedAtMs: null };
    const h = createHarness({ cached, halted: true });
    expect(h.provider.autoRefreshStopped).toBe(true);
    await h.provider.loadCached();
    expect(h.provider.currentState).toMatchObject({ status: 'cached', snapshot: cached, autoRefreshStopped: true });
  });

  it('shares a read that is running', async () => {
    const h = createHarness();
    const [a, b] = await Promise.all([h.provider.refresh(), h.provider.refresh()]);
    expect(a).toBe(b);
    expect(h.spawns).toHaveLength(2);
  });

  it('drops a read overtaken by restart, leaves no process, and stops the automatic refresh when /usage had no result', async () => {
    const h = createHarness({ mode: 'ignoreSigterm', usageTimeoutMs: 60_000 });
    const outcome = h.provider.refreshOutcome();
    await waitFor(() => h.children.length === 2);
    await h.provider.restart();
    expect(await outcome).toBe('interrupted');
    expect(isAlive(h.children[1].pid)).toBe(false);
    expect(h.halted.value).toBe(true);
    expect(h.logs.some((line) => line.includes('stopped before it was confirmed'))).toBe(true);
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
    expect(h.halted.value).toBe(false);
  });

  it('leaves no process after dispose', async () => {
    const h = createHarness({ mode: 'hang', usageTimeoutMs: 60_000 });
    const outcome = h.provider.refreshOutcome();
    await waitFor(() => h.children.length === 2);
    await h.provider.dispose();
    expect(isAlive(h.children[1].pid)).toBe(false);
    expect(await outcome).toBe('interrupted');
    expect(h.halted.value).toBe(true);
    expect(await h.provider.refreshOutcome()).toBe('interrupted');
  });
});
