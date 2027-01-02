import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isNotSignedIn, parseAgyVersion, parseUsageData, parseUsageOutput, toSnapshot } from '../../src/providers/antigravity/parse';
import { parseUsageSnapshot } from '../../src/validation';

const text = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'antigravity', 'usage.json'), 'utf8');
const fixture = JSON.parse(text) as Record<string, unknown> & { usage: object; command: { data: unknown } };

/** One group with one bucket. */
function data(bucket: object, name: unknown = 'Gemini Models'): unknown {
  return { groups: [{ name, buckets: [bucket] }] };
}
const gemini = { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, reset_time: '2027-01-01T15:34:18Z' };

describe('parseUsageOutput', () => {
  it('accepts the answer of the usage command that used no turn and no token', () => {
    expect(parseUsageOutput(text)).toEqual({ kind: 'verified', succeeded: true, data: fixture.command.data });
    expect(parseUsageOutput(JSON.stringify({ ...fixture, status: 'ERROR' }))).toMatchObject({ kind: 'verified', succeeded: false });
  });

  it('ignores notices on separate lines', () => {
    const line = JSON.stringify(fixture);
    expect(parseUsageOutput(`Update available: 1.7.0\n${line}\n`)).toMatchObject({ kind: 'verified', succeeded: true });
    expect(parseUsageOutput(`${line}\n${line}\n`)).toMatchObject({ kind: 'unverified' });
  });

  it.each(['', ' \n'])('tells that nothing was printed (%j)', (stdout) => {
    expect(parseUsageOutput(stdout)).toEqual({ kind: 'none' });
  });

  it.each([
    ['not json', 'the output is not a JSON object'],
    ['[]', 'the output is not a JSON object'],
    [JSON.stringify({ ...fixture, command: undefined }), 'command.name is not usage'],
    [JSON.stringify({ ...fixture, command: { name: 'model' } }), 'command.name is not usage'],
    [JSON.stringify({ ...fixture, num_turns: 1 }), 'num_turns is not 0'],
    [JSON.stringify({ ...fixture, num_turns: undefined }), 'num_turns is not 0'],
    [JSON.stringify({ ...fixture, usage: { ...fixture.usage, total_tokens: 12 } }), 'usage.total_tokens is not 0'],
    [JSON.stringify({ ...fixture, usage: undefined }), 'usage.total_tokens is not 0'],
  ])('does not accept %s', (stdout, reason) => {
    expect(parseUsageOutput(stdout)).toEqual({ kind: 'unverified', reason });
  });
});

describe('parseUsageData', () => {
  it('reads the Gemini limits as the main ones and the other models as a bucket of their own', () => {
    const other = { id: '3p', name: 'Claude and GPT models' };
    expect(parseUsageData(fixture.command.data)).toEqual([
      { id: 'antigravity:gemini-5h', kind: 'fiveHour', bucket: null, durationMinutes: 300, usedPercent: 5.252105, resetsAtMs: Date.UTC(2027, 0, 1, 15, 34, 18) },
      { id: 'antigravity:gemini-weekly', kind: 'weekly', bucket: null, durationMinutes: 10_080, usedPercent: 1.53503, resetsAtMs: Date.UTC(2027, 0, 8, 2, 57, 50) },
      { id: 'antigravity:3p-5h', kind: 'fiveHour', bucket: other, durationMinutes: 300, usedPercent: 0, resetsAtMs: null },
      { id: 'antigravity:3p-weekly', kind: 'weekly', bucket: other, durationMinutes: 10_080, usedPercent: 0, resetsAtMs: null },
    ]);
  });

  it('survives the cache unchanged', () => {
    const snapshot = toSnapshot(parseUsageData(fixture.command.data)!, 1_000);
    expect(parseUsageSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it.each([undefined, null, '0.5', -0.1, 1.1, Number.NaN])('does not guess a remaining fraction of %s', (remaining_fraction) => {
    expect(parseUsageData(data({ ...gemini, remaining_fraction }))![0].usedPercent).toBeNull();
  });

  it.each([[0, 100], [1, 0], [0.99778, 0.222], [0.7, 30]])('turns the remaining fraction %s into %s%% used', (remaining_fraction, used) => {
    expect(parseUsageData(data({ ...gemini, remaining_fraction }))![0].usedPercent).toBe(used);
  });

  it.each([undefined, '', 'tomorrow', '1970-01-01T00:00:00Z', '1970-01-01T05:00:00Z', '0001-01-01T00:00:00Z'])(
    'does not guess a reset time of %s',
    (reset_time) => {
      expect(parseUsageData(data({ ...gemini, reset_time }))![0].resetsAtMs).toBeNull();
    },
  );

  it('leaves out a limit that is turned off', () => {
    expect(parseUsageData(data({ ...gemini, disabled: true }))).toEqual([]);
    expect(parseUsageData(data({ ...gemini, disabled: false }))).toHaveLength(1);
  });

  it.each(['monthly', undefined, 'constructor'])('keeps a limit with an unknown window (%s) apart from the main ones', (window) => {
    expect(parseUsageData(data({ ...gemini, id: 'gemini-x', window }))).toMatchObject([
      { id: 'antigravity:gemini-x', kind: 'other', bucket: { id: 'gemini-x', name: 'Gemini Models' }, durationMinutes: null, usedPercent: 50 },
    ]);
  });

  it('does not take the limit of other models for a main one', () => {
    expect(parseUsageData(data({ ...gemini, id: 'gemini-ultra-5h' }, 7))).toMatchObject([
      { kind: 'fiveHour', bucket: { id: 'gemini-ultra', name: null } },
    ]);
  });

  it.each([[null], ['x'], [{ name: 'x', buckets: {} }], [{ name: 'x', buckets: 'y' }]])(
    'cannot read a report whose only group has an unexpected form (%j)',
    (group) => {
      expect(parseUsageData({ groups: [group] })).toBeNull();
    },
  );

  it.each([[{ name: 'x' }], [{ name: 'x', buckets: null }], [{ name: 'x', buckets: [] }]])(
    'has no windows when the group has no buckets (%j)',
    (group) => {
      expect(parseUsageData({ groups: [group] })).toEqual([]);
    },
  );

  it('skips what it cannot read and repeated limits', () => {
    const groups = [null, { name: 'x' }, { buckets: [null, { ...gemini, id: 'a b' }, { ...gemini, id: 5 }, gemini, { ...gemini, remaining_fraction: 0 }] }];
    expect(parseUsageData({ groups })).toMatchObject([{ id: 'antigravity:gemini-5h', usedPercent: 50 }]);
  });

  it('is null when there are limits but none can be read, and empty when there are none', () => {
    expect(parseUsageData(data({ bucket_id: 'gemini-5h', window: '5h' }))).toBeNull();
    expect(parseUsageData({ groups: [{ name: 'Shared pool', description: 'x' }] })).toEqual([]);
    expect(parseUsageData({ groups: [] })).toEqual([]);
  });

  it.each([undefined, null, [], {}, { groups: {} }])('is null without groups (%j)', (value) => {
    expect(parseUsageData(value)).toBeNull();
  });
});

describe('isNotSignedIn', () => {
  it('needs both the exit code and the message: the exit code is also 1 without a network', () => {
    expect(isNotSignedIn("Error: not signed in; run 'agy login' to sign in\n", 1)).toBe(true);
    expect(isNotSignedIn('Error: could not verify saved credentials: connection refused\n', 1)).toBe(false);
    expect(isNotSignedIn('', 1)).toBe(false);
    expect(isNotSignedIn('not signed in', 0)).toBe(false);
    expect(isNotSignedIn('not signed in', null)).toBe(false);
  });
});

describe('parseAgyVersion', () => {
  it.each([['1.6.7\n', [1, 6, 7]], ['Update available: 1.7.0\r\n1.6.7\r\n', [1, 6, 7]], ['agy\n', null], ['', null], ['1.6\n', null]])('reads %j', (stdout, version) => {
    expect(parseAgyVersion(stdout)).toEqual(version);
  });
});
