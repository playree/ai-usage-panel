import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

/** The `%key%` placeholders in the strings of package.json, which VS Code replaces with package.nls(.ja).json. */
function placeholders(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    const match = /^%([^%]+)%$/.exec(value);
    if (match) {
      found.add(match[1]);
    }
  } else if (Array.isArray(value)) {
    value.forEach((item) => placeholders(item, found));
  } else if (value !== null && typeof value === 'object') {
    Object.values(value).forEach((item) => placeholders(item, found));
  }
  return found;
}

describe('package.json', () => {
  const keys = [...placeholders(readJson('package.json'))].sort();

  it.each(['package.nls.json', 'package.nls.ja.json'])('has every placeholder translated in %s', (file) => {
    const nls = readJson(file) as Record<string, unknown>;
    expect(keys.filter((key) => typeof nls[key] !== 'string' || nls[key] === '')).toEqual([]);
  });

  it('has the same keys in the English and Japanese strings', () => {
    const en = Object.keys(readJson('package.nls.json') as object).sort();
    const ja = Object.keys(readJson('package.nls.ja.json') as object).sort();
    expect(ja).toEqual(en);
  });

  it('has no unused strings', () => {
    const en = Object.keys(readJson('package.nls.json') as object).sort();
    expect(en.filter((key) => !keys.includes(key))).toEqual([]);
  });

  type Contributes = {
    commands: Array<{ command: string; title: string; category?: string }>;
    menus: { commandPalette: Array<{ command: string; when: string }> };
    configuration: { properties: Record<string, { type: string; default: unknown; scope?: string; minimum?: number }> };
  };
  const contributes = (readJson('package.json') as { contributes: Contributes }).contributes;

  it('has the settings with their defaults', () => {
    const properties = contributes.configuration.properties;
    expect(Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, value.default]))).toEqual({
      'aiUsagePanel.claude.enabled': true,
      'aiUsagePanel.claude.executablePath': '',
      'aiUsagePanel.codex.enabled': true,
      'aiUsagePanel.codex.executablePath': '',
      'aiUsagePanel.antigravity.enabled': false,
      'aiUsagePanel.antigravity.executablePath': '',
      'aiUsagePanel.refreshMode': 'manual',
      'aiUsagePanel.refreshIntervalSeconds': 300,
      'aiUsagePanel.staleAfterMinutes': 15,
      'aiUsagePanel.percentDisplay': 'used',
      'aiUsagePanel.statusBar.enabled': true,
    });
    expect(properties['aiUsagePanel.refreshIntervalSeconds'].minimum).toBe(60);
  });

  it('does not let a workspace set the CLI to run', () => {
    const properties = contributes.configuration.properties;
    expect(properties['aiUsagePanel.claude.executablePath'].scope).toBe('machine');
    expect(properties['aiUsagePanel.codex.executablePath'].scope).toBe('machine');
    expect(properties['aiUsagePanel.antigravity.executablePath'].scope).toBe('machine');
  });

  // With the scope "machine", a remote window shows them only in the Remote tab. extension.ts ignores workspace values.
  it.each(['aiUsagePanel.antigravity.enabled', 'aiUsagePanel.refreshMode'])(
    'shows %s in both the User and the Remote settings',
    (key) => {
      expect(contributes.configuration.properties[key].scope).toBeUndefined();
    },
  );

  it.each(['aiUsagePanel.openPanel', 'aiUsagePanel.refresh', 'aiUsagePanel.openDiagnostics'])(
    'shows the command %s in the command palette',
    (id) => {
      const command = contributes.commands.find((entry) => entry.command === id);
      expect(command).toMatchObject({ category: 'AI Usage Panel', title: expect.stringMatching(/^%.+%$/) });
      expect(contributes.menus.commandPalette.some((entry) => entry.command === id)).toBe(false);
    },
  );

  it('has an icon that is packaged', () => {
    const { icon } = readJson('package.json') as { icon?: string };
    expect(icon).toBe('images/icon.png');
    expect(existsSync(new URL(`../${icon}`, import.meta.url))).toBe(true);
    const ignore = readFileSync(new URL('../.vscodeignore', import.meta.url), 'utf8').split(/\r?\n/);
    expect(ignore).toContain(`!${icon}`);
  });
});
