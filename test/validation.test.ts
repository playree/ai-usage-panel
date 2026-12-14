import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { UsageSnapshot } from '../src/model';
import {
  classifyWindow,
  parseJson,
  parseUsageSnapshot,
  toDurationMinutes,
  toEpochMs,
  toEpochMsFromIso,
  toEpochMsFromSeconds,
  toPercent,
} from '../src/validation';

const fixtures = join(import.meta.dirname, 'fixtures');

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixtures, name), 'utf8'));
}

const invalidNumbers: Array<[string, unknown]> = [
  ['undefined (missing)', undefined],
  ['null', null],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
  ['a numeric string', '50'],
  ['an empty string', ''],
  ['a boolean', true],
  ['an object', { value: 50 }],
  ['an array', [50]],
];

describe('toPercent', () => {
  it.each([0, 0.4, 16, 99.6, 100])('keeps %s', (value) => {
    expect(toPercent(value)).toBe(value);
  });

  it('keeps 0% apart from unknown', () => {
    expect(toPercent(0)).toBe(0);
    expect(toPercent(undefined)).toBeNull();
  });

  it.each([...invalidNumbers, ['below 0', -0.1], ['above 100', 100.1], ['far out of range', 1e9]])(
    'is null for %s',
    (_name, value) => {
      expect(toPercent(value)).toBeNull();
    },
  );
});

describe('times', () => {
  it('reads epoch seconds as milliseconds', () => {
    expect(toEpochMsFromSeconds(1797223200)).toBe(1797223200000);
  });

  it('reads epoch milliseconds', () => {
    expect(toEpochMs(1797223200000)).toBe(1797223200000);
  });

  it('reads an ISO 8601 time with a time zone', () => {
    expect(toEpochMsFromIso('2026-12-14T09:40:00.585091+00:00')).toBe(Date.UTC(2026, 11, 14, 9, 40, 0, 585));
    expect(toEpochMsFromIso('2026-12-14T18:40:00+09:00')).toBe(Date.UTC(2026, 11, 14, 9, 40));
    expect(toEpochMsFromIso('2026-12-14T09:40:00Z')).toBe(Date.UTC(2026, 11, 14, 9, 40));
    expect(toEpochMsFromIso('2028-02-29T00:00:00Z')).toBe(Date.UTC(2028, 1, 29));
  });

  it('is null for a time beyond what a Date can hold', () => {
    expect(toEpochMs(8.64e15)).toBe(8.64e15);
    expect(toEpochMs(8.64e15 + 1)).toBeNull();
    expect(toEpochMs(1e300)).toBeNull();
    expect(toEpochMsFromSeconds(1e13)).toBeNull();
  });

  it.each([
    ['without a time zone (would be read as local time)', '2026-12-14T09:40:00'],
    ['only a date', '2026-12-14'],
    ['not a date', 'soon'],
    ['an invalid date', '2026-13-45T99:99:99Z'],
    ['February 30', '2026-02-30T00:00:00Z'],
    ['February 29 of a common year', '2026-02-29T00:00:00Z'],
    ['April 31', '2026-04-31T10:00:00+09:00'],
    ['hour 24', '2026-12-14T24:00:00Z'],
    ['an invalid offset', '2026-12-14T10:00:00+25:00'],
    ['a number', 1797223200],
  ])('is null for an ISO time %s', (_name, value) => {
    expect(toEpochMsFromIso(value)).toBeNull();
  });

  it.each([...invalidNumbers, ['0', 0], ['a negative number', -1]])('is null for %s', (_name, value) => {
    expect(toEpochMs(value)).toBeNull();
    expect(toEpochMsFromSeconds(value)).toBeNull();
    expect(toDurationMinutes(value)).toBeNull();
  });
});

describe('classifyWindow', () => {
  it('classifies a 300-minute window as the 5-hour window', () => {
    expect(classifyWindow(300)).toBe('fiveHour');
  });

  it('classifies a 10080-minute window as the weekly window', () => {
    expect(classifyWindow(10080)).toBe('weekly');
  });

  it.each([null, 60, 299, 301, 1440, 43200])('classifies %s as other', (minutes) => {
    expect(classifyWindow(minutes)).toBe('other');
  });

  it('classifies the Codex windows of the fixture by their length, not by primary / secondary', () => {
    const response = readFixture('codex/rate-limits-read.chatgpt.json') as {
      result: { rateLimits: Record<'primary' | 'secondary', { windowDurationMins: unknown; resetsAt: unknown }> };
    };
    const { primary, secondary } = response.result.rateLimits;
    expect(classifyWindow(toDurationMinutes(primary.windowDurationMins))).toBe('fiveHour');
    expect(classifyWindow(toDurationMinutes(secondary.windowDurationMins))).toBe('weekly');
    // Swapped, the kinds follow the lengths.
    expect(classifyWindow(toDurationMinutes(secondary.windowDurationMins))).not.toBe('fiveHour');
    expect(toEpochMsFromSeconds(primary.resetsAt)).toBe(1797230155000);
  });

  it('reads the Claude Code status line of the fixture', () => {
    const input = readFixture('claude/statusline.with-rate-limits.json') as {
      rate_limits: Record<'five_hour' | 'seven_day', { used_percentage: unknown; resets_at: unknown }>;
    };
    expect(toPercent(input.rate_limits.five_hour.used_percentage)).toBe(16);
    expect(toEpochMsFromSeconds(input.rate_limits.seven_day.resets_at)).toBe(1797328800000);
  });
});

describe('parseJson', () => {
  it('parses JSON', () => {
    expect(parseJson('{"a":1}')).toEqual({ a: 1 });
  });

  it.each(['', '{', 'not json', '{"a":1,}'])('is undefined for %j', (text) => {
    expect(parseJson(text)).toBeUndefined();
  });
});

describe('parseUsageSnapshot', () => {
  const snapshot: UsageSnapshot = {
    schemaVersion: 1,
    provider: 'codex',
    windows: [
      { id: 'codex:primary', kind: 'fiveHour', bucket: null, durationMinutes: 300, usedPercent: 0, resetsAtMs: 1797230155000 },
      { id: 'codex:secondary', kind: 'weekly', bucket: null, durationMinutes: 10080, usedPercent: null, resetsAtMs: null },
      {
        id: 'spark:primary',
        kind: 'fiveHour',
        bucket: { id: 'codex_spark', name: 'Spark' },
        durationMinutes: 300,
        usedPercent: 10,
        resetsAtMs: 1797230155000,
      },
    ],
    observedAtMs: 1797220000000,
    sourceUpdatedAtMs: null,
  };

  it('reads a valid snapshot', () => {
    expect(parseUsageSnapshot(structuredClone(snapshot))).toEqual(snapshot);
  });

  it('keeps only the known fields', () => {
    const parsed = parseUsageSnapshot({
      ...snapshot,
      email: 'someone',
      accountId: 'account',
      windows: [{ ...snapshot.windows[0], cwd: '/home/user/project' }],
    });
    expect(parsed).toEqual({ ...snapshot, windows: [snapshot.windows[0]] });
    expect(JSON.stringify(parsed)).not.toMatch(/someone|account|project/);
  });

  it('turns invalid numbers of a window into null', () => {
    const parsed = parseUsageSnapshot({
      ...snapshot,
      windows: [{ id: 'w', kind: 'other', durationMinutes: 'long', usedPercent: Number.NaN, resetsAtMs: -1 }],
    });
    expect(parsed?.windows).toEqual([
      { id: 'w', kind: 'other', bucket: null, durationMinutes: null, usedPercent: null, resetsAtMs: null },
    ]);
  });

  it('classifies cached windows by their validated duration', () => {
    const parsed = parseUsageSnapshot({
      ...snapshot,
      windows: [
        { ...snapshot.windows[0], kind: 'weekly' },
        { ...snapshot.windows[1], kind: 'fiveHour' },
        { ...snapshot.windows[1], durationMinutes: '10080' },
      ],
    });
    expect(parsed?.windows).toEqual([
      snapshot.windows[0],
      snapshot.windows[1],
      { ...snapshot.windows[1], kind: 'other', durationMinutes: null },
    ]);
  });

  it('reads a window without a bucket as one of the main limits', () => {
    const { bucket: _bucket, ...withoutBucket } = snapshot.windows[0];
    const parsed = parseUsageSnapshot({ ...snapshot, windows: [withoutBucket] });
    expect(parsed?.windows).toEqual([snapshot.windows[0]]);
  });

  it('keeps only the known fields of a bucket and drops an unreadable name', () => {
    const parsed = parseUsageSnapshot({
      ...snapshot,
      windows: [{ ...snapshot.windows[2], bucket: { id: 'codex_spark', name: 'a\nb', accountId: 'account' } }],
    });
    expect(parsed?.windows).toEqual([{ ...snapshot.windows[2], bucket: { id: 'codex_spark', name: null } }]);
  });

  it.each([
    ['a string', 'codex_spark'],
    ['an empty ID', { id: '', name: null }],
    ['an ID with a space', { id: 'a b', name: null }],
    ['a too long ID', { id: 'a'.repeat(65), name: null }],
  ])('drops a window whose bucket is %s instead of showing it as a main limit', (_name, bucket) => {
    const parsed = parseUsageSnapshot({ ...snapshot, windows: [{ ...snapshot.windows[2], bucket }] });
    expect(parsed?.windows).toEqual([]);
  });

  it('drops windows that cannot be read', () => {
    const parsed = parseUsageSnapshot({
      ...snapshot,
      windows: [null, 'w', { kind: 'weekly' }, { id: '', kind: 'weekly' }, { id: 'w', kind: 'daily' }],
    });
    expect(parsed?.windows).toEqual([]);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an array', [snapshot]],
    ['another schema version', { ...snapshot, schemaVersion: 2 }],
    ['an unknown provider', { ...snapshot, provider: 'other' }],
    ['no windows', { ...snapshot, windows: undefined }],
    ['an invalid observation time', { ...snapshot, observedAtMs: Number.NaN }],
    ['a string observation time', { ...snapshot, observedAtMs: '1797220000000' }],
  ])('is null for %s', (_name, value) => {
    expect(parseUsageSnapshot(value)).toBeNull();
  });
});
