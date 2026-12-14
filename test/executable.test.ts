import { describe, expect, it } from 'vitest';
import { findExecutable, type ExecutableLookup } from '../src/providers/executable';

function lookup(files: string[], overrides: Partial<ExecutableLookup>): ExecutableLookup {
  const existing = new Set(files);
  return {
    command: 'codex',
    platform: 'linux',
    configuredPath: undefined,
    pathEnv: undefined,
    isExecutable: async (file) => existing.has(file),
    ...overrides,
  };
}

describe('findExecutable', () => {
  it('uses an absolute path from the settings first', async () => {
    const result = await findExecutable(
      lookup(['/opt/codex/bin/codex', '/usr/bin/codex'], { configuredPath: '/opt/codex/bin/codex', pathEnv: '/usr/bin' }),
    );
    expect(result).toEqual({ kind: 'found', path: '/opt/codex/bin/codex', source: 'setting', ignoredSetting: false });
  });

  it('does not fall back to PATH when the configured file cannot be run', async () => {
    const result = await findExecutable(
      lookup(['/usr/bin/codex'], { configuredPath: '/opt/missing/codex', pathEnv: '/usr/bin' }),
    );
    expect(result).toEqual({ kind: 'notFound', source: 'setting', ignoredSetting: false });
  });

  it('keeps the spaces around a configured path, which are part of the file name', async () => {
    const result = await findExecutable(
      lookup(['/opt/codex/bin/codex ', '/opt/codex/bin/codex'], { configuredPath: '/opt/codex/bin/codex ' }),
    );
    expect(result).toEqual({ kind: 'found', path: '/opt/codex/bin/codex ', source: 'setting', ignoredSetting: false });
    const missing = await findExecutable(
      lookup(['/opt/codex/bin/codex'], { configuredPath: '/opt/codex/bin/codex ', pathEnv: '/opt/codex/bin' }),
    );
    expect(missing).toEqual({ kind: 'notFound', source: 'setting', ignoredSetting: false });
  });

  it('ignores a relative path in the settings and searches PATH', async () => {
    const result = await findExecutable(
      lookup(['/usr/bin/codex', 'bin/codex'], { configuredPath: 'bin/codex', pathEnv: '/usr/bin' }),
    );
    expect(result).toEqual({ kind: 'found', path: '/usr/bin/codex', source: 'path', ignoredSetting: true });
  });

  it.each([undefined, '', '   ', 42])('searches PATH in order when the setting is %j', async (configuredPath) => {
    const result = await findExecutable(
      lookup(['/home/user/.local/bin/codex', '/usr/bin/codex'], {
        configuredPath,
        pathEnv: '/usr/local/bin::/home/user/.local/bin:/usr/bin',
      }),
    );
    expect(result).toEqual({
      kind: 'found',
      path: '/home/user/.local/bin/codex',
      source: 'path',
      ignoredSetting: false,
    });
  });

  it('skips relative entries of PATH', async () => {
    const result = await findExecutable(lookup(['bin/codex', 'codex'], { pathEnv: 'bin:.:' }));
    expect(result).toEqual({ kind: 'notFound', source: 'path', ignoredSetting: false });
  });

  it('is not found without PATH', async () => {
    expect(await findExecutable(lookup([], {}))).toEqual({ kind: 'notFound', source: 'path', ignoredSetting: false });
  });

  describe('on Windows', () => {
    const windows = { platform: 'win32' } as const;

    it('finds codex.exe on PATH', async () => {
      const result = await findExecutable(
        lookup(['C:\\Tools\\codex.exe'], { ...windows, pathEnv: 'C:\\Windows;"C:\\Tools"' }),
      );
      expect(result).toEqual({ kind: 'found', path: 'C:\\Tools\\codex.exe', source: 'path', ignoredSetting: false });
    });

    it('prefers a codex.exe found later on PATH over an npm shim', async () => {
      const result = await findExecutable(
        lookup(['C:\\npm\\codex.cmd', 'C:\\Tools\\codex.exe'], { ...windows, pathEnv: 'C:\\npm;C:\\Tools' }),
      );
      expect(result).toMatchObject({ kind: 'found', path: 'C:\\Tools\\codex.exe' });
    });

    it('reports an npm shim that is the only Codex on PATH as unsupported', async () => {
      const result = await findExecutable(lookup(['C:\\npm\\codex.cmd'], { ...windows, pathEnv: 'C:\\npm' }));
      expect(result).toEqual({ kind: 'unsupportedShim', source: 'path', ignoredSetting: false });
    });

    it('reports a configured npm shim as unsupported', async () => {
      const result = await findExecutable(
        lookup(['C:\\npm\\codex.cmd'], { ...windows, configuredPath: 'C:\\npm\\codex.CMD' }),
      );
      expect(result).toEqual({ kind: 'unsupportedShim', source: 'setting', ignoredSetting: false });
    });

    it('uses a configured codex.exe', async () => {
      const result = await findExecutable(
        lookup(['D:\\codex\\codex.exe'], { ...windows, configuredPath: 'D:\\codex\\codex.exe' }),
      );
      expect(result).toMatchObject({ kind: 'found', path: 'D:\\codex\\codex.exe', source: 'setting' });
    });
  });

  it('looks for the command it is given', async () => {
    const files = ['/usr/bin/codex', '/home/user/.local/bin/claude'];
    const result = await findExecutable(lookup(files, { command: 'claude', pathEnv: '/usr/bin:/home/user/.local/bin' }));
    expect(result).toEqual({ kind: 'found', path: '/home/user/.local/bin/claude', source: 'path', ignoredSetting: false });
    const windows = await findExecutable(
      lookup(['C:\\npm\\claude.cmd'], { command: 'claude', platform: 'win32', pathEnv: 'C:\\npm' }),
    );
    expect(windows).toEqual({ kind: 'unsupportedShim', source: 'path', ignoredSetting: false });
  });
});
