import { describe, expect, it } from 'vitest';
import type { ProviderState } from '../src/model';
import { buildCard, buildPanelModel, buildWelcome, displayWindows, providerNotices, WEBVIEW_MESSAGES, windowLabel } from '../src/view/viewModel';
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

  const notice = (overrides: Partial<ProviderState>): ProviderState => ({ ...EMPTY, lastAttemptAtMs: NOW, ...overrides });

  it.each([
    ['claude', notice({ status: 'notConfigured', issue: 'cliNotFound' }), 'CLI not found', null, ['install', 'executablePath', 'refresh', 'diagnostics']],
    ['codex', notice({ status: 'notConfigured', issue: 'cliNotFound' }), 'CLI not found', null, ['install', 'executablePath', 'refresh', 'diagnostics']],
    ['claude', notice({ status: 'notConfigured', issue: 'cliSettingNotRunnable' }), 'CLI unavailable', null, ['executablePath', 'refresh', 'diagnostics']],
    ['codex', notice({ status: 'notConfigured', issue: 'cliScriptShim' }), 'CLI unavailable', null, ['executablePath', 'refresh', 'diagnostics']],
    ['codex', notice({ status: 'notConfigured', issue: 'cliStart' }), 'CLI unavailable', null, ['refresh', 'diagnostics']],
    ['claude', notice({ status: 'notConfigured', issue: 'noWorkDirectory' }), 'CLI unavailable', null, ['refresh', 'diagnostics']],
    ['claude', notice({ status: 'unauthenticated' }), 'Not signed in', 'claude', ['refresh', 'diagnostics']],
    ['codex', notice({ status: 'unauthenticated' }), 'Not signed in', 'codex login', ['refresh', 'diagnostics']],
    ['claude', notice({ status: 'unsupported' }), 'No usage limits', null, ['refresh', 'diagnostics']],
    ['codex', notice({ status: 'unsupported' }), 'No usage limits', 'codex login', ['refresh', 'diagnostics']],
    ['antigravity', notice({ status: 'notConfigured', issue: 'cliNotFound' }), 'CLI not found', null, ['install', 'executablePath', 'refresh', 'diagnostics']],
    ['antigravity', notice({ status: 'notConfigured', issue: 'cliStart' }), 'CLI unavailable', null, ['refresh', 'diagnostics']],
    ['antigravity', notice({ status: 'unauthenticated' }), 'Not signed in', 'agy login', ['refresh', 'diagnostics']],
    ['antigravity', notice({ status: 'error', issue: 'antigravityReadFailed' }), 'Error', null, ['refresh', 'diagnostics']],
    [
      'antigravity',
      notice({ status: 'unsupported', issue: 'antigravityUnsupportedVersion' }),
      'Unsupported CLI version',
      'agy update',
      ['install', 'refresh', 'diagnostics'],
    ],
    [
      'claude',
      notice({ status: 'unsupported', issue: 'claudeUnsupportedVersion' }),
      'Unsupported CLI version',
      'claude update',
      ['install', 'refresh', 'diagnostics'],
    ],
  ] as const)('guides %s through %j', (provider, state, label, command, buttons) => {
    const [first, ...rest] = providerNotices(provider, state, t);
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ kind: state.status, label, command });
    expect(first.actions.map(({ action }) => action)).toEqual(buttons);
    expect(providerNotices(provider, state, tJa)[0].label).toBe(ja[label]);
  });

  it('gives each setup state of a provider its own message', () => {
    const states = [
      notice({ status: 'notConfigured', issue: 'cliNotFound' }),
      notice({ status: 'notConfigured', issue: 'cliStart' }),
      notice({ status: 'unauthenticated' }),
      notice({ status: 'unsupported' }),
    ];
    for (const provider of ['claude', 'codex'] as const) {
      const messages = states.map((state) => providerNotices(provider, state, t)[0].message);
      expect(new Set(messages).size).toBe(states.length);
    }
    const versionMessage = providerNotices('claude', notice({ status: 'unsupported', issue: 'claudeUnsupportedVersion' }), tJa)[0].message;
    expect(versionMessage).toBe('Claude Code CLI をバージョン 2.1.346 以降に更新してください（例: claude update）。');
  });

  it('tells that the Claude Code extension alone is not enough when the CLI is not found', () => {
    const [first] = providerNotices('claude', notice({ status: 'notConfigured', issue: 'cliNotFound' }), t);
    expect(first.message).toContain('The Claude Code extension for VS Code alone is not enough');
    expect(first.message).toContain('aiUsagePanel.claude.executablePath');
  });

  it('tells that only a subscription has limits', () => {
    expect(providerNotices('claude', notice({ status: 'unsupported' }), t)[0].message).toContain('API key');
    expect(providerNotices('codex', notice({ status: 'unsupported' }), t)[0].message).toContain('API key');
  });

  it.each([
    [
      'cliNotFound',
      'The CLI was not found on PATH. If you have just installed it, quit VS Code completely and start it again.',
      'PATH に CLI が見つかりません。導入した直後の場合は、VS Code を完全に終了してから起動し直してください。',
    ],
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
    expect(providerNotices('codex', state, t)[0]).toMatchObject({ kind: 'notConfigured', detail: english });
    expect(providerNotices('codex', state, tJa)[0].detail).toBe(japanese);
  });

  it('shows the localized error and keeps the last values', () => {
    const state = okState([FIVE_HOUR], 'codex', { status: 'error', error: 'initialize: timeout', issue: 'codex-timeout' });
    expect(providerNotices('codex', state, t)).toEqual([{
      kind: 'error',
      label: 'Error',
      message: 'Could not read the usage.',
      detail: 'The Codex CLI did not respond in time.',
      command: null,
      actions: [
        { action: 'refresh', label: 'Refresh' },
        { action: 'diagnostics', label: 'Show log' },
      ],
    }]);
    expect(providerNotices('codex', state, tJa)[0].detail).toBe('Codex CLI から制限時間内に応答がありませんでした。');
    expect(buildCard('codex', view({ codex: state }), t).windows[0].usedPercent).toBe(22);
  });

  it.each([
    [{ status: 'notConfigured' }, 'CLI を利用できません', 'Claude Code CLI（claude）を利用できません。'],
    [
      { status: 'unsupported', issue: 'claudeUnsupportedVersion' },
      'CLI のバージョンが対象外',
      'Claude Code CLI をバージョン 2.1.346 以降に更新してください（例: claude update）。',
    ],
  ] as const)('shows %j alongside the stopped Claude refresh', (failure, label, message) => {
    const state: ProviderState = { ...EMPTY, ...failure, autoRefreshStopped: true };
    expect(providerNotices('claude', state, tJa)).toMatchObject([
      { label, message },
      {
        kind: 'stopped',
        label: '自動更新を停止中',
        actions: [{ action: 'refresh', label: '更新して再開' }, { action: 'diagnostics', label: 'ログを表示' }],
      },
    ]);
  });

  it('tells why the automatic refresh of Claude stopped and how to resume it', () => {
    const [stopped] = providerNotices('claude', { ...okState([FIVE_HOUR], 'claude'), autoRefreshStopped: true }, t);
    expect(stopped.kind).toBe('stopped');
    expect(stopped.message).toContain('could not be confirmed that reading the usage did not use the limits');
    expect(stopped.message).toContain('A manual refresh');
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

  it('leaves out the card of a provider that is turned off', () => {
    const model = buildPanelModel(view({ codex: okState([FIVE_HOUR]) }, {}, { claude: false }), t, 'en');
    expect(model.cards.map((card) => card.provider)).toEqual(['codex']);
    expect(model.welcome).toBeNull();
  });

  it('shows no card and a button to the settings when every provider is turned off', () => {
    const model = buildPanelModel(view({}, {}, { claude: false, codex: false }), tJa, 'ja');
    expect(model.cards).toEqual([]);
    expect(model.welcome).toMatchObject({ kind: 'noneEnabled', button: { action: 'openSettings', label: '設定を開く' } });
  });

  it('shows the card of Antigravity when it is turned on, with the limits of the other models on their own rows', () => {
    const other = usageWindow({ id: 'antigravity:3p-5h', bucket: { id: '3p', name: 'Claude and GPT models' } });
    const antigravity = okState([FIVE_HOUR, WEEKLY, other], 'antigravity');
    const model = buildPanelModel(view({ antigravity }, {}, { antigravity: true }), t, 'en');
    expect(model.cards.map((card) => card.title)).toEqual(['Claude', 'Codex', 'Antigravity']);
    expect(model.cards[2].windows.map(({ label }) => label)).toEqual([
      '5-hour limit',
      'Weekly limit',
      'Claude and GPT models · 5-hour limit',
    ]);
  });

  it('shows the setup welcome above the cards while no CLI of a provider that is on can be used', () => {
    const missing: ProviderState = { status: 'notConfigured', snapshot: null, lastAttemptAtMs: NOW, issue: 'cliNotFound' };
    expect(buildWelcome(view({ claude: missing, codex: missing }), t)).toMatchObject({ kind: 'setup', button: null });
    expect(buildWelcome(view({ claude: missing }, {}, { codex: false }), t)?.kind).toBe('setup');
    expect(buildWelcome(view({ claude: missing, codex: okState([FIVE_HOUR]) }), t)).toBeNull();
    expect(buildWelcome(view({ claude: missing }), t)).toBeNull();
    const model = buildPanelModel(view({ claude: missing, codex: missing }), t, 'en');
    expect(model.cards).toHaveLength(2);
  });

  it('offers a refresh while nothing has been read in the manual mode', () => {
    const manual = (states: Parameters<typeof view>[0], refreshing = {}, enabled = {}) => view(states, refreshing, enabled, false);
    expect(buildWelcome(manual({}), tJa)).toMatchObject({ kind: 'notRead', button: { action: 'refreshAll', label: '更新' } });
    expect(buildWelcome(manual({ codex: okState([FIVE_HOUR]) }, {}, { codex: false }), t)?.kind).toBe('notRead');
    // Read once, read from the cache, tried in vain or being read now: the cards tell the rest.
    expect(buildWelcome(manual({ codex: okState([FIVE_HOUR]) }), t)).toBeNull();
    expect(buildWelcome(manual({ codex: okState([FIVE_HOUR], 'codex', { status: 'cached', lastAttemptAtMs: null }) }), t)).toBeNull();
    expect(buildWelcome(manual({ claude: { ...EMPTY, lastAttemptAtMs: NOW } }), t)).toBeNull();
    expect(buildWelcome(manual({}, { claude: true }), t)).toBeNull();
    // The automatic mode reads by itself.
    expect(buildWelcome(view({}), t)).toBeNull();
  });

  it('tells that the automatic refresh is stopped only in the automatic mode', () => {
    const claude = okState([FIVE_HOUR], 'claude', { autoRefreshStopped: true });
    expect(buildCard('claude', view({ claude }), t).notices.map(({ kind }) => kind)).toEqual(['stopped']);
    expect(buildCard('claude', view({ claude }, {}, {}, false), t).notices).toEqual([]);
  });

  it('passes the stale threshold of the setting', () => {
    expect(buildPanelModel(view({}), t, 'en', 5 * MINUTE).staleAfterMs).toBe(5 * MINUTE);
  });

  it('passes the percentage to show: used by default, or left when the setting asks for it', () => {
    expect(buildPanelModel(view({}), t, 'en').percentDisplay).toBe('used');
    expect(buildPanelModel(view({}), t, 'en', 5 * MINUTE, 'remaining').percentDisplay).toBe('remaining');
  });

  it('passes the translations of the webview messages', () => {
    const model = buildPanelModel(view({}), tJa, 'ja');
    expect(Object.keys(model.strings)).toEqual(WEBVIEW_MESSAGES);
    expect(model.strings['{0}% used']).toBe('使用 {0}%');
    expect(model.strings['{0}% left']).toBe('残り {0}%');
    expect(model.strings['Resets in {0}']).toBe('リセットまで {0}');
    expect(model.strings['Last updated: {0}']).toBe('最終取得：{0}');
  });
});

describe('isWebviewMessage', () => {
  it.each([
    [{ type: 'ready' }, true],
    [{ type: 'refresh' }, false],
    [{ type: 'openSettings' }, true],
    [{ type: 'refreshAll' }, true],
    [{ type: 'action', provider: 'codex', action: 'install' }, true],
    [{ type: 'action', provider: 'codex', action: 'refresh' }, true],
    [{ type: 'action', action: 'refresh' }, false],
    [{ type: 'action', provider: 'claude', action: 'executablePath' }, true],
    [{ type: 'action', provider: 'claude', action: 'diagnostics' }, true],
    [{ type: 'action', provider: 'other', action: 'install' }, false],
    [{ type: 'action', provider: 'codex', action: 'https://example.com' }, false],
    [{ type: 'action', provider: 'codex' }, false],
    [{ type: 'guide', provider: 'codex' }, false],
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
