import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  mergeRateLimitsUpdate,
  parseAccount,
  parseCodexVersion,
  parseRateLimits,
  toSnapshot,
  type CodexLimits,
} from '../../src/providers/codex/parse';
import { parseUsageSnapshot } from '../../src/validation';

const fixtures = join(import.meta.dirname, '..', 'fixtures', 'codex');

/** The `result` of a JSON-RPC response of the fixtures. */
function result(name: string): Record<string, unknown> {
  return (JSON.parse(readFileSync(join(fixtures, name), 'utf8')) as { result: Record<string, unknown> }).result;
}

const OBSERVED_AT = 1797220000000;
const FIVE_HOUR_RESET = 1797230155000;
const WEEKLY_RESET = 1797756008000;

function window(usedPercent: number | null, windowDurationMins: number | null, resetsAt: number | null) {
  return { usedPercent, windowDurationMins, resetsAt };
}

function rateLimitSnapshot(limitId: string | null, overrides: Record<string, unknown> = {}) {
  return {
    limitId,
    limitName: null,
    normalModelSlug: null,
    primary: window(2, 300, 1797230155),
    secondary: window(2, 10080, 1797756008),
    credits: null,
    individualLimit: null,
    spendControlReached: false,
    planType: 'plus',
    rateLimitReachedType: null,
    ...overrides,
  };
}

describe('parseAccount', () => {
  it('reads a ChatGPT sign-in', () => {
    expect(parseAccount(result('account-read.chatgpt.json'))).toBe('chatgpt');
  });

  it('reads no sign-in as unauthenticated', () => {
    expect(parseAccount(result('account-read.unauthenticated.json'))).toBe('unauthenticated');
  });

  it('reads an API key as unsupported', () => {
    expect(parseAccount(result('account-read.api-key.json'))).toBe('unsupported');
  });

  it.each([
    ['another kind of sign-in', { account: { type: 'amazonBedrock', usesCodexManagedCredentials: true } }, 'unsupported'],
    ['no account member', { requiresOpenaiAuth: true }, 'unknown'],
    ['an account without a type', { account: {} }, 'unknown'],
    ['not an object', 'chatgpt', 'unknown'],
    ['undefined', undefined, 'unknown'],
  ])('reads %s', (_name, value, expected) => {
    expect(parseAccount(value)).toBe(expected);
  });
});

describe('parseRateLimits and toSnapshot', () => {
  it('reads the 5-hour and weekly windows of the fixture, with reset times in milliseconds', () => {
    const limits = parseRateLimits(result('rate-limits-read.chatgpt.json'));
    expect(limits).not.toBeNull();
    expect(toSnapshot(limits as CodexLimits, OBSERVED_AT)).toEqual({
      schemaVersion: 1,
      provider: 'codex',
      windows: [
        {
          id: 'codex:primary',
          kind: 'fiveHour',
          bucket: null,
          durationMinutes: 300,
          usedPercent: 2,
          resetsAtMs: FIVE_HOUR_RESET,
        },
        {
          id: 'codex:secondary',
          kind: 'weekly',
          bucket: null,
          durationMinutes: 10080,
          usedPercent: 2,
          resetsAtMs: WEEKLY_RESET,
        },
      ],
      observedAtMs: OBSERVED_AT,
      sourceUpdatedAtMs: null,
    });
  });

  it('keeps no account identifier of the response', () => {
    const response = { ...result('rate-limits-read.chatgpt.json'), email: '<email>', userId: '<user-id>' };
    const snapshot = toSnapshot(parseRateLimits(response) as CodexLimits, OBSERVED_AT);
    expect(JSON.stringify(snapshot)).not.toMatch(/<email>|<account-id>|<user-id>|accountId|credits|planType/);
    // The snapshot is what the cache saves: it passes the cache's validation unchanged.
    expect(parseUsageSnapshot(snapshot)).toEqual(snapshot);
  });

  it('classifies the windows by their length, not by primary / secondary', () => {
    const limits = parseRateLimits({
      rateLimits: rateLimitSnapshot('codex', {
        primary: window(30, 10080, 1797756008),
        secondary: window(10, 300, 1797230155),
      }),
    });
    const windows = toSnapshot(limits as CodexLimits, OBSERVED_AT).windows;
    expect(windows.map(({ id, kind, usedPercent }) => ({ id, kind, usedPercent }))).toEqual([
      { id: 'codex:primary', kind: 'weekly', usedPercent: 30 },
      { id: 'codex:secondary', kind: 'fiveHour', usedPercent: 10 },
    ]);
  });

  it('keeps the other buckets apart from the main one and never adds them up', () => {
    const limits = parseRateLimits({
      rateLimits: rateLimitSnapshot('codex'),
      rateLimitsByLimitId: {
        codex_spark: rateLimitSnapshot('codex_spark', {
          limitName: 'Spark',
          primary: window(40, 300, 1797231000),
          secondary: window(50, 10080, 1797757000),
        }),
        codex: rateLimitSnapshot('codex', { primary: window(10, 300, 1797230155), secondary: null }),
      },
    });
    const windows = toSnapshot(limits as CodexLimits, OBSERVED_AT).windows;
    expect(windows).toEqual([
      {
        id: 'codex:primary',
        kind: 'fiveHour',
        bucket: null,
        durationMinutes: 300,
        usedPercent: 10,
        resetsAtMs: FIVE_HOUR_RESET,
      },
      {
        id: 'codex_spark:primary',
        kind: 'fiveHour',
        bucket: { id: 'codex_spark', name: 'Spark' },
        durationMinutes: 300,
        usedPercent: 40,
        resetsAtMs: 1797231000000,
      },
      {
        id: 'codex_spark:secondary',
        kind: 'weekly',
        bucket: { id: 'codex_spark', name: 'Spark' },
        durationMinutes: 10080,
        usedPercent: 50,
        resetsAtMs: 1797757000000,
      },
    ]);
    // One 5-hour window of the main limits, with its own value (not 10 + 40).
    expect(windows.filter((w) => w.bucket === null && w.kind === 'fiveHour').map((w) => w.usedPercent)).toEqual([10]);
  });

  it('uses rateLimitsByLimitId.codex rather than rateLimits for the main limits', () => {
    const limits = parseRateLimits({
      rateLimits: rateLimitSnapshot('codex', { primary: window(99, 300, 1797230155) }),
      rateLimitsByLimitId: { codex: rateLimitSnapshot('codex', { primary: window(5, 300, 1797230155) }) },
    });
    expect(limits?.main?.primary?.usedPercent).toBe(5);
    expect(limits?.others).toEqual([]);
  });

  it('uses rateLimits when there is no rateLimitsByLimitId', () => {
    for (const rateLimitsByLimitId of [undefined, null]) {
      const limits = parseRateLimits({ rateLimits: rateLimitSnapshot(null), rateLimitsByLimitId });
      expect(limits?.main?.id).toBe('codex');
      expect(limits?.main?.primary?.usedPercent).toBe(2);
      expect(limits?.others).toEqual([]);
    }
  });

  it('reads rateLimits for the main limits when the buckets have no codex one', () => {
    const spark = rateLimitSnapshot('codex_spark', { limitName: 'Spark', primary: window(40, 300, 1797230155) });
    const limits = parseRateLimits({
      rateLimits: rateLimitSnapshot('codex', { primary: window(7, 300, 1797230155) }),
      rateLimitsByLimitId: { codex_spark: spark },
    });
    expect(limits?.main).toMatchObject({ id: 'codex', primary: { usedPercent: 7 } });
    expect(limits?.others.map(({ id }) => id)).toEqual(['codex_spark']);

    // Also when the buckets are empty or cannot be read.
    for (const rateLimitsByLimitId of [{}, { 'not a valid id': spark }]) {
      const fallback = parseRateLimits({ rateLimits: rateLimitSnapshot('codex'), rateLimitsByLimitId });
      expect(fallback).toMatchObject({ main: { id: 'codex', primary: { usedPercent: 2 } }, others: [] });
    }
  });

  it('does not take a rateLimits that names no limit for the main limits of a multi-bucket response', () => {
    const spark = rateLimitSnapshot('codex_spark', { limitName: 'Spark', primary: window(40, 300, 1797230155) });
    const limits = parseRateLimits({ rateLimits: rateLimitSnapshot(null), rateLimitsByLimitId: { codex_spark: spark } });
    expect(limits?.main).toBeNull();
    expect(limits?.others.map(({ id }) => id)).toEqual(['codex_spark']);
  });

  it('keeps the main limit unknown when the multi-bucket response contains only another bucket', () => {
    const spark = rateLimitSnapshot('codex_spark', { limitName: 'Spark' });
    const limits = parseRateLimits({ rateLimits: spark, rateLimitsByLimitId: { codex_spark: spark } });
    expect(limits?.main).toBeNull();
    expect(limits?.others.map(({ id }) => id)).toEqual(['codex_spark']);
    expect(toSnapshot(limits as CodexLimits, OBSERVED_AT).windows.every(({ bucket }) => bucket?.id === 'codex_spark')).toBe(true);
  });

  it('keeps a missing window out and an unreadable value unknown', () => {
    const limits = parseRateLimits({
      rateLimits: rateLimitSnapshot('codex', { primary: window(null, 300, null), secondary: null }),
    });
    expect(toSnapshot(limits as CodexLimits, OBSERVED_AT).windows).toEqual([
      { id: 'codex:primary', kind: 'fiveHour', bucket: null, durationMinutes: 300, usedPercent: null, resetsAtMs: null },
    ]);
  });

  it.each([1440, 60, null])('classifies a window of %s minutes as other', (minutes) => {
    const limits = parseRateLimits({ rateLimits: rateLimitSnapshot('codex', { primary: window(5, minutes, null) }) });
    expect(toSnapshot(limits as CodexLimits, OBSERVED_AT).windows[0]).toMatchObject({
      kind: 'other',
      durationMinutes: minutes,
      usedPercent: 5,
    });
  });

  it('drops a bucket whose ID cannot be read', () => {
    const limits = parseRateLimits({
      rateLimitsByLimitId: { codex: rateLimitSnapshot('codex'), 'a b': rateLimitSnapshot('a b') },
    });
    expect(limits?.others).toEqual([]);
  });

  it.each([
    ['undefined', undefined],
    ['no limits', { rateLimits: null, rateLimitsByLimitId: null }],
    ['empty multi-bucket response whose rateLimits names no limit', { rateLimits: rateLimitSnapshot(null), rateLimitsByLimitId: {} }],
    ['not an object', []],
  ])('is null for %s', (_name, value) => {
    expect(parseRateLimits(value)).toBeNull();
  });
});

describe('mergeRateLimitsUpdate', () => {
  const previous = parseRateLimits({
    rateLimits: rateLimitSnapshot('codex'),
    rateLimitsByLimitId: {
      codex: rateLimitSnapshot('codex'),
      codex_spark: rateLimitSnapshot('codex_spark', { limitName: 'Spark' }),
    },
  }) as CodexLimits;

  it('does not clear values with null', () => {
    const merged = mergeRateLimitsUpdate(previous, {
      rateLimits: rateLimitSnapshot('codex', {
        limitName: null,
        primary: window(7, null, null),
        secondary: null,
        planType: null,
      }),
    });
    expect(merged?.main).toEqual({
      id: 'codex',
      name: null,
      primary: { usedPercent: 7, durationMinutes: 300, resetsAtMs: FIVE_HOUR_RESET },
      secondary: { usedPercent: 2, durationMinutes: 10080, resetsAtMs: WEEKLY_RESET },
    });
    expect(merged?.others).toEqual(previous.others);
  });

  it('keeps the values that are missing from the update', () => {
    const merged = mergeRateLimitsUpdate(previous, { rateLimits: { limitId: 'codex', primary: { usedPercent: 9 } } });
    expect(merged?.main?.primary).toEqual({ usedPercent: 9, durationMinutes: 300, resetsAtMs: FIVE_HOUR_RESET });
    expect(merged?.main?.secondary).toEqual(previous.main?.secondary);
  });

  it('updates the reset time when the update has one', () => {
    const merged = mergeRateLimitsUpdate(previous, {
      rateLimits: rateLimitSnapshot('codex', { primary: window(0, 300, 1797248155), secondary: null }),
    });
    expect(merged?.main?.primary).toEqual({ usedPercent: 0, durationMinutes: 300, resetsAtMs: 1797248155000 });
  });

  it('updates only the bucket of its limitId', () => {
    const merged = mergeRateLimitsUpdate(previous, {
      rateLimits: rateLimitSnapshot('codex_spark', { limitName: null, primary: window(60, null, null), secondary: null }),
    });
    expect(merged?.main).toEqual(previous.main);
    expect(merged?.others).toEqual([
      {
        id: 'codex_spark',
        name: 'Spark',
        primary: { usedPercent: 60, durationMinutes: 300, resetsAtMs: FIVE_HOUR_RESET },
        secondary: previous.others[0].secondary,
      },
    ]);
  });

  it('updates the main limits when the update has no limitId', () => {
    const merged = mergeRateLimitsUpdate(previous, { rateLimits: rateLimitSnapshot(null, { primary: window(3, null, null) }) });
    expect(merged?.main?.primary?.usedPercent).toBe(3);
    expect(merged?.others).toEqual(previous.others);
  });

  it('adds a bucket it has not seen as a separate bucket', () => {
    const merged = mergeRateLimitsUpdate(previous, {
      rateLimits: rateLimitSnapshot('codex_other', { secondary: null }),
    });
    expect(merged?.main).toEqual(previous.main);
    expect(merged?.others.map((limit) => limit.id)).toEqual(['codex_spark', 'codex_other']);
  });

  it('does nothing before the first read', () => {
    expect(mergeRateLimitsUpdate(null, { rateLimits: rateLimitSnapshot('codex') })).toBeNull();
  });

  it.each([
    ['undefined', undefined],
    ['no rateLimits', {}],
    ['an unreadable limitId', { rateLimits: rateLimitSnapshot('a b') }],
  ])('keeps the previous limits for %s', (_name, params) => {
    expect(mergeRateLimitsUpdate(previous, params)).toBe(previous);
  });
});

describe('parseCodexVersion', () => {
  it('reads the version of the Codex CLI from the user agent of initialize', () => {
    expect(parseCodexVersion(result('initialize.response.json'))).toBe('0.172.0');
  });

  it.each([
    ['codex_cli_rs/1.2.3', '1.2.3'],
    ['codex_vscode/0.99.0-alpha.4 (Mac OS 15.1; arm64)', '0.99.0-alpha.4'],
    ['codex/1.2', null],
    ['codex 1.2.3', null],
    ['/1.2.3', null],
    ['codex/1.2.3; email=user@example.com', null],
    ['', null],
  ])('reads %j as %j', (userAgent, expected) => {
    expect(parseCodexVersion({ userAgent })).toBe(expected);
  });

  it('is null without a user agent', () => {
    expect(parseCodexVersion(null)).toBeNull();
    expect(parseCodexVersion({ userAgent: 3 })).toBeNull();
    expect(parseCodexVersion({})).toBeNull();
  });
});
