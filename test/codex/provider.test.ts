import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderState, UsageSnapshot } from '../../src/model';
import type { ExecutableResult } from '../../src/providers/executable';
import { CodexProvider, type SpawnAppServer } from '../../src/providers/codex/provider';

const FAKE_APP_SERVER = join(import.meta.dirname, 'fake-app-server.mjs');
const CODEX_PATH = '/opt/codex/bin/codex';
const FOUND: ExecutableResult = { kind: 'found', path: CODEX_PATH, source: 'path', ignoredSetting: false };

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
  provider: CodexProvider;
  children: ChildProcessWithoutNullStreams[];
  spawns: Array<{ command: string; args: string[]; cwd: unknown; shell: unknown }>;
  writes: UsageSnapshot[];
  logs: string[];
  states: ProviderState[];
  setMode(mode: string): void;
};

let workDirectory: string;
let harness: Harness | undefined;

beforeEach(() => {
  // .native also expands Windows short names (such as RUNNER~1), as the realpath of fs/promises does.
  workDirectory = realpathSync.native(mkdtempSync(join(tmpdir(), 'ai-usage-panel-provider-test-')));
});

afterEach(async () => {
  await harness?.provider.dispose();
  for (const child of harness?.children ?? []) if (isAlive(child.pid)) child.kill('SIGKILL');
  harness = undefined;
  rmSync(workDirectory, { recursive: true, force: true });
});

function createHarness(
  options: {
    mode?: string;
    executable?: ExecutableResult;
    findExecutable?: () => Promise<ExecutableResult>;
    spawn?: SpawnAppServer;
    cached?: UsageSnapshot;
    globalStorage?: string;
    workspaceFolders?: string[];
    isAutomatic?: () => boolean;
  } = {},
): Harness {
  let mode = options.mode ?? 'ok';
  const children: ChildProcessWithoutNullStreams[] = [];
  const spawns: Harness['spawns'] = [];
  const writes: UsageSnapshot[] = [];
  const logs: string[] = [];
  const states: ProviderState[] = [];
  const fakeSpawn: SpawnAppServer = (command, args, spawnOptions) => {
    spawns.push({ command, args, cwd: spawnOptions.cwd, shell: spawnOptions.shell });
    const child = spawn(process.execPath, [FAKE_APP_SERVER, ...args], {
      ...spawnOptions,
      env: { ...process.env, FAKE_CODEX_MODE: mode },
    });
    children.push(child);
    return child;
  };
  const provider = new CodexProvider({
    clientVersion: '0.0.0-test',
    globalStorage: options.globalStorage ?? workDirectory,
    workspaceFolders: () => options.workspaceFolders ?? [],
    findExecutable: options.findExecutable ?? (async () => options.executable ?? FOUND),
    cache: {
      read: async () => options.cached ?? null,
      write: async (snapshot) => {
        writes.push(snapshot);
        return 'written';
      },
    },
    log: {
      trace: (message) => logs.push(message),
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
    },
    isAutomatic: options.isAutomatic,
    spawn: options.spawn ?? fakeSpawn,
    requestTimeoutMs: 1000,
    killTimeoutMs: 200,
  });
  provider.onDidChangeState((state) => states.push(state));
  harness = { provider, children, spawns, writes, logs, states, setMode: (next) => (mode = next) };
  return harness;
}

/** Waits until the condition holds (the fake process runs on its own). */
async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function expectNoSecrets(h: Harness): void {
  const text = JSON.stringify([h.logs, h.writes, h.states]);
  expect(text).not.toMatch(/<email>|<account-id>|<user-id>|<installation-id>|<server-name>|secret-stderr|\/home\/user/);
}

describe('CodexProvider', () => {
  it('reads the 5-hour and weekly limits, saves them and reuses the process', async () => {
    const h = createHarness();
    const state = await h.provider.refresh();
    expect(state.status).toBe('ok');
    expect(state.snapshot?.windows.map(({ id, kind, usedPercent, resetsAtMs }) => ({ id, kind, usedPercent, resetsAtMs })))
      .toEqual([
        { id: 'codex:primary', kind: 'fiveHour', usedPercent: 2, resetsAtMs: 1797230155000 },
        { id: 'codex:secondary', kind: 'weekly', usedPercent: 2, resetsAtMs: 1797756008000 },
      ]);
    expect(h.writes).toEqual([state.snapshot]);
    // Started outside the workspace, directly (without a shell).
    expect(h.spawns).toEqual([{ command: CODEX_PATH, args: ['app-server'], cwd: workDirectory, shell: false }]);

    expect((await h.provider.refresh()).status).toBe('ok');
    expect(h.children).toHaveLength(1);
    expect(isAlive(h.children[0].pid)).toBe(true);

    expect(h.logs.some((line) => /wrote 2 lines to stderr \(1 errors, 1 warnings\)/.test(line))).toBe(true);
    // The version and redacted path of the CLI, once for the process.
    expect(h.logs.filter((line) => /starting app-server|app-server started/.test(line))).toEqual([
      'Codex: starting app-server (<redacted>/codex, from PATH)',
      'Codex: app-server started (Codex CLI 0.172.0)',
    ]);
    expect(h.logs.join('\n')).not.toMatch(/Ubuntu|codexHome|<codex-home>/);
    expectNoSecrets(h);
  });

  it('leaves no process after a read when it is not to be kept, and starts a new one for the next read', async () => {
    const h = createHarness({ isAutomatic: () => false });
    for (let reads = 1; reads <= 2; reads++) {
      expect((await h.provider.refresh()).status).toBe('ok');
      expect(h.children).toHaveLength(reads);
      expect(isAlive(h.children[reads - 1].pid)).toBe(false);
    }
    expect(h.provider.currentState.status).toBe('ok');
    expect(h.logs.filter((line) => /failed|exited/.test(line))).toEqual([]);
  });

  it('drops an automatic launch if the mode changes during executable lookup', async () => {
    let automatic = true;
    const h = createHarness({
      isAutomatic: () => automatic,
      findExecutable: async () => {
        automatic = false;
        return FOUND;
      },
    });
    expect(await h.provider.refreshOutcome('auto')).toBe('interrupted');
    expect(h.spawns).toEqual([]);
    expect(await h.provider.refreshOutcome('manual')).toBe('success');
    expect(h.spawns).toHaveLength(1);
  });

  it('waits for a failed manual read to kill a process that ignores SIGTERM', async () => {
    const h = createHarness({ mode: 'badJsonIgnoreSigterm', isAutomatic: () => false });
    expect(await h.provider.refreshOutcome('manual')).toBe('failure');
    expect(isAlive(h.children[0].pid)).toBe(false);
  });

  it('stops an idle process when it is no longer to be kept, but not one that is reading', async () => {
    let keep = true;
    const h = createHarness({ isAutomatic: () => keep });
    await h.provider.refresh();
    await h.provider.stopUnlessKept();
    expect(isAlive(h.children[0].pid)).toBe(true);

    const reading = h.provider.refreshOutcome();
    keep = false;
    await h.provider.stopUnlessKept();
    expect(await reading).toBe('success');
    expect(h.children).toHaveLength(1);
    await waitFor(() => !isAlive(h.children[0].pid));

    keep = true;
    await h.provider.refresh();
    expect(h.children).toHaveLength(2);
    keep = false;
    await h.provider.stopUnlessKept();
    await waitFor(() => !isAlive(h.children[1].pid));
  });

  it('redacts directory names and a custom executable name from the configured path', async () => {
    const path = join(workDirectory, 'private@example.invalid', 'private-account-id');
    const h = createHarness({ executable: { ...FOUND, path, source: 'setting' } });
    expect((await h.provider.refresh()).status).toBe('ok');
    expect(h.spawns[0]?.command).toBe(path);
    expect(h.logs.filter((line) => line.includes('starting app-server'))).toEqual([
      'Codex: starting app-server (<redacted>, from aiUsagePanel.codex.executablePath)',
    ]);
    expect(h.logs.join('\n')).not.toMatch(/private@example\.invalid|private-account-id/);
  });

  it('leaves no process after dispose', async () => {
    const h = createHarness();
    await h.provider.refresh();
    const pid = h.children[0].pid;
    await h.provider.dispose();
    expect(isAlive(pid)).toBe(false);
  });

  it('kills a process that ignores SIGTERM', async () => {
    const h = createHarness({ mode: 'ignoreSigterm' });
    await h.provider.refresh();
    const pid = h.children[0].pid;
    await h.provider.dispose();
    await waitFor(() => !isAlive(pid));
  });

  it('waits for an already-stopping process on dispose after an RPC failure', async () => {
    const h = createHarness({ mode: 'badJsonIgnoreSigterm' });
    expect(await h.provider.refresh()).toMatchObject({ status: 'error', error: expect.stringContaining('invalid JSON') });
    const pid = h.children[0].pid;
    // Only POSIX lets a process ignore SIGTERM: on Windows it ends the process at once.
    if (process.platform !== 'win32') expect(isAlive(pid)).toBe(true);
    await Promise.all([h.provider.dispose(), h.provider.dispose()]);
    expect(isAlive(pid)).toBe(false);
  });

  it.each([
    ['unauthenticated', 'unauthenticated'],
    ['apiKey', 'unsupported'],
    ['expired', 'unauthenticated'],
  ] as const)('reads the %s sign-in as %s and stops the process', async (mode, status) => {
    const h = createHarness({ mode });
    const state = await h.provider.refresh();
    expect(state).toMatchObject({ status, snapshot: null });
    await waitFor(() => !isAlive(h.children[0].pid));
    expect(h.writes).toEqual([]);

    // A new sign-in is read by a new process.
    h.setMode('ok');
    expect((await h.provider.refresh()).status).toBe('ok');
    expect(h.children).toHaveLength(2);
    expectNoSecrets(h);
  });

  it.each([
    ['notFound', { kind: 'notFound', source: 'path', ignoredSetting: false }, 'cliNotFound'],
    ['notFound', { kind: 'notFound', source: 'setting', ignoredSetting: false }, 'cliSettingNotRunnable'],
    ['unsupportedShim', { kind: 'unsupportedShim', source: 'path', ignoredSetting: false }, 'cliScriptShim'],
  ] as const)('is not configured when the executable is %s, and tells why', async (_name, executable, issue) => {
    const h = createHarness({ executable });
    expect(await h.provider.refresh()).toMatchObject({ status: 'notConfigured', snapshot: null, issue });
    expect(h.spawns).toEqual([]);
  });

  it('logs a setup warning once until a read succeeds', async () => {
    const h = createHarness({ executable: { kind: 'notFound', source: 'path', ignoredSetting: true } });
    await h.provider.refresh();
    await h.provider.refresh();
    expect(h.logs.filter((line) => line.includes('not found on PATH'))).toHaveLength(1);
    expect(h.logs.filter((line) => line.includes('is ignored'))).toHaveLength(1);
  });

  it('drops a refresh overtaken by restart and does not count it as a failure', async () => {
    let release: (result: ExecutableResult) => void = () => undefined;
    const executables: Array<Promise<ExecutableResult>> = [
      new Promise((resolve) => (release = resolve)),
      Promise.resolve({ kind: 'found', path: '/new/codex', source: 'setting', ignoredSetting: false }),
    ];
    const h = createHarness({ findExecutable: () => executables.shift() ?? Promise.resolve(FOUND) });
    const overtaken = h.provider.refreshOutcome();
    await h.provider.restart();
    release(FOUND);
    expect(await overtaken).toBe('interrupted');
    expect(h.provider.currentState.status).toBe('unknown');
    expect(h.spawns).toEqual([]);

    expect((await h.provider.refresh()).status).toBe('ok');
    expect(h.spawns.map((entry) => entry.command)).toEqual(['/new/codex']);
  });

  it('is not configured when the executable cannot be started', async () => {
    const h = createHarness({
      spawn: (_command, args, options) => spawn(join(workDirectory, 'missing-codex'), args, options),
    });
    expect(await h.provider.refresh()).toMatchObject({ status: 'notConfigured', issue: 'cliStart' });
    expect(h.logs.join('\n')).toContain('ENOENT');
    // The CLI that was tried is logged although it did not start.
    expect(h.logs).toContain('Codex: starting app-server (<redacted>/codex, from PATH)');
    expect(h.logs.some((line) => line.includes('app-server started'))).toBe(false);
    expect(h.logs.join('\n')).not.toContain(workDirectory);
  });

  it('does not take an error of a running app-server for a start failure', async () => {
    const h = createHarness();
    expect((await h.provider.refresh()).status).toBe('ok');
    h.children[0].emit('error', Object.assign(new Error('kill failed'), { code: 'EPERM' }));
    expect((await h.provider.refresh()).status).toBe('ok');
    expect(h.children).toHaveLength(1);
  });

  it('reports an OS resource error as a start failure', async () => {
    const h = createHarness({
      spawn: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const stdio: ChildProcessWithoutNullStreams['stdio'] = [stdin, stdout, stderr, null, null];
        const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
        queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: 'EAGAIN' })));
        return child;
      },
    });
    expect(await h.provider.refresh()).toMatchObject({
      status: 'error',
      issue: 'cliStart',
      error: expect.stringContaining('EAGAIN'),
    });
  });

  it.each([
    ['hang', /initialize: timeout/, 'codex-timeout'],
    ['crash', /initialize: closed/, 'codex-closed'],
    ['garbage', /initialize: protocol .*invalid JSON/, 'codex-protocol'],
  ])('fails on %s, keeps the last snapshot and recovers with a new process', async (mode, error, issue) => {
    const h = createHarness();
    const first = await h.provider.refresh();
    h.setMode(mode);
    await h.provider.restart();

    const failed = await h.provider.refresh();
    expect(failed.status).toBe('error');
    expect(failed.error).toMatch(error);
    expect(failed.issue).toBe(issue);
    expect(failed.snapshot).toEqual(first.snapshot);
    await waitFor(() => h.children.every((child) => !isAlive(child.pid)));

    h.setMode('ok');
    expect((await h.provider.refresh()).status).toBe('ok');
    expect(h.children).toHaveLength(3);
    expectNoSecrets(h);
  });

  it('starts a new process after the old one exited', async () => {
    const h = createHarness();
    await h.provider.refresh();
    h.children[0].kill('SIGKILL');
    await waitFor(() => !isAlive(h.children[0].pid));
    // The refresh that notices the exit may fail; the one after it starts a new process.
    const states = [await h.provider.refresh()];
    if (states[0].status !== 'ok') states.push(await h.provider.refresh());
    expect(states.at(-1)?.status).toBe('ok');
    expect(h.children).toHaveLength(2);
  });

  it('merges account/rateLimits/updated into the last read without clearing values', async () => {
    const h = createHarness({ mode: 'notify' });
    await h.provider.refresh();
    await waitFor(() => h.writes.length === 2);
    const updated = h.provider.currentState.snapshot?.windows;
    expect(updated?.[0]).toMatchObject({ id: 'codex:primary', kind: 'fiveHour', usedPercent: 50, resetsAtMs: 1797230155000 });
    expect(updated?.[1]).toMatchObject({ id: 'codex:secondary', kind: 'weekly', usedPercent: 2, resetsAtMs: 1797756008000 });
  });

  it('applies a notification before a later read response in the same chunk', async () => {
    const h = createHarness({ mode: 'notifyBeforeRead' });
    await h.provider.refresh();
    await h.provider.refresh();
    expect(h.writes.map(({ windows }) => windows[0]?.usedPercent)).toEqual([2, 50, 2]);
    expect(h.provider.currentState.snapshot?.windows[0]?.usedPercent).toBe(2);
  });

  it('ignores a new session notification until that session reads its limits', async () => {
    const h = createHarness();
    const signedIn = await h.provider.refresh();
    await h.provider.restart();
    h.setMode('notifyWhileSignedOut');
    expect(await h.provider.refresh()).toMatchObject({ status: 'unauthenticated', snapshot: null });
    expect(h.writes).toEqual([signedIn.snapshot]);
  });

  it('starts outside the workspace when global storage is inside it and removes its temporary directory', async () => {
    const workspace = join(workDirectory, 'workspace');
    mkdirSync(workspace);
    const h = createHarness({ globalStorage: join(workspace, 'storage'), workspaceFolders: [workspace] });
    expect((await h.provider.refresh()).status).toBe('ok');
    const cwd = h.spawns[0].cwd as string;
    expect(cwd).not.toContain(workspace);
    await h.provider.dispose();
    expect(() => realpathSync(cwd)).toThrow();
  });

  it('does not start app-server when neither working directory is outside the workspace', async () => {
    const h = createHarness({ workspaceFolders: [workDirectory, tmpdir()] });
    expect(await h.provider.refresh()).toMatchObject({ status: 'notConfigured', issue: 'noWorkDirectory' });
    expect(h.spawns).toEqual([]);
  });

  it('shows limits without windows as unknown without replacing the saved values', async () => {
    const h = createHarness({ mode: 'noWindows' });
    expect(await h.provider.refresh()).toMatchObject({ status: 'unknown', snapshot: { windows: [] } });
    expect(h.writes).toEqual([]);
  });

  it('shows the cached snapshot until the first refresh', async () => {
    const cached: UsageSnapshot = {
      schemaVersion: 1,
      provider: 'codex',
      windows: [],
      observedAtMs: 1797220000000,
      sourceUpdatedAtMs: null,
    };
    const h = createHarness({ cached });
    await h.provider.loadCached();
    expect(h.provider.currentState).toEqual({ status: 'cached', snapshot: cached, lastAttemptAtMs: null });
  });

  it('shows the values another window has read since, but none older than its own last attempt', async () => {
    const cached: UsageSnapshot = { schemaVersion: 1, provider: 'codex', windows: [], observedAtMs: 1, sourceUpdatedAtMs: null };
    const h = createHarness({ mode: 'unauthenticated', cached });
    const signedOut = await h.provider.refresh();
    expect(signedOut.status).toBe('unauthenticated');
    await h.provider.loadCached();
    expect(h.provider.currentState).toBe(signedOut);

    cached.observedAtMs = Date.now() + 1000;
    await h.provider.loadCached();
    expect(h.provider.currentState).toEqual({ status: 'cached', snapshot: cached, lastAttemptAtMs: signedOut.lastAttemptAtMs });
    const shown = h.provider.currentState;
    await h.provider.loadCached();
    expect(h.provider.currentState).toBe(shown);
    expect(h.spawns).toHaveLength(1);
  });
});
