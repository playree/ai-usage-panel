import { describe, expect, it } from 'vitest';
import type { ProviderState } from '../src/model';
import { buildCard, buildPanelModel, displayWindows, providerNotices, WEBVIEW_MESSAGES, windowLabel } from '../src/view/viewModel';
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

describe('providerNotices', () => {
  it('says nothing when the values were read', () => {
    expect(providerNotices('codex', okState([FIVE_HOUR, WEEKLY]), t)).toEqual([]);
    expect(providerNotices('codex', okState([FIVE_HOUR], 'codex', { status: 'cached' }), t)).toEqual([]);
    expect(providerNotices('codex', EMPTY, t)).toEqual([]);
  });

  it.each([
    ['claude', 'notConfigured', 'CLI unavailable', 'Could not use the Claude Code CLI (claude).'],
    ['codex', 'notConfigured', 'CLI unavailable', 'Could not use the Codex CLI (codex).'],
    ['claude', 'unauthenticated', 'Not signed in', 'Claude Code is not signed in.'],
    ['codex', 'unauthenticated', 'Not signed in', 'Codex is not signed in.'],
    [
      'claude',
      'unsupported',
      'No usage limits',
      'Usage limits are only available when Claude Code is signed in with a Claude subscription.',
    ],
    ['codex', 'unsupported', 'No usage limits', 'Usage limits are only available when Codex is signed in with ChatGPT.'],
  ] as const)('tells %s %s apart in words, with a link to the guide', (provider, status, label, message) => {
    // The cause of a CLI that cannot be used is in the detail (see below).
    const state: ProviderState = { status, snapshot: null, lastAttemptAtMs: NOW };
    expect(providerNotices(provider, state, t)).toEqual([
      { kind: status, label, message, detail: '', action: 'guide', actionLabel: 'Show details' },
    ]);
    expect(providerNotices(provider, state, tJa)[0].label).toBe(ja[label]);
  });

  it.each([
    ['cliNotFound', 'The CLI was not found on PATH.', 'PATH に CLI が見つかりません。'],
    ['cliSettingNotRunnable', 'The file in the executablePath setting cannot be run.', '設定 executablePath のファイルを実行できません。'],
    [
      'cliScriptShim',
      'Only a script shim (.cmd) was found, which is not supported yet. Set executablePath to the .exe file.',
      'スクリプトの shim（.cmd）しか見つかりません。まだ対応していないため、executablePath に .exe のファイルを指定してください。',
    ],
    ['cliStart', 'Could not start the CLI.', 'CLI を起動できませんでした。'],
    ['noWorkDirectory', 'Could not prepare a working directory outside the workspace.', 'ワークスペースの外に作業ディレクトリを用意できませんでした。'],
  ] as const)('tells why the CLI cannot be used (%s)', (issue, english, japanese) => {
    const state: ProviderState = { status: 'notConfigured', snapshot: null, lastAttemptAtMs: NOW, issue };
    expect(providerNotices('codex', state, t)[0]).toMatchObject({ label: 'CLI unavailable', detail: english });
    expect(providerNotices('codex', state, tJa)[0].detail).toBe(japanese);
  });

  it('shows the localized error and keeps the last values', () => {
    const state = okState([FIVE_HOUR], 'codex', { status: 'error', error: 'initialize: timeout', issue: 'codex-timeout' });
    expect(providerNotices('codex', state, t)).toEqual([{
      kind: 'error',
      label: 'Error',
      message: 'Could not read the usage.',
      detail: 'The Codex CLI did not respond in time.',
      action: 'guide',
      actionLabel: 'Show details',
    }]);
    expect(providerNotices('codex', state, tJa)[0].detail).toBe('Codex CLI から制限時間内に応答がありませんでした。');
    expect(buildCard('codex', view({ codex: state }), t).windows[0].usedPercent).toBe(22);
  });

  it.each([
    [{ status: 'notConfigured' }, 'CLI を利用できません', 'Claude Code CLI（claude）を利用できません。'],
    [
      { status: 'unsupported', issue: 'claudeUnsupportedVersion' },
      'CLI のバージョンが対象外',
      'Claude Code CLI をバージョン 2.1.346 以降に更新してください。',
    ],
  ] as const)('shows %j alongside the stopped Claude refresh', (failure, label, message) => {
    const state: ProviderState = { ...EMPTY, ...failure, autoRefreshStopped: true };
    expect(providerNotices('claude', state, tJa)).toMatchObject([
      { label, message, action: 'guide' },
      { kind: 'stopped', label: '自動更新を停止中', action: 'refresh', actionLabel: '更新して再開' },
    ]);
  });

  it('localizes each known refresh failure', () => {
    const issues = [
      'claudeVersionRead', 'claudeVerification', 'claudeCommandError', 'claudeAuthStatus',
      'claudeMissingReport', 'claudeInvalidReport', 'claudeBusy', 'cliStart', 'codex-timeout',
      'codex-closed', 'codex-protocol', 'codex-rpcError',
    ] as const;
    for (const issue of issues) {
      const provider = issue.startsWith('codex-') ? 'codex' : 'claude';
      const state: ProviderState = { ...EMPTY, status: 'error', issue };
      const [notice] = providerNotices(provider, state, t);
      expect(notice.detail).not.toBe('');
      expect(providerNotices(provider, state, tJa)[0].detail).toBe(ja[notice.detail]);
    }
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
    expect(model.cards[1].notices[0]?.kind).toBe('unauthenticated');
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
