import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { UsageWindow } from '../src/model';
import {
  dateTimeFormatter,
  describeWindow,
  fillPlaceholders,
  formatDuration,
  formatRelative,
  displayedPercent,
  isStale,
  percentDisplay,
  remainingLevel,
  remainingPercent,
  staleAfterMs,
  windowStatus,
  type Translate,
} from '../src/time';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 14, 4, 0);

const messages = new Set<string>();

function fill(message: string, args: Array<string | number | boolean>): string {
  return message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));
}

/** Fills in the placeholders of the English message, as vscode.l10n.t does without a translation. */
const t: Translate = (message, ...args) => {
  messages.add(message);
  return fill(message, args);
};

const ja = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'l10n', 'bundle.l10n.ja.json'), 'utf8')) as Record<
  string,
  string
>;

/** Translates with the Japanese bundle, as vscode.l10n.t does in a Japanese VS Code. */
const tJa: Translate = (message, ...args) => {
  messages.add(message);
  return fill(ja[message] ?? message, args);
};

function usageWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return { id: 'w', kind: 'fiveHour', bucket: null, durationMinutes: 300, usedPercent: 40, resetsAtMs: NOW + HOUR, ...overrides };
}

describe('displayed usage percentages', () => {
  it.each([
    [0, 0],
    [0.4, 0],
    [0.5, 0],
    [16, 16],
    [44.5, 44],
    [50.5, 50],
    [80.5, 80],
    [99.4, 99],
    [99.5, 99],
    [99.6, 100],
    [100, 100],
    [-1, 0],
    [101, 100],
  ])('shows %s percent used as %s percent used and the complementary percentage left', (used, shown) => {
    const view = describeWindow(usageWindow({ usedPercent: used }), NOW);
    expect(displayedPercent(view, 'used')).toBe(shown);
    expect(displayedPercent(view, 'remaining')).toBe(100 - shown);
  });
});

describe('percentDisplay', () => {
  it.each([
    ['used', 'used'],
    ['remaining', 'remaining'],
    [undefined, 'used'],
    ['left', 'used'],
    [1, 'used'],
  ] as const)('reads %s as %s', (value, display) => {
    expect(percentDisplay(value)).toBe(display);
  });
});

describe('remainingPercent', () => {
  it.each([
    [0, 100],
    [0.4, 100],
    [16, 84],
    [44.5, 56],
    [50.5, 50],
    [80.5, 20],
    [99.4, 1],
    [99.6, 0],
    [100, 0],
  ])('shows %s percent used as %s percent left', (used, left) => {
    expect(remainingPercent(used)).toBe(left);
  });

  it('is null when the used percentage is unknown', () => {
    expect(remainingPercent(null)).toBeNull();
  });
});

describe('remainingLevel', () => {
  it.each([
    [100, 'high'],
    [50, 'high'],
    [49, 'medium'],
    [20, 'medium'],
    [19, 'low'],
    [0, 'low'],
  ] as const)('is %s%% left → %s', (remaining, level) => {
    expect(remainingLevel(remaining)).toBe(level);
  });

  it.each([
    [50, 'high'],
    [50.5, 'high'],
    [50.51, 'medium'],
    [80, 'medium'],
    [80.5, 'medium'],
    [80.51, 'low'],
  ] as const)('keeps the original bar colour for %s percent used (%s)', (used, level) => {
    const view = describeWindow(usageWindow({ usedPercent: used }), NOW);
    expect(remainingLevel(view.remainingPercent!)).toBe(level);
  });
});

describe('windowStatus / describeWindow', () => {
  it('shows the remaining percentage and the time until the reset', () => {
    expect(describeWindow(usageWindow(), NOW)).toEqual({ status: 'ok', usedPercent: 40, remainingPercent: 60, resetInMs: HOUR });
  });

  it('gives the percentage of the setting to show', () => {
    const view = describeWindow(usageWindow(), NOW);
    expect(displayedPercent(view, 'used')).toBe(40);
    expect(displayedPercent(view, 'remaining')).toBe(60);
  });

  it('waits for an update instead of assuming 100% once the reset time has passed', () => {
    for (const resetsAtMs of [NOW, NOW - MINUTE, NOW - 7 * DAY]) {
      const window = usageWindow({ usedPercent: 90, resetsAtMs });
      expect(windowStatus(window, NOW)).toBe('awaitingRefresh');
      expect(describeWindow(window, NOW)).toEqual({
        status: 'awaitingRefresh',
        usedPercent: null,
        remainingPercent: null,
        resetInMs: null,
      });
    }
  });

  it('waits for an update even when the used percentage is unknown', () => {
    expect(windowStatus(usageWindow({ usedPercent: null, resetsAtMs: NOW - MINUTE }), NOW)).toBe('awaitingRefresh');
  });

  it('is unknown when the used percentage is unknown', () => {
    expect(describeWindow(usageWindow({ usedPercent: null }), NOW)).toEqual({
      status: 'unknown',
      usedPercent: null,
      remainingPercent: null,
      resetInMs: HOUR,
    });
  });

  it('shows 0% used as 100% left, apart from unknown', () => {
    expect(describeWindow(usageWindow({ usedPercent: 0 }), NOW).remainingPercent).toBe(100);
  });

  it('has no time until the reset when the reset time is unknown', () => {
    expect(describeWindow(usageWindow({ resetsAtMs: null }), NOW)).toEqual({
      status: 'ok',
      usedPercent: 40,
      remainingPercent: 60,
      resetInMs: null,
    });
  });
});

describe('formatDuration', () => {
  it.each([
    [2 * HOUR + 15 * MINUTE, '2h 15m', '2時間15分'],
    [3 * DAY + 12 * HOUR, '3d 12h', '3日12時間'],
    [3 * DAY + 12 * HOUR + 59 * MINUTE, '3d 12h', '3日12時間'],
    [2 * HOUR, '2h 0m', '2時間0分'],
    [45 * MINUTE, '45m', '45分'],
    [59_000, '1m', '1分'],
    [2 * HOUR + 14 * MINUTE + 1000, '2h 15m', '2時間15分'],
    [DAY - 1000, '1d 0h', '1日0時間'],
    [0, '0m', '0分'],
    [-MINUTE, '0m', '0分'],
  ])('formats %s ms as %s', (ms, english, japanese) => {
    expect(formatDuration(ms, t)).toBe(english);
    expect(formatDuration(ms, tJa)).toBe(japanese);
  });
});

describe('formatRelative', () => {
  it.each([
    [0, 'just now', 'たった今'],
    [59_000, 'just now', 'たった今'],
    [MINUTE, '1m ago', '1分前'],
    [59 * MINUTE + 59_000, '59m ago', '59分前'],
    [HOUR, '1h ago', '1時間前'],
    [23 * HOUR + 59 * MINUTE, '23h ago', '23時間前'],
    [3 * DAY + 5 * HOUR, '3d ago', '3日前'],
    [-5 * MINUTE, 'just now', 'たった今'],
  ])('formats %s ms ago as %s', (ago, english, japanese) => {
    expect(formatRelative(NOW - ago, NOW, t)).toBe(english);
    expect(formatRelative(NOW - ago, NOW, tJa)).toBe(japanese);
  });
});

describe('isStale', () => {
  it('is stale after 15 minutes by default', () => {
    expect(isStale(NOW - 15 * MINUTE, NOW)).toBe(false);
    expect(isStale(NOW - 15 * MINUTE - 1, NOW)).toBe(true);
    expect(isStale(NOW, NOW)).toBe(false);
  });

  it('takes another threshold', () => {
    expect(isStale(NOW - 2 * MINUTE, NOW, MINUTE)).toBe(true);
  });
});

describe('l10n', () => {
  it('has a Japanese translation of every message', () => {
    // Runs after the tests above, which have collected the messages.
    expect(messages.size).toBeGreaterThan(0);
    expect([...messages].filter((message) => !(message in ja))).toEqual([]);
  });
});

describe('staleAfterMs', () => {
  it.each([
    [15, 15 * MINUTE],
    [1, MINUTE],
    [0, MINUTE],
    [-3, MINUTE],
    [2.5, 2.5 * MINUTE],
    [100_000, 1440 * MINUTE],
    [undefined, 15 * MINUTE],
    ['30', 15 * MINUTE],
    [Number.NaN, 15 * MINUTE],
  ])('is %s minutes → %s ms', (value, expected) => {
    expect(staleAfterMs(value)).toBe(expected);
  });
});

describe('fillPlaceholders', () => {
  it('fills the placeholders in order and leaves one without an argument', () => {
    expect(fillPlaceholders('{1} of {0}, {2}', [3, 'part'])).toBe('part of 3, {2}');
  });
});

describe('dateTimeFormatter', () => {
  const options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' };

  it('formats in the given language', () => {
    expect(dateTimeFormatter('ja')(NOW)).toBe(new Intl.DateTimeFormat('ja', options).format(NOW));
  });

  it('falls back to the default language when the language is not a valid tag', () => {
    expect(dateTimeFormatter('not a language!')(NOW)).toBe(new Intl.DateTimeFormat(undefined, options).format(NOW));
  });
});
