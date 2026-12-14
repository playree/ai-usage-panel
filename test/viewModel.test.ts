import { describe, expect, it } from 'vitest';
import type { ProviderState } from '../src/model';
import { buildCard, buildPanelModel, displayWindows, providerNotice, WEBVIEW_MESSAGES, windowLabel } from '../src/view/viewModel';
import { isWebviewMessage } from '../src/view/protocol';
import { EMPTY, FIVE_HOUR, ja, MINUTE, NOW, okState, recordingTranslate, usageWindow, view, WEEKLY } from './helpers/views';

const messages = new Set<string>();
const t = recordingTranslate(messages);
const tJa = recordingTranslate(messages, ja);

describe('windowLabel', () => {
  it('names the main windows', () => {
    expect(windowLabel(FIVE_HOUR, t)).toBe('5-hour limit');
    expect(windowLabel(WEEKLY, tJa)).toBe('週間枠');
    expect(windowLabel(FIVE_HOUR, tJa)).toBe('5時間枠');
  });

  it('names a window of another bucket after the bucket', () => {
    expect(windowLabel(usageWindow({ bucket: { id: 'codex_spark', name: 'Spark' } }), t)).toBe('Spark · 5-hour limit');
    expect(windowLabel(usageWindow({ bucket: { id: 'codex_spark', name: null } }), tJa)).toBe('codex_spark · 5時間枠');
    // A Claude limit of another kind, whose length is not known.
    expect(
      windowLabel(usageWindow({ kind: 'other', durationMinutes: null, bucket: { id: 'weekly_opus', name: null } }), t),
    ).toBe('weekly_opus');
  });

  it('names a window of another length by its length', () => {
    expect(windowLabel(usageWindow({ kind: 'other', durationMinutes: 1440 }), t)).toBe('1440-minute limit');
    expect(windowLabel(usageWindow({ kind: 'other', durationMinutes: null }), tJa)).toBe('その他の枠');
  });
});

describe('displayWindows', () => {
  it('shows the main windows first and every other window on its own', () => {
    const spark = usageWindow({ id: 'codex:spark', bucket: { id: 'spark', name: 'Spark' }, usedPercent: 90 });
    const windows = displayWindows('codex', okState([spark, WEEKLY, FIVE_HOUR]));
    expect(windows).toEqual([FIVE_HOUR, WEEKLY, spark]);
  });

  it('does not show a second main window of the same kind', () => {
    const second = usageWindow({ id: 'codex:other', usedPercent: 90 });
    expect(displayWindows('codex', okState([FIVE_HOUR, WEEKLY, second]))).toEqual([FIVE_HOUR, WEEKLY]);
  });

  it('shows the main windows as unknown when they were not read', () => {
    const windows = displayWindows('claude', EMPTY);
    expect(windows.map(({ kind, usedPercent, resetsAtMs }) => ({ kind, usedPercent, resetsAtMs }))).toEqual([
      { kind: 'fiveHour', usedPercent: null, resetsAtMs: null },
      { kind: 'weekly', usedPercent: null, resetsAtMs: null },
    ]);
  });
});

describe('providerNotice', () => {
  it('says nothing when the values were read', () => {
    expect(providerNotice('codex', okState([FIVE_HOUR, WEEKLY]), t)).toBeNull();
    expect(providerNotice('codex', okState([FIVE_HOUR], 'codex', { status: 'cached' }), t)).toBeNull();
    expect(providerNotice('codex', EMPTY, t)).toBeNull();
  });

  it.each([
    ['claude', 'notConfigured', 'CLI not found', 'The Claude Code CLI (claude) was not found.'],
    ['codex', 'notConfigured', 'CLI not found', 'The Codex CLI (codex) was not found.'],
    ['claude', 'unauthenticated', 'Not signed in', 'Claude Code is not signed in.'],
    ['codex', 'unauthenticated', 'Not signed in', 'Codex is not signed in.'],
    [
      'claude',
      'unsupported',
      'No usage limits',
      'Usage limits need a Claude subscription sign-in (not an API key or a cloud provider) and Claude Code CLI 2.1.346 or later.',
    ],
    ['codex', 'unsupported', 'No usage limits', 'Usage limits are only available when Codex is signed in with ChatGPT.'],
  ] as const)('tells %s %s apart in words, with a link to the guide', (provider, status, label, message) => {
    const notice = providerNotice(provider, { status, snapshot: null, lastAttemptAtMs: NOW }, t);
    expect(notice).toEqual({ kind: status, label, message, detail: '', action: 'guide', actionLabel: 'Show details' });
    expect(providerNotice(provider, { status, snapshot: null, lastAttemptAtMs: NOW }, tJa)?.label).toBe(ja[label]);
  });

  it('shows an error with its detail and keeps the last values', () => {
    const state = okState([FIVE_HOUR], 'codex', { status: 'error', error: 'initialize: timeout' });
    expect(providerNotice('codex', state, t)).toEqual({
      kind: 'error',
      label: 'Error',
      message: 'Could not read the usage.',
      detail: 'initialize: timeout',
      action: 'guide',
      actionLabel: 'Show details',
    });
    expect(buildCard('codex', view({ codex: state }), t).windows[0].usedPercent).toBe(22);
  });

  it('shows that the automatic refresh of Claude is stopped, with a refresh to resume it', () => {
    const state: ProviderState = {
      ...okState([FIVE_HOUR], 'claude', { status: 'error', error: '/usage was not confirmed to be handled locally' }),
      autoRefreshStopped: true,
    };
    const notice = providerNotice('claude', state, t);
    expect(notice).toMatchObject({ kind: 'stopped', label: 'Automatic refresh stopped', action: 'refresh', actionLabel: 'Refresh to resume' });
    expect(notice?.detail).toBe('/usage was not confirmed to be handled locally');
    expect(providerNotice('claude', state, tJa)?.label).toBe('自動更新を停止中');
  });
});

describe('buildPanelModel', () => {
  it('has a card for Claude and for Codex with their windows and when they were read', () => {
    const model = buildPanelModel(
      view({ claude: okState([FIVE_HOUR, WEEKLY], 'claude'), codex: { status: 'unauthenticated', snapshot: null, lastAttemptAtMs: NOW } }, { codex: true }),
      t,
      'en',
    );
    expect(model.cards.map((card) => [card.provider, card.title, card.refreshing])).toEqual([
      ['claude', 'Claude', false],
      ['codex', 'Codex', true],
    ]);
    expect(model.cards[0].windows).toEqual([
      { id: FIVE_HOUR.id, label: '5-hour limit', usedPercent: 22, resetsAtMs: FIVE_HOUR.resetsAtMs },
      { id: WEEKLY.id, label: 'Weekly limit', usedPercent: 58, resetsAtMs: WEEKLY.resetsAtMs },
    ]);
    expect(model.cards[0].observedAtMs).toBe(NOW - MINUTE);
    expect(model.cards[1].observedAtMs).toBeNull();
    expect(model.cards[1].notice?.kind).toBe('unauthenticated');
    expect(model.staleAfterMs).toBe(15 * MINUTE);
    expect(model.language).toBe('en');
  });

  it('passes the translations of the webview messages', () => {
    const model = buildPanelModel(view({}), tJa, 'ja');
    expect(Object.keys(model.strings)).toEqual(WEBVIEW_MESSAGES);
    expect(model.strings['{0}% left']).toBe('残り {0}%');
    expect(model.strings['Resets in {0}']).toBe('リセットまで {0}');
    expect(model.strings['Last updated: {0}']).toBe('最終取得：{0}');
  });
});

describe('isWebviewMessage', () => {
  it.each([
    [{ type: 'ready' }, true],
    [{ type: 'refresh' }, true],
    [{ type: 'guide', provider: 'codex' }, true],
    [{ type: 'guide', provider: 'other' }, false],
    [{ type: 'run', command: 'x' }, false],
    [null, false],
    ['refresh', false],
  ])('accepts %j: %s', (message, expected) => {
    expect(isWebviewMessage(message)).toBe(expected);
  });
});

describe('l10n', () => {
  it('has a Japanese translation of every message', () => {
    for (const message of WEBVIEW_MESSAGES) messages.add(message);
    expect([...messages].filter((message) => !(message in ja))).toEqual([]);
  });
});
