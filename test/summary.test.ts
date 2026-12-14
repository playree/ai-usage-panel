import { describe, expect, it } from 'vitest';
import type { ProviderState, UsageWindow } from '../src/model';
import { stateKey, summarizeState } from '../src/summary';

const NOW = Date.UTC(2026, 11, 14, 6, 0);
const HOUR = 3_600_000;

function window(overrides: Partial<UsageWindow>): UsageWindow {
  return { id: 'w', kind: 'fiveHour', bucket: null, durationMinutes: 300, usedPercent: 2, resetsAtMs: NOW + 2 * HOUR, ...overrides };
}

function state(windows: UsageWindow[], overrides: Partial<ProviderState> = {}): ProviderState {
  return {
    status: 'ok',
    snapshot: { schemaVersion: 1, provider: 'codex', windows, observedAtMs: NOW, sourceUpdatedAtMs: null },
    lastAttemptAtMs: NOW,
    ...overrides,
  };
}

describe('summarizeState', () => {
  it('describes each window', () => {
    expect(
      summarizeState(
        state([
          window({}),
          window({ kind: 'weekly', durationMinutes: 10080, usedPercent: 44.5, resetsAtMs: NOW + 50 * HOUR }),
          window({ kind: 'other', durationMinutes: 1440, usedPercent: null, resetsAtMs: null }),
          window({ bucket: { id: 'codex_spark', name: 'Spark' }, resetsAtMs: NOW - 1 }),
        ]),
        NOW,
      ),
    ).toBe(
      'ok: 5-hour 98% left (resets in 2h 0m), weekly 56% left (resets in 2d 2h), 1440-minute unknown, Spark 5-hour reset, awaiting refresh',
    );
  });

  it('describes a state without a snapshot and its error', () => {
    expect(summarizeState({ status: 'unauthenticated', snapshot: null, lastAttemptAtMs: NOW }, NOW)).toBe('unauthenticated');
    expect(summarizeState(state([window({})], { status: 'error', error: 'initialize: timeout' }), NOW)).toBe(
      'error [initialize: timeout]: 5-hour 98% left (resets in 2h 0m)',
    );
  });

  it('says when the automatic refresh is stopped', () => {
    expect(
      summarizeState(state([window({})], { status: 'error', error: 'no result', autoRefreshStopped: true }), NOW),
    ).toBe('error [no result] (automatic refresh stopped): 5-hour 98% left (resets in 2h 0m)');
  });

  it('names a window of its own bucket without a known length by the bucket', () => {
    const other = window({ kind: 'other', bucket: { id: 'weekly_opus', name: null }, durationMinutes: null });
    expect(summarizeState(state([other]), NOW)).toBe('ok: weekly_opus other 98% left (resets in 2h 0m)');
  });
});

describe('stateKey', () => {
  it('does not change with the time alone', () => {
    const a = state([window({})]);
    expect(stateKey(a)).toBe(stateKey({ ...a, lastAttemptAtMs: NOW + HOUR }));
    expect(summarizeState(a, NOW)).not.toBe(summarizeState(a, NOW + HOUR));
  });

  it('changes with the values and the status', () => {
    const a = state([window({})]);
    expect(stateKey(a)).not.toBe(stateKey(state([window({ usedPercent: 3 })])));
    expect(stateKey(a)).not.toBe(stateKey(state([window({ resetsAtMs: NOW + 3 * HOUR })])));
    expect(stateKey(a)).not.toBe(stateKey({ ...a, status: 'error', error: 'x' }));
    const failed = state([window({})], { status: 'error', error: 'x' });
    expect(stateKey(failed)).not.toBe(stateKey({ ...failed, autoRefreshStopped: true }));
  });

  it('changes with the shown duration and bucket name', () => {
    const other = state([window({ kind: 'other', durationMinutes: 1440 })]);
    expect(stateKey(other)).not.toBe(stateKey(state([window({ kind: 'other', durationMinutes: 2880 })])));
    const bucket = state([window({ bucket: { id: 'codex_spark', name: 'Spark' } })]);
    expect(stateKey(bucket)).not.toBe(stateKey(state([window({ bucket: { id: 'codex_spark', name: 'Spark 2' } })])));
  });
});
