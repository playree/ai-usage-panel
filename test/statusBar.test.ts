import { describe, expect, it } from 'vitest';
import { escapeMarkdown, nextTextChangeMs, refreshButton, refreshingIcon, statusBarText, statusBarTooltip, windowLine } from '../src/view/statusBar';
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
  it('shows the 5-hour and the weekly limit used of each provider by default', () => {
    expect(statusBarText(view({ claude: claudeOk, codex: codexOk }), NOW)).toBe('Claude:[ 22% / 58% ] Codex:[ 36% / 15% ]');
  });

  it('shows the limit left when the setting asks for it', () => {
    const both = view({ claude: claudeOk, codex: codexOk });
    expect(statusBarText(both, NOW, undefined, undefined, 'remaining')).toBe('Claude:[ 78% / 42% ] Codex:[ 64% / 85% ]');
  });

  it('shows — for a value that is unknown, missing or reset and not read again', () => {
    const codex = okState([usageWindow({ usedPercent: null }), usageWindow({ ...WEEKLY, resetsAtMs: NOW - MINUTE })]);
    expect(statusBarText(view({ claude: EMPTY, codex }), NOW)).toBe('Claude:[ — / — ] Codex:[ — / — ]');
    expect(statusBarText(view({ codex: okState([WEEKLY]) }), NOW)).toBe('Claude:[ — / — ] Codex:[ — / 58% ]');
    expect(statusBarText(view({ codex }), NOW, undefined, undefined, 'remaining')).toBe('Claude:[ — / — ] Codex:[ — / — ]');
  });

  it('marks the values older than the threshold with ~', () => {
    const stale = okState([FIVE_HOUR, WEEKLY], 'codex', { status: 'cached' });
    stale.snapshot = { ...stale.snapshot!, observedAtMs: NOW - 16 * MINUTE };
    expect(statusBarText(view({ codex: stale }), NOW)).toBe('Claude:[ — / — ] Codex:[ ~22% / ~58% ]');
    expect(statusBarText(view({ codex: stale }), NOW, 20 * MINUTE)).toBe('Claude:[ — / — ] Codex:[ 22% / 58% ]');
    expect(statusBarText(view({ codex: stale }), NOW, undefined, undefined, 'remaining')).toBe('Claude:[ — / — ] Codex:[ ~78% / ~42% ]');
  });

  it('does not show 0% used or 100% left for a window that has been reset', () => {
    const codex = okState([usageWindow({ usedPercent: 99, resetsAtMs: NOW }), WEEKLY]);
    expect(statusBarText(view({ codex }), NOW)).toBe('Claude:[ — / — ] Codex:[ — / 58% ]');
    expect(statusBarText(view({ codex }), NOW, undefined, undefined, 'remaining')).toBe('Claude:[ — / — ] Codex:[ — / 42% ]');
  });

  it('shows the limits of the Gemini models for Antigravity', () => {
    const other = usageWindow({ id: 'antigravity:3p-5h', bucket: { id: '3p', name: 'Claude and GPT models' }, usedPercent: 90 });
    const antigravity = okState([other, usageWindow({ usedPercent: 12 }), usageWindow({ ...WEEKLY, usedPercent: 34 })], 'antigravity');
    expect(statusBarText(view({ antigravity }), NOW, undefined, ['antigravity'])).toBe('Agy:[ 12% / 34% ]');
  });

  it('leaves out the providers not asked for', () => {
    expect(statusBarText(view({ codex: codexOk }), NOW, undefined, ['codex'])).toBe('Codex:[ 36% / 15% ]');
  });
});

describe('windowLine', () => {
  it('describes the used percentage, the time left and the reset date', () => {
    expect(windowLine(FIVE_HOUR, NOW, t, formatDateTime)).toBe('5-hour limit: 22% used · Resets in 2h 15m (12-14 08:15)');
    expect(windowLine(FIVE_HOUR, NOW, tJa, formatDateTime)).toBe('5時間枠: 使用 22% · リセットまで 2時間15分 (12-14 08:15)');
  });

  it('describes the remaining percentage when the setting asks for it', () => {
    expect(windowLine(FIVE_HOUR, NOW, t, formatDateTime, 'remaining')).toBe('5-hour limit: 78% left · Resets in 2h 15m (12-14 08:15)');
    expect(windowLine(FIVE_HOUR, NOW, tJa, formatDateTime, 'remaining')).toBe('5時間枠: 残り 78% · リセットまで 2時間15分 (12-14 08:15)');
  });

  it('describes an unknown value and a reset window', () => {
    expect(windowLine(usageWindow({ usedPercent: null, resetsAtMs: null }), NOW, t, formatDateTime)).toBe('5-hour limit: Unknown');
    expect(windowLine(usageWindow({ resetsAtMs: NOW - HOUR }), NOW, tJa, formatDateTime))
      .toBe('5時間枠: 更新待ち · リセット日時: 12-14 05:00');
  });
});

describe('statusBarTooltip', () => {
  it('has every window, when it was read and the errors of each provider', () => {
    const codex = okState([FIVE_HOUR, WEEKLY], 'codex', { status: 'error', error: 'initialize: timeout', issue: 'codex-timeout' });
    expect(statusBarTooltip(view({ claude: EMPTY, codex }, { claude: true }), NOW, t, formatDateTime)).toBe(
      [
        '**Claude** · Refreshing…',
        '- 5\\-hour limit: Unknown\n- Weekly limit: Unknown',
        'Last updated: Not read yet',
        '---',
        '**Codex**',
        '- 5\\-hour limit: 22% used · Resets in 2h 15m \\(12\\-14 08:15\\)\n- Weekly limit: 58% used · Resets in 3d 12h \\(12\\-17 18:00\\)',
        'Last updated: 1m ago',
        '$(warning) **Error**: Could not read the usage\\.',
        'The Codex CLI did not respond in time\\.',
      ].join('\n\n'),
    );
  });

  it('shows both the Claude setup problem and the stopped state', () => {
    const claude = { ...EMPTY, status: 'notConfigured', autoRefreshStopped: true } as const;
    const tooltip = statusBarTooltip(view({ claude }), NOW, tJa, formatDateTime);
    expect(tooltip).toContain('**CLI を利用できません**');
    expect(tooltip).toContain('**自動更新を停止中**');
    expect(statusBarTooltip(view({ claude }, {}, {}, false), NOW, tJa, formatDateTime)).not.toContain('自動更新を停止中');
  });

  it('marks stale values', () => {
    const codex = okState([FIVE_HOUR, WEEKLY], 'codex', { status: 'cached' });
    codex.snapshot = { ...codex.snapshot!, observedAtMs: NOW - 2 * HOUR };
    expect(statusBarTooltip(view({ codex }), NOW, tJa, formatDateTime, undefined, ['codex'])).toContain('最終取得：2時間前 · 古い値');
  });
});

describe('refreshButton', () => {
  it('runs the refresh command, unless a refresh is running', () => {
    expect(refreshButton(view({}), tJa, 'aiUsagePanel.refresh')).toMatch(
      /\n\n## \[<span style="[^"]+">&nbsp;&nbsp;<sup><sub>\$\(refresh\) 更新<\/sub><\/sup>&nbsp;&nbsp;<\/span>\]\(command:aiUsagePanel\.refresh\)\n\n/,
    );
    const refreshing = refreshButton(view({}, { codex: true }), t, 'aiUsagePanel.refresh');
    expect(refreshing).toContain('$(sync~spin) Refreshing…');
    expect(refreshing).not.toContain('command:');
    expect(refreshButton(view({}, { codex: true }), t, 'aiUsagePanel.refresh', ['claude'])).toContain('(command:aiUsagePanel.refresh)');
  });

  // Copied from markdownRenderer.ts of VS Code, which drops the whole style when it does not match.
  it.each([
    [
      '1.100',
      /^(color\:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(background-color\:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(border-radius:[0-9]+px;)?$/,
    ],
    [
      '1.151',
      /^(color\:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(background-color\:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(display\:inline-block;)?(border-radius:[0-9]+px;)?$/,
    ],
  ])('has a style that VS Code %s keeps', (_version, allowed) => {
    const style = /style="([^"]*)"/.exec(refreshButton(view({}), t, 'aiUsagePanel.refresh'))?.[1];
    expect(style).toContain('background-color:var(--vscode-button-background);');
    expect(style).toMatch(allowed);
  });

  it('leaves no other link in the tooltip, whatever the CLI names a limit', () => {
    const codex = okState([usageWindow({ bucket: { id: 'x', name: '[a](command:workbench.action.quit)' } })]);
    expect(statusBarTooltip(view({ codex }), NOW, t, formatDateTime)).not.toMatch(/(?<!\\)\]\(/);
  });

  it('leaves no HTML of the CLI in the tooltip, which supports HTML', () => {
    const codex = okState([usageWindow({ bucket: { id: 'x', name: '<a href="command:x">a</a>' } })]);
    expect(statusBarTooltip(view({ codex }), NOW, t, formatDateTime)).not.toMatch(/(?<!\\)[<>]/);
  });
});

describe('refreshingIcon', () => {
  it('is shown while a refresh runs in the manual mode only', () => {
    expect(refreshingIcon(view({}, { claude: true }, {}, false))).toBe('$(sync~spin) ');
    expect(refreshingIcon(view({}, {}, {}, false))).toBe('');
    expect(refreshingIcon(view({}, { claude: true }, {}, false), ['codex'])).toBe('');
    expect(refreshingIcon(view({}, { claude: true }))).toBe('');
  });
});

describe('escapeMarkdown', () => {
  it('escapes formatting characters and theme icons', () => {
    expect(escapeMarkdown('a*b_[c](d) <e> `f` $(g)')).toBe('a\\*b\\_\\[c\\]\\(d\\) \\<e\\> \\`f\\` \\$\\(g\\)');
  });

  it('puts the text on one line', () => {
    expect(escapeMarkdown('a\n\n  b')).toBe('a b');
  });
});

describe('nextTextChangeMs', () => {
  it('is the next reset of a main window or the time the values become stale', () => {
    const codex = okState([usageWindow({ resetsAtMs: NOW + 5 * MINUTE }), WEEKLY]);
    expect(nextTextChangeMs(view({ codex }), NOW)).toBe(NOW + 5 * MINUTE);
    // observed a minute ago: stale 14 minutes from now.
    expect(nextTextChangeMs(view({ codex }), NOW + 10 * MINUTE)).toBe(NOW + 14 * MINUTE + 1);
  });

  it('ignores the past and the windows of other buckets', () => {
    const codex = okState([
      usageWindow({ resetsAtMs: NOW - MINUTE }),
      usageWindow({ bucket: { id: 'spark', name: null }, resetsAtMs: NOW + MINUTE }),
    ]);
    expect(nextTextChangeMs(view({ codex }), NOW)).toBe(NOW + 14 * MINUTE + 1);
    expect(nextTextChangeMs(view({}), NOW)).toBeNull();
  });
});

describe('l10n', () => {
  it('has a Japanese translation of every message', () => {
    expect(messages.size).toBeGreaterThan(0);
    expect([...messages].filter((message) => !(message in ja))).toEqual([]);
  });
});
