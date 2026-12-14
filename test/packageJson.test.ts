import { readFileSync } from 'node:fs';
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
});
