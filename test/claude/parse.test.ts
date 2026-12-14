import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkLocalCommand,
  classifyMissingReport,
  isVerifiedVersion,
  parseClaudeVersion,
  parseRateLimits,
  parseUsageStream,
  toSnapshot,
} from '../../src/providers/claude/parse';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'claude');
const read = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');
const lines = (name: string): Array<Record<string, unknown>> =>
  read(name)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const SESSION_RESET_MS = Date.parse('2026-12-14T09:40:00.585Z');
const WEEKLY_RESET_MS = Date.parse('2026-12-15T10:00:00.585Z');

function report(limits: unknown): unknown {
  return { rate_limits: { limits } };
}

describe('parseUsageStream', () => {
  it('reads the init line, the usage report and the result of /usage', () => {
    const stream = parseUsageStream(read('usage.stream.jsonl'));
    expect(stream.init).toMatchObject({ apiKeySource: 'none', served_by_anthropic: true });
    expect(stream.result).toMatchObject({ local_command: 'usage', num_turns: 0, total_cost_usd: 0 });
    expect(stream.unreadableLines).toBe(0);
    expect(parseRateLimits(stream.usageReport)).toEqual([
      {
        id: 'claude:session',
        kind: 'fiveHour',
        bucket: null,
        durationMinutes: 300,
        usedPercent: 4,
        resetsAtMs: SESSION_RESET_MS,
      },
      {
        id: 'claude:weekly_all',
        kind: 'weekly',
        bucket: null,
        durationMinutes: 10080,
        usedPercent: 47,
        resetsAtMs: WEEKLY_RESET_MS,
      },
    ]);
  });

  it('counts lines that are not JSON objects and reads the others', () => {
    const text = ['not json', '[1, 2]', '{"type":', read('usage.stream.jsonl'), '', '   '].join('\n');
    const stream = parseUsageStream(text);
    expect(stream.unreadableLines).toBe(3);
    expect(parseRateLimits(stream.usageReport)).toHaveLength(2);
    expect(checkLocalCommand(stream.result)).toEqual({ ok: true });
  });

  it('has no usage report when signed out, and no rate limits are made up from the text', () => {
    const stream = parseUsageStream(read('usage.unauthenticated.stream.jsonl'));
    expect(stream.usageReport).toBeUndefined();
    expect(parseRateLimits(stream.usageReport)).toBeNull();
    expect(checkLocalCommand(stream.result)).toEqual({ ok: true });
  });

  it('does not read the text of /usage when the usage report is missing', () => {
    const [init, assistant, result] = lines('usage.stream.jsonl');
    const { usage_report: _, ...withoutReport } = assistant;
    const stream = parseUsageStream([init, withoutReport, result].map((line) => JSON.stringify(line)).join('\n'));
    // The text still says "4% used" and "47% used".
    expect(JSON.stringify(withoutReport)).toContain('4% used');
    expect(stream.usageReport).toBeUndefined();
    expect(parseRateLimits(stream.usageReport)).toBeNull();
  });

  it('is empty for no output', () => {
    expect(parseUsageStream('')).toEqual({ init: null, usageReport: undefined, result: null, unreadableLines: 0 });
  });
});

describe('parseRateLimits', () => {
  const session = { kind: 'session', percent: 4, resets_at: '2026-12-14T09:40:00.585091+00:00' };
  const weekly = { kind: 'weekly_all', percent: 47, resets_at: '2026-12-15T10:00:00.585116+00:00' };

  it.each([
    ['no report', undefined],
    ['a report that is not an object', 'report'],
    ['no rate_limits', {}],
    ['rate_limits that is null', { rate_limits: null }],
    ['no limits', { rate_limits: {} }],
    ['limits that is not an array', report({ session })],
  ])('is unknown (null) for %s', (_name, value) => {
    expect(parseRateLimits(value)).toBeNull();
  });

  it('is an empty list for no limits', () => {
    expect(parseRateLimits(report([]))).toEqual([]);
  });

  it('keeps other kinds as windows of their own bucket, after the main ones and never added to them', () => {
    const windows = parseRateLimits(
      report([{ kind: 'weekly_opus', group: 'weekly', percent: 80, resets_at: weekly.resets_at }, weekly, session]),
    );
    expect(windows?.map(({ id, kind, bucket, durationMinutes, usedPercent }) => ({ id, kind, bucket, durationMinutes, usedPercent })))
      .toEqual([
        { id: 'claude:weekly_all', kind: 'weekly', bucket: null, durationMinutes: 10080, usedPercent: 47 },
        { id: 'claude:session', kind: 'fiveHour', bucket: null, durationMinutes: 300, usedPercent: 4 },
        {
          id: 'claude:weekly_opus',
          kind: 'other',
          bucket: { id: 'weekly_opus', name: null },
          durationMinutes: null,
          usedPercent: 80,
        },
      ]);
  });

  it('skips limits that cannot be read and repeated kinds', () => {
    const windows = parseRateLimits(
      report([null, 'session', [], {}, { kind: 42 }, { kind: 'bad kind!' }, { kind: '__proto__' }, session, { ...session, percent: 99 }]),
    );
    expect(windows?.map(({ id, usedPercent }) => ({ id, usedPercent }))).toEqual([
      { id: 'claude:session', usedPercent: 4 },
      { id: 'claude:__proto__', usedPercent: null },
    ]);
    expect(windows?.[1]).toMatchObject({ kind: 'other', bucket: { id: '__proto__' } });
  });

  it.each([-1, 101, Number.NaN, '4', null, undefined, true])('reads the percent %j as unknown', (percent) => {
    expect(parseRateLimits(report([{ ...session, percent }]))?.[0]).toMatchObject({ usedPercent: null, resetsAtMs: SESSION_RESET_MS });
  });

  it.each([0, 100, 12.5])('accepts the percent %j', (percent) => {
    expect(parseRateLimits(report([{ ...session, percent }]))?.[0].usedPercent).toBe(percent);
  });

  it.each([
    '2026-12-14T09:40:00',
    '2026-02-30T09:40:00Z',
    '2026-12-14 09:40:00Z',
    'Dec 14, 6:40pm',
    1797230155,
    null,
    '',
  ])('reads the reset time %j as unknown', (resetsAt) => {
    expect(parseRateLimits(report([{ ...session, resets_at: resetsAt }]))?.[0]).toMatchObject({ usedPercent: 4, resetsAtMs: null });
  });

  it('reads a reset time with an offset', () => {
    const windows = parseRateLimits(report([{ ...session, resets_at: '2026-12-14T18:40:00+09:00' }]));
    expect(windows?.[0].resetsAtMs).toBe(Date.parse('2026-12-14T09:40:00Z'));
  });
});

describe('checkLocalCommand', () => {
  const [, , result] = lines('usage.stream.jsonl');

  it('passes the result of /usage handled as a local command', () => {
    expect(checkLocalCommand(result)).toEqual({ ok: true });
  });

  it.each([
    ['no result', null, 'no result'],
    ['another local command', { ...result, local_command: 'cost' }, 'local_command is not usage'],
    ['no local command', { ...result, local_command: undefined }, 'local_command is not usage'],
    ['a turn', { ...result, num_turns: 1 }, 'num_turns is not 0'],
    ['no num_turns', { ...result, num_turns: undefined }, 'num_turns is not 0'],
    ['num_turns as a string', { ...result, num_turns: '0' }, 'num_turns is not 0'],
    ['a cost', { ...result, total_cost_usd: 0.0001 }, 'total_cost_usd is not 0'],
    ['no total_cost_usd', { ...result, total_cost_usd: undefined }, 'total_cost_usd is not 0'],
    ['total_cost_usd as null', { ...result, total_cost_usd: null }, 'total_cost_usd is not 0'],
  ])('fails for %s', (_name, value, reason) => {
    expect(checkLocalCommand(value as Record<string, unknown> | null)).toEqual({ ok: false, reason });
  });
});

describe('classifyMissingReport', () => {
  const init = (name: string): Record<string, unknown> | null => parseUsageStream(read(name)).init;

  it('reads the captured sign-ins', () => {
    expect(classifyMissingReport(init('usage.unauthenticated.stream.jsonl'))).toBe('unauthenticated');
    expect(classifyMissingReport(init('usage.api-key.stream.jsonl'))).toBe('unsupported');
    expect(classifyMissingReport(init('usage.bedrock.stream.jsonl'))).toBe('unsupported');
  });

  it.each([
    ['no init line', null],
    ['no apiKeySource', { served_by_anthropic: true }],
    ['no served_by_anthropic', { apiKeySource: 'none' }],
    ['an apiKeySource that is not a string', { apiKeySource: 1, served_by_anthropic: true }],
  ])('is unknown for %s', (_name, value) => {
    expect(classifyMissingReport(value)).toBe('unknown');
  });
});

describe('toSnapshot', () => {
  it('makes a Claude snapshot with only the windows', () => {
    expect(toSnapshot([], 1_000)).toEqual({
      schemaVersion: 1,
      provider: 'claude',
      windows: [],
      observedAtMs: 1_000,
      sourceUpdatedAtMs: null,
    });
  });
});

describe('versions', () => {
  it.each([
    ['2.1.346 (Claude Code)', [2, 1, 346]],
    ['  2.1.400\n', [2, 1, 400]],
    ['10.0.0', [10, 0, 0]],
    ['Update available!\n2.1.400 (Claude Code)\n', [2, 1, 400]],
  ] as const)('reads %j', (text, version) => {
    expect(parseClaudeVersion(text)).toEqual(version);
  });

  it.each(['Claude Code', '', '2.1', 'v2.1.346', '2.1.346.1', '2.1.3x'])('does not read %j', (text) => {
    expect(parseClaudeVersion(text)).toBeNull();
  });

  it('accepts 2.1.346 and later only', () => {
    expect(isVerifiedVersion([2, 1, 346])).toBe(true);
    expect(isVerifiedVersion([2, 1, 347])).toBe(true);
    expect(isVerifiedVersion([2, 2, 0])).toBe(true);
    expect(isVerifiedVersion([3, 0, 0])).toBe(true);
    expect(isVerifiedVersion([2, 1, 345])).toBe(false);
    expect(isVerifiedVersion([2, 0, 999])).toBe(false);
    expect(isVerifiedVersion([1, 9, 999])).toBe(false);
  });
});
