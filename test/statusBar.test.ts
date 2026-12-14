import { describe, expect, it } from 'vitest';
import { escapeMarkdown, statusBarText, statusBarTooltip, windowLine } from '../src/view/statusBar';
import { EMPTY, FIVE_HOUR, HOUR, ja, MINUTE, NOW, okState, recordingTranslate, usageWindow, view, WEEKLY } from './helpers/views';

const messages = new Set<string>();
const t = recordingTranslate(messages);
const tJa = recordingTranslate(messages, ja);
const formatDateTime = (ms: number): string => new Date(ms).toISOString().slice(5, 16).replace('T', ' ');

const claudeOk = okState(
  [usageWindow({ id: 'claude:session', usedPercent: 22 }), usageWindow({ ...WEEKLY, id: 'claude:weekly_all', usedPercent: 58 })],
  'claude',
);
const codexOk = okState([usageWindow({ usedPercent: 36 }), usageWindow({ ...WEEKLY, usedPercent: 15 })]);

describe('statusBarText', () => {
  it('shows the 5-hour and the weekly limit left of each provider', () => {
    expect(statusBarText(view({ claude: claudeOk, codex: codexOk }), NOW)).toBe('Claude: 78% / 42%  Codex: 64% / 85%');
  });

  it('shows — for a value that is unknown, missing or reset and not read again', () => {
    const codex = okState([usageWindow({ usedPercent: null }), usageWindow({ ...WEEKLY, resetsAtMs: NOW - MINUTE })]);
    expect(statusBarText(view({ claude: EMPTY, codex }), NOW)).toBe('Claude: — / —  Codex: — / —');
    expect(statusBarText(view({ codex: okState([WEEKLY]) }), NOW)).toBe('Claude: — / —  Codex: — / 42%');
  });

  it('marks the values older than the threshold with ~', () => {
    const stale = okState([FIVE_HOUR, WEEKLY], 'codex', { status: 'cached' });
    stale.snapshot = { ...stale.snapshot!, observedAtMs: NOW - 16 * MINUTE };
    expect(statusBarText(view({ codex: stale }), NOW)).toBe('Claude: — / —  Codex: ~78% / ~42%');
    expect(statusBarText(view({ codex: stale }), NOW, 20 * MINUTE)).toBe('Claude: — / —  Codex: 78% / 42%');
  });

  it('does not show 100% for a window that has been reset', () => {
    const codex = okState([usageWindow({ usedPercent: 99, resetsAtMs: NOW }), WEEKLY]);
    expect(statusBarText(view({ codex }), NOW)).toBe('Claude: — / —  Codex: — / 42%');
  });

  it('leaves out the providers not asked for', () => {
    expect(statusBarText(view({ codex: codexOk }), NOW, undefined, ['codex'])).toBe('Codex: 64% / 85%');
  });
});

describe('windowLine', () => {
  it('describes the remaining percentage, the time left and the reset date', () => {
    expect(windowLine(FIVE_HOUR, NOW, t, formatDateTime)).toBe('5-hour limit: 78% left · Resets in 2h 15m (12-14 08:15)');
    expect(windowLine(FIVE_HOUR, NOW, tJa, formatDateTime)).toBe('5時間枠: 残り 78% · リセットまで 2時間15分 (12-14 08:15)');
  });

  it('describes an unknown value and a reset window', () => {
    expect(windowLine(usageWindow({ usedPercent: null, resetsAtMs: null }), NOW, t, formatDateTime)).toBe('5-hour limit: Unknown');
    expect(windowLine(usageWindow({ resetsAtMs: NOW - HOUR }), NOW, tJa, formatDateTime)).toBe('5時間枠: 更新待ち');
  });
});

describe('statusBarTooltip', () => {
  it('has every window, when it was read and the errors of each provider', () => {
    const codex = okState([FIVE_HOUR, WEEKLY], 'codex', { status: 'error', error: 'initialize: `timeout`' });
    expect(statusBarTooltip(view({ claude: EMPTY, codex }, { claude: true }), NOW, t, formatDateTime)).toBe(
      [
        '**Claude** · Refreshing…',
        '- 5\\-hour limit: Unknown\n- Weekly limit: Unknown',
        'Last updated: Not read yet',
        '---',
        '**Codex**',
        '- 5\\-hour limit: 78% left · Resets in 2h 15m \\(12\\-14 08:15\\)\n- Weekly limit: 42% left · Resets in 3d 12h \\(12\\-17 18:00\\)',
        'Last updated: 1m ago',
        '$(warning) **Error**: Could not read the usage\\.',
        "`initialize: 'timeout'`",
      ].join('\n\n'),
    );
  });

  it('marks stale values', () => {
    const codex = okState([FIVE_HOUR, WEEKLY], 'codex', { status: 'cached' });
    codex.snapshot = { ...codex.snapshot!, observedAtMs: NOW - 2 * HOUR };
    expect(statusBarTooltip(view({ codex }), NOW, tJa, formatDateTime, undefined, ['codex'])).toContain('最終取得：2時間前 · 古い値');
  });
});

describe('escapeMarkdown', () => {
  it('escapes formatting characters', () => {
    expect(escapeMarkdown('a*b_[c](d) <e> `f`')).toBe('a\\*b\\_\\[c\\]\\(d\\) \\<e\\> \\`f\\`');
  });
});

describe('l10n', () => {
  it('has a Japanese translation of every message', () => {
    expect(messages.size).toBeGreaterThan(0);
    expect([...messages].filter((message) => !(message in ja))).toEqual([]);
  });
});
